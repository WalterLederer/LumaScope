import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, effect, inject, input, signal, viewChild, viewChildren } from '@angular/core';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';

@Component({
  selector: 'app-pdf-preview',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="pdf-preview">
      <div class="pdf-toolbar">
        <div class="pdf-page-navigation">
          <button type="button" (click)="goToPage(currentPage() - 1)" [disabled]="currentPage() <= 1" title="Previous page" aria-label="Previous page">‹</button>
          <input type="number" min="1" [max]="totalPages()" [value]="currentPage()" (change)="onPageInput($event)" aria-label="Current page" />
          <span>/ {{ totalPages() }}</span>
          <button type="button" (click)="goToPage(currentPage() + 1)" [disabled]="currentPage() >= totalPages()" title="Next page" aria-label="Next page">›</button>
        </div>
        <div class="pdf-view-controls">
          <button type="button" (click)="changeZoom(-0.1)" [disabled]="zoom() <= 0.5" title="Zoom out" aria-label="Zoom out">−</button>
          <span>{{ Math.round(zoom() * 100) }}%</span>
          <button type="button" (click)="changeZoom(0.1)" [disabled]="zoom() >= 2.5" title="Zoom in" aria-label="Zoom in">+</button>
          <button type="button" (click)="rotate(-90)" title="Rotate counterclockwise" aria-label="Rotate counterclockwise">↶</button>
          <button type="button" (click)="rotate(90)" title="Rotate clockwise" aria-label="Rotate clockwise">↷</button>
        </div>
      </div>
      <div class="pdf-scroll-container" #scrollContainer>
        @for (page of pages(); track page) {
          <div class="pdf-page" #pageHost [attr.data-page-number]="page">
            <span class="pdf-page-placeholder">Page {{ page }}</span>
          </div>
        }
      </div>
      @if (loading()) {
        <div class="pdf-message">Loading PDF…</div>
      } @else if (error()) {
        <div class="pdf-message error" role="alert">{{ error() }}</div>
      }
    </div>
  `,
  styles: [`
    :host { display: flex; flex: 1 1 auto; min-width: 0; min-height: 0; width: 100%; height: 100%; }
    .pdf-preview { position: relative; display: flex; flex: 1 1 auto; flex-direction: column; min-width: 0; min-height: 0; width: 100%; height: 100%; color: var(--color-content-primary-high, #222); }
    .pdf-toolbar { display: flex; flex: 0 0 auto; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 8px; border-bottom: 1px solid var(--color-border-default, #8885); background: var(--color-surface-default-low, #eee); }
    .pdf-page-navigation, .pdf-view-controls { display: inline-flex; align-items: center; gap: 5px; }
    .pdf-toolbar button { min-width: 28px; height: 26px; border: 1px solid var(--color-border-default, #8886); border-radius: 4px; background: var(--color-surface-default-high, #fff); color: inherit; cursor: pointer; }
    .pdf-toolbar button:disabled { opacity: .4; cursor: default; }
    .pdf-toolbar input { width: 48px; height: 25px; box-sizing: border-box; text-align: center; border: 1px solid var(--color-border-default, #8886); border-radius: 4px; background: var(--color-surface-default-high, #fff); color: inherit; }
    .pdf-view-controls span, .pdf-page-navigation span { min-width: 34px; text-align: center; font-size: 11px; font-variant-numeric: tabular-nums; }
    .pdf-scroll-container { display: flex; flex: 1 1 auto; flex-direction: column; align-items: center; gap: 14px; min-height: 0; overflow: auto; padding: 14px; background: #59636d; }
    .pdf-page { position: relative; display: flex; flex: 0 0 auto; justify-content: center; align-items: flex-start; min-width: 180px; min-height: 240px; width: 100%; aspect-ratio: 0.707; }
    .pdf-page-placeholder { padding: 12px; color: #777; font-size: 11px; }
    .pdf-page canvas { display: block; max-width: 100%; height: auto; background: white; box-shadow: 0 2px 8px #0005; }
    .pdf-message { position: absolute; inset: 34px 0 0; z-index: 3; display: flex; align-items: center; justify-content: center; padding: 16px; text-align: center; background: var(--color-surface-default, #fff); }
    .pdf-message.error { color: #c33; }
    .pdf-page { position: relative; }
    .pdf-page canvas { position: relative; z-index: 0; }
    /* PDF.js 6.5.438 text-layer layout (based on its text_layer_builder.css).
       The font-height and scale variables are required for selectable spans
       to occupy the same coordinates as the rendered canvas. */
    :host ::ng-deep .pdf-page .textLayer {
      position: absolute;
      top: 0;
      left: 50%;
      z-index: 1;
      overflow: hidden;
      opacity: 1;
      line-height: 1;
      letter-spacing: normal;
      word-spacing: normal;
      text-align: initial;
      text-size-adjust: none;
      forced-color-adjust: none;
      transform: translateX(-50%);
      transform-origin: 0 0;
      pointer-events: auto;
      user-select: text;
      -webkit-user-select: text;
      --min-font-size: 1;
      --text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
      --min-font-size-inv: calc(1 / var(--min-font-size));
    }
    :host ::ng-deep .pdf-page .textLayer > :not(.markedContent),
    :host ::ng-deep .pdf-page .textLayer .markedContent span:not(.markedContent) {
      z-index: 1;
      --font-height: 0;
      font-size: calc(var(--text-scale-factor) * var(--font-height));
      --scale-x: 1;
      --rotate: 0deg;
      transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));
    }
    :host ::ng-deep .pdf-page .textLayer span,
    :host ::ng-deep .pdf-page .textLayer br {
      position: absolute;
      color: transparent;
      white-space: pre;
      cursor: text;
      user-select: text;
      -webkit-user-select: text;
      transform-origin: 0% 0%;
    }
    :host ::ng-deep .pdf-page .textLayer .markedContent { display: contents; }
    :host ::ng-deep .pdf-page .textLayer .endOfContent {
      display: block;
      position: absolute;
      inset: 100% 0 0;
      z-index: 0;
      cursor: default;
      user-select: none;
      -webkit-user-select: none;
    }
    :host ::ng-deep .pdf-page .textLayer.selecting .endOfContent { top: 0; }
    :host ::ng-deep .pdf-page .textLayer ::selection {
      background: rgba(0, 0, 255, 0.25);
      color: transparent;
    }
    :host ::ng-deep .pdf-page .textLayer br::selection { background: transparent; }
  `]
})
export class PdfPreviewComponent {
  readonly src = input.required<string>();
  readonly pages = signal<number[]>([]);
  readonly totalPages = signal(0);
  readonly currentPage = signal(1);
  readonly zoom = signal(1);
  readonly rotation = signal(0);
  readonly loading = signal(false);
  readonly error = signal('');
  protected readonly Math = Math;

  private readonly scrollContainer = viewChild<ElementRef<HTMLDivElement>>('scrollContainer');
  private readonly pageHosts = viewChildren<ElementRef<HTMLDivElement>>('pageHost');
  private readonly destroyRef = inject(DestroyRef);
  private pdfDocument: PDFDocumentProxy | null = null;
  private pdfjsModule: typeof import('pdfjs-dist') | null = null;
  private loadingTask: PDFDocumentLoadingTask | null = null;
  private observer: IntersectionObserver | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private readonly renderTasks = new Map<number, RenderTask>();
  private readonly pendingPages = new Map<number, number>();
  private readonly renderedPages = new Set<number>();
  private readonly textLayerEndDivs = new Map<HTMLDivElement, HTMLDivElement>();
  private selectionListenersBound = false;
  private pointerSelecting = false;
  private renderGeneration = 0;
  private renderRequestId = 0;

  constructor() {
    effect(onCleanup => {
      const source = this.src();
      if (!source) return;
      let active = true;
      this.loading.set(true);
      this.error.set('');
      this.pages.set([]);
      this.totalPages.set(0);
      this.currentPage.set(1);
      void import('pdfjs-dist').then(pdfjs => {
        if (!active) return null;
        // Resolve bundled assets against the actual renderer document URL. A leading
        // slash resolves to the drive root under Electron's packaged file:// URL.
        const pdfjsAssets = new URL('assets/pdfjs/', document.baseURI).href;
        this.pdfjsModule = pdfjs;
        pdfjs.GlobalWorkerOptions.workerSrc = `${pdfjsAssets}pdf.worker.mjs`;
        this.loadingTask = pdfjs.getDocument({
          url: source,
          cMapUrl: `${pdfjsAssets}cmaps/`,
          cMapPacked: true,
          standardFontDataUrl: `${pdfjsAssets}standard_fonts/`,
          wasmUrl: `${pdfjsAssets}wasm/`
        });
        return this.loadingTask.promise;
      }).then(document => {
        if (!active || !document) return;
        this.pdfDocument = document;
        this.totalPages.set(document.numPages);
        this.pages.set(Array.from({ length: document.numPages }, (_, index) => index + 1));
      }).catch(error => {
        if (active) this.error.set(error instanceof Error ? error.message : String(error));
      }).finally(() => {
        if (active) this.loading.set(false);
      });
      onCleanup(() => {
        active = false;
        this.cancelRendering();
        const loadingTask = this.loadingTask;
        this.loadingTask = null;
        this.pdfDocument = null;
        this.pdfjsModule = null;
        if (loadingTask) void loadingTask.destroy();
      });
    });

    effect(() => {
      const container = this.scrollContainer()?.nativeElement;
      if (!container || this.observer) return;
      this.observer = new IntersectionObserver(entries => {
        const rootBounds = container.getBoundingClientRect();
        let nearestPage: { page: number; distance: number } | null = null;
        for (const entry of entries) {
          const host = entry.target as HTMLDivElement;
          const pageNumber = Number(host.dataset['pageNumber']);
          if (entry.isIntersecting) void this.renderPage(host, pageNumber);
          else this.releasePage(host, pageNumber);
          if (entry.boundingClientRect.bottom > rootBounds.top && entry.boundingClientRect.top < rootBounds.bottom) {
            const distance = Math.abs((entry.boundingClientRect.top + entry.boundingClientRect.bottom) / 2 - (rootBounds.top + rootBounds.bottom) / 2);
            if (!nearestPage || distance < nearestPage.distance) nearestPage = { page: pageNumber, distance };
          }
        }
        if (nearestPage) this.currentPage.set(nearestPage.page);
      }, { root: container, rootMargin: '700px 0px', threshold: 0.01 });
      for (const host of this.pageHosts()) this.observer.observe(host.nativeElement);
      this.resizeObserver = new ResizeObserver(() => { this.cancelRendering(); this.renderVisiblePages(); });
      this.resizeObserver.observe(container);
    });

    effect(() => {
      const hosts = this.pageHosts();
      const observer = this.observer;
      if (!observer) return;
      for (const host of hosts) observer.observe(host.nativeElement);
    });

    effect(() => {
      this.zoom();
      this.rotation();
      this.cancelRendering();
      if (this.pdfDocument) this.renderVisiblePages();
    });

    this.destroyRef.onDestroy(() => {
      this.observer?.disconnect();
      this.resizeObserver?.disconnect();
      this.cancelRendering();
    });
  }

  protected readonly changeZoom = (delta: number): void => {
    this.zoom.set(Math.max(0.5, Math.min(2.5, Math.round((this.zoom() + delta) * 10) / 10)));
  };

  protected readonly rotate = (delta: number): void => {
    this.rotation.set((this.rotation() + delta + 360) % 360);
  };

  protected readonly onPageInput = (event: Event): void => {
    const value = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(value)) this.goToPage(value);
  };

  protected readonly goToPage = (page: number): void => {
    const target = Math.max(1, Math.min(this.totalPages(), Math.round(page)));
    const host = this.pageHosts().find(item => Number(item.nativeElement.dataset['pageNumber']) === target)?.nativeElement;
    if (host) {
      this.currentPage.set(target);
      host.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  private readonly renderVisiblePages = (): void => {
    const container = this.scrollContainer()?.nativeElement;
    if (!container) return;
    const bounds = container.getBoundingClientRect();
    for (const item of this.pageHosts()) {
      const host = item.nativeElement;
      const rect = host.getBoundingClientRect();
      if (rect.bottom >= bounds.top - 700 && rect.top <= bounds.bottom + 700) {
        void this.renderPage(host, Number(host.dataset['pageNumber']));
      }
    }
  };

  private readonly renderPage = async (host: HTMLDivElement, pageNumber: number): Promise<void> => {
    const document = this.pdfDocument;
    if (!document || !Number.isSafeInteger(pageNumber) || pageNumber < 1 || pageNumber > document.numPages) return;
    const generation = this.renderGeneration;
    if (this.renderedPages.has(pageNumber) || this.pendingPages.has(pageNumber) || this.renderTasks.has(pageNumber)) return;
    const requestId = ++this.renderRequestId;
    this.pendingPages.set(pageNumber, requestId);
    try {
      const page = await document.getPage(pageNumber);
      if (generation !== this.renderGeneration || document !== this.pdfDocument || this.pendingPages.get(pageNumber) !== requestId) return;
      const baseViewport = page.getViewport({ scale: 1, rotation: this.rotation() });
      const containerWidth = Math.max(180, (this.scrollContainer()?.nativeElement.clientWidth ?? 600) - 48);
      const scale = Math.min(2.5, containerWidth / baseViewport.width) * this.zoom();
      const viewport = page.getViewport({ scale, rotation: this.rotation() });
      const pixelRatio = Math.min(2, window.devicePixelRatio || 1);
      const canvas = host.ownerDocument.createElement('canvas');
      canvas.width = Math.ceil(viewport.width * pixelRatio);
      canvas.height = Math.ceil(viewport.height * pixelRatio);
      canvas.style.width = `${Math.ceil(viewport.width)}px`;
      canvas.style.height = `${Math.ceil(viewport.height)}px`;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Canvas 2D rendering is unavailable.');
      const textLayerDiv = host.ownerDocument.createElement('div');
      textLayerDiv.className = 'textLayer';
      textLayerDiv.style.width = `${Math.ceil(viewport.width)}px`;
      textLayerDiv.style.height = `${Math.ceil(viewport.height)}px`;
      textLayerDiv.style.setProperty('--scale-factor', String(viewport.scale));
      textLayerDiv.style.setProperty('--total-scale-factor', String(viewport.scale));
      // setLayerDimensions (called by PDF.js TextLayer) uses these rounding
      // variables when calculating the text layer's width and height.
      textLayerDiv.style.setProperty('--scale-round-x', '1px');
      textLayerDiv.style.setProperty('--scale-round-y', '1px');
      host.replaceChildren(canvas, textLayerDiv);

      const task = page.render({
        canvas,
        canvasContext: context,
        viewport,
        transform: pixelRatio === 1 ? undefined : [pixelRatio, 0, 0, pixelRatio, 0, 0]
      });
      this.renderTasks.set(pageNumber, task);
      await task.promise;
      if (generation !== this.renderGeneration || document !== this.pdfDocument
        || this.pendingPages.get(pageNumber) !== requestId) return;

      const textContent = await page.getTextContent();
      if (generation !== this.renderGeneration || document !== this.pdfDocument
        || this.pendingPages.get(pageNumber) !== requestId) return;
      const TextLayer = this.pdfjsModule?.TextLayer;
      if (!TextLayer) throw new Error('PDF.js text layer is unavailable.');
      const textLayer = new TextLayer({
        textContentSource: textContent,
        container: textLayerDiv,
        viewport
      });
      await textLayer.render();
      this.bindTextLayerSelection(textLayerDiv);

      if (generation === this.renderGeneration && this.renderTasks.get(pageNumber) === task) {
        this.renderTasks.delete(pageNumber);
        this.renderedPages.add(pageNumber);
      }
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'RenderingCancelledException') {
        if (generation === this.renderGeneration) this.error.set(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (this.pendingPages.get(pageNumber) === requestId) this.pendingPages.delete(pageNumber);
    }
  };

  private readonly bindTextLayerSelection = (textLayer: HTMLDivElement): void => {
    const endOfContent = textLayer.ownerDocument.createElement('div');
    endOfContent.className = 'endOfContent';
    textLayer.append(endOfContent);
    this.textLayerEndDivs.set(textLayer, endOfContent);

    textLayer.addEventListener('mousedown', () => textLayer.classList.add('selecting'));
    if (this.selectionListenersBound) return;
    this.selectionListenersBound = true;

    const resetSelection = (): void => {
      this.pointerSelecting = false;
      for (const [layer] of this.textLayerEndDivs) layer.classList.remove('selecting');
    };
    const doc = textLayer.ownerDocument;
    doc.addEventListener('pointerdown', () => { this.pointerSelecting = true; });
    doc.addEventListener('pointerup', resetSelection);
    doc.defaultView?.addEventListener('blur', resetSelection);
    doc.addEventListener('keyup', () => {
      if (!this.pointerSelecting) resetSelection();
    });
    doc.addEventListener('selectionchange', () => {
      const selection = doc.getSelection();
      if (!selection || selection.rangeCount === 0) {
        resetSelection();
        return;
      }
      const activeLayers = new Set<HTMLDivElement>();
      for (let index = 0; index < selection.rangeCount; index++) {
        const range = selection.getRangeAt(index);
        if (range.collapsed && !this.pointerSelecting) continue;
        for (const layer of this.textLayerEndDivs.keys()) {
          if (!activeLayers.has(layer) && range.intersectsNode(layer)) activeLayers.add(layer);
        }
      }
      for (const layer of this.textLayerEndDivs.keys()) {
        if (activeLayers.has(layer)) layer.classList.add('selecting');
        else layer.classList.remove('selecting');
      }
    });
  };

  private readonly releasePage = (host: HTMLDivElement, pageNumber: number): void => {
    const textLayer = host.querySelector<HTMLDivElement>('.textLayer');
    if (textLayer) this.textLayerEndDivs.delete(textLayer);
    this.renderTasks.get(pageNumber)?.cancel();
    this.renderTasks.delete(pageNumber);
    this.pendingPages.delete(pageNumber);
    this.renderedPages.delete(pageNumber);
    const placeholder = host.ownerDocument.createElement('span');
    placeholder.className = 'pdf-page-placeholder';
    placeholder.textContent = `Page ${pageNumber}`;
    host.replaceChildren(placeholder);
  };

  private readonly cancelRendering = (): void => {
    this.renderGeneration++;
    for (const task of this.renderTasks.values()) task.cancel();
    this.renderTasks.clear();
    this.pendingPages.clear();
    this.renderedPages.clear();
  };
}
