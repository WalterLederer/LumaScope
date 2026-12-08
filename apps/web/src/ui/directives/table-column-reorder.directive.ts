import {
  AfterViewInit,
  Directive,
  ElementRef,
  EventEmitter,
  Input,
  OnChanges,
  OnDestroy,
  Output,
  SimpleChanges
} from '@angular/core';

@Directive({
  selector: 'table[appTableColumnReorder]',
  standalone: true
})
export class TableColumnReorderDirective implements AfterViewInit, OnChanges, OnDestroy {
  @Input({ required: true }) appTableColumnReorder: string[] = [];
  @Input() columnOrder: string[] = [];
  @Input() columnTracks: string[] = [];
  @Output() columnOrderChange = new EventEmitter<string[]>();

  private readonly table: HTMLTableElement;
  private observer: MutationObserver | null = null;
  private activeOrder: string[] = [];
  private dragSourceKey: string | null = null;
  private dragTargetKey: string | null = null;
  private dragTargetAfter = false;
  private pointerId: number | null = null;
  private pointerStartX = 0;
  private dragStarted = false;
  private sourceHeader: HTMLTableCellElement | null = null;
  private suppressClick = false;

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || this.pointerId !== null) return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest('.column-resizer, .gpx-column-resizer, .offline-column-resizer, .grid-column-resizer, .file-row-menu-trigger, [role="menu"], input, select, textarea')) return;
    const header = target.closest('thead > tr:first-child > th') as HTMLTableCellElement | null;
    if (!header || header.parentElement?.parentElement !== this.table.tHead) return;
    const domIndex = Array.prototype.indexOf.call(header.parentElement.children, header) as number;
    const key = this.appTableColumnReorder[domIndex];
    if (!key) return;
    this.pointerId = event.pointerId;
    this.pointerStartX = event.clientX;
    this.dragSourceKey = key;
    this.dragTargetKey = key;
    this.sourceHeader = header;
    this.dragStarted = false;
    const doc = this.table.ownerDocument;
    doc.addEventListener('pointermove', this.onPointerMove, true);
    doc.addEventListener('pointerup', this.onPointerUp, true);
    doc.addEventListener('pointercancel', this.onPointerCancel, true);
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (this.pointerId !== event.pointerId || !this.dragSourceKey) return;
    if (!this.dragStarted && Math.abs(event.clientX - this.pointerStartX) < 6) return;
    this.dragStarted = true;
    event.preventDefault();
    const headers = Array.from(this.table.tHead?.rows[0]?.cells ?? []);
    const target = headers.find(cell => {
      const rect = cell.getBoundingClientRect();
      return event.clientX >= rect.left && event.clientX <= rect.right;
    });
    if (!target) return;
    const targetDomIndex = headers.indexOf(target);
    const targetKey = this.appTableColumnReorder[targetDomIndex];
    if (!targetKey) return;
    this.dragTargetKey = targetKey;
    this.dragTargetAfter = event.clientX > target.getBoundingClientRect().left + target.getBoundingClientRect().width / 2;
    this.updateDragMarkers(target);
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (this.pointerId !== event.pointerId) return;
    if (this.dragStarted && this.dragSourceKey && this.dragTargetKey) {
      const next = [...this.getCurrentOrder()];
      const from = next.indexOf(this.dragSourceKey);
      let to = next.indexOf(this.dragTargetKey);
      if (from >= 0 && to >= 0) {
        next.splice(from, 1);
        if (from < to) to--;
        if (this.dragTargetAfter) to++;
        next.splice(Math.max(0, Math.min(next.length, to)), 0, this.dragSourceKey);
        if (next.some((key, index) => key !== this.getCurrentOrder()[index])) {
          this.activeOrder = next;
          this.applyOrder();
          this.columnOrderChange.emit(next);
          this.suppressClick = true;
          queueMicrotask(() => { this.suppressClick = false; });
        }
      }
    }
    this.finishDrag();
  };

  private readonly onPointerCancel = (event: PointerEvent): void => {
    if (this.pointerId === event.pointerId) this.finishDrag();
  };

  private readonly onClickCapture = (event: MouseEvent): void => {
    if (!this.suppressClick) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    this.suppressClick = false;
  };

  constructor(elementRef: ElementRef<HTMLTableElement>) {
    this.table = elementRef.nativeElement;
  }

  ngAfterViewInit(): void {
    this.table.addEventListener('pointerdown', this.onPointerDown);
    this.table.addEventListener('click', this.onClickCapture, true);
    const view = this.table.ownerDocument.defaultView;
    if (view?.MutationObserver) {
      this.observer = new view.MutationObserver(() => this.applyOrder());
      this.observer.observe(this.table, { childList: true, subtree: true });
    }
    this.applyOrder();
  }

  ngOnChanges(_changes: SimpleChanges): void {
    if (this.table) {
      this.activeOrder = [];
      this.applyOrder();
    }
  }

  ngOnDestroy(): void {
    this.observer?.disconnect();
    this.table.removeEventListener('pointerdown', this.onPointerDown);
    this.table.removeEventListener('click', this.onClickCapture, true);
    this.finishDrag();
  }

  private getCurrentOrder(): string[] {
    const keys = this.appTableColumnReorder ?? [];
    const source = this.activeOrder.length ? this.activeOrder : this.columnOrder;
    const valid = source.filter(key => keys.includes(key));
    return [...valid, ...keys.filter(key => !valid.includes(key))];
  }

  private applyOrder(): void {
    const keys = this.appTableColumnReorder ?? [];
    if (!keys.length) return;
    const order = this.getCurrentOrder();
    const tracks = new Map(keys.map((key, index) => [key, this.columnTracks[index] ?? 'auto']));
    const orderedTracks = order.map(key => tracks.get(key) ?? 'auto').join(' ');
    const rows = Array.from(this.table.querySelectorAll<HTMLTableRowElement>('thead > tr, tbody > tr'));
    for (const row of rows) {
      const cells = Array.from(row.cells);
      if (row.classList.contains('detail-virtual-spacer')) continue;
      if (row.classList.contains('detail-empty-state') && cells.length === 1) {
        cells[0].style.gridColumn = '1 / -1';
        continue;
      }
      if (cells.length !== keys.length) continue;
      row.style.gridTemplateColumns = orderedTracks;
      cells.forEach((cell, index) => {
        const key = keys[index];
        const visualIndex = order.indexOf(key);
        if (visualIndex >= 0) cell.style.gridColumn = String(visualIndex + 1);
      });
    }
    this.table.classList.add('table-columns-reorder-enabled');
  }

  private updateDragMarkers(target: HTMLTableCellElement): void {
    this.table.querySelectorAll('.column-reorder-source, .column-reorder-target-before, .column-reorder-target-after')
      .forEach(element => element.classList.remove('column-reorder-source', 'column-reorder-target-before', 'column-reorder-target-after'));
    this.sourceHeader?.classList.add('column-reorder-source');
    target.classList.add(this.dragTargetAfter ? 'column-reorder-target-after' : 'column-reorder-target-before');
  }

  private finishDrag(): void {
    const doc = this.table.ownerDocument;
    doc.removeEventListener('pointermove', this.onPointerMove, true);
    doc.removeEventListener('pointerup', this.onPointerUp, true);
    doc.removeEventListener('pointercancel', this.onPointerCancel, true);
    this.table.querySelectorAll('.column-reorder-source, .column-reorder-target-before, .column-reorder-target-after')
      .forEach(element => element.classList.remove('column-reorder-source', 'column-reorder-target-before', 'column-reorder-target-after'));
    this.pointerId = null;
    this.dragSourceKey = null;
    this.dragTargetKey = null;
    this.sourceHeader = null;
    this.dragStarted = false;
  }
}
