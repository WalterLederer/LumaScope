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
      const obfDirectory = 'D:\\Maps\\Maps.Austria\\OsmAnd\\net.osmand.plus\\files';
      // Keep the same ten viewport OBFs used by the application. The order mirrors
      // the viewport map list; OsmAnd receives all files in one persistent renderer.
      const obfFiles = [
        'Austria_burgenland_europe.obf',
        'Austria_carinthia_europe.obf',
        'Austria_lower-austria_europe.obf',
        'Austria_salzburg_europe.obf',
        'Austria_styria_europe.obf',
        'Austria_tyrol_europe.obf',
        'Austria_upper-austria_europe.obf',
        'Austria_vorarlberg_europe.obf',
        'Austria_wien_europe.obf',
        'World_basemap.obf'
      ].map(fileName => path.join(obfDirectory, fileName));
      const probeWidth = 1024;
      const probeHeight = 1024;
      const probeZoom = 15;
      const renderLocations = [
        { name: 'Wien', longitude: 16.3738, latitude: 48.2082 },
        { name: 'Niederösterreich (St. Pölten)', longitude: 15.625, latitude: 48.2 }
      ];
      try {
        console.info('[OsmAnd Atlas Node-API probe] Initializing:', {
          resourcesRoot,
          styleFile,
          obfCount: obfFiles.length,
          obfFiles,
          width: probeWidth,
          height: probeHeight,
          zoom: probeZoom,
          renderLocations
        });
        if (!addon.initialize(resourcesRoot, styleFile, obfFiles, probeWidth, probeHeight)) {
          throw new Error('Atlas native initialization returned false');
        }
        console.info('[OsmAnd Atlas Node-API probe] Initialized with all viewport OBFs.');

        const atlasRenderPromise = (async () => {
          const renderCount = 20;
          const results: Array<{ index: number; location: string; elapsedMs: number; ok: boolean }> = [];
          for (let index = 0; index < renderCount; index++) {
            const location = renderLocations[index % renderLocations.length];
            const startedAt = process.hrtime.bigint();
            console.info('[OsmAnd Atlas Node-API probe] Render started:', {
              index: index + 1,
              total: renderCount,
              location: location.name,
              longitude: location.longitude,
              latitude: location.latitude,
              zoom: probeZoom
            });
            try {
              const frame = await addon.render(location.longitude, location.latitude, probeZoom);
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
              results.push({ index: index + 1, location: location.name, elapsedMs, ok: true });
              console.info('[OsmAnd Atlas Node-API probe] Render completed:', {
                index: index + 1,
                location: location.name,
                zoom: probeZoom,
                elapsedMs: Number(elapsedMs.toFixed(2)),
                width: frame.width,
                height: frame.height,
                bytes: frame.pixels.length,
                alphaDiagnostics: frame.alphaDiagnostics
              });
            } catch (error) {
              const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
              results.push({ index: index + 1, location: location.name, elapsedMs, ok: false });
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
            successCount: results.filter(result => result.ok).length,
            failureCount: results.filter(result => !result.ok).length,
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