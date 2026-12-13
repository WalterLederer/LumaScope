import { app } from 'electron';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const HEADER_BYTES = 16;
const MAGIC = 'LSCP';

export interface DxgiCapturedRegion {
  width: number;
  height: number;
  pixels: Uint16Array;
}

export const captureDxgiRegion = async (
  deviceName: string,
  left: number,
  top: number,
  width: number,
  height: number
): Promise<DxgiCapturedRegion> => {
  if (process.platform !== 'win32') throw new Error('DXGI Desktop Duplication is available only on Windows.');
  if (!deviceName || ![left, top, width, height].every(Number.isSafeInteger)
    || left < 0 || top < 0 || width < 1 || height < 1 || width > 65535 || height > 65535) {
    throw new Error('Invalid DXGI capture device or region.');
  }

  const executable = 'lumascope_dxgi_loupe.exe';
  const helperPath = app.isPackaged
    ? join(process.resourcesPath, 'hdr-capture', executable)
    : join(process.cwd(), 'tools', 'hdr-capture-prototype', 'stage', executable);
  if (!existsSync(helperPath)) throw new Error('The DXGI capture helper is missing. Run .\\build.ps1 first.');

  return await new Promise<DxgiCapturedRegion>((resolve, reject) => {
    const child = spawn(helperPath, ['--capture', deviceName, String(left), String(top), String(width), String(height)], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let pending = Buffer.alloc(0);
    let stderr = '';
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
      if (child.exitCode === null) child.kill();
    };

    child.stderr.on('data', chunk => {
      stderr += Buffer.from(chunk).toString('utf8');
      if (stderr.length > 16_384) stderr = stderr.slice(-16_384);
    });
    child.stdout.on('data', (chunk: Buffer | Uint8Array) => {
      if (settled) return;
      pending = pending.length ? Buffer.concat([pending, Buffer.from(chunk)]) : Buffer.from(chunk);
      if (pending.length < HEADER_BYTES) return;
      const magic = pending.toString('ascii', 0, 4);
      const resultWidth = pending.readUInt16LE(8);
      const resultHeight = pending.readUInt16LE(10);
      const byteLength = pending.readUInt32LE(12);
      const expectedBytes = resultWidth * resultHeight * 8;
      if (magic !== MAGIC || resultWidth !== width || resultHeight !== height || byteLength !== expectedBytes) {
        fail(new Error(`Invalid DXGI capture response (magic=${magic}, size=${resultWidth}x${resultHeight}, bytes=${byteLength}).`));
        return;
      }
      if (pending.length < HEADER_BYTES + byteLength) return;
      if (pending.length !== HEADER_BYTES + byteLength) {
        fail(new Error('DXGI capture helper returned unexpected trailing data.'));
        return;
      }
      const payload = pending.subarray(HEADER_BYTES);
      const bytes = payload.buffer.slice(payload.byteOffset, payload.byteOffset + byteLength);
      const pixels = new Uint16Array(bytes);
      settled = true;
      resolve({ width: resultWidth, height: resultHeight, pixels });
    });
    child.once('error', error => fail(error));
    child.once('close', code => {
      if (settled) return;
      fail(new Error(`DXGI capture helper exited with code ${code ?? 'unknown'}.${stderr.trim() ? ` ${stderr.trim()}` : ''}`));
    });
  });
};
