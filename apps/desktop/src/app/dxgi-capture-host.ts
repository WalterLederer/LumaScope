import { app } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export interface DxgiCapturedRegion {
  width: number;
  height: number;
  pixels: Uint16Array;
}

export interface DxgiNativeLoupeEvent { type: 'ready' | 'frame' | 'error'; sequence?: number; width?: number; height?: number; pixels?: Buffer; message?: string; }

export interface DxgiNativeAddon {
  encodeJxr(pixels: Buffer, width: number, height: number, quality: number, outputPath: string): Promise<boolean>;
  captureRegion(deviceName: string, left: number, top: number, width: number, height: number): Promise<{
    width: number;
    height: number;
    pixels: Buffer;
  }>;
  captureLoupeRegionSdr(left: number, top: number, width: number, height: number): Promise<{
    width: number;
    height: number;
    pixels: Buffer;
    format: string;
  }>;
  captureLoupeRegion(left: number, top: number, width: number, height: number): Promise<{
    width: number;
    height: number;
    pixels: Buffer;
  }>;
  startLoupe(deviceName: string, callback: (event: DxgiNativeLoupeEvent) => void): boolean;
  stopLoupe(): boolean;
}

let nativeAddon: DxgiNativeAddon | null = null;

export const getDxgiNativeAddon = (): DxgiNativeAddon => {
  if (nativeAddon) return nativeAddon;
  const addonPath = app.isPackaged
    ? join(process.resourcesPath, 'hdr-capture', 'lumascope_dxgi.node')
    : join(process.cwd(), 'tools', 'dxgi-native', 'stage', 'lumascope_dxgi.node');
  if (!existsSync(addonPath)) {
    throw new Error('The native DXGI Node-API module is missing. Run npm run build:dxgi-native first.');
  }
  const nodeModule = process.getBuiltinModule('node:module') as typeof import('node:module') | undefined;
  if (!nodeModule) throw new Error('Node.js module API is unavailable.');
  const requireFromDesktop = nodeModule.createRequire(join(__dirname, 'package.json'));
  nativeAddon = requireFromDesktop(addonPath) as DxgiNativeAddon;
  if (typeof nativeAddon.encodeJxr !== 'function' || typeof nativeAddon.captureRegion !== 'function' || typeof nativeAddon.captureLoupeRegion !== 'function' || typeof nativeAddon.captureLoupeRegionSdr !== 'function') {
    throw new Error('The native DXGI/WIC module is missing a required API. Rebuild it with npm run build:dxgi-native.');
  }
  return nativeAddon;
};

export const captureDxgiLoupeRegion = async (
  left: number,
  top: number,
  width: number,
  height: number
): Promise<DxgiCapturedRegion> => {
  if (process.platform !== 'win32') throw new Error('DXGI loupe capture is available only on Windows.');
  if (![left, top, width, height].every(Number.isSafeInteger)
    || left < 0 || top < 0 || width < 1 || height < 1 || width > 65535 || height > 65535) {
    throw new Error('Invalid DXGI loupe capture region.');
  }
  const capture = await getDxgiNativeAddon().captureLoupeRegion(left, top, width, height);
  return {
    width: capture.width,
    height: capture.height,
    pixels: new Uint16Array(capture.pixels.buffer, capture.pixels.byteOffset, capture.pixels.byteLength / 2)
  };
};

export const captureDxgiLoupeRegionSdr = async (
  left: number,
  top: number,
  width: number,
  height: number
): Promise<{ width: number; height: number; pixels: Uint8Array }> => {
  if (process.platform !== 'win32') throw new Error('DXGI loupe capture is available only on Windows.');
  if (![left, top, width, height].every(Number.isSafeInteger)
    || left < 0 || top < 0 || width < 1 || height < 1 || width > 65535 || height > 65535) {
    throw new Error('Invalid DXGI SDR capture region.');
  }
  const capture = await getDxgiNativeAddon().captureLoupeRegionSdr(left, top, width, height);
  if (capture.format !== 'bgra8' || capture.width !== width || capture.height !== height
    || !Buffer.isBuffer(capture.pixels) || capture.pixels.byteLength !== width * height * 4) {
    throw new Error('The native DXGI module returned an invalid SDR capture buffer.');
  }
  return { width: capture.width, height: capture.height, pixels: new Uint8Array(
    capture.pixels.buffer, capture.pixels.byteOffset, capture.pixels.byteLength
  ) };
};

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

  const result = await getDxgiNativeAddon().captureRegion(deviceName, left, top, width, height);
  if (result.width !== width || result.height !== height
    || !Buffer.isBuffer(result.pixels) || result.pixels.byteLength !== width * height * 8) {
    throw new Error('The native DXGI module returned an invalid capture buffer.');
  }
  const pixels = new Uint16Array(
    result.pixels.buffer,
    result.pixels.byteOffset,
    result.pixels.byteLength / Uint16Array.BYTES_PER_ELEMENT
  );
  return { width, height, pixels };
};

export const encodeJxrCapture = async (
  pixels: Buffer,
  width: number,
  height: number,
  quality: number,
  outputPath: string
): Promise<void> => {
  if (process.platform !== 'win32') throw new Error('WIC JPEG XR encoding is available only on Windows.');
  if (!Buffer.isBuffer(pixels) || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width < 1 || height < 1 || pixels.byteLength !== width * height * 8
    || !Number.isInteger(quality) || quality < 0 || quality > 100 || !outputPath) {
    throw new Error('Invalid FP16 JPEG XR input or output settings.');
  }
  await getDxgiNativeAddon().encodeJxr(pixels, width, height, quality, outputPath);
};
