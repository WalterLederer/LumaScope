import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { Desktop, ExternalProcessCall, GeoNamesPoiImportProgress, PocketNavigationImportProgress, SortDirection, SortType } from 'internal-api';

ipcRenderer.on('ProcessManager.windowsContextMenuLog', (_event, line: string) => {
  if (typeof line === 'string' && line.trim()) console.info('[WindowsShellContextMenu]', line);
});

const openFilesListeners = new Set<(paths: string[]) => void>();
const pendingOpenFileBatches: string[][] = [];
ipcRenderer.on('App.openFiles', (_event, paths: string[]) => {
  if (!Array.isArray(paths) || paths.length === 0) return;
  if (openFilesListeners.size === 0) pendingOpenFileBatches.push(paths);
  else for (const listener of openFilesListeners) listener(paths);
});

const api: Desktop = {
  Diagnostics: {
    ping: () => ipcRenderer.invoke('Diagnostics.ping') as Promise<{ receivedAt: number; windowRole: string }>
  },
  Theme: {
    broadcast: (theme: 'dark' | 'light') => ipcRenderer.send('Theme.changed', theme),
    onChanged: callback => {
      const listener = (_event: Electron.IpcRendererEvent, theme: 'dark' | 'light'): void => {
        if (theme === 'dark' || theme === 'light') callback(theme);
      };
      ipcRenderer.on('Theme.changed', listener);
      return () => ipcRenderer.removeListener('Theme.changed', listener);
    }
  },
  onFilesOpened: callback => {
    openFilesListeners.add(callback);
    while (pendingOpenFileBatches.length > 0) callback(pendingOpenFileBatches.shift()!);
    return () => openFilesListeners.delete(callback);
  },
  ProcessManager: {
    getProcessMemoryUsage: () => ipcRenderer.invoke('ProcessManager.getProcessMemoryUsage'),
    getAppEnvironmentVariables: () => ipcRenderer.invoke('ProcessManager.getAppEnvironmentVariables'),
    getAppVersion: () => ipcRenderer.invoke('ProcessManager.getAppVersion'),
    getFileTypeIcon: (filePath: string) => ipcRenderer.invoke('ProcessManager.getFileTypeIcon', filePath) as Promise<string | null>,
    showWindowsPreview: (filePath: string, bounds: { x: number; y: number; width: number; height: number }) => ipcRenderer.invoke('ProcessManager.showWindowsPreview', filePath, bounds) as Promise<boolean>,
    onWindowsPreviewLog: callback => {
      const listener = (_event: Electron.IpcRendererEvent, line: string): void => callback(line);
      ipcRenderer.on('ProcessManager.windowsPreviewLog', listener);
      return () => ipcRenderer.removeListener('ProcessManager.windowsPreviewLog', listener);
    },
    resizeWindowsPreview: (bounds: { x: number; y: number; width: number; height: number }) => ipcRenderer.invoke('ProcessManager.resizeWindowsPreview', bounds) as Promise<void>,
    hideWindowsPreview: () => ipcRenderer.invoke('ProcessManager.hideWindowsPreview') as Promise<void>,
    stopWindowsPreview: () => ipcRenderer.invoke('ProcessManager.stopWindowsPreview') as Promise<void>,
    getAppSettings: () => ipcRenderer.invoke('ProcessManager.getAppSettings'),
    setAppSettingsSection: (section: string, values: Record<string, unknown>) => ipcRenderer.invoke('ProcessManager.setAppSettingsSection', section, values),
    onAppSettingsChanged: callback => {
      const listener = (_event: Electron.IpcRendererEvent, section: string, values: Record<string, unknown>): void => callback(section, values);
      ipcRenderer.on('ProcessManager.appSettingsChanged', listener);
      return () => ipcRenderer.removeListener('ProcessManager.appSettingsChanged', listener);
    },
    isPackaged: () => ipcRenderer.invoke('ProcessManager.isPackaged'),
    getDevToolsOpen: () => ipcRenderer.invoke('ProcessManager.getDevToolsOpen'),
    setDevToolsOpen: (open: boolean) => ipcRenderer.invoke('ProcessManager.setDevToolsOpen', open),
    getSystemLocale: () => ipcRenderer.invoke('ProcessManager.getSystemLocale') as Promise<string>,
    getPlatform: () => ipcRenderer.invoke('ProcessManager.getPlatform'),
    argv: () => ipcRenderer.invoke('ProcessManager.argv'),
    getSystemPaths: () => ipcRenderer.invoke('ProcessManager.getSystemPaths'),
    openConfigFile: () => ipcRenderer.invoke('ProcessManager.openConfigFile'),
    openConfigFolder: () => ipcRenderer.invoke('ProcessManager.openConfigFolder'),
    openPath: (filePath: string) => ipcRenderer.invoke('ProcessManager.openPath', filePath),
    openWith: (filePath: string) => ipcRenderer.invoke('ProcessManager.openWith', filePath),
    showWindowsContextMenu: (filePath: string, screenX: number, screenY: number) => ipcRenderer.invoke('ProcessManager.showWindowsContextMenu', filePath, screenX, screenY),
    onWindowsContextMenuAction: callback => {
      const listener = (_event: Electron.IpcRendererEvent, filePath: string): void => {
        if (typeof filePath === 'string' && filePath.length > 0) callback(filePath);
      };
      ipcRenderer.on('ProcessManager.windowsContextMenuAction', listener);
      return () => ipcRenderer.removeListener('ProcessManager.windowsContextMenuAction', listener);
    },
    openExternal: (url: string) => ipcRenderer.invoke('ProcessManager.openExternal', url),
    quit: (code: number) => ipcRenderer.invoke('ProcessManager.quit', code),
    setWindowTitle: (title: string) => ipcRenderer.invoke('ProcessManager.setWindowTitle', title)
  },

  Profiling: {
    getExternalProcessCalls: () => ipcRenderer.invoke('Profiling.getExternalProcessCalls'),
    onExternalProcessCall: (callback: (call: ExternalProcessCall) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, call: ExternalProcessCall): void => callback(call);
      ipcRenderer.on('Profiling.externalProcessCall', listener);
      return () => ipcRenderer.removeListener('Profiling.externalProcessCall', listener);
    }
  },

  FileSystem: {
    hasDirectoryEntries: (path: string) => ipcRenderer.invoke('FileSystem.hasDirectoryEntries', path),
    hasDirectoriesEntries: (paths: string[]) => ipcRenderer.invoke('FileSystem.hasDirectoriesEntries', paths),
    directoryExists: (path: string) => ipcRenderer.invoke('FileSystem.directoryExists', path),
    join: (...paths: string[]) => ipcRenderer.invoke('FileSystem.join', ...paths),
    dirname: (fileName: string) => ipcRenderer.invoke('FileSystem.dirname', fileName),
    readDir: (path: string) => ipcRenderer.invoke('FileSystem.readDir', path),
    fileExists: (path: string) => ipcRenderer.invoke('FileSystem.fileExists', path),
    readText: (path: string) => ipcRenderer.invoke('FileSystem.readText', path),
    readDocumentationFile: (fileName: string) => ipcRenderer.invoke('FileSystem.readDocumentationFile', fileName),
    openDocumentationFile: (fileName: string) => ipcRenderer.invoke('FileSystem.openDocumentationFile', fileName),
    readDocumentationImage: (fileName: string) => ipcRenderer.invoke('FileSystem.readDocumentationImage', fileName),
    writeText: (path: string, content: string) => ipcRenderer.invoke('FileSystem.writeText', path, content),
    exportHex: (sourcePath: string) => ipcRenderer.invoke('FileSystem.exportHex', sourcePath),
    readHexRange: (sourcePath: string, startOffset: number, rowCount: number) => ipcRenderer.invoke('FileSystem.readHexRange', sourcePath, startOffset, rowCount),
    searchBytes: (sourcePath: string, bytes: number[], startOffset: number, direction: 1 | -1) => ipcRenderer.invoke('FileSystem.searchBytes', sourcePath, bytes, startOffset, direction),
    readJson: (path: string) => ipcRenderer.invoke('FileSystem.readJson', path),
    writeJson: <T>(path: string, data: T) => ipcRenderer.invoke('FileSystem.writeJson', path, data),
    readGalleryLocation: (path: string) => ipcRenderer.invoke('FileSystem.readGalleryLocation', path),
    readDirectories: (path: string) => ipcRenderer.invoke('FileSystem.readDirectories', path),
    createDirectory: (path: string) => ipcRenderer.invoke('FileSystem.createDirectory', path),
    prepareGalleryLocation: (path: string) => ipcRenderer.invoke('FileSystem.prepareGalleryLocation', path),
    readImages: (path: string, sortBy: SortType, sortDir: SortDirection, includeUnsupported = false, recursive = false) =>
      ipcRenderer.invoke('FileSystem.readImages', path, sortBy, sortDir, includeUnsupported, recursive),
    deleteFile: (path: string) => ipcRenderer.invoke('FileSystem.deleteFile', path),
    copyFile: (sourcePath: string, destinationDirectory: string) =>
      ipcRenderer.invoke('FileSystem.copyFile', sourcePath, destinationDirectory)
  },

  Dialogs: {
    openFolder: (initialPath?: string) => ipcRenderer.invoke('Dialogs.openFolder', initialPath),
    saveFile: (defaultPath?: string) => ipcRenderer.invoke('Dialogs.saveFile', defaultPath)
  },

  Exif: {
    read: (path: string) => ipcRenderer.invoke('Exif.read', path),
    writeGpsPosition: (path: string, latitude: number, longitude: number) => ipcRenderer.invoke('Exif.writeGpsPosition', path, latitude, longitude),
    refreshGpsMetadata: (path: string) => ipcRenderer.invoke('Exif.refreshGpsMetadata', path),
    scanMissingPhotoRecords: (roots: string[], dryRun: boolean, recursive: boolean) => ipcRenderer.invoke('Exif.scanMissingPhotoRecords', roots, dryRun, recursive),
    cancelScanMissingPhotoRecords: () => ipcRenderer.invoke('Exif.cancelScanMissingPhotoRecords') as Promise<void>,
    onScanMissingPhotoRecordsProgress: callback => {
      const listener = (_event: Electron.IpcRendererEvent, progress: import('internal-api').MissingPhotoRecordsScanProgress): void => callback(progress);
      ipcRenderer.on('Exif.scanMissingPhotoRecordsProgress', listener);
      return () => ipcRenderer.removeListener('Exif.scanMissingPhotoRecordsProgress', listener);
    },
    removeGpsMetadata: (path: string) => ipcRenderer.invoke('Exif.removeGpsMetadata', path),
    fixFolderLocations: (folder: string, checkOnly: boolean, maxDifferenceSeconds: number, operationId: string, databaseKeys?: string[]) => ipcRenderer.invoke('Exif.fixFolderLocations', folder, checkOnly, maxDifferenceSeconds, operationId, databaseKeys),
    cancelFixFolderLocations: (operationId: string) => ipcRenderer.invoke('Exif.cancelFixFolderLocations', operationId),
    onFixFolderLocationsProgress: (callback: (progress: { scanned: number; total: number; withGps: number; withoutGps: number; matched: number; unmatched: number; ignoredTooFar: number; updated: number; errors: number; totalFilesProcessed: number; totalFoldersProcessed: number; minDeviationSeconds: number | null; meanDeviationSeconds: number | null; maxDeviationSeconds: number | null; elapsedMilliseconds: number; rootFolder: string; currentFolder: string; gpxFromTimestamp: number | null; gpxToTimestamp: number | null; photoFromTimestamp: number | null; photoToTimestamp: number | null; databaseKeys: string[] }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, progress: { scanned: number; total: number; withGps: number; withoutGps: number; matched: number; unmatched: number; ignoredTooFar: number; updated: number; errors: number; totalFilesProcessed: number; totalFoldersProcessed: number; minDeviationSeconds: number | null; meanDeviationSeconds: number | null; maxDeviationSeconds: number | null; elapsedMilliseconds: number; rootFolder: string; currentFolder: string; gpxFromTimestamp: number | null; gpxToTimestamp: number | null; photoFromTimestamp: number | null; photoToTimestamp: number | null; databaseKeys: string[] }): void => callback(progress);
      ipcRenderer.on('Exif.fixFolderLocationsProgress', listener);
      return () => ipcRenderer.removeListener('Exif.fixFolderLocationsProgress', listener);
    }
  },

  CacheManager: {
    clear: (directory?: string, recursive = false, operationId?: string) => ipcRenderer.invoke('CacheManager.clear', directory, recursive, operationId),
    clearOsmAndTileCache: () => ipcRenderer.invoke('CacheManager.clearOsmAndTileCache'),
    clearFullSize: (directory?: string, recursive = false, operationId?: string) => ipcRenderer.invoke('CacheManager.clearFullSize', directory, recursive, operationId),
    clearThumbnails: (directory?: string, recursive = false, operationId?: string) => ipcRenderer.invoke('CacheManager.clearThumbnails', directory, recursive, operationId),
    cancelClear: (operationId: string) => ipcRenderer.invoke('CacheManager.cancelClear', operationId),
    deleteImage: (sourceName: string) => ipcRenderer.invoke('CacheManager.deleteImage', sourceName),
    cacheSize: () => ipcRenderer.invoke('CacheManager.cacheSize'),
    getCacheSummary: (databaseKey?: string) => ipcRenderer.invoke('CacheManager.getCacheSummary', databaseKey),
    verifyCacheSummary: (databaseKey?: string) => ipcRenderer.invoke('CacheManager.verifyCacheSummary', databaseKey),
    resolveMissingLocationNames: (directory: string, recursive = false) => ipcRenderer.invoke('CacheManager.resolveMissingLocationNames', directory, recursive),
    cancelResolveMissingLocationNames: () => ipcRenderer.invoke('CacheManager.cancelResolveMissingLocationNames'),
    pauseBackgroundReverseGeocoding: () => ipcRenderer.invoke('CacheManager.pauseBackgroundReverseGeocoding'),
    resumeBackgroundReverseGeocoding: () => ipcRenderer.invoke('CacheManager.resumeBackgroundReverseGeocoding'),
    abortBackgroundReverseGeocoding: () => ipcRenderer.invoke('CacheManager.abortBackgroundReverseGeocoding'),
    getBackgroundReverseGeocodingStatus: (directory?: string) => ipcRenderer.invoke('CacheManager.getBackgroundReverseGeocodingStatus', directory),
    onBackgroundReverseGeocodingStatusChanged: callback => {
      const listener = (): void => callback();
      ipcRenderer.on('CacheManager.reverseGeocodingStatusChanged', listener);
      return () => ipcRenderer.removeListener('CacheManager.reverseGeocodingStatusChanged', listener);
    },
    onDirectoryPhotoLocationsChanged: callback => {
      const listener = (_event: Electron.IpcRendererEvent, directory: string): void => callback(directory);
      ipcRenderer.on('CacheManager.directoryPhotoLocationsChanged', listener);
      return () => ipcRenderer.removeListener('CacheManager.directoryPhotoLocationsChanged', listener);
    },
    cacheInfo: (directory?: string, recursive = false) => ipcRenderer.invoke('CacheManager.cacheInfo', directory, recursive),
    imageCachePath: (sourceName: string) => ipcRenderer.invoke('CacheManager.imageCachePath', sourceName),
    getImageCacheStatuses: (sourceNames: string[], verifyCacheFiles?: boolean, sourceMetadata?: Array<{ path: string; size: number; modifiedAt: number }>) => ipcRenderer.invoke('CacheManager.getImageCacheStatuses', sourceNames, verifyCacheFiles, sourceMetadata),
    getBuildLogPath: () => ipcRenderer.invoke('CacheManager.getBuildLogPath'),
    resetBuildLog: () => ipcRenderer.invoke('CacheManager.resetBuildLog'),
    appendBuildLog: (line: string) => ipcRenderer.invoke('CacheManager.appendBuildLog', line),
    registerGalleryFiles: (directory: string, files: import('internal-api').FileInfo[]) => ipcRenderer.invoke('CacheManager.registerGalleryFiles', directory, files),
    scanGalleryDirectory: (directory: string, verifyCacheFiles?: boolean, notifyChanges?: boolean) => ipcRenderer.invoke('CacheManager.scanGalleryDirectory', directory, verifyCacheFiles, notifyChanges),
    notifyGalleryFilesChanged: (directory: string) => ipcRenderer.invoke('CacheManager.notifyGalleryFilesChanged', directory),
    removeGalleryFile: (sourceName: string) => ipcRenderer.invoke('CacheManager.removeGalleryFile', sourceName),
    getGalleryFiles: (directory: string, recursive?: boolean, includeUnsupported?: boolean, sortBy?: SortType, sortDir?: SortDirection) => ipcRenderer.invoke('CacheManager.getGalleryFiles', directory, recursive, includeUnsupported, sortBy, sortDir),
    getGalleryFilesPage: (directory: string, recursive?: boolean, includeUnsupported?: boolean, sortBy?: SortType, sortDir?: SortDirection, offset?: number, limit?: number, nameFilter?: string, sourceId?: string, deferCount?: boolean) => ipcRenderer.invoke('CacheManager.getGalleryFilesPage', directory, recursive, includeUnsupported, sortBy, sortDir, offset, limit, nameFilter, sourceId, deferCount),
    getGalleryFileByPath: (directory: string, sourcePath: string, recursive?: boolean) => ipcRenderer.invoke('CacheManager.getGalleryFileByPath', directory, sourcePath, recursive),
    getGalleryFileAtPosition: (directory: string, recursive?: boolean, includeUnsupported?: boolean, sortBy?: SortType, sortDir?: SortDirection, position?: number) => ipcRenderer.invoke('CacheManager.getGalleryFileAtPosition', directory, recursive, includeUnsupported, sortBy, sortDir, position),
    getGalleryFilePosition: (directory: string, sourcePath: string, recursive?: boolean, includeUnsupported?: boolean, sortBy?: SortType, sortDir?: SortDirection) => ipcRenderer.invoke('CacheManager.getGalleryFilePosition', directory, sourcePath, recursive, includeUnsupported, sortBy, sortDir),
    getGalleryUnsupportedSummary: (directory: string, recursive?: boolean) => ipcRenderer.invoke('CacheManager.getGalleryUnsupportedSummary', directory, recursive),
    onGalleryFilesChanged: (callback: (directory: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, directory: string): void => callback(directory);
      ipcRenderer.on('CacheManager.galleryFilesChanged', listener);
      return () => ipcRenderer.removeListener('CacheManager.galleryFilesChanged', listener);
    },
    getGalleryCacheStats: (directory: string, recursive?: boolean, includeUnsupported?: boolean, nameFilter?: string, sourceId?: string) => ipcRenderer.invoke('CacheManager.getGalleryCacheStats', directory, recursive, includeUnsupported, nameFilter, sourceId),
    getDirectoryCacheStats: (sourceNames: string[], verifyCacheFiles?: boolean, sourceId?: string) => ipcRenderer.invoke('CacheManager.getDirectoryCacheStats', sourceNames, verifyCacheFiles, sourceId),
    reconcilePhotoRecords: (directory: string, sourceNames: string[], recursive?: boolean) => ipcRenderer.invoke('CacheManager.reconcilePhotoRecords', directory, sourceNames, recursive),
    reconcilePhotoRecordsFromDisk: (directory: string, recursive?: boolean) => ipcRenderer.invoke('CacheManager.reconcilePhotoRecordsFromDisk', directory, recursive),
    selectDatabaseForDirectory: (directory: string) => ipcRenderer.invoke('CacheManager.selectDatabaseForDirectory', directory),
    getDirectoryPhotoLocations: (directory: string, recursive = false, reconcile = true) => ipcRenderer.invoke('CacheManager.getDirectoryPhotoLocations', directory, recursive, reconcile),
    getPhotoLocationsInBounds: (bounds: { west: number; south: number; east: number; north: number }, databaseKey: string) => ipcRenderer.invoke('CacheManager.getPhotoLocationsInBounds', bounds, databaseKey),
    checkPhotoDatabaseCoverage: (directory: string, recursive = false, sourceFiles?: Array<{ path: string; size: number; modifiedAt: number }>) => ipcRenderer.invoke('CacheManager.checkPhotoDatabaseCoverage', directory, recursive, sourceFiles),
    getPhotoDatabaseRecord: (sourceName: string) => ipcRenderer.invoke('CacheManager.getPhotoDatabaseRecord', sourceName),
    getPhotoDimensions: (sourceName: string) => ipcRenderer.invoke('CacheManager.getPhotoDimensions', sourceName),
    getMissingPhotoFileNames: (directory: string, fileNames: string[]) => ipcRenderer.invoke('CacheManager.getMissingPhotoFileNames', directory, fileNames),
    registerMissingPhotoRecord: (sourceName: string, fileSize: number, modifiedAt: number) => ipcRenderer.invoke('CacheManager.registerMissingPhotoRecord', sourceName, fileSize, modifiedAt),
    updatePhotoMetadata: (sourceName: string, isHdr: boolean, gps: import('internal-api').DesktopCacheManager['updatePhotoMetadata'] extends (sourceName: string, isHdr: boolean, gps: infer T) => Promise<void> ? T : never) => ipcRenderer.invoke('CacheManager.updatePhotoMetadata', sourceName, isHdr, gps),
    updatePhotoDimensions: (sourceName: string, width: number, height: number) => ipcRenderer.invoke('CacheManager.updatePhotoDimensions', sourceName, width, height),
    resolvePhotoLocation: (sourceName: string, latitude: number, longitude: number) => ipcRenderer.invoke('CacheManager.resolvePhotoLocation', sourceName, latitude, longitude),
    importGpxFolder: () => ipcRenderer.invoke('CacheManager.importGpxFolder'),
    importGpxFiles: (filePaths: string[]) => ipcRenderer.invoke('CacheManager.importGpxFiles', filePaths),
    exportGpxFileFromDatabase: (sourcePath: string, databaseKey?: string) => ipcRenderer.invoke('CacheManager.exportGpxFileFromDatabase', sourcePath, databaseKey),
    exportGpxTrackFromMemory: (trackName: string, segments: Array<Array<{ latitude: number; longitude: number; elevation: number | null; timestamp: string | null }>>) => ipcRenderer.invoke('CacheManager.exportGpxTrackFromMemory', trackName, segments),
    getGpxDatabaseStats: (databaseKey?: string) => ipcRenderer.invoke('CacheManager.getGpxDatabaseStats', databaseKey),
    clearAllGpxDatabaseEntries: () => ipcRenderer.invoke('CacheManager.clearAllGpxDatabaseEntries'),
    deleteGpxDatabaseEntriesForFile: (sourcePath: string, databaseKey?: string) => ipcRenderer.invoke('CacheManager.deleteGpxDatabaseEntriesForFile', sourcePath, databaseKey),
    getGpxDatabaseTimeRange: (databaseKey?: string) => ipcRenderer.invoke('CacheManager.getGpxDatabaseTimeRange', databaseKey),
    getLatestGpxElevationProfile: (sourcePath?: string) => ipcRenderer.invoke('CacheManager.getLatestGpxElevationProfile', sourcePath),
    getGpxFilesInBounds: (bounds: { west: number; south: number; east: number; north: number }, databaseKey?: string) => ipcRenderer.invoke('CacheManager.getGpxFilesInBounds', bounds, databaseKey),
    getInterpolatedGpxPosition: (folder: string, timestampMs: number, maxDifferenceSeconds?: number, databaseKey?: string) => ipcRenderer.invoke('CacheManager.getInterpolatedGpxPosition', folder, timestampMs, maxDifferenceSeconds, databaseKey),
    getInterpolatedPhotoGpsPosition: (sourceName: string, timestampMs: number, databaseKey: string) => ipcRenderer.invoke('CacheManager.getInterpolatedPhotoGpsPosition', sourceName, timestampMs, databaseKey),
    getOsmAndTileCacheSummary: () => ipcRenderer.invoke('CacheManager.getOsmAndTileCacheSummary')
  },

  Histogram: {
    calculate: (path: string) => ipcRenderer.invoke('Histogram.calculate', path)
  },

  HdrSource: {
    open: (path: string) => ipcRenderer.invoke('HdrSource.open', path),
    region: (x: number, y: number, width: number, height: number) => ipcRenderer.invoke('HdrSource.region', x, y, width, height),
    release: () => ipcRenderer.invoke('HdrSource.release')
  },

  Loupe: {
    capture: () => ipcRenderer.invoke('Loupe.capture'),
    sample: (x: number, y: number, radius?: number) => ipcRenderer.invoke('Loupe.sample', x, y, radius),
    region: (x: number, y: number, width: number, height: number) => ipcRenderer.invoke('Loupe.region', x, y, width, height),
    release: () => ipcRenderer.invoke('Loupe.release'),
    onWindowGeometryChanged: (callback: () => void) => {
      const listener = (): void => callback();
      ipcRenderer.on('Loupe.windowGeometryChanged', listener);
      return () => ipcRenderer.removeListener('Loupe.windowGeometryChanged', listener);
    }
  },

  OsmAnd: {
    getRuntimeStatus: () => ipcRenderer.invoke('OsmAnd.getRuntimeStatus'),
    getRenderingStyles: () => ipcRenderer.invoke('OsmAnd.getRenderingStyles'),
    setRenderingStyle: (fileName: string) => ipcRenderer.invoke('OsmAnd.setRenderingStyle', fileName),
    setResourcesPath: (resourcesPath: string) => ipcRenderer.invoke('OsmAnd.setResourcesPath', resourcesPath),
    renderTile: (z: number, x: number, y: number, forceRender?: boolean, traceId?: string) => ipcRenderer.invoke('OsmAnd.renderTile', z, x, y, forceRender, traceId),
    cacheTile: (token: string) => ipcRenderer.invoke('OsmAnd.cacheTile', token),
    setActiveObfMaps: (paths: string[]) => ipcRenderer.invoke('OsmAnd.setActiveObfMaps', paths),
    cancelRendering: () => ipcRenderer.invoke('OsmAnd.cancelRendering'),
    shutdown: () => ipcRenderer.invoke('OsmAnd.shutdown')
  },

  Valhalla: {
    getRuntimeStatus: () => ipcRenderer.invoke('Valhalla.getRuntimeStatus'),
    addConfig: () => ipcRenderer.invoke('Valhalla.addConfig'),
    addConfigsFromPaths: (paths: string[]) => ipcRenderer.invoke('Valhalla.addConfigsFromPaths', paths),
    removeConfig: (configPath: string) => ipcRenderer.invoke('Valhalla.removeConfig', configPath),
    setConfigPath: (configPath: string) => ipcRenderer.invoke('Valhalla.setConfigPath', configPath),
    route: (request: unknown) => ipcRenderer.invoke('Valhalla.route', request),
    lookupAdminAreas: (latitude: number, longitude: number) => ipcRenderer.invoke('Valhalla.lookupAdminAreas', { latitude, longitude }),
    shutdown: () => ipcRenderer.invoke('Valhalla.shutdown')
  },

  OsmAndAtlas: {
    reverseGeocode: (latitude: number, longitude: number, locale = '') => ipcRenderer.invoke('OsmAndAtlas.reverseGeocode', latitude, longitude, locale),
    searchAddresses: (paths: string[], query: string, limit = 5) => ipcRenderer.invoke('OsmAndAtlas.searchAddresses', paths, query, limit),
    getObfMetadata: (paths: string[]) => ipcRenderer.invoke('OsmAndAtlas.getObfMetadata', paths),
    getHillshadeDatabases: () => ipcRenderer.invoke('OsmAndAtlas.getHillshadeDatabases'),
    addHillshadeDatabases: () => ipcRenderer.invoke('OsmAndAtlas.addHillshadeDatabases'),
    addHillshadeDatabasePaths: (paths: string[]) => ipcRenderer.invoke('OsmAndAtlas.addHillshadeDatabasePaths', paths),
    reconcileHillshadeDatabasePaths: (paths: string[]) => ipcRenderer.invoke('OsmAndAtlas.reconcileHillshadeDatabasePaths', paths),
    setHillshadeDatabaseEnabled: (id: string, enabled: boolean) => ipcRenderer.invoke('OsmAndAtlas.setHillshadeDatabaseEnabled', id, enabled),
    removeHillshadeDatabase: (id: string) => ipcRenderer.invoke('OsmAndAtlas.removeHillshadeDatabase', id),
    renderHillshadeTile: (databasePath: string, z: number, x: number, y: number, scale = 0) => ipcRenderer.invoke('OsmAndAtlas.renderHillshadeTile', databasePath, z, x, y, scale),
    getGeoNamesPoiIcons: () => ipcRenderer.invoke('OsmAndAtlas.getGeoNamesPoiIcons') as Promise<Record<string, string>>,
    getGeoNamesPoiIconFileNames: () => ipcRenderer.invoke('OsmAndAtlas.getGeoNamesPoiIconFileNames') as Promise<Record<string, string>>, 
    getGeoNamesPoiIconCatalog: (query = '', offset = 0, limit = 120) => ipcRenderer.invoke('OsmAndAtlas.getGeoNamesPoiIconCatalog', query, offset, limit) as Promise<{ items: Array<{ fileName: string; dataUrl: string }>; total: number }>,
    getGeoNamesPoiIconData: (fileNames: string[]) => ipcRenderer.invoke('OsmAndAtlas.getGeoNamesPoiIconData', fileNames) as Promise<Record<string, string>>, 
    getRuntimeStatus: () => ipcRenderer.invoke('OsmAndAtlas.getRuntimeStatus'),
    getRenderingStyles: () => ipcRenderer.invoke('OsmAndAtlas.getRenderingStyles'),
    setRenderingStyle: (fileName: string) => ipcRenderer.invoke('OsmAndAtlas.setRenderingStyle', fileName),
    setResourcesPath: (resourcesPath: string) => ipcRenderer.invoke('OsmAndAtlas.setResourcesPath', resourcesPath),
    renderTile: (z: number, x: number, y: number, displayScale?: number, forceRender?: boolean, detailZoom?: number, traceId?: string, useTileCache?: boolean) => ipcRenderer.invoke('OsmAndAtlas.renderTile', z, x, y, displayScale, forceRender, detailZoom, traceId, useTileCache),
    renderLabelsTile: (z: number, x: number, y: number, displayScale?: number, forceRender?: boolean, traceId?: string, useTileCache?: boolean) => ipcRenderer.invoke('OsmAndAtlas.renderLabelsTile', z, x, y, displayScale, forceRender, traceId, useTileCache),
    cacheTile: (token: string) => ipcRenderer.invoke('OsmAndAtlas.cacheTile', token),
    setActiveObfMaps: (paths: string[]) => ipcRenderer.invoke('OsmAndAtlas.setActiveObfMaps', paths),
    cancelPendingRendering: () => ipcRenderer.invoke('OsmAndAtlas.cancelPendingRendering'),
    cancelRendering: () => ipcRenderer.invoke('OsmAndAtlas.cancelRendering'),
    shutdown: () => ipcRenderer.invoke('OsmAndAtlas.shutdown')
  },

  Mapsforge: {
    getStatus: () => ipcRenderer.invoke('Mapsforge.getStatus'),
    scanCatalog: (rootPath: string) => ipcRenderer.invoke('Mapsforge.scanCatalog', rootPath),
    scanThemes: (folderPath: string) => ipcRenderer.invoke('Mapsforge.scanThemes', folderPath),
    open: (mapPaths: string[], themePath?: string | null, deviceScaleFactor?: number) => ipcRenderer.invoke('Mapsforge.open', mapPaths, themePath, deviceScaleFactor),
    renderTile: (z: number, x: number, y: number, tileSize?: 256 | 1024) => ipcRenderer.invoke('Mapsforge.renderTile', z, x, y, tileSize),
    close: () => ipcRenderer.invoke('Mapsforge.close'),
    shutdown: () => ipcRenderer.invoke('Mapsforge.shutdown')
  },

  OfflineMap: {
    chooseFile: () => ipcRenderer.invoke('OfflineMap.chooseFile'),
    importFiles: (paths: string[]) => ipcRenderer.invoke('OfflineMap.importFiles', paths),
    reconcileFiles: (paths: string[]) => ipcRenderer.invoke('OfflineMap.reconcileFiles', paths),
    scanResourcePackage: (rootPath: string) => ipcRenderer.invoke('OfflineMap.scanResourcePackage', rootPath),
    onPocketNavigationImportProgress: callback => {
      const listener = (_event: Electron.IpcRendererEvent, progress: PocketNavigationImportProgress): void => callback(progress);
      ipcRenderer.on('OfflineMap.pocketNavigationImportProgress', listener);
      return () => ipcRenderer.removeListener('OfflineMap.pocketNavigationImportProgress', listener);
    },
    onGeoNamesImportProgress: callback => {
      const listener = (_event: Electron.IpcRendererEvent, progress: GeoNamesPoiImportProgress): void => callback(progress);
      ipcRenderer.on('OfflineMap.geoNamesImportProgress', listener);
      return () => ipcRenderer.removeListener('OfflineMap.geoNamesImportProgress', listener);
    },
    getGeoNamesFeatureCodes: () => ipcRenderer.invoke('OfflineMap.getGeoNamesFeatureCodes') as Promise<import('internal-api').GeoNamesFeatureCode[]>,
    getGeoNamesFeatureCode: (featureClass: string, featureCode: string) => ipcRenderer.invoke('OfflineMap.getGeoNamesFeatureCode', featureClass, featureCode) as Promise<import('internal-api').GeoNamesFeatureCode | null>,
    getGeoNamesPoiSources: () => ipcRenderer.invoke('OfflineMap.getGeoNamesPoiSources'),
    removeImportablePoiData: () => ipcRenderer.invoke('OfflineMap.removeImportablePoiData') as Promise<void>,
    getPocketNavigationPoiIcons: () => ipcRenderer.invoke('OfflineMap.getPocketNavigationPoiIcons') as Promise<Record<string, { fileName: string; dataUrl: string }>>,
    getPocketNavigationPoiIconCatalog: (offset = 0, limit = 120) => ipcRenderer.invoke('OfflineMap.getPocketNavigationPoiIconCatalog', offset, limit) as Promise<{ items: Array<{ fileName: string; dataUrl: string }>; total: number }>,
    getPocketNavigationCategories: () => ipcRenderer.invoke('OfflineMap.getPocketNavigationCategories') as Promise<Array<{ categoryId: string; categoryName: string; poiCount: number }>>,
    getCustomGeoNamesPois: () => ipcRenderer.invoke('OfflineMap.getCustomGeoNamesPois') as Promise<import('internal-api').GeoNamesPoi[]>,
    addCustomGeoNamesPoi: (input: { name: string; latitude: number; longitude: number; featureClass: string; featureCode: string; sourceType?: 'geonames' | 'pocketnavigation'; categoryId?: string; categoryName?: string }) => ipcRenderer.invoke('OfflineMap.addCustomGeoNamesPoi', input) as Promise<import('internal-api').GeoNamesPoi>,
    updateCustomGeoNamesPoi: (input: { id: number; name: string; latitude: number; longitude: number }) => ipcRenderer.invoke('OfflineMap.updateCustomGeoNamesPoi', input) as Promise<import('internal-api').GeoNamesPoi>,
    removeCustomGeoNamesPoi: (id: number) => ipcRenderer.invoke('OfflineMap.removeCustomGeoNamesPoi', id) as Promise<void>,
    getGeoNamesPois: (bounds: [number, number, number, number], limit?: number) => ipcRenderer.invoke('OfflineMap.getGeoNamesPois', bounds, limit),
    setGeoNamesPoiSourceEnabled: (sourceId: string, enabled: boolean) => ipcRenderer.invoke('OfflineMap.setGeoNamesPoiSourceEnabled', sourceId, enabled),
    excludePoi: (input: { sourceId: string; id: number; categoryId?: string; name: string; latitude: number; longitude: number }) => ipcRenderer.invoke('OfflineMap.excludePoi', input) as Promise<void>,
    getExcludedPois: () => ipcRenderer.invoke('OfflineMap.getExcludedPois') as Promise<import('internal-api').ExcludedPoi[]>,
    removeExcludedPoi: (input: import('internal-api').ExcludedPoi) => ipcRenderer.invoke('OfflineMap.removeExcludedPoi', input) as Promise<void>,
    exportExcludedPois: () => ipcRenderer.invoke('OfflineMap.exportExcludedPois') as Promise<{ success: boolean; count: number }>,
    importExcludedPois: () => ipcRenderer.invoke('OfflineMap.importExcludedPois') as Promise<{ success: boolean; imported: number; total: number }>,
    getMaps: () => ipcRenderer.invoke('OfflineMap.getMaps'),
    checkFiles: () => ipcRenderer.invoke('OfflineMap.checkFiles'),
    checkForUpdates: () => ipcRenderer.invoke('OfflineMap.checkForUpdates'),
    removeFile: (id: string) => ipcRenderer.invoke('OfflineMap.removeFile', id),
    setEnabled: (id: string, enabled: boolean) => ipcRenderer.invoke('OfflineMap.setEnabled', id, enabled),
    setEnabledBatch: (updates: Array<{ id: string; enabled: boolean }>) => ipcRenderer.invoke('OfflineMap.setEnabledBatch', updates),
    setAllEnabled: (enabled: boolean) => ipcRenderer.invoke('OfflineMap.setAllEnabled', enabled),
    getStatus: () => ipcRenderer.invoke('OfflineMap.getStatus'),
    selectForCoordinates: (latitude: number, longitude: number) => ipcRenderer.invoke('OfflineMap.selectForCoordinates', latitude, longitude)
  },

  MapOverlayWindow: {
    open: (latitude: number | null, longitude: number | null, bearing?: number, imagePath?: string | null) => ipcRenderer.invoke('MapOverlayWindow.open', latitude, longitude, bearing, imagePath),
    close: () => ipcRenderer.invoke('MapOverlayWindow.close'),
    isOpen: () => ipcRenderer.invoke('MapOverlayWindow.isOpen'),
    focus: () => ipcRenderer.invoke('MapOverlayWindow.focus'),
    setAlwaysOnTop: (enabled: boolean) => ipcRenderer.invoke('MapOverlayWindow.setAlwaysOnTop', enabled),
    getBounds: () => ipcRenderer.invoke('MapOverlayWindow.getBounds') as Promise<{ x: number; y: number; width: number; height: number } | null>,
    setBounds: (bounds: { x: number; y: number; width: number; height: number }) => ipcRenderer.invoke('MapOverlayWindow.setBounds', bounds),
    onStateChanged: (callback: (open: boolean) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, open: boolean): void => callback(open);
      ipcRenderer.on('MapOverlayWindow.stateChanged', listener);
      return () => ipcRenderer.removeListener('MapOverlayWindow.stateChanged', listener);
    }
  },

  MapWindow: {
    getZoom: () => ipcRenderer.invoke('MapWindow.getZoom') as Promise<number>,
    setZoom: (zoom: number) => ipcRenderer.invoke('MapWindow.setZoom', zoom) as Promise<void>,
    open: (latitude: number | null, longitude: number | null, bearing?: number, imagePath?: string | null, folderPath?: string | null, recursive?: boolean, focusWindow?: boolean) => ipcRenderer.invoke('MapWindow.open', latitude, longitude, bearing, imagePath, folderPath, recursive, focusWindow),
    getLocation: () => ipcRenderer.invoke('MapWindow.getLocation') as Promise<{ latitude: number | null; longitude: number | null; bearing: number | null; imagePath: string | null; folderPath: string | null; recursive: boolean }>,
    getImagePreview: (imagePath: string) => ipcRenderer.invoke('MapWindow.getImagePreview', imagePath) as Promise<string | null>,
    close: () => ipcRenderer.invoke('MapWindow.close'),
    isOpen: () => ipcRenderer.invoke('MapWindow.isOpen'),
    focus: () => ipcRenderer.invoke('MapWindow.focus'),
    setAlwaysOnTop: (enabled: boolean) => ipcRenderer.invoke('MapWindow.setAlwaysOnTop', enabled),
    selectImage: (path: string) => ipcRenderer.invoke('MapWindow.selectImage', path),
    openHelpDocument: (fileName: string) => ipcRenderer.invoke('MapWindow.openHelpDocument', fileName),
    onHelpDocument: callback => {
      const listener = (_event: Electron.IpcRendererEvent, fileName: string): void => {
        if (typeof fileName === 'string') callback(fileName);
      };
      ipcRenderer.on('MapWindow.openHelpDocument', listener);
      return () => ipcRenderer.removeListener('MapWindow.openHelpDocument', listener);
    },
    onImageSelected: (callback: (path: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, path: string): void => callback(path);
      ipcRenderer.on('MapWindow.imageSelected', listener);
      return () => ipcRenderer.removeListener('MapWindow.imageSelected', listener);
    },
    onStateChanged: (callback: (open: boolean) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, open: boolean): void => callback(open);
      ipcRenderer.on('MapWindow.stateChanged', listener);
      return () => ipcRenderer.removeListener('MapWindow.stateChanged', listener);
    },
    onLocationChanged: (callback: (location: { latitude: number | null; longitude: number | null; bearing?: number | null; imagePath?: string | null; folderPath?: string | null; recursive?: boolean }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, location: { latitude: number | null; longitude: number | null; bearing?: number | null; imagePath?: string | null; folderPath?: string | null; recursive?: boolean }): void => callback(location);
      ipcRenderer.on('MapWindow.locationChanged', listener);
      return () => ipcRenderer.removeListener('MapWindow.locationChanged', listener);
    }
  },

  GarminImg: {
    getStatus: () => ipcRenderer.invoke('GarminImg.getStatus'),
    open: (mapPaths: string[]) => ipcRenderer.invoke('GarminImg.open', mapPaths),
    renderTile: (z: number, x: number, y: number, tileSize?: 256 | 1024, displayDensity?: number) => ipcRenderer.invoke('GarminImg.renderTile', z, x, y, tileSize, displayDensity),
    close: () => ipcRenderer.invoke('GarminImg.close'),
    shutdown: () => ipcRenderer.invoke('GarminImg.shutdown')
  },

  CapturePreviewWindow: {
    open: () => ipcRenderer.invoke('CapturePreviewWindow.open'),
    close: () => ipcRenderer.invoke('CapturePreviewWindow.close'),
    isOpen: () => ipcRenderer.invoke('CapturePreviewWindow.isOpen'),
    getFrame: () => ipcRenderer.invoke('CapturePreviewWindow.getFrame'),
    onStateChanged: (callback: (open: boolean) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, open: boolean): void => callback(open);
      ipcRenderer.on('CapturePreviewWindow.stateChanged', listener);
      return () => ipcRenderer.removeListener('CapturePreviewWindow.stateChanged', listener);
    },
    onFrameChanged: (callback: (frame: { width: number; height: number; pixels: Uint16Array }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, frame: { width: number; height: number; pixels: Uint16Array }): void => callback(frame);
      ipcRenderer.on('CapturePreviewWindow.frameChanged', listener);
      return () => ipcRenderer.removeListener('CapturePreviewWindow.frameChanged', listener);
    }
  },

  Capture: {
    listSources: () => ipcRenderer.invoke('Capture.listSources'),
    chooseFolder: (initialPath?: string) => ipcRenderer.invoke('Capture.chooseFolder', initialPath),
    preview: target => ipcRenderer.invoke('Capture.preview', target),
    capture: (target, folder: string, format?: 'exr' | 'jxr' | 'uhdr' | 'clipboard', gammaCorrection?: number, encoderQuality?: number, previewFrame?: import('internal-api').CapturePreview) => ipcRenderer.invoke('Capture.capture', target, folder, format, gammaCorrection, encoderQuality, previewFrame),
    copyPreviewToClipboard: (pngData: Uint8Array, playFeedback = true, rectangleSelectionFeedback = false) => ipcRenderer.invoke('Capture.copyPreviewToClipboard', pngData, playFeedback, rectangleSelectionFeedback),
    copyRectangleToClipboard: (playFeedback = false) => ipcRenderer.invoke('Capture.copyRectangleToClipboard', playFeedback),
    cancelRectangleSelection: () => ipcRenderer.invoke('Capture.cancelRectangleSelection'),
    getGlobalShortcutStatus: () => ipcRenderer.invoke('Capture.getGlobalShortcutStatus'),
    onGlobalShortcutStatusChanged: (callback: (statuses: import('internal-api').GlobalShortcutStatus[]) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, statuses: import('internal-api').GlobalShortcutStatus[]): void => callback(statuses);
      ipcRenderer.on('Capture.globalShortcutStatusChanged', listener);
      return () => ipcRenderer.removeListener('Capture.globalShortcutStatusChanged', listener);
    },
    onTopWindowClipboardHotkey: (callback: () => void) => {
      const listener = (): void => callback();
      ipcRenderer.on('Capture.topWindowClipboardHotkey', listener);
      return () => ipcRenderer.removeListener('Capture.topWindowClipboardHotkey', listener);
    },
    onRectangleClipboardHotkey: (callback: () => void) => {
      const listener = (): void => callback();
      ipcRenderer.on('Capture.rectangleClipboardHotkey', listener);
      return () => ipcRenderer.removeListener('Capture.rectangleClipboardHotkey', listener);
    },
    notifyPreviewRendererReady: () => ipcRenderer.send('CapturePreviewWindow.rendererReady')
  },

  // TODO: Deprecated methods, should be moved into a handler class in the future
  openFolder: () => ipcRenderer.invoke('openFolder'),
  openFile: () => ipcRenderer.invoke('openFile'),
  openFileFromArgs: (fileName: string) => ipcRenderer.invoke('openFileFromArgs', fileName),
  getPathForFile: (file: File) => webUtils.getPathForFile(file)
};

contextBridge.exposeInMainWorld('desktop', api);
