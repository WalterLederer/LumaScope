import { parentPort } from 'node:worker_threads';
import Vips from 'wasm-vips';
import type { ImageHistogram } from 'internal-api';

type OpenRequest = { id: string; type: 'open'; source: string; key: string; displayHeadroom: number; dynamicRange: 'hdr' | 'sdr' };
type RegionRequest = { id: string; type: 'region'; source: string; key: string; displayHeadroom: number; dynamicRange: 'hdr' | 'sdr'; x: number; y: number; width: number; height: number };
type HistogramRequest = { id: string; type: 'histogram'; source: string; key: string; displayHeadroom: number; dynamicRange: 'hdr' | 'sdr' };
type ReleaseRequest = { id: string; type: 'release' };
type Request = OpenRequest | RegionRequest | HistogramRequest | ReleaseRequest;

type Response = {
  id: string;
  success: boolean;
  error?: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  data?: Uint16Array;
  histogram?: ImageHistogram;
  diagnostics?: Record<string, unknown>;
};

let vipsPromise: Promise<typeof Vips> | null = null;
let sourceKey: string | null = null;
let sourceWidth = 0;
let sourceHeight = 0;
let sourcePixels: Uint16Array | null = null;
let sourceDiagnostics: Record<string, unknown> | null = null;
const floatBuffer = new ArrayBuffer(4);
const floatView = new DataView(floatBuffer);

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
  floatView.setFloat32(0, value, true);
  const bits = floatView.getUint32(0, true);
  const sign = (bits >>> 16) & 0x8000;
  let exponent = ((bits >>> 23) & 0xff) - 127 + 15;
  let mantissa = bits & 0x7fffff;
  if (exponent <= 0) {
    if (exponent < -10) return sign;
    mantissa = (mantissa | 0x800000) >>> (1 - exponent);
    return sign | ((mantissa + 0x1000) >>> 13);
  }
  if (exponent >= 31) return sign | (mantissa === 0 ? 0x7c00 : 0x7e00);
  mantissa += 0x1000;
  if (mantissa & 0x800000) {
    mantissa = 0;
    exponent++;
    if (exponent >= 31) return sign | 0x7c00;
  }
  return sign | (exponent << 10) | (mantissa >>> 13);
};

const readUhdrGainmapMetadata = (image: Vips.Image): Record<string, unknown> => {
  const readArray = (name: string): number[] | null =>
    image.getTypeof(name) !== 0 ? image.getArrayDouble(name) : null;
  const readNumber = (name: string): number | null =>
    image.getTypeof(name) !== 0 ? image.getDouble(name) : null;
  const gainmap = image.gainmap;

  const metadata = {
    hasGainmapData: image.getTypeof('gainmap-data') !== 0,
    gainmapDataBytes: image.getTypeof('gainmap-data') !== 0
      ? image.getBlob('gainmap-data').byteLength
      : 0,
    gainmapSize: gainmap ? [ gainmap.width, gainmap.height, gainmap.bands ] : null,
    maxContentBoost: readArray('gainmap-max-content-boost'),
    minContentBoost: readArray('gainmap-min-content-boost'),
    gamma: readArray('gainmap-gamma'),
    offsetSdr: readArray('gainmap-offset-sdr'),
    offsetHdr: readArray('gainmap-offset-hdr'),
    hdrCapacityMin: readNumber('gainmap-hdr-capacity-min'),
    hdrCapacityMax: readNumber('gainmap-hdr-capacity-max'),
    useBaseCg: image.getTypeof('gainmap-use-base-cg') !== 0
      ? image.getInt('gainmap-use-base-cg')
      : null,
    scaleFactor: image.getTypeof('gainmap-scale-factor') !== 0
      ? image.getInt('gainmap-scale-factor')
      : null
  };

  return metadata;
};


const openSource = async (source: string, key: string, displayHeadroom: number, dynamicRange: 'hdr' | 'sdr'): Promise<{ width: number; height: number; diagnostics: Record<string, unknown> }> => {
  if (sourceKey === key && sourcePixels) return { width: sourceWidth, height: sourceHeight, diagnostics: sourceDiagnostics ?? {} };

  const vips = await getVips();
  using encoded = vips.Image.newFromFile(source, { access: 'random' });
  const diagnostics = readUhdrGainmapMetadata(encoded);
  // Keep a few SDR-base samples beside the reconstructed scRGB values. This
  // distinguishes a decoder/gainmap problem from differences in the browser's
  // HDR-to-SDR canvas readback without copying the entire source image.
  // Use the exact source coordinates emitted by the renderer's aligned-sample diagnostic.
  const diagnosticPoints = [
    [Math.floor(encoded.width * 3 / 4), Math.floor(encoded.height / 2)],
    [Math.floor(encoded.width * 5 / 8), Math.floor(encoded.height / 2)],
    [Math.floor(encoded.width * 7 / 8), Math.floor(encoded.height / 2)]
  ];
  const srgbToLinear = (value: number): number =>
    value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
  const sdrBaseSamples = diagnosticPoints.map(([x, y]) => {
    using pixel = encoded.extractArea(x, y, 1, 1);
    const values = pixel.writeToMemory();
    const scale = values instanceof Uint8Array || values instanceof Uint8ClampedArray ? 255 : 1;
    const encodedRgb = [0, 1, 2].map(channel => Number(values[channel] ?? 0) / scale);
    return {
      x, y,
      encodedRgb: encodedRgb.map(value => Number(value.toFixed(4))),
      linearRgb: encodedRgb.map(value => Number(srgbToLinear(value).toFixed(4)))
    };
  });
  // Use libvips' native Ultra HDR reconstruction. The previous custom
  // per-pixel gainmap loop was both much slower and produced a weaker HDR
  // result than the decoder that originally powered the loupe.
  using linear = dynamicRange === 'hdr'
    ? encoded.UHDR2scRGB()
    : encoded.colourspace('scrgb');
  if (linear.bands < 1) throw new Error('The image source does not contain pixel channels.');

  // Record the decoder output and corresponding encoded gainmap pixels at the
  // same source coordinates. This shows whether the local gainmap explains
  // the difference between the SDR base and reconstructed scRGB values.
  const gainmap = encoded.gainmap;
  const decodedSamples = diagnosticPoints.map(([x, y]) => {
    using decodedPixel = linear.extractArea(x, y, 1, 1);
    const decodedValues = decodedPixel.writeToMemory();
    let gainmapSample: number[] | null = null;
    if (gainmap) {
      const gainX = Math.min(gainmap.width - 1, Math.floor(x * gainmap.width / encoded.width));
      const gainY = Math.min(gainmap.height - 1, Math.floor(y * gainmap.height / encoded.height));
      using gainPixel = gainmap.extractArea(gainX, gainY, 1, 1);
      const gainValues = gainPixel.writeToMemory();
      const gainScale = gainValues instanceof Uint16Array ? 65535
        : gainValues instanceof Uint8Array || gainValues instanceof Uint8ClampedArray ? 255 : 1;
      gainmapSample = Array.from(gainValues).map(value => Number((Number(value) / gainScale).toFixed(4)));
    }
    return {
      x, y,
      decodedLinearRgb: [0, 1, 2].map(channel => Number(Number(decodedValues[channel] ?? 0).toFixed(4))),
      gainmapPixel: gainmapSample
    };
  });
  const decodedDiagnostics = {
    ...diagnostics,
    displayHeadroom,
    decoder: dynamicRange === 'hdr' ? 'libvips-UHDR2scRGB' : 'libvips-colourspace-scrgb',
    dynamicRange,
    sdrBaseSamples,
    decodedSamples
  };

  const width = linear.width;
  const height = linear.height;
  {
    using rgb = linear.bands >= 3
      ? linear.extractBand(0, { n: 3 })
      : vips.Image.bandjoin([linear.extractBand(0), linear.extractBand(0), linear.extractBand(0)]);
    const pixels = rgb.writeToMemory();
    if (!(pixels instanceof Float32Array) && !(pixels instanceof Float64Array)) {
      throw new Error(`The HDR decoder returned ${pixels.constructor.name}, not linear floating-point pixels.`);
    }
    const half = new Uint16Array(width * height * 3);
    for (let index = 0; index < half.length; index++) half[index] = floatToHalf(Number(pixels[index]));
    const decodedPixels = half;
    sourcePixels = decodedPixels;
  }
  sourceKey = key;
  sourceWidth = width;
  sourceHeight = height;
  sourceDiagnostics = decodedDiagnostics;
  return { width, height, diagnostics: sourceDiagnostics };
};

const halfToFloat = (half: number): number => {
  const sign = (half & 0x8000) ? -1 : 1;
  const exponent = (half >>> 10) & 0x1f;
  const fraction = half & 0x3ff;
  if (exponent === 0) return sign * Math.pow(2, -14) * (fraction / 1024);
  if (exponent === 31) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * Math.pow(2, exponent - 15) * (1 + fraction / 1024);
};

const calculateHistogram = (): ImageHistogram => {
  if (!sourcePixels) throw new Error('No image source is open.');
  const minimumLogNits = 0.1;
  const linear = { white: new Array<number>(128).fill(0), red: new Array<number>(128).fill(0), green: new Array<number>(128).fill(0), blue: new Array<number>(128).fill(0) };
  const logarithmic = { white: new Array<number>(128).fill(0), red: new Array<number>(128).fill(0), green: new Array<number>(128).fill(0), blue: new Array<number>(128).fill(0) };
  const step = Math.max(1, Math.ceil(Math.max(sourceWidth, sourceHeight) / 512));
  const readNits = (offset: number) => {
    const value = halfToFloat(sourcePixels![offset]);
    return Number.isFinite(value) ? Math.max(0, value * 80) : 0;
  };
  let actualMaximumNits = 0;
  for (let y = 0; y < sourceHeight; y += step) {
    for (let x = 0; x < sourceWidth; x += step) {
      const offset = (y * sourceWidth + x) * 3;
      const red = readNits(offset);
      const green = readNits(offset + 1);
      const blue = readNits(offset + 2);
      actualMaximumNits = Math.max(actualMaximumNits, 0.2126 * red + 0.7152 * green + 0.0722 * blue, red, green, blue);
    }
  }
  const maximumNits = Math.max(minimumLogNits * 1.01, actualMaximumNits * 1.02);
  const linearBin = (nits: number) => Math.min(127, Math.max(0, Math.floor(nits / maximumNits * 128)));
  const logarithmicBin = (nits: number) => Math.min(127, Math.max(0, Math.floor(
    Math.log(Math.max(minimumLogNits, nits) / minimumLogNits) /
    Math.log(maximumNits / minimumLogNits) * 128
  )));
  for (let y = 0; y < sourceHeight; y += step) {
    for (let x = 0; x < sourceWidth; x += step) {
      const offset = (y * sourceWidth + x) * 3;
      const red = readNits(offset);
      const green = readNits(offset + 1);
      const blue = readNits(offset + 2);
      const sample = { white: Math.max(0, 0.2126 * red + 0.7152 * green + 0.0722 * blue), red, green, blue };
      for (const channel of [ 'white', 'red', 'green', 'blue' ] as const) {
        linear[channel][linearBin(sample[channel])]++;
        logarithmic[channel][logarithmicBin(sample[channel])]++;
      }
    }
  }
  return { linear, logarithmic, maximumNits, minimumLogNits, hasGainmap: true };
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

let requestQueue: Promise<void> = Promise.resolve();

const handleRequest = async (request: Request): Promise<void> => {
  try {
    if (request.type === 'open') {
      const dimensions = await openSource(request.source, request.key, request.displayHeadroom, request.dynamicRange);
      parentPort?.postMessage({ id: request.id, success: true, ...dimensions } satisfies Response);
      return;
    }
    if (request.type === 'histogram') {
      await openSource(request.source, request.key, request.displayHeadroom, request.dynamicRange);
      parentPort?.postMessage({ id: request.id, success: true, histogram: calculateHistogram() } satisfies Response);
      return;
    }
    if (request.type === 'region') {
      await openSource(request.source, request.key, request.displayHeadroom, request.dynamicRange);
      const response = readRegion(request.x, request.y, request.width, request.height);
      parentPort?.postMessage({ ...response, id: request.id }, response.data ? [ response.data.buffer as ArrayBuffer ] : []);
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
};

parentPort?.on('message', (request: Request) => {
  requestQueue = requestQueue.then(() => handleRequest(request));
});
