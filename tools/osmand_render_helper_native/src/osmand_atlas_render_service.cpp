#include <OsmAndCore/QtExtensions.h>
#include "osmand_atlas_render_service.h"
#include "osmand_offscreen_gl_context.h"
#include "osmand_detail_zoom_map_raster_layer_provider.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <memory>
#include <iostream>

#include <QCoreApplication>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QGuiApplication>
#include <QImage>
#include <QOpenGLContext>
#include <QOpenGLFunctions>
#include <QThread>
#include <QXmlStreamReader>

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

class OsmAndAtlasRenderService::Impl
{
public:
    OsmAndOffscreenGlContext gl;
    std::shared_ptr<OsmAnd::MapStylesCollection> styles;
    std::shared_ptr<OsmAnd::ObfsCollection> obfs;
    std::shared_ptr<OsmAnd::MapPresentationEnvironment> environment;
    std::shared_ptr<OsmAnd::MapPrimitiviser> primitiviser;
    std::shared_ptr<OsmAnd::ObfMapObjectsProvider> objectsProvider;
    std::shared_ptr<OsmAnd::MapPrimitivesProvider> primitivesProvider;
    std::shared_ptr<OsmAnd::MapObjectsSymbolsProvider> symbolsProvider;
    std::shared_ptr<OsmAnd::MapRasterLayerProvider_Software> rasterProvider;
    std::shared_ptr<OsmAnd::IMapRenderer> renderer;
    std::atomic<unsigned int> frameUpdateRequests{0};
    std::atomic<int> shutdownStage{0};
    int detailZoomOffset = 0;
    QThread* ownerThread = nullptr;
    int width = 0;
    int height = 0;
    bool configured = false;
    bool labelsOnly = false;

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

        if (renderer && renderer->isRenderingInitialized())
        {
            shutdownStage.store(3, std::memory_order_release);
            renderer->releaseRendering(false);
        }
        shutdownStage.store(4, std::memory_order_release);
        renderer.reset();
        shutdownStage.store(5, std::memory_order_release);

        rasterProvider.reset();
        symbolsProvider.reset();
        primitivesProvider.reset();
        objectsProvider.reset();
        primitiviser.reset();
        environment.reset();

        obfs.reset();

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

    if (!_impl->gl.hasSurface() && !_impl->gl.createSurface(errorMessage))
        return false;

    _impl->ownerThread = QThread::currentThread();
    if (!_impl->gl.initializeContext(width, height, errorMessage)
        || !_impl->gl.makeCurrent(errorMessage)
        || !_impl->gl.bindFramebuffer(errorMessage))
    {
        _impl->release();
        return false;
    }
    _impl->styles = std::make_shared<OsmAnd::MapStylesCollection>();
    _impl->obfs = std::make_shared<OsmAnd::ObfsCollection>();
    if (!loadStyleChain(styleFile, resourcesRoot, _impl->styles, errorMessage))
    {
        _impl->release();
        return false;
    }
    for (const auto& path : obfFiles)
        _impl->obfs->addFile(path);

    auto styleName = QFileInfo(styleFile).fileName();
    if (styleName.endsWith(QStringLiteral(".render.xml"), Qt::CaseInsensitive))
        styleName.chop(QStringLiteral(".render.xml").size());
    const auto mapStyle = _impl->styles->getResolvedStyleByName(styleName);
    if (!mapStyle)
    {
        errorMessage = QStringLiteral("Unable to resolve rendering style: %1").arg(styleName);
        _impl->release();
        return false;
    }

    _impl->environment = std::make_shared<OsmAnd::MapPresentationEnvironment>(mapStyle, 1.0f, 1.0f, 1.0f);
    _impl->environment->setLocaleLanguageId(QStringLiteral("de"));
    _impl->primitiviser = std::make_shared<OsmAnd::MapPrimitiviser>(_impl->environment);
    _impl->objectsProvider = std::make_shared<OsmAnd::ObfMapObjectsProvider>(
        _impl->obfs, OsmAnd::ObfMapObjectsProvider::Mode::OnlyBinaryMapObjects, kReadLimit);
    _impl->primitivesProvider = std::make_shared<OsmAnd::MapPrimitivesProvider>(
        _impl->objectsProvider, _impl->primitiviser, kTileSize);
    _impl->symbolsProvider = std::make_shared<OsmAnd::MapObjectsSymbolsProvider>(
        _impl->primitivesProvider, kTileSize, std::shared_ptr<const OsmAnd::SymbolRasterizer>(), true);
    _impl->rasterProvider = std::make_shared<DetailZoomMapRasterLayerProvider>(_impl->primitivesProvider);

    _impl->renderer = OsmAnd::createMapRenderer(OsmAnd::MapRendererClass::AtlasMapRenderer_OpenGL2plus);
    if (!_impl->renderer)
    {
        errorMessage = QStringLiteral("No supported Atlas renderer found");
        _impl->release();
        return false;
    }

    OsmAnd::MapRendererSetupOptions setup;
    setup.gpuWorkerThreadEnabled = false;
    setup.frameUpdateRequestCallback = [impl = _impl.get()](const OsmAnd::IMapRenderer*) {
        impl->frameUpdateRequests.fetch_add(1, std::memory_order_relaxed);
    };
    setup.displayDensityFactor = 1.0f;
    if (!_impl->renderer->setup(setup))
    {
        errorMessage = QStringLiteral("Atlas renderer setup failed");
        _impl->release();
        return false;
    }

    auto configuration = std::static_pointer_cast<OsmAnd::AtlasMapRendererConfiguration>(
        _impl->renderer->getConfiguration());
    configuration->referenceTileSizeOnScreenInPixels = static_cast<float>(kTileSize);
    _impl->renderer->setConfiguration(configuration);
    _impl->renderer->setFieldOfView(16.5f);
    _impl->renderer->setElevationAngle(90.0f);
    _impl->renderer->setMapLayerProvider(0, _impl->rasterProvider);
    _impl->renderer->addSymbolsProvider(_impl->symbolsProvider);
    _impl->renderer->setResourceWorkerThreadsLimit(
        static_cast<unsigned int>(std::clamp(QThread::idealThreadCount(), 4, 8)));
    _impl->width = width;
    _impl->height = height;
    _impl->renderer->setWindowSize(OsmAnd::PointI(width, height), true);
    _impl->renderer->setViewport(OsmAnd::AreaI(0, 0, height, width), true);
    _impl->renderer->setViewportScale(1.0f, true);
    _impl->renderer->setViewportShift(width / 2, height / 2, true);
    // Initialize Atlas only after the first render request sets its camera.
    // The working offscreen POC sets target/zoom before initializeRendering().
    _impl->configured = true;
    return true;
}

bool OsmAndAtlasRenderService::resize(int width, int height, QString& errorMessage)
{
    if (!isInitialized() || !_impl->onOwnerThread(errorMessage))
        return false;
    if (width < 1 || height < 1)
    {
        errorMessage = QStringLiteral("Framebuffer dimensions must be positive");
        return false;
    }
    if (!_impl->gl.makeCurrent(errorMessage))
        return false;
    if (!_impl->gl.resizeFramebuffer(width, height, errorMessage)
        || !_impl->gl.bindFramebuffer(errorMessage))
        return false;
    _impl->width = width;
    _impl->height = height;
    _impl->renderer->setWindowSize(OsmAnd::PointI(width, height), true);
    _impl->renderer->setViewport(OsmAnd::AreaI(0, 0, height, width), true);
    _impl->renderer->setViewportShift(width / 2, height / 2, true);
    return true;
}

bool OsmAndAtlasRenderService::setLabelsOnly(bool labelsOnly, QString& errorMessage)
{
    if (!isInitialized() || !_impl->onOwnerThread(errorMessage))
        return false;
    if (_impl->labelsOnly == labelsOnly)
        return true;
    if (!_impl->gl.makeCurrent(errorMessage) || !_impl->gl.bindFramebuffer(errorMessage))
        return false;

    // OsmAnd's QWidget renderer applies these stage settings before
    // initializeRendering(). Changing them on an already initialized Atlas
    // renderer does not reliably rebuild its rendering stages, so release only
    // the renderer's GL resources here. Keep the renderer, providers, Core
    // runtime, worker thread and GL context alive; render() will initialize
    // rendering again after applying the next camera.
    if (_impl->renderer->isRenderingInitialized())
        _impl->renderer->releaseRendering(false);

    auto debugSettings = _impl->renderer->getDebugSettings();
    if (!debugSettings)
    {
        errorMessage = QStringLiteral("Atlas renderer debug settings are unavailable");
        return false;
    }
    debugSettings->disableSkyStage = labelsOnly;
    debugSettings->disableMapLayersStage = labelsOnly;
    _impl->renderer->setDebugSettings(debugSettings);

    // Match the QWidget labels-only configuration: it does not attach a
    // raster map-layer provider at all. Disabling the map-layers stage alone
    // is not sufficient to guarantee a transparent target in the offscreen
    // renderer while that provider remains registered.
    _impl->renderer->setMapLayerProvider(
        0,
        labelsOnly
            ? std::shared_ptr<OsmAnd::MapRasterLayerProvider_Software>()
            : _impl->rasterProvider,
        true);
    _impl->renderer->resetMapTarget();
    _impl->labelsOnly = labelsOnly;
    return true;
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
    int timeoutMs,
    double detailZoom)
{
    rgba.clear();
    width = height = stride = 0;
    if (!isInitialized() || !_impl->onOwnerThread(errorMessage))
        return false;
    if (timeoutMs < 1)
    {
        errorMessage = QStringLiteral("Render timeout must be positive");
        return false;
    }
    if (!std::isfinite(detailZoom) || detailZoom < -0.5 || detailZoom > 1.0)
    {
        errorMessage = QStringLiteral("Atlas detail zoom must be between -0.5 and 1.0");
        return false;
    }
    if (!_impl->gl.makeCurrent(errorMessage) || !_impl->gl.bindFramebuffer(errorMessage))
        return false;

    const auto requestedDetailZoomOffset = static_cast<int>(std::lround(detailZoom * 2.0));
    if (requestedDetailZoomOffset != _impl->detailZoomOffset)
    {
        _impl->rasterProvider = std::make_shared<DetailZoomMapRasterLayerProvider>(
            _impl->primitivesProvider, requestedDetailZoomOffset);
        _impl->renderer->setMapLayerProvider(0, _impl->rasterProvider, true);
        _impl->detailZoomOffset = requestedDetailZoomOffset;
    }

    const auto target = OsmAnd::Utilities::convertLatLonTo31(OsmAnd::LatLon(latitude, longitude));
    _impl->renderer->setTarget(target, true);
    _impl->renderer->setZoom(static_cast<float>(zoom), true);
    _impl->renderer->setAzimuth(0.0f, true);
    _impl->renderer->setElevationAngle(90.0f, true);
    _impl->renderer->setDetailedDistance(0.5f, true);
    _impl->renderer->setSymbolsOpacity(1.0f, true);

    if (!_impl->renderer->isRenderingInitialized())
    {
        if (!_impl->renderer->initializeRendering(true))
        {
            errorMessage = QStringLiteral("Atlas initializeRendering failed");
            return false;
        }
    }

    // Match the QWidget renderer's paintGL clear on every frame. Labels-only
    // frames must start transparent so the symbol stage preserves alpha.
    auto* functions = QOpenGLContext::currentContext()->functions();
    const auto debugAlpha = qEnvironmentVariableIsSet("OSMAND_ATLAS_DEBUG_ALPHA");
    const auto reportAlphaStage = [functions](const char* stage)
    {
        GLint alphaBits = -1;
        GLboolean colorMask[4] = { GL_FALSE, GL_FALSE, GL_FALSE, GL_FALSE };
        GLubyte pixel[4] = { 0, 0, 0, 0 };
        functions->glGetIntegerv(GL_ALPHA_BITS, &alphaBits);
        functions->glGetBooleanv(GL_COLOR_WRITEMASK, colorMask);
        functions->glReadPixels(0, 0, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, pixel);
        std::cerr << "[OsmAnd Atlas Node-API][alpha]"
                  << " stage=" << stage
                  << " alphaBits=" << alphaBits
                  << " colorMask=" << static_cast<int>(colorMask[0])
                  << static_cast<int>(colorMask[1])
                  << static_cast<int>(colorMask[2])
                  << static_cast<int>(colorMask[3])
                  << " pixel=" << static_cast<int>(pixel[0]) << ","
                  << static_cast<int>(pixel[1]) << ","
                  << static_cast<int>(pixel[2]) << ","
                  << static_cast<int>(pixel[3])
                  << std::endl;
    };
    const auto scissorEnabled = functions->glIsEnabled(GL_SCISSOR_TEST) == GL_TRUE;
    if (scissorEnabled)
        functions->glDisable(GL_SCISSOR_TEST);
    // glClear respects GL_COLOR_WRITEMASK. OsmAnd's previous normal frame can
    // leave the alpha channel masked, so explicitly enable all channels before
    // clearing a labels-only frame to transparency.
    functions->glColorMask(GL_TRUE, GL_TRUE, GL_TRUE, GL_TRUE);
    const auto clearValue = _impl->labelsOnly ? 0.0f : 1.0f;
    functions->glClearColor(
        _impl->labelsOnly ? 0.0f : 0.53f,
        _impl->labelsOnly ? 0.0f : 0.65f,
        _impl->labelsOnly ? 0.0f : 0.76f,
        clearValue);
    functions->glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);
    if (debugAlpha)
        reportAlphaStage("after_clear");
    if (scissorEnabled)
        functions->glEnable(GL_SCISSOR_TEST);

    QElapsedTimer elapsed;
    elapsed.start();
    unsigned int frameCount = 0;
    unsigned int preparedFrameCount = 0;
    bool lastFramePrepared = false;
    while (elapsed.elapsed() < timeoutMs)
    {
        _impl->renderer->update();
        lastFramePrepared = _impl->renderer->prepareFrame();
        if (lastFramePrepared)
        {
            ++preparedFrameCount;
            _impl->renderer->renderFrame();
        }
        ++frameCount;
        QCoreApplication::processEvents(QEventLoop::AllEvents, 5);
        if (_impl->renderer->isIdle() && !_impl->renderer->isFrameInvalidated())
            break;
        QThread::msleep(16);
    }
    if (!_impl->renderer->isIdle() || _impl->renderer->isFrameInvalidated())
    {
        errorMessage = QStringLiteral(
            "Atlas rendering did not settle within %1 ms "
            "(activeRequests=%2, reason=%3, frames=%4, preparedFrames=%5, "
            "lastFramePrepared=%6, frameUpdateCallbacks=%7, idle=%8, invalidated=%9)")
            .arg(timeoutMs)
            .arg(_impl->renderer->getActiveResourceRequestsCount())
            .arg(_impl->renderer->getNotIdleReason())
            .arg(frameCount)
            .arg(preparedFrameCount)
            .arg(lastFramePrepared ? QStringLiteral("true") : QStringLiteral("false"))
            .arg(_impl->frameUpdateRequests.load(std::memory_order_relaxed))
            .arg(_impl->renderer->isIdle() ? QStringLiteral("true") : QStringLiteral("false"))
            .arg(_impl->renderer->isFrameInvalidated() ? QStringLiteral("true") : QStringLiteral("false"));
        return false;
    }

    if (debugAlpha)
        reportAlphaStage("after_osmand_render");

    QByteArray bottomUp;
    if (!_impl->gl.readRgba(bottomUp, width, height, stride, errorMessage))
        return false;
    const QImage source(reinterpret_cast<const uchar*>(bottomUp.constData()),
        width, height, stride, QImage::Format_RGBA8888);
    const auto topDown = source.mirrored(false, true);
    rgba = QByteArray(reinterpret_cast<const char*>(topDown.constBits()),
        static_cast<qsizetype>(topDown.sizeInBytes()));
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
    return _impl && _impl->configured && _impl->renderer && _impl->gl.isInitialized();
}

int OsmAndAtlasRenderService::shutdownStage() const
{
    return _impl ? _impl->shutdownStage.load(std::memory_order_acquire) : -1;
}
