import type { FolderRecord, FolderReorderPlacement } from "@mangoo/core-client";

export type { FolderReorderPlacement };

export const MANGOO_LIBRARY_DRAG_MIME = "application/x-mangoo-library-drag";

export type LibraryDragPayload =
  | {
      kind: "files";
      rootId: number;
      fileIds: number[];
      sourceFolderIds: number[];
    }
  | {
      kind: "folder";
      rootId: number;
      folderId: number;
      parentId: number | null;
    };

export interface LibraryDropTarget {
  rootId: number;
  folderId: number;
  parentId?: number | null;
  isRoot?: boolean;
}

export type FolderReorderAxis = "vertical" | "horizontal";

export function canReorderSiblingFolder(
  payload: LibraryDragPayload | null | undefined,
  target: LibraryDropTarget | null | undefined
): boolean {
  if (!payload || !target) return false;
  if (payload.kind !== "folder") return false;
  if (payload.rootId !== target.rootId) return false;
  if (payload.parentId === null || target.parentId === undefined || target.parentId === null) {
    return false;
  }
  if (payload.parentId !== target.parentId) return false;
  return payload.folderId !== target.folderId;
}

export function resolveSiblingReorderPlacement(
  ratio: number,
  axis: FolderReorderAxis
): FolderReorderPlacement | null {
  const edgeThreshold = axis === "vertical" ? 0.28 : 0.26;
  if (ratio <= edgeThreshold) return "before";
  if (ratio >= 1 - edgeThreshold) return "after";
  return null;
}

export function buildFolderParentMap(
  folderChildrenByParent: Record<number, readonly Pick<FolderRecord, "id" | "parentId">[]>,
  extraFolders?: Iterable<Pick<FolderRecord, "id" | "parentId">>
): Map<number, number | null> {
  const parents = new Map<number, number | null>();
  for (const [parentKey, children] of Object.entries(folderChildrenByParent)) {
    const parentId = Number(parentKey);
    const fallbackParent = Number.isFinite(parentId) ? parentId : null;
    for (const child of children) {
      parents.set(child.id, child.parentId ?? fallbackParent);
    }
  }
  if (extraFolders) {
    for (const folder of extraFolders) {
      parents.set(folder.id, folder.parentId);
    }
  }
  return parents;
}

export function isFolderDescendantOf(
  folderId: number,
  ancestorId: number,
  folderParentsById: ReadonlyMap<number, number | null>
): boolean {
  const visited = new Set<number>();
  let cursor: number | null | undefined = folderId;
  while (cursor !== null && cursor !== undefined) {
    if (cursor === ancestorId) return true;
    if (visited.has(cursor)) return false;
    visited.add(cursor);
    cursor = folderParentsById.get(cursor);
  }
  return false;
}

export function canDropLibraryPayload(
  payload: LibraryDragPayload | null | undefined,
  target: LibraryDropTarget | null | undefined,
  folderParentsById: ReadonlyMap<number, number | null>
): boolean {
  if (!payload || !target) return false;
  if (payload.rootId !== target.rootId) return false;

  if (payload.kind === "files") {
    if (payload.fileIds.length === 0) return false;
    if (
      payload.sourceFolderIds.length > 0 &&
      payload.sourceFolderIds.every((folderId) => folderId === target.folderId)
    ) {
      return false;
    }
    return true;
  }

  if (payload.parentId === null) return false;
  if (target.folderId === payload.folderId) return false;
  if (target.folderId === payload.parentId) return false;

  // Reject dropping a folder into any of its descendants (with cycle protection).
  const visited = new Set<number>();
  let cursor: number | null | undefined = target.folderId;
  while (cursor !== null && cursor !== undefined) {
    if (cursor === payload.folderId) return false;
    if (visited.has(cursor)) return false;
    visited.add(cursor);
    cursor = folderParentsById.get(cursor);
  }
  return true;
}

export function resolveDropEffect(effectAllowed: string | undefined | null): "copy" | "move" {
  // Windows OLE DoDragDrop initiated via Electron webContents.startDrag advertises
  // DROPEFFECT_COPY ("copy" / "copyLink"). Setting dropEffect = "move" causes Windows
  // OLE to reject the drop and suppress the DOM drop event.
  if (effectAllowed === "copy" || effectAllowed === "copyLink") {
    return "copy";
  }
  return "move";
}

export function serializeDragPayload(payload: LibraryDragPayload): string {
  return JSON.stringify(payload);
}

export function parseDragPayload(raw: string | null | undefined): LibraryDragPayload | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    const rootId = record.rootId;
    if (!isPositiveInt(rootId)) return null;

    if (record.kind === "files") {
      if (!Array.isArray(record.fileIds) || !Array.isArray(record.sourceFolderIds)) return null;
      const fileIds = record.fileIds.filter(isPositiveInt);
      const sourceFolderIds = record.sourceFolderIds.filter(isPositiveInt);
      if (fileIds.length === 0 || fileIds.length !== record.fileIds.length) return null;
      if (sourceFolderIds.length !== record.sourceFolderIds.length) return null;
      return { kind: "files", rootId, fileIds, sourceFolderIds };
    }

    if (record.kind === "folder") {
      const folderId = record.folderId;
      const parentId = record.parentId;
      if (!isPositiveInt(folderId)) return null;
      if (parentId !== null && !isPositiveInt(parentId)) return null;
      return { kind: "folder", rootId, folderId, parentId };
    }
    return null;
  } catch {
    return null;
  }
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}
