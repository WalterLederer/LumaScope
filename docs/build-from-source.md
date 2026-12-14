# Building LumaScope and its native dependencies

[Back to README](../README.md)

This guide describes how the buildable components in this repository are compiled, where their source code comes from, which tools are required, and how the resulting binaries are staged for the LumaScope application.

For inherited and third-party license terms, including the Light Matter MIT notice and the licensing differences between OsmAnd Core and OsmAnd resources, see [Licensing and third-party notices](licensing.md).

The instructions reflect the current Windows build setup. LumaScope is currently supported on Windows. Some OsmAnd helper projects contain experimental Linux/macOS build scripts, but those are not equivalent to a supported application build.

## 1. Build overview

The production build combines several independently compiled components:

| Component | Source | Build system | Output / purpose |
| --- | --- | --- | --- |
| LumaScope renderer and desktop app | `apps/`, `libs/` | Nx, Angular, Electron | Main application |
| OsmAnd native SDK integration | Upstream OsmAnd Core sources in the separate local `OsmAnd-SDK` checkout, plus `tools/osmand_render_helper_native/` | CMake, Qt 6, MinGW | OBF tile renderer, persistent Atlas renderer and offline address-search helper |
| Valhalla routing engine | Pinned `vendor/valhalla` submodule (maintained fork of `valhalla/valhalla`) | CMake, Visual Studio, vcpkg | Valhalla libraries and routing helper |
| Mapsforge renderer | `tools/mapsforge-renderer/` | Maven, Java | Self-contained Java renderer JAR |
| DXGI / WIC native module | `tools/dxgi-native/` | CMake, MSVC | Node-API addon for DXGI capture and asynchronous FP16 JPEG XR encoding through WIC |
| Windows Shell context-menu helper | `tools/windows-shell-context-menu/` | CMake, Visual Studio 2022 C++ | Native Shell context-menu executable for files and folders |
| OsmAnd map resources | Separate upstream data repository | No compilation | Rendering styles and other runtime resources |
| Mapsforge map/theme files | External user-provided data | No compilation | Map data and XML rendering themes |
| Valhalla routing tiles/configuration | External routing data/configuration | No compilation by LumaScope | Graph data and routing profiles |

A normal production package is created with:

```powershell
npm run make:prod
```

This command builds the native DXGI / WIC Node-API module, Mapsforge JAR, Angular/Electron application, stages the minimized Mapsforge Java runtime plus the OsmAnd and Valhalla helpers, and packages the desktop application. It does **not** compile the upstream OsmAnd Core SDK or the complete Valhalla source tree from scratch. The Valhalla source is checked out through the `vendor/valhalla` submodule; its build prerequisites and CMake build directory must already be prepared.

For a build that follows the repository's more defensive cleanup and verification sequence, use the root `build.ps1` script:

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\build.ps1
```

The script checks out the `main` branch, pulls it, runs `npm run build:all`, stages the native helpers, packages the application, verifies the staged OsmAnd helper files and starts the unpacked application.

## 2. Common prerequisites

Install and make the following tools available on `PATH`, unless a script parameter points to a specific executable:

- Git for Windows, including Git Bash.
- Node.js and npm versions compatible with the versions pinned in the root `package.json`.
- PowerShell 7 (the OsmAnd and Valhalla staging scripts require it).
- CMake 3.24 or newer for the native helper projects.
- Visual Studio 2022 C++ build tools and a Windows 10/11 SDK.
- Qt 6 and the matching compiler toolchain for the OsmAnd helper.
- A JDK 17+ and Apache Maven 3.9+ to build the Mapsforge renderer.
- **Mapsforge runtime staging:** a JDK 17 or newer is required on the build PC. The Windows production package contains a minimized Java runtime image generated from that JDK with `jlink`; end-user PCs do not need Java installed. The build script uses `JAVA_HOME` (or a JDK available through `PATH`) to locate `jlink.exe` and `jdeps.exe`.
- Python is only required by the optional OsmAnd official-workspace build flow when its configured Python environment is used.

Use the compiler/toolchain combination expected by each project. In particular, do not mix Qt's MinGW libraries with an MSVC-built helper or reuse a CMake build directory after changing compiler, generator, architecture or Qt installation.

## 3. OsmAnd Core SDK and native helpers

### 3.1 Source layout

The native helper project expects the upstream OsmAnd Core source tree to be available locally at:

```text
vendor/
  osmand/
    core/
    core-legacy/
    build/
    resources/
```

Both `core/CMakeLists.txt` and `core-legacy/CMakeLists.txt` must exist. The source is not compiled from a Java OsmAnd SDK artifact: LumaScope links against the native **OsmAnd Core** C++ libraries.

The repository's helper implementation is in `tools/osmand_render_helper_native/`.

The CMake integration also validates the OsmAnd Core revision before building. `StreetGroup.h` must expose the `attributes` map, and `ObfAddressSectionReader_P.cpp` must parse and copy AddressIndex tag/name attributes into each street group. This is required by LumaScope's offline address-search results; the build fails early when the selected SDK checkout lacks that support. The integration does not silently patch these AddressIndex files during configuration.

For Atlas rendering, CMake applies a narrowly scoped compatibility patch to `core/src/Map/OpenGL/AtlasMapRenderer_OpenGL.cpp`: the framebuffer clear alpha is controlled by the `OSMAND_ATLAS_TRANSPARENT_BACKGROUND` environment variable. This allows transparent Atlas frames where required without changing the normal opaque background behavior. The change is applied to the local SDK source tree during CMake configuration; keep the SDK checkout under version control and review its working-tree status when updating the SDK. Its top-level CMake project includes the upstream OsmAnd build utilities and core CMake files, configures system Qt, and builds these targets:

- `osmand_render_helper` — OBF tile renderer used by the standard OsmAnd renderer path.
- `osmand_atlas_render_helper` — persistent OsmAnd Atlas renderer. It keeps the Atlas renderer alive and returns variable-size RGBA frames to the map window.
- `osmand_search_helper` — native offline address-search process using OsmAnd Core AddressIndex data.
- `osmand_atlas_frame_poc` — separate framebuffer proof-of-concept executable.
- `osmand_native_widget` — native widget library used by the experimental native-widget path.

The production package stages the tile renderer, persistent Atlas renderer and address-search helper. The framebuffer proof-of-concept executable and native widget DLL are deliberately excluded from production staging.

### 3.2 Windows toolchain

The default values in `tools/osmand_render_helper_native/build_helper.ps1` are:

- Qt: `C:\Qt\6.12.0\mingw_64`
- MinGW: `C:\Qt\Tools\mingw1310_64`
- CMake: the CMake executable installed with Visual Studio 2022
- Generator: `MinGW Makefiles`
- Build configuration: `Release`

Install a Qt 6 MinGW kit and its matching MinGW toolchain. The CMake project requires Qt 6 Core, Network, Gui, Widgets, OpenGL, OpenGLWidgets and Sql. It also uses Git Bash for parts of the upstream OsmAnd build system. If your installation paths differ, pass the actual paths to the script.

### 3.3 Compile the OsmAnd helper targets

Run from the repository root in PowerShell 7:

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\tools\osmand_render_helper_native\build_helper.ps1
```

Example with non-default installation paths:

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\tools\osmand_render_helper_native\build_helper.ps1 `
  -QtRoot "C:\Qt\6.12.0\mingw_64" `
  -MinGWRoot "C:\Qt\Tools\mingw1310_64" `
  -BuildType Release
```

The script:

1. Resolves the separate OsmAnd SDK checkout (by default `%LOCALAPPDATA%\\LumaScope\\OsmAnd-SDK`, with the repository-adjacent checkout as fallback) and records its Git revision in the helper build.
2. Verifies Git Bash, Qt, MinGW, CMake and the two OsmAnd Core source trees.
3. Adds Git Bash, Qt and MinGW to the process `PATH`.
4. Configures CMake with the MinGW compiler and the local `vendor/osmand` source tree.
5. Builds the five targets listed above.
6. Writes the executables and runtime dependencies to `tools/osmand_render_helper_native/dist/`.

Expected production helper files include:

- `osmand_render_helper.exe`
- `osmand_atlas_render_helper.exe`
- `osmand_search_helper.exe`
- Qt 6 runtime DLLs
- MinGW runtime DLLs (`libgcc_s_seh-1.dll`, `libstdc++-6.dll`, `libwinpthread-1.dll`)

The build script also contains a separate `build_helper_official.ps1` workflow for building against an official OsmAnd workspace, and `build_native_widget_msvc.ps1` for the experimental MSVC native-widget path. These are specialised workflows; the standard production helper build uses `build_helper.ps1` and MinGW.

### 3.4 Stage the compiled helpers

After a successful compile:

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\tools\osmand-runtime\stage-helpers.ps1
```

This synchronises the required helper executables and runtime DLLs to:

```text
tools/osmand-runtime/stage/helpers/
```

The staging script verifies the production helper executables, including the GPXSee-based Garmin IMG renderer. It checks that the Atlas helper accepts the current display-scale argument and its `--obf-metadata` mode, and that the search helper exposes its `--search` mode. An older executable is rejected rather than silently packaged. The Garmin IMG renderer uses the pinned `vendor/gpxsee` GPL-3.0-only submodule. The build initializes that submodule and compiles the helper with the configured Qt 6 / MinGW toolchain. The stage script also copies the upstream GPXSee licence and third-party notices. The stage directory is synchronized incrementally; the proof-of-concept EXE and native widget DLL are excluded.

### 3.5 OsmAnd resources are data, not SDK binaries

The OsmAnd resources repository is separate from OsmAnd Core and is not compiled by the helper build. Obtain it from [OsmAnd-resources](https://github.com/osmandapp/OsmAnd-resources), extract it, and select its root folder in LumaScope. The selected root must contain:

```text
rendering_styles/default.render.xml
```

The resources remain external to the application package. See [OsmAnd resource notice](../tools/osmand-runtime/OSMAND-RESOURCES-NOTICE.md).

## 4. Valhalla routing engine and LumaScope helper

### 4.1 Valhalla source and native build

The maintained Valhalla fork is pinned as a Git submodule at `vendor/valhalla`:

- Fork: [WalterLederer/valhalla](https://github.com/WalterLederer/valhalla)
- Upstream: [valhalla/valhalla](https://github.com/valhalla/valhalla)
- The submodule revision includes LumaScope's administrative-boundary and admin-builder changes.

Initialize it after cloning or pulling LumaScope:

```powershell
git submodule sync -- vendor/valhalla
git submodule update --init --recursive -- vendor/valhalla
```

The native build directory remains separate from the source checkout. The current Windows layout keeps it in the sibling `Valhalla` directory:

```text
<workspace>\
  LumaScope\
    vendor\valhalla\       # pinned Valhalla source submodule
  Valhalla\
    build-release\         # CMake build directory and vcpkg build dependencies
      CMakeCache.txt
```

The helper staging script locates the build directory in this layout by default. To use another location, set `LUMASCOPE_VALHALLA_BUILD` to the absolute path of the Valhalla CMake build directory.

Configure the Valhalla CMake build directory from the submodule source at `LumaScope/vendor/valhalla`, using the Visual Studio/vcpkg toolchain required by the selected revision. **Do not reuse a CMake cache whose `CMAKE_HOME_DIRECTORY` points to the old external `valhalla-master` checkout**; CMake build directories are tied to the source directory used when they were created. Preserve the existing build directory until its configuration and vcpkg settings have been transferred or a replacement build has been verified.

Once the CMake build directory has been configured against `vendor/valhalla`, compile the Valhalla libraries from the repository root:

```powershell
cmake --build .\..\Valhalla\build-release --config RelWithDebInfo --parallel 8
```

This builds the default targets enabled by that upstream CMake configuration. The required Valhalla libraries and runtime DLLs must be present before building/staging the LumaScope helper in the next step. The exact first-time CMake configuration and dependency options belong to the selected Valhalla revision; follow its current Windows/vcpkg instructions rather than reusing a stale cache or guessed options.

Valhalla build documentation: [Valhalla on GitHub](https://github.com/valhalla/valhalla).

### 4.2 Compile the LumaScope routing helper

LumaScope maintains its own helper source at `tools/valhalla-runtime/src/lumascope_route_helper.cpp`. It links to the `valhalla` library produced by the upstream build. The CMake hook in `tools/valhalla-runtime/cmake/LumaScopeValhallaHelper.cmake` injects this target into the existing Valhalla CMake project without modifying the external checkout.

From the repository root, run:

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\tools\valhalla-runtime\stage-helpers.ps1
```

The script performs the following operations:

1. Locates the configured Valhalla build directory (default: sibling `Valhalla\build-release`).
2. Reads `CMAKE_HOME_DIRECTORY` from `CMakeCache.txt` to identify the exact upstream source directory.
3. Re-runs CMake configuration with `LumaScopeValhallaHelper.cmake` and the LumaScope helper source.
4. Builds the `valhalla_route_helper` target in the `RelWithDebInfo` configuration, using up to eight parallel jobs.
5. Copies the helper executable and the required Valhalla/vcpkg runtime DLLs into `tools/valhalla-runtime/stage/helpers/`.

To specify a non-default build directory:

```powershell
$env:LUMASCOPE_VALHALLA_BUILD = "D:\Dev\Valhalla\build-release"
pwsh -NoProfile -ExecutionPolicy Bypass -File .\tools\valhalla-runtime\stage-helpers.ps1
Remove-Item Env:\LUMASCOPE_VALHALLA_BUILD
```

The output directory contains `valhalla_route_helper.exe` and its runtime DLL dependencies. The script clears the staging directory before copying so stale DLLs from a previous build cannot remain beside the new executable.

### 4.3 Routing data and configuration are not compiled

Valhalla routing tiles/graph data and JSON configuration files are runtime inputs. Compiling Valhalla or the LumaScope helper does not create regional routing data. The configuration must refer to available Valhalla tiles and the selected travel profile.

### 4.4 Build the administrative boundary database

The offline reverse-geocoding path uses a Valhalla **`admin.sqlite`** database in addition to the OsmAnd OBF address lookup. The administrative database contains polygon geometries and names for OSM administrative boundaries. The LumaScope Valhalla helper queries these polygons for the supplied coordinate; it does not derive these boundaries from the routing graph tiles.

The fork's `lua/admin.lua` preserves administrative levels **2, 3, 4, 6 and 8** (country, state, district and municipality levels; level 3 is normalized to level 2). The fork also uses the SpatiaLite `SpatialIndex` to accelerate parent-boundary lookup in `src/mjolnir/adminbuilder.cc`. After changing the Lua configuration, rebuild the admin builder target so the updated Lua logic is compiled into the generated Valhalla build:

```powershell
cmake --build .\build-release --config Release --target valhalla_build_admins
```

Run the resulting `valhalla_build_admins.exe` against the regional OSM PBF and the intended Valhalla data directory, following the command-line options for the checked-out Valhalla revision. The generated `admin.sqlite` belongs in that region's data directory. Rebuilding this database does **not** require rebuilding the routing graph tiles when the routing PBF/tiles themselves have not changed. The LumaScope route helper also does not need rebuilding solely because the administrative database contents changed; it reads the database at runtime.

#### Verified Austria database

The Austria administrative database was rebuilt from the Austria OSM PBF after extending the admin-level selection. The resulting database contains **2,196 administrative areas**, all with non-null geometries:

| Admin level | Areas |
| --- | ---: |
| 2 | 1 |
| 4 | 9 |
| 6 | 93 |
| 8 | 2,093 |
| **Total** | **2,196** |

A spatial point-in-polygon check confirmed the expected hierarchy for a test coordinate in Stockerau: Austria (level 2) → Niederösterreich (level 4) → Bezirk Korneuburg (level 6) → Stockerau (level 8).

The LumaScope reverse-geocoding integration consumes levels **2, 4, 6 and 8** and maps them to Country, State, District and Municipality respectively. Level 3 is retained by the admin builder configuration but is not currently displayed in those columns. Regional databases must be rebuilt separately from their own PBF; the Austria counts above must not be assumed for Europe or other regions.

## 5. Mapsforge Java renderer

The Mapsforge renderer is a standalone Java application implemented in `tools/mapsforge-renderer/`. It uses Mapsforge 0.25.0 libraries and packages its Java library dependencies into one executable JAR. The Windows production packages include both this JAR and a minimized Java runtime image generated with `jlink`. The runtime is staged locally and is not committed to GitHub. Target PCs do not need a separate Java installation.

### Requirements

- JDK 17 or newer (used both to compile the renderer and to generate the bundled runtime).
- Apache Maven 3.9 or newer.
- Network access on the first build so Maven can download declared dependencies.

### Compile

From the repository root:

```powershell
mvn -f tools/mapsforge-renderer/pom.xml clean package
```

Maven compiles the Java sources, shades the runtime dependencies and creates:

```text
tools/mapsforge-renderer/target/mapsforge-renderer.jar
```

The renderer can be started in worker mode with:

```powershell
java -jar tools/mapsforge-renderer/target/mapsforge-renderer.jar --worker
```

See [Mapsforge renderer README](../tools/mapsforge-renderer/README.md) for the worker protocol, catalog command, tile-rendering examples and optional XML theme parameter.

## 6. JPEG XR Windows Imaging Component encoding

JPEG XR encoding runs in-process through the existing native Node-API module in `tools/dxgi-native/`. The desktop process passes its packed FP16 RGBA Node.js Buffer directly to `encodeJxr`; the addon copies the input before queueing asynchronous Node-API work and performs WIC encoding on a worker thread. There is no encoder executable, raw-pixel temporary file, child process, or stdout transport.

The encoder requests `GUID_WICPixelFormat64bppRGBAHalf` and verifies that WIC does not substitute another format. RGB half-float samples are preserved; desktop-capture alpha is forced to 1.0. The capture quality percentage maps to WIC `ImageQuality` (0.0–1.0), with 100 requesting lossless JPEG XR. The output is created exclusively, so an existing file is not overwritten.

### Requirements and build

The native addon is Windows-only and uses the Windows SDK's WIC interfaces. It is built together with DXGI:

```powershell
npm run build:dxgi-native
```

CMake links the Windows Imaging Component and COM libraries (`windowscodecs`, `ole32`, `oleaut32`). The native smoke test also encodes a small FP16 RGBA image through the Node-API method:

```powershell
npm run test:dxgi-native
```

## 7. Windows Shell context-menu helper

The Windows Shell context-menu bridge is a native C++ executable. It asks the Windows Shell for the selected file or folder's classic context menu through the COM `IContextMenu`, `IContextMenu2` and `IContextMenu3` interfaces. This allows Windows and installed Shell extensions to contribute their normal commands and submenus.

### Requirements

- Windows 10/11.
- PowerShell 7.
- CMake 3.24 or newer.
- Visual Studio 2022 C++ build tools and a Windows SDK.

### Compile

From the repository root:

```powershell
npm run build:windows-shell-context-menu
```

This runs `tools/windows-shell-context-menu/build.ps1`, configures a Visual Studio x64 CMake build and compiles the Release executable. The staged development executable is:

```text
tools/windows-shell-context-menu/stage/lumascope_windows_shell_context_menu.exe
```

The script is also invoked automatically by the Windows backend build and Windows production packaging scripts, including `npm run make:prod`, `npm run make:prod-nsis` and `npm run make:prod-appx`. In packaged applications the executable is copied to `resources/windows-shell-context-menu/`; during development the desktop process loads it from the staging directory above.

The helper is only used on Windows. In Browse, it is available from the thumbnail context menu and the favorites folder tree (right-click or the folder action menu). It displays the native Windows Shell menu for the selected file or directory. See the [Windows Shell context menu guide](windows-context-menu.md) for the editor, filters, colours, IPC flow, host lifecycle and troubleshooting.

## 8. Main Angular/Electron application

The renderer and desktop application are built through the Nx workspace. The root `package.json` defines the scripts:

- `npm run build:all` — Mapsforge renderer, Angular production build and Electron desktop production build.
- `npm run build:mapsforge-renderer` — Maven build of the Mapsforge JAR.
- `npm run stage:mapsforge-runtime` — creates the minimized Java runtime under `tools/mapsforge-renderer/stage/runtime/`.
- `npm run build:windows-shell-context-menu` — CMake/Visual Studio build of the native Windows Shell context-menu helper.
- `nx run desktop:make` — desktop packaging after the helper staging steps.
- `npm run make:prod` — complete production sequence.

Install the Node dependencies first:

```powershell
npm install
```

Then build the application without creating the installer:

```powershell
npm run build:all
```

For the full Windows production package, including the native helper staging steps:

```powershell
npm run make:prod
```

The root `build.ps1` adds repository-branch checking, process cleanup, output cleanup, staged OsmAnd file verification and application startup. It is the preferred entry point for the established local Windows build workflow.

## 9. Components that do not need compilation

The following are external data inputs, not native application projects:

- OsmAnd `.obf` map files.
- OsmAnd resources and rendering styles.
- Mapsforge `.map` files and XML themes.
- MBTiles databases.
- SQLite hillshade databases.
- Valhalla routing tiles and JSON configuration files.
- GPX tracks.

They are downloaded or prepared separately and selected in LumaScope's Offline Files or map settings. Packaging the application does not convert or bundle these regional datasets.

## 10. Troubleshooting and clean rebuilds

- **CMake uses the wrong compiler:** use a fresh build directory after changing the CMake generator, compiler, Qt kit or architecture. CMake caches compiler paths.
- **OsmAnd source missing:** verify that both `vendor/osmand/core/CMakeLists.txt` and `vendor/osmand/core-legacy/CMakeLists.txt` exist.
- **OsmAnd runtime DLL missing:** rebuild with the matching Qt/MinGW kit, then rerun `tools/osmand-runtime/stage-helpers.ps1`.
- **Atlas helper rejected during staging:** rebuild the current `osmand_atlas_render_helper` target; the staging check intentionally rejects older command-line interfaces.
- **Valhalla build directory not found:** set `LUMASCOPE_VALHALLA_BUILD` to the directory containing the Valhalla `CMakeCache.txt`.
- **Valhalla helper does not link:** ensure the selected build directory was configured from the intended Valhalla source tree and has completed the required Valhalla library build for `RelWithDebInfo`.
- **Mapsforge JAR missing:** install JDK/Maven, run the Maven command from the repository root and check `tools/mapsforge-renderer/target/`.
- **Mapsforge runtime staging fails:** set `JAVA_HOME` to a full JDK 17+ installation (not a JRE), then run `npm run stage:mapsforge-runtime`.
- **JPEG XR encoding fails:** rebuild the native addon with `npm run build:dxgi-native` and run `npm run test:dxgi-native`; the WIC HRESULT is included in the native error.
- **Windows Shell context-menu helper missing:** run `npm run build:windows-shell-context-menu` from PowerShell 7 and verify that `tools/windows-shell-context-menu/stage/lumascope_windows_shell_context_menu.exe` exists. The helper must be built before starting the desktop app in development.

For component-specific implementation details, consult the README files next to each tool's source code. This document explains the repository build workflow; upstream projects remain authoritative for their own source acquisition, licensing and dependency setup.
