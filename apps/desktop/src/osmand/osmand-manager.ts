import { app, nativeImage, type IpcMainInvokeEvent } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, readdir, unlink } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { IpcHandler } from '../app/decorators/ipc-handler';
import { registerAppShutdownTask, stopChildProcess } from '../app/shutdown-tasks';
import { getOfflineFileEntries, readAppSettings, updateAppSettingsSection } from '../settings/app-settings';
import { osmandNativeRuntime } from './osmand-native-runtime';
import { osmandTileCacheWriter } from './osmand-tile-cache-writer';

const TILE_SIZE = 1024;
const TILE_BYTES = TILE_SIZE * TILE_SIZE * 4;
const HEADER_BYTES = 40;
const MAX_RESPONSE_BYTES = 512 * 1024 * 1024;
// Each worker loads the selected OBF set and owns native renderer state.

export interface OsmAndTileResult {
  width: number;
  height: number;
  stride: number;
  pixels: Uint8Array;
  cacheHit: boolean;
  cacheToken?: string;
  mainTotalMs?: number;
}

export interface OsmAndRenderingStyle { fileName: string; label: string; selected: boolean; }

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

type ReaderWaiter =
  | { kind: 'line'; resolve: (value: Buffer) => void; reject: (error: Error) => void }
  | { kind: 'bytes'; length: number; resolve: (value: Buffer) => void; reject: (error: Error) => void };

class ProcessOutputReader {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private readonly waiters: ReaderWaiter[] = [];
  private failure: Error | null = null;

  constructor(stream: NodeJS.ReadableStream, process: ChildProcessWithoutNullStreams) {
    stream.on('data', (chunk: Buffer | string) => {
      if (this.failure) return;
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, data]) : data;
      this.drain();
    });
    process.once('error', error => this.fail(error));
    process.once('close', (code, signal) => {
      this.fail(new Error('OsmAnd helper exited (code ' + String(code) + ', signal ' + String(signal) + ').'));
    });
  }

  readLine(): Promise<string> {
    return new Promise((resolve, reject) => {
      this.waiters.push({ kind: 'line', resolve: value => resolve(value.toString('utf8').trim()), reject });
      this.drain();
    });
  }

  readBytes(length: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      this.waiters.push({ kind: 'bytes', length, resolve, reject });
      this.drain();
    });
  }

  fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    while (this.waiters.length) this.waiters.shift()!.reject(error);
  }

  private drain(): void {
    while (!this.failure && this.waiters.length) {
      const waiter = this.waiters[0];
      if (waiter.kind === 'line') {
        const newline = this.buffer.indexOf(10);
        if (newline < 0) return;
        const value = this.buffer.subarray(0, newline);
        this.buffer = this.buffer.subarray(newline + 1);
        this.waiters.shift();
        waiter.resolve(value);
      } else {
        if (this.buffer.length < waiter.length) return;
        const value = this.buffer.subarray(0, waiter.length);
        this.buffer = this.buffer.subarray(waiter.length);
        this.waiters.shift();
        waiter.resolve(value);
      }
    }
  }
}

class OsmAndHelperWorker {
  private child: ChildProcessWithoutNullStreams | null = null;
  private reader: ProcessOutputReader | null = null;
  private nextRequestId = 1;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly helperPath: string,
    private readonly resourcesPath: string,
    private readonly stylePath: string,
    private readonly obfPaths: string[],
    private readonly environment: NodeJS.ProcessEnv
  ) {}

  private renderGeneration = 0;

  render(z: number, x: number, y: number): Promise<Buffer> {
    const generation = this.renderGeneration;
    const queuedAt = Date.now();
    const result = this.queue.then(() => {
      const queueWaitMs = Date.now() - queuedAt;
      if (queueWaitMs >= 25) console.info('[OsmAnd][timing] worker queue', { z, x, y, queueWaitMs });
      if (generation !== this.renderGeneration) throw new Error('OsmAnd tile request was cancelled.');
      return this.renderQueued(z, x, y, generation);
    });
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async retire(): Promise<void> {
    await this.queue;
    await this.shutdown();
  }

  async abort(): Promise<void> {
    this.renderGeneration++;
    await this.shutdown();
  }

  async stop(): Promise<void> {
    await this.queue;
    await this.shutdown();
  }

  async shutdown(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.reader = null;
    if (child) await stopChildProcess(child, undefined, 0);
  }

  private async renderQueued(z: number, x: number, y: number, generation: number): Promise<Buffer> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (generation !== this.renderGeneration) throw new Error('OsmAnd tile request was cancelled.');
      try {
        await this.ensureStarted();
        const pixels = await this.renderOnce(z, x, y);
        if (generation !== this.renderGeneration) throw new Error('OsmAnd tile request was cancelled.');
        return pixels;
      } catch (error) {
        if (generation !== this.renderGeneration) throw new Error('OsmAnd tile request was cancelled.');
        const message = error instanceof Error ? error.message : String(error);
        console.warn('[OsmAnd] render attempt failed', { attempt: attempt + 1, maxAttempts: 2, z, x, y, message });
        await this.shutdown();
        if (attempt === 1) throw error;
      }
    }
    throw new Error('OsmAnd tile rendering failed.');
  }

  private async ensureStarted(): Promise<void> {
    if (this.child && this.child.exitCode === null && this.reader) return;
    if (!existsSync(this.helperPath)) throw new Error('OsmAnd render helper not found: ' + this.helperPath);
    if (!this.obfPaths.length) throw new Error('No enabled OsmAnd OBF maps are selected.');
    for (const path of this.obfPaths) { if (!existsSync(path)) throw new Error('OsmAnd OBF map not found: ' + path); }
    if (!this.resourcesPath || !existsSync(this.resourcesPath)) throw new Error('Select an external OsmAnd resources folder first.');
    if (!existsSync(this.stylePath)) throw new Error('OsmAnd rendering style not found: ' + this.stylePath);

    const startupStartedAt = Date.now();
    console.info('[OsmAnd][timing] helper starting', {
      obfCount: this.obfPaths.length,
      resourcesAvailable: existsSync(this.resourcesPath),
      styleFile: this.stylePath.split(/[\\\\/]/).pop()
    });
    const child = spawn(this.helperPath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: this.environment });
    this.child = child;
    const reader = new ProcessOutputReader(child.stdout, child);
    this.reader = reader;
    let stderr = '';
    child.stderr.on('data', chunk => {
      const message = String(chunk).trim();
      stderr = (stderr + message + '\\n').slice(-4000);
      if (message) console.info('[OsmAnd][helper]', message);
    });

    const spawnStartedAt = Date.now();
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    const processSpawnMs = Date.now() - spawnStartedAt;

    const initStartedAt = Date.now();
    await this.writeJson({ command: 'init', obf_paths: this.obfPaths, resources_root: this.resourcesPath, style_path: this.stylePath, night_mode: false });
    const response = JSON.parse(await this.withTimeout(reader.readLine(), 30000, 'OsmAnd helper initialization timed out')) as { status?: string; message?: string };
    if (response.status !== 'ok') {
      throw new Error(response.message || ('OsmAnd helper initialization failed. ' + stderr));
    }
    console.info('[OsmAnd][timing] helper ready', {
      processSpawnMs,
      nativeInitializationMs: Date.now() - initStartedAt,
      startupTotalMs: Date.now() - startupStartedAt,
      obfCount: this.obfPaths.length
    });
  }

  private async renderOnce(z: number, x: number, y: number): Promise<Buffer> {
    const requestId = this.nextRequestId;
    this.nextRequestId = (this.nextRequestId + 1) >>> 0;
    if (this.nextRequestId === 0) this.nextRequestId = 1;
    const renderStartedAt = Date.now();
    await this.writeJson({ command: 'render', request_id: requestId, z, x, y, device_scale: 1.0 });

    const reader = this.reader;
    if (!reader) throw new Error('OsmAnd helper output stream is unavailable.');
    // The native helper writes the binary header only after synchronous OBF lookup and rasterization finish.
    // Large or cold OBF tiles can legitimately take longer than the old 30-second IPC timeout.
    const header = await this.withTimeout(reader.readBytes(HEADER_BYTES), 120000, 'OsmAnd tile render timed out while waiting for the native renderer');
    const renderToHeaderMs = Date.now() - renderStartedAt;
    if (header.toString('ascii', 0, 4) !== 'OSMR'
      || header.readUInt16LE(4) !== 1
      || header.readUInt16LE(6) !== HEADER_BYTES) {
      throw new Error('OsmAnd helper returned an unsupported binary response header.');
    }

    const status = header.readUInt32LE(8);
    const responseId = header.readUInt32LE(12);
    const width = header.readUInt32LE(16);
    const height = header.readUInt32LE(20);
    const stride = header.readUInt32LE(24);
    const pixelFormat = header.readUInt32LE(28);
    const payloadSize = Number(header.readBigUInt64LE(32));
    if (responseId !== requestId) throw new Error('OsmAnd helper response ID mismatch.');
    if (!Number.isSafeInteger(payloadSize) || payloadSize > MAX_RESPONSE_BYTES) throw new Error('OsmAnd tile response exceeds the safety limit.');

    const payload = await this.withTimeout(reader.readBytes(payloadSize), 30000, 'OsmAnd tile payload timed out');
    if (status !== 0) throw new Error('OsmAnd native render returned status ' + status + ': ' + (payload.toString('utf8').trim() || 'no native error details'));
    if (width !== TILE_SIZE || height !== TILE_SIZE || stride !== TILE_SIZE * 4 || pixelFormat !== 1 || payloadSize !== TILE_BYTES) {
      throw new Error('OsmAnd helper returned unexpected RGBA8 tile dimensions or format.');
    }
    console.info('[OsmAnd][timing] native tile render', {
      z, x, y, nativeLookupAndRasterMs: renderToHeaderMs,
      payloadReadMs: Date.now() - renderStartedAt - renderToHeaderMs,
      totalMs: Date.now() - renderStartedAt,
      payloadBytes: payloadSize
    });
    return payload;
  }

  private async writeJson(value: Record<string, unknown>): Promise<void> {
    const child = this.child;
    if (!child || !child.stdin.writable) throw new Error('OsmAnd helper input stream is unavailable.');
    await new Promise<void>((resolve, reject) => {
      child.stdin.write(JSON.stringify(value) + '\n', error => error ? reject(error) : resolve());
    });
  }

  private async withTimeout<T>(promise: Promise<T>, milliseconds: number, message: string): Promise<T> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_resolve, reject) => { timeout = setTimeout(() => reject(new Error(message)), milliseconds); })
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
}

export class OsmAndManager {
  private readonly helperPath = join(process.resourcesPath, 'osmand', 'helpers', 'osmand_render_helper.exe');
  private resourcesPath = this.readSavedResourcesPath();
  private styleFileName = this.readSavedStyleFileName();
  private stylePath = this.resourcesPath
    ? join(this.resourcesPath, 'rendering_styles', this.styleFileName) : '';
  private obfPaths = this.getFallbackObfPaths();
  private runtimeObfSelection = false;
  private readonly cachePath = join(app.getPath('userData'), 'Cache', 'maps', 'obf');
  private workers: OsmAndHelperWorker[] = [];
  private styleChange: Promise<void> = Promise.resolve();
  private nextWorker = 0;
  private readonly pendingTiles = new Map<string, Promise<Buffer>>();

  constructor() {
    registerAppShutdownTask('OsmAnd worker compatibility', async () => {
      this.pendingTiles.clear();
    });
  }

  private readSavedResourcesPath(): string {
    const settings = readAppSettings();
    const osmand = settings.osmand as Record<string, unknown> | undefined;
    const configuredPath = osmand?.resourcesPath;
    return typeof configuredPath === 'string' && configuredPath.trim()
      ? configuredPath.trim()
      : getOfflineFileEntries(settings).find(entry => entry.type === 'osmand-resources')?.path ?? '';
  }

  private refreshSavedRenderConfiguration(): void {
    const savedResourcesPath = this.readSavedResourcesPath();
    if (savedResourcesPath && savedResourcesPath !== this.resourcesPath) {
      this.resourcesPath = savedResourcesPath;
    }
    const savedStyle = this.readSavedStyleFileName();
    const savedStylePath = this.resourcesPath ? join(this.resourcesPath, 'rendering_styles', savedStyle) : '';
    if (savedStyle !== this.styleFileName && savedStylePath && existsSync(savedStylePath)) {
      this.styleFileName = savedStyle;
      this.stylePath = savedStylePath;
      this.pendingTiles.clear();
    } else if (this.resourcesPath) {
      this.stylePath = savedStylePath;
    }
  }

  private readSavedStyleFileName(): string {
    const osmand = readAppSettings().osmand as Record<string, unknown> | undefined;
    const fileName = osmand?.renderingStyle;
    return typeof fileName === 'string' && /^[a-zA-Z0-9_(). -]+\.render\.xml$/.test(fileName)
      ? fileName : 'default.render.xml';
  }

  private async inspectRenderingStyles(resourcesPath: string): Promise<{ styleDirectory: string; fileNames: string[] }> {
    const configuredPath = typeof resourcesPath === 'string' ? resourcesPath.trim() : '';
    if (!configuredPath) {
      throw new Error('[OsmAnd] resources path is empty. Expected resources directory: <not configured>.');
    }
    if (!existsSync(configuredPath)) {
      throw new Error('[OsmAnd] resources directory not found: ' + configuredPath
        + '\nExpected rendering styles directory: ' + join(configuredPath, 'rendering_styles'));
    }

    const styleDirectory = join(configuredPath, 'rendering_styles');
    let entries;
    try {
      entries = await readdir(styleDirectory, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error('[OsmAnd] rendering styles directory is missing or inaccessible: ' + styleDirectory
        + '\nFilesystem error: ' + code + ' — ' + detail);
    }

    const discoveredFiles = entries.filter(entry => entry.isFile()).map(entry => entry.name);
    const fileNames = discoveredFiles.filter(name =>
      name.endsWith('.render.xml')
      && !name.endsWith('.addon.render.xml')
      && name !== 'standalone-template.render.xml'
      && name !== 'template.addon.render.xml'
    );
    if (!fileNames.includes('default.render.xml')) {
      const found = discoveredFiles.length
        ? discoveredFiles.map(name => join(styleDirectory, name)).join('\n')
        : '<no files>';
      throw new Error('[OsmAnd] required base rendering style not found: '
        + join(styleDirectory, 'default.render.xml')
        + '\nRendering styles directory: ' + styleDirectory
        + '\nDiscovered files (' + discoveredFiles.length + '):\n' + found);
    }
    return { styleDirectory, fileNames };
  }

  private getFallbackObfPaths(): string[] {
    const configured = process.env.LUMASCOPE_OSMAND_OBF_PATH || process.env.IPHOTO_OSMAND_OBF_PATH;
    if (configured) return [configured];
    const fallback = [
      join(app.getAppPath(), 'tools', 'Austria_wien_europe.obf'),
      join(app.getAppPath(), '..', '..', 'tools', 'Austria_wien_europe.obf'),
      join(process.cwd(), 'tools', 'Austria_wien_europe.obf')
    ].find(candidate => existsSync(candidate));
    return fallback ? [fallback] : [];
  }

  private async refreshSelectedObf(): Promise<void> {
    if (this.runtimeObfSelection) return;
    let selectedPaths = this.getFallbackObfPaths();
    try {
      const appSettings = readAppSettings();
      const settings = appSettings.offline && typeof appSettings.offline === 'object'
        ? appSettings.offline as { paths?: unknown } : {};
      const configuredPaths = Array.isArray(settings.paths) ? settings.paths : [];
      const savedPaths = configuredPaths.flatMap(entry =>
        entry && typeof entry === 'object'
          && typeof (entry as { path?: unknown }).path === 'string'
          && typeof (entry as { enabled?: unknown }).enabled === 'boolean'
          && (entry as { type?: unknown }).type === 'obf'
          ? [{ path: (entry as { path: string }).path, enabled: (entry as { enabled: boolean }).enabled }]
          : []
      );
      selectedPaths = savedPaths
        .filter(entry => entry.enabled)
        .map(entry => entry.path)
        .filter(path => existsSync(path));
    } catch { /* Keep the configured fallback OBF map. */ }
    if (selectedPaths.length === this.obfPaths.length
      && selectedPaths.every((path, index) => path === this.obfPaths[index])) return;
    this.obfPaths = selectedPaths;
    await this.replaceWorkers();
    console.info('[OsmAnd]', 'active_obf_count=' + selectedPaths.length);
  }

  private readRenderWorkerCount(): number {
    const mapWindow = readAppSettings().mapWindow as Record<string, unknown> | undefined;
    const value = Number(mapWindow?.renderWorkerCount ?? 2);
    return Number.isFinite(value) ? Math.max(1, Math.min(4, Math.round(value))) : 2;
  }

  private async ensureRenderWorkerCount(): Promise<void> {
    // OsmAnd basemap modes share the singleton Node-API renderer.
  }

  private async replaceWorkers(): Promise<void> {
    // The singleton applies updated OBF/style/resources on the next serialized render.
    this.pendingTiles.clear();
  }

  private createWorkers(_environment: NodeJS.ProcessEnv, _count = this.readRenderWorkerCount()): OsmAndHelperWorker[] {
    return [];
  }

  private createEnvironment(): NodeJS.ProcessEnv {
    const runtimePath = [dirname(this.helperPath)];
    return { ...process.env, PATH: [...runtimePath, process.env.PATH || ''].filter(Boolean).join(delimiter) };
  }

  @IpcHandler({ name: 'OsmAnd.setResourcesPath' })
  readonly setResourcesPath = async (_event: Electron.IpcMainInvokeEvent, resourcesPath: string): Promise<OsmAndRuntimeStatus> => {
    if (typeof resourcesPath !== 'string' || !resourcesPath.trim()) throw new Error('Select a valid OsmAnd resources folder.');
    const resolvedPath = resourcesPath.trim();
    if (!existsSync(join(resolvedPath, 'rendering_styles', 'default.render.xml'))) {
      throw new Error('The selected folder must contain rendering_styles/default.render.xml.');
    }
    await Promise.all(this.workers.map(worker => worker.retire()));
    this.resourcesPath = resolvedPath;
    const { styleDirectory, fileNames } = await this.inspectRenderingStyles(resolvedPath);
    if (!fileNames.includes(this.styleFileName)) this.styleFileName = 'default.render.xml';
    this.stylePath = join(styleDirectory, this.styleFileName);
    await updateAppSettingsSection('osmand', { resourcesPath: resolvedPath });
    this.pendingTiles.clear();
    this.workers = this.createWorkers(this.createEnvironment());
    this.nextWorker = 0;
    return this.getRuntimeStatus();
  };

  @IpcHandler({ name: 'OsmAnd.getRenderingStyles' })
  readonly getRenderingStyles = async (): Promise<OsmAndRenderingStyle[]> => {
    const { styleDirectory, fileNames } = await this.inspectRenderingStyles(this.resourcesPath);
    const selectedFileName = fileNames.includes(this.styleFileName) ? this.styleFileName : 'default.render.xml';

    if (selectedFileName !== this.styleFileName) {
      this.styleFileName = selectedFileName;
      this.stylePath = join(styleDirectory, selectedFileName);
      this.pendingTiles.clear();
      await this.replaceWorkers();
    }

    return fileNames.map(fileName => {
      const baseName = fileName.slice(0, -'.render.xml'.length);
      const label = baseName.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ')
        .replace(/\b\w/g, character => character.toUpperCase());
      return { fileName, label, selected: fileName === this.styleFileName };
    }).sort((a, b) => a.label.localeCompare(b.label));
  };

  @IpcHandler({ name: 'OsmAnd.setRenderingStyle' })
  readonly setRenderingStyle = async (_event: IpcMainInvokeEvent, fileName: string): Promise<OsmAndRuntimeStatus> => {
    const update = this.styleChange.then(async () => {
      if (typeof fileName !== 'string' || !/^[a-zA-Z0-9_(). -]+\.render\.xml$/.test(fileName)) {
        throw new Error('[OsmAnd] invalid rendering style name: ' + String(fileName));
      }

      const { styleDirectory, fileNames } = await this.inspectRenderingStyles(this.resourcesPath);
      if (!fileNames.includes(fileName)) {
        const available = fileNames.map(name => join(styleDirectory, name)).join('\n');
        throw new Error('[OsmAnd] requested rendering style not found: ' + join(styleDirectory, fileName)
          + '\nRendering styles directory: ' + styleDirectory
          + '\nAvailable styles (' + fileNames.length + '):\n' + available);
      }

      if (fileName !== this.styleFileName) {
        this.styleFileName = fileName;
        this.stylePath = join(styleDirectory, fileName);
        await this.replaceWorkers();
        console.info('[OsmAnd] Rendering style applied:', fileName);
      }
    });
    this.styleChange = update.catch(() => undefined);
    await update;
    return this.getRuntimeStatus();
  };

  @IpcHandler({ name: 'OsmAnd.getRuntimeStatus' })
  readonly getRuntimeStatus = async (): Promise<OsmAndRuntimeStatus> => {
    await this.refreshSelectedObf();
    return ({
    helperPath: this.helperPath,
    helperAvailable: existsSync(this.helperPath),
    obfPath: this.obfPaths[0] || '',
    obfPaths: [...this.obfPaths],
    obfAvailable: this.obfPaths.length > 0 && this.obfPaths.every(path => existsSync(path)),
    resourcesPath: this.resourcesPath,
    resourcesAvailable: existsSync(this.resourcesPath),
    stylePath: this.stylePath,
    styleAvailable: existsSync(this.stylePath),
    cachePath: this.cachePath
    });
  };

  @IpcHandler({ name: 'OsmAnd.setActiveObfMaps' })
  readonly setActiveObfMaps = async (_event: IpcMainInvokeEvent, paths: string[]): Promise<string[]> => {
    if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string' || !/\.obf$/i.test(path))) {
      throw new Error('Active OBF selection must contain valid .obf file paths.');
    }
    const selectedPaths = [...new Set(paths.filter(path => existsSync(path)))];
    this.runtimeObfSelection = true;
    if (selectedPaths.length === this.obfPaths.length
      && selectedPaths.every((path, index) => path === this.obfPaths[index])) return [...this.obfPaths];
    await this.cancelRendering();
    const previousWorkers = this.workers;
    this.obfPaths = selectedPaths;
    this.workers = this.createWorkers(this.createEnvironment());
    this.pendingTiles.clear();
    this.nextWorker = 0;
    await Promise.all(previousWorkers.map(worker => worker.retire()));
    console.info('[OsmAnd] viewport_obf_selection', { count: selectedPaths.length, paths: selectedPaths });
    return [...this.obfPaths];
  };

  @IpcHandler({ name: 'OsmAnd.cancelRendering' })
  readonly cancelRendering = async (): Promise<void> => {
    this.pendingTiles.clear();
  };

  @IpcHandler({ name: 'OsmAnd.renderTile' })
  readonly renderTile = async (_event: IpcMainInvokeEvent, z: number, x: number, y: number, forceRender = false, suppliedTraceId?: string): Promise<OsmAndTileResult> => {
    const traceId = suppliedTraceId || 'osmand-' + z + '-' + x + '-' + y + '-' + Math.round(performance.now());
    const ipcStartedAt = performance.now();
    const preparationStartedAt = performance.now();
    await this.styleChange;
    this.refreshSavedRenderConfiguration();
    await this.ensureRenderWorkerCount();
    await this.refreshSelectedObf();
    const preparationMs = performance.now() - preparationStartedAt;
    if (!Number.isInteger(z) || z < 2 || z > 19) throw new Error('OsmAnd zoom must be an integer between 2 and 19.');
    const tileCount = 2 ** z;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= tileCount || y >= tileCount) {
      throw new Error('Invalid XYZ tile coordinates.');
    }
    if (!this.obfPaths.length) {
      return { width: TILE_SIZE, height: TILE_SIZE, stride: TILE_SIZE * 4, pixels: new Uint8Array(TILE_BYTES), cacheHit: false };
    }

    const styleCacheKey = this.styleFileName.replace(/\.render\.xml$/i, '').replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
    const mapCacheKey = this.obfPaths.length
      ? createHash('sha256').update(this.obfPaths.join('\0')).digest('hex').slice(0, 20)
      : 'default';
    const cacheFile = join(this.cachePath, mapCacheKey, 'native-1024-no-labels-v1', styleCacheKey, String(z), String(x), y + '.png');
    const key = this.obfPaths.join('|') + '/' + z + '/' + x + '/' + y;
    const cacheReadStartedAt = performance.now();
    let pixels = forceRender ? null : await this.readCachedTile(cacheFile, traceId);
    const cacheReadMs = performance.now() - cacheReadStartedAt;
    const cacheHit = pixels !== null;
    console.info('[OsmAnd][tile-trace][main-cache-lookup]', { traceId, z, x, y, cacheHit, cacheReadMs: +cacheReadMs.toFixed(2), forceRender });
    if (forceRender) {
      // Replace the cached tile only after any earlier render for this tile ends.
      const previousRender = this.pendingTiles.get(key);
      if (previousRender) await previousRender.catch(() => undefined);
      const forcedRender = this.renderAndCacheTile(z, x, y, cacheFile, traceId);
      this.pendingTiles.set(key, forcedRender);
      try {
        pixels = await forcedRender;
      } finally {
        if (this.pendingTiles.get(key) === forcedRender) this.pendingTiles.delete(key);
      }
    } else if (!pixels) {
      let pending = this.pendingTiles.get(key);
      if (!pending) {
        pending = this.renderAndCacheTile(z, x, y, cacheFile, traceId);
        this.pendingTiles.set(key, pending);
        void pending.finally(() => { if (this.pendingTiles.get(key) === pending) this.pendingTiles.delete(key); }).catch(() => undefined);
      }
      pixels = await pending;
    }
    const cacheToken = cacheHit ? undefined : osmandTileCacheWriter.stage(cacheFile, pixels, TILE_SIZE, TILE_SIZE, forceRender, traceId) ?? undefined;
    const totalMs = performance.now() - cacheReadStartedAt;
    const mainTotalMs = performance.now() - ipcStartedAt;
    console.info('[OsmAnd][tile-trace][main-result]', {
      traceId, z, x, y, source: cacheHit ? 'disk-cache' : 'native',
      preparationMs: +preparationMs.toFixed(2),
      cacheLookupAndDecodeMs: +totalMs.toFixed(2),
      mainTotalMs: +mainTotalMs.toFixed(2),
      pixelBytes: pixels.byteLength
    });
    return {
      width: TILE_SIZE, height: TILE_SIZE, stride: TILE_SIZE * 4,
      pixels, cacheHit, mainTotalMs,
      ...(cacheToken ? { cacheToken } : {})
    };
  };

  @IpcHandler({ name: 'OsmAnd.cacheTile' })
  readonly cacheTile = async (_event: Electron.IpcMainInvokeEvent, token: string): Promise<void> => {
    if (typeof token === 'string') osmandTileCacheWriter.commit(token);
  };

  @IpcHandler({ name: 'OsmAnd.shutdown' })
  readonly shutdown = async (): Promise<void> => {
    this.pendingTiles.clear();
  };

  private async renderAndCacheTile(z: number, x: number, y: number, _cacheFile: string, traceId: string): Promise<Buffer> {
    const longitude = (x + 0.5) / (2 ** z) * 360 - 180;
    const mercatorY = Math.PI * (1 - 2 * (y + 0.5) / (2 ** z));
    const latitude = Math.atan(Math.sinh(mercatorY)) * 180 / Math.PI;
    const frame = await osmandNativeRuntime.render(
      'no-labels', this.resourcesPath, this.stylePath, this.obfPaths,
      longitude, latitude, z, 0, traceId
    );
    console.info('[OsmAnd][tile-trace][native-frame-ready]', {
      traceId, width: frame.width, height: frame.height, bytes: frame.pixels.byteLength,
      nativeRenderMs: frame.nativeRenderMs, nodeBufferCopyMs: frame.nodeBufferCopyMs
    });
    return frame.pixels;
  }

  private async readCachedTile(path: string, traceId: string): Promise<Buffer | null> {
    const lookupStartedAt = performance.now();
    if (!existsSync(path)) {
      console.info('[OsmAnd][tile-trace][cache-miss]', { traceId, existsCheckMs: +(performance.now() - lookupStartedAt).toFixed(2) });
      return null;
    }
    try {
      const fileReadStartedAt = performance.now();
      const png = await readFile(path);
      const fileReadMs = performance.now() - fileReadStartedAt;
      const decodeStartedAt = performance.now();
      const image = nativeImage.createFromBuffer(png);
      const pngDecodeMs = performance.now() - decodeStartedAt;
      const size = image.getSize();
      if (size.width !== TILE_SIZE || size.height !== TILE_SIZE) throw new Error('Cached tile dimensions are invalid.');
      const bitmapStartedAt = performance.now();
      const bgra = image.toBitmap();
      const bitmapMs = performance.now() - bitmapStartedAt;
      if (bgra.length !== TILE_BYTES) throw new Error('Cached tile pixel data is invalid.');
      const convertStartedAt = performance.now();
      const rgba = Buffer.allocUnsafe(TILE_BYTES);
      for (let i = 0; i < bgra.length; i += 4) {
        rgba[i] = bgra[i + 2];
        rgba[i + 1] = bgra[i + 1];
        rgba[i + 2] = bgra[i];
        rgba[i + 3] = bgra[i + 3];
      }
      console.info('[OsmAnd][tile-trace][cache-load]', {
        traceId, pngBytes: png.byteLength, fileReadMs: +fileReadMs.toFixed(2),
        pngDecodeMs: +pngDecodeMs.toFixed(2), nativeImageToBitmapMs: +bitmapMs.toFixed(2),
        bgraToRgbaMs: +(performance.now() - convertStartedAt).toFixed(2),
        totalMs: +(performance.now() - lookupStartedAt).toFixed(2)
      });
      return rgba;
    } catch {
      await unlink(path).catch(() => undefined);
      return null;
    }
  }
}
