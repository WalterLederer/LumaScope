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

## Pocketnavigation

Place the extracted Pocketnavigation category files together in:

```text
ResourcePackage/POI/pocketnavigation/
```

For each category, keep the CSV and BMP files with the same base filename, for example `24 Autohof.csv` and `24 Autohof.bmp`. The resource-package scan imports the CSV records and registers the matching BMP as that category's map icon. ZIP files may remain beside them; the importer reads the CSV directly.

Pocketnavigation CSV records use three comma-separated fields: longitude, latitude and the quoted POI name. Commas inside quoted names are retained, and semicolons and bracketed provider annotations remain part of the name. The category is taken from the CSV filename; it is not inferred from the POI name.

Category metadata is stored in the central POI database in `pocketnavigation_categories`. The icon filename is stored as a path relative to its Pocketnavigation directory, while the directory itself is tracked separately so the original BMP can be located if the resource package is moved. POI records and their spatial index are stored separately from GeoNames and Custom POIs. The source appears independently in **Location → Offline** and can be enabled or disabled there.

A repeated resource scan skips categories whose CSV modification time and file size have not changed. Changed categories are re-imported without deleting other Pocketnavigation categories or other POI sources.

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