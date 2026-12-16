import type { FolderRecord, RootRecord } from "@mangoo/core-client";

export type PathTarget = { rootId: number; folderId: number | null; fileName?: string };

export function shellPath(value: string) {
  if (!/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(value)) return value;
  const path = value.replaceAll("/", "\\");
  if (/^\\\\\?\\UNC\\/i.test(path)) return "\\\\" + path.slice(8);
  if (/^\\\\\?\\[a-z]:\\/i.test(path)) return path.slice(4);
  return path;
}

export function libraryItemPath(
  root: Pick<RootRecord, "id" | "rootFolderId" | "path">,
  folders: readonly Pick<FolderRecord, "id" | "parentId" | "rootId" | "name">[],
  target: PathTarget
): string | null {
  if (root.id !== target.rootId || !root.path) return null;
  const parts: string[] = [];
  if (target.fileName !== undefined) parts.push(target.fileName);
  if (target.folderId != null && target.folderId !== root.rootFolderId) {
    const byId = new Map(folders.map(folder => [folder.id, folder]));
    const seen = new Set<number>();
    let id: number | null = target.folderId;
    while (id !== root.rootFolderId) {
      if (id == null || seen.has(id)) return null;
      seen.add(id);
      const folder = byId.get(id);
      if (!folder || folder.rootId !== root.id || folder.parentId === null) return null;
      parts.push(folder.name);
      id = folder.parentId;
    }
  }
  const base = shellPath(root.path);
  const windows = /^(?:[a-z]:\\|\\\\)/i.test(base);
  if (parts.some(part => !part || part === "." || part === ".." || part.includes("/") ||
    part.includes("\0") || (windows && /[\\:]/.test(part)))) return null;
  if (parts.length === 0) return base;
  return [base.replace(/[\\/]+$/, ""), ...parts.reverse()].join(windows ? "\\" : "/");
}
