import { Dialog } from '@angular/cdk/dialog';
import { AsyncPipe, DecimalPipe, DOCUMENT, NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, DestroyRef, HostListener, effect, ElementRef, inject, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { ConfirmationDialogComponent, SliderComponent, ButtonTooltipDirective} from '@light-matter/ui';
import { allThumbnailSizes, CapturePreview, defaultThumbnailSize, Desktop, ExifTags, HexReadRow, ImageHistogram, PhotoDatabaseRecord, thumbnailDimensions, formatGpsCoordinate as formatSystemGpsCoordinate, formatGpsCoordinates, formatOsDateTime } from 'internal-api';
import { catchError, distinctUntilChanged, filter, firstValueFrom, from, fromEvent, map, of, startWith, switchMap, take, tap } from 'rxjs';
import { ExifService } from '../../../ipc/exif';
import { HistogramService } from '../../../ipc/histogram';
import { OcrService } from '../../../system/services/ocr/ocr.service';
import { ProcessManager } from '../../../ipc/process-manager';
import { CacheManager } from '../../../ipc/cache-manager';
import { FileSystem } from '../../../ipc/file-system';
import { formatNumber } from '../../../ui/utils/format-number';
import { SettingsPanelComponent } from '../../../settings/components/settings-dialog/settings-dialog.component';
import { Configuration } from '../../../system/services/configuration/configuration';
import { ThemeService } from '../../../system/services/theme/theme.service';
import { Keyboard } from '../../../system/services/keyboard/keyboard';
import { CapturePreviewStore } from '../../../capture/capture-preview-store';
import { CaptureHotkeyService } from '../../../capture/capture-hotkey.service';
import { ExifInfoComponent } from '../../components/exif-info/exif-info.component';
import { ImageRendererComponent } from '../../components/image-renderer/image-renderer.component';
import { HdrImageBrightnessRenderer, HdrLoupeRenderer, HdrLoupeRegion } from './hdr-loupe-renderer';
import { imageDynamicRange } from '../../utils/image-dynamic-range';
import { ImagePositioningService } from '../../services/image-positioning/image-positioning.service';
import {
  defaultImagePositioningResult,
  ImageDimensions,
  ImagePositioningResult
} from '../../services/image-positioning/image-positioning.types';
import { ViewNavigator } from '../../services/view-navigator/view-navigator';
import { ImageFileActions } from '../../services/view-navigator/image-file-actions';
import { GalleryCacheBuild } from '../../../gallery/services/gallery-cache-build/gallery-cache-build';
import { GalleryState } from '../../../gallery/services/gallery-state/gallery-state';
import { GalleryPage } from '../../../welcome/pages/gallery/gallery.page';
import { MarkdownViewerComponent } from '../../../ui/components/markdown-viewer/markdown-viewer.component';
import { RendererMemoryPanelComponent } from '../../../system/components/renderer-memory-panel/renderer-memory-panel.component';
import { getCachedFileTypeIcon } from '../../../ui/utils/file-type-icon-cache';

const HDR_WEBGPU_BRIGHTNESS_CORRECTION = 0.4;

const halfToFloat = (half: number): number => {
  const sign = (half & 0x8000) ? -1 : 1;
  const exponent = (half >>> 10) & 0x1f;
  const fraction = half & 0x3ff;
  if (exponent === 0) return sign * Math.pow(2, -14) * fraction / 1024;
  if (exponent === 31) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * Math.pow(2, exponent - 15) * (1 + fraction / 1024);
};

const hdrPixelRawHex = (value: number): string => `0x${value.toString(16).padStart(4, '0').toUpperCase()}`;

const hdrPixelColorHex = (value: number): string => {
  const mapped = value <= 0 ? 0 : value / (1 + value);
  const encoded = mapped <= 0.0031308 ? mapped * 12.92 : 1.055 * Math.pow(mapped, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(encoded * 255))).toString(16).padStart(2, '0');
};


const imagePreviewExtensions = new Set([
  'avif', 'bmp', 'gif', 'heic', 'heif', 'jpe', 'jpeg', 'jpg',
  'jxl', 'jxr', 'exr', 'ohsp', 'png', 'raw', 'dng', 'rw2',
  'hdr', 'svg', 'tif', 'tiff', 'webp'
]);

// A global key event can be observed by more than one mounted image-view instance.
// Claim each navigation keyup once so one physical press advances only one image.
const handledImageNavigationKeyEvents = new WeakSet<KeyboardEvent>();

interface LeafletMap {
  setView(center: [number, number], zoom: number, options?: { animate?: boolean }): LeafletMap;
  fitBounds(bounds: [[number, number], [number, number]], options?: { padding?: [number, number]; maxZoom?: number; animate?: boolean }): LeafletMap;
  getZoom(): number;
  setZoom(zoom: number, options?: { animate?: boolean }): LeafletMap;
  panBy(offset: [number, number], options?: { animate?: boolean }): LeafletMap;
  invalidateSize(options?: { animate?: boolean; pan?: boolean; debounceMoveend?: boolean }): LeafletMap;
  on(event: 'zoomend', callback: () => void): LeafletMap;
  remove(): void;
}

interface LeafletPolyline {
  addTo(map: LeafletMap): LeafletPolyline;
  remove(): LeafletPolyline;
  setStyle(style: { opacity?: number }): LeafletPolyline;
}

interface LeafletMarker {
  setLatLng(position: [number, number]): LeafletMarker;
  addTo(map: LeafletMap): LeafletMarker;
}

interface LeafletTileLayer {
  addTo(map: LeafletMap): LeafletTileLayer;
  remove(): LeafletTileLayer;
}

interface LeafletApi {
  map(element: HTMLElement, options?: { zoomControl?: boolean; keyboard?: boolean; minZoom?: number; maxZoom?: number }): LeafletMap;
  tileLayer(url: string, options: { attribution: string; maxZoom: number; maxNativeZoom?: number }): LeafletTileLayer;
  marker(position: [number, number]): LeafletMarker;
  polyline(positions: [number, number][], options?: { color?: string; weight?: number; opacity?: number; lineCap?: string; lineJoin?: string }): LeafletPolyline;
}

let leafletLoadPromise: Promise<LeafletApi> | null = null;

const loadLeaflet = (document: Document): Promise<LeafletApi> => {
  const view = document.defaultView as (Window & { L?: LeafletApi }) | null;
  if (view?.L) return Promise.resolve(view.L);
  if (leafletLoadPromise) return leafletLoadPromise;

  leafletLoadPromise = new Promise<LeafletApi>((resolve, reject) => {
    const cssId = 'light-matter-leaflet-css';
    if (!document.getElementById(cssId)) {
      const link = document.createElement('link');
      link.id = cssId;
      link.rel = 'stylesheet';
      link.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
      document.head.appendChild(link);
    }

    const scriptId = 'light-matter-leaflet-script';
    const existing = document.getElementById(scriptId) as HTMLScriptElement | null;
    const script = existing ?? document.createElement('script');
    const finish = (): void => {
      const leaflet = (document.defaultView as (Window & { L?: LeafletApi }) | null)?.L;
      if (leaflet) resolve(leaflet);
      else reject(new Error('Leaflet loaded but its API was not available.'));
    };
    script.addEventListener('load', finish, { once: true });
    script.addEventListener('error', () => {
      script.remove();
      reject(new Error('Could not load the Leaflet map library.'));
    }, { once: true });
    if (!existing) {
      script.id = scriptId;
      script.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
      script.async = true;
      document.head.appendChild(script);
    }
  }).catch(error => {
    leafletLoadPromise = null;
    throw error;
  });

  return leafletLoadPromise;
};

@Component({
  selector: 'app-image-view',
  imports: [
    AsyncPipe,
    NgTemplateOutlet,
    ImageRendererComponent,
    SettingsPanelComponent,
    ReactiveFormsModule,
    SliderComponent,
    DecimalPipe,
      ExifInfoComponent,
    GalleryPage,
    MarkdownViewerComponent,
    RendererMemoryPanelComponent,
    ButtonTooltipDirective
  ],
  templateUrl: './image-view.html',
  styleUrl: './image-view.scss',
  host: { '[class.decoding]': 'isDecoding()', '[class.browse-layout]': "activeImageSidebarTab() === 'gallery'" },
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class ImageView {
  readonly formatNumber = formatNumber;
  /* DI */
  protected readonly viewNavigator = inject(ViewNavigator);
  private readonly imageFileActions = inject(ImageFileActions);

  protected readonly galleryCacheBuild = inject(GalleryCacheBuild);

  private readonly galleryState = inject(GalleryState);
  private readonly galleryPage = viewChild(GalleryPage);
  protected readonly galleryBrowseFolderCount = computed(() => this.galleryPage()?.browseFolderCount() ?? 0);
  protected readonly gallerySelectedFolderPosition = computed(() => this.galleryPage()?.selectedBrowseFolderPosition() ?? 0);
  private readonly galleryThumbSize = toSignal(this.galleryState.thumbSize(), { initialValue: defaultThumbnailSize });
  protected readonly gallerySelectedLocation = toSignal(this.galleryState.selectedLocation(), { initialValue: null });
  private readonly galleryDiagnosticImages = toSignal(this.galleryState.images(), { initialValue: [] });
  protected readonly galleryDiagnosticLoadedCount = computed(() => this.galleryDiagnosticImages().length);
  protected readonly galleryDiagnosticTotalCount = this.galleryState.totalFileCount;
  protected readonly galleryDiagnosticWindowStart = this.galleryState.galleryWindowStart;

  private readonly keyboard = inject(Keyboard);

  private readonly captureHotkeyService = inject(CaptureHotkeyService);

  private readonly destroyRef = inject(DestroyRef);

  private readonly document = inject(DOCUMENT);

  private readonly desktopApi = (this.document.defaultView as unknown as { desktop?: Desktop } | null)?.desktop;

  protected readonly detachedMapWindowOpen = signal(false);
  protected readonly overlayMapWindowOpen = signal(false);

  protected readonly openCaptureWindow = async (): Promise<void> => {
    await this.desktopApi?.CapturePreviewWindow.open();
  };

  protected readonly openOverlayWindow = async (): Promise<void> => {
    const api = this.desktopApi?.MapOverlayWindow;
    if (!api) return;
    if (this.overlayMapWindowOpen()) { await api.focus(); return; }
    this.overlayMapWindowOpen.set(true);
  };

  private readonly checkLocationPhotoDatabase = async (directory: string, recursive = false): Promise<{ total: number; missingCount: number }> => {
    const sourceFiles = !recursive ? this.galleryState.getFilesystemFilesSnapshot(directory) ?? undefined : undefined;
    return this.cacheManager.checkPhotoDatabaseCoverage(directory, recursive, sourceFiles);
  };

  private readonly openLocationWindowAfterCache = async (directory: string): Promise<void> => {
    console.warn('[StartupTiming] Location window open flow started after database synchronization', {
      timestamp: new Date().toISOString(),
      rendererElapsedMs: Math.round(performance.now()),
      directory,
      recursive: (this.galleryState.dataSourceValue() === 'database' && this.galleryState.includeFilesRecursiveValue())
    });
    try {
      const recursive = (this.galleryState.dataSourceValue() === 'database' && this.galleryState.includeFilesRecursiveValue());
      const scan = await this.exif.scanMissingPhotoRecords([directory], false, recursive);
      if (!scan.success) {
        throw new Error(scan.errorMessage || 'The photo database synchronization failed.');
      }
      if (!scan.data) {
        throw new Error('The photo database synchronization returned no result.');
      }
      const completeness = await this.checkLocationPhotoDatabase(directory, recursive);
      if (completeness.missingCount > 0) {
        this.document.defaultView?.alert(
          `The photo database is still incomplete: ${completeness.missingCount} of ${completeness.total} images are missing current records. The Location window was not opened.`
        );
        return;
      }
      await this.setDetachedMapWindowOpen(true);
    } catch (error) {
      this.document.defaultView?.alert(
        `Could not synchronize the photo database for this location: ${error instanceof Error ? error.message : String(error)}. The Location window was not opened.`
      );
    }
  };

  protected readonly openLocationWindow = async (): Promise<void> => {
    console.warn('[StartupTiming] Location window open requested in renderer', {
      timestamp: new Date().toISOString(),
      rendererElapsedMs: Math.round(performance.now()),
      alreadyOpen: this.detachedMapWindowOpen(),
      selectedLocation: this.gallerySelectedLocation() || null
    });
    const api = this.desktopApi?.MapWindow;
    if (!api) return;
    if (this.detachedMapWindowOpen()) {
      await api.focus();
      return;
    }

    const selectedImage = await firstValueFrom(this.selectedImage$.pipe(take(1)));
    const directory = this.gallerySelectedLocation() || (selectedImage ? await this.fileSystem.dirname(selectedImage.path) : '');
    if (directory) {
      try {
        const completeness = await this.checkLocationPhotoDatabase(directory, (this.galleryState.dataSourceValue() === 'database' && this.galleryState.includeFilesRecursiveValue()));
        if (completeness.missingCount > 0) {
          ConfirmationDialogComponent.open(this.dialog, {
            title: 'Photo database incomplete',
            description: `${completeness.missingCount} of ${completeness.total} images in the current folder are missing database records or have changed since the last scan. Synchronize the photo database now before opening the Location window?`,
            confirmLabel: 'Synchronize database',
            defaultAction: 'confirm'
          }).pipe(take(1)).subscribe(() => {
            void this.openLocationWindowAfterCache(directory);
          });
          return;
        }
      } catch (error) {
        this.document.defaultView?.alert(
          `Could not verify the photo database for the current folder: ${error instanceof Error ? error.message : String(error)}. The Location window was not opened.`
        );
        return;
      }
    }
    await this.setDetachedMapWindowOpen(true);
  };

  protected readonly setDetachedMapWindowOpen = async (open: boolean): Promise<void> => {
    const coordinates = this.gpsCoordinates();
    const api = this.desktopApi?.MapWindow;
    if (!api) return;
    if (open) {
      console.warn('[StartupTiming] Location window open dispatched from renderer', {
        timestamp: new Date().toISOString(),
        rendererElapsedMs: Math.round(performance.now()),
        hasCoordinates: Boolean(coordinates),
        selectedLocation: this.gallerySelectedLocation() || null
      });
      this.selectedImage$.pipe(take(1)).subscribe(image => {
        void api.open(coordinates?.latitude ?? null, coordinates?.longitude ?? null, coordinates?.direction ?? undefined, image?.path ?? null, this.gallerySelectedLocation() ?? null, (this.galleryState.dataSourceValue() === 'database' && this.galleryState.includeFilesRecursiveValue()));
      });
      this.detachedMapWindowOpen.set(true);
    } else {
      await api.close();
      this.detachedMapWindowOpen.set(false);
    }
  };

  private readonly exif = inject(ExifService);

  private readonly histogram = inject(HistogramService);
  protected readonly capturePreviewStore = inject(CapturePreviewStore);
  protected readonly histogramCaptureCanvas = viewChild<ElementRef<HTMLCanvasElement>>('histogramCaptureCanvas');
  protected readonly loupeCapturePreviewCanvas = viewChild<ElementRef<HTMLCanvasElement>>('loupeCapturePreviewCanvas');
  protected readonly loupeShowsCapturePreview = signal(false);
  protected readonly loupeCaptureZoomCanvas = viewChild<ElementRef<HTMLCanvasElement>>('loupeCaptureZoomCanvas');
  private readonly capturePreviewLoupeRenderer = new HdrLoupeRenderer();
  private readonly capturePreviewSwatchRenderer = new HdrLoupeRenderer();
  private capturePreviewSwatchRenderRequest = 0;
  private capturePreviewLoupeRenderRequest = 0;
  private readonly capturePreviewLoupeEffect = effect(() => {
    const enabled = this.loupeShowsCapturePreview();
    const frame = this.capturePreviewStore.frame();
    const mouse = this.lastMousePosition();
    const sourcePoint = this.loupeSourcePoint();
    // Read the viewChild signal as a dependency: the conditional canvas may not
    // exist during the first effect run. When Angular creates it, this effect
    // must run again instead of leaving the initial WebGPU canvas gray.
    const canvas = this.loupeCaptureZoomCanvas();
    // Re-render when the cursor, source frame, canvas, or magnification changes,
    // including slider changes while the cursor is stationary.
    this.loupePixelSize();
    this.loupeSizeScale();
    if (!enabled || !frame || !canvas || !this.loupeEnabled()) return;
    void this.renderCapturePreviewSwatch(frame, sourcePoint);
    const request = ++this.capturePreviewLoupeRenderRequest;
    requestAnimationFrame(() => {
      if (request === this.capturePreviewLoupeRenderRequest) void this.renderCapturePreviewLoupe(frame, request);
    });
  });

  private readonly processManager = inject(ProcessManager);

  private readonly cacheManager = inject(CacheManager);

  private readonly fileSystem = inject(FileSystem);
  private readonly ocrService = inject(OcrService);


  private readonly imagePositioningService = inject(ImagePositioningService);


  private readonly dialog = inject(Dialog);

  private escapePressedWhileDialogOpen = false;

  private readonly configuration = inject(Configuration);

  protected readonly themeService = inject(ThemeService);

  protected readonly zoomSliderColorControl = new FormControl(this.themeService.zoomSliderColorValue(), { nonNullable: true });

  protected readonly settingsFilePath = signal('');
  protected readonly settingsFileError = signal<string | null>(null);

  protected readonly openSettingsFile = async (): Promise<void> => {
    this.settingsFileError.set(null);
    try {
      const error = await this.processManager.openConfigFile();
      if (error) this.settingsFileError.set(error);
    } catch (error) {
      this.settingsFileError.set(error instanceof Error ? error.message : String(error));
    }
  };

  protected readonly openSettingsFolder = async (): Promise<void> => {
    this.settingsFileError.set(null);
    try {
      const error = await this.processManager.openConfigFolder();
      if (error) this.settingsFileError.set(error);
    } catch (error) {
      this.settingsFileError.set(error instanceof Error ? error.message : String(error));
    }
  };

  private readonly loadSettingsFilePath = async (): Promise<void> => {
    try {
      this.settingsFilePath.set((await this.processManager.getSystemPaths()).appConfig);
    } catch (error) {
      this.settingsFileError.set(error instanceof Error ? error.message : String(error));
    }
  };

  private readonly readStoredBoolean = (key: string, fallback: boolean): boolean => {
    try {
      const value = this.document.defaultView?.localStorage.getItem(`${key}`);
      return value === null || value === undefined ? fallback : value === 'true';
    } catch {
      return fallback;
    }
  };

  private readonly storeBoolean = (key: string, value: boolean): void => {
    try {
      this.document.defaultView?.localStorage.setItem(`${key}`, String(value));
    } catch {
      // Preferences remain usable for the current session if storage is unavailable.
    }
  };

  /* State */
  protected readonly selectedImage$ = this.viewNavigator.selectedImage();
  private readonly selectedImageSignal = toSignal(this.selectedImage$, { initialValue: null });
  protected readonly selectedFileRecord = signal<PhotoDatabaseRecord | null>(null);
  private readonly selectedFileRecordEffect = effect(onCleanup => {
    const path = this.selectedImageSignal()?.path ?? '';
    // Browse status metadata is supplied by the already loaded gallery row.
    // Do not issue a full photo-database record query for every Up/Down move.
    if (this.activeImageSidebarTab() === 'gallery') return;
    if (!path) {
      this.selectedFileRecord.set(null);
      this.gallerySelectedDimensions.set({ width: 0, height: 0 });
      return;
    }
    let cancelled = false;
    // Keep the previous metadata visible while the next record is fetched.
    // Clearing it here makes the entire status box flash empty on every
    // selection change during gallery scrolling. The full database record
    // already contains dimensions, so reuse it for the Browse status bar.
    const applyRecord = (record: PhotoDatabaseRecord | null): void => {
      if (cancelled || this.selectedImageSignal()?.path !== path) return;
      this.selectedFileRecord.set(record);
      const parseDimension = (value: unknown): number => {
        const number = Number(value);
        return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0;
      };
      this.gallerySelectedDimensions.set({
        width: parseDimension(record?.['width']),
        height: parseDimension(record?.['height'])
      });
    };
    void this.cacheManager.getPhotoDatabaseRecord(path).then(applyRecord).catch(() => applyRecord(null));
    onCleanup(() => { cancelled = true; });
  });
  protected readonly formatStatusGpsLocation = (record: PhotoDatabaseRecord | null): string => {
    const rawLatitude = record?.['latitude'];
    const rawLongitude = record?.['longitude'];
    if (rawLatitude === null || rawLatitude === undefined || rawLatitude === ''
        || rawLongitude === null || rawLongitude === undefined || rawLongitude === '') return '—';

    const latitude = Number(rawLatitude);
    const longitude = Number(rawLongitude);
    // Many files/databases use 0/0 as an unset GPS placeholder, not a real fix.
    if (latitude === 0 && longitude === 0) return '—';

    return Number.isFinite(latitude) && latitude >= -90 && latitude <= 90
      && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180
      ? formatGpsCoordinates(latitude, longitude)
      : '—';
  };
  protected readonly formatStatusFileSize = (value: unknown): string => {
    const size = Number(value);
    return Number.isFinite(size) && size >= 0 ? this.formatFileSize(size) : '—';
  };
  protected readonly formatStatusDate = (value: unknown, seconds = false): string => {
    const timestamp = Number(value) * (seconds ? 1000 : 1);
    return Number.isFinite(timestamp) && timestamp > 0
      ? formatOsDateTime(new Date(timestamp))
      : '—';
  };
  protected readonly selectedFileExtension = computed(() => {
    const path = this.selectedImageSignal()?.path ?? '';
    const name = path.split(/[\\/]/).pop() ?? path;
    const dot = name.lastIndexOf('.');
    return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '';
  });
  protected readonly isSelectedFilePreviewSupported = computed(() =>
    imagePreviewExtensions.has(this.selectedFileExtension())
  );
  protected readonly selectedFileTypeIcon = signal<string | null>(null);
  private readonly selectedFileTypeIconEffect = effect(onCleanup => {
    const image = this.selectedImageSignal();
    // Clear the previous file's icon immediately. Native Windows icon lookup
    // is asynchronous, so retaining the old value can briefly show (for
    // example) a ZIP icon while a newly selected MP4's VLC icon is loading.
    this.selectedFileTypeIcon.set(null);
    if (!image || this.isSelectedFilePreviewSupported()) {
      return;
    }
    let cancelled = false;
    onCleanup(() => { cancelled = true; });
    void getCachedFileTypeIcon(
      image.path,
      this.selectedFileExtension(),
      path => this.processManager.getFileTypeIcon(path)
    ).then(icon => {
      if (!cancelled) this.selectedFileTypeIcon.set(icon);
    });
  });

  protected readonly hasPrevious$ = this.viewNavigator.hasPrevious();

  protected readonly hasNext$ = this.viewNavigator.hasNext();

  protected readonly imagePosition$ = this.viewNavigator.imagePosition();

  protected readonly imageLocation$ = this.imagePositioningService.imageLocation();

  protected readonly defaultImageLocation = defaultImagePositioningResult();

  protected readonly imageDimensions = signal<ImageDimensions>({ width: 0, height: 0 });

  protected readonly pixelColor = signal<{ r: number; g: number; b: number } | null>(null);

  protected readonly pixelDebug = signal('waiting for mouse movement');

  protected readonly isDecoding = signal(false);

  protected readonly debugImageSwitching = signal(this.readDebugImageSwitching());

  protected readonly debugSwitchingPhase = signal<string | null>(null);

  protected readonly debugSwitchingTrace = signal<string[]>([]);

  private debugTraceStartedAt = 0;

  private readonly traceDebugSwitching = (event: string): void => {
    if (!this.debugImageSwitching()) return;
    if (this.debugTraceStartedAt === 0) this.debugTraceStartedAt = performance.now();
    const elapsed = Math.round(performance.now() - this.debugTraceStartedAt);
    const trace = [...this.debugSwitchingTrace(), `${elapsed}ms ${event}`].slice(-5);
    this.debugSwitchingTrace.set(trace);
  };

  private readDebugImageSwitching(): boolean {
    try { return this.document.defaultView?.localStorage.getItem('debugImageSwitching') === 'true'; }
    catch { return false; }
  }

  protected readonly onDebugSwitchingPhase = (phase: string): void => {
    if (this.debugImageSwitching()) {
      this.debugSwitchingPhase.set(phase);
      this.traceDebugSwitching(`renderer ${phase.split(' · ')[0]}`);
    }
  };

  protected readonly loadDuration = signal<number | null>(null);

  protected readonly imageDecodeDuration = signal<number | null>(null);

  protected readonly imageTotalDuration = signal<number | null>(null);

  protected readonly conversionDuration = signal<number | null>(null);
  protected readonly fullSizeFromCache = signal<boolean | null>(null);

  private conversionRequestId = 0;

  protected readonly onImageLoadingChange = (loading: boolean): void => {
    this.isDecoding.set(loading);
    if (loading) {
      this.hdrImageAdjustmentRequest++;
      this.hdrImageAdjustmentPending.set(false);
      this.hdrImageAdjustmentRegion = null;
      this.hdrImageAdjustmentReady.set(false);
      this.hdrImageAdjustmentRenderer.dispose();
      this.hdrSourceDimensions = null;
      void this.desktop?.HdrSource.release().catch(() => undefined);
    }
    this.loadDuration.set(null);
    this.imageDecodeDuration.set(null);
    this.imageTotalDuration.set(null);
    this.conversionRequestId++;
    this.conversionDuration.set(null);
    this.fullSizeFromCache.set(null);
    this.imageLoadFailed.set(false);
  };

  protected readonly imageLoadFailed = signal(false);

  protected readonly loupeEnabled = signal(false);
  protected readonly loupeRgbExpanded = signal(true);

  /** True only while the FP16 capture is successfully rendered through WebGPU. */
  protected readonly hdrLoupeActive = signal(false);

  private readonly hdrLoupeRenderer = new HdrLoupeRenderer();
  private readonly hdrSwatchRenderer = new HdrLoupeRenderer();
  private hdrSwatchRenderRequest = 0;
  private readonly hdrImageAdjustmentRenderer = new HdrImageBrightnessRenderer();
  protected readonly hdrImageAdjustmentPending = signal(false);
  protected readonly hdrImageAdjustmentReady = signal(false);
  protected readonly hdrImageAdjustmentBounds = signal({ left: 0, top: 0, width: 0, height: 0 });
  private hdrImageAdjustmentRegion: HdrLoupeRegion | null = null;
  private hdrImageAdjustmentSdrPixels: Uint8Array | null = null;
  private hdrImageAdjustmentSourceKey = '';
  private hdrImageAdjustmentRequest = 0;
  private hdrImageAdjustmentCapturePromise: Promise<void> | null = null;
  private hdrImageAdjustmentRecaptureQueued = false;

  private readonly readStoredLoupeShape = (): 'circular' | 'rectangular' | 'ruler' | 'vertical-ruler' => {
    try {
      const stored = this.document.defaultView?.localStorage.getItem('loupeShape');
      return stored === 'circular' || stored === 'rectangular' || stored === 'ruler' || stored === 'vertical-ruler' ? stored : 'rectangular';
    } catch {
      return 'rectangular';
    }
  };

  protected readonly loupeShape = signal<'circular' | 'rectangular' | 'ruler' | 'vertical-ruler'>(this.readStoredLoupeShape());

  protected readonly hdrSourcePending = signal(false);

  protected readonly loupeCaptureError = signal<string | null>(null);

  protected readonly loupeSample = signal<{
    width: number; height: number; x: number; y: number; radius: number;
    regionWidth: number; regionHeight: number; centerX: number; centerY: number; data: Uint16Array;
    center: { r: number; g: number; b: number; rHex: string; gHex: string; bHex: string; color: string };
    pixels: Array<{ x: number; y: number; color: string }>;
    zoom: number;
  } | null>(null);

  /** Decode the current center pixel directly from the captured FP16 buffer.
   * This keeps the numeric readout and bars tied to the live capture data,
   * rather than potentially stale convenience fields on the returned sample.
   */
  private readonly renderCapturePreviewSwatch = async (frame: CapturePreview, sourcePoint: { x: number; y: number }): Promise<void> => {
    const request = ++this.capturePreviewSwatchRenderRequest;
    try {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      if (request !== this.capturePreviewSwatchRenderRequest || !this.loupeShowsCapturePreview() || !this.loupeEnabled()) return;
      const canvas = this.document.querySelector<HTMLCanvasElement>('.loupe-capture-rgb-swatch-canvas');
      if (!canvas || frame.width <= 0 || frame.height <= 0 || frame.pixels.length < frame.width * frame.height * 4) return;
      const imageSize = this.imageDimensions();
      if (imageSize.width <= 0 || imageSize.height <= 0) return;
      const x = Math.max(0, Math.min(frame.width - 1, Math.floor(sourcePoint.x * frame.width / imageSize.width)));
      const y = Math.max(0, Math.min(frame.height - 1, Math.floor(sourcePoint.y * frame.height / imageSize.height)));
      const offset = (y * frame.width + x) * 4;
      await this.capturePreviewSwatchRenderer.render(canvas, {
        width: 1, height: 1, centerX: 0, centerY: 0,
        data: frame.pixels.slice(offset, offset + 4)
      }, HDR_WEBGPU_BRIGHTNESS_CORRECTION, 1);
    } catch (error) {
      console.warn('Capture preview HDR pixel swatch WebGPU render failed:', error);
    }
  };

  private readonly renderCapturePreviewLoupe = async (frame: CapturePreview, request: number): Promise<void> => {
    const canvas = this.loupeCaptureZoomCanvas()?.nativeElement;
    if (!canvas || request !== this.capturePreviewLoupeRenderRequest || !this.loupeShowsCapturePreview() || !this.loupeEnabled()) return;
    if (frame.width <= 0 || frame.height <= 0 || frame.pixels.length < frame.width * frame.height * 4) return;
    // The preview is compared against the image shown in the viewer, not against
    // the physical desktop coordinates. Map the image-relative loupe source point
    // into the preview frame; equal-sized images therefore use identical x/y pixels.
    const sourcePoint = this.loupeSourcePoint();
    const imageSize = this.imageDimensions();
    if (imageSize.width <= 0 || imageSize.height <= 0) return;
    const centerX = Math.max(0, Math.min(frame.width - 1,
      Math.floor(sourcePoint.x * frame.width / imageSize.width)));
    const centerY = Math.max(0, Math.min(frame.height - 1,
      Math.floor(sourcePoint.y * frame.height / imageSize.height)));

    const outputWidth = Math.max(1, canvas.parentElement?.clientWidth ?? canvas.clientWidth ?? 280);
    const outputHeight = Math.max(1, canvas.parentElement?.clientHeight ?? canvas.clientHeight ?? 180);
    const zoom = this.loupePixelSize() * this.hdrLoupeSourceScale / this.loupeSizeScale();
    const halfWidth = Math.ceil(outputWidth / Math.max(zoom, 0.01) / 2) + 2;
    const halfHeight = Math.ceil(outputHeight / Math.max(zoom, 0.01) / 2) + 2;
    const left = Math.max(0, centerX - halfWidth);
    const top = Math.max(0, centerY - halfHeight);
    const right = Math.min(frame.width, centerX + halfWidth + 1);
    const bottom = Math.min(frame.height, centerY + halfHeight + 1);
    const width = right - left;
    const height = bottom - top;
    if (width <= 0 || height <= 0) return;
    const data = new Uint16Array(width * height * 4);
    for (let row = 0; row < height; row++) {
      const sourceStart = ((top + row) * frame.width + left) * 4;
      data.set(frame.pixels.subarray(sourceStart, sourceStart + width * 4), row * width * 4);
    }
    try {
      await this.capturePreviewLoupeRenderer.render(canvas, {
        width, height, centerX: centerX - left, centerY: centerY - top, data
      }, HDR_WEBGPU_BRIGHTNESS_CORRECTION, zoom);
    } catch (error) {
      console.warn('Capture preview WebGPU magnifier render failed:', error);
    }
  };

  protected readonly loupeCaptureRgb = computed(() => {
    const frame = this.loupeShowsCapturePreview() ? this.capturePreviewStore.frame() : null;
    const sourcePoint = this.loupeSourcePoint();
    const imageSize = this.imageDimensions();
    if (!frame || !imageSize.width || !imageSize.height || frame.pixels.length < frame.width * frame.height * 4) return null;
    // Use the same image-relative mapping as the magnified capture preview.
    // When image and capture frame have equal dimensions, x/y are identical.
    const x = Math.max(0, Math.min(frame.width - 1, Math.floor(sourcePoint.x * frame.width / imageSize.width)));
    const y = Math.max(0, Math.min(frame.height - 1, Math.floor(sourcePoint.y * frame.height / imageSize.height)));
    const offset = (y * frame.width + x) * 4; const bits = [frame.pixels[offset], frame.pixels[offset + 1], frame.pixels[offset + 2]];
    const toFloat = (v: number): number => { const sign = (v & 0x8000) ? -1 : 1; const exponent = (v >>> 10) & 0x1f; const fraction = v & 0x03ff; if (exponent === 0) return sign * Math.pow(2, -14) * fraction / 1024; if (exponent === 0x1f) return fraction === 0 ? sign * Infinity : NaN; return sign * Math.pow(2, exponent - 15) * (1 + fraction / 1024); };
    return { x, y, r: toFloat(bits[0]), g: toFloat(bits[1]), b: toFloat(bits[2]), rHex: bits[0].toString(16).padStart(4, '0').toUpperCase(), gHex: bits[1].toString(16).padStart(4, '0').toUpperCase(), bHex: bits[2].toString(16).padStart(4, '0').toUpperCase() };
  });

  /** Compare the main screen sample with the capture preview after the existing 0.5 display-value adjustment. */
  protected readonly loupeRgbDifference = computed(() => {
    const main = this.loupeHdrRgb();
    const capture = this.loupeCaptureRgb();
    if (!main || !capture) return null;
    const compare = (mainValue: number, captureValue: number) => {
      const adjustedCapture = captureValue * 0.5;
      const delta = mainValue - adjustedCapture;
      const denominator = Math.max(Math.abs(mainValue), Math.abs(adjustedCapture));
      return {
        delta,
        percent: denominator < 0.0001 ? null : Math.abs(delta) / denominator * 100
      };
    };
    return {
      r: compare(main.r, capture.r),
      g: compare(main.g, capture.g),
      b: compare(main.b, capture.b)
    };
  });

  protected readonly loupeHdrRgb = computed(() => {
    const sample = this.loupeSample();
    if (!sample || sample.data.length < 4) return null;
    const x = Math.max(0, Math.min(sample.regionWidth - 1, Math.round(sample.centerX)));
    const y = Math.max(0, Math.min(sample.regionHeight - 1, Math.round(sample.centerY)));
    const offset = (y * sample.regionWidth + x) * 4;
    if (offset + 2 >= sample.data.length) return null;

    const toFloat = (bits: number): number => {
      const sign = (bits & 0x8000) ? -1 : 1;
      const exponent = (bits >>> 10) & 0x1f;
      const fraction = bits & 0x03ff;
      if (exponent === 0) return sign * Math.pow(2, -14) * (fraction / 1024);
      if (exponent === 0x1f) return fraction === 0 ? sign * Infinity : NaN;
      return sign * Math.pow(2, exponent - 15) * (1 + fraction / 1024);
    };
    const rBits = sample.data[offset];
    const gBits = sample.data[offset + 1];
    const bBits = sample.data[offset + 2];
    return {
      r: toFloat(rBits), g: toFloat(gBits), b: toFloat(bBits),
      rHex: rBits.toString(16).padStart(4, '0').toUpperCase(),
      gHex: gBits.toString(16).padStart(4, '0').toUpperCase(),
      bHex: bBits.toString(16).padStart(4, '0').toUpperCase()
    };
  });

  protected readonly loupePixelSize = signal(24);

  /** Overall visual size of the loupe, independent of pixel magnification. */
  protected readonly loupeSizeScale = signal(1);

  /** Independent brightness controls; keyboard input changes only the active view. */
  protected readonly loupeBrightness = signal(1);

  protected readonly mainImageBrightness = signal(1);
  protected readonly imageContrast = signal(1);
  protected readonly imageGamma = signal(1);
  protected readonly redChannelLevel = signal(1);
  protected readonly greenChannelLevel = signal(1);
  protected readonly blueChannelLevel = signal(1);
  protected readonly invertRedChannel = signal(false);
  protected readonly invertGreenChannel = signal(false);
  protected readonly invertBlueChannel = signal(false);
  protected readonly invertAllRgbChannels = signal(false);
  protected readonly colorIntensity = signal(1);
  protected readonly blackPoint = signal(0);
  protected readonly whitePoint = signal(1);
  protected readonly controlsSidebarVisible = signal(this.readControlsSidebarVisible());
  protected readonly sidebarOnLeft = signal(this.readSidebarOnLeft());
  private readSidebarOnLeft(): boolean {
    try { return this.document.defaultView?.localStorage.getItem('imageSidebarSide') === 'left'; }
    catch { return false; }
  }
  protected readonly helpDocument = signal<string | null>(null);
  private readControlsSidebarVisible(): boolean {
    try { return this.document.defaultView?.localStorage.getItem('imageSidebarVisible') !== 'false'; }
    catch { return true; }
  }
  private readonly readStoredSidebarWidth = (): number => {
    try {
      const stored = Number(this.document.defaultView?.localStorage.getItem('imageSidebarWidth'));
      return Number.isFinite(stored) && stored >= 280 ? Math.min(900, stored) : 340;
    } catch {
      return 340;
    }
  };
  protected readonly sidebarWidth = signal(this.readStoredSidebarWidth());
  private sidebarResizeCleanup: (() => void) | null = null;
  protected readonly startSidebarResize = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    this.sidebarResizeCleanup?.();
    const view = this.document.defaultView;
    if (!view) return;
    const startX = event.clientX;
    const startWidth = this.sidebarWidth();
    const resizeDirection = this.sidebarOnLeft() ? 1 : -1;
    const onMove = (moveEvent: PointerEvent): void => {
      this.sidebarWidth.set(Math.max(280, Math.min(view.innerWidth * 0.7, startWidth + (moveEvent.clientX - startX) * resizeDirection)));
    };
    const onUp = (): void => {
      view.removeEventListener('pointermove', onMove);
      view.removeEventListener('pointerup', onUp);
      view.removeEventListener('pointercancel', onUp);
      try { view.localStorage.setItem('imageSidebarWidth', String(Math.round(this.sidebarWidth()))); } catch { /* Keep the current width for this session. */ }
      this.sidebarResizeCleanup = null;
    };
    view.addEventListener('pointermove', onMove);
    view.addEventListener('pointerup', onUp);
    view.addEventListener('pointercancel', onUp);
    this.sidebarResizeCleanup = onUp;
  };
  protected readonly imageSidebarTabs = [{"id":"gallery","label":"Browse"},{"id":"image","label":"Image"},{"id":"location","label":"Location"},{"id":"capture","label":"Capture"},{"id":"general","label":"General"},{"id":"cache","label":"Cache"},{"id":"memory","label":"Memory"},{"id":"help","label":"Help"}];
  protected readonly imageSubTabs = [{"id":"summary","label":"Summary"},{"id":"actions","label":"Actions"},{"id":"histogram","label":"Histogram"},{"id":"view","label":"View"},{"id":"highlight","label":"Highlight"},{"id":"zoom","label":"Zoom"},{"id":"corrections","label":"Corrections"},{"id":"ocr","label":"OCR"},{"id":"hex","label":"Hex"},{"id":"cache","label":"Cache"}];
  private readActiveImageSidebarTab(): string {
    try { const saved = this.document.defaultView?.localStorage.getItem('activeImageSidebarTab'); return this.imageSubTabs.some(tab => tab.id === saved) ? 'image' : this.imageSidebarTabs.some(tab => tab.id === saved) ? saved! : 'gallery'; }
    catch { return 'gallery'; }
  }
  protected readonly activeImageSidebarTab = signal(this.readActiveImageSidebarTab());
  // Mount the Browse workspace on first use, then keep its directory tree alive
  // while other tabs are active so restored paths are not rescanned on every visit.
  protected readonly browseWorkspaceInitialized = signal(this.activeImageSidebarTab() === 'gallery');
  private readActiveImageSubTab(): string {
    try {
      const stored = this.document.defaultView?.localStorage.getItem('activeImageSubTab');
      if (this.imageSubTabs.some(tab => tab.id === stored)) return stored!;
      return 'summary';
    } catch { return 'summary'; }
  }
  protected readonly activeImageSubTab = signal(this.readActiveImageSubTab());
  protected readonly imageOcrText = signal('');
  protected readonly imageOcrStatus = signal('Select an image and click OCR...');
  protected readonly imageOcrBusy = signal(false);
  private imageOcrRequest = 0;
  protected readonly runImageOcr = async (): Promise<void> => {
    const image = this.selectedImageSignal();
    if (!image) {
      this.imageOcrStatus.set('No image selected.');
      return;
    }
    const request = ++this.imageOcrRequest;
    this.imageOcrBusy.set(true);
    this.imageOcrStatus.set('Recognizing text…');
    this.imageOcrText.set('');
    try {
      const text = await this.ocrService.recognizeImageUrl(image.url);
      if (request !== this.imageOcrRequest) return;
      this.imageOcrText.set(text);
      this.imageOcrStatus.set(text ? 'OCR completed.' : 'No text detected.');
    } catch (error) {
      if (request !== this.imageOcrRequest) return;
      this.imageOcrStatus.set(error instanceof Error ? error.message : String(error));
    } finally {
      if (request === this.imageOcrRequest) this.imageOcrBusy.set(false);
    }
  };
  protected readonly hexFilePath = signal<string | null>(null);
  protected readonly hexFileName = computed(() => this.hexFilePath()?.split(/[\\/]/).pop() ?? 'No file selected');
  protected readonly hexRows = signal<HexReadRow[]>([]);
  protected readonly hexFileSize = signal(0);
  protected readonly hexStartRow = signal(0);
  protected readonly hexLoading = signal(false);
  protected readonly hexStatus = signal('Select a file in the detail list to view its HEX contents.');
  protected readonly hexCopyStatus = signal('');
  protected readonly hexMouseSelection = signal<{ start: number; end: number } | null>(null);
  private hexMouseSelectionAnchor: number | null = null;
  private getHexByteOffsetFromPointer(event: PointerEvent): number | null {
    if (!(event.target instanceof Element)) return null;
    const byteElement = event.target.closest<HTMLElement>('[data-byte-offset]');
    if (!byteElement) return null;
    const offset = Number(byteElement.dataset['byteOffset']);
    return Number.isSafeInteger(offset) && offset >= 0 ? offset : null;
  }
  protected readonly beginHexMouseSelection = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    const offset = this.getHexByteOffsetFromPointer(event);
    if (offset === null) return;
    // Keep the browser's native text selection enabled in the byte and ASCII
    // columns while also tracking the corresponding byte range for HEX copy.
    this.hexMouseSelectionAnchor = offset;
    this.hexMouseSelection.set({ start: offset, end: offset });
    this.hexCopyStatus.set('');
  };
  protected readonly updateHexMouseSelection = (event: PointerEvent): void => {
    if (this.hexMouseSelectionAnchor === null || (event.buttons & 1) === 0) return;
    const offset = this.getHexByteOffsetFromPointer(event);
    if (offset === null) return;
    this.hexMouseSelection.set({
      start: Math.min(this.hexMouseSelectionAnchor, offset),
      end: Math.max(this.hexMouseSelectionAnchor, offset)
    });
  };
  protected readonly finishHexMouseSelection = (event: PointerEvent): void => {
    if (this.hexMouseSelectionAnchor === null) return;
    const offset = this.getHexByteOffsetFromPointer(event);
    if (offset !== null) {
      this.hexMouseSelection.set({
        start: Math.min(this.hexMouseSelectionAnchor, offset),
        end: Math.max(this.hexMouseSelectionAnchor, offset)
      });
    }
    this.hexMouseSelectionAnchor = null;
  };
  protected readonly copyHexMouseSelection = async (): Promise<void> => {
    const selection = this.hexMouseSelection();
    const path = this.hexFilePath();
    if (!selection || !path) return;
    const first = selection.start;
    const last = Math.min(selection.end, this.hexFileSize() - 1);
    const firstRow = Math.floor(first / 16);
    const lastRow = Math.floor(last / 16);
    try {
      const result = await this.fileSystem.readHexRange(path, firstRow * 16, lastRow - firstRow + 1);
      if (!result.success) throw new Error(result.errorMessage || 'Could not read selected bytes.');
      const lines = result.data.rows.map(row => {
        const bytes = row.hex.trim().split(/\\s+/).filter(Boolean);
        const from = Math.max(0, first - row.offset);
        const to = Math.min(16, last - row.offset + 1);
        const selectedBytes = bytes.slice(from, to);
        const selectedAscii = row.ascii.slice(from, to);
        return `${this.formatHexOffset(row.offset + from)}  ${selectedBytes.join(' ')}  ${selectedAscii}`;
      }).filter(Boolean);
      const clipboard = this.document.defaultView?.navigator.clipboard;
      if (!clipboard) throw new Error('Clipboard access is unavailable.');
      await clipboard.writeText(lines.join('\\n'));
      this.hexCopyStatus.set(`Copied selection 0x${this.formatHexOffset(first)}–0x${this.formatHexOffset(last)} (${last - first + 1} bytes).`);
    } catch (error) {
      this.hexCopyStatus.set('Copy failed: ' + (error instanceof Error ? error.message : String(error)));
    }
  };
  protected readonly copyHexLoadedRange = async (): Promise<void> => {
    const rows = this.hexRows();
    if (!rows.length) {
      this.hexCopyStatus.set('No HEX data loaded.');
      return;
    }
    const text = rows.map(row =>
      `${this.formatHexOffset(row.offset)}  ${row.hex}  ${row.ascii}`
    ).join('\\n');
    try {
      const clipboard = this.document.defaultView?.navigator.clipboard;
      if (!clipboard) throw new Error('Clipboard access is unavailable.');
      await clipboard.writeText(text);
      const first = rows[0].offset;
      const last = Math.min(this.hexFileSize() - 1, rows[rows.length - 1].offset + 15);
      this.hexCopyStatus.set(`Copied 0x${this.formatHexOffset(first)}–0x${this.formatHexOffset(last)}.`);
    } catch (error) {
      this.hexCopyStatus.set('Copy failed: ' + (error instanceof Error ? error.message : String(error)));
    }
  };
  private hexRequestId = 0;
  protected readonly hexRowsPerPage = 512;
  protected readonly hexMaxBufferedRows = 768;
  protected readonly hexMeasuredRowHeight = signal(22);
  protected readonly hexHeaderHeight = signal(25);
  protected readonly hexViewportScrollTop = signal(0);
  protected readonly hexViewportHeight = signal(600);
  private readonly hexVirtualOverscanRows = 12;
  protected readonly hexVirtualStart = computed(() => {
    const rowHeight = Math.max(1, this.hexMeasuredRowHeight());
    const firstVisibleRow = Math.max(0, Math.floor((this.hexViewportScrollTop() - this.hexHeaderHeight()) / rowHeight));
    const firstRenderedRow = Math.max(0, firstVisibleRow - this.hexVirtualOverscanRows);
    return Math.min(Math.max(0, firstRenderedRow - this.hexStartRow()), Math.max(0, this.hexRows().length - 1));
  });
  protected readonly hexVisibleRows = computed(() => {
    const count = Math.ceil(Math.max(200, this.hexViewportHeight()) / Math.max(1, this.hexMeasuredRowHeight())) + this.hexVirtualOverscanRows * 2;
    const start = this.hexVirtualStart();
    return this.hexRows().slice(start, start + count);
  });
  protected readonly hexVirtualTopHeight = computed(() =>
    (this.hexStartRow() + this.hexVirtualStart()) * this.hexMeasuredRowHeight()
  );
  protected readonly hexVirtualBottomHeight = computed(() => Math.max(
    0,
    this.hexTotalRows() - this.hexStartRow() - this.hexVirtualStart() - this.hexVisibleRows().length
  ) * this.hexMeasuredRowHeight());
  protected readonly hexTotalRows = computed(() => Math.ceil(this.hexFileSize() / 16));
  protected readonly hexMaxStartRow = computed(() => Math.max(0, this.hexTotalRows() - this.hexRowsPerPage));
  protected readonly hexPositionLabel = computed(() => this.hexTotalRows()
    ? `Rows ${formatNumber(this.hexStartRow() + 1)}–${formatNumber(Math.min(this.hexTotalRows(), this.hexStartRow() + this.hexRows().length))} of ${formatNumber(this.hexTotalRows())}`
    : '');
  protected readonly formatHexOffset = (offset: number): string => offset.toString(16).toUpperCase().padStart(8, '0');
  protected readonly hexStringSegments = (value: string): Array<{ text: string; isString: boolean }> => {
    const pattern = /[A-Za-z0-9]{4,}/g;
    const segments: Array<{ text: string; isString: boolean }> = [];
    let position = 0;
    for (const match of value.matchAll(pattern)) {
      const index = match.index ?? 0;
      if (index > position) segments.push({ text: value.slice(position, index), isString: false });
      segments.push({ text: match[0], isString: true });
      position = index + match[0].length;
    }
    if (position < value.length) segments.push({ text: value.slice(position), isString: false });
    return segments.length ? segments : [{ text: value, isString: false }];
  };
  protected readonly isHexReadableCharacter = (value: string, index: number): boolean =>
    /[A-Za-z0-9]/.test(value[index] ?? '') && /[A-Za-z0-9]{4,}/.test(value);
  private readonly readHexFontSize = (): number => {
    try {
      const stored = Number(this.document.defaultView?.localStorage.getItem('hexFontSize'));
      return Number.isFinite(stored) && stored >= 9 && stored <= 22 ? Math.round(stored) : 11;
    } catch {
      return 11;
    }
  };
  protected readonly hexFontSize = signal(this.readHexFontSize());
  protected readonly setHexFontSize = (value: string): void => {
    const size = Math.max(9, Math.min(22, Math.round(Number(value) || 11)));
    this.hexFontSize.set(size);
    try { this.document.defaultView?.localStorage.setItem('hexFontSize', String(size)); } catch { /* Keep the current session value. */ }
  };
  protected readonly hexByteDisplayMode = signal<'decimal' | 'hex' | 'octal' | 'binary' | 'utf16' | 'utf16-shifted'>('hex');
  protected readonly hexSearchMode = signal<'ascii' | 'hex'>('ascii');
  protected readonly hexSearchTerm = signal('');
  protected readonly hexSearchStatus = signal('');
  protected readonly hexSearchBusy = signal(false);
  private hexSearchRequestId = 0;
  private hexSearchHasMatch = false;
  protected readonly setHexSearchMode = (value: string): void => {
    if (value !== 'ascii' && value !== 'hex') return;
    this.hexSearchMode.set(value);
    this.hexSearchRequestId++;
    this.hexSearchBusy.set(false);
    this.hexSearchHasMatch = false;
    this.hexSearchStatus.set('');
  };
  protected readonly onHexSearchTermChange = (value: string): void => {
    this.hexSearchTerm.set(value);
    this.hexSearchRequestId++;
    this.hexSearchBusy.set(false);
    this.hexSearchHasMatch = false;
    this.hexSearchStatus.set('');
  };
  private readonly getHexSearchBytes = (): number[] | null => {
    const term = this.hexSearchTerm();
    if (!term.length) return null;
    if (this.hexSearchMode() === 'ascii') {
      const bytes = Array.from(term, character => character.charCodeAt(0));
      return bytes.length && bytes.every(value => value >= 0 && value <= 0x7f) ? bytes : null;
    }
    const compact = term.replace(/0x/gi, '').replace(/[\s,;:_-]/g, '');
    if (!compact || compact.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(compact)) return null;
    return compact.match(/.{2}/g)!.map(value => Number.parseInt(value, 16));
  };
  protected readonly searchHexFile = async (direction: 1 | -1): Promise<void> => {
    const path = this.hexFilePath();
    if (!path || this.hexSearchBusy()) return;
    const pattern = this.getHexSearchBytes();
    if (!pattern) {
      this.hexSearchStatus.set(this.hexSearchMode() === 'ascii'
        ? 'Enter ASCII text (7-bit characters) to search.'
        : 'Enter an even number of hexadecimal digits, optionally separated by spaces.');
      return;
    }
    const fileSize = this.hexFileSize();
    if (pattern.length > fileSize) {
      this.hexSearchStatus.set('No match found.');
      return;
    }
    const request = ++this.hexSearchRequestId;
    const initialCursor = this.hexCursorOffset();
    const startOffset = direction > 0
      ? (this.hexSearchHasMatch ? initialCursor + 1 : initialCursor)
      : (this.hexSearchHasMatch ? initialCursor - 1 : fileSize - pattern.length);
    if (startOffset < 0 || startOffset >= fileSize) {
      this.hexSearchStatus.set(direction > 0 ? 'No further match found.' : 'No previous match found.');
      return;
    }
    this.hexSearchBusy.set(true);
    this.hexSearchStatus.set('Searching file…');
    try {
      const result = await this.fileSystem.searchBytes(path, pattern, startOffset, direction);
      if (request !== this.hexSearchRequestId || path !== this.hexFilePath()) return;
      if (!result.success) throw new Error(result.errorMessage || 'Could not search file data.');
      if (result.data !== null) {
        this.hexSearchHasMatch = true;
        this.hexSearchStatus.set(`Match at 0x${result.data.toString(16).toUpperCase().padStart(8, '0')}.`);
        this.setHexCursor(result.data);
      } else {
        this.hexSearchHasMatch = false;
        this.hexSearchStatus.set(direction > 0 ? 'No further match found.' : 'No previous match found.');
      }
    } catch (error) {
      if (request === this.hexSearchRequestId) this.hexSearchStatus.set('Search failed: ' + (error instanceof Error ? error.message : String(error)));
    } finally {
      if (request === this.hexSearchRequestId) this.hexSearchBusy.set(false);
    }
  };
  protected readonly setHexByteDisplayMode = (value: string): void => {
    if (value === 'decimal' || value === 'hex' || value === 'octal' || value === 'binary' || value === 'utf16' || value === 'utf16-shifted') {
      this.hexByteDisplayMode.set(value);
    }
  };
  protected readonly formatHexByte = (hex: string, index: number): string => {
    const raw = hex.slice(index * 3, index * 3 + 2);
    if (!raw.trim()) return this.hexByteDisplayMode() === 'binary' ? '        ' : '   ';
    const value = Number.parseInt(raw, 16);
    switch (this.hexByteDisplayMode()) {
      case 'decimal': return String(value).padStart(3, ' ');
      case 'octal': return value.toString(8).padStart(3, '0');
      case 'binary': return value.toString(2).padStart(8, '0');
      default: return value.toString(16).toUpperCase().padStart(2, '0');
    }
  };
  protected readonly hexUtfIndex = (byteIndex: number): number => Math.floor(byteIndex / 2);
  protected readonly hexShiftedUtfIndex = (byteIndex: number): number => Math.floor((byteIndex - 1) / 2);
  protected readonly hexByteIndices = Array.from({ length: 16 }, (_, index) => index);
  protected readonly hexCursorOffset = signal(0);
  protected readonly hexPositionSliderValue = signal(0);
  protected readonly onHexPositionInput = (event: Event): void => {
    const value = Number((event.currentTarget as HTMLInputElement | null)?.value ?? 0);
    if (Number.isFinite(value)) this.hexPositionSliderValue.set(Math.max(0, Math.min(this.hexMaxStartRow(), Math.floor(value))));
  };
  protected readonly hexCursorRowActive = (rowOffset: number): boolean =>
    Math.floor(this.hexCursorOffset() / 16) === Math.floor(rowOffset / 16);
  protected readonly hexCursorByteIndex = (rowOffset: number): number =>
    this.hexCursorRowActive(rowOffset) ? this.hexCursorOffset() - rowOffset : -1;
  protected readonly hexCursorUtfIndex = (rowOffset: number, shifted = false): number => {
    const byteIndex = this.hexCursorOffset() - rowOffset;
    if (shifted) return byteIndex >= 1 && byteIndex <= 16 ? Math.floor((byteIndex - 1) / 2) : -1;
    return byteIndex >= 0 && byteIndex < 16 ? Math.floor(byteIndex / 2) : -1;
  };
  private readonly setHexViewportScrollTop = (viewport: HTMLElement, value: number): void => {
    viewport.scrollTop = Math.max(0, value);
  };
  private readonly getHexRowHeight = (viewport: HTMLElement): number => {
    const measured = viewport.querySelector('tbody tr.hex-data-row')?.getBoundingClientRect().height ?? 0;
    return Number.isFinite(measured) && measured > 0 ? measured : 22;
  };
  private readonly getHexHeaderHeight = (viewport: HTMLElement): number => {
    const measured = viewport.querySelector('thead tr')?.getBoundingClientRect().height ?? 0;
    return Number.isFinite(measured) && measured > 0 ? measured : 25;
  };
  protected readonly setHexCursor = (offset: number): void => {
    const bounded = Math.max(0, Math.min(Math.max(0, this.hexFileSize() - 1), Math.floor(offset)));
    this.hexCursorOffset.set(bounded);
    const row = Math.floor(bounded / 16);
    const start = this.hexStartRow();
    const viewport = this.hexScrollViewport()?.nativeElement;
    viewport?.focus({ preventScroll: true });
    if (row < start || row >= start + this.hexRows().length) {
      const path = this.hexFilePath();
      void this.loadHexRange(Math.min(row, this.hexMaxStartRow())).then(() => {
        const currentViewport = this.hexScrollViewport()?.nativeElement;
        if (!currentViewport || path !== this.hexFilePath()) return;
        const targetTop = this.getHexHeaderHeight(currentViewport) + row * this.getHexRowHeight(currentViewport);
        this.setHexViewportScrollTop(currentViewport, targetTop);
        this.hexViewportScrollTop.set(targetTop);
        this.hexViewportHeight.set(currentViewport.clientHeight);
      });
      return;
    }
    if (viewport) {
      const rowHeight = this.getHexRowHeight(viewport);
      const rowTop = this.getHexHeaderHeight(viewport) + row * rowHeight;
      if (rowTop < viewport.scrollTop) this.setHexViewportScrollTop(viewport, rowTop);
      else if (rowTop + rowHeight > viewport.scrollTop + viewport.clientHeight) {
        this.setHexViewportScrollTop(viewport, rowTop + rowHeight - viewport.clientHeight);
      }
    }
  };
  protected readonly onHexKeyDown = (event: KeyboardEvent): void => {
    const delta = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1
      : event.key === 'ArrowUp' ? -16 : event.key === 'ArrowDown' ? 16 : 0;
    if (!delta || !this.hexFileSize()) return;
    event.preventDefault();
    event.stopPropagation();
    this.setHexCursor(this.hexCursorOffset() + delta);
  };
  protected readonly formatFileSize = (size: number): string => {
    if (size < 1024) return size + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = size / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return value.toFixed(1) + ' ' + units[unit];
  };
  protected readonly loadHexRange = async (startRow = 0, preserveScrollPosition = false): Promise<void> => {
    const path = this.hexFilePath();
    if (!path) {
      this.hexRows.set([]);
      this.hexStatus.set('No file selected.');
      return;
    }
    const request = ++this.hexRequestId;
    const viewport = this.hexScrollViewport()?.nativeElement;
    const boundedStart = Math.max(0, Math.min(Math.max(0, this.hexTotalRows() - this.hexRowsPerPage), Math.floor(startRow)));
    this.hexLoading.set(true);
    // Keep the existing table and its viewport geometry untouched while an
    // incremental page is being fetched. Only the initial read needs a status.
    if (!this.hexRows().length) this.hexStatus.set('Reading file…');
    try {
      const result = await this.fileSystem.readHexRange(path, boundedStart * 16, this.hexRowsPerPage);
      if (request !== this.hexRequestId || path !== this.hexFilePath()) return;
      if (!result.success) throw new Error(result.errorMessage);
      this.hexFileSize.set(result.data.fileSize);
      if (viewport) {
        this.hexViewportHeight.set(viewport.clientHeight);
        this.hexViewportScrollTop.set(viewport.scrollTop);
        this.hexHeaderHeight.set(this.getHexHeaderHeight(viewport));
      }
      const currentStart = this.hexStartRow();
      const currentRows = this.hexRows();
      if (preserveScrollPosition && currentRows.length) {
        // Merge the fetched range with the current buffer. Tracking by row.offset
        // lets Angular retain all existing row elements instead of rebuilding the table.
        const merged = new Map<number, HexReadRow>();
        for (const row of currentRows) merged.set(row.offset, row);
        for (const row of result.data.rows) merged.set(row.offset, row);
        const mergedRows = [...merged.values()].sort((a, b) => a.offset - b.offset);
        let retainedRows = mergedRows;
        let retainedStart = Math.floor((mergedRows[0]?.offset ?? 0) / 16);
        if (retainedRows.length > this.hexMaxBufferedRows) {
          if (boundedStart < currentStart) {
            // Scrolling upward: preserve the newly loaded leading rows.
            retainedRows = retainedRows.slice(0, this.hexMaxBufferedRows);
          } else {
            // Scrolling downward: preserve the newly loaded trailing rows.
            retainedRows = retainedRows.slice(-this.hexMaxBufferedRows);
          }
          retainedStart = Math.floor((retainedRows[0]?.offset ?? 0) / 16);
        }
        this.hexStartRow.set(retainedStart);
        this.hexRows.set(retainedRows);
      } else {
        this.hexStartRow.set(boundedStart);
        this.hexPositionSliderValue.set(boundedStart);
        this.hexRows.set(result.data.rows);
      }
      this.hexStatus.set(result.data.rows.length ? '' : 'The selected file is empty.');
      // Explicit jumps move to the requested row. Incremental scroll loads never
      // adjust scrollTop: the virtual spacers preserve the absolute file position.
    } catch (error) {
      if (request !== this.hexRequestId) return;
      if (!preserveScrollPosition) this.hexRows.set([]);
      this.hexStatus.set('Could not read HEX data: ' + (error instanceof Error ? error.message : String(error)));
    } finally {
      if (request === this.hexRequestId) {
        this.hexLoading.set(false);
        // If the user moved the scrollbar while a page was loading, immediately
        // reconcile the bounded buffer with the latest viewport position.
        const currentViewport = this.hexScrollViewport()?.nativeElement;
        if (preserveScrollPosition && !this.hexStatus() && currentViewport && this.hexRows().length) {
          this.onHexScroll({ currentTarget: currentViewport } as unknown as Event);
        }
      }
    }
  };
  protected readonly hexScrollViewport = viewChild<ElementRef<HTMLElement>>('hexScrollViewport');
  protected readonly onHexScroll = (event: Event): void => {
    const element = event.currentTarget as HTMLElement | null;
    if (!element) return;

    const rowHeight = this.getHexRowHeight(element);
    const headerHeight = this.getHexHeaderHeight(element);
    this.hexViewportScrollTop.set(element.scrollTop);
    this.hexViewportHeight.set(element.clientHeight);
    if (Math.abs(this.hexMeasuredRowHeight() - rowHeight) > 0.1) this.hexMeasuredRowHeight.set(rowHeight);
    if (Math.abs(this.hexHeaderHeight() - headerHeight) > 0.1) this.hexHeaderHeight.set(headerHeight);
    if (this.hexLoading()) return;

    const start = this.hexStartRow();
    const total = this.hexTotalRows();
    const rows = this.hexRows().length;
    if (!total || !rows) return;
    const firstVisibleRow = Math.max(0, Math.floor((element.scrollTop - headerHeight) / rowHeight));
    const lastVisibleRow = Math.min(total, Math.ceil((element.scrollTop + element.clientHeight - headerHeight) / rowHeight));
    const loadedEnd = start + rows;
    const overlap = 64;
    const pageStep = Math.floor(this.hexRowsPerPage / 2);

    // A scrollbar drag can jump beyond the current contiguous buffer. Replace
    // the buffer around that viewport instead of merging disjoint ranges.
    if (firstVisibleRow < start || firstVisibleRow >= loadedEnd) {
      const nextStart = Math.max(0, Math.min(total - this.hexRowsPerPage, firstVisibleRow - pageStep));
      void this.loadHexRange(nextStart, false);
      return;
    }

    // Fetch only the missing edge. Existing rows remain in the buffer and keep
    // their DOM identity; a bounded buffer prevents unbounded memory growth.
    if (firstVisibleRow < start + overlap && start > 0) {
      const nextStart = Math.max(0, start - pageStep);
      if (nextStart < start) void this.loadHexRange(nextStart, true);
    } else if (lastVisibleRow > loadedEnd - overlap && loadedEnd < total) {
      const nextStart = Math.max(start, loadedEnd - pageStep);
      if (nextStart > start && nextStart < loadedEnd) void this.loadHexRange(nextStart, true);
    }
  };
  protected readonly onHexPositionChange = (event: Event): void => {
    const value = Number((event.currentTarget as HTMLInputElement | null)?.value ?? 0);
    if (!Number.isFinite(value)) return;
    const targetRow = Math.max(0, Math.min(this.hexMaxStartRow(), Math.floor(value)));
    this.hexPositionSliderValue.set(targetRow);
    void this.loadHexRange(targetRow).then(() => {
      const viewport = this.hexScrollViewport()?.nativeElement;
      if (!viewport) return;
      const targetTop = this.getHexHeaderHeight(viewport) + targetRow * this.hexMeasuredRowHeight();
      this.setHexViewportScrollTop(viewport, targetTop);
      this.hexViewportScrollTop.set(targetTop);
      this.hexViewportHeight.set(viewport.clientHeight);
    });
  };
  protected readonly currentImageCacheStatus = signal('Cache status not loaded.');
  protected readonly photoDatabaseRecord = signal<PhotoDatabaseRecord | null>(null);
  protected readonly photoDatabaseRecordEntries = computed(() => {
    const record = this.photoDatabaseRecord();
    if (!record) return [];
    const entries = Object.entries(record)
      .filter(([key]) => key !== 'database_path' && !key.endsWith('_expanded') && !key.endsWith('_type'));
    const relativeFolderEntry = entries.find(([key]) => key === 'relative_folder_path');
    const orderedEntries = entries.filter(([key]) => key !== 'relative_folder_path');
    const pathIdIndex = orderedEntries.findIndex(([key]) => key === 'path_id');
    if (relativeFolderEntry) orderedEntries.splice(pathIdIndex >= 0 ? pathIdIndex + 1 : 0, 0, relativeFolderEntry);
    return orderedEntries.map(([key, value]) => {
        const timestampValue = typeof value === 'number' && Number.isFinite(value)
          ? key === 'gps_timestamp' ? value * 1000
            : ['modified_at', 'location_lookup_attempted_at', 'captured_at_ms'].includes(key) ? value
              : null
          : null;
        const isTimestamp = timestampValue !== null;
        return {
          key,
          type: typeof record[`${key}_type`] === 'string' ? record[`${key}_type`] as string : null,
          // Display SQLite TEXT values verbatim; JSON.stringify would escape backslashes.
          value: typeof value === 'string' ? value : JSON.stringify(value) ?? 'null',
          isNull: value === null || value === undefined || (typeof value === 'number' && value === 0),
          expanded: isTimestamp
            ? formatOsDateTime(timestampValue)
            : ['path_id', 'coordinate_source_id', 'location_name_id'].includes(key)
              && record[`${key}_expanded`] != null
              ? String(record[`${key}_expanded`])
              : null,
          isExpandedId: false,
          isTimestamp,
          isFileSize: false
        };
      });
  });
  protected readonly photoDatabaseRecordStatus = signal('Not loaded.');
  private photoDatabaseRecordRequest = 0;
  protected readonly loadPhotoDatabaseRecord = async (): Promise<void> => {
    const request = ++this.photoDatabaseRecordRequest;
    const image = await this.selectedImage$.pipe(take(1)).toPromise();
    if (!image) {
      this.photoDatabaseRecord.set(null);
      this.photoDatabaseRecordStatus.set('No image selected.');
      return;
    }
    this.photoDatabaseRecord.set(null);
    this.photoDatabaseRecordStatus.set('Loading database record…');
    try {
      const record = await this.cacheManager.getPhotoDatabaseRecord(image.path);
      if (request !== this.photoDatabaseRecordRequest) return;
      this.photoDatabaseRecord.set(record);
      this.selectedFileRecord.set(record);
      const width = Number(record?.['width']);
      const height = Number(record?.['height']);
      this.gallerySelectedDimensions.set({
        width: Number.isFinite(width) && width > 0 ? Math.trunc(width) : 0,
        height: Number.isFinite(height) && height > 0 ? Math.trunc(height) : 0
      });
      this.photoDatabaseRecordStatus.set(record ? '' : 'No database record exists for this image.');
    } catch (error) {
      if (request !== this.photoDatabaseRecordRequest) return;
      this.photoDatabaseRecord.set(null);
      this.photoDatabaseRecordStatus.set(`Could not load database record: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  protected readonly photoLocationResolveActive = signal(false);
  protected readonly photoLocationResolveError = signal('');
  protected readonly resolveCurrentPhotoLocation = async (): Promise<void> => {
    if (this.photoLocationResolveActive()) return;
    const coordinates = this.gpsCoordinates();
    if (!coordinates) {
      this.photoDatabaseRecordStatus.set('GPS coordinates are not available for this image.');
      return;
    }

    const image = await this.selectedImage$.pipe(take(1)).toPromise();
    if (!image) {
      this.photoDatabaseRecordStatus.set('No image selected.');
      return;
    }

    this.photoLocationResolveActive.set(true);
    this.photoLocationResolveError.set('');
    this.photoDatabaseRecordStatus.set('Resolving and saving location…');
    try {
      const location = await this.cacheManager.resolvePhotoLocation(image.path, coordinates.latitude, coordinates.longitude);
      await this.loadPhotoDatabaseRecord();
      this.photoDatabaseRecordStatus.set(location
        ? 'Location resolved and saved to the database.'
        : 'No location name was returned by the reverse-geocoding provider.');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.photoLocationResolveError.set(message);
      this.photoDatabaseRecordStatus.set('Location lookup failed.');
    } finally {
      this.photoLocationResolveActive.set(false);
    }
  };

  protected readonly refreshCurrentImageCache = (): void => {
    this.selectedImage$.pipe(take(1)).subscribe(image => {
      if (!image) { this.currentImageCacheStatus.set('No image selected.'); return; }
      this.currentImageCacheStatus.set('Checking cache…');
      void this.cacheManager.getImageCacheStatuses([image.path]).then(statuses => {
        const status = statuses[0];
        const thumbnail = status?.thumbnail?.status ?? 'not cached';
        const fullSize = !status ? 'unknown' : !status.fullSizeRequired ? 'not required' : status.fullSize?.status ?? 'not cached';
        this.currentImageCacheStatus.set(`Thumbnail: ${thumbnail}; full-size conversion: ${fullSize}`);
      }).catch(error => this.currentImageCacheStatus.set(`Could not read cache status: ${error instanceof Error ? error.message : String(error)}`));
    });
  };
  // Browse row selection is independent from the image currently loaded in the viewer.
  // Selecting rows must not run the viewer's image-loading and metadata effects.
  protected readonly gallerySelectedFilePath = signal<string | null>(null);
  protected readonly gallerySelectedDimensions = signal<ImageDimensions>({ width: 0, height: 0 });
  protected readonly gallerySelectedPosition = signal(0);

  private lastGallerySelectionLocation: string | null = null;

  // A folder switch clears only the transient row highlight. Last used is
  // restored exclusively when its synthetic tree row is clicked.
  private readonly clearGallerySelectionOnLocationChange = effect(() => {
    const location = this.gallerySelectedLocation();
    if (!location || location === this.lastGallerySelectionLocation) return;
    this.lastGallerySelectionLocation = location;
    this.gallerySelectedFilePath.set(null);
  });

  // The highlighted Browse row changes immediately, but status metadata is
  // only useful for the settled selection. Debounce this work so keyboard
  // repeat does not perform a loaded-row lookup and several signal updates
  // for every Up/Down event.
  private readonly gallerySelectionStatusEffect = effect(onCleanup => {
    const path = this.gallerySelectedFilePath();
    this.gallerySelectedLocation();
    this.galleryState.totalFileCount();

    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      if (!path) {
        this.gallerySelectedDimensions.set({ width: 0, height: 0 });
        this.gallerySelectedPosition.set(0);
        return;
      }

      // Keep the last resolved dimensions and position while the new selection
      // is being resolved; the database-record request supplies dimensions.
      // The selected row normally belongs to the loaded gallery window, so its
      // absolute position can be resolved without another database query.
      const loadedPosition = this.galleryState.getLoadedGalleryFilePosition(path);
      const loadedFile = loadedPosition !== null
        ? this.galleryState.getLoadedGalleryFileAtPosition(loadedPosition)
        : null;
      if (loadedFile) {
        // The Photo Database page already carries these fields. Reuse its
        // in-memory row instead of asking the main process for the same record.
        this.selectedFileRecord.set({
          modified_at: loadedFile.modifiedAt ?? loadedFile.createdAt,
          gps_timestamp: loadedFile.gpsTimestamp ?? null,
          file_size: loadedFile.size,
          width: loadedFile.width ?? null,
          height: loadedFile.height ?? null,
          latitude: loadedFile.latitude ?? null,
          longitude: loadedFile.longitude ?? null
        });
        const parseDimension = (value: unknown): number => {
          const number = Number(value);
          return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0;
        };
        this.gallerySelectedDimensions.set({
          width: parseDimension(loadedFile.width),
          height: parseDimension(loadedFile.height)
        });
      }
      const positionPromise = loadedPosition !== null
        ? Promise.resolve(loadedPosition)
        : this.galleryState.getGalleryFilePosition(path);
      void positionPromise.then(position => {
        if (cancelled || this.gallerySelectedFilePath() !== path) return;
        this.gallerySelectedPosition.set(position);
      }).catch(error => {
        if (!cancelled) console.warn('[Browse] Could not resolve selected row position:', path, error);
      });
    }, 250);

    onCleanup(() => {
      cancelled = true;
      clearTimeout(timer);
    });
  });

  protected readonly onGallerySelectedFileChanged = (path: string | null): void => {
    // Current row selection is transient UI state only. It is never persisted
    // or restored when a favorite/folder is opened.
    if (this.gallerySelectedFilePath() === path) return;
    this.gallerySelectedFilePath.set(path);
    const titlePath = path ?? this.selectedImageSignal()?.path ?? this.gallerySelectedLocation() ?? '';
    this.processManager.setWindowTitle(this.makeWindowTitle(titlePath)).catch(() => undefined);
  };

  protected readonly onGalleryImageOpened = (): void => {
    // GalleryPage has already selected the requested file before emitting this event.
    this.setActiveImageSidebarTab('image');
  };

  protected readonly onImageSidebarTabClick = (tab: string): void => {
    if (tab === 'image') {
      const markedPath = this.gallerySelectedFilePath();
      const currentlyOpenedPath = this.selectedImageSignal()?.path ?? null;
      const normalizeFilePath = (path: string | null): string =>
        (path ?? '').replace(/\\/g, '/').replace(/[\\/]+$/, '').toLocaleLowerCase();
      // Only a deliberate click on the Image tab opens the selected Gallery row.
      // Normalize Windows paths so casing or separator differences do not reload
      // the file that is already displayed.
      if (markedPath && normalizeFilePath(markedPath) !== normalizeFilePath(currentlyOpenedPath)) {
        this.viewNavigator.selectImage(markedPath).pipe(take(1)).subscribe(found => {
          if (!found) console.warn('[GalleryNavigation] Marked file is not present in the current gallery:', markedPath);
        });
      }
    }
    this.setActiveImageSidebarTab(tab);
  };

  protected readonly setActiveImageSidebarTab = (tab: string): void => {
    if (!this.imageSidebarTabs.some(item => item.id === tab)) return;
    if (tab === 'gallery') this.browseWorkspaceInitialized.set(true);
    this.activeImageSidebarTab.set(tab);
    // Browse remains mounted while Image is active. GalleryState already reloads
    // the folder when its data-source settings change, so returning here must not
    // force a second full navigation that clears the current row selection.
    if (tab === 'image' && this.activeImageSubTab() === 'cache') {
      this.refreshCurrentImageCache();
      void this.loadPhotoDatabaseRecord();
    }
    if (tab === 'image' && this.activeImageSubTab() === 'summary') {
      if (this.sidebarSectionExpanded('database')) void this.loadPhotoDatabaseRecord();
      // The EXIF stream may have completed while the Image tab was inactive.
      this.exifVisible.set(true);
      this.exifState.set(this.imageTags() ?? false);
    }
    // The selected file may have changed while another sidebar tab was active.
    // Start the HEX read when the Image workspace becomes visible as well.
    if (tab === 'image' && this.activeImageSubTab() === 'hex') void this.loadHexRange(0);
    try { this.document.defaultView?.localStorage.setItem('activeImageSidebarTab', tab); } catch { /* Ignore unavailable storage. */ }
  };
  protected readonly setActiveImageSubTab = (tab: string): void => {
    if (!this.imageSubTabs.some(item => item.id === tab)) return;
    this.activeImageSubTab.set(tab);
    if (tab === 'hex') void this.loadHexRange(0);
    if (tab === 'cache') {
      this.refreshCurrentImageCache();
      void this.loadPhotoDatabaseRecord();
    }
    if (tab === 'summary') {
      if (this.sidebarSectionExpanded('database')) void this.loadPhotoDatabaseRecord();
      // Keep the existing image metadata refresh behavior when Summary is opened.
      this.exifVisible.set(true);
      this.exifState.set(this.imageTags() ?? false);
    }
    if (tab === 'histogram' && !this.histogramVisible()) this.toggleHistogram();
    try { this.document.defaultView?.localStorage.setItem('activeImageSubTab', tab); } catch { /* Ignore unavailable storage. */ }
  };

  protected readonly sidebarSections = signal<Record<string, boolean>>({ zoom: true, brightness: true, basic: true, rgb: true, rgbLevels: false, inverse: false, loupe: true, loupeRenderer: false, highlight: true, toneCurve: false, mode: true, histogram: false, info: true, database: false, general: true, preferences: false, actions: false, copy: false });

  protected readonly sidebarSectionExpanded = (key: string): boolean => ['corrections', 'highlight', 'mode', 'info', 'general'].includes(key) || this.sidebarSections()[key] === true;

  // Keep the expanded database record synchronized with image navigation.
  private readonly photoDatabaseRecordSelectionEffect = effect(onCleanup => {
    const image = this.selectedImageSignal();
    const visible = this.activeImageSidebarTab() === 'image'
      && this.activeImageSubTab() === 'summary'
      && this.sidebarSectionExpanded('database');
    if (!image || !visible) return;

    let cancelled = false;
    this.photoDatabaseRecord.set(null);
    this.photoDatabaseRecordStatus.set('Loading database record…');
    void this.cacheManager.getPhotoDatabaseRecord(image.path).then(record => {
      if (cancelled || this.selectedImageSignal()?.path !== image.path) return;
      this.photoDatabaseRecord.set(record);
      this.selectedFileRecord.set(record);
      const width = Number(record?.['width']);
      const height = Number(record?.['height']);
      this.gallerySelectedDimensions.set({
        width: Number.isFinite(width) && width > 0 ? Math.trunc(width) : 0,
        height: Number.isFinite(height) && height > 0 ? Math.trunc(height) : 0
      });
      this.photoDatabaseRecordStatus.set(record ? '' : 'No database record exists for this image.');
    }).catch(error => {
      if (cancelled || this.selectedImageSignal()?.path !== image.path) return;
      this.photoDatabaseRecord.set(null);
      this.photoDatabaseRecordStatus.set(`Could not load database record: ${error instanceof Error ? error.message : String(error)}`);
    });
    onCleanup(() => { cancelled = true; });
  });
  protected readonly onSidebarDetailsToggle = (key: string, event: Event): void => {
    const details = event.currentTarget as HTMLDetailsElement | null;
    if (!details) return;

    const sections = { ...this.sidebarSections(), [key]: details.open };
    this.sidebarSections.set(sections);
    this.configuration.updateSystemConfig({ imageSidebarSections: sections });
    if (key === 'database' && details.open) void this.loadPhotoDatabaseRecord();
  };

  protected readonly toggleSidebarSection = (key: string): void => {
    const sections = { ...this.sidebarSections(), [key]: !this.sidebarSectionExpanded(key) };
    this.sidebarSections.set(sections);
    this.configuration.updateSystemConfig({ imageSidebarSections: sections });
    if (key === 'database' && sections['database']) void this.loadPhotoDatabaseRecord();
    if (key === 'info') {
      this.exifVisible.set(sections['info']);
      this.configuration.updateSystemConfig({ exifVisible: sections['info'] });
      this.exifState.set(sections['info'] ? this.imageTags() ?? false : false);
      if (sections['info']) {
        this.selectedImage$
          .pipe(
            take(1),
            filter(image => image !== null),
            switchMap(image => from(this.exif.read(image.path)).pipe(
              map(response => response.success ? response.data : null),
              catchError(() => of(null))
            )),
            takeUntilDestroyed(this.destroyRef)
          )
          .subscribe(tags => {
            this.imageTags.set(tags);
            this.imageBitDepth.set(tags === null ? null : this.getBitDepth(tags));
            this.exifState.set(tags ?? false);
          });
      }
    }
    if (key === 'histogram') {
      if (this.sidebarSections()[key] && !this.histogramVisible()) this.toggleHistogram();
      else if (!this.sidebarSections()[key] && this.histogramVisible()) this.closeHistogram();
    }
  };
  protected readonly collapseAllSidebarSections = (): void => {
    const sections = Object.fromEntries(
      Object.keys(this.sidebarSections()).map(key => [key, false])
    ) as Record<string, boolean>;
    this.sidebarSections.set(sections);
    this.configuration.updateSystemConfig({ imageSidebarSections: sections, exifVisible: false, histogramVisible: false });
    this.exifVisible.set(false);
    this.exifState.set(false);
    if (this.loupeEnabled()) void this.toggleLoupe(false);
    if (this.histogramVisible()) this.closeHistogram();
  };
  protected readonly toggleControlsSidebar = (): void => {
    const next = !this.controlsSidebarVisible();
    this.controlsSidebarVisible.set(next);
    try { this.document.defaultView?.localStorage.setItem('imageSidebarVisible', String(next)); } catch { /* Keep session state. */ }
  };
  protected readonly setDebugImageSwitching = (enabled: boolean): void => { try { this.document.defaultView?.localStorage.setItem('debugImageSwitching', String(enabled)); } catch { /* storage may be unavailable */ } this.debugImageSwitching.set(enabled); };
  // Render HDR corrections over the full displayed image using the same HdrSource as the loupe.
  protected readonly hdrImageAdjustmentActive = computed(() =>
    this.mainImageBrightness() !== 1 || this.imageContrast() !== 1 || this.imageGamma() !== 1 ||
    this.redChannelLevel() !== 1 || this.greenChannelLevel() !== 1 || this.blueChannelLevel() !== 1 ||
    this.invertRedChannel() || this.invertGreenChannel() || this.invertBlueChannel() || this.invertAllRgbChannels() ||
    this.colorIntensity() !== 1 || this.blackPoint() !== 0 || this.whitePoint() !== 1 ||
    this.highlightHdrPixels() || this.highlightSdrOverexposure() || this.highlightSdrUnderexposure()
  );
  protected readonly setMainBrightness = (v: string | number): void => {
    this.mainImageBrightness.set(Math.max(0, Math.min(2, Number(v))));
    this.refreshHdrImageAdjustments();
  };
  protected readonly resetMainBrightness = (): void => this.setMainBrightness(1);
  protected readonly setImageContrast = (v: string | number): void => {
    this.imageContrast.set(Math.max(0, Math.min(2, Number(v))));
    this.refreshHdrImageAdjustments();
  };
  protected readonly setImageGamma = (v: string | number): void => {
    this.imageGamma.set(Math.max(0.1, Math.min(3, Number(v))));
    this.refreshHdrImageAdjustments();
  };
  protected readonly resetImageAdjustments = (): void => {
    this.mainImageBrightness.set(1); this.imageContrast.set(1); this.refreshHdrImageAdjustments();
  };
  protected readonly setRedChannelLevel = (v: string | number): void => {
    this.redChannelLevel.set(Math.max(0, Math.min(2, Number(v))));
    this.refreshHdrImageAdjustments();
  };
  protected readonly setGreenChannelLevel = (v: string | number): void => {
    this.greenChannelLevel.set(Math.max(0, Math.min(2, Number(v))));
    this.refreshHdrImageAdjustments();
  };
  protected readonly setBlueChannelLevel = (v: string | number): void => {
    this.blueChannelLevel.set(Math.max(0, Math.min(2, Number(v))));
    this.refreshHdrImageAdjustments();
  };
  protected readonly setInvertRedChannel = (enabled: boolean): void => { this.invertRedChannel.set(enabled); this.refreshHdrImageAdjustments(); };
  protected readonly setInvertGreenChannel = (enabled: boolean): void => { this.invertGreenChannel.set(enabled); this.refreshHdrImageAdjustments(); };
  protected readonly setInvertBlueChannel = (enabled: boolean): void => { this.invertBlueChannel.set(enabled); this.refreshHdrImageAdjustments(); };
  protected readonly setInvertAllRgbChannels = (enabled: boolean): void => { this.invertAllRgbChannels.set(enabled); this.refreshHdrImageAdjustments(); };
  protected readonly resetRgbChannels = (): void => {
    this.redChannelLevel.set(1); this.greenChannelLevel.set(1); this.blueChannelLevel.set(1);
    this.invertRedChannel.set(false); this.invertGreenChannel.set(false); this.invertBlueChannel.set(false); this.invertAllRgbChannels.set(false);
    this.refreshHdrImageAdjustments();
  };
  protected readonly setColorIntensity = (v: string | number): void => {
    this.colorIntensity.set(Math.max(0, Math.min(3, Number(v))));
    this.refreshHdrImageAdjustments();
  };
  protected readonly setBlackPoint = (v: string | number): void => {
    this.blackPoint.set(Math.max(0, Math.min(this.whitePoint() - 0.01, Number(v))));
    this.refreshHdrImageAdjustments();
  };
  protected readonly setWhitePoint = (v: string | number): void => {
    this.whitePoint.set(Math.max(this.blackPoint() + 0.01, Math.min(2, Number(v))));
    this.refreshHdrImageAdjustments();
  };
  protected readonly highlightHdrPixels = signal(false);
  protected readonly hdrHighlightThreshold = signal(1);
  protected readonly setHdrPixelHighlight = (enabled: boolean): void => {
    this.highlightHdrPixels.set(enabled);
    this.refreshHdrImageAdjustments();
  };
  protected readonly setHdrHighlightThreshold = (value: string | number): void => {
    this.hdrHighlightThreshold.set(Math.max(1, Math.min(125, Number(value))));
    this.refreshHdrImageAdjustments();
  };
  protected readonly hdrHighlightThresholdNits = (): number => Math.round(this.hdrHighlightThreshold() * 80);
  protected readonly highlightSdrOverexposure = signal(false);
  protected readonly sdrOverexposureThreshold = signal(255);
  protected readonly setSdrOverexposureHighlight = (enabled: boolean): void => {
    this.highlightSdrOverexposure.set(enabled);
    this.refreshHdrImageAdjustments();
  };
  protected readonly setSdrOverexposureThreshold = (value: string | number): void => {
    this.sdrOverexposureThreshold.set(Math.max(0, Math.min(255, Math.round(Number(value)))));
    this.refreshHdrImageAdjustments();
  };
  protected readonly highlightSdrUnderexposure = signal(false);
  protected readonly sdrUnderexposureThreshold = signal(16);
  protected readonly setSdrUnderexposureHighlight = (enabled: boolean): void => {
    this.highlightSdrUnderexposure.set(enabled);
    this.refreshHdrImageAdjustments();
  };
  protected readonly setSdrUnderexposureThreshold = (value: string | number): void => {
    this.sdrUnderexposureThreshold.set(Math.max(0, Math.min(64, Math.round(Number(value)))));
    this.refreshHdrImageAdjustments();
  };
  protected readonly resetCorrections = (): void => {
    this.mainImageBrightness.set(1);
    this.imageContrast.set(1);
    this.imageGamma.set(1);
    this.redChannelLevel.set(1);
    this.greenChannelLevel.set(1);
    this.blueChannelLevel.set(1);
    this.invertRedChannel.set(false);
    this.invertGreenChannel.set(false);
    this.invertBlueChannel.set(false);
    this.invertAllRgbChannels.set(false);
    this.colorIntensity.set(1);
    this.blackPoint.set(0);
    this.whitePoint.set(1);
    this.refreshHdrImageAdjustments();
  };
  protected readonly setLoupeBrightness = (v: string | number): void => {
    this.loupeBrightness.set(Math.max(0, Math.min(4, Number(v))));
    const sample = this.loupeSample();
    if (sample) {
      void this.renderHdrLoupe(sample);
      void this.renderHdrColorSwatch(sample);
    }
  };
  protected readonly setLoupeShape = (shape: 'circular' | 'rectangular' | 'ruler' | 'vertical-ruler'): void => {
    this.loupeShape.set(shape); this.storeLoupeShape(shape); this.hdrLoupeActive.set(false);
    if (!this.loupeEnabled()) void this.toggleLoupe(true);
  };

  /** Explicit renderer selection so CSS and WebGPU can be compared at identical settings. */
  protected readonly loupeRendererMode = signal<'css' | 'webgpu'>('webgpu');

  protected readonly loupeBrightnessIndicatorOpacity = computed(() =>
    Math.min(1, Math.abs(this.loupeBrightness() - 1) / 1.5)
  );

  protected readonly loupeLedAngles = Array.from({ length: 16 }, (_, index) => index * 22.5);

  /** LED centers distributed along the four sides of the rectangular loupe. */
  protected readonly loupeLedRectPositions = Array.from({ length: 20 }, (_, index) => {
    const perEdge = 5;
    const edge = Math.floor(index / perEdge);
    const offset = 18 + (index % perEdge) * 61;
    if (edge === 0) return { x: offset, y: 9 };
    if (edge === 1) return { x: 271, y: offset };
    if (edge === 2) return { x: 262 - (index % perEdge) * 61, y: 271 };
    return { x: 9, y: 262 - (index % perEdge) * 61 };
  });

  protected readonly loupeSourcePoint = signal({ x: 0, y: 0 });

  protected readonly loupeCaptureGeometry = signal<{ width: number; height: number; x: number; y: number; contentX: number; contentY: number; windowWidth: number; windowHeight: number; scaleFactor: number } | null>(null);

  protected readonly loupePosition = signal({ x: 24, y: 80 });

  private readonly lastMousePosition = signal<{ clientX: number; clientY: number; screenX: number; screenY: number } | null>(null);

  private loupeCaptureRequest = 0;

  private loupeResizeObserver: ResizeObserver | null = null;

  private loupeResizeTimer: ReturnType<typeof setTimeout> | null = null;

  private loupeSampleRequest = 0;

  // Allow only one HDR region IPC request at a time. While it is in flight,
  // retain only the newest cursor position instead of queuing stale regions.
  private loupeRegionRequestInFlight = false;
  private loupeRegionGeneration = 0;
  private pendingLoupePosition: { screenX: number; screenY: number; clientX?: number; clientY?: number } | null = null;

  private hdrSourceDimensions: { width: number; height: number } | null = null;

  private hdrLoupeSourceScale = 1;


  /** Cells already logged for the current capture, to compare mapping across the whole window. */

  private get desktop(): Desktop | undefined {
    return (this.document.defaultView as (Window & { desktop?: Desktop }) | null)?.desktop;
  }

  protected readonly comparisonMode = signal<'hdr' | 'sdr' | 'side-by-side' | 'stacked' | 'dual-side-by-side' | 'dual-stacked'>('hdr');

  protected readonly comparisonSplit = signal(50);

  protected readonly imageBitDepth = signal<string | null>(null);

  protected readonly imageTags = signal<ExifTags | null>(null);
  private readonly imageMetadataPath = signal<string | null>(null);

  /** Classify only when the EXIF metadata belongs to the currently selected file. */
  private readonly isCurrentImageHdr = (): boolean => {
    const sourcePath = this.debugSelectedImagePath;
    return this.imageMetadataPath() === sourcePath
      && (sourcePath.toLowerCase().endsWith('.ohsp')
        || imageDynamicRange(sourcePath, this.imageTags(), this.imageBitDepth()) === 'HDR');
  };

  protected readonly exifXmpTags = signal<ExifTags | null>(null);
  protected readonly exifXmpPath = signal('');
  protected readonly exifXmpStatus = signal('');
  protected readonly exifXmpCheckRunning = signal(false);
  private exifXmpCheckRequest = 0;
  protected readonly exifXmpFields = computed(() => {
    const tags = this.exifXmpTags();
    if (!tags) return [];
    const relevantField = /(date|time|camera|model|make|lens|gps|latitude|longitude|altitude|direction|position|coordinates|speed|track|iso|shutter|aperture|fnumber|fstop|focal|exposure|flash|whitebalance|metering|orientation|compression|bitspersample|bitdepth|colorspace|colorprofile|profiledescription|imagewidth|imageheight|filesize|filetype|mimetype|encodingprocess|chromasubsampling|ycbcr)/i;
    return Object.entries(tags)
      .filter(([key, value]) => relevantField.test(key) && value !== undefined && value !== null && value !== '')
      .map(([key, value]) => ({ key, value: this.formatExifXmpValue(key, value) }))
      .sort((a, b) => a.key.localeCompare(b.key, undefined, { sensitivity: 'base' }));
  });
  private readonly parseExifXmpDate = (value: unknown, assumeUtc = false): Date | null => {
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
    if (value && typeof value === 'object' && 'year' in value && 'month' in value && 'day' in value) {
      const item = value as { year: number; month: number; day: number; hour?: number; minute?: number; second?: number; tzoffsetMinutes?: number };
      const hasOffset = Number.isFinite(item.tzoffsetMinutes);
      if (hasOffset) {
        const wallClock = Date.UTC(item['year'], item['month'] - 1, item['day'], item.hour ?? 0, item.minute ?? 0, item.second ?? 0);
        return new Date(wallClock - Number(item.tzoffsetMinutes) * 60000);
      }
      return assumeUtc
        ? new Date(Date.UTC(item['year'], item['month'] - 1, item['day'], item.hour ?? 0, item.minute ?? 0, item.second ?? 0))
        : new Date(item['year'], item['month'] - 1, item['day'], item.hour ?? 0, item.minute ?? 0, item.second ?? 0);
    }
    const text = value && typeof value === 'object' ? String(value) : String(value ?? '');
    if (!text || text === '[object Object]') return null;
    const exifDate = text.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/i);
    if (exifDate) {
      const iso = exifDate[1] + '-' + exifDate[2] + '-' + exifDate[3] + 'T' + exifDate[4] + ':' + exifDate[5] + ':' + exifDate[6]
        + (exifDate[7] ? '.' + exifDate[7] : '')
        + (exifDate[8] ? (exifDate[8].length === 5 && exifDate[8] !== 'Z' ? exifDate[8].slice(0, 3) + ':' + exifDate[8].slice(3) : exifDate[8]) : '');
      if (exifDate[8]) {
        const parsed = new Date(iso);
        return Number.isFinite(parsed.getTime()) ? parsed : null;
      }
      if (assumeUtc) {
        return new Date(Date.UTC(Number(exifDate[1]), Number(exifDate[2]) - 1, Number(exifDate[3]), Number(exifDate[4]), Number(exifDate[5]), Number(exifDate[6])));
      }
      return new Date(Number(exifDate[1]), Number(exifDate[2]) - 1, Number(exifDate[3]), Number(exifDate[4]), Number(exifDate[5]), Number(exifDate[6]));
    }
    const parsed = new Date(text);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
  };
  private readonly formatExifXmpDate = (value: unknown): string => {
    const rawValue = typeof value === 'string'
      ? value
      : value && typeof value === 'object' && typeof (value as Record<string, unknown>)['rawValue'] === 'string'
        ? String((value as Record<string, unknown>)['rawValue'])
        : '';
    const date = this.parseExifXmpDate(rawValue || value);
    if (!date) return rawValue
      ? rawValue.replace(/^(\d{4}):(\d{2}):(\d{2})(?=[ T])/, '$1/$2/$3')
      : '—';
    // Normalize EXIF's colon-separated calendar date while preserving
    // fractional seconds and timezone, then append the OS regional format.
    const readableRaw = rawValue.replace(/^(\d{4}):(\d{2}):(\d{2})(?=[ T])/, '$1/$2/$3');
    return readableRaw ? readableRaw + ' (' + formatOsDateTime(date) + ')' : formatOsDateTime(date);
  };
  private readonly formatExifXmpValue = (key: string, value: unknown): string => {
    if (value === null || value === undefined) return '—';
    // SubSecTime* tags contain only the fractional-second digits, not a date.
    // Prefix the digits with a decimal point instead of passing values such as
    // "220" to Date.parse (which interprets them as a year).
    if (/^SubSecTime(?:Original|Digitized)?$/i.test(key)) {
      const fraction = String(value).trim().replace(/^\.+/, '');
      return fraction ? '.' + fraction : '—';
    }
    if (Array.isArray(value)) return value.map(item => this.formatExifXmpValue(key, item)).join(', ');
    if (typeof value === 'object') {
      const item = value as Record<string, unknown>;
      if (/date|time/i.test(key) && typeof item['rawValue'] === 'string') {
        const readable = this.formatExifXmpDate(item['rawValue']);
        if (readable !== '—') return readable;
      }
      if (Number.isFinite(Number(item['year'])) && Number.isFinite(Number(item['month'])) && Number.isFinite(Number(item['day']))) {
        const raw = typeof item['rawValue'] === 'string' ? item['rawValue'] : '';
        const readable = this.formatExifXmpDate(raw || value);
        return readable !== '—' ? readable : (raw || JSON.stringify(value));
      }
      const displayValue = String(value);
      if (displayValue !== '[object Object]') return displayValue;
      try { return JSON.stringify(value); } catch { return displayValue; }
    }
    if (/date|time/i.test(key)) {
      const readable = this.formatExifXmpDate(value);
      if (readable !== '—') return readable;
    }
    return String(value);
  };
  protected readonly exifXmpRows = computed(() => {
    const tags = this.exifXmpTags();
    const path = this.exifXmpPath();
    if (!tags || !path) return [];
    const rows: Array<{ source: string; name: string; value: string }> = [];
    const tagValues = tags as unknown as Record<string, unknown>;
    const findTag = (...names: string[]): unknown => {
      for (const name of names) {
        const key = Object.keys(tags).find(candidate => candidate.toLowerCase() === name.toLowerCase());
        if (key && tagValues[key] !== undefined && tagValues[key] !== null) return tagValues[key];
      }
      return undefined;
    };
    const fileName = path.split(/[\\/]/).pop() || path;
    rows.push({ source: 'Filesystem', name: 'File name', value: fileName });
    rows.push({ source: 'Filesystem', name: 'File path', value: path });
    for (const [name, keys] of [
      ['FileAccessDate', ['FileAccessDate', 'File:FileAccessDate']],
      ['FileCreateDate', ['FileCreateDate', 'File:FileCreateDate']],
      ['FileModifyDate', ['FileModifyDate', 'File:FileModifyDate']]
    ] as Array<[string, string[]]>) {
      const value = findTag(...keys);
      rows.push({ source: 'Filesystem', name, value: value === undefined ? '—' : this.formatExifXmpValue(name, value) });
    }
    const relevantField = /(date|time|camera|model|make|lens|gps|latitude|longitude|altitude|direction|position|coordinates|speed|track)/i;
    const metadataRows = Object.entries(tags)
      .filter(([key, value]) => relevantField.test(key)
        && !/^(?:File:)?File(?:Access|Create|Modify)Date$/i.test(key)
        && value !== undefined && value !== null && value !== '')
      .sort(([a], [b]) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    for (const [key, value] of metadataRows) {
      rows.push({
        source: /^XMP:/i.test(key) ? 'XMP' : 'EXIF',
        name: key.replace(/^XMP:/i, ''),
        value: this.formatExifXmpValue(key, value)
      });
    }

    // Match the timestamp priority used by GPS Auto Fix, including camera
    // timestamps embedded in filenames (important for Android/ADB copies).
    const filenameDateMatch = fileName.match(/(?:^|[^0-9])(\d{4})(\d{2})(\d{2})[_-]?(\d{2})(\d{2})(\d{2})(?=[^0-9]|$)/);
    let filenameTimestamp: Date | null = null;
    if (filenameDateMatch) {
      const [, year, month, day, hour, minute, second] = filenameDateMatch;
      const parsed = new Date(
        Number(year), Number(month) - 1, Number(day),
        Number(hour), Number(minute), Number(second)
      );
      if (parsed.getFullYear() === Number(year)
        && parsed.getMonth() === Number(month) - 1
        && parsed.getDate() === Number(day)
        && parsed.getHours() === Number(hour)
        && parsed.getMinutes() === Number(minute)
        && parsed.getSeconds() === Number(second)) {
        filenameTimestamp = parsed;
      }
    }
    const timestampCandidates: Array<{ name: string; value: unknown; assumeUtc: boolean }> = [
      { name: 'EXIF:GPSDateTime', value: findTag('GPSDateTime'), assumeUtc: true },
      { name: 'XMP:GPSDateTime', value: findTag('XMP:GPSDateTime'), assumeUtc: true },
      { name: 'EXIF:DateTimeOriginal', value: findTag('DateTimeOriginal'), assumeUtc: false },
      { name: 'XMP:DateCreated', value: findTag('XMP:DateCreated'), assumeUtc: false },
      { name: 'EXIF:CreateDate', value: findTag('CreateDate'), assumeUtc: false },
      { name: 'Filename:YYYYMMDD_HHmmss', value: filenameTimestamp, assumeUtc: false },
      { name: 'Filesystem:LastModified', value: findTag('FileModifyDate'), assumeUtc: false }
    ];
    const selectedTimestamp = timestampCandidates
      .map(candidate => ({ ...candidate, date: this.parseExifXmpDate(candidate.value, candidate.assumeUtc) }))
      .find(candidate => candidate.date !== null);
    rows.push({
      source: 'App',
      name: 'GPS Date',
      value: selectedTimestamp?.date ? formatOsDateTime(selectedTimestamp.date) : '—'
    });

    const exifLatitudeValue = findTag('GPSLatitude');
    const exifLongitudeValue = findTag('GPSLongitude');
    const xmpLatitudeValue = findTag('XMP:GPSLatitude');
    const xmpLongitudeValue = findTag('XMP:GPSLongitude');
    const exifLatitude = exifLatitudeValue === undefined ? NaN : Number(exifLatitudeValue);
    const exifLongitude = exifLongitudeValue === undefined ? NaN : Number(exifLongitudeValue);
    const xmpLatitude = xmpLatitudeValue === undefined ? NaN : Number(xmpLatitudeValue);
    const xmpLongitude = xmpLongitudeValue === undefined ? NaN : Number(xmpLongitudeValue);
    const hasExifPosition = Number.isFinite(exifLatitude) && Number.isFinite(exifLongitude);
    const hasXmpPosition = Number.isFinite(xmpLatitude) && Number.isFinite(xmpLongitude);
    const useXmp = !hasExifPosition && hasXmpPosition;
    const latitude = Number.isFinite(exifLatitude) ? exifLatitude : xmpLatitude;
    const longitude = Number.isFinite(exifLongitude) ? exifLongitude : xmpLongitude;
    const latitudeRef = String(findTag('GPSLatitudeRef', 'XMP:GPSLatitudeRef') ?? '').toUpperCase();
    const longitudeRef = String(findTag('GPSLongitudeRef', 'XMP:GPSLongitudeRef') ?? '').toUpperCase();
    const signedLatitude = Number.isFinite(latitude) ? latitudeRef === 'S' ? -Math.abs(latitude) : latitudeRef === 'N' ? Math.abs(latitude) : latitude : NaN;
    const signedLongitude = Number.isFinite(longitude) ? longitudeRef === 'W' ? -Math.abs(longitude) : longitudeRef === 'E' ? Math.abs(longitude) : longitude : NaN;
    rows.push({
      source: 'App',
      name: 'GPS Position',
      value: formatGpsCoordinates(signedLatitude, signedLongitude) !== '—'
        ? formatGpsCoordinates(signedLatitude, signedLongitude) + (useXmp ? ' (XMP)' : ' (EXIF)')
        : '—'
    });
    rows.push({
      source: 'App',
      name: 'GPS Date Source',
      value: selectedTimestamp?.name ?? '—'
    });
    return rows;
  });
  protected readonly checkExifXmp = async (path: string): Promise<void> => {
    if (!path || this.exifXmpCheckRunning()) return;
    const request = ++this.exifXmpCheckRequest;
    this.exifXmpPath.set(path);
    this.exifXmpTags.set(null);
    this.exifXmpStatus.set('Reading metadata from file…');
    this.exifXmpCheckRunning.set(true);
    try {
      const response = await this.exif.readFresh(path);
      if (request !== this.exifXmpCheckRequest) return;
      if (!response.success) {
        this.exifXmpStatus.set(response.errorMessage || 'Could not read metadata from this file.');
        return;
      }
      this.exifXmpTags.set(response.data);
      this.exifXmpStatus.set('');
      if (this.exifXmpFields().length === 0) {
        this.exifXmpStatus.set('No date, camera model or GPS fields were found in this file.');
      }
    } catch (error) {
      if (request === this.exifXmpCheckRequest) this.exifXmpStatus.set(error instanceof Error ? error.message : String(error));
    } finally {
      if (request === this.exifXmpCheckRequest) this.exifXmpCheckRunning.set(false);
    }
  };

  protected readonly copyLocationStatus = signal('');

  protected readonly locationMapElement = viewChild<ElementRef<HTMLDivElement>>('locationMapElement');
  private locationMapResizeObserver: ResizeObserver | null = null;
  private isPointerOverLocationMap = false;
  protected readonly onLocationMapPointerEnter = (): void => { this.isPointerOverLocationMap = true; };
  protected readonly onLocationMapPointerLeave = (): void => { this.isPointerOverLocationMap = false; };
  protected readonly locationMapError = signal<string | null>(null);
  protected readonly locationMapStyle = signal(this.readStoredLocationMapStyle());
  // The external-map selector is an action menu and always returns to its dummy option.
  protected readonly locationWebApp = signal('');

  protected readonly openLocationWebApp = (select: HTMLSelectElement): void => {
    const webApp = select.value;
    if (!webApp) return;
    // Reset the native select directly; the signal is already empty before this change event.
    select.selectedIndex = 0;
    this.locationWebApp.set('');
    const coordinates = this.gpsCoordinates();
    const latitude = coordinates?.latitude;
    const longitude = coordinates?.longitude;
    if (latitude === undefined || longitude === undefined) return;

    const lat = latitude.toFixed(6);
    const lon = longitude.toFixed(6);
    const encodedCoordinates = encodeURIComponent(`${lat},${lon}`);
    const urls: Record<string, string> = {
      'google-earth': `https://earth.google.com/web/search/${lat},${lon}`,
      'google-maps': `https://www.google.com/maps/search/?api=1&query=${encodedCoordinates}`,
      openstreetmap: `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`,
      'bing-maps': `https://www.bing.com/maps?cp=${lat}~${lon}&lvl=16`,
      'here-wego': `https://wego.here.com/?map=${lat},${lon},16,normal`,
      'google-street-view': `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${encodedCoordinates}`,
      mapillary: `https://www.mapillary.com/app/?lat=${lat}&lng=${lon}&z=17`
    };
    const url = urls[webApp];
    if (!url) return;

    this.document.defaultView?.open(url, '_blank', 'noopener,noreferrer');
  };
  protected readonly locationMapColor = signal(this.readStoredLocationMapColor());
  protected readonly locationMapOpacity = signal(this.readStoredLocationMapOpacity());
  protected readonly gpxTrackOpacity = signal(100);
  private readonly locationMapColors = ['original', 'light', 'extra-light', 'ultra-light', 'dark', 'grayscale', 'pastel', 'contrast', 'night'] as const;

  protected readonly changeGpxTrackOpacity = (value: string | number): void => {
    const opacity = Math.max(0, Math.min(100, Math.round(Number(value))));
    if (!Number.isFinite(opacity)) return;
    this.gpxTrackOpacity.set(opacity);
    void this.persistGpxViewSettings({ opacity });
    for (const layer of this.locationGpxLayers) layer.setStyle({ opacity: 0.92 * opacity / 100 });
  };

  private readStoredLocationMapOpacity(): number {
    try {
      const storedValue = this.document.defaultView?.localStorage.getItem('locationMapOpacity');
      if (storedValue === null || storedValue === undefined) return 100;
      const stored = Number(storedValue);
      return Number.isFinite(stored) && stored >= 0 && stored <= 100 ? stored : 100;
    } catch {
      return 100;
    }
  }

  protected readonly changeLocationMapOpacity = (value: string | number): void => {
    const opacity = Math.max(0, Math.min(100, Math.round(Number(value))));
    if (!Number.isFinite(opacity)) return;
    this.locationMapOpacity.set(opacity);
    try {
      this.document.defaultView?.localStorage.setItem('locationMapOpacity', String(opacity));
    } catch {
      // The selected map opacity remains active for this session.
    }
    this.applyLocationMapOpacity();
  };

  private readStoredLocationMapColor(): typeof this.locationMapColors[number] {
    try {
      const stored = this.document.defaultView?.localStorage.getItem('locationMapColor');
      if (this.locationMapColors.includes(stored as typeof this.locationMapColors[number])) return stored as typeof this.locationMapColors[number];
    } catch {
      // Use original tile colors when browser storage is unavailable.
    }
    return 'original';
  }

  protected readonly changeLocationMapColor = (color: string): void => {
    if (!this.locationMapColors.includes(color as typeof this.locationMapColors[number])) return;
    this.locationMapColor.set(color as typeof this.locationMapColors[number]);
    try {
      this.document.defaultView?.localStorage.setItem('locationMapColor', color);
    } catch {
      // The selected color preset remains active for the current session.
    }
    this.applyLocationMapColor();
  };
  private locationMapInstance: LeafletMap | null = null;
  private locationMapTileLayer: LeafletTileLayer | null = null;
  private locationMapMarker: LeafletMarker | null = null;
  private locationMapContainer: HTMLDivElement | null = null;
  private locationGpxLayers: LeafletPolyline[] = [];
  private readonly gpxTrackSegments = signal<[number, number][][]>([]);
  protected readonly gpxTrackFileName = signal<string | null>(null);
  protected readonly gpxTrackVisible = signal(true);
  protected readonly gpxTrackStatus = signal<string | null>(null);
  protected readonly gpxTrackColors = [
    { name: 'Red', value: '#ff3b30' },
    { name: 'Orange', value: '#ff9500' },
    { name: 'Yellow', value: '#ffd60a' },
    { name: 'Green', value: '#34c759' },
    { name: 'Blue', value: '#0a84ff' },
    { name: 'Magenta', value: '#bf5af2' }
  ] as const;
  protected readonly gpxTrackColor = signal('#ff3b30');
  protected readonly gpxTrackSelection = computed(() => this.gpxTrackVisible() ? this.gpxTrackColor() : 'off');
  private readonly gpxTrackRestore = this.restoreStoredGpxTrack();
  private readonly readStoredLocationMapZoom = (): number => {
    try {
      const stored = Number(this.document.defaultView?.localStorage.getItem('locationMapZoom'));
      return Number.isFinite(stored) && stored >= 1 && stored <= 20 ? stored : 13;
    } catch {
      return 13;
    }
  };
  private locationMapZoom = this.readStoredLocationMapZoom();
  protected readonly locationMapZoomLevel = signal(this.locationMapZoom);
  private locationMapRequest = 0;

  private readonly storeLocationMapZoom = (zoom: number): void => {
    this.locationMapZoom = Math.max(1, Math.min(20, zoom));
    this.locationMapZoomLevel.set(this.locationMapZoom);
    try {
      this.document.defaultView?.localStorage.setItem('locationMapZoom', String(this.locationMapZoom));
    } catch {
      // The current map zoom remains active for this session.
    }
  };

  protected readonly changeLocationMapZoom = (value: string | number): void => {
    const zoom = Math.max(1, Math.min(20, Math.round(Number(value))));
    if (!Number.isFinite(zoom)) return;
    this.storeLocationMapZoom(zoom);
    this.locationMapInstance?.setZoom(zoom, { animate: false });
  };

  protected readonly adjustLocationMapZoom = (direction: -1 | 1): void => {
    if (!this.locationMapInstance) return;
    this.changeLocationMapZoom(this.locationMapInstance.getZoom() + direction);
  };

  protected readonly importGpxTrack = (): void => {
    const input = this.document.createElement('input');
    input.type = 'file';
    input.accept = '.gpx,application/gpx+xml,application/xml,text/xml';
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) return;
      void file.text().then(async content => {
        this.setGpxTrackData(content, file.name, true);
        const path = this.desktopApi?.getPathForFile(file);
        if (path) {
          const settings = await this.processManager.getAppSettings();
          const gpx = settings['gpx'] && typeof settings['gpx'] === 'object'
            ? settings['gpx'] as Record<string, unknown> : {};
          const tracks = Array.isArray(gpx['tracks'])
            ? gpx['tracks'].filter((track): track is Record<string, unknown> =>
                !!track && typeof track === 'object' && typeof (track as Record<string, unknown>)['path'] === 'string')
            : [];
          const next = tracks.filter(track => track['path'] !== path);
          next.push({ path, name: file.name, sizeBytes: file.size, lastModified: file.lastModified, active: true });
          await this.processManager.setAppSettingsSection('gpx', { tracks: next });
          await this.persistGpxViewSettings({ activePath: path, visible: true });
        }
      }).catch(error => {
        this.gpxTrackStatus.set(error instanceof Error ? error.message : 'Could not read the GPX file.');
      });
    }, { once: true });
    input.click();
  };

  private async persistGpxViewSettings(patch: Record<string, unknown>): Promise<void> {
    const settings = await this.processManager.getAppSettings();
    const gpx = settings['gpx'] && typeof settings['gpx'] === 'object'
      ? settings['gpx'] as Record<string, unknown> : {};
    const imageView = gpx['imageView'] && typeof gpx['imageView'] === 'object'
      ? gpx['imageView'] as Record<string, unknown> : {};
    await this.processManager.setAppSettingsSection('gpx', { imageView: { ...imageView, ...patch } });
  }

  private async restoreStoredGpxTrack(): Promise<void> {
    if (!this.desktopApi) return;
    const settings = await this.processManager.getAppSettings();
    const gpx = settings['gpx'] && typeof settings['gpx'] === 'object'
      ? settings['gpx'] as Record<string, unknown> : {};
    const imageView = gpx['imageView'] && typeof gpx['imageView'] === 'object'
      ? gpx['imageView'] as Record<string, unknown> : {};
    const tracks = Array.isArray(gpx['tracks'])
      ? gpx['tracks'].filter((track): track is Record<string, unknown> =>
          !!track && typeof track === 'object' && typeof (track as Record<string, unknown>)['path'] === 'string' && typeof (track as Record<string, unknown>)['name'] === 'string')
      : [];

    const selectedPath = typeof imageView['activePath'] === 'string' ? imageView['activePath'] : '';
    const opacity = Number(imageView['opacity']);
    if (Number.isFinite(opacity) && opacity >= 0 && opacity <= 100) this.gpxTrackOpacity.set(opacity);
    const color = imageView['color'];
    if (this.gpxTrackColors.some(option => option.value === color)) this.gpxTrackColor.set(color as string);
    if (typeof imageView['visible'] === 'boolean') this.gpxTrackVisible.set(imageView['visible']);

    // Restore every enabled track, not only the last selected path. The previous
    // implementation silently ignored all other entries in gpx.tracks.
    const activeTracks = tracks.filter(item => item['active'] !== false);
    const tracksToRestore = activeTracks.length > 0
      ? activeTracks
      : tracks.filter(item => item['path'] === selectedPath).slice(0, 1);
    const restoredSegments: [number, number][][] = [];
    const restoredNames: string[] = [];
    const missingNames: string[] = [];
    let recoveredTrackPaths = false;
    let recoveredActiveTrackPath = false;
    for (const track of tracksToRestore) {
      if (typeof track['path'] !== 'string' || typeof track['name'] !== 'string') continue;
      let trackPath = track['path'];
      let trackName = track['name'];
      let result = await this.desktopApi.FileSystem.readText(trackPath);
      if (!result.success) {
        // Some external tools prepend a capture timestamp when exporting a GPX.
        // Search only the original folder and compare the remaining filename,
        // ignoring extension casing and the actual timestamp value.
        try {
          const folder = await this.desktopApi.FileSystem.dirname(trackPath);
          const expectedName = trackName.split(/[\\/]/).pop() || trackName;
          const expectedStem = expectedName.replace(/\.gpx$/i, '').toLowerCase();
          const entries = await this.desktopApi.FileSystem.readDir(folder);
          const candidates = entries
            .filter(file => !file.isDirectory && /\.gpx$/i.test(file.name))
            .filter(file => file.name.replace(/^\d{4}[-_.]\d{2}[-_.]\d{2}(?:[ T_-]+\d{2}[-_.:]\d{2}[-_.:]\d{2})?[_ -]{1,2}/, '').replace(/\.gpx$/i, '').toLowerCase() === expectedStem)
            .sort((a, b) => (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0));
          for (const candidate of candidates) {
            const candidateResult = await this.desktopApi.FileSystem.readText(candidate.path);
            if (!candidateResult.success) continue;
            trackPath = candidate.path;
            trackName = candidate.name;
            result = candidateResult;
            break;
          }
        } catch (error) {
          console.warn('[GPX] Could not search for a timestamp-prefixed replacement:', track['path'], error);
        }
      }
      if (!result.success) {
        missingNames.push(trackName);
        continue;
      }
      try {
        this.setGpxTrackData(result.data, trackName, false);
        restoredSegments.push(...this.gpxTrackSegments());
        restoredNames.push(trackName);
        if (trackPath !== track['path'] || trackName !== track['name']) {
          const previousPath = track['path'];
          track['path'] = trackPath;
          track['name'] = trackName;
          recoveredTrackPaths = true;
          if (imageView['activePath'] === previousPath) {
            imageView['activePath'] = trackPath;
            recoveredActiveTrackPath = true;
          }
          console.info('[GPX] Recovered saved track using timestamp-prefixed filename:', track['path']);
        }
      } catch (error) {
        console.warn('[GPX] Could not restore track:', trackPath, error);
        missingNames.push(trackName);
      }
    }
    if (recoveredTrackPaths || recoveredActiveTrackPath) {
      await this.processManager.setAppSettingsSection('gpx', {
        tracks,
        ...(recoveredActiveTrackPath ? { imageView } : {})
      });
    }
    this.gpxTrackSegments.set(restoredSegments);
    this.gpxTrackFileName.set(restoredNames.join(', ') || null);
    this.gpxTrackStatus.set(missingNames.length
      ? 'GPX file could not be found or read: ' + missingNames.join(', ')
      : null);
    this.applyGpxTrack();
  }

  private setGpxTrackData(content: string, fileName: string, fitTrack: boolean): void {
    const xml = new DOMParser().parseFromString(content, 'application/xml');
    if (xml.getElementsByTagName('parsererror').length > 0) {
      throw new Error('The selected file is not valid GPX/XML.');
    }

    const elements = Array.from(xml.getElementsByTagName('*'));
    const trackSegments = elements
      .filter(element => element.localName === 'trkseg')
      .map(segment => Array.from(segment.getElementsByTagName('*'))
        .filter(point => point.localName === 'trkpt')
        .map(point => this.parseGpxPoint(point))
        .filter((point): point is [number, number] => point !== null))
      .filter(segment => segment.length > 0);

    if (trackSegments.length === 0) {
      const trackPoints = elements
        .filter(element => element.localName === 'trkpt')
        .map(point => this.parseGpxPoint(point))
        .filter((point): point is [number, number] => point !== null);
      if (trackPoints.length > 0) trackSegments.push(trackPoints);
    }
    if (trackSegments.length === 0) {
      const routePoints = elements
        .filter(element => element.localName === 'rtept')
        .map(point => this.parseGpxPoint(point))
        .filter((point): point is [number, number] => point !== null);
      if (routePoints.length > 0) trackSegments.push(routePoints);
    }
    if (trackSegments.length === 0) {
      throw new Error('No valid track or route points were found in the GPX file.');
    }

    this.gpxTrackSegments.set(trackSegments);
    this.gpxTrackFileName.set(fileName);
    if (fitTrack) this.setGpxTrackVisible(true);
    this.gpxTrackStatus.set(null);
    this.applyGpxTrack(fitTrack);
  }

  private parseGpxPoint(point: Element): [number, number] | null {
    const latitude = Number(point.getAttribute('lat'));
    const longitude = Number(point.getAttribute('lon'));
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
        Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
    return [latitude, longitude];
  }

  protected readonly setGpxTrackColor = (selection: string): void => {
    if (selection === 'off') {
      this.setGpxTrackVisible(false);
      return;
    }
    if (!this.gpxTrackColors.some(option => option.value === selection)) return;
    this.gpxTrackColor.set(selection);
    void this.persistGpxViewSettings({ color: selection });
    this.setGpxTrackVisible(true);
  };

  protected readonly setGpxTrackVisible = (visible: boolean): void => {
    this.gpxTrackVisible.set(visible);
    void this.persistGpxViewSettings({ visible });
    this.applyGpxTrack();
  };

  private readonly applyGpxTrack = (fitTrack = false): void => {
    for (const layer of this.locationGpxLayers) layer.remove();
    this.locationGpxLayers = [];
    const map = this.locationMapInstance;
    const segments = this.gpxTrackSegments();
    if (!map || !this.gpxTrackVisible() || segments.length === 0) return;

    const leaflet = (this.document.defaultView as (Window & { L?: LeafletApi }) | null)?.L;
    if (!leaflet) return;
    for (const segment of segments) {
      if (segment.length < 2) continue;
      this.locationGpxLayers.push(leaflet.polyline(segment, {
        color: this.gpxTrackColor(),
        weight: 4,
        opacity: 0.92 * this.gpxTrackOpacity() / 100,
        lineCap: 'round',
        lineJoin: 'round'
      }).addTo(map));
    }

    if (fitTrack && this.locationGpxLayers.length > 0) {
      const points = segments.flat();
      const latitudes = points.map(point => point[0]);
      const longitudes = points.map(point => point[1]);
      const bounds: [[number, number], [number, number]] = [
        [Math.min(...latitudes), Math.min(...longitudes)],
        [Math.max(...latitudes), Math.max(...longitudes)]
      ];
      const requestMap = map;
      this.document.defaultView?.requestAnimationFrame(() => {
        this.document.defaultView?.requestAnimationFrame(() => {
          if (this.locationMapInstance !== requestMap || !this.gpxTrackVisible()) return;
          requestMap.invalidateSize({ animate: false, pan: false });
          requestMap.fitBounds(bounds, { padding: [24, 24], maxZoom: 16, animate: false });
        });
      });
    }
  };

  private readonly applyLocationMapOpacity = (): void => {
    const tilePane = this.locationMapContainer?.querySelector<HTMLElement>('.leaflet-tile-pane');
    if (!tilePane) return;
    tilePane.style.opacity = String(this.locationMapOpacity() / 100);
  };

  private readonly applyLocationMapColor = (): void => {
    const tilePane = this.locationMapContainer?.querySelector<HTMLElement>('.leaflet-tile-pane');
    if (!tilePane) return;
    const filters: Record<(typeof this.locationMapColors)[number], string> = {
      original: 'none',
      light: 'brightness(1.12) saturate(.82)',
      'extra-light': 'brightness(1.3) saturate(.72) contrast(.94)',
      'ultra-light': 'brightness(1.48) saturate(.64) contrast(.9)',
      dark: 'brightness(.68) contrast(1.16) saturate(.82)',
      grayscale: 'grayscale(1)',
      pastel: 'saturate(.62) brightness(1.12) contrast(.88)',
      contrast: 'saturate(1.35) contrast(1.22)',
      night: 'brightness(.48) contrast(1.35) saturate(.72) hue-rotate(12deg)'
    };
    tilePane.style.filter = filters[this.locationMapColor()];
    this.applyLocationMapOpacity();
  };

  private readonly locationMapStyles = {
    standard: {
      url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      maxZoom: 19,
      maxNativeZoom: 19,
      maxDisplayZoom: 20
    },
    satellite: {
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      attribution: 'Tiles &copy; <a href="https://www.esri.com/">Esri</a> — Sources: Esri, Maxar, Earthstar Geographics, and the GIS User Community',
      maxZoom: 19,
      maxNativeZoom: 19,
      maxDisplayZoom: 20
    },
    cycling: {
      url: 'https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png',
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &middot; <a href="https://www.cyclosm.org/">CyclOSM</a>',
      maxZoom: 20,
      maxNativeZoom: 20,
      maxDisplayZoom: 20
    },
    topographic: {
      url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
      attribution: 'Map data: &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, SRTM &middot; Map rendering: &copy; <a href="https://opentopomap.org/">OpenTopoMap</a> (CC-BY-SA)',
      maxZoom: 17,
      maxNativeZoom: 17,
      maxDisplayZoom: 20
    },
    humanitarian: {
      url: 'https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png',
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &middot; <a href="https://www.hotosm.org/">Humanitarian OpenStreetMap Team</a>',
      maxZoom: 19,
      maxNativeZoom: 19,
      maxDisplayZoom: 20
    }
  } as const;

  private readStoredLocationMapStyle(): 'standard' | 'satellite' | 'cycling' | 'topographic' | 'humanitarian' {
    try {
      const stored = this.document.defaultView?.localStorage.getItem('locationMapStyle');
      if (stored === 'standard' || stored === 'satellite' || stored === 'cycling' || stored === 'topographic' || stored === 'humanitarian') return stored;
    } catch {
      // Use the standard map when browser storage is unavailable.
    }
    return 'standard';
  }

  protected readonly changeLocationMapStyle = (style: string): void => {
    if (style !== 'standard' && style !== 'satellite' && style !== 'cycling' && style !== 'topographic' && style !== 'humanitarian') return;
    this.locationMapStyle.set(style);
    try {
      this.document.defaultView?.localStorage.setItem('locationMapStyle', style);
    } catch {
      // The selected style remains active for the current session.
    }
    this.applyLocationMapStyle();
  };

  private readonly applyLocationMapStyle = (): void => {
    if (!this.locationMapInstance) return;
    const leaflet = (this.document.defaultView as (Window & { L?: LeafletApi }) | null)?.L;
    if (!leaflet) return;
    this.locationMapTileLayer?.remove();
    const style = this.locationMapStyles[this.locationMapStyle()];
    this.locationMapTileLayer = leaflet.tileLayer(style.url, {
      attribution: style.attribution,
      maxZoom: style.maxDisplayZoom ?? style.maxZoom,
      ...(style.maxNativeZoom ? { maxNativeZoom: style.maxNativeZoom } : {})
    }).addTo(this.locationMapInstance);
    this.applyLocationMapColor();
  };

  private readonly disposeLocationMap = (): void => {
    this.locationMapResizeObserver?.disconnect();
    this.locationMapResizeObserver = null;
    if (this.locationMapInstance) {
      this.storeLocationMapZoom(this.locationMapInstance.getZoom());
      this.locationMapInstance.remove();
    }
    this.locationMapInstance = null;
    this.locationMapTileLayer = null;
    this.locationMapMarker = null;
    this.locationMapContainer = null;
    this.locationGpxLayers = [];
  };

  private readonly syncLocationMap = async (
    container: HTMLDivElement,
    coordinates: { latitude: number; longitude: number },
    request: number
  ): Promise<void> => {
    try {
      const leaflet = await loadLeaflet(this.document);
      if (request !== this.locationMapRequest || this.activeImageSidebarTab() !== 'location' || !container.isConnected) return;

      const position: [number, number] = [coordinates.latitude, coordinates.longitude];
      if (!this.locationMapInstance || this.locationMapContainer !== container) {
        this.disposeLocationMap();
        this.locationMapContainer = container;
        this.locationMapInstance = leaflet.map(container, { zoomControl: false, keyboard: false, minZoom: 1, maxZoom: 20 })
          .setView(position, this.locationMapZoom, { animate: false });
        // Leaflet caches its container dimensions. Observe sidebar-driven width changes
        // and invalidate the map so tiles and controls are laid out at the new size.
        if (typeof ResizeObserver !== 'undefined') {
          this.locationMapResizeObserver = new ResizeObserver(() => {
            const map = this.locationMapInstance;
            if (!map || this.locationMapContainer !== container || !container.isConnected) return;
            this.document.defaultView?.requestAnimationFrame(() => {
              if (this.locationMapInstance === map && this.locationMapContainer === container) {
                map.invalidateSize({ animate: false, pan: false, debounceMoveend: true });
              }
            });
          });
          this.locationMapResizeObserver.observe(container);
        }
        const mapStyle = this.locationMapStyles[this.locationMapStyle()];
        this.locationMapTileLayer = leaflet.tileLayer(mapStyle.url, {
          attribution: mapStyle.attribution,
          maxZoom: mapStyle.maxDisplayZoom ?? mapStyle.maxZoom,
          ...(mapStyle.maxNativeZoom ? { maxNativeZoom: mapStyle.maxNativeZoom } : {})
        }).addTo(this.locationMapInstance);
        this.applyLocationMapColor();
        this.locationMapMarker = leaflet.marker(position).addTo(this.locationMapInstance);
        this.applyGpxTrack();
        this.locationMapInstance.on('zoomend', () => {
          if (this.locationMapInstance) this.storeLocationMapZoom(this.locationMapInstance.getZoom());
        });
      }

      this.locationMapError.set(null);

      // Image navigation can change the sidebar/map layout after this effect runs.
      // Wait for the layout to settle, update Leaflet's dimensions first, and only
      // then recenter. Calling setView before invalidateSize can briefly offset the map.
      const refreshMapLayout = (): void => {
        if (request !== this.locationMapRequest || this.locationMapContainer !== container || !container.isConnected) return;
        const map = this.locationMapInstance;
        if (!map) return;
        // The Location tab can become visible before the sidebar's flex layout has
        // finished expanding. A first invalidateSize during that transition may
        // leave Leaflet with a zero/stale viewport and only the marker is visible.
        const bounds = container.getBoundingClientRect();
        if (bounds.width <= 0 || bounds.height <= 0) return;
        map.invalidateSize({ animate: false, pan: false });
        this.locationMapMarker?.setLatLng(position);
        map.setView(position, map.getZoom(), { animate: false });
        this.applyGpxTrack(false);
      };
      this.document.defaultView?.requestAnimationFrame(() => {
        this.document.defaultView?.requestAnimationFrame(refreshMapLayout);
      });
      // Recheck after Angular's tab/sidebar transition and after the first tile
      // layout. These delayed refreshes are harmless if the map has already settled.
      this.document.defaultView?.setTimeout(refreshMapLayout, 180);
      this.document.defaultView?.setTimeout(refreshMapLayout, 500);
    } catch (error) {
      if (request === this.locationMapRequest) {
        this.locationMapError.set(error instanceof Error ? error.message : String(error));
      }
    }
  };

  protected readonly centerLocationMarker = (): void => {
    const coordinates = this.gpsCoordinates();
    const map = this.locationMapInstance;
    if (!coordinates || !map) return;
    map.setView([coordinates.latitude, coordinates.longitude], map.getZoom(), { animate: true });
  };

  protected readonly formatGpsCoordinate = (value: number, positiveDirection: string, negativeDirection: string): string =>
    formatSystemGpsCoordinate(value, positiveDirection, negativeDirection);

  protected readonly gpsCoordinates = computed(() => {
    const tags = this.imageTags() as (Record<string, unknown> | null);
    if (!tags) return null;

    const parseCoordinate = (value: unknown, reference: unknown): number | null => {
      if (typeof value !== 'number' && typeof value !== 'string') return null;
      const parts = String(value).match(/-?\d+(?:\.\d+)?/g);
      if (!parts?.length) return null;
      const degrees = Math.abs(Number(parts[0]));
      const minutes = Number(parts[1] ?? 0);
      const seconds = Number(parts[2] ?? 0);
      if (![degrees, minutes, seconds].every(Number.isFinite) || minutes >= 60 || seconds >= 60) return null;
      let result = degrees + minutes / 60 + seconds / 3600;
      const ref = String(reference ?? '').toLowerCase();
      if (String(parts[0]).startsWith('-') || ['s', 'south', 'w', 'west'].includes(ref)) result *= -1;
      return Number.isFinite(result) ? result : null;
    };

    const latitude = parseCoordinate(tags['GPSLatitude'], tags['GPSLatitudeRef']);
    const longitude = parseCoordinate(tags['GPSLongitude'], tags['GPSLongitudeRef']);
    if (latitude === null || longitude === null || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
    const directionParts = String(tags['GPSImgDirection'] ?? '').match(/-?\d+(?:\.\d+)?/g);
    const directionValue = directionParts?.length ? Number(directionParts[0]) : NaN;
    const direction = Number.isFinite(directionValue) ? ((directionValue % 360) + 360) % 360 : null;
    return { latitude, longitude, direction };
  });

  protected readonly copyLocation = async (): Promise<void> => {
    const coordinates = this.gpsCoordinates();
    if (!coordinates) return;
    const value = formatGpsCoordinates(coordinates.latitude, coordinates.longitude);
    try {
      await this.document.defaultView?.navigator.clipboard.writeText(value);
      this.copyLocationStatus.set('Copied');
      this.document.defaultView?.setTimeout(() => this.copyLocationStatus.set(''), 1800);
    } catch (error) {
      console.error('Failed to copy GPS coordinates', error);
      this.copyLocationStatus.set('Copy failed');
      this.document.defaultView?.setTimeout(() => this.copyLocationStatus.set(''), 2500);
    }
  };

  protected readonly imageFolderPath = (path: string): string => {
    const normalized = path.trim();
    const separator = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\\\'));
    return separator > 0 ? normalized.slice(0, separator) : separator === 0 ? normalized.slice(0, 1) : '';
  };

  protected readonly displayImagePath = (path: string): string => {
    if (/^[a-zA-Z]:[\\/]/.test(path) || path.startsWith('\\\\') || path.startsWith('//')) {
      return path.replace(/\//g, '\\').replace(/\\{3,}/g, '\\\\');
    }
    return path.replace(/\\/g, '/');
  };

  protected readonly histogramVisible = signal(false);

  protected readonly histogramLoading = signal(false);

  protected readonly histogramData = signal<ImageHistogram | null>(null);

  protected readonly histogramUsesCapturePreview = signal(false);

  protected readonly histogramHoverStatus = signal<string | null>(null);

  protected readonly histogramError = signal(false);

  protected readonly histogramErrorMessage = signal('Histogram could not be calculated.');

  private histogramRequestId = 0;

  protected readonly histogramPaths = computed(() => {
    const data = this.histogramData();
    if (data === null) {
      return {
        linear: { white: '', red: '', green: '', blue: '', maximumCount: 1 },
        logarithmic: { white: '', red: '', green: '', blue: '', maximumCount: 1 },
        linearBoundary: 256,
        logarithmicBoundary: 256,
        linearYTicks: [],
        logarithmicYTicks: []
      };
    }

    const makePaths = (curves: typeof data.linear) => {
      const maximumCount = Math.max(1, ...curves.white, ...curves.red, ...curves.green, ...curves.blue);
      const makePath = (bins: number[]) => bins.map((count, index) => {
        const x = (index + 0.5) / bins.length * 256;
        // Logarithmic Y scale reveals low-frequency bins without changing counts.
        const y = 148 - Math.log1p(count) / Math.log1p(maximumCount) * 140;
        return `${index === 0 ? 'M' : 'L'} ${x.toFixed(2)} ${y.toFixed(2)}`;
      }).join(' ');
      return {
        white: makePath(curves.white),
        red: makePath(curves.red),
        green: makePath(curves.green),
        blue: makePath(curves.blue),
        maximumCount
      };
    };

    const linearBoundary = Math.max(0, Math.min(256, 100 / data.maximumNits * 256));
    const logarithmicBoundary = Math.max(0, Math.min(256,
      Math.log(100 / data.minimumLogNits) /
      Math.log(data.maximumNits / data.minimumLogNits) * 256
    ));

    const linearPaths = makePaths(data.linear);
    const logarithmicPaths = makePaths(data.logarithmic);

    return {
      linear: linearPaths,
      logarithmic: logarithmicPaths,
      linearBoundary,
      logarithmicBoundary,
      linearYTicks: this.makeLogarithmicYTicks(linearPaths.maximumCount),
      logarithmicYTicks: this.makeLogarithmicYTicks(logarithmicPaths.maximumCount)
    };
  });

  private makeLogarithmicYTicks(maximumCount: number): Array<{ value: number; y: number }> {
    const maximumExponent = Math.floor(Math.log10(Math.max(1, maximumCount)));
    const ticks: Array<{ value: number; y: number }> = [];
    for (let exponent = 0; exponent <= maximumExponent; exponent++) {
      const value = Math.pow(10, exponent);
      if (value <= maximumCount) {
        ticks.push({
          value,
          y: 148 - Math.log1p(value) / Math.log1p(Math.max(1, maximumCount)) * 140
        });
      }
    }
    return ticks;
  }

  protected readonly onHistogramMouseMove = (event: MouseEvent) => {
    const data = this.histogramData();
    const svg = event.currentTarget as SVGSVGElement | null;
    const bounds = svg?.getBoundingClientRect();

    if (data === null || bounds === undefined || bounds.width === 0) {
      return;
    }

    const isLogarithmic = svg?.dataset['scale'] === 'logarithmic';
    const position = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
    const bin = Math.min(127, Math.floor(position * 128));
    const nits = isLogarithmic
      ? data.minimumLogNits * Math.pow(data.maximumNits / data.minimumLogNits, (bin + 0.5) / 128)
      : data.maximumNits * (bin + 0.5) / 128;
    const curves = isLogarithmic ? data.logarithmic : data.linear;
    const formatCount = formatNumber;
    const formatNits = (value: number) => formatNumber(value, { maximumFractionDigits: 1 });
    const scaleName = isLogarithmic ? 'Log' : 'Linear';

    this.histogramHoverStatus.set(
      `${scaleName} ≈ ${formatNits(nits)} cd/m² · White ${formatCount(curves.white[bin] ?? 0)} · R ${formatCount(curves.red[bin] ?? 0)} · G ${formatCount(curves.green[bin] ?? 0)} · B ${formatCount(curves.blue[bin] ?? 0)}`
    );
  };

  protected readonly onHistogramMouseLeave = () => this.histogramHoverStatus.set(null);

  /** Logarithmic HDR channel-bar scale: scRGB 1.0 = 80 cd/m², capped at 10000 cd/m². */
  protected readonly hdrRgbBarWidth = (scRgbValue: number): number => {
    const nits = Math.max(0, scRgbValue * 80);
    return Math.min(100, Math.log1p(nits) / Math.log1p(10000) * 100);
  };

  protected readonly imageDynamicRange = imageDynamicRange;

  protected readonly exifVisible = signal(false);

  protected readonly exifState = signal<false | ExifTags>(false);


  protected readonly zoomSlider = new FormControl(100, { nonNullable: true });
  protected readonly browseThumbnailSizeSlider = new FormControl(0, { nonNullable: true });
  protected readonly browseThumbnailSliderMax = allThumbnailSizes.length - 1;
  protected readonly browseThumbnailZoomFactor = computed(() => {
    const width = thumbnailDimensions[this.galleryThumbSize()].width;
    let viewMode = 'thumbnails';
    try {
      viewMode = this.document.defaultView?.localStorage.getItem('galleryViewMode') ?? 'thumbnails';
    } catch { /* Use the default thumbnail view when storage is unavailable. */ }
    const factor = viewMode === 'details' || viewMode === 'details-no-thumbnails'
      ? (24 + ((width - 96) / (512 - 96)) * 296) / (24 + ((192 - 96) / (512 - 96)) * 296)
      : width / thumbnailDimensions.small.width;
    return `${factor.toFixed(1)}×`;
  });

  private readonly readStoredLoupeZoom = (): number => {
    try {
      const stored = Number(this.document.defaultView?.localStorage.getItem('loupeZoom'));
      return Number.isFinite(stored) && stored >= 0.1 && stored <= 64 ? stored : 16;
    } catch {
      return 16;
    }
  };

  protected readonly loupeSlider = new FormControl(this.readStoredLoupeZoom(), { nonNullable: true });

  protected readonly isFullScreen = toSignal(
    fromEvent(this.document, 'fullscreenchange')
      .pipe(
        takeUntilDestroyed(),
        map(() => this.document.fullscreenElement !== null),
        startWith(this.document.fullscreenElement !== null)
      )
  );

  protected readonly zoomConfig = this.configuration.constants().imageZoom;

  /* Constructor */
  private readonly openExternalImage = (path: string): void => {
    void this.desktopApi?.FileSystem.dirname(path).then(directory => {
      this.galleryState.navigateTo(directory)
        .pipe(switchMap(() => this.viewNavigator.selectImage(path)))
        .subscribe(found => {
          if (!found) console.warn('[Explorer] Image is not present in the selected folder:', path);
        });
    }).catch(error => console.error('[Explorer] Could not open the selected image:', error));
  };

  constructor() {
    this.selectedImage$
      .pipe(distinctUntilChanged((previous, current) => previous?.path === current?.path), takeUntilDestroyed(this.destroyRef))
      .subscribe(image => {
        this.hexRequestId++;
        this.hexFilePath.set(image?.path ?? null);
        this.hexSearchRequestId++;
        this.hexSearchBusy.set(false);
        this.hexSearchHasMatch = false;
        this.hexSearchStatus.set('');
        this.hexCursorOffset.set(0);
        this.hexRows.set([]);
        this.hexFileSize.set(0);
        this.hexStartRow.set(0);
        this.hexPositionSliderValue.set(0);
        this.hexViewportScrollTop.set(0);
        const hexViewport = this.hexScrollViewport()?.nativeElement;
        if (hexViewport) {
          this.setHexViewportScrollTop(hexViewport, 0);
          this.hexViewportHeight.set(hexViewport.clientHeight);
        }
        this.hexLoading.set(false);
        this.hexStatus.set(image ? 'Loading selected file…' : 'Select a file in the detail list to view its HEX contents.');
        if (image && this.activeImageSidebarTab() === 'image' && this.activeImageSubTab() === 'hex') void this.loadHexRange(0);
      });
    this.zoomSliderColorControl.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(value => this.themeService.setZoomSliderColorFromSlider(value));

    this.browseThumbnailSizeSlider.valueChanges
      .pipe(
        map(value => Math.max(0, Math.min(this.browseThumbnailSliderMax, Math.round(value)))),
        distinctUntilChanged(),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe(index => {
        if (this.browseThumbnailSizeSlider.value !== index) {
          this.browseThumbnailSizeSlider.setValue(index, { emitEvent: false });
        }
        this.galleryState.changeThumbnailSize(allThumbnailSizes[index]);
      });

    effect(() => {
      const index = allThumbnailSizes.indexOf(this.galleryThumbSize());
      if (index >= 0 && this.browseThumbnailSizeSlider.value !== index) {
        this.browseThumbnailSizeSlider.setValue(index, { emitEvent: false });
      }
    });
    void this.loadSettingsFilePath();
    // Restore the last image only after the persisted gallery folder has loaded.
    // Do not write the initial null selection over the saved path before that.
    const storage = this.document.defaultView?.localStorage;
    let savedImagePath: string | null = null;
    try { savedImagePath = storage?.getItem('lastDisplayedImagePath') ?? null; } catch { /* Storage may be unavailable. */ }
    this.galleryState.images()
      .pipe(filter(images => images.length > 0), take(1))
      .subscribe(() => {
        if (savedImagePath) {
          this.viewNavigator.selectImage(savedImagePath).pipe(take(1)).subscribe(found => {
            if (!found) {
              try { storage?.removeItem('lastDisplayedImagePath'); } catch { /* Ignore unavailable storage. */ }
            }
          });
        }
        this.selectedImage$
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe(image => {
            try {
              if (image?.path) storage?.setItem('lastDisplayedImagePath', image.path);
              else storage?.removeItem('lastDisplayedImagePath');
            } catch { /* Keep the current session usable if storage is unavailable. */ }
          });
      });
    const unsubscribeFilesOpened = this.desktopApi?.onFilesOpened(paths => {
      const firstImage = paths.find(path => typeof path === 'string' && path.length > 0);
      if (firstImage) this.openExternalImage(firstImage);
    });
    if (unsubscribeFilesOpened) this.destroyRef.onDestroy(unsubscribeFilesOpened);

    const mapWindowApi = this.desktopApi?.MapWindow;
    if (mapWindowApi) {
      const unsubscribeImageSelected = mapWindowApi.onImageSelected(path => {
        this.viewNavigator.selectImage(path).subscribe(found => {
          if (!found) console.warn('[MapWindow] Selected image is not present in the current gallery:', path);
        });
      });
      this.destroyRef.onDestroy(unsubscribeImageSelected);
      const unsubscribeHelpDocument = mapWindowApi.onHelpDocument(fileName => {
        this.helpDocument.set(fileName);
        this.controlsSidebarVisible.set(true);
        this.setActiveImageSidebarTab('help');
      });
      this.destroyRef.onDestroy(unsubscribeHelpDocument);
      void mapWindowApi.isOpen().then(open => this.detachedMapWindowOpen.set(open));
      const unsubscribe = mapWindowApi.onStateChanged(open => this.detachedMapWindowOpen.set(open));
      this.destroyRef.onDestroy(unsubscribe);
    }
    const overlayMapApi = this.desktopApi?.MapOverlayWindow;
    if (overlayMapApi) {
      void overlayMapApi.isOpen().then(open => this.overlayMapWindowOpen.set(open));
      const unsubscribe = overlayMapApi.onStateChanged(open => this.overlayMapWindowOpen.set(open));
      this.destroyRef.onDestroy(unsubscribe);
    }

    // The first transition to "open" only acknowledges a window that was
    // opened elsewhere (for example by the Gallery L shortcut). Do not send a
    // second open request at that point; subsequent selection changes should
    // still keep the already-open Location window synchronized.
    let detachedMapWindowWasOpen = false;
    effect(() => {
      const isOpen = this.detachedMapWindowOpen();
      const coordinates = this.gpsCoordinates();
      const imagePath = this.debugSelectedImagePath === 'unknown' || this.debugSelectedImagePath === 'none' ? null : this.debugSelectedImagePath;
      if (!isOpen) {
        detachedMapWindowWasOpen = false;
        return;
      }
      if (!detachedMapWindowWasOpen) {
        detachedMapWindowWasOpen = true;
        return;
      }
      void this.desktopApi?.MapWindow.open(coordinates?.latitude ?? null, coordinates?.longitude ?? null, coordinates?.direction ?? undefined, imagePath, this.gallerySelectedLocation() ?? null, (this.galleryState.dataSourceValue() === 'database' && this.galleryState.includeFilesRecursiveValue()), false);
    });

    effect(() => {
      const coordinates = this.gpsCoordinates();
      const imagePath = this.debugSelectedImagePath === 'unknown' || this.debugSelectedImagePath === 'none' ? null : this.debugSelectedImagePath;
      if (this.overlayMapWindowOpen()) {
        void this.desktopApi?.MapOverlayWindow.open(coordinates?.latitude ?? null, coordinates?.longitude ?? null, coordinates?.direction ?? undefined, imagePath);
      }
    });

    effect(onCleanup => {
      const viewport = this.hexScrollViewport()?.nativeElement;
      this.hexFontSize();
      void this.hexRows().length;
      if (!viewport) return;

      const updateGeometry = (): void => {
        const nextRowHeight = this.getHexRowHeight(viewport);
        const nextHeaderHeight = this.getHexHeaderHeight(viewport);
        const oldRowHeight = Math.max(1, this.hexMeasuredRowHeight());
        const oldHeaderHeight = this.hexHeaderHeight();
        if (Math.abs(nextRowHeight - oldRowHeight) > 0.1 || Math.abs(nextHeaderHeight - oldHeaderHeight) > 0.1) {
          const logicalRow = Math.max(0, (viewport.scrollTop - oldHeaderHeight) / oldRowHeight);
          this.setHexViewportScrollTop(viewport, nextHeaderHeight + logicalRow * nextRowHeight);
        }
        this.hexMeasuredRowHeight.set(nextRowHeight);
        this.hexHeaderHeight.set(nextHeaderHeight);
        this.hexViewportScrollTop.set(viewport.scrollTop);
        this.hexViewportHeight.set(viewport.clientHeight);
      };

      updateGeometry();
      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(updateGeometry);
      observer.observe(viewport);
      const table = viewport.querySelector('table');
      if (table) observer.observe(table);
      const firstRow = viewport.querySelector('tbody tr.hex-data-row');
      if (firstRow) observer.observe(firstRow);
      onCleanup(() => observer.disconnect());
    });

    effect(() => {
      const tab = this.activeImageSidebarTab();
      const container = this.locationMapElement()?.nativeElement ?? null;
      const coordinates = this.gpsCoordinates();
      const request = ++this.locationMapRequest;
      if (tab !== 'location' || !container || !coordinates) {
        this.disposeLocationMap();
        return;
      }
      void this.syncLocationMap(container, coordinates, request);
    });

    effect(() => {
      const frame = this.loupeShowsCapturePreview() ? this.capturePreviewStore.frame() : null;
      const canvas = this.loupeCapturePreviewCanvas()?.nativeElement;
      if (frame && canvas) void this.renderLoupeCapturePreviewHdr(canvas, frame); else this.disposeLoupeCapturePreview();
    });

    effect(() => {
      const frame = this.histogramUsesCapturePreview() ? this.capturePreviewStore.frame() : null;
      const canvas = this.histogramCaptureCanvas()?.nativeElement;
      if (frame && canvas) void this.renderCapturePreviewHdr(canvas, frame);
      else this.disposeHistogramCapturePreview();
    });

    effect(() => {
      if (!this.histogramUsesCapturePreview()) return;
      const frame = this.capturePreviewStore.frame();
      if (frame) {
        void this.loadCapturePreviewHistogram(frame);
      } else {
        this.histogramRequestId++;
        this.histogramData.set(null);
        this.histogramLoading.set(false);
        this.histogramErrorMessage.set('No capture preview available. Open the Capture tab and select “Preview source” first.');
        this.histogramError.set(true);
      }
    });

    // If the loupe is enabled while the image is still decoding, the initial
    // toggle cannot capture yet. Retry automatically once decoding has ended;
    // without this, the canvas and HDR pixel readouts stay blank until off/on.
    effect(() => {
      const enabled = this.loupeEnabled();
      const decoding = this.isDecoding();
      const geometry = this.loupeCaptureGeometry();
      const pending = this.hdrSourcePending();
      const dimensions = this.imageDimensions();
      const sourcePath = this.debugSelectedImagePath;
      const metadataPath = this.imageMetadataPath();
      if (!enabled || decoding || dimensions.width <= 0 || dimensions.height <= 0 || metadataPath !== sourcePath) return;

      if (!this.isCurrentImageHdr()) {
        // SDR images use the existing CSS <img> magnifier directly. Do not
        // ask the HDR worker to open a source that cannot contain HDR pixels.
        if (this.loupeRendererMode() !== 'css') {
          this.loupeRendererMode.set('css');
          this.hdrLoupeRenderer.dispose();
        }
        this.hdrLoupeActive.set(false);
        this.hdrSourcePending.set(false);
        // Drain any previous HDR open that was still queued when navigation
        // switched to this SDR image.
        void this.desktop?.HdrSource.release().catch(() => undefined);
        return;
      }

      if (this.loupeRendererMode() !== 'webgpu') this.loupeRendererMode.set('webgpu');
      if (!geometry && !pending) void this.captureLoupeAfterRender();
    });

    // A full-monitor capture must be refreshed when the Chromium content area
    // changes size; otherwise its coordinate mapping describes stale geometry.
    if (typeof ResizeObserver !== 'undefined') {
      this.loupeResizeObserver = new ResizeObserver(() => {
        if (!this.loupeEnabled()) return;
        if (this.loupeResizeTimer !== null) clearTimeout(this.loupeResizeTimer);
        this.loupeResizeTimer = setTimeout(() => {
          this.loupeResizeTimer = null;
          if (this.loupeEnabled() && !this.isDecoding()) {
            void this.captureLoupeAfterRender();
          }
        }, 180);
      });
      this.loupeResizeObserver.observe(this.document.documentElement);
    }

    this.selectedImage$.pipe(take(1)).subscribe(image => {
      this.processManager.setWindowTitle(this.makeWindowTitle(this.activeImageSidebarTab() === 'gallery' ? (this.gallerySelectedFilePath() ?? image?.path ?? this.gallerySelectedLocation() ?? '') : (image?.path ?? ''))).catch(() => undefined);
    });

    this.configuration.config()
      .pipe(take(1), takeUntilDestroyed())
      .subscribe(config => {
        // General settings must never be restored as expanded at startup. Override
        // the saved value in memory and persist the collapsed state as well, so
        // older configuration files cannot keep reopening this section.
        const savedSidebarSections = config.system.imageSidebarSections ?? {};
        const sidebarSections = { ...this.sidebarSections(), ...savedSidebarSections, general: false };
        this.sidebarSections.set(sidebarSections);
        if (savedSidebarSections['general'] === true) {
          this.configuration.updateSystemConfig({ imageSidebarSections: sidebarSections });
        }
        // Histogram work is deliberately lazy: a saved visibility preference must
        // never start RAW decoding during application startup.
        this.histogramVisible.set(false);
        const savedMode = config.system.comparisonMode ?? 'hdr';
        this.comparisonMode.set(savedMode);
        this.comparisonSplit.set(config.system.comparisonSplit ?? 50);
        this.exifVisible.set(config.system.exifVisible === true);
        if (config.system.exifVisible === true && config.system.imageSidebarSections?.['info'] === undefined) {
          this.sidebarSections.set({ ...this.sidebarSections(), info: true });
        }
        if (this.exifVisible()) {
          this.exifState.set(this.imageTags() ?? false);
        }
      });

    this.selectedImage$
      .pipe(
        // A gallery refresh can emit a new SelectedImage object for the same
        // file. Only an actual path change represents user image navigation.
        distinctUntilChanged((previous, current) => previous?.path === current?.path),
        takeUntilDestroyed()
      )
      .subscribe(image => {
        this.debugSelectedImagePath = image?.path ?? 'none';
        this.imageMetadataPath.set(null);
        // Changing the selected Gallery row must never switch tabs automatically.
        // The Image tab is entered only through an explicit tab click.
        if (!image) {
          this.setActiveImageSidebarTab('gallery');
        }
        if (image && this.activeImageSidebarTab() === 'image' && this.activeImageSubTab() === 'summary' && this.sidebarSectionExpanded('database')) {
          void this.loadPhotoDatabaseRecord();
        }
        if (image) void this.refreshSourceFileCount(image.path);
        this.traceDebugSwitching(`selected ${image?.path?.split(/[\\/]/).pop() ?? 'none'}`);
        this.processManager.setWindowTitle(this.makeWindowTitle(this.activeImageSidebarTab() === 'gallery' ? (this.gallerySelectedFilePath() ?? image?.path ?? this.gallerySelectedLocation() ?? '') : (image?.path ?? ''))).catch(() => undefined);
        if (this.debugImageSwitching()) {
          this.debugSwitchingPhase.set(`navigation: selected=${image?.path ?? 'none'} · animation=disabled`);
        }
      });

    this.destroyRef.onDestroy(() => {
      this.sidebarResizeCleanup?.();
      this.loupeResizeObserver?.disconnect();
      this.locationMapRequest++;
      this.disposeLocationMap();
      this.loupeResizeObserver = null;
      if (this.loupeResizeTimer !== null) clearTimeout(this.loupeResizeTimer);
      this.loupeResizeTimer = null;
      this.loupeCaptureRequest++;
      this.loupeSampleRequest++;
      this.hdrLoupeRenderer.dispose();
      this.hdrSwatchRenderRequest++;
      this.hdrSwatchRenderer.dispose();
      this.capturePreviewSwatchRenderRequest++;
      this.capturePreviewSwatchRenderer.dispose();
      this.hdrImageAdjustmentRenderer.dispose();
      this.hdrImageAdjustmentRequest++;
      this.desktop?.HdrSource.release().catch(() => undefined);
    });

    this.trackKeyboard();

    // Global capture shortcuts must work even when the Capture tab is not mounted.
    // Open the tab first; the shared pending action is consumed by CapturePanelComponent.
    effect(() => {
      if (!this.captureHotkeyService.pendingAction()) return;
      this.controlsSidebarVisible.set(true);
      this.setActiveImageSidebarTab('capture');
    });

    this.selectedImage$
      .pipe(
        filter(image => image !== null),
        map(image => image.path),
        distinctUntilChanged(),
        tap(() => {
          // Invalidate the loupe's previous-image capture as soon as navigation
          // changes the selected path. The new capture is taken by onImageRendered
          // after the replacement image has actually finished rendering.
          this.loupeCaptureRequest++;
          this.loupeSampleRequest++;
          this.pendingLoupePosition = null;
          this.hdrSourceDimensions = null;
          this.loupeSample.set(null);
          this.loupeCaptureGeometry.set(null);
          this.hdrSourcePending.set(false);
          this.hdrLoupeActive.set(false);
          this.hdrLoupeRenderer.dispose();
          this.hdrSwatchRenderRequest++;
          this.hdrSwatchRenderer.dispose();
          this.hdrImageAdjustmentRequest++;
          this.hdrImageAdjustmentRegion = null;
          this.hdrImageAdjustmentReady.set(false);
          this.hdrImageAdjustmentRenderer.dispose();
          // Keep the previous image's metadata until the new image's EXIF read
          // completes. Clearing it here can temporarily classify a gain-map JPEG
          // as SDR, switching the renderer's comparison mode during navigation
          // while the previous image is still on screen.
          this.pixelColor.set(null);
          this.loupeSdrPixelCanvas = null;
          this.loupeSdrPixelContext = null;
        }),
        tap(path => {
          if (this.histogramVisible()) {
            this.loadHistogram(path);
          }
        }),
        switchMap(path => from(this.exif.read(path)).pipe(
          map(response => ({ path, tags: response.success ? response.data : null })),
          catchError(() => of({ path, tags: null }))
        )),
        takeUntilDestroyed()
      )
      .subscribe(({ path, tags }) => {
        if (this.debugSelectedImagePath !== path) return;
        this.imageMetadataPath.set(path);
        this.imageTags.set(tags);
        this.imageBitDepth.set(tags === null ? null : this.getBitDepth(tags));
        // The HDR corrections overlay shares the HDR source with the loupe.
        // Start it only after metadata for this exact image is available.
        if (this.hdrImageAdjustmentActive()) void this.renderHdrImageAdjustments(true);
        // Keep the Image tab's File and Color sections synchronized even when
        // the EXIF details panel was not expanded when the request completed.
        // The Image tab can become active independently of exifVisible.
        this.exifState.set(tags ?? false);
      });

    this.loupePixelSize.set(this.loupeSlider.value);
    this.loupeSlider
      .valueChanges
      .pipe(takeUntilDestroyed())
      .subscribe(value => {
        this.loupePixelSize.set(value);
        try {
          this.document.defaultView?.localStorage.setItem('loupeZoom', String(value));
        } catch {
          // The zoom remains usable for the current session if storage is unavailable.
        }
        // Refresh the crop immediately when zoom changes, even if the mouse is stationary.
        const mouse = this.lastMousePosition();
        if (this.loupeEnabled() && mouse) {
          this.sampleLoupeAtPosition({ screenX: mouse.screenX, screenY: mouse.screenY }, true);
        }
      });

    this.zoomSlider
      .valueChanges
      .pipe(takeUntilDestroyed())
      .subscribe(value => {
        this.imagePositioningService.setZoom(value / 100);
        if (this.hdrImageAdjustmentActive()) void this.renderHdrImageAdjustments(true);
      });

    const view = this.document.defaultView;
    if (view) {
      fromEvent(view, 'resize').pipe(takeUntilDestroyed()).subscribe(() => {
        if (this.hdrImageAdjustmentActive()) void this.renderHdrImageAdjustments(true);
      });
    }
  }

  /* Event handlers */
  protected readonly toggleFullScreen = async () => {
    if (this.document.fullscreenElement === null && this.loupeEnabled()) {
      await this.toggleLoupe(false);
    }
    if (this.document.fullscreenElement !== null) {
      await this.document.exitFullscreen();
    } else {
      await this.document.documentElement.requestFullscreen();
    }
  };

  protected readonly setComparisonMode = (mode: 'hdr' | 'sdr' | 'side-by-side' | 'stacked' | 'dual-side-by-side' | 'dual-stacked') => {
    this.comparisonMode.set(mode);
    this.configuration.updateSystemConfig({ comparisonMode: mode });
    if (this.hdrImageAdjustmentActive()) void this.renderHdrImageAdjustments(true);
  };

  protected readonly cycleComparisonMode = () => {
    this.selectedImage$
      .pipe(take(1), filter(image => image !== null))
      .subscribe(image => {
        if (imageDynamicRange(image.path, this.imageTags(), this.imageBitDepth()) !== 'HDR') {
          this.setComparisonMode('sdr');
          return;
        }

        const modes = ['hdr', 'sdr', 'side-by-side', 'stacked', 'dual-side-by-side', 'dual-stacked'] as const;
        const currentIndex = modes.indexOf(this.comparisonMode());
        this.setComparisonMode(modes[(currentIndex + 1) % modes.length]);
      });
  };

  protected readonly previewComparisonSplit = (value: string | number) => {
    this.comparisonSplit.set(Math.max(1, Math.min(99, Number(value) || 50)));
  };

  protected readonly setComparisonSplit = (value: string | number) => {
    const split = Math.max(1, Math.min(99, Number(value) || 50));
    this.comparisonSplit.set(split);
    this.configuration.updateSystemConfig({ comparisonSplit: split });
    if (this.hdrImageAdjustmentActive()) void this.renderHdrImageAdjustments(true);
  };

  protected readonly toggleHistogram = () => {
    if (this.histogramVisible()) {
      this.histogramVisible.set(false);
      this.configuration.updateSystemConfig({ histogramVisible: false });
      this.histogramRequestId++;
      this.histogramLoading.set(false);
      return;
    }

    this.histogramVisible.set(true);
    this.configuration.updateSystemConfig({ histogramVisible: true });
    this.selectedImage$
      .pipe(take(1), filter(image => image !== null))
      .subscribe(image => this.loadHistogram(image.path));
  };

  protected readonly setHistogramCapturePreview = (enabled: boolean): void => {
    this.histogramUsesCapturePreview.set(enabled);
    this.histogramRequestId++;
    this.histogramLoading.set(false);
    this.histogramData.set(null);
    this.histogramError.set(false);
    this.histogramHoverStatus.set(null);

    if (!enabled) {
      this.selectedImage$
        .pipe(take(1), filter(image => image !== null))
        .subscribe(image => this.loadHistogram(image.path));
    }
  };

  private histogramCaptureDevice: { destroy(): void } | null = null;
  private histogramCaptureTexture: { destroy(): void } | null = null;
  private histogramCaptureContext: { unconfigure(): void; configure(options: any): void; getCurrentTexture(): any } | null = null;
  private histogramCaptureRenderRequest = 0;
  private loupeCapturePreviewDevice: { destroy(): void } | null = null;
  private loupeCapturePreviewTexture: { destroy(): void } | null = null;
  private loupeCapturePreviewContext: { unconfigure(): void; configure(options: any): void; getCurrentTexture(): any } | null = null;
  private loupeCapturePreviewRenderRequest = 0;

  private readonly disposeHistogramCapturePreview = (): void => {
    this.histogramCaptureRenderRequest++;
    try { this.histogramCaptureContext?.unconfigure(); } catch { /* already unconfigured */ }
    this.histogramCaptureTexture?.destroy();
    this.histogramCaptureDevice?.destroy();
    this.histogramCaptureTexture = null;
    this.histogramCaptureDevice = null;
    this.histogramCaptureContext = null;
  };

  private readonly renderCapturePreviewHdr = async (canvas: HTMLCanvasElement, frame: CapturePreview): Promise<void> => {
    const requestId = ++this.histogramCaptureRenderRequest;
    try {
      const gpu = (navigator as Navigator & { gpu?: any }).gpu;
      if (!gpu) throw new Error('WebGPU is unavailable; HDR capture preview cannot be displayed.');
      try { this.histogramCaptureContext?.unconfigure(); } catch { /* already unconfigured */ }
      this.histogramCaptureTexture?.destroy();
      this.histogramCaptureDevice?.destroy();
      this.histogramCaptureTexture = null;
      this.histogramCaptureDevice = null;
      this.histogramCaptureContext = null;

      canvas.width = frame.width;
      canvas.height = frame.height;
      canvas.style.aspectRatio = `${frame.width} / ${frame.height}`;
      const adapter = await gpu.requestAdapter();
      if (requestId !== this.histogramCaptureRenderRequest) return;
      if (!adapter) throw new Error('No WebGPU adapter is available for the HDR capture preview.');
      const device: any = await adapter.requestDevice();
      if (requestId !== this.histogramCaptureRenderRequest) { device.destroy(); return; }
      const context = canvas.getContext('webgpu') as any;
      if (!context) {
        device.destroy();
        throw new Error('Could not create a WebGPU canvas for the HDR capture preview.');
      }
      context.configure({ device, format: 'rgba16float', colorSpace: 'srgb', alphaMode: 'opaque', toneMapping: { mode: 'extended' } });
      const texture = device.createTexture({
        size: { width: frame.width, height: frame.height },
        format: 'rgba16float',
        usage: 4 | 2
      });
      device.queue.writeTexture({ texture }, frame.pixels, { bytesPerRow: frame.width * 8, rowsPerImage: frame.height }, { width: frame.width, height: frame.height, depthOrArrayLayers: 1 });
      const shader = device.createShaderModule({ code: `
        @group(0) @binding(0) var sourceTexture: texture_2d<f32>;
        struct VertexOutput { @builtin(position) position: vec4<f32>, @location(0) uv: vec2<f32> }
        @vertex fn vs(@builtin(vertex_index) index: u32) -> VertexOutput {
          var positions = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
          var output: VertexOutput;
          let p = positions[index];
          output.position = vec4<f32>(p, 0.0, 1.0);
          output.uv = vec2<f32>((p.x + 1.0) * 0.5, (1.0 - p.y) * 0.5);
          return output;
        }
        fn linearToExtendedSrgb(value: f32) -> f32 {
          if (value <= 0.0031308) { return value * 12.92; }
          return 1.055 * pow(value, 1.0 / 2.4) - 0.055;
        }
        @fragment fn fs(input: VertexOutput) -> @location(0) vec4<f32> {
          let dims = vec2<i32>(textureDimensions(sourceTexture));
          let coords = vec2<i32>(clamp(input.uv * vec2<f32>(dims), vec2<f32>(0.0), vec2<f32>(dims - vec2<i32>(1, 1))));
          let linearColor = textureLoad(sourceTexture, coords, 0).rgb * 0.4;
          return vec4<f32>(linearToExtendedSrgb(linearColor.r), linearToExtendedSrgb(linearColor.g), linearToExtendedSrgb(linearColor.b), 1.0);
        }
      ` });
      const pipeline = device.createRenderPipeline({ layout: 'auto', vertex: { module: shader, entryPoint: 'vs' }, fragment: { module: shader, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] }, primitive: { topology: 'triangle-list' } });
      const bindGroup = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: texture.createView() }] });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: context.getCurrentTexture().createView(), clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' }] });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.draw(3);
      pass.end();
      device.queue.submit([encoder.finish()]);
      if (requestId !== this.histogramCaptureRenderRequest) {
        context.unconfigure();
        texture.destroy();
        device.destroy();
        return;
      }
      this.histogramCaptureDevice = device;
      this.histogramCaptureTexture = texture;
      this.histogramCaptureContext = context;
    } catch (error) {
      if (requestId === this.histogramCaptureRenderRequest) {
        this.histogramErrorMessage.set(error instanceof Error ? error.message : String(error));
        this.histogramError.set(true);
        console.error('[HDR Capture Histogram] WebGPU preview failed:', error);
      }
    }
  };

  /** Render the same FP16/scRGB frame with the same extended-range WebGPU path as Capture Preview. */
  private readonly disposeLoupeCapturePreview = (): void => {
    this.loupeCapturePreviewRenderRequest++;
    try { this.loupeCapturePreviewContext?.unconfigure(); } catch { /* already unconfigured */ }
    this.loupeCapturePreviewTexture?.destroy(); this.loupeCapturePreviewDevice?.destroy();
    this.loupeCapturePreviewTexture = null; this.loupeCapturePreviewDevice = null; this.loupeCapturePreviewContext = null;
  };

  private readonly renderLoupeCapturePreviewHdr = async (canvas: HTMLCanvasElement, frame: CapturePreview): Promise<void> => {
    const requestId = ++this.loupeCapturePreviewRenderRequest;
    try {
      const gpu = (navigator as Navigator & { gpu?: any }).gpu;
      if (!gpu) throw new Error('WebGPU is unavailable; HDR capture preview cannot be displayed.');
      try { this.loupeCapturePreviewContext?.unconfigure(); } catch { /* already unconfigured */ }
      this.loupeCapturePreviewTexture?.destroy();
      this.loupeCapturePreviewDevice?.destroy();
      this.loupeCapturePreviewTexture = null;
      this.loupeCapturePreviewDevice = null;
      this.loupeCapturePreviewContext = null;

      canvas.width = frame.width;
      canvas.height = frame.height;
      canvas.style.aspectRatio = `${frame.width} / ${frame.height}`;
      const adapter = await gpu.requestAdapter();
      if (requestId !== this.loupeCapturePreviewRenderRequest) return;
      if (!adapter) throw new Error('No WebGPU adapter is available for the HDR capture preview.');
      const device: any = await adapter.requestDevice();
      if (requestId !== this.loupeCapturePreviewRenderRequest) { device.destroy(); return; }
      const context = canvas.getContext('webgpu') as any;
      if (!context) {
        device.destroy();
        throw new Error('Could not create a WebGPU canvas for the HDR capture preview.');
      }
      context.configure({ device, format: 'rgba16float', colorSpace: 'srgb', alphaMode: 'opaque', toneMapping: { mode: 'extended' } });
      const texture = device.createTexture({
        size: { width: frame.width, height: frame.height },
        format: 'rgba16float',
        usage: 4 | 2
      });
      device.queue.writeTexture({ texture }, frame.pixels, { bytesPerRow: frame.width * 8, rowsPerImage: frame.height }, { width: frame.width, height: frame.height, depthOrArrayLayers: 1 });
      const shader = device.createShaderModule({ code: `
        @group(0) @binding(0) var sourceTexture: texture_2d<f32>;
        struct VertexOutput { @builtin(position) position: vec4<f32>, @location(0) uv: vec2<f32> }
        @vertex fn vs(@builtin(vertex_index) index: u32) -> VertexOutput {
          var positions = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
          var output: VertexOutput;
          let p = positions[index];
          output.position = vec4<f32>(p, 0.0, 1.0);
          output.uv = vec2<f32>((p.x + 1.0) * 0.5, (1.0 - p.y) * 0.5);
          return output;
        }
        fn linearToExtendedSrgb(value: f32) -> f32 {
          if (value <= 0.0031308) { return value * 12.92; }
          return 1.055 * pow(value, 1.0 / 2.4) - 0.055;
        }
        @fragment fn fs(input: VertexOutput) -> @location(0) vec4<f32> {
          let dims = vec2<i32>(textureDimensions(sourceTexture));
          let coords = vec2<i32>(clamp(input.uv * vec2<f32>(dims), vec2<f32>(0.0), vec2<f32>(dims - vec2<i32>(1, 1))));
          let linearColor = textureLoad(sourceTexture, coords, 0).rgb * 0.4;
          return vec4<f32>(linearToExtendedSrgb(linearColor.r), linearToExtendedSrgb(linearColor.g), linearToExtendedSrgb(linearColor.b), 1.0);
        }
      ` });
      const pipeline = device.createRenderPipeline({ layout: 'auto', vertex: { module: shader, entryPoint: 'vs' }, fragment: { module: shader, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] }, primitive: { topology: 'triangle-list' } });
      const bindGroup = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: texture.createView() }] });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: context.getCurrentTexture().createView(), clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' }] });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.draw(3);
      pass.end();
      device.queue.submit([encoder.finish()]);
      if (requestId !== this.loupeCapturePreviewRenderRequest) {
        context.unconfigure();
        texture.destroy();
        device.destroy();
        return;
      }
      this.loupeCapturePreviewDevice = device;
      this.loupeCapturePreviewTexture = texture;
      this.loupeCapturePreviewContext = context;
    } catch (error) {
      if (requestId === this.loupeCapturePreviewRenderRequest) {
        console.error('[HDR Magnifier Capture Preview] WebGPU preview failed:', error);
      }
    }
  };


  private readonly loadCapturePreviewHistogram = async (frame: CapturePreview): Promise<void> => {
    const requestId = ++this.histogramRequestId;
    this.histogramLoading.set(true);
    this.histogramError.set(false);
    this.histogramData.set(null);
    const pixelCount = Math.min(frame.width * frame.height, Math.floor(frame.pixels.length / 4));
    const minimumLogNits = 0.1;
    const chunkSize = 250_000;
    const linear = {
      white: new Array<number>(128).fill(0),
      red: new Array<number>(128).fill(0),
      green: new Array<number>(128).fill(0),
      blue: new Array<number>(128).fill(0)
    };
    const logarithmic = {
      white: new Array<number>(128).fill(0),
      red: new Array<number>(128).fill(0),
      green: new Array<number>(128).fill(0),
      blue: new Array<number>(128).fill(0)
    };

    // Decode IEEE-754 binary16 values without changing the captured FP16 data.
    const halfToFloat = (half: number): number => {
      const sign = (half & 0x8000) ? -1 : 1;
      const exponent = (half >> 10) & 0x1f;
      const mantissa = half & 0x03ff;
      if (exponent === 0) return sign * Math.pow(2, -14) * (mantissa / 1024);
      if (exponent === 0x1f) return mantissa === 0 ? sign * Infinity : NaN;
      return sign * Math.pow(2, exponent - 15) * (1 + mantissa / 1024);
    };
    const toNits = (value: number): number => Number.isFinite(value) ? Math.max(0, value * 80) : 0;
    const luminance = (r: number, g: number, b: number): number =>
      Math.max(0, 0.2126 * r + 0.7152 * g + 0.0722 * b);

    try {
      let actualMaximumNits = 0;
      for (let start = 0; start < pixelCount; start += chunkSize) {
        const end = Math.min(pixelCount, start + chunkSize);
        for (let pixel = start; pixel < end; pixel++) {
          const offset = pixel * 4;
          const red = toNits(halfToFloat(frame.pixels[offset]));
          const green = toNits(halfToFloat(frame.pixels[offset + 1]));
          const blue = toNits(halfToFloat(frame.pixels[offset + 2]));
          actualMaximumNits = Math.max(actualMaximumNits, red, green, blue, luminance(red, green, blue));
        }
        if (requestId !== this.histogramRequestId) return;
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }

      const maximumNits = Math.max(minimumLogNits * 1.01, actualMaximumNits * 1.02);
      const linearBin = (nits: number): number =>
        Math.min(127, Math.max(0, Math.floor(nits / maximumNits * 128)));
      const logarithmicBin = (nits: number): number =>
        Math.min(127, Math.max(0, Math.floor(
          Math.log(Math.max(minimumLogNits, nits) / minimumLogNits) /
          Math.log(maximumNits / minimumLogNits) * 128
        )));

      for (let start = 0; start < pixelCount; start += chunkSize) {
        const end = Math.min(pixelCount, start + chunkSize);
        for (let pixel = start; pixel < end; pixel++) {
          const offset = pixel * 4;
          const red = toNits(halfToFloat(frame.pixels[offset]));
          const green = toNits(halfToFloat(frame.pixels[offset + 1]));
          const blue = toNits(halfToFloat(frame.pixels[offset + 2]));
          const white = luminance(red, green, blue);
          linear.white[linearBin(white)]++;
          linear.red[linearBin(red)]++;
          linear.green[linearBin(green)]++;
          linear.blue[linearBin(blue)]++;
          logarithmic.white[logarithmicBin(white)]++;
          logarithmic.red[logarithmicBin(red)]++;
          logarithmic.green[logarithmicBin(green)]++;
          logarithmic.blue[logarithmicBin(blue)]++;
        }
        if (requestId !== this.histogramRequestId) return;
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }

      if (requestId !== this.histogramRequestId || !this.histogramUsesCapturePreview()) return;
      this.histogramData.set({ linear, logarithmic, maximumNits, minimumLogNits });
      this.histogramError.set(false);
      this.histogramErrorMessage.set('Histogram could not be calculated.');
    } catch (error) {
      if (requestId === this.histogramRequestId) {
        this.histogramErrorMessage.set(error instanceof Error ? error.message : String(error));
        this.histogramError.set(true);
      }
    } finally {
      if (requestId === this.histogramRequestId) this.histogramLoading.set(false);
    }
  };

  protected readonly closeHistogram = () => {
    this.histogramVisible.set(false);
    this.configuration.updateSystemConfig({ histogramVisible: false });
    this.histogramRequestId++;
    this.histogramLoading.set(false);
  };

  protected readonly goBack = () => {
    // Escape no longer switches to a separate Gallery mode. Only standalone file
    // launches retain their previous close/quit behavior.
    if (this.viewNavigator.standalone()) this.processManager.quit(0).then();
  };

  protected readonly onGalleryFolderSelected = (): void => {
    this.setActiveImageSidebarTab('gallery');
  };

  protected readonly toggleSidebarSide = (): void => {
    const nextOnLeft = !this.sidebarOnLeft();
    this.sidebarOnLeft.set(nextOnLeft);
    try { this.document.defaultView?.localStorage.setItem('imageSidebarSide', nextOnLeft ? 'left' : 'right'); } catch { /* Keep the current session position. */ }
  };

  protected readonly toggleSidebarVisibility = (): void => {
    const visible = !this.controlsSidebarVisible();
    this.controlsSidebarVisible.set(visible);
    try { this.document.defaultView?.localStorage.setItem('imageSidebarVisible', String(visible)); } catch { /* Keep the current session state. */ }
  };

  protected readonly changeImagePosition = (value: number): void => {
    // In the Browse tab the shared list can start with folder rows. The status
    // position is a unified row number, while ViewNavigator expects a file-only
    // position, so translate at this boundary and keep database positions intact.
    const filePosition = this.activeImageSidebarTab() === 'gallery'
      ? Math.max(1, value - this.galleryBrowseFolderCount())
      : value;
    this.viewNavigator.selectPosition(filePosition);
  };

  private readonly changeViewerZoom = (direction: -1 | 1): void => {
    // The same controls operate the loupe magnification while the loupe is active.
    if (this.loupeEnabled()) {
      const factor = direction > 0 ? 1.25 : 0.8;
      const nextZoom = Math.max(0.1, Math.min(64, Number((this.loupeSlider.value * factor).toFixed(2))));
      this.loupeSlider.setValue(nextZoom);
      const mouse = this.lastMousePosition();
      if (mouse) this.sampleLoupeAtPosition({ screenX: mouse.screenX, screenY: mouse.screenY }, true);
      return;
    }

    // When fitted, use the actual displayed scale rather than a stale slider value.
    this.imageLocation$.pipe(take(1)).subscribe(location => {
      const currentZoom = location.zoom === 'fit' ? location.fitZoom : this.zoomSlider.value;
      const nextZoom = Math.max(this.zoomConfig.min, Math.min(this.zoomConfig.max, currentZoom + direction * 10));
      this.zoomSlider.setValue(nextZoom);
      this.imagePositioningService.setZoom(nextZoom / 100);
      if (this.hdrImageAdjustmentActive()) void this.renderHdrImageAdjustments(true);
    });
  };

  protected readonly zoomOut = (): void => this.changeViewerZoom(-1);

  protected readonly resetZoom = (): void => {
    if (this.loupeEnabled()) this.resetLoupeZoom();
    else this.fitToWindow();
  };

  protected readonly zoomIn = (): void => this.changeViewerZoom(1);

  protected readonly fitToWindow = () => {
    if (!this.loupeEnabled()) {
      this.imagePositioningService.setZoom('fit');
      if (this.hdrImageAdjustmentActive()) void this.renderHdrImageAdjustments(true);
    }
  };

  /** Restore a neutral viewing state without changing the selected image or comparison mode. */
  protected readonly resetViewAndAdjustments = (): void => {
    if (this.loupeEnabled()) void this.toggleLoupe(false);
    if (this.sidebarSectionExpanded('loupe')) {
      const sections = { ...this.sidebarSections(), loupe: false };
      this.sidebarSections.set(sections);
      this.configuration.updateSystemConfig({ imageSidebarSections: sections });
    }
    this.loupeBrightness.set(1);
    this.mainImageBrightness.set(1);
    this.imageContrast.set(1);
    this.redChannelLevel.set(1);
    this.greenChannelLevel.set(1);
    this.blueChannelLevel.set(1);
    this.invertRedChannel.set(false);
    this.invertGreenChannel.set(false);
    this.invertBlueChannel.set(false);
    this.invertAllRgbChannels.set(false);
    this.imagePositioningService.setZoom('fit');
    this.refreshHdrImageAdjustments();
  };

  protected readonly resetImageBrightness = () => {
    if (this.loupeEnabled()) this.loupeBrightness.set(1);
    else this.setMainBrightness(1);
  };

  protected readonly toggleLoupeShape = () => {
    const shapes = ['circular', 'rectangular', 'ruler', 'vertical-ruler'] as const;

    if (!this.loupeEnabled()) {
      this.loupeShape.set('circular');
      this.storeLoupeShape('circular');
      if (!this.sidebarSectionExpanded('loupe')) this.toggleSidebarSection('loupe');
      else void this.toggleLoupe(true);
      return;
    }

    // Cycle through the supported loupe shapes.
    const currentShape = this.loupeShape();
    const currentIndex = shapes.indexOf(currentShape);
    if (currentIndex === shapes.length - 1) {
      void this.toggleLoupe(false);
      return;
    }

    this.loupeShape.set(shapes[currentIndex + 1]);
    this.hdrLoupeActive.set(false);
    this.hdrLoupeRenderer.dispose();
    this.storeLoupeShape(shapes[currentIndex + 1]);
  };

  private readonly storeLoupeShape = (value: 'circular' | 'rectangular' | 'ruler' | 'vertical-ruler') => {
    try {
      this.document.defaultView?.localStorage.setItem('loupeShape', value);
      this.storeBoolean('loupeCircular', value === 'circular');
    } catch {
      // The shape remains usable for the current session if storage is unavailable.
    }
  };

  protected readonly toggleLoupe = async (enabled: boolean) => {
    this.loupeEnabled.set(enabled);
    // Corrections are independent of the loupe. Start the loupe's own HDR
    // source capture instead of using the corrections overlay as a trigger.
    this.refreshHdrImageAdjustments(true);
    this.loupeSample.set(null);
    this.loupeCaptureError.set(null);
    this.loupeSampleRequest++;
    this.pendingLoupePosition = null;
    this.loupeRegionGeneration++;
    this.loupeRegionRequestInFlight = false;
    if (!enabled) {
      // Invalidate any pending swatch render while Angular removes its canvas.
      // The renderer will release the old canvas context when the next canvas is attached.
      this.hdrSwatchRenderRequest++;
      this.hdrLoupeActive.set(false);
      this.hdrLoupeRenderer.dispose();
      this.loupeCaptureRequest++;
      this.hdrSourcePending.set(false);
      this.loupeCaptureGeometry.set(null);
      if (!this.hdrImageAdjustmentActive()) {
        this.hdrSourceDimensions = null;
        // Releasing the worker is cleanup, not part of the UI toggle. Do not
        // make off/on wait for a queued worker request to finish.
        void this.desktop?.HdrSource.release().catch(() => undefined);
      }
      return;
    }

    const lastMouse = this.lastMousePosition();
    const view = this.document.defaultView;
    if (lastMouse && view) {
      this.updateLoupeSourcePoint(lastMouse.clientX, lastMouse.clientY);
      const viewWidth = view.innerWidth;
      const viewHeight = view.innerHeight;
      const shape = this.loupeShape();
      const loupeWidth = shape === 'ruler' ? 590 : 310;
      const loupeHeight = (310) + (shape === 'ruler' ? -180 : shape === 'vertical-ruler' ? 280 : 0);
      const left = lastMouse.clientX > viewWidth - loupeWidth - 24 ? lastMouse.clientX - loupeWidth - 20 : lastMouse.clientX + 20;
      const top = lastMouse.clientY > viewHeight - loupeHeight - 24 ? lastMouse.clientY - loupeHeight - 20 : lastMouse.clientY + 20;
      this.loupePosition.set({ x: Math.max(8, Math.min(viewWidth - loupeWidth - 8, left)), y: Math.max(8, Math.min(viewHeight - loupeHeight - 8, top)) });
    }

    // The loupe owns its HDR source capture; it must not depend on the
    // corrections overlay being present.
    void this.captureLoupeAfterRender();
  };

  private loupeSdrPixelCanvas: HTMLCanvasElement | null = null;
  private loupeSdrPixelContext: CanvasRenderingContext2D | null = null;

  /** Read only the source SDR pixel under the pointer; use a 1×1 canvas to avoid stale full-image copies. */
  private readonly updateLoupeSdrPixelColor = (image: HTMLImageElement, x: number, y: number): void => {
    try {
      if (!image.complete || image.naturalWidth <= 0 || image.naturalHeight <= 0) return;
      if (!this.loupeSdrPixelCanvas || !this.loupeSdrPixelContext) {
        const canvas = this.document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) return;
        this.loupeSdrPixelCanvas = canvas;
        this.loupeSdrPixelContext = context;
      }

      // Sampling one source pixel on every pointer move also handles an <img>
      // element whose src changes while Angular reuses the same DOM element.
      this.loupeSdrPixelContext.clearRect(0, 0, 1, 1);
      this.loupeSdrPixelContext.drawImage(
        image,
        Math.max(0, Math.min(image.naturalWidth - 1, x)),
        Math.max(0, Math.min(image.naturalHeight - 1, y)),
        1, 1, 0, 0, 1, 1
      );
      const pixel = this.loupeSdrPixelContext.getImageData(0, 0, 1, 1).data;
      this.pixelColor.set({ r: pixel[0], g: pixel[1], b: pixel[2] });
    } catch {
      // Keep the last valid SDR value during transient decode/readback failures.
      // The next successful pointer sample replaces it.
      this.loupeSdrPixelCanvas = null;
      this.loupeSdrPixelContext = null;
    }
  };

  private readonly updateLoupeSourcePoint = (clientX: number, clientY: number) => {
    const images = Array.from(this.document.querySelectorAll<HTMLImageElement>('.comparison-image:not(.hidden-variant)'));
    const image = images.find(candidate => {
      const bounds = candidate.getBoundingClientRect();
      return clientX >= bounds.left && clientX < bounds.right &&
        clientY >= bounds.top && clientY < bounds.bottom &&
        candidate.naturalWidth > 0 && candidate.naturalHeight > 0;
    }) ?? images.find(candidate => {
      // Keep the loupe pinned to the nearest top/bottom edge while the pointer
      // remains horizontally over the image. Leaving the image vertically must
      // not reset the capture-preview sample to pixel 0/0.
      const bounds = candidate.getBoundingClientRect();
      return clientX >= bounds.left && clientX < bounds.right &&
        candidate.naturalWidth > 0 && candidate.naturalHeight > 0;
    });
    if (!image) {
      // DOM/layout transitions can briefly leave no image element under the
      // stationary pointer. Preserve the last valid coordinates and pixel
      // values instead of flashing the readouts back to 0/0.
      return;
    }

    const bounds = image.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return;

    // Keep the loupe coordinate mapping identical to the renderer's RGB sampler.
    // Both use centered object-fit: contain geometry, including letterboxing.
    // Using a separate object-position calculation here caused the loupe crosshair
    // and the renderer's own pixel coordinates to disagree.
    const naturalWidth = image.naturalWidth;
    const naturalHeight = image.naturalHeight;
    const scale = Math.min(bounds.width / naturalWidth, bounds.height / naturalHeight);
    const renderedWidth = naturalWidth * scale;
    const renderedHeight = naturalHeight * scale;
    const imageLeft = bounds.left + (bounds.width - renderedWidth) / 2;
    const imageTop = bounds.top + (bounds.height - renderedHeight) / 2;
    const sourceX = Math.max(0, Math.min(naturalWidth - 1,
      Math.floor((clientX - imageLeft) / scale)));
    const sourceY = Math.max(0, Math.min(naturalHeight - 1,
      Math.floor((clientY - imageTop) / scale)));
    this.loupeSourcePoint.set({ x: sourceX, y: sourceY });
    this.updateLoupeSdrPixelColor(image, sourceX, sourceY);
  };

  private readonly fallbackLoupeToCss = (error: unknown, context: string): void => {
    // Never silently replace the HDR reference loupe with the SDR image.
    // Keep WebGPU selected and rebuild its device on the next sample; expose
    // the actual failure instead of presenting a misleading SDR result.
    console.error(context, error);
    this.loupeRendererMode.set('webgpu');
    this.hdrLoupeActive.set(false);
    this.hdrLoupeRenderer.dispose();
    this.loupeCaptureError.set(error instanceof Error ? error.message : String(error));
  };

  private readonly sampleLoupeAtPosition = (position: { screenX: number; screenY: number; clientX?: number; clientY?: number }, _force = false) => {
    const desktop = this.desktop;
    const mouse = this.lastMousePosition();
    const clientX = position.clientX ?? mouse?.clientX;
    const clientY = position.clientY ?? mouse?.clientY;
    const dimensions = this.hdrSourceDimensions;
    if (!desktop || !this.loupeEnabled() || !dimensions || clientX === undefined || clientY === undefined) return;

    // IPC/worker requests are serialized. Do not enqueue a region for every
    // mouse event; keep only the latest position and sample it when the
    // current request completes.
    if (this.loupeRegionRequestInFlight) {
      // Keep the current frame visible while the next region is being read.
      // Replacing the pending position coalesces rapid mouse movement to the
      // newest location without discarding every in-flight response.
      this.pendingLoupePosition = position;
      return;
    }

    const image = Array.from(this.document.querySelectorAll<HTMLImageElement>('.comparison-image:not(.hidden-variant)'))
      .find(candidate => {
        const bounds = candidate.getBoundingClientRect();
        return candidate.naturalWidth > 0 && candidate.naturalHeight > 0 &&
          clientX >= bounds.left && clientX < bounds.right && clientY >= bounds.top && clientY < bounds.bottom;
      });
    if (!image) {
      this.loupeSample.set(null);
      this.hdrLoupeActive.set(false);
      return;
    }
    const bounds = image.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return;
    const scaleX = dimensions.width / bounds.width;
    const scaleY = dimensions.height / bounds.height;
    const sourceX = Math.max(0, Math.min(dimensions.width - 1, (clientX - bounds.left) * scaleX));
    const sourceY = Math.max(0, Math.min(dimensions.height - 1, (clientY - bounds.top) * scaleY));
    this.hdrLoupeSourceScale = Math.min(scaleX, scaleY);
    const request = ++this.loupeSampleRequest;
    const shape = this.loupeShape();
    const viewportHalfExtent = shape === 'ruler' || shape === 'vertical-ruler' ? 280 : 140;
    const effectiveZoom = (this.loupePixelSize() * 2) / (this.hdrLoupeSourceScale * this.loupeSizeScale());
    // Bound the transferred FP16 crop. At extreme zoom-out the previous
    // 2048px radius produced up to ~134 MB per mouse sample.
    const radius = Math.max(3, Math.min(384, Math.ceil(viewportHalfExtent / Math.max(effectiveZoom, 0.01)) + 16));
    const renderZoom = Math.max(effectiveZoom, viewportHalfExtent / Math.max(1, radius - 16));
    this.loupeRegionRequestInFlight = true;
    const regionGeneration = this.loupeRegionGeneration;
    desktop.HdrSource.region(Math.floor(sourceX - radius), Math.floor(sourceY - radius), radius * 2 + 1, radius * 2 + 1)
      .then(async region => {
        if (request !== this.loupeSampleRequest || !this.loupeEnabled() || !region) return;
        const centerX = sourceX - region.x;
        const centerY = sourceY - region.y;
        const pixelOffset = (Math.floor(centerY) * region.width + Math.floor(centerX)) * 4;
        const red = halfToFloat(region.data[pixelOffset]);
        const green = halfToFloat(region.data[pixelOffset + 1]);
        const blue = halfToFloat(region.data[pixelOffset + 2]);
        const rHex = hdrPixelRawHex(region.data[pixelOffset]);
        const gHex = hdrPixelRawHex(region.data[pixelOffset + 1]);
        const bHex = hdrPixelRawHex(region.data[pixelOffset + 2]);
        const color = `#${hdrPixelColorHex(red)}${hdrPixelColorHex(green)}${hdrPixelColorHex(blue)}`;
        const sample = {
          width: dimensions.width, height: dimensions.height, x: region.x, y: region.y, radius,
          regionWidth: region.width, regionHeight: region.height, centerX, centerY, data: region.data,
          center: { r: red, g: green, b: blue, rHex, gHex, bHex, color },
          pixels: [], zoom: renderZoom
        };
        this.loupeSample.set(sample);
        this.loupeCaptureError.set(null);
        void this.renderHdrColorSwatch(sample);
        // Rendering is fire-and-forget: GPU initialization/display must never
        // hold the HDR source request slot or block subsequent pointer samples.
        void this.renderHdrLoupe(sample);
      })
      .catch(error => {
        if (request === this.loupeSampleRequest && this.loupeEnabled()) {
          this.fallbackLoupeToCss(error, 'HDR image pixel source failed; switching to CSS (SDR) mode.');
        }
      })
      .finally(() => {
        if (regionGeneration !== this.loupeRegionGeneration) return;
        this.loupeRegionRequestInFlight = false;
        const pending = this.pendingLoupePosition;
        this.pendingLoupePosition = null;
        if (pending && this.loupeEnabled() && !this.hdrSourcePending()) {
          this.sampleLoupeAtPosition(pending, true);
        }
      });
  };

  protected readonly onLoupeMouseMove = (event: MouseEvent, forceSample = false) => {
    const position = { clientX: event.clientX, clientY: event.clientY, screenX: event.screenX, screenY: event.screenY };
    this.lastMousePosition.set(position);
    if (!this.loupeEnabled()) return;
    const view = this.document.defaultView;
    const viewWidth = view?.innerWidth ?? 1280;
    const viewHeight = view?.innerHeight ?? 720;
    const shape = this.loupeShape();
    const sizeScale = this.loupeSizeScale();
    const loupeWidth = (shape === 'ruler' ? 590 : shape === 'vertical-ruler' ? 130 : 310) * sizeScale;
    const loupeHeight = ((310) + (shape === 'ruler' ? -180 : shape === 'vertical-ruler' ? 280 : 0)) * sizeScale;
    const left = event.clientX > viewWidth - loupeWidth - 24 ? event.clientX - loupeWidth - 20 : event.clientX + 20;
    const top = event.clientY > viewHeight - loupeHeight - 24 ? event.clientY - loupeHeight - 20 : event.clientY + 20;
    this.loupePosition.set({ x: Math.max(8, Math.min(viewWidth - loupeWidth - 8, left)), y: Math.max(8, Math.min(viewHeight - loupeHeight - 8, top)) });

    // Position must follow the pointer even while the HDR source is opening.
    // Only pixel sampling waits for the source; otherwise the loupe can remain
    // visually frozen until a zoom/renderer setting triggers another update.
    if (this.hdrSourcePending()) return;
    this.updateLoupeSourcePoint(event.clientX, event.clientY);
    this.sampleLoupeAtPosition(position, forceSample);
  };

  protected readonly onLoupeMouseLeave = () => {
    // Keep the last valid pixel readout. The renderer host can emit mouseleave
    // during transient DOM/layout changes even while the physical pointer is
    // stationary; clearing the sample here causes visible 0/value flicker.
  };

  private readonly refreshHdrImageAdjustments = (recapture = false): void => {
    if (!this.hdrImageAdjustmentActive()) {
      this.hdrImageAdjustmentRequest++;
      this.hdrImageAdjustmentRecaptureQueued = false;
      this.hdrImageAdjustmentPending.set(false);
      this.hdrImageAdjustmentReady.set(false);
      this.hdrImageAdjustmentRegion = null;
      this.hdrImageAdjustmentRenderer.dispose();
      if (!this.loupeEnabled()) {
        this.hdrSourceDimensions = null;
        void this.desktop?.HdrSource.release().catch(() => undefined);
      }
      return;
    }
    void this.renderHdrImageAdjustments(recapture);
  };

  private readonly renderHdrImageAdjustments = async (recapture = false): Promise<void> => {
    if (!this.hdrImageAdjustmentActive()) return;
    const sourcePath = this.debugSelectedImagePath;
    if (!sourcePath || sourcePath === 'unknown' || sourcePath === 'none' || this.imageMetadataPath() !== sourcePath) return;
    if (!this.isCurrentImageHdr()) {
      this.hdrImageAdjustmentRequest++;
      this.hdrImageAdjustmentRecaptureQueued = false;
      this.hdrImageAdjustmentPending.set(false);
      this.hdrImageAdjustmentReady.set(false);
      this.hdrImageAdjustmentRegion = null;
      this.hdrImageAdjustmentRenderer.dispose();
      this.hdrSourceDimensions = null;
      void this.desktop?.HdrSource.release().catch(() => undefined);
      return;
    }
    if (recapture) {
      this.hdrImageAdjustmentRegion = null;
      this.hdrImageAdjustmentReady.set(false);
      if (this.hdrImageAdjustmentCapturePromise) {
        this.hdrImageAdjustmentRecaptureQueued = true;
        return this.hdrImageAdjustmentCapturePromise;
      }
    }
    if (!this.hdrImageAdjustmentRegion) {
      if (this.hdrImageAdjustmentCapturePromise) return this.hdrImageAdjustmentCapturePromise;
      const wrapped = this.captureHdrImageAdjustmentSource().finally(() => {
        if (this.hdrImageAdjustmentCapturePromise === wrapped) this.hdrImageAdjustmentCapturePromise = null;
        if (this.hdrImageAdjustmentRecaptureQueued && this.hdrImageAdjustmentActive()) {
          this.hdrImageAdjustmentRecaptureQueued = false;
          void this.renderHdrImageAdjustments(true);
        }
      });
      this.hdrImageAdjustmentCapturePromise = wrapped;
      return wrapped;
    }
    try {
      await this.drawHdrImageAdjustments();
    } catch (error) {
      console.error('HDR image adjustment render failed:', error);
      this.hdrImageAdjustmentReady.set(false);
      this.hdrImageAdjustmentPending.set(false);
      this.loupeCaptureError.set(error instanceof Error ? error.message : String(error));
    }
  };

  private readonly captureHdrImageAdjustmentSource = async (): Promise<void> => {
    const desktop = this.desktop;
    if (!desktop || !this.hdrImageAdjustmentActive()) return;
    const request = ++this.hdrImageAdjustmentRequest;
    this.hdrImageAdjustmentPending.set(true);
    this.hdrImageAdjustmentReady.set(false);
    try {
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      if (request !== this.hdrImageAdjustmentRequest || !this.hdrImageAdjustmentActive()) return;
      const host = this.document.querySelector<HTMLElement>('app-image-renderer');
      const image = host?.querySelector<HTMLImageElement>('img.hdr-image:not(.hidden-variant)');
      const hostBounds = host?.getBoundingClientRect();
      const imageBounds = image?.getBoundingClientRect();
      if (!host || !image || !hostBounds || !imageBounds) return;
      const bounds = {
        left: Math.max(hostBounds.left, imageBounds.left),
        top: Math.max(hostBounds.top, imageBounds.top),
        right: Math.min(hostBounds.right, imageBounds.right),
        bottom: Math.min(hostBounds.bottom, imageBounds.bottom)
      };
      if (bounds.right <= bounds.left || bounds.bottom <= bounds.top) return;
      let visibleBounds = { left: bounds.left, top: bounds.top, width: bounds.right - bounds.left, height: bounds.bottom - bounds.top };
      const sourceDimensions = await desktop.HdrSource.open(this.debugSelectedImagePath);
      this.hdrSourceDimensions = sourceDimensions;
      if (request !== this.hdrImageAdjustmentRequest || !this.hdrImageAdjustmentActive()) return;
      const sourceLeft = (visibleBounds.left - imageBounds.left) / imageBounds.width * sourceDimensions.width;
      const sourceTop = (visibleBounds.top - imageBounds.top) / imageBounds.height * sourceDimensions.height;
      const sourceWidth = visibleBounds.width / imageBounds.width * sourceDimensions.width;
      const sourceHeight = visibleBounds.height / imageBounds.height * sourceDimensions.height;
      const region = await desktop.HdrSource.region(sourceLeft, sourceTop, sourceWidth, sourceHeight);
      if (!region || request !== this.hdrImageAdjustmentRequest || !this.hdrImageAdjustmentActive()) return;
      this.hdrImageAdjustmentBounds.set(visibleBounds);
      this.hdrImageAdjustmentRegion = {
        width: region.width,
        height: region.height,
        centerX: region.width / 2,
        centerY: region.height / 2,
        data: region.data
      };

      // Sample the displayed image into an 8-bit SDR buffer aligned to the
      // exact visible area covered by the FP16 capture.
      const sdrCanvas = this.document.createElement('canvas');
      sdrCanvas.width = region.width;
      sdrCanvas.height = region.height;
      const sdrContext = sdrCanvas.getContext('2d', { willReadFrequently: true });
      if (!sdrContext || !image.complete || image.naturalWidth <= 0 || image.naturalHeight <= 0 ||
          imageBounds.width <= 0 || imageBounds.height <= 0) {
        throw new Error('SDR image pixels are not available for overexposure highlighting.');
      }
      const sx = region.x / sourceDimensions.width * image.naturalWidth;
      const sy = region.y / sourceDimensions.height * image.naturalHeight;
      const sw = Math.min(image.naturalWidth - sx, region.width / sourceDimensions.width * image.naturalWidth);
      const sh = Math.min(image.naturalHeight - sy, region.height / sourceDimensions.height * image.naturalHeight);
      sdrContext.drawImage(image, sx, sy, sw, sh, 0, 0, region.width, region.height);
      this.hdrImageAdjustmentSdrPixels = new Uint8Array(sdrContext.getImageData(0, 0, region.width, region.height).data);
      const diagnosticPoints = [
        [Math.floor(region.width / 2), Math.floor(region.height / 2)],
        [Math.floor(region.width / 4), Math.floor(region.height / 2)],
        [Math.floor(region.width * 3 / 4), Math.floor(region.height / 2)]
      ];
      const halfToFloat = (value: number): number => {
        const sign = (value & 0x8000) ? -1 : 1;
        const exponent = (value >>> 10) & 0x1f;
        const fraction = value & 0x03ff;
        if (exponent === 0) return sign * Math.pow(2, -14) * (fraction / 1024);
        if (exponent === 0x1f) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
        return sign * Math.pow(2, exponent - 15) * (1 + fraction / 1024);
      };
      console.info('[HDR comparison] aligned source samples', JSON.stringify(diagnosticPoints.map(([x, y]) => {
        const offset = (y * region.width + x);
        const hdrOffset = offset * 4;
        const sdrOffset = hdrOffset;
        return {
          x: region.x + x,
          y: region.y + y,
          scRgb: [0, 1, 2].map(channel => Number(halfToFloat(region.data[hdrOffset + channel]).toFixed(4))),
          sdr: [0, 1, 2].map(channel => Number((this.hdrImageAdjustmentSdrPixels![sdrOffset + channel] / 255).toFixed(4)))
        };
      })));
      this.hdrImageAdjustmentSourceKey = 'capture-' + request + ':' + this.debugSelectedImagePath;
      await this.drawHdrImageAdjustments();
    } catch (error) {
      console.error('HDR image adjustment capture/render failed:', error);
      this.hdrImageAdjustmentReady.set(false);
      this.loupeCaptureError.set(error instanceof Error ? error.message : String(error));
    } finally {
      if (request === this.hdrImageAdjustmentRequest && !this.hdrImageAdjustmentReady()) {
        this.hdrImageAdjustmentPending.set(false);
      }
    }
  };

  private readonly drawHdrImageAdjustments = async (): Promise<void> => {
    const canvas = this.document.querySelector<HTMLCanvasElement>('.hdr-image-adjustment-canvas');
    const region = this.hdrImageAdjustmentRegion;
    const sdrPixels = this.hdrImageAdjustmentSdrPixels;
    if (!canvas || !region || !sdrPixels || !this.hdrImageAdjustmentActive()) return;
    const host = this.document.querySelector<HTMLElement>('app-image-renderer');
    const image = host?.querySelector<HTMLElement>('img.hdr-image:not(.hidden-variant)');
    const hostBounds = host?.getBoundingClientRect();
    const imageBounds = image?.getBoundingClientRect();
    if (!hostBounds || !imageBounds) return;
    let left = Math.max(hostBounds.left, imageBounds.left);
    const top = Math.max(hostBounds.top, imageBounds.top);
    const right = Math.min(hostBounds.right, imageBounds.right);
    const bottom = Math.min(hostBounds.bottom, imageBounds.bottom);
    if (right <= left || bottom <= top) return;
    const width = right - left;
    this.hdrImageAdjustmentBounds.set({ left, top, width, height: bottom - top });
    const request = this.hdrImageAdjustmentRequest;
    await this.hdrImageAdjustmentRenderer.render(
      canvas,
      region,
      sdrPixels,
      this.mainImageBrightness(),
      this.hdrImageAdjustmentSourceKey,
      {
        contrast: this.imageContrast(),
        gamma: this.imageGamma(),
        red: this.redChannelLevel(),
        green: this.greenChannelLevel(),
        blue: this.blueChannelLevel(),
        invertRed: this.invertRedChannel(),
        invertGreen: this.invertGreenChannel(),
        invertBlue: this.invertBlueChannel(),
        invertAll: this.invertAllRgbChannels(),
        saturation: this.colorIntensity(),
        blackPoint: this.blackPoint(),
        whitePoint: this.whitePoint(),
        highlightHdrPixels: this.highlightHdrPixels(),
        hdrHighlightThreshold: this.hdrHighlightThreshold(),
        highlightSdrOverexposure: this.highlightSdrOverexposure(),
        sdrOverexposureThreshold: this.sdrOverexposureThreshold(),
        highlightSdrUnderexposure: this.highlightSdrUnderexposure(),
        sdrUnderexposureThreshold: this.sdrUnderexposureThreshold()
      }
    );
    if (request === this.hdrImageAdjustmentRequest && this.hdrImageAdjustmentActive()) {
      this.hdrImageAdjustmentReady.set(true);
      this.hdrImageAdjustmentPending.set(false);
      this.loupeCaptureError.set(null);
    }
  };

  protected readonly onImageRendered = () => {
    if (this.isDecoding()) return;

    // Apply the final HDR adjustments before taking the window capture. Capturing
    // first can preserve a partially rendered or uncorrected frame in the loupe.
    if (this.hdrImageAdjustmentActive()) {
      void this.renderHdrImageAdjustments(true).finally(() => {
        if (this.loupeEnabled() && !this.isDecoding()) {
          void this.captureLoupeAfterRender();
        }
      });
      return;
    }

    if (this.loupeEnabled()) void this.captureLoupeAfterRender();
  };

  private readonly captureLoupeAfterRender = async () => {
    const desktop = this.desktop;
    const sourcePath = this.debugSelectedImagePath;
    if (!this.loupeEnabled() || !desktop || this.hdrSourcePending() || this.hdrSourceDimensions) return;
    // Wait until EXIF metadata belongs to the currently selected path. The
    // previous image's metadata is intentionally retained during navigation.
    if (!sourcePath || sourcePath === 'unknown' || sourcePath === 'none' || this.imageMetadataPath() !== sourcePath) return;
    if (!this.isCurrentImageHdr()) {
      this.loupeRendererMode.set('css');
      this.hdrLoupeActive.set(false);
      return;
    }
    if (this.loupeRendererMode() !== 'webgpu') return;
    const request = ++this.loupeCaptureRequest;
    this.loupeCaptureError.set(null);
    this.hdrLoupeActive.set(false);
    // Keep the WebGPU device and pipeline alive across source recaptures.
    // The next render replaces the source texture contents; disposing here
    // caused every image refresh to destroy the active device and blank canvas.
    this.hdrSourcePending.set(true);
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    if (!this.loupeEnabled() || request !== this.loupeCaptureRequest) {
      this.hdrSourcePending.set(false);
      return;
    }
    try {
      const sourceDimensions = await desktop.HdrSource.open(sourcePath);
      if (request !== this.loupeCaptureRequest || sourcePath !== this.debugSelectedImagePath) return;
      this.hdrSourceDimensions = sourceDimensions;
      this.loupeCaptureGeometry.set(null);
      const lastMouse = this.lastMousePosition();
      if (lastMouse) this.sampleLoupeAtPosition(lastMouse, true);
    } catch (error) {
      this.hdrSourceDimensions = null;
      this.fallbackLoupeToCss(error, 'HDR image source could not be opened; switching to CSS (SDR) mode.');
    } finally {
      if (request === this.loupeCaptureRequest) this.hdrSourcePending.set(false);
    }
  };

  private readonly renderHdrLoupe = async (sample: NonNullable<ReturnType<typeof this.loupeSample>>): Promise<void> => {
    if (!sample) return;
    // Renderer selection is explicit: CSS remains the reference path unless
    // the user chooses WebGPU. Both renderers can now be compared at 0% brightness.
    if (this.loupeRendererMode() !== 'webgpu') {
      this.hdrLoupeActive.set(false);
      return;
    }
    // Angular may need more than one render turn to attach/update the
    // conditional loupe canvas after the first FP16 sample arrives. Do not
    // silently abandon the first HDR frame: retry across a few paint turns.
    let canvas: HTMLCanvasElement | null = null;
    for (let attempt = 0; attempt < 3 && !canvas; attempt++) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      if (!this.loupeEnabled() || this.loupeSample() !== sample || this.loupeRendererMode() !== 'webgpu') return;
      canvas = this.document.querySelector<HTMLCanvasElement>('.hdr-loupe-canvas');
    }

    // WebGPU remains available at all zoom levels, including 1× and 0.98×.
    if (!canvas) {
      this.hdrLoupeActive.set(false);
      console.warn('[HDR loupe] Canvas was not attached after three animation frames.');
      return;
    }
    try {
      // Apply the shared HDR brightness correction while preserving the relative loupe adjustment.
      const brightness = this.loupeBrightness();
      // Map loupe magnification to source-image pixels per CSS pixel.
      const zoom = sample.zoom ?? ((this.loupePixelSize() * 2) / (this.hdrLoupeSourceScale * this.loupeSizeScale()));
      await this.hdrLoupeRenderer.render(canvas, {
        width: sample.regionWidth,
        height: sample.regionHeight,
        centerX: sample.centerX,
        centerY: sample.centerY,
        data: sample.data
      }, brightness, zoom);
      if (this.loupeEnabled() && this.loupeSample() === sample) {
        this.hdrLoupeActive.set(this.loupeRendererMode() === 'webgpu');
      }
    } catch (error) {
      this.fallbackLoupeToCss(error, 'HDR WebGPU loupe render failed; switching to CSS (SDR) mode.');
    }
  };

  /** Render the sampled FP16/scRGB pixel through the same extended-range WebGPU path as the HDR loupe. */
  private readonly renderHdrColorSwatch = async (sample: NonNullable<ReturnType<typeof this.loupeSample>>): Promise<void> => {
    const request = ++this.hdrSwatchRenderRequest;
    try {
      // Wait until Angular has attached and laid out the HDR swatch canvas.
      // The sidebar can be transitioning between tabs when a sample arrives;
      // rendering into a zero-sized/hidden canvas leaves the HDR patch blank.
      await new Promise<void>(resolve => requestAnimationFrame(() =>
        requestAnimationFrame(() => resolve())
      ));
      if (request !== this.hdrSwatchRenderRequest || this.loupeSample() !== sample) return;
      const canvas = Array.from(this.document.querySelectorAll<HTMLCanvasElement>('.loupe-hdr-swatch-canvas'))
        .find(candidate => candidate.getClientRects().length > 0 && candidate.parentElement?.clientWidth && candidate.parentElement?.clientHeight);
      if (!canvas) return;
      // Match the loupe's 0.4 HDR brightness correction; otherwise this
      // small patch is substantially brighter than the corrected magnifier.
      const x = Math.max(0, Math.min(sample.regionWidth - 1, Math.round(sample.centerX)));
      const y = Math.max(0, Math.min(sample.regionHeight - 1, Math.round(sample.centerY)));
      const offset = (y * sample.regionWidth + x) * 4;
      // Pass exactly the sampled FP16 pixel. Rendering the surrounding sample
      // region made the swatch blend several neighboring colors.
      await this.hdrSwatchRenderer.render(canvas, {
        width: 1,
        height: 1,
        centerX: 0,
        centerY: 0,
        data: sample.data.slice(offset, offset + 4)
      }, 1, 1);
      // A newer sample may have arrived while WebGPU initialized/rendered.
      // Never leave an obsolete frame as the apparent current pixel color.
      if (request !== this.hdrSwatchRenderRequest || this.loupeSample() !== sample) return;
    } catch (error) {
      console.warn('HDR pixel swatch WebGPU render failed:', error);
    }
  };

  /** Reset the loupe magnification to exactly 1× (displayed as loupePixelSize × 2). */
  protected readonly resetLoupeZoom = () => {
    this.loupeSlider.setValue(0.5);
    const mouse = this.lastMousePosition();
    if (this.loupeEnabled() && mouse) {
      this.sampleLoupeAtPosition({ screenX: mouse.screenX, screenY: mouse.screenY }, true);
    }
  };

  protected readonly setLoupeSize = (value: string | number) => {
    this.loupeSizeScale.set(Math.max(0.5, Math.min(1.2, Number(value))));
    const mouse = this.lastMousePosition();
    if (this.loupeEnabled() && mouse) {
      this.onLoupeMouseMove(new MouseEvent('mousemove', {
        clientX: mouse.clientX,
        clientY: mouse.clientY,
        screenX: mouse.screenX,
        screenY: mouse.screenY
      }), true);
    }
  };

  protected readonly adjustLoupeSize = (direction: 1 | -1) => {
    this.setLoupeSize(Number((this.loupeSizeScale() + direction * 0.1).toFixed(1)));
  };

  /** Return the displayed zoom factor for the current image location. */
  protected readonly getZoomFactor = (location: ImagePositioningResult | null | undefined): number => {
    const zoom = location?.zoom;
    if (zoom === 'fit') return (location?.fitZoom ?? 100) / 100;
    return typeof zoom === 'number' ? zoom : 1;
  };

  protected readonly adjustZoom = (direction: 1 | -1) => {
    this.imageLocation$
      .pipe(take(1))
      .subscribe(location => {
        const currentZoom = location.zoom === 'fit' ? location.fitZoom : this.zoomSlider.value;
        const zoomStep = Math.min(
          Math.max(
            this.zoomConfig.scroll.minStep,
            Math.round(currentZoom * this.zoomConfig.scroll.coefficient)
          ),
          this.zoomConfig.scroll.maxStep
        );
        const nextZoom = this.calculateWheelZoom(direction > 0 ? -1 : 1, currentZoom, zoomStep);
        this.zoomSlider.setValue(Math.max(this.zoomConfig.min, Math.min(this.zoomConfig.max, nextZoom)));
      });
  };

  protected readonly toggleExifInfo = (_path: string) => {
    const sections = { ...this.sidebarSections(), info: !this.sidebarSectionExpanded('info') };
    this.sidebarSections.set(sections);
    this.configuration.updateSystemConfig({ imageSidebarSections: sections, exifVisible: sections['info'] });
    this.exifVisible.set(sections['info']);
    this.exifState.set(sections['info'] ? this.imageTags() ?? false : false);
  };

  private readonly selectedImagePathForDebug = (): string => {
    // selectedImage$ is a stream; use the latest path cached by its subscription below.
    return this.debugSelectedImagePath;
  };

  private debugSelectedImagePath = 'unknown';

  protected readonly prevPhoto = () => this.viewNavigator.previous();

  protected readonly nextPhoto = () => this.viewNavigator.next();

  protected readonly copyPathStatus = signal('');

  protected readonly copyDestinationFolder = signal<string | null>(null);

  protected readonly copyPhotoStatus = signal('');

  protected readonly copyDestinationFileCount = signal<number | null>(null);

  protected readonly copyDestinationFolderSize = signal<number | null>(null);

  protected readonly sourceFileCount = signal<number | null>(null);

  protected readonly sourceFolderSize = signal<number | null>(null);

  protected readonly sourceFolderPath = signal<string | null>(null);

  private sourceFileCountFolder: string | null = null;

  protected readonly formatFolderSize = (bytes: number | null): string => {
    if (bytes === null) return '—';
    const units = ['KB', 'MB', 'GB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit++;
    }
    return `${value.toFixed(2)} ${units[unit]}`;
  };

  private readonly refreshSourceFileCount = async (imagePath: string, force = false): Promise<void> => {
    const desktop = this.desktop;
    if (!desktop) return;
    try {
      const folder = await desktop.FileSystem.dirname(imagePath);
      this.sourceFolderPath.set(folder);
      if (!force && folder === this.sourceFileCountFolder) return;
      this.sourceFileCountFolder = folder;
      const files = (await desktop.FileSystem.readDir(folder)).filter(file => !file.isDirectory);
      this.sourceFileCount.set(files.length);
      this.sourceFolderSize.set(files.reduce((total, file) => total + file.size, 0));
    } catch (error) {
      console.error('Failed to read source folder statistics', error);
      this.sourceFileCount.set(null);
      this.sourceFolderSize.set(null);
    }
  };

  private readonly refreshDestinationFileCount = async (folder: string): Promise<void> => {
    const desktop = this.desktop;
    if (!desktop) return;
    try {
      const files = (await desktop.FileSystem.readDir(folder)).filter(file => !file.isDirectory);
      this.copyDestinationFileCount.set(files.length);
      this.copyDestinationFolderSize.set(files.reduce((total, file) => total + file.size, 0));
    } catch (error) {
      console.error('Failed to read destination folder statistics', error);
      this.copyDestinationFileCount.set(null);
      this.copyDestinationFolderSize.set(null);
    }
  };

  protected readonly copyImagePath = async (): Promise<void> => {
    const image = await this.selectedImage$.pipe(take(1)).toPromise();
    if (!image) return;
    try {
      const normalizedPath = /^[a-zA-Z]:[\\/]/.test(image.path) || image.path.startsWith('\\\\')
        ? image.path.replace(/\//g, '\\').replace(/\\{2,}/g, '\\')
        : image.path;
      await this.document.defaultView?.navigator.clipboard.writeText(normalizedPath);
      this.copyPathStatus.set('Copied');
      this.document.defaultView?.setTimeout(() => this.copyPathStatus.set(''), 1800);
    } catch (error) {
      console.error('Failed to copy image path to clipboard', error);
      this.copyPathStatus.set('Copy failed');
      this.document.defaultView?.setTimeout(() => this.copyPathStatus.set(''), 2500);
    }
  };

  protected readonly selectCopyFolder = async (): Promise<void> => {
    const desktop = this.desktop;
    if (!desktop) return;
    const image = await this.selectedImage$.pipe(take(1)).toPromise();
    if (!image) return;
    const initialFolder = await desktop.FileSystem.dirname(image.path);
    const result = await desktop.Dialogs.openFolder(initialFolder);
    if (result.success) {
      this.copyDestinationFolder.set(result.data);
      this.copyPhotoStatus.set('');
      await this.refreshDestinationFileCount(result.data);
    }
  };

  protected readonly selectBestOfFolder = async (): Promise<void> => {
    const desktop = this.desktop;
    if (!desktop) return;
    const image = await this.selectedImage$.pipe(take(1)).toPromise();
    if (!image) return;
    try {
      const imageFolder = await desktop.FileSystem.dirname(image.path);
      const parentFolder = await desktop.FileSystem.dirname(imageFolder);
      const result = await desktop.FileSystem.readDirectories(parentFolder);
      if (!result.success) throw new Error(result.errorMessage);
      const bestOf = result.data.find(folder => folder.isDirectory && folder.name.toLowerCase() === 'bestof');
      if (!bestOf) {
        this.copyPhotoStatus.set('BestOf folder not found.');
        return;
      }

      // Never use the currently open source folder as its own copy destination.
      // Windows paths are case-insensitive and may use either slash style.
      const normalizeFolderPath = (path: string): string =>
        path.replace(/\\/g, '/').replace(/[\\/]+$/, '').toLocaleLowerCase();
      if (normalizeFolderPath(bestOf.path) === normalizeFolderPath(imageFolder)) {
        this.copyPhotoStatus.set('Cannot select BestOf: the current source folder is already the BestOf folder. Choose a different destination folder.');
        return;
      }

      this.copyDestinationFolder.set(bestOf.path);
      this.copyPhotoStatus.set('');
      await this.refreshDestinationFileCount(bestOf.path);
    } catch (error) {
      this.copyPhotoStatus.set(error instanceof Error ? error.message : String(error));
    }
  };

  protected readonly createBestOfFolder = async (): Promise<void> => {
    const desktop = this.desktop;
    if (!desktop) return;
    const image = await this.selectedImage$.pipe(take(1)).toPromise();
    if (!image) return;
    try {
      const imageFolder = await desktop.FileSystem.dirname(image.path);
      const parentFolder = await desktop.FileSystem.dirname(imageFolder);
      const bestOfPath = await desktop.FileSystem.join(parentFolder, 'BestOf');
      const directories = await desktop.FileSystem.readDirectories(parentFolder);
      if (!directories.success) throw new Error(directories.errorMessage);
      if (directories.data.some(folder => folder.isDirectory && folder.name.toLowerCase() === 'bestof')) {
        this.copyPhotoStatus.set('BestOf folder already exists. Use Select BestOf folder.');
        return;
      }
      ConfirmationDialogComponent.open(this.dialog, {
        title: 'Create BestOf folder?',
        description: `Create the folder "${bestOfPath}"? This will create an empty folder next to "${imageFolder}".`,
        confirmLabel: 'Create folder',
        defaultAction: 'cancel'
      }).pipe(take(1)).subscribe(async () => {
        const result = await desktop.FileSystem.createDirectory(bestOfPath);
        if (!result.success) {
          this.copyPhotoStatus.set(result.errorMessage);
          return;
        }
        this.copyDestinationFolder.set(bestOfPath);
        this.copyPhotoStatus.set('BestOf folder created.');
        await this.refreshDestinationFileCount(bestOfPath);
      });
    } catch (error) {
      this.copyPhotoStatus.set(error instanceof Error ? error.message : String(error));
    }
  };

  protected readonly copyPhoto = (): void => {
    const desktop = this.desktop;
    const destinationFolder = this.copyDestinationFolder();
    if (!desktop) return;
    if (!destinationFolder) {
      const message = 'Please select a destination folder before copying the image.';
      this.copyPhotoStatus.set(message);
      this.document.defaultView?.alert(message);
      return;
    }
    this.selectedImage$
      .pipe(take(1), filter(image => image !== null))
      .subscribe(async image => {
        try {
          const destinationFiles = await desktop.FileSystem.readDir(destinationFolder);
          const imageFileName = image.path.split(/[\\/]/).pop()?.toLocaleLowerCase() ?? '';
          const existingFile = destinationFiles.find(file =>
            !file.isDirectory && file.name.toLocaleLowerCase() === imageFileName
          );
          const targetExists = Boolean(existingFile);

          ConfirmationDialogComponent
            .open(this.dialog, {
              title: 'Copy image?',
              description: targetExists
                ? `The file "${existingFile?.name}" already exists in "${destinationFolder}". Copying is disabled to prevent overwriting it.`
                : `Copy "${image.path}" to "${destinationFolder}"?`,
              confirmLabel: 'Copy',
              defaultAction: 'confirm',
              warning: targetExists,
              confirmDisabled: targetExists
            })
            .pipe(take(1))
            .subscribe(async () => {
              const result = await desktop.FileSystem.copyFile(image.path, destinationFolder);
              if (!result.success) {
                this.copyDestinationFileCount.set(null);
                this.copyPhotoStatus.set(result.errorMessage);
                return;
              }

              this.copyPhotoStatus.set(`Copied to ${destinationFolder}`);
              await this.refreshDestinationFileCount(destinationFolder);
            });
        } catch (error) {
          this.copyPhotoStatus.set(error instanceof Error ? error.message : String(error));
        }
      });
  };

  protected readonly deletePhoto = async (): Promise<void> => {
    // In the Gallery tab, Delete applies to the explicitly marked thumbnail,
    // not to the image that happens to remain open in the viewer.
    const path = this.activeImageSidebarTab() === 'gallery'
      ? this.gallerySelectedFilePath()
      : this.selectedImageSignal()?.path ?? null;
    if (!path) return;
    const deleted = await this.imageFileActions.confirmAndDelete(path);
    if (deleted === null) return;
    if (!deleted) {
      this.document.defaultView?.alert('The file could not be deleted.');
      return;
    }
    await this.refreshSourceFileCount(path, true);
  };


  protected readonly onMouseWheel = (event: WheelEvent) => {
    event.preventDefault();
    // Ctrl+wheel is also an explicit image-zoom gesture. Keep it inside the
    // viewer so a mounted background Browse view cannot process the same event.
    if (event.ctrlKey) event.stopPropagation();

    if (this.loupeEnabled()) {
      if (event.deltaY !== 0) this.loupeSlider.setValue(Math.max(0.1, Math.min(64, Number((this.loupeSlider.value * (event.deltaY < 0 ? 1.25 : 0.8)).toFixed(2)))));
      return;
    }

    this.imageLocation$
      .pipe(take(1))
      .subscribe(location => {
        const currentZoom = location.zoom === 'fit' ? location.fitZoom : this.zoomSlider.value;

        const zoomStep = Math.min(
          Math.max(
            this.zoomConfig.scroll.minStep,
            Math.round(currentZoom * this.zoomConfig.scroll.coefficient)
          ),
          this.zoomConfig.scroll.maxStep
        );

        this.zoomSlider.setValue(this.calculateWheelZoom(event.deltaY, currentZoom, zoomStep));
      });
  };

  /* Misc */
  private readonly makeWindowTitle = (imagePath?: string): string => {
    return imagePath ?? '';
  };

  private readonly calculateWheelZoom = (deltaY: number, currentZoom: number, zoomStep: number): number => {
    if (deltaY < 0) {
      return Math.min(currentZoom + zoomStep, this.zoomConfig.max);
    }

    if (deltaY > 0) {
      return Math.max(currentZoom - zoomStep, this.zoomConfig.min);
    }

    return currentZoom;
  };

  protected readonly requiresConversion = (path: string): boolean =>
    ['jxr', 'avif', 'heif', 'heic', 'exr', 'hdr', 'tif', 'tiff'].includes(path.split('.').pop()?.toLowerCase() ?? '');

  protected readonly loadConversionDuration = async (path: string) => {
    const requestId = ++this.conversionRequestId;
    this.conversionDuration.set(null);
    if (!this.requiresConversion(path)) return;

    try {
      const response = await fetch('atom://app/conversion-time?image=' + encodeURIComponent(path));
      if (!response.ok || requestId !== this.conversionRequestId) return;
      const result = await response.json() as { durationMs: number | null; fromCache: boolean | null };
      if (requestId === this.conversionRequestId) this.fullSizeFromCache.set(result.fromCache);
      if (requestId === this.conversionRequestId && result.durationMs !== null && Number.isFinite(result.durationMs)) {
        this.conversionDuration.set(result.durationMs / 1000);
      }
    } catch {
      // Conversion timing is diagnostic only; an unavailable endpoint must not affect image viewing.
    }
  };

  protected readonly decoderForPath = (path: string): string => {
    const extension = path.split('.').pop()?.toLowerCase() ?? '';
    if (extension === 'jxr') return 'jpegxr + wasm-vips';
    if (extension === 'avif') return 'wasm-vips / libvips';
    if (extension === 'heif' || extension === 'heic') return 'libheif-js + wasm-vips';
    if (extension === 'exr') return 'exrs';
    if (extension === 'hdr' || extension === 'tif' || extension === 'tiff') return 'wasm-vips / libvips';
    return 'Chromium / Electron';
  };

  private readonly getBitDepth = (tags: ExifTags): string | null => {
    const bits = tags.BitsPerSample ?? tags.BitDepth;
    if (bits !== undefined) {
      return `${bits}-bit`;
    }

    if (tags.ImagePixelDepth !== undefined) {
      return tags.ImagePixelDepth;
    }

    // ExifTool does not consistently populate BitsPerSample/ImagePixelDepth
    // for OpenEXR. Inspect its channel/type metadata before falling back to
    // the format's supported sample types.
    const metadata = tags as Record<string, unknown>;
    const channelInfo = [
      metadata['Channels'],
      metadata['ChannelList'],
      metadata['PixelType'],
      metadata['DataType'],
      metadata['SampleFormat']
    ].filter(value => value !== undefined && value !== null).map(value =>
      Array.isArray(value) ? value.join(' ') : String(value)
    ).join(' ').toLowerCase();

    if (/\bhalf\b/.test(channelInfo)) {
      return '16-bit float (half)';
    }
    if (/\bfloat\b/.test(channelInfo)) {
      return '32-bit float';
    }
    if (/\buint\b|unsigned integer/.test(channelInfo)) {
      return '32-bit unsigned integer';
    }

    if (String(tags.FileType ?? '').toLowerCase() === 'exr' ||
        String(metadata['FileTypeExtension'] ?? '').toLowerCase() === 'exr') {
      return 'Variable: 16-bit half / 32-bit float per channel';
    }

    return null;
  };

  private readonly loadHistogram = (path: string) => {
    if (this.histogramUsesCapturePreview()) return;
    const requestId = ++this.histogramRequestId;
    this.histogramData.set(null);
    this.histogramError.set(false);
    this.histogramErrorMessage.set('Histogram could not be calculated.');
    this.histogramLoading.set(true);

    this.histogram.calculate(path)
      .then(result => {
        if (requestId !== this.histogramRequestId) {
          return;
        }

        if (result.success) {
          this.histogramData.set(result.data);
        } else {
          this.histogramErrorMessage.set(result.errorMessage);
          this.histogramError.set(true);
        }
      })
      .catch(error => {
        if (requestId === this.histogramRequestId) {
          this.histogramErrorMessage.set(error instanceof Error ? error.message : String(error));
          this.histogramError.set(true);
        }
      })
      .finally(() => {
        if (requestId === this.histogramRequestId) {
          this.histogramLoading.set(false);
        }
      });
  };

  private readonly copyLoupeValuesToClipboard = async (): Promise<void> => {
    const main = this.loupeHdrRgb();
    const capture = this.loupeCaptureRgb();
    const difference = this.loupeRgbDifference();
    const point = this.loupeSourcePoint();
    const dimensions = this.imageDimensions();
    const x = Math.max(0, Math.min(Math.max(0, dimensions.width - 1), Math.floor(point.x)));
    const y = Math.max(0, Math.min(Math.max(0, dimensions.height - 1), Math.floor(point.y)));
    const fmt = (value: number | null | undefined): string =>
      value === null || value === undefined || !Number.isFinite(value) ? '' : value.toFixed(6);
    const fields = [
      `x=${x}`,
      `y=${y}`,
      `main_scRGB_R=${fmt(main?.r)}`,
      `main_scRGB_G=${fmt(main?.g)}`,
      `main_scRGB_B=${fmt(main?.b)}`,
      `main_hex_R=${main?.rHex ?? ''}`,
      `main_hex_G=${main?.gHex ?? ''}`,
      `main_hex_B=${main?.bHex ?? ''}`,
      `capture_scRGB_R_x0.5=${fmt(capture ? capture.r * 0.5 : null)}`,
      `capture_scRGB_G_x0.5=${fmt(capture ? capture.g * 0.5 : null)}`,
      `capture_scRGB_B_x0.5=${fmt(capture ? capture.b * 0.5 : null)}`,
      `capture_hex_R=${capture?.rHex ?? ''}`,
      `capture_hex_G=${capture?.gHex ?? ''}`,
      `capture_hex_B=${capture?.bHex ?? ''}`,
      `delta_R=${fmt(difference?.r.delta)}`,
      `delta_G=${fmt(difference?.g.delta)}`,
      `delta_B=${fmt(difference?.b.delta)}`,
      `delta_percent_R=${fmt(difference?.r.percent)}`,
      `delta_percent_G=${fmt(difference?.g.percent)}`,
      `delta_percent_B=${fmt(difference?.b.percent)}`
    ];
    try {
      await this.document.defaultView?.navigator.clipboard.writeText(fields.join('\\t'));
    } catch (error) {
      console.error('Could not copy loupe pixel values to clipboard:', error);
    }
  };

  private readonly trackKeyboard = () => {
    // Handle Escape in the capture phase so Electron/browser fullscreen
    // handling never sees it while a modal dialog or copy status is active.
    // Close the topmost CDK dialog directly; preventDefault alone can cause
    // the CDK keyboard dispatcher to ignore the same event.
    fromEvent<KeyboardEvent>(this.document, 'keydown', { capture: true })
      .pipe(takeUntilDestroyed())
      .subscribe(event => {
        if (event.key !== 'Escape') return;
        const dialogs = this.dialog.openDialogs;
        const topmostDialog = dialogs.length ? dialogs[dialogs.length - 1] : null;
        const hasDialog = !!topmostDialog
          || !!this.document.querySelector('.cdk-overlay-pane [role="dialog"], [role="dialog"]');
        const hasCopyStatus = !!this.copyPhotoStatus();
        if (!hasDialog && !hasCopyStatus) return;

        event.preventDefault();
        this.escapePressedWhileDialogOpen = true;
        if (topmostDialog) {
          event.stopImmediatePropagation();
          topmostDialog.close();
          return;
        }

        if (!hasDialog && hasCopyStatus) {
          event.stopImmediatePropagation();
          this.copyPhotoStatus.set('');
        }
      });

    // Capture Escape before the CDK dialog handles and closes the overlay.
    // The matching keyup must not also trigger the image-view back action.
    this.keyboard.keydown()
      .pipe(takeUntilDestroyed())
      .subscribe(event => {
        // Handle confirmation navigation in the document capture phase, before
        // the CDK overlay and any global image-navigation listeners process it.
        if (this.dialog.openDialogs.length > 0 &&
            (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
          const dialogHost = this.document.querySelector('ui-confirmation-dialog');
          const buttons = dialogHost?.querySelectorAll(
            'button:not(:disabled)'
          ) as NodeListOf<HTMLButtonElement> | undefined;

          if (buttons && buttons.length >= 2) {
            event.preventDefault();
            event.stopPropagation();

            const activeElement = this.document.activeElement;
            let activeIndex = -1;
            buttons.forEach((button, index) => {
              if (button === activeElement) activeIndex = index;
            });

            const direction = event.key === 'ArrowRight' ? 1 : -1;
            const nextIndex = activeIndex < 0
              ? (direction > 0 ? 0 : buttons.length - 1)
              : (activeIndex + direction + buttons.length) % buttons.length;
            buttons[nextIndex].focus();
            return;
          }
        }

        if (event.key === 'Escape') {
          if (this.dialog.openDialogs.length > 0) {
            // Prevent the browser/Electron fullscreen default action while
            // allowing the event to continue to the CDK overlay, which closes
            // the topmost dialog. The matching keyup must not trigger the
            // main-window Browse shortcut after the dialog closes.
            event.preventDefault();
            this.escapePressedWhileDialogOpen = true;
            return;
          }

          // Escape returns to Browse from every image-view sidebar tab,
          // including when the HEX table currently has keyboard focus.
          this.escapePressedWhileDialogOpen = false;
          event.preventDefault();
          event.stopPropagation();
          if (this.activeImageSidebarTab() !== 'gallery') {
            this.setActiveImageSidebarTab('gallery');
          }
          return;
        }

        const keydownTarget = event.target;
        if (keydownTarget instanceof HTMLElement && (
          keydownTarget.isContentEditable
          || keydownTarget.matches('input:not([type="checkbox"]):not([type="button"]):not([type="submit"]), textarea, select, [contenteditable="true"]')
          || !!keydownTarget.closest('.image-hex-table-scroll')
        )) return;

        if (this.isPointerOverLocationMap &&
            (event.key === 'ArrowLeft' || event.key === 'ArrowRight' ||
             event.key === 'ArrowUp' || event.key === 'ArrowDown' ||
             event.key === '+' || event.key === '=' || event.key === 'Add' ||
             event.key === '-' || event.key === '_' || event.key === 'Subtract')) {
          event.preventDefault();
        }
      });

    this.keyboard.keyup()
      .pipe(takeUntilDestroyed())
      .subscribe(event => {
        const target = event.target;
        if (event.key === 'Escape' && this.escapePressedWhileDialogOpen) {
          this.escapePressedWhileDialogOpen = false;
          return;
        }

        const isTextEntryTarget = target instanceof HTMLElement && (
          target.isContentEditable
          || target.matches('input:not([type="checkbox"]):not([type="button"]):not([type="submit"]), textarea, select, [contenteditable="true"]')
          || !!target.closest('.image-hex-table-scroll')
        );
        if (isTextEntryTarget) return;

        // Modal dialogs own keyboard interaction. In particular, left/right
        // must remain available to move between confirmation actions instead
        // of navigating to another image behind the dialog.
        if (this.dialog.openDialogs.length > 0) {
          return;
        }

        // Arrow keys pan the GPS map only while the pointer is over it.
        // Disable Leaflet's built-in keyboard handler and pan explicitly so
        // the same keys never trigger image navigation in this situation.
        if (this.isPointerOverLocationMap &&
            (event.key === 'ArrowLeft' || event.key === 'ArrowRight' ||
             event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          event.preventDefault();
          event.stopPropagation();
          const horizontal = event.key === 'ArrowLeft' ? -80 : event.key === 'ArrowRight' ? 80 : 0;
          const vertical = event.key === 'ArrowUp' ? -80 : event.key === 'ArrowDown' ? 80 : 0;
          this.locationMapInstance?.panBy([horizontal, vertical], { animate: false });
          return;
        }

        // While the pointer is over the GPS map, +/- control map zoom instead
        // of changing the displayed image size. Outside the map they retain
        // their normal image zoom behavior.
        if (this.isPointerOverLocationMap &&
            (event.key === '+' || event.key === '=' || event.key === 'Add' ||
             event.key === '-' || event.key === '_' || event.key === 'Subtract')) {
          event.preventDefault();
          event.stopPropagation();
          const zoomIn = event.key === '+' || event.key === '=' || event.key === 'Add';
          this.adjustLocationMapZoom(zoomIn ? 1 : -1);
          return;
        }

        // Browse owns arrow-key navigation while its Gallery tab is visible.
        // Do not let the ImageView keyup handler advance the image a second time.
        if (this.activeImageSidebarTab() === 'gallery' && (
          event.key === 'ArrowRight' || event.key === 'ArrowLeft' ||
          event.key === 'ArrowUp' || event.key === 'ArrowDown' ||
          event.key === 'PageDown' || event.key === 'PageUp' ||
          event.key === ' ' || event.key === 'Spacebar' || event.key === 'Space'
        )) return;

        // A single document keyup may reach multiple mounted image-view instances.
        // Handle it only once to prevent double navigation and a doubled position change.
        const isImageNavigationKey =
          event.key === ' ' || event.key === 'Spacebar' || event.key === 'Space' ||
          event.key === 'ArrowRight' || event.key === 'ArrowLeft' ||
          event.key === 'PageDown' || event.key === 'PageUp';
        if (isImageNavigationKey) {
          if (handledImageNavigationKeyEvents.has(event)) return;
          handledImageNavigationKeyEvents.add(event);
        }

        // Image navigation keys work independently of focus, except while
        // the user is editing text or interacting with a form control.
        if (event.key === ' ' || event.key === 'Spacebar' || event.key === 'Space' ||
            event.key === 'ArrowRight' || event.key === 'PageDown') {
          event.preventDefault();
          this.traceDebugSwitching(`key ${event.key}`);
          this.hasNext$
            .pipe(take(1), filter(flag => flag))
            .subscribe(() => this.nextPhoto());
          return;
        }

        if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
          event.preventDefault();
          this.traceDebugSwitching(`key ${event.key}`);
          this.hasPrevious$
            .pipe(take(1), filter(flag => flag))
            .subscribe(() => this.prevPhoto());
          return;
        }

        if ((event.shiftKey && event.key !== '+' && event.key !== '_') || event.ctrlKey || event.altKey || event.metaKey) {
          return;
        }
        // Keep keyboard zoom shortcuts wired to the same actions as both sets of
        // on-screen zoom buttons. '+' may arrive as '=' on some keyboard layouts.
        if (event.key === '+' || event.key === '=' || event.key === 'Add') {
          event.preventDefault();
          this.zoomIn();
          return;
        }
        if (event.key === '-' || event.key === '_' || event.key === 'Subtract') {
          event.preventDefault();
          this.zoomOut();
          return;
        }

        if (event.key === 'v' || event.key === 'V') {
          this.cycleComparisonMode();
          return;
        }

        if (target instanceof HTMLSelectElement) {
          return;
        }

        if (event.key === 'F8') {
          event.preventDefault();
          this.copyPhoto();
          return;
        }

        if (event.key === 'i' || event.key === 'I') {
          event.preventDefault();
          this.loupeRgbExpanded.set(!this.loupeRgbExpanded());
          return;
        }

        if (event.key === 'm' || event.key === 'M') {
          event.preventDefault();
          // Toggle the actual loupe state, not just the sidebar section state.
          // These can diverge after restoring persisted sidebar preferences.
          const enabled = !this.loupeEnabled();
          const sections = { ...this.sidebarSections(), loupe: enabled };
          this.sidebarSections.set(sections);
          this.configuration.updateSystemConfig({ imageSidebarSections: sections });
          void this.toggleLoupe(enabled);
          return;
        }

            switch (event.key.toLowerCase()) {
          case 'h':
            this.toggleHistogram();
            break;



          case 'delete':
            event.preventDefault();
            this.deletePhoto();
            break;

          case 'f':
          case 'F':
          case 'F11':
            this.toggleFullScreen().then();
            break;
        }
      });
  };
}
