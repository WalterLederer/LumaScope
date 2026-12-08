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
  private applyingOrder = false;

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || this.pointerId !== null) return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest('.column-resizer, .gpx-column-resizer, .offline-column-resizer, .grid-column-resizer, .file-row-menu-trigger, [role="menu"], input, select, textarea')) return;
    const header = target.closest('thead > tr:first-child > th, thead > tr:first-child > td') as HTMLTableCellElement | null;
    if (!header || header.parentElement?.parentElement !== this.table.tHead) return;
    const key = header.dataset['tableColumnKey'];
    if (!key || !this.appTableColumnReorder.includes(key)) return;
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
    const targetKey = target.dataset['tableColumnKey'];
    if (!targetKey) return;
    this.dragTargetKey = targetKey;
    const rect = target.getBoundingClientRect();
    this.dragTargetAfter = event.clientX > rect.left + rect.width / 2;
    this.updateDragMarkers(target);
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (this.pointerId !== event.pointerId) return;
    if (this.dragStarted && this.dragSourceKey && this.dragTargetKey) {
      const current = this.getCurrentOrder();
      const next = [...current];
      const from = next.indexOf(this.dragSourceKey);
      let to = next.indexOf(this.dragTargetKey);
      if (from >= 0 && to >= 0) {
        next.splice(from, 1);
        if (from < to) to--;
        if (this.dragTargetAfter) to++;
        next.splice(Math.max(0, Math.min(next.length, to)), 0, this.dragSourceKey);
        if (next.some((key, index) => key !== current[index])) {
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
      this.observer = new view.MutationObserver(records => {
        if (records.some(record => Array.from(record.addedNodes).some(node => this.containsUnkeyedCells(node)))) {
          this.applyOrder();
        }
      });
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

  private containsUnkeyedCells(node: Node): boolean {
    if (!(node instanceof Element)) return false;
    if ((node.matches('th, td, col') && !node.hasAttribute('data-table-column-key'))) return true;
    return Array.from(node.querySelectorAll('th, td, col'))
      .some(cell => !cell.hasAttribute('data-table-column-key'));
  }

  private applyOrder(): void {
    if (this.applyingOrder) return;
    const keys = this.appTableColumnReorder ?? [];
    if (!keys.length) return;
    const order = this.getCurrentOrder();
    this.applyingOrder = true;
    try {
      const colgroups = Array.from(this.table.querySelectorAll<HTMLTableColElement>(':scope > colgroup'));
      for (const group of colgroups) {
        const cols = Array.from(group.children).filter((child): child is HTMLTableColElement => child instanceof HTMLTableColElement);
        if (cols.length !== keys.length) continue;
        cols.forEach((col, index) => {
          if (!col.dataset['tableColumnKey']) col.dataset['tableColumnKey'] = keys[index];
        });
        const byKey = new Map(cols.map(col => [col.dataset['tableColumnKey']!, col]));
        if (order.every(key => byKey.has(key))) order.forEach(key => group.appendChild(byKey.get(key)!));
      }

      const rows = Array.from(this.table.querySelectorAll<HTMLTableRowElement>('thead > tr, tbody > tr, tfoot > tr'));
      for (const row of rows) {
        if (row.classList.contains('detail-virtual-spacer') || row.classList.contains('detail-empty-state')) continue;
        const cells = Array.from(row.children).filter((child): child is HTMLTableCellElement =>
          child instanceof HTMLTableCellElement || child instanceof HTMLTableHeaderCellElement);
        if (cells.length !== keys.length || cells.some(cell => cell.colSpan !== 1)) continue;
        cells.forEach((cell, index) => {
          if (!cell.dataset['tableColumnKey']) cell.dataset['tableColumnKey'] = keys[index];
        });
        const byKey = new Map(cells.map(cell => [cell.dataset['tableColumnKey']!, cell]));
        if (!order.every(key => byKey.has(key))) continue;
        order.forEach(key => row.appendChild(byKey.get(key)!));
        if (this.columnTracks.length === keys.length && this.table.ownerDocument.defaultView?.getComputedStyle(row).display === 'grid') {
          const tracks = new Map(keys.map((key, index) => [key, this.columnTracks[index]]));
          row.style.gridTemplateColumns = order.map(key => tracks.get(key) ?? 'auto').join(' ');
        }
      }
      this.table.classList.add('table-columns-reorder-enabled');
    } finally {
      this.applyingOrder = false;
    }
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
