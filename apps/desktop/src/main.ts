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
import { readAppSettings } from './settings/app-settings';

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
      const fallbackObfFiles = [
        path.join(app.getAppPath(), 'tools', 'Austria_wien_europe.obf'),
        path.join(app.getAppPath(), '..', '..', 'tools', 'Austria_wien_europe.obf'),
        path.join(process.cwd(), 'tools', 'Austria_wien_europe.obf')
      ].find(filePath => fs.existsSync(filePath));
      let obfFiles = fallbackObfFiles ? [fallbackObfFiles] : [];
      try {
        const offlineSettings = readAppSettings().offline;
        const configuredOfflinePaths = offlineSettings && typeof offlineSettings === 'object'
          && Array.isArray((offlineSettings as { paths?: unknown }).paths)
          ? (offlineSettings as { paths: unknown[] }).paths : [];
        const configuredObfFiles = configuredOfflinePaths.flatMap(entry =>
          entry && typeof entry === 'object'
            && typeof (entry as { path?: unknown }).path === 'string'
            && typeof (entry as { enabled?: unknown }).enabled === 'boolean'
            && (entry as { type?: unknown }).type === 'obf'
            ? [{ path: (entry as { path: string }).path, enabled: (entry as { enabled: boolean }).enabled }]
            : []
        );
        // Match OsmAndAtlasManager.refreshSelectedObf(): once settings are
        // readable, the enabled Offline Files OBF list is authoritative,
        // including an intentionally empty selection.
        obfFiles = configuredObfFiles
          .filter(entry => entry.enabled)
          .map(entry => entry.path)
          .filter((filePath, index, all) =>
            fs.existsSync(filePath) && all.indexOf(filePath) === index);
      } catch {
        // Keep the same configured fallback OBF map used by OsmAndAtlasManager.
      }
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
        console.info('[OsmAnd Atlas Node-API probe] Initialized with app-enabled OBF files:', { obfCount: obfFiles.length, obfFiles });

        const atlasRenderPromise = (async () => {
          const renderCount = renderLocations.length;
          const comparisons: Array<Record<string, string | number | boolean | null>> = [];
          const comparisonDirectory = path.join(app.getPath('userData'), 'logs', 'atlas-overscan-comparison');
          fs.mkdirSync(comparisonDirectory, { recursive: true });

          const writeBmp = (filePath: string, rgba: Buffer): void => {
            const imageBytes = probeWidth * probeHeight * 4;
            const header = Buffer.alloc(54);
            header.write('BM', 0, 2, 'ascii');
            header.writeUInt32LE(54 + imageBytes, 2);
            header.writeUInt32LE(54, 10);
            header.writeUInt32LE(40, 14);
            header.writeInt32LE(probeWidth, 18);
            header.writeInt32LE(probeHeight, 22);
            header.writeUInt16LE(1, 26);
            header.writeUInt16LE(32, 28);
            header.writeUInt32LE(0, 30);
            header.writeUInt32LE(imageBytes, 34);
            const bgra = Buffer.alloc(imageBytes);
            for (let y = 0; y < probeHeight; y++) {
              for (let x = 0; x < probeWidth; x++) {
                const source = (y * probeWidth + x) * 4;
                const target = ((probeHeight - 1 - y) * probeWidth + x) * 4;
                bgra[target] = rgba[source + 2];
                bgra[target + 1] = rgba[source + 1];
                bgra[target + 2] = rgba[source];
                bgra[target + 3] = 255;
              }
            }
            fs.writeFileSync(filePath, Buffer.concat([header, bgra]));
          };

          // Render one concrete XYZ tile through the same Node-API path used by
          // OsmAndNativeRuntime. Convert the XYZ tile center to the geographic
          // target expected by the existing addon.render(longitude, latitude, zoom).
          const xyzTile = { z: 11, x: 1117, y: 710 };
          const worldTileCount = 2 ** xyzTile.z;
          const xyzLongitude = (xyzTile.x + 0.5) / worldTileCount * 360 - 180;
          const mercatorY = Math.PI * (1 - 2 * (xyzTile.y + 0.5) / worldTileCount);
          const xyzLatitude = Math.atan(Math.sinh(mercatorY)) * 180 / Math.PI;
          console.info('[OsmAnd Atlas Node-API probe] XYZ tile request:', {
            ...xyzTile,
            longitude: xyzLongitude,
            latitude: xyzLatitude,
            detailZoom: 0,
            framebufferWidth,
            framebufferHeight,
            outputWidth: probeWidth,
            outputHeight: probeHeight
          });
          const xyzFrame = await addon.render(
            xyzLongitude, xyzLatitude, xyzTile.z, 0, probeWidth, probeHeight);
          if (
            xyzFrame.width !== probeWidth ||
            xyzFrame.height !== probeHeight ||
            xyzFrame.pixels.length !== probeWidth * probeHeight * 4
          ) {
            throw new Error('Invalid XYZ tile frame dimensions or buffer length.');
          }
          const xyzTilePath = path.join(
            comparisonDirectory,
            `xyz-z${xyzTile.z}-x${xyzTile.x}-y${xyzTile.y}.bmp`
          );
          writeBmp(xyzTilePath, xyzFrame.pixels);
          console.info('[OsmAnd Atlas Node-API probe] XYZ tile result:', {
            ...xyzTile,
            longitude: xyzLongitude,
            latitude: xyzLatitude,
            sha256: createHash('sha256').update(xyzFrame.pixels).digest('hex'),
            nativeQueueWaitMs: Number(xyzFrame.nativeQueueWaitMs.toFixed(2)),
            nativeRenderMs: Number(xyzFrame.nativeRenderMs.toFixed(2)),
            nodeBufferCopyMs: Number(xyzFrame.nodeBufferCopyMs.toFixed(2)),
            output: xyzTilePath
          });

          for (let index = 0; index < renderCount; index++) {
            const location = renderLocations[index];
            try {
              if (!addon.resize(probeWidth, probeHeight)) {
                throw new Error('Could not resize Atlas framebuffer to the no-overscan output size.');
              }
              const baseline = await addon.render(location.longitude, location.latitude, probeZoom, 1);
              if (
                baseline.width !== probeWidth ||
                baseline.height !== probeHeight ||
                baseline.pixels.length !== probeWidth * probeHeight * 4
              ) {
                throw new Error('Invalid no-overscan frame dimensions or buffer length.');
              }

              if (!addon.resize(framebufferWidth, framebufferHeight)) {
                throw new Error('Could not resize Atlas framebuffer to the overscan dimensions.');
              }
              const overscan = await addon.render(
                location.longitude, location.latitude, probeZoom, 1, probeWidth, probeHeight);
              if (
                overscan.width !== probeWidth ||
                overscan.height !== probeHeight ||
                overscan.pixels.length !== probeWidth * probeHeight * 4
              ) {
                throw new Error('Invalid overscan-cropped frame dimensions or buffer length.');
              }

              let changedPixelsOver8 = 0;
              let changedPixelsOver32 = 0;
              let totalAbsoluteDifference = 0;
              let edgeAbsoluteDifference = 0;
              let edgeChannelCount = 0;
              let centerAbsoluteDifference = 0;
              let centerChannelCount = 0;
              const differenceImage = Buffer.alloc(probeWidth * probeHeight * 4);
              for (let y = 0; y < probeHeight; y++) {
                for (let x = 0; x < probeWidth; x++) {
                  const offset = (y * probeWidth + x) * 4;
                  const dr = Math.abs(baseline.pixels[offset] - overscan.pixels[offset]);
                  const dg = Math.abs(baseline.pixels[offset + 1] - overscan.pixels[offset + 1]);
                  const db = Math.abs(baseline.pixels[offset + 2] - overscan.pixels[offset + 2]);
                  const maximumDifference = Math.max(dr, dg, db);
                  totalAbsoluteDifference += dr + dg + db;
                  if (maximumDifference > 8) changedPixelsOver8++;
                  if (maximumDifference > 32) changedPixelsOver32++;
                  const edgeBand = x < 192 || x >= probeWidth - 192 || y < 192 || y >= probeHeight - 192;
                  if (edgeBand) {
                    edgeAbsoluteDifference += dr + dg + db;
                    edgeChannelCount += 3;
                  } else {
                    centerAbsoluteDifference += dr + dg + db;
                    centerChannelCount += 3;
                  }
                  differenceImage[offset] = Math.min(255, dr * 4);
                  differenceImage[offset + 1] = Math.min(255, dg * 4);
                  differenceImage[offset + 2] = Math.min(255, db * 4);
                  differenceImage[offset + 3] = 255;
                }
              }

              const comparison = {
                index: index + 1,
                location: location.name,
                longitude: location.longitude,
                latitude: location.latitude,
                noOverscanSha256: createHash('sha256').update(baseline.pixels).digest('hex'),
                overscanSha256: createHash('sha256').update(overscan.pixels).digest('hex'),
                changedPixelsOver8,
                changedPixelsOver32,
                meanAbsoluteRgbDifference: Number((totalAbsoluteDifference / (probeWidth * probeHeight * 3)).toFixed(3)),
                edgeBandMeanAbsoluteRgbDifference: Number((edgeAbsoluteDifference / edgeChannelCount).toFixed(3)),
                centerMeanAbsoluteRgbDifference: Number((centerAbsoluteDifference / centerChannelCount).toFixed(3)),
                noOverscanNativeMs: Number(baseline.nativeRenderMs.toFixed(2)),
                overscanNativeMs: Number(overscan.nativeRenderMs.toFixed(2)),
                ok: true
              };
              comparisons.push(comparison);
              console.info('[OsmAnd Atlas Node-API probe] Overscan image comparison:', comparison);

              // Keep two representative pairs and their amplified difference maps for visual inspection.
              if (index === 4 || index === 8) {
                const stem = location.name.toLowerCase();
                writeBmp(path.join(comparisonDirectory, stem + '-no-overscan.bmp'), baseline.pixels);
                writeBmp(path.join(comparisonDirectory, stem + '-overscan.bmp'), overscan.pixels);
                writeBmp(path.join(comparisonDirectory, stem + '-difference-x4.bmp'), differenceImage);
              }
            } catch (error) {
              const failure = {
                index: index + 1,
                location: location.name,
                longitude: location.longitude,
                latitude: location.latitude,
                ok: false,
                error: error instanceof Error ? error.message : String(error)
              };
              comparisons.push(failure);
              console.error('[OsmAnd Atlas Node-API probe] Overscan comparison failed:', failure);
            }
          }

          console.info('[OsmAnd Atlas Node-API probe] Overscan comparison summary:', {
            renderPairCount: renderCount,
            successCount: comparisons.filter(result => result.ok === true).length,
            failureCount: comparisons.filter(result => result.ok === false).length,
            comparisonDirectory,
            comparisons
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