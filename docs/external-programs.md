# External programs

[Back to README](../README.md)

LumaScope uses dedicated helper processes for selected native or third-party tasks. The in-app Help panel also profiles short-lived external processes when they are launched. Repeated calls to the same program for the same function are grouped in the current session.

| Program | Function |
| --- | --- |
| `osmand_render_helper.exe` | Native C++ OsmAnd Core OBF tile renderer. Loads the selected OBF map data and rendering resources and renders standard vector-map tiles. |
| `osmand_atlas_render_helper.exe` | Persistent native C++ OsmAnd Core Atlas renderer. Keeps the Atlas instance alive, renders variable-size XYZ images (256px standard tiles or 1024px large tiles) as RGBA pixels and supports OBF metadata queries used by the map-bounds overlay. |
| `garmin_img_render_helper.exe` | Persistent Qt-based Garmin IMG renderer using the GPXSee map core. Opens enabled `.img` files (including adjacent numbered overlay files) and renders transparent 256×256 XYZ PNG tiles. The Windows package includes it under `resources/osmand/helpers/` together with its required Qt runtime files. Build with `npm run build:garmin-img-renderer`; the source is maintained under `tools/garmin-img-renderer/` and GPXSee is pinned as a GPL-3.0-only submodule. |
| `osmand_search_helper.exe` | Native OsmAnd Core AddressIndex search process. Searches enabled OBF files for offline street/address matches and returns structured results for the Location search list. |
| Bundled Java runtime (`mapsforge/runtime/bin/java.exe`) | Minimal Java runtime image generated from the build machine's JDK with `jlink` and shipped inside both Windows package formats. Mapsforge prefers this runtime; `JAVA_HOME` and `PATH` are only fallbacks for development or packages created without the staged runtime. The persistent worker reads selected MAP files and renders 256×256 vector-map tiles using an external XML theme or the built-in default theme. Windows display density is applied to text and symbols. |
| `jxr-wic-encoder.exe` | Encodes an FP16 HDR capture as JPEG XR using the native Windows Imaging Component encoder. |
| `lumascope_windows_shell_context_menu.exe` | Native Windows Shell context-menu host. Uses the Windows Shell `IContextMenu` interfaces to display the classic context menu for a selected file or folder, including installed Shell-extension commands and submenus. Built from `tools/windows-shell-context-menu/`; staged at `tools/windows-shell-context-menu/stage/` and packaged under `resources/windows-shell-context-menu/`. Build with `npm run build:windows-shell-context-menu`. |
| `lumascope_windows_preview_handler.exe` | Native Windows preview host, launched out of process by the desktop application to host Windows preview-handler integrations separately from the Electron renderer. Built from `tools/windows-preview-handler/`; staged at `tools/windows-preview-handler/stage/` and packaged under `resources/windows-preview-handler/`. Build with `npm run build:windows-preview-handler`. |
| `lumascope_dxgi_loupe.exe` | Persistent native DXGI Desktop Duplication service for the screen-capture loupe. Keeps an FP16/scRGB duplication session open and sends fixed 268×268 RGBA16F crops only when the mouse position changes. Built from `tools/hdr-capture-prototype/`; staged at `tools/hdr-capture-prototype/stage/` and packaged under `resources/hdr-capture/`. Build with `npm run build:dxgi-loupe`. |

## Dynamically profiled processes

Other programs appear in the Help panel when LumaScope launches them through its external-process wrapper. The displayed list is session-specific and reflects the programs actually started during that session.

Process memory information is collected without PowerShell:
- **Windows:** Electron's `app.getAppMetrics()` supplies working-set and private-memory values for the main process; the built-in `tasklist.exe` reports working-set memory for external helpers. Private bytes for those external helpers are unavailable.
- **Linux:** process information is read from `/proc`; resident memory comes from `statm`, and private memory is read from `smaps_rollup` when permissions allow it.
- **macOS:** the built-in `ps` command reports resident memory. Private bytes are not currently available.

Processes can exit or become inaccessible while a snapshot is being collected, so the list is best-effort and may vary between refreshes.

## Building the Windows-specific helpers

The Windows helpers above are built by their corresponding npm scripts. The normal Windows packaging workflow (`pwsh build.ps1`) invokes all three build steps and verifies that the context-menu and preview-host executables, as well as the Garmin renderer, are present in the packaged resources. For an individual helper, run its script from the repository root:

```powershell
npm run build:garmin-img-renderer
npm run build:windows-shell-context-menu
npm run build:windows-preview-handler
npm run build:dxgi-loupe
```

