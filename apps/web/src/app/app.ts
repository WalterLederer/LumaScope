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

  // Long Animation Frame entries expose the scripts and rendering phases that
  // actually made a frame miss its deadline; Long Task attribution alone is
  // usually just "unknown" in Chromium.
  private readonly rendererLongAnimationFrameObserver = typeof PerformanceObserver !== 'undefined'
    ? new PerformanceObserver(entries => {
      for (const entry of entries.getEntries()) {
        if (entry.duration < 100) continue;
        const frame = entry as PerformanceEntry & {
          blockingDuration?: number;
          renderStart?: number;
          styleAndLayoutStart?: number;
          scripts?: Array<{
            duration?: number;
            forcedStyleAndLayoutDuration?: number;
            invoker?: string;
            invokerType?: string;
            sourceURL?: string;
            sourceFunctionName?: string;
            sourceCharPosition?: number;
          }>;
        };
        const scripts = (frame.scripts ?? []).map(script => ({
          durationMs: Number((script.duration ?? 0).toFixed(1)),
          forcedStyleAndLayoutMs: Number((script.forcedStyleAndLayoutDuration ?? 0).toFixed(1)),
          invoker: script.invoker,
          invokerType: script.invokerType,
          sourceURL: script.sourceURL,
          sourceFunctionName: script.sourceFunctionName,
          sourceCharPosition: script.sourceCharPosition
        })).sort((a, b) => b.durationMs - a.durationMs).slice(0, 10);
        console.warn('[Performance] Renderer long animation frame ' + JSON.stringify({
          durationMs: Number(entry.duration.toFixed(1)),
          startTimeMs: Number(entry.startTime.toFixed(1)),
          blockingDurationMs: Number((frame.blockingDuration ?? 0).toFixed(1)),
          renderDelayMs: frame.renderStart ? Number((frame.renderStart - entry.startTime).toFixed(1)) : null,
          styleAndLayoutDelayMs: frame.styleAndLayoutStart ? Number((frame.styleAndLayoutStart - entry.startTime).toFixed(1)) : null,
          scriptDurationMs: Number(scripts.reduce((sum, script) => sum + script.durationMs, 0).toFixed(1)),
          scripts,
          page: window.location.href,
          visibility: document.visibilityState
        }));
      }
    })
    : null;

  constructor() {
    try {
      this.rendererLongTaskObserver?.observe({ entryTypes: ['longtask'] });
      if (PerformanceObserver.supportedEntryTypes?.includes('long-animation-frame')) {
        this.rendererLongAnimationFrameObserver?.observe({ entryTypes: ['long-animation-frame'] });
      } else {
        console.warn('[Performance] Long-animation-frame entries are not supported by this Chromium build.');
      }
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
