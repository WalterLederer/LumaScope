#include "osmand_core_runtime.h"
#include "osmand_offscreen_gl_context.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <iostream>
#include <iomanip>
#include <memory>
#include <vector>

#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QGuiApplication>
#include <QImage>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QCoreApplication>
#include <QEvent>
#include <QOpenGLContext>
#include <QOpenGLExtraFunctions>
#include <QOpenGLFunctions>
#include <QThread>
#include <QXmlStreamReader>

#include <OsmAndCore/ObfsCollection.h>
#include <OsmAndCore/Utilities.h>
#include <OsmAndCore/Map/AtlasMapRendererConfiguration.h>
#include <OsmAndCore/Map/IMapRenderer.h>
#include <OsmAndCore/Map/MapObjectsSymbolsProvider.h>
#include <OsmAndCore/Map/MapPresentationEnvironment.h>
#include <OsmAndCore/Map/MapPrimitivesProvider.h>
#include <OsmAndCore/Map/MapPrimitiviser.h>
#include <OsmAndCore/Map/MapRasterLayerProvider_Software.h>
#include <OsmAndCore/Map/MapStylesCollection.h>
#include <OsmAndCore/Map/ObfMapObjectsProvider.h>

class OffscreenAtlasRasterLayerProvider final : public OsmAnd::MapRasterLayerProvider_Software
{
public:
    explicit OffscreenAtlasRasterLayerProvider(
        const std::shared_ptr<OsmAnd::MapPrimitivesProvider>& primitivesProvider)
        : OsmAnd::MapRasterLayerProvider_Software(primitivesProvider, true, true, true)
    {
    }

    bool obtainData(
        const OsmAnd::IMapDataProvider::Request& request,
        std::shared_ptr<OsmAnd::IMapDataProvider::Data>& outData,
        std::shared_ptr<OsmAnd::Metric>* const pOutMetric = nullptr) override
    {
        return OsmAnd::MapRasterLayerProvider_Software::obtainData(request, outData, pOutMetric);
    }

    void obtainDataAsync(
        const OsmAnd::IMapDataProvider::Request& request,
        const OsmAnd::IMapDataProvider::ObtainDataAsyncCallback callback,
        const bool collectMetric = false) override
    {
        OsmAnd::MapRasterLayerProvider_Software::obtainDataAsync(request, callback, collectMetric);
    }
};

namespace
{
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
}

int main(int argc, char* argv[])
{
    if (argc < 5 || argc > 8)
    {
        std::cerr << "Usage: osmand_atlas_offscreen_renderer_poc.exe <map.obf> <resources-root> <style-file> <output.png> [longitude] [latitude] [zoom]\n";
        return 2;
    }

    QGuiApplication app(argc, argv);
    const auto args = app.arguments();
    const auto longitude = args.size() >= 6 ? args.at(5).toDouble() : 16.3738;
    const auto latitude = args.size() >= 7 ? args.at(6).toDouble() : 48.2082;
    const auto zoom = args.size() >= 8 ? args.at(7).toDouble() : 13.0;
    const int width = 1280;
    const int height = 960;
    QElapsedTimer startupTimer;
    startupTimer.start();
    QElapsedTimer stageTimer;
    qint64 glContextInitMs = 0;
    qint64 coreAcquireMs = 0;
    qint64 styleLoadMs = 0;
    qint64 obfSetupMs = 0;
    qint64 providerSetupMs = 0;
    qint64 rendererSetupMs = 0;
    qint64 rendererInitializeMs = 0;

    QString error;
    OsmAndOffscreenGlContext gl;
    stageTimer.start();
    if (!gl.initialize(width, height, error))
    {
        std::cerr << "Offscreen GL initialization failed: " << error.toStdString() << "\n";
        return 3;
    }
    glContextInitMs = stageTimer.elapsed();
    if (!gl.makeCurrent(error) || !gl.bindFramebuffer(error))
    {
        std::cerr << "Offscreen framebuffer setup failed: " << error.toStdString() << "\n";
        return 4;
    }

    std::cout << "OpenGL: " << gl.openGlVendor().toStdString() << " | "
              << gl.openGlRenderer().toStdString() << " | "
              << gl.openGlVersion().toStdString() << "\n";

    stageTimer.restart();
    if (!OsmAndCoreRuntime::instance().acquire(args.at(2), error))
    {
        std::cerr << "OsmAnd Core initialization failed: " << error.toStdString() << "\n";
        return 5;
    }
    coreAcquireMs = stageTimer.elapsed();

    auto styles = std::make_shared<OsmAnd::MapStylesCollection>();
    auto obfs = std::make_shared<OsmAnd::ObfsCollection>();
    std::shared_ptr<OsmAnd::MapPresentationEnvironment> environment;
    std::shared_ptr<OsmAnd::MapPrimitiviser> primitiviser;
    std::shared_ptr<OsmAnd::ObfMapObjectsProvider> objectsProvider;
    std::shared_ptr<OsmAnd::MapPrimitivesProvider> primitivesProvider;
    std::shared_ptr<OsmAnd::MapObjectsSymbolsProvider> symbolsProvider;
    std::shared_ptr<OsmAnd::MapRasterLayerProvider_Software> rasterProvider;
    std::shared_ptr<OsmAnd::IMapRenderer> renderer;

    const auto cleanup = [&]() {
        if (renderer && renderer->isRenderingInitialized())
            renderer->releaseRendering(false);
        renderer.reset();
        rasterProvider.reset();
        symbolsProvider.reset();
        primitivesProvider.reset();
        objectsProvider.reset();
        primitiviser.reset();
        environment.reset();
        obfs.reset();
        styles.reset();
        QCoreApplication::sendPostedEvents(nullptr, QEvent::DeferredDelete);
        OsmAndCoreRuntime::instance().release();
    };

    stageTimer.restart();
    if (!loadStyleChain(args.at(3), args.at(2), styles, error))
    {
        std::cerr << "Style loading failed: " << error.toStdString() << "\n";
        cleanup();
        return 6;
    }
    styleLoadMs = stageTimer.elapsed();
    stageTimer.restart();
    obfs->addFile(args.at(1));
    obfSetupMs = stageTimer.elapsed();

    auto styleName = QFileInfo(args.at(3)).fileName();
    if (styleName.endsWith(QStringLiteral(".render.xml"), Qt::CaseInsensitive))
        styleName.chop(QStringLiteral(".render.xml").size());
    const auto mapStyle = styles->getResolvedStyleByName(styleName);
    if (!mapStyle)
    {
        std::cerr << "Unable to resolve rendering style: " << styleName.toStdString() << "\n";
        cleanup();
        return 7;
    }

    stageTimer.restart();
    environment = std::make_shared<OsmAnd::MapPresentationEnvironment>(mapStyle, 1.0f, 1.0f, 1.0f);
    environment->setLocaleLanguageId(QStringLiteral("de"));
    primitiviser = std::make_shared<OsmAnd::MapPrimitiviser>(environment);
    objectsProvider = std::make_shared<OsmAnd::ObfMapObjectsProvider>(
        obfs, OsmAnd::ObfMapObjectsProvider::Mode::OnlyBinaryMapObjects, kReadLimit);
    primitivesProvider = std::make_shared<OsmAnd::MapPrimitivesProvider>(
        objectsProvider, primitiviser, kTileSize);
    symbolsProvider = std::make_shared<OsmAnd::MapObjectsSymbolsProvider>(
        primitivesProvider, kTileSize, std::shared_ptr<const OsmAnd::SymbolRasterizer>(), true);
    rasterProvider = std::make_shared<OffscreenAtlasRasterLayerProvider>(primitivesProvider);
    providerSetupMs = stageTimer.elapsed();

    stageTimer.restart();
    renderer = OsmAnd::createMapRenderer(OsmAnd::MapRendererClass::AtlasMapRenderer_OpenGL2plus);
    if (!renderer)
    {
        std::cerr << "No supported Atlas renderer found\n";
        cleanup();
        return 8;
    }

    std::atomic<unsigned int> frameUpdateRequests{0};
    OsmAnd::MapRendererSetupOptions setup;
    setup.gpuWorkerThreadEnabled = false;
    setup.frameUpdateRequestCallback = [&frameUpdateRequests](const OsmAnd::IMapRenderer*) {
        frameUpdateRequests.fetch_add(1, std::memory_order_relaxed);
    };
    setup.displayDensityFactor = 1.0f;
    if (!renderer->setup(setup))
    {
        std::cerr << "Atlas renderer setup failed\n";
        cleanup();
        return 9;
    }
    auto rendererConfiguration = std::static_pointer_cast<OsmAnd::AtlasMapRendererConfiguration>(renderer->getConfiguration());
    rendererConfiguration->referenceTileSizeOnScreenInPixels = static_cast<float>(kTileSize);
    renderer->setConfiguration(rendererConfiguration);
    renderer->setFieldOfView(16.5f);
    renderer->setElevationAngle(90.0f);
    renderer->setMapLayerProvider(0, rasterProvider);
    renderer->addSymbolsProvider(symbolsProvider);
    renderer->setResourceWorkerThreadsLimit(static_cast<unsigned int>(std::clamp(QThread::idealThreadCount(), 4, 8)));
    renderer->setWindowSize(OsmAnd::PointI(width, height), true);
    renderer->setViewport(OsmAnd::AreaI(0, 0, height, width), true);
    renderer->setViewportScale(1.0f, true);
    renderer->setViewportShift(width / 2, height / 2, true);
    const auto target = OsmAnd::Utilities::convertLatLonTo31(OsmAnd::LatLon(latitude, longitude));
    renderer->setTarget(target, true);
    renderer->setZoom(static_cast<float>(zoom), true);
    renderer->setAzimuth(0.0f, true);
    renderer->setDetailedDistance(0.5f, true);
    renderer->setSymbolsOpacity(1.0f, true);
    rendererSetupMs = stageTimer.elapsed();
    stageTimer.restart();
    if (!renderer->initializeRendering(true))
    {
        std::cerr << "Atlas initializeRendering failed\n";
        cleanup();
        return 10;
    }
    rendererInitializeMs = stageTimer.elapsed();

    auto* functions = QOpenGLContext::currentContext()->functions();
    functions->glDisable(GL_SCISSOR_TEST);
    functions->glClearColor(0.53f, 0.65f, 0.76f, 1.0f);
    functions->glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);

    QElapsedTimer elapsed;
    elapsed.start();
    QElapsedTimer phaseTimer;
    qint64 updateTotalMs = 0;
    qint64 updateMaxMs = 0;
    qint64 prepareTotalMs = 0;
    qint64 prepareMaxMs = 0;
    qint64 renderTotalMs = 0;
    qint64 renderMaxMs = 0;
    qint64 firstRenderMs = 0;
    qint64 firstTenRenderMs = 0;
    qint64 laterRenderMs = 0;
    int renderCallsOver100Ms = 0;
    int slowestRenderFrame = 0;
    qint64 eventsTotalMs = 0;
    qint64 eventsMaxMs = 0;
    qint64 sleepTotalMs = 0;
    constexpr int kMaxGpuQueries = 2048;
    std::vector<GLuint> gpuQueries(kMaxGpuQueries, 0);
    auto* extraFunctions = QOpenGLContext::currentContext()->extraFunctions();
    const bool gpuTimerQueriesAvailable = extraFunctions != nullptr;
    if (gpuTimerQueriesAvailable)
    {
        extraFunctions->initializeOpenGLFunctions();
        extraFunctions->glGenQueries(kMaxGpuQueries, gpuQueries.data());
    }
    int gpuQueryCount = 0;
    std::vector<qint64> cpuRenderFrameMs;
    int frames = 0;
    int preparedFrames = 0;
    while (elapsed.elapsed() < 30000)
    {
        phaseTimer.start();
        renderer->update();
        auto phaseMs = phaseTimer.elapsed();
        updateTotalMs += phaseMs;
        updateMaxMs = std::max(updateMaxMs, phaseMs);

        phaseTimer.restart();
        const auto framePrepared = renderer->prepareFrame();
        phaseMs = phaseTimer.elapsed();
        prepareTotalMs += phaseMs;
        prepareMaxMs = std::max(prepareMaxMs, phaseMs);
        if (framePrepared)
        {
            ++preparedFrames;
            const bool measureGpu = gpuTimerQueriesAvailable && preparedFrames <= kMaxGpuQueries;
            const GLuint gpuQuery = measureGpu ? gpuQueries[preparedFrames - 1] : 0;
            if (measureGpu)
            {
                extraFunctions->glBeginQuery(GL_TIME_ELAPSED, gpuQuery);
                ++gpuQueryCount;
            }
            phaseTimer.restart();
            renderer->renderFrame();
            if (measureGpu)
                extraFunctions->glEndQuery(GL_TIME_ELAPSED);
            phaseMs = phaseTimer.elapsed();
            renderTotalMs += phaseMs;
            if (preparedFrames == 1)
                firstRenderMs = phaseMs;
            if (preparedFrames <= 10)
                firstTenRenderMs += phaseMs;
            else
                laterRenderMs += phaseMs;
            cpuRenderFrameMs.push_back(phaseMs);
            if (phaseMs > 100)
                ++renderCallsOver100Ms;
            if (phaseMs > renderMaxMs)
            {
                renderMaxMs = phaseMs;
                slowestRenderFrame = preparedFrames;
            }
        }

        ++frames;
        phaseTimer.restart();
        QCoreApplication::processEvents(QEventLoop::AllEvents, 5);
        phaseMs = phaseTimer.elapsed();
        eventsTotalMs += phaseMs;
        eventsMaxMs = std::max(eventsMaxMs, phaseMs);
        if (renderer->isIdle() && !renderer->isFrameInvalidated())
            break;
        phaseTimer.restart();
        QThread::msleep(16);
        sleepTotalMs += phaseTimer.elapsed();
    }

    const bool settled = renderer->isIdle() && !renderer->isFrameInvalidated();
    qint64 gpuSyncWaitMs = 0;
    double gpuTotalMs = 0.0;
    double firstGpuMs = 0.0;
    double firstTenGpuMs = 0.0;
    double laterGpuMs = 0.0;
    double gpuMaxMs = 0.0;
    int gpuSlowestFrame = 0;
    std::vector<std::pair<double, int>> gpuFrameTimes;
    if (gpuTimerQueriesAvailable && gpuQueryCount > 0)
    {
        phaseTimer.restart();
        functions->glFinish();
        gpuSyncWaitMs = phaseTimer.elapsed();
        for (int i = 0; i < gpuQueryCount; ++i)
        {
            GLuint elapsedNanoseconds = 0;
            extraFunctions->glGetQueryObjectuiv(
                gpuQueries[static_cast<size_t>(i)], GL_QUERY_RESULT, &elapsedNanoseconds);
            const double gpuMs = static_cast<double>(elapsedNanoseconds) / 1000000.0;
            gpuFrameTimes.emplace_back(gpuMs, i + 1);
            gpuTotalMs += gpuMs;
            if (i == 0)
                firstGpuMs = gpuMs;
            if (i < 10)
                firstTenGpuMs += gpuMs;
            else
                laterGpuMs += gpuMs;
            if (gpuMs > gpuMaxMs)
            {
                gpuMaxMs = gpuMs;
                gpuSlowestFrame = i + 1;
            }
        }
        extraFunctions->glDeleteQueries(kMaxGpuQueries, gpuQueries.data());
        std::sort(gpuFrameTimes.begin(), gpuFrameTimes.end(),
            [](const auto& left, const auto& right) { return left.first > right.first; });
    }
    QByteArray pixels;
    int outWidth = 0;
    int outHeight = 0;
    int stride = 0;
    if (!gl.readRgba(pixels, outWidth, outHeight, stride, error))
    {
        std::cerr << "Framebuffer readback failed: " << error.toStdString() << "\n";
        cleanup();
        return 11;
    }
    const QImage image(reinterpret_cast<const uchar*>(pixels.constData()),
        outWidth, outHeight, stride, QImage::Format_RGBA8888);
    if (!image.mirrored(false, true).save(args.at(4), "PNG"))
    {
        std::cerr << "Failed to save output image\n";
        cleanup();
        return 12;
    }

    std::cout << "Startup timing ms: gl_context=" << glContextInitMs
              << " core_acquire=" << coreAcquireMs
              << " style_load=" << styleLoadMs
              << " obf_setup=" << obfSetupMs
              << " providers=" << providerSetupMs
              << " renderer_setup=" << rendererSetupMs
              << " renderer_initialize=" << rendererInitializeMs
              << " pre_render_total=" << startupTimer.elapsed() << "\n"
              << "PNG: " << args.at(4).toStdString() << "\n"
              << "Size: " << outWidth << " x " << outHeight << "\n"
              << "Frames: " << frames << "\n"
              << "Prepared frames: " << preparedFrames << "\n"
              << "Wait ms: " << elapsed.elapsed() << "\n"
              << "Phase ms (total/max): update=" << updateTotalMs << "/" << updateMaxMs
              << " prepare=" << prepareTotalMs << "/" << prepareMaxMs
              << " render=" << renderTotalMs << "/" << renderMaxMs
              << " events=" << eventsTotalMs << "/" << eventsMaxMs << "\n"
              << "Render timing: first=" << firstRenderMs
              << " first10_total=" << firstTenRenderMs
              << " remaining_total=" << laterRenderMs
              << " calls_over_100ms=" << renderCallsOver100Ms
              << " slowest_frame=" << slowestRenderFrame << "\n"
              << "GPU timer queries: " << (gpuTimerQueriesAvailable ? "available" : "unavailable")
              << " measured_frames=" << gpuQueryCount
              << " total_ms=" << std::fixed << std::setprecision(2) << gpuTotalMs
              << " first_ms=" << firstGpuMs
              << " first10_total_ms=" << firstTenGpuMs
              << " remaining_total_ms=" << laterGpuMs
              << " max_ms=" << gpuMaxMs
              << " slowest_frame=" << gpuSlowestFrame
              << " sync_wait_ms=" << gpuSyncWaitMs << "\n"
              << "events=" << eventsTotalMs << "/" << eventsMaxMs
              << " sleep=" << sleepTotalMs << "\n"
              << "Frame update callbacks: " << frameUpdateRequests.load(std::memory_order_relaxed) << "\n"
              << "Active resource requests: " << renderer->getActiveResourceRequestsCount() << "\n"
              << "Not idle reason: " << renderer->getNotIdleReason().toStdString() << "\n"
              << "Atlas idle: " << (renderer->isIdle() ? "yes" : "no") << "\n"
              << "Frame invalidated: " << (renderer->isFrameInvalidated() ? "yes" : "no") << "\n"
              << "Frame settled: " << (settled ? "yes" : "no") << "\n";
    for (size_t i = 0; i < std::min<size_t>(5, gpuFrameTimes.size()); ++i)
    {
        const auto [gpuMs, frame] = gpuFrameTimes[i];
        const auto cpuMs = frame <= static_cast<int>(cpuRenderFrameMs.size())
            ? cpuRenderFrameMs[static_cast<size_t>(frame - 1)] : -1;
        std::cout << "GPU outlier " << (i + 1) << ": frame=" << frame
                  << " gpu_ms=" << std::fixed << std::setprecision(2) << gpuMs
                  << " cpu_render_ms=" << cpuMs << "\n";
    }

    cleanup();
    gl.releaseFramebuffer();
    gl.doneCurrent();
    return settled ? 0 : 13;
}
