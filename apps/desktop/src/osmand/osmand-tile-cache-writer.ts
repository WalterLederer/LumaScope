import { Worker } from 'node:worker_threads';

interface PendingCacheTile {
  path: string;
  pixels: Uint8Array;
  width: number;
  height: number;
}

const MAX_STAGED_TILES = 12;
const MAX_PENDING_WRITES = 6;

const workerSource = String.raw`
const { parentPort } = require('node:worker_threads');
const { deflateSync } = require('node:zlib');
const { mkdir, writeFile, rename, unlink } = require('node:fs/promises');
const { dirname } = require('node:path');

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[n] = c >>> 0;
}
function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const body = Buffer.concat([name, data]);
  const result = Buffer.allocUnsafe(data.length + 12);
  result.writeUInt32BE(data.length, 0);
  body.copy(result, 4);
  result.writeUInt32BE(crc32(body), data.length + 8);
  return result;
}
async function writeTile(message) {
  const { path, pixels, width, height, id } = message;
  const stride = width * 4;
  if (pixels.length !== stride * height) throw new Error('Invalid RGBA tile buffer.');
  const scanlines = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const target = y * (stride + 1);
    scanlines[target] = 0;
    Buffer.from(pixels.buffer, pixels.byteOffset + y * stride, stride).copy(scanlines, target + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const png = Buffer.concat([
    Buffer.from([137,80,78,71,13,10,26,10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(scanlines)),
    chunk('IEND', Buffer.alloc(0))
  ]);
  const temporary = path + '.' + process.pid + '.' + id + '.tmp';
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temporary, png);
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}
let writeQueue = Promise.resolve();
parentPort.on('message', message => {
  writeQueue = writeQueue.then(() => writeTile(message)).then(
    () => parentPort.postMessage({ id: message.id, ok: true }),
    error => parentPort.postMessage({ id: message.id, ok: false, error: String(error && error.message || error) })
  );
});
`;

class OsmAndTileCacheWriter {
  private worker: Worker | null = null;
  private nextId = 0;
  private readonly staged = new Map<string, PendingCacheTile>();
  private readonly stagedByPath = new Map<string, string>();
  private readonly pendingWrites = new Map<number, string>();

  stage(path: string, pixels: Uint8Array, width: number, height: number, replace = false): string | null {
    const existing = this.stagedByPath.get(path);
    if (existing) {
      if (replace) this.staged.set(existing, { path, pixels, width, height });
      return existing;
    }
    while (this.staged.size >= MAX_STAGED_TILES) {
      const oldest = this.staged.keys().next().value as string | undefined;
      if (!oldest) return null;
      const removed = this.staged.get(oldest);
      this.staged.delete(oldest);
      if (removed) this.stagedByPath.delete(removed.path);
    }
    const token = (++this.nextId).toString(36);
    this.staged.set(token, { path, pixels, width, height });
    this.stagedByPath.set(path, token);
    return token;
  }

  commit(token: string): void {
    const tile = this.staged.get(token);
    if (!tile) return;
    this.staged.delete(token);
    this.stagedByPath.delete(tile.path);
    if (this.pendingWrites.size >= MAX_PENDING_WRITES) return;
    let id: number | undefined;
    try {
      const worker = this.getWorker();
      id = ++this.nextId;
      // The copy happens only after MapLibre has created its bitmap. Transfer
      // the dedicated ArrayBuffer so PNG encoding never blocks the main thread.
      const pixels = Uint8Array.from(tile.pixels);
      this.pendingWrites.set(id, tile.path);
      worker.postMessage({
        id, path: tile.path, width: tile.width, height: tile.height, pixels
      }, [pixels.buffer as ArrayBuffer]);
    } catch (error) {
      if (id !== undefined) this.pendingWrites.delete(id);
      console.warn('[OsmAnd tile cache] Background cache write could not be queued:', error);
    }
  }

  discard(token: string): void {
    const tile = this.staged.get(token);
    this.staged.delete(token);
    if (tile) this.stagedByPath.delete(tile.path);
  }

  private getWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(workerSource, { eval: true });
    worker.unref();
    worker.on('message', (message: { id: number; ok: boolean; error?: string }) => {
      const path = this.pendingWrites.get(message.id);
      this.pendingWrites.delete(message.id);
      if (!message.ok) console.warn('[OsmAnd tile cache] Background PNG write failed:', { path, error: message.error });
    });
    worker.on('error', error => {
      console.warn('[OsmAnd tile cache] Background worker failed:', error.message);
      this.worker = null;
      this.pendingWrites.clear();
    });
    worker.on('exit', code => {
      if (this.worker === worker) this.worker = null;
      if (code !== 0) console.warn('[OsmAnd tile cache] Background worker exited:', code);
    });
    this.worker = worker;
    return worker;
  }
}

export const osmandTileCacheWriter = new OsmAndTileCacheWriter();
