#include "osmand_render_service.h"

#include "osmand_core_runtime.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <iostream>
#include <memory>
#include <string>

#include <QByteArray>
#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QLocale>
#include <QStringList>
#include <QXmlStreamReader>

#include <SkBitmap.h>
#include <SkCanvas.h>
#include <SkData.h>
#include <SkEncodedImageFormat.h>
#include <SkRect.h>

#include <OsmAndCore.h>
#include <OsmAndCore/SimpleQueryController.h>
#include <OsmAndCore/Data/MapObject.h>
#include <OsmAndCore/Map/MapRasterizer.h>
#include <OsmAndCore/Map/MapPrimitivesProvider.h>
#include <OsmAndCore/Map/MapPresentationEnvironment.h>
#include <OsmAndCore/Map/MapPrimitiviser.h>
#include <OsmAndCore/Map/ObfMapObjectsProvider.h>
#include <OsmAndCore/Map/MapStylesCollection.h>
#include <OsmAndCore/ObfsCollection.h>
#include <OsmAndCore/Utilities.h>
#include <OsmAndCoreTools/EyePiece.h>

namespace
{
constexpr int kReferenceTileSize = 256;
// Keep label placement context around the requested tile before cropping it.
constexpr int kLabelOverscanPixels = 192;
constexpr int kConcurrentObfReadLimit = 0;
}

class OsmAndRenderService::Impl
{
public:
    bool initialize(
        const QStringList& obfPaths,
        const QString& resourcesRoot,
        const QString& stylePath,
        bool nightMode,
        QString& errorMessage)
    {
        shutdown();

        if (obfPaths.isEmpty())
        {
            errorMessage = QStringLiteral("No enabled OsmAnd OBF maps were supplied");
            return false;
        }
        for (const auto& obfPath : obfPaths)
        {
            if (!QFileInfo::exists(obfPath))
            {
                errorMessage = QStringLiteral("OBF file does not exist: %1").arg(obfPath);
                return false;
            }
        }
        if (!QFileInfo::exists(stylePath))
        {
            errorMessage = QStringLiteral("Rendering style does not exist: %1").arg(stylePath);
            return false;
        }
        if (!QFileInfo(resourcesRoot).isDir())
        {
            errorMessage = QStringLiteral("OsmAnd resources directory does not exist: %1").arg(resourcesRoot);
            return false;
        }

        if (!OsmAndCoreRuntime::instance().acquire(resourcesRoot, errorMessage))
            return false;

        const auto stylesCollection = std::make_shared<OsmAnd::MapStylesCollection>();

        // Load the complete style inheritance chain from base to selected style.
        // Specialized styles such as offroad.render.xml depend on topo.render.xml;
        // loading only the selected XML leaves its parent selectors unresolved.
        QStringList styleChain;
        QString currentStylePath = stylePath;
        const auto stylesDirectory = QDir(resourcesRoot).filePath(QStringLiteral("rendering_styles"));
        while (!currentStylePath.isEmpty())
        {
            if (styleChain.contains(currentStylePath))
            {
                stylesCollection.reset();
                OsmAndCoreRuntime::instance().release();
                errorMessage = QStringLiteral("Circular OsmAnd rendering-style dependency: %1").arg(currentStylePath);
                return false;
            }
            styleChain.append(currentStylePath);

            QFile currentStyleFile(currentStylePath);
            if (!currentStyleFile.open(QIODevice::ReadOnly | QIODevice::Text))
            {
                stylesCollection.reset();
                OsmAndCoreRuntime::instance().release();
                errorMessage = QStringLiteral("Unable to read rendering style: %1").arg(currentStylePath);
                return false;
            }

            QXmlStreamReader styleXml(&currentStyleFile);
            while (!styleXml.atEnd() && !styleXml.isStartElement())
                styleXml.readNext();
            if (!styleXml.isStartElement() || styleXml.name() != QStringLiteral("renderingStyle"))
            {
                stylesCollection.reset();
                OsmAndCoreRuntime::instance().release();
                errorMessage = QStringLiteral("Invalid OsmAnd rendering-style root element: %1").arg(currentStylePath);
                return false;
            }

            const auto dependency = styleXml.attributes().value(QStringLiteral("depends")).toString().trimmed();
            if (dependency.isEmpty())
                break;

            const auto dependencyPath = QDir(stylesDirectory).filePath(dependency + QStringLiteral(".render.xml"));
            if (!QFileInfo::exists(dependencyPath))
            {
                stylesCollection.reset();
                OsmAndCoreRuntime::instance().release();
                errorMessage = QStringLiteral("Rendering style dependency '%1' required by '%2' was not found: %3")
                    .arg(dependency, currentStylePath, dependencyPath);
                return false;
            }
            currentStylePath = dependencyPath;
        }

        std::reverse(styleChain.begin(), styleChain.end());
        for (const auto& inheritedStylePath : styleChain)
        {
            if (!stylesCollection->addStyleFromFile(inheritedStylePath))
            {
                stylesCollection.reset();
                OsmAndCoreRuntime::instance().release();
                errorMessage = QStringLiteral("Unable to load rendering style or dependency: %1").arg(inheritedStylePath);
                return false;
            }
        }

        const auto obfsCollection = std::make_shared<OsmAnd::ObfsCollection>();
        for (const auto& obfPath : obfPaths)
            obfsCollection->addFile(obfPath);

                _stylesCollection = stylesCollection;
        _obfsCollection = obfsCollection;
        _resourcesRoot = resourcesRoot;
        _stylePath = stylePath;
        // MapStylesCollection registers styles by filename stem, not by the XML "name" title.
        _styleName = QFileInfo(stylePath).fileName();
        if (_styleName.endsWith(QStringLiteral(".render.xml"), Qt::CaseInsensitive))
            _styleName.chop(QStringLiteral(".render.xml").size());
        _nightMode = nightMode;
        _locale = QLocale::system().name().section(QLatin1Char('_'), 0, 0).toLower();
        if (_locale.isEmpty())
            _locale = QStringLiteral("en");
        _deviceScale = 0.0;
        _rasterSize = kReferenceTileSize;
        _initialized = true;
        return true;
    }

    bool renderTile(
        int z,
        int x,
        int y,
        double deviceScale,
        const QString& outputPath,
        QString& errorMessage)
    {
        if (outputPath.isEmpty())
        {
            errorMessage = QStringLiteral("output_path can not be empty");
            return false;
        }

        SkBitmap renderBitmap;
        int cropX = 0;
        int cropY = 0;
        if (!renderOverscannedTile(z, x, y, deviceScale, renderBitmap, cropX, cropY, errorMessage))
            return false;

        SkBitmap tileBitmap;
        if (!renderBitmap.extractSubset(
                &tileBitmap,
                SkIRect::MakeXYWH(cropX, cropY, static_cast<int>(_rasterSize), static_cast<int>(_rasterSize))))
        {
            errorMessage = QStringLiteral("Failed to crop the centred OsmAnd tile from its overscanned render.");
            return false;
        }

        const auto image = tileBitmap.asImage();
        if (!image)
        {
            errorMessage = QStringLiteral("Software rasterization produced no image");
            return false;
        }

        const auto encodedImage = image->encodeToData(SkEncodedImageFormat::kPNG, 100);
        if (!encodedImage)
        {
            errorMessage = QStringLiteral("Failed to encode raster tile as PNG");
            return false;
        }

        QDir().mkpath(QFileInfo(outputPath).absolutePath());
        QFile outputFile(outputPath);
        if (!outputFile.open(QIODevice::WriteOnly | QIODevice::Truncate))
        {
            errorMessage = QStringLiteral("Failed to open destination file: %1").arg(outputPath);
            return false;
        }

        if (outputFile.write(reinterpret_cast<const char*>(encodedImage->data()), encodedImage->size()) != encodedImage->size())
        {
            errorMessage = QStringLiteral("Failed to write rendered tile to %1").arg(outputPath);
            outputFile.close();
            return false;
        }
        outputFile.close();
        return true;
    }

    bool renderTileRgba(
        int z, int x, int y, double deviceScale,
        QByteArray& pixelData, int& width, int& height, int& stride,
        QString& errorMessage)
    {
        SkBitmap renderBitmap;
        int cropX = 0;
        int cropY = 0;
        if (!renderOverscannedTile(z, x, y, deviceScale, renderBitmap, cropX, cropY, errorMessage))
            return false;

        width = static_cast<int>(_rasterSize);
        height = static_cast<int>(_rasterSize);
        stride = width * 4;
        pixelData.resize(stride * height);
        const auto rgbaInfo = SkImageInfo::Make(width, height, kRGBA_8888_SkColorType, kUnpremul_SkAlphaType);
        if (!renderBitmap.readPixels(
                rgbaInfo, pixelData.data(), static_cast<size_t>(stride), cropX, cropY))
        {
            pixelData.clear();
            errorMessage = QStringLiteral("Failed to convert cropped render to RGBA8");
            return false;
        }
        return true;
    }

    bool dumpTileCaptions(
        int z,
        int x,
        int y,
        int limit,
        QString& errorMessage)
    {
        if (!_initialized)
        {
            errorMessage = QStringLiteral("helper was not initialized");
            return false;
        }
        if (z < 0 || z > static_cast<int>(OsmAnd::ZoomLevel::MaxZoomLevel))
        {
            errorMessage = QStringLiteral("zoom is out of range: %1").arg(z);
            return false;
        }
        if (limit <= 0)
            limit = 30;

        if (!ensureRenderPipeline(1.0, errorMessage))
            return false;

        const auto tileId = OsmAnd::TileId::fromXY(x, y);
        const auto zoomLevel = static_cast<OsmAnd::ZoomLevel>(z);
        const auto bbox31 = OsmAnd::Utilities::tileBoundingBox31(tileId, zoomLevel);

        OsmAnd::ObfMapObjectsProvider::Request request;
        request.tileId = tileId;
        request.zoom = zoomLevel;
        request.detailedZoom = zoomLevel;
        request.visibleArea31 = bbox31;
        request.areaTime = QDateTime::currentMSecsSinceEpoch();
        request.queryController = std::make_shared<OsmAnd::SimpleQueryController>();

        std::shared_ptr<OsmAnd::ObfMapObjectsProvider::Data> mapObjectsData;
        if (!_mapObjectsProvider->obtainTiledObfMapObjects(request, mapObjectsData))
        {
            errorMessage = QStringLiteral("Failed to obtain map objects for caption dump");
            return false;
        }
        if (!mapObjectsData)
        {
            errorMessage = QStringLiteral("Caption dump returned no map object payload");
            return false;
        }

        int emitted = 0;
        for (const auto& mapObject : constOf(mapObjectsData->mapObjects))
        {
            if (!mapObject || mapObject->captions.isEmpty())
                continue;

            const auto nativeCaption = mapObject->getCaptionInNativeLanguage();
            const auto englishCaption = mapObject->getCaptionInLanguage(QStringLiteral("en"));
            if (nativeCaption.isEmpty() && englishCaption.isEmpty())
                continue;

            QJsonObject entry{
                {QStringLiteral("object"), mapObject->toString()},
                {QStringLiteral("native"), nativeCaption},
                {QStringLiteral("en"), englishCaption},
                {QStringLiteral("captions_count"), static_cast<int>(mapObject->captions.size())},
            };
            std::cout << QJsonDocument(entry).toJson(QJsonDocument::Compact).constData() << std::endl;

            emitted++;
            if (emitted >= limit)
                break;
        }

        if (emitted == 0)
        {
            std::cout << QJsonDocument(QJsonObject{
                {QStringLiteral("status"), QStringLiteral("empty")},
                {QStringLiteral("message"), QStringLiteral("No captions were found for the requested tile")},
            }).toJson(QJsonDocument::Compact).constData() << std::endl;
        }

        return true;
    }

    void shutdown()
    {
        // Release all objects that depend on OsmAndCore before dropping the
        // shared runtime reference. Other native services may still be using it.
        _stylesCollection.reset();
        _obfsCollection.reset();
        _mapPresentationEnvironment.reset();
        _primitiviser.reset();
        _mapObjectsProvider.reset();
        _primitivesProvider.reset();
        _rasterizer.reset();
        if (_initialized)
            OsmAndCoreRuntime::instance().release();
        _resourcesRoot.clear();
        _stylePath.clear();
        _styleName.clear();
        _locale.clear();
        _nightMode = false;
        _deviceScale = 0.0;
        _rasterSize = kReferenceTileSize;
        _initialized = false;
    }

    bool initialized() const
    {
        return _initialized;
    }

private:
    bool renderOverscannedTile(
        int z,
        int x,
        int y,
        double deviceScale,
        SkBitmap& bitmap,
        int& cropX,
        int& cropY,
        QString& errorMessage)
    {
        if (!_initialized)
        {
            errorMessage = QStringLiteral("helper was not initialized");
            return false;
        }
        if (z < 0 || z > static_cast<int>(OsmAnd::ZoomLevel::MaxZoomLevel))
        {
            errorMessage = QStringLiteral("zoom is out of range: %1").arg(z);
            return false;
        }

        const auto tileCount = 1LL << z;
        if (x < 0 || y < 0 || x >= tileCount || y >= tileCount)
        {
            errorMessage = QStringLiteral("XYZ tile coordinates are outside the selected zoom level.");
            return false;
        }

        const auto effectiveScale = std::max(1.0, deviceScale);
        if (!ensureRenderPipeline(effectiveScale, errorMessage))
            return false;

        const auto tileId = OsmAnd::TileId::fromXY(x, y);
        const auto zoomLevel = static_cast<OsmAnd::ZoomLevel>(z);
        const auto tileBounds31 = OsmAnd::Utilities::tileBoundingBox31(tileId, zoomLevel);
        constexpr qint64 worldSize31 = (qint64{1} << 31);
        const auto tileSpan31 = worldSize31 / tileCount;
        const auto rasterSize = static_cast<int>(_rasterSize);
        const auto overscanPixels = static_cast<int>(std::lround(kLabelOverscanPixels * effectiveScale));
        const auto overscan31 = static_cast<qint64>(std::llround(
            static_cast<double>(tileSpan31) * overscanPixels / rasterSize));

        OsmAnd::AreaI renderArea31;
        renderArea31.left() = static_cast<int>(std::max<qint64>(0, tileBounds31.left() - overscan31));
        renderArea31.top() = static_cast<int>(std::max<qint64>(0, tileBounds31.top() - overscan31));
        renderArea31.right() = static_cast<int>(std::min<qint64>(worldSize31 - 1, tileBounds31.right() + overscan31));
        renderArea31.bottom() = static_cast<int>(std::min<qint64>(worldSize31 - 1, tileBounds31.bottom() + overscan31));

        cropX = static_cast<int>(std::lround(
            static_cast<double>(tileBounds31.left() - renderArea31.left()) * rasterSize / tileSpan31));
        cropY = static_cast<int>(std::lround(
            static_cast<double>(tileBounds31.top() - renderArea31.top()) * rasterSize / tileSpan31));
        const auto rightOverscan = static_cast<int>(std::lround(
            static_cast<double>(renderArea31.right() - tileBounds31.right()) * rasterSize / tileSpan31));
        const auto bottomOverscan = static_cast<int>(std::lround(
            static_cast<double>(renderArea31.bottom() - tileBounds31.bottom()) * rasterSize / tileSpan31));
        const auto renderWidth = rasterSize + cropX + rightOverscan;
        const auto renderHeight = rasterSize + cropY + bottomOverscan;

        OsmAnd::MapPrimitivesProvider::Request request;
        request.tileId = tileId;
        request.zoom = zoomLevel;
        request.detailedZoom = zoomLevel;
        request.visibleArea31 = renderArea31;
        request.areaTime = QDateTime::currentMSecsSinceEpoch();
        request.queryController = std::make_shared<OsmAnd::SimpleQueryController>();

        std::shared_ptr<OsmAnd::MapPrimitivesProvider::Data> primitivesData;
        if (!_primitivesProvider->obtainTiledPrimitives(request, primitivesData))
        {
            errorMessage = QStringLiteral("Failed to obtain map primitives for overscanned tile rendering");
            return false;
        }

        if (!bitmap.tryAllocPixels(SkImageInfo::MakeN32Premul(renderWidth, renderHeight)))
        {
            errorMessage = QStringLiteral("Failed to allocate overscanned tile bitmap");
            return false;
        }

        SkCanvas canvas(bitmap);
        canvas.clear(_mapPresentationEnvironment->getDefaultBackgroundColor(zoomLevel).toSkColor());
        if (primitivesData && primitivesData->primitivisedObjects)
        {
            _rasterizer->rasterize(
                renderArea31,
                primitivesData->primitivisedObjects,
                canvas,
                true,
                nullptr,
                nullptr,
                request.queryController);
        }
        return true;
    }

    bool ensureRenderPipeline(double deviceScale, QString& errorMessage)
    {
        const auto effectiveScale = std::max(1.0, deviceScale);
        const auto rasterSize = static_cast<unsigned int>(std::lround(kReferenceTileSize * effectiveScale));
        const auto scaleChanged = std::abs(_deviceScale - effectiveScale) > 1e-6;
        if (!scaleChanged && _mapPresentationEnvironment && _primitiviser && _mapObjectsProvider
            && _primitivesProvider && _rasterizer && _rasterSize == rasterSize)
        {
            return true;
        }

        const auto mapStyle = _stylesCollection->getResolvedStyleByName(_styleName);
        if (!mapStyle)
        {
            errorMessage = QStringLiteral("Unable to resolve rendering style: %1").arg(_styleName);
            return false;
        }

        auto mapPresentationEnvironment = std::make_shared<OsmAnd::MapPresentationEnvironment>(
            mapStyle,
            static_cast<float>(effectiveScale),
            1.0f,
            1.0f);
        mapPresentationEnvironment->setLocaleLanguageId(_locale);
        mapPresentationEnvironment->setSettings(QHash<QString, QString>{
            {QStringLiteral("nightMode"), _nightMode ? QStringLiteral("true") : QStringLiteral("false")},
        });

        auto primitiviser = std::make_shared<OsmAnd::MapPrimitiviser>(mapPresentationEnvironment);
        auto mapObjectsProvider = std::make_shared<OsmAnd::ObfMapObjectsProvider>(
            _obfsCollection,
            OsmAnd::ObfMapObjectsProvider::Mode::OnlyBinaryMapObjects,
            kConcurrentObfReadLimit);
        auto primitivesProvider = std::make_shared<OsmAnd::MapPrimitivesProvider>(
            mapObjectsProvider,
            primitiviser,
            rasterSize);

        _mapPresentationEnvironment = std::move(mapPresentationEnvironment);
        _primitiviser = std::move(primitiviser);
        _mapObjectsProvider = std::move(mapObjectsProvider);
        _primitivesProvider = std::move(primitivesProvider);
        _rasterizer = std::make_unique<OsmAnd::MapRasterizer>(_mapPresentationEnvironment);
        _deviceScale = effectiveScale;
        _rasterSize = rasterSize;
        return true;
    }

    std::shared_ptr<OsmAnd::MapStylesCollection> _stylesCollection;
    std::shared_ptr<OsmAnd::ObfsCollection> _obfsCollection;
    std::shared_ptr<OsmAnd::MapPresentationEnvironment> _mapPresentationEnvironment;
    std::shared_ptr<OsmAnd::MapPrimitiviser> _primitiviser;
    std::shared_ptr<OsmAnd::ObfMapObjectsProvider> _mapObjectsProvider;
    std::shared_ptr<OsmAnd::MapPrimitivesProvider> _primitivesProvider;
    std::unique_ptr<OsmAnd::MapRasterizer> _rasterizer;
    QString _resourcesRoot;
    QString _stylePath;
    QString _styleName;
    QString _locale;
    bool _nightMode = false;
    double _deviceScale = 0.0;
    unsigned int _rasterSize = kReferenceTileSize;
    bool _initialized = false;
};


OsmAndRenderService::OsmAndRenderService()
    : _impl(std::make_unique<Impl>())
{
}

OsmAndRenderService::~OsmAndRenderService()
{
    shutdown();
}

bool OsmAndRenderService::initialize(
    const QStringList& obfPaths,
    const QString& resourcesRoot,
    const QString& stylePath,
    bool nightMode,
    QString& errorMessage)
{
    return _impl->initialize(obfPaths, resourcesRoot, stylePath, nightMode, errorMessage);
}

bool OsmAndRenderService::renderTile(
    int zoom,
    int x,
    int y,
    double deviceScale,
    const QString& outputPath,
    QString& errorMessage)
{
    return _impl->renderTile(zoom, x, y, deviceScale, outputPath, errorMessage);
}

bool OsmAndRenderService::renderTileRgba(
    int zoom,
    int x,
    int y,
    double deviceScale,
    QByteArray& pixelData,
    int& width,
    int& height,
    int& stride,
    QString& errorMessage)
{
    return _impl->renderTileRgba(
        zoom, x, y, deviceScale, pixelData, width, height, stride, errorMessage);
}

bool OsmAndRenderService::dumpTileCaptions(
    int zoom, int x, int y, int limit, QString& errorMessage)
{
    return _impl->dumpTileCaptions(zoom, x, y, limit, errorMessage);
}

void OsmAndRenderService::shutdown()
{
    if (_impl)
        _impl->shutdown();
}

bool OsmAndRenderService::initialized() const
{
    return _impl && _impl->initialized();
}
