import { mkdirSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { basename, dirname, join, relative, resolve, sep, isAbsolute } from 'node:path';
import { parentPort } from 'node:worker_threads';
import type {
  PhotoMetadataScanUpdate,
  PhotoMetadataScanWorkerRequest,
  PhotoMetadataScanWorkerResponse
} from './photo-db-worker.types';

if (!parentPort) throw new Error('Photo database worker requires a parent port.');

const databases = new Map<string, { db: DatabaseSync; statement: ReturnType<DatabaseSync['prepare']> }>();

const databaseForPath = (sourcePath: string): { db: DatabaseSync; statement: ReturnType<DatabaseSync['prepare']> } => {
  const absolutePath = resolve(sourcePath);
  const databaseKey = absolutePath.slice(0, 2).toUpperCase();
  if (!/^[A-Z]:$/.test(databaseKey)) throw new Error(`Photo cache database requires a local drive path: ${sourcePath}`);

  let database = databases.get(databaseKey);
  if (database) return database;

  const databaseDirectory = resolve(databaseKey + '\\', '.cache');
  mkdirSync(databaseDirectory, { recursive: true });
  const databasePath = resolve(databaseDirectory, 'LumaScope.cache.sqlite');
  const db = new DatabaseSync(databasePath);
  try {
    db.exec('PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON;');
    const statement = db.prepare(`UPDATE photos SET
      metadata_checked = 1,
      location_name_id = CASE WHEN :hasCoordinates = 0 OR latitude IS NOT :latitude OR longitude IS NOT :longitude THEN NULL ELSE location_name_id END,
      location_lookup_error = CASE WHEN :hasCoordinates = 0 OR latitude IS NOT :latitude OR longitude IS NOT :longitude THEN NULL ELSE location_lookup_error END,
      location_lookup_attempted_at = CASE WHEN :hasCoordinates = 0 OR latitude IS NOT :latitude OR longitude IS NOT :longitude THEN NULL ELSE location_lookup_attempted_at END,
      latitude = :latitude, longitude = :longitude,
      altitude_m = :altitude, gps_timestamp = :gpsTimestamp,
      direction_deg = :direction, coordinate_source_id = :sourceId,
      gps_manually_corrected = :gpsManuallyCorrected,
      gps_manual_corrected_at = CASE
        WHEN :gpsManuallyCorrected = 0 THEN NULL
        WHEN gps_manually_corrected = 1 AND gps_manual_corrected_at IS NOT NULL THEN gps_manual_corrected_at
        ELSE :gpsManualCorrectedAt
      END,
      width = COALESCE(width, :width),
      height = COALESCE(height, :height)
      WHERE path_id = (SELECT id FROM paths WHERE relative_folder_path = :folder COLLATE NOCASE)
        AND file_name = :file COLLATE NOCASE`);
    database = { db, statement };
    databases.set(databaseKey, database);
    return database;
  } catch (error) {
    try { db.close(); } catch { /* Preserve initialization failure. */ }
    throw error;
  }
};

const reconcileDirectory = async (
  directory: string,
  sourceNames: string[] | undefined,
  recursive: boolean
): Promise<number> => {
  const root = resolve(directory);
  const database = databaseForPath(root);
  const databaseKey = root.slice(0, 2).toUpperCase();
  const driveRoot = resolve(databaseKey + '\\');
  const folder = relative(driveRoot, root).replace(/[\\/]+/g, '\\').replace(/\\+$/, '');
  if (folder === '..' || folder.startsWith('..\\') || isAbsolute(folder)) {
    throw new Error(`Directory is outside its photo database drive: ${root}`);
  }
  const names = sourceNames ?? (await readdir(root, { withFileTypes: true }))
    .filter(entry => entry.isFile() || entry.isSymbolicLink())
    .map(entry => join(root, entry.name));
  const existingPaths = new Set<string>();
  for (const sourceName of names) {
    const absolute = resolve(sourceName);
    const relativePath = relative(root, absolute);
    if (relativePath === '..' || relativePath.startsWith('..' + sep) || isAbsolute(relativePath)) {
      throw new Error(`A verified image path is outside the selected folder: ${sourceName}`);
    }
    existingPaths.add(absolute.toLowerCase());
  }

  const folderPrefix = folder ? folder.replace(/[\\/]+$/, '') + '\\' : '';
  const rows = database.db.prepare(`SELECT photos.id, photos.file_name, paths.relative_folder_path
    FROM photos JOIN paths ON paths.id = photos.path_id
    WHERE paths.relative_folder_path = :folder COLLATE NOCASE
      OR (:recursive = 1
        AND paths.relative_folder_path >= :folderPrefix COLLATE NOCASE
        AND paths.relative_folder_path < (:folderPrefix || char(1114111)) COLLATE NOCASE)`)
    .all({ folder, recursive: recursive ? 1 : 0, folderPrefix }) as Array<{
      id: number; file_name: string; relative_folder_path: string
    }>;
  const staleIds: number[] = [];
  for (const row of rows) {
    const storedFolder = resolve(driveRoot, row.relative_folder_path);
    const storedRelative = relative(driveRoot, storedFolder);
    if (storedRelative === '..' || storedRelative.startsWith('..' + sep) || isAbsolute(storedRelative)) {
      throw new Error(`Cache folder is outside its drive: ${row.relative_folder_path}`);
    }
    const absolute = join(storedFolder, row.file_name);
    if (!existingPaths.has(absolute.toLowerCase())) staleIds.push(row.id);
  }
  if (!staleIds.length) return 0;

  const deletePhoto = database.db.prepare('DELETE FROM photos WHERE id = :id');
  database.db.exec('BEGIN IMMEDIATE;');
  try {
    for (const id of staleIds) deletePhoto.run({ id });
    database.db.exec('DELETE FROM paths WHERE id NOT IN (SELECT DISTINCT path_id FROM photos);');
    database.db.exec('COMMIT;');
  } catch (error) {
    try { database.db.exec('ROLLBACK;'); } catch { /* Preserve the database error. */ }
    throw error;
  }
  return staleIds.length;
};

const updateBatch = (updates: PhotoMetadataScanUpdate[]): void => {
  if (!updates.length) return;
  const database = databaseForPath(updates[0].path);
  const { db, statement } = database;
  const startedAt = performance.now();
  let beginMs = 0;
  let updateMs = 0;
  let commitMs = 0;
  let rowsWritten = 0;
  try {
    const beginStartedAt = performance.now();
    db.exec('BEGIN IMMEDIATE;');
    beginMs = performance.now() - beginStartedAt;
    const updateStartedAt = performance.now();
    for (const update of updates) {
      const gps = update.gps;
      if (!gps.gpsMetadataRead) continue;
      const absolutePath = resolve(update.path);
      const databaseKey = absolutePath.slice(0, 2).toUpperCase();
      const driveRoot = resolve(databaseKey + '\\');
      const folder = relative(driveRoot, dirname(absolutePath)).replace(/[\\/]+/g, '\\').replace(/\\+$/, '');
      if (folder === '..' || folder.startsWith('..\\') || resolve(driveRoot, folder).slice(0, 2).toUpperCase() !== databaseKey) {
        throw new Error(`Photo path is outside its cache database drive: ${update.path}`);
      }
      const hasCoordinates = gps.latitude !== null && gps.longitude !== null;
      statement.run({
        hasCoordinates: hasCoordinates ? 1 : 0,
        latitude: hasCoordinates ? gps.latitude : null,
        longitude: hasCoordinates ? gps.longitude : null,
        altitude: gps.altitudeM,
        gpsTimestamp: gps.gpsTimestamp ?? Math.floor(update.modifiedAt / 1000),
        direction: gps.directionDeg,
        sourceId: hasCoordinates ? gps.coordinateSourceId : null,
        gpsManuallyCorrected: gps.gpsManuallyCorrected && hasCoordinates ? 1 : 0,
        gpsManualCorrectedAt: Math.floor(Date.now() / 1000),
        width: gps.width !== null && gps.width > 0 ? Math.round(gps.width) : null,
        height: gps.height !== null && gps.height > 0 ? Math.round(gps.height) : null,
        folder,
        file: basename(absolutePath)
      });
      rowsWritten++;
    }
    updateMs = performance.now() - updateStartedAt;
    const commitStartedAt = performance.now();
    db.exec('COMMIT;');
    commitMs = performance.now() - commitStartedAt;
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* Preserve the original database error. */ }
    throw error;
  } finally {
    const totalMs = performance.now() - startedAt;
    if (totalMs >= 50) {
      console.info('[PHOTO-DB-WORKER] Metadata database batch breakdown:', {
        totalMs: Number(totalMs.toFixed(1)),
        beginMs: Number(beginMs.toFixed(1)),
        updateMs: Number(updateMs.toFixed(1)),
        commitMs: Number(commitMs.toFixed(1)),
        rows: rowsWritten
      });
    }
  }
};

parentPort.on('message', async (message: PhotoMetadataScanWorkerRequest | { type: 'shutdown' }) => {
  if (message.type === 'shutdown') {
    for (const { db } of databases.values()) {
      try { db.close(); } catch { /* Ignore shutdown races. */ }
    }
    databases.clear();
    parentPort?.close();
    return;
  }

  const response: PhotoMetadataScanWorkerResponse = { id: message.id, success: false };
  try {
    if (message.type === 'reconcile') response.result = await reconcileDirectory(message.directory, message.sourceNames, message.recursive);
    else updateBatch(message.updates);
    response.success = true;
  } catch (error) {
    response.error = error instanceof Error ? error.message : String(error);
  }
  parentPort?.postMessage(response);
});
