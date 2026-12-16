import type { Tags } from 'exiftool-vendored';
import { Arguments } from 'yargs';
import { FileInfo } from './fs';

export interface ExternalProcessCall {
  id: number;
  timestamp: number;
  programName: string;
  commandLine: string;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
}

export interface AppEnvironmentVariable {
  name: string;
  value: string;
}

export interface ProcessMemoryEntry {
  name: string;
  pid: number;
  kind: 'main' | 'app' | 'helper';
  processType: string | null;
  serviceName: string | null;
  webContentsId: number | null;
  windowLabel: string | null;
  workingSetBytes: number;
  privateBytes: number | null;
}

export interface ProcessMemorySnapshot {
  processes: ProcessMemoryEntry[];
  error: string | null;
}

export interface DesktopProcessManager {
  readonly getAppEnvironmentVariables: () => Promise<AppEnvironmentVariable[]>;
  readonly getProcessMemoryUsage: () => Promise<ProcessMemorySnapshot>;
  readonly getAppVersion: () => Promise<string>;
  readonly getFileTypeIcon: (filePath: string) => Promise<string | null>;
  readonly showWindowsPreview: (filePath: string, bounds: { x: number; y: number; width: number; height: number }) => Promise<boolean>;
  readonly onWindowsPreviewLog: (callback: (line: string) => void) => () => void;
  readonly resizeWindowsPreview: (bounds: { x: number; y: number; width: number; height: number }) => Promise<void>;
  readonly hideWindowsPreview: () => Promise<void>;
  readonly stopWindowsPreview: () => Promise<void>;
  readonly getAppSettings: () => Promise<Record<string, unknown>>;
  readonly setAppSettingsSection: (section: string, values: Record<string, unknown>) => Promise<void>;
  readonly onAppSettingsChanged: (callback: (section: string, values: Record<string, unknown>) => void) => () => void;
  readonly isPackaged: () => Promise<boolean>;
  readonly getDevToolsOpen: () => Promise<boolean>;
  readonly setDevToolsOpen: (open: boolean) => Promise<void>;
  readonly getSystemLocale: () => Promise<string>;
  readonly getPlatform: () => Promise<string>;
  readonly argv: () => Promise<Arguments>;
  readonly getSystemPaths: () => Promise<SystemPathMapping>;
  readonly openConfigFile: () => Promise<string>;
  readonly openConfigFolder: () => Promise<string>;
  readonly openPath: (filePath: string) => Promise<string>;
  readonly openWith: (filePath: string) => Promise<void>;
  readonly showWindowsContextMenu: (filePath: string, screenX: number, screenY: number) => Promise<void>;
  readonly onWindowsContextMenuAction: (callback: (filePath: string) => void) => () => void;
  readonly openExternal: (url: string) => Promise<void>;
  readonly quit: (code: number) => Promise<void>;
  readonly setWindowTitle: (title: string) => Promise<void>;
}

export interface HexReadRow {
  offset: number;
  hex: string;
  ascii: string;
  utf16: string;
  utf16Shifted: string;
}

export interface HexReadResult {
  fileSize: number;
  rows: HexReadRow[];
}

export interface DesktopFileSystem {
  readonly join: (...paths: string[]) => Promise<string>;
  readonly dirname: (fileName: string) => Promise<string>;
  readonly readDir: (path: string) => Promise<FileInfo[]>;
  readonly fileExists: (path: string) => Promise<boolean>;
  readonly readText: (path: string) => Promise<ApiResponse<string>>;
  readonly readDocumentationFile: (fileName: string) => Promise<ApiResponse<string>>;
  readonly openDocumentationFile: (fileName: string) => Promise<string>;
  readonly readDocumentationImage: (fileName: string) => Promise<ApiResponse<string>>;
  readonly writeText: (path: string, content: string) => Promise<ApiResponse<undefined>>;
  readonly exportHex: (sourcePath: string) => Promise<ApiResponse<undefined>>;
  readonly readHexRange: (sourcePath: string, startOffset: number, rowCount: number) => Promise<ApiResponse<HexReadResult>>;
  readonly searchBytes: (sourcePath: string, bytes: number[], startOffset: number, direction: 1 | -1) => Promise<ApiResponse<number | null>>;
  readonly readJson: <T>(path: string) => Promise<ApiResponse<T>>;
  readonly writeJson: <T>(path: string, data: T) => Promise<ApiResponse<undefined>>;
  /**
   * @deprecated Use readDirectories() and readImages() instead
   */
  readonly readGalleryLocation: (path: string) => Promise<ApiResponse<FileInfo[]>>;
  readonly readDirectories: (path: string) => Promise<ApiResponse<FileInfo[]>>;
  readonly createDirectory: (path: string) => Promise<ApiResponse<undefined>>;
  readonly hasDirectoryEntries: (path: string) => Promise<ApiResponse<boolean>>;
  readonly hasDirectoriesEntries: (paths: string[]) => Promise<ApiResponse<Array<'normal' | 'cacheOnly' | 'empty' | 'noContent' | null>>>;
  readonly directoryExists: (path: string) => Promise<ApiResponse<boolean>>;
  readonly prepareGalleryLocation: (path: string) => Promise<ApiResponse<undefined>>;
  readonly readImages: (path: string, sortBy: SortType, sortDir: SortDirection, includeUnsupported?: boolean, recursive?: boolean) => Promise<ApiResponse<FileInfo[]>>;
  readonly deleteFile: (path: string) => Promise<ApiResponse<undefined>>;
  readonly copyFile: (sourcePath: string, destinationDirectory: string) => Promise<ApiResponse<undefined>>;
}

export interface DesktopDialogs {
  readonly openFolder: (initialPath?: string) => Promise<ApiResponse<string>>;
  readonly saveFile: (defaultPath?: string) => Promise<ApiResponse<string>>;
}

export interface FixPhotoLocationsResult {
  rootFolder: string;
  totalFilesProcessed: number;
  totalFoldersProcessed: number;
  elapsedMilliseconds: number;
  scanned: number;
  withGps: number;
  withoutGps: number;
  matched: number;
  updated: number;
  unmatched: number;
  ignoredTooFar: number;
  minDeviationSeconds: number | null;
  meanDeviationSeconds: number | null;
  maxDeviationSeconds: number | null;
  errors: number;
  aborted: boolean;
  gpxFromTimestamp: number | null;
  gpxToTimestamp: number | null;
  photoFromTimestamp: number | null;
  photoToTimestamp: number | null;
  databaseKeys: string[];
}

export interface FixPhotoLocationsProgress {
  scanned: number;
  total: number;
  withGps: number;
  withoutGps: number;
  matched: number;
  unmatched: number;
  ignoredTooFar: number;
  updated: number;
  errors: number;
  totalFilesProcessed: number;
  totalFoldersProcessed: number;
  minDeviationSeconds: number | null;
  meanDeviationSeconds: number | null;
  maxDeviationSeconds: number | null;
  elapsedMilliseconds: number;
  rootFolder: string;
  currentFolder: string;
  gpxFromTimestamp: number | null;
  gpxToTimestamp: number | null;
  photoFromTimestamp: number | null;
  photoToTimestamp: number | null;
  databaseKeys: string[];
}

export interface MissingPhotoRecordsScanResult {
  cancelled: boolean;
  dryRun: boolean;
  recursive: boolean;
  scannedFiles: number;
  alreadyInDatabase: number;
  missingRecords: number;
  imageFiles: number;
  unsupportedFiles: number;
  dimensionsFound: number;
  metadataMissing: {
    dimensions: number;
    exifGpsCoordinates: number;
    xmpGpsCoordinates: number;
    exifGpsAltitude: number;
    xmpGpsAltitude: number;
    exifGpsDateTime: number;
    xmpGpsDateTime: number;
    exifGpsDirection: number;
    xmpGpsDirection: number;
    captureDateTime: number;
  };
  gpsFound: number;
  withoutGps: number;
  createdRecords: number;
  updatedRecords: number;
  removedRecords: number;
  metadataRecordsChecked: number;
  metadataRecordsUpdated: number;
  fileChangedSkipped: number;
  errors: number;
  databaseKeys: string[];
  roots: string[];
}

export interface MissingPhotoRecordsScanIssue {
  path: string;
  databaseTimestamp: number | null;
  fileTimestamp: number | null;
  databaseModifiedAt: number | null;
  filesystemModifiedAt: number;
  fileSizeMismatch: boolean;
  timestampDifferenceSeconds: number | null;
  timestampMismatch: boolean;
  timestampMismatchDetails: string[];
  timestampCandidates: Array<{ tag: string; raw: string; timestamp: number | null }>;
  fieldsToUpdate: string[];
  missingMetadata: string[];
}

export interface MissingPhotoRecordsScanProgress {
  phase: 'files' | 'metadata';
  processed: number;
  filesFound: number;
  metadataChecked: number;
  filesChecked: number;
  completionPercent: number | null;
  elapsedMs: number;
  currentPath: string | null;
  root: string;
  totalIssues: number;
  timestampMismatchCount: number;
  fieldUpdateCounts: Record<string, number>;
}

export interface DesktopExif {
  readonly read: (path: string) => Promise<ApiResponse<ExifTags>>;
  readonly writeGpsPosition: (path: string, latitude: number, longitude: number) => Promise<ApiResponse<undefined>>;
  readonly refreshGpsMetadata: (path: string) => Promise<ApiResponse<{ latitude: number | null; longitude: number | null }>>;
  readonly scanMissingPhotoRecords: (roots: string[], dryRun: boolean, recursive: boolean) => Promise<ApiResponse<MissingPhotoRecordsScanResult>>;
  readonly onScanMissingPhotoRecordsProgress: (callback: (progress: MissingPhotoRecordsScanProgress) => void) => () => void;
  readonly cancelScanMissingPhotoRecords: () => void;
  readonly removeGpsMetadata: (path: string) => Promise<ApiResponse<undefined>>;
  readonly fixFolderLocations: (folder: string, checkOnly: boolean, maxDifferenceSeconds: number, operationId: string, databaseKeys?: string[]) => Promise<ApiResponse<FixPhotoLocationsResult>>;
  readonly cancelFixFolderLocations: (operationId: string) => void;
  readonly onFixFolderLocationsProgress: (callback: (progress: FixPhotoLocationsProgress) => void) => () => void;
}

export interface CacheSummary {
  total: CacheClearResult;
  fullSize: CacheClearResult;
  thumbnails: CacheClearResult;
  sidecar: CacheClearResult;
  gps: CacheClearResult;
  gpsResolved: number;
  gpsUnresolved: number;
  selectedDatabaseKey: string | null;
  databases: Array<{ key: string; path: string; bytes: number }>;
  physicalFilesVerified: boolean;
}

export type PhotoDatabaseRecord = Record<string, string | number | null>;

export interface ResolveLocationNamesResult {
  total: number;
  resolved: number;
  unresolved: number;
  cancelled?: boolean;
}

export interface BackgroundReverseGeocodingStatus {
  total: number;
  resolved: number;
  pending: number;
  inProgress: number;
  errors: number;
  status: 'running' | 'idle' | 'completed';
  paused: boolean;
  currentFilePath: string | null;
  currentDisplayName: string | null;
}

export interface GpxElevationProfile {
  databaseKey: string;
  fileName: string;
  relativePath: string;
  importedAt: number;
  pointCount: number;
  minElevationM: number;
  maxElevationM: number;
  startTimestampMs: number;
  endTimestampMs: number;
  points: Array<{ timestampMs: number; elevationM: number }>;
}

export interface DesktopCacheManager {
  readonly getMissingPhotoFileNames: (directory: string, fileNames: string[]) => Promise<string[]>;
  readonly registerMissingPhotoRecord: (sourceName: string, fileSize: number, modifiedAt: number) => Promise<boolean>;
  readonly updatePhotoDimensions: (sourceName: string, width: number, height: number) => Promise<void>;
  readonly updatePhotoMetadata: (sourceName: string, isHdr: boolean, gps: {
    latitude: number | null;
    longitude: number | null;
    altitudeM: number | null;
    gpsTimestamp: number | null;
    directionDeg: number | null;
    coordinateSourceId: number | null;
    gpsManuallyCorrected: boolean;
    gpsMetadataRead: boolean;
  }) => Promise<void>;
  readonly getOsmAndTileCacheSummary: () => Promise<{ path: string; entries: number; bytes: number; available: boolean }>;
  readonly importGpxFolder: () => Promise<{ folder: string | null; files: number; segments: number; points: number; imported: number; unchanged: number; duplicates: number; errors: number; cancelled: boolean }>;
  readonly importGpxFiles: (filePaths: string[]) => Promise<{ files: number; imported: number; unchanged: number; duplicates: number; errors: number }>;
  readonly exportGpxFileFromDatabase: (sourcePath: string, databaseKey?: string) => Promise<{ cancelled: boolean; path: string | null; points: number; elevationPoints: number }>;
  readonly exportGpxTrackFromMemory: (trackName: string, segments: Array<Array<{ latitude: number; longitude: number; elevation: number | null; timestamp: string | null }>>) => Promise<{ cancelled: boolean; path: string | null; points: number; elevationPoints: number }>;
  readonly getGpxDatabaseStats: (databaseKey?: string) => Promise<{ files: number; segments: number; points: number; timestampedPoints: number }>;
  readonly clearAllGpxDatabaseEntries: () => Promise<{ databases: number; files: number; segments: number; points: number }>;
  readonly deleteGpxDatabaseEntriesForFile: (sourcePath: string, databaseKey?: string) => Promise<{ deleted: boolean; files: number; segments: number; points: number }>;
  readonly getGpxDatabaseTimeRange: (databaseKey?: string) => Promise<{ from: number | null; to: number | null }>;
  readonly getLatestGpxElevationProfile: (sourcePath?: string) => Promise<GpxElevationProfile | null>;
  readonly getGpxFilesInBounds: (bounds: { west: number; south: number; east: number; north: number }, databaseKey?: string) => Promise<Array<{ id: number; path: string; name: string; sizeBytes: number; lastModified: number; matchingPoints: number; segments: Array<Array<{ latitude: number; longitude: number; timestamp: number | null; inViewport: boolean }>> }>>;
  readonly getInterpolatedGpxPosition: (folder: string, timestampMs: number, maxDifferenceSeconds?: number, databaseKey?: string) => Promise<{ latitude: number; longitude: number; deviationSeconds: number } | null>;
  readonly getInterpolatedPhotoGpsPosition: (sourceName: string, timestampMs: number, databaseKey: string) => Promise<{ latitude: number; longitude: number; deviationSeconds: number } | null>;
  readonly clearOsmAndTileCache: () => Promise<CacheClearResult>;
  readonly clear: (directory?: string, recursive?: boolean, operationId?: string) => Promise<CacheClearResult>;
  readonly clearFullSize: (directory?: string, recursive?: boolean, operationId?: string) => Promise<CacheClearResult>;
  readonly clearThumbnails: (directory?: string, recursive?: boolean, operationId?: string) => Promise<CacheClearResult>;
  readonly cancelClear: (operationId: string) => Promise<boolean>;
  readonly deleteImage: (sourceName: string) => Promise<CacheClearResult>;
  readonly cacheSize: () => Promise<number>;
  readonly getCacheSummary: (databaseKey?: string) => Promise<CacheSummary>;
  readonly verifyCacheSummary: (databaseKey?: string) => Promise<CacheSummary>;
  readonly resolveMissingLocationNames: (directory: string, recursive?: boolean) => Promise<ResolveLocationNamesResult>;
  readonly cancelResolveMissingLocationNames: () => Promise<boolean>;
  readonly pauseBackgroundReverseGeocoding: () => Promise<boolean>;
  readonly resumeBackgroundReverseGeocoding: () => Promise<boolean>;
  readonly abortBackgroundReverseGeocoding: () => Promise<boolean>;
  readonly getBackgroundReverseGeocodingStatus: (directory?: string) => Promise<BackgroundReverseGeocodingStatus>;
  readonly onBackgroundReverseGeocodingStatusChanged: (callback: () => void) => () => void;
  readonly onDirectoryPhotoLocationsChanged: (callback: (directory: string) => void) => () => void;
  readonly cacheInfo: (directory?: string, recursive?: boolean) => Promise<CacheInfo>;
  readonly imageCachePath: (sourceName: string) => Promise<string | null>;
  readonly getImageCacheStatuses: (sourceNames: string[], verifyCacheFiles?: boolean, sourceMetadata?: Array<{ path: string; size: number; modifiedAt: number }>) => Promise<CacheImageStatus[]>;
  readonly getBuildLogPath: () => Promise<string>;
  readonly resetBuildLog: () => Promise<void>;
  readonly appendBuildLog: (line: string) => Promise<void>;
  readonly registerGalleryFiles: (directory: string, files: FileInfo[]) => Promise<number>;
  readonly scanGalleryDirectory: (directory: string, verifyCacheFiles?: boolean, notifyChanges?: boolean) => Promise<{ files: number; directories: string[]; removedStale: number; removedCacheFiles: number; removedCacheBytes: number; complete: boolean }>;
  readonly notifyGalleryFilesChanged: (directory: string) => Promise<void>;
  readonly removeGalleryFile: (sourceName: string) => Promise<boolean>;
  readonly getGalleryFiles: (directory: string, recursive?: boolean, includeUnsupported?: boolean, sortBy?: SortType, sortDir?: SortDirection) => Promise<FileInfo[]>;
  readonly getGalleryFilesPage: (directory: string, recursive?: boolean, includeUnsupported?: boolean, sortBy?: SortType, sortDir?: SortDirection, offset?: number, limit?: number, nameFilter?: string, sourceId?: string, deferCount?: boolean) => Promise<GalleryFilesPage>;
  readonly getGalleryFileByPath: (directory: string, sourcePath: string, recursive?: boolean) => Promise<FileInfo | null>;
  readonly getGalleryFileAtPosition: (directory: string, recursive?: boolean, includeUnsupported?: boolean, sortBy?: SortType, sortDir?: SortDirection, position?: number) => Promise<FileInfo | null>;
  readonly getGalleryFilePosition: (directory: string, sourcePath: string, recursive?: boolean, includeUnsupported?: boolean, sortBy?: SortType, sortDir?: SortDirection) => Promise<number>;
  readonly getGalleryUnsupportedSummary: (directory: string, recursive?: boolean) => Promise<{ count: number; suffixes: string[] }>;
  readonly onGalleryFilesChanged: (callback: (directory: string) => void) => () => void;
  readonly getGalleryCacheStats: (directory: string, recursive?: boolean, includeUnsupported?: boolean, nameFilter?: string, sourceId?: string) => Promise<CacheDirectoryStats>;
  readonly getDirectoryCacheStats: (sourceNames: string[], verifyCacheFiles?: boolean, sourceId?: string) => Promise<CacheDirectoryStats>;
  readonly reconcilePhotoRecords: (directory: string, sourceNames: string[], recursive?: boolean) => Promise<number>;
  readonly reconcilePhotoRecordsFromDisk: (directory: string, recursive?: boolean) => Promise<number>;
  readonly selectDatabaseForDirectory: (directory: string) => Promise<boolean>;
  readonly getDirectoryPhotoLocations: (directory: string, recursive?: boolean, reconcile?: boolean) => Promise<PhotoLocation[]>;
  readonly getPhotoLocationsInBounds: (bounds: { west: number; south: number; east: number; north: number }, databaseKey: string) => Promise<PhotoLocation[]>;
  readonly checkPhotoDatabaseCoverage: (directory: string, recursive?: boolean, sourceFiles?: Array<{ path: string; size: number; modifiedAt: number }>) => Promise<{ total: number; missingCount: number }>;
  readonly getPhotoDatabaseRecord: (sourceName: string) => Promise<PhotoDatabaseRecord | null>;
  readonly getPhotoDimensions: (sourceName: string) => Promise<{ width: number | null; height: number | null } | null>;
  readonly resolvePhotoLocation: (sourceName: string, latitude: number, longitude: number) => Promise<string | null>;
}

export interface GalleryFilesPage {
  files: FileInfo[];
  totalCount: number;
  offset: number;
  limit: number;
}

export interface PhotoLocation {
  path: string;
  fileName: string;
  latitude: number | null;
  longitude: number | null;
  gpsTimestamp: number | null;
  displayName: string | null;
  fileSize?: number;
  modifiedAt?: number;
}

export interface CacheClearResult {
  entries: number;
  bytes: number;
  cancelled?: boolean;
}

export interface CacheDirectoryStats {
  total: number;
  thumbnails: number;
  fullSizeConversions: number;
  fullSizeConversionTotal: number;
  gps: number;
  hdr: number;
  location: number;
  thumbnailPaths: string[];
  fullSizePaths: string[];
}

export interface CacheInfo extends CacheClearResult {
  fullSize: CacheClearResult;
  thumbnails: CacheClearResult;
}

export interface CacheEntryStatus {
  status: 'valid' | 'missing' | 'stale';
  path: string;
  storageType: 'sidecar' | 'parallel';
  sourceTag: string;
}

export interface CacheImageStatus {
  sourceName: string;
  thumbnail: CacheEntryStatus | null;
  fullSize: CacheEntryStatus | null;
  fullSizeRequired: boolean;
  latitude: number | null;
  longitude: number | null;
  gpsTimestamp: number | null;
  width: number | null;
  height: number | null;
  isHdr: boolean | null;
  thumbnailDirect?: boolean;
  verification?: {
    sourceChecked: boolean;
    thumbnailChecked: boolean;
    fullSizeChecked: boolean;
    invalidEntries: number;
    redundantThumbnailRemoved?: boolean;
  };
}

export interface DesktopHdrSource {
  readonly open: (path: string) => Promise<{ width: number; height: number; dynamicRange: 'hdr' | 'sdr' }>;
  readonly region: (x: number, y: number, width: number, height: number) => Promise<{
    width: number; height: number; x: number; y: number; data: Uint16Array;
  } | null>;
  readonly release: () => Promise<void>;
}

export interface DesktopLoupe {
  readonly capture: () => Promise<{ width: number; height: number; x: number; y: number; contentX: number; contentY: number; windowWidth: number; windowHeight: number; scaleFactor: number }>;
  readonly region: (x: number, y: number, width: number, height: number) => Promise<{
    width: number; height: number; x: number; y: number;
    regionWidth: number; regionHeight: number; centerX: number; centerY: number; data: Uint16Array;
  } | null>;
  readonly sample: (x: number, y: number, radius?: number) => Promise<{
    width: number; height: number; x: number; y: number; radius: number;
    regionWidth: number; regionHeight: number; centerX: number; centerY: number; data: Uint16Array;
    center: { r: number; g: number; b: number; rHex: string; gHex: string; bHex: string; color: string };
    pixels: Array<{ x: number; y: number; color: string }>;
  } | null>;
  readonly release: () => Promise<void>;
  readonly onWindowGeometryChanged: (callback: () => void) => () => void;
}

export interface CaptureMonitor {
  index: number;
  name: string;
  deviceName: string;
  width: number;
  height: number;
  refreshRate: number;
  /** Windows advanced-color mode for this monitor, when available. */
  isHdr?: boolean;
}

export interface CaptureWindow {
  title: string;
  processName: string;
  /** Stable executable path, when provided by the native window enumerator. */
  executablePath?: string;
  processId: number;
  handle: number;
  width: number;
  height: number;
  /** Zero-based position in the native Windows Z-order (0 is frontmost). */
  zOrder: number;
  /** Whether this window passes the current Top Window selection filters. */
  isTopWindowCandidate: boolean;
  monitorIndex?: number;
  /** Win32 monitor device name (for example, \\.\DISPLAY1), when resolved. */
  monitorDeviceName?: string;
  /** Whether the window is currently minimized. */
  isMinimized?: boolean;
  /** False when any visible top-level window above it overlaps its bounds. */
  isFullyVisible?: boolean;
}

export interface CaptureSources {
  monitors: CaptureMonitor[];
  windows: CaptureWindow[];
  sourceErrors?: string[];
}

export type CaptureTarget =
  | { kind: 'monitor'; index: number }
  | { kind: 'window'; handle: number }
  | { kind: 'top-window'; includeAppWindows?: boolean }
  | { kind: 'rectangle' };

export interface CaptureResult {
  path: string;
  width: number;
  height: number;
}

export interface CapturePreview {
  width: number;
  height: number;
  /** Packed RGBA16F/scRGB pixels from the native HDR capture. */
  pixels: Uint16Array;
  /** Browser-decodable Ultra HDR JPEG used as the SDR readback reference. */
  sdrImage?: Uint8Array;
  /** Native source details for diagnosing Top Window selection. */
  sourceDetails?: string;
  /** User's confirmation action from the unified rectangle selection overlay. */
  selectionAction?: 'copy-sdr' | 'save-hdr';
}

export type CaptureFormat = 'exr' | 'jxr' | 'uhdr' | 'clipboard';

export interface OfflineMapStatus { obfMetadataAvailable?:boolean; obfSectionCount?:number; obfSections?:Array<{name:string;minZoom:number;maxZoom:number;levels?:Array<{minZoom:number;maxZoom:number;bounds:string}>}>; obfIsBasemap?:boolean; obfMetadataError?:string; type?:'mbtiles'|'obf'|'mapsforge'|'garmin-img'; updateMatched?:boolean; id:string; available:boolean; enabled:boolean; filePath:string; fileName:string; fileSize:number; lastModified:number; name:string; format:string; minZoom:number; maxZoom:number; bounds:string|null; error:string|null; schema?:'shortbread'|'openmaptiles'; vectorLayers?:string[]; updateAvailable?:boolean|null; updateChecked?:boolean; updateDate?:string|null; updateSource?:string|null; }
export interface OfflineMapImportResult { maps:OfflineMapStatus[]; errors:string[]; }
export interface OfflineMapCatalogueFile { fileName:string; fileType:'obf'|'mbtiles'|'mapsforge'; dateMs:number|null; source:string; url:string; matched:boolean; localMapsMatched:number; updateAvailable:boolean|null; }
export interface OfflineMapUpdateCheckResult { maps:OfflineMapStatus[]; checkedAt:string; filesFound:number; matchedMaps:number; unmatchedMaps:number; catalogueFiles:OfflineMapCatalogueFile[]; sourceErrors:string[]; }
export interface ResourcePackageEntry { type:'valhalla'|'osmand-resources'|'mapsforge-theme'|'poi-source'; fileName:string; path:string; sourcePath:string; fileSize:number; sourceId?:string; enabled?:boolean; poiCount?:number; }
export interface PocketNavigationImportProgress {
  phase: 'processing' | 'complete';
  processedFiles: number;
  totalFiles: number;
  currentFile: string;
  importedPois: number;
  percent: number;
}
export interface GeoNamesPoiImportProgress {
  phase: 'reading' | 'finalizing' | 'complete' | 'error';
  error?: string;
  processedBytes: number;
  totalBytes: number;
  importedPois: number;
  percent: number;
}
export interface ResourcePackageScanResult { rootPath:string; geonamesTextPath:string|null; geonamesArchivePath:string|null; geonamesTextModified:number|null; geonamesArchiveModified:number|null; geonamesTextSize:number|null; geonamesArchiveSize:number|null; geonamesDatabasePath:string; geonamesDatabaseState:'ready'|'updated'|'missing-source'|'update-required'|'error'; geonamesPoiCount:number; obfFiles:string[]; mbtilesFiles:string[]; mapsforgeFiles:string[]; garminImgFiles:string[]; hillshadeFiles:string[]; valhallaConfigs:string[]; osmAndResourcesPath:string|null; mapsforgeThemeFolder:string|null; resourceEntries:ResourcePackageEntry[]; errors:string[]; }
export interface GeoNamesPoi { sourceId:string; id:number; name:string; asciiName:string; latitude:number; longitude:number; featureClass:string; featureCode:string; countryCode:string; admin1Code:string; admin2Code:string; population:number; elevation:number; timezone:string; modificationDate:string; categoryId?:string; categoryName?:string; }
export interface GeoNamesFeatureCode { fullCode:string; featureClass:string; featureCode:string; featureName:string; featureDescription:string; }
export interface ExcludedPoi { sourceId:'geonames'|'pocketnavigation'; id:number; categoryId?:string; name:string; latitude:number; longitude:number; key?:string; }
export interface DesktopOfflineMap {
 readonly chooseFile:()=>Promise<OfflineMapImportResult>;
 readonly importFiles:(paths:string[])=>Promise<OfflineMapImportResult>;
 readonly reconcileFiles:(paths:string[])=>Promise<OfflineMapImportResult>;
 readonly scanResourcePackage:(rootPath:string)=>Promise<ResourcePackageScanResult>;
 readonly onGeoNamesImportProgress:(callback:(progress:GeoNamesPoiImportProgress)=>void)=>()=>void;
 readonly onPocketNavigationImportProgress:(callback:(progress:PocketNavigationImportProgress)=>void)=>()=>void;
 readonly getGeoNamesFeatureCodes:()=>Promise<GeoNamesFeatureCode[]>;
 readonly getGeoNamesFeatureCode:(featureClass:string,featureCode:string)=>Promise<GeoNamesFeatureCode|null>;
 readonly getGeoNamesPoiSources:()=>Promise<ResourcePackageEntry[]>;
 readonly removeImportablePoiData:()=>Promise<void>;
 readonly getPocketNavigationPoiIcons:()=>Promise<Record<string,{fileName:string;dataUrl:string}>>;
 readonly getPocketNavigationPoiIconCatalog:(offset?:number,limit?:number)=>Promise<{items:Array<{fileName:string;dataUrl:string}>;total:number}>;
 readonly getPocketNavigationCategories:()=>Promise<Array<{categoryId:string;categoryName:string;poiCount:number}>>;
 readonly getCustomGeoNamesPois:()=>Promise<GeoNamesPoi[]>;
 readonly addCustomGeoNamesPoi:(input:{name:string;latitude:number;longitude:number;featureClass:string;featureCode:string;sourceType?:'geonames'|'pocketnavigation';categoryId?:string;categoryName?:string})=>Promise<GeoNamesPoi>;
 readonly updateCustomGeoNamesPoi:(input:{id:number;name:string;latitude:number;longitude:number})=>Promise<GeoNamesPoi>;
 readonly removeCustomGeoNamesPoi:(id:number)=>Promise<void>;
 readonly getGeoNamesPois:(bounds:[number,number,number,number],limit?:number)=>Promise<GeoNamesPoi[]>;
 readonly setGeoNamesPoiSourceEnabled:(sourceId:string,enabled:boolean)=>Promise<void>;
 readonly excludePoi:(input:{sourceId:string;id:number;categoryId?:string;name:string;latitude:number;longitude:number})=>Promise<void>;
 readonly getExcludedPois:()=>Promise<ExcludedPoi[]>;
 readonly removeExcludedPoi:(input:ExcludedPoi)=>Promise<void>;
 readonly exportExcludedPois:()=>Promise<{success:boolean;count:number}>;
 readonly importExcludedPois:()=>Promise<{success:boolean;imported:number;total:number}>;
 readonly getMaps:()=>Promise<OfflineMapStatus[]>;
 readonly checkFiles:()=>Promise<OfflineMapStatus[]>;
 readonly checkForUpdates:()=>Promise<OfflineMapUpdateCheckResult>;
 readonly removeFile:(id:string)=>Promise<OfflineMapStatus[]>;
 readonly setEnabled:(id:string,enabled:boolean)=>Promise<OfflineMapStatus[]>;
 readonly setEnabledBatch:(updates:Array<{id:string;enabled:boolean}>)=>Promise<OfflineMapStatus[]>;
 readonly setAllEnabled:(enabled:boolean)=>Promise<OfflineMapStatus[]>;
 readonly getStatus:()=>Promise<OfflineMapStatus>;
 readonly selectForCoordinates:(latitude:number,longitude:number)=>Promise<OfflineMapStatus|null>;
}

export interface DesktopMapWindow {
  readonly getZoom: () => Promise<number>;
  readonly setZoom: (zoom: number) => Promise<void>;
  readonly open: (latitude: number | null, longitude: number | null, bearing?: number, imagePath?: string | null, folderPath?: string | null, recursive?: boolean, focusWindow?: boolean) => Promise<boolean>;
  readonly getLocation: () => Promise<{ latitude: number | null; longitude: number | null; bearing: number | null; imagePath: string | null; folderPath: string | null; recursive: boolean }>;
  readonly getImagePreview: (imagePath: string) => Promise<string | null>;
  readonly close: () => Promise<void>;
  readonly isOpen: () => Promise<boolean>;
  readonly focus: () => Promise<boolean>;
  readonly setAlwaysOnTop: (enabled: boolean) => Promise<boolean>;
  readonly selectImage: (path: string) => Promise<boolean>;
  readonly openHelpDocument: (fileName: string) => Promise<boolean>;
  readonly onHelpDocument: (callback: (fileName: string) => void) => () => void;
  readonly onImageSelected: (callback: (path: string) => void) => () => void;
  readonly onStateChanged: (callback: (open: boolean) => void) => () => void;
  readonly onLocationChanged: (callback: (location: { latitude: number | null; longitude: number | null; bearing?: number | null; imagePath?: string | null; folderPath?: string | null; recursive?: boolean }) => void) => () => void;
}

export interface DesktopMapOverlayWindow {
  readonly open: (latitude: number | null, longitude: number | null, bearing?: number, imagePath?: string | null) => Promise<boolean>;
  readonly close: () => Promise<void>;
  readonly isOpen: () => Promise<boolean>;
  readonly focus: () => Promise<boolean>;
  readonly setAlwaysOnTop: (enabled: boolean) => Promise<boolean>;
  readonly getBounds: () => Promise<{ x: number; y: number; width: number; height: number } | null>;
  readonly setBounds: (bounds: { x: number; y: number; width: number; height: number }) => Promise<boolean>;
  readonly onStateChanged: (callback: (open: boolean) => void) => () => void;
}

export interface DesktopCapturePreviewWindow {
  readonly open: () => Promise<boolean>;
  readonly close: () => Promise<void>;
  readonly isOpen: () => Promise<boolean>;
  readonly getFrame: () => Promise<CapturePreview | null>;
  readonly onStateChanged: (callback: (open: boolean) => void) => () => void;
  readonly onFrameChanged: (callback: (frame: CapturePreview) => void) => () => void;
}

export interface GlobalShortcutStatus {
  id: 'top-window' | 'rectangle';
  accelerator: string;
  active: boolean;
  error: string | null;
}

export interface DesktopCapture {
  readonly listSources: () => Promise<CaptureSources>;
  readonly chooseFolder: (initialPath?: string) => Promise<string | null>;
  readonly preview: (target: CaptureTarget) => Promise<CapturePreview>;
  readonly capture: (target: CaptureTarget, folder: string, format?: CaptureFormat, gammaCorrection?: number, encoderQuality?: number, previewFrame?: CapturePreview) => Promise<CaptureResult>;
  readonly copyPreviewToClipboard: (pngData: Uint8Array, playFeedback?: boolean, rectangleSelectionFeedback?: boolean) => Promise<CaptureResult>;
  readonly copyRectangleToClipboard: (playFeedback?: boolean) => Promise<CaptureResult>;
  readonly cancelRectangleSelection: () => Promise<void>;
  readonly getGlobalShortcutStatus: () => Promise<GlobalShortcutStatus[]>;
  readonly onGlobalShortcutStatusChanged: (callback: (statuses: GlobalShortcutStatus[]) => void) => () => void;
  readonly onTopWindowClipboardHotkey: (callback: () => void) => () => void;
  readonly onRectangleClipboardHotkey: (callback: () => void) => () => void;
  readonly notifyPreviewRendererReady: () => void;
}

export interface DesktopHistogram {
  readonly calculate: (path: string) => Promise<ApiResponse<ImageHistogram>>;
}

export interface OsmAndTileResult {
  width: number;
  height: number;
  stride: number;
  pixels: Uint8Array;
  cacheHit: boolean;
  cacheToken?: string;
  mainTotalMs?: number;
}

export interface OsmAndRuntimeStatus {
  helperPath: string;
  helperAvailable: boolean;
  obfPath: string;
  obfPaths: string[];
  obfAvailable: boolean;
  resourcesPath: string;
  resourcesAvailable: boolean;
  stylePath: string;
  styleAvailable: boolean;
  cachePath: string;
}

export interface OsmAndRenderingStyle { fileName: string; label: string; selected: boolean; }

export type ValhallaRouteProfile = 'driving-car' | 'cycling-regular' | 'foot-walking';

export interface ValhallaRoutePoint {
  latitude: number;
  longitude: number;
}

export interface ValhallaRouteRequest {
  points: ValhallaRoutePoint[];
  profile: ValhallaRouteProfile;
}

export interface ValhallaRouteResult {
  provider: 'offline-valhalla';
  coordinates: ValhallaRoutePoint[];
}

export interface ValhallaAdminArea {
  admin_level: number;
  name: string;
  name_en?: string;
  iso_code?: string;
}

export interface ValhallaAdminLookupResult {
  available: boolean;
  admin_areas: ValhallaAdminArea[];
}

export interface ValhallaConfigEntry {
  path: string;
  name: string;
  available: boolean;
}

export interface ValhallaRuntimeStatus {
  helperPath: string;
  helperAvailable: boolean;
  configPath: string;
  configAvailable: boolean;
  configurations: ValhallaConfigEntry[];
  running: boolean;
}

export interface DesktopValhalla {
  readonly getRuntimeStatus: () => Promise<ValhallaRuntimeStatus>;
  readonly addConfig: () => Promise<ValhallaRuntimeStatus>;
  readonly addConfigsFromPaths: (paths: string[]) => Promise<ValhallaRuntimeStatus>;
  readonly removeConfig: (configPath: string) => Promise<ValhallaRuntimeStatus>;
  readonly setConfigPath: (configPath: string) => Promise<ValhallaRuntimeStatus>;
  readonly route: (request: ValhallaRouteRequest) => Promise<ValhallaRouteResult>;
  readonly lookupAdminAreas: (latitude: number, longitude: number) => Promise<ValhallaAdminLookupResult>;
  readonly shutdown: () => Promise<void>;
}

export interface DesktopOsmAnd {
  readonly getRuntimeStatus: () => Promise<OsmAndRuntimeStatus>;
  readonly getRenderingStyles: () => Promise<OsmAndRenderingStyle[]>;
  readonly setRenderingStyle: (fileName: string) => Promise<OsmAndRuntimeStatus>;
  readonly setResourcesPath: (resourcesPath: string) => Promise<OsmAndRuntimeStatus>;
  readonly renderTile: (z: number, x: number, y: number, forceRender?: boolean, traceId?: string) => Promise<OsmAndTileResult>;
  readonly cacheTile: (token: string) => Promise<void>;
  readonly setActiveObfMaps: (paths: string[]) => Promise<string[]>;
  readonly cancelRendering: () => Promise<void>;
  readonly shutdown: () => Promise<void>;
}

export interface OsmAndAtlasTileResult {
  width: number;
  height: number;
  stride: number;
  pixels: Uint8Array;
  cacheHit: boolean;
  cacheToken?: string;
  mainTotalMs?: number;
  queueWaitMs?: number;
  diagnostics?: {
    helperPath: string;
    geometryEnabled: boolean;
    nativeRender: boolean;
    forceRender: boolean;
    geometryMessages: string[];
  };
}

export interface OsmAndObfMapRootLevelMetadata { minZoom: number; maxZoom: number; bounds: string; }
export interface OsmAndObfMapSectionMetadata { name: string; minZoom: number; maxZoom: number; levels?: OsmAndObfMapRootLevelMetadata[]; }
export interface OsmAndObfMetadata { filePath: string; metadataAvailable: boolean; sectionCount?: number; isBasemap?: boolean; sections?: OsmAndObfMapSectionMetadata[]; minZoom?: number; maxZoom?: number; bounds?: string | null; error?: string; }

export interface OsmAndAtlasRuntimeStatus {
  helperPath: string;
  helperAvailable: boolean;
  obfPath: string;
  obfPaths: string[];
  obfAvailable: boolean;
  resourcesPath: string;
  resourcesAvailable: boolean;
  stylePath: string;
  styleAvailable: boolean;
}

export interface OsmAndHillshadeDatabase { id: string; path: string; enabled: boolean; available: boolean; lastModified: number | null; sizeBytes: number | null; }

export interface OsmAndAddressSearchResult {
  display_name: string;
  secondary_text: string;
  longitude: number;
  latitude: number;
  source_kind: string;
  match_kind: string;
  category: string;
  subcategory: string;
}

export interface OsmAndReverseGeocodeResult {
  found: boolean;
  latitude: number;
  longitude: number;
  building: string;
  street: string;
  place: string;
  place_type: string;
  postcode: string;
  administrative_areas: Array<{ admin_level: number; name: string }>;
  selection_comments: string[];
  helper_version: string;
  osmand_sdk_revision: string;
  diagnostics: {
      loaded_map_objects: number;
      administrative_boundary_objects: number;
      loaded_address_boundary_groups: number;
      matching_address_boundary_groups: number;
      matched_address_boundary_object_ids: number;
      map_boundary_object_ids: string[];
      address_boundary_object_ids: string[];
      matched_boundary_object_ids: string[];
      resolved_administrative_areas: number;
      address_section_regions: Array<{ name: string; contains_point: boolean; bbox31: number[] }>;
      boundary_search_area_available: boolean;
      boundary_line_diagnostics_enabled: boolean;
      boundary_line_counts: Array<{ admin_level: number; line_segments: number; unique_endpoints: number; dangling_endpoints: number; degree_two_endpoints: number; branch_or_duplicate_endpoints: number }>;
      boundary_line_relation_groups: Array<{ admin_level: number; osm_id: string; is_relation: boolean; has_split_ids: boolean; name: string; line_segments: number; unique_endpoints: number; dangling_endpoints: number; degree_two_endpoints: number; branch_or_duplicate_endpoints: number }>;
      boundary_line_relation_group_count: number;
      target_boundary_line_relation_group_count: number;
      target_boundary_line_relation_groups: Array<{ admin_level: number; osm_id: string; is_relation: boolean; has_split_ids: boolean; name: string; line_segments: number; unique_endpoints: number; dangling_endpoints: number; degree_two_endpoints: number; branch_or_duplicate_endpoints: number }>;
      target_boundary_line_segments: Array<{ admin_level: number; osm_id: string; object_key: string; raw_id: string; is_relation: boolean; is_split: boolean; is_area: boolean; is_closed_figure: boolean; point_count: number; first: string; last: string; bbox: string; name: string }>;
      boundary_geometry_points: number;
      boundary_area_objects: number;
      boundary_line_samples: Array<{ id: string; osm_id: string; admin_level: number; is_area: boolean; point_count: number; first: string; last: string; name: string }>;
    };
  distance_m: number | null;
  source: string;
}

export interface DesktopOsmAndAtlas {
  readonly getObfMetadata: (paths: string[]) => Promise<OsmAndObfMetadata[]>;
  readonly searchAddresses: (paths: string[], query: string, limit?: number) => Promise<OsmAndAddressSearchResult[]>;
  readonly reverseGeocode: (latitude: number, longitude: number, locale?: string) => Promise<OsmAndReverseGeocodeResult>;
  readonly getHillshadeDatabases: () => Promise<OsmAndHillshadeDatabase[]>;
  readonly addHillshadeDatabases: () => Promise<OsmAndHillshadeDatabase[]>;
  readonly addHillshadeDatabasePaths: (paths: string[]) => Promise<OsmAndHillshadeDatabase[]>;
  readonly reconcileHillshadeDatabasePaths: (paths: string[]) => Promise<OsmAndHillshadeDatabase[]>;
  readonly setHillshadeDatabaseEnabled: (id: string, enabled: boolean) => Promise<OsmAndHillshadeDatabase[]>;
  readonly removeHillshadeDatabase: (id: string) => Promise<OsmAndHillshadeDatabase[]>;
  readonly renderHillshadeTile: (databasePath: string, z: number, x: number, y: number, scale?: number) => Promise<Uint8Array>;
  readonly getGeoNamesPoiIcons: () => Promise<Record<string, string>>;
  readonly getGeoNamesPoiIconFileNames: () => Promise<Record<string, string>>;
  readonly getGeoNamesPoiIconCatalog: (query?: string, offset?: number, limit?: number) => Promise<{ items: Array<{ fileName: string; dataUrl: string }>; total: number }>;
  readonly getGeoNamesPoiIconData: (fileNames: string[]) => Promise<Record<string, string>>;
  readonly getRuntimeStatus: () => Promise<OsmAndAtlasRuntimeStatus>;
  readonly getRenderingStyles: () => Promise<OsmAndRenderingStyle[]>;
  readonly setRenderingStyle: (fileName: string) => Promise<OsmAndAtlasRuntimeStatus>;
  readonly setResourcesPath: (resourcesPath: string) => Promise<OsmAndAtlasRuntimeStatus>;
  readonly renderTile: (z: number, x: number, y: number, displayScale?: number, forceRender?: boolean, detailZoom?: number, traceId?: string, useTileCache?: boolean) => Promise<OsmAndAtlasTileResult>;
  readonly renderLabelsTile: (z: number, x: number, y: number, displayScale?: number, forceRender?: boolean, traceId?: string, useTileCache?: boolean) => Promise<OsmAndAtlasTileResult>;
  readonly cacheTile: (token: string) => Promise<void>;
  readonly setActiveObfMaps: (paths: string[]) => Promise<string[]>;
  readonly cancelPendingRendering: () => Promise<void>;
  readonly cancelRendering: () => Promise<void>;
  readonly shutdown: () => Promise<void>;
}

export interface MapsforgeTileResult {
  status: 'ok';
  command?: string;
  request_id?: number;
  z?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  format?: 'png';
  covering_map_count?: number;
  png_base64?: string;
  opened?: boolean;
  map_path?: string;
  map_paths?: string[];
  map_count?: number;
  tile_size?: number;
  message?: string;
  [key: string]: unknown;
}

export interface MapsforgeTheme { path: string; fileName: string; relativePath: string; }

export interface DesktopMapsforge {
  readonly getStatus: () => Promise<MapsforgeTileResult>;
  readonly scanCatalog: (rootPath: string) => Promise<MapsforgeTileResult>;
  readonly scanThemes: (folderPath: string) => Promise<MapsforgeTheme[]>;
  readonly open: (mapPaths: string[], themePath?: string | null, deviceScaleFactor?: number) => Promise<MapsforgeTileResult>;
  readonly renderTile: (z: number, x: number, y: number, tileSize?: 256 | 1024) => Promise<MapsforgeTileResult>;
  readonly close: () => Promise<MapsforgeTileResult>;
  readonly shutdown: () => Promise<void>;
}

export interface GarminImgTileResult {
  status: 'ok';
  command?: string;
  request_id?: number;
  z?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  tile_size?: number;
  format?: 'png';
  covering_map_count?: number;
  png_base64?: string;
  opened?: boolean;
  map_paths?: string[];
  map_count?: number;
  message?: string;
  [key: string]: unknown;
}

export interface DesktopGarminImg {
  readonly getStatus: () => Promise<GarminImgTileResult>;
  readonly open: (mapPaths: string[]) => Promise<GarminImgTileResult>;
  readonly renderTile: (z: number, x: number, y: number, tileSize?: 256 | 1024, displayDensity?: number) => Promise<GarminImgTileResult>;
  readonly close: () => Promise<GarminImgTileResult>;
  readonly shutdown: () => Promise<void>;
}

export interface DesktopTheme {
  readonly broadcast: (theme: 'dark' | 'light') => void;
  readonly onChanged: (callback: (theme: 'dark' | 'light') => void) => () => void;
}

export interface Desktop {
  readonly Diagnostics: {
    readonly ping: () => Promise<{ receivedAt: number; windowRole: string }>;
  };
  readonly onFilesOpened: (callback: (paths: string[]) => void) => () => void;
  readonly Theme: DesktopTheme;
  readonly ProcessManager: DesktopProcessManager;
  readonly Profiling: {
    readonly getExternalProcessCalls: () => Promise<ExternalProcessCall[]>;
    readonly onExternalProcessCall: (callback: (call: ExternalProcessCall) => void) => () => void;
  };
  readonly FileSystem: DesktopFileSystem;
  readonly Dialogs: DesktopDialogs;
  readonly Exif: DesktopExif;
  readonly CacheManager: DesktopCacheManager;
  readonly Histogram: DesktopHistogram;
  readonly HdrSource: DesktopHdrSource;
  readonly Loupe: DesktopLoupe;
  readonly Capture: DesktopCapture;
  readonly MapWindow: DesktopMapWindow;
  readonly MapOverlayWindow: DesktopMapOverlayWindow;
  readonly OfflineMap: DesktopOfflineMap;
  readonly OsmAnd: DesktopOsmAnd;
  readonly Valhalla: DesktopValhalla;
  readonly OsmAndAtlas: DesktopOsmAndAtlas;
  readonly Mapsforge: DesktopMapsforge;
  readonly GarminImg: DesktopGarminImg;
  readonly CapturePreviewWindow: DesktopCapturePreviewWindow;

  openFolder: () => Promise<FileListing>;
  openFile: () => Promise<FileListing>;
  openFileFromArgs: (fileName: string) => Promise<FileListing>;
  getPathForFile: (file: File) => string;
}

export interface Success<T> {
  success: true;
  data: T;
}

export interface Failure {
  success: false;
  errorMessage: string;
}

export interface FileListingData {
  folder: string;
  files: string[];
  selected?: string;
}

export type FileListing = Success<FileListingData> | Failure;

export type ApiResponse<T> = Success<T> | Failure;

export interface ImageHistogram {
  linear: {
    white: number[];
    red: number[];
    green: number[];
    blue: number[];
  };
  logarithmic: {
    white: number[];
    red: number[];
    green: number[];
    blue: number[];
  };
  /** Upper bound of the displayed luminance range, based on this image's actual peak. */
  maximumNits: number;
  /** Lower bound of the logarithmic luminance range. */
  minimumLogNits: number;
  /** True only when the JPEG decoder successfully applied an embedded Ultra HDR gain map. */
  hasGainmap?: boolean;
}

export const appProtocol = 'atom';

export const appConfigName = 'LumaScope.config.json';

export const appPaths = {
  thumbs: '/thumbs',
  raw: '/raw',
  histogram: '/histogram',
  conversionTime: '/conversion-time',
  offlineTiles: '/offline-tiles'
};

export type SystemPath =
  | 'home'
  | 'appData'
  | 'userData'
  | 'temp'
  | 'exe'
  | 'desktop'
  | 'documents'
  | 'downloads'
  | 'music'
  | 'pictures'
  | 'videos'
  | 'recent'
  | 'appConfig';

export type SystemPathMapping = Record<SystemPath, string>;

export const supportedFileFormats = [
  {
    name: 'AVIF',
    extensions: [ 'avif' ],
    hdr: true,
    fullSizeCache: true,
    bitDepth: '8, 10 or 12 bit/channel',
    details: 'HDR preview for Rec. 2020 PQ and HLG profiles.'
  },
  {
    name: 'BMP',
    extensions: [ 'bmp' ],
    hdr: false,
    fullSizeCache: false,
    bitDepth: '1, 4, 8, 16, 24 or 32 bit/pixel',
    details: 'Raster bitmap format.'
  },
  {
    name: 'GIF',
    extensions: [ 'gif' ],
    hdr: false,
    fullSizeCache: false,
    bitDepth: 'Up to 8 bit indexed color',
    details: 'Palette-based raster format; animation is supported by the image viewer.'
  },
  {
    name: 'HEIF / HEIC',
    extensions: [ 'heif', 'heic' ],
    hdr: true,
    fullSizeCache: true,
    bitDepth: '8 bit SDR; HDR 10 bit and above',
    details: 'HDR preview for Rec. 2020 PQ and HLG profiles.'
  },
  {
    name: 'JPEG',
    extensions: [ 'jpg', 'jpeg' ],
    hdr: false,
    fullSizeCache: false,
    bitDepth: '8 bit/channel',
    details: 'Raster image, usually SDR.'
  },
  {
    name: 'JPEG XL',
    extensions: [ 'jxl' ],
    hdr: true,
    fullSizeCache: false,
    bitDepth: '8–16 bit integer; 16/32 bit float',
    details: 'Supports high bit depth and HDR where the file and decoder expose it.'
  },
  {
    name: 'JPEG XR',
    extensions: [ 'jxr' ],
    hdr: true,
    fullSizeCache: true,
    bitDepth: '8/16 bit integer; 16/32 bit float',
    details: 'High bit depth and floating-point images are converted through the HDR display path.'
  },
  {
    name: 'OpenEXR',
    extensions: [ 'exr' ],
    hdr: true,
    fullSizeCache: true,
    bitDepth: '16 bit half or 32 bit float',
    details: 'HDR; the viewer currently uses the standard RGB channels.'
  },
  {
    name: 'OHSP Spectral Measurement',
    extensions: [ 'ohsp' ],
    hdr: true,
    fullSizeCache: true,
    bitDepth: '601 IEEE-754 32-bit floating-point spectral samples',
    details: 'OHSP-350SF spectral measurements; wavelength range is read from the file metadata and rendered as a wavelength-coloured spectrum chart.'
  },
  {
    name: 'PNG',
    extensions: [ 'png' ],
    hdr: true,
    fullSizeCache: false,
    bitDepth: '1/2/4/8/16 bit/channel',
    details: 'Lossless raster format with transparency and HDR support for high bit-depth images.'
  },
  {
    name: 'Camera RAW (DNG / Panasonic RW2 / RAW)',
    extensions: [ 'dng', 'rw2', 'raw' ],
    hdr: false,
    fullSizeCache: true,
    bitDepth: 'Depends on camera; commonly 10–16 bit sensor data',
    details: 'Camera RAW developed by LibRaw to linear 16-bit RGB; RAW dynamic range is not treated as an embedded HDR gain map. The .raw extension is accepted as a camera RAW input when the file is supported by LibRaw.'
  },
  {
    name: 'Radiance HDR',
    extensions: [ 'hdr' ],
    hdr: true,
    fullSizeCache: true,
    bitDepth: '32 bit RGBE per pixel',
    details: 'HDR RGBE data is expanded to floating-point RGB for display.'
  },
  {
    name: 'SVG',
    extensions: [ 'svg' ],
    hdr: false,
    fullSizeCache: false,
    bitDepth: 'Not applicable',
    details: 'Vector graphics; rasterized for display at the required size.'
  },
  {
    name: 'TIFF',
    extensions: [ 'tif', 'tiff' ],
    hdr: true,
    fullSizeCache: true,
    bitDepth: 'Depends on file; common 8/16 bit integer and float variants',
    details: '16-bit HDR TIFF images use the HDR display path; other TIFFs are converted for display.'
  },
  {
    name: 'Ultra HDR JPEG',
    extensions: [ 'jpg', 'jpeg' ],
    hdr: true,
    fullSizeCache: false,
    bitDepth: '8 bit base image + HDR gain map',
    details: 'JPEG with an embedded gain map; HDR is displayed when the image contains a supported gain map.'
  },
  {
    name: 'WebP',
    extensions: [ 'webp' ],
    hdr: false,
    fullSizeCache: false,
    bitDepth: '8 bit/channel',
    details: 'Lossy or lossless raster format with transparency and animation.'
  }
] as const;

export const supportedFileExtensions: string[] = [ ...new Set(
  supportedFileFormats.flatMap(format => [ ...format.extensions ])
) ];

export type ExifTags =
  & Tags
  & {
    ImagePixelDepth?: string;
    ChromaFormat?: string;
  };

export const allSortTypes = [ 'date', 'gpsDate', 'gps', 'location', 'name', 'path', 'size', 'suffix' ] as const;
export type SortType = typeof allSortTypes[number];

export const allSortDirections = [ 'desc', 'asc' ] as const;
export type SortDirection = typeof allSortDirections[number];
