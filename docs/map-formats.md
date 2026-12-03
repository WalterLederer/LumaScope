# Supported map formats

[Back to README](../README.md)

The Help reference lists **5 map source types**.

## Fixing missing photo GPS coordinates

The Location tab's **Fix location** feature reuses whichever map source is currently selected, including online XYZ and all supported offline sources. It does not perform a separate source selection or fallback. Enable **Allow fixing**, pan the map so the fixed centre crosshair marks the desired position, and use **Save GPS position...** to write the selected coordinates into the image file's GPS EXIF metadata. The current map-source setting is left unchanged.

| Format / source | Extension / source | Online | Renderer | Details |
| --- | --- | --- | --- | --- |
| Online map (XYZ tiles) | URL / XYZ tile endpoint | Yes | Leaflet (map window) | Online raster tiles loaded from tile-server URLs; requires an internet connection. |
| MBTiles | `.mbtiles` | No | LumaScope / MapLibre | Offline raster or vector tile database. |
| OsmAnd | `.obf` | No | OsmAnd native renderer | Offline vector map data; labels depend on the selected OsmAnd renderer and its resources/style. |
| Mapsforge | `.map` | No | Mapsforge 0.25.0 | Offline vector map data; visible detail depends on the selected XML render theme. |
| Hillshade database | `.sqlite` | No | Hillshade renderer | SQLite elevation database used to generate shaded-relief overlays; not a standalone base map. |

## Local resources

### OsmAnd

The standard **OsmAnd** renderer uses the native tile helper to render OBF vector-map tiles. The separate **OsmAnd Atlas** renderer keeps an OsmAnd Core Atlas instance alive in a dedicated helper process and returns RGBA frames for the current map viewport; its frame dimensions follow the map-window size rather than being limited to a fixed 256×256 tile. Both paths use the selected OBF files, external OsmAnd resources and rendering-style XML, and apply display-density scaling. Rendered map tiles/frames are cached for reuse.

SQLite hillshade databases are a separate map overlay source and are not part of the OsmAnd Core OBF renderer.

### OBF search and renderer selection

The Location controls provide an **Offline address search** across all enabled, available OsmAnd OBF files. A dedicated `osmand_search_helper.exe` process uses OsmAnd Core's AddressIndex reader to find matching street/address records and returns structured matches. Matching addresses are shown in a result list so the user can choose the intended match; selecting a result moves the map to its coordinates. The native SDK integration preserves AddressIndex tag/name attributes in `StreetGroup` so LumaScope can expose those details in search results.

The View control **Optimize OBF selection by bounds** determines which enabled OBF files are passed to the OsmAnd and OsmAnd Atlas renderers:

- **Enabled:** select OBF files whose geographic bounds and zoom-level coverage intersect the current map viewport. Applicable world basemaps are retained.
- **Disabled:** pass every enabled, available OBF file to the renderer, matching the previous behavior.

This option is persisted across sessions. Disabling it is useful for compatibility or when testing map coverage, while the optimized mode avoids loading unrelated regional OBF files for each viewport.

## Map bounds overlay

The **Show map bounds** option in the map View controls draws the geographic extents of enabled offline maps when valid bounds metadata is available. The overlay is available for:

- **MBTiles** databases, using their stored geographic bounds metadata.
- **OsmAnd OBF** maps, including maps displayed through the OsmAnd Atlas renderer.

The bounds overlay is displayed only at zoom level 10 or lower to keep the map readable at closer scales. The option is enabled only when the selected renderer has at least one enabled supported map with bounds available.

Online XYZ tile sources do not provide per-file geographic bounds for this feature. Mapsforge MAP files are not currently supported by the overlay because LumaScope does not yet expose their bounds to the map view. Hillshade databases are overlays rather than standalone base maps and are not included.

### basemap.at online styles

The online map style selector includes three basemap.at raster WMTS products, loaded by the existing Leaflet tile layer without replacing the map renderer or the independent GPX, routing and photo overlays:

- **basemap.at Standard:** `https://mapsneu.wien.gv.at/basemap/geolandbasemap/normal/google3857/{z}/{y}/{x}.png`
- **basemap.at Grau:** `https://mapsneu.wien.gv.at/basemap/bmapgrau/normal/google3857/{z}/{y}/{x}.png`
- **basemap.at Orthofoto:** `https://mapsneu.wien.gv.at/basemap/bmaporthofoto30cm/normal/google3857/{z}/{y}/{x}.jpeg`

All three use EPSG:3857 and the WMTS `google3857` tile matrix. The row/column order in the service URL is `{y}/{x}`. The map displays the required linked attribution **Datenquelle: basemap.at**. The service covers Austria; outside its coverage area, tiles may be empty. The products are provided online and require an internet connection.

### Mapsforge

The Java Mapsforge renderer (version 0.25.0) reads selected MAP vector files. It uses an external XML render theme when configured, otherwise Mapsforge's built-in default theme. It renders 256×256 vector tiles and applies Windows display-density scaling to text and symbols.

### Valhalla routing

Valhalla is the routing engine and is configured separately from the map renderers. Routing configuration files describe how routing is performed; they do not replace the routing graph tiles. The required Valhalla tiles and supporting resources must be available locally for route calculation.

#### Administrative boundary database

In addition to route calculation, LumaScope uses Valhalla's separate **`admin.sqlite`** database to resolve administrative areas for offline reverse geocoding. The helper performs a coordinate lookup against the stored administrative polygons; this is separate from route-graph tile lookup and does not require the routing tiles to be rebuilt when only administrative boundaries change.

The administrative build configuration in `lua/admin.lua` is extended to retain administrative levels **2, 3, 4, 6 and 8**. The LumaScope reverse-geocoding integration currently selects levels **2, 4, 6 and 8** for its displayed hierarchy:

| Valhalla admin level | LumaScope field |
| --- | --- |
| 2 | Country |
| 4 | State |
| 6 | District |
| 8 | Municipality |

Level 3 is retained in the generated administrative data but is not currently mapped to one of these four result columns. When Valhalla supplies a level already present in the OsmAnd result, the Valhalla polygon result takes precedence; OsmAnd remains the fallback for missing levels.

The administrative database must be generated from the matching regional OSM PBF and placed in the corresponding Valhalla data directory as `admin.sqlite`. It is not created by the LumaScope routing helper and is not interchangeable with the routing graph tiles. See [Valhalla administrative database build](build-from-source.md#44-build-the-administrative-boundary-database) for the build procedure and the verified Austria database counts.


## Garmin IMG maps

LumaScope also supports Garmin `.img` map files through the integrated GPXSee-based renderer. The resource package scanner recognises them below a `Garmin` directory. The two renderer variants are **Garmin IMG (tile 256)** and **Garmin IMG (tile 1024)**. See [Garmin IMG maps](garmin-img.md) for the folder layout and activation details.

## Points of interest

GeoNames place data is imported into a central SQLite database and rendered as an independent map overlay. POI providers have their own source identifiers and activation states in the Offline list. See [POI sources](poi-sources.md) for the GeoNames dataset, source activation and hover details.
