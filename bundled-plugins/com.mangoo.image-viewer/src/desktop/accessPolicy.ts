import path from "node:path";

import { extensionOf } from "../shared/formats.ts";

/**
 * Which local paths the viewer renderer may act on (trash, rename, reveal,
 * open externally). Only images inside folders (or explicitly opened folder
 * subtrees) that the USER opened in this viewer session — through the OS, the
 * open dialog, drag and drop or the Library — are admitted. A compromised
 * renderer therefore cannot ask the Desktop host to delete arbitrary files
 * elsewhere on disk.
 */
export class ViewerAccessPolicy {
  private readonly folders = new Map<string, string>();
  private readonly folderTrees = new Map<string, string>();

  private readonly platform: NodeJS.Platform;

  constructor(platform: NodeJS.Platform = process.platform) {
    this.platform = platform;
  }

  private key(folder: string): string {
    const normalized = this.resolver().normalize(folder).replace(/[\\/]+$/, "");
    return this.platform === "win32" ? normalized.toLowerCase() : normalized;
  }

  private resolver(): typeof path.win32 {
    return this.platform === "win32" ? path.win32 : path.posix;
  }

  private isValidAbsolutePath(value: string): boolean {
    const resolver = this.resolver();
    if (typeof value !== "string" || !resolver.isAbsolute(value) || value.includes("\0")) return false;
    return !value.split(/[\\/]/).some((part) => part === ".." || part === ".");
  }

  admitFolder(folder: string): void {
    if (!this.isValidAbsolutePath(folder)) return;
    this.folders.set(this.key(folder), folder);
  }

  admitFolderTree(folder: string): void {
    if (!this.isValidAbsolutePath(folder)) return;
    this.folderTrees.set(this.key(folder), folder);
  }

  admitFile(file: string): void {
    if (!this.isValidAbsolutePath(file)) return;
    this.admitFolder(this.resolver().dirname(file));
  }

  /** An absolute, normalized image path whose folder or ancestor subtree was admitted. */
  allows(file: string, supportedExtensions: ReadonlySet<string>): boolean {
    if (!this.isValidAbsolutePath(file)) return false;
    if (!supportedExtensions.has(extensionOf(file))) return false;
    const dirKey = this.key(this.resolver().dirname(file));
    if (this.folders.has(dirKey)) return true;
    const sep = this.platform === "win32" ? "\\" : "/";
    for (const treeKey of this.folderTrees.keys()) {
      if (dirKey === treeKey || dirKey.startsWith(`${treeKey}${sep}`)) return true;
    }
    return false;
  }

  clear(): void {
    this.folders.clear();
    this.folderTrees.clear();
  }
}
