const path = require('node:path');

const addonPath = path.join(__dirname, 'stage', 'lumascope_dxgi.node');

async function main() {
  const addon = require(addonPath);
  const apiVersion = addon.getApiVersion();
  if (!Number.isInteger(apiVersion) || apiVersion < 8) {
    throw new Error(`Unexpected Node-API version: ${apiVersion}`);
  }

  console.log(`[DXGI Node-API] Loaded ${addonPath}; runtime API version=${apiVersion}`);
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
  if (outputs.length) {
    const output = outputs[0];
    const capture = await addon.captureRegion(output.deviceName, 0, 0, 64, 64);
    if (capture.width !== 64 || capture.height !== 64 || capture.pixels.length !== 64 * 64 * 8) {
      throw new Error('Native DXGI capture returned an invalid pixel buffer.');
    }
    const nonZeroBytes = capture.pixels.reduce((count, value) => count + (value !== 0 ? 1 : 0), 0);
    console.log(`[DXGI Node-API] Captured ${capture.width}x${capture.height} FP16 pixels; non-zero 16-bit values=${nonZeroBytes}/${capture.pixels.length / 2}`);
  }
}

main().catch(error => {
  console.error('[DXGI Node-API] Smoke test failed:', error);
  process.exitCode = 1;
});
