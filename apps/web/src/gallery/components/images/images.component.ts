import { CdkMenu, CdkMenuItem, CdkMenuTrigger } from '@angular/cdk/menu';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  input,
  Injector,
  HostListener,
  NgZone,
  output,
  signal
} from '@angular/core';
import { IconComponent, TextComponent, TitleComponent, ButtonTooltipDirective} from '@light-matter/ui';
import { toSignal } from '@angular/core/rxjs-interop';
import { BackgroundReverseGeocodingStatus, CacheDirectoryStats, CacheImageStatus, supportedFileExtensions, formatOsDateTime } from 'internal-api';
import { FileSystem } from '../../../ipc/file-system';
import { CacheManager } from '../../../ipc/cache-manager';
import { ProcessManager } from '../../../ipc/process-manager';
import { ExifService } from '../../../ipc/exif';
import { GalleryCacheBuild } from '../../services/gallery-cache-build/gallery-cache-build';
import { GalleryState } from '../../services/gallery-state/gallery-state';
import { Configuration } from '../../../system/services/configuration/configuration';
import { imageDynamicRange } from '../../../viewer/utils/image-dynamic-range';
import {
  allSortTypes,
  defaultThumbnailSize,
  FileInfo,
  SortType,
  thumbnailDimensions,
  ThumbnailSize
} from 'internal-api';
import { ThumbnailComponent } from '../../../ui/components/thumbnail/thumbnail.component';
import { TableColumnReorderDirective } from '../../../ui/directives/table-column-reorder.directive';
import { TableColumnLockDirective } from '../../../ui/directives/table-column-lock.directive';
import { TableHeightResizeDirective } from '../../../ui/directives/table-height-resize.directive';
import { TimelineIndicatorsComponent } from '../timeline-indicators/timeline-indicators.component';
import { imageUrl, thumbUrl } from '../../../viewer/utils/image-url';
import { formatDecimalNumber, formatNumber } from '../../../ui/utils/format-number';
import { GalleryViewMode, groupImagesByYearAndMonth, YearGroup } from './images.component.types';

type DetailSortColumn = 'name' | 'date' | 'gpsDate' | 'size' | 'suffix' | 'gps' | 'location' | 'path';
type BrowseFolderEntry = { path: string; name: string; modifiedAt?: number; status: 'unverified' | 'normal' | 'cacheOnly' | 'empty' | 'noContent'; iconFilter: string };
type BrowseEntry = { path: string; image: FileInfo; isDirectory: boolean; folderIconFilter: string };

type DetailTableColorKey = 'date' | 'gpsDate' | 'dimensions' | 'size' | 'selectedRow' | 'oddRow' | 'evenRow' | 'filteredRow';
interface DetailTablePreferences {
  date: string;
  gpsDate: string;
  dimensions: string;
  size: string;
  selectedRow: string;
  oddRow: string;
  evenRow: string;
  filteredRow: string;
  alternateRows: boolean;
  dateProgressEnabled: boolean;
  gpsDateProgressEnabled: boolean;
  dimensionsProgressEnabled: boolean;
  sizeProgressEnabled: boolean;
  progressTransparency: number;
  rowVerticalGap: number;
}
const defaultDetailTablePreferences: DetailTablePreferences = {
  date: '#d18b24',
  gpsDate: '#287fc4',
  dimensions: '#16a085',
  size: '#8e63ce',
  selectedRow: '#d18b24',
  oddRow: '#ffffff',
  evenRow: '#f5f5f5',
  filteredRow: '#e8f1fb',
  alternateRows: true,
  dateProgressEnabled: true,
  gpsDateProgressEnabled: true,
  dimensionsProgressEnabled: true,
  sizeProgressEnabled: true,
  progressTransparency: 78,
  rowVerticalGap: 0
};

@Component({
  selector: 'app-images',
  imports: [
    ThumbnailComponent,
    TableColumnReorderDirective,
    TableColumnLockDirective,
    TableHeightResizeDirective,
    IconComponent,
    TitleComponent,
    CdkMenu,
    CdkMenuItem,
    CdkMenuTrigger,
    TimelineIndicatorsComponent,
    TextComponent ,
    ButtonTooltipDirective
  ],
  templateUrl: './images.component.html',
  styleUrl: './images.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    'tabindex': '0',
    '[style.--thumb-width.px]': 'dimensions().width',
    '[style.--thumb-height.px]': 'dimensions().height',
    '[style.--detail-thumb-width.px]': 'detailThumbnailWidth()',
    '[style.--detail-thumb-height.px]': 'detailThumbnailHeight()',
    '[style.--detail-row-gap.px]': 'detailPreferenceValues().rowVerticalGap',
    '[style.--detail-date-progress-color]': 'detailPreferenceValues().date',
    '[style.--detail-gps-date-progress-color]': 'detailPreferenceValues().gpsDate',
    '[style.--detail-dimensions-progress-color]': 'detailPreferenceValues().dimensions',
    '[style.--detail-size-progress-color]': 'detailPreferenceValues().size',
    '[style.--detail-selected-row-color]': 'detailPreferenceValues().selectedRow',
    '[style.--detail-odd-row-color]': 'detailPreferenceValues().oddRow',
    '[style.--detail-even-row-color]': 'detailPreferenceValues().evenRow',
    '[style.--detail-filtered-row-color]': 'detailPreferenceValues().filteredRow',
    '[class.detail-filter-active]': 'nameFilterActive()',
    '[style.--detail-progress-opacity]': '(100 - detailPreferenceValues().progressTransparency) + "%"',
    '[class.detail-alternate-rows]': 'detailPreferenceValues().alternateRows',
    '[class.detail-progress-date-disabled]': '!detailPreferenceValues().dateProgressEnabled',
    '[class.detail-progress-gps-date-disabled]': '!detailPreferenceValues().gpsDateProgressEnabled',
    '[class.detail-progress-dimensions-disabled]': '!detailPreferenceValues().dimensionsProgressEnabled',
    '[class.detail-progress-size-disabled]': '!detailPreferenceValues().sizeProgressEnabled'
  }
})
export class ImagesComponent {
  readonly formatNumber = formatNumber;
  private readonly elementRef = inject(ElementRef);
  private readonly ngZone = inject(NgZone);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly fileSystem = inject(FileSystem);
  private readonly processManager = inject(ProcessManager);
  private readonly cacheManager = inject(CacheManager);
  private readonly exif = inject(ExifService);
  protected readonly formatScanDateTime = (value: number | Date | string | null | undefined): string =>
    formatOsDateTime(value);

  readonly selectedBrowseRowPath = signal<string | null>(null);
  readonly keyboardFocusPath = signal<string | null>(null);
  private folderRowSelectionActive = false;
  private selectedDetailRowElement: HTMLElement | null = null;
  private selectedDetailRowPath: string | null = null;
  private keyboardNavigationKeyDown = false;
  private pendingKeyboardSelectionPath: string | null = null;
  private selectedFolderRowElement: HTMLElement | null = null;
  private detailSelectionProbeId = 0;

  private updateDetailFileSelection(path: string | null, row?: ThumbnailComponent, rowElement?: HTMLElement | null): void {
    if (path === this.selectedDetailRowPath && this.selectedDetailRowElement?.isConnected) return;

    this.selectedDetailRowElement?.classList.remove('selected-image');
    this.selectedDetailRowElement = null;
    this.selectedDetailRowPath = path;

    this.selectedFolderRowElement?.classList.remove('selected-folder-row');
    this.selectedFolderRowElement = null;

    if (!path) return;
    // Click handlers pass the row directly. Only external selection changes
    // need the fallback lookup; normal row selection stays O(1).
    const selectedRow = rowElement ?? row?.hostElement ?? (this.elementRef.nativeElement as HTMLElement)
      .querySelector<HTMLElement>(`tr[data-image-path="${CSS.escape(path)}"]`);
    if (selectedRow) {
      selectedRow.classList.add('selected-image');
      this.selectedDetailRowElement = selectedRow;
    }
  }

  private cancelPendingDetailKeyboardSelection(): void {
    this.pendingKeyboardSelectionPath = null;
    this.keyboardNavigationKeyDown = false;
  }

  private queueKeyboardSelection(path: string): void {
    this.pendingKeyboardSelectionPath = path;
    if (!this.keyboardNavigationKeyDown) this.flushKeyboardSelection();
  }

  private flushKeyboardSelection(): void {
    const path = this.pendingKeyboardSelectionPath;
    this.pendingKeyboardSelectionPath = null;
    if (!path) return;
    const startedAt = performance.now();
    this.ngZone.run(() => {
      this.selectedImagePathChanged.emit(path);
      console.info('[Gallery.keyboardSelection] committed', JSON.stringify({
        inAngularZone: NgZone.isInAngularZone(),
        emitMs: Math.round((performance.now() - startedAt) * 10) / 10
      }));
    });
  }

  private focusGalleryHost(): void {
    const host = this.elementRef.nativeElement as HTMLElement;
    if (host.ownerDocument.activeElement !== host) host.focus({ preventScroll: true });
  }

  protected readonly selectFolderRow = (path: string, row?: HTMLElement): void => {
    if (!path?.trim()) return;
    this.cancelPendingDetailKeyboardSelection();
    this.selectedDetailRowElement?.classList.remove('selected-image');
    this.selectedDetailRowElement = null;
    this.selectedDetailRowPath = null;
    this.selectedFolderRowElement?.classList.remove('selected-folder-row');
    this.selectedFolderRowElement = row ?? null;
    this.selectedFolderRowElement?.classList.add('selected-folder-row');
    this.folderRowSelectionActive = true;
    this.selectedBrowseRowPath.set(path);
    this.keyboardFocusPath.set(path);
    this.selectedImagePathChanged.emit(null);
    this.focusGalleryHost();
  };

  protected readonly openBrowseFolder = (path: string): void => {
    this.selectFolderRow(path);
    this.browseFolderOpen.emit(path);
  };

  protected readonly copyBrowseFolderPath = async (path: string): Promise<void> => {
    if (!path?.trim()) return;
    try {
      await navigator.clipboard.writeText(path);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : String(error));
    }
  };

  protected readonly openBrowseFolderPath = async (path: string): Promise<void> => {
    if (!path?.trim()) return;
    const error = await this.processManager.openPath(path);
    if (error) window.alert(error);
  };

  readonly openFolderWindowsContextMenu = async (event: MouseEvent, path: string): Promise<void> => {
    if (!path?.trim()) return;
    event.preventDefault();
    event.stopPropagation();
    this.selectFolderRow(path);
    try {
      await this.processManager.showWindowsContextMenu(path, event.screenX, event.screenY);
    } catch (error) {
      console.warn('[WindowsShellContextMenu] Could not open folder-row context menu:', error);
    }
  };

  protected readonly openFolderWindowsContextMenuFromAction = async (event: MouseEvent, path: string): Promise<void> => {
    if (!path?.trim()) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      await this.processManager.showWindowsContextMenu(path, event.screenX, event.screenY);
    } catch (error) {
      console.warn('[WindowsShellContextMenu] Could not open folder-row context menu:', error);
    }
  };

  readonly databaseScanState = this.exif.databaseScanState;
  readonly databaseScanRelevant = computed(() => {
    const scan = this.databaseScanState();
    const folder = (this.folderPath() ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const root = scan.directory.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return scan.phase !== 'idle' && !!folder && !!root
      && (folder === root || (scan.recursive && folder.startsWith(root + '/')));
  });
  readonly databaseScanFieldUpdateSummary = computed(() =>
    Object.entries(this.databaseScanState().fieldUpdateCounts)
      .map(([field, count]) => `${field} (${formatNumber(count)})`).join(' · ')
  );
  private readonly galleryCacheBuild = inject(GalleryCacheBuild);
  private galleryRenderProbeRequest = 0;

  protected readonly galleryState = inject(GalleryState);
  readonly dataSource = toSignal(this.galleryState.dataSource(), { initialValue: 'filesystem' as 'filesystem' | 'database' });
  readonly browseIncludeUnsupportedFiles = toSignal(this.galleryState.includeUnsupportedFiles(), { initialValue: false });
  readonly browseIncludeFilesRecursive = toSignal(this.galleryState.includeFilesRecursive(), { initialValue: false });
  readonly browseIncludeFolders = toSignal(this.galleryState.includeFolders(), { initialValue: false });
  private readonly configuration = inject(Configuration);
  readonly appConfig = toSignal(this.configuration.config(), { initialValue: null });
  readonly detailPreferenceDraft = signal<DetailTablePreferences>({ ...defaultDetailTablePreferences });
  readonly detailPreferencesOpen = signal(false);
  readonly detailPreferenceSections = signal<Record<string, boolean>>({ favorites: true, fontSize: true, indicators: true, backgrounds: true });
  readonly detailPreferenceFavorites = signal<Array<{ name: string; settings: DetailTablePreferences }>>([]);
  private readonly defaultDetailPreferenceFavorite = {
    name: 'Default',
    settings: { ...defaultDetailTablePreferences }
  };
  readonly detailPreferenceFavoriteName = signal('');
  readonly detailPreferenceFavoriteSelection = signal('');
  readonly detailPreferenceValues = computed<DetailTablePreferences>(() => {
    const preferences = this.appConfig()?.preferences;
    return {
      date: preferences?.galleryDetailDateProgressColor ?? defaultDetailTablePreferences.date,
      gpsDate: preferences?.galleryDetailGpsDateProgressColor ?? defaultDetailTablePreferences.gpsDate,
      dimensions: preferences?.galleryDetailDimensionsProgressColor ?? defaultDetailTablePreferences.dimensions,
      size: preferences?.galleryDetailSizeProgressColor ?? defaultDetailTablePreferences.size,
      selectedRow: preferences?.galleryDetailSelectedRowColor ?? defaultDetailTablePreferences.selectedRow,
      oddRow: preferences?.galleryDetailOddRowColor ?? defaultDetailTablePreferences.oddRow,
      evenRow: preferences?.galleryDetailEvenRowColor ?? defaultDetailTablePreferences.evenRow,
      filteredRow: preferences?.galleryDetailFilteredRowColor ?? defaultDetailTablePreferences.filteredRow,
      alternateRows: preferences?.galleryDetailAlternateRowColors ?? defaultDetailTablePreferences.alternateRows,
      dateProgressEnabled: preferences?.galleryDetailDateProgressEnabled ?? defaultDetailTablePreferences.dateProgressEnabled,
      gpsDateProgressEnabled: preferences?.galleryDetailGpsDateProgressEnabled ?? defaultDetailTablePreferences.gpsDateProgressEnabled,
      dimensionsProgressEnabled: preferences?.galleryDetailDimensionsProgressEnabled ?? defaultDetailTablePreferences.dimensionsProgressEnabled,
      sizeProgressEnabled: preferences?.galleryDetailSizeProgressEnabled ?? defaultDetailTablePreferences.sizeProgressEnabled,
      progressTransparency: preferences?.galleryDetailProgressTransparency ?? defaultDetailTablePreferences.progressTransparency,
      rowVerticalGap: Math.max(0, Math.min(24, preferences?.galleryDetailRowVerticalGap ?? defaultDetailTablePreferences.rowVerticalGap))
    };
  });

  private cacheStatusRequest = 0;
  private cacheAbortController: AbortController | null = null;
  private readonly cacheStatusPathRequests = new Map<string, number>();
  private keyboardNavigationRequest = 0;

  readonly cacheStatuses = signal<Map<string, CacheImageStatus>>(new Map());
  readonly cacheStatusLoading = signal(false);
  readonly cacheRunActive = signal(false);
  readonly cacheRunProgress = signal({ completed: 0, total: 0 });
  readonly cacheRunCurrentOperation = signal('');
  readonly cacheFolderActionActive = computed(() => this.cacheRunActive() || this.galleryCacheBuild.cacheRunActive());
  readonly cacheFolderActionProgress = computed(() =>
    this.cacheRunActive() ? this.cacheRunProgress() : this.galleryCacheBuild.cacheRunProgress()
  );
  readonly stopCacheFolderAction = (): void => this.galleryCacheBuild.cancelCacheBuild();
  private readonly cacheWorkerOperations = new Map<number, string>();
  private readonly setCacheWorkerOperation = (workerId: number, operation: string | null): void => {
    if (operation) this.cacheWorkerOperations.set(workerId, operation);
    else this.cacheWorkerOperations.delete(workerId);
    const currentOperations = [...this.cacheWorkerOperations.values()];
    const previousOutput = this.cacheRunCurrentOperation();
    const retainedErrors = previousOutput.split('\\n').filter(line => line.includes('] ERROR:'));
    this.cacheRunCurrentOperation.set([...currentOperations, ...retainedErrors].join('\\n'));
  };
  private readonly manualRefresh = signal(0);
  readonly thumbnailRefreshToken = computed(() => this.cacheManager.cacheRevision() + this.manualRefresh());
  readonly folderRefreshRequested = output<string>();
  readonly refreshGallery = async (): Promise<void> => {
    const folder = this.folderPath();
    this.manualRefresh.update(value => value + 1);
    if (folder) this.folderRefreshRequested.emit(folder);
    this.cacheUpdated.emit('');
  };

  readonly refreshCurrentDirectory = async (): Promise<void> => {
    const folder = this.folderPath()?.trim();
    if (!folder || this.cacheRunActive() || this.galleryCacheBuild.cacheRunActive()) return;

    const controller = new AbortController();
    this.cacheAbortController = controller;
    this.cacheRunActive.set(true);
    this.cacheRunProgress.set({ completed: 0, total: 0 });
    this.cacheRunCurrentOperation.set('Reading the current directory and checking missing GPS database values…');

    try {
      const images: FileInfo[] = [];
      let databaseScanComplete = true;
      if (this.galleryState.dataSourceValue() === 'database') {
        const scan = await this.cacheManager.scanGalleryDirectory(folder, false);
        if (controller.signal.aborted) return;
        databaseScanComplete = scan.complete;

        for (let offset = 0; offset < scan.files && !controller.signal.aborted; offset += 500) {
          const page = await this.cacheManager.getGalleryFilesPage(
            folder, false, this.includeUnsupportedFiles(), 'name', 'asc', offset, 500, '', 'ImagesComponent.refreshCurrentDirectory'
          );
          images.push(...page.files.filter(file =>
            supportedFileExtensions.includes(file.ext.toLowerCase().replace(/^\./, ''))
          ));
          this.cacheRunProgress.set({ completed: Math.min(scan.files, offset + page.files.length), total: scan.files });
          if (page.files.length < 500) break;
        }
      } else {
        this.cacheRunCurrentOperation.set('Reading the current directory from the file system…');
        const response = await this.fileSystem.readImages(folder, 'name', 'asc', this.includeUnsupportedFiles(), false);
        if (!response.success) throw new Error(response.errorMessage || `Could not read folder: ${folder}`);
        images.push(...response.data.filter(file =>
          supportedFileExtensions.includes(file.ext.toLowerCase().replace(/^\./, ''))
        ));
        this.cacheRunProgress.set({ completed: response.data.length, total: response.data.length });
      }
      if (controller.signal.aborted) return;

      let missingGpsImages: FileInfo[] = [];
      for (let offset = 0; offset < images.length && !controller.signal.aborted; offset += 500) {
        const batch = images.slice(offset, offset + 500);
        const statuses = await this.cacheManager.getImageCacheStatuses(
          batch.map(image => image.path),
          false,
          batch.map(image => ({
            path: image.path,
            size: image.size,
            modifiedAt: image.modifiedAt ?? image.createdAt
          }))
        );
        const statusByPath = new Map(statuses.map(status => [status.sourceName, status]));
        missingGpsImages.push(...batch.filter(image => {
          const status = statusByPath.get(image.path);
          return !status || (
            status.latitude === null && status.longitude === null && status.gpsTimestamp === null
          );
        }));
      }

      this.cacheRunProgress.set({ completed: 0, total: missingGpsImages.length });
      this.cacheRunCurrentOperation.set(
        missingGpsImages.length > 0
          ? `Adding missing GPS metadata for ${formatNumber(missingGpsImages.length)} files…`
          : 'No missing GPS coordinates found in the current directory.'
      );

      let nextIndex = 0;
      const gpsWorker = async (): Promise<void> => {
        while (nextIndex < missingGpsImages.length && !controller.signal.aborted) {
          const image = missingGpsImages[nextIndex++];
          const result = await this.exif.refreshGpsMetadata(image.path);
          if (!result.success) {
            console.warn('Could not supplement missing gallery GPS metadata:', image.path, result.errorMessage);
          }
          this.cacheRunProgress.update(progress => ({
            ...progress,
            completed: Math.min(progress.total, progress.completed + 1)
          }));
        }
      };
      await Promise.all(Array.from({ length: Math.min(8, missingGpsImages.length) }, () => gpsWorker()));

      if (this.galleryState.dataSourceValue() === 'filesystem') {
        // Reload the visible listing from the file system, matching the selected Browse source.
        this.galleryState.navigateTo(folder, false, true).subscribe();
      } else if (!databaseScanComplete) {
        console.warn('Current gallery directory scan was incomplete; stale database records were preserved:', folder);
      }
    } catch (error) {
      this.cacheRunCurrentOperation.set(`Directory refresh failed: ${error instanceof Error ? error.message : String(error)}`);
      console.error('Failed to refresh current gallery directory', folder, error);
    } finally {
      if (this.cacheAbortController === controller) this.cacheAbortController = null;
      this.cacheRunActive.set(false);
      this.manualRefresh.update(value => value + 1);
      this.cacheUpdated.emit('');
    }
  };
  private observer: IntersectionObserver | null = null;
  readonly locationDisplayNames = signal<Map<string, string>>(new Map());
  readonly reverseGeocodingStatus = signal<BackgroundReverseGeocodingStatus>({
    total: 0, resolved: 0, pending: 0, inProgress: 0, errors: 0,
    status: 'idle', paused: false, currentFilePath: null, currentDisplayName: null
  });

  /* Inputs */
  readonly images = input.required<FileInfo[] | null>();
  readonly browseFolders = input<Array<{ path: string; name: string; modifiedAt?: number; status: 'unverified' | 'normal' | 'cacheOnly' | 'empty' | 'noContent'; iconFilter: string }>>([]);
  readonly browseFolderOpen = output<string>();
  readonly nameFilter = input('');
  readonly nameFilterActive = input(false);
  readonly nameFilterChanged = output<string>();
  readonly nameFilterActiveChanged = output<boolean>();
  readonly detailFontSize = input(12);
  readonly detailFontSizeChanged = output<number>();
  readonly selectedImagePath = input<string | null>(null);
  readonly selectionVisibilityActive = input(false);
  readonly previewSelectionEnabled = input(false);
  readonly selectedImagePathChanged = output<string | null>();
  readonly visibleRowSelected = output<string>();
  readonly lastUsedPhotoPathSelected = output<string>();
  readonly cacheStats = input<CacheDirectoryStats>({ total: 0, thumbnails: 0, fullSizeConversions: 0, fullSizeConversionTotal: 0, gps: 0, hdr: 0, location: 0, thumbnailPaths: [], fullSizePaths: [] });
  readonly cacheStatsLoaded = input(false);
  readonly folderPath = input<string | null>(null);
  readonly includeUnsupportedFiles = input(false);
  readonly includeFilesRecursive = input(false);
  readonly loading = input(false);
  readonly sortBy = input<SortType>(allSortTypes[0]);
  readonly thumbSize = input<ThumbnailSize>(defaultThumbnailSize);
  readonly viewMode = input<GalleryViewMode>('thumbnails');
  readonly sortDirection = input<'asc' | 'desc'>('desc');
  readonly detailScrollTop = input(0);
  readonly detailViewportHeight = input(1200);
  readonly detailHeaderHeight = input(0);
  readonly detailFirstVisibleIndex = input(0);
  readonly windowStart = input(0);
  readonly totalFileCount = input(0);
  readonly totalFileCountKnown = input(false);
  readonly unfilteredFileCount = input<number | null>(null);
  readonly nameFilterCountLabel = computed(() => {
    const filteredCount = this.totalFileCountKnown() ? formatNumber(this.totalFileCount()) : '?';
    const allCount = this.unfilteredFileCount() === null ? '?' : formatNumber(this.unfilteredFileCount()!);
    return `${filteredCount} / ${allCount}`;
  });
  readonly thumbnailColumns = input(1);
  readonly thumbnailRowHeight = input(160);

  readonly activeDetailSortColumn = computed<DetailSortColumn>(() => this.sortBy() as DetailSortColumn);
  readonly activeDetailSortDirection = computed<'asc' | 'desc'>(() => this.sortDirection());
  readonly sortedDetailImages = computed(() => this.images() ?? []);
  readonly sortByChanged = output<SortType>();
  readonly sortDirChanged = output<'asc' | 'desc'>();

  protected readonly sortDetailBy = (column: DetailSortColumn): void => {
    const nextDirection = this.activeDetailSortColumn() === column
      ? this.activeDetailSortDirection() === 'asc' ? 'desc' : 'asc'
      : 'asc';
    this.sortByChanged.emit(column as SortType);
    this.sortDirChanged.emit(nextDirection);
  };

  protected readonly detailSortIndicator = (column: DetailSortColumn): string =>
    this.activeDetailSortColumn() !== column ? '↕' : this.activeDetailSortDirection() === 'asc' ? '▲' : '▼';

  protected readonly detailSortAriaSort = (column: DetailSortColumn): 'ascending' | 'descending' | 'none' =>
    this.activeDetailSortColumn() !== column ? 'none' : this.activeDetailSortDirection() === 'asc' ? 'ascending' : 'descending';

  /* Computed */
  readonly suffixFileCounts = computed(() => {
    const counts = new Map<string, number>();
    for (const image of this.images() ?? []) {
      const suffix = this.getSuffix(image.name);
      if (suffix) counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
    }
    return [...counts.entries()].sort(([left], [right]) =>
      left.localeCompare(right, undefined, { sensitivity: 'base' })
    );
  });
  readonly distinctSuffixes = computed(() => this.suffixFileCounts().map(([suffix]) => suffix));
  readonly distinctSuffixCount = computed(() => this.distinctSuffixes().length);
  readonly distinctSuffixTooltip = computed(() => {
    const suffixes = this.suffixFileCounts();
    const count = suffixes.length;
    const details = suffixes.map(([suffix, fileCount]) =>
      `${suffix} (${fileCount} ${fileCount === 1 ? 'file' : 'files'})`
    );
    const unsupportedCount = this.unsupportedSuffixCount();
    const unsupported = unsupportedCount > 0
      ? `\nUnsupported: ${unsupportedCount} (${this.unsupportedSuffixes().join(', ')})`
      : '';
    return `${count} suffix${count === 1 ? '' : 'es'} found: ${details.join(', ')}${unsupported}`;
  });
  readonly unsupportedSuffixCount = signal(0);
  readonly unsupportedSuffixes = signal<string[]>([]);
  private getSuffix(name: string): string {
    const fileName = name.split(/[\\\\/]/).pop() ?? name;
    const dotIndex = fileName.lastIndexOf('.');
    return dotIndex > 0 && dotIndex < fileName.length - 1
      ? fileName.slice(dotIndex + 1).toLocaleLowerCase()
      : '';
  }

  protected readonly refreshCacheStatus = async (sourcePath: string): Promise<void> => {
    if (!sourcePath) return;
    const requestVersion = (this.cacheStatusPathRequests.get(sourcePath) ?? 0) + 1;
    this.cacheStatusPathRequests.set(sourcePath, requestVersion);
    try {
      const image = (this.images() ?? []).find(item => item.path === sourcePath);
      const sourceMetadata = image ? [{ path: image.path, size: image.size, modifiedAt: image.modifiedAt ?? image.createdAt }] : [];
      const statuses = await this.cacheManager.getImageCacheStatuses([sourcePath], false, sourceMetadata);
      if (this.cacheStatusPathRequests.get(sourcePath) !== requestVersion) return;
      this.cacheStatuses.update(current => {
        const next = new Map(current);
        const status = statuses.find(item => item.sourceName === sourcePath);
        if (status) next.set(sourcePath, status);
        else next.delete(sourcePath);
        return next;
      });
    } catch (error) {
      console.error('Failed to refresh gallery cache status', sourcePath, error);
    }
  };

  readonly fullSizeConversionTotal = computed(() => this.cacheStats().fullSizeConversionTotal);
  readonly gpsDateComparisons = signal<Map<string, boolean | null>>(new Map());
  readonly gpsDateDifferenceCount = computed(() =>
    [...this.gpsDateComparisons().values()].filter(differs => differs === true).length
  );

  private createGpsDateComparisons(
    images: FileInfo[],
    statuses: Map<string, CacheImageStatus>
  ): Map<string, boolean | null> {
    const comparisons = new Map<string, boolean | null>();
    for (const image of images) {
      const gpsTimestamp = statuses.get(image.path)?.gpsTimestamp;
      const modifiedAt = image.modifiedAt;
      if (gpsTimestamp === null || gpsTimestamp === undefined || !Number.isFinite(gpsTimestamp)
        || typeof modifiedAt !== 'number' || !Number.isFinite(modifiedAt)) {
        comparisons.set(image.path, null);
        continue;
      }
      // GPS timestamps are stored in whole seconds; compare at the same precision.
      comparisons.set(image.path, Math.floor(gpsTimestamp) !== Math.floor(modifiedAt / 1000));
    }
    return comparisons;
  }

  private cacheStatusFolderKey = '';
  private cacheStatusImagesRef: FileInfo[] | null = null;
  private cacheStatusRefreshToken = -1;
  private cacheStatusImageMetadata = new Map<string, string>();

  readonly detailValueRanges = computed(() => {
    const images = this.images() ?? [];
    const statuses = this.cacheStatuses();
    let minDate = Infinity, maxDate = -Infinity;
    let minGpsDate = Infinity, maxGpsDate = -Infinity;
    let minSize = Infinity, maxSize = -Infinity;
    let minDimensionArea = Infinity, maxDimensionArea = -Infinity;

    for (const image of images) {
      const date = image.modifiedAt;
      if (typeof date === 'number' && Number.isFinite(date)) {
        minDate = Math.min(minDate, date);
        maxDate = Math.max(maxDate, date);
      }
      const gpsDate = statuses.get(image.path)?.gpsTimestamp;
      if (typeof gpsDate === 'number' && Number.isFinite(gpsDate)) {
        minGpsDate = Math.min(minGpsDate, gpsDate);
        maxGpsDate = Math.max(maxGpsDate, gpsDate);
      }
      const size = image.size;
      if (typeof size === 'number' && Number.isFinite(size)) {
        minSize = Math.min(minSize, size);
        maxSize = Math.max(maxSize, size);
      }
      const status = statuses.get(image.path);
      const width = status?.width ?? 0;
      const height = status?.height ?? 0;
      if (width > 0 && height > 0) {
        const area = width * height;
        minDimensionArea = Math.min(minDimensionArea, area);
        maxDimensionArea = Math.max(maxDimensionArea, area);
      }
    }

    return {
      date: Number.isFinite(minDate) ? [minDate, maxDate] as const : null,
      gpsDate: Number.isFinite(minGpsDate) ? [minGpsDate, maxGpsDate] as const : null,
      dimensions: Number.isFinite(minDimensionArea) ? [minDimensionArea, maxDimensionArea] as const : null,
      size: Number.isFinite(minSize) ? [minSize, maxSize] as const : null
    };
  });

  readonly detailProgressByPath = computed(() => {
    const images = this.images() ?? [];
    const statuses = this.cacheStatuses();
    const ranges = this.detailValueRanges();
    const percentage = (value: number | null | undefined, range: readonly [number, number] | null): number | null => {
      if (typeof value !== 'number' || !Number.isFinite(value) || !range) return null;
      const [min, max] = range;
      return max === min ? 50 : Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100));
    };

    const result = new Map<string, { date: number | null; gpsDate: number | null; dimensions: number | null; size: number | null }>();
    for (const image of images) {
      const gpsDate = statuses.get(image.path)?.gpsTimestamp;
      const status = statuses.get(image.path);
      const width = status?.width ?? 0;
      const height = status?.height ?? 0;
      const area = width > 0 && height > 0 ? width * height : null;
      result.set(image.path, {
        date: percentage(image.modifiedAt, ranges.date),
        gpsDate: percentage(gpsDate, ranges.gpsDate),
        dimensions: percentage(area, ranges.dimensions),
        size: percentage(image.size, ranges.size)
      });
    }
    return result;
  });

  readonly detailSummary = computed(() => {
    const images = this.images() ?? [];
    const ranges = this.detailValueRanges();
    const dimensionValues = images.map(image => {
      const status = this.cacheStatuses().get(image.path);
      const width = status?.width ?? 0;
      const height = status?.height ?? 0;
      return { width, height, area: width * height };
    }).filter(value => value.width > 0 && value.height > 0);

    const formatSize = (bytes: number) => {
      if (bytes < 1024) return `${formatNumber(bytes)} B`;
      const units = ['KB', 'MB', 'GB', 'TB'];
      let value = bytes / 1024;
      let unit = 0;
      while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
      return `${formatDecimalNumber(value)} ${units[unit]}`;
    };
    const minDimensions = dimensionValues.length
      ? dimensionValues.reduce((min, value) => value.area < min.area ? value : min)
      : null;
    const maxDimensions = dimensionValues.length
      ? dimensionValues.reduce((max, value) => value.area > max.area ? value : max)
      : null;
    return {
      date: ranges.date
        ? [formatOsDateTime(ranges.date[0]), formatOsDateTime(ranges.date[1])]
        : ['—', '—'],
      gpsDate: ranges.gpsDate
        ? [formatOsDateTime(ranges.gpsDate[0] * 1000), formatOsDateTime(ranges.gpsDate[1] * 1000)]
        : ['—', '—'],
      size: ranges.size
        ? [formatSize(ranges.size[0]), formatSize(ranges.size[1])]
        : ['—', '—'],
      dimensions: [
        minDimensions ? `${formatNumber(minDimensions.width)} × ${formatNumber(minDimensions.height)}` : '—',
        maxDimensions ? `${formatNumber(maxDimensions.width)} × ${formatNumber(maxDimensions.height)}` : '—'
      ]
    };
  });
  readonly dimensions = computed(() => thumbnailDimensions[this.thumbSize()]);
  // The full-resolution thumbnail resource is generated with a 512 px long edge.
  readonly thumbnailResolutionPercent = computed(() =>
    Math.round((Math.max(this.dimensions().width, this.dimensions().height) / 512) * 100)
  );
  readonly detailThumbnailWidth = computed(() => {
    const width = this.dimensions().width;
    // Keep the Details preview independently scaled from the thumbnail grid.
    return Math.round(24 + ((width - 96) / (512 - 96)) * 296);
  });
  readonly detailThumbnailHeight = computed(() => Math.round(this.detailThumbnailWidth() * 0.75));
  readonly detailVirtualRowContentHeight = computed(() => {
    const textHeight = Math.ceil(this.detailFontSize() * 1.25);
    // Text-only Details rows have no thumbnail cell to reserve image height.
    // Their CSS fixes all cells to a single text line, so the virtual row pitch
    // must use that same line height rather than the hidden thumbnail size.
    return this.viewMode() === 'details-no-thumbnails'
      ? textHeight
      : Math.max(textHeight, this.detailThumbnailHeight());
  });
  // A rendered row contains its content plus the shared 5px top/bottom cell padding.
  // Virtual spacer cells have zero padding, so their explicit height represents
  // exactly the number of omitted rows multiplied by this pitch.
  readonly detailVirtualRowHeight = computed(() =>
    this.detailVirtualRowContentHeight() + 10 + this.detailPreferenceValues().rowVerticalGap
  );
  private readonly detailVirtualOverscan = 12;
  readonly detailVirtualCount = computed(() =>
    Math.max(1, Math.ceil(Math.max(200, this.detailViewportHeight()) / this.detailVirtualRowHeight()) + this.detailVirtualOverscan * 2)
  );
  readonly detailVirtualStart = computed(() => {
    if (this.galleryState.dataSourceValue() === 'filesystem') return 0;
    // The database source renders a bounded window with DOM overscan.
    const globalRequested = Math.max(0, this.detailFirstVisibleIndex() - this.detailVirtualOverscan);
    const localRequested = Math.max(0, globalRequested - this.windowStart());
    return Math.min(localRequested, Math.max(0, this.sortedDetailImages().length - this.detailVirtualCount()));
  });
  readonly visibleDetailImages = computed(() => {
    const images = this.sortedDetailImages();
    // Filesystem mode intentionally renders every file; no DOM virtualization.
    if (this.galleryState.dataSourceValue() === 'filesystem') return images;
    return images.slice(this.detailVirtualStart(), this.detailVirtualStart() + this.detailVirtualCount());
  });
  readonly detailImageIndexStart = computed(() =>
    this.galleryState.dataSourceValue() === 'filesystem'
      ? 0
      : this.windowStart() + this.detailVirtualStart()
  );
  readonly thumbnailImageIndexStart = computed(() =>
    this.galleryState.dataSourceValue() === 'filesystem'
      ? 0
      : this.windowStart() + this.thumbnailVirtualStart()
  );
  readonly detailVirtualTopSpacer = computed(() =>
    this.galleryState.dataSourceValue() === 'filesystem'
      ? 0
      : (this.windowStart() + this.detailVirtualStart()) * this.detailVirtualRowHeight()
  );
  readonly detailVirtualBottomSpacer = computed(() => {
    if (this.galleryState.dataSourceValue() === 'filesystem') return 0;
    // The database window is bounded, so its scroll surface represents the
    // complete result set and can request subsequent windows.
    const renderedTotal = Math.max(this.totalFileCount(), this.windowStart() + this.sortedDetailImages().length);
    return Math.max(0,
      renderedTotal - this.windowStart() - this.detailVirtualStart() - this.visibleDetailImages().length
    ) * this.detailVirtualRowHeight();
  });
  private readonly thumbnailVirtualOverscanRows = 2;
  readonly thumbnailVirtualGlobalStart = computed(() => {
    if (this.galleryState.dataSourceValue() === 'filesystem') return 0;
    const columns = Math.max(1, this.thumbnailColumns());
    const rowHeight = Math.max(1, this.thumbnailRowHeight());
    const firstVisibleRow = Math.max(0, Math.floor(this.detailScrollTop() / rowHeight));
    const firstRenderedRow = Math.max(0, firstVisibleRow - this.thumbnailVirtualOverscanRows);
    return Math.max(0, firstRenderedRow * columns - this.browseFolders().length);
  });
  readonly thumbnailVirtualStart = computed(() => {
    if (this.galleryState.dataSourceValue() === 'filesystem') return 0;
    // Keep the requested global slice independent from the currently loaded
    // DB page. If the viewport has moved beyond that page, render no stale
    // tail item while the matching page is being fetched.
    return Math.min(
      Math.max(0, this.thumbnailVirtualGlobalStart() - this.windowStart()),
      this.images()?.length ?? 0
    );
  });
  private readonly folderBrowseEntries = computed<BrowseEntry[]>(() =>
    this.browseFolders().map(folder => ({
      path: folder.path,
      image: {
        path: folder.path,
        name: folder.name,
        parent: this.folderPath() ?? '',
        ext: '',
        isDirectory: true,
        createdAt: folder.modifiedAt ?? 0,
        modifiedAt: folder.modifiedAt,
        size: 0
      },
      isDirectory: true,
      folderIconFilter: folder.iconFilter
    }))
  );
  readonly detailBrowseEntries = computed<BrowseEntry[]>(() => [
    ...this.folderBrowseEntries(),
    ...this.visibleDetailImages().map(image => ({ path: image.path, image, isDirectory: false, folderIconFilter: '' }))
  ]);
  readonly thumbnailBrowseEntries = computed<BrowseEntry[]>(() => [
    ...this.folderBrowseEntries(),
    ...this.visibleThumbnailImages().map(image => ({ path: image.path, image, isDirectory: false, folderIconFilter: '' }))
  ]);

  readonly visibleThumbnailImages = computed(() => {
    const images = this.images() ?? [];
    // Filesystem mode intentionally renders every tile; no DOM virtualization.
    if (this.galleryState.dataSourceValue() === 'filesystem') return images;
    const columns = Math.max(1, this.thumbnailColumns());
    const rowsInViewport = Math.ceil(Math.max(200, this.detailViewportHeight()) / Math.max(1, this.thumbnailRowHeight()));
    const count = (rowsInViewport + this.thumbnailVirtualOverscanRows * 2 + 1) * columns;
    const start = this.thumbnailVirtualStart();
    return images.slice(start, start + count);
  });
  readonly thumbnailVirtualNeedsTopSpacer = computed(() => {
    if (this.galleryState.dataSourceValue() === 'filesystem') return false;
    const fileStart = this.thumbnailVirtualGlobalStart();
    if (fileStart <= 0) return false;
    const columns = Math.max(1, this.thumbnailColumns());
    const folderCount = this.browseFolders().length;
    const globalStartRow = Math.floor((folderCount + fileStart) / columns);
    const folderEndRow = Math.ceil(folderCount / columns);
    // A zero-height full-width spacer is still needed when the virtual window
    // starts on the first row after the folder prefix; it moves that window to
    // the correct flex row without creating a folder-specific cell.
    return globalStartRow >= folderEndRow;
  });
  readonly thumbnailVirtualTopSpacer = computed(() => {
    if (this.galleryState.dataSourceValue() === 'filesystem') return 0;
    const columns = Math.max(1, this.thumbnailColumns());
    const folderCount = this.browseFolders().length;
    const globalStart = folderCount + this.thumbnailVirtualGlobalStart();
    const folderEndRow = Math.ceil(folderCount / columns);
    const renderedStartRow = Math.floor(globalStart / columns);
    return Math.max(0, renderedStartRow - folderEndRow) * this.thumbnailRowHeight();
  });
  // A bounded window can begin between grid rows (for example file 251
  // when the column count is six). Invisible leading cells preserve each
  // file's absolute row/column position in the flex grid.
  readonly thumbnailVirtualLeadingSpacers = computed(() => {
    if (this.galleryState.dataSourceValue() === 'filesystem') return [];
    const columns = Math.max(1, this.thumbnailColumns());
    const fileStart = this.thumbnailVirtualGlobalStart();
    const folderCount = this.browseFolders().length;
    const combinedStart = folderCount + fileStart;
    const leadingCells = this.thumbnailVirtualNeedsTopSpacer()
      ? combinedStart % columns
      : fileStart % columns;
    return Array.from({ length: leadingCells }, (_, index) => index);
  });
  readonly thumbnailVirtualBottomSpacer = computed(() => {
    if (this.galleryState.dataSourceValue() === 'filesystem') return 0;
    const columns = Math.max(1, this.thumbnailColumns());
    const folderCount = this.browseFolders().length;
    const totalRows = Math.ceil((folderCount + this.totalFileCount()) / columns);
    const renderedEndRow = Math.ceil((folderCount + this.thumbnailVirtualGlobalStart() + this.visibleThumbnailImages().length) / columns);
    return Math.max(0, totalRows - renderedEndRow) * this.thumbnailRowHeight();
  });
  readonly isDateSorted = computed(() => this.sortBy() === 'date');
  // Keep the year/month layout for small folders; larger date-sorted folders use
  // the same virtualized flat list as every other sort mode.
  readonly useGroupedDateLayout = computed(() =>
    this.isDateSorted() && this.totalFileCount() <= 100 && this.totalFileCount() <= (this.images()?.length ?? 0)
  );
  readonly groupedImages = computed<YearGroup[]>(() => {
    if (!this.isDateSorted()) {
      return [];
    }
    const images = this.images();
    const groups = groupImagesByYearAndMonth(images);
    return groups;
  });

  /* Signals */
  readonly activeSectionId = signal<string | null>(null);

  private readonly displayedImages = computed(() =>
    this.viewMode() === 'details' || this.viewMode() === 'details-no-thumbnails'
      ? this.sortedDetailImages()
      : (this.images() ?? [])
  );
  private readonly displayedImageIndexByPath = computed(() => {
    const indices = new Map<string, number>();
    this.displayedImages().forEach((image, index) => indices.set(image.path, index));
    return indices;
  });

  protected readonly imageRowNumber = (image: FileInfo): number => {
    const index = this.sortedDetailImages().findIndex(item => item.path === image.path);
    return index >= 0 ? index + 1 : this.windowStart() + 1;
  };

  protected readonly selectThumbnail = (image: FileInfo): void => {
    if (image.isDirectory) {
      this.selectFolderRow(image.path);
      return;
    }
    this.cancelPendingDetailKeyboardSelection();
    // Thumbnail components can report the same click through overlapping
    // pointer/click paths. Ignore a duplicate once this tile is already the
    // active selection, including its external Image-tab target.
    if (this.selectedBrowseRowPath() === image.path && this.selectedImagePath() === image.path) return;
    this.folderRowSelectionActive = false;
    this.selectedBrowseRowPath.set(image.path);
    this.keyboardFocusPath.set(image.path);
    // Forward the selected path immediately; the parent Image tab can be
    // clicked before the signal-driven synchronization effect runs.
    this.selectedImagePathChanged.emit(image.path);
    this.lastUsedPhotoPathSelected.emit(image.path);
    this.focusGalleryHost();
    // The parent selection event exists only to update the optional Preview panel.
    // Avoid marking the 1,000+ row gallery subtree dirty when Preview is disabled.
    if (this.previewSelectionEnabled()) this.selected.emit(image);
  };

  protected readonly openThumbnail = (image: FileInfo): void => {
    if (image.isDirectory) {
      this.openBrowseFolder(image.path);
      return;
    }
    this.selectThumbnail(image);
    this.openRequested.emit(image);
  };

  protected readonly onDetailRowSelected = (
    image: FileInfo,
    row?: ThumbnailComponent,
    source: 'clicked' | 'rowSelected' | 'unknown' = 'unknown'
  ): void => {
    if (image.isDirectory) {
      this.selectFolderRow(image.path, row?.hostElement);
      return;
    }
    const probeId = ++this.detailSelectionProbeId;
    const startedAt = performance.now();
    const inAngularZone = NgZone.isInAngularZone();
    this.cancelPendingDetailKeyboardSelection();

    // A row can report the same selection through more than one interaction
    // path. Record duplicate notifications so overlapping event routes are visible.
    if (this.selectedDetailRowPath === image.path && this.selectedDetailRowElement?.isConnected) {
      console.info('[Gallery.detailSelection] duplicate ' + JSON.stringify({
        probeId, source, path: image.path,
        elapsedMs: Math.round((performance.now() - startedAt) * 10) / 10
      }));
      return;
    }

    this.folderRowSelectionActive = false;
    const domUpdateStartedAt = performance.now();
    this.updateDetailFileSelection(image.path, row);
    this.selectedBrowseRowPath.set(image.path);
    this.keyboardFocusPath.set(image.path);
    const domUpdateMs = performance.now() - domUpdateStartedAt;

    // A clicked row is already visible. Let ImageGrid skip its deferred
    // viewport-restoration measurements for this selection.
    if (source === 'clicked') this.visibleRowSelected.emit(image.path);

    // Keep the Image tab's explicit-open target in sync with row selection.
    const selectedPathStartedAt = performance.now();
    this.selectedImagePathChanged.emit(image.path);
    const selectedPathEmitMs = performance.now() - selectedPathStartedAt;

    // Last-used tracking is limited to explicit row/tile selection, not folder
    // navigation or keyboard navigation.
    const lastUsedStartedAt = performance.now();
    this.lastUsedPhotoPathSelected.emit(image.path);
    const lastUsedEmitMs = performance.now() - lastUsedStartedAt;

    // The native table retains focus; key events bubble to the gallery host.
    const selectedEmitStartedAt = performance.now();
    if (this.previewSelectionEnabled()) this.selected.emit(image);
    const selectedEmitMs = performance.now() - selectedEmitStartedAt;
    const handlerMs = performance.now() - startedAt;

    afterNextRender(() => {
      console.info('[Gallery.detailSelection] completed ' + JSON.stringify({
        probeId,
        source,
        path: image.path,
        inAngularZone,
        domUpdateMs: Math.round(domUpdateMs * 10) / 10,
        selectedPathEmitMs: Math.round(selectedPathEmitMs * 10) / 10,
        lastUsedEmitMs: Math.round(lastUsedEmitMs * 10) / 10,
        selectedEmitMs: Math.round(selectedEmitMs * 10) / 10,
        handlerMs: Math.round(handlerMs * 10) / 10,
        throughRenderMs: Math.round((performance.now() - startedAt) * 10) / 10
      }));
    }, { injector: this.injector });
  };

  readonly detailColumnWidths = signal<Record<number, number>>({});
  readonly detailColumnKeys = [
    'number', 'actions', 'thumbnail', 'name', 'date', 'gpsDate', 'dimensions', 'size',
    'suffix', 'gps', 'location', 'path', 'dynamicRange', 'thumbnailStatus', 'fullSize'
  ];

  @HostListener('table-column-lock-change', ['$event'])
  protected onDetailColumnLockChange(event: Event): void {
    const detail = (event as CustomEvent<{ columnKey: string; locked: boolean; width: number }>).detail;
    if (!detail) return;
    const index = this.detailColumnKeys.indexOf(detail.columnKey) - 2;
    if (index < -2 || index > 12) return;
    if (detail.locked) {
      this.detailColumnWidths.update(current => ({
        ...current,
        [index]: index === 0 ? detail.width - this.detailThumbnailWidth() - 4 : detail.width
      }));
      return;
    }
    this.detailColumnWidths.update(current => {
      const next = { ...current };
      delete next[index];
      return next;
    });
  }

  readonly detailColumnOrder = computed<string[]>(() => {
    const keys = this.detailColumnKeys;
    const saved = this.appConfig()?.system.tableColumnOrders?.['browse-details'] ?? [];
    const valid = saved.filter(key => keys.includes(key));
    return [...valid, ...keys.filter(key => !valid.includes(key))];
  });

  protected saveDetailColumnOrder(order: string[]): void {
    const tableColumnOrders = {
      ...(this.appConfig()?.system.tableColumnOrders ?? {}),
      'browse-details': order
    };
    this.configuration.updateSystemConfig({ tableColumnOrders });
  }
  readonly detailActionsColumnPosition = computed<'left' | 'right'>(() => 'left');

  // Relative paths are displayed in every Details row. Compute them when the
  // folder or file list changes, not again for every row on every selection-
  // driven change-detection pass.
  private readonly relativeDetailPaths = computed(() => {
    const root = (this.folderPath() ?? '').replace(/[\\/]+$/, '');
    const normalizedRoot = root.replace(/\\/g, '/').toLocaleLowerCase();
    const paths = new Map<string, string>();

    for (const image of this.images() ?? []) {
      const parent = (image.parent ?? '').replace(/[\\/]+$/, '');
      if (!root || !parent) {
        paths.set(image.path, parent || '');
        continue;
      }

      const normalizedParent = parent.replace(/\\/g, '/');
      const lowerParent = normalizedParent.toLocaleLowerCase();
      if (lowerParent === normalizedRoot) {
        paths.set(image.path, '.');
      } else if (lowerParent.startsWith(normalizedRoot + '/')) {
        paths.set(image.path, normalizedParent.slice(normalizedRoot.length + 1).replace(/\//g, '\\'));
      } else {
        paths.set(image.path, parent);
      }
    }

    return paths;
  });

  protected readonly relativeDetailPath = (image: FileInfo): string =>
    this.relativeDetailPaths().get(image.path) ?? image.parent ?? '';


  requestBrowseDataSourceSwitch(): void {
    const current = this.dataSource();
    const next = current === 'filesystem' ? 'database' : 'filesystem';
    const currentLabel = current === 'filesystem' ? 'FILE' : 'DB';
    const nextLabel = next === 'filesystem' ? 'FILE' : 'DB';
    if (!window.confirm(`Switch Browse from ${currentLabel} to ${nextLabel}? The current folder will be refreshed.`)) return;
    this.galleryState.setDataSource(next);
  }

  openDetailPreferences(): void {
    this.detailPreferenceDraft.set({ ...this.detailPreferenceValues() });
    this.detailPreferenceSections.set({ browse: true, favorites: true, fontSize: true, indicators: true, backgrounds: true, ...(this.appConfig()?.system.galleryDetailPreferenceSections ?? {}) });
    const favorites = this.appConfig()?.system.galleryDetailPreferencesFavorites ?? [this.defaultDetailPreferenceFavorite];
    this.detailPreferenceFavorites.set(favorites as Array<{ name: string; settings: DetailTablePreferences }>);
    this.detailPreferenceFavoriteName.set('');
    this.detailPreferenceFavoriteSelection.set('');
    this.detailPreferencesOpen.set(true);
    requestAnimationFrame(() => {
      const host = this.elementRef.nativeElement as HTMLElement;
      const backdrop = host.querySelector<HTMLElement>('.detail-preferences-backdrop');
      // The gallery table lives inside clipped/scrollable containers. Move the
      // modal backdrop to the document body so its fixed viewport layer covers
      // the entire window and is not clipped by the table's ancestors.
      if (backdrop && backdrop.parentElement !== host.ownerDocument.body) {
        host.ownerDocument.body.appendChild(backdrop);
      }
      const dialog = backdrop?.querySelector<HTMLElement>('.detail-preferences-dialog');
      const okButton = dialog?.querySelector<HTMLButtonElement>('.detail-preferences-ok');
      okButton?.focus();
    });
  }

  protected readonly onDetailPreferencesFooterKeydown = (event: KeyboardEvent): void => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const current = event.currentTarget as HTMLButtonElement;
    const buttons = Array.from(current.closest('footer')?.querySelectorAll<HTMLButtonElement>('button:not([disabled])') ?? []);
    const index = buttons.indexOf(current);
    if (index < 0) return;
    event.preventDefault();
    event.stopPropagation();
    buttons[event.key === 'ArrowRight' ? Math.min(buttons.length - 1, index + 1) : Math.max(0, index - 1)].focus();
  };

  protected readonly onDetailPreferenceSectionToggle = (key: string, event: Event): void => {
    const open = (event.currentTarget as HTMLDetailsElement | null)?.open ?? false;
    const next = { ...this.detailPreferenceSections(), [key]: open };
    this.detailPreferenceSections.set(next);
    this.configuration.updateSystemConfig({ galleryDetailPreferenceSections: next });
  };

  protected updateDetailRowVerticalGap(value: number): void {
    this.detailPreferenceDraft.update(current => ({ ...current, rowVerticalGap: Math.max(0, Math.min(24, Math.round(value))) }));
  }

  protected applyDetailPreferenceFavorite(name: string): void {
    this.detailPreferenceFavoriteSelection.set(name);
    const favorite = this.detailPreferenceFavorites().find(item => item.name === name);
    if (favorite) this.detailPreferenceDraft.set({ ...defaultDetailTablePreferences, ...favorite.settings });
  }

  protected addDetailPreferenceFavorite(): void {
    const name = this.detailPreferenceFavoriteName().trim();
    if (!name) return;
    const favorite = { name, settings: { ...this.detailPreferenceDraft() } };
    const favorites = [...this.detailPreferenceFavorites()];
    const existingIndex = favorites.findIndex(item => item.name.toLocaleLowerCase() === name.toLocaleLowerCase());
    if (existingIndex >= 0) favorites[existingIndex] = favorite;
    else favorites.push(favorite);
    this.detailPreferenceFavorites.set(favorites);
    this.detailPreferenceFavoriteSelection.set(name);
    this.configuration.updateSystemConfig({ galleryDetailPreferencesFavorites: favorites as unknown as Array<{ name: string; settings: Record<string, unknown> }> });
  }

  protected removeDetailPreferenceFavorite(): void {
    const selectedName = this.detailPreferenceFavoriteSelection();
    if (!selectedName) return;
    const favorites = this.detailPreferenceFavorites().filter(item => item.name !== selectedName);
    this.detailPreferenceFavorites.set(favorites);
    this.detailPreferenceFavoriteSelection.set('');
    this.configuration.updateSystemConfig({ galleryDetailPreferencesFavorites: favorites as unknown as Array<{ name: string; settings: Record<string, unknown> }> });
  }

  protected updateDetailPreferenceColor(key: DetailTableColorKey, value: string): void {
    if (!/^#[0-9a-fA-F]{6}$/.test(value)) return;
    this.detailPreferenceDraft.update(current => ({ ...current, [key]: value }));
  }

  protected updateDetailPreferenceToggle(key: 'alternateRows' | 'dateProgressEnabled' | 'gpsDateProgressEnabled' | 'dimensionsProgressEnabled' | 'sizeProgressEnabled', value: boolean): void {
    this.detailPreferenceDraft.update(current => ({ ...current, [key]: value }));
  }

  protected updateDetailProgressTransparency(value: number): void {
    this.detailPreferenceDraft.update(current => ({ ...current, progressTransparency: Math.max(0, Math.min(100, value)) }));
  }

  protected cancelDetailPreferences(): void {
    this.detailPreferencesOpen.set(false);
  }

  protected saveDetailPreferences(): void {
    const preferences = this.detailPreferenceDraft();
    this.configuration.updatePreferencesConfig({
      galleryDetailDateProgressColor: preferences.date,
      galleryDetailGpsDateProgressColor: preferences.gpsDate,
      galleryDetailDimensionsProgressColor: preferences.dimensions,
      galleryDetailSizeProgressColor: preferences.size,
      galleryDetailSelectedRowColor: preferences.selectedRow,
      galleryDetailOddRowColor: preferences.oddRow,
      galleryDetailEvenRowColor: preferences.evenRow,
      galleryDetailFilteredRowColor: preferences.filteredRow,
      galleryDetailAlternateRowColors: preferences.alternateRows,
      galleryDetailDateProgressEnabled: preferences.dateProgressEnabled,
      galleryDetailGpsDateProgressEnabled: preferences.gpsDateProgressEnabled,
      galleryDetailDimensionsProgressEnabled: preferences.dimensionsProgressEnabled,
      galleryDetailSizeProgressEnabled: preferences.sizeProgressEnabled,
      galleryDetailProgressTransparency: preferences.progressTransparency,
      galleryDetailRowVerticalGap: preferences.rowVerticalGap
    });
    this.detailPreferencesOpen.set(false);
  }


  protected requestOpenFolderPath(): void {
    this.openFolderPathRequested.emit();
  }

  protected requestCopyFolderPath(): void {
    this.copyFolderPathRequested.emit();
  }

  protected requestCacheDisplayedFiles(): void {
    void this.cacheDisplayedFiles();
  }

  protected requestReCacheDisplayedFiles(): void {
    this.reCacheDisplayedFiles();
  }

  protected requestRefreshFolder(): void {
    void this.refreshGallery();
  }

  startColumnResize(event: PointerEvent, _columnIndex: number): void {
    const handle = event.currentTarget as HTMLElement;
    const cell = handle.closest('th') as HTMLTableCellElement | null;
    const table = handle.closest('table.detail-native-table') as HTMLTableElement | null;
    if (!table || !cell) return;

    const columnKey = cell.dataset['tableColumnKey'];
    const targetIndex = columnKey ? this.detailColumnKeys.indexOf(columnKey) - 2 : -99;
    if (!columnKey || targetIndex < -2 || targetIndex > 12) return;

    const initialThumbWidth = this.detailThumbnailWidth();
    const columns = Array.from(table.querySelectorAll<HTMLTableColElement>(':scope > colgroup > col[data-table-column-key]'));
    const startWidth = cell.getBoundingClientRect().width;
    const minimumWidth = targetIndex === -2 ? 32 : targetIndex === -1 ? 44
      : targetIndex === 0 ? initialThumbWidth + 4
      : targetIndex === 8 ? 0 : targetIndex >= 10 ? 80 : 40;
    if (!Number.isFinite(startWidth) || startWidth <= 0) return;

    // Browse uses a visual guide while dragging. Writing the <col> width or
    // CSS variable on every pointermove forces the complete native table to
    // recalculate its intrinsic layout and makes pointer events arrive late.
    const view = table.ownerDocument.defaultView;
    if (!view || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();

    const headerRect = cell.getBoundingClientRect();
    const tableRect = table.getBoundingClientRect();
    const guide = table.ownerDocument.createElement('div');
    guide.className = 'table-column-resize-guide';
    Object.assign(guide.style, {
      position: 'fixed',
      left: `${headerRect.right}px`,
      top: `${headerRect.top}px`,
      width: '2px',
      height: `${Math.max(headerRect.height, tableRect.height)}px`,
      background: 'var(--color-accent-default, #2688e8)',
      pointerEvents: 'none',
      zIndex: '10000',
      willChange: 'transform'
    });
    table.ownerDocument.body.appendChild(guide);

    const startX = event.clientX;
    const pointerId = event.pointerId;
    const probeStartedAt = performance.now();
    let latestDeltaX = 0;
    let pendingFrame = 0;
    let moveCount = 0;
    let frameCount = 0;
    let maxMoveHandlerMs = 0;
    let maxMoveGapMs = 0;
    let previousMoveAt = probeStartedAt;
    let maxFrameUpdateMs = 0;

    console.info('[TableResizeTrace] browse-guide-start ' + JSON.stringify({
      columnKey,
      startWidth: Math.round(startWidth * 10) / 10,
      minimumWidth,
      pointerId,
      headerHeight: Math.round(headerRect.height * 10) / 10,
      tableHeight: Math.round(tableRect.height * 10) / 10
    }));

    const onMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return;
      const moveStartedAt = performance.now();
      maxMoveGapMs = Math.max(maxMoveGapMs, moveStartedAt - previousMoveAt);
      previousMoveAt = moveStartedAt;
      moveCount++;
      latestDeltaX = moveEvent.clientX - startX;
      if (!pendingFrame) {
        pendingFrame = view.requestAnimationFrame(() => {
          const frameStartedAt = performance.now();
          pendingFrame = 0;
          guide.style.transform = `translateX(${latestDeltaX}px)`;
          maxFrameUpdateMs = Math.max(maxFrameUpdateMs, performance.now() - frameStartedAt);
          frameCount++;
        });
      }
      maxMoveHandlerMs = Math.max(maxMoveHandlerMs, performance.now() - moveStartedAt);
    };
    const cleanup = (): void => {
      table.ownerDocument.removeEventListener('pointermove', onMove);
      table.ownerDocument.removeEventListener('pointerup', onUp);
      table.ownerDocument.removeEventListener('pointercancel', onUp);
      if (pendingFrame) view.cancelAnimationFrame(pendingFrame);
      guide.remove();
    };
    const onUp = (upEvent: PointerEvent): void => {
      if (upEvent.pointerId !== pointerId) return;
      latestDeltaX = upEvent.clientX - startX;
      cleanup();
      const width = Math.max(minimumWidth, Math.round(startWidth + latestDeltaX));
      const storedWidth = targetIndex === 0 ? width - initialThumbWidth - 4 : width;
      table.style.setProperty(`--table-column-width-${columnKey}`, `${width}px`);
      const targetColumn = columns.find(column => column.dataset['tableColumnKey'] === columnKey);
      if (targetColumn) targetColumn.style.width = `${width}px`;
      this.detailColumnWidths.update(current => ({ ...current, [targetIndex]: storedWidth }));
      table.dispatchEvent(new CustomEvent('table-column-resize-commit', {
        detail: { columnKey }
      }));
      console.info('[TableResizeTrace] browse-guide-commit ' + JSON.stringify({
        columnKey,
        eventType: upEvent.type,
        width,
        deltaX: latestDeltaX,
        durationMs: Math.round((performance.now() - probeStartedAt) * 10) / 10,
        moveCount,
        frameCount,
        maxMoveHandlerMs: Math.round(maxMoveHandlerMs * 10) / 10,
        maxMoveGapMs: Math.round(maxMoveGapMs * 10) / 10,
        maxFrameUpdateMs: Math.round(maxFrameUpdateMs * 10) / 10
      }));
    };

    table.ownerDocument.addEventListener('pointermove', onMove);
    table.ownerDocument.addEventListener('pointerup', onUp);
    table.ownerDocument.addEventListener('pointercancel', onUp);
  }

  protected onThumbnailListKeydown(event: KeyboardEvent): void {
    // The Gallery view remains mounted while another Image sidebar tab is active.
    // Only let its document-level navigation handler run when Browse is visible;
    // otherwise the ImageView keyup handler would navigate a second time.
    if (!this.selectionVisibilityActive()) return;
    // Keep browser-generated repeat keydowns enabled for continuous keyboard navigation.
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target;
    if (target instanceof HTMLElement) {
      if (target.matches('input, textarea, select, a, [contenteditable="true"], [role="menuitem"]')) return;
      if (target.matches('button') && !target.closest('[data-image-path]')) return;
    }
    const host = this.elementRef.nativeElement as HTMLElement;
    if (target instanceof Node && !host.contains(target)
      && target !== host.ownerDocument.body && target !== host.ownerDocument.documentElement) return;

    const isDetails = this.viewMode() === 'details' || this.viewMode() === 'details-no-thumbnails';
    const isThumbnailGrid = this.viewMode() === 'thumbnails' || this.viewMode() === 'tiles';
    // The grid owns its cursor through selectedBrowseRowPath. A stale detail
    // row must never override the current tile selection after a view switch.
    const activePath = isThumbnailGrid
      ? (this.selectedBrowseRowPath() ?? this.selectedImagePath())
      : (this.selectedDetailRowPath ?? this.selectedImagePath());
    const columns = Math.max(1, this.thumbnailColumns());
    const arrowDelta = event.key === 'ArrowLeft' ? -1
      : event.key === 'ArrowRight' ? 1
      : event.key === 'ArrowUp' ? -(isThumbnailGrid ? columns : 1)
      : event.key === 'ArrowDown' ? (isThumbnailGrid ? columns : 1)
      : 0;

    if (arrowDelta !== 0 && isThumbnailGrid) {
      event.preventDefault();
      event.stopPropagation();
      const request = ++this.keyboardNavigationRequest;
      void (async () => {
        const folders = this.browseFolders();
        const folderIndex = activePath ? folders.findIndex(folder => folder.path === activePath) : -1;
        let filePosition = activePath && folderIndex < 0 ? this.galleryState.getLoadedGalleryFilePosition(activePath) : null;
        if (activePath && folderIndex < 0 && filePosition === null) {
          filePosition = await this.galleryState.getGalleryFilePosition(activePath);
        }
        if (request !== this.keyboardNavigationRequest) return;
        const totalEntries = folders.length + this.galleryState.totalFileCount();
        if (totalEntries <= 0) return;
        const currentIndex = folderIndex >= 0 ? folderIndex : filePosition && filePosition > 0 ? folders.length + filePosition - 1 : -1;
        const nextIndex = Math.max(0, Math.min(totalEntries - 1, currentIndex < 0 ? (arrowDelta > 0 ? -1 + arrowDelta : 0) : currentIndex + arrowDelta));
        if (nextIndex === currentIndex) return;
        if (nextIndex < folders.length) {
          this.updateDetailFileSelection(null);
          this.selectFolderRow(folders[nextIndex].path);
          return;
        }
        const nextPosition = nextIndex - folders.length + 1;
        const next = await this.galleryState.getGalleryFileAtPosition(nextPosition);
        if (!next || request !== this.keyboardNavigationRequest) return;
        const windowOffset = Math.floor((nextPosition - 1) / this.galleryState.galleryWindowSize) * this.galleryState.galleryWindowSize;
        if (windowOffset !== this.galleryState.galleryWindowStart()) this.galleryState.loadGalleryWindow(windowOffset);
        this.updateDetailFileSelection(null);
        this.folderRowSelectionActive = false;
        this.selectedBrowseRowPath.set(next.path);
        this.keyboardFocusPath.set(next.path);
        this.queueKeyboardSelection(next.path);
      })().catch(error => console.warn('[Gallery] Keyboard navigation failed:', error));
      return;
    }

    if (arrowDelta !== 0 && isDetails) {
      const entries: BrowseEntry[] = [
        ...this.folderBrowseEntries(),
        ...this.displayedImages().map(image => ({ path: image.path, image, isDirectory: false, folderIconFilter: '' }))
      ];
      if (entries.length === 0) return;
      const currentIndex = activePath ? entries.findIndex(entry => entry.path === activePath) : -1;
      event.preventDefault();
      event.stopPropagation();
      const baseIndex = currentIndex < 0 ? (arrowDelta > 0 ? -1 : 0) : currentIndex;
      const nextIndex = Math.max(0, Math.min(entries.length - 1, baseIndex + arrowDelta));
      const next = entries[nextIndex];
      if (next.isDirectory) {
        this.selectFolderRow(next.path);
      } else {
        const adjacent = this.selectedDetailRowElement
          ? (arrowDelta > 0 ? this.selectedDetailRowElement.nextElementSibling : this.selectedDetailRowElement.previousElementSibling)
          : null;
        const adjacentRow = adjacent instanceof HTMLElement && adjacent.dataset['imagePath'] === next.path ? adjacent : null;
        this.folderRowSelectionActive = false;
        this.updateDetailFileSelection(next.path, undefined, adjacentRow);
        this.selectedBrowseRowPath.set(next.path);
        this.keyboardFocusPath.set(next.path);
        this.queueKeyboardSelection(next.path);
      }
      return;
    }

    if (event.key === 'Enter') {
      const selectedPath = this.selectedBrowseRowPath();
      const selectedFolder = selectedPath
        ? this.browseFolders().find(folder => folder.path === selectedPath)
        : undefined;
      if (selectedFolder) {
        event.preventDefault();
        event.stopPropagation();
        this.openBrowseFolder(selectedFolder.path);
        return;
      }
      const selectedFile = selectedPath
        ? this.displayedImages().find(image => image.path === selectedPath)
          ?? (this.images() ?? []).find(image => image.path === selectedPath)
        : undefined;
      if (selectedFile) {
        event.preventDefault();
        event.stopPropagation();
        this.openThumbnail(selectedFile);
        return;
      }
    }

    if (event.key === 'Enter' && activePath) {
      const images = this.displayedImages();
      const currentIndex = this.displayedImageIndexByPath().get(activePath);
      const current = currentIndex === undefined ? undefined : images[currentIndex];
      if (current) {
        event.preventDefault();
        event.stopPropagation();
        this.openRequested.emit(current);
      }
    }
  }

  /* Outputs */
  readonly selected = output<FileInfo>();
  readonly openRequested = output<FileInfo>();

  readonly hovered = output<FileInfo | null>();

  readonly cacheUpdated = output<string>();
  readonly openFolderPathRequested = output<void>();
  readonly copyFolderPathRequested = output<void>();
  private readonly importGpxFilesFoundDuringCacheBuild = async (filePaths: string[], signal: AbortSignal, enabled: boolean): Promise<void> => {
    if (!enabled) return;
    const uniquePaths = [...new Map(filePaths.map(path => [path.toLocaleLowerCase(), path])).values()];
    if (uniquePaths.length === 0 || signal.aborted) return;

    const cacheSummary = this.cacheRunCurrentOperation();
    this.cacheRunCurrentOperation.set(`Importing ${uniquePaths.length} GPX files into the cache database…`);
    try {
      await this.cacheManager.appendBuildLog(`GPX database import started: ${uniquePaths.length} file(s) found during cache build.`).catch(() => undefined);
      // Reuse the same importer as “Add all GPX tracks from folder to DB…”.
      const result = await this.cacheManager.importGpxFiles(uniquePaths);
      const summary = `GPX database import completed: imported ${result.imported}, unchanged ${result.unchanged}, duplicates ${result.duplicates}, errors ${result.errors}.`;
      await this.cacheManager.appendBuildLog(summary).catch(() => undefined);
      this.cacheRunCurrentOperation.set([cacheSummary, summary].filter(Boolean).join('\n'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const summary = `GPX database import failed: ${message}`;
      await this.cacheManager.appendBuildLog(summary).catch(() => undefined);
      this.cacheRunCurrentOperation.set([cacheSummary, summary].filter(Boolean).join('\n'));
    }
  };

  readonly cacheAllImages = async (directory?: string, importGpx = true, verifyCacheFiles = false): Promise<void> => {
    if (this.cacheRunActive()) return;
    const folder = directory?.trim() || this.folderPath();
    if (!folder) return;
    const controller = new AbortController();
    this.cacheAbortController = controller;
    this.cacheRunActive.set(true);
    this.cacheRunProgress.set({ completed: 0, total: 0 });
    let processedImages = 0;
    const resetLog = false;
    try {
      await this.cacheManager.resetBuildLog();
      await this.cacheManager.appendBuildLog('Cache build started: ' + formatOsDateTime(new Date()));
      await this.cacheManager.appendBuildLog('Verify cache files: ' + (verifyCacheFiles ? 'enabled' : 'disabled'));
      this.cacheRunCurrentOperation.set(`Scanning folder and updating photo database: ${folder}`);
      // Directory indexing is always a single registration scan. Physical cache verification
      // happens only in the existing per-image status preparation below.
      const scan = await this.cacheManager.scanGalleryDirectory(folder, false);
      // The scan has now registered the folder's files in SQLite. Refresh the
      // visible gallery immediately, before potentially lengthy thumbnail and
      // full-size conversions start, so a previously unindexed favorite folder
      // does not remain empty while its cache is being built.
      if (this.folderPath() === folder) {
        this.galleryState.navigateTo(folder, false, true).subscribe({
          error: error => console.error('Failed to refresh gallery after folder indexing', folder, error)
        });
      }
      if (scan.removedCacheFiles > 0) {
        await this.cacheManager.appendBuildLog(`Verify cleanup: removed ${scan.removedCacheFiles} stale cache files (${formatNumber(scan.removedCacheBytes)} bytes) for deleted source files in ${folder}`);
      }
      if (!scan.complete) {
        await this.cacheManager.appendBuildLog(`Folder scan incomplete in ${folder}; stale database records were preserved.`);
      }
      this.cacheRunProgress.set({ completed: 0, total: scan.files });
      this.cacheRunCurrentOperation.set(`Database updated: ${formatNumber(scan.files)} files found. Preparing thumbnails and previews…`);
      for (let offset = 0; offset < scan.files && !controller.signal.aborted; offset += 500) {
        const page = await this.cacheManager.getGalleryFilesPage(folder, false, true, 'name', 'asc', offset, 500, '', 'ImagesComponent.cacheAllImages');
        const images = page.files.filter(file => supportedFileExtensions.includes(file.ext.toLowerCase().replace(/^\./, '')));
        if (images.length > 0) {
          await this.runCacheForImages(images, true, controller.signal, {
            resetLog, progressOffset: offset, progressTotal: scan.files, suppressRefresh: true, verifyCacheFiles
          });
          processedImages += images.length;
        }
        if (importGpx) {
          const gpxFiles = page.files.filter(file => file.ext.toLowerCase() === '.gpx').map(file => file.path);
          if (gpxFiles.length > 0) await this.importGpxFilesFoundDuringCacheBuild(gpxFiles, controller.signal, true);
        }
        this.cacheRunProgress.set({ completed: Math.min(scan.files, offset + page.files.length), total: scan.files });
        if (page.files.length < 500) break;
      }
      if (!controller.signal.aborted) {
        await this.cacheManager.appendBuildLog(`Photo database reconciliation: removed ${scan.removedStale} stale records in ${folder}`);
      }
      if (processedImages === 0 && !controller.signal.aborted) {
        await this.cacheManager.appendBuildLog('Cache build completed: no supported images found.');
        this.cacheRunCurrentOperation.set('No supported images found to cache.');
      }
      if (!controller.signal.aborted) this.cacheRunProgress.set({ completed: scan.files, total: scan.files });
    } catch (error) {
      this.cacheRunCurrentOperation.set(`Cache build failed: ${error instanceof Error ? error.message : String(error)}`);
      console.error('Failed to cache gallery images', error);
    } finally {
      if (this.cacheAbortController === controller) this.cacheAbortController = null;
      this.cacheRunActive.set(false);
      this.manualRefresh.update(value => value + 1);
      this.cacheUpdated.emit('');
    }
  };

  readonly cancelCacheRun = (): void => {
    this.cacheAbortController?.abort();
  };

  private readonly forEachDisplayedGalleryBatch = async (
    callback: (images: FileInfo[], offset: number, total: number, resetLog: boolean) => Promise<void>,
    signal: AbortSignal,
    progressBase = 0,
    progressMultiplier = 1
  ): Promise<{ total: number; scanned: number; matched: number }> => {
    const folder = this.folderPath();
    if (!folder) return { total: 0, scanned: 0, matched: 0 };
    const recursive = this.includeFilesRecursive();
    const includeUnsupported = this.includeUnsupportedFiles();
    const sortBy = this.sortBy();
    const sortDir = this.sortDirection();
    const filterTerms = (this.viewMode() === 'details' || this.viewMode() === 'details-no-thumbnails')
      && this.nameFilterActive()
      ? this.nameFilter().trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
      : [];
    let offset = 0;
    let total = this.totalFileCount();
    let resetLog = true;
    let matched = 0;
    while (!signal.aborted) {
      const page = await this.cacheManager.getGalleryFilesPage(
        folder, recursive, includeUnsupported, sortBy, sortDir, offset, 500, '', 'ImagesComponent.cacheAllImagesRecursive'
      );
      if (page.totalCount >= 0) total = page.totalCount;
      if (offset === 0) this.cacheRunProgress.set({ completed: progressBase, total: total * progressMultiplier });
      if (page.files.length === 0) break;
      const batch = page.files.filter(image =>
        filterTerms.every(term => image.name.toLocaleLowerCase().includes(term))
        && supportedFileExtensions.includes(image.ext.toLowerCase().replace('.', ''))
      );
      if (batch.length > 0) {
        matched += batch.length;
        await callback(batch, offset, total, resetLog);
        resetLog = false;
      }
      offset += page.files.length;
      // Progress includes filtered-out and unsupported rows too, because they
      // have been scanned and intentionally skipped.
      this.cacheRunProgress.update(progress => ({ ...progress, completed: Math.min(total * progressMultiplier, progressBase + offset) }));
      if (page.files.length < 500) break;
    }
    return { total, scanned: offset, matched };
  };

  readonly cacheDisplayedFiles = async (): Promise<void> => {
    if (this.galleryCacheBuild.cacheRunActive() || this.cacheRunActive() || !this.folderPath()) return;
    const controller = new AbortController();
    this.cacheAbortController = controller;
    this.cacheRunActive.set(true);
    this.cacheRunCurrentOperation.set('Preparing displayed gallery cache batches...');
    const releaseActivity = this.galleryCacheBuild.trackActivity({
      active: this.cacheRunActive,
      progress: this.cacheRunProgress,
      currentOperation: this.cacheRunCurrentOperation,
      directory: this.folderPath()!,
      cancel: this.cancelCacheRun
    });
    try {
      const result = await this.forEachDisplayedGalleryBatch(async (batch, offset, total, resetLog) => {
        await this.runCacheForImages(batch, true, controller.signal, {
          resetLog, progressOffset: offset, progressTotal: total, suppressRefresh: true
        });
      }, controller.signal);
      if (result.matched === 0) this.cacheRunCurrentOperation.set('No displayed images found to cache.');
      else if (!controller.signal.aborted) {
        await this.cacheManager.appendBuildLog(`Displayed gallery cache operation completed: scanned ${result.scanned} / ${result.total} files`);
      }
    } catch (error) {
      this.cacheRunCurrentOperation.set(`Cache build failed: ${error instanceof Error ? error.message : String(error)}`);
      console.error('Failed to cache displayed gallery files', error);
    } finally {
      if (this.cacheAbortController === controller) this.cacheAbortController = null;
      this.cacheRunActive.set(false);
      releaseActivity();
      this.cacheUpdated.emit('');
    }
  };

  readonly reCacheFile = (image: FileInfo): void => {
    void this.reCacheImages([image]);
  };

  readonly reCacheDisplayedFiles = (): void => {
    void this.reCacheDisplayedGalleryScope();
  };

  private readonly reCacheDisplayedGalleryScope = async (): Promise<void> => {
    if (this.galleryCacheBuild.cacheRunActive() || this.cacheRunActive() || !this.folderPath()) return;
    const controller = new AbortController();
    this.cacheAbortController = controller;
    this.cacheRunActive.set(true);
    this.cacheRunCurrentOperation.set('Removing existing displayed gallery cache entries...');
    const releaseActivity = this.galleryCacheBuild.trackActivity({
      active: this.cacheRunActive,
      progress: this.cacheRunProgress,
      currentOperation: this.cacheRunCurrentOperation,
      directory: this.folderPath()!,
      cancel: this.cancelCacheRun
    });
    let total = 0;
    try {
      await this.cacheManager.resetBuildLog();
      await this.cacheManager.appendBuildLog('Displayed gallery Re-Cache started: ' + formatOsDateTime(new Date()));
      const deletion = await this.forEachDisplayedGalleryBatch(async (batch, offset, count) => {
        total = count;
        for (let index = 0; index < batch.length && !controller.signal.aborted; index++) {
          const image = batch[index];
          this.cacheRunCurrentOperation.set(`Removing cache entries for file ${offset + index + 1} / ${count}: ${image.name}`);
          await this.cacheManager.deleteImage(image.path);
        }
      }, controller.signal, 0, 2);
      total = deletion.total;
      if (!controller.signal.aborted && deletion.matched > 0) {
        await this.cacheManager.appendBuildLog('Existing cache entries removed; rebuilding thumbnails and full-size conversions.');
        await this.forEachDisplayedGalleryBatch(async (batch, offset, count) => {
          await this.runCacheForImages(batch, true, controller.signal, {
            resetLog: false, progressOffset: count + offset, progressTotal: count * 2, suppressRefresh: true
          });
        }, controller.signal, total, 2);
      }
      if (deletion.matched === 0) this.cacheRunCurrentOperation.set('No displayed images found to re-cache.');
      else if (controller.signal.aborted) this.cacheRunCurrentOperation.set('Displayed gallery Re-Cache cancelled.');
      else await this.cacheManager.appendBuildLog(`Displayed gallery Re-Cache completed: ${deletion.scanned} / ${total} files scanned`);
    } catch (error) {
      this.cacheRunCurrentOperation.set(`Cache rebuild failed: ${error instanceof Error ? error.message : String(error)}`);
      console.error('Failed to re-cache displayed gallery files', error);
    } finally {
      if (this.cacheAbortController === controller) this.cacheAbortController = null;
      this.cacheRunActive.set(false);
      this.manualRefresh.update(value => value + 1);
      releaseActivity();
      this.cacheUpdated.emit('');
    }
  };

  private readonly reCacheImages = async (images: FileInfo[]): Promise<void> => {
    const cacheImages = images.filter(image => supportedFileExtensions.includes(image.ext.toLowerCase().replace('.', '')));
    if (this.galleryCacheBuild.cacheRunActive() || this.cacheRunActive() || cacheImages.length === 0) return;
    const controller = new AbortController();
    this.cacheAbortController = controller;
    this.cacheRunActive.set(true);
    this.cacheRunProgress.set({ completed: 0, total: cacheImages.length });
    this.cacheRunCurrentOperation.set('Removing existing cache entries...');
    const releaseActivity = this.galleryCacheBuild.trackActivity({
      active: this.cacheRunActive,
      progress: this.cacheRunProgress,
      currentOperation: this.cacheRunCurrentOperation,
      directory: cacheImages[0]?.parent ?? this.folderPath() ?? '',
      cancel: this.cancelCacheRun
    });
    let cacheBuildStarted = false;
    try {
      for (let index = 0; index < cacheImages.length; index++) {
        if (controller.signal.aborted) break;
        const image = cacheImages[index];
        this.cacheRunCurrentOperation.set(`Removing cache entries for file ${index + 1} / ${cacheImages.length}: ${image.name}`);
        await this.cacheManager.deleteImage(image.path);
        this.cacheRunProgress.set({ completed: index + 1, total: cacheImages.length });
      }
      if (!controller.signal.aborted) {
        cacheBuildStarted = true;
        await this.runCacheForImages(cacheImages, true, controller.signal);
      } else {
        this.cacheRunCurrentOperation.set('Cache rebuild cancelled while removing existing entries.');
      }
    } catch (error) {
      this.cacheRunCurrentOperation.set(`Cache rebuild failed: ${error instanceof Error ? error.message : String(error)}`);
      console.error('Failed to remove existing gallery cache entries', error);
    } finally {
      if (this.cacheAbortController === controller) this.cacheAbortController = null;
      this.cacheRunActive.set(false);
      if (!cacheBuildStarted) this.manualRefresh.update(value => value + 1);
      releaseActivity();
      this.cacheUpdated.emit('');
    }
  };

  readonly cacheAllImagesRecursive = async (directory?: string, importGpx = true, verifyCacheFiles = false): Promise<void> => {
    if (this.cacheRunActive()) return;
    const rootPath = directory?.trim() || this.folderPath() || this.images()?.[0]?.parent || null;
    if (!rootPath) return;

    const controller = new AbortController();
    this.cacheAbortController = controller;
    this.cacheRunActive.set(true);
    this.cacheRunProgress.set({ completed: 0, total: 0 });
    const visitedDirectories = new Set<string>([rootPath.toLocaleLowerCase()]);
    const pendingDirectories: string[] = [rootPath];
    let processedFiles = 0;
    let processedImages = 0;
    let removedStaleRecords = 0;
    let removedStaleCacheFiles = 0;
    let removedStaleCacheBytes = 0;
    let enumerationComplete = true;
    let recursiveBuildStartedAt = 0;
    const resetLog = false;
    try {
      recursiveBuildStartedAt = performance.now();
      console.info('[PHOTO-DB-BUILD] start', { folder: rootPath, recursive: true });
      await this.cacheManager.resetBuildLog();
      await this.cacheManager.appendBuildLog('Recursive cache build started: ' + formatOsDateTime(new Date()));
      await this.cacheManager.appendBuildLog('Verify cache files: ' + (verifyCacheFiles ? 'enabled' : 'disabled'));
      while (pendingDirectories.length > 0 && !controller.signal.aborted) {
        const directoryPath = pendingDirectories.shift()!;
        this.cacheRunCurrentOperation.set(`Scanning folder and updating photo database: ${directoryPath}`);
        let scan: { files: number; directories: string[]; removedStale: number; removedCacheFiles: number; removedCacheBytes: number; complete: boolean };
        try {
          const scanStartedAt = performance.now();
          scan = await this.cacheManager.scanGalleryDirectory(directoryPath, false, false);
          console.info('[PHOTO-DB-BUILD] folder scan complete', {
            folder: directoryPath, files: scan.files, childDirectories: scan.directories.length,
            complete: scan.complete, durationMs: Number((performance.now() - scanStartedAt).toFixed(1))
          });
        } catch (error) {
          enumerationComplete = false;
          console.warn('Failed to index gallery folder', directoryPath, error);
          await this.cacheManager.appendBuildLog(`Folder indexing failed in ${directoryPath}: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        this.cacheRunCurrentOperation.set(`Database updated: ${formatNumber(scan.files)} files found in folder. Preparing thumbnails and previews…`);
        if (!scan.complete) {
          enumerationComplete = false;
          await this.cacheManager.appendBuildLog(`Folder scan incomplete in ${directoryPath}; stale database records were preserved.`);
        }
        removedStaleRecords += scan.removedStale;
        removedStaleCacheFiles += scan.removedCacheFiles;
        removedStaleCacheBytes += scan.removedCacheBytes;
        for (const childPath of scan.directories) {
          const key = childPath.toLocaleLowerCase();
          if (!visitedDirectories.has(key)) {
            visitedDirectories.add(key);
            pendingDirectories.push(childPath);
          }
        }

        for (let offset = 0; offset < scan.files && !controller.signal.aborted; offset += 500) {
          const pageStartedAt = performance.now();
          const page = await this.cacheManager.getGalleryFilesPage(directoryPath, false, true, 'name', 'asc', offset, 500, '', 'ImagesComponent.cacheAllImagesInDirectory');
          const pageDurationMs = performance.now() - pageStartedAt;
          const images = page.files.filter(file => supportedFileExtensions.includes(file.ext.toLowerCase().replace(/^\./, '')));
          let imageBatchDurationMs = 0;
          if (images.length > 0) {
            const imageBatchStartedAt = performance.now();
            await this.runCacheForImages(images, true, controller.signal, {
              resetLog, progressOffset: processedFiles + offset,
              progressTotal: processedFiles + scan.files, suppressRefresh: true, verifyCacheFiles
            });
            imageBatchDurationMs = performance.now() - imageBatchStartedAt;
            processedImages += images.length;
          }
          console.info('[PHOTO-DB-BUILD] batch complete', {
            folder: directoryPath, offset, rows: page.files.length, images: images.length,
            pageMs: Number(pageDurationMs.toFixed(1)), imageBatchMs: Number(imageBatchDurationMs.toFixed(1))
          });
          if (importGpx) {
            const gpxFiles = page.files.filter(file => file.ext.toLowerCase() === '.gpx').map(file => file.path);
            if (gpxFiles.length > 0) await this.importGpxFilesFoundDuringCacheBuild(gpxFiles, controller.signal, true);
          }
          this.cacheRunProgress.set({
            completed: processedFiles + Math.min(scan.files, offset + page.files.length),
            total: processedFiles + scan.files
          });
          if (page.files.length < 500) break;
        }
        processedFiles += scan.files;
      }

      if (!controller.signal.aborted) {
        await this.cacheManager.appendBuildLog(`Recursive photo database reconciliation: removed ${removedStaleRecords} stale records under ${rootPath}`);
        if (removedStaleCacheFiles > 0) {
          await this.cacheManager.appendBuildLog(`Verify cleanup: removed ${removedStaleCacheFiles} stale cache files (${formatNumber(removedStaleCacheBytes)} bytes) for deleted source files under ${rootPath}`);
        }
        if (!enumerationComplete) {
          await this.cacheManager.appendBuildLog('Recursive database cleanup was incomplete; stale records in folders that could not be scanned were preserved.');
        }
      }
      if (processedImages === 0 && !controller.signal.aborted) {
        await this.cacheManager.appendBuildLog('Recursive cache build completed: no supported images found.');
        this.cacheRunCurrentOperation.set('No supported images found to cache.');
      }
      if (!controller.signal.aborted) this.cacheRunProgress.set({ completed: processedFiles, total: processedFiles });
      console.info('[PHOTO-DB-BUILD] complete', {
        folder: rootPath, directories: visitedDirectories.size, files: processedFiles, images: processedImages,
        aborted: controller.signal.aborted,
        durationMs: Number((performance.now() - recursiveBuildStartedAt).toFixed(1))
      });
    } catch (error) {
      console.error('Failed to enumerate recursive gallery cache workload', error);
      this.cacheRunCurrentOperation.set(`Cache build failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (this.cacheAbortController === controller) this.cacheAbortController = null;
      if (recursiveBuildStartedAt > 0) console.info('[PHOTO-DB-BUILD] finished', {
        folder: rootPath, aborted: controller.signal.aborted,
        durationMs: Number((performance.now() - recursiveBuildStartedAt).toFixed(1))
      });
      if (controller.signal.aborted && !this.cacheRunCurrentOperation().startsWith('Cache build ')) {
        this.cacheRunCurrentOperation.set('Cache build cancelled during folder enumeration.');
      }
      // Defer gallery reloads until the recursive build has finished (or been cancelled).
      await this.cacheManager.notifyGalleryFilesChanged(rootPath).catch(error =>
        console.warn('Failed to notify the gallery after recursive cache build', error)
      );
      this.cacheRunActive.set(false);
      this.manualRefresh.update(value => value + 1);
      this.cacheUpdated.emit('');
    }
  };

  private readonly fetchCacheResource = async (url: string, buildSignal?: AbortSignal): Promise<Response> => {
    const requestController = new AbortController();
    let timedOut = false;
    const abortFromBuild = (): void => requestController.abort();
    if (buildSignal?.aborted) abortFromBuild();
    else buildSignal?.addEventListener('abort', abortFromBuild, { once: true });
    const timeout = setTimeout(() => {
      timedOut = true;
      requestController.abort();
    }, 120000);
    try {
      return await fetch(url, { cache: 'no-store', signal: requestController.signal });
    } catch (error) {
      if (timedOut) throw new Error('Cache request timed out after 120 seconds.');
      throw error;
    } finally {
      clearTimeout(timeout);
      buildSignal?.removeEventListener('abort', abortFromBuild);
    }
  };

  private readonly runCacheForImages = async (
    images: FileInfo[],
    alreadyActive = false,
    signal?: AbortSignal,
    batchOptions?: { resetLog?: boolean; progressOffset?: number; progressTotal?: number; suppressRefresh?: boolean; verifyCacheFiles?: boolean }
  ): Promise<void> => {
    if (images.length === 0) {
      this.cacheRunCurrentOperation.set('No images found to cache.');
      return;
    }
    if (this.cacheRunActive() && !alreadyActive) return;

    if (!alreadyActive) this.cacheRunActive.set(true);
    this.cacheRunProgress.set({ completed: batchOptions?.progressOffset ?? 0, total: batchOptions?.progressTotal ?? images.length });
    this.cacheWorkerOperations.clear();
    this.cacheRunCurrentOperation.set('Preparing cache status for files...');
    const buildStartedAt = performance.now();
    let verificationSummary = '';
    let thumbnailsGenerated = 0;
    let fullSizeConversionsGenerated = 0;
    try {
      if (batchOptions?.resetLog !== false) {
        await this.cacheManager.resetBuildLog();
        await this.cacheManager.appendBuildLog('Cache build started: ' + formatOsDateTime(new Date()));
        await this.cacheManager.appendBuildLog('Verify cache files: ' + ((batchOptions?.verifyCacheFiles ?? false) ? 'enabled' : 'disabled'));
      } else {
        await this.cacheManager.appendBuildLog('Cache batch started: ' + formatOsDateTime(new Date()));
      }
      const statusPreparationStartedAt = performance.now();
      let gpsMetadataVerified = 0;
      const gpsMetadataErrors: string[] = [];
      if ((batchOptions?.verifyCacheFiles ?? false)) {
        this.cacheRunCurrentOperation.set('Verifying GPS metadata against image files...');
        let nextGpsIndex = 0;
        const gpsWorker = async (): Promise<void> => {
          while (nextGpsIndex < images.length && !signal?.aborted) {
            const index = nextGpsIndex++;
            const result = await this.exif.refreshGpsMetadata(images[index].path);
            if (result.success) gpsMetadataVerified++;
            else gpsMetadataErrors.push(`${images[index].path}: ${result.errorMessage}`);
          }
        };
        await Promise.all(Array.from({ length: Math.min(8, images.length) }, () => gpsWorker()));
        await this.cacheManager.appendBuildLog(
          `GPS metadata verification: synchronized ${gpsMetadataVerified} files, errors ${gpsMetadataErrors.length}`
        );
        for (const error of gpsMetadataErrors) {
          await this.cacheManager.appendBuildLog(`GPS metadata verification failed: ${error}`);
        }
      }
      const statuses: CacheImageStatus[] = [];
      const imagePaths = images.map(image => image.path);
      const sourceMetadata = images.map(image => ({ path: image.path, size: image.size, modifiedAt: image.modifiedAt ?? image.createdAt }));
      for (let offset = 0; offset < imagePaths.length; offset += 500) {
        statuses.push(...await this.cacheManager.getImageCacheStatuses(
          imagePaths.slice(offset, offset + 500),
          (batchOptions?.verifyCacheFiles ?? false),
          sourceMetadata.slice(offset, offset + 500)
        ));
      }
      const verificationTimeMs = Math.round(performance.now() - statusPreparationStartedAt);
      const sourceFilesVerified = statuses.filter(status => status.verification?.sourceChecked).length;
      const thumbnailsVerified = statuses.filter(status => status.verification?.thumbnailChecked).length;
      const fullSizeFilesVerified = statuses.filter(status => status.verification?.fullSizeChecked).length;
      const invalidCacheEntries = statuses.reduce((total, status) => total + (status.verification?.invalidEntries ?? 0), 0);
      verificationSummary = [
        `Files: ${images.length}`,
        (batchOptions?.verifyCacheFiles ?? false)
          ? `Verified: ${sourceFilesVerified} source, ${thumbnailsVerified} thumbnails, ${fullSizeFilesVerified} full-size files`
          : 'Verification: disabled',
        (batchOptions?.verifyCacheFiles ?? false) ? `Missing/invalid cache entries: ${invalidCacheEntries}` : '',
        (batchOptions?.verifyCacheFiles ?? false)
          ? `Redundant thumbnails removed: ${statuses.filter(status => status.verification?.redundantThumbnailRemoved).length}`
          : '',
        (batchOptions?.verifyCacheFiles ?? false) ? `Direct original images: ${statuses.filter(status => status.thumbnailDirect).length}` : '',
        (batchOptions?.verifyCacheFiles ?? false) ? `GPS metadata synchronized: ${gpsMetadataVerified}, errors: ${gpsMetadataErrors.length}` : '',
        `Verification time: ${verificationTimeMs} ms`
      ].filter(Boolean).join('\n');
      await this.cacheManager.appendBuildLog('Cache verification summary:\n' + verificationSummary);
      if (signal?.aborted) {
        const summary = `Cache build cancelled during status preparation\n${verificationSummary}\nGenerated: 0 thumbnails, 0 full-size conversions\nTotal time: ${Math.round(performance.now() - buildStartedAt)} ms`;
        await this.cacheManager.appendBuildLog(summary);
        this.cacheRunCurrentOperation.set(summary);
        return;
      }
      const statusByPath = new Map(statuses.map(status => [status.sourceName, status]));
      const logBuffer: string[] = [];
      let logWrite = Promise.resolve();
      const appendLog = (line: string): Promise<void> => {
        logBuffer.push(line);
        if (logBuffer.length < 100) return Promise.resolve();
        const chunk = logBuffer.splice(0).join('\n');
        logWrite = logWrite.then(() => this.cacheManager.appendBuildLog(chunk));
        return logWrite;
      };
      let nextIndex = 0;
      const cacheBuildErrors: string[] = [];
      const worker = async (workerId: number): Promise<void> => {
        while (nextIndex < images.length && !signal?.aborted) {
          const index = nextIndex++;
          const image = images[index];
          try {
            const status = statusByPath.get(image.path);
            const thumbnailValid = status?.thumbnail?.status === 'valid' || status?.thumbnailDirect === true;
            const fullSizeValid = !status?.fullSizeRequired || status.fullSize?.status === 'valid';
            if (thumbnailValid && fullSizeValid) {
              await appendLog(`[${index + 1}/${images.length}] SKIP (cache status complete): ${image.path}`);
            } else {
              if (!thumbnailValid) {
                this.setCacheWorkerOperation(workerId, `Thumbnail generation for file ${image.path}`);
                await appendLog(`[${index + 1}/${images.length}] THUMBNAIL: ${image.path}`);
                const thumbnailResponse = await this.fetchCacheResource(thumbUrl(image.path, 512, 512), signal);
                if (!thumbnailResponse.ok) {
                  const responseDetails = (await thumbnailResponse.text()).trim();
                  throw new Error(`Thumbnail generation failed (HTTP ${thumbnailResponse.status}${responseDetails ? `: ${responseDetails}` : ''})`);
                }
                thumbnailsGenerated++;
                await thumbnailResponse.body?.cancel();
              }
              if (!signal?.aborted && status?.fullSizeRequired && !fullSizeValid) {
                this.setCacheWorkerOperation(workerId, `Full-Size conversion for file ${image.path}`);
                await appendLog(`[${index + 1}/${images.length}] FULL-SIZE: ${image.path}`);
                const fullSizeResponse = await this.fetchCacheResource(imageUrl(image.path), signal);
                if (!fullSizeResponse.ok) {
                  const responseDetails = (await fullSizeResponse.text()).trim();
                  throw new Error(responseDetails
                    ? `Full-size conversion failed: ${responseDetails}`
                    : `Full-size conversion failed (HTTP ${fullSizeResponse.status} ${fullSizeResponse.statusText}).`);
                }
                fullSizeConversionsGenerated++;
                await fullSizeResponse.body?.cancel();
              }
            }
          } catch (error) {
            if (!signal?.aborted) {
              const errorMessage = error instanceof Error ? error.message : String(error);
              console.error('Failed to cache gallery image', image.path, error);
              const failure = `[${index + 1}/${images.length}] ERROR: ${image.path} :: ${errorMessage}`;
              cacheBuildErrors.push(failure);
              const currentOperations = [...this.cacheWorkerOperations.values()];
              const retainedErrors = this.cacheRunCurrentOperation().split('\\n').filter(line => line.includes('] ERROR:'));
              this.cacheRunCurrentOperation.set([...currentOperations, ...retainedErrors, failure].join('\\n'));
              await appendLog(failure);
            }
          } finally {
            this.setCacheWorkerOperation(workerId, null);
            this.cacheRunProgress.update(progress => ({ ...progress, completed: progress.completed + 1 }));
          }
        }
      };
      // Full-size RAW development can allocate very large WASM images.
      // Run cache jobs sequentially to avoid two simultaneous full-size decodes
      // exhausting the renderer/worker memory budget.
      await worker(0);
      if (logBuffer.length > 0) {
        const chunk = logBuffer.splice(0).join('\n');
        logWrite = logWrite.then(() => this.cacheManager.appendBuildLog(chunk));
      }
      await logWrite;
      const errorSummary = cacheBuildErrors.length
        ? `Failed files: ${cacheBuildErrors.length}\n${cacheBuildErrors.join('\n')}`
        : 'Failed files: 0';
      const summary = `Cache build ${signal?.aborted ? 'cancelled' : 'completed'}\n${verificationSummary}\nGenerated: ${thumbnailsGenerated} thumbnails, ${fullSizeConversionsGenerated} full-size conversions\nProcessed in this batch: ${images.length}; overall progress: ${this.cacheRunProgress().completed}/${this.cacheRunProgress().total}\n${errorSummary}\nTotal time: ${Math.round(performance.now() - buildStartedAt)} ms`;
      await this.cacheManager.appendBuildLog(summary);
      this.cacheRunCurrentOperation.set(summary);
    } catch (error) {
      console.error('Failed to start folder cache generation', error);
      const summary = `Cache build failed\n${error instanceof Error ? error.message : String(error)}${verificationSummary ? `\n${verificationSummary}` : ''}\nGenerated: ${thumbnailsGenerated} thumbnails, ${fullSizeConversionsGenerated} full-size conversions\nTotal time: ${Math.round(performance.now() - buildStartedAt)} ms`;
      await this.cacheManager.appendBuildLog(summary).catch(() => undefined);
      this.cacheRunCurrentOperation.set(summary);
    } finally {
      this.cacheWorkerOperations.clear();
      if (!alreadyActive) {
        if (this.cacheAbortController?.signal === signal) this.cacheAbortController = null;
        this.cacheRunActive.set(false);
      }
      if (!batchOptions?.suppressRefresh) {
        this.manualRefresh.update(value => value + 1);
        this.cacheUpdated.emit('');
      }
    }
  };



  private readonly onDocumentKeydown = (event: KeyboardEvent): void => {
    const isArrowKey = event.key === 'ArrowLeft' || event.key === 'ArrowRight'
      || event.key === 'ArrowUp' || event.key === 'ArrowDown';
    if (isArrowKey) {
      this.keyboardNavigationKeyDown = true;
      const startedAt = performance.now();
      this.onThumbnailListKeydown(event);
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        console.info('[Gallery.keyboardSelection] keydown ' + JSON.stringify({
          key: event.key,
          inAngularZone: NgZone.isInAngularZone(),
          handlerMs: Math.round((performance.now() - startedAt) * 10) / 10
        }));
      }
      return;
    }
    this.ngZone.run(() => this.onThumbnailListKeydown(event));
  };

  private readonly onDocumentKeyup = (event: KeyboardEvent): void => {
    const isArrowKey = event.key === 'ArrowLeft' || event.key === 'ArrowRight'
      || event.key === 'ArrowUp' || event.key === 'ArrowDown';
    if (!isArrowKey) return;
    this.keyboardNavigationKeyDown = false;
    this.flushKeyboardSelection();
  };

  constructor() {
    const document = (this.elementRef.nativeElement as HTMLElement).ownerDocument;
    this.ngZone.runOutsideAngular(() => {
      document.addEventListener('keydown', this.onDocumentKeydown);
      document.addEventListener('keyup', this.onDocumentKeyup);
    });
    this.destroyRef.onDestroy(() => {
      document.removeEventListener('keydown', this.onDocumentKeydown);
      document.removeEventListener('keyup', this.onDocumentKeyup);
    });

    // Correlate renderer long tasks with the gallery's Angular DOM update.
    // This measures one render per relevant input change, not per thumbnail.
    effect(() => {
      const images = this.images() ?? [];
      const viewMode = this.viewMode();
      const folder = this.folderPath() ?? '';
      const dataSource = this.galleryState.dataSourceValue();
      const request = ++this.galleryRenderProbeRequest;
      const startedAt = performance.now();

      afterNextRender(() => {
        if (request !== this.galleryRenderProbeRequest) return;
        const elapsedMs = performance.now() - startedAt;
        const host = this.elementRef.nativeElement as HTMLElement;
        const table = host.querySelector<HTMLTableElement>('.detail-native-table');
        const tbody = table?.querySelector<HTMLTableSectionElement>('tbody.details-list') ?? null;
        const renderedRows = tbody?.querySelectorAll('tr[data-image-path]').length ?? 0;
        const tbodyRows = tbody?.rows.length ?? 0;
        const visibleImageCount = this.visibleDetailImages().length;
        if (elapsedMs >= 50 || images.length >= 500) {
          console.info('[Gallery.renderProbe] DOM update', JSON.stringify({
            elapsedMs: Math.round(elapsedMs * 10) / 10,
            imageCount: images.length,
            renderedRows,
            tbodyRows,
            visibleImageCount,
            viewMode,
            dataSource,
            folder
          }));
        }
      }, { injector: this.injector });
    }, { injector: this.injector });

    // Synchronize the external selection with the active Browse presentation.
    // Grid selection is rendered by selectedBrowseRowPath on app-thumbnail hosts;
    // the detail-table DOM selection helper only applies to native table rows.
    // Do not clear the grid cursor when selectedImagePath is echoed back by the
    // parent after a click or keyboard selection.
    effect(() => {
      const path = this.selectedImagePath();
      const isThumbnailGrid = this.viewMode() === 'thumbnails' || this.viewMode() === 'tiles';
      if (path) {
        this.folderRowSelectionActive = false;
        if (isThumbnailGrid) {
          this.updateDetailFileSelection(null);
          if (this.selectedBrowseRowPath() !== path) this.selectedBrowseRowPath.set(path);
        } else {
          this.updateDetailFileSelection(path);
          if (this.selectedBrowseRowPath() !== path) this.selectedBrowseRowPath.set(path);
        }
      } else if (!this.folderRowSelectionActive) {
        this.updateDetailFileSelection(null);
        this.selectedBrowseRowPath.set(null);
        this.keyboardFocusPath.set(null);
      }
    });

    const refreshReverseGeocodingStatus = (): void => {
      void this.cacheManager.getBackgroundReverseGeocodingStatus(this.folderPath() ?? undefined).then(status => {
        this.reverseGeocodingStatus.set(status);
      }).catch(error => console.error('Failed to retrieve Browse reverse-geocoding status', error));
    };
    refreshReverseGeocodingStatus();
    const unsubscribeReverseGeocoding = this.cacheManager.onBackgroundReverseGeocodingStatusChanged(refreshReverseGeocodingStatus);
    this.destroyRef.onDestroy(unsubscribeReverseGeocoding);

    effect(onCleanup => {
      const folder = this.folderPath();
      const recursive = this.includeFilesRecursive();
      if (!folder) {
        this.unsupportedSuffixCount.set(0);
        this.unsupportedSuffixes.set([]);
        return;
      }
      let active = true;
      const refreshUnsupportedSummary = async (): Promise<void> => {
        try {
          const summary = await this.cacheManager.getGalleryUnsupportedSummary(folder, recursive);
          if (!active || this.folderPath() !== folder || this.includeFilesRecursive() !== recursive) return;
          this.unsupportedSuffixCount.set(summary.count);
          this.unsupportedSuffixes.set(summary.suffixes);
        } catch (error) {
          if (!active || this.folderPath() !== folder) return;
          console.error('Failed to read unsupported-file summary from the cache database', error);
          this.unsupportedSuffixCount.set(0);
          this.unsupportedSuffixes.set([]);
        }
      };
      void refreshUnsupportedSummary();
      const normalize = (value: string): string => value.replace(/[\\/]+/g, '\\\\').replace(/\\+$/, '').toLocaleLowerCase();
      let refreshTimer: ReturnType<typeof setTimeout> | null = null;
      const unsubscribe = this.cacheManager.onGalleryFilesChanged(changedDirectory => {
        const root = normalize(folder);
        const changed = normalize(changedDirectory);
        if (changed !== root && !(recursive && changed.startsWith(root + '\\\\'))) return;
        if (refreshTimer !== null) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => {
          refreshTimer = null;
          void refreshUnsupportedSummary();
        }, 150);
      });
      onCleanup(() => {
        active = false;
        if (refreshTimer !== null) clearTimeout(refreshTimer);
        unsubscribe();
      });
    });

    effect(() => {
      // Keep the persisted selection visible in thumbnail and tile layouts.
      // Detail mode is handled by ImageGridComponent because this effect also
      // tracks page changes, which must not pull the detail viewport backwards.
      const selectedPath = this.selectedImagePath();
      const visibilityActive = this.selectionVisibilityActive();
      const images = this.images() ?? [];
      const mode = this.viewMode();
      if (mode === 'details' || mode === 'details-no-thumbnails') return;
      const windowStart = this.windowStart();
      const columns = this.thumbnailColumns();
      const rowHeight = this.thumbnailRowHeight();
      if (!visibilityActive || !selectedPath || !images.some(image => image.path === selectedPath)) return;
      afterNextRender(() => {
        if (this.selectedImagePath() !== selectedPath || this.viewMode() !== mode) return;
        const host = this.elementRef.nativeElement as HTMLElement;
        const viewport = host.closest<HTMLElement>('.wrapper');
        if (!viewport || viewport.clientHeight <= 0) return;
        const rendered = (): HTMLElement | undefined =>
          Array.from(host.querySelectorAll<HTMLElement>('[data-image-path]'))
            .find(element => element.dataset['imagePath'] === selectedPath);
        // Keep the selected tile visible, but do not move it when it is
        // already inside the viewport. Scrolling is only a correction when
        // the target row would otherwise be clipped.
        const localIndex = images.findIndex(image => image.path === selectedPath);
        if (localIndex < 0) return;
        const globalIndex = windowStart + localIndex;
        const targetTop = Math.floor(globalIndex / Math.max(1, columns)) * Math.max(1, rowHeight);
        const targetBottom = targetTop + Math.max(1, rowHeight);
        const visibleTop = viewport.scrollTop;
        const visibleBottom = visibleTop + viewport.clientHeight;
        if (targetTop < visibleTop) {
          viewport.scrollTop = targetTop;
        } else if (targetBottom > visibleBottom) {
          viewport.scrollTop = targetBottom - viewport.clientHeight;
        }

        // Use actual tile bounds for padding and row gaps. A visible tile is
        // never aligned to the top of the scrollport.
        const win = viewport.ownerDocument.defaultView;
        if (!win) return;
        const alignRenderedTile = (): void => {
          if (!viewport.isConnected || viewport.clientHeight <= 0 ||
              this.selectedImagePath() !== selectedPath || this.viewMode() !== mode) return;
          const tile = rendered();
          if (!tile) return;
          const viewportRect = viewport.getBoundingClientRect();
          const tileRect = tile.getBoundingClientRect();
          if (tileRect.top < viewportRect.top) {
            viewport.scrollTop -= viewportRect.top - tileRect.top;
          } else if (tileRect.bottom > viewportRect.bottom) {
            viewport.scrollTop += tileRect.bottom - viewportRect.bottom;
          }
        };
        win.requestAnimationFrame(alignRenderedTile);
      }, { injector: this.injector });
    });

    effect(onCleanup => {
      const folder = this.folderPath();
      const isDetails = this.viewMode() === 'details' || this.viewMode() === 'details-no-thumbnails';
      if (!folder || !isDetails) {
        this.locationDisplayNames.set(new Map());
        return;
      }
      let active = true;
      const refreshLocations = async (): Promise<void> => {
        try {
          const rows = await this.cacheManager.getDirectoryPhotoLocations(folder);
          if (!active || this.folderPath() !== folder) return;
          this.locationDisplayNames.set(new Map(rows
            .filter(row => typeof row.displayName === 'string' && row.displayName.trim().length > 0)
            .map(row => [row.path, row.displayName!])));
        } catch (error) {
          console.error('Failed to read cached gallery location names', error);
        }
      };
      void refreshLocations();
      const unsubscribe = this.cacheManager.onDirectoryPhotoLocationsChanged(changedDirectory => {
        const normalize = (value: string): string => value.replace(/[\\/]+/g, '\\\\').replace(/\\+$/, '').toLocaleLowerCase();
        if (normalize(changedDirectory) === normalize(folder)) void refreshLocations();
      });
      onCleanup(() => { active = false; unsubscribe(); });
    });

    effect(() => {
      const folder = this.folderPath() ?? '';
      const images = this.images() ?? [];
      const refreshToken = this.manualRefresh();
      // GalleryState replaces the array whenever the indexed DB contents change.
      // Comparing array identity avoids sorting/joining 100k paths just to detect a refresh.
      if (folder === this.cacheStatusFolderKey && images === this.cacheStatusImagesRef && refreshToken === this.cacheStatusRefreshToken) return;
      const folderChanged = folder !== this.cacheStatusFolderKey;
      const forceReload = folderChanged || refreshToken !== this.cacheStatusRefreshToken;
      this.cacheStatusFolderKey = folder;
      this.cacheStatusImagesRef = images;
      this.cacheStatusRefreshToken = refreshToken;

      const request = ++this.cacheStatusRequest;
      if (!folder || images.length === 0) {
        this.cacheStatuses.set(new Map());
        this.gpsDateComparisons.set(new Map());
        this.cacheStatusLoading.set(false);
        return;
      }

      const currentPaths = new Set(images.map(image => image.path));
      const currentMetadata = new Map(images.map(image => [
        image.path,
        `${image.size}|${image.modifiedAt ?? image.createdAt}`
      ] as const));
      const changedPaths = new Set(images
        .filter(image => this.cacheStatusImageMetadata.get(image.path) !== currentMetadata.get(image.path))
        .map(image => image.path));
      const updatedStatuses = forceReload ? new Map<string, CacheImageStatus>() : new Map(
        [...this.cacheStatuses()].filter(([path]) => currentPaths.has(path) && !changedPaths.has(path))
      );
      const updatedComparisons = forceReload ? new Map<string, boolean | null>() : new Map(
        [...this.gpsDateComparisons()].filter(([path]) => currentPaths.has(path) && !changedPaths.has(path))
      );
      this.cacheStatusImageMetadata = currentMetadata;
      const isSupported = (image: FileInfo): boolean =>
        supportedFileExtensions.includes(image.ext.toLowerCase().replace('.', ''));
      const missingImages = images.filter(image => isSupported(image)
        && (!updatedStatuses.has(image.path) || changedPaths.has(image.path)));
      for (const image of images) {
        if (!isSupported(image) && !updatedComparisons.has(image.path)) updatedComparisons.set(image.path, null);
      }
      this.cacheStatuses.set(updatedStatuses);
      this.gpsDateComparisons.set(updatedComparisons);
      if (missingImages.length === 0) {
        this.cacheStatusLoading.set(false);
        return;
      }

      this.cacheStatusLoading.set(true);
      const pathRequestVersions = new Map(this.cacheStatusPathRequests);
      void (async (): Promise<void> => {
        for (let offset = 0; offset < missingImages.length; offset += 500) {
          if (request !== this.cacheStatusRequest) return;
          const batch = missingImages.slice(offset, offset + 500);
          const sourceMetadata = batch.map(image => ({ path: image.path, size: image.size, modifiedAt: image.modifiedAt ?? image.createdAt }));
          const statuses = await this.cacheManager.getImageCacheStatuses(batch.map(image => image.path), false, sourceMetadata);
          if (request !== this.cacheStatusRequest) return;
          const batchStatuses = new Map(statuses.map(status => [status.sourceName, status]));
          const nextStatuses = new Map(this.cacheStatuses());
          for (const [sourceName, status] of batchStatuses) {
            const requestVersion = this.cacheStatusPathRequests.get(sourceName) ?? 0;
            const currentStatus = nextStatuses.get(sourceName);
            if (requestVersion > (pathRequestVersions.get(sourceName) ?? 0) && currentStatus) continue;
            nextStatuses.set(sourceName, status);
          }
          this.cacheStatuses.set(nextStatuses);
          const nextComparisons = new Map(this.gpsDateComparisons());
          this.createGpsDateComparisons(batch, batchStatuses).forEach((value, path) => nextComparisons.set(path, value));
          this.gpsDateComparisons.set(nextComparisons);
        }
      })().catch(error => {
        if (request !== this.cacheStatusRequest) return;
        console.error('Failed to retrieve gallery cache statuses', error);
      }).finally(() => {
        if (request === this.cacheStatusRequest) this.cacheStatusLoading.set(false);
      });
    });

    effect(() => {
      const isDate = this.isDateSorted();
      const groups = this.groupedImages();

      if (!isDate || groups.length === 0) {
        this.activeSectionId.set(null);
        this.cleanupObserver();
        return;
      }

      if (!this.activeSectionId() || !groups.some(g => g.months.some(m => m.sectionId === this.activeSectionId()))) {
        this.activeSectionId.set(groups[0]?.months[0]?.sectionId ?? null);
      }

      queueMicrotask(() => {
        this.setupObserver();
      });
    });

    effect(() => {
      const images = this.displayedImages();
      const selectedPath = this.selectedImagePath();
      if (this.folderRowSelectionActive || images.length === 0
        || selectedPath && images.some(image => image.path === selectedPath)) return;
      // A folder row intentionally clears the external image selection. Do not
      // replace that explicit folder selection with the first file in the list.
      // A saved path outside this page remains authoritative while its page is loading.
      if (!selectedPath) this.selectedImagePathChanged.emit(images[0].path);
    });



    this.destroyRef.onDestroy(() => {
      this.cancelPendingDetailKeyboardSelection();
      this.keyboardNavigationKeyDown = false;
      this.cacheStatusRequest++;
      this.cleanupObserver();
    });
  }

  private alignDetailRowBelowHeader(viewport: HTMLElement, selectedPath: string): void {
    const win = viewport.ownerDocument.defaultView;
    if (!win) return;

    // Wait for the virtual list to settle after its scroll position changes.
    // Two animation frames allow the scroll event and Angular's resulting
    // virtual-row update to complete before measuring the selected row.
    win.requestAnimationFrame(() => win.requestAnimationFrame(() => {
      if (!viewport.isConnected || this.selectedImagePath() !== selectedPath) return;
      const host = this.elementRef.nativeElement as HTMLElement;
      const rendered = Array.from(host.querySelectorAll<HTMLElement>('[data-image-path]'))
        .find(element => element.dataset['imagePath'] === selectedPath);
      if (!rendered) return;

      const viewportBottom = viewport.getBoundingClientRect().bottom;
      const headerBottom = viewport.querySelector<HTMLElement>('.detail-native-table thead')
        ?.getBoundingClientRect().bottom ?? viewport.getBoundingClientRect().top;
      const rowRect = rendered.getBoundingClientRect();

      // Keep the selected row where it is while it remains visible. Scroll
      // only when it crosses the sticky header or the viewport's lower edge.
      if (rowRect.top < headerBottom) viewport.scrollTop += rowRect.top - headerBottom;
      else if (rowRect.bottom > viewportBottom) viewport.scrollTop += rowRect.bottom - viewportBottom;
    }));
  }

  scrollToSection(sectionId: string): void {
    this.activeSectionId.set(sectionId);
    const element = (this.elementRef.nativeElement as HTMLElement).querySelector(`#${sectionId}`);
    if (element) {
      element.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  private setupObserver(): void {
    this.cleanupObserver();

    if (typeof window === 'undefined' || !('IntersectionObserver' in window)) {
      return;
    }

    const hostElement = this.elementRef.nativeElement as HTMLElement;
    const root = hostElement.closest('.wrapper');

    this.observer = new IntersectionObserver(
      entries => {
        const visibleEntries = entries.filter(e => e.isIntersecting);
        if (visibleEntries.length > 0) {
          visibleEntries.sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
          const topVisible = visibleEntries[0];
          const sectionId = topVisible.target.getAttribute('id') ?? topVisible.target.getAttribute('data-section-id');
          if (sectionId) {
            this.activeSectionId.set(sectionId);
          }
        }
      },
      {
        root: root ?? null,
        threshold: [ 0, 0.2, 0.5, 1.0 ],
        rootMargin: '0px 0px -40% 0px'
      }
    );

    const sections = hostElement.querySelectorAll('.month-group');
    sections.forEach(section => {
      this.observer?.observe(section);
    });
  }

  private cleanupObserver(): void {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
  }
}
