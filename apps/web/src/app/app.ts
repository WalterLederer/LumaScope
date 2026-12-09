import { Component, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Title } from '@angular/platform-browser';
import { RouterModule } from '@angular/router';
import { OverlayComponent } from '@light-matter/ui';
import { supportedFileExtensions } from 'internal-api';
import { firstValueFrom } from 'rxjs';
import { GalleryLocations } from '../gallery/services/gallery-locations/gallery-locations';
import { GalleryState } from '../gallery/services/gallery-state/gallery-state';
import { FileSystem } from '../ipc/file-system';
import { ThemeService } from '../system/services/theme/theme.service';
import { CaptureHotkeyService } from '../capture/capture-hotkey.service';
import { Keyboard } from '../system/services/keyboard/keyboard';
import { ViewNavigator } from '../viewer/services/view-navigator/view-navigator';

@Component({
  imports: [ RouterModule, OverlayComponent ],
  selector: 'app-root',
  templateUrl: './app.html',
  styleUrl: './app.scss',
  host: {
    '(dragover)': 'onDragOver($event)',
    '(drop)': 'onDrop($event)'
  }
})
export class App {
  private readonly title = inject(Title);

  private readonly fileSystem = inject(FileSystem);

  private readonly galleryLocations = inject(GalleryLocations);

  private readonly galleryState = inject(GalleryState);

  private readonly viewNavigator = inject(ViewNavigator);


  private readonly themeService = inject(ThemeService);

  private readonly keyboard = inject(Keyboard);

  // Register the desktop global-shortcut listeners as soon as the main renderer starts.
  // The capture panel itself may not be mounted until its detached window is opened.
  private readonly captureHotkeyService = inject(CaptureHotkeyService);

  private readonly rendererLongTaskObserver = typeof PerformanceObserver !== 'undefined'
    ? new PerformanceObserver(entries => {
      for (const entry of entries.getEntries()) {
        if (entry.duration < 100) continue;
        const attribution = (entry as PerformanceEntry & { attribution?: Array<{ name?: string; containerType?: string; containerName?: string; containerId?: string }> }).attribution?.map(item => ({
          name: item.name,
          containerType: item.containerType,
          containerName: item.containerName,
          containerId: item.containerId
        })) ?? [];
        // Electron's console-message event preserves the rendered message text,
        // not additional console arguments. Serialize details into the first
        // argument so renderer diagnostics are not reduced to "[object Object]".
        console.warn('[Performance] Renderer long task ' + JSON.stringify({
          durationMs: Number(entry.duration.toFixed(1)),
          startTimeMs: Number(entry.startTime.toFixed(1)),
          entryName: entry.name,
          page: window.location.href,
          visibility: document.visibilityState,
          attribution
        }));
      }
    })
    : null;

  constructor() {
    try {
      this.rendererLongTaskObserver?.observe({ entryTypes: ['longtask'] });
    } catch (error) {
      console.warn('[Performance] Long-task observation is unavailable:', error);
    }
    // Periodic IPC roundtrips distinguish renderer stalls from main-process stalls.
    // Log only delayed responses or delayed renderer timers to keep normal logs quiet.
    let previousHeartbeatAt = performance.now();
    let heartbeatPending = false;
    window.setInterval(() => {
      const startedAt = performance.now();
      const timerDelayMs = Math.max(0, startedAt - previousHeartbeatAt - 1000);
      previousHeartbeatAt = startedAt;
      if (heartbeatPending) {
        if (timerDelayMs >= 500) {
          console.warn('[Performance] Renderer heartbeat timer delayed', {
            delayMs: Math.round(timerDelayMs),
            page: window.location.href,
            visibility: document.visibilityState
          });
        }
        return;
      }

      heartbeatPending = true;
      void window.desktop.Diagnostics.ping().then(result => {
        const roundTripMs = performance.now() - startedAt;
        if (roundTripMs >= 200 || timerDelayMs >= 500) {
          console.warn('[Performance] Renderer IPC heartbeat delayed', {
            roundTripMs: Math.round(roundTripMs),
            rendererTimerDelayMs: Math.round(timerDelayMs),
            windowRole: result.windowRole,
            mainReceivedAt: result.receivedAt,
            page: window.location.href,
            visibility: document.visibilityState
          });
        }
      }).catch(error => {
        console.warn('[Performance] Renderer IPC heartbeat failed', {
          error: error instanceof Error ? error.message : String(error),
          rendererTimerDelayMs: Math.round(timerDelayMs),
          page: window.location.href
        });
      }).finally(() => {
        heartbeatPending = false;
      });
    }, 1000);

    this.installInputEventTrace();

    this.setAppTitle();
    this.keyboard.keydown().pipe(takeUntilDestroyed()).subscribe(event => {
      if (event.repeat || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
      // The GalleryPage owns the L shortcut because it supplies the
      // currently selected folder. Keep the app-level listener only for S;
      // handling L here as well opened the Location window twice per keypress.
      if (event.code !== 'KeyS') return;
      event.preventDefault();
      void window.desktop.CapturePreviewWindow.open();
    });
  }

  private installInputEventTrace(): void {
    const doc = document;
    const view = window;
    const describeTarget = (target: EventTarget | null): string | null => {
      if (!(target instanceof Element)) return null;
      const locationButton = target.closest('.status-location-button, .capture-window-open-button');
      const browseRow = target.closest('table.detail-native-table tbody > tr');
      const offlineRow = target.closest('table.mbtiles-map-table tbody > tr');
      if (!locationButton && !browseRow && !offlineRow) return null;
      const element = locationButton ?? browseRow ?? offlineRow!;
      const row = element.matches('tr') ? element as HTMLTableRowElement : null;
      return [
        element.tagName.toLowerCase(),
        element.className ? '.' + String(element.className).trim().replace(/\\s+/g, '.') : '',
        row?.getAttribute('data-image-path') ?? row?.getAttribute('data-folder-path') ?? null
      ].filter(Boolean).join(' ');
    };
    const trace = (phase: 'capture' | 'bubble') => (event: Event): void => {
      const target = describeTarget(event.target);
      if (!target) return;
      const mouse = event as MouseEvent;
      console.info('[InputEventTrace] ' + JSON.stringify({
        type: event.type,
        phase,
        target,
        button: typeof mouse.button === 'number' ? mouse.button : null,
        detail: typeof mouse.detail === 'number' ? mouse.detail : null,
        isTrusted: event.isTrusted,
        pointerId: 'pointerId' in event ? (event as PointerEvent).pointerId : null,
        defaultPrevented: event.defaultPrevented,
        activeElement: doc.activeElement?.tagName ?? null,
        visibility: doc.visibilityState,
        time: Math.round(view.performance.now())
      }));
    };
    for (const type of ['pointerdown', 'pointerup', 'click'] as const) {
      doc.addEventListener(type, trace('capture'), true);
      doc.addEventListener(type, trace('bubble'), false);
    }
    const traceFocus = (type: 'blur' | 'focus') => (): void => {
      console.info('[InputEventTrace] ' + JSON.stringify({
        type: 'window-' + type,
        activeElement: doc.activeElement?.tagName ?? null,
        visibility: doc.visibilityState,
        time: Math.round(view.performance.now())
      }));
    };
    view.addEventListener('blur', traceFocus('blur'));
    view.addEventListener('focus', traceFocus('focus'));
  }

  setAppTitle = () => this.title.setTitle('LumaScope');

  protected readonly onDragOver = (event: DragEvent) => {
    if (event.dataTransfer?.types.includes('Files')) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    }
  };

  protected readonly onDrop = async (event: DragEvent) => {
    if (!event.dataTransfer?.files.length) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    const file = Array.from(event.dataTransfer.files).find(droppedFile => {
      const path = window.desktop.getPathForFile(droppedFile);
      const name = path.split(/[\\/]/).pop() ?? '';
      const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
      return extension !== name && supportedFileExtensions.includes(extension);
    });

    if (!file) {
      return;
    }

    const path = window.desktop.getPathForFile(file);
    const directory = await this.fileSystem.dirname(path);
    const navigation = this.galleryState.navigateTo(directory);
    this.galleryLocations.addLocation(directory);

    await firstValueFrom(navigation);
    await firstValueFrom(this.viewNavigator.selectImage(path));

    // ImageView is the persistent application view; selecting an image updates it directly.
  };
}
