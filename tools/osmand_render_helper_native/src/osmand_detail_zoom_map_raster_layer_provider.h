#pragma once

#include <OsmAndCore/QtExtensions.h>

#include <algorithm>
#include <memory>

#include <OsmAndCore/Map/MapRasterLayerProvider_Software.h>
#include <OsmAndCore/Map/MapPrimitivesProvider.h>

class DetailZoomMapRasterLayerProvider final : public OsmAnd::MapRasterLayerProvider_Software
{
public:
    explicit DetailZoomMapRasterLayerProvider(
        const std::shared_ptr<OsmAnd::MapPrimitivesProvider>& primitivesProvider,
        int detailZoomOffset = 0)
        : OsmAnd::MapRasterLayerProvider_Software(primitivesProvider, true, true, true)
        , _detailZoomOffset(std::clamp(detailZoomOffset, -2, 2))
    {
    }
    bool obtainData(
        const OsmAnd::IMapDataProvider::Request& request,
        std::shared_ptr<OsmAnd::IMapDataProvider::Data>& outData,
        std::shared_ptr<OsmAnd::Metric>* const pOutMetric = nullptr) override
    {
        OsmAnd::IMapTiledDataProvider::Request detailedRequest(request);
        if (detailedRequest.zoom != OsmAnd::InvalidZoomLevel)
        {
            const auto requestedDetailZoom = static_cast<int>(detailedRequest.zoom)
                + _detailZoomOffset;
            const auto clampedDetailZoom = std::clamp(
                requestedDetailZoom,
                static_cast<int>(OsmAnd::ZoomLevel::MinZoomLevel),
                static_cast<int>(OsmAnd::ZoomLevel::MaxZoomLevel));
            detailedRequest.detailedZoom = static_cast<OsmAnd::ZoomLevel>(clampedDetailZoom);
        }

        return OsmAnd::MapRasterLayerProvider_Software::obtainData(
            detailedRequest, outData, pOutMetric);
    }

    void obtainDataAsync(
        const OsmAnd::IMapDataProvider::Request& request,
        const OsmAnd::IMapDataProvider::ObtainDataAsyncCallback callback,
        const bool collectMetric = false) override
    {
        // AtlasMapRenderer normally requests raster tiles asynchronously.
        // Apply the same detailedZoom override here as in obtainData(); otherwise
        // the detail-zoom setting is silently bypassed by the active render path.
        OsmAnd::IMapTiledDataProvider::Request detailedRequest(request);
        if (detailedRequest.zoom != OsmAnd::InvalidZoomLevel)
        {
            const auto requestedDetailZoom = static_cast<int>(detailedRequest.zoom)
                + _detailZoomOffset;
            const auto clampedDetailZoom = std::clamp(
                requestedDetailZoom,
                static_cast<int>(OsmAnd::ZoomLevel::MinZoomLevel),
                static_cast<int>(OsmAnd::ZoomLevel::MaxZoomLevel));
            detailedRequest.detailedZoom = static_cast<OsmAnd::ZoomLevel>(clampedDetailZoom);
        }

        OsmAnd::MapRasterLayerProvider_Software::obtainDataAsync(
            detailedRequest, callback, collectMetric);
    }

private:
    const int _detailZoomOffset;
};
