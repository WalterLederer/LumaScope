import { parentPort } from 'node:worker_threads';
import Vips from 'wasm-vips';
import type { ImageHistogram } from 'internal-api';

type OpenRequest = { id: string; type: 'open'; source: string; key: string; displayHeadroom: number };
type RegionRequest = { id: string; type: 'region'; source: string; key: string; displayHeadroom: number; x: number; y: number; width: number; height: number };
type HistogramRequest = { id: string; type: 'histogram'; source: string; key: string; displayHeadroom: number };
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


const invert3x3 = (m: number[]): number[] => {
  const [ a, b, c, d, e, f, g, h, i ] = m;
  const A = e * i - f * h;
  const B = c * h - b * i;
  const C = b * f - c * e;
  const determinant = a * A + d * B + g * C;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12) {
    throw new Error('The Ultra HDR base image has an invalid RGB colour matrix.');
  }
  const scale = 1 / determinant;
  return [
    A * scale, B * scale, C * scale,
    (f * g - d * i) * scale, (a * i - c * g) * scale, (c * d - a * f) * scale,
    (d * h - e * g) * scale, (b * g - a * h) * scale, (a * e - b * d) * scale
  ];
};

const readRgbToXyzMatrix = (image: Vips.Image): number[] => {
  const fallback = [
    0.4360747, 0.3850649, 0.1430804,
    0.2225045, 0.7168786, 0.0606169,
    0.0139322, 0.0971045, 0.7141733
  ];
  if (image.getTypeof('icc-profile-data') === 0) return fallback;
  try {
    const profile = image.getBlob('icc-profile-data');
    if (profile.byteLength < 132) return fallback;
    const view = new DataView(profile.buffer, profile.byteOffset, profile.byteLength);
    const tagCount = view.getUint32(128, false);
    const tags = new Map<string, number>();
    for (let index = 0; index < tagCount; index++) {
      const entry = 132 + index * 12;
      if (entry + 12 > profile.byteLength) break;
      const signature = String.fromCharCode(profile[entry], profile[entry + 1], profile[entry + 2], profile[entry + 3]);
      tags.set(signature, view.getUint32(entry + 4, false));
    }
    const readColorant = (tag: string): number[] | null => {
      const offset = tags.get(tag);
      if (offset === undefined || offset + 20 > profile.byteLength) return null;
      if (String.fromCharCode(profile[offset], profile[offset + 1], profile[offset + 2], profile[offset + 3]) !== 'XYZ ') return null;
      return [ 8, 12, 16 ].map(position => view.getInt32(offset + position, false) / 65536);
    };
    const red = readColorant('rXYZ');
    const green = readColorant('gXYZ');
    const blue = readColorant('bXYZ');
    if (!red || !green || !blue) return fallback;
    return [
      red[0], green[0], blue[0],
      red[1], green[1], blue[1],
      red[2], green[2], blue[2]
    ];
  } catch {
    // Match libvips UHDR2scRGB: profiles without usable matrix primaries
    // use the built-in sRGB primaries for gainmap application.
    return fallback;
  }
};

const decodeWeightedUhdr = (
  vips: typeof Vips,
  encoded: Vips.Image,
  displayHeadroom: number
): { image: Vips.Image; gainmapWeight: number } | null => {
  const gainmap = encoded.gainmap;
  if (!gainmap || encoded.getTypeof('gainmap-hdr-capacity-min') === 0 ||
      encoded.getTypeof('gainmap-hdr-capacity-max') === 0) return null;
  const capacityMin = encoded.getDouble('gainmap-hdr-capacity-min');
  const capacityMax = encoded.getDouble('gainmap-hdr-capacity-max');
  const denominator = capacityMax - capacityMin;
  const gainmapWeight = denominator > 0
    ? Math.max(0, Math.min(1, (Math.log2(Math.max(1, displayHeadroom)) - capacityMin) / denominator))
    : 1;
  const readArray = (name: string, fallback: number[]): number[] =>
    encoded.getTypeof(name) !== 0 ? encoded.getArrayDouble(name) : fallback;
  const gamma = readArray('gainmap-gamma', [ 1, 1, 1 ]);
  const minBoost = readArray('gainmap-min-content-boost', [ 1, 1, 1 ]);
  const maxBoost = readArray('gainmap-max-content-boost', [ 1, 1, 1 ]);
  const offsetSdr = readArray('gainmap-offset-sdr', [ 0, 0, 0 ]);
  const offsetHdr = readArray('gainmap-offset-hdr', [ 0, 0, 0 ]);
  if (minBoost.some(value => value <= 0) || maxBoost.some(value => value <= 0)) {
    throw new Error('The Ultra HDR gainmap contains invalid content boost metadata.');
  }

  using xyz = encoded.iccImport({ pcs: vips.PCS.xyz, embedded: true, input_profile: 'srgb' });
  using resizedGainmap = gainmap.resize(encoded.width / gainmap.width, {
    kernel: vips.Kernel.linear,
    vscale: encoded.height / gainmap.height
  });
  const basePixels = xyz.writeToMemory();
  const gainPixels = resizedGainmap.writeToMemory();
  if (!(basePixels instanceof Float32Array) && !(basePixels instanceof Float64Array)) {
    throw new Error('The Ultra HDR ICC decoder did not return floating-point XYZ pixels.');
  }
  if (!(gainPixels instanceof Uint8Array) && !(gainPixels instanceof Uint16Array)) {
    throw new Error('The Ultra HDR gainmap decoder did not return unsigned integer pixels.');
  }
  const useBaseCg = encoded.getTypeof('gainmap-use-base-cg') === 0 || encoded.getInt('gainmap-use-base-cg') !== 0;
  const baseMatrix = readRgbToXyzMatrix(!useBaseCg && gainmap.getTypeof('icc-profile-data') !== 0 ? gainmap : encoded);
  const toBaseRgb = invert3x3(baseMatrix);
  const xyzToSrgb = [
    0.03240626, -0.01537208, -0.004986286,
    -0.009689307, 0.01875756, 0.000415175,
    0.000557101, -0.002040211, 0.01056996
  ];
  const fromBaseRgb = [
    xyzToSrgb[0] * baseMatrix[0] + xyzToSrgb[1] * baseMatrix[3] + xyzToSrgb[2] * baseMatrix[6],
    xyzToSrgb[0] * baseMatrix[1] + xyzToSrgb[1] * baseMatrix[4] + xyzToSrgb[2] * baseMatrix[7],
    xyzToSrgb[0] * baseMatrix[2] + xyzToSrgb[1] * baseMatrix[5] + xyzToSrgb[2] * baseMatrix[8],
    xyzToSrgb[3] * baseMatrix[0] + xyzToSrgb[4] * baseMatrix[3] + xyzToSrgb[5] * baseMatrix[6],
    xyzToSrgb[3] * baseMatrix[1] + xyzToSrgb[4] * baseMatrix[4] + xyzToSrgb[5] * baseMatrix[7],
    xyzToSrgb[3] * baseMatrix[2] + xyzToSrgb[4] * baseMatrix[5] + xyzToSrgb[5] * baseMatrix[8],
    xyzToSrgb[6] * baseMatrix[0] + xyzToSrgb[7] * baseMatrix[3] + xyzToSrgb[8] * baseMatrix[6],
    xyzToSrgb[6] * baseMatrix[1] + xyzToSrgb[7] * baseMatrix[4] + xyzToSrgb[8] * baseMatrix[7],
    xyzToSrgb[6] * baseMatrix[2] + xyzToSrgb[7] * baseMatrix[5] + xyzToSrgb[8] * baseMatrix[8]
  ];
  const channels = gainmap.bands;
  if (channels !== 1 && channels !== 3) throw new Error(`Unsupported Ultra HDR gainmap channel count: ${channels}.`);
  const pixels = new Float32Array(encoded.width * encoded.height * 3);
  const gainScale = gainPixels instanceof Uint16Array ? 65535 : 255;
  for (let pixel = 0; pixel < encoded.width * encoded.height; pixel++) {
    const offset = pixel * 3;
    const x = Number(basePixels[offset]);
    const y = Number(basePixels[offset + 1]);
    const z = Number(basePixels[offset + 2]);
    const baseR = toBaseRgb[0] * x + toBaseRgb[1] * y + toBaseRgb[2] * z;
    const baseG = toBaseRgb[3] * x + toBaseRgb[4] * y + toBaseRgb[5] * z;
    const baseB = toBaseRgb[6] * x + toBaseRgb[7] * y + toBaseRgb[8] * z;
    const gains = [ 0, 1, 2 ].map(channel => {
      const metadataChannel = channels === 1 ? 1 : channel;
      const encodedGain = Number(gainPixels[pixel * channels + (channels === 1 ? 0 : channel)]) / gainScale;
      const recovery = Math.pow(Math.max(0, Math.min(1, encodedGain)), 1 / gamma[metadataChannel]);
      const logBoost = Math.log2(minBoost[metadataChannel]) * (1 - recovery) +
        Math.log2(maxBoost[metadataChannel]) * recovery;
      return Math.pow(2, logBoost * gainmapWeight);
    });
    const offsetChannel = channels === 1 ? 1 : 0;
    const adjustedR = (baseR + offsetSdr[channels === 1 ? offsetChannel : 0]) * gains[0] - offsetHdr[channels === 1 ? offsetChannel : 0];
    const adjustedG = (baseG + offsetSdr[channels === 1 ? offsetChannel : 1]) * gains[1] - offsetHdr[channels === 1 ? offsetChannel : 1];
    const adjustedB = (baseB + offsetSdr[channels === 1 ? offsetChannel : 2]) * gains[2] - offsetHdr[channels === 1 ? offsetChannel : 2];
    const outX = baseMatrix[0] * adjustedR + baseMatrix[1] * adjustedG + baseMatrix[2] * adjustedB;
    const outY = baseMatrix[3] * adjustedR + baseMatrix[4] * adjustedG + baseMatrix[5] * adjustedB;
    const outZ = baseMatrix[6] * adjustedR + baseMatrix[7] * adjustedG + baseMatrix[8] * adjustedB;
    pixels[offset] = xyzToSrgb[0] * outX + xyzToSrgb[1] * outY + xyzToSrgb[2] * outZ;
    pixels[offset + 1] = xyzToSrgb[3] * outX + xyzToSrgb[4] * outY + xyzToSrgb[5] * outZ;
    pixels[offset + 2] = xyzToSrgb[6] * outX + xyzToSrgb[7] * outY + xyzToSrgb[8] * outZ;
  }
  const output = vips.Image.newFromMemory(pixels, encoded.width, encoded.height, 3, vips.BandFormat.float);
  return { image: output, gainmapWeight };
};

const openSource = async (source: string, key: string, displayHeadroom: number): Promise<{ width: number; height: number; diagnostics: Record<string, unknown> }> => {
  if (sourceKey === key && sourcePixels) return { width: sourceWidth, height: sourceHeight, diagnostics: sourceDiagnostics ?? {} };
  sourcePixels = null;
  sourceKey = null;
  sourceWidth = 0;
  sourceHeight = 0;
  sourceDiagnostics = null;

  const vips = await getVips();
  using encoded = vips.Image.newFromFile(source, { access: 'random' });
  sourceDiagnostics = readUhdrGainmapMetadata(encoded);
  const weighted = decodeWeightedUhdr(vips, encoded, displayHeadroom);
  if (weighted) sourceDiagnostics = { ...sourceDiagnostics, gainmapWeight: weighted.gainmapWeight, displayHeadroom };
  using linear = weighted?.image ?? encoded.uhdr2scRGB();
  if (linear.bands < 3) throw new Error('The HDR source does not contain three RGB channels.');

  const width = linear.width;
  const height = linear.height;
  {
    using rgb = linear.extractBand(0, { n: 3 });
    const pixels = rgb.writeToMemory();
    if (!(pixels instanceof Float32Array) && !(pixels instanceof Float64Array)) {
      throw new Error(`The HDR decoder returned ${pixels.constructor.name}, not linear floating-point pixels.`);
    }
    const half = new Uint16Array(width * height * 3);
    for (let index = 0; index < half.length; index++) half[index] = floatToHalf(Number(pixels[index]));
    sourcePixels = half;
  }
  sourceKey = key;
  sourceWidth = width;
  sourceHeight = height;
  return { width, height, diagnostics: sourceDiagnostics ?? {} };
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
  if (!sourcePixels) throw new Error('No HDR source is open.');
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
      const dimensions = await openSource(request.source, request.key, request.displayHeadroom);
      parentPort?.postMessage({ id: request.id, success: true, ...dimensions } satisfies Response);
      return;
    }
    if (request.type === 'histogram') {
      await openSource(request.source, request.key, request.displayHeadroom);
      parentPort?.postMessage({ id: request.id, success: true, histogram: calculateHistogram() } satisfies Response);
      return;
    }
    if (request.type === 'region') {
      await openSource(request.source, request.key, request.displayHeadroom);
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
