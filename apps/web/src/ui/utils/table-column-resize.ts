/** Shared pointer-driven column resize interaction for all data tables. */
const autoFitHandlers = new WeakMap<HTMLElement, (event: MouseEvent) => void>();

export function measureTableColumnContentWidth(table: HTMLTableElement, columnIndex: number): number | null {
  const context = table.ownerDocument.createElement('canvas').getContext('2d');
  if (!context) return null;
  const rows = Array.from(table.rows);
  const headerRows = rows.filter(row => row.parentElement?.tagName === 'THEAD');
  const dataRows = rows.filter(row => row.parentElement?.tagName !== 'THEAD' && !row.classList.contains('detail-virtual-spacer')).slice(0, 300);
  let maximum = 40;
  for (const row of [...headerRows, ...dataRows]) {
    const cell = row.cells.item(columnIndex);
    if (!cell || cell.hidden || cell.getClientRects().length === 0) continue;
    const style = table.ownerDocument.defaultView?.getComputedStyle(cell);
    context.font = style?.font ?? '12px sans-serif';
    const content = (cell.textContent ?? '').replace(/\\s+/g, ' ').trim();
    if (content) maximum = Math.max(maximum, context.measureText(content).width + 28);
  }
  return Math.min(1600, Math.ceil(maximum));
}

function measureColumnContentWidth(handle: HTMLElement): number | null {
  const header = handle.closest('th') as HTMLTableCellElement | null;
  const table = handle.closest('table') as HTMLTableElement | null;
  return header && table ? measureTableColumnContentWidth(table, header.cellIndex) : null;
}

export function startTableColumnResize(
  event: PointerEvent,
  startWidth: number,
  minimumWidth: number,
  maximumWidth: number,
  applyWidth: (width: number) => void,
  persist: () => void,
): void {
  if (event.button !== 0 || !Number.isFinite(startWidth)) return;
  // Do not cancel pointerdown: browsers suppress the native dblclick event
  // when its initiating pointerdown is canceled. The handle itself uses
  // user-select:none/touch-action:none to keep drag resizing clean.
  event.stopPropagation();

  const handle = event.currentTarget as HTMLElement;
  // Browse has a dedicated virtualized measurement that understands its
  // thumbnail and action-column offsets. All other tables share this handler.
  if (!handle.closest('table.detail-native-table')) {
    const previous = autoFitHandlers.get(handle);
    if (previous) handle.removeEventListener('dblclick', previous);
    const onDoubleClick = (doubleClick: MouseEvent): void => {
      doubleClick.preventDefault();
      doubleClick.stopPropagation();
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
    cleanup();
    persist();
  };

  doc.addEventListener('pointermove', onMove);
  doc.addEventListener('pointerup', onUp);
  doc.addEventListener('pointercancel', onUp);
}
