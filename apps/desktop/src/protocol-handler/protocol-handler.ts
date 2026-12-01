import { appPaths } from 'internal-api';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { open as openFile, rm } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import * as url from 'node:url';
import { gunzipSync } from 'node:zlib';
import { Injector } from '../injector/injector';
import type { CacheManager } from '../cache-manager/cache-manager';
import type { ThumbManager } from '../thumb-manager/thumb-manager';

const MIME_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jpe': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jxl': 'image/jxl',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.heif': 'image/heif',
  '.heic': 'image/heic',
  '.exr': 'image/x-exr',
  '.hdr': 'image/vnd.radiance',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4'
};

export const getMimeType = (filePath: string): string => {
  const ext = extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
};

export const streamFile = (filePath: string, request?: GlobalRequest): GlobalResponse => {
  if (!existsSync(filePath)) return notFound();

  try {
    const stats = statSync(filePath);
    if (!stats.isFile()) return notFound();
    const mimeType = getMimeType(filePath);
    const isVideo = extname(filePath).toLowerCase() === '.mp4';
    const rangeHeader = request?.headers.get('range');
    if (isVideo) {
      console.info('[VideoPreview][Protocol] request', {
        method: request?.method ?? 'GET',
        file: basename(filePath),
        size: stats.size,
        range: rangeHeader ?? null
      });
    }
    const rangeMatch = rangeHeader?.match(/^bytes=(\d*)-(\d*)$/);
    let start = 0;
    let end = Math.max(0, stats.size - 1);
    let status = 200;
    if (rangeHeader) {
      if (!rangeMatch || stats.size === 0) {
        if (isVideo) console.warn('[VideoPreview][Protocol] response', { file: basename(filePath), status: 416, contentRange: `bytes */${stats.size}` });
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${stats.size}`, 'Accept-Ranges': 'bytes' } });
      }
      const [, startText, endText] = rangeMatch;
      if (!startText && !endText) {
        if (isVideo) console.warn('[VideoPreview][Protocol] response', { file: basename(filePath), status: 416, contentRange: `bytes */${stats.size}` });
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${stats.size}`, 'Accept-Ranges': 'bytes' } });
      }
      if (!startText) {
        const suffixLength = Number(endText);
        if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
          return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${stats.size}`, 'Accept-Ranges': 'bytes' } });
        }
        start = Math.max(0, stats.size - suffixLength);
      } else {
        start = Number(startText);
        end = endText ? Math.min(Number(endText), stats.size - 1) : stats.size - 1;
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= stats.size || end < start) {
        if (isVideo) console.warn('[VideoPreview][Protocol] response', { file: basename(filePath), status: 416, contentRange: `bytes */${stats.size}` });
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${stats.size}`, 'Accept-Ranges': 'bytes' } });
      }
      status = 206;
    }

    const nodeStream = createReadStream(filePath, status === 206 || rangeHeader ? { start, end } : undefined);
    if (isVideo) {
      const expectedBytes = status === 206 ? end - start + 1 : stats.size;
      const logStreamState = (event: string, error?: Error): void => {
        console.info('[VideoPreview][Stream]', {
          event,
          file: basename(filePath),
          expectedBytes,
          bytesRead: nodeStream.bytesRead,
          readableEnded: nodeStream.readableEnded,
          destroyed: nodeStream.destroyed,
          error: error ? { name: error.name, message: error.message, code: (error as NodeJS.ErrnoException).code ?? null } : null
        });
      };
      nodeStream.once('end', () => logStreamState('end'));
      nodeStream.once('close', () => logStreamState('close'));
      nodeStream.once('error', error => logStreamState('error', error));
      request?.signal.addEventListener('abort', () => logStreamState('request-abort'), { once: true });
    }
    const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream;
    const headers: Record<string, string> = {
      'Content-Type': mimeType,
      'Content-Length': String(status === 206 ? end - start + 1 : stats.size),
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*'
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${stats.size}`;
    if (isVideo) {
      console.info('[VideoPreview][Protocol] response', {
        file: basename(filePath),
        status,
        contentLength: headers['Content-Length'],
        contentRange: headers['Content-Range'] ?? null
      });
    }
    return new Response(webStream, { status, headers });
  } catch (err) {
    console.error(`[protocolHandler] Failed to stream file ${filePath}:`, err);
    return notFound();
  }
};


/**
 * MP4 files use a native Web ReadableStream instead of bridging a Node stream
 * through Readable.toWeb(). Each range request owns an independent file handle
 * and reads from explicit absolute offsets.
 */
const streamVideoFile = async (filePath: string, request?: GlobalRequest): Promise<GlobalResponse> => {
  if (!existsSync(filePath)) return notFound();

  let fileHandle: Awaited<ReturnType<typeof openFile>> | null = null;
  try {
    const stats = statSync(filePath);
    if (!stats.isFile()) return notFound();

    const rangeHeader = request?.headers.get('range');
    const rangeMatch = rangeHeader?.match(/^bytes=(\\d*)-(\\d*)$/);
    let start = 0;
    let end = Math.max(0, stats.size - 1);
    let status = 200;

    if (rangeHeader) {
      if (!rangeMatch || stats.size === 0) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${stats.size}`, 'Accept-Ranges': 'bytes' }
        });
      }

      const [, startText, endText] = rangeMatch;
      if (!startText && !endText) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${stats.size}`, 'Accept-Ranges': 'bytes' }
        });
      }

      if (!startText) {
        const suffixLength = Number(endText);
        if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
          return new Response(null, {
            status: 416,
            headers: { 'Content-Range': `bytes */${stats.size}`, 'Accept-Ranges': 'bytes' }
          });
        }
        start = Math.max(0, stats.size - suffixLength);
      } else {
        start = Number(startText);
        end = endText ? Math.min(Number(endText), stats.size - 1) : stats.size - 1;
      }

      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
        || start < 0 || start >= stats.size || end < start) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${stats.size}`, 'Accept-Ranges': 'bytes' }
        });
      }
      status = 206;
    }

    const contentLength = status === 206 ? end - start + 1 : stats.size;
    const headers: Record<string, string> = {
      'Content-Type': 'video/mp4',
      'Content-Length': String(contentLength),
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*'
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${stats.size}`;

    console.info('[VideoPreview][FileStream] response', {
      file: basename(filePath),
      method: request?.method ?? 'GET',
      range: rangeHeader ?? null,
      status,
      contentLength,
      contentRange: headers['Content-Range'] ?? null
    });

    if (request?.method === 'HEAD' || contentLength === 0) {
      return new Response(null, { status, headers });
    }

    fileHandle = await openFile(filePath, 'r');
    const handle = fileHandle;
    const expectedBytes = contentLength;
    const chunkSize = 128 * 1024;
    let position = start;
    let bytesSent = 0;
    let closed = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    const closeFile = async (event: string, detail?: unknown): Promise<void> => {
      if (closed) return;
      closed = true;
      request?.signal.removeEventListener('abort', onAbort);
      await handle.close().catch(error => {
        console.warn('[VideoPreview][FileStream] close failed', {
          file: basename(filePath),
          message: error instanceof Error ? error.message : String(error)
        });
      });
      console.info('[VideoPreview][FileStream]', {
        event,
        file: basename(filePath),
        expectedBytes,
        bytesSent,
        remainingBytes: Math.max(0, expectedBytes - bytesSent),
        detail: detail instanceof Error
          ? { name: detail.name, message: detail.message, code: (detail as NodeJS.ErrnoException).code ?? null }
          : detail ?? null
      });
    };

    const onAbort = (): void => {
      void closeFile('request-abort');
      try {
        streamController?.error(new DOMException('The request was aborted.', 'AbortError'));
      } catch {
        // The stream may already have been canceled or closed by Chromium.
      }
    };

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        request?.signal.addEventListener('abort', onAbort, { once: true });
        if (request?.signal.aborted) onAbort();
      },
      async pull(controller) {
        if (closed) return;
        try {
          const remaining = end - position + 1;
          if (remaining <= 0) {
            await closeFile('end');
            controller.close();
            return;
          }

          const buffer = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
          const result = await handle.read(buffer, 0, buffer.length, position);
          if (result.bytesRead <= 0) {
            throw new Error(`Unexpected end of file at byte offset ${position}.`);
          }

          position += result.bytesRead;
          bytesSent += result.bytesRead;
          controller.enqueue(new Uint8Array(buffer.buffer, buffer.byteOffset, result.bytesRead));

          if (position > end) {
            await closeFile('end');
            controller.close();
          }
        } catch (error) {
          await closeFile('read-error', error);
          controller.error(error);
        }
      },
      async cancel(reason) {
        await closeFile('cancel', reason instanceof Error
          ? { name: reason.name, message: reason.message }
          : reason === undefined ? null : String(reason));
      }
    });

    return new Response(body, { status, headers });
  } catch (error) {
    await fileHandle?.close().catch(() => undefined);
    console.error('[VideoPreview][FileStream] open failed', {
      file: basename(filePath),
      message: error instanceof Error ? error.message : String(error)
    });
    return notFound();
  }
};

const fullSizeCacheStatus = new Map<string, boolean>();
let offlineProtocolRequestCount = 0;

export const protocolHandler = async (request: GlobalRequest): Promise<GlobalResponse> => {
  const parsed = new url.URL(request.url);

  // Tile URLs include zoom/x/y after the route prefix; match the prefix, not only the bare path.
  if (parsed.pathname.startsWith(`${appPaths.offlineTiles}/`)) {
    if (offlineProtocolRequestCount < 20) {
      const mapName = parsed.searchParams.get('map')?.split(/[\\/]/).pop() || 'default';
      console.info(`[OfflineMap] request ${request.method} ${parsed.pathname} map=${mapName}`);
      offlineProtocolRequestCount++;
    }
    return offlineTile(parsed.pathname, parsed.searchParams.get('map'));
  }

  switch (parsed.pathname) {
    case appPaths.thumbs:
      return await thumb(parsed.searchParams, request.signal);

    case appPaths.raw:
      return await raw(parsed.searchParams, request.signal, request);

    case appPaths.histogram:
      return await histogram(parsed.searchParams, request.signal);

    case appPaths.conversionTime:
      return await conversionTime(parsed.searchParams);

    default:
      return notFound();
  }
};

const offlineTile = (pathname: string, mapId: string | null): GlobalResponse => {
  const match = pathname.match(/^\/offline-tiles\/(\d+)\/(\d+)\/(\d+)$/);
  if (!match) return notFound();

  const [ , zText, xText, yText ] = match;
  const z = Number(zText), x = Number(xText), y = Number(yText);
  if (![z, x, y].every(Number.isSafeInteger) || z < 0 || z > 22) return notFound();

  try {
    const tile = Injector.getInstance().inject('OfflineMapManager').getTile(z, x, y, mapId);
    if (!tile) return notFound();

    // MBTiles stores gzip-compressed PBF. Custom Electron protocols do not
    // consistently apply HTTP Content-Encoding decompression in Chromium's
    // worker fetch pipeline, so send the decompressed protobuf payload.
    const vectorTile = gunzipSync(Buffer.from(tile));
    return new Response(new Uint8Array(vectorTile), {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.mapbox-vector-tile',
        'Cache-Control': 'public, max-age=86400, immutable',
        'Access-Control-Allow-Origin': '*'
      }
    });
  } catch (error) {
    console.error('[protocolHandler] Failed to read offline map tile:', error);
    return new Response('Offline map tile read failed.', { status: 500 });
  }
};

const conversionTime = async (params: URLSearchParams): Promise<GlobalResponse> => {
  const fileName = params.get('image');
  if (fileName === null) return notFound();

  try {
    const thumbManager = Injector.getInstance().inject('ThumbManager');
    const durationMs = thumbManager.fullSizeConversionDuration(fileName);
    const fromCache = fullSizeCacheStatus.get(resolve(fileName)) ?? null;
    return new Response(JSON.stringify({ durationMs, fromCache }), {
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }
    });
  } catch (error) {
    console.error('[protocolHandler] Failed to read conversion timing:', error);
    return new Response(JSON.stringify({ durationMs: null }), {
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }
    });
  }
};

const getFullSizeDerivative = async (
  fileName: string,
  cacheTag: string,
  cacheManager: CacheManager,
  thumbManager: ThumbManager,
  requestKind: 'preview' | 'histogram' | 'raw'
): Promise<string | null> => {
  const extension = extname(fileName).toLowerCase();
  if (extension === '.dng') {
    console.info(`[ThumbnailCache] DNG fullsize request kind=${requestKind} tag=${cacheTag} file=${basename(fileName)}`);
  }
  const derivativeExtensions = new Set([ '.jxr', '.avif', '.heif', '.heic', '.exr', '.hdr', '.tif', '.tiff', '.dng', '.rw2', '.raw', '.jxl', '.png' ]);
  const convertibleExtensions = new Set([ '.jxr', '.avif', '.heif', '.heic', '.exr', '.hdr', '.tif', '.tiff', '.dng', '.rw2', '.raw', '.ohsp' ]);
  if (derivativeExtensions.has(extension)) {
    // Converted files use a shared sibling folder named "jpg", matching the source basename.
    const convertedPath = join(dirname(dirname(fileName)), 'jpg', `${basename(fileName, extname(fileName))}.jpg`);
    if (existsSync(convertedPath)) {
      // A sibling JPG is a valid existing derivative even when it is SDR.
      // Do not require an Ultra HDR gain map to reuse the user's conversion.
      const adopted = await cacheManager.registerParallel(fileName, cacheTag, convertedPath);
      if (adopted) return adopted;
    } else {
      cacheManager.forgetParallel(fileName, cacheTag);
    }
  }

  if (!convertibleExtensions.has(extension)) {
    return null;
  }

  let conversionError: string | null = null;
  const result = await cacheManager.get(
    fileName,
    cacheTag,
    async target => {
      const generated = await thumbManager.generateWithMetadata(fileName, target, 0, 0);
      if (!generated.success) {
        conversionError = generated.error ?? 'The image decoder failed without returning an error message.';
        return false;
      }
      return true;
    },
    '.jpg'
  );

  if (result === null) {
    throw new Error(conversionError ?? `The full-size conversion could not be created for ${basename(fileName)}. Check the source file and cache folder.`);
  }

  return result;
};

const histogram = async (params: URLSearchParams, signal?: AbortSignal): Promise<GlobalResponse> => {
  const fileName = params.get('image');

  if (fileName === null || signal?.aborted) {
    return notFound();
  }

  try {
    const extension = extname(fileName).toLowerCase();
    let source = fileName;

    if ([ '.jxr', '.avif', '.heif', '.heic', '.exr', '.hdr', '.tif', '.tiff', '.dng', '.rw2', '.raw', '.jxl', '.png', '.ohsp' ].includes(extension)) {
      const injector = Injector.getInstance();
      const cacheManager = injector.inject('CacheManager');
      const thumbManager = injector.inject('ThumbManager');
      const isTiff = [ '.tif', '.tiff' ].includes(extension);
      const tag = extension === '.ohsp' ? 'ohsp-full-spectrum-v15' : ['.dng', '.rw2', '.raw'].includes(extension) ? (extension === '.dng' ? 'dng-full-raw-v2' : 'camera-raw-full-v1') : `${extension.slice(1)}-full-${isTiff ? 'hdr-v6' : extension === '.exr' ? 'uhdr-v2' : 'uhdr'}`;
      const result = await getFullSizeDerivative(fileName, tag, cacheManager, thumbManager, 'histogram');

      if (signal?.aborted) {
        return notFound();
      }
      if (result === null && ![ '.jxl', '.png' ].includes(extension)) {
        throw new Error(`Could not decode ${extension} image for histogram.`);
      }
      if (result !== null) source = result;
    }

    const result = await Injector.getInstance().inject('ThumbManager').histogram(source);
    if (result === null) {
      throw new Error('Histogram worker returned no image data.');
    }

    return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
  } catch (error) {
    console.error('[protocolHandler] Failed to calculate image histogram:', error);
    const message = error instanceof Error ? error.message : String(error);
    return new Response(message, { status: 500, headers: { 'Content-Type': 'text/plain' } });
  }
};

const isExistingSidecarThumbnail = (fileName: string): boolean =>
  basename(dirname(fileName)).toLowerCase() === '.cache'
  && /_thumb\\.jpe?g$/i.test(basename(fileName));

const chromiumNativeThumbnailExtensions = new Set([
  '.jpg', '.jpeg', '.jpe', '.png', '.gif', '.webp', '.bmp', '.svg', '.avif'
]);
const chromiumNativeThumbnailMaxDimension = 1024;

const canStreamOriginalThumbnail = async (
  fileName: string,
  thumbManager: ThumbManager
): Promise<boolean> => {
  if (!chromiumNativeThumbnailExtensions.has(extname(fileName).toLowerCase())) return false;
  try {
    const dimensions = await thumbManager.getImageDimensions(fileName);
    return dimensions !== null
      && dimensions.width > 0
      && dimensions.height > 0
      && Math.max(dimensions.width, dimensions.height) <= chromiumNativeThumbnailMaxDimension;
  } catch {
    return false;
  }
};

const thumb = async (params: URLSearchParams, signal?: AbortSignal): Promise<GlobalResponse> => {
  const fileName = params.get('image');
  const width = Number(params.get('width'));
  const height = Number(params.get('height'));

  if (fileName === null || signal?.aborted) {
    return notFound();
  }

  // A sidecar thumbnail is already the smallest cached representation.
  // Reuse the exact file as-is and keep it outside the photo cache database.
  if (isExistingSidecarThumbnail(fileName)) {
    if (params.get('status') === '1') {
      return new Response(JSON.stringify({ cached: existsSync(fileName) }), {
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        }
      });
    }

    // This request already points to a generated sidecar JPEG. Its source path
    // is not available here, so source dimensions are persisted by the request
    // that generated or selected the original image.
    return streamFile(fileName);
  }

  try {
    const isOhsp = extname(fileName).toLowerCase() === '.ohsp';
    const injector = Injector.getInstance();
    const cacheManager = injector.inject('CacheManager');
    const thumbManager = injector.inject('ThumbManager');
    const persistMissingPhotoDimensions = async (): Promise<void> => {
      const record = await cacheManager.getPhotoDimensions(undefined as never, fileName);
      const storedWidth = Number(record?.width);
      const storedHeight = Number(record?.height);
      if (Number.isSafeInteger(storedWidth) && storedWidth > 0
        && Number.isSafeInteger(storedHeight) && storedHeight > 0) return;
      // Read dimensions from container metadata first. In particular, decoding a
      // DNG through LibRaw just to obtain width/height performs a full RAW
      // development and allocates a large RGB16 buffer, even though the
      // thumbnail request may already have decoded a reduced preview.
      const exifResult = await injector.inject('Exif').read(undefined as never, fileName);
      const exifTags = exifResult.success
        ? exifResult.data as unknown as Record<string, unknown>
        : null;
      const parseDimension = (value: unknown): number | null => {
        if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
        if (typeof value !== 'string') return null;
        const parsed = Number(value.trim().replace(/,/g, ''));
        return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
      };
      const widthFromMetadata = parseDimension(
        exifTags?.ImageWidth ?? exifTags?.ExifImageWidth ?? exifTags?.PixelXDimension
      );
      const heightFromMetadata = parseDimension(
        exifTags?.ImageHeight ?? exifTags?.ExifImageHeight ?? exifTags?.PixelYDimension
      );
      // Keep the decoder fallback for formats/files whose container metadata
      // does not expose usable dimensions.
      const dimensions = widthFromMetadata !== null && heightFromMetadata !== null
        ? { width: widthFromMetadata, height: heightFromMetadata }
        : await thumbManager.getImageDimensions(fileName, true);
      if (dimensions && dimensions.width > 0 && dimensions.height > 0) {
        await cacheManager.updatePhotoDimensions(undefined as never, fileName, Math.trunc(dimensions.width), Math.trunc(dimensions.height));
      }
    };

    // A failed decoder attempt is remembered for this exact source revision.
    // Avoid retrying the same unsupported/corrupt image on every gallery scan.
    if (await cacheManager.hasThumbnailFailure(fileName)) {
      if (params.get('status') === '1') {
        return new Response(JSON.stringify({ cached: true, failed: true }), {
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store'
          }
        });
      }
      return notFound();
    }

    // OHSP has one canonical Ultra HDR derivative. Gallery previews stream the
    // same full-size JPEG instead of creating a second, reduced thumbnail file.
    if (isOhsp) {
      const cacheTag = 'ohsp-full-spectrum-v15';
      if (params.get('status') === '1') {
        let cached = false;
        const cacheEntry = cacheManager.exists(fileName, cacheTag);
        if (cacheEntry && typeof cacheEntry['target_path'] === 'string') {
          try {
            const sourceStats = statSync(fileName);
            const targetStats = statSync(cacheEntry['target_path']);
            cached = targetStats.isFile()
              && cacheEntry['source_size'] === sourceStats.size
              && cacheEntry['updated_at'] === sourceStats.mtimeMs;
          } catch {
            cached = false;
          }
        }
        return new Response(JSON.stringify({ cached }), {
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store'
          }
        });
      }
      await cacheManager.clearThumbnailCache(fileName);
      const fullSizePath = await getFullSizeDerivative(fileName, cacheTag, cacheManager, thumbManager, 'preview');
      return fullSizePath ? streamFile(fullSizePath) : notFound();
    }

    const isJxr = extname(fileName).toLowerCase() === '.jxr';
    const isAvif = extname(fileName).toLowerCase() === '.avif';
    const isHeif = [ '.heif', '.heic' ].includes(extname(fileName).toLowerCase());
    const isExr = extname(fileName).toLowerCase() === '.exr';
    const isRadiance = extname(fileName).toLowerCase() === '.hdr';
    const isTiff = [ '.tif', '.tiff' ].includes(extname(fileName).toLowerCase());
    const useSidecar = cacheManager.usesSidecarStorage(fileName);
    const tag = useSidecar
      ? 'sidecar-thumbnail-v2'
      : `${width}x${height}${isJxr ? '-jxr-uhdr' : isAvif ? '-avif' : isHeif ? '-heif' : isExr ? '-exr-uhdr-v2' : isRadiance ? '-radiance-hdr' : isTiff ? '-tiff-hdr-v6' : ''}`;

    // Lightweight preflight used by the gallery to distinguish cache reads from generation.
    if (params.get('status') === '1') {
      let cached = false;
      let missReason: string | null = null;
      const cacheEntry = cacheManager.exists(fileName, tag);
      if (cacheEntry && typeof cacheEntry['target_path'] === 'string') {
        try {
          const sourceStats = statSync(fileName);
          if (cacheEntry['source_size'] !== sourceStats.size || cacheEntry['updated_at'] !== sourceStats.mtimeMs) {
            missReason = 'source_file_changed';
          } else if (!existsSync(cacheEntry['target_path'])) {
            missReason = 'sidecar_file_missing';
          } else {
            const targetStats = statSync(cacheEntry['target_path']);
            cached = targetStats.isFile();
            if (!cached) missReason = 'sidecar_file_invalid';
          }
        } catch {
          missReason = existsSync(fileName) ? 'source_or_sidecar_stat_failed' : 'source_file_missing';
          cached = false;
        }
      } else {
        const diagnostics = cacheManager.getThumbnailCacheDiagnostics(fileName, tag);
        missReason = diagnostics.reason;
        if (extname(fileName).toLowerCase() === '.dng') {
          console.warn('[ThumbnailCache] DNG cache miss', {
            file: basename(fileName),
            reason: diagnostics.reason,
            cacheId: diagnostics.cacheId,
            storedVersion: diagnostics.storedVersion,
            expectedVersion: diagnostics.expectedVersion,
            targetPath: diagnostics.targetPath
          });
        }
      }

      if (cacheEntry && !cached && extname(fileName).toLowerCase() === '.dng') {
        console.warn('[ThumbnailCache] DNG cache miss', {
          file: basename(fileName),
          reason: missReason,
          sourceSize: (() => { try { return statSync(fileName).size; } catch { return null; } })(),
          cachedSourceSize: cacheEntry['source_size'],
          targetPath: cacheEntry['target_path']
        });
      }

      return new Response(JSON.stringify({ cached, ...(missReason ? { reason: missReason } : {}) }), {
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        }
      });
    }

    // Only the actual image request needs to inspect source dimensions to decide
    // whether Chromium can stream the original file directly. Keeping that
    // decoder probe out of the status-only request prevents an 8-second
    // preflight timeout while many thumbnails are being requested together.
    if (!isOhsp && await canStreamOriginalThumbnail(fileName, thumbManager)) {
      if (signal?.aborted) return notFound();
      await persistMissingPhotoDimensions().catch(error =>
        console.warn('[Thumbnail] Could not persist source dimensions:', fileName, error)
      );
      return streamFile(fileName);
    }

    const result = await cacheManager.get(
      fileName,
      tag,
      async target => {
        if (signal?.aborted) {
          return false;
        }

        const generated = await thumbManager.generateWithMetadata(
          fileName,
          target,
          useSidecar ? 512 : width,
          useSidecar ? 512 : height,
          signal,
          useSidecar
        );
        if (!generated.success) {
          await rm(target, { force: true }).catch(() => undefined);
          if (!signal?.aborted && generated.error && isPermanentThumbnailDecodeFailure(generated.error)) {
            await cacheManager.markThumbnailFailure(fileName);
          }
          return false;
        }
        cacheManager.clearThumbnailFailure(fileName);
        if (extname(fileName).toLowerCase() !== '.ohsp') {
          // GPS persistence is independent of HDR detection. Even if a worker
          // cannot classify the dynamic range, a successful thumbnail decode
          // must still enrich the drive-local photo database with EXIF/XMP GPS.
          const gps = await injector.inject('Exif').readPhotoMetadata(fileName);
          const isHdr = generated.isHdr ?? Number((await cacheManager.getPhotoDatabaseRecord(undefined as never, fileName))?.is_hdr) === 1;
          await cacheManager.updatePhotoMetadata(fileName, isHdr, gps);
        }
        return true;
      },
      useSidecar || isJxr || isAvif || isHeif || isExr || isRadiance || isTiff ? '.jpg' : undefined
    );

    if (signal?.aborted) {
      return notFound();
    }

    await persistMissingPhotoDimensions().catch(error =>
      console.warn('[Thumbnail] Could not persist source dimensions:', fileName, error)
    );

    if ((isJxr || isAvif || isHeif || isExr || isRadiance || isTiff) && result === null) {
      return notFound();
    }

    const filePath = result === null ? fileName : result;
    return streamFile(filePath);
  } catch (_error) {
    console.error(_error);
    return notFound();
  }
};

const raw = async (params: URLSearchParams, signal?: AbortSignal, request?: GlobalRequest): Promise<GlobalResponse> => {
  const fileName = params.get('image');

  if (fileName === null) {
    return notFound();
  }

  try {
    if (extname(fileName).toLowerCase() === '.mp4') {
      return await streamVideoFile(fileName, request);
    }

    if ([ '.jxr', '.avif', '.heif', '.heic', '.exr', '.hdr', '.tif', '.tiff', '.dng', '.rw2', '.raw', '.ohsp' ].includes(extname(fileName).toLowerCase())) {
      const injector = Injector.getInstance();
      const cacheManager = injector.inject('CacheManager');
      const thumbManager = injector.inject('ThumbManager');
      const extension = extname(fileName).toLowerCase();
      const cacheTag = extension === '.ohsp' ? 'ohsp-full-spectrum-v15' : ['.dng', '.rw2', '.raw'].includes(extension) ? (extension === '.dng' ? 'dng-full-raw-v2' : 'camera-raw-full-v1') : `${extension.slice(1)}${[ '.tif', '.tiff' ].includes(extension) ? '-full-hdr-v6' : extension === '.exr' ? '-full-uhdr-v2' : '-full-uhdr'}`;
      const cacheEntry = cacheManager.exists(fileName, cacheTag);
      let wasCacheHit = false;
      if (cacheEntry && typeof cacheEntry['target_path'] === 'string' && existsSync(cacheEntry['target_path'])) {
        try {
          const sourceStats = statSync(fileName);
          wasCacheHit = cacheEntry['source_size'] === sourceStats.size
            && cacheEntry['updated_at'] === sourceStats.mtimeMs;
        } catch {
          wasCacheHit = false;
        }
      }

      const result = await getFullSizeDerivative(fileName, cacheTag, cacheManager, thumbManager, 'raw');
      if (result !== null) {
        const adoptedConversion = cacheManager.exists(fileName, cacheTag)?.['storage_type_id'] === 3;
        fullSizeCacheStatus.set(resolve(fileName), wasCacheHit || adoptedConversion);
      }

      if (signal?.aborted) return notFound();
      if (result === null) {
        return [ '.jxl', '.png' ].includes(extension) ? streamFile(fileName) : notFound();
      }

      const response = streamFile(result, request);
      response.headers.set('Cache-Control', 'no-store');
      return response;
    }

    return streamFile(fileName, request);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[protocolHandler] Full-size image request failed for ${fileName}:`, error);
    return new Response(message, {
      status: 500,
      headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }
    });
  }
};

const isPermanentThumbnailDecodeFailure = (error: string): boolean =>
  /not a known file format|no loader for|unsupported (?:image|file|format)|invalid image format/i.test(error);

const notFound = () => new Response('Not found', { status: 404 });
