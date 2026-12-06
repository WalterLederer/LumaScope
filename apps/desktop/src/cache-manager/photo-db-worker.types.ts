import type { Exif } from '../exif/exif';

export interface PhotoMetadataScanUpdate {
  path: string;
  modifiedAt: number;
  gps: Awaited<ReturnType<Exif['readPhotoMetadata']>>;
}

export type PhotoMetadataScanWorkerRequest =
  | { id: string; type: 'update'; updates: PhotoMetadataScanUpdate[] }
  | { id: string; type: 'reconcile'; directory: string; sourceNames?: string[]; recursive: boolean };

export interface PhotoMetadataScanWorkerResponse {
  id: string;
  success: boolean;
  result?: number;
  error?: string;
}

export interface PhotoMetadataScanWorkerControl {
  type: 'shutdown';
}
