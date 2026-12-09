import { DOCUMENT } from '@angular/common';
import { createGpxTrackRenderStyle } from './gpx-track-render-style';
import { createPoiFallbackCircleDataUrl } from './poi-icon-renderer';
import { findTimestampPrefixedGpxPath, readGpxFileMetadata, serializeGpxTracks, type GpxTrackFile } from './gpx-track-manager';
import { calculateGpsDistanceMeters, formatCoordinateDms, formatManualGpsPosition, ReverseGeocodingManager, type ReverseGeocodingDisplay } from './gps-location-manager';
import { PhotoDatabaseManager } from './photo-database-manager';
import { buildGpxViewportChunkCache, calculateGpxRenderedPercent, getVisibleGpxSegments, selectGpxViewportChunks, type GpxViewportChunkCache } from './gpx-track-geometry';
import { parseGpxPoint, parseGpxTrackData, parseGpxTrackPoint, parseGpxTrackPointData, parseGpxTrackSegmentNames, parseRoutingWaypointsFromGpx, type GpxTrackPoint, type RouteWaypoint } from './gpx-track-parser';
import { ChangeDetectionStrategy, Component, ElementRef, computed, HostListener, inject, OnDestroy, OnInit, signal, viewChild } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { SliderComponent, ButtonTooltipDirective} from '@light-matter/ui';
import { GpxDatabaseImportComponent } from './gpx-database-import.component';
import { GpxTrackPreviewComponent } from './gpx-track-preview.component';
import { RendererMemoryPanelComponent } from '../../components/renderer-memory-panel/renderer-memory-panel.component';
import { GalleryLocations } from '../../../gallery/services/gallery-locations/gallery-locations';
import { Desktop, formatGpsCoordinates as formatSystemGpsCoordinates, formatOsDateTime, lookupReverseGeocoding, type FixPhotoLocationsProgress, type GeoNamesPoiImportProgress, type GeoNamesFeatureCode, type GpxElevationProfile, type OsmAndHillshadeDatabase } from 'internal-api';
import { ThemeService } from '../../services/theme/theme.service';
import { Configuration } from '../../services/configuration/configuration';
import { take } from 'rxjs';
import { formatNumber } from '../../../ui/utils/format-number';
import { measureTableColumnContentWidth, startTableColumnResize } from '../../../ui/utils/table-column-resize';
import { TableColumnReorderDirective } from '../../../ui/directives/table-column-reorder.directive';
import { TableHeightResizeDirective } from '../../../ui/directives/table-height-resize.directive';
import { buildGpxSymbolTransform, GPX_SYMBOLS, GPX_VEHICLE_SYMBOLS, gpxAnimationDuration, normalizeGpxSymbolSettings } from './gpx-animation';
import { OfflineMapRenderer, createOnlineMapStyle, createOsmAndMapStyle, createOsmAndAtlasMapStyle, createOsmAndAtlasLargeMapStyle, cacheHillshadeTile, createHillshadeTileCacheKey, getCachedHillshadeTile, registerOsmAndAtlasTileProtocol, registerOsmAndAtlasLargeTileProtocol, registerOsmAndLabelsTileProtocol, emitOsmAndLabelsTileStatus, registerOsmAndHillshadeTileProtocol, registerOsmAndTileProtocol, registerMapsforgeTileProtocol, setMapsforgeTileProtocolActive, createMapsforgeMapStyle, registerGarminImgTileProtocol, setGarminImgTileProtocolActive, createGarminImgMapStyle, setOfflineRenderConcurrency, runOfflineRenderTask, subscribeOfflineRenderStatus, type OfflineRenderTaskStatus, type OfflinePhotoMarker, type OfflineMapStyle } from './offline-map-renderer';

interface MapPresetOption { id: string; name: string; osmAndRegex: string; mapsForgeRegex?: string; hillshadeRegex?: string; }
type MapStyle = 'standard' | 'satellite' | 'cycling' | 'topographic' | 'humanitarian' | 'basemap-standard' | 'basemap-gray' | 'basemap-orthofoto';
type MapColor = 'original' | 'light' | 'extra-light' | 'ultra-light' | 'dark' | 'grayscale' | 'pastel' | 'contrast' | 'night';
type MarkerShape = 'double-circle' | 'hexagon' | 'circle' | 'square';
type CurrentMarkerShape = 'pin' | 'circle' | 'square' | 'diamond';
type BoundsMapKind = 'world' | 'europe';
type MapSourceId = 'online' | 'offline' | 'osmand' | 'osmand-atlas' | 'osmand-atlas-large' | 'mapsforge' | 'mapsforge-large' | 'garmin-img' | 'garmin-img-large';
type PoiSourceOpacities = { geonames: number; pocketnavigation: number; custom: number };
interface BoundsMapView { x: number; y: number; width: number; height: number; }
interface ObfBoundsPreview {
  name: string;
  bounds: string | null;
  zoom: string;
  error: string | null;
  rectangles: Array<{ x: number; y: number; width: number; height: number }>;
}

type RouteProfile = 'driving-car' | 'cycling-regular' | 'foot-walking';
interface CustomMapPoi {
  id: number;
  name: string;
  featureClass: string;
  featureCode: string;
  featureName: string;
  latitude: number;
  longitude: number;
  categoryId?: string;
  categoryName?: string;
}
type OfflineMapListFilter = 'all' | 'mbtiles' | 'obf' | 'map' | 'garminImg' | 'hillshade' | 'valhalla' | 'osmandResources' | 'mapsforgeTheme' | 'poi' | 'inUse' | 'active' | 'inactive' | 'missing' | 'updates' | 'current' | 'noMatch';
type RouteProviderId = 'openrouteservice' | 'offline-valhalla';
interface RouteCalculationRequest {
  points: Array<Pick<RouteWaypoint, 'latitude' | 'longitude'>>;
  profile: RouteProfile;
  apiKey?: string;
}
interface RouteCalculationResult {
  provider: RouteProviderId;
  coordinates: Array<{ latitude: number; longitude: number }>;
}

interface TimeSliderSymbolSettings { rotation: number; flipHorizontal: boolean; }


interface GpxTrackSettingsDraft { colorMode: 'fixed' | 'track-based' | 'speed' | 'elevation'; color: string; speedPalette: 'spectrum' | 'cool-warm' | 'viridis' | 'plasma' | 'inferno' | 'terrain' | 'custom-2' | 'custom-3'; customColor1: string; customColor2: string; customColor3: string; speedMinKmh: number; speedMaxKmh: number; elevationMinM: number; elevationMaxM: number; lineStyle: NonNullable<GpxTrackFile['lineStyle']>; lineWidth: number; showDirection: boolean; directionIntervalPx: number; directionArrowSizePx: number; directionArrowOutlineWidthPx: number; trackShadowStrength: number; arrowShadowStrength: number; trackOutlineStrength: number; directionStyle: NonNullable<GpxTrackFile['directionStyle']> }
interface GpxTrackSettingsFavorite { name: string; settings: GpxTrackSettingsDraft; }

interface RenderTimingSummary {
  count: number;
  averageMs: number;
  medianMs: number;
  minMs: number;
  maxMs: number;
}

function summarizeRenderDurations(samples: number[]): RenderTimingSummary {
  if (samples.length === 0) return { count: 0, averageMs: 0, medianMs: 0, minMs: 0, maxMs: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const medianMs = sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
  return {
    count: samples.length,
    averageMs: samples.reduce((sum, value) => sum + value, 0) / samples.length,
    medianMs,
    minMs: sorted[0],
    maxMs: sorted[sorted.length - 1]
  };
}

interface MapErrorEntry {
  id: number;
  timestamp: string;
  source: string;
  renderer: string;
  style: string;
  message: string;
  occurrences: number;
  lastSeenAt: number;
}


@Component({
  selector: 'app-map-window',
  standalone: true,
  imports: [SliderComponent, GpxDatabaseImportComponent, GpxTrackPreviewComponent, RendererMemoryPanelComponent, TableColumnReorderDirective,
    TableHeightResizeDirective,
    ButtonTooltipDirective
  ],
  host: {
    '[class.overlay-mode]': 'overlayMode',
    '[style.--gallery-detail-font-size]': 'galleryDetailFontSize() + "px"',
    '[style.--lumascope-table-font-size]': 'galleryDetailFontSize() + "px"',
    '[style.--lumascope-table-header-font-size]': 'galleryDetailFontSize() + "px"',
    '[style.--detail-selected-row-color]': 'detailTableColors().selectedRow',
    '[style.--detail-odd-row-color]': 'detailTableColors().oddRow',
    '[style.--detail-even-row-color]': 'detailTableColors().evenRow',
    '[style.--detail-filtered-row-color]': 'detailTableColors().filteredRow'
  },
  templateUrl: './map-window.html',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class MapWindow implements OnInit, OnDestroy {
  private readonly document = inject(DOCUMENT);
  private readonly elementRef = inject(ElementRef);
  readonly galleryDetailFontSize = signal(this.readGalleryDetailFontSize());
  readonly detailTableColors = signal({
    selectedRow: '#d18b24',
    oddRow: '#ffffff',
    evenRow: '#f5f5f5',
    filteredRow: '#e8f1fb'
  });
  private tableAutofitFrame: number | null = null;
  private horizontalScrollDiagnosticObserver: MutationObserver | null = null;
  private horizontalScrollDiagnosticFrame: number | null = null;
  private readonly horizontalScrollDiagnosticSignatures = new WeakMap<HTMLElement, string>();
  private readonly horizontalScrollDiagnosticSelectors = [
    '.gpx-database-table',
    '.routing-points-table-wrap',
    '.routing-points-list',
    '.custom-poi-table-scroll',
    '.download-source-table-wrap',
    '.offline-catalogue-table-wrap',
    '.offline-map-list-view',
    '.mbtiles-map-list'
  ].join(',');
  private scheduleHorizontalScrollDiagnostics(): void {
    const win = this.document.defaultView;
    if (!win || this.horizontalScrollDiagnosticFrame !== null) return;
    this.horizontalScrollDiagnosticFrame = win.requestAnimationFrame(() => {
      this.horizontalScrollDiagnosticFrame = null;
      const root = this.elementRef.nativeElement as HTMLElement;
      const targets = Array.from(root.querySelectorAll(this.horizontalScrollDiagnosticSelectors)) as HTMLElement[];
      const candidates = new Set<HTMLElement>();
      // Include every actual horizontal/vertical scrollport in the map window,
      // not only the known table wrappers. This catches regressions introduced
      // by a different wrapper class or by a nested generic scroll container.
      for (const element of Array.from(root.querySelectorAll('*')) as HTMLElement[]) {
        if (element.getClientRects().length === 0) continue;
        const overflowX = win.getComputedStyle(element).overflowX;
        if (overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'overlay') candidates.add(element);
      }
      for (const target of targets) {
        if (target.getClientRects().length === 0) continue;
        candidates.add(target);
        let ancestor = target.parentElement;
        while (ancestor && root.contains(ancestor)) {
          candidates.add(ancestor);
          if (ancestor === root) break;
          ancestor = ancestor.parentElement;
        }
        target.querySelectorAll('table').forEach(table => {
          candidates.add(table as HTMLElement);
          if (table.parentElement) candidates.add(table.parentElement);
        });
      }
      for (const element of candidates) {
        if (element.getClientRects().length === 0) continue;
        const style = win.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        const table = element.matches('table') ? element : element.querySelector('table');
        const tableRect = table?.getBoundingClientRect();
        const payload = {
          element: element.className || element.tagName.toLowerCase(),
          tag: element.tagName.toLowerCase(),
          isTarget: element.matches(this.horizontalScrollDiagnosticSelectors),
          clientWidth: element.clientWidth,
          scrollWidth: element.scrollWidth,
          offsetWidth: element.offsetWidth,
          horizontalOverflow: element.scrollWidth - element.clientWidth,
          rectLeft: Math.round(rect.left * 100) / 100,
          rectRight: Math.round(rect.right * 100) / 100,
          rectWidth: Math.round(rect.width * 100) / 100,
          clientLeft: element.clientLeft,
          clientRight: element.clientLeft + element.clientWidth,
          overflowX: style.overflowX,
          overflowY: style.overflowY,
          scrollbarGutter: style.scrollbarGutter,
          table: table ? {
            clientWidth: table.clientWidth,
            scrollWidth: table.scrollWidth,
            offsetWidth: table.offsetWidth,
            rectLeft: Math.round(tableRect!.left * 100) / 100,
            rectRight: Math.round(tableRect!.right * 100) / 100,
            rectWidth: Math.round(tableRect!.width * 100) / 100,
            computed: (() => {
              const tableStyle = win.getComputedStyle(table);
              return {
                width: tableStyle.width,
                minWidth: tableStyle.minWidth,
                maxWidth: tableStyle.maxWidth,
                boxSizing: tableStyle.boxSizing,
                borderCollapse: tableStyle.borderCollapse,
                borderSpacing: tableStyle.borderSpacing
              };
            })(),
            columns: (() => {
              const columns = Array.from(table.querySelectorAll(':scope > colgroup > col')) as HTMLTableColElement[];
              const headers = Array.from(table.querySelectorAll('thead th')) as HTMLTableCellElement[];
              const firstRow = table.querySelector('tbody tr');
              const cells = firstRow ? Array.from(firstRow.children) as HTMLTableCellElement[] : [];
              return columns.map((column, index) => {
                const header = headers[index] ?? null;
                const cell = cells[index] ?? null;
                const columnStyle = win.getComputedStyle(column);
                const cellStyle = cell ? win.getComputedStyle(cell) : null;
                const cellRect = cell?.getBoundingClientRect();
                return {
                  index,
                  colWidth: columnStyle.width,
                  colInlineWidth: column.style.width,
                  header: header?.textContent?.trim().replace(/\\s+/g, ' ').slice(0, 40) ?? '',
                  headerWidth: header ? Math.round(header.getBoundingClientRect().width * 100) / 100 : null,
                  cellWidth: cellRect ? Math.round(cellRect.width * 100) / 100 : null,
                  cellComputedWidth: cellStyle?.width ?? null,
                  cellMinWidth: cellStyle?.minWidth ?? null,
                  cellPadding: cellStyle ? [cellStyle.paddingLeft, cellStyle.paddingRight] : null,
                  cellBorders: cellStyle ? [cellStyle.borderLeftWidth, cellStyle.borderRightWidth] : null,
                  cellBoxSizing: cellStyle?.boxSizing ?? null
                };
              });
            })(),
            parentChain: (() => {
              const chain: Array<Record<string, unknown>> = [];
              let parent = table.parentElement;
              while (parent && chain.length < 6) {
                const parentStyle = win.getComputedStyle(parent);
                const parentRect = parent.getBoundingClientRect();
                chain.push({
                  element: parent.className || parent.tagName.toLowerCase(),
                  clientWidth: parent.clientWidth,
                  scrollWidth: parent.scrollWidth,
                  offsetWidth: parent.offsetWidth,
                  horizontalOverflow: parent.scrollWidth - parent.clientWidth,
                  rectLeft: Math.round(parentRect.left * 100) / 100,
                  rectRight: Math.round(parentRect.right * 100) / 100,
                  overflowX: parentStyle.overflowX,
                  overflowY: parentStyle.overflowY,
                  width: parentStyle.width,
                  minWidth: parentStyle.minWidth,
                  maxWidth: parentStyle.maxWidth,
                  flex: parentStyle.flex
                });
                parent = parent.parentElement;
              }
              return chain;
            })()
          } : null
        };
        const signature = JSON.stringify(payload);
        if (this.horizontalScrollDiagnosticSignatures.get(element) === signature) continue;
        this.horizontalScrollDiagnosticSignatures.set(element, signature);
        console.warn('[HSCROLL-DIAG]', payload);
      }
    });
  }
  private readonly onHorizontalScrollDiagnosticResize = (): void => this.scheduleHorizontalScrollDiagnostics();
  private readonly onGalleryDetailFontSizeStorage = (event: StorageEvent): void => {
    if (event.key !== 'galleryDetailFontSize' && event.key !== null) return;
    this.galleryDetailFontSize.set(this.readGalleryDetailFontSize());
    this.scheduleVisibleTableAutofit();
  };

  private scheduleVisibleTableAutofit(): void {
    const win = this.document.defaultView;
    if (!win) return;
    if (this.tableAutofitFrame !== null) win.cancelAnimationFrame(this.tableAutofitFrame);
    this.tableAutofitFrame = win.requestAnimationFrame(() => {
      this.tableAutofitFrame = null;
      const root = this.elementRef.nativeElement as HTMLElement;
      const tables = Array.from(root.querySelectorAll('table:has(.offline-column-resizer, .gpx-column-resizer, .grid-column-resizer)')) as HTMLTableElement[];
      for (const table of tables) {
        if (table.getClientRects().length === 0) continue;
        const headers = Array.from(table.querySelectorAll('thead th')) as HTMLTableCellElement[];
        for (const header of headers) {
          const handle = header.querySelector('.offline-column-resizer, .gpx-column-resizer, .grid-column-resizer') as HTMLElement | null;
          if (!handle || header.hidden || header.getClientRects().length === 0) continue;
          const width = measureTableColumnContentWidth(table, header.cellIndex);
          if (width === null) continue;
          const column = (Array.from(table.querySelectorAll(':scope > colgroup > col')) as HTMLTableColElement[])[header.cellIndex] ?? null;
          const fittedWidth = Math.max(42, width) + 'px';
          if (column && !column.hidden) column.style.width = fittedWidth;
          else header.style.width = fittedWidth;
        }
      }
    });
  };

  private readGalleryDetailFontSize(): number {
    try {
      const stored = Number(this.document.defaultView?.localStorage.getItem('galleryDetailFontSize'));
      return Number.isFinite(stored) && stored >= 10 && stored <= 24 ? Math.round(stored) : 12;
    } catch {
      return 12;
    }
  }
  readonly locale = navigator.language;
  protected readonly formatNumber = formatNumber;
  protected readonly offlineMapTypeLabels = {
    mbtiles: 'MBTiles (.mbtiles)',
    obf: 'OsmAnd (.obf)',
    mapsforge: 'MapsForge (.map)',
    garminImg: 'Garmin IMG (.img)',
    hillshade: 'Hillshade (.sqlitedb)'
  } as const;
  protected readonly offlineMapTypeLabel = (type?: string): string =>
    this.offlineMapTypeLabels[type === 'obf' ? 'obf' : type === 'garmin-img' ? 'garminImg' : type === 'mapsforge' || type === 'map' ? 'mapsforge' : type === 'hillshade' ? 'hillshade' : 'mbtiles'];

  private readonly route = inject(ActivatedRoute);
  private readonly galleryLocations = inject(GalleryLocations);
  protected readonly favoriteGpxDatabaseKeys = signal<string[]>([]);
  protected readonly favoriteGpxDatabaseKeysReady = signal(false);
  private favoriteLocationsUnsubscribe: (() => void) | null = null;
  protected readonly overlayMode = this.route.snapshot.queryParamMap.get('overlay') === '1';
  private overlayResizeStart: { edge: string; pointerX: number; pointerY: number; bounds: { x: number; y: number; width: number; height: number } } | null = null;
  private poiDialogBackdropPointerDown = false;
  protected readonly themeService = inject(ThemeService);
  private readonly mapElement = viewChild.required<ElementRef<HTMLElement>>('map');
  private offlineRenderer: OfflineMapRenderer | null = null;
  private geoNamesPoiCustomIcons: Record<string, string> = {};
  private geoNamesPoiFeatureNames: Record<string, string> = {};
  private geoNamesPoiFeatureColors: Record<string, string> = {};
  private geoNamesPoiFeatureIconColors: Record<string, string> = {};
  protected readonly poiIconPickerOpen = signal(false);
  protected readonly poiIconPickerPoi = signal<{ featureCode: string; name: string; featureName: string; featureClass: string; latitude: number | null; longitude: number | null } | null>(null);
  protected readonly poiIconPickerFeatureCodeDetails = signal<GeoNamesFeatureCode | null>(null);
  protected readonly poiIconPickerFeatureCodeLoading = signal(false);
  protected readonly poiIconPickerFeatureCodeError = signal('');
  protected readonly poiIconPickerSearch = signal('');
  protected readonly poiIconPickerItems = signal<Array<{ fileName: string; dataUrl: string }>>([]);
  protected readonly poiIconPickerSelected = signal('');
  protected readonly poiIconPickerCurrent = signal<{ fileName: string; dataUrl: string } | null>(null);
  protected readonly poiIconPickerCurrentIsCustom = signal(false);
  protected readonly poiIconPickerColor = signal('#8a8175');
  protected readonly poiIconPickerCurrentColor = signal('');
  protected readonly poiIconPickerIconColor = signal('#f28c28');
  protected readonly poiIconPickerCurrentIconColor = signal('');
  protected readonly poiIconPickerIconChanged = signal(false);
  protected readonly poiIconPickerColorChanged = signal(false);
  protected readonly poiIconPickerIconColorChanged = signal(false);
  protected readonly poiIconPickerTotal = signal(0);
  private readonly poiIconPickerLoadedQuery = signal('');
  protected readonly poiIconPickerLoading = signal(false);
  protected readonly pocketNavigationIconPickerTotal = signal(0);
  protected readonly poiIconPickerApplying = signal(false);
  protected readonly poiIconPickerApplyError = signal('');
  protected readonly poiIconPickerFallbackPreview = (): string => createPoiFallbackCircleDataUrl(this.poiIconPickerColor());
  private readonly onExcludeImportedPoi = (event: Event): void => {
    const detail = (event as CustomEvent<{ sourceId?: string; id?: number; categoryId?: string; name?: string; latitude?: number; longitude?: number }>).detail;
    if (!detail || !this.desktop || !['geonames', 'pocketnavigation'].includes(detail.sourceId ?? '')
      || !Number.isSafeInteger(detail.id) || typeof detail.name !== 'string'
      || !Number.isFinite(detail.latitude) || !Number.isFinite(detail.longitude)) return;
    void this.desktop.OfflineMap.excludePoi({
      sourceId: detail.sourceId!, id: detail.id!, categoryId: detail.categoryId,
      name: detail.name, latitude: detail.latitude!, longitude: detail.longitude!
    }).then(() => {
      void this.loadExcludedPois();
      if (this.offlineRenderer) this.applyGeoNamesPoiSettings(this.offlineRenderer);
    }).catch(error => {
      console.error('[POI] Could not exclude imported POI:', error);
      this.resourcePackageScanError.set(error instanceof Error ? error.message : String(error));
    });
  };
  private readonly onGeoNamesPoiIconPicker = (event: Event): void => {
    const detail = (event as CustomEvent<{ featureClass?: string; featureCode?: string; name?: string; latitude?: number; longitude?: number; currentIconFileName?: string; customIconFileName?: string; defaultIconFileName?: string; customCircleColor?: string }>).detail;
    if (!detail?.featureCode) return;
    const featureClass = detail.featureClass || 'S';
    this.poiIconPickerPoi.set({ featureCode: detail.featureCode, name: detail.name ?? '', featureName: this.geoNamesPoiFeatureNames[detail.featureCode] ?? '', featureClass, latitude: Number.isFinite(detail.latitude) ? detail.latitude! : null, longitude: Number.isFinite(detail.longitude) ? detail.longitude! : null });
    this.poiIconPickerFeatureCodeDetails.set(null);
    this.poiIconPickerFeatureCodeError.set('');
    this.poiIconPickerApplyError.set('');
    const cachedFeatureDetails = this.customPoiFeatureCodes().find(value =>
      value.featureClass === featureClass && value.featureCode === detail.featureCode
    ) ?? null;
    if (cachedFeatureDetails) {
      this.poiIconPickerFeatureCodeDetails.set(cachedFeatureDetails);
      this.poiIconPickerPoi.update(current => current
        ? { ...current, featureName: this.geoNamesPoiFeatureNames[current.featureCode] ?? cachedFeatureDetails.featureName }
        : current);
      this.poiIconPickerFeatureCodeLoading.set(false);
    } else if (this.desktop) {
      this.poiIconPickerFeatureCodeLoading.set(true);
      void this.desktop.OfflineMap.getGeoNamesFeatureCode(featureClass, detail.featureCode)
        .then(value => {
          this.poiIconPickerFeatureCodeDetails.set(value);
          if (value?.featureName) {
            this.poiIconPickerPoi.update(current => current ? { ...current, featureName: this.geoNamesPoiFeatureNames[current.featureCode] ?? value.featureName } : current);
          }
        })
        .catch(error => this.poiIconPickerFeatureCodeError.set(error instanceof Error ? error.message : String(error)))
        .finally(() => this.poiIconPickerFeatureCodeLoading.set(false));
    } else {
      this.poiIconPickerFeatureCodeLoading.set(false);
    }
    const customFileName = this.geoNamesPoiCustomIcons[detail.featureCode] ?? detail.customIconFileName ?? '';
    const currentFileName = (customFileName || detail.defaultIconFileName || detail.currentIconFileName || '').replace(/\.svg$/i, '.png');
    this.poiIconPickerSelected.set(currentFileName);
    this.poiIconPickerIconChanged.set(false);
    this.poiIconPickerColorChanged.set(false);
    this.poiIconPickerIconColorChanged.set(false);
    this.poiIconPickerCurrentIsCustom.set(!!customFileName);
    const currentColor = this.geoNamesPoiFeatureColors[detail.featureCode] ?? detail.customCircleColor ?? '';
    this.poiIconPickerCurrentColor.set(currentColor);
    this.poiIconPickerColor.set(currentColor || '#8a8175');
    const currentIconColor = this.geoNamesPoiFeatureIconColors[detail.featureCode] ?? '';
    this.poiIconPickerCurrentIconColor.set(currentIconColor);
    this.poiIconPickerIconColor.set(currentIconColor || '#f28c28');
    this.poiIconPickerCurrent.set(null);
    this.poiIconPickerSearch.set('');
    this.poiIconPickerOpen.set(true);
    if (currentFileName && this.desktop) {
      void this.desktop.OsmAndAtlas.getGeoNamesPoiIconData([currentFileName]).then(async data => {
        if (this.poiIconPickerPoi()?.featureCode === detail.featureCode && data[currentFileName]) {
          this.poiIconPickerCurrent.set({ fileName: currentFileName, dataUrl: await this.tintPoiPngDataUrl(data[currentFileName], this.poiIconPickerCurrentIconColor()) });
        }
      }).catch(error => console.warn('[GeoNames] Could not load current POI icon:', error));
    }
    if (!this.poiIconPickerItems().length) void this.loadGeoNamesPoiIconCatalog(true);
  };
  private readonly onPocketNavigationPoiIconPicker = (event: Event): void => {
    const detail = (event as CustomEvent<{ categoryId?: string; categoryName?: string; poiName?: string; latitude?: number; longitude?: number; currentIconFileName?: string }>).detail;
    if (!detail?.categoryId) return;
    void this.openPocketNavigationPoiIconPicker(
      detail.categoryId,
      detail.categoryName ?? detail.categoryId,
      detail.currentIconFileName ?? '',
      detail.poiName ?? '',
      Number.isFinite(detail.latitude) ? detail.latitude! : null,
      Number.isFinite(detail.longitude) ? detail.longitude! : null
    );
  };
  private mapsforgeWorkerOpened = false;
  private garminImgWorkerOpened = false;
  private onlineMbtilesLabelMapId: string | null = null;
  private onlineMbtilesLabelRequest = 0;
  private mapLoadingTimer: ReturnType<typeof setTimeout> | null = null;
  private currentLatitude: number | null = null;
  private currentLongitude: number | null = null;
  protected currentImagePath: string | null = null;
  protected currentFolderPath: string | null = null;
  protected currentFolderRecursive = false;
  get currentImageDatabaseKey(): string | undefined { return (this.currentImagePath ?? this.currentFolderPath)?.slice(0, 2); }
  private currentOfflineMapId: string | null = null;
  private markerScanGeneration = 0;
  private readonly desktop = (window as unknown as { desktop?: Desktop }).desktop;
  private readonly photoDatabaseManager = this.desktop ? new PhotoDatabaseManager(this.desktop) : null;
  private readonly configuration = inject(Configuration);
  private unsubscribeLocation: (() => void) | null = null;
  private locationUpdateVersion = 0;
  private mapInitialization: Promise<void> | null = null;
  private mapWindowConfigRestore: Promise<void> = Promise.resolve();
  private rendererTransition: Promise<void> = Promise.resolve();
  private mapSourceGeneration = 0;
  private osmAndStyleChangeGeneration = 0;
  private osmAndStyleRestore: Promise<void> = Promise.resolve();
  private readonly gpxViewportChunkCache = new Map<string, GpxViewportChunkCache>();
  private readonly gpxVisibleSegmentsCache = new Map<string, {
    source: [number, number][][];
    pointSegments: GpxTrackPoint[][];
    databaseTrack: boolean;
    timeStart: number | null;
    timeEnd: number | null;
    segments: [number, number][][];
  }>();
  private readonly gpxViewportRevision = signal(0);
  private readonly gpxViewportRenderingActive = signal(true);
  private readonly gpxRenderedPercentCache = new Map<string, { revision: number; source: object; percent: number }>();
  private readonly gpxColoredViewportSources = new Map<string, {
    input: Array<{ coordinates: [number, number][]; color: string }>;
    source: [number, number][][];
  }>();
  private readonly gpxViewportChunkPreparing = new Map<string, [number, number][][]>();
  private gpxSegments: [number, number][][] = [];
  protected readonly hasDirectoryPhotoMarkers = (): boolean => this.directoryPhotoMarkers.length > 0;
  private readonly gpxSegmentsByTrack = new Map<string, [number, number][][]>();
  private readonly gpxPointDataByTrack = new Map<string, GpxTrackPoint[][]>();
  // Shared empty fallbacks keep GPX viewport cache keys stable for tracks whose
  // geometry has not been loaded (or contains no points).
  private readonly emptyGpxCoordinateSegments: [number, number][][] = [];
  private readonly emptyGpxPointSegments: GpxTrackPoint[][] = [];
  private readonly gpxSegmentNamesByTrack = new Map<string, string[]>();
  private readonly gpxSpeedSegmentsCache = new Map<string, { points: GpxTrackPoint[][]; key: string; segments: Array<{ coordinates: [number, number][]; color: string }> }>();
  private directoryPhotoMarkers: Array<OfflinePhotoMarker & { gpsTimestamp?: number | null }> = [];
  private directoryPhotoTimestampMarkers: Array<OfflinePhotoMarker & { gpsTimestamp?: number | null }> = [];
  private timeSliderRangeInitialized = false;
  private readonly storagePrefix = 'mapWindow.';
  protected readonly offlineMapListMounted = signal(false);
  protected readonly selectSettingsTab = (tab: 'location' | 'fix' | 'track' | 'routing' | 'poi' | 'timeSlider' | 'marker' | 'view' | 'render' | 'offlineMaps' | 'cache' | 'memory' | 'download' | 'errors'): void => {
    this.activeSettingsTab.set(tab);
    if (tab === 'track' && this.favoriteGpxDatabaseKeysReady()) void this.refreshLatestGpxElevationProfile();
    if (tab === 'offlineMaps') this.offlineMapListMounted.set(true);
    this.persistLocationUiState({ activeSettingsTab: tab });
    this.scheduleVisibleTableAutofit();
  };
  protected readonly settingsOpen = signal(false);
  protected readonly activeSettingsTab = signal<'location' | 'fix' | 'track' | 'routing' | 'poi' | 'timeSlider' | 'marker' | 'view' | 'render' | 'offlineMaps' | 'cache' | 'memory' | 'download' | 'errors'>('location');
  protected readonly renderVisualsEnabled = signal(this.readSetting('renderVisualsEnabled', 'true') === 'true');
  protected readonly renderWorkerCount = signal(this.readNumber('renderWorkerCount', 1, 1, 4));
  protected readonly photoPreviewSize = signal(this.readNumber('photoPreviewSize', 120, 60, 240));
  protected readonly offlineRenderTasks = signal<OfflineRenderTaskStatus[]>([]);
  private offlineRenderStatusUnsubscribe: (() => void) | null = null;
  protected readonly scaleVisible = signal(this.readSetting('scaleVisible', 'true') === 'true');
  protected readonly mapScaleOpacity = signal(this.readNumber('mapScaleOpacity', 100, 0, 100));
  protected readonly mapBoundsVisible = signal(this.readSetting('mapBoundsVisible', 'false') === 'true');
  protected readonly optimizedObfSelectionEnabled = signal(this.readSetting('optimizedObfSelectionEnabled', 'false') === 'true');
  protected readonly canShowMapBounds = computed(() => {
    const supportedMapType = this.mapSource() === 'offline' ? 'mbtiles'
      : this.mapSource() === 'osmand' || this.isOsmAndAtlasSource() ? 'obf' : null;
    return this.zoomLevel() <= 10 && supportedMapType !== null
      && this.offlineMaps().some(map => map.type === supportedMapType && map.enabled && !!map.bounds
        && !this.isWorldMapBounds(map));
  });
  protected readonly renderActiveCount = signal(0);
  protected readonly renderDisplayPending = signal(false);
  protected readonly renderTotalCount = signal(0);
  protected readonly renderProgressValue = computed(() => this.rerenderVisibleTilesBusy()
    ? this.rerenderVisibleTilesProgress().completed
    : Math.max(0, this.renderTotalCount() + this.hillshadeTotalCount()
      - this.renderActiveCount() - this.hillshadeActiveCount()));
  protected readonly renderProgressMaximum = computed(() => this.rerenderVisibleTilesBusy()
    ? Math.max(1, this.rerenderVisibleTilesProgress().total + 1)
    : Math.max(1, this.renderTotalCount() + this.hillshadeTotalCount() + 1));
  protected readonly hillshadeProgressValue = computed(() => this.hillshadeCompletedCount());
  protected readonly hillshadeProgressMaximum = computed(() =>
    Math.max(1, this.hillshadeTotalCount()));
  protected readonly opacitySectionOpen = signal(this.readSetting('opacitySectionOpen', 'true') === 'true');
  protected readonly renderSectionOpen = signal(this.readSetting('renderSectionOpen', 'false') === 'true');
  private readonly activeRenderTiles = new Set<string>();
  private readonly seenRenderTiles = new Set<string>();
  private renderDisplayFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private mapDisplayReadyDuringForcedRerender = false;
  private readonly currentTileRequestResults = new Map<string, 'pending' | 'cached'>();
  protected readonly totalRenderTileCounts = signal({ rendered: 0, cached: 0, failed: 0 });
  protected readonly lastRenderTileCounts = signal({ rendered: 0, cached: 0, failed: 0 });
  private readonly totalRenderDurationSamples = signal<number[]>([]);
  private readonly lastRenderDurationSamples = signal<number[]>([]);
  private readonly totalRenderQueueSamples = signal<number[]>([]);
  private readonly lastRenderQueueSamples = signal<number[]>([]);
  protected readonly totalRenderTiming = computed(() => summarizeRenderDurations(this.totalRenderDurationSamples()));
  protected readonly lastRenderTiming = computed(() => summarizeRenderDurations(this.lastRenderDurationSamples()));
  protected readonly totalRenderQueueTiming = computed(() => summarizeRenderDurations(this.totalRenderQueueSamples()));
  protected readonly lastRenderQueueTiming = computed(() => summarizeRenderDurations(this.lastRenderQueueSamples()));
  protected readonly hillshadeActiveCount = signal(0);
  protected readonly hillshadeDisplayPending = signal(false);
  protected readonly hillshadeTotalCount = signal(0);
  protected readonly hillshadeCompletedCount = signal(0);
  protected readonly totalHillshadeTileCounts = signal({ rendered: 0, failed: 0 });
  protected readonly lastHillshadeTileCounts = signal({ rendered: 0, failed: 0 });
  private readonly activeHillshadeTiles = new Set<string>();
  private readonly seenHillshadeTiles = new Set<string>();
  private readonly completedHillshadeTiles = new Set<string>();
  private disclosureStateKey(section: HTMLDetailsElement): string | null {
    const panel = section.closest<HTMLElement>('.settings-tab-panel');
    const tab = panel?.dataset['settingsTab'];
    if (!tab) return null;
    const sections = Array.from(panel.querySelectorAll('details'));
    const sectionIndex = sections.indexOf(section);
    return sectionIndex < 0 ? null : tab + ':' + sectionIndex;
  }
  private restoreDisclosureStates(states: Record<string, unknown>): void {
    const panels = Array.from(document.querySelectorAll<HTMLElement>('.settings-tab-panels > .settings-tab-panel'));
    panels.forEach((panel, panelIndex) => {
      const tab = panel.dataset['settingsTab'];
      if (!tab) return;
      Array.from(panel.querySelectorAll<HTMLDetailsElement>('details')).forEach((section, sectionIndex) => {
        const stableKey = tab + ':' + sectionIndex;
        let value = states[stableKey];
        if (typeof value !== 'boolean') {
          const legacyPanelIndex = tab === 'fix' ? 0 : panelIndex > 1 ? panelIndex - 1 : panelIndex;
          const legacySectionIndex = tab === 'fix' ? sectionIndex : tab === 'location' ? sectionIndex + 2 : sectionIndex;
          value = states[legacyPanelIndex + ':' + legacySectionIndex];
        }
        if (typeof value === 'boolean') {
          section.open = value;
          if (tab === 'fix' && sectionIndex === 1) this.fixLocationSectionOpen.set(value);
        }
      });
    });
  }
  protected readonly onDisclosureStateToggle = (event: Event): void => {
    const section = event.target;
    if (!(section instanceof HTMLDetailsElement)) return;
    const key = this.disclosureStateKey(section);
    if (!key) return;
    const current = this.disclosureStates;
    current[key] = section.open;
    this.persistLocationUiState({ disclosureStates: { ...current } });
  };
  private disclosureStates: Record<string, boolean> = {};
  private readonly persistLocationUiState = (patch: Record<string, unknown>): void => {
    void this.desktop?.ProcessManager.setAppSettingsSection('mapWindow', patch)
      .catch(error => console.warn('[Location] Could not persist window UI state:', error));
  };
  protected readonly changeScaleVisible = (visible: boolean): void => {
    this.scaleVisible.set(visible);
    this.saveSetting('scaleVisible', visible);
    this.persistLocationUiState({ scaleVisible: visible });
    this.applyScaleVisibility();
  };
  protected readonly changeMapScaleOpacity = (value: string | number): void => {
    const opacity = Number(value);
    if (!Number.isFinite(opacity)) return;
    const next = Math.max(0, Math.min(100, Math.round(opacity)));
    this.mapScaleOpacity.set(next);
    this.saveSetting('mapScaleOpacity', next);
    this.persistLocationUiState({ mapScaleOpacity: next });
    this.offlineRenderer?.setScaleOpacity(next / 100);
  };
  protected readonly changeCrosshairOpacity = (value: string | number): void => {
    const opacity = Number(value);
    if (!Number.isFinite(opacity)) return;
    const next = Math.max(0, Math.min(100, Math.round(opacity)));
    this.crosshairOpacity.set(next);
    this.saveSetting('crosshairOpacity', next);
    this.persistLocationUiState({ crosshairOpacity: next });
  };
  private applyScaleVisibility(): void {
    const visible = this.scaleVisible();
    this.offlineRenderer?.setScaleVisible(visible);
    this.offlineRenderer?.setScaleOpacity(this.mapScaleOpacity() / 100);
  }
  protected readonly changeMapBoundsVisible = (visible: boolean): void => {
    if (visible && !this.canShowMapBounds()) return;
    this.mapBoundsVisible.set(visible);
    this.saveSetting('mapBoundsVisible', visible);
    this.persistLocationUiState({ mapBoundsVisible: visible });
    this.applyMapBoundsVisibility();
  };
  protected readonly changeOptimizedObfSelectionEnabled = (enabled: boolean): void => {
    this.optimizedObfSelectionEnabled.set(enabled);
    this.saveSetting('optimizedObfSelectionEnabled', enabled);
    this.persistLocationUiState({ optimizedObfSelectionEnabled: enabled });
    const renderer = this.offlineRenderer;
    const source = this.mapSource();
    if (!renderer || (source !== 'osmand' && !this.isOsmAndAtlasSource(source))) return;
    void this.updateActiveObfMapsForViewport(renderer, source).then(() => {
      renderer.refreshVisibleTiles();
    }).catch(error => console.warn('[OsmAnd] Could not apply OBF selection mode:', error));
  };
  private isWorldMapBounds(map: import('internal-api').OfflineMapStatus): boolean {
    const name = ((map.name || '') + ' ' + (map.fileName || '')).toLowerCase();
    if (name.includes('world')) return true;
    const values = map.bounds?.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
    if (values.length !== 4 || values.some(value => !Number.isFinite(value))) return false;
    const [west, south, east, north] = values;
    const longitudeSpan = east >= west ? east - west : 360 - west + east;
    return longitudeSpan >= 300 && north - south >= 140;
  }
  private getActiveOfflineMapBounds(): Array<{ bounds: [number, number, number, number]; name: string }> {
    const supportedMapType = this.mapSource() === 'offline' ? 'mbtiles'
      : this.mapSource() === 'osmand' || this.isOsmAndAtlasSource() ? 'obf' : null;
    if (!supportedMapType) return [];
    return this.offlineMaps().flatMap(map => {
      if (map.type !== supportedMapType || !map.enabled || !map.bounds || this.isWorldMapBounds(map)) return [];
      const values = map.bounds.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
      if (values.length !== 4 || values.some(value => !Number.isFinite(value))) return [];
      const [west, south, east, north] = values;
      if (west < -180 || west > 180 || east < -180 || east > 180
        || south < -90 || north > 90 || south > north) return [];
      return [{ bounds: [west, south, east, north] as [number, number, number, number], name: map.name || map.fileName || 'Unnamed map' }];
    });
  }
  private applyMapBoundsVisibility(): void {
    this.offlineRenderer?.setMapBoundsOverlay(this.getActiveOfflineMapBounds(), this.mapBoundsVisible() && this.canShowMapBounds());
  }

    protected readonly changeRenderWorkerCount = (value: string | number): void => {
    const count = Number(value);
    if (!Number.isFinite(count)) return;
    const next = Math.max(1, Math.min(4, Math.round(count)));
    this.renderWorkerCount.set(next);
    this.saveSetting('renderWorkerCount', next);
    setOfflineRenderConcurrency(next);
  };
  protected readonly changePhotoPreviewSize = (value: string | number): void => {
    const size = Number(value);
    if (!Number.isFinite(size)) return;
    const next = Math.max(60, Math.min(240, Math.round(size / 10) * 10));
    this.photoPreviewSize.set(next);
    this.saveSetting('photoPreviewSize', next);
    this.offlineRenderer?.setPhotoPreviewSize(next);
  };
  protected readonly changeRenderVisualsEnabled = (enabled: boolean): void => {
    this.renderVisualsEnabled.set(enabled);
    this.saveSetting('renderVisualsEnabled', enabled);
    window.dispatchEvent(new CustomEvent('lumascope-osmand-tile-visuals', { detail: { enabled } }));
    this.persistLocationUiState({ renderVisualsEnabled: enabled });
  };
  protected readonly onLocationDetailsToggle = (event: Event): void => {
    const section = event.currentTarget;
    if (!(section instanceof HTMLDetailsElement)) return;
    const isOpacity = section.classList.contains('opacity-settings');
    const isRender = section.classList.contains('view-rerender-section');
    if (isOpacity) this.opacitySectionOpen.set(section.open);
    if (isRender) this.renderSectionOpen.set(section.open);
    if (isOpacity) this.persistLocationUiState({ opacitySectionOpen: section.open });
    if (isRender) this.persistLocationUiState({ renderSectionOpen: section.open });
  };
  protected readonly renderInitStatus = signal('');
  private readonly onMapsforgeTileError = (event: Event): void => {
    if (!this.isMapsforgeSource()) return;
    const detail = (event as CustomEvent<{ message?: string; zoom?: number; column?: number; row?: number }>).detail;
    const message = detail?.message ?? 'Unknown Mapsforge tile error.';
    const noCoverage = /No loaded Mapsforge map covers tile/i.test(message);
    this.mapDisplayNotice.set(noCoverage
      ? 'No active Mapsforge map covers the current map area. Check the geographic coverage of the enabled .map files.'
      : 'Mapsforge tile rendering failed: ' + message);
    this.recordMapError('Mapsforge tile coverage', message);
  };

  private resetLastRenderCountsForViewport(): void {
    this.activeRenderTiles.clear();
    this.seenRenderTiles.clear();
    this.currentTileRequestResults.clear();
    this.lastRenderTileCounts.set({ rendered: 0, cached: 0, failed: 0 });
    this.lastRenderDurationSamples.set([]);
    this.lastRenderQueueSamples.set([]);
    this.lastHillshadeTileCounts.set({ rendered: 0, failed: 0 });
    this.hillshadeTotalCount.set(0);
    this.hillshadeCompletedCount.set(0);
    this.activeHillshadeTiles.clear();
    this.seenHillshadeTiles.clear();
    this.completedHillshadeTiles.clear();
    this.hillshadeActiveCount.set(0);
    this.renderActiveCount.set(0);
    this.renderTotalCount.set(0);
  }

  private isOsmAndAtlasSource(source: string = this.mapSource()): source is 'osmand-atlas' | 'osmand-atlas-large' {
    return source === 'osmand-atlas' || source === 'osmand-atlas-large';
  }

  private isMapsforgeSource(source: string = this.mapSource()): source is 'mapsforge' | 'mapsforge-large' {
    return source === 'mapsforge' || source === 'mapsforge-large';
  }

  private isGarminImgSource(source: string = this.mapSource()): source is 'garmin-img' | 'garmin-img-large' {
    return source === 'garmin-img' || source === 'garmin-img-large';
  }

  private readonly onOsmAndTileStatus = (event: Event): void => {
    const detail = (event as CustomEvent<{ protocol?: string; status?: string; error?: string; zoom?: number; column?: number; row?: number; totalDurationMs?: number; queueWaitMs?: number }>).detail;
    const expectedProtocol = this.mapSource() === 'osmand-atlas-large' ? 'osmand-atlas-large' : this.isOsmAndAtlasSource() ? 'osmand-atlas' : this.mapSource() === 'osmand' ? 'osmand' : this.isMapsforgeSource() ? (this.mapSource() === 'mapsforge-large' ? 'mapsforge-large' : 'mapsforge') : this.isGarminImgSource() ? (this.mapSource() === 'garmin-img-large' ? 'garmin-img-large' : 'garmin-img') : null;
    if (detail?.status === 'diagnostic' && (detail.protocol === 'osmand-atlas' || detail.protocol === 'osmand-atlas-large') && detail.error) {
      this.recordMapError('OsmAnd Atlas helper', detail.error);
      return;
    }
    if (!detail || (detail.protocol !== 'osmand' && detail.protocol !== 'osmand-atlas' && detail.protocol !== 'osmand-atlas-large' && detail.protocol !== 'osmand-labels' && detail.protocol !== 'mapsforge' && detail.protocol !== 'mapsforge-large' && detail.protocol !== 'garmin-img' && detail.protocol !== 'garmin-img-large')) return;
    const key = `${detail.protocol}/${detail.zoom}/${detail.column}/${detail.row}`;
    if (detail.status === 'loading' || detail.status === 'rerendering') {
      this.clearRenderDisplayFallback();
      this.renderDisplayPending.set(false);
      this.activeRenderTiles.add(key);
      this.currentTileRequestResults.set(key, 'pending');
      if (!this.seenRenderTiles.has(key)) {
        this.seenRenderTiles.add(key);
        this.renderTotalCount.update(total => total + 1);
      }
    } else if (detail.status === 'cache-loading') {
      if (this.currentTileRequestResults.get(key) !== 'cached') {
        this.currentTileRequestResults.set(key, 'cached');
        this.totalRenderTileCounts.update(counts => ({ ...counts, cached: counts.cached + 1 }));
        this.lastRenderTileCounts.update(counts => ({ ...counts, cached: counts.cached + 1 }));
      }
    } else if (detail.status === 'loaded' || detail.status === 'warning') {
      if (this.currentTileRequestResults.get(key) !== 'cached') {
        if (typeof detail.totalDurationMs === 'number' && Number.isFinite(detail.totalDurationMs) && detail.totalDurationMs >= 0) {
          const duration = detail.totalDurationMs;
          this.totalRenderDurationSamples.update(samples => [...samples, duration]);
          this.lastRenderDurationSamples.update(samples => [...samples, duration].slice(-500));
        }
        if (typeof detail.queueWaitMs === 'number' && Number.isFinite(detail.queueWaitMs) && detail.queueWaitMs >= 0) {
          const queueWait = detail.queueWaitMs;
          this.totalRenderQueueSamples.update(samples => [...samples, queueWait]);
          this.lastRenderQueueSamples.update(samples => [...samples, queueWait].slice(-500));
        }
        this.totalRenderTileCounts.update(counts => ({ ...counts, rendered: counts.rendered + 1 }));
        this.lastRenderTileCounts.update(counts => ({ ...counts, rendered: counts.rendered + 1 }));
      }
      this.currentTileRequestResults.delete(key);
      this.activeRenderTiles.delete(key);
    } else if (detail.status === 'error') {
      if (detail.protocol !== 'mapsforge' && detail.protocol !== 'mapsforge-large') {
        this.recordMapError(
          detail.protocol === 'garmin-img' || detail.protocol === 'garmin-img-large' ? 'Garmin IMG tile' : (detail.protocol === 'osmand-atlas' || detail.protocol === 'osmand-atlas-large') ? 'OsmAnd Atlas tile' : 'OsmAnd tile',
          (detail.error || 'Tile rendering failed') + ' [z=' + detail.zoom + ', x=' + detail.column + ', y=' + detail.row + ']'
        );
      }
      this.totalRenderTileCounts.update(counts => ({ ...counts, failed: counts.failed + 1 }));
      this.lastRenderTileCounts.update(counts => ({ ...counts, failed: counts.failed + 1 }));
      this.currentTileRequestResults.delete(key);
      this.activeRenderTiles.delete(key);
    } else if (detail.status === 'cancelled') {
      this.currentTileRequestResults.delete(key);
      this.activeRenderTiles.delete(key);
    }
    this.renderActiveCount.set(this.activeRenderTiles.size);
    if (this.activeRenderTiles.size === 0 && ['loaded', 'error', 'cancelled', 'warning'].includes(detail.status ?? '')) {
      this.renderDisplayPending.set(true);
      console.info('[MapDisplay][status] waiting for MapLibre display', {
        protocol: detail.protocol,
        status: detail.status,
        renderTotal: this.renderTotalCount(),
        renderActive: this.renderActiveCount(),
        hillshadeActive: this.hillshadeActiveCount(),
        time: Math.round(performance.now())
      });
      this.scheduleRenderDisplayFallback();
    }
    if (!expectedProtocol || detail.protocol !== expectedProtocol || !this.renderInitStatus()) return;
    if (detail.status === 'loading') this.renderInitStatus.set('Loading first tile …');
    else if (detail.status === 'loaded' || detail.status === 'warning' || detail.status === 'error' || detail.status === 'cache-loading') this.renderInitStatus.set('');
  };
  private readonly onHillshadeTileStatus = (event: Event): void => {
    const detail = (event as CustomEvent<{ key?: string; status?: string; error?: string; zoom?: number; column?: number; row?: number }>).detail;
    if (!detail || !detail.key) return;
    const key = detail.key;
    if (detail.status === 'loading') {
      this.clearRenderDisplayFallback();
      this.renderDisplayPending.set(false);
      this.hillshadeDisplayPending.set(false);
      this.completedHillshadeTiles.delete(key);
      this.hillshadeCompletedCount.set(this.completedHillshadeTiles.size);
      this.activeHillshadeTiles.add(key);
      if (!this.seenHillshadeTiles.has(key)) {
        this.seenHillshadeTiles.add(key);
        this.hillshadeTotalCount.update(total => total + 1);
      }
    } else if (detail.status === 'loaded') {
      this.completedHillshadeTiles.add(key);
      this.hillshadeCompletedCount.set(this.completedHillshadeTiles.size);
      this.totalHillshadeTileCounts.update(counts => ({ ...counts, rendered: counts.rendered + 1 }));
      this.lastHillshadeTileCounts.update(counts => ({ ...counts, rendered: counts.rendered + 1 }));
      this.activeHillshadeTiles.delete(key);
    } else if (detail.status === 'error') {
      this.completedHillshadeTiles.add(key);
      this.hillshadeCompletedCount.set(this.completedHillshadeTiles.size);
      this.totalHillshadeTileCounts.update(counts => ({ ...counts, failed: counts.failed + 1 }));
      this.lastHillshadeTileCounts.update(counts => ({ ...counts, failed: counts.failed + 1 }));
      this.activeHillshadeTiles.delete(key);
      this.recordMapError('Hillshade tile', (detail.error || 'Hillshade tile rendering failed')
        + ' [z=' + detail.zoom + ', x=' + detail.column + ', y=' + detail.row + ']', true);
    } else if (detail.status === 'cancelled') {
      this.activeHillshadeTiles.delete(key);
    }
    this.hillshadeActiveCount.set(this.activeHillshadeTiles.size);
    if (this.activeHillshadeTiles.size === 0 && ['loaded', 'error', 'cancelled'].includes(detail.status ?? '')) {
      this.hillshadeDisplayPending.set(true);
      this.renderDisplayPending.set(true);
      this.scheduleRenderDisplayFallback();
    }
  };
  private clearRenderDisplayFallback(): void {
    if (this.renderDisplayFallbackTimer !== null) {
      clearTimeout(this.renderDisplayFallbackTimer);
      this.renderDisplayFallbackTimer = null;
    }
  }
  private scheduleRenderDisplayFallback(): void {
    this.clearRenderDisplayFallback();
    // MapLibre normally emits an idle/display-ready event after uploading the
    // final tile. Keep the status responsive if that event is skipped while
    // the map is being resized or another source keeps the map non-idle.
    this.renderDisplayFallbackTimer = setTimeout(() => {
      this.renderDisplayFallbackTimer = null;
      if (this.renderActiveCount() === 0 && this.hillshadeActiveCount() === 0 && !this.rerenderVisibleTilesBusy()) {
        console.warn('[MapDisplay][status] idle event not received; releasing display status via fallback', {
          renderTotal: this.renderTotalCount(),
          renderActive: this.renderActiveCount(),
          hillshadeActive: this.hillshadeActiveCount(),
          time: Math.round(performance.now())
        });
        this.renderDisplayPending.set(false);
        this.hillshadeDisplayPending.set(false);
      }
    }, 1000);
  }
  private readonly onMapDisplayReady = (): void => {
    console.info('[MapDisplay][status] MapLibre idle/display-ready received', {
      renderActive: this.renderActiveCount(),
      hillshadeActive: this.hillshadeActiveCount(),
      rerenderBusy: this.rerenderVisibleTilesBusy(),
      time: Math.round(performance.now())
    });
    if (this.renderActiveCount() === 0 && this.hillshadeActiveCount() === 0) {
      if (this.rerenderVisibleTilesBusy()) {
        // MapLibre can become idle before the forced-rerender task has finished
        // its cache refresh. Remember the event so the status can be released
        // immediately when that task drops its busy flag.
        this.mapDisplayReadyDuringForcedRerender = true;
      } else {
        this.clearRenderDisplayFallback();
        this.renderDisplayPending.set(false);
        this.hillshadeDisplayPending.set(false);
      }
    }
  };
  protected readonly colorMenuOpen = signal(false);
  protected readonly mapSourceMenuOpen = signal(false);
  protected readonly selectedMapSourceType = computed(() => ({
    online: 'Online map',
    offline: 'MBTiles',
    osmand: 'OsmAnd (no labels)',
    'osmand-atlas': 'OsmAnd Atlas (tile 256)',
    'osmand-atlas-large': 'OsmAnd Atlas (tile 1024)',
    mapsforge: 'MapsForge (tile 256)',
    'mapsforge-large': 'MapsForge (tile 1024)',
    'garmin-img': 'Garmin IMG (tile 256)',
    'garmin-img-large': 'Garmin IMG (tile 1024)'
  })[this.mapSource()]);
  protected readonly selectMapSource = (source: MapSourceId): void => {
    this.mapSourceMenuOpen.set(false);
    this.changeMapSource(source);
  };
  protected readonly alwaysOnTop = signal(this.readSetting('alwaysOnTop', 'false') === 'true');
  protected readonly mapStyle = signal<MapStyle>(this.readSetting('style', 'standard') as MapStyle);
  protected readonly onlineCenterTileUrl = signal('');
  protected readonly mapSource = signal<MapSourceId>((['online', 'offline', 'osmand', 'osmand-atlas', 'osmand-atlas-large', 'mapsforge', 'mapsforge-large', 'garmin-img', 'garmin-img-large'] as string[]).includes(this.readSetting('source', 'online')) ? this.readSetting('source', 'online') as MapSourceId : 'online');
  protected readonly offlineMapStyle = signal<OfflineMapStyle>(this.readSetting('offlineStyle', 'lumascope') as OfflineMapStyle);
  protected readonly osmAndStyle = signal('default.render.xml');
  protected readonly osmAndStyles = signal<import('internal-api').OsmAndRenderingStyle[]>([]);
  protected readonly offlineMapStatus = signal<import('internal-api').OfflineMapStatus | null>(null);
  protected readonly offlineMaps = signal<import('internal-api').OfflineMapStatus[]>([]);
  // The initial map-source restore can run before the asynchronous offline-map catalogue is loaded.
  protected readonly offlineMapsLoaded = signal(false);
  protected readonly viewportObfMapIds = signal<string[]>([]);
  protected readonly viewportObfMaps = computed(() => {
    const ids = new Set(this.viewportObfMapIds());
    return this.offlineMaps().filter(map => map.type === 'obf' && ids.has(map.id));
  });
  protected readonly obfBoundsPreview = signal<ObfBoundsPreview | null>(null);
  protected readonly boundsMapViews = signal<Record<BoundsMapKind, BoundsMapView>>({
    world: { x: 0, y: 0, width: 360, height: 180 },
    europe: { x: 850, y: 70, width: 500, height: 350 }
  });
  private boundsMapDrag: {
    kind: BoundsMapKind; pointerId: number; startX: number; startY: number;
    startView: BoundsMapView; rect: DOMRect;
  } | null = null;
  protected readonly offlineMapListFilter = signal<OfflineMapListFilter>(this.readEnumSetting<OfflineMapListFilter>('offlineMapListFilter', 'all', ['all', 'mbtiles', 'obf', 'map', 'garminImg', 'hillshade', 'valhalla', 'osmandResources', 'mapsforgeTheme', 'poi', 'inUse', 'active', 'inactive', 'missing', 'updates', 'current', 'noMatch']));
  protected readonly changeOfflineMapListFilter = (value: string): void => {
    const allowed: readonly OfflineMapListFilter[] = ['all', 'mbtiles', 'obf', 'map', 'garminImg', 'hillshade', 'valhalla', 'osmandResources', 'mapsforgeTheme', 'inUse', 'active', 'inactive', 'missing', 'updates', 'current', 'noMatch'];
    if (!allowed.includes(value as OfflineMapListFilter)) return;
    this.offlineMapListFilter.set(value as OfflineMapListFilter);
    this.saveSetting('offlineMapListFilter', value);
  };
  protected readonly filteredResourcePackageEntries = computed(() => {
    const entries = this.resourcePackageEntries();
    const filter = this.offlineMapListFilter();
    const filtered = filter === 'all' ? entries
      : filter === 'valhalla' ? entries.filter(entry => entry.type === 'valhalla')
      : filter === 'osmandResources' ? entries.filter(entry => entry.type === 'osmand-resources')
      : filter === 'mapsforgeTheme' ? entries.filter(entry => entry.type === 'mapsforge-theme')
      : filter === 'poi' ? entries.filter(entry => entry.type === 'poi-source')
      : [];
    const sort = this.offlineMapSort();
    return [...filtered].sort((a, b) => {
      const typeOrder = a.type.localeCompare(b.type, undefined, { numeric: true, sensitivity: 'base' });
      const fileOrder = a.fileName.localeCompare(b.fileName, undefined, { numeric: true, sensitivity: 'base' });
      const direction = sort.direction === 'asc' ? 1 : -1;
      return sort.column === 'name'
        ? direction * fileOrder || typeOrder
        : direction * typeOrder || fileOrder;
    });
  });
  protected readonly resourcePackageEntryTypeLabel = (type: import('internal-api').ResourcePackageEntry['type']): string =>
    type === 'valhalla' ? 'Valhalla (offline routing)'
      : type === 'osmand-resources' ? 'OsmAnd resources'
      : type === 'mapsforge-theme' ? 'Mapsforge XML theme'
      : 'POI source';
  protected readonly resourcePackageEntryActive = (entry: import('internal-api').ResourcePackageEntry): boolean =>
    entry.type === 'poi-source' ? entry.enabled === true
      : entry.type === 'valhalla' && entry.sourcePath.replace(/\\/g, '/').toLocaleLowerCase() === this.routeValhallaConfigPath().replace(/\\/g, '/').toLocaleLowerCase();
  protected readonly resourcePackageEntryAvailable = (entry: import('internal-api').ResourcePackageEntry): boolean =>
    entry.type !== 'valhalla' || this.valhallaConfigurations().some(configuration =>
      configuration.available && configuration.path.replace(/\\/g, '/').toLocaleLowerCase() === entry.sourcePath.replace(/\\/g, '/').toLocaleLowerCase());
  protected readonly offlineMapUpdateCheckBusy = signal(false);
  protected readonly offlineMapUpdateCheckStatus = signal('');
  protected readonly offlineMapCatalogueFiles = signal<import('internal-api').OfflineMapCatalogueFile[]>([]);
  protected readonly offlineMapCatalogueSummary = signal('No catalogue has been checked yet.');
  private readonly offlineMapStats = computed(() => {
    let activeCount = 0;
    let availableCount = 0;
    let missingCount = 0;
    let unselectedCount = 0;
    const inUseIds = new Set<string>();
    for (const map of this.offlineMaps()) {
      if (map.enabled && map.available) activeCount++;
      if (map.available) availableCount++;
      if (this.offlineMapHasMissingFile(map)) missingCount++;
      if (map.available && !map.enabled) unselectedCount++;
      if (this.calculateOfflineMapInUse(map)) inUseIds.add(map.id);
    }
    return { activeCount, availableCount, missingCount, unselectedCount, inUseIds };
  });
  protected readonly activeOfflineMapCount = computed(() => this.offlineMapStats().activeCount);
  protected readonly activeOsmandMapCount = computed(() => this.viewportObfMapIds().length);
  protected readonly configuredOsmandMapCount = computed(() => this.offlineMaps().filter(map => map.type === 'obf' && map.enabled && map.available).length);
  protected readonly configuredMbtilesMapCount = computed(() => this.offlineMaps().filter(map => (map.type === 'mbtiles' || !map.type) && map.enabled && map.available).length);
  protected readonly canShowMbtilesLabels = computed(() => ['offline', 'online', 'mapsforge', 'mapsforge-large', 'osmand', 'osmand-atlas', 'osmand-atlas-large'].includes(this.mapSource()) && this.configuredMbtilesMapCount() > 0);
  protected readonly inUseOfflineMapCount = computed(() => this.offlineMapStats().inUseIds.size);
  protected readonly filteredOffline = computed(() => {
    const maps = this.offlineMaps();
    const filter = this.offlineMapListFilter();
    if (filter === 'mbtiles') return maps.filter(map => map.type === 'mbtiles' || !map.type);
    if (filter === 'obf') return maps.filter(map => map.type === 'obf');
    if (filter === 'map') return maps.filter(map => map.type === 'mapsforge');
    if (filter === 'garminImg') return maps.filter(map => map.type === 'garmin-img');
    if (filter === 'hillshade') return [];
    if (filter === 'inUse') { const inUse = this.offlineMapStats().inUseIds; return maps.filter(map => inUse.has(map.id)); }
    if (filter === 'active') return maps.filter(map => map.enabled && map.available);
    if (filter === 'inactive') return maps.filter(map => map.available && !map.enabled);
    if (filter === 'missing') return maps.filter(map => !map.available || !map.filePath?.trim());
    if (filter === 'updates') return maps.filter(map => map.updateAvailable === true);
    if (filter === 'current') return maps.filter(map => map.updateChecked && map.updateAvailable === false);
    if (filter === 'noMatch') return maps.filter(map => map.updateChecked && map.updateMatched === false);
    if (filter === 'valhalla' || filter === 'osmandResources' || filter === 'mapsforgeTheme') return [];
    return maps;
  });
  protected readonly offlineMapSort = signal<{ column: string; direction: 'asc' | 'desc' }>({ column: 'type', direction: 'asc' });
  protected readonly sortedOffline = computed(() => {
    const sort = this.offlineMapSort();
    return this.sortRows(this.filteredOffline(), sort, map => sort.column === 'type'
      ? String(this.offlineMapSortValue(map, 'type')) + '|' + map.name
      : this.offlineMapSortValue(map, sort.column));
  });
  protected readonly offlineObfAndGarminRows = computed(() => this.sortedOffline().filter(map => map.type === 'obf' || map.type === 'garmin-img'));
  protected readonly offlineMapsforgeRows = computed(() => this.sortedOffline().filter(map => map.type === 'mapsforge'));
  protected readonly offlineStandardMapRows = computed(() => this.sortedOffline().filter(map => map.type !== 'obf' && map.type !== 'mapsforge' && map.type !== 'garmin-img'));
  protected readonly offlineOsmandResourceRows = computed(() => this.filteredResourcePackageEntries().filter(entry => entry.type === 'osmand-resources'));
  protected readonly offlinePoiSourceRows = computed(() => this.filteredResourcePackageEntries().filter(entry => entry.type === 'poi-source'));
  protected readonly offlineValhallaRows = computed(() => this.filteredResourcePackageEntries().filter(entry => entry.type === 'valhalla'));
  protected readonly offlineMapsforgeThemeRows = computed(() => this.filteredResourcePackageEntries().filter(entry => entry.type === 'mapsforge-theme'));
  protected readonly offlineMapDuplicateIds = signal<ReadonlySet<string>>(new Set());
  protected readonly offlineMapMissingCount = computed(() => this.offlineFilesChecked() ? this.offlineMapStats().missingCount : 0);
  protected readonly offlineMapDuplicateCount = computed(() => this.offlineFilesChecked() ? this.offlineMapDuplicateIds().size : 0);
  protected readonly offlineMapHasMissingFile = (map: import('internal-api').OfflineMapStatus): boolean => this.offlineFilesChecked() && (!map.filePath?.trim() || !map.available);
  protected readonly offlineMapHasDuplicateName = (map: import('internal-api').OfflineMapStatus): boolean => this.offlineMapDuplicateIds().has(map.id);
  protected readonly offlineMapUnselectedCount = computed(() => this.offlineFilesChecked() ? this.offlineMapStats().unselectedCount + this.hillshadeStats().unselectedCount : 0);
  protected readonly offlineMapSortIndicator = (column: string): string => this.offlineMapSort().column === column ? (this.offlineMapSort().direction === 'asc' ? '▲' : '▼') : '↕';
  protected readonly sortOfflineMaps = (column: string): void => this.offlineMapSort.update(current => ({ column, direction: current.column === column && current.direction === 'asc' ? 'desc' : 'asc' }));
  protected readonly hillshadeSort = signal<{ column: string; direction: 'asc' | 'desc' }>({ column: 'name', direction: 'asc' });
  protected readonly sortedHillshadeDatabases = computed(() => this.sortRows(this.filteredHillshadeDatabases(), this.offlineMapSort(), database => this.hillshadeSortValue(database, this.offlineMapSort().column)));
  protected readonly hillshadeDuplicateIds = signal<ReadonlySet<string>>(new Set());
  private readonly hillshadeStats = computed(() => {
    let activeCount = 0;
    let availableCount = 0;
    let missingCount = 0;
    let unselectedCount = 0;
    for (const database of this.hillshadeDatabases()) {
      if (!database.path.trim() || !database.available) missingCount++;
      if (database.available) availableCount++;
      if (database.enabled && database.available) activeCount++;
      if (database.available && !database.enabled) unselectedCount++;
    }
    return { activeCount, availableCount, missingCount, unselectedCount };
  });
  protected readonly hillshadeMissingCount = computed(() => this.offlineFilesChecked() ? this.hillshadeStats().missingCount : 0);
  protected readonly hillshadeDuplicateCount = computed(() => this.offlineFilesChecked() ? this.hillshadeDuplicateIds().size : 0);
  protected readonly hillshadeHasDuplicateName = (database: OsmAndHillshadeDatabase): boolean => this.hillshadeDuplicateIds().has(database.id);
  protected readonly hillshadeSortIndicator = (column: string): string => this.hillshadeSort().column === column ? (this.hillshadeSort().direction === 'asc' ? '▲' : '▼') : '↕';
  protected readonly sortHillshadeDatabases = (column: string): void => this.hillshadeSort.update(current => ({ column, direction: current.column === column && current.direction === 'asc' ? 'desc' : 'asc' }));
  protected readonly valhallaMissingCount = computed(() => this.offlineFilesChecked() ? this.valhallaConfigurations().filter(configuration => !configuration.path.trim() || !configuration.available).length : 0);
  private readonly valhallaDuplicatePaths = signal<ReadonlySet<string>>(new Set());
  protected readonly valhallaDuplicateCount = computed(() => this.offlineFilesChecked() ? this.valhallaDuplicatePaths().size : 0);
  protected readonly valhallaHasDuplicatePath = (path: string): boolean => this.offlineFilesChecked() && this.valhallaDuplicatePaths().has(path.replace(/\\/g, '/').replace(/\/+$/, '').toLocaleLowerCase());
  private refreshValhallaDuplicateIndex(configurations: Array<{ path: string }>): void {
    const counts = new Map<string, number>();
    for (const configuration of configurations) {
      const path = configuration.path.replace(/\\/g, '/').replace(/\/+$/, '').toLocaleLowerCase();
      if (path) counts.set(path, (counts.get(path) ?? 0) + 1);
    }
    this.valhallaDuplicatePaths.set(new Set([...counts].filter(([, count]) => count > 1).map(([path]) => path)));
  }
  private readonly mapsforgeThemeDuplicatePaths = signal<ReadonlySet<string>>(new Set());
  protected readonly mapsforgeThemeDuplicateCount = computed(() => this.offlineFilesChecked() ? this.mapsforgeThemeDuplicatePaths().size : 0);
  protected readonly valhallaHasSelectedConfig = computed(() => !!this.routeValhallaConfigPath() && this.valhallaConfigurations().some(configuration => configuration.available && configuration.path.toLocaleLowerCase() === this.routeValhallaConfigPath().toLocaleLowerCase()));
  protected readonly offlineMapTabErrorCount = computed(() => this.offlineMapMissingCount() + this.offlineMapDuplicateCount()
    + this.hillshadeMissingCount() + this.hillshadeDuplicateCount()
    + this.valhallaMissingCount() + this.valhallaDuplicateCount()
    + (this.offlineFilesChecked() && this.valhallaConfigurations().length === 0 ? 1 : 0)
    + this.mapsforgeThemeDuplicateCount()
    + (this.offlineFilesChecked() && (!this.osmAndResourcesPath().trim() || !!this.osmAndResourcesError()) ? 1 : 0)
    + (this.offlineFilesChecked() && (!this.mapsforgeThemeFolder().trim() || this.mapsforgeThemes().length === 0 || !!this.mapsforgeThemeError()) ? 1 : 0));
  protected readonly hillshadeTabErrorCount = computed(() => this.hillshadeMissingCount() + this.hillshadeDuplicateCount());
  protected readonly offlineMapHasUnselectedFiles = computed(() => this.offlineFilesChecked() && this.offlineMapStats().availableCount + this.hillshadeStats().availableCount > 0 && this.offlineMapStats().activeCount + this.hillshadeStats().activeCount === 0);
  protected readonly hillshadeHasUnselectedFiles = computed(() => this.hillshadeStats().availableCount > 0 && this.hillshadeStats().activeCount === 0);
  protected readonly hillshadeUnselectedCount = computed(() => this.hillshadeStats().unselectedCount);

  protected readonly fileNameFromPath = (path: string): string => path.replace(/\\/g, '/').split('/').pop()?.toLocaleLowerCase() ?? '';
  protected readonly offlineFolderFromPath = (path: string | null | undefined): string => {
    const normalized = (path ?? '').replace(/[\\/]+$/, '');
    const separator = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
    return separator >= 0 ? normalized.slice(0, separator + 1) : normalized;
  };
  protected readonly hasDuplicatePathName = (path: string, paths: string[]): boolean => {
    const name = this.fileNameFromPath(path);
    return !!name && paths.some(other => other.toLocaleLowerCase() !== path.toLocaleLowerCase() && this.fileNameFromPath(other) === name);
  };
  private readonly sortedRowOrderCache = new Map<string, string[]>();
  protected readonly sortRows = <T>(rows: T[], state: { column: string; direction: 'asc' | 'desc' }, value: (row: T) => string | number | boolean | null): T[] => {
    const ids = rows.map(row => String((row as { id?: string | number }).id ?? ''));
    const cacheKey = `${state.column}|${state.direction}|${ids.join('|')}`;
    let sortedIds = this.sortedRowOrderCache.get(cacheKey);
    if (!sortedIds) {
      const direction = state.direction === 'asc' ? 1 : -1;
      sortedIds = [...rows].sort((a, b) => {
        const left = value(a), right = value(b);
        if (left === right) return 0;
        if (left === null || left === undefined) return 1;
        if (right === null || right === undefined) return -1;
        if (typeof left === 'number' && typeof right === 'number') return (left - right) * direction;
        if (typeof left === 'boolean' && typeof right === 'boolean') return ((left ? 1 : 0) - (right ? 1 : 0)) * direction;
        return String(left).localeCompare(String(right), undefined, { numeric: true, sensitivity: 'base' }) * direction;
      }).map(row => String((row as { id?: string | number }).id ?? ''));
      this.sortedRowOrderCache.set(cacheKey, sortedIds);
      // Keep the cache bounded when lists are repeatedly added, removed or resorted.
      if (this.sortedRowOrderCache.size > 12) this.sortedRowOrderCache.delete(this.sortedRowOrderCache.keys().next().value!);
    }
    const rowsById = new Map(rows.map(row => [String((row as { id?: string | number }).id ?? ''), row]));
    return sortedIds.map(id => rowsById.get(id)).filter((row): row is T => row !== undefined);
  };
  private offlineMapSortValue(map: import('internal-api').OfflineMapStatus, column: string): string | number | boolean | null {
    switch (column) {
      case 'inUse': return this.isOfflineMapInUse(map);
      case 'enabled': return map.enabled;
      case 'type': return (map.type ?? 'mbtiles') + '|' + map.name;
      case 'name': return map.name;
      case 'path': return map.filePath;
      case 'fileSize': return map.fileSize;
      case 'lastModified': return map.lastModified;
      case 'updates': return map.updateAvailable === true ? 2 : map.updateAvailable === false ? 1 : 0;
      case 'bounds': return map.bounds;
      case 'zoom': return map.minZoom * 100 + map.maxZoom;
      default: return map.name;
    }
  }
  private hillshadeSortValue(database: OsmAndHillshadeDatabase, column: string): string | number | boolean | null {
    switch (column) {
      case 'inUse': return false;
      case 'enabled': return database.enabled;
      case 'type': return 'hillshade';
      case 'name': return this.fileNameFromPath(database.path);
      case 'path': return database.path;
      case 'fileSize':
      case 'sizeBytes': return database.sizeBytes;
      case 'lastModified': return database.lastModified;
      case 'updates':
      case 'zoom': return 0;
      case 'bounds': return '';
      case 'status': return database.available ? (database.enabled ? 'Active' : 'Inactive') : 'File not found';
      default: return this.fileNameFromPath(database.path);
    }
  }
  protected readonly mapPresetOptions = signal<MapPresetOption[]>([]);
  protected readonly offlineMapPreset = signal<string>('custom');
  protected readonly hillshadePreset = signal<string>('custom');
  protected readonly osmAndTileCache = signal({ path: '%APPDATA%\\LumaScope\\Cache\\maps\\obf', entries: 0, bytes: 0, available: false });
  protected readonly osmAndTileCacheBusy = signal(false);
  protected readonly osmAndTileCacheStatus = signal('');
  protected readonly gpxDatabaseClearBusy = signal(false);
  protected readonly gpxDatabaseClearStatus = signal('');
  protected readonly rerenderVisibleTilesBusy = signal(false);
  private readonly rerenderingOsmAndLabels = signal(false);
  protected readonly rerenderVisibleTilesStatus = signal('');
  protected readonly rerenderOsmAndLabelsStatus = signal('');
  protected readonly rerenderVisibleTilesProgress = signal({ completed: 0, total: 0 });
  protected readonly offlineMapImportErrors = signal<string[]>([]);
  protected readonly mapErrors = signal<MapErrorEntry[]>([]);
  private mapErrorSequence = 0;
  protected readonly clearMapErrors = (): void => this.mapErrors.set([]);
  protected readonly activeOfflineMapId = signal<string | null>(null);
  protected readonly downloadSources = signal<Array<{ url: string; fileType: 'obf' | 'mbtiles' | 'mapsforge' | 'android' | 'others'; useForUpdates: boolean }>>([]);
  protected readonly resourcePackageEntries = signal<import('internal-api').ResourcePackageEntry[]>([]);
  protected readonly osmAndResourcesPath = signal('');
  protected readonly osmAndResourcesError = signal('');
  protected readonly mapsforgeThemeFolder = signal('');
  protected readonly mapsforgeThemePath = signal('');
  protected readonly mapsforgeThemes = signal<import('internal-api').MapsforgeTheme[]>([]);
  protected readonly mapsforgeThemeError = signal('');
  protected readonly resourcePackageScanBusy = signal(false);
  protected readonly geoNamesImportProgress = signal<GeoNamesPoiImportProgress | null>(null);
  protected readonly pocketNavigationImportProgress = signal<import('internal-api').PocketNavigationImportProgress | null>(null);
  protected readonly offlineFilesCheckBusy = signal(false);
  protected readonly offlineFilesChecked = signal(false);
  protected readonly offlineFilesCheckStatus = signal('');
  protected readonly resourcePackageScanStatus = signal('');
  protected readonly resourcePackageScanFound = signal('');
  protected readonly resourcePackageScanChanged = signal('');
  protected readonly resourcePackageScanError = signal('');

  protected readonly hasActiveMapsforgeMaps = computed(() => this.offlineMaps().some(map => map.type === 'mapsforge' && map.enabled && map.available));
  protected readonly mapDisplayNotice = signal('');
  protected readonly openResourcesDownloadTab = (): void => { this.settingsOpen.set(true); this.selectSettingsTab('download'); };
  protected readonly offlineMapStatusText = computed(() => {
    const status = this.offlineMapStatus();
    if (!status) return 'Checking offline map…';
    if (status.error) return status.error;
    return status.available ? (status.name ?? 'Offline map ready') + ' · zoom ' + status.minZoom + '–' + status.maxZoom : 'No MBTiles selected';
  });
  protected readonly mapColor = signal<MapColor>(this.readSetting('color', 'original') as MapColor);
  protected readonly mapOpacity = signal(this.readNumber('opacity', 100, 0, 100));
  protected readonly labelOpacity = signal(this.readNumber('labelOpacity', 100, 0, 100));
  private readonly mbtilesLabelsVisibleBySource = signal<Partial<Record<MapSourceId, boolean>>>({});
  protected readonly labelsVisible = signal(this.readSetting('labelsVisible', 'true') === 'true');
  private readonly legacyDisplayDensityFactor = this.readNumber('displayDensityFactor', this.readNumber('atlasDisplayDensityFactor', window.devicePixelRatio || 1, 1, 3), 1, 3);
  private readonly displayDensityFactors = signal<Record<'osmand-atlas' | 'osmand-atlas-large' | 'mapsforge' | 'mapsforge-large' | 'garmin-img' | 'garmin-img-large', number>>({
    'osmand-atlas': this.readNumber('displayDensityFactor.osmand-atlas', this.legacyDisplayDensityFactor, 1, 3),
    'osmand-atlas-large': this.readNumber('displayDensityFactor.osmand-atlas-large', this.legacyDisplayDensityFactor, 1, 3),
    'mapsforge': this.readNumber('displayDensityFactor.mapsforge', this.legacyDisplayDensityFactor, 1, 3),
    'mapsforge-large': this.readNumber('displayDensityFactor.mapsforge-large', this.legacyDisplayDensityFactor, 1, 3),
    'garmin-img': this.readNumber('displayDensityFactor.garmin-img', this.legacyDisplayDensityFactor, 1, 3),
    'garmin-img-large': this.readNumber('displayDensityFactor.garmin-img-large', this.legacyDisplayDensityFactor, 1, 3)
  });
  protected readonly displayDensityFactor = computed(() => {
    const source = this.mapSource();
    return source === 'osmand-atlas' || source === 'osmand-atlas-large' || source === 'mapsforge' || source === 'mapsforge-large' || source === 'garmin-img' || source === 'garmin-img-large'
      ? this.displayDensityFactors()[source]
      : this.legacyDisplayDensityFactor;
  });
  private readonly atlasDetailZooms = signal<Record<'osmand-atlas' | 'osmand-atlas-large', number>>({
    'osmand-atlas': Math.round(this.readNumber('detailZoom.osmand-atlas', 0, -0.5, 1) * 2) / 2,
    'osmand-atlas-large': Math.round(this.readNumber('detailZoom.osmand-atlas-large', 0, -0.5, 1) * 2) / 2
  });
  protected readonly atlasDetailZoom = computed(() => {
    const source = this.mapSource();
    return source === 'osmand-atlas' || source === 'osmand-atlas-large'
      ? this.atlasDetailZooms()[source]
      : 0;
  });
  protected readonly atlasDetailZoomPercent = computed(() =>
    Math.round((1 + this.atlasDetailZoom()) * 100));
  protected readonly overlayOpacity = signal(this.readNumber('overlayOpacity', 100, 0, 100));
  protected readonly mapVisible = signal(this.readSetting('mapVisible', 'true') === 'true');
  protected readonly hillshadeVisible = signal(this.readSetting('hillshadeVisible', 'false') === 'true');
  private readonly osmAndLabelsVisibleBySource = signal<Partial<Record<MapSourceId, boolean>>>({});
  protected readonly osmAndLabelsVisible = signal(this.readSetting('osmAndLabelsVisible', 'false') === 'true');
  protected readonly osmAndLabelsOpacity = signal(this.readNumber('osmAndLabelsOpacity', 100, 0, 100));
  protected readonly hillshadeOpacity = signal(this.readNumber('hillshadeOpacity', 65, 0, 100));
  protected readonly hillshadeDatabases = signal<OsmAndHillshadeDatabase[]>([]);
  protected readonly filteredHillshadeDatabases = computed(() => {
    const databases = this.hillshadeDatabases();
    const filter = this.offlineMapListFilter();
    if (filter === 'hillshade' || filter === 'all') return databases;
    if (filter === 'active') return databases.filter(database => database.available && database.enabled);
    if (filter === 'inactive') return databases.filter(database => database.available && !database.enabled);
    if (filter === 'missing') return databases.filter(database => !database.available || !database.path.trim());
    return [];
  });
  protected readonly hillshadeDatabaseCount = computed(() => this.hillshadeDatabases().length);
  protected readonly activeHillshadeDatabaseCount = computed(() => this.hillshadeStats().activeCount);
  protected readonly zoomLevel = signal(this.readNumber('zoom', 13, 1, 20));
  private readonly mapZoomRestore: Promise<void> = this.desktop?.MapWindow.getZoom().then(zoom => {
    if (Number.isFinite(zoom)) this.zoomLevel.set(this.validZoom(zoom));
  }).catch(error => console.error('Could not restore map zoom:', error)) ?? Promise.resolve();
  protected readonly gpxColor = signal('#ff0000');
  protected readonly gpxOpacity = signal(100);
  protected readonly markerOpacity = signal(this.readNumber('markerOpacity', 100, 0, 100));
  protected readonly geoNamesPoiOpacity = signal(100);
  protected readonly geoNamesPoiVisible = signal(false);
  protected readonly pocketNavigationPoiOpacity = signal(100);
  protected readonly pocketNavigationPoiVisible = signal(false);
  protected readonly customPoiOpacity = signal(100);
  protected readonly customPoiVisible = signal(true);
  protected readonly markersVisible = signal(this.readSetting('markersVisible', 'true') === 'true');
  protected readonly locationOpacity = signal(this.readNumber('locationOpacity', 100, 0, 100));
  protected readonly locationVisible = signal(this.readSetting('locationVisible', 'true') === 'true');
  protected readonly markerShape = signal<MarkerShape>(this.readSetting('markerShape', 'double-circle') as MarkerShape);
  protected readonly currentMarkerShape = signal<CurrentMarkerShape>(this.readSetting('currentMarkerShape', 'pin') as CurrentMarkerShape);
  protected readonly currentMarkerColor = signal(this.readSetting('currentMarkerColor', '#ff3b30'));
  protected readonly markerColor = signal(this.readSetting('markerColor', 'dynamic'));
  protected readonly markerColorVisible = signal(this.readSetting('markerColorVisible', 'true') === 'true');
  protected readonly markerColorMenuOpen = signal(false);
  protected readonly currentMarkerColorMenuOpen = signal(false);
  protected readonly gpxTrackColorMenuOpen = signal<string | null>(null);
  protected readonly gpxTrackColorMenuPosition = signal({ top: 8, left: 8 });
  protected readonly autoFixLogMenuOpen = signal(false);
  protected readonly gpxRowActionMenuOpen = signal<string | null>(null);
  protected readonly gpxActionsColumnPosition = signal<'left' | 'right'>('left');
  protected readonly offlineActionsColumnPosition = signal<'left' | 'right'>('left');
  protected readonly gpxHeaderActionMenuOpen = signal(false);
  protected readonly gpxHeaderActionMenuPosition = signal({ top: 8, left: 8 });
  protected readonly toggleGpxHeaderActionMenu = (event: MouseEvent): void => {
    if (this.gpxHeaderActionMenuOpen()) { this.gpxHeaderActionMenuOpen.set(false); return; }
    const pointer = { x: event.clientX, y: event.clientY };
    this.gpxHeaderActionMenuPosition.set(this.getRowActionMenuPosition(event, 230, 52, true));
    this.gpxHeaderActionMenuOpen.set(true);
    this.positionFloatingMenuAtPointer(
      '.gpx-row-action-menu-floating[aria-label="Track list options"]',
      pointer,
      position => this.gpxHeaderActionMenuPosition.set(position),
      () => this.gpxHeaderActionMenuOpen()
    );
  };
  protected readonly toggleGpxActionsColumnPosition = (): void => {
    const next = this.gpxActionsColumnPosition() === 'left' ? 'right' : 'left';
    this.gpxActionsColumnPosition.set(next);
    this.configuration.updateSystemConfig({ gpxTrackActionsColumnPosition: next });
  };
  protected readonly toggleOfflineActionsColumnPosition = (): void => {
    const next = this.offlineActionsColumnPosition() === 'left' ? 'right' : 'left';
    this.offlineActionsColumnPosition.set(next);
    this.configuration.updateSystemConfig({ offlineFilesActionsColumnPosition: next });
  };
  protected readonly gpxRowActionTrack = signal<GpxTrackFile | null>(null);
  protected readonly gpxRowActionMenuPosition = signal({ top: 8, left: 8 });
  protected readonly gpxTrackSettingsTrack = signal<GpxTrackFile | null>(null);
  protected readonly gpxTrackSettingsSections = signal({ favorites: false, track: false, arrows: false });
  protected readonly gpxTrackSettingsFavorites = signal<GpxTrackSettingsFavorite[]>([]);
  protected readonly gpxTrackSettingsHoveredLineStyle = signal<NonNullable<GpxTrackFile['lineStyle']> | null>(null);
  protected readonly gpxTrackSettingsHoveredDirection = signal<'off' | NonNullable<GpxTrackFile['directionStyle']> | null>(null);
  protected readonly gpxTrackSettingsLineStyleMenuVisible = signal(false);
  protected readonly gpxTrackSettingsDirectionMenuVisible = signal(false);
  protected readonly gpxTrackLineStyleOptions = [
    { value: 'solid', label: 'Solid' }, { value: 'dashed', label: 'Dashed' }, { value: 'dotted', label: 'Dotted' },
    { value: 'long-dashed', label: 'Long dash' }, { value: 'short-dashed', label: 'Short dash' },
    { value: 'dash-dot', label: 'Dash-dot' }, { value: 'dash-dot-dot', label: 'Dash-dot-dot' }
  ] as const;
  protected readonly gpxTrackDirectionStyleOptions = [
    { value: 'off', label: 'Off' }, { value: 'classic', label: 'Classic' }, { value: 'chevron', label: 'Chevron' },
    { value: 'triangle', label: 'Triangle' }, { value: 'thin', label: 'Thin' }, { value: 'large-classic', label: 'Large classic' },
    { value: 'large-chevron', label: 'Large chevron' }, { value: 'large-triangle', label: 'Large triangle' }
  ] as const;
  protected readonly gpxLineStyleLabel = (value: string): string => this.gpxTrackLineStyleOptions.find(option => option.value === value)?.label ?? value;
  protected readonly gpxDirectionStyleLabel = (value: string): string => this.gpxTrackDirectionStyleOptions.find(option => option.value === value)?.label ?? value;

  protected readonly gpxTrackSettingsFavoriteName = signal('');
  protected readonly gpxTrackSettingsFavoriteSelection = signal('');
  protected readonly gpxTrackSettingsDraft = signal<GpxTrackSettingsDraft>({ colorMode: 'fixed', color: '#3388ff', speedPalette: 'spectrum', customColor1: '#2878ff', customColor2: '#18c99a', customColor3: '#f04444', speedMinKmh: 0, speedMaxKmh: 120, elevationMinM: 0, elevationMaxM: 3000, lineStyle: 'solid', lineWidth: 3, showDirection: false, directionIntervalPx: 120, directionArrowSizePx: 16, directionArrowOutlineWidthPx: 2, trackShadowStrength: 0, arrowShadowStrength: 0, trackOutlineStrength: 0, directionStyle: 'classic' });
  protected readonly routePointActionMenuOpen = signal<number | null>(null);
  protected readonly selectedRoutePointIndex = signal<number | null>(null);
  protected readonly selectRoutePoint = (index: number): void => {
    this.selectedRoutePointIndex.set(index);
    if (this.routePointActionMenuOpen() !== index) this.routePointActionMenuOpen.set(null);
  };
  protected readonly routePointActionMenuPosition = signal({ top: 8, left: 8 });
  protected readonly routePointActionsColumnPosition = signal<'left' | 'right'>('left');
  protected readonly routePointHeaderActionMenuOpen = signal(false);
  protected readonly routePointHeaderActionMenuPosition = signal({ top: 8, left: 8 });
  protected readonly toggleRoutePointHeaderActionMenu = (event: MouseEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    if (this.routePointHeaderActionMenuOpen()) { this.routePointHeaderActionMenuOpen.set(false); return; }
    this.routePointHeaderActionMenuPosition.set(this.getRowActionMenuPosition(event, 230, 52, true));
    this.routePointHeaderActionMenuOpen.set(true);
  };
  protected readonly toggleRoutePointActionsColumnPosition = (): void => {
    const next = this.routePointActionsColumnPosition() === 'left' ? 'right' : 'left';
    this.routePointActionsColumnPosition.set(next);
    this.configuration.updateSystemConfig({ routeWaypointActionsColumnPosition: next });
    this.routePointHeaderActionMenuOpen.set(false);
  };
  protected readonly offlineHeaderActionMenuOpen = signal(false);
  protected readonly offlineHeaderActionMenuPosition = signal({ top: 8, left: 8 });
  protected readonly downloadSourcesHeaderActionMenuOpen = signal(false);
  protected readonly downloadSourcesHeaderActionMenuPosition = signal({ top: 8, left: 8 });
  protected readonly toggleDownloadSourcesHeaderActionMenu = (event: MouseEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    if (this.downloadSourcesHeaderActionMenuOpen()) {
      this.downloadSourcesHeaderActionMenuOpen.set(false);
      return;
    }
    const pointer = { x: event.clientX, y: event.clientY };
    this.downloadSourcesHeaderActionMenuPosition.set(this.getRowActionMenuPosition(event, 220, 52, true));
    this.downloadSourcesHeaderActionMenuOpen.set(true);
    requestAnimationFrame(() => {
      if (!this.downloadSourcesHeaderActionMenuOpen()) return;
      const menu = document.querySelector<HTMLElement>('.download-sources-header-action-menu');
      if (!menu) return;
      const width = menu.getBoundingClientRect().width, height = menu.getBoundingClientRect().height;
      const viewportWidth = window.innerWidth, viewportHeight = window.innerHeight;
      let left = pointer.x + 4;
      if (left + width > viewportWidth - 8) left = pointer.x - width - 4;
      left = Math.max(8, Math.min(left, Math.max(8, viewportWidth - width - 8)));
      let top = pointer.y + 4;
      if (top + height > viewportHeight - 8) top = pointer.y - height - 4;
      top = Math.max(8, Math.min(top, Math.max(8, viewportHeight - height - 8)));
      this.downloadSourcesHeaderActionMenuPosition.set({ top, left });
    });
  };
  protected readonly toggleOfflineHeaderActionMenu = (event: MouseEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    if (this.offlineHeaderActionMenuOpen()) { this.offlineHeaderActionMenuOpen.set(false); return; }

    const pointer = { x: event.clientX, y: event.clientY };
    this.offlineHeaderActionMenuPosition.set(this.getRowActionMenuPosition(event, 270, 52, true));
    this.offlineHeaderActionMenuOpen.set(true);

    requestAnimationFrame(() => {
      if (!this.offlineHeaderActionMenuOpen()) return;
      const menu = document.querySelector<HTMLElement>('.offline-header-action-menu');
      if (!menu) return;

      const width = menu.getBoundingClientRect().width;
      const height = menu.getBoundingClientRect().height;
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      let left = pointer.x + 4;
      if (left + width > viewportWidth - 8) left = pointer.x - width - 4;
      left = Math.max(8, Math.min(left, Math.max(8, viewportWidth - width - 8)));
      let top = pointer.y + 4;
      if (top + height > viewportHeight - 8) top = pointer.y - height - 4;
      top = Math.max(8, Math.min(top, Math.max(8, viewportHeight - height - 8)));
      this.offlineHeaderActionMenuPosition.set({ top, left });
    });
  };
  protected readonly offlineRowActionMenuOpen = signal<string | null>(null);
  protected readonly selectedOfflineRowKey = signal<string | null>(null);
  protected readonly resourcePackageEntrySelectionKey = (entry: import('internal-api').ResourcePackageEntry): string =>
    'resource:' + entry.type + '|' + entry.path + '|' + entry.fileName;
  protected readonly selectOfflineRow = (key: string): void => {
    const startedAt = performance.now();
    console.info('[OfflineSelectionTrace] ' + JSON.stringify({ event: 'handler-start', key, time: startedAt }));
    this.selectedOfflineRowKey.set(key);
    if (this.offlineRowActionMenuOpen() !== key) this.offlineRowActionMenuOpen.set(null);
    console.info('[OfflineSelectionTrace] ' + JSON.stringify({ event: 'handler-end', key, durationMs: performance.now() - startedAt }));
    requestAnimationFrame(() => {
      console.info('[OfflineSelectionTrace] ' + JSON.stringify({ event: 'next-frame', key, time: performance.now() }));
      requestAnimationFrame(() => console.info('[OfflineSelectionTrace] ' + JSON.stringify({ event: 'second-frame', key, time: performance.now() })));
    });
  };
  protected readonly offlineRowActionMenuPosition = signal({ top: 8, left: 8 });
  protected readonly toggleOfflineRowActionMenu = (path: string, event: MouseEvent): void => {
    if (this.offlineRowActionMenuOpen() === path) { this.offlineRowActionMenuOpen.set(null); return; }
    const pointer = { x: event.clientX, y: event.clientY };
    this.offlineRowActionMenuOpen.set(path);
    this.offlineRowActionMenuPosition.set(this.getRowActionMenuPosition(event, 300, 270, true));
    // Reposition after Angular has rendered the menu, using its real dimensions
    // instead of a guessed height. This keeps the popup anchored to the click
    // even when menu content or font metrics change.
    requestAnimationFrame(() => {
      if (this.offlineRowActionMenuOpen() !== path) return;
      const menu = document.querySelector<HTMLElement>('.offline-row-action-menu');
      if (!menu) return;
      const width = menu.getBoundingClientRect().width;
      const height = menu.getBoundingClientRect().height;
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      let left = pointer.x + 4;
      if (left + width > viewportWidth - 8) left = pointer.x - width - 4;
      left = Math.max(8, Math.min(left, Math.max(8, viewportWidth - width - 8)));
      let top = pointer.y + 4;
      if (top + height > viewportHeight - 8) top = pointer.y - height - 4;
      top = Math.max(8, Math.min(top, Math.max(8, viewportHeight - height - 8)));
      this.offlineRowActionMenuPosition.set({ top, left });
    });
  };
  protected readonly hasVisibleOfflineFiles = (): boolean => this.filteredOffline().some(map => map.available) || this.filteredHillshadeDatabases().some(database => database.available);
  protected readonly hasAllOfflineFiles = (): boolean => this.offlineMaps().some(map => map.available) || this.hillshadeDatabases().some(database => database.available);
  protected readonly toggleGpxTrackColorMenu = (path: string, event: MouseEvent): void => {
    if (this.gpxTrackColorMenuOpen() === path) { this.gpxTrackColorMenuOpen.set(null); return; }
    this.colorMenuOpen.set(false);
    this.markerColorMenuOpen.set(false);
    this.currentMarkerColorMenuOpen.set(false);
    this.gpxTrackLineStyleMenuOpen.set(null);
    this.gpxTrackDirectionMenuOpen.set(null);
    const pointer = { x: event.clientX, y: event.clientY };
    this.gpxTrackColorMenuOpen.set(path);
    this.gpxTrackColorMenuPosition.set(this.getRowActionMenuPosition(event, 190, 300, true));
    // Render as a viewport-level overlay so the scrollable GPX list cannot clip it.
    requestAnimationFrame(() => {
      if (this.gpxTrackColorMenuOpen() !== path) return;
      const menu = document.querySelector<HTMLElement>('.gpx-track-color-menu-floating');
      if (!menu) return;
      const rect = menu.getBoundingClientRect();
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      let left = pointer.x + 4;
      if (left + rect.width > viewportWidth - 8) left = pointer.x - rect.width - 4;
      left = Math.max(8, Math.min(left, Math.max(8, viewportWidth - rect.width - 8)));
      let top = pointer.y + 4;
      if (top + rect.height > viewportHeight - 8) top = pointer.y - rect.height - 4;
      top = Math.max(8, Math.min(top, Math.max(8, viewportHeight - rect.height - 8)));
      this.gpxTrackColorMenuPosition.set({ top, left });
    });
  };
  protected readonly gpxPreviewStops = (track: GpxTrackFile): Array<{ offset: string; color: string }> => track.speedPalette === 'custom-2'
    ? [{ offset: '0%', color: track.customColor1 || '#2878ff' }, { offset: '100%', color: track.customColor3 || '#f04444' }]
    : track.speedPalette === 'custom-3'
      ? [{ offset: '0%', color: track.customColor1 || '#2878ff' }, { offset: '50%', color: track.customColor2 || '#18c99a' }, { offset: '100%', color: track.customColor3 || '#f04444' }]
      : ({
          'cool-warm': [{ offset: '0%', color: '#2573be' }, { offset: '50%', color: '#46beaa' }, { offset: '100%', color: '#dc4637' }],
          viridis: [{ offset: '0%', color: '#440154' }, { offset: '25%', color: '#3b528b' }, { offset: '50%', color: '#21918c' }, { offset: '75%', color: '#5ec962' }, { offset: '100%', color: '#fde725' }],
          plasma: [{ offset: '0%', color: '#0d0887' }, { offset: '25%', color: '#7e03a8' }, { offset: '50%', color: '#cc4778' }, { offset: '75%', color: '#f89540' }, { offset: '100%', color: '#f0f921' }],
          inferno: [{ offset: '0%', color: '#000004' }, { offset: '25%', color: '#57106e' }, { offset: '50%', color: '#bc3754' }, { offset: '75%', color: '#f98e09' }, { offset: '100%', color: '#fcffa4' }],
          terrain: [{ offset: '0%', color: '#183a8f' }, { offset: '25%', color: '#27a9c2' }, { offset: '50%', color: '#4caf50' }, { offset: '75%', color: '#d8c66a' }, { offset: '100%', color: '#8c4b2d' }],
          spectrum: [{ offset: '0%', color: '#285adc' }, { offset: '25%', color: '#00bedc' }, { offset: '50%', color: '#28be5a' }, { offset: '75%', color: '#ffd200' }, { offset: '100%', color: '#eb2d23' }]
        } as Record<string, Array<{ offset: string; color: string }>>)[track.speedPalette ?? 'spectrum'] ?? [{ offset: '0%', color: '#285adc' }, { offset: '25%', color: '#00bedc' }, { offset: '50%', color: '#28be5a' }, { offset: '75%', color: '#ffd200' }, { offset: '100%', color: '#eb2d23' }];
  protected readonly gpxSettingsPreviewTrack = (track: GpxTrackFile): GpxTrackFile => {
    const draft = this.gpxTrackSettingsDraft();
    const hoveredDirection = this.gpxTrackSettingsHoveredDirection();
    const directionStyle = hoveredDirection && hoveredDirection !== 'off' ? hoveredDirection : (draft.directionStyle ?? 'classic');
    return {
      ...track,
      ...draft,
      lineStyle: this.gpxTrackSettingsHoveredLineStyle() ?? draft.lineStyle,
      showDirection: (hoveredDirection ?? (draft.showDirection ? draft.directionStyle : 'off')) !== 'off',
      directionStyle
    };
  };
  protected readonly gpxPreviewGradient = (track: GpxTrackFile): string => 'linear-gradient(90deg, ' + this.gpxPreviewStops(track).map(stop => stop.color + ' ' + stop.offset).join(', ') + ')';
  protected readonly gpxPreviewId = (path: string): string => { let hash = 0; for (let i = 0; i < path.length; i++) hash = (hash * 31 + path.charCodeAt(i)) | 0; return Math.abs(hash).toString(36); };
  protected readonly gpxDirectionGlyph = (style?: GpxTrackFile['directionStyle']): string =>
    style === 'chevron' || style === 'large-chevron' ? '❯'
      : style === 'triangle' || style === 'large-triangle' ? '▶'
      : style === 'thin' ? '➜'
      : '➤';
  protected readonly gpxDirectionArrowSize = (size?: number, style?: GpxTrackFile['directionStyle']): number => Math.max(8, Math.min(40, size ?? (style?.startsWith('large-') ? 24 : 16)));
  protected readonly gpxPreviewArrowPositions = (intervalPx = 120): Array<{ x: number; y: number; angle: number }> => {
    const points: Array<[number, number]> = [[3, 17], [22, 6], [42, 14], [62, 5], [82, 16], [102, 7], [122, 15], [147, 5]];
    const total = points.slice(1).reduce((sum, point, index) => sum + Math.hypot(point[0] - points[index][0], point[1] - points[index][1]), 0);
    const spacing = Math.max(20, Math.min(200, intervalPx));
    const result: Array<{ x: number; y: number; angle: number }> = [];
    for (let distance = spacing; distance < total - 2; distance += spacing) {
      let remaining = distance;
      for (let i = 1; i < points.length; i++) {
        const start = points[i - 1], end = points[i];
        const length = Math.hypot(end[0] - start[0], end[1] - start[1]);
        if (remaining <= length) {
          const fraction = remaining / length;
          result.push({ x: start[0] + (end[0] - start[0]) * fraction, y: start[1] + (end[1] - start[1]) * fraction, angle: Math.atan2(end[1] - start[1], end[0] - start[0]) * 180 / Math.PI });
          break;
        }
        remaining -= length;
      }
    }
    return result;
  };
  protected readonly gpxPreviewDash = (style?: GpxTrackFile['lineStyle']): string => style === 'dashed' ? '10 7' : style === 'dotted' ? '2 7' : style === 'long-dashed' ? '18 7' : style === 'short-dashed' ? '5 5' : style === 'dash-dot' ? '12 5 2 5' : style === 'dash-dot-dot' ? '12 4 2 4 2 4' : '';
  protected readonly openGpxTrackSettings = async (track: GpxTrackFile): Promise<void> => {
    await this.mapWindowConfigRestore;
    await this.ensureGpxDatabaseTrackSettingsLoaded();
    this.configuration.config().pipe(take(1)).subscribe(config => this.gpxTrackSettingsFavorites.set((config.system.gpxTrackSettingsFavorites ?? []) as unknown as GpxTrackSettingsFavorite[]));
    this.gpxTrackSettingsFavoriteName.set('');
    this.gpxTrackSettingsFavoriteSelection.set('');
    this.gpxTrackSettingsHoveredLineStyle.set(null);
    this.gpxTrackSettingsHoveredDirection.set(null);
    this.gpxTrackSettingsTrack.set(track);
    const settingsKey = track.databasePath || track.path;
    const latestTrackSettings = this.gpxDatabaseTrackSettings.get(settingsKey) ?? {};
    // The track row is the live source of truth; persisted settings are fallback
    // values only, so an older cached value cannot override the current row.
    const rawColor = String(track.color ?? latestTrackSettings.color ?? this.gpxColor()).trim().toLowerCase();
    const selectedColor = this.gpxColors.find(color =>
      color.value.toLowerCase() === rawColor || color.name.toLowerCase() === rawColor
    )?.value.toLowerCase() ?? rawColor;
    this.gpxTrackSettingsDraft.set({
      colorMode: track.colorMode ?? latestTrackSettings.colorMode ?? 'fixed',
      color: selectedColor,
      speedPalette: track.speedPalette ?? latestTrackSettings.speedPalette ?? 'spectrum',
      customColor1: track.customColor1 ?? latestTrackSettings.customColor1 ?? '#2878ff',
      customColor2: track.customColor2 ?? latestTrackSettings.customColor2 ?? '#18c99a',
      customColor3: track.customColor3 ?? latestTrackSettings.customColor3 ?? '#f04444',
      speedMinKmh: track.speedMinKmh ?? latestTrackSettings.speedMinKmh ?? 0,
      speedMaxKmh: track.speedMaxKmh ?? latestTrackSettings.speedMaxKmh ?? 120,
      elevationMinM: track.elevationMinM ?? latestTrackSettings.elevationMinM ?? 0,
      elevationMaxM: track.elevationMaxM ?? latestTrackSettings.elevationMaxM ?? 3000,
      lineStyle: track.lineStyle ?? latestTrackSettings.lineStyle ?? 'solid',
      lineWidth: track.lineWidth ?? latestTrackSettings.lineWidth ?? 4,
      showDirection: track.showDirection ?? latestTrackSettings.showDirection ?? false,
      directionIntervalPx: track.directionIntervalPx ?? latestTrackSettings.directionIntervalPx ?? 120,
      directionArrowSizePx: track.directionArrowSizePx ?? latestTrackSettings.directionArrowSizePx ?? ((track.directionStyle || 'classic').startsWith('large-') ? 24 : 16),
      directionArrowOutlineWidthPx: track.directionArrowOutlineWidthPx ?? latestTrackSettings.directionArrowOutlineWidthPx ?? 2,
      trackShadowStrength: track.trackShadowStrength ?? latestTrackSettings.trackShadowStrength ?? 0,
      arrowShadowStrength: track.arrowShadowStrength ?? latestTrackSettings.arrowShadowStrength ?? 0,
      trackOutlineStrength: track.trackOutlineStrength ?? latestTrackSettings.trackOutlineStrength ?? 0,
      directionStyle: track.directionStyle ?? latestTrackSettings.directionStyle ?? 'classic'
    });
    requestAnimationFrame(() => {
      const dialog = document.querySelector<HTMLElement>('.gpx-track-settings-dialog');
      const okButton = dialog?.querySelector<HTMLButtonElement>('.gpx-track-settings-ok');
      okButton?.focus();
    });
  };
  protected readonly onGpxTrackSettingsSectionToggle = (section: 'favorites' | 'track' | 'arrows', event: Event): void => {
    const details = event.target;
    if (!(details instanceof HTMLDetailsElement)) return;
    const next = { ...this.gpxTrackSettingsSections(), [section]: details.open };
    this.gpxTrackSettingsSections.set(next);
    this.persistLocationUiState({ gpxTrackSettingsSections: next });
  };
  protected readonly onGpxTrackSettingsDialogClick = (event: MouseEvent): void => {
    const clickedField = (event.target as HTMLElement | null)?.closest('.gpx-style-select-field') ?? null;
    const fieldLabel = clickedField?.querySelector('.gpx-style-select-heading span')?.textContent?.trim();
    if (fieldLabel !== 'Line style') this.gpxTrackSettingsLineStyleMenuVisible.set(false);
    if (fieldLabel !== 'Direction arrow') this.gpxTrackSettingsDirectionMenuVisible.set(false);
    if (!clickedField) {
      this.gpxTrackSettingsHoveredLineStyle.set(null);
      this.gpxTrackSettingsHoveredDirection.set(null);
    }
  };
  protected readonly onGpxTrackSettingsFooterKeydown = (event: KeyboardEvent): void => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const current = event.currentTarget as HTMLButtonElement;
    const buttons = Array.from(current.closest('footer')?.querySelectorAll<HTMLButtonElement>('button:not([disabled])') ?? []);
    const index = buttons.indexOf(current);
    if (index < 0) return;
    event.preventDefault();
    event.stopPropagation();
    buttons[event.key === 'ArrowRight' ? Math.min(buttons.length - 1, index + 1) : Math.max(0, index - 1)].focus();
  };
  protected readonly clearGpxTrackSettingsHover = (): void => { this.gpxTrackSettingsHoveredLineStyle.set(null); this.gpxTrackSettingsHoveredDirection.set(null); this.gpxTrackSettingsLineStyleMenuVisible.set(false); this.gpxTrackSettingsDirectionMenuVisible.set(false); };
  protected readonly previewGpxTrackLineStyle = (style: NonNullable<GpxTrackFile['lineStyle']>): void => this.gpxTrackSettingsHoveredLineStyle.set(style);
  protected readonly previewGpxTrackDirection = (style: 'off' | NonNullable<GpxTrackFile['directionStyle']>): void => this.gpxTrackSettingsHoveredDirection.set(style);
  protected readonly selectGpxTrackLineStyle = (style: NonNullable<GpxTrackFile['lineStyle']>): void => {
    this.updateGpxTrackSettingsDraft({ lineStyle: style });
    this.gpxTrackSettingsHoveredLineStyle.set(null);
    this.gpxTrackSettingsLineStyleMenuVisible.set(false);
  };
  protected readonly selectGpxTrackDirection = (style: 'off' | NonNullable<GpxTrackFile['directionStyle']>): void => {
    this.updateGpxTrackSettingsDraft({ showDirection: style !== 'off', ...(style === 'off' ? {} : { directionStyle: style }) });
    this.gpxTrackSettingsHoveredDirection.set(null);
    this.gpxTrackSettingsDirectionMenuVisible.set(false);
  };
  protected readonly updateGpxTrackSettingsDraft = (patch: Partial<{ colorMode: 'fixed' | 'track-based' | 'speed' | 'elevation'; color: string; speedPalette: 'spectrum' | 'cool-warm' | 'viridis' | 'plasma' | 'inferno' | 'terrain' | 'custom-2' | 'custom-3'; customColor1: string; customColor2: string; customColor3: string; speedMinKmh: number; speedMaxKmh: number; elevationMinM: number; elevationMaxM: number; lineStyle: NonNullable<GpxTrackFile['lineStyle']>; lineWidth: number; showDirection: boolean; directionIntervalPx: number; directionArrowSizePx: number; directionArrowOutlineWidthPx: number; trackShadowStrength: number; arrowShadowStrength: number; trackOutlineStrength: number; directionStyle: NonNullable<GpxTrackFile['directionStyle']> }>): void => this.gpxTrackSettingsDraft.update(current => ({ ...current, ...patch }));
  protected readonly cancelGpxTrackSettings = (): void => { this.gpxTrackSettingsHoveredLineStyle.set(null); this.gpxTrackSettingsHoveredDirection.set(null); this.gpxTrackSettingsLineStyleMenuVisible.set(false); this.gpxTrackSettingsDirectionMenuVisible.set(false); this.gpxTrackSettingsTrack.set(null); };
  protected readonly applyGpxTrackSettingsFavorite = (name: string): void => {
    this.gpxTrackSettingsFavoriteSelection.set(name);
    const favorite = this.gpxTrackSettingsFavorites().find(item => item.name === name);
    if (favorite) this.gpxTrackSettingsDraft.set({ ...favorite.settings });
  };
  protected readonly addGpxTrackSettingsFavorite = (): void => {
    const name = this.gpxTrackSettingsFavoriteName().trim();
    if (!name) return;
    const favorite: GpxTrackSettingsFavorite = { name, settings: { ...this.gpxTrackSettingsDraft() } };
    const favorites = [...this.gpxTrackSettingsFavorites()];
    const existingIndex = favorites.findIndex(item => item.name.toLocaleLowerCase() === name.toLocaleLowerCase());
    if (existingIndex >= 0) favorites[existingIndex] = favorite; else favorites.push(favorite);
    this.gpxTrackSettingsFavorites.set(favorites);
    this.gpxTrackSettingsFavoriteSelection.set(name);
    this.configuration.updateSystemConfig({ gpxTrackSettingsFavorites: favorites as unknown as Array<{ name: string; settings: Record<string, unknown> }> });
  };
  protected readonly removeGpxTrackSettingsFavorite = (): void => {
    const selectedName = this.gpxTrackSettingsFavoriteSelection();
    if (!selectedName) return;
    const favorites = this.gpxTrackSettingsFavorites().filter(item => item.name !== selectedName);
    this.gpxTrackSettingsFavorites.set(favorites);
    this.gpxTrackSettingsFavoriteSelection.set('');
    this.configuration.updateSystemConfig({ gpxTrackSettingsFavorites: favorites as unknown as Array<{ name: string; settings: Record<string, unknown> }> });
  };
  protected readonly saveGpxTrackSettings = (): void => {
    this.gpxTrackSettingsHoveredLineStyle.set(null);
    this.gpxTrackSettingsHoveredDirection.set(null);
    const track = this.gpxTrackSettingsTrack(); if (!track) return;
    const draft = this.gpxTrackSettingsDraft();
    const min = Math.max(0, Math.min(299, Math.round(Number(draft.speedMinKmh) || 0)));
    const max = Math.max(min + 1, Math.min(300, Math.round(Number(draft.speedMaxKmh) || 120)));
    const elevationMinM = Math.max(-12000, Math.min(100000, Math.round(Number(draft.elevationMinM) || 0)));
    const elevationMaxM = Math.max(elevationMinM + 1, Math.min(100001, Math.round(Number(draft.elevationMaxM) || 3000)));
    const savedSettings = { ...draft, directionIntervalPx: Math.max(20, Math.min(200, Math.round(Number(draft.directionIntervalPx) / 10) * 10)), directionArrowSizePx: Math.max(8, Math.min(40, Math.round(Number(draft.directionArrowSizePx) || 16))), directionArrowOutlineWidthPx: Math.max(0, Math.min(6, Number(draft.directionArrowOutlineWidthPx) || 0)), trackShadowStrength: Math.max(0, Math.min(100, Number(draft.trackShadowStrength) || 0)), arrowShadowStrength: Math.max(0, Math.min(100, Number(draft.arrowShadowStrength) || 0)), trackOutlineStrength: Math.max(0, Math.min(100, Number(draft.trackOutlineStrength) || 0)), speedMinKmh: min, speedMaxKmh: max, elevationMinM, elevationMaxM, lineWidth: Math.max(1, Math.min(10, Math.round(Number(draft.lineWidth) || 3))) };
    if (track.path === this.lastSavedRouteGpxPath()) {
      // A newly calculated route is a regular GPX track, even when the Track tab
      // currently displays database-backed tracks. Persist its appearance with
      // the recent GPX list so the routing preview and Track list stay in sync.
      this.gpxTracks.update(tracks => tracks.map(item => item.path === track.path ? { ...item, ...savedSettings } : item));
      void this.persistGpxTracks(this.gpxTracks().filter(item => !item.path.startsWith('memory:')));
    } else {
      this.changeGpxListTrack(track.path, savedSettings);
      // Keep both list data sources synchronized so the GPX row preview refreshes
      // immediately regardless of whether the list is showing recent or database tracks.
      this.gpxTracks.update(tracks => tracks.map(item => item.path === track.path ? { ...item, ...savedSettings } : item));
      this.gpxDatabaseTracks.update(tracks => tracks.map(item => item.path === track.path ? { ...item, ...savedSettings } : item));
    }
    this.gpxTrackSettingsTrack.set(null);
  };
  private async readGpxTrackSaveAsPath(slot: 1 | 2): Promise<string> {
    if (!this.desktop) return '';
    const settings = await this.desktop.ProcessManager.getAppSettings();
    const gpx = settings['gpx'] && typeof settings['gpx'] === 'object'
      ? settings['gpx'] as Record<string, unknown> : {};
    const value = gpx[slot === 1 ? 'trackListSaveAsPath' : 'trackListSaveAsPath2'];
    return typeof value === 'string' ? value : '';
  }

  private async persistGpxTrackSaveAsPath(slot: 1 | 2, path: string): Promise<void> {
    if (!this.desktop || !path) return;
    await this.desktop.ProcessManager.setAppSettingsSection('gpx', {
      [slot === 1 ? 'trackListSaveAsPath' : 'trackListSaveAsPath2']: path
    });
  }

  protected readonly saveGpxTrackAs = async (track: GpxTrackFile): Promise<void> =>
    this.saveGpxTrackAsSlot(track, 1);

  protected readonly saveGpxTrackAs2 = async (track: GpxTrackFile): Promise<void> =>
    this.saveGpxTrackAsSlot(track, 2);

  private async saveGpxTrackAsSlot(track: GpxTrackFile, slot: 1 | 2): Promise<void> {
    if (!this.desktop) return;
    try {
      const previousPath = await this.readGpxTrackSaveAsPath(slot);
      // In-memory and database-backed tracks must be exported from their current source.
      if (track.path.startsWith('memory:')) {
        const exportedPath = await this.exportGpxFromMemory(track);
        if (exportedPath) await this.persistGpxTrackSaveAsPath(slot, exportedPath);
        return;
      }
      if (this.gpxListMode() === 'database') {
        const exportedPath = await this.exportGpxFromDatabase(track);
        if (exportedPath) await this.persistGpxTrackSaveAsPath(slot, exportedPath);
        return;
      }
      const suggestedName = track.name.toLowerCase().endsWith('.gpx') ? track.name : track.name + '.gpx';
      const destination = await this.desktop.Dialogs.saveFile(previousPath || suggestedName);
      if (!destination.success || !destination.data) return;
      const source = await this.desktop.FileSystem.readText(track.path);
      if (!source.success) throw new Error(source.errorMessage || 'Could not read the GPX file.');
      const saved = await this.desktop.FileSystem.writeText(destination.data, source.data);
      if (!saved.success) throw new Error(saved.errorMessage || 'Could not save the GPX file.');
      await this.persistGpxTrackSaveAsPath(slot, destination.data);
      this.gpxDatabaseQueryStatus.set('Saved GPX as ' + destination.data);
    } catch (error) {
      this.gpxError.set(error instanceof Error ? error.message : String(error));
    }
  };

  protected readonly exportGpxFromMemory = async (track: GpxTrackFile): Promise<string | null> => {
    if (!this.desktop) return null;
    const segments = this.gpxPointDataByTrack.get(track.path) ?? [];
    if (!segments.some(segment => segment.length > 0)) {
      this.gpxError.set('No GPX points are available in the in-memory buffer for this track.');
      return null;
    }
    try {
      const result = await this.desktop.CacheManager.exportGpxTrackFromMemory(track.name, segments.map(segment => segment.map(point => ({ latitude: point.latitude, longitude: point.longitude, elevation: point.elevation, timestamp: point.timestamp }))));
      if (!result.cancelled && result.path) this.gpxDatabaseQueryStatus.set('Exported ' + formatNumber(result.points) + ' points (' + formatNumber(result.elevationPoints) + ' elevation values) to ' + result.path);
      return result.cancelled ? null : result.path;
    } catch (error) { this.gpxError.set(error instanceof Error ? error.message : String(error)); return null; }
  };
  protected readonly openGpxTrackPath = async (track: GpxTrackFile): Promise<void> => {
    if (!this.desktop || track.path.startsWith('memory:')) return;
    try {
      const filePath = track.databasePath || track.path;
      const folderPath = await this.desktop.FileSystem.dirname(filePath);
      const error = await this.desktop.ProcessManager.openPath(folderPath);
      if (error) this.gpxError.set(error);
    } catch (error) {
      this.gpxError.set(error instanceof Error ? error.message : String(error));
    }
  };
  protected readonly toggleGpxRowActionMenu = (track: GpxTrackFile, event: MouseEvent): void => {
    this.selectedGpxTrackPath.set(track.path);
    if (this.gpxRowActionMenuOpen() === track.path) { this.gpxRowActionMenuOpen.set(null); this.gpxRowActionTrack.set(null); return; }
    const pointer = { x: event.clientX, y: event.clientY };
    this.gpxRowActionMenuOpen.set(track.path);
    this.gpxRowActionTrack.set(track);
    this.gpxRowActionMenuPosition.set(this.getRowActionMenuPosition(event, 230, this.gpxListMode() === 'recent' ? 395 : 255, true));
    this.positionFloatingMenuAtPointer(
      '.gpx-row-action-menu-floating[aria-label^="Actions for "]',
      pointer,
      position => this.gpxRowActionMenuPosition.set(position),
      () => this.gpxRowActionMenuOpen() === track.path
    );
  };
  protected readonly deleteGpxDatabaseRecordsForFile = async (track: GpxTrackFile): Promise<void> => {
    if (!this.desktop || track.path.startsWith('memory:')) return;
    const sourcePath = track.databasePath || track.path;
    const databaseKey = /^[a-z]:[\\/]/i.test(sourcePath) ? sourcePath.slice(0, 2).toUpperCase()
      : this.trackGpxDatabaseKey() ?? this.gpxTracks().find(item => /^[a-z]:[\\/]/i.test(item.path))?.path.slice(0, 2).toUpperCase();
    if (!window.confirm(`Delete all database records for "${track.name}"?\\n\\nOnly this GPX file's database entry, segments and points will be deleted. The original GPX file and its favorite entry will remain unchanged.`)) return;
    try {
      const result = await this.desktop.CacheManager.deleteGpxDatabaseEntriesForFile(sourcePath, databaseKey);
      this.gpxDatabaseQueryStatus.set(result.deleted
        ? `Deleted records for ${track.name}: ${formatNumber(result.files)} file, ${formatNumber(result.segments)} segments and ${formatNumber(result.points)} points.`
        : `No database records were found for ${track.name}.`);
      if (result.deleted && this.gpxTracks().at(-1)?.path === track.path) await this.refreshLatestGpxElevationProfile();
    } catch (error) {
      this.gpxError.set(error instanceof Error ? error.message : String(error));
    }
  };

  protected readonly exportGpxFromDatabase = async (track: GpxTrackFile): Promise<string | null> => {
    if (!this.desktop || track.path.startsWith('memory:')) return null;
    const sourcePath = track.databasePath || track.path;
    const absolutePath = /^[a-z]:[\\/]/i.test(sourcePath);
    const databaseKey = absolutePath
      ? sourcePath.slice(0, 2).toUpperCase()
      : this.trackGpxDatabaseKey()
        ?? this.gpxTracks().find(item => /^[a-z]:[\\/]/i.test(item.path))?.path.slice(0, 2).toUpperCase();
    try {
      const result = await this.desktop.CacheManager.exportGpxFileFromDatabase(sourcePath, databaseKey);
      if (!result.cancelled && result.path) {
        this.gpxDatabaseQueryStatus.set(`Exported ${formatNumber(result.points)} points (${formatNumber(result.elevationPoints)} elevation values) to ${result.path}`);
        return result.path;
      }
      return null;
    } catch (error) {
      this.gpxError.set(error instanceof Error ? error.message : String(error));
      return null;
    }
  };
  protected readonly toggleRoutePointActionMenu = (index: number, event: MouseEvent): void => {
    this.selectedRoutePointIndex.set(index);
    if (this.routePointActionMenuOpen() === index) { this.routePointActionMenuOpen.set(null); return; }
    this.routePointActionMenuOpen.set(index);
    this.routePointActionMenuPosition.set(this.getRowActionMenuPosition(event, 190, 112));
  };
  protected readonly runRoutePointAction = (index: number, action: 'remove' | 'up' | 'down' | 'resolve-name'): void => {
    this.routePointActionMenuOpen.set(null);
    this.autoFixLogMenuOpen.set(false);
    if (action === 'remove') this.removeRouteWaypoint(index);
    else if (action === 'resolve-name') {
      const waypoint = this.routeWaypoints()[index];
      if (waypoint) void this.resolveRouteWaypointName(waypoint);
    } else this.moveRouteWaypoint(index, action === 'up' ? -1 : 1);
  };
  private positionFloatingMenuAtPointer(
    selector: string,
    pointer: { x: number; y: number },
    update: (position: { top: number; left: number }) => void,
    isOpen: () => boolean
  ): void {
    requestAnimationFrame(() => {
      if (!isOpen()) return;
      const menu = document.querySelector<HTMLElement>(selector);
      if (!menu) return;
      const rect = menu.getBoundingClientRect();
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      let left = pointer.x + 4;
      if (left + rect.width > viewportWidth - 8) left = pointer.x - rect.width - 4;
      left = Math.max(8, Math.min(left, Math.max(8, viewportWidth - rect.width - 8)));
      let top = pointer.y + 4;
      if (top + rect.height > viewportHeight - 8) top = pointer.y - rect.height - 4;
      top = Math.max(8, Math.min(top, Math.max(8, viewportHeight - rect.height - 8)));
      update({ top, left });
    });
  }

  private getRowActionMenuPosition(event: MouseEvent, width: number, estimatedHeight: number, anchorAtPointer = false): { top: number; left: number } {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const viewportHeight = window.innerHeight;
    const viewportWidth = window.innerWidth;
    const menuWidth = Math.min(width, Math.max(0, viewportWidth - 16));
    if (anchorAtPointer && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
      let top = event.clientY + 4;
      if (top + estimatedHeight > viewportHeight - 8) top = event.clientY - estimatedHeight - 4;
      top = Math.max(8, Math.min(top, Math.max(8, viewportHeight - Math.min(estimatedHeight, viewportHeight - 16) - 8)));
      let left = event.clientX + 4;
      if (left + menuWidth > viewportWidth - 8) left = event.clientX - menuWidth - 4;
      left = Math.max(8, Math.min(left, viewportWidth - menuWidth - 8));
      return { top, left };
    }
    let top = rect.bottom + 3;
    if (top + estimatedHeight > viewportHeight - 8) top = rect.top - estimatedHeight - 3;
    top = Math.max(8, Math.min(top, Math.max(8, viewportHeight - Math.min(estimatedHeight, viewportHeight - 16) - 8)));
    const anchorX = Number.isFinite(event.clientX) && event.clientX > 0 ? event.clientX : rect.right;
    const left = Math.max(8, Math.min(anchorX - menuWidth, viewportWidth - menuWidth - 8));
    return { top, left };
  }
  protected readonly gpxTrackLineStyleMenuOpen = signal<string | null>(null);
  protected readonly gpxTrackDirectionMenuOpen = signal<string | null>(null);
  protected readonly gpxVisible = signal(true);
  protected readonly gpxImportStatus = signal('');
  protected readonly gpxTracks = signal<GpxTrackFile[]>([]);
  protected readonly gpxDatabaseTracks = signal<GpxTrackFile[]>([]);
  private readonly gpxDatabaseTrackSettings = new Map<string, Partial<Pick<GpxTrackFile, 'active' | 'color' | 'colorMode' | 'speedPalette' | 'customColor1' | 'customColor2' | 'customColor3' | 'speedMinKmh' | 'speedMaxKmh' | 'elevationMinM' | 'elevationMaxM' | 'lineStyle' | 'lineWidth' | 'showDirection' | 'directionIntervalPx' | 'directionArrowSizePx' | 'directionArrowOutlineWidthPx' | 'trackShadowStrength' | 'arrowShadowStrength' | 'trackOutlineStrength' | 'directionStyle'>>>();
  private gpxDatabaseTrackSettingsLoaded = false;
  private gpxDatabaseSettingsWriteQueue: Promise<void> = Promise.resolve();
  protected readonly gpxSpeedLegendTracks = computed(() => (this.gpxListMode() === 'database' ? this.gpxDatabaseTracks() : this.gpxTracks()).filter(track => track.active !== false && (track.colorMode === 'speed' || track.colorMode === 'elevation')));
  private readonly gpxTrackBasedColors = ['#e53935', '#1e88e5', '#43a047', '#8e24aa', '#fb8c00', '#00897b', '#6d4c41', '#3949ab', '#c0a000', '#d81b60'];
  private gpxTrackBasedColor(index: number): string { return this.gpxTrackBasedColors[index % this.gpxTrackBasedColors.length]; }
  private gpxTrackSegmentColor(path: string, segmentIndex: number): string {
    const names = this.gpxSegmentNamesByTrack.get(path) ?? [];
    const trackName = names[segmentIndex] || `Track ${segmentIndex + 1}`;
    const trackIndex = [...new Set(names)].indexOf(trackName);
    return this.gpxTrackBasedColor(Math.max(0, trackIndex));
  }
  protected readonly gpxElevationProfiles = signal<Array<{ track: GpxTrackFile; profile: GpxElevationProfile }>>([]);
  protected readonly latestGpxElevationProfileBusy = signal(false);
  protected readonly latestGpxElevationProfileError = signal('');
  private gpxElevationProfileRequestId = 0;
  protected readonly gpxElevationChart = computed(() => {
    const entries = this.gpxElevationProfiles().filter(entry => entry.profile.points.length >= 2);
    if (!entries.length) return null;
    const width = 900, left = 70, right = 20, top = 18, plotHeight = 200;
    const allPoints = entries.flatMap(entry => entry.profile.points);
    const minTime = allPoints.reduce((value, point) => Math.min(value, point.timestampMs), Number.POSITIVE_INFINITY);
    const maxTime = allPoints.reduce((value, point) => Math.max(value, point.timestampMs), Number.NEGATIVE_INFINITY);
    const minElevation = allPoints.reduce((value, point) => Math.min(value, point.elevationM), Number.POSITIVE_INFINITY);
    const maxElevation = allPoints.reduce((value, point) => Math.max(value, point.elevationM), Number.NEGATIVE_INFINITY);
    const elevationRange = maxElevation - minElevation || 1;
    const timeRange = maxTime - minTime || 1;
    const formatTime = (timestamp: number): string => new Date(timestamp).toLocaleString(undefined, {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
    });
    const series = entries.map(({ track, profile }) => {
      const renderStyle = createGpxTrackRenderStyle(track);
      const points = profile.points.map(point => ({
        x: left + (point.timestampMs - minTime) / timeRange * (width - left - right),
        y: top + (maxElevation - point.elevationM) / elevationRange * plotHeight
      }));
      const polyline = points.map(point => point.x.toFixed(1) + ',' + point.y.toFixed(1)).join(' ');
      const arrows: Array<{ x: number; y: number; angle: number }> = [];
      if (track.showDirection && points.length > 1) {
        const interval = Math.max(20, Math.min(200, track.directionIntervalPx ?? 120));
        let nextArrowAt = interval, travelled = 0;
        for (let index = 1; index < points.length; index++) {
          const a = points[index - 1], b = points[index];
          const dx = b.x - a.x, dy = b.y - a.y, length = Math.hypot(dx, dy);
          if (!length) continue;
          while (travelled + length >= nextArrowAt) {
            const fraction = (nextArrowAt - travelled) / length;
            arrows.push({ x: a.x + dx * fraction, y: a.y + dy * fraction, angle: Math.atan2(dy, dx) * 180 / Math.PI });
            nextArrowAt += interval;
          }
          travelled += length;
        }
      }
      return {
        key: track.path, name: track.name, color: track.color || this.gpxColor(),
        lineWidth: track.lineWidth ?? 3, dash: this.gpxPreviewDash(track.lineStyle),
        polyline, arrows,
        arrowGlyph: renderStyle.arrowGlyph,
        arrowSize: this.gpxDirectionArrowSize(track.directionArrowSizePx, track.directionStyle),
        lineStyle: this.gpxLineStyleName(track.lineStyle ?? 'solid'),
        colorMode: track.colorMode === 'speed' ? 'Speed-based' : track.colorMode === 'elevation' ? 'Elevation-based' : track.colorMode === 'track-based' ? 'Track based' : 'Fixed color',
        palette: track.speedPalette ?? 'spectrum',
        modeDetails: track.colorMode === 'speed'
          ? `Speed ${track.speedMinKmh ?? 0}–${track.speedMaxKmh ?? 30} km/h · ${track.speedPalette ?? 'spectrum'} palette`
          : track.colorMode === 'elevation'
            ? `Elevation ${track.elevationMinM ?? 0}–${track.elevationMaxM ?? 3000} m · ${track.speedPalette ?? 'spectrum'} palette`
            : track.colorMode === 'track-based' ? 'A different palette color for each track' : `Fixed color ${track.color || this.gpxColor()}`,
        customColors: [track.customColor1, track.customColor2, track.customColor3].filter((value): value is string => !!value).join(' / '),
        directionLabel: track.showDirection ? `${this.gpxDirectionName(track.directionStyle ?? 'classic')} · every ${track.directionIntervalPx ?? 120} px · ${track.directionArrowSizePx ?? 16} px` : 'Direction arrows off'
      };
    });
    return {
      series, minLabel: minElevation.toFixed(0),
      midLabel: ((minElevation + maxElevation) / 2).toFixed(0),
      maxLabel: maxElevation.toFixed(0), startLabel: formatTime(minTime), endLabel: formatTime(maxTime)
    };
  });
  protected readonly gpxListMode = signal<'recent' | 'database'>('recent');
  protected readonly gpxDatabaseSort = signal<{ key: 'active' | 'name' | 'points' | 'rendered' | 'time' | 'size' | 'modified' | 'path' | 'color' | 'line' | 'width' | 'arrows'; direction: 'asc' | 'desc' }>({ key: 'time', direction: 'asc' });
  readonly persistedTableColumnOrders = signal<Record<string, string[]>>({});
  private readonly tableColumnOrderCache = new Map<string, { saved: string[]; keySignature: string; order: string[] }>();
  protected tableColumnOrder(tableId: string, keys: string[]): string[] {
    const saved = this.persistedTableColumnOrders()[tableId] ?? [];
    const keySignature = keys.join('|');
    const cached = this.tableColumnOrderCache.get(tableId);
    if (cached?.saved === saved && cached.keySignature === keySignature) return cached.order;
    const valid = saved.filter(key => keys.includes(key));
    const order = [...(keys.includes('number') && !valid.includes('number') ? ['number'] : []), ...valid, ...keys.filter(key => !valid.includes(key))];
    this.tableColumnOrderCache.set(tableId, { saved, keySignature, order });
    return order;
  }
  protected saveTableColumnOrder(tableId: string, order: string[]): void {
    this.persistedTableColumnOrders.update(current => ({ ...current, [tableId]: order }));
    this.configuration.config().pipe(take(1)).subscribe(config => {
      this.configuration.updateSystemConfig({
        tableColumnOrders: { ...(config.system.tableColumnOrders ?? {}), [tableId]: order }
      });
    });
  }
  readonly gpxTrackColumnKeys = ['number', 'actions-left', 'active', 'name', 'points', 'rendered', 'modified', 'time', 'size', 'path', 'preview', 'actions-right'];
  readonly gpxTrackColumnTracks = ['34px', '46px', 'auto', 'auto', 'auto', 'auto', 'auto', 'auto', 'auto', 'auto', 'auto', '46px'];
  readonly gpxTrackColumnOrder = signal<string[]>(this.gpxTrackColumnKeys);
  protected saveGpxTrackColumnOrder(order: string[]): void {
    this.gpxTrackColumnOrder.set(order);
    this.configuration.config().pipe(take(1)).subscribe(config => {
      const tableColumnOrders = {
        ...(config.system.tableColumnOrders ?? {}),
        'gpx-tracks': order
      };
      this.configuration.updateSystemConfig({ tableColumnOrders });
    });
  }
  protected readonly gpxDatabaseColumnWidths = signal<Record<string, number>>({});
  protected readonly gpxDatabaseQueryBusy = signal(false);
  protected readonly gpxDatabaseQueryStatus = signal('');
  private gpxDatabaseQueryGeneration = 0;
  private gpxDatabaseViewportRefreshTimer: number | null = null;
  protected readonly customMapPois = signal<CustomMapPoi[]>([]);
  protected readonly customPoiSort = signal<{ key: 'name' | 'feature' | 'coordinates'; direction: 'asc' | 'desc' }>({ key: 'name', direction: 'asc' });
  protected readonly customMapPoisSorted = computed(() => {
    const sort = this.customPoiSort();
    return [...this.customMapPois()].sort((a, b) => {
      let result = 0;
      if (sort.key === 'name') result = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      else if (sort.key === 'feature') result = String(a.categoryName || a.featureName || '').localeCompare(String(b.categoryName || b.featureName || ''), undefined, { sensitivity: 'base' });
      else result = a.latitude - b.latitude || a.longitude - b.longitude;
      return sort.direction === 'asc' ? result : -result;
    });
  });
  protected readonly sortCustomPois = (key: 'name' | 'feature' | 'coordinates'): void => this.customPoiSort.update(sort => ({ key, direction: sort.key === key && sort.direction === 'asc' ? 'desc' : 'asc' }));
  protected readonly customPoiSortIndicator = (key: 'name' | 'feature' | 'coordinates'): string => this.customPoiSort().key === key ? (this.customPoiSort().direction === 'asc' ? '▲' : '▼') : '↕';
  protected readonly excludedPois = signal<import('internal-api').ExcludedPoi[]>([]);
  protected readonly showExcludedPois = signal(false);
  protected readonly excludedPoiStatus = signal('');
  protected readonly customPoiHeaderActionMenuOpen = signal(false);
  protected readonly customPoiHeaderActionMenuPosition = signal({ top: 8, left: 8 });
  protected readonly customPoiActionsColumnPosition = signal<'left' | 'right'>('left');
  protected readonly customPoiImportBusy = signal(false);
  protected readonly customPoiImportStatus = signal('');
  protected readonly customPoiPreviewIcons = signal<Record<string, string>>({});
  protected readonly pocketNavigationPoiPreviewIcons = signal<Record<string, { fileName: string; dataUrl: string }>>({});
  private pocketNavigationPoiIconCatalog: Record<string, { fileName: string; dataUrl: string }> = {};
  private pocketNavigationPoiCustomIcons: Record<string, string> = {};
  private pocketNavigationPoiIconSettingsLoaded = false;
  protected readonly pocketNavigationIconPickerOpen = signal(false);
  protected readonly pocketNavigationIconPickerCategory = signal<{ categoryId: string; categoryName: string; poiName: string; latitude: number | null; longitude: number | null } | null>(null);
  protected readonly pocketNavigationIconPickerItems = signal<Array<{ fileName: string; dataUrl: string }>>([]);
  protected readonly pocketNavigationIconPickerSelected = signal('');
  protected readonly pocketNavigationIconPickerLoading = signal(false);
  protected readonly customPoiPreviewColors = signal<Record<string, string>>({});
  protected readonly selectedCustomPoiId = signal<number | null>(null);
  protected readonly customPoiActionMenuOpen = signal<number | null>(null);
  protected readonly customPoiActionMenuPosition = signal({ top: 8, left: 8 });
  protected readonly customPoiDialogOpen = signal(false);
  protected readonly customPoiEditingId = signal<number | null>(null);
  protected readonly customPoiDialogLatitude = signal(0);
  protected readonly customPoiDialogLongitude = signal(0);
  protected readonly customPoiName = signal('');
  protected readonly customPoiNameEdited = signal(false);
  protected readonly customPoiNameLookupLoading = signal(false);
  protected readonly customPoiCoordinatesValid = (): boolean => Number.isFinite(this.customPoiDialogLatitude()) && this.customPoiDialogLatitude() >= -90 && this.customPoiDialogLatitude() <= 90 && Number.isFinite(this.customPoiDialogLongitude()) && this.customPoiDialogLongitude() >= -180 && this.customPoiDialogLongitude() <= 180;
  protected readonly customPoiSourceType = signal<'geonames' | 'pocketnavigation'>('geonames');
  protected readonly customPoiCategoryId = signal('');
  protected readonly pocketNavigationCategories = signal<Array<{ categoryId: string; categoryName: string; poiCount: number }>>([]);
  protected readonly pocketNavigationCategoriesLoading = signal(false);
  protected readonly customPoiFeatureCode = signal('');
  protected readonly customPoiFeatureCodes = signal<GeoNamesFeatureCode[]>([]);
  protected readonly customPoiFeatureCodesLoading = signal(false);
  protected readonly customPoiFeatureCodesError = signal('');
  protected readonly loadExcludedPois = async (): Promise<void> => {
    if (!this.desktop) return;
    try { this.excludedPois.set(await this.desktop.OfflineMap.getExcludedPois()); }
    catch (error) { this.excludedPoiStatus.set(error instanceof Error ? error.message : String(error)); }
  };
  protected readonly toggleExcludedPois = (): void => {
    const next = !this.showExcludedPois();
    this.showExcludedPois.set(next);
    if (next) void this.loadExcludedPois();
  };
  protected readonly removeExcludedPoi = async (poi: import('internal-api').ExcludedPoi): Promise<void> => {
    if (!this.desktop) return;
    try {
      await this.desktop.OfflineMap.removeExcludedPoi(poi);
      await this.loadExcludedPois();
      this.excludedPoiStatus.set('POI exclusion removed. The POI is visible on the map again.');
      if (this.offlineRenderer) this.applyGeoNamesPoiSettings(this.offlineRenderer);
    } catch (error) {
      this.excludedPoiStatus.set(error instanceof Error ? error.message : String(error));
    }
  };
  protected readonly exportExcludedPois = async (): Promise<void> => {
    if (!this.desktop) return;
    try {
      const result = await this.desktop.OfflineMap.exportExcludedPois();
      if (result.success) this.resourcePackageScanStatus.set('Exported ' + result.count.toLocaleString() + ' excluded POIs.');
    } catch (error) {
      this.resourcePackageScanError.set(error instanceof Error ? error.message : String(error));
    }
  };
  protected readonly importExcludedPois = async (): Promise<void> => {
    if (!this.desktop) return;
    try {
      const result = await this.desktop.OfflineMap.importExcludedPois();
      if (result.success) {
        this.resourcePackageScanStatus.set('Imported ' + result.imported.toLocaleString() + ' POI exclusions (' + result.total.toLocaleString() + ' total).');
        await this.loadExcludedPois();
        if (this.offlineRenderer) this.applyGeoNamesPoiSettings(this.offlineRenderer);
      }
    } catch (error) {
      this.resourcePackageScanError.set(error instanceof Error ? error.message : String(error));
    }
  };
  protected readonly toggleCustomPoiActionsColumnPosition = (): void => {
    const next = this.customPoiActionsColumnPosition() === 'left' ? 'right' : 'left';
    this.customPoiActionsColumnPosition.set(next);
    this.configuration.updateSystemConfig({ customPoiActionsColumnPosition: next });
    this.customPoiHeaderActionMenuOpen.set(false);
  };
  protected readonly toggleCustomPoiHeaderActionMenu = (event: MouseEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    if (this.customPoiHeaderActionMenuOpen()) {
      this.customPoiHeaderActionMenuOpen.set(false);
      return;
    }
    this.customPoiHeaderActionMenuPosition.set(this.getRowActionMenuPosition(event, 170, 48, true));
    this.customPoiHeaderActionMenuOpen.set(true);
  };
  protected readonly importCustomPoiKml = async (event: Event): Promise<void> => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    this.customPoiHeaderActionMenuOpen.set(false);
    if (!file) return;
    if (!/\.kml$/i.test(file.name)) {
      this.customPoiImportStatus.set('Please select a KML (.kml) file.');
      return;
    }
    if (!this.desktop) {
      this.customPoiImportStatus.set('The desktop database is unavailable.');
      return;
    }
    this.customPoiImportBusy.set(true);
    this.customPoiImportStatus.set('Reading ' + file.name + '…');
    const imported: CustomMapPoi[] = [];
    try {
      const xml = new DOMParser().parseFromString(await file.text(), 'application/xml');
      if (xml.getElementsByTagName('parsererror').length) throw new Error('The selected KML file is not valid XML.');
      const placemarks = Array.from(xml.getElementsByTagNameNS('*', 'Placemark'));
      if (!placemarks.length) throw new Error('The KML file contains no Placemark entries.');
      const featureCodes = this.customPoiFeatureCodes().length
        ? this.customPoiFeatureCodes()
        : await this.desktop.OfflineMap.getGeoNamesFeatureCodes();
      this.customPoiFeatureCodes.set(featureCodes);
      const defaultFeature = featureCodes.find(code => code.fullCode === 'S.POI');
      if (!defaultFeature) throw new Error('The default GeoNames feature code S.POI is unavailable. Prepare the GeoNames POI database first.');
      const existing = this.customMapPois();
      const seen = new Set(existing.map(poi => [poi.name, poi.latitude, poi.longitude].join('|')));
      let skipped = 0;
      for (const placemark of placemarks) {
        const name = placemark.getElementsByTagNameNS('*', 'name')[0]?.textContent?.trim() ?? '';
        const point = placemark.getElementsByTagNameNS('*', 'Point')[0];
        const coordinatesText = point?.getElementsByTagNameNS('*', 'coordinates')[0]?.textContent?.trim() ?? '';
        const tuple = coordinatesText.split(/[\s]+/).find(value => value.length > 0);
        const values = tuple?.split(',') ?? [];
        const longitude = Number(values[0]);
        const latitude = Number(values[1]);
        if (!name || !Number.isFinite(latitude) || !Number.isFinite(longitude)
          || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
          skipped++;
          continue;
        }
        const key = [name, latitude, longitude].join('|');
        if (seen.has(key)) {
          skipped++;
          continue;
        }
        seen.add(key);
        const saved = await this.desktop.OfflineMap.addCustomGeoNamesPoi({
          name: name.slice(0, 160), latitude, longitude,
          featureClass: defaultFeature.featureClass, featureCode: defaultFeature.featureCode
        });
        imported.push({
          id: saved.id, name: saved.name, featureClass: saved.featureClass, featureCode: saved.featureCode,
          featureName: defaultFeature.featureName, latitude: saved.latitude, longitude: saved.longitude
        });
        this.customPoiImportStatus.set('Imported ' + imported.length + ' POI' + (imported.length === 1 ? '' : 's') + '…');
      }
      this.customPoiImportStatus.set('Imported ' + imported.length + ' POI' + (imported.length === 1 ? '' : 's')
        + (skipped ? ' · skipped ' + skipped + ' invalid or duplicate entries' : '') + '.');
    } catch (error) {
      this.customPoiImportStatus.set(error instanceof Error ? error.message : String(error));
    } finally {
      if (imported.length) {
        this.customMapPois.update(items => [...items, ...imported]);
        this.updateCustomPoiMap();
      }
      this.customPoiImportBusy.set(false);
    }
  };
  protected readonly selectCustomPoi = (id: number): void => {
    this.selectedCustomPoiId.set(id);
    this.customPoiActionMenuOpen.set(null);
  };
  protected readonly toggleCustomPoiActionMenu = (id: number, event: MouseEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    this.selectedCustomPoiId.set(id);
    if (this.customPoiActionMenuOpen() === id) { this.customPoiActionMenuOpen.set(null); return; }
    this.customPoiActionMenuOpen.set(id);
    this.customPoiActionMenuPosition.set(this.getRowActionMenuPosition(event, 190, 108));
  };
  protected readonly runCustomPoiAction = async (id: number, action: 'center' | 'settings' | 'icon' | 'remove'): Promise<void> => {
    this.customPoiActionMenuOpen.set(null);
    const poi = this.customMapPois().find(item => item.id === id);
    if (!poi) return;
    if (action === 'center') {
      this.centerMapAt(poi.latitude, poi.longitude);
      return;
    }
    if (action === 'settings') {
      this.openCustomPoiDialog(poi.latitude, poi.longitude, poi);
      return;
    }
    if (action === 'icon') {
      if (poi.categoryId) {
        void this.openPocketNavigationPoiIconPicker(poi.categoryId, poi.categoryName ?? poi.categoryId);
      } else {
        window.dispatchEvent(new CustomEvent('lumascope-geonames-poi-icon-picker', {
          detail: { featureClass: poi.featureClass, featureCode: poi.featureCode, name: poi.name }
        }));
      }
      return;
    }
    try {
      await this.desktop?.OfflineMap.removeCustomGeoNamesPoi(id);
      const next = this.customMapPois().filter(item => item.id !== id);
      this.customMapPois.set(next);
      if (this.selectedCustomPoiId() === id) this.selectedCustomPoiId.set(null);
      this.updateCustomPoiMap();
    } catch (error) {
      console.error('[POI] Could not remove custom POI:', error);
    }
  };
  protected readonly openCustomPoiDialog = (latitude: number, longitude: number, editingPoi?: CustomMapPoi): void => {
    this.customPoiEditingId.set(editingPoi?.id ?? null);
    this.customPoiDialogLatitude.set(latitude);
    this.customPoiDialogLongitude.set(longitude);
    this.customPoiName.set(editingPoi?.name ?? '');
    this.customPoiNameEdited.set(!!editingPoi);
    this.customPoiNameLookupLoading.set(false);
    this.customPoiFeatureCode.set('');
    this.customPoiSourceType.set(editingPoi?.categoryId ? 'pocketnavigation' : 'geonames');
    this.customPoiCategoryId.set(editingPoi?.categoryId ?? '');
    this.customPoiFeatureCodesError.set('');
    this.customPoiDialogOpen.set(true);
    if (!editingPoi) {
      this.customPoiNameLookupLoading.set(true);
      void this.reverseGeocodingManager.lookupBothReverseGeocoders(
        latitude, longitude, false, navigator.language || 'en'
      ).then(result => {
        if (!this.customPoiDialogOpen() || this.customPoiNameEdited()
          || this.customPoiDialogLatitude() !== latitude || this.customPoiDialogLongitude() !== longitude) return;
        const suggestion = this.reverseGeocodeSourceText(result.text, 'Offline');
        this.customPoiName.set(suggestion && suggestion !== 'No result' && suggestion !== 'No address details available' ? suggestion : '');
      }).catch(error => {
        console.warn('[POI] Offline reverse geocoding failed:', error);
      }).finally(() => this.customPoiNameLookupLoading.set(false));
    }
    if (this.desktop && !this.pocketNavigationCategories().length && !this.pocketNavigationCategoriesLoading()) {
      this.pocketNavigationCategoriesLoading.set(true);
      void this.desktop.OfflineMap.getPocketNavigationCategories()
        .then(categories => this.pocketNavigationCategories.set(categories))
        .catch(error => this.customPoiFeatureCodesError.set(error instanceof Error ? error.message : String(error)))
        .finally(() => this.pocketNavigationCategoriesLoading.set(false));
    }
    if (!this.customPoiFeatureCodes().length && !this.customPoiFeatureCodesLoading()) {
      if (!this.desktop) {
        this.customPoiFeatureCodesError.set('The desktop database is unavailable.');
        return;
      }
      this.customPoiFeatureCodesLoading.set(true);
      void this.desktop.OfflineMap.getGeoNamesFeatureCodes()
        .then(codes => {
          this.customPoiFeatureCodes.set(codes);
          if (!codes.length) this.customPoiFeatureCodesError.set('No GeoNames feature codes are available. Import the GeoNames POI database first.');
        })
        .catch(error => this.customPoiFeatureCodesError.set(error instanceof Error ? error.message : String(error)))
        .finally(() => this.customPoiFeatureCodesLoading.set(false));
    }
  };
  protected readonly saveCustomPoi = async (): Promise<void> => {
    const name = this.customPoiName().trim();
    const sourceType = this.customPoiSourceType();
    const selected = this.customPoiFeatureCodes().find(code => code.fullCode === this.customPoiFeatureCode());
    const category = this.pocketNavigationCategories().find(item => item.categoryId === this.customPoiCategoryId());
    const latitude = this.customPoiDialogLatitude(), longitude = this.customPoiDialogLongitude();
    if (!name || !Number.isFinite(latitude) || !Number.isFinite(longitude) || !this.desktop
      || (sourceType === 'geonames' && !selected) || (sourceType === 'pocketnavigation' && !category)) return;
    try {
      if (this.customPoiEditingId() !== null) {
        const saved = await this.desktop.OfflineMap.updateCustomGeoNamesPoi({
          id: this.customPoiEditingId()!, name, latitude, longitude
        });
        const previous = this.customMapPois().find(item => item.id === saved.id);
        const updated: CustomMapPoi = {
          id: saved.id, name: saved.name, featureClass: saved.featureClass, featureCode: saved.featureCode,
          featureName: previous?.featureName ?? saved.categoryName ?? saved.featureCode,
          latitude: saved.latitude, longitude: saved.longitude,
          categoryId: saved.categoryId, categoryName: saved.categoryName
        };
        this.customMapPois.update(items => items.map(item => item.id === updated.id ? updated : item));
        this.selectedCustomPoiId.set(updated.id);
        this.updateCustomPoiMap();
        this.customPoiDialogOpen.set(false);
        this.customPoiEditingId.set(null);
        return;
      }
      const saved = await this.desktop.OfflineMap.addCustomGeoNamesPoi({
        name, latitude, longitude,
        featureClass: sourceType === 'pocketnavigation' ? 'P' : selected!.featureClass,
        featureCode: sourceType === 'pocketnavigation' ? 'PN' : selected!.featureCode,
        sourceType,
        ...(category ? { categoryId: category.categoryId, categoryName: category.categoryName } : {})
      });
      const poi: CustomMapPoi = {
        id: saved.id, name: saved.name, featureClass: saved.featureClass, featureCode: saved.featureCode,
        featureName: category?.categoryName ?? selected?.featureName ?? saved.featureCode,
        latitude: saved.latitude, longitude: saved.longitude,
        categoryId: saved.categoryId, categoryName: saved.categoryName
      };
      this.customMapPois.update(items => [...items, poi]);
      this.selectedCustomPoiId.set(poi.id);
      this.updateCustomPoiMap();
      this.customPoiDialogOpen.set(false);
      this.customPoiEditingId.set(null);
      this.selectSettingsTab('poi');
    } catch (error) {
      this.customPoiFeatureCodesError.set(error instanceof Error ? error.message : String(error));
    }
  };
  protected readonly customPoiPreviewIcon = (featureCode: string): string => this.customPoiPreviewIcons()[featureCode] ?? '';
  protected readonly customPoiPreviewIconForPoi = (poi: CustomMapPoi): string => poi.categoryId
    ? (this.pocketNavigationPoiPreviewIcons()[poi.categoryId]?.dataUrl ?? '')
    : this.customPoiPreviewIcon(poi.featureCode);
  protected readonly customPoiPreviewColor = (featureCode: string): string => this.customPoiPreviewColors()[featureCode] ?? '#8a8175';
  protected readonly customPoiPreviewColorForPoi = (poi: CustomMapPoi): string => poi.categoryId ? '#8a8175' : this.customPoiPreviewColor(poi.featureCode);

  private updateCustomPoiMap(): void {
    const renderer = this.offlineRenderer;
    if (!renderer) return;
    const customPoiSource = this.resourcePackageEntries().find(entry => entry.type === 'poi-source' && entry.sourceId === 'custom');
    renderer.setCustomGeoNamesPois(customPoiSource?.enabled === false ? [] : this.customMapPois());
    renderer.setPoiSourceOpacities(this.getPoiSourceOpacities());
  }
  protected readonly routeWaypoints = signal<RouteWaypoint[]>([]);
  protected readonly firstActiveRouteWaypointIndex = computed(() => this.routeWaypoints().findIndex(point => point.active !== false));
  protected readonly lastActiveRouteWaypointIndex = computed(() => {
    const points = this.routeWaypoints();
    for (let i = points.length - 1; i >= 0; i--) if (points[i].active !== false) return i;
    return -1;
  });
  protected readonly routeWaypointMarkersVisible = signal(this.readSetting('routeWaypointMarkersVisible', 'true') !== 'false');
  protected readonly routeProfile = signal<RouteProfile>(this.readEnumSetting<RouteProfile>('routeProfile', 'driving-car', ['driving-car', 'cycling-regular', 'foot-walking']));
  protected readonly routeProvider = signal<RouteProviderId>(this.readEnumSetting<RouteProviderId>('routeProvider', 'offline-valhalla', ['offline-valhalla', 'openrouteservice']));
  protected readonly routeValhallaConfigPath = signal(this.readSetting('valhallaConfigPath', ''));
  protected readonly valhallaConfigurations = signal<Array<{ path: string; name: string; available: boolean }>>([]);
  protected readonly routeConfigBusy = signal(false);
  protected readonly routeApiKey = signal(this.readSetting('openRouteServiceApiKey', ''));
  protected readonly routeSaveDirectory = signal(this.readSetting('routeSaveDirectory', ''));
  protected readonly routeName = signal(this.readSetting('routeName', 'Route'));
  protected readonly routeBusy = signal(false);
  protected readonly routeStatus = signal('');
  protected readonly lastSavedRouteGpxPath = signal('');
  protected readonly calculatedRouteTrack = computed(() => {
    const path = this.lastSavedRouteGpxPath();
    return path ? this.gpxTracks().find(track => track.path === path) ?? null : null;
  });
  private routeWaypointMarkers: Array<{ remove(): void }> = [];
  private routeRequestGeneration = 0;
  protected readonly gpxRestoreBusy = signal(false);
  protected readonly gpxRestoreStatus = signal('');
  protected readonly gpxProgress = signal<{ active: boolean; percent: number; label: string }>({ active: false, percent: 0, label: '' });
  protected readonly gpxError = signal('');
  protected readonly gpxHoveredTrackPath = signal<string | null>(null);
  protected readonly selectedGpxTrackPath = signal<string | null>(null);
  protected readonly selectGpxTrack = (path: string): void => {
    this.selectedGpxTrackPath.set(path);
    if (this.gpxRowActionMenuOpen() !== path) {
      this.gpxRowActionMenuOpen.set(null);
      this.gpxRowActionTrack.set(null);
    }
  };
  protected readonly gpxHoverInfo = signal('');
  protected readonly timeSliderActive = signal(this.readSetting('timeSliderActive', 'false') === 'true');
  protected readonly timeSliderAnimationSectionOpen = signal(this.readSetting('timeSliderAnimationSectionOpen', 'false') === 'true');
  protected readonly timeSliderMinimum = signal(0);
  protected readonly timeSliderMaximum = signal(0);
  protected readonly timeSliderStart = signal(0);
  protected readonly timeSliderEnd = signal(0);
  protected readonly timeSliderAnimating = signal(false);
  protected readonly timeSliderWalkerVisible = signal(this.readSetting('timeSliderWalkerVisible', 'false') === 'true');
  protected readonly timeSliderAnimationSpeed = signal(Math.max(0.1, Math.min(10, Number(this.readSetting('timeSliderAnimationSpeed', '1')) || 1)));
  protected readonly walkingFigureSize = signal(Math.max(0.5, Math.min(3, Number(this.readSetting('walkingFigureSize', '1')) || 1)));
  protected readonly walkingFigureAnimationSpeed = signal(Math.max(0.2, Math.min(3, Number(this.readSetting('walkingFigureAnimationSpeed', '1')) || 1)));
  protected readonly walkingFigureType = signal<string>(
    Object.hasOwn(GPX_SYMBOLS, this.readSetting('walkingFigureType', 'walker'))
      ? this.readSetting('walkingFigureType', 'walker')
      : 'walker'
  );
  protected readonly walkingFigureSymbolSettings = signal<Record<string, TimeSliderSymbolSettings>>(this.readWalkingFigureSymbolSettings());
  private timeSliderAnimationTimer: ReturnType<typeof setInterval> | null = null;
  private lastWalkingBearing = 0;
  private smoothedWalkingBearing: number | null = null;
  private lastWalkingBearingUpdate = 0;
  protected readonly timeSliderHasData = computed(() => this.timeSliderMaximum() > this.timeSliderMinimum());
  protected readonly markerSectionOpen = signal(this.readSetting('markerSectionOpen', 'false') === 'true');
  protected readonly directoryMarkersEnabled = signal(this.readSetting('directoryMarkersEnabled', 'false') === 'true');
  protected readonly useAllPhotosInDb = signal(this.readSetting('useAllPhotosInDb', 'false') === 'true');
  private markerViewportRefreshTimer: number | null = null;
  protected readonly markerFilesChecked = signal(0);
  protected readonly markerFilesTotal = signal(0);
  protected readonly markerCount = signal(0);
  protected readonly markerStatus = signal('');
  protected readonly photoDatabaseReady = signal(false);
  protected readonly photoDatabaseCheckBusy = signal(false);
  protected readonly photoDatabaseMessage = signal('Select an image folder to verify its photo database.');
  private photoDatabaseCheckGeneration = 0;
  protected readonly markerSourceFolder = signal('Not loaded.');
  protected readonly coordinateLabel = signal('GPS coordinates unavailable');
  protected readonly photoCoordinateLabel = signal('Photo: GPS coordinates unavailable');
  protected readonly mouseCoordinateLabel = signal('');
  protected readonly coordinatesAvailable = signal(false);
  protected readonly currentImageHasGps = signal(false);
  protected readonly fixLocationEnabled = signal(false);
  protected readonly crosshairOpacity = signal(this.readNumber('crosshairOpacity', 100, 0, 100));
  protected readonly useOnlineReverseGeocoding = signal(true);
  protected readonly fixLocationSectionOpen = signal(true);
  protected readonly autoFixCheckOnly = signal(false);
  protected readonly autoFixMaxDifferenceMinutes = signal(2);
  protected readonly autoFixBusy = signal(false);
  protected readonly autoFixOperationActive = signal(false);
  protected readonly autoFixStatus = signal('');
  protected readonly autoFixReport = signal<Array<{ label: string; value: string }>>([]);
  protected readonly autoFixProgress = signal({ scanned: 0, total: 0, withGps: 0, withoutGps: 0, matched: 0, currentFolder: '.' });
  protected readonly autoFixProgressPercent = (): number => {
    const progress = this.autoFixProgress();
    return progress.total > 0 ? Math.min(100, Math.max(0, progress.scanned / progress.total * 100)) : 0;
  };
  protected readonly autoFixCountPercent = (count: number): number => {
    const total = this.autoFixProgress().total;
    return total > 0 ? Math.min(100, Math.max(0, count / total * 100)) : 0;
  };
  protected readonly formatAutoFixTimestampRange = (from: number | null, to: number | null): string => {
    if (from === null || to === null) return 'n/a';
    return formatOsDateTime(new Date(from)) + ' – ' + formatOsDateTime(new Date(to));
  };
  protected readonly createAutoFixLiveReport = (
    progress: FixPhotoLocationsProgress, checkOnly: boolean
  ): Array<{ label: string; value: string }> => {
    const elapsedSeconds = progress.elapsedMilliseconds / 1000;
    const formatDuration = (seconds: number): string => {
      const roundedSeconds = Math.max(0, Math.round(seconds));
      if (roundedSeconds < 60) return roundedSeconds + ' s';
      const minutes = Math.floor(roundedSeconds / 60);
      const remainingSeconds = roundedSeconds % 60;
      if (minutes < 60) return minutes + ' min ' + remainingSeconds + ' s';
      const hours = Math.floor(minutes / 60);
      return hours + ' h ' + (minutes % 60) + ' min';
    };
    const elapsedText = elapsedSeconds < 60
      ? elapsedSeconds.toFixed(1) + ' s'
      : formatDuration(elapsedSeconds);
    const remainingPhotos = progress.total - progress.scanned;
    const estimatedRemainingSeconds = progress.scanned >= 5 && remainingPhotos > 0
      ? elapsedSeconds / progress.scanned * remainingPhotos
      : null;
    const runtimeText = estimatedRemainingSeconds === null
      ? elapsedText
      : elapsedText + ' · Estimated remaining: ~' + formatDuration(estimatedRemainingSeconds);
    const deviationStats = progress.minDeviationSeconds === null
      ? 'n/a'
      : progress.minDeviationSeconds.toFixed(1) + ' / ' + progress.meanDeviationSeconds!.toFixed(1) + ' / ' + progress.maxDeviationSeconds!.toFixed(1) + ' s';
    return [
      { label: 'Selected start folder', value: progress.rootFolder },
      { label: 'Folders scanned (including subfolders)', value: this.formatAutoFixCount(progress.totalFoldersProcessed) },
      { label: 'All files scanned (photos and non-photos)', value: this.formatAutoFixCount(progress.totalFilesProcessed) },
      { label: 'Photo files checked', value: this.formatAutoFixCount(progress.scanned) + ' / ' + this.formatAutoFixCount(progress.total) },
      { label: 'Cache databases searched', value: progress.databaseKeys.join(', ') || '—' },
      { label: 'GPX timestamp range (all imported files)', value: this.formatAutoFixTimestampRange(progress.gpxFromTimestamp, progress.gpxToTimestamp) },
      { label: 'Photo timestamp range (photos scanned so far)', value: this.formatAutoFixTimestampRange(progress.photoFromTimestamp, progress.photoToTimestamp) },
      { label: 'Runtime', value: runtimeText },
      { label: 'Result', value: checkOnly ? 'Checking — no files will be changed' : 'GPS correction in progress' },
      { label: 'Photos whose files already contain GPS coordinates', value: this.formatAutoFixCount(progress.withGps) },
      { label: 'Photos missing GPS coordinates', value: this.formatAutoFixCount(progress.withoutGps) },
      { label: 'Photos matched to GPX within the time limit', value: this.formatAutoFixCount(progress.matched) },
      { label: 'Photos with no usable GPX match', value: this.formatAutoFixCount(progress.unmatched) },
      { label: 'Photos with a GPX match rejected by the time limit', value: this.formatAutoFixCount(progress.ignoredTooFar) },
      { label: 'Time deviation of GPX candidates (min / mean / max)', value: deviationStats },
      ...(!checkOnly ? [{ label: 'Photos updated', value: this.formatAutoFixCount(progress.updated) }] : []),
      ...(progress.errors ? [{ label: 'Errors', value: this.formatAutoFixCount(progress.errors) }] : [])
    ];
  };
  private autoFixOperationSequence = 0;
  private activeAutoFixOperationId: string | null = null;
  protected readonly currentImagePreview = signal<string | null>(null);
  protected readonly currentImageName = signal('');
  private imagePreviewGeneration = 0;
  protected readonly gpsSaveBusy = signal(false);
  protected readonly gpsSaveStatus = signal('');
  protected readonly locationAddress = signal('');

  protected readonly crosshairAddress = signal('');
  protected readonly photoAddress = signal('');
  protected readonly crosshairAddressParts = signal<Array<{ label: string; value: string }>>([]);
  protected readonly photoAddressParts = signal<Array<{ label: string; value: string }>>([]);
  protected readonly crosshairOnlineAddressParts = signal<Array<{ label: string; value: string }>>([]);
  protected readonly photoOnlineAddressParts = signal<Array<{ label: string; value: string }>>([]);
  protected readonly crosshairAddressComments = signal<string[]>([]);
  protected readonly reverseGeocodeDefaultParts = [
    { label: 'Street', value: '' }, { label: 'House number', value: '' },
    { label: 'Place', value: '' }, { label: 'Municipality', value: '' },
    { label: 'District', value: '' }, { label: 'State', value: '' },
    { label: 'Postcode', value: '' }, { label: 'Country', value: '' },
    { label: 'Other regions', value: '' }
  ];
  protected readonly photoAddressComments = signal<string[]>([]);
  protected readonly offlineReverseGeocodingRequests = signal(0);
  protected readonly onlineReverseGeocodingRequests = signal(0);
  protected readonly reverseGeocodingStatus = (): string => {
    const offlineStatus = this.offlineReverseGeocodingRequests() > 0 ? 'Processing' : 'Idle';
    const onlineStatus = this.onlineReverseGeocodingRequests() > 0
      ? 'Processing'
      : this.useOnlineReverseGeocoding() ? 'Idle' : 'Disabled';
    return `Offline (OsmAnd): ${offlineStatus} · Online (Nominatim): ${onlineStatus}`;
  };

  protected readonly reverseGeocodeSourceText = (text: string, source: 'Offline' | 'Online'): string => {
    const prefix = `${source}: `;
    const sourceText = text.split(/\r?\n/).find(line => line.startsWith(prefix))?.slice(prefix.length) ?? '';
    return source === 'Offline'
      ? sourceText.replace(/\s+\(OsmAnd offline helper\b[\s\S]*$/, '').trim()
      : sourceText;
  };

  protected readonly formatReverseGeocodeComments = (comments: string[]): string[] => {
    const retained: string[] = [];
    const other: string[] = [];
    for (const comment of comments) {
      const match = comment.match(/^Retained '(.+)' as an unclassified AddressIndex boundary; no matching map object supplied an admin_level\.$/);
      if (match) retained.push(match[1]);
      else other.push(comment);
    }
    if (retained.length > 0) {
      other.push(`Retained unclassified AddressIndex boundaries: ${retained.join(', ')} (no matching map object supplied an admin_level).`);
    }
    return other;
  };
  protected readonly crosshairCoordinates = signal('—');
  protected readonly crosshairPosition = signal<{ lat: number; lng: number } | null>(null);
  protected readonly crosshairCoordinateInput = signal('');
  protected readonly crosshairCoordinateError = signal('');
  protected readonly photoGpsCoordinates = signal('Photo GPS position unavailable');
  protected readonly gpsRefreshBusy = signal(false);
  protected readonly offlineAddressQuery = signal('');
  protected readonly offlineAddressSearchHistory = signal<string[]>([]);
  protected readonly offlineAddressHistoryOpen = signal(false);
  protected readonly offlineAddressHistoryActiveIndex = signal(-1);
  protected readonly filteredOfflineAddressSearchHistory = computed(() => {
    const query = this.offlineAddressQuery().trim().toLocaleLowerCase();
    return this.offlineAddressSearchHistory().filter(item => !query || item.toLocaleLowerCase().startsWith(query));
  });
  protected readonly offlineAddressActiveObfFiles = computed(() => this.offlineMaps()
    .filter(map => map.type === 'obf' && map.enabled && map.available && !!map.filePath)
    .map(map => map.filePath)
    .sort((a, b) => a.localeCompare(b)));
  protected readonly offlineAddressSearchResults = signal<import('internal-api').OsmAndAddressSearchResult[]>([]);
  protected readonly offlineAddressSearchBusy = signal(false);
  protected readonly offlineAddressSearchError = signal('');
  protected readonly offlineAddressSelectedResult = signal<import('internal-api').OsmAndAddressSearchResult | null>(null);
  protected readonly offlineAddressReverseGeocodeText = signal('');
  protected readonly bearing = signal<number | null>(null);
  protected readonly bearingLabel = computed(() => this.bearing() === null ? '' : String(Math.round(this.bearing()!)) + '° ' + this.compassDirection(this.bearing()!));
  protected readonly gpxColors: ReadonlyArray<{ name: string; value: string; textColor?: string }> = [
    { name: 'Red', value: '#ff0000' }, { name: 'Orange', value: '#ff9500' },
    { name: 'Amber', value: '#ffb000' }, { name: 'Yellow', value: '#ffd60a' },
    { name: 'Lime', value: '#a8d600' }, { name: 'Green', value: '#34c759' },
    { name: 'Forest green', value: '#16834a' }, { name: 'Teal', value: '#30b7a5' },
    { name: 'Cyan', value: '#32c7e8' }, { name: 'Sky blue', value: '#64aaf5' },
    { name: 'Blue', value: '#0a84ff' }, { name: 'Navy', value: '#244a9b' },
    { name: 'Purple', value: '#8e5bd9' }, { name: 'Magenta', value: '#bf5af2' },
    { name: 'Pink', value: '#ff6fae' }, { name: 'Brown', value: '#9b6544' },
    { name: 'Gray', value: '#8e8e93' }, { name: 'White', value: '#ffffff' },
    { name: 'Black', value: '#171717' }
  ] as const;
  protected readonly gpxTrackSettingsColors = this.gpxColors.filter(color => color.name !== 'White');

  @HostListener('document:mousemove', ['$event'])
  onDocumentMouseMove(event: MouseEvent): void {
    const mapElement = this.mapElement().nativeElement;
    if (mapElement.classList.contains('map-hidden') || !mapElement.contains(event.target as Node)) {
      this.mouseCoordinateLabel.set('');
      return;
    }
    const rect = mapElement.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    let latitude: number;
    let longitude: number;
    if (this.offlineRenderer) {
      const coordinate = this.offlineRenderer.map.unproject([x, y]);
      latitude = coordinate.lat;
      longitude = coordinate.lng;
    } else {
      this.mouseCoordinateLabel.set('');
      return;
    }
    this.mouseCoordinateLabel.set(this.formatCoordinates(latitude, longitude).replace(/^Coordinates: /, ''));
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    const target = event.target;
    // Keep the routing header menu open only for clicks on its trigger or menu.
    // Close it before other popup-specific early returns so opening another menu
    // also dismisses the routing menu.
    if (!(target instanceof Element) || !target.closest('.routing-header-actions, .routing-point-header-action-menu')) {
      this.routePointHeaderActionMenuOpen.set(false);
    }
    if (!(target instanceof Element) || !target.closest('.custom-poi-row-actions, .custom-poi-action-menu')) {
      this.customPoiActionMenuOpen.set(null);
    }
    if (target instanceof Element && target.closest('.color-picker')) return;
    if (!(target instanceof Element) || !target.closest('.custom-poi-header-action-menu, .custom-poi-header-trigger')) {
      this.customPoiHeaderActionMenuOpen.set(false);
    }
    if (!(target instanceof Element) || !target.closest('.download-sources-header-action-menu, .download-sources-header-trigger')) {
      this.downloadSourcesHeaderActionMenuOpen.set(false);
    }
    if (target instanceof Element && target.closest('.map-source-picker')) return;
    if (target instanceof Element && target.closest('.gpx-row-actions')) return;
    if (target instanceof Element && target.closest('.offline-row-actions')) return;
    if (target instanceof Element && target.closest('.routing-point-actions, .custom-poi-row-actions, .custom-poi-action-menu')) return;
    if (target instanceof Element && target.closest('.fix-location-log-actions')) return;
    this.autoFixLogMenuOpen.set(false);
    this.routePointHeaderActionMenuOpen.set(false);
    this.routePointActionMenuOpen.set(null);
    this.customPoiActionMenuOpen.set(null);
    this.gpxRowActionMenuOpen.set(null);
    this.gpxRowActionTrack.set(null);
    this.gpxHeaderActionMenuOpen.set(false);
    this.offlineHeaderActionMenuOpen.set(false);
    this.downloadSourcesHeaderActionMenuOpen.set(false);
    this.offlineRowActionMenuOpen.set(null);
    this.colorMenuOpen.set(false);
    this.markerColorMenuOpen.set(false);
    this.currentMarkerColorMenuOpen.set(false);
    this.gpxTrackColorMenuOpen.set(null);
    this.gpxTrackSettingsLineStyleMenuVisible.set(false);
    this.gpxTrackSettingsDirectionMenuVisible.set(false);
    this.gpxTrackSettingsHoveredLineStyle.set(null);
    this.gpxTrackSettingsHoveredDirection.set(null);
    this.mapSourceMenuOpen.set(false);
  }

  @HostListener('document:keydown', ['$event'])
  onDocumentKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      if (this.poiIconPickerOpen()) {
        event.preventDefault();
        event.stopPropagation();
        this.closeGeoNamesPoiIconPicker();
        return;
      }
      if (this.pocketNavigationIconPickerOpen()) {
        event.preventDefault();
        event.stopPropagation();
        this.pocketNavigationIconPickerOpen.set(false);
        this.pocketNavigationIconPickerCategory.set(null);
        return;
      }
    }
    const trackSettingsOpen = !!document.querySelector('.gpx-track-settings-dialog');
    if (trackSettingsOpen && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.cancelGpxTrackSettings();
      return;
    }
    if (trackSettingsOpen && event.key === 'Enter'
      && !(event.target instanceof HTMLSelectElement)
      && !(event.target instanceof HTMLTextAreaElement)
      && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault();
      this.saveGpxTrackSettings();
      return;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      const target = event.target;
      if (target instanceof HTMLElement && target.closest('input, select, textarea, [contenteditable="true"], [role="dialog"], [role="menu"]')) return;
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      // The offline map table lives in .map-content, outside the settings tab
      // panels. Traverse every tbody row so navigation crosses grouped table
      // sections rather than stopping at the current tbody.
      if (this.settingsOpen() && this.activeSettingsTab() === 'offlineMaps') {
        const offlineList = document.querySelector<HTMLElement>('.offline-map-list-view');
        const selectedOfflineRow = offlineList?.querySelector<HTMLElement>('tbody tr.selected');
        if (selectedOfflineRow) {
          const table = selectedOfflineRow.closest('table');
          const rows = table ? Array.from(table.querySelectorAll<HTMLElement>('tbody tr')) : [];
          const nextRow = rows[rows.indexOf(selectedOfflineRow) + direction];
          event.preventDefault();
          event.stopPropagation();
          if (nextRow) {
            nextRow.click();
            nextRow.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          }
          return;
        }
      }
      const panel = document.querySelector<HTMLElement>('.settings-tab-panel:not([hidden])');
      const selectedRow = panel?.querySelector<HTMLElement>('.routing-point-row.selected, tbody tr.selected');
      if (selectedRow) {
        const container = selectedRow.parentElement;
        const rowSelector = selectedRow.matches('.routing-point-row') ? '.routing-point-row' : 'tr';
        const rows = container ? Array.from(container.querySelectorAll<HTMLElement>(':scope > ' + rowSelector)) : [];
        const currentIndex = rows.indexOf(selectedRow);
        const nextRow = rows[currentIndex + direction];
        if (nextRow) {
          event.preventDefault();
          event.stopPropagation();
          nextRow.click();
          nextRow.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          return;
        }
      }
    }
    if (event.key !== 'Escape') return;
    this.routePointHeaderActionMenuOpen.set(false);
    this.routePointActionMenuOpen.set(null);
    this.customPoiActionMenuOpen.set(null);
    if (this.customPoiDialogOpen()) { this.customPoiDialogOpen.set(false); event.preventDefault(); }
    if (this.mapSourceMenuOpen()) {
      event.preventDefault();
      this.mapSourceMenuOpen.set(false);
    }
    this.colorMenuOpen.set(false);
    this.markerColorMenuOpen.set(false);
    this.currentMarkerColorMenuOpen.set(false);
    this.gpxRowActionMenuOpen.set(null);
    this.gpxRowActionTrack.set(null);
    this.offlineRowActionMenuOpen.set(null);
  }

  protected readonly onPoiDialogBackdropPointerDown = (event: PointerEvent): void => {
    this.poiDialogBackdropPointerDown = event.target === event.currentTarget;
  };

  protected readonly closePoiDialogFromBackdrop = (event: MouseEvent, dialog: 'custom' | 'geonames' | 'pocketnavigation'): void => {
    const shouldClose = this.poiDialogBackdropPointerDown && event.target === event.currentTarget;
    this.poiDialogBackdropPointerDown = false;
    if (!shouldClose) return;
    if (dialog === 'custom') this.customPoiDialogOpen.set(false);
    else if (dialog === 'geonames') this.closeGeoNamesPoiIconPicker();
    else this.pocketNavigationIconPickerOpen.set(false);
  };

  @HostListener('document:pointermove', ['$event'])
  onOverlayResizeMove(event: PointerEvent): void {
    const start = this.overlayResizeStart;
    if (!this.overlayMode || !start) return;
    const dx = event.screenX - start.pointerX, dy = event.screenY - start.pointerY;
    let { x, y, width, height } = start.bounds;
    if (start.edge.includes('e')) width += dx;
    if (start.edge.includes('s')) height += dy;
    if (start.edge.includes('w')) { x += dx; width -= dx; }
    if (start.edge.includes('n')) { y += dy; height -= dy; }
    if (width < 420) { if (start.edge.includes('w')) x -= 420 - width; width = 420; }
    if (height < 320) { if (start.edge.includes('n')) y -= 320 - height; height = 320; }
    void this.desktop?.MapOverlayWindow.setBounds({ x, y, width, height });
  }

  @HostListener('document:pointerup')
  onOverlayResizeEnd(): void { this.overlayResizeStart = null; }

  protected readonly startOverlayResize = async (event: PointerEvent, edge: string): Promise<void> => {
    if (!this.overlayMode) return;
    event.preventDefault();
    event.stopPropagation();
    const bounds = await this.desktop?.MapOverlayWindow.getBounds();
    if (!bounds) return;
    this.overlayResizeStart = { edge, pointerX: event.screenX, pointerY: event.screenY, bounds };
  };

  protected readonly closeOverlayWindow = (): void => { void this.desktop?.MapOverlayWindow.close(); };

  @HostListener('window:keyup', ['$event'])
  onDocumentKeyup(event: KeyboardEvent): void {
    const target = event.target;
    if (target instanceof HTMLElement && (
      target.isContentEditable
      || target.matches('input:not([type="checkbox"]):not([type="button"]):not([type="submit"]), textarea, select, [contenteditable="true"]')
    )) return;
    // The location window is a separate Electron window, so the main image-view
    // keyboard listener cannot receive shortcuts while this window has focus.
    if (event.key.toLowerCase() === 's'
      && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      void this.desktop?.CapturePreviewWindow.open();
    }
  }

  ngOnInit(): void {
    console.info('[HSCROLL-DIAG] MapWindow ngOnInit', {
      href: this.document.defaultView?.location?.href ?? '',
      rootAvailable: !!this.elementRef.nativeElement
    });
    this.configuration.config().pipe(take(1)).subscribe(config => {
      this.detailTableColors.set({
        selectedRow: config.preferences?.galleryDetailSelectedRowColor ?? '#d18b24',
        oddRow: config.preferences?.galleryDetailOddRowColor ?? '#ffffff',
        evenRow: config.preferences?.galleryDetailEvenRowColor ?? '#f5f5f5',
        filteredRow: config.preferences?.galleryDetailFilteredRowColor ?? '#e8f1fb'
      });
      this.persistedTableColumnOrders.set(config.system.tableColumnOrders ?? {});
      const saved = config.system.tableColumnOrders?.['gpx-tracks'] ?? [];
      const valid = saved.filter((key: string) => this.gpxTrackColumnKeys.includes(key));
      this.gpxTrackColumnOrder.set([
         ...(this.gpxTrackColumnKeys.includes('number') && !valid.includes('number') ? ['number'] : []),
         ...valid,
         ...this.gpxTrackColumnKeys.filter(key => !valid.includes(key))
       ]);
    });
    window.addEventListener('storage', this.onGalleryDetailFontSizeStorage);
    window.addEventListener('resize', this.onHorizontalScrollDiagnosticResize, { passive: true });
    console.warn('[HSCROLL-DIAG] instrumentation active', { selectors: this.horizontalScrollDiagnosticSelectors });
    this.elementRef.nativeElement.addEventListener('scroll', this.onHorizontalScrollDiagnosticResize, true);
    this.horizontalScrollDiagnosticObserver = new MutationObserver(() => this.scheduleHorizontalScrollDiagnostics());
    this.horizontalScrollDiagnosticObserver.observe(this.elementRef.nativeElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden']
    });
    this.scheduleHorizontalScrollDiagnostics();
    window.addEventListener('lumascope-geonames-poi-icon-picker', this.onGeoNamesPoiIconPicker);
    window.addEventListener('lumascope-pocketnavigation-poi-icon-picker', this.onPocketNavigationPoiIconPicker);
    window.addEventListener('lumascope-exclude-imported-poi', this.onExcludeImportedPoi);
    // Native <details> toggle events do not bubble. Capture them at document level
    // so every disclosure section inside the settings panels is persisted uniformly.
    document.addEventListener('toggle', this.onDisclosureStateToggle, true);
    document.addEventListener('toggle', this.onTableDisclosureToggle, true);
    this.configuration.config().pipe(take(1)).subscribe(config => {
      this.gpxActionsColumnPosition.set(config.system.gpxTrackActionsColumnPosition === 'right' ? 'right' : 'left');
      this.routePointActionsColumnPosition.set(config.system.routeWaypointActionsColumnPosition === 'right' ? 'right' : 'left');
      this.customPoiActionsColumnPosition.set(config.system.customPoiActionsColumnPosition === 'right' ? 'right' : 'left');
      this.offlineActionsColumnPosition.set(config.system.offlineFilesActionsColumnPosition === 'right' ? 'right' : 'left');
      this.offlineAddressSearchHistory.set((config.system.offlineAddressSearchHistory ?? []).filter(value => typeof value === 'string' && value.trim().length > 0).slice(0, 15));
    });
    const favoriteLocationsSubscription = this.galleryLocations.locations().subscribe(locations => {
      const keys = [...new Set(locations.map(path => path.slice(0, 2).toUpperCase()).filter(key => /^[A-Z]:$/.test(key)))].sort();
      this.favoriteGpxDatabaseKeys.set(keys);
      this.favoriteGpxDatabaseKeysReady.set(true);
      if (this.activeSettingsTab() === 'track') void this.refreshLatestGpxElevationProfile();
    });
    this.favoriteLocationsUnsubscribe = () => favoriteLocationsSubscription.unsubscribe();
    setOfflineRenderConcurrency(this.renderWorkerCount());
    this.offlineRenderStatusUnsubscribe = subscribeOfflineRenderStatus(tasks => this.offlineRenderTasks.set(tasks));
    if (this.desktop) {
      void this.desktop.Valhalla.getRuntimeStatus().then(async status => {
        this.valhallaConfigurations.set(status.configurations ?? []);
        const savedPath = this.routeValhallaConfigPath();
        if (savedPath && !status.configurations?.some(configuration => configuration.path.toLowerCase() === savedPath.toLowerCase())) {
          try {
            status = await this.desktop!.Valhalla.setConfigPath(savedPath);
            this.valhallaConfigurations.set(status.configurations ?? []);
          } catch (error) {
            console.warn('[Valhalla] Could not migrate the saved routing configuration:', error);
          }
        }
        if (!this.routeValhallaConfigPath() && status.configPath) this.routeValhallaConfigPath.set(status.configPath);
      }).catch(error => console.warn('[Valhalla] Could not load routing configurations:', error));
    }
    this.mapWindowConfigRestore = this.desktop
      ? this.desktop.ProcessManager.getAppSettings().then(async settings => {
      const offlineSettings = settings['offline'] as Record<string, unknown> | undefined;
      const savedOfflineFileEntries = Array.isArray(offlineSettings?.['paths'])
        ? offlineSettings['paths'] as Array<{ type?: string; path?: string; enabled?: boolean; size?: number; name?: string; sourcePath?: string }>
        : [];
      const savedResourceEntries: import('internal-api').ResourcePackageEntry[] = savedOfflineFileEntries.flatMap((entry): import('internal-api').ResourcePackageEntry[] => {
        if (!entry.path || typeof entry.size !== 'number') return [];
        if (entry.type === 'valhalla-config') {
          const folder = entry.path.replace(/[\\/][^\\/]+$/, '');
          const name = folder.replace(/^.*[\\/]/, '');
          return [{ type: 'valhalla' as const, fileName: name, path: folder, sourcePath: entry.path, fileSize: entry.size }];
        }
        if (entry.type === 'osmand-resources') {
          return [{ type: 'osmand-resources' as const, fileName: '', path: entry.path, sourcePath: entry.path, fileSize: entry.size }];
        }
        if (entry.type === 'mapsforge-theme') {
          return [{ type: 'mapsforge-theme' as const, fileName: entry.name ?? entry.sourcePath?.replace(/^.*[\\/]/, '').replace(/\.xml$/i, '') ?? '',
            path: entry.path, sourcePath: entry.sourcePath ?? entry.path, fileSize: entry.size }];
        }
        return [];
      });
      const savedPoiSources = await this.desktop!.OfflineMap.getGeoNamesPoiSources().catch(error => {
        console.warn('[GeoNames] Could not restore POI sources:', error);
        return [];
      });
      this.resourcePackageEntries.set([...savedResourceEntries, ...savedPoiSources]);
      const savedCustomPois = await this.desktop!.OfflineMap.getCustomGeoNamesPois().catch(error => {
        console.warn('[POI] Could not restore custom POIs:', error);
        return [];
      });
      this.customMapPois.set(savedCustomPois.map(poi => ({
        id: poi.id, name: poi.name, featureClass: poi.featureClass, featureCode: poi.featureCode,
        featureName: poi.categoryName ?? this.geoNamesPoiFeatureNames[poi.featureCode] ?? poi.featureCode,
        latitude: poi.latitude, longitude: poi.longitude,
        categoryId: poi.categoryId, categoryName: poi.categoryName
      })));
      this.updateCustomPoiMap();
      const configuredPresets = offlineSettings?.['presets'];
      if (configuredPresets && typeof configuredPresets === 'object' && !Array.isArray(configuredPresets)) {
        const options = Object.entries(configuredPresets as Record<string, unknown>).flatMap(([id, value]) => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
          const preset = value as Record<string, unknown>;
          return typeof preset['name'] === 'string' && typeof preset['OsmAndRegex'] === 'string'
            ? [{
                id, name: preset['name'], osmAndRegex: preset['OsmAndRegex'],
                ...(typeof preset['mapsForgeRegex'] === 'string' ? { mapsForgeRegex: preset['mapsForgeRegex'] } : {}),
                ...(typeof preset['HillshadeRegex'] === 'string' ? { hillshadeRegex: preset['HillshadeRegex'] } : {})
              }] : [];
        });
        if (options.length) {
          this.mapPresetOptions.set(options);
          const loadedMaps = this.offlineMaps();
          const matchingPreset = loadedMaps.length ? this.getOfflineMapPresetForMaps(loadedMaps) : null;
          if (matchingPreset) this.offlineMapPreset.set(matchingPreset);
          const loadedHillshade = this.hillshadeDatabases();
          if (loadedHillshade.length) this.updateHillshadePresetFromSelection(loadedHillshade);
        }
      }
      const saved = settings['mapWindow'] as Record<string, unknown> | undefined;
      const savedGeoNamesPoiOpacity = Number(saved?.['geoNamesPoiOpacity']);
      if (Number.isFinite(savedGeoNamesPoiOpacity) && savedGeoNamesPoiOpacity >= 0 && savedGeoNamesPoiOpacity <= 100) this.geoNamesPoiOpacity.set(Math.round(savedGeoNamesPoiOpacity));
      const savedPocketNavigationPoiOpacity = Number(saved?.['pocketNavigationPoiOpacity']);
      if (Number.isFinite(savedPocketNavigationPoiOpacity) && savedPocketNavigationPoiOpacity >= 0 && savedPocketNavigationPoiOpacity <= 100) this.pocketNavigationPoiOpacity.set(Math.round(savedPocketNavigationPoiOpacity));
      const savedCustomPoiOpacity = Number(saved?.['customPoiOpacity']);
      if (Number.isFinite(savedCustomPoiOpacity) && savedCustomPoiOpacity >= 0 && savedCustomPoiOpacity <= 100) this.customPoiOpacity.set(Math.round(savedCustomPoiOpacity));
      const legacyPoiVisibility = saved?.['geoNamesPoisEnabled'] === true;
      this.geoNamesPoiVisible.set(typeof saved?.['geoNamesPoiVisible'] === 'boolean' ? saved['geoNamesPoiVisible'] : legacyPoiVisibility);
      this.pocketNavigationPoiVisible.set(typeof saved?.['pocketNavigationPoiVisible'] === 'boolean' ? saved['pocketNavigationPoiVisible'] : legacyPoiVisibility);
      this.customPoiVisible.set(typeof saved?.['customPoiVisible'] === 'boolean' ? saved['customPoiVisible'] : true);
      // The map renderer can be created before asynchronous UI settings are
      // restored. Reapply the persisted POI state now so its loader is attached
      // even when the initial renderer already exists.
      this.applyGeoNamesPoiSettings();
      const savedMbtilesLabels = saved?.['mbtilesLabelsVisibleBySource'];
      if (savedMbtilesLabels && typeof savedMbtilesLabels === 'object' && !Array.isArray(savedMbtilesLabels)) {
        this.mbtilesLabelsVisibleBySource.set(Object.fromEntries(Object.entries(savedMbtilesLabels).filter((entry): entry is [MapSourceId, boolean] =>
          ['online', 'offline', 'osmand', 'osmand-atlas', 'osmand-atlas-large', 'mapsforge', 'mapsforge-large'].includes(entry[0]) && typeof entry[1] === 'boolean')));
      }
      const savedOsmAndLabels = saved?.['osmAndLabelsVisibleBySource'];
      if (savedOsmAndLabels && typeof savedOsmAndLabels === 'object' && !Array.isArray(savedOsmAndLabels)) {
        this.osmAndLabelsVisibleBySource.set(Object.fromEntries(Object.entries(savedOsmAndLabels).filter((entry): entry is [MapSourceId, boolean] =>
          ['online', 'offline', 'osmand', 'osmand-atlas', 'osmand-atlas-large', 'mapsforge', 'mapsforge-large'].includes(entry[0]) && typeof entry[1] === 'boolean')));
      }
      this.restoreLabelVisibilityForMapSource(this.mapSource());
      const savedGpxTrackSettingsSections = saved?.['gpxTrackSettingsSections'];
      if (savedGpxTrackSettingsSections && typeof savedGpxTrackSettingsSections === 'object' && !Array.isArray(savedGpxTrackSettingsSections)) {
        const sections = savedGpxTrackSettingsSections as Record<string, unknown>;
        this.gpxTrackSettingsSections.set({
          favorites: typeof sections['favorites'] === 'boolean' ? sections['favorites'] : false,
          track: typeof sections['track'] === 'boolean' ? sections['track'] : false,
          arrows: typeof sections['arrows'] === 'boolean' ? sections['arrows'] : false
        });
      }
      const savedDisclosureStates = saved?.['disclosureStates'];
      if (savedDisclosureStates && typeof savedDisclosureStates === 'object' && !Array.isArray(savedDisclosureStates)) {
        this.disclosureStates = Object.fromEntries(Object.entries(savedDisclosureStates).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'));
        this.restoreDisclosureStates(savedDisclosureStates as Record<string, unknown>);
      }
      const savedSymbolSettings = saved?.['timeSliderSymbolSettings']
        && typeof saved['timeSliderSymbolSettings'] === 'object'
        && !Array.isArray(saved['timeSliderSymbolSettings'])
        ? saved['timeSliderSymbolSettings'] as Record<string, Partial<TimeSliderSymbolSettings>>
        : {};
      const restoredSymbolSettings = this.normalizeWalkingFigureSymbolSettings({
        ...this.readWalkingFigureSymbolSettings(),
        ...savedSymbolSettings
      });
      this.walkingFigureSymbolSettings.set(restoredSymbolSettings);
      this.saveSetting('timeSliderSymbolSettings', JSON.stringify(restoredSymbolSettings));
      if (!saved) return;
      const legacyCustomPois = Array.isArray(saved['customPois']) ? saved['customPois'] : [];
      if (legacyCustomPois.length > 0) {
        try {
          const migrated = [...this.customMapPois()];
          for (const entry of legacyCustomPois) {
            if (!entry || typeof entry !== 'object') continue;
            const poi = entry as Record<string, unknown>;
            const name = typeof poi['name'] === 'string' ? poi['name'].trim() : '';
            const featureClass = typeof poi['featureClass'] === 'string' ? poi['featureClass'] : '';
            const featureCode = typeof poi['featureCode'] === 'string' ? poi['featureCode'] : '';
            const latitude = Number(poi['latitude']), longitude = Number(poi['longitude']);
            if (!name || !/^[A-Z]$/.test(featureClass) || !/^[A-Z0-9]{1,10}$/.test(featureCode)
              || !Number.isFinite(latitude) || latitude < -90 || latitude > 90
              || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) continue;
            if (migrated.some(item => item.name === name && item.featureClass === featureClass
              && item.featureCode === featureCode && item.latitude === latitude && item.longitude === longitude)) continue;
            const stored = await this.desktop!.OfflineMap.addCustomGeoNamesPoi({ name, featureClass, featureCode, latitude, longitude });
            migrated.push({
              id: stored.id, name: stored.name, featureClass: stored.featureClass, featureCode: stored.featureCode,
              featureName: typeof poi['featureName'] === 'string' ? poi['featureName'] : featureCode,
              latitude: stored.latitude, longitude: stored.longitude
            });
          }
          this.customMapPois.set(migrated);
          this.updateCustomPoiMap();
          await this.desktop!.ProcessManager.setAppSettingsSection('mapWindow', { customPois: null });
        } catch (error) {
          console.warn('[POI] Could not migrate legacy custom POIs from app config:', error);
        }
      }
      const configuredOpacity = Number(saved['opacity']);
      if (Number.isFinite(configuredOpacity) && configuredOpacity >= 0 && configuredOpacity <= 100) {
        this.mapOpacity.set(configuredOpacity);
        this.saveSetting('opacity', configuredOpacity);
      }
      if (typeof saved['mapVisible'] === 'boolean') {
        this.mapVisible.set(saved['mapVisible']);
        this.saveSetting('mapVisible', saved['mapVisible']);
      }
      if (!Number.isFinite(configuredOpacity)) {
        this.persistLocationUiState({ opacity: this.mapOpacity(), mapVisible: this.mapVisible() });
      }
      this.applyMapOpacity();
      const configuredWaypoints = Array.isArray(saved['routeWaypoints']) ? saved['routeWaypoints'] : [];
      const restoredWaypoints = configuredWaypoints.flatMap((entry: unknown) => {
        if (!entry || typeof entry !== 'object') return [];
        const point = entry as Record<string, unknown>;
        const latitude = Number(point['latitude']), longitude = Number(point['longitude']);
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return [];
        return [{ latitude, longitude, active: point['active'] !== false, ...(typeof point['name'] === 'string' ? { name: point['name'] } : {}) }];
      });
      this.routeWaypoints.set(restoredWaypoints);
      this.updateRouteWaypointMarkers();
      // Custom POIs are restored from the shared POI database, never from app config.
      if (typeof saved['settingsOpen'] === 'boolean') this.settingsOpen.set(saved['settingsOpen']);
      if (typeof saved['timeSliderAnimationSectionOpen'] === 'boolean') {
        this.timeSliderAnimationSectionOpen.set(saved['timeSliderAnimationSectionOpen']);
        this.saveSetting('timeSliderAnimationSectionOpen', saved['timeSliderAnimationSectionOpen']);
      }
      if (saved['activeSettingsTab'] === 'offlineMaps' || saved['activeSettingsTab'] === 'hillshade') {
        this.activeSettingsTab.set('offlineMaps');
        this.offlineMapListMounted.set(true);
      } else if (typeof saved['activeSettingsTab'] === 'string' && ['location','fix','track','routing','poi','timeSlider','marker','view','render','cache','memory','download','errors'].includes(saved['activeSettingsTab'])) {
        this.activeSettingsTab.set(saved['activeSettingsTab'] as 'location' | 'fix' | 'track' | 'routing' | 'poi' | 'timeSlider' | 'marker' | 'view' | 'cache' | 'memory' | 'download' | 'errors');
      }
      if (typeof saved['renderVisualsEnabled'] === 'boolean') {
        this.renderVisualsEnabled.set(saved['renderVisualsEnabled']);
        window.dispatchEvent(new CustomEvent('lumascope-osmand-tile-visuals', { detail: { enabled: saved['renderVisualsEnabled'] } }));
      }
      if (typeof saved['scaleVisible'] === 'boolean') {
        this.scaleVisible.set(saved['scaleVisible']);
      }
      if (typeof saved['mapScaleOpacity'] === 'number' && Number.isFinite(saved['mapScaleOpacity'])) {
        this.mapScaleOpacity.set(Math.max(0, Math.min(100, Math.round(saved['mapScaleOpacity']))));
      }
      if (typeof saved['crosshairOpacity'] === 'number' && Number.isFinite(saved['crosshairOpacity'])) {
        this.crosshairOpacity.set(Math.max(0, Math.min(100, Math.round(saved['crosshairOpacity']))));
      }
      this.applyScaleVisibility();
      if (typeof saved['mapBoundsVisible'] === 'boolean') {
        this.mapBoundsVisible.set(saved['mapBoundsVisible']);
        this.applyMapBoundsVisibility();
      }
      if (typeof saved['fixLocationEnabled'] === 'boolean') {
        this.fixLocationEnabled.set(saved['fixLocationEnabled']);
      }
      if (typeof saved['useOnlineReverseGeocoding'] === 'boolean') {
        this.useOnlineReverseGeocoding.set(saved['useOnlineReverseGeocoding']);
      }
      if (typeof saved['opacitySectionOpen'] === 'boolean') this.opacitySectionOpen.set(saved['opacitySectionOpen']);
      if (typeof saved['renderSectionOpen'] === 'boolean') this.renderSectionOpen.set(saved['renderSectionOpen']);
      if (typeof saved['markerSectionOpen'] === 'boolean') this.markerSectionOpen.set(saved['markerSectionOpen']);
      }).catch(error => console.warn('[Location] Could not restore window UI state:', error))
      : Promise.resolve();
    window.addEventListener('lumascope-osmand-tile-status', this.onOsmAndTileStatus);
    window.addEventListener('lumascope-mapsforge-tile-error', this.onMapsforgeTileError);
    window.addEventListener('lumascope-map-display-ready', this.onMapDisplayReady);
    window.addEventListener('lumascope-hillshade-tile-status', this.onHillshadeTileStatus);
    if (this.desktop) {
      registerOsmAndHillshadeTileProtocol(this.desktop, () => this.hillshadeDatabases());
      void this.desktop.OsmAndAtlas.getHillshadeDatabases().then(databases => {
        this.hillshadeDatabases.set(databases);
         this.updateHillshadePresetFromSelection(databases);
        this.applyHillshadeSettingsIfReady(true);
      }).catch(error => this.recordMapError('Hillshade databases', error instanceof Error ? error.message : String(error)));
    }
    document.documentElement.style.backgroundColor = 'transparent';
    document.body.style.backgroundColor = 'transparent';
    document.documentElement.style.colorScheme = this.themeService.current();
    this.applyAlwaysOnTop();
    this.currentImagePath = this.route.snapshot.queryParamMap.get('imagePath');
    this.currentFolderPath = this.route.snapshot.queryParamMap.get('folderPath');
    this.currentFolderRecursive = this.route.snapshot.queryParamMap.get('recursive') === 'true';
    if (this.fixLocationEnabled() && !this.coordinatesAvailable()) {
      void this.initializeFixLocationMap();
    }
    void this.refreshOsmAndTileCache();
    if (this.desktop) {
      this.osmAndStyleRestore = (async () => {
        try {
          // The native managers already read the shared osmand settings.
          // Restore only the UI display from that same config section; never
          // let a stale mapWindow/localStorage copy overwrite the resources path.
          const settings = await this.desktop!.ProcessManager.getAppSettings();
          const osmand = settings['osmand'] as Record<string, unknown> | undefined;
          const offlineFileEntries = Array.isArray((settings['offline'] as Record<string, unknown> | undefined)?.['paths'])
            ? (settings['offline'] as Record<string, unknown>)['paths'] as Array<{ type?: string; path?: string; enabled?: boolean; size?: number; name?: string; sourcePath?: string }>
            : [];
          const resourcesPath = offlineFileEntries.find(entry => entry.type === 'osmand-resources')?.path ?? '';
          this.osmAndResourcesPath.set(resourcesPath);

          const themeFolder = offlineFileEntries.find(entry => entry.type === 'mapsforge-theme-folder')?.path ?? '';
          const savedThemePath = offlineFileEntries.find(entry => entry.type === 'mapsforge-theme' && entry.enabled !== false)?.sourcePath ?? '';
          this.mapsforgeThemeFolder.set(themeFolder);
          if (themeFolder) {
            try {
              const themes = await this.desktop!.Mapsforge.scanThemes(themeFolder);
              this.mapsforgeThemes.set(themes);

              const selectedTheme = themes.find(theme => theme.path === savedThemePath) ?? null;
              const selectedPath = selectedTheme?.path ?? '';
              this.mapsforgeThemePath.set(selectedPath);
              if (selectedPath !== savedThemePath) {
                await this.desktop!.ProcessManager.setAppSettingsSection('mapsforge', { themeFolder, themePath: selectedPath });
              }
            } catch (error) {
              this.mapsforgeThemeError.set(error instanceof Error ? error.message : String(error));
            }
          }

          // The shared config remains the source of truth, but OsmAnd's
          // rendering resources and native managers are initialized only when
          // an OsmAnd renderer is actually selected.
          const configuredStyle = typeof osmand?.['renderingStyle'] === 'string'
            ? osmand['renderingStyle'] as string : 'default.render.xml';
          this.osmAndStyle.set(configuredStyle);
          if (this.mapSource() === 'osmand' || this.isOsmAndAtlasSource()) {
            const styles = await this.desktop!.OsmAndAtlas.getRenderingStyles();
            const selectedStyle = styles.find(style => style.fileName === configuredStyle)
              ?? styles.find(style => style.fileName === 'default.render.xml')
              ?? styles[0];
            console.info('[OsmAnd Atlas][style-trace] UI restore', {
              configStyle: configuredStyle,
              availableStyles: styles.map(style => style.fileName),
              selectedStyle: selectedStyle?.fileName ?? null
            });
            this.osmAndStyles.set(styles.map(style => ({
              ...style, selected: !!selectedStyle && style.fileName === selectedStyle.fileName
            })));
            if (selectedStyle) {
              this.osmAndStyle.set(selectedStyle.fileName);
              await Promise.all([
                this.desktop!.OsmAndAtlas.setRenderingStyle(selectedStyle.fileName),
                this.desktop!.OsmAnd.setRenderingStyle(selectedStyle.fileName)
              ]);
            }
          }
          this.osmAndResourcesError.set('');
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.osmAndResourcesError.set(message);
          this.recordMapError('OsmAnd resources folder', message);
          console.error('Could not restore shared OsmAnd resources/style settings:', error);
        }
      })();
    }
    void this.desktop?.ProcessManager.getAppSettings().then(settings => {
      const offline = settings['offline'] as Record<string, unknown> | undefined;
      const saved = offline?.['updateSources'];
      const valid = Array.isArray(saved) ? saved.filter((entry): entry is { url: string; fileType: 'obf' | 'mbtiles' | 'mapsforge' | 'android' | 'others'; useForUpdates: boolean } =>
        !!entry && typeof entry === 'object'
        && typeof (entry as { url?: unknown }).url === 'string'
        && ['obf', 'mbtiles', 'mapsforge', 'android', 'others'].includes(String((entry as { fileType?: unknown }).fileType))
        && typeof (entry as { useForUpdates?: unknown }).useForUpdates === 'boolean'
      ) : [];
      this.downloadSources.set(valid);
    }).catch(error => console.error('Could not load download source settings:', error));
    void this.desktop?.OfflineMap.getMaps().then(async maps => {
      const mapsWithMetadata = this.mapSource() === 'osmand' || this.isOsmAndAtlasSource()
        ? await this.enrichObfMetadata(maps) : maps;
      this.offlineMaps.set(mapsWithMetadata);
      this.offlineMapsLoaded.set(true);
      this.applyMapBoundsVisibility();

      if ((this.isMapsforgeSource() || this.isGarminImgSource()) && this.currentLatitude !== null && this.currentLongitude !== null) {
        this.mapSourceGeneration++;
        this.mapInitialization = null;
        this.offlineRenderer?.remove();
        this.offlineRenderer = null;
        void this.initialize(this.currentLatitude, this.currentLongitude);
      }
      // Preset is always derived from the current enabled-file selection.
      this.offlineMapPreset.set(this.getOfflineMapPresetForMaps(maps) ?? 'custom');
      // An offline source without any compatible loaded MBTiles cannot be used.
      // Restore the online source instead of leaving the selector on an empty map.
      if (!maps.some(map => map.enabled && (map.type === 'mbtiles' || !map.type)) && this.mapSource() === 'offline') this.changeMapSource('online');
    }).catch(error => console.error('Could not read offline map list:', error));
    const bearingParameter = this.route.snapshot.queryParamMap.get('bearing');
    const initialBearing = bearingParameter === null ? NaN : Number(bearingParameter);
    this.bearing.set(Number.isFinite(initialBearing) && initialBearing >= 0 && initialBearing < 360 ? initialBearing : null);
    const latitudeParameter = this.route.snapshot.queryParamMap.get('lat');
    const longitudeParameter = this.route.snapshot.queryParamMap.get('lon');
    const latitude = latitudeParameter === null ? NaN : Number(latitudeParameter);
    const longitude = longitudeParameter === null ? NaN : Number(longitudeParameter);
    if (Number.isFinite(latitude) && Number.isFinite(longitude)
      && latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180) {
      this.coordinatesAvailable.set(true);
      this.currentImageHasGps.set(true);
      this.currentLatitude = latitude; this.currentLongitude = longitude;
      this.coordinateLabel.set(this.formatCoordinates(latitude, longitude));
      this.photoCoordinateLabel.set(this.formatCoordinates(latitude, longitude).replace(/^Coordinates: /, 'Photo: '));
      this.locationAddress.set('');
      void this.initialize(latitude, longitude);
    } else {
      const savedLatitude = Number(this.readSetting('lastLatitude', ''));
      const savedLongitude = Number(this.readSetting('lastLongitude', ''));
      const hasSavedPosition = Number.isFinite(savedLatitude) && Number.isFinite(savedLongitude)
        && savedLatitude >= -90 && savedLatitude <= 90
        && savedLongitude >= -180 && savedLongitude <= 180;
      if (hasSavedPosition) {
        this.currentLatitude = savedLatitude;
        this.currentLongitude = savedLongitude;
        this.coordinatesAvailable.set(true);
        this.coordinateLabel.set(this.formatCoordinates(savedLatitude, savedLongitude));
        this.photoCoordinateLabel.set(this.formatCoordinates(savedLatitude, savedLongitude).replace(/^Coordinates: /, 'Photo: '));
        this.locationAddress.set('');
        void this.initialize(savedLatitude, savedLongitude);
      } else {
        this.locationAddress.set('');
        void this.initialize(48.2082, 16.3738);
      }
    }
    const applyLocation = (location: { latitude: number | null; longitude: number | null; bearing?: number | null; imagePath?: string | null; folderPath?: string | null; recursive?: boolean }): void => {
      const previousImagePath = this.currentImagePath;
      const previousFolderPath = this.currentFolderPath;
      const previousFolderRecursive = this.currentFolderRecursive;
      this.currentImagePath = location.imagePath ?? null;
      this.currentFolderPath = location.folderPath ?? null;
      this.currentFolderRecursive = location.recursive === true;
      if (this.currentFolderPath) {
        this.markerSourceFolder.set(this.currentFolderPath);
        if (previousFolderPath?.toLowerCase() !== this.currentFolderPath.toLowerCase() || previousFolderRecursive !== this.currentFolderRecursive) void this.validateCurrentPhotoDatabase(this.currentFolderPath);
      } else {
        this.photoDatabaseCheckGeneration++;
        this.photoDatabaseReady.set(false);
        this.photoDatabaseCheckBusy.set(false);
        this.photoDatabaseMessage.set('Select an image folder to verify its photo database.');
      }
      this.currentImageHasGps.set(Number.isFinite(location.latitude) && Number.isFinite(location.longitude)
        && location.latitude! >= -90 && location.latitude! <= 90
        && location.longitude! >= -180 && location.longitude! <= 180);
      void this.loadCurrentImagePreview(this.currentImagePath);
      this.updateCurrentMarkerPhotoPreview();
      this.applyCurrentPhotoVisibility();
      if (this.directoryMarkersEnabled() && (previousImagePath?.toLowerCase() !== this.currentImagePath?.toLowerCase() || previousFolderPath?.toLowerCase() !== this.currentFolderPath?.toLowerCase() || previousFolderRecursive !== this.currentFolderRecursive)) void this.scanDirectoryMarkers();
      const nextLatitude = location.latitude;
      const nextLongitude = location.longitude;
      if (!Number.isFinite(nextLatitude) || !Number.isFinite(nextLongitude)
        || nextLatitude! < -90 || nextLatitude! > 90 || nextLongitude! < -180 || nextLongitude! > 180) {
        // A photo without GPS must not cancel an in-flight map initialization.
        // Keep the last valid map position so the Track tab and its GPX overlays
        // remain available while the cache is still processing the current folder.
        this.coordinatesAvailable.set(false);
        this.currentImageHasGps.set(false);
        this.photoCoordinateLabel.set('Photo: GPS coordinates unavailable');
        this.photoGpsCoordinates.set('Photo GPS position unavailable');
        this.photoAddress.set('');
        this.photoAddressParts.set([]);
      this.photoOnlineAddressParts.set([]);
        this.photoAddressComments.set([]);
        this.coordinateLabel.set('GPS coordinates unavailable');
        this.locationAddress.set('');
        this.offlineRenderer?.setCurrentOpacity(0);
        if (!this.offlineRenderer && !this.mapInitialization) {
          const savedLatitude = Number(this.readSetting('lastLatitude', '48.2082'));
          const savedLongitude = Number(this.readSetting('lastLongitude', '16.3738'));
          const latitude = Number.isFinite(savedLatitude) && savedLatitude >= -90 && savedLatitude <= 90 ? savedLatitude : 48.2082;
          const longitude = Number.isFinite(savedLongitude) && savedLongitude >= -180 && savedLongitude <= 180 ? savedLongitude : 16.3738;
          void this.initialize(latitude, longitude);
        }
        return;
      }
      this.currentLatitude = nextLatitude!;
      this.currentLongitude = nextLongitude!;
      this.coordinatesAvailable.set(true);
      this.saveSetting('lastLatitude', nextLatitude!);
      this.saveSetting('lastLongitude', nextLongitude!);
      this.coordinateLabel.set(this.formatCoordinates(nextLatitude!, nextLongitude!));
      this.photoCoordinateLabel.set(this.formatCoordinates(nextLatitude!, nextLongitude!).replace(/^Coordinates: /, 'Photo: '));
      this.photoGpsCoordinates.set(formatManualGpsPosition(nextLatitude!, nextLongitude!));
      this.photoAddress.set('');
      this.photoAddressParts.set([]);
      this.photoOnlineAddressParts.set([]);
      this.photoAddressComments.set([]);
      this.locationAddress.set('');
      this.bearing.set(typeof location.bearing === 'number' && Number.isFinite(location.bearing) ? location.bearing : null);
      if (this.mapSource() === 'offline' || this.mapSource() === 'osmand' || this.isOsmAndAtlasSource() || this.isMapsforgeSource() || this.isGarminImgSource()) {
        // Re-evaluate geographic coverage when the active renderer requires it.
        void this.initialize(nextLatitude!, nextLongitude!);
      } else if (this.offlineRenderer) {
        this.updateCurrentMapLocation(nextLatitude!, nextLongitude!);
        this.centerMapAt(nextLatitude!, nextLongitude!);
      } else if (!this.offlineRenderer) {
        void this.initialize(nextLatitude!, nextLongitude!);
      }
    };
    this.unsubscribeLocation = this.desktop?.MapWindow.onLocationChanged(location => {
      this.locationUpdateVersion++;
      applyLocation(location);
    }) ?? null;

    // The initial open event can arrive before this window subscribes. Read the
    // main-process snapshot after registering the listener to close that race.
    const initialLocationVersion = this.locationUpdateVersion;
    void this.desktop?.MapWindow.getLocation().then(location => {
      if (this.locationUpdateVersion === initialLocationVersion) applyLocation(location);
    }).catch(error => console.error('Could not retrieve initial map location:', error));
  }

  private readonly onTableDisclosureToggle = (event: Event): void => {
    const disclosure = event.target;
    if (disclosure instanceof HTMLDetailsElement && disclosure.open) this.scheduleVisibleTableAutofit();
  };

  ngOnDestroy(): void {
    window.removeEventListener('storage', this.onGalleryDetailFontSizeStorage);
    window.removeEventListener('resize', this.onHorizontalScrollDiagnosticResize);
    this.elementRef.nativeElement.removeEventListener('scroll', this.onHorizontalScrollDiagnosticResize, true);
    this.horizontalScrollDiagnosticObserver?.disconnect();
    this.horizontalScrollDiagnosticObserver = null;
    if (this.horizontalScrollDiagnosticFrame !== null) {
      window.cancelAnimationFrame(this.horizontalScrollDiagnosticFrame);
      this.horizontalScrollDiagnosticFrame = null;
    }
    document.removeEventListener('toggle', this.onTableDisclosureToggle, true);
    if (this.tableAutofitFrame !== null) {
      window.cancelAnimationFrame(this.tableAutofitFrame);
      this.tableAutofitFrame = null;
    }
    window.removeEventListener('lumascope-geonames-poi-icon-picker', this.onGeoNamesPoiIconPicker);
    window.removeEventListener('lumascope-pocketnavigation-poi-icon-picker', this.onPocketNavigationPoiIconPicker);
    window.removeEventListener('lumascope-exclude-imported-poi', this.onExcludeImportedPoi);
    document.removeEventListener('toggle', this.onDisclosureStateToggle, true);
    this.offlineRenderStatusUnsubscribe?.();
    this.offlineRenderStatusUnsubscribe = null;
    this.favoriteLocationsUnsubscribe?.();
    this.favoriteLocationsUnsubscribe = null;
    this.stopTimeSliderAnimation();
    window.removeEventListener('lumascope-osmand-tile-status', this.onOsmAndTileStatus);
    window.removeEventListener('lumascope-mapsforge-tile-error', this.onMapsforgeTileError);
    window.removeEventListener('lumascope-map-display-ready', this.onMapDisplayReady);
    window.removeEventListener('lumascope-hillshade-tile-status', this.onHillshadeTileStatus);
    this.clearRenderDisplayFallback();
    if (this.mapLoadingTimer !== null) {
      clearTimeout(this.mapLoadingTimer);
      this.mapLoadingTimer = null;
    }
    this.renderInitStatus.set('');
    // Save the live camera value before destroying either map implementation.
    // This also covers closing the separate Location window or the overlay
    // while a zoom animation is still in progress.
    this.persistZoom(this.offlineRenderer?.map.getZoom() ?? this.zoomLevel());
    this.persistLocationUiState({
      settingsOpen: this.settingsOpen(),
      activeSettingsTab: this.activeSettingsTab(),
      timeSliderAnimationSectionOpen: this.timeSliderAnimationSectionOpen(),
      renderVisualsEnabled: this.renderVisualsEnabled(),
      opacitySectionOpen: this.opacitySectionOpen(),
      renderSectionOpen: this.renderSectionOpen(),
      markerSectionOpen: this.markerSectionOpen()
    });
    this.mapSourceGeneration++;
    this.mapInitialization = null;
    setMapsforgeTileProtocolActive(false);
    setGarminImgTileProtocolActive(false);
    if (this.garminImgWorkerOpened) {
      this.garminImgWorkerOpened = false;
      void this.desktop?.GarminImg.close().catch(error => console.warn('Could not close Garmin IMG renderer:', error));
    }
    if (this.mapsforgeWorkerOpened) {
      this.mapsforgeWorkerOpened = false;
      void this.desktop?.Mapsforge.close().catch(error => console.warn('Could not close Mapsforge renderer:', error));
    }
    this.unsubscribeLocation?.();
    this.markerScanGeneration++;
    if (this.markerViewportRefreshTimer !== null) window.clearTimeout(this.markerViewportRefreshTimer);
    this.markerViewportRefreshTimer = null;
    if (this.gpxDatabaseViewportRefreshTimer !== null) window.clearTimeout(this.gpxDatabaseViewportRefreshTimer);
    this.gpxDatabaseViewportRefreshTimer = null;
    this.clearDirectoryMarkers();
    window.removeEventListener('resize', this.onResize);
    this.offlineRenderer?.remove(); this.offlineRenderer = null;
    // The Atlas helper may have been retained while Mapsforge was active.
    // Always stop it when the Location window closes, not only when Atlas is
    // the currently selected source.
    void (async () => {
      try {
        await this.desktop?.OsmAndAtlas.cancelRendering();
        await this.desktop?.OsmAndAtlas.shutdown();
      } catch (error) {
        console.warn('Could not stop OsmAnd Atlas helpers:', error);
      }
    })();
    if (this.mapSource() === 'osmand') void this.desktop?.OsmAnd.shutdown().catch(error => console.warn('Could not stop OsmAnd helpers:', error));
  }

  private readonly onResize = (): void => { this.offlineRenderer?.resize(); };

  private beginMapLoading(source: 'online' | 'offline'): void {
    if (this.mapLoadingTimer !== null) clearTimeout(this.mapLoadingTimer);
    this.renderInitStatus.set('Loading map…');
    this.mapLoadingTimer = setTimeout(() => {
      this.mapLoadingTimer = null;
      if (this.mapSource() === source && this.renderInitStatus()) {
        this.renderInitStatus.set('Still loading map…');
      }
    }, 6000);
  }

  private finishMapLoading(source: 'online' | 'offline'): void {
    if (this.mapLoadingTimer !== null) {
      clearTimeout(this.mapLoadingTimer);
      this.mapLoadingTimer = null;
    }
    if (this.mapSource() === source) {
      this.renderInitStatus.set('');
      this.applyScaleVisibility();
    }
  }

  protected readonly openTableRowWindowsContextMenu = async (event: MouseEvent, path: string): Promise<void> => {
    if (!path?.trim() || path.startsWith('memory:') || !this.desktop) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      await this.desktop.ProcessManager.showWindowsContextMenu(path, event.screenX, event.screenY);
    } catch (error) {
      console.warn('[WindowsShellContextMenu] Could not open table-row context menu:', error);
    }
  };

  protected readonly copyFilePath = async (path: string): Promise<void> => {
    if (!path) return;
    try { await navigator.clipboard.writeText(path); }
    catch (error) { console.error('Failed to copy file path', error); }
  };

  protected readonly setUseOnlineReverseGeocoding = (enabled: boolean): void => {
    this.useOnlineReverseGeocoding.set(enabled);
    this.persistLocationUiState({ useOnlineReverseGeocoding: enabled });
    if (!enabled) {
      this.photoOnlineAddressParts.set([]);
      this.crosshairOnlineAddressParts.set([]);
      this.photoAddress.set(this.photoAddress().split(/\r?\n/).filter(line => !line.startsWith('Online: ')).join('\n'));
      this.crosshairAddress.set(this.crosshairAddress().split(/\r?\n/).filter(line => !line.startsWith('Online: ')).join('\n'));
    }
  };

  protected readonly setFixLocationEnabled = (enabled: boolean): void => {
    this.fixLocationEnabled.set(enabled);
    this.persistLocationUiState({ fixLocationEnabled: enabled });
    this.gpsSaveStatus.set('');
    if (!enabled) return;
    if (!this.offlineRenderer) void this.initialize(48.2082, 16.3738);
  };

  private async initializeFixLocationMap(): Promise<void> {
    if (!this.fixLocationEnabled() || this.offlineRenderer || !this.currentImagePath) return;
    this.mapSourceGeneration++;
    this.mapInitialization = null;
    this.renderInitStatus.set('Loading map for location fixing…');
    try {
      await this.initialize(48.2082, 16.3738);
      if (this.fixLocationEnabled()) {
        this.onResize();
        this.renderInitStatus.set('');
        if (!this.offlineRenderer) {
          this.gpsSaveStatus.set(this.mapDisplayNotice() || 'The selected map source could not be initialized for location fixing.');
        }
      }
    } catch (error) {
      this.renderInitStatus.set('');
      this.gpsSaveStatus.set(error instanceof Error ? error.message : String(error));
    }
  }

  private async loadCurrentImagePreview(imagePath: string | null): Promise<void> {
    const generation = ++this.imagePreviewGeneration;
    this.currentImagePreview.set(null);
    this.currentImageName.set(imagePath ? imagePath.split(/[\\/]/).pop() ?? imagePath : '');
    if (!imagePath || !this.desktop) return;
    try {
      const preview = await this.desktop.MapWindow.getImagePreview(imagePath);
      if (generation === this.imagePreviewGeneration && imagePath === this.currentImagePath) {
        this.currentImagePreview.set(preview);
      }
    } catch (error) {
      if (generation === this.imagePreviewGeneration) {
        console.warn('[Location] Could not load the current photo preview:', error);
      }
    }
  }

  protected readonly formatAutoFixCount = (value: number): string => formatNumber(value);

  protected readonly setAutoFixMaxDifference = (value: string): void => {
    this.autoFixMaxDifferenceMinutes.set(value.trim() === '' ? 0 : Number(value));
  };

  protected readonly abortAutomaticLocationFix = (): void => {
    const operationId = this.activeAutoFixOperationId;
    if (!operationId || !this.desktop) return;
    this.autoFixStatus.set('Aborting…');
    this.desktop.Exif.cancelFixFolderLocations(operationId);
  };

  protected readonly fixLocationAutomatic = async (): Promise<void> => {
    if (!this.desktop || this.autoFixBusy()) return;
    this.autoFixBusy.set(true);
    this.autoFixStatus.set('Selecting photo folder…');
    try {
      let initialFolder: string | undefined;
      if (this.currentImagePath) {
        try { initialFolder = await this.desktop.FileSystem.dirname(this.currentImagePath); }
        catch (error) { console.warn('[Location] Could not determine the current photo folder:', error); }
      }
      const selection = await this.desktop.Dialogs.openFolder(initialFolder);
      if (!selection.success || !selection.data) {
        this.autoFixStatus.set('');
        return;
      }
      const checkOnly = this.autoFixCheckOnly();
      this.autoFixReport.set([]);
      this.autoFixProgress.set({ scanned: 0, total: 0, withGps: 0, withoutGps: 0, matched: 0, currentFolder: '.' });
      this.autoFixStatus.set(checkOnly ? 'Checking photos against the GPX database…' : 'Fixing missing GPS information… Please wait.');
      const maxDifferenceMinutes = this.autoFixMaxDifferenceMinutes();
      if (!Number.isFinite(maxDifferenceMinutes) || maxDifferenceMinutes < 0 || maxDifferenceMinutes > 1440) {
        throw new Error('Maximum time difference must be between 0 and 1440 minutes.');
      }
      const operationId = Date.now().toString(36) + '-' + (++this.autoFixOperationSequence).toString(36);
      this.activeAutoFixOperationId = operationId;
      this.autoFixOperationActive.set(true);
      this.autoFixProgress.set({ scanned: 0, total: 0, withGps: 0, withoutGps: 0, matched: 0, currentFolder: '.' });
      const unsubscribeProgress = this.desktop.Exif.onFixFolderLocationsProgress(progress => {
        this.autoFixProgress.set({ scanned: progress.scanned, total: progress.total, withGps: progress.withGps, withoutGps: progress.withoutGps, matched: progress.matched, currentFolder: progress.currentFolder });
        this.autoFixReport.set(this.createAutoFixLiveReport(progress, checkOnly));
        if (checkOnly) {
          this.autoFixStatus.set('Checking photos against the GPX database… '
            + this.formatAutoFixCount(progress.scanned) + ' / ' + this.formatAutoFixCount(progress.total) + ' photos checked');
        } else {
          this.autoFixStatus.set('Fixing missing GPS information… '
            + this.formatAutoFixCount(progress.scanned) + ' / ' + this.formatAutoFixCount(progress.total) + ' photos processed');
        }
      });
      const response = await this.desktop.Exif.fixFolderLocations(selection.data, checkOnly, maxDifferenceMinutes * 60, operationId, this.favoriteGpxDatabaseKeys())
        .finally(() => {
          unsubscribeProgress();
          if (this.activeAutoFixOperationId === operationId) this.activeAutoFixOperationId = null;
          this.autoFixOperationActive.set(false);
        });
      if (!response.success) throw new Error(response.errorMessage || 'Automatic GPS correction failed.');
      const result = response.data;
      if (result.aborted) this.autoFixStatus.set('Aborted after ' + this.formatAutoFixCount(result.scanned) + ' photos.');
      const elapsedSeconds = result.elapsedMilliseconds / 1000;
      const roundedElapsedSeconds = Math.round(elapsedSeconds);
      const elapsedText = elapsedSeconds < 60
        ? elapsedSeconds.toFixed(1) + ' s'
        : Math.floor(roundedElapsedSeconds / 60).toString() + ' min ' + (roundedElapsedSeconds % 60).toString() + ' s';
      const deviationStats = result.minDeviationSeconds === null
        ? 'n/a'
        : result.minDeviationSeconds.toFixed(1) + ' / ' + result.meanDeviationSeconds!.toFixed(1) + ' / ' + result.maxDeviationSeconds!.toFixed(1) + ' s';
      if (!result.aborted) this.autoFixStatus.set('');
      this.autoFixReport.set([
        { label: 'Selected start folder', value: result.rootFolder },
        { label: 'Folders scanned (including subfolders)', value: this.formatAutoFixCount(result.totalFoldersProcessed) },
        { label: 'All files scanned (photos and non-photos)', value: this.formatAutoFixCount(result.totalFilesProcessed) },
        { label: 'Photo files checked', value: this.formatAutoFixCount(result.scanned) },
        { label: 'Cache databases searched', value: result.databaseKeys.join(', ') || '—' },
        { label: 'GPX timestamp range (all imported files)', value: this.formatAutoFixTimestampRange(result.gpxFromTimestamp, result.gpxToTimestamp) },
        { label: 'Photo timestamp range (photos scanned)', value: this.formatAutoFixTimestampRange(result.photoFromTimestamp, result.photoToTimestamp) },
        { label: 'Runtime', value: elapsedText },
        { label: 'Result', value: result.aborted ? 'Aborted — partial results' : checkOnly ? 'Check only — no files changed' : 'GPS correction completed' },
        { label: 'Photos whose files already contain GPS coordinates', value: this.formatAutoFixCount(result.withGps) },
        { label: 'Photos missing GPS coordinates', value: this.formatAutoFixCount(result.withoutGps) },
        { label: 'Photos matched to GPX within the time limit', value: this.formatAutoFixCount(result.matched) },
        { label: 'Photos with no usable GPX match', value: this.formatAutoFixCount(result.unmatched) },
        { label: 'Photos with a GPX match rejected by the time limit', value: this.formatAutoFixCount(result.ignoredTooFar) },
        { label: 'Time deviation of GPX candidates (min / mean / max)', value: deviationStats },
        ...(!checkOnly ? [{ label: 'Photos updated', value: this.formatAutoFixCount(result.updated) }] : []),
        ...(result.errors ? [{ label: 'Errors', value: this.formatAutoFixCount(result.errors) }] : [])
      ]);
    } catch (error) {
      this.autoFixStatus.set(error instanceof Error ? error.message : String(error));
    } finally {
      this.autoFixBusy.set(false);
    }
  };


  private currentMapCenter(): { lat: number; lng: number } | null {
    const center = this.offlineRenderer?.map.getCenter() ?? null;
    return center && Number.isFinite(center.lat) && Number.isFinite(center.lng) ? center : null;
  }

  private updateCrosshairCoordinates(): void {
    const center = this.currentMapCenter();
    this.crosshairPosition.set(center);
    this.crosshairCoordinates.set(center ? formatManualGpsPosition(center.lat, center.lng) : '—');
    if (center) this.crosshairCoordinateInput.set(`${center.lat.toFixed(6)}, ${center.lng.toFixed(6)}`);
  }

  protected readonly offlineAddressSecondaryText = (result: import('internal-api').OsmAndAddressSearchResult): string => {
    const categoryTerms = new Set([result.category, result.subcategory]
      .map(value => value?.trim().toLocaleLowerCase())
      .filter((value): value is string => !!value));
    return (result.secondary_text ?? '')
      .split(/\s*[•·|]\s*/)
      .filter(part => part && !categoryTerms.has(part.trim().toLocaleLowerCase()))
      .join(' · ');
  };

  protected readonly offlineAddressDistance = (result: import('internal-api').OsmAndAddressSearchResult): string => {
    const center = this.crosshairPosition();
    if (!center || !Number.isFinite(result.latitude) || !Number.isFinite(result.longitude)) return '—';
    const toRadians = (degrees: number): number => degrees * Math.PI / 180;
    const latitudeDelta = toRadians(result.latitude - center.lat);
    const longitudeDelta = toRadians(result.longitude - center.lng);
    const a = Math.sin(latitudeDelta / 2) ** 2
      + Math.cos(toRadians(center.lat)) * Math.cos(toRadians(result.latitude))
      * Math.sin(longitudeDelta / 2) ** 2;
    const distanceMeters = 6371008.8 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return distanceMeters < 1000
      ? `${Math.round(distanceMeters)} m`
      : `${new Intl.NumberFormat('en', { maximumFractionDigits: 1 }).format(distanceMeters / 1000)} km`;
  };

  protected readonly offlineAddressBearing = (result: import('internal-api').OsmAndAddressSearchResult): number | null => {
    const center = this.crosshairPosition();
    if (!center || !Number.isFinite(result.latitude) || !Number.isFinite(result.longitude)) return null;
    const toRadians = (degrees: number): number => degrees * Math.PI / 180;
    const latitude1 = toRadians(center.lat);
    const latitude2 = toRadians(result.latitude);
    const longitudeDelta = toRadians(result.longitude - center.lng);
    const y = Math.sin(longitudeDelta) * Math.cos(latitude2);
    const x = Math.cos(latitude1) * Math.sin(latitude2)
      - Math.sin(latitude1) * Math.cos(latitude2) * Math.cos(longitudeDelta);
    if (Math.abs(x) < 1e-12 && Math.abs(y) < 1e-12) return null;
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  };

  protected readonly offlineAddressBearingLabel = (result: import('internal-api').OsmAndAddressSearchResult): string => {
    const bearing = this.offlineAddressBearing(result);
    return bearing === null ? '—' : `${Math.round(bearing)}°`;
  };

  protected readonly goToCrosshairCoordinates = (): void => {
    const input = this.crosshairCoordinateInput().trim();
    const parts = input.includes(',') || input.includes(';')
      ? input.split(/[,;]/).map(value => value.trim()).filter(Boolean)
      : input.split(/\s+/).filter(Boolean);
    const parseCoordinate = (value: string, axis: 'latitude' | 'longitude'): number | null => {
      const match = value.match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*°?\s*([NSEW])?$/i);
      if (!match) return null;
      const number = Number(match[1]);
      if (!Number.isFinite(number)) return null;
      const hemisphere = match[2]?.toUpperCase();
      if (hemisphere && (axis === 'latitude' ? !'NS'.includes(hemisphere) : !'EW'.includes(hemisphere))) return null;
      const absolute = Math.abs(number);
      return hemisphere
        ? (hemisphere === 'S' || hemisphere === 'W' ? -absolute : absolute)
        : number;
    };
    if (parts.length !== 2) {
      this.crosshairCoordinateError.set('Enter latitude and longitude, e.g. 48.38513° N, 16.21005° E.');
      return;
    }
    const latitude = parseCoordinate(parts[0], 'latitude');
    const longitude = parseCoordinate(parts[1], 'longitude');
    if (latitude === null || longitude === null
      || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      this.crosshairCoordinateError.set('Enter valid coordinates (latitude −90…90 N/S, longitude −180…180 E/W).');
      return;
    }
    if (!this.offlineRenderer) {
      this.crosshairCoordinateError.set('The map is not ready.');
      return;
    }
    this.crosshairCoordinateError.set('');
    this.crosshairAddress.set('');
    this.crosshairAddressParts.set([]);
    this.crosshairOnlineAddressParts.set([]);
    this.crosshairAddressComments.set([]);
    this.centerMapAt(latitude, longitude);
    this.updateCrosshairCoordinates();
  };

  private centerMapAt(latitude: number, longitude: number): void {
    if (this.offlineRenderer) {
      // fitBounds() can leave MapLibre camera padding active. Clear it so
      // the geographic center matches the fixed crosshair position.
      this.offlineRenderer.map.easeTo({ center: [longitude, latitude], padding: 0 });
    }
  }

  protected readonly centerMapOnPhoto = (): void => {
    if (!this.coordinatesAvailable() || this.currentLatitude === null || this.currentLongitude === null) return;
    this.centerMapAt(this.currentLatitude, this.currentLongitude);
    this.updateCrosshairCoordinates();
  };

  private updatePhotoGpsPosition(latitude: number | null, longitude: number | null): void {
    const available = latitude !== null && longitude !== null && Number.isFinite(latitude) && Number.isFinite(longitude)
      && latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180;
    this.currentLatitude = available ? latitude : null;
    this.currentLongitude = available ? longitude : null;
    this.coordinatesAvailable.set(available);
    this.currentImageHasGps.set(available);
    if (!available) {
      this.coordinateLabel.set('GPS coordinates unavailable');
      this.photoCoordinateLabel.set('Photo: GPS coordinates unavailable');
      this.photoGpsCoordinates.set('Photo GPS position unavailable');
      this.locationAddress.set('');
      this.offlineRenderer?.setCurrentPhotoPreview(null);
      this.offlineRenderer?.setCurrentOpacity(0);
      return;
    }
    this.coordinateLabel.set(this.formatCoordinates(latitude!, longitude!));
    this.photoCoordinateLabel.set(this.formatCoordinates(latitude!, longitude!).replace(/^Coordinates: /, 'Photo: '));
    this.photoGpsCoordinates.set(formatManualGpsPosition(latitude!, longitude!));
    const markerOpacity = this.locationVisible() ? this.locationOpacity() / 100 : 0;
    if (this.offlineRenderer) {
      // updateCurrentLocation only moves an existing overlay; setCurrentLocation
      // also creates the marker when the previous image had no GPS position.
      this.offlineRenderer.setCurrentLocation(latitude!, longitude!, this.currentMarkerColor(), markerOpacity, this.currentMarkerShape());
      this.offlineRenderer.setCurrentPhotoPreview(this.coordinatesAvailable() ? this.currentImagePath : null, this.currentImagePath?.split(/[\\/]/).pop() ?? '');
    }
    this.applyCurrentPhotoVisibility();
    this.locationAddress.set('');
  }

  protected readonly refreshGpsPosition = async (showStatus = true): Promise<{ latitude: number | null; longitude: number | null } | null> => {
    if (!this.currentImagePath || !this.desktop || this.gpsRefreshBusy()) return null;
    this.gpsRefreshBusy.set(true);
    try {
      const result = await this.desktop.Exif.refreshGpsMetadata(this.currentImagePath);
      if (!result.success) throw new Error(('errorMessage' in result && result.errorMessage) || 'Could not read GPS metadata from the image file.');
      if (!result.data) throw new Error('Could not read GPS metadata from the image file.');
      this.updatePhotoGpsPosition(result.data.latitude, result.data.longitude);
      if (this.directoryMarkersEnabled()) void this.scanDirectoryMarkers();
      if (showStatus) this.gpsSaveStatus.set(result.data.latitude !== null && result.data.longitude !== null
        ? 'GPS position refreshed from file; database synchronized if needed.'
        : 'No GPS coordinates found in the image file; database synchronized and current marker cleared.');
      return result.data;
    } catch (error) {
      if (showStatus) this.gpsSaveStatus.set(error instanceof Error ? error.message : String(error));
      return null;
    } finally {
      this.gpsRefreshBusy.set(false);
    }
  };

  protected readonly removeGpsInfosFromFile = async (): Promise<void> => {
    if (!this.fixLocationEnabled() || !this.currentImagePath || !this.desktop || this.gpsSaveBusy() || this.gpsRefreshBusy()) return;
    const confirmed = window.confirm(
      'Remove all GPS location information from this image file and its LumaScope database record?\n\n' +
      'The image location marker will also be disabled. This cannot be undone.'
    );
    if (!confirmed) return;

    this.gpsSaveBusy.set(true);
    this.gpsSaveStatus.set('');
    try {
      const result = await this.desktop.Exif.removeGpsMetadata(this.currentImagePath);
      if (!result.success) throw new Error(('errorMessage' in result && result.errorMessage) || 'Could not remove GPS information from the image file.');
      this.updatePhotoGpsPosition(null, null);
      if (this.directoryMarkersEnabled()) void this.scanDirectoryMarkers();
      this.gpsSaveStatus.set('GPS information removed from the image file and database. The image location marker is disabled.');
    } catch (error) {
      this.gpsSaveStatus.set(error instanceof Error ? error.message : String(error));
    } finally {
      this.gpsSaveBusy.set(false);
    }
  };

  protected readonly canSaveGpsPosition = (): boolean => !!this.currentImagePath && !!this.offlineRenderer && !!this.desktop;

  protected readonly saveGpsPosition = async (): Promise<void> => {
    if (!this.fixLocationEnabled() || !this.currentImagePath || !this.offlineRenderer || !this.desktop || this.gpsSaveBusy()) return;
    const center = this.currentMapCenter();
    if (!center) return;
    this.updateCrosshairCoordinates();

    if (this.coordinatesAvailable()) {
      const hasExistingPosition = this.currentLatitude !== null && this.currentLongitude !== null
        && Number.isFinite(this.currentLatitude) && Number.isFinite(this.currentLongitude);
      const oldPosition = hasExistingPosition
        ? formatManualGpsPosition(this.currentLatitude!, this.currentLongitude!)
        : 'Existing photo location unavailable';
      const newPosition = formatManualGpsPosition(center.lat, center.lng);
      let positionComparison = 'POSITION COMPARISON: Could not determine the difference.';
      if (hasExistingPosition) {
        const distanceMeters = calculateGpsDistanceMeters(this.currentLatitude!, this.currentLongitude!, center.lat, center.lng);
        positionComparison = distanceMeters <= 0.01
          ? 'POSITION COMPARISON: SAME POSITION (within 1 cm).'
          : 'POSITION COMPARISON: DIFFERENT POSITIONS — approximately ' + distanceMeters.toFixed(2) + ' m apart.';
      }
      const confirmed = window.confirm(
        'This image already contains GPS information.\n\n' +
        positionComparison + '\n\n' +
        'NEW POSITION — Red crosshair:\n' + newPosition + '\n\n' +
        'EXISTING POSITION — Location marker:\n' + oldPosition + '\n\n' +
        'Updating the GPS information will replace the existing position. Continue?'
      );
      if (!confirmed) return;
    }

    this.gpsSaveBusy.set(true);
    this.gpsSaveStatus.set('');
    try {
      const result = await this.desktop.Exif.writeGpsPosition(this.currentImagePath, center.lat, center.lng);
      if (!result.success) throw new Error(result.errorMessage || 'Could not write GPS metadata to the image file.');
      const refreshed = await this.refreshGpsPosition(false);
      if (!refreshed || refreshed.latitude === null || refreshed.longitude === null) {
        throw new Error('The image was written, but its GPS position could not be verified from the file.');
      }
      const deviationMeters = calculateGpsDistanceMeters(center.lat, center.lng, refreshed.latitude, refreshed.longitude);
      const selectedText = formatManualGpsPosition(center.lat, center.lng);
      const storedText = formatManualGpsPosition(refreshed.latitude, refreshed.longitude);
      this.gpsSaveStatus.set(deviationMeters <= 0.01
        ? 'GPS position saved and verified. File position matches the crosshair (' + deviationMeters.toFixed(3) + ' m deviation).'
        : 'GPS position saved, but differs from the crosshair by ' + deviationMeters.toFixed(2) + ' m. Selected: ' + selectedText + ' | File: ' + storedText);
    } catch (error) {
      this.gpsSaveStatus.set(error instanceof Error ? error.message : String(error));
    } finally {
      this.gpsSaveBusy.set(false);
    }
  };

  protected readonly copyCoordinates = async (): Promise<void> => {
    const latitude = this.currentLatitude, longitude = this.currentLongitude;
    if (latitude === null || longitude === null) return;
    try { await navigator.clipboard.writeText(formatSystemGpsCoordinates(latitude, longitude)); }
    catch (error) { console.error('Failed to copy GPS coordinates', error); }
  };
  protected readonly showOfflineAddressHistory = (): void => {
    this.offlineAddressHistoryActiveIndex.set(-1);
    this.offlineAddressHistoryOpen.set(true);
  };
  protected readonly hideOfflineAddressHistory = (): void => {
    this.offlineAddressHistoryOpen.set(false);
    this.offlineAddressHistoryActiveIndex.set(-1);
  };
  protected readonly updateOfflineAddressQuery = (value: string): void => {
    this.offlineAddressQuery.set(value);
    this.offlineAddressHistoryActiveIndex.set(-1);
    this.offlineAddressHistoryOpen.set(true);
  };
  protected readonly handleOfflineAddressHistoryKeydown = (event: KeyboardEvent): void => {
    const suggestions = this.filteredOfflineAddressSearchHistory();
    if (event.key === 'Escape') {
      this.hideOfflineAddressHistory();
      return;
    }
    if (!suggestions.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.offlineAddressHistoryOpen.set(true);
      this.offlineAddressHistoryActiveIndex.update(index => (index + 1) % suggestions.length);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.offlineAddressHistoryOpen.set(true);
      this.offlineAddressHistoryActiveIndex.update(index => index <= 0 ? suggestions.length - 1 : index - 1);
      return;
    }
    if (event.key === 'Enter' && this.offlineAddressHistoryOpen() && this.offlineAddressHistoryActiveIndex() >= 0) {
      event.preventDefault();
      const query = suggestions[this.offlineAddressHistoryActiveIndex()];
      if (query) this.selectOfflineAddressHistory(query);
    }
  };
  protected readonly selectOfflineAddressHistory = (query: string): void => {
    this.offlineAddressQuery.set(query);
    this.hideOfflineAddressHistory();
    void this.searchOfflineAddresses();
  };
  private persistOfflineAddressSearchQuery(query: string): void {
    const normalized = query.trim().replace(/\s+/g, ' ');
    if (!normalized) return;
    const history = [normalized, ...this.offlineAddressSearchHistory().filter(item => item.toLocaleLowerCase() !== normalized.toLocaleLowerCase())].slice(0, 15);
    this.offlineAddressSearchHistory.set(history);
    this.configuration.updateSystemConfig({ offlineAddressSearchHistory: history });
  }
  protected readonly searchOfflineAddresses = async (): Promise<void> => {
    const query = this.offlineAddressQuery().trim();
    if (query.length < 2 || !this.desktop || this.offlineAddressSearchBusy()) return;
    this.offlineAddressHistoryOpen.set(false);
    this.persistOfflineAddressSearchQuery(query);
    this.offlineAddressSearchBusy.set(true);
    this.offlineAddressSearchError.set('');
    this.offlineAddressSearchResults.set([]);
    this.offlineAddressSelectedResult.set(null);
    this.offlineAddressReverseGeocodeText.set('');
    try {
      // Read the configured offline-file catalogue directly. Address lookup is
      // independent of the currently selected map renderer/source.
      const maps = await this.desktop.OfflineMap.getMaps();
      this.offlineMaps.set(maps);
      const activePaths = maps
        .filter(map => map.type === 'obf' && map.enabled && map.available && !!map.filePath)
        .map(map => map.filePath);
      if (!activePaths.length) throw new Error('No enabled and available OsmAnd OBF files are configured in Offline Files.');
      const searchQuery = query.replace(/[,;]+/g, ' ').replace(/\s+/g, ' ').trim();
      let results = await this.desktop.OsmAndAtlas.searchAddresses(activePaths, searchQuery, 0);

      // OsmAnd's native name matcher treats the complete query as one name.
      // When a comma separates a feature name from its locality, retry the
      // feature name alone if the combined query did not match anything.
      if (!results.length && /[,;]/.test(query)) {
        const featureQuery = query.split(/[,;]/, 1)[0].trim();
        if (featureQuery.length >= 2 && featureQuery.toLocaleLowerCase() !== searchQuery.toLocaleLowerCase()) {
          results = await this.desktop.OsmAndAtlas.searchAddresses(activePaths, featureQuery, 0);
        }
      }

      this.offlineAddressSearchResults.set(results);
      if (!results.length) this.offlineAddressSearchError.set('No matching address was found in the enabled OBF files.');
    } catch (error) {
      this.offlineAddressSearchError.set(error instanceof Error ? error.message : String(error));
    } finally {
      this.offlineAddressSearchBusy.set(false);
    }
  };
  protected readonly selectOfflineAddress = (result: import('internal-api').OsmAndAddressSearchResult): void => {
    if (!Number.isFinite(result.latitude) || !Number.isFinite(result.longitude)) return;
    this.offlineAddressSelectedResult.set(result);
    this.offlineAddressReverseGeocodeText.set('Reverse geocoding…');
    this.goToOfflineAddress(result);
    void this.reverseGeocodingManager.lookupBothReverseGeocoders(
      result.latitude, result.longitude, false, navigator.language || 'en'
    ).then(display => {
      if (this.offlineAddressSelectedResult() !== result) return;
      this.offlineAddressReverseGeocodeText.set(this.reverseGeocodeSourceText(display.text, 'Offline') || 'No result');
    }).catch(error => {
      if (this.offlineAddressSelectedResult() !== result) return;
      this.offlineAddressReverseGeocodeText.set('Reverse geocoding failed: ' + (error instanceof Error ? error.message : String(error)));
    });
  };
  protected readonly goToOfflineAddress = (result: import('internal-api').OsmAndAddressSearchResult): void => {
    if (!Number.isFinite(result.latitude) || !Number.isFinite(result.longitude)) return;
    if (this.offlineRenderer) {
      this.offlineRenderer.map.jumpTo({ center: [result.longitude, result.latitude], zoom: Math.max(15, this.offlineRenderer.map.getZoom()) });
    }
  };
  protected readonly centerMarker = (): void => {
    const latitude = this.currentLatitude, longitude = this.currentLongitude;
    if (latitude !== null && longitude !== null) {
      if (this.offlineRenderer) {
        // Reassert the fixed geographic coordinate before centering. This also
        // recreates the DOM marker if a prior style/shape update detached it.
        this.offlineRenderer.setCurrentLocation(
          latitude, longitude, this.currentMarkerColor(),
          (this.locationVisible() ? this.locationOpacity() / 100 : 0), this.currentMarkerShape()
        );
        this.offlineRenderer.map.jumpTo({ center: [longitude, latitude] });
      }
    }
  };
  protected readonly formatGpsCoordinates = formatSystemGpsCoordinates;

  private escapeMarkerHtml(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }

  private formatCoordinates(latitude: number, longitude: number): string {
    const dms = `${formatCoordinateDms(latitude, true)}, ${formatCoordinateDms(longitude, false)}`;
    const decimal = formatSystemGpsCoordinates(latitude, longitude, 5);
    return `Coordinates: ${dms}  |  Decimal: ${decimal}`;
  }

  private recordMapError(source: string, message: string, force = false): void {
    // MapLibre aborts obsolete tile requests during zoom/source changes. These
    // are expected lifecycle cancellations, not renderer failures. Explicit
    // error-status events (notably Hillshade) must still be recorded even when
    // the underlying exception text happens to contain the word "cancelled".
    if (!force && /\b(cancel(?:led|ed|lation)?|abort(?:ed|ion)?)\b/i.test(message)) return;
    const mapSource = this.mapSource();
    const renderer = ({
      online: 'Online map renderer',
      offline: 'MBTiles renderer',
      osmand: 'OsmAnd renderer',
      'osmand-atlas': 'OsmAnd Atlas renderer',
      'osmand-atlas-large': 'OsmAnd Atlas large-tile renderer',
      mapsforge: 'Mapsforge renderer',
      'mapsforge-large': 'Mapsforge 1024px renderer',
      'garmin-img': 'Garmin IMG renderer',
      'garmin-img-large': 'Garmin IMG 1024px renderer'
    } as const)[mapSource] ?? 'Unknown';
    const style = mapSource === 'osmand' || this.isOsmAndAtlasSource(mapSource)
      ? this.osmAndStyle()
      : mapSource === 'offline'
        ? this.offlineMapStyle()
        : mapSource === 'online'
          ? this.mapStyle()
          : mapSource === 'mapsforge' || mapSource === 'mapsforge-large'
            ? (mapSource === 'mapsforge-large' ? 'MapsForge (tile 1024)' : 'MapsForge (tile 256)')
            : this.isGarminImgSource(mapSource) ? 'Garmin IMG' : 'Unknown';
    const now = Date.now();
    const timestamp = new Date(now).toLocaleString(this.locale);
    this.mapErrors.update(errors => {
      const latest = errors[0];
      if (latest && latest.source === source && latest.renderer === renderer
        && latest.style === style && latest.message === message && now - latest.lastSeenAt < 5000) {
        return [{ ...latest, timestamp, occurrences: latest.occurrences + 1, lastSeenAt: now }, ...errors.slice(1)];
      }
      return [{ id: ++this.mapErrorSequence, timestamp, source, renderer, style, message, occurrences: 1, lastSeenAt: now }, ...errors].slice(0, 100);
    });
  }

  private readonly reverseGeocodingManager = new ReverseGeocodingManager(
    this.desktop,
    lookupReverseGeocoding,
    delta => this.offlineReverseGeocodingRequests.update(count => Math.max(0, count + delta)),
    delta => this.onlineReverseGeocodingRequests.update(count => Math.max(0, count + delta))
  );

  private lookupBothReverseGeocoders(latitude: number, longitude: number): Promise<ReverseGeocodingDisplay> {
    return this.reverseGeocodingManager.lookupBothReverseGeocoders(
      latitude, longitude, this.useOnlineReverseGeocoding(), navigator.language || 'en'
    );
  }

  protected readonly showCrosshairAddress = (): void => {
    if (!this.fixLocationEnabled()) return;
    const center = this.currentMapCenter();
    if (!center) {
      this.crosshairAddress.set('Map center is not available.');
      this.crosshairAddressParts.set([]);
      this.crosshairOnlineAddressParts.set([]);
      this.crosshairAddressComments.set([]);
      return;
    }
    this.updateCrosshairCoordinates();
    this.crosshairAddress.set(this.useOnlineReverseGeocoding() ? 'Looking up offline and online addresses…' : 'Looking up offline address…');
    this.crosshairAddressParts.set([]);
    this.crosshairOnlineAddressParts.set([]);
    this.crosshairAddressComments.set([]);
    void this.lookupBothReverseGeocoders(center.lat, center.lng).then(
      result => {
        this.crosshairAddress.set(this.useOnlineReverseGeocoding() ? result.text : result.text.split(/\r?\n/).filter(line => !line.startsWith('Online: ')).join('\n'));
        this.crosshairAddressParts.set(result.offlineParts);
        this.crosshairOnlineAddressParts.set(this.useOnlineReverseGeocoding() ? result.onlineParts : []);
        this.crosshairAddressComments.set(result.comments);
      },
      error => {
        this.crosshairAddress.set(`Reverse geocoding failed: ${error instanceof Error ? error.message : String(error)}`);
        this.crosshairAddressParts.set([]);
        this.crosshairOnlineAddressParts.set([]);
        this.crosshairAddressComments.set([]);
      }
    );
  };

  protected readonly showPhotoAddress = (): void => {
    if (!this.coordinatesAvailable()) return;
    const latitude = this.currentLatitude;
    const longitude = this.currentLongitude;
    if (latitude === null || longitude === null) {
      this.photoAddress.set('Photo coordinates are not available.');
      this.photoAddressParts.set([]);
      this.photoAddressComments.set([]);
      return;
    }
    this.photoAddress.set(this.useOnlineReverseGeocoding() ? 'Looking up offline and online addresses…' : 'Looking up offline address…');
    this.photoAddressParts.set([]);
    this.photoAddressComments.set([]);
    void this.lookupBothReverseGeocoders(latitude, longitude).then(
      result => {
        this.photoAddress.set(this.useOnlineReverseGeocoding() ? result.text : result.text.split(/\r?\n/).filter(line => !line.startsWith('Online: ')).join('\n'));
        this.photoAddressParts.set(result.offlineParts);
        this.photoOnlineAddressParts.set(this.useOnlineReverseGeocoding() ? result.onlineParts : []);
        this.photoAddressComments.set(result.comments);
      },
      error => {
        this.photoAddress.set(`Reverse geocoding failed: ${error instanceof Error ? error.message : String(error)}`);
        this.photoAddressParts.set([]);
        this.photoOnlineAddressParts.set([]);
        this.photoAddressComments.set([]);
      }
    );
  };

  protected readonly openLocationIn = (provider: string): void => {
    const lat = this.currentLatitude;
    const lon = this.currentLongitude;
    if (lat === null || lon === null || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
    const urls: Record<string, string> = {
      'google-earth': `https://earth.google.com/web/@${lat},${lon},1000a,1000d,35y,0h,0t,0r`,
      'google-maps': `https://www.google.com/maps/search/?api=1&query=${lat},${lon}`,
      'bing-maps': `https://www.bing.com/maps?cp=${lat}~${lon}&lvl=16`,
      openstreetmap: `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`,
      'apple-maps': `https://maps.apple.com/?ll=${lat},${lon}`
    };
    const url = urls[provider];
    if (url) window.open(url, '_blank', 'noopener,noreferrer');
  };

  private compassDirection(degrees: number): string {
    return ['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'][Math.round(degrees / 22.5) % 16];
  }
  protected readonly toggleSettings = (): void => {
    const open = !this.settingsOpen();
    this.settingsOpen.set(open);
    this.persistLocationUiState({ settingsOpen: open });

    // Let Angular update the settings section and flex layout before MapLibre resizes.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        this.offlineRenderer?.resize();
      });
    });
  };
  protected readonly toggleColorMenu = (): void => {
    const open = !this.colorMenuOpen();
    this.markerColorMenuOpen.set(false);
    this.colorMenuOpen.set(open);
  };
  protected readonly selectedGpxColorName = (): string => this.gpxColors.find(color => color.value === this.gpxColor())?.name ?? 'Red';
  protected readonly toggleGpxTrackLineStyleMenu = (path: string): void => {
    const open = this.gpxTrackLineStyleMenuOpen() === path ? null : path;
    this.gpxTrackColorMenuOpen.set(null); this.gpxTrackDirectionMenuOpen.set(null);
    this.gpxTrackLineStyleMenuOpen.set(open);
  };
  protected readonly toggleGpxTrackDirectionMenu = (path: string): void => {
    const open = this.gpxTrackDirectionMenuOpen() === path ? null : path;
    this.gpxTrackColorMenuOpen.set(null); this.gpxTrackLineStyleMenuOpen.set(null);
    this.gpxTrackDirectionMenuOpen.set(open);
  };
  protected readonly gpxLineStyleName = (style: string): string => ({
    solid: 'Solid', dashed: 'Dashed', dotted: 'Dotted', 'long-dashed': 'Long dash',
    'short-dashed': 'Short dash', 'dash-dot': 'Dash-dot', 'dash-dot-dot': 'Dash-dot-dot'
  } as Record<string, string>)[style] ?? 'Solid';
  protected readonly gpxLineStyleSample = (style: string): string => ({
    solid: '━━━━━━━━━', dashed: '━ ━ ━ ━', dotted: '· · · · ·', 'long-dashed': '━━  ━━  ━━',
    'short-dashed': '━ ━ ━ ━', 'dash-dot': '━ · ━ · ━', 'dash-dot-dot': '━ · · ━ · ·'
  } as Record<string, string>)[style] ?? '━━━━━━━━━';
  protected readonly gpxDirectionName = (style: string): string => ({
    off: 'Off', classic: 'Classic · 16 px', chevron: 'Chevron · 16 px', triangle: 'Triangle · 16 px',
    thin: 'Slim · 16 px', 'large-classic': 'Classic · 24 px', 'large-chevron': 'Chevron · 24 px',
    'large-triangle': 'Triangle · 24 px'
  } as Record<string, string>)[style] ?? 'Classic · 16 px';
  protected readonly gpxDirectionSample = (style: string): string => ({
    off: '—', classic: '➤', chevron: '❯', triangle: '▶', thin: '➜',
    'large-classic': '➤', 'large-chevron': '❯', 'large-triangle': '▶'
  } as Record<string, string>)[style] ?? '➤';
  protected readonly selectedGpxTrackColorName = (track: GpxTrackFile): string => this.gpxColors.find(color => color.value === (track.color || this.gpxColor()))?.name ?? 'Red';
  protected readonly selectedGpxTrackTextColor = (track: GpxTrackFile): string => this.gpxColors.find(color => color.value === (track.color || this.gpxColor()))?.textColor ?? '#ffffff';
  protected readonly toggleMarkerColorMenu = (): void => {
    const open = !this.markerColorMenuOpen();
    this.colorMenuOpen.set(false);
    this.currentMarkerColorMenuOpen.set(false);
    this.markerColorMenuOpen.set(open);
  };
  protected readonly toggleCurrentMarkerColorMenu = (): void => {
    const open = !this.currentMarkerColorMenuOpen();
    this.colorMenuOpen.set(false);
    this.markerColorMenuOpen.set(false);
    this.currentMarkerColorMenuOpen.set(open);
  };
  protected readonly selectedCurrentMarkerColorName = (): string => this.gpxColors.find(color => color.value === this.currentMarkerColor())?.name ?? 'Red';
  protected readonly selectedCurrentMarkerTextColor = (): string => this.gpxColors.find(color => color.value === this.currentMarkerColor())?.textColor ?? '#ffffff';
  protected readonly selectedMarkerColorName = (): string => this.markerColor() === 'dynamic' ? 'Dynamic' : this.gpxColors.find(color => color.value === this.markerColor())?.name ?? 'Green';
  protected readonly selectedMarkerTextColor = (): string => this.gpxColors.find(color => color.value === this.markerColor())?.textColor ?? '#102014';
  protected readonly changeMarkerShape = (value: string): void => {
    if (value !== 'double-circle' && value !== 'hexagon' && value !== 'circle' && value !== 'square') return;
    this.markerShape.set(value); this.saveSetting('markerShape', value);
    this.offlineRenderer?.setPhotoClusterStyle(this.markerColor(), this.markerColorVisible(), value as MarkerShape);
  };
  protected readonly changeCurrentMarkerShape = (value: string): void => {
    if (value !== 'pin' && value !== 'circle' && value !== 'square' && value !== 'diamond') return;
    this.currentMarkerShape.set(value); this.saveSetting('currentMarkerShape', value);
    if (this.offlineRenderer && this.currentLatitude !== null && this.currentLongitude !== null) this.offlineRenderer.setCurrentLocation(this.currentLatitude, this.currentLongitude, this.currentMarkerColor(), (this.locationVisible() ? this.locationOpacity() / 100 : 0), this.currentMarkerShape());
  };
  protected readonly changeCurrentMarkerColor = (value: string): void => {
    if (!this.gpxColors.some(color => color.value === value)) return;
    this.currentMarkerColor.set(value); this.saveSetting('currentMarkerColor', value);
    this.currentMarkerColorMenuOpen.set(false);
    if (this.offlineRenderer && this.currentLatitude !== null && this.currentLongitude !== null) this.offlineRenderer.setCurrentLocation(this.currentLatitude, this.currentLongitude, this.currentMarkerColor(), (this.locationVisible() ? this.locationOpacity() / 100 : 0), this.currentMarkerShape());
  };
  protected readonly changeMarkerColor = (value: string): void => {
    if (value === 'off') { this.markerColorVisible.set(false); this.saveSetting('markerColorVisible', false); }
    else if (value === 'dynamic') {
      this.markerColor.set(value); this.markerColorVisible.set(true);
      this.saveSetting('markerColor', value); this.saveSetting('markerColorVisible', true);
    } else if (this.gpxColors.some(color => color.value === value)) {
      this.markerColor.set(value); this.markerColorVisible.set(true);
      this.saveSetting('markerColor', value); this.saveSetting('markerColorVisible', true);
    } else return;
    this.markerColorMenuOpen.set(false);
    this.offlineRenderer?.setPhotoClusterStyle(this.markerColor(), this.markerColorVisible(), this.markerShape());
  };
  protected readonly selectedGpxTextColor = (): string => this.gpxColors.find(color => color.value === this.gpxColor())?.textColor ?? '#ffffff';
  protected readonly changeAlwaysOnTop = (enabled: boolean): void => {
    this.alwaysOnTop.set(enabled);
    this.saveSetting('alwaysOnTop', enabled);
    this.applyAlwaysOnTop();
  };
  private applyAlwaysOnTop(): void {
    if (this.overlayMode) void this.desktop?.MapOverlayWindow.setAlwaysOnTop(this.alwaysOnTop());
    else void this.desktop?.MapWindow.setAlwaysOnTop(this.alwaysOnTop());
  }

  private readSetting(key: string, fallback: string): string {
    try { return localStorage.getItem(this.storagePrefix + key) ?? fallback; } catch { return fallback; }
  }
  private readEnumSetting<T extends string>(key: string, fallback: T, allowed: readonly T[]): T {
    const value = this.readSetting(key, fallback);
    return allowed.includes(value as T) ? value as T : fallback;
  }
  private readWalkingFigureSymbolSettings(): Record<string, TimeSliderSymbolSettings> {
    try {
      const parsed = JSON.parse(this.readSetting('timeSliderSymbolSettings', '{}')) as
        Record<string, Partial<TimeSliderSymbolSettings> & { flipVertical?: boolean }>;
      return this.normalizeWalkingFigureSymbolSettings(parsed ?? {});
    } catch { return {}; }
  }
  private readNumber(key: string, fallback: number, min: number, max: number): number {
    const value = Number(this.readSetting(key, String(fallback)));
    return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
  }
  private saveSetting(key: string, value: string | number | boolean): void {
    try { localStorage.setItem(this.storagePrefix + key, String(value)); } catch { /* Keep the current session setting. */ }
  }
  private validZoom(value: number): number { return Math.max(1, Math.min(20, Math.round(value))); }
  private persistZoom(value: number): void {
    if (!Number.isFinite(value)) return;
    const zoom = this.validZoom(value);
    this.zoomLevel.set(zoom);
    if (value > 10 && this.mapBoundsVisible()) this.changeMapBoundsVisible(false);
    this.saveSetting('zoom', zoom);
    void this.desktop?.MapWindow.setZoom(zoom).catch(error => console.error('Could not save map zoom:', error));
  }

  protected readonly onMarkerSectionToggle = (event: Event): void => {
    const section = event.currentTarget;
    if (!(section instanceof HTMLDetailsElement)) return;
    this.markerSectionOpen.set(section.open);
    this.saveSetting('markerSectionOpen', section.open);
    this.persistLocationUiState({ markerSectionOpen: section.open });
  };
  protected readonly changeDirectoryMarkersEnabled = async (enabled: boolean): Promise<void> => {
    if (enabled) {
      const directory = this.currentFolderPath || (this.currentImagePath && this.desktop
        ? await this.desktop.FileSystem.dirname(this.currentImagePath)
        : '');
      if (!directory || !(await this.validateCurrentPhotoDatabase(directory))) return;
    }
    this.directoryMarkersEnabled.set(enabled);
    this.saveSetting('directoryMarkersEnabled', enabled);
    if (enabled) {
      void this.scanDirectoryMarkers();
      return;
    }
    this.markerScanGeneration++;
    if (this.markerViewportRefreshTimer !== null) window.clearTimeout(this.markerViewportRefreshTimer);
    this.markerViewportRefreshTimer = null;
    this.clearDirectoryMarkers();
    this.markerFilesChecked.set(0);
    this.markerFilesTotal.set(0);
    this.markerStatus.set('');
    this.markerSourceFolder.set('Not loaded.');
  };
  protected readonly changeUseAllPhotosInDb = async (enabled: boolean): Promise<void> => {
    if (!enabled) {
      this.useAllPhotosInDb.set(false);
      this.saveSetting('useAllPhotosInDb', false);
      if (this.directoryMarkersEnabled()) void this.scanDirectoryMarkers();
      return;
    }
    const desktop = this.desktop;
    const imagePath = this.currentImagePath;
    const directory = this.currentFolderPath ?? (imagePath ? await desktop?.FileSystem.dirname(imagePath) : '');
    if (!desktop || !directory) {
      this.markerStatus.set('Cannot enable “Use all images in DB”: no image folder is selected.');
      return;
    }
    this.markerStatus.set('Checking photo database completeness…');
    try {
      const completeness = await this.checkPhotoDatabaseCompleteness(directory);
      if (completeness.missingCount > 0) {
        this.photoDatabaseReady.set(false);
        this.photoDatabaseMessage.set(`Photo database incomplete: ${completeness.missingCount} of ${completeness.total} images in the selected folder are missing database records or have changed since caching. Open the thumbnail view and use the hamburger menu → Cache folder, or run Build Cache for this folder.`);
        this.useAllPhotosInDb.set(false);
        this.saveSetting('useAllPhotosInDb', false);
        this.markerStatus.set(`Photo database incomplete: ${completeness.missingCount} of ${completeness.total} images in the selected folder have no database record. Run Build Cache for this folder first.`);
        return;
      }
      this.useAllPhotosInDb.set(true);
      this.saveSetting('useAllPhotosInDb', true);
      if (this.directoryMarkersEnabled()) void this.scanDirectoryMarkers(true);
    } catch (error) {
      this.useAllPhotosInDb.set(false);
      this.saveSetting('useAllPhotosInDb', false);
      this.markerStatus.set('Could not verify photo database completeness: ' + (error instanceof Error ? error.message : String(error)));
    }
  };
  private clearDirectoryMarkers(): void {
    this.directoryPhotoMarkers = [];
    this.directoryPhotoTimestampMarkers = [];
    this.offlineRenderer?.setPhotoMarkers([], path => { void this.desktop?.MapWindow.selectImage(path); }, (this.markersVisible() ? this.markerOpacity() / 100 : 0));
    this.markerCount.set(0);
    this.updateTimeSliderBounds();
    this.applyCurrentPhotoVisibility();
  }
  private updateCurrentMarkerPhotoPreview(): void {
    const path = this.currentImagePath;
    this.offlineRenderer?.setCurrentPhotoPreview(this.coordinatesAvailable() ? path : null, path?.split(/[\\/]/).pop() ?? '');
  }

  protected readonly recheckPhotoDatabase = async (): Promise<void> => {
    const desktop = this.desktop;
    const directory = this.currentFolderPath ?? (this.currentImagePath ? await desktop?.FileSystem.dirname(this.currentImagePath) : '');
    if (!desktop || !directory) {
      this.photoDatabaseReady.set(false);
      this.photoDatabaseMessage.set('Select an image folder to verify its photo database.');
      return;
    }
    await this.validateCurrentPhotoDatabase(directory);
  };

  private async validateCurrentPhotoDatabase(directory: string): Promise<boolean> {
    const generation = ++this.photoDatabaseCheckGeneration;
    this.photoDatabaseReady.set(false);
    this.photoDatabaseCheckBusy.set(true);
    this.directoryMarkersEnabled.set(false);
    this.saveSetting('directoryMarkersEnabled', false);
    this.useAllPhotosInDb.set(false);
    this.saveSetting('useAllPhotosInDb', false);
    this.markerScanGeneration++;
    this.clearDirectoryMarkers();
    this.photoDatabaseMessage.set('Checking photo database completeness…');
    try {
      const completeness = await this.checkPhotoDatabaseCompleteness(directory);
      if (generation !== this.photoDatabaseCheckGeneration) return false;
      const ready = completeness.missingCount === 0;
      this.photoDatabaseReady.set(ready);
      this.photoDatabaseMessage.set(ready
        ? `Photo database complete: all ${completeness.total} images in the selected folder have current database records.`
        : `Photo database incomplete: ${completeness.missingCount} of ${completeness.total} images in the selected folder are missing database records or have changed since caching. Open the thumbnail view and use the hamburger menu → Cache folder, or run Build Cache for this folder. The Images tab is disabled until the cache is complete.`);
      if (!ready) {
        this.directoryMarkersEnabled.set(false);
        this.saveSetting('directoryMarkersEnabled', false);
        this.useAllPhotosInDb.set(false);
        this.saveSetting('useAllPhotosInDb', false);
        this.markerScanGeneration++;
        this.clearDirectoryMarkers();
      }
      return ready;
    } catch (error) {
      if (generation !== this.photoDatabaseCheckGeneration) return false;
      this.photoDatabaseReady.set(false);
      this.photoDatabaseMessage.set('Could not verify photo database completeness. Open the thumbnail view and use the hamburger menu → Cache folder, or run Build Cache for this folder. ' + (error instanceof Error ? error.message : String(error)));
      this.directoryMarkersEnabled.set(false);
      this.saveSetting('directoryMarkersEnabled', false);
      this.useAllPhotosInDb.set(false);
      this.saveSetting('useAllPhotosInDb', false);
      this.markerScanGeneration++;
      this.clearDirectoryMarkers();
      return false;
    } finally {
      if (generation === this.photoDatabaseCheckGeneration) this.photoDatabaseCheckBusy.set(false);
    }
  }

  private async checkPhotoDatabaseCompleteness(directory: string, recursive = this.currentFolderRecursive): Promise<{ total: number; missingCount: number }> {
    const cacheManager = this.desktop?.CacheManager;
    if (!cacheManager) throw new Error('The photo database service is unavailable.');
    // Use the database manager's direct coverage check. It compares file size
    // and modification time against SQLite and does not depend on the gallery
    // enumeration worker being present in the packaged app.
    const result = await cacheManager.checkPhotoDatabaseCoverage(directory, recursive);
    return {
      total: result.total,
      missingCount: result.missingCount
    };
  }

  private async scanDirectoryMarkers(validateDatabase = false): Promise<void> {
    const generation = ++this.markerScanGeneration, imagePath = this.currentImagePath, selectedFolderPath = this.currentFolderPath, desktop = this.desktop;
    if ((!imagePath && !selectedFolderPath) || !desktop || !this.offlineRenderer) {
      this.clearDirectoryMarkers();
      this.markerStatus.set('No image folder is available.');
      return;
    }
    this.clearDirectoryMarkers();
    this.markerStatus.set(this.useAllPhotosInDb() ? 'Reading photo locations in the current map viewport…' : 'Reading location database…');
    this.markerSourceFolder.set(this.useAllPhotosInDb() ? 'All photos in DB · current map viewport' : 'Resolving current image folder…');
    try {
      let records: Awaited<ReturnType<Desktop['CacheManager']['getDirectoryPhotoLocations']>>;
      let imageFiles: Awaited<ReturnType<Desktop['FileSystem']['readImages']>> | null = null;
      if (this.useAllPhotosInDb()) {
        const directory = selectedFolderPath ?? (imagePath ? await desktop.FileSystem.dirname(imagePath) : '');
        if (!directory) {
          this.useAllPhotosInDb.set(false);
          this.saveSetting('useAllPhotosInDb', false);
          this.markerStatus.set('Cannot use all images in DB: no image folder is selected.');
          return;
        }
        if (!validateDatabase) {
          this.markerStatus.set('Checking photo database completeness in the selected folder…');
          const completeness = await this.checkPhotoDatabaseCompleteness(directory);
          if (generation !== this.markerScanGeneration || !this.directoryMarkersEnabled()) return;
          if (completeness.missingCount > 0) {
            this.useAllPhotosInDb.set(false);
            this.saveSetting('useAllPhotosInDb', false);
            this.markerStatus.set(`Photo database incomplete: ${completeness.missingCount} of ${completeness.total} images in the selected folder have no database record. Run Build Cache for this folder first.`);
            return;
          }
        }
        const mapBounds = this.offlineRenderer?.map.getBounds();
        if (!mapBounds) {
          this.markerStatus.set('The map is not ready yet.');
          return;
        }
        const bounds = {
          west: mapBounds.getWest(),
          south: Math.max(-90, mapBounds.getSouth()),
          east: mapBounds.getEast(),
          north: Math.min(90, mapBounds.getNorth())
        };
        if (bounds.west < -180 || bounds.east > 180 || bounds.west > bounds.east) {
          this.markerStatus.set('The current map viewport crosses the date line; this query is not supported yet.');
          return;
        }
        const databasePath = selectedFolderPath ?? imagePath ?? '';
        const databaseKey = /^[a-z]:[\\/]/i.test(databasePath) ? databasePath.slice(0, 2) : '';
        if (!databaseKey) {
          this.markerSourceFolder.set('All photos in DB · unsupported image drive');
          this.markerStatus.set('The current image is not on a supported cache database drive.');
          return;
        }
        this.markerSourceFolder.set('All photos in DB · ' + databaseKey + ' · current map viewport');
        records = await this.photoDatabaseManager!.getPhotoLocationsInBounds(bounds, databaseKey);
      } else {
        const directory = selectedFolderPath ?? await desktop.FileSystem.dirname(imagePath!);
        if (generation !== this.markerScanGeneration || !this.directoryMarkersEnabled()) return;
        this.markerSourceFolder.set(directory);
        const directoryData = await this.photoDatabaseManager!.getDirectoryPhotoLocations(directory, this.currentFolderRecursive);
        records = directoryData.records;
        imageFiles = directoryData.imageFiles;
      }
      if (generation !== this.markerScanGeneration || !this.directoryMarkersEnabled()) return;
      const markers = this.photoDatabaseManager!.createPhotoMarkers(records, imageFiles);

      this.markerFilesTotal.set(records.length);
      this.markerFilesChecked.set(records.length);
      this.directoryPhotoTimestampMarkers = markers.map(item => ({ ...item }));
      this.directoryPhotoMarkers = markers.filter(item => !imagePath || item.path.toLowerCase() !== imagePath.toLowerCase()).map(item => ({ ...item }));
      this.updateTimeSliderBounds();
      this.applyDirectoryPhotoMarkers();
      this.applyCurrentPhotoVisibility();
      if (this.offlineRenderer) this.offlineRenderer.setPhotoClusterStyle(this.markerColor(), this.markerColorVisible(), this.markerShape());
      this.markerStatus.set(this.useAllPhotosInDb()
        ? 'Loaded ' + records.length + ' photo location(s) from the cache database in the current map viewport.'
        : 'Loaded ' + records.length + ' database records; ' + markers.length + ' GPS location NAME(s) found.');
    } catch (error) {
      if (generation === this.markerScanGeneration) this.markerStatus.set(error instanceof Error ? error.message : 'Location database query failed.');
    }
  }
  private async initialize(latitude: number, longitude: number): Promise<void> {
    const initializeStartedAt = performance.now();
    const sourceBeforeRenderer = this.mapSource();
    console.info('[MapSource][timing] initialize started', { source: sourceBeforeRenderer });
    // Restore persisted mapWindow values before creating any renderer. In
    // particular, Mapsforge must receive the saved opacity on its first style.
    let stageStartedAt = performance.now();
    await this.mapWindowConfigRestore;
    console.info('[MapSource][timing] map window config restored', {
      source: sourceBeforeRenderer, durationMs: Math.round(performance.now() - stageStartedAt)
    });
    stageStartedAt = performance.now();
    await this.mapZoomRestore;
    console.info('[MapSource][timing] map zoom restored', {
      source: sourceBeforeRenderer, durationMs: Math.round(performance.now() - stageStartedAt)
    });
    // OsmAnd style restoration is irrelevant to Mapsforge, MBTiles and
    // online maps. Do not make those renderers wait for OsmAnd resource scans.
    if (sourceBeforeRenderer === 'osmand' || this.isOsmAndAtlasSource(sourceBeforeRenderer)) {
      stageStartedAt = performance.now();
      console.info('[OsmAnd Atlas][timing] waiting for style restoration', { source: sourceBeforeRenderer });
      await this.osmAndStyleRestore;
      console.info('[OsmAnd Atlas][timing] style restoration completed', {
        source: sourceBeforeRenderer, durationMs: Math.round(performance.now() - stageStartedAt)
      });
      if (this.offlineMapsLoaded()) {
        stageStartedAt = performance.now();
        console.info('[OsmAnd Atlas][timing] enriching OBF metadata', {
          source: sourceBeforeRenderer, mapCount: this.offlineMaps().length
        });
        const mapsWithMetadata = await this.enrichObfMetadata(this.offlineMaps());
        this.offlineMaps.set(mapsWithMetadata);
        console.info('[OsmAnd Atlas][timing] OBF metadata enriched', {
          source: sourceBeforeRenderer, durationMs: Math.round(performance.now() - stageStartedAt)
        });
      }
    }
    const transitionWaitStartedAt = performance.now();
    console.info('[MapSource][timing] waiting for renderer transition', { source: sourceBeforeRenderer });
    await this.rendererTransition;
    console.info('[MapSource][timing] renderer transition completed', {
      source: this.mapSource(), durationMs: Math.round(performance.now() - transitionWaitStartedAt)
    });
    let generation = this.mapSourceGeneration;
    if (this.isMapsforgeSource()) {
      if (this.offlineRenderer) {
        this.updateCurrentMapLocation(latitude, longitude);
        this.centerMapAt(latitude, longitude);
        return;
      }
      if (this.mapInitialization) await this.mapInitialization;
      if (generation !== this.mapSourceGeneration || !this.isMapsforgeSource() || this.offlineRenderer) return;
      const initialization = this.createMapsforgeMap(latitude, longitude, generation);
      this.mapInitialization = initialization;
      try { await initialization; } finally { if (this.mapInitialization === initialization) this.mapInitialization = null; }
      return;
    }
    if (this.isGarminImgSource()) {
      if (this.offlineRenderer) {
        this.updateCurrentMapLocation(latitude, longitude);
        this.centerMapAt(latitude, longitude);
        return;
      }
      if (this.mapInitialization) await this.mapInitialization;
      if (generation !== this.mapSourceGeneration || !this.isGarminImgSource() || this.offlineRenderer) return;
      const initialization = this.createGarminImgMap(latitude, longitude, generation);
      this.mapInitialization = initialization;
      try { await initialization; } finally { if (this.mapInitialization === initialization) this.mapInitialization = null; }
      return;
    }
    if (this.isOsmAndAtlasSource()) {
      if (this.offlineRenderer) {
        this.updateCurrentMapLocation(latitude, longitude);
        this.centerMapAt(latitude, longitude);
        return;
      }
      if (this.mapInitialization) await this.mapInitialization;
      if (generation !== this.mapSourceGeneration || !this.isOsmAndAtlasSource() || this.offlineRenderer) return;
      console.info('[OsmAnd Atlas][timing] starting createOsmAndAtlasMap', {
        source: this.mapSource(), generation, elapsedSinceInitializeMs: Math.round(performance.now() - initializeStartedAt)
      });
      const initialization = this.createOsmAndAtlasMap(latitude, longitude, generation);
      this.mapInitialization = initialization;
      try { await initialization; } finally { if (this.mapInitialization === initialization) this.mapInitialization = null; }
      return;
    }
    if (this.mapSource() === 'osmand') {
      if (this.offlineRenderer) {
        this.updateCurrentMapLocation(latitude, longitude);
        this.centerMapAt(latitude, longitude);
        return;
      }
      if (this.mapInitialization) await this.mapInitialization;
      if (generation !== this.mapSourceGeneration || this.mapSource() !== 'osmand' || this.offlineRenderer) return;
      const initialization = this.createOsmAndMap(latitude, longitude, generation);
      this.mapInitialization = initialization;
      try { await initialization; } finally { if (this.mapInitialization === initialization) this.mapInitialization = null; }
      return;
    }
    if (this.mapSource() === 'offline') {
      const selected = await this.desktop?.OfflineMap.selectForCoordinates(latitude, longitude) ?? null;
      if (generation !== this.mapSourceGeneration || this.mapSource() !== 'offline') return;
      if (this.currentLatitude !== latitude || this.currentLongitude !== longitude) {
        if (this.currentLatitude !== null && this.currentLongitude !== null) {
          await this.initialize(this.currentLatitude, this.currentLongitude);
        }
        return;
      }
      const nextId = selected?.id ?? null;
      this.activeOfflineMapId.set(nextId);
      if (nextId !== this.currentOfflineMapId) {
        this.mapSourceGeneration++;
        generation = this.mapSourceGeneration;
        this.offlineRenderer?.remove(); this.offlineRenderer = null;
        this.clearDirectoryMarkers();
        this.currentOfflineMapId = nextId;
        this.mapInitialization = null;
      }
      if (!selected) {
        this.offlineMapStatus.set(null);
        const hasActiveMbtiles = this.offlineMaps().some(map => map.enabled && (!map.type || map.type === 'mbtiles'));
        this.mapDisplayNotice.set(hasActiveMbtiles
          ? 'No active .mbtiles map covers the current location. Check the map bounds in Offline.'
          : 'No .mbtiles active. Activate an MBTiles map in Offline.');
        // Do not silently substitute the online basemap: that makes switching
        // to MBTiles appear to work while showing exactly the same online map.
        this.offlineRenderer?.remove(); this.offlineRenderer = null;
        this.clearDirectoryMarkers();
        return;
      }
      this.mapDisplayNotice.set('');
      this.offlineMapStatus.set(selected);
      if (this.offlineRenderer) { this.updateCurrentMapLocation(latitude, longitude); this.centerMapAt(latitude, longitude); return; }
      if (this.mapInitialization) await this.mapInitialization;
      if (generation !== this.mapSourceGeneration || this.mapSource() !== 'offline') return;
      if (this.offlineRenderer) return;
      const initialization = this.createOfflineMap(latitude, longitude, generation, selected);
      this.mapInitialization = initialization;
      try { await initialization; } finally { if (this.mapInitialization === initialization) this.mapInitialization = null; }
      return;
    }
    // Online and offline sources share the same MapLibre renderer. Reuse an
    // initialized instance and update its geographic location instead of
    // constructing another map for each photo/location update.
    if (this.offlineRenderer) {
      this.updateCurrentMapLocation(latitude, longitude);
      this.centerMapAt(latitude, longitude);
      return;
    }
    if (this.mapInitialization) {
      await this.mapInitialization;
      if (generation !== this.mapSourceGeneration || this.mapSource() !== 'online') return;
      if (this.offlineRenderer) {
        this.updateCurrentMapLocation(latitude, longitude);
        this.centerMapAt(latitude, longitude);
      }
      return;
    }

    const initialization = this.createMap(latitude, longitude, generation);
    this.mapInitialization = initialization;
    try {
      await initialization;
    } finally {
      if (this.mapInitialization === initialization) this.mapInitialization = null;
    }
  }

  private async createOfflineMap(latitude: number, longitude: number, generation: number, status: import('internal-api').OfflineMapStatus): Promise<void> {
    if (generation !== this.mapSourceGeneration || this.mapSource() !== 'offline') return;
    this.offlineMapStatus.set(status ?? null);
    if (this.desktop) registerOsmAndLabelsTileProtocol(this.desktop, () => this.displayDensityFactor());
    this.beginMapLoading('offline');
    console.info('[OsmAnd Atlas][timing] creating MapLibre renderer', {
      source: this.mapSource(), generation, tileSize: this.mapSource() === 'osmand-atlas-large' ? 1024 : 256
    });
    const renderer = new OfflineMapRenderer(
      this.mapElement().nativeElement,
      [longitude, latitude],
      this.validZoom(this.zoomLevel()),
      message => {
        if (generation !== this.mapSourceGeneration) return;
        this.offlineMapStatus.update(current => current ? { ...current, error: message } : current);
        this.recordMapError('Offline map rendering', message);
      },
      this.offlineMapStyle(),
      status.id,
      status.minZoom,
      status.maxZoom,
      status.bounds?.split(',').map(Number) as [number, number, number, number] | undefined,
      status.schema ?? 'shortbread',
      status.vectorLayers ?? []
    );
    this.offlineRenderer = renderer;
    this.applyGeoNamesPoiSettings(renderer);
    console.info('[OsmAnd Atlas][timing] MapLibre renderer created; waiting for ready', { generation });
    window.dispatchEvent(new CustomEvent('lumascope-osmand-tile-visuals', { detail: { enabled: this.renderVisualsEnabled() } }));
    try {
      const rendererReadyStartedAt = performance.now();
      await renderer.ready;
      console.info('[OsmAnd Atlas][timing] MapLibre renderer ready', {
        generation, durationMs: Math.round(performance.now() - rendererReadyStartedAt)
      });
    } catch (error) {
      renderer.remove();
      if (this.offlineRenderer === renderer) this.offlineRenderer = null;
      if (generation === this.mapSourceGeneration) {
        const message = error instanceof Error ? error.message : String(error);
        this.offlineMapStatus.set({ ...status, error: message });
        this.recordMapError('Offline map initialization', message);
        console.error('[OfflineMap] Initialization failed:', error);
      }
      return;
    }
    if (generation !== this.mapSourceGeneration || this.mapSource() !== 'offline') {
      renderer.remove();
      if (this.offlineRenderer === renderer) this.offlineRenderer = null;
      return;
    }
    renderer.map.once('idle', () => {
      if (generation === this.mapSourceGeneration && this.mapSource() === 'offline') {
        this.finishMapLoading('offline');
      }
    });
    this.applyMapBoundsVisibility();
    const latestLatitude = this.currentLatitude ?? latitude;
    const latestLongitude = this.currentLongitude ?? longitude;
    renderer.setCurrentLocation(latestLatitude, latestLongitude, this.currentMarkerColor(), (this.locationVisible() ? this.locationOpacity() / 100 : 0), this.currentMarkerShape());
    renderer.setCurrentPhotoPreview(this.coordinatesAvailable() ? this.currentImagePath : null, this.currentImagePath?.split(/[\\/]/).pop() ?? '');
    renderer.setTextLabelOpacity(this.labelsVisible() ? this.labelOpacity() / 100 : 0);
    // The renderer was constructed with the preserved map viewport. Keep that
    // camera position; latestLatitude/latestLongitude above are only the photo marker.
    this.applyMapColor(); this.applyMapOpacity();
    this.applyHillshadeSettings(renderer);
    const syncOfflineZoom = (): void => this.persistZoom(renderer.map.getZoom());
    renderer.map.on('movestart', () => this.resetLastRenderCountsForViewport());
    renderer.map.on('moveend', () => { this.updateCrosshairCoordinates(); this.scheduleGpxDatabaseViewportRefresh(); });
      renderer.map.on('moveend', () => { void this.updateOnlineMbtilesLabelSource(renderer); });
      void this.updateOnlineMbtilesLabelSource(renderer);
    this.updateCrosshairCoordinates();
    renderer.map.on('zoomend', syncOfflineZoom);
    renderer.map.on('contextmenu', event => this.handleMapContextMenu(event));
    this.updateRouteWaypointMarkers();
    syncOfflineZoom();
    if (this.directoryMarkersEnabled()) void this.scanDirectoryMarkers();
    await this.restoreGpxTrack();
    this.applyOpacitySettings();
    window.addEventListener('resize', this.onResize);
  }

  private async createOsmAndAtlasMap(latitude: number, longitude: number, generation: number): Promise<void> {
    if (generation !== this.mapSourceGeneration || !this.isOsmAndAtlasSource()) return;
    this.renderInitStatus.set('Render init …');
    if (!this.desktop) {
      this.renderInitStatus.set('');
      this.recordMapError('OsmAnd Atlas', 'Desktop API is not connected.');
      return;
    }

    let runtime: Awaited<ReturnType<Desktop['OsmAndAtlas']['getRuntimeStatus']>>;
    try {
      console.info('[OsmAnd Atlas][style-trace] map initialization request', {
        uiStyle: this.osmAndStyle(),
        source: this.mapSource()
      });
      runtime = await this.desktop.OsmAndAtlas.setRenderingStyle(this.osmAndStyle());
    } catch (error) {
      if (generation === this.mapSourceGeneration) {
        this.renderInitStatus.set('');
        this.recordMapError('OsmAnd Atlas runtime', error instanceof Error ? error.message : String(error));
      }
      return;
    }
    if (generation !== this.mapSourceGeneration || !this.isOsmAndAtlasSource()) return;
    console.info('[OsmAnd Atlas][timing] runtime ready', { source: this.mapSource(), generation });
    this.mapDisplayNotice.set(!runtime.resourcesAvailable ? 'The OsmAnd resources folder is missing or invalid. Select the extracted resources folder in the Download tab; it must contain rendering_styles/default.render.xml.' : '');
    const missing = [
      !runtime.helperAvailable ? 'render helper: ' + runtime.helperPath : '',
      !runtime.obfAvailable ? 'OBF map: ' + runtime.obfPath : '',
      !runtime.resourcesAvailable ? 'OsmAnd resources: ' + runtime.resourcesPath : '',
      !runtime.styleAvailable ? 'rendering style: ' + runtime.stylePath : ''
    ].filter(Boolean);
    if (missing.length) {
      this.renderInitStatus.set('');
      this.recordMapError('OsmAnd Atlas runtime', 'Not ready. Missing ' + missing.join('; ') + '.');
      return;
    }

    if (this.mapSource() === 'osmand-atlas-large') {
      registerOsmAndAtlasLargeTileProtocol(this.desktop, () => this.displayDensityFactor(), () => this.atlasDetailZoom(), () => this.offlineRenderer?.map.getCenter().toArray() ?? null);
    } else {
      registerOsmAndAtlasTileProtocol(this.desktop, () => this.displayDensityFactor(), () => this.atlasDetailZoom(), () => this.offlineRenderer?.map.getCenter().toArray() ?? null);
    }
    registerOsmAndLabelsTileProtocol(this.desktop, () => this.displayDensityFactor());
    const renderer = new OfflineMapRenderer(
      this.mapElement().nativeElement,
      [longitude, latitude],
      Math.max(2, this.validZoom(this.zoomLevel())),
      message => {
        if (generation !== this.mapSourceGeneration || /\b(cancelled|canceled)\b/i.test(message)) return;
        this.renderInitStatus.set('');
        this.recordMapError('OsmAnd Atlas rendering', message);
        console.error('[OsmAnd Atlas] Tile rendering error:', message);
      },
      'lumascope', '', 2, 22, undefined, 'shortbread', [], this.mapSource() === 'osmand-atlas-large' ? createOsmAndAtlasLargeMapStyle() : createOsmAndAtlasMapStyle()
    );
    this.offlineRenderer = renderer;
    this.applyGeoNamesPoiSettings(renderer);
    window.dispatchEvent(new CustomEvent('lumascope-osmand-tile-visuals', { detail: { enabled: this.renderVisualsEnabled() } }));
    try {
      await renderer.ready;
    } catch (error) {
      renderer.remove();
      if (this.offlineRenderer === renderer) this.offlineRenderer = null;
      if (generation === this.mapSourceGeneration) {
        this.renderInitStatus.set('');
        const message = error instanceof Error ? error.message : String(error);
        this.recordMapError('OsmAnd Atlas initialization', message);
        console.error('[OsmAnd Atlas] Initialization failed:', error);
      }
      return;
    }
    if (generation !== this.mapSourceGeneration || !this.isOsmAndAtlasSource()) {
      renderer.remove();
      if (this.offlineRenderer === renderer) this.offlineRenderer = null;
      return;
    }
    this.applyMapBoundsVisibility();
    void this.updateOnlineMbtilesLabelSource(renderer);
    renderer.map.on('moveend', () => { void this.updateOnlineMbtilesLabelSource(renderer); });

    // Atlas tiles are rendered asynchronously through the native tile protocol.
    // Reapply the persisted opacity values once the first complete viewport is
    // idle as well as immediately after track restoration below. This avoids
    // the startup-only case where the controls hold the saved values but the
    // first fully rendered Atlas viewport still uses the style defaults.
    renderer.map.once('idle', () => {
      if (generation !== this.mapSourceGeneration
        || !this.isOsmAndAtlasSource()
        || this.offlineRenderer !== renderer) return;
      this.applyOpacitySettings();
    });

    const latestLatitude = this.currentLatitude ?? latitude;
    const latestLongitude = this.currentLongitude ?? longitude;
    renderer.setCurrentLocation(
      latestLatitude, latestLongitude, this.currentMarkerColor(),
      (this.locationVisible() ? this.locationOpacity() / 100 : 0), this.currentMarkerShape()
    );
    // The renderer was constructed at the preserved viewport coordinates.
    // latestLatitude/latestLongitude above are only the selected-photo marker;
    // moving the camera here would override the source-switch center.
    const obfUpdateStartedAt = performance.now();
    console.info('[OsmAnd Atlas][timing] updating active OBF maps', { generation });
    await this.updateActiveObfMapsForViewport(renderer, this.mapSource() as 'osmand-atlas' | 'osmand-atlas-large');
    console.info('[OsmAnd Atlas][timing] active OBF maps updated', {
      generation, durationMs: Math.round(performance.now() - obfUpdateStartedAt)
    });
    try { renderer.refreshVisibleTiles(); } catch (error) { console.warn('[OsmAnd Atlas] Initial visible-tile refresh failed:', error); }
    this.applyMapColor();
    this.applyMapOpacity();
    this.applyHillshadeSettings(renderer);
    // Invalidate queued requests from the previous viewport during movement.
    // Once the camera settles, give MapLibre a fresh source identity so it
    // requests every tile for the final viewport again.
    let viewportRefreshTimer: number | null = null;
    let previousViewportZoom = renderer.map.getZoom();
    let viewportZoomChanged = false;
    renderer.map.on('movestart', () => {
      if (viewportRefreshTimer !== null) window.clearTimeout(viewportRefreshTimer);
      this.resetLastRenderCountsForViewport();
    });
    renderer.map.on('moveend', () => {
      const settledZoom = renderer.map.getZoom();
      if (Math.abs(settledZoom - previousViewportZoom) > 0.001) {
        previousViewportZoom = settledZoom;
        viewportZoomChanged = true;
      }
      if (viewportRefreshTimer !== null) window.clearTimeout(viewportRefreshTimer);
      viewportRefreshTimer = window.setTimeout(() => {
        viewportRefreshTimer = null;
        const cancelObsolete = viewportZoomChanged;
        viewportZoomChanged = false;
        const cancel = cancelObsolete
          ? this.desktop?.OsmAndAtlas.cancelPendingRendering() ?? Promise.resolve()
          : Promise.resolve();
        void cancel.then(() => this.updateActiveObfMapsForViewport(renderer, this.mapSource() as 'osmand-atlas' | 'osmand-atlas-large')).then(() => {
          const sourceId = this.mapSource() === 'osmand-atlas-large' ? 'osmand-atlas-large' : 'osmand-atlas';
          const source = renderer.map.getSource(sourceId) as { setTiles?: (tiles: string[]) => unknown } | undefined;
          if (source?.setTiles) source.setTiles([sourceId + '://{z}/{x}/{y}?refresh=' + Date.now()]);
        }).catch((error: unknown) => console.warn('[OsmAnd Atlas] Could not refresh viewport OBF tiles:', error));
      }, 180);
    });
    renderer.map.on('zoomend', () => this.persistZoom(renderer.map.getZoom()));
    renderer.map.on('moveend', () => { this.updateCrosshairCoordinates(); this.scheduleGpxDatabaseViewportRefresh(); });
    this.updateCrosshairCoordinates();
    renderer.map.on('contextmenu', event => this.handleMapContextMenu(event));
    this.updateRouteWaypointMarkers();
    this.persistZoom(renderer.map.getZoom());
    if (this.directoryMarkersEnabled()) void this.scanDirectoryMarkers();
    await this.restoreGpxTrack();
    this.applyOpacitySettings();
    window.addEventListener('resize', this.onResize);
  }

  private async createMapsforgeMap(latitude: number, longitude: number, generation: number): Promise<void> {
    if (generation !== this.mapSourceGeneration || !this.isMapsforgeSource()) return;
    this.renderInitStatus.set('Render init …');
    if (!this.desktop) {
      this.renderInitStatus.set('');
      this.mapDisplayNotice.set('Desktop API is not connected.');
      return;
    }
    registerOsmAndLabelsTileProtocol(this.desktop, () => this.displayDensityFactor());
    const maps = this.offlineMaps().filter(map => map.type === 'mapsforge' && map.enabled && map.available);
    if (maps.length === 0) {
      this.renderInitStatus.set('');
      // Do not report a missing-map error while the initial offline catalogue is still loading.
      // The catalogue completion handler restarts Mapsforge initialization with the loaded entries.
      if (!this.offlineMapsLoaded()) return;
      this.mapDisplayNotice.set('No active Mapsforge .map files. Add and activate Mapsforge maps in Offline.');
      this.recordMapError('Mapsforge', 'No active Mapsforge .map files are loaded.');
      return;
    }
    try {
      await this.desktop.Mapsforge.open(maps.map(map => map.filePath), this.mapsforgeThemePath() || null, this.displayDensityFactor());
      this.mapsforgeWorkerOpened = true;
      if (generation !== this.mapSourceGeneration || !this.isMapsforgeSource()) {
        // changeMapSource() already queued close() after this open request.
        // Closing again here is unsafe: a rapid switch back to Mapsforge may
        // have queued a newer open(), which this stale continuation would close.
        return;
      }
      registerMapsforgeTileProtocol(this.desktop);
      setMapsforgeTileProtocolActive(true);
      this.mapDisplayNotice.set('');
      const renderer = new OfflineMapRenderer(
        this.mapElement().nativeElement,
        [longitude, latitude],
        this.validZoom(this.zoomLevel()),
        message => {
          if (generation !== this.mapSourceGeneration || /\b(cancelled|canceled)\b/i.test(message)) return;
          this.recordMapError('Mapsforge rendering', message);
          console.error('[Mapsforge] Tile rendering error:', message);
        },
        'lumascope', '', 0, 22, undefined, 'shortbread', [], createMapsforgeMapStyle(this.mapSource() === 'mapsforge-large' ? 1024 : 256)
      );
      this.offlineRenderer = renderer;
    this.applyGeoNamesPoiSettings(renderer);
      window.dispatchEvent(new CustomEvent('lumascope-osmand-tile-visuals', { detail: { enabled: this.renderVisualsEnabled() } }));
      try {
        await renderer.ready;
      } catch (error) {
        renderer.remove();
        if (this.offlineRenderer === renderer) this.offlineRenderer = null;
        throw error;
      }
      if (generation !== this.mapSourceGeneration || !this.isMapsforgeSource()) {
        renderer.remove();
        if (this.offlineRenderer === renderer) this.offlineRenderer = null;
        // The worker is intentionally retained for a quick switch back.
        return;
      }
      renderer.map.on('style.load', () => {
        if (generation === this.mapSourceGeneration && this.offlineRenderer === renderer) this.applyMapOpacity();
      });
      renderer.map.once('idle', () => {
        if (generation === this.mapSourceGeneration && this.offlineRenderer === renderer) {
          this.applyOpacitySettings();
          // Attach the MBTiles label overlay only after the initial Mapsforge
          // viewport has rendered, so its label-anchor features are queryable.
          void this.updateOnlineMbtilesLabelSource(renderer).then(() => {
            if (generation === this.mapSourceGeneration && this.offlineRenderer === renderer) {
              // Reapply visibility after the label source and its anchor layers
              // have been attached to the newly created Mapsforge style.
              renderer.setTextLabelOpacity(this.labelsVisible() ? this.labelOpacity() / 100 : 0);
              renderer.map.once('idle', () => {
                if (generation === this.mapSourceGeneration && this.offlineRenderer === renderer) {
                  renderer.setTextLabelOpacity(this.labelsVisible() ? this.labelOpacity() / 100 : 0);
                }
              });
            }
          });
        }
      });
      this.applyMapBoundsVisibility();
      const latestLatitude = this.currentLatitude ?? latitude;
      const latestLongitude = this.currentLongitude ?? longitude;
      renderer.setCurrentLocation(latestLatitude, latestLongitude, this.currentMarkerColor(),
        (this.locationVisible() ? this.locationOpacity() / 100 : 0), this.currentMarkerShape());
      // The map was created at the preserved viewport coordinates (latitude,
      // longitude). Do not jump to the selected photo's GPS position here.
      this.applyMapColor();
      this.applyMapOpacity();
      this.applyHillshadeSettings(renderer);
      renderer.map.on('zoomend', () => this.persistZoom(renderer.map.getZoom()));
      renderer.map.on('moveend', () => { this.updateCrosshairCoordinates(); this.scheduleGpxDatabaseViewportRefresh(); });
      renderer.map.on('moveend', () => { void this.updateOnlineMbtilesLabelSource(renderer); });
    this.updateCrosshairCoordinates();
      renderer.map.on('movestart', () => this.resetLastRenderCountsForViewport());
      renderer.map.on('contextmenu', event => this.handleMapContextMenu(event));
      this.updateRouteWaypointMarkers();
      this.persistZoom(renderer.map.getZoom());
      if (this.directoryMarkersEnabled()) void this.scanDirectoryMarkers();
      await this.restoreGpxTrack();
      this.applyOpacitySettings();
      // Mapsforge can finish its first style/tile pass after renderer.ready.
      // Reapply the persisted basemap opacity once the initial viewport is idle.
      renderer.map.once('idle', () => {
        if (generation === this.mapSourceGeneration && this.offlineRenderer === renderer) this.applyMapOpacity();
      });
      window.addEventListener('resize', this.onResize);
    } catch (error) {
      if (generation !== this.mapSourceGeneration) return;
      this.renderInitStatus.set('');
      const message = error instanceof Error ? error.message : String(error);
      this.mapDisplayNotice.set('Mapsforge renderer could not be initialized: ' + message);
      this.recordMapError('Mapsforge initialization', message);
      console.error('[Mapsforge] Initialization failed:', error);
    } finally {
      if (generation === this.mapSourceGeneration) this.renderInitStatus.set('');
    }
  }

  private async createGarminImgMap(latitude: number, longitude: number, generation: number): Promise<void> {
    if (generation !== this.mapSourceGeneration || !this.isGarminImgSource()) return;
    setGarminImgTileProtocolActive(false);
    this.renderInitStatus.set('Render init …');
    if (!this.desktop) {
      this.renderInitStatus.set('');
      this.recordMapError('Garmin IMG', 'Desktop API is not connected.');
      return;
    }
    const maps = this.offlineMaps().filter(map => map.type === 'garmin-img' && map.enabled && map.available);
    if (!maps.length) {
      if (this.garminImgWorkerOpened) {
        this.garminImgWorkerOpened = false;
        await this.desktop.GarminImg.close().catch(error => console.warn('Could not close Garmin IMG renderer after the last map was disabled:', error));
      }
      this.renderInitStatus.set('');
      if (!this.offlineMapsLoaded()) return;
      this.mapDisplayNotice.set('No active Garmin IMG (.img) files. Activate a Garmin map in Offline.');
      this.recordMapError('Garmin IMG', 'No active Garmin IMG maps are loaded.');
      return;
    }
    try {
      await this.desktop.GarminImg.open(maps.map(map => map.filePath));
      this.garminImgWorkerOpened = true;
      if (generation !== this.mapSourceGeneration || !this.isGarminImgSource()) return;
      registerGarminImgTileProtocol(this.desktop, () => this.displayDensityFactor());
      // The independent OsmAnd labels overlay must also be registered for Garmin basemaps.
      registerOsmAndLabelsTileProtocol(this.desktop, () => this.displayDensityFactor());
      setGarminImgTileProtocolActive(true);
      this.mapDisplayNotice.set('');
      const renderer = new OfflineMapRenderer(
        this.mapElement().nativeElement,
        [longitude, latitude],
        this.validZoom(this.zoomLevel()),
        message => {
          if (generation !== this.mapSourceGeneration || /\b(cancelled|canceled)\b/i.test(message)) return;
          this.recordMapError('Garmin IMG rendering', message);
          console.error('[Garmin IMG] Tile rendering error:', message);
        },
        'lumascope', '', 0, 22, undefined, 'shortbread', [], createGarminImgMapStyle(this.mapSource() === 'garmin-img-large' ? 1024 : 256)
      );
      this.offlineRenderer = renderer;
    this.applyGeoNamesPoiSettings(renderer);
      window.dispatchEvent(new CustomEvent('lumascope-osmand-tile-visuals', { detail: { enabled: this.renderVisualsEnabled() } }));
      try {
        await renderer.ready;
      } catch (error) {
        renderer.remove();
        if (this.offlineRenderer === renderer) this.offlineRenderer = null;
        throw error;
      }
      if (generation !== this.mapSourceGeneration || !this.isGarminImgSource()) {
        renderer.remove();
        if (this.offlineRenderer === renderer) this.offlineRenderer = null;
        return;
      }
      renderer.map.on('style.load', () => {
        if (generation === this.mapSourceGeneration && this.offlineRenderer === renderer) this.applyMapOpacity();
      });
      renderer.map.once('idle', () => {
        if (generation === this.mapSourceGeneration && this.offlineRenderer === renderer) {
          this.renderInitStatus.set('');
          this.applyMapOpacity();
          this.applyOpacitySettings();
          // Garmin uses the same independent MBTiles label overlay as the
          // other raster basemaps. Attach it after the first viewport renders
          // so its vector anchor features are queryable.
          void this.updateOnlineMbtilesLabelSource(renderer);
          window.dispatchEvent(new CustomEvent('lumascope-map-display-ready'));
        }
      });
      this.applyMapBoundsVisibility();
      renderer.setCurrentLocation(
        this.currentLatitude ?? latitude, this.currentLongitude ?? longitude,
        this.currentMarkerColor(), this.locationVisible() ? this.locationOpacity() / 100 : 0,
        this.currentMarkerShape()
      );
      renderer.setCurrentPhotoPreview(this.coordinatesAvailable() ? this.currentImagePath : null, this.currentImagePath?.split(/[\\/]/).pop() ?? '');
      this.applyMapColor();
      this.applyMapOpacity();
      this.applyHillshadeSettings(renderer);
      renderer.map.on('zoomend', () => this.persistZoom(renderer.map.getZoom()));
      renderer.map.on('moveend', () => { this.updateCrosshairCoordinates(); this.scheduleGpxDatabaseViewportRefresh(); });
      renderer.map.on('moveend', () => { void this.updateOnlineMbtilesLabelSource(renderer); });
      renderer.map.on('movestart', () => this.resetLastRenderCountsForViewport());
      renderer.map.on('contextmenu', event => this.handleMapContextMenu(event));
      this.updateRouteWaypointMarkers();
      this.updateCrosshairCoordinates();
      this.persistZoom(renderer.map.getZoom());
      if (this.directoryMarkersEnabled()) void this.scanDirectoryMarkers();
      await this.restoreGpxTrack();
      this.applyOpacitySettings();
      window.addEventListener('resize', this.onResize);
    } catch (error) {
      if (generation !== this.mapSourceGeneration) return;
      const message = error instanceof Error ? error.message : String(error);
      this.mapDisplayNotice.set('Garmin IMG renderer could not be initialized: ' + message);
      this.recordMapError('Garmin IMG initialization', message);
      console.error('[Garmin IMG] Initialization failed:', error);
    } finally {
      if (generation === this.mapSourceGeneration) this.renderInitStatus.set('');
    }
  }
  private async createOsmAndMap(latitude: number, longitude: number, generation: number): Promise<void> {
    if (generation !== this.mapSourceGeneration || this.mapSource() !== 'osmand') return;
    this.renderInitStatus.set('Render init …');
    if (!this.desktop) {
      this.renderInitStatus.set('');
      this.recordMapError('OsmAnd', 'Desktop API is not connected.');
      return;
    }
    registerOsmAndLabelsTileProtocol(this.desktop, () => this.displayDensityFactor());

    const osmAndInitStartedAt = Date.now();
    let runtime: Awaited<ReturnType<Desktop['OsmAnd']['getRuntimeStatus']>>;
    try {
      const styleStartedAt = Date.now();
      runtime = await this.desktop.OsmAnd.setRenderingStyle(this.osmAndStyle());
      console.info('[OsmAnd][timing] rendering style configured', {
        style: this.osmAndStyle(),
        durationMs: Date.now() - styleStartedAt
      });
    } catch (error) {
      if (generation === this.mapSourceGeneration) {
        this.renderInitStatus.set('');
        this.recordMapError('OsmAnd runtime', error instanceof Error ? error.message : String(error));
      }
      return;
    }
    if (generation !== this.mapSourceGeneration || this.mapSource() !== 'osmand') return;
    this.mapDisplayNotice.set(!runtime.resourcesAvailable ? 'The OsmAnd resources folder is missing or invalid. Select the extracted resources folder in the Download tab; it must contain rendering_styles/default.render.xml.' : '');
    const missing = [
      !runtime.helperAvailable ? 'render helper: ' + runtime.helperPath : '',
      !runtime.obfAvailable ? 'OBF map: ' + runtime.obfPath : '',
      !runtime.resourcesAvailable ? 'OsmAnd resources: ' + runtime.resourcesPath : '',
      !runtime.styleAvailable ? 'rendering style: ' + runtime.stylePath : ''
    ].filter(Boolean);
    if (missing.length) {
      this.renderInitStatus.set('');
      this.recordMapError('OsmAnd runtime', 'Not ready. Missing ' + missing.join('; ') + '.');
      return;
    }

    registerOsmAndTileProtocol(this.desktop);
    console.info('[OsmAnd][timing] map renderer construction starting', {
      elapsedSinceInitMs: Date.now() - osmAndInitStartedAt,
      zoom: Math.max(2, this.validZoom(this.zoomLevel()))
    });
    const renderer = new OfflineMapRenderer(
      this.mapElement().nativeElement,
      [longitude, latitude],
      Math.max(2, this.validZoom(this.zoomLevel())),
      message => {
        if (generation !== this.mapSourceGeneration) return;
        this.renderInitStatus.set('');
        this.recordMapError('OsmAnd rendering', message);
        console.error('[OsmAnd] Tile rendering error:', message);
      },
      'lumascope', '', 2, 19, undefined, 'shortbread', [], createOsmAndMapStyle()
    );
    this.offlineRenderer = renderer;
    this.applyGeoNamesPoiSettings(renderer);
    window.dispatchEvent(new CustomEvent('lumascope-osmand-tile-visuals', { detail: { enabled: this.renderVisualsEnabled() } }));
    try {
      const rendererReadyStartedAt = Date.now();
      await renderer.ready;
      console.info('[OsmAnd][timing] map renderer ready', {
        rendererReadyMs: Date.now() - rendererReadyStartedAt,
        elapsedSinceInitMs: Date.now() - osmAndInitStartedAt
      });
    } catch (error) {
      renderer.remove();
      if (this.offlineRenderer === renderer) this.offlineRenderer = null;
      if (generation === this.mapSourceGeneration) {
        this.renderInitStatus.set('');
        const message = error instanceof Error ? error.message : String(error);
        this.recordMapError('OsmAnd initialization', message);
        console.error('[OsmAnd] Initialization failed:', error);
      }
      return;
    }
    if (generation !== this.mapSourceGeneration || this.mapSource() !== 'osmand') {
      renderer.remove();
      if (this.offlineRenderer === renderer) this.offlineRenderer = null;
      return;
    }
    renderer.map.on('style.load', () => {
      if (generation === this.mapSourceGeneration && this.offlineRenderer === renderer) this.applyMapOpacity();
    });
    renderer.map.once('idle', () => {
      if (generation === this.mapSourceGeneration && this.offlineRenderer === renderer) this.applyOpacitySettings();
    });
    this.applyMapBoundsVisibility();
    void this.updateOnlineMbtilesLabelSource(renderer);
    renderer.map.on('moveend', () => { void this.updateOnlineMbtilesLabelSource(renderer); });

    const latestLatitude = this.currentLatitude ?? latitude;
    const latestLongitude = this.currentLongitude ?? longitude;
    renderer.setCurrentLocation(
      latestLatitude, latestLongitude, this.currentMarkerColor(),
      (this.locationVisible() ? this.locationOpacity() / 100 : 0), this.currentMarkerShape()
    );
    // The renderer was constructed at the preserved viewport coordinates.
    // latestLatitude/latestLongitude above are only the selected-photo marker;
    // do not recenter the map on the selected photo after a source switch.
    await this.updateActiveObfMapsForViewport(renderer, 'osmand');
    try { renderer.refreshVisibleTiles(); } catch (error) { console.warn('[OsmAnd] Initial visible-tile refresh failed:', error); }
    this.applyMapColor();
    this.applyMapOpacity();
    this.applyHillshadeSettings(renderer);
    renderer.map.on('zoomend', () => this.persistZoom(renderer.map.getZoom()));
    renderer.map.on('moveend', () => { this.updateCrosshairCoordinates(); this.scheduleGpxDatabaseViewportRefresh(); });
    this.updateCrosshairCoordinates();
    let obfViewportTimer: number | null = null;
    let previousObfZoom = renderer.map.getZoom();
    let obfZoomChanged = false;
    renderer.map.on('movestart', () => {
      if (obfViewportTimer !== null) window.clearTimeout(obfViewportTimer);
      this.resetLastRenderCountsForViewport();
    });
    renderer.map.on('moveend', () => {
      const settledZoom = renderer.map.getZoom();
      if (Math.abs(settledZoom - previousObfZoom) > 0.001) {
        previousObfZoom = settledZoom;
        obfZoomChanged = true;
      }
      if (obfViewportTimer !== null) window.clearTimeout(obfViewportTimer);
      obfViewportTimer = window.setTimeout(() => {
        obfViewportTimer = null;
        const cancelObsolete = obfZoomChanged;
        obfZoomChanged = false;
        const cancel = cancelObsolete
          ? this.desktop?.OsmAnd.cancelRendering() ?? Promise.resolve()
          : Promise.resolve();
        void cancel.then(() => this.updateActiveObfMapsForViewport(renderer, 'osmand')).then(() => {
          const source = renderer.map.getSource('osmand') as { setTiles?: (tiles: string[]) => unknown } | undefined;
          if (source?.setTiles) source.setTiles(['osmand://{z}/{x}/{y}?refresh=' + Date.now()]);
        }).catch(error => console.warn('[OsmAnd] Could not refresh viewport OBF tiles:', error));
      }, 180);
    });
    renderer.map.on('contextmenu', event => this.handleMapContextMenu(event));
    this.updateRouteWaypointMarkers();
    this.persistZoom(renderer.map.getZoom());
    if (this.directoryMarkersEnabled()) void this.scanDirectoryMarkers();
    await this.restoreGpxTrack();
    this.applyOpacitySettings();
    window.addEventListener('resize', this.onResize);
  }

  private async updateOnlineMbtilesLabelSource(renderer: OfflineMapRenderer): Promise<void> {
    const request = ++this.onlineMbtilesLabelRequest;
    if (!['online', 'mapsforge', 'mapsforge-large', 'osmand', 'osmand-atlas', 'osmand-atlas-large', 'garmin-img', 'garmin-img-large'].includes(this.mapSource()) || this.offlineRenderer !== renderer) return;
    if (!this.labelsVisible()) {
      this.onlineMbtilesLabelMapId = null;
      renderer.setOnlineMbtilesLabelSource(null);
      renderer.setTextLabelOpacity(0);
      return;
    }
    if (!this.desktop) {
      this.onlineMbtilesLabelMapId = null;
      renderer.setOnlineMbtilesLabelSource(null);
      return;
    }
    const center = renderer.map.getCenter();
    let selected: Awaited<ReturnType<Desktop['OfflineMap']['selectForCoordinates']>> = null;
    try {
      selected = await this.desktop.OfflineMap.selectForCoordinates(center.lat, center.lng);
    } catch (error) {
      console.warn('[OnlineMap] Could not select MBTiles label source:', error);
      return;
    }
    if (request !== this.onlineMbtilesLabelRequest || !['online', 'mapsforge', 'mapsforge-large', 'osmand', 'osmand-atlas', 'osmand-atlas-large', 'garmin-img', 'garmin-img-large'].includes(this.mapSource()) || this.offlineRenderer !== renderer) return;
    const nextId = selected?.id ?? null;
    console.info('[MBTiles Labels] Map source selection:', {
      mapSource: this.mapSource(),
      center: { latitude: center.lat, longitude: center.lng },
      selected: selected ? {
        id: selected.id,
        name: selected.name,
        schema: selected.schema,
        bounds: selected.bounds,
        minZoom: selected.minZoom,
        maxZoom: selected.maxZoom,
        vectorLayers: selected.vectorLayers
      } : null,
      existingVectorSource: !!renderer.map.getSource('shortbread'),
      labelsVisible: this.labelsVisible(),
      opacity: this.labelOpacity()
    });
    // The selected map ID may survive a basemap switch, while the new
    // renderer has no MBTiles vector source yet. Check the actual renderer too.
    if (nextId === this.onlineMbtilesLabelMapId
      && (nextId === null || renderer.map.getSource('shortbread'))) return;
    this.onlineMbtilesLabelMapId = nextId;
    renderer.setOnlineMbtilesLabelSource(selected);
    renderer.setTextLabelOpacity(this.labelsVisible() ? this.labelOpacity() / 100 : 0);
  }

  private async createMap(latitude: number, longitude: number, generation: number): Promise<void> {
    this.beginMapLoading('online');
    this.offlineRenderer?.remove();
    this.offlineRenderer = null;
    this.onlineMbtilesLabelMapId = null;
    this.onlineMbtilesLabelRequest++;
    if (this.desktop) registerOsmAndLabelsTileProtocol(this.desktop, () => this.displayDensityFactor());

    const style = this.styles[this.mapStyle()];
    const renderer = new OfflineMapRenderer(
      this.mapElement().nativeElement,
      [longitude, latitude],
      this.validZoom(this.zoomLevel()),
      message => {
        if (generation !== this.mapSourceGeneration) return;
        this.recordMapError('Online map rendering', message);
        console.error('[OnlineMap] MapLibre rendering error:', message);
      },
      'lumascope', '', 1, 20, undefined, 'shortbread', [],
      createOnlineMapStyle(style.url, style.attribution, style.maxNativeZoom ?? style.maxZoom)
    );
    this.offlineRenderer = renderer;
    this.applyGeoNamesPoiSettings(renderer);
    try {
      await renderer.ready;
    } catch (error) {
      renderer.remove();
      if (this.offlineRenderer === renderer) this.offlineRenderer = null;
      if (generation === this.mapSourceGeneration) {
        this.finishMapLoading('online');
        const message = error instanceof Error ? error.message : String(error);
        this.recordMapError('Online map initialization', message);
        this.mapDisplayNotice.set('Online map renderer could not be initialized: ' + message);
        console.error('[OnlineMap] Initialization failed:', error);
      }
      return;
    }
    if (generation !== this.mapSourceGeneration || this.mapSource() !== 'online') {
      renderer.remove();
      if (this.offlineRenderer === renderer) this.offlineRenderer = null;
      return;
    }

    renderer.map.setMinZoom(1);
    renderer.map.setMaxZoom(20);
    renderer.map.on('contextmenu', event => this.handleMapContextMenu(event));
    renderer.map.on('movestart', this.suspendGpxViewportRendering);
    renderer.map.on('moveend', this.refreshGpxViewport);
    renderer.map.on('moveend', () => {
      this.updateOnlineCenterTileUrl();
      this.applyDirectoryPhotoMarkers();
      this.updateCrosshairCoordinates();
      this.scheduleGpxDatabaseViewportRefresh();
      void this.updateOnlineMbtilesLabelSource(renderer);
    });
    renderer.map.on('zoomend', () => {
      this.updateOnlineCenterTileUrl();
      this.persistZoom(renderer.map.getZoom());
      this.applyDirectoryPhotoMarkers();
    });
    renderer.map.once('idle', () => {
      if (generation !== this.mapSourceGeneration || this.offlineRenderer !== renderer) return;
      // Apply the persisted basemap opacity after the first complete online
      // viewport is rendered; the initial style can otherwise remain opaque.
      this.applyMapOpacity();
      this.finishMapLoading('online');
      window.dispatchEvent(new CustomEvent('lumascope-map-display-ready'));
    });
    void this.updateOnlineMbtilesLabelSource(renderer);

    const latestLatitude = this.currentLatitude ?? latitude;
    const latestLongitude = this.currentLongitude ?? longitude;
    renderer.setCurrentLocation(
      latestLatitude, latestLongitude, this.currentMarkerColor(),
      (this.coordinatesAvailable() && this.locationVisible() ? this.locationOpacity() / 100 : 0),
      this.currentMarkerShape()
    );
    renderer.setCurrentPhotoPreview(this.coordinatesAvailable() ? this.currentImagePath : null, this.currentImagePath?.split(/[\\/]/).pop() ?? '');
    this.applyMapBoundsVisibility();
    this.updateRouteWaypointMarkers();
    this.updateOnlineCenterTileUrl();
    this.updateCrosshairCoordinates();
    this.applyMapColor();
    this.applyMapOpacity();
    this.applyHillshadeSettings(renderer);
    if (this.directoryMarkersEnabled()) void this.scanDirectoryMarkers();
    await this.restoreGpxTrack();
    if (generation !== this.mapSourceGeneration || this.offlineRenderer !== renderer) return;
    this.applyOpacitySettings();
    window.addEventListener('resize', this.onResize);
  }

  private readonly styles: Record<MapStyle, { url: string; attribution: string; maxZoom: number; maxNativeZoom?: number }> = {
    standard: { url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors', maxZoom: 20, maxNativeZoom: 19 },
    satellite: { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', attribution: 'Tiles &copy; Esri', maxZoom: 20, maxNativeZoom: 19 },
    cycling: { url: 'https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png', attribution: '&copy; OpenStreetMap contributors · CyclOSM', maxZoom: 20 },
    topographic: { url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', attribution: '&copy; OpenStreetMap contributors · OpenTopoMap', maxZoom: 20, maxNativeZoom: 17 },
    humanitarian: { url: 'https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png', attribution: '&copy; OpenStreetMap contributors · HOT', maxZoom: 20, maxNativeZoom: 19 },
    'basemap-standard': { url: 'https://mapsneu.wien.gv.at/basemap/geolandbasemap/normal/google3857/{z}/{y}/{x}.png', attribution: 'Datenquelle: <a href="https://basemap.at/" target="_blank" rel="noopener noreferrer">basemap.at</a>', maxZoom: 20, maxNativeZoom: 19 },
    'basemap-gray': { url: 'https://mapsneu.wien.gv.at/basemap/bmapgrau/normal/google3857/{z}/{y}/{x}.png', attribution: 'Datenquelle: <a href="https://basemap.at/" target="_blank" rel="noopener noreferrer">basemap.at</a>', maxZoom: 20, maxNativeZoom: 15 },
    'basemap-orthofoto': { url: 'https://mapsneu.wien.gv.at/basemap/bmaporthofoto30cm/normal/google3857/{z}/{y}/{x}.jpeg', attribution: 'Datenquelle: <a href="https://basemap.at/" target="_blank" rel="noopener noreferrer">basemap.at</a>', maxZoom: 20, maxNativeZoom: 19 }
  };
  private readonly filters: Record<MapColor, string> = {
    original: 'none', light: 'brightness(1.12) saturate(.82)', 'extra-light': 'brightness(1.3) saturate(.72) contrast(.94)',
    'ultra-light': 'brightness(1.48) saturate(.64) contrast(.9)', dark: 'brightness(.68) contrast(1.16) saturate(.82)',
    grayscale: 'grayscale(1)', pastel: 'saturate(.62) brightness(1.12) contrast(.88)',
    contrast: 'saturate(1.35) contrast(1.22)', night: 'brightness(.48) contrast(1.35) saturate(.72) hue-rotate(12deg)'
  };

  private restoreLabelVisibilityForMapSource(source: MapSourceId): void {
    this.labelsVisible.set(this.mbtilesLabelsVisibleBySource()[source] ?? (this.readSetting('labelsVisible', 'true') === 'true'));
    this.osmAndLabelsVisible.set(this.osmAndLabelsVisibleBySource()[source] ?? (this.readSetting('osmAndLabelsVisible', 'false') === 'true'));
  }

  protected readonly changeMapSource = (value: string): void => {
    if (value !== 'online' && value !== 'offline' && value !== 'osmand' && value !== 'osmand-atlas' && value !== 'osmand-atlas-large' && value !== 'mapsforge' && value !== 'mapsforge-large' && value !== 'garmin-img' && value !== 'garmin-img-large') return;
    // MBTiles selection is validated against enabled maps and geographic bounds during initialization.
    const nextSource = value;
    const previousSource = this.mapSource();
    // Preserve the actual map viewport, not the current photo's GPS position.
    // A user may have navigated to a search result (e.g. Volkstheater) while
    // the selected photo is elsewhere (e.g. Stockerau).
    const visibleMapCenter = this.currentMapCenter();
    const visibleMapZoom = this.offlineRenderer?.map.getZoom();
    const nextCenter = visibleMapCenter
      ?? (this.currentLatitude !== null && this.currentLongitude !== null
        ? { lat: this.currentLatitude, lng: this.currentLongitude }
        : null);
    if (visibleMapZoom !== undefined && Number.isFinite(visibleMapZoom)) {
      this.zoomLevel.set(this.validZoom(visibleMapZoom));
      this.persistZoom(this.validZoom(visibleMapZoom));
    }
    // Stop late requests from a map instance that is being replaced.
    setMapsforgeTileProtocolActive(false);
    setGarminImgTileProtocolActive(false);
    if (nextSource !== 'offline') this.mapDisplayNotice.set('');
    // Keep the switch feedback identical to the map-source names in the
    // source picker (including its "tile" wording).
    const nextSourceName: Record<MapSourceId, string> = {
      online: 'Online map',
      offline: 'MBTiles',
      osmand: 'OsmAnd (no labels)',
      'osmand-atlas': 'OsmAnd Atlas (tile 256)',
      'osmand-atlas-large': 'OsmAnd Atlas (tile 1024)',
      mapsforge: 'MapsForge (tile 256)',
      'mapsforge-large': 'MapsForge (tile 1024)',
      'garmin-img': 'Garmin IMG (tile 256)',
      'garmin-img-large': 'Garmin IMG (tile 1024)'
    };
    this.renderInitStatus.set(previousSource !== nextSource
      ? 'Switching to ' + nextSourceName[nextSource] + '…'
      : '');
    if (this.mapLoadingTimer !== null) {
      clearTimeout(this.mapLoadingTimer);
      this.mapLoadingTimer = null;
    }
    if (previousSource !== nextSource
      && this.isOsmAndAtlasSource(previousSource)
      && this.isOsmAndAtlasSource(nextSource)
      && this.offlineRenderer && this.desktop) {
      // The 256px and 1024px Atlas variants share the same MapLibre instance.
      // Replace only the raster source so the WebGL context and all overlays survive.
      const renderer = this.offlineRenderer;
      const generation = ++this.mapSourceGeneration;
      const desktop = this.desktop;
      this.mapSource.set(nextSource);
      this.saveSetting('source', nextSource);
      this.restoreLabelVisibilityForMapSource(nextSource);
      this.onlineCenterTileUrl.set('');
      this.renderInitStatus.set('Switching to ' + nextSourceName[nextSource] + '…');
      registerOsmAndAtlasTileProtocol(desktop, () => this.displayDensityFactor(), () => this.atlasDetailZoom(), () => this.offlineRenderer?.map.getCenter().toArray() ?? null);
      registerOsmAndAtlasLargeTileProtocol(desktop, () => this.displayDensityFactor(), () => this.atlasDetailZoom(), () => this.offlineRenderer?.map.getCenter().toArray() ?? null);
      registerOsmAndLabelsTileProtocol(desktop, () => this.displayDensityFactor());

      this.rendererTransition = this.rendererTransition.then(async () => {
        console.info('[MapSource][renderer-identity]', {
          from: previousSource, to: nextSource,
          rendererId: renderer.diagnosticInstanceId,
          mapStyleLoaded: renderer.map.isStyleLoaded()
        });
        await desktop.OsmAndAtlas.cancelPendingRendering();
        if (generation !== this.mapSourceGeneration || this.offlineRenderer !== renderer) return;
        await this.updateActiveObfMapsForViewport(renderer, nextSource);
        if (generation !== this.mapSourceGeneration || this.offlineRenderer !== renderer) return;
        if (!renderer.switchOsmAndAtlasTileSize(nextSource === 'osmand-atlas-large')) {
          throw new Error('The active MapLibre renderer is not using an OsmAnd Atlas tile source.');
        }
        renderer.refreshVisibleTiles();
      }).catch(error => {
        if (generation !== this.mapSourceGeneration) return;
        this.renderInitStatus.set('');
        this.recordMapError('OsmAnd Atlas source switch', error instanceof Error ? error.message : String(error));
        console.error('[OsmAnd Atlas] Could not switch tile size:', error);
      });
      return;
    }

    let rendererRetainedForTransition = false;
    if (previousSource !== nextSource) {
      // All supported basemaps share one MapLibre instance. Only the basemap
      // source/layers and the corresponding native tile provider are switched.
      const retainedBasemapSources = (source: string): boolean =>
        source === 'online' || source === 'offline' || this.isOsmAndAtlasSource(source) || this.isMapsforgeSource(source) || this.isGarminImgSource(source);
      const retainRenderer = !!this.offlineRenderer
        && retainedBasemapSources(previousSource) && retainedBasemapSources(nextSource);
      rendererRetainedForTransition = retainRenderer;
      this.rendererTransition = this.rendererTransition.then(async () => {
        if (this.isGarminImgSource(previousSource) && !this.isGarminImgSource(nextSource) && this.garminImgWorkerOpened) {
          this.garminImgWorkerOpened = false;
          await this.desktop?.GarminImg.close();
        }
        if (retainRenderer) {
          const renderer = this.offlineRenderer;
          const desktop = this.desktop;
          if (!renderer || !desktop) throw new Error('The active MapLibre renderer or Desktop API is unavailable.');
          if (this.mapSource() !== nextSource) return;

          if (this.isOsmAndAtlasSource(previousSource)) {
            await desktop.OsmAndAtlas.cancelPendingRendering();
          }

          if (nextSource === 'offline') {
            const center = nextCenter ?? this.currentMapCenter();
            if (!center) throw new Error('The current map center is unavailable.');
            const selected = await desktop.OfflineMap.selectForCoordinates(center.lat, center.lng);
            if (!selected) throw new Error('No active MBTiles map covers the current map center.');
            if (this.mapSource() !== nextSource || this.offlineRenderer !== renderer) return;
            this.onlineMbtilesLabelMapId = null;
            this.onlineMbtilesLabelRequest++;
            renderer.setOnlineMbtilesLabelSource(null);
            const boundsValues = selected.bounds?.split(',').map(Number) ?? [];
            const bounds = boundsValues.length === 4 && boundsValues.every(Number.isFinite)
              ? boundsValues as [number, number, number, number] : undefined;
            this.beginMapLoading('offline');
            if (!renderer.switchOfflineVectorBasemap(
              this.offlineMapStyle(), selected.id, selected.minZoom, selected.maxZoom,
              bounds, selected.schema ?? 'shortbread', selected.vectorLayers ?? []
            )) {
              throw new Error('Could not replace the active basemap with the selected MBTiles map.');
            }
            this.currentOfflineMapId = selected.id;
            this.activeOfflineMapId.set(selected.id);
            this.offlineMapStatus.set(selected);
            this.mapDisplayNotice.set('');
            renderer.setCurrentLocation(
              this.currentLatitude ?? center.lat, this.currentLongitude ?? center.lng,
              this.currentMarkerColor(), this.locationVisible() ? this.locationOpacity() / 100 : 0,
              this.currentMarkerShape()
            );
            renderer.setCurrentPhotoPreview(this.coordinatesAvailable() ? this.currentImagePath : null, this.currentImagePath?.split(/[\\/]/).pop() ?? '');
            this.applyMapBoundsVisibility();
            this.applyMapColor();
            this.applyMapOpacity();
            this.applyHillshadeSettings(renderer);
            this.applyOpacitySettings();
            renderer.map.once('idle', () => {
              if (this.offlineRenderer !== renderer || this.mapSource() !== nextSource) return;
              this.applyMapOpacity();
              this.finishMapLoading('offline');
              window.dispatchEvent(new CustomEvent('lumascope-map-display-ready'));
            });
          } else if (nextSource === 'online') {
            if (previousSource !== 'offline') {
              this.onlineMbtilesLabelMapId = null;
              this.onlineMbtilesLabelRequest++;
              renderer.setOnlineMbtilesLabelSource(null);
            }
            const style = this.styles[this.mapStyle()];
            this.beginMapLoading('online');
            if (!renderer.switchOnlineRasterBasemap(style.url, style.attribution, style.maxNativeZoom ?? style.maxZoom)) {
              throw new Error('Could not replace the active basemap with the online map source.');
            }
            this.currentOfflineMapId = null;
            this.activeOfflineMapId.set(null);
            this.offlineMapStatus.set(null);
            this.mapDisplayNotice.set('');
            this.onlineCenterTileUrl.set('');
            renderer.setCurrentLocation(
              this.currentLatitude ?? nextCenter?.lat ?? 0, this.currentLongitude ?? nextCenter?.lng ?? 0,
              this.currentMarkerColor(), this.coordinatesAvailable() && this.locationVisible() ? this.locationOpacity() / 100 : 0,
              this.currentMarkerShape()
            );
            renderer.setCurrentPhotoPreview(this.coordinatesAvailable() ? this.currentImagePath : null, this.currentImagePath?.split(/[\\/]/).pop() ?? '');
            this.applyMapColor();
            this.applyMapOpacity();
            this.applyHillshadeSettings(renderer);
            this.applyOpacitySettings();
            void this.updateOnlineMbtilesLabelSource(renderer);
            renderer.map.once('idle', () => {
              if (this.offlineRenderer !== renderer || this.mapSource() !== nextSource) return;
              this.applyMapOpacity();
              this.finishMapLoading('online');
              window.dispatchEvent(new CustomEvent('lumascope-map-display-ready'));
            });
          } else {
            if (previousSource !== 'offline') {
              this.onlineMbtilesLabelMapId = null;
              this.onlineMbtilesLabelRequest++;
              renderer.setOnlineMbtilesLabelSource(null);
            }
            if (this.isGarminImgSource(nextSource)) {
              const maps = this.offlineMaps().filter(map => map.type === 'garmin-img' && map.enabled && map.available);
              if (!maps.length) throw new Error('No active Garmin IMG (.img) files are available.');
              await desktop.GarminImg.open(maps.map(map => map.filePath));
              this.garminImgWorkerOpened = true;
              registerGarminImgTileProtocol(desktop, () => this.displayDensityFactor());
              setGarminImgTileProtocolActive(true);
            } else if (this.isMapsforgeSource(nextSource)) {
              const maps = this.offlineMaps().filter(map => map.type === 'mapsforge' && map.enabled && map.available);
              if (!maps.length) throw new Error('No active Mapsforge .map files are available.');
              await desktop.Mapsforge.open(maps.map(map => map.filePath), this.mapsforgeThemePath() || null, this.displayDensityFactor());
              this.mapsforgeWorkerOpened = true;
              registerMapsforgeTileProtocol(desktop);
              setMapsforgeTileProtocolActive(true);
            } else {
              const runtime = await desktop.OsmAndAtlas.getRuntimeStatus();
              const missing = [
                !runtime.helperAvailable ? 'render helper' : '',
                !runtime.obfAvailable ? 'OBF map' : '',
                !runtime.resourcesAvailable ? 'OsmAnd resources' : '',
                !runtime.styleAvailable ? 'rendering style' : ''
              ].filter(Boolean);
              if (missing.length) throw new Error('OsmAnd Atlas is not ready. Missing ' + missing.join('; ') + '.');
              registerOsmAndAtlasTileProtocol(desktop, () => this.displayDensityFactor(), () => this.atlasDetailZoom(), () => this.offlineRenderer?.map.getCenter().toArray() ?? null);
              registerOsmAndAtlasLargeTileProtocol(desktop, () => this.displayDensityFactor(), () => this.atlasDetailZoom(), () => this.offlineRenderer?.map.getCenter().toArray() ?? null);
              registerOsmAndLabelsTileProtocol(desktop, () => this.displayDensityFactor());
              await this.updateActiveObfMapsForViewport(renderer, nextSource as 'osmand-atlas' | 'osmand-atlas-large');
            }

            if (this.offlineRenderer !== renderer || this.mapSource() !== nextSource) return;
            const protocol: 'mapsforge' | 'mapsforge-large' | 'osmand-atlas' | 'osmand-atlas-large' | 'garmin-img' | 'garmin-img-large' = nextSource as 'mapsforge' | 'mapsforge-large' | 'osmand-atlas' | 'osmand-atlas-large' | 'garmin-img' | 'garmin-img-large';
            if (!renderer.switchOfflineRasterBasemap(protocol)) {
              throw new Error('Could not replace the active raster basemap in the existing MapLibre style.');
            }
            if (this.isOsmAndAtlasSource(nextSource)) renderer.refreshVisibleTiles();
            this.applyMapBoundsVisibility();
            this.applyMapOpacity();
            this.applyHillshadeSettings(renderer);
            this.applyOpacitySettings();
            renderer.setCurrentLocation(
              this.currentLatitude ?? nextCenter?.lat ?? 0,
              this.currentLongitude ?? nextCenter?.lng ?? 0,
              this.currentMarkerColor(),
              this.locationVisible() ? this.locationOpacity() / 100 : 0,
              this.currentMarkerShape()
            );
            void this.updateOnlineMbtilesLabelSource(renderer);
            renderer.map.once('idle', () => {
              if (this.offlineRenderer !== renderer || this.mapSource() !== nextSource) return;
              this.applyMapOpacity();
              this.renderInitStatus.set('');
              window.dispatchEvent(new CustomEvent('lumascope-map-display-ready'));
            });
          }
          console.info('[MapSource][timing] retained MapLibre renderer across source switch', {
            from: previousSource, to: nextSource,
            rendererId: renderer.diagnosticInstanceId
          });
          return;
        }

        if (this.isOsmAndAtlasSource(previousSource)) {
          if (this.isOsmAndAtlasSource(nextSource)) {
            await this.desktop?.OsmAndAtlas.cancelPendingRendering();
          } else {
            await this.desktop?.OsmAndAtlas.cancelRendering();
            await this.desktop?.OsmAndAtlas.shutdown();
          }
        }
        if (previousSource === 'osmand' && nextSource !== 'osmand') {
          await this.desktop?.OsmAnd.shutdown();
        }
        const nextUsesRetainedOfflineRenderer = this.isMapsforgeSource(nextSource) || this.isOsmAndAtlasSource(nextSource) || this.isGarminImgSource(nextSource);
        if (!nextUsesRetainedOfflineRenderer && this.mapsforgeWorkerOpened) {
          this.mapsforgeWorkerOpened = false;
          await this.desktop?.Mapsforge.close();
        }
        if (!nextUsesRetainedOfflineRenderer && this.garminImgWorkerOpened) {
          this.garminImgWorkerOpened = false;
          await this.desktop?.GarminImg.close();
        }
      }).finally(() => {
        // Retained basemap transitions keep the existing MapLibre instance alive.
        if (retainRenderer) return;
        if (nextCenter && this.offlineRenderer) {
          const renderer = this.offlineRenderer;
          const teardownStartedAt = performance.now();
          console.info('[MapSource][timing] renderer teardown starting', {
            from: previousSource, to: nextSource,
            mapsforgeWorkerOpened: this.mapsforgeWorkerOpened
          });
          renderer.remove();
          console.info('[MapSource][timing] renderer teardown completed', {
            from: previousSource, to: nextSource,
            durationMs: Math.round(performance.now() - teardownStartedAt)
          });
          if (this.offlineRenderer === renderer) this.offlineRenderer = null;
          this.clearDirectoryMarkers();
        }
      }).catch(error => {
        this.renderInitStatus.set('');
        this.recordMapError('Map source switch', error instanceof Error ? error.message : String(error));
        console.error('[MapSource] Could not switch map source:', error);
        // If an in-place transition cannot complete, discard the partially
        // switched map and fall back to a clean initialization of the target.
        if (retainRenderer && this.offlineRenderer) {
          this.offlineRenderer.remove();
          this.offlineRenderer = null;
          this.clearDirectoryMarkers();
          if (nextSource === 'offline') {
            // Do not fall back through initialize(): its photo-location path
            // may move the camera away from the viewport the user preserved.
            this.mapDisplayNotice.set('MBTiles could not be activated at the current map position.');
          } else if (nextCenter) {
            window.setTimeout(() => {
              if (this.mapSource() === nextSource && !this.offlineRenderer) {
                void this.initialize(nextCenter.lat, nextCenter.lng);
              }
            }, 0);
          }
        }
      });
    }
    this.mapSourceGeneration++;
    this.mapInitialization = null;
    this.mapSource.set(nextSource); this.saveSetting('source', nextSource);
    this.restoreLabelVisibilityForMapSource(nextSource);
    if (nextSource !== 'online') this.onlineCenterTileUrl.set('');
    if (this.isOsmAndAtlasSource(nextSource) || nextSource === 'osmand') {
      // When the app started in Mapsforge/online mode, defer the OsmAnd style
      // directory scan until the user explicitly switches to an OsmAnd source.
      if (!this.osmAndStyles().length && this.desktop) {
        void this.desktop.OsmAndAtlas.getRenderingStyles().then(styles => {
          if (this.mapSource() !== 'osmand' && !this.isOsmAndAtlasSource()) return;
          const selectedStyle = styles.find(style => style.fileName === this.osmAndStyle())
            ?? styles.find(style => style.fileName === 'default.render.xml')
            ?? styles[0];
          this.osmAndStyles.set(styles.map(style => ({
            ...style, selected: !!selectedStyle && style.fileName === selectedStyle.fileName
          })));
          if (selectedStyle) this.osmAndStyle.set(selectedStyle.fileName);
        }).catch(error => {
          console.warn('[OsmAnd Atlas] Could not load rendering styles:', error);
        });
      }
      // MBTiles label visibility is a user preference and must not be reset
      // automatically when switching map sources.
    }
    if (nextSource !== 'offline') {
      this.currentOfflineMapId = null;
      this.activeOfflineMapId.set(null);
      this.offlineMapStatus.set(null);
    }
    if (nextCenter && !rendererRetainedForTransition) {
      // Same-source reinitialization has no renderer transition to wait for.
      if (previousSource === nextSource) {
        this.offlineRenderer?.remove();
        this.offlineRenderer = null;
        this.clearDirectoryMarkers();
      }
      void this.initialize(nextCenter.lat, nextCenter.lng);
    }
  };
  protected readonly changeOfflineMapStyle = (value: string): void => {
    if (value !== 'lumascope' && value !== 'versatiles-colorful' && value !== 'versatiles-neutrino') return;
    if (value === this.offlineMapStyle()) return;
    this.offlineMapStyle.set(value);
    this.saveSetting('offlineStyle', value);
    if (this.mapSource() !== 'offline' || this.currentLatitude === null || this.currentLongitude === null) return;
    this.mapSourceGeneration++;
    this.mapInitialization = null;
    this.offlineRenderer?.remove();
    this.offlineRenderer = null;
    void this.initialize(this.currentLatitude, this.currentLongitude);
  };
  protected readonly changeOsmAndStyle = async (fileName: string): Promise<void> => {
    if (!this.osmAndStyles().some(style => style.fileName === fileName) || fileName === this.osmAndStyle()) return;
    if (!this.desktop) return;
    const changeGeneration = ++this.osmAndStyleChangeGeneration;
    try {
      // One shared style selection for both renderers. OsmAnd Atlas persists
      // it in config.json; both renderers are always updated to the same file.
      await Promise.all([
        this.desktop.OsmAndAtlas.setRenderingStyle(fileName),
        this.desktop.OsmAnd.setRenderingStyle(fileName)
      ]);
      // Rapid consecutive selections are serialized by the main process.
      // Only the latest selection may rebuild the map and update the UI.
      if (changeGeneration !== this.osmAndStyleChangeGeneration) return;
      this.osmAndStyle.set(fileName);
      this.osmAndStyles.update(styles => styles.map(style => ({ ...style, selected: style.fileName === fileName })));
      if ((this.mapSource() === 'osmand' || this.isOsmAndAtlasSource())
        && this.currentLatitude !== null && this.currentLongitude !== null) {
        this.mapSourceGeneration++;
        this.mapInitialization = null;
        this.offlineRenderer?.remove();
        this.offlineRenderer = null;
        void this.initialize(this.currentLatitude, this.currentLongitude);
      }
      void this.refreshOsmAndTileCache();
    } catch (error) {
      console.error('Could not change OsmAnd rendering style:', error);
      this.recordMapError('OsmAnd rendering style', error instanceof Error ? error.message : String(error));
    }
  };

  private async enrichObfMetadata(
    maps: import('internal-api').OfflineMapStatus[],
    resourcesAvailable?: boolean
  ): Promise<import('internal-api').OfflineMapStatus[]> {
    // OBF metadata is needed only by the OsmAnd renderers (viewport and
    // zoom-level selection). Mapsforge, MBTiles and online startup must not
    // launch the native OsmAnd metadata helper in the background.
    if (this.mapSource() !== 'osmand' && !this.isOsmAndAtlasSource()) return maps;
    const obfMaps = maps.filter(map => map.type === 'obf' && map.available);
    if (!obfMaps.length || obfMaps.every(map => map.obfMetadataAvailable !== undefined)) return maps;
    try {
      const desktop = this.desktop;
      if (!desktop) return maps;
      const available = resourcesAvailable ?? (await desktop.OsmAndAtlas.getRuntimeStatus()).resourcesAvailable;
      if (!available) return maps;
      const metadata = await desktop.OsmAndAtlas.getObfMetadata(obfMaps.map(map => map.filePath));
      const byPath = new Map(metadata.map(item => [item.filePath.toLocaleLowerCase(), item]));
      return maps.map(map => {
        if (map.type !== 'obf') return map;
        const item = byPath.get(map.filePath.toLocaleLowerCase());
        if (!item) return { ...map, minZoom: 0, maxZoom: 0, bounds: null, obfMetadataAvailable: false, obfMetadataError: 'OsmAnd Core returned no metadata for this file.' };
        return {
          ...map,
          minZoom: item.metadataAvailable ? item.minZoom ?? 0 : 0,
          maxZoom: item.metadataAvailable ? item.maxZoom ?? 0 : 0,
          bounds: item.metadataAvailable ? item.bounds ?? null : null,
          obfMetadataAvailable: item.metadataAvailable,
          obfSectionCount: item.sectionCount,
          obfSections: item.sections,
          obfIsBasemap: item.isBasemap,
          obfMetadataError: item.error
        };
      });
    } catch (error) {
      console.warn('[OfflineMap] Could not read OBF metadata from OsmAnd Core:', error);
      return maps.map(map => map.type === 'obf'
        ? { ...map, minZoom: 0, maxZoom: 0, bounds: null, obfMetadataAvailable: false,
            obfMetadataError: error instanceof Error ? error.message : String(error) }
        : map);
    }
  }

  private mergeObfMetadata(maps: import('internal-api').OfflineMapStatus[]): import('internal-api').OfflineMapStatus[] {
    const previous = new Map(this.offlineMaps().map(map => [map.id, map]));
    return maps.map(map => {
      const old = previous.get(map.id);
      return map.type === 'obf' && old?.obfMetadataAvailable !== undefined
        ? { ...map, minZoom: old.minZoom, maxZoom: old.maxZoom, bounds: old.bounds,
            obfMetadataAvailable: old.obfMetadataAvailable, obfSectionCount: old.obfSectionCount,
            obfSections: old.obfSections, obfIsBasemap: old.obfIsBasemap, obfMetadataError: old.obfMetadataError }
        : map;
    });
  }

  protected obfMetadataTooltip(map: import('internal-api').OfflineMapStatus): string {
    if (!map.obfMetadataAvailable) return map.obfMetadataError || 'OBF metadata unavailable';
    const sections = map.obfSections ?? [];
    const details = sections.map(section =>
      section.name + ' (' + section.minZoom + '–' + section.maxZoom + ')');
    if (map.obfIsBasemap) details.unshift('Basemap');
    return details.length ? details.join(' · ') : (map.obfSectionCount ?? 0) + ' map section(s)';
  }

  private async updateActiveObfMapsForViewport(
    renderer: OfflineMapRenderer,
    source: 'osmand' | 'osmand-atlas' | 'osmand-atlas-large'
  ): Promise<void> {
    const desktop = this.desktop;
    if (!desktop || this.offlineRenderer !== renderer || this.mapSource() !== source) return;
    const viewport = renderer.map.getBounds();
    const west = viewport.getWest();
    const east = viewport.getEast();
    const south = viewport.getSouth();
    const north = viewport.getNorth();
    const longitudeSpan = Math.min(360, Math.max(0.1, east - west));
    const latitudeSpan = Math.max(0.1, north - south);
    // Keep a 20% geographic overscan so adjacent regional files are ready
    // before the user pans across their border.
    const paddedWest = west - longitudeSpan * 0.2;
    const paddedEast = east + longitudeSpan * 0.2;
    const paddedSouth = Math.max(-85.0511, south - latitudeSpan * 0.2);
    const paddedNorth = Math.min(85.0511, north + latitudeSpan * 0.2);
    const renderZoom = Math.floor(renderer.map.getZoom()) + (source === 'osmand' ? 1 : 0);
    const parseBounds = (value: string | null | undefined): [number, number, number, number] | null => {
      const numbers = value?.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
      return numbers.length === 4 && numbers.every(Number.isFinite)
        ? [numbers[0], numbers[1], numbers[2], numbers[3]] : null;
    };
    const longitudeIntersects = (mapWest: number, mapEast: number): boolean => {
      const mapSegments = mapWest <= mapEast ? [[mapWest, mapEast]] : [[mapWest, 180], [-180, mapEast]];
      const viewSegments = paddedEast - paddedWest >= 360
        ? [[-180, 180]]
        : paddedWest < -180
          ? [[paddedWest + 360, 180], [-180, paddedEast]]
          : paddedEast > 180
            ? [[paddedWest, 180], [-180, paddedEast - 360]]
            : [[paddedWest, paddedEast]];
      return mapSegments.some(([a, b]) => viewSegments.some(([c, d]) => a <= d && b >= c));
    };
    const intersects = (value: string | null | undefined): boolean => {
      const bounds = parseBounds(value);
      if (!bounds) return false;
      const [mapWest, mapSouth, mapEast, mapNorth] = bounds;
      return mapSouth <= paddedNorth && mapNorth >= paddedSouth
        && longitudeIntersects(mapWest, mapEast);
    };
    const enabledMaps = this.offlineMaps().filter(map =>
      map.type === 'obf' && map.enabled && map.available && !!map.filePath);
    if (!enabledMaps.length) {
      // Offline Files may still be loading while the first map tiles are requested.
      // Do not replace the manager's configured active OBF set with an empty list.
      console.info('[OsmAnd] Viewport OBF selection deferred: no enabled OBF entries are loaded yet.');
      return;
    }
    let selected: typeof enabledMaps;
    if (!this.optimizedObfSelectionEnabled()) {
      // Compatibility mode: pass every enabled OBF file to the renderer,
      // matching the pre-viewport-selection behavior.
      selected = enabledMaps;
    } else {
      const basemaps = enabledMaps.filter(map => map.obfIsBasemap
        || /world[_ -]?basemap|world[_ -]?map/i.test((map.fileName || '') + ' ' + map.name));
      const regionalMaps = enabledMaps.filter(map => !basemaps.includes(map) && (() => {
        const levels = (map.obfSections ?? []).flatMap(section => section.levels ?? []);
        if (levels.length) {
          return levels.some(level => renderZoom >= level.minZoom && renderZoom <= level.maxZoom
            && intersects(level.bounds));
        }
        return renderZoom >= (map.minZoom || 0) && renderZoom <= (map.maxZoom || 30)
          && intersects(map.bounds);
      })());
      selected = [...regionalMaps, ...basemaps];
      if (!regionalMaps.length && !basemaps.length) {
        // Older/partially indexed OBF files remain usable as a conservative fallback.
        selected = enabledMaps.filter(map => !map.obfMetadataAvailable || intersects(map.bounds));
      }
      if (!selected.length && enabledMaps.length) selected = enabledMaps;
    }
    const selectedIds = selected.map(map => map.id);
    this.viewportObfMapIds.set(selectedIds);
    const paths = selected.map(map => map.filePath);
    try {
      if (this.isOsmAndAtlasSource(source)) await desktop.OsmAndAtlas.setActiveObfMaps(paths);
      else await desktop.OsmAnd.setActiveObfMaps(paths);
    } catch (error) {
      console.warn('[OsmAnd] Could not update viewport OBF selection:', error);
    }
  }

  protected readonly checkOffline = async (): Promise<void> => {
    const desktop = this.desktop;
    if (!desktop || this.offlineFilesCheckBusy()) return;
    this.offlineFilesCheckBusy.set(true);
    this.offlineFilesChecked.set(false);
    this.offlineFilesCheckStatus.set('Checking offline files and resource status…');
    try {
      const [maps, hillshade, valhalla, osmandStatus, atlasStatus] = await Promise.all([
        desktop.OfflineMap.checkFiles(),
        desktop.OsmAndAtlas.getHillshadeDatabases(),
        desktop.Valhalla.getRuntimeStatus(),
        desktop.OsmAnd.getRuntimeStatus(),
        desktop.OsmAndAtlas.getRuntimeStatus()
      ]);
      const mapsWithMetadata = await this.enrichObfMetadata(maps, atlasStatus.resourcesAvailable);
      this.offlineMaps.set(mapsWithMetadata);
      this.offlineMapsLoaded.set(true);
      this.applyMapBoundsVisibility();
      this.hillshadeDatabases.set(hillshade);
      this.valhallaConfigurations.set(valhalla.configurations ?? []);
      if (valhalla.configPath) this.routeValhallaConfigPath.set(valhalla.configPath);
      this.osmAndResourcesPath.set(osmandStatus.resourcesPath || atlasStatus.resourcesPath || '');
      this.osmAndResourcesError.set(osmandStatus.resourcesAvailable && atlasStatus.resourcesAvailable ? '' : 'The configured OsmAnd resources folder is missing or unavailable.');
      this.refreshOfflineMapDuplicateIndex(maps);
      this.refreshHillshadeDuplicateIndex(hillshade);
      this.refreshValhallaDuplicateIndex(valhalla.configurations ?? []);
      this.updateHillshadePresetFromSelection(hillshade);
      this.mapsforgeThemeDuplicatePaths.set(new Set());
      this.mapsforgeThemeError.set('');
      if (this.mapsforgeThemeFolder()) {
        try {
          const themes = await desktop.Mapsforge.scanThemes(this.mapsforgeThemeFolder());
          this.mapsforgeThemes.set(themes);
          this.refreshMapsforgeThemeDuplicateIndex(themes);
        } catch (error) {
          this.mapsforgeThemes.set([]);
          this.mapsforgeThemeError.set(error instanceof Error ? error.message : String(error));
        }
      } else {
        this.mapsforgeThemes.set([]);
      }
      this.offlineMapPreset.set(this.getOfflineMapPresetForMaps(mapsWithMetadata) ?? 'custom');
      this.offlineFilesChecked.set(true);
      this.applyHillshadeSettingsIfReady(true);
      this.offlineFilesCheckStatus.set('Check completed · ' + maps.length + ' maps · ' + hillshade.length + ' Hillshade · ' +
        (this.offlineMapMissingCount() + this.hillshadeMissingCount()) + ' missing · ' +
        (this.offlineMapDuplicateCount() + this.hillshadeDuplicateCount()) + ' duplicates · ' +
        (this.activeOfflineMapCount() + this.activeHillshadeDatabaseCount()) + ' active · ' +
        this.valhallaMissingCount() + ' missing Valhalla config(s) · ' + this.valhallaDuplicateCount() + ' duplicate Valhalla config(s) · ' + this.mapsforgeThemeDuplicateCount() + ' duplicate theme(s) · ' + (this.mapsforgeThemes().length === 0 ? 'Mapsforge themes missing · ' : 'Mapsforge themes OK · ') +
        (osmandStatus.resourcesAvailable && atlasStatus.resourcesAvailable ? 'OsmAnd resources OK' : 'OsmAnd resources missing'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.offlineFilesCheckStatus.set('Check failed: ' + message);
      this.recordMapError('Offline files check', message);
    } finally {
      this.offlineFilesCheckBusy.set(false);
    }
  };

  protected readonly openResourcePackageHelp = (): void => {
    void this.desktop?.MapWindow.openHelpDocument('resource-package-format.md');
  };

  protected readonly openGpxCacheHelp = (): void => {
    void this.desktop?.MapWindow.openHelpDocument('gpx-cache.md');
  };

  protected readonly openLocationFixManualHelp = (): void => {
    void this.desktop?.MapWindow.openHelpDocument('location-fix-manual.md');
  };

  private readonly getAutoFixLogPaths = async (): Promise<{ file: string; folder: string }> => {
    if (!this.desktop) throw new Error('Desktop API is unavailable.');
    const paths = await this.desktop.ProcessManager.getSystemPaths();
    const file = await this.desktop.FileSystem.join(paths.userData, 'gps-auto-fix-debug.log');
    return { file, folder: paths.userData };
  };

  protected readonly openAutoFixLogFile = async (): Promise<void> => {
    if (!this.desktop) return;
    try {
      const paths = await this.getAutoFixLogPaths();
      const error = await this.desktop.ProcessManager.openPath(paths.file);
      if (error) this.autoFixStatus.set('Could not open GPS Auto Fix log: ' + error);
    } catch (error) {
      this.autoFixStatus.set('Could not open GPS Auto Fix log: ' + (error instanceof Error ? error.message : String(error)));
    }
  };

  protected readonly openAutoFixLogFolder = async (): Promise<void> => {
    if (!this.desktop) return;
    try {
      const paths = await this.getAutoFixLogPaths();
      const error = await this.desktop.ProcessManager.openPath(paths.folder);
      if (error) this.autoFixStatus.set('Could not open GPS Auto Fix log folder: ' + error);
    } catch (error) {
      this.autoFixStatus.set('Could not open GPS Auto Fix log folder: ' + (error instanceof Error ? error.message : String(error)));
    }
  };

  protected readonly openLocationFixAutomaticHelp = (): void => {
    void this.desktop?.MapWindow.openHelpDocument('location-fix-automatic.md');
  };

  protected readonly openOfflineAddressSearchHelp = (): void => {
    void this.desktop?.MapWindow.openHelpDocument('offline-address-search.md');
  };

  protected readonly openTrackTabHelp = (): void => {
    void this.desktop?.MapWindow.openHelpDocument('track-tab.md');
  };

  protected readonly openPhotoMarkersTabHelp = (): void => {
    void this.desktop?.MapWindow.openHelpDocument('photo-markers-tab.md');
  };

  protected readonly openTimeSliderHelp = (): void => {
    void this.desktop?.MapWindow.openHelpDocument('time-slider.md');
  };

  protected readonly openRoutingHelp = (): void => {
    void this.desktop?.MapWindow.openHelpDocument('routing.md');
  };

  protected readonly scanResourcePackage = async (): Promise<void> => {
    if (!this.desktop || this.resourcePackageScanBusy()) return;
    const previousSettings = await this.desktop.ProcessManager.getAppSettings();
    const offlineSettings = previousSettings['offline'] && typeof previousSettings['offline'] === 'object'
      ? previousSettings['offline'] as Record<string, unknown>
      : {};
    const lastScanFolder = typeof offlineSettings['resourcePackageLastFolder'] === 'string'
      ? offlineSettings['resourcePackageLastFolder']
      : undefined;
    const folder = await this.desktop.Dialogs.openFolder(lastScanFolder);
    if (!folder.success) return;
    await this.desktop.ProcessManager.setAppSettingsSection('offline', {
      resourcePackageLastFolder: folder.data
    });
    this.resourcePackageScanBusy.set(true);
    this.geoNamesImportProgress.set(null);
    let stopGeoNamesProgress: (() => void) | null = null;
    let stopPocketNavigationProgress: (() => void) | null = null;
    this.pocketNavigationImportProgress.set(null);
    this.offlineFilesChecked.set(false);
    this.offlineFilesCheckStatus.set('');
    this.resourcePackageScanError.set('');
    this.resourcePackageScanFound.set('');
    this.resourcePackageScanChanged.set('');
    this.resourcePackageEntries.set([]);
    this.resourcePackageScanStatus.set('Scanning extracted resource package…');
    try {
      stopGeoNamesProgress = this.desktop.OfflineMap.onGeoNamesImportProgress(progress => {
        this.geoNamesImportProgress.set(progress);
        const phaseText = progress.phase === 'reading'
          ? 'Importing GeoNames POIs'
          : progress.phase === 'finalizing'
            ? 'Finalizing GeoNames database'
            : progress.phase === 'complete'
              ? 'GeoNames POI import complete'
              : 'GeoNames POI import failed';
        this.resourcePackageScanStatus.set(
          phaseText + ' · ' + progress.percent + '% · ' + progress.importedPois.toLocaleString() + ' POIs'
          + (progress.error ? ' · ' + progress.error : '')
        );
      });
      stopPocketNavigationProgress = this.desktop.OfflineMap.onPocketNavigationImportProgress(progress => {
        this.pocketNavigationImportProgress.set(progress);
        this.resourcePackageScanStatus.set('Importing Pocketnavigation · ' + progress.processedFiles.toLocaleString() + ' / ' + progress.totalFiles.toLocaleString() + ' CSV files · ' + progress.percent + '% · ' + progress.importedPois.toLocaleString() + ' POIs' + (progress.currentFile ? ' · ' + progress.currentFile : ''));
      });
      const scan = await this.desktop.OfflineMap.scanResourcePackage(folder.data);
      this.resourcePackageEntries.set(scan.resourceEntries ?? []);
      const refreshedPoiSources = await this.desktop.OfflineMap.getGeoNamesPoiSources().catch(error => {
        console.warn('[POI] Could not refresh POI source list:', error);
        return [];
      });
      this.resourcePackageEntries.update(entries => [
        ...entries.filter(entry => entry.type !== 'poi-source'),
        ...refreshedPoiSources
      ]);
      void this.refreshPocketNavigationPoiIconCatalog()
        .catch(error => console.warn('[Pocketnavigation] Could not refresh BMP category icons:', error));
      const settings = await this.desktop.ProcessManager.getAppSettings();
      const offlineFileEntries = Array.isArray((settings['offline'] as Record<string, unknown> | undefined)?.['paths'])
        ? (settings['offline'] as Record<string, unknown>)['paths'] as Array<{ type?: string; path?: string; enabled?: boolean; size?: number; name?: string; sourcePath?: string }>
        : [];
      const valhallaBefore = await this.desktop.Valhalla.getRuntimeStatus();
      const existingResources = offlineFileEntries.find(entry => entry.type === 'osmand-resources')?.path ?? '';
      const existingThemeFolder = offlineFileEntries.find(entry => entry.type === 'mapsforge-theme-folder')?.path ?? '';
      const hasExistingPaths = !!(existingResources || existingThemeFolder || valhallaBefore.configPath || valhallaBefore.configurations?.length);
      const overwrite = !hasExistingPaths || window.confirm(
        'Existing local resource paths are already configured.\n\n' +
        'Yes: replace the OsmAnd resources folder, Mapsforge theme folder and active Valhalla configuration with resources found in this package.\n' +
        'No: keep the existing resource folders and active routing configuration; discovered Valhalla configurations are added.\n' +
        'Offline map and Hillshade lists are synchronized to the scanned package in either case. Entries not found in the package are removed from LumaScope only; files on disk are never deleted.'
      );

      const normalizePath = (path: string): string => path.replace(/\\/g, '/').replace(/\/+$/, '').toLocaleLowerCase();
      const mapPaths = [...scan.obfFiles, ...scan.mbtilesFiles, ...scan.mapsforgeFiles, ...scan.garminImgFiles];
      const previousMapPaths = new Set(this.offlineMaps().map(map => normalizePath(map.filePath)));
      const wantedMapPaths = new Set(mapPaths.map(normalizePath));
      const mapsRemoved = [...previousMapPaths].filter(path => !wantedMapPaths.has(path)).length;
      const importResult = await this.desktop.OfflineMap.reconcileFiles(mapPaths);
      const mapsAdded = importResult.maps.filter(map => !previousMapPaths.has(normalizePath(map.filePath))).length;
      this.offlineMaps.set(await this.enrichObfMetadata(importResult.maps));
      this.applyMapBoundsVisibility();
      this.offlineMapImportErrors.set(importResult.errors);

      const previousHillshadePaths = new Set(this.hillshadeDatabases().map(database => normalizePath(database.path)));
      const wantedHillshadePaths = new Set(scan.hillshadeFiles.map(normalizePath));
      const hillshadeRemoved = [...previousHillshadePaths].filter(path => !wantedHillshadePaths.has(path)).length;
      const databases = await this.desktop.OsmAndAtlas.reconcileHillshadeDatabasePaths(scan.hillshadeFiles);
      const hillshadeAdded = databases.filter(database => !previousHillshadePaths.has(normalizePath(database.path))).length;
      this.hillshadeDatabases.set(databases);
      this.updateHillshadePresetFromSelection(databases);
      this.applyHillshadeSettingsIfReady(true);

      let valhallaStatus = valhallaBefore;
      let valhallaRemoved = 0;
      if (overwrite) {
        const wantedValhallaPaths = new Set(scan.valhallaConfigs.map(normalizePath));
        for (const configuration of valhallaStatus.configurations ?? []) {
          if (!wantedValhallaPaths.has(normalizePath(configuration.path))) {
            valhallaStatus = await this.desktop.Valhalla.removeConfig(configuration.path);
            valhallaRemoved++;
          }
        }
      }
      const previousValhallaPaths = new Set((valhallaStatus.configurations ?? []).map(configuration => normalizePath(configuration.path)));
      let valhallaAdded = 0;
      if (scan.valhallaConfigs.length) {
        valhallaStatus = await this.desktop.Valhalla.addConfigsFromPaths(scan.valhallaConfigs);
        valhallaAdded = (valhallaStatus.configurations ?? []).filter(configuration => !previousValhallaPaths.has(normalizePath(configuration.path))).length;
      }
      if (overwrite && scan.valhallaConfigs[0]) {
        valhallaStatus = await this.desktop.Valhalla.setConfigPath(scan.valhallaConfigs[0]);
      }
      this.valhallaConfigurations.set(valhallaStatus.configurations ?? []);
      this.routeValhallaConfigPath.set(valhallaStatus.configPath || '');

      let resourcesApplied = false;
      if (overwrite && scan.osmAndResourcesPath) {
        await this.desktop.OsmAndAtlas.setResourcesPath(scan.osmAndResourcesPath);
        await this.desktop.OsmAnd.setResourcesPath(scan.osmAndResourcesPath);
        this.osmAndResourcesPath.set(scan.osmAndResourcesPath);
        this.osmAndStyles.set(await this.desktop.OsmAndAtlas.getRenderingStyles());
        resourcesApplied = true;
      }

      let themesFound = 0;
      let themeNames: string[] = [];
      if (scan.mapsforgeThemeFolder) {
        const themes = await this.desktop.Mapsforge.scanThemes(scan.mapsforgeThemeFolder);
        themesFound = themes.length;
        themeNames = themes.map(theme => theme.relativePath);
        if (overwrite) {
          this.mapsforgeThemeFolder.set(scan.mapsforgeThemeFolder);
          this.mapsforgeThemes.set(themes);
          const previousTheme = offlineFileEntries.find(entry => entry.type === 'mapsforge-theme' && entry.enabled !== false)?.path ?? '';
          const selectedTheme = themes.find(theme => theme.path === previousTheme) ?? themes[0];
          const selectedPath = selectedTheme?.path ?? '';
          this.mapsforgeThemePath.set(selectedPath);
          await this.desktop.ProcessManager.setAppSettingsSection('mapsforge', {
            themeFolder: scan.mapsforgeThemeFolder,
            themePath: selectedPath,
            themes: themes.map(theme => ({
              path: scan.mapsforgeThemeFolder!,
              name: theme.fileName.replace(/\.xml$/i, ''),
              sourcePath: theme.path
            }))
          });
        }
      } else if (overwrite) {
        this.mapsforgeThemeFolder.set('');
        this.mapsforgeThemes.set([]);
        this.mapsforgeThemePath.set('');
        await this.desktop.ProcessManager.setAppSettingsSection('mapsforge', { themeFolder: '', themePath: '' });
      }

      // Refresh the cached sizes from this explicit package scan. Opening the
      // Location window later restores these values without recursively walking folders.
      const latestSettings = await this.desktop.ProcessManager.getAppSettings();
      const latestOfflineSettings = latestSettings['offline'] as Record<string, unknown> | undefined;
      const latestEntries = Array.isArray(latestOfflineSettings?.['paths'])
        ? latestOfflineSettings['paths'] as Array<{ type?: string; path?: string; enabled?: boolean; size?: number; name?: string; sourcePath?: string }>
        : [];
      const normalizeConfigPath = (path: string): string => path.replace(/\\/g, '/').toLocaleLowerCase();
      const scannedValhallaSizes = new Map((scan.resourceEntries ?? [])
        .filter(entry => entry.type === 'valhalla')
        .map(entry => [normalizeConfigPath(entry.sourcePath), entry.fileSize]));
      const refreshedValhallaEntries = (valhallaStatus.configurations ?? []).map(configuration => ({
        type: 'valhalla-config',
        path: configuration.path,
        enabled: normalizeConfigPath(configuration.path) === normalizeConfigPath(valhallaStatus.configPath || ''),
        size: scannedValhallaSizes.get(normalizeConfigPath(configuration.path))
          ?? latestEntries.find(entry => entry.type === 'valhalla-config' && entry.path && normalizeConfigPath(entry.path) === normalizeConfigPath(configuration.path))?.size
          ?? 0
      }));
      const refreshedEntries = latestEntries.filter(entry => {
        if (entry.type === 'valhalla-config') return false;
        if (overwrite && scan.osmAndResourcesPath && entry.type === 'osmand-resources') return false;
        if (overwrite && (entry.type === 'mapsforge-theme-folder' || entry.type === 'mapsforge-theme')) return false;
        return true;
      });
      if (overwrite && scan.osmAndResourcesPath) {
        const size = scan.resourceEntries.find(entry => entry.type === 'osmand-resources')?.fileSize ?? 0;
        refreshedEntries.push({ type: 'osmand-resources', path: scan.osmAndResourcesPath, enabled: true, size });
      }
      if (overwrite && scan.mapsforgeThemeFolder) {
        const folderSize = scan.resourceEntries.find(entry => entry.type === 'mapsforge-theme')?.fileSize
          ?? latestEntries.find(entry => entry.type === 'mapsforge-theme-folder' && entry.path === scan.mapsforgeThemeFolder)?.size
          ?? 0;
        refreshedEntries.push({ type: 'mapsforge-theme-folder', path: scan.mapsforgeThemeFolder, enabled: true, size: folderSize });
        for (const theme of (scan.resourceEntries ?? []).filter(entry => entry.type === 'mapsforge-theme')) {
          refreshedEntries.push({
            type: 'mapsforge-theme',
            path: theme.path,
            name: theme.fileName,
            sourcePath: theme.sourcePath,
            enabled: theme.sourcePath === this.mapsforgeThemePath(),
            size: theme.fileSize
          });
        }
      }
      await this.desktop.ProcessManager.setAppSettingsSection('offline', {
        paths: [...refreshedEntries, ...refreshedValhallaEntries]
      });

      const pocketNavigationSource = (scan.resourceEntries ?? []).find(entry => entry.type === 'poi-source' && entry.sourceId === 'pocketnavigation');
      const foundParts = [
        scan.obfFiles.length + ' OBF',
        scan.mbtilesFiles.length + ' MBTiles',
        scan.mapsforgeFiles.length + ' Mapsforge MAP',
        scan.garminImgFiles.length + ' Garmin IMG',
        (scan.geonamesTextPath ? 'GeoNames allCountries.txt found' : 'no GeoNames allCountries.txt') + (scan.geonamesTextModified ? ' · source date ' + new Date(scan.geonamesTextModified).toLocaleDateString() : '') + (scan.geonamesDatabaseState === 'ready' ? ' · database up to date (' + scan.geonamesPoiCount.toLocaleString() + ' places)' : scan.geonamesDatabaseState === 'updated' ? ' · database updated (' + scan.geonamesPoiCount.toLocaleString() + ' places)' : scan.geonamesDatabaseState === 'update-required' ? ' · database update required' : scan.geonamesDatabaseState === 'error' ? ' · database import failed' : ' · database not prepared'),
        (pocketNavigationSource ? 'Pocketnavigation POIs found (' + (pocketNavigationSource.poiCount ?? 0).toLocaleString() + ' places)' : 'no Pocketnavigation POIs found'),
        scan.hillshadeFiles.length + ' hillshade',
        scan.valhallaConfigs.length + ' Valhalla configuration(s)',
        (scan.osmAndResourcesPath ? 'OsmAnd resources folder found' : 'no OsmAnd resources folder'),
        themesFound + ' Mapsforge XML theme(s)' + (scan.mapsforgeThemeFolder ? ' in ' + scan.mapsforgeThemeFolder : '') + (themeNames.length > 0 ? ': ' + themeNames.join(', ') : '')
      ];
      const changedParts = [
        mapsAdded + ' map file(s) added · ' + mapsRemoved + ' stale map entry(s) removed from the list',
        hillshadeAdded + ' Hillshade file(s) added · ' + hillshadeRemoved + ' stale Hillshade entry(s) removed from the list',
        valhallaAdded + ' Valhalla configuration(s) added · ' + valhallaRemoved + ' stale configuration(s) removed from the list',
        resourcesApplied ? 'OsmAnd resources folder selected' : 'OsmAnd resources folder not changed',
        overwrite && scan.mapsforgeThemeFolder ? 'Mapsforge theme folder and theme list updated' : overwrite ? 'Mapsforge theme folder and theme list cleared' : 'Mapsforge theme folder not changed'
      ];
      const importErrors = importResult.errors.length ? ' · Import errors: ' + importResult.errors.length : '';
      const scanErrors = scan.errors.length ? ' · Scan warnings: ' + scan.errors.length : '';
      // Keep one explicit cell per resource category. The visible separator
      // inside descriptions (for example GeoNames source date + DB state) is
      // presentation text and must not be interpreted as a column boundary.
      const scanColumnSeparator = '\u001f';
      this.resourcePackageScanFound.set(foundParts.join(scanColumnSeparator));
      this.resourcePackageScanChanged.set(changedParts.join(scanColumnSeparator) + importErrors + scanErrors);
      this.resourcePackageScanStatus.set('Resource package scan completed.');
      this.offlineFilesCheckStatus.set('Package loaded · click Check to refresh file status, missing files, duplicates and active selections.');
      if (scan.errors.length || importResult.errors.length) {
        this.resourcePackageScanError.set([...scan.errors, ...importResult.errors].join('\n'));
      }
      if (this.currentLatitude !== null && this.currentLongitude !== null) this.refreshOfflineMapRendering();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.resourcePackageScanError.set(message);
      this.resourcePackageScanFound.set('Scan did not complete.');
      this.resourcePackageScanChanged.set('No changes can be confirmed.');
      this.resourcePackageScanStatus.set('Resource package scan failed.');
      this.recordMapError('Resource package scan', message);
    } finally {
      stopGeoNamesProgress?.();
      stopPocketNavigationProgress?.();
      this.resourcePackageScanBusy.set(false);
    }
  };

  protected readonly chooseOfflineMap = async (): Promise<void> => {
    if (!this.desktop) return;
    const result = await this.desktop.OfflineMap.chooseFile();
    this.offlineMaps.set(await this.enrichObfMetadata(result.maps));
    this.applyMapBoundsVisibility();

    this.offlineMapImportErrors.set(result.errors);
    if (this.mapSource() === 'offline' && !result.maps.some(map => map.enabled && (map.type === 'mbtiles' || !map.type))) this.changeMapSource('online');
    else if (result.maps.length === 0 && this.mapSource() === 'offline') this.changeMapSource('online');
    else if (this.currentLatitude !== null && this.currentLongitude !== null && (this.mapSource() === 'offline' || this.mapSource() === 'osmand' || this.isOsmAndAtlasSource() || this.isMapsforgeSource() || this.isGarminImgSource())) {
      this.mapSourceGeneration++; this.mapInitialization = null;
      this.offlineRenderer?.remove(); this.offlineRenderer = null;
      this.currentOfflineMapId = null;
      void this.initialize(this.currentLatitude, this.currentLongitude);
    }
  };
  protected readonly checkForOfflineMapUpdates = async (): Promise<void> => {
    if (!this.desktop || this.offlineMapUpdateCheckBusy()) return;
    this.offlineMapUpdateCheckBusy.set(true);
    this.offlineMapUpdateCheckStatus.set('Downloading update catalogues…');
    try {
      const result = await this.desktop.OfflineMap.checkForUpdates();
      this.offlineMaps.set(this.mergeObfMetadata(result.maps));
      const updates = result.maps.filter(map => map.updateAvailable === true).length;
      this.offlineMapCatalogueFiles.set(result.catalogueFiles);
      const checkedAt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(new Date(result.checkedAt));
      const errors = result.sourceErrors.length ? ' · Source errors: ' + result.sourceErrors.join('; ') : '';
      this.offlineMapCatalogueSummary.set('Checked ' + checkedAt + ' · ' + result.filesFound + ' catalogue file(s) · ' + result.matchedMaps + ' local map(s) matched · ' + result.unmatchedMaps + ' unmatched · ' + updates + ' update(s) available' + errors);
      this.offlineMapUpdateCheckStatus.set(this.offlineMapCatalogueSummary());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.offlineMapUpdateCheckStatus.set('Update check failed: ' + message);
      this.recordMapError('Offline map updates', message);
    } finally {
      this.offlineMapUpdateCheckBusy.set(false);
    }
  };
  protected readonly formatOfflineMapSize = (bytes: number): string => {
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes < 1024) return bytes + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = bytes / 1024, unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2) + ' ' + units[unit];
  };
  protected readonly clearAllGpxDatabaseEntries = async (): Promise<void> => {
    if (!this.desktop || this.gpxDatabaseClearBusy()) return;
    const confirmed = window.confirm(
      'Delete all imported GPX database entries from every drive cache database?\\n\\nThis permanently deletes GPX database files, segments and points from all drives. Original GPX files and the GPX favorites list will remain unchanged.'
    );
    if (!confirmed) return;
    this.gpxDatabaseClearBusy.set(true);
    this.gpxDatabaseClearStatus.set('');
    try {
      const result = await this.desktop.CacheManager.clearAllGpxDatabaseEntries();
      this.gpxDatabaseClearStatus.set(
        `Deleted ${formatNumber(result.files)} GPX file(s), ${formatNumber(result.segments)} segment(s) and ${formatNumber(result.points)} point(s) from ${formatNumber(result.databases)} cache database(s).`
      );
      this.gpxElevationProfileRequestId++;
      this.gpxElevationProfiles.set([]);
      this.latestGpxElevationProfileBusy.set(false);
      this.latestGpxElevationProfileError.set('No GPX database entries remain. Add a GPX track again to display its elevation profile.');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.gpxDatabaseClearStatus.set('Deleting GPX database entries failed: ' + message);
      this.recordMapError('Delete all GPX database entries', message);
    } finally {
      this.gpxDatabaseClearBusy.set(false);
    }
  };
  protected readonly refreshOsmAndTileCache = async (): Promise<void> => {
    if (!this.desktop) return;
    try {
      this.osmAndTileCache.set(await this.desktop.CacheManager.getOsmAndTileCacheSummary());
    } catch (error) {
      console.error('Could not read OsmAnd tile cache summary:', error);
    }
  };
  protected readonly clearOsmAndTileCache = async (): Promise<void> => {
    if (!this.desktop || this.osmAndTileCacheBusy()) return;
    const current = this.osmAndTileCache();
    const confirmed = window.confirm(
      `Delete all cached map tiles?\n\n${formatNumber(current.entries)} PNG tiles (about ${this.formatOfflineMapSize(current.bytes)}) will be deleted from the OsmAnd and OsmAnd Atlas cache folder:\n${current.path}\n\nOriginal map files and MBTiles databases will not be deleted. Tiles will be rendered again when needed.`
    );
    if (!confirmed) return;

    this.osmAndTileCacheBusy.set(true);
    this.osmAndTileCacheStatus.set('');
    try {
      const result = await this.desktop.CacheManager.clearOsmAndTileCache();
      await this.refreshOsmAndTileCache();
      this.osmAndTileCacheStatus.set(`Cleared ${formatNumber(result.entries)} tile(s) · ${this.formatOfflineMapSize(result.bytes)} freed.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.osmAndTileCacheStatus.set('Clear cache failed: ' + message);
      this.recordMapError('Clear OsmAnd tile cache', message);
    } finally {
      this.osmAndTileCacheBusy.set(false);
    }
  };
  protected readonly refreshVisibleTiles = (): void => {
    const renderer = this.offlineRenderer;
    const source = this.mapSource();
    if (!renderer || (!this.isOsmAndAtlasSource(source) && source !== 'osmand') || this.rerenderVisibleTilesBusy()) return;
    this.currentTileRequestResults.clear();
    this.lastRenderTileCounts.set({ rendered: 0, cached: 0, failed: 0 });
    this.lastRenderDurationSamples.set([]);
    this.lastRenderQueueSamples.set([]);
    this.rerenderVisibleTilesStatus.set('');
    try {
      renderer.refreshVisibleTiles();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.rerenderVisibleTilesStatus.set('Refresh failed: ' + message);
      this.recordMapError('Refresh visible OsmAnd tiles', message);
    }
  };
  protected readonly canRerenderVisibleTiles = (): boolean =>
    !!this.offlineRenderer && (this.isOsmAndAtlasSource() || this.mapSource() === 'osmand');

  protected readonly isMapRenderingActive = (): boolean =>
    this.renderActiveCount() > 0 || this.hillshadeActiveCount() > 0
    || this.rerenderVisibleTilesBusy() || this.renderDisplayPending();

  protected readonly cancelMapRendering = async (): Promise<void> => {
    if (!this.isMapRenderingActive()) return;
    // Stop any camera animation and cancel queued/in-flight Atlas helper work.
    this.offlineRenderer?.map.stop();
    try {
      if (this.isOsmAndAtlasSource() || this.rerenderingOsmAndLabels()) {
        await this.desktop?.OsmAndAtlas.cancelRendering();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.recordMapError('Cancel map rendering', message);
    }
    this.activeRenderTiles.clear();
    this.activeHillshadeTiles.clear();
    this.completedHillshadeTiles.clear();
    this.hillshadeCompletedCount.set(0);
    this.renderActiveCount.set(0);
    this.hillshadeActiveCount.set(0);
    this.renderDisplayPending.set(false);
    this.rerenderVisibleTilesBusy.set(false);
    this.rerenderVisibleTilesProgress.set({ completed: 0, total: 0 });
    this.rerenderVisibleTilesStatus.set('Rendering cancelled.');
  };

  protected readonly rerenderVisibleOsmAndLabels = async (): Promise<void> => {
    if (this.rerenderVisibleTilesBusy()) return;
    if (!this.desktop) {
      this.rerenderOsmAndLabelsStatus.set('Rerender unavailable: desktop API is not connected.');
      return;
    }
    if (this.configuredOsmandMapCount() === 0) {
      this.rerenderOsmAndLabelsStatus.set('Rerender unavailable: no active OsmAnd map is configured.');
      return;
    }

    // Online and offline maps use the same MapLibre OsmAnd Labels source.
    // The renderer forces visible tiles and refreshes the source URL identity.
    if (this.mapSource() === 'online') {
      const renderer = this.offlineRenderer;
      if (!renderer) {
        this.rerenderOsmAndLabelsStatus.set('Rerender unavailable: online map renderer is not ready.');
        return;
      }
      this.rerenderVisibleTilesBusy.set(true);
      this.rerenderingOsmAndLabels.set(true);
      this.rerenderVisibleTilesProgress.set({ completed: 0, total: 0 });
      this.rerenderOsmAndLabelsStatus.set('Preparing visible OsmAnd Labels tiles…');
      try {
        const total = await renderer.rerenderVisibleOsmAndLabels(
          (zoom, x, y, displayScale, forceRender) => runOfflineRenderTask(
            () => this.desktop!.OsmAndAtlas.renderLabelsTile(zoom, x, y, displayScale, forceRender),
            'OsmAnd Labels', 'Rerender z' + zoom + '/' + x + '/' + y
          ),
          this.displayDensityFactor(),
          (completed, count) => {
            this.rerenderVisibleTilesProgress.set({ completed, total: count });
            this.rerenderOsmAndLabelsStatus.set('Rendering OsmAnd Labels: ' + completed + ' / ' + count + ' tiles…');
          }
        );
        this.rerenderOsmAndLabelsStatus.set(total
          ? 'Rerendered ' + total + ' visible OsmAnd Labels tiles.'
          : 'No visible OsmAnd Labels tiles were found.');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.rerenderOsmAndLabelsStatus.set('Rerender failed: ' + message);
        console.error('[OsmAnd Labels] Could not rerender visible online labels:', error);
      } finally {
        this.rerenderingOsmAndLabels.set(false);
        this.rerenderVisibleTilesBusy.set(false);
        this.rerenderVisibleTilesProgress.set({ completed: 0, total: 0 });
      }
      return;
    }

    // The map window can become interactive while OsmAnd style/runtime
    // restoration is still in progress. Do not treat a temporarily null
    // renderer as a permanent failure: join the in-flight initialization,
    // then explicitly start it if no initialization was pending.
    let renderer = this.offlineRenderer;
    if (!renderer && (this.isOsmAndAtlasSource() || this.mapSource() === 'osmand')) {
      this.rerenderOsmAndLabelsStatus.set('Waiting for the OsmAnd map renderer…');
      const pendingInitialization = this.mapInitialization;
      console.info('[OsmAnd Labels] Renderer readiness check', {
        source: this.mapSource(),
        initializationPending: !!pendingInitialization,
        initializationStatus: this.renderInitStatus()
      });
      if (pendingInitialization) {
        try {
          await pendingInitialization;
        } catch (error) {
          console.warn('[OsmAnd Labels] Pending map initialization failed:', error);
        }
      }
      renderer = this.offlineRenderer;
      if (!renderer && this.currentLatitude !== null && this.currentLongitude !== null) {
        console.info('[OsmAnd Labels] Starting missing map renderer before rerender.');
        await this.initialize(this.currentLatitude, this.currentLongitude);
        renderer = this.offlineRenderer;
      }
    }
    if (!renderer) {
      const source = this.mapSource();
      const reason = this.renderInitStatus()
        ? ' ' + this.renderInitStatus()
        : '';
      this.rerenderOsmAndLabelsStatus.set('Rerender unavailable: ' + source + ' map renderer could not be initialized.' + reason);
      console.warn('[OsmAnd Labels] Rerender requested without a ready map renderer.', {
        source,
        initializationPending: !!this.mapInitialization,
        initializationStatus: this.renderInitStatus(),
        hasMapLibreMap: !!this.offlineRenderer,
        hasOfflineRenderer: !!this.offlineRenderer
      });
      return;
    }

    this.rerenderVisibleTilesBusy.set(true);
    this.rerenderingOsmAndLabels.set(true);
    this.rerenderOsmAndLabelsStatus.set('Preparing visible OsmAnd Labels tiles…');
    this.rerenderVisibleTilesProgress.set({ completed: 0, total: 0 });
    console.info('[OsmAnd Labels] Visible tile rerender requested', {
      zoom: renderer.map.getZoom(),
      bounds: renderer.map.getBounds().toArray()
    });
    try {
      const count = await renderer.rerenderVisibleOsmAndLabels(
        (z, x, y, displayScale, forceRender) => runOfflineRenderTask(
          () => this.desktop!.OsmAndAtlas.renderLabelsTile(z, x, y, displayScale, forceRender),
          'OsmAnd Labels', 'Rerender z' + z + '/' + x + '/' + y
        ),
        this.displayDensityFactor(),
        (completed, total) => {
          this.rerenderVisibleTilesProgress.set({ completed, total });
          this.rerenderOsmAndLabelsStatus.set('Rendering OsmAnd Labels: ' + completed + ' / ' + total + ' tiles…');
        }
      );
      this.rerenderOsmAndLabelsStatus.set(count > 0
        ? 'Rerendered ' + count + ' visible OsmAnd Labels tiles.'
        : 'No visible OsmAnd Labels tiles were found.');
      await this.refreshOsmAndTileCache();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.rerenderOsmAndLabelsStatus.set('Rerender failed: ' + message);
      this.rerenderVisibleTilesProgress.set({ completed: 0, total: 0 });
      console.error('[OsmAnd Labels] Could not rerender visible labels:', error);
    } finally {
      this.rerenderingOsmAndLabels.set(false);
      this.rerenderVisibleTilesBusy.set(false);
      this.rerenderVisibleTilesProgress.set({ completed: 0, total: 0 });
    }
  };

  protected readonly rerenderVisibleTiles = async (): Promise<void> => {
    const renderer = this.offlineRenderer;
    const source = this.mapSource();
    const detailZoom = this.atlasDetailZoom();
    if (!this.desktop || !renderer || (!this.isOsmAndAtlasSource(source) && source !== 'osmand') || this.rerenderVisibleTilesBusy()) return;
    console.info('[AtlasDetailZoom][rerender-start]', {
      source, detailZoom, percent: Math.round((1 + detailZoom) * 100),
      rendererId: renderer.diagnosticInstanceId
    });
    this.currentTileRequestResults.clear();
    this.lastRenderTileCounts.set({ rendered: 0, cached: 0, failed: 0 });
    this.mapDisplayReadyDuringForcedRerender = false;
    this.rerenderVisibleTilesBusy.set(true);
    this.rerenderVisibleTilesStatus.set(`Rendering visible ${this.isOsmAndAtlasSource(source) ? 'Atlas' : 'no-label'} tiles without using the disk cache…`);
    try {
      const count = await renderer.rerenderVisibleTiles(
        (z, x, y, forceRender) => runOfflineRenderTask(() => this.desktop!.OsmAnd.renderTile(z, x, y, forceRender), 'OsmAnd', `Rerender z${z}/${x}/${y}`),
        (z, x, y, displayScale, forceRender, requestedDetailZoom) => {
          console.info('[AtlasDetailZoom][rerender-tile]', {
            source, z, x, y, displayScale, forceRender,
            detailZoom: requestedDetailZoom,
            capturedDetailZoom: detailZoom
          });
          return runOfflineRenderTask(
            () => (source === 'osmand-atlas-large'
              ? this.desktop!.OsmAndAtlas.renderLargeTile(z, x, y, displayScale, forceRender, requestedDetailZoom)
              : this.desktop!.OsmAndAtlas.renderTile(z, x, y, displayScale, forceRender, requestedDetailZoom)),
            'OsmAnd Atlas', `Rerender z${z}/${x}/${y}`
          );
        },
        this.displayDensityFactor(),
        (completed, total) => this.rerenderVisibleTilesProgress.set({ completed, total }),
        this.atlasDetailZoom()
      );
      this.rerenderVisibleTilesStatus.set('');
      // The Hillshade overlay has its own MapLibre raster source and is not
      // part of the base-map native rerender above. Recreate it as well so
      // visible shade tiles are fetched and composited again from all enabled DBs.
      renderer.rerenderHillshadeTiles();
      await this.refreshOsmAndTileCache();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.rerenderVisibleTilesStatus.set('Rerender failed: ' + message);
      this.rerenderVisibleTilesProgress.set({ completed: 0, total: 0 });
      console.error('[OsmAnd Atlas] Could not rerender visible tiles:', error);
    } finally {
      this.rerenderVisibleTilesBusy.set(false);
      this.rerenderVisibleTilesProgress.set({ completed: 0, total: 0 });
      if (this.renderActiveCount() === 0 && this.hillshadeActiveCount() === 0) {
        if (this.mapDisplayReadyDuringForcedRerender) {
          this.clearRenderDisplayFallback();
          this.renderDisplayPending.set(false);
          this.hillshadeDisplayPending.set(false);
        } else if (this.renderDisplayPending() || this.hillshadeDisplayPending()) {
          // The previous fallback may have expired while rerenderBusy was
          // still true. Restart it now that the forced rerender has completed.
          this.scheduleRenderDisplayFallback();
        }
      }
      this.mapDisplayReadyDuringForcedRerender = false;
    }
  };
  protected readonly formatOfflineMapDate = (timestamp: number): string =>
    Number.isFinite(timestamp) && timestamp > 0 ? formatOsDateTime(timestamp) : '—';
  protected readonly changeOfflineMapPreset = async (value: string): Promise<void> => {
    if (!this.mapPresetOptions().some(preset => preset.id === value)) return;
    if (this.desktop) {
      // Apply all OBF states and the preset in one IPC call and one settings write.
      // Custom intentionally preserves the user's individual enabled states.
      const updates = value === 'custom' ? [] : this.offlineMaps()
        .filter(map => {
          if (map.type === 'obf') return map.enabled !== this.obfMapMatchesPreset(map, value);
          if (map.type === 'mapsforge') {
            const baseName = (map.fileName || map.name).split(/[\\/]/).pop()?.toLowerCase() ?? '';
            if (baseName === 'world.map') {
              return map.enabled !== (value !== 'none');
            }
            if (value !== 'all' && value !== 'none' && value !== 'custom') {
              return map.enabled !== this.mapsforgeMapMatchesPreset(map, value, this.offlineMaps());
            }
          }
          return false;
        })
        .map(map => ({
          id: map.id,
          enabled: map.type === 'obf'
            ? this.obfMapMatchesPreset(map, value)
            : (map.fileName || map.name).split(/[\\/]/).pop()?.toLowerCase() === 'world.map'
              ? value !== 'none'
              : this.mapsforgeMapMatchesPreset(map, value, this.offlineMaps())
        }));
      const updated = await this.desktop.OfflineMap.setEnabledBatch(updates);
      this.offlineMaps.set(this.mergeObfMetadata(updated));
      this.offlineMapPreset.set(this.getOfflineMapPresetForMaps(updated) ?? 'custom');
      this.applyMapBoundsVisibility();
      await this.changeHillshadePreset(value);
    } else {
      this.offlineMapPreset.set(value);
    }
    this.refreshOfflineMapRendering();
  };

  private presetMatchesFileName(preset: string, fileName: string): boolean {
    const definition = this.mapPresetOptions().find(item => item.id === preset);
    if (!definition) return false;
    try { return new RegExp(definition.osmAndRegex, 'i').test(fileName); } catch { return false; }
  }

  private obfMapMatchesPreset(
    map: import('internal-api').OfflineMapStatus,
    selectedPreset: string = this.offlineMapPreset()
  ): boolean {
    if (map.type !== 'obf') return false;
    const fileName = map.fileName || map.name;
    const isWorldBasemap = /^World_basemap\.obf$/i.test(fileName);
    if (selectedPreset === 'none') return false;
    if (isWorldBasemap) return true;
    // The legacy nationwide extract is obsolete and must never be activated by Austria.
    if ((selectedPreset === 'austria' || selectedPreset === 'austria-plus') && /^Austria_europe\.obf$/i.test(fileName)) return false;
    return selectedPreset === 'all' || selectedPreset === 'custom'
      || this.presetMatchesFileName(selectedPreset, fileName);
  }

  private mapsforgeMapMatchesPreset(
    map: import('internal-api').OfflineMapStatus,
    selectedPreset: string,
    _allMaps: import('internal-api').OfflineMapStatus[] = this.offlineMaps()
  ): boolean {
    if (map.type !== 'mapsforge') return false;
    const fileName = (map.fileName || map.name).split(/[\\/]/).pop() ?? '';
    if (/^world\.map$/i.test(fileName)) return true;
    if (selectedPreset === 'none') return false;
    if (selectedPreset === 'all') return true;

    // Mapsforge files are selected directly by their own filenames. Regional
    // presets use mapsForgeRegex from the default config; other presets fall
    // back to their regular preset regex (e.g. Austria, DACH).
    const definition = this.mapPresetOptions().find(item => item.id === selectedPreset);
    if (!definition) return false;
    const pattern = definition.mapsForgeRegex || definition.osmAndRegex;
    try { return new RegExp(pattern, 'i').test(fileName); } catch { return false; }
  }

  private getOfflineMapPresetForMaps(
    maps: import('internal-api').OfflineMapStatus[]
  ): string | null {
    // Presets describe the available OBF + Mapsforge files. Missing entries
    // must not prevent an otherwise complete selection from being recognized.
    const presetMaps = maps.filter(map =>
      (map.type === 'obf' || map.type === 'mapsforge') && map.available
    );
    if (presetMaps.length === 0) return null;
    const candidates = this.mapPresetOptions().map(item => item.id).filter(id => id !== 'custom');
    const allEnabled = presetMaps.every(map => map.enabled);
    const noneEnabled = presetMaps.every(map => !map.enabled);
    if (allEnabled && candidates.includes('all')) return 'all';
    if (noneEnabled && candidates.includes('none')) return 'none';

    const matches = (map: import('internal-api').OfflineMapStatus, preset: typeof candidates[number]): boolean => {
      if (map.type === 'obf') return this.obfMapMatchesPreset(map, preset);
      if (map.type === 'mapsforge') {
        const baseName = (map.fileName || map.name).split(/[\\/]/).pop()?.toLowerCase() ?? '';
        if (baseName === 'world.map') return preset !== 'none';
        if (preset === 'none') return false;
        if (preset === 'all') return true;
        return this.mapsforgeMapMatchesPreset(map, preset, maps);
      }
      return map.enabled;
    };
    // Several regional presets can produce the same enabled-file set when
    // only a subset of the regions' files is installed. Choose the compatible
    // preset that covers the most available files; on a tie, prefer the broader
    // (less restrictive) filename pattern instead of the default UI selection.
    const compatible = candidates.map(preset => {
      const definition = this.mapPresetOptions().find(item => item.id === preset);
      const patternLength = presetMaps.reduce((total, map) => {
        if (map.type === 'obf') return total + (definition?.osmAndRegex.length ?? Number.MAX_SAFE_INTEGER);
        if (map.type === 'mapsforge') return total + ((definition?.mapsForgeRegex || definition?.osmAndRegex)?.length ?? Number.MAX_SAFE_INTEGER);
        return total;
      }, 0);
      return {
        preset,
        covered: presetMaps.filter(map => matches(map, preset)).length,
        patternLength
      };
    }).filter(candidate =>
      presetMaps.every(map => map.enabled === matches(map, candidate.preset))
    ).sort((a, b) => b.covered - a.covered || a.patternLength - b.patternLength);
    return compatible[0]?.preset ?? 'custom';
  }

  protected readonly isOfflineMapInUse = (map: import('internal-api').OfflineMapStatus): boolean => this.offlineMapStats().inUseIds.has(map.id);

  private calculateOfflineMapInUse(map: import('internal-api').OfflineMapStatus): boolean {
    if (!map.enabled) return false;
    if (map.type === 'obf') {
      return (this.mapSource() === 'osmand' || this.isOsmAndAtlasSource())
        && this.obfMapMatchesPreset(map);
    }
    if (map.type === 'mapsforge') return this.isMapsforgeSource();
    if (map.type === 'garmin-img') return this.isGarminImgSource();
    return this.mapSource() === 'offline' && map.id === this.activeOfflineMapId();
  }

  private refreshOfflineMapDuplicateIndex(maps: import('internal-api').OfflineMapStatus[] = this.offlineMaps()): void {
    const idsByName = new Map<string, Array<{ id: string; path: string }>>();
    for (const map of maps) {
      const name = this.fileNameFromPath(map.filePath);
      if (!name) continue;
      const entries = idsByName.get(name);
      if (entries) entries.push({ id: map.id, path: map.filePath.toLocaleLowerCase() });
      else idsByName.set(name, [{ id: map.id, path: map.filePath.toLocaleLowerCase() }]);
    }
    const duplicateIds = new Set<string>();
    for (const entries of idsByName.values()) {
      if (entries.length < 2) continue;
      const firstPath = entries[0].path;
      if (entries.some(entry => entry.path !== firstPath)) {
        for (const entry of entries) duplicateIds.add(entry.id);
      }
    }
    this.offlineMapDuplicateIds.set(duplicateIds);
  }

  private refreshHillshadeDuplicateIndex(databases: OsmAndHillshadeDatabase[] = this.hillshadeDatabases()): void {
    const idsByName = new Map<string, Array<{ id: string; path: string }>>();
    for (const database of databases) {
      const name = this.fileNameFromPath(database.path);
      if (!name) continue;
      const entries = idsByName.get(name);
      if (entries) entries.push({ id: database.id, path: database.path.toLocaleLowerCase() });
      else idsByName.set(name, [{ id: database.id, path: database.path.toLocaleLowerCase() }]);
    }
    const duplicateIds = new Set<string>();
    for (const entries of idsByName.values()) {
      if (entries.length < 2) continue;
      const firstPath = entries[0].path;
      if (entries.some(entry => entry.path !== firstPath)) {
        for (const entry of entries) duplicateIds.add(entry.id);
      }
    }
    this.hillshadeDuplicateIds.set(duplicateIds);
  }

  private refreshMapsforgeThemeDuplicateIndex(themes: import('internal-api').MapsforgeTheme[] = this.mapsforgeThemes()): void {
    const pathsByName = new Map<string, Set<string>>();
    for (const theme of themes) {
      const name = this.fileNameFromPath(theme.path);
      if (!name) continue;
      const paths = pathsByName.get(name) ?? new Set<string>();
      paths.add(theme.path.toLocaleLowerCase());
      pathsByName.set(name, paths);
    }
    const duplicatePaths = new Set<string>();
    for (const theme of themes) {
      const name = this.fileNameFromPath(theme.path);
      if (name && (pathsByName.get(name)?.size ?? 0) > 1) duplicatePaths.add(theme.path.toLocaleLowerCase());
    }
    this.mapsforgeThemeDuplicatePaths.set(duplicatePaths);
  }

  private refreshOfflineMapRendering(): void {
    if (this.currentLatitude !== null && this.currentLongitude !== null
      && (this.mapSource() === 'offline' || this.mapSource() === 'osmand' || this.isOsmAndAtlasSource() || this.isMapsforgeSource() || this.isGarminImgSource())) {
      this.mapSourceGeneration++; this.mapInitialization = null;
      this.offlineRenderer?.remove(); this.offlineRenderer = null;
      this.currentOfflineMapId = null;
      void this.initialize(this.currentLatitude, this.currentLongitude);
    }
  }

  protected readonly boundsMapViewBox = (kind: BoundsMapKind): string => {
    const view = this.boundsMapViews()[kind];
    return `${view.x} ${view.y} ${view.width} ${view.height}`;
  };
  protected readonly boundsMapIsPanning = (kind: BoundsMapKind): boolean =>
    this.boundsMapDrag?.kind === kind;
  private clampBoundsMapView(kind: BoundsMapKind, view: BoundsMapView): BoundsMapView {
    const base = kind === 'world'
      ? { width: 360, height: 180, maxX: 360, maxY: 180 }
      : { width: 500, height: 350, maxX: 2000, maxY: 1001 };
    const width = Math.max(base.width / 12, Math.min(base.width, view.width));
    const height = width * base.height / base.width;
    return {
      x: Math.max(0, Math.min(base.maxX - width, view.x)),
      y: Math.max(0, Math.min(base.maxY - height, view.y)),
      width, height
    };
  }
  protected readonly startBoundsMapPan = (event: PointerEvent, kind: BoundsMapKind): void => {
    if (event.button !== 0) return;
    const svg = event.currentTarget as SVGSVGElement;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    event.preventDefault();
    svg.setPointerCapture(event.pointerId);
    this.boundsMapDrag = {
      kind, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
      startView: { ...this.boundsMapViews()[kind] }, rect
    };
  };
  protected readonly moveBoundsMapPan = (event: PointerEvent): void => {
    const drag = this.boundsMapDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = (event.clientX - drag.startX) * drag.startView.width / drag.rect.width;
    const dy = (event.clientY - drag.startY) * drag.startView.height / drag.rect.height;
    const next = this.clampBoundsMapView(drag.kind, {
      ...drag.startView, x: drag.startView.x - dx, y: drag.startView.y - dy
    });
    this.boundsMapViews.update(views => ({ ...views, [drag.kind]: next }));
  };
  protected readonly endBoundsMapPan = (event: PointerEvent): void => {
    if (!this.boundsMapDrag || this.boundsMapDrag.pointerId !== event.pointerId) return;
    const svg = event.currentTarget as SVGSVGElement;
    if (svg.hasPointerCapture(event.pointerId)) svg.releasePointerCapture(event.pointerId);
    this.boundsMapDrag = null;
  };
  protected readonly zoomBoundsMap = (event: WheelEvent, kind: BoundsMapKind): void => {
    event.preventDefault();
    const svg = event.currentTarget as SVGSVGElement;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const current = this.boundsMapViews()[kind];
    const baseWidth = kind === 'world' ? 360 : 500;
    const factor = event.deltaY < 0 ? 0.82 : 1.22;
    const width = Math.max(baseWidth / 12, Math.min(baseWidth, current.width * factor));
    const height = current.height * width / current.width;
    const anchorX = current.x + (event.clientX - rect.left) / rect.width * current.width;
    const anchorY = current.y + (event.clientY - rect.top) / rect.height * current.height;
    const next = this.clampBoundsMapView(kind, {
      x: anchorX - (anchorX - current.x) * width / current.width,
      y: anchorY - (anchorY - current.y) * height / current.height,
      width, height
    });
    this.boundsMapViews.update(views => ({ ...views, [kind]: next }));
  };
  private createObfBoundsPreview(map: import('internal-api').OfflineMapStatus): ObfBoundsPreview {
    if (!map.obfMetadataAvailable || !map.bounds) {
      return { name: map.name, bounds: map.bounds, zoom: '', error: map.obfMetadataError || 'OsmAnd Core did not provide bounds for this OBF file.', rectangles: [] };
    }
    const values = map.bounds.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
    if (values.length !== 4 || values.some(value => !Number.isFinite(value))) {
      return { name: map.name, bounds: map.bounds, zoom: '', error: 'The bounds value could not be parsed.', rectangles: [] };
    }
    const [west, south, east, north] = values;
    if (west < -180 || west > 180 || east < -180 || east > 180 || south < -90 || north > 90 || south > north) {
      return { name: map.name, bounds: map.bounds, zoom: '', error: 'The bounds are outside the valid geographic range.', rectangles: [] };
    }
    // The world-map SVG uses a non-equirectangular projection. Convert latitude
    // to the SVG's vertical coordinate so bounds align with the drawn land areas.
    const toMapY = (latitude: number): number =>
      500 - Math.sign(latitude) * 500 * Math.pow(Math.abs(latitude) / 90, 1.54);
    const y = toMapY(north) * 180 / 1001;
    const height = (toMapY(south) - toMapY(north)) * 180 / 1001;
    const zoom = map.minZoom > 0 && map.maxZoom > 0 ? map.minZoom + '–' + map.maxZoom : '';
    const toX = (longitude: number): number => longitude + 180;
    const rectangles = east >= west
      ? [{ x: toX(west), y, width: east - west, height }]
      : [
          { x: toX(west), y, width: 180 - west, height },
          { x: 0, y, width: east + 180, height }
        ];
    return { name: map.name, bounds: map.bounds, zoom, error: null, rectangles };
  }

  protected readonly setOfflineMapEnabled = async (id: string, enabled: boolean): Promise<void> => {
    if (!this.desktop) return;
    const previousMap = this.offlineMaps().find(map => map.id === id);
    const showBoundsPreview = enabled && previousMap?.type === 'obf' && !previousMap.enabled;
    this.obfBoundsPreview.set(null);
    const updated = await this.desktop.OfflineMap.setEnabledBatch([{ id, enabled }]);
    this.offlineMaps.set(this.mergeObfMetadata(updated));
    this.resetLastRenderCountsForViewport();
    this.applyMapBoundsVisibility();
    if (showBoundsPreview) {
      const activatedMap = this.offlineMaps().find(map => map.id === id);
      if (activatedMap) this.obfBoundsPreview.set(this.createObfBoundsPreview(activatedMap));
    }
    this.offlineMapPreset.set(this.getOfflineMapPresetForMaps(updated) ?? 'custom');
    if (this.currentLatitude !== null && this.currentLongitude !== null && (this.mapSource() === 'offline' || this.mapSource() === 'osmand' || this.isOsmAndAtlasSource() || this.isMapsforgeSource() || this.isGarminImgSource())) {
      this.mapSourceGeneration++; this.mapInitialization = null;
      this.offlineRenderer?.remove(); this.offlineRenderer = null;
      this.currentOfflineMapId = null;
      void this.initialize(this.currentLatitude, this.currentLongitude);
    }
  };
  protected readonly copyOfflineFolder = async (path: string, isFolder: boolean): Promise<void> => {
    if (!this.desktop || !path.trim()) return;
    try {
      const folderPath = isFolder ? path : await this.desktop.FileSystem.dirname(path);
      await this.copyFilePath(folderPath);
    } catch (error) {
      console.warn('[OfflineMap] Could not resolve folder path:', error);
    }
  };
  protected readonly openOfflineFolder = async (path: string, isFolder: boolean): Promise<void> => {
    if (!this.desktop || !path.trim()) return;
    try {
      const folderPath = isFolder ? path : await this.desktop.FileSystem.dirname(path);
      const error = await this.desktop.ProcessManager.openPath(folderPath);
      if (error) console.warn('[OfflineMap] Could not open folder:', error);
    } catch (error) {
      console.warn('[OfflineMap] Could not open folder:', error);
    }
  };
  protected readonly offlineCatalogueLocalFilePath = (file: import('internal-api').OfflineMapCatalogueFile): string => {
    const catalogueName = file.fileName.trim().toLocaleLowerCase();
    if (!catalogueName) return '';
    return this.offlineMaps().find(map => map.filePath.trim() && [map.fileName, map.name].some(name => name.trim().toLocaleLowerCase() === catalogueName))?.filePath ?? '';
  };
  protected readonly openOfflineFileWith = async (filePath: string): Promise<void> => {
    if (!this.desktop || !filePath.trim()) return;
    try {
      await this.desktop.ProcessManager.openWith(filePath);
    } catch (error) {
      console.warn('[OfflineMap] Could not open file chooser:', error);
    }
  };

  protected readonly setAllOfflineEnabled = async (enabled: boolean, visibleOnly = true): Promise<void> => {
    if (!this.desktop) return;
    this.obfBoundsPreview.set(null);
    const targetMaps = visibleOnly ? this.filteredOffline() : this.offlineMaps();
    const visibleMaps = targetMaps.filter(map => map.available);
    const visibleHillshade = visibleOnly ? this.filteredHillshadeDatabases() : this.hillshadeDatabases();
    if (visibleMaps.length === 0 && visibleHillshade.length === 0) return;
    try {
      if (visibleMaps.length) {
        const updates = visibleMaps.map(map => ({ id: map.id, enabled }));
        const updated = await this.desktop.OfflineMap.setEnabledBatch(updates);
        this.offlineMaps.set(this.mergeObfMetadata(updated));
        this.offlineMapPreset.set(this.getOfflineMapPresetForMaps(updated) ?? 'custom');
        this.applyMapBoundsVisibility();
        this.resetLastRenderCountsForViewport();
        this.refreshOfflineMapRendering();
      }
      if (visibleHillshade.length) await this.setAllHillshadeDatabasesEnabled(enabled, visibleOnly);
    } catch (error) {
      console.error('[OfflineMap] Could not update Active state for offline files:', error);
    }
  };
  protected readonly removeVisibleOffline = async (): Promise<void> => {
    if (!this.desktop) return;
    const maps = this.filteredOffline();
    if (maps.length === 0) return;
    const confirmed = window.confirm(
      `Remove all ${maps.length} visible map(s) from the LumaScope list? The map files on disk will not be deleted.`
    );
    if (!confirmed) return;
    try {
      let remaining = maps;
      for (const map of maps) {
        remaining = await this.desktop.OfflineMap.removeFile(map.id);
      }
      this.offlineMaps.set(this.mergeObfMetadata(remaining));
      this.applyMapBoundsVisibility();
       this.offlineMapUpdateCheckStatus.set('');
      if (!remaining.some(map => map.enabled && (map.type === 'mbtiles' || !map.type)) && this.mapSource() === 'offline') {
        this.changeMapSource('online');
        return;
      }
      if (this.currentLatitude !== null && this.currentLongitude !== null
        && (this.mapSource() === 'offline' || this.mapSource() === 'osmand' || this.isOsmAndAtlasSource() || this.isMapsforgeSource() || this.isGarminImgSource())) {
        this.mapSourceGeneration++; this.mapInitialization = null;
        this.offlineRenderer?.remove(); this.offlineRenderer = null;
        this.currentOfflineMapId = null;
        void this.initialize(this.currentLatitude, this.currentLongitude);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.recordMapError('Clear offline maps list', message);
    }
  };
  protected readonly removeOfflineMap = async (id: string): Promise<void> => {
    if (!this.desktop) return;
    const remaining = await this.desktop.OfflineMap.removeFile(id);
    this.offlineMaps.set(this.mergeObfMetadata(remaining));
    this.applyMapBoundsVisibility();

    if (!this.offlineMaps().some(map => map.enabled && (map.type === 'mbtiles' || !map.type)) && this.mapSource() === 'offline') {
      this.changeMapSource('online');
      return;
    }
    if (this.currentLatitude !== null && this.currentLongitude !== null && (this.mapSource() === 'offline' || this.mapSource() === 'osmand' || this.isOsmAndAtlasSource() || this.isMapsforgeSource() || this.isGarminImgSource())) {
      this.mapSourceGeneration++; this.mapInitialization = null;
      this.offlineRenderer?.remove(); this.offlineRenderer = null;
      this.currentOfflineMapId = null;
      void this.initialize(this.currentLatitude, this.currentLongitude);
    }
  };
  private persistDownloadSources(): void {
    const updateSources = this.downloadSources().map(source => ({ ...source }));
    void this.desktop?.ProcessManager.setAppSettingsSection('offline', {
      updateSources
    }).catch(error => {
      const message = error instanceof Error ? error.message : String(error);
      this.recordMapError('Download sources settings', message);
    });
  }
  protected readonly isValidDownloadUrl = (value: string): boolean => {
    try { const url = new URL(value); return url.protocol === 'https:' || url.protocol === 'http:'; } catch { return false; }
  };
  protected readonly updateDownloadSource = (index: number, patch: Partial<{ url: string; fileType: 'obf' | 'mbtiles' | 'mapsforge' | 'android' | 'others'; useForUpdates: boolean }>): void => {
    this.downloadSources.update(sources => sources.map((source, i) => i === index ? { ...source, ...patch } : source));
    this.persistDownloadSources();
  };
  protected readonly addDownloadSource = (): void => {
    this.downloadSources.update(sources => [...sources, { url: 'https://', fileType: 'others', useForUpdates: false }]);
    this.persistDownloadSources();
  };
  protected readonly removeDownloadSource = (index: number): void => {
    this.downloadSources.update(sources => sources.filter((_source, i) => i !== index));
    this.persistDownloadSources();
  };
  protected readonly openDownloadSource = async (url: string): Promise<void> => {
    if (this.isValidDownloadUrl(url)) await this.desktop?.ProcessManager.openExternal(url);
  };
  protected readonly chooseMapsforgeThemeFolder = async (): Promise<void> => {
    if (!this.desktop) return;
    const result = await this.desktop.Dialogs.openFolder(this.mapsforgeThemeFolder() || undefined);
    if (!result.success) return;
    this.mapsforgeThemeFolder.set(result.data);
    await this.refreshMapsforgeThemes();
  };
  protected readonly refreshMapsforgeThemes = async (): Promise<void> => {
    if (!this.desktop || !this.mapsforgeThemeFolder()) return;
    this.mapsforgeThemeError.set('');
    try {
      const themes = await this.desktop.Mapsforge.scanThemes(this.mapsforgeThemeFolder());
      this.mapsforgeThemes.set(themes);

      const selected = themes.find(theme => theme.path === this.mapsforgeThemePath()) ?? null;
      const selectedPath = selected?.path ?? '';
      this.mapsforgeThemePath.set(selectedPath);
      await this.desktop.ProcessManager.setAppSettingsSection('mapsforge', {
        themeFolder: this.mapsforgeThemeFolder(), themePath: selectedPath
      });
      if (this.isMapsforgeSource() && this.currentLatitude !== null && this.currentLongitude !== null) {
        this.refreshOfflineMapRendering();
      }
    } catch (error) {
      this.mapsforgeThemeError.set(error instanceof Error ? error.message : String(error));
    }
  };
  protected readonly changeMapsforgeTheme = async (path: string): Promise<void> => {
    if (path !== '' && !this.mapsforgeThemes().some(theme => theme.path === path)) return;
    this.mapsforgeThemePath.set(path);
    await this.desktop?.ProcessManager.setAppSettingsSection('mapsforge', {
      themeFolder: this.mapsforgeThemeFolder(), themePath: path
    });
    if (this.isMapsforgeSource() && this.currentLatitude !== null && this.currentLongitude !== null) {
      this.refreshOfflineMapRendering();
    }
  };
  protected readonly chooseOsmAndResourcesFolder = async (): Promise<void> => {
    if (!this.desktop) return;
    const result = await this.desktop.Dialogs.openFolder(this.osmAndResourcesPath() || undefined);
    if (!result.success) return;
    this.osmAndResourcesError.set('');
    try {
      // Apply sequentially because both managers persist into the same
      // application settings section; parallel writes could race each other.
      await this.desktop.OsmAndAtlas.setResourcesPath(result.data);
      await this.desktop.OsmAnd.setResourcesPath(result.data);
      this.osmAndResourcesPath.set(result.data);
      this.osmAndStyles.set(await this.desktop.OsmAndAtlas.getRenderingStyles());
      if ((this.isOsmAndAtlasSource() || this.isMapsforgeSource()) && this.currentLatitude !== null && this.currentLongitude !== null) {
        this.refreshOfflineMapRendering();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.osmAndResourcesError.set(message);
      this.recordMapError('OsmAnd resources folder', message);
      console.error('[OsmAnd] Could not set resources folder:', error);
    }
  };
  protected readonly changeMapStyle = (value: string): void => {
    if (!(value in this.styles)) return;
    this.mapStyle.set(value as MapStyle); this.saveSetting('style', value); this.applyMapStyle();
  };
  protected readonly changeMapColor = (value: string): void => {
    if (!(value in this.filters)) return;
    this.mapColor.set(value as MapColor); this.saveSetting('color', value); this.applyMapColor();
  };
  protected readonly changeMapVisibility = (visible: boolean): void => {
    this.mapVisible.set(visible); this.saveSetting('mapVisible', visible);
    this.persistLocationUiState({ mapVisible: visible });
    this.applyMapOpacity();
  };
  protected readonly changeTrackVisibility = (visible: boolean): void => {
    this.gpxVisible.set(visible); void this.persistGpxMapSettings({ visible }); this.applyGpxTrack();
  };
  protected readonly changeMarkersVisibility = (visible: boolean): void => {
    this.markersVisible.set(visible); this.saveSetting('markersVisible', visible);
    const opacity = visible ? this.markerOpacity() / 100 : 0;
    this.mapElement().nativeElement.style.setProperty('--marker-opacity', String(opacity));
    this.offlineRenderer?.setPhotoOpacity(opacity);
  };
  protected readonly changeLocationVisibility = (visible: boolean): void => {
    this.locationVisible.set(visible); this.saveSetting('locationVisible', visible);
    const opacity = visible ? this.locationOpacity() / 100 : 0;
    this.offlineRenderer?.setCurrentOpacity(opacity);
  };
  protected readonly changeOverlayOpacity = (value: string | number): void => {
    const opacity = Number(value); if (!Number.isFinite(opacity)) return;
    const next = Math.max(0, Math.min(100, Math.round(opacity)));
    this.overlayOpacity.set(next); this.saveSetting('overlayOpacity', next);
  };
  protected readonly hillshadeDatabaseFileName = (path: string): string => path.split(/[\\/]/).pop() ?? path;
  protected readonly formatHillshadeLastModified = (timestamp: number | null): string =>
    timestamp === null || !Number.isFinite(timestamp) ? '—' : formatOsDateTime(timestamp);
  private hillshadeDatabaseMatchesPreset(database: OsmAndHillshadeDatabase, preset: string): boolean {
    if (!database.available || preset === 'none') return false;
    if (preset === 'all') return true;
    const fileName = this.hillshadeDatabaseFileName(database.path);
    const definition = this.mapPresetOptions().find(item => item.id === preset);
    const pattern = definition?.hillshadeRegex;
    if (!pattern) return false;
    try { return new RegExp(pattern, 'i').test(fileName); } catch { return false; }
  }
  private updateHillshadePresetFromSelection(databases: OsmAndHillshadeDatabase[]): void {
    const available = databases.filter(database => database.available);
    const allEnabled = available.length > 0 && available.every(database => database.enabled);
    const noneEnabled = available.length === 0 || available.every(database => !database.enabled);

    // Explicit global selections take precedence over narrower presets.
    // Otherwise, e.g. a list containing only Austrian files would be labelled
    // "Austria" even when the user has selected every available file.
    const candidates = this.mapPresetOptions().map(item => item.id).filter(id => id !== 'custom');
    const compatible = candidates.filter(preset => preset !== 'all' && preset !== 'none')
      .map(preset => {
        const pattern = this.mapPresetOptions().find(item => item.id === preset)?.hillshadeRegex ?? '';
        return {
          preset,
          covered: available.filter(database => this.hillshadeDatabaseMatchesPreset(database, preset)).length,
          patternLength: pattern.length
        };
      })
      .filter(candidate => available.every(database =>
        database.enabled === this.hillshadeDatabaseMatchesPreset(database, candidate.preset)
      ))
      .sort((a, b) => b.covered - a.covered || a.patternLength - b.patternLength);
    const next = allEnabled && candidates.includes('all') ? 'all'
      : noneEnabled && candidates.includes('none') ? 'none'
      : compatible[0]?.preset ?? 'custom';
    this.hillshadePreset.set(next);
  }
  protected readonly changeHillshadePreset = async (value: string): Promise<void> => {
    if (!this.mapPresetOptions().some(preset => preset.id === value)) return;
    const preset = value;
    if (preset !== 'custom' && this.desktop) {
      let databases = this.hillshadeDatabases();
      for (const database of databases) {
        if (!database.available) continue;
        const enabled = this.hillshadeDatabaseMatchesPreset(database, preset);
        if (database.enabled !== enabled) {
          databases = await this.desktop.OsmAndAtlas.setHillshadeDatabaseEnabled(database.id, enabled);
          this.hillshadeDatabases.set(databases);
        }
      }
    }
    this.updateHillshadePresetFromSelection(this.hillshadeDatabases());
    this.applyHillshadeSettingsIfReady(true);
  };
  protected readonly changeOsmAndLabelsVisibility = (visible: boolean): void => {
    this.osmAndLabelsVisible.set(visible);
    const next = { ...this.osmAndLabelsVisibleBySource(), [this.mapSource()]: visible };
    this.osmAndLabelsVisibleBySource.set(next);
    this.persistLocationUiState({ osmAndLabelsVisibleBySource: next });
    this.applyOsmAndLabelsSettingsIfReady();
  };
  protected readonly changeOsmAndLabelsOpacity = (value: string | number): void => {
    const opacity = Number(value);
    if (!Number.isFinite(opacity)) return;
    const next = Math.max(0, Math.min(100, Math.round(opacity)));
    this.osmAndLabelsOpacity.set(next);
    this.saveSetting('osmAndLabelsOpacity', next);
    this.applyOsmAndLabelsSettingsIfReady();
  };
  private applyOsmAndLabelsSettingsIfReady(): void {
    const renderer = this.offlineRenderer;
    if (renderer) {
      renderer.setOsmAndLabelsOpacity(this.osmAndLabelsOpacity() / 100);
      renderer.setOsmAndLabelsVisibility(this.osmAndLabelsVisible());
      return;
    }
  }
  protected readonly changeHillshadeVisibility = (visible: boolean): void => {
    this.hillshadeVisible.set(visible);
    this.saveSetting('hillshadeVisible', visible);
    this.applyHillshadeSettingsIfReady();
  };
  protected readonly changeHillshadeOpacity = (value: string | number): void => {
    const opacity = Number(value); if (!Number.isFinite(opacity)) return;
    const next = Math.max(0, Math.min(100, Math.round(opacity)));
    this.hillshadeOpacity.set(next);
    this.saveSetting('hillshadeOpacity', next);
    this.applyHillshadeSettingsIfReady();
  };
  protected readonly addHillshadeDatabases = async (): Promise<void> => {
    if (!this.desktop) return;
    try {
      const databases = await this.desktop.OsmAndAtlas.addHillshadeDatabases();
      this.hillshadeDatabases.set(databases);

      this.updateHillshadePresetFromSelection(databases);
      this.applyHillshadeSettingsIfReady(true);
    } catch (error) {
      this.recordMapError('Add Hillshade databases', error instanceof Error ? error.message : String(error));
    }
  };
  protected readonly setHillshadeDatabaseEnabled = async (id: string, enabled: boolean): Promise<void> => {
    if (!this.desktop) return;
    try {
      const databases = await this.desktop.OsmAndAtlas.setHillshadeDatabaseEnabled(id, enabled);
      this.hillshadeDatabases.set(databases);
      this.updateHillshadePresetFromSelection(databases);
      this.applyHillshadeSettingsIfReady(true);
    } catch (error) {
      this.recordMapError('Update Hillshade database', error instanceof Error ? error.message : String(error));
    }
  };
  protected readonly setAllHillshadeDatabasesEnabled = async (enabled: boolean, visibleOnly = false): Promise<void> => {
    if (!this.desktop) return;
    try {
      const targetIds = new Set((visibleOnly ? this.filteredHillshadeDatabases() : this.hillshadeDatabases()).map(database => database.id));
      let databases = this.hillshadeDatabases();
      for (const database of databases) {
        if (!targetIds.has(database.id) || !database.available || database.enabled === enabled) continue;
        databases = await this.desktop.OsmAndAtlas.setHillshadeDatabaseEnabled(database.id, enabled);
        this.hillshadeDatabases.set(databases);
      }
      this.updateHillshadePresetFromSelection(databases);
      this.applyHillshadeSettingsIfReady(true);
    } catch (error) {
      this.recordMapError('Update Hillshade databases', error instanceof Error ? error.message : String(error));
    }
  };
  protected readonly clearVisibleHillshadeDatabases = async (): Promise<void> => {
    if (!this.desktop) return;
    const visible = this.filteredHillshadeDatabases();
    if (visible.length === 0) return;
    const confirmed = window.confirm(
      `Remove all ${visible.length} visible Hillshade database(s) from the LumaScope list? The files on disk will not be deleted.`
    );
    if (!confirmed) return;
    try {
      let databases = this.hillshadeDatabases();
      for (const database of visible) {
        if (!databases.some(item => item.id === database.id)) continue;
        databases = await this.desktop.OsmAndAtlas.removeHillshadeDatabase(database.id);
        this.hillshadeDatabases.set(databases);
      }

      this.updateHillshadePresetFromSelection(databases);
      this.applyHillshadeSettingsIfReady(true);
      if (databases.length === 0) {
        this.hillshadeVisible.set(false);
        this.saveSetting('hillshadeVisible', false);
      }
    } catch (error) {
      this.recordMapError('Remove Hillshade databases', error instanceof Error ? error.message : String(error));
    }
  };
  protected readonly removeHillshadeDatabase = async (id: string): Promise<void> => {
    if (!this.desktop) return;
    try {
      const databases = await this.desktop.OsmAndAtlas.removeHillshadeDatabase(id);
      this.hillshadeDatabases.set(databases);

      this.updateHillshadePresetFromSelection(databases);
      this.applyHillshadeSettingsIfReady(true);
      if (databases.length === 0) { this.hillshadeVisible.set(false); this.saveSetting('hillshadeVisible', false); }
    } catch (error) {
      this.recordMapError('Remove Hillshade database', error instanceof Error ? error.message : String(error));
    }
  };
  private applyHillshadeSettings(renderer: OfflineMapRenderer): void {
    renderer.setOsmAndLabelsOpacity(this.osmAndLabelsOpacity() / 100);
    renderer.setOsmAndLabelsVisibility(this.osmAndLabelsVisible());
    renderer.setHillshadeDatabases(this.hillshadeDatabases());
    renderer.setHillshadeOpacity(this.hillshadeOpacity() / 100);
    renderer.setHillshadeVisibility(this.hillshadeVisible() && this.activeHillshadeDatabaseCount() > 0);
  }
  protected readonly changeMapOpacity = (value: string | number): void => {
    const opacity = Number(value); if (!Number.isFinite(opacity)) return;
    const next = Math.max(0, Math.min(100, Math.round(opacity)));
    this.mapOpacity.set(next); this.saveSetting('opacity', next);
    this.persistLocationUiState({ opacity: next });
    this.applyMapOpacity();
  };
  protected readonly changeLabelsVisibility = (visible: boolean): void => {
    this.labelsVisible.set(visible);
    const next = { ...this.mbtilesLabelsVisibleBySource(), [this.mapSource()]: visible };
    this.mbtilesLabelsVisibleBySource.set(next);
    this.persistLocationUiState({ mbtilesLabelsVisibleBySource: next });
    console.info('[MBTiles Labels] Visibility changed:', {
      visible,
      mapSource: this.mapSource(),
      rendererAvailable: !!this.offlineRenderer,
      opacity: this.labelOpacity()
    });
    const renderer = this.offlineRenderer;
    if (renderer && ['online', 'mapsforge', 'mapsforge-large', 'osmand', 'osmand-atlas', 'osmand-atlas-large', 'garmin-img', 'garmin-img-large'].includes(this.mapSource())) {
      // Enabling attaches the selected MBTiles source; disabling removes it
      // entirely so MapLibre cannot continue requesting hidden vector tiles.
      void this.updateOnlineMbtilesLabelSource(renderer);
    }
    renderer?.setTextLabelOpacity(visible ? this.labelOpacity() / 100 : 0);
  };
  protected readonly changeLabelOpacity = (value: string | number): void => {
    const opacity = Number(value); if (!Number.isFinite(opacity)) return;
    const next = Math.max(0, Math.min(100, Math.round(opacity)));
    this.labelOpacity.set(next);
    this.saveSetting('labelOpacity', next);
    this.offlineRenderer?.setTextLabelOpacity(this.labelsVisible() ? next / 100 : 0);
  };
  protected readonly previewDisplayDensity = (value: string | number): void => {
    const density = Number(value);
    if (!Number.isFinite(density)) return;
    const source = this.mapSource();
    if (source !== 'osmand-atlas' && source !== 'osmand-atlas-large' && source !== 'mapsforge' && source !== 'mapsforge-large' && source !== 'garmin-img' && source !== 'garmin-img-large') return;
    const next = Math.round(Math.max(1, Math.min(3, density)) * 20) / 20;
    this.displayDensityFactors.update(values => ({ ...values, [source]: next }));
  };
  protected readonly changeDisplayDensity = (value: string | number): void => {
    const density = Number(value);
    if (!Number.isFinite(density)) return;
    const source = this.mapSource();
    if (source !== 'osmand-atlas' && source !== 'osmand-atlas-large' && source !== 'mapsforge' && source !== 'mapsforge-large' && source !== 'garmin-img' && source !== 'garmin-img-large') return;
    const next = Math.round(Math.max(1, Math.min(3, density)) * 20) / 20;
    this.displayDensityFactors.update(values => ({ ...values, [source]: next }));
    this.saveSetting('displayDensityFactor.' + source, next);
    // Keep the existing MapLibre instance and renderer alive. Refresh only
    // the visible raster tiles so the native renderer applies the new density.
    if (this.offlineRenderer) {
      if (source === 'garmin-img' || source === 'garmin-img-large') this.offlineRenderer.refreshVisibleTiles();
      else void this.rerenderVisibleTiles();
    }
  };
  protected readonly resetDisplayDensity = (): void => {
    const windowsScale = Math.round(Math.max(1, Math.min(3, window.devicePixelRatio || 1)) * 100) / 100;
    this.changeDisplayDensity(windowsScale);
  };
  protected readonly previewAtlasDetailZoom = (value: string | number): void => {
    const detailZoom = Number(value);
    const source = this.mapSource();
    if (!Number.isFinite(detailZoom) || (source !== 'osmand-atlas' && source !== 'osmand-atlas-large')) return;
    const next = Math.round(Math.max(-0.5, Math.min(1, detailZoom)) * 2) / 2;
    this.atlasDetailZooms.update(values => ({ ...values, [source]: next }));
  };
  protected readonly changeAtlasDetailZoom = (value: string | number): void => {
    const detailZoom = Number(value);
    const source = this.mapSource();
    if (!Number.isFinite(detailZoom) || (source !== 'osmand-atlas' && source !== 'osmand-atlas-large')) return;
    const next = Math.round(Math.max(-0.5, Math.min(1, detailZoom)) * 2) / 2;
    this.atlasDetailZooms.update(values => ({ ...values, [source]: next }));
    console.info('[AtlasDetailZoom][slider-change]', {
      source, inputValue: value, normalizedDetailZoom: next,
      percent: Math.round((1 + next) * 100)
    });
    this.saveSetting('detailZoom.' + source, next);
    // Refresh visible vector tiles in place. Reinitializing the map would
    // discard the already initialized OsmAnd helper and add another expensive
    // renderer startup to a simple detail-level change.
    if (this.offlineRenderer) void this.rerenderVisibleTiles();
  };
  protected readonly resetAtlasDetailZoom = (): void => this.changeAtlasDetailZoom(0);
  protected readonly changeZoom = (value: string | number): void => {
    const zoom = Number(value); if (!Number.isFinite(zoom)) return;
    const next = Math.max(this.mapSource() === 'osmand' || this.isOsmAndAtlasSource() ? 2 : 1, this.validZoom(zoom));
    // Keep queued Atlas work intact during zoom changes for the same reason
    // as panning: the worker queue is shared by all visible tile requests.
    this.persistZoom(next); this.offlineRenderer?.map.setZoom(next);
  };
  protected readonly adjustZoom = (direction: -1 | 1): void => {
    this.changeZoom((this.offlineRenderer?.map.getZoom() ?? this.zoomLevel()) + direction);
  };
  protected readonly changePoiSourceOpacity = (source: 'geonames' | 'pocketnavigation' | 'custom', value: string | number): void => {
    const opacity = Number(value);
    if (!Number.isFinite(opacity)) return;
    const next = Math.max(0, Math.min(100, Math.round(opacity)));
    if (source === 'geonames') {
      this.geoNamesPoiOpacity.set(next);
      this.persistLocationUiState({ geoNamesPoiOpacity: next });
    } else if (source === 'pocketnavigation') {
      this.pocketNavigationPoiOpacity.set(next);
      this.persistLocationUiState({ pocketNavigationPoiOpacity: next });
    } else {
      this.customPoiOpacity.set(next);
      this.persistLocationUiState({ customPoiOpacity: next });
    }
    this.offlineRenderer?.setPoiSourceOpacities(this.getPoiSourceOpacities());
  };

  protected readonly changePoiSourceVisibility = (source: 'geonames' | 'pocketnavigation' | 'custom', visible: boolean): void => {
    if (source === 'geonames') {
      this.geoNamesPoiVisible.set(visible);
      this.persistLocationUiState({ geoNamesPoiVisible: visible });
    } else if (source === 'pocketnavigation') {
      this.pocketNavigationPoiVisible.set(visible);
      this.persistLocationUiState({ pocketNavigationPoiVisible: visible });
    } else {
      this.customPoiVisible.set(visible);
      this.persistLocationUiState({ customPoiVisible: visible });
    }
    this.offlineRenderer?.setPoiSourceOpacities(this.getPoiSourceOpacities());
  };

  private getPoiSourceOpacities(): PoiSourceOpacities {
    return {
      geonames: this.geoNamesPoiVisible() ? this.geoNamesPoiOpacity() / 100 : 0,
      pocketnavigation: this.pocketNavigationPoiVisible() ? this.pocketNavigationPoiOpacity() / 100 : 0,
      custom: this.customPoiVisible() ? this.customPoiOpacity() / 100 : 0
    };
  }

  private getPocketNavigationIconsWithOverrides(icons: Record<string, { fileName: string; dataUrl: string }>): Record<string, { fileName: string; dataUrl: string }> {
    const result = { ...icons };
    const byFileName = new Map(Object.values(icons).map(icon => [icon.fileName.toLowerCase(), icon] as const));
    for (const [categoryId, fileName] of Object.entries(this.pocketNavigationPoiCustomIcons)) {
      const selected = byFileName.get(fileName.toLowerCase());
      if (selected && result[categoryId]) result[categoryId] = selected;
    }
    return result;
  }

  private async refreshPocketNavigationPoiIconCatalog(renderer = this.offlineRenderer): Promise<void> {
    if (!this.desktop) return;
    const icons = await this.desktop.OfflineMap.getPocketNavigationPoiIcons();
    this.pocketNavigationPoiIconCatalog = icons;
    const settings = await this.desktop.ProcessManager.getAppSettings();
    const mapWindow = settings['mapWindow'] && typeof settings['mapWindow'] === 'object'
      ? settings['mapWindow'] as Record<string, unknown> : {};
    const configured = mapWindow['pocketNavigationPoiCategoryIcons'];
    this.pocketNavigationPoiCustomIcons = configured && typeof configured === 'object' && !Array.isArray(configured)
      ? Object.fromEntries(Object.entries(configured).filter(([categoryId, fileName]) =>
        /^pn-[a-z0-9-]{1,80}$/.test(categoryId) && typeof fileName === 'string' && /^[^\\/]+\.bmp$/i.test(fileName)
      )) as Record<string, string> : {};
    this.pocketNavigationPoiIconSettingsLoaded = true;
    const mappedIcons = this.getPocketNavigationIconsWithOverrides(icons);
    this.pocketNavigationPoiPreviewIcons.set(mappedIcons);
    if (renderer && this.offlineRenderer === renderer) await renderer.setPocketNavigationPoiIcons(mappedIcons);
  }

  private applyGeoNamesPoiSettings(renderer = this.offlineRenderer): void {
    if (!renderer) return;
    const customPoiSource = this.resourcePackageEntries().find(entry => entry.type === 'poi-source' && entry.sourceId === 'custom');
    renderer.setCustomGeoNamesPois(customPoiSource?.enabled === false ? [] : this.customMapPois());
    renderer.setGeoNamesPoiLoader(
      this.desktop ? (bounds, limit) => this.desktop!.OfflineMap.getGeoNamesPois(bounds, limit) : null,
      this.getPoiSourceOpacities()
    );
    if (this.desktop) {
      void this.refreshPocketNavigationPoiIconCatalog(renderer)
        .catch(error => console.warn('[Pocketnavigation] Could not load BMP category icons:', error));
      void Promise.all([
        this.desktop.OsmAndAtlas.getGeoNamesPoiIcons(),
        this.desktop.OsmAndAtlas.getGeoNamesPoiIconFileNames()
      ]).then(([icons, fileNames]) => {
        if (this.offlineRenderer !== renderer) return;
        renderer.setGeoNamesPoiDefaultIconFiles(fileNames);
        return renderer.setGeoNamesPoiIcons(icons);
      }).catch(error => console.warn('[GeoNames] Could not load OsmAnd POI icons:', error));
      void this.desktop.ProcessManager.getAppSettings()
        .then(async settings => {
          const mapWindow = settings['mapWindow'] && typeof settings['mapWindow'] === 'object'
            ? settings['mapWindow'] as Record<string, unknown> : {};
          const configured = mapWindow['geonamesPoiFeatureStyles'];
          const styles = configured && typeof configured === 'object' && !Array.isArray(configured)
            ? configured as Record<string, unknown> : {};
          this.geoNamesPoiFeatureNames = Object.fromEntries(Object.entries(styles).flatMap(([code, value]) => {
            const style = value && typeof value === 'object' ? value as Record<string, unknown> : {};
            return /^[A-Z0-9]{2,8}$/.test(code) && typeof style['name'] === 'string' && style['name'].trim()
              ? [[code, style['name'].trim()]] : [];
          }));
          this.customMapPois.update(pois => pois.map(poi => ({
            ...poi, featureName: this.geoNamesPoiFeatureNames[poi.featureCode] ?? poi.featureCode
          })));
          const openPoi = this.poiIconPickerPoi();
          if (openPoi) {
            this.poiIconPickerPoi.set({
              ...openPoi,
              featureName: this.geoNamesPoiFeatureNames[openPoi.featureCode] ?? openPoi.featureName
            });
          }
          this.geoNamesPoiCustomIcons = Object.fromEntries(Object.entries(styles).flatMap(([code, value]) => {
            const style = value && typeof value === 'object' ? value as Record<string, unknown> : {};
            return /^[A-Z0-9]{2,8}$/.test(code) && typeof style['icon'] === 'string' && /^[a-z0-9_.-]+\.(?:svg|png)$/i.test(style['icon'])
              ? [[code, (style['icon'] as string).replace(/\.svg$/i, '.png')]] : [];
          }));
          this.geoNamesPoiFeatureIconColors = Object.fromEntries(Object.entries(styles).flatMap(([code, value]) => {
            const style = value && typeof value === 'object' ? value as Record<string, unknown> : {};
            return /^[A-Z0-9]{2,8}$/.test(code) && typeof style['iconColor'] === 'string' && /^#[0-9a-f]{6}$/i.test(style['iconColor'])
              ? [[code, style['iconColor'] as string]] : [];
          }));
          this.geoNamesPoiFeatureColors = Object.fromEntries(Object.entries(styles).flatMap(([code, value]) => {
            const style = value && typeof value === 'object' ? value as Record<string, unknown> : {};
            return /^[A-Z0-9]{2,8}$/.test(code) && typeof style['color'] === 'string' && /^#[0-9a-f]{6}$/i.test(style['color'])
              ? [[code, style['color'] as string]] : [];
          }));
          if (this.offlineRenderer !== renderer) return;
          this.customPoiPreviewColors.set({ ...this.geoNamesPoiFeatureColors });
          const rendererDefaultIconFiles = await this.desktop!.OsmAndAtlas.getGeoNamesPoiIconFileNames();
          const previewFileByCode: Record<string, string> = Object.fromEntries(this.customMapPois().flatMap(poi => {
            const fileName = this.geoNamesPoiCustomIcons[poi.featureCode] || rendererDefaultIconFiles[poi.featureCode] || '';
            return fileName ? [[poi.featureCode, fileName] as [string, string]] : [];
          }));
          const previewFileNames = [...new Set(Object.values(previewFileByCode))];
          const data = previewFileNames.length ? await this.desktop!.OsmAndAtlas.getGeoNamesPoiIconData(previewFileNames) : {};
          const tintedPreviews = await Promise.all(Object.entries(previewFileByCode).map(async ([code, fileName]) =>
            data[fileName] ? [code, await this.tintPoiPngDataUrl(data[fileName], this.geoNamesPoiFeatureIconColors[code] ?? '')] as const : null
          ));
          this.customPoiPreviewIcons.set(Object.fromEntries(tintedPreviews.filter((entry): entry is readonly [string, string] => entry !== null)));
          const icons = Object.fromEntries(Object.entries(this.geoNamesPoiCustomIcons).flatMap(([code, fileName]) =>
            data[fileName] ? [[code, { fileName, dataUrl: data[fileName] }]] : []
          ));
          if (this.offlineRenderer === renderer) {
            renderer.setGeoNamesPoiFeatureColors(this.geoNamesPoiFeatureColors);
            await renderer.setGeoNamesPoiFeatureIconColors(this.geoNamesPoiFeatureIconColors);
            await renderer.setGeoNamesPoiCustomIcons(icons);
          }
        })
        .catch(error => console.warn('[GeoNames] Could not restore custom POI icons:', error));
    }
  }

  private readonly tintPoiPngDataUrl = async (dataUrl: string, color: string): Promise<string> => {
    if (!dataUrl.startsWith('data:image/png') || !/^#[0-9a-f]{6}$/i.test(color)) return dataUrl;
    const image = new Image();
    image.src = dataUrl;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    if (!context) return dataUrl;
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    const tint = color.match(/[0-9a-f]{2}/gi)!.map(value => parseInt(value, 16));
    let luminanceTotal = 0;
    let opaqueCount = 0;
    for (let i = 0; i < pixels.data.length; i += 4) {
      if (pixels.data[i + 3] < 24) continue;
      luminanceTotal += 0.2126 * pixels.data[i] + 0.7152 * pixels.data[i + 1] + 0.0722 * pixels.data[i + 2];
      opaqueCount++;
    }
    const averageLuminance = opaqueCount ? luminanceTotal / opaqueCount : 255;
    for (let i = 0; i < pixels.data.length; i += 4) {
      if (pixels.data[i + 3] < 24) continue;
      const luminance = 0.2126 * pixels.data[i] + 0.7152 * pixels.data[i + 1] + 0.0722 * pixels.data[i + 2];
      const shade = Math.max(0.2, Math.min(1.35, luminance / Math.max(1, averageLuminance)));
      pixels.data[i] = Math.round(tint[0] * shade);
      pixels.data[i + 1] = Math.round(tint[1] * shade);
      pixels.data[i + 2] = Math.round(tint[2] * shade);
    }
    context.putImageData(pixels, 0, 0);
    return canvas.toDataURL('image/png');
  };

  protected readonly loadGeoNamesPoiIconCatalog = async (reset = false, append = false): Promise<void> => {
    if (!this.desktop || this.poiIconPickerLoading()) return;
    this.poiIconPickerLoading.set(true);
    try {
      const query = this.poiIconPickerSearch().trim().toLowerCase();
      const shouldAppend = append && query === this.poiIconPickerLoadedQuery();
      const offset = shouldAppend ? this.poiIconPickerItems().length : 0;
      const result = await this.desktop.OsmAndAtlas.getGeoNamesPoiIconCatalog(query, offset, 120);
      const tintColor = this.poiIconPickerCurrentIconColor() || (this.poiIconPickerIconColorChanged() ? this.poiIconPickerIconColor() : '');
      const items = await Promise.all(result.items.map(async item => ({ ...item, dataUrl: await this.tintPoiPngDataUrl(item.dataUrl, tintColor) })));
      this.poiIconPickerItems.set(shouldAppend ? [...this.poiIconPickerItems(), ...items] : items);
      this.poiIconPickerLoadedQuery.set(query);
      this.poiIconPickerTotal.set(result.total);
      if (reset) {
        const selectedFileName = this.poiIconPickerSelected();
        if (selectedFileName) {
          requestAnimationFrame(() => {
            const selectedItem = Array.from(document.querySelectorAll<HTMLElement>('.geonames-poi-icon-item'))
              .find(item => item.dataset['fileName'] === selectedFileName);
            selectedItem?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          });
        }
      }
    } catch (error) {
      console.warn('[GeoNames] Could not load PNG icon page:', error);
      this.poiIconPickerApplyError.set(error instanceof Error ? error.message : String(error));
    } finally {
      this.poiIconPickerLoading.set(false);
    }
  };

  protected readonly onGeoNamesPoiIconResultsScroll = (event: Event): void => {
    const element = event.target as HTMLElement | null;
    if (!element || element.scrollHeight - element.scrollTop - element.clientHeight > 240
      || this.poiIconPickerLoading() || this.poiIconPickerItems().length >= this.poiIconPickerTotal()) return;
    void this.loadGeoNamesPoiIconCatalog(false, true);
  };

  protected readonly loadPocketNavigationPoiIconCatalog = async (append = false): Promise<void> => {
    if (!this.desktop || this.pocketNavigationIconPickerLoading()) return;
    this.pocketNavigationIconPickerLoading.set(true);
    try {
      const offset = append ? this.pocketNavigationIconPickerItems().length : 0;
      const result = await this.desktop.OfflineMap.getPocketNavigationPoiIconCatalog(offset, 120);
      this.pocketNavigationIconPickerItems.set(append
        ? [...this.pocketNavigationIconPickerItems(), ...result.items]
        : result.items);
      this.pocketNavigationIconPickerTotal.set(result.total);
    } catch (error) {
      console.warn('[Pocketnavigation] Could not load BMP icon page:', error);
    } finally {
      this.pocketNavigationIconPickerLoading.set(false);
    }
  };

  protected readonly onPocketNavigationPoiIconResultsScroll = (event: Event): void => {
    const element = event.target as HTMLElement | null;
    if (!element || element.scrollHeight - element.scrollTop - element.clientHeight > 240
      || this.pocketNavigationIconPickerLoading() || this.pocketNavigationIconPickerItems().length >= this.pocketNavigationIconPickerTotal()) return;
    void this.loadPocketNavigationPoiIconCatalog(true);
  };

  protected readonly closeGeoNamesPoiIconPicker = (): void => {
    this.poiIconPickerOpen.set(false);
    this.poiIconPickerPoi.set(null);
    this.poiIconPickerFeatureCodeDetails.set(null);
    this.poiIconPickerFeatureCodeLoading.set(false);
    this.poiIconPickerApplying.set(false);
    this.poiIconPickerApplyError.set('');
  };

  protected readonly selectGeoNamesPoiIcon = (fileName: string): void => {
    this.poiIconPickerSelected.set(fileName);
    this.poiIconPickerIconChanged.set(true);
    const selected = this.poiIconPickerItems().find(item => item.fileName === fileName);
    if (selected) {
      this.poiIconPickerCurrent.set(selected);
      this.poiIconPickerCurrentIsCustom.set(true);
    } else if (this.desktop) {
      const featureCode = this.poiIconPickerPoi()?.featureCode;
      void this.desktop.OsmAndAtlas.getGeoNamesPoiIconData([fileName]).then(async data => {
        if (this.poiIconPickerPoi()?.featureCode === featureCode && this.poiIconPickerSelected() === fileName && data[fileName]) {
          const dataUrl = await this.tintPoiPngDataUrl(data[fileName], this.poiIconPickerCurrentIconColor());
          this.poiIconPickerCurrent.set({ fileName, dataUrl });
          this.poiIconPickerCurrentIsCustom.set(true);
        }
      }).catch(error => console.warn('[GeoNames] Could not load selected POI icon preview:', error));
    }
  };

  protected readonly changeGeoNamesPoiIconColor = (color: string): void => {
    this.poiIconPickerIconColor.set(color);
    this.poiIconPickerCurrentIconColor.set(color);
    this.poiIconPickerIconColorChanged.set(true);
    const current = this.poiIconPickerCurrent();
    if (current) void this.tintPoiPngDataUrl(current.dataUrl, color).then(dataUrl => {
      if (this.poiIconPickerCurrent()?.fileName === current.fileName) this.poiIconPickerCurrent.set({ ...current, dataUrl });
    });
    void Promise.all(this.poiIconPickerItems().map(async item => ({ ...item, dataUrl: await this.tintPoiPngDataUrl(item.dataUrl, color) })))
      .then(items => this.poiIconPickerItems.set(items));
  };

  protected readonly resetGeoNamesPoiIconTint = async (): Promise<void> => {
    this.poiIconPickerIconColor.set('#f28c28');
    this.poiIconPickerCurrentIconColor.set('');
    this.poiIconPickerIconColorChanged.set(true);
    if (!this.desktop) return;
    const fileNames = [...new Set([
      ...this.poiIconPickerItems().map(item => item.fileName),
      ...(this.poiIconPickerCurrent() ? [this.poiIconPickerCurrent()!.fileName] : [])
    ])];
    if (!fileNames.length) return;
    try {
      const data = await this.desktop.OsmAndAtlas.getGeoNamesPoiIconData(fileNames);
      this.poiIconPickerItems.update(items => items.map(item => ({ ...item, dataUrl: data[item.fileName] ?? item.dataUrl })));
      const current = this.poiIconPickerCurrent();
      if (current && data[current.fileName]) this.poiIconPickerCurrent.set({ ...current, dataUrl: data[current.fileName] });
    } catch (error) {
      console.warn('[GeoNames] Could not restore original POI icon colors:', error);
    }
  };

  protected readonly changeGeoNamesPoiColor = (color: string): void => {
    this.poiIconPickerColor.set(color);
    this.poiIconPickerColorChanged.set(true);
  };

  protected readonly applyGeoNamesPoiStyle = async (fileName: string | null | undefined, color: string | null | undefined, iconColor: string | null | undefined): Promise<void> => {
    const poi = this.poiIconPickerPoi();
    if (!poi || !this.desktop || this.poiIconPickerApplying()) return;
    this.poiIconPickerApplying.set(true);
    this.poiIconPickerApplyError.set('');
    const nextIcons = { ...this.geoNamesPoiCustomIcons };
    const nextColors = { ...this.geoNamesPoiFeatureColors };
    const nextIconColors = { ...this.geoNamesPoiFeatureIconColors };
    if (fileName !== undefined) {
      if (fileName) nextIcons[poi.featureCode] = fileName;
      else delete nextIcons[poi.featureCode];
    }
    if (color !== undefined) {
      if (color && /^#[0-9a-f]{6}$/i.test(color)) nextColors[poi.featureCode] = color;
      else delete nextColors[poi.featureCode];
    }
    if (iconColor !== undefined) {
      if (iconColor && /^#[0-9a-f]{6}$/i.test(iconColor)) nextIconColors[poi.featureCode] = iconColor;
      else delete nextIconColors[poi.featureCode];
    }
    const featureStyles = Object.fromEntries([...new Set([...Object.keys(this.geoNamesPoiFeatureNames), ...Object.keys(nextIcons), ...Object.keys(nextColors), ...Object.keys(nextIconColors)])].map(code => [code, {
      ...(this.geoNamesPoiFeatureNames[code] ? { name: this.geoNamesPoiFeatureNames[code] } : {}),
      ...(nextIcons[code] ? { icon: nextIcons[code] } : {}),
      ...(nextColors[code] ? { color: nextColors[code] } : {}),
      ...(nextIconColors[code] ? { iconColor: nextIconColors[code] } : {})
    }]));
    try {
      await this.desktop.ProcessManager.setAppSettingsSection('mapWindow', { geonamesPoiFeatureStyles: featureStyles });
      this.geoNamesPoiCustomIcons = nextIcons;
      this.geoNamesPoiFeatureColors = nextColors;
      this.geoNamesPoiFeatureIconColors = nextIconColors;
      this.customPoiPreviewColors.set({ ...nextColors });
      const fileNames = [...new Set(Object.values(nextIcons))];
      const data = fileNames.length ? await this.desktop.OsmAndAtlas.getGeoNamesPoiIconData(fileNames) : {};
      const tintedPreviews = await Promise.all(Object.entries(nextIcons).map(async ([code, name]) =>
        data[name] ? [code, await this.tintPoiPngDataUrl(data[name], nextIconColors[code] ?? '')] as const : null
      ));
      this.customPoiPreviewIcons.set(Object.fromEntries(tintedPreviews.filter((entry): entry is readonly [string, string] => entry !== null)));
      const icons = Object.fromEntries(Object.entries(nextIcons).flatMap(([code, name]) =>
        data[name] ? [[code, { fileName: name, dataUrl: data[name] }]] : []
      ));
      this.offlineRenderer?.setGeoNamesPoiFeatureColors(nextColors);
      await this.offlineRenderer?.setGeoNamesPoiFeatureIconColors(nextIconColors);
      await this.offlineRenderer?.setGeoNamesPoiCustomIcons(icons);
      this.closeGeoNamesPoiIconPicker();
    } catch (error) {
      console.error('[GeoNames] Could not save GeoNames feature style:', error);
      this.poiIconPickerApplyError.set(error instanceof Error ? error.message : String(error));
    } finally {
      this.poiIconPickerApplying.set(false);
    }
  };

  protected readonly openPocketNavigationPoiIconPicker = async (categoryId: string, categoryName: string, currentIconFileName = '', poiName = '', latitude: number | null = null, longitude: number | null = null): Promise<void> => {
    if (!this.desktop) return;
    this.pocketNavigationIconPickerCategory.set({ categoryId, categoryName, poiName, latitude, longitude });
    this.pocketNavigationIconPickerOpen.set(true);
    try {
      if (!this.pocketNavigationPoiIconSettingsLoaded) await this.refreshPocketNavigationPoiIconCatalog();
      const selected = this.pocketNavigationPoiCustomIcons[categoryId] || currentIconFileName || this.pocketNavigationPoiIconCatalog[categoryId]?.fileName || '';
      this.pocketNavigationIconPickerSelected.set(selected);
      if (!this.pocketNavigationIconPickerItems().length) await this.loadPocketNavigationPoiIconCatalog(false);
    } catch (error) {
      console.warn('[Pocketnavigation] Could not open BMP icon catalog:', error);
    }
  };

  protected readonly applyPocketNavigationPoiIcon = async (fileName: string | null): Promise<void> => {
    const category = this.pocketNavigationIconPickerCategory();
    if (!category || !this.desktop) return;
    const next = { ...this.pocketNavigationPoiCustomIcons };
    if (fileName) next[category.categoryId] = fileName;
    else delete next[category.categoryId];
    try {
      await this.desktop.ProcessManager.setAppSettingsSection('mapWindow', { pocketNavigationPoiCategoryIcons: next });
      this.pocketNavigationPoiCustomIcons = next;
      const mappedIcons = this.getPocketNavigationIconsWithOverrides(this.pocketNavigationPoiIconCatalog);
      this.pocketNavigationPoiPreviewIcons.set(mappedIcons);
      await this.offlineRenderer?.setPocketNavigationPoiIcons(mappedIcons);
      this.pocketNavigationIconPickerOpen.set(false);
      this.pocketNavigationIconPickerCategory.set(null);
    } catch (error) {
      console.error('[Pocketnavigation] Could not save category BMP icon:', error);
    }
  };

  protected readonly changeMarkerOpacity = (value: string | number): void => {
    const opacity = Number(value); if (!Number.isFinite(opacity)) return;
    const next = Math.max(0, Math.min(100, Math.round(opacity)));
    this.markerOpacity.set(next); this.saveSetting('markerOpacity', next);
    const markerOpacity = this.markersVisible() ? next / 100 : 0;
    this.mapElement().nativeElement.style.setProperty('--marker-opacity', String(markerOpacity));
    this.offlineRenderer?.setPhotoOpacity(markerOpacity);
  };
  protected readonly changeLocationOpacity = (value: string | number): void => {
    const opacity = Number(value); if (!Number.isFinite(opacity)) return;
    const next = Math.max(0, Math.min(100, Math.round(opacity)));
    this.locationOpacity.set(next); this.saveSetting('locationOpacity', next);
    const opacityValue = this.locationVisible() ? next / 100 : 0;
    this.offlineRenderer?.setCurrentOpacity(opacityValue);
  };
  protected readonly changeGpxOpacity = (value: string | number): void => {
    const opacity = Number(value); if (!Number.isFinite(opacity)) return;
    const next = Math.max(0, Math.min(100, Math.round(opacity)));
    this.gpxOpacity.set(next); void this.persistGpxMapSettings({ opacity: next }); this.applyGpxTrack();
  };
  protected readonly gpxSelection = (): string => this.gpxVisible() ? this.gpxColor() : 'off';
  protected readonly changeGpxColor = (value: string): void => {
    if (value === 'off') { this.gpxVisible.set(false); void this.persistGpxMapSettings({ visible: false }); }
    else if (this.gpxColors.some(color => color.value === value)) {
      this.gpxColor.set(value); this.gpxVisible.set(true);
      void this.persistGpxMapSettings({ color: value, visible: true });
    } else return;
    this.colorMenuOpen.set(false);
    this.applyGpxTrack();
  };
  protected readonly formatGpxDate = (timestamp: number): string =>
    Number.isFinite(timestamp) && timestamp > 0 ? formatOsDateTime(timestamp) : '—';
  protected readonly gpxTrackTimeRange = (path: string): string => {
    const timestamps = (this.gpxPointDataByTrack.get(path) ?? []).flat()
      .map(point => point.timestamp ? Date.parse(point.timestamp) : Number.NaN)
      .filter(value => Number.isFinite(value))
      .sort((a, b) => a - b);
    return timestamps.length
      ? `${this.formatGpxDate(timestamps[0])} – ${this.formatGpxDate(timestamps[timestamps.length - 1])}`
      : '—';
  };
  protected readonly markerTimestampRange = (): { minimum: string; maximum: string } => {
    const timestamps = this.directoryPhotoTimestampMarkers
      .map(marker => marker.gpsTimestamp ?? Number.NaN)
      .filter(value => Number.isFinite(value))
      .sort((a, b) => a - b);
    return timestamps.length
      ? { minimum: this.formatGpxDate(timestamps[0] * 1000), maximum: this.formatGpxDate(timestamps[timestamps.length - 1] * 1000) }
      : { minimum: '—', maximum: '—' };
  };
  protected readonly formatGpxFileSize = (bytes: number): string => {
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = bytes / 1024, unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[unit]}`;
  };
  protected readonly refreshLatestGpxElevationProfile = async (_importedDrive?: string): Promise<void> => {
    if (!this.desktop) return;
    const requestId = ++this.gpxElevationProfileRequestId;
    const tracks = (this.gpxListMode() === 'database' ? this.gpxDatabaseTracks() : this.gpxTracks())
      .filter(track => track.active !== false && !track.missing && !track.readError)
      .map(track => ({ track, sourcePath: track.databasePath || track.path }))
      .filter(entry => /^[a-z]:[\\/]/i.test(entry.sourcePath));
    this.latestGpxElevationProfileBusy.set(tracks.length > 0);
    this.latestGpxElevationProfileError.set(tracks.length ? '' : 'No active GPX tracks with local cache paths are available.');
    this.gpxElevationProfiles.set([]);
    if (!tracks.length) { this.latestGpxElevationProfileBusy.set(false); return; }
    try {
      const results = await Promise.all(tracks.map(async ({ track, sourcePath }) => ({
        track, profile: await this.desktop!.CacheManager.getLatestGpxElevationProfile(sourcePath)
      })));
      if (requestId !== this.gpxElevationProfileRequestId) return;
      const available = results.filter((entry): entry is { track: GpxTrackFile; profile: GpxElevationProfile } => !!entry.profile);
      this.gpxElevationProfiles.set(available);
      if (!available.length) this.latestGpxElevationProfileError.set('None of the active GPX tracks has timestamped elevation data in its cache database.');
      else if (available.length < tracks.length) this.latestGpxElevationProfileError.set(`${tracks.length - available.length} active GPX track(s) have no timestamped elevation data and were skipped.`);
    } catch (error) {
      if (requestId !== this.gpxElevationProfileRequestId) return;
      this.gpxElevationProfiles.set([]);
      this.latestGpxElevationProfileError.set(error instanceof Error ? error.message : String(error));
    } finally {
      if (requestId === this.gpxElevationProfileRequestId) this.latestGpxElevationProfileBusy.set(false);
    }
  };

  protected readonly trackGpxDatabaseKey = (): string | undefined => {
    const configuredPath = this.gpxTracks().find(track => /^[a-z]:[\\/]/i.test(track.path) && !track.path.startsWith('memory:'))?.path;
    return configuredPath?.slice(0, 2);
  };

  private scheduleGpxDatabaseViewportRefresh(): void {
    if (this.gpxListMode() === 'database') {
      if (this.gpxDatabaseViewportRefreshTimer !== null) window.clearTimeout(this.gpxDatabaseViewportRefreshTimer);
      this.gpxDatabaseViewportRefreshTimer = window.setTimeout(() => {
        this.gpxDatabaseViewportRefreshTimer = null;
        if (this.gpxListMode() === 'database') void this.showGpxFilesVisibleOnMap();
      }, 350);
    }
    if (this.directoryMarkersEnabled() && this.useAllPhotosInDb()) {
      if (this.markerViewportRefreshTimer !== null) window.clearTimeout(this.markerViewportRefreshTimer);
      this.markerViewportRefreshTimer = window.setTimeout(() => {
        this.markerViewportRefreshTimer = null;
        if (this.directoryMarkersEnabled() && this.useAllPhotosInDb()) void this.scanDirectoryMarkers();
      }, 350);
    }
  }

  protected readonly showGpxFilesVisibleOnMap = async (): Promise<void> => {
    const queryGeneration = ++this.gpxDatabaseQueryGeneration;
    const desktop = this.desktop;
    if (!desktop) { this.gpxDatabaseQueryBusy.set(false); this.gpxDatabaseQueryStatus.set('The desktop GPX database service is unavailable.'); return; }
    await this.ensureGpxDatabaseTrackSettingsLoaded();
    const mapBounds = this.offlineRenderer?.map.getBounds();
    if (!mapBounds) {
      this.gpxDatabaseQueryBusy.set(false);
      this.gpxDatabaseQueryStatus.set('The map is not ready yet.');
      return;
    }
    const bounds = {
      west: mapBounds.getWest(),
      south: Math.max(-90, mapBounds.getSouth()),
      east: mapBounds.getEast(),
      north: Math.min(90, mapBounds.getNorth())
    };
    if (bounds.west < -180 || bounds.east > 180 || bounds.west > bounds.east) {
      this.gpxDatabaseQueryBusy.set(false);
      this.gpxDatabaseQueryStatus.set('The current map viewport crosses the date line; this query is not supported yet.');
      return;
    }
    this.gpxDatabaseQueryBusy.set(true);
    this.gpxDatabaseQueryStatus.set('');
    try {
      const configuredPath = this.gpxTracks().find(track => /^[a-z]:[\\/]/i.test(track.path))?.path
        ?? this.gpxDatabaseTracks().find(track => track.databasePath && /^[a-z]:[\\/]/i.test(track.databasePath))?.databasePath;
      const databaseKey = configuredPath?.slice(0, 2);
      const results = await desktop.CacheManager.getGpxFilesInBounds(bounds, databaseKey);
      if (queryGeneration !== this.gpxDatabaseQueryGeneration) return;
      for (const previous of this.gpxDatabaseTracks()) {
        this.gpxSegmentsByTrack.delete(previous.path);
        this.gpxVisibleSegmentsCache.delete(previous.path);
        this.gpxViewportChunkCache.delete(previous.path);
        this.gpxViewportChunkPreparing.delete(previous.path);
        this.gpxPointDataByTrack.delete(previous.path);
        this.gpxSpeedSegmentsCache.delete(previous.path);
      }
      const previousSettings = new Map(this.gpxDatabaseTracks().map(track => [track.databasePath || '', track]));
      const tracks: GpxTrackFile[] = results.map((file, index) => {
        const path = 'db-cache:' + file.path;
        const previous = { ...previousSettings.get(file.path), ...this.gpxDatabaseTrackSettings.get(file.path) };
        const pointSegments: GpxTrackPoint[][] = file.segments.map(segment => segment.map(point => ({
          latitude: point.latitude,
          longitude: point.longitude,
          elevation: null,
          timestamp: point.timestamp === null ? null : new Date(point.timestamp).toISOString(),
          inViewport: point.inViewport
        })));
        const coordinates = pointSegments.map(segment => segment.map(point => [point.latitude, point.longitude] as [number, number]));
        this.gpxPointDataByTrack.set(path, pointSegments);
        this.gpxSegmentsByTrack.set(path, coordinates);
        void this.prepareGpxViewportChunks({ path, name: file.name, sizeBytes: file.sizeBytes, lastModified: file.lastModified }, coordinates).then(() => this.applyGpxTrack());
        return {
          path, databasePath: file.path, name: file.name, sizeBytes: file.sizeBytes,
          lastModified: file.lastModified, active: previous?.active ?? true,
          color: previous?.color ?? this.gpxColors[index % this.gpxColors.length]?.value ?? this.gpxColor(),
          colorMode: previous?.colorMode ?? 'fixed', speedPalette: previous?.speedPalette ?? 'spectrum', customColor1: previous?.customColor1, customColor2: previous?.customColor2, customColor3: previous?.customColor3,
          speedMinKmh: previous?.speedMinKmh ?? 0, speedMaxKmh: previous?.speedMaxKmh ?? 120, elevationMinM: previous?.elevationMinM ?? 0, elevationMaxM: previous?.elevationMaxM ?? 3000,
          lineStyle: previous?.lineStyle ?? 'solid', lineWidth: previous?.lineWidth ?? 3,
          showDirection: previous?.showDirection ?? false, directionIntervalPx: previous?.directionIntervalPx ?? 120,
          directionArrowSizePx: previous?.directionArrowSizePx ?? 16, directionArrowOutlineWidthPx: previous?.directionArrowOutlineWidthPx ?? 2,
          trackShadowStrength: previous?.trackShadowStrength ?? 0, arrowShadowStrength: previous?.arrowShadowStrength ?? 0, trackOutlineStrength: previous?.trackOutlineStrength ?? 0,
          directionStyle: previous?.directionStyle ?? 'classic'
        };
      });
      this.gpxDatabaseTracks.set(tracks);
      this.gpxListMode.set('database');
      this.rebuildGpxSegments();
      this.applyGpxTrack();
      const matchingPoints = results.reduce((total, file) => total + file.matchingPoints, 0);
      this.gpxDatabaseQueryStatus.set(results.length
        ? results.length + ' file(s), ' + formatNumber(matchingPoints) + ' point(s) in the current map viewport.'
        : 'No GPX track points found in the current map viewport.');
    } catch (error) {
      if (queryGeneration === this.gpxDatabaseQueryGeneration) this.gpxDatabaseQueryStatus.set(error instanceof Error ? error.message : String(error));
    } finally {
      if (queryGeneration === this.gpxDatabaseQueryGeneration) this.gpxDatabaseQueryBusy.set(false);
    }
  };

  protected readonly showRecentGpxFiles = (): void => {
    this.gpxDatabaseQueryGeneration++;
    if (this.gpxDatabaseViewportRefreshTimer !== null) {
      window.clearTimeout(this.gpxDatabaseViewportRefreshTimer);
      this.gpxDatabaseViewportRefreshTimer = null;
    }
    this.gpxDatabaseQueryBusy.set(false);
    this.gpxListMode.set('recent');
    this.gpxDatabaseQueryStatus.set('');
    this.rebuildGpxSegments();
    this.applyGpxTrack();
    void this.refreshLatestGpxElevationProfile();
  };

  protected readonly selectAllGpxTracks = (): void => {
    const tracks = this.gpxTracks().map(track => ({ ...track, active: true }));
    this.gpxTracks.set(tracks);
    void this.persistGpxTracks(tracks);
    this.rebuildGpxSegments();
    this.applyGpxTrack();
    void this.refreshLatestGpxElevationProfile();
  };

  protected readonly deselectAllGpxTracks = (): void => {
    const tracks = this.gpxTracks().map(track => ({ ...track, active: false }));
    this.gpxTracks.set(tracks);
    void this.persistGpxTracks(tracks);
    this.rebuildGpxSegments();
    this.applyGpxTrack();
    void this.refreshLatestGpxElevationProfile();
  };

  protected readonly deleteAllGpxTracks = async (): Promise<void> => {
    this.gpxSegmentsByTrack.clear();
    this.gpxVisibleSegmentsCache.clear();
    this.gpxViewportChunkCache.clear();
    this.gpxViewportChunkPreparing.clear();
    this.gpxPointDataByTrack.clear();
    this.gpxSegmentNamesByTrack.clear();
    this.gpxSpeedSegmentsCache.clear();
    this.gpxTracks.set([]);
    await this.persistGpxTracks([]);
    this.rebuildGpxSegments();
    this.applyGpxTrack();
    this.gpxElevationProfiles.set([]);
    this.latestGpxElevationProfileError.set('No active GPX tracks with local cache paths are available.');
  };

  protected readonly importGpxTrack = (): void => {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = '.gpx,application/gpx+xml,application/xml,text/xml'; input.multiple = true;
    input.addEventListener('change', () => {
      const files = Array.from(input.files ?? []);
      if (!files.length) return;
      void this.addGpxFiles(files);
    }, { once: true });
    input.click();
  };

  private async addGpxFiles(files: File[]): Promise<void> {
    this.gpxImportStatus.set(`Preparing ${files.length} GPX file(s)…`);
    this.gpxError.set('');
    const added: GpxTrackFile[] = [];
    const current = this.gpxTracks();
    for (const file of files) {
      const path = this.desktop?.getPathForFile(file) ?? '';
      if (current.some(track => (path && track.path === path) || (!path && track.name === file.name && track.sizeBytes === file.size))) continue;
      try {
        this.gpxImportStatus.set(`Reading ${file.name} (${added.length + 1}/${files.length})…`);
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const content = await file.text();
        this.gpxImportStatus.set(`Parsing GPX: ${file.name}…`);
        this.gpxProgress.set({ active: true, percent: 1, label: `Preparing ${file.name}…` });
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        const parsedData = await this.parseGpxTrackBundle(content, (processed, total) => {
          this.gpxImportStatus.set(`Parsing ${file.name}: ${formatNumber(processed)} / ${formatNumber(total)} points…`);
          this.gpxProgress.set({ active: true, percent: Math.min(88, Math.round(processed / Math.max(1, total) * 88)), label: `Parsing ${file.name}: ${formatNumber(processed)} / ${formatNumber(total)} points` });
        });
        const { coordinates: parsed, pointData, segmentNames } = parsedData;
        const pointCount = pointData.reduce((total, segment) => total + segment.length, 0);
        this.gpxImportStatus.set(`Loaded ${formatNumber(pointCount)} points in ${formatNumber(pointData.length)} segments. Updating map…`);
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const trackPath = path || `memory:${file.name}:${file.lastModified}`;
        added.push({
          path: trackPath, name: file.name, sizeBytes: file.size, lastModified: file.lastModified,
          active: true,
          color: this.gpxColors[(current.length + added.length) % this.gpxColors.length]?.value ?? this.gpxColor(),
          lineStyle: 'solid', lineWidth: 4, showDirection: false, directionStyle: 'classic'
        });
        this.gpxSegmentsByTrack.set(trackPath, parsed);
        await this.prepareGpxViewportChunks(added[added.length - 1], parsed);
        this.gpxPointDataByTrack.set(trackPath, pointData);
        this.gpxSegmentNamesByTrack.set(trackPath, segmentNames);
      } catch (error) {
        this.gpxError.set(`${file.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!added.length) { this.gpxImportStatus.set(''); this.gpxProgress.set({ active: false, percent: 0, label: '' }); return; }
    const next = [...current, ...added];
    this.gpxTracks.set(next);
    void this.persistGpxTracks(next.filter(track => !track.path.startsWith('memory:')));
    this.gpxListMode.set('recent');
    this.gpxDatabaseQueryStatus.set('');
    this.gpxError.set('');
    const drawingPoints = added.reduce((total, track) => total + (this.gpxPointDataByTrack.get(track.path) ?? []).reduce((sum, segment) => sum + segment.length, 0), 0);
    this.gpxImportStatus.set(`Drawing ${formatNumber(drawingPoints)} GPX points on the map…`);
    this.gpxProgress.set({ active: true, percent: 92, label: `Preparing ${formatNumber(drawingPoints)} GPX points for the map` });
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    this.gpxProgress.set({ active: true, percent: 96, label: 'Drawing GPX tracks on the map…' });
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    this.rebuildGpxSegments();
    this.applyGpxTrack();
    this.fitGpxTrack();
    this.gpxProgress.set({ active: true, percent: 99, label: 'Finishing GPX cache update…' });

    // Keep the per-drive GPX cache in sync with tracks added directly from files.
    const cachePaths = added.map(track => track.path).filter(path => !path.startsWith('memory:'));
    const importedPoints = added.reduce((total, track) => total + (this.gpxPointDataByTrack.get(track.path) ?? []).reduce((sum, segment) => sum + segment.length, 0), 0);
    const importedSegments = added.reduce((total, track) => total + (this.gpxPointDataByTrack.get(track.path) ?? []).length, 0);
    if (this.desktop && cachePaths.length > 0) {
      try {
        this.gpxImportStatus.set(`Updating cache: ${formatNumber(importedPoints)} points · ${formatNumber(importedSegments)} segments…`);
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const result = await this.desktop.CacheManager.importGpxFiles(cachePaths);
        if (result.errors > 0) {
          this.gpxError.set(`GPX cache import completed with ${result.errors} error(s).`);
        }
        const importedDrives = [...new Set(cachePaths.map(path => path.slice(0, 2).toUpperCase()))];
        await this.refreshLatestGpxElevationProfile(importedDrives[0]);
      } catch (error) {
        this.gpxError.set(`Could not update the GPX cache: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.gpxImportStatus.set(`Loaded ${formatNumber(added.length)} GPX file(s) · ${formatNumber(importedSegments)} segments · ${formatNumber(importedPoints)} points.`);
    this.gpxProgress.set({ active: false, percent: 100, label: '' });
  }

  protected readonly openGpxTrack = async (track: GpxTrackFile): Promise<void> => {
    if (!this.desktop || track.missing || track.path.startsWith('memory:')) return;
    const error = await this.desktop.ProcessManager.openPath(track.path);
    if (error) this.gpxError.set(error);
  };

  protected readonly deleteLastSavedRouteGpx = async (): Promise<void> => {
    const path = this.lastSavedRouteGpxPath();
    if (!path || !this.desktop) return;
    try {
      const result = await this.desktop.FileSystem.deleteFile(path);
      if (!result.success) throw new Error(result.errorMessage || 'Could not delete the GPX file.');
      await this.removeGpxTrack(path);
      this.lastSavedRouteGpxPath.set('');
      this.routeStatus.set('Deleted GPX file: ' + path);
    } catch (error) {
      this.routeStatus.set(error instanceof Error ? error.message : String(error));
    }
  };

  protected readonly removeGpxTrack = async (path: string): Promise<void> => {
    const next = this.gpxTracks().filter(track => track.path !== path);
    this.gpxSegmentsByTrack.delete(path);
    this.gpxVisibleSegmentsCache.delete(path);
    this.gpxViewportChunkCache.delete(path);
    this.gpxViewportChunkPreparing.delete(path);
    this.gpxPointDataByTrack.delete(path);
    this.gpxSegmentNamesByTrack.delete(path);
    this.gpxSpeedSegmentsCache.delete(path);
    this.gpxTracks.set(next);
    void this.persistGpxTracks(next.filter(track => !track.path.startsWith('memory:')));

    // The remaining tracks are already parsed and cached. Rebuild the rendered
    // collection from those caches instead of rereading and reparsing every file.
    this.rebuildGpxSegments();
    this.applyGpxTrack();
    void this.refreshLatestGpxElevationProfile();
  };


  private gpxSettingsWriteQueue: Promise<void> = Promise.resolve();

  private async persistGpxMapSettings(patch: Record<string, unknown>): Promise<void> {
    if (!this.desktop) return;
    const settings = await this.desktop.ProcessManager.getAppSettings().catch(error => {
      const message = error instanceof Error ? error.message : String(error);
      this.gpxError.set('Could not restore saved GPX tracks: ' + message);
      return null;
    });
    if (!settings) { this.gpxRestoreBusy.set(false); return; }
    const gpx = settings['gpx'] && typeof settings['gpx'] === 'object'
      ? settings['gpx'] as Record<string, unknown> : {};
    const mapView = gpx['mapWindow'] && typeof gpx['mapWindow'] === 'object'
      ? gpx['mapWindow'] as Record<string, unknown> : {};
    const legacyMapWindow = settings['mapWindow'] && typeof settings['mapWindow'] === 'object'
      ? settings['mapWindow'] as Record<string, unknown> : {};
    await this.desktop.ProcessManager.setAppSettingsSection('gpx', {
      mapWindow: { ...mapView, ...patch }
    });
    if (legacyMapWindow['gpxColor'] !== undefined || legacyMapWindow['gpxOpacity'] !== undefined || legacyMapWindow['gpxVisible'] !== undefined) {
      await this.desktop.ProcessManager.setAppSettingsSection('mapWindow', {
        gpxColor: undefined, gpxOpacity: undefined, gpxVisible: undefined
      });
    }
  }


  private async persistGpxTracks(tracks: GpxTrackFile[]): Promise<void> {
    if (!this.desktop) return;
    const serializedTracks = serializeGpxTracks(tracks, this.gpxColors, this.gpxColor());
    const operation = this.gpxSettingsWriteQueue.then(async () => {
      const settings = await this.desktop!.ProcessManager.getAppSettings();
      await this.desktop!.ProcessManager.setAppSettingsSection('gpx', {
        tracks: serializedTracks
      });
      // Remove former map-window GPX keys once they have been copied to the shared list.
      const mapWindow = settings['mapWindow'] && typeof settings['mapWindow'] === 'object'
        ? settings['mapWindow'] as Record<string, unknown> : {};
      if (mapWindow['gpxTracks'] !== undefined || mapWindow['gpxPath'] !== undefined || mapWindow['gpxFileName'] !== undefined) {
        await this.desktop!.ProcessManager.setAppSettingsSection('mapWindow', {
          gpxTracks: undefined, gpxPath: undefined, gpxFileName: undefined
        });
      }
    });
    this.gpxSettingsWriteQueue = operation.catch(error => console.error('[GPX] Could not save tracks to application config:', error));
    await operation;
  }


  private async restoreGpxTrack(): Promise<void> {
    if (!this.desktop) return;
    this.gpxRestoreBusy.set(true);
    this.gpxRestoreStatus.set('Loading saved GPX tracks…');
    const settings = await this.desktop.ProcessManager.getAppSettings();
    const gpx = settings['gpx'] && typeof settings['gpx'] === 'object'
      ? settings['gpx'] as Record<string, unknown> : {};
    const mapView = gpx['mapWindow'] && typeof gpx['mapWindow'] === 'object'
      ? gpx['mapWindow'] as Record<string, unknown> : {};
    const legacyMapWindow = settings['mapWindow'] && typeof settings['mapWindow'] === 'object'
      ? settings['mapWindow'] as Record<string, unknown> : {};
    const color = mapView['color'] ?? legacyMapWindow['gpxColor'];
    if (typeof color === 'string' && this.gpxColors.some(item => item.value === color)) this.gpxColor.set(color);
    const opacity = Number(mapView['opacity'] ?? legacyMapWindow['gpxOpacity']);
    if (Number.isFinite(opacity) && opacity >= 0 && opacity <= 100) this.gpxOpacity.set(opacity);
    const visible = mapView['visible'] ?? legacyMapWindow['gpxVisible'];
    if (typeof visible === 'boolean' || visible === 'true' || visible === 'false') this.gpxVisible.set(visible === true || visible === 'true');
    if (mapView['color'] === undefined || mapView['opacity'] === undefined || mapView['visible'] === undefined) {
      await this.persistGpxMapSettings({ color: this.gpxColor(), opacity: this.gpxOpacity(), visible: this.gpxVisible() });
    }
    let tracks: GpxTrackFile[] = Array.isArray(gpx['tracks'])
      ? gpx['tracks'].filter((track): track is GpxTrackFile =>
          !!track && typeof track === 'object' && typeof track.path === 'string' && typeof track.name === 'string')
      : [];
    if (!tracks.length) {
      const mapWindow = settings['mapWindow'] && typeof settings['mapWindow'] === 'object'
        ? settings['mapWindow'] as Record<string, unknown> : {};
      const legacyStored = mapWindow['gpxTracks'];
      if (typeof legacyStored === 'string') {
        try {
          const parsed: unknown = JSON.parse(legacyStored);
          if (Array.isArray(parsed)) tracks = parsed.filter((track): track is GpxTrackFile =>
            !!track && typeof track === 'object' && typeof track.path === 'string' && typeof track.name === 'string');
        } catch { /* Continue with the former single-track keys. */ }
      }
      if (!tracks.length) {
        const legacyPath = typeof mapWindow['gpxPath'] === 'string' ? mapWindow['gpxPath'] : '';
        const legacyName = typeof mapWindow['gpxFileName'] === 'string' ? mapWindow['gpxFileName'] : '';
        if (legacyPath && legacyName) tracks = [{ path: legacyPath, name: legacyName, sizeBytes: 0, lastModified: 0 }];
      }
    }
    // Also migrate the former image-view single-track config fields into the shared list.
    const preferences = settings['preferences'] && typeof settings['preferences'] === 'object'
      ? settings['preferences'] as Record<string, unknown> : {};
    const legacyImagePath = typeof preferences['gpxTrackPath'] === 'string' ? preferences['gpxTrackPath']
      : typeof settings['gpxTrackPath'] === 'string' ? settings['gpxTrackPath'] as string : '';
    const legacyImageName = typeof preferences['gpxTrackFileName'] === 'string' ? preferences['gpxTrackFileName']
      : typeof settings['gpxTrackFileName'] === 'string' ? settings['gpxTrackFileName'] as string : '';
    if (legacyImagePath && legacyImageName && !tracks.some(track => track.path === legacyImagePath)) {
      tracks.push({ path: legacyImagePath, name: legacyImageName, sizeBytes: 0, lastModified: 0, active: true });
      const imageView = gpx['imageView'] && typeof gpx['imageView'] === 'object'
        ? gpx['imageView'] as Record<string, unknown> : {};
      await this.desktop.ProcessManager.setAppSettingsSection('gpx', {
        imageView: { ...imageView, activePath: legacyImagePath }
      });
    }
    if (legacyImagePath || legacyImageName) {
      await this.desktop.ProcessManager.setAppSettingsSection('root', {
        gpxTrackPath: undefined, gpxTrackFileName: undefined
      });
    }
    if (legacyImagePath || legacyImageName || preferences['gpxTrackOpacity'] !== undefined
        || preferences['gpxTrackColor'] !== undefined || preferences['gpxTrackVisible'] !== undefined) {
      await this.desktop.ProcessManager.setAppSettingsSection('preferences', {
        gpxTrackPath: undefined, gpxTrackFileName: undefined,
        gpxTrackOpacity: undefined, gpxTrackColor: undefined, gpxTrackVisible: undefined
      });
    }
    const available: GpxTrackFile[] = [];
    this.gpxSegmentsByTrack.clear();
    this.gpxPointDataByTrack.clear();
    this.gpxSegmentNamesByTrack.clear();
    this.gpxSpeedSegmentsCache.clear();
    for (const storedTrack of tracks) {
      let track = storedTrack;
      let [result, metadata] = await Promise.all([
        this.desktop.FileSystem.readText(track.path),
        readGpxFileMetadata(this.desktop?.FileSystem, track.path)
      ]);
      if (!result.success) {
        const replacementPath = await findTimestampPrefixedGpxPath(this.desktop?.FileSystem, track.path);
        if (replacementPath) {
          track = { ...track, path: replacementPath, name: replacementPath.split(/[\\/]/).pop() ?? track.name };
          [result, metadata] = await Promise.all([
            this.desktop.FileSystem.readText(track.path),
            readGpxFileMetadata(this.desktop?.FileSystem, track.path)
          ]);
          if (result.success) {
            console.info('[GPX] Restored renamed track from date-prefixed file:', { previousPath: storedTrack.path, resolvedPath: track.path });
          }
        }
      }
      if (!result.success) { available.push({ ...track, missing: metadata === null, readError: metadata !== null }); continue; }
      try {
        this.gpxRestoreStatus.set(`Loading ${track.name}…`);
        this.gpxProgress.set({ active: true, percent: 1, label: `Preparing ${track.name}…` });
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        const parsedData = await this.parseGpxTrackBundle(result.data, (processed, total) => {
          this.gpxRestoreStatus.set(`Loading ${track.name}: ${formatNumber(processed)} / ${formatNumber(total)} points…`);
          this.gpxProgress.set({ active: true, percent: Math.min(88, Math.round(processed / Math.max(1, total) * 88)), label: `Loading ${track.name}: ${formatNumber(processed)} / ${formatNumber(total)} points` });
        });
        const active = track.active !== false;
        this.gpxPointDataByTrack.set(track.path, parsedData.pointData);
        this.gpxSegmentNamesByTrack.set(track.path, parsedData.segmentNames);
        this.gpxSegmentsByTrack.set(track.path, parsedData.coordinates);
        await this.prepareGpxViewportChunks(track, parsedData.coordinates);
        available.push({ ...track, sizeBytes: metadata?.size ?? track.sizeBytes, lastModified: metadata?.modifiedAt ?? track.lastModified, missing: false, readError: false, active, color: this.gpxColors.some(item => item.value === track.color) ? track.color : this.gpxColor(), lineStyle: ['solid', 'dashed', 'dotted', 'long-dashed', 'short-dashed', 'dash-dot', 'dash-dot-dot'].includes(track.lineStyle ?? '') ? (track.lineStyle ?? 'solid') : 'solid', lineWidth: [1, 2, 3, 4, 5, 6, 8, 10].includes(track.lineWidth ?? 4) ? (track.lineWidth ?? 4) : 4, showDirection: track.showDirection === true, directionIntervalPx: track.directionIntervalPx ?? 120, directionArrowSizePx: track.directionArrowSizePx ?? 16, directionArrowOutlineWidthPx: track.directionArrowOutlineWidthPx ?? 2, trackShadowStrength: track.trackShadowStrength ?? 0, arrowShadowStrength: track.arrowShadowStrength ?? 0, trackOutlineStrength: track.trackOutlineStrength ?? 0, directionStyle: ['classic', 'chevron', 'triangle', 'thin', 'large-classic', 'large-chevron', 'large-triangle'].includes(track.directionStyle ?? '') ? (track.directionStyle ?? 'classic') : 'classic' });
      } catch (error) { this.gpxError.set(`${track.name}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    this.gpxTracks.set(available);
    void this.persistGpxTracks(available);
    this.gpxProgress.set({ active: true, percent: 92, label: 'Preparing GPX tracks for the map…' });
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    await this.rebuildGpxSegmentsForRestore();
    this.gpxProgress.set({ active: true, percent: 96, label: 'Drawing GPX tracks on the map…' });
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    this.applyGpxTrack();
    this.gpxProgress.set({ active: false, percent: 100, label: '' });
    this.gpxRestoreBusy.set(false);
    this.gpxRestoreStatus.set('');
    // Register viewport refresh once the MapLibre instance is ready.
    // MapLibre expose the same moveend event; zoomend is included for settled zooms.
    this.offlineRenderer?.map.on('movestart', this.suspendGpxViewportRendering);
    this.offlineRenderer?.map.on('moveend', this.refreshGpxViewport);
    this.offlineRenderer?.map.on('zoomend', this.refreshGpxViewport);
  }

  protected readonly changeGpxTrackColor = (path: string, color: string): void => {
    if (!this.gpxColors.some(item => item.value === color)) return;
    this.updateGpxTrack(path, { color });
    this.gpxTrackColorMenuOpen.set(null);
  };
  protected readonly changeGpxTrackLineStyle = (path: string, lineStyle: string): void => {
    if (!['solid', 'dashed', 'dotted', 'long-dashed', 'short-dashed', 'dash-dot', 'dash-dot-dot'].includes(lineStyle)) return;
    this.updateGpxTrack(path, { lineStyle: lineStyle as GpxTrackFile['lineStyle'] });
    this.gpxTrackLineStyleMenuOpen.set(null);
  };
  protected readonly changeGpxTrackLineWidth = (path: string, value: string): void => {
    const lineWidth = Number(value);
    if (![1, 2, 3, 4, 5, 6, 8, 10].includes(lineWidth)) return;
    this.updateGpxTrack(path, { lineWidth });
  };
  protected readonly changeGpxTrackDirection = (path: string, value: string): void => {
    const styles = ['classic', 'chevron', 'triangle', 'thin', 'large-classic', 'large-chevron', 'large-triangle'];
    if (value !== 'off' && !styles.includes(value)) return;
    const currentStyle = this.gpxTracks().find(track => track.path === path)?.directionStyle ?? 'classic';
    this.updateGpxTrack(path, {
      showDirection: value !== 'off',
      directionStyle: value === 'off' ? currentStyle : value as GpxTrackFile['directionStyle']
    });
    this.gpxTrackDirectionMenuOpen.set(null);
  };
  private updateGpxTrack(path: string, patch: Partial<Pick<GpxTrackFile, 'color' | 'colorMode' | 'speedPalette' | 'customColor1' | 'customColor2' | 'customColor3' | 'speedMinKmh' | 'speedMaxKmh' | 'elevationMinM' | 'elevationMaxM' | 'lineStyle' | 'lineWidth' | 'showDirection' | 'directionIntervalPx' | 'directionArrowSizePx' | 'directionArrowOutlineWidthPx' | 'trackShadowStrength' | 'arrowShadowStrength' | 'trackOutlineStrength' | 'directionStyle' | 'active'>>): void {
    const next = this.gpxTracks().map(track => track.path === path ? { ...track, ...patch } : track);
    this.gpxTracks.set(next);
    void this.persistGpxTracks(next.filter(track => !track.path.startsWith('memory:')));
    this.applyGpxTrack();
  }

  protected readonly changeGpxTrackActive = (path: string, active: boolean): void => {
    const next = this.gpxTracks().map(track => track.path === path ? { ...track, active } : track);
    this.gpxTracks.set(next);
    void this.persistGpxTracks(next.filter(track => !track.path.startsWith('memory:')));
    this.rebuildGpxSegments();
    this.applyGpxTrack();
    void this.refreshLatestGpxElevationProfile();
  };

  private rebuildGpxSegments(): void {
    // Update the time range before filtering points; otherwise the initial
    // persisted slider range (0..0) hides every timestamped point.
    this.updateTimeSliderBounds();
    const sourceTracks = this.gpxListMode() === 'database' ? this.gpxDatabaseTracks() : this.gpxTracks();
    this.gpxSegments = sourceTracks
      .filter(track => track.active !== false)
      .flatMap(track => this.visibleGpxSegments(track));
    this.updateWalkingMarker();
  }

  private async rebuildGpxSegmentsForRestore(): Promise<void> {
    // A large Search Helper GPX may contain hundreds of separate OSM tracks.
    // Yield between tracks so Angular/Electron can keep painting and updating
    // the restore progress instead of appearing frozen at 92%.
    this.updateTimeSliderBounds();
    const sourceTracks = this.gpxListMode() === 'database' ? this.gpxDatabaseTracks() : this.gpxTracks();
    const activeTracks = sourceTracks.filter(track => track.active !== false);
    const visibleSegments: [number, number][][] = [];
    await new Promise<void>(resolve => setTimeout(resolve, 0));

    for (let index = 0; index < activeTracks.length; index++) {
      const track = activeTracks[index];
      if (track) visibleSegments.push(...this.visibleGpxSegments(track));
      if ((index + 1) % 8 === 0 || index === activeTracks.length - 1) {
        const fraction = (index + 1) / Math.max(1, activeTracks.length);
        const percent = 92 + Math.min(3, Math.floor(fraction * 3));
        this.gpxProgress.set({
          active: true,
          percent,
          label: `Preparing GPX tracks for the map: ${formatNumber(index + 1)} / ${formatNumber(activeTracks.length)} tracks`
        });
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
    }

    this.gpxSegments = visibleSegments;
    this.updateWalkingMarker();
  }

  private visibleGpxSegments(track: GpxTrackFile): [number, number][][] {
    const source = this.gpxSegmentsByTrack.get(track.path) ?? this.emptyGpxCoordinateSegments;
    const pointSegments = this.gpxPointDataByTrack.get(track.path) ?? this.emptyGpxPointSegments;
    const timeRange = this.timeSliderActive()
      ? { start: this.timeSliderStart(), end: this.timeSliderEnd() }
      : null;
    const databaseTrack = !!track.databasePath;
    const timeStart = timeRange?.start ?? null;
    const timeEnd = timeRange?.end ?? null;
    const cached = this.gpxVisibleSegmentsCache.get(track.path);
    // Keep the filtered geometry reference stable. viewportGpxSegments uses
    // this reference to identify its chunk cache; returning a fresh array on
    // every applyGpxTrack call would otherwise restart chunk preparation
    // indefinitely while the Time Slider is active.
    if (cached
      && cached.source === source
      && cached.pointSegments === pointSegments
      && cached.databaseTrack === databaseTrack
      && cached.timeStart === timeStart
      && cached.timeEnd === timeEnd) {
      return cached.segments;
    }
    const segments = getVisibleGpxSegments(source, pointSegments, databaseTrack, timeRange);
    this.gpxVisibleSegmentsCache.set(track.path, {
      source, pointSegments, databaseTrack, timeStart, timeEnd, segments
    });
    return segments;
  }

  private async prepareGpxViewportChunks(track: GpxTrackFile, segments: [number, number][][]): Promise<void> {
    const cache = await buildGpxViewportChunkCache(segments);
    this.gpxViewportChunkCache.set(track.path, cache);
  }

  private coloredGpxViewportSource(
    path: string,
    segments: Array<{ coordinates: [number, number][]; color: string }>
  ): [number, number][][] {
    const cached = this.gpxColoredViewportSources.get(path);
    if (cached?.input === segments) return cached.source;
    const source = segments.map(item => item.coordinates);
    this.gpxColoredViewportSources.set(path, { input: segments, source });
    return source;
  }

  private viewportGpxSegments(
    track: GpxTrackFile,
    segments: [number, number][][]
  ): { coordinates: [number, number][]; sourceSegmentIndex: number }[] {
    // A track with no drawable line geometry has no viewport chunks to build.
    // In particular, do not schedule an empty-cache completion that calls
    // applyGpxTrack() again: an empty source must not create an async apply loop.
    if (!segments.some(segment => segment.length >= 2)) return [];
    const bounds = this.offlineRenderer?.map.getBounds();
    const cached = this.gpxViewportChunkCache.get(track.path);
    // Never build chunk bounds synchronously during rendering. If preparation is
    // incomplete (or the source changed), prepare it in the background and skip this pass.
    if (!cached || cached.source !== segments) {
      if (this.gpxViewportChunkPreparing.get(track.path) !== segments) {
        this.gpxViewportChunkPreparing.set(track.path, segments);
        void this.prepareGpxViewportChunks(track, segments).then(() => {
          if (this.gpxViewportChunkPreparing.get(track.path) === segments) {
            this.gpxViewportChunkPreparing.delete(track.path);
            this.applyGpxTrack();
          }
        });
      }
      return [];
    }
    const viewportBounds = bounds ? {
      south: bounds.getSouth(), north: bounds.getNorth(),
      west: bounds.getWest(), east: bounds.getEast()
    } : null;
    return selectGpxViewportChunks(cached, viewportBounds);
  }

  protected readonly gpxRenderedPercent = (track: GpxTrackFile): number => {
    this.gpxViewportRevision();
    if (track.active === false || !this.gpxVisible() || !this.gpxViewportRenderingActive()) return 0;
    const cached = this.gpxViewportChunkCache.get(track.path);
    if (!cached || cached.totalLength <= 0) return 0;
    const revision = this.gpxViewportRevision();
    const previous = this.gpxRenderedPercentCache.get(track.path);
    if (previous?.revision === revision && previous.source === cached) return previous.percent;
    const bounds = this.offlineRenderer?.map.getBounds();
    if (!bounds) {
      this.gpxRenderedPercentCache.set(track.path, { revision, source: cached, percent: 0 });
      return 0;
    }
    const percent = calculateGpxRenderedPercent(cached, {
      south: bounds.getSouth(), north: bounds.getNorth(),
      west: bounds.getWest(), east: bounds.getEast()
    });
    this.gpxRenderedPercentCache.set(track.path, { revision, source: cached, percent });
    return percent;
  };

  private readonly suspendGpxViewportRendering = (): void => {
    // Keep the currently rendered viewport geometry attached while the map
    // moves. The map renderer can translate its existing track layers together
    // with the map; replacing/removing them at movestart makes tracks disappear
    // during the gesture. The new viewport subset is applied only at moveend.
    this.gpxViewportRenderingActive.set(false);
    this.gpxViewportRevision.update(value => value + 1);
  };

  private readonly refreshGpxViewport = (): void => {
    this.applyGpxTrack();
    this.gpxViewportRenderingActive.set(true);
    this.gpxViewportRevision.update(value => value + 1);
    this.offlineRenderer?.setTrackRenderingEnabled(true);
  };

  private isTimeSliderTimestampVisible(timestamp: number | null | undefined): boolean {
    if (!this.timeSliderActive() || timestamp == null || !Number.isFinite(timestamp)) return true;
    return timestamp >= this.timeSliderStart() && timestamp <= this.timeSliderEnd();
  }

  protected readonly timeSliderBoundarySource = (timestamp: number): string => {
    // A single available timestamp gets a +1 second slider span; its source is still the original timestamp.
    const sourceTimestamp = timestamp === this.timeSliderMaximum()
      && this.timeSliderMaximum() === this.timeSliderMinimum() + 1
      ? this.timeSliderMinimum() : timestamp;
    const sources: string[] = [];
    const sourceTracks = this.gpxListMode() === 'database' ? this.gpxDatabaseTracks() : this.gpxTracks();
    for (const track of sourceTracks.filter(item => !item.missing && !item.readError)) {
      const points = (this.gpxPointDataByTrack.get(track.path) ?? []).flat();
      if (points.some(point => point.inViewport !== false && point.timestamp && Number.isFinite(Date.parse(point.timestamp))
        && Math.floor(Date.parse(point.timestamp) / 1000) === sourceTimestamp)) {
        sources.push('GPX: ' + track.name);
      }
    }
    if (this.directoryMarkersEnabled()) {
      for (const marker of this.directoryPhotoTimestampMarkers) {
        if (marker.gpsTimestamp != null && Number.isFinite(marker.gpsTimestamp)
          && marker.gpsTimestamp === sourceTimestamp) {
          sources.push('Photo: ' + marker.fileName);
        }
      }
    }
    return sources.length ? [...new Set(sources)].join(' · ') : 'Unknown';
  };

  private updateTimeSliderBounds(): void {
    // Scan timestamps iteratively. Building several flattened/intermediate arrays
    // for a large GPX file creates substantial memory pressure during track restore.
    let minimum = Number.POSITIVE_INFINITY;
    let maximum = Number.NEGATIVE_INFINITY;
    const sourceTracks = this.gpxListMode() === 'database' ? this.gpxDatabaseTracks() : this.gpxTracks();
    for (const track of sourceTracks) {
      if (track.missing || track.readError) continue;
      const segments = this.gpxPointDataByTrack.get(track.path) ?? [];
      for (const segment of segments) {
        for (const point of segment) {
          if (point.inViewport === false || !point.timestamp) continue;
          const timestamp = Date.parse(point.timestamp) / 1000;
          if (!Number.isFinite(timestamp)) continue;
          minimum = Math.min(minimum, timestamp);
          maximum = Math.max(maximum, timestamp);
        }
      }
    }
    if (this.directoryMarkersEnabled()) {
      for (const marker of this.directoryPhotoTimestampMarkers) {
        const timestamp = marker.gpsTimestamp;
        if (timestamp == null || !Number.isFinite(timestamp)) continue;
        minimum = Math.min(minimum, timestamp);
        maximum = Math.max(maximum, timestamp);
      }
    }
    if (!Number.isFinite(minimum) || !Number.isFinite(maximum)) {
      this.timeSliderMinimum.set(0);
      this.timeSliderMaximum.set(0);
      this.timeSliderStart.set(0);
      this.timeSliderEnd.set(0);
      this.timeSliderRangeInitialized = false;
      return;
    }
    const effectiveMaximum = maximum > minimum ? maximum : minimum + 1;
    const previousMinimum = this.timeSliderMinimum();
    const previousMaximum = this.timeSliderMaximum();
    const firstInitialization = !this.timeSliderRangeInitialized;
    const previouslyFullRange = firstInitialization
      || (this.timeSliderStart() <= previousMinimum && this.timeSliderEnd() >= previousMaximum);
    this.timeSliderMinimum.set(minimum);
    this.timeSliderMaximum.set(effectiveMaximum);
    if (firstInitialization) {
      const storedStart = Number(this.readSetting('timeSliderStart', 'NaN'));
      const storedEnd = Number(this.readSetting('timeSliderEnd', 'NaN'));
      const hasStoredRange = Number.isFinite(storedStart) && Number.isFinite(storedEnd) && storedStart <= storedEnd;
      this.timeSliderStart.set(hasStoredRange ? Math.max(minimum, Math.min(storedStart, effectiveMaximum)) : minimum);
      this.timeSliderEnd.set(hasStoredRange ? Math.max(this.timeSliderStart(), Math.min(storedEnd, effectiveMaximum)) : effectiveMaximum);
      this.timeSliderRangeInitialized = true;
    } else if (previouslyFullRange) {
      this.timeSliderStart.set(minimum);
      this.timeSliderEnd.set(effectiveMaximum);
    } else {
      this.timeSliderStart.set(Math.max(minimum, Math.min(this.timeSliderStart(), effectiveMaximum)));
      this.timeSliderEnd.set(Math.max(this.timeSliderStart(), Math.min(this.timeSliderEnd(), effectiveMaximum)));
    }
  }

  protected readonly timeSliderStartPercent = (): number => {
    const span = this.timeSliderMaximum() - this.timeSliderMinimum();
    return span > 0 ? Math.max(0, Math.min(100, (this.timeSliderStart() - this.timeSliderMinimum()) / span * 100)) : 0;
  };

  protected readonly timeSliderEndPercent = (): number => {
    const span = this.timeSliderMaximum() - this.timeSliderMinimum();
    return span > 0 ? Math.max(0, Math.min(100, (this.timeSliderEnd() - this.timeSliderMinimum()) / span * 100)) : 100;
  };

  protected readonly timeSliderWidthPercent = (): number => {
    const span = this.timeSliderMaximum() - this.timeSliderMinimum();
    return span > 0 ? Math.max(0, Math.min(100, (this.timeSliderEnd() - this.timeSliderStart()) / span * 100)) : 100;
  };

  protected readonly timeSliderNoDataHelpText = (): string =>
    (this.gpxListMode() === 'database' ? this.gpxDatabaseTracks() : this.gpxTracks()).some(track => !track.missing && !track.readError)
      ? 'The available GPX files contain no usable point timestamps. Track points need time values to define the time range.'
      : 'Load GPX files with timestamped track points or enable photo markers with timestamps to define the time range.';

  protected readonly timeSliderHelpText = (): string => {
    const hasTracks = (this.gpxListMode() === 'database' ? this.gpxDatabaseTracks() : this.gpxTracks()).some(track => !track.missing && !track.readError
      && (this.gpxPointDataByTrack.get(track.path) ?? []).flat()
        .some(point => point.inViewport !== false && point.timestamp && Number.isFinite(Date.parse(point.timestamp))));
    const hasTimedPhotoMarkers = this.directoryMarkersEnabled()
      && this.directoryPhotoTimestampMarkers.some(marker => marker.gpsTimestamp != null && Number.isFinite(marker.gpsTimestamp));
    if (hasTracks && hasTimedPhotoMarkers) return 'Only timestamped GPX track points and photos within this time range are filtered. Items without timestamps remain visible.';
    if (hasTracks) return 'Timestamped GPX track points are filtered by this time range. Items without timestamps remain visible.';
    if (hasTimedPhotoMarkers) return 'Timestamped photos are filtered by this time range. Photos without timestamps remain visible.';
    return 'No timestamped GPX track points or photo markers are available.';
  };

  protected readonly formatTimeSliderDate = (timestamp: number): string =>
    Number.isFinite(timestamp) && timestamp > 0 ? formatOsDateTime(timestamp * 1000) : '–';

  protected readonly formatTimeSliderDuration = (start: number, end: number): string => {
    const totalMinutes = Math.max(0, Math.floor((end - start) / 60));
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;
    const parts: string[] = [];
    if (days > 0) parts.push(days + (days === 1 ? ' day' : ' days'));
    if (hours > 0) parts.push(hours + (hours === 1 ? ' hour' : ' hours'));
    if (minutes > 0 || parts.length === 0) parts.push(minutes + (minutes === 1 ? ' minute' : ' minutes'));
    return parts.join(', ');
  };

  protected readonly clearTimeSliderTextSelection = (): void => {
    window.getSelection()?.removeAllRanges();
  };

  protected readonly changeTimeSliderAnimationSectionOpen = (open: boolean): void => {
    if (this.timeSliderAnimationSectionOpen() === open) return;
    this.timeSliderAnimationSectionOpen.set(open);
    this.saveSetting('timeSliderAnimationSectionOpen', open);
    this.persistLocationUiState({ timeSliderAnimationSectionOpen: open });
  };

  protected readonly snapWalkingFigureRotation = (): void => {
    const current = this.selectedWalkingFigureSymbolSettings().rotation;
    const snapped = (Math.round(current / 90) * 90) % 360;
    this.updateSelectedWalkingFigureSettings({ rotation: snapped });
  };

  protected readonly changeTimeSliderStart = (input: HTMLInputElement): void => {
    const value = Number(input.value);
    if (!Number.isFinite(value)) return;
    const next = Math.max(this.timeSliderMinimum(), Math.min(value, this.timeSliderEnd()));
    this.timeSliderStart.set(next);
    this.saveSetting('timeSliderStart', next);
    this.rebuildGpxSegments();
    this.applyGpxTrack();
    this.applyDirectoryPhotoMarkers();
    this.applyCurrentPhotoVisibility();
  };

  protected readonly changeTimeSliderEnd = (input: HTMLInputElement): void => {
    const value = Number(input.value);
    if (!Number.isFinite(value)) return;
    this.setTimeSliderEnd(value);
  };

  private setTimeSliderEnd(value: number): void {
    const next = Math.max(this.timeSliderStart(), Math.min(value, this.timeSliderMaximum()));
    this.timeSliderEnd.set(next);
    this.saveSetting('timeSliderEnd', next);
    this.rebuildGpxSegments();
    this.applyGpxTrack();
    this.applyDirectoryPhotoMarkers();
    this.applyCurrentPhotoVisibility();
    this.updateWalkingMarker();
  }

  protected readonly changeTimeSliderActive = (active: boolean): void => {
    this.timeSliderActive.set(active);
    this.saveSetting('timeSliderActive', active);
    this.rebuildGpxSegments();
    this.applyGpxTrack();
    this.applyDirectoryPhotoMarkers();
    this.applyCurrentPhotoVisibility();
  };

  private updateCurrentMapLocation(latitude: number, longitude: number): void {
    this.offlineRenderer?.setCurrentLocation(
      latitude, longitude, this.currentMarkerColor(),
      this.locationVisible() ? this.locationOpacity() / 100 : 0,
      this.currentMarkerShape()
    );
  }

  private applyCurrentPhotoVisibility(): void {
    const opacity = this.currentImageHasGps() && this.locationVisible()
      ? this.locationOpacity() / 100
      : 0;
    this.offlineRenderer?.setCurrentOpacity(opacity);
  }

  private timeSliderHandleGap(_trackWidth: number): number {
    // The handles are visually offset by half their width in CSS, so equal timestamps
    // still render edge-to-edge without introducing an artificial time gap.
    return 0;
  }

  protected readonly toggleTimeSliderAnimation = (): void => {
    if (this.timeSliderAnimating()) {
      this.stopTimeSliderAnimation();
      return;
    }
    if (!this.timeSliderActive() || !this.timeSliderHasData() || this.timeSliderEnd() >= this.timeSliderMaximum()) return;
    const track = this.firstActiveGpxTrack();
    const firstTimestamp = track ? (this.gpxPointDataByTrack.get(track.path) ?? []).flat().map(point => point.timestamp ? Date.parse(point.timestamp) / 1000 : Number.NaN).find(value => Number.isFinite(value)) : undefined;
    if (firstTimestamp !== undefined) this.setTimeSliderEnd(Math.max(this.timeSliderMinimum(), Math.min(this.timeSliderMaximum(), firstTimestamp)));
    this.timeSliderAnimating.set(true);
    const span = this.timeSliderMaximum() - this.timeSliderMinimum();
    // At 1×, traverse the full time range in about 60 seconds.
    const increment = span / 1200;
    this.timeSliderAnimationTimer = setInterval(() => {
      const next = Math.min(this.timeSliderMaximum(), this.timeSliderEnd() + increment * this.timeSliderAnimationSpeed());
      this.setTimeSliderEnd(next);
      if (next >= this.timeSliderMaximum()) this.stopTimeSliderAnimation();
    }, 50);
  };

  private stopTimeSliderAnimation(): void {
    if (this.timeSliderAnimationTimer !== null) clearInterval(this.timeSliderAnimationTimer);
    this.timeSliderAnimationTimer = null;
    this.timeSliderAnimating.set(false);
    // Immediately remove the walking gait when playback is stopped; otherwise
    // the last timer tick can leave the CSS animation class active on the marker.
    this.updateWalkingMarker();
  }

  protected readonly changeTimeSliderAnimationSpeed = (value: string | number): void => {
    const speed = Math.max(0.1, Math.min(10, Math.round(Number(value) * 10) / 10));
    if (!Number.isFinite(speed)) return;
    this.timeSliderAnimationSpeed.set(speed);
    this.saveSetting('timeSliderAnimationSpeed', speed);
    if (this.timeSliderAnimating()) {
      this.stopTimeSliderAnimation();
      this.toggleTimeSliderAnimation();
    }
  };

  private firstActiveGpxTrack(): GpxTrackFile | undefined {
    const sourceTracks = this.gpxListMode() === 'database' ? this.gpxDatabaseTracks() : this.gpxTracks();
    return sourceTracks.find(track => track.active !== false && !track.missing && (this.gpxPointDataByTrack.get(track.path)?.some(segment => segment.length > 0) ?? false));
  }

  protected readonly changeTimeSliderWalkerVisibility = (visible: boolean): void => {
    this.timeSliderWalkerVisible.set(visible);
    this.saveSetting('timeSliderWalkerVisible', visible);
    this.updateWalkingMarker();
  };

  protected readonly changeWalkingFigureSize = (value: string | number): void => {
    const size = Math.max(0.5, Math.min(3, Math.round(Number(value) * 10) / 10));
    if (!Number.isFinite(size)) return;
    this.walkingFigureSize.set(size);
    this.saveSetting('walkingFigureSize', size);
    this.updateWalkingMarker();
  };

  protected readonly changeWalkingFigureAnimationSpeed = (value: string | number): void => {
    const speed = Math.max(0.2, Math.min(3, Math.round(Number(value) * 10) / 10));
    if (!Number.isFinite(speed)) return;
    this.walkingFigureAnimationSpeed.set(speed);
    this.saveSetting('walkingFigureAnimationSpeed', speed);
    this.updateWalkingMarker();
  };

  protected readonly changeWalkingFigureType = (value: string): void => {
    if (!Object.hasOwn(GPX_SYMBOLS, value)) return;
    this.walkingFigureType.set(value);
    this.saveSetting('walkingFigureType', value);
    this.updateWalkingMarker();
  };

  private normalizeWalkingFigureSymbolSettings(value: Record<string, Partial<TimeSliderSymbolSettings>>): Record<string, TimeSliderSymbolSettings> {
    return normalizeGpxSymbolSettings(value);
  }

  protected readonly selectedWalkingFigureSymbolSettings = (): TimeSliderSymbolSettings =>
    this.walkingFigureSymbolSettings()[this.walkingFigureType()] ?? { rotation: 0, flipHorizontal: false };

  protected readonly walkingFigurePreviewHtml = (): string => {
    if (this.walkingFigureType() === 'walker') {
      return '<svg xmlns="http://www.w3.org/2000/svg" width="30" height="38" viewBox="0 0 30 38" aria-hidden="true"><circle cx="15" cy="6" r="4.2" fill="#ffd166" stroke="#202020" stroke-width="1.2"/><path d="M15 11 L15 23" stroke="#1769aa" stroke-width="5" stroke-linecap="round"/><path d="M14 14 L8 21" stroke="#ffd166" stroke-width="3.2" stroke-linecap="round"/><path d="M16 14 L22 21" stroke="#ffd166" stroke-width="3.2" stroke-linecap="round"/><path d="M14 23 L9 34" stroke="#263238" stroke-width="4" stroke-linecap="round"/><path d="M16 23 L21 34" stroke="#263238" stroke-width="4" stroke-linecap="round"/></svg>';
    }
    return this.walkingFigurePreviewSymbol();
  };

  protected readonly walkingFigurePreviewSymbol = (): string =>
    GPX_SYMBOLS[this.walkingFigureType()] ?? GPX_SYMBOLS['walker'];

  protected readonly walkingFigurePreviewTransform = (): string => {
    return buildGpxSymbolTransform({
      figureType: this.walkingFigureType(),
      bearing: 90,
      settings: this.selectedWalkingFigureSymbolSettings()
    });
  };

  private updateSelectedWalkingFigureSettings(patch: Partial<TimeSliderSymbolSettings>, persistConfig = true): void {
    const symbol = this.walkingFigureType();
    const current = this.selectedWalkingFigureSymbolSettings();
    const next = { ...this.walkingFigureSymbolSettings(), [symbol]: { ...current, ...patch } };
    this.walkingFigureSymbolSettings.set(next);
    this.saveSetting('timeSliderSymbolSettings', JSON.stringify(next));
    if (persistConfig) this.persistLocationUiState({ timeSliderSymbolSettings: next });
    this.updateWalkingMarker();
  }

  protected readonly persistWalkingFigureRotation = (): void => {
    this.persistLocationUiState({ timeSliderSymbolSettings: this.walkingFigureSymbolSettings() });
  };

  protected readonly changeWalkingFigureRotation = (value: string | number): void => {
    const rotation = Number(value);
    if (!Number.isFinite(rotation)) return;
    this.updateSelectedWalkingFigureSettings({ rotation: ((Math.round(rotation) % 360) + 360) % 360 }, false);
  };

  protected readonly changeWalkingFigureFlipHorizontal = (enabled: boolean): void => {
    this.updateSelectedWalkingFigureSettings({ flipHorizontal: enabled });
  };

  private ensureWalkingFigureAnimationStyles(): void {
    // The walker SVG is inserted with innerHTML by MapLibre. Angular's
    // emulated component styles add _ngcontent attributes, so scoped CSS cannot
    // reach these dynamically-created SVG paths. Install the animation rules
    // globally once so the limbs animate in both online and offline renderers.
    if (document.getElementById('lumascope-walker-animation-styles')) return;
    const style = document.createElement('style');
    style.id = 'lumascope-walker-animation-styles';
    style.textContent = `
      .lumascope-walker .walker-limb {
        transform-box: fill-box;
        transform-origin: top center;
        animation: none;
      }
      .lumascope-walker.is-moving .walker-limb {
        animation: lumascope-walker-step var(--walker-animation-duration, .72s) ease-in-out infinite alternate;
      }
      .lumascope-walker .walker-arm,
      .lumascope-walker .walker-leg {
        animation-duration: var(--walker-animation-duration, .72s);
      }
      .lumascope-walker .walker-leg.back,
      .lumascope-walker .walker-arm.back {
        animation-direction: alternate-reverse;
      }
      @keyframes lumascope-walker-step {
        from { transform: rotate(-16deg); }
        to { transform: rotate(16deg); }
      }`;
    document.head.appendChild(style);
  }

  private updateWalkingMarker(): void {
    if (!this.timeSliderWalkerVisible() || !this.offlineRenderer || !this.timeSliderActive()) {
      this.offlineRenderer?.clearWalkingFigure();
      return;
    }

    this.ensureWalkingFigureAnimationStyles();

    // Keep each GPX segment separate: joining separate segments or tracks can
    // put the animated symbol on a straight line that is not part of the GPX.
    const activeTracks = this.gpxTracks().filter(track => track.active !== false && !track.missing);
    const timedSegments = activeTracks.flatMap(track =>
      (this.gpxPointDataByTrack.get(track.path) ?? []).flatMap(segment => {
        // Most imported tracks have no timestamps. Avoid allocating and sorting
        // a temporary object for every coordinate when the segment cannot
        // contribute to the time-slider walking marker.
        if (!segment.some(point => !!point.timestamp)) return [];
        const timedSegment = segment
          .map(point => ({ point, time: point.timestamp ? Date.parse(point.timestamp) / 1000 : Number.NaN }))
          .filter(item => Number.isFinite(item.time))
          .sort((a, b) => a.time - b.time);
        return timedSegment.length ? [timedSegment] : [];
      })
    );
    const currentTime = this.timeSliderEnd();
    let latitude: number, longitude: number, bearing = this.lastWalkingBearing;
    let trackSpeedMetersPerSecond = 0;
    const selectedSegment = timedSegments.find(segment =>
      currentTime >= segment[0].time && currentTime <= segment[segment.length - 1].time
    );

    if (selectedSegment) {
      const coordinateAt = (time: number): [number, number] => {
        const nextIndex = selectedSegment.findIndex(item => item.time >= time);
        if (nextIndex <= 0) return [selectedSegment[0].point.latitude, selectedSegment[0].point.longitude];
        if (nextIndex < 0) {
          const last = selectedSegment[selectedSegment.length - 1].point;
          return [last.latitude, last.longitude];
        }
        const a = selectedSegment[nextIndex - 1], b = selectedSegment[nextIndex];
        const fraction = Math.max(0, Math.min(1, (time - a.time) / Math.max(0.001, b.time - a.time)));
        return [
          a.point.latitude + (b.point.latitude - a.point.latitude) * fraction,
          a.point.longitude + (b.point.longitude - a.point.longitude) * fraction
        ];
      };
      [latitude, longitude] = coordinateAt(currentTime);

      // Use the same local GPX interval for heading and speed, avoiding GPS jitter.
      const headingWindowSeconds = 4;
      const beforeTime = Math.max(selectedSegment[0].time, currentTime - headingWindowSeconds / 2);
      const afterTime = Math.min(selectedSegment[selectedSegment.length - 1].time, currentTime + headingWindowSeconds / 2);
      const before = coordinateAt(beforeTime);
      const after = coordinateAt(afterTime);
      const meanLatitude = (before[0] + after[0]) * Math.PI / 360;
      const north = (after[0] - before[0]) * Math.PI / 180;
      const east = (after[1] - before[1]) * Math.PI / 180 * Math.cos(meanLatitude);
      const distance = Math.hypot(north, east) * 6371000;
      const elapsed = Math.max(0, afterTime - beforeTime);
      if (distance >= 1.5) bearing = (Math.atan2(east, north) * 180 / Math.PI + 360) % 360;
      if (elapsed > 0) trackSpeedMetersPerSecond = distance / elapsed;
      this.lastWalkingBearing = bearing;
    } else if (timedSegments.length) {
      // Outside a recorded segment, stay on the nearest actual GPX point.
      const nearest = timedSegments.flat().reduce((best, item) =>
        Math.abs(item.time - currentTime) < Math.abs(best.time - currentTime) ? item : best
      );
      latitude = nearest.point.latitude;
      longitude = nearest.point.longitude;
    } else {
      const track = activeTracks.find(item => (this.gpxPointDataByTrack.get(item.path)?.some(segment => segment.length > 0) ?? false));
      const points = track ? (this.gpxPointDataByTrack.get(track.path) ?? []).flat() : [];
      if (!points.length) {
        return;
      }
      const fraction = Math.max(0, Math.min(1, (currentTime - this.timeSliderMinimum()) / Math.max(1, this.timeSliderMaximum() - this.timeSliderMinimum())));
      const index = Math.min(points.length - 1, Math.floor(fraction * (points.length - 1)));
      latitude = points[index].latitude;
      longitude = points[index].longitude;
      const next = points[Math.min(points.length - 1, index + 1)];
      const north = (next.latitude - latitude) * Math.PI / 180;
      const east = (next.longitude - longitude) * Math.PI / 180 * Math.cos(latitude * Math.PI / 180);
      if (Math.hypot(north, east) * 6371000 >= 1.5) bearing = (Math.atan2(east, north) * 180 / Math.PI + 360) % 360;
      this.lastWalkingBearing = bearing;
    }

    // Manual slider seeking must use the exact GPX heading immediately.
    // Time-based smoothing is only useful during continuous playback. Otherwise
    // rapid seek operations accumulate a turn-rate-limited lag and the marker
    // appears to rotate gradually even though the selected GPX position changed.
    if (!this.timeSliderAnimating()) {
      this.smoothedWalkingBearing = bearing;
      this.lastWalkingBearingUpdate = Date.now();
    } else {
      const bearingNow = Date.now();
      if (this.smoothedWalkingBearing === null) {
        this.smoothedWalkingBearing = bearing;
      } else {
        const elapsedSeconds = Math.max(0.016, Math.min(0.5, (bearingNow - this.lastWalkingBearingUpdate) / 1000));
        const delta = ((bearing - this.smoothedWalkingBearing + 540) % 360) - 180;
        const filteredDelta = delta * (1 - Math.exp(-elapsedSeconds / 0.9));
        const maxTurn = 75 * elapsedSeconds;
        this.smoothedWalkingBearing = (this.smoothedWalkingBearing + Math.max(-maxTurn, Math.min(maxTurn, filteredDelta)) + 360) % 360;
      }
      this.lastWalkingBearingUpdate = bearingNow;
    }
    bearing = this.smoothedWalkingBearing ?? bearing;
    this.lastWalkingBearing = bearing;

    // The timeline traverses its complete range in about 60 seconds at 1×.
    // Convert recorded GPX speed into the symbol's actual on-screen travel speed.
    const timelineFactor = this.timeSliderAnimating()
      ? (this.timeSliderMaximum() - this.timeSliderMinimum()) / 60 * this.timeSliderAnimationSpeed()
      : 0;
    const displayedSpeed = trackSpeedMetersPerSecond * timelineFactor;
    const isWalking = this.walkingFigureType() === 'walker';
    const isMoving = isWalking && this.timeSliderAnimating() && displayedSpeed >= 0.15;
    const gaitSpeed = Math.max(0.2, Math.min(3,
      displayedSpeed / 1.4 * this.walkingFigureAnimationSpeed()));
    const figureType = this.walkingFigureType();

    const symbolSettings = this.walkingFigureSymbolSettings()[figureType] ?? { rotation: 0, flipHorizontal: false };
    // The shared transform owns compass-to-artwork orientation, automatic direction
    // mirroring, manual correction, vertical correction and scaling.
    const symbolTransform = buildGpxSymbolTransform({
      figureType, bearing, settings: symbolSettings, size: this.walkingFigureSize()
    });
    const animationDuration = gpxAnimationDuration(gaitSpeed);
    const html = isWalking
      ? `<div class="lumascope-walker" data-figure-type="walker" style="display:block;width:24px;height:30px;position:relative;filter:drop-shadow(0 1px 1px #000b);transform-origin:50% 50%"><svg width="24" height="30" viewBox="0 0 30 38" style="display:block;width:24px;height:30px;overflow:visible" aria-hidden="true"><circle cx="15" cy="6" r="4.2" fill="#ffd166" stroke="#202020" stroke-width="1.2"/><path d="M15 11 L15 23" stroke="#1769aa" stroke-width="5" stroke-linecap="round"/><path class="walker-limb walker-arm back" d="M14 14 L8 21" stroke="#ffd166" stroke-width="3.2" stroke-linecap="round"/><path class="walker-limb walker-arm" d="M16 14 L22 21" stroke="#ffd166" stroke-width="3.2" stroke-linecap="round"/><path class="walker-limb walker-leg back" d="M14 23 L9 34" stroke="#263238" stroke-width="4" stroke-linecap="round"/><path class="walker-limb walker-leg" d="M16 23 L21 34" stroke="#263238" stroke-width="4" stroke-linecap="round"/></svg></div>`
      : `<div class="lumascope-walker lumascope-vehicle" data-figure-type="${figureType}" style="display:flex;align-items:center;justify-content:center;width:32px;height:32px;font-family:'Segoe UI Emoji',sans-serif;font-size:27px;line-height:1;filter:drop-shadow(0 1px 2px #000b);transform-origin:50% 50%">${GPX_VEHICLE_SYMBOLS[figureType]}</div>`;
    this.offlineRenderer.setWalkingFigure(latitude, longitude, html, symbolTransform, animationDuration, figureType, isMoving);
  }

  private applyDirectoryPhotoMarkers(): void {
    const renderer = this.offlineRenderer;
    if (!renderer) { this.markerCount.set(0); return; }
    const bounds = renderer.map.getBounds();
    const timeVisibleMarkers = this.directoryPhotoMarkers.filter(marker => this.isTimeSliderTimestampVisible(marker.gpsTimestamp));
    const viewportMarkers = timeVisibleMarkers.filter(marker =>
      marker.latitude >= bounds.getSouth() && marker.latitude <= bounds.getNorth()
      && marker.longitude >= bounds.getWest() && marker.longitude <= bounds.getEast()
    );
    this.markerCount.set(viewportMarkers.length);
    renderer.setPhotoMarkers(timeVisibleMarkers, path => { void this.desktop?.MapWindow.selectImage(path); },
      this.markersVisible() ? this.markerOpacity() / 100 : 0);
  }

  private parseMarkerFileNameTimestamp(fileName: string): number | null {
    const separated = fileName.match(/(?:^|[^0-9])(\d{4})[_-](\d{2})[_-](\d{2})[ T_-](\d{2})[_:-](\d{2})[_:-](\d{2})(?:[^0-9]|$)/);
    const compact = separated ? null : fileName.match(/(?:^|[^0-9])(\d{4})(\d{2})(\d{2})[_ T-](\d{2})(\d{2})(\d{2})(?:[^0-9]|$)/);
    const match = separated ?? compact;
    if (!match) return null;
    const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
    const year = Number(yearText), month = Number(monthText), day = Number(dayText);
    const hour = Number(hourText), minute = Number(minuteText), second = Number(secondText);
    const date = new Date(year, month - 1, day, hour, minute, second);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day
      || date.getHours() !== hour || date.getMinutes() !== minute || date.getSeconds() !== second) return null;
    return Math.floor(date.getTime() / 1000);
  }

  private interpolateMarkerTimestamps<T extends { latitude: number; longitude: number; fileName: string; gpsTimestamp?: number | null }>(markers: T[]): Array<T & { timestamp: number | null }> {
    const result = markers.map(marker => ({
      ...marker,
      timestamp: marker.gpsTimestamp != null && Number.isFinite(marker.gpsTimestamp) && marker.gpsTimestamp > 0
        ? marker.gpsTimestamp
        : this.parseMarkerFileNameTimestamp(marker.fileName)
    }));
    const distance = (a: T, b: T): number => {
      const radians = Math.PI / 180;
      const meanLatitude = (a.latitude + b.latitude) * 0.5 * radians;
      return 6371000 * Math.hypot((b.latitude - a.latitude) * radians, (b.longitude - a.longitude) * radians * Math.cos(meanLatitude));
    };
    const known = result.map((marker, index) => marker.timestamp !== null ? index : -1).filter(index => index >= 0);
    for (let pair = 1; pair < known.length; pair++) {
      const start = known[pair - 1], end = known[pair];
      if (end - start < 2) continue;
      let totalDistance = 0;
      const distances = [0];
      for (let i = start + 1; i <= end; i++) {
        totalDistance += distance(result[i - 1], result[i]);
        distances.push(totalDistance);
      }
      const startTime = result[start].timestamp!, endTime = result[end].timestamp!;
      for (let i = start + 1; i < end; i++) {
        const fraction = totalDistance > 0 ? distances[i - start] / totalDistance : (i - start) / (end - start);
        result[i].timestamp = Math.round(startTime + (endTime - startTime) * fraction);
      }
    }
    return result;
  }

  protected readonly changeRouteApiKey = (value: string): void => {
    this.routeApiKey.set(value);
    this.persistLocationUiState({ openRouteServiceApiKey: value || undefined });
  };

  protected readonly routeProviderSelection = (): string =>
    this.routeProvider() === 'openrouteservice'
      ? 'openrouteservice'
      : 'offline-valhalla|' + this.routeValhallaConfigPath();

  protected readonly changeRouteProfile = (value: string): void => {
    if (value !== 'driving-car' && value !== 'cycling-regular' && value !== 'foot-walking') return;
    this.routeProfile.set(value);
    this.saveSetting('routeProfile', value);
  };

  protected readonly changeRouteProviderSelection = (value: string): void => {
    if (value === 'openrouteservice') {
      this.routeProvider.set('openrouteservice');
      this.saveSetting('routeProvider', 'openrouteservice');
      return;
    }
    this.routeProvider.set('offline-valhalla');
    this.saveSetting('routeProvider', 'offline-valhalla');
    const path = value.startsWith('offline-valhalla|') ? value.slice('offline-valhalla|'.length) : '';
    if (path) {
      this.routeValhallaConfigPath.set(path);
      void this.applyValhallaConfigPath();
    }
  };

  protected readonly addValhallaConfig = async (): Promise<void> => {
    if (!this.desktop) return;
    this.routeConfigBusy.set(true);
    try {
      const status = await this.desktop.Valhalla.addConfig();
      this.valhallaConfigurations.set(status.configurations ?? []);
      if (!this.routeValhallaConfigPath() && status.configPath) this.routeValhallaConfigPath.set(status.configPath);
      this.routeStatus.set('Valhalla configuration list updated.');
    } catch (error) {
      this.routeStatus.set(error instanceof Error ? error.message : String(error));
    } finally { this.routeConfigBusy.set(false); }
  };

  protected readonly removeImportablePoiData = async (): Promise<void> => {
    const desktop = this.desktop;
    if (!desktop?.OfflineMap || this.resourcePackageScanBusy()) return;
    const confirmed = window.confirm(
      'Remove all importable POIs from the local database?\n\n' +
      'GeoNames and Pocketnavigation POIs will be removed and imported again the next time you open the resource package.\n' +
      'Manually created Custom POIs will be kept. Source files on disk will not be deleted.'
    );
    if (!confirmed) return;
    this.resourcePackageScanBusy.set(true);
    this.resourcePackageScanError.set('');
    this.resourcePackageScanStatus.set('Removing importable POIs…');
    try {
      await desktop.OfflineMap.removeImportablePoiData();
      const sources = await desktop.OfflineMap.getGeoNamesPoiSources();
      this.resourcePackageEntries.update(entries => [
        ...entries.filter(entry => entry.type !== 'poi-source'),
        ...sources
      ]);
      const renderer = this.offlineRenderer;
      if (renderer) this.applyGeoNamesPoiSettings(renderer);
      await this.refreshPocketNavigationPoiIconCatalog();
      this.resourcePackageScanStatus.set('Importable POIs removed. Open the resource package to import them again. Custom POIs were kept.');
    } catch (error) {
      this.resourcePackageScanError.set(error instanceof Error ? error.message : String(error));
      this.resourcePackageScanStatus.set('Could not remove importable POIs.');
    } finally {
      this.resourcePackageScanBusy.set(false);
    }
  };
  protected readonly setPoiSourceEnabled = async (sourceId: string, enabled: boolean): Promise<void> => {
    if (!sourceId) return;
    const desktop = this.desktop;
    if (!desktop?.OfflineMap) {
      this.resourcePackageScanError.set('POI source activation is unavailable in this window.');
      return;
    }
    try {
      await desktop.OfflineMap.setGeoNamesPoiSourceEnabled(sourceId, enabled);
      this.resourcePackageEntries.update(entries => entries.map(entry =>
        entry.type === 'poi-source' && entry.sourceId === sourceId ? { ...entry, enabled } : entry
      ));
      const renderer = this.offlineRenderer;
      if (renderer) void this.applyGeoNamesPoiSettings(renderer);
    } catch (error) {
      this.resourcePackageScanError.set(error instanceof Error ? error.message : String(error));
    }
  };

  protected readonly setActiveValhallaConfig = async (path: string): Promise<void> => {
    this.routeValhallaConfigPath.set(path);
    this.routeProvider.set('offline-valhalla');
    this.saveSetting('routeProvider', 'offline-valhalla');
    await this.applyValhallaConfigPath();
  };

  protected readonly removeValhallaConfig = async (path: string): Promise<void> => {
    if (!this.desktop) return;
    this.routeConfigBusy.set(true);
    try {
      const status = await this.desktop.Valhalla.removeConfig(path);
      this.valhallaConfigurations.set(status.configurations ?? []);
      this.routeValhallaConfigPath.set(status.configPath || '');
      this.routeStatus.set('Valhalla configuration removed from the list. The JSON file was not deleted.');
    } catch (error) {
      this.routeStatus.set(error instanceof Error ? error.message : String(error));
    } finally { this.routeConfigBusy.set(false); }
  };

  protected readonly applyValhallaConfigPath = async (): Promise<void> => {
    const path = this.routeValhallaConfigPath().trim();
    if (!path) { this.routeStatus.set('Enter the path to valhalla.json.'); return; }
    const desktop = this.desktop;
    if (!desktop) { this.routeStatus.set('The desktop Valhalla service is unavailable.'); return; }
    this.routeConfigBusy.set(true);
    try {
      const status = await desktop.Valhalla.setConfigPath(path);
      this.saveSetting('valhallaConfigPath', status.configPath);
      this.routeStatus.set(status.configAvailable ? 'Valhalla configuration saved.' : 'Valhalla configuration is not available.');
    } catch (error) {
      this.routeStatus.set(error instanceof Error ? error.message : String(error));
    } finally {
      this.routeConfigBusy.set(false);
    }
  };

  private handleMapContextMenu(event: import('maplibre-gl').MapMouseEvent): void {
    if (!this.settingsOpen()) return;
    if (this.activeSettingsTab() === 'routing') {
      event.originalEvent.preventDefault();
      this.addRouteWaypoint(event.lngLat.lat, event.lngLat.lng);
    } else if (this.activeSettingsTab() === 'poi') {
      event.originalEvent.preventDefault();
      this.openCustomPoiDialog(event.lngLat.lat, event.lngLat.lng);
    }
  }

  protected readonly addRouteWaypoint = (latitude: number, longitude: number): void => {
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
      || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return;
    const waypoint: RouteWaypoint = { latitude, longitude, active: true };
    this.routeWaypoints.update(points => [...points, waypoint]);
    this.persistRouteWaypoints();
    this.updateRouteWaypointMarkers();
    void this.resolveRouteWaypointName(waypoint);
  };

  protected readonly changeRouteWaypointActive = (index: number, active: boolean): void => {
    this.routeWaypoints.update(points => points.map((point, i) => i === index ? { ...point, active } : point));
    this.persistRouteWaypoints();
  };

  protected readonly activeRouteWaypointCount = (): number =>
    this.routeWaypoints().filter(point => point.active !== false).length;

  protected readonly moveRouteWaypoint = (index: number, direction: -1 | 1): void => {
    const points = [...this.routeWaypoints()];
    const target = index + direction;
    if (index < 0 || target < 0 || index >= points.length || target >= points.length) return;
    [points[index], points[target]] = [points[target], points[index]];
    const selected = this.selectedRoutePointIndex();
    if (selected === index) this.selectedRoutePointIndex.set(target);
    else if (selected === target) this.selectedRoutePointIndex.set(index);
    this.routeWaypoints.set(points);
    this.persistRouteWaypoints();
    this.updateRouteWaypointMarkers();
  };

  protected readonly removeRouteWaypoint = (index: number): void => {
    const selected = this.selectedRoutePointIndex();
    this.routeWaypoints.update(points => points.filter((_, i) => i !== index));
    if (selected === index) this.selectedRoutePointIndex.set(null);
    else if (selected !== null && selected > index) this.selectedRoutePointIndex.set(selected - 1);
    this.persistRouteWaypoints();
    this.updateRouteWaypointMarkers();
  };

  protected readonly clearRouteWaypoints = (): void => {
    this.routeWaypoints.set([]);
    this.selectedRoutePointIndex.set(null);
    this.persistRouteWaypoints();
    this.updateRouteWaypointMarkers();
    this.routeStatus.set('');
  };

  private persistRouteWaypoints(): void {
    this.persistLocationUiState({ routeWaypoints: this.routeWaypoints().map(point => ({
      latitude: point.latitude, longitude: point.longitude, active: point.active !== false,
      ...(point.name ? { name: point.name } : {})
    })) });
  }

  private async resolveRouteWaypointName(waypoint: RouteWaypoint): Promise<void> {
    try {
      const result = await this.reverseGeocodingManager.lookupBothReverseGeocoders(
        waypoint.latitude, waypoint.longitude, false, navigator.language || 'en'
      );
      const name = this.reverseGeocodeSourceText(result.text, 'Offline');
      if (!name || name === 'No result' || name === 'No address details available') return;
      this.routeWaypoints.update(points => points.map(point =>
        point.latitude === waypoint.latitude && point.longitude === waypoint.longitude
          ? { ...point, name }
          : point
      ));
      this.persistRouteWaypoints();
    } catch (error) {
      console.warn('[Routing] Could not resolve route point location offline:', error);
    }
  }

  protected readonly gpxWaypointCount = (path: string): number =>
    (this.gpxSegmentsByTrack.get(path) ?? []).reduce((count, segment) => count + segment.length, 0);

  protected readonly gpxVisibleWaypointCount = (track: GpxTrackFile): number => {
    const points = (this.gpxPointDataByTrack.get(track.path) ?? []).flat();
    return points.filter(point => {
      if (point.inViewport === false) return false;
      const timestamp = point.timestamp ? Date.parse(point.timestamp) / 1000 : Number.NaN;
      return !this.timeSliderActive() || !Number.isFinite(timestamp)
        || (timestamp >= this.timeSliderStart() && timestamp <= this.timeSliderEnd());
    }).length;
  };

  protected readonly gpxTrackDirectoryPath = (track: GpxTrackFile): string => {
    const filePath = track.databasePath || track.path;
    const separatorIndex = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
    return separatorIndex >= 0 ? filePath.slice(0, separatorIndex + 1) : '';
  };

  protected readonly gpxDatabaseVisibleTracks = computed(() => {
    const sort = this.gpxDatabaseSort();
    const databaseMode = this.gpxListMode() === 'database';
    const tracks = databaseMode
      ? this.gpxDatabaseTracks().filter(track => this.gpxVisibleWaypointCount(track) > 0)
      : this.gpxTracks();
    const timestamp = (track: GpxTrackFile): number => {
      let earliest = Number.MAX_SAFE_INTEGER;
      for (const segment of this.gpxPointDataByTrack.get(track.path) ?? []) {
        for (const point of segment) {
          if (point.inViewport === false || !point.timestamp) continue;
          const value = Date.parse(point.timestamp);
          if (Number.isFinite(value) && value < earliest) earliest = value;
        }
      }
      return earliest;
    };
    const value = (track: GpxTrackFile): string | number => {
      switch (sort.key) {
        case 'active': return track.active === false ? 0 : 1;
        case 'name': return track.name.toLocaleLowerCase();
        case 'points': return databaseMode ? this.gpxVisibleWaypointCount(track) : this.gpxWaypointCount(track.path);
        case 'rendered': return this.gpxRenderedPercent(track);
        case 'time': return timestamp(track);
        case 'size': return track.sizeBytes;
        case 'modified': return track.lastModified;
        case 'path': return (track.databasePath || track.path).toLocaleLowerCase();
        case 'color': return (track.color || '').toLocaleLowerCase();
        case 'line': return (track.lineStyle || 'solid').toLocaleLowerCase();
        case 'width': return track.lineWidth || 3;
        case 'arrows': return track.showDirection ? (track.directionStyle || 'classic') : 'off';
      }
    };
    return [...tracks].sort((a, b) => {
      const av = value(a), bv = value(b);
      const result = av < bv ? -1 : av > bv ? 1 : 0;
      return sort.direction === 'asc' ? result : -result;
    });
  });
  protected readonly sortGpxDatabase = (key: 'active' | 'name' | 'points' | 'rendered' | 'time' | 'size' | 'modified' | 'path' | 'color' | 'line' | 'width' | 'arrows'): void => this.gpxDatabaseSort.update(sort => ({ key, direction: sort.key === key && sort.direction === 'asc' ? 'desc' : 'asc' }));
  protected readonly gpxDatabaseSortIndicator = (key: 'active' | 'name' | 'points' | 'rendered' | 'time' | 'size' | 'modified' | 'path' | 'color' | 'line' | 'width' | 'arrows'): string => this.gpxDatabaseSort().key === key ? (this.gpxDatabaseSort().direction === 'asc' ? '▲' : '▼') : '↕';
  protected readonly startTableHeaderColumnResize = (event: PointerEvent, minimumWidth: number): void => {
    const handle = event.currentTarget as HTMLElement;
    const header = handle.closest('th') as HTMLTableCellElement | null;
    const table = header?.closest('table') as HTMLTableElement | null;
    if (!header || !table) return;
    const columnKey = header.dataset['tableColumnKey'];
    const column = columnKey
      ? Array.from(table.querySelectorAll<HTMLTableColElement>(':scope > colgroup > col')).find(item => item.dataset['tableColumnKey'] === columnKey) ?? null
      : null;
    const startWidth = column?.getBoundingClientRect().width || header.getBoundingClientRect().width;
    if (!Number.isFinite(startWidth) || startWidth <= 0) return;
    startTableColumnResize(event, startWidth, minimumWidth, 900, width => {
      if (column) column.style.width = `${width}px`;
      if (columnKey) table.style.setProperty(`--table-column-width-${columnKey}`, `${width}px`);
      header.style.width = `${width}px`;
    }, () => {});
  };
  protected readonly startOfflineColumnResize = (event: PointerEvent): void => {
    const handle = event.currentTarget as HTMLElement;
    const table = handle.closest('table.offline-column-resizable') as HTMLTableElement | null;
    const cell = handle.closest('th') as HTMLTableCellElement | null;
    if (!table || !cell) return;
    const columnKey = cell.dataset['tableColumnKey'];
    const columns = Array.from(table.querySelectorAll<HTMLTableColElement>(':scope > colgroup > col'));
    const column = (columnKey ? columns.find(value => value.dataset['tableColumnKey'] === columnKey) : null)
      ?? columns[cell.cellIndex]
      ?? null;
    const startWidth = column?.getBoundingClientRect().width || cell.getBoundingClientRect().width;
    if (!Number.isFinite(startWidth) || startWidth <= 0) return;
    const minimum = table.classList.contains('offline-address-results-table')
      ? ([200, 64, 72, 72, 60, 70, 64, 32, 120][cell.cellIndex] ?? 42)
      : 42;
    startTableColumnResize(event, startWidth, minimum, 1200, width => {
      if (column) column.style.width = `${width}px`;
      if (columnKey) table.style.setProperty(`--table-column-width-${columnKey}`, `${width}px`);
    }, () => {});
  };
  protected readonly offlineAddressResultsColumnWidth = (_columnIndex: number): string => 'auto';
  protected readonly mapGridColumnWidth = (_settingKey: string, _columnIndex: number): string | null => null;
  protected readonly routingPointListMaxHeight = (): string => {
    const saved = Number(this.readSetting('routingPointListHeight', '180'));
    return `${Math.max(120, Math.min(900, Number.isFinite(saved) ? saved : 180))}px`;
  };
  protected readonly startRoutingPointListHeightResize = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const handle = event.currentTarget as HTMLElement;
    const wrapper = handle.parentElement as HTMLElement | null;
    const container = wrapper?.querySelector<HTMLElement>('.routing-points-list') ?? null;
    if (!container) return;
    const current = Number.parseFloat(getComputedStyle(container).maxHeight) || 180;
    const startY = event.clientY;
    const pointerId = event.pointerId;
    const doc = container.ownerDocument;
    const onMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return;
      const height = Math.max(120, Math.min(900, Math.round(current + moveEvent.clientY - startY)));
      container.style.maxHeight = `${height}px`;
    };
    const cleanup = (): void => {
      doc.removeEventListener('pointermove', onMove);
      doc.removeEventListener('pointerup', onUp);
      doc.removeEventListener('pointercancel', onUp);
    };
    const onUp = (upEvent: PointerEvent): void => {
      if (upEvent.pointerId !== pointerId) return;
      const height = Math.max(120, Math.min(900, Math.round(Number.parseFloat(container.style.maxHeight) || current)));
      this.saveSetting('routingPointListHeight', String(height));
      cleanup();
    };
    doc.addEventListener('pointermove', onMove);
    doc.addEventListener('pointerup', onUp);
    doc.addEventListener('pointercancel', onUp);
  };
  protected readonly startMapGridColumnResize = (event: PointerEvent, containerSelector: string, settingKey: string, columnIndex: number, minimum: number): void => {
    const handle = event.currentTarget as HTMLElement;
    const container = handle.closest(containerSelector) as HTMLElement | null;
    const header = handle.closest('th') as HTMLElement | null;
    if (!container || !header) return;
    const startWidth = header.getBoundingClientRect().width;
    if (!Number.isFinite(startWidth)) return;
    const columnMaximum = settingKey === 'routingPointColumnWidths' ? ([34, 40, 900, 900][columnIndex] ?? 1400) : 1400;
    startTableColumnResize(event, startWidth, minimum, columnMaximum,
      width => {
        container.style.setProperty(`--${settingKey}-${columnIndex}`, `${width}px`);
        const columnKey = header.dataset['tableColumnKey'];
        if (columnKey) container.style.setProperty(`--table-column-width-${columnKey}`, `${width}px`);
      },
      () => {},
    );
  };
  protected readonly startGpxColumnResize = (event: PointerEvent, key: string): void => {
    const handle = event.currentTarget as HTMLElement;
    const header = handle.closest('th') as HTMLElement | null;
    if (!header) return;
    const startWidth = header.getBoundingClientRect().width;
    startTableColumnResize(event, startWidth, key === 'active' ? 76 : 42, 900, width => {
      this.gpxDatabaseColumnWidths.update(current => ({ ...current, [key]: width }));
      const table = header.closest('table') as HTMLTableElement | null;
      const columnKey = header.dataset['tableColumnKey'];
      if (table && columnKey) table.style.setProperty(`--table-column-width-${columnKey}`, `${width}px`);
    }, () => {});
  };
  protected readonly gpxListWaypointCount = (track: GpxTrackFile): number =>
    this.gpxListMode() === 'database' ? this.gpxVisibleWaypointCount(track) : this.gpxWaypointCount(track.path);
  protected readonly changeGpxListTrack = (path: string, patch: Partial<Pick<GpxTrackFile, 'active' | 'color' | 'colorMode' | 'speedPalette' | 'customColor1' | 'customColor2' | 'customColor3' | 'speedMinKmh' | 'speedMaxKmh' | 'elevationMinM' | 'elevationMaxM' | 'lineStyle' | 'lineWidth' | 'showDirection' | 'directionIntervalPx' | 'directionArrowSizePx' | 'directionArrowOutlineWidthPx' | 'trackShadowStrength' | 'arrowShadowStrength' | 'trackOutlineStrength' | 'directionStyle'>>): void => {
    if (this.gpxListMode() === 'database') this.changeGpxDatabaseTrack(path, patch);
    else if (patch.active !== undefined) this.changeGpxTrackActive(path, patch.active);
    else this.updateGpxTrack(path, patch);
  };
  private async ensureGpxDatabaseTrackSettingsLoaded(): Promise<void> {
    if (this.gpxDatabaseTrackSettingsLoaded || !this.desktop) return;
    try {
      const settings = await this.desktop.ProcessManager.getAppSettings();
      const gpx = settings['gpx'] && typeof settings['gpx'] === 'object' ? settings['gpx'] as Record<string, unknown> : {};
      const saved = gpx['databaseTrackSettings'];
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        for (const [path, value] of Object.entries(saved as Record<string, unknown>)) {
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            this.gpxDatabaseTrackSettings.set(path, value as Partial<Pick<GpxTrackFile, 'active' | 'color' | 'colorMode' | 'speedPalette' | 'customColor1' | 'customColor2' | 'customColor3' | 'speedMinKmh' | 'speedMaxKmh' | 'elevationMinM' | 'elevationMaxM' | 'lineStyle' | 'lineWidth' | 'showDirection' | 'directionIntervalPx' | 'directionArrowSizePx' | 'directionArrowOutlineWidthPx' | 'trackShadowStrength' | 'arrowShadowStrength' | 'trackOutlineStrength' | 'directionStyle'>>);
          }
        }
      }
      this.gpxDatabaseTrackSettingsLoaded = true;
    } catch (error) {
      console.warn('[GPX] Could not restore database track settings:', error);
    }
  }

  private persistGpxDatabaseTrackSettings(): void {
    if (!this.desktop) return;
    const snapshot = Object.fromEntries(this.gpxDatabaseTrackSettings);
    const operation = this.gpxDatabaseSettingsWriteQueue.then(async () => {
      await this.desktop!.ProcessManager.setAppSettingsSection('gpx', { databaseTrackSettings: snapshot });
    });
    this.gpxDatabaseSettingsWriteQueue = operation.catch(error => console.error('[GPX] Could not save database track settings:', error));
  }

  protected readonly changeGpxSpeedRange = (path: string, bound: 'min' | 'max', value: string): void => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return;
    const tracks = this.gpxListMode() === 'database' ? this.gpxDatabaseTracks() : this.gpxTracks();
    const track = tracks.find(item => item.path === path);
    if (!track) return;
    const currentMin = track.speedMinKmh ?? 0;
    const currentMax = track.speedMaxKmh ?? 120;
    if (bound === 'min') {
      const speedMinKmh = Math.max(0, Math.min(299, Math.round(numeric)));
      this.changeGpxListTrack(path, { speedMinKmh, speedMaxKmh: Math.max(currentMax, speedMinKmh + 1) });
    } else {
      const speedMaxKmh = Math.max(1, Math.min(300, Math.round(numeric)));
      this.changeGpxListTrack(path, { speedMaxKmh, speedMinKmh: Math.min(currentMin, speedMaxKmh - 1) });
    }
  };

  protected readonly changeGpxDatabaseTrack = (path: string, patch: Partial<Pick<GpxTrackFile, 'active' | 'color' | 'colorMode' | 'speedPalette' | 'customColor1' | 'customColor2' | 'customColor3' | 'speedMinKmh' | 'speedMaxKmh' | 'elevationMinM' | 'elevationMaxM' | 'lineStyle' | 'lineWidth' | 'showDirection' | 'directionIntervalPx' | 'directionArrowSizePx' | 'directionArrowOutlineWidthPx' | 'trackShadowStrength' | 'arrowShadowStrength' | 'trackOutlineStrength' | 'directionStyle'>>): void => {
    const databasePath = this.gpxDatabaseTracks().find(track => track.path === path)?.databasePath;
    if (databasePath) this.gpxDatabaseTrackSettings.set(databasePath, { ...this.gpxDatabaseTrackSettings.get(databasePath), ...patch });
    if (databasePath) this.persistGpxDatabaseTrackSettings();
    const tracks = this.gpxDatabaseTracks().map(track => track.path === path ? { ...track, ...patch } : track);
    this.gpxDatabaseTracks.set(tracks);
    this.rebuildGpxSegments();
    this.applyGpxTrack();
    if (patch.active !== undefined) void this.refreshLatestGpxElevationProfile();
  };

  protected readonly changeRouteWaypointMarkersVisible = (visible: boolean): void => {
    this.routeWaypointMarkersVisible.set(visible);
    this.saveSetting('routeWaypointMarkersVisible', String(visible));
    this.updateRouteWaypointMarkers();
  };

  private updateRouteWaypointMarkers(): void {
    this.offlineRenderer?.setRouteWaypoints(this.routeWaypoints(), this.routeWaypointMarkersVisible());
  }

  private async requestRouteGeometry(
    provider: RouteProviderId,
    request: RouteCalculationRequest
  ): Promise<RouteCalculationResult> {
    switch (provider) {
      case 'openrouteservice': {
        const apiKey = request.apiKey?.trim();
        if (!apiKey) throw new Error('Enter your openrouteservice API key first.');
        if (request.points.length > 50) {
          throw new Error('openrouteservice supports at most 50 active waypoints per request.');
        }
        const response = await fetch('https://api.openrouteservice.org/v2/directions/' + request.profile + '/geojson', {
          method: 'POST',
          headers: { 'Authorization': apiKey, 'Content-Type': 'application/json', 'Accept': 'application/geo+json, application/json' },
          body: JSON.stringify({
            coordinates: request.points.map(point => [point.longitude, point.latitude]),
            instructions: false
          })
        });
        if (!response.ok) {
          const detail = await response.text();
          throw new Error('openrouteservice returned HTTP ' + response.status + ': ' + detail.slice(0, 500));
        }
        const payload = await response.json() as { features?: Array<{ geometry?: { type?: string; coordinates?: number[][] } }> };
        const coordinates = payload.features?.[0]?.geometry?.coordinates;
        if (!coordinates || coordinates.length < 2) {
          throw new Error('The routing service returned no usable route geometry.');
        }
        const routePoints = coordinates
          .filter(point => Array.isArray(point) && point.length >= 2
            && Number.isFinite(point[0]) && Number.isFinite(point[1]))
          .map(point => ({ latitude: point[1], longitude: point[0] }));
        if (routePoints.length < 2) {
          throw new Error('The returned route contains fewer than two valid coordinates.');
        }
        return { provider, coordinates: routePoints };
      }
      case 'offline-valhalla': {
        const desktop = this.desktop;
        if (!desktop) throw new Error('The desktop Valhalla service is unavailable.');
        const selectedConfig = this.routeValhallaConfigPath().trim();
        if (!selectedConfig) throw new Error('Add and select a Valhalla configuration in Offline first.');
        await desktop.Valhalla.setConfigPath(selectedConfig);
        const result = await desktop.Valhalla.route({
          points: request.points,
          profile: request.profile
        });
        return { provider, coordinates: result.coordinates };
      }
    }
  }

  protected readonly changeRouteName = (value: string): void => {
    this.routeName.set(value);
    this.saveSetting('routeName', value);
  };

  protected readonly chooseRouteSaveLocation = async (): Promise<void> => {
    const desktop = this.desktop;
    if (!desktop) { this.routeStatus.set('The desktop folder picker is unavailable.'); return; }
    try {
      const result = await desktop.Dialogs.openFolder(this.routeSaveDirectory() || undefined);
      if (!result.success) return;
      this.routeSaveDirectory.set(result.data);
      this.saveSetting('routeSaveDirectory', result.data);
      this.routeStatus.set('Route save location updated.');
    } catch (error) {
      this.routeStatus.set(error instanceof Error ? error.message : String(error));
    }
  };

  protected readonly fitMapToRoutingPoints = (): void => {
    const points = this.routeWaypoints()
      .filter(point => point.active !== false)
      .filter(point => Number.isFinite(point.latitude) && Number.isFinite(point.longitude)
        && point.latitude >= -90 && point.latitude <= 90
        && point.longitude >= -180 && point.longitude <= 180)
      .map(point => [point.latitude, point.longitude] as [number, number]);
    this.fitMapToCoordinates(points, 40, 16);
  };

  protected readonly calculateRoute = async (): Promise<void> => {
    const desktop = this.desktop;
    if (!desktop) { this.routeStatus.set('The desktop file system is unavailable.'); return; }
    const points = this.routeWaypoints();
    const activePoints = points.filter(point => point.active !== false);
    const apiKey = this.routeApiKey().trim();
    if (activePoints.length < 2) { this.routeStatus.set('Activate at least two route points.'); return; }
    const provider = this.routeProvider();
    if (provider === 'openrouteservice' && !apiKey) {
      this.routeStatus.set('Enter your openrouteservice API key first.');
      return;
    }
    const providerName = provider;
    const requestTimestamp = new Date().toISOString();
    const requestProfile = this.routeProfile();
    const generation = ++this.routeRequestGeneration;
    this.routeBusy.set(true);
    this.routeStatus.set('Requesting route from ' + providerName + '…');
    try {
      const routeResult = await this.requestRouteGeometry(provider, {
        points: activePoints,
        profile: requestProfile,
        apiKey
      });
      const routePoints = routeResult.coordinates;
      if (generation !== this.routeRequestGeneration) return;
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').replace(/Z$/, '');
      const safeFilePart = (value: string): string => value
        .normalize('NFKD')
        .replace(/[\\/:*?"<>|]/g, '-')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9_-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^[-_. ]+|[-_. ]+$/g, '');
      const shortWaypointName = (value: string | undefined, fallback: string): string => {
        const parts = (value ?? '').split(/[,;\n]+/).map(part => part.trim()).filter(Boolean);
        // Prefer a compact locality-level label rather than the complete reverse-geocoded address.
        const locality = parts.length > 1 ? parts.slice(1, 3).join('-') : parts[0] ?? '';
        return safeFilePart(locality || parts[0] || fallback).slice(0, 24) || fallback;
      };
      const startName = shortWaypointName(activePoints[0].name, 'Start');
      const endName = shortWaypointName(activePoints[activePoints.length - 1].name, 'End');
      const routePrefix = (safeFilePart(this.routeName().trim()) || 'Route').slice(0, 20);
      const suffix = '_' + timestamp + '.gpx';
      const separator = '_to_';
      const availableLabelLength = Math.max(2, 100 - suffix.length - routePrefix.length - 1 - separator.length);
      const startLength = Math.max(1, Math.floor(availableLabelLength / 2));
      const endLength = Math.max(1, availableLabelLength - startLength);
      const defaultName = routePrefix + '_' + startName.slice(0, startLength) + separator
        + endName.slice(0, endLength) + suffix;
      let destination = '';
      const selectedFolder = this.routeSaveDirectory().trim();
      if (selectedFolder) {
        destination = await desktop.FileSystem.join(selectedFolder, defaultName);
      } else {
        const lastTrack = [...this.gpxTracks()].reverse().find(track => !track.path.startsWith('memory:'));
        const folder = lastTrack ? await desktop.FileSystem.dirname(lastTrack.path) : '';
        const suggestedPath = folder ? await desktop.FileSystem.join(folder, defaultName) : defaultName;
        const save = await desktop.Dialogs.saveFile(suggestedPath);
        if (!save.success) { this.routeStatus.set('Route calculated; saving was cancelled.'); return; }
        destination = save.data;
        const selectedDirectory = await desktop.FileSystem.dirname(destination);
        if (selectedDirectory) {
          this.routeSaveDirectory.set(selectedDirectory);
          this.saveSetting('routeSaveDirectory', selectedDirectory);
        }
      }
      if (!/\.gpx$/i.test(destination)) destination += '.gpx';
      const fileName = destination.split(/[\\/]/).pop() || defaultName;
      const trackPoints = routePoints.map(point => '      <trkpt lat="' + point.latitude.toFixed(8) + '" lon="' + point.longitude.toFixed(8) + '"/>').join('\n');
      const returnedWaypointCount = routePoints.length;
      const routingPointMetadata = {
        version: 1,
        provider: providerName,
        returnedWaypointCount,
        requestTimestamp,
        profile: requestProfile,
        points: points.map(point => ({
          latitude: point.latitude,
          longitude: point.longitude,
          name: point.name ?? '',
          active: point.active !== false
        }))
      };
      // Escape hyphens so arbitrary location names cannot create an illegal "--" XML comment sequence.
      const routingPointComment = JSON.stringify(routingPointMetadata).replace(/-/g, '\\u002d');
      const content = '<?xml version="1.0" encoding="UTF-8"?>\n'
        + '<gpx version="1.1" creator="LumaScope" xmlns="http://www.topografix.com/GPX/1/1">\n'
        + '<!-- LumaScope routing-waypoints v1\n' + routingPointComment + '\n-->\n'
        + '  <trk><name>' + this.escapeMarkerHtml(fileName.replace(/\.gpx$/i, '')) + '</name><trkseg>\n'
        + trackPoints + '\n  </trkseg></trk>\n</gpx>\n';
      const written = await desktop.FileSystem.writeText(destination, content);
      if (!written.success) throw new Error(written.errorMessage);
      const parsed = this.parseGpxTrackData(content);
      const track: GpxTrackFile = { path: destination, name: fileName, sizeBytes: new Blob([content]).size, lastModified: Date.now(), active: true,
        color: this.gpxColors[this.gpxTracks().length % this.gpxColors.length]?.value ?? this.gpxColor(), lineStyle: 'solid', lineWidth: 4 };
      this.gpxTracks.set([...this.gpxTracks(), track]);
      this.lastSavedRouteGpxPath.set(destination);
      this.gpxSegmentsByTrack.set(destination, parsed);
      await this.prepareGpxViewportChunks(track, parsed);
      this.gpxPointDataByTrack.set(destination, this.parseGpxTrackPointData(content));
      this.gpxSegmentNamesByTrack.set(destination, this.parseGpxTrackSegmentNames(content));
      await this.persistGpxTracks(this.gpxTracks().filter(item => !item.path.startsWith('memory:')));
      this.rebuildGpxSegments();
      this.applyGpxTrack();
      this.fitGpxTrack(destination);
      this.routeStatus.set('Route calculated successfully. New track added to Track list: ' + fileName + ' (' + returnedWaypointCount + ' waypoints returned by routing server). Route points were kept.');
    } catch (error) {
      this.routeStatus.set(error instanceof Error ? error.message : String(error));
    } finally {
      if (generation === this.routeRequestGeneration) this.routeBusy.set(false);
    }
  };

  protected readonly generateGpxFromMarkers = async (): Promise<void> => {
    if (!this.photoDatabaseReady() || this.photoDatabaseCheckBusy()) {
      this.gpxError.set('The Images tab is disabled because the photo database is incomplete. Open the thumbnail view and use the hamburger menu → Cache folder, or run Build Cache for this folder.');
      return;
    }
    const desktop = this.desktop;
    const markers = this.directoryPhotoTimestampMarkers.length ? this.directoryPhotoTimestampMarkers : this.directoryPhotoMarkers;
    if (!desktop) {
      this.gpxError.set('The desktop file system is unavailable.');
      return;
    }
    try {
      const directory = this.currentFolderPath ?? (this.currentImagePath ? await desktop.FileSystem.dirname(this.currentImagePath) : '');
      if (!directory) {
        this.gpxError.set('Cannot generate GPX: no image folder is selected.');
        return;
      }
      this.gpxError.set('Checking photo database completeness…');
      const completeness = await this.checkPhotoDatabaseCompleteness(directory);
      if (completeness.missingCount > 0) {
        this.photoDatabaseReady.set(false);
        this.photoDatabaseMessage.set(`Photo database incomplete: ${completeness.missingCount} of ${completeness.total} images in the selected folder are missing database records or have changed since caching. Open the thumbnail view and use the hamburger menu → Cache folder, or run Build Cache for this folder.`);
        this.gpxError.set(`Photo database incomplete: ${completeness.missingCount} of ${completeness.total} images in the selected folder have no database record. GPX generation was cancelled. Run Build Cache for this folder first.`);
        return;
      }
      if (!markers.length) {
        this.gpxError.set('No displayed photo markers with GPS coordinates are available.');
        return;
      }
      this.gpxError.set('');
      const defaultName = 'Photo-Markers-' + new Date().toISOString().slice(0, 10) + '.gpx';
      const lastAddedTrack = [...this.gpxTracks()].reverse().find(track => !track.path.startsWith('memory:'));
      const initialFolder = lastAddedTrack
        ? await desktop.FileSystem.dirname(lastAddedTrack.path)
        : '';
      const suggestedPath = initialFolder
        ? await desktop.FileSystem.join(initialFolder, defaultName)
        : defaultName;
      const save = await desktop.Dialogs.saveFile(suggestedPath);
      if (!save.success) return;
      const destination = save.data;
      const fileName = destination.split(/[\\/]/).pop() || defaultName;
      const timedMarkers = this.interpolateMarkerTimestamps(markers)
        .filter(marker => marker.path.toLowerCase() !== this.currentImagePath?.toLowerCase());
      const points = timedMarkers.map(marker =>
        `      <trkpt lat="${marker.latitude.toFixed(8)}" lon="${marker.longitude.toFixed(8)}">${marker.timestamp !== null ? `<time>${new Date(marker.timestamp * 1000).toISOString()}</time>` : ''}<name>${this.escapeMarkerHtml(marker.fileName)}</name></trkpt>`
      ).join('\n');
      const content = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="LumaScope" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>
    <name>${this.escapeMarkerHtml(fileName.replace(/\.gpx$/i, ''))}</name>
    <trkseg>
${points}
    </trkseg>
  </trk>
</gpx>
`;
      const result = await desktop.FileSystem.writeText(destination, content);
      if (!result.success) throw new Error(result.errorMessage);
      const parsed = this.parseGpxTrackData(content);
      const track: GpxTrackFile = {
        path: destination, name: fileName, sizeBytes: new Blob([content]).size,
        lastModified: Date.now(), active: true,
        color: this.gpxColors[this.gpxTracks().length % this.gpxColors.length]?.value ?? this.gpxColor(), lineStyle: 'solid'
      };
      this.gpxTracks.set([...this.gpxTracks(), track]);
      this.gpxSegmentsByTrack.set(destination, parsed);
      await this.prepareGpxViewportChunks(track, parsed);
      this.gpxPointDataByTrack.set(destination, this.parseGpxTrackPointData(content));
      this.gpxSegmentNamesByTrack.set(destination, this.parseGpxTrackSegmentNames(content));
      void this.persistGpxTracks(this.gpxTracks().filter(item => !item.path.startsWith('memory:')));
      this.rebuildGpxSegments();
      this.gpxError.set('');
      this.applyGpxTrack();
      this.fitGpxTrack();
    } catch (error) {
      this.gpxError.set(error instanceof Error ? error.message : String(error));
    }
  };

  private parseRoutingWaypointsFromGpx(content: string): RouteWaypoint[] | null {
    return parseRoutingWaypointsFromGpx(content);
  }

  protected readonly readRoutingWaypointsFromGpx = async (): Promise<void> => {
    const desktop = this.desktop;
    if (!desktop) { this.routeStatus.set('The desktop file system is unavailable.'); return; }
    const tracks = [...this.gpxTracks()].reverse().filter(track => !track.path.startsWith('memory:') && !track.missing);
    if (!tracks.length) { this.routeStatus.set('Load a GPX file first.'); return; }
    this.routeConfigBusy.set(true);
    try {
      for (const track of tracks) {
        const result = await desktop.FileSystem.readText(track.path);
        if (!result.success) continue;
        const points = this.parseRoutingWaypointsFromGpx(result.data);
        if (!points) continue;
        this.routeWaypoints.set(points);
        this.persistRouteWaypoints();
        this.updateRouteWaypointMarkers();
        this.routeStatus.set('Replaced routing points with ' + points.length + ' waypoint(s) from ' + track.name + '.');
        return;
      }
      this.routeStatus.set('No LumaScope routing waypoint comment was found in the loaded GPX files.');
    } catch (error) {
      this.routeStatus.set(error instanceof Error ? error.message : String(error));
    } finally {
      this.routeConfigBusy.set(false);
    }
  };

  private async parseGpxTrackBundle(
    content: string,
    onProgress?: (processed: number, total: number) => void
  ): Promise<{ coordinates: [number, number][][]; pointData: GpxTrackPoint[][]; segmentNames: string[] }> {
    // XML parsing and point extraction run in a dedicated worker. DOMParser and
    // large XML DOM traversals on the renderer thread were still able to stall
    // the UI near the end of very large GPX files.
    return new Promise((resolve, reject) => {
      let worker: Worker;
      try {
        worker = new Worker(new URL('./gpx-parser.worker', import.meta.url), { type: 'module' });
      } catch (error) {
        reject(new Error('Could not start the GPX parsing worker: ' + (error instanceof Error ? error.message : String(error))));
        return;
      }
      let inactivityTimeout: ReturnType<typeof setTimeout> | null = null;
      const finish = (): void => {
        if (inactivityTimeout !== null) clearTimeout(inactivityTimeout);
        inactivityTimeout = null;
        worker.terminate();
      };
      const resetInactivityTimeout = (): void => {
        if (inactivityTimeout !== null) clearTimeout(inactivityTimeout);
        inactivityTimeout = setTimeout(() => {
          finish();
          reject(new Error('GPX parsing stopped reporting progress for 45 seconds. The worker was stopped to prevent an endless loading state.'));
        }, 45000);
      };
      resetInactivityTimeout();
      worker.onmessage = (event: MessageEvent<{
        type: 'progress' | 'complete' | 'error';
        processed?: number;
        total?: number;
        result?: { pointData: GpxTrackPoint[][]; segmentNames: string[] };
        error?: string;
      }>): void => {
        const message = event.data;
        if (message.type === 'progress') {
          resetInactivityTimeout();
          onProgress?.(message.processed ?? 0, message.total ?? 0);
          return;
        }
        finish();
        if (message.type === 'error') {
          reject(new Error(message.error || 'GPX parsing failed.'));
          return;
        }
        if (!message.result) {
          reject(new Error('The GPX parsing worker returned no result.'));
          return;
        }
        onProgress?.(message.total ?? 0, message.total ?? 0);
        const pointData = message.result.pointData;
        // Recreate the coordinate arrays on the renderer side from the single
        // worker payload instead of cloning a second copy across the worker boundary.
        const coordinates = pointData.map(segment => segment.map(point => [point.latitude, point.longitude] as [number, number]));
        resolve({ coordinates, pointData, segmentNames: message.result.segmentNames });
      };
      worker.onerror = (event: ErrorEvent): void => {
        finish();
        reject(new Error(event.message || 'The GPX parsing worker failed.'));
      };
      worker.onmessageerror = (): void => {
        finish();
        reject(new Error('Could not read the GPX parsing worker response.'));
      };
      worker.postMessage({ content });
    });
  }

  private parseGpxTrackData(content: string): [number, number][][] {
    return parseGpxTrackData(content);
  }

  protected readonly fitMapToImages = (): void => {
    if (!this.photoDatabaseReady() || this.photoDatabaseCheckBusy()) return;
    const points = this.directoryPhotoMarkers
      .filter(marker => Number.isFinite(marker.latitude) && Number.isFinite(marker.longitude)
        && marker.latitude >= -90 && marker.latitude <= 90
        && marker.longitude >= -180 && marker.longitude <= 180)
      .map(marker => [marker.latitude, marker.longitude] as [number, number]);
    if (!points.length) return;
    if (this.offlineRenderer) {
      const longitudes = points.map(point => point[1]), latitudes = points.map(point => point[0]);
      this.offlineRenderer.map.fitBounds(
        [[Math.min(...longitudes), Math.min(...latitudes)], [Math.max(...longitudes), Math.max(...latitudes)]],
        { padding: 32, maxZoom: points.length === 1 ? 15 : 16, duration: 0 }
      );
      this.zoomLevel.set(this.offlineRenderer.map.getZoom());
      this.saveSetting('zoom', this.offlineRenderer.map.getZoom());
    }
  };

  protected readonly hasActiveTrackPoints = (): boolean => this.gpxTracks().some(track => track.active !== false && (this.gpxSegmentsByTrack.get(track.path) ?? []).some(segment => segment.length > 0));

  protected readonly fitSelectedTracksToMap = (): void => {
    const points = this.gpxTracks()
      .filter(track => track.active !== false)
      .flatMap(track => (this.gpxSegmentsByTrack.get(track.path) ?? []).flat());
    this.fitMapToCoordinates(points, 24, 16);
  };

  protected readonly canCenterSelectedImageLocation = (): boolean =>
    this.currentImageHasGps()
    && this.currentLatitude !== null && Number.isFinite(this.currentLatitude)
    && this.currentLongitude !== null && Number.isFinite(this.currentLongitude)
    && !!this.offlineRenderer;

  protected readonly centerSelectedImageLocation = (): void => {
    if (!this.currentImageHasGps()) return;
    const latitude = this.currentLatitude;
    const longitude = this.currentLongitude;
    if (latitude === null || longitude === null
      || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return;
    if (this.offlineRenderer) {
      this.centerMapAt(latitude, longitude);
    }
  };

  protected readonly fitSelectedImagesToMap = (): void => {
    const points = this.directoryPhotoMarkers
      .filter(marker => Number.isFinite(marker.latitude) && Number.isFinite(marker.longitude)
        && marker.latitude >= -90 && marker.latitude <= 90
        && marker.longitude >= -180 && marker.longitude <= 180)
      .map(marker => [marker.latitude, marker.longitude] as [number, number]);
    this.fitMapToCoordinates(points, 32, 16);
  };

  private fitMapToCoordinates(points: [number, number][], padding: number, maxZoom: number): void {
    if (!points.length) return;
    const targetZoom = points.length === 1 ? Math.min(maxZoom, 15) : maxZoom;
    if (this.offlineRenderer) {
      const longitudes = points.map(point => point[1]), latitudes = points.map(point => point[0]);
      this.offlineRenderer.map.fitBounds(
        [[Math.min(...longitudes), Math.min(...latitudes)], [Math.max(...longitudes), Math.max(...latitudes)]],
        { padding, maxZoom: targetZoom, duration: 0 }
      );
      this.zoomLevel.set(this.offlineRenderer.map.getZoom());
      this.saveSetting('zoom', this.offlineRenderer.map.getZoom());
    }
  }

  protected readonly fitGpxTrack = (path?: string): void => {
    const points = (path ? this.gpxSegmentsByTrack.get(path) ?? [] : this.gpxSegments).flat();
    if (!points.length) return;
    let minLatitude = Number.POSITIVE_INFINITY, minLongitude = Number.POSITIVE_INFINITY;
    let maxLatitude = Number.NEGATIVE_INFINITY, maxLongitude = Number.NEGATIVE_INFINITY;
    for (const [latitude, longitude] of points) {
      minLatitude = Math.min(minLatitude, latitude);
      minLongitude = Math.min(minLongitude, longitude);
      maxLatitude = Math.max(maxLatitude, latitude);
      maxLongitude = Math.max(maxLongitude, longitude);
    }
    if (this.offlineRenderer) {
      this.offlineRenderer.map.fitBounds([[minLongitude, minLatitude], [maxLongitude, maxLatitude]], { padding: 24, maxZoom: 16, duration: 0 });
      this.zoomLevel.set(this.offlineRenderer.map.getZoom()); this.saveSetting('zoom', this.offlineRenderer.map.getZoom());
    }
  };

  private parseGpxTrackSegmentNames(content: string): string[] {
    return parseGpxTrackSegmentNames(content);
  }

  private parseGpxTrackPointData(content: string): GpxTrackPoint[][] {
    return parseGpxTrackPointData(content);
  }

  private parseGpxTrackPoint(point: Element): GpxTrackPoint | null {
    return parseGpxTrackPoint(point);
  }

  private parseGpxPoint(point: Element): [number, number] | null {
    return parseGpxPoint(point);
  }

  private updateOnlineCenterTileUrl(): void {
    const map = this.offlineRenderer?.map;
    if (!map || this.mapSource() !== 'online') {
      this.onlineCenterTileUrl.set('');
      return;
    }
    const style = this.styles[this.mapStyle()];
    const zoom = Math.max(0, Math.min(style.maxNativeZoom ?? style.maxZoom, Math.round(map.getZoom())));
    const center = map.getCenter();
    const latitude = Math.max(-85.05112878, Math.min(85.05112878, center.lat));
    const longitude = Math.max(-180, Math.min(180, center.lng));
    const tileCount = 2 ** zoom;
    const x = Math.max(0, Math.min(tileCount - 1, Math.floor((longitude + 180) / 360 * tileCount)));
    const latitudeRadians = latitude * Math.PI / 180;
    const y = Math.max(0, Math.min(tileCount - 1, Math.floor(
      (1 - Math.asinh(Math.tan(latitudeRadians)) / Math.PI) / 2 * tileCount
    )));
    const subdomains = 'abc';
    const subdomain = subdomains[(x + y) % subdomains.length];
    const url = style.url
      .replace('{s}', subdomain)
      .replace('{z}', String(zoom))
      .replace('{x}', String(x))
      .replace('{y}', String(y))
      .replace('{-y}', String(tileCount - y - 1));
    this.onlineCenterTileUrl.set(url);
  }

  private applyMapStyle(): void {
    const renderer = this.offlineRenderer;
    if (!renderer || this.mapSource() !== 'online') return;
    this.beginMapLoading('online');
    const style = this.styles[this.mapStyle()];
    renderer.setOnlineBasemap(style.url, style.attribution, style.maxNativeZoom ?? style.maxZoom);
    this.updateOnlineCenterTileUrl();
    this.applyMapOpacity();
    this.applyMapColor();
    this.applyHillshadeSettingsIfReady(true);
    renderer.map.once('idle', () => {
      if (this.mapSource() !== 'online' || this.offlineRenderer !== renderer) return;
      this.finishMapLoading('online');
      window.dispatchEvent(new CustomEvent('lumascope-map-display-ready'));
    });
  }
  private applyMapColor(): void {
    const mapLibreCanvas = this.mapElement().nativeElement.querySelector<HTMLElement>('.maplibregl-canvas');
    if (mapLibreCanvas) mapLibreCanvas.style.filter = this.filters[this.mapColor()];
  }
  private applyOpacitySettings(): void {
    // Reapply persisted values only after all map layers and restored tracks exist.
    // This keeps startup behavior identical to changing the controls manually.
    this.applyMapOpacity();
    const markerOpacity = this.markersVisible() ? this.markerOpacity() / 100 : 0;
    this.mapElement().nativeElement.style.setProperty('--marker-opacity', String(markerOpacity));
    this.offlineRenderer?.setPhotoOpacity(markerOpacity);

    this.applyCurrentPhotoVisibility();
    this.offlineRenderer?.setTextLabelOpacity(this.labelsVisible() ? this.labelOpacity() / 100 : 0);
    this.applyHillshadeSettingsIfReady();
    this.applyGpxTrack();
    this.applyDirectoryPhotoMarkers();
    this.updateWalkingMarker();
    this.applyScaleVisibility();
  }

  private applyHillshadeSettingsIfReady(_refreshTiles = false): void {
    if (this.offlineRenderer) this.applyHillshadeSettings(this.offlineRenderer);
  }

  private applyMapOpacity(): void {
    const opacity = this.mapVisible() ? this.mapOpacity() / 100 : 0;
    this.offlineRenderer?.setBasemapOpacity(opacity);

  }
  private gpxLineDashArray(style: NonNullable<GpxTrackFile['lineStyle']>): string | undefined {
    const patterns: Record<NonNullable<GpxTrackFile['lineStyle']>, string | undefined> = {
      solid: undefined, dashed: '10 7', dotted: '2 7', 'long-dashed': '18 7',
      'short-dashed': '5 5', 'dash-dot': '12 5 2 5', 'dash-dot-dot': '12 4 2 4 2 4'
    };
    return patterns[style];
  }

  private updateGpxHover(path: string, latitude: number, longitude: number, segmentIndex?: number): void {
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) { this.clearGpxHover(); return; }
    this.gpxHoveredTrackPath.set(path);
    const track = [...this.gpxTracks(), ...this.gpxDatabaseTracks()].find(item => item.path === path);
    const pointSegments = this.gpxPointDataByTrack.get(path) ?? [];
    const selectedSegment = segmentIndex !== undefined ? pointSegments[segmentIndex] : undefined;
    const points = selectedSegment ?? pointSegments.flat();
    let nearest: GpxTrackPoint | null = null;
    let nearestDistance = Number.POSITIVE_INFINITY;
    for (const point of points) {
      const dy = point.latitude - latitude;
      const dx = (point.longitude - longitude) * Math.cos(latitude * Math.PI / 180);
      const distance = dx * dx + dy * dy;
      if (distance < nearestDistance) { nearestDistance = distance; nearest = point; }
    }
    const resolvedSegmentIndex = segmentIndex !== undefined && segmentIndex >= 0 && segmentIndex < pointSegments.length
      ? segmentIndex
      : pointSegments.findIndex(segment => segment.includes(nearest as GpxTrackPoint));
    const segmentNames = this.gpxSegmentNamesByTrack.get(path) ?? [];
    const metadata = segmentNames[resolvedSegmentIndex]
      || track?.name || path.split(/[\\/]/).pop() || path;
    const osmId = metadata.match(/\bOSM(?:\s*ID)?[ :=#-]*(\d+)\b/i)?.[1];
    const zoom = metadata.match(/\b(?:zoom|z)[ :=#-]*(\d+)\b/i)?.[1];
    const totalPoints = pointSegments.reduce((total, segment) => total + segment.length, 0);
    const fileName = track?.name || path.split(/[\\/]/).pop() || path;
    const fileSummary = fileName + ' · ' + pointSegments.length + ' track segments · ' + totalPoints + ' points';
    const segmentSummary = [
      'Track segment ' + (resolvedSegmentIndex >= 0 ? (resolvedSegmentIndex + 1) + '/' + pointSegments.length : '—/' + pointSegments.length),
      metadata,
      ...(osmId ? ['OSM ID ' + osmId] : []),
      ...(zoom ? ['Zoom ' + zoom] : []),
      'Segment points ' + points.length,
      nearest ? 'GPS ' + nearest.latitude.toFixed(6) + ', ' + nearest.longitude.toFixed(6) : 'GPS –',
      nearest?.elevation !== null && nearest?.elevation !== undefined ? 'Elevation ' + nearest.elevation.toFixed(1) + ' m' : 'Elevation –',
      nearest?.timestamp ? 'GPX time ' + (Number.isNaN(Date.parse(nearest.timestamp)) ? nearest.timestamp : new Date(nearest.timestamp).toLocaleString(this.locale)) : 'GPX time –'
    ];
    this.gpxHoverInfo.set(fileSummary + '\n' + segmentSummary.join(' · '));
  }

  protected readonly copyGpxHoverInfo = async (): Promise<void> => {
    const value = this.gpxHoverInfo();
    if (!value) return;
    try { await navigator.clipboard.writeText(value); }
    catch (error) { console.error('Could not copy GPX track information:', error); }
  };

  private clearGpxHover(path?: string): void {
    if (path && this.gpxHoveredTrackPath() !== path) return;
    this.gpxHoveredTrackPath.set(null);
  }

  private gpxSpeedColor(speedKmh: number, track: GpxTrackFile): string {
    const minimum = Math.max(0, track.speedMinKmh ?? 0);
    const maximum = Math.max(minimum + 1, track.speedMaxKmh ?? 120);
    const rawT = Math.max(0, Math.min(1, (speedKmh - minimum) / (maximum - minimum)));
    const t = Math.round(rawT * 23) / 23;
    const customStops = track.speedPalette === 'custom-2'
      ? [[0, track.customColor1 || '#2878ff'], [1, track.customColor3 || '#f04444']] as Array<[number, string]>
      : track.speedPalette === 'custom-3'
        ? [[0, track.customColor1 || '#2878ff'], [0.5, track.customColor2 || '#18c99a'], [1, track.customColor3 || '#f04444']] as Array<[number, string]>
        : null;
    const parseHex = (value: string): [number, number, number] => {
      const hex = value.replace('#', '');
      return [0, 2, 4].map(index => Number.parseInt(hex.slice(index, index + 2), 16)) as [number, number, number];
    };
    const stops: Array<[number, number, number, number]> = customStops
      ? customStops.map(([position, color]) => [position, ...parseHex(color)])
      : ({
          'cool-warm': [[0, 37, 115, 190], [0.5, 70, 190, 170], [1, 220, 70, 55]],
          viridis: [[0, 68, 1, 84], [0.25, 59, 82, 139], [0.5, 33, 145, 140], [0.75, 94, 201, 98], [1, 253, 231, 37]],
          plasma: [[0, 13, 8, 135], [0.25, 126, 3, 168], [0.5, 204, 71, 120], [0.75, 248, 149, 64], [1, 240, 249, 33]],
          inferno: [[0, 0, 0, 4], [0.25, 87, 16, 110], [0.5, 188, 55, 84], [0.75, 249, 142, 9], [1, 252, 255, 164]],
          terrain: [[0, 24, 58, 143], [0.25, 39, 169, 194], [0.5, 76, 175, 80], [0.75, 216, 198, 106], [1, 140, 75, 45]],
          spectrum: [[0, 40, 90, 220], [0.25, 0, 190, 220], [0.5, 40, 190, 90], [0.75, 255, 210, 0], [1, 235, 45, 35]]
        } as Record<string, Array<[number, number, number, number]>>)[track.speedPalette ?? 'spectrum'] ?? [[0, 40, 90, 220], [0.25, 0, 190, 220], [0.5, 40, 190, 90], [0.75, 255, 210, 0], [1, 235, 45, 35]];
    let lower = stops[0]!, upper = stops[stops.length - 1]!;
    for (let i = 1; i < stops.length; i++) if (t <= stops[i][0]) { lower = stops[i - 1]; upper = stops[i]; break; }
    const fraction = (t - lower[0]) / Math.max(0.0001, upper[0] - lower[0]);
    const rgb = [1, 2, 3].map(index => Math.round(lower[index] + (upper[index] - lower[index]) * fraction));
    return '#' + rgb.map(value => value.toString(16).padStart(2, '0')).join('');
  }

  private gpxSpeedSegments(track: GpxTrackFile): Array<{ coordinates: [number, number][]; color: string }> {
    const pointSegments = this.gpxPointDataByTrack.get(track.path) ?? [];
    const cacheKey = ['speed', track.speedPalette ?? 'spectrum', track.speedMinKmh ?? 0, track.speedMaxKmh ?? 120, this.timeSliderActive(), this.timeSliderStart(), this.timeSliderEnd()].join('|');
    const cached = this.gpxSpeedSegmentsCache.get(track.path);
    if (cached?.points === pointSegments && cached.key === cacheKey) return cached.segments;
    const result: Array<{ coordinates: [number, number][]; color: string }> = [];
    const radians = Math.PI / 180;
    const earthRadius = 6371000;
    for (const points of pointSegments) {
      let current: { coordinates: [number, number][]; color: string } | null = null;
      const flush = (): void => { if (current && current.coordinates.length >= 2) result.push(current); current = null; };
      const appendPair = (a: GpxTrackPoint, b: GpxTrackPoint, color: string): void => {
        const previous = current?.coordinates[current.coordinates.length - 1];
        if (current && current.color === color && previous?.[0] === a.latitude && previous?.[1] === a.longitude) {
          current.coordinates.push([b.latitude, b.longitude]);
        } else {
          flush();
          current = { coordinates: [[a.latitude, a.longitude], [b.latitude, b.longitude]], color };
        }
      };
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], b = points[i];
        if (a.inViewport === false || b.inViewport === false) { flush(); continue; }
        const timeA = a.timestamp ? Date.parse(a.timestamp) : Number.NaN;
        const timeB = b.timestamp ? Date.parse(b.timestamp) : Number.NaN;
        const elapsedMs = timeB - timeA;
        if (!Number.isFinite(timeA) || !Number.isFinite(timeB)) {
          appendPair(a, b, '#8a8a8a');
          continue;
        }
        if (elapsedMs <= 0 || elapsedMs > 30 * 60 * 1000) {
          if (!this.timeSliderActive() || (this.isTimeSliderTimestampVisible(timeA / 1000) && this.isTimeSliderTimestampVisible(timeB / 1000))) appendPair(a, b, '#8a8a8a');
          else flush();
          continue;
        }
        if (this.timeSliderActive() && (!this.isTimeSliderTimestampVisible(timeA / 1000) || !this.isTimeSliderTimestampVisible(timeB / 1000))) { flush(); continue; }
        const lat1 = a.latitude * radians, lat2 = b.latitude * radians;
        const dLat = lat2 - lat1, dLon = (b.longitude - a.longitude) * radians;
        const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
        const distance = 2 * earthRadius * Math.asin(Math.min(1, Math.sqrt(h)));
        if (!Number.isFinite(distance) || distance < 0.5) { flush(); continue; }
        const speedKmh = distance / (elapsedMs / 1000) * 3.6;
        if (!Number.isFinite(speedKmh) || speedKmh > 300) { flush(); continue; }
        appendPair(a, b, this.gpxSpeedColor(speedKmh, track));
      }
      flush();
    }
    this.gpxSpeedSegmentsCache.set(track.path, { points: pointSegments, key: cacheKey, segments: result });
    return result;
  }

  private gpxElevationSegments(track: GpxTrackFile): Array<{ coordinates: [number, number][]; color: string }> {
    const pointSegments = this.gpxPointDataByTrack.get(track.path) ?? [];
    const minimum = track.elevationMinM ?? 0;
    const maximum = Math.max(minimum + 1, track.elevationMaxM ?? 3000);
    const cacheKey = ['elevation', track.speedPalette ?? 'spectrum', minimum, maximum, this.timeSliderActive(), this.timeSliderStart(), this.timeSliderEnd()].join('|');
    const cached = this.gpxSpeedSegmentsCache.get(track.path);
    if (cached?.points === pointSegments && cached.key === cacheKey) return cached.segments;
    const result: Array<{ coordinates: [number, number][]; color: string }> = [];
    for (const points of pointSegments) {
      let current: { coordinates: [number, number][]; color: string } | null = null;
      const flush = (): void => { if (current && current.coordinates.length >= 2) result.push(current); current = null; };
      const appendPair = (a: GpxTrackPoint, b: GpxTrackPoint, color: string): void => {
        const previous = current?.coordinates[current.coordinates.length - 1];
        if (current && current.color === color && previous?.[0] === a.latitude && previous?.[1] === a.longitude) current.coordinates.push([b.latitude, b.longitude]);
        else { flush(); current = { coordinates: [[a.latitude, a.longitude], [b.latitude, b.longitude]], color }; }
      };
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], b = points[i];
        if (a.inViewport === false || b.inViewport === false) { flush(); continue; }
        if (this.timeSliderActive()) {
          const timeA = a.timestamp ? Date.parse(a.timestamp) / 1000 : Number.NaN;
          const timeB = b.timestamp ? Date.parse(b.timestamp) / 1000 : Number.NaN;
          if ((Number.isFinite(timeA) && !this.isTimeSliderTimestampVisible(timeA)) || (Number.isFinite(timeB) && !this.isTimeSliderTimestampVisible(timeB))) { flush(); continue; }
        }
        if (a.elevation === null || b.elevation === null || !Number.isFinite(a.elevation) || !Number.isFinite(b.elevation)) {
          appendPair(a, b, '#8a8a8a');
          continue;
        }
        const elevation = (a.elevation + b.elevation) / 2;
        appendPair(a, b, this.gpxSpeedColor(elevation, { ...track, speedMinKmh: minimum, speedMaxKmh: maximum }));
      }
      flush();
    }
    this.gpxSpeedSegmentsCache.set(track.path, { points: pointSegments, key: cacheKey, segments: result });
    return result;
  }

  private gpxApplyDiagnosticCount = 0;

  private applyGpxTrack(): void {
    const applySequence = ++this.gpxApplyDiagnosticCount;
    const renderTracks = this.gpxListMode() === 'database' ? this.gpxDatabaseTracks() : this.gpxTracks();
    const activeTracks = this.gpxVisible() ? renderTracks.filter(track => track.active !== false) : [];
    const trackBasedColorByPath = new Map(activeTracks.map((track, index) => [track.path, this.gpxTrackBasedColor(index)]));
    if (this.offlineRenderer) {
      if (activeTracks.length && (applySequence <= 10 || applySequence % 50 === 0)) {
        console.info('[GPX][apply-diagnostic]', {
          sequence: applySequence,
          rendererId: this.offlineRenderer.diagnosticInstanceId,
          activeTracks: activeTracks.length,
          activeTrackNames: activeTracks.slice(0, 5).map(track => track.name),
          timeSliderActive: this.timeSliderActive(),
          hillshadeVisible: this.hillshadeVisible()
        });
      }
      this.offlineRenderer.setTrack(activeTracks.map(track => {
        const speedSegments = track.colorMode === 'speed' ? this.gpxSpeedSegments(track) : track.colorMode === 'elevation' ? this.gpxElevationSegments(track) : [];
        const normalSegments = this.visibleGpxSegments(track);
        const coloredMode = track.colorMode === 'speed' || track.colorMode === 'elevation';
        const sourceSegments = coloredMode ? this.coloredGpxViewportSource(track.path, speedSegments) : normalSegments;
        const viewportSegments = this.viewportGpxSegments(track, sourceSegments);
        if (applySequence <= 10 || applySequence % 50 === 0) {
          const chunkCache = this.gpxViewportChunkCache.get(track.path);
          const sourcePointCount = sourceSegments.reduce((total, segment) => total + segment.length, 0);
          const viewportPointCount = viewportSegments.reduce((total, item) => total + item.coordinates.length, 0);
          const bounds = this.offlineRenderer?.map.getBounds();
          const viewportBounds = bounds ? {
            south: bounds.getSouth(), north: bounds.getNorth(),
            west: bounds.getWest(), east: bounds.getEast()
          } : null;
          console.info('[GPX][viewport-diagnostic]', {
            sequence: applySequence,
            rendererId: this.offlineRenderer?.diagnosticInstanceId,
            track: track.name,
            sourceSegmentCount: sourceSegments.length,
            sourcePointCount,
            cachedChunkCount: chunkCache?.source === sourceSegments ? chunkCache.chunks.length : null,
            viewportChunkCount: viewportSegments.length,
            viewportPointCount,
            state: !chunkCache || chunkCache.source !== sourceSegments
              ? 'preparing'
              : sourcePointCount === 0
                ? 'no-source-geometry'
                : viewportSegments.length === 0 ? 'offscreen' : 'visible',
            viewportBounds
          });
        }
        const segments = viewportSegments.map(item => item.coordinates);
        const segmentColors = coloredMode
          ? viewportSegments.map(item => speedSegments[item.sourceSegmentIndex]?.color || track.color || this.gpxColor())
          : track.colorMode === 'track-based'
            ? viewportSegments.map(item => this.gpxTrackSegmentColor(track.path, item.sourceSegmentIndex)) : undefined;
        return { path: track.path, segments, segmentSourceIndices: coloredMode ? segments.map(() => -1) : viewportSegments.map(item => item.sourceSegmentIndex), segmentColors, color: track.colorMode === 'track-based' ? (trackBasedColorByPath.get(track.path) || this.gpxColor()) : (track.color || this.gpxColor()), lineStyle: track.lineStyle || 'solid', lineWidth: track.lineWidth || 4, showDirection: track.showDirection === true, directionStyle: track.directionStyle || 'classic', directionIntervalPx: track.directionIntervalPx ?? 120, directionArrowSizePx: track.directionArrowSizePx ?? (track.directionStyle?.startsWith('large-') ? 24 : 18), directionArrowOutlineWidthPx: track.directionArrowOutlineWidthPx ?? 2, trackShadowStrength: track.trackShadowStrength ?? 0, arrowShadowStrength: track.arrowShadowStrength ?? 0, trackOutlineStrength: track.trackOutlineStrength ?? 0 };
      }), this.gpxOpacity() / 100);
      this.offlineRenderer.setTrackHoverHandler((path, latitude, longitude, segmentIndex) => this.updateGpxHover(path, latitude, longitude, segmentIndex));
      return;
    }
}
}
