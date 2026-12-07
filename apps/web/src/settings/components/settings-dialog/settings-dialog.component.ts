import { ButtonTooltipDirective } from '@light-matter/ui';
import { ChangeDetectionStrategy, Component, computed, DestroyRef, effect, inject, input, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { BackgroundReverseGeocodingStatus, CacheClearResult, CacheInfo, CacheSummary, ExternalProcessCall, GlobalShortcutStatus, MissingPhotoRecordsScanIssue, MissingPhotoRecordsScanResult, supportedFileFormats, formatOsDateTime } from 'internal-api';
import { CacheManager } from '../../../ipc/cache-manager';
import { ExifService } from '../../../ipc/exif';
import { ThemeService } from '../../../system/services/theme/theme.service';
import { ProcessManager } from '../../../ipc/process-manager';
import { ByteSizePipe } from '../../../ui/pipes/byte-size/byte-size.pipe';
import { formatDecimalNumber, formatNumber } from '../../../ui/utils/format-number';
import { GalleryLocations } from '../../../gallery/services/gallery-locations/gallery-locations';
import { GalleryState } from '../../../gallery/services/gallery-state/gallery-state';

@Component({
  selector: 'app-settings-panel',
  imports: [
    ByteSizePipe,
    ButtonTooltipDirective
  ],
  templateUrl: './settings-dialog.component.html',
  styleUrl: './settings-dialog.component.scss',
  host: { '[class.busy]': 'isClearing()' },
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class SettingsPanelComponent {
  readonly mode = input<'all' | 'general' | 'cache' | 'help'>('all');
  private readonly galleryState = inject(GalleryState);
  protected readonly browseDataSource = toSignal(this.galleryState.dataSource(), { initialValue: 'filesystem' as 'filesystem' | 'database' });
  protected readonly browseIncludeUnsupportedFiles = toSignal(this.galleryState.includeUnsupportedFiles(), { initialValue: false });
  protected readonly browseIncludeFilesRecursive = toSignal(this.galleryState.includeFilesRecursive(), { initialValue: false });
  protected readonly browseIncludeFolders = toSignal(this.galleryState.includeFolders(), { initialValue: false });
  protected readonly setBrowseDataSource = (value: string): void => {
    if (value === 'filesystem' || value === 'database') this.galleryState.setDataSource(value);
  };
  protected readonly setBrowseIncludeUnsupportedFiles = (value: boolean): void => this.galleryState.setIncludeUnsupportedFiles(value);
  protected readonly setBrowseIncludeFilesRecursive = (value: boolean): void => this.galleryState.setIncludeFilesRecursive(value);
  protected readonly setBrowseIncludeFolders = (value: boolean): void => this.galleryState.setIncludeFolders(value);
  readonly formatDateTime = (value: number | Date | string | null | undefined): string => formatOsDateTime(value);
  protected readonly formatScanNumber = (value: number): string => formatNumber(value);
  protected readonly formatScanDecimal = (value: number): string => formatDecimalNumber(value);
  protected readonly scanIssueFileName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
  protected readonly scanIssueTimestampCandidates = (issue: MissingPhotoRecordsScanIssue): string =>
    issue.timestampCandidates.map(candidate =>
      `${candidate.tag}: ${candidate.timestamp === null ? `invalid (${candidate.raw})` : formatOsDateTime(candidate.timestamp * 1000)}`
    ).join(' · ');
  protected readonly scanIssueTimestampCandidatesTitle = (issue: MissingPhotoRecordsScanIssue): string =>
    issue.timestampCandidates.map(candidate => `${candidate.tag}: ${candidate.raw}`).join('\\n');
  protected readonly scanFieldUpdateSummary = (counts: Record<string, number>): string =>
    Object.entries(counts).map(([field, count]) => `${field} (${formatNumber(count)})`).join(' · ');
  readonly cacheBuildActive = input(false);
  readonly currentFolderPath = input('');
  readonly cacheFolderPath = signal('');
  protected readonly recursiveBuild = signal(false);
  protected readonly databaseScanActive = signal(false);
  protected readonly databaseScanCancelRequested = signal(false);
  protected readonly cacheOutputMode = signal<'build' | 'check' | 'locations'>('build');
  protected readonly locationLookupActive = signal(false);
  protected readonly locationLookupCancelRequested = signal(false);
  protected readonly locationLookupOutput = signal('No location lookup has run yet.');
  protected readonly reverseGeocodingStatus = signal<BackgroundReverseGeocodingStatus>({
    total: 0, resolved: 0, pending: 0, inProgress: 0, errors: 0, status: 'idle', paused: false, currentFilePath: null, currentDisplayName: null
  });
  protected readonly reverseGeocodingStatusError = signal<string | null>(null);
  protected readonly reverseGeocodingControlBusy = signal(false);
  protected readonly reverseGeocodingCompleted = computed(() =>
    this.reverseGeocodingStatus().resolved + this.reverseGeocodingStatus().errors
  );
  protected readonly runCacheBuild = (): Promise<void> => this.runDatabaseConsistencyScan(false);

  protected readonly resolveMissingLocations = async (): Promise<void> => {
    const directory = this.cacheFolderPath().trim();
    if (!directory || this.locationLookupActive() || this.databaseScanActive() || this.cacheBuildActive() || this.cacheCheckState() === 'checking' || this.isClearing()) return;

    const recursive = this.recursiveBuild();
    this.cacheOutputMode.set('locations');
    this.locationLookupActive.set(true);
    this.locationLookupCancelRequested.set(false);
    this.locationLookupOutput.set([
      'Reverse geocoding started',
      `Scope: ${recursive ? 'Current folder and all subfolders' : 'Current folder only'} · ${directory}`,
      'Processing photos with GPS coordinates and no location name…',
      'Requests are sent sequentially using the existing reverse-geocoding provider.'
    ].join('\n'));

    try {
      const result = await this.cacheManager.resolveMissingLocationNames(directory, recursive);
      this.locationLookupOutput.set([
        result.cancelled ? 'Reverse geocoding cancelled' : 'Reverse geocoding completed',
        `Scope: ${recursive ? 'Current folder and all subfolders' : 'Current folder only'} · ${directory}`,
        `Photos processed: ${result.total}`,
        `Location names resolved: ${result.resolved}`,
        `Unresolved / provider returned no result: ${result.unresolved}`
      ].join('\n'));
      await this.updateCacheSummary(undefined, true);
    } catch (error) {
      this.locationLookupOutput.set(`Reverse geocoding failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.locationLookupActive.set(false);
      this.locationLookupCancelRequested.set(false);
    }
  };

  protected readonly toggleBackgroundReverseGeocodingPause = async (): Promise<void> => {
    if (this.reverseGeocodingControlBusy()) return;
    this.reverseGeocodingControlBusy.set(true);
    try {
      if (this.reverseGeocodingStatus().paused) await this.cacheManager.resumeBackgroundReverseGeocoding();
      else await this.cacheManager.pauseBackgroundReverseGeocoding();
      await this.refreshReverseGeocodingStatus();
    } catch (error) {
      this.reverseGeocodingStatusError.set(error instanceof Error ? error.message : String(error));
    } finally {
      this.reverseGeocodingControlBusy.set(false);
    }
  };

  protected readonly abortBackgroundReverseGeocoding = async (): Promise<void> => {
    if (this.reverseGeocodingControlBusy()) return;
    this.reverseGeocodingControlBusy.set(true);
    try {
      if (this.locationLookupActive()) this.locationLookupCancelRequested.set(true);
      await this.cacheManager.abortBackgroundReverseGeocoding();
      this.locationLookupOutput.update(output => `${output}\nBackground reverse geocoding aborted.`);
      await this.refreshReverseGeocodingStatus();
    } catch (error) {
      this.reverseGeocodingStatusError.set(error instanceof Error ? error.message : String(error));
    } finally {
      this.reverseGeocodingControlBusy.set(false);
    }
  };

  protected readonly cancelLocationLookup = (): void => {
    if (!this.locationLookupActive() || this.locationLookupCancelRequested()) return;
    this.locationLookupCancelRequested.set(true);
    this.locationLookupOutput.update(output => `${output}\nCancellation requested. The current request will finish before processing stops.`);
    this.cacheManager.cancelResolveMissingLocationNames().catch(error => {
      this.reverseGeocodingStatusError.set(error instanceof Error ? error.message : String(error));
    });
  };
  /* DI */
  readonly cacheManager = inject(CacheManager);
  private readonly exifService = inject(ExifService);
  protected readonly databaseScanState = this.exifService.databaseScanState;

  protected readonly themeService = inject(ThemeService);

  private readonly processManager = inject(ProcessManager);

  private readonly galleryLocations = inject(GalleryLocations);

  /* State */
  protected readonly cacheInfo = signal<CacheInfo>({ entries: 0, bytes: 0, fullSize: { entries: 0, bytes: 0 }, thumbnails: { entries: 0, bytes: 0 } });
  protected readonly cacheSummaryColumns = signal<Array<{
    key: string;
    summary: CacheSummary;
    gpx: { files: number; segments: number; points: number; timestampedPoints: number };
  }>>([]);
  protected readonly cacheSummaryDatabaseFiles = computed(() => {
    const files = new Map<string, { key: string; path: string; bytes: number }>();
    for (const column of this.cacheSummaryColumns()) {
      for (const database of column.summary.databases) files.set(database.key, database);
    }
    return [...files.values()].sort((left, right) => left.key.localeCompare(right.key));
  });
  protected readonly openCacheFolder = async (drive: string): Promise<void> => {
    const error = await this.processManager.openPath(`${drive}\\.cache`);
    if (error) this.cacheSummaryError.set(error);
  };

  protected readonly openAppConfigFolder = async (): Promise<void> => {
    const error = await this.processManager.openConfigFolder();
    if (error) this.cacheSummaryError.set(error);
  };

  protected readonly cacheSummaryLoading = signal(false);
  protected readonly cacheSummaryLoadingDrives = signal<string[]>([]);
  protected readonly physicalCacheVerificationLoading = signal(false);
  protected readonly cacheSummaryError = signal<string | null>(null);
  protected readonly favoriteCacheDatabaseKeys = signal<string[]>([]);
  private cacheSummaryRequestId = 0;
  private cacheSummaryLoadedKey = '';
  private cacheSummaryRequestedKey = '';

  private cacheInfoRequestId = 0;
  protected readonly cacheCheckState = signal<'idle' | 'checking' | 'complete' | 'missing' | 'error'>('idle');
  protected readonly cacheCheckResult = signal<MissingPhotoRecordsScanResult | null>(null);
  protected readonly cacheCheckError = signal<string | null>(null);
  protected readonly cacheCheckLog = signal<string[]>([]);
  protected readonly cacheCheckOutput = computed(() => {
    const lines = [...this.cacheCheckLog()];
    const result = this.cacheCheckResult();
    if (result) {
      const missingMetadataCount = Object.values(result.metadataMissing).reduce((sum, count) => sum + count, 0);
      lines.push(
        result.cancelled
          ? 'Database synchronization cancelled'
          : result.dryRun ? 'Database consistency check completed (dry run)' : 'Database synchronization completed',
        `Scope: ${result.recursive ? 'Current folder and all subfolders' : 'Current folder only'}`,
        `Roots: ${result.roots.join(', ')}`,
        `Files scanned: ${this.formatScanNumber(result.scannedFiles)}`,
        `Already in database: ${this.formatScanNumber(result.alreadyInDatabase)}`,
        `File records missing from database: ${this.formatScanNumber(result.missingRecords)}`,
        `File records created: ${this.formatScanNumber(result.createdRecords)}`,
        `File records updated: ${this.formatScanNumber(result.updatedRecords)}`,
        `File records removed: ${this.formatScanNumber(result.removedRecords)}`,
        `Metadata records checked: ${this.formatScanNumber(result.metadataRecordsChecked)}`,
        `Metadata records written: ${this.formatScanNumber(result.metadataRecordsUpdated)}`,
        `Missing metadata field occurrences: ${this.formatScanNumber(missingMetadataCount)}`,
        `Missing image dimensions: ${this.formatScanNumber(result.metadataMissing.dimensions)} · dimensions found: ${this.formatScanNumber(result.dimensionsFound)}`,
        `Missing EXIF: GPS coordinates ${this.formatScanNumber(result.metadataMissing.exifGpsCoordinates)} · altitude ${this.formatScanNumber(result.metadataMissing.exifGpsAltitude)} · GPS date/time ${this.formatScanNumber(result.metadataMissing.exifGpsDateTime)} · direction ${this.formatScanNumber(result.metadataMissing.exifGpsDirection)}`,
        `Missing XMP: GPS coordinates ${this.formatScanNumber(result.metadataMissing.xmpGpsCoordinates)} · altitude ${this.formatScanNumber(result.metadataMissing.xmpGpsAltitude)} · GPS date/time ${this.formatScanNumber(result.metadataMissing.xmpGpsDateTime)} · direction ${this.formatScanNumber(result.metadataMissing.xmpGpsDirection)}`,
        `Missing capture date/time (EXIF/XMP/filename): ${this.formatScanNumber(result.metadataMissing.captureDateTime)}`,
        `GPS found: ${this.formatScanNumber(result.gpsFound)} · without GPS: ${this.formatScanNumber(result.withoutGps)}`,
        `Files changed during scan: ${this.formatScanNumber(result.fileChangedSkipped)}`,
        `Errors: ${this.formatScanNumber(result.errors)}`,
        `Databases: ${result.databaseKeys.join(', ')}`,
        'Place names and addresses are handled separately by Resolve locations.'
      );
    }
    const error = this.cacheCheckError();
    if (error) lines.push(`Database scan failed: ${error}`);
    return lines.join('\n');
  });
  private cacheCheckRequestId = 0;

  protected readonly isClearing = signal(false);
  protected readonly gpxDatabaseClearBusy = signal(false);
  protected readonly gpxDatabaseClearSummary = signal('');

  protected readonly deleteCacheGlobal = signal(false);

  protected readonly recursiveDelete = signal(false);

  protected readonly externalProcessCalls = signal<ExternalProcessCall[]>([]);

  protected readonly profilingError = signal<string | null>(null);

  protected readonly profilingSortColumn = signal<keyof Pick<ExternalProcessCall, 'timestamp' | 'programName' | 'commandLine' | 'durationMs'>>('timestamp');

  protected readonly profilingSortDirection = signal<'asc' | 'desc'>('desc');

  protected readonly externalPrograms = computed(() => {
    const programs = new Map<string, { programName: string; functions: Set<string> }>();
    for (const call of this.externalProcessCalls()) {
      const key = call.programName.toLowerCase();
      const entry = programs.get(key) ?? { programName: call.programName, functions: new Set<string>() };
      entry.functions.add(this.externalProgramFunction(call));
      programs.set(key, entry);
    }
    // These renderer processes are launched as persistent workers rather than
    // through the short-lived external-process wrapper, so seed them explicitly.
    const knownPrograms: Array<[string, string]> = [
      [
        'osmand_atlas_render_helper.exe',
        'C++ OsmAnd Atlas vector-map renderer (OsmAnd Core / Qt). Loads the selected .obf map files, the external OsmAnd resources and the selected rendering-style XML; renders variable-size XYZ tiles (256px and 1024px modes) as RGBA pixels, applies the display-density scale and caches rendered tiles on disk.'
      ],
      [
        'osmand_render_helper.exe',
        'C++ OsmAnd native map renderer used for Hillshade database tiles. Reads elevation data directly from the selected SQLite hillshade database and returns rendered raster tiles; it runs independently of the Atlas OBF renderer.'
      ],
      [
        'java.exe',
        'Java Mapsforge renderer (Mapsforge 0.25.0). Runs the bundled mapsforge-renderer.jar as a persistent worker, reads selected .map files and renders 256×256 vector-map tiles using either the selected external XML render theme or Mapsforge’s built-in default theme; Windows display density is applied to text and symbols.'
      ],
      [
        'jxr-wic-encoder.exe',
        'Encode an FP16 HDR capture as JPEG XR using the native Windows Imaging Component encoder.'
      ]
    ];
    for (const [programName, description] of knownPrograms) {
      const key = programName.toLowerCase();
      const entry = programs.get(key) ?? { programName, functions: new Set<string>() };
      entry.functions.add(description);
      programs.set(key, entry);
    }
    return [...programs.values()]
      .map(program => ({ programName: program.programName, function: [...program.functions].sort().join('; ') }))
      .sort((left, right) =>
        left.programName.localeCompare(right.programName, undefined, { sensitivity: 'base' })
      );
  });

  protected readonly windowsApiCalls = [
    { dll: 'user32.dll', api: 'EnumWindows', purpose: 'Enumerates top-level windows in Z-order; supplies the window handles used to build the capture-source list.' },
    { dll: 'user32.dll', api: 'IsWindow', purpose: 'Checks whether a previously selected HWND still identifies an existing window.' },
    { dll: 'user32.dll', api: 'IsWindowVisible', purpose: 'Filters out hidden top-level windows when discovering capture sources.' },
    { dll: 'user32.dll', api: 'IsIconic', purpose: 'Detects minimized windows so they are not offered as usable capture sources.' },
    { dll: 'user32.dll', api: 'GetWindowTextW', purpose: 'Reads the Unicode title of a window for the capture-source list and diagnostics.' },
    { dll: 'user32.dll', api: 'GetClassNameW', purpose: 'Reads the window class to exclude desktop, shell and other non-application windows.' },
    { dll: 'user32.dll', api: 'GetWindowThreadProcessId', purpose: 'Maps a window handle to its owning process ID.' },
    { dll: 'user32.dll', api: 'GetWindowRect', purpose: 'Reads window bounds; also serves as a fallback when DWM extended frame bounds are unavailable.' },
    { dll: 'user32.dll', api: 'GetWindow', purpose: 'Reads the owner window (GW_OWNER) to distinguish owned windows from top-level application windows.' },
    { dll: 'user32.dll', api: 'GetWindowLongPtrW', purpose: 'Reads extended window styles (GWL_EXSTYLE), including WS_EX_TOOLWINDOW filtering.' },
    { dll: 'user32.dll', api: 'MonitorFromWindow', purpose: 'Finds the monitor nearest to a selected window.' },
    { dll: 'user32.dll', api: 'MonitorFromRect', purpose: 'Finds the monitor nearest to an enumerated window rectangle.' },
    { dll: 'user32.dll', api: 'GetMonitorInfoW', purpose: 'Reads monitor and work-area bounds plus the Windows display-device name.' },
    { dll: 'user32.dll', api: 'SetProcessDpiAwarenessContext', purpose: 'Requests per-monitor-v2 DPI awareness before reading physical window and monitor coordinates.' },
    { dll: 'user32.dll', api: 'GetDisplayConfigBufferSizes', purpose: 'Queries the buffer sizes needed to enumerate the active Windows display paths and modes.' },
    { dll: 'user32.dll', api: 'QueryDisplayConfig', purpose: 'Reads the active display topology so monitor identifiers can be matched to their display configuration.' },
    { dll: 'user32.dll', api: 'DisplayConfigGetDeviceInfo (source name)', purpose: 'Retrieves the GDI display-device name for a display path.' },
    { dll: 'user32.dll', api: 'DisplayConfigGetDeviceInfo (advanced color)', purpose: 'Reads advanced-colour / HDR capability and active colour information for each display; includes the current and legacy packet versions.' },
    { dll: 'dwmapi.dll', api: 'DwmGetWindowAttribute', purpose: 'Reads DWMWA_EXTENDED_FRAME_BOUNDS for the visible window frame; GetWindowRect is used as fallback.' },
    { dll: 'kernel32.dll', api: 'OpenProcess', purpose: 'Opens the owning process with query-limited-information access when a window is large enough to be a useful capture source.' },
    { dll: 'kernel32.dll', api: 'QueryFullProcessImageNameW', purpose: 'Retrieves the executable path of the process that owns an enumerated window.' },
    { dll: 'kernel32.dll', api: 'CloseHandle', purpose: 'Releases process handles used during window enumeration and the duplicated stdout handle when the native Atlas helper shuts down.' },
    { dll: 'kernel32.dll', api: 'GetStdHandle', purpose: 'In the native C++ OsmAnd Atlas helper, obtains the original stdout and stderr handles for its binary frame protocol.' },
    { dll: 'kernel32.dll', api: 'GetCurrentProcess', purpose: 'Supplies the current-process pseudo-handle when duplicating the Atlas helper protocol output handle.' },
    { dll: 'kernel32.dll', api: 'DuplicateHandle', purpose: 'Keeps a dedicated copy of the Atlas helper’s original stdout handle for binary tile-frame output.' },
    { dll: 'kernel32.dll', api: 'SetStdHandle', purpose: 'Redirects the Atlas helper’s standard output to stderr so diagnostic text cannot corrupt the binary frame protocol.' },
    { dll: 'kernel32.dll', api: 'WriteFile', purpose: 'Writes the Atlas helper’s binary frame header and RGBA pixel payload to the preserved stdout handle.' },
    { dll: 'ole32.dll', api: 'CoInitializeEx / CoUninitialize', purpose: 'Initializes and releases the COM multithreaded apartment used by the native JPEG XR encoder.' },
    { dll: 'ole32.dll', api: 'CoCreateInstance', purpose: 'Creates the Windows Imaging Component (WIC) imaging factory used by the JPEG XR encoder.' },
    { dll: 'oleaut32.dll', api: 'VariantInit / VariantClear', purpose: 'Initializes and releases the VARIANT value used to pass JPEG XR encoder quality settings through WIC.' },
    { dll: 'Windows Imaging Component (COM)', api: 'IWICImagingFactory / IWICStream / IWICBitmapEncoder / IWICBitmapFrameEncode', purpose: 'Creates the output stream and JPEG XR encoder, configures image dimensions, pixel format and quality, writes FP16 pixel rows, and commits the encoded image.' }
  ] as const;

  private readonly externalProgramFunction = (call: ExternalProcessCall): string => {
    const program = call.programName.toLowerCase();
    const command = call.commandLine.toLowerCase();

    if (program === 'powershell.exe' || program === 'powershell') {
      return 'PowerShell process launched by a Windows integration or development tool';
    }

    if (program === 'java.exe' || program === 'java') {
      if (command.includes('mapsforge-renderer.jar')) {
        return 'Java Mapsforge renderer (Mapsforge 0.25.0): loads .map vector data and an external XML render theme (or the built-in default), then renders 256×256 map tiles with display-density-aware labels and symbols';
      }
      return 'Run a Java application or worker process';
    }

    if (program === 'osmand_atlas_render_helper.exe') {
      return 'C++ OsmAnd Atlas vector-map renderer (OsmAnd Core / Qt): reads .obf maps, OsmAnd resources and rendering-style XML; produces variable-size RGBA XYZ tiles (256px and 1024px modes) with display-density scaling and disk caching';
    }

    if (program === 'osmand_render_helper.exe') {
      return 'C++ OsmAnd Hillshade renderer: reads elevation data from SQLite hillshade databases and renders raster tiles independently of the Atlas OBF renderer';
    }

    if (program === 'jxr-wic-encoder.exe') {
      return 'Encode an FP16 HDR capture as JPEG XR using the native Windows Imaging Component encoder';
    }

    return 'Run an external helper process requested by the application';
  };

  protected readonly sortedExternalProcessCalls = computed(() => {
    const column = this.profilingSortColumn();
    const direction = this.profilingSortDirection();
    // Keep the diagnostic UI bounded even in long-running sessions with many
    // external process events. The latest 200 calls are enough for inspection.
    return this.externalProcessCalls().slice(-200).sort((left, right) => {
      const a = left[column];
      const b = right[column];
      const comparison = typeof a === 'number' && typeof b === 'number'
        ? a - b
        : String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
      return direction === 'asc' ? comparison : -comparison;
    });
  });

  protected readonly sortProfiling = (column: keyof Pick<ExternalProcessCall, 'timestamp' | 'programName' | 'commandLine' | 'durationMs'>): void => {
    if (this.profilingSortColumn() === column) {
      this.profilingSortDirection.set(this.profilingSortDirection() === 'asc' ? 'desc' : 'asc');
    } else {
      this.profilingSortColumn.set(column);
      this.profilingSortDirection.set(column === 'timestamp' || column === 'durationMs' ? 'desc' : 'asc');
    }
  };

  protected readonly profilingSortIndicator = (column: string): string =>
    this.profilingSortColumn() === column ? (this.profilingSortDirection() === 'asc' ? '▲' : '▼') : '↕';

  protected readonly debugSectionOpen = signal(false);

  protected readonly appEnvironmentVariables = signal<Array<{ name: string; value: string }>>([]);
  protected readonly appEnvironmentVariablesLoading = signal(true);
  protected readonly appEnvironmentVariablesError = signal<string | null>(null);

  protected readonly devToolsOpen = signal(false);

  protected readonly debugImageSwitching = signal(this.readDebugImageSwitching());

  private readDebugImageSwitching(): boolean {
    try {
      return globalThis.localStorage.getItem('debugImageSwitching') === 'true';
    } catch {
      return false;
    }
  }

  protected readonly setDebugImageSwitching = (enabled: boolean) => {
    this.debugImageSwitching.set(enabled);
    try {
      globalThis.localStorage.setItem('debugImageSwitching', String(enabled));
    } catch {
      // The option remains active for this dialog session if storage is unavailable.
    }
  };

  protected readonly devToolsLoading = signal(true);

  protected readonly devToolsError = signal<string | null>(null);

  protected readonly lastClearResult = signal<CacheClearResult | null>(null);

  protected readonly clearError = signal<string | null>(null);

  protected readonly deleteCacheSummary = signal('No cache deletion operation has run yet.');

  private activeDeleteOperationId: string | null = null;

  protected readonly deleteCancelRequested = signal(false);

  protected readonly cancelDeleteCache = (): void => {
    const operationId = this.activeDeleteOperationId;
    if (!operationId || this.deleteCancelRequested()) return;
    this.deleteCancelRequested.set(true);
    this.deleteCacheSummary.update(summary => `${summary}\nCancellation requested…`);
    this.cacheManager.cancelClear(operationId).catch(error => {
      this.clearError.set(error instanceof Error ? error.message : String(error));
    });
  };


  protected readonly supportedFormats = supportedFileFormats;
  protected readonly supportedMapFormats = [
    { name: 'Online map (XYZ tiles)', extensions: 'URL / XYZ tile endpoint', online: true, renderer: 'MapLibre', details: 'Online raster or vector tiles loaded from a tile-server URL; requires an internet connection.' },
    { name: 'MBTiles', extensions: '.mbtiles', online: false, renderer: 'LumaScope / MapLibre', details: 'Offline raster or vector tile database.' },
    { name: 'OsmAnd', extensions: '.obf', online: false, renderer: 'OsmAnd native renderer', details: 'Offline vector map data; labels depend on the selected OsmAnd renderer.' },
    { name: 'MapsForge', extensions: '.map', online: false, renderer: 'Mapsforge 0.25.0', details: 'Offline vector map data; visible detail depends on the selected XML render theme.' },
    { name: 'Hillshade database', extensions: '.sqlite', online: false, renderer: 'Hillshade', details: 'SQLite elevation database used to generate shaded-relief overlays; not a standalone base map.' }
  ] as const;

  protected readonly keyShortcuts = [
    { keys: 'Ctrl + Win + PrtScn', action: 'Copy the topmost visible window to the clipboard', global: true, id: 'top-window' as const },
    { keys: 'Ctrl + Shift + Win + PrtScn', action: 'Select a screen rectangle and copy it to the clipboard', global: true, id: 'rectangle' as const },
    { keys: 'Space / → / Page Down', action: 'Show the next image (when the location map is not under the pointer)', global: false, id: null },
    { keys: '← / Page Up', action: 'Show the previous image (when the location map is not under the pointer)', global: false, id: null },
    { keys: 'Esc', action: 'Switch to the Browse tab in the main window; dismiss an active dialog first', global: false, id: null },
    { keys: '+ / =', action: 'Zoom in; in Browse, increase thumbnail size; over the location map, zoom the map in', global: false, id: null },
    { keys: '- / _', action: 'Zoom out; in Browse, decrease thumbnail size; over the location map, zoom the map out', global: false, id: null },
    { keys: 'V', action: 'Cycle image comparison modes', global: false, id: null },
    { keys: 'L', action: 'Open the location window', global: false, id: null },
    { keys: 'F8', action: 'Copy the current image to the clipboard', global: false, id: null },
    { keys: 'S', action: 'Open the Screen Capture window', global: false, id: null },
    { keys: 'M', action: 'Toggle the magnifier (loupe)', global: false, id: null },
    { keys: 'H', action: 'Toggle the histogram', global: false, id: null },
    { keys: 'Delete', action: 'Delete the selected Gallery file or current image', global: false, id: null },
    { keys: 'F / F11', action: 'Toggle fullscreen mode', global: false, id: null }
  ] as const;

  protected readonly helpSearchQuery = signal('');
  protected readonly helpSearchResults = computed(() => {
    const terms = this.helpSearchQuery().trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    const entries: Array<{ section: string; title: string; searchText: string; targetId: string }> = [];
    const add = (section: string, targetId: string, title: string, searchText: string): void => {
      entries.push({ section, title, searchText, targetId });
    };

    this.supportedMapFormats.forEach((format, index) =>
      add('Supported map formats', `help-map-${index}`, format.name,
        [format.name, format.extensions, format.online ? 'online' : 'offline', format.renderer, format.details].join(' · ')));
    this.supportedFormats.forEach((format, index) =>
      add('Supported image formats', `help-image-${index}`, format.name,
        [format.name, format.extensions.join(', '), format.hdr ? 'HDR' : 'SDR', format.fullSizeCache ? 'full-size cache' : 'no full-size cache',
          format.bitDepth, this.decoderFor(format.extensions), format.details].join(' · ')));
    this.keyShortcuts.forEach((shortcut, index) =>
      add('Key shortcuts', `help-shortcut-${index}`, shortcut.keys,
        [shortcut.keys, shortcut.action, shortcut.global ? 'global shortcut' : 'local shortcut'].join(' · ')));
    this.externalPrograms().forEach((program, index) =>
      add('External Programs', `help-external-${index}`, program.programName, program.function));
    this.windowsApiCalls.forEach((call, index) =>
      add('Windows API calls', `help-api-${index}`, `${call.dll} · ${call.api}`, call.purpose));

    return entries
      .filter(entry => {
        const searchable = `${entry.title} ${entry.section} ${entry.searchText}`.toLocaleLowerCase();
        return terms.every(term => searchable.includes(term));
      })
      .map(entry => ({
        ...entry,
        excerpt: entry.searchText.length > 220 ? `${entry.searchText.slice(0, 217)}…` : entry.searchText
      }));
  });

  protected readonly openHelpSearchResult = (targetId: string): void => {
    const target = document.getElementById(targetId);
    if (!target) return;
    const details = target.closest('details');
    if (details) details.open = true;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  protected readonly globalShortcutStatuses = signal<GlobalShortcutStatus[]>([]);
  protected readonly globalShortcutLoading = signal(true);
  protected readonly globalShortcutError = signal<string | null>(null);

  protected readonly globalShortcutStatusText = (id: GlobalShortcutStatus['id'] | null): string => {
    if (id === null) return '—';
    const status = this.globalShortcutStatuses().find(item => item.id === id);
    if (!status) return this.globalShortcutLoading() ? 'Checking…' : 'Unavailable';
    return status.active ? 'Active' : `Error: ${status.error ?? 'Registration failed'}`;
  };

  protected readonly globalShortcutStatusTitle = (id: GlobalShortcutStatus['id'] | null): string => {
    if (id === null) return 'This shortcut is handled inside the application.';
    const status = this.globalShortcutStatuses().find(item => item.id === id);
    return status?.error ?? (status?.active ? 'The global shortcut is registered and active.' : 'The global shortcut is not active.');
  };

  private readonly decoderFamilyFor = (extensions: readonly string[]): string => {
    const normalized = extensions.map(extension => extension.toLowerCase().replace(/^\\./, ''));
    if (normalized.includes('jxr')) return 'jpegxr';
    if (normalized.includes('avif') || normalized.includes('hdr') || normalized.includes('tif') || normalized.includes('tiff')) return 'wasm-vips/libvips';
    if (normalized.includes('heif') || normalized.includes('heic')) return 'libheif-js + wasm-vips';
    if (normalized.includes('exr')) return 'exrs';
    return 'Chromium / Electron';
  };

  protected readonly formatSummary = {
    hdr: supportedFileFormats.filter(format => format.hdr).length,
    sdr: supportedFileFormats.filter(format => !format.hdr).length,
    decoders: new Set(supportedFileFormats.map(format => this.decoderFamilyFor(format.extensions))).size
  };

  protected readonly decoderFor = (extensions: readonly string[]): string => {
    // supportedFileFormats stores extensions without a leading dot.
    const normalized = extensions.map(extension => extension.toLowerCase().replace(/^\\./, ''));

    if (normalized.some(extension => extension === 'jxr')) {
      return 'jpegxr + wasm-vips (HDR → scRGB/JPEG)';
    }
    if (normalized.some(extension => extension === 'avif')) {
      return 'wasm-vips/libvips (AVIF); custom PQ/HLG → scRGB for HDR';
    }
    if (normalized.some(extension => ['heif', 'heic'].includes(extension))) {
      return 'libheif-js + wasm-vips (custom PQ/HLG HDR path)';
    }
    if (normalized.some(extension => extension === 'exr')) {
      return 'exrs (EXR → scRGB/JPEG)';
    }
    if (normalized.some(extension => extension === 'hdr')) {
      return 'wasm-vips/libvips (Radiance HDR → scRGB/JPEG)';
    }
    if (normalized.some(extension => ['tif', 'tiff'].includes(extension))) {
      return 'wasm-vips/libvips (TIFF; custom HDR → scRGB/JPEG)';
    }

    return 'Chromium / Electron (native image decoder)';
  };

  /* Constructor */
  constructor() {
    const removeExternalProcessListener = window.desktop.Profiling.onExternalProcessCall(call => {
      this.externalProcessCalls.update(calls => [...calls, call]);
    });
    const destroyRef = inject(DestroyRef);
    destroyRef.onDestroy(removeExternalProcessListener);
    effect(() => {
      const scan = this.exifService.databaseScanState();
      this.databaseScanActive.set(scan.active);
      this.databaseScanCancelRequested.set(scan.cancelRequested);
      if (scan.result) {
        this.cacheCheckResult.set(scan.result);
        const missing = Object.values(scan.result.metadataMissing).reduce((sum, count) => sum + count, 0);
        const changed = scan.result.missingRecords + scan.result.updatedRecords + scan.result.removedRecords + missing;
        this.cacheCheckState.set(scan.result.errors > 0 ? 'error' : scan.result.dryRun && changed > 0 ? 'missing' : 'complete');
      }
      if (scan.error) {
        this.cacheCheckError.set(scan.error);
        this.cacheCheckState.set('error');
      }
    });
    const favoriteLocationsSubscription = this.galleryLocations.locations().subscribe(locations => {
      const keys = [...new Set(locations.map(path => path.slice(0, 2).toUpperCase()).filter(key => /^[A-Z]:$/.test(key)))].sort();
      this.favoriteCacheDatabaseKeys.set(keys);
    });
    destroyRef.onDestroy(() => favoriteLocationsSubscription.unsubscribe());
    effect(() => this.cacheFolderPath.set(this.currentFolderPath()));
    effect(() => {
      this.cacheFolderPath();
      void this.refreshReverseGeocodingStatus();
    });
    const removeReverseGeocodingStatusListener = this.cacheManager.onBackgroundReverseGeocodingStatusChanged(() => {
      void this.refreshReverseGeocodingStatus();
    });
    destroyRef.onDestroy(removeReverseGeocodingStatusListener);
    const removeShortcutStatusListener = window.desktop.Capture.onGlobalShortcutStatusChanged(statuses => {
      this.globalShortcutStatuses.set(statuses);
      this.globalShortcutLoading.set(false);
      this.globalShortcutError.set(null);
    });
    destroyRef.onDestroy(removeShortcutStatusListener);
    this.loadGlobalShortcutStatus().then();
    this.loadExternalProcessCalls().then();
    effect(() => {
      const global = this.deleteCacheGlobal();
      const recursive = this.recursiveDelete();
      const directory = this.cacheFolderPath().trim();
      void this.updateCacheInfo(global ? undefined : directory || null, !global && recursive);
    });
    // Do not reset scan state when the user switches folders or tabs.
    // The scan runs independently in the Electron main process and must remain
    // visible/cancellable when the Cache panel is shown again.
    let previousSummaryBuildState: boolean | null = null;
    effect(() => {
      const buildActive = this.cacheBuildActive();
      const clearing = this.isClearing();
      if (clearing) return;
      // If the panel is created while a build is already running, treat that
      // state as the active interval and wait for its completion.
      if (buildActive) {
        previousSummaryBuildState = true;
        return;
      }
      const buildFinished = previousSummaryBuildState === true;
      const firstSummaryPass = previousSummaryBuildState === null;
      previousSummaryBuildState = false;
      // Never scan drives during a build. Refresh once after it has completed.
      if (firstSummaryPass || buildFinished) void this.updateCacheSummary(undefined, true);
    });
    this.loadDevToolsSetting().then();
    this.loadAppEnvironmentVariables().then();
  }

  private reverseGeocodingStatusRequestId = 0;

  private readonly refreshReverseGeocodingStatus = async (): Promise<void> => {
    const requestId = ++this.reverseGeocodingStatusRequestId;
    const directory = this.cacheFolderPath().trim();
    if (!directory) {
      this.reverseGeocodingStatus.set({
        total: 0, resolved: 0, pending: 0, inProgress: 0, errors: 0,
        status: 'idle', paused: false, currentFilePath: null, currentDisplayName: null
      });
      this.reverseGeocodingStatusError.set(null);
      return;
    }
    try {
      // Always query the database belonging to the currently selected folder.
      // Ignore stale responses if the folder changes while a request is pending.
      const status = await this.cacheManager.getBackgroundReverseGeocodingStatus(directory);
      if (requestId !== this.reverseGeocodingStatusRequestId || directory !== this.cacheFolderPath().trim()) return;
      this.reverseGeocodingStatus.set(status);
      this.reverseGeocodingStatusError.set(null);
    } catch (error) {
      if (requestId !== this.reverseGeocodingStatusRequestId) return;
      this.reverseGeocodingStatusError.set(error instanceof Error ? error.message : String(error));
    }
  };

  private readonly loadGlobalShortcutStatus = async (): Promise<void> => {
    try {
      this.globalShortcutStatuses.set(await window.desktop.Capture.getGlobalShortcutStatus());
      this.globalShortcutError.set(null);
    } catch (error) {
      this.globalShortcutError.set(error instanceof Error ? error.message : String(error));
    } finally {
      this.globalShortcutLoading.set(false);
    }
  };

  protected readonly onDebugSectionToggle = (open: boolean): void => {
    this.debugSectionOpen.set(open);
    // Reconcile the live IPC stream with the main-process snapshot whenever
    // Debug is opened. Events can be delayed while Electron's main loop is busy.
    if (open) void this.loadExternalProcessCalls();
  };

  private readonly loadExternalProcessCalls = async (): Promise<void> => {
    try {
      const snapshot = await window.desktop.Profiling.getExternalProcessCalls();
      this.externalProcessCalls.update(current => {
        const calls = new Map<number, ExternalProcessCall>();
        current.forEach(call => calls.set(call.id, call));
        snapshot.forEach(call => calls.set(call.id, call));
        return [...calls.values()];
      });
      this.profilingError.set(null);
    } catch (error) {
      this.profilingError.set(error instanceof Error ? error.message : String(error));
    }
  };

  private readonly loadAppEnvironmentVariables = async (): Promise<void> => {
    try {
      this.appEnvironmentVariables.set(await this.processManager.getAppEnvironmentVariables());
      this.appEnvironmentVariablesError.set(null);
    } catch (error) {
      this.appEnvironmentVariablesError.set(error instanceof Error ? error.message : String(error));
    } finally {
      this.appEnvironmentVariablesLoading.set(false);
    }
  };

  private readonly loadDevToolsSetting = async () => {
    try {
      this.devToolsOpen.set(await this.processManager.getDevToolsOpen());
    } catch (error) {
      this.devToolsError.set(error instanceof Error ? error.message : String(error));
    } finally {
      this.devToolsLoading.set(false);
    }
  };

  protected readonly setDevToolsOpen = async (open: boolean) => {
    if (this.devToolsLoading()) {
      return;
    }

    const previousValue = this.devToolsOpen();
    this.devToolsOpen.set(open);
    this.devToolsError.set(null);

    try {
      await this.processManager.setDevToolsOpen(open);
    } catch (error) {
      this.devToolsOpen.set(previousValue);
      this.devToolsError.set(error instanceof Error ? error.message : String(error));
    }
  };

  /* State modifiers */
  private readonly updateCacheInfo = async (directory?: string | null, recursive = false): Promise<void> => {
    const requestId = ++this.cacheInfoRequestId;
    if (directory === null) {
      this.cacheInfo.set({
        entries: 0,
        bytes: 0,
        fullSize: { entries: 0, bytes: 0 },
        thumbnails: { entries: 0, bytes: 0 }
      });
      return;
    }
    try {
      const info = await this.cacheManager.cacheInfo(directory, recursive);
      if (requestId === this.cacheInfoRequestId) this.cacheInfo.set(info);
    } catch (error) {
      if (requestId === this.cacheInfoRequestId) {
        this.clearError.set(error instanceof Error ? error.message : String(error));
      }
    }
  };

  protected readonly refreshCacheSummary = async (): Promise<void> => {
    if (this.cacheBuildActive() || this.databaseScanActive() || this.cacheSummaryLoading() || this.physicalCacheVerificationLoading()) return;
    await this.updateCacheSummary(undefined, true);
  };

  protected readonly verifyPhysicalCacheFiles = async (): Promise<void> => {
    if (this.physicalCacheVerificationLoading() || this.cacheBuildActive() || this.databaseScanActive() || this.cacheSummaryLoading()) return;
    const keys = this.cacheSummaryColumns().map(column => column.key);
    if (!keys.length) return;
    this.physicalCacheVerificationLoading.set(true);
    this.cacheSummaryError.set(null);
    try {
      const byKey = new Map<string | null, CacheSummary>();
      for (const key of keys) {
        if (this.cacheBuildActive() || this.databaseScanActive()) throw new Error('Cache verification stopped because another cache operation started.');
        const summary = await this.cacheManager.verifyCacheSummary(key);
        byKey.set(summary.selectedDatabaseKey, summary);
      }
      this.cacheSummaryColumns.update(columns => columns.map(column => ({ ...column, summary: byKey.get(column.key) ?? column.summary })));
    } catch (error) {
      this.cacheSummaryError.set(error instanceof Error ? error.message : String(error));
    } finally {
      this.physicalCacheVerificationLoading.set(false);
    }
  };

  private readonly updateCacheSummary = async (requestedKeys?: string[], force = false): Promise<void> => {
    const folder = this.cacheFolderPath().trim();
    const folderDrive = /^[a-z]:/i.test(folder) ? folder.slice(0, 2).toUpperCase() : null;
    const keys = [...new Set([...(requestedKeys ?? this.favoriteCacheDatabaseKeys()), folderDrive]
      .filter((key): key is string => !!key && /^[A-Z]:$/.test(key)))].sort();
    const signature = keys.join('|');
    if (!force && signature === this.cacheSummaryLoadedKey && this.cacheSummaryColumns().length === keys.length) return;
    if (this.cacheSummaryLoading() && signature === this.cacheSummaryRequestedKey) return;

    const requestId = ++this.cacheSummaryRequestId;
    this.cacheSummaryRequestedKey = signature;
    this.cacheSummaryLoading.set(keys.length > 0);
    this.cacheSummaryLoadingDrives.set(keys);
    this.cacheSummaryError.set(null);
    if (!keys.length) {
      this.cacheSummaryColumns.set([]);
      this.cacheSummaryLoading.set(false);
      this.cacheSummaryLoadedKey = '';
      this.cacheSummaryRequestedKey = '';
      return;
    }

    try {
      // Load every drive once and keep the results side by side. Changing the
      // visible comparison no longer starts another expensive filesystem scan.
      const columns = await Promise.all(keys.map(async key => {
        const [summary, gpx] = await Promise.all([
          this.cacheManager.getCacheSummary(key),
          this.cacheManager.getGpxDatabaseStats(key)
        ]);
        return { key, summary, gpx };
      }));
      if (requestId === this.cacheSummaryRequestId) {
        this.cacheSummaryColumns.set(columns);
        this.cacheSummaryLoadedKey = signature;
        this.cacheSummaryError.set(null);
      }
    } catch (error) {
      if (requestId === this.cacheSummaryRequestId) {
        this.cacheSummaryError.set(error instanceof Error ? error.message : String(error));
        this.cacheSummaryLoadedKey = '';
        this.cacheSummaryRequestedKey = '';
      }
    } finally {
      if (requestId === this.cacheSummaryRequestId) {
        this.cacheSummaryLoading.set(false);
        this.cacheSummaryLoadingDrives.set([]);
      }
    }
  };

  /* Event handlers */
  protected readonly checkCache = (): Promise<void> => this.runDatabaseConsistencyScan(true);

  protected readonly cancelDatabaseConsistencyScan = (): void => {
    if (!this.databaseScanActive() || this.databaseScanCancelRequested()) return;
    this.databaseScanCancelRequested.set(true);
    this.cacheCheckLog.update(lines => [...lines, 'Cancellation requested. The current file operation will finish before the scan stops.']);
    this.exifService.cancelScanMissingPhotoRecords();
  };

  private readonly runDatabaseConsistencyScan = async (dryRun: boolean): Promise<void> => {
    const directory = this.cacheFolderPath().trim();
    const recursive = this.recursiveBuild();
    if (!directory || this.databaseScanActive() || this.cacheBuildActive() || this.locationLookupActive()
      || this.physicalCacheVerificationLoading() || this.isClearing()) return;

    const requestId = ++this.cacheCheckRequestId;
    this.cacheOutputMode.set(dryRun ? 'check' : 'build');
    this.databaseScanActive.set(true);
    this.databaseScanCancelRequested.set(false);
    this.cacheCheckState.set('checking');
    this.cacheCheckResult.set(null);
    this.cacheCheckError.set(null);
    this.cacheCheckLog.set([
      dryRun ? 'Starting database consistency check (dry run)…' : 'Starting database synchronization…',
      `Scope: ${recursive ? 'Current folder and all subfolders' : 'Current folder only'} · ${directory}`,
      'Enumerating files with the native Windows directory reader when available…',
      'Checking database records and missing photo metadata…'
    ]);

    try {
      const response = await this.exifService.scanMissingPhotoRecords([directory], dryRun, recursive);
      if (requestId !== this.cacheCheckRequestId) return;
      if (!response.success) {
        throw new Error(response.errorMessage || 'The database consistency scan failed.');
      }
      if (!response.data) {
        throw new Error('The database consistency scan did not return a result.');
      }

      const result = response.data;
      this.cacheCheckResult.set(result);
      const missingMetadataCount = Object.values(result.metadataMissing).reduce((sum, count) => sum + count, 0);
      const hasChanges = result.missingRecords > 0 || result.updatedRecords > 0 || result.removedRecords > 0
        || missingMetadataCount > 0;
      this.cacheCheckState.set(result.errors > 0 ? 'error' : dryRun && hasChanges ? 'missing' : 'complete');
      this.cacheCheckLog.set(result.cancelled
        ? [dryRun ? 'Database check cancelled. No database changes were written.' : 'Database synchronization cancelled. Completed changes were retained.']
        : []);

      if (!dryRun) {
        this.cacheManager.cacheRevision.update(value => value + 1);
        await this.updateCacheSummary(undefined, true);
      } else {
        await this.updateCacheSummary();
      }
    } catch (error) {
      if (requestId !== this.cacheCheckRequestId) return;
      this.cacheCheckError.set(error instanceof Error ? error.message : String(error));
      this.cacheCheckState.set('error');
    } finally {
      this.databaseScanActive.set(false);
      this.databaseScanCancelRequested.set(false);
    }
  };

  protected readonly deleteCache = () => this.clearCache(
    'Delete all cache files',
    (directory, recursive, operationId) => this.cacheManager.clear(directory, recursive, operationId),
    'Delete all selected cache files from the chosen scope? This cannot be undone.'
  );

  protected readonly deleteFullSizeCache = () => this.clearCache(
    'Delete full-size cache conversions',
    (directory, recursive, operationId) => this.cacheManager.clearFullSize(directory, recursive, operationId),
    'Delete full-size cache conversions from the chosen scope? This cannot be undone.'
  );

  protected readonly deleteThumbnailsCache = () => this.clearCache(
    'Delete thumbnails',
    (directory, recursive, operationId) => this.cacheManager.clearThumbnails(directory, recursive, operationId),
    'Delete thumbnail files from the chosen scope? This cannot be undone.'
  );

  protected readonly clearAllGpxDatabaseEntries = async (): Promise<void> => {
    if (this.gpxDatabaseClearBusy()) return;
    if (!window.confirm('Delete all imported GPX database entries from every drive cache database? Original GPX files and favorites will not be affected. This cannot be undone.')) return;

    this.gpxDatabaseClearBusy.set(true);
    this.gpxDatabaseClearSummary.set('Deleting GPX database entries…');
    try {
      const result = await this.cacheManager.clearAllGpxDatabaseEntries();
      this.gpxDatabaseClearSummary.set(
        `Deleted from ${result.databases} databases · ${result.files} GPX files · ${result.segments} segments · ${result.points} track points.`
      );
      await this.updateCacheSummary(undefined, true);
    } catch (error) {
      this.gpxDatabaseClearSummary.set(`GPX database deletion failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.gpxDatabaseClearBusy.set(false);
    }
  };

  private readonly clearCache = async (
    operation: string,
    clear: (directory?: string, recursive?: boolean, operationId?: string) => Promise<CacheClearResult>,
    confirmationMessage: string
  ) => {
    if (this.isClearing() || this.databaseScanActive()) return;

    const global = this.deleteCacheGlobal();
    const directory = global ? undefined : this.cacheFolderPath().trim();
    const recursive = !global && this.recursiveDelete();
    if (!global && !directory) {
      this.clearError.set('Select a gallery folder, or enable Delete cache global.');
      return;
    }

    const scope = global
      ? 'EVERY registered folder'
      : recursive
        ? 'the current folder and all its subfolders'
        : 'the current folder only';
    if (!window.confirm(confirmationMessage.replace('the chosen scope', scope))) {
      return;
    }

    this.isClearing.set(true);
    const operationId = crypto.randomUUID();
    this.activeDeleteOperationId = operationId;
    this.deleteCancelRequested.set(false);
    this.lastClearResult.set(null);
    this.clearError.set(null);
    const startedAt = performance.now();
    const started = formatOsDateTime(new Date());
    this.deleteCacheSummary.set(`${operation} started: ${started}\nScope: ${scope}\nWaiting for completion…`);

    try {
      const result = await clear(directory, recursive, operationId);
      const durationMs = Math.round(performance.now() - startedAt);
      this.lastClearResult.set(result);
      this.deleteCacheSummary.set([
        result.cancelled ? `${operation} cancelled` : `${operation} completed`,
        `Scope: ${scope}`,
        `Deleted: ${result.entries} cache entries`,
        `Space freed: ${result.bytes} bytes`,
        `Duration: ${durationMs} ms`
      ].join('\n'));
    } catch (error) {
      const durationMs = Math.round(performance.now() - startedAt);
      const message = error instanceof Error ? error.message : String(error);
      this.clearError.set(message);
      this.deleteCacheSummary.set([
        `${operation} failed`,
        `Scope: ${scope}`,
        `Error: ${message}`,
        `Duration: ${durationMs} ms`
      ].join('\n'));
    } finally {
      this.activeDeleteOperationId = null;
      this.deleteCancelRequested.set(false);
      this.isClearing.set(false);
      await this.updateCacheInfo(global ? undefined : directory || null, recursive);
      await this.updateCacheSummary(undefined, true);
    }
  };

}
