import { CdkMenuTrigger } from '@angular/cdk/menu';
import { ChangeDetectionStrategy, Component, computed, input, OnDestroy, OnInit, output, TemplateRef } from '@angular/core';
import { IconComponent, TextComponent } from '../../../content';
import { StopPropagation } from '../../../dom';
import { TreeNode } from './tree-node.component.types';

let treeNodeCreated = 0;
let treeNodeDestroyed = 0;
let treeNodeLive = 0;

@Component({
  selector: 'ui-tree-node',
  imports: [
    IconComponent,
    StopPropagation,
    CdkMenuTrigger,
    TextComponent
  ],
  templateUrl: './tree-node.component.html',
  styleUrl: './tree-node.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[style.--level-offset]': 'offset()',
    '[class.selected]': 'isSelected()',
    '[class.group-start]': 'node().groupStart === true',
    '[class.last-used-shortcut]': 'node().lastUsedShortcut === true',
    '(click)': 'onClick()',
    '(mouseenter)': 'hovered.emit(node())',
    '(mouseleave)': 'hovered.emit(null)',
    '(contextmenu)': 'onContextMenu($event)'
  }
})
export class TreeNodeComponent<T> implements OnInit, OnDestroy {
  readonly node = input.required<TreeNode<T>>();
  readonly folderStatusColors = input<{ unverified: string; normal: string; cacheOnly: string; empty: string; noContent?: string }>({
    unverified: '#999999', normal: '#e0b52f', cacheOnly: '#3697e8', empty: '#d9534f', noContent: '#000000'
  });

  ngOnInit(): void {
    treeNodeCreated++;
    treeNodeLive++;
    if (treeNodeCreated <= 20 || treeNodeCreated % 25 === 0) {
      console.info('[TreeDiagnostics] NODE CREATED', JSON.stringify({ created: treeNodeCreated, destroyed: treeNodeDestroyed, live: treeNodeLive, id: String(this.node().id) }));
    }
  }

  ngOnDestroy(): void {
    treeNodeDestroyed++;
    treeNodeLive--;
    if (treeNodeDestroyed <= 20 || treeNodeDestroyed % 25 === 0) {
      console.info('[TreeDiagnostics] NODE DESTROYED', JSON.stringify({ created: treeNodeCreated, destroyed: treeNodeDestroyed, live: treeNodeLive, id: String(this.node().id) }));
    }
  }
  /** Invalidates this OnPush row when its mutable tree node changes. */
  readonly revision = input(0);

  readonly level = input.required<number>();

  readonly menu = input<TemplateRef<unknown> | null>(null);
  readonly rowNumber = input<number | null>(null);

  readonly inlineActions = input(false);
  readonly reorderActions = input(false);
  readonly actionsColumnPosition = input<'left' | 'right'>('left');

  readonly pressed = output<TreeNode<T>>();

  readonly hovered = output<TreeNode<T> | null>();

  readonly action = output<TreeNode<T>>();
  readonly move = output<{ node: TreeNode<T>; direction: 'up' | 'down' }>();
  readonly contextMenuRequested = output<{ node: TreeNode<T>; event: MouseEvent }>();

  protected readonly offset = computed(() => `calc(${this.level()} * var(--dim-medium) * 3 + var(--dim-medium))`);

  protected readonly icon = computed(() => {
    this.revision();
    const node = this.node();

    if (node.isLoading) {
      return 'arrowClockwise';
    }

    return node.isOpen === true ? node.openIcon : node.closedIcon;
  });

  protected readonly isSelected = computed(() => {
    this.revision();
    return this.node().isSelected === true;
  });

  protected readonly expandabilityStatus = computed(() => {
    this.revision();
    return this.node().expandabilityStatus ?? 'unverified';
  });
  // Folder status icons use the exact configured colour. The icon component
  // disables its multicolour gradient when this override is present, avoiding
  // hue/filter approximations that leave orange artwork visible on grey.
  protected readonly folderColorOverride = computed(() => {
    this.revision();
    const currentIcon = this.icon();
    if (currentIcon !== 'folderFilled' && currentIcon !== 'folderOpenFilled') return null;
    const colors = this.folderStatusColors();
    const status = this.expandabilityStatus();
    return colors[status] ?? colors.unverified;
  });

  protected readonly isRootNode = (): boolean => String(this.node().id) === ''; 

  protected readonly onClick = () => this.pressed.emit(this.node());

  protected readonly onContextMenu = (event: MouseEvent): void => {
    if (this.isRootNode()) return;
    this.contextMenuRequested.emit({ node: this.node(), event });
  };

  protected readonly onAction = (event: Event) => {
    event.stopPropagation();
    this.action.emit(this.node());
  };

  protected readonly onMove = (event: Event, direction: 'up' | 'down') => {
    event.stopPropagation();
    this.move.emit({ node: this.node(), direction });
  };
}
