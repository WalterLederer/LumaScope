import './user-data-path';
import { app, BrowserWindow } from 'electron';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import App from './app/app';
import ElectronEvents from './app/events/electron.events';
import SquirrelEvents from './app/events/squirrel.events';
import UpdateEvents from './app/events/update.events';
import { registerAppShutdownTask } from './app/shutdown-tasks';

// Provided by webpack's Node.js target for loading native modules at runtime.
declare const __non_webpack_require__: NodeRequire;

// Opt-in native Qt/Electron compatibility and Atlas rendering probes.
if (process.env.LUMASCOPE_OSMAND_QT_PROBE === '1') {
  try {
    const nativeRequire = __non_webpack_require__;
    const addonPath = path.resolve(process.cwd(), 'tools/osmand_render_helper_native/dist-msvc/lumascope_osmand_atlas.node');
    const addonExists = fs.existsSync(addonPath);
    const addonSha256 = addonExists
      ? createHash('sha256').update(fs.readFileSync(addonPath)).digest('hex')
      : null;
    console.info('[OsmAnd Atlas addon] Runtime paths:', {
      cwd: process.cwd(),
      appPath: app.getAppPath(),
      addonPath,
      addonExists,
      addonSha256
    });
    const addon = nativeRequire(addonPath) as {
      getQtRuntimeInfo: () => Record<string, unknown>;
      probeQtGuiApplication: () => Record<string, unknown>;
      probeQtOpenGlWorkerContext: () => Record<string, unknown>;
      startQtPersistentRuntimeProbe: () => Record<string, unknown>;
      shutdownQtPersistentRuntimeProbe: () => Record<string, unknown>;
      initialize: (resourcesRoot: string, styleFile: string, obfFiles: string[], width: number, height: number) => boolean;
      resize: (width: number, height: number) => boolean;
      setRenderMode: (mode: 'normal' | 'no-labels' | 'labels-only') => boolean;
      render: (longitude: number, latitude: number, zoom: number, detailZoom?: number) => Promise<{
        pixels: Buffer;
        width: number;
        height: number;
        stride: number;
        alphaDiagnostics: string;
      }>;
      shutdown: () => Promise<boolean>;
      getAtlasShutdownStatus: () => string;
    };
    const atlasRenderProbeEnabled = process.env.LUMASCOPE_OSMAND_ATLAS_RENDER_PROBE === '1';
    console.info('[OsmAnd Qt probe] Electron main process:', addon.getQtRuntimeInfo());
    if (process.env.LUMASCOPE_OSMAND_QT_GUI_PROBE === '1') {
      console.info('[OsmAnd Qt GUI probe] Result:', addon.probeQtGuiApplication());
    }
    if (process.env.LUMASCOPE_OSMAND_QT_GL_WORKER_PROBE === '1') {
      console.info('[OsmAnd Qt GL worker probe] Result:', addon.probeQtOpenGlWorkerContext());
    }
    // The persistent-runtime diagnostic deliberately retains a QGuiApplication.
    // The real Atlas probe creates its own application, so the two are exclusive.
    if (!atlasRenderProbeEnabled && process.env.LUMASCOPE_OSMAND_QT_PERSISTENT_PROBE === '1') {
      const probeResult = addon.startQtPersistentRuntimeProbe();
      console.info('[OsmAnd Qt persistent runtime probe] Started:', probeResult);
      if (probeResult.applicationRetained === true || probeResult.surfaceRetained === true) {
        app.once('before-quit', () => {
          console.info('[OsmAnd Qt persistent runtime probe] Shutdown:', addon.shutdownQtPersistentRuntimeProbe());
        });
      }
    }
    if (atlasRenderProbeEnabled) {
      const resourcesRoot = 'D:\\Maps\\Maps.Austria\\OsmAnd\\resources\\OsmAnd-resources-master';
      const styleFile = path.join(resourcesRoot, 'rendering_styles', 'default.render.xml');
      const obfFile = 'D:\\Maps\\Maps.Austria\\OsmAnd\\net.osmand.plus\\files\\Austria_wien_europe.obf';
      try {
        console.info('[OsmAnd Atlas Node-API probe] Initializing:', { resourcesRoot, styleFile, obfFile });
        addon.initialize(resourcesRoot, styleFile, [obfFile], 1024, 768);
        console.info('[OsmAnd Atlas Node-API probe] Initialized.');
        const atlasRenderPromise = (async () => {
          const benchmarkBatch = async (size: number): Promise<number[]> => {
            if (!addon.resize(size, size)) throw new Error('Atlas resize failed: ' + size);
            // Warm up the renderer after a size change; do not include this frame
            // in the throughput measurements.
            await addon.render(16.3738, 48.2082, 12);
            const startedAt = Date.now();
            const completedAt: number[] = [];
            await Promise.all(Array.from({ length: 8 }, async (_, index) => {
              const longitude = 16.3738 + ((index % 4) - 1.5) * 0.008;
              const latitude = 48.2082 + (Math.floor(index / 4) - 0.5) * 0.008;
              const frame = await addon.render(longitude, latitude, 12);
              if (frame.width !== size || frame.height !== size || frame.pixels.length !== size * size * 4) {
                throw new Error('Unexpected Atlas frame dimensions: ' + frame.width + 'x' + frame.height);
              }
              completedAt[index] = Date.now() - startedAt;
            }));
            return completedAt;
          };
          const summarize = (size: number, samples: number[]): void => {
            const sorted = [...samples].sort((a, b) => a - b);
            const totalMs = Math.max(...samples);
            const percentile = (fraction: number): number => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
            console.info('[OsmAnd Atlas Node-API benchmark]', {
              workerInstances: 1,
              tileSize: size,
              concurrentRequests: samples.length,
              totalMs,
              tilesPerSecond: Number((samples.length * 1000 / totalMs).toFixed(2)),
              completionP50Ms: percentile(0.5),
              completionP95Ms: percentile(0.95),
              completionTimesMs: samples
            });
          };
          const benchmarkSequential = async (size: number): Promise<number[]> => {
            if (!addon.resize(size, size)) throw new Error('Atlas resize failed: ' + size);
            // Warm-up is excluded, as in the concurrent test.
            await addon.render(16.3738, 48.2082, 12);
            const durations: number[] = [];
            for (let index = 0; index < 8; index++) {
              const longitude = 16.3738 + ((index % 4) - 1.5) * 0.008;
              const latitude = 48.2082 + (Math.floor(index / 4) - 0.5) * 0.008;
              const startedAt = process.hrtime.bigint();
              const frame = await addon.render(longitude, latitude, 12);
              const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
              if (frame.width !== size || frame.height !== size || frame.pixels.length !== size * size * 4) {
                throw new Error('Unexpected Atlas frame dimensions: ' + frame.width + 'x' + frame.height);
              }
              durations.push(Number(elapsedMs.toFixed(2)));
            }
            return durations;
          };
          const summarizeSequential = (size: number, samples: number[]): void => {
            const totalMs = samples.reduce((sum, duration) => sum + duration, 0);
            const sorted = [...samples].sort((a, b) => a - b);
            const percentile = (fraction: number): number => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
            console.info('[OsmAnd Atlas Node-API sequential benchmark]', {
              workerInstances: 1,
              tileSize: size,
              sequentialRequests: samples.length,
              totalMs: Number(totalMs.toFixed(2)),
              tilesPerSecond: Number((samples.length * 1000 / totalMs).toFixed(2)),
              renderP50Ms: percentile(0.5),
              renderP95Ms: percentile(0.95),
              renderTimesMs: samples
            });
          };

          const samples1024 = await benchmarkBatch(1024);
          summarize(1024, samples1024);
          const sequential1024 = await benchmarkSequential(1024);
          summarizeSequential(1024, sequential1024);

          const countAlpha = (pixels: Buffer): { transparent: number; translucent: number; opaque: number } => {
            let transparent = 0;
            let translucent = 0;
            let opaque = 0;
            for (let offset = 3; offset < pixels.length; offset += 4) {
              const alpha = pixels[offset];
              if (alpha === 0) transparent++;
              else if (alpha === 255) opaque++;
              else translucent++;
            }
            return { transparent, translucent, opaque };
          };
          if (!addon.setRenderMode('labels-only')) throw new Error('Could not enable Atlas labels-only mode');
          const labelsFrame = await addon.render(16.3738, 48.2082, 12);
          const labelsAlpha = countAlpha(labelsFrame.pixels);
          console.info('[OsmAnd Atlas Node-API mode-switch] Labels-only frame:', {
            size: labelsFrame.width + 'x' + labelsFrame.height,
            alpha: labelsAlpha,
            alphaStages: labelsFrame.alphaDiagnostics
          });
          const visibleLabelPixels = labelsAlpha.opaque + labelsAlpha.translucent;
          if (labelsAlpha.transparent === 0 || visibleLabelPixels === 0) {
            throw new Error('Labels-only frame must contain both transparent background and visible label pixels');
          }
          if (!addon.setRenderMode('no-labels')) throw new Error('Could not enable Atlas no-labels mode');
          const noLabelsFrame = await addon.render(16.3738, 48.2082, 12);
          const noLabelsAlpha = countAlpha(noLabelsFrame.pixels);
          console.info('[OsmAnd Atlas Node-API mode-switch] No-labels frame:', {
            size: noLabelsFrame.width + 'x' + noLabelsFrame.height,
            alpha: noLabelsAlpha
          });
          if (noLabelsAlpha.opaque !== noLabelsFrame.width * noLabelsFrame.height) {
            throw new Error('No-labels Atlas frame did not preserve its opaque map background');
          }
          if (!addon.setRenderMode('normal')) throw new Error('Could not restore Atlas normal mode');
          const normalFrame = await addon.render(16.3738, 48.2082, 12);
          const normalAlpha = countAlpha(normalFrame.pixels);
          console.info('[OsmAnd Atlas Node-API mode-switch] Normal frame restored:', {
            size: normalFrame.width + 'x' + normalFrame.height,
            alpha: normalAlpha
          });
          if (normalAlpha.opaque !== normalFrame.width * normalFrame.height) {
            throw new Error('Normal Atlas frame did not restore its opaque background');
          }
        })().catch(error => {
          console.error('[OsmAnd Atlas Node-API benchmark] Failed:', error);
        });

        // The central application shutdown awaits registered tasks before its final app.quit().
        // Register Atlas teardown there so Electron cannot stop its event loop while Node-API
        // shutdown work or its completion callback is still pending.
        registerAppShutdownTask('OsmAnd Atlas native runtime', async () => {
          await atlasRenderPromise;
          console.info('[OsmAnd Atlas Node-API probe] Calling addon.shutdown().');
          const shutdownPromise = addon.shutdown();
          console.info('[OsmAnd Atlas Node-API probe] addon.shutdown() returned:', {
            promise: !!shutdownPromise && typeof shutdownPromise.then === 'function',
            nativeStage: addon.getAtlasShutdownStatus()
          });
          const statusTimer = setInterval(() => {
            console.info('[OsmAnd Atlas Node-API probe] Native shutdown stage:', addon.getAtlasShutdownStatus());
          }, 1000);
          try {
            const result = await shutdownPromise;
            console.info('[OsmAnd Atlas Node-API probe] Shutdown:', result);
          } finally {
            clearInterval(statusTimer);
          }
        });
      } catch (error) {
        console.error('[OsmAnd Atlas Node-API probe] Initialization failed:', error);
        try {
          console.info('[OsmAnd Atlas Node-API probe] Shutdown after initialization failure:', addon.shutdown());
        } catch (shutdownError) {
          console.error('[OsmAnd Atlas Node-API probe] Cleanup failed:', shutdownError);
        }
      }
    }
  } catch (error) {
    console.error('[OsmAnd Qt probe] Failed to load or query native addon:', error);
  }
}

const isImageFileArgument = (value: string): boolean =>
  /\\.(?:avif|bmp|gif|hdr|heic|heif|jpe?g|jxl|jxr|dng|rw2|raw|png|svg|tiff?|webp|exr)$/i.test(value);

export default class Main {
  static initialize(): boolean {
    if (SquirrelEvents.handleEvents()) {
      // Squirrel event handled (except first run event); the app will exit shortly.
      app.quit();
      return false;
    }

    if (!app.requestSingleInstanceLock()) {
      app.quit();
      return false;
    }

    app.on('second-instance', (_event, commandLine, workingDirectory) => {
      const mainWindow = BrowserWindow.getAllWindows()[0];
      if (!mainWindow || mainWindow.isDestroyed()) return;

      const imagePaths = commandLine
        .slice(1)
        .filter(argument => !argument.startsWith('-') && isImageFileArgument(argument))
        .map(argument => path.isAbsolute(argument) ? argument : path.resolve(workingDirectory, argument));

      const sendOpenFiles = (): void => {
        if (!mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed() && imagePaths.length > 0) {
          mainWindow.webContents.send('App.openFiles', imagePaths);
        }
      };
      if (mainWindow.webContents.isLoading()) mainWindow.webContents.once('did-finish-load', sendOpenFiles);
      else sendOpenFiles();

      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    });

    return true;
  }

  static bootstrapApp() {
    App.main(app, BrowserWindow);
  }

  static bootstrapAppEvents() {
    ElectronEvents.bootstrapElectronEvents();

    // initialize auto updater service
    if (!App.isDevelopmentMode()) {
      UpdateEvents.initAutoUpdateService();
    }
  }
}

// Handle setup events as quickly as possible. Only one process may access
// the application's SQLite databases at a time.
if (Main.initialize()) {
  // Bootstrap app
  Main.bootstrapApp();
  Main.bootstrapAppEvents();
}