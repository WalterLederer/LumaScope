import { ApiResponse, ImageHistogram } from 'internal-api';
import { IpcMainInvokeEvent } from 'electron';
import { extname } from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { IpcHandler } from '../app/decorators/ipc-handler';
import { Injector } from '../injector/injector';
import { getFullSizeDerivative } from '../protocol-handler/full-size-derivative';

const requiresConversion = new Set([ '.jxr', '.avif', '.heif', '.heic', '.exr', '.hdr', '.tif', '.tiff' ]);
const cameraRawFullSizeTags: Record<string, string> = {
  '.dng': 'dng-full-raw-v2',
  '.rw2': 'camera-raw-full-v1',
  '.raw': 'camera-raw-full-v1'
};

export class Histogram {
  @IpcHandler({ name: 'Histogram.calculate' })
  readonly calculate = async (_: IpcMainInvokeEvent, fileName: string): Promise<ApiResponse<ImageHistogram>> => {
    try {
      const injector = Injector.getInstance();
      const cacheManager = injector.inject('CacheManager');
      const thumbManager = injector.inject('ThumbManager');
      const extension = extname(fileName).toLowerCase();
      let source = fileName;

      const cameraRawTag = cameraRawFullSizeTags[extension];
      if (cameraRawTag) {
        // Histogram calculation must reuse the already-created full-size image.
        // Never decode the camera RAW or create a separate histogram derivative here.
        const cached = cacheManager.exists(fileName, cameraRawTag);
        const targetPath = cached?.['target_path'];
        if (typeof targetPath !== 'string' || !existsSync(targetPath)) {
          throw new Error('The full-size image is not available in the cache yet. Open the image first.');
        }
        const sourceStats = statSync(fileName);
        const targetStats = statSync(targetPath);
        if (!targetStats.isFile()
          || Number(cached?.['source_size']) !== sourceStats.size
          || Number(cached?.['updated_at']) !== sourceStats.mtimeMs) {
          throw new Error('The cached full-size image is outdated. Open the image again before calculating its histogram.');
        }
        source = targetPath;
      } else if (requiresConversion.has(extension) || extension === '.jxl' || extension === '.png') {
        const isTiff = extension === '.tif' || extension === '.tiff';
        const tag = `${extension.slice(1)}-full-${isTiff ? 'hdr-v6' : extension === '.exr' ? 'uhdr-v2' : 'uhdr'}`;
        const result = await getFullSizeDerivative(fileName, tag, cacheManager, thumbManager, 'histogram');

        if (result === null) {
          throw new Error(`Could not decode ${extension} image for histogram.`);
        }

        source = result;
      }

      const result = await thumbManager.histogram(source);
      if (result === null) {
        throw new Error('Histogram worker returned no image data.');
      }

      return { success: true, data: result };
    } catch (error) {
      return {
        success: false,
        errorMessage: error instanceof Error ? error.message : String(error)
      };
    }
  };
}
