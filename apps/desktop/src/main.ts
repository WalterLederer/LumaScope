import './user-data-path';
import { app, BrowserWindow } from 'electron';
import * as path from 'node:path';
import App from './app/app';
import ElectronEvents from './app/events/electron.events';
import SquirrelEvents from './app/events/squirrel.events';
import UpdateEvents from './app/events/update.events';

// Provided by webpack's Node.js target for loading native modules at runtime.
declare const __non_webpack_require__: NodeRequire;

// Opt-in native Qt/Electron compatibility and Atlas rendering probes.
if (process.env.LUMASCOPE_OSMAND_QT_PROBE === '1') {
  try {
    const nativeRequire = __non_webpack_require__;
    const addonPath = path.resolve(process.cwd(), 'tools/osmand_render_helper_native/dist-msvc/lumascope_osmand_atlas.node');
    const addon = nativeRequire(addonPath) as {
      getQtRuntimeInfo: () => Record<string, unknown>;
      probeQtGuiApplication: () => Record<string, unknown>;
      probeQtOpenGlWorkerContext: () => Record<string, unknown>;
      startQtPersistentRuntimeProbe: () => Record<string, unknown>;
      shutdownQtPersistentRuntimeProbe: () => Record<string, unknown>;
      initialize: (resourcesRoot: string, styleFile: string, obfFiles: string[], width: number, height: number) => boolean;
      render: (longitude: number, latitude: number, zoom: number) => Promise<{
        pixels: Buffer;
        width: number;
        height: number;
        stride: number;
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
        const atlasRenderPromise = addon.render(16.3738, 48.2082, 12).then(frame => {
          let nonTransparentPixels = 0;
          let nonBlackPixels = 0;
          for (let offset = 0; offset + 3 < frame.pixels.length; offset += 4) {
            if (frame.pixels[offset + 3] !== 0) nonTransparentPixels++;
            if (frame.pixels[offset] !== 0 || frame.pixels[offset + 1] !== 0 || frame.pixels[offset + 2] !== 0) {
              nonBlackPixels++;
            }
          }
          console.info('[OsmAnd Atlas Node-API probe] Render completed:', {
            width: frame.width,
            height: frame.height,
            stride: frame.stride,
            byteLength: frame.pixels.length,
            nonTransparentPixels,
            nonBlackPixels
          });
        }).catch(error => {
          console.error('[OsmAnd Atlas Node-API probe] Render failed:', error);
        });

        // Keep the Qt application, offscreen surface and Atlas worker alive for
        // the lifetime of the Electron process. Tearing them down immediately
        // after a single probe render interferes with the Electron GUI loop.
        let atlasShutdownStarted = false;
        app.on('before-quit', event => {
          if (atlasShutdownStarted) return;
          event.preventDefault();
          atlasShutdownStarted = true;
          console.info('[OsmAnd Atlas Node-API probe] Shutdown starting.');
          const shutdownStatusTimer = setInterval(() => {
            console.info('[OsmAnd Atlas Node-API probe] Native shutdown stage:', addon.getAtlasShutdownStatus());
          }, 1000);
          void atlasRenderPromise
            .then(() => {
              console.info('[OsmAnd Atlas Node-API probe] Calling addon.shutdown().');
              const shutdownPromise = addon.shutdown();
              console.info('[OsmAnd Atlas Node-API probe] addon.shutdown() returned:', {
                promise: !!shutdownPromise && typeof shutdownPromise.then === 'function',
                nativeStage: addon.getAtlasShutdownStatus()
              });
              return shutdownPromise;
            })
            .then(result => {
              clearInterval(shutdownStatusTimer);
              console.info('[OsmAnd Atlas Node-API probe] Shutdown:', result);
              app.quit();
            })
            .catch(error => {
              clearInterval(shutdownStatusTimer);
              console.error('[OsmAnd Atlas Node-API probe] Shutdown failed:', error);
              app.quit();
            });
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