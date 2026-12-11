import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  ElementRef,
  inject,
  input,
  OnDestroy,
  output,
  signal,
  untracked,
  viewChild
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { CdkMenu, CdkMenuItem, CdkMenuTrigger } from '@angular/cdk/menu';
import { CaptionComponent, ButtonTooltipDirective, IconComponent } from '@light-matter/ui';
import { CacheImageStatus, FileInfo, thumbnailDimensions, formatGpsCoordinates, formatOsDateTime as formatSystemDateTime } from 'internal-api';
import { FileSystem } from '../../../ipc/file-system';
import { ProcessManager } from '../../../ipc/process-manager';
import { ImageFileActions } from '../../../viewer/services/view-navigator/image-file-actions';
import { GalleryViewMode } from '../../../gallery/components/images/images.component.types';
import { distinctUntilChanged, map, Subscription } from 'rxjs';
import { DevicePixelRatioService } from '../../../system/services/device-pixel-ratio/device-pixel-ratio.service';
import { Configuration } from '../../../system/services/configuration/configuration';
import { ThumbnailLoaderService } from '../../../system/services/thumbnail-loader/thumbnail-loader.service';
import { imageUrl, thumbUrl } from '../../../viewer/utils/image-url';
import { getCachedFileTypeIcon } from '../../utils/file-type-icon-cache';
import { formatDecimalNumber, formatNumber } from '../../utils/format-number';

const supportedThumbnailExtensions = new Set([
  'avif', 'bmp', 'gif', 'heic', 'heif', 'jpe', 'jpeg', 'jpg',
  'jxl', 'jxr', 'exr', 'ohsp', 'png', 'raw', 'dng', 'rw2',
  'hdr', 'svg', 'tif', 'tiff', 'webp'
]);

@Component({
  selector: 'app-thumbnail, tr[app-thumbnail]',
  imports: [
    CaptionComponent,
    ButtonTooltipDirective,
    IconComponent,
    CdkMenu,
    CdkMenuItem,
    CdkMenuTrigger
  ],
  templateUrl: './thumbnail.component.html',
  styleUrl: './thumbnail.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[style.--fit]': 'fit()',
    '[class.view-tiles]': "viewMode() === 'tiles'",
    '[class.directory-entry]': 'image().isDirectory',
    '[class.view-details]': "viewMode() === 'details'",
    '[class.view-details-mode]': "viewMode() === 'details' || viewMode() === 'details-no-thumbnails'",
    '[class.view-details-no-thumbnails]': "viewMode() === 'details-no-thumbnails'",
    '[class.sdr-detail-preview]': "viewMode() === 'details' && comparisonMode() === 'sdr'",
    '[attr.title]': "(viewMode() === 'thumbnails' || viewMode() === 'tiles') ? tooltipText() : null",
    '(mouseenter)': 'hovered.emit(image())',
    '(mouseleave)': 'hovered.emit(null)',
    '(click)': 'onHostClick()',
    '(dblclick)': 'doubleClicked.emit(image())',
    '(contextmenu)': 'openWindowsContextMenu($event)'
  }
})
export class ThumbnailComponent implements OnDestroy {
  private static windowsPlatformPromise: Promise<boolean> | null = null;
  private static windowsContextMenuActionInitialized = false;
  private static lastWindowsContextMenuTarget: { path: string; target: ThumbnailComponent } | null = null;
  private static readonly instancesByPath = new Map<string, Set<ThumbnailComponent>>();
  private static readonly cacheStatusChecks = new Map<string, Promise<{ cached?: boolean; failed?: boolean }>>();

  private static getCacheStatus(imageUrl: string): Promise<{ cached?: boolean; failed?: boolean }> {
    const cachedRequest = this.cacheStatusChecks.get(imageUrl);
    if (cachedRequest) return cachedRequest;

    const request = (async (): Promise<{ cached?: boolean; failed?: boolean }> => {
      const statusUrl = new URL(imageUrl);
      statusUrl.searchParams.set('status', '1');
      const controller = new AbortController();
      let timeout: ReturnType<typeof setTimeout> | null = null;
      try {
        const result = await Promise.race([
          fetch(statusUrl.toString(), { cache: 'no-store', signal: controller.signal })
            .then(async response => {
              if (!response.ok) throw new Error(`Cache check failed: HTTP ${response.status} ${response.statusText}`.trim());
              return await response.json() as { cached?: boolean; failed?: boolean };
            }),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              controller.abort();
              reject(new Error('Cache status check timed out after 8 seconds.'));
            }, 8000);
          })
        ]);
        return result;
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    })();

    this.cacheStatusChecks.set(imageUrl, request);
    // Keep the cache bounded while retaining results across virtual-row recreation.
    if (this.cacheStatusChecks.size > 5000) {
      const oldestKey = this.cacheStatusChecks.keys().next().value;
      if (oldestKey !== undefined && oldestKey !== imageUrl) this.cacheStatusChecks.delete(oldestKey);
    }
    return request;
  }

  /* DI */
  private readonly devicePixelRatioService = inject(DevicePixelRatioService);

  private readonly configuration = inject(Configuration);

  readonly comparisonMode = toSignal(
    this.configuration.config().pipe(map(config => config.system.comparisonMode ?? 'hdr')),
    { initialValue: 'hdr' }
  );

  private readonly thumbnailLoader = inject(ThumbnailLoaderService);

  private readonly elementRef = inject(ElementRef);

  /** Native host element for lightweight parent-side row selection. */
  get hostElement(): HTMLElement {
    return this.elementRef.nativeElement as HTMLElement;
  }

  readonly onHostClick = (): void => {
    this.clicked.emit(this.image());
  };
  private readonly fileSystem = inject(FileSystem);

  private readonly processManager = inject(ProcessManager);

  private readonly imageFileActions = inject(ImageFileActions);

  /* Inputs/outputs */
  readonly isWindows = signal(false);

  private readonly rowActionsMenuTrigger = viewChild(CdkMenuTrigger);

  readonly image = input.required<FileInfo>();
  readonly folderIconFilter = input('');
  readonly rowNumber = input<number | null>(null);
  readonly detailProgress = input<{ date: number | null; gpsDate: number | null; dimensions: number | null; size: number | null } | null>(null);

  readonly formatOsDateTime = (value: number | Date | null | undefined): string => {
    if (value === null || value === undefined || !Number.isFinite(value instanceof Date ? value.getTime() : value)) return '—';
    return formatSystemDateTime(value);
  };

  readonly formatDetailDateTime = (value: number | Date | null | undefined): string => {
    if (value === null || value === undefined || !Number.isFinite(value instanceof Date ? value.getTime() : value)) return '—';
    return formatSystemDateTime(value, '—', 'compact');
  };

  readonly viewMode = input<GalleryViewMode>('thumbnails');

  readonly cacheStatus = input<CacheImageStatus | null>(null);

  readonly locationDisplayName = input<string | null>(null);
  readonly detailPath = input<string>('');

  readonly gpsDateLabel = computed(() => {
    const timestamp = this.cacheStatus()?.gpsTimestamp;
    if (timestamp === null || timestamp === undefined || !Number.isFinite(timestamp)) return '—';
    const modifiedAt = this.image().modifiedAt;
    if (typeof modifiedAt === 'number' && Number.isFinite(modifiedAt)
      && Math.floor(timestamp) === Math.floor(modifiedAt / 1000)) return '=';
    return this.formatDetailDateTime(timestamp * 1000);
  });

  readonly gpsCoordinates = computed(() => {
    const status = this.cacheStatus();
    if (status?.latitude === null || status?.latitude === undefined || status.longitude === null || status.longitude === undefined) return '—';
    return formatGpsCoordinates(status.latitude, status.longitude);
  });

  readonly cacheStatusLoading = input(false);

  readonly refreshToken = input(0);

  readonly selected = input(false);
  readonly databaseMode = input(false);
  readonly sourceFileStatus = signal<'checking' | 'present' | 'missing' | null>(null);

  readonly clicked = output<FileInfo>();

  readonly doubleClicked = output<FileInfo>();

  readonly rowSelected = output<FileInfo>();

  readonly hovered = output<FileInfo | null>();

  readonly cacheUpdated = output<string>();

  readonly cacheFolderRequested = output<void>();

  readonly reCacheFileRequested = output<FileInfo>();

  readonly reCacheFolderRequested = output<void>();

  readonly requestCacheFolder = (): void => {
    this.cacheFolderRequested.emit();
  };

  readonly requestReCacheFile = (): void => {
    const image = this.image();
    this.reCacheFileRequested.emit(image);
  };

  readonly requestReCacheFolder = (): void => {
    this.reCacheFolderRequested.emit();
  };

  readonly copyImagePath = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(this.image().path);
    } catch (error) {
      console.error('Could not copy image path:', error);
    }
  };

  readonly openImagePath = async (): Promise<void> => {
    const folder = await this.fileSystem.dirname(this.image().path);
    const error = await this.processManager.openPath(folder);
    if (error) window.alert(error);
  };

  private readonly verifyDatabaseSourceFile = async (): Promise<boolean> => {
    if (!this.databaseMode() || this.image().isDirectory) return true;
    const path = this.image().path;
    this.sourceFileStatus.set('checking');
    try {
      const exists = await this.fileSystem.fileExists(path);
      if (this.image().path === path) this.sourceFileStatus.set(exists ? 'present' : 'missing');
      return exists;
    } catch {
      this.sourceFileStatus.set(null);
      return true;
    }
  };

  readonly openImageFile = async (): Promise<void> => {
    if (!await this.verifyDatabaseSourceFile()) {
      window.alert('File is missing from disk:\\n' + this.image().path);
      return;
    }
    const error = await this.processManager.openPath(this.image().path);
    if (error) window.alert(error);
  };

  private openRowActionsMenu(): void {
    this.rowSelected.emit(this.image());
    // Selection renders the existing hamburger trigger. Open it after Angular
    // has completed that render instead of constructing a second menu.
    requestAnimationFrame(() => this.rowActionsMenuTrigger()?.open());
  }

  readonly openWindowsContextMenu = async (event: MouseEvent): Promise<void> => {
    if (event.ctrlKey && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      this.openRowActionsMenu();
      return;
    }
    if (!this.isWindows()) return;
    event.preventDefault();
    event.stopPropagation();
    const path = this.image().path;
    if (!await this.verifyDatabaseSourceFile()) {
      window.alert('File is missing from disk:\\n' + path);
      return;
    }
    console.info('[WindowsShellContextMenu] Renderer right-click received at ' + new Date().toISOString() + '; source=thumbnail; path=' + path);
    this.rowSelected.emit(this.image());
    ThumbnailComponent.lastWindowsContextMenuTarget = { path: path.toLocaleLowerCase(), target: this };
    try {
      await this.processManager.showWindowsContextMenu(path, event.screenX, event.screenY);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : String(error));
    }
  };

  readonly exportHex = async (): Promise<void> => {
    const result = await this.fileSystem.exportHex(this.image().path);
    if (!result.success) window.alert(result.errorMessage ?? 'HEX export failed.');
  };

  readonly deleteImageFile = async (): Promise<void> => {
    const deleted = await this.imageFileActions.confirmAndDelete(this.image().path);
    if (deleted === false) window.alert('The image could not be deleted.');
  };

  /* State */
  private readonly pixelRatio = toSignal(
    this.devicePixelRatioService
      .pixelRatio()
      .pipe(distinctUntilChanged())
  );

  readonly isSvg = computed(() => this.imageSuffix() === 'svg');

  readonly url = computed(() => {
    const image = this.image();
    if (this.isSvg()) return imageUrl(image.path, this.refreshToken());
    const pixelRatio = this.pixelRatio() || 1;
    const maxPreview = thumbnailDimensions.large;
    return thumbUrl(image.path, maxPreview.width / pixelRatio, maxPreview.height / pixelRatio, this.refreshToken());
  });

  // Sort operations may replace FileInfo objects while retaining the same path.
  // The thumbnail request depends on its stable resource identity, not object identity.
  readonly thumbnailRequestKey = computed(() =>
    `${this.image().path}| ${this.refreshToken()}|${this.pixelRatio() || 1}`
  );

  readonly isLoading = signal<boolean>(true);

  readonly isCaching = signal<boolean>(true);

  readonly isCacheStatusReady = signal<boolean>(false);

  readonly isVisible = signal<boolean>(false);

  readonly hasError = signal<boolean>(false);

  readonly thumbnailError = signal<string | null>(null);

  readonly dynamicRange = computed(() => {
    const isHdr = this.cacheStatus()?.isHdr;
    return isHdr === null || isHdr === undefined ? '—' : isHdr ? 'HDR' : 'SDR';
  });

  readonly dynamicRangeLabel = computed(() => this.dynamicRange());

  readonly imageDimensions = computed(() => {
    const status = this.cacheStatus();
    const width = status?.width;
    const height = status?.height;
    if (typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) return '—';
    return `${formatNumber(Math.trunc(width))} × ${formatNumber(Math.trunc(height))}`;
  });

  readonly imageSuffix = computed(() => {
    const name = this.image().name.split(/[\\/]/).pop() ?? this.image().name;
    const dotIndex = name.lastIndexOf('.');
    return dotIndex > 0 && dotIndex < name.length - 1
      ? name.slice(dotIndex + 1).toLocaleLowerCase()
      : '—';
  });

  readonly isSupportedThumbnail = computed(() => supportedThumbnailExtensions.has(this.imageSuffix()));

  readonly fileTypeIcon = signal<string | null>(null);

  private readonly loadFileTypeIcon = effect(() => {
    const file = this.image();
    if (file.isDirectory || this.isSupportedThumbnail()) {
      this.fileTypeIcon.set(null);
      return;
    }
    const request = getCachedFileTypeIcon(
      file.path,
      this.imageSuffix(),
      path => this.processManager.getFileTypeIcon(path)
    );
    void request.then(icon => {
      if (this.image().path === file.path) this.fileTypeIcon.set(icon);
    });
  });

  readonly formattedFileSize = computed(() => {
    const bytes = Math.max(0, Number(this.image().size) || 0);
    const units = ['KB', 'MB', 'GB'];
    let value = bytes / 1024;
    let unitIndex = 0;

    while (value >= 1024 && unitIndex < units.length - 1) {
      value /= 1024;
      unitIndex++;
    }

    return `${formatDecimalNumber(value)} ${units[unitIndex]}`;
  });

  readonly tooltipText = computed(() => [
    `File: ${this.image().name}`,
    this.selected() && this.databaseMode() && this.sourceFileStatus() === 'missing' ? 'Status: MISSING FROM DISK' : '',
    `Number: ${this.rowNumber() === null ? '—' : formatNumber(this.rowNumber()!)}`,
    `Dimensions: ${this.imageDimensions()}`,
    `Size: ${this.formattedFileSize()}`,
    `Date: ${this.formatOsDateTime(this.image().modifiedAt)}`
  ].join('\n'));

  private cacheEntryLabel(entry: CacheImageStatus['thumbnail']): string {
    if (entry?.status === 'valid') {
      return '✓';
    }
    return entry?.status === 'stale' ? 'Invalid' : 'Missing';
  }

  readonly thumbCacheLabel = computed(() => {
    if (this.isSvg()) return 'Direct';
    if (this.cacheStatusLoading()) return 'Checking…';
    const status = this.cacheStatus();
    if (!status) return 'Unknown';
    return this.image().path.toLowerCase().endsWith('.ohsp')
      ? this.cacheEntryLabel(status.fullSize ?? null)
      : this.cacheEntryLabel(status.thumbnail ?? null);
  });

  readonly cacheLocationTitle = computed(() => {
    const status = this.cacheStatus();
    return [
      this.isSvg() ? 'Thumbnail: original SVG rendered directly by Chromium' : this.image().path.toLowerCase().endsWith('.ohsp')
        ? 'Thumbnail: uses the full-size OHSP image'
        : status?.thumbnail ? `Thumbnail: ${status.thumbnail.path}` : 'Thumbnail: no DB entry',
      status?.fullSize ? `Full-size: ${status.fullSize.path}` : status?.fullSizeRequired ? 'Full-size: no DB entry' : 'Full-size: not required'
    ].join('\\n');
  });

  readonly fullSizeConversionLabel = computed(() => {
    if (this.isSvg()) return '-';
    if (this.cacheStatusLoading()) return 'Checking…';
    const status = this.cacheStatus();
    if (!status) return 'Unknown';
    if (!status.fullSizeRequired) return '-';
    return this.cacheEntryLabel(status.fullSize ?? null);
  });

  readonly detailMissing = {
    name: computed(() => !this.image().name.trim()),
    date: computed(() => this.formatDetailDateTime(this.image().modifiedAt) === '—'),
    gpsDate: computed(() => this.gpsDateLabel() === '—'),
    dimensions: computed(() => this.imageDimensions() === '—'),
    size: computed(() => this.image().size === null || this.image().size === undefined || !Number.isFinite(Number(this.image().size))),
    suffix: computed(() => this.imageSuffix() === '—'),
    dynamicRange: computed(() => this.dynamicRange() === '—'),
    thumbnail: computed(() => !this.isSvg() && !this.cacheStatusLoading()
      && (this.thumbCacheLabel() === 'Missing' || this.thumbCacheLabel() === 'Invalid' || this.thumbCacheLabel() === 'Unknown')),
    fullSize: computed(() => !this.isSvg() && !this.cacheStatusLoading()
      && this.cacheStatus()?.fullSizeRequired === true
      && ['Missing', 'Invalid', 'Unknown'].includes(this.fullSizeConversionLabel())),
    gps: computed(() => this.gpsCoordinates() === '—'),
    location: computed(() => !(this.locationDisplayName() ?? '').trim()),
    path: computed(() => !this.detailPath().trim())
  };

  readonly imageFileInfo = computed(() => {
    const dimensions = this.imageDimensions();
    return dimensions === '—'
      ? this.formattedFileSize()
      : `${this.formattedFileSize()} (${dimensions})`;
  });

  // Preserve the complete source image in thumbnail and tile previews.
  protected readonly fit = signal('contain');

  private loaderSubscription: Subscription | null = null;

  private static readonly visibilityObservers = new Map<Element | null, {
    observer: IntersectionObserver;
    targets: Map<Element, ThumbnailComponent>;
  }>();

  private visibilityRoot: Element | null = null;

  private observeVisibility(): void {
    const element = this.elementRef.nativeElement as Element;
    const root = element.closest('.wrapper');
    let shared = ThumbnailComponent.visibilityObservers.get(root);

    if (!shared) {
      const targets = new Map<Element, ThumbnailComponent>();
      const observer = new IntersectionObserver(entries => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const target = entry.target;
          const component = targets.get(target);
          if (!component) continue;
          observer.unobserve(target);
          targets.delete(target);
          component.isVisible.set(true);
        }

        if (targets.size === 0) {
          observer.disconnect();
          ThumbnailComponent.visibilityObservers.delete(root);
        }
      }, {
        root,
        rootMargin: '200px 0px'
      });
      shared = { observer, targets };
      ThumbnailComponent.visibilityObservers.set(root, shared);
    }

    this.visibilityRoot = root;
    shared.targets.set(element, this);
    shared.observer.observe(element);
  }

  private stopObservingVisibility(): void {
    const element = this.elementRef.nativeElement as Element;
    const root = this.visibilityRoot;
    const shared = ThumbnailComponent.visibilityObservers.get(root);
    if (!shared) return;

    shared.observer.unobserve(element);
    shared.targets.delete(element);
    if (shared.targets.size === 0) {
      shared.observer.disconnect();
      ThumbnailComponent.visibilityObservers.delete(root);
    }
    this.visibilityRoot = null;
  }

  /* Constructor */
  constructor() {
    if (!ThumbnailComponent.windowsContextMenuActionInitialized) {
      this.processManager.onWindowsContextMenuAction(filePath => {
        const key = filePath.toLocaleLowerCase();
        const lastTarget = ThumbnailComponent.lastWindowsContextMenuTarget;
        const matchingInvocation = lastTarget?.path === key ? lastTarget.target : null;
        const candidates = [...(ThumbnailComponent.instancesByPath.get(key) ?? [])];
        const target = matchingInvocation?.elementRef.nativeElement.isConnected
          ? matchingInvocation
          : candidates.find(candidate => candidate.elementRef.nativeElement.isConnected
            && candidate.elementRef.nativeElement.getClientRects().length > 0)
            ?? candidates.find(candidate => candidate.elementRef.nativeElement.isConnected);
        ThumbnailComponent.lastWindowsContextMenuTarget = null;
        console.info('[WindowsShellContextMenu] LumaScope action target=' + (target ? (target === matchingInvocation ? 'invoking-thumbnail' : 'visible-thumbnail-fallback') : 'not-found')
          + '; path=' + filePath + '; candidates=' + candidates.length);
        target?.openRowActionsMenu();
      });
      ThumbnailComponent.windowsContextMenuActionInitialized = true;
    }
    effect(onCleanup => {
      const selected = this.selected();
      const databaseMode = this.databaseMode();
      const file = this.image();
      if (!selected || !databaseMode || file.isDirectory) {
        this.sourceFileStatus.set(null);
        return;
      }
      this.sourceFileStatus.set('checking');
      let active = true;
      void this.fileSystem.fileExists(file.path).then(exists => {
        if (active && this.image().path === file.path) this.sourceFileStatus.set(exists ? 'present' : 'missing');
      }).catch(() => {
        if (active && this.image().path === file.path) this.sourceFileStatus.set(null);
      });
      onCleanup(() => { active = false; });
    });
    effect(onCleanup => {
      const key = this.image().path.toLocaleLowerCase();
      const targets = ThumbnailComponent.instancesByPath.get(key) ?? new Set<ThumbnailComponent>();
      targets.add(this);
      ThumbnailComponent.instancesByPath.set(key, targets);
      onCleanup(() => {
        targets.delete(this);
        if (targets.size === 0) ThumbnailComponent.instancesByPath.delete(key);
      });
    });
    ThumbnailComponent.windowsPlatformPromise ??= this.processManager.getPlatform()
      .then(platform => platform === 'win32')
      .catch(() => false);
    void ThumbnailComponent.windowsPlatformPromise.then(isWindows => this.isWindows.set(isWindows));
    effect(onCleanup => {
      this.thumbnailRequestKey();
      const image = untracked(() => this.image());
      // A zoom change can rerun this effect while a virtual row is outside
      // the viewport. Do not reset its completed cache state before visibility
      // allows a new request to start; otherwise the row can remain Checking.
      if (this.isSupportedThumbnail() && !this.isVisible()) return;
      this.hasError.set(false);
      this.thumbnailError.set(null);
      this.isLoading.set(true);
      this.isCaching.set(true);
      this.isCacheStatusReady.set(false);
      if (!this.isSupportedThumbnail()) {
        this.isCaching.set(false);
        this.isCacheStatusReady.set(true);
        this.isLoading.set(false);
        return;
      }

      let cancelled = false;
      let preflightTimer: ReturnType<typeof setTimeout> | null = null;
      let loadTimer: ReturnType<typeof setTimeout> | null = null;
      const controller = new AbortController();
      this.loaderSubscription?.unsubscribe();
      onCleanup(() => {
        cancelled = true;
        if (preflightTimer) clearTimeout(preflightTimer);
        if (loadTimer) clearTimeout(loadTimer);
        controller.abort();
        this.loaderSubscription?.unsubscribe();
      });

      const imageUrl = this.url();
      void (async () => {
        let cached = false;
        let cacheCheckFailed = false;
        const preflightStartedAt = performance.now();
        let statusUrl: URL | null = null;
        if (!this.isSvg()) {
          try {
            statusUrl = new URL(imageUrl);
            statusUrl.searchParams.set('status', '1');
            const statusResult = await ThumbnailComponent.getCacheStatus(imageUrl);
            if (cancelled) return;
            if (statusResult.failed) {
              this.hasError.set(true);
              this.thumbnailError.set('Thumbnail decoding previously failed for this unchanged file. Use Re-Cache file to retry.');
              this.isCaching.set(false);
              this.isLoading.set(false);
              this.isCacheStatusReady.set(true);
              return;
            }
            cached = statusResult.cached === true;
          } catch (error) {
            // Cache-status checks are shared across virtual-row recreations.
            // A zoom-only rerender therefore reuses the same result or in-flight request.
            cacheCheckFailed = true;
            if (!cancelled) {
              const details = error instanceof Error
                ? { name: error.name, message: error.message, stack: error.stack }
                : error !== null && typeof error === 'object'
                  ? error as Record<string, unknown>
                  : { message: String(error) };
              console.warn('[Thumbnail] Cache status check failed; continuing with image request: ' + JSON.stringify({
                path: image.path,
                elapsedMs: Math.round(performance.now() - preflightStartedAt),
                statusUrl: statusUrl?.toString() ?? imageUrl,
                error: details
              }));
            }
          }
        }
        if (cancelled) return;

        this.isCaching.set(!this.isSvg() && !cached && !cacheCheckFailed);
        this.isCacheStatusReady.set(true);
        this.loaderSubscription = this.thumbnailLoader.add(imageUrl, () => {
          // Queue wait time is not image-loading time; start the timeout only
          // when one of the loader's four concurrent slots is actually available.
          loadTimer = setTimeout(() => {
            if (cancelled || !this.isLoading()) return;
            this.thumbnailError.set('Thumbnail image loading timed out after 120 seconds.');
            this.hasError.set(true);
            this.isLoading.set(false);
            this.loaderSubscription?.unsubscribe();
          }, 120000);
        }).subscribe({
          next: success => {
            this.hasError.set(!success);
            if (!success) this.thumbnailError.set('Thumbnail image request failed (image load error).');
            if (success) this.cacheUpdated.emit(this.image().path);
          },
          complete: () => {
            if (loadTimer) clearTimeout(loadTimer);
            this.isLoading.set(false);
          }
        });
      })();
    });

    this.observeVisibility();
  }

  ngOnDestroy() {
    this.stopObservingVisibility();
    this.loaderSubscription?.unsubscribe();
  }
}
