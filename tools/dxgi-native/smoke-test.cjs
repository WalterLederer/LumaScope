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
}

main().catch(error => {
  console.error('[DXGI Node-API] Smoke test failed:', error);
  process.exitCode = 1;
});
