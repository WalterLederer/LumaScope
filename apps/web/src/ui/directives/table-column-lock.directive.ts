import { AfterViewInit, Directive, ElementRef, OnDestroy } from '@angular/core';

@Directive({
  selector: 'table[appTableColumnReorder]',
  standalone: true
})
export class TableColumnLockDirective implements AfterViewInit, OnDestroy {
  private observer: MutationObserver | null = null;
  private readonly lockedColumns = new Set<string>();
  private readonly buttons = new Map<string, HTMLButtonElement>();
  private readonly onColumnResizeCommit = (event: Event): void => {
    const key = (event as CustomEvent<{ columnKey?: string }>).detail?.columnKey;
    if (!key || !this.buttons.has(key)) return;
    const table = this.elementRef.nativeElement;
    const header = table.querySelector<HTMLTableCellElement>(`thead th[data-table-column-key="${CSS.escape(key)}"]`);
    if (!header) return;
    const width = header.getBoundingClientRect().width;
    if (!Number.isFinite(width) || width <= 0) return;
    // A user resize is itself the lock action: keep the resulting width fixed
    // and show the closed-lock state immediately.
    this.lockedColumns.add(key);
    table.classList.add('table-column-lock-active');
    this.buttons.get(key)?.classList.add('is-resized');
    this.updateButton(key);
    table.dispatchEvent(new CustomEvent('table-column-lock-change', {
      bubbles: true,
      detail: { columnKey: key, locked: true, width }
    }));
  };

  constructor(private readonly elementRef: ElementRef<HTMLTableElement>) {}

  ngAfterViewInit(): void {
    const table = this.elementRef.nativeElement;
    const view = table.ownerDocument.defaultView;
    if (!view) return;
    this.ensureButtons();
    table.addEventListener('table-column-resize-commit', this.onColumnResizeCommit);
    this.observer = new view.MutationObserver(() => this.ensureButtons());
    this.observer.observe(table, { childList: true, subtree: true });
  }

  ngOnDestroy(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.elementRef.nativeElement.removeEventListener('table-column-resize-commit', this.onColumnResizeCommit);
    this.buttons.clear();
    this.lockedColumns.clear();
  }

  private ensureButtons(): void {
    const table = this.elementRef.nativeElement;
    for (const [key, button] of this.buttons) {
      if (!button.isConnected || button.closest('table') !== table) this.buttons.delete(key);
    }
    for (const header of Array.from(table.querySelectorAll<HTMLTableCellElement>('thead th[data-table-column-key]'))) {
      const key = header.dataset['tableColumnKey'];
      if (!key || key === 'fill' || this.buttons.has(key)) continue;
      const column = table.querySelector<HTMLTableColElement>(`:scope > colgroup > col[data-table-column-key="${CSS.escape(key)}"]`);
      if (!column) continue;
      const button = table.ownerDocument.createElement('button');
      button.type = 'button';
      button.tabIndex = -1;
      button.className = 'table-column-lock';
      button.dataset['tableColumnLockKey'] = key;
      button.addEventListener('click', event => this.toggleColumn(event, key));
      header.appendChild(button);
      this.buttons.set(key, button);
      this.updateButton(key);
    }
  }

  private toggleColumn(event: MouseEvent, key: string): void {
    event.preventDefault();
    event.stopPropagation();
    const table = this.elementRef.nativeElement;
    const header = table.querySelector<HTMLTableCellElement>(`thead th[data-table-column-key="${CSS.escape(key)}"]`);
    const column = table.querySelector<HTMLTableColElement>(`:scope > colgroup > col[data-table-column-key="${CSS.escape(key)}"]`);
    if (!header || !column) return;

    const currentWidth = header.getBoundingClientRect().width;
    if (this.lockedColumns.has(key)) {
      this.lockedColumns.delete(key);
      table.style.removeProperty(`--table-column-width-${key}`);
      column.style.removeProperty('width');
      if (table.classList.contains('detail-native-table') && key === 'thumbnail') {
        table.style.removeProperty('width');
        table.style.removeProperty('min-width');
        table.style.removeProperty('--table-resize-total-width');
        table.classList.remove('table-column-resize-active');
      }
    } else {
      const width = header.getBoundingClientRect().width;
      if (!Number.isFinite(width) || width <= 0) return;
      this.lockedColumns.add(key);
      table.style.setProperty(`--table-column-width-${key}`, `${width}px`);
      column.style.width = `${width}px`;
    }
    table.classList.toggle('table-column-lock-active', this.lockedColumns.size > 0);
    this.updateButton(key);
    table.dispatchEvent(new CustomEvent('table-column-lock-change', {
      bubbles: true,
      detail: { columnKey: key, locked: this.lockedColumns.has(key), width: currentWidth }
    }));
  }

  private updateButton(key: string): void {
    const button = this.buttons.get(key);
    if (!button) return;
    const locked = this.lockedColumns.has(key);
    button.textContent = locked ? '🔒' : '';
    button.title = locked ? 'Unlock column width' : 'Lock column width';
    button.setAttribute('aria-label', locked ? `Unlock ${key} column width` : `Lock ${key} column width`);
    button.setAttribute('aria-pressed', String(locked));
    button.classList.toggle('is-locked', locked);
  }
}
