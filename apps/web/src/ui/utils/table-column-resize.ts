/** Shared pointer-driven column resize interaction for all data tables. */
const autoFitHandlers = new WeakMap<HTMLElement, (event: MouseEvent) => void>();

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
      context.font = style?.font ?? '12px sans-serif';
      const content = (cell.textContent ?? '').replace(/\s+/g, ' ').trim();
      let contentWidth = content ? context.measureText(content).width : 0;

      // Form controls do not contribute their displayed value to textContent.
      // Measure editable inputs by their current value (or placeholder), and
      // selects by their widest option so autofit accounts for the real control.
      const controls = Array.from(cell.querySelectorAll('input, select, textarea')) as Array<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>;
      for (const control of controls) {
        const controlStyle = table.ownerDocument.defaultView?.getComputedStyle(control);
        context.font = controlStyle?.font ?? style?.font ?? '12px sans-serif';
        let controlText = '';
        if (control.tagName === 'SELECT') {
          const select = control as HTMLSelectElement;
          const options = Array.from(select.options);
          controlText = options.reduce((widest, option) =>
            context.measureText(option.textContent?.trim() ?? '').width > context.measureText(widest).width
              ? (option.textContent?.trim() ?? '')
              : widest, '');
        } else if (control.tagName === 'INPUT' || control.tagName === 'TEXTAREA') {
          const textControl = control as HTMLInputElement | HTMLTextAreaElement;
          controlText = textControl.value || textControl.placeholder || '';
        }
        const horizontalChrome = controlStyle
          ? (Number.parseFloat(controlStyle.paddingLeft) || 0)
            + (Number.parseFloat(controlStyle.paddingRight) || 0)
            + (Number.parseFloat(controlStyle.borderLeftWidth) || 0)
            + (Number.parseFloat(controlStyle.borderRightWidth) || 0)
          : 16;
        const arrowAllowance = control.tagName === 'SELECT' ? 24 : 0;
        contentWidth = Math.max(contentWidth, context.measureText(controlText).width + horizontalChrome + arrowAllowance);
      }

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

export function startTableColumnResize(
  event: PointerEvent,
  startWidth: number,
  minimumWidth: number,
  maximumWidth: number,
  applyWidth: (width: number) => void,
  persist: () => void,
  autoFit?: (event: MouseEvent) => void,
): void {
  console.info('[TableResizeTrace] pointerdown-handler', { handle: (event.currentTarget as HTMLElement)?.className, button: event.button, pointerId: event.pointerId, x: event.clientX, startWidth });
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
      console.info('[TableResizeTrace] shared-dblclick', { handle: handle.className, target: (doubleClick.target as HTMLElement)?.className });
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
    console.info('[TableResizeTrace] pointermove', { handle: handle.className, x: moveEvent.clientX });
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
    console.info('[TableResizeTrace] pointerup', { handle: handle.className, x: upEvent.clientX });
    cleanup();
    persist();
  };

  doc.addEventListener('pointermove', onMove);
  doc.addEventListener('pointerup', onUp);
  doc.addEventListener('pointercancel', onUp);
}
