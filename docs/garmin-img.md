# Garmin IMG maps

## Supported files

LumaScope discovers Garmin map files with the **.img** extension below a directory named `Garmin` in the selected resource package.

Example:

```text
ResourcePackage/
└── Garmin/
    ├── Austria/
    │   └── Austria.img
    └── Europe/
        └── Europe.img
```

The resource-package scanner recognises the path segment `Garmin` and the `.img` extension. Place extracted IMG files in this folder tree and scan the package again. An archive containing an IMG file must be extracted first.

The current integration is for standalone Garmin IMG map files. Files with extensions such as `.gmap` are not discovered as map files by this scanner.

## Offline list and activation

Each discovered IMG file appears as a separate row in **Location → Offline**. Its **Active** checkbox controls whether LumaScope makes that map available to the Garmin IMG renderer. Different regional IMG files can be activated independently.

The map source picker contains two renderer sizes:

- **Garmin IMG (tile 256)**
- **Garmin IMG (tile 1024)**

These are renderer tile-size variants, not different source files or different Garmin map formats. Select the variant in the map source picker; keep the map file itself in the resource package.

## Map rendering

Garmin IMG rendering is provided through the integrated GPXSee-based map support. LumaScope reads the selected local IMG map and renders it through its map tile pipeline. The selected map coverage and the map internal detail determine which geographic content is available; an IMG file being discovered does not by itself guarantee that it contains data for the current viewport.

If a map appears blank:

1. Confirm that the file is a valid, non-empty Garmin `.img` map and is located below `Garmin/`.
2. Confirm that its row is marked **Active** in the Offline list.
3. Select the intended **Garmin IMG (tile 256)** or **Garmin IMG (tile 1024)** source.
4. Check whether the IMG actually covers the current map location and zoom.

## Resource ownership and licensing

The IMG file remains external to LumaScope. LumaScope does not supply Garmin map data or grant redistribution rights. Observe the licence and terms attached to the map from its provider.