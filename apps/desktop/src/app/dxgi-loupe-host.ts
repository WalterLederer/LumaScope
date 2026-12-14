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
  private onFrame: ((frame: DxgiLoupeFrame) => void) | null = null;
  private onError: ((error: Error) => void) | null = null;

  async start(
    deviceName: string,
    onFrame: (frame: DxgiLoupeFrame) => void,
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
    } catch (error) {
      this.running = false;
      this.clearReadyTimer();
      this.readyResolve = null;
      this.readyReject = null;
      throw error instanceof Error ? error : new Error(String(error));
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
    this.onFrame?.({ sequence: event.sequence ?? 0, width: 268, height: 268, pixels });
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
    if (!this.running) return;
    this.running = false;
    getDxgiNativeAddon().stopLoupe();
  }
}
