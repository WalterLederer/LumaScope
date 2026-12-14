const { app } = require('electron');
const path = require('node:path');

const addonPath = path.join(__dirname, 'stage', 'lumascope_dxgi.node');

try {
  const addon = require(addonPath);
  const apiVersion = addon.getApiVersion();
  if (!Number.isInteger(apiVersion) || apiVersion < 8) {
    throw new Error(`Unexpected Node-API version: ${apiVersion}`);
  }
  console.log(`[DXGI Node-API] Loaded ${addonPath}; runtime API version=${apiVersion}`);
  app.quit();
} catch (error) {
  console.error('[DXGI Node-API] Load test failed:', error);
  app.exit(1);
}
