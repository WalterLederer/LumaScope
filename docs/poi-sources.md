# POI sources

## Source-independent database

LumaScope stores imported points of interest in a central SQLite database, separate from the resource-package drive:

```text
%APPDATA%/LumaScope/data/geonames-poi.sqlite
```

The database stores a stable `source_id` for every POI and maintains a separate `poi_sources` record for each provider. The source record contains its display name and its own **enabled** state. This allows different POI providers to be imported and activated independently instead of treating all POIs as one global layer.

The spatial index is shared, but every stored point belongs to exactly one source. A source can be switched off without deleting its records or changing the activation state of another provider.

## GeoNames

The initial provider is GeoNames. Put the extracted worldwide dataset here:

```text
ResourcePackage/POI/geonames/allCountries.txt
```

The optional `allCountries.zip` archive may remain beside the text file. LumaScope currently imports the extracted tab-separated `allCountries.txt`; it does not extract the ZIP automatically.

The first importer includes GeoNames feature class `S` (spots, buildings and farms). In addition to the display and ASCII names, it stores feature code, country and first two administrative codes, population, elevation, timezone and the GeoNames modification date. The GeoNames source is stored with source ID `geonames`. The source file path, modification time and size are recorded. When the source file changes, the database is rebuilt in a temporary file before it replaces the previous database.

The GeoNames source appears as its own row in **Location → Offline**. Use that row Active checkbox to enable or disable GeoNames independently. The **GeoNames POIs** slider in **View** controls the overlay opacity; setting it to zero hides the rendered overlay. The slider and the source activation checkbox have separate purposes.

## Map hover information

Hover over a GeoNames point or its label to see its available details:

- source name;
- ASCII spelling (when it differs from the display name);
- GeoNames feature class and feature code;
- country and first two administrative-area codes;
- population and elevation;
- timezone and source modification date;
- GeoNames record ID;
- geographic coordinates.

The POI overlay is independent of the selected base-map labels and can be drawn over the supported MapLibre map sources.

## Additional GeoNames files

The initial import only requires `allCountries.txt`. The following companion files are not currently required for map display:

- `admin1CodesASCII.txt` and `admin2Codes.txt` — administrative hierarchy lookup tables;
- `alternateNames.txt` and `alternateNamesV2.txt` — alternate and language-specific names;
- `iso-languagecodes.txt` — language-code reference data;
- `adminCode5.txt` — postal-code-related administrative data.

They may be useful for future search, localisation or richer administrative details, but are not needed to build the current GeoNames map overlay.

## Attribution and licence

GeoNames data is published under **Creative Commons Attribution 4.0 (CC BY 4.0)**. Attribute GeoNames when displaying or redistributing derived data. See the [GeoNames website](https://www.geonames.org/) and its [licence information](https://www.geonames.org/export/).