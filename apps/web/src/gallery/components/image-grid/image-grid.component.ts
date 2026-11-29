import { CdkMenu, CdkMenuItem, CdkMenuTrigger } from '@angular/cdk/menu';
import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, DestroyRef, effect, ElementRef, inject, input, output, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { distinctUntilChanged, fromEvent, map } from 'rxjs';
import {
  ActionButtonComponent,
  IconComponent,
  PopupMenuComponent,
  StopPropagation,
  TextComponent,
  TitleComponent,
  ToolbarComponent, ButtonTooltipDirective} from '@light-matter/ui';
import { CacheDirectoryStats, ExifTags, formatOsDateTime as formatSystemDateTime } from 'internal-api';
import {
  allSortDirections,
  allSortTypes,
  allThumbnailSizes,
  defaultThumbnailSize,
  FileInfo,
  SortDirection,
  SortType,
  ThumbnailSize
} from 'internal-api';
import { ImagesComponent } from '../images/images.component';
import { ExifService } from '../../../ipc/exif';
import { CacheManager } from '../../../ipc/cache-manager';
import { ProcessManager } from '../../../ipc/process-manager';
import { GalleryCacheBuild } from '../../services/gallery-cache-build/gallery-cache-build';
import { imageDynamicRange } from '../../../viewer/utils/image-dynamic-range';
import { GalleryViewMode } from '../images/images.component.types';
import { GalleryState } from '../../services/gallery-state/gallery-state';
import { formatNumber } from '../../../ui/utils/format-number';

@Component({
  selector: 'app-image-grid',
  imports: [
    ImagesComponent,
    ToolbarComponent,
    TitleComponent,
    ActionButtonComponent,
    IconComponent,
    StopPropagation,
    CdkMenuTrigger,
    CdkMenu,
    CdkMenuItem,
    PopupMenuComponent,
    TextComponent,
    ReactiveFormsModule,
    ButtonTooltipDirective
  ],
  templateUrl: './image-grid.component.html',
  styleUrl: './image-grid.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class ImageGridComponent {
  /* Inputs */
  readonly images = input.required<FileInfo[] | null>();

  readonly selectedImagePath = input<string | null>(null);

  readonly selectedLocation = input.required<string | null>();

  readonly hoveredFolderPath = input<string | null>(null);
  readonly alwaysShowStatusBar = input(false);

  readonly sortBy = input<SortType>(allSortTypes[0]);

  readonly sortDirection = input<SortDirection>(allSortDirections[0]);

  readonly thumbSize = input<ThumbnailSize>(defaultThumbnailSize);

  private readonly document = inject(DOCUMENT);

  private readonly readStoredViewMode = (): GalleryViewMode => {
    try {
      const stored = this.document.defaultView?.localStorage.getItem('galleryViewMode');
      return stored === 'tiles' || stored === 'details' || stored === 'details-no-thumbnails' ? stored : 'thumbnails';
    } catch { return 'thumbnails'; }
  };

  private readonly readStoredDetailFontSize = (): number => {
    try {
      const stored = Number(this.document.defaultView?.localStorage.getItem('galleryDetailFontSize'));
      return Number.isFinite(stored) && stored >= 10 && stored <= 24 ? Math.round(stored) : 12;
    } catch { return 12; }
  };

  readonly formatNumber = formatNumber;
  readonly viewMode = signal<GalleryViewMode>(this.readStoredViewMode());
  readonly detailScrollTop = signal(0);
  readonly detailViewportHeight = signal(1200);
  readonly detailHeaderHeight = signal(0);
  readonly detailFirstVisibleIndex = signal(0);
  readonly thumbnailColumns = signal(1);
  readonly thumbnailRowHeight = signal(160);
  private thumbnailGeometryInitialized = false;

  private readonly updateThumbnailGridGeometry = (viewport: HTMLElement): void => {
    const grid = viewport.querySelector<HTMLElement>('.images');
    const tiles = Array.from(viewport.querySelectorAll<HTMLElement>('.images > app-thumbnail'));
    const first = tiles[0];
    if (!first) return;
    // offsetTop is relative to each tile's offsetParent and becomes unreliable
    // when the gallery is grouped by date/month. Use viewport coordinates so
    // tiles in the same visual row are counted together across all groups.
    const firstTop = first.getBoundingClientRect().top;
    const sameRowTolerance = 1;
    // Measure within the first flex container only. Group headers and gaps
    // between month containers must not be mistaken for a thumbnail row.
    const firstContainerItems = Array.from(
      first.parentElement?.querySelectorAll<HTMLElement>(':scope > app-thumbnail, :scope > .gallery-window-leading-spacer') ?? []
    );
    // Count invisible leading cells too: they occupy real flex columns even
    // though they do not represent selectable files.
    const rowItems = firstContainerItems.length > 0 ? firstContainerItems : tiles;
    const nextRow = rowItems.find(item => item.getBoundingClientRect().top > firstTop + sameRowTolerance);
    const styles = this.document.defaultView?.getComputedStyle(grid ?? first);
    const rowGap = Number.parseFloat(styles?.rowGap ?? '') || 0;
    const measuredHeight = first.getBoundingClientRect().height;
    const rowHeight = nextRow
      ? nextRow.getBoundingClientRect().top - firstTop
      : measuredHeight + rowGap;
    const columns = Math.max(1, rowItems.filter(item =>
      Math.abs(item.getBoundingClientRect().top - firstTop) <= sameRowTolerance
    ).length);
    const nextRowHeight = Math.max(1, rowHeight);
    const previousColumns = Math.max(1, this.thumbnailColumns());
    const previousRowHeight = Math.max(1, this.thumbnailRowHeight());
    const geometryChanged = previousColumns !== columns || Math.abs(previousRowHeight - nextRowHeight) > 0.5;

    if (this.thumbnailGeometryInitialized && geometryChanged && viewport.scrollTop > 0) {
      // Keep the first image row anchored when the viewport width or thumbnail
      // size changes the number or height of grid rows.
      const previousRowPosition = viewport.scrollTop / previousRowHeight;
      const previousImageIndex = Math.floor(previousRowPosition) * previousColumns;
      const nextRowPosition = previousImageIndex / columns + (previousRowPosition % 1);
      const nextScrollTop = Math.max(0, nextRowPosition * nextRowHeight);
      viewport.scrollTop = nextScrollTop;
      this.detailScrollTop.set(nextScrollTop);
    }

    if (this.thumbnailColumns() !== columns) this.thumbnailColumns.set(columns);
    if (Math.abs(this.thumbnailRowHeight() - nextRowHeight) > 0.5) this.thumbnailRowHeight.set(nextRowHeight);
    this.thumbnailGeometryInitialized = true;
  };

  protected readonly onGalleryScroll = (event: Event): void => {
    const viewport = event.currentTarget as HTMLElement;
    const header = viewport.querySelector<HTMLElement>('.detail-native-table thead');
    if (event.isTrusted) {
      const location = this.selectedLocation();
      const selectedPath = this.selectedImagePath();
      if (location && selectedPath) {
        this.userScrolledSelectionScope = JSON.stringify([location, selectedPath, this.viewMode()]);
      }
    }
    this.detailScrollTop.set(viewport.scrollTop);
    this.detailViewportHeight.set(viewport.clientHeight);
    this.detailHeaderHeight.set(header?.getBoundingClientRect().height ?? 0);

    const images = this.images() ?? [];
    const windowStart = this.galleryState.galleryWindowStart();
    const viewMode = this.viewMode();

    if (viewMode === 'details' || viewMode === 'details-no-thumbnails') {
      const table = viewport.querySelector<HTMLElement>('.detail-native-table');
      const rows = Array.from(viewport.querySelectorAll<HTMLElement>(
        '.detail-native-table tbody tr.detail-virtual-row'
      ));
      const viewportRect = viewport.getBoundingClientRect();
      const visibleTop = Math.max(
        viewportRect.top,
        header?.getBoundingClientRect().bottom ?? viewportRect.top
      );
      const visibleRows = rows.filter(row => {
        const rect = row.getBoundingClientRect();
        return rect.bottom > visibleTop && rect.top < viewportRect.bottom;
      });

      // Prefer the actual global row marker when a row intersects the viewport.
      // If the virtual window temporarily leaves a gap during replacement,
      // derive the requested row from the scroll offset instead of freezing
      // the virtual index and leaving the table blank.
      let firstVisibleIndex = visibleRows.length
        ? Number(visibleRows[0].dataset['globalIndex'])
        : Number.NaN;
      let lastVisibleIndex = visibleRows.length
        ? Number(visibleRows[visibleRows.length - 1].dataset['globalIndex'])
        : Number.NaN;

      if (!Number.isFinite(firstVisibleIndex) || !Number.isFinite(lastVisibleIndex)) {
        const tableTop = table
          ? table.getBoundingClientRect().top - viewportRect.top + viewport.scrollTop
          : 0;
        const headerHeight = header?.getBoundingClientRect().height ?? 0;
        const firstRowHeight = rows[0]?.getBoundingClientRect().height ?? 0;
        const secondRowTop = rows[1]?.getBoundingClientRect().top;
        const computedRowHeight = Number.parseFloat(
          table ? this.document.defaultView?.getComputedStyle(table).getPropertyValue('--detail-row-height') ?? '' : ''
        );
        const rowPitch = Math.max(1,
          secondRowTop !== undefined && rows[0]
            ? secondRowTop - rows[0].getBoundingClientRect().top
            : firstRowHeight || computedRowHeight || 36
        );
        firstVisibleIndex = Math.max(0, Math.floor(
          (viewport.scrollTop - tableTop - headerHeight) / rowPitch
        ));
        const visibleCount = Math.max(1, Math.ceil(
          Math.max(0, viewport.clientHeight - headerHeight) / rowPitch
        ));
        lastVisibleIndex = firstVisibleIndex + visibleCount - 1;
      }

      if (!Number.isFinite(firstVisibleIndex) || !Number.isFinite(lastVisibleIndex)) return;
      this.detailFirstVisibleIndex.set(Math.max(0, firstVisibleIndex));

      const hasMoreAfterWindow = !this.galleryState.totalFileCountKnown()
        || windowStart + images.length < this.galleryState.totalFileCount();
      const threshold = Math.max(40, Math.floor(images.length * 0.2));
      const nearWindowStart = windowStart > 0
        && firstVisibleIndex < windowStart + threshold;
      const nearWindowEnd = hasMoreAfterWindow
        && lastVisibleIndex >= windowStart + images.length - threshold;
      if (nearWindowStart || nearWindowEnd) {
        const anchorIndex = nearWindowEnd ? lastVisibleIndex : firstVisibleIndex;
        // Keep the viewport close to the beginning of the replacement window.
        // Centering the anchor can put it near the end of the new virtual slice
        // and make the list jump when the bounded page is replaced.
        const desiredStart = Math.max(0, anchorIndex - threshold);
        if (desiredStart !== windowStart) this.galleryState.loadGalleryWindow(desiredStart);
      }
      return;
    }

    this.updateThumbnailGridGeometry(viewport);
    const rowHeight = Math.max(1, this.thumbnailRowHeight());
    const columns = Math.max(1, this.thumbnailColumns());
    const firstVisibleIndex = Math.max(0, Math.floor(viewport.scrollTop / rowHeight) * columns);
    const visibleRows = Math.max(1, Math.ceil(viewport.clientHeight / rowHeight));
    const visibleEndIndex = firstVisibleIndex + visibleRows * columns;
    const windowEnd = windowStart + images.length;
    const prefetchItems = Math.min(Math.floor(images.length / 4), columns * 4);
    const nearWindowStart = firstVisibleIndex < windowStart + prefetchItems;
    const nearWindowEnd = visibleEndIndex > windowEnd - prefetchItems;

    if (nearWindowStart || nearWindowEnd) {
      // Keep the viewport's absolute scrollTop unchanged. Move the bounded
      // 250-file window around the visible global range, not around a local
      // index within the currently loaded page.
      const spareItems = Math.max(0, this.galleryState.galleryWindowSize - visibleRows * columns);
      const desiredStart = Math.max(0, firstVisibleIndex - Math.floor(spareItems / 2));
      const alignedStart = Math.floor(desiredStart / columns) * columns;
      if (alignedStart !== windowStart) this.galleryState.loadGalleryWindow(alignedStart);
    }
  };

  protected readonly setViewMode = (mode: GalleryViewMode): void => {
    // A view-mode change does not change the folder query. Keep the currently
    // loaded file window and scroll position; the selected file is already in
    // that window when changing from another view.
    this.viewMode.set(mode);
    try { this.document.defaultView?.localStorage.setItem('galleryViewMode', mode); }
    catch { /* Keep the selected view for the current session. */ }
  };

  /* Outputs */
  readonly selected = output<FileInfo>();
  readonly openRequested = output<FileInfo>();
  readonly selectedImagePathChanged = output<string | null>();
  readonly folderRefreshRequested = output<string>();

  readonly sortByChanged = output<SortType>();

  readonly sortDirChanged = output<SortDirection>();

  readonly hoveredImage = signal<FileInfo | null>(null);

  readonly hoveredTags = signal<ExifTags | null>(null);
  readonly hoveredDimensions = signal<{ width: number | null; height: number | null } | null>(null);

  readonly hoverDimensionsText = computed(() => {
    const dimensions = this.hoveredDimensions();
    const width = dimensions?.width;
    const height = dimensions?.height;
    return width !== null && width !== undefined && height !== null && height !== undefined
      && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
      ? `${this.formatPixelDimension(width)} × ${this.formatPixelDimension(height)}`
      : '—';
  });

  readonly hoverStatusText = computed(() => {
    const image = this.hoveredImage();
    if (!image) return '';
    const tags = this.hoveredTags();
    const date = image.modifiedAt ?? image.createdAt;
    const modified = Number.isFinite(date) ? this.formatOsDateTime(date) : '';
    const size = this.formatFileSize(image.size);
    const bits = tags?.BitsPerSample ?? tags?.BitDepth ?? tags?.ImagePixelDepth ?? null;
    const range = imageDynamicRange(image.path, tags, bits === null ? null : `${bits}-bit`);
    const latitude = tags?.GPSLatitude;
    const longitude = tags?.GPSLongitude;
    const gps = latitude !== undefined && longitude !== undefined
      ? `GPS: ${String(latitude)}${tags?.GPSLatitudeRef ? ` ${String(tags.GPSLatitudeRef)}` : ''}, ${String(longitude)}${tags?.GPSLongitudeRef ? ` ${String(tags.GPSLongitudeRef)}` : ''}`
      : '';
    const locationTags = tags as Record<string, unknown> | null;
    const locationParts = [
      locationTags?.['Sublocation'],
      locationTags?.['Sub-location'],
      locationTags?.['Location'],
      locationTags?.['City'],
      locationTags?.['State'],
      locationTags?.['Country']
    ]
      .filter(value => value !== undefined && value !== null && String(value).trim() !== '')
      .map(value => String(value).trim());
    const location = locationParts.length ? `Location: ${[...new Set(locationParts)].join(', ')}` : '';
    return [image.path, modified, size, range, gps, location].filter(Boolean).join('  ·  ');
  });

  protected readonly formatOsDateTime = (value: number | Date): string => formatSystemDateTime(value);

  private readonly formatFileSize = (bytes: number): string => {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return `${value.toFixed(1)} ${units[unit]}`;
  };

  protected readonly imageDynamicRange = imageDynamicRange;

  protected readonly formatPixelDimension = (value: unknown): string => {
    if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value).toString();
    const text = String(value ?? '').trim();
    // EXIF values may already contain locale-style grouping (for example "3,840").
    const normalized = /^\d{1,3}(?:,\d{3})+$/.test(text) ? text.replace(/,/g, '') : text;
    const numeric = Number(normalized);
    return Number.isFinite(numeric) ? Math.trunc(numeric).toString() : text;
  };


  private readonly exif = inject(ExifService);

  private readonly cacheManager = inject(CacheManager);
  private readonly galleryState = inject(GalleryState);
  readonly galleryWindowStart = this.galleryState.galleryWindowStart;
  readonly totalFileCount = this.galleryState.totalFileCount;
  readonly totalFileCountKnown = this.galleryState.totalFileCountKnown;
  readonly unfilteredFileCount = this.galleryState.unfilteredFileCount;
  readonly includeUnsupportedFiles = toSignal(this.galleryState.includeUnsupportedFiles(), { initialValue: false });
  readonly dataSource = toSignal(this.galleryState.dataSource(), { initialValue: 'filesystem' as 'filesystem' | 'database' });
  readonly galleryLoading = toSignal(this.galleryState.galleryLoading(), { initialValue: false });
  readonly galleryRefreshing = toSignal(this.galleryState.galleryRefreshing(), { initialValue: false });
  readonly includeFilesRecursive = toSignal(this.galleryState.includeFilesRecursive(), { initialValue: false });

  protected readonly setDataSource = (value: string): void => {
    if (value === 'filesystem' || value === 'database') this.galleryState.setDataSource(value);
  };

  protected readonly setIncludeUnsupportedFiles = (value: boolean): void => {
    this.galleryState.setIncludeUnsupportedFiles(value);
  };

  protected readonly setIncludeFilesRecursive = (value: boolean): void => {
    this.galleryState.setIncludeFilesRecursive(value);
  };
  private readonly processManager = inject(ProcessManager);

  readonly cacheStats = signal<CacheDirectoryStats>({ total: 0, thumbnails: 0, fullSizeConversions: 0, fullSizeConversionTotal: 0, gps: 0, hdr: 0, location: 0, thumbnailPaths: [], fullSizePaths: [] });
  readonly cacheStatsLoaded = signal(false);

  readonly refreshCurrentDirectory = (): void => {
    void this.imagesComponent()?.refreshCurrentDirectory();
  };


  private cacheStatsRequest = 0;
  private cachePathUpdateRevision = 0;
  private cacheStatsFolder: string | null = null;
  private cacheStatsScope = '';
  private cacheStatsScanActive = false;
  private cacheStatsScanComplete = false;
  private lastCacheRevision: number | null = null;

  private readonly resetDirectoryCacheStats = (): void => {
    this.cacheStatsLoaded.set(false);
    this.cacheStatsRequest++;
    this.cacheStatsScanActive = false;
    this.cacheStatsScanComplete = false;
  };

  readonly refreshDirectoryCacheStats = async (): Promise<void> => {
    const folder = this.selectedLocation();
    const recursive = this.dataSource() === 'database' && this.includeFilesRecursive();
    const scope = [folder ?? '', this.dataSource(), this.includeUnsupportedFiles(), recursive,
      this.nameFilterActive(), this.nameFilter()].join('|');
    if (this.cacheStatsFolder !== folder || this.cacheStatsScope !== scope) {
      this.resetDirectoryCacheStats();
    }
    this.cacheStatsFolder = folder;
    this.cacheStatsScope = scope;

    if (!folder || this.galleryLoading() || this.cacheStatsScanActive || this.cacheStatsScanComplete) return;
    const request = ++this.cacheStatsRequest;
    const pathUpdateRevision = this.cachePathUpdateRevision;
    this.cacheStatsScanActive = true;
    try {
      // Cache counters are secondary UI metadata. Let Electron finish showing
      // the initial window before running this synchronous SQLite aggregation
      // in the main process.
      await new Promise<void>(resolve => setTimeout(resolve, 2000));
      if (request !== this.cacheStatsRequest || pathUpdateRevision !== this.cachePathUpdateRevision) return;
      const stats = await this.cacheManager.getGalleryCacheStats(
        folder, recursive, this.includeUnsupportedFiles(),
        this.nameFilterActive() ? this.nameFilter() : '', 'ImageGrid.refreshDirectoryCacheStats'
      );
      if (request !== this.cacheStatsRequest) return;
      if (pathUpdateRevision !== this.cachePathUpdateRevision) {
        this.resetDirectoryCacheStats();
        void this.refreshDirectoryCacheStats();
        return;
      }
      this.cacheStats.set(stats);
      this.cacheStatsLoaded.set(true);
      this.cacheStatsScanComplete = true;
    } catch (error) {
      console.error('Failed to refresh gallery cache statistics', error);
    } finally {
      if (request === this.cacheStatsRequest) this.cacheStatsScanActive = false;
    }
  };

  readonly onCacheUpdated = (sourceName: string): void => {
    if (sourceName) {
      // Thumbnail completion events are not database mutations. The cache
      // manager's revision signal below is the authoritative invalidation
      // trigger for actual cache writes.
      return;
    }
    this.cachePathUpdateRevision++;
    this.resetDirectoryCacheStats();
    void this.refreshDirectoryCacheStats();
  };



  private readonly destroyRef = inject(DestroyRef);

  readonly detailFontSize = signal(this.readStoredDetailFontSize());
  readonly nameFilter = signal('');
  readonly nameFilterActive = signal(false);
  protected readonly detailFontSizeSlider = new FormControl(this.detailFontSize(), { nonNullable: true });
  protected readonly detailFontSizeMin = 10;
  protected readonly detailFontSizeMax = 24;

  private hoverClearTimer: ReturnType<typeof setTimeout> | null = null;

  /* State */
  private readonly scrollBox = viewChild<ElementRef<HTMLDivElement>>('scrollBox');

  private readonly imagesComponent = viewChild(ImagesComponent);
  readonly filteredRowColor = computed(() => this.imagesComponent()?.detailPreferenceValues().filteredRow ?? '#e8f1fb');

  private readonly galleryCacheBuild = inject(GalleryCacheBuild);

  readonly cacheRunActive = computed(() => this.galleryCacheBuild.cacheRunActive() || (this.imagesComponent()?.cacheRunActive() ?? false));
  readonly cacheRunProgress = computed(() => this.imagesComponent()?.cacheRunActive() ? this.imagesComponent()!.cacheRunProgress() : this.galleryCacheBuild.cacheRunProgress());
  readonly cacheRunCurrentOperation = computed(() => this.imagesComponent()?.cacheRunActive() ? this.imagesComponent()!.cacheRunCurrentOperation() : this.galleryCacheBuild.cacheRunCurrentOperation());
  readonly cacheRunDirectory = computed(() => this.galleryCacheBuild.cacheRunDirectory());

  readonly refreshGallery = (): void => {
    this.imagesComponent()?.refreshGallery();
  };

  protected readonly openDetailPreferences = (): void => {
    this.imagesComponent()?.openDetailPreferences();
  };

  readonly openSelectedFolderPath = async (): Promise<void> => {
    const folder = this.selectedLocation()?.trim();
    if (!folder) return;
    const error = await this.processManager.openPath(folder);
    if (error) this.document.defaultView?.alert(error);
  };

  readonly copySelectedFolderPath = async (): Promise<void> => {
    const folder = this.selectedLocation()?.trim();
    if (!folder) return;
    try {
      await navigator.clipboard.writeText(folder);
    } catch (error) {
      console.error('Could not copy selected folder path:', error);
    }
  };

  readonly cacheAllImages = async (directory: string, importGpx: boolean): Promise<void> => {
    const images = this.imagesComponent();
    if (images) await images.cacheAllImages(directory, importGpx);
  };

  readonly cacheAllImagesRecursive = (directory: string, importGpx: boolean): void => {
    void this.imagesComponent()?.cacheAllImagesRecursive(directory, importGpx);
  };

  readonly refreshDetailCacheStatus = (): void => {
    if (this.viewMode() === 'details') this.imagesComponent()?.refreshGallery();
    void this.refreshDirectoryCacheStats();
  };

  readonly onThumbnailHovered = async (image: FileInfo | null) => {
    if (image === null) {
      if (this.hoverClearTimer !== null) {
        clearTimeout(this.hoverClearTimer);
      }

      this.hoverClearTimer = setTimeout(() => {
        this.hoverClearTimer = null;
        this.hoveredImage.set(null);
        this.hoveredTags.set(null);
        this.hoveredDimensions.set(null);
      }, 120);
      return;
    }

    if (this.hoverClearTimer !== null) {
      clearTimeout(this.hoverClearTimer);
      this.hoverClearTimer = null;
    }

    if (this.hoveredImage()?.path === image.path) {
      return;
    }

    this.hoveredImage.set(image);
    this.hoveredTags.set(null);
    // Keep the previous fixed-slot value until the next database lookup
    // completes. Clearing it here makes the status row briefly collapse
    // visually while the pointer moves between detail rows.

    const currentPath = image.path;
    void this.cacheManager.getPhotoDimensions(currentPath).then(dimensions => {
      if (this.hoveredImage()?.path === currentPath) this.hoveredDimensions.set(dimensions);
    }).catch(error => {
      console.warn('Could not read photo dimensions from the cache database:', currentPath, error);
    });
    const result = await this.exif.read(currentPath);

    if (this.hoveredImage()?.path === currentPath && result.success) {
      this.hoveredTags.set(result.data);
    }
  };

  protected readonly adjustThumbnailSize = (direction: -1 | 1): void => {
    const currentIndex = allThumbnailSizes.indexOf(this.thumbSize());
    const next = Math.max(0, Math.min(allThumbnailSizes.length - 1, currentIndex + direction));
    this.galleryState.changeThumbnailSize(allThumbnailSizes[next]);
  };

  protected readonly adjustDetailFontSize = (direction: -1 | 1): void => {
    const next = Math.max(this.detailFontSizeMin, Math.min(this.detailFontSizeMax, this.detailFontSizeSlider.value + direction));
    this.detailFontSizeSlider.setValue(next);
  };

  protected readonly setDetailFontSize = (value: number): void => {
    const next = Math.max(this.detailFontSizeMin, Math.min(this.detailFontSizeMax, Math.round(value)));
    this.detailFontSizeSlider.setValue(next);
  };

  protected readonly updateNameFilter = (value: string): void => {
    this.nameFilter.set(value);
    this.nameFilterActive.set(value.trim().length > 0);
    this.galleryState.setNameFilter(value);
    const viewport = this.scrollBox()?.nativeElement;
    if (viewport) viewport.scrollTop = 0;
  };

  protected readonly setNameFilterEnabled = (active: boolean): void => {
    this.nameFilterActive.set(active);
    this.galleryState.setNameFilterActive(active);
    const viewport = this.scrollBox()?.nativeElement;
    if (viewport) viewport.scrollTop = 0;
  };

  private lastSelectionRestoreKey: string | null = null;
  private pendingSelectionWindowKey: string | null = null;
  private userScrolledSelectionScope: string | null = null;

  /* Constructor */
  constructor() {
    // Restore the selected file's viewport position on startup and after a
    // view-mode/folder/selection change. The effect retries when the bounded
    // 250-file window changes, but does not run again for ordinary paging once
    // the same selection has been positioned.
    effect(onCleanup => {
      const location = this.selectedLocation();
      const selectedPath = this.selectedImagePath();
      const mode = this.viewMode();
      const files = this.images() ?? [];
      const viewport = this.scrollBox()?.nativeElement;
      if (!location || !selectedPath || !viewport || files.length === 0) return;

      const restoreKey = JSON.stringify([location, selectedPath, mode]);
      if (this.userScrolledSelectionScope !== null && this.userScrolledSelectionScope !== restoreKey) {
        this.userScrolledSelectionScope = null;
      }
      if (restoreKey === this.lastSelectionRestoreKey) return;
      // Once the user has scrolled this selection scope, a later 250-file
      // window replacement must never trigger a delayed jump back to the
      // previously selected file.
      if (this.userScrolledSelectionScope === restoreKey) {
        this.lastSelectionRestoreKey = restoreKey;
        return;
      }
      const localIndex = files.findIndex(file => file.path === selectedPath);
      if (localIndex < 0) {
        // The gallery keeps only a bounded 250-file window in memory. On
        // startup the restored selection can therefore be outside the first
        // page (for example file 666 of 666). Resolve its absolute position
        // from GalleryState, then load a window centered around that file.
        if (this.pendingSelectionWindowKey !== restoreKey) {
          this.pendingSelectionWindowKey = restoreKey;
          void this.galleryState.getGalleryFilePosition(selectedPath).then(position => {
            if (this.pendingSelectionWindowKey === restoreKey) this.pendingSelectionWindowKey = null;
            if (this.selectedLocation() !== location
              || this.selectedImagePath() !== selectedPath
              || this.viewMode() !== mode
              || this.userScrolledSelectionScope === restoreKey
              || !Number.isFinite(position)
              || position < 1) return;
            const targetIndex = Math.trunc(position) - 1;
            const currentStart = this.galleryWindowStart();
            const currentEnd = currentStart + files.length;
            if (targetIndex >= currentStart && targetIndex < currentEnd) return;

            if (mode === 'details' || mode === 'details-no-thumbnails') {
              // The detail table uses absolute-height spacers. When the
              // selected file is in a later 250-file window, moving the
              // virtual anchor without moving the scrollport leaves the
              // rendered rows hundreds of rows below the viewport (a blank
              // list until the user scrolls). Position both together before
              // requesting the replacement window.
              const table = viewport.querySelector<HTMLElement>('.detail-native-table');
              const viewportRect = viewport.getBoundingClientRect();
              const tableTop = table
                ? table.getBoundingClientRect().top - viewportRect.top + viewport.scrollTop
                : 0;
              const headerHeight = table?.querySelector<HTMLElement>('thead')?.getBoundingClientRect().height ?? 0;
              const rowPitch = Math.max(1, this.imagesComponent()?.detailVirtualRowHeight() ?? 36);
              const visibleRows = Math.max(1, Math.ceil(
                Math.max(0, viewport.clientHeight - headerHeight) / rowPitch
              ));
              const firstVisibleIndex = Math.max(0, targetIndex - visibleRows + 1);
              this.detailHeaderHeight.set(headerHeight);
              this.detailViewportHeight.set(viewport.clientHeight);
              this.detailFirstVisibleIndex.set(firstVisibleIndex);
              viewport.scrollTop = tableTop + headerHeight + firstVisibleIndex * rowPitch;
              this.detailScrollTop.set(viewport.scrollTop);
            }

            const centeredOffset = Math.max(0,
              targetIndex - Math.floor(this.galleryState.galleryWindowSize / 2)
            );
            this.galleryState.loadGalleryWindow(centeredOffset);
          }).catch(error => {
            if (this.pendingSelectionWindowKey === restoreKey) this.pendingSelectionWindowKey = null;
            console.error('Could not restore the selected gallery file position:', selectedPath, error);
          });
        }
        return;
      }
      if (this.pendingSelectionWindowKey === restoreKey) this.pendingSelectionWindowKey = null;

      const win = viewport.ownerDocument.defaultView;
      if (!win) return;
      let firstFrame = 0;
      let secondFrame = 0;
      let thirdFrame = 0;
      firstFrame = win.requestAnimationFrame(() => {
        secondFrame = win.requestAnimationFrame(() => {
          if (!viewport.isConnected
            || this.selectedLocation() !== location
            || this.selectedImagePath() !== selectedPath
            || this.viewMode() !== mode) return;
          if (this.userScrolledSelectionScope === restoreKey) {
            this.lastSelectionRestoreKey = restoreKey;
            return;
          }

          const globalIndex = this.galleryWindowStart() + localIndex;
          if (mode !== 'details' && mode !== 'details-no-thumbnails') {
            // Resolve the selected item from the rendered DOM in both thumbnail
            // and tile layouts. This also handles grouped and ungrouped grids
            // without relying on a stale column/row estimate.
            const selectedElement = Array.from(viewport.querySelectorAll<HTMLElement>('[data-image-path]'))
              .find(element => element.dataset['imagePath'] === selectedPath);
            if (selectedElement) {
              const viewportRect = viewport.getBoundingClientRect();
              const selectedRect = selectedElement.getBoundingClientRect();
              if (selectedRect.top < viewportRect.top) {
                viewport.scrollTop += selectedRect.top - viewportRect.top;
              } else if (selectedRect.bottom > viewportRect.bottom) {
                viewport.scrollTop += selectedRect.bottom - viewportRect.bottom;
              }
            } else {
              this.updateThumbnailGridGeometry(viewport);
              const columns = Math.max(1, this.thumbnailColumns());
              const rowHeight = Math.max(1, this.thumbnailRowHeight());
              const targetTop = Math.floor(globalIndex / columns) * rowHeight;
              const targetBottom = targetTop + rowHeight;
              if (targetTop < viewport.scrollTop) viewport.scrollTop = targetTop;
              else if (targetBottom > viewport.scrollTop + viewport.clientHeight) {
                viewport.scrollTop = Math.max(0, targetBottom - viewport.clientHeight);
              }
            }
          } else if (mode === 'details' || mode === 'details-no-thumbnails') {
            const table = viewport.querySelector<HTMLElement>('.detail-native-table');
            if (!table) return;

            // Keep the current virtual viewport anchor when selection moves.
            // Re-anchoring directly to globalIndex makes every newly selected
            // row the first rendered row, which causes Arrow Down at the lower
            // viewport edge to jump that row to the top of the screen.
            const header = table.querySelector<HTMLElement>('thead');
            const headerHeight = header?.getBoundingClientRect().height ?? 0;
            this.detailHeaderHeight.set(headerHeight);

            const positionSelectedRow = (): void => {
              if (!viewport.isConnected
                || this.selectedLocation() !== location
                || this.selectedImagePath() !== selectedPath
                || this.viewMode() !== mode) return;

              const renderedTable = viewport.querySelector<HTMLElement>('.detail-native-table');
              const rows = Array.from(renderedTable?.querySelectorAll<HTMLElement>('tbody tr.detail-virtual-row') ?? []);
              const selectedRow = rows.find(row => row.dataset['imagePath'] === selectedPath);
              const viewportRect = viewport.getBoundingClientRect();
              const renderedHeader = renderedTable?.querySelector<HTMLElement>('thead');
              const visibleTop = Math.max(viewportRect.top, renderedHeader?.getBoundingClientRect().bottom ?? viewportRect.top);

              if (selectedRow) {
                // The selected row is already rendered (including overscan).
                // Scroll only when it crosses a viewport edge; this preserves
                // its natural position when moving through visible rows.
                const rowRect = selectedRow.getBoundingClientRect();
                if (rowRect.top < visibleTop) {
                  viewport.scrollTop += rowRect.top - visibleTop;
                } else if (rowRect.bottom > viewportRect.bottom) {
                  viewport.scrollTop += rowRect.bottom - viewportRect.bottom;
                }
              } else {
                // The selection is outside the rendered virtual slice. Place
                // it at the nearest viewport edge rather than at the top for
                // every navigation step.
                const visibleRows = rows.filter(row => {
                  const rect = row.getBoundingClientRect();
                  return rect.bottom > visibleTop && rect.top < viewportRect.bottom;
                });
                const firstVisible = visibleRows.length
                  ? Number(visibleRows[0].dataset['globalIndex'])
                  : this.detailFirstVisibleIndex();
                const lastVisible = visibleRows.length
                  ? Number(visibleRows[visibleRows.length - 1].dataset['globalIndex'])
                  : firstVisible;
                const firstRow = rows[0];
                const secondRow = rows[1];
                const rowPitch = Math.max(1, firstRow && secondRow
                  ? secondRow.getBoundingClientRect().top - firstRow.getBoundingClientRect().top
                  : firstRow?.getBoundingClientRect().height ?? 36);
                const visibleCount = Math.max(1, Math.floor(
                  Math.max(0, viewport.clientHeight - headerHeight) / rowPitch
                ));
                const tableTop = renderedTable
                  ? renderedTable.getBoundingClientRect().top - viewportRect.top + viewport.scrollTop
                  : 0;
                if (globalIndex > lastVisible) {
                  const firstTargetIndex = Math.max(0, globalIndex - visibleCount + 1);
                  this.detailFirstVisibleIndex.set(firstTargetIndex);
                  // The virtual top spacer represents all rows before the
                  // rendered slice. Move the real scrollport to the same
                  // absolute row position; changing only the slice anchor
                  // leaves the selected row below the current viewport.
                  viewport.scrollTop = Math.max(0,
                    tableTop + headerHeight + (globalIndex + 1) * rowPitch - viewport.clientHeight
                  );
                } else if (globalIndex < firstVisible) {
                  this.detailFirstVisibleIndex.set(globalIndex);
                  viewport.scrollTop = Math.max(0, tableTop + headerHeight + globalIndex * rowPitch);
                }
                this.detailScrollTop.set(viewport.scrollTop);
                this.detailViewportHeight.set(viewport.clientHeight);
                return;
              }

              this.detailScrollTop.set(viewport.scrollTop);
              this.detailViewportHeight.set(viewport.clientHeight);
            };

            // Allow the selected path to be checked after Angular has updated
            // the row bindings, without changing the virtual anchor first.
            thirdFrame = win.requestAnimationFrame(positionSelectedRow);
          } else {
            this.updateThumbnailGridGeometry(viewport);
            const columns = Math.max(1, this.thumbnailColumns());
            const rowHeight = Math.max(1, this.thumbnailRowHeight());
            const targetTop = Math.floor(globalIndex / columns) * rowHeight;
            const targetBottom = targetTop + rowHeight;
            const visibleTop = viewport.scrollTop;
            const visibleBottom = viewport.scrollTop + viewport.clientHeight;
            if (targetTop < visibleTop) viewport.scrollTop = targetTop;
            else if (targetBottom > visibleBottom) {
              viewport.scrollTop = Math.max(0, targetBottom - viewport.clientHeight);
            }
          }

          this.detailScrollTop.set(viewport.scrollTop);
          this.detailViewportHeight.set(viewport.clientHeight);
          this.lastSelectionRestoreKey = restoreKey;
        });
      });
      onCleanup(() => {
        if (firstFrame) win.cancelAnimationFrame(firstFrame);
        if (secondFrame) win.cancelAnimationFrame(secondFrame);
        if (thirdFrame) win.cancelAnimationFrame(thirdFrame);
      });
    });

    effect(onCleanup => {
      this.images();
      this.thumbSize();
      const mode = this.viewMode();
      const viewport = this.scrollBox()?.nativeElement;
      if (!viewport) return;

      const updateGeometry = (): void => {
        // Recalculate the viewport after Browse becomes visible again. A
        // hidden tab has a zero-sized viewport, so its virtual detail rows
        // cannot be positioned correctly until the tab is shown.
        if (mode === 'details' || mode === 'details-no-thumbnails') {
          this.onGalleryScroll({ currentTarget: viewport } as unknown as Event);
          return;
        }
        this.detailScrollTop.set(viewport.scrollTop);
        this.detailViewportHeight.set(viewport.clientHeight);
        this.updateThumbnailGridGeometry(viewport);
      };
      const win = viewport.ownerDocument.defaultView;
      let frame = 0;
      const scheduleGeometryUpdate = (): void => {
        if (!win) {
          updateGeometry();
          return;
        }
        if (frame) win.cancelAnimationFrame(frame);
        frame = win.requestAnimationFrame(() => {
          frame = 0;
          updateGeometry();
        });
      };
      // Also run when the Browse tab is made visible. ResizeObserver fires
      // when a previously hidden viewport receives its real dimensions.
      scheduleGeometryUpdate();

      const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleGeometryUpdate);
      resizeObserver?.observe(viewport);

      const mutationObserver = typeof MutationObserver === 'undefined' ? null : new MutationObserver(scheduleGeometryUpdate);
      mutationObserver?.observe(viewport, { childList: true, subtree: true });
      onCleanup(() => {
        if (frame && win) win.cancelAnimationFrame(frame);
        resizeObserver?.disconnect();
        mutationObserver?.disconnect();
      });
    });

    const normalizeDirectory = (value: string): string =>
      value.replace(/[\\/]+/g, '\\\\').replace(/\\+$/, '').toLocaleLowerCase();
    const unsubscribeDirectoryLocations = this.cacheManager.onDirectoryPhotoLocationsChanged(changedDirectory => {
      const currentDirectory = this.selectedLocation();
      if (!currentDirectory || normalizeDirectory(changedDirectory) !== normalizeDirectory(currentDirectory)) return;
      // Reverse geocoding can add location names while thumbnails are being
      // brought into view. Refresh the aggregate header counters immediately.
      void this.refreshDirectoryCacheStats();
    });
    this.destroyRef.onDestroy(unsubscribeDirectoryLocations);

    effect(onCleanup => {
      const images = this.imagesComponent();
      if (!images) return;

      const unregister = this.galleryCacheBuild.register({
        cacheRunActive: images.cacheRunActive,
        cacheRunProgress: images.cacheRunProgress,
        cacheRunCurrentOperation: images.cacheRunCurrentOperation,
        start: async (directory, importGpx, verifyCacheFiles) => {
          await images.cacheAllImages(directory, importGpx, verifyCacheFiles);
          // scanGalleryDirectory emits the gallery-files-changed notification
          // after indexing. GalleryState coalesces it into one page refresh;
          // do not start a second full navigation here.
        },
        startRecursive: async (directory, importGpx, verifyCacheFiles) => {
          await images.cacheAllImagesRecursive(directory, importGpx, verifyCacheFiles);
          // Recursive indexing suppresses per-folder notifications and emits
          // one final notification when the complete scan finishes. GalleryState
          // performs the single required refresh from that notification.
        },
        cancel: () => images.cancelCacheRun(),
        refreshDetailCacheStatus: () => {
          if (this.viewMode() === 'details') images.refreshGallery();
          void this.refreshDirectoryCacheStats();
        }
      });

      onCleanup(unregister);
    });

    effect(() => {
      const revision = this.cacheManager.cacheRevision();
      if (this.lastCacheRevision !== null && revision !== this.lastCacheRevision) {
        this.resetDirectoryCacheStats();
      }
      this.lastCacheRevision = revision;
      this.images();
      this.selectedLocation();
      this.dataSource();
      this.viewMode();
      this.totalFileCount();
      this.galleryLoading();
      void this.refreshDirectoryCacheStats();
    });

    fromEvent<KeyboardEvent>(this.document, 'keyup')
      .pipe(takeUntilDestroyed())
      .subscribe(event => {
        if (event.ctrlKey || event.altKey || event.metaKey) return;
        const target = event.target;
        if (target instanceof HTMLElement && target.matches('input, textarea, select, [contenteditable="true"]')) return;
        if (event.key === '+' || event.key === '=' || event.key === 'Add') {
          event.preventDefault();
          this.adjustThumbnailSize(1);
        } else if (event.key === '-' || event.key === '_' || event.key === 'Subtract') {
          event.preventDefault();
          this.adjustThumbnailSize(-1);
        }
      });

    this.detailFontSizeSlider.valueChanges
      .pipe(
        map(value => Math.max(this.detailFontSizeMin, Math.min(this.detailFontSizeMax, Math.round(value)))),
        distinctUntilChanged(),
        takeUntilDestroyed()
      )
      .subscribe(value => {
        if (this.detailFontSizeSlider.value !== value) {
          this.detailFontSizeSlider.setValue(value, { emitEvent: false });
        }
        this.detailFontSize.set(value);
        try {
          this.document.defaultView?.localStorage.setItem('galleryDetailFontSize', String(value));
        } catch {
          /* Keep the selected font size for the current session if storage is unavailable. */
        }
      });

    this.destroyRef.onDestroy(() => {
      if (this.hoverClearTimer !== null) {
        clearTimeout(this.hoverClearTimer);
      }
    });

    effect(() => {
      this.selectedLocation();
      this.includeFilesRecursive();
      const scrollBox = this.scrollBox();

      if (scrollBox === undefined) {
        return;
      }

      scrollBox.nativeElement.scrollTo(0, 0);
    });
  }
}
