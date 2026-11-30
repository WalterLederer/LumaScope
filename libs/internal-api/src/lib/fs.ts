export interface FileInfo {
  path: string;
  name: string;
  parent: string;
  ext: string;
  isDirectory: boolean;
  createdAt: number;
  size: number;
  modifiedAt?: number;
  /** Photo-database metadata included with database-backed gallery pages. */
  gpsTimestamp?: number | null;
  width?: number | null;
  height?: number | null;
  latitude?: number | null;
  longitude?: number | null;
}
