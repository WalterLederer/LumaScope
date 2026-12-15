import { app } from 'electron';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';

declare const __non_webpack_require__: NodeRequire;

export type OsmAndNativeRenderMode = 'normal' | 'no-labels' | 'labels-only';

export interface OsmAndNativeFrame {
  pixels: Buffer;
  width: number;
  height: number;
  stride: number;
  alphaDiagnostics: string;
}

interface OsmAndAtlasAddon {
  initialize(resourcesRoot: string, styleFile: string, obfFiles: string[], width: number, height: number): boolean;
  setRenderMode(mode: OsmAndNativeRenderMode): boolean;
  render(longitude: number, latitude: number, zoom: number, detailZoom?: number): Promise<OsmAndNativeFrame>;
  shutdown(): Promise<boolean>;
}

const TILE_SIZE = 1024;

class OsmAndNativeRuntime {
  private addon: OsmAndAtlasAddon | null = null;
  private configurationKey = '';
  private activeMode: OsmAndNativeRenderMode | null = null;
  private queue: Promise<void> = Promise.resolve();

  render(
    mode: OsmAndNativeRenderMode,
    resourcesRoot: string,
    styleFile: string,
    obfFiles: string[],
    longitude: number,
    latitude: number,
    zoom: number,
    detailZoom = 0
  ): Promise<OsmAndNativeFrame> {
    const queuedAt = Date.now();
    const operation = this.queue.then(async () => {
      const queueWaitMs = Date.now() - queuedAt;
      await this.ensureInitialized(resourcesRoot, styleFile, obfFiles);
      const addon = this.addon;
      if (!addon) throw new Error('OsmAnd native renderer is not initialized.');
      if (this.activeMode !== mode) {
        if (!addon.setRenderMode(mode)) throw new Error('Could not activate OsmAnd render mode: ' + mode);
        this.activeMode = mode;
      }
      const frame = await addon.render(longitude, latitude, zoom, detailZoom);
      if (frame.width !== TILE_SIZE || frame.height !== TILE_SIZE
        || frame.stride !== TILE_SIZE * 4 || frame.pixels.length !== TILE_SIZE * TILE_SIZE * 4) {
        throw new Error('OsmAnd native renderer returned an invalid 1024x1024 RGBA8 tile.');
      }
      if (queueWaitMs >= 50) {
        console.info('[OsmAnd native renderer] queue_wait_ms=' + queueWaitMs, { mode, zoom });
      }
      return frame;
    });
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  shutdown(): Promise<void> {
    const operation = this.queue.then(async () => {
      if (this.addon) await this.addon.shutdown();
      this.addon = null;
      this.configurationKey = '';
      this.activeMode = null;
    });
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async ensureInitialized(resourcesRoot: string, styleFile: string, obfFiles: string[]): Promise<void> {
    if (!resourcesRoot || !existsSync(resourcesRoot)) {
      throw new Error('Select an available OsmAnd resources folder first.');
    }
    if (!styleFile || !existsSync(styleFile)) {
      throw new Error('OsmAnd rendering style not found: ' + styleFile);
    }
    if (!obfFiles.length) throw new Error('No enabled OsmAnd OBF maps are selected.');
    for (const file of obfFiles) {
      if (!existsSync(file)) throw new Error('OsmAnd OBF map not found: ' + file);
    }

    const key = JSON.stringify({ resourcesRoot, styleFile, obfFiles });
    if (this.addon && this.configurationKey === key) return;

    if (this.addon) {
      await this.addon.shutdown();
      this.addon = null;
      this.configurationKey = '';
      this.activeMode = null;
    }

    const addonPath = this.resolveAddonPath();
    if (!existsSync(addonPath)) {
      throw new Error('OsmAnd MSVC Node-API addon not found: ' + addonPath);
    }
    const runtimeDirectory = dirname(addonPath);
    const pathEntries = (process.env.PATH || '').split(delimiter).filter(Boolean);
    if (!pathEntries.some(entry => entry.toLowerCase() === runtimeDirectory.toLowerCase())) {
      process.env.PATH = [runtimeDirectory, ...pathEntries].join(delimiter);
    }
    if (!process.env.QT_QPA_PLATFORM_PLUGIN_PATH && existsSync(join(runtimeDirectory, 'platforms', 'qwindows.dll'))) {
      process.env.QT_QPA_PLATFORM_PLUGIN_PATH = join(runtimeDirectory, 'platforms');
    }
    if (!this.addon) {
      this.addon = __non_webpack_require__(addonPath) as OsmAndAtlasAddon;
    }
    if (!this.addon.initialize(resourcesRoot, styleFile, obfFiles, TILE_SIZE, TILE_SIZE)) {
      this.addon = null;
      throw new Error('OsmAnd MSVC Node-API renderer initialization failed.');
    }
    this.configurationKey = key;
    this.activeMode = 'normal';
    console.info('[OsmAnd native renderer] initialized', {
      addonPath, tileSize: TILE_SIZE, obfCount: obfFiles.length
    });
  }

  private resolveAddonPath(): string {
    const candidates = [
      join(process.resourcesPath, 'osmand', 'native', 'lumascope_osmand_atlas.node'),
      resolve(process.cwd(), 'tools', 'osmand_render_helper_native', 'dist-msvc', 'lumascope_osmand_atlas.node'),
      resolve(app.getAppPath(), '..', '..', 'tools', 'osmand_render_helper_native', 'dist-msvc', 'lumascope_osmand_atlas.node')
    ];
    return candidates.find(candidate => existsSync(candidate)) ?? candidates[0];
  }
}

export const osmandNativeRuntime = new OsmAndNativeRuntime();
