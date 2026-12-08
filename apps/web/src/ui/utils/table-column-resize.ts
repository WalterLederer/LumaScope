/** Shared pointer-driven column resize interaction for all data tables. */
export function startTableColumnResize(
  event: PointerEvent,
  startWidth: number,
  minimumWidth: number,
  maximumWidth: number,
  applyWidth: (width: number) => void,
  persist: () => void,
): void {
  if (event.button !== 0 || !Number.isFinite(startWidth)) return;
  event.preventDefault();
  event.stopPropagation();

  const handle = event.currentTarget as HTMLElement;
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
