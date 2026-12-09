import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { registerAppShutdownTask } from '../app/shutdown-tasks';
import type {
  PhotoMetadataScanUpdate,
  PhotoMetadataScanWorkerResponse
} from './photo-db-worker.types';

export class PhotoDbWorkerManager {
  constructor() {
    registerAppShutdownTask('Photo database worker', () => this.shutdown());
  }

  private worker: Worker | null = null;
  private readonly pending = new Map<string, { resolve: (result?: number) => void; reject: (error: Error) => void }>();
  private shuttingDown = false;

  readonly reconcileDirectory = (directory: string, sourceNames?: string[], recursive = false): Promise<number> => {
    if (this.shuttingDown) return Promise.reject(new Error('Photo database worker is shutting down.'));
    const worker = this.getWorker();
    const id = randomUUID();
    return new Promise<number>((resolveRequest, rejectRequest) => {
      this.pending.set(id, { resolve: result => resolveRequest(result ?? 0), reject: rejectRequest });
      try {
        worker.postMessage({ id, type: 'reconcile', directory, sourceNames, recursive });
      } catch (error) {
        this.pending.delete(id);
        rejectRequest(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  readonly updateMetadataBatch = (updates: PhotoMetadataScanUpdate[]): Promise<void> => {
    if (!updates.length) return Promise.resolve();
    if (this.shuttingDown) return Promise.reject(new Error('Photo database worker is shutting down.'));

    const worker = this.getWorker();
    const id = randomUUID();
    return new Promise<void>((resolveRequest, rejectRequest) => {
      this.pending.set(id, { resolve: () => resolveRequest(), reject: rejectRequest });
      try {
        worker.postMessage({ id, type: 'update', updates });
      } catch (error) {
        this.pending.delete(id);
        rejectRequest(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  readonly shutdown = async (): Promise<void> => {
    this.shuttingDown = true;
    const worker = this.worker;
    this.worker = null;
    if (!worker) return;

    try {
      worker.postMessage({ type: 'shutdown' });
      await new Promise<void>(resolveExit => {
        worker.once('exit', () => resolveExit());
        worker.once('error', () => resolveExit());
      });
    } catch {
      try { await worker.terminate(); } catch { /* Ignore shutdown races. */ }
    }
    this.rejectPending(new Error('Photo database worker stopped during application shutdown.'));
  };

  private readonly getWorker = (): Worker => {
    if (this.worker) return this.worker;
    const workerPath = join(__dirname, 'photo-db-worker.js');
    const worker = new Worker(workerPath, {
      execArgv: workerPath.endsWith('.ts') ? [ '--require', 'ts-node/register' ] : undefined
    });
    this.worker = worker;

    worker.on('message', (response: PhotoMetadataScanWorkerResponse) => {
      const pending = this.pending.get(response.id);
      if (!pending) return;
      this.pending.delete(response.id);
      if (response.success) pending.resolve(response.result);
      else pending.reject(new Error(response.error ?? 'Photo database worker failed.'));
    });

    worker.on('error', error => {
      if (this.worker === worker) this.worker = null;
      this.rejectPending(error);
    });

    worker.on('exit', code => {
      if (this.worker !== worker) return;
      this.worker = null;
      if (!this.shuttingDown) {
        this.rejectPending(new Error(`Photo database worker exited unexpectedly (code ${code}).`));
      }
    });
    return worker;
  };

  private readonly rejectPending = (error: Error): void => {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  };
}
