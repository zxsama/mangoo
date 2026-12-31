import type { RootRecord, SearchParams } from "@mangoo/core-client";

export interface NavigationHistorySearchSnapshot {
  q: string;
  sort: NonNullable<SearchParams["sort"]>;
  fileGroups?: SearchParams["fileGroups"];
  extensions?: SearchParams["extensions"];
  excludedExtensions?: SearchParams["excludedExtensions"];
  excludedFileTerms?: SearchParams["excludedFileTerms"];
  excludedFolderTerms?: SearchParams["excludedFolderTerms"];
  minBytes?: number;
  maxBytes?: number;
  modifiedSince?: number;
  untagged?: boolean;
  unrated?: boolean;
  minRating?: 1 | 2 | 3 | 4 | 5;
  favorite?: boolean;
  tagIds: number[];
}

export interface NavigationHistoryEntry {
  rootId: number;
  folderId: number | null;
  hasChildren?: boolean;
  showChildFolderContents: boolean;
  search: NavigationHistorySearchSnapshot;
  selectedMediaId: number | null;
  previewOpen: boolean;
}

export interface NavigationHistoryState {
  entries: NavigationHistoryEntry[];
  index: number;
}

export const DEFAULT_NAVIGATION_HISTORY_MAX_ENTRIES = 100;

export function emptyNavigationSearchState(
  sort: NonNullable<SearchParams["sort"]> = "name_asc"
): NavigationHistorySearchSnapshot {
  return {
    q: "",
    minRating: undefined,
    favorite: undefined,
    tagIds: [],
    sort
  };
}

export function cloneNavigationSearchState(
  search: NavigationHistorySearchSnapshot
): NavigationHistorySearchSnapshot {
  return {
    q: search.q,
    sort: search.sort,
    fileGroups: search.fileGroups ? [...search.fileGroups] : undefined,
    extensions: search.extensions ? [...search.extensions] : undefined,
    excludedExtensions: search.excludedExtensions ? [...search.excludedExtensions] : undefined,
    excludedFileTerms: search.excludedFileTerms ? [...search.excludedFileTerms] : undefined,
    excludedFolderTerms: search.excludedFolderTerms ? [...search.excludedFolderTerms] : undefined,
    minBytes: search.minBytes,
    maxBytes: search.maxBytes,
    modifiedSince: search.modifiedSince,
    untagged: search.untagged,
    unrated: search.unrated,
    minRating: search.minRating,
    favorite: search.favorite,
    tagIds: [...search.tagIds]
  };
}

export function isNavigationSearchActive(search: NavigationHistorySearchSnapshot): boolean {
  return Boolean(
    search.q.trim() ||
      search.fileGroups?.length ||
      search.minRating ||
      search.favorite !== undefined ||
      search.tagIds.length ||
      search.extensions?.length ||
      search.excludedExtensions?.length ||
      search.excludedFileTerms?.length ||
      search.excludedFolderTerms?.length ||
      search.minBytes !== undefined ||
      search.maxBytes !== undefined ||
      search.modifiedSince !== undefined ||
      search.untagged ||
      search.unrated
  );
}

export function normalizeHistoryEntry(
  entry: NavigationHistoryEntry,
  roots: readonly Pick<RootRecord, "id" | "rootFolderId">[]
): NavigationHistoryEntry {
  const root = roots.find((item) => item.id === entry.rootId);
  const canonicalFolderId =
    entry.folderId === null && root?.rootFolderId != null ? root.rootFolderId : entry.folderId;
  return {
    rootId: entry.rootId,
    folderId: canonicalFolderId,
    hasChildren: entry.hasChildren,
    showChildFolderContents: entry.showChildFolderContents,
    search: cloneNavigationSearchState(entry.search),
    selectedMediaId: entry.selectedMediaId,
    previewOpen: entry.previewOpen
  };
}

function normalizedArrayKey(values: readonly (string | number)[] | undefined): string {
  if (!values || values.length === 0) return "";
  return [...values].map(String).sort().join(",");
}

export function navigationSearchKey(search: NavigationHistorySearchSnapshot): string {
  return JSON.stringify({
    q: search.q.trim(),
    sort: search.sort,
    fg: normalizedArrayKey(search.fileGroups),
    ext: normalizedArrayKey(search.extensions),
    exExt: normalizedArrayKey(search.excludedExtensions),
    exFile: normalizedArrayKey(search.excludedFileTerms),
    exDir: normalizedArrayKey(search.excludedFolderTerms),
    minB: search.minBytes ?? null,
    maxB: search.maxBytes ?? null,
    mod: search.modifiedSince ?? null,
    unt: Boolean(search.untagged),
    unr: Boolean(search.unrated),
    minR: search.minRating ?? null,
    fav: search.favorite ?? null,
    tags: normalizedArrayKey(search.tagIds)
  });
}

export function sameNavigationLocation(
  left: NavigationHistoryEntry | undefined,
  right: NavigationHistoryEntry | undefined
): boolean {
  if (!left || !right) {
    return false;
  }
  return (
    left.rootId === right.rootId &&
    left.folderId === right.folderId &&
    left.showChildFolderContents === right.showChildFolderContents &&
    left.previewOpen === right.previewOpen &&
    (!left.previewOpen || left.selectedMediaId === right.selectedMediaId) &&
    navigationSearchKey(left.search) === navigationSearchKey(right.search)
  );
}

export function createEmptyNavigationHistory(): NavigationHistoryState {
  return { entries: [], index: -1 };
}

export function initializeNavigationHistory(
  history: NavigationHistoryState,
  entry: NavigationHistoryEntry
): NavigationHistoryState {
  if (history.index >= 0 && history.entries.length > 0) {
    return history;
  }
  return {
    entries: [cloneEntry(entry)],
    index: 0
  };
}

export function pushNavigationHistory(
  history: NavigationHistoryState,
  entry: NavigationHistoryEntry,
  maxEntries = DEFAULT_NAVIGATION_HISTORY_MAX_ENTRIES
): NavigationHistoryState {
  const cloned = cloneEntry(entry);
  const current = history.index >= 0 ? history.entries[history.index] : undefined;
  if (sameNavigationLocation(current, cloned)) {
    const merged: NavigationHistoryEntry = {
      ...current!,
      hasChildren: cloned.hasChildren ?? current!.hasChildren,
      selectedMediaId: cloned.selectedMediaId ?? current!.selectedMediaId
    };
    if (
      merged.hasChildren === current!.hasChildren &&
      merged.selectedMediaId === current!.selectedMediaId
    ) {
      return history;
    }
    const entries = [...history.entries];
    entries[history.index] = merged;
    return { entries, index: history.index };
  }
  const entries = history.index >= 0 ? history.entries.slice(0, history.index + 1) : [];
  entries.push(cloned);
  if (maxEntries > 0 && entries.length > maxEntries) {
    const overflow = entries.length - maxEntries;
    entries.splice(0, overflow);
  }
  return {
    entries,
    index: entries.length - 1
  };
}

export function updateCurrentNavigationEntry(
  history: NavigationHistoryState,
  patch: Partial<
    Pick<
      NavigationHistoryEntry,
      "folderId" | "hasChildren" | "selectedMediaId" | "previewOpen" | "showChildFolderContents" | "search"
    >
  >
): NavigationHistoryState {
  if (history.index < 0 || history.index >= history.entries.length) {
    return history;
  }
  const current = history.entries[history.index];
  const next: NavigationHistoryEntry = {
    ...current,
    ...patch,
    search: patch.search ? cloneNavigationSearchState(patch.search) : current.search
  };
  if (
    next.folderId === current.folderId &&
    next.hasChildren === current.hasChildren &&
    next.selectedMediaId === current.selectedMediaId &&
    next.previewOpen === current.previewOpen &&
    next.showChildFolderContents === current.showChildFolderContents &&
    next.search === current.search
  ) {
    return history;
  }
  const entries = [...history.entries];
  entries[history.index] = next;
  return { entries, index: history.index };
}

export function stepNavigationHistory(
  history: NavigationHistoryState,
  direction: -1 | 1
): { history: NavigationHistoryState; entry: NavigationHistoryEntry } | null {
  const nextIndex = history.index + direction;
  if (nextIndex < 0 || nextIndex >= history.entries.length) {
    return null;
  }
  const entry = history.entries[nextIndex];
  return {
    history: {
      entries: history.entries,
      index: nextIndex
    },
    entry: cloneEntry(entry)
  };
}

export function pruneNavigationHistory(
  history: NavigationHistoryState,
  keep: (entry: NavigationHistoryEntry) => boolean
): NavigationHistoryState {
  if (history.entries.length === 0) {
    return history;
  }
  const kept: NavigationHistoryEntry[] = [];
  let nextIndex = -1;
  let removedAny = false;

  for (let i = 0; i < history.entries.length; i += 1) {
    const entry = history.entries[i];
    if (!keep(entry)) {
      removedAny = true;
      continue;
    }
    const prev = kept[kept.length - 1];
    if (sameNavigationLocation(prev, entry)) {
      removedAny = true;
      if (i <= history.index) {
        nextIndex = kept.length - 1;
      }
      continue;
    }
    kept.push(entry);
    if (i <= history.index) {
      nextIndex = kept.length - 1;
    }
  }

  if (!removedAny) {
    return history;
  }
  if (kept.length === 0) {
    return createEmptyNavigationHistory();
  }
  if (nextIndex < 0) {
    nextIndex = 0;
  }
  return {
    entries: kept,
    index: Math.min(nextIndex, kept.length - 1)
  };
}

function cloneEntry(entry: NavigationHistoryEntry): NavigationHistoryEntry {
  return {
    rootId: entry.rootId,
    folderId: entry.folderId,
    hasChildren: entry.hasChildren,
    showChildFolderContents: entry.showChildFolderContents,
    search: cloneNavigationSearchState(entry.search),
    selectedMediaId: entry.selectedMediaId,
    previewOpen: entry.previewOpen
  };
}
