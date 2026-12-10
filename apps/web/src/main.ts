import { bootstrapApplication } from '@angular/platform-browser';
import { setPackagedMode } from 'internal-api';
import { formatNumber, setNumberLocale } from './ui/utils/format-number';
import { App } from './app/app';
import { appConfig } from './app/app.config';

const startupTimingStartedAt = performance.now();
const logStartupTiming = (phase: string): void => {
  console.warn('[StartupTiming]', phase, { elapsedMs: Math.round(performance.now() - startupTimingStartedAt) });
};

logStartupTiming('Renderer entry reached; requesting ProcessManager.isPackaged');

// Capture renderer failures before Angular and the router start bootstrapping.
window.addEventListener('error', event => {
  console.error('[RendererGlobalError] Uncaught error', {
    message: event.message,
    filename: event.filename,
    line: event.lineno,
    column: event.colno,
    stack: event.error instanceof Error ? event.error.stack : undefined
  });
});
window.addEventListener('unhandledrejection', event => {
  const reason = event.reason;
  console.error('[RendererGlobalError] Unhandled promise rejection', reason instanceof Error ? reason.stack ?? reason.message : reason);
});


Promise.all([
  window.desktop.ProcessManager.isPackaged(),
  window.desktop.ProcessManager.getSystemLocale().catch(error => {
    console.warn('[NumberFormat] Could not read system locale; using renderer language.', error);
    return navigator.language || 'en-US';
  })
]).then(([isPackaged, systemLocale]) => {
    console.warn('[Startup] ProcessManager.isPackaged resolved', isPackaged);
    setNumberLocale(systemLocale);
    const numberParts = new Intl.NumberFormat(systemLocale).formatToParts(1234567.89);
    console.info('[NumberFormat] Renderer locale initialized:', {
      systemLocale,
      decimal: numberParts.find(part => part.type === 'decimal')?.value ?? null,
      group: numberParts.find(part => part.type === 'group')?.value ?? null,
      rendererDefaultLocale: new Intl.NumberFormat().resolvedOptions().locale,
      systemLocaleSample: new Intl.NumberFormat(systemLocale).format(357434),
      sharedFormatterSample: formatNumber(357434)
    });
    logStartupTiming('ProcessManager.isPackaged resolved');
    setPackagedMode(isPackaged);
    console.warn('[Startup] Loading startup theme and application settings');

    // Apply the saved theme before Angular starts rendering. The HTML already
    // paints Light Mode immediately; this early read switches to Dark Mode
    // before the first application window is shown when Dark Mode was saved.
    const startupTheme = window.desktop.ProcessManager.getSystemPaths()
      .then(paths => window.desktop.FileSystem.readJson<Record<string, unknown>>(paths.appConfig))
      .then(result => {
        const system = result.success && result.data && typeof result.data === 'object'
          ? (result.data as Record<string, unknown>)['system'] : undefined;
        const theme = system && typeof system === 'object'
          ? (system as Record<string, unknown>)['theme'] : undefined;
        const selectedTheme = theme === 'dark' ? 'dark' : 'light';
        document.documentElement.dataset['theme'] = selectedTheme;
        document.documentElement.style.colorScheme = selectedTheme;
      })
      .catch(error => console.warn('[Startup] Could not read saved startup theme; using Light Mode.', error));

    return Promise.all([window.desktop.ProcessManager.getAppSettings(), startupTheme]).then(async ([settings]) => {
      logStartupTiming('Startup theme and application settings loaded');
      const mapWindow = settings['mapWindow'] && typeof settings['mapWindow'] === 'object'
        ? { ...(settings['mapWindow'] as Record<string, unknown>) } : {};
      const preferences = settings['preferences'] && typeof settings['preferences'] === 'object'
        ? { ...(settings['preferences'] as Record<string, unknown>) } : {};
      const mapPrefix = 'mapWindow.';
      const values = new Map<string, string>();

      // Initialize the in-memory Storage facade exclusively from current JSON settings.
      for (const [key, value] of Object.entries(mapWindow)) {
        if (value !== null && value !== undefined) values.set(mapPrefix + key, String(value));
      }
      for (const [key, value] of Object.entries(preferences)) {
        if (value !== null && value !== undefined) values.set(key, String(value));
      }

      const persistValue = (key: string, value: string | null): void => {
        if (key.startsWith(mapPrefix)) {
          void window.desktop.ProcessManager.setAppSettingsSection('mapWindow', {
            [key.slice(mapPrefix.length)]: value
          }).catch(error => console.error('[Settings] Could not save map-window preference:', key, error));
        } else {
          void window.desktop.ProcessManager.setAppSettingsSection('preferences', {
            [key]: value
          }).catch(error => console.error('[Settings] Could not save preference:', key, error));
        }
      };

      // Keep the Storage API for current UI components, backed only by memory
      // and the central JSON settings file.
      const memoryStorage: Storage = {
        get length(): number { return values.size; },
        clear(): void {
          const keys = [...values.keys()];
          values.clear();
          for (const key of keys) persistValue(key, null);
        },
        getItem(key: string): string | null {
          return values.get(String(key)) ?? null;
        },
        key(index: number): string | null {
          return [...values.keys()][index] ?? null;
        },
        removeItem(key: string): void {
          const normalizedKey = String(key);
          values.delete(normalizedKey);
          persistValue(normalizedKey, null);
        },
        setItem(key: string, value: string): void {
          const normalizedKey = String(key);
          const normalizedValue = String(value);
          values.set(normalizedKey, normalizedValue);
          persistValue(normalizedKey, normalizedValue);
        }
      };

      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        enumerable: true,
        value: memoryStorage
      });

      console.warn('[Startup] Starting Angular bootstrap');
      logStartupTiming('Angular bootstrap starting');
      return bootstrapApplication(App, appConfig);
    })
      .then(() => {
        console.warn('[Startup] Angular bootstrap completed');
        logStartupTiming('Angular bootstrap completed');
      })
      .catch(err => console.error('[Startup] Angular bootstrap failed', err));
  })
  .catch(err => console.error('[Startup] ProcessManager startup initialization failed', err));
