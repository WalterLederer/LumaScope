import { app } from 'electron';
import { spawn } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { registerAppShutdownTask } from './app/shutdown-tasks';
import { readAppSettings } from './settings/app-settings';

declare const __non_webpack_require__: NodeRequire;

interface AtlasFrame {
  pixels: Buffer;
  width: number;
  height: number;
  stride: number;
  alphaDiagnostics: string;
  nativeQueueWaitMs: number;
  nativeRenderMs: number;
  nodeBufferCopyMs: number;
  runtimeQueueWaitMs?: number;
}

interface AtlasAddon {
  getQtRuntimeInfo: () => Record<string, unknown>;
  probeQtGuiApplication: () => Record<string, unknown>;
  probeQtOpenGlWorkerContext: () => Record<string, unknown>;
  startQtPersistentRuntimeProbe: () => Record<string, unknown>;
  shutdownQtPersistentRuntimeProbe: () => Record<string, unknown>;
  initialize: (resourcesRoot: string, styleFile: string, obfFiles: string[], width: number, height: number) => boolean;
  setActiveObfMaps: (obfFiles: string[]) => boolean;
  setActiveObfMap: (obfFile: string) => boolean;
  resize: (width: number, height: number) => boolean;
  setRenderMode: (mode: 'normal' | 'no-labels' | 'labels-only') => boolean;
  render: (
    longitude: number, latitude: number, zoom: number,
    detailZoom?: number, outputWidth?: number, outputHeight?: number
  ) => Promise<AtlasFrame>;
  shutdown: () => Promise<boolean>;
  getAtlasShutdownStatus: () => string;
}

class AtlasNativeQueue {
  private queue: Promise<void> = Promise.resolve();

  run<T>(operation: () => T | Promise<T>): Promise<{ result: T; queueWaitMs: number }> {
    const queuedAt = performance.now();
    const task = this.queue.then(async () => {
      const queueWaitMs = performance.now() - queuedAt;
      return { result: await operation(), queueWaitMs };
    });
    this.queue = task.then(() => undefined, () => undefined);
    return task;
  }
}


class AtlasProbeRequestScheduler {
  private active = 0;
  private sequence = 0;
  private readonly pending: Array<{
    priority: number;
    sequence: number;
    signal: AbortSignal;
    start: () => void;
    abort: () => void;
  }> = [];

  constructor(private readonly concurrency: number) {}

  get activeCount(): number { return this.active; }
  get queuedCount(): number { return this.pending.length; }

  run<T>(operation: () => Promise<T>, signal: AbortSignal, priority: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const abortError = (): Error => {
        const error = new Error('Offline render task was cancelled.');
        error.name = 'AbortError';
        return error;
      };

      let item: {
        priority: number;
        sequence: number;
        signal: AbortSignal;
        start: () => void;
        abort: () => void;
      };
      item = {
        priority: Number.isFinite(priority) ? priority : 0,
        sequence: ++this.sequence,
        signal,
        start: (): void => {
          signal.removeEventListener('abort', item.abort);
          if (signal.aborted) {
            reject(abortError());
            return;
          }
          this.active++;
          void Promise.resolve()
            .then(operation)
            .then(resolve, reject)
            .finally(() => {
              this.active = Math.max(0, this.active - 1);
              this.pump();
            });
        },
        abort: (): void => {
          const index = this.pending.indexOf(item);
          if (index < 0) return;
          this.pending.splice(index, 1);
          signal.removeEventListener('abort', item.abort);
          reject(abortError());
          this.pump();
        }
      };

      if (signal.aborted) {
        reject(abortError());
        return;
      }

      if (this.active < this.concurrency) {
        item.start();
        return;
      }

      signal.addEventListener('abort', item.abort, { once: true });
      this.pending.push(item);
      this.pending.sort((a, b) => a.priority - b.priority || a.sequence - b.sequence);
      if (signal.aborted) item.abort();
    });
  }

  private pump(): void {
    while (this.active < this.concurrency && this.pending.length) {
      this.pending.shift()?.start();
    }
  }
}

interface ObfMetadataLevel {
  minZoom: number;
  maxZoom: number;
  bounds: string | null;
}

interface ObfMetadataSection {
  levels?: ObfMetadataLevel[];
}

interface ObfMetadata {
  filePath: string;
  metadataAvailable: boolean;
  isBasemap?: boolean;
  sections?: ObfMetadataSection[];
  error?: string;
}

interface ObfCandidate {
  path: string;
  sizeBytes: number;
  isBasemap: boolean;
  coverageArea: number;
  metadata: ObfMetadata;
}

interface ProbeTile {
  z: number;
  x: number;
  y: number;
}

interface TileBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

const TILE_SIZE = 1024;
// Match OsmAndNativeRuntime: render with horizontal label context and a
// latitude-dependent vertical margin, then return the centred 1024px XYZ tile.
const LABEL_OVERSCAN_PIXELS = 192;
const FRAMEBUFFER_WIDTH = TILE_SIZE + LABEL_OVERSCAN_PIXELS * 2;
const MAX_FRAMEBUFFER_HEIGHT = TILE_SIZE + LABEL_OVERSCAN_PIXELS * 2;
const RENDERER_ZOOM_OFFSET = Math.log2(TILE_SIZE / 256);

function getSafeVerticalOverscan(latitude: number, zoom: number): number {
  const clampedLatitude = Math.max(-85.05112878, Math.min(85.05112878, latitude));
  const sinLatitude = Math.sin(clampedLatitude * Math.PI / 180);
  const centerY = 0.5 - Math.log((1 + sinLatitude) / (1 - sinLatitude)) / (4 * Math.PI);
  const zoomCompensation = Math.log2(TILE_SIZE / 256);
  const worldPixelSize = 256 * Math.pow(2, zoom + zoomCompensation);
  const halfOutputHeight = TILE_SIZE / 2;
  const safeTop = Math.max(0, centerY * worldPixelSize - halfOutputHeight);
  const safeBottom = Math.max(0, (1 - centerY) * worldPixelSize - halfOutputHeight);
  const safeVerticalOverscan = Math.floor(Math.min(safeTop, safeBottom));
  return Math.max(0, Math.min(LABEL_OVERSCAN_PIXELS, safeVerticalOverscan));
}
const DEFAULT_PROBE_TILE: ProbeTile = { z: 11, x: 1112, y: 710 };
const WORLD_MAP_MAX_ZOOM = 6;
const METADATA_TIMEOUT_MS = 180000;
const DISTINCT_FOLLOW_UP_TILES_FOR_SELECTED_CANDIDATE = 4;
const MAX_BOUNDARY_TILES_TO_TEST = 4;
const BOUNDARY_TILE_SEARCH_RADIUS = 16;

// Representative XYZ z=11 test points in all nine Austrian federal states.
// Coordinates are derived from the state capitals; metadata ranking is repeated
// independently for every point, so each state gets its own OBF candidate list.
const AUSTRIAN_STATE_TEST_TILES: Array<{ region: string; tile: ProbeTile }> = [
  { region: 'Vienna', tile: { z: 11, x: 1117, y: 710 } },
  { region: 'Lower Austria', tile: { z: 11, x: 1112, y: 710 } },
  { region: 'Burgenland', tile: { z: 11, x: 1118, y: 713 } },
  { region: 'Styria', tile: { z: 11, x: 1111, y: 719 } },
  { region: 'Upper Austria', tile: { z: 11, x: 1105, y: 709 } },
  { region: 'Salzburg', tile: { z: 11, x: 1098, y: 713 } },
  { region: 'Tyrol', tile: { z: 11, x: 1088, y: 718 } },
  { region: 'Vorarlberg', tile: { z: 11, x: 1079, y: 716 } },
  { region: 'Carinthia', tile: { z: 11, x: 1105, y: 723 } }
];

// Additional samples close to state borders, useful for detecting incomplete
// coverage where adjacent OBF files meet.
const AUSTRIAN_BOUNDARY_REGION_TILES: Array<{ region: string; tile: ProbeTile }> = [
  { region: 'Vienna / Lower Austria west', tile: { z: 11, x: 1116, y: 709 } },
  { region: 'Vienna / Lower Austria north', tile: { z: 11, x: 1117, y: 709 } },
  { region: 'Vienna / Lower Austria east', tile: { z: 11, x: 1118, y: 710 } },
  { region: 'Vienna / Lower Austria south', tile: { z: 11, x: 1117, y: 710 } },
  { region: 'Lower Austria / Burgenland', tile: { z: 11, x: 1120, y: 715 } },
  { region: 'Burgenland / Styria', tile: { z: 11, x: 1115, y: 717 } },
  { region: 'Upper Austria / Salzburg', tile: { z: 11, x: 1099, y: 713 } },
  { region: 'Upper Austria / Styria', tile: { z: 11, x: 1105, y: 714 } },
  { region: 'Salzburg / Tyrol', tile: { z: 11, x: 1095, y: 716 } },
  { region: 'Tyrol / Vorarlberg', tile: { z: 11, x: 1082, y: 719 } },
  { region: 'Carinthia / Styria', tile: { z: 11, x: 1106, y: 719 } },
  { region: 'Carinthia / Salzburg', tile: { z: 11, x: 1101, y: 719 } }
];

const encodePathArgument = (value: string): string =>
  'utf8hex:' + Buffer.from(value, 'utf8').toString('hex');

const canonicalPathKey = (value: string): string =>
  path.resolve(value).replace(/\\/g, '/').toLocaleLowerCase('en-US');

function readAllConfiguredObfFiles(): string[] {
  const settings = readAppSettings() as Record<string, unknown>;
  const offline = settings.offline && typeof settings.offline === 'object'
    ? settings.offline as { paths?: unknown }
    : {};
  const entries = Array.isArray(offline.paths) ? offline.paths : [];
  const paths = entries.flatMap(entry => {
    if (!entry || typeof entry !== 'object') return [];
    const item = entry as { type?: unknown; enabled?: unknown; path?: unknown };
    // The probe deliberately includes disabled OBF entries too: it benchmarks
    // every configured map without changing the user's activation settings.
    if (item.type !== 'obf' || typeof item.path !== 'string') return [];
    const resolved = path.resolve(item.path);
    return fs.existsSync(resolved) && fs.statSync(resolved).isFile() ? [resolved] : [];
  });
  return [...new Set(paths)];
}

function readResourcesRoot(): string {
  const settings = readAppSettings() as Record<string, unknown>;
  const osmand = settings.osmand && typeof settings.osmand === 'object'
    ? settings.osmand as { resourcesPath?: unknown }
    : {};
  if (typeof osmand.resourcesPath === 'string' && osmand.resourcesPath.trim()) {
    return path.resolve(osmand.resourcesPath.trim());
  }
  const offline = settings.offline && typeof settings.offline === 'object'
    ? settings.offline as { paths?: unknown }
    : {};
  const entries = Array.isArray(offline.paths) ? offline.paths : [];
  const resourceEntry = entries.find(entry =>
    !!entry && typeof entry === 'object'
    && (entry as { type?: unknown }).type === 'osmand-resources'
    && (entry as { enabled?: unknown }).enabled === true
    && typeof (entry as { path?: unknown }).path === 'string'
  ) as { path: string } | undefined;
  return resourceEntry ? path.resolve(resourceEntry.path) : '';
}

function readStyleFile(resourcesRoot: string): string {
  const settings = readAppSettings() as Record<string, unknown>;
  const osmand = settings.osmand && typeof settings.osmand === 'object'
    ? settings.osmand as { renderingStyle?: unknown }
    : {};
  const configured = typeof osmand.renderingStyle === 'string'
    && /^[a-zA-Z0-9_(). -]+\.render\.xml$/.test(osmand.renderingStyle)
    ? osmand.renderingStyle
    : 'default.render.xml';
  const configuredPath = path.join(resourcesRoot, 'rendering_styles', configured);
  return fs.existsSync(configuredPath)
    ? configuredPath
    : path.join(resourcesRoot, 'rendering_styles', 'default.render.xml');
}

async function inspectObfMetadata(obfPaths: string[], resourcesRoot: string): Promise<ObfMetadata[]> {
  const helperCandidates = process.env.LUMASCOPE_OSMAND_ATLAS_HELPER
    ? [path.resolve(process.env.LUMASCOPE_OSMAND_ATLAS_HELPER)]
    : [
      path.resolve(process.cwd(), 'tools/osmand_render_helper_native/dist/osmand_atlas_render_helper.exe'),
      path.join(process.resourcesPath, 'osmand', 'helpers', 'osmand_atlas_render_helper.exe')
    ];
  const helperPath = helperCandidates.find(candidate => fs.existsSync(candidate));
  if (!helperPath) {
    throw new Error('OsmAnd Atlas helper for OBF metadata was not found. Checked: ' + helperCandidates.join('; '));
  }

  const temporaryDirectory = fs.mkdtempSync(path.join(tmpdir(), 'lumascope-obf-selection-'));
  const configurationPath = path.join(temporaryDirectory, 'obf-paths.json');
  fs.writeFileSync(configurationPath, JSON.stringify(obfPaths), 'utf8');

  try {
    const startedAt = performance.now();
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(helperPath, [
        '--obf-metadata',
        encodePathArgument(configurationPath),
        encodePathArgument(resourcesRoot)
      ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

      let output = '';
      let errors = '';
      let settled = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        if (error) reject(error);
        else resolve(output);
      };
      timeout = setTimeout(() => {
        child.kill();
        finish(new Error('OBF metadata inspection timed out after ' + METADATA_TIMEOUT_MS + ' ms.'));
      }, METADATA_TIMEOUT_MS);

      child.stdout.on('data', chunk => { output += String(chunk); });
      child.stderr.on('data', chunk => {
        errors += String(chunk);
        if (errors.length > 16000) errors = errors.slice(-16000);
      });
      child.once('error', error => finish(error));
      child.once('close', (code, signal) => {
        if (code !== 0) {
          finish(new Error('OBF metadata helper failed (code ' + String(code)
            + ', signal ' + String(signal) + '): ' + errors.trim()));
        } else {
          finish();
        }
      });
    });

    const metadataLine = stdout.split(/\r?\n/).find(line => line.startsWith('OBF_METADATA '));
    if (!metadataLine) {
      throw new Error('OBF metadata helper did not return an OBF_METADATA result.');
    }
    const result = JSON.parse(metadataLine.slice('OBF_METADATA '.length)) as ObfMetadata[];
    console.info('[OsmAnd OBF selection probe] metadata_complete', {
      candidateCount: obfPaths.length,
      metadataCount: result.length,
      elapsedMs: Number((performance.now() - startedAt).toFixed(2))
    });
    return result;
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

function tileBounds(tile: ProbeTile): TileBounds {
  const count = 2 ** tile.z;
  const longitude = (x: number): number => x / count * 360 - 180;
  const latitude = (y: number): number => {
    const mercator = Math.PI * (1 - 2 * y / count);
    return Math.atan(Math.sinh(mercator)) * 180 / Math.PI;
  };
  return {
    west: longitude(tile.x),
    east: longitude(tile.x + 1),
    north: latitude(tile.y),
    south: latitude(tile.y + 1)
  };
}

function parseBounds(value: string | null): TileBounds | null {
  if (typeof value !== 'string') return null;
  const match = value.match(/(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*[–-]\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/);
  if (!match) return null;
  const west = Number(match[1]);
  const south = Number(match[2]);
  const east = Number(match[3]);
  const north = Number(match[4]);
  if (![west, south, east, north].every(Number.isFinite) || east <= west || north <= south) return null;
  return { west, south, east, north };
}

function sphericalBoundsArea(bounds: TileBounds): number {
  const north = bounds.north * Math.PI / 180;
  const south = bounds.south * Math.PI / 180;
  return Math.abs((bounds.east - bounds.west) * (Math.sin(north) - Math.sin(south)));
}

function intersects(a: TileBounds, b: TileBounds): boolean {
  return a.west <= b.east && a.east >= b.west && a.south <= b.north && a.north >= b.south;
}

function rankObfCandidates(
  obfPaths: string[],
  metadata: ObfMetadata[],
  tile: ProbeTile
): ObfCandidate[] {
  const targetBounds = tileBounds(tile);
  // Atlas increases renderer zoom to compensate for the 1024px output while
  // preserving the geographic extent of the requested XYZ tile.
  const rendererZoom = tile.z + RENDERER_ZOOM_OFFSET;
  const metadataByPath = new Map<string, ObfMetadata>(
    metadata.map(item => [canonicalPathKey(item.filePath), item] as const)
  );
  const useBasemap = tile.z <= WORLD_MAP_MAX_ZOOM;
  const candidates: ObfCandidate[] = [];

  for (const obfPath of obfPaths) {
    const item = metadataByPath.get(canonicalPathKey(obfPath));
    if (!item?.metadataAvailable || !Array.isArray(item.sections)) continue;
    const isBasemap = item.isBasemap === true;
    if (isBasemap !== useBasemap) continue;

    let bestArea = Number.POSITIVE_INFINITY;
    for (const section of item.sections) {
      for (const level of section.levels ?? []) {
        if (rendererZoom < level.minZoom || rendererZoom > level.maxZoom) continue;
        const bounds = parseBounds(level.bounds);
        if (!bounds || !intersects(bounds, targetBounds)) continue;
        bestArea = Math.min(bestArea, sphericalBoundsArea(bounds));
      }
    }
    if (!Number.isFinite(bestArea)) continue;

    candidates.push({
      path: obfPath,
      sizeBytes: fs.statSync(obfPath).size,
      isBasemap,
      coverageArea: bestArea,
      metadata: item
    });
  }

  return candidates.sort((a, b) =>
    a.coverageArea - b.coverageArea
    || a.sizeBytes - b.sizeBytes
    || a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' })
  );
}

function getDistinctBenchmarkTiles(
  center: ProbeTile,
  excludedKeys: Set<string>,
  maximum: number
): ProbeTile[] {
  const count = 2 ** center.z;
  const result: ProbeTile[] = [];
  const keyOf = (tile: ProbeTile): string => tile.z + '/' + tile.x + '/' + tile.y;

  // Walk outward in square rings. Every benchmark request gets a new XYZ
  // coordinate; tiles already rendered during selection/verification are skipped.
  for (let radius = 1; radius <= 8 && result.length < maximum; radius++) {
    for (let dy = -radius; dy <= radius && result.length < maximum; dy++) {
      for (let dx = -radius; dx <= radius && result.length < maximum; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius) continue;
        const candidate = { z: center.z, x: center.x + dx, y: center.y + dy };
        if (candidate.x < 0 || candidate.y < 0 || candidate.x >= count || candidate.y >= count) continue;
        const key = keyOf(candidate);
        if (excludedKeys.has(key)) continue;
        excludedKeys.add(key);
        result.push(candidate);
      }
    }
  }
  return result;
}

type RgbaColor = [number, number, number, number];

const EMPTY_TILE_RGBA: RgbaColor = [235, 231, 228, 255];

interface PixelAnalysis {
  isMonochrome: boolean;
  isEmptyTile: boolean;
  uniformColor: RgbaColor | null;
  emptyColorPixelCount: number;
}

function analyzeRgbaPixels(pixels: Uint8Array): PixelAnalysis {
  if (pixels.length < 4 || pixels.length % 4 !== 0) {
    throw new Error('Invalid RGBA pixel buffer length.');
  }

  const firstColor: RgbaColor = [pixels[0], pixels[1], pixels[2], pixels[3]];
  let isMonochrome = true;
  let isEmptyTile = true;
  let emptyColorPixelCount = 0;

  for (let offset = 0; offset < pixels.length; offset += 4) {
    const red = pixels[offset];
    const green = pixels[offset + 1];
    const blue = pixels[offset + 2];
    const alpha = pixels[offset + 3];

    if (red === EMPTY_TILE_RGBA[0] && green === EMPTY_TILE_RGBA[1]
      && blue === EMPTY_TILE_RGBA[2] && alpha === EMPTY_TILE_RGBA[3]) {
      emptyColorPixelCount++;
    } else {
      isEmptyTile = false;
    }

    if (red !== firstColor[0] || green !== firstColor[1]
      || blue !== firstColor[2] || alpha !== firstColor[3]) {
      isMonochrome = false;
    }
  }

  return {
    isMonochrome,
    isEmptyTile,
    uniformColor: isMonochrome ? firstColor : null,
    emptyColorPixelCount
  };
}

function writeBmp(filePath: string, rgba: Buffer, width: number, height: number): void {
  const imageBytes = width * height * 4;
  if (rgba.length !== imageBytes) throw new Error('Cannot save a BMP with an invalid RGBA buffer.');
  const header = Buffer.alloc(54);
  header.write('BM', 0, 2, 'ascii');
  header.writeUInt32LE(54 + imageBytes, 2);
  header.writeUInt32LE(54, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(width, 18);
  header.writeInt32LE(height, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(32, 28);
  header.writeUInt32LE(0, 30);
  header.writeUInt32LE(imageBytes, 34);
  const bgra = Buffer.alloc(imageBytes);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const source = (y * width + x) * 4;
      const target = ((height - 1 - y) * width + x) * 4;
      bgra[target] = rgba[source + 2];
      bgra[target + 1] = rgba[source + 1];
      bgra[target + 2] = rgba[source];
      bgra[target + 3] = 255;
    }
  }
  fs.writeFileSync(filePath, Buffer.concat([header, bgra]));
}

function readProbeTileFromEnvironment(): ProbeTile {
  const readInteger = (name: string, fallback: number): number => {
    const value = Number(process.env[name]);
    return Number.isInteger(value) ? value : fallback;
  };
  const tile = {
    z: readInteger('LUMASCOPE_OBF_PROBE_Z', DEFAULT_PROBE_TILE.z),
    x: readInteger('LUMASCOPE_OBF_PROBE_X', DEFAULT_PROBE_TILE.x),
    y: readInteger('LUMASCOPE_OBF_PROBE_Y', DEFAULT_PROBE_TILE.y)
  };
  const count = 2 ** tile.z;
  if (!Number.isInteger(tile.z) || tile.z < 2 || tile.z > 19
    || tile.x < 0 || tile.y < 0 || tile.x >= count || tile.y >= count) {
    throw new Error('Invalid OBF probe XYZ tile: ' + JSON.stringify(tile));
  }
  return tile;
}

// Preserve the original benchmark order (1116, 1117, 1118, 1119)
// while still submitting all requests concurrently to the serialized queue.
const FIXED_SET_COMPARISON_TILES: ProbeTile[] = [
  { z: 11, x: 1116, y: 709 },
  { z: 11, x: 1116, y: 710 },
  { z: 11, x: 1117, y: 709 },
  { z: 11, x: 1117, y: 710 },
  { z: 11, x: 1118, y: 709 },
  { z: 11, x: 1118, y: 710 },
  { z: 11, x: 1119, y: 709 },
  { z: 11, x: 1119, y: 710 }
];

function readFixedSetComparisonObfFiles(): string[] {
  const raw = process.env.LUMASCOPE_OBF_PROBE_FIXED_FILES;
  if (!raw) throw new Error('Set LUMASCOPE_OBF_PROBE_FIXED_FILES to a JSON array containing the exact OBF paths.');
  let values: unknown;
  try { values = JSON.parse(raw); }
  catch { throw new Error('LUMASCOPE_OBF_PROBE_FIXED_FILES must be a valid JSON array.'); }
  if (!Array.isArray(values) || values.length !== 4
    || values.some(value => typeof value !== 'string' || !value.trim())) {
    throw new Error('The fixed-set comparison requires exactly four non-empty OBF paths.');
  }
  const resolved = values.map(value => path.resolve(value as string));
  const missing = resolved.filter(file => !fs.existsSync(file) || !fs.statSync(file).isFile());
  if (missing.length) {
    throw new Error('Fixed-set comparison aborted; OBF files missing: ' + missing.join('; '));
  }
  if (new Set(resolved.map(canonicalPathKey)).size !== resolved.length) {
    throw new Error('Fixed-set comparison aborted; duplicate OBF paths were supplied.');
  }
  return resolved;
}

async function executeFixedSetComparisonProbe(addon: AtlasAddon, nativeQueue: AtlasNativeQueue): Promise<void> {
  const startedAt = performance.now();
  const resourcesRoot = readResourcesRoot();
  if (!resourcesRoot || !fs.existsSync(resourcesRoot)) {
    throw new Error('Select a valid OsmAnd resources folder before running the fixed-set comparison.');
  }
  const styleFile = readStyleFile(resourcesRoot);
  if (!fs.existsSync(styleFile)) throw new Error('OsmAnd rendering style not found: ' + styleFile);
  const obfFiles = readFixedSetComparisonObfFiles();

  console.info('[OsmAnd Atlas fixed-set comparison] configuration', {
    mode: 'normal',
    labels: true,
    xyzZoom: 11,
    nativeZoomCompensation: RENDERER_ZOOM_OFFSET,
    detailZoom: 0,
    outputSize: TILE_SIZE + 'x' + TILE_SIZE,
    framebufferWidth: FRAMEBUFFER_WIDTH,
    labelOverscanPixels: LABEL_OVERSCAN_PIXELS,
    styleFile,
    resourcesRoot,
    obfFiles,
    tiles: FIXED_SET_COMPARISON_TILES
  });

  const initializationStartedAt = performance.now();
  await nativeQueue.run(() => {
    if (!addon.initialize(resourcesRoot, styleFile, obfFiles, FRAMEBUFFER_WIDTH, MAX_FRAMEBUFFER_HEIGHT)) {
      throw new Error('Atlas native initialization returned false for the fixed OBF set.');
    }
    if (!addon.setRenderMode('normal')) {
      throw new Error('Could not activate normal OsmAnd render mode for fixed-set comparison.');
    }
  });
  const initializationMs = performance.now() - initializationStartedAt;
  console.info('[OsmAnd Atlas fixed-set comparison] renderer_initialized', {
    obfCount: obfFiles.length,
    initializationMs: Number(initializationMs.toFixed(2)),
    renderMode: 'normal'
  });

  const results: Array<Record<string, unknown>> = [];
  const outputDirectory = path.join(app.getPath('userData'), 'logs', 'obf-selection-probe', 'fixed-set-comparison');
  fs.mkdirSync(outputDirectory, { recursive: true });

  // Submit every fixed-set tile immediately, as the app does when several
  // tile requests reach OsmAndNativeRuntime together. The queue keeps each
  // resize + render pair atomic and executes the native calls sequentially.
  const queuedTiles = FIXED_SET_COMPARISON_TILES.map(tile => {
    const bounds = tileBounds(tile);
    const longitude = (bounds.west + bounds.east) / 2;
    const latitude = (bounds.south + bounds.north) / 2;
    const verticalOverscan = getSafeVerticalOverscan(latitude, tile.z);
    const framebufferHeight = TILE_SIZE + verticalOverscan * 2;
    const startedAt = performance.now();
    const renderPromise = nativeQueue.run(async () => {
      if (!addon.resize(FRAMEBUFFER_WIDTH, framebufferHeight)) {
        throw new Error('Could not resize fixed-set comparison framebuffer to '
          + FRAMEBUFFER_WIDTH + 'x' + framebufferHeight + '.');
      }
      return addon.render(longitude, latitude, tile.z, 0, TILE_SIZE, TILE_SIZE);
    });
    return { tile, longitude, latitude, verticalOverscan, framebufferHeight, startedAt, renderPromise };
  });

  for (const queuedTile of queuedTiles) {
    const { tile, verticalOverscan, framebufferHeight } = queuedTile;
    const queuedRender = await queuedTile.renderPromise;
    const frame = queuedRender.result;
    frame.runtimeQueueWaitMs = queuedRender.queueWaitMs;
    const wallMs = performance.now() - queuedTile.startedAt;
    if (frame.width !== TILE_SIZE || frame.height !== TILE_SIZE
      || frame.pixels.length !== TILE_SIZE * TILE_SIZE * 4) {
      throw new Error('Invalid RGBA frame returned for fixed-set comparison tile '
        + tile.z + '/' + tile.x + '/' + tile.y + '.');
    }

    const outputPath = path.join(outputDirectory,
      'normal-z' + tile.z + '-x' + tile.x + '-y' + tile.y + '.bmp');
    writeBmp(outputPath, frame.pixels, TILE_SIZE, TILE_SIZE);
    const result = {
      tile,
      mode: 'normal',
      detailZoom: 0,
      nativeZoom: tile.z + RENDERER_ZOOM_OFFSET,
      framebufferSize: FRAMEBUFFER_WIDTH + 'x' + framebufferHeight,
      verticalOverscan,
      outputSize: frame.width + 'x' + frame.height,
      wallMs: Number(wallMs.toFixed(2)),
      nativeRenderMs: Number(frame.nativeRenderMs.toFixed(2)),
      nativeQueueWaitMs: Number(frame.nativeQueueWaitMs.toFixed(2)),
      runtimeQueueWaitMs: Number((frame.runtimeQueueWaitMs ?? 0).toFixed(2)),
      nodeBufferCopyMs: Number(frame.nodeBufferCopyMs.toFixed(2)),
      alphaDiagnostics: frame.alphaDiagnostics,
      outputPath
    };
    results.push(result);
    console.info('[OsmAnd Atlas fixed-set comparison] tile_result', result);
  }

  console.info('[OsmAnd Atlas fixed-set comparison] summary', {
    tileCount: results.length,
    obfFiles: obfFiles.map(file => path.basename(file)),
    initializationMs: Number(initializationMs.toFixed(2)),
    totalMs: Number((performance.now() - startedAt).toFixed(2)),
    results,
    outputDirectory,
    nativeRuntime: addon.getAtlasShutdownStatus()
  });
}



async function executeInteractionStressProbe(addon: AtlasAddon, nativeQueue: AtlasNativeQueue): Promise<void> {
  const startedAt = performance.now();
  const resourcesRoot = readResourcesRoot();
  if (!resourcesRoot || !fs.existsSync(resourcesRoot)) {
    throw new Error('Select a valid OsmAnd resources folder before running the interaction stress probe.');
  }
  const styleFile = readStyleFile(resourcesRoot);
  if (!fs.existsSync(styleFile)) throw new Error('OsmAnd rendering style not found: ' + styleFile);
  const obfFiles = readFixedSetComparisonObfFiles();

  const initializationStartedAt = performance.now();
  await nativeQueue.run(() => {
    if (!addon.initialize(resourcesRoot, styleFile, obfFiles, FRAMEBUFFER_WIDTH, MAX_FRAMEBUFFER_HEIGHT)) {
      throw new Error('Atlas native initialization returned false for the interaction stress probe.');
    }
    if (!addon.setRenderMode('normal')) {
      throw new Error('Could not activate normal OsmAnd render mode for the interaction stress probe.');
    }
  });
  const initializationMs = performance.now() - initializationStartedAt;

  // Mirror runOfflineRenderTask(): two active slots, priority ordering for
  // queued work, and AbortSignal cancellation only while a task is still queued.
  // Once an IPC/native operation has started, aborting its MapLibre request does
  // not interrupt the native render; its result is discarded after it returns.
  const requestScheduler = new AtlasProbeRequestScheduler(2);
  const currentRequests = new Map<string, {
    id: number;
    controller: AbortController;
  }>();
  const completedTiles = new Set<string>();
  const allRequests: Promise<void>[] = [];
  let requestId = 0;
  let submittedCount = 0;
  let abortedBeforeNativeCount = 0;
  let discardedAfterNativeCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let timeoutCount = 0;

  const keyOf = (tile: ProbeTile): string => tile.z + '/' + tile.x + '/' + tile.y;
  const tileCountForZoom = (zoom: number): number => 2 ** zoom;

  const updateView = (view: {
    name: string;
    zoom: number;
    centerX: number;
    centerY: number;
  }): void => {
    const tileCount = tileCountForZoom(view.zoom);
    const desired = new Map<string, { tile: ProbeTile; priority: number }>();

    // Four columns by three rows approximate a 4K viewport with 1024px tiles.
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 2; dx++) {
        const y = view.centerY + dy;
        if (y < 0 || y >= tileCount) continue;
        const x = ((view.centerX + dx) % tileCount + tileCount) % tileCount;
        const tile = { z: view.zoom, x, y };
        desired.set(keyOf(tile), { tile, priority: dx * dx + dy * dy });
      }
    }

    // MapLibre aborts tile requests that leave the active viewport. Queued
    // scheduler tasks are removed; already-started IPC/native calls continue.
    for (const [key, request] of currentRequests) {
      if (desired.has(key)) continue;
      request.controller.abort();
      currentRequests.delete(key);
    }

    const orderedTiles = [...desired.values()].sort((a, b) => a.priority - b.priority);
    for (const item of orderedTiles) {
      const key = keyOf(item.tile);
      if (completedTiles.has(key) || currentRequests.has(key)) continue;

      const id = ++requestId;
      const controller = new AbortController();
      const tile = item.tile;
      const bounds = tileBounds(tile);
      const longitude = (bounds.west + bounds.east) / 2;
      const latitude = (bounds.south + bounds.north) / 2;
      const verticalOverscan = getSafeVerticalOverscan(latitude, tile.z);
      const framebufferHeight = TILE_SIZE + verticalOverscan * 2;
      submittedCount++;

      const requestPromise = requestScheduler.run(async () => {
        const queuedRender = await nativeQueue.run(async () => {
          if (!addon.resize(FRAMEBUFFER_WIDTH, framebufferHeight)) {
            throw new Error('Could not resize interaction probe framebuffer to '
              + FRAMEBUFFER_WIDTH + 'x' + framebufferHeight + '.');
          }
          return addon.render(longitude, latitude, tile.z, 0, TILE_SIZE, TILE_SIZE);
        });
        return { frame: queuedRender.result, runtimeQueueWaitMs: queuedRender.queueWaitMs };
      }, controller.signal, item.priority).then(({ frame, runtimeQueueWaitMs }) => {
        if (frame.width !== TILE_SIZE || frame.height !== TILE_SIZE
          || frame.pixels.length !== TILE_SIZE * TILE_SIZE * 4) {
          throw new Error('Invalid RGBA frame returned for interaction probe tile ' + key + '.');
        }
        if (controller.signal.aborted) {
          discardedAfterNativeCount++;
          console.info('[OsmAnd Atlas interaction probe] tile_discarded_after_native', {
            id, tile, nativeRenderMs: Number(frame.nativeRenderMs.toFixed(2)),
            runtimeQueueWaitMs: Number(runtimeQueueWaitMs.toFixed(2))
          });
          return;
        }
        completedTiles.add(key);
        completedCount++;
        console.info('[OsmAnd Atlas interaction probe] tile_completed', {
          id, tile, nativeRenderMs: Number(frame.nativeRenderMs.toFixed(2)),
          runtimeQueueWaitMs: Number(runtimeQueueWaitMs.toFixed(2))
        });
      }).catch(error => {
        const message = error instanceof Error ? error.message : String(error);
        if (controller.signal.aborted && error instanceof Error && error.name === 'AbortError') {
          abortedBeforeNativeCount++;
          return;
        }
        failedCount++;
        if (/timed out|timeout|did not settle/i.test(message)) timeoutCount++;
        console.error('[OsmAnd Atlas interaction probe] tile_failed', {
          id, tile, aborted: controller.signal.aborted, error: message
        });
      }).finally(() => {
        if (currentRequests.get(key)?.id === id) currentRequests.delete(key);
      });

      currentRequests.set(key, { id, controller });
      allRequests.push(requestPromise);
    }

    console.info('[OsmAnd Atlas interaction probe] view_changed', {
      view: view.name,
      zoom: view.zoom,
      center: [view.centerX, view.centerY],
      visibleTiles: desired.size,
      currentRequests: currentRequests.size,
      schedulerActive: requestScheduler.activeCount,
      schedulerQueued: requestScheduler.queuedCount,
      submittedCount,
      abortedBeforeNativeCount,
      discardedAfterNativeCount
    });
  };

  const views = [
    { name: 'initial', zoom: 11, centerX: 1117, centerY: 710, delayMs: 65 },
    { name: 'drag-1', zoom: 11, centerX: 1118, centerY: 710, delayMs: 65 },
    { name: 'drag-2', zoom: 11, centerX: 1119, centerY: 710, delayMs: 65 },
    { name: 'drag-3', zoom: 11, centerX: 1120, centerY: 711, delayMs: 65 },
    { name: 'drag-4', zoom: 11, centerX: 1121, centerY: 711, delayMs: 65 },
    { name: 'zoom-in', zoom: 12, centerX: 2242, centerY: 1422, delayMs: 90 },
    { name: 'zoom-in-again', zoom: 13, centerX: 4484, centerY: 2844, delayMs: 90 },
    { name: 'zoom-out', zoom: 11, centerX: 1121, centerY: 711, delayMs: 65 },
    { name: 'drag-5', zoom: 11, centerX: 1122, centerY: 712, delayMs: 65 },
    { name: 'drag-6', zoom: 11, centerX: 1123, centerY: 712, delayMs: 0 }
  ];

  console.info('[OsmAnd Atlas interaction probe] configuration', {
    mode: 'normal',
    obfFiles,
    tileSize: TILE_SIZE,
    simulatedViewport: '4x3 tiles',
    schedulerConcurrency: 2,
    viewChangeCount: views.length,
    viewChangeIntervalMs: views.map(view => view.delayMs),
    behavior: 'MapLibre queued aborts + non-interruptible active IPC/native renders'
  });

  for (const view of views) {
    updateView(view);
    if (view.delayMs > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, view.delayMs));
    }
  }

  await Promise.allSettled(allRequests);
  console.info('[OsmAnd Atlas interaction probe] summary', {
    viewChangeCount: views.length,
    submittedCount,
    completedCount,
    abortedBeforeNativeCount,
    discardedAfterNativeCount,
    failedCount,
    timeoutCount,
    initializationMs: Number(initializationMs.toFixed(2)),
    totalMs: Number((performance.now() - startedAt).toFixed(2)),
    nativeRuntime: addon.getAtlasShutdownStatus()
  });
}

const FIXED_SET_2048_COMPARISON_REGIONS = [
  { xStart: 1116, xEnd: 1117, yStart: 709, yEnd: 710 },
  { xStart: 1118, xEnd: 1119, yStart: 709, yEnd: 710 }
];

async function executeFixedSet2048ComparisonProbe(addon: AtlasAddon, nativeQueue: AtlasNativeQueue): Promise<void> {
  const startedAt = performance.now();
  const resourcesRoot = readResourcesRoot();
  if (!resourcesRoot || !fs.existsSync(resourcesRoot)) {
    throw new Error('Select a valid OsmAnd resources folder before running the 2048 fixed-set comparison.');
  }
  const styleFile = readStyleFile(resourcesRoot);
  if (!fs.existsSync(styleFile)) throw new Error('OsmAnd rendering style not found: ' + styleFile);
  const obfFiles = readFixedSetComparisonObfFiles();

  const outputSize = 2048;
  const labelOverscanPixels = 384;
  const framebufferWidth = outputSize + labelOverscanPixels * 2;
  const framebufferHeight = outputSize + labelOverscanPixels * 2;
  const xyzZoom = 11;
  const nativeZoom = xyzZoom + Math.log2(outputSize / 256);
  const detailZoomLevels = [0] as const;
  // Reverse the previous run's region order to check whether the first render
  // is consistently slower independent of geographic complexity.
  const regions = [...FIXED_SET_2048_COMPARISON_REGIONS].reverse();

  console.info('[OsmAnd Atlas fixed-set 2048 comparison] configuration', {
    mode: 'normal',
    labels: true,
    xyzZoom,
    nativeZoom,
    detailZoomLevels,
    outputSize: outputSize + 'x' + outputSize,
    framebufferSize: framebufferWidth + 'x' + framebufferHeight,
    labelOverscanPixels,
    regionCount: regions.length,
    obfFiles,
    regions
  });

  const initializationStartedAt = performance.now();
  await nativeQueue.run(() => {
    if (!addon.initialize(resourcesRoot, styleFile, obfFiles, framebufferWidth, framebufferHeight)) {
      throw new Error('Atlas native initialization returned false for the fixed OBF set (2048 comparison).');
    }
    if (!addon.setRenderMode('normal')) {
      throw new Error('Could not activate normal OsmAnd render mode for fixed-set 2048 comparison.');
    }
  });
  const initializationMs = performance.now() - initializationStartedAt;

  const results: Array<Record<string, unknown>> = [];
  const outputDirectory = path.join(app.getPath('userData'), 'logs', 'obf-selection-probe', 'fixed-set-comparison-2048');
  fs.mkdirSync(outputDirectory, { recursive: true });

  for (const region of regions) {
    const first = tileBounds({ z: xyzZoom, x: region.xStart, y: region.yStart });
    const last = tileBounds({ z: xyzZoom, x: region.xEnd, y: region.yEnd });
    const longitude = (first.west + last.east) / 2;
    const latitude = (first.south + last.north) / 2;

    for (const detailZoom of detailZoomLevels) {
      const renderStartedAt = performance.now();
      const queuedRender = await nativeQueue.run(async () => {
        if (!addon.resize(framebufferWidth, framebufferHeight)) {
          throw new Error('Could not resize fixed-set 2048 comparison framebuffer to '
            + framebufferWidth + 'x' + framebufferHeight + '.');
        }
        return addon.render(longitude, latitude, xyzZoom, detailZoom, outputSize, outputSize);
      });
      const frame = queuedRender.result;
      frame.runtimeQueueWaitMs = queuedRender.queueWaitMs;
      const wallMs = performance.now() - renderStartedAt;
      if (frame.width !== outputSize || frame.height !== outputSize
        || frame.pixels.length !== outputSize * outputSize * 4) {
        throw new Error('Invalid RGBA frame returned for fixed-set 2048 comparison region '
          + region.xStart + '-' + region.xEnd + '/' + region.yStart + '-' + region.yEnd
          + ' at detailZoom ' + detailZoom + '.');
      }

      const detailLabel = '0';
      const outputPath = path.join(outputDirectory,
        'normal-2048-detail-' + detailLabel + '-z11-x' + region.xStart + '-y' + region.yStart + '.bmp');
      writeBmp(outputPath, frame.pixels, outputSize, outputSize);
      const result = {
        region,
        mode: 'normal',
        detailZoom,
        dataZoomOffset: Math.round(detailZoom * 2),
        xyzZoom,
        nativeZoom,
        framebufferSize: framebufferWidth + 'x' + framebufferHeight,
        labelOverscanPixels,
        outputSize: frame.width + 'x' + frame.height,
        centerLongitude: Number(longitude.toFixed(8)),
        centerLatitude: Number(latitude.toFixed(8)),
        wallMs: Number(wallMs.toFixed(2)),
        nativeRenderMs: Number(frame.nativeRenderMs.toFixed(2)),
        nativeQueueWaitMs: Number(frame.nativeQueueWaitMs.toFixed(2)),
        runtimeQueueWaitMs: Number((frame.runtimeQueueWaitMs ?? 0).toFixed(2)),
        nodeBufferCopyMs: Number(frame.nodeBufferCopyMs.toFixed(2)),
        alphaDiagnostics: frame.alphaDiagnostics,
        outputPath
      };
      results.push(result);
      console.info('[OsmAnd Atlas fixed-set 2048 comparison] tile_result', result);
    }
  }

  console.info('[OsmAnd Atlas fixed-set 2048 comparison] summary', {
    regionCount: regions.length,
    renderCount: results.length,
    detailZoomLevels,
    obfFiles: obfFiles.map(file => path.basename(file)),
    initializationMs: Number(initializationMs.toFixed(2)),
    totalMs: Number((performance.now() - startedAt).toFixed(2)),
    results,
    outputDirectory,
    nativeRuntime: addon.getAtlasShutdownStatus()
  });
}
async function executeObfSelectionProbe(addon: AtlasAddon, nativeQueue: AtlasNativeQueue): Promise<void> {
  const totalStartedAt = performance.now();
  const resourcesRoot = readResourcesRoot();
  if (!resourcesRoot || !fs.existsSync(resourcesRoot)) {
    throw new Error('Select a valid OsmAnd resources folder before running the OBF selection probe.');
  }
  const styleFile = readStyleFile(resourcesRoot);
  if (!fs.existsSync(styleFile)) throw new Error('OsmAnd rendering style not found: ' + styleFile);

  const obfPaths = readAllConfiguredObfFiles();
  if (!obfPaths.length) throw new Error('No existing OBF files are configured in offline.paths.');

  const tile = readProbeTileFromEnvironment();
  const metadataStartedAt = performance.now();
  const metadata = await inspectObfMetadata(obfPaths, resourcesRoot);
  const metadataElapsedMs = performance.now() - metadataStartedAt;
  const rankingStartedAt = performance.now();
  const candidates = rankObfCandidates(obfPaths, metadata, tile);
  const rankingElapsedMs = performance.now() - rankingStartedAt;
  const allCandidatesComparison = process.argv.includes('--osmand-atlas-render-probe-all-obfs');

  console.info('[OsmAnd OBF selection probe] candidate_ranking', {
    tile,
    zoomPolicy: tile.z <= WORLD_MAP_MAX_ZOOM ? 'basemap-only' : 'regional-only',
    xyzZoom: tile.z,
    rendererZoom: tile.z + RENDERER_ZOOM_OFFSET,
    configuredCount: obfPaths.length,
    distinctFollowUpTilesForSelectedCandidate: DISTINCT_FOLLOW_UP_TILES_FOR_SELECTED_CANDIDATE,
    rankedCount: candidates.length,
    candidates: candidates.map((candidate, index) => ({
      rank: index + 1,
      file: allCandidatesComparison ? '(' + candidates.length + ' candidates)' : path.basename(candidate.path),
      sizeMiB: Number((candidate.sizeBytes / 1048576).toFixed(1)),
      coverageArea: Number(candidate.coverageArea.toFixed(6)),
      isBasemap: candidate.isBasemap
    })),
    metadataMs: Number(metadataElapsedMs.toFixed(2)),
    rankingMs: Number(rankingElapsedMs.toFixed(2))
  });
  if (!candidates.length) {
    throw new Error('No OBF candidate has map-section coverage for the requested tile and zoom policy.');
  }
  const loggingCandidate: ObfCandidate = candidates[0] ?? {
    path: obfPaths[0], sizeBytes: fs.statSync(obfPaths[0]).size, isBasemap: false,
    coverageArea: 0,
    metadata: metadata.find(item => canonicalPathKey(item.filePath) === canonicalPathKey(obfPaths[0]))
      ?? { filePath: obfPaths[0], metadataAvailable: false }
  };

  const probeWidth = TILE_SIZE;
  const probeHeight = TILE_SIZE;
  const initializedAt = performance.now();
  let activeObfFiles = allCandidatesComparison
    ? candidates.map(candidate => candidate.path)
    : [candidates[0].path];
  await nativeQueue.run(() => {
    if (!addon.initialize(
      resourcesRoot, styleFile, activeObfFiles, FRAMEBUFFER_WIDTH, MAX_FRAMEBUFFER_HEIGHT
    )) {
      throw new Error('Atlas native initialization returned false.');
    }
  });
  const initializationMs = performance.now() - initializedAt;
  console.info('[OsmAnd OBF selection probe] renderer_initialized', {
    firstCandidate: allCandidatesComparison ? undefined : path.basename(candidates[0].path),
    activeObfCount: activeObfFiles.length,
    activeObfFiles: allCandidatesComparison ? activeObfFiles.map(file => path.basename(file)) : undefined,
    tileSize: TILE_SIZE,
    labelOverscanPixels: LABEL_OVERSCAN_PIXELS,
    initialFramebufferSize: FRAMEBUFFER_WIDTH + 'x' + MAX_FRAMEBUFFER_HEIGHT,
    initializationMs: Number(initializationMs.toFixed(2)),
    collectionCount: 1,
    providerCount: 1
  });

  const count = 2 ** tile.z;
  const neighborOffsets = [
    { dx: -1, dy: 0, name: 'west' },
    { dx: 1, dy: 0, name: 'east' },
    { dx: 0, dy: -1, name: 'north' },
    { dx: 0, dy: 1, name: 'south' }
  ];
  const attempts: Array<Record<string, unknown>> = [];
  let selected: { candidate: ObfCandidate; frame: AtlasFrame; tile: ProbeTile; verifiedBy: string } | null = null;

  let totalRenderRequestCount = 0;
  const tileBmpPaths: string[] = [];
  const slowRenderErrors: Array<Record<string, unknown>> = [];
  const saveTileSample = (
    target: ProbeTile,
    candidate: ObfCandidate,
    rank: number,
    frame: AtlasFrame,
    phase: string,
    emptyColorPixelCount: number,
    isEmptyTile: boolean
  ): void => {
    const rendererZoom = target.z + RENDERER_ZOOM_OFFSET;
    const totalPixelCount = frame.width * frame.height;
    const emptyPercentage = emptyColorPixelCount * 100 / totalPixelCount;
    const outputDirectory = path.join(app.getPath('userData'), 'logs', 'obf-selection-probe');
    fs.mkdirSync(outputDirectory, { recursive: true });
    const safeCandidateName = (allCandidatesComparison ? '(' + activeObfFiles.length + '-candidates)' : path.basename(candidate.path).replace(/[^a-zA-Z0-9._-]/g, '_'))
      + '-' + (isEmptyTile ? 'rejected' : 'accepted');
    const outputPath = path.join(
      outputDirectory,
      phase + '-z' + target.z + '-x' + target.x + '-y' + target.y
        + '-rz' + rendererZoom + '-rank' + rank + '-' + safeCandidateName + '.bmp'
    );
    writeBmp(outputPath, frame.pixels, frame.width, frame.height);
    tileBmpPaths.push(outputPath);
    console.info('[OsmAnd OBF selection probe] tile_bmp_saved', {
      tile: target,
      rank,
      file: path.basename(candidate.path),
      phase,
      disposition: isEmptyTile ? 'rejected' : 'accepted',
      rendererZoom,
      emptyColorRgba: EMPTY_TILE_RGBA,
      emptyColorPixelCount,
      totalPixelCount,
      emptyPercentage: Number(emptyPercentage.toFixed(2)),
      alphaDiagnostics: frame.alphaDiagnostics,
      outputPath
    });
  };
  const renderedCoordinateKeys = new Set<string>();
  const tileKey = (target: ProbeTile): string => target.z + '/' + target.x + '/' + target.y;
  const renderTile = async (
    target: ProbeTile,
    candidate: ObfCandidate,
    rank: number,
    phase: 'primary' | 'verification' | 'follow-up' | 'boundary' | 'zoom-test'
  ): Promise<{ frame: AtlasFrame; wallMs: number; pixelAnalysis: PixelAnalysis }> => {
    const bounds = tileBounds(target);
    const longitude = (bounds.west + bounds.east) / 2;
    const latitude = (bounds.south + bounds.north) / 2;
    // Reserve the XYZ coordinate before dispatch so even a failed native
    // request is never submitted a second time during this probe run.
    renderedCoordinateKeys.add(tileKey(target));
    const startedAt = performance.now();
    const rendererZoom = target.z + RENDERER_ZOOM_OFFSET;
    const verticalOverscan = getSafeVerticalOverscan(latitude, target.z);
    const framebufferHeight = TILE_SIZE + verticalOverscan * 2;
    const queuedRender = await nativeQueue.run(async () => {
      if (!addon.resize(FRAMEBUFFER_WIDTH, framebufferHeight)) {
        throw new Error('Atlas renderer could not resize framebuffer to '
          + FRAMEBUFFER_WIDTH + 'x' + framebufferHeight + '.');
      }
      return addon.render(longitude, latitude, rendererZoom, 0, probeWidth, probeHeight);
    });
    const frame = queuedRender.result;
    frame.runtimeQueueWaitMs = queuedRender.queueWaitMs;
    const wallMs = performance.now() - startedAt;
    totalRenderRequestCount++;
    if (frame.width !== probeWidth || frame.height !== probeHeight
      || frame.pixels.length !== probeWidth * probeHeight * 4) {
      throw new Error('Invalid Atlas frame dimensions or RGBA buffer length.');
    }

    const pixelAnalysis = analyzeRgbaPixels(frame.pixels);
    const emptyPercentage = pixelAnalysis.emptyColorPixelCount * 100 / (probeWidth * probeHeight);
    console.info('[OsmAnd OBF selection probe] empty_color_pixels', {
      tile: target,
      rendererZoom,
      rank,
      file: allCandidatesComparison ? '(' + activeObfFiles.length + '-candidates)' : path.basename(candidate.path),
      phase,
      framebufferSize: FRAMEBUFFER_WIDTH + 'x' + framebufferHeight,
      returnedTileSize: frame.width + 'x' + frame.height,
      verticalOverscan,
      runtimeQueueWaitMs: Number((frame.runtimeQueueWaitMs ?? 0).toFixed(2)),
      rgba: EMPTY_TILE_RGBA,
      pixelCount: pixelAnalysis.emptyColorPixelCount,
      totalPixelCount: probeWidth * probeHeight,
      percentage: Number(emptyPercentage.toFixed(2)),
      isEmptyTile: pixelAnalysis.isEmptyTile,
      isMonochrome: pixelAnalysis.isMonochrome
    });
    saveTileSample(
      target, candidate, rank, frame, phase,
      pixelAnalysis.emptyColorPixelCount, pixelAnalysis.isEmptyTile
    );

    // The very first render establishes the cold-start baseline. Every later
    // render above one second is retained as an investigation error, but does
    // not abort the probe: subsequent distinct tiles remain important samples.
    if (totalRenderRequestCount > 1 && wallMs > 1000) {
      const diagnostic = {
        rank,
        file: allCandidatesComparison ? '(' + activeObfFiles.length + '-candidates)' : path.basename(candidate.path),
        phase,
        tile: target,
        wallMs: Number(wallMs.toFixed(2)),
        nativeRenderMs: Number(frame.nativeRenderMs.toFixed(2)),
        queueWaitMs: Number(frame.nativeQueueWaitMs.toFixed(2)),
        runtimeQueueWaitMs: Number((frame.runtimeQueueWaitMs ?? 0).toFixed(2)),
        requestNumber: totalRenderRequestCount
      };
      slowRenderErrors.push(diagnostic);
      console.error('[OsmAnd OBF selection probe] slow_render_error', diagnostic);
    }
    return { frame, wallMs, pixelAnalysis };
  };

  if (allCandidatesComparison) {
    const samples: Array<{ tile: ProbeTile; phase: 'primary' | 'follow-up' | 'boundary' | 'zoom-test' }> = [];
    const seen = new Set<string>();
    const add = (target: ProbeTile, phase: 'primary' | 'follow-up' | 'boundary' | 'zoom-test') => {
      const key = tileKey(target);
      if (!seen.has(key)) { seen.add(key); samples.push({ tile: target, phase }); }
    };
    add(tile, 'primary');
    for (const offset of neighborOffsets) {
      const next = { z: tile.z, x: tile.x + offset.dx, y: tile.y + offset.dy };
      const n = 2 ** tile.z;
      if (next.x >= 0 && next.y >= 0 && next.x < n && next.y < n) add(next, 'follow-up');
    }
    for (const sample of AUSTRIAN_STATE_TEST_TILES) add(sample.tile, 'boundary');
    for (const sample of AUSTRIAN_BOUNDARY_REGION_TILES) add(sample.tile, 'boundary');
    const toTile = (lon: number, lat: number, z: number): ProbeTile => {
      const n = 2 ** z, rad = lat * Math.PI / 180;
      return { z, x: Math.max(0, Math.min(n - 1, Math.floor((lon + 180) / 360 * n))),
        y: Math.max(0, Math.min(n - 1, Math.floor((1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2 * n))) };
    };
    const addZooms = (source: ProbeTile) => {
      const b = tileBounds(source);
      const lon = (b.west + b.east) / 2, lat = (b.south + b.north) / 2;
      for (const z of [5, 6, 7, 9]) add(toTile(lon, lat, z), 'zoom-test');
    };
    addZooms(tile);
    for (const sample of [
      { z: 11, x: 1118, y: 710 }, { z: 11, x: 1099, y: 713 },
      { z: 11, x: 1082, y: 719 }, { z: 11, x: 1106, y: 719 }
    ]) addZooms(sample);
    const results: Array<Record<string, unknown>> = [];
    const regionByTile = new Map<string, string>();
    for (const sample of AUSTRIAN_STATE_TEST_TILES) regionByTile.set(tileKey(sample.tile), sample.region);
    for (const sample of AUSTRIAN_BOUNDARY_REGION_TILES) regionByTile.set(tileKey(sample.tile), sample.region);
    for (const sample of samples) {
      const tileCandidates = rankObfCandidates(obfPaths, metadata, sample.tile);
      if (!tileCandidates.length) {
        const entry = {
          tile: sample.tile, region: regionByTile.get(tileKey(sample.tile)),
          phase: sample.phase, candidateCount: 0, activeObfCount: 0,
          activeObfFiles: [], skipped: true, reason: 'no-metadata-candidates'
        };
        results.push(entry);
        console.info('[OsmAnd OBF selection probe] all_candidates_comparison_tile', entry);
        continue;
      }

      const nextActiveObfFiles = tileCandidates.map(candidate => candidate.path);
      const activeSetChanged = nextActiveObfFiles.length !== activeObfFiles.length
        || nextActiveObfFiles.some((file, index) => canonicalPathKey(file) !== canonicalPathKey(activeObfFiles[index]));
      let setSwitchMs = 0;
      if (activeSetChanged) {
        const switchStartedAt = performance.now();
        await nativeQueue.run(() => {
          if (!addon.setActiveObfMaps(nextActiveObfFiles)) {
            throw new Error('Native renderer rejected the per-tile active OBF candidate set.');
          }
        });
        setSwitchMs = performance.now() - switchStartedAt;
        activeObfFiles = nextActiveObfFiles;
      }

      const tileLoggingCandidate = tileCandidates[0];
      const result = await renderTile(sample.tile, tileLoggingCandidate, 1, sample.phase);
      const entry = {
        tile: sample.tile, region: regionByTile.get(tileKey(sample.tile)),
        phase: sample.phase, candidateCount: tileCandidates.length,
        candidateFiles: tileCandidates.map(candidate => path.basename(candidate.path)),
        activeObfCount: activeObfFiles.length,
        activeObfFiles: activeObfFiles.map(file => path.basename(file)),
        activeSetChanged,
        setSwitchMs: Number(setSwitchMs.toFixed(2)),
        renderRole: activeSetChanged ? 'first-after-set-change' : 'same-set',
        wallMs: Number(result.wallMs.toFixed(2)),
        nativeRenderMs: Number(result.frame.nativeRenderMs.toFixed(2)),
        queueWaitMs: Number(result.frame.nativeQueueWaitMs.toFixed(2)),
        runtimeQueueWaitMs: Number((result.frame.runtimeQueueWaitMs ?? 0).toFixed(2)),
        emptyTile: result.pixelAnalysis.isEmptyTile,
        emptyColorPercentage: Number((result.pixelAnalysis.emptyColorPixelCount * 100
          / (probeWidth * probeHeight)).toFixed(2))
      };
      results.push(entry);
      console.info('[OsmAnd OBF selection probe] all_candidates_comparison_tile', entry);

      // Measure steady rendering with this exact OBF set after the first
      // render following a set change. Use distinct nearby XYZ tiles whose
      // independently ranked candidate list is identical; never switch maps
      // for these warm-up/steady-state measurements.
      if (activeSetChanged || results.length === 1) {
        let warmupCount = 0;
        for (let radius = 1; radius <= 4 && warmupCount < 2; radius++) {
          for (const direction of [
            { dx: -1, dy: 0 }, { dx: 1, dy: 0 }, { dx: 0, dy: -1 }, { dx: 0, dy: 1 },
            { dx: -1, dy: -1 }, { dx: 1, dy: -1 }, { dx: -1, dy: 1 }, { dx: 1, dy: 1 }
          ]) {
            if (warmupCount >= 2) break;
            const warmupTile = {
              z: sample.tile.z,
              x: sample.tile.x + direction.dx * radius,
              y: sample.tile.y + direction.dy * radius
            };
            const n = 2 ** warmupTile.z;
            const key = tileKey(warmupTile);
            if (warmupTile.x < 0 || warmupTile.y < 0 || warmupTile.x >= n || warmupTile.y >= n
              || seen.has(key)) continue;
            const warmupCandidates = rankObfCandidates(obfPaths, metadata, warmupTile);
            const sameCandidateSet = warmupCandidates.length === tileCandidates.length
              && warmupCandidates.every((candidate, index) =>
                canonicalPathKey(candidate.path) === canonicalPathKey(tileCandidates[index].path));
            if (!sameCandidateSet) continue;

            seen.add(key);
            const warmupResult = await renderTile(warmupTile, warmupCandidates[0], 1, 'follow-up');
            const warmupEntry = {
              tile: warmupTile,
              phase: 'same-set-follow-up',
              parentTile: sample.tile,
              candidateCount: warmupCandidates.length,
              candidateFiles: warmupCandidates.map(candidate => path.basename(candidate.path)),
              activeObfCount: activeObfFiles.length,
              activeObfFiles: activeObfFiles.map(file => path.basename(file)),
              activeSetChanged: false,
              renderRole: 'same-set-follow-up',
              wallMs: Number(warmupResult.wallMs.toFixed(2)),
              nativeRenderMs: Number(warmupResult.frame.nativeRenderMs.toFixed(2)),
              queueWaitMs: Number(warmupResult.frame.nativeQueueWaitMs.toFixed(2)),
              emptyTile: warmupResult.pixelAnalysis.isEmptyTile,
              emptyColorPercentage: Number((warmupResult.pixelAnalysis.emptyColorPixelCount * 100
                / (probeWidth * probeHeight)).toFixed(2))
            };
            results.push(warmupEntry);
            console.info('[OsmAnd OBF selection probe] all_candidates_comparison_tile', warmupEntry);
            warmupCount++;
          }
        }
        console.info('[OsmAnd OBF selection probe] same_set_follow_up_summary', {
          parentTile: sample.tile,
          activeObfFiles: activeObfFiles.map(file => path.basename(file)),
          followUpRenderCount: warmupCount
        });
      }
    }
    console.info('[OsmAnd OBF selection probe] all_candidates_comparison_summary', {
      requestedTile: tile, configuredObfCount: obfPaths.length,
      initialTileCandidateCount: candidates.length,
      initialTileCandidateFiles: candidates.map(candidate => path.basename(candidate.path)),
      stateTestPointCount: AUSTRIAN_STATE_TEST_TILES.length,
      boundaryTestPointCount: AUSTRIAN_BOUNDARY_REGION_TILES.length,
      lastTileActiveObfCount: activeObfFiles.length,
      lastTileActiveObfFiles: activeObfFiles.map(file => path.basename(file)),
      renderRequests: totalRenderRequestCount, comparisonTileCount: results.length,
      tileBmpCount: tileBmpPaths.length, tileBmpPaths,
      slowRenderErrorCount: slowRenderErrors.length, slowRenderErrors,
      initializationMs: Number(initializationMs.toFixed(2)),
      renderAndSwitchMs: Number((performance.now() - initializedAt - initializationMs).toFixed(2)),
      totalMs: Number((performance.now() - totalStartedAt).toFixed(2)), results
    });
    return;
  }

  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index];
    const attemptStartedAt = performance.now();
    let switchMs = 0;
    let primaryRenderMs = 0;
    let primaryNativeRenderMs = 0;
    let primaryQueueWaitMs = 0;
    let primaryEmptyTile = true;
    let verifiedBy = 'none';
    let selectedFrame: AtlasFrame | null = null;
    let selectedTile = tile;
    let error: string | null = null;
    let benchmarkError: string | null = null;
    let verificationRenderMs = 0;
    let verificationNativeRenderMs = 0;
    let verificationRenderCount = 0;
    const renderedTileKeys = new Set<string>([tile.z + '/' + tile.x + '/' + tile.y]);
    const renderSamples: Array<{
      wallMs: number;
      nativeRenderMs: number;
      queueWaitMs: number;
      nodeBufferCopyMs: number;
      emptyTile: boolean;
    }> = [];
    const steadyStateSamples: Array<{
      tile: ProbeTile;
      wallMs: number;
      nativeRenderMs: number;
      queueWaitMs: number;
      nodeBufferCopyMs: number;
      emptyTile: boolean;
    }> = [];

    try {
      if (index > 0) {
        const switchStartedAt = performance.now();
        await nativeQueue.run(() => {
          if (!addon.setActiveObfMap(candidate.path)) {
            throw new Error('Native renderer rejected the active OBF map change.');
          }
        });
        switchMs = performance.now() - switchStartedAt;
      }

      // Selection is deliberately short: one primary tile per candidate.
      // Only an exact empty-background result triggers neighboring-tile verification.
      const primaryResult = await renderTile(tile, candidate, index + 1, 'primary');
      const primaryFrame = primaryResult.frame;
      primaryRenderMs = primaryResult.wallMs;
      primaryNativeRenderMs = primaryFrame.nativeRenderMs;
      primaryQueueWaitMs = primaryFrame.nativeQueueWaitMs;
      primaryEmptyTile = primaryResult.pixelAnalysis.isEmptyTile;
      renderSamples.push({
        wallMs: Number(primaryRenderMs.toFixed(2)),
        nativeRenderMs: Number(primaryNativeRenderMs.toFixed(2)),
        queueWaitMs: Number(primaryQueueWaitMs.toFixed(2)),
        nodeBufferCopyMs: Number(primaryFrame.nodeBufferCopyMs.toFixed(2)),
        emptyTile: primaryEmptyTile
      });

      if (!primaryEmptyTile) {
        selectedFrame = primaryFrame;
        verifiedBy = 'primary-tile';
      } else {
        // A single XYZ tile can be empty by chance. Probe adjacent tiles only
        // in this ambiguous case, stopping as soon as one contains map data.
        for (const offset of neighborOffsets) {
          const x = tile.x + offset.dx;
          const y = tile.y + offset.dy;
          if (x < 0 || y < 0 || x >= count || y >= count) continue;
          const verificationTile = { z: tile.z, x, y };
          renderedTileKeys.add(verificationTile.z + '/' + verificationTile.x + '/' + verificationTile.y);
          const verificationResult = await renderTile(
            verificationTile, candidate, index + 1, 'verification'
          );
          const frame = verificationResult.frame;
          verificationRenderMs += verificationResult.wallMs;
          verificationNativeRenderMs += frame.nativeRenderMs;
          verificationRenderCount++;
          if (!verificationResult.pixelAnalysis.isEmptyTile) {
            selectedFrame = frame;
            selectedTile = verificationTile;
            verifiedBy = offset.name;
            break;
          }
        }
      }

      // Measure follow-up throughput only for the selected candidate, using
      // distinct neighboring XYZ tiles. Never re-submit a tile already rendered
      // during selection or empty-tile verification: the renderer may short-circuit it.
      if (selectedFrame) {
        const benchmarkTiles = getDistinctBenchmarkTiles(
          selectedTile,
          renderedTileKeys,
          DISTINCT_FOLLOW_UP_TILES_FOR_SELECTED_CANDIDATE
        );
        for (const benchmarkTile of benchmarkTiles) {
          const benchmarkResult = await renderTile(
            benchmarkTile, candidate, index + 1, 'follow-up'
          );
          const frame = benchmarkResult.frame;
          const wallMs = benchmarkResult.wallMs;
          steadyStateSamples.push({
            tile: benchmarkTile,
            wallMs: Number(wallMs.toFixed(2)),
            nativeRenderMs: Number(frame.nativeRenderMs.toFixed(2)),
            queueWaitMs: Number(frame.nativeQueueWaitMs.toFixed(2)),
            nodeBufferCopyMs: Number(frame.nodeBufferCopyMs.toFixed(2)),
            emptyTile: benchmarkResult.pixelAnalysis.isEmptyTile
          });
        }
      }
    } catch (probeError) {
      const message = probeError instanceof Error ? probeError.message : String(probeError);
      if (selectedFrame) benchmarkError = message;
      else error = message;
    }

    const steadySamples = steadyStateSamples.map(sample => sample.wallMs).sort((a, b) => a - b);
    const median = steadySamples.length
      ? steadySamples[Math.floor(steadySamples.length / 2)]
      : null;
    const attempt = {
      rank: index + 1,
      file: path.basename(candidate.path),
      switchMs: Number(switchMs.toFixed(2)),
      primaryRenderMs: Number(primaryRenderMs.toFixed(2)),
      primaryNativeRenderMs: Number(primaryNativeRenderMs.toFixed(2)),
      primaryQueueWaitMs: Number(primaryQueueWaitMs.toFixed(2)),
      renderSamples,
      steadyStateSamples,
      steadyStateMedianMs: median,
      steadyStateMinMs: steadySamples.length ? steadySamples[0] : null,
      steadyStateMaxMs: steadySamples.length ? steadySamples[steadySamples.length - 1] : null,
      verificationRenderMs: Number(verificationRenderMs.toFixed(2)),
      verificationNativeRenderMs: Number(verificationNativeRenderMs.toFixed(2)),
      verificationRenderCount,
      primaryEmptyTile,
      verifiedBy,
      elapsedMs: Number((performance.now() - attemptStartedAt).toFixed(2)),
      hasMapContent: selectedFrame !== null,
      error,
      benchmarkError
    };
    attempts.push(attempt);
    console.info('[OsmAnd OBF selection probe] candidate_result', attempt);

    if (selectedFrame) {
      selected = { candidate, frame: selectedFrame, tile: selectedTile, verifiedBy };
      // The first successful candidate is the selected candidate. Do not
      // render any lower-ranked OBF files.
      break;
    }
  }

  if (!selected) {
    console.error('[OsmAnd OBF selection probe] no_candidate_produced_map_content', {
      tile, attempts
    });
    throw new Error('No configured OBF candidate produced map content in the probe area.');
  }

  // Probe nearby tiles where metadata's first choice differs from the OBF
  // empirically selected for the requested tile. Each tile is rendered with
  // its metadata winner first; fallbacks are tried only if that tile is empty.
  const boundaryTests: Array<Record<string, unknown>> = [];
  const boundaryTileCandidates: Array<{ tile: ProbeTile; candidates: ObfCandidate[]; radius: number }> = [];
  const seenBoundaryKeys = new Set<string>(renderedCoordinateKeys);
  const selectedPath = selected.candidate.path;
  const tileCount = 2 ** tile.z;
  const boundaryDirections = [
    { dx: -1, dy: 0 }, { dx: 1, dy: 0 },
    { dx: 0, dy: -1 }, { dx: 0, dy: 1 },
    { dx: -1, dy: -1 }, { dx: 1, dy: -1 },
    { dx: -1, dy: 1 }, { dx: 1, dy: 1 }
  ];
  for (let radius = 1; radius <= BOUNDARY_TILE_SEARCH_RADIUS
    && boundaryTileCandidates.length < MAX_BOUNDARY_TILES_TO_TEST; radius++) {
    for (const direction of boundaryDirections) {
      if (boundaryTileCandidates.length >= MAX_BOUNDARY_TILES_TO_TEST) break;
      const boundaryTile = {
        z: tile.z,
        x: tile.x + direction.dx * radius,
        y: tile.y + direction.dy * radius
      };
      if (boundaryTile.x < 0 || boundaryTile.y < 0
        || boundaryTile.x >= tileCount || boundaryTile.y >= tileCount) continue;
      const key = tileKey(boundaryTile);
      if (seenBoundaryKeys.has(key)) continue;
      const ranked = rankObfCandidates(obfPaths, metadata, boundaryTile);
      if (ranked.length < 2 || ranked[0].path === selectedPath) continue;
      seenBoundaryKeys.add(key);
      boundaryTileCandidates.push({ tile: boundaryTile, candidates: ranked, radius });
    }
  }

  let activeObfPath = selectedPath;
  for (const boundary of boundaryTileCandidates) {
    const tried: Array<Record<string, unknown>> = [];
    const boundaryAttempt: Record<string, unknown> = {
      tile: boundary.tile,
      radius: boundary.radius,
      rankedCandidates: boundary.candidates.map((candidate, index) => ({
        rank: index + 1,
        file: path.basename(candidate.path),
        coverageArea: Number(candidate.coverageArea.toFixed(6))
      })),
      hasMapContent: false,
      selectedObf: null
    };
    try {
      for (let index = 0; index < boundary.candidates.length; index++) {
        const candidate = boundary.candidates[index];
        let switchMs = 0;
        if (activeObfPath !== candidate.path) {
          const switchStartedAt = performance.now();
          await nativeQueue.run(() => {
            if (!addon.setActiveObfMap(candidate.path)) {
              throw new Error('Native renderer rejected boundary-test OBF change.');
            }
          });
          switchMs = performance.now() - switchStartedAt;
          activeObfPath = candidate.path;
        }
        const result = await renderTile(boundary.tile, candidate, index + 1, 'boundary');
        const isEmptyTile = result.pixelAnalysis.isEmptyTile;
        tried.push({
          rank: index + 1,
          file: path.basename(candidate.path),
          switchMs: Number(switchMs.toFixed(2)),
          wallMs: Number(result.wallMs.toFixed(2)),
          nativeRenderMs: Number(result.frame.nativeRenderMs.toFixed(2)),
          queueWaitMs: Number(result.frame.nativeQueueWaitMs.toFixed(2)),
          emptyTile: isEmptyTile
        });
        if (!isEmptyTile) {
          boundaryAttempt.hasMapContent = true;
          boundaryAttempt.selectedObf = path.basename(candidate.path);
          boundaryAttempt.verifiedBy = index === 0 ? 'metadata-winner' : 'fallback-candidate';
          break;
        }
      }
    } catch (boundaryError) {
      boundaryAttempt.error = boundaryError instanceof Error
        ? boundaryError.message : String(boundaryError);
    }
    boundaryAttempt.tried = tried;
    boundaryTests.push(boundaryAttempt);
    console.info('[OsmAnd OBF selection probe] boundary_test', boundaryAttempt);
  }
  // Also probe fixed samples in geographically separate Austrian state-border
  // corridors. These samples are independent of the originally selected tile:
  // each ranks its own metadata candidates and stops at the first non-empty render.
  const regionalBoundaryTests: Array<Record<string, unknown>> = [];
  for (const regionSample of AUSTRIAN_BOUNDARY_REGION_TILES) {
    const regionTile = regionSample.tile;
    const key = tileKey(regionTile);
    if (renderedCoordinateKeys.has(key)) {
      regionalBoundaryTests.push({
        region: regionSample.region,
        tile: regionTile,
        skipped: 'tile-already-rendered'
      });
      continue;
    }

    const ranked = rankObfCandidates(obfPaths, metadata, regionTile);
    if (ranked.length < 2) {
      regionalBoundaryTests.push({
        region: regionSample.region,
        tile: regionTile,
        skipped: 'fewer-than-two-metadata-candidates',
        rankedCandidates: ranked.map(candidate => path.basename(candidate.path))
      });
      continue;
    }

    const tried: Array<Record<string, unknown>> = [];
    const regionalAttempt: Record<string, unknown> = {
      region: regionSample.region,
      tile: regionTile,
      rankedCandidates: ranked.map((candidate, index) => ({
        rank: index + 1,
        file: path.basename(candidate.path),
        coverageArea: Number(candidate.coverageArea.toFixed(6))
      })),
      hasMapContent: false,
      selectedObf: null
    };
    try {
      for (let index = 0; index < ranked.length; index++) {
        const candidate = ranked[index];
        let switchMs = 0;
        if (activeObfPath !== candidate.path) {
          const switchStartedAt = performance.now();
          await nativeQueue.run(() => {
            if (!addon.setActiveObfMap(candidate.path)) {
              throw new Error('Native renderer rejected regional-boundary OBF change.');
            }
          });
          switchMs = performance.now() - switchStartedAt;
          activeObfPath = candidate.path;
        }
        const result = await renderTile(regionTile, candidate, index + 1, 'boundary');
        const isEmptyTile = result.pixelAnalysis.isEmptyTile;
        tried.push({
          rank: index + 1,
          file: path.basename(candidate.path),
          switchMs: Number(switchMs.toFixed(2)),
          wallMs: Number(result.wallMs.toFixed(2)),
          nativeRenderMs: Number(result.frame.nativeRenderMs.toFixed(2)),
          queueWaitMs: Number(result.frame.nativeQueueWaitMs.toFixed(2)),
          emptyTile: isEmptyTile
        });
        if (!isEmptyTile) {
          regionalAttempt.hasMapContent = true;
          regionalAttempt.selectedObf = path.basename(candidate.path);
          regionalAttempt.verifiedBy = index === 0 ? 'metadata-winner' : 'fallback-candidate';
          break;
        }
      }
    } catch (regionalError) {
      regionalAttempt.error = regionalError instanceof Error
        ? regionalError.message : String(regionalError);
    }
    regionalAttempt.tried = tried;
    regionalBoundaryTests.push(regionalAttempt);
    console.info('[OsmAnd OBF selection probe] regional_boundary_test', regionalAttempt);
  }

  // Check the world-map to regional-map transition at the same geographic
  // center. The XYZ coordinate is recalculated for each zoom, so every render
  // covers the same place at a different scale. Zoom 11 reuses the already
  // completed primary selection instead of submitting an identical XYZ again.
  const zoomTestLevels = [5, 6, 7, 9, 11];
  const baseBounds = tileBounds(tile);
  const probeLongitude = (baseBounds.west + baseBounds.east) / 2;
  const probeLatitude = (baseBounds.south + baseBounds.north) / 2;
  const zoomTests: Array<Record<string, unknown>> = [];

  const tileAtCoordinate = (longitude: number, latitude: number, zoom: number): ProbeTile => {
    const tileCountAtZoom = 2 ** zoom;
    const latitudeRadians = Math.max(
      -85.05112878,
      Math.min(85.05112878, latitude)
    ) * Math.PI / 180;
    const x = Math.floor((longitude + 180) / 360 * tileCountAtZoom);
    const y = Math.floor(
      (1 - Math.asinh(Math.tan(latitudeRadians)) / Math.PI) / 2 * tileCountAtZoom
    );
    return {
      z: zoom,
      x: Math.max(0, Math.min(tileCountAtZoom - 1, x)),
      y: Math.max(0, Math.min(tileCountAtZoom - 1, y))
    };
  };

  for (const zoom of zoomTestLevels) {
    const zoomTile = tileAtCoordinate(probeLongitude, probeLatitude, zoom);
    const zoomKey = tileKey(zoomTile);
    if (zoomKey === tileKey(tile)) {
      const primaryTileAttempt = attempts.find(attempt => attempt.primaryEmptyTile === false);
      const reused = {
        zoom,
        tile: zoomTile,
        zoomPolicy: zoom <= WORLD_MAP_MAX_ZOOM ? 'basemap-only' : 'regional-only',
        reusedPrimarySelection: true,
        selectedObf: typeof primaryTileAttempt?.file === 'string' ? primaryTileAttempt.file : null,
        hasMapContent: !!primaryTileAttempt,
        verifiedBy: primaryTileAttempt ? 'primary-tile' : 'no-primary-map-content'
      };
      zoomTests.push(reused);
      console.info('[OsmAnd OBF selection probe] zoom_test', reused);
      continue;
    }
    if (renderedCoordinateKeys.has(zoomKey)) {
      const skipped = {
        zoom,
        tile: zoomTile,
        skipped: 'tile-already-rendered'
      };
      zoomTests.push(skipped);
      console.info('[OsmAnd OBF selection probe] zoom_test', skipped);
      continue;
    }

    const ranked = rankObfCandidates(obfPaths, metadata, zoomTile);
    const zoomAttempt: Record<string, unknown> = {
      zoom,
      tile: zoomTile,
      zoomPolicy: zoom <= WORLD_MAP_MAX_ZOOM ? 'basemap-only' : 'regional-only',
      rankedCandidates: ranked.map((candidate, index) => ({
        rank: index + 1,
        file: path.basename(candidate.path),
        coverageArea: Number(candidate.coverageArea.toFixed(6)),
        isBasemap: candidate.isBasemap
      })),
      hasMapContent: false,
      selectedObf: null
    };

    try {
      if (!ranked.length) {
        zoomAttempt.skipped = 'no-metadata-candidate';
      } else {
        const tried: Array<Record<string, unknown>> = [];
        for (let index = 0; index < ranked.length; index++) {
          const candidate = ranked[index];
          let switchMs = 0;
          if (activeObfPath !== candidate.path) {
            const switchStartedAt = performance.now();
            await nativeQueue.run(() => {
              if (!addon.setActiveObfMap(candidate.path)) {
                throw new Error('Native renderer rejected zoom-test OBF change.');
              }
            });
            switchMs = performance.now() - switchStartedAt;
            activeObfPath = candidate.path;
          }

          const result = await renderTile(zoomTile, candidate, index + 1, 'zoom-test');
          const isEmptyTile = result.pixelAnalysis.isEmptyTile;
          tried.push({
            rank: index + 1,
            file: path.basename(candidate.path),
            switchMs: Number(switchMs.toFixed(2)),
            wallMs: Number(result.wallMs.toFixed(2)),
            nativeRenderMs: Number(result.frame.nativeRenderMs.toFixed(2)),
            queueWaitMs: Number(result.frame.nativeQueueWaitMs.toFixed(2)),
            emptyTile: isEmptyTile
          });
          if (!isEmptyTile) {
            zoomAttempt.hasMapContent = true;
            zoomAttempt.selectedObf = path.basename(candidate.path);
            zoomAttempt.verifiedBy = index === 0 ? 'metadata-winner' : 'fallback-candidate';
            break;
          }
        }
        zoomAttempt.tried = tried;
        if (zoomAttempt.hasMapContent !== true) {
          zoomAttempt.error = 'All ranked candidates rendered an empty tile.';
        }
      }
    } catch (zoomError) {
      zoomAttempt.error = zoomError instanceof Error ? zoomError.message : String(zoomError);
    }

    zoomTests.push(zoomAttempt);
    console.info('[OsmAnd OBF selection probe] zoom_test', zoomAttempt);
  }

  // Repeat the zoom-policy check at geographically separated Austrian samples.
  // These are approximate regional corridors, not surveyed state-border coordinates.
  // The same renderer/provider is reused; already-rendered XYZ tiles are skipped.
  const regionalZoomSamples: Array<{ region: string; tile: ProbeTile }> = [
    { region: 'Vienna / Lower Austria east', tile: { z: 11, x: 1118, y: 710 } },
    { region: 'Upper Austria / Salzburg', tile: { z: 11, x: 1099, y: 713 } },
    { region: 'Tyrol / Vorarlberg', tile: { z: 11, x: 1082, y: 719 } },
    { region: 'Carinthia / Styria', tile: { z: 11, x: 1106, y: 719 } }
  ];
  const regionalZoomTestLevels = [5, 6, 7, 9];
  const regionalZoomTests: Array<Record<string, unknown>> = [];

  for (const regionSample of regionalZoomSamples) {
    const regionBounds = tileBounds(regionSample.tile);
    const regionLongitude = (regionBounds.west + regionBounds.east) / 2;
    const regionLatitude = (regionBounds.south + regionBounds.north) / 2;

    for (const zoom of regionalZoomTestLevels) {
      const zoomTile = tileAtCoordinate(regionLongitude, regionLatitude, zoom);
      const zoomKey = tileKey(zoomTile);
      if (renderedCoordinateKeys.has(zoomKey)) {
        const skipped = {
          region: regionSample.region,
          sourceTile: regionSample.tile,
          zoom,
          tile: zoomTile,
          skipped: 'tile-already-rendered'
        };
        regionalZoomTests.push(skipped);
        console.info('[OsmAnd OBF selection probe] regional_zoom_test', skipped);
        continue;
      }

      const ranked = rankObfCandidates(obfPaths, metadata, zoomTile);
      const regionalZoomAttempt: Record<string, unknown> = {
        region: regionSample.region,
        sourceTile: regionSample.tile,
        zoom,
        tile: zoomTile,
        zoomPolicy: zoom <= WORLD_MAP_MAX_ZOOM ? 'basemap-only' : 'regional-only',
        rankedCandidates: ranked.map((candidate, index) => ({
          rank: index + 1,
          file: path.basename(candidate.path),
          coverageArea: Number(candidate.coverageArea.toFixed(6)),
          isBasemap: candidate.isBasemap
        })),
        hasMapContent: false,
        selectedObf: null
      };

      try {
        if (!ranked.length) {
          regionalZoomAttempt.skipped = 'no-metadata-candidate';
        } else {
          const tried: Array<Record<string, unknown>> = [];
          for (let index = 0; index < ranked.length; index++) {
            const candidate = ranked[index];
            let switchMs = 0;
            if (activeObfPath !== candidate.path) {
              const switchStartedAt = performance.now();
              await nativeQueue.run(() => {
                if (!addon.setActiveObfMap(candidate.path)) {
                  throw new Error('Native renderer rejected regional zoom-test OBF change.');
                }
              });
              switchMs = performance.now() - switchStartedAt;
              activeObfPath = candidate.path;
            }

            const result = await renderTile(zoomTile, candidate, index + 1, 'zoom-test');
            const isEmptyTile = result.pixelAnalysis.isEmptyTile;
            tried.push({
              rank: index + 1,
              file: path.basename(candidate.path),
              switchMs: Number(switchMs.toFixed(2)),
              wallMs: Number(result.wallMs.toFixed(2)),
              nativeRenderMs: Number(result.frame.nativeRenderMs.toFixed(2)),
              queueWaitMs: Number(result.frame.nativeQueueWaitMs.toFixed(2)),
              emptyTile: isEmptyTile
            });
            if (!isEmptyTile) {
              regionalZoomAttempt.hasMapContent = true;
              regionalZoomAttempt.selectedObf = path.basename(candidate.path);
              regionalZoomAttempt.verifiedBy = index === 0 ? 'metadata-winner' : 'fallback-candidate';
              break;
            }
          }
          regionalZoomAttempt.tried = tried;
          if (regionalZoomAttempt.hasMapContent !== true) {
            regionalZoomAttempt.error = 'All ranked candidates rendered an empty tile.';
          }
        }
      } catch (regionalZoomError) {
        regionalZoomAttempt.error = regionalZoomError instanceof Error
          ? regionalZoomError.message : String(regionalZoomError);
      }

      regionalZoomTests.push(regionalZoomAttempt);
      console.info('[OsmAnd OBF selection probe] regional_zoom_test', regionalZoomAttempt);
    }
  }

  if (activeObfPath !== selectedPath) {
    await nativeQueue.run(() => {
      if (!addon.setActiveObfMap(selectedPath)) {
        throw new Error('Native renderer could not restore the selected OBF after probe tests.');
      }
    });
  }

  const outputDirectory = path.join(app.getPath('userData'), 'logs', 'obf-selection-probe');
  fs.mkdirSync(outputDirectory, { recursive: true });
  const outputPath = path.join(
    outputDirectory,
    'selected-z' + selected.tile.z + '-x' + selected.tile.x + '-y' + selected.tile.y + '.bmp'
  );
  writeBmp(outputPath, selected.frame.pixels, probeWidth, probeHeight);

  console.info('[OsmAnd OBF selection probe] summary', {
    requestedTile: tile,
    selectedTile: selected.tile,
    selectedObf: selected.candidate.path,
    verifiedBy: selected.verifiedBy,
    candidatesTried: attempts.length,
    candidateSwitchCount: Math.max(0, attempts.length - 1),
    candidatesProbed: attempts.length,
    renderRequests: totalRenderRequestCount,
    tileBmpCount: tileBmpPaths.length,
    tileBmpPaths,
    slowRenderErrorCount: slowRenderErrors.length,
    slowRenderErrors,
    boundaryTestCount: boundaryTests.length,
    boundaryTests,
    regionalBoundaryTestCount: regionalBoundaryTests.length,
    regionalBoundaryTests,
    zoomTestCount: zoomTests.length,
    zoomTests,
    regionalZoomTestCount: regionalZoomTests.length,
    regionalZoomTests,
    metadataMs: Number(metadataElapsedMs.toFixed(2)),
    rankingMs: Number(rankingElapsedMs.toFixed(2)),
    initializationMs: Number(initializationMs.toFixed(2)),
    renderAndSwitchMs: Number((performance.now() - initializedAt - initializationMs).toFixed(2)),
    totalMs: Number((performance.now() - totalStartedAt).toFixed(2)),
    attempts,
    outputPath,
    nativeRuntime: addon.getAtlasShutdownStatus()
  });
}

export function runObfSelectionProbe(): void {
  const hasSwitch = (name: string): boolean =>
    process.argv.some(argument => argument === name || argument.startsWith(name + '='))
    || app.commandLine.hasSwitch(name.replace(/^--/, ''));

  const qtProbeEnabled = process.env.LUMASCOPE_OSMAND_QT_PROBE === '1';
  const atlasProbeEnabled = hasSwitch('--osmand-atlas-render-probe');
  const allObfsProbeEnabled = hasSwitch('--osmand-atlas-render-probe-all-obfs');
  const fixedSetComparisonEnabled = hasSwitch('--osmand-atlas-render-probe-fixed-set');
  const fixedSet2048ComparisonEnabled = hasSwitch('--osmand-atlas-render-probe-fixed-set-2048');
  const interactionStressEnabled = hasSwitch('--osmand-atlas-render-probe-interaction');
  console.info('[OsmAnd OBF selection probe] entry', {
    argv: process.argv,
    qtProbeEnabled,
    atlasProbeEnabled,
    allObfsProbeEnabled,
    fixedSetComparisonEnabled,
    fixedSet2048ComparisonEnabled,
    interactionStressEnabled,
    cwd: process.cwd()
  });

  if (!qtProbeEnabled && !atlasProbeEnabled && !allObfsProbeEnabled && !fixedSetComparisonEnabled && !fixedSet2048ComparisonEnabled && !interactionStressEnabled) return;

  // Set this before loading the native addon so Qt sees the diagnostic flag
  // from the very beginning of the addon lifetime.
  process.env.LUMASCOPE_OSMAND_ATLAS_TIMING_LOG = '1';
  console.info('[OsmAnd OBF selection probe] Native timing log enabled:', {
    enabled: process.env.LUMASCOPE_OSMAND_ATLAS_TIMING_LOG === '1'
  });

  try {
    const nativeRequire = __non_webpack_require__;
    const addonPath = path.resolve(
      process.cwd(),
      'tools/osmand_render_helper_native/dist-msvc/lumascope_osmand_atlas.node'
    );
    const addonExists = fs.existsSync(addonPath);
    const addonSha256 = addonExists
      ? createHash('sha256').update(fs.readFileSync(addonPath)).digest('hex')
      : null;
    console.info('[OsmAnd Atlas addon] Runtime paths:', {
      cwd: process.cwd(),
      appPath: app.getAppPath(),
      addonPath,
      addonExists,
      addonSha256
    });

    const addon = nativeRequire(addonPath) as AtlasAddon;
    const atlasSelectionProbeEnabled = atlasProbeEnabled || allObfsProbeEnabled || fixedSetComparisonEnabled || fixedSet2048ComparisonEnabled || interactionStressEnabled;
    if (atlasSelectionProbeEnabled && typeof addon.setActiveObfMap !== 'function') {
      throw new Error('The native Atlas addon is outdated; rebuild it to expose setActiveObfMap.');
    }
    console.info('[OsmAnd Qt probe] Electron main process:', addon.getQtRuntimeInfo());

    if (process.env.LUMASCOPE_OSMAND_QT_GUI_PROBE === '1') {
      console.info('[OsmAnd Qt GUI probe] Result:', addon.probeQtGuiApplication());
    }
    if (process.env.LUMASCOPE_OSMAND_QT_GL_WORKER_PROBE === '1') {
      console.info('[OsmAnd Qt GL worker probe] Result:', addon.probeQtOpenGlWorkerContext());
    }
    if (!atlasSelectionProbeEnabled && process.env.LUMASCOPE_OSMAND_QT_PERSISTENT_PROBE === '1') {
      const probeResult = addon.startQtPersistentRuntimeProbe();
      console.info('[OsmAnd Qt persistent runtime probe] Started:', probeResult);
      if (probeResult.applicationRetained === true || probeResult.surfaceRetained === true) {
        app.once('before-quit', () => {
          console.info('[OsmAnd Qt persistent runtime probe] Shutdown:', addon.shutdownQtPersistentRuntimeProbe());
        });
      }
    }

    if (!atlasSelectionProbeEnabled) return;
    const nativeQueue = new AtlasNativeQueue();
    try {
      const selectionPromise = (interactionStressEnabled
        ? executeInteractionStressProbe(addon, nativeQueue)
        : fixedSet2048ComparisonEnabled
          ? executeFixedSet2048ComparisonProbe(addon, nativeQueue)
          : fixedSetComparisonEnabled
            ? executeFixedSetComparisonProbe(addon, nativeQueue)
            : executeObfSelectionProbe(addon, nativeQueue)).catch(error => {
        console.error('[OsmAnd OBF selection probe] Sequence failed:', error);
      });
      registerAppShutdownTask('OsmAnd Atlas native runtime', async () => {
        await selectionPromise;
        console.info('[OsmAnd OBF selection probe] Calling addon.shutdown().');
        const shutdownPromise = nativeQueue.run(() => addon.shutdown()).then(({ result }) => result);
        console.info('[OsmAnd OBF selection probe] addon.shutdown() returned:', {
          promise: !!shutdownPromise && typeof shutdownPromise.then === 'function',
          nativeStage: addon.getAtlasShutdownStatus()
        });
        const statusTimer = setInterval(() => {
          console.info('[OsmAnd OBF selection probe] Native shutdown stage:', addon.getAtlasShutdownStatus());
        }, 1000);
        try {
          const result = await shutdownPromise;
          console.info('[OsmAnd OBF selection probe] Shutdown:', result);
        } finally {
          clearInterval(statusTimer);
        }
      });
    } catch (error) {
      console.error('[OsmAnd OBF selection probe] Initialization failed:', error);
      void nativeQueue.run(() => addon.shutdown()).then(({ result }) => {
        console.info('[OsmAnd OBF selection probe] Shutdown after initialization failure:', result);
      }).catch(shutdownError => {
        console.error('[OsmAnd OBF selection probe] Cleanup failed:', shutdownError);
      });
    }
  } catch (error) {
    console.error('[OsmAnd Qt probe] Failed to load or query native addon:', error);
  }
}
