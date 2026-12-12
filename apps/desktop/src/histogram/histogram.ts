import { ApiResponse, ImageHistogram } from 'internal-api';
import { IpcMainInvokeEvent } from 'electron';
import { extname } from 'node:path';
import { IpcHandler } from '../app/decorators/ipc-handler';
import { Injector } from '../injector/injector';
import { getFullSizeDerivative } from '../protocol-handler/full-size-derivative';

const fullSizeConversionExtensions = new Set([
  '.jxr', '.avif', '.heif', '.heic', '.exr', '.hdr', '.tif', '.tiff', '.dng', '.rw2', '.raw', '.jxl', '.png'
]);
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

      if (fullSizeConversionExtensions.has(extension)) {
        const isTiff = extension === '.tif' || extension === '.tiff';
        const tag = cameraRawFullSizeTags[extension]
          ?? `${extension.slice(1)}-full-${isTiff ? 'hdr-v6' : extension === '.exr' ? 'uhdr-v2' : 'uhdr'}`;
        const derivative = await getFullSizeDerivative(fileName, tag, cacheManager, thumbManager, 'histogram');
        if (derivative === null) {
          throw new Error(`Could not decode ${extension} image for histogram.`);
        }
        source = derivative;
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
