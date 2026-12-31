import type { DirectorySortState, FolderRecord } from "@mangoo/core-client";

export type FolderChildrenByParent = Record<number, FolderRecord[]>;

export function reconcileFolderExpansionForSelection(
  current: Set<number>,
  folderId: number,
  hasChildren: boolean | undefined
) {
  const shouldExpand = hasChildren !== false;
  if (current.has(folderId) === shouldExpand) {
    return current;
  }
  const next = new Set(current);
  if (shouldExpand) {
    next.add(folderId);
  } else {
    next.delete(folderId);
  }
  return next;
}

export function mergeFolderChildrenByParent(
  current: FolderChildrenByParent,
  parentId: number,
  incoming: FolderRecord[],
  order: DirectorySortState["effectiveOrder"] = "name_desc"
): FolderChildrenByParent {
  if (incoming.length === 0) {
    return current;
  }

  const existing = current[parentId] ?? [];
  if (order === "manual") {
    const incomingById = new Map(incoming.map((folder) => [folder.id, folder]));
    const seen = new Set<number>();
    const merged: FolderRecord[] = [];
    for (const folder of existing) {
      const replacement = incomingById.get(folder.id);
      merged.push(replacement ?? folder);
      seen.add(folder.id);
    }
    for (const folder of incoming) {
      if (!seen.has(folder.id)) {
        merged.push(folder);
        seen.add(folder.id);
      }
    }
    if (merged.length === existing.length && merged.every((folder, i) => folder === existing[i])) {
      return current;
    }
    return { ...current, [parentId]: merged };
  }

  // Core pages are already globally ordered. Merge with sparse ancestor rows
  // without reversing pages or locale-sorting the loaded directory tree.
  const incomingIds = new Set(incoming.map((folder) => folder.id));
  const retained = existing.filter((folder) => !incomingIds.has(folder.id));
  const merged: FolderRecord[] = [];
  let index = 0;
  for (const folder of incoming) {
    while (index < retained.length && compareFolderRecords(retained[index], folder, order) < 0) merged.push(retained[index++]);
    merged.push(folder);
  }
  merged.push(...retained.slice(index));
  if (merged.length === existing.length && merged.every((folder, i) => folder === existing[i])) return current;
  return { ...current, [parentId]: merged };
}

export function mergeFolderAncestorPath(
  current: FolderChildrenByParent,
  path: FolderRecord[],
  sortStates: ReadonlyMap<number, DirectorySortState> = new Map()
): FolderChildrenByParent {
  let next = current;
  for (let index = 1; index < path.length; index += 1) {
    const parentId = path[index - 1].id;
    next = mergeFolderChildrenByParent(next, parentId, [path[index]], sortStates.get(parentId)?.effectiveOrder);
  }
  return next;
}

export function expandFolderPath(current: Set<number>, path: FolderRecord[]): Set<number> {
  if (path.length < 2) {
    return current;
  }

  const next = new Set(current);
  for (let index = 0; index < path.length - 1; index += 1) {
    next.add(path[index].id);
  }
  if (next.size === current.size) {
    return current;
  }
  return next;
}

export function collectLoadedBranchFolderIds(
  childrenByParent: FolderChildrenByParent,
  rootFolderId: number
): number[] {
  const result: number[] = [];
  const visited = new Set<number>([rootFolderId]);
  const queue: number[] = [rootFolderId];
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    result.push(currentId);
    const children = childrenByParent[currentId];
    if (!children) continue;
    for (const child of children) {
      if (!visited.has(child.id)) {
        visited.add(child.id);
        queue.push(child.id);
      }
    }
  }
  return result;
}

export function collapseFolderBranchExpandedIds(
  current: Set<number>,
  childrenByParent: FolderChildrenByParent,
  rootFolderId: number
): Set<number> {
  const branchIds = collectLoadedBranchFolderIds(childrenByParent, rootFolderId);
  let changed = false;
  for (const id of branchIds) {
    if (current.has(id)) {
      changed = true;
      break;
    }
  }
  if (!changed) {
    return current;
  }
  const next = new Set(current);
  for (const id of branchIds) {
    next.delete(id);
  }
  return next;
}

export function expandFolderBranchExpandedIds(
  current: Set<number>,
  folderIds: Iterable<number>
): Set<number> {
  let changed = false;
  for (const id of folderIds) {
    if (!current.has(id)) {
      changed = true;
      break;
    }
  }
  if (!changed) {
    return current;
  }
  const next = new Set(current);
  for (const id of folderIds) {
    next.add(id);
  }
  return next;
}

/**
 * Produces the same natural ASCII case-insensitive sort key as Core's
 * `crates/core/src/db/sort_key.rs::natural_sort_key` so sparse ancestor merges
 * stay consistent with SQLite keyset pagination.
 */
export function naturalSortKey(name: string): string {
  let out = "";
  let i = 0;
  while (i < name.length) {
    const code = name.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      let end = i + 1;
      while (end < name.length) {
        const nextCode = name.charCodeAt(end);
        if (nextCode < 48 || nextCode > 57) break;
        end += 1;
      }
      let sigStart = i;
      while (sigStart < end && name.charCodeAt(sigStart) === 48) {
        sigStart += 1;
      }
      const significant = sigStart === end ? "0" : name.slice(sigStart, end);
      const len = Math.min(significant.length, 9999);
      out += `0${String(len).padStart(4, "0")}${significant}`;
      i = end;
    } else if (code >= 65 && code <= 90) {
      out += String.fromCharCode(code + 32);
      i += 1;
    } else {
      out += name[i];
      i += 1;
    }
  }
  return `${out}\0${name}`;
}

const folderSortKeyCache = new WeakMap<FolderRecord, string>();
const SURROGATE_RE = /[\uD800-\uDFFF]/;

function cachedFolderSortKey(folder: FolderRecord): string {
  let key = folderSortKeyCache.get(folder);
  if (key === undefined) {
    key = naturalSortKey(folder.name);
    folderSortKeyCache.set(folder, key);
  }
  return key;
}

export function compareFolderRecords(left: FolderRecord, right: FolderRecord, order: DirectorySortState["effectiveOrder"] = "name_desc"): number {
  const aKey = cachedFolderSortKey(left);
  const bKey = cachedFolderSortKey(right);
  let result = 0;
  if (!SURROGATE_RE.test(aKey) && !SURROGATE_RE.test(bKey)) {
    // For BMP-only strings (ASCII, CJK, etc.), UTF-16 code-unit order is
    // identical to Unicode scalar / SQLite UTF-8 BINARY order.
    if (aKey < bKey) result = -1;
    else if (aKey > bKey) result = 1;
  } else {
    // SQLite BINARY compares UTF-8 bytes, equivalent to Unicode scalar order.
    // JS string comparison compares UTF-16 units and differs for astral names.
    const a = Array.from(aKey);
    const b = Array.from(bKey);
    for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
      result = a[index].codePointAt(0)! - b[index].codePointAt(0)!;
      if (result) break;
    }
    result ||= a.length - b.length;
  }
  result ||= left.id - right.id;
  return order === "name_desc" ? -result : result;
}

export function isFolderKnownChildless({
  hasChildren,
  childrenLoaded,
  loadedChildCount,
  loading,
  hasMore = false,
  loadFailed = false
}: {
  hasChildren?: boolean;
  childrenLoaded: boolean;
  loadedChildCount: number;
  loading: boolean;
  hasMore?: boolean;
  loadFailed?: boolean;
}) {
  // Cached metadata may predate a scan. Positive evidence and unfinished or
  // failed reads must keep the branch reachable, even after a formerly empty page.
  if (loadedChildCount > 0 || hasMore || loading || loadFailed) return false;
  return hasChildren === false || childrenLoaded;
}

export function folderShowsOpenIcon({
  expanded,
  knownChildless,
  selected
}: {
  expanded: boolean;
  knownChildless: boolean;
  selected: boolean;
}) {
  return knownChildless ? selected : expanded;
}
