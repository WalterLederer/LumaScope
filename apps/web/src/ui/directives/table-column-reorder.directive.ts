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
    if (!(target instanceof Element) || target.closest(
      '.column-resizer, .gpx-column-resizer, .offline-column-resizer, .grid-column-resizer, .file-row-menu-trigger, [role="menu"], input, select, textarea'
    )) return;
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
    this.table.classList.add('column-reorder-dragging');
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
          this.table.ownerDocument.defaultView?.setTimeout(() => { this.suppressClick = false; }, 0);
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
    if (node.matches('th, td') && !node.hasAttribute('data-table-column-key')) return true;
    return Array.from(node.querySelectorAll('th, td'))
      .some(cell => !cell.hasAttribute('data-table-column-key'));
  }

  private applyOrder(): void {
    const keys = this.appTableColumnReorder ?? [];
    if (!keys.length) return;
    const order = this.getCurrentOrder();
    const orderedTracks = order.map(key => {
      const index = keys.indexOf(key);
      const baseTrack = this.columnTracks[index] ?? 'auto';
      return `var(--table-column-width-${key}, ${baseTrack})`;
    }).join(' ');

    const colgroup = this.table.querySelector(':scope > colgroup');
    if (colgroup) {
      const columns = Array.from(colgroup.children).filter((child): child is HTMLTableColElement =>
        child instanceof HTMLTableColElement);
      if (columns.length === keys.length) {
        const hasAnyKeys = columns.some(column => !!column.dataset['tableColumnKey']);
        const hasAllKeys = columns.every(column => !!column.dataset['tableColumnKey']);
        if (!hasAnyKeys) columns.forEach((column, index) => { column.dataset['tableColumnKey'] = keys[index]; });
        if (hasAllKeys || !hasAnyKeys) {
          const byKey = new Map(columns.map(column => [column.dataset['tableColumnKey']!, column]));
          if (keys.every(key => byKey.has(key))) {
            for (const key of order) {
              const column = byKey.get(key);
              if (column) colgroup.appendChild(column);
            }
          }
        }
      }
    }

    const rows = Array.from(this.table.querySelectorAll<HTMLTableRowElement>('thead > tr, tbody > tr, tfoot > tr'));
    for (const row of rows) {
      if (row.classList.contains('detail-virtual-spacer')) continue;
      const cells = Array.from(row.children).filter((child): child is HTMLTableCellElement =>
        child instanceof HTMLTableCellElement);
      if (row.classList.contains('detail-empty-state') && cells.length === 1 && cells[0].colSpan > 1) {
        row.style.gridTemplateColumns = orderedTracks;
        cells[0].style.gridColumn = '1 / -1';
        continue;
      }
      if (cells.length !== keys.length || cells.some(cell => cell.colSpan !== 1)) continue;

      // Newly rendered Angular rows arrive in the template's canonical order.
      // Stamp their stable identities once, then keep those identities while
      // physically moving the cells. This avoids grid-column placement gaps.
      const hasAnyKeys = cells.some(cell => !!cell.dataset['tableColumnKey']);
      const hasAllKeys = cells.every(cell => !!cell.dataset['tableColumnKey']);
      if (!hasAnyKeys) {
        cells.forEach((cell, index) => { cell.dataset['tableColumnKey'] = keys[index]; });
      } else if (!hasAllKeys) {
        continue;
      }

      const byKey = new Map(cells.map(cell => [cell.dataset['tableColumnKey']!, cell]));
      if (keys.some(key => !byKey.has(key))) continue;
      for (const key of order) {
        const cell = byKey.get(key);
        if (cell && cell.parentElement === row) row.appendChild(cell);
      }
      row.style.gridTemplateColumns = orderedTracks;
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
    this.table.classList.remove('column-reorder-dragging');
    this.pointerId = null;
    this.dragSourceKey = null;
    this.dragTargetKey = null;
    this.sourceHeader = null;
    this.dragStarted = false;
  }
}
