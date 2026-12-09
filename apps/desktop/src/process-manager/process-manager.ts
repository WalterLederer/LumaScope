import { app, BrowserWindow, IpcMainInvokeEvent, screen, shell } from 'electron';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import { promisify } from 'node:util';
import { ProcessMemorySnapshot, SystemPathMapping, formatOsDateTime } from 'internal-api';
import * as fs from 'node:fs/promises';
import { stat } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import App from '../app/app';
import { IpcHandler } from '../app/decorators/ipc-handler';
import { registerAppShutdownTask } from '../app/shutdown-tasks';
import { environment } from '../environments/environment';
import { migrateOfflineFileSettings, readAppSettings, updateAppSettingsSection } from '../settings/app-settings';

const execFileAsync = promisify(execFile);

type WindowsShellFilterType = 'files' | 'folders';
interface WindowsShellFilterEntry { key: string; label: string; application: string; selected: boolean; color?: string; }
interface WindowsShellFilterState { configured: boolean; entries: WindowsShellFilterEntry[]; }

export class ProcessManager {
  private windowsPreviewProcess: ChildProcessWithoutNullStreams | null = null;
  private windowsPreviewLines: Interface | null = null;
  private windowsPreviewErrorLines: Interface | null = null;
  private windowsPreviewReady: Promise<void> | null = null;
  private windowsPreviewResponse: ((available: boolean, restartRequired?: boolean) => void) | null = null;
  private windowsPreviewRequestQueue: Promise<void> = Promise.resolve();
  private windowsShellProcess: ChildProcessWithoutNullStreams | null = null;
  private windowsShellLines: Interface | null = null;
  private windowsShellErrorLines: Interface | null = null;
  private windowsShellReady: Promise<void> | null = null;
  private windowsShellResponse: ((error?: Error) => void) | null = null;
  private windowsShellInteractive: (() => void) | null = null;
  private windowsShellFilterUpdates = new Map<WindowsShellFilterType, WindowsShellFilterState>();
  private windowsShellFilterSave: Promise<void> = Promise.resolve();
  private windowsShellRequestQueue: Promise<void> = Promise.resolve();

  constructor() {
    registerAppShutdownTask('Windows helper processes', async () => {
      await Promise.all([this.stopWindowsPreviewHost(false), this.stopWindowsShellHost()]);
    });
  }

  private async ensureWindowsPreviewHost(): Promise<void> {
    if (process.platform !== 'win32') throw new Error('Windows Shell preview is only available on Windows.');
    if (this.windowsPreviewProcess && this.windowsPreviewProcess.exitCode === null && this.windowsPreviewReady) {
      await this.windowsPreviewReady;
      return;
    }

    const helperName = 'lumascope_windows_preview_handler.exe';
    const helperPath = app.isPackaged
      ? join(process.resourcesPath, 'windows-preview-handler', helperName)
      : join(process.cwd(), 'tools', 'windows-preview-handler', 'stage', helperName);
    if (!existsSync(helperPath)) {
      throw new Error('The Windows preview host is missing. Run npm run build:windows-preview-handler first.');
    }
    const mainWindow = App.mainWindow;
    if (!mainWindow || mainWindow.isDestroyed()) throw new Error('The main application window is not available.');
    const handle = mainWindow.getNativeWindowHandle().readBigUInt64LE(0).toString();
    const child = spawn(helperPath, [handle], { stdio: 'pipe', windowsHide: true });
    this.windowsPreviewProcess = child;
    const lines = createInterface({ input: child.stdout });
    this.windowsPreviewLines = lines;
    const errorLines = createInterface({ input: child.stderr });
    this.windowsPreviewErrorLines = errorLines;

    this.windowsPreviewReady = new Promise<void>((resolve, reject) => {
      let ready = false;
      const timeout = setTimeout(() => reject(new Error('The Windows preview host did not become ready within 10 seconds.')), 10000);
      const fail = (error: Error): void => {
        clearTimeout(timeout);
        reject(error);
      };
      lines.on('line', line => {
        if (line === 'READY') {
          ready = true;
          clearTimeout(timeout);
          resolve();
        } else if (line === 'PREVIEW\tOK' || line === 'PREVIEW\tNONE' || line === 'PREVIEW\tERROR') {
          this.windowsPreviewResponse?.(line === 'PREVIEW\tOK', line === 'PREVIEW\tERROR');
        }
      });
      child.once('error', error => fail(error));
      child.once('exit', (code, signal) => {
        clearTimeout(timeout);
        if (!ready) fail(new Error(`The Windows preview host exited before becoming ready (code ${code ?? 'unknown'}, signal ${signal ?? 'none'}).`));
        if (this.windowsPreviewProcess === child) {
          this.windowsPreviewProcess = null;
          this.windowsPreviewLines?.close();
          this.windowsPreviewLines = null;
          this.windowsPreviewErrorLines?.close();
          this.windowsPreviewErrorLines = null;
          this.windowsPreviewReady = null;
        }
        this.windowsPreviewResponse?.(false, false);
        if (code !== 0 && code !== null) console.warn(`[WindowsPreview] Host exited with code ${code} (signal ${signal ?? 'none'}).`);
      });
      errorLines.on('line', line => {
        const message = line.trim();
        if (!message) return;
        console.warn(`[WindowsPreview] ${message}`);
        const window = App.mainWindow;
        if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send('ProcessManager.windowsPreviewLog', message);
        }
      });
    });

    try {
      await this.windowsPreviewReady;
    } catch (error) {
      child.kill();
      throw error;
    }
  }

  private writeWindowsPreviewCommand(command: string): void {
    const child = this.windowsPreviewProcess;
    if (!child || child.exitCode !== null || !child.stdin.writable) {
      throw new Error('The Windows preview host is not running.');
    }
    child.stdin.write(`${command}\n`, 'utf8');
  }

  private toNativePreviewBounds(bounds: { x: number; y: number; width: number; height: number }): { x: number; y: number; width: number; height: number } {
    if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)
      || Math.abs(bounds.x) > 100000 || Math.abs(bounds.y) > 100000
      || bounds.width < 0 || bounds.height < 0 || bounds.width > 100000 || bounds.height > 100000) {
      throw new Error('Invalid Windows preview panel bounds.');
    }
    const mainWindow = App.mainWindow;
    if (!mainWindow || mainWindow.isDestroyed()) throw new Error('The main application window is not available.');
    const scale = screen.getDisplayMatching(mainWindow.getBounds()).scaleFactor;
    return {
      x: Math.round(bounds.x * scale),
      y: Math.round(bounds.y * scale),
      width: Math.round(bounds.width * scale),
      height: Math.round(bounds.height * scale)
    };
  }

  @IpcHandler({ name: 'ProcessManager.showWindowsPreview' })
  readonly showWindowsPreview = async (_: IpcMainInvokeEvent, filePath: string, bounds: { x: number; y: number; width: number; height: number }): Promise<boolean> => {
    if (typeof filePath !== 'string' || !isAbsolute(filePath)) throw new Error('An absolute file path is required for Windows preview.');
    const file = await stat(filePath);
    if (!file.isFile()) throw new Error('Windows preview requires a file.');
    const nativeBounds = this.toNativePreviewBounds(bounds);
    let restartRequired = false;
    const request = this.windowsPreviewRequestQueue.then(async () => {
      await this.ensureWindowsPreviewHost();
      return new Promise<boolean>((resolve, reject) => {
        this.writeWindowsPreviewCommand(`RESIZE\t${nativeBounds.x},${nativeBounds.y},${nativeBounds.width},${nativeBounds.height}`);
        const timeout = setTimeout(() => {
          this.windowsPreviewResponse = null;
          const child = this.windowsPreviewProcess;
          if (child) {
            this.windowsPreviewProcess = null;
            this.windowsPreviewLines?.close();
            this.windowsPreviewLines = null;
            this.windowsPreviewErrorLines?.close();
            this.windowsPreviewErrorLines = null;
            this.windowsPreviewReady = null;
            child.kill();
          }
          reject(new Error('The Windows preview handler did not respond within 10 seconds.'));
        }, 10000);
        this.windowsPreviewResponse = (available, shouldRestart = false) => {
          clearTimeout(timeout);
          this.windowsPreviewResponse = null;
          restartRequired = shouldRestart;
          resolve(available);
        };
        try {
          this.writeWindowsPreviewCommand(`PREVIEW\t${filePath}`);
        } catch (error) {
          clearTimeout(timeout);
          this.windowsPreviewResponse = null;
          reject(error);
        }
      });
    });
    this.windowsPreviewRequestQueue = request.then(async () => {
      // A registered handler that failed to initialize or render may leave
      // its COM state unusable. Restart the isolated host only for that case;
      // files without a registered preview handler keep the host alive.
      if (restartRequired) await this.stopWindowsPreviewHost(false);
    }, () => undefined);
    return request;
  };

  @IpcHandler({ name: 'ProcessManager.resizeWindowsPreview' })
  readonly resizeWindowsPreview = async (_: IpcMainInvokeEvent, bounds: { x: number; y: number; width: number; height: number }): Promise<void> => {
    if (!this.windowsPreviewProcess) return;
    const nativeBounds = this.toNativePreviewBounds(bounds);
    const request = this.windowsPreviewRequestQueue.then(() => {
      if (this.windowsPreviewProcess) this.writeWindowsPreviewCommand(`RESIZE\t${nativeBounds.x},${nativeBounds.y},${nativeBounds.width},${nativeBounds.height}`);
    });
    this.windowsPreviewRequestQueue = request.then(() => undefined, () => undefined);
    await request;
  };

  @IpcHandler({ name: 'ProcessManager.hideWindowsPreview' })
  readonly hideWindowsPreview = async (): Promise<void> => {
    const request = this.windowsPreviewRequestQueue.then(() => {
      if (this.windowsPreviewProcess) this.writeWindowsPreviewCommand('HIDE');
    });
    this.windowsPreviewRequestQueue = request.then(() => undefined, () => undefined);
    await request;
  };

  @IpcHandler({ name: 'ProcessManager.stopWindowsPreview' })
  readonly stopWindowsPreview = async (): Promise<void> => {
    await this.stopWindowsPreviewHost();
  };

  private async stopWindowsPreviewHost(waitForQueue = true): Promise<void> {
    if (waitForQueue) await this.windowsPreviewRequestQueue.catch(() => undefined);
    const child = this.windowsPreviewProcess;
    if (!child) return;
    this.windowsPreviewResponse?.(false);
    this.windowsPreviewResponse = null;
    try {
      if (child.exitCode === null && child.stdin.writable) child.stdin.write('STOP\n', 'utf8');
    } catch { /* The process may already be exiting. */ }
    await new Promise<void>(resolve => {
      if (child.exitCode !== null) return resolve();
      const timeout = setTimeout(() => {
        if (child.exitCode === null) child.kill();
        resolve();
      }, 1500);
      child.once('exit', () => {
        clearTimeout(timeout);
        resolve();
      });
    });
    if (this.windowsPreviewProcess === child) {
      this.windowsPreviewProcess = null;
      this.windowsPreviewLines?.close();
      this.windowsPreviewLines = null;
      this.windowsPreviewErrorLines?.close();
      this.windowsPreviewErrorLines = null;
      this.windowsPreviewReady = null;
    }
  }
  @IpcHandler({ name: 'ProcessManager.getProcessMemoryUsage' })
  readonly getProcessMemoryUsage = async (): Promise<ProcessMemorySnapshot> => {
    const processes: ProcessMemorySnapshot['processes'] = [];
    const knownHelpers = new Map<string, string>([
      ['osmand_render_helper', 'OsmAnd Helper'],
      ['osmand_render_helper.exe', 'OsmAnd Helper'],
      ['osmand_atlas_render_helper', 'OsmAnd Atlas Helper'],
      ['osmand_atlas_render_helper.exe', 'OsmAnd Atlas Helper'],
      ['lumascope_windows_preview_handler.exe', 'Windows Preview Host'],
      ['lumascope_windows_shell_context_menu.exe', 'Windows Shell Host']
    ]);
    try {
      if (process.platform === 'win32') {
        const windowLabels = new Map<number, string[]>();
        for (const window of BrowserWindow.getAllWindows()) {
          if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
          const pid = window.webContents.getOSProcessId();
          const labels = windowLabels.get(pid) ?? [];
          labels.push(window.getTitle().trim() || 'Untitled window');
          windowLabels.set(pid, labels);
        }
        const typeLabels: Record<string, string> = {
          Browser: 'Main', Tab: 'Renderer', Utility: 'Utility', GPU: 'GPU',
          Plugin: 'Plugin', Worker: 'Worker', SandboxHelper: 'Sandbox helper', Unknown: 'Unknown'
        };
        for (const metric of app.getAppMetrics()) {
          const type = String(metric.type ?? 'Unknown');
          const processType = typeLabels[type] ?? type;
          const labels = windowLabels.get(metric.pid) ?? [];
          const isMain = metric.pid === process.pid;
          processes.push({
            name: isMain ? 'LumaScope (Main)' : 'LumaScope (' + processType + ')',
            pid: metric.pid,
            kind: isMain ? 'main' : 'app',
            processType,
            serviceName: 'serviceName' in metric && typeof metric.serviceName === 'string' ? metric.serviceName : null,
            webContentsId: null,
            windowLabel: labels.length ? [...new Set(labels)].join(', ') : (type === 'Tab' ? 'Unassigned renderer' : null),
            workingSetBytes: metric.memory.workingSetSize * 1024,
            privateBytes: metric.memory.privateBytes * 1024
          });
        }
        // Native helper processes are not included in Electron app metrics.
        const { stdout } = await execFileAsync('tasklist.exe', ['/FO', 'CSV', '/NH'], {
          windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024
        });
        for (const line of stdout.split(/\r?\n/)) {
          const fields = [...line.matchAll(/"((?:[^"]|"")*)"/g)].map(match => match[1].replace(/""/g, '"'));
          if (fields.length < 5) continue;
          const helperName = knownHelpers.get(fields[0].toLowerCase());
          if (!helperName) continue;
          const pid = Number(fields[1].replace(/,/g, ''));
          const memoryKb = Number(fields[4].replace(/[^0-9]/g, ''));
          if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isFinite(memoryKb)) continue;
          processes.push({
            name: helperName, pid, kind: 'helper', processType: 'Native helper',
            serviceName: null, webContentsId: null, windowLabel: null,
            workingSetBytes: memoryKb * 1024, privateBytes: null
          });
        }
      } else if (process.platform === 'linux') {
        const entries = await fs.readdir('/proc', { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
          const pid = Number(entry.name);
          try {
            const name = (await fs.readFile('/proc/' + entry.name + '/comm', 'utf8')).trim();
            const helperName = knownHelpers.get(name.toLowerCase());
            if (!helperName && name.toLowerCase() !== app.getName().toLowerCase()) continue;
            let workingSetBytes: number | null = null;
            let privateBytes: number | null = null;
            try {
              const rollup = await fs.readFile('/proc/' + entry.name + '/smaps_rollup', 'utf8');
              const rssMatch = /^Rss:\s+(\d+)\s+kB$/m.exec(rollup);
              if (rssMatch) workingSetBytes = Number(rssMatch[1]) * 1024;
              const privateKb = [...rollup.matchAll(/^Private_(?:Clean|Dirty|Hugetlb):\s+(\d+)\s+kB$/gm)]
                .reduce((total, match) => total + Number(match[1]), 0);
              privateBytes = privateKb * 1024;
            } catch { /* smaps_rollup may be restricted; use statm below. */ }
            if (workingSetBytes === null) {
              const statm = (await fs.readFile('/proc/' + entry.name + '/statm', 'utf8')).trim().split(/\s+/);
              const residentPages = Number(statm[1]);
              if (!Number.isFinite(residentPages)) continue;
              workingSetBytes = residentPages * 4096;
            }
            processes.push({
              name: helperName ?? (pid === process.pid ? 'LumaScope (Main)' : 'LumaScope (Process)'),
              pid, kind: helperName ? 'helper' : (pid === process.pid ? 'main' : 'app'),
              processType: helperName ? 'Native helper' : null, serviceName: null,
              webContentsId: null, windowLabel: null, workingSetBytes, privateBytes
            });
          } catch { /* Process may exit while the snapshot is collected. */ }
        }
      } else if (process.platform === 'darwin') {
        const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,rss=,comm='], {
          timeout: 5000, maxBuffer: 4 * 1024 * 1024
        });
        for (const line of stdout.split(/\r?\n/)) {
          const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
          if (!match) continue;
          const pid = Number(match[1]);
          const executable = match[3].split('/').pop() ?? match[3];
          const helperName = knownHelpers.get(executable.toLowerCase());
          if (!helperName && executable.toLowerCase() !== app.getName().toLowerCase()) continue;
          processes.push({
            name: helperName ?? (pid === process.pid ? 'LumaScope (Main)' : 'LumaScope (Process)'),
            pid, kind: helperName ? 'helper' : (pid === process.pid ? 'main' : 'app'),
            processType: helperName ? 'Native helper' : null, serviceName: null,
            webContentsId: null, windowLabel: null, workingSetBytes: Number(match[2]) * 1024,
            privateBytes: null
          });
        }
      }
      processes.sort((a, b) => {
        const order = { main: 0, app: 1, helper: 2 };
        return order[a.kind] - order[b.kind] || b.workingSetBytes - a.workingSetBytes;
      });
      return { processes, error: null };
    } catch (error) {
      return { processes, error: error instanceof Error ? error.message : String(error) };
    }
  };

  @IpcHandler({ name: 'ProcessManager.getAppSettings' })
  readonly getAppSettings = async (): Promise<Record<string, unknown>> => {
    await migrateOfflineFileSettings();
    return readAppSettings();
  };

  @IpcHandler({ name: 'ProcessManager.setAppSettingsSection' })
  readonly setAppSettingsSection = async (_: IpcMainInvokeEvent, section: string, values: Record<string, unknown>): Promise<void> => {
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('Settings values must be an object.');
    await updateAppSettingsSection(section, values);
    if (section === 'preferences') {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed() && !window.webContents.isDestroyed() && window.webContents !== _.sender) {
          window.webContents.send('ProcessManager.appSettingsChanged', section, values);
        }
      }
    }
  };

  @IpcHandler({ name: 'MapWindow.getZoom' })
  readonly getMapZoom = async (): Promise<number> => {
    const mapWindow = readAppSettings().mapWindow as Record<string, unknown> | undefined;
    let zoom = mapWindow?.zoom;
    if (typeof zoom !== 'number' || !Number.isFinite(zoom)) {
      // One-time compatibility read for installations using the former file.
      try {
        const legacyPath = join(app.getPath('userData'), 'map-window-settings.json');
        if (existsSync(legacyPath)) {
          const legacy = JSON.parse(readFileSync(legacyPath, 'utf8')) as { zoom?: unknown };
          zoom = legacy.zoom;
          if (typeof zoom === 'number' && Number.isFinite(zoom)) {
            await updateAppSettingsSection('mapWindow', { zoom: Math.max(1, Math.min(20, Math.round(zoom))) });
          }
        }
      } catch (error) {
        console.warn('[MapWindow] Could not migrate legacy zoom setting:', error);
      }
    }
    return typeof zoom === 'number' && Number.isFinite(zoom)
      ? Math.max(1, Math.min(20, Math.round(zoom))) : 13;
  };

  @IpcHandler({ name: 'MapWindow.setZoom' })
  readonly setMapZoom = async (_: IpcMainInvokeEvent, value: number): Promise<void> => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    await updateAppSettingsSection('mapWindow', { zoom: Math.max(1, Math.min(20, Math.round(value))) });
  };

  @IpcHandler({ name: 'ProcessManager.getFileTypeIcon' })
  readonly getFileTypeIcon = async (_: IpcMainInvokeEvent, filePath: string): Promise<string | null> => {
    if (typeof filePath !== 'string' || !filePath.trim()) return null;
    try {
      const icon = await app.getFileIcon(filePath, { size: 'large' });
      return icon.isEmpty() ? null : icon.toDataURL();
    } catch {
      return null;
    }
  };

  @IpcHandler({ name: 'ProcessManager.getAppVersion' })
  readonly getAppVersion = async (): Promise<string> => {
    try {
      const { mtime } = await stat(process.execPath);
      return `${environment.version} ${formatOsDateTime(mtime)}`;
    } catch (_) {
      return environment.version;
    }
  };

  @IpcHandler({ name: 'ProcessManager.quit' })
  readonly quit = async (_: IpcMainInvokeEvent, code: number): Promise<void> => app.exit(code);

  @IpcHandler({ name: 'ProcessManager.setWindowTitle' })
  readonly setWindowTitle = async (_: IpcMainInvokeEvent, suffix: string): Promise<void> => {
    App.mainWindow?.setTitle(App.windowTitle(suffix));
  };

  @IpcHandler({ name: 'ProcessManager.isPackaged' })
  readonly isPackaged = async (): Promise<boolean> => {
    console.log('[ProcessManager.isPackaged] Handler START');
    const result = App.application.isPackaged;
    console.log('[ProcessManager.isPackaged] Handler DONE', result);
    return result;
  };

  @IpcHandler({ name: 'ProcessManager.getDevToolsOpen' })
  readonly getDevToolsOpen = async (): Promise<boolean> => App.startupConfig.devToolsOpen();

  @IpcHandler({ name: 'ProcessManager.setDevToolsOpen' })
  readonly setDevToolsOpen = async (_: IpcMainInvokeEvent, open: boolean): Promise<void> => {
    await App.setDevToolsOpen(open === true);
  };

  @IpcHandler({ name: 'ProcessManager.openExternal' })
  readonly openExternal = async (_: IpcMainInvokeEvent, url: string): Promise<void> => {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') throw new Error('Only HTTPS URLs can be opened externally.');
    await shell.openExternal(parsed.toString());
  };

  @IpcHandler({ name: 'ProcessManager.openPath' })
  readonly openPath = async (_: IpcMainInvokeEvent, filePath: string): Promise<string> => shell.openPath(filePath);

  private decodeWindowsShellHex(value: string): string {
    if (!value || value.length % 4 !== 0 || !/^[0-9a-f]+$/i.test(value)) return '';
    let decoded = '';
    for (let index = 0; index < value.length; index += 4) decoded += String.fromCharCode(Number.parseInt(value.slice(index, index + 4), 16));
    return decoded;
  }

  private encodeWindowsShellHex(value: string): string {
    let encoded = '';
    for (let index = 0; index < value.length; index++) encoded += value.charCodeAt(index).toString(16).padStart(4, '0');
    return encoded;
  }

  private async getWindowsShellFilter(type: WindowsShellFilterType): Promise<{ configured: boolean; selectedKeys: string[]; colors: Record<string, string>; orderedKeys: string[] }> {
    const settings = readAppSettings();
    const contextMenu = settings['windowsContextMenu'] as Record<string, unknown> | undefined;
    const stored = contextMenu?.[type] as WindowsShellFilterState | undefined;
    if (stored && typeof stored.configured === 'boolean' && Array.isArray(stored.entries)) {
      return {
        configured: stored.configured,
        selectedKeys: stored.entries.filter(entry => entry?.selected === true && typeof entry.key === 'string').map(entry => entry.key),
        colors: Object.fromEntries(stored.entries.filter(entry => typeof entry?.color === 'string' && /^#[0-9a-f]{6}$/i.test(entry.color)).map(entry => [entry.key, entry.color!.slice(1)])),
        orderedKeys: stored.entries.filter(entry => typeof entry?.key === 'string').map(entry => entry.key)
      };
    }
    const legacyPath = join(app.getPath('appData'), 'LumaScope',
      type === 'folders' ? 'windows-folder-context-menu-filter.txt' : 'windows-file-context-menu-filter.txt');
    try {
      const content = await fs.readFile(legacyPath, 'utf8');
      const selectedKeys = content.split(/\r?\n/).map(line => this.decodeWindowsShellHex(line.trim())).filter(Boolean);
      return { configured: true, selectedKeys, colors: {}, orderedKeys: [] };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[WindowsShellContextMenu] Could not read legacy filter:', error);
      return { configured: false, selectedKeys: [], colors: {}, orderedKeys: [] };
    }
  }

  private async ensureWindowsShellHost(): Promise<void> {
    if (process.platform !== 'win32') throw new Error('Windows Shell context menus are only available on Windows.');
    if (this.windowsShellProcess && this.windowsShellProcess.exitCode === null && this.windowsShellReady) {
      await this.windowsShellReady;
      return;
    }
    const helperName = 'lumascope_windows_shell_context_menu.exe';
    const helperPath = app.isPackaged
      ? join(process.resourcesPath, 'windows-shell-context-menu', helperName)
      : join(process.cwd(), 'tools', 'windows-shell-context-menu', 'stage', helperName);
    if (!existsSync(helperPath)) {
      throw new Error('The Windows Shell context-menu host is missing. Run tools/windows-shell-context-menu/build.ps1 first.');
    }
    const mainWindow = App.mainWindow;
    if (!mainWindow || mainWindow.isDestroyed()) throw new Error('The main application window is not available.');
    const ownerHandle = mainWindow.getNativeWindowHandle().readBigUInt64LE(0).toString();
    const child = spawn(helperPath, [ownerHandle], { stdio: 'pipe', windowsHide: true });
    this.windowsShellProcess = child;
    const lines = createInterface({ input: child.stdout });
    const errorLines = createInterface({ input: child.stderr });
    this.windowsShellLines = lines;
    this.windowsShellErrorLines = errorLines;
    this.windowsShellReady = new Promise<void>((resolve, reject) => {
      let ready = false;
      const timeout = setTimeout(() => reject(new Error('The Windows Shell host did not become ready within 10 seconds.')), 10000);
      lines.on('line', line => {
        if (line === 'READY') {
          ready = true;
          clearTimeout(timeout);
          resolve();
        } else if (line === 'INTERACTIVE') {
          this.windowsShellInteractive?.();
        } else if (line.startsWith('ACTION\t')) {
          const encodedPath = line.slice('ACTION\t'.length);
          if (/^(?:[0-9a-f]{4})+$/i.test(encodedPath)) {
            const filePath = Buffer.from(encodedPath, 'hex').toString('utf16le');
            const window = App.mainWindow;
            if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
              window.webContents.send('ProcessManager.windowsContextMenuAction', filePath);
            }
          }
        } else if (line.startsWith('FILTER\t')) {
          const fields = line.split('\t');
          const type = fields[1] as WindowsShellFilterType;
          if ((type === 'files' || type === 'folders') && fields.length >= 7) {
            const state: WindowsShellFilterState = this.windowsShellFilterUpdates.get(type) ?? { configured: fields[2] === '1', entries: [] };
            state.configured = fields[2] === '1';
            state.entries.push({
              key: this.decodeWindowsShellHex(fields[3]),
              label: this.decodeWindowsShellHex(fields[4]),
              application: this.decodeWindowsShellHex(fields[5]),
              selected: fields[6] === '1',
              ...(fields[7] && /^([0-9a-f]{6})$/i.test(fields[7]) ? { color: '#' + fields[7] } : {})
            });
            this.windowsShellFilterUpdates.set(type, state);
          }
        } else if (line.startsWith('FILTER_DONE\t')) {
          const type = line.slice('FILTER_DONE\t'.length) as WindowsShellFilterType;
          if (type === 'files' || type === 'folders') {
            const state = this.windowsShellFilterUpdates.get(type) ?? { configured: true, entries: [] };
            this.windowsShellFilterUpdates.delete(type);
            // Persist a snapshot of the complete editor result. Keep failures on the
            // queue so RESULT handling can report them instead of silently accepting
            // a configuration that was never written to disk.
            const snapshot: WindowsShellFilterState = {
              configured: state.configured,
              entries: state.entries.map(entry => ({ ...entry }))
            };
            this.windowsShellFilterSave = this.windowsShellFilterSave.catch(() => undefined).then(async () => {
              const settings = readAppSettings();
              const current = settings['windowsContextMenu'] && typeof settings['windowsContextMenu'] === 'object'
                ? settings['windowsContextMenu'] as Record<string, unknown> : {};
              await updateAppSettingsSection('root', {
                windowsContextMenu: { ...current, [type]: snapshot }
              });
              const legacyPath = join(app.getPath('appData'), 'LumaScope',
                type === 'folders' ? 'windows-folder-context-menu-filter.txt' : 'windows-file-context-menu-filter.txt');
              await fs.unlink(legacyPath).catch(() => undefined);
              console.info('[WindowsShellContextMenu] Persisted ' + snapshot.entries.length + ' ' + type
                + ' context-menu entries (' + snapshot.entries.filter(entry => entry.selected).length + ' visible).');
            }).catch(error => {
              console.error('[WindowsShellContextMenu] FAILED to persist ' + type + ' context-menu settings:', error);
              throw error;
            });
          }
        } else if (line === 'RESULT\t0') {
          // FILTER_DONE is emitted before RESULT. Wait until the config transaction
          // completes so a successful editor close cannot mask a failed disk write.
          const response = this.windowsShellResponse;
          void this.windowsShellFilterSave.then(() => {
            response?.();
          }, error => {
            response?.(new Error('The context-menu settings could not be saved: '
              + (error instanceof Error ? error.message : String(error))));
          }).finally(() => {
            if (this.windowsShellResponse === response) this.windowsShellResponse = null;
          });
        } else if (line.startsWith('RESULT\t')) {
          this.windowsShellResponse?.(new Error(line.slice(7) || 'The Shell host request failed.'));
          this.windowsShellResponse = null;
        }
      });
      const fail = (error: Error): void => {
        clearTimeout(timeout);
        reject(error);
      };
      child.once('error', fail);
      child.once('exit', (code, signal) => {
        clearTimeout(timeout);
        if (!ready) fail(new Error(`The Windows Shell host exited before becoming ready (code ${code ?? 'unknown'}, signal ${signal ?? 'none'}).`));
        this.windowsShellResponse?.(new Error('The Windows Shell host exited (code ' + (code ?? 'unknown') + ', signal ' + (signal ?? 'none') + ').'));
        this.windowsShellResponse = null;
        this.windowsShellInteractive?.();
        this.windowsShellInteractive = null;
        if (this.windowsShellProcess === child) {
          this.windowsShellProcess = null;
          this.windowsShellLines?.close();
          this.windowsShellLines = null;
          this.windowsShellErrorLines?.close();
          this.windowsShellErrorLines = null;
          this.windowsShellReady = null;
        }
      });
      errorLines.on('line', line => {
        const message = line.trim();
        if (!message) return;
        console.info(`[WindowsShellContextMenu] ${message}`);
        const window = App.mainWindow;
        if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send('ProcessManager.windowsContextMenuLog', message);
        }
      });
    });
    try {
      await this.windowsShellReady;
    } catch (error) {
      child.kill();
      throw error;
    }
  }

  private writeWindowsShellCommand(command: string): void {
    const child = this.windowsShellProcess;
    if (!child || child.exitCode !== null || !child.stdin.writable) {
      throw new Error('The Windows Shell host is not running.');
    }
    child.stdin.write(command + '\n', 'utf8');
  }

  private async stopWindowsShellHost(): Promise<void> {
    const child = this.windowsShellProcess;
    if (!child) return;
    this.windowsShellResponse?.(new Error('The Windows Shell host is shutting down.'));
    this.windowsShellResponse = null;
    this.windowsShellInteractive?.();
    this.windowsShellInteractive = null;
    try {
      if (child.exitCode === null && child.stdin.writable) child.stdin.write('STOP\n', 'utf8');
    } catch { /* The host may already be exiting. */ }
    await new Promise<void>(resolve => {
      if (child.exitCode !== null) return resolve();
      const timeout = setTimeout(() => {
        if (child.exitCode === null) child.kill();
        resolve();
      }, 1500);
      child.once('exit', () => { clearTimeout(timeout); resolve(); });
    });
    if (this.windowsShellProcess === child) {
      this.windowsShellProcess = null;
      this.windowsShellLines?.close();
      this.windowsShellLines = null;
      this.windowsShellErrorLines?.close();
      this.windowsShellErrorLines = null;
      this.windowsShellReady = null;
    }
  }

  @IpcHandler({ name: 'ProcessManager.showWindowsContextMenu' })
  readonly showWindowsContextMenu = async (_: IpcMainInvokeEvent, filePath: string, screenX: number, screenY: number): Promise<void> => {
    const requestStarted = performance.now();
    const logRequestStage = (stage: string, started: number): void => {
      console.info('[WindowsShellContextMenu] Timing ' + stage + '=' + (performance.now() - started).toFixed(1) + ' ms; total=' + (performance.now() - requestStarted).toFixed(1) + ' ms.');
    };
    console.info('[WindowsShellContextMenu] Timing IPC handler entered.');
    if (process.platform !== 'win32') throw new Error('The Windows Shell context menu is only available on Windows.');
    if (typeof filePath !== 'string' || !filePath.trim()) throw new Error('A file path is required.');
    if (!Number.isFinite(screenX) || !Number.isFinite(screenY)) throw new Error('A valid screen position is required.');
    const statStarted = performance.now();
    const file = await stat(filePath);
    logRequestStage('stat', statStarted);
    if (!file.isFile() && !file.isDirectory()) throw new Error('The Windows Shell context menu requires a file or folder.');
    const mainWindow = App.mainWindow;
    if (!mainWindow || mainWindow.isDestroyed()) throw new Error('The main application window is not available.');
    const coordinateStarted = performance.now();
    const point = screen.dipToScreenPoint({ x: Math.round(screenX), y: Math.round(screenY) });
    logRequestStage('coordinate conversion', coordinateStarted);
    const pathHex = Buffer.from(filePath, 'utf16le').toString('hex');
    const filterType: WindowsShellFilterType = file.isDirectory() ? 'folders' : 'files';
    const queuedAt = performance.now();
    const request = this.windowsShellRequestQueue.then(async () => {
      logRequestStage('queue wait', queuedAt);
      const hostStarted = performance.now();
      await this.ensureWindowsShellHost();
      logRequestStage('ensure host', hostStarted);
      // A filter edit is acknowledged by the native host before its asynchronous
      // config write necessarily completes. Serialize the next menu read after that write.
      const filterSaveStarted = performance.now();
      await this.windowsShellFilterSave;
      logRequestStage('filter-save wait', filterSaveStarted);
      const filterStarted = performance.now();
      const filter = await this.getWindowsShellFilter(filterType);
      logRequestStage('read filter', filterStarted);
      this.windowsShellFilterUpdates.delete(filterType);
      const selectedKeysHex = filter.selectedKeys.map(key => this.encodeWindowsShellHex(key)).join(',');
      const colorsHex = Object.entries(filter.colors).map(([key, color]) => this.encodeWindowsShellHex(key) + ':' + color).join(',');
      const orderedKeysHex = filter.orderedKeys.map(key => this.encodeWindowsShellHex(key)).join(',');
      return new Promise<void>((resolve, reject) => {
        // Keep the watchdog only until the native popup is ready. User selection
        // may legitimately take longer than 30 seconds.
        const timeout = setTimeout(() => {
          this.windowsShellResponse = null;
          this.windowsShellInteractive = null;
          const stalledHost = this.windowsShellProcess;
          console.error('[WindowsShellContextMenu] Shell host did not reach its interactive menu within 30 seconds; terminating the stalled host so the next request can start a fresh STA process.');
          if (stalledHost) {
            // QueryContextMenu and shell-extension COM calls are synchronous.
            // If an extension hangs there, the STA thread cannot process another
            // request; discard the process rather than leaving a permanently
            // wedged persistent host behind.
            if (this.windowsShellProcess === stalledHost) {
              this.windowsShellProcess = null;
              this.windowsShellLines?.close();
              this.windowsShellLines = null;
              this.windowsShellErrorLines?.close();
              this.windowsShellErrorLines = null;
              this.windowsShellReady = null;
            }
            try { stalledHost.kill(); } catch { /* It may already have exited. */ }
          }
          reject(new Error('A Windows Shell extension did not open its context menu within 30 seconds. The stalled host was restarted; try again.'));
        }, 30000);
        this.windowsShellInteractive = () => clearTimeout(timeout);
        this.windowsShellResponse = error => {
          logRequestStage('native response', requestStarted);
          clearTimeout(timeout);
          this.windowsShellInteractive = null;
          this.windowsShellResponse = null;
          if (error) reject(error);
          else resolve();
        };
        try {
          console.info('[WindowsShellContextMenu] Timing sending SHOW; total=' + (performance.now() - requestStarted).toFixed(1) + ' ms; path=' + filePath);
          this.writeWindowsShellCommand('SHOW\t' + point.x + '\t' + point.y + '\t' + pathHex + '\t' + (filter.configured ? '1' : '0') + '\t' + selectedKeysHex + '\t' + colorsHex + '\t' + orderedKeysHex);
        } catch (error) {
          clearTimeout(timeout);
          this.windowsShellInteractive = null;
          this.windowsShellResponse = null;
          reject(error);
        }
      });
    });
    this.windowsShellRequestQueue = request.then(() => undefined, () => undefined);
    await request;
  };

  @IpcHandler({ name: 'ProcessManager.openWith' })
  readonly openWith = async (_: IpcMainInvokeEvent, filePath: string): Promise<void> => {
    if (process.platform === 'win32') {
      await execFileAsync('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', filePath], { windowsHide: true });
      return;
    }
    const error = await shell.openPath(filePath);
    if (error) throw new Error(error);
  };

  @IpcHandler({ name: 'ProcessManager.openConfigFile' })
  readonly openConfigFile = async (): Promise<string> => shell.openPath(App.startupConfig.configPath());

  @IpcHandler({ name: 'ProcessManager.openConfigFolder' })
  readonly openConfigFolder = async (): Promise<string> => shell.openPath(dirname(App.startupConfig.configPath()));

  @IpcHandler({ name: 'ProcessManager.getAppEnvironmentVariables' })
  readonly getAppEnvironmentVariables = async (): Promise<Array<{ name: string; value: string }>> => {
    const explicitlyRelevant = new Set([
      'APPDATA', 'LOCALAPPDATA', 'ELECTRON_CACHE', 'JAVA_HOME',
      'PATH', 'TEMP', 'TMP'
    ]);
    const relevantPrefixes = ['LUMASCOPE_', 'OSMAND_', 'IPHOTO_', 'ELECTRON_', 'NODE_', 'QT_', 'VIPS_', 'OMP_', 'VALHALLA_'];
    return Object.entries(process.env)
      .filter(([name, value]) => {
        if (value === undefined) return false;
        const normalizedName = name.toUpperCase();
        return explicitlyRelevant.has(normalizedName)
          || relevantPrefixes.some(prefix => normalizedName.startsWith(prefix));
      })
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) => {
        const normalizedName = name.toUpperCase();
        return {
          name,
          value: /KEY|TOKEN|PASSWORD|SECRET|CREDENTIAL/i.test(normalizedName)
            ? '<redacted>'
            : normalizedName === 'PATH'
              ? '<set>'
              : value ?? ''
        };
      });
  };

  @IpcHandler({ name: 'ProcessManager.getSystemLocale' })
  readonly getSystemLocale = async (): Promise<string> => app.getSystemLocale();

  @IpcHandler({ name: 'ProcessManager.getPlatform' })
  readonly getPlatform = async (): Promise<string> => process.platform;

  @IpcHandler({ name: 'ProcessManager.argv' })
  readonly argv = async () => yargs(hideBin(process.argv)).parse();

  @IpcHandler({ name: 'ProcessManager.getSystemPaths' })
  readonly getSystemPaths = async (): Promise<SystemPathMapping> => {
    const getPath = (name: Parameters<typeof app.getPath>[0]): string => {
      try {
        return App.application.getPath(name);
      } catch (_) {
        return '';
      }
    };

    return {
      home: getPath('home'),
      appData: getPath('appData'),
      userData: getPath('userData'),
      temp: getPath('temp'),
      exe: getPath('exe'),
      desktop: getPath('desktop'),
      documents: getPath('documents'),
      downloads: getPath('downloads'),
      music: getPath('music'),
      pictures: getPath('pictures'),
      videos: getPath('videos'),
      recent: getPath('recent'),
      appConfig: App.startupConfig.configPath()
    };
  };
}
