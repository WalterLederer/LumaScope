import { randomUUID } from 'node:crypto';
import { basename, extname, join } from 'node:path';
import { stat } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { BrowserWindow } from 'electron';
import { IpcHandler } from '../app/decorators/ipc-handler';
import { Injector } from '../injector/injector';
import { getFullSizeDerivative } from '../protocol-handler/full-size-derivative';
import { registerAppShutdownTask } from '../app/shutdown-tasks';
import { queryWindowsHdrDisplayHeadroom } from '../app/windows-hdr-display';

type HdrSourceResponse = {
  id: string;
  success: boolean;
  error?: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  data?: Uint16Array;
  histogram?: import('internal-api').ImageHistogram;
  diagnostics?: Record<string, unknown>;
};

type PendingRequest = (response: HdrSourceResponse) => void;

export class HdrSourceManager {
  private readonly workerPath = join(__dirname, 'hdr-source-worker.js');
  private worker: Worker | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private activeSource: { path: string; key: string; displayHeadroom: number; width: number; height: number; dynamicRange: 'hdr' | 'sdr' } | null = null;
  private sourceOperations: Promise<void> = Promise.resolve();
  private readonly openingSources = new Map<string, Promise<{ width: number; height: number; dynamicRange: 'hdr' | 'sdr' }>>();
  private terminated = false;

  constructor() {
    this.startWorker();
    registerAppShutdownTask('HDR source worker', () => this.terminate());
  }


  private readonly getDisplayHeadroom = (): { displayHeadroom: number; diagnostics: ReturnType<typeof queryWindowsHdrDisplayHeadroom> } => {
    const diagnostics = queryWindowsHdrDisplayHeadroom();
    const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null;
    const bounds = window?.getBounds();
    if (!bounds) return { displayHeadroom: 1, diagnostics };
    const centerX = bounds.x + bounds.width / 2;
    const centerY = bounds.y + bounds.height / 2;
    const display = diagnostics.displays.find(candidate =>
      centerX >= candidate.desktopCoordinates.left && centerX < candidate.desktopCoordinates.right &&
      centerY >= candidate.desktopCoordinates.top && centerY < candidate.desktopCoordinates.bottom
    );
    return {
      displayHeadroom: display?.hdrEnabled && display.relativeHeadroom !== null
        ? display.relativeHeadroom
        : 1,
      diagnostics
    };
  };

  @IpcHandler({ name: 'HdrSource.open' })
  readonly open = async (_: unknown, source: string): Promise<{ width: number; height: number; dynamicRange: 'hdr' | 'sdr' }> => {
    const display = this.getDisplayHeadroom();
    const displayHeadroom = display.displayHeadroom;
    const requestKey = `${source}:headroom:${displayHeadroom}`;
    const existing = this.openingSources.get(requestKey);
    if (existing) return existing;

    const opening = this.serializeSourceOperation(async () => {
      console.info(`[Image source] open requested ${JSON.stringify({ file: basename(source), extension: extname(source).toLowerCase() })}`);
      console.info(`[Image source] Windows display headroom ${JSON.stringify(display.diagnostics)}`);
      const injector = Injector.getInstance();
      const thumbManager = injector.inject('ThumbManager');
      const derivative = await getFullSizeDerivative(source, injector.inject('CacheManager'), thumbManager, 'preview');
      const resolvedSource = derivative ?? source;
      const metadata = await thumbManager.getImageMetadata(resolvedSource);
      console.info(`[Image source] source resolved ${JSON.stringify({ file: basename(resolvedSource), extension: extname(resolvedSource).toLowerCase(), isHdr: metadata?.isHdr ?? null })}`);
      const dynamicRange: 'hdr' | 'sdr' = metadata?.isHdr === false ? 'sdr' : 'hdr';
      const sourceStat = await stat(resolvedSource);
      const key = `${resolvedSource}:${sourceStat.size}:${sourceStat.mtimeMs}:${sourceStat.ctimeMs}:range:${dynamicRange}:headroom:${displayHeadroom}`;
      if (this.activeSource?.key === key) {
        return { width: this.activeSource.width, height: this.activeSource.height, dynamicRange: this.activeSource.dynamicRange };
      }
      const response = await this.request({ type: 'open', source: resolvedSource, key, displayHeadroom, dynamicRange });
      if (!response.success || !response.width || !response.height) {
        throw new Error(response.error ?? 'The image source could not be opened.');
      }
      const gainmapDiagnostics = response.diagnostics ?? {};
      const capacityMinStops = typeof gainmapDiagnostics.hdrCapacityMin === 'number' ? gainmapDiagnostics.hdrCapacityMin : null;
      const capacityMaxStops = typeof gainmapDiagnostics.hdrCapacityMax === 'number' ? gainmapDiagnostics.hdrCapacityMax : null;
      const gainmapWeightsByDisplay = display.diagnostics.displays.flatMap(display => {
        if (!display.hdrEnabled || display.relativeHeadroom === null || capacityMinStops === null || capacityMaxStops === null) return [];
        const denominator = capacityMaxStops - capacityMinStops;
        const weight = denominator > 0
          ? Math.max(0, Math.min(1, (Math.log2(display.relativeHeadroom) - capacityMinStops) / denominator))
          : 1;
        return [{ deviceName: display.deviceName, displayHeadroom: display.relativeHeadroom, gainmapWeight: weight }];
      });
      console.info(`[Image source] ready ${JSON.stringify({ file: basename(resolvedSource), width: response.width, height: response.height, ...gainmapDiagnostics, gainmapWeightsByDisplay })}`);
      this.activeSource = { path: resolvedSource, key, displayHeadroom, width: response.width, height: response.height, dynamicRange };
      return { width: response.width, height: response.height, dynamicRange };
    });

    this.openingSources.set(requestKey, opening);
    void opening.finally(() => {
      if (this.openingSources.get(requestKey) === opening) this.openingSources.delete(requestKey);
    }).catch(() => undefined);
    return opening;
  };

  readonly calculateHistogram = (source: string): Promise<import('internal-api').ImageHistogram> => this.serializeSourceOperation(async () => {
    const injector = Injector.getInstance();
    const derivative = await getFullSizeDerivative(source, injector.inject('CacheManager'), injector.inject('ThumbManager'), 'histogram');
    const resolvedSource = derivative ?? source;
    const sourceStat = await stat(resolvedSource);
    const displayHeadroom = this.activeSource?.path === resolvedSource
      ? this.activeSource.displayHeadroom
      : this.getDisplayHeadroom().displayHeadroom;
    const key = `${resolvedSource}:${sourceStat.size}:${sourceStat.mtimeMs}:${sourceStat.ctimeMs}:headroom:${displayHeadroom}`;
    const thumbManager = injector.inject('ThumbManager');
    const metadata = await thumbManager.getImageMetadata(resolvedSource);
    if (metadata && !metadata.isHdr) {
      const sdrHistogram = await thumbManager.histogram(resolvedSource);
      if (sdrHistogram) return sdrHistogram;
      throw new Error('The SDR image histogram could not be calculated.');
    }
    if (this.activeSource?.path === resolvedSource) this.activeSource = { ...this.activeSource, key, displayHeadroom };
    const response = await this.request({ type: 'histogram', source: resolvedSource, key, displayHeadroom, dynamicRange: 'hdr' });
    if (!response.success || !response.histogram) {
      throw new Error(response.error ?? 'The HDR source histogram could not be calculated.');
    }
    return response.histogram;
  });
  @IpcHandler({ name: 'HdrSource.region' })
  readonly region = async (_: unknown, x: number, y: number, width: number, height: number): Promise<{
    width: number; height: number; x: number; y: number; data: Uint16Array;
  } | null> => this.serializeSourceOperation(async () => {
    const source = this.activeSource;
    if (!source) throw new Error('No image source is active.');
    // A worker request must never leave the pointer sampler blocked forever.
    // If decoding/another queued task stalls the worker, restart it and let the
    // renderer fall back rather than freezing the loupe permanently.
    const response = await this.request({ type: 'region', source: source.path, key: source.key, displayHeadroom: source.displayHeadroom, dynamicRange: source.dynamicRange, x, y, width, height }, 8000);
    if (!response.success || !response.data || response.width === undefined || response.height === undefined) {
      if (!response.success) throw new Error(response.error ?? 'The image source region could not be read.');
      return null;
    }
    return { width: response.width, height: response.height, x: response.x ?? 0, y: response.y ?? 0, data: response.data };
  });

  @IpcHandler({ name: 'HdrSource.release' })
  readonly release = (): Promise<void> => this.serializeSourceOperation(async () => {
    if (this.worker) await this.request({ type: 'release' });
    this.activeSource = null;
  });

  private readonly serializeSourceOperation = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = this.sourceOperations.then(operation);
    this.sourceOperations = result.then(() => undefined, () => undefined);
    return result;
  };

  private readonly request = (payload: Record<string, unknown>, timeoutMs = 30000): Promise<HdrSourceResponse> => {
    if (!this.worker) this.startWorker();
    if (!this.worker) return Promise.reject(new Error('HDR source worker is unavailable.'));
    const worker = this.worker;
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        const error = new Error(`HDR source worker request timed out (${payload.type}).`);
        reject(error);
        // A timed-out worker may still be busy in synchronous native/WASM work.
        // Terminate it so queued region requests cannot remain stuck behind it.
        if (this.worker === worker) {
          this.worker = null;
          this.activeSource = null;
          this.flushPending(error);
          void worker.terminate();
          this.startWorker();
        }
      }, timeoutMs);
      this.pending.set(id, response => {
        clearTimeout(timeout);
        if (response.success) resolve(response);
        else reject(new Error(response.error ?? 'HDR source worker request failed.'));
      });
      try {
        worker.postMessage({ ...payload, id });
      } catch (error) {
        clearTimeout(timeout);
        this.pending.delete(id);
        reject(error);
      }
    });
  };

  private readonly startWorker = (): void => {
    if (this.terminated || this.worker) return;
    const worker = new Worker(this.workerPath, {
      execArgv: this.workerPath.endsWith('.ts') ? [ '--require', 'ts-node/register' ] : undefined
    });
    this.worker = worker;
    worker.on('message', (response: HdrSourceResponse) => {
      const callback = this.pending.get(response.id);
      if (!callback) return;
      this.pending.delete(response.id);
      callback(response);
    });
    worker.on('error', error => {
      console.error('[HdrSourceManager] Worker error:', error);
      this.flushPending(error);
      this.worker = null;
      this.activeSource = null;
      this.startWorker();
    });
    worker.on('exit', code => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.activeSource = null;
      if (code !== 0) {
        this.flushPending(new Error(`HDR source worker exited with code ${code}.`));
        this.startWorker();
      }
    });
  };

  private readonly flushPending = (error: Error): void => {
    for (const [ , callback ] of this.pending) callback({ id: '', success: false, error: error.message });
    this.pending.clear();
  };

  private readonly terminate = async (): Promise<void> => {
    this.terminated = true;
    this.flushPending(new Error('HDR source worker was terminated.'));
    const worker = this.worker;
    this.worker = null;
    this.activeSource = null;
    if (worker) await worker.terminate();
  };
}
