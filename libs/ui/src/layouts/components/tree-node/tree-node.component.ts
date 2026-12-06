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
  // Keep the original multicolour folder artwork for every chromatic status.
  // Only neutral greys use a solid override, because hue rotation cannot
  // reliably remove the orange/yellow tones from a multicolour gradient.
  protected readonly folderStatusColor = computed(() => {
    this.revision();
    const currentIcon = this.icon();
    if (currentIcon !== 'folderFilled' && currentIcon !== 'folderOpenFilled') return null;
    const colors = this.folderStatusColors();
    const status = this.expandabilityStatus();
    return colors[status] ?? colors.unverified;
  });

  protected readonly folderColorOverride = computed(() => {
    const color = this.folderStatusColor();
    if (!color) return null;

    // "No files or subfolders" needs an exact, clearly visible status tint.
    // Use the icon component's solid SVG fill instead of hue-rotating its
    // multicolour folder artwork; this also makes every selected color work.
    if (this.expandabilityStatus() === 'noContent') return color;

    const hex = color.replace('#', '');
    if (!/^[0-9a-f]{6}$/i.test(hex)) return null;
    const red = parseInt(hex.slice(0, 2), 16);
    const green = parseInt(hex.slice(2, 4), 16);
    const blue = parseInt(hex.slice(4, 6), 16);
    return Math.max(red, green, blue) - Math.min(red, green, blue) < 7 ? color : null;
  });

  protected readonly folderIconFilter = computed(() => {
    // A solid color override already paints the SVG paths directly.
    if (this.folderColorOverride()) return 'none';
    const color = this.folderStatusColor();
    if (!color) return 'none';
    const hex = color.replace('#', '');
    if (!/^[0-9a-f]{6}$/i.test(hex)) return 'none';
    const red = parseInt(hex.slice(0, 2), 16) / 255;
    const green = parseInt(hex.slice(2, 4), 16) / 255;
    const blue = parseInt(hex.slice(4, 6), 16) / 255;
    const max = Math.max(red, green, blue);
    const min = Math.min(red, green, blue);
    const delta = max - min;
    if (delta < 0.025) return 'none';

    let hue = 0;
    if (max === red) hue = 60 * (((green - blue) / delta) % 6);
    else if (max === green) hue = 60 * ((blue - red) / delta + 2);
    else hue = 60 * ((red - green) / delta + 4);
    if (hue < 0) hue += 360;
    const rotation = ((hue - 45 + 540) % 360) - 180;
    return `hue-rotate(${rotation}deg) saturate(1.35)`;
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
