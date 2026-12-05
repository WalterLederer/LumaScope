import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { TextDecoder } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

export interface PocketNavigationPoi {
  sourceId: 'pocketnavigation';
  id: number;
  name: string;
  asciiName: string;
  latitude: number;
  longitude: number;
  featureClass: 'P';
  featureCode: string;
  countryCode: string;
  admin1Code: string;
  admin2Code: string;
  population: number;
  elevation: number;
  timezone: string;
  modificationDate: string;
  categoryId: string;
  categoryName: string;
}

export interface PocketNavigationCategory {
  categoryId: string;
  categoryName: string;
  iconPath: string;
  poiCount: number;
}

export interface PocketNavigationImportProgress {
  phase: 'processing' | 'complete';
  processedFiles: number;
  totalFiles: number;
  currentFile: string;
  importedPois: number;
  percent: number;
}

export interface PocketNavigationImportResult {
  categoryCount: number;
  importedPois: number;
  unchangedCategories: number;
  errors: string[];
}

const normalizeCategoryId = (name: string): string => {
  const slug = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
  return 'pn-' + (slug || 'category');
};

const parseCsvRow = (line: string): string[] => {
  const fields: string[] = [];
  let value = '';
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (character === '"') {
      if (quoted && line[index + 1] === '"') {
        value += '"';
        index++;
      } else {
        quoted = !quoted;
      }
    } else if (character === ',' && !quoted) {
      fields.push(value);
      value = '';
    } else {
      value += character;
    }
  }
  fields.push(value);
  return fields;
};

const detectCsvEncoding = async (csvPath: string): Promise<'utf8' | 'latin1'> => {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    for await (const chunk of createReadStream(csvPath)) {
      decoder.decode(chunk, { stream: true });
    }
    decoder.decode();
    return 'utf8';
  } catch {
    // Pocketnavigation's legacy CSV exports are commonly Windows-1252.
    // Latin-1 preserves German umlauts (Ä/Ö/Ü/ä/ö/ü/ß) byte-for-byte and
    // provides the same mappings for those characters.
    return 'latin1';
  }
};

const ensureSchema = (databasePath: string): void => {
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pocketnavigation_categories (
        category_id TEXT PRIMARY KEY,
        category_name TEXT NOT NULL,
        source_directory TEXT NOT NULL,
        icon_path TEXT NOT NULL,
        csv_path TEXT NOT NULL,
        csv_modified REAL NOT NULL,
        csv_size INTEGER NOT NULL,
        import_version INTEGER NOT NULL DEFAULT 0,
        icon_modified REAL NOT NULL DEFAULT 0,
        icon_size INTEGER NOT NULL DEFAULT 0,
        poi_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS pocketnavigation_pois (
        poi_id INTEGER PRIMARY KEY AUTOINCREMENT,
        category_id TEXT NOT NULL REFERENCES pocketnavigation_categories(category_id),
        name TEXT NOT NULL,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS pocketnavigation_pois_category_idx
        ON pocketnavigation_pois(category_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS pocketnavigation_poi_rtree
        USING rtree(id, min_longitude, max_longitude, min_latitude, max_latitude);
      INSERT OR IGNORE INTO poi_sources (source_id, source_name, enabled)
        VALUES ('pocketnavigation', 'Pocketnavigation', 1);
    `);
    const columns = new Set(db.prepare('PRAGMA table_info(pocketnavigation_categories)').all()
      .map(row => String(row['name'] ?? '')));
    if (!columns.has('import_version')) db.exec('ALTER TABLE pocketnavigation_categories ADD COLUMN import_version INTEGER NOT NULL DEFAULT 0');\n    if (!columns.has('import_version')) db.exec('ALTER TABLE pocketnavigation_categories ADD COLUMN import_version INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('icon_modified')) db.exec('ALTER TABLE pocketnavigation_categories ADD COLUMN icon_modified REAL NOT NULL DEFAULT 0');
    if (!columns.has('icon_size')) db.exec('ALTER TABLE pocketnavigation_categories ADD COLUMN icon_size INTEGER NOT NULL DEFAULT 0');
  } finally {
    db.close();
  }
};

export const importPocketNavigationPois = async (
  databasePath: string,
  directoryPath: string,
  onProgress?: (progress: PocketNavigationImportProgress) => void
): Promise<PocketNavigationImportResult> => {
  if (!existsSync(databasePath)) throw new Error('The POI database has not been prepared.');
  const directory = resolve(directoryPath);
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    throw new Error('Pocketnavigation POI directory not found: ' + directory);
  }
  ensureSchema(databasePath);
  const files = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile());
  const bmpByStem = new Map<string, string>();
  for (const entry of files) {
    if (extname(entry.name).toLowerCase() === '.bmp') {
      bmpByStem.set(basename(entry.name, extname(entry.name)).toLocaleLowerCase(), entry.name);
    }
  }
  const csvFiles = files.filter(entry => extname(entry.name).toLowerCase() === '.csv')
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  const result: PocketNavigationImportResult = {
    categoryCount: 0, importedPois: 0, unchangedCategories: 0, errors: []
  };
  const reportProgress = (processedFiles: number, currentFile: string, phase: 'processing' | 'complete' = 'processing'): void => {
    onProgress?.({ phase, processedFiles, totalFiles: csvFiles.length, currentFile,
      importedPois: result.importedPois, percent: csvFiles.length ? Math.floor(processedFiles / csvFiles.length * 100) : 100 });
  };
  reportProgress(0, '');
  const db = new DatabaseSync(databasePath);
  try {
    db.exec('PRAGMA busy_timeout = 10000;');
    const readCategory = db.prepare(`
      SELECT csv_path AS csvPath, csv_modified AS csvModified, csv_size AS csvSize,
             import_version AS importVersion, icon_path AS iconPath, icon_modified AS iconModified, icon_size AS iconSize,
             poi_count AS poiCount
      FROM pocketnavigation_categories WHERE category_id = ?
    `);
    const upsertCategory = db.prepare(`
      INSERT INTO pocketnavigation_categories
        (category_id, category_name, source_directory, icon_path, csv_path, csv_modified, csv_size, import_version, icon_modified, icon_size, poi_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0)
      ON CONFLICT(category_id) DO UPDATE SET
        category_name = excluded.category_name,
        source_directory = excluded.source_directory,
        icon_path = excluded.icon_path,
        csv_path = excluded.csv_path,
        csv_modified = excluded.csv_modified,
        csv_size = excluded.csv_size,
        import_version = excluded.import_version,
        icon_modified = excluded.icon_modified,
        icon_size = excluded.icon_size
    `);
    const deletePois = db.prepare('DELETE FROM pocketnavigation_pois WHERE category_id = ?');
    const deleteSpatial = db.prepare(`
      DELETE FROM pocketnavigation_poi_rtree
      WHERE id IN (SELECT poi_id FROM pocketnavigation_pois WHERE category_id = ?)
    `);
    const insertPoi = db.prepare('INSERT INTO pocketnavigation_pois (category_id, name, latitude, longitude) VALUES (?, ?, ?, ?)');
    const insertSpatial = db.prepare(`
      INSERT INTO pocketnavigation_poi_rtree (id, min_longitude, max_longitude, min_latitude, max_latitude)
      VALUES (?, ?, ?, ?, ?)
    `);
    const updateCount = db.prepare('UPDATE pocketnavigation_categories SET poi_count = ? WHERE category_id = ?');

    let processedFiles = 0;
    for (const entry of csvFiles) {
      const categoryName = basename(entry.name, extname(entry.name));
      const categoryId = normalizeCategoryId(categoryName);
      const csvPath = join(directory, entry.name);
      const csvStats = statSync(csvPath);
      const bmpName = bmpByStem.get(categoryName.toLocaleLowerCase());
      if (!bmpName) {
        result.errors.push(categoryName + ': matching BMP icon not found.');
        processedFiles++;
        reportProgress(processedFiles, categoryName);
        continue;
      }
      const bmpPath = join(directory, bmpName);
      const bmpStats = statSync(bmpPath);
      const iconPath = relative(directory, bmpPath).split(/[\\/]/).join('/');
      const previous = readCategory.get(categoryId) as {
        csvPath: string; csvModified: number; csvSize: number; importVersion: number; iconPath: string; iconModified: number; iconSize: number; poiCount: number;
      } | undefined;
      if (previous && Number(previous.importVersion ?? 0) >= 1 && previous.csvPath === csvPath && previous.csvModified === csvStats.mtimeMs
        && previous.csvSize === csvStats.size && previous.iconPath === iconPath
        && previous.iconModified === bmpStats.mtimeMs && previous.iconSize === bmpStats.size) {
        result.categoryCount++;
        result.unchangedCategories++;
        result.importedPois += Number(previous.poiCount ?? 0);
        processedFiles++;
        reportProgress(processedFiles, categoryName);
        continue;
      }

      const csvEncoding = await detectCsvEncoding(csvPath);
      db.exec('BEGIN IMMEDIATE;');
      let imported = 0;
      try {
        deleteSpatial.run(categoryId);
        deletePois.run(categoryId);
        upsertCategory.run(categoryId, categoryName, directory, iconPath, csvPath, csvStats.mtimeMs, csvStats.size, bmpStats.mtimeMs, bmpStats.size);
        const input = createInterface({ input: createReadStream(csvPath, { encoding: csvEncoding }), crlfDelay: Infinity });
        for await (const rawLine of input) {
          const line = rawLine.replace(/^\uFEFF/, '').trim();
          if (!line) continue;
          const fields = parseCsvRow(line);
          if (fields.length !== 3) continue;
          const longitude = Number(fields[0].trim());
          const latitude = Number(fields[1].trim());
          const name = fields[2].trim();
          if (!name || !Number.isFinite(longitude) || longitude < -180 || longitude > 180
            || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) continue;
          const inserted = insertPoi.run(categoryId, name, latitude, longitude);
          insertSpatial.run(Number(inserted.lastInsertRowid), longitude, longitude, latitude, latitude);
          imported++;
        }
        updateCount.run(imported, categoryId);
        db.exec('COMMIT;');
      } catch (error) {
        try { db.exec('ROLLBACK;'); } catch { /* Preserve the original import error. */ }
        throw error;
      }
      result.categoryCount++;
      result.importedPois += imported;
      processedFiles++;
      reportProgress(processedFiles, categoryName);
      if (processedFiles % 10 === 0) await new Promise<void>(resolveYield => setImmediate(resolveYield));
    }
    reportProgress(csvFiles.length, '', 'complete');
  } finally {
    db.close();
  }
  return result;
};

export const preservePocketNavigationData = (sourcePath: string, target: DatabaseSync): void => {
  if (!existsSync(sourcePath)) return;
  target.prepare('ATTACH DATABASE ? AS previous_poi_database').run(sourcePath);
  try {
    const tables = new Set(target.prepare("SELECT name FROM previous_poi_database.sqlite_master WHERE type = 'table'").all()
      .map(row => String(row['name'] ?? '')));
    if (!tables.has('pocketnavigation_categories') || !tables.has('pocketnavigation_pois')
      || !tables.has('pocketnavigation_poi_rtree')) return;
    const categoryColumns = new Set(target.prepare('PRAGMA previous_poi_database.table_info(pocketnavigation_categories)').all()
      .map(row => String(row['name'] ?? '')));
    const iconModified = categoryColumns.has('icon_modified') ? 'icon_modified' : '0';
    const iconSize = categoryColumns.has('icon_size') ? 'icon_size' : '0';
    target.exec(`
      CREATE TABLE IF NOT EXISTS pocketnavigation_categories (
        category_id TEXT PRIMARY KEY,
        category_name TEXT NOT NULL,
        source_directory TEXT NOT NULL,
        icon_path TEXT NOT NULL,
        csv_path TEXT NOT NULL,
        csv_modified REAL NOT NULL,
        csv_size INTEGER NOT NULL,
        icon_modified REAL NOT NULL DEFAULT 0,
        icon_size INTEGER NOT NULL DEFAULT 0,
        poi_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS pocketnavigation_pois (
        poi_id INTEGER PRIMARY KEY AUTOINCREMENT,
        category_id TEXT NOT NULL REFERENCES pocketnavigation_categories(category_id),
        name TEXT NOT NULL,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS pocketnavigation_pois_category_idx
        ON pocketnavigation_pois(category_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS pocketnavigation_poi_rtree
        USING rtree(id, min_longitude, max_longitude, min_latitude, max_latitude);
    `);
    target.exec(`
      INSERT INTO pocketnavigation_categories
        (category_id, category_name, source_directory, icon_path, csv_path,
         csv_modified, csv_size, icon_modified, icon_size, poi_count)
      SELECT category_id, category_name, source_directory, icon_path, csv_path,
             csv_modified, csv_size, ${iconModified}, ${iconSize}, poi_count
      FROM previous_poi_database.pocketnavigation_categories;
      INSERT INTO pocketnavigation_pois
        SELECT poi_id, category_id, name, latitude, longitude
        FROM previous_poi_database.pocketnavigation_pois;
      INSERT INTO pocketnavigation_poi_rtree
        SELECT id, min_longitude, max_longitude, min_latitude, max_latitude
        FROM previous_poi_database.pocketnavigation_poi_rtree;
      INSERT OR IGNORE INTO poi_sources (source_id, source_name, enabled)
        VALUES ('pocketnavigation', 'Pocketnavigation', 1);
    `);
  } finally {
    try { target.exec('DETACH DATABASE previous_poi_database;'); } catch { /* Closing the target connection releases an attached database. */ }
  }
};

export const queryPocketNavigationPois = (
  databasePath: string,
  bounds: [number, number, number, number],
  limit = 3000
): PocketNavigationPoi[] => {
  if (!existsSync(databasePath)) return [];
  const [west, south, east, north] = bounds;
  if (![west, south, east, north].every(Number.isFinite) || south > north || west > east) return [];
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map(row => String(row['name'] ?? '')));
    if (!tables.has('pocketnavigation_pois') || !tables.has('pocketnavigation_categories')
      || !tables.has('pocketnavigation_poi_rtree')) return [];
    const rows = db.prepare(`
      SELECT p.poi_id AS id, p.name, p.latitude, p.longitude,
             c.category_id AS categoryId, c.category_name AS categoryName
      FROM pocketnavigation_poi_rtree r
      JOIN pocketnavigation_pois p ON p.poi_id = r.id
      JOIN pocketnavigation_categories c ON c.category_id = p.category_id
      JOIN poi_sources s ON s.source_id = 'pocketnavigation' AND s.enabled = 1
      WHERE r.max_longitude >= ? AND r.min_longitude <= ?
        AND r.max_latitude >= ? AND r.min_latitude <= ?
      ORDER BY p.poi_id
      LIMIT ?
    `).all(west, east, south, north, Math.max(1, Math.min(10000, Math.round(limit))));
    return rows.map(row => ({
      sourceId: 'pocketnavigation' as const,
      id: Number(row['id']),
      name: String(row['name'] ?? ''),
      asciiName: String(row['name'] ?? ''),
      latitude: Number(row['latitude']),
      longitude: Number(row['longitude']),
      featureClass: 'P' as const,
      featureCode: String(row['categoryId'] ?? ''),
      countryCode: '',
      admin1Code: '',
      admin2Code: '',
      population: 0,
      elevation: 0,
      timezone: '',
      modificationDate: '',
      categoryId: String(row['categoryId'] ?? ''),
      categoryName: String(row['categoryName'] ?? '')
    }));
  } finally {
    db.close();
  }
};

export const getPocketNavigationCategories = (databasePath: string): PocketNavigationCategory[] => {
  if (!existsSync(databasePath)) return [];
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map(row => String(row['name'] ?? '')));
    if (!tables.has('pocketnavigation_categories')) return [];
    return db.prepare(`
      SELECT category_id AS categoryId, category_name AS categoryName,
             icon_path AS iconPath, source_directory AS iconDirectory, poi_count AS poiCount
      FROM pocketnavigation_categories ORDER BY category_name COLLATE NOCASE
    `).all().map(row => ({
      categoryId: String(row['categoryId'] ?? ''),
      categoryName: String(row['categoryName'] ?? ''),
      iconPath: join(String(row['iconDirectory'] ?? ''), String(row['iconPath'] ?? '')),
      poiCount: Number(row['poiCount'] ?? 0)
    }));
  } finally {
    db.close();
  }
};
