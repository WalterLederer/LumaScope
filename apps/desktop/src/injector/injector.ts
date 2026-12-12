import { CacheManager } from '../cache-manager/cache-manager';
import { Dialogs } from '../dialogs/dialogs';
import { Exif } from '../exif/exif';
import { FileSystem } from '../file-system/file-system';
import { Histogram } from '../histogram/histogram';
import { ProcessManager } from '../process-manager/process-manager';
import { OfflineMapManager } from '../offline-map/offline-map-manager';
import { OsmAndManager } from '../osmand/osmand-manager';
import { OsmAndAtlasManager } from '../osmand/osmand-atlas-manager';
import { MapsforgeManager } from '../mapsforge/mapsforge-manager';
import { GarminImgManager } from '../garmin-img/garmin-img-manager';
import { ValhallaManager } from '../valhalla/valhalla-manager';
import { ThumbManager } from '../thumb-manager/thumb-manager';
import { HdrSourceManager } from '../thumb-manager/hdr-source-manager';

/**
 * Basic dependency injector. Don't have time to investigate DI solutions for Node/Electron.
 */
export class Injector {
  private static instance: Injector;

  private readonly dependencies = {
    Dialogs: new Dialogs(),
    Exif: new Exif(),
    FileSystem: new FileSystem(),
    ProcessManager: new ProcessManager(),
    CacheManager: new CacheManager(),
    ThumbManager: new ThumbManager(),
    HdrSourceManager: new HdrSourceManager(),
    Histogram: new Histogram(),
    OfflineMapManager: new OfflineMapManager(),
    OsmAndManager: new OsmAndManager(),
    OsmAndAtlasManager: new OsmAndAtlasManager(),
    MapsforgeManager: new MapsforgeManager(),
    GarminImgManager: new GarminImgManager(),
    ValhallaManager: new ValhallaManager()
  } as const;

  private constructor() {
    this.dependencies.CacheManager.setOfflineReverseGeocoder(
      (latitude, longitude, locale) =>
        this.dependencies.OsmAndAtlasManager.reverseGeocode(undefined, latitude, longitude, locale)
    );
  }

  readonly inject = <T extends keyof typeof this.dependencies>(dependency: T): (typeof this.dependencies)[T] =>
    this.dependencies[dependency];

  static getInstance() {
    if (!Injector.instance) {
      Injector.instance = new Injector();
    }

    return Injector.instance;
  }
}
