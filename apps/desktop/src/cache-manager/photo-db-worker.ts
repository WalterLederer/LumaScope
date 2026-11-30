import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { basename, dirname, relative, resolve } from 'node:path';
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

parentPort.on('message', (message: PhotoMetadataScanWorkerRequest | { type: 'shutdown' }) => {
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
    updateBatch(message.updates);
    response.success = true;
  } catch (error) {
    response.error = error instanceof Error ? error.message : String(error);
  }
  parentPort?.postMessage(response);
});
