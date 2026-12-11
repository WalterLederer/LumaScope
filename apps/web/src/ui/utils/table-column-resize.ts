/** Shared pointer-driven column resize interaction for all data tables. */
const autoFitHandlers = new WeakMap<HTMLElement, (event: MouseEvent) => void>();

function measureRenderedNodeContentWidth(
  node: Node,
  context: CanvasRenderingContext2D,
  fallbackFont: string,
): number {
  const view = node.ownerDocument?.defaultView;
  if (node.nodeType === Node.TEXT_NODE) {
    const text = (node.textContent ?? '').replace(/\\s+/g, ' ');
    if (!text.trim()) return text.length ? context.measureText(' ').width : 0;
    const parentStyle = node.parentElement ? view?.getComputedStyle(node.parentElement) : null;
    context.font = parentStyle?.font ?? fallbackFont;
    return context.measureText(text).width;
  }
  if (!(node instanceof Element)) return 0;

  const style = view?.getComputedStyle(node);
  if (!style || style.display === 'none' || style.visibility === 'hidden') return 0;
  context.font = style.font || fallbackFont;

  if (node instanceof HTMLInputElement || node instanceof HTMLSelectElement || node instanceof HTMLTextAreaElement) {
    let controlText = '';
    if (node instanceof HTMLSelectElement) {
      for (const option of Array.from(node.options)) {
        const candidate = option.textContent?.trim() ?? '';
        if (context.measureText(candidate).width > context.measureText(controlText).width) controlText = candidate;
      }
    } else {
      controlText = node.value || node.placeholder || '';
    }
    const chrome = (Number.parseFloat(style.paddingLeft) || 0)
      + (Number.parseFloat(style.paddingRight) || 0)
      + (Number.parseFloat(style.borderLeftWidth) || 0)
      + (Number.parseFloat(style.borderRightWidth) || 0);
    return context.measureText(controlText).width + chrome + (node instanceof HTMLSelectElement ? 24 : 0);
  }

  const children = Array.from(node.childNodes);
  let inlineWidth = 0;
  let blockWidth = 0;
  for (const child of children) {
    const childWidth = measureRenderedNodeContentWidth(child, context, fallbackFont);
    if (child.nodeType === Node.ELEMENT_NODE) {
      const childDisplay = view?.getComputedStyle(child as Element).display ?? 'inline';
      if (childDisplay === 'block' || childDisplay === 'flex' || childDisplay === 'grid' || childDisplay === 'table') {
        blockWidth = Math.max(blockWidth, childWidth);
        continue;
      }
    }
    inlineWidth += childWidth;
  }

  const horizontalChrome = (Number.parseFloat(style.paddingLeft) || 0)
    + (Number.parseFloat(style.paddingRight) || 0)
    + (Number.parseFloat(style.borderLeftWidth) || 0)
    + (Number.parseFloat(style.borderRightWidth) || 0)
    + (Number.parseFloat(style.marginLeft) || 0)
    + (Number.parseFloat(style.marginRight) || 0);
  const replacedWidth = ['IMG', 'SVG', 'CANVAS'].includes(node.tagName)
    ? node.getBoundingClientRect().width
    : 0;
  return Math.max(inlineWidth, blockWidth, replacedWidth) + horizontalChrome;
}

export function measureTableColumnsContentWidths(table: HTMLTableElement, columnIndices: readonly number[]): Map<number, number> {
  const context = table.ownerDocument.createElement('canvas').getContext('2d');
  if (!context) return new Map();
  const targets = new Set(columnIndices);
  const widths = new Map<number, number>(columnIndices.map(index => [index, 40] as [number, number]));
  const rows = Array.from(table.rows);
  const headerRows = rows.filter(row => row.parentElement?.tagName === 'THEAD');
  const dataRows = rows.filter(row => row.parentElement?.tagName !== 'THEAD' && !row.classList.contains('detail-virtual-spacer')).slice(0, 300);

  for (const row of [...headerRows, ...dataRows]) {
    for (const columnIndex of targets) {
      const cell = row.cells.item(columnIndex);
      if (!cell || cell.hidden || cell.getClientRects().length === 0) continue;
      const style = table.ownerDocument.defaultView?.getComputedStyle(cell);
      const fallbackFont = style?.font ?? '12px sans-serif';
      const contentWidth = Array.from(cell.childNodes).reduce(
        (sum, child) => sum + measureRenderedNodeContentWidth(child, context, fallbackFont),
        0,
      );

      if (contentWidth > 0) {
        const cellChrome = style
          ? (Number.parseFloat(style.paddingLeft) || 0)
            + (Number.parseFloat(style.paddingRight) || 0)
            + (Number.parseFloat(style.borderLeftWidth) || 0)
            + (Number.parseFloat(style.borderRightWidth) || 0)
          : 16;
        const resizeHandleAllowance = cell.querySelector('.offline-column-resizer, .gpx-column-resizer, .grid-column-resizer') ? 8 : 0;
        widths.set(columnIndex, Math.max(widths.get(columnIndex) ?? 40, contentWidth + cellChrome + resizeHandleAllowance + 4));
      }
    }
  }

  for (const [index, width] of widths) widths.set(index, Math.min(1600, Math.ceil(width)));
  return widths;
}
export function measureTableColumnContentWidth(table: HTMLTableElement, columnIndex: number): number | null {
  return measureTableColumnsContentWidths(table, [columnIndex]).get(columnIndex) ?? null;
}
function measureColumnContentWidth(handle: HTMLElement): number | null {
  const header = handle.closest('th') as HTMLTableCellElement | null;
  const table = handle.closest('table') as HTMLTableElement | null;
  return header && table ? measureTableColumnContentWidth(table, header.cellIndex) : null;
}


/**
 * Shared table-header resize implementation. Widths are frozen from the
 * rendered header geometry before dragging, then the active column and table
 * width are updated together so intrinsic table layout cannot redistribute
 * the drag delta into neighboring columns.
 */
export function startTableHeaderColumnResize(
  event: PointerEvent,
  minimumWidth: number,
  maximumWidth = 900,
  resolveMinimumWidth?: (table: HTMLTableElement, columnKey: string | null, fallback: number) => number,
): void {
  const handle = event.currentTarget as HTMLElement | null;
  const header = handle?.closest('th') as HTMLTableCellElement | null;
  const table = header?.closest('table') as HTMLTableElement | null;
  if (!handle || !header || !table) return;

  const colgroup = table.querySelector(':scope > colgroup');
  if (!colgroup) {
    console.error('[TableColumnResize] Resizable table is missing its required colgroup.', table);
    return;
  }
  const columns = Array.from(colgroup.children).filter(
    (node): node is HTMLTableColElement => node instanceof HTMLTableColElement,
  );
  const headers = Array.from(table.tHead?.rows[0]?.cells ?? []) as HTMLTableCellElement[];
  if (columns.length !== headers.length) {
    console.error('[TableColumnResize] Colgroup/header column count mismatch.', {
      table,
      colgroupColumns: columns.length,
      headerColumns: headers.length,
    });
    return;
  }
  const keyAt = (index: number): string | null =>
    headers[index]?.dataset['tableColumnKey'] ?? columns[index]?.dataset['tableColumnKey'] ?? null;
  const columnIndex = header.cellIndex;
  const columnKey = header.dataset['tableColumnKey'] ?? columns[columnIndex]?.dataset['tableColumnKey'] ?? null;
  const effectiveMinimum = resolveMinimumWidth
    ? resolveMinimumWidth(table, columnKey, minimumWidth)
    : minimumWidth;
  const startWidth = header.getBoundingClientRect().width;
  if (!Number.isFinite(startWidth) || startWidth <= 0) return;

  const widths = headers.map((cell, index) => {
    const rendered = cell.getBoundingClientRect().width;
    return cell.hidden || !Number.isFinite(rendered) || rendered <= 0 ? 0 : rendered;
  });
  const totalWidth = widths.reduce((sum, width) => sum + width, 0);

  const isBrowseDetailTable = table.classList.contains('detail-native-table');

  // Browse must not write every column width or resize the table on pointerdown.
  // Those writes force a full layout before the drag even begins.
  if (!isBrowseDetailTable) {
    headers.forEach((cell, index) => {
      const width = widths[index];
      if (width <= 0) return;
      const column = columns[index];
      column.style.width = `${width}px`;
      const key = keyAt(index);
      if (key) table.style.setProperty(`--table-column-width-${key}`, `${width}px`);
    });

    if (totalWidth > 0) {
      table.classList.add('table-column-resize-active');
      table.style.tableLayout = 'fixed';
      table.style.width = `${totalWidth}px`;
      table.style.minWidth = `${totalWidth}px`;
      table.style.setProperty('--table-resize-total-width', `${totalWidth}px`);
    }
  }

  if (isBrowseDetailTable) {
    // Do not reflow the full Browse table on every pointermove. Move a
    // compositor-only guide during the drag and commit the final width once.
    const view = table.ownerDocument.defaultView;
    if (!view) return;
    const headerRect = header.getBoundingClientRect();
    const guide = table.ownerDocument.createElement('div');
    guide.className = 'table-column-resize-guide';
    Object.assign(guide.style, {
      position: 'fixed',
      left: `${headerRect.right}px`,
      top: `${headerRect.top}px`,
      width: '2px',
      height: `${Math.max(headerRect.height, table.getBoundingClientRect().height)}px`,
      background: 'var(--color-accent-default, #2688e8)',
      pointerEvents: 'none',
      zIndex: '10000',
      willChange: 'transform'
    });
    table.ownerDocument.body.appendChild(guide);
    const startX = event.clientX;
    const pointerId = event.pointerId;
    const dragStartedAt = performance.now();
    const trace = (name: string, details: Record<string, unknown>): void => {
      console.info('[TableResizeTrace] ' + name + ' ' + JSON.stringify({
        ...details,
        elapsedMs: Number((performance.now() - dragStartedAt).toFixed(1))
      }));
    };
    trace('browse-guide-start', { columnKey, startWidth, totalWidth });
    let latestDeltaX = 0;
    let pendingFrame = 0;
    const onMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return;
      latestDeltaX = moveEvent.clientX - startX;
      if (pendingFrame) return;
      pendingFrame = view.requestAnimationFrame(() => {
        pendingFrame = 0;
        guide.style.transform = `translateX(${latestDeltaX}px)`;
      });
    };
    const cleanup = (): void => {
      table.ownerDocument.removeEventListener('pointermove', onMove);
      table.ownerDocument.removeEventListener('pointerup', onUp);
      table.ownerDocument.removeEventListener('pointercancel', onUp);
      if (pendingFrame) view.cancelAnimationFrame(pendingFrame);
      guide.remove();
    };
    const onUp = (upEvent: PointerEvent): void => {
      if (upEvent.pointerId !== pointerId) return;
      latestDeltaX = upEvent.clientX - startX;
      cleanup();
      const width = Math.max(effectiveMinimum, Math.min(maximumWidth, Math.round(startWidth + latestDeltaX)));
      const nextTotalWidth = totalWidth > 0 ? Math.max(1, totalWidth - startWidth + width) : 0;
      // Commit the captured geometry and active width together after pointerup.
      headers.forEach((cell, index) => {
        const renderedWidth = widths[index];
        if (renderedWidth <= 0) return;
        columns[index].style.width = `${renderedWidth}px`;
        const key = keyAt(index);
        if (key) table.style.setProperty(`--table-column-width-${key}`, `${renderedWidth}px`);
      });
      columns[columnIndex].style.width = `${width}px`;
      if (columnKey) table.style.setProperty(`--table-column-width-${columnKey}`, `${width}px`);
      if (nextTotalWidth > 0) {
        table.style.width = `${nextTotalWidth}px`;
        table.style.minWidth = `${nextTotalWidth}px`;
        table.style.setProperty('--table-resize-total-width', `${nextTotalWidth}px`);
      }
      trace('browse-guide-commit', { columnKey, width, deltaX: latestDeltaX });
    };
    table.ownerDocument.addEventListener('pointermove', onMove);
    table.ownerDocument.addEventListener('pointerup', onUp);
    table.ownerDocument.addEventListener('pointercancel', onUp);
    return;
  }

  startTableColumnResize(event, startWidth, effectiveMinimum, maximumWidth, width => {
    const nextTotalWidth = totalWidth > 0 ? Math.max(1, totalWidth - startWidth + width) : 0;
    const column = columns[columnIndex];
    column.style.width = `${width}px`;
    if (columnKey) table.style.setProperty(`--table-column-width-${columnKey}`, `${width}px`);
    if (nextTotalWidth > 0) {
      table.style.width = `${nextTotalWidth}px`;
      table.style.minWidth = `${nextTotalWidth}px`;
      table.style.setProperty('--table-resize-total-width', `${nextTotalWidth}px`);
    }
  }, () => {});
}

export function startTableColumnResize(
  event: PointerEvent,
  startWidth: number,
  minimumWidth: number,
  maximumWidth: number,
  applyWidth: (width: number) => void,
  persist: () => void,
  autoFit?: (event: MouseEvent) => void,
): void {
  const resizeStartedAt = performance.now();
  const trace = (eventName: string, details: Record<string, unknown>): void => {
    console.info('[TableResizeTrace] ' + eventName + ' ' + JSON.stringify({
      ...details,
      elapsedMs: Number((performance.now() - resizeStartedAt).toFixed(1))
    }));
  };
  trace('pointerdown-handler', { handle: (event.currentTarget as HTMLElement)?.className, button: event.button, pointerId: event.pointerId, x: event.clientX, startWidth });
  if (event.button !== 0 || !Number.isFinite(startWidth)) return;
  // Do not cancel pointerdown: browsers suppress the native dblclick event
  // when its initiating pointerdown is canceled. The handle itself uses
  // user-select:none/touch-action:none to keep drag resizing clean.
  event.stopPropagation();

  const handle = event.currentTarget as HTMLElement;
  // Browse has a dedicated virtualized measurement that understands its
  // thumbnail and action-column offsets. All other tables share this handler.
  if (autoFit || !handle.closest('table.detail-native-table')) {
    const previous = autoFitHandlers.get(handle);
    if (previous) handle.removeEventListener('dblclick', previous);
    const onDoubleClick = (doubleClick: MouseEvent): void => {
      trace('shared-dblclick', { handle: handle.className, target: (doubleClick.target as HTMLElement)?.className });
      doubleClick.preventDefault();
      doubleClick.stopPropagation();
      if (autoFit) {
        autoFit(doubleClick);
        return;
      }
      const measured = measureColumnContentWidth(handle);
      if (measured !== null) applyWidth(Math.max(minimumWidth, Math.min(maximumWidth, measured)));
    };
    autoFitHandlers.set(handle, onDoubleClick);
    handle.addEventListener('dblclick', onDoubleClick);
  }

  const doc = handle.ownerDocument;
  const startX = event.clientX;
  const pointerId = event.pointerId;
  const onMove = (moveEvent: PointerEvent): void => {
    if (moveEvent.pointerId !== pointerId) return;
    trace('pointermove', { handle: handle.className, x: moveEvent.clientX, deltaX: moveEvent.clientX - startX });
    const width = Math.max(minimumWidth, Math.min(maximumWidth, Math.round(startWidth + moveEvent.clientX - startX)));
    applyWidth(width);
  };
  const cleanup = (): void => {
    doc.removeEventListener('pointermove', onMove);
    doc.removeEventListener('pointerup', onUp);
    doc.removeEventListener('pointercancel', onUp);
  };
  const onUp = (upEvent: PointerEvent): void => {
    if (upEvent.pointerId !== pointerId) return;
    trace('pointerup', { handle: handle.className, x: upEvent.clientX, deltaX: upEvent.clientX - startX });
    cleanup();
    persist();
  };

  doc.addEventListener('pointermove', onMove);
  doc.addEventListener('pointerup', onUp);
  doc.addEventListener('pointercancel', onUp);
}
