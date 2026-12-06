import { parentPort, threadId } from 'node:worker_threads';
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
type DirectoryProbeStatus = 'normal' | 'cacheOnly' | 'empty' | 'noContent';
type DirectoryProbeRequest = { mode: 'directoryProbe'; paths: string[] };
type DirectoryWorkerRequest = (WorkerRequest | DirectoryProbeRequest) & { requestId: number };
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

const probeDirectoryContents = async (directoryPath: string): Promise<DirectoryProbeStatus> => {
  // A single asynchronous readdir call is substantially cheaper than issuing
  // one asynchronous Dir.read operation per entry. It also lets us distinguish
  // folders containing files from folders that are truly empty.
  const entries = await readdir(directoryPath, { withFileTypes: true });
  let hasCacheDirectory = false;
  let hasOtherEntry = false;

  for (const entry of entries) {
    if (entry.isDirectory()) {
      const normalizedName = entry.name.toLocaleLowerCase();
      if (normalizedName === '.cache' || normalizedName === '.thumbnails') {
        hasCacheDirectory = true;
      } else {
        return 'normal';
      }
    } else {
      hasOtherEntry = true;
    }
  }

  if (hasCacheDirectory) return 'cacheOnly';
  return hasOtherEntry ? 'empty' : 'noContent';
};

const probeDirectories = async (paths: string[]): Promise<Array<DirectoryProbeStatus | null>> =>
  Promise.all(paths.map(async path => {
    const startedAt = performance.now();
    try {
      const status = await probeDirectoryContents(path);
      console.info('[FileSystem.directoryProbe] DONE', JSON.stringify({
        path,
        status,
        durationMs: Number((performance.now() - startedAt).toFixed(1))
      }));
      return status;
    } catch (error) {
      console.warn('[FileSystem.hasDirectoriesEntries] Directory probe failed:', {
        path,
        durationMs: Number((performance.now() - startedAt).toFixed(1)),
        error: error instanceof Error ? error.message : String(error)
      });
      return null;
    }
  }));

let fastReaddirLoaded = false;
let cachedFastReaddir: FastReaddir | null = null;

const loadFastReaddir = (): FastReaddir | null => {
  if (fastReaddirLoaded) return cachedFastReaddir;
  fastReaddirLoaded = true;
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
    cachedFastReaddir = typeof nativeModule.readdirFast === 'function' ? nativeModule.readdirFast : null;
    return cachedFastReaddir;
  } catch (error) {
    console.warn('[FileSystem.readImages] Native directory enumerator unavailable in worker; using Node fallback:', error);
    return null;
  }
};

const handleRequest = async (request: DirectoryWorkerRequest): Promise<void> => {
  if (!('path' in request)) {
    try {
      const data = await probeDirectories(request.paths);
      port!.postMessage({ requestId: request.requestId, success: true, data });
    } catch (error) {
      port!.postMessage({ requestId: request.requestId, success: false, error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  const startedAt = performance.now();
  const nativeReadDirectory = loadFastReaddir();
  const pendingDirectories = [request.path];
  const files: WorkerFileInfo[] = [];
  const supportedExtensions = new Set(request.supportedExtensions.map(value => value.toLowerCase().replace(/\./, '')));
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
          // Match the native enumerator's Windows attributes and avoid following reparse points.
          const attributes = Number(nativeEntry.attributes ?? 0);
          if ((attributes & 0x400) !== 0) continue;
          if (nativeEntry.isDirectory || (attributes & 0x10) !== 0) {
            if (request.recursive && !['.cache', '.thumbnails'].includes(name.toLowerCase())) {
              pendingDirectories.push(join(currentDirectory, name));
            }
            continue;
          }
          const extension = extname(name).toLowerCase().replace(/\./, '');
          if (!request.includeUnsupported && !supportedExtensions.has(extension)) continue;
          const filePath = join(currentDirectory, name);
          let size = Number(nativeEntry.length);
          let createdAt = Number(nativeEntry.birthtimeMs);
          let modifiedAt = Number(nativeEntry.mtimeMs);
          // Never silently discard a file when a native metadata field is missing
          // or represented differently by a package build. Stat only that entry
          // as a compatibility fallback; the normal fast path remains stat-free.
          if (!Number.isSafeInteger(size) || size < 0
            || !Number.isFinite(createdAt) || createdAt < 0
            || !Number.isFinite(modifiedAt) || modifiedAt < 0) {
            const metadataStartedAt = performance.now();
            try {
              const stats = await stat(filePath);
              metadataMs += performance.now() - metadataStartedAt;
              if (!stats.isFile()) continue;
              size = Number(stats.size);
              createdAt = stats.birthtimeMs;
              modifiedAt = stats.mtimeMs;
            } catch {
              metadataMs += performance.now() - metadataStartedAt;
              continue;
            }
          }
          files.push({
            path: filePath, name, parent: currentDirectory, isDirectory: false,
            ext: extname(name), createdAt, size, modifiedAt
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
        const extension = extname(name).toLowerCase().replace(/\./, '');
        if (!request.includeUnsupported && !supportedExtensions.has(extension)) continue;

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
    port!.postMessage({ requestId: request.requestId, success: true, result });
  } catch (error) {
    port!.postMessage({
      requestId: request.requestId,
      success: false,
      error: error instanceof Error ? error.message : String(error)
    });
  }
};

// Keep the worker alive and reuse its native bindings for subsequent requests.
port.on('message', (request: DirectoryWorkerRequest) => {
  void handleRequest(request);
});
