import { app, type IpcMainInvokeEvent } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { IpcHandler } from '../app/decorators/ipc-handler';
import { registerAppShutdownTask, stopChildProcess } from '../app/shutdown-tasks';

interface GarminImgResponse {
  status: 'ok' | 'error';
  command?: string;
  message?: string;
  request_id?: number;
  z?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  tile_size?: number;
  format?: 'png';
  covering_map_count?: number;
  map_render_diagnostics?: Array<{
    name: string;
    img_zoom: number;
    min_zoom_bits: number;
    max_zoom_bits: number;
    has_overview_levels: boolean;
    bounds_intersect: boolean;
    in_zoom_range: boolean;
    drawn: boolean;
    draw_ms?: number;
    subdivisions_found?: number;
    polygons_found?: number;
    lines_found?: number;
    points_found?: number;
    fallback_zoom_bits?: number;
    fallback_zoom_level?: number;
    skip_reason?: string;
  }>;
  zoom_selections?: Array<{
    name: string;
    img_zoom: number;
    selected_bits: number;
    selected_level: number;
  }>;
  png_base64?: string;
  opened?: boolean;
  map_paths?: string[];
  map_count?: number;
  maps?: Array<{
    path: string;
    name: string;
    bounds: { west: number; south: number; east: number; north: number };
    has_overview_levels: boolean;
    zoom_levels: Array<{ level: number; bits: number }>;
  }>;
  map_timings?: Array<{ name: string; construct_ms: number; load_ms: number; total_ms: number }>;
  open_total_ms?: number;
  [key: string]: unknown;
}

class GarminImgWorkerClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuffer = '';
  private stderrBuffer = '';
  private pending: Array<{ resolve: (value: GarminImgResponse) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];
  private queue: Promise<void> = Promise.resolve();
  private nextRequestId = 1;
  private starting: Promise<void> | null = null;

  constructor(private readonly helperPath: string, private readonly environment: NodeJS.ProcessEnv) {}

  request(command: string, values: Record<string, unknown> = {}): Promise<GarminImgResponse> {
    const requestedAt = performance.now();
    const detail = command === 'open'
      ? 'maps=' + String(Array.isArray(values['map_paths']) ? values['map_paths'].length : 0)
      : command === 'render'
        ? 'z' + String(values['z']) + '/' + String(values['x']) + '/' + String(values['y'])
        : '';
    const label = '[Garmin IMG][timing] ' + command + (detail ? ' (' + detail + ')' : '');
    const result = this.queue.then(async () => {
      const queueWaitMs = performance.now() - requestedAt;
      const startupStartedAt = performance.now();
      await this.ensureStarted();
      const startupMs = performance.now() - startupStartedAt;
      const workerStartedAt = performance.now();
      try {
        const response = await this.sendRequest(command, values);
        if (command === 'open' && Array.isArray(response.maps)) {
          const mapSummary = response.maps.map(map => {
            const bounds = map.bounds;
            const boundsText = bounds
              ? `${bounds.south.toFixed(2)},${bounds.west.toFixed(2)}–${bounds.north.toFixed(2)},${bounds.east.toFixed(2)}`
              : 'bounds n/a';
            const levels = (map.zoom_levels ?? []).map(level => `L${level.level}/B${level.bits}`).join(',');
            return `  ${map.name}: ${boundsText}; overview=${map.has_overview_levels ? 'yes' : 'no'}; levels=${levels || 'n/a'}`;
          });
          console.info(`[Garmin IMG] Loaded ${response.maps.length} map(s):\\n${mapSummary.join('\n')}`);
          const timings = (response.map_timings ?? []).map(item =>
            `${item.name}: construct=${item.construct_ms}ms, load=${item.load_ms}ms, total=${item.total_ms}ms`
          );
          console.info('[Garmin IMG][open breakdown]', {
            pid: this.child?.pid ?? null,
            processOpenMs: response.open_total_ms ?? null,
            maps: timings
          });
        }
        const workerResponseMs = Math.round(performance.now() - workerStartedAt);
        const totalMs = Math.round(performance.now() - requestedAt);
        if (command === 'render') {
          const maps = (response.map_render_diagnostics ?? []).map(map => {
            const name = map.name;
            if (!map.drawn) {
              const reason = map.skip_reason === 'outside_map_bounds' ? 'outside bounds'
                : map.skip_reason === 'outside_zoom_range' ? 'outside zoom' : (map.skip_reason ?? 'skipped');
              return name + ': ' + reason;
            }
            const features = [
              (map.subdivisions_found ?? 0) + ' sub',
              (map.lines_found ?? 0) + 'L',
              (map.polygons_found ?? 0) + 'P',
              (map.points_found ?? 0) + 'Pt'
            ].join('/');
            const fallback = typeof map.fallback_zoom_bits === 'number' && map.fallback_zoom_bits >= 0
              ? ' (fallback L' + String(map.fallback_zoom_level ?? '?') + '/B' + map.fallback_zoom_bits + ')'
              : '';
            return name + ': ' + String(map.draw_ms ?? 0) + 'ms, ' + features + fallback;
          });
          const tre = (response.zoom_selections ?? []).map(item =>
            item.name + ' L' + item.selected_level + '/B' + item.selected_bits
          );
          const summary = [
            '[Garmin IMG] ' + label.replace('[Garmin IMG][timing] ', '') + ': ' +
              totalMs + 'ms (queue=' + Math.round(queueWaitMs) + 'ms, startup=' + Math.round(startupMs) +
              'ms, worker=' + workerResponseMs + 'ms, ' + response.status + ')',
            maps.length ? 'maps[' + maps.join('; ') + ']' : '',
            tre.length ? 'TRE[' + tre.join('; ') + ']' : ''
          ].filter(Boolean).join(' | ');
          console.info(summary);
        } else {
          console.info(label + ': ' + totalMs + 'ms (' + workerResponseMs + 'ms worker, ' + response.status + ')');
        }
        return response;
      } catch (error) {
        console.warn(label, { queueWaitMs: Math.round(queueWaitMs), startupMs: Math.round(startupMs),
          workerResponseMs: Math.round(performance.now() - workerStartedAt),
          totalMs: Math.round(performance.now() - requestedAt),
          error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    });
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async shutdown(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child) {
      console.info('[Garmin IMG][process] shutdown skipped; no worker process was running');
      return;
    }
    const shutdownStartedAt = performance.now();
    console.info('[Garmin IMG][process] shutdown requested', { pid: child.pid ?? null });
    await stopChildProcess(child, () => {
      if (child.stdin.writable && !child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.write(JSON.stringify({ command: 'quit' }) + '\n');
      }
    });
    console.info('[Garmin IMG][process] shutdown completed', {
      pid: child.pid ?? null,
      durationMs: Math.round(performance.now() - shutdownStartedAt),
      exitCode: child.exitCode,
      signalCode: child.signalCode
    });
  }

  private async ensureStarted(): Promise<void> {
    if (this.child && this.child.exitCode === null && this.child.stdin.writable && !this.child.stdin.destroyed) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      if (!existsSync(this.helperPath)) throw new Error('Garmin IMG renderer helper not found: ' + this.helperPath
        + '. Build it with npm run build:garmin-img-renderer.');
      const spawnStartedAt = performance.now();
      const child = spawn(this.helperPath, ['--worker'], {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: dirname(this.helperPath), env: this.environment
      });
      this.child = child;
      this.stdoutBuffer = '';
      this.stderrBuffer = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => this.readStdout(String(chunk)));
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        this.stderrBuffer += String(chunk);
        if (this.stderrBuffer.length > 16000) this.stderrBuffer = this.stderrBuffer.slice(-16000);
      });
      child.stdin.on('error', error => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EPIPE' && code !== 'ERR_STREAM_DESTROYED') console.warn('[Garmin IMG] Worker stdin error:', error);
      });
      child.once('error', error => this.failPending(error));
      child.once('close', (code, signal) => {
        console.info('[Garmin IMG][process] exited', {
          pid: child.pid ?? null,
          code,
          signal,
          stderr: this.stderrBuffer.trim().slice(-2000) || undefined
        });
        const details = this.stderrBuffer.trim();
        this.failPending(new Error('Garmin IMG worker exited (code ' + String(code) + ', signal ' + String(signal) + ').'
          + (details ? ' ' + details : '')));
        if (this.child === child) this.child = null;
      });
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', () => {
          console.info('[Garmin IMG][process] spawned', {
            pid: child.pid ?? null,
            spawnMs: Math.round(performance.now() - spawnStartedAt),
            helperPath: this.helperPath
          });
          resolve();
        });
        child.once('error', reject);
      });
    })();
    try { await this.starting; } finally { this.starting = null; }
  }

  private readStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    if (this.stdoutBuffer.length > 16 * 1024 * 1024) {
      this.failPending(new Error('Garmin IMG worker response exceeded the 16 MB line limit.'));
      this.child?.kill();
      this.stdoutBuffer = '';
      return;
    }
    while (true) {
      const newline = this.stdoutBuffer.indexOf('\n');
      if (newline < 0) break;
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      const waiter = this.pending.shift();
      if (!waiter) { console.warn('[Garmin IMG] Ignoring unsolicited worker output:', line.slice(0, 500)); continue; }
      clearTimeout(waiter.timer);
      try {
        const response = JSON.parse(line) as GarminImgResponse;
        if (response.status === 'error') waiter.reject(new Error(String(response.message ?? 'Garmin IMG worker request failed.')));
        else waiter.resolve(response);
      } catch (error) {
        waiter.reject(new Error('Invalid JSON response from Garmin IMG worker: ' + (error instanceof Error ? error.message : String(error))));
      }
    }
  }

  private failPending(error: Error): void {
    while (this.pending.length) {
      const waiter = this.pending.shift()!;
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  private async sendRequest(command: string, values: Record<string, unknown>): Promise<GarminImgResponse> {
    const child = this.child;
    if (!child || !child.stdin.writable || child.stdin.destroyed || child.stdin.writableEnded) {
      throw new Error('Garmin IMG worker streams are unavailable.');
    }
    const requestId = this.nextRequestId++;
    const response = new Promise<GarminImgResponse>((resolve, reject) => {
      const timeoutMs = command === 'open' ? 180000 : command === 'render' ? 45000 : 10000;
      const timer = setTimeout(() => {
        const index = this.pending.findIndex(item => item.timer === timer);
        if (index >= 0) this.pending.splice(index, 1);
        reject(new Error('Garmin IMG worker timed out while handling "' + command + '".'));
        child.kill();
      }, timeoutMs);
      this.pending.push({ resolve, reject, timer });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdin.write(JSON.stringify({ command, request_id: requestId, ...values }) + '\n',
          error => error ? reject(error) : resolve());
      });
    } catch (error) {
      const waiter = this.pending.shift();
      if (waiter) { clearTimeout(waiter.timer); waiter.reject(error instanceof Error ? error : new Error(String(error))); }
    }
    const result = await response;
    if (result.request_id !== undefined && Number(result.request_id) !== requestId) throw new Error('Garmin IMG worker response ID mismatch.');
    return result;
  }
}

export class GarminImgManager {
  private readonly helperCandidates = [
    join(process.resourcesPath, 'osmand', 'helpers', 'garmin_img_render_helper.exe'),
    join(process.cwd(), 'tools', 'osmand_render_helper_native', 'dist', 'garmin_img_render_helper.exe'),
    join(app.getAppPath(), '..', '..', 'tools', 'osmand_render_helper_native', 'dist', 'garmin_img_render_helper.exe'),
    join(app.getAppPath(), 'tools', 'osmand_render_helper_native', 'dist', 'garmin_img_render_helper.exe')
  ];
  private readonly helperPath = this.helperCandidates.find(path => existsSync(path)) ?? this.helperCandidates[1];
  private readonly environment: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: [dirname(this.helperPath), process.env.PATH || ''].filter(Boolean).join(delimiter),
    ...(process.platform !== 'win32' && !process.env.QT_QPA_PLATFORM ? { QT_QPA_PLATFORM: 'offscreen' } : {})
  };
  private readonly worker = new GarminImgWorkerClient(this.helperPath, this.environment);

  constructor() { registerAppShutdownTask('Garmin IMG worker', () => this.worker.shutdown()); }

  @IpcHandler({ name: 'GarminImg.getStatus' })
  readonly getStatus = async (): Promise<GarminImgResponse> => this.worker.request('status');

  @IpcHandler({ name: 'GarminImg.open' })
  readonly open = async (_event: IpcMainInvokeEvent, mapPaths: string[]): Promise<GarminImgResponse> => {
    if (!Array.isArray(mapPaths) || mapPaths.length === 0 || mapPaths.some(path => typeof path !== 'string' || !path.trim())) {
      throw new Error('Select at least one valid Garmin .img file.');
    }
    return this.worker.request('open', { map_paths: [...new Set(mapPaths.map(path => path.trim()))] });
  };

  @IpcHandler({ name: 'GarminImg.renderTile' })
  readonly renderTile = async (_event: IpcMainInvokeEvent, z: number, x: number, y: number, tileSize: 256 | 1024 = 256, displayDensity = 1): Promise<GarminImgResponse> => {
    if (![z, x, y].every(Number.isInteger) || z < 0 || z > 22) throw new Error('Invalid Garmin IMG XYZ tile coordinates.');
    if (tileSize !== 256 && tileSize !== 1024) throw new Error('Garmin IMG tile size must be 256 or 1024 pixels.');
    if (!Number.isFinite(displayDensity) || displayDensity < 1 || displayDensity > 3) throw new Error('Garmin IMG display density must be between 1 and 3.');
    const dimension = 2 ** z;
    if (x < 0 || x >= dimension || y < 0 || y >= dimension) throw new Error('Garmin IMG XYZ tile coordinates are outside the selected zoom level.');
    return this.worker.request('render', { z, x, y, tile_size: tileSize, display_density: displayDensity });
  };

  @IpcHandler({ name: 'GarminImg.close' })
  readonly close = async (): Promise<GarminImgResponse> => this.worker.request('close');

  @IpcHandler({ name: 'GarminImg.shutdown' })
  readonly shutdown = async (): Promise<void> => this.worker.shutdown();
}
