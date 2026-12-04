#include "map/imgmap.h"
#include "map/IMG/vectortile_img.h"
#include "map/pcs.h"
#include "map/projection.h"
#include "common/coordinates.h"
#include "common/rectc.h"

#include <QBuffer>
#include <QByteArray>
#include <QDir>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QGuiApplication>
#include <QImage>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QPainter>
#include <QResource>

#include <algorithm>
#include <cmath>
#include <iostream>
#include <limits>
#include <memory>
#include <vector>

namespace {
constexpr double kMaxMercatorLatitude = 85.0511287798066;
constexpr const char* kVersion = "Garmin IMG Helper 0.1 (GPXSee 16.21)";
struct OpenMap { QString path; std::unique_ptr<IMGMap> map; RectC bounds; };

QJsonObject makeResponse(const QString& status, const QString& command, const QJsonValue& requestId) {
    QJsonObject response{{QStringLiteral("status"), status}, {QStringLiteral("command"), command}};
    if (!requestId.isUndefined() && !requestId.isNull()) response.insert(QStringLiteral("request_id"), requestId);
    return response;
}
QJsonObject makeError(const QString& command, const QJsonValue& requestId, const QString& message) {
    auto response = makeResponse(QStringLiteral("error"), command, requestId);
    response.insert(QStringLiteral("message"), message);
    return response;
}
void writeResponse(const QJsonObject& response) {
    const QByteArray json = QJsonDocument(response).toJson(QJsonDocument::Compact);
    std::cout.write(json.constData(), json.size()); std::cout.put('\n'); std::cout.flush();
}
double tileLatitude(double y, double tileCount) {
    const double n = M_PI * (1.0 - 2.0 * y / tileCount);
    return std::atan(std::sinh(n)) * 180.0 / M_PI;
}
bool parseInteger(const QJsonObject& request, const char* key, int& value) {
    const QJsonValue v = request.value(QLatin1String(key));
    if (!v.isDouble()) return false;
    const double n = v.toDouble();
    if (!std::isfinite(n) || std::floor(n) != n || n < std::numeric_limits<int>::min() || n > std::numeric_limits<int>::max()) return false;
    value = static_cast<int>(n); return true;
}

class GarminImgSession {
public:
    QJsonObject open(const QJsonObject& request, const QJsonValue& requestId) {
        const QJsonValue pathsValue = request.value(QStringLiteral("map_paths"));
        if (!pathsValue.isArray() || pathsValue.toArray().isEmpty()) return makeError(QStringLiteral("open"), requestId, QStringLiteral("No Garmin IMG map paths were supplied."));
        std::vector<OpenMap> nextMaps; QJsonArray normalizedPaths; QJsonArray mapMetadata;
        for (const QJsonValue& pathValue : pathsValue.toArray()) {
            if (!pathValue.isString() || pathValue.toString().trimmed().isEmpty()) return makeError(QStringLiteral("open"), requestId, QStringLiteral("A Garmin IMG path is empty or invalid."));
            const QString path = QDir::cleanPath(QFileInfo(pathValue.toString().trimmed()).absoluteFilePath());
            const QFileInfo info(path);
            if (info.suffix().compare(QStringLiteral("img"), Qt::CaseInsensitive) != 0 || !info.isFile())
                return makeError(QStringLiteral("open"), requestId, QStringLiteral("Garmin IMG file does not exist or has an invalid extension: %1").arg(path));
            bool duplicate = false;
            for (const auto& existing : nextMaps) if (existing.path.compare(path, Qt::CaseInsensitive) == 0) { duplicate = true; break; }
            if (duplicate) continue;
            auto map = std::make_unique<IMGMap>(path, false);
            if (!map->isValid()) return makeError(QStringLiteral("open"), requestId, QStringLiteral("GPXSee could not open '%1': %2").arg(path, map->errorString()));
            map->load(Projection(), Projection(PCS::pcs(3857)), displayDensity_, false, false, -1, 0);
            const RectC bounds = map->llBounds();
            if (!bounds.isValid()) return makeError(QStringLiteral("open"), requestId, QStringLiteral("GPXSee returned invalid geographic bounds for: %1").arg(path));
            QJsonArray zoomLevels;
            bool hasOverviewLevels = false;
            const QVector<IMG::Zoom>& mapZoomLevels = map->zoomLevels();
            for (int i = 0; i < mapZoomLevels.size(); ++i) {
                const IMG::Zoom& zoom = mapZoomLevels.at(i);
                zoomLevels.append(QJsonObject{
                    {QStringLiteral("level"), static_cast<int>(zoom.level())},
                    {QStringLiteral("bits"), static_cast<int>(zoom.bits())}
                });
                if (i > 0 && zoom.level() > mapZoomLevels.at(i - 1).level()) hasOverviewLevels = true;
            }
            mapMetadata.append(QJsonObject{
                {QStringLiteral("path"), path},
                {QStringLiteral("name"), map->name()},
                {QStringLiteral("bounds"), QJsonObject{
                    {QStringLiteral("west"), bounds.left()},
                    {QStringLiteral("south"), bounds.bottom()},
                    {QStringLiteral("east"), bounds.right()},
                    {QStringLiteral("north"), bounds.top()}
                }},
                {QStringLiteral("has_overview_levels"), hasOverviewLevels},
                {QStringLiteral("zoom_levels"), zoomLevels}
            });
            normalizedPaths.append(path); nextMaps.push_back(OpenMap{path, std::move(map), bounds});
        }
        if (nextMaps.empty()) return makeError(QStringLiteral("open"), requestId, QStringLiteral("No usable Garmin IMG maps were found."));

        maps_.swap(nextMaps);
        auto response = makeResponse(QStringLiteral("ok"), QStringLiteral("open"), requestId);
        response.insert(QStringLiteral("opened"), true); response.insert(QStringLiteral("map_count"), static_cast<int>(maps_.size())); response.insert(QStringLiteral("map_paths"), normalizedPaths); response.insert(QStringLiteral("maps"), mapMetadata);
        return response;
    }
    QJsonObject render(const QJsonObject& request, const QJsonValue& requestId) {
        if (maps_.empty()) return makeError(QStringLiteral("render"), requestId, QStringLiteral("No Garmin IMG maps are open."));
        int z = 0, x = 0, y = 0, tileSize = 256;
        if (!parseInteger(request, "z", z) || !parseInteger(request, "x", x) || !parseInteger(request, "y", y)) return makeError(QStringLiteral("render"), requestId, QStringLiteral("Tile coordinates must be integers."));
        if (request.contains(QStringLiteral("tile_size")) && !parseInteger(request, "tile_size", tileSize))
            return makeError(QStringLiteral("render"), requestId, QStringLiteral("Tile size must be an integer."));
        if (tileSize != 256 && tileSize != 1024)
            return makeError(QStringLiteral("render"), requestId, QStringLiteral("Tile size must be 256 or 1024 pixels."));
        double displayDensity = 1.0;
        if (request.contains(QStringLiteral("display_density"))) {
            const QJsonValue densityValue = request.value(QStringLiteral("display_density"));
            if (!densityValue.isDouble() || !std::isfinite(densityValue.toDouble()))
                return makeError(QStringLiteral("render"), requestId, QStringLiteral("Display density must be a finite number."));
            displayDensity = std::clamp(densityValue.toDouble(), 1.0, 3.0);
        }
        if (std::abs(displayDensity - displayDensity_) > 0.001) {
            for (auto& entry : maps_) {
                entry.map->unload();
                entry.map->load(Projection(), Projection(PCS::pcs(3857)), displayDensity, false, false, -1, 0);
            }
            displayDensity_ = displayDensity;
        }
        if (z < 0 || z > 22) return makeError(QStringLiteral("render"), requestId, QStringLiteral("Tile zoom is outside the supported range 0–22."));
        const double tileCount = std::ldexp(1.0, z);
        if (x < 0 || y < 0 || x >= tileCount || y >= tileCount) return makeError(QStringLiteral("render"), requestId, QStringLiteral("Tile x/y coordinates are outside the selected zoom."));
        const double lonLeft = static_cast<double>(x) / tileCount * 360.0 - 180.0;
        const double lonRight = static_cast<double>(x + 1) / tileCount * 360.0 - 180.0;
        const double latTop = std::min(kMaxMercatorLatitude, tileLatitude(y, tileCount));
        const double latBottom = std::max(-kMaxMercatorLatitude, tileLatitude(y + 1, tileCount));
        const RectC tileBounds(Coordinates(lonLeft, latTop), Coordinates(lonRight, latBottom));
        QImage tile(tileSize, tileSize, QImage::Format_ARGB32_Premultiplied);
        tile.fill(Qt::transparent);
        QPainter painter(&tile); painter.setRenderHint(QPainter::Antialiasing); painter.setRenderHint(QPainter::TextAntialiasing);
        int coveringMapCount = 0;
        QJsonArray zoomSelections;
        QJsonArray mapRenderDiagnostics;
        // GPXSee's IMG zoom range starts at the first TRE bits for overview/base maps.
        // Regular detailed maps get a two-bit lower margin, matching MapData::zooms().
        // Skipping maps below that range prevents detailed maps from being forced into
        // their coarsest TRE level at world-map scales.
        const int imgZoom = z + (tileSize == 1024 ? 10 : 8);
        for (auto& entry : maps_) {
            const QVector<IMG::Zoom>& availableZooms = entry.map->zoomLevels();
            bool hasOverviewLevels = false;
            for (int i = 1; i < availableZooms.size(); ++i) {
                if (availableZooms.at(i).level() > availableZooms.at(i - 1).level()) {
                    hasOverviewLevels = true;
                    break;
                }
            }
            const int minZoomBits = availableZooms.isEmpty() ? 0 :
                std::max(0, static_cast<int>(availableZooms.first().bits()) - (hasOverviewLevels ? 0 : 2));
            // The IMG's internal product name is not guaranteed to contain "World":
            // some basemaps use a vendor/product name while the actual file is
            // explicitly named Worldmap. Also recognize genuinely global coverage.
            const QString internalMapName = entry.map->name();
            const QString mapFileName = QFileInfo(entry.path).fileName();
            const bool worldNameMatch =
                internalMapName.contains(QStringLiteral("world"), Qt::CaseInsensitive) ||
                mapFileName.contains(QStringLiteral("world"), Qt::CaseInsensitive);
            const bool globalGeographicCoverage =
                entry.bounds.left() <= -179.0 && entry.bounds.right() >= 179.0 &&
                entry.bounds.top() - entry.bounds.bottom() >= 120.0;
            const bool isWorldMap = worldNameMatch || globalGeographicCoverage;
            const QString worldMapDetection = worldNameMatch
                ? QStringLiteral("name_or_filename")
                : globalGeographicCoverage ? QStringLiteral("global_bounds") : QStringLiteral("regional");
            // Use the application's XYZ tile zoom directly: world map for overview
            // zooms 1–7, detailed regional maps from zoom 8 onward.
            const bool mapMatchesAppZoom = z <= 7 ? isWorldMap : !isWorldMap;
            const bool intersects = entry.bounds.intersects(tileBounds);
            // World maps contain overview data below the first detailed TRE zoom.
            // Their first available overview level must remain usable at app zooms 1–7.
            const bool inZoomRange = !availableZooms.isEmpty() &&
                (isWorldMap ? imgZoom <= 28 : imgZoom >= minZoomBits && imgZoom <= 28);
            // At overview scales the XYZ-derived IMG zoom can be below the
            // first TRE level in the world map. GPXSee then has no usable
            // subdivision to draw. Clamp to the first available world-map
            // level so that its overview data remains visible at app zoom 1–7.
            const int renderImgZoom = isWorldMap && !availableZooms.isEmpty()
                ? std::max(imgZoom, minZoomBits)
                : imgZoom;
            QJsonObject diagnostic{
                {QStringLiteral("name"), entry.map->name()},
                {QStringLiteral("file_name"), mapFileName},
                {QStringLiteral("is_world_map"), isWorldMap},
                {QStringLiteral("world_map_detection"), worldMapDetection},
                {QStringLiteral("img_zoom"), imgZoom},
                {QStringLiteral("render_img_zoom"), renderImgZoom},
                {QStringLiteral("min_zoom_bits"), minZoomBits},
                {QStringLiteral("max_zoom_bits"), 28},
                {QStringLiteral("has_overview_levels"), hasOverviewLevels},
                {QStringLiteral("bounds_intersect"), intersects},
                {QStringLiteral("in_zoom_range"), inZoomRange},
                {QStringLiteral("drawn"), false}
            };
            if (!mapMatchesAppZoom) {
                diagnostic.insert(QStringLiteral("skip_reason"), isWorldMap
                    ? QStringLiteral("world_map_used_only_at_zoom_1_to_7")
                    : QStringLiteral("detailed_maps_used_from_zoom_8"));
                mapRenderDiagnostics.append(diagnostic);
                continue;
            }
            if (!intersects) {
                diagnostic.insert(QStringLiteral("skip_reason"), QStringLiteral("outside_map_bounds"));
                mapRenderDiagnostics.append(diagnostic);
                continue;
            }
            if (!inZoomRange) {
                diagnostic.insert(QStringLiteral("skip_reason"), QStringLiteral("outside_map_zoom_range"));
                mapRenderDiagnostics.append(diagnostic);
                continue;
            }
            entry.map->setZoom(renderImgZoom);
            const QPointF topLeft = entry.map->ll2xy(Coordinates(lonLeft, latTop));
            const QPointF bottomRight = entry.map->ll2xy(Coordinates(lonRight, latBottom));
            const QRectF mapRect(topLeft, bottomRight);
            if (!std::isfinite(mapRect.left()) || !std::isfinite(mapRect.top()) || mapRect.width() <= 0.0 || mapRect.height() <= 0.0) {
                diagnostic.insert(QStringLiteral("skip_reason"), QStringLiteral("invalid_map_rect"));
                mapRenderDiagnostics.append(diagnostic);
                continue;
            }
            int effectiveImgZoom = renderImgZoom;
            int effectiveZoomLevel = -1;
            QRectF effectiveMapRect = mapRect;
            QJsonArray worldZoomAttempts;
            if (isWorldMap && !availableZooms.isEmpty()) {
                struct ZoomCandidate { int bits; int level; };
                std::vector<ZoomCandidate> candidates;
                for (const IMG::Zoom& zoom : availableZooms) {
                    const int bits = static_cast<int>(zoom.bits());
                    const bool duplicate = std::any_of(candidates.begin(), candidates.end(),
                        [bits](const ZoomCandidate& candidate) { return candidate.bits == bits; });
                    if (!duplicate) candidates.push_back({bits, static_cast<int>(zoom.level())});
                }
                std::stable_sort(candidates.begin(), candidates.end(),
                    [renderImgZoom](const ZoomCandidate& a, const ZoomCandidate& b) {
                        return std::abs(a.bits - renderImgZoom) < std::abs(b.bits - renderImgZoom);
                    });
                int bestSubdivisionCount = -1;
                for (const ZoomCandidate& candidate : candidates) {
                    // setZoom changes IMG's coordinate transform. Recalculate the
                    // geographic tile rectangle for every candidate; reusing the
                    // rectangle from the originally requested zoom shifts tiles
                    // to unrelated locations (and creates seams/stripes).
                    entry.map->setZoom(candidate.bits);
                    const QPointF candidateTopLeft = entry.map->ll2xy(Coordinates(lonLeft, latTop));
                    const QPointF candidateBottomRight = entry.map->ll2xy(Coordinates(lonRight, latBottom));
                    const QRectF candidateMapRect(candidateTopLeft, candidateBottomRight);
                    const bool candidateRectValid =
                        std::isfinite(candidateMapRect.left()) &&
                        std::isfinite(candidateMapRect.top()) &&
                        std::isfinite(candidateMapRect.width()) &&
                        std::isfinite(candidateMapRect.height()) &&
                        candidateMapRect.width() > 0.0 &&
                        candidateMapRect.height() > 0.0;
                    if (!candidateRectValid) {
                        worldZoomAttempts.append(QJsonObject{
                            {QStringLiteral("level"), candidate.level},
                            {QStringLiteral("bits"), candidate.bits},
                            {QStringLiteral("invalid_map_rect"), true}
                        });
                        continue;
                    }
                    QImage probe(tileSize, tileSize, QImage::Format_ARGB32_Premultiplied);
                    probe.fill(Qt::transparent);
                    QPainter probePainter(&probe);
                    probePainter.setRenderHint(QPainter::Antialiasing);
                    probePainter.setRenderHint(QPainter::TextAntialiasing);
                    IMG::VectorTile::resetDiagnostics();
                    probePainter.save();
                    probePainter.translate(-candidateMapRect.left(), -candidateMapRect.top());
                    entry.map->draw(&probePainter, candidateMapRect, Map::Block);
                    probePainter.restore();
                    probePainter.end();
                    const qint64 subdivisions = IMG::VectorTile::diagnosticSubdivisions();
                    worldZoomAttempts.append(QJsonObject{
                        {QStringLiteral("level"), candidate.level},
                        {QStringLiteral("bits"), candidate.bits},
                        {QStringLiteral("subdivisions"), subdivisions},
                        {QStringLiteral("polygons"), static_cast<qint64>(IMG::VectorTile::diagnosticPolygons())},
                        {QStringLiteral("lines"), static_cast<qint64>(IMG::VectorTile::diagnosticLines())},
                        {QStringLiteral("points"), static_cast<qint64>(IMG::VectorTile::diagnosticPoints())}
                    });
                    if (subdivisions > bestSubdivisionCount) {
                        bestSubdivisionCount = static_cast<int>(subdivisions);
                        effectiveImgZoom = candidate.bits;
                        effectiveZoomLevel = candidate.level;
                        effectiveMapRect = candidateMapRect;
                    }
                    if (subdivisions > 0) break;
                }
                entry.map->setZoom(effectiveImgZoom);
                // Keep the transform and rectangle in sync for the real draw.
                const QPointF effectiveTopLeft = entry.map->ll2xy(Coordinates(lonLeft, latTop));
                const QPointF effectiveBottomRight = entry.map->ll2xy(Coordinates(lonRight, latBottom));
                effectiveMapRect = QRectF(effectiveTopLeft, effectiveBottomRight);
                zoomSelections.append(QJsonObject{
                    {QStringLiteral("name"), entry.map->name()},
                    {QStringLiteral("img_zoom"), imgZoom},
                    {QStringLiteral("requested_bits"), renderImgZoom},
                    {QStringLiteral("selected_level"), effectiveZoomLevel},
                    {QStringLiteral("selected_bits"), effectiveImgZoom},
                    {QStringLiteral("attempts"), worldZoomAttempts}
                });
                diagnostic.insert(QStringLiteral("world_zoom_attempts"), worldZoomAttempts);
                diagnostic.insert(QStringLiteral("effective_img_zoom"), effectiveImgZoom);
                diagnostic.insert(QStringLiteral("effective_zoom_level"), effectiveZoomLevel);
            }
            QElapsedTimer drawTimer;
            drawTimer.start();
            IMG::VectorTile::resetDiagnostics();
            painter.save(); painter.translate(-effectiveMapRect.left(), -effectiveMapRect.top());
            entry.map->draw(&painter, effectiveMapRect, Map::Block); painter.restore(); ++coveringMapCount;
            diagnostic.insert(QStringLiteral("drawn"), true);
            diagnostic.insert(QStringLiteral("draw_ms"), static_cast<qint64>(drawTimer.elapsed()));
            diagnostic.insert(QStringLiteral("subdivisions_found"), static_cast<qint64>(IMG::VectorTile::diagnosticSubdivisions()));
            diagnostic.insert(QStringLiteral("polygons_found"), static_cast<qint64>(IMG::VectorTile::diagnosticPolygons()));
            diagnostic.insert(QStringLiteral("lines_found"), static_cast<qint64>(IMG::VectorTile::diagnosticLines()));
            diagnostic.insert(QStringLiteral("points_found"), static_cast<qint64>(IMG::VectorTile::diagnosticPoints()));
            diagnostic.insert(QStringLiteral("fallback_zoom_bits"), IMG::VectorTile::diagnosticFallbackBits());
            diagnostic.insert(QStringLiteral("fallback_zoom_level"), IMG::VectorTile::diagnosticFallbackLevel());
            mapRenderDiagnostics.append(diagnostic);
        }
        painter.end();
        QByteArray png; QBuffer buffer(&png);
        if (!buffer.open(QIODevice::WriteOnly) || !tile.save(&buffer, "PNG")) return makeError(QStringLiteral("render"), requestId, QStringLiteral("Could not encode the Garmin IMG tile as PNG."));
        auto response = makeResponse(QStringLiteral("ok"), QStringLiteral("render"), requestId);
        response.insert(QStringLiteral("z"), z); response.insert(QStringLiteral("x"), x); response.insert(QStringLiteral("y"), y);
        response.insert(QStringLiteral("width"), tileSize); response.insert(QStringLiteral("height"), tileSize); response.insert(QStringLiteral("tile_size"), tileSize);
        response.insert(QStringLiteral("format"), QStringLiteral("png")); response.insert(QStringLiteral("covering_map_count"), coveringMapCount);
        response.insert(QStringLiteral("map_render_diagnostics"), mapRenderDiagnostics);
        if (!zoomSelections.isEmpty()) response.insert(QStringLiteral("zoom_selections"), zoomSelections);
        response.insert(QStringLiteral("png_base64"), QString::fromLatin1(png.toBase64())); return response;
    }
    QJsonObject close(const QJsonValue& requestId) { maps_.clear(); auto r = makeResponse(QStringLiteral("ok"), QStringLiteral("close"), requestId); r.insert(QStringLiteral("opened"), false); r.insert(QStringLiteral("map_count"), 0); return r; }
    QJsonObject status(const QJsonValue& requestId) const { auto r = makeResponse(QStringLiteral("ok"), QStringLiteral("status"), requestId); r.insert(QStringLiteral("opened"), !maps_.empty()); r.insert(QStringLiteral("map_count"), static_cast<int>(maps_.size())); return r; }
private:
    std::vector<OpenMap> maps_;
    double displayDensity_ = 1.0;
};
}

int main(int argc, char* argv[]) {
    if (argc > 1 && QByteArray(argv[1]) == "--version") { std::cout << kVersion << std::endl; return 0; }
    if (argc > 1 && QByteArray(argv[1]) == "--help") { std::cout << "Usage: garmin_img_render_helper [--worker|--version|--help]\n"; return 2; }
#if defined(Q_OS_LINUX) || defined(Q_OS_MACOS)
    if (qEnvironmentVariableIsEmpty("DISPLAY") && qEnvironmentVariableIsEmpty("WAYLAND_DISPLAY")) qputenv("QT_QPA_PLATFORM", "offscreen");
#endif
    QGuiApplication app(argc, argv); QCoreApplication::setApplicationName(QStringLiteral("LumaScope Garmin IMG renderer")); Q_INIT_RESOURCE(common);
    GarminImgSession session; std::string line;
    while (std::getline(std::cin, line)) {
        const QByteArray json = QByteArray::fromStdString(line); QJsonParseError parseError;
        const QJsonDocument document = QJsonDocument::fromJson(json, &parseError);
        if (parseError.error != QJsonParseError::NoError || !document.isObject()) { writeResponse(makeError(QStringLiteral("unknown"), QJsonValue(), QStringLiteral("Invalid JSON request: %1").arg(parseError.errorString()))); continue; }
        const QJsonObject request = document.object(); const QString command = request.value(QStringLiteral("command")).toString(); const QJsonValue requestId = request.value(QStringLiteral("request_id"));
        QJsonObject response;
        if (command == QStringLiteral("open")) response = session.open(request, requestId);
        else if (command == QStringLiteral("render")) response = session.render(request, requestId);
        else if (command == QStringLiteral("close")) response = session.close(requestId);
        else if (command == QStringLiteral("status")) response = session.status(requestId);
        else if (command == QStringLiteral("quit")) { response = session.close(requestId); response.insert(QStringLiteral("command"), QStringLiteral("quit")); writeResponse(response); break; }
        else response = makeError(command, requestId, QStringLiteral("Unsupported command: %1").arg(command));
        writeResponse(response);
    }
    session.close(QJsonValue()); return 0;
}
