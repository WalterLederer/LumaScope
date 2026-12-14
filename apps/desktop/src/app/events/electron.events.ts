import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, IpcMainInvokeEvent, nativeImage, screen, shell } from 'electron';
import { encodeExr, init as initExr } from 'exrs';
import { CaptureFormat, CapturePreview, CaptureResult, CaptureSources, CaptureTarget, FileListing, supportedFileExtensions, formatOsDateTime } from 'internal-api';
import Vips from 'wasm-vips';
import { execFile } from 'node:child_process';
import * as inspector from 'node:inspector';
import koffi from 'koffi';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Injector } from '../../injector/injector';
import App from '../app';
import { IpcRegistry } from '../decorators/ipc-registry';
import { captureLoupeFrame, releaseLoupeFrame, sampleLoupeRectangle, sampleLoupeRegion } from '../loupe-capture';
import { DxgiLoupeHost } from '../dxgi-loupe-host';
import { captureDxgiLoupeRegion, captureDxgiLoupeRegionSdr, captureDxgiRegion } from '../dxgi-capture-host';
import { MapsforgeManager } from '../../mapsforge/mapsforge-manager';

let exrInitPromise: Promise<void> | undefined;
let vipsInitPromise: Promise<typeof Vips> | undefined;

interface ExternalProcessCall {
  id: number;
  timestamp: number;
  programName: string;
  commandLine: string;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
}

const externalProcessCalls: ExternalProcessCall[] = [];
let nextExternalProcessCallId = 1;

const publishExternalProcessCall = (call: ExternalProcessCall): void => {
  externalProcessCalls.push(call);
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send('Profiling.externalProcessCall', call);
    }
  }
};

const runExternalProcess = async (
  command: string,
  args: readonly string[],
  options: { encoding?: BufferEncoding; windowsHide?: boolean; timeout?: number; env?: NodeJS.ProcessEnv; maxBuffer?: number }
): Promise<void> => {
  const commandLine = [command, ...args].map(value => JSON.stringify(value)).join(' ');
  const startedAt = Date.now();
  const timestamp = startedAt;
  const programName = path.basename(command);

  await new Promise<void>((resolve, reject) => {
    execFile(command, [...args], { ...options, encoding: 'utf8' }, (error, stdout, stderr) => {
      const processError = error as (NodeJS.ErrnoException & {
        code?: string | number;
        signal?: NodeJS.Signals | null;
        status?: number | null;
        killed?: boolean;
      }) | null;
      const durationMs = Date.now() - startedAt;
      const call: ExternalProcessCall = {
        id: nextExternalProcessCallId++,
        timestamp,
        programName,
        commandLine,
        durationMs,
        exitCode: processError
          ? (typeof processError.code === 'number' ? processError.code : processError.status ?? null)
          : 0,
        signal: processError?.signal ?? null
      };
      publishExternalProcessCall(call);
      if (error) {
        Object.assign(error, { stdout, stderr });
        const errorMessage = error instanceof Error ? error.message : String(error);
        console.error(`[ExternalProcess] EXIT ${programName} code=${call.exitCode ?? 'unknown'} signal=${call.signal ?? 'none'} duration=${durationMs}ms: ${errorMessage}`);
        reject(error);
      } else {
        resolve();
      }
    });
  });
};

const halfToFloat = (half: number): number => {
  const sign = (half & 0x8000) !== 0 ? -1 : 1;
  const exponent = (half >> 10) & 0x1f;
  const fraction = half & 0x03ff;
  if (exponent === 0) {
    return fraction === 0 ? sign * 0 : sign * 2 ** -14 * (fraction / 1024);
  }
  if (exponent === 0x1f) {
    return fraction === 0 ? sign * Infinity : NaN;
  }
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
};


interface CapturedHdrFrame {
  targetKey: string;
  width: number;
  height: number;
  buffer: Buffer;
  pixelFormat?: 'rgba16f' | 'bgra8';
  sourceDetails?: string;
  selectionAction?: 'copy-sdr' | 'save-hdr';
}

let cachedHdrFrame: CapturedHdrFrame | null = null;
let pendingRectangleFeedbackBounds: Electron.Rectangle | null = null;
let pendingRectangleSelectionCleanup: (() => void) | null = null;
let rectangleFeedbackWindow: Electron.BrowserWindow | null = null;

const captureTargetKey = (target: CaptureTarget, ownerWindow?: Electron.BrowserWindow | null): string =>
  target.kind === 'monitor'
    ? `monitor:${target.index}`
    : target.kind === 'window'
      ? `window:${target.handle}`
      : target.kind === 'rectangle'
        ? 'rectangle'
        : target.includeAppWindows ? `top-window:include-app:${ownerWindow?.id ?? 'default'}` : 'top-window';

interface Win32Rect {
  Left: number;
  Top: number;
  Right: number;
  Bottom: number;
}

interface Win32MonitorInfoEx {
  cbSize: number;
  rcMonitor: Win32Rect;
  rcWork: Win32Rect;
  dwFlags: number;
  szDevice: string;
}

interface Win32NativeApi {
  Rect: ReturnType<typeof koffi.struct>;
  MonitorInfoEx: ReturnType<typeof koffi.struct>;
  PathInfo: ReturnType<typeof koffi.struct>;
  SourceName: ReturnType<typeof koffi.struct>;
  AdvancedColorInfo: ReturnType<typeof koffi.struct>;
  AdvancedColorInfo2: ReturnType<typeof koffi.struct>;
  EnumWindowsProc: ReturnType<typeof koffi.proto>;
  EnumMonitorProc: ReturnType<typeof koffi.proto>;
  user32: {
    IsWindow: (handle: number) => number;
    IsWindowVisible: (handle: number) => number;
    IsIconic: (handle: number) => number;
    EnumWindows: (callback: (handle: number, lParam: number) => number, lParam: number) => number;
    EnumDisplayMonitors: (dc: number, clipRect: null, callback: (monitor: number, dc: number, rect: Win32Rect, lParam: number) => number, lParam: number) => number;
    GetWindowTextW: (handle: number, text: Buffer, maxCount: number) => number;
    GetClassNameW: (handle: number, text: Buffer, maxCount: number) => number;
    GetWindowThreadProcessId: (handle: number, processId: number[]) => number;
    GetWindowRect: (handle: number, rect: Win32Rect) => number;
    GetWindow: (handle: number, command: number) => number;
    GetWindowLongPtrW: (handle: number, index: number) => number | bigint;
    MonitorFromWindow: (handle: number, flags: number) => number;
    GetMonitorInfoW: (monitor: number, info: Win32MonitorInfoEx) => number;
    SetProcessDpiAwarenessContext: (context: number) => number;
    GetDisplayConfigBufferSizes: (flags: number, pathCount: number[], modeCount: number[]) => number;
    QueryDisplayConfig: (
      flags: number,
      pathCount: number[],
      paths: Buffer,
      modeCount: number[],
      modes: Buffer,
      currentTopologyId: null
    ) => number;
    GetSourceName: (request: Record<string, unknown>) => number;
    GetAdvancedColorInfo: (request: Record<string, unknown>) => number;
    GetAdvancedColorInfo2: (request: Record<string, unknown>) => number;
  };
  dwmapi: {
    DwmGetWindowAttribute: (handle: number, attribute: number, rect: Win32Rect, size: number) => number;
  };
}

let cachedWin32NativeApi: Win32NativeApi | null = null;

const getWin32NativeApi = (): Win32NativeApi => {
  if (cachedWin32NativeApi) return cachedWin32NativeApi;

  const user32 = koffi.load('user32.dll');
  const dwmapi = koffi.load('dwmapi.dll');

  const Rect = koffi.struct('LightMatterNativeRect', {
    Left: 'int32_t',
    Top: 'int32_t',
    Right: 'int32_t',
    Bottom: 'int32_t'
  });
  const MonitorInfoEx = koffi.struct('LightMatterNativeMonitorInfoEx', {
    cbSize: 'uint32_t',
    rcMonitor: Rect,
    rcWork: Rect,
    dwFlags: 'uint32_t',
    szDevice: koffi.array('char16_t', 32, 'String')
  });

  const Luid = koffi.struct('LightMatterDisplayLuid', {
    LowPart: 'uint32_t',
    HighPart: 'int32_t'
  });
  const DisplayHeader = koffi.struct('LightMatterDisplayHeader', {
    type: 'uint32_t',
    size: 'uint32_t',
    adapterId: Luid,
    id: 'uint32_t'
  });
  const DisplayPathSource = koffi.struct('LightMatterDisplayPathSource', {
    adapterId: Luid,
    id: 'uint32_t',
    modeInfoIdx: 'uint32_t',
    statusFlags: 'uint32_t'
  });
  const DisplayPathTarget = koffi.struct('LightMatterDisplayPathTarget', {
    adapterId: Luid,
    id: 'uint32_t',
    modeInfoIdx: 'uint32_t',
    outputTechnology: 'uint32_t',
    rotation: 'uint32_t',
    scaling: 'uint32_t',
    refreshNumerator: 'uint32_t',
    refreshDenominator: 'uint32_t',
    scanLineOrdering: 'uint32_t',
    targetAvailable: 'int32_t',
    statusFlags: 'uint32_t'
  });
  const PathInfo = koffi.struct('LightMatterDisplayPathInfo', {
    sourceInfo: DisplayPathSource,
    targetInfo: DisplayPathTarget,
    flags: 'uint32_t'
  });
  const SourceName = koffi.struct('LightMatterDisplaySourceName', {
    header: DisplayHeader,
    viewGdiDeviceName: koffi.array('char16_t', 32, 'String')
  });
  const AdvancedColorInfo = koffi.struct('LightMatterAdvancedColorInfo', {
    header: DisplayHeader,
    value: 'uint32_t',
    colorEncoding: 'uint32_t',
    bitsPerColorChannel: 'uint32_t'
  });
  const AdvancedColorInfo2 = koffi.struct('LightMatterAdvancedColorInfo2', {
    header: DisplayHeader,
    value: 'uint32_t',
    colorEncoding: 'uint32_t',
    bitsPerColorChannel: 'uint32_t',
    activeColorMode: 'uint32_t'
  });

  const EnumWindowsProc = koffi.proto('int32_t __stdcall LightMatterNativeEnumWindowsProc(uintptr_t hWnd, intptr_t lParam)');
  const EnumMonitorProc = koffi.proto('int32_t __stdcall LightMatterNativeEnumMonitorProc(uintptr_t hMonitor, uintptr_t hdc, LightMatterNativeRect *rect, intptr_t lParam)');
  const api: Win32NativeApi = {
    Rect,
    MonitorInfoEx,
    PathInfo,
    SourceName,
    AdvancedColorInfo,
    AdvancedColorInfo2,
    EnumWindowsProc,
    EnumMonitorProc,
    user32: {
      IsWindow: user32.func('int32_t __stdcall IsWindow(uintptr_t hWnd)'),
      IsWindowVisible: user32.func('int32_t __stdcall IsWindowVisible(uintptr_t hWnd)'),
      IsIconic: user32.func('int32_t __stdcall IsIconic(uintptr_t hWnd)'),
      EnumWindows: user32.func('int32_t __stdcall EnumWindows(LightMatterNativeEnumWindowsProc *callback, intptr_t lParam)'),
      EnumDisplayMonitors: user32.func('int32_t __stdcall EnumDisplayMonitors(uintptr_t hdc, const LightMatterNativeRect *clipRect, LightMatterNativeEnumMonitorProc *callback, intptr_t lParam)'),
      GetWindowTextW: user32.func('int32_t __stdcall GetWindowTextW(uintptr_t hWnd, _Out_ char16_t *text, int32_t maxCount)'),
      GetClassNameW: user32.func('int32_t __stdcall GetClassNameW(uintptr_t hWnd, _Out_ char16_t *className, int32_t maxCount)'),
      GetWindowThreadProcessId: user32.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hWnd, _Out_ uint32_t *processId)'),
      GetWindowRect: user32.func('int32_t __stdcall GetWindowRect(uintptr_t hWnd, _Out_ LightMatterNativeRect *rect)'),
      GetWindow: user32.func('uintptr_t __stdcall GetWindow(uintptr_t hWnd, uint32_t command)'),
      GetWindowLongPtrW: user32.func('intptr_t __stdcall GetWindowLongPtrW(uintptr_t hWnd, int32_t index)'),
      MonitorFromWindow: user32.func('uintptr_t __stdcall MonitorFromWindow(uintptr_t hWnd, uint32_t flags)'),
      GetMonitorInfoW: user32.func('int32_t __stdcall GetMonitorInfoW(uintptr_t monitor, _Inout_ LightMatterNativeMonitorInfoEx *info)'),
      SetProcessDpiAwarenessContext: user32.func('int32_t __stdcall SetProcessDpiAwarenessContext(intptr_t value)'),
      GetDisplayConfigBufferSizes: user32.func('int32_t __stdcall GetDisplayConfigBufferSizes(uint32_t flags, _Out_ uint32_t *pathCount, _Out_ uint32_t *modeCount)'),
      QueryDisplayConfig: user32.func('int32_t __stdcall QueryDisplayConfig(uint32_t flags, _Inout_ uint32_t *pathCount, _Out_ LightMatterDisplayPathInfo *paths, _Inout_ uint32_t *modeCount, _Out_ void *modes, void *currentTopologyId)'),
      GetSourceName: user32.func('int32_t __stdcall DisplayConfigGetDeviceInfo(_Inout_ LightMatterDisplaySourceName *requestPacket)'),
      GetAdvancedColorInfo: user32.func('int32_t __stdcall DisplayConfigGetDeviceInfo(_Inout_ LightMatterAdvancedColorInfo *requestPacket)'),
      GetAdvancedColorInfo2: user32.func('int32_t __stdcall DisplayConfigGetDeviceInfo(_Inout_ LightMatterAdvancedColorInfo2 *requestPacket)')
    },
    dwmapi: {
      DwmGetWindowAttribute: dwmapi.func('int32_t __stdcall DwmGetWindowAttribute(uintptr_t hWnd, uint32_t attribute, _Out_ LightMatterNativeRect *value, uint32_t size)')
    }
  };

  cachedWin32NativeApi = api;
  return api;
};

interface DxgiMonitorInfo {
  index: number;
  name: string;
  deviceName: string;
  left: number;
  top: number;
  width: number;
  height: number;
  refreshRate: number;
  handle: number;
}

const enumerateDxgiMonitors = (): DxgiMonitorInfo[] => {
  const { user32, MonitorInfoEx } = getWin32NativeApi();
  // Desktop Duplication and monitor geometry must use the same physical-pixel coordinate space.
  user32.SetProcessDpiAwarenessContext(-4); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
  const monitors: DxgiMonitorInfo[] = [];
  let callbackError: Error | null = null;
  const enumerate = (handle: number): number => {
    try {
      const info: Win32MonitorInfoEx = {
        cbSize: koffi.sizeof(MonitorInfoEx),
        rcMonitor: { Left: 0, Top: 0, Right: 0, Bottom: 0 },
        rcWork: { Left: 0, Top: 0, Right: 0, Bottom: 0 },
        dwFlags: 0,
        szDevice: ''
      };
      if (!user32.GetMonitorInfoW(handle, info)) throw new Error('GetMonitorInfoW failed during monitor enumeration.');
      const width = info.rcMonitor.Right - info.rcMonitor.Left;
      const height = info.rcMonitor.Bottom - info.rcMonitor.Top;
      if (width <= 0 || height <= 0) return 1;
      const display = screen.getAllDisplays().find(item =>
        Math.abs(Math.round(item.bounds.x * item.scaleFactor) - info.rcMonitor.Left) <= 2
        && Math.abs(Math.round(item.bounds.y * item.scaleFactor) - info.rcMonitor.Top) <= 2
        && Math.abs(Math.round(item.bounds.width * item.scaleFactor) - width) <= 2
        && Math.abs(Math.round(item.bounds.height * item.scaleFactor) - height) <= 2
      );
      monitors.push({
        index: monitors.length + 1,
        name: info.szDevice || `Monitor ${monitors.length + 1}`,
        deviceName: info.szDevice,
        left: info.rcMonitor.Left,
        top: info.rcMonitor.Top,
        width,
        height,
        refreshRate: display?.displayFrequency ?? 0,
        handle: Number(handle)
      });
      return 1;
    } catch (error) {
      callbackError = error instanceof Error ? error : new Error(String(error));
      return 0;
    }
  };
  const completed = user32.EnumDisplayMonitors(0, null, enumerate, 0);
  if (callbackError) throw callbackError;
  if (!completed) throw new Error('Windows EnumDisplayMonitors failed.');
  return monitors;
};

interface CaptureWindowState {
  exists: boolean;
  minimized: boolean;
}

const queryCaptureWindowState = (handle: number): CaptureWindowState => {
  if (!Number.isSafeInteger(handle) || handle <= 0) {
    throw new Error('The selected application window has an invalid handle.');
  }
  const { user32 } = getWin32NativeApi();
  return {
    exists: user32.IsWindow(handle) !== 0,
    minimized: user32.IsIconic(handle) !== 0
  };
};

const captureHdrFrame = async (target: CaptureTarget): Promise<CapturedHdrFrame> => {
  if (process.platform !== 'win32') throw new Error('DXGI Desktop Duplication is currently supported on Windows only.');
  if (target?.kind !== 'monitor') throw new Error('DXGI monitor acquisition requires a monitor target.');
  const monitors = enumerateDxgiMonitors();
  const monitor = monitors[target.index - 1];
  if (!monitor?.deviceName) throw new Error('The selected monitor could not be mapped to a DXGI output.');
  const captured = await captureDxgiRegion(monitor.deviceName, 0, 0, monitor.width, monitor.height);
  const frame: CapturedHdrFrame = {
    targetKey: captureTargetKey(target), width: captured.width, height: captured.height,
    buffer: Buffer.from(captured.pixels.buffer, captured.pixels.byteOffset, captured.pixels.byteLength)
  };
  cachedHdrFrame = frame;
  return frame;
};

const getForegroundWindowHandle = () => {
  // Exclude only the detached preview from the implicit Top Window source.
  // It remains in Capture.listSources and can be selected explicitly like
  // every other LumaScope window.
  const previewWindow = App.capturePreviewWindow;
  const previewHandle = previewWindow && !previewWindow.isDestroyed()
    ? Number(previewWindow.getNativeWindowHandle().readBigUInt64LE(0))
    : 0;
  const candidate = enumerateTopLevelWindows().find(window =>
    window.isTopWindowCandidate && window.isFullyVisible === true && window.handle !== previewHandle
  );
  if (!candidate) {
    throw new Error('No eligible Top Window was found. Refresh the source list and inspect the window sizes and minimized states.');
  }
  return candidate;
};

const describeTopWindow = (candidate: CaptureSources['windows'][number]): string => {
  const monitorKey = (candidate.monitorDeviceName ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const hdrModes = queryWindowsMonitorHdrModes();
  const displayMode = monitorKey in hdrModes
    ? hdrModes[monitorKey] === null ? 'Unknown' : hdrModes[monitorKey] ? 'HDR' : 'SDR'
    : 'Unknown';
  return [
    'Top Window selected',
    `Z-Order: ${candidate.zOrder}`,
    `HWND: 0x${candidate.handle.toString(16).toUpperCase().padStart(8, '0')} (${candidate.handle})`,
    `Exe: ${candidate.processName}`,
    `Executable: ${candidate.executablePath ?? 'Unknown'}`,
    `Window title: ${candidate.title}`,
    `Size: ${candidate.width} × ${candidate.height}`,
    `Display mode: ${displayMode}`,
    `Monitor: ${candidate.monitorDeviceName ?? 'Unknown'}`,
    `Process ID: ${candidate.processId}`,
    `Status: ${candidate.isMinimized ? 'Minimized' : candidate.isTopWindowCandidate ? 'Eligible Top Window' : 'Not eligible'}`
  ].join('\n');
};

const getWindowMonitorGeometry = (handle: number): {
  monitorHandle: number; windowLeft: number; windowTop: number; windowRight: number; windowBottom: number;
  monitorLeft: number; monitorTop: number; monitorRight: number; monitorBottom: number;
} => {
  if (!Number.isSafeInteger(handle) || handle <= 0) {
    throw new Error('The selected application window has an invalid handle.');
  }

  const api = getWin32NativeApi();
  const { user32, dwmapi } = api;
  // Electron normally establishes per-monitor DPI awareness during startup.
  // Ignore ERROR_ACCESS_DENIED if Windows has already fixed the process context.
  user32.SetProcessDpiAwarenessContext(-4); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2

  const windowRect: Win32Rect = { Left: 0, Top: 0, Right: 0, Bottom: 0 };
  const hasVisibleFrame = dwmapi.DwmGetWindowAttribute(
    handle,
    9, // DWMWA_EXTENDED_FRAME_BOUNDS
    windowRect,
    koffi.sizeof(api.Rect)
  ) === 0;
  if (!hasVisibleFrame && user32.GetWindowRect(handle, windowRect) === 0) {
    throw new Error('Could not read window bounds.');
  }

  const monitorHandle = user32.MonitorFromWindow(handle, 2); // MONITOR_DEFAULTTONEAREST
  if (!monitorHandle) throw new Error('Could not resolve the window monitor.');

  const info: Win32MonitorInfoEx = {
    cbSize: koffi.sizeof(api.MonitorInfoEx),
    rcMonitor: { Left: 0, Top: 0, Right: 0, Bottom: 0 },
    rcWork: { Left: 0, Top: 0, Right: 0, Bottom: 0 },
    dwFlags: 0,
    szDevice: ''
  };
  if (user32.GetMonitorInfoW(monitorHandle, info) === 0) {
    throw new Error('Could not read monitor bounds.');
  }

  const geometry = {
    monitorHandle: Number(monitorHandle),
    windowLeft: windowRect.Left,
    windowTop: windowRect.Top,
    windowRight: windowRect.Right,
    windowBottom: windowRect.Bottom,
    monitorLeft: info.rcMonitor.Left,
    monitorTop: info.rcMonitor.Top,
    monitorRight: info.rcMonitor.Right,
    monitorBottom: info.rcMonitor.Bottom
  };
  if (!Number.isSafeInteger(geometry.monitorHandle)
    || !Object.values(geometry).every(Number.isFinite)
    || geometry.windowRight <= geometry.windowLeft || geometry.windowBottom <= geometry.windowTop
    || geometry.monitorRight <= geometry.monitorLeft || geometry.monitorBottom <= geometry.monitorTop) {
    throw new Error('Windows returned invalid window or monitor geometry.');
  }
  return geometry;
};

const cropWindowFromMonitorFrame = async (handle: number, targetKey: string): Promise<CapturedHdrFrame> => {
  const state = queryCaptureWindowState(handle);
  if (!state.exists || state.minimized) throw new Error('The selected application window is no longer available or is minimized.');
  enumerateTopLevelWindows();
  if (latestWindowVisibility.get(handle) !== true) {
    throw new Error('The selected application window is partially or fully covered. Bring it fully to the front and try again.');
  }

  const geometry = getWindowMonitorGeometry(handle);
  const left = geometry.windowLeft;
  const top = geometry.windowTop;
  const width = geometry.windowRight - geometry.windowLeft;
  const height = geometry.windowBottom - geometry.windowTop;
  if (width < 8 || height < 8 || width > 65535 || height > 65535) {
    throw new Error('The selected window has invalid or unsupported dimensions.');
  }

  const monitors = enumerateDxgiMonitors();
  const buffer = Buffer.alloc(width * height * 8);
  let capturedArea = 0;
  for (const monitor of monitors) {
    const intersectionLeft = Math.max(left, monitor.left);
    const intersectionTop = Math.max(top, monitor.top);
    const intersectionRight = Math.min(left + width, monitor.left + monitor.width);
    const intersectionBottom = Math.min(top + height, monitor.top + monitor.height);
    const regionWidth = intersectionRight - intersectionLeft;
    const regionHeight = intersectionBottom - intersectionTop;
    if (regionWidth <= 0 || regionHeight <= 0) continue;
    if (!monitor.deviceName) throw new Error('A display intersecting the selected window has no DXGI device name.');

    const captured = await captureDxgiRegion(
      monitor.deviceName,
      intersectionLeft - monitor.left,
      intersectionTop - monitor.top,
      regionWidth,
      regionHeight
    );
    const source = Buffer.from(captured.pixels.buffer, captured.pixels.byteOffset, captured.pixels.byteLength);
    const destinationX = intersectionLeft - left;
    const destinationY = intersectionTop - top;
    const rowBytes = regionWidth * 8;
    for (let row = 0; row < regionHeight; row++) {
      const sourceOffset = row * rowBytes;
      const destinationOffset = ((destinationY + row) * width + destinationX) * 8;
      source.copy(buffer, destinationOffset, sourceOffset, sourceOffset + rowBytes);
    }
    capturedArea += regionWidth * regionHeight;
  }
  if (capturedArea === 0) throw new Error('The selected window does not intersect an active DXGI display.');

  const frame: CapturedHdrFrame = { targetKey, width, height, buffer };
  cachedHdrFrame = frame;
  return frame;
};

const captureTopWindowFrame = async (includeAppWindows = false, ownerWindow?: Electron.BrowserWindow | null): Promise<CapturedHdrFrame> => {
  if (includeAppWindows) {
    const captureWindow = ownerWindow && !ownerWindow.isDestroyed() ? ownerWindow : App.capturePreviewWindow;
    if (!captureWindow || captureWindow.isDestroyed() || !captureWindow.isVisible() || captureWindow.isMinimized()) {
      throw new Error('The LumaScope Capture window must be visible and restored to capture it as the Top Window.');
    }
    const nativeHandle = captureWindow.getNativeWindowHandle();
    const handle = Number(nativeHandle.readBigUInt64LE(0));
    if (!Number.isSafeInteger(handle) || handle <= 0) throw new Error('Could not resolve the LumaScope Capture window handle.');
    const bounds = captureWindow.getBounds();
    const sourceDetails = [
      'Top Window selected',
      'Z-Order: forced application window',
      `HWND: 0x${handle.toString(16).toUpperCase().padStart(8, '0')} (${handle})`,
      'Exe: LumaScope',
      `Window title: ${captureWindow.getTitle() || 'LumaScope Capture'}`,
      `Size: ${bounds.width} × ${bounds.height}`,
      'Display mode: determined by native capture',
      `Process ID: ${process.pid}`,
      'Status: Forced application window'
    ].join('\n');
    console.info('[HDR Capture] Top Window source:', sourceDetails);
    // DXGI reads the visible desktop; covered windows are rejected before this point.
    const captured = await cropWindowFromMonitorFrame(handle, `window:${handle}`);
    const frame: CapturedHdrFrame = { ...captured, targetKey: 'top-window', sourceDetails };
    cachedHdrFrame = frame;
    return frame;
  }

  const foreground = getForegroundWindowHandle();
  const sourceDetails = describeTopWindow(foreground);
  console.info('[HDR Capture] Top Window source:', sourceDetails);
  // DXGI reads the visible desktop; partially covered windows are never eligible.
  const captured = await cropWindowFromMonitorFrame(foreground.handle, `window:${foreground.handle}`);
  const frame: CapturedHdrFrame = { ...captured, targetKey: 'top-window', sourceDetails };
  cachedHdrFrame = frame;
  return frame;
};

const selectCaptureRectangle = async (ownerWindow?: Electron.BrowserWindow | null): Promise<{
  deviceName: string; monitorHandle: string; screenWidth: number; screenHeight: number; scaleFactor: number;
  displayBounds: Electron.Rectangle; x: number; y: number; width: number; height: number;
  dragDurationMs: number; selectionReceivedAt: number; action: 'copy-sdr' | 'save-hdr';
}> => {
  const preparationStartedAt = performance.now();
  const preparationStages: Record<string, number> = {};
  let preparationMark = preparationStartedAt;
  const markPreparationStage = (name: string): void => {
    const now = performance.now();
    preparationStages[name] = Math.round((now - preparationMark) * 10) / 10;
    preparationMark = now;
  };
  const displays = screen.getAllDisplays();
  const cursor = screen.getCursorScreenPoint();
  const activeDisplay = screen.getDisplayNearestPoint(cursor);
  const position = displays.findIndex(display => display.id === activeDisplay.id);
  const display = displays[position];
  const monitors = enumerateDxgiMonitors();
  markPreparationStage('displayAndDxgiEnumeration');
  const themeWindow = ownerWindow && !ownerWindow.isDestroyed() ? ownerWindow : App.mainWindow;
  const appTheme: 'dark' | 'light' = themeWindow && !themeWindow.isDestroyed() && !themeWindow.webContents.isDestroyed()
    ? await themeWindow.webContents.executeJavaScript("document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'").catch(() => 'light' as const)
    : 'light';
  markPreparationStage('themeLookup');
  if (!display || !monitors.length) throw new Error('No active display is available for rectangle capture.');

  const displayMonitors = [display].map(display => {
    const left = Math.round(display.bounds.x * display.scaleFactor);
    const top = Math.round(display.bounds.y * display.scaleFactor);
    const width = Math.round(display.bounds.width * display.scaleFactor);
    const height = Math.round(display.bounds.height * display.scaleFactor);
    const matches = monitors.filter(item =>
      Math.abs(item.left - left) <= 2 && Math.abs(item.top - top) <= 2
      && Math.abs(item.width - width) <= 2 && Math.abs(item.height - height) <= 2
    );
    if (matches.length === 1) return matches[0];
    throw new Error('Could not safely map Electron display ' + display.id + ' (' + left + ',' + top + ' ' + width + 'x' + height + ') to a DXGI output.');
  });

  // Select the topmost fully visible application window beneath the pointer
  // before showing the overlay. Win32/DWM bounds and DXGI coordinates are
  // physical pixels; convert only the final overlay rectangle to display DIP.
  const activeMonitor = displayMonitors[0];
  const previewHandle = App.capturePreviewWindow && !App.capturePreviewWindow.isDestroyed()
    ? Number(App.capturePreviewWindow.getNativeWindowHandle().readBigUInt64LE(0))
    : 0;
  const pointerX = activeMonitor.left + Math.round((cursor.x - display.bounds.x) * display.scaleFactor);
  const pointerY = activeMonitor.top + Math.round((cursor.y - display.bounds.y) * display.scaleFactor);
  const getWindowBoundsAtPoint = (physicalX: number, physicalY: number): { x: number; y: number; width: number; height: number } | null => {
    const candidates = enumerateTopLevelWindows().filter(candidate =>
      candidate.isTopWindowCandidate && candidate.handle !== previewHandle
    );
    let topmostFallback: { x: number; y: number; width: number; height: number } | null = null;
    for (const candidate of candidates) {
      try {
        const geometry = getWindowMonitorGeometry(candidate.handle);
        const left = Math.max(geometry.windowLeft, activeMonitor.left);
        const top = Math.max(geometry.windowTop, activeMonitor.top);
        const right = Math.min(geometry.windowRight, activeMonitor.left + activeMonitor.width);
        const bottom = Math.min(geometry.windowBottom, activeMonitor.top + activeMonitor.height);
        if (right - left < 8 || bottom - top < 8) continue;
        const bounds = {
          x: (left - activeMonitor.left) / display.scaleFactor,
          y: (top - activeMonitor.top) / display.scaleFactor,
          width: (right - left) / display.scaleFactor,
          height: (bottom - top) / display.scaleFactor
        };
        if (!topmostFallback) topmostFallback = bounds;
        if (physicalX >= left && physicalX < right && physicalY >= top && physicalY < bottom) return bounds;
      } catch {
        // A window can disappear between enumeration and its DWM bounds query.
      }
    }
    return topmostFallback;
  };
  const initialWindowBounds = getWindowBoundsAtPoint(pointerX, pointerY);

  // WebGPU is exposed only in secure contexts. A top-level data: URL has an
  // opaque origin, so serve the temporary selection UI from file:// instead.
  const htmlDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'lumascope-hdr-rectangle-'));
  markPreparationStage('temporaryDirectory');
  const windows: Electron.BrowserWindow[] = [];
  const selectionOverlayHandles: number[] = [];
  const dxgiLoupeHost = new DxgiLoupeHost();
  let settled = false;
  let readyCount = 0;
  let preparingAndShowing = false;
  return await new Promise<{
    deviceName: string; monitorHandle: string; screenWidth: number; screenHeight: number; scaleFactor: number;
    displayBounds: Electron.Rectangle; x: number; y: number; width: number; height: number;
    dragDurationMs: number; selectionReceivedAt: number; action: 'copy-sdr' | 'save-hdr';
  }>((resolve, reject) => {
    const cleanup = (): void => {
      if (pendingRectangleSelectionCleanup === cleanup) pendingRectangleSelectionCleanup = null;
      for (const handle of selectionOverlayHandles) captureSelectionOverlayHandles.delete(handle);
      for (const window of windows) if (!window.isDestroyed()) window.destroy();
      void dxgiLoupeHost.stop();
      void fs.rm(htmlDirectory, { recursive: true, force: true });
    };
    const finish = (value?: {
      deviceName: string; monitorHandle: string; screenWidth: number; screenHeight: number; scaleFactor: number;
      displayBounds: Electron.Rectangle; x: number; y: number; width: number; height: number;
      dragDurationMs: number; selectionReceivedAt: number; action: 'copy-sdr' | 'save-hdr';
    }, error?: Error): void => {
      if (settled) return;
      settled = true;
      App.restoreCaptureDimOverlay();
      if (error) {
        cleanup();
        reject(error);
      } else if (value) {
        // Keep the content-protected selection window visible above the desktop.
        // The inverse rectangle remains visible until clipboard completion feedback ends.
        pendingRectangleSelectionCleanup?.();
        pendingRectangleSelectionCleanup = cleanup;
        resolve(value);
      } else {
        cleanup();
        reject(new Error('Rectangle selection was cancelled.'));
      }
    };

    {
      const html = [
        '<!doctype html><html data-theme="' + appTheme + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
        '<style>*{box-sizing:border-box}html,body{margin:0;width:100%;height:100%;overflow:hidden;cursor:wait;background:transparent;font:600 18px "Segoe UI",sans-serif;color:#fff}',
        '#coordinates{display:block;margin-top:7px;padding-top:5px;border-top:1px solid var(--loupe-panel-divider);font:11px/1.3 "Segoe UI",sans-serif;color:var(--loupe-panel-muted)}',
        '#loupe{position:absolute;display:block;visibility:hidden;width:240px;height:240px;border:6px solid #858c94;border-radius:50%;background:#000;box-shadow:inset 0 0 0 2px #dfe2e5,inset 0 0 0 4px #42484f,0 2px 5px rgba(0,0,0,.75);pointer-events:none;z-index:10}#loupe-handle{position:absolute;z-index:0;top:202px;left:187px;width:81px;height:19px;border:1px solid #33383e;border-radius:4px 10px 10px 4px;background:linear-gradient(180deg,#e7e9eb 0%,#92999f 24%,#4d535a 50%,#252a30 52%,#777e85 82%,#d8dbde 100%);box-shadow:0 2px 4px rgba(0,0,0,.65),inset 0 1px 1px rgba(255,255,255,.8);transform:rotate(43deg);transform-origin:9px 9.5px}',
        '#loupe-canvas{position:relative;z-index:1;display:block;width:100%;height:100%;border-radius:50%;dynamic-range-limit:no-limit}#loupe-crosshair{z-index:2}#loupe-swatch{display:inline-block;flex:0 0 20px;width:20px;height:18px;border:1px solid var(--loupe-panel-border);border-radius:2px;background:#000;overflow:hidden}#loupe-swatch-canvas{display:block;width:100%;height:100%;dynamic-range-limit:no-limit}:root{color-scheme:light;--loupe-panel-bg:#fff;--loupe-panel-text:#202124;--loupe-panel-muted:#555;--loupe-panel-border:rgba(0,0,0,.2);--loupe-panel-divider:rgba(0,0,0,.16);--loupe-panel-shadow:rgba(0,0,0,.18);--loupe-track-bg:rgba(0,0,0,.12)}:root[data-theme="dark"]{color-scheme:dark;--loupe-panel-bg:rgba(12,14,18,.97);--loupe-panel-text:#f4f6fa;--loupe-panel-muted:#c5cbd4;--loupe-panel-border:rgba(255,255,255,.3);--loupe-panel-divider:rgba(255,255,255,.18);--loupe-panel-shadow:rgba(0,0,0,.55);--loupe-track-bg:rgba(127,127,127,.38)}#loupe-info{display:none;position:absolute;left:250px;top:0;width:280px;padding:8px;border:1px solid var(--loupe-panel-border);border-radius:5px;background:var(--loupe-panel-bg);box-shadow:0 4px 16px var(--loupe-panel-shadow);color:var(--loupe-panel-text);font:12px/1.35 Consolas,"Courier New",monospace;font-variant-numeric:tabular-nums;text-shadow:none}#loupe-help{display:none;position:absolute;inset:0;padding:9px;background:var(--loupe-panel-bg);color:var(--loupe-panel-text);font:12px/1.65 "Segoe UI",sans-serif}#loupe-help strong{font-weight:650}#loupe-info.help-mode{height:205px}#loupe-info.help-mode #loupe-help{display:block}#loupe-info.hint-mode{width:180px;padding:10px}#loupe-info.hint-mode>#loupe-info-title,#loupe-info.hint-mode>#loupe-rgb-hex,#loupe-info.hint-mode>#loupe-hex,#loupe-info.hint-mode>.loupe-channels,#loupe-info.hint-mode>#loupe-linear,#loupe-info.hint-mode>#coordinates{display:none}#loupe-hint{display:none;font:13px/1.4 "Segoe UI",sans-serif;text-align:center}#loupe-info.hint-mode #loupe-hint{display:block}#loupe-info-title{display:flex;align-items:center;gap:8px;margin-bottom:7px;font:600 16px/1.2 sans-serif;letter-spacing:.05em;color:var(--loupe-panel-text);transition:color 180ms ease,background-color 180ms ease,border-color 180ms ease}#loupe-info-title:hover{background:rgba(128,128,128,.16)}#loupe-rgb-hex{margin:2px 0 6px;color:var(--loupe-panel-text);font:600 14px/1.2 Consolas,"Courier New",monospace;text-align:center;letter-spacing:.04em}#loupe-swatch{display:inline-block;flex:0 0 20px;width:20px;height:18px;border:1px solid var(--loupe-panel-border);border-radius:2px;background:#000}.loupe-channel-meter{display:flex;flex-direction:column;align-items:stretch;gap:4px;min-width:0}.loupe-channels{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));align-items:end;gap:8px;width:100%}.loupe-channel-meter>span:first-child{display:block;color:var(--loupe-panel-text);font:14px/1.2 Consolas,"Courier New",monospace;text-align:center;white-space:nowrap}.loupe-track{display:block;width:100%;height:12px;overflow:hidden;border-radius:2px;background:var(--loupe-track-bg)}.loupe-track>span{display:block;height:100%;min-width:1px}.loupe-track .red{background:#ff4242}.loupe-track .green{background:#36cf70}.loupe-track .blue{background:#438cff}#loupe-linear{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px 8px;margin-top:7px;padding-top:6px;border-top:1px solid var(--loupe-panel-divider);color:var(--loupe-panel-text);font-size:14px;text-align:center}#loupe-linear-label{grid-column:1/-1;color:var(--loupe-panel-muted);font:14px/1.2 sans-serif;text-align:center}#loupe-hex{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px;margin-top:3px;padding-top:5px;border-top:1px solid var(--loupe-panel-divider);color:var(--loupe-panel-muted);font:11px/1.2 Consolas,"Courier New",monospace;text-align:center}#loupe-crosshair{position:absolute;left:50%;top:50%;width:14px;height:14px;transform:translate(-50%,-50%);border:1px solid white;border-radius:50%;box-shadow:0 0 2px #000}',
        '#shade{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;display:none}#selection{position:absolute;border:2px solid #39b9ff;background:transparent;box-shadow:0 0 0 1px rgba(255,255,255,.55);display:none;pointer-events:none}</style></head>',
        '<body><svg id="shade" aria-hidden="true"><path id="shade-path" fill="rgba(0,0,0,.58)" fill-rule="evenodd"/></svg><div id="selection"></div><div id="loupe"><span id="loupe-handle" aria-hidden="true"></span><canvas id="loupe-canvas" width="240" height="240"></canvas><span id="loupe-crosshair"></span><div id="loupe-info"><div id="loupe-hint">Press H for help</div><div id="loupe-info-title"><span id="loupe-swatch"><canvas id="loupe-swatch-canvas" width="40" height="36"></canvas></span>HDR RGB · FP16/scRGB</div><div id="loupe-rgb-hex"></div><div class="loupe-hex" id="loupe-hex"><span id="loupe-r-hex"></span><span id="loupe-g-hex"></span><span id="loupe-b-hex"></span></div><div class="loupe-channels"><div class="loupe-channel-meter"><span class="loupe-track"><span id="loupe-r-fill" class="red"></span></span></div><div class="loupe-channel-meter"><span class="loupe-track"><span id="loupe-g-fill" class="green"></span></span></div><div class="loupe-channel-meter"><span class="loupe-track"><span id="loupe-b-fill" class="blue"></span></span></div></div><div id="loupe-linear"><span id="loupe-r-value"></span><span id="loupe-g-value"></span><span id="loupe-b-value"></span><span id="loupe-linear-label">scRGB</span></div><div id="coordinates"></div><div id="loupe-help"><strong>Capture</strong><br>Drag · Select rectangle<br>Click · Toggle window / monitor<br>Right click · Copy SDR<br>Shift + right click · Save HDR file<br>Enter · Copy SDR<br>Shift + Enter · Save HDR file<br><strong>H</strong> · Cycle hint / HDR RGB / SDR RGB / help<br><strong>Esc</strong> · Cancel</div></div></div><script>(()=>{',
        'const box=document.getElementById("selection"),shade=document.getElementById("shade"),shadePath=document.getElementById("shade-path"),loupe=document.getElementById("loupe"),loupeCanvas=document.getElementById("loupe-canvas"),loupeSwatchCanvas=document.getElementById("loupe-swatch-canvas"),coordinates=document.getElementById("coordinates"),loupeSwatch=document.getElementById("loupe-swatch"),loupeLinear=document.getElementById("loupe-linear");let start=null,dragStartedAt=0,lastDragDurationMs=0,shadeRect=null,sourceReady=false,selectionFinished=false,infoMode=0,windowSelection=null,selectionMode="window",windowCycleSequence=0;',
        'let sourceTexture=null,gpuDevice=null,gpuPipeline=null,gpuUniform=null,gpuSwatchUniform=null,gpuContext=null,swatchContext=null,gpuReady=false,sourcePixels=null,sourceWidth=0,sourceHeight=0,loupeHasFrame=false;',
        'const shaderCode=\`struct Params{zoom:f32,outputWidth:f32,outputHeight:f32,centerX:f32,centerY:f32,_pad0:f32,_pad1:f32,_pad2:f32};@group(0) @binding(0) var sourceTexture: texture_2d<f32>;@group(0) @binding(1) var<uniform> params:Params;struct VOut{@builtin(position) position:vec4<f32>,@location(0) uv:vec2<f32>};@vertex fn vs(@builtin(vertex_index) i:u32)->VOut{var p=array<vec2<f32>,3>(vec2<f32>(-1.0,-1.0),vec2<f32>(3.0,-1.0),vec2<f32>(-1.0,3.0));var o:VOut;let v=p[i];o.position=vec4<f32>(v,0.0,1.0);o.uv=vec2<f32>((v.x+1.0)*0.5,(1.0-v.y)*0.5);return o;}fn linearToExtendedSrgb(v:f32)->f32{if(v<=0.0031308){return v*12.92;}return 1.055*pow(v,1.0/2.4)-0.055;}@fragment fn fs(i:VOut)->@location(0) vec4<f32>{let dims=vec2<i32>(textureDimensions(sourceTexture));let span=vec2<f32>(params.outputWidth,params.outputHeight)/max(params.zoom,0.01);let pos=vec2<f32>(params.centerX,params.centerY)+(i.uv-vec2<f32>(0.5))*span;if(pos.x<0.0||pos.y<0.0||pos.x>=f32(dims.x)||pos.y>=f32(dims.y)){return vec4<f32>(0.0,0.0,0.0,1.0);}let linear=textureLoad(sourceTexture,vec2<i32>(floor(pos)),0).rgb;var display=linear;if(params._pad0>0.5){display=linear/(vec3<f32>(1.0)+max(linear,vec3<f32>(0.0)));}let encoded=vec3<f32>(linearToExtendedSrgb(display.r),linearToExtendedSrgb(display.g),linearToExtendedSrgb(display.b));return vec4<f32>(encoded,1.0);}\`;',
        'const initializeLoupeGpu=async()=>{if(gpuReady)return;const gpu=navigator.gpu;if(!gpu)throw new Error("WebGPU is unavailable for HDR magnifier rendering (secureContext="+isSecureContext+", origin="+location.origin+").");const adapter=await gpu.requestAdapter();if(!adapter)throw new Error("No WebGPU adapter is available for HDR magnifier rendering.");gpuDevice=await adapter.requestDevice();gpuContext=loupeCanvas.getContext("webgpu");if(!gpuContext)throw new Error("Could not create the HDR magnifier WebGPU canvas.");gpuContext.configure({device:gpuDevice,format:"rgba16float",colorSpace:"srgb",toneMapping:{mode:"extended"},alphaMode:"opaque"});swatchContext=loupeSwatchCanvas.getContext("webgpu");if(!swatchContext)throw new Error("Could not create the HDR color swatch WebGPU canvas.");swatchContext.configure({device:gpuDevice,format:"rgba16float",colorSpace:"srgb",toneMapping:{mode:"extended"},alphaMode:"opaque"});const module=gpuDevice.createShaderModule({code:shaderCode});gpuPipeline=gpuDevice.createRenderPipeline({layout:"auto",vertex:{module,entryPoint:"vs"},fragment:{module,entryPoint:"fs",targets:[{format:"rgba16float"}]},primitive:{topology:"triangle-list"}});gpuUniform=gpuDevice.createBuffer({size:32,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});gpuSwatchUniform=gpuDevice.createBuffer({size:32,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});gpuReady=true;};',
        'window.prepareLoupe=async()=>{await initializeLoupeGpu();};',
        'window.installLoupeFrame=async(base64,width,height)=>{const started=performance.now();const binary=atob(base64);const base64DecodeMs=performance.now()-started;const byteConversionStarted=performance.now();const bytes=new Uint8Array(binary.length);for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);const byteArrayMs=performance.now()-byteConversionStarted;if(bytes.byteLength!==width*height*8)throw new Error("Invalid FP16 monitor snapshot size.");const uint16Started=performance.now();sourcePixels=new Uint16Array(bytes.buffer);sourceWidth=width;sourceHeight=height;const uint16ViewMs=performance.now()-uint16Started;const textureStarted=performance.now();if(!sourceTexture)sourceTexture=gpuDevice.createTexture({size:{width,height},format:"rgba16float",usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});const textureCreateMs=performance.now()-textureStarted;const uploadStarted=performance.now();gpuDevice.queue.writeTexture({texture:sourceTexture},sourcePixels,{bytesPerRow:width*8,rowsPerImage:height},{width,height,depthOrArrayLayers:1});const uploadSubmitMs=performance.now()-uploadStarted;await gpuDevice.queue.onSubmittedWorkDone();const uploadCompleteMs=performance.now()-uploadStarted;console.info("[HDR Loupe] Frame install timing",JSON.stringify({width,height,megabytes:Math.round(bytes.byteLength/10485.76)/100,base64DecodeMs:+base64DecodeMs.toFixed(2),byteArrayMs:+byteArrayMs.toFixed(2),uint16ViewMs:+uint16ViewMs.toFixed(2),textureCreateMs:+textureCreateMs.toFixed(2),uploadSubmitMs:+uploadSubmitMs.toFixed(2),uploadCompleteMs:+uploadCompleteMs.toFixed(2),totalMs:+(performance.now()-started).toFixed(2)}));};',
        'const updateLoupe=async p=>{if(!gpuReady||!sourcePixels)return;const width=240,height=240;const x=sourceTexture.width/2,y=sourceTexture.height/2;const zoom=8;gpuDevice.queue.writeBuffer(gpuUniform,0,new Float32Array([zoom,width,height,x,y,infoMode===2?1:0,0,0]));const group=gpuDevice.createBindGroup({layout:gpuPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:sourceTexture.createView()},{binding:1,resource:{buffer:gpuUniform}}]});const encoder=gpuDevice.createCommandEncoder();const pass=encoder.beginRenderPass({colorAttachments:[{view:gpuContext.getCurrentTexture().createView(),clearValue:{r:0,g:0,b:0,a:1},loadOp:"clear",storeOp:"store"}]});pass.setPipeline(gpuPipeline);pass.setBindGroup(0,group);pass.draw(3);pass.end();gpuDevice.queue.submit([encoder.finish()]);const swatchUniform=new Float32Array([100,loupeSwatchCanvas.width,loupeSwatchCanvas.height,x+0.5,y+0.5,infoMode===2?1:0,0,0]);gpuDevice.queue.writeBuffer(gpuSwatchUniform,0,swatchUniform);const swatchGroup=gpuDevice.createBindGroup({layout:gpuPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:sourceTexture.createView()},{binding:1,resource:{buffer:gpuSwatchUniform}}]});const swatchEncoder=gpuDevice.createCommandEncoder();const swatchPass=swatchEncoder.beginRenderPass({colorAttachments:[{view:swatchContext.getCurrentTexture().createView(),clearValue:{r:0,g:0,b:0,a:1},loadOp:"clear",storeOp:"store"}]});swatchPass.setPipeline(gpuPipeline);swatchPass.setBindGroup(0,swatchGroup);swatchPass.draw(3);swatchPass.end();gpuDevice.queue.submit([swatchEncoder.finish()]);const lx=Math.min(innerWidth-250,p.x+22),ly=Math.min(innerHeight-250,p.y+22);loupe.style.left=Math.max(8,lx)+"px";loupe.style.top=Math.max(8,ly)+"px";document.getElementById("loupe-info").style.left=lx+240+10+280>innerWidth?"-290px":"250px";const px=Math.max(0,Math.min(sourceWidth-1,Math.floor(x))),py=Math.max(0,Math.min(sourceHeight-1,Math.floor(y))),offset=(py*sourceWidth+px)*4,bits=[sourcePixels[offset],sourcePixels[offset+1],sourcePixels[offset+2]];const toFloat=v=>{const sign=(v&0x8000)?-1:1,exponent=(v>>>10)&31,fraction=v&1023;if(exponent===0)return sign*Math.pow(2,-14)*fraction/1024;if(exponent===31)return fraction===0?sign*Infinity:NaN;return sign*Math.pow(2,exponent-15)*(1+fraction/1024);};const hdrValues=bits.map(toFloat),display=hdrValues.map(v=>{const mapped=Math.max(0,v)/(1+Math.max(0,v)),srgb=mapped<=0.0031308?mapped*12.92:1.055*Math.pow(mapped,1/2.4)-0.055;return Math.max(0,Math.min(255,Math.round(srgb*255)));}),isSdr=infoMode===2,values=isSdr?display:hdrValues;["r","g","b"].forEach((channel,index)=>{const bar=isSdr?values[index]/255*100:Math.min(100,Math.log1p(Math.max(0,values[index])*80)/Math.log1p(10000)*100);document.getElementById("loupe-"+channel+"-fill").style.width=bar+"%";});loupeSwatch.style.backgroundColor="transparent";document.getElementById("loupe-rgb-hex").textContent="#"+display.map(v=>v.toString(16).padStart(2,"0").toUpperCase()).join("");document.getElementById("loupe-r-value").textContent=Number.isFinite(values[0])?values[0].toFixed(4):"—";document.getElementById("loupe-g-value").textContent=Number.isFinite(values[1])?values[1].toFixed(4):"—";document.getElementById("loupe-b-value").textContent=Number.isFinite(values[2])?values[2].toFixed(4):"—";["r","g","b"].forEach((channel,index)=>{document.getElementById("loupe-"+channel+"-hex").textContent=isSdr?display[index].toString(16).padStart(2,"0").toUpperCase():"0x"+bits[index].toString(16).padStart(4,"0").toUpperCase();});coordinates.textContent="Desktop: "+Math.round(window.__desktopX+p.x)+", "+Math.round(window.__desktopY+p.y);if(!loupeHasFrame){await gpuDevice.queue.onSubmittedWorkDone();await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));loupe.style.visibility="visible";loupeHasFrame=true;}};',
        'document.getElementById("loupe-info").style.display="block";document.getElementById("loupe-info").classList.add("hint-mode");let currentLoupePoint=null;window.updateLoupeAtCurrentPointer=()=>{if(currentLoupePoint)void updateLoupe(currentLoupePoint);};window.setInitialSelection=initialSelection=>{windowSelection=initialSelection&&initialSelection.width>=8&&initialSelection.height>=8?initialSelection:{x:0,y:0,width:innerWidth,height:innerHeight};selectionMode="window";applySelection(windowSelection);};window.setWindowSelection=selection=>{windowSelection=selection&&selection.width>=8&&selection.height>=8?selection:{x:0,y:0,width:innerWidth,height:innerHeight};selectionMode="window";applySelection(windowSelection);};window.enableSelection=async(initialPoint,initialSelection)=>{if(initialPoint&&initialPoint.x>=0&&initialPoint.y>=0&&initialPoint.x<innerWidth&&initialPoint.y<innerHeight){currentLoupePoint=initialPoint;await updateLoupe(initialPoint);}if(initialSelection)window.setInitialSelection(initialSelection);sourceReady=true;document.body.style.cursor="crosshair";};const point=e=>({x:Math.max(0,Math.min(innerWidth,e.clientX)),y:Math.max(0,Math.min(innerHeight,e.clientY))});const updateShade=(x,y,w,h)=>{const W=innerWidth,H=innerHeight;shade.setAttribute("viewBox",`0 0 ${W} ${H}`);shadePath.setAttribute("d",`M0 0H${W}V${H}H0Z M${x} ${y}H${x+w}V${y+h}H${x}Z`);shadeRect={x,y,w,h};shade.style.display="block";};const applySelection=rect=>{box.style.display="block";box.style.left=rect.x+"px";box.style.top=rect.y+"px";box.style.width=rect.width+"px";box.style.height=rect.height+"px";box.style.background="transparent";box.style.mixBlendMode="normal";box.style.borderColor="#39b9ff";box.style.boxShadow="0 0 0 1px rgba(255,255,255,.55)";updateShade(rect.x,rect.y,rect.width,rect.height);};const toggleSelection=p=>{if(selectionMode!=="monitor"){selectionMode="monitor";applySelection({x:0,y:0,width:innerWidth,height:innerHeight});return;}selectionMode="window-pending";document.title="LUMASCOPE_WINDOW_AT:"+encodeURIComponent(JSON.stringify({x:p.x,y:p.y,sequence:++windowCycleSequence}));};addEventListener("resize",()=>{if(shadeRect)updateShade(shadeRect.x,shadeRect.y,shadeRect.w,shadeRect.h);});',
        'addEventListener("keydown",e=>{if((e.key==="h"||e.key==="H")&&!e.repeat&&!e.ctrlKey&&!e.altKey&&!e.metaKey){e.preventDefault();infoMode=(infoMode+1)%4;const panel=document.getElementById("loupe-info");panel.style.display="block";panel.classList.toggle("hint-mode",infoMode===0);panel.classList.toggle("help-mode",infoMode===3);const title=document.getElementById("loupe-info-title");title.lastChild.textContent=infoMode===2?"SDR RGB · sRGB":"HDR RGB · FP16/scRGB";document.getElementById("loupe-linear-label").textContent=infoMode===2?"sRGB":"scRGB";if(currentLoupePoint)void updateLoupe(currentLoupePoint);return;}if(e.key==="Enter"&&!e.repeat&&!e.ctrlKey&&!e.altKey&&!e.metaKey){e.preventDefault();finishSelection(e.shiftKey?"save-hdr":"copy-sdr");}});addEventListener("contextmenu",e=>e.preventDefault());addEventListener("pointerdown",e=>{if(!sourceReady||selectionFinished)return;if(e.button===2){e.preventDefault();finishSelection(e.shiftKey?"save-hdr":"copy-sdr");return;}if(e.button!==0)return;start=point(e);dragStartedAt=performance.now();try{e.target.setPointerCapture(e.pointerId)}catch{}});',
        'document.documentElement.addEventListener("pointerleave",()=>{loupe.style.visibility="hidden";});addEventListener("pointermove",e=>{if(!sourceReady||selectionFinished)return;const p=point(e);currentLoupePoint=p;loupe.style.visibility="visible";updateLoupe(p);if(!start)return;const x=Math.min(start.x,p.x),y=Math.min(start.y,p.y),w=Math.abs(start.x-p.x),h=Math.abs(start.y-p.y);if(w===0||h===0)return;box.style.display="block";box.style.left=x+"px";box.style.top=y+"px";box.style.width=w+"px";box.style.height=h+"px";updateShade(x,y,w,h);});',
        'const complete=e=>{if(!sourceReady||!start||selectionFinished)return;const p=point(e),x=Math.min(start.x,p.x),y=Math.min(start.y,p.y),w=Math.abs(p.x-start.x),h=Math.abs(p.y-start.y);start=null;if(w<8||h<8){toggleSelection(p);return;}lastDragDurationMs=performance.now()-dragStartedAt;selectionMode="custom";applySelection({x,y,width:w,height:h});};const finishSelection=action=>{if(!sourceReady||selectionFinished)return;const rect=shadeRect||{x:0,y:0,w:innerWidth,h:innerHeight};if(rect.w<8||rect.h<8)return;selectionFinished=true;box.style.background="rgba(255,255,255,.22)";box.style.mixBlendMode="difference";box.style.borderColor="#fff";box.style.boxShadow="0 0 0 1px rgba(0,0,0,.8)";document.title="LUMASCOPE_RECTANGLE:"+encodeURIComponent(JSON.stringify({x:rect.x,y:rect.y,width:rect.w,height:rect.h,dragDurationMs:lastDragDurationMs,action}));};',
        'addEventListener("pointerup",e=>{if(e.button===0)complete(e)});addEventListener("mouseup",e=>{if(e.button===0)complete(e)});',
        '})();</script></body></html>'
      ].join('');
      markPreparationStage('htmlBuild');
      const window = new BrowserWindow({
        x: display.bounds.x, y: display.bounds.y, width: display.bounds.width, height: display.bounds.height,
        frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false,
        resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
        skipTaskbar: true, alwaysOnTop: true, focusable: true, show: false,
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
      });
      windows.push(window);
      const selectionOverlayHandle = Number(window.getNativeWindowHandle().readBigUInt64LE(0));
      if (Number.isSafeInteger(selectionOverlayHandle) && selectionOverlayHandle > 0) {
        selectionOverlayHandles.push(selectionOverlayHandle);
        captureSelectionOverlayHandles.add(selectionOverlayHandle);
      }
      window.setAlwaysOnTop(true, 'screen-saver');
      window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      window.webContents.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && input.key === 'Escape') { event.preventDefault(); finish(); }
      });
      window.webContents.on('page-title-updated', (event, title) => {
        const windowPrefix = 'LUMASCOPE_WINDOW_AT:';
        if (title.startsWith(windowPrefix)) {
          event.preventDefault();
          try {
            const requestedPoint = JSON.parse(decodeURIComponent(title.slice(windowPrefix.length))) as { x: number; y: number; sequence: number };
            if (![requestedPoint.x, requestedPoint.y, requestedPoint.sequence].every(Number.isFinite)) return;
            const physicalX = activeMonitor.left + Math.round(requestedPoint.x * display.scaleFactor);
            const physicalY = activeMonitor.top + Math.round(requestedPoint.y * display.scaleFactor);
            const bounds = getWindowBoundsAtPoint(physicalX, physicalY);
            const script = 'window.setWindowSelection(' + JSON.stringify(bounds) + ')';
            void window.webContents.executeJavaScript(script, true).catch(() => undefined);
          } catch {
            void window.webContents.executeJavaScript('window.setWindowSelection(null)', true).catch(() => undefined);
          }
          return;
        }
        const prefix = 'LUMASCOPE_RECTANGLE:';
        if (!title.startsWith(prefix)) return;
        event.preventDefault();
        try {
          const selected = JSON.parse(decodeURIComponent(title.slice(prefix.length))) as { x: number; y: number; width: number; height: number; dragDurationMs: number; action: "copy-sdr" | "save-hdr" };
          if (![selected.x, selected.y, selected.width, selected.height].every(Number.isFinite)
            || selected.x < 0 || selected.y < 0 || selected.width < 8 || selected.height < 8
            || (selected.action !== "copy-sdr" && selected.action !== "save-hdr")) {
            finish(undefined, new Error('The selected rectangle is invalid.'));
            return;
          }
          const scale = display.scaleFactor || 1;
          const monitor = displayMonitors[0];
          finish({
            deviceName: monitor.deviceName || ('Display ' + (position + 1)),
            monitorHandle: String(monitor.handle),
            screenWidth: Math.round(display.bounds.width * scale),
            screenHeight: Math.round(display.bounds.height * scale),
            scaleFactor: scale,
            displayBounds: { ...display.bounds },
            x: Math.round(selected.x * scale), y: Math.round(selected.y * scale),
            width: Math.round(selected.width * scale), height: Math.round(selected.height * scale),
            dragDurationMs: selected.dragDurationMs,
            selectionReceivedAt: performance.now(),
            action: selected.action
          });
        } catch (error) {
          finish(undefined, error instanceof Error ? error : new Error(String(error)));
        }
      });
      window.on('closed', () => {
        if (!settled && windows.every(item => item.isDestroyed())) finish();
      });
      const htmlPath = path.join(htmlDirectory, 'selection-' + position + '.html');
      void fs.writeFile(htmlPath, html, 'utf8')
        .then(() => { markPreparationStage('htmlWrite'); return window.loadFile(htmlPath); })
        .then(async () => {
          markPreparationStage('windowLoad');
          if (settled || window.isDestroyed()) return;
          readyCount++;
          if (readyCount !== 1 || preparingAndShowing) return;
          preparingAndShowing = true;
          try {
            // Draw the initial window frame before showing the overlay. It provides
            // immediate mode feedback while the first DXGI loupe frame is initializing.
            const initialSelectionScript = 'window.setInitialSelection(' + JSON.stringify(initialWindowBounds) + ')';
            await windows[0].webContents.executeJavaScript(initialSelectionScript, true);
            // Content protection keeps the selection overlay out of desktop capture.
            for (const selectionWindow of windows) {
              selectionWindow.setContentProtection(true);
              selectionWindow.showInactive();
            }
            markPreparationStage('selectionWindowShow');
            // Let the selection window reach the compositor while DXGI initializes.
            // The first frame may arrive before this settles; activation waits for both.
            const postShowSettleStartedAt = performance.now();
            const postShowSettle = new Promise<void>(resolve => setTimeout(resolve, 180));
            const selectionWindow = windows[0];
            if (!selectionWindow || settled || selectionWindow.isDestroyed()) return;
            const selectionDisplay = display;
            const initialPoint = { x: cursor.x - selectionDisplay.bounds.x, y: cursor.y - selectionDisplay.bounds.y };
            // Start WebGPU initialization only after the overlay is visible, in parallel
            // with native DXGI startup. The first frame callback waits for this promise.
            const webGpuPrepareStartedAt = performance.now();
            const webGpuPrepare = selectionWindow.webContents.executeJavaScript('window.prepareLoupe()', true)
              .then(() => {
                preparationStages['webGpuPrepare'] = Math.round((performance.now() - webGpuPrepareStartedAt) * 10) / 10;
              });
            void webGpuPrepare.catch(() => undefined);
            let firstFrameResolve: (() => void) | null = null;
            let firstFrameReject: ((error: Error) => void) | null = null;
            let firstFrameTimeout: NodeJS.Timeout | null = null;
            const firstFrame = new Promise<void>((resolve, reject) => {
              firstFrameResolve = () => { if (firstFrameTimeout) clearTimeout(firstFrameTimeout); resolve(); };
              firstFrameReject = error => { if (firstFrameTimeout) clearTimeout(firstFrameTimeout); reject(error); };
              firstFrameTimeout = setTimeout(() => firstFrameReject?.(new Error('Native DXGI loupe did not deliver its first crop within 5 seconds.')), 5000);
            });
            // The start operation can fail before the first-frame await below. Attach
            // a rejection observer immediately; the original promise is still awaited
            // later so the failure reaches this selection flow's catch handler.
            void firstFrame.catch(() => undefined);
            let firstFrameInstalled = false;
            let firstFrameInstallMs = 0;
            const dxgiStartAt = performance.now();
            await dxgiLoupeHost.start(displayMonitors[0].deviceName, async frame => {
              if (settled || selectionWindow.isDestroyed()) return;
              try {
                await webGpuPrepare;
                if (settled || selectionWindow.isDestroyed()) return;
                const frameInstallStartedAt = performance.now();
                const frameBase64 = Buffer.from(frame.pixels.buffer, frame.pixels.byteOffset, frame.pixels.byteLength).toString('base64');
                const installScript = '(async()=>{try{await window.installLoupeFrame(' + JSON.stringify(frameBase64) + ',268,268);return null;}catch(error){return {message:String(error),stack:error&&error.stack?String(error.stack):""};}})()';
                const installError = await selectionWindow.webContents.executeJavaScript(installScript, true) as { message?: string; stack?: string } | null;
                if (installError?.message) throw new Error('DXGI loupe frame installation failed: ' + installError.message + (installError.stack ? '\\n' + installError.stack : ''));
                if (!firstFrameInstalled) {
                  const frameUploadMs = performance.now() - frameInstallStartedAt;
                  await postShowSettle;
                  const activationStartedAt = performance.now();
                  const enableScript = '(async()=>{try{await window.enableSelection(' + JSON.stringify(initialPoint) + ',' + JSON.stringify(initialWindowBounds) + ');return null;}catch(error){return {message:String(error),stack:error&&error.stack?String(error.stack):""};}})()';
                  const enableError = await selectionWindow.webContents.executeJavaScript(enableScript, true) as { message?: string; stack?: string } | null;
                  if (enableError?.message) throw new Error('DXGI loupe selection activation failed: ' + enableError.message + (enableError.stack ? '\\n' + enableError.stack : ''));
                  firstFrameInstalled = true;
                  firstFrameInstallMs = Math.round((frameUploadMs + performance.now() - activationStartedAt) * 10) / 10;
                  firstFrameResolve?.();
                  firstFrameResolve = null;
                } else {
                  await selectionWindow.webContents.executeJavaScript('window.updateLoupeAtCurrentPointer()', true);
                }
              } catch (error) {
                const failure = error instanceof Error ? error : new Error(String(error));
                firstFrameReject?.(failure);
                firstFrameReject = null;
                finish(undefined, failure);
              }
            }, error => {
              firstFrameReject?.(error);
              firstFrameReject = null;
              finish(undefined, error);
            });
            preparationStages['dxgiStartReady'] = Math.round((performance.now() - dxgiStartAt) * 10) / 10;
            const firstFrameWaitStartedAt = performance.now();
            await firstFrame;
            preparationStages['postShowSettle'] = Math.round((performance.now() - postShowSettleStartedAt) * 10) / 10;
            preparationStages['firstFrameWaitAfterReady'] = Math.round((performance.now() - firstFrameWaitStartedAt) * 10) / 10;
            if (settled) return;
            windows[0]?.focus();
            // Keep the desktop dimmed until the captured FP16 frame is installed and
            // the magnifier has been rendered at the current pointer position.
            App.restoreCaptureDimOverlay();
            preparationStages['firstFrameInstall'] = firstFrameInstallMs;
            preparationStages['totalPreparation'] = Math.round((performance.now() - preparationStartedAt) * 10) / 10;
            console.info('[Capture Rectangle] selection preparation timing', preparationStages);
          } catch (error) {
            finish(undefined, error instanceof Error ? error : new Error(String(error)));
          }
        })
        .catch(error => finish(undefined, error instanceof Error ? error : new Error(String(error))));
    }
  });
};

const captureRectangleFrame = async (ownerWindow?: Electron.BrowserWindow | null, nativeSdrOutput = false): Promise<CapturedHdrFrame> => {
  const selectionStarted = performance.now();
  const selection = await selectCaptureRectangle(ownerWindow);
  const selectionResolvedAt = performance.now();
  console.info('[Capture Rectangle] selection timing', {
    totalMs: Math.round((selectionResolvedAt - selectionStarted) * 10) / 10,
    dragMs: Math.round(selection.dragDurationMs * 10) / 10,
    resumeAfterSelectionEventMs: Math.round((selectionResolvedAt - selection.selectionReceivedAt) * 10) / 10,
    width: selection.width,
    height: selection.height
  });
  pendingRectangleFeedbackBounds = {
    x: Math.round(selection.displayBounds.x + selection.x / selection.scaleFactor),
    y: Math.round(selection.displayBounds.y + selection.y / selection.scaleFactor),
    width: Math.round(selection.width / selection.scaleFactor),
    height: Math.round(selection.height / selection.scaleFactor)
  };
  // Keep the selected bounds pending until the native clipboard write succeeds.
  // selectCaptureRectangle already converts the CSS selection to physical pixels.
  // Apply the scale only to the small visual-border inset, never to the coordinates again.
  const scale = selection.scaleFactor;
  const horizontalInset = Math.max(1, Math.ceil(2 * scale));
  const bottomInset = Math.max(1, Math.ceil(2 * scale));
  const left = Math.max(0, selection.x + horizontalInset);
  const top = Math.max(0, selection.y);
  const width = selection.width - horizontalInset * 2;
  const height = selection.height - bottomInset;
  if (width < 8 || height < 8) throw new Error('The selected rectangle is outside the display.');
  const captureStarted = performance.now();
  if (nativeSdrOutput) {
    try {
      const capturedSdr = await captureDxgiLoupeRegionSdr(left, top, width, height);
      console.info('[Capture Rectangle] GPU SDR conversion', {
        width: capturedSdr.width,
        height: capturedSdr.height,
        durationMs: Math.round((performance.now() - captureStarted) * 10) / 10,
        pixelBytes: capturedSdr.pixels.byteLength
      });
      return {
        targetKey: 'rectangle', width: capturedSdr.width, height: capturedSdr.height,
        buffer: Buffer.from(capturedSdr.pixels.buffer, capturedSdr.pixels.byteOffset, capturedSdr.pixels.byteLength),
        pixelFormat: 'bgra8', selectionAction: selection.action
      };
    } catch (error) {
      console.error('[Capture Rectangle] GPU SDR conversion failed.',
        error instanceof Error ? error.message : String(error));
      throw error;
    }
  }
  let captured: Awaited<ReturnType<typeof captureDxgiLoupeRegion>>;
  try {
    captured = await captureDxgiLoupeRegion(left, top, width, height);
  } catch (error) {
    pendingRectangleFeedbackBounds = null;
    pendingRectangleSelectionCleanup?.();
    throw error;
  }
  const capturePixels = captured.pixels;
  let nonBlackSamples = 0;
  for (let index = 0; index < capturePixels.length; index += 256) {
    if (capturePixels[index] !== 0 || capturePixels[index + 1] !== 0 || capturePixels[index + 2] !== 0) nonBlackSamples++;
  }
  const centerOffset = (Math.floor(captured.height / 2) * captured.width + Math.floor(captured.width / 2)) * 4;
  console.info('[Capture Rectangle] DXGI readback', {
    device: selection.deviceName,
    width: captured.width,
    height: captured.height,
    durationMs: Math.round((performance.now() - captureStarted) * 10) / 10,
    nonBlackSamples,
    sampledPixels: Math.ceil(capturePixels.length / 256),
    centerRgba16: Array.from(capturePixels.subarray(centerOffset, centerOffset + 4))
  });
  const frame: CapturedHdrFrame = {
    targetKey: 'rectangle', width: captured.width, height: captured.height,
    buffer: Buffer.from(captured.pixels.buffer, captured.pixels.byteOffset, captured.pixels.byteLength)
  };
  cachedHdrFrame = frame;
  return frame;
};

const showRectangleCaptureSuccessFeedback = (): void => {
  const bounds = pendingRectangleFeedbackBounds;
  pendingRectangleFeedbackBounds = null;
  if (!bounds || bounds.width < 8 || bounds.height < 8) {
    pendingRectangleSelectionCleanup?.();
    return;
  }

  const feedback = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    backgroundColor: '#8039b9ff',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false
  });
  feedback.setAlwaysOnTop(true, 'screen-saver');
  feedback.setIgnoreMouseEvents(true);
  feedback.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  feedback.on('closed', () => {
    if (rectangleFeedbackWindow === feedback) rectangleFeedbackWindow = null;
  });
  if (rectangleFeedbackWindow && !rectangleFeedbackWindow.isDestroyed()) rectangleFeedbackWindow.destroy();
  rectangleFeedbackWindow = feedback;

  // Use the native transparent window background for the three flashes.
  // Loading a data URL here delayed the completion signal after clipboard success.
  feedback.setOpacity(0.48);
  feedback.showInactive();
  let flash = 0;
  const toggleFlash = (): void => {
    if (feedback.isDestroyed()) return;
    flash++;
    if (flash >= 6) {
      feedback.destroy();
      pendingRectangleSelectionCleanup?.();
      return;
    }
    feedback.setOpacity(flash % 2 === 0 ? 0.48 : 0);
    setTimeout(toggleFlash, 55);
  };
  setTimeout(toggleFlash, 55);
};

const captureTargetFrame = async (target: CaptureTarget, ownerWindow?: Electron.BrowserWindow | null): Promise<CapturedHdrFrame> => {
  if (target.kind === 'monitor') {
    const appWindows=[App.mainWindow,App.capturePreviewWindow,App.mapWindow]
      .filter((window):window is Electron.BrowserWindow=>!!window&&!window.isDestroyed());
    const states=appWindows.map(window=>({window,visible:window.isVisible(),focused:window.isFocused()}));
    const restoreWindow=states.find(item=>item.focused)?.window
      ?? (ownerWindow&&!ownerWindow.isDestroyed()?ownerWindow:states.find(item=>item.visible)?.window);
    try {
      for(const item of states) if(item.visible) item.window.hide();
      await new Promise(resolve=>setTimeout(resolve,180));
      return await captureHdrFrame(target);
    } finally {
      for(const item of states) if(item.visible&&!item.window.isDestroyed()) item.window.showInactive();
      if(restoreWindow&&!restoreWindow.isDestroyed()){
        if(restoreWindow.isMinimized()) restoreWindow.restore();
        restoreWindow.show();
        restoreWindow.focus();
      }
    }
  }
  if (target.kind === 'top-window') return captureTopWindowFrame(target.includeAppWindows === true, ownerWindow);
  if (target.kind === 'rectangle') return captureRectangleFrame(ownerWindow);
  if (target.kind === 'window') {
    const state = queryCaptureWindowState(target.handle);
    if (!state.exists || state.minimized) throw new Error('The selected application window is no longer available or is minimized.');
    enumerateTopLevelWindows();
    if (latestWindowVisibility.get(target.handle) !== true) {
      throw new Error('The selected application window is partially or fully covered. Bring it fully to the front and try again.');
    }
    return cropWindowFromMonitorFrame(target.handle, captureTargetKey(target));
  }
  return captureHdrFrame(target);
};

const summarizeVipsImageSamples = (image: Vips.Image) => {
  const pixels = image.writeToMemory();
  const channelCount = image.bands;
  const channels = Array.from({ length: channelCount }, (_, channel) => ({
    channel: [ 'R', 'G', 'B', 'A' ][channel] ?? String(channel),
    min: Infinity,
    max: -Infinity,
    sum: 0,
    samples: 0,
    nonFinite: 0,
    histogram16: new Array<number>(16).fill(0)
  }));

  for (let offset = 0; offset + channelCount <= pixels.length; offset += channelCount) {
    for (let channel = 0; channel < channelCount; channel++) {
      const value = Number(pixels[offset + channel]);
      const stats = channels[channel];
      if (!Number.isFinite(value)) {
        stats.nonFinite++;
        continue;
      }
      stats.min = Math.min(stats.min, value);
      stats.max = Math.max(stats.max, value);
      stats.sum += value;
      stats.samples++;
    }
  }

  for (let offset = 0; offset + channelCount <= pixels.length; offset += channelCount) {
    for (let channel = 0; channel < channelCount; channel++) {
      const value = Number(pixels[offset + channel]);
      const stats = channels[channel];
      if (!Number.isFinite(value) || stats.samples === 0) continue;
      const range = stats.max - stats.min;
      const bin = range === 0 ? 0 : Math.min(15, Math.max(0, Math.floor((value - stats.min) / range * 16)));
      stats.histogram16[bin]++;
    }
  }

  return {
    width: image.width,
    height: image.height,
    bands: image.bands,
    format: image.format,
    interpretation: image.interpretation,
    channels: channels.map(({ sum, ...stats }) => ({
      ...stats,
      min: Number.isFinite(stats.min) ? stats.min : null,
      max: Number.isFinite(stats.max) ? stats.max : null,
      mean: stats.samples > 0 ? sum / stats.samples : null
    }))
  };
};

const readUhdrGainmapMetadata = (image: Vips.Image) => {
  const fields = image.getFields();
  const available = new Set<string>();
  for (let index = 0; index < fields.size(); index++) {
    available.add(fields.get(index));
  }

  const metadata: Record<string, unknown> = {};
  const arrayFields = [
    'gainmap-max-content-boost',
    'gainmap-min-content-boost',
    'gainmap-gamma',
    'gainmap-offset-sdr',
    'gainmap-offset-hdr'
  ];
  const doubleFields = [
    'gainmap-hdr-capacity-min',
    'gainmap-hdr-capacity-max'
  ];
  const intFields = [ 'gainmap-use-base-cg', 'gainmap-scale-factor' ];

  const read = (field: string, method: string) => {
    if (!available.has(field)) {
      metadata[field] = { present: false };
      return;
    }
    try {
      const getter = (image as unknown as Record<string, unknown>)[method];
      if (typeof getter !== 'function') {
        metadata[field] = { present: true, readError: method + ' is not exposed by wasm-vips' };
        return;
      }
      const value = (getter as (name: string) => unknown).call(image, field);
      metadata[field] = {
        present: true,
        value: value && typeof value === 'object'
          && typeof (value as { size?: unknown }).size === 'function'
          && typeof (value as { get?: unknown }).get === 'function'
          ? Array.from(
            { length: (value as { size(): number }).size() },
            (_, index) => (value as { get(index: number): unknown }).get(index)
          )
          : value
      };
    } catch (error) {
      metadata[field] = {
        present: true,
        readError: error instanceof Error ? error.message : String(error)
      };
    }
  };

  for (const field of arrayFields) read(field, 'getArrayDouble');
  for (const field of doubleFields) read(field, 'getDouble');
  for (const field of intFields) read(field, 'getInt');

  return {
    availableGainmapFields: Array.from(available).filter(field => field.startsWith('gainmap-') || field === 'gainmap-data'),
    values: metadata
  };
};

const logUhdrFileDiagnostics = (vips: typeof Vips, outputPath: string): void => {
  try {
    using encoded = vips.Image.newFromFile(outputPath, { access: 'random' });
    using gainmap = encoded.gainmap;

    console.info('[UHDR SDR Base]', summarizeVipsImageSamples(encoded));
    console.info('[UHDR Gainmap Metadata]', readUhdrGainmapMetadata(encoded));

    if (gainmap) {
      console.info('[UHDR Gainmap]', summarizeVipsImageSamples(gainmap));
    } else {
      console.warn('[UHDR Gainmap] libvips did not expose a decoded gainmap image.');
    }
  } catch (error) {
    console.error('[UHDR Diagnostic] Could not inspect the encoded Ultra HDR JPEG:', {
      outputPath,
      error: error instanceof Error ? error.message : String(error)
    });
  }
};

const getHdrFrame = async (target: CaptureTarget, ownerWindow?: Electron.BrowserWindow | null): Promise<CapturedHdrFrame> => {
  const key = captureTargetKey(target, ownerWindow);
  if (cachedHdrFrame?.targetKey === key) {
    // console.info('[HDR Capture] reuse cached FP16 HDR frame');
    return cachedHdrFrame;
  }
  return captureTargetFrame(target, ownerWindow);
};
const halfConversionBuffer = new ArrayBuffer(4);
const halfConversionFloat = new Float32Array(halfConversionBuffer);
const halfConversionBits = new Uint32Array(halfConversionBuffer);

const applyGammaCorrection = (value: number, gamma: number): number =>
  value < 0 ? -Math.pow(-value, gamma) : Math.pow(value, gamma);

const floatToHalf = (value: number): number => {
  halfConversionFloat[0] = value;
  const bits = halfConversionBits[0];
  const sign = (bits >>> 16) & 0x8000;
  const exponent = ((bits >>> 23) & 0xff) - 127 + 15;
  let mantissa = bits & 0x7fffff;
  if (exponent <= 0) {
    if (exponent < -10) {
      return sign;
    }
    mantissa = (mantissa | 0x800000) >> (1 - exponent);
    return sign | ((mantissa + 0x1000) >> 13);
  }
  if (exponent >= 31) {
    return sign | 0x7c00 | (mantissa ? 0x0200 : 0);
  }
  return sign | (exponent << 10) | ((mantissa + 0x1000) >> 13);
};

export default class ElectronEvents {
  static bootstrapElectronEvents(): Electron.IpcMain {
    // Measure main-process event-loop stalls independently of renderer responsiveness.
    let expectedTick = Date.now() + 250;
    let previousCpuUsage = process.cpuUsage();
    const eventLoopMonitor = setInterval(() => {
      const now = Date.now();
      const delayMs = now - expectedTick;
      expectedTick = now + 250;
      if (delayMs >= 150) {
        const currentCpuUsage = process.cpuUsage();
        const cpuMs = (
          currentCpuUsage.user - previousCpuUsage.user
          + currentCpuUsage.system - previousCpuUsage.system
        ) / 1000;
        previousCpuUsage = currentCpuUsage;
        const memory = process.memoryUsage();
        console.warn(`[Performance] Main event-loop lag ${Math.round(delayMs)}ms`, {
          cpuMs: Number(cpuMs.toFixed(1)),
          heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
          rssMb: Math.round(memory.rss / 1024 / 1024)
        });
      } else {
        previousCpuUsage = process.cpuUsage();
      }
    }, 250);
    eventLoopMonitor.unref();

    // Capture a short startup CPU profile in the main process. Event-loop lag
    // and process CPU usage show that the main thread is busy, but do not
    // identify which synchronous function is consuming the time.
    const cpuProfileSession = new inspector.Session();
    try {
      cpuProfileSession.connect();
      cpuProfileSession.post('Profiler.enable', enableError => {
        if (enableError) {
          console.warn('[Performance] Could not enable startup CPU profiler:', enableError.message);
          cpuProfileSession.disconnect();
          return;
        }
        cpuProfileSession.post('Profiler.start', startError => {
          if (startError) {
            console.warn('[Performance] Could not start startup CPU profiler:', startError.message);
            cpuProfileSession.disconnect();
            return;
          }
          const profileTimer = setTimeout(() => {
            cpuProfileSession.post('Profiler.stop', (stopError, response) => {
              try {
                if (stopError) {
                  console.warn('[Performance] Could not stop startup CPU profiler:', stopError.message);
                  return;
                }
                const profile = (response as unknown as {
                  profile?: {
                    nodes: Array<{
                      id: number;
                      callFrame: { functionName?: string; url?: string; lineNumber?: number; columnNumber?: number };
                    }>;
                    samples?: number[];
                    timeDeltas?: number[];
                  };
                } | undefined)?.profile;
                if (!profile) return;
                const nodes = new Map(profile.nodes.map(node => [node.id, node]));
                const totals = new Map<number, { samples: number; sampledUs: number }>();
                for (let index = 0; index < (profile.samples?.length ?? 0); index++) {
                  const id = profile.samples![index];
                  const current = totals.get(id) ?? { samples: 0, sampledUs: 0 };
                  current.samples++;
                  current.sampledUs += profile.timeDeltas?.[index] ?? 1000;
                  totals.set(id, current);
                }
                const hottest = [...totals.entries()]
                  .map(([id, total]) => {
                    const frame = nodes.get(id)?.callFrame;
                    return {
                      function: frame?.functionName || '(anonymous)',
                      url: frame?.url || '',
                      line: frame?.lineNumber === undefined ? null : frame.lineNumber + 1,
                      samples: total.samples,
                      sampledMs: Number((total.sampledUs / 1000).toFixed(1))
                    };
                  })
                  .sort((left, right) => right.sampledMs - left.sampledMs)
                  .slice(0, 25);
                console.info('[Performance] STARTUP MAIN CPU PROFILE', JSON.stringify({
                  durationMs: profile.timeDeltas?.reduce((sum, value) => sum + value, 0)
                    ? Number((profile.timeDeltas.reduce((sum, value) => sum + value, 0) / 1000).toFixed(1))
                    : 15000,
                  samples: profile.samples?.length ?? 0,
                  hottest
                }));
              } finally {
                cpuProfileSession.disconnect();
              }
            });
          }, 15000);
          profileTimer.unref();
        });
      });
    } catch (error) {
      console.warn('[Performance] Startup CPU profiler unavailable:', error);
      cpuProfileSession.disconnect();
    }

    ipcMain.handle('Diagnostics.ping', (event): { receivedAt: number; windowRole: string } => {
      const senderWindow = BrowserWindow.fromWebContents(event.sender);
      const windowRole = senderWindow === App.mainWindow ? 'main'
        : senderWindow === App.mapWindow ? 'location'
        : senderWindow === App.mapOverlayWindow ? 'location-overlay'
        : senderWindow === App.capturePreviewWindow ? 'capture-preview'
        : 'unknown';
      return { receivedAt: Date.now(), windowRole };
    });

    const injector = Injector.getInstance();

    IpcRegistry
      .getInstance()
      .registerIpcHandlers(
        ipcMain,
        [
          injector.inject('Dialogs'),
          injector.inject('Exif'),
          injector.inject('FileSystem'),
          injector.inject('ProcessManager'),
          injector.inject('CacheManager'),
          injector.inject('HdrSourceManager'),
          injector.inject('Histogram'),
          injector.inject('OfflineMapManager'),
          injector.inject('OsmAndManager'),
          injector.inject('OsmAndAtlasManager'),
          injector.inject('MapsforgeManager'),
          injector.inject('GarminImgManager'),
          injector.inject('ValhallaManager')
        ]
      );

    return ipcMain;
  }
}

ipcMain.handle('openFolder', async (): Promise<FileListing> => {
  const result = await dialog.showOpenDialog({ properties: [ 'openDirectory' ] });

  if (!result.canceled && result.filePaths.length > 0) {
    const folder = result.filePaths[0];

    return {
      success: true,
      data: {
        folder,
        files: await readFolder(folder)
      }
    };
  }

  return { success: false, errorMessage: '' };
});

ipcMain.handle('openFile', async (): Promise<FileListing> => {
  const result = await dialog.showOpenDialog({
    properties: [ 'openFile' ],
    filters: [ { name: 'Images', extensions: supportedFileExtensions } ]
  });

  if (!result.canceled && result.filePaths.length > 0) {
    const fileName = result.filePaths[0];
    const folder = path.dirname(fileName);

    return {
      success: true,
      data: {
        folder,
        files: await readFolder(folder),
        selected: fileName
      }
    };
  }

  return { success: false, errorMessage: '' };
});

ipcMain.handle('openFileFromArgs', async (_: IpcMainInvokeEvent, fileName: string): Promise<FileListing> => {
  const folder = path.dirname(fileName);

  return {
    success: true,
    data: {
      folder,
      files: await readFolder(folder),
      selected: fileName
    }
  };
});

ipcMain.handle('Loupe.capture', async () => {
  if (process.platform !== 'win32' || !App.mainWindow || App.mainWindow.isDestroyed()) {
    throw new Error('DXGI loupe capture is unavailable: a live Windows application window is required.');
  }
  const windowBounds = App.mainWindow.getBounds();
  const contentBounds = App.mainWindow.getContentBounds();
  const display = screen.getDisplayMatching(windowBounds);
  const monitors = enumerateDxgiMonitors();
  const expectedWidth = Math.round(display.bounds.width * display.scaleFactor);
  const expectedHeight = Math.round(display.bounds.height * display.scaleFactor);
  const expectedLeft = Math.round(display.bounds.x * display.scaleFactor);
  const expectedTop = Math.round(display.bounds.y * display.scaleFactor);
  const monitor = monitors.find(item =>
    Math.abs(item.left - expectedLeft) <= 2 && Math.abs(item.top - expectedTop) <= 2
    && Math.abs(item.width - expectedWidth) <= 2 && Math.abs(item.height - expectedHeight) <= 2
  );
  if (!monitor?.deviceName) throw new Error('Could not map the application display to a DXGI output.');
  const frame = await captureLoupeFrame(monitor.deviceName, monitor.width, monitor.height);
  return {
    width: frame.width,
    height: frame.height,
    x: display.bounds.x,
    y: display.bounds.y,
    contentX: contentBounds.x,
    contentY: contentBounds.y,
    windowWidth: display.bounds.width,
    windowHeight: display.bounds.height,
    scaleFactor: display.scaleFactor
  };
});

ipcMain.handle('Loupe.sample', (_event, x: number, y: number, radius?: number) => sampleLoupeRegion(x, y, radius));
ipcMain.handle(
  'Loupe.region',
  (_event, x: number, y: number, width: number, height: number) => sampleLoupeRectangle(x, y, width, height)
);
ipcMain.handle('Loupe.release', () => releaseLoupeFrame());

const queryWindowsMonitorHdrModes = (): Record<string, boolean | null> => {
  if (process.platform !== 'win32') return {};

  try {
    const api = getWin32NativeApi();
    const { user32 } = api;
    const modes: Record<string, boolean | null> = {};
    const activePathsOnly = 2; // QDC_ONLY_ACTIVE_PATHS
    let paths: Array<Record<string, unknown>> = [];
    let querySucceeded = false;

    // The display topology can change between sizing and querying. Retry ERROR_INSUFFICIENT_BUFFER.
    for (let attempt = 0; attempt < 3; attempt++) {
      const pathCountOut = [0];
      const modeCountOut = [0];
      const sizeResult = user32.GetDisplayConfigBufferSizes(activePathsOnly, pathCountOut, modeCountOut);
      if (sizeResult !== 0) {
        throw new Error('GetDisplayConfigBufferSizes failed with Win32 error ' + sizeResult + '.');
      }

      const pathCapacity = Number(pathCountOut[0]);
      const modeCapacity = Number(modeCountOut[0]);
      const pathBuffer = Buffer.alloc(Math.max(1, pathCapacity) * koffi.sizeof(api.PathInfo));
      // DISPLAYCONFIG_MODE_INFO is 64 bytes on supported Windows x64 systems.
      const modeBuffer = Buffer.alloc(Math.max(1, modeCapacity) * 64);
      const returnedPathCount = [pathCapacity];
      const returnedModeCount = [modeCapacity];
      const result = user32.QueryDisplayConfig(
        activePathsOnly,
        returnedPathCount,
        pathBuffer,
        returnedModeCount,
        modeBuffer,
        null
      );

      if (result === 122) continue; // ERROR_INSUFFICIENT_BUFFER
      if (result !== 0) throw new Error('QueryDisplayConfig failed with Win32 error ' + result + '.');

      paths = koffi.decode(pathBuffer, api.PathInfo, Number(returnedPathCount[0])) as Array<Record<string, unknown>>;
      querySucceeded = true;
      break;
    }

    if (!querySucceeded) {
      throw new Error('QueryDisplayConfig could not obtain a stable active display topology after three attempts.');
    }

    for (const pathInfo of paths) {
      const sourceInfo = pathInfo.sourceInfo as Record<string, unknown>;
      const targetInfo = pathInfo.targetInfo as Record<string, unknown>;
      const sourceAdapter = sourceInfo.adapterId as Record<string, number>;
      const targetAdapter = targetInfo.adapterId as Record<string, number>;

      const sourceName: Record<string, unknown> = {
        header: {
          type: 1, // DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME
          size: koffi.sizeof(api.SourceName),
          adapterId: sourceAdapter,
          id: Number(sourceInfo.id)
        },
        viewGdiDeviceName: ''
      };
      const sourceResult = user32.GetSourceName(sourceName);
      const deviceName = String(sourceName.viewGdiDeviceName ?? '').trim();
      if (sourceResult !== 0 || !deviceName) {
        console.warn('[Capture HDR modes] DisplayConfigGetDeviceInfo(source) failed:', sourceResult);
        continue;
      }

      const color2: Record<string, unknown> = {
        header: {
          type: 15, // DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO_2 (Windows 11 24H2+)
          size: koffi.sizeof(api.AdvancedColorInfo2),
          adapterId: targetAdapter,
          id: Number(targetInfo.id)
        },
        value: 0,
        colorEncoding: 0,
        bitsPerColorChannel: 0,
        activeColorMode: 0
      };
      const color2Result = user32.GetAdvancedColorInfo2(color2);
      let isHdr: boolean | null = null;
      if (color2Result === 0) {
        isHdr = Number(color2.activeColorMode) === 2; // HDR; SDR=0, WCG=1
      } else {
        // Legacy API does not distinguish HDR from WCG on older Windows versions.
        const color: Record<string, unknown> = {
          header: {
            type: 9, // DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO
            size: koffi.sizeof(api.AdvancedColorInfo),
            adapterId: targetAdapter,
            id: Number(targetInfo.id)
          },
          value: 0,
          colorEncoding: 0,
          bitsPerColorChannel: 0
        };
        const legacyResult = user32.GetAdvancedColorInfo(color);
        if (legacyResult === 0) {
          isHdr = (Number(color.value) & 2) !== 0;
        } else {
          console.warn(
            '[Capture HDR modes] ' + deviceName + ': API v2 failed=' + color2Result + '; legacy failed=' + legacyResult
          );
        }
      }

      modes[deviceName.toLowerCase().replace(/[^a-z0-9]/g, '')] = isHdr;
    }

    return modes;
  } catch (error) {
    console.warn('[Capture] Failed to query Windows HDR monitor modes through Koffi:', error);
    return {};
  }
};

let cachedTopLevelWindowEnumerator: (() => CaptureSources['windows']) | null = null;
let latestWindowVisibility = new Map<number, boolean>();
const captureSelectionOverlayHandles = new Set<number>();

const enumerateTopLevelWindows = (): CaptureSources['windows'] => {
  if (cachedTopLevelWindowEnumerator) return cachedTopLevelWindowEnumerator();

  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  const dwmapi = koffi.load('dwmapi.dll');

  const Rect = koffi.struct('LightMatterWindowRect', {
    Left: 'int32_t',
    Top: 'int32_t',
    Right: 'int32_t',
    Bottom: 'int32_t'
  });
  const MonitorInfoEx = koffi.struct('LightMatterMonitorInfoEx', {
    cbSize: 'uint32_t',
    rcMonitor: Rect,
    rcWork: Rect,
    dwFlags: 'uint32_t',
    szDevice: koffi.array('char16_t', 32, 'String')
  });

  const EnumWindowsProc = koffi.proto('int32_t __stdcall LightMatterEnumWindowsProc(uintptr_t hWnd, intptr_t lParam)');
  const EnumWindows = user32.func('int32_t __stdcall EnumWindows(LightMatterEnumWindowsProc *callback, intptr_t lParam)');
  const IsWindowVisible = user32.func('int32_t __stdcall IsWindowVisible(uintptr_t hWnd)');
  const IsIconic = user32.func('int32_t __stdcall IsIconic(uintptr_t hWnd)');
  const GetWindow = user32.func('uintptr_t __stdcall GetWindow(uintptr_t hWnd, uint32_t command)');
  const GetWindowLongPtrW = user32.func('intptr_t __stdcall GetWindowLongPtrW(uintptr_t hWnd, int32_t index)');
  const GetClassNameW = user32.func('int32_t __stdcall GetClassNameW(uintptr_t hWnd, _Out_ char16_t *className, int32_t maxCount)');
  const GetWindowTextW = user32.func('int32_t __stdcall GetWindowTextW(uintptr_t hWnd, _Out_ char16_t *text, int32_t maxCount)');
  const GetWindowThreadProcessId = user32.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hWnd, _Out_ uint32_t *processId)');
  const GetWindowRect = user32.func('int32_t __stdcall GetWindowRect(uintptr_t hWnd, _Out_ LightMatterWindowRect *rect)');
  const DwmGetWindowAttribute = dwmapi.func('int32_t __stdcall DwmGetWindowAttribute(uintptr_t hWnd, uint32_t attribute, _Out_ LightMatterWindowRect *value, uint32_t size)');
  const MonitorFromRect = user32.func('uintptr_t __stdcall MonitorFromRect(const LightMatterWindowRect *rect, uint32_t flags)');
  const GetMonitorInfoW = user32.func('int32_t __stdcall GetMonitorInfoW(uintptr_t monitor, _Inout_ LightMatterMonitorInfoEx *info)');

  const OpenProcess = kernel32.func('uintptr_t __stdcall OpenProcess(uint32_t access, int32_t inheritHandle, uint32_t processId)');
  const QueryFullProcessImageNameW = kernel32.func('int32_t __stdcall QueryFullProcessImageNameW(uintptr_t process, uint32_t flags, _Out_ char16_t *path, _Inout_ uint32_t *size)');
  const CloseHandle = kernel32.func('int32_t __stdcall CloseHandle(uintptr_t handle)');

  const runEnumeration = (): CaptureSources['windows'] => {
    const ignoredOverlayHandles = new Set<number>([
      ...App.getCaptureDimOverlayHandles(),
      ...captureSelectionOverlayHandles
    ]);
    const rows: CaptureSources['windows'] = [];
    const visibleWindowRects: Array<{ handle: number; zOrder: number; rect: Win32Rect }> = [];
    let callbackError: Error | null = null;
    let zOrder = 0;

    const enumerate = (handle: number, _lParam: number): number => {
      const currentZOrder = zOrder++;
      try {
        if (ignoredOverlayHandles.has(Number(handle)) || IsWindowVisible(handle) === 0) return 1;

        // DWM's extended frame bounds exclude the invisible resize border and
        // match the visible window frame used by the capture crop.
        const rect = { Left: 0, Top: 0, Right: 0, Bottom: 0 };
        const hasDwmRect = DwmGetWindowAttribute(handle, 9, rect, koffi.sizeof(Rect)) === 0;
        const hasRect = hasDwmRect || GetWindowRect(handle, rect) !== 0;
        const isMinimized = IsIconic(handle) !== 0;
        if (hasRect && !isMinimized && rect.Right > rect.Left && rect.Bottom > rect.Top) {
          visibleWindowRects.push({ handle, zOrder: currentZOrder, rect: { ...rect } });
        }

        const titleBuffer = Buffer.alloc(2048);
        const titleLength = GetWindowTextW(handle, titleBuffer, titleBuffer.length / 2);
        const title = titleLength > 0
          ? String(koffi.decode(titleBuffer, 'char16_t', titleLength)).trim()
          : '';
        if (!title) return 1;

        const processIdOut = [0];
        GetWindowThreadProcessId(handle, processIdOut);
        const processId = Number(processIdOut[0]) || 0;

        const width = hasRect ? Math.max(0, rect.Right - rect.Left) : 0;
        const height = hasRect ? Math.max(0, rect.Bottom - rect.Top) : 0;

        let executablePath: string | undefined;
        // Only inspect a process when its window is large enough to be a useful capture source.
        if (processId !== 0 && width > 100 && height > 100) {
          const process = OpenProcess(0x1000, 0, processId);
          if (process !== 0) {
            try {
              const pathBuffer = Buffer.alloc(32768 * 2);
              const pathSize = [32768];
              if (QueryFullProcessImageNameW(process, 0, pathBuffer, pathSize) !== 0 && pathSize[0] > 0) {
                executablePath = String(koffi.decode(pathBuffer, 'char16_t', Number(pathSize[0])));
              }
            } finally {
              CloseHandle(process);
            }
          }
        }

        let monitorDeviceName: string | undefined;
        if (hasRect && width > 100 && height > 100 && !isMinimized) {
          const monitor = MonitorFromRect(rect, 2); // MONITOR_DEFAULTTONEAREST
          if (monitor !== 0) {
            const info = {
              cbSize: koffi.sizeof(MonitorInfoEx),
              rcMonitor: { Left: 0, Top: 0, Right: 0, Bottom: 0 },
              rcWork: { Left: 0, Top: 0, Right: 0, Bottom: 0 },
              dwFlags: 0,
              szDevice: ''
            };
            if (GetMonitorInfoW(monitor, info) !== 0) {
              const device = String(info.szDevice ?? '').trim();
              if (device) monitorDeviceName = device;
            }
          }
        }

        const ownerHandle = GetWindow(handle, 4); // GW_OWNER
        const extendedStyle = Number(GetWindowLongPtrW(handle, -20)); // GWL_EXSTYLE
        const classBuffer = Buffer.alloc(512);
        GetClassNameW(handle, classBuffer, classBuffer.length / 2);
        const className = String(koffi.decode(classBuffer, 'char16_t')).trim();
        const topWindowCandidate = !isMinimized
          && ownerHandle === 0
          && (extendedStyle & 0x00000080) === 0 // WS_EX_TOOLWINDOW
          && width >= 160
          && height >= 120
          && className !== 'Progman'
          && className !== 'WorkerW'
          && className !== 'Shell_TrayWnd'
          && className !== 'Shell_SecondaryTrayWnd';

        rows.push({
          title,
          processName: executablePath ? path.basename(executablePath) : 'Unknown executable',
          executablePath,
          processId,
          handle,
          width,
          height,
          zOrder: currentZOrder,
          isTopWindowCandidate: topWindowCandidate,
          monitorIndex: -1,
          monitorDeviceName,
          isMinimized
        });
        return 1;
      } catch (error) {
        callbackError = error instanceof Error ? error : new Error(String(error));
        return 0;
      }
    };

    const completed = EnumWindows(enumerate, 0);
    if (callbackError) throw callbackError;
    if (completed === 0) throw new Error('Windows EnumWindows failed while enumerating top-level windows.');

    // Exclude the first 30 native Z-order entries. These are commonly
    // transient/system-owned windows (for example TextInputHost) rather than
    // useful application capture sources. Keep the original Z-order values.
    const intersects = (a: Win32Rect, b: Win32Rect): boolean =>
      Math.max(a.Left, b.Left) < Math.min(a.Right, b.Right)
      && Math.max(a.Top, b.Top) < Math.min(a.Bottom, b.Bottom);

    latestWindowVisibility = new Map(visibleWindowRects.map(target => [
      target.handle,
      !visibleWindowRects.some(item =>
        item.zOrder < target.zOrder
        && item.handle !== target.handle
        && intersects(item.rect, target.rect)
      )
    ]));

    return rows
      .filter(row => row.zOrder >= 30)
      .map(row => ({ ...row, isFullyVisible: latestWindowVisibility.get(row.handle) === true }))
      .sort((a, b) => a.zOrder - b.zOrder);
  };

  cachedTopLevelWindowEnumerator = runEnumeration;
  return runEnumeration();
};

ipcMain.handle('Capture.listSources', async (): Promise<CaptureSources> => {
  if (process.platform !== 'win32') {
    throw new Error('HDR capture of individual windows and monitors is currently supported on Windows only.');
  }

  const hdrModes = queryWindowsMonitorHdrModes();

  /*
  const enumeratedMonitors = enumerateDxgiMonitors();
  console.info('[Capture HDR modes] Raw Windows mapping:', JSON.stringify({
    hdrModes,
    monitors: enumeratedMonitors.map(m => ({
      index: m.index,
      name: m.name,
      deviceName: m.deviceName,
      normalizedDeviceName: (m.deviceName ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
    }))
  }, null, 2));
  */

  const monitors = enumerateDxgiMonitors().map((monitor, position) => {
    const deviceKey = (monitor.deviceName ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
    return {
      // This is the one-based EnumDisplayMonitors position used by the DXGI output list.
      // Do not use MonitorInfo.index here: it may be the Windows DISPLAYn suffix.
      index: position + 1,
      name: monitor.name || monitor.deviceName || `Monitor ${position + 1}`,
      deviceName: monitor.deviceName,
      width: monitor.width,
      height: monitor.height,
      refreshRate: monitor.refreshRate,
      isHdr: deviceKey in hdrModes ? hdrModes[deviceKey] ?? undefined : undefined
    };
  });

  const sourceErrors: string[] = [];
  let windows: CaptureSources['windows'] = [];

  // Enumerate top-level windows directly through Win32 using Koffi.
  // OpenProcess and QueryFullProcessImageNameW are only called for windows
  // whose width AND height are both greater than 100 physical pixels.
  try {
    windows = enumerateTopLevelWindows();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sourceErrors.push(`Koffi Win32 window enumeration failed: ${message}`);
  }

  return { monitors, windows, sourceErrors };
});

ipcMain.handle('Capture.chooseFolder', async (event, initialPath?: string): Promise<string | null> => {
  const parentWindow = BrowserWindow.fromWebContents(event.sender) ?? App.mainWindow;
  const result = await dialog.showOpenDialog(parentWindow, {
    title: 'Choose HDR capture folder',
    defaultPath: initialPath || undefined,
    properties: [ 'openDirectory', 'createDirectory' ]
  });
  return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
});

ipcMain.handle(
  'Capture.copyPreviewToClipboard',
  async (_event, pngData: Uint8Array, playFeedback = false, rectangleSelectionFeedback = false): Promise<CaptureResult> => {
    const handlerStarted = performance.now();
    if (rectangleSelectionFeedback) console.info('[Capture Rectangle] clipboard IPC received', { pngBytes: pngData?.byteLength ?? 0 });
    if (process.platform !== 'win32') {
      throw new Error('Capture preview clipboard export is currently supported on Windows only.');
    }
    if (!(pngData instanceof Uint8Array) || pngData.byteLength < 8
      || pngData[0] !== 0x89 || pngData[1] !== 0x50 || pngData[2] !== 0x4e || pngData[3] !== 0x47) {
      throw new Error('The WebGPU preview did not provide valid PNG image data.');
    }

    const clipboardStarted = performance.now();
    const image = nativeImage.createFromBuffer(Buffer.from(pngData));
    const decodeMs = performance.now() - clipboardStarted;
    if (image.isEmpty()) {
      throw new Error('Electron could not decode the rendered WebGPU preview PNG.');
    }
    const size = image.getSize();
    const blobStarted = performance.now();
    const imageBlob = new Blob([new Uint8Array(pngData)], { type: 'image/png' });
    const blobMs = performance.now() - blobStarted;
    const writeStarted = performance.now();
    try {
      await clipboard.write([new ClipboardItem({ 'image/png': imageBlob })]);
    } catch (error) {
      if (rectangleSelectionFeedback) {
        pendingRectangleFeedbackBounds = null;
        pendingRectangleSelectionCleanup?.();
      }
      throw error;
    }
    const writeMs = performance.now() - writeStarted;
    if (rectangleSelectionFeedback) {
      console.info('[Capture Rectangle] main clipboard timing', {
        pngBytes: pngData.byteLength,
        decodeMs: Math.round(decodeMs * 10) / 10,
        blobMs: Math.round(blobMs * 10) / 10,
        writeMs: Math.round(writeMs * 10) / 10,
        totalMs: Math.round((performance.now() - clipboardStarted) * 10) / 10,
        handlerMs: Math.round((performance.now() - handlerStarted) * 10) / 10
      });
    }
    if (playFeedback) shell.beep();
    // The animation is the completion signal: start it only after the clipboard write succeeds.
    if (rectangleSelectionFeedback) {
      showRectangleCaptureSuccessFeedback();
      cachedHdrFrame = null;
    }
    return { path: 'Windows Clipboard', width: size.width, height: size.height };
  }
);

ipcMain.handle(
  'Capture.copyRectangleToClipboard',
  async (event, playFeedback = false): Promise<CaptureResult> => {
    const started = performance.now();
    if (process.platform !== 'win32') {
      throw new Error('Native rectangle clipboard capture is currently supported on Windows only.');
    }
    try {
      const ownerWindow = BrowserWindow.fromWebContents(event.sender);
      const frame = await captureRectangleFrame(ownerWindow, true);
      if (frame.pixelFormat !== 'bgra8') {
        throw new Error('The native GPU capture did not return a BGRA8 clipboard frame.');
      }
      const image = nativeImage.createFromBitmap(frame.buffer, {
        width: frame.width,
        height: frame.height
      });
      if (image.isEmpty()) throw new Error('Electron could not create an image from the native BGRA8 capture.');
      const imageBlob = new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' });
      await clipboard.write([new ClipboardItem({ 'image/png': imageBlob })]);
      if (playFeedback) shell.beep();
      showRectangleCaptureSuccessFeedback();
      const size = image.getSize();
      console.info('[Capture Rectangle] GPU clipboard completed', {
        width: size.width,
        height: size.height,
        pixelBytes: frame.buffer.byteLength,
        totalMs: Math.round((performance.now() - started) * 10) / 10
      });
      return { path: 'Windows Clipboard', width: size.width, height: size.height };
    } catch (error) {
      pendingRectangleFeedbackBounds = null;
      pendingRectangleSelectionCleanup?.();
      throw error;
    }
  }
);

ipcMain.handle('Capture.cancelRectangleSelection', (): void => {
  pendingRectangleFeedbackBounds = null;
  pendingRectangleSelectionCleanup?.();
});

ipcMain.handle('CapturePreviewWindow.open', async (): Promise<boolean> => App.openCapturePreviewWindow());
ipcMain.handle('CapturePreviewWindow.close', async (): Promise<void> => App.closeCapturePreviewWindow());
ipcMain.handle('CapturePreviewWindow.isOpen', async (): Promise<boolean> => App.isCapturePreviewWindowOpen());
ipcMain.handle('CapturePreviewWindow.getFrame', async (): Promise<{ width: number; height: number; pixels: Uint16Array } | null> => {
  if (!cachedHdrFrame) return null;
  const pixels = new Uint16Array(cachedHdrFrame.buffer.buffer.slice(cachedHdrFrame.buffer.byteOffset, cachedHdrFrame.buffer.byteOffset + cachedHdrFrame.buffer.byteLength));
  return { width: cachedHdrFrame.width, height: cachedHdrFrame.height, pixels };
});

ipcMain.handle(
  'Capture.preview',
  async (event, target: CaptureTarget): Promise<{ width: number; height: number; pixels: Uint16Array; sdrImage: Uint8Array; sourceDetails?: string; selectionAction?: "copy-sdr" | "save-hdr"; }> => {
    const handlerStarted = performance.now();
    console.info('[Capture Rectangle] preview IPC received', { target: target?.kind });
    // Always capture a fresh frame for Preview. The resulting frame remains cached
    // so Save can reuse exactly the image the user just inspected.
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    const captureStarted = performance.now();
    const frame = await captureTargetFrame(target, ownerWindow);
    const captureMs = performance.now() - captureStarted;
    const copyStarted = performance.now();
    const pixels = new Uint16Array(
      frame.buffer.buffer.slice(frame.buffer.byteOffset, frame.buffer.byteOffset + frame.buffer.byteLength)
    );
    const copyMs = performance.now() - copyStarted;
    console.info('[Capture Rectangle] preview IPC prepared', {
      width: frame.width, height: frame.height, pixelBytes: pixels.byteLength,
      captureMs: Math.round(captureMs * 10) / 10,
      bufferCopyMs: Math.round(copyMs * 10) / 10,
      handlerMs: Math.round((performance.now() - handlerStarted) * 10) / 10
    });
    return { width: frame.width, height: frame.height, pixels, sdrImage: new Uint8Array(), sourceDetails: frame.sourceDetails, selectionAction: frame.selectionAction };
  }
);

ipcMain.handle(
  'Capture.capture',
  async (event, target: CaptureTarget, folder: string, format: CaptureFormat = 'exr', gammaCorrection = 1, encoderQuality = 90, previewFrame?: CapturePreview): Promise<CaptureResult> => {
    const failValidation = (message: string): never => {
      if (target?.kind === 'rectangle') {
        pendingRectangleFeedbackBounds = null;
        pendingRectangleSelectionCleanup?.();
      }
      throw new Error(message);
    };
    if (format !== 'exr' && format !== 'jxr' && format !== 'uhdr') {
      failValidation('Choose OpenEXR, JPEG XR, or Ultra HDR JPEG as the file capture format.');
    }
    if (!Number.isFinite(gammaCorrection) || gammaCorrection < 0.1 || gammaCorrection > 2.2) {
      failValidation('Gamma correction must be between 0.1 and 2.2.');
    }
    if (!Number.isInteger(encoderQuality) || encoderQuality < 0 || encoderQuality > 100) {
      failValidation('Encoder quality must be an integer between 0 and 100.');
    }
    if (process.platform !== 'win32') {
      failValidation('HDR capture is currently supported on Windows only.');
    }
    if (!folder || !path.isAbsolute(folder)) {
      failValidation('Choose a valid destination folder before capturing.');
    }
    if (target?.kind !== 'monitor' && target?.kind !== 'window' && target?.kind !== 'top-window' && target?.kind !== 'rectangle') {
      failValidation('Choose a rectangle, monitor, top window, or application window to capture.');
    }

    let phase = 'get FP16 HDR frame';
    const logPhase = (nextPhase: string): void => {
      phase = nextPhase;
      };
    try {
      const ownerWindow = BrowserWindow.fromWebContents(event.sender);
      const frame: CapturedHdrFrame = previewFrame
        ? (() => {
          if (!Number.isSafeInteger(previewFrame.width) || !Number.isSafeInteger(previewFrame.height)
            || previewFrame.width < 1 || previewFrame.height < 1
            || !(previewFrame.pixels instanceof Uint16Array)
            || previewFrame.pixels.length !== previewFrame.width * previewFrame.height * 4) {
            throw new Error('The supplied preview frame is invalid or incomplete. Generate a new preview and try again.');
          }
          const expectedBytes = previewFrame.width * previewFrame.height * 8;
          if (previewFrame.pixels.byteLength !== expectedBytes) {
            throw new Error('The supplied preview frame has an unexpected FP16 buffer size.');
          }
          return {
            targetKey: captureTargetKey(target, ownerWindow),
            width: previewFrame.width,
            height: previewFrame.height,
            buffer: Buffer.from(new Uint8Array(previewFrame.pixels.buffer, previewFrame.pixels.byteOffset, previewFrame.pixels.byteLength))
          };
        })()
        : await getHdrFrame(target, ownerWindow);
      const sourceChannels = new Uint16Array(frame.buffer.buffer, frame.buffer.byteOffset, frame.buffer.byteLength / 2);

      const extension = format === 'uhdr' ? 'jpg' : format;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const baseName = `LightMatter_Capture_${stamp}`;
      let outputPath = path.join(folder, `${baseName}.${extension}`);
      let suffix = 1;
      while (fsSync.existsSync(outputPath)) {
        outputPath = path.join(folder, `${baseName}_${suffix++}.${extension}`);
      }
      if (format === 'uhdr') {
        logPhase('convert FP16 scRGB frame to Float32 RGB without brightness correction');

        const rgb = new Float32Array(frame.width * frame.height * 3);

        for (let pixel = 0; pixel < frame.width * frame.height; pixel++) {
          const source = pixel * 4;
          const destination = pixel * 3;

          for (let channel = 0; channel < 3; channel++) {
            const value = halfToFloat(sourceChannels[source + channel]);
            if (!Number.isFinite(value)) {
              rgb[destination + channel] = 0;
              continue;
            }

            const corrected = gammaCorrection !== 1 ? applyGammaCorrection(value, gammaCorrection) : value;
            rgb[destination + channel] = corrected;
          }
        }


        vipsInitPromise ??= Vips();
        const vips = await vipsInitPromise;
        vips.Cache.max(0);
        vips.Cache.maxMem(0);
        using image = vips.Image.newFromMemory(rgb, frame.width, frame.height, 3, vips.BandFormat.float);
        using scrgb = image.copy({ interpretation: vips.Interpretation.scrgb });
        logPhase('encode Ultra HDR JPEG with embedded gain map');
        scrgb.uhdrsave(outputPath, { Q: encoderQuality });
        logPhase('Ultra HDR JPEG written');
        logPhase('read Ultra HDR SDR base, gainmap and metadata');
        logUhdrFileDiagnostics(vips, outputPath);

      } else {
        let encoded: Buffer | Uint8Array;
        if (format === 'jxr') {
          logPhase('prepare packed RGBA16F input for the WIC JPEG XR encoder');
          const rgba = Buffer.allocUnsafe(frame.width * frame.height * 4 * 2);
          for (let pixel = 0; pixel < frame.width * frame.height; pixel++) {
            const source = pixel * 4;
            const destination = pixel * 8;
            for (let channel = 0; channel < 3; channel++) {
              // Preserve the original FP16 scRGB peak brightness for JPEG XR.
              const sourceValue = halfToFloat(sourceChannels[source + channel]);
              const value = gammaCorrection !== 1 ? applyGammaCorrection(sourceValue, gammaCorrection) : sourceValue;
              rgba.writeUInt16LE(floatToHalf(value), destination + channel * 2);
            }
            // This is an opaque desktop capture. Force alpha to 1.0 so the WIC
            // encoder receives a valid opaque RGBA16F sample without changing RGB.
            rgba.writeUInt16LE(0x3c00, destination + 6);
          }
          const expectedByteLength = frame.width * frame.height * 8;
          if (rgba.byteLength !== expectedByteLength) {
            throw new Error('Packed RGBA16F buffer has an unexpected byte length.');
          }

          const encoderPath = app.isPackaged
            ? path.join(process.resourcesPath, 'jxr-wic-encoder.exe')
            : path.join(process.cwd(), 'tools', 'jxr-wic-prototype', 'build', 'Release', 'jxr-wic-encoder.exe');
          await fs.access(encoderPath).catch(() => {
            throw new Error(
              `The native WIC JPEG XR encoder was not found at "${encoderPath}". Build it with "npm run build:jxr-wic-encoder" and retry.`
            );
          });

          const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'light-matter-jxr-'));
          const inputPath = path.join(temporaryDirectory, 'capture.rgba16f');
          const encodedPath = path.join(temporaryDirectory, 'capture.jxr');
          let retainTemporaryFiles = false;
          try {
            await fs.writeFile(inputPath, rgba);
            logPhase(`encode FP16 JPEG XR with WIC (quality ${encoderQuality}%)`);
            try {
              await runExternalProcess(
                encoderPath,
                [inputPath, encodedPath, String(frame.width), String(frame.height), String(encoderQuality)],
                { windowsHide: true, timeout: 120000 }
              );
            } catch (error) {
              retainTemporaryFiles = true;
              const processError = error as NodeJS.ErrnoException & {
                stderr?: Buffer | string;
                stdout?: Buffer | string;
                status?: number | null;
                signal?: string | null;
                code?: number | string;
              };
              const stderr = processError.stderr?.toString().trim() ?? '';
              const stdout = processError.stdout?.toString().trim() ?? '';
              throw new Error([
                'The WIC JPEG XR encoder failed.',
                `Executable: ${encoderPath}`,
                `Exit code: ${processError.status ?? 'unknown'}`,
                `Signal: ${processError.signal ?? 'none'}`,
                `Error code: ${processError.code ?? 'none'}`,
                stderr && `STDERR: ${stderr}`,
                stdout && `STDOUT: ${stdout}`,
                `Temporary files retained at: ${temporaryDirectory}`
              ].filter(Boolean).join('\n'));
            }
            encoded = await fs.readFile(encodedPath);
          } finally {
            if (!retainTemporaryFiles) {
              await fs.rm(temporaryDirectory, { recursive: true, force: true });
            }
          }
        } else {
          logPhase(
            `convert native RGBA16F to Float32 RGBA (${frame.width}x${frame.height}) without brightness correction`
          );
          const rgba = new Float32Array(frame.width * frame.height * 4);
          for (let pixel = 0; pixel < frame.width * frame.height; pixel++) {
            const source = pixel * 4;
            for (let channel = 0; channel < 3; channel++) {
              const value = halfToFloat(sourceChannels[source + channel]);
              rgba[source + channel] = gammaCorrection !== 1 ? applyGammaCorrection(value, gammaCorrection) : value;
            }
            rgba[source + 3] = halfToFloat(sourceChannels[source + 3]);
          }
          logPhase('initialize OpenEXR encoder');
          exrInitPromise ??= initExr();
          await exrInitPromise;
          logPhase('encode OpenEXR');
          encoded = encodeExr({
            width: frame.width,
            height: frame.height,
            layers: [ {
              name: 'rgba',
              channelNames: [ 'R', 'G', 'B', 'A' ],
              interleavedPixels: rgba,
              precision: 'f32',
              compression: 'zip'
            } ]
          });
        }
        logPhase(`write ${format.toUpperCase()} file`);
        await fs.writeFile(outputPath, encoded, { flag: 'wx' });
      }
      if (cachedHdrFrame === frame) {
        cachedHdrFrame = null;
      }
      if (target.kind === 'rectangle') {
        showRectangleCaptureSuccessFeedback();
        cachedHdrFrame = null;
      }
      return { path: outputPath, width: frame.width, height: frame.height };
    } catch (error) {
      if (target.kind === 'rectangle') {
        pendingRectangleFeedbackBounds = null;
        pendingRectangleSelectionCleanup?.();
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`[HDR Capture] Failed during "${phase}": ${message}`);
    }
  }
);

ipcMain.handle('Profiling.getExternalProcessCalls', (): ExternalProcessCall[] => [...externalProcessCalls]);
ipcMain.on('quit', (_, code) => app.exit(code));

const readFolder = async (folder: string): Promise<string[]> =>
  (await fs.readdir(folder))
    .map(f => path.join(folder, f))
    .filter(f => fsSync.lstatSync(f).isFile())
    .filter(f => supportedFileExtensions.includes(path.extname(f).toLowerCase().replace('.', '')));


ipcMain.on('Theme.changed', (event, theme: 'dark' | 'light') => {
  if (theme !== 'dark' && theme !== 'light') return;
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed() || window.webContents.isDestroyed() || window.webContents === event.sender) continue;
    window.webContents.send('Theme.changed', theme);
  }
});

ipcMain.handle('MapOverlayWindow.open', (_event, latitude: number | null, longitude: number | null, bearing?: number, imagePath?: string | null): boolean =>
  App.openMapOverlayWindow(latitude, longitude, bearing, imagePath)
);
ipcMain.handle('MapOverlayWindow.close', (): void => App.closeMapOverlayWindow());
ipcMain.handle('MapOverlayWindow.isOpen', (): boolean => App.isMapOverlayWindowOpen());
ipcMain.handle('MapOverlayWindow.focus', (): boolean => App.focusMapOverlayWindow());
ipcMain.handle('MapOverlayWindow.setAlwaysOnTop', (_event, enabled: boolean): boolean => App.setMapOverlayWindowAlwaysOnTop(enabled));
ipcMain.handle('MapOverlayWindow.getBounds', (): Electron.Rectangle | null => App.getMapOverlayWindowBounds());
ipcMain.handle('MapOverlayWindow.setBounds', (_event, bounds: Electron.Rectangle): boolean => App.setMapOverlayWindowBounds(bounds));

ipcMain.handle('MapWindow.open', (_event, latitude: number | null, longitude: number | null, bearing?: number, imagePath?: string | null, folderPath?: string | null, recursive?: boolean, focusWindow = true): boolean =>
  App.openMapWindow(latitude, longitude, bearing, imagePath, folderPath, recursive, focusWindow)
);
ipcMain.handle('MapWindow.getLocation', () => App.mapWindowLocation);
ipcMain.handle('MapWindow.getImagePreview', (_event, imagePath: string): string | null => {
  if (typeof imagePath !== 'string' || !path.isAbsolute(imagePath)) return null;
  try {
    const image = nativeImage.createFromPath(imagePath);
    if (image.isEmpty()) return null;
    return image.resize({ width: 320, height: 200, quality: 'good' }).toDataURL();
  } catch {
    return null;
  }
});
ipcMain.handle('MapWindow.openHelpDocument', (_event, fileName: string): boolean => {
  if (typeof fileName !== 'string' || !/^[a-zA-Z0-9_-]+\.md$/i.test(fileName)) return false;
  const mainWindow = App.mainWindow;
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return false;

  // The detached map window may be configured as always-on-top. Release that
  // priority before activating the main window so it cannot cover the Help tab.
  if (App.isMapWindowOpen()) App.mapWindow.setAlwaysOnTop(false);
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.send('MapWindow.openHelpDocument', fileName);
  return true;
});
ipcMain.handle('MapWindow.selectImage', (_event, imagePath: string): boolean => {
  if (!imagePath || !App.mainWindow || App.mainWindow.isDestroyed()) return false;
  App.mainWindow.webContents.send('MapWindow.imageSelected', imagePath);
  return true;
});
ipcMain.handle('MapWindow.close', (): void => App.closeMapWindow());
ipcMain.handle('MapWindow.isOpen', (): boolean => App.isMapWindowOpen());
ipcMain.handle('MapWindow.focus', (): boolean => App.focusMapWindow());
ipcMain.handle('MapWindow.setAlwaysOnTop', (_event, enabled: boolean): boolean =>
  App.setMapWindowAlwaysOnTop(enabled)
);
