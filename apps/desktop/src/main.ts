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
if (process.env.LUMASCOPE_OSMAND_QT_PROBE === '1' || process.argv.includes('--osmand-atlas-render-probe')) {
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
      render: (longitude: number, latitude: number, zoom: number, detailZoom?: number, outputWidth?: number, outputHeight?: number) => Promise<{
        pixels: Buffer;
        width: number;
        height: number;
        stride: number;
        alphaDiagnostics: string;
        nativeQueueWaitMs: number;
        nativeRenderMs: number;
        nodeBufferCopyMs: number;
      }>;
      shutdown: () => Promise<boolean>;
      getAtlasShutdownStatus: () => string;
    };
    // Require a separate explicit opt-in so a previously configured Qt probe cannot
    // start a second native Atlas runtime during ordinary application launches.
    const atlasRenderProbeEnabled = process.argv.includes('--osmand-atlas-render-probe');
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
      const obfDirectory = 'D:\\Maps\\Maps.Austria\\OsmAnd\\net.osmand.plus\\files';
      const obfFiles = [
        path.join(obfDirectory, 'Austria_wien_europe.obf')
      ];
      // Reproduce the original Vienna-only probe dimensions and zoom, but use
      // distinct coordinates for every render so no identical-request fast path
      // can turn the benchmark into repeated cache hits.
      const probeWidth = 1024;
      const probeHeight = 1024;
      const probeOverscanPixels = 192;
      const framebufferWidth = probeWidth + probeOverscanPixels * 2;
      const framebufferHeight = probeHeight + probeOverscanPixels * 2;
      const probeZoom = 12;
      const renderLocations = [
        { name: 'Wien-01', longitude: 16.3000, latitude: 48.1700 },
        { name: 'Wien-02', longitude: 16.3600, latitude: 48.1700 },
        { name: 'Wien-03', longitude: 16.4200, latitude: 48.1700 },
        { name: 'Wien-04', longitude: 16.4800, latitude: 48.1700 },
        { name: 'Wien-05', longitude: 16.3000, latitude: 48.2100 },
        { name: 'Wien-06', longitude: 16.3600, latitude: 48.2100 },
        { name: 'Wien-07', longitude: 16.4200, latitude: 48.2100 },
        { name: 'Wien-08', longitude: 16.4800, latitude: 48.2100 },
        { name: 'Wien-09', longitude: 16.3000, latitude: 48.2500 },
        { name: 'Wien-10', longitude: 16.3600, latitude: 48.2500 },
        { name: 'Wien-11', longitude: 16.4200, latitude: 48.2500 },
        { name: 'Wien-12', longitude: 16.4800, latitude: 48.2500 }
      ];
      try {
        console.info('[OsmAnd Atlas Node-API probe] Initializing:', {
          resourcesRoot,
          styleFile,
          obfCount: obfFiles.length,
          obfFiles,
          width: probeWidth,
          height: probeHeight,
          overscanPixels: probeOverscanPixels,
          framebufferWidth,
          framebufferHeight,
          zoom: probeZoom,
          renderLocations
        });
        if (!addon.initialize(resourcesRoot, styleFile, obfFiles, framebufferWidth, framebufferHeight)) {
          throw new Error('Atlas native initialization returned false');
        }
        console.info('[OsmAnd Atlas Node-API probe] Initialized with Vienna OBF only.');

        const atlasRenderPromise = (async () => {
          const renderCount = renderLocations.length;
          const results: Array<{
            index: number;
            location: string;
            longitude: number;
            latitude: number;
            elapsedMs: number;
            nativeRenderMs: number | null;
            nativeQueueWaitMs: number | null;
            sha256: string | null;
            nonTransparentPixels: number;
            nonBlackPixels: number;
            ok: boolean;
          }> = [];
          for (let index = 0; index < renderCount; index++) {
            const location = renderLocations[index];
            const startedAt = process.hrtime.bigint();
            console.info('[OsmAnd Atlas Node-API probe] Render started:', {
              requestId: 'vienna-unique-' + String(index + 1).padStart(2, '0'),
              index: index + 1,
              total: renderCount,
              location: location.name,
              longitude: location.longitude,
              latitude: location.latitude,
              zoom: probeZoom,
              detailZoom: 1,
              effectiveDetailScale: 2
            });
            try {
              const frame = await addon.render(
                location.longitude, location.latitude, probeZoom, 1, probeWidth, probeHeight);
              const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
              if (
                frame.width !== probeWidth ||
                frame.height !== probeHeight ||
                frame.pixels.length !== probeWidth * probeHeight * 4
              ) {
                throw new Error(
                  'Unexpected Atlas frame dimensions or buffer length: ' +
                  frame.width + 'x' + frame.height + ', bytes=' + frame.pixels.length
                );
              }
              let nonTransparentPixels = 0;
              let nonBlackPixels = 0;
              for (let offset = 0; offset + 3 < frame.pixels.length; offset += 4) {
                if (frame.pixels[offset + 3] !== 0) nonTransparentPixels++;
                if (frame.pixels[offset] !== 0 || frame.pixels[offset + 1] !== 0 || frame.pixels[offset + 2] !== 0) {
                  nonBlackPixels++;
                }
              }
              const sha256 = createHash('sha256').update(frame.pixels).digest('hex');
              const result = {
                index: index + 1,
                location: location.name,
                longitude: location.longitude,
                latitude: location.latitude,
                elapsedMs: Number(elapsedMs.toFixed(2)),
                nativeRenderMs: Number(frame.nativeRenderMs.toFixed(2)),
                nativeQueueWaitMs: Number(frame.nativeQueueWaitMs.toFixed(2)),
                sha256,
                nonTransparentPixels,
                nonBlackPixels,
                ok: true
              };
              results.push(result);
              console.info('[OsmAnd Atlas Node-API probe] Render completed:', {
                ...result,
                width: frame.width,
                height: frame.height,
                stride: frame.stride,
                bytes: frame.pixels.length,
                alphaDiagnostics: frame.alphaDiagnostics
              });
            } catch (error) {
              const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
              results.push({
                index: index + 1,
                location: location.name,
                longitude: location.longitude,
                latitude: location.latitude,
                elapsedMs: Number(elapsedMs.toFixed(2)),
                nativeRenderMs: null,
                nativeQueueWaitMs: null,
                sha256: null,
                nonTransparentPixels: 0,
                nonBlackPixels: 0,
                ok: false
              });
              console.error('[OsmAnd Atlas Node-API probe] Render failed:', {
                index: index + 1,
                location: location.name,
                longitude: location.longitude,
                latitude: location.latitude,
                zoom: probeZoom,
                elapsedMs: Number(elapsedMs.toFixed(2)),
                error
              });
            }
          }
          console.info('[OsmAnd Atlas Node-API probe] Sequence summary:', {
            renderCount,
            uniqueCoordinateCount: new Set(renderLocations.map(point => point.longitude + ',' + point.latitude)).size,
            successCount: results.filter(result => result.ok).length,
            failureCount: results.filter(result => !result.ok).length,
            uniqueImageCount: new Set(results.filter(result => result.sha256).map(result => result.sha256)).size,
            results
          });
        })().catch(error => {
          console.error('[OsmAnd Atlas Node-API probe] Sequence failed:', error);
        });

        // Keep the native runtime alive until all sequential probe renders have settled.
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