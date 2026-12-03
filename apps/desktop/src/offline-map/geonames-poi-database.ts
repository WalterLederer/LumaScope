import { createReadStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';

export interface GeoNamesPoiDatabaseStatus {
  databasePath: string;
  sourcePath: string | null;
  sourceModified: number | null;
  sourceSize: number | null;
  importedModified: number | null;
  importedSize: number | null;
  poiCount: number;
  state: 'ready' | 'updated' | 'missing-source' | 'update-required';
}

const SCHEMA_VERSION = 2;
const BATCH_SIZE = 10000;

const readStatus = (databasePath: string, sourcePath: string | null, sourceModified: number | null, sourceSize: number | null): GeoNamesPoiDatabaseStatus => {
  if (!existsSync(databasePath)) {
    return { databasePath, sourcePath, sourceModified, sourceSize, importedModified: null, importedSize: null, poiCount: 0, state: sourcePath ? 'update-required' : 'missing-source' };
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    const row = db.prepare("SELECT source_path, source_modified, source_size, poi_count, schema_version FROM import_metadata WHERE id = 1").get() as {
      source_path: string; source_modified: number; source_size: number; poi_count: number; schema_version: number;
    } | undefined;
    if (!row) throw new Error('GeoNames import metadata is missing.');
    const matches = !!sourcePath && row.schema_version === SCHEMA_VERSION && row.source_path === resolve(sourcePath) && row.source_modified === sourceModified && row.source_size === sourceSize;
    return {
      databasePath, sourcePath, sourceModified, sourceSize,
      importedModified: row.source_modified, importedSize: row.source_size,
      poiCount: row.poi_count,
      state: matches ? 'ready' : sourcePath ? 'update-required' : 'missing-source'
    };
  } catch {
    return { databasePath, sourcePath, sourceModified, sourceSize, importedModified: null, importedSize: null, poiCount: 0, state: sourcePath ? 'update-required' : 'missing-source' };
  } finally {
    try { db?.close(); } catch { /* Ignore a read-only close failure. */ }
  }
};

const readPoiSourceSettings = (databasePath: string): Array<[string, string, number]> => {
  if (!existsSync(databasePath)) return [['geonames', 'GeoNames', 1]];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    const rows = db.prepare('SELECT source_id AS sourceId, source_name AS sourceName, enabled FROM poi_sources').all();
    const sources = rows.map(row => [
      String(row['sourceId'] ?? ''),
      String(row['sourceName'] ?? ''),
      Number(row['enabled']) === 1 ? 1 : 0
    ] as [string, string, number]).filter(row => row[0] && row[1]);
    if (!sources.some(source => source[0] === 'geonames')) sources.push(['geonames', 'GeoNames', 1]);
    return sources;
  } catch {
    return [['geonames', 'GeoNames', 1]];
  } finally {
    try { db?.close(); } catch { /* Ignore a read-only close failure. */ }
  }
};

export const prepareGeoNamesPoiDatabase = async (
  sourcePath: string | null,
  databaseDirectory: string
): Promise<GeoNamesPoiDatabaseStatus> => {
  const databasePath = join(databaseDirectory, 'geonames-poi.sqlite');
  if (!sourcePath || !existsSync(sourcePath)) return readStatus(databasePath, null, null, null);

  const source = statSync(sourcePath);
  if (!source.isFile() || source.size <= 0) return readStatus(databasePath, null, null, null);
  const sourceModified = source.mtimeMs;
  const sourceSize = source.size;
  const current = readStatus(databasePath, sourcePath, sourceModified, sourceSize);
  if (current.state === 'ready') return current;

  mkdirSync(databaseDirectory, { recursive: true });
  const temporaryPath = databasePath + '.building';
  const backupPath = databasePath + '.previous';
  const previousSources = readPoiSourceSettings(databasePath);
  rmSync(temporaryPath, { force: true });
  const db = new DatabaseSync(temporaryPath);
  let poiCount = 0;
  let batchCount = 0;
  const insertPoi = db.prepare('INSERT INTO pois (source_id, geonameid, name, latitude, longitude, feature_code, country_code, population) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const insertSpatial = db.prepare('INSERT INTO poi_rtree (id, min_longitude, max_longitude, min_latitude, max_latitude) VALUES (?, ?, ?, ?, ?)');
  const insertBatch = (rows: Array<[string, number, string, number, number, string, string, number]>): void => {
    db.exec('BEGIN IMMEDIATE;');
    try {
      for (const row of rows) {
        const inserted = insertPoi.run(...row);
        insertSpatial.run(Number(inserted.lastInsertRowid), row[4], row[4], row[3], row[3]);
      }
      db.exec('COMMIT;');
    } catch (error) {
      try { db.exec('ROLLBACK;'); } catch { /* Preserve the original batch error. */ }
      throw error;
    }
  };

  try {
    db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY;');
    db.exec(`
      CREATE TABLE poi_sources (
        source_id TEXT PRIMARY KEY,
        source_name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE pois (
        source_id TEXT NOT NULL,
        poi_id INTEGER PRIMARY KEY AUTOINCREMENT,
        geonameid INTEGER NOT NULL,
        name TEXT NOT NULL,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        feature_code TEXT NOT NULL,
        country_code TEXT NOT NULL,
        population INTEGER NOT NULL DEFAULT 0,
        UNIQUE (source_id, geonameid)
      );
      CREATE INDEX pois_source_idx ON pois(source_id);
      CREATE VIRTUAL TABLE poi_rtree USING rtree(id, min_longitude, max_longitude, min_latitude, max_latitude);
    `);
    const insertSource = db.prepare('INSERT INTO poi_sources (source_id, source_name, enabled) VALUES (?, ?, ?)');
    for (const source of previousSources) insertSource.run(...source);
    let batch: Array<[string, number, string, number, number, string, string, number]> = [];
    const input = createInterface({ input: createReadStream(sourcePath), crlfDelay: Infinity });
    for await (const line of input) {
      const fields = line.replace(/^\uFEFF/, '').split('\t');
      if (fields.length < 19 || fields[6] !== 'S') continue;
      const id = Number(fields[0]);
      const name = fields[1];
      const latitude = Number(fields[4]);
      const longitude = Number(fields[5]);
      if (!Number.isSafeInteger(id) || !name || !Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
      const population = Number(fields[14]);
      batch.push(['geonames', id, name, latitude, longitude, fields[7] || '', fields[8] || '', Number.isFinite(population) ? population : 0]);
      if (batch.length >= BATCH_SIZE) {
        insertBatch(batch);
        poiCount += batch.length;
        batchCount++;
        batch = [];
        await new Promise<void>(resolveYield => setImmediate(resolveYield));
      }
    }
    if (batch.length) {
      insertBatch(batch);
      poiCount += batch.length;
    }
    const sourceAfterImport = statSync(sourcePath);
    if (sourceAfterImport.mtimeMs !== sourceModified || sourceAfterImport.size !== sourceSize) {
      throw new Error('GeoNames source changed while the database was being prepared. Scan the resource package again.');
    }
    db.exec('CREATE INDEX pois_country_code_idx ON pois(country_code);');
    db.exec(`
      CREATE TABLE import_metadata (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        source_path TEXT NOT NULL,
        source_modified REAL NOT NULL,
        source_size INTEGER NOT NULL,
        imported_at INTEGER NOT NULL,
        poi_count INTEGER NOT NULL,
        schema_version INTEGER NOT NULL
      );
    `);
    db.prepare('INSERT INTO import_metadata VALUES (1, ?, ?, ?, ?, ?, ?)').run(resolve(sourcePath), sourceModified, sourceSize, Date.now(), poiCount, SCHEMA_VERSION);
    db.close();

    rmSync(backupPath, { force: true });
    if (existsSync(databasePath)) renameSync(databasePath, backupPath);
    try {
      renameSync(temporaryPath, databasePath);
      rmSync(backupPath, { force: true });
    } catch (error) {
      if (existsSync(backupPath) && !existsSync(databasePath)) renameSync(backupPath, databasePath);
      throw error;
    }
    return { ...readStatus(databasePath, sourcePath, sourceModified, sourceSize), state: 'updated' };
  } catch (error) {
    try { db.close(); } catch { /* Preserve the import error. */ }
    rmSync(temporaryPath, { force: true });
    throw error;
  }
};

export const getGeoNamesPoiDatabasePath = (userDataPath: string): string => join(userDataPath, 'data', 'geonames-poi.sqlite');

export interface GeoNamesPoi {
  sourceId: string;
  id: number;
  name: string;
  latitude: number;
  longitude: number;
  featureCode: string;
  countryCode: string;
  population: number;
}

export const queryGeoNamesPois = (
  databasePath: string,
  bounds: [number, number, number, number],
  limit = 3000
): GeoNamesPoi[] => {
  if (!existsSync(databasePath)) return [];
  const [west, south, east, north] = bounds;
  if (![west, south, east, north].every(Number.isFinite) || south > north || west > east) return [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    const rows = db.prepare(`
      SELECT p.source_id AS sourceId, p.geonameid AS id, p.name, p.latitude, p.longitude,
             p.feature_code AS featureCode, p.country_code AS countryCode,
             p.population AS population
      FROM poi_rtree r
      JOIN pois p ON p.poi_id = r.id
      JOIN poi_sources s ON s.source_id = p.source_id AND s.enabled = 1
      WHERE r.max_longitude >= ? AND r.min_longitude <= ?
        AND r.max_latitude >= ? AND r.min_latitude <= ?
      ORDER BY p.population DESC
      LIMIT ?
    `).all(west, east, south, north, Math.max(1, Math.min(10000, Math.round(limit))));
    return rows.map(row => ({
      sourceId: String(row['sourceId'] ?? ''),
      id: Number(row['id']),
      name: String(row['name'] ?? ''),
      latitude: Number(row['latitude']),
      longitude: Number(row['longitude']),
      featureCode: String(row['featureCode'] ?? ''),
      countryCode: String(row['countryCode'] ?? ''),
      population: Number(row['population'] ?? 0)
    }));
  } finally {
    try { db?.close(); } catch { /* Ignore a read-only close failure. */ }
  }
};


export interface GeoNamesPoiSource {
  sourceId: string;
  sourceName: string;
  enabled: boolean;
  poiCount: number;
}

export const getGeoNamesPoiSources = (databasePath: string): GeoNamesPoiSource[] => {
  if (!existsSync(databasePath)) return [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    return db.prepare(`
      SELECT s.source_id AS sourceId, s.source_name AS sourceName,
             s.enabled, COUNT(p.geonameid) AS poiCount
      FROM poi_sources s
      LEFT JOIN pois p ON p.source_id = s.source_id
      GROUP BY s.source_id, s.source_name, s.enabled
      ORDER BY s.source_name
    `).all().map(row => ({
      sourceId: String(row['sourceId'] ?? ''),
      sourceName: String(row['sourceName'] ?? ''),
      enabled: Number(row['enabled']) === 1,
      poiCount: Number(row['poiCount'] ?? 0)
    }));
  } finally {
    try { db?.close(); } catch { /* Ignore a read-only close failure. */ }
  }
};

export const setGeoNamesPoiSourceEnabled = (databasePath: string, sourceId: string, enabled: boolean): void => {
  if (!existsSync(databasePath)) throw new Error('The POI database has not been prepared.');
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(databasePath);
    const result = db.prepare('UPDATE poi_sources SET enabled = ? WHERE source_id = ?').run(enabled ? 1 : 0, sourceId);
    if (Number(result.changes) !== 1) throw new Error('Unknown POI source: ' + sourceId);
  } finally {
    try { db?.close(); } catch { /* Ignore close errors after the update. */ }
  }
};
