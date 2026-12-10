import { Directive, ElementRef, OnDestroy, OnInit } from '@angular/core';

@Directive({
  selector: 'table:not(.routing-points-native-table)',
  standalone: true
})
export class TableHeightResizeDirective implements OnInit, OnDestroy {
  private handle: HTMLElement | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private container: HTMLElement | null = null;
  private readonly positionHandle = (): void => {
    const table = this.element.nativeElement;
    const container = this.container;
    const handle = this.handle;
    if (!container || !handle) return;
    const tableRect = table.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    handle.style.left = `${tableRect.right - containerRect.left - container.clientLeft - 16}px`;
    handle.style.top = `${tableRect.bottom - containerRect.top - container.clientTop - 16}px`;
    handle.style.right = 'auto';
    handle.style.bottom = 'auto';
  };
  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || !this.handle) return;
    const container = this.element.nativeElement.parentElement as HTMLElement | null;
    if (!container) return;
    const overflowY = getComputedStyle(container).overflowY;
    const hasVerticalScroll = container.scrollHeight > container.clientHeight + 1 && (overflowY === 'auto' || overflowY === 'scroll');
    if (!hasVerticalScroll) return;
    event.preventDefault();
    event.stopPropagation();
    const startHeight = container.getBoundingClientRect().height;
    const startY = event.clientY;
    const pointerId = event.pointerId;
    const doc = container.ownerDocument;
    const move = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return;
      container.style.height = `${Math.max(100, Math.min(window.innerHeight * 0.8, startHeight + moveEvent.clientY - startY))}px`;
      container.style.maxHeight = 'none';
      container.style.overflowY = 'auto';
    };
    const cleanup = (): void => {
      doc.removeEventListener('pointermove', move);
      doc.removeEventListener('pointerup', up);
      doc.removeEventListener('pointercancel', up);
    };
    const up = (upEvent: PointerEvent): void => {
      if (upEvent.pointerId !== pointerId) return;
      cleanup();
    };
    doc.addEventListener('pointermove', move);
    doc.addEventListener('pointerup', up);
    doc.addEventListener('pointercancel', up);
  };

  constructor(private readonly element: ElementRef<HTMLTableElement>) {}

  ngOnInit(): void {
    const table = this.element.nativeElement;
    const container = table.parentElement;
    if (!container) return;
    this.container = container;
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    this.handle = container.ownerDocument.createElement('div');
    this.handle.className = 'lumascope-table-resize-grip table-height-resize-grip';
    this.handle.setAttribute('role', 'separator');
    this.handle.setAttribute('aria-orientation', 'horizontal');
    this.handle.setAttribute('aria-label', 'Resize table height');
    this.handle.title = 'Drag to change table height';
    const mark = container.ownerDocument.createElement('span');
    this.handle.appendChild(mark);
    this.handle.addEventListener('pointerdown', this.onPointerDown);
    container.appendChild(this.handle);
    this.positionHandle();
    this.resizeObserver = new ResizeObserver(this.positionHandle);
    this.resizeObserver.observe(table);
    this.resizeObserver.observe(container);
    container.ownerDocument.defaultView?.addEventListener('resize', this.positionHandle);
  }

  ngOnDestroy(): void {
    this.handle?.removeEventListener('pointerdown', this.onPointerDown);
    this.handle?.remove();
    this.handle = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.container?.ownerDocument.defaultView?.removeEventListener('resize', this.positionHandle);
    this.container = null;
  }
}
