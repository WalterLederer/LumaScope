import { ApiResponse, ImageHistogram } from 'internal-api';
import { IpcMainInvokeEvent } from 'electron';
import { extname } from 'node:path';
import { IpcHandler } from '../app/decorators/ipc-handler';
import { Injector } from '../injector/injector';
import { getFullSizeDerivative } from '../protocol-handler/full-size-derivative';

const fullSizeConversionExtensions = new Set([
  '.jxr', '.avif', '.heif', '.heic', '.exr', '.hdr', '.tif', '.tiff', '.dng', '.rw2', '.raw', '.jxl', '.png', '.ohsp'
]);


export class Histogram {
  @IpcHandler({ name: 'Histogram.calculate' })
  readonly calculate = async (_: IpcMainInvokeEvent, fileName: string): Promise<ApiResponse<ImageHistogram>> => {
    try {
      const injector = Injector.getInstance();
      const cacheManager = injector.inject('CacheManager');
      const thumbManager = injector.inject('ThumbManager');
      const extension = extname(fileName).toLowerCase();
      let source = fileName;

      if (fullSizeConversionExtensions.has(extension)) {
        const derivative = await getFullSizeDerivative(fileName, cacheManager, thumbManager, 'histogram');
        if (derivative === null) {
          throw new Error(`Could not decode ${extension} image for histogram.`);
        }
        source = derivative;
      }

      const result = fullSizeConversionExtensions.has(extension) || ['.jpg', '.jpeg'].includes(extension)
        ? await injector.inject('HdrSourceManager').calculateHistogram(fileName).catch(async error => {
          if (['.jpg', '.jpeg'].includes(extension)) return thumbManager.histogram(source);
          throw error;
        })
        : await thumbManager.histogram(source);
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
