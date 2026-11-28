import { DOCUMENT } from '@angular/common';
import { inject, Injectable } from '@angular/core';
import { createWorker } from 'tesseract.js';

@Injectable({ providedIn: 'root' })
export class OcrService {
  private readonly document = inject(DOCUMENT);
  private workerPromise: ReturnType<typeof createWorker> | null = null;

  private getWorker(): ReturnType<typeof createWorker> {
    if (!this.workerPromise) {
      const workerPath = new URL('assets/ocr/worker.min.js', this.document.baseURI).toString();
      const corePath = new URL('assets/ocr/core', this.document.baseURI).toString();
      const langPath = new URL('assets/ocr/lang', this.document.baseURI).toString();
      this.workerPromise = createWorker('deu+eng', 1, {
        workerPath, corePath, langPath,
        workerBlobURL: false, gzip: true, cacheMethod: 'none'
      }).catch((error: unknown) => {
        this.workerPromise = null;
        throw error;
      });
    }
    return this.workerPromise;
  }

  async recognizeImageUrl(url: string): Promise<string> {
    if (!url) throw new Error('No image source is available for OCR.');
    const image = new Image();
    image.src = url;
    try { await image.decode(); }
    catch { throw new Error('The selected image could not be decoded for OCR.'); }
    const result = await (await this.getWorker()).recognize(image);
    return result.data.text.trim();
  }

  async recognizeBlob(blob: Blob): Promise<string> {
    if (!(blob instanceof Blob) || blob.size === 0) throw new Error('The preview image is empty.');
    const result = await (await this.getWorker()).recognize(blob);
    return result.data.text.trim();
  }
}
