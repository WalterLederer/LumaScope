import { parentPort } from 'node:worker_threads';
import { readdir, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';

type FastDirectoryEntry = {
  name: string;
  parentPath: string;
  isDirectory: boolean;
  attributes: number;
  length: number;
  birthtimeMs: number;
  mtimeMs: number;
};
type FastReaddir = (directory: string, recursive: boolean) => Promise<Iterable<FastDirectoryEntry>>;
type WorkerRequest = {
  path: string;
  recursive: boolean;
  includeUnsupported: boolean;
  supportedExtensions: string[];
};
type WorkerFileInfo = {
  path: string;
  name: string;
  parent: string;
  isDirectory: false;
  ext: string;
  createdAt: number;
  size: number;
  modifiedAt: number;
};
type WorkerResult = {
  files: WorkerFileInfo[];
  directoriesRead: number;
  nativeDirectories: number;
  fallbackDirectories: number;
  fileEntries: number;
  enumerationMs: number;
  metadataMs: number;
  durationMs: number;
};

const port = parentPort;
if (!port) throw new Error('Directory enumerator worker has no parent port.');

const loadFastReaddir = (): FastReaddir | null => {
  if (process.platform !== 'win32') return null;
  try {
    // Resolve createRequire dynamically, matching Exif's native-module loader.
    // This avoids webpack trying to statically parse Node's module.createRequire call.
    const nodeModule = process.getBuiltinModule('node:module') as typeof import('node:module') | undefined;
    if (!nodeModule) throw new Error('Node.js module API is unavailable.');
    const requireFromDesktop = nodeModule.createRequire(join(__dirname, 'package.json'));
    const nativeModule = requireFromDesktop('node-windows-readdir-fast') as {
      readdirFast?: FastReaddir;
    };
    return typeof nativeModule.readdirFast === 'function' ? nativeModule.readdirFast : null;
  } catch (error) {
    console.warn('[FileSystem.readImages] Native directory enumerator unavailable in worker; using Node fallback:', error);
    return null;
  }
};

port.once('message', async (request: WorkerRequest) => {
  const startedAt = performance.now();
  const nativeReadDirectory = loadFastReaddir();
  const pendingDirectories = [request.path];
  const files: WorkerFileInfo[] = [];
  let directoriesRead = 0;
  let nativeDirectories = 0;
  let fallbackDirectories = 0;
  let enumerationMs = 0;
  let metadataMs = 0;

  try {
    while (pendingDirectories.length > 0) {
      const currentDirectory = pendingDirectories.pop()!;
      const directoryStartedAt = performance.now();
      let entries: Iterable<FastDirectoryEntry> | import('node:fs').Dirent[];
      let usedNative = false;

      if (nativeReadDirectory) {
        try {
          entries = await nativeReadDirectory(currentDirectory, false);
          usedNative = true;
          nativeDirectories++;
        } catch (nativeError) {
          console.warn('[FileSystem.readImages] Native enumeration failed; using Node fallback for directory:', {
            directory: currentDirectory,
            error: nativeError instanceof Error ? nativeError.message : String(nativeError)
          });
          entries = await readdir(currentDirectory, { withFileTypes: true });
          fallbackDirectories++;
        }
      } else {
        entries = await readdir(currentDirectory, { withFileTypes: true });
        fallbackDirectories++;
      }

      directoriesRead++;
      enumerationMs += performance.now() - directoryStartedAt;

      for (const entry of entries) {
        const name = entry.name;
        if (usedNative) {
          const nativeEntry = entry as FastDirectoryEntry;
          // Do not follow junctions, symbolic links or other Windows reparse points.
          if ((nativeEntry.attributes & 0x400) !== 0) continue;
          if (nativeEntry.isDirectory) {
            if (request.recursive && !['.cache', '.thumbnails'].includes(name.toLowerCase())) {
              pendingDirectories.push(join(currentDirectory, name));
            }
            continue;
          }
          if (!Number.isSafeInteger(nativeEntry.length) || nativeEntry.length < 0
            || !Number.isFinite(nativeEntry.mtimeMs) || nativeEntry.mtimeMs < 0) continue;
          const extension = extname(name).toLowerCase().replace('.', '');
          if (!request.includeUnsupported && !request.supportedExtensions.includes(extension)) continue;
          const filePath = join(currentDirectory, name);
          files.push({
            path: filePath, name, parent: currentDirectory, isDirectory: false,
            ext: extname(name), createdAt: nativeEntry.birthtimeMs,
            size: nativeEntry.length, modifiedAt: nativeEntry.mtimeMs
          });
          continue;
        }

        const dirent = entry as import('node:fs').Dirent;
        if (dirent.isSymbolicLink()) continue;
        if (dirent.isDirectory()) {
          if (request.recursive && !['.cache', '.thumbnails'].includes(name.toLowerCase())) {
            pendingDirectories.push(join(currentDirectory, name));
          }
          continue;
        }
        if (!dirent.isFile()) continue;
        const extension = extname(name).toLowerCase().replace('.', '');
        if (!request.includeUnsupported && !request.supportedExtensions.includes(extension)) continue;

        const filePath = join(currentDirectory, name);
        const metadataStartedAt = performance.now();
        const stats = await stat(filePath);
        metadataMs += performance.now() - metadataStartedAt;
        if (!stats.isFile()) continue;
        files.push({
          path: filePath, name, parent: currentDirectory, isDirectory: false,
          ext: extname(name), createdAt: stats.birthtimeMs,
          size: Number(stats.size), modifiedAt: stats.mtimeMs
        });
      }
    }

    const result: WorkerResult = {
      files, directoriesRead, nativeDirectories, fallbackDirectories,
      fileEntries: files.length, enumerationMs, metadataMs,
      durationMs: performance.now() - startedAt
    };
    port!.postMessage({ success: true, result });
  } catch (error) {
    port!.postMessage({
      success: false,
      error: error instanceof Error ? error.message : String(error)
    });
  }
});
