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
  nativeQueueWaitMs?: number;
  nativeRenderMs?: number;
  nodeBufferCopyMs?: number;
}

interface OsmAndAtlasAddon {
  initialize(resourcesRoot: string, styleFile: string, obfFiles: string[], width: number, height: number): boolean;
  setRenderMode(mode: OsmAndNativeRenderMode): boolean;
  render(
    longitude: number, latitude: number, zoom: number,
    detailZoom?: number, outputWidth?: number, outputHeight?: number
  ): Promise<OsmAndNativeFrame>;
  shutdown(): Promise<boolean>;
}

const TILE_SIZE = 1024;
// Match the legacy Atlas helpers and the Node-API probe: retain label-placement
// context around the requested XYZ tile, then return only the centred tile.
const LABEL_OVERSCAN_PIXELS = 192;
const FRAMEBUFFER_SIZE = TILE_SIZE + LABEL_OVERSCAN_PIXELS * 2;

class OsmAndNativeRuntime {
  private addon: OsmAndAtlasAddon | null = null;
  private configurationKey = '';
  private activeMode: OsmAndNativeRenderMode | null = null;
  private queue: Promise<void> = Promise.resolve();
  private renderGeneration = 0;

  render(
    mode: OsmAndNativeRenderMode,
    resourcesRoot: string,
    styleFile: string,
    obfFiles: string[],
    longitude: number,
    latitude: number,
    zoom: number,
    detailZoom = 0,
    traceId = 'untraced'
  ): Promise<OsmAndNativeFrame> {
    const queuedAt = performance.now();
    const generation = this.renderGeneration;
    const operation = this.queue.then(async () => {
      const queueWaitMs = performance.now() - queuedAt;
      if (generation !== this.renderGeneration) {
        throw new Error('OsmAnd native render was cancelled because its basemap became inactive.');
      }
      const initializationStartedAt = performance.now();
      await this.ensureInitialized(resourcesRoot, styleFile, obfFiles);
      const initializationMs = performance.now() - initializationStartedAt;
      if (generation !== this.renderGeneration) {
        throw new Error('OsmAnd native render was cancelled because its basemap became inactive.');
      }
      const addon = this.addon;
      if (!addon) throw new Error('OsmAnd native renderer is not initialized.');
      const modeStartedAt = performance.now();
      if (this.activeMode !== mode) {
        if (!addon.setRenderMode(mode)) throw new Error('Could not activate OsmAnd render mode: ' + mode);
        this.activeMode = mode;
      }
      const modeChangeMs = performance.now() - modeStartedAt;
      const addonStartedAt = performance.now();
      // The framebuffer is larger than the requested tile. Passing the output
      // dimensions keeps native zoom compensation based on 1024px, while the
      // native service crops the centred 1024x1024 area after rendering.
      const frame = await addon.render(
        longitude, latitude, zoom, detailZoom, TILE_SIZE, TILE_SIZE
      );
      const addonCallMs = performance.now() - addonStartedAt;
      if (generation !== this.renderGeneration) {
        throw new Error('OsmAnd native render was cancelled because its basemap became inactive.');
      }
      console.info('[OsmAnd][tile-trace][native]', {
        traceId, mode, zoom,
        runtimeQueueWaitMs: +queueWaitMs.toFixed(2),
        initializationMs: +initializationMs.toFixed(2),
        modeChangeMs: +modeChangeMs.toFixed(2),
        addonCallMs: +addonCallMs.toFixed(2),
        nativeQueueWaitMs: frame.nativeQueueWaitMs,
        nativeRenderMs: frame.nativeRenderMs,
        nodeBufferCopyMs: frame.nodeBufferCopyMs,
        bytes: frame.pixels.byteLength
      });
      if (frame.width !== TILE_SIZE || frame.height !== TILE_SIZE
        || frame.stride !== TILE_SIZE * 4 || frame.pixels.length !== TILE_SIZE * TILE_SIZE * 4) {
        throw new Error('OsmAnd native renderer returned an invalid 1024x1024 RGBA8 tile.');
      }
      return frame;
    });
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  cancelPending(): void {
    // Drop queued work and discard the result of the one active native frame.
    // Keep the initialized Node-API renderer and its loaded OBF databases alive.
    this.renderGeneration++;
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
    if (!this.addon.initialize(resourcesRoot, styleFile, obfFiles, FRAMEBUFFER_SIZE, FRAMEBUFFER_SIZE)) {
      this.addon = null;
      throw new Error('OsmAnd MSVC Node-API renderer initialization failed.');
    }
    this.configurationKey = key;
    this.activeMode = 'normal';
    console.info('[OsmAnd native renderer] initialized', {
      addonPath,
      tileSize: TILE_SIZE,
      overscanPixels: LABEL_OVERSCAN_PIXELS,
      framebufferSize: FRAMEBUFFER_SIZE,
      obfCount: obfFiles.length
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
