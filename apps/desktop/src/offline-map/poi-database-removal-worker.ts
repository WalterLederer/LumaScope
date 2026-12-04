import { parentPort, workerData } from 'node:worker_threads';
import { removeImportableGeoNamesPoiData } from './geonames-poi-database';

if (!parentPort) throw new Error('POI removal worker requires a parent port.');

try {
  const data = workerData as { databasePath?: string };
  if (!data || typeof data.databasePath !== 'string' || !data.databasePath.trim()) {
    throw new Error('A valid POI database path is required.');
  }
  removeImportableGeoNamesPoiData(data.databasePath);
  parentPort.postMessage({ success: true });
} catch (error) {
  parentPort.postMessage({
    success: false,
    error: error instanceof Error ? error.message : String(error)
  });
}
