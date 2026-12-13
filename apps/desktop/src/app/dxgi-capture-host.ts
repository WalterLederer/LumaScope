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
    const header = Buffer.alloc(HEADER_BYTES);
    let headerReceived = 0;
    let payload: Buffer | null = null;
    let payloadReceived = 0;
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
      const data = Buffer.from(chunk);
      let offset = 0;
      if (headerReceived < HEADER_BYTES) {
        const count = Math.min(HEADER_BYTES - headerReceived, data.length);
        data.copy(header, headerReceived, 0, count);
        headerReceived += count;
        offset += count;
        if (headerReceived === HEADER_BYTES) {
          const magic = header.toString('ascii', 0, 4);
          const resultWidth = header.readUInt16LE(8);
          const resultHeight = header.readUInt16LE(10);
          const byteLength = header.readUInt32LE(12);
          const expectedBytes = resultWidth * resultHeight * 8;
          if (magic !== MAGIC || resultWidth !== width || resultHeight !== height || byteLength !== expectedBytes) {
            fail(new Error(`Invalid DXGI capture response (magic=${magic}, size=${resultWidth}x${resultHeight}, bytes=${byteLength}).`));
            return;
          }
          payload = Buffer.allocUnsafe(byteLength);
        }
      }
      if (payload && offset < data.length) {
        const count = Math.min(payload.length - payloadReceived, data.length - offset);
        data.copy(payload, payloadReceived, offset, offset + count);
        payloadReceived += count;
        offset += count;
      }
      if (payload && payloadReceived === payload.length) {
        if (offset !== data.length) {
          fail(new Error('DXGI capture helper returned unexpected trailing data.'));
          return;
        }
        const bytes = payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
        const pixels = new Uint16Array(bytes);
        settled = true;
        resolve({ width, height, pixels });
      }
    });
    child.once('error', error => fail(error));
    child.once('close', code => {
      if (settled) return;
      fail(new Error(`DXGI capture helper exited with code ${code ?? 'unknown'}.${stderr.trim() ? ` ${stderr.trim()}` : ''}`));
    });
  });
};
