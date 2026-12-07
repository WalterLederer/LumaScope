# Windows Shell context menu

[Back to README](../README.md) · [Feature guide](features.md) · [Build from source](build-from-source.md)

This page documents the Windows Shell context-menu integration in LumaScope: user gestures, the menu editor, filtering and colours, the native helper process, IPC, configuration persistence, diagnostics and build requirements.

## Availability and scope

The integration is available on **Windows only**. It uses the classic Windows Shell context-menu interfaces for the selected filesystem item. Windows itself and installed Shell extensions supply the actual commands, icons and submenus; LumaScope hosts and selectively augments that menu.

The same native helper supports both files and directories. Browse exposes it for image/file rows and for folders in the favorites tree.

## User interaction

### Browse file rows

| Gesture or action | Result |
| --- | --- |
| Right-click a thumbnail or Details row | Opens the native Windows Shell context menu for that file. |
| Ctrl + right-click | Opens the existing LumaScope row-actions (hamburger) popup directly. The native Windows menu is suppressed for this gesture. |

| Shift + right-click | Retains the Windows/Chromium extended-context-menu gesture where the platform delivers it. The LumaScope IPC request does not separately transmit a Shift flag or add `CMF_EXTENDEDVERBS`. |
| Select **Windows context menu** in the row's hamburger popup | Opens the native Windows Shell menu at the pointer position. |
| Select **LumaScope** in the native menu | Sends the selected target path back to the renderer; a matching thumbnail row opens its existing LumaScope row-actions popup. |

The Ctrl gesture reuses the same `openRowActionsMenu()` implementation as the native menu's **LumaScope** command. It does not create a second popup implementation.

### Browse favorite folders

Right-click a folder in the favorites tree, or choose **Windows context menu** from that folder's action menu, to display the native Shell menu for the directory. Shell commands are resolved for the actual directory path, not for an image contained in it.

### Other file-path tables

In Browse Details, folder rows open the native Windows Shell context menu on an ordinary **right-click**. In the Location window, rows that have both a hamburger action menu and a real filesystem path also open the native menu on an ordinary **right-click**. This includes the GPX track database and offline map/resource file lists (including MBTiles, OBF, Garmin IMG, Mapsforge, OsmAnd resources, Hillshade SQL databases and local resource-package entries). Catalogue rows are eligible only when LumaScope can resolve them to a local file path. Rows that contain only URLs, map coordinates, POI data or in-memory tracks do not open a filesystem Shell menu.

## Native menu additions

LumaScope appends its own entries after the filtered Shell entries:

1. **LumaScope** — requests the existing LumaScope row-actions popup for the target path.
2. **Edit context menu...** — opens the LumaScope menu editor.

The **LumaScope** command is a LumaScope-owned native menu item; it is not supplied by a Shell extension. Shell commands remain native commands and are invoked through the original Shell `IContextMenu::InvokeCommand` implementation.

## Context-menu editor

The editor is opened from **Edit context menu...** at the bottom of the native menu. It edits the menu type currently being displayed: file menus and folder menus are configured independently.

- Each displayed top-level leaf command can be enabled or disabled.
- A top-level submenu is represented by its parent entry. Selecting or clearing it keeps or removes the **whole submenu**; submenu children are not listed as separate editor choices.
- The editor displays the command label and the attributed application in brackets.
- Duplicate labels are disambiguated internally so that they can be stored as separate entries.
- Existing Windows Shell separators are listed as **Existing separator** entries. Toggle one off to remove it from the displayed menu.
- Toggle a command to make it the last changed entry, then choose **Insert separator before last changed entry** to add a persistent separator immediately before it. Select a separator and choose **Remove last changed separator** to delete it.
- Separators can be moved with the same up/down commands as menu entries; their order is saved independently for file and folder menus.
- **Done** closes the editor and saves the current selection.
- If no filter has ever been configured for that menu type, all discovered Shell entries are initially selected. Once the editor is saved, the selected set is authoritative. An intentionally empty selection therefore hides all Shell-provided entries while leaving LumaScope's own **LumaScope** and **Edit context menu...** entries available.
- Separators are normalized after filtering so that removed entries do not leave repeated or leading/trailing separators.

### Application attribution

The editor attempts to show the application responsible for each command rather than assigning every command to the aggregate Shell menu handler.

The native helper uses several sources, in order:

1. Inspect the menu handler's `IPersist` class ID and its registered COM server.
2. Match the menu label against the registered `shellex\\ContextMenuHandlers` entries for the file extension/ProgID and applicable file/folder classes.
3. For commands exposing a Unicode verb through `IContextMenu::GetCommandString`, match that verb and the displayed label against registered Shell verb labels and command executable paths.

A parent/aggregate `IContextMenu` class ID alone is not treated as proof that the aggregate application supplied every child command. If the responsible application cannot be established reliably, the editor uses **Windows / Unknown** rather than showing a misleading application name. Shell extensions that do not expose enough metadata may therefore remain unattributed.

## Per-entry background colours

The editor also supports assigning a background colour to the last changed entry:

- Toggle an entry to make it the last changed entry.
- Choose **Choose background color for last changed entry...** to open the Windows colour picker.
- Choose **Clear background color for last changed entry** to remove its custom colour.

Colours are stored per menu entry and separately for file and folder menus. Coloured entries are drawn by the native helper using owner-draw handling. Text colour is selected for contrast; hovering uses the Windows system highlight colours. For coloured submenu parents, the helper reserves and redraws a dedicated right-hand gutter for the submenu chevron so long labels cannot paint over the arrow. Uncoloured Shell entries retain their original rendering.

## Configuration and persistence

The menu editor state is stored in **`LumaScope.config.json`**, in the root `windowsContextMenu` object:

- `windowsContextMenu.files` — file-menu filter.
- `windowsContextMenu.folders` — folder-menu filter.

Each filter stores:

- `configured` — distinguishes the initial unconfigured state (show all entries) from a deliberately configured selection.
- `entries` — discovered entry records containing the stable menu key, label, application label, selected state and optional `#RRGGBB` colour.

The settings are written through the desktop app-settings service; they are not renderer `localStorage` preferences. Older per-type text filter files under the LumaScope application-data directory are read as a migration fallback and removed after the corresponding filter is saved in the JSON configuration.

The native helper reports the complete editor selection through `FILTER` records followed by `FILTER_DONE`. The desktop process serializes these writes and waits for pending filter persistence before opening the next menu, avoiding a stale filter read immediately after an edit.

## Technical architecture

The implementation is split into the renderer, the shared desktop API, Electron's preload/IPC bridge, the desktop process manager and a native C++ helper.

### 1. Renderer

The thumbnail component handles the row's `contextmenu` event:

- Ctrl is checked first; the event is prevented and stopped, then the existing hamburger popup is opened.
- Otherwise, on Windows, the event is prevented and the selected file path and screen coordinates are sent to the desktop process.
- The row is selected before the native menu is requested.

The favorites tree calls the same desktop `showWindowsContextMenu` operation with the selected directory path and pointer coordinates.

The thumbnail component also subscribes to `onWindowsContextMenuAction`. It indexes live thumbnail component instances by case-insensitive file path, so the native **LumaScope** command can locate the matching row and open that row's existing action popup. Duplicate visible instances are handled by opening one matching row.

### 2. Desktop API and IPC

The public desktop API declares:

- `showWindowsContextMenu(filePath, screenX, screenY)` — request a native menu.
- `onWindowsContextMenuAction(callback)` — subscribe to the native **LumaScope** menu action.

The preload exposes these methods through Electron IPC. The desktop process manager validates the platform, path, filesystem target and screen coordinates, converts Electron DIP coordinates to physical screen coordinates, and encodes the UTF-16 path for the native process.

### 3. Persistent native STA host

The helper executable is `lumascope_windows_shell_context_menu.exe`, built from `tools/windows-shell-context-menu/src/main.cpp`.

- It starts as a child process of the Electron desktop process and receives the main window's native handle.
- COM is initialized as a **single-threaded apartment (STA)**.
- A small hidden/tool host window owns the popup and receives the Windows menu messages.
- The helper sends `READY` after startup and then remains alive to serve later requests. A dedicated input thread reads newline-delimited commands from stdin and posts work to the host window; Shell COM calls and menu interaction run on the STA message thread.
- The desktop sends `SHOW\t...` requests containing screen coordinates, the UTF-16LE path encoded as hexadecimal, filter state, selected menu keys and custom colours.
- The host resolves the absolute Shell item with `SHParseDisplayName`, binds to its parent with `SHBindToParent`, checks whether the item is a file or folder, and obtains `IContextMenu` with `IShellFolder::GetUIObjectOf`.
- It queries the Shell menu using `CMF_ITEMMENU | CMF_ASYNCVERBSTATE | CMF_OPTIMIZEFORINVOKE`, applies the relevant filter, appends the LumaScope entries and displays the popup using `TrackPopupMenuEx`.
- The selected Shell command is invoked using `IContextMenu::InvokeCommand`. Unicode invocation is attempted first, with a classic invocation fallback if it fails.
- The helper obtains `IContextMenu2` and `IContextMenu3` when available and forwards the relevant menu messages to the active Shell extension. These interfaces are released after each menu invocation; the host process and its STA window remain alive for the next request.
- The host reports the **LumaScope** selection as an `ACTION\t...` line containing the target path encoded as UTF-16LE hexadecimal. The desktop process decodes it and broadcasts `ProcessManager.windowsContextMenuAction` to the renderer.
- The editor returns filter records through stdout. Diagnostic and timing messages are written to stderr and forwarded to the application log.

### 4. Native menu drawing

The helper leaves Shell-owned owner-drawn items and bitmap-backed items under the Shell extension's control. It only converts eligible entries with configured colours to LumaScope-owned owner-draw records. The host tracks those records separately, measures and paints them, and releases their tracking data after the popup closes.

The custom **Edit context menu...** entry is also owner-drawn. Its hover state uses the system menu highlight, while its idle state uses the LumaScope purple accent. Coloured submenu entries have a dedicated arrow gutter and a chevron drawn last to prevent text overlap.

### 5. Queueing, watchdog and shutdown

Native context-menu requests are serialized through a promise queue. This is important because one STA host can service only one active Shell menu request at a time.

The desktop process starts a 30-second watchdog for a request. The helper sends `INTERACTIVE` only after its host window receives `WM_ENTERMENULOOP`; this stops the watchdog once the popup is genuinely interactive, so a user may keep the menu open for longer than 30 seconds. If a Shell extension blocks before the menu becomes interactive, the desktop process terminates the stalled helper so a later request can start a fresh host.

On application shutdown, the desktop process sends `STOP` and waits briefly for the helper to exit before forcefully terminating it if necessary.

## Logging and troubleshooting

Search the application log for **`[WindowsShellContextMenu]`**. The desktop process logs stages including:

- IPC handler entry;
- filesystem `stat`;
- screen-coordinate conversion;
- queue wait;
- host startup/availability;
- pending filter-save wait and filter read;
- sending the native `SHOW` request;
- native response.

The native helper additionally logs timings for Shell item parsing/binding, `GetUIObjectOf`, `QueryContextMenu`, menu-entry collection and the `TrackPopupMenuEx` lifetime. The latter includes the time the menu remains open; it is not the same as the initial display latency. After `TrackPopupMenuEx` returns, the host posts `WM_NULL` to its foreground owner window as part of the standard foreground-popup cleanup, helping Windows complete outside-click dismissal and restore normal activation handling.

Common checks:

- **Helper missing:** build it with the command below and verify that the staged executable exists.
- **Menu does not appear:** inspect the helper startup, Shell binding, `QueryContextMenu` and interactive-watchdog messages.
- **One command is missing:** check whether it is disabled by the file/folder filter and whether its parent submenu is selected.
- **Wrong/unknown application label:** Shell extensions may not expose enough registry or verb metadata for reliable attribution; unknown is preferable to a false attribution.
- **Custom colour not visible:** confirm that the entry is eligible for LumaScope owner drawing; Shell-owned owner-draw or bitmap items are deliberately left untouched.

## Build requirements

Requirements: Windows 10/11, PowerShell 7, CMake 3.24 or newer, Visual Studio 2022 C++ build tools and a Windows SDK.

From the repository root:

```powershell
npm run build:windows-shell-context-menu
```

This runs `tools/windows-shell-context-menu/build.ps1` and stages:

```text
tools/windows-shell-context-menu/stage/lumascope_windows_shell_context_menu.exe
```

The Windows backend and production packaging scripts also build/stage the helper automatically. In packaged applications it is loaded from `resources/windows-shell-context-menu/`; in development it is loaded from the staging directory above.

See also [External programs](external-programs.md) for the helper inventory and [Build from source](build-from-source.md) for the full build workflow.
