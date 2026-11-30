import { Injectable } from '@angular/core';
import { ApiResponse, DesktopExif, ExifTags, FixPhotoLocationsProgress, FixPhotoLocationsResult, MissingPhotoRecordsScanProgress, MissingPhotoRecordsScanResult } from 'internal-api';
import { signal } from '@angular/core';

export interface DatabaseScanUiState {
  active: boolean;
  cancelRequested: boolean;
  dryRun: boolean;
  recursive: boolean;
  directory: string;
  phase: 'idle' | 'files' | 'metadata' | 'complete' | 'cancelled' | 'error';
  progress: MissingPhotoRecordsScanProgress | null;
  issues: NonNullable<MissingPhotoRecordsScanProgress['issue']>[];
  totalIssues: number;
  timestampMismatchCount: number;
  fieldUpdateCounts: Record<string, number>;
  result: MissingPhotoRecordsScanResult | null;
  error: string | null;
}

@Injectable({ providedIn: 'root' })
export class ExifService implements DesktopExif {
  readonly databaseScanState = signal<DatabaseScanUiState>({
    active: false, cancelRequested: false, dryRun: true, recursive: false, directory: '',
    phase: 'idle', progress: null, issues: [], totalIssues: 0, timestampMismatchCount: 0, fieldUpdateCounts: {}, result: null, error: null
  });
  constructor() {
    window.desktop.Exif.onScanMissingPhotoRecordsProgress(progress => {
      this.databaseScanState.update(state => ({
        ...state,
        phase: progress.phase,
        progress,
        issues: progress.issue
          ? [...state.issues, progress.issue].slice(-150)
          : state.issues,
        totalIssues: state.totalIssues + (progress.issue ? 1 : 0),
        timestampMismatchCount: state.timestampMismatchCount + (progress.issue?.timestampMismatch ? 1 : 0),
        fieldUpdateCounts: progress.issue
          ? progress.issue.fieldsToUpdate.reduce((counts, field) => ({
              ...counts, [field]: (counts[field] ?? 0) + 1
            }), { ...state.fieldUpdateCounts })
          : state.fieldUpdateCounts
      }));
    });
  }
  private readonly metadataCache = new Map<string, { expiresAt: number; result: Promise<ApiResponse<ExifTags>> }>();

  readonly readFresh = (path: string): Promise<ApiResponse<ExifTags>> => {
    this.metadataCache.delete(path);
    return this.read(path);
  };

  readonly read = (path: string): Promise<ApiResponse<ExifTags>> => {
    const cached = this.metadataCache.get(path);
    if (cached && cached.expiresAt > Date.now()) return cached.result;

    const result = window.desktop.Exif.read(path);
    this.metadataCache.set(path, { expiresAt: Date.now() + 5 * 60 * 1000, result });
    void result.then(response => {
      if (!response.success && this.metadataCache.get(path)?.result === result) this.metadataCache.delete(path);
    }, () => {
      if (this.metadataCache.get(path)?.result === result) this.metadataCache.delete(path);
    });
    if (this.metadataCache.size > 2000) {
      const oldest = this.metadataCache.keys().next().value;
      if (oldest !== undefined) this.metadataCache.delete(oldest);
    }
    return result;
  };

  readonly writeGpsPosition = async (path: string, latitude: number, longitude: number): Promise<ApiResponse<undefined>> => {
    const result = await window.desktop.Exif.writeGpsPosition(path, latitude, longitude);
    if (result.success) this.metadataCache.delete(path);
    return result;
  };

  readonly refreshGpsMetadata = async (path: string): Promise<ApiResponse<{ latitude: number | null; longitude: number | null }>> => {
    const result = await window.desktop.Exif.refreshGpsMetadata(path);
    if (result.success) this.metadataCache.delete(path);
    return result;
  };

  readonly removeGpsMetadata = async (path: string): Promise<ApiResponse<undefined>> => {
    const result = await window.desktop.Exif.removeGpsMetadata(path);
    if (result.success) this.metadataCache.delete(path);
    return result;
  };

  readonly fixFolderLocations = async (folder: string, checkOnly: boolean, maxDifferenceSeconds: number, operationId: string): Promise<ApiResponse<FixPhotoLocationsResult>> => {
    const result = await window.desktop.Exif.fixFolderLocations(folder, checkOnly, maxDifferenceSeconds, operationId);
    if (result.success && !checkOnly) this.metadataCache.clear();
    return result;
  };
  readonly scanMissingPhotoRecords = async (roots: string[], dryRun: boolean, recursive: boolean): Promise<ApiResponse<MissingPhotoRecordsScanResult>> => {
    const directory = roots[0] ?? '';
    this.databaseScanState.set({
      active: true, cancelRequested: false, dryRun, recursive, directory,
      phase: 'files', progress: null, issues: [], totalIssues: 0, timestampMismatchCount: 0, fieldUpdateCounts: {}, result: null, error: null
    });
    try {
      const response = await window.desktop.Exif.scanMissingPhotoRecords(roots, dryRun, recursive);
      this.databaseScanState.update(state => ({
        ...state,
        active: false,
        phase: response.success && response.data?.cancelled ? 'cancelled' : response.success ? 'complete' : 'error',
        result: response.success ? response.data : null,
        error: response.success ? null : response.errorMessage
      }));
      return response;
    } catch (error) {
      this.databaseScanState.update(state => ({
        ...state, active: false, phase: 'error',
        error: error instanceof Error ? error.message : String(error)
      }));
      throw error;
    }
  };
  readonly onScanMissingPhotoRecordsProgress = (callback: (progress: import('internal-api').MissingPhotoRecordsScanProgress) => void): (() => void) =>
    window.desktop.Exif.onScanMissingPhotoRecordsProgress(callback);
  readonly cancelScanMissingPhotoRecords = (): void => {
    this.databaseScanState.update(state => ({ ...state, cancelRequested: true }));
    window.desktop.Exif.cancelScanMissingPhotoRecords();
  };

  readonly cancelFixFolderLocations = (operationId: string): void => window.desktop.Exif.cancelFixFolderLocations(operationId);
  readonly onFixFolderLocationsProgress = (callback: (progress: FixPhotoLocationsProgress) => void): (() => void) => window.desktop.Exif.onFixFolderLocationsProgress(callback);
}
