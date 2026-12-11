import { inject, Injectable } from '@angular/core';
import { updateSubject } from '@light-matter/ui';
import {
  AppConfigV1,
  AppConfigV1Gallery,
  AppConfigV1System,
  defaultThumbHeight,
  defaultThumbWidth,
  isAppConfig,
  SystemPathMapping
} from 'internal-api';
import { ReplaySubject } from 'rxjs';
import { FileSystem } from '../../../ipc/file-system';
import { ProcessManager } from '../../../ipc/process-manager';

// Some constants to be used across the application,
// but which should not be modified by the user.
const staticConfig = {
  imageZoom: {
    min: 1,
    max: 800,
    scroll: {
      minStep: 5,
      maxStep: 25,
      coefficient: 0.1
    }
  }
};

@Injectable({ providedIn: 'root' })
export class Configuration {
  private readonly fileSystem = inject(FileSystem);

  private readonly processManager = inject(ProcessManager);

  private readonly config$ = new ReplaySubject<AppConfigV1>(1);

  private _defaultConfig?: AppConfigV1;

  private _configPath?: string;

  private pendingPreferences: Partial<NonNullable<AppConfigV1['preferences']>> = {};

  private currentConfig?: AppConfigV1;

  private readonly persistenceDiagnostics = new Map<string, { section: string; count: number; keys: Set<string>; caller: string }>();

  private persistenceDiagnosticsTimer: ReturnType<typeof setInterval> | null = null;

  private recordPersistenceCall = (section: string, options: Record<string, unknown>): void => {
    const stack = new Error().stack?.split('\\n').slice(3, 7).join(' | ') ?? 'unknown';
    const key = section + '|' + stack;
    const current = this.persistenceDiagnostics.get(key);
    if (current) {
      current.count++;
      Object.keys(options).forEach(name => current.keys.add(name));
    } else {
      this.persistenceDiagnostics.set(key, {
        section,
        count: 1,
        keys: new Set(Object.keys(options)),
        caller: stack
      });
    }

    if (!this.persistenceDiagnosticsTimer) {
      this.persistenceDiagnosticsTimer = setInterval(() => {
        if (!this.persistenceDiagnostics.size) return;
        const summary = [...this.persistenceDiagnostics.values()].map(value => ({
          section: value.section,
          count: value.count,
          keys: [...value.keys],
          caller: value.caller
        }));
        this.persistenceDiagnostics.clear();
        console.warn('[Performance] Settings persistence call summary ' + JSON.stringify(summary));
      }, 5000);
    }
  };

  constructor() {
    // Keep the latest emitted configuration so cross-window updates can be
    // merged without replacing unrelated settings in this renderer.
    this.config$.subscribe(config => {
      this.currentConfig = config;
    });

    // The main process broadcasts preference changes to every other window.
    // Apply them locally, but do not persist or rebroadcast the received update.
    this.processManager.onAppSettingsChanged((section, values) => {
      if (section !== 'preferences' || !values || typeof values !== 'object' || Array.isArray(values)) {
        return;
      }

      const preferences = values as Partial<NonNullable<AppConfigV1['preferences']>>;
      this.pendingPreferences = { ...this.pendingPreferences, ...preferences };

      if (this.currentConfig) {
        const updatedConfig: AppConfigV1 = {
          ...this.currentConfig,
          preferences: { ...this.currentConfig.preferences, ...preferences }
        };
        this.config$.next(updatedConfig);
      }
    });

    this.init();
  }

  readonly config = () => this.config$.asObservable();

  readonly constants = () => staticConfig;

  readonly updateGalleryConfig = (options: Partial<AppConfigV1Gallery>) => {
    this.recordPersistenceCall('gallery', options);
    updateSubject(this.config$, config => {
      // Gallery updates replace only this section. Cloning the entire app config
      // on every selected-row change needlessly copies unrelated settings.
      return { ...config, gallery: { ...config.gallery, ...options } };
    })
      .subscribe();

    // Persist only the changed section through the main-process settings queue.
    // Never write a stale renderer snapshot over settings saved by other windows.
    this.processManager.setAppSettingsSection('gallery', options).catch(error => {
      console.error('[Configuration] Failed to save gallery settings:', error);
    });
  };

  readonly applyPreferencesConfig = (options: Partial<NonNullable<AppConfigV1['preferences']>>) => {
    this.pendingPreferences = { ...this.pendingPreferences, ...options };
    updateSubject(this.config$, config => {
      const result = structuredClone(config);
      result.preferences = { ...result.preferences, ...options };
      return result;
    }).subscribe();
  };

  readonly updatePreferencesConfig = (options: Partial<NonNullable<AppConfigV1['preferences']>>) => {
    this.recordPersistenceCall('preferences', options);
    this.applyPreferencesConfig(options);
    this.processManager.setAppSettingsSection('preferences', options).catch(error => {
      console.error('[Configuration] Failed to save preferences:', error);
    });
  };

  readonly updateSystemConfig = (options: Partial<AppConfigV1System>) => {
    this.recordPersistenceCall('system', options);
    updateSubject(this.config$, config => {
      const result = structuredClone(config);
      result.system = { ...result.system, ...options };
      return result;
    })
      .subscribe();

    this.processManager.setAppSettingsSection('system', options).catch(error => {
      console.error('[Configuration] Failed to save system settings:', error);
    });
  };

  private readonly init = async () => {
    const paths = await this.processManager.getSystemPaths();
    const defaultSettings = await this.processManager.getAppSettings();
    const defaultSystem = defaultSettings['system'] && typeof defaultSettings['system'] === 'object'
      ? defaultSettings['system'] as Partial<AppConfigV1System>
      : {};
    this._defaultConfig = this.defaultConfig(paths, defaultSystem);
    this._configPath = paths.appConfig;
    const existing = await this.fileSystem.readJson<AppConfigV1 | unknown>(this._configPath);

    if (!existing.success || !isAppConfig(existing.data)) {
      this.config$.next({
        ...this._defaultConfig,
        preferences: { ...this._defaultConfig.preferences, ...this.pendingPreferences }
      });
      return;
    }

    const storedPreferences = existing.data.preferences;
    this.config$.next({
      ...this._defaultConfig,
      ...existing.data,
      system: { ...this._defaultConfig.system, ...existing.data.system },
      preferences: {
        ...this._defaultConfig.preferences,
        ...storedPreferences,
        ...this.pendingPreferences
      }
    });
  };

  private readonly defaultConfig = (paths: SystemPathMapping, defaultSystem: Partial<AppConfigV1System> = {}): AppConfigV1 => {
    return {
      version: 1,
      gallery: {
        locations: [ paths.pictures ],
        dataSource: 'filesystem',
        autoSortFavorites: true,
        folderStatusColors: { unverified: '#999999', normal: '#e0b52f', cacheOnly: '#3697e8', empty: '#d9534f', noContent: '#000000' },
        thumbWidth: defaultThumbWidth,
        thumbHeight: defaultThumbHeight
      },
      system: {
        minimiseOnStart: false,
        theme: 'light',
        ...defaultSystem
      },
      preferences: {
        buttonStyle: 'blue',
        buttonColor: 'blue',
        zoomSliderColor: '#14b8a6',
        sliderColor: '#287fc4',
        themeColorSaturation: 100,
        themeTotalBrightness: 100,
        themeBackgroundBrightness: 100,
        disclosureStyle: 'classic',
        tabBarStyle: 'classic',
        galleryDetailDateProgressColor: '#d18b24',
        galleryDetailGpsDateProgressColor: '#287fc4',
        galleryDetailDimensionsProgressColor: '#16a085',
        galleryDetailSizeProgressColor: '#8e63ce',
        galleryDetailSelectedRowColor: '#d18b24',
        galleryDetailOddRowColor: '#ffffff',
        galleryDetailEvenRowColor: '#f5f5f5',
        galleryDetailFilteredRowColor: '#e8f1fb',
        galleryDetailAlternateRowColors: true,
        galleryDetailDateProgressEnabled: true,
        galleryDetailGpsDateProgressEnabled: true,
        galleryDetailDimensionsProgressEnabled: true,
        galleryDetailSizeProgressEnabled: true,
        galleryDetailProgressTransparency: 78
      }
    };
  };
}
