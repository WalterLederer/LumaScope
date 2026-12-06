import { NgTemplateOutlet } from '@angular/common';
import { AfterViewInit, ChangeDetectionStrategy, Component, computed, effect, ElementRef, input, OnDestroy, output, signal, TemplateRef, untracked, ViewChild, WritableSignal } from '@angular/core';
import { TreeNodeComponent } from '../tree-node/tree-node.component';
import { TreeNode } from '../tree-node/tree-node.component.types';
import { TreeLoadRequest } from './tree.component.types';

let treeComponentSequence = 0;

@Component({
  selector: 'ui-tree',
  imports: [TreeNodeComponent, NgTemplateOutlet],
  templateUrl: './tree.component.html',
  styleUrl: './tree.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class TreeComponent<T> implements AfterViewInit, OnDestroy {
  private readonly diagnosticInstanceId = ++treeComponentSequence;
  @ViewChild('treeSurface', { static: false }) private treeSurface?: ElementRef<HTMLElement>;
  @ViewChild('selectedPath', { static: false }) private selectedPath?: ElementRef<SVGPathElement>;
  @ViewChild('lastUsedPath', { static: false }) private lastUsedPath?: ElementRef<SVGPathElement>;
  private pathMutationObserver: MutationObserver | null = null;
  private pathResizeObserver: ResizeObserver | null = null;
  private pathUpdateFrame = 0;
  private pathSurface?: HTMLElement;
  readonly root = input.required<TreeNode<T>>();
  readonly folderStatusColors = input<{ unverified: string; normal: string; cacheOnly: string; empty: string; noContent?: string }>({ unverified: '#999999', normal: '#e0b52f', cacheOnly: '#3697e8', empty: '#d9534f', noContent: '#000000' });
  readonly lastUsedColor = input('#b7791f');
  readonly enableLoading = input(false);
  readonly menu = input<TemplateRef<unknown> | null>(null);
  readonly inlineActions = input(false);
  readonly reorderActions = input(false);
  readonly actionsColumnPosition = input<'left' | 'right'>('left');
  readonly selected = output<TreeNode<T>>();
  readonly hovered = output<TreeNode<T> | null>();
  readonly loadRequested = output<TreeLoadRequest<T>>();
  readonly action = output<TreeNode<T>>();
  readonly move = output<{ node: TreeNode<T>; direction: 'up' | 'down' }>();
  readonly contextMenuRequested = output<{ node: TreeNode<T>; event: MouseEvent }>();
  protected readonly treeRoot = signal<TreeNode<T> | null>(null);
  protected readonly treeRevision = signal(0);
  private readonly nodeRevisions = new Map<T, WritableSignal<number>>();
  protected readonly nodeRevision = (id: T): number => this.getNodeRevisionSignal(id)();
  private readonly getNodeRevisionSignal = (id: T): WritableSignal<number> => {
    let revision = this.nodeRevisions.get(id);
    if (revision === undefined) {
      revision = signal(0);
      this.nodeRevisions.set(id, revision);
    }
    return revision;
  };
  protected readonly isNodeOnSelectedPath = (node: TreeNode<T>): boolean => {
    this.nodeRevision(node.id);
    return node.isOnSelectedPath === true;
  };

  protected readonly isNodeSelected = (node: TreeNode<T>): boolean => {
    this.nodeRevision(node.id);
    return node.isSelected === true;
  };
  protected readonly hasOpenChildren = (node: TreeNode<T>): boolean => {
    this.nodeRevision(node.id);
    return node.children !== undefined && node.children.length > 0 && node.isOpen === true;
  };
  private readonly notifyTreeChanged = (changedIds?: Iterable<T>): void => {
    this.treeRevision.update(value => value + 1);
    const revision = this.treeRevision();
    if (revision <= 20 || revision % 25 === 0) {
      console.info('[TreeDiagnostics] TREE UPDATED', JSON.stringify({ instanceId: this.diagnosticInstanceId, revision, changedNodes: changedIds === undefined ? 'all' : Array.from(changedIds).length, totalNodes: this.countNodes(this.treeRoot()) }));
    }
    const root = this.treeRoot();
    if (root === null) return;
    const ids = changedIds === undefined ? [] : Array.from(changedIds);
    if (changedIds === undefined) {
      const activeIds = new Set<T>();
      const collect = (nodes: TreeNode<T>[]): void => {
        for (const node of nodes) {
          ids.push(node.id);
          activeIds.add(node.id);
          if (node.children?.length) collect(node.children);
        }
      };
      collect([root]);
      for (const id of this.nodeRevisions.keys()) {
        if (!activeIds.has(id)) this.nodeRevisions.delete(id);
      }
    }
    for (const id of ids) this.getNodeRevisionSignal(id).update(value => value + 1);
  };
  protected readonly folderStatusIconFilter = (status: 'unverified' | 'normal' | 'cacheOnly' | 'empty' | 'noContent'): string => {
    const color = (this.folderStatusColors()[status] ?? '#000000').toLocaleLowerCase();
    if (status === 'unverified') return 'grayscale(1) opacity(.72)';
    if (status === 'normal' && color === '#e0b52f') return 'sepia(1) saturate(2.2) hue-rotate(2deg)';
    if (status === 'cacheOnly' && color === '#3697e8') return 'hue-rotate(165deg) saturate(1.35)';
    if (status === 'empty' && color === '#d9534f') return 'sepia(1) saturate(5) hue-rotate(315deg)';
    if (status === 'noContent' && color === '#000000') return 'brightness(0)';
    const hex = color.replace('#', '');
    const red = parseInt(hex.slice(0, 2), 16) / 255;
    const green = parseInt(hex.slice(2, 4), 16) / 255;
    const blue = parseInt(hex.slice(4, 6), 16) / 255;
    const max = Math.max(red, green, blue);
    const min = Math.min(red, green, blue);
    const delta = max - min;

    // Hue rotation cannot turn the yellow folder artwork neutral: a grey
    // target has no meaningful hue, so explicitly remove the artwork's
    // saturation and scale its brightness to the selected grey level.
    if (delta < 0.025) {
      if (max === 0) return 'brightness(0)';
      return `grayscale(1) brightness(${Math.max(0.12, max / 0.75)})`;
    }

    let hue = 0;
    if (delta !== 0) {
      if (max === red) hue = 60 * (((green - blue) / delta) % 6);
      else if (max === green) hue = 60 * ((blue - red) / delta + 2);
      else hue = 60 * ((red - green) / delta + 4);
    }
    if (hue < 0) hue += 360;
    const rotation = ((hue - 45 + 540) % 360) - 180;
    return `hue-rotate(${rotation}deg) saturate(1.35)`;
  };

  protected readonly selectedPathColor = computed(() => {
    this.treeRevision();
    this.folderStatusColors();
    const findSelected = (nodes: TreeNode<T>[]): TreeNode<T> | undefined => {
      for (const node of nodes) {
        if (node.isSelected === true) return node;
        if (node.children !== undefined) {
          const selected = findSelected(node.children);
          if (selected) return selected;
        }
      }
      return undefined;
    };
    const root = this.treeRoot();
    const status = root === null ? undefined : findSelected([root])?.expandabilityStatus;
    switch (status) {
      case 'cacheOnly': return this.folderStatusColors().cacheOnly;
      case 'empty': return this.folderStatusColors().empty;
      case 'noContent': return this.folderStatusColors().noContent ?? '#000000';
      case 'normal': return this.folderStatusColors().normal;
      default: return this.folderStatusColors().normal;
    }
  });

  protected readonly isNodeOnLastUsedPath = (node: TreeNode<T>): boolean => {
    this.nodeRevision(node.id);
    return node.isOnLastUsedPath === true;
  };

  ngAfterViewInit(): void {
    console.info('[TreeDiagnostics] TREE MOUNTED', JSON.stringify({ instanceId: this.diagnosticInstanceId, rootNodes: this.countNodes(this.treeRoot()) }));
    const surface = this.treeSurface?.nativeElement;
    if (!surface) return;
    // The guide is a separate SVG layer. Coalesce tree mutations and the
    // end of the expand/collapse animation into direct SVG geometry updates.
    this.pathSurface = surface;
    surface.addEventListener('animationend', this.scheduleSelectedPathGeometry);
    surface.addEventListener('transitionend', this.scheduleSelectedPathGeometry);
    this.pathMutationObserver = new MutationObserver(() => this.scheduleSelectedPathGeometry());
    this.pathMutationObserver.observe(surface, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
    this.pathResizeObserver = new ResizeObserver(() => this.scheduleSelectedPathGeometry());
    this.pathResizeObserver.observe(surface);
    this.scheduleSelectedPathGeometry();
  }

  ngOnDestroy(): void {
    console.info('[TreeDiagnostics] TREE DESTROYED', JSON.stringify({ instanceId: this.diagnosticInstanceId, rootNodes: this.countNodes(this.treeRoot()) }));
    this.pathMutationObserver?.disconnect();
    this.pathResizeObserver?.disconnect();
    this.pathSurface?.removeEventListener('animationend', this.scheduleSelectedPathGeometry);
    this.pathSurface?.removeEventListener('transitionend', this.scheduleSelectedPathGeometry);
    if (this.pathUpdateFrame !== 0) cancelAnimationFrame(this.pathUpdateFrame);
  }

  private readonly countNodes = (root: TreeNode<T> | null): number => {
    if (root === null) return 0;
    let count = 0;
    const visit = (nodes: TreeNode<T>[]): void => {
      for (const node of nodes) {
        count++;
        if (node.children?.length) visit(node.children);
      }
    };
    visit([root]);
    return count;
  };

  private readonly scheduleSelectedPathGeometry = (): void => {
    if (this.pathUpdateFrame !== 0) return;
    this.pathUpdateFrame = requestAnimationFrame(() => {
      this.pathUpdateFrame = 0;
      this.updateSelectedPathGeometry();
    });
  };

  private readonly updateSelectedPathGeometry = (): void => {
    const surface = this.treeSurface?.nativeElement;
    const selectedPath = this.selectedPath?.nativeElement;
    const lastUsedPath = this.lastUsedPath?.nativeElement;
    if (!surface || !selectedPath || !lastUsedPath) return;
    const surfaceRect = surface.getBoundingClientRect();

    const buildPath = (selector: string, lastUsed = false): string => {
      const branches = Array.from(surface.querySelectorAll<HTMLElement>(selector));
      const points = branches
        .map(branch => {
          const row = branch.querySelector<HTMLElement>(':scope > ui-tree-node');
          if (!row) return null;
          const disclosure = row.querySelector<HTMLElement>('.expand-indicator, .expand-placeholder');
          if (!disclosure) return null;

          const disclosureRect = disclosure.getBoundingClientRect();
          const rowRect = row.getBoundingClientRect();
          if (rowRect.height === 0 || disclosureRect.width === 0) return null;

          // The normal guide is anchored to the open/close indicator (or its
          // placeholder) in THIS row. The Last used guide shares that anchor
          // and sits exactly 4px further left. A level change therefore follows
          // the disclosure position of the same row, never the preceding row.
          let depth = 0;
          let ancestor = branch.parentElement?.closest<HTMLElement>('.tree-branch');
          while (ancestor !== null && ancestor !== undefined) {
            depth++;
            ancestor = ancestor.parentElement?.closest<HTMLElement>('.tree-branch');
          }

          return {
            depth,
            x: disclosureRect.left - surfaceRect.left - 4 + (lastUsed ? -4 : 0),
            y: rowRect.top + rowRect.height * 0.5 - surfaceRect.top
          };
        })
        .filter((point): point is { depth: number; x: number; y: number } => point !== null)
        .sort((a, b) => a.depth - b.depth || a.y - b.y);

      if (points.length < 2) return '';
      let path = `M ${points[0].x} ${points[0].y}`;
      for (let index = 1; index < points.length; index++) {
        const previous = points[index - 1];
        const current = points[index];

        // First reach the centre of the current row on the previous level.
        // Move right only when this row's own icon is further right.
        path += ` L ${previous.x} ${current.y}`;
        if (current.x > previous.x + 0.5) {
          path += ` L ${current.x} ${current.y}`;
        } else if (current.x < previous.x - 0.5) {
          // Keep the guide aligned if the actual row geometry moves left.
          path += ` L ${current.x} ${current.y}`;
        }
      }
      return path;
    };

    selectedPath.setAttribute('d', buildPath('.tree-branch.selected-path, .tree-branch.selected-node'));
    lastUsedPath.setAttribute('d', buildPath('.tree-branch.last-used-path', true));
  };

  private readonly pendingExpandability = new Map<T, TreeNode<T>['expandabilityStatus']>();

  constructor() {
    console.info('[TreeDiagnostics] TREE CONSTRUCTED', JSON.stringify({ instanceId: this.diagnosticInstanceId }));
    effect(() => {
      const incoming = this.root();
      const current = untracked(() => this.treeRoot());
      const merged = current === null ? incoming : this.mergeTreeState(incoming, current);
      // Background checks can finish while a restored tree is still being
      // emitted. Apply those results as soon as the corresponding nodes exist.
      for (const [id, state] of this.pendingExpandability) {
        const target = this.findTreeNode([merged], id);
        if (target === null) continue;
        target.expandabilityStatus = state;
        target.hasChildren = state === 'normal' || state === 'cacheOnly';
        target.hasChildrenChecked = state !== 'unverified';
        this.pendingExpandability.delete(id);
      }
      if (current === null) this.treeRoot.set(merged);
      else this.notifyTreeChanged();
    });
  }

  /** Merge new input into existing node objects, preserving stable identities. */
  private readonly mergeTreeState = (incoming: TreeNode<T>, current: TreeNode<T>): TreeNode<T> => {
    const previousChildren = current.children ?? [];
    const previousById = new Map(previousChildren.map(child => [child.id, child]));
    const children = incoming.children === undefined ? current.children : incoming.children.map(child => {
      const previous = previousById.get(child.id);
      return previous === undefined ? child : this.mergeTreeState(child, previous);
    });
    const merged = {
      ...incoming,
      isOpen: current.isOpen ?? incoming.isOpen,
      isLoading: current.isLoading ?? incoming.isLoading,
      // Explicit selection state from rebuilt data takes precedence over stale UI state.
      isSelected: incoming.isSelected ?? current.isSelected,
      isOnLastUsedPath: incoming.isOnLastUsedPath ?? current.isOnLastUsedPath,
      children,
      hasChildren: current.hasChildrenChecked === true ? current.hasChildren : incoming.hasChildren ?? current.hasChildren,
      hasChildrenChecked: current.hasChildrenChecked ?? incoming.hasChildrenChecked,
      expandabilityStatus: current.hasChildrenChecked === true ? current.expandabilityStatus : incoming.expandabilityStatus ?? current.expandabilityStatus
    };
    Object.assign(current, merged);
    return current;
  };

  /** Publish in-place mutations, or replace the root if a new one was prepared. */
  readonly updateTreeSnapshot = (root: TreeNode<T>, changedIds?: Iterable<T>): void => {
    if (this.treeRoot() !== root) this.treeRoot.set(root);
    this.notifyTreeChanged(changedIds);
  };

  /** Return the live tree state; callers must publish mutations with updateTreeSnapshot. */
  readonly getTreeSnapshot = (): TreeNode<T> | null => this.treeRoot();

  /** Clear only the guide markers; preserve selection and every expanded/loaded node. */
  readonly clearSelectedPathGuide = (): void => {
    const root = this.treeRoot();
    if (root === null) return;
    const changed: T[] = [];
    const clear = (nodes: TreeNode<T>[]): void => {
      for (const node of nodes) {
        if (node.isOnSelectedPath === true) {
          node.isOnSelectedPath = false;
          changed.push(node.id);
        }
        if (node.children?.length) clear(node.children);
      }
    };
    clear([root]);
    if (changed.length > 0) this.notifyTreeChanged(changed);
  };

  /** Apply a complete probe batch directly to the affected node objects. */
  readonly updateNodeExpandabilities = (
    updates: Array<{ id: T; status: 'normal' | 'cacheOnly' | 'empty' | 'noContent' }>
  ): void => {
    if (updates.length === 0) return;
    const root = this.treeRoot();
    if (root === null) {
      for (const update of updates) this.pendingExpandability.set(update.id, update.status);
      return;
    }

    const remaining = new Map<T, 'normal' | 'cacheOnly' | 'empty' | 'noContent'>();
    const changed: T[] = [];
    for (const update of updates) remaining.set(update.id, update.status);
    const apply = (nodes: TreeNode<T>[]): void => {
      for (const node of nodes) {
        const status = remaining.get(node.id);
        if (status !== undefined) {
          if (node.expandabilityStatus !== status || node.hasChildren !== (status === 'normal' || status === 'cacheOnly') || node.hasChildrenChecked !== true) {
            node.expandabilityStatus = status;
            node.hasChildren = status === 'normal' || status === 'cacheOnly';
            node.hasChildrenChecked = true;
            changed.push(node.id);
          }
          remaining.delete(node.id);
        }
        if (node.children?.length) apply(node.children);
      }
    };
    apply([root]);

    for (const update of updates) {
      const status = remaining.get(update.id);
      if (status !== undefined) this.pendingExpandability.set(update.id, status);
      else this.pendingExpandability.delete(update.id);
    }
    if (changed.length > 0) this.notifyTreeChanged(changed);
  };

  /** Update one node without replacing its loaded children. */
  readonly updateNodeExpandability = (id: T, status: 'normal' | 'cacheOnly' | 'empty' | 'noContent'): void => {
    this.updateNodeExpandabilities([{ id, status }]);
  };

  readonly updateNode = (node: TreeNode<T>) => {
    const root = this.treeRoot();
    if (root === null) return;
    const target = this.findTreeNode([root], node.id);
    if (target === null) return;
    target.isLoading = false;
    target.isOpen = node.isOpen ?? (node.children !== undefined && node.children.length > 0);
    target.label = node.label;
    target.closedIcon = node.closedIcon;
    target.openIcon = node.openIcon;
    target.isSelected = node.isSelected;
    target.isOnSelectedPath = node.isOnSelectedPath;
    target.isOnLastUsedPath = node.isOnLastUsedPath;
    target.children = node.children;
    target.hasChildren = node.hasChildren;
    target.hasChildrenChecked = node.hasChildrenChecked;
    target.expandabilityStatus = node.expandabilityStatus;
    this.notifyTreeChanged([target.id]);
  };

  /** Replace the loaded children of one node while preserving their current UI state. */
  readonly updateNodeChildren = (id: T, children: TreeNode<T>[]): void => {
    const root = this.treeRoot();
    if (root === null) return;
    const target = this.findTreeNode([root], id);
    if (target === null || target.children === undefined) return;
    const previousById = new Map(target.children.map(child => [child.id, child]));
    target.children = children.map(child => {
      const previous = previousById.get(child.id);
      return previous === undefined ? child : this.mergeTreeState(child, previous);
    });
    this.notifyTreeChanged([target.id]);
  };

  /** Insert or replace the synthetic Last used row without reloading real directory children. */
  readonly upsertNodeChild = (parentId: T, child: TreeNode<T>): void => {
    const root = this.treeRoot();
    if (root === null) return;
    const parent = this.findTreeNode([root], parentId);
    if (parent === null || parent.children === undefined) return;
    const index = parent.children.findIndex(item => item.lastUsedShortcut === true);
    if (index >= 0) parent.children[index] = this.mergeTreeState(child, parent.children[index]);
    else parent.children.unshift(child);
    this.notifyTreeChanged([parent.id]);
  };

  protected readonly nodeSelected = (node: TreeNode<T>) => {
    const root = this.treeRoot();
    if (root === null) return;
    const target = this.findTreeNode([root], node.id);
    if (target === null) return;
    const wasSelected = target.isSelected === true;
    const changed = this.resetNodeSelection([root]);
    // Rebuild the complete guide from the current tree. Keeping the old
    // isOnSelectedPath flags would leave stale SVG segments after navigation.
    const isRootNode = String(target.id) === '';
    if (!isRootNode) {
      this.markSelectedPath([root], target.id, changed);
      // Clicking an already-selected row only expands/collapses it. Emitting
      // selection again would redundantly navigate and refresh the gallery.
      target.isSelected = target.lastUsedShortcut !== true;
      if (!wasSelected) this.selected.emit(target);
    }
    changed.add(target.id);
    this.toggleNode(target, root);
    this.notifyTreeChanged(changed);
  };

  protected readonly nodeContextMenu = (request: { node: TreeNode<T>; event: MouseEvent }): void => {
    const root = this.treeRoot();
    if (root === null) return;
    const target = this.findTreeNode([root], request.node.id);
    if (target === null || String(target.id) === '') return;
    const changed = this.resetNodeSelection([root]);
    target.isSelected = true;
    changed.add(target.id);
    this.notifyTreeChanged(changed);
    // Context-menu selection must not trigger the normal folder-navigation
    // output; it only updates the visual selection before opening the menu.
    this.contextMenuRequested.emit({ node: target, event: request.event });
  };

  private readonly findTreeNode = (nodes: TreeNode<T>[], id: T): TreeNode<T> | null => {
    for (const node of nodes) {
      if (node.id === id) return node;
      if (node.children !== undefined && node.children.length > 0) {
        const result = this.findTreeNode(node.children, id);
        if (result !== null) return result;
      }
    }
    return null;
  };

  private readonly resetNodeSelection = (nodes: TreeNode<T>[], changed = new Set<T>()): Set<T> => {
    for (const node of nodes) {
      if (node.isSelected === true || node.isOnSelectedPath === true) {
        node.isSelected = false;
        node.isOnSelectedPath = false;
        changed.add(node.id);
      }
      if (node.children !== undefined && node.children.length > 0) this.resetNodeSelection(node.children, changed);
    }
    return changed;
  };

  /** Mark only the ancestors of the newly selected node as its path. */
  private readonly markSelectedPath = (nodes: TreeNode<T>[], selectedId: T, changed: Set<T>): boolean => {
    for (const node of nodes) {
      if (node.id === selectedId) {
        node.isSelected = true;
        changed.add(node.id);
        return true;
      }
      const hasSelectedDescendant = node.children !== undefined
        && this.markSelectedPath(node.children, selectedId, changed);
      if (hasSelectedDescendant) {
        // The synthetic My PC root is only a container; the visible guide
        // starts at the favourite root below it.
        node.isOnSelectedPath = String(node.id) !== '';
        changed.add(node.id);
        return true;
      }
    }
    return false;
  };

  private readonly toggleNode = (node: TreeNode<T>, root: TreeNode<T>) => {
    if (node.isLoading || node.hasChildren === false) return;
    if (node.isOpen === true) { node.isOpen = false; return; }
    if (node.children !== undefined) { node.isOpen = true; return; }
    if (this.enableLoading()) {
      node.isLoading = true;
      this.loadRequested.emit({ node, root });
      return;
    }
    node.isOpen = true;
  };
}
