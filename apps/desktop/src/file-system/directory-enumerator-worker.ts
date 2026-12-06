import { parentPort, threadId } from 'node:worker_threads';
import { readdir, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import koffi from 'koffi';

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
type DirectoryProbeStatus = 'normal' | 'cacheOnly' | 'empty';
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

type NativeHandle = number | bigint;

type NativeDirectoryProbeApi = {
  fileTimeType: ReturnType<typeof koffi.struct>;
  findDataType: ReturnType<typeof koffi.struct>;
  findFirst: (pattern: string, infoLevel: number, data: Record<string, unknown>, searchOperation: number, filter: null, flags: number) => NativeHandle;
  findNext: (handle: NativeHandle, data: Record<string, unknown>) => number;
  findClose: (handle: NativeHandle) => number;
  getLastError: () => number;
};

let cachedNativeDirectoryProbe: NativeDirectoryProbeApi | null = null;

const getNativeDirectoryProbe = (): NativeDirectoryProbeApi => {
  if (cachedNativeDirectoryProbe) return cachedNativeDirectoryProbe;

  const kernel32 = koffi.load('kernel32.dll');
  const fileTimeTypeName = 'LumaScopeProbeFileTime_' + threadId;
  const findDataTypeName = 'LumaScopeProbeFindDataW_' + threadId;
  const FileTime = koffi.struct(fileTimeTypeName, {
    low: 'uint32_t',
    high: 'uint32_t'
  });
  const FindData = koffi.struct(findDataTypeName, {
    attributes: 'uint32_t',
    creationTime: FileTime,
    lastAccessTime: FileTime,
    lastWriteTime: FileTime,
    fileSizeHigh: 'uint32_t',
    fileSizeLow: 'uint32_t',
    reserved0: 'uint32_t',
    reserved1: 'uint32_t',
    fileName: koffi.array('char16_t', 260, 'String'),
    alternateFileName: koffi.array('char16_t', 14, 'String')
  });

  cachedNativeDirectoryProbe = {
    fileTimeType: FileTime,
    findDataType: FindData,
    findFirst: kernel32.func(`uintptr_t __stdcall FindFirstFileExW(const char16_t *fileName, int32_t infoLevel, _Out_ ${findDataTypeName} *findData, int32_t searchOperation, void *searchFilter, uint32_t flags)`),
    findNext: kernel32.func(`int32_t __stdcall FindNextFileW(uintptr_t findHandle, _Out_ ${findDataTypeName} *findData)`),
    findClose: kernel32.func('int32_t __stdcall FindClose(uintptr_t findHandle)'),
    getLastError: kernel32.func('uint32_t __stdcall GetLastError()')
  };
  return cachedNativeDirectoryProbe;
};

const createFindData = (): Record<string, unknown> => ({
  attributes: 0,
  creationTime: { low: 0, high: 0 },
  lastAccessTime: { low: 0, high: 0 },
  lastWriteTime: { low: 0, high: 0 },
  fileSizeHigh: 0,
  fileSizeLow: 0,
  reserved0: 0,
  reserved1: 0,
  fileName: '',
  alternateFileName: ''
});

const probeDirectoryForSubdirectories = (directory: string): DirectoryProbeStatus => {
  const api = getNativeDirectoryProbe();
  const findData = createFindData();
  const rawPattern = join(directory, '*');
  // Use the Win32 extended-length namespace so long photo paths remain valid.
  const pattern = rawPattern.startsWith('\\\\?\\')
    ? rawPattern
    : rawPattern.startsWith('\\\\')
      ? '\\\\?\\UNC\\' + rawPattern.slice(2)
      : '\\\\?\\' + rawPattern;

  // FindExSearchLimitToDirectories lets Windows skip ordinary files. It is
  // advisory on some filesystems, so the returned attributes are still checked.
  let handle = api.findFirst(pattern, 1, findData, 1, null, 0);
  let invalidHandle = handle === 0 || handle === -1 || handle === -1n || handle === 0xffffffffffffffffn;
  if (invalidHandle) {
    const error = Number(api.getLastError());
    // Some filesystems reject the directory-only hint. Retry with name matching
    // and retain the explicit directory-attribute check below.
    if (error === 87 || error === 50) {
      handle = api.findFirst(pattern, 1, findData, 0, null, 0);
      invalidHandle = handle === 0 || handle === -1 || handle === -1n || handle === 0xffffffffffffffffn;
    } else if (error === 2 || error === 18) {
      return 'empty';
    } else {
      throw new Error('FindFirstFileExW failed with Windows error ' + error + '.');
    }
  }
  if (invalidHandle) {
    const error = Number(api.getLastError());
    if (error === 2 || error === 18) return 'empty';
    throw new Error('FindFirstFileExW failed with Windows error ' + error + '.');
  }

  let hasCacheDirectory = false;
  try {
    do {
      const name = String(findData.fileName ?? '');
      const attributes = Number(findData.attributes ?? 0);
      if ((attributes & 0x10) !== 0 && name !== '.' && name !== '..') {
        const normalizedName = name.toLocaleLowerCase();
        if (normalizedName === '.cache' || normalizedName === '.thumbnails') {
          hasCacheDirectory = true;
        } else {
          return 'normal';
        }
      }
    } while (Number(api.findNext(handle, findData)) !== 0);

    const error = Number(api.getLastError());
    if (error !== 18) {
      throw new Error('FindNextFileW failed with Windows error ' + error + '.');
    }
    return hasCacheDirectory ? 'cacheOnly' : 'empty';
  } finally {
    api.findClose(handle);
  }
};

const probeDirectories = async (paths: string[]): Promise<Array<DirectoryProbeStatus | null>> => {
  if (process.platform === 'win32') {
    return paths.map(path => {
      try {
        return probeDirectoryForSubdirectories(path);
      } catch (error) {
        console.warn('[FileSystem.hasDirectoriesEntries] Directory probe failed:', {
          path, error: error instanceof Error ? error.message : String(error)
        });
        return null;
      }
    });
  }
  return Promise.all(paths.map(async path => {
    try {
      const entries = await readdir(path, { withFileTypes: true });
      const directories = entries.filter(entry => entry.isDirectory());
      if (directories.some(entry => !['.cache', '.thumbnails'].includes(entry.name.toLocaleLowerCase()))) return 'normal';
      return directories.length > 0 ? 'cacheOnly' : 'empty';
    } catch {
      return null;
    }
  }));
};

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
