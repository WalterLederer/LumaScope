import koffi from 'koffi';

type HdrDisplayInfo = {
  deviceName: string;
  desktopCoordinates: { left: number; top: number; right: number; bottom: number };
  colorSpace: number;
  hdrEnabled: boolean;
  minLuminance: number;
  maxLuminance: number;
  maxFullFrameLuminance: number;
  sdrWhiteLevelNits: number | null;
  relativeHeadroom: number | null;
};

const normalizeDeviceName = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]/g, '');
const isDxgiNotFound = (result: number): boolean => (result >>> 0) === 0x887a0002;
const pointerSize = koffi.sizeof('void *');

const Rect = koffi.struct('LumaScopeDxgiRect', {
  left: 'int32_t', top: 'int32_t', right: 'int32_t', bottom: 'int32_t'
});
const DxgiOutputDesc1 = koffi.struct('LumaScopeDxgiOutputDesc1', {
  deviceName: koffi.array('char16_t', 32, 'String'),
  desktopCoordinates: Rect,
  attachedToDesktop: 'int32_t',
  rotation: 'uint32_t',
  monitor: 'uintptr_t',
  bitsPerColor: 'uint32_t',
  colorSpace: 'uint32_t',
  redPrimary: koffi.array('float', 2),
  greenPrimary: koffi.array('float', 2),
  bluePrimary: koffi.array('float', 2),
  whitePoint: koffi.array('float', 2),
  minLuminance: 'float',
  maxLuminance: 'float',
  maxFullFrameLuminance: 'float'
});

koffi.struct('LumaScopeGuid', {
  data1: 'uint32_t',
  data2: 'uint16_t',
  data3: 'uint16_t',
  data4: koffi.array('uint8_t', 8)
});

const Luid = koffi.struct('LumaScopeDisplayLuid', { lowPart: 'uint32_t', highPart: 'int32_t' });
const Source = koffi.struct('LumaScopeDisplayPathSource', {
  adapterId: Luid, id: 'uint32_t', modeInfoIdx: 'uint32_t', statusFlags: 'uint32_t'
});
const Target = koffi.struct('LumaScopeDisplayPathTarget', {
  adapterId: Luid, id: 'uint32_t', modeInfoIdx: 'uint32_t', outputTechnology: 'uint32_t',
  rotation: 'uint32_t', scaling: 'uint32_t', refreshNumerator: 'uint32_t',
  refreshDenominator: 'uint32_t', scanLineOrdering: 'uint32_t', targetAvailable: 'int32_t',
  statusFlags: 'uint32_t'
});
const Path = koffi.struct('LumaScopeDisplayPathInfo', { sourceInfo: Source, targetInfo: Target, flags: 'uint32_t' });
const dxgiFactory1Iid = {
  data1: 0x770aae78, data2: 0xf26f, data3: 0x4dba,
  data4: [ 0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87 ]
};
const dxgiOutput6Iid = {
  data1: 0x068346e8, data2: 0xaaec, data3: 0x4b84,
  data4: [ 0xad, 0xd7, 0x13, 0x7f, 0x51, 0x3f, 0x77, 0xa1 ]
};

const queryInterfaceType = koffi.proto('int32_t __stdcall QueryInterface(void *self, const LumaScopeGuid *iid, void **result)');
const releaseType = koffi.proto('uint32_t __stdcall Release(void *self)');
const enumAdaptersType = koffi.proto('int32_t __stdcall EnumAdapters1(void *self, uint32_t index, void **adapter)');
const enumOutputsType = koffi.proto('int32_t __stdcall EnumOutputs(void *self, uint32_t index, void **output)');
const getDesc1Type = koffi.proto('int32_t __stdcall GetDesc1(void *self, void *description)');

const comMethod = (instance: bigint, index: number, signature: ReturnType<typeof koffi.proto>): ((...args: unknown[]) => unknown) => {
  const vtable = koffi.decode(instance, 'void *') as bigint;
  const address = koffi.decode(vtable, index * pointerSize, 'void *') as bigint;
  return (...args: any[]) => koffi.call(address, signature, instance, ...args);
};

const readPointer = (buffer: Buffer): bigint => koffi.decode(buffer, 'void *') as bigint;
const releaseCom = (instance: bigint | null): void => {
  if (instance) comMethod(instance, 2, releaseType)();
};

const queryDxgiOutputs = (): Array<Omit<HdrDisplayInfo, 'sdrWhiteLevelNits' | 'relativeHeadroom'>> => {
  const dxgi = koffi.load('dxgi.dll');
  const createFactory = dxgi.func('int32_t __stdcall CreateDXGIFactory1(const LumaScopeGuid *iid, void **factory)');
  const factoryBuffer = Buffer.alloc(pointerSize);
  const createResult = createFactory(dxgiFactory1Iid, factoryBuffer);
  if (createResult !== 0) throw new Error('CreateDXGIFactory1 failed: 0x' + (createResult >>> 0).toString(16));
  const factory = readPointer(factoryBuffer);
  if (!factory) throw new Error('CreateDXGIFactory1 returned a null factory.');

  const results: Array<Omit<HdrDisplayInfo, 'sdrWhiteLevelNits' | 'relativeHeadroom'>> = [];
  try {
    const enumerateAdapters = comMethod(factory, 12, enumAdaptersType);
    for (let adapterIndex = 0; adapterIndex < 16; adapterIndex++) {
      const adapterBuffer = Buffer.alloc(pointerSize);
      const adapterResult = enumerateAdapters(adapterIndex, adapterBuffer) as number;
      if (isDxgiNotFound(adapterResult)) break;
      if (adapterResult !== 0) continue;
      const adapter = readPointer(adapterBuffer);
      if (!adapter) continue;
      try {
        const enumerateOutputs = comMethod(adapter, 7, enumOutputsType);
        for (let outputIndex = 0; outputIndex < 16; outputIndex++) {
          const outputBuffer = Buffer.alloc(pointerSize);
          const outputResult = enumerateOutputs(outputIndex, outputBuffer) as number;
          if (isDxgiNotFound(outputResult)) break;
          if (outputResult !== 0) continue;
          const output = readPointer(outputBuffer);
          if (!output) continue;
          let output6: bigint | null = null;
          try {
            const output6Buffer = Buffer.alloc(pointerSize);
            const queryInterface = comMethod(output, 0, queryInterfaceType);
            const queryResult = queryInterface(dxgiOutput6Iid, output6Buffer) as number;
            if (queryResult !== 0) continue;
            output6 = readPointer(output6Buffer);
            if (!output6) continue;
            const descriptionBuffer = Buffer.alloc(koffi.sizeof(DxgiOutputDesc1));
            const getDesc1 = comMethod(output6, 27, getDesc1Type);
            if (getDesc1(descriptionBuffer) !== 0) continue;
            const description = koffi.decode(descriptionBuffer, DxgiOutputDesc1) as {
              deviceName: string;
              desktopCoordinates: { left: number; top: number; right: number; bottom: number };
              attachedToDesktop: number;
              colorSpace: number;
              minLuminance: number;
              maxLuminance: number;
              maxFullFrameLuminance: number;
            };
            if (!description.attachedToDesktop || !description.deviceName) continue;
            results.push({
              deviceName: String(description.deviceName),
              desktopCoordinates: {
                left: Number(description.desktopCoordinates.left),
                top: Number(description.desktopCoordinates.top),
                right: Number(description.desktopCoordinates.right),
                bottom: Number(description.desktopCoordinates.bottom)
              },
              colorSpace: Number(description.colorSpace),
              hdrEnabled: Number(description.colorSpace) === 12,
              minLuminance: Number(description.minLuminance),
              maxLuminance: Number(description.maxLuminance),
              maxFullFrameLuminance: Number(description.maxFullFrameLuminance)
            });
          } finally {
            releaseCom(output6);
            releaseCom(output);
          }
        }
      } finally {
        releaseCom(adapter);
      }
    }
  } finally {
    releaseCom(factory);
  }
  return results;
};

const querySdrWhiteLevels = (): Map<string, number> => {
  const user32 = koffi.load('user32.dll');
  const getBufferSizes = user32.func('int32_t __stdcall GetDisplayConfigBufferSizes(uint32_t flags, _Out_ uint32_t *pathCount, _Out_ uint32_t *modeCount)');
  const queryDisplayConfig = user32.func('int32_t __stdcall QueryDisplayConfig(uint32_t flags, _Inout_ uint32_t *pathCount, void *paths, _Inout_ uint32_t *modeCount, void *modes, void *currentTopologyId)');
  const getDeviceInfo = user32.func('int32_t __stdcall DisplayConfigGetDeviceInfo(void *requestPacket)');

  const pathCount = [ 0 ];
  const modeCount = [ 0 ];
  const sizeResult = getBufferSizes(2, pathCount, modeCount);
  if (sizeResult !== 0) throw new Error('GetDisplayConfigBufferSizes failed: ' + sizeResult);

  const pathCapacity = Number(pathCount[0]);
  const modeCapacity = Number(modeCount[0]);
  const pathBuffer = Buffer.alloc(Math.max(1, pathCapacity) * koffi.sizeof(Path));
  const modeBuffer = Buffer.alloc(Math.max(1, modeCapacity) * 64);
  const returnedPaths = [ pathCapacity ];
  const returnedModes = [ modeCapacity ];
  const queryResult = queryDisplayConfig(2, returnedPaths, pathBuffer, returnedModes, modeBuffer, null);
  if (queryResult !== 0) throw new Error('QueryDisplayConfig failed: ' + queryResult);

  const levels = new Map<string, number>();
  const paths = koffi.decode(pathBuffer, Path, Number(returnedPaths[0])) as Array<{
    sourceInfo: { adapterId: { lowPart: number; highPart: number }; id: number };
    targetInfo: { adapterId: { lowPart: number; highPart: number }; id: number };
  }>;
  for (const path of paths) {
    const source = path.sourceInfo;
    const target = path.targetInfo;
    const sourceNamePacket = Buffer.alloc(84);
    sourceNamePacket.writeUInt32LE(1, 0); // DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME
    sourceNamePacket.writeUInt32LE(84, 4);
    sourceNamePacket.writeUInt32LE(Number(source.adapterId.lowPart), 8);
    sourceNamePacket.writeInt32LE(Number(source.adapterId.highPart), 12);
    sourceNamePacket.writeUInt32LE(Number(source.id), 16);
    if (getDeviceInfo(sourceNamePacket) !== 0) continue;
    const deviceName = sourceNamePacket.toString('utf16le', 20, 84).split('\u0000', 1)[0].trim();
    if (!deviceName) continue;

    const whiteLevelPacket = Buffer.alloc(24);
    whiteLevelPacket.writeUInt32LE(11, 0); // DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL
    whiteLevelPacket.writeUInt32LE(24, 4);
    whiteLevelPacket.writeUInt32LE(Number(target.adapterId.lowPart), 8);
    whiteLevelPacket.writeInt32LE(Number(target.adapterId.highPart), 12);
    whiteLevelPacket.writeUInt32LE(Number(target.id), 16);
    if (getDeviceInfo(whiteLevelPacket) !== 0) continue;
    const sdrWhiteLevelNits = whiteLevelPacket.readUInt32LE(20) * 80 / 1000;
    if (sdrWhiteLevelNits > 0) levels.set(normalizeDeviceName(deviceName), sdrWhiteLevelNits);
  }
  return levels;
};

export const queryWindowsHdrDisplayHeadroom = (): {
  displays: HdrDisplayInfo[];
  error?: string;
} => {
  if (process.platform !== 'win32') return { displays: [] };
  try {
    const outputs = queryDxgiOutputs();
    const sdrWhiteLevels = querySdrWhiteLevels();
    const displays = outputs.map(output => {
      const sdrWhiteLevelNits = sdrWhiteLevels.get(normalizeDeviceName(output.deviceName)) ?? null;
      const relativeHeadroom = output.hdrEnabled && sdrWhiteLevelNits
        ? Math.max(1.0625, output.maxLuminance / sdrWhiteLevelNits)
        : null;
      return { ...output, sdrWhiteLevelNits, relativeHeadroom };
    });
    return { displays };
  } catch (error) {
    return { displays: [], error: error instanceof Error ? error.message : String(error) };
  }
};
