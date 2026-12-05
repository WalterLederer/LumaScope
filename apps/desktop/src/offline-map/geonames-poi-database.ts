import { createReadStream, existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { preservePocketNavigationData } from './pocketnavigation-poi-database';

export interface GeoNamesPoiImportProgress {
  phase: 'reading' | 'finalizing' | 'complete' | 'error';
  error?: string;
  processedBytes: number;
  totalBytes: number;
  importedPois: number;
  percent: number;
}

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

const SCHEMA_VERSION = 4;
const BATCH_SIZE = 10000;

const canonicalSourcePath = (sourcePath: string): string => {
  try { return resolve(realpathSync.native(sourcePath)); } catch { return resolve(sourcePath); }
};

// A POI database is also used by independent sources such as Pocketnavigation.
// Create its shared schema even when GeoNames allCountries.txt is not installed.
const ensureEmptyPoiDatabase = (databasePath: string): void => {
  if (existsSync(databasePath)) return;
  mkdirSync(resolve(databasePath, '..'), { recursive: true });
  const db = new DatabaseSync(databasePath);
  try {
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
        ascii_name TEXT NOT NULL,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        feature_code TEXT NOT NULL,
        feature_class TEXT NOT NULL DEFAULT 'S',
        country_code TEXT NOT NULL,
        admin1_code TEXT NOT NULL,
        admin2_code TEXT NOT NULL,
        population INTEGER NOT NULL DEFAULT 0,
        elevation INTEGER NOT NULL DEFAULT 0,
        timezone TEXT NOT NULL,
        modification_date TEXT NOT NULL,
        category_id TEXT,
        category_name TEXT,
        UNIQUE (source_id, geonameid)
      );
      CREATE INDEX pois_source_idx ON pois(source_id);
      CREATE VIRTUAL TABLE poi_rtree USING rtree(id, min_longitude, max_longitude, min_latitude, max_latitude);
      CREATE TABLE import_metadata (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        source_path TEXT NOT NULL,
        source_modified REAL NOT NULL,
        source_size INTEGER NOT NULL,
        imported_at INTEGER NOT NULL,
        poi_count INTEGER NOT NULL,
        schema_version INTEGER NOT NULL
      );
      INSERT INTO import_metadata VALUES (1, '', 0, 0, 0, 0, ${SCHEMA_VERSION});
    `);
  } finally {
    db.close();
  }
}

const readStatus = (databasePath: string, sourcePath: string | null, sourceModified: number | null, sourceSize: number | null): GeoNamesPoiDatabaseStatus => {
  if (!existsSync(databasePath)) {
    return { databasePath, sourcePath, sourceModified, sourceSize, importedModified: null, importedSize: null, poiCount: 0, state: sourcePath ? 'update-required' : 'missing-source' };
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    // Do not trust import_metadata alone: an interrupted/older build may leave
    // metadata behind while the POI tables are absent or incomplete.
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map(table => String(table['name'] ?? '')));
    if (!tables.has('pois') || !tables.has('poi_sources') || !tables.has('poi_rtree') || !tables.has('import_metadata')) {
      throw new Error('GeoNames database schema is incomplete.');
    }
    const poiColumns = new Set(db.prepare('PRAGMA table_info(pois)').all()
      .map(column => String(column['name'] ?? '')));
    if (!poiColumns.has('poi_id') || !poiColumns.has('geonameid') || !poiColumns.has('source_id')
      || !poiColumns.has('latitude') || !poiColumns.has('longitude')) {
      throw new Error('GeoNames POI table schema is incomplete.');
    }
    const row = db.prepare("SELECT source_path, source_modified, source_size, poi_count, schema_version FROM import_metadata WHERE id = 1").get() as {
      source_path: string; source_modified: number; source_size: number; poi_count: number; schema_version: number;
    } | undefined;
    if (!row) throw new Error('GeoNames import metadata is missing.');
    const matches = !!sourcePath && row.schema_version === SCHEMA_VERSION && canonicalSourcePath(row.source_path) === canonicalSourcePath(sourcePath) && row.source_modified === sourceModified && row.source_size === sourceSize;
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
  databaseDirectory: string,
  onProgress?: (progress: GeoNamesPoiImportProgress) => void
): Promise<GeoNamesPoiDatabaseStatus> => {
  const databasePath = join(databaseDirectory, 'geonames-poi.sqlite');
  if (!sourcePath || !existsSync(sourcePath)) {
    ensureEmptyPoiDatabase(databasePath);
    return readStatus(databasePath, null, null, null);
  }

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
  if (!previousSources.some(source => source[0] === 'custom')) previousSources.push(['custom', 'Custom POIs', 1]);
  const previousCustomPois = readCustomPoisForImport(databasePath);
  rmSync(temporaryPath, { force: true });
  const db = new DatabaseSync(temporaryPath);
  let poiCount = 0;
  let lastProcessedBytes = 0;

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
        ascii_name TEXT NOT NULL,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        feature_code TEXT NOT NULL,
        feature_class TEXT NOT NULL DEFAULT 'S',
        country_code TEXT NOT NULL,
        admin1_code TEXT NOT NULL,
        admin2_code TEXT NOT NULL,
        population INTEGER NOT NULL DEFAULT 0,
        elevation INTEGER NOT NULL DEFAULT 0,
        timezone TEXT NOT NULL,
        modification_date TEXT NOT NULL,
        category_id TEXT,
        category_name TEXT,
        UNIQUE (source_id, geonameid)
      );
      CREATE INDEX pois_source_idx ON pois(source_id);
      CREATE VIRTUAL TABLE poi_rtree USING rtree(id, min_longitude, max_longitude, min_latitude, max_latitude);
    `);

    // Prepare statements only after their target tables exist. Preparing these
    // earlier makes SQLite fail immediately with "no such table: pois".
    const insertPoi = db.prepare('INSERT INTO pois (source_id, geonameid, name, ascii_name, latitude, longitude, feature_code, country_code, admin1_code, admin2_code, population, elevation, timezone, modification_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insertSpatial = db.prepare('INSERT INTO poi_rtree (id, min_longitude, max_longitude, min_latitude, max_latitude) VALUES (?, ?, ?, ?, ?)');
    const insertBatch = (rows: Array<[string, number, string, string, number, number, string, string, string, string, number, number, string, string]>): void => {
      db.exec('BEGIN IMMEDIATE;');
      try {
        for (const row of rows) {
          const inserted = insertPoi.run(...row);
          insertSpatial.run(Number(inserted.lastInsertRowid), row[5], row[5], row[4], row[4]);
        }
        db.exec('COMMIT;');
      } catch (error) {
        try { db.exec('ROLLBACK;'); } catch { /* Preserve the original batch error. */ }
        throw error;
      }
    };

    const insertSource = db.prepare('INSERT INTO poi_sources (source_id, source_name, enabled) VALUES (?, ?, ?)');
    for (const source of previousSources) insertSource.run(...source);
    const insertCustom = db.prepare('INSERT INTO pois (source_id, geonameid, name, ascii_name, latitude, longitude, feature_code, feature_class, country_code, admin1_code, admin2_code, population, elevation, timezone, modification_date, category_id, category_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const poi of previousCustomPois) {
      const inserted = insertCustom.run('custom', poi.id, poi.name, poi.asciiName, poi.latitude, poi.longitude, poi.featureCode, poi.featureClass, '', '', '', 0, 0, '', '', poi.categoryId ?? null, poi.categoryName ?? null);
      insertSpatial.run(Number(inserted.lastInsertRowid), poi.longitude, poi.longitude, poi.latitude, poi.latitude);
    }
    preservePocketNavigationData(databasePath, db);
    let batch: Array<[string, number, string, string, number, number, string, string, string, string, number, number, string, string]> = [];
    const sourceStream = createReadStream(sourcePath);
    const input = createInterface({ input: sourceStream, crlfDelay: Infinity });
    onProgress?.({ phase: 'reading', processedBytes: 0, totalBytes: sourceSize, importedPois: 0, percent: 0 });
    for await (const line of input) {
      const fields = line.replace(/^\uFEFF/, '').split('\t');
      if (fields.length < 19 || fields[6] !== 'S') continue;
      const id = Number(fields[0]);
      const name = fields[1];
      const latitude = Number(fields[4]);
      const longitude = Number(fields[5]);
      if (!Number.isSafeInteger(id) || !name || !Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
      const population = Number(fields[14]);
      const elevation = Number(fields[15]);
      batch.push(['geonames', id, name, fields[2] || name, latitude, longitude, fields[7] || '', fields[8] || '', fields[10] || '', fields[11] || '', Number.isFinite(population) ? population : 0, Number.isFinite(elevation) ? elevation : 0, fields[17] || '', fields[18] || '']);
      if (batch.length >= BATCH_SIZE) {
        insertBatch(batch);
        poiCount += batch.length;
        batch = [];
        const processedBytes = Math.min(sourceSize, sourceStream.bytesRead);
        lastProcessedBytes = processedBytes;
        onProgress?.({
          phase: 'reading',
          processedBytes,
          totalBytes: sourceSize,
          importedPois: poiCount,
          percent: Math.min(99, Math.floor(processedBytes / sourceSize * 100))
        });
        await new Promise<void>(resolveYield => setImmediate(resolveYield));
      }
    }
    if (batch.length) {
      insertBatch(batch);
      poiCount += batch.length;
    }
    onProgress?.({ phase: 'finalizing', processedBytes: sourceSize, totalBytes: sourceSize, importedPois: poiCount, percent: 99 });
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
    db.prepare('INSERT INTO import_metadata VALUES (1, ?, ?, ?, ?, ?, ?)').run(canonicalSourcePath(sourcePath), sourceModified, sourceSize, Date.now(), poiCount, SCHEMA_VERSION);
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
    onProgress?.({ phase: 'complete', processedBytes: sourceSize, totalBytes: sourceSize, importedPois: poiCount, percent: 100 });
    return { ...readStatus(databasePath, sourcePath, sourceModified, sourceSize), state: 'updated' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    onProgress?.({
      phase: 'error',
      processedBytes: lastProcessedBytes,
      totalBytes: sourceSize,
      importedPois: poiCount,
      percent: Math.min(99, Math.floor(lastProcessedBytes / sourceSize * 100)),
      error: message
    });
    try { db.close(); } catch { /* Preserve the import error. */ }
    rmSync(temporaryPath, { force: true });
    throw error;
  }
};


/**
 * Removes only POIs that can be restored from an opened resource package.
 * Custom POIs and their spatial-index rows are deliberately left untouched.
 * GeoNames import metadata is invalidated so the next package scan imports it
 * again even when allCountries.txt itself has not changed.
 */
export const removeImportableGeoNamesPoiData = (databasePath: string): void => {
  if (!existsSync(databasePath)) return;
  const db = new DatabaseSync(databasePath);
  try {
    db.exec('PRAGMA busy_timeout = 10000; BEGIN IMMEDIATE;');
    try {
      const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
        .map(row => String(row['name'] ?? '')));
      if (tables.has('pois') && tables.has('poi_rtree')) {
        // Clearing and bulk-rebuilding the RTree is substantially faster than
        // deleting hundreds of thousands of virtual-table rows through a
        // correlated subquery. Reinsert every remaining source, including all
        // manually managed Custom POIs, with their original coordinates.
        db.exec(`
          DELETE FROM pois WHERE source_id = 'geonames';
          DELETE FROM poi_rtree;
          INSERT INTO poi_rtree (id, min_longitude, max_longitude, min_latitude, max_latitude)
          SELECT poi_id, longitude, longitude, latitude, latitude FROM pois;
        `);
      }
      if (tables.has('import_metadata')) {
        db.exec("UPDATE import_metadata SET source_path = '', source_modified = -1, source_size = -1, imported_at = 0, poi_count = 0 WHERE id = 1;");
      }
      if (tables.has('pocketnavigation_poi_rtree')) {
        db.exec('DELETE FROM pocketnavigation_poi_rtree;');
      }
      if (tables.has('pocketnavigation_pois')) {
        db.exec('DELETE FROM pocketnavigation_pois;');
      }
      if (tables.has('pocketnavigation_categories')) {
        // Category rows own the imported BMP paths. Removing them clears all
        // references to the previous source directory without deleting files.
        db.exec('DELETE FROM pocketnavigation_categories;');
      }
      if (tables.has('poi_sources')) {
        db.prepare("DELETE FROM poi_sources WHERE source_id = 'pocketnavigation'").run();
      }
      db.exec('COMMIT;');
    } catch (error) {
      try { db.exec('ROLLBACK;'); } catch { /* Preserve the original error. */ }
      throw error;
    }
  } finally {
    db.close();
  }
};

export const getGeoNamesPoiDatabasePath = (userDataPath: string): string => join(userDataPath, 'data', 'geonames-poi.sqlite');

export interface GeoNamesPoi {
  sourceId: string;
  id: number;
  name: string;
  asciiName: string;
  latitude: number;
  longitude: number;
  featureClass: string;
  featureCode: string;
  countryCode: string;
  admin1Code: string;
  admin2Code: string;
  population: number;
  elevation: number;
  timezone: string;
  modificationDate: string;
  categoryId?: string;
  categoryName?: string;
}

export interface CustomGeoNamesPoiInput {
  name: string;
  latitude: number;
  longitude: number;
  featureClass: string;
  featureCode: string;
  sourceType?: 'geonames' | 'pocketnavigation';
  categoryId?: string;
  categoryName?: string;
}

const customPoiSchemaReady = new Set<string>();
const ensureCustomPoiSchema = (databasePath: string): void => {
  if (!existsSync(databasePath) || customPoiSchemaReady.has(databasePath)) return;
  const db = new DatabaseSync(databasePath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const columns = new Set(db.prepare('PRAGMA table_info(pois)').all().map(row => String(row['name'] ?? '')));
    if (!columns.has('feature_class')) db.exec("ALTER TABLE pois ADD COLUMN feature_class TEXT NOT NULL DEFAULT 'S'");
    if (!columns.has('category_id')) db.exec('ALTER TABLE pois ADD COLUMN category_id TEXT');
    if (!columns.has('category_name')) db.exec('ALTER TABLE pois ADD COLUMN category_name TEXT');
    db.exec("INSERT OR IGNORE INTO poi_sources (source_id, source_name, enabled) VALUES ('custom', 'User defined custom POI', 1)");
    customPoiSchemaReady.add(databasePath);
  } finally {
    db.close();
  }
};

const readCustomPoisForImport = (databasePath: string): GeoNamesPoi[] => {
  if (!existsSync(databasePath)) return [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    const hasCustomSource = db.prepare("SELECT 1 FROM poi_sources WHERE source_id = 'custom'").get();
    if (!hasCustomSource) return [];
    const columns = new Set(db.prepare('PRAGMA table_info(pois)').all().map(row => String(row['name'] ?? '')));
    const featureClassExpression = columns.has('feature_class') ? 'feature_class' : "'S'";
    const categoryIdExpression = columns.has('category_id') ? 'category_id' : 'NULL';
    const categoryNameExpression = columns.has('category_name') ? 'category_name' : 'NULL';
    return db.prepare(`
      SELECT geonameid AS id, name, ascii_name AS asciiName, latitude, longitude,
             feature_code AS featureCode, ${featureClassExpression} AS featureClass,
             ${categoryIdExpression} AS categoryId, ${categoryNameExpression} AS categoryName
      FROM pois WHERE source_id = 'custom' ORDER BY poi_id
    `).all().map(row => ({
      sourceId: 'custom', id: Number(row['id']), name: String(row['name'] ?? ''),
      asciiName: String(row['asciiName'] ?? ''), latitude: Number(row['latitude']),
      longitude: Number(row['longitude']), featureClass: String(row['featureClass'] ?? 'S'), featureCode: String(row['featureCode'] ?? ''),
      countryCode: '', admin1Code: '', admin2Code: '', population: 0, elevation: 0,
      timezone: '', modificationDate: '',
      categoryId: String(row['categoryId'] ?? '') || undefined,
      categoryName: String(row['categoryName'] ?? '') || undefined
    }));
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* Ignore a read-only close failure. */ }
  }
};

export const getCustomGeoNamesPois = (databasePath: string): GeoNamesPoi[] => {
  if (!existsSync(databasePath)) return [];
  ensureCustomPoiSchema(databasePath);
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    return db.prepare(`
      SELECT geonameid AS id, name, ascii_name AS asciiName, latitude, longitude,
             feature_code AS featureCode, feature_class AS featureClass,
             category_id AS categoryId, category_name AS categoryName
      FROM pois WHERE source_id = 'custom' ORDER BY poi_id
    `).all().map(row => ({
      sourceId: 'custom', id: Number(row['id']), name: String(row['name'] ?? ''),
      asciiName: String(row['asciiName'] ?? ''), latitude: Number(row['latitude']),
      longitude: Number(row['longitude']), featureClass: String(row['featureClass'] ?? 'S'),
      featureCode: String(row['featureCode'] ?? ''), countryCode: '', admin1Code: '',
      admin2Code: '', population: 0, elevation: 0, timezone: '', modificationDate: '',
      categoryId: String(row['categoryId'] ?? '') || undefined,
      categoryName: String(row['categoryName'] ?? '') || undefined
    }));
  } finally {
    try { db?.close(); } catch { /* Ignore a read-only close failure. */ }
  }
};

export const addCustomGeoNamesPoi = (databasePath: string, input: CustomGeoNamesPoiInput): GeoNamesPoi => {
  if (!existsSync(databasePath)) throw new Error('The GeoNames POI database has not been prepared.');
  ensureCustomPoiSchema(databasePath);
  const name = input.name.trim();
  if (!name || name.length > 160) throw new Error('A POI name of 1–160 characters is required.');
  if (!Number.isFinite(input.latitude) || input.latitude < -90 || input.latitude > 90
    || !Number.isFinite(input.longitude) || input.longitude < -180 || input.longitude > 180) {
    throw new Error('The POI coordinates are invalid.');
  }
  const sourceType = input.sourceType ?? 'geonames';
  const categoryId = sourceType === 'pocketnavigation' ? String(input.categoryId ?? '').trim() : '';
  if (sourceType === 'pocketnavigation') {
    if (!/^pn-[a-z0-9-]{1,80}$/.test(categoryId)) throw new Error('A valid Pocketnavigation category is required.');
  } else if (sourceType !== 'geonames' || !/^[A-Z]$/.test(input.featureClass) || !/^[A-Z0-9]{1,10}$/.test(input.featureCode)) {
    throw new Error('The GeoNames feature code is invalid.');
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(databasePath);
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec("INSERT OR IGNORE INTO poi_sources (source_id, source_name, enabled) VALUES ('custom', 'Custom POIs', 1)");
    const id = Number((db.prepare("SELECT COALESCE(MIN(geonameid), 0) - 1 AS id FROM pois WHERE source_id = 'custom'").get() as { id: number }).id);
    db.exec('BEGIN IMMEDIATE;');
    try {
      const result = db.prepare(`
        INSERT INTO pois (source_id, geonameid, name, ascii_name, latitude, longitude, feature_code, feature_class,
                          country_code, admin1_code, admin2_code, population, elevation, timezone, modification_date,
                          category_id, category_name)
        VALUES ('custom', ?, ?, ?, ?, ?, ?, ?, '', '', '', 0, 0, '', '', ?, ?)
      `).run(id, name, name, input.latitude, input.longitude,
        sourceType === 'pocketnavigation' ? 'PN' : input.featureCode,
        sourceType === 'pocketnavigation' ? 'P' : input.featureClass,
        categoryId || null, categoryId ? (input.categoryName ?? categoryId) : null);
      db.prepare('INSERT INTO poi_rtree (id, min_longitude, max_longitude, min_latitude, max_latitude) VALUES (?, ?, ?, ?, ?)')
        .run(Number(result.lastInsertRowid), input.longitude, input.longitude, input.latitude, input.latitude);
      db.exec('COMMIT;');
    } catch (error) {
      try { db.exec('ROLLBACK;'); } catch { /* Preserve original error. */ }
      throw error;
    }
    return {
      sourceId: 'custom', id, name, asciiName: name, latitude: input.latitude, longitude: input.longitude,
      featureClass: sourceType === 'pocketnavigation' ? 'P' : input.featureClass,
      featureCode: sourceType === 'pocketnavigation' ? 'PN' : input.featureCode, countryCode: '', admin1Code: '',
      admin2Code: '', population: 0, elevation: 0, timezone: '', modificationDate: '',
      categoryId: categoryId || undefined, categoryName: categoryId ? (input.categoryName ?? categoryId) : undefined
    };
  } finally {
    try { db?.close(); } catch { /* Ignore close errors after write. */ }
  }
};

export const updateCustomGeoNamesPoi = (
  databasePath: string,
  id: number,
  input: Pick<CustomGeoNamesPoiInput, 'name' | 'latitude' | 'longitude'>
): GeoNamesPoi => {
  if (!existsSync(databasePath)) throw new Error('The GeoNames POI database has not been prepared.');
  ensureCustomPoiSchema(databasePath);
  if (!Number.isSafeInteger(id) || id >= 0) throw new Error('The custom POI ID is invalid.');
  const name = input.name.trim();
  if (!name || name.length > 160) throw new Error('A POI name of 1–160 characters is required.');
  if (!Number.isFinite(input.latitude) || input.latitude < -90 || input.latitude > 90
    || !Number.isFinite(input.longitude) || input.longitude < -180 || input.longitude > 180) {
    throw new Error('The POI coordinates are invalid.');
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(databasePath);
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
    try {
      const row = db.prepare(`
        SELECT poi_id AS poiId, feature_class AS featureClass, feature_code AS featureCode,
               category_id AS categoryId, category_name AS categoryName
        FROM pois WHERE source_id = 'custom' AND geonameid = ?
      `).get(id) as { poiId: number; featureClass: string; featureCode: string; categoryId: string | null; categoryName: string | null } | undefined;
      if (!row) throw new Error('The custom POI no longer exists.');
      db.prepare(`
        UPDATE pois SET name = ?, ascii_name = ?, latitude = ?, longitude = ?
        WHERE poi_id = ? AND source_id = 'custom'
      `).run(name, name, input.latitude, input.longitude, row.poiId);
      db.prepare(`
        UPDATE poi_rtree SET min_longitude = ?, max_longitude = ?, min_latitude = ?, max_latitude = ?
        WHERE id = ?
      `).run(input.longitude, input.longitude, input.latitude, input.latitude, row.poiId);
      db.exec('COMMIT;');
      return {
        sourceId: 'custom', id, name, asciiName: name, latitude: input.latitude, longitude: input.longitude,
        featureClass: row.featureClass, featureCode: row.featureCode,
        countryCode: '', admin1Code: '', admin2Code: '', population: 0, elevation: 0,
        timezone: '', modificationDate: '', categoryId: row.categoryId ?? undefined,
        categoryName: row.categoryName ?? undefined
      };
    } catch (error) {
      try { db.exec('ROLLBACK;'); } catch { /* Preserve original error. */ }
      throw error;
    }
  } finally {
    try { db?.close(); } catch { /* Ignore close errors after write. */ }
  }
};

export const removeCustomGeoNamesPoi = (databasePath: string, id: number): void => {
  if (!existsSync(databasePath)) throw new Error('The GeoNames POI database has not been prepared.');
  ensureCustomPoiSchema(databasePath);
  if (!Number.isSafeInteger(id) || id >= 0) throw new Error('The custom POI ID is invalid.');
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(databasePath);
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
    try {
      const row = db.prepare("SELECT poi_id FROM pois WHERE source_id = 'custom' AND geonameid = ?").get(id) as { poi_id: number } | undefined;
      if (!row) throw new Error('The custom POI no longer exists.');
      db.prepare('DELETE FROM poi_rtree WHERE id = ?').run(row.poi_id);
      db.prepare("DELETE FROM pois WHERE poi_id = ? AND source_id = 'custom'").run(row.poi_id);
      db.exec('COMMIT;');
    } catch (error) {
      try { db.exec('ROLLBACK;'); } catch { /* Preserve original error. */ }
      throw error;
    }
  } finally {
    try { db?.close(); } catch { /* Ignore close errors after write. */ }
  }
};

export const queryGeoNamesPois = (
  databasePath: string,
  bounds: [number, number, number, number],
  limit = 3000
): GeoNamesPoi[] => {
  if (!existsSync(databasePath)) return [];
  ensureCustomPoiSchema(databasePath);
  const [west, south, east, north] = bounds;
  if (![west, south, east, north].every(Number.isFinite) || south > north || west > east) return [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    const boundedLimit = Math.max(1, Math.min(10000, Math.round(limit)));
    // A single global LIMIT biases dense viewports toward the first RTree
    // region returned by SQLite. Divide the viewport into a regular grid and
    // take the same maximum number of high-value POIs from every cell.
    const gridColumns = 12;
    const gridRows = 8;
    const perCellLimit = Math.max(1, Math.ceil(boundedLimit / (gridColumns * gridRows)));
    const rows = db.prepare(`
      WITH candidates AS (
        SELECT p.source_id AS sourceId, p.geonameid AS id, p.name, p.ascii_name AS asciiName,
               p.latitude, p.longitude, p.feature_class AS featureClass, p.feature_code AS featureCode,
               p.country_code AS countryCode, p.admin1_code AS admin1Code, p.admin2_code AS admin2Code,
               p.population AS population, p.elevation AS elevation, p.timezone AS timezone,
               p.modification_date AS modificationDate,
               MIN(${gridColumns - 1}, MAX(0, CAST((p.longitude - ?) / MAX(?, 0.000001) * ${gridColumns} AS INTEGER))) AS cellX,
               MIN(${gridRows - 1}, MAX(0, CAST((p.latitude - ?) / MAX(?, 0.000001) * ${gridRows} AS INTEGER))) AS cellY
        FROM poi_rtree r
        JOIN pois p ON p.poi_id = r.id
        JOIN poi_sources s ON s.source_id = p.source_id AND s.enabled = 1
        WHERE p.source_id <> 'custom'
          AND r.max_longitude >= ? AND r.min_longitude <= ?
          AND r.max_latitude >= ? AND r.min_latitude <= ?
      ),
      ranked AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY cellX, cellY ORDER BY population DESC, id) AS cellRank
        FROM candidates
      )
      SELECT sourceId, id, name, asciiName, latitude, longitude, featureClass, featureCode,
             countryCode, admin1Code, admin2Code, population, elevation, timezone, modificationDate
      FROM ranked
      WHERE cellRank <= ?
      ORDER BY cellY, cellX, cellRank
      LIMIT ?
    `).all(west, east - west, south, north - south, west, east, south, north, perCellLimit, boundedLimit);
    return rows.map(row => ({
      sourceId: String(row['sourceId'] ?? ''),
      id: Number(row['id']),
      name: String(row['name'] ?? ''),
      asciiName: String(row['asciiName'] ?? ''),
      latitude: Number(row['latitude']),
      longitude: Number(row['longitude']),
      featureClass: String(row['featureClass'] ?? 'S'),
      featureCode: String(row['featureCode'] ?? ''),
      countryCode: String(row['countryCode'] ?? ''),
      admin1Code: String(row['admin1Code'] ?? ''),
      admin2Code: String(row['admin2Code'] ?? ''),
      population: Number(row['population'] ?? 0),
      elevation: Number(row['elevation'] ?? 0),
      timezone: String(row['timezone'] ?? ''),
      modificationDate: String(row['modificationDate'] ?? '')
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
    db = new DatabaseSync(databasePath);
    db.exec("INSERT OR IGNORE INTO poi_sources (source_id, source_name, enabled) VALUES ('custom', 'User defined custom POI', 1)");
    db.exec("UPDATE poi_sources SET source_name = 'User defined custom POI' WHERE source_id = 'custom'");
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


export interface GeoNamesFeatureCode {
  fullCode: string;
  featureClass: string;
  featureCode: string;
  featureName: string;
  featureDescription: string;
}

const GEO_NAMES_FEATURE_CODES_URL = 'https://download.geonames.org/export/dump/featureCodes_en.txt';
let featureCodeImportPromise: Promise<void> | null = null;

const ensureGeoNamesFeatureCodeTable = async (databasePath: string): Promise<void> => {
  if (!existsSync(databasePath)) throw new Error('The GeoNames POI database has not been prepared.');
  let db = new DatabaseSync(databasePath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS geonames_feature_codes (
        full_code TEXT PRIMARY KEY,
        feature_class TEXT NOT NULL,
        feature_code TEXT NOT NULL,
        feature_name TEXT NOT NULL,
        feature_description TEXT NOT NULL,
        UNIQUE(feature_class, feature_code)
      );
      CREATE INDEX IF NOT EXISTS geonames_feature_codes_code_idx
        ON geonames_feature_codes(feature_code);
    `);
    const count = Number((db.prepare('SELECT COUNT(*) AS count FROM geonames_feature_codes').get() as { count: number }).count);
    if (count > 0) return;
  } finally {
    db.close();
  }

  if (!featureCodeImportPromise) {
    featureCodeImportPromise = (async (): Promise<void> => {
      const response = await fetch(GEO_NAMES_FEATURE_CODES_URL, { signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error('GeoNames feature-code download failed: HTTP ' + response.status);
      const source = await response.text();
      const rows: Array<[string, string, string, string, string]> = [];
      for (const line of source.replace(/^\uFEFF/, '').split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [fullCode = '', featureName = '', featureDescription = ''] = line.split('\t');
        const separator = fullCode.indexOf('.');
        if (separator !== 1 || !featureName.trim()) continue;
        const featureClass = fullCode.slice(0, separator);
        const featureCode = fullCode.slice(separator + 1);
        if (!/^[A-Z]$/.test(featureClass) || !/^[A-Z0-9]{1,10}$/.test(featureCode)) continue;
        rows.push([fullCode, featureClass, featureCode, featureName.trim(), featureDescription.trim()]);
      }
      if (rows.length < 600) throw new Error('GeoNames feature-code download was incomplete (' + rows.length + ' entries).');
      const target = new DatabaseSync(databasePath);
      try {
        target.exec('PRAGMA busy_timeout = 5000;');
        target.exec('BEGIN IMMEDIATE;');
        try {
          target.exec('DELETE FROM geonames_feature_codes;');
          const insert = target.prepare('INSERT INTO geonames_feature_codes (full_code, feature_class, feature_code, feature_name, feature_description) VALUES (?, ?, ?, ?, ?)');
          for (const row of rows) insert.run(...row);
          target.exec('COMMIT;');
        } catch (error) {
          target.exec('ROLLBACK;');
          throw error;
        }
      } finally {
        target.close();
      }
    })().finally(() => { featureCodeImportPromise = null; });
  }
  await featureCodeImportPromise;
};

export const getGeoNamesFeatureCodes = async (databasePath: string): Promise<GeoNamesFeatureCode[]> => {
  await ensureGeoNamesFeatureCodeTable(databasePath);
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return db.prepare(`
      SELECT full_code AS fullCode, feature_class AS featureClass, feature_code AS featureCode,
             feature_name AS featureName, feature_description AS featureDescription
      FROM geonames_feature_codes
      ORDER BY feature_class, feature_code
    `).all().map(row => ({
      fullCode: String(row['fullCode'] ?? ''),
      featureClass: String(row['featureClass'] ?? ''),
      featureCode: String(row['featureCode'] ?? ''),
      featureName: String(row['featureName'] ?? ''),
      featureDescription: String(row['featureDescription'] ?? '')
    }));
  } finally {
    db.close();
  }
};

export const getGeoNamesFeatureCode = async (
  databasePath: string,
  featureClass: string,
  featureCode: string
): Promise<GeoNamesFeatureCode | null> => {
  if (!/^[A-Z]$/.test(featureClass) || !/^[A-Z0-9]{1,10}$/.test(featureCode)) return null;
  await ensureGeoNamesFeatureCodeTable(databasePath);
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = db.prepare(`
      SELECT full_code AS fullCode, feature_class AS featureClass, feature_code AS featureCode,
             feature_name AS featureName, feature_description AS featureDescription
      FROM geonames_feature_codes
      WHERE feature_class = ? AND feature_code = ?
      LIMIT 1
    `).get(featureClass, featureCode) as Record<string, unknown> | undefined;
    return row ? {
      fullCode: String(row['fullCode'] ?? ''),
      featureClass: String(row['featureClass'] ?? ''),
      featureCode: String(row['featureCode'] ?? ''),
      featureName: String(row['featureName'] ?? ''),
      featureDescription: String(row['featureDescription'] ?? '')
    } : null;
  } finally {
    db.close();
  }
};
