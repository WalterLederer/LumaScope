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
  private suppressClickUntil = 0;
  private selectionTracePointerId: number | null = null;
  private offlineRowPointerId: number | null = null;
  private offlineRowPointerStartX = 0;
  private offlineRowPointerStartY = 0;
  private offlinePointerRow: HTMLTableRowElement | null = null;
  private offlineClickSequence = 0;
  private offlineFallbackClickTimer: ReturnType<typeof setTimeout> | null = null;
  private offlineFallbackSequence = 0;
  private readonly onSelectionPointerEnd = (event: PointerEvent): void => {
    if (!this.isSelectionDiagnosticTable() || this.selectionTracePointerId !== event.pointerId) return;
    this.logSelectionEvent(event.type, event);
    this.selectionTracePointerId = null;
    if (event.type !== 'pointerup' || !this.table.matches('.mbtiles-map-table')
      || this.offlineRowPointerId !== event.pointerId) return;
    const row = event.target instanceof Element ? event.target.closest('tbody > tr') as HTMLTableRowElement | null : null;
    const startRow = this.offlinePointerRow;
    this.offlineRowPointerId = null;
    this.offlinePointerRow = null;
    const movement = Math.hypot(event.clientX - this.offlineRowPointerStartX, event.clientY - this.offlineRowPointerStartY);
    const sequence = ++this.offlineFallbackSequence;
    console.info('[ClickFallbackTrace] ' + JSON.stringify({
      table: 'offline', stage: 'pointerup', pointerId: event.pointerId, sequence,
      sameRow: !!row && row === startRow, movement,
      startRow: startRow?.textContent?.trim().slice(0, 80) ?? null,
      endRow: row?.textContent?.trim().slice(0, 80) ?? null,
      defaultPrevented: event.defaultPrevented, time: performance.now()
    }));
    if (!row || row !== startRow || movement > 6) return;
    const clickSequence = this.offlineClickSequence;
    if (this.offlineFallbackClickTimer !== null) clearTimeout(this.offlineFallbackClickTimer);
    const scheduledAt = performance.now();
    this.offlineFallbackClickTimer = setTimeout(() => {
      this.offlineFallbackClickTimer = null;
      const nativeClickMissing = this.offlineClickSequence === clickSequence;
      console.info('[ClickFallbackTrace] ' + JSON.stringify({
        table: 'offline', stage: 'fallback-decision', pointerId: event.pointerId, sequence,
        nativeClickMissing, clickSequenceBefore: clickSequence, clickSequenceAfter: this.offlineClickSequence,
        rowConnected: row.isConnected, delayMs: performance.now() - scheduledAt, time: performance.now()
      }));
      if (!nativeClickMissing || !row.isConnected) return;
      console.warn('[ClickFallbackTrace] ' + JSON.stringify({
        table: 'offline', stage: 'fallback-fired', pointerId: event.pointerId, sequence, time: performance.now()
      }));
      row.dispatchEvent(new MouseEvent('click', {
        bubbles: true, cancelable: true, view: this.table.ownerDocument.defaultView, button: 0, detail: 1
      }));
    }, 0);
    console.info('[ClickFallbackTrace] ' + JSON.stringify({
      table: 'offline', stage: 'fallback-scheduled', pointerId: event.pointerId, sequence, time: performance.now()
    }));
  };

  private readonly onDocumentClickCapture = (event: MouseEvent): void => {
    if (!this.isSelectionDiagnosticTable()) return;
    const target = event.target instanceof Element ? event.target : null;
    const hitTable = target?.closest('table.detail-native-table') === this.table;
    console.info('[TableSelectionTrace] ' + JSON.stringify({
      type: 'document-click-capture',
      table: this.table.className,
      hitTable,
      target: target?.tagName + (target?.className ? '.' + String(target.className).trim().replace(/\\s+/g, '.') : ''),
      button: event.button,
      detail: event.detail,
      defaultPrevented: event.defaultPrevented,
      time: Math.round(this.table.ownerDocument.defaultView?.performance.now() ?? 0)
    }));
  };

  private readonly onWindowBlur = (): void => {
    if (!this.isSelectionDiagnosticTable()) return;
    console.info('[TableSelectionTrace] ' + JSON.stringify({
      type: 'window-blur',
      table: this.table.className,
      activeElement: this.table.ownerDocument.activeElement?.tagName ?? null,
      pointerId: this.selectionTracePointerId,
      time: Math.round(this.table.ownerDocument.defaultView?.performance.now() ?? 0)
    }));
  };

  private readonly onWindowFocus = (): void => {
    if (!this.isSelectionDiagnosticTable()) return;
    console.info('[TableSelectionTrace] ' + JSON.stringify({
      type: 'window-focus',
      table: this.table.className,
      activeElement: this.table.ownerDocument.activeElement?.tagName ?? null,
      pointerId: this.selectionTracePointerId,
      time: Math.round(this.table.ownerDocument.defaultView?.performance.now() ?? 0)
    }));
  };

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.button === 0 && this.isSelectionDiagnosticTable()) {
      this.selectionTracePointerId = event.pointerId;
      this.logSelectionEvent('pointerdown', event);
    }
    if (event.button === 0 && this.table.matches('.mbtiles-map-table')) {
      const target = event.target instanceof Element ? event.target : null;
      const row = target?.closest('tbody > tr') as HTMLTableRowElement | null;
      const interactive = target?.closest('button, a, input, select, textarea, [role="button"], [role="menuitem"]');
      this.offlineRowPointerId = row && !interactive ? event.pointerId : null;
      this.offlinePointerRow = row && !interactive ? row : null;
      this.offlineRowPointerStartX = event.clientX;
      this.offlineRowPointerStartY = event.clientY;
      console.info('[ClickFallbackTrace] ' + JSON.stringify({
        table: 'offline', stage: 'pointerdown', pointerId: event.pointerId,
        eligibleRow: !!row && !interactive, row: row?.textContent?.trim().slice(0, 80) ?? null,
        target: target?.tagName + '.' + String(target?.className ?? ''),
        defaultPrevented: event.defaultPrevented, time: performance.now()
      }));
    }
    if (event.button === 0 && this.table.matches('.offline-files-resizable-table')) {
      const target = event.target instanceof Element ? event.target : null;
      const header = target?.closest('thead > tr:first-child > th, thead > tr:first-child > td') as HTMLTableCellElement | null;
      const handle = header?.querySelector<HTMLElement>('.offline-column-resizer') ?? null;
      const rect = handle?.getBoundingClientRect() ?? null;
      const hit = this.table.ownerDocument.elementFromPoint(event.clientX, event.clientY);
      console.info('[OfflineResizerHitTest] ' + JSON.stringify({
        target: target?.tagName + '.' + String(target?.className ?? ''),
        headerKey: header?.dataset['tableColumnKey'] ?? null,
        headerText: header?.textContent?.trim().slice(0, 60) ?? null,
        pointer: { x: event.clientX, y: event.clientY },
        handleRect: rect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height } : null,
        handleComputed: handle ? {
          position: this.table.ownerDocument.defaultView?.getComputedStyle(handle).position,
          display: this.table.ownerDocument.defaultView?.getComputedStyle(handle).display,
          zIndex: this.table.ownerDocument.defaultView?.getComputedStyle(handle).zIndex,
          pointerEvents: this.table.ownerDocument.defaultView?.getComputedStyle(handle).pointerEvents
        } : null,
        elementAtPointer: hit?.tagName + '.' + String(hit?.className ?? ''),
        elementAtPointerIsHandle: !!hit?.closest('.offline-column-resizer'),
        time: Math.round(this.table.ownerDocument.defaultView?.performance.now() ?? 0)
      }));
    }
    if (event.button !== 0 || this.pointerId !== null) return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest(
      '.column-resizer, .gpx-column-resizer, .offline-column-resizer, .grid-column-resizer, button, a, [role="button"], [role="menuitem"], [role="menu"], input, select, textarea'
    )) return;
    const header = target.closest('thead > tr:first-child > th, thead > tr:first-child > td') as HTMLTableCellElement | null;
    if (!header || header.parentElement?.parentElement !== this.table.tHead) return;
    const key = header.dataset['tableColumnKey'];
    if (!key || !this.appTableColumnReorder.includes(key)) return;

    this.pointerId = event.pointerId;
    this.logColumnReorderEvent('drag-candidate', event, { sourceKey: key, action: 'tracking-header-pointer' });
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
    const dragJustStarted = !this.dragStarted;
    this.dragStarted = true;
    this.table.classList.add('column-reorder-dragging');
    event.preventDefault();
    if (dragJustStarted) this.logColumnReorderEvent('drag-start', event, { sourceKey: this.dragSourceKey, action: 'preventDefault', defaultPrevented: event.defaultPrevented });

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
          // The browser dispatches the click generated by this header drag
          // immediately after pointerup. Use a short deadline rather than a
          // timer: a busy renderer can delay timers and leave a boolean guard
          // active long enough to swallow unrelated row selections.
          this.suppressClickUntil = (this.table.ownerDocument.defaultView?.performance.now() ?? 0) + 250;
          this.logColumnReorderEvent('drag-complete', event, { sourceKey: this.dragSourceKey, targetKey: this.dragTargetKey, action: 'arm-header-click-suppression', suppressForMs: 250 });
        }
      }
    }
    this.finishDrag();
  };

  private readonly onPointerCancel = (event: PointerEvent): void => {
    if (this.pointerId === event.pointerId) this.finishDrag();
  };

  private readonly onClickCapture = (event: MouseEvent): void => {
    if (this.isSelectionDiagnosticTable()) this.logSelectionEvent('click-capture', event);
    if (this.table.matches('.mbtiles-map-table')) {
      this.offlineClickSequence++;
      if (this.offlineFallbackClickTimer !== null) {
        clearTimeout(this.offlineFallbackClickTimer);
        this.offlineFallbackClickTimer = null;
      }
      console.info('[ClickFallbackTrace] ' + JSON.stringify({
        table: 'offline', stage: 'click-capture', clickSequence: this.offlineClickSequence,
        detail: event.detail, button: event.button, isTrusted: event.isTrusted,
        defaultPrevented: event.defaultPrevented,
        target: event.target instanceof Element ? event.target.tagName + '.' + String(event.target.className ?? '') : null,
        time: performance.now()
      }));
    }
    if (this.suppressClickUntil <= 0) return;
    const view = this.table.ownerDocument.defaultView;
    const now = view?.performance.now() ?? Number.POSITIVE_INFINITY;
    if (now > this.suppressClickUntil) {
      this.logColumnReorderEvent('click-guard-expired', event, { action: 'allow-click', now, deadline: this.suppressClickUntil });
      this.suppressClickUntil = 0;
      return;
    }

    // Column dragging can only generate a synthetic click in the header.
    // Never let a stale drag guard intercept a data-row selection.
    const target = event.target;
    if (!(target instanceof Element)
      || !target.closest('thead > tr:first-child > th, thead > tr:first-child > td')) {
      this.logColumnReorderEvent('click-guard-bypass', event, { action: 'allow-click', reason: 'not-header' });
      return;
    }

    event.preventDefault();
    event.stopImmediatePropagation();
    this.logColumnReorderEvent('click-suppressed', event, {
      action: 'preventDefault+stopImmediatePropagation',
      defaultPrevented: event.defaultPrevented,
      suppressDeadline: this.suppressClickUntil
    });
    this.suppressClickUntil = 0;
  };

  private logColumnReorderEvent(type: string, event: Event, details: Record<string, unknown> = {}): void {
    const target = event.target instanceof Element ? event.target : null;
    const cell = target?.closest('th, td') as HTMLTableCellElement | null;
    console.info('[ColumnReorderTrace] ' + JSON.stringify({
      type,
      table: this.table.className,
      target: target?.tagName.toLowerCase() + (target?.className ? '.' + String(target.className).trim().replace(/\\s+/g, '.') : ''),
      columnKey: cell?.dataset['tableColumnKey'] ?? null,
      pointerId: 'pointerId' in event ? (event as PointerEvent).pointerId : null,
      defaultPrevented: event.defaultPrevented,
      time: Math.round(this.table.ownerDocument.defaultView?.performance.now() ?? 0),
      ...details
    }));
  }

  private isSelectionDiagnosticTable(): boolean {
    return this.table.matches('.detail-native-table, .mbtiles-map-table');
  }

  private logSelectionEvent(type: string, event: MouseEvent): void {
    const target = event.target instanceof Element ? event.target : null;
    const row = target?.closest('tbody > tr') as HTMLTableRowElement | null;
    console.info('[TableSelectionTrace] ' + JSON.stringify({
      type,
      table: this.table.className,
      target: target?.tagName + (target?.className ? '.' + String(target.className).trim().replace(/\\s+/g, '.') : ''),
      row: row?.getAttribute('data-image-path') ?? row?.getAttribute('data-folder-path') ?? row?.textContent?.trim().slice(0, 100) ?? null,
      button: event.button,
      defaultPrevented: event.defaultPrevented,
      time: Math.round(this.table.ownerDocument.defaultView?.performance.now() ?? 0)
    }));
  }

  constructor(elementRef: ElementRef<HTMLTableElement>) {
    this.table = elementRef.nativeElement;
  }

  ngAfterViewInit(): void {
    this.table.addEventListener('pointerdown', this.onPointerDown);
    this.table.addEventListener('click', this.onClickCapture, true);
    const doc = this.table.ownerDocument;
    const view = doc.defaultView;
    if (this.isSelectionDiagnosticTable()) {
      doc.addEventListener('pointerup', this.onSelectionPointerEnd, true);
      doc.addEventListener('click', this.onDocumentClickCapture, true);
      doc.addEventListener('pointercancel', this.onSelectionPointerEnd, true);
      view?.addEventListener('blur', this.onWindowBlur);
      view?.addEventListener('focus', this.onWindowFocus);
    }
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
    if (this.offlineFallbackClickTimer !== null) clearTimeout(this.offlineFallbackClickTimer);
    this.offlineFallbackClickTimer = null;
    this.offlineRowPointerId = null;
    this.offlinePointerRow = null;
    this.table.removeEventListener('pointerdown', this.onPointerDown);
    this.table.removeEventListener('click', this.onClickCapture, true);
    const doc = this.table.ownerDocument;
    const view = doc.defaultView;
    doc.removeEventListener('pointerup', this.onSelectionPointerEnd, true);
    doc.removeEventListener('click', this.onDocumentClickCapture, true);
    doc.removeEventListener('pointercancel', this.onSelectionPointerEnd, true);
    view?.removeEventListener('blur', this.onWindowBlur);
    view?.removeEventListener('focus', this.onWindowFocus);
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
    const baseTrackForKey = (_key: string): string => 'auto';
    const orderedTracks = order.map(key => `var(--table-column-width-${key}, ${baseTrackForKey(key)})`).join(' ');

    const usesNativeTableLayout = true;
    const colgroup = this.table.querySelector(':scope > colgroup');
    let nativeColumnGroupControlsWidth = false;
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
            nativeColumnGroupControlsWidth = usesNativeTableLayout;
            for (const key of order) {
              const column = byKey.get(key);
              if (column) {
                if (usesNativeTableLayout) column.style.width = `var(--table-column-width-${key}, ${baseTrackForKey(key)})`;
                colgroup.appendChild(column);
              }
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
        if (!usesNativeTableLayout) {
          row.style.gridTemplateColumns = orderedTracks;
          cells[0].style.gridColumn = '1 / -1';
        }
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
        if (cell && cell.parentElement === row) {
          if (usesNativeTableLayout && !nativeColumnGroupControlsWidth) {
            cell.style.width = `var(--table-column-width-${key}, ${baseTrackForKey(key)})`;
          }
          row.appendChild(cell);
        }
      }
      if (!usesNativeTableLayout) row.style.gridTemplateColumns = orderedTracks;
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
