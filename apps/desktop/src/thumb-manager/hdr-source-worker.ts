import { parentPort } from 'node:worker_threads';
import Vips from 'wasm-vips';

type OpenRequest = { id: string; type: 'open'; source: string };
type RegionRequest = { id: string; type: 'region'; x: number; y: number; width: number; height: number };
type ReleaseRequest = { id: string; type: 'release' };
type Request = OpenRequest | RegionRequest | ReleaseRequest;

type Response = {
  id: string;
  success: boolean;
  error?: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  data?: Uint16Array;
};

let vipsPromise: Promise<typeof Vips> | null = null;
let sourceKey: string | null = null;
let sourceWidth = 0;
let sourceHeight = 0;
let sourcePixels: Uint16Array | null = null;

const getVips = (): Promise<typeof Vips> => {
  if (!vipsPromise) {
    vipsPromise = Vips().then(vips => {
      vips.Cache.max(0);
      vips.Cache.maxMem(0);
      return vips;
    });
  }
  return vipsPromise;
};

const floatToHalf = (value: number): number => {
  const float = new Float32Array([ value ]);
  const bits = new Uint32Array(float.buffer)[0];
  const sign = (bits >>> 16) & 0x8000;
  let exponent = ((bits >>> 23) & 0xff) - 127 + 15;
  let mantissa = bits & 0x7fffff;
  if (exponent <= 0) {
    if (exponent < -10) return sign;
    mantissa = (mantissa | 0x800000) >>> (1 - exponent);
    return sign | ((mantissa + 0x1000) >>> 13);
  }
  if (exponent >= 31) return sign | 0x7c00;
  mantissa += 0x1000;
  if (mantissa & 0x800000) {
    mantissa = 0;
    exponent++;
    if (exponent >= 31) return sign | 0x7c00;
  }
  return sign | (exponent << 10) | (mantissa >>> 13);
};

const openSource = async (source: string): Promise<{ width: number; height: number }> => {
  if (sourceKey === source && sourcePixels) return { width: sourceWidth, height: sourceHeight };
  sourcePixels = null;
  sourceKey = null;
  sourceWidth = 0;
  sourceHeight = 0;

  const vips = await getVips();
  using encoded = vips.Image.newFromFile(source, { access: 'random' });
  using linear = encoded.uhdr2scRGB();
  if (linear.bands < 3) throw new Error('The HDR source does not contain three RGB channels.');

  const width = linear.width;
  const height = linear.height;
  const rgb = linear.extractBand(0, { n: 3 });
  try {
    const pixels = rgb.writeToMemory();
    if (!(pixels instanceof Float32Array) && !(pixels instanceof Float64Array)) {
      throw new Error(`The HDR decoder returned ${pixels.constructor.name}, not linear floating-point pixels.`);
    }
    const half = new Uint16Array(width * height * 3);
    for (let index = 0; index < half.length; index++) half[index] = floatToHalf(Number(pixels[index]));
    sourcePixels = half;
    sourceKey = source;
    sourceWidth = width;
    sourceHeight = height;
    return { width, height };
  } finally {
    rgb.delete();
  }
};

const readRegion = (x: number, y: number, requestedWidth: number, requestedHeight: number): Response => {
  if (!sourcePixels) throw new Error('No HDR source is open.');
  const left = Math.max(0, Math.min(sourceWidth, Math.floor(x)));
  const top = Math.max(0, Math.min(sourceHeight, Math.floor(y)));
  const right = Math.max(left, Math.min(sourceWidth, Math.ceil(x + requestedWidth)));
  const bottom = Math.max(top, Math.min(sourceHeight, Math.ceil(y + requestedHeight)));
  const width = right - left;
  const height = bottom - top;
  const data = new Uint16Array(width * height * 4);
  const alpha = 0x3c00;
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      const sourceOffset = ((top + row) * sourceWidth + left + column) * 3;
      const targetOffset = (row * width + column) * 4;
      data[targetOffset] = sourcePixels[sourceOffset];
      data[targetOffset + 1] = sourcePixels[sourceOffset + 1];
      data[targetOffset + 2] = sourcePixels[sourceOffset + 2];
      data[targetOffset + 3] = alpha;
    }
  }
  return { id: '', success: true, width, height, x: left, y: top, data };
};

parentPort?.on('message', async (request: Request) => {
  try {
    if (request.type === 'open') {
      const dimensions = await openSource(request.source);
      parentPort?.postMessage({ id: request.id, success: true, ...dimensions } satisfies Response);
      return;
    }
    if (request.type === 'region') {
      const response = readRegion(request.x, request.y, request.width, request.height);
      parentPort?.postMessage({ ...response, id: request.id } satisfies Response, response.data ? [ response.data.buffer ] : []);
      return;
    }
    sourcePixels = null;
    sourceKey = null;
    sourceWidth = 0;
    sourceHeight = 0;
    parentPort?.postMessage({ id: request.id, success: true } satisfies Response);
  } catch (error) {
    parentPort?.postMessage({
      id: request.id,
      success: false,
      error: error instanceof Error ? error.message : String(error)
    } satisfies Response);
  }
});
