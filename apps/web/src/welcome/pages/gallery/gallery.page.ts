import { CdkMenu, CdkMenuItem } from '@angular/cdk/menu';
import { Dialog } from '@angular/cdk/dialog';
import { AsyncPipe, DOCUMENT } from '@angular/common';
import { afterNextRender, ChangeDetectionStrategy, Component, computed, effect, HostListener, inject, input, output, signal, viewChild } from '@angular/core';
import { Router } from '@angular/router';
import {
  ConfirmationDialogComponent,
  IconComponent,
  PopupMenuComponent,
  SidePanelComponent,
  TextComponent,
  TreeComponent,
  TreeLoadRequest,
  TreeNode,
  VerticalStackComponent, ButtonTooltipDirective} from '@light-matter/ui';
import { defaultThumbnailSize, Desktop, FileInfo, SortDirection, SortType, supportedFileExtensions, pathEqualsIgnoreCase, isPathEqualOrDescendant } from 'internal-api';
import { distinctUntilChanged, firstValueFrom, map, shareReplay, switchMap, take } from 'rxjs';
import { ImageGridComponent } from '../../../gallery/components/image-grid/image-grid.component';
import { GalleryLocations } from '../../../gallery/services/gallery-locations/gallery-locations';
import { GalleryState } from '../../../gallery/services/gallery-state/gallery-state';
import { GalleryCacheBuild } from '../../../gallery/services/gallery-cache-build/gallery-cache-build';
import { Configuration } from '../../../system/services/configuration/configuration';
import { ProcessManager } from '../../../ipc/process-manager';
import { defaultSortMode, treeNode } from '../../../gallery/services/gallery-state/gallery-state.types';
import { Dialogs } from '../../../ipc/dialogs';
import { DefaultPipe } from '../../../system/pipes/default/default.pipe';
import { ViewNavigator } from '../../../viewer/services/view-navigator/view-navigator';
import { Keyboard } from '../../../system/services/keyboard/keyboard';

const defaultFavoriteFolderStatusColors = {
  unverified: '#999999',
  normal: '#e0b52f',
  cacheOnly: '#3697e8',
  empty: '#d9534f',
  noContent: '#000000'
} as const;

@Component({
  selector: 'app-gallery',
  imports: [
    AsyncPipe,
    ImageGridComponent,
    SidePanelComponent,
    TreeComponent,
    CdkMenu,
    CdkMenuItem,
    IconComponent,
    PopupMenuComponent,
    TextComponent,
    DefaultPipe,
    VerticalStackComponent,
    ButtonTooltipDirective
  ],
  templateUrl: './gallery.page.html',
  styleUrl: './gallery.page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class GalleryPage {
  /* DI */
  private readonly document = inject(DOCUMENT);

  private readonly keyboard = inject(Keyboard);

  private readonly desktopApi = (this.document.defaultView as unknown as { desktop?: Desktop } | null)?.desktop;

  private readonly galleryState = inject(GalleryState);
  protected readonly directoryRefreshProgress = this.galleryState.directoryRefreshProgress;
  protected readonly cancelDirectoryRefresh = (): void => this.galleryState.cancelDirectoryRefresh();


  protected readonly galleryCacheBuild = inject(GalleryCacheBuild);

  private readonly dialogs = inject(Dialogs);

  private readonly dialog = inject(Dialog);

  private readonly processManager = inject(ProcessManager);

  private readonly galleryLocations = inject(GalleryLocations);

  private readonly configuration = inject(Configuration);

  readonly router = inject(Router);

  readonly viewNavigator = inject(ViewNavigator);

  readonly imageSelected = output<FileInfo>();

  readonly selectedImagePathChanged = output<string | null>();

  readonly locationSelected = output<void>();

  readonly showFolderTree = input(true);

  readonly showImageGrid = input(true);
  readonly selectedImagePath = input<string | null>(null);
  readonly selectionVisibilityActive = input(false);
  readonly previewVisibilityActive = input(true);
  readonly actionsColumnPosition = signal<'left' | 'right'>('left');
  protected readonly toggleActionsColumnPosition = (): void => {
    const nextPosition = this.actionsColumnPosition() === 'left' ? 'right' : 'left';
    this.actionsColumnPosition.set(nextPosition);
    this.configuration.updateSystemConfig({ galleryFavoritesActionsColumnPosition: nextPosition });
  };


  protected readonly tree = viewChild(TreeComponent);
  private readonly imageGrid = viewChild(ImageGridComponent);
  readonly browseFolderCount = computed(() => this.imageGrid()?.browseFolders().length ?? 0);
  readonly selectedBrowseFolderPosition = computed(() => this.imageGrid()?.selectedBrowseFolderPosition() ?? 0);

  

  protected readonly defaultSortMode = defaultSortMode();

  protected readonly defaultThumbnailSize = defaultThumbnailSize;

  protected readonly openCaptureWindow = async (): Promise<void> => {
    await this.desktopApi?.CapturePreviewWindow.open();
  };

  @HostListener('document:keydown', ['$event'])
  protected readonly onMainWindowShortcut = (event: KeyboardEvent): void => {
    // F6 switches directly between the Favorites tree and the Browse list.
    // These are the two primary navigation panes; cycling through every
    // toolbar/header control with Tab is neither necessary nor practical.
    if (event.code === 'F6' && !event.repeat && !event.ctrlKey && !event.altKey && !event.metaKey
      && !this.keyboard.isTextInputTarget(event) && this.showFolderTree() && this.showImageGrid()) {
      const active = this.document.activeElement;
      const focusIsInTree = active instanceof Element && !!active.closest('.gallery-folder-tree');
      if (focusIsInTree) {
        const browseHost = this.document.querySelector<HTMLElement>('app-image-grid app-images');
        if (browseHost) {
          event.preventDefault();
          browseHost.focus({ preventScroll: true });
          return;
        }
      } else {
        const treeHost = this.document.querySelector<HTMLElement>('.gallery-folder-tree .tree-branch.root-folder > ui-tree-node');
        if (treeHost) {
          event.preventDefault();
          treeHost.focus({ preventScroll: true });
          return;
        }
      }
    }
    if (event.code === 'KeyL') {
      console.info('[GalleryShortcutTrace] ' + JSON.stringify({
        type: 'keydown',
        repeat: event.repeat,
        shift: event.shiftKey,
        ctrl: event.ctrlKey,
        alt: event.altKey,
        meta: event.metaKey,
        textInputTarget: this.keyboard.isTextInputTarget(event),
        target: event.target instanceof Element ? event.target.tagName + (event.target.className ? '.' + String(event.target.className).trim().replace(/\\s+/g, '.') : '') : null,
        imageViewMounted: !!this.document.querySelector('app-image-view'),
        previewVisibilityActive: this.previewVisibilityActive(),
        time: Math.round(this.document.defaultView?.performance.now() ?? 0)
      }));
    }
    if (event.repeat || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.code !== 'KeyL' && event.code !== 'KeyS') return;
    if (this.keyboard.isTextInputTarget(event)) return;
    // The main Gallery instance owns the L shortcut even while another
    // Image View sidebar tab is active. The compact tree-only Gallery instance
    // must not register the same shortcut.
    if (event.code === 'KeyL' && !this.showImageGrid()) return;
    // Capture shortcut S remains limited to the visible Gallery view.
    if (event.code === 'KeyS' && !this.previewVisibilityActive()) return;
    event.preventDefault();
    if (event.code === 'KeyL') {
      const api = this.desktopApi?.MapWindow;
      if (!api) return;
      this.galleryState.selectedLocation().pipe(take(1)).subscribe(folderPath => {
        void api.open(null, null, undefined, null, folderPath);
      });
    } else {
      void this.openCaptureWindow();
    }
  };

  @HostListener('document:keyup', ['$event'])
  protected readonly onCaptureShortcut = (event: KeyboardEvent): void => {
    const key = event.key.toLowerCase();
    if (event.repeat || event.ctrlKey || event.altKey || event.metaKey) return;
    if (!(key === 'c' && event.shiftKey)) return;
    if (this.keyboard.isTextInputTarget(event)) return;
    // The Image View component remains mounted while its Gallery tab is hidden.
    // Only defer to it while this Gallery instance is actually inactive.
    if (!this.previewVisibilityActive()) return;
    event.preventDefault();
    void this.openCaptureWindow();
  };

  /* State */
  readonly selectedLocation$ = this.galleryState.selectedLocation();

  readonly canNavigateBack = this.galleryState.canNavigateBack;
  readonly canNavigateForward = this.galleryState.canNavigateForward;

  protected readonly navigateBack = (): void => this.galleryState.navigateBack();
  protected readonly navigateForward = (): void => this.galleryState.navigateForward();

  readonly autoSortFavorites$ = this.galleryLocations.autoSortFavorites();

  protected readonly showLastUsedPath = signal(false);
  protected readonly folderStatusColors = signal<{ unverified: string; normal: string; cacheOnly: string; empty: string; noContent: string }>({ ...defaultFavoriteFolderStatusColors });
  protected readonly lastUsedColor = signal('#b7791f');
  protected readonly favoriteFolderRowHeight = signal(28);
  protected readonly hasLastUsedPath = signal(false);

  private selectedTreeRestoreId = 0;
  /** Prevent overlapping path restorations from probing the same directory repeatedly. */
  private readonly folderProbeInFlight = new Set<string>();
  private readonly pendingFolderProbeUpdates = new Map<string, 'normal' | 'cacheOnly' | 'empty' | 'noContent'>();
  private folderProbeUpdateFrame = 0;

  /** Keep completed probe results until the tree view is actually available. */
  private readonly flushFolderProbeTreeUpdates = (): void => {
    if (this.folderProbeUpdateFrame !== 0 || this.pendingFolderProbeUpdates.size === 0 || !this.tree()) return;

    this.folderProbeUpdateFrame = requestAnimationFrame(() => {
      this.folderProbeUpdateFrame = 0;
      const tree = this.tree();
      if (!tree || this.pendingFolderProbeUpdates.size === 0) return;
      const batch = Array.from(this.pendingFolderProbeUpdates, ([id, status]) => ({ id, status }));
      this.pendingFolderProbeUpdates.clear();
      tree.updateNodeExpandabilities(batch);
    });
  };

  private readonly queueFolderProbeTreeUpdates = (
    updates: Array<{ id: string; status: 'normal' | 'cacheOnly' | 'empty' | 'noContent' }>
  ): void => {
    for (const update of updates) this.pendingFolderProbeUpdates.set(update.id, update.status);
    this.flushFolderProbeTreeUpdates();
  };

  readonly galleryRoot$ = this.galleryState.galleryRoot().pipe(
    // GalleryState also emits when selectedLocation changes because the
    // configuration stream contains both favorites and the current folder.
    // Only a real favorite-list change is allowed to replace the tree input.
    distinctUntilChanged((previous, current) => {
      const previousIds = (previous.children ?? []).map(node => node.id);
      const currentIds = (current.children ?? []).map(node => node.id);
      return previousIds.length === currentIds.length
        && previousIds.every((id, index) => id === currentIds[index]);
    }),
    map(root => {
      // Do not enumerate every favourite folder while the application starts.
      // The tree loads a folder's children only when that node is expanded.
      const children = (root.children ?? []).map(node => ({
        ...node,
        isSelected: false,
        hasChildren: true,
        hasChildrenChecked: false,
        expandabilityStatus: 'unverified' as const
      }));

      const restoredRoot = { ...root, children };
      this.selectedLocation$.pipe(take(1)).subscribe(selectedLocation => {
        if (!selectedLocation) return;
        const restoreId = ++this.selectedTreeRestoreId;
        void this.restoreTreePathForLocation(restoredRoot, selectedLocation, restoreId);
      });
      // Keep favorite roots untouched until the user expands one. Probing every
      // favorite here causes background filesystem work even when the user is
      // only navigating files in the currently open directory.
      return restoredRoot;
    }),
    shareReplay({ bufferSize: 1, refCount: true })
  );


  protected readonly galleryLocationError = signal<string | null>(null);
  protected readonly isWindows = signal(false);



  readonly images$ = this.galleryState.images();

  readonly sortMode$ = this.galleryState.sortMode();

  readonly thumbSize$ = this.galleryState.thumbSize();

  constructor() {
    // Initial favorite probes can finish before Angular has created the
    // tree view. Retry the pending status batch as soon as the viewChild exists.
    effect(() => {
      if (this.tree() && this.pendingFolderProbeUpdates.size > 0) {
        this.flushFolderProbeTreeUpdates();
      }
    });

    // The persisted checkbox may be restored before or after the tree is
    // mounted. Re-run the guide restoration when either becomes available.
    effect(() => {
      if (!this.showLastUsedPath()) return;
      const tree = this.tree();
      const root = tree?.getTreeSnapshot();
      if (!root) return;
      this.selectedLocation$.pipe(take(1)).subscribe(location => {
        if (!location) return;
        const restoreId = ++this.selectedTreeRestoreId;
        void this.restoreTreePathForLocation(root, location, restoreId, true);
      });
    });

    effect(onCleanup => {
      const subscription = this.selectedLocation$.subscribe(location => {
        if (!location) return;
        const root = this.tree()?.getTreeSnapshot();
        // Keep the favourite tree selection synchronized with the folder
        // currently displayed in Browse, including navigation from a folder row.
        if (!root) return;
        const restoreId = ++this.selectedTreeRestoreId;
        void this.restoreTreePathForLocation(root, location, restoreId, true);
      });
      onCleanup(() => subscription.unsubscribe());
    });

    void this.processManager.getPlatform().then(platform => this.isWindows.set(platform === 'win32')).catch(() => this.isWindows.set(false));
    this.configuration.config().pipe(take(1)).subscribe(config => {
      this.actionsColumnPosition.set(config.system.galleryFavoritesActionsColumnPosition === 'right' ? 'right' : 'left');
      this.folderStatusColors.set({
        ...defaultFavoriteFolderStatusColors,
        ...config.gallery.folderStatusColors
      });
      this.lastUsedColor.set(config.gallery.lastUsedColor ?? '#b7791f');
      this.showLastUsedPath.set(config.gallery.showLastUsedPath ?? false);
      this.favoriteFolderRowHeight.set(config.gallery.favoriteFolderRowHeight ?? 28);
    });

    // Only the image-grid instance owns window-title and automatic cache-build side effects.
    effect(onCleanup => {
      if (!this.showImageGrid()) return;
      const subscription = this.selectedLocation$.subscribe(location => {
        this.processManager.setWindowTitle(location ?? '').catch(() => undefined);
        if (!location) return;

        // A cache build belongs to the folder that started it. Stop work for
        // the previous favorite before scheduling the newly selected folder.
        const activeDirectory = this.galleryCacheBuild.cacheRunDirectory();
        const normalizePath = (value: string): string =>
          value.replace(/[\\/]+/g, '\\\\').replace(/\\+$/, '').toLocaleLowerCase();
        if (this.galleryCacheBuild.cacheRunActive()
          && activeDirectory
          && normalizePath(activeDirectory) !== normalizePath(location)) {
          this.galleryCacheBuild.cancelCacheBuild();
        }

        // Folder navigation only displays already indexed records. Cache generation
        // is started explicitly by the user from the gallery's Build cache action.
      });
      onCleanup(() => subscription.unsubscribe());
    });

    afterNextRender(() => {
      if (this.showImageGrid()) this.galleryCacheBuild.refreshDetailCacheStatus();
    });

  }


  /**
   * Adds a distinct shortcut row directly below a favorite root. The real
   * directory entry keeps its original name and remains independently expandable.
   */
  private readonly withLastUsedShortcut = async (
    favoriteRoot: string,
    children: TreeNode<string>[]
  ): Promise<TreeNode<string>[]> => {
    const config = await firstValueFrom(this.configuration.config().pipe(take(1)));

    // This helper can be reached for any expanded tree node. Only configured
    // favorite roots may receive a Last used row, never nested directories.
    const isFavoriteRoot = config.gallery.locations.some(path => pathEqualsIgnoreCase(path, favoriteRoot));
    if (!isFavoriteRoot) return children;

    const lastUsedFilePath = config.gallery.lastUsedFilesByFavorite?.[favoriteRoot];
    if (!lastUsedFilePath || !isPathEqualOrDescendant(lastUsedFilePath, favoriteRoot)
      || pathEqualsIgnoreCase(lastUsedFilePath, favoriteRoot)) return children;

    const normalizedRoot = favoriteRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    const normalizedLastUsed = lastUsedFilePath.replace(/\\/g, '/');
    const relativeFilePath = normalizedLastUsed.slice(normalizedRoot.length).replace(/^\/+/, '');
    const relativeSegments = relativeFilePath.split('/').filter(Boolean);
    if (relativeSegments.length < 2) return children;
    relativeSegments.pop();
    const displaySegments: string[] = [];
    let lastUsedFolder = favoriteRoot;

    // Resolve each segment against the actual directory entries. Comparisons
    // ignore case, while the returned entry names retain their original casing.
    for (const segment of relativeSegments) {
      const response = await this.galleryState.getDirContents(lastUsedFolder);
      const match = response.success
        ? response.data.find(entry => pathEqualsIgnoreCase(entry.name, segment))
        : undefined;
      if (!match) return children;
      displaySegments.push(match.name);
      lastUsedFolder = match.path;
    }

    // Do not offer a shortcut if the containing folder no longer exists or is inaccessible.
    const directory = await this.galleryState.directoryExists(lastUsedFolder);
    if (!directory.success || !directory.data) return children;

    const relativePath = displaySegments.join('\\');
    return [
      {
        ...treeNode(lastUsedFolder, true),
        id: '\u0000last-used:' + normalizedRoot.toLocaleLowerCase(),
        navigationPath: lastUsedFilePath,
        isSelected: false,
        label: relativePath,
        title: 'Last used file: ' + lastUsedFilePath,
        hasChildren: false,
        lastUsedShortcut: true
      },
      ...children
    ];
  };

  /**
   * Rebuilds and expands the path from its favorite root to the last-used file's
   * containing directory. The selected path itself is stored by GalleryState; the tree's
   * expanded nodes are transient and must be reconstructed after startup.
   */
  private readonly restoreTreePathForLocation = async (
    root: TreeNode<string>,
    selectedLocation: string,
    restoreId: number,
    preferCurrentTree = false
  ): Promise<void> => {
    const config = await firstValueFrom(this.configuration.config().pipe(take(1)));
    if (restoreId !== this.selectedTreeRestoreId) return;
    const normalizePath = (value: string): string =>
      value.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLocaleLowerCase();
    const matchingFavorite = config.gallery.locations
      .filter(path => {
        const favorite = normalizePath(path);
        const selected = normalizePath(selectedLocation);
        return selected === favorite || selected.startsWith(favorite + '/');
      })
      .sort((a, b) => normalizePath(b).length - normalizePath(a).length)[0];
    const restoreRoot = preferCurrentTree
      ? this.tree()?.getTreeSnapshot() ?? root
      : root;
    const findLastUsedShortcut = (nodes: TreeNode<string>[]): TreeNode<string> | undefined => {
      for (const node of nodes) {
        if (node.lastUsedShortcut === true) return node;
        const nested = node.children ? findLastUsedShortcut(node.children) : undefined;
        if (nested) return nested;
      }
      return undefined;
    };
    const favoriteNode = matchingFavorite
      ? (restoreRoot.children ?? []).find(node => normalizePath(node.id) === normalizePath(matchingFavorite))
      : undefined;
    const existingShortcut = favoriteNode?.children
      ? findLastUsedShortcut(favoriteNode.children)
      : undefined;
    const lastUsedFilePath = (matchingFavorite
      ? config.gallery.lastUsedFilesByFavorite?.[matchingFavorite]
      : undefined) ?? existingShortcut?.navigationPath;
    const lastUsedSeparator = lastUsedFilePath
      ? Math.max(lastUsedFilePath.lastIndexOf('/'), lastUsedFilePath.lastIndexOf('\\'))
      : -1;
    const lastUsedFolder = lastUsedSeparator > 0 ? lastUsedFilePath!.slice(0, lastUsedSeparator) : undefined;
    const validLastUsedPath = lastUsedFolder && matchingFavorite
      && normalizePath(lastUsedFolder).startsWith(normalizePath(matchingFavorite) + '/')
      ? lastUsedFolder
      : undefined;
    this.hasLastUsedPath.set(validLastUsedPath !== undefined || existingShortcut !== undefined);
    const showLastUsed = this.showLastUsedPath() && validLastUsedPath !== undefined;

    // Always retain the actual current-folder path. The optional Last used
    // guide is restored alongside it and published together in one tree update.
    const changedPathNodeIds = new Set<string>();
    const childrenToCheck = await this.restoreSelectedTreePath(
      restoreRoot,
      selectedLocation,
      restoreId,
      'selected',
      !showLastUsed,
      changedPathNodeIds
    );
    if (showLastUsed && validLastUsedPath) {
      const lastUsedChildren = await this.restoreSelectedTreePath(
        restoreRoot,
        validLastUsedPath,
        restoreId,
        'lastUsed',
        true,
        changedPathNodeIds
      );
      childrenToCheck.push(...lastUsedChildren);
    }
    if (restoreId === this.selectedTreeRestoreId) {
      this.checkChildDirectoriesInBackground(childrenToCheck);
    }
  };

  private readonly restoreSelectedTreePath = async (
    root: TreeNode<string>,
    selectedPath: string,
    restoreId: number,
    pathKind: 'selected' | 'lastUsed' = 'selected',
    publishTree = true,
    changedIds = new Set<string>()
  ): Promise<TreeNode<string>[]> => {
    // Prepare the complete restored state locally. Publish it only once after
    // all required directory levels for both paths have been resolved.
    const normalizePath = (value: string): string =>
      value.split('\\').join('/').replace(/\/+$/, '').toLocaleLowerCase();
    const publish = (): void => {
      if (publishTree && restoreId === this.selectedTreeRestoreId) {
        this.tree()?.updateTreeSnapshot(root, changedIds);
      }
    };

    if (restoreId !== this.selectedTreeRestoreId) return [];
    const normalizedSelection = normalizePath(selectedPath);
    const clearPreviousMarkers = (nodes: TreeNode<string>[]): void => {
      for (const node of nodes) {
        if (pathKind === 'selected') {
          if (node.isSelected === true || node.isOnSelectedPath === true || node.isOnLastUsedPath === true) {
            changedIds.add(node.id);
          }
          node.isSelected = false;
          node.isOnSelectedPath = false;
          node.isOnLastUsedPath = false;
        } else {
          if (node.isOnLastUsedPath === true) changedIds.add(node.id);
          node.isOnLastUsedPath = false;
        }
        if (node.children?.length) clearPreviousMarkers(node.children);
      }
    };
    clearPreviousMarkers([root]);
    const matchingRoots = (root.children ?? [])
      .filter(node => {
        const normalizedRoot = normalizePath(node.id);
        return normalizedSelection === normalizedRoot
          || normalizedSelection.startsWith(normalizedRoot + '/');
      })
      .sort((a, b) => normalizePath(b.id).length - normalizePath(a.id).length);

    const selectedRoot = matchingRoots[0];
    if (!selectedRoot) {
      publish();
      return [];
    }

    const selectedRootIsTarget = normalizePath(selectedRoot.id) === normalizedSelection;
    if (pathKind === 'selected') {
      if (selectedRoot.isSelected !== selectedRootIsTarget || selectedRoot.isOnSelectedPath !== !selectedRootIsTarget) {
        changedIds.add(selectedRoot.id);
      }
      selectedRoot.isSelected = selectedRootIsTarget;
      selectedRoot.isOnSelectedPath = !selectedRootIsTarget;
    } else {
      // The Last used guide starts at the synthetic "Last used" shortcut row,
      // not at the favourite root. Marking the favourite itself would make the
      // second guide overlap the current-folder guide at its starting point.
      if (selectedRoot.isOnLastUsedPath) changedIds.add(selectedRoot.id);
      selectedRoot.isOnLastUsedPath = false;
    }
    if (selectedRootIsTarget) {
      publish();
      return [];
    }

    const normalizedRootPath = normalizePath(selectedRoot.id);
    const relativePath = normalizedSelection.slice(normalizedRootPath.length).replace(/^\//, '');
    const segments = relativePath.split('/').filter(Boolean);
    const childrenToCheck: TreeNode<string>[] = [];

    const findNode = (nodes: TreeNode<string>[], id: string): TreeNode<string> | undefined => {
      for (const node of nodes) {
        if (normalizePath(node.id) === normalizePath(id)) return node;
        const nested = node.children ? findNode(node.children, id) : undefined;
        if (nested) return nested;
      }
      return undefined;
    };
    const separator = selectedRoot.id.includes('\\') ? '\\' : '/';
    const parentPaths = segments.map((_, index) =>
      [selectedRoot.id, ...segments.slice(0, index)].join(separator)
    );
    const levelResults = await Promise.all(parentPaths.map(async parentPath => {
      const existing = findNode([root], parentPath);
      if (existing?.children !== undefined) {
        return { directories: null as string[] | null };
      }
      const response = await this.galleryState.getDirContents(parentPath);
      return {
        directories: response.success ? response.data.map(directory => directory.path) : null
      };
    }));
    if (restoreId !== this.selectedTreeRestoreId) return [];

    let parent = selectedRoot;
    for (let index = 0; index < segments.length; index++) {
      const level = levelResults[index];
      let children = parent.children ?? [];
      if (parent.children === undefined) {
        if (level.directories === null) break;
        children = level.directories.map(directoryPath => ({
          ...treeNode(directoryPath, true),
          isSelected: false,
          hasChildren: true,
          hasChildrenChecked: false
        }));
        parent.children = children;
        changedIds.add(parent.id);
        const realChildren = children.filter(child => child.lastUsedShortcut !== true);
        const cacheChildren = realChildren.filter(child => {
          const name = child.id.replace(/[\\/]+$/, '').split(/[\\/]/).pop()?.toLocaleLowerCase();
          return name === '.cache' || name === '.thumbnails';
        });
        if (realChildren.length > 0) {
          parent.expandabilityStatus = cacheChildren.length === realChildren.length ? 'cacheOnly' : 'normal';
          parent.hasChildren = true;
          parent.hasChildrenChecked = true;
        } else {
          // .cache/.thumbnails are intentionally hidden from the tree. Probe
          // the parent itself so a cache-only folder keeps its cacheOnly color.
          parent.expandabilityStatus = 'unverified';
          parent.hasChildren = false;
          parent.hasChildrenChecked = false;
          childrenToCheck.push(parent);
        }
        childrenToCheck.push(...children);
      }

      // The synthetic shortcut is a sibling of the real first-level folders;
      // keep it present while restoring either path.
      if (index === 0) {
        children = await this.withLastUsedShortcut(
          selectedRoot.id,
          children.filter(child => child.lastUsedShortcut !== true)
        );
        if (restoreId !== this.selectedTreeRestoreId) return [];
        parent.children = children;
        changedIds.add(parent.id);
        if (pathKind === 'lastUsed') {
          const shortcut = children.find(child => child.lastUsedShortcut === true);
          if (shortcut && !shortcut.isOnLastUsedPath) {
            shortcut.isOnLastUsedPath = true;
            changedIds.add(shortcut.id);
          }
        }
      }

      const nextPath = normalizePath(selectedRoot.id) + '/' + segments.slice(0, index + 1).join('/');
      const nextNode = children.find(node => normalizePath(node.id) === nextPath);
      if (!nextNode) break;

      if (parent.isOpen !== true) {
        parent.isOpen = true;
        changedIds.add(parent.id);
      }
      if (pathKind === 'selected') {
        if (nextNode.isOnSelectedPath !== true || nextNode.isSelected !== (index === segments.length - 1)) {
          changedIds.add(nextNode.id);
        }
        nextNode.isOnSelectedPath = true;
        nextNode.isSelected = index === segments.length - 1;
      } else {
        if (nextNode.isOnLastUsedPath !== true) changedIds.add(nextNode.id);
        nextNode.isOnLastUsedPath = true;
      }
      parent = nextNode;
    }

    if (restoreId !== this.selectedTreeRestoreId) return [];
    publish();
    return childrenToCheck;
  };

  /* Event handlers */
  protected readonly onSortByChange = (value: SortType) => this.galleryState.changeSorting({ sortBy: value });

  protected readonly onSortDirChange = (value: SortDirection) => this.galleryState.changeSorting({ sortDir: value });

  protected readonly onTreeAction = (node: TreeNode<string>): void => {
    if (node.id === '') void this.onAddLocation();
    else void this.onRemoveLocation(node);
  };

  protected readonly onMoveFavorite = (event: { node: TreeNode<string>; direction: 'up' | 'down' }): void => {
    this.galleryLocations.moveLocation(event.node.id, event.direction);
  };

  protected readonly onSortFavoritesByPath = (): void => {
    this.galleryLocations.sortLocationsByPath();
  };

  protected readonly onAutoSortFavoritesChange = (event: Event): void => {
    this.galleryLocations.setAutoSortFavorites((event.target as HTMLInputElement).checked);
  };

  protected readonly onFolderStatusColorChange = (status: keyof typeof defaultFavoriteFolderStatusColors, event: Event): void => {
    const color = (event.target as HTMLInputElement).value;
    if (!/^#[0-9A-Fa-f]{6}$/.test(color)) return;
    const colors = { ...this.folderStatusColors(), [status]: color };
    this.folderStatusColors.set(colors);
    this.configuration.updateGalleryConfig({ folderStatusColors: colors });
  };

  protected readonly onFavoriteFolderRowHeightChange = (event: Event): void => {
    const height = Number((event.target as HTMLInputElement).value);
    if (!Number.isFinite(height)) return;
    const normalized = Math.min(36, Math.max(24, Math.round(height)));
    this.favoriteFolderRowHeight.set(normalized);
    this.configuration.updateGalleryConfig({ favoriteFolderRowHeight: normalized });
  };

  protected readonly onLastUsedColorChange = (event: Event): void => {
    const color = (event.target as HTMLInputElement).value;
    if (!/^#[0-9A-Fa-f]{6}$/.test(color)) return;
    this.lastUsedColor.set(color);
    this.configuration.updateGalleryConfig({ lastUsedColor: color });
  };

  protected readonly onShowLastUsedPathChange = async (event: Event): Promise<void> => {
    const enabled = (event.target as HTMLInputElement).checked;
    this.showLastUsedPath.set(enabled);
    this.configuration.updateGalleryConfig({ showLastUsedPath: enabled });

    // Rebuild both guides from the same live tree snapshot. The normal guide
    // always follows the current folder; the checkbox only adds/removes the
    // independent Last used guide.
    const tree = this.tree();
    const root = tree?.getTreeSnapshot();
    if (!root) return;
    const selectedLocation = await firstValueFrom(this.selectedLocation$.pipe(take(1)));
    if (!selectedLocation) return;
    const restoreId = ++this.selectedTreeRestoreId;
    await this.restoreTreePathForLocation(root, selectedLocation, restoreId, true);
  };

  protected readonly onAddLocation = async () => {
    this.galleryLocationError.set(null);
    const result = await this.dialogs.openFolder();

    if (!result.success) return;

    const validation = await this.desktopApi?.FileSystem.prepareGalleryLocation(result.data);
    if (!validation) {
      this.galleryLocationError.set('Could not validate the selected folder.');
      return;
    }
    if (!validation.success) {
      this.galleryLocationError.set(validation.errorMessage);
      return;
    }

    this.galleryLocations.addLocation(result.data);
  };

  protected readonly onRemoveLocation = async (data: TreeNode<string>) =>
    ConfirmationDialogComponent
      .open(
        this.dialog,
        {
          title: 'Confirm location removal',
          description: `Are you sure you want to remove "${data.id}" from gallery locations?`
        }
      )
      .subscribe(() => this.galleryLocations.removeLocation(data.id));

  protected readonly onTreeContextMenu = async (request: { node: TreeNode<string>; event: MouseEvent }): Promise<void> => {
    if (!this.isWindows() || !request.node.id) return;
    request.event.preventDefault();
    request.event.stopPropagation();
    console.info('[WindowsShellContextMenu] Renderer right-click received at ' + new Date().toISOString() + '; source=location-tree; path=' + request.node.id);
    try {
      await this.processManager.showWindowsContextMenu(request.node.id, request.event.screenX, request.event.screenY);
    } catch (error) {
      this.document.defaultView?.alert(error instanceof Error ? error.message : String(error));
    }
  };

  protected readonly openFavoriteWindowsContextMenu = async (data: TreeNode<string>, event: MouseEvent): Promise<void> => {
    if (!this.isWindows() || !data.id) return;
    event.preventDefault();
    event.stopPropagation();
    console.info('[WindowsShellContextMenu] Renderer right-click received at ' + new Date().toISOString() + '; source=favorites-tree; path=' + data.id);
    try {
      await this.processManager.showWindowsContextMenu(data.id, event.screenX, event.screenY);
    } catch (error) {
      this.document.defaultView?.alert(error instanceof Error ? error.message : String(error));
    }
  };

  protected readonly onCopyLocationPath = async (data: TreeNode<string>): Promise<void> => {
    const path = (data.navigationPath ?? data.id).trim();
    if (!path) return;
    try {
      await this.document.defaultView?.navigator.clipboard.writeText(path);
    } catch (error) {
      this.document.defaultView?.alert(error instanceof Error ? error.message : String(error));
    }
  };

  protected readonly onOpenLocationPath = async (data: TreeNode<string>): Promise<void> => {
    const error = await this.processManager.openPath(data.id);
    if (error) this.document.defaultView?.alert(error);
  };

  protected readonly loadTreeNode = async (state: TreeLoadRequest<string>) => {
    const result = await this.galleryState.getDirContents(state.node.id);
    const node = structuredClone(state.node);

    if (result.success) {
      // Avoid opening every child directory just to decide whether to show
      // its expand arrow. Empty folders are resolved when the user expands them.
      const children = result.data.map(location => ({
        ...treeNode(location.path, true),
        hasChildren: true,
        hasChildrenChecked: false,
        expandabilityStatus: 'unverified' as const
      }));
      node.children = await this.withLastUsedShortcut(state.node.id, children);
      const realChildren = children.filter(child => child.lastUsedShortcut !== true);
      const cacheChildren = realChildren.filter(child => {
        const name = child.id.replace(/[\\/]+$/, '').split(/[\\/]/).pop()?.toLocaleLowerCase();
        return name === '.cache' || name === '.thumbnails';
      });
      if (realChildren.length > 0) {
        // Cache folders may be visible and navigable, but they must not turn
        // a cache-only parent yellow. Keep its distinct blue status.
        node.expandabilityStatus = cacheChildren.length === realChildren.length ? 'cacheOnly' : 'normal';
        node.hasChildren = true;
        node.hasChildrenChecked = true;
      } else {
        // No real child folders are visible. Probe the parent to distinguish
        // a truly empty folder, files-only folder, and hidden cache-only folder.
        node.expandabilityStatus = 'unverified';
        node.hasChildren = false;
        node.hasChildrenChecked = false;
      }
    }

    this.tree()?.updateNode(node);
    if (result.success) {
      if ((node.children ?? []).filter(child => child.lastUsedShortcut !== true).length === 0) {
        this.checkChildDirectoriesInBackground([node]);
      }
      this.checkChildDirectoriesInBackground(node.children ?? []);
    }
  };

  /**
   * Resolve optimistic expand arrows after the current tree update has rendered.
   * Each probe stops at the first relevant entry and never delays folder loading.
   */
  private readonly checkChildDirectoriesInBackground = (children: TreeNode<string>[]): void => {
    const pending = children.filter(child => child.lastUsedShortcut !== true
      && child.hasChildrenChecked !== true
      && !this.folderProbeInFlight.has(child.id));
    if (pending.length === 0) return;

    // Probe one directory at a time. These checks use asynchronous directory
    // iteration; serial background work avoids competing with foreground image
    // enumeration while the second persistent worker remains available.
    const batchSize = 8;
    const concurrency = 1;
    const checkBatch = async (batch: TreeNode<string>[]): Promise<void> => {
      for (const child of batch) this.folderProbeInFlight.add(child.id);
      try {
        const result = await this.galleryState.hasDirEntries(batch.map(child => child.id));
        if (!result.success) {
          console.warn('[Gallery.folderProbe] Batch failed', {
            paths: batch.map(child => child.id),
            error: result.errorMessage
          });
          return;
        }
        const resolved = result.data.map((status, index) => ({
          path: batch[index].id,
          status
        }));
        console.info('[Gallery.folderProbe] Batch resolved', JSON.stringify({
          paths: resolved.map(item => item.path),
          statuses: resolved.map(item => item.status)
        }));
        const updates: Array<{ id: string; status: 'normal' | 'cacheOnly' | 'empty' | 'noContent' }> = [];
        result.data.forEach((hasChildren, index) => {
          if (hasChildren === null) return;
          const child = batch[index];
          // Let TreeComponent mutate the live node and publish its revision.
          // Mutating it here first makes the tree think nothing changed, so
          // OnPush rows stay gray until an unrelated hover triggers rendering.
          updates.push({ id: child.id, status: hasChildren });
        });
        this.queueFolderProbeTreeUpdates(updates);
      } catch (error) {
        console.warn('[Gallery.folderProbe] Batch threw', {
          paths: batch.map(child => child.id),
          error: error instanceof Error ? error.message : String(error)
        });
        // Keep unresolved folders expandable; a later visit can retry them.
      } finally {
        for (const child of batch) this.folderProbeInFlight.delete(child.id);
      }
    };

    const batches = Array.from(
      { length: Math.ceil(pending.length / batchSize) },
      (_, index) => pending.slice(index * batchSize, (index + 1) * batchSize)
    );
    const workers = Array.from({ length: Math.min(concurrency, batches.length) }, async (_, workerIndex) => {
      for (let batchIndex = workerIndex; batchIndex < batches.length; batchIndex += concurrency) {
        await checkBatch(batches[batchIndex]);
      }
    });
    void Promise.all(workers);
  };

  protected readonly refreshSelectedFolder = (path: string): void => {
    void this.galleryState.refreshDirectory(path);
  };

  protected readonly selectLocation = (node: TreeNode<string>): void => {
    if (node.lastUsedShortcut === true && node.navigationPath) {
      const filePath = node.navigationPath;
      const separator = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
      if (separator <= 0) return;
      const folderPath = filePath.slice(0, separator);
      this.galleryState.navigateTo(folderPath).pipe(take(1)).subscribe(loaded => {
        if (!loaded) return;
        void this.restoreLastUsedFile(filePath);
      });
      return;
    }
    this.galleryState.navigateTo(node.navigationPath ?? node.id).subscribe();
  };

  private readonly restoreLastUsedFile = async (filePath: string): Promise<void> => {
    try {
      const position = await this.galleryState.getGalleryFilePosition(filePath);
      if (position <= 0) {
        console.warn('[Gallery] Last-used file is no longer present in the selected folder:', filePath);
        return;
      }
      const windowOffset = Math.floor((position - 1) / this.galleryState.galleryWindowSize)
        * this.galleryState.galleryWindowSize;
      if (windowOffset !== this.galleryState.galleryWindowStart()) {
        this.galleryState.loadGalleryWindow(windowOffset);
      }
      this.selectedImagePathChanged.emit(filePath);
    } catch (error) {
      console.warn('[Gallery] Could not restore the last-used file:', filePath, error);
    }
  };

  protected readonly onSelectedImagePathChanged = (path: string | null): void => {
    this.selectedImagePathChanged.emit(path);
  };

  private lastUsedPhotoPath: string | null = null;
  private pendingLastUsedPhotoPath: string | null = null;
  private lastUsedPhotoPathTimer: ReturnType<typeof setTimeout> | null = null;
  private lastUsedPhotoProbeId = 0;

  protected readonly onLastUsedPhotoPathOpened = (path: string): void => {
    if (!path || path === this.lastUsedPhotoPath) return;
    const probeId = ++this.lastUsedPhotoProbeId;
    const queuedAt = performance.now();
    this.lastUsedPhotoPath = path;
    this.pendingLastUsedPhotoPath = path;

    // Rapid successive open notifications represent one burst. Persist only
    // the final opened path instead of issuing competing settings writes.
    if (this.lastUsedPhotoPathTimer !== null) clearTimeout(this.lastUsedPhotoPathTimer);
    this.lastUsedPhotoPathTimer = setTimeout(() => {
      this.lastUsedPhotoPathTimer = null;
      const pendingPath = this.pendingLastUsedPhotoPath;
      this.pendingLastUsedPhotoPath = null;
      console.info('[Gallery.lastUsed] debounce fired', JSON.stringify({
        probeId,
        delayMs: Math.round((performance.now() - queuedAt) * 10) / 10
      }));
      if (pendingPath) void this.refreshLastUsedFavoriteRows(pendingPath, probeId);
    }, 200);
  };

  /** Update only the synthetic shortcut row; never re-enumerate favorite directories. */
  private readonly refreshLastUsedFavoriteRows = async (photoPath: string, probeId: number): Promise<void> => {
    const startedAt = performance.now();
    const changedFavorites = await this.galleryState.rememberOpenedPhoto(photoPath);
    const rememberMs = performance.now() - startedAt;
    if (changedFavorites.length === 0) {
      console.info('[Gallery.lastUsed] completed', JSON.stringify({
        probeId, rememberMs: Math.round(rememberMs * 10) / 10,
        changedFavorites: 0, treeUpdateMs: 0,
        totalMs: Math.round((performance.now() - startedAt) * 10) / 10
      }));
      return;
    }
    const separator = Math.max(photoPath.lastIndexOf('/'), photoPath.lastIndexOf('\\'));
    if (separator <= 0) return;
    const folder = photoPath.slice(0, separator);
    const normalize = (value: string): string =>
      value.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLocaleLowerCase();

    const treeStartedAt = performance.now();
    for (const favorite of changedFavorites) {
      const relativePath = folder.slice(favorite.length).replace(/^[/\\]+/, '').replace(/[/\\]+/g, '\\\\');
      this.tree()?.upsertNodeChild(favorite, {
        ...treeNode(folder, true),
        id: '\u0000last-used:' + normalize(favorite),
        navigationPath: photoPath,
        isSelected: false,
        label: relativePath,
        title: 'Last used file: ' + photoPath,
        hasChildren: false,
        lastUsedShortcut: true
      });
    }
    console.info('[Gallery.lastUsed] completed', JSON.stringify({
      probeId,
      rememberMs: Math.round(rememberMs * 10) / 10,
      changedFavorites: changedFavorites.length,
      treeUpdateMs: Math.round((performance.now() - treeStartedAt) * 10) / 10,
      totalMs: Math.round((performance.now() - startedAt) * 10) / 10
    }));
  };

  protected readonly openImage = (file: FileInfo): void => {
    const extension = (file.ext ?? '').toLocaleLowerCase().replace(/^\./, '');
    if (!supportedFileExtensions.includes(extension)) {
      void this.processManager.openPath(file.path).then(error => {
        if (error) this.document.defaultView?.alert(error);
      }).catch(error => {
        this.document.defaultView?.alert(error instanceof Error ? error.message : String(error));
      });
      return;
    }

    this.viewNavigator
      .selectImage(file.path)
      .subscribe(selected => {
        if (selected) this.imageSelected.emit(file);
      });
  };
}
