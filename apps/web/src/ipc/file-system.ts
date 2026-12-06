import { Injectable } from '@angular/core';
import { ApiResponse, DesktopFileSystem, SortDirection, SortType } from 'internal-api';

@Injectable({ providedIn: 'root' })
export class FileSystem implements DesktopFileSystem {
  readonly join = (...paths: string[]) => window.desktop.FileSystem.join(...paths);

  readonly dirname = (fileName: string) => window.desktop.FileSystem.dirname(fileName);

  readonly readDir = (path: string) => window.desktop.FileSystem.readDir(path);

  readonly fileExists = (path: string) => window.desktop.FileSystem.fileExists(path);

  readonly readText = (path: string) => window.desktop.FileSystem.readText(path);

  readonly readDocumentationFile = (fileName: string) => window.desktop.FileSystem.readDocumentationFile(fileName);

  readonly openDocumentationFile = (fileName: string) => window.desktop.FileSystem.openDocumentationFile(fileName);

  readonly readDocumentationImage = (fileName: string) => window.desktop.FileSystem.readDocumentationImage(fileName);

  readonly writeText = (path: string, content: string) => window.desktop.FileSystem.writeText(path, content);

  readonly exportHex = (sourcePath: string) => window.desktop.FileSystem.exportHex(sourcePath);

  readonly readHexRange = (sourcePath: string, startOffset: number, rowCount: number) => window.desktop.FileSystem.readHexRange(sourcePath, startOffset, rowCount);

  readonly searchBytes = (sourcePath: string, bytes: number[], startOffset: number, direction: 1 | -1) => window.desktop.FileSystem.searchBytes(sourcePath, bytes, startOffset, direction);

  readonly readJson = <T>(path: string): Promise<ApiResponse<T>> => window.desktop.FileSystem.readJson(path);

  readonly writeJson = async <T>(path: string, data: T) => window.desktop.FileSystem.writeJson(path, data);

  readonly readGalleryLocation = async (path: string) => window.desktop.FileSystem.readGalleryLocation(path);

  readonly readDirectories = async (path: string) => window.desktop.FileSystem.readDirectories(path);

  readonly hasDirectoryEntries = async (path: string) => window.desktop.FileSystem.hasDirectoryEntries(path);

  readonly hasDirectoriesEntries = async (paths: string[]) => window.desktop.FileSystem.hasDirectoriesEntries(paths);

  readonly directoryExists = async (path: string) => window.desktop.FileSystem.directoryExists(path);

  readonly prepareGalleryLocation = async (path: string) => window.desktop.FileSystem.prepareGalleryLocation(path);

  readonly readImages = async (path: string, sortBy: SortType, sortDir: SortDirection, includeUnsupported = false, recursive = false) =>
    window.desktop.FileSystem.readImages(path, sortBy, sortDir, includeUnsupported, recursive);

  readonly deleteFile = async (path: string) => window.desktop.FileSystem.deleteFile(path);

  readonly createDirectory = async (path: string) => window.desktop.FileSystem.createDirectory(path);

  readonly copyFile = async (sourcePath: string, destinationDirectory: string) =>
    window.desktop.FileSystem.copyFile(sourcePath, destinationDirectory);
}
