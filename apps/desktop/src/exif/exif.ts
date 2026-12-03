import { IpcMainInvokeEvent } from 'electron';
import { ExifTool } from 'exiftool-vendored';
import { open, readdir, stat } from 'node:fs/promises';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { ApiResponse, ExifTags, FixPhotoLocationsResult, MissingPhotoRecordsScanResult, supportedFileExtensions, formatOsDateTime } from 'internal-api';
import { Injector } from '../injector/injector';
import { IpcHandler } from '../app/decorators/ipc-handler';



type NodeDirectoryEntry = import('node:fs').Dirent<string>;

type FastDirectoryEntry = {
  name: string;
  parentPath: string;
  isDirectory: boolean;
  attributes: number;
  length: number;
  birthtimeMs: number;
  mtimeMs: number;
};

type FastReaddir = (directory: string, recursive: boolean) => Promise<Iterable<FastDirectoryEntry>>;

let fastReaddir: FastReaddir | null | undefined;
let fastReaddirWarningLogged = false;

const getFastReaddir = (): FastReaddir | null => {
  if (process.platform !== 'win32') return null;
  if (fastReaddir !== undefined) return fastReaddir;
  try {
    const nodeModule = process.getBuiltinModule('node:module') as typeof import('node:module') | undefined;
    if (!nodeModule) throw new Error('Node.js module API is unavailable.');
    const requireFromDesktop = nodeModule.createRequire(join(__dirname, 'package.json'));
    const nativeModule = requireFromDesktop('node-windows-readdir-fast') as { readdirFast?: FastReaddir };
    fastReaddir = typeof nativeModule.readdirFast === 'function' ? nativeModule.readdirFast : null;
    if (!fastReaddir) throw new Error('The native module does not export readdirFast.');
  } catch (error) {
    fastReaddir = null;
    if (!fastReaddirWarningLogged) {
      fastReaddirWarningLogged = true;
      console.warn('[Exif] Native fast directory enumeration unavailable; using readdir/stat fallback:', error);
    }
  }
  return fastReaddir;
};

export class Exif {
  private readonly cancelledLocationFixes = new Set<string>();
  private missingPhotoRecordsScanInProgress = false;
  private missingPhotoRecordsScanCancelled = false;
  private readonly exifTool = new ExifTool();

  @IpcHandler({ name: 'Exif.read' })
  readonly read = async (_: IpcMainInvokeEvent, path: string): Promise<ApiResponse<ExifTags>> => {
    try {
      const tags = await this.exifTool.read(path);

      if (/\.jpe?g$/i.test(path) && await this.hasUltraHdrGainMap(path)) {
        (tags as ExifTags & { HDRGainMap?: boolean }).HDRGainMap = true;
      }

      return { success: true, data: tags };
    } catch (e) {
      return { success: false, errorMessage: e.message };
    }
  };

  @IpcHandler({ name: 'Exif.refreshGpsMetadata' })
  readonly refreshGpsMetadata = async (_: IpcMainInvokeEvent, path: string): Promise<ApiResponse<{ latitude: number | null; longitude: number | null }>> => {
    try {
      if (typeof path !== 'string' || !path.trim()) throw new Error('A valid image path is required.');
      const injector = Injector.getInstance();
      const cacheManager = injector.inject('CacheManager');
      const existingRecord = await cacheManager.getPhotoDatabaseRecord(undefined as never, path);
      const gps = await this.readPhotoMetadata(path, true);
      const hasCoordinates = gps.latitude !== null && gps.longitude !== null;
      const expectedGpsCheckStatus = hasCoordinates ? 1 : 2;
      const databaseMatchesFile = !!existingRecord
        && Number(existingRecord.gps_check_status ?? 0) === expectedGpsCheckStatus
        && existingRecord.gps_checked_at != null
        && (existingRecord.latitude ?? null) === gps.latitude
        && (existingRecord.longitude ?? null) === gps.longitude
        && (existingRecord.altitude_m ?? null) === (hasCoordinates ? gps.altitudeM : null)
        && (existingRecord.direction_deg ?? null) === (hasCoordinates ? gps.directionDeg : null)
        && (existingRecord.coordinate_source_id ?? null) === (hasCoordinates ? gps.coordinateSourceId : null)
        && Number(existingRecord.gps_manually_corrected ?? 0) === (gps.gpsManuallyCorrected && hasCoordinates ? 1 : 0)
        && (hasCoordinates || (
          existingRecord.location_name_id == null
          && existingRecord.location_lookup_error == null
          && existingRecord.location_lookup_attempted_at == null
        ));
      if (!databaseMatchesFile) {
        await cacheManager.updatePhotoMetadata(path, Number(existingRecord?.is_hdr) === 1, gps);
      }
      return { success: true, data: { latitude: gps.latitude, longitude: gps.longitude } };
    } catch (error) {
      return { success: false, errorMessage: error instanceof Error ? error.message : String(error) };
    }
  };

  @IpcHandler({ name: 'Exif.cancelScanMissingPhotoRecords' })
  readonly cancelScanMissingPhotoRecords = (): void => {
    if (this.missingPhotoRecordsScanInProgress) this.missingPhotoRecordsScanCancelled = true;
  };

  @IpcHandler({ name: 'Exif.scanMissingPhotoRecords' })
  readonly scanMissingPhotoRecords = async (
    event: IpcMainInvokeEvent, requestedRoots: string[], dryRun: boolean, recursive: boolean
  ): Promise<ApiResponse<MissingPhotoRecordsScanResult>> => {
    if (this.missingPhotoRecordsScanInProgress) {
      return { success: false, errorMessage: 'A database consistency scan is already running.' };
    }
    this.missingPhotoRecordsScanInProgress = true;
    this.missingPhotoRecordsScanCancelled = false;
    let releaseSqlTraceSuppression: (() => void) | null = null;
    try {
      if (!Array.isArray(requestedRoots) || requestedRoots.length === 0
        || requestedRoots.some(root => typeof root !== 'string' || !root.trim())) {
        throw new Error('Provide one or more valid photo-folder roots.');
      }
      if (typeof dryRun !== 'boolean') throw new Error('The dry-run flag must be explicitly true or false.');
      if (typeof recursive !== 'boolean') throw new Error('The recursive flag must be explicitly true or false.');

      const candidates = [...new Set(requestedRoots.map(root => resolve(root)))].sort((a, b) => a.length - b.length);
      const roots: string[] = [];
      for (const candidate of candidates) {
        if (!roots.some(parent => {
          const childPath = relative(parent, candidate);
          return childPath === '' || (!childPath.startsWith('..') && !isAbsolute(childPath));
        })) roots.push(candidate);
      }
      roots.sort();
      for (const root of roots) {
        if (!/^[a-z]:\\/i.test(root)) throw new Error(`Only local drive folders are supported: ${root}`);
        const rootStats = await stat(root);
        if (!rootStats.isDirectory()) throw new Error(`The selected path is not a folder: ${root}`);
      }

      const databaseKeys = [...new Set(roots.map(root => root.slice(0, 2).toUpperCase()))].sort();
      const cacheManager = Injector.getInstance().inject('CacheManager');
      releaseSqlTraceSuppression = cacheManager.suppressSqlTraceForBulkOperation();
      const result: MissingPhotoRecordsScanResult = {
        cancelled: false, dryRun, recursive, scannedFiles: 0, alreadyInDatabase: 0, missingRecords: 0,
        imageFiles: 0, unsupportedFiles: 0, dimensionsFound: 0, gpsFound: 0, withoutGps: 0, createdRecords: 0,
        updatedRecords: 0, removedRecords: 0, metadataRecordsChecked: 0,
        metadataRecordsUpdated: 0, metadataMissing: { dimensions: 0, exifGpsCoordinates: 0, xmpGpsCoordinates: 0, exifGpsAltitude: 0, xmpGpsAltitude: 0, exifGpsDateTime: 0, xmpGpsDateTime: 0, exifGpsDirection: 0, xmpGpsDirection: 0, captureDateTime: 0 }, fileChangedSkipped: 0, errors: 0,
        databaseKeys, roots
      };

      // Every regular file is registered, including unsupported formats. EXIF/XMP
      // completion is attempted only for image formats supported by LumaScope.
      // OHSP is a custom spectral container without an EXIF/XMP block.
      const imageExtensions = new Set(supportedFileExtensions);
      const metadataReadableExtensions = new Set(supportedFileExtensions.filter(extension => extension !== 'ohsp'));
      const nativeReadDirectory = getFastReaddir();
      let nativeDirectories = 0;
      let fallbackDirectories = 0;
      let totalFilesEnumerated = 0;
      let filesChecked = 0;
      let lastFilesCheckedProgress = 0;
      const scanStartedAt = Date.now();
      let totalIssues = 0;
      let timestampMismatchCount = 0;
      const fieldUpdateCounts: Record<string, number> = {};
      let lastMetadataProgress = 0;
      const sendScanProgress = (
        phase: 'files' | 'metadata',
        processed: number,
        currentPath: string | null,
        root: string
      ): void => {
        try {
          event.sender.send('Exif.scanMissingPhotoRecordsProgress', {
            phase,
            processed,
            filesFound: totalFilesEnumerated,
            metadataChecked: result.metadataRecordsChecked,
            filesChecked,
            completionPercent: phase === 'metadata' && totalFilesEnumerated > 0
              ? Math.min(100, filesChecked / totalFilesEnumerated * 100)
              : null,
            elapsedMs: Date.now() - scanStartedAt,
            currentPath,
            root,
            totalIssues,
            timestampMismatchCount,
            fieldUpdateCounts: { ...fieldUpdateCounts }
          });
        } catch { /* The requesting window may have closed. */ }
      };
      const sendMetadataProgressIfDue = (path: string | null, root: string): void => {
        if (result.metadataRecordsChecked - lastMetadataProgress < 1000) return;
        lastMetadataProgress = result.metadataRecordsChecked;
        sendScanProgress('metadata', result.metadataRecordsChecked, path, root);
      };

      sendScanProgress('files', 0, null, roots[0] ?? '');

      for (const root of roots) {
        const files: Array<{ path: string; size: number; modifiedAt: number }> = [];
        const pendingDirectories = [root];
        let rootErrors = 0;
        let entriesProcessed = 0;

        while (pendingDirectories.length > 0 && !this.missingPhotoRecordsScanCancelled) {
          const directory = pendingDirectories.pop()!;
          let nativeEntries = false;
          let entries: Iterable<FastDirectoryEntry | NodeDirectoryEntry>;
          let enumerationStartedAt = performance.now();
          let enumerationMethod: 'native' | 'node-fallback' = 'node-fallback';
          if (nativeReadDirectory) {
            try {
              console.info('[PHOTO-DB-SCAN][DIR] Native enumeration START:', directory);
              enumerationStartedAt = performance.now();
              entries = await nativeReadDirectory(directory, false);
              const enumerationDurationMs = performance.now() - enumerationStartedAt;
              enumerationMethod = 'native';
              nativeEntries = true;
              nativeDirectories++;
              console.info('[PHOTO-DB-SCAN][DIR] Native enumeration DONE:', {
                durationMs: Number(enumerationDurationMs.toFixed(1)), directory
              });
            } catch (error) {
              console.warn('[Exif] Native directory enumeration failed; retrying with Node.js readdir:', {
                directory, error: error instanceof Error ? error.message : String(error)
              });
              enumerationStartedAt = performance.now();
              console.info('[PHOTO-DB-SCAN][DIR] Node readdir fallback START:', directory);
              entries = await readdir(directory, { withFileTypes: true });
              fallbackDirectories++;
              console.info('[PHOTO-DB-SCAN][DIR] Node readdir fallback DONE:', {
                durationMs: Number((performance.now() - enumerationStartedAt).toFixed(1)), directory
              });
            }
          } else {
            try {
              console.info('[PHOTO-DB-SCAN][DIR] Node readdir START:', directory);
              enumerationStartedAt = performance.now();
              entries = await readdir(directory, { withFileTypes: true });
              fallbackDirectories++;
              console.info('[PHOTO-DB-SCAN][DIR] Node readdir DONE:', {
                durationMs: Number((performance.now() - enumerationStartedAt).toFixed(1)), directory
              });
            } catch (error) {
              rootErrors++;
              result.errors++;
              console.warn('[Exif] Could not scan directory:', directory, error);
              continue;
            }
          }

          const processingStartedAt = performance.now();
          let directoryEntryCount = 0;
          const childDirectories: string[] = [];
          for (const entry of entries) {
            directoryEntryCount++;
            if (this.missingPhotoRecordsScanCancelled) break;
            entriesProcessed++;
            if (entriesProcessed % 1000 === 0) {
              console.info('[Exif] Database consistency scan progress:', {
                root, entriesProcessed, filesFound: totalFilesEnumerated, nativeDirectories, fallbackDirectories, errors: result.errors
              });
              await yieldToEventLoop();
            }
            const name = entry.name;
            if (nativeEntries) {
              const nativeEntry = entry as FastDirectoryEntry;
              // Do not follow junctions, symbolic links or other Windows reparse points.
              if ((nativeEntry.attributes & 0x400) !== 0) continue;
              if (nativeEntry.isDirectory) {
                if (!['.cache', '.thumbnails'].includes(name.toLowerCase())) {
                  childDirectories.push(join(directory, name));
                }
                continue;
              }
              if (!Number.isSafeInteger(nativeEntry.length) || nativeEntry.length < 0
                || !Number.isFinite(nativeEntry.mtimeMs) || nativeEntry.mtimeMs < 0) {
                rootErrors++;
                result.errors++;
                continue;
              }
              const filePath = join(directory, name);
              files.push({
                path: filePath,
                size: nativeEntry.length,
                modifiedAt: nativeEntry.mtimeMs
              });
              totalFilesEnumerated++;
              if (totalFilesEnumerated % 1000 === 0) {
                sendScanProgress('files', totalFilesEnumerated, filePath, root);
                await yieldToEventLoop();
              }
              continue;
            }

            const dirent = entry as import('node:fs').Dirent;
            if (dirent.isSymbolicLink()) continue;
            if (dirent.isDirectory()) {
              if (!['.cache', '.thumbnails'].includes(name.toLowerCase())) {
                childDirectories.push(join(directory, name));
              }
              continue;
            }
            if (!dirent.isFile()) continue;
            try {
              const filePath = join(directory, name);
              const metadata = await stat(filePath);
              if (metadata.isFile()) {
                files.push({ path: filePath, size: Number(metadata.size), modifiedAt: Number(metadata.mtimeMs) });
                totalFilesEnumerated++;
                if (totalFilesEnumerated % 1000 === 0) {
                  sendScanProgress('files', totalFilesEnumerated, filePath, root);
                  await yieldToEventLoop();
                }
              }
            } catch (error) {
              rootErrors++;
              result.errors++;
              console.warn('[Exif] Could not read file metadata:', join(directory, name), error);
            }
          }

          if (recursive) {
            for (const childDirectory of childDirectories) pendingDirectories.push(childDirectory);
          }
          const processingDurationMs = performance.now() - processingStartedAt;
          const enumerationDurationMs = performance.now() - enumerationStartedAt;
          console.info('[PHOTO-DB-SCAN][DIR] Processing DONE:', {
            directory, method: enumerationMethod, entries: directoryEntryCount,
            filesCollected: files.length, childDirectories: childDirectories.length,
            processingMs: Number(processingDurationMs.toFixed(1)),
            enumerationMs: Number(enumerationDurationMs.toFixed(1)),
            totalDirectoryMs: Number((performance.now() - processingStartedAt + enumerationDurationMs).toFixed(1))
          });
        }

        if (this.missingPhotoRecordsScanCancelled) {
          result.cancelled = true;
          break; // Do not reconcile a root from an incomplete filesystem snapshot.
        }
        result.scannedFiles += files.length;
        const supportedImageCount = files.reduce((count, file) => count + (imageExtensions.has(extname(file.path).slice(1).toLowerCase()) ? 1 : 0), 0);
        result.imageFiles += supportedImageCount;
        result.unsupportedFiles += files.length - supportedImageCount;
        // Never delete database rows based on a partial scan. An inaccessible subfolder
        // makes the root snapshot incomplete, so leave that root's database untouched.
        if (rootErrors > 0) {
          // The directory entries were checked, but reconciliation/metadata work
          // is skipped because the filesystem snapshot is incomplete.
          filesChecked += files.length;
          sendScanProgress('files', totalFilesEnumerated, null, root);
          console.warn('[Exif] Skipping database reconciliation for an incomplete root:', {
            root, files: files.length, errors: rootErrors
          });
          continue;
        }

        const syncStartedAt = performance.now();
        const sync = await cacheManager.synchronizePhotoRecordsFromDisk(
          undefined as never, root, files, recursive, dryRun
        );
        const syncDurationMs = performance.now() - syncStartedAt;
        if (syncDurationMs >= 1000) {
          console.info('[PHOTO-DB-SCAN] Database reconciliation duration:', {
            durationMs: Number(syncDurationMs.toFixed(1)), files: files.length,
            databaseAdded: sync.added, databaseUpdated: sync.updated, databaseRemoved: sync.removed
          });
        }
        result.missingRecords += sync.added;
        result.alreadyInDatabase += sync.unchanged + sync.updated;
        result.updatedRecords += sync.updated;
        result.removedRecords += sync.removed;
        if (!dryRun) result.createdRecords += sync.added;

        // Build the lookup incrementally. A single Array.map + Map construction for
        // a large photo collection can block the Electron main event loop.
        const filesByPath = new Map<string, typeof files[number]>();
        for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
          const file = files[fileIndex];
          filesByPath.set(file.path.toLocaleLowerCase(), file);
          if ((fileIndex + 1) % 5000 === 0) await yieldToEventLoop();
        }
        const pendingMetadataUpdates: Array<{
          path: string;
          modifiedAt: number;
          gps: Awaited<ReturnType<Exif['readPhotoMetadata']>>;
        }> = [];
        const flushMetadataUpdates = async (): Promise<void> => {
          if (!pendingMetadataUpdates.length) return;
          const batch = pendingMetadataUpdates.splice(0, pendingMetadataUpdates.length);
          try {
            await cacheManager.updatePhotoMetadataForScanBatch(batch);
            result.metadataRecordsUpdated += batch.length;
            result.dimensionsFound += batch.filter(update =>
              update.gps.width !== null && update.gps.width > 0
              && update.gps.height !== null && update.gps.height > 0
            ).length;
          } catch (error) {
            result.errors += batch.length;
            console.error('[Exif] Could not commit photo metadata batch:', {
              count: batch.length, error: error instanceof Error ? error.message : String(error)
            });
          }
        };
        // Files not listed in metadataPaths have already been checked and do not
        // require an EXIF/XMP read. Count them as completed audit work as well.
        filesChecked += Math.max(0, files.length - sync.metadataPaths.length);
        sendScanProgress('metadata', result.metadataRecordsChecked, sync.metadataPaths[0] ?? null, root);
        for (let metadataIndex = 0; metadataIndex < sync.metadataPaths.length; metadataIndex++) {
          const path = sync.metadataPaths[metadataIndex];
          if (this.missingPhotoRecordsScanCancelled) {
            result.cancelled = true;
            break;
          }
          filesChecked++;
          if (filesChecked - lastFilesCheckedProgress >= 1000) {
            lastFilesCheckedProgress = filesChecked;
            sendScanProgress('metadata', filesChecked, path, root);
          }
          // SQLite statements are synchronous even when their wrappers return
          // promises. Yield frequently enough to keep Electron IPC responsive.
          if (filesChecked % 50 === 0) await yieldToEventLoop();
          const file = filesByPath.get(path.toLocaleLowerCase());
          if (!file) {
            sendMetadataProgressIfDue(path, root);
            continue;
          }
          const extension = extname(path).slice(1).toLowerCase();
          result.metadataRecordsChecked++;

          try {
            const beforeRead = await stat(path);
            if (!beforeRead.isFile() || beforeRead.size !== file.size
              || Math.abs(beforeRead.mtimeMs - file.modifiedAt) > 0.01) {
              result.fileChangedSkipped++;
              sendMetadataProgressIfDue(path, root);
              continue;
            }
            if (!metadataReadableExtensions.has(extension)) {
              const afterRead = await stat(path);
              if (!afterRead.isFile() || afterRead.size !== file.size
                || Math.abs(afterRead.mtimeMs - file.modifiedAt) > 0.01) {
                result.fileChangedSkipped++;
                sendMetadataProgressIfDue(path, root);
              continue;
              }
              if (!dryRun) await cacheManager.markPhotoMetadataChecked(undefined as never, path);
              sendMetadataProgressIfDue(path, root);
              continue;
            }

            const metadataReadStartedAt = performance.now();
            const gps = await this.readPhotoMetadata(path, true);
            const metadataReadDurationMs = performance.now() - metadataReadStartedAt;
            if (metadataReadDurationMs >= 1000) {
              console.info('[PHOTO-DB-SCAN] Slow metadata read:', {
                durationMs: Number(metadataReadDurationMs.toFixed(1)), path
              });
            }
            const existingRecord = sync.metadataRecords[metadataIndex] ?? null;
            const fileTimestamp = gps.gpsTimestamp ?? Math.floor(file.modifiedAt / 1000);
            const recordChange = sync.recordChanges[path.toLocaleLowerCase()];
            const previousGpsTimestamp = recordChange?.previousGpsTimestamp;
            const databaseTimestamp = previousGpsTimestamp ?? (existingRecord?.gps_timestamp == null ? null : Number(existingRecord.gps_timestamp));
            const databaseModifiedAt = recordChange?.previousModifiedAt
              ?? (existingRecord?.modified_at == null ? null : Number(existingRecord.modified_at));
            const filesystemModifiedAt = file.modifiedAt;
            const fileSizeMismatch = recordChange?.fields.includes('file_size') ?? false;
            const modifiedAtDifferenceSeconds = recordChange?.fields.includes('modified_at') && databaseModifiedAt !== null
              ? Math.abs(databaseModifiedAt - filesystemModifiedAt) / 1000 : null;
            const databaseTimestampDifference = databaseTimestamp !== null && fileTimestamp !== null
              && Number.isFinite(databaseTimestamp) && Number.isFinite(fileTimestamp)
              ? Math.abs(databaseTimestamp - fileTimestamp) : null;
            const timestampMismatchDetails: string[] = [];
            if (modifiedAtDifferenceSeconds !== null && modifiedAtDifferenceSeconds > 0.00001) {
              timestampMismatchDetails.push(`Database modified_at differs from filesystem modified time by ${(modifiedAtDifferenceSeconds * 1000).toFixed(2)} ms`);
            }
            if (databaseTimestampDifference !== null && databaseTimestampDifference > 1) {
              timestampMismatchDetails.push(`Database gps_timestamp differs from selected file timestamp by ${databaseTimestampDifference.toFixed(1)} s`);
            }
            for (const candidate of gps.gpsTimestampCandidates) {
              if (candidate.timestamp === null || fileTimestamp === null) continue;
              const difference = Math.abs(candidate.timestamp - fileTimestamp);
              if (difference > 1) {
                timestampMismatchDetails.push(`${candidate.tag} differs from selected timestamp by ${difference.toFixed(1)} s`);
              }
            }
            const timestampMismatch = timestampMismatchDetails.length > 0;
            const hasCoordinates = gps.latitude !== null && gps.longitude !== null;
            const expectedLatitude = hasCoordinates ? gps.latitude : null;
            const expectedLongitude = hasCoordinates ? gps.longitude : null;
            const coordinatesChanged = (existingRecord?.latitude ?? null) !== expectedLatitude
              || (existingRecord?.longitude ?? null) !== expectedLongitude;
            const expectedManualCorrection = gps.gpsManuallyCorrected && hasCoordinates ? 1 : 0;
            const manualCorrectionTimestampNeedsUpdate = expectedManualCorrection === 0
              ? existingRecord?.gps_manual_corrected_at != null
              : Number(existingRecord?.gps_manually_corrected ?? 0) !== 1 || existingRecord?.gps_manual_corrected_at == null;
            const expectedFields: Array<[string, number | null]> = [
              ['latitude', expectedLatitude],
              ['longitude', expectedLongitude],
              ['altitude_m', gps.altitudeM],
              ['gps_timestamp', fileTimestamp],
              ['modified_at', filesystemModifiedAt],
              ['file_size', file.size],
              ['direction_deg', gps.directionDeg],
              ['coordinate_source_id', hasCoordinates ? gps.coordinateSourceId : null],
              ['gps_manually_corrected', expectedManualCorrection],
              ...(gps.width !== null && gps.width > 0 && gps.height !== null && gps.height > 0
                ? [['width', Math.round(gps.width)] as [string, number], ['height', Math.round(gps.height)] as [string, number]]
                : []),
              ['metadata_checked', 1]
            ];
            const fieldsToUpdate = [...new Set([
              ...(recordChange?.fields ?? []),
              ...expectedFields
                .filter(([field, expected]) => {
                  const current = existingRecord?.[field] ?? null;
                  if (expected === null) return current !== null;
                  return current === null || !Number.isFinite(Number(current)) || Math.abs(Number(current) - expected) > 0.01;
                })
                .map(([field]) => field),
              ...(manualCorrectionTimestampNeedsUpdate ? ['gps_manual_corrected_at'] : []),
              ...(!hasCoordinates || coordinatesChanged
                ? ['location_name_id', 'location_lookup_error', 'location_lookup_attempted_at']
                    .filter(field => existingRecord?.[field] != null)
                : [])
            ])];
            const missingMetadata = Object.entries(gps.metadataPresence)
              .filter(([, present]) => !present)
              .map(([field]) => field);
            const issue = {
              path,
              databaseTimestamp,
              fileTimestamp,
              databaseModifiedAt,
              filesystemModifiedAt,
              fileSizeMismatch,
              timestampDifferenceSeconds: databaseTimestampDifference,
              timestampMismatch,
              timestampMismatchDetails,
              timestampCandidates: gps.gpsTimestampCandidates,
              fieldsToUpdate,
              missingMetadata
            };
            const afterRead = await stat(path);
            if (!afterRead.isFile() || afterRead.size !== file.size
              || Math.abs(afterRead.mtimeMs - file.modifiedAt) > 0.01) {
              result.fileChangedSkipped++;
              sendMetadataProgressIfDue(path, root);
              continue;
            }

            if (gps.latitude !== null && gps.longitude !== null) result.gpsFound++;
            else result.withoutGps++;
            if (gps.width === null || gps.width <= 0 || gps.height === null || gps.height <= 0) result.metadataMissing.dimensions++;
            if (timestampMismatch || fieldsToUpdate.length > 0) {
              totalIssues++;
              if (timestampMismatch) timestampMismatchCount++;
              for (const field of fieldsToUpdate) fieldUpdateCounts[field] = (fieldUpdateCounts[field] ?? 0) + 1;
            }
            const missingMetadataKeys: Array<keyof typeof gps.metadataPresence> = [
              'exifGpsCoordinates', 'xmpGpsCoordinates', 'exifGpsAltitude', 'xmpGpsAltitude',
              'exifGpsDateTime', 'xmpGpsDateTime', 'exifGpsDirection', 'xmpGpsDirection', 'captureDateTime'
            ];
            for (const key of missingMetadataKeys) if (!gps.metadataPresence[key]) result.metadataMissing[key]++;

            if (!dryRun && gps.gpsMetadataRead) {
              pendingMetadataUpdates.push({ path, modifiedAt: file.modifiedAt, gps });
              // SQLite transactions run on the dedicated database worker thread.
              if (pendingMetadataUpdates.length >= 50) {
                await flushMetadataUpdates();
              }
            } else if (dryRun && gps.width !== null && gps.width > 0 && gps.height !== null && gps.height > 0) {
              result.dimensionsFound++;
            }
            sendMetadataProgressIfDue(path, root);
          } catch (error) {
            result.errors++;
            console.warn('[Exif] Could not refresh photo metadata:', path, error);
          }
        }
        await flushMetadataUpdates();
      }

      result.cancelled ||= this.missingPhotoRecordsScanCancelled;
      filesChecked = Math.min(filesChecked, totalFilesEnumerated);
      sendScanProgress('metadata', result.metadataRecordsChecked, null, roots[roots.length - 1]);
      console.info('[Exif] Database consistency scan complete:', {
        ...result, nativeDirectories, fallbackDirectories
      });
      return { success: true, data: result };
    } catch (error) {
      return { success: false, errorMessage: error instanceof Error ? error.message : String(error) };
    } finally {
      releaseSqlTraceSuppression?.();
      this.missingPhotoRecordsScanInProgress = false;
      this.missingPhotoRecordsScanCancelled = false;
    }
  };

  @IpcHandler({ name: 'Exif.writeGpsPosition' })
  readonly writeGpsPosition = async (
    _: IpcMainInvokeEvent, path: string, latitude: number, longitude: number
  ): Promise<ApiResponse<undefined>> => {
    try {
      if (!path || !Number.isFinite(latitude) || latitude < -90 || latitude > 90
        || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
        throw new Error('A valid image path and GPS coordinate pair are required.');
      }
      await this.exifTool.write(path, {
        GPSLatitude: Math.abs(latitude),
        GPSLatitudeRef: latitude < 0 ? 'South' : 'North',
        GPSLongitude: Math.abs(longitude),
        GPSLongitudeRef: longitude < 0 ? 'West' : 'East',
        GPSProcessingMethod: 'LumaScope manual correction'
      });

      // Verify the provenance marker from the file before reporting a successful correction.
      const gps = await this.readPhotoMetadata(path, true);
      if (!gps.gpsManuallyCorrected) {
        throw new Error('The GPS position was written, but the EXIF manual-correction marker could not be verified.');
      }

      // Keep the Browse tab's database-backed GPS data in sync immediately.
      // A successful manual correction requires both the file marker and DB flag.
      const injector = Injector.getInstance();
      const cacheManager = injector.inject('CacheManager');
      const existingRecord = await cacheManager.getPhotoDatabaseRecord(undefined as never, path);
      await cacheManager.updatePhotoMetadata(path, Number(existingRecord?.is_hdr) === 1, gps);

      return { success: true, data: undefined };
    } catch (error) {
      return { success: false, errorMessage: error instanceof Error ? error.message : String(error) };
    }
  };

  @IpcHandler({ name: 'Exif.removeGpsMetadata' })
  readonly removeGpsMetadata = async (_: IpcMainInvokeEvent, path: string): Promise<ApiResponse<undefined>> => {
    try {
      if (typeof path !== 'string' || !path.trim()) throw new Error('A valid image path is required.');
      await this.exifTool.write(path, {
        GPSLatitude: null, GPSLatitudeRef: null, GPSLongitude: null, GPSLongitudeRef: null,
        GPSAltitude: null, GPSAltitudeRef: null, GPSDateStamp: null, GPSTimeStamp: null,
        GPSImgDirection: null, GPSImgDirectionRef: null, GPSProcessingMethod: null
      }, [
        '-XMP:GPSLatitude=', '-XMP:GPSLongitude=', '-XMP:GPSAltitude=',
        '-XMP:GPSImgDirection=', '-XMP:GPSDateTime='
      ]);

      const gps = await this.readPhotoMetadata(path, true);
      if (gps.latitude !== null || gps.longitude !== null) {
        throw new Error('GPS coordinates remain in the image file; the database was not changed.');
      }

      const injector = Injector.getInstance();
      const cacheManager = injector.inject('CacheManager');
      const existingRecord = await cacheManager.getPhotoDatabaseRecord(undefined as never, path);
      await cacheManager.updatePhotoMetadata(path, Number(existingRecord?.is_hdr) === 1, gps);
      return { success: true, data: undefined };
    } catch (error) {
      return { success: false, errorMessage: error instanceof Error ? error.message : String(error) };
    }
  };

  @IpcHandler({ name: 'Exif.cancelFixFolderLocations' })
  readonly cancelFixFolderLocations = (_event: IpcMainInvokeEvent, operationId: string): void => {
    if (typeof operationId === 'string' && operationId) this.cancelledLocationFixes.add(operationId);
  };

  @IpcHandler({ name: 'Exif.fixFolderLocations' })
  readonly fixFolderLocations = async (
    event: IpcMainInvokeEvent, folder: string, checkOnly: boolean, maxDifferenceSeconds = 120, operationId = '', requestedDatabaseKeys: string[] = []
  ): Promise<ApiResponse<FixPhotoLocationsResult>> => {
    if (operationId) this.cancelledLocationFixes.delete(operationId);
    try {
      if (!folder || typeof folder !== 'string') throw new Error('Select a valid photo folder first.');
      if (!Number.isFinite(maxDifferenceSeconds) || maxDifferenceSeconds < 0 || maxDifferenceSeconds > 86_400) {
        throw new Error('Maximum time difference must be between 0 and 1440 minutes.');
      }
      const startedAt = Date.now();
      const root = resolve(folder);
      const rootInfo = await stat(root);
      if (!rootInfo.isDirectory()) throw new Error('The selected path is not a folder.');
      const imageExtensions = new Set([
        '.jpg', '.jpeg', '.tif', '.tiff', '.heic', '.heif', '.png', '.webp',
        '.dng', '.cr2', '.cr3', '.nef', '.arw', '.orf', '.rw2', '.raf', '.raw'
      ]);
      const candidates: string[] = [];
      let totalFilesProcessed = 0;
      let totalFoldersProcessed = 0;
      const pending = [root];
      while (pending.length) {
        const directory = pending.pop()!;
        totalFoldersProcessed++;
        let entries;
        try { entries = await readdir(directory, { withFileTypes: true }); }
        catch { continue; }
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;
          const path = join(directory, entry.name);
          if (entry.isDirectory()) {
            if (!['.cache', '$RECYCLE.BIN', 'System Volume Information', 'node_modules', '.git'].includes(entry.name)) pending.push(path);
          } else if (entry.isFile()) {
            totalFilesProcessed++;
            if (imageExtensions.has(extname(entry.name).toLowerCase())) candidates.push(path);
          }
        }
      }

      const result: FixPhotoLocationsResult = {
        rootFolder: root,
        totalFilesProcessed,
        totalFoldersProcessed,
        elapsedMilliseconds: 0,
        scanned: 0, withGps: 0, withoutGps: 0, matched: 0, updated: 0, unmatched: 0,
        ignoredTooFar: 0, minDeviationSeconds: null, meanDeviationSeconds: null, maxDeviationSeconds: null, errors: 0,
        aborted: false,
        gpxFromTimestamp: null, gpxToTimestamp: null,
        photoFromTimestamp: null, photoToTimestamp: null,
        databaseKeys: []
      };
      const deviations: number[] = [];
      let lastProgressFolder = '';
      const sendProgress = (currentPhotoPath?: string): void => {
        const currentFolder = currentPhotoPath ? (relative(root, dirname(currentPhotoPath)) || '.') : '.';
        lastProgressFolder = currentFolder;
        try {
          event.sender.send('Exif.fixFolderLocationsProgress', {
            scanned: result.scanned, total: candidates.length,
            withGps: result.withGps, withoutGps: result.withoutGps, matched: result.matched,
            unmatched: result.unmatched, ignoredTooFar: result.ignoredTooFar,
            updated: result.updated, errors: result.errors,
            totalFilesProcessed: result.totalFilesProcessed, totalFoldersProcessed: result.totalFoldersProcessed,
            minDeviationSeconds: deviations.length ? Math.min(...deviations) : null,
            meanDeviationSeconds: deviations.length ? deviations.reduce((sum, value) => sum + value, 0) / deviations.length : null,
            maxDeviationSeconds: deviations.length ? Math.max(...deviations) : null,
            elapsedMilliseconds: Date.now() - startedAt,
            rootFolder: root, currentFolder,
            gpxFromTimestamp: result.gpxFromTimestamp, gpxToTimestamp: result.gpxToTimestamp,
            photoFromTimestamp: result.photoFromTimestamp, photoToTimestamp: result.photoToTimestamp,
            databaseKeys: result.databaseKeys
          });
        } catch { /* The requesting window may have closed. */ }
      };
      sendProgress();
      const injector = Injector.getInstance();
      const cacheManager = injector.inject('CacheManager');
      const rootDrive = root.slice(0, 2).toUpperCase();
      const databaseKeys = [...new Set([rootDrive, ...(Array.isArray(requestedDatabaseKeys) ? requestedDatabaseKeys : [])]
        .filter(key => typeof key === 'string' && /^[a-z]:$/i.test(key))
        .map(key => key.toUpperCase()))].sort((a, b) => a.localeCompare(b));
      const gpxDatabaseStats = await Promise.all(databaseKeys.map(async databaseKey => ({
        databaseKey,
        stats: await cacheManager.getGpxDatabaseStats(undefined as never, databaseKey)
      })));
      result.databaseKeys = databaseKeys;
      const gpxDatabaseRanges = await Promise.all(databaseKeys.map(databaseKey =>
        cacheManager.getGpxDatabaseTimeRange(undefined as never, databaseKey)
      ));
      const gpxTimestamps = gpxDatabaseRanges.flatMap(range =>
        [range.from, range.to].filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
      );
      result.gpxFromTimestamp = gpxTimestamps.length ? Math.min(...gpxTimestamps) : null;
      result.gpxToTimestamp = gpxTimestamps.length ? Math.max(...gpxTimestamps) : null;
      const hasTimestampedGpxData = gpxDatabaseStats.some(({ stats }) =>
        stats.files > 0 && stats.segments > 0 && stats.points > 0 && stats.timestampedPoints > 0
      );
      if (!hasTimestampedGpxData) {
        console.info('[Exif] No timestamped GPX track points found; GPS Auto Fix will still use cached geotagged images as reference positions.');
      }
      sendProgress();
      try {
        await cacheManager.resetGpsAutoFixDebug([
          `GPS Auto Fix debug started: ${formatOsDateTime(new Date())}`,
          `Folder: ${root}`,
          `Check only: ${checkOnly}`,
          `Maximum time difference: ${maxDifferenceSeconds} seconds`,
          `Timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
          `Local UTC offset now: ${new Date().getTimezoneOffset()} minutes`,
          `Photo candidates: ${candidates.length}`,
          ''
        ].join('\n'));
      } catch (logError) {
        console.warn('[Exif] Could not initialize GPS Auto Fix debug log:', logError);
      }
      const writeGpsDebug = async (label: string, details: unknown): Promise<void> => {
        try {
          await cacheManager.appendGpsAutoFixDebug(`[${formatOsDateTime(new Date())}] ${label} ${JSON.stringify(details)}`);
        } catch (logError) {
          console.warn('[Exif] Could not write GPS Auto Fix debug log:', logError);
        }
      };
      for (const path of candidates) {
        if (operationId && this.cancelledLocationFixes.has(operationId)) {
          result.aborted = true;
          break;
        }
        result.scanned++;
        try {
          const metadata = await this.readPhotoMetadata(path);
          if (!checkOnly) {
            // The image file is the authoritative GPS source. Always synchronize
            // the database so removed file coordinates clear stale GPS metadata.
            await cacheManager.registerPhotoFile(path);
            const existingRecord = await cacheManager.getPhotoDatabaseRecord(undefined as never, path);
            await cacheManager.updatePhotoMetadata(path, Number(existingRecord?.is_hdr) === 1, metadata);
          }
          // Prefer camera-generated filename timestamps over filesystem dates:
          // Android/ADB copies can replace Created/Modified times with copy time.
          // Filesystem last-modified remains the final fallback.
          let photoTimestamp = metadata.gpsTimestamp;
          let photoTimestampSource = metadata.gpsTimestampCandidates.find(candidate => candidate.timestamp === metadata.gpsTimestamp)?.tag ?? null;
          let filesystemModifiedAt: string | null = null;
          if (photoTimestamp === null) {
            const fileInfo = await stat(path);
            if (Number.isFinite(fileInfo.mtimeMs) && fileInfo.mtimeMs > 0) {
              photoTimestamp = Math.floor(fileInfo.mtimeMs / 1000);
              photoTimestampSource = 'Filesystem:LastModified';
              filesystemModifiedAt = fileInfo.mtime.toISOString();
            }
          }
          if (photoTimestamp !== null && Number.isFinite(photoTimestamp)) {
            const timestampMs = photoTimestamp * 1000;
            result.photoFromTimestamp = result.photoFromTimestamp === null
              ? timestampMs : Math.min(result.photoFromTimestamp, timestampMs);
            result.photoToTimestamp = result.photoToTimestamp === null
              ? timestampMs : Math.max(result.photoToTimestamp, timestampMs);
          }
          // Keep the selected capture timestamp in SQLite even when the photo
          // already has coordinates or no GPX match is found. Check-only runs
          // remain read-only.
          if (!checkOnly && photoTimestamp !== null) {
            await cacheManager.updatePhotoGpsTimestamp(path, photoTimestamp);
          }
          if (metadata.latitude !== null && metadata.longitude !== null) {
            result.withGps++;
            continue;
          }
          result.withoutGps++;
          if (photoTimestamp === null) {
            const missingTimestampDetails = {
              photo: path,
              selectedExifTag: photoTimestampSource,
              allExifTimestampCandidates: metadata.gpsTimestampCandidates,
              filesystemModifiedAt,
              timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              localNow: formatOsDateTime(new Date()),
              utcNow: new Date().toISOString()
            };
            console.info('[Exif GPX time debug] Photo has no usable EXIF or filesystem timestamp:', missingTimestampDetails);
            await writeGpsDebug('No timestamp: ' + basename(path), { source: photoTimestampSource || '—' });
            result.unmatched++;
            continue;
          }
          const photoTimestampDetails = {
            photo: path,
            timestampSeconds: photoTimestamp,
            timestampUtc: new Date(photoTimestamp * 1000).toISOString(),
            timestampLocal: formatOsDateTime(new Date(photoTimestamp * 1000)),
            selectedExifTag: photoTimestampSource,
            filesystemModifiedAt,
            allExifTimestampCandidates: metadata.gpsTimestampCandidates,
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            localOffsetMinutes: new Date(photoTimestamp * 1000).getTimezoneOffset(),
            maxDifferenceSeconds
          };
          console.info('[Exif GPX time debug] Photo timestamp:', photoTimestampDetails);
          await writeGpsDebug('Photo: ' + basename(path), { time: photoTimestampDetails.timestampLocal, source: photoTimestampSource || '—' });
          let position: { latitude: number; longitude: number; deviationSeconds: number; source: string } | null = null;
          for (const databaseKey of databaseKeys) {
            const [trackCandidate, imageCandidate] = await Promise.all([
              cacheManager.getInterpolatedGpxPosition(undefined as never, root, photoTimestamp * 1000, maxDifferenceSeconds, databaseKey),
              cacheManager.getInterpolatedPhotoGpsPosition(undefined as never, path, photoTimestamp * 1000, databaseKey)
            ]);
            if (trackCandidate && (!position || trackCandidate.deviationSeconds < position.deviationSeconds)) {
              position = { ...trackCandidate, source: `GPX track points (${databaseKey})` };
            }
            if (imageCandidate && (!position || imageCandidate.deviationSeconds < position.deviationSeconds)) {
              position = { ...imageCandidate, source: `geotagged images (${databaseKey})` };
            }
          }
          await writeGpsDebug('Reference comparison: ' + basename(path), {
            selectedSource: position?.source ?? 'none',
            selectedDeviationSeconds: position?.deviationSeconds ?? null,
            searchedDatabaseKeys: databaseKeys,
            sources: ['GPX track points', 'cached image GPS positions']
          });
          if (!position) {
            result.unmatched++;
            continue;
          }
          deviations.push(position.deviationSeconds);
          if (position.deviationSeconds > maxDifferenceSeconds) {
            result.ignoredTooFar++;
            continue;
          }
          result.matched++;
          if (checkOnly) continue;

          await this.exifTool.write(path, {
            GPSLatitude: Math.abs(position.latitude),
            GPSLatitudeRef: position.latitude < 0 ? 'South' : 'North',
            GPSLongitude: Math.abs(position.longitude),
            GPSLongitudeRef: position.longitude < 0 ? 'West' : 'East'
          });
          const existingRecord = await cacheManager.getPhotoDatabaseRecord(undefined as never, path);
          const updatedMetadata = await this.readPhotoMetadata(path);
          await cacheManager.updatePhotoMetadata(path, Number(existingRecord?.is_hdr) === 1, updatedMetadata);
          result.updated++;
        } catch (error) {
          result.errors++;
          console.warn('[Exif] Automatic GPS correction failed:', path, error);
          await writeGpsDebug('Photo processing error:', {
            photo: path,
            error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error)
          });
        } finally {
          const currentFolder = relative(root, dirname(path)) || '.';
          sendProgress(path);
          if (result.scanned % 25 === 0) await new Promise<void>(resolveYield => setImmediate(resolveYield));
        }
      }
      result.elapsedMilliseconds = Date.now() - startedAt;
      await writeGpsDebug('GPS Auto Fix summary:', result);
      if (operationId) this.cancelledLocationFixes.delete(operationId);
      if (deviations.length) {
        result.minDeviationSeconds = Math.min(...deviations);
        result.meanDeviationSeconds = deviations.reduce((sum, value) => sum + value, 0) / deviations.length;
        result.maxDeviationSeconds = Math.max(...deviations);
      }
      sendProgress(result.scanned ? candidates[result.scanned - 1] : undefined);
      return { success: true, data: result };
    } catch (error) {
      if (operationId) this.cancelledLocationFixes.delete(operationId);
      return { success: false, errorMessage: error instanceof Error ? error.message : String(error) };
    }
  };

  private readonly hasUltraHdrGainMap = async (path: string): Promise<boolean> => {
    const file = await open(path, 'r');

    try {
      // Gain-map metadata can occur after the first MiB, for example in the
      // embedded secondary JPEG. Scan the complete file in chunks instead.
      const buffer = Buffer.alloc(64 * 1024);
      const markerPattern = /hdrgm|gainmap|mincontentboost|maxcontentboost|ultrahdr/i;
      const overlapLength = 32;
      let position = 0;
      let overlap = '';

      while (true) {
        const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) {
          return false;
        }

        const text = overlap + buffer.subarray(0, bytesRead).toString('latin1');
        if (markerPattern.test(text)) {
          return true;
        }

        overlap = text.slice(-overlapLength);
        position += bytesRead;
      }
    } finally {
      await file.close();
    }
  };

  readonly readPhotoMetadata = async (path: string, throwOnError = false): Promise<{
    latitude: number | null;
    longitude: number | null;
    altitudeM: number | null;
    gpsTimestamp: number | null;
    gpsTimestampCandidates: Array<{ tag: string; raw: string; timestamp: number | null }>;
    directionDeg: number | null;
    coordinateSourceId: number | null;
    gpsManuallyCorrected: boolean;
    gpsMetadataRead: boolean;
    width: number | null;
    height: number | null;
    metadataPresence: {
      exifGpsCoordinates: boolean; xmpGpsCoordinates: boolean;
      exifGpsAltitude: boolean; xmpGpsAltitude: boolean;
      exifGpsDateTime: boolean; xmpGpsDateTime: boolean;
      exifGpsDirection: boolean; xmpGpsDirection: boolean;
      captureDateTime: boolean;
    };
  }> => {
    const empty = { latitude: null, longitude: null, altitudeM: null, gpsTimestamp: null, gpsTimestampCandidates: [], directionDeg: null, coordinateSourceId: null, gpsManuallyCorrected: false, gpsMetadataRead: false, width: null, height: null, metadataPresence: { exifGpsCoordinates: false, xmpGpsCoordinates: false, exifGpsAltitude: false, xmpGpsAltitude: false, exifGpsDateTime: false, xmpGpsDateTime: false, exifGpsDirection: false, xmpGpsDirection: false, captureDateTime: false } };
    try {
      const tags = await this.exifTool.read(path) as unknown as Record<string, unknown>;
      const first = (...values: unknown[]) => values.find(value => value !== undefined && value !== null);
      const numeric = (value: unknown): number | null => {
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
        return null;
      };
      const exifLatitude = numeric(tags['GPSLatitude']);
      const exifLongitude = numeric(tags['GPSLongitude']);
      const xmpLatitude = numeric(tags['XMP:GPSLatitude']);
      const xmpLongitude = numeric(tags['XMP:GPSLongitude']);
      const coordinateSourceId = exifLatitude !== null && exifLongitude !== null ? 1
        : xmpLatitude !== null && xmpLongitude !== null ? 2 : null;
      const latitudeValue = exifLatitude ?? xmpLatitude;
      const longitudeValue = exifLongitude ?? xmpLongitude;
      const latitudeRef = String(first(tags['GPSLatitudeRef'], tags['XMP:GPSLatitudeRef']) ?? '').toUpperCase();
      const longitudeRef = String(first(tags['GPSLongitudeRef'], tags['XMP:GPSLongitudeRef']) ?? '').toUpperCase();
      const latitude = latitudeValue === null ? null
        : latitudeRef === 'S' ? -Math.abs(latitudeValue) : latitudeRef === 'N' ? Math.abs(latitudeValue) : latitudeValue;
      const longitude = longitudeValue === null ? null
        : longitudeRef === 'W' ? -Math.abs(longitudeValue) : longitudeRef === 'E' ? Math.abs(longitudeValue) : longitudeValue;
      const altitudeValue = numeric(first(tags['GPSAltitude'], tags['XMP:GPSAltitude']));
      const altitudeRef = String(first(tags['GPSAltitudeRef'], tags['XMP:GPSAltitudeRef']) ?? '').toLowerCase();
      const altitudeM = altitudeValue === null ? null
        : altitudeRef === '1' || altitudeRef.includes('below') ? -Math.abs(altitudeValue)
          : altitudeRef === '0' || altitudeRef.includes('above') ? Math.abs(altitudeValue) : altitudeValue;
      const toTimestamp = (value: unknown, assumeUtc = false): number | null => {
        if (value instanceof Date) {
          return Number.isFinite(value.getTime()) ? Math.floor(value.getTime() / 1000) : null;
        }

        // exiftool-vendored can return date tags as ExifDateTime objects
        // rather than native Date or string values. Their string form carries
        // the original EXIF timestamp (including any timezone suffix).
        const text = typeof value === 'string'
          ? value.trim()
          : value && typeof value === 'object'
            ? String(value).trim()
            : '';
        if (!text || text === '[object Object]') return null;
        // ExifTool may return EXIF date strings without timezone information.
        // Interpret those camera-local values in the local timezone rather than
        // letting Date.parse reject the colon-separated date format.
        const exifDate = text.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/i);
        const date = exifDate
          ? exifDate[8]
            ? new Date(exifDate[1] + '-' + exifDate[2] + '-' + exifDate[3] + 'T'
              + exifDate[4] + ':' + exifDate[5] + ':' + exifDate[6]
              + (exifDate[7] ? '.' + exifDate[7] : '')
              + (exifDate[8].length === 5 && exifDate[8] !== 'Z'
                ? exifDate[8].slice(0, 3) + ':' + exifDate[8].slice(3)
                : exifDate[8]))
            : assumeUtc
              ? new Date(Date.UTC(
                  Number(exifDate[1]), Number(exifDate[2]) - 1, Number(exifDate[3]),
                  Number(exifDate[4]), Number(exifDate[5]), Number(exifDate[6]),
                  Number((exifDate[7] ?? '').padEnd(3, '0').slice(0, 3))
                ))
              : new Date(
                  Number(exifDate[1]), Number(exifDate[2]) - 1, Number(exifDate[3]),
                  Number(exifDate[4]), Number(exifDate[5]), Number(exifDate[6]),
                  Number((exifDate[7] ?? '').padEnd(3, '0').slice(0, 3))
                )
          : new Date(text);
        return Number.isFinite(date.getTime()) ? Math.floor(date.getTime() / 1000) : null;
      };
      // Samsung camera filenames such as IMG_20261009_093728.jpg retain the
      // original capture time even when Android/ADB does not preserve the
      // filesystem timestamps during copying. Interpret filename times locally,
      // like EXIF DateTimeOriginal values without an explicit timezone.
      const fileName = basename(path);
      const fileNameDate = fileName.match(/(?:^|[^0-9])(\d{4})(\d{2})(\d{2})[_-]?(\d{2})(\d{2})(\d{2})(?=[^0-9]|$)/);
      let fileNameTimestamp: Date | null = null;
      if (fileNameDate) {
        const [, year, month, day, hour, minute, second] = fileNameDate;
        const parsed = new Date(
          Number(year), Number(month) - 1, Number(day),
          Number(hour), Number(minute), Number(second)
        );
        if (parsed.getFullYear() === Number(year)
          && parsed.getMonth() === Number(month) - 1
          && parsed.getDate() === Number(day)
          && parsed.getHours() === Number(hour)
          && parsed.getMinutes() === Number(minute)
          && parsed.getSeconds() === Number(second)) {
          fileNameTimestamp = parsed;
        }
      }
      const gpsComponent = (value: unknown): string => {
        const text = String(value ?? '').trim();
        const parts = text.split('/');
        const number = parts.length === 2 ? Number(parts[0]) / Number(parts[1]) : Number(text);
        return Number.isFinite(number) ? String(number).padStart(2, '0') : text;
      };
      const combineGpsDateTime = (dateStamp: unknown, timeStamp: unknown): string | null => {
        if (!dateStamp || !timeStamp) return null;
        const timeText = Array.isArray(timeStamp)
          ? timeStamp.slice(0, 3).map(gpsComponent).join(':')
          : String(timeStamp).trim();
        return timeText
          ? `${String(dateStamp).replace(/-/g, ':')} ${timeText.replace(/Z$/i, '')}Z`
          : null;
      };
      const exifGpsDateTime = combineGpsDateTime(tags['GPSDateStamp'], tags['GPSTimeStamp']);
      const xmpGpsDateTime = combineGpsDateTime(tags['XMP:GPSDateStamp'], tags['XMP:GPSTimeStamp']);
      const timestampTags: Array<{ tag: string; value: unknown; assumeUtc: boolean }> = [
        { tag: 'GPSDateTime', value: tags['GPSDateTime'], assumeUtc: true },
        { tag: 'XMP:GPSDateTime', value: tags['XMP:GPSDateTime'], assumeUtc: true },
        { tag: 'GPSDateStamp+GPSTimeStamp', value: exifGpsDateTime, assumeUtc: true },
        { tag: 'XMP:GPSDateStamp+XMP:GPSTimeStamp', value: xmpGpsDateTime, assumeUtc: true },
        { tag: 'Filename:YYYYMMDD_HHmmss', value: fileNameTimestamp, assumeUtc: false },
        { tag: 'DateTimeOriginal', value: tags['DateTimeOriginal'], assumeUtc: false },
        { tag: 'XMP:DateCreated', value: tags['XMP:DateCreated'], assumeUtc: false },
        { tag: 'CreateDate', value: tags['CreateDate'], assumeUtc: false }
      ];
      const gpsTimestampCandidates = timestampTags.map(candidate => ({
        tag: candidate.tag,
        raw: candidate.tag === 'Filename:YYYYMMDD_HHmmss'
          ? (fileNameDate?.[0]?.trim() ?? '')
          : candidate.value === undefined || candidate.value === null ? '' : String(candidate.value),
        timestamp: toTimestamp(candidate.value, candidate.assumeUtc)
      }));
      const selectedTimestamp = gpsTimestampCandidates.find(candidate => candidate.timestamp !== null);
      const gpsTimestamp = selectedTimestamp?.timestamp ?? null;
      const directionDeg = numeric(first(tags['GPSImgDirection'], tags['XMP:GPSImgDirection']));
      const gpsProcessingMethod = String(tags['GPSProcessingMethod'] ?? '').toLowerCase();
      const gpsManuallyCorrected = gpsProcessingMethod.includes('lumascope') && gpsProcessingMethod.includes('manual');
      return {
        latitude: latitude !== null && latitude >= -90 && latitude <= 90 ? latitude : null,
        longitude: longitude !== null && longitude >= -180 && longitude <= 180 ? longitude : null,
        altitudeM,
        gpsTimestamp,
        gpsTimestampCandidates,
        directionDeg: directionDeg !== null && directionDeg >= 0 && directionDeg < 360 ? directionDeg : null,
        gpsManuallyCorrected,
        coordinateSourceId,
        gpsMetadataRead: true,
        width: numeric(first(tags['ImageWidth'], tags['ExifImageWidth'], tags['PixelXDimension'], tags['SourceImageWidth'])),
        height: numeric(first(tags['ImageHeight'], tags['ExifImageHeight'], tags['PixelYDimension'], tags['SourceImageHeight'])),
        metadataPresence: {
          exifGpsCoordinates: exifLatitude !== null && exifLongitude !== null,
          xmpGpsCoordinates: xmpLatitude !== null && xmpLongitude !== null,
          exifGpsAltitude: numeric(tags['GPSAltitude']) !== null,
          xmpGpsAltitude: numeric(tags['XMP:GPSAltitude']) !== null,
          exifGpsDateTime: toTimestamp(tags['GPSDateTime'], true) !== null || toTimestamp(exifGpsDateTime, true) !== null,
          xmpGpsDateTime: toTimestamp(tags['XMP:GPSDateTime'], true) !== null || toTimestamp(xmpGpsDateTime, true) !== null,
          exifGpsDirection: numeric(tags['GPSImgDirection']) !== null,
          xmpGpsDirection: numeric(tags['XMP:GPSImgDirection']) !== null,
          captureDateTime: gpsTimestamp !== null
        }
      };
    } catch (error) {
      console.warn('[Exif] Could not read photo GPS metadata:', path, error);
      if (throwOnError) throw error;
      return empty;
    }
  };

}
