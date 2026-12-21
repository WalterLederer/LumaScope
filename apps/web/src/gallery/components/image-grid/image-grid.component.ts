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
import { CacheDirectoryStats } from 'internal-api';
import {
  allSortDirections,
  allSortTypes,
  allThumbnailSizes,
  defaultThumbnailSize,
  FileInfo,
  SortDirection,
  SortType,
  ThumbnailSize,
  supportedFileExtensions
} from 'internal-api';
import { ImagesComponent } from '../images/images.component';
import { PdfPreviewComponent } from '../pdf-preview/pdf-preview.component';
import { CacheManager } from '../../../ipc/cache-manager';
import { FileSystem } from '../../../ipc/file-system';
import { ProcessManager } from '../../../ipc/process-manager';
import { GalleryCacheBuild } from '../../services/gallery-cache-build/gallery-cache-build';
import { GalleryViewMode } from '../images/images.component.types';
import { GalleryState } from '../../services/gallery-state/gallery-state';
import { formatNumber } from '../../../ui/utils/format-number';
import { imageUrl } from '../../../viewer/utils/image-url';
import { getCachedFileTypeIcon } from '../../../ui/utils/file-type-icon-cache';

@Component({
  selector: 'app-image-grid',
  imports: [
    ImagesComponent,
    PdfPreviewComponent,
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
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(keydown)': 'onBrowseKeydown($event)'
  }
})
export class ImageGridComponent {
  protected readonly onBrowseKeydown = (event: KeyboardEvent): void => {
    if (event.code !== 'F6' || event.repeat || event.ctrlKey || event.altKey || event.metaKey) return;
    const treeHost = this.document.querySelector<HTMLElement>(
      '.gallery-folder-tree .tree-branch.root-folder > ui-tree-node'
    );
    if (!treeHost) return;
    event.preventDefault();
    event.stopPropagation();
    treeHost.focus({ preventScroll: true });
  };

  /* Inputs */
  readonly images = input.required<FileInfo[] | null>();

  readonly selectedImagePath = input<string | null>(null);
  readonly selectionVisibilityActive = input(false);
  readonly previewVisibilityActive = input(true);

  readonly selectedLocation = input.required<string | null>();
  readonly folderStatusColors = input<{ unverified: string; normal: string; cacheOnly: string; empty: string; noContent: string }>({ unverified: '#999999', normal: '#e0b52f', cacheOnly: '#3697e8', empty: '#d9534f', noContent: '#000000' });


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
  readonly previewEnabled = signal(false);
  readonly previewWidth = signal(360);
  readonly windowsPreviewSupported = signal(false);
  readonly previewHandlerAvailable = signal<boolean | null>(null);
  readonly previewLoading = signal(false);
  readonly previewFallbackIcon = signal<string | null>(null);
  readonly internalPreviewError = signal(false);
  readonly selectedFileExists = signal<boolean | null>(null);
  readonly selectedFileError = signal('');
  readonly textPreviewContent = signal('');
  readonly textPreviewLoading = signal(false);
  readonly textPreviewError = signal('');

  private readonly textPreviewExtensions = new Set([
    'txt', 'ini', 'cfg', 'conf', 'config', 'log', 'json', 'xml', 'yaml', 'yml',
    'md', 'markdown', 'csv', 'tsv', 'gpx', 'html', 'htm', 'css', 'js', 'mjs',
    'cjs', 'ts', 'sql', 'bat', 'cmd', 'ps1', 'sh', 'properties', 'reg', 'toml',
    'env', 'nfo', 'srt', 'ass', 'vtt', 'url', 'm3u', 'pls', 'gitignore'
  ]);

  // The selected row already owns the complete FileInfo object. Keep that
  // reference so normal row selection never has to resolve its path again.
  private readonly selectedRowFile = signal<FileInfo | null>(null);

  // Path lookup is only a fallback for selections initiated outside the
  // gallery rows (for example, navigation from the image viewer).
  private readonly imageByPath = computed(() =>
    new Map((this.images() ?? []).map(file => [file.path, file] as const))
  );

  protected readonly onGalleryFileSelected = (file: FileInfo): void => {
    this.selectedRowFile.set(file);
    this.selected.emit(file);
  };

  readonly selectedPreviewFile = computed(() => {
    const path = this.selectedImagePath();
    if (!path) return null;
    const selectedRowFile = this.selectedRowFile();
    if (selectedRowFile?.path === path) return selectedRowFile;
    return this.imageByPath().get(path) ?? null;
  });

  private readonly selectedPreviewExtension = computed(() => {
    const file = this.selectedPreviewFile();
    if (!file) return '';
    const name = file.name || file.path.split(/[\\/]/).pop() || '';
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  });

  readonly isTextPreviewFile = computed(() => this.textPreviewExtensions.has(this.selectedPreviewExtension()));
  readonly isVideoPreviewFile = computed(() => this.selectedPreviewExtension() === 'mp4');
  readonly selectedVideoPreviewUrl = computed(() => {
    const file = this.selectedPreviewFile();
    return file && this.isVideoPreviewFile() ? imageUrl(file.path, this.cacheManager.cacheRevision()) : '';
  });
  readonly isPdfPreviewFile = computed(() => this.selectedPreviewExtension() === 'pdf');
  readonly selectedPdfPreviewUrl = computed(() => {
    const file = this.selectedPreviewFile();
    return file && this.isPdfPreviewFile() ? imageUrl(file.path, this.cacheManager.cacheRevision()) : '';
  });
  readonly isWordPreviewFile = computed(() => ['doc', 'docx', 'docm', 'rtf'].includes(this.selectedPreviewExtension()));
  readonly isInternalPreviewFile = computed(() => this.selectedPreviewExtension() === 'jpe' || supportedFileExtensions.includes(this.selectedPreviewExtension()));
  readonly selectedPreviewUrl = computed(() => {
    const file = this.selectedPreviewFile();
    return file && this.isInternalPreviewFile()
      ? imageUrl(file.path, this.cacheManager.cacheRevision())
      : '';
  });
  readonly detailScrollTop = signal(0);
  readonly detailViewportHeight = signal(1200);
  readonly detailHeaderHeight = signal(0);
  readonly detailFirstVisibleIndex = signal(0);
  readonly thumbnailColumns = signal(1);
  readonly thumbnailRowHeight = signal(160);
  private thumbnailGeometryInitialized = false;

  private readonly updateThumbnailGridGeometry = (viewport: HTMLElement): void => {
    const grid = viewport.querySelector<HTMLElement>('.images');
    if (!grid) return;

    // A virtual top spacer separates the real folder prefix from the currently
    // rendered file window. Never include the prefix when measuring that window.
    const topSpacer = grid.querySelector<HTMLElement>(':scope > .gallery-window-spacer-top');
    const children = Array.from(grid.children);
    const firstMeasuredChild = topSpacer ? children.indexOf(topSpacer) + 1 : 0;
    const rowItems = children
      .slice(firstMeasuredChild)
      .filter(child => child.tagName === 'APP-THUMBNAIL') as HTMLElement[];

    // During fast scrolling Angular can temporarily render no thumbnails.
    // In that case retain the last valid geometry and, importantly, do not
    // adjust scrollTop from incomplete DOM measurements.
    const heightAnchor = rowItems[0];
    if (!heightAnchor) return;

    const styles = this.document.defaultView?.getComputedStyle(grid);
    const columnGap = Number.parseFloat(styles?.columnGap ?? '') || 0;
    const rowGap = Number.parseFloat(styles?.rowGap ?? '') || 0;
    const tileWidth = heightAnchor.getBoundingClientRect().width;
    const gridWidth = grid.getBoundingClientRect().width;
    // Derive columns from available width, not the number of rendered entries.
    // A partial first/last row must not change ArrowUp/ArrowDown's column delta.
    const columns = Math.max(1, Math.floor((gridWidth + columnGap + 0.5) / Math.max(1, tileWidth + columnGap)));
    const sameRowTolerance = 1;
    const firstTop = heightAnchor.getBoundingClientRect().top;
    const nextRow = rowItems.find(item => item.getBoundingClientRect().top > firstTop + sameRowTolerance);

    const previousColumns = Math.max(1, this.thumbnailColumns());
    const previousRowHeight = Math.max(1, this.thumbnailRowHeight());
    // One rendered row is enough to measure its width/column layout, but not
    // its vertical pitch. Keep the last known row height until another row is
    // present; never infer it from a tile's own height plus a guessed gap.
    const nextRowHeight = nextRow
      ? Math.max(1, nextRow.getBoundingClientRect().top - firstTop)
      : previousRowHeight;
    const geometryChanged = previousColumns !== columns || Math.abs(previousRowHeight - nextRowHeight) > 0.5;

    if (this.thumbnailGeometryInitialized && geometryChanged && viewport.scrollTop > 0) {
      // Keep the first image row anchored when the viewport width or thumbnail
      // size changes the number or height of grid rows.
      const previousRowPosition = viewport.scrollTop / previousRowHeight;
      const previousGlobalIndex = Math.floor(previousRowPosition) * previousColumns;
      const nextRowPosition = previousGlobalIndex / columns + (previousRowPosition % 1);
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
    this.detailScrollTop.set(viewport.scrollTop);
    this.detailViewportHeight.set(viewport.clientHeight);
    this.detailHeaderHeight.set(header?.getBoundingClientRect().height ?? 0);

    // Both sources use the scroll position to virtualize the rendered DOM.
    // Only database mode needs the additional bounded-window paging below.
    const images = this.images() ?? [];
    const windowStart = this.galleryState.galleryWindowStart();
    const viewMode = this.viewMode();

    if (viewMode === 'details' || viewMode === 'details-no-thumbnails') {
      // Use the scrollport geometry as the source of truth. Virtualization
      // intentionally removes off-screen rows from the DOM, so a PgDn jump
      // can land entirely inside a spacer where no indexed row is available.
      const table = viewport.querySelector<HTMLElement>('.detail-native-table');
      const tbody = table?.querySelector<HTMLElement>('tbody.details-list');
      const viewportRect = viewport.getBoundingClientRect();
      const headerHeight = header?.getBoundingClientRect().height ?? 0;
      const rowPitch = Math.max(1, this.imagesComponent()?.detailVirtualRowHeight() ?? 36);
      const folderCount = this.browseFolders().length;
      const visibleBodyRows = Math.max(1, Math.ceil(
        Math.max(0, viewport.clientHeight - headerHeight) / rowPitch
      ));
      const rows = Array.from(viewport.querySelectorAll<HTMLElement>(
        '.detail-native-table tbody tr.detail-virtual-row[data-global-index]'
      ));
      const visibleTop = Math.max(
        viewportRect.top,
        header?.getBoundingClientRect().bottom ?? viewportRect.top
      );
      const visibleRows = rows.filter(row => {
        const rect = row.getBoundingClientRect();
        return rect.bottom > visibleTop && rect.top < viewportRect.bottom;
      });

      // The folder rows are real DOM rows and can have a different height from
      // image rows. If the viewport is inside the virtual top spacer, calculate
      // the file index from that spacer's own position instead of treating the
      // folder rows as if they had the image row pitch.
      const imageRows = Array.from(tbody?.querySelectorAll<HTMLElement>(
        'tr.detail-virtual-row[data-image-path][data-global-index]'
      ) ?? []);
      const firstRenderedImage = imageRows[0] ?? null;
      const lastRenderedImage = imageRows[imageRows.length - 1] ?? null;
      const topSpacer = firstRenderedImage?.previousElementSibling instanceof HTMLElement
        && firstRenderedImage.previousElementSibling.classList.contains('detail-virtual-spacer')
        ? firstRenderedImage.previousElementSibling
        : null;
      const bottomSpacer = lastRenderedImage?.nextElementSibling instanceof HTMLElement
        && lastRenderedImage.nextElementSibling.classList.contains('detail-virtual-spacer')
        ? lastRenderedImage.nextElementSibling
        : null;
      const topSpacerRect = topSpacer?.getBoundingClientRect();
      const bottomSpacerRect = bottomSpacer?.getBoundingClientRect();
      const insideTopSpacer = !!topSpacerRect
        && visibleTop >= topSpacerRect.top
        && visibleTop < topSpacerRect.bottom;
      const insideBottomSpacer = !!bottomSpacerRect
        && visibleTop >= bottomSpacerRect.top
        && visibleTop < bottomSpacerRect.bottom;
      const firstGlobalRow = insideTopSpacer
        ? folderCount + Math.max(0, Math.floor((visibleTop - topSpacerRect!.top) / rowPitch))
        : insideBottomSpacer && lastRenderedImage
          ? Number(lastRenderedImage.dataset['globalIndex']) + 1
            + Math.max(0, Math.floor((visibleTop - bottomSpacerRect!.top) / rowPitch))
          : 0;
      const lastGlobalRow = firstGlobalRow + visibleBodyRows - 1;
      const firstVisibleRowIndex = visibleRows.length
        ? Number(visibleRows[0].dataset['globalIndex'])
        : firstGlobalRow;
      const lastVisibleRowIndex = visibleRows.length
        ? Number(visibleRows[visibleRows.length - 1].dataset['globalIndex'])
        : lastGlobalRow;
      if (!Number.isFinite(firstVisibleRowIndex) || !Number.isFinite(lastVisibleRowIndex)) return;

      const firstVisibleIndex = firstVisibleRowIndex - folderCount;
      const lastVisibleIndex = lastVisibleRowIndex - folderCount;
      this.detailFirstVisibleIndex.set(Math.max(0, firstVisibleIndex));

      // File mode keeps the complete directory list in memory. It stops
      // here after updating the DOM virtual range; only DB mode pages data.
      if (this.dataSource() === 'filesystem' || lastVisibleIndex < 0) return;

      const hasMoreAfterWindow = !this.galleryState.totalFileCountKnown()
        || windowStart + images.length < this.galleryState.totalFileCount();
      const threshold = Math.max(40, Math.floor(images.length * 0.2));
      const nearWindowStart = windowStart > 0
        && firstVisibleIndex < windowStart + threshold;
      const nearWindowEnd = hasMoreAfterWindow
        && lastVisibleIndex >= windowStart + images.length - threshold;
      if (nearWindowStart || nearWindowEnd) {
        const anchorIndex = nearWindowEnd ? lastVisibleIndex : Math.max(0, firstVisibleIndex);
        // Keep the viewport close to the beginning of the replacement window.
        // Centering the anchor can put it near the end of the new virtual slice
        // and make the list jump when the bounded page is replaced.
        const desiredStart = Math.max(0, anchorIndex - threshold);
        if (desiredStart !== windowStart) this.galleryState.loadGalleryWindow(desiredStart);
      }
      return;
    }

    this.updateThumbnailGridGeometry(viewport);
    this.ensureThumbnailDatabaseWindow();
  };

  private readonly ensureThumbnailDatabaseWindow = (): void => {
    if (this.dataSource() !== 'database') return;
    const mode = this.viewMode();
    if (mode !== 'thumbnails' && mode !== 'tiles') return;
    const images = this.images() ?? [];
    if (images.length === 0) return;

    const rowHeight = Math.max(1, this.thumbnailRowHeight());
    const columns = Math.max(1, this.thumbnailColumns());
    const firstVisibleGlobalIndex = Math.max(0, Math.floor(this.detailScrollTop() / rowHeight) * columns);
    const firstVisibleIndex = Math.max(0, firstVisibleGlobalIndex - this.browseFolders().length);
    const visibleRows = Math.max(1, Math.ceil(this.detailViewportHeight() / rowHeight));
    const visibleEndIndex = firstVisibleIndex + visibleRows * columns;
    const windowStart = this.galleryState.galleryWindowStart();
    const windowEnd = windowStart + images.length;
    const prefetchItems = Math.min(Math.floor(images.length / 4), columns * 4);
    const hasMoreAfterWindow = !this.galleryState.totalFileCountKnown()
      || windowEnd < this.galleryState.totalFileCount();
    const nearWindowStart = windowStart > 0
      && firstVisibleIndex < windowStart + prefetchItems;
    const nearWindowEnd = hasMoreAfterWindow
      && visibleEndIndex > windowEnd - prefetchItems;

    if (!nearWindowStart && !nearWindowEnd) return;

    // Keep the viewport's absolute scrollTop unchanged. Move the bounded
    // database window around the visible global range, not around a local
    // index within the currently loaded page.
    const spareItems = Math.max(0, this.galleryState.galleryWindowSize - visibleRows * columns);
    const desiredStart = Math.max(0, firstVisibleIndex - Math.floor(spareItems / 2));
    const alignedStart = Math.floor(desiredStart / columns) * columns;
    if (alignedStart !== windowStart) this.galleryState.loadGalleryWindow(alignedStart);
  };

  protected readonly setViewMode = (mode: GalleryViewMode): void => {
    const previousMode = this.viewMode();
    const enteringThumbnailGrid = (mode === 'thumbnails' || mode === 'tiles')
      && (previousMode === 'details' || previousMode === 'details-no-thumbnails');

    const viewport = this.scrollBox()?.nativeElement;

    if (enteringThumbnailGrid) {
      // Reset the grid's independent scroll geometry. The selection-visibility
      // effect below is the single owner that positions the selected item after
      // the new view has rendered, including when its DB page must be loaded.
      if (viewport) viewport.scrollTop = 0;
      this.detailScrollTop.set(0);
      this.detailViewportHeight.set(viewport?.clientHeight ?? this.detailViewportHeight());
      this.thumbnailGeometryInitialized = false;
    }

    this.viewMode.set(mode);
    try { this.document.defaultView?.localStorage.setItem('galleryViewMode', mode); }
    catch { /* Keep the selected view for the current session. */ }
  };

  /* Outputs */
  readonly selected = output<FileInfo>();
  readonly openRequested = output<FileInfo>();
  readonly selectedImagePathChanged = output<string | null>();
  readonly lastUsedPhotoPathOpened = output<string>();
  readonly folderRefreshRequested = output<string>();

  readonly sortByChanged = output<SortType>();

  readonly sortDirChanged = output<SortDirection>();

  private readonly cacheManager = inject(CacheManager);
  private readonly fileSystem = inject(FileSystem);
  private readonly galleryState = inject(GalleryState);
  readonly galleryWindowStart = this.galleryState.galleryWindowStart;
  readonly totalFileCount = this.galleryState.totalFileCount;
  readonly totalFileCountKnown = this.galleryState.totalFileCountKnown;
  readonly unfilteredFileCount = this.galleryState.unfilteredFileCount;
  readonly includeUnsupportedFiles = toSignal(this.galleryState.includeUnsupportedFiles(), { initialValue: false });
  readonly includeFolders = toSignal(this.galleryState.includeFolders(), { initialValue: false });
  readonly browseFolders = signal<Array<{ path: string; name: string; modifiedAt?: number; status: 'unverified' | 'normal' | 'cacheOnly' | 'empty' | 'noContent'; iconFilter: string }>>([]);
  private browseFolderRequest = 0;
  readonly folderIconFilter = (status: 'unverified' | 'normal' | 'cacheOnly' | 'empty' | 'noContent'): string => {
    const color = this.folderStatusColors()[status] ?? this.folderStatusColors().unverified;
    const hex = color.replace('#', '');
    if (!/^[0-9a-f]{6}$/i.test(hex)) return 'none';
    const red = parseInt(hex.slice(0, 2), 16) / 255;
    const green = parseInt(hex.slice(2, 4), 16) / 255;
    const blue = parseInt(hex.slice(4, 6), 16) / 255;
    const max = Math.max(red, green, blue);
    const min = Math.min(red, green, blue);
    const delta = max - min;
    // A grayscale filter preserves the icon's original light-blue brightness.
    // For configured black, force every icon pixel to black instead.
    if (max < 0.005) return 'brightness(0)';
    if (delta < 0.025) return 'grayscale(1)';
    let hue = 0;
    if (max === red) hue = 60 * (((green - blue) / delta) % 6);
    else if (max === green) hue = 60 * ((blue - red) / delta + 2);
    else hue = 60 * ((red - green) / delta + 4);
    if (hue < 0) hue += 360;
    const rotation = ((hue - 45 + 540) % 360) - 180;
    return 'saturate(2) hue-rotate(' + rotation + 'deg) saturate(0.45)';
  };
  readonly openBrowseFolder = (path: string): void => {
    this.galleryState.navigateTo(path).subscribe();
  };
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

  readonly setPreviewEnabled = (enabled: boolean): void => {
    this.previewEnabled.set(enabled);
    if (!enabled) {
      this.previewHandlerAvailable.set(null);
      this.previewLoading.set(false);
    }
  };

  readonly onInternalPreviewError = (): void => this.internalPreviewError.set(true);

  readonly onVideoPreviewEvent = (event: Event): void => {
    const video = event.currentTarget as HTMLVideoElement | null;
    if (!video) return;

    const error = video.error;
    const file = this.selectedPreviewFile()?.name ?? video.currentSrc;
    if (event.type === 'error') {
      console.error('[VideoPreview] playback failed', {
        file,
        code: error?.code ?? null,
        message: error?.message || null
      });
    } else if (event.type === 'seeked') {
      console.debug('[VideoPreview] seeked', file, `${video.currentTime.toFixed(1)} s`);
    }
  };

  readonly startPreviewResize = (event: PointerEvent): void => {
    event.preventDefault();
    const view = this.document.defaultView;
    if (!view) return;
    const startX = event.clientX;
    const startWidth = this.previewWidth();
    const move = (next: PointerEvent): void => {
      this.previewWidth.set(Math.max(240, Math.min(760, Math.round(startWidth + startX - next.clientX))));
    };
    const stop = (): void => {
      view.removeEventListener('pointermove', move);
      view.removeEventListener('pointerup', stop);
      view.removeEventListener('pointercancel', stop);
    };
    view.addEventListener('pointermove', move);
    view.addEventListener('pointerup', stop, { once: true });
    view.addEventListener('pointercancel', stop, { once: true });
  };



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
  private readonly syncDetailFontSizeCss = effect(() => {
    const size = this.detailFontSize();
    this.document.documentElement.style.setProperty('--gallery-detail-font-size', `${size}px`);
  });
  readonly nameFilter = signal('');
  readonly nameFilterActive = signal(false);
  protected readonly detailFontSizeSlider = new FormControl(this.detailFontSize(), { nonNullable: true });
  protected readonly detailFontSizeMin = 10;
  protected readonly detailFontSizeMax = 24;


  /* State */
  private readonly scrollBox = viewChild<ElementRef<HTMLDivElement>>('scrollBox');

  // A scroll event can arrive before a replacement DB page has rendered, and
  // a page update itself does not necessarily produce another scroll event.
  // Re-evaluate the required thumbnail window whenever the viewport geometry
  // or loaded page changes so the grid cannot remain stranded at a page edge.
  private readonly syncThumbnailDatabaseWindow = effect(() => {
    if (this.dataSource() !== 'database') return;
    const mode = this.viewMode();
    if (mode !== 'thumbnails' && mode !== 'tiles') return;
    this.detailScrollTop();
    this.detailViewportHeight();
    this.thumbnailColumns();
    this.thumbnailRowHeight();
    this.images();
    this.galleryState.galleryWindowStart();
    if (this.thumbnailGeometryInitialized) this.ensureThumbnailDatabaseWindow();
  });

  private readonly imagesComponent = viewChild(ImagesComponent);
  readonly selectedBrowseFolderPosition = computed(() => {
    const path = this.imagesComponent()?.selectedBrowseRowPath() ?? null;
    if (!path) return 0;
    const index = this.browseFolders().findIndex(folder => folder.path === path);
    return index >= 0 ? index + 1 : 0;
  });
  private readonly previewSurface = viewChild<ElementRef<HTMLElement>>('previewSurface');

  private readonly verifySelectedDatabaseFile = effect(onCleanup => {
    const source = this.dataSource();
    const path = this.selectedImagePath();
    const file = this.selectedPreviewFile();
    if (source !== 'database' || !path || !file) {
      this.selectedFileExists.set(null);
      this.selectedFileError.set('');
      return;
    }

    let active = true;
    this.selectedFileExists.set(null);
    this.selectedFileError.set('');
    void this.fileSystem.fileExists(path).then(exists => {
      if (!active || this.selectedImagePath() !== path || this.dataSource() !== 'database') return;
      this.selectedFileExists.set(exists);
      this.selectedFileError.set(exists ? '' : `File no longer exists or is inaccessible: ${path}`);
    }).catch(error => {
      if (!active || this.selectedImagePath() !== path) return;
      this.selectedFileExists.set(false);
      this.selectedFileError.set(`Could not verify file: ${error instanceof Error ? error.message : String(error)}`);
    });

    onCleanup(() => { active = false; });
  });

  private readonly loadTextPreview = effect(onCleanup => {
    const enabled = this.previewEnabled() && this.previewVisibilityActive();
    const file = this.selectedPreviewFile();
    const extension = this.selectedPreviewExtension();
    const databaseFileNotVerified = this.dataSource() === 'database' && this.selectedFileExists() !== true;
    if (!enabled || !file || !this.isTextPreviewFile() || databaseFileNotVerified) {
      this.textPreviewContent.set('');
      this.textPreviewLoading.set(false);
      this.textPreviewError.set('');
      return;
    }

    let active = true;
    this.textPreviewContent.set('');
    this.textPreviewError.set('');
    this.textPreviewLoading.set(true);
    void this.fileSystem.readText(file.path).then(result => {
      if (!active || this.selectedPreviewFile()?.path !== file.path) return;
      if (!result.success) {
        this.textPreviewError.set(result.errorMessage || 'Unable to read this text file.');
        return;
      }
      const maxCharacters = 512 * 1024;
      const content = result.data ?? '';
      this.textPreviewContent.set(content.length > maxCharacters
        ? content.slice(0, maxCharacters) + '\n\n[Preview truncated after 512 KB of text.]'
        : content);
    }).catch(error => {
      if (!active || this.selectedPreviewFile()?.path !== file.path) return;
      this.textPreviewError.set(error instanceof Error ? error.message : String(error));
    }).finally(() => {
      if (active && this.selectedPreviewFile()?.path === file.path) this.textPreviewLoading.set(false);
    });

    onCleanup(() => { active = false; });
  });

  private readonly syncWindowsPreview = effect(onCleanup => {
    const enabled = this.previewEnabled() && this.previewVisibilityActive() && this.windowsPreviewSupported();
    const file = this.selectedPreviewFile();
    const surface = this.previewSurface()?.nativeElement;
    const databaseFileNotVerified = this.dataSource() === 'database' && this.selectedFileExists() !== true;
    if (!enabled || !file || this.isInternalPreviewFile() || this.isPdfPreviewFile() || this.isVideoPreviewFile() || !surface || databaseFileNotVerified) {
      this.previewHandlerAvailable.set(null);
      this.previewLoading.set(false);
      this.previewFallbackIcon.set(null);
      this.internalPreviewError.set(false);
      return;
    }

    let active = true;
    const bounds = (): { x: number; y: number; width: number; height: number } => {
      const rect = surface.getBoundingClientRect();
      return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
    };
    const updateBounds = (): void => {
      if (!active) return;
      void this.processManager.resizeWindowsPreview(bounds()).catch(() => undefined);
    };
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateBounds) : null;
    observer?.observe(surface);
    const view = this.document.defaultView;
    view?.addEventListener('resize', updateBounds);

    this.previewHandlerAvailable.set(null);
    this.previewLoading.set(true);
    this.previewFallbackIcon.set(null);
    this.internalPreviewError.set(false);
    updateBounds();

    const extension = this.selectedPreviewExtension();
    void getCachedFileTypeIcon(file.path, extension, path => this.processManager.getFileTypeIcon(path))
      .then(icon => {
        if (active && this.selectedPreviewFile()?.path === file.path) this.previewFallbackIcon.set(icon);
      });

    void this.processManager.showWindowsPreview(file.path, bounds()).then(available => {
      if (!active || this.selectedPreviewFile()?.path !== file.path) return;
      this.previewHandlerAvailable.set(available);
      this.previewLoading.set(false);
    }).catch(error => {
      if (!active || this.selectedPreviewFile()?.path !== file.path) return;
      this.previewHandlerAvailable.set(false);
      this.previewLoading.set(false);
      console.warn('[WindowsPreview] Could not show file preview:', error instanceof Error ? error.message : String(error));
    });

    onCleanup(() => {
      active = false;
      observer?.disconnect();
      view?.removeEventListener('resize', updateBounds);
      void this.processManager.hideWindowsPreview().catch(() => undefined);
    });
  });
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


  protected readonly adjustThumbnailSize = (direction: -1 | 1): void => {
    const currentIndex = allThumbnailSizes.indexOf(this.thumbSize());
    const next = Math.max(0, Math.min(allThumbnailSizes.length - 1, currentIndex + direction));
    this.galleryState.changeThumbnailSize(allThumbnailSizes[next]);
  };

  private markUserScrolledSelectionScope(): void {
    const location = this.selectedLocation();
    const selectedPath = this.selectedImagePath();
    if (!location || !selectedPath) return;
    this.userScrolledSelectionScope = JSON.stringify([
      location, selectedPath, this.viewMode(), this.selectionVisibilityActive()
    ]);
  }

  protected readonly onGalleryPointerDown = (event: PointerEvent): void => {
    const viewport = event.currentTarget as HTMLElement;
    const rect = viewport.getBoundingClientRect();
    const verticalScrollbarWidth = viewport.offsetWidth - viewport.clientWidth;
    const horizontalScrollbarHeight = viewport.offsetHeight - viewport.clientHeight;
    const onVerticalScrollbar = verticalScrollbarWidth > 0
      && event.clientX >= rect.right - verticalScrollbarWidth;
    const onHorizontalScrollbar = horizontalScrollbarHeight > 0
      && event.clientY >= rect.bottom - horizontalScrollbarHeight;
    if (onVerticalScrollbar || onHorizontalScrollbar) this.markUserScrolledSelectionScope();
  };

  protected readonly onGalleryWheel = (event: WheelEvent): void => {
    if (!event.ctrlKey && event.deltaY !== 0) this.markUserScrolledSelectionScope();
    if (!event.ctrlKey || !this.selectionVisibilityActive()) return;
    if (this.viewMode() !== 'details' && this.viewMode() !== 'details-no-thumbnails') return;
    if (event.deltaY === 0) return;

    event.preventDefault();
    event.stopPropagation();
    this.adjustThumbnailSize(event.deltaY < 0 ? 1 : -1);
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

  protected readonly onVisibleGalleryRowSelected = (path: string): void => {
    if (!path || !this.selectionVisibilityActive()) return;
    const location = this.selectedLocation();
    if (!location) return;
    // The row click originated inside the visible gallery viewport. It needs
    // no second, deferred DOM scan/geometry pass to restore its position.
    this.lastSelectionRestoreKey = JSON.stringify([
      location, path, this.viewMode(), this.selectionVisibilityActive()
    ]);
  };

  private lastSelectionRestoreKey: string | null = null;
  private pendingSelectionWindowKey: string | null = null;
  private userScrolledSelectionScope: string | null = null;

  /* Constructor */
  constructor() {
    effect(() => {
      const enabled = this.includeFolders();
      const directory = this.selectedLocation();
      const request = ++this.browseFolderRequest;
      if (!enabled || !directory) {
        this.browseFolders.set([]);
        return;
      }
      void (async () => {
        try {
          const response = await this.galleryState.getDirContents(directory);
          if (request !== this.browseFolderRequest || !this.includeFolders() || this.selectedLocation() !== directory) return;
          if (!response.success || response.data.length === 0) {
            this.browseFolders.set([]);
            return;
          }
          const entries = response.data;
          const validStatuses = ['unverified', 'normal', 'cacheOnly', 'empty', 'noContent'] as const;
          const sortedFolders = entries.map(entry => ({
            path: entry.path,
            name: entry.name || entry.path.split(/[\\\\/]/).filter(Boolean).pop() || entry.path,
            modifiedAt: entry.modifiedAt,
            status: 'unverified' as const,
            iconFilter: this.folderIconFilter('unverified')
          })).sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }));

          // Show the folders as soon as directory enumeration finishes. Folder
          // status probes can be slow on network/removable drives and must not
          // hold the entire Browse folder list back.
          this.browseFolders.set(sortedFolders);

          const statuses = await this.galleryState.hasDirEntries(sortedFolders.map(entry => entry.path));
          if (request !== this.browseFolderRequest || !this.includeFolders() || this.selectedLocation() !== directory) return;
          if (!statuses.success) return;
          this.browseFolders.set(sortedFolders.map((folder, index) => ({
            ...folder,
            status: validStatuses.find(value => value === statuses.data[index]) ?? 'unverified',
            iconFilter: this.folderIconFilter(validStatuses.find(value => value === statuses.data[index]) ?? 'unverified')
          })));
        } catch (error) {
          if (request === this.browseFolderRequest) {
            console.warn('[GalleryFS] Could not load Browse subfolders', directory, error);
            this.browseFolders.set([]);
          }
        }
      })();
    });
    void this.processManager.getPlatform()
      .then(platform => this.windowsPreviewSupported.set(platform === 'win32'))
      .catch(() => this.windowsPreviewSupported.set(false));
    // Restore the selected file's viewport position on startup and after a
    // view-mode/folder/selection change. The effect retries when the bounded
    // 250-file window changes, but does not run again for ordinary paging once
    // the same selection has been positioned.
    effect(onCleanup => {
      const location = this.selectedLocation();
      const selectedPath = this.selectedImagePath();
      const mode = this.viewMode();
      const visibilityActive = this.selectionVisibilityActive();
      const files = this.images() ?? [];
      const viewport = this.scrollBox()?.nativeElement;
      if (!visibilityActive) {
        // Browse remains mounted while another Image tab is active. Its
        // selection can change during that time, and the saved scroll position
        // may no longer show the current row. Force a fresh visibility check
        // whenever Browse becomes active again, even if the selected path is
        // identical to the last path that was restored.
        this.lastSelectionRestoreKey = null;
        return;
      }
      if (!location || !selectedPath || !viewport || files.length === 0) return;

      const restoreKey = JSON.stringify([location, selectedPath, mode, visibilityActive]);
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
            if (!this.selectionVisibilityActive()
              || this.selectedLocation() !== location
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
              const targetTop = Math.floor((this.browseFolders().length + globalIndex) / columns) * rowHeight;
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
              const imageRows = rows.filter(row => !!row.dataset['imagePath']);
              const selectedRow = imageRows.find(row => row.dataset['imagePath'] === selectedPath);
              const viewportRect = viewport.getBoundingClientRect();
              const renderedHeader = renderedTable?.querySelector<HTMLElement>('thead');
              const visibleTop = Math.max(viewportRect.top, renderedHeader?.getBoundingClientRect().bottom ?? viewportRect.top);

              if (selectedRow) {
                // The selected row is already rendered (including overscan).
                // Scroll only when it crosses a viewport edge; this preserves
                // its natural position when moving through visible rows.
                const rowRect = selectedRow.getBoundingClientRect();
                // Keep the complete selected row visible below the sticky
                // header. A partially clipped next row is not yet a usable
                // visible target, so correct by only the amount it is clipped.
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
                const folderCount = this.browseFolders().length;
                const firstVisible = visibleRows.length
                  ? Number(visibleRows[0].dataset['globalIndex'])
                  : folderCount + this.detailFirstVisibleIndex();
                const lastVisible = visibleRows.length
                  ? Number(visibleRows[visibleRows.length - 1].dataset['globalIndex'])
                  : firstVisible;
                // Detail row data-global-index includes folder rows; gallery
                // positions and the virtual image spacer intentionally do not.
                const selectedGlobalRowIndex = folderCount + globalIndex;
                const firstImageRow = imageRows[0];
                const secondImageRow = imageRows[1];
                const rowPitch = Math.max(1, firstImageRow && secondImageRow
                  ? secondImageRow.getBoundingClientRect().top - firstImageRow.getBoundingClientRect().top
                  : firstImageRow?.getBoundingClientRect().height ?? 36);
                const visibleCount = Math.max(1, Math.floor(
                  Math.max(0, viewport.clientHeight - headerHeight) / rowPitch
                ));
                const tableTop = renderedTable
                  ? renderedTable.getBoundingClientRect().top - viewportRect.top + viewport.scrollTop
                  : 0;
                if (selectedGlobalRowIndex > lastVisible) {
                  this.detailFirstVisibleIndex.set(Math.max(0, globalIndex - visibleCount + 1));
                } else if (selectedGlobalRowIndex < firstVisible) {
                  this.detailFirstVisibleIndex.set(globalIndex);
                }

                // Changing the virtual anchor does not synchronously create
                // the selected row. Wait for Angular to render the new slice,
                // then use the real row geometry. A guessed row pitch/scrollTop
                // can leave the viewport inside a spacer with no visible row.
                const verifySelectedRow = (attempt: number): void => {
                  win.requestAnimationFrame(() => {
                    if (!viewport.isConnected
                      || this.selectedLocation() !== location
                      || this.selectedImagePath() !== selectedPath
                      || this.viewMode() !== mode) return;

                    const renderedRow = Array.from(
                      viewport.querySelectorAll<HTMLElement>(
                        '.detail-native-table tbody tr.detail-virtual-row[data-image-path]'
                      )
                    ).find(row => row.dataset['imagePath'] === selectedPath);

                    if (renderedRow) {
                      const currentViewportRect = viewport.getBoundingClientRect();
                      const currentHeader = viewport.querySelector<HTMLElement>(
                        '.detail-native-table thead'
                      );
                      const currentVisibleTop = Math.max(
                        currentViewportRect.top,
                        currentHeader?.getBoundingClientRect().bottom ?? currentViewportRect.top
                      );
                      const currentRowRect = renderedRow.getBoundingClientRect();

                      if (currentRowRect.top < currentVisibleTop) {
                        viewport.scrollTop += currentRowRect.top - currentVisibleTop;
                      } else if (currentRowRect.bottom > currentViewportRect.bottom) {
                        viewport.scrollTop += currentRowRect.bottom - currentViewportRect.bottom;
                      }

                      this.detailScrollTop.set(viewport.scrollTop);
                      this.detailViewportHeight.set(viewport.clientHeight);
                      return;
                    }

                    // Angular may need another render pass after the virtual
                    // range signal changes. Retry a bounded number of frames;
                    // never treat a spacer estimate as proof of visibility.
                    if (attempt < 3) verifySelectedRow(attempt + 1);
                  });
                };

                this.detailScrollTop.set(viewport.scrollTop);
                this.detailViewportHeight.set(viewport.clientHeight);
                if (selectedGlobalRowIndex > lastVisible
                  || selectedGlobalRowIndex < firstVisible) {
                  verifySelectedRow(0);
                }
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
            const targetTop = Math.floor((this.browseFolders().length + globalIndex) / columns) * rowHeight;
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
