import { randomUUID } from 'node:crypto';
import { extname, join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ImageHistogram } from 'internal-api';
import { registerAppShutdownTask } from '../app/shutdown-tasks';
import type {
  ThumbWorkerCancelRequest,
  ThumbWorkerGenerateRequest,
  ThumbWorkerHistogramRequest,
  ThumbWorkerMetadataRequest,
  ThumbWorkerResponse
} from './thumb-worker';

export class ThumbManager {
  private static readonly workerRecycleAfterHeavyImages = 8;

  // Full-size camera RAW development can fragment wasm-vips memory even after
  // image disposal. Recreate the worker before a third consecutive RAW decode.
  private static readonly workerRecycleAfterCameraRawImages = 2;

  private static readonly cameraRawExtensions = new Set([ '.dng', '.rw2', '.raw' ]);

  // wasm-vips also allocates WASM memory while processing ordinary JPEG/PNG files.
  // Periodically recreate the worker so long gallery scans cannot accumulate heap fragmentation.
  private static readonly workerRecycleAfterImages = 250;

  private static readonly heavyExtensions = new Set([ '.jxr', '.avif', '.heif', '.heic', '.exr', '.hdr', '.tif', '.tiff', '.dng', '.rw2', '.raw' ]);

  private worker: Worker | null = null;

  private readonly workerPath: string;

  private readonly pendingRequests = new Map<string, (response: ThumbWorkerResponse) => void>();

  private workerQueue: Promise<void> = Promise.resolve();

  private heavyImagesSinceRestart = 0;

  private cameraRawImagesSinceRestart = 0;

  private imagesSinceRestart = 0;

  private readonly fullSizeConversionDurations = new Map<string, number>();

  private isTerminated = false;

  constructor(customWorkerPath?: string) {
    this.workerPath = customWorkerPath ? customWorkerPath : join(__dirname, `thumb-worker.js`);

    this.initWorker();
    registerAppShutdownTask('Thumbnail worker', () => this.terminate());
  }

  readonly generate = (
    source: string,
    target: string,
    width: number,
    height: number,
    signal?: AbortSignal,
    preserveAspectRatio = false
  ): Promise<boolean> => this.generateWithMetadata(source, target, width, height, signal, preserveAspectRatio)
    .then(result => result.success);

  readonly generateWithMetadata = (
    source: string,
    target: string,
    width: number,
    height: number,
    signal?: AbortSignal,
    preserveAspectRatio = false
  ): Promise<{ success: boolean; isHdr: boolean | null; error?: string }> => this.enqueue(() => this.runWorkerOperation(
    source,
    async () => {
      const startedAt = performance.now();
      const result = await this.generateQueued(source, target, width, height, signal, preserveAspectRatio);
      if (result.success && width === 0 && height === 0) {
        this.fullSizeConversionDurations.set(resolve(source), performance.now() - startedAt);
      }
      return { success: result.success, isHdr: result.success ? result.isHdr ?? null : null, error: result.error };
    }
  ));

  readonly fullSizeConversionDuration = (source: string): number | null =>
    this.fullSizeConversionDurations.get(resolve(source)) ?? null;

  private readonly generateQueued = async (
    source: string,
    target: string,
    width: number,
    height: number,
    signal?: AbortSignal,
    preserveAspectRatio = false
  ): Promise<Pick<ThumbWorkerResponse, 'success' | 'isHdr' | 'error'>> => {
    if (signal?.aborted) {
      return { success: false };
    }

    if (!this.worker) {
      this.initWorker();

      if (!this.worker) {
        console.error('[ThumbManager] Worker instance missing.');
        return { success: false };
      }
    }

    return new Promise<Pick<ThumbWorkerResponse, 'success' | 'isHdr' | 'error'>>(resolve => {
      const id = randomUUID();

      let onAbort: (() => void) | undefined;

      const cleanup = () => {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const wrappedResolve = (response: ThumbWorkerResponse) => {
        cleanup();
        resolve({ success: response.success, isHdr: response.isHdr, error: response.error });
      };

      this.pendingRequests.set(id, wrappedResolve);

      if (signal) {
        onAbort = () => {
          this.cancel(id);
          // Keep the queue occupied until the worker acknowledges cancellation
          // or finishes the active decode; otherwise later jobs overlap it.
        };

        if (signal.aborted) {
          onAbort();
          return;
        }

        signal.addEventListener('abort', onAbort, { once: true });
      }

      const request: ThumbWorkerGenerateRequest = {
        type: 'generate',
        id,
        source,
        target,
        width,
        height,
        preserveAspectRatio
      };

      try {
        const currentWorker = this.worker;

        if (currentWorker) {
          currentWorker.postMessage(request);
        } else {
          this.pendingRequests.delete(id);
          cleanup();
          resolve({ success: false, error: 'Thumbnail worker is unavailable.' });
        }
      } catch (err) {
        console.error('[ThumbManager] Failed to post message to worker:', err);
        this.pendingRequests.delete(id);
        cleanup();
        resolve({ success: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
  };

  readonly getImageDimensions = (source: string, includeHdr = false): Promise<{ width: number; height: number } | null> =>
    this.enqueue(() => this.runWorkerOperation(source, async () => {
      const metadata = await this.metadataInfoQueued(source);
      return metadata && (includeHdr || !metadata.isHdr)
        ? { width: metadata.width, height: metadata.height }
        : null;
    }));

  readonly getImageMetadata = (source: string): Promise<{ width: number; height: number; isHdr: boolean } | null> =>
    this.enqueue(() => this.runWorkerOperation(source, () => this.metadataInfoQueued(source)));

  private readonly metadataInfoQueued = async (source: string): Promise<{ width: number; height: number; isHdr: boolean } | null> => {
    if (!this.worker) this.initWorker();
    if (!this.worker) return null;

    return new Promise(resolve => {
      const id = randomUUID();
      this.pendingRequests.set(id, response => {
        resolve(response.success && Number.isFinite(response.width) && Number.isFinite(response.height)
          ? { width: response.width!, height: response.height!, isHdr: response.isHdr === true }
          : null);
      });

      const request: ThumbWorkerMetadataRequest = { type: 'metadata', id, source };
      try {
        this.worker?.postMessage(request);
      } catch (error) {
        console.error('[ThumbManager] Failed to read image metadata:', error);
        this.pendingRequests.delete(id);
        resolve(null);
      }
    });
  };

  readonly histogram = (source: string): Promise<ImageHistogram | null> =>
    this.enqueue(() => this.runWorkerOperation(source, () => this.histogramQueued(source)));

  private readonly histogramQueued = async (source: string): Promise<ImageHistogram | null> => {
    if (!this.worker) {
      this.initWorker();
    }

    if (!this.worker) {
      return null;
    }

    return new Promise((resolve, reject) => {
      const id = randomUUID();
      this.pendingRequests.set(id, response => {
        if (!response.success) {
          reject(new Error(response.error ?? 'Histogram worker failed.'));
          return;
        }

        resolve(response.histogram ?? null);
      });

      const request: ThumbWorkerHistogramRequest = { type: 'histogram', id, source };
      try {
        this.worker?.postMessage(request);
      } catch (error) {
        console.error('[ThumbManager] Failed to request image histogram:', error);
        this.pendingRequests.delete(id);
        reject(error);
      }
    });
  };

  readonly cancel = (id: string) => {
    try {
      if (this.worker) {
        const request: ThumbWorkerCancelRequest = {
          type: 'cancel',
          id
        };
        this.worker.postMessage(request);
      }
    } catch (err) {
      console.error('[ThumbManager] Failed to post cancel message to worker:', err);
    }
  };

  readonly terminate = async (): Promise<void> => {
    this.isTerminated = true;
    this.flushPendingRequests(false);
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      try { await worker.terminate(); }
      catch (err) { console.error('[ThumbManager] Failed to terminate worker:', err); }
    }
  };

  private readonly initWorker = () => {
    if (this.isTerminated) {
      return;
    }

    try {
      this.heavyImagesSinceRestart = 0;
      this.cameraRawImagesSinceRestart = 0;
      this.imagesSinceRestart = 0;
      this.worker = new Worker(this.workerPath, {
        execArgv: this.workerPath.endsWith('.ts') ? [ '--require', 'ts-node/register' ] : undefined
      });

      this.worker.on('message', (response: ThumbWorkerResponse) => {
        const callback = this.pendingRequests.get(response.id);

        if (callback) {
          this.pendingRequests.delete(response.id);
          callback(response);
        }
      });

      this.worker.on('error', err => {
        console.error('[ThumbManager] Worker error:', err);
        this.flushPendingRequests(false);
        this.restartWorker();
      });

      this.worker.on('exit', code => {
        if (!this.isTerminated) {
          if (code !== 0) {
            console.error(`[ThumbManager] Worker stopped with exit code ${code}`);
          }

          this.flushPendingRequests(false);
          this.restartWorker();
        }
      });
    } catch (err) {
      console.error('[ThumbManager] Failed to create worker:', err);
      this.worker = null;
    }
  };

  private readonly enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = this.workerQueue.then(operation, operation);
    this.workerQueue = result.then(() => undefined, () => undefined);
    return result;
  };

  private readonly runWorkerOperation = async <T>(source: string, operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation();
    } finally {
      this.imagesSinceRestart++;

      const extension = extname(source).toLowerCase();
      if (ThumbManager.heavyExtensions.has(extension)) {
        this.heavyImagesSinceRestart++;
      }
      if (ThumbManager.cameraRawExtensions.has(extension)) {
        this.cameraRawImagesSinceRestart++;
      }

      if (
        this.cameraRawImagesSinceRestart >= ThumbManager.workerRecycleAfterCameraRawImages
        || this.heavyImagesSinceRestart >= ThumbManager.workerRecycleAfterHeavyImages
        || this.imagesSinceRestart >= ThumbManager.workerRecycleAfterImages
      ) {
        await this.recycleWorker();
      }
    }
  };

  private readonly recycleWorker = async () => {
    const worker = this.worker;
    this.worker = null;

    if (worker) {
      worker.removeAllListeners();

      try {
        await worker.terminate();
      } catch (error) {
        console.error('[ThumbManager] Failed to recycle thumbnail worker:', error);
      }
    }

    this.initWorker();
  };

  private readonly restartWorker = () => {
    if (this.isTerminated) {
      return;
    }

    this.worker = null;
    this.initWorker();
  };

  private readonly flushPendingRequests = (result: boolean) => {
    for (const [ , resolve ] of this.pendingRequests) {
      resolve({ id: '', success: result });
    }

    this.pendingRequests.clear();
  };
}
