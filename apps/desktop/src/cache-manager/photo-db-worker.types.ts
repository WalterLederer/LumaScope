import type { Exif } from '../exif/exif';

export interface PhotoMetadataScanUpdate {
  path: string;
  modifiedAt: number;
  gps: Awaited<ReturnType<Exif['readPhotoMetadata']>>;
}

export interface PhotoMetadataScanWorkerRequest {
  id: string;
  type: 'update';
  updates: PhotoMetadataScanUpdate[];
}

export interface PhotoMetadataScanWorkerResponse {
  id: string;
  success: boolean;
  error?: string;
}

export interface PhotoMetadataScanWorkerControl {
  type: 'shutdown';
}
