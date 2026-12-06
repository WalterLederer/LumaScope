import { IconName } from '../../../content';

export interface TreeNode<T> {
  id: T;
  label: string;
  closedIcon: IconName;
  openIcon: IconName;

  children?: TreeNode<T>[];
  isOpen?: boolean;
  isSelected?: boolean;
  isLoading?: boolean;
  hasChildren?: boolean;
  /** False until the asynchronous directory-only probe has completed. */
  hasChildrenChecked?: boolean;
  /** Result of the asynchronous directory probe; cacheOnly means only generated cache folders exist. */
  expandabilityStatus?: 'unverified' | 'normal' | 'cacheOnly' | 'empty' | 'noContent';
  /** Marks a directory on the expanded path to the selected descendant. */
  isOnSelectedPath?: boolean;
  /** Marks a directory on the independent path to the last-used folder. */
  isOnLastUsedPath?: boolean;
  hideMenu?: boolean;
  title?: string;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  /** Marks the first favorite belonging to a different drive/root. */
  groupStart?: boolean;
  /** Marks a synthetic shortcut to the last-used folder. */
  lastUsedShortcut?: boolean;
  /** Actual filesystem path represented by a synthetic tree entry. */
  navigationPath?: string;
}
