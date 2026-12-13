import { app } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export interface DxgiLoupeFrame {
  sequence: number;
  width: 268;
  height: 268;
  pixels: Uint16Array;
}

const HEADER_BYTES = 16;
const CROP_BYTES = 268 * 268 * 8;
const READY_MAGIC = 'LSRD';
const FRAME_MAGIC = 'LSFR';

export class DxgiLoupeHost {
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private readyResolve: (() => void) | null = null;
  private readyReject: ((error: Error) => void) | null = null;
  private readyTimer: NodeJS.Timeout | null = null;
  private onFrame: ((frame: DxgiLoupeFrame) => void) | null = null;
  private onError: ((error: Error) => void) | null = null;

  async start(onFrame: (frame: DxgiLoupeFrame) => void, onError: (error: Error) => void): Promise<void> {
    if (process.platform !== 'win32') throw new Error('DXGI loupe capture is only available on Windows.');
    if (this.child && this.child.exitCode === null) return;

    const executable = 'lumascope_dxgi_loupe.exe';
    const helperPath = app.isPackaged
      ? join(process.resourcesPath, 'hdr-capture', executable)
      : join(process.cwd(), 'tools', 'hdr-capture-prototype', 'stage', executable);
    if (!existsSync(helperPath)) throw new Error('The DXGI loupe helper is missing. Run npm run build:dxgi-loupe first.');

    this.onFrame = onFrame;
    this.onError = onError;
    this.pending = Buffer.alloc(0);
    const child = spawn(helperPath, ['--server'], { stdio: 'pipe', windowsHide: true });
    this.child = child;

    const ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
      this.readyTimer = setTimeout(() => reject(new Error('DXGI loupe helper did not send its ready signal within 5 seconds.')), 5000);
    });

    child.stdout.on('data', (chunk: Buffer | Uint8Array) => this.consume(Buffer.from(chunk)));
    child.stderr.on('data', (chunk: Buffer | Uint8Array) => {
      const message = Buffer.from(chunk).toString('utf8').trim();
      if (message) console.warn('[DXGI Loupe]', message);
    });
    child.once('error', error => this.fail(error));
    child.once('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.clearReadyTimer();
      const error = new Error(`DXGI loupe helper exited (code ${code ?? 'unknown'}, signal ${signal ?? 'none'}).`);
      this.readyReject?.(error);
      this.readyResolve = null;
      this.readyReject = null;
      if (code !== 0 && code !== null) this.onError?.(error);
    });

    await ready;
  }

  private consume(chunk: Buffer): void {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    while (this.pending.length >= HEADER_BYTES) {
      const magic = this.pending.toString('ascii', 0, 4);
      const sequence = this.pending.readUInt32LE(4);
      const width = this.pending.readUInt16LE(8);
      const height = this.pending.readUInt16LE(10);
      const byteLength = this.pending.readUInt32LE(12);

      if (magic === READY_MAGIC) {
        this.pending = this.pending.subarray(HEADER_BYTES);
        this.clearReadyTimer();
        this.readyResolve?.();
        this.readyResolve = null;
        this.readyReject = null;
        continue;
      }
      if (magic !== FRAME_MAGIC || width !== 268 || height !== 268 || byteLength !== CROP_BYTES) {
        this.fail(new Error(`Invalid DXGI loupe protocol header: magic=${magic}, size=${width}x${height}, bytes=${byteLength}.`));
        return;
      }
      if (this.pending.length < HEADER_BYTES + byteLength) return;
      const payload = this.pending.subarray(HEADER_BYTES, HEADER_BYTES + byteLength);
      const pixelBytes = payload.buffer.slice(payload.byteOffset, payload.byteOffset + byteLength);
      const pixels = new Uint16Array(pixelBytes);
      this.pending = this.pending.subarray(HEADER_BYTES + byteLength);
      this.onFrame?.({ sequence, width: 268, height: 268, pixels });
    }
  }

  private fail(error: Error): void {
    this.clearReadyTimer();
    this.readyReject?.(error);
    this.readyResolve = null;
    this.readyReject = null;
    this.onError?.(error);
  }

  private clearReadyTimer(): void {
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.readyTimer = null;
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.clearReadyTimer();
    this.readyResolve = null;
    this.readyReject = null;
    this.onFrame = null;
    this.onError = null;
    child.kill();
    await new Promise<void>(resolve => {
      if (child.exitCode !== null) return resolve();
      const timeout = setTimeout(() => resolve(), 1000);
      child.once('exit', () => { clearTimeout(timeout); resolve(); });
    });
  }
}
