import { Desktop } from './lib/desktop';

export * from './lib/desktop';
export * from './lib/flags';
export * from './lib/fs';
export * from './lib/path';
export * from './models/app-config';

declare global {
  interface Window {
    desktop: Desktop;
  }
}
export * from './lib/reverse-geocoding';

export * from './lib/date-time';
