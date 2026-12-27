import type { FolderRecord } from "@mangoo/core-client";

export type SubfolderSiblingPosition = "single" | "first" | "middle" | "last";

export interface VisibleSubfolderEntry {
  ancestorGroupPositions: SubfolderSiblingPosition[];
  depth: number;
  folder: FolderRecord;
  inheritedGroupPosition: SubfolderSiblingPosition | null;
  parentId: number;
  siblingIndex: number;
  siblingCount: number;
  siblingPosition: SubfolderSiblingPosition;
}

export function buildVisibleSubfolderEntries({
  childFoldersByParentId,
  expandedFolderIds,
  parentFolderId,
  recursiveExpansionEnabled
}: {
  childFoldersByParentId: Record<number, FolderRecord[]>;
  expandedFolderIds: Set<number>;
  parentFolderId: number | null;
  recursiveExpansionEnabled: boolean;
}): VisibleSubfolderEntry[] {
  if (parentFolderId === null) {
    return [];
  }

  const entries: VisibleSubfolderEntry[] = [];
  const visited = new Set<number>();

  const appendChildren = (parentId: number, depth: number) => {
    const folders = childFoldersByParentId[parentId] ?? [];
    folders.forEach((folder, siblingIndex) => {
      if (visited.has(folder.id)) {
        return;
      }
      visited.add(folder.id);
      entries.push({
        ancestorGroupPositions: [],
        depth,
        folder,
        inheritedGroupPosition: null,
        parentId,
        siblingCount: folders.length,
        siblingIndex,
        siblingPosition: resolveSiblingPosition(siblingIndex, folders.length)
      });
      if (recursiveExpansionEnabled && expandedFolderIds.has(folder.id)) {
        appendChildren(folder.id, depth + 1);
      }
    });
  };

  appendChildren(parentFolderId, 0);
  assignAncestorGroupPositions(entries);
  return entries;
}

function assignAncestorGroupPositions(entries: VisibleSubfolderEntry[]) {
  let maxDepth = 0;
  for (const entry of entries) {
    if (entry.depth > maxDepth) {
      maxDepth = entry.depth;
    }
    entry.ancestorGroupPositions = entry.depth > 0 ? new Array<SubfolderSiblingPosition>(entry.depth) : [];
    entry.inheritedGroupPosition = null;
  }

  for (let level = 1; level <= maxDepth; level += 1) {
    let runStart = -1;
    const flushRun = (exclusiveEnd: number) => {
      if (runStart < 0) {
        return;
      }
      const count = exclusiveEnd - runStart;
      for (let index = runStart; index < exclusiveEnd; index += 1) {
        const position = resolveSiblingPosition(index - runStart, count);
        entries[index].ancestorGroupPositions[level - 1] = position;
        if (level === 1) {
          entries[index].inheritedGroupPosition = position;
        }
      }
      runStart = -1;
    };

    entries.forEach((entry, index) => {
      if (entry.depth < level) {
        flushRun(index);
        return;
      }
      if (runStart < 0) {
        runStart = index;
      }
    });
    flushRun(entries.length);
  }
}

function resolveSiblingPosition(index: number, count: number): SubfolderSiblingPosition {
  if (count <= 1) {
    return "single";
  }
  if (index === 0) {
    return "first";
  }
  if (index === count - 1) {
    return "last";
  }
  return "middle";
}
