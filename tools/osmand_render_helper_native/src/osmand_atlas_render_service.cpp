#include <OsmAndCore/QtExtensions.h>
#include <OsmAndCore/ILogSink.h>
#include <OsmAndCore/Logging.h>
#include "osmand_atlas_render_service.h"
#include "osmand_offscreen_gl_context.h"
#include "osmand_detail_zoom_map_raster_layer_provider.h"

#include <algorithm>
#include <cstdio>
#include <cstring>
#include <atomic>
#include <cmath>
#include <memory>
#include <functional>
#include <iostream>
#include <utility>

#include <QDebug>
#include <QCoreApplication>
#include <QDateTime>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QMutex>
#include <QMutexLocker>
#include <QGuiApplication>
#include <QImage>
#include <QOpenGLContext>
#include <QOpenGLFunctions>
#include <QThread>
#include <QThreadPool>
#include <QXmlStreamReader>

#ifdef Q_OS_WIN
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

#include <OsmAndCore/ObfsCollection.h>
#include <OsmAndCore/Utilities.h>
#include <OsmAndCore/Map/AtlasMapRendererConfiguration.h>
#include <OsmAndCore/Map/IMapRenderer.h>
#include <OsmAndCore/Map/MapObjectsSymbolsProvider.h>
#include <OsmAndCore/Map/MapPresentationEnvironment.h>
#include <OsmAndCore/Map/MapRendererDebugSettings.h>
#include <OsmAndCore/Map/MapPrimitivesProvider.h>
#include <OsmAndCore/Map/MapPrimitiviser.h>
#include <OsmAndCore/Map/MapRasterLayerProvider_Software.h>
#include <OsmAndCore/Map/MapStylesCollection.h>
#include <OsmAndCore/Map/ObfMapObjectsProvider.h>

namespace
{
bool atlasTimingLogEnabled()
{
#ifdef Q_OS_WIN
    // Node.js updates the Win32 process environment. Qt may be built with a
    // different C runtime, whose getenv() view is not kept in sync with it.
    wchar_t value[2] = {};
    return GetEnvironmentVariableW(L"LUMASCOPE_OSMAND_ATLAS_TIMING_LOG", value, 2) > 0
        && value[0] == L'1';
#else
    return qEnvironmentVariableIsSet("LUMASCOPE_OSMAND_ATLAS_TIMING_LOG");
#endif
}

constexpr int kTileSize = 256;
constexpr int kReadLimit = 0;

bool loadStyleChain(
    const QString& selectedPath,
    const QString& resourcesRoot,
    const std::shared_ptr<OsmAnd::MapStylesCollection>& styles,
    QString& error)
{
    QStringList chain;
    auto current = selectedPath;
    const auto stylesDirectory = QDir(resourcesRoot).filePath(QStringLiteral("rendering_styles"));
    while (!current.isEmpty())
    {
        if (chain.contains(current))
        {
            error = QStringLiteral("Circular rendering style dependency: %1").arg(current);
            return false;
        }
        chain.append(current);
        QFile file(current);
        if (!file.open(QIODevice::ReadOnly | QIODevice::Text))
        {
            error = QStringLiteral("Unable to read rendering style: %1").arg(current);
            return false;
        }
        QXmlStreamReader xml(&file);
        while (!xml.atEnd() && !xml.isStartElement())
            xml.readNext();
        if (!xml.isStartElement() || xml.name() != QStringLiteral("renderingStyle"))
        {
            error = QStringLiteral("Invalid rendering style: %1").arg(current);
            return false;
        }
        const auto dependency = xml.attributes().value(QStringLiteral("depends")).toString().trimmed();
        if (dependency.isEmpty())
            break;
        current = QDir(stylesDirectory).filePath(dependency + QStringLiteral(".render.xml"));
        if (!QFileInfo::exists(current))
        {
            error = QStringLiteral("Missing rendering style dependency: %1").arg(current);
            return false;
        }
    }
    std::reverse(chain.begin(), chain.end());
    for (const auto& path : chain)
    {
        if (!styles->addStyleFromFile(path))
        {
            error = QStringLiteral("Unable to register rendering style: %1").arg(path);
            return false;
        }
    }
    return true;
}

// Persist the resource snapshot from the Node-API addon. Native stderr is not
// reliably connected to Electron's console on packaged Windows builds.
QString atlasResourceLogPath()
{
    auto appData = qEnvironmentVariable("APPDATA");
    if (appData.isEmpty())
        appData = QDir::home().filePath(QStringLiteral("AppData/Roaming"));
    return QDir(appData).filePath(QStringLiteral("LumaScope/logs/osmand-atlas-resource-dump.log"));
}

void appendAtlasResourceLog(const QString& path, const QString& context, const QString& message)
{
    static QMutex mutex;
    QMutexLocker locker(&mutex);
    const QFileInfo info(path);
    if (!QDir().mkpath(info.absolutePath()))
        return;
    // Keep the active trace file small and retain only one previous generation.
    constexpr qint64 maxResourceLogBytes = 1024 * 1024;
    if (info.exists() && info.size() >= maxResourceLogBytes)
    {
        const auto previousPath = path + QStringLiteral(".previous");
        QFile::remove(previousPath);
        QFile::rename(path, previousPath);
    }
    QFile file(path);
    if (!file.open(QIODevice::WriteOnly | QIODevice::Append | QIODevice::Text))
        return;
    const auto line = QStringLiteral("[%1] %2 %3\n")
        .arg(QDateTime::currentDateTime().toString(Qt::ISODateWithMs), context, message);
    file.write(line.toUtf8());
    file.flush();
}

// Core resource dumps are emitted at Debug severity. Capture the dump in a
// dedicated file so it remains available regardless of Electron stdio routing.
class AtlasFileLogSink final : public OsmAnd::ILogSink
{
public:
    AtlasFileLogSink(QString path, QString context)
        : path(std::move(path)), context(std::move(context))
    {
    }

    void log(const OsmAnd::LogSeverityLevel severity, const char* format, va_list args) override
    {
        char message[262144] = {};
        va_list copy;
        va_copy(copy, args);
        std::vsnprintf(message, sizeof(message), format, copy);
        va_end(copy);
        const auto text = QString::fromUtf8(message);
        if (captureDebugMessages.load(std::memory_order_acquire) &&
            severity >= OsmAnd::LogSeverityLevel::Debug)
        {
            // Resource snapshots can produce thousands of Core debug messages.
            // Keep the diagnostic file bounded across the entire helper lifetime.
            static std::atomic<int> capturedDebugMessages{0};
            constexpr int maxCapturedDebugMessages = 2000;
            const int index = capturedDebugMessages.fetch_add(1, std::memory_order_acq_rel);
            if (index < maxCapturedDebugMessages)
            {
                appendAtlasResourceLog(path,
                    context + QStringLiteral("[core-log severity=%1]").arg(static_cast<int>(severity)),
                    text);
            }
            else if (index == maxCapturedDebugMessages)
            {
                appendAtlasResourceLog(path, context + QStringLiteral("[core-log]"),
                    QStringLiteral("Core debug capture limit reached (%1 messages); further debug messages are suppressed.")
                        .arg(maxCapturedDebugMessages));
            }
        }
        else if (text.contains(QStringLiteral("Failed to upload tiled resource")) ||
            text.contains(QStringLiteral("Failed to upload resource")))
        {
            appendAtlasResourceLog(path, context + QStringLiteral("[upload-failure]"), text);
        }
    }

    void beginDebugCapture()
    {
        captureDebugMessages.store(true, std::memory_order_release);
    }

    void flush() override
    {
    }

private:
    QString path;
    QString context;
    std::atomic<bool> captureDebugMessages{false};
};

struct AtlasProviderTraceCounters
{
    std::atomic<int> pending{0};
    std::atomic<int> running{0};
};

AtlasProviderTraceCounters& atlasMapLayerTraceCounters()
{
    static AtlasProviderTraceCounters counters;
    return counters;
}

AtlasProviderTraceCounters& atlasSymbolsTraceCounters()
{
    static AtlasProviderTraceCounters counters;
    return counters;
}

QString atlasProviderRequestLabel(const OsmAnd::IMapDataProvider::Request& request)
{
    const auto tiledRequest = dynamic_cast<const OsmAnd::IMapTiledDataProvider::Request*>(&request);
    if (!tiledRequest)
        return QStringLiteral("[tile=unknown]");
    return QStringLiteral("[tile=%1x%2@%3]")
        .arg(tiledRequest->tileId.x)
        .arg(tiledRequest->tileId.y)
        .arg(static_cast<int>(tiledRequest->zoom));
}

void appendAtlasProviderTrace(
    const QString& provider,
    const QString& event,
    const QString& tile,
    const AtlasProviderTraceCounters& counters,
    const qint64 elapsedMs = -1,
    const bool success = false,
    const bool dataAvailable = false,
    const QString& metric = QString())
{
    // Keep only diagnostically useful provider events. The async queue/callback
    // stream can contain thousands of entries and otherwise hide slow obtains
    // from later tiles in the same probe.
    constexpr qint64 slowProviderObtainThresholdMs = 100;
    if (event == QStringLiteral("obtain-finish"))
    {
        if (elapsedMs < slowProviderObtainThresholdMs)
            return;
    }
    else if (event != QStringLiteral("obtain-exception"))
    {
        return;
    }

    const auto pool = QThreadPool::globalInstance();
    const auto threadId = reinterpret_cast<quintptr>(QThread::currentThreadId());
    auto message = QStringLiteral("%1 pending=%2 running=%3 poolActive=%4 poolMax=%5 thread=0x%6")
        .arg(event)
        .arg(counters.pending.load(std::memory_order_acquire))
        .arg(counters.running.load(std::memory_order_acquire))
        .arg(pool->activeThreadCount())
        .arg(pool->maxThreadCount())
        .arg(threadId, 0, 16);
    if (elapsedMs >= 0)
        message += QStringLiteral(" elapsedMs=%1 success=%2 dataAvailable=%3")
            .arg(elapsedMs)
            .arg(success ? 1 : 0)
            .arg(dataAvailable ? 1 : 0);
    if (!metric.isEmpty())
        message += QStringLiteral(" metric={%1}").arg(metric);
    // MapLibre can issue thousands of provider callbacks during a stalled
    // viewport. Keep a bounded sample rather than duplicating every callback
    // into the resource snapshot file.
    static std::atomic<int> loggedProviderTraceEvents{0};
    constexpr int maxProviderTraceEvents = 3000;
    const int index = loggedProviderTraceEvents.fetch_add(1, std::memory_order_acq_rel);
    if (index < maxProviderTraceEvents)
    {
        appendAtlasResourceLog(atlasResourceLogPath(),
            QStringLiteral("[provider=%1]%2").arg(provider, tile), message);
    }
    else if (index == maxProviderTraceEvents)
    {
        appendAtlasResourceLog(atlasResourceLogPath(), QStringLiteral("[provider-trace]"),
            QStringLiteral("Provider trace limit reached (%1 events); further provider events are suppressed.")
                .arg(maxProviderTraceEvents));
    }
}

class TracedDetailZoomMapRasterLayerProvider final : public DetailZoomMapRasterLayerProvider
{
public:
    using DetailZoomMapRasterLayerProvider::DetailZoomMapRasterLayerProvider;

    bool obtainData(
        const OsmAnd::IMapDataProvider::Request& request,
        std::shared_ptr<OsmAnd::IMapDataProvider::Data>& outData,
        std::shared_ptr<OsmAnd::Metric>* const pOutMetric = nullptr) override
    {
        auto& counters = atlasMapLayerTraceCounters();
        const auto tile = atlasProviderRequestLabel(request);
        counters.running.fetch_add(1, std::memory_order_acq_rel);
        appendAtlasProviderTrace(QStringLiteral("map-layer"), QStringLiteral("obtain-start"),
            tile, counters);
        QElapsedTimer timer;
        timer.start();
        try
        {
            const auto success = DetailZoomMapRasterLayerProvider::obtainData(request, outData, pOutMetric);
            counters.running.fetch_sub(1, std::memory_order_acq_rel);
            QString metricText;
            if (pOutMetric && *pOutMetric)
                metricText = (*pOutMetric)->toString(true).replace(QLatin1Char('\n'), QStringLiteral("; "));
            appendAtlasProviderTrace(QStringLiteral("map-layer"), QStringLiteral("obtain-finish"),
                tile, counters, timer.elapsed(), success, success && static_cast<bool>(outData), metricText);
            return success;
        }
        catch (...)
        {
            counters.running.fetch_sub(1, std::memory_order_acq_rel);
            appendAtlasProviderTrace(QStringLiteral("map-layer"), QStringLiteral("obtain-exception"),
                tile, counters, timer.elapsed());
            throw;
        }
    }

    void obtainDataAsync(
        const OsmAnd::IMapDataProvider::Request& request,
        const OsmAnd::IMapDataProvider::ObtainDataAsyncCallback callback,
        const bool collectMetric = false) override
    {
        auto& counters = atlasMapLayerTraceCounters();
        const auto tile = atlasProviderRequestLabel(request);
        counters.pending.fetch_add(1, std::memory_order_acq_rel);
        appendAtlasProviderTrace(QStringLiteral("map-layer"), QStringLiteral("async-queued"),
            tile, counters);
        DetailZoomMapRasterLayerProvider::obtainDataAsync(request,
            [tile, callback](const OsmAnd::IMapDataProvider* provider, const bool success,
                const std::shared_ptr<OsmAnd::IMapDataProvider::Data>& data,
                const std::shared_ptr<OsmAnd::Metric>& metric)
            {
                auto& counters = atlasMapLayerTraceCounters();
                counters.pending.fetch_sub(1, std::memory_order_acq_rel);
                appendAtlasProviderTrace(QStringLiteral("map-layer"), QStringLiteral("async-callback"),
                    tile, counters, -1, success, success && static_cast<bool>(data));
                callback(provider, success, data, metric);
            }, collectMetric || atlasTimingLogEnabled());
    }
};

class TracedMapObjectsSymbolsProvider final : public OsmAnd::MapObjectsSymbolsProvider
{
public:
    using OsmAnd::MapObjectsSymbolsProvider::MapObjectsSymbolsProvider;

    bool obtainData(
        const OsmAnd::IMapDataProvider::Request& request,
        std::shared_ptr<OsmAnd::IMapDataProvider::Data>& outData,
        std::shared_ptr<OsmAnd::Metric>* const pOutMetric = nullptr) override
    {
        auto& counters = atlasSymbolsTraceCounters();
        const auto tile = atlasProviderRequestLabel(request);
        counters.running.fetch_add(1, std::memory_order_acq_rel);
        appendAtlasProviderTrace(QStringLiteral("symbols"), QStringLiteral("obtain-start"),
            tile, counters);
        QElapsedTimer timer;
        timer.start();
        try
        {
            const auto success = OsmAnd::MapObjectsSymbolsProvider::obtainData(request, outData, pOutMetric);
            counters.running.fetch_sub(1, std::memory_order_acq_rel);
            appendAtlasProviderTrace(QStringLiteral("symbols"), QStringLiteral("obtain-finish"),
                tile, counters, timer.elapsed(), success, success && static_cast<bool>(outData));
            return success;
        }
        catch (...)
        {
            counters.running.fetch_sub(1, std::memory_order_acq_rel);
            appendAtlasProviderTrace(QStringLiteral("symbols"), QStringLiteral("obtain-exception"),
                tile, counters, timer.elapsed());
            throw;
        }
    }

    void obtainDataAsync(
        const OsmAnd::IMapDataProvider::Request& request,
        const OsmAnd::IMapDataProvider::ObtainDataAsyncCallback callback,
        const bool collectMetric = false) override
    {
        auto& counters = atlasSymbolsTraceCounters();
        const auto tile = atlasProviderRequestLabel(request);
        counters.pending.fetch_add(1, std::memory_order_acq_rel);
        appendAtlasProviderTrace(QStringLiteral("symbols"), QStringLiteral("async-queued"),
            tile, counters);
        OsmAnd::MapObjectsSymbolsProvider::obtainDataAsync(request,
            [tile, callback](const OsmAnd::IMapDataProvider* provider, const bool success,
                const std::shared_ptr<OsmAnd::IMapDataProvider::Data>& data,
                const std::shared_ptr<OsmAnd::Metric>& metric)
            {
                auto& counters = atlasSymbolsTraceCounters();
                counters.pending.fetch_sub(1, std::memory_order_acq_rel);
                appendAtlasProviderTrace(QStringLiteral("symbols"), QStringLiteral("async-callback"),
                    tile, counters, -1, success, success && static_cast<bool>(data));
                callback(provider, success, data, metric);
            }, collectMetric);
    }
};

class ScopedAtlasResourceLogCapture final
{
public:
    ScopedAtlasResourceLogCapture(const OsmAnd::LogSeverityLevel threshold, const QString& context)
        : logger(OsmAnd::Logger::get())
        , previousThreshold(logger->getSeverityLevelThreshold())
        , sink(std::make_shared<AtlasFileLogSink>(atlasResourceLogPath(), context))
    {
        logger->addLogSink(sink);
        logger->setSeverityLevelThreshold(threshold);
    }

    ~ScopedAtlasResourceLogCapture()
    {
        logger->setSeverityLevelThreshold(previousThreshold);
        logger->removeLogSink(sink);
    }

    void beginDebugCapture()
    {
        sink->beginDebugCapture();
    }

    void setThreshold(const OsmAnd::LogSeverityLevel threshold)
    {
        logger->setSeverityLevelThreshold(threshold);
    }

    void writeLoggerSelfTest()
    {
        logger->log(OsmAnd::LogSeverityLevel::Debug,
            "Atlas resource logger self-test: direct Logger::log call reached.");
    }

private:
    std::shared_ptr<OsmAnd::Logger> logger;
    OsmAnd::LogSeverityLevel previousThreshold;
    std::shared_ptr<AtlasFileLogSink> sink;
};
}

class OsmAndAtlasRenderService::Impl
{
public:
    struct RendererState
    {
        std::shared_ptr<OsmAnd::MapPresentationEnvironment> environment;
        std::shared_ptr<OsmAnd::MapPrimitiviser> primitiviser;
        std::shared_ptr<OsmAnd::ObfMapObjectsProvider> objectsProvider;
        std::shared_ptr<OsmAnd::MapPrimitivesProvider> primitivesProvider;
        std::shared_ptr<OsmAnd::MapObjectsSymbolsProvider> symbolsProvider;
        std::shared_ptr<OsmAnd::MapRasterLayerProvider_Software> rasterProvider;
        std::shared_ptr<OsmAnd::IMapRenderer> renderer;
        int appliedDetailZoomOffset = 0;
        bool firstRenderCompleted = false;
    };
    OsmAndOffscreenGlContext gl;
    std::shared_ptr<OsmAnd::MapStylesCollection> styles;
    std::shared_ptr<OsmAnd::ObfsCollection> obfs;
    QList<OsmAnd::ObfsCollection::SourceOriginId> obfSourceIds;
    QStringList activeObfPaths;
    RendererState normal;
    RendererState noLabels;
    RendererState labels;
    std::atomic<unsigned int> frameUpdateRequests{0};
    std::atomic<int> shutdownStage{0};
    int detailZoomOffset = 0;
    QThread* ownerThread = nullptr;
    int width = 0;
    int height = 0;
    bool configured = false;
    OsmAndAtlasRenderMode activeMode = OsmAndAtlasRenderMode::Normal;
    std::function<bool(RendererState&, OsmAndAtlasRenderMode, QString&)> configureRenderer;

    void releaseRenderer(RendererState& state)
    {
        if (state.renderer && state.renderer->isRenderingInitialized())
            state.renderer->releaseRendering(false);
        state.renderer.reset();
        state.rasterProvider.reset();
        state.symbolsProvider.reset();
        state.primitivesProvider.reset();
        state.objectsProvider.reset();
        state.primitiviser.reset();
        state.environment.reset();
        state.appliedDetailZoomOffset = 0;
        state.firstRenderCompleted = false;
    }

    bool ensureRenderer(OsmAndAtlasRenderMode mode, QString& error)
    {
        RendererState* state = nullptr;
        switch (mode)
        {
        case OsmAndAtlasRenderMode::Normal: state = &normal; break;
        case OsmAndAtlasRenderMode::NoLabels: state = &noLabels; break;
        case OsmAndAtlasRenderMode::LabelsOnly: state = &labels; break;
        }
        if (!state)
        {
            error = QStringLiteral("Unsupported Atlas render mode");
            return false;
        }
        if (state->renderer)
            return true;
        if (!configureRenderer || !configureRenderer(*state, mode, error))
        {
            releaseRenderer(*state);
            return false;
        }
        return true;
    }

    bool onOwnerThread(QString& error) const
    {
        if (ownerThread && QThread::currentThread() == ownerThread)
            return true;
        error = QStringLiteral("Atlas service operations must run on the initialization thread");
        return false;
    }

    void release()
    {
        shutdownStage.store(0, std::memory_order_release);
        QString ignored;
        shutdownStage.store(1, std::memory_order_release);
        if (gl.isInitialized() && onOwnerThread(ignored))
            gl.makeCurrent(ignored);
        shutdownStage.store(2, std::memory_order_release);

        shutdownStage.store(3, std::memory_order_release);
        releaseRenderer(labels);
        releaseRenderer(noLabels);
        releaseRenderer(normal);
        configureRenderer = {};
        shutdownStage.store(4, std::memory_order_release);
        obfs.reset();
        obfSourceIds.clear();
        activeObfPaths.clear();

        styles.reset();
        shutdownStage.store(6, std::memory_order_release);

        shutdownStage.store(7, std::memory_order_release);

        if (gl.isInitialized())
        {
            gl.releaseFramebuffer();
            gl.doneCurrent();
        }
        shutdownStage.store(8, std::memory_order_release);
        QString contextError;
        shutdownStage.store(9, std::memory_order_release);
        gl.destroyContext(contextError);
        shutdownStage.store(10, std::memory_order_release);
        width = height = 0;
        configured = false;
        ownerThread = nullptr;
    }
};

OsmAndAtlasRenderService::OsmAndAtlasRenderService()
    : _impl(std::make_unique<Impl>())
{
}

OsmAndAtlasRenderService::~OsmAndAtlasRenderService()
{
    shutdown();
}

bool OsmAndAtlasRenderService::createSurface(QString& errorMessage)
{
    if (isInitialized())
    {
        errorMessage = QStringLiteral("Atlas service is already initialized");
        return false;
    }
    return _impl->gl.createSurface(errorMessage);
}

bool OsmAndAtlasRenderService::destroySurface(QString& errorMessage)
{
    return _impl->gl.destroySurface(errorMessage);
}

bool OsmAndAtlasRenderService::initialize(
    const QString& resourcesRoot,
    const QString& styleFile,
    const QStringList& obfFiles,
    int width,
    int height,
    QString& errorMessage)
{
    if (isInitialized())
    {
        errorMessage = QStringLiteral("Atlas service is already initialized");
        return false;
    }
    if (!QGuiApplication::instance())
    {
        errorMessage = QStringLiteral("A QGuiApplication must exist before initializing the offscreen Atlas service");
        return false;
    }
    if (obfFiles.isEmpty() || width < 1 || height < 1)
    {
        errorMessage = QStringLiteral("At least one OBF file and positive framebuffer dimensions are required");
        return false;
    }

    std::fprintf(stderr, "[Atlas init] service: checking offscreen surface\n"); std::fflush(stderr);
    if (!_impl->gl.hasSurface() && !_impl->gl.createSurface(errorMessage))
        return false;
    std::fprintf(stderr, "[Atlas init] service: offscreen surface ready\n"); std::fflush(stderr);

    _impl->ownerThread = QThread::currentThread();
    std::fprintf(stderr, "[Atlas init] service: initializing OpenGL context\n"); std::fflush(stderr);
    if (!_impl->gl.initializeContext(width, height, errorMessage)
        || !_impl->gl.makeCurrent(errorMessage)
        || !_impl->gl.bindFramebuffer(errorMessage))
    {
        _impl->release();
        return false;
    }
    std::fprintf(stderr, "[Atlas init] service: OpenGL context ready\n"); std::fflush(stderr);
    _impl->styles = std::make_shared<OsmAnd::MapStylesCollection>();
    _impl->obfs = std::make_shared<OsmAnd::ObfsCollection>();
    std::fprintf(stderr, "[Atlas init] service: style and OBF collections created\n"); std::fflush(stderr);
    std::fprintf(stderr, "[Atlas init] service: loading style chain\n"); std::fflush(stderr);
    if (!loadStyleChain(styleFile, resourcesRoot, _impl->styles, errorMessage))
    {
        _impl->release();
        return false;
    }
    std::fprintf(stderr, "[Atlas init] service: style chain loaded\n"); std::fflush(stderr);
    QElapsedTimer obfTotalTimer;
    obfTotalTimer.start();
    for (const auto& path : obfFiles) {
        QElapsedTimer obfTimer;
        obfTimer.start();
        std::fprintf(stderr, "[Atlas init] service: adding OBF: %s\n",
            path.toUtf8().constData()); std::fflush(stderr);
        const auto sourceId = _impl->obfs->addFile(path);
        _impl->obfSourceIds.append(sourceId);
        _impl->activeObfPaths.append(path);
        std::fprintf(stderr, "[Atlas timing] obf.addFile ms=%lld path=%s\n",
            static_cast<long long>(obfTimer.elapsed()), path.toUtf8().constData());
        std::fflush(stderr);
    }
    std::fprintf(stderr, "[Atlas timing] obf.addFile.total ms=%lld count=%lld\n",
        static_cast<long long>(obfTotalTimer.elapsed()),
        static_cast<long long>(obfFiles.size()));
    std::fflush(stderr);

    auto styleName = QFileInfo(styleFile).fileName();
    if (styleName.endsWith(QStringLiteral(".render.xml"), Qt::CaseInsensitive))
        styleName.chop(QStringLiteral(".render.xml").size());
    std::fprintf(stderr, "[Atlas init] service: resolving style\n"); std::fflush(stderr);
    const auto mapStyle = _impl->styles->getResolvedStyleByName(styleName);
    if (!mapStyle)
    {
        errorMessage = QStringLiteral("Unable to resolve rendering style: %1").arg(styleName);
        _impl->release();
        return false;
    }

    std::fprintf(stderr, "[Atlas init] service: style resolved; preparing lazy renderer configuration\n"); std::fflush(stderr);
    _impl->width = width;
    _impl->height = height;
    _impl->configureRenderer = [_impl = _impl.get(), mapStyle](
        Impl::RendererState& state, OsmAndAtlasRenderMode mode, QString& rendererError) {
        QElapsedTimer configureTimer;
        configureTimer.start();
        const bool labelsOnly = mode == OsmAndAtlasRenderMode::LabelsOnly;
        const bool noLabels = mode == OsmAndAtlasRenderMode::NoLabels;
        const char* modeName = labelsOnly ? "labels-only" : (noLabels ? "no-labels" : "normal");
        std::fprintf(stderr, "[Atlas init] service: configuring %s renderer\n", modeName); std::fflush(stderr);
        state.environment = std::make_shared<OsmAnd::MapPresentationEnvironment>(mapStyle, 1.0f, 1.0f, 1.0f);
        state.environment->setLocaleLanguageId(QStringLiteral("de"));
        state.primitiviser = std::make_shared<OsmAnd::MapPrimitiviser>(state.environment);
        state.objectsProvider = std::make_shared<OsmAnd::ObfMapObjectsProvider>(
            _impl->obfs, OsmAnd::ObfMapObjectsProvider::Mode::OnlyBinaryMapObjects, kReadLimit);
        state.primitivesProvider = std::make_shared<OsmAnd::MapPrimitivesProvider>(
            state.objectsProvider, state.primitiviser, kTileSize);
        state.symbolsProvider = std::make_shared<TracedMapObjectsSymbolsProvider>(
            state.primitivesProvider, kTileSize, std::shared_ptr<const OsmAnd::SymbolRasterizer>(), true);
        if (!labelsOnly)
        {
            state.rasterProvider = std::make_shared<TracedDetailZoomMapRasterLayerProvider>(
                state.primitivesProvider, _impl->detailZoomOffset);
            state.appliedDetailZoomOffset = _impl->detailZoomOffset;
        }
        state.renderer = OsmAnd::createMapRenderer(OsmAnd::MapRendererClass::AtlasMapRenderer_OpenGL2plus);
        if (!state.renderer)
        {
            rendererError = QStringLiteral("No supported Atlas renderer found");
            return false;
        }
        OsmAnd::MapRendererSetupOptions setup;
        setup.gpuWorkerThreadEnabled = false;
        std::fprintf(stderr,
            "[Atlas OpenGL] vendor=%s renderer=%s version=%s gpuWorkerThreadEnabled=%d\\n",
            _impl->gl.openGlVendor().toUtf8().constData(),
            _impl->gl.openGlRenderer().toUtf8().constData(),
            _impl->gl.openGlVersion().toUtf8().constData(),
            setup.gpuWorkerThreadEnabled ? 1 : 0);
        std::fflush(stderr);
        setup.frameUpdateRequestCallback = [impl = _impl](const OsmAnd::IMapRenderer*) {
            impl->frameUpdateRequests.fetch_add(1, std::memory_order_relaxed);
        };
        setup.displayDensityFactor = 1.0f;
        if (!state.renderer->setup(setup))
        {
            rendererError = QStringLiteral("Atlas renderer setup failed");
            return false;
        }
        auto configuration = std::static_pointer_cast<OsmAnd::AtlasMapRendererConfiguration>(
            state.renderer->getConfiguration());
        configuration->referenceTileSizeOnScreenInPixels = static_cast<float>(kTileSize);
        state.renderer->setConfiguration(configuration);
        state.renderer->setFieldOfView(16.5f);
        state.renderer->setElevationAngle(90.0f);
        if (labelsOnly)
        {
            auto debugSettings = state.renderer->getDebugSettings();
            if (!debugSettings)
            {
                rendererError = QStringLiteral("Atlas renderer debug settings are unavailable");
                return false;
            }
            debugSettings->disableSkyStage = true;
            debugSettings->disableMapLayersStage = true;
            state.renderer->setDebugSettings(debugSettings);
            state.renderer->resetMapTarget();
        }
        else
            state.renderer->setMapLayerProvider(0, state.rasterProvider);
        if (!noLabels)
            state.renderer->addSymbolsProvider(state.symbolsProvider);
        state.renderer->setResourceWorkerThreadsLimit(
            static_cast<unsigned int>(std::clamp(QThread::idealThreadCount(), 4, 8)));
        state.renderer->setWindowSize(OsmAnd::PointI(_impl->width, _impl->height), true);
        state.renderer->setViewport(OsmAnd::AreaI(0, 0, _impl->height, _impl->width), true);
        state.renderer->setViewportScale(1.0f, true);
        state.renderer->setViewportShift(_impl->width / 2, _impl->height / 2, true);
        std::fprintf(stderr, "[Atlas timing] renderer.configure mode=%s ms=%lld\n",
            modeName, static_cast<long long>(configureTimer.elapsed()));
        std::fflush(stderr);
        return true;
    };
    // Only the normal renderer is created at startup. Other modes are lazy and retained.
    if (!_impl->ensureRenderer(OsmAndAtlasRenderMode::Normal, errorMessage))
    {
        _impl->release();
        return false;
    }
    _impl->configured = true;
    std::fprintf(stderr, "[Atlas init] service: initialization complete\n"); std::fflush(stderr);
    return true;
}

bool OsmAndAtlasRenderService::resize(int width, int height, QString& errorMessage)
{
    QElapsedTimer resizeTimer;
    resizeTimer.start();
    if (!isInitialized() || !_impl->onOwnerThread(errorMessage))
        return false;
    if (width < 1 || height < 1)
    {
        errorMessage = QStringLiteral("Framebuffer dimensions must be positive");
        return false;
    }
    const auto previousWidth = _impl->width;
    const auto previousHeight = _impl->height;
    if (!_impl->gl.makeCurrent(errorMessage))
        return false;
    if (!_impl->gl.resizeFramebuffer(width, height, errorMessage)
        || !_impl->gl.bindFramebuffer(errorMessage))
        return false;
    _impl->width = width;
    _impl->height = height;
    for (auto* state : { &_impl->normal, &_impl->noLabels, &_impl->labels })
    {
        if (!state->renderer)
            continue;
        state->renderer->setWindowSize(OsmAnd::PointI(width, height), true);
        state->renderer->setViewport(OsmAnd::AreaI(0, 0, height, width), true);
        state->renderer->setViewportShift(width / 2, height / 2, true);
    }
    std::fprintf(stderr,
        "[Atlas timing] framebuffer.resize from=%dx%d to=%dx%d totalMs=%.3f\n",
        previousWidth, previousHeight, width, height,
        static_cast<double>(resizeTimer.nsecsElapsed()) / 1000000.0);
    std::fflush(stderr);
    return true;
}


bool OsmAndAtlasRenderService::setActiveObfMaps(const QStringList& obfFiles, QString& errorMessage)
{
    if (!isInitialized() || !_impl->onOwnerThread(errorMessage))
        return false;
    if (obfFiles.isEmpty()) {
        errorMessage = QStringLiteral("At least one active OBF file is required.");
        return false;
    }
    if (!_impl->gl.makeCurrent(errorMessage))
        return false;

    QStringList requestedPaths;
    for (const auto& obfFile : obfFiles) {
        const QFileInfo info(obfFile);
        const auto requestedPath = info.canonicalFilePath().isEmpty()
            ? info.absoluteFilePath() : info.canonicalFilePath();
        if (requestedPath.isEmpty() || !QFileInfo::exists(requestedPath)) {
            errorMessage = QStringLiteral("Selected OBF file does not exist: %1").arg(obfFile);
            return false;
        }
        bool duplicate = false;
        for (const auto& existing : requestedPaths) {
            if (existing.compare(requestedPath, Qt::CaseInsensitive) == 0) {
                duplicate = true;
                break;
            }
        }
        if (!duplicate)
            requestedPaths.append(requestedPath);
    }
    if (requestedPaths.isEmpty()) {
        errorMessage = QStringLiteral("Active OBF selection is empty.");
        return false;
    }

    auto samePath = [](const QString& a, const QString& b) {
        return a.compare(b, Qt::CaseInsensitive) == 0;
    };
    bool membershipChanged = requestedPaths.size() != _impl->activeObfPaths.size();
    if (!membershipChanged) {
        for (const auto& currentPath : _impl->activeObfPaths) {
            bool found = false;
            for (const auto& requestedPath : requestedPaths) {
                if (samePath(currentPath, requestedPath)) { found = true; break; }
            }
            if (!found) { membershipChanged = true; break; }
        }
    }
    if (!membershipChanged) {
        QList<OsmAnd::ObfsCollection::SourceOriginId> reorderedIds;
        for (const auto& requestedPath : requestedPaths) {
            for (int index = 0; index < _impl->activeObfPaths.size(); ++index) {
                if (samePath(_impl->activeObfPaths.at(index), requestedPath)) {
                    reorderedIds.append(_impl->obfSourceIds.at(index));
                    break;
                }
            }
        }
        _impl->activeObfPaths = requestedPaths;
        _impl->obfSourceIds = reorderedIds;
        return true;
    }

    // Reuse registrations for OBFs shared by adjacent tile candidate sets.
    // Only newly needed files are added and only obsolete files are removed.
    QList<OsmAnd::ObfsCollection::SourceOriginId> replacementIds;
    QList<OsmAnd::ObfsCollection::SourceOriginId> addedIds;
    for (const auto& requestedPath : requestedPaths) {
        bool reused = false;
        for (int index = 0; index < _impl->activeObfPaths.size(); ++index) {
            if (samePath(_impl->activeObfPaths.at(index), requestedPath)) {
                replacementIds.append(_impl->obfSourceIds.at(index));
                reused = true;
                break;
            }
        }
        if (reused)
            continue;

        const auto sourceId = _impl->obfs->addFile(requestedPath);
        bool registered = false;
        for (const auto& file : _impl->obfs->getObfFiles()) {
            if (!file)
                continue;
            const QFileInfo fileInfo(file->filePath);
            const auto filePath = fileInfo.canonicalFilePath().isEmpty()
                ? fileInfo.absoluteFilePath() : fileInfo.canonicalFilePath();
            if (samePath(filePath, requestedPath)) { registered = true; break; }
        }
        if (!registered) {
            for (const auto id : addedIds)
                _impl->obfs->remove(id);
            _impl->obfs->remove(sourceId);
            errorMessage = QStringLiteral("OsmAnd Core could not register OBF file: %1").arg(requestedPath);
            return false;
        }
        replacementIds.append(sourceId);
        addedIds.append(sourceId);
    }

    for (int index = 0; index < _impl->activeObfPaths.size(); ++index) {
        const auto& currentPath = _impl->activeObfPaths.at(index);
        bool retained = false;
        for (const auto& requestedPath : requestedPaths) {
            if (samePath(currentPath, requestedPath)) { retained = true; break; }
        }
        if (!retained && !_impl->obfs->remove(_impl->obfSourceIds.at(index))) {
            for (const auto id : addedIds)
                _impl->obfs->remove(id);
            errorMessage = QStringLiteral("Could not remove an obsolete OBF source registration.");
            return false;
        }
    }

    _impl->obfSourceIds = replacementIds;
    _impl->activeObfPaths = requestedPaths;
    for (auto* state : { &_impl->normal, &_impl->noLabels, &_impl->labels }) {
        if (!state->renderer)
            continue;
        state->renderer->reloadEverything();
        if (state->rasterProvider)
            state->renderer->setMapLayerProvider(0, state->rasterProvider, true);
        state->renderer->forcedFrameInvalidate();
    }
    return true;
}

bool OsmAndAtlasRenderService::setActiveObfMap(const QString& obfFile, QString& errorMessage)
{
    return setActiveObfMaps(QStringList{ obfFile }, errorMessage);
}

bool OsmAndAtlasRenderService::setRenderMode(OsmAndAtlasRenderMode mode, QString& errorMessage)
{
    if (!isInitialized() || !_impl->onOwnerThread(errorMessage))
        return false;
    switch (mode)
    {
    case OsmAndAtlasRenderMode::Normal:
    case OsmAndAtlasRenderMode::NoLabels:
    case OsmAndAtlasRenderMode::LabelsOnly:
        if (!_impl->gl.makeCurrent(errorMessage) ||
            !_impl->ensureRenderer(mode, errorMessage))
            return false;
        _impl->activeMode = mode;
        return true;
    }
    errorMessage = QStringLiteral("Unsupported Atlas render mode");
    return false;
}

bool OsmAndAtlasRenderService::render(
    double longitude,
    double latitude,
    double zoom,
    QByteArray& rgba,
    int& width,
    int& height,
    int& stride,
    QString& errorMessage,
    QString& alphaDiagnostics,
    int timeoutMs,
    double detailZoom,
    int outputWidth,
    int outputHeight)
{
    rgba.clear();
    alphaDiagnostics.clear();
    width = height = stride = 0;
    if (!isInitialized() || !_impl->onOwnerThread(errorMessage))
        return false;
    if (timeoutMs < 1)
    {
        errorMessage = QStringLiteral("Render timeout must be positive");
        return false;
    }
    if (!std::isfinite(detailZoom) || detailZoom < -1.0 || detailZoom > 1.0)
    {
        errorMessage = QStringLiteral("Atlas detail zoom must be between -1.0 and 1.0");
        return false;
    }
    const int requestedOutputWidth = outputWidth > 0 ? outputWidth : _impl->width;
    const int requestedOutputHeight = outputHeight > 0 ? outputHeight : _impl->height;
    if (requestedOutputWidth > _impl->width || requestedOutputHeight > _impl->height)
    {
        errorMessage = QStringLiteral("Atlas output dimensions cannot exceed the framebuffer dimensions");
        return false;
    }
    const int framebufferWidth = _impl->width;
    const int framebufferHeight = _impl->height;
    QElapsedTimer firstRenderTimer;
    firstRenderTimer.start();
    if (!_impl->gl.makeCurrent(errorMessage) || !_impl->gl.bindFramebuffer(errorMessage))
        return false;
    const auto requestedDetailZoomOffset = static_cast<int>(std::lround(detailZoom * 2.0));
    _impl->detailZoomOffset = requestedDetailZoomOffset;
    const bool labelsOnly = _impl->activeMode == OsmAndAtlasRenderMode::LabelsOnly;
    auto& state = _impl->activeMode == OsmAndAtlasRenderMode::LabelsOnly
        ? _impl->labels
        : (_impl->activeMode == OsmAndAtlasRenderMode::NoLabels ? _impl->noLabels : _impl->normal);
    auto& renderer = state.renderer;
    if (!renderer)
    {
        errorMessage = QStringLiteral("Selected Atlas renderer is unavailable");
        return false;
    }
    if (!labelsOnly && requestedDetailZoomOffset != state.appliedDetailZoomOffset)
    {
        state.rasterProvider = std::make_shared<TracedDetailZoomMapRasterLayerProvider>(
            state.primitivesProvider, requestedDetailZoomOffset);
        renderer->setMapLayerProvider(0, state.rasterProvider, true);
        state.appliedDetailZoomOffset = requestedDetailZoomOffset;
    }
    const auto target = OsmAnd::Utilities::convertLatLonTo31(OsmAnd::LatLon(latitude, longitude));
    renderer->setTarget(target, true);
    // MapLibre requests a 1024px image for one XYZ tile. OsmAnd's renderer
    // uses 256px as its reference tile size, so compensate the native zoom by
    // log2(outputWidth / referenceTileSize) to keep the XYZ geographic extent.
    const auto zoomCompensation = std::log2(static_cast<double>(requestedOutputWidth) / kTileSize);
    const auto renderZoom = zoom + zoomCompensation;
    renderer->setZoom(static_cast<float>(renderZoom), true);
    std::fprintf(stderr,
        "[Atlas tile geometry] xyzZoom=%.3f output=%dx%d framebuffer=%dx%d referenceTile=%d "
        "zoomCompensation=%.3f renderZoom=%.3f centerLon=%.9f centerLat=%.9f\n",
        zoom, requestedOutputWidth, requestedOutputHeight, framebufferWidth, framebufferHeight, kTileSize,
        zoomCompensation, renderZoom, longitude, latitude);
    std::fflush(stderr);
    renderer->setAzimuth(0.0f, true);
    renderer->setElevationAngle(90.0f, true);
    renderer->setDetailedDistance(0.5f, true);
    renderer->setSymbolsOpacity(1.0f, true);
    if (!renderer->isRenderingInitialized())
    {
        QElapsedTimer initializeTimer;
        initializeTimer.start();
        if (!renderer->initializeRendering(true))
        {
            errorMessage = QStringLiteral("Atlas initializeRendering failed");
            return false;
        }
        const auto modeName = labelsOnly ? "labels-only" :
            (_impl->activeMode == OsmAndAtlasRenderMode::NoLabels ? "no-labels" : "normal");
        std::fprintf(stderr, "[Atlas timing] renderer.initializeRendering mode=%s ms=%lld\n",
            modeName, static_cast<long long>(initializeTimer.elapsed()));
        std::fflush(stderr);
    }

    // Match the QWidget renderer's paintGL clear on every frame. Labels-only
    // frames must start transparent so the symbol stage preserves alpha.
    auto* functions = QOpenGLContext::currentContext()->functions();
    constexpr bool debugAlpha = true; // Keep the two alpha-stage probes enabled until labels-only transparency is resolved.
    const auto readAlphaStage = [functions](const char* stage)
    {
        GLint alphaBits = -1;
        GLboolean colorMask[4] = { GL_FALSE, GL_FALSE, GL_FALSE, GL_FALSE };
        GLubyte pixel[4] = { 0, 0, 0, 0 };
        functions->glGetIntegerv(GL_ALPHA_BITS, &alphaBits);
        functions->glGetBooleanv(GL_COLOR_WRITEMASK, colorMask);
        functions->glReadPixels(0, 0, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, pixel);
        const auto glError = functions->glGetError();
        return QStringLiteral("%1{alphaBits=%2,colorMask=%3%4%5%6,pixel=%7/%8/%9/%10,glError=0x%11}")
            .arg(QString::fromLatin1(stage))
            .arg(alphaBits)
            .arg(colorMask[0] == GL_TRUE ? 1 : 0)
            .arg(colorMask[1] == GL_TRUE ? 1 : 0)
            .arg(colorMask[2] == GL_TRUE ? 1 : 0)
            .arg(colorMask[3] == GL_TRUE ? 1 : 0)
            .arg(pixel[0]).arg(pixel[1]).arg(pixel[2]).arg(pixel[3])
            .arg(glError, 0, 16);
    };
    const auto scissorEnabled = functions->glIsEnabled(GL_SCISSOR_TEST) == GL_TRUE;
    if (scissorEnabled)
        functions->glDisable(GL_SCISSOR_TEST);
    // glClear respects GL_COLOR_WRITEMASK. OsmAnd's previous normal frame can
    // leave the alpha channel masked, so explicitly enable all channels before
    // clearing a labels-only frame to transparency.
    functions->glColorMask(GL_TRUE, GL_TRUE, GL_TRUE, GL_TRUE);
    const auto clearValue = labelsOnly ? 0.0f : 1.0f;
    functions->glClearColor(
        labelsOnly ? 0.0f : 0.53f,
        labelsOnly ? 0.0f : 0.65f,
        labelsOnly ? 0.0f : 0.76f,
        clearValue);
    functions->glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);
    if (debugAlpha)
        alphaDiagnostics = readAlphaStage("after_clear");
    if (scissorEnabled)
        functions->glEnable(GL_SCISSOR_TEST);

    // Capture only Core GPU upload failures during this render. The helper uses
    // Node-API, so this is independent of the legacy executable's stdio protocol.
    const auto modeName = labelsOnly ? QStringLiteral("labels-only") :
        (_impl->activeMode == OsmAndAtlasRenderMode::NoLabels ? QStringLiteral("no-labels") : QStringLiteral("normal"));
    const auto tileZoom = static_cast<int>(std::floor(zoom));
    const auto tileCount = std::ldexp(1.0, tileZoom);
    const auto latitudeRadians = std::clamp(latitude, -85.05112878, 85.05112878)
        * 3.14159265358979323846 / 180.0;
    const auto tileX = static_cast<long long>(std::floor((longitude + 180.0) / 360.0 * tileCount));
    const auto tileY = static_cast<long long>(std::floor(
        (1.0 - std::asinh(std::tan(latitudeRadians)) / 3.14159265358979323846) * 0.5 * tileCount));
    const auto resourceContext = QStringLiteral("[mode=%1][tile=z%2/x%3/y%4][zoom=%5][lon=%6][lat=%7]")
        .arg(modeName)
        .arg(tileZoom)
        .arg(tileX)
        .arg(tileY)
        .arg(zoom, 0, 'f', 3)
        .arg(longitude, 0, 'f', 7)
        .arg(latitude, 0, 'f', 7);
    ScopedAtlasResourceLogCapture coreLogCapture(OsmAnd::LogSeverityLevel::Error, resourceContext);

    const bool captureTimingLog = atlasTimingLogEnabled();
    QStringList timingStateSamples;
    QElapsedTimer elapsed;
    elapsed.start();
    unsigned int frameCount = 0;
    unsigned int preparedFrameCount = 0;
    bool lastFramePrepared = false;
    qint64 updateTotalNs = 0;
    qint64 prepareTotalNs = 0;
    qint64 renderTotalNs = 0;
    qint64 eventTotalNs = 0;
    qint64 sleepTotalNs = 0;
    qint64 updateMaxNs = 0;
    qint64 prepareMaxNs = 0;
    qint64 renderMaxNs = 0;
    qint64 eventMaxNs = 0;
    qint64 sleepMaxNs = 0;
    unsigned int peakActiveRequests = 0;
    unsigned int callbacksAtIdleFrame = 0;
    QString snapshotDiagnosticsAtIdle;
    const auto callbacksBefore = _impl->frameUpdateRequests.load(std::memory_order_relaxed);
    QElapsedTimer phaseTimer;
    while (elapsed.elapsed() < timeoutMs)
    {
        phaseTimer.start();
        renderer->update();
        auto phaseNs = phaseTimer.nsecsElapsed();
        updateTotalNs += phaseNs;
        updateMaxNs = std::max(updateMaxNs, phaseNs);

        phaseTimer.start();
        lastFramePrepared = renderer->prepareFrame();
        phaseNs = phaseTimer.nsecsElapsed();
        prepareTotalNs += phaseNs;
        prepareMaxNs = std::max(prepareMaxNs, phaseNs);
        if (lastFramePrepared)
        {
            ++preparedFrameCount;
            phaseTimer.start();
            renderer->renderFrame();
            phaseNs = phaseTimer.nsecsElapsed();
            renderTotalNs += phaseNs;
            renderMaxNs = std::max(renderMaxNs, phaseNs);
        }
        ++frameCount;
        peakActiveRequests = std::max(peakActiveRequests, renderer->getActiveResourceRequestsCount());

        phaseTimer.start();
        QCoreApplication::processEvents(QEventLoop::AllEvents, 5);
        phaseNs = phaseTimer.nsecsElapsed();
        eventTotalNs += phaseNs;
        eventMaxNs = std::max(eventMaxNs, phaseNs);

        const bool frameIdle = renderer->isIdle();
        const bool frameInvalidated = renderer->isFrameInvalidated();
        const auto frameActiveRequests = renderer->getActiveResourceRequestsCount();
        if (frameCount <= 3 || frameCount % 10 == 0 || (frameIdle && !frameInvalidated))
        {
            // Query the actual renderer reason at every sampled frame. The Core
            // resource dump is emitted at Debug severity, so keep the logger at
            // Error for this lightweight state query and enable Debug only for
            // the one full resource snapshot.
            static std::atomic<bool> resourceSnapshotCaptured{false};
            const bool captureResourceSnapshot = captureTimingLog && frameCount >= 10 &&
                !frameIdle && !resourceSnapshotCaptured.exchange(true, std::memory_order_acq_rel);
            coreLogCapture.setThreshold(OsmAnd::LogSeverityLevel::Error);
            QString frameReasonText = renderer->getNotIdleReason();
            if (captureResourceSnapshot)
            {
                coreLogCapture.setThreshold(OsmAnd::LogSeverityLevel::Debug);
                coreLogCapture.beginDebugCapture();
                appendAtlasResourceLog(atlasResourceLogPath(), resourceContext,
                    QStringLiteral("resource-snapshot: capturing the first outstanding Core resource states."));
                frameReasonText = renderer->getNotIdleReason();
                coreLogCapture.setThreshold(OsmAnd::LogSeverityLevel::Error);
            }
            const auto frameReason = frameReasonText.toUtf8();
            if (captureTimingLog)
            {
                timingStateSamples.append(
                    QStringLiteral("render-state frame=%1 elapsedMs=%2 idle=%3 invalidated=%4 activeRequests=%5 prepared=%6 mapLayerPending=%7 mapLayerRunning=%8 symbolsPending=%9 symbolsRunning=%10 poolActive=%11 reason=%12")
                        .arg(frameCount)
                        .arg(elapsed.elapsed())
                        .arg(frameIdle ? 1 : 0)
                        .arg(frameInvalidated ? 1 : 0)
                        .arg(frameActiveRequests)
                        .arg(lastFramePrepared ? 1 : 0)
                        .arg(atlasMapLayerTraceCounters().pending.load(std::memory_order_acquire))
                        .arg(atlasMapLayerTraceCounters().running.load(std::memory_order_acquire))
                        .arg(atlasSymbolsTraceCounters().pending.load(std::memory_order_acquire))
                        .arg(atlasSymbolsTraceCounters().running.load(std::memory_order_acquire))
                        .arg(QThreadPool::globalInstance()->activeThreadCount())
                        .arg(frameReasonText));
            }
            std::fprintf(stderr,
                "[Atlas state] frame=%u elapsedMs=%lld idle=%d invalidated=%d "
                "activeRequests=%u prepared=%d reason=%s\\n",
                frameCount, static_cast<long long>(elapsed.elapsed()),
                frameIdle ? 1 : 0, frameInvalidated ? 1 : 0,
                frameActiveRequests, lastFramePrepared ? 1 : 0,
                frameReason.constData());
            std::fflush(stderr);
        }
        if (frameIdle && !frameInvalidated)
        {
            callbacksAtIdleFrame =
                _impl->frameUpdateRequests.load(std::memory_order_relaxed) - callbacksBefore;
            snapshotDiagnosticsAtIdle = renderer->getCollectionSnapshotDiagnostics();
            break;
        }

        phaseTimer.start();
        QThread::msleep(16);
        phaseNs = phaseTimer.nsecsElapsed();
        sleepTotalNs += phaseNs;
        sleepMaxNs = std::max(sleepMaxNs, phaseNs);
    }
    if (captureTimingLog)
    {
        for (const auto& sample : timingStateSamples)
            appendAtlasResourceLog(atlasResourceLogPath(), resourceContext, sample);
    }
    const auto activeRequestsAtEnd = renderer->getActiveResourceRequestsCount();
    const bool renderIdle = renderer->isIdle();
    const bool frameInvalidated = renderer->isFrameInvalidated();
    QString notIdleReason;
    if (!renderIdle)
    {
        // Capture every Core Debug message only during this snapshot call.
        // First emit a marker through the exact Logger instance with our sink attached.
        coreLogCapture.setThreshold(OsmAnd::LogSeverityLevel::Debug);
        coreLogCapture.beginDebugCapture();
        appendAtlasResourceLog(atlasResourceLogPath(), resourceContext,
            QStringLiteral("resource-dump-request: renderer is not idle; collecting Core resource snapshot."));
        appendAtlasResourceLog(atlasResourceLogPath(), resourceContext,
            QStringLiteral("provider-summary: mapLayer pending=%1 running=%2; symbols pending=%3 running=%4; globalPool active=%5 max=%6")
                .arg(atlasMapLayerTraceCounters().pending.load(std::memory_order_acquire))
                .arg(atlasMapLayerTraceCounters().running.load(std::memory_order_acquire))
                .arg(atlasSymbolsTraceCounters().pending.load(std::memory_order_acquire))
                .arg(atlasSymbolsTraceCounters().running.load(std::memory_order_acquire))
                .arg(QThreadPool::globalInstance()->activeThreadCount())
                .arg(QThreadPool::globalInstance()->maxThreadCount()));
        coreLogCapture.writeLoggerSelfTest();
        notIdleReason = renderer->getNotIdleReason();
        appendAtlasResourceLog(atlasResourceLogPath(), resourceContext,
            QStringLiteral("getNotIdleReason returned: %1").arg(notIdleReason));
    }
    else
        notIdleReason = renderer->getNotIdleReason();
    const auto reasonUtf8 = notIdleReason.toUtf8();
    const auto callbacksAfterLoop =
        _impl->frameUpdateRequests.load(std::memory_order_relaxed) - callbacksBefore;
    const auto callbacksDuringRender = callbacksAfterLoop;
    std::fprintf(stderr,
        "[Atlas timing] render.loop mode=%s totalMs=%.3f frames=%u prepared=%u "
        "updateMs=%.3f/updateMaxMs=%.3f prepareMs=%.3f/prepareMaxMs=%.3f "
        "renderMs=%.3f/renderMaxMs=%.3f eventsMs=%.3f/eventsMaxMs=%.3f "
        "sleepMs=%.3f/sleepMaxMs=%.3f activeReqPeak=%u activeReqEnd=%u "
        "callbacks=%u callbacksAtIdle=%u callbacksAfterLoop=%u idle=%d invalidated=%d reason=%s\n",
        labelsOnly ? "labels-only" :
            (_impl->activeMode == OsmAndAtlasRenderMode::NoLabels ? "no-labels" : "normal"),
        static_cast<double>(elapsed.nsecsElapsed()) / 1000000.0,
        frameCount, preparedFrameCount,
        static_cast<double>(updateTotalNs) / 1000000.0,
        static_cast<double>(updateMaxNs) / 1000000.0,
        static_cast<double>(prepareTotalNs) / 1000000.0,
        static_cast<double>(prepareMaxNs) / 1000000.0,
        static_cast<double>(renderTotalNs) / 1000000.0,
        static_cast<double>(renderMaxNs) / 1000000.0,
        static_cast<double>(eventTotalNs) / 1000000.0,
        static_cast<double>(eventMaxNs) / 1000000.0,
        static_cast<double>(sleepTotalNs) / 1000000.0,
        static_cast<double>(sleepMaxNs) / 1000000.0,
        peakActiveRequests, activeRequestsAtEnd, callbacksDuringRender,
        callbacksAtIdleFrame, callbacksAfterLoop,
        renderIdle ? 1 : 0, frameInvalidated ? 1 : 0, reasonUtf8.constData());
    std::fflush(stderr);
    if (captureTimingLog)
    {
        appendAtlasResourceLog(atlasResourceLogPath(), resourceContext,
            QStringLiteral("render-loop mode=%1 totalMs=%2 frames=%3 prepared=%4 "
                "updateMs=%5 updateMaxMs=%6 prepareMs=%7 prepareMaxMs=%8 "
                "renderMs=%9 renderMaxMs=%10 eventsMs=%11 eventsMaxMs=%12 "
                "sleepMs=%13 sleepMaxMs=%14 activeReqPeak=%15 activeReqEnd=%16 "
                "callbacks=%17 callbacksAtIdle=%18 callbacksAfterLoop=%19 idle=%20 invalidated=%21")
                .arg(labelsOnly ? QStringLiteral("labels-only") :
                    (_impl->activeMode == OsmAndAtlasRenderMode::NoLabels
                        ? QStringLiteral("no-labels") : QStringLiteral("normal")))
                .arg(static_cast<double>(elapsed.nsecsElapsed()) / 1000000.0, 0, 'f', 3)
                .arg(frameCount).arg(preparedFrameCount)
                .arg(static_cast<double>(updateTotalNs) / 1000000.0, 0, 'f', 3)
                .arg(static_cast<double>(updateMaxNs) / 1000000.0, 0, 'f', 3)
                .arg(static_cast<double>(prepareTotalNs) / 1000000.0, 0, 'f', 3)
                .arg(static_cast<double>(prepareMaxNs) / 1000000.0, 0, 'f', 3)
                .arg(static_cast<double>(renderTotalNs) / 1000000.0, 0, 'f', 3)
                .arg(static_cast<double>(renderMaxNs) / 1000000.0, 0, 'f', 3)
                .arg(static_cast<double>(eventTotalNs) / 1000000.0, 0, 'f', 3)
                .arg(static_cast<double>(eventMaxNs) / 1000000.0, 0, 'f', 3)
                .arg(static_cast<double>(sleepTotalNs) / 1000000.0, 0, 'f', 3)
                .arg(static_cast<double>(sleepMaxNs) / 1000000.0, 0, 'f', 3)
                .arg(peakActiveRequests).arg(activeRequestsAtEnd)
                .arg(callbacksDuringRender).arg(callbacksAtIdleFrame).arg(callbacksAfterLoop)
                .arg(renderIdle ? 1 : 0).arg(frameInvalidated ? 1 : 0));
    }
    if (!renderIdle || frameInvalidated)
    {
        const auto snapshotDiagnosticsAtEnd = renderer->getCollectionSnapshotDiagnostics();
        errorMessage = QStringLiteral(
            "Atlas rendering did not settle within %1 ms "
            "(elapsedMs=%2, activeRequestsEnd=%3, activeRequestsPeak=%4, "
            "mapLayerPending=%5, mapLayerRunning=%6, symbolsPending=%7, symbolsRunning=%8, "
            "reason=%9, frames=%10, preparedFrames=%11, lastFramePrepared=%12, "
            "frameUpdateCallbacks=%13, callbacksAtIdle=%14, callbacksAfterLoop=%15, idle=%16, invalidated=%17, "
            "snapshotAtIdle=[%18], snapshotAtEnd=[%19])")
            .arg(timeoutMs)
            .arg(elapsed.elapsed())
            .arg(activeRequestsAtEnd)
            .arg(peakActiveRequests)
            .arg(atlasMapLayerTraceCounters().pending.load(std::memory_order_acquire))
            .arg(atlasMapLayerTraceCounters().running.load(std::memory_order_acquire))
            .arg(atlasSymbolsTraceCounters().pending.load(std::memory_order_acquire))
            .arg(atlasSymbolsTraceCounters().running.load(std::memory_order_acquire))
            .arg(notIdleReason)
            .arg(frameCount)
            .arg(preparedFrameCount)
            .arg(lastFramePrepared ? QStringLiteral("true") : QStringLiteral("false"))
            .arg(callbacksDuringRender)
            .arg(callbacksAtIdleFrame)
            .arg(callbacksAfterLoop)
            .arg(renderIdle ? QStringLiteral("true") : QStringLiteral("false"))
            .arg(frameInvalidated ? QStringLiteral("true") : QStringLiteral("false"))
            .arg(snapshotDiagnosticsAtIdle)
            .arg(snapshotDiagnosticsAtEnd);
        return false;
    }

    if (debugAlpha)
        alphaDiagnostics += QStringLiteral(";") + readAlphaStage("after_osmand_render");

    QElapsedTimer readbackTimer;
    readbackTimer.start();
    QByteArray bottomUp;
    if (!_impl->gl.readRgba(bottomUp, width, height, stride, errorMessage))
        return false;
    const auto readbackMs = static_cast<double>(readbackTimer.nsecsElapsed()) / 1000000.0;

    QElapsedTimer flipTimer;
    flipTimer.start();
    const QImage source(reinterpret_cast<const uchar*>(bottomUp.constData()),
        width, height, stride, QImage::Format_RGBA8888);
    const auto fullTopDown = source.mirrored(false, true);
    const auto flipMs = static_cast<double>(flipTimer.nsecsElapsed()) / 1000000.0;

    QElapsedTimer cropTimer;
    cropTimer.start();
    QImage topDown = fullTopDown;
    if (requestedOutputWidth != framebufferWidth || requestedOutputHeight != framebufferHeight)
    {
        const int cropX = (framebufferWidth - requestedOutputWidth) / 2;
        const int cropY = (framebufferHeight - requestedOutputHeight) / 2;
        topDown = fullTopDown.copy(cropX, cropY, requestedOutputWidth, requestedOutputHeight);
    }
    const auto cropMs = static_cast<double>(cropTimer.nsecsElapsed()) / 1000000.0;
    width = topDown.width();
    height = topDown.height();
    stride = static_cast<int>(topDown.bytesPerLine());
    if (labelsOnly) {
        const auto diagnosticPath = qEnvironmentVariable("LUMASCOPE_OSMAND_LABELS_ONLY_PNG");
        if (!diagnosticPath.isEmpty()) {
            const QFileInfo outputInfo(diagnosticPath);
            QDir().mkpath(outputInfo.absolutePath());
            const bool saved = topDown.save(diagnosticPath, "PNG");
            alphaDiagnostics += QStringLiteral(";labelsPng=%1;labelsPngSaved=%2")
                .arg(diagnosticPath, saved ? QStringLiteral("true") : QStringLiteral("false"));
        }
    }
    QElapsedTimer outputCopyTimer;
    outputCopyTimer.start();
    rgba = QByteArray(reinterpret_cast<const char*>(topDown.constBits()),
        static_cast<qsizetype>(topDown.sizeInBytes()));
    const auto outputCopyMs = static_cast<double>(outputCopyTimer.nsecsElapsed()) / 1000000.0;
    std::fprintf(stderr,
        "[Atlas timing] render.postprocess framebuffer=%dx%d output=%dx%d "
        "readbackMs=%.3f flipMs=%.3f cropMs=%.3f outputCopyMs=%.3f outputBytes=%lld\n",
        framebufferWidth, framebufferHeight, width, height,
        readbackMs, flipMs, cropMs, outputCopyMs,
        static_cast<long long>(rgba.size()));
    std::fflush(stderr);
    if (captureTimingLog)
    {
        appendAtlasResourceLog(atlasResourceLogPath(), resourceContext,
            QStringLiteral("render-postprocess readbackMs=%1 flipMs=%2 cropMs=%3 outputCopyMs=%4 outputBytes=%5")
                .arg(readbackMs, 0, 'f', 3).arg(flipMs, 0, 'f', 3)
                .arg(cropMs, 0, 'f', 3).arg(outputCopyMs, 0, 'f', 3)
                .arg(rgba.size()));
    }
    if (!rgba.isEmpty() && !state.firstRenderCompleted)
    {
        const auto modeName = labelsOnly ? "labels-only" :
            (_impl->activeMode == OsmAndAtlasRenderMode::NoLabels ? "no-labels" : "normal");
        std::fprintf(stderr, "[Atlas timing] renderer.firstRender mode=%s totalMs=%lld frames=%u preparedFrames=%u\n",
            modeName, static_cast<long long>(firstRenderTimer.elapsed()), frameCount, preparedFrameCount);
        std::fflush(stderr);
        state.firstRenderCompleted = true;
    }
    return !rgba.isEmpty();
}

void OsmAndAtlasRenderService::shutdown()
{
    if (!_impl)
        return;

    // Renderer and OpenGL context belong to the dedicated worker thread.
    // The QOffscreenSurface belongs to the QGuiApplication thread and must
    // be destroyed separately there via destroySurface().
    _impl->release();
}

bool OsmAndAtlasRenderService::isInitialized() const
{
    return _impl && _impl->configured && _impl->normal.renderer && _impl->gl.isInitialized();
}

int OsmAndAtlasRenderService::shutdownStage() const
{
    return _impl ? _impl->shutdownStage.load(std::memory_order_acquire) : -1;
}