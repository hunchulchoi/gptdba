import { join } from "node:path";

export interface IdeStorageLocation {
  workspaceFolderPath?: string;
  globalStoragePath: string;
}

export interface IdeProgressOptions {
  title: string;
}

export interface IdeProgressHost {
  withProgress<T>(options: IdeProgressOptions, task: () => Promise<T> | PromiseLike<T>): Promise<T> | PromiseLike<T>;
}

export function resolveIdeMetadataStorageDirectory(location: IdeStorageLocation): string {
  return location.workspaceFolderPath ? join(location.workspaceFolderPath, ".gptdba") : location.globalStoragePath;
}

export function runWithIdeProgress<T>(
  host: IdeProgressHost,
  options: IdeProgressOptions,
  task: () => Promise<T> | PromiseLike<T>,
): Promise<T> | PromiseLike<T> {
  return host.withProgress(options, task);
}
