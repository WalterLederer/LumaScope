import { getDxgiNativeAddon, type DxgiNativeLoupeEvent } from './dxgi-capture-host';

export interface DxgiLoupeFrame {
  sequence: number;
  width: 268;
  height: 268;
  pixels: Uint16Array;
}

export class DxgiLoupeHost {
  private running = false;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((error: Error) => void) | null = null;
  private readyTimer: NodeJS.Timeout | null = null;
  private onFrame: ((frame: DxgiLoupeFrame) => void | Promise<void>) | null = null;
  private onError: ((error: Error) => void) | null = null;
  private nativeStarted = false;
  private frameBusy = false;
  private pendingFrame: DxgiLoupeFrame | null = null;

  async start(
    deviceName: string,
    onFrame: (frame: DxgiLoupeFrame) => void | Promise<void>,
    onError: (error: Error) => void
  ): Promise<void> {
    if (process.platform !== 'win32') throw new Error('DXGI loupe capture is only available on Windows.');
    if (this.running) return;
    this.onFrame = onFrame;
    this.onError = onError;
    this.running = true;

    const ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
      this.readyTimer = setTimeout(
        () => this.fail(new Error('Native DXGI loupe did not become ready within 5 seconds.')),
        5000
      );
    });

    try {
      getDxgiNativeAddon().startLoupe(deviceName, event => this.consume(event));
      this.nativeStarted = true;
    } catch (error) {
      this.running = false;
      this.clearReadyTimer();
      this.readyResolve = null;
      this.readyReject = null;
      const failure = error instanceof Error ? error : new Error(String(error));
      this.onError?.(failure);
      throw failure;
    }
    await ready;
  }

  private consume(event: DxgiNativeLoupeEvent): void {
    if (event.type === 'ready') {
      this.clearReadyTimer();
      this.readyResolve?.();
      this.readyResolve = null;
      this.readyReject = null;
      return;
    }
    if (event.type === 'error') {
      const error = new Error(event.message || 'Native DXGI loupe session failed.');
      this.running = false;
      if (this.readyReject) this.fail(error);
      else this.onError?.(error);
      return;
    }
    if (event.type !== 'frame' || !event.pixels || event.width !== 268 || event.height !== 268) return;
    const pixels = new Uint16Array(
      event.pixels.buffer,
      event.pixels.byteOffset,
      event.pixels.byteLength / Uint16Array.BYTES_PER_ELEMENT
    );
    const frame: DxgiLoupeFrame = { sequence: event.sequence ?? 0, width: 268, height: 268, pixels };
    if (this.frameBusy) {
      this.pendingFrame = frame;
      return;
    }
    this.dispatchFrame(frame);
  }

  private dispatchFrame(frame: DxgiLoupeFrame): void {
    this.frameBusy = true;
    Promise.resolve(this.onFrame?.(frame)).catch(error => {
      this.onError?.(error instanceof Error ? error : new Error(String(error)));
    }).finally(() => {
      const pending = this.pendingFrame;
      this.pendingFrame = null;
      this.frameBusy = false;
      if (pending && this.onFrame) this.dispatchFrame(pending);
    });
  }

  private fail(error: Error): void {
    this.clearReadyTimer();
    this.readyReject?.(error);
    this.readyResolve = null;
    this.readyReject = null;
    this.onError?.(error);
  }

  private clearReadyTimer(): void {
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.readyTimer = null;
  }

  async stop(): Promise<void> {
    this.clearReadyTimer();
    this.readyResolve = null;
    this.readyReject = null;
    this.onFrame = null;
    this.onError = null;
    this.pendingFrame = null;
    this.running = false;
    if (this.nativeStarted) {
      this.nativeStarted = false;
      getDxgiNativeAddon().stopLoupe();
    }
  }
}
