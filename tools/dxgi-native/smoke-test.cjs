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
}

main().catch(error => {
  console.error('[DXGI Node-API] Smoke test failed:', error);
  process.exitCode = 1;
});
