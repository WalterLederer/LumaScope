import { existsSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type { CacheManager } from '../cache-manager/cache-manager';
import type { ThumbManager } from '../thumb-manager/thumb-manager';

export const getFullSizeDerivative = async (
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
  const convertibleExtensions = new Set([ '.jxr', '.avif', '.heif', '.heic', '.exr', '.hdr', '.tif', '.tiff', '.dng', '.rw2', '.raw', '.jxl', '.png', '.ohsp' ]);
  if (derivativeExtensions.has(extension)) {
    // Converted files use a shared sibling folder named "jpg", matching the source basename.
    const convertedPath = join(dirname(dirname(fileName)), 'jpg', `${basename(fileName, extname(fileName))}.jpg`);
    if (existsSync(convertedPath) && ![ '.jxl', '.png' ].includes(extension)) {
      // A sibling JPG is a valid existing derivative even when it is SDR.
      // Do not require an Ultra HDR gain map to reuse the user's conversion.
      const adopted = await cacheManager.registerParallel(fileName, cacheTag, convertedPath);
      if (adopted) return adopted;
    } else {
      // HDR-capable PNG/JXL sources must pass through the full-size decoder so
      // their PQ/HLG data is preserved in the generated Ultra HDR derivative.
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


export const getFullSizeDerivativeTag = (fileName: string): string => {
  const extension = extname(fileName).toLowerCase();
  if (extension === '.ohsp') return 'ohsp-full-spectrum-v15';
  if (extension === '.dng') return 'dng-full-raw-v2';
  if (extension === '.rw2' || extension === '.raw') return 'camera-raw-full-v1';
  if (extension === '.tif' || extension === '.tiff') return `${extension.slice(1)}-full-hdr-v6`;
  if (extension === '.exr') return 'exr-full-uhdr-v2';
  return `${extension.slice(1)}-full-uhdr`;
};