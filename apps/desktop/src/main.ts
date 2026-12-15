import './user-data-path';
import { app, BrowserWindow } from 'electron';
import * as path from 'node:path';
import App from './app/app';
import ElectronEvents from './app/events/electron.events';
import SquirrelEvents from './app/events/squirrel.events';
import UpdateEvents from './app/events/update.events';

// Provided by webpack's Node.js target for loading native modules at runtime.
declare const __non_webpack_require__: NodeRequire;

// Opt-in native Qt/Electron compatibility probe. It only inspects the Qt
// application state and does not create or modify any Qt application objects.
if (process.env.LUMASCOPE_OSMAND_QT_PROBE === '1') {
  try {
    // Use webpack's Node.js require escape hatch so the absolute .node path is
    // resolved by Electron at runtime instead of webpack's empty context.
    const nativeRequire = __non_webpack_require__;
    const addonPath = path.resolve(process.cwd(), 'tools/osmand_render_helper_native/dist-msvc/lumascope_osmand_atlas.node');
    const addon = nativeRequire(addonPath) as {
      getQtRuntimeInfo: () => Record<string, unknown>;
      probeQtGuiApplication: () => Record<string, unknown>;
      probeQtOpenGlWorkerContext: () => Record<string, unknown>;
      startQtPersistentRuntimeProbe: () => Record<string, unknown>;
      shutdownQtPersistentRuntimeProbe: () => Record<string, unknown>;
    };
    console.info('[OsmAnd Qt probe] Electron main process:', addon.getQtRuntimeInfo());
    if (process.env.LUMASCOPE_OSMAND_QT_GUI_PROBE === '1') {
      console.info('[OsmAnd Qt GUI probe] Result:', addon.probeQtGuiApplication());
    }
    if (process.env.LUMASCOPE_OSMAND_QT_GL_WORKER_PROBE === '1') {
      console.info('[OsmAnd Qt GL worker probe] Result:', addon.probeQtOpenGlWorkerContext());
    }
    if (process.env.LUMASCOPE_OSMAND_QT_PERSISTENT_PROBE === '1') {
      const probeResult = addon.startQtPersistentRuntimeProbe();
      console.info('[OsmAnd Qt persistent runtime probe] Started:', probeResult);
      if (probeResult.applicationRetained === true || probeResult.surfaceRetained === true) {
        app.once('before-quit', () => {
          console.info('[OsmAnd Qt persistent runtime probe] Shutdown:', addon.shutdownQtPersistentRuntimeProbe());
        });
      }
    }
  } catch (error) {
    console.error('[OsmAnd Qt probe] Failed to load or query native addon:', error);
  }
}

const isImageFileArgument = (value: string): boolean =>
  /\.(?:avif|bmp|gif|hdr|heic|heif|jpe?g|jxl|jxr|dng|rw2|raw|png|svg|tiff?|webp|exr)$/i.test(value);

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
