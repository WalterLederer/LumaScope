const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

const addonPath = path.join(__dirname, 'stage', 'lumascope_dxgi.node');

async function main() {
  const addon = require(addonPath);
  const apiVersion = addon.getApiVersion();
  if (!Number.isInteger(apiVersion) || apiVersion < 8) {
    throw new Error(`Unexpected Node-API version: ${apiVersion}`);
  }

  console.log(`[DXGI Node-API] Loaded ${addonPath}; runtime API version=${apiVersion}`);
  if (typeof addon.encodeJxr !== 'function') {
    throw new Error('Native WIC JPEG XR encoding API is missing.');
  }
  const jxrDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'lumascope-jxr-smoke-'));
  const jxrPath = path.join(jxrDirectory, 'smoke.jxr');
  try {
    const pixels = Buffer.alloc(4 * 4 * 8);
    for (let pixel = 0; pixel < 16; pixel++) {
      pixels.writeUInt16LE(0x3c00, pixel * 8);
      pixels.writeUInt16LE(0x3800, pixel * 8 + 2);
      pixels.writeUInt16LE(0x3400, pixel * 8 + 4);
      pixels.writeUInt16LE(0x0000, pixel * 8 + 6);
    }
    await addon.encodeJxr(pixels, 4, 4, 100, jxrPath);
    const encoded = await fs.readFile(jxrPath);
    if (encoded.byteLength < 16) throw new Error('Native WIC JPEG XR output is unexpectedly small.');
    console.log(`[DXGI Node-API] WIC JPEG XR: 4x4 FP16 RGBA encoded; bytes=${encoded.byteLength}`);
  } finally {
    await fs.rm(jxrDirectory, { recursive: true, force: true });
  }

  if (typeof addon.enumerateOutputs !== 'function') {
    throw new Error('DXGI output enumeration API is missing.');
  }

  const outputs = await addon.enumerateOutputs();
  console.log(`[DXGI Node-API] Attached outputs: ${outputs.length}`);
  for (const output of outputs) {
    console.log(`  ${output.deviceName}: ${output.left},${output.top}–${output.right},${output.bottom}; ${output.bitsPerColor}-bit; colorSpace=${output.colorSpace}`);
  }
  if (typeof addon.captureRegion !== 'function') {
    throw new Error('Native DXGI region capture API is missing.');
  }
  for (const output of outputs) {
    const width = Math.min(64, output.right - output.left);
    const height = Math.min(64, output.bottom - output.top);
    const positions = [
      { name: 'top-left', x: 0, y: 0 },
      { name: 'center', x: Math.max(0, Math.floor((output.right - output.left - width) / 2)), y: Math.max(0, Math.floor((output.bottom - output.top - height) / 2)) }
    ];
    for (const position of positions) {
      const capture = await addon.captureRegion(output.deviceName, position.x, position.y, width, height);
      const nonZeroBytes = capture.pixels.reduce((count, value) => count + (value !== 0 ? 1 : 0), 0);
      console.log(`[DXGI Node-API] ${output.deviceName} ${position.name}: ${capture.width}x${capture.height}; format=${capture.sourceFormat}; rowPitch=${capture.rowPitch}; present=${capture.lastPresentTime}; mouse=${capture.lastMouseUpdateTime}; non-zero bytes=${nonZeroBytes}/${capture.pixels.length}`);
    }
  }
  if (typeof addon.startLoupe !== 'function' || typeof addon.stopLoupe !== 'function' || typeof addon.captureLoupeRegion !== 'function') {
    throw new Error('Native DXGI loupe session API is missing.');
  }
  if (outputs.length) {
    const output = outputs[0];
    const width = Math.min(64, output.right - output.left);
    const height = Math.min(64, output.bottom - output.top);
    let frame;
    try {
      frame = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Native DXGI loupe did not deliver a frame within 6 seconds.')), 6000);
        try {
          addon.startLoupe(output.deviceName, event => {
            if (event.type === 'error') {
              clearTimeout(timeout);
              reject(new Error(event.message || 'Native DXGI loupe failed.'));
            } else if (event.type === 'frame') {
              clearTimeout(timeout);
              resolve(event);
            }
          });
        } catch (error) {
          clearTimeout(timeout);
          reject(error);
        }
      });
      const selectedCrop = await addon.captureLoupeRegion(0, 0, width, height);
      if (selectedCrop.width !== width || selectedCrop.height !== height || selectedCrop.pixels.byteLength !== width * height * 8) {
        throw new Error('Persistent DXGI loupe crop returned an invalid frame.');
      }
      console.log(`[DXGI Node-API] Persistent session crop: ${selectedCrop.width}x${selectedCrop.height}; bytes=${selectedCrop.pixels.byteLength}`);
      if (typeof addon.captureLoupeRegionSdr !== 'function') {
        throw new Error('Native GPU SDR crop API is missing.');
      }
      const sdrCrop = await addon.captureLoupeRegionSdr(0, 0, width, height);
      if (sdrCrop.width !== width || sdrCrop.height !== height
        || sdrCrop.format !== 'bgra8' || sdrCrop.pixels.byteLength !== width * height * 4) {
        throw new Error('Persistent GPU SDR crop returned an invalid RGBA8 frame.');
      }
      const nonZeroSdrBytes = sdrCrop.pixels.reduce((count, value) => count + (value !== 0 ? 1 : 0), 0);
      console.log(`[DXGI Node-API] Persistent GPU SDR crop: ${sdrCrop.width}x${sdrCrop.height}; bytes=${sdrCrop.pixels.byteLength}; non-zero bytes=${nonZeroSdrBytes}/${sdrCrop.pixels.length}`);
    } finally {
      addon.stopLoupe();
    }
    const nonZeroBytes = frame.pixels.reduce((count, value) => count + (value !== 0 ? 1 : 0), 0);
    console.log(`[DXGI Node-API] Persistent loupe: ${frame.width}x${frame.height}; sequence=${frame.sequence}; cursor=${frame.cursorX},${frame.cursorY}; crop=${frame.cropLeft},${frame.cropTop}; non-zero bytes=${nonZeroBytes}/${frame.pixels.length}`);

    // Compare the asynchronous loupe staging readback with the existing synchronous
    // DXGI capture path at exactly the same monitor-relative crop coordinates.
    const sync = await addon.captureRegion(output.deviceName, frame.cropLeft, frame.cropTop, frame.width, frame.height);
    const syncNonZeroBytes = sync.pixels.reduce((count, value) => count + (value !== 0 ? 1 : 0), 0);
    console.log(`[DXGI Node-API] Same-area synchronous comparison: ${sync.width}x${sync.height}; format=${sync.sourceFormat}; rowPitch=${sync.rowPitch}; non-zero bytes=${syncNonZeroBytes}/${sync.pixels.length}`);
  }

}

main().catch(error => {
  console.error('[DXGI Node-API] Smoke test failed:', error);
  process.exitCode = 1;
});
