import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { libraryItemPath, type PathTarget } from "./libraryPath";
import { buildFolderParentMap, isFolderDescendantOf } from "../features/file-ops/libraryDragDrop";
import {
  cloneNavigationSearchState,
  createEmptyNavigationHistory,
  emptyNavigationSearchState,
  initializeNavigationHistory,
  isNavigationSearchActive,
  navigationSearchKey,
  normalizeHistoryEntry,
  pruneNavigationHistory,
  pushNavigationHistory,
  stepNavigationHistory,
  updateCurrentNavigationEntry,
  type NavigationHistoryEntry,
  type NavigationHistoryState
} from "./navigationHistory";
import type {
  ActiveLibraryResponse,
  AddRootExclusionRequest,
  CreateWebLinkRequest,
  WebLinkCreated,
  FileOperationRecord,
  FolderRecord,
  UpdateFolderAppearanceRequest,
  UpdateRootAppearanceRequest,
  DirectorySortRule,
  DirectorySortState,
  FolderDetailsResponse,
  FolderMetadataRecord,
  FolderReorderPlacement,
  MediaDetailsResponse,
  MediaRecord,
  RootExcludedDirectoryRecord,
  RootExclusionAddResponse,
  RootExclusionCandidateRecord,
  RootExclusionRemoveResponse,
  RootRecord,
  SaveTextPreviewResponse,
  ScanSummary,
  SearchParams,
  TagRecord,
  TaskRecord,
  ThumbnailCacheRefreshMode,
  ThumbnailCacheSnapshotResponse,
  ThumbnailCacheStatsResponse,
  ThumbnailResponse,
  TransformImageRequest,
  UserMetadataRecord,
  UserMetadataUpdate
} from "@mangoo/core-client";
import type { MediaFocusRequest } from "@mangoo/notification-contract";
import { CoreApiError } from "@mangoo/core-client";
import { createCoreClient } from "./client";
import { subscribeThumbnailBulkSync } from "./thumbnailBulkSync";
import { useBrowseStatus } from "./useBrowseStatus";
import { reconcileFolderAppearanceRead, replaceFolderAppearance, replaceFolderAppearanceInMap } from "./folderAppearanceState";
import { readDesktopDiagnostics, subscribeLibraryPhase, type DesktopDiagnostics } from "./desktop";
import {
  collapseFolderBranchExpandedIds,
  expandFolderBranchExpandedIds,
  expandFolderPath,
  mergeFolderAncestorPath,
  mergeFolderChildrenByParent,
  reconcileFolderExpansionForSelection
} from "./folderTreeState";
import {
  abortPendingThumbnailBlobs,
  configureSessionOnlyThumbnails,
  invalidateFailedThumbnailState,
  invalidateMediaResourceCaches,
  isFreshThumbnailForMediaRecord,
  isLiveThumbnailResponseForMediaRecord,
  mediaContentSignature,
  pickPreferredThumbnailResponse,
  readCachedThumbnailStates,
  requestThumbnailState,
  resetMediaCachesForLibrarySwitch,
  subscribeThumbnailMisses,
  type ThumbnailRequestPriority,
  shouldRequestThumbnailState
} from "./mediaResources";
import { runThumbnailCacheEnqueueBatches } from "./thumbnailCacheEnqueue";
import { runCancellableMediaFocusLocate } from "./mediaFocusLocateWorkflow";
import {
  applyMediaWindowSlots,
  excludeMediaSlots,
  folderScanCovered,
  INITIAL_MEDIA_WINDOW_LIMIT,
  MEDIA_WINDOW_MAX_LIMIT,
  mediaWindowEviction,
  mergeLoadedMediaRanges,
  missingMediaWindow,
  scanRefreshIntervalMs
} from "./mediaWindow";
import { decideRootScanRefresh, scanTargets } from "./scanRefresh";
import { decideRemoveRootRedirect, prepareRootRemoval } from "./removeRootRedirect";
import {
  createLibraryErrorReportAttempt,
  publishThumbnailCacheStats,
  reportLibraryError,
  reportLibraryErrorAndRethrow,
  ReportedLibraryFailure,
  retryLibraryErrorReport,
  type LibraryErrorReportAttempt,
  type NotificationLibraryContext
} from "./notificationReporting";
import type { ThumbnailGenerationMode } from "../features/preview/previewPreferences";
import { invalidatePreviewBitmapsForMedia } from "../features/preview/previewBitmapSource";
import { subscribePluginChanges } from "../features/plugins/pluginQuerySync";

const FOLDER_PAGE_LIMIT = 500;
const RECURSIVE_EXPAND_CONCURRENCY = 6;
export const RECURSIVE_EXPAND_MAX_FOLDERS = 150;
export const RECURSIVE_EXPAND_MAX_REVEALED_ITEMS = 1200;
export type DirectorySortTarget = { kind: "root" | "folder"; id: number };
const SEARCH_DEBOUNCE_MS = 250;
const INTERACTIVE_FOLDER_SCAN_DEBOUNCE_MS = 300;
const SELECTED_THUMBNAIL_REPOLL_MS = 400;
const FOLDER_DETAILS_FRESH_TTL_MS = 5000;
// Coalescing window for visible/ahead priority-scope syncs during continuous
// scroll and rapid browsing transitions. Leading visible and non-empty changed
// selected updates coalesce onto a microtask so same-commit updates merge into
// a single POST; subsequent updates inside the window collapse into a trailing
// flush once the window elapses.
const THUMBNAIL_SCOPE_SYNC_DEBOUNCE_MS = 260;
// Grace window (ms) a file stays "retained" after it last left the viewport
// scope. While retained, Core keeps its thumbnail task warm (demoted to
// background, never cancelled), so scrolling back within the window does not
// lose or regenerate the tile. Once elapsed, the file drops out of
// `retainedFileIds` and Core may cancel its pending task (renderedOnly/cacheOnly)
// or bulk-demote it (allPersist). This IS the "delay a few seconds before
// cancelling" the user asked for.
const THUMBNAIL_SCOPE_RETENTION_MS = 6000;
export const SHOW_SUBFOLDER_CONTENTS_STORAGE_KEY = "mangoo.library.subfolder-content-open";
export const SHOW_SUBFOLDER_CONTENTS_CHANGED_EVENT = "mangoo:subfolder-content-changed";
const SEEN_THUMBNAIL_PERSIST_BATCH_SIZE = 128;
const SEEN_THUMBNAIL_PERSIST_DEBOUNCE_MS = 500;
const SEEN_THUMBNAIL_PERSIST_RETRY_MS = 10_000;

function libraryErrorCode(cause: unknown, fallbackCode: string): string {
  if (cause instanceof CoreApiError) {
    if (cause.body && typeof cause.body === "object") {
      const code = (cause.body as Record<string, unknown>).code;
      if (typeof code === "string" && code.trim()) return code;
    }
    return `http-${cause.status}`;
  }
  if (cause instanceof Error && cause.name && cause.name !== "Error") {
    return cause.name;
  }
  return fallbackCode;
}

export type LibrarySort = NonNullable<SearchParams["sort"]>;

function hasInventoryOrder(sort: LibrarySort): boolean {
  return sort.startsWith("name_") || sort.startsWith("mtime_");
}

function sameNumberArray(left: readonly number[], right: readonly number[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export type MinRatingFilter = 1 | 2 | 3 | 4 | 5;

export interface FileOpResult {
  ok: boolean;
  code?: string;
  message?: string;
  operations?: FileOperationRecord[];
}

export interface LibraryFilters extends Pick<
  SearchParams,
  | "fileGroups"
  | "extensions"
  | "excludedExtensions"
  | "excludedFileTerms"
  | "excludedFolderTerms"
  | "minBytes"
  | "maxBytes"
  | "modifiedSince"
  | "untagged"
  | "unrated"
> {
  minRating?: MinRatingFilter;
  favorite?: boolean;
  tagIds: number[];
}

export interface SearchState extends LibraryFilters {
  q: string;
  sort: LibrarySort;
}

export interface LibraryState {
  roots: RootRecord[];
  folders: FolderRecord[];
  media: MediaRecord[];
  mediaSlots: Map<number, MediaRecord>;
  mediaGeneration: number;
  mediaTotalCount: number;
  inventoryCount?: number;
  countingFiles?: boolean;
  folderCoverRevision?: number;
  loadedMediaRanges: Array<{ start: number; end: number }>;
  showChildFolderContents: boolean;
  canNavigateFolderBack: boolean;
  canNavigateFolderForward: boolean;
  selectedRootId: number | null;
  selectedFolderId: number | null;
  selectedFolderInfo: FolderRecord | null;
  selectedFolderDetails: FolderDetailsResponse | null;
  selectedMediaId: number | null;
  selectedMedia: MediaRecord | null;
  selectedMediaDetails: MediaDetailsResponse | null;
  selectedMetadata: UserMetadataRecord | null;
  folderChildrenByParent: Record<number, FolderRecord[]>;
  folderDescendantsByParent: Record<number, FolderRecord[]>;
  folderChildNextCursorByParent: Record<number, string | null>;
  expandedFolderIds: Set<number>;
  loadingFolderIds: Set<number>;
  failedFolderIds: Set<number>;
  loadingFolderDescendantIds: Set<number>;
  loadingMoreFolderIds: Set<number>;
  loading: boolean;
  switching: boolean;
  loadingMoreMedia: boolean;
  mediaHasMore: boolean;
  thumbnailStatesByMediaId: Record<number, ThumbnailResponse>;
  addingRoot: boolean;
  rescanningRootIds: Set<number>;
  scanningRootIds?: ReadonlySet<number>;
  scanningFolderIds?: ReadonlySet<number>;
  runningInteractiveFolderIds?: ReadonlySet<number>;
  scanActive: boolean;
  tags: TagRecord[];
  tagsById: Map<number, TagRecord>;
  searchState: SearchState;
  debouncedSearchQuery: string;
  searchActive: boolean;
  metadataSaving: boolean;
  folderMetadataSaving: boolean;
  lastScan: ScanSummary | null;
  diagnostics: DesktopDiagnostics | null;
  diagnosticsProbed: boolean;
  thumbnailCacheStats: ThumbnailCacheSnapshotResponse | null;
  thumbnailCacheStatsLibraryId: string | null;
  thumbnailCacheStatsLibraryName: string | null;
  thumbnailCacheStatsLoading: boolean;
  thumbnailCacheActionBusy: boolean;
  refreshThumbnailCacheStats: (options?: {
    requireNotificationPersistence?: boolean;
  }) => Promise<ThumbnailCacheSnapshotResponse | null>;
  generateCurrentFolderThumbnailCache: () => Promise<void>;
  generateCurrentTreeThumbnailCache: () => Promise<void>;
  generateAllThumbnailCache: () => Promise<void>;
  retryThumbnailCacheFailures: () => Promise<void>;
  clearThumbnailCache: () => Promise<void>;
  renameFile: (fileId: number, newName: string) => Promise<FileOpResult>;
  createWebLink: (folderId: number, input: CreateWebLinkRequest) => Promise<WebLinkCreated>;
  renameFolder: (folderId: number, newName: string) => Promise<FileOpResult>;
  moveItems: (input: {
    fileIds?: number[];
    folderIds?: number[];
    targetFolderId: number;
  }) => Promise<FileOpResult>;
  deleteItems: (input: {
    fileIds?: number[];
    folderIds?: number[];
    permanent: boolean;
  }) => Promise<FileOpResult>;
  setSelectedRootId: (rootId: number) => void;
  setSelectedFolder: (folder: FolderRecord) => void;
  setSelectedFolderInfo: (folder: FolderRecord | null) => void;
  navigateFolderBack: () => void;
  navigateFolderForward: () => void;
  recordPreviewHistory: (previewOpen: boolean, mediaId: number | null) => void;
  toggleShowChildFolderContents: () => void;
  setSelectedMediaId: (mediaId: number | null) => void;
  toggleFolderExpanded: (folderId: number) => void;
  expandFolder: (folderId: number) => void;
  expandFolderRecursive: (folderId: number) => Promise<void>;
  collapseFolderRecursive: (folderId: number) => void;
  toggleFolderExpandedRecursive: (folderId: number) => void;
  updateFolderAppearance: (folderId: number, input: UpdateFolderAppearanceRequest) => Promise<void>;
  updateRootAppearance: (rootId: number, input: UpdateRootAppearanceRequest) => Promise<void>;
  getDirectorySort: (target: DirectorySortTarget, signal?: AbortSignal) => Promise<DirectorySortState>;
  updateDirectorySort: (target: DirectorySortTarget, rule: DirectorySortRule | null) => Promise<DirectorySortState>;
  reorderFolderChildren: (
    parentFolderId: number,
    movedFolderId: number,
    anchorFolderId: number,
    placement: FolderReorderPlacement
  ) => Promise<DirectorySortState | null>;
  requestFolderChildren: (folderId: number, options?: { force?: boolean; signal?: AbortSignal }) => Promise<FolderRecord[]>;
  revealFolderPath: (folderId: number) => Promise<FolderRecord[]>;
  locateMedia: (request: MediaFocusRequest, options?: { signal?: AbortSignal }) => Promise<boolean>;
  requestThumbnailStates: (mediaIds: number[], priority: ThumbnailRequestPriority) => void;
  setExtraVisibleThumbnailIds: (mediaIds: number[]) => void;
  requestMediaWindow: (startIndex: number, endIndex: number) => void;
  loadMoreFolderChildren: (folderId: number) => Promise<void>;
  loadMoreMedia: () => Promise<void>;
  rescanRoot: (rootId: number) => Promise<void>;
  removeRoot: (rootId: number) => Promise<boolean>;
  listRootExclusions: (rootId: number, signal?: AbortSignal) => Promise<RootExcludedDirectoryRecord[]>;
  listRootExclusionCandidates: (
    rootId: number,
    parentRelativePath?: string | null,
    signal?: AbortSignal
  ) => Promise<RootExclusionCandidateRecord[]>;
  addRootExclusion: (
    rootId: number,
    input: AddRootExclusionRequest
  ) => Promise<RootExclusionAddResponse>;
  removeRootExclusion: (
    rootId: number,
    exclusionId: number
  ) => Promise<RootExclusionRemoveResponse>;
  refresh: () => Promise<void>;
  refreshFolder: (rootId: number, folderId: number | null) => Promise<void>;
  runPathAction: (target: PathTarget, action: (path: string) => Promise<boolean>) => Promise<void>;
  resolveItemPathSync: (target: PathTarget) => string | null;
  warmFolderAncestors: (rootId: number, folderId: number) => void;
  addRoot: (path: string) => Promise<void>;
  setQ: (q: string) => void;
  applyFilters: (filters: LibraryFilters) => void;
  setSort: (sort: LibrarySort) => void;
  updateMetadata: (fileId: number, patch: UserMetadataUpdate) => Promise<void>;
  updateFolderMetadata: (folderId: number, patch: UserMetadataUpdate) => Promise<void>;
  addFolderTag: (folderId: number, tagId: number) => Promise<void>;
  removeFolderTag: (folderId: number, tagId: number) => Promise<void>;
  transformImage: (fileId: number, input: TransformImageRequest) => Promise<MediaRecord>;
  setCustomThumbnail: (fileId: number, image: Blob | null) => Promise<boolean>;
  saveTextPreview: (
    fileId: number,
    text: string,
    expectedContentVersion: string
  ) => Promise<SaveTextPreviewResponse>;
  setFileTags: (fileId: number, tagIds: number[]) => Promise<void>;
  addFileTag: (fileId: number, tagId: number) => Promise<void>;
  removeFileTag: (fileId: number, tagId: number) => Promise<void>;
  createTag: (name: string, color?: string | null) => Promise<TagRecord | null>;
  deleteTag: (tagId: number) => Promise<void>;
}

type ScanRefreshSelectionToken = {
  rootId: number;
  folderId: number | null;
  version: number;
};

type LibrarySelectionScope = {
  rootId?: number | null;
  folderId?: number | null;
  selectFirst?: boolean;
  signal?: AbortSignal;
};

type FolderNavigationEntry = {
  rootId: number;
  folderId: number | null;
  hasChildren?: boolean;
};

type ThumbnailPriorityScope = {
  selected: number[];
  visible: number[];
  ahead: number[];
};

type PendingInteractiveScanRequest = {
  rootId: number;
  folderId: number;
  knownTaskIds: Set<number>;
};

type UseLibraryDataOptions = {
  activeLibraryId?: string | null;
  activeLibraryName?: string | null;
  persistentThumbnailCacheAutoRefresh: boolean;
  // How thumbnails are generated and whether they persist. Drives both the
  // whole-library auto-generation ("allPersist") and whether displayed
  // thumbnails are written to the DB at all ("cacheOnly" skips persistence).
  // Default "renderedOnly": only thumbnails actually rendered on screen persist.
  thumbnailGenerationMode?: ThumbnailGenerationMode;
  onBeforeDirectorySwitch?: (target: {
    rootId: number;
    folderId: number | null;
    sameDirectory: boolean;
    sameGrid: boolean;
  }) => void | { preserveSelection: boolean };
  onHistoryNavigate?: (
    entry: NavigationHistoryEntry,
    meta: { sameDirectory: boolean }
  ) => void;
};

export function useLibraryData(
  options: UseLibraryDataOptions = { persistentThumbnailCacheAutoRefresh: false }
): LibraryState {
  const client = useMemo(() => createCoreClient(), []);
  // Host discovery is valid before the first Library exists. Catalog requests
  // must wait for this authoritative snapshot, not the sidebar name/ready loop.
  const [libraryAdmission, setLibraryAdmission] = useState<ActiveLibraryResponse | null>(null);
  const libraryAdmissionRef = useRef(libraryAdmission);
  libraryAdmissionRef.current = libraryAdmission;
  const refreshLibraryAdmissionRef = useRef<(() => Promise<void>) | null>(null);
  const mediaPageGeneration = useRef(0);
  const mediaRefreshGeneration = useRef(0);
  const [presentationRevision, setPresentationRevision] = useState(0);
  const inFlightMediaPageKeys = useRef<Set<string>>(new Set());
  const loadedMediaPageKeys = useRef<Set<string>>(new Set());
  const inFlightFolderChildPageKeys = useRef<Set<string>>(new Set());
  const loadedFolderChildPageKeys = useRef<Set<string>>(new Set());
  const inFlightFolderDescendantIds = useRef<Set<number>>(new Set());
  const mediaPageControllersRef = useRef<Map<string, AbortController>>(new Map());
  const searchMediaPageControllersRef = useRef<Set<AbortController>>(new Set());
  const retiredMediaPageControllersRef = useRef<Set<AbortController>>(new Set());
  const navigationPendingCommitRef = useRef(false);
  const folderChildControllersRef = useRef<Map<string, AbortController>>(new Map());
  const folderDescendantControllersRef = useRef<Map<number, AbortController>>(new Map());
  const recursiveFolderExpandControllersRef = useRef<Map<number, AbortController>>(new Map());
  const folderChildInitialRequestsRef = useRef<Map<number, Promise<FolderRecord[]>>>(
    new Map()
  );
  const folderAncestorRequestsRef = useRef<Map<number, Promise<FolderRecord[]>>>(new Map());
  const folderAncestorControllersRef = useRef<Map<number, AbortController>>(new Map());
  const folderAncestorPathCacheRef = useRef<Map<number, FolderRecord[]>>(new Map());
  const warmedAncestorFolderIdsRef = useRef<Set<number>>(new Set());
  const thumbnailStateControllersRef = useRef<Map<ThumbnailRequestPriority, AbortController>>(
    new Map()
  );
  const seenThumbnailPersistIdsRef = useRef<Map<number, string>>(new Map());
  const persistedThumbnailSignaturesRef = useRef(new Set<string>());
  const seenThumbnailPersistFlushTimerRef = useRef<number | null>(null);
  const seenThumbnailPersistFlushInFlightRef = useRef(false);
  const seenThumbnailPersistControllerRef = useRef<AbortController | null>(null);
  const seenThumbnailPersistActiveRef = useRef(true);
  const loadTasksRequestRef = useRef<Promise<TaskRecord[]> | null>(null);
  const loadTasksControllerRef = useRef<AbortController | null>(null);
  const libraryRequestGenerationRef = useRef(0);
  const folderAppearanceVersionRef = useRef(0);
  const folderAppearanceSavedRef = useRef(new Map<number, { version: number; folder: FolderRecord }>());
  const folderAppearanceLifetimeRef = useRef(0);
  const rootAppearanceVersionRef = useRef(0);
  const rootAppearanceSavedRef = useRef(new Map<number, { version: number; root: RootRecord }>());
  const rootReadGenerationRef = useRef(0);
  const folderSortStatesRef = useRef(new Map<number, DirectorySortState>());
  const folderSortGenerationRef = useRef(new Map<number, number>());
  const folderChildrenLoadedRef = useRef(new Set<number>());
  const pendingSortReloadsRef = useRef(new Map<number, number>());
  useEffect(() => () => { folderAppearanceLifetimeRef.current += 1; }, []);
  useEffect(() => {
    // Folder integer IDs are local to one catalog. Clear only folder-owned
    // state when admission changes; an appearance save never changes admission.
    folderAppearanceSavedRef.current.clear();
    rootAppearanceSavedRef.current.clear();
    rootReadGenerationRef.current += 1;
    folderSortStatesRef.current.clear();
    folderSortGenerationRef.current.clear();
    folderChildrenLoadedRef.current.clear();
    pendingSortReloadsRef.current.clear();
    folderChildrenByParentRef.current = {};
    folderDescendantsByParentRef.current = {};
    folderAncestorPathCacheRef.current.clear();
    warmedAncestorFolderIdsRef.current.clear();
    userMetadataCacheRef.current.clear();
    mediaDetailsCacheRef.current.clear();
    folderDetailsCacheRef.current.clear();
    folderDetailsFetchedAtRef.current.clear();
    setFolderChildrenByParent({});
    setFolderDescendantsByParent({});
    setFolderChildNextCursorByParent({});
    setFailedFolderIds(new Set());
    setSelectedFolderInfoState(null);
    setSelectedFolderDetails(null);
    setSelectedMediaDetails(null);
  }, [libraryAdmission]);
  const prepareNavigationMediaReloadRef = useRef<
    ((options?: { preserveFolders?: boolean }) => void) | null
  >(null);
  const interactiveFolderScanControllerRef = useRef<AbortController | null>(null);
  const thumbnailPriorityScopeSyncControllerRef = useRef<AbortController | null>(null);
  const thumbnailCacheStatsControllerRef = useRef<AbortController | null>(null);
  const activeLibraryContextRef = useRef<NotificationLibraryContext | null>(null);
  activeLibraryContextRef.current =
    options.activeLibraryId && options.activeLibraryName
      ? {
          libraryId: options.activeLibraryId,
          libraryName: options.activeLibraryName
        }
      : null;
  const thumbnailCacheActionControllerRef = useRef<AbortController | null>(null);
  const thumbnailCacheAutoRefreshTimerRef = useRef<number | null>(null);
  const lastThumbnailCacheAutoRefreshScopeKeyRef = useRef<string | null>(null);
  const autoRefreshThumbnailsControllerRef = useRef<AbortController | null>(null);
  const lastAutoInteractiveScanKeyRef = useRef<string | null>(null);
  // Independent from `thumbnailCacheActionControllerRef`: that ref is the
  // single shared "bulk action" slot behind the Settings buttons (generate
  // folder/tree/all, manual retry-failures), all funneled through
  // `enqueueThumbnailCacheLoop` + `thumbnailCacheActionBusy`. The browse-time
  // auto-retry below runs on every folder visit and must not steal that slot —
  // doing so would silently abort a user's in-flight "generate all" every time
  // they browsed to a new folder.
  const autoRetryFailedThumbnailsControllerRef = useRef<AbortController | null>(null);
  const scanRefreshInFlightRef = useRef(false);
  const lastPassiveScanRefreshAtRef = useRef(0);
  const scanRefreshActiveRootIdRef = useRef<number | null>(null);
  const scanRefreshSelectionVersionRef = useRef(0);
  const [roots, setRoots] = useState<RootRecord[]>([]);
  const rootsRef = useRef(roots);
  rootsRef.current = roots;
  const replaceRoots = useCallback((next: RootRecord[]) => {
    rootsRef.current = next;
    setRoots(next);
  }, []);
  const [folderChildrenByParent, setFolderChildrenByParent] = useState<Record<number, FolderRecord[]>>(
    {}
  );
  const folderChildrenByParentRef = useRef(folderChildrenByParent);
  folderChildrenByParentRef.current = folderChildrenByParent;
  const [folderDescendantsByParent, setFolderDescendantsByParent] = useState<
    Record<number, FolderRecord[]>
  >({});
  const folderDescendantsByParentRef = useRef(folderDescendantsByParent);
  folderDescendantsByParentRef.current = folderDescendantsByParent;
  const [folderChildNextCursorByParent, setFolderChildNextCursorState] = useState<
    Record<number, string | null>
  >({});
  const folderChildNextCursorByParentRef = useRef(folderChildNextCursorByParent);
  const setFolderChildNextCursorByParent = useCallback((update: SetStateAction<Record<number, string | null>>) => {
    // Child and parent responses may commit in one React batch. Publish the
    // cursor evidence synchronously alongside folderChildrenByParentRef.
    const next = typeof update === "function" ? update(folderChildNextCursorByParentRef.current) : update;
    folderChildNextCursorByParentRef.current = next;
    setFolderChildNextCursorState(next);
  }, []);
  const [expandedFolderIds, setExpandedFolderIds] = useState<Set<number>>(() => new Set());
  const [loadingFolderIds, setLoadingFolderIds] = useState<Set<number>>(() => new Set());
  const [failedFolderIds, setFailedFolderIds] = useState<Set<number>>(() => new Set());
  const [loadingFolderDescendantIds, setLoadingFolderDescendantIds] = useState<Set<number>>(
    () => new Set()
  );
  const [loadingMoreFolderIds, setLoadingMoreFolderIds] = useState<Set<number>>(() => new Set());
  const [media, setMedia] = useState<MediaRecord[]>([]);
  const [mediaSlots, setMediaSlots] = useState<Map<number, MediaRecord>>(() => new Map());
  const [mediaTotalCount, setMediaTotalCount] = useState(0);
  const [loadedMediaRanges, setLoadedMediaRanges] = useState<Array<{ start: number; end: number }>>(
    []
  );
  const requestedMediaWindowRef = useRef({ start: 0, end: INITIAL_MEDIA_WINDOW_LIMIT });
  const mediaSlotsRef = useRef(mediaSlots);
  mediaSlotsRef.current = mediaSlots;
  const mediaTotalCountRef = useRef(mediaTotalCount);
  mediaTotalCountRef.current = mediaTotalCount;
  const loadedMediaRangesRef = useRef(loadedMediaRanges);
  loadedMediaRangesRef.current = loadedMediaRanges;
  // Keyset cursors for windowed pagination: maps a window START index to the
  // cursor that fetches the page beginning there (learned from the previous
  // page's nextCursor). Sequential deep scroll then pages with an O(1) keyset
  // cursor instead of an O(offset) OFFSET walk (~142ms at 650k rows -> ~16ms).
  // Random jumps (no cached cursor for that start) fall back to OFFSET. Only
  // valid for the non-search listMedia path; searchMedia stays OFFSET-based.
  const mediaCursorByStartIndexRef = useRef<Map<number, string>>(new Map());
  const [thumbnailStatesByMediaId, setThumbnailStatesByMediaId] = useState<
    Record<number, ThumbnailResponse>
  >({});
  const thumbnailStateSignaturesByMediaIdRef = useRef<Record<number, string>>({});
  const thumbnailStateRequestKeyByPriorityRef = useRef<Map<ThumbnailRequestPriority, string>>(
    new Map()
  );
  const [mediaNextCursor, setMediaNextCursor] = useState<string | null>(null);
  const mediaHasMore = media.length < mediaTotalCount || mediaNextCursor !== null;
  const [showChildFolderContents, setShowChildFolderContents] = useState<boolean>(() =>
    readStoredShowChildFolderContents()
  );
  const [selectedRootId, selectRoot] = useState<number | null>(null);
  const [selectedFolderId, selectFolder] = useState<number | null>(null);
  const [selectedFolderInfo, setSelectedFolderInfoState] = useState<FolderRecord | null>(null);
  const [selectedMediaId, selectMedia] = useState<number | null>(null);
  const [folderNavigationHistory, setFolderNavigationHistory] = useState<NavigationHistoryState>(
    () => createEmptyNavigationHistory()
  );
  const selectedRootIdRef = useRef<number | null>(selectedRootId);
  const selectedFolderIdRef = useRef<number | null>(selectedFolderId);
  const selectedMediaIdRef = useRef<number | null>(selectedMediaId);
  const selectedMediaSnapshotRef = useRef<MediaRecord | null>(null);
  const folderNavigationHistoryRef = useRef<NavigationHistoryState>(folderNavigationHistory);
  const navigationVersionRef = useRef(0);
  const previewOpenHistoryRef = useRef(false);
  const restoringHistoryRef = useRef(false);
  const onBeforeDirectorySwitchRef = useRef(options.onBeforeDirectorySwitch);
  onBeforeDirectorySwitchRef.current = options.onBeforeDirectorySwitch;
  const onHistoryNavigateRef = useRef(options.onHistoryNavigate);
  onHistoryNavigateRef.current = options.onHistoryNavigate;
  const thumbnailPriorityScopeRef = useRef<ThumbnailPriorityScope>(emptyThumbnailPriorityScope());
  const extraVisibleThumbnailIdsRef = useRef<number[]>([]);
  // file id -> last time it was in the visible/ahead scope (ms). Drives the
  // retention grace window: a file still within THUMBNAIL_SCOPE_RETENTION_MS is
  // sent as `retainedFileIds` so Core keeps its task warm across scroll-back.
  const thumbnailScopeRecencyRef = useRef<Map<number, number>>(new Map());
  const thumbnailPriorityScopeSyncKeyRef = useRef<string | null>(null);
  const thumbnailPriorityScopeSyncTimerRef = useRef<number | null>(null);
  const thumbnailPriorityScopeSyncTrailingPendingRef = useRef(false);
  const thumbnailPriorityScopeMicrotaskQueuedRef = useRef(false);
  const pendingInteractiveScanRequestRef = useRef<PendingInteractiveScanRequest | null>(null);
  const pendingExclusionScanTasksRef = useRef<Map<number, number>>(new Map());
  const [loading, setLoading] = useState(true);
  // True during a library switch's teardown window (starting-core /
  // opening-library), so transient empty states (no roots / no selection) can be
  // suppressed instead of flashing "No roots"/"No selection" placeholder text.
  const [switching, setSwitching] = useState(false);
  const [loadingMoreMedia, setLoadingMoreMedia] = useState(false);
  const [addingRoot, setAddingRoot] = useState(false);
  const [rescanningRootIds, setRescanningRootIds] = useState<Set<number>>(() => new Set());
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [taskPollFailures, setTaskPollFailures] = useState(0);
  const [scanRefreshFailures, setScanRefreshFailures] = useState(0);
  const [lastScan, setLastScan] = useState<ScanSummary | null>(null);
  const [tags, setTags] = useState<TagRecord[]>([]);
  const [searchState, setSearchState] = useState<SearchState>({
    q: "",
    minRating: undefined,
    favorite: undefined,
    tagIds: [],
    sort: "name_asc"
  });
  const [debouncedQ, setDebouncedQ] = useState("");
  const [selectedMetadata, setSelectedMetadata] = useState<UserMetadataRecord | null>(null);
  const [metadataSaving, setMetadataSaving] = useState(false);
  const metadataEditGenerationRef = useRef(0);
  const userMetadataCacheRef = useRef<Map<number, UserMetadataRecord>>(new Map());
  const [selectedMediaDetails, setSelectedMediaDetails] = useState<MediaDetailsResponse | null>(null);
  const mediaDetailsCacheRef = useRef<Map<number, MediaDetailsResponse>>(new Map());
  const [selectedFolderDetails, setSelectedFolderDetails] = useState<FolderDetailsResponse | null>(null);
  const [folderMetadataSaving, setFolderMetadataSaving] = useState(false);
  const folderMetadataEditGenerationRef = useRef(0);
  const folderDetailsCacheRef = useRef<Map<number, FolderDetailsResponse>>(new Map());
  const folderDetailsFetchedAtRef = useRef<
    Map<number, { fetchedAt: number; refreshVersion: number }>
  >(new Map());
  const [folderDetailsRefreshVersion, setFolderDetailsRefreshVersion] = useState(0);
  const [diagnostics, setDiagnostics] = useState<DesktopDiagnostics | null>(null);
  const [diagnosticsProbed, setDiagnosticsProbed] = useState(false);
  const [thumbnailCacheStatsSnapshot, setThumbnailCacheStatsSnapshot] = useState<{
    libraryId: string | null;
    libraryName: string | null;
    stats: ThumbnailCacheSnapshotResponse;
  } | null>(null);
  const [thumbnailCacheStatsLoading, setThumbnailCacheStatsLoading] = useState(false);
  const [thumbnailCacheActionBusy, setThumbnailCacheActionBusy] = useState(false);
  const createReportingAttempt = useCallback(
    (context = activeLibraryContextRef.current) => createLibraryErrorReportAttempt(context),
    []
  );
  const reportLibraryFailure = useCallback(
    (
      cause: unknown,
      source: string,
      target: string,
      fallbackCode: string,
      attempt: LibraryErrorReportAttempt | null
    ) => {
      if (cause instanceof ReportedLibraryFailure) {
        return retryLibraryErrorReport(cause);
      }
      return reportLibraryError(attempt, {
        source,
        code: libraryErrorCode(cause, fallbackCode),
        target,
        message: errorMessage(cause)
      });
    },
    []
  );
  const loadedMediaById = useMemo(() => {
    const next = new Map<number, MediaRecord>();
    media.forEach((item) => next.set(item.id, item));
    mediaSlots.forEach((item) => {
      if (item) next.set(item.id, item);
    });
    return next;
  }, [media, mediaSlots]);
  const mediaById = useMemo(() => {
    const selectedSnapshot = selectedMediaSnapshotRef.current;
    if (!selectedSnapshot || selectedSnapshot.id !== selectedMediaId || loadedMediaById.has(selectedSnapshot.id)) {
      return loadedMediaById;
    }
    return new Map(loadedMediaById).set(selectedSnapshot.id, selectedSnapshot);
  }, [loadedMediaById, selectedMediaId]);
  const mediaByIdRef = useRef(mediaById);
  mediaByIdRef.current = mediaById;
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const failedThumbnailRetrySignaturesRef = useRef<Set<string>>(new Set());
  const freshThumbnailStatesByMediaId = useMemo(
    () =>
      filterFreshThumbnailStates(
        thumbnailStatesByMediaId,
        mediaById,
        thumbnailStateSignaturesByMediaIdRef.current
      ),
    [mediaById, thumbnailStatesByMediaId]
  );
  const freshThumbnailStatesByMediaIdRef = useRef(freshThumbnailStatesByMediaId);
  freshThumbnailStatesByMediaIdRef.current = freshThumbnailStatesByMediaId;

  const liveSelectedMedia =
    selectedMediaId === null ? null : loadedMediaById.get(selectedMediaId) ?? null;
  if (liveSelectedMedia) {
    selectedMediaSnapshotRef.current = liveSelectedMedia;
  } else if (
    selectedMediaId === null ||
    selectedMediaSnapshotRef.current?.id !== selectedMediaId
  ) {
    selectedMediaSnapshotRef.current = null;
  }
  const selectedMedia =
    selectedMediaId === null
      ? null
      : liveSelectedMedia ??
        (selectedMediaSnapshotRef.current?.id === selectedMediaId
          ? selectedMediaSnapshotRef.current
          : null);
  const selectedRoot = roots.find((item) => item.id === selectedRootId) ?? null;
  const selectedThumbnail = selectedMedia
    ? freshThumbnailStatesByMediaId[selectedMedia.id]
    : undefined;
  const selectedMediaThumbnailRequestKey = selectedMedia
    ? mediaContentSignature(selectedMedia)
    : null;
  const folders = useMemo(
    () => Object.values(folderChildrenByParent).flat(),
    [folderChildrenByParent]
  );
  const activeFolderId = selectedFolderId ?? selectedRoot?.rootFolderId ?? null;
  const activeFolderRecord = useMemo<FolderRecord | null>(() => {
    if (activeFolderId === null) return null;
    const fromTree = folders.find((item) => item.id === activeFolderId);
    if (fromTree) return fromTree;
    for (const path of folderAncestorPathCacheRef.current.values()) {
      const fromPath = path.find((item) => item.id === activeFolderId);
      if (fromPath) return fromPath;
    }
    if (selectedFolderDetails && selectedFolderDetails.folderId === activeFolderId) {
      return {
        id: selectedFolderDetails.folderId,
        rootId: selectedFolderDetails.rootId,
        parentId: selectedFolderDetails.parentId,
        name: selectedFolderDetails.name,
        status: selectedFolderDetails.status,
        mtime: selectedFolderDetails.mtime,
        icon: selectedFolderDetails.icon,
        color: selectedFolderDetails.color,
        mediaCount: selectedFolderDetails.recursiveMediaCount,
        fileCount: selectedFolderDetails.recursiveFileCount,
        hasChildren: selectedFolderDetails.directSubfolderCount > 0,
        childFolderCount: selectedFolderDetails.directSubfolderCount
      };
    }
    if (selectedRoot && selectedRoot.rootFolderId === activeFolderId) {
      const rootChildren = folderChildrenByParent[activeFolderId];
      return {
        id: activeFolderId,
        rootId: selectedRoot.id,
        parentId: null,
        name: selectedRoot.displayName,
        status: selectedRoot.reachable ? "active" : "offline",
        mtime: selectedRoot.lastScanAt,
        icon: selectedRoot.icon,
        color: selectedRoot.color,
        mediaCount: selectedRoot.mediaCount,
        fileCount: selectedRoot.fileCount,
        hasChildren: rootChildren ? rootChildren.length > 0 : true
      };
    }
    return null;
  }, [activeFolderId, folderChildrenByParent, folders, selectedFolderDetails, selectedRoot]);
  const effectiveSelectedFolderInfo = selectedMedia
    ? null
    : (selectedFolderInfo ?? activeFolderRecord);
  const inspectedFolderId = effectiveSelectedFolderInfo?.id ?? null;
  const inspectedFolderIdRef = useRef<number | null>(inspectedFolderId);
  inspectedFolderIdRef.current = inspectedFolderId;
  const activeTasks = useMemo(() => tasks.filter(isTaskActive), [tasks]);
  const tasksActive = activeTasks.length > 0;
  const { scanningRootIds, scanningFolderIds, runningInteractiveFolderIds, scanActive } = useMemo(
    () => scanTargets(activeTasks, folderChildrenByParent),
    [activeTasks, folderChildrenByParent]
  );
  const scanActiveRootTask = selectedRootId !== null && scanningRootIds.has(selectedRootId);
  const tagsById = useMemo(() => new Map(tags.map((tag) => [tag.id, tag])), [tags]);

  const searchActive = Boolean(
    debouncedQ.trim() ||
    searchState.fileGroups?.length ||
    searchState.minRating ||
    searchState.favorite !== undefined ||
    searchState.tagIds.length ||
    searchState.extensions?.length ||
    searchState.excludedExtensions?.length ||
    searchState.excludedFileTerms?.length ||
    searchState.excludedFolderTerms?.length ||
    searchState.minBytes !== undefined ||
    searchState.maxBytes !== undefined ||
    searchState.modifiedSince !== undefined ||
    searchState.untagged ||
    searchState.unrated
  );
  const searchActiveRef = useRef(searchActive);
  searchActiveRef.current = searchActive;
  const showChildFolderContentsRef = useRef(showChildFolderContents);
  showChildFolderContentsRef.current = showChildFolderContents;
  const searchStateRef = useRef(searchState);
  searchStateRef.current = searchState;
  const debouncedQRef = useRef(debouncedQ);
  debouncedQRef.current = debouncedQ;
  const skipNextFilterReloadRef = useRef(false);
  selectedRootIdRef.current = selectedRootId;
  selectedFolderIdRef.current = selectedFolderId;
  selectedMediaIdRef.current = selectedMediaId;
  // The active generation mode, read by the thumbnail-persist scheduler (which
  // runs outside React render). "cacheOnly" never persists; "renderedOnly" and
  // "allPersist" persist thumbnails that reached the ready state.
  const generationModeRef = useRef<ThumbnailGenerationMode>(
    options.thumbnailGenerationMode ?? "renderedOnly"
  );
  generationModeRef.current = options.thumbnailGenerationMode ?? "renderedOnly";
  const sessionOnlyThumbnails = options.thumbnailGenerationMode === "cacheOnly";
  useLayoutEffect(() => {
    if (!configureSessionOnlyThumbnails(sessionOnlyThumbnails)) return;
    for (const controller of thumbnailStateControllersRef.current.values()) controller.abort();
    thumbnailStateControllersRef.current.clear();
    thumbnailStateRequestKeyByPriorityRef.current.clear();
    thumbnailStateSignaturesByMediaIdRef.current = {};
    setThumbnailStatesByMediaId({});
    if (sessionOnlyThumbnails) {
      seenThumbnailPersistControllerRef.current?.abort();
      seenThumbnailPersistIdsRef.current.clear();
      if (seenThumbnailPersistFlushTimerRef.current !== null) {
        window.clearTimeout(seenThumbnailPersistFlushTimerRef.current);
        seenThumbnailPersistFlushTimerRef.current = null;
      }
    }
  }, [sessionOnlyThumbnails]);

  const currentThumbnailCacheScope = useCallback(
    (includeDescendants = showChildFolderContentsRef.current) => {
      const rootId = selectedRootIdRef.current;
      if (rootId === null) {
        return null;
      }
      return {
        rootId,
        folderId: selectedFolderIdRef.current ?? undefined,
        includeDescendants
      };
    },
    []
  );

  const refreshThumbnailCacheStats = useCallback(async (
    refreshOptions: {
      requireNotificationPersistence?: boolean;
      requestPriority?: "metadata" | "background";
    } = {}
  ) => {
    if (!libraryAdmissionRef.current?.library) return null;
    // The thumbnail-status tab shows LIBRARY-WIDE progress, so stats are always
    // computed over the whole library ({} scope) — never the current folder.
    // This is deliberate (issue #2): a folder-scoped stats query recomputes an
    // expensive whole-scope aggregate on every folder switch and pins the read
    // connection/WAL, which made switching folders slow while the tab was open.
    // A fixed whole-library scope keeps the server-side TTL cache warm across
    // folder switches, so stats never interfere with thumbnail refresh.
    thumbnailCacheStatsControllerRef.current?.abort();
    const controller = new AbortController();
    const requestLibraryContext = activeLibraryContextRef.current;
    const reportingAttempt = createReportingAttempt(requestLibraryContext);
    thumbnailCacheStatsControllerRef.current = controller;
    setThumbnailCacheStatsLoading(true);
    try {
      const stats = await client.getThumbnailCacheStats(
        {},
        {
          requestPriority: refreshOptions.requestPriority ?? "metadata",
          signal: controller.signal
        }
      );
      const isCurrentSnapshot = () =>
        thumbnailCacheStatsControllerRef.current === controller &&
        sameLibraryContext(requestLibraryContext, activeLibraryContextRef.current);
      if (isCurrentSnapshot()) {
        setThumbnailCacheStatsSnapshot({
          libraryId: requestLibraryContext?.libraryId ?? null,
          libraryName: requestLibraryContext?.libraryName ?? null,
          stats
        });
        const persistence = publishThumbnailCacheStats(
          stats,
          requestLibraryContext,
          Date.now()
        );
        if (refreshOptions.requireNotificationPersistence) {
          const published = await persistence;
          if (!published || !isCurrentSnapshot()) return null;
        } else {
          void persistence;
        }
      } else if (refreshOptions.requireNotificationPersistence) {
        return null;
      }
      return stats;
    } catch (cause) {
      if (isAbortError(cause)) {
        return null;
      }
      void reportLibraryFailure(
        cause,
        "thumbnail-cache",
        "library",
        "stats-load-failed",
        reportingAttempt
      );
      return null;
    } finally {
      if (thumbnailCacheStatsControllerRef.current === controller) {
        thumbnailCacheStatsControllerRef.current = null;
      }
      if (thumbnailCacheStatsControllerRef.current === null) {
        setThumbnailCacheStatsLoading(false);
      }
    }
  }, [client, createReportingAttempt, reportLibraryFailure]);

  useEffect(() => {
    thumbnailCacheStatsControllerRef.current?.abort();
    thumbnailCacheStatsControllerRef.current = null;
    loadTasksControllerRef.current?.abort();
    loadTasksControllerRef.current = null;
    setThumbnailCacheStatsSnapshot(null);
    setThumbnailCacheStatsLoading(false);
    loadTasksRequestRef.current = null;
  }, [options.activeLibraryId, options.activeLibraryName]);

  const enqueueThumbnailCacheLoop = useCallback(
    async (scope: { rootId?: number; folderId?: number; includeDescendants?: boolean }, refreshMode: ThumbnailCacheRefreshMode) => {
      const reportingAttempt = createReportingAttempt();
      thumbnailCacheActionControllerRef.current?.abort();
      const controller = new AbortController();
      thumbnailCacheActionControllerRef.current = controller;
      setThumbnailCacheActionBusy(true);
      try {
        // Don't feed the enqueue response into the shared stats state: it no
        // longer computes whole-scope stats (that O(scope) query blocked the
        // writer). The settings tab polls real whole-library stats separately.
        // The loop terminates on acceptedCount / the derived pendingCandidateCount.
        await runThumbnailCacheEnqueueBatches(
          client,
          scope,
          refreshMode,
          controller.signal,
          yieldToBrowser
        );
      } catch (cause) {
        if (!isAbortError(cause)) {
          reportLibraryFailure(
            cause,
            "thumbnail-cache",
            "library",
            `${refreshMode}-enqueue-failed`,
            reportingAttempt
          );
        }
      } finally {
        if (thumbnailCacheActionControllerRef.current === controller) {
          thumbnailCacheActionControllerRef.current = null;
        }
        setThumbnailCacheActionBusy(false);
        // Refresh the real whole-library stats once the manual loop settles.
        void refreshThumbnailCacheStats();
      }
    },
    [client, createReportingAttempt, refreshThumbnailCacheStats, reportLibraryFailure]
  );

  const retireStaleMediaPageRequests = useCallback((keepRequestKey?: string) => {
    for (const [requestKey, controller] of mediaPageControllersRef.current) {
      if (requestKey === keepRequestKey) {
        continue;
      }
      searchMediaPageControllersRef.current.delete(controller);
      retiredMediaPageControllersRef.current.delete(controller);
      controller.abort();
      mediaPageControllersRef.current.delete(requestKey);
      inFlightMediaPageKeys.current.delete(requestKey);
    }
    setLoadingMoreMedia(mediaPageControllersRef.current.size > 0);
  }, []);

  const abortAllMediaPageRequests = useCallback(() => {
    abortAllControllers(mediaPageControllersRef.current);
    for (const controller of searchMediaPageControllersRef.current) {
      controller.abort();
    }
    searchMediaPageControllersRef.current.clear();
    for (const controller of retiredMediaPageControllersRef.current) {
      controller.abort();
    }
    retiredMediaPageControllersRef.current.clear();
    inFlightMediaPageKeys.current.clear();
    setLoadingMoreMedia(false);
  }, []);

  const abortStaleFolderRequests = useCallback(() => {
    abortAllControllers(folderChildControllersRef.current);
    abortAllControllers(folderDescendantControllersRef.current);
    abortAllControllers(folderAncestorControllersRef.current);
    abortAllControllers(recursiveFolderExpandControllersRef.current);
    folderChildInitialRequestsRef.current.clear();
    folderAncestorRequestsRef.current.clear();
    folderAncestorPathCacheRef.current.clear();
    warmedAncestorFolderIdsRef.current.clear();
    inFlightFolderChildPageKeys.current.clear();
    inFlightFolderDescendantIds.current.clear();
    setLoadingFolderIds(new Set());
    setLoadingFolderDescendantIds(new Set());
    setLoadingMoreFolderIds(new Set());
  }, []);

  const flushThumbnailPriorityScopeSync = useCallback(
    async (rootId = selectedRootIdRef.current) => {
      if (thumbnailPriorityScopeSyncTimerRef.current !== null) {
        window.clearTimeout(thumbnailPriorityScopeSyncTimerRef.current);
        thumbnailPriorityScopeSyncTimerRef.current = null;
      }
      // A synchronous flush pushes the latest scope, so no coalesced trailing
      // flush is owed once the window timer is torn down.
      thumbnailPriorityScopeSyncTrailingPendingRef.current = false;
      thumbnailPriorityScopeMicrotaskQueuedRef.current = false;
      if (rootId === null) {
        return;
      }

      const scope = thumbnailPriorityScopeRef.current;
      // Compute the retention set: everything currently in scope plus every file
      // still within the recency grace window. Prune expired recency entries
      // here (the sync is the natural cadence for it).
      const nowMs = Date.now();
      const recency = thumbnailScopeRecencyRef.current;
      for (const [fileId, seenAt] of recency) {
        if (nowMs - seenAt > THUMBNAIL_SCOPE_RETENTION_MS) {
          recency.delete(fileId);
        }
      }
      const extraVisible = extraVisibleThumbnailIdsRef.current;
      let visibleFileIds = scope.visible;
      if (extraVisible.length > 0) {
        const selectedSet = new Set(scope.selected);
        const visibleSet = new Set(scope.visible);
        const mergedVisible = [...scope.visible];
        for (const fileId of extraVisible) {
          if (fileId > 0 && !selectedSet.has(fileId) && !visibleSet.has(fileId)) {
            visibleSet.add(fileId);
            mergedVisible.push(fileId);
          }
        }
        visibleFileIds = mergedVisible;
      }
      const retained = new Set<number>([
        ...scope.selected,
        ...visibleFileIds,
        ...scope.ahead,
        ...recency.keys()
      ]);
      const input = {
        rootId,
        selectedFileIds: scope.selected,
        visibleFileIds,
        aheadFileIds: scope.ahead,
        retainedFileIds: Array.from(retained),
        generationMode: generationModeRef.current
      };
      if (
        input.selectedFileIds.length === 0 &&
        input.visibleFileIds.length === 0 &&
        input.aheadFileIds.length === 0
      ) {
        thumbnailPriorityScopeSyncKeyRef.current = null;
        return;
      }
      const requestKey = thumbnailPriorityScopeRequestKey(input);
      if (thumbnailPriorityScopeSyncKeyRef.current === requestKey) {
        return;
      }

      if (thumbnailPriorityScopeSyncControllerRef.current) {
        thumbnailPriorityScopeSyncTrailingPendingRef.current = true;
        return;
      }
      const controller = new AbortController();
      thumbnailPriorityScopeSyncControllerRef.current = controller;
      thumbnailPriorityScopeSyncKeyRef.current = requestKey;
      try {
        await client.syncThumbnailPriorityScope(input, {
          requestPriority: "interactive",
          signal: controller.signal
        });
      } catch (cause) {
        if (isAbortError(cause)) {
          return;
        }
        if (thumbnailPriorityScopeSyncKeyRef.current === requestKey) {
          thumbnailPriorityScopeSyncKeyRef.current = null;
        }
        throw cause;
      } finally {
        if (thumbnailPriorityScopeSyncControllerRef.current === controller) {
          thumbnailPriorityScopeSyncControllerRef.current = null;
        }
        if (
          thumbnailPriorityScopeSyncTrailingPendingRef.current &&
          thumbnailPriorityScopeSyncControllerRef.current === null &&
          selectedRootIdRef.current !== null
        ) {
          thumbnailPriorityScopeSyncTrailingPendingRef.current = false;
          void flushThumbnailPriorityScopeSync().catch(() => undefined);
        }
      }
    },
    [client]
  );

  const scheduleThumbnailPriorityScopeSync = useCallback(
    (priority: ThumbnailRequestPriority, mediaIds: number[]) => {
      if (priority === "background") {
        return;
      }

      const previousScope = thumbnailPriorityScopeRef.current;
      const nextScope = nextThumbnailPriorityScope(
        previousScope,
        priority,
        mediaIds,
        selectedMediaIdRef.current
      );
      thumbnailPriorityScopeRef.current = nextScope;
      // Stamp recency for every file that just entered a foreground tier so it
      // stays "retained" (task kept warm) for the grace window after it later
      // leaves the scope. selected/visible/ahead all count as "recently seen".
      const nowMs = Date.now();
      for (const mediaId of mediaIds) {
        if (mediaId > 0) {
          thumbnailScopeRecencyRef.current.set(mediaId, nowMs);
        }
      }
      if (selectedRootIdRef.current === null) {
        if (thumbnailPriorityScopeSyncTimerRef.current !== null) {
          window.clearTimeout(thumbnailPriorityScopeSyncTimerRef.current);
          thumbnailPriorityScopeSyncTimerRef.current = null;
        }
        thumbnailPriorityScopeSyncTrailingPendingRef.current = false;
        thumbnailPriorityScopeMicrotaskQueuedRef.current = false;
        return;
      }

      // Open (or continue) the coalescing window so a trailing sync always lands
      // shortly after the last visible/ahead change while scrolling settles. The
      // window is never reset per change; subsequent changes just flag that the
      // latest scope still needs a trailing flush.
      const openThumbnailScopeSyncWindow = () => {
        thumbnailPriorityScopeSyncTimerRef.current = window.setTimeout(() => {
          thumbnailPriorityScopeSyncTimerRef.current = null;
          if (!thumbnailPriorityScopeSyncTrailingPendingRef.current) {
            return;
          }
          thumbnailPriorityScopeSyncTrailingPendingRef.current = false;
          const reportingAttempt = createReportingAttempt();
          void flushThumbnailPriorityScopeSync().catch((cause) => {
            reportLibraryFailure(
              cause,
              "thumbnail-priority",
              "viewport",
              "scope-sync-failed",
              reportingAttempt
            );
          });
          openThumbnailScopeSyncWindow();
        }, THUMBNAIL_SCOPE_SYNC_DEBOUNCE_MS);
      };

      const queueCoalescedLeadingFlush = (sourcePriority: ThumbnailRequestPriority) => {
        if (thumbnailPriorityScopeMicrotaskQueuedRef.current) {
          return;
        }
        thumbnailPriorityScopeMicrotaskQueuedRef.current = true;
        queueMicrotask(() => {
          if (!thumbnailPriorityScopeMicrotaskQueuedRef.current) {
            return;
          }
          thumbnailPriorityScopeMicrotaskQueuedRef.current = false;
          if (selectedRootIdRef.current === null) {
            return;
          }
          const reportingAttempt = createReportingAttempt();
          void flushThumbnailPriorityScopeSync().catch((cause) => {
            reportLibraryFailure(
              cause,
              "thumbnail-priority",
              sourcePriority,
              "scope-sync-failed",
              reportingAttempt
            );
          });
          if (thumbnailPriorityScopeSyncTimerRef.current === null) {
            openThumbnailScopeSyncWindow();
          }
        });
      };

      if (priority === "selected") {
        const hasChangedNonEmptySelection =
          nextScope.selected.length > 0 &&
          !sameNumberArray(previousScope.selected, nextScope.selected);
        if (hasChangedNonEmptySelection) {
          queueCoalescedLeadingFlush("selected");
          return;
        }
        thumbnailPriorityScopeSyncTrailingPendingRef.current = true;
        if (thumbnailPriorityScopeSyncTimerRef.current === null) {
          openThumbnailScopeSyncWindow();
        }
        return;
      }

      if (priority === "visible") {
        if (thumbnailPriorityScopeSyncTimerRef.current !== null) {
          thumbnailPriorityScopeSyncTrailingPendingRef.current = true;
          return;
        }
        queueCoalescedLeadingFlush("visible");
        return;
      }

      // ahead: never fire a leading-edge POST; always coalesce onto the trailing window.
      thumbnailPriorityScopeSyncTrailingPendingRef.current = true;
      if (thumbnailPriorityScopeSyncTimerRef.current === null) {
        openThumbnailScopeSyncWindow();
      }
    },
    [createReportingAttempt, flushThumbnailPriorityScopeSync, reportLibraryFailure]
  );

  const setExtraVisibleThumbnailIds = useCallback(
    (mediaIds: number[]) => {
      const normalized: number[] = [];
      const seen = new Set<number>();
      for (const mediaId of mediaIds) {
        if (Number.isFinite(mediaId) && mediaId > 0 && !seen.has(mediaId)) {
          seen.add(mediaId);
          normalized.push(mediaId);
        }
      }
      if (sameNumberArray(extraVisibleThumbnailIdsRef.current, normalized)) {
        return;
      }
      extraVisibleThumbnailIdsRef.current = normalized;
      const nowMs = Date.now();
      for (const mediaId of normalized) {
        thumbnailScopeRecencyRef.current.set(mediaId, nowMs);
      }
      if (selectedRootIdRef.current === null || normalized.length === 0) {
        return;
      }
      if (thumbnailPriorityScopeSyncTimerRef.current !== null) {
        thumbnailPriorityScopeSyncTrailingPendingRef.current = true;
        return;
      }
      if (!thumbnailPriorityScopeMicrotaskQueuedRef.current) {
        thumbnailPriorityScopeMicrotaskQueuedRef.current = true;
        queueMicrotask(() => {
          if (!thumbnailPriorityScopeMicrotaskQueuedRef.current) {
            return;
          }
          thumbnailPriorityScopeMicrotaskQueuedRef.current = false;
          if (selectedRootIdRef.current === null) {
            return;
          }
          const reportingAttempt = createReportingAttempt();
          void flushThumbnailPriorityScopeSync().catch((cause) => {
            reportLibraryFailure(
              cause,
              "thumbnail-priority",
              "visible",
              "scope-sync-failed",
              reportingAttempt
            );
          });
        });
      }
    },
    [createReportingAttempt, flushThumbnailPriorityScopeSync, reportLibraryFailure]
  );

  const flushSeenThumbnailPersistQueue = useCallback(async () => {
    const reportingAttempt = createReportingAttempt();
    if (!seenThumbnailPersistActiveRef.current || generationModeRef.current === "cacheOnly") {
      return;
    }
    if (seenThumbnailPersistFlushInFlightRef.current) {
      return;
    }
    if (seenThumbnailPersistFlushTimerRef.current !== null) {
      window.clearTimeout(seenThumbnailPersistFlushTimerRef.current);
      seenThumbnailPersistFlushTimerRef.current = null;
    }
    const batch = Array.from(seenThumbnailPersistIdsRef.current).slice(
      0,
      SEEN_THUMBNAIL_PERSIST_BATCH_SIZE
    );
    if (batch.length === 0) {
      return;
    }
    seenThumbnailPersistFlushInFlightRef.current = true;
    const controller = new AbortController();
    seenThumbnailPersistControllerRef.current = controller;
    let retryDelayMs = SEEN_THUMBNAIL_PERSIST_DEBOUNCE_MS;
    try {
      await client.enqueueThumbnailCache(
        {
          fileIds: batch.map(([id]) => id),
          refreshMode: "staleOrMissing",
          limit: batch.length
        },
        {
          requestPriority: "background",
          signal: controller.signal
        }
      );
      if (controller.signal.aborted) return;
      const persisted = persistedThumbnailSignaturesRef.current;
      for (const [fileId, signature] of batch) {
        if (seenThumbnailPersistIdsRef.current.get(fileId) === signature) {
          seenThumbnailPersistIdsRef.current.delete(fileId);
        }
        persisted.add(signature);
      }
      while (persisted.size > SEEN_THUMBNAIL_PERSIST_BATCH_SIZE * 4) {
        persisted.delete(persisted.values().next().value!);
      }
    } catch (cause) {
      if (!isAbortError(cause)) {
        retryDelayMs = SEEN_THUMBNAIL_PERSIST_RETRY_MS;
        reportLibraryFailure(
          cause,
          "thumbnail-persist",
          "visible-batch",
          "persist-failed",
          reportingAttempt
        );
      }
    } finally {
      if (seenThumbnailPersistControllerRef.current === controller) {
        seenThumbnailPersistControllerRef.current = null;
      }
      seenThumbnailPersistFlushInFlightRef.current = false;
      if (!seenThumbnailPersistActiveRef.current) {
        return;
      }
      if (seenThumbnailPersistIdsRef.current.size > 0) {
        if (seenThumbnailPersistFlushTimerRef.current !== null) {
          window.clearTimeout(seenThumbnailPersistFlushTimerRef.current);
        }
        seenThumbnailPersistFlushTimerRef.current = window.setTimeout(() => {
          seenThumbnailPersistFlushTimerRef.current = null;
          void flushSeenThumbnailPersistQueue();
        }, retryDelayMs);
      }
    }
  }, [client, createReportingAttempt, reportLibraryFailure]);

  const scheduleSeenThumbnailPersist = useCallback(
    (mediaIds: number[]) => {
      if (!seenThumbnailPersistActiveRef.current) {
        return;
      }
      // "cacheOnly" mode never writes thumbnails to the DB — generated bytes
      // live only in the in-memory object-URL cache for this session.
      if (generationModeRef.current === "cacheOnly") {
        return;
      }
      if (mediaIds.length === 0) {
        return;
      }
      for (const mediaId of mediaIds) {
        const record = mediaByIdRef.current.get(mediaId);
        if (!record) continue;
        const signature = mediaContentSignature(record);
        if (!persistedThumbnailSignaturesRef.current.has(signature)) {
          seenThumbnailPersistIdsRef.current.set(mediaId, signature);
        }
      }
      if (!seenThumbnailPersistIdsRef.current.size || seenThumbnailPersistFlushTimerRef.current !== null) {
        return;
      }
      seenThumbnailPersistFlushTimerRef.current = window.setTimeout(() => {
        seenThumbnailPersistFlushTimerRef.current = null;
        void flushSeenThumbnailPersistQueue();
      }, SEEN_THUMBNAIL_PERSIST_DEBOUNCE_MS);
    },
    [flushSeenThumbnailPersistQueue]
  );

  const abortThumbnailStateControllersForPriority = useCallback(
    (priority: ThumbnailRequestPriority) => {
      const priorities: ThumbnailRequestPriority[] =
        priority === "selected"
          ? ["selected"]
          : priority === "visible"
            ? ["visible", "ahead"]
            : ["ahead"];
      for (const targetPriority of priorities) {
        thumbnailStateControllersRef.current.get(targetPriority)?.abort();
        thumbnailStateControllersRef.current.delete(targetPriority);
        thumbnailStateRequestKeyByPriorityRef.current.delete(targetPriority);
      }
    },
    []
  );

  useEffect(() => subscribeThumbnailMisses((fileId, version) => {
    const record = mediaByIdRef.current.get(fileId);
    if (!record || record.contentVersion !== version) return;
    scheduleSeenThumbnailPersist([fileId]);
  }), [scheduleSeenThumbnailPersist]);

  const requestThumbnailStates = useCallback((
    mediaIds: number[],
    priority: ThumbnailRequestPriority
  ) => {
    scheduleThumbnailPriorityScopeSync(priority, mediaIds);
    const normalizedMediaIds = normalizeThumbnailScopeMediaIds(
      mediaIds,
      priority,
      selectedMediaIdRef.current
    );
    const mediaRecords = normalizedMediaIds
      .map((mediaId) => mediaByIdRef.current.get(mediaId))
      .filter((mediaRecord): mediaRecord is MediaRecord => Boolean(mediaRecord));
    if (mediaRecords.length === 0) {
      abortThumbnailStateControllersForPriority(priority);
      return;
    }
    if (priority !== "background") {
      const readyMediaIds = mediaRecords.filter((record) => {
        const live = freshThumbnailStatesByMediaIdRef.current[record.id];
        // Versioned rows read the blob directly. A miss schedules repair above.
        if (!live && record.contentVersion) return false;
        return (live?.state ?? record.thumbnailState) === "ready" && live?.servedBy !== "db_blob";
      }).map((record) => record.id);
      if (readyMediaIds.length) scheduleSeenThumbnailPersist(readyMediaIds);
    }
    const requestKey = [
      priority,
      ...mediaRecords.map((mediaRecord) => mediaContentSignature(mediaRecord))
    ].join("|");
    const activeController = thumbnailStateControllersRef.current.get(priority);
    if (
      activeController &&
      !activeController.signal.aborted &&
      thumbnailStateRequestKeyByPriorityRef.current.get(priority) === requestKey
    ) {
      return;
    }

    abortThumbnailStateControllersForPriority(priority);
    const controller = new AbortController();
    thumbnailStateControllersRef.current.set(priority, controller);
    thumbnailStateRequestKeyByPriorityRef.current.set(priority, requestKey);

    const pendingRequests: Promise<unknown>[] = [];
    const cachedStates = readCachedThumbnailStates(mediaRecords);
    const staged = new Map<number, { requestedMediaSignature: string; thumbnail: ThumbnailResponse }>();
    const flush = () => {
      if (controller.signal.aborted) return;
      const batch = [...staged];
      staged.clear();
      const persist: number[] = [];
      const updates: Record<number, ThumbnailResponse> = {};
      const dimensionBackfills = new Map<number, { width: number; height: number }>();
      for (const [mediaId, { requestedMediaSignature, thumbnail }] of batch) {
        const currentMediaRecord = mediaByIdRef.current.get(mediaId);
        const currentMediaSignature = currentMediaRecord && mediaContentSignature(currentMediaRecord);
        if (
          !currentMediaRecord ||
          currentMediaSignature !== requestedMediaSignature ||
          !isLiveThumbnailResponseForMediaRecord(currentMediaRecord, thumbnail)
        ) {
          continue;
        }
        updates[mediaId] = thumbnail;
        const sourceWidth = thumbnail.sourceWidth ?? null;
        const sourceHeight = thumbnail.sourceHeight ?? null;
        if (
          sourceWidth &&
          sourceWidth > 0 &&
          sourceHeight &&
          sourceHeight > 0 &&
          (!(currentMediaRecord.width && currentMediaRecord.width > 0) ||
            !(currentMediaRecord.height && currentMediaRecord.height > 0))
        ) {
          dimensionBackfills.set(mediaId, { width: sourceWidth, height: sourceHeight });
        }
        if (priority !== "background" && thumbnail.state === "ready" && thumbnail.servedBy !== "db_blob") {
          persist.push(mediaId);
        }
      }
      if (persist.length > 0) scheduleSeenThumbnailPersist(persist);
      if (dimensionBackfills.size > 0) {
        for (const [mediaId, dims] of dimensionBackfills) {
          const existing = mediaByIdRef.current.get(mediaId);
          if (existing && (!(existing.width && existing.width > 0) || !(existing.height && existing.height > 0))) {
            mediaByIdRef.current.set(mediaId, { ...existing, width: dims.width, height: dims.height });
          }
        }
        setMediaSlots((current) => {
          let changed = false;
          const next = new Map(current);
          for (const [slotIndex, record] of current) {
            const dims = dimensionBackfills.get(record.id);
            if (dims && (!(record.width && record.width > 0) || !(record.height && record.height > 0))) {
              next.set(slotIndex, { ...record, width: dims.width, height: dims.height });
              changed = true;
            }
          }
          return changed ? next : current;
        });
        setMedia((current) => {
          let changed = false;
          const next = current.map((record) => {
            const dims = dimensionBackfills.get(record.id);
            if (dims && (!(record.width && record.width > 0) || !(record.height && record.height > 0))) {
              changed = true;
              return { ...record, width: dims.width, height: dims.height };
            }
            return record;
          });
          return changed ? next : current;
        });
      }
      if (!Object.keys(updates).length) return;
      setThumbnailStatesByMediaId((current) => {
        if (controller.signal.aborted) return current;
        const signatures = thumbnailStateSignaturesByMediaIdRef.current;
        const fresh = filterFreshThumbnailStates(current, mediaByIdRef.current, signatures);
        const valid: Record<number, ThumbnailResponse> = {};
        for (const [mediaId, { requestedMediaSignature }] of batch) {
          const row = mediaByIdRef.current.get(mediaId);
          if (updates[mediaId] && row && mediaContentSignature(row) === requestedMediaSignature) {
            signatures[mediaId] = requestedMediaSignature;
            valid[mediaId] = updates[mediaId];
          }
        }
        return mergeThumbnailStates(fresh, valid);
      });
    };
    const stage = (requestedMediaSignature: string, thumbnail: ThumbnailResponse) => {
      if (
        controller.signal.aborted ||
        freshThumbnailStatesByMediaIdRef.current[thumbnail.fileId] === thumbnail
      ) return;
      if (staged.size === 0) queueMicrotask(flush);
      staged.set(thumbnail.fileId, { requestedMediaSignature, thumbnail });
    };

    const retriedFailedTaskRequests: Promise<unknown>[] = [];
    for (const mediaRecord of mediaRecords) {
      const currentMediaSignature = mediaContentSignature(mediaRecord);
      const live = freshThumbnailStatesByMediaIdRef.current[mediaRecord.id];
      const cached = cachedStates[mediaRecord.id];
      const currentThumbnail = cached ?? live;
      const effectiveState =
        currentThumbnail?.state ?? explicitMediaThumbnailState(mediaRecord.thumbnailState);
      if (
        effectiveState === "failed" &&
        generationModeRef.current !== "cacheOnly" &&
        priority !== "background" &&
        !failedThumbnailRetrySignaturesRef.current.has(currentMediaSignature)
      ) {
        const failedTask = latestFailedThumbnailTaskForFile(tasksRef.current, mediaRecord.id);
        if (failedTask) {
          failedThumbnailRetrySignaturesRef.current.add(currentMediaSignature);
          invalidateFailedThumbnailState(mediaRecord);
          thumbnailStateSignaturesByMediaIdRef.current[mediaRecord.id] = currentMediaSignature;
          setThumbnailStatesByMediaId((current) => ({
            ...current,
            [mediaRecord.id]: optimisticQueuedThumbnail(mediaRecord.id)
          }));
          const retryTaskRequest = client.retryTask(failedTask.id);
          retriedFailedTaskRequests.push(retryTaskRequest);
          const retryRequest = retryTaskRequest
            .then(() =>
              requestThumbnailState(mediaRecord, priority, { signal: controller.signal })
            )
            .then((thumbnail) => stage(currentMediaSignature, thumbnail))
            .catch((cause) => {
              if (cause instanceof Error && cause.name === "AbortError") {
                return;
              }
              // Per-thumbnail failures remain tile-local; never emit one notification per item.
            });
          pendingRequests.push(retryRequest);
          continue;
        }
      }
      if (cached && cached !== live) stage(currentMediaSignature, cached);
      if (currentThumbnail && currentThumbnail.state !== "pending" && currentThumbnail.state !== "queued") {
        continue;
      }
      if (
        priority !== "selected" &&
        mediaRecord.contentVersion &&
        mediaRecord.thumbnailState === "ready"
      ) {
        continue;
      }
      const thumbnailRequest = requestThumbnailState(mediaRecord, priority, { signal: controller.signal })
        .then((thumbnail) => stage(currentMediaSignature, thumbnail))
        .catch(() => {
          // The visible/ahead poll will retry a transient miss without clearing other tiles.
        });
      pendingRequests.push(thumbnailRequest);
    }
    if (retriedFailedTaskRequests.length > 0) {
      void Promise.allSettled(retriedFailedTaskRequests)
        .then(() => {
          if (controller.signal.aborted) return;
          return client.listTasks({ signal: controller.signal });
        })
        .then((response) => {
          if (!response || controller.signal.aborted) return;
          setTasks(response.items);
          setTaskPollFailures(0);
        })
        .catch(() => {
          // A subsequent task refresh reconciles retried tasks.
        });
    }
    if (pendingRequests.length === 0) {
      thumbnailStateControllersRef.current.delete(priority);
      thumbnailStateRequestKeyByPriorityRef.current.delete(priority);
      return;
    }
    void Promise.allSettled(pendingRequests).finally(() => {
      if (thumbnailStateControllersRef.current.get(priority) !== controller) {
        return;
      }
      thumbnailStateControllersRef.current.delete(priority);
      thumbnailStateRequestKeyByPriorityRef.current.delete(priority);
    });
  }, [
    abortThumbnailStateControllersForPriority,
    client,
    scheduleSeenThumbnailPersist,
    scheduleThumbnailPriorityScopeSync
  ]);

  const updateFolderAppearance = useCallback(async (folderId: number, input: UpdateFolderAppearanceRequest) => {
    // This closure is captured when the editor opens, so a reused folder integer
    // in another Library can never receive an old editor's draft.
    const context = libraryAdmission;
    if (!context?.library || libraryAdmissionRef.current !== context) throw new Error("资源库已切换，请重新打开外观编辑器。");
    const lifetime = folderAppearanceLifetimeRef.current;
    const generation = libraryRequestGenerationRef.current;
    const saved = await client.updateFolderAppearance(folderId, input, { contextRevision: context.contextRevision });
    if (lifetime !== folderAppearanceLifetimeRef.current || generation !== libraryRequestGenerationRef.current || libraryAdmissionRef.current !== context) return;
    folderAppearanceSavedRef.current.set(saved.id, { version: ++folderAppearanceVersionRef.current, folder: saved });
    const children = replaceFolderAppearanceInMap(folderChildrenByParentRef.current, saved);
    folderChildrenByParentRef.current = children;
    setFolderChildrenByParent(children);
    const descendants = replaceFolderAppearanceInMap(folderDescendantsByParentRef.current, saved);
    folderDescendantsByParentRef.current = descendants;
    setFolderDescendantsByParent(descendants);
    for (const [id, path] of folderAncestorPathCacheRef.current) {
      folderAncestorPathCacheRef.current.set(id, replaceFolderAppearance(path, saved));
    }
    setSelectedFolderInfoState((current) => current?.id === saved.id ? { ...current, icon: saved.icon, color: saved.color } : current);
    const cachedDetails = folderDetailsCacheRef.current.get(saved.id);
    if (cachedDetails) {
      folderDetailsCacheRef.current.set(saved.id, { ...cachedDetails, icon: saved.icon, color: saved.color });
    }
    setSelectedFolderDetails((current) => current?.folderId === saved.id ? { ...current, icon: saved.icon, color: saved.color } : current);
  }, [client, libraryAdmission]);

  const updateRootAppearance = useCallback(async (rootId: number, input: UpdateRootAppearanceRequest) => {
    const context = libraryAdmission;
    if (!context?.library || libraryAdmissionRef.current !== context) throw new Error("资源库已切换，请重新打开外观编辑器。");
    const lifetime = folderAppearanceLifetimeRef.current;
    const generation = libraryRequestGenerationRef.current;
    const saved = await client.updateRootAppearance(rootId, input, { contextRevision: context.contextRevision });
    if (lifetime !== folderAppearanceLifetimeRef.current || generation !== libraryRequestGenerationRef.current || libraryAdmissionRef.current !== context) return;
    rootAppearanceSavedRef.current.set(saved.id, { version: ++rootAppearanceVersionRef.current, root: saved });
    // The update response is metadata, never a source of newer reachability/counts.
    replaceRoots(rootsRef.current.map((root) => root.id === saved.id ? { ...root, icon: saved.icon, color: saved.color } : root));
    if (saved.rootFolderId != null) {
      const cachedDetails = folderDetailsCacheRef.current.get(saved.rootFolderId);
      if (cachedDetails) {
        folderDetailsCacheRef.current.set(saved.rootFolderId, { ...cachedDetails, icon: saved.icon, color: saved.color });
      }
      setSelectedFolderDetails((current) => current?.folderId === saved.rootFolderId ? { ...current, icon: saved.icon, color: saved.color } : current);
    }
  }, [client, libraryAdmission, replaceRoots]);

  const getDirectorySort = useCallback(async (target: DirectorySortTarget, signal?: AbortSignal) => {
    const context = libraryAdmission;
    if (!context?.library || libraryAdmissionRef.current !== context) throw new Error("资源库已切换，请重新打开排序菜单。");
    const state = await (target.kind === "root" ? client.getRootSort(target.id, { signal }) : client.getFolderSort(target.id, { signal }));
    if (libraryAdmissionRef.current !== context) throw new DOMException("Library changed", "AbortError");
    return state;
  }, [client, libraryAdmission]);

  const invalidateContradictedEmptyChildren = useCallback((items: FolderRecord[]) => {
    const invalidated = items.filter((item) => item.hasChildren === true
      && folderChildrenLoadedRef.current.has(item.id)
      && folderChildNextCursorByParentRef.current[item.id] === null
      && folderChildrenByParentRef.current[item.id]?.length === 0);
    if (invalidated.length === 0) return;
    // A refreshed parent can discover a child under a previously empty folder.
    // Retire only the contradicted completion evidence; expansion loads it on
    // demand, without an eager read for every visible folder.
    for (const item of invalidated) folderChildrenLoadedRef.current.delete(item.id);
    setFolderChildNextCursorByParent((current) => {
      const next = { ...current };
      for (const item of invalidated) delete next[item.id];
      return next;
    });
  }, []);

  const loadFolderChildren = useCallback(
    async (folderId: number, options: { force?: boolean; signal?: AbortSignal; retainCount?: number } = {}) => {
      if (options.signal?.aborted) return [];
      const context = libraryAdmissionRef.current;
      if (!context?.library) return [];
      const force = options.force ?? false;
      const cachedChildren = folderChildrenByParentRef.current[folderId];
      if (!force && cachedChildren !== undefined && folderChildrenLoadedRef.current.has(folderId)) {
        // Only a successful terminal page below proves a leaf. A cached empty
        // page can still own a next cursor and must remain expandable.
        return cachedChildren;
      }
      const existingRequest = folderChildInitialRequestsRef.current.get(folderId);
      if (!force && existingRequest) {
        return existingRequest;
      }
      if (force) {
        // A failed refresh must be retryable instead of accepting its old
        // completed page as a successful cache hit on the next expansion.
        folderChildrenLoadedRef.current.delete(folderId);
        folderSortGenerationRef.current.set(folderId, (folderSortGenerationRef.current.get(folderId) ?? 0) + 1);
        setLoadingMoreFolderIds((current) => { const next = new Set(current); next.delete(folderId); return next; });
        clearFolderChildPageKeys(loadedFolderChildPageKeys.current, folderId);
        for (const [key, controller] of folderChildControllersRef.current) if (key.startsWith(`${folderId}:`)) controller.abort();
        folderChildInitialRequestsRef.current.delete(folderId);
      }
      const sortGeneration = folderSortGenerationRef.current.get(folderId) ?? 0;
      const requestKey = folderChildPageRequestKey(folderId, `initial:${sortGeneration}`);
      const controller = new AbortController();
      const abortForScope = () => controller.abort();
      options.signal?.addEventListener("abort", abortForScope, { once: true });
      folderChildControllersRef.current.set(requestKey, controller);
      setLoadingFolderIds((current) => new Set(current).add(folderId));
      const reportingAttempt = createReportingAttempt();

      const rawRequest = (async () => {
        const cursor = null;
        const appearanceVersion = folderAppearanceVersionRef.current;
        const page = await client.listFolderChildren(folderId, {
          cursor: cursor ?? undefined,
          limit: FOLDER_PAGE_LIMIT
        }, {
          signal: controller.signal
        });
        // Replace a previously paged visible window atomically. Publishing only
        // its first page would shrink the folder strip and shift media scroll.
        // Fetch at most the old loaded count, never the unvisited subtree.
        const retainCount = options.retainCount ?? 0;
        const visitedCursors = new Set<string>();
        while (page.items.length < retainCount && page.nextCursor) {
          if (controller.signal.aborted || libraryAdmissionRef.current !== context || sortGeneration !== (folderSortGenerationRef.current.get(folderId) ?? 0)) return [];
          if (visitedCursors.has(page.nextCursor)) throw new Error("目录分页未前进，请重试。");
          visitedCursors.add(page.nextCursor);
          const next = await client.listFolderChildren(folderId, { cursor: page.nextCursor, limit: FOLDER_PAGE_LIMIT }, { signal: controller.signal });
          if (next.sortState.revision !== page.sortState.revision || next.sortState.effectiveOrder !== page.sortState.effectiveOrder) throw new Error("目录排序已改变，请重试。");
          page.items.push(...next.items);
          page.nextCursor = next.nextCursor;
        }
        if (controller.signal.aborted || options.signal?.aborted || libraryAdmissionRef.current !== context || sortGeneration !== (folderSortGenerationRef.current.get(folderId) ?? 0)) return [];
        if (page.sortState) folderSortStatesRef.current.set(folderId, page.sortState);
        folderChildrenLoadedRef.current.add(folderId);
        setFailedFolderIds((current) => {
          if (!current.has(folderId)) return current;
          const next = new Set(current); next.delete(folderId); return next;
        });
        page.items = reconcileFolderAppearanceRead(page.items, appearanceVersion, folderAppearanceSavedRef.current);
        invalidateContradictedEmptyChildren(page.items);
        let nextChildrenByParent = {
          ...folderChildrenByParentRef.current,
          [folderId]: page.items
        };
        for (const path of folderAncestorPathCacheRef.current.values()) {
          nextChildrenByParent = mergeFolderAncestorPath(nextChildrenByParent, path, folderSortStatesRef.current);
        }
        folderChildrenByParentRef.current = nextChildrenByParent;
        setFolderChildrenByParent(nextChildrenByParent);
        loadedFolderChildPageKeys.current.add(requestKey);
        setFolderChildNextCursorByParent((current) => ({
          ...current,
          [folderId]: page.nextCursor
        }));
        if (page.items.length === 0 && page.nextCursor === null) {
          setExpandedFolderIds((current) =>
            reconcileFolderExpansionForSelection(current, folderId, false)
          );
        }
        return page.items;
      })();
      let request: Promise<FolderRecord[]>;
      request = rawRequest
        .catch((cause) => {
          if (isAbortError(cause)) {
            return [];
          }
          // A watched folder may disappear while open. The refresh owner resolves its parent.
          if (force && cause instanceof CoreApiError && cause.status === 404) throw cause;
          if (libraryAdmissionRef.current === context && sortGeneration === (folderSortGenerationRef.current.get(folderId) ?? 0)) {
            setFailedFolderIds((current) => new Set(current).add(folderId));
          }
          return reportLibraryErrorAndRethrow(
            reportingAttempt,
            {
              source: "folder-load",
              code: libraryErrorCode(cause, "child-load-failed"),
              target: `folder:${folderId}`,
              message: errorMessage(cause)
            },
            cause
          );
        })
        .finally(() => {
          options.signal?.removeEventListener("abort", abortForScope);
          if (folderChildControllersRef.current.get(requestKey) === controller) {
            folderChildControllersRef.current.delete(requestKey);
          }
          if (folderChildInitialRequestsRef.current.get(folderId) === request) {
            folderChildInitialRequestsRef.current.delete(folderId);
          }
          if (sortGeneration === (folderSortGenerationRef.current.get(folderId) ?? 0) && libraryAdmissionRef.current === context) setLoadingFolderIds((current) => {
            const next = new Set(current);
            next.delete(folderId);
            return next;
          });
        });

      folderChildInitialRequestsRef.current.set(folderId, request);
      return request;
    },
    [client, createReportingAttempt, invalidateContradictedEmptyChildren]
  );

  const revealFolderPath = useCallback(
    async (
      folderId: number,
      options: { force?: boolean; signal?: AbortSignal; refreshCounts?: boolean } = {}
    ): Promise<FolderRecord[]> => {
      const reportingAttempt = createReportingAttempt();
      if (options.signal?.aborted) return [];
      const cachedPath = folderAncestorPathCacheRef.current.get(folderId);
      if (cachedPath && !options.refreshCounts) {
        const mergedChildren = mergeFolderAncestorPath(
          folderChildrenByParentRef.current,
          cachedPath
          , folderSortStatesRef.current
        );
        folderChildrenByParentRef.current = mergedChildren;
        setFolderChildrenByParent(mergedChildren);
        setExpandedFolderIds((current) => expandFolderPath(current, cachedPath));
        return cachedPath;
      }

      if (options.force) {
        folderAncestorControllersRef.current.get(folderId)?.abort();
        folderAncestorRequestsRef.current.delete(folderId);
      }
      const existingRequest = folderAncestorRequestsRef.current.get(folderId);
      if (existingRequest) {
        return existingRequest;
      }

      const controller = new AbortController();
      const abortForScope = () => controller.abort();
      options.signal?.addEventListener("abort", abortForScope, { once: true });
      folderAncestorControllersRef.current.set(folderId, controller);
      const rawRequest = (async () => {
        const appearanceVersion = folderAppearanceVersionRef.current;
        const response = await client.listFolderAncestors(folderId, {
          requestPriority: "navigation",
          signal: controller.signal
        });
        if (controller.signal.aborted || options.signal?.aborted) return [];
        const path = reconcileFolderAppearanceRead(response.items, appearanceVersion, folderAppearanceSavedRef.current);
        if (path.length === 0 || path[path.length - 1]?.id !== folderId) {
          throw new Error(`Invalid folder ancestor path for ${folderId}`);
        }

        folderAncestorPathCacheRef.current.set(folderId, path);
        const mergedChildren = mergeFolderAncestorPath(
          folderChildrenByParentRef.current,
          path
          , folderSortStatesRef.current
        );
        folderChildrenByParentRef.current = mergedChildren;
        setFolderChildrenByParent(mergedChildren);
        if (!options.refreshCounts) setExpandedFolderIds((current) => expandFolderPath(current, path));
        return path;
      })();
      let request: Promise<FolderRecord[]>;
      request = rawRequest
        .catch((cause) => {
          if (isAbortError(cause)) {
            return [];
          }
          if (options.refreshCounts && cause instanceof CoreApiError && cause.status === 404) throw cause;
          return reportLibraryErrorAndRethrow(
            reportingAttempt,
            {
              source: "folder-load",
              code: libraryErrorCode(cause, "ancestor-load-failed"),
              target: `folder:${folderId}`,
              message: errorMessage(cause)
            },
            cause
          );
        })
        .finally(() => {
          options.signal?.removeEventListener("abort", abortForScope);
          if (folderAncestorControllersRef.current.get(folderId) === controller) {
            folderAncestorControllersRef.current.delete(folderId);
          }
          if (folderAncestorRequestsRef.current.get(folderId) === request) {
            folderAncestorRequestsRef.current.delete(folderId);
          }
        });

      folderAncestorRequestsRef.current.set(folderId, request);
      return request;
    },
    [client, createReportingAttempt]
  );

  const loadMoreFolderChildren = useCallback(
    async (folderId: number) => {
      const reportingAttempt = createReportingAttempt();
      const context = libraryAdmissionRef.current;
      if (!context?.library) return;
      const sortGeneration = folderSortGenerationRef.current.get(folderId) ?? 0;
      const sortState = folderSortStatesRef.current.get(folderId);
      const cursor = folderChildNextCursorByParent[folderId];
      if (!cursor || loadingMoreFolderIds.has(folderId)) {
        return;
      }
      const requestKey = folderChildPageRequestKey(folderId, `${sortGeneration}:${sortState?.revision ?? ""}:${cursor}`);
      if (
        inFlightFolderChildPageKeys.current.has(requestKey) ||
        loadedFolderChildPageKeys.current.has(requestKey)
      ) {
        return;
      }

      inFlightFolderChildPageKeys.current.add(requestKey);
      const controller = new AbortController();
      folderChildControllersRef.current.set(requestKey, controller);
      setLoadingMoreFolderIds((current) => new Set(current).add(folderId));
      try {
        const appearanceVersion = folderAppearanceVersionRef.current;
        const page = await client.listFolderChildren(folderId, {
          cursor: cursor ?? undefined,
          limit: FOLDER_PAGE_LIMIT
        }, {
          signal: controller.signal
        });
        if (controller.signal.aborted || libraryAdmissionRef.current !== context || sortGeneration !== (folderSortGenerationRef.current.get(folderId) ?? 0)) return;
        if (sortState && page.sortState && (sortState.revision !== page.sortState.revision || sortState.effectiveOrder !== page.sortState.effectiveOrder)) {
          await loadFolderChildren(folderId, { force: true, retainCount: folderChildrenByParentRef.current[folderId]?.length });
          return;
        }
        page.items = reconcileFolderAppearanceRead(page.items, appearanceVersion, folderAppearanceSavedRef.current);
        invalidateContradictedEmptyChildren(page.items);
        setFolderChildrenByParent((current) => {
          const next = mergeFolderChildrenByParent(current, folderId, page.items, page.sortState?.effectiveOrder);
          folderChildrenByParentRef.current = next;
          return next;
        });
        loadedFolderChildPageKeys.current.add(requestKey);
        setFolderChildNextCursorByParent((current) => ({
          ...current,
          [folderId]: page.nextCursor
        }));
      } catch (cause) {
        if (isAbortError(cause)) {
          return;
        }
        if (cause instanceof CoreApiError && cause.status === 400 && libraryErrorCode(cause, "") === "stale_folder_cursor"
          && libraryAdmissionRef.current === context && sortGeneration === (folderSortGenerationRef.current.get(folderId) ?? 0)) {
          // Exactly one fresh first-page request; it has no cursor and cannot
          // recurse through this recovery path. Unrelated 400s remain errors.
          await loadFolderChildren(folderId, { force: true, retainCount: folderChildrenByParentRef.current[folderId]?.length }).catch(() => undefined);
          return;
        }
        reportLibraryFailure(
          cause,
          "folder-load",
          `folder:${folderId}`,
          "child-page-load-failed",
          reportingAttempt
        );
      } finally {
        if (folderChildControllersRef.current.get(requestKey) === controller) {
          folderChildControllersRef.current.delete(requestKey);
        }
        if (sortGeneration === (folderSortGenerationRef.current.get(folderId) ?? 0) && libraryAdmissionRef.current === context) setLoadingMoreFolderIds((current) => {
          const next = new Set(current);
          next.delete(folderId);
          return next;
        });
        inFlightFolderChildPageKeys.current.delete(requestKey);
      }
    },
    [
      client,
      createReportingAttempt,
      folderChildNextCursorByParent,
      loadingMoreFolderIds,
      loadFolderChildren,
      invalidateContradictedEmptyChildren,
      reportLibraryFailure
    ]
  );

  const loadFolderDescendants = useCallback(
    async (folderId: number) => {
      if (inFlightFolderDescendantIds.current.has(folderId)) {
        return folderDescendantsByParentRef.current[folderId] ?? [];
      }

      inFlightFolderDescendantIds.current.add(folderId);
      const controller = new AbortController();
      folderDescendantControllersRef.current.set(folderId, controller);
      setLoadingFolderDescendantIds((current) => new Set(current).add(folderId));
      try {
        const appearanceVersion = folderAppearanceVersionRef.current;
        const page = await client.listFolderChildren(folderId, {
          includeDescendants: true,
          limit: FOLDER_PAGE_LIMIT
        }, {
          signal: controller.signal
        });
        if (controller.signal.aborted) return [];
        page.items = reconcileFolderAppearanceRead(page.items, appearanceVersion, folderAppearanceSavedRef.current);
        setFolderDescendantsByParent((current) => ({
          ...current,
          [folderId]: page.items
        }));
        await yieldToBrowser();
        return page.items;
      } catch (cause) {
        if (isAbortError(cause)) {
          return folderDescendantsByParentRef.current[folderId] ?? [];
        }
        throw cause;
      } finally {
        inFlightFolderDescendantIds.current.delete(folderId);
        if (folderDescendantControllersRef.current.get(folderId) === controller) {
          folderDescendantControllersRef.current.delete(folderId);
        }
        setLoadingFolderDescendantIds((current) => {
          const next = new Set(current);
          next.delete(folderId);
          return next;
        });
      }
    },
    [client]
  );

  const expandedFolderIdsRef = useRef(expandedFolderIds);
  expandedFolderIdsRef.current = expandedFolderIds;
  const updateDirectorySort = useCallback(async (target: DirectorySortTarget, rule: DirectorySortRule | null) => {
    const context = libraryAdmission;
    const lifetime = folderAppearanceLifetimeRef.current;
    if (!context?.library || libraryAdmissionRef.current !== context) throw new Error("资源库已切换，请重新打开排序菜单。");
    const options = { contextRevision: context.contextRevision };
    const result = target.kind === "root"
      ? await (rule ? client.updateRootSort(target.id, rule, options) : client.resetRootSort(target.id, options))
      : await (rule ? client.updateFolderSort(target.id, rule, options) : client.resetFolderSort(target.id, options));
    if (libraryAdmissionRef.current !== context || lifetime !== folderAppearanceLifetimeRef.current) throw new DOMException("Library changed", "AbortError");
    const parentId = target.kind === "root" ? rootsRef.current.find((root) => root.id === target.id)?.rootFolderId : target.id;
    if (parentId == null) return result.state;

    // Walk only catalog rows already held by the UI; no descendant fetch or
    // per-node preference reads. A changed recursive rule is one Core write.
    const childIds = new Map<number, Set<number>>();
    const addRows = (rows: FolderRecord[]) => {
      for (const folder of rows) {
        if (folder.parentId === null) continue;
        const children = childIds.get(folder.parentId) ?? new Set<number>();
        children.add(folder.id); childIds.set(folder.parentId, children);
      }
    };
    Object.values(folderChildrenByParentRef.current).forEach(addRows);
    for (const path of folderAncestorPathCacheRef.current.values()) addRows(path);
    const affected = new Set<number>([parentId]);
    if (result.invalidateDescendants) {
      const queue = [parentId];
      for (let index = 0; index < queue.length; index += 1) {
        for (const id of childIds.get(queue[index]) ?? []) if (!affected.has(id)) { affected.add(id); queue.push(id); }
      }
    }
    const nextChildren = { ...folderChildrenByParentRef.current };
    const nextDescendants = { ...folderDescendantsByParentRef.current };
    for (const [id, rootId] of pendingSortReloadsRef.current) {
      if (rootId === result.state.rootId) affected.add(id);
    }
    const selectedRootFolderId =
      selectedFolderIdRef.current === null && selectedRootIdRef.current !== null
        ? (rootsRef.current.find((root) => root.id === selectedRootIdRef.current)?.rootFolderId ?? null)
        : null;
    const reload: number[] = [];
    for (const id of affected) {
      folderSortGenerationRef.current.set(id, (folderSortGenerationRef.current.get(id) ?? 0) + 1);
      folderChildrenLoadedRef.current.delete(id);
      clearFolderChildPageKeys(loadedFolderChildPageKeys.current, id);
      clearFolderChildPageKeys(inFlightFolderChildPageKeys.current, id);
      for (const [key, controller] of folderChildControllersRef.current) if (key.startsWith(`${id}:`)) controller.abort();
      folderChildInitialRequestsRef.current.delete(id);
      folderDescendantControllersRef.current.get(id)?.abort();
      const visible =
        expandedFolderIdsRef.current.has(id) ||
        selectedFolderIdRef.current === id ||
        selectedRootFolderId === id;
      // Retain visible geometry until its replacement page commits. The loaded
      // marker/cursor/generation are already retired, so it cannot mix pages.
      if (!visible) { delete nextChildren[id]; folderSortStatesRef.current.delete(id); }
      delete nextDescendants[id];
      if (visible) { reload.push(id); pendingSortReloadsRef.current.set(id, result.state.rootId); }
    }
    abortAllControllers(folderAncestorControllersRef.current);
    folderAncestorRequestsRef.current.clear();
    folderChildrenByParentRef.current = nextChildren;
    folderDescendantsByParentRef.current = nextDescendants;
    setFolderChildrenByParent(nextChildren); setFolderDescendantsByParent(nextDescendants);
    setFolderChildNextCursorByParent((current) => {
      const next = { ...current }; for (const id of affected) delete next[id]; return next;
    });
    setLoadingMoreFolderIds((current) => new Set([...current].filter((id) => !affected.has(id))));
    // Bounded concurrency, only currently expanded/selected branches. A failed
    // reload is reported normally and retrying the menu retries the read too.
    let index = 0;
    let reloadFailed = false;
    await Promise.all(Array.from({ length: Math.min(4, reload.length) }, async () => {
      while (index < reload.length && libraryAdmissionRef.current === context) {
        const id = reload[index++];
        try {
          await loadFolderChildren(id, { retainCount: nextChildren[id]?.length });
          if (libraryAdmissionRef.current === context) pendingSortReloadsRef.current.delete(id);
        } catch { reloadFailed = true; }
      }
    }));
    if (reloadFailed) throw new Error("排序已保存，部分目录加载失败，请重试。");
    return result.state;
  }, [client, libraryAdmission, loadFolderChildren]);

  const reorderFolderChildren = useCallback(
    async (
      parentFolderId: number,
      movedFolderId: number,
      anchorFolderId: number,
      placement: FolderReorderPlacement
    ) => {
      const context = libraryAdmission;
      const lifetime = folderAppearanceLifetimeRef.current;
      if (!context?.library || libraryAdmissionRef.current !== context) {
        throw new Error("资源库已切换，请重试。");
      }
      if (movedFolderId === anchorFolderId) {
        return folderSortStatesRef.current.get(parentFolderId) ?? null;
      }
      const previousChildren = folderChildrenByParentRef.current;
      const siblings = previousChildren[parentFolderId];
      if (siblings) {
        const movedIndex = siblings.findIndex((item) => item.id === movedFolderId);
        const anchorIndex = siblings.findIndex((item) => item.id === anchorFolderId);
        if (movedIndex !== -1 && anchorIndex !== -1) {
          const reordered = siblings.slice();
          const [moved] = reordered.splice(movedIndex, 1);
          const nextAnchorIndex = reordered.findIndex((item) => item.id === anchorFolderId);
          const insertIndex = placement === "before" ? nextAnchorIndex : nextAnchorIndex + 1;
          reordered.splice(insertIndex, 0, moved);
          const nextChildren = { ...previousChildren, [parentFolderId]: reordered };
          folderChildrenByParentRef.current = nextChildren;
          setFolderChildrenByParent(nextChildren);
        }
      }
      try {
        const result = await client.reorderFolderChildren(
          parentFolderId,
          { movedFolderId, anchorFolderId, placement },
          { contextRevision: context.contextRevision }
        );
        if (
          libraryAdmissionRef.current !== context ||
          lifetime !== folderAppearanceLifetimeRef.current
        ) {
          throw new DOMException("Library changed", "AbortError");
        }
        folderSortStatesRef.current.set(parentFolderId, result.state);
        folderSortGenerationRef.current.set(
          parentFolderId,
          (folderSortGenerationRef.current.get(parentFolderId) ?? 0) + 1
        );
        if (folderChildNextCursorByParentRef.current[parentFolderId]) {
          folderChildrenLoadedRef.current.delete(parentFolderId);
          clearFolderChildPageKeys(loadedFolderChildPageKeys.current, parentFolderId);
          clearFolderChildPageKeys(inFlightFolderChildPageKeys.current, parentFolderId);
          setFolderChildNextCursorByParent((current) => {
            const next = { ...current };
            delete next[parentFolderId];
            return next;
          });
          await loadFolderChildren(parentFolderId, {
            force: true,
            retainCount: folderChildrenByParentRef.current[parentFolderId]?.length
          });
        }
        if (result.invalidateDescendants) {
          const childIds = new Map<number, Set<number>>();
          const addRows = (rows: FolderRecord[]) => {
            for (const folder of rows) {
              if (folder.parentId === null) continue;
              const children = childIds.get(folder.parentId) ?? new Set<number>();
              children.add(folder.id);
              childIds.set(folder.parentId, children);
            }
          };
          Object.values(folderChildrenByParentRef.current).forEach(addRows);
          const descendants = new Set<number>();
          const queue = [parentFolderId];
          for (let index = 0; index < queue.length; index += 1) {
            for (const id of childIds.get(queue[index]) ?? []) {
              if (!descendants.has(id)) {
                descendants.add(id);
                queue.push(id);
              }
            }
          }
          if (descendants.size > 0) {
            const nextChildren = { ...folderChildrenByParentRef.current };
            const reload: number[] = [];
            for (const id of descendants) {
              folderSortGenerationRef.current.set(
                id,
                (folderSortGenerationRef.current.get(id) ?? 0) + 1
              );
              folderChildrenLoadedRef.current.delete(id);
              clearFolderChildPageKeys(loadedFolderChildPageKeys.current, id);
              clearFolderChildPageKeys(inFlightFolderChildPageKeys.current, id);
              const visible =
                expandedFolderIdsRef.current.has(id) || selectedFolderIdRef.current === id;
              if (!visible) {
                delete nextChildren[id];
                folderSortStatesRef.current.delete(id);
              } else {
                reload.push(id);
              }
            }
            folderChildrenByParentRef.current = nextChildren;
            setFolderChildrenByParent(nextChildren);
            setFolderChildNextCursorByParent((current) => {
              const next = { ...current };
              for (const id of descendants) delete next[id];
              return next;
            });
            await Promise.all(
              reload.map((id) =>
                loadFolderChildren(id, { retainCount: nextChildren[id]?.length }).catch(
                  () => undefined
                )
              )
            );
          }
        }
        return result.state;
      } catch (error) {
        if (
          libraryAdmissionRef.current === context &&
          lifetime === folderAppearanceLifetimeRef.current
        ) {
          folderChildrenByParentRef.current = previousChildren;
          setFolderChildrenByParent(previousChildren);
        }
        throw error;
      }
    },
    [client, libraryAdmission, loadFolderChildren, setFolderChildNextCursorByParent]
  );

  const canonicalizeFolderId = useCallback(
    (
      rootId: number,
      folderId: number | null,
      rootsList: readonly RootRecord[] = rootsRef.current
    ): number | null => {
      if (folderId !== null) return folderId;
      const root = rootsList.find((item) => item.id === rootId);
      return root?.rootFolderId ?? null;
    },
    []
  );

  const commitFolderNavigationHistory = useCallback(
    (updater: (current: NavigationHistoryState) => NavigationHistoryState) => {
      const next = updater(folderNavigationHistoryRef.current);
      if (next === folderNavigationHistoryRef.current) {
        return next;
      }
      folderNavigationHistoryRef.current = next;
      setFolderNavigationHistory(next);
      return next;
    },
    []
  );

  const buildNavigationHistoryEntry = useCallback(
    (
      overrides: {
        rootId: number;
        folderId: number | null;
        hasChildren?: boolean;
        showChildFolderContents?: boolean;
        search?: SearchState;
        selectedMediaId?: number | null;
        previewOpen?: boolean;
      },
      rootsList: readonly RootRecord[] = rootsRef.current
    ): NavigationHistoryEntry =>
      normalizeHistoryEntry(
        {
          rootId: overrides.rootId,
          folderId: overrides.folderId,
          hasChildren: overrides.hasChildren,
          showChildFolderContents:
            overrides.showChildFolderContents ?? showChildFolderContentsRef.current,
          search: cloneNavigationSearchState(overrides.search ?? searchStateRef.current),
          selectedMediaId:
            overrides.selectedMediaId !== undefined
              ? overrides.selectedMediaId
              : selectedMediaIdRef.current,
          previewOpen: overrides.previewOpen ?? previewOpenHistoryRef.current
        },
        rootsList
      ),
    []
  );

  const initializeFolderNavigationHistory = useCallback(
    (
      entry: FolderNavigationEntry | null,
      rootsList: readonly RootRecord[] = rootsRef.current
    ) => {
      if (!entry) {
        return;
      }
      const normalized = buildNavigationHistoryEntry(
        {
          rootId: entry.rootId,
          folderId: entry.folderId,
          hasChildren: entry.hasChildren,
          selectedMediaId: selectedMediaIdRef.current,
          previewOpen: previewOpenHistoryRef.current
        },
        rootsList
      );
      commitFolderNavigationHistory((current) =>
        initializeNavigationHistory(current, normalized)
      );
    },
    [buildNavigationHistoryEntry, commitFolderNavigationHistory]
  );

  const pushFolderNavigationEntry = useCallback(
    (
      entry: {
        rootId: number;
        folderId: number | null;
        hasChildren?: boolean;
        showChildFolderContents?: boolean;
        search?: SearchState;
        selectedMediaId?: number | null;
        previewOpen?: boolean;
      },
      rootsList: readonly RootRecord[] = rootsRef.current
    ) => {
      const normalized = buildNavigationHistoryEntry(entry, rootsList);
      commitFolderNavigationHistory((current) => pushNavigationHistory(current, normalized));
    },
    [buildNavigationHistoryEntry, commitFolderNavigationHistory]
  );

  const readRootsSnapshot = useCallback(async () => {
    const context = libraryAdmissionRef.current;
    if (!context?.library) throw new DOMException("Library unavailable", "AbortError");
    const generation = ++rootReadGenerationRef.current;
    const lifetime = folderAppearanceLifetimeRef.current;
    const appearanceVersion = rootAppearanceVersionRef.current;
    const response = await client.listRoots();
    if (context !== libraryAdmissionRef.current || generation !== rootReadGenerationRef.current || lifetime !== folderAppearanceLifetimeRef.current) throw new DOMException("Stale roots", "AbortError");
    return response.items.map((root) => {
      const saved = rootAppearanceSavedRef.current.get(root.id);
      return saved && saved.version > appearanceVersion ? { ...root, icon: saved.root.icon, color: saved.root.color } : root;
    });
  }, [client]);

  const loadRoots = useCallback(async (scope?: LibrarySelectionScope) => {
    const navVersionAtStart = navigationVersionRef.current;
    scope?.signal?.throwIfAborted();
    const response = { items: await readRootsSnapshot() };
    scope?.signal?.throwIfAborted();
    replaceRoots(response.items);
    if (navigationVersionRef.current !== navVersionAtStart) {
      const currentRoot =
        response.items.find((root) => root.id === selectedRootIdRef.current) ?? null;
      return {
        roots: response.items,
        selectedRoot: currentRoot,
        selectedFolderId: selectedFolderIdRef.current
      };
    }
    const requestedRootId =
      scope && "rootId" in scope ? scope.rootId ?? null : selectedRootIdRef.current;
    const nextRoot = response.items.find((root) => root.id === requestedRootId) ?? response.items[0];
    const nextRootId = nextRoot?.id ?? null;
    selectRoot(nextRootId);
    const requestedFolderId = scope && "folderId" in scope ? scope.folderId : selectedFolderIdRef.current;
    const nextFolderId = (requestedRootId === nextRootId ? requestedFolderId : null) ?? nextRoot?.rootFolderId ?? null;
    selectedRootIdRef.current = nextRootId;
    selectedFolderIdRef.current = nextFolderId;
    selectFolder(nextFolderId);
    initializeFolderNavigationHistory(
      nextRootId === null ? null : { rootId: nextRootId, folderId: nextFolderId },
      response.items
    );
    return { roots: response.items, selectedRoot: nextRoot ?? null, selectedFolderId: nextFolderId };
  }, [readRootsSnapshot, initializeFolderNavigationHistory, replaceRoots]);

  // Refresh only the roots LIST (for status / lastScanAt display), WITHOUT
  // re-driving selection or navigation history. The 800ms scan refresh used the
  // full `loadRoots`, which re-applied a selection captured from a stale
  // refresh token — if the user clicked a different folder mid-refresh, the
  // in-flight refresh snapped the selection/expansion back to the old folder.
  const refreshRootsList = useCallback(async () => {
    const items = await readRootsSnapshot();
    replaceRoots(items);
    return items;
  }, [readRootsSnapshot, replaceRoots]);

  useEffect(() => {
    // A watched file can reach a fresh media page after the root scan has
    // finished. Reconcile its sidebar count once instead of leaving the old
    // root projection until another scan or a manual navigation refresh.
    const root = rootsRef.current.find((item) => item.id === selectedRootId);
    if (!root || loading || scanActiveRootTask || searchActive || !showChildFolderContents
      || (selectedFolderId !== null && selectedFolderId !== root.rootFolderId)
      || (root.fileCount ?? root.mediaCount) === mediaTotalCount) return;
    let cancelled = false;
    const reportingAttempt = createReportingAttempt();
    void readRootsSnapshot().then((items) => {
      if (!cancelled) replaceRoots(items);
    }).catch((cause: unknown) => {
      if (!cancelled && !isAbortError(cause)) void reportLibraryFailure(cause, "root-load", "library", "count-refresh-failed", reportingAttempt);
    });
    return () => { cancelled = true; };
  }, [readRootsSnapshot, createReportingAttempt, loading, mediaTotalCount, replaceRoots,
    reportLibraryFailure, scanActiveRootTask, searchActive, selectedFolderId, selectedRootId, showChildFolderContents]);

  const loadTasks = useCallback(async () => {
    if (!libraryAdmissionRef.current?.library) return [];
    if (loadTasksRequestRef.current) {
      return loadTasksRequestRef.current;
    }

    const reportingAttempt = createReportingAttempt();
    const requestGeneration = libraryRequestGenerationRef.current;
    const controller = new AbortController();
    loadTasksControllerRef.current = controller;
    let request: Promise<TaskRecord[]>;
    request = client
      .listTasks({ requestPriority: "metadata", signal: controller.signal })
      .then((response) => {
        if (requestGeneration === libraryRequestGenerationRef.current) {
          setTasks(response.items);
          setTaskPollFailures(0);
        }
        return response.items;
      })
      .catch((cause) => {
        if (isAbortError(cause)) {
          return [];
        }
        return reportLibraryErrorAndRethrow(
          reportingAttempt,
          {
            source: "task-sync",
            code: libraryErrorCode(cause, "list-failed"),
            target: "library",
            message: errorMessage(cause)
          },
          cause
        );
      })
      .finally(() => {
        if (loadTasksControllerRef.current === controller) {
          loadTasksControllerRef.current = null;
        }
        if (loadTasksRequestRef.current === request) {
          loadTasksRequestRef.current = null;
        }
      });
    loadTasksRequestRef.current = request;
    return request;
  }, [client, createReportingAttempt]);

  const loadTasksSafely = useCallback(
    async (source: string, target: string, fallbackCode: string): Promise<TaskRecord[] | null> => {
      const attempt = createReportingAttempt();
      try {
        return await loadTasks();
      } catch (cause) {
        if (isAbortError(cause)) {
          return null;
        }
        await reportLibraryFailure(cause, source, target, fallbackCode, attempt);
        return null;
      }
    },
    [createReportingAttempt, loadTasks, reportLibraryFailure]
  );

  const createScanRefreshSelectionToken = useCallback((): ScanRefreshSelectionToken | null => {
    if (selectedRootId === null) {
      return null;
    }

    return {
      rootId: selectedRootId,
      folderId: selectedFolderId,
      version: scanRefreshSelectionVersionRef.current
    };
  }, [selectedFolderId, selectedRootId]);

  const isCurrentScanRefreshSelection = useCallback(
    (token: ScanRefreshSelectionToken) =>
      token.version === scanRefreshSelectionVersionRef.current &&
      token.rootId === selectedRootId &&
      token.folderId === selectedFolderId,
    [selectedFolderId, selectedRootId]
  );

  const loadMediaPage = useCallback(
    async (scope: {
      rootId: number;
      folderId: number | undefined;
      includeDescendants: boolean;
      cursor?: string;
      offset?: number;
      limit: number;
      signal?: AbortSignal;
    }) => {
      const sort = searchStateRef.current.sort;
      return searchActiveRef.current
        ? client.searchMedia(buildSearchParams(searchStateRef.current, debouncedQRef.current, scope), {
            signal: scope.signal
          })
        : client.listMedia({
            ...(scope.offset !== undefined && hasInventoryOrder(sort) ? { preferInventory: true } : {}),
            cursor: scope.cursor,
            folderId: scope.folderId,
            includeDescendants: scope.includeDescendants,
            limit: scope.limit,
            offset: scope.offset,
            rootId: scope.rootId,
            sort
          }, {
            signal: scope.signal
          });
    },
    [client]
  );

  const loadMediaWindow = useCallback(
    async (scope: {
      rootId: number;
      folderId: number | undefined;
      includeDescendants: boolean;
      offset: number;
      limit: number;
      requestGeneration: number;
      selectFirst?: boolean;
      replaceExisting?: boolean;
      signal?: AbortSignal;
    }) => {
      const reportingAttempt = createReportingAttempt();
      if (scope.signal?.aborted || scope.requestGeneration !== mediaPageGeneration.current) {
        return;
      }
      const offset = Math.max(0, scope.offset);
      const limit = Math.max(1, Math.min(MEDIA_WINDOW_MAX_LIMIT, scope.limit));
      const isSearchRequest = searchActiveRef.current;
      const keysetCursor = isSearchRequest
        ? undefined
        : mediaCursorByStartIndexRef.current.get(offset);
      const requestKey = mediaPageRequestKey(
        scope.rootId,
        scope.folderId,
        keysetCursor ? `cursor:${keysetCursor}:${limit}` : `offset:${offset}:${limit}`,
        scope.includeDescendants,
        scope.requestGeneration
      );
      retireStaleMediaPageRequests(requestKey);
      if (
        inFlightMediaPageKeys.current.has(requestKey) ||
        loadedMediaPageKeys.current.has(requestKey)
      ) {
        return;
      }

      inFlightMediaPageKeys.current.add(requestKey);
      const controller = new AbortController();
      const abortForScope = () => controller.abort();
      scope.signal?.addEventListener("abort", abortForScope, { once: true });
      mediaPageControllersRef.current.set(requestKey, controller);
      if (isSearchRequest) {
        searchMediaPageControllersRef.current.add(controller);
      }
      setLoadingMoreMedia(true);
      try {
        const mediaPage = await loadMediaPage({
          folderId: scope.folderId,
          includeDescendants: scope.includeDescendants,
          limit,
          cursor: keysetCursor,
          offset: keysetCursor ? undefined : offset,
          rootId: scope.rootId,
          signal: controller.signal
        });
        if (
          retiredMediaPageControllersRef.current.has(controller) ||
          scope.signal?.aborted ||
          scope.requestGeneration !== mediaPageGeneration.current
        ) {
          return;
        }
        const end = offset + mediaPage.items.length;
        if (scope.replaceExisting) {
          const totalCount = Math.max(mediaPage.totalCount ?? 0, end);
          const nextSlots = applyMediaWindowSlots(
            new Map<number, MediaRecord>(),
            totalCount,
            offset,
            mediaPage.items
          ).slots;
          const nextRanges = mergeLoadedMediaRanges([], offset, end);
          navigationPendingCommitRef.current = false;
          mediaTotalCountRef.current = totalCount;
          mediaSlotsRef.current = nextSlots;
          loadedMediaRangesRef.current = nextRanges;
          setMediaTotalCount(totalCount);
          setMediaSlots(nextSlots);
          setMedia(mediaPage.items);
          setLoadedMediaRanges(nextRanges);
          if (mediaPage.items.length === limit || end >= totalCount) {
            loadedMediaPageKeys.current.add(requestKey);
          }
          setMediaNextCursor(mediaPage.nextCursor);
          if (!searchActiveRef.current && mediaPage.nextCursor) {
            mediaCursorByStartIndexRef.current.set(end, mediaPage.nextCursor);
          }
          if (scope.selectFirst) {
            selectMedia(mediaPage.items[0]?.id ?? null);
          }
          await yieldToBrowser();
          return;
        }
        const totalCount = Math.max(
          mediaPage.totalCount ?? mediaTotalCountRef.current,
          end
        );
        setMediaTotalCount(totalCount);
        const eviction = mediaWindowEviction(
          mediaSlotsRef.current, totalCount, requestedMediaWindowRef.current,
          { start: offset, end }, selectedMediaIdRef.current
        );
        const { displacedIndexes } = applyMediaWindowSlots(
          mediaSlotsRef.current,
          totalCount,
          offset,
          mediaPage.items,
          eviction?.indexes
        );
        const excludedIndexes =
          eviction || displacedIndexes.size > 0
            ? new Set<number>([...(eviction?.indexes ?? []), ...displacedIndexes])
            : undefined;
        if (excludedIndexes) {
          loadedMediaPageKeys.current.clear();
          if (displacedIndexes.size > 0) {
            // Displaced slots imply shifted item ordering; invalidate all cursors.
            mediaCursorByStartIndexRef.current.clear();
          } else {
            // Pure distance eviction preserves ordering: prune only evicted cursor
            // boundaries so the active scroll frontier keeps using keyset cursors
            // instead of falling back to SQLite OFFSET on 1M+ rows.
            for (const startIndex of mediaCursorByStartIndexRef.current.keys()) {
              if (excludedIndexes.has(startIndex) || excludedIndexes.has(startIndex - 1)) {
                mediaCursorByStartIndexRef.current.delete(startIndex);
              }
            }
          }
        }
        setMediaSlots((current) =>
          applyMediaWindowSlots(current, totalCount, offset, mediaPage.items, eviction?.indexes).slots
        );
        setMedia((current) => appendUniqueMedia(
          eviction ? current.filter((row) => !eviction.ids.has(row.id)) : current, mediaPage.items
        ));
        loadedMediaRangesRef.current = mergeLoadedMediaRanges(
          excludedIndexes ? excludeMediaSlots(loadedMediaRangesRef.current, excludedIndexes) : loadedMediaRangesRef.current,
          offset,
          end
        );
        setLoadedMediaRanges((current) =>
          mergeLoadedMediaRanges(excludedIndexes ? excludeMediaSlots(current, excludedIndexes) : current, offset, end)
        );
        if (mediaPage.items.length === limit || end >= totalCount) {
          loadedMediaPageKeys.current.add(requestKey);
        }
        setMediaNextCursor(mediaPage.nextCursor);
        if (!searchActiveRef.current && mediaPage.nextCursor) {
          mediaCursorByStartIndexRef.current.set(end, mediaPage.nextCursor);
        }
        if (scope.selectFirst) {
          selectMedia(current => current !== null && mediaPage.items.some(item => item.id === current)
            ? current : mediaPage.items[0]?.id ?? null);
        }
        await yieldToBrowser();
      } catch (cause) {
        if (retiredMediaPageControllersRef.current.has(controller) || isAbortError(cause)) {
          return;
        }
        if (scope.requestGeneration === mediaPageGeneration.current) {
          if (scope.replaceExisting) {
            navigationPendingCommitRef.current = false;
          }
          reportLibraryFailure(
            cause,
            "media-load",
            `folder:${scope.folderId ?? "root"}`,
            "window-load-failed",
            reportingAttempt
          );
        }
      } finally {
        scope.signal?.removeEventListener("abort", abortForScope);
        searchMediaPageControllersRef.current.delete(controller);
        const ownsActiveRequest = mediaPageControllersRef.current.get(requestKey) === controller;
        if (ownsActiveRequest) {
          mediaPageControllersRef.current.delete(requestKey);
          inFlightMediaPageKeys.current.delete(requestKey);
          if (scope.requestGeneration === mediaPageGeneration.current) {
            setLoadingMoreMedia(mediaPageControllersRef.current.size > 0);
          }
        }
        retiredMediaPageControllersRef.current.delete(controller);
      }
    },
    [createReportingAttempt, loadMediaPage, reportLibraryFailure, retireStaleMediaPageRequests]
  );

  const requestMediaWindow = useCallback(
    (startIndex: number, endIndex: number) => {
      if (navigationPendingCommitRef.current) {
        return;
      }
      const totalCount = mediaTotalCountRef.current;
      const clampedStart = Math.max(0, Math.floor(startIndex));
      const clampedEnd = Math.max(clampedStart, Math.ceil(endIndex));
      requestedMediaWindowRef.current = { start: clampedStart, end: clampedEnd };
      if (totalCount <= 0 || clampedStart >= totalCount) {
        return;
      }
      const pageOffset = clampedStart;
      const pageEnd = Math.min(
        totalCount,
        pageOffset + Math.min(MEDIA_WINDOW_MAX_LIMIT, Math.max(1, clampedEnd - pageOffset))
      );
      const missingRange = missingMediaWindow(
        loadedMediaRangesRef.current,
        pageOffset,
        pageEnd,
        totalCount,
        INITIAL_MEDIA_WINDOW_LIMIT / 2
      );
      if (!missingRange) {
        return;
      }
      const rootId = selectedRootIdRef.current;
      if (rootId === null) {
        return;
      }
      const folderId = selectedFolderIdRef.current;
      const folderFilter = folderId !== null && folderId !== undefined ? folderId : undefined;
      void loadMediaWindow({
        rootId,
        folderId: folderFilter,
        includeDescendants: showChildFolderContentsRef.current,
        offset: missingRange.start,
        limit: missingRange.end - missingRange.start,
        requestGeneration: mediaPageGeneration.current
      });
    },
    [loadMediaWindow, presentationRevision]
  );

  useEffect(() => {
    let selectedController: AbortController | null = null;
    const unsubscribe = subscribePluginChanges(() => {
      // Initial/root-switch loading will read current capabilities itself.
      // Do not invalidate that request before a root scope exists to reload.
      if (selectedRootIdRef.current === null) return;
      const requestGeneration = ++mediaPageGeneration.current;
      retireStaleMediaPageRequests();
      inFlightMediaPageKeys.current.clear();
      loadedMediaPageKeys.current.clear();
      // Keep slots, count, cursors and selection in place. A new callback makes
      // the grid reload its visible window; other windows refresh on demand.
      loadedMediaRangesRef.current = [];
      setLoadedMediaRanges([]);
      setPresentationRevision((value) => value + 1);
      const rootId = selectedRootIdRef.current;
      if (rootId !== null && mediaTotalCountRef.current === 0) {
        void loadMediaWindow({ rootId, folderId: selectedFolderIdRef.current ?? undefined,
          includeDescendants: showChildFolderContentsRef.current, offset: 0,
          limit: INITIAL_MEDIA_WINDOW_LIMIT, requestGeneration, selectFirst: true });
      }
      selectedController?.abort();
      const selectedId = selectedMediaIdRef.current;
      if (selectedId === null) return;
      const controller = new AbortController();
      selectedController = controller;
      const reportingAttempt = createReportingAttempt();
      void client.getMedia(selectedId, { signal: controller.signal }).then((record) => {
        if (controller.signal.aborted || requestGeneration !== mediaPageGeneration.current) return;
        setMedia((current) => appendUniqueMedia(current, [record]));
        setMediaSlots((current) => new Map([...current].map(([index, item]) =>
          [index, item.id === record.id ? record : item]
        )));
      }).catch((cause: unknown) => {
        if (controller.signal.aborted || requestGeneration !== mediaPageGeneration.current) return;
        void reportLibraryFailure(cause, "media-load", `file:${selectedId}`, "presentation-refresh-failed", reportingAttempt);
      });
    });
    return () => {
      unsubscribe();
      selectedController?.abort();
    };
  }, [client, createReportingAttempt, loadMediaWindow, reportLibraryFailure, retireStaleMediaPageRequests]);

  const reloadCurrentMedia = useCallback(
    async (scope?: {
      rootId?: number;
      folderId?: number | null;
      includeDescendants?: boolean;
      scanRefreshSelectionToken?: ScanRefreshSelectionToken;
      setLoadingState?: boolean;
      selectFirst?: boolean;
      incremental?: boolean;
      changedFileId?: number;
    }) => {
      if (scope?.incremental) {
        const rootId = scope.rootId ?? selectedRootIdRef.current;
        const folderId = "folderId" in scope ? scope.folderId : selectedFolderIdRef.current;
        const scanRefreshSelectionToken = scope.scanRefreshSelectionToken;
        if (rootId === null || (scanRefreshSelectionToken && !isCurrentScanRefreshSelection(scanRefreshSelectionToken))) {
          return;
        }
        const generation = mediaPageGeneration.current;
        const refresh = ++mediaRefreshGeneration.current;
        const isCurrent = () => generation === mediaPageGeneration.current && refresh === mediaRefreshGeneration.current &&
          rootId === selectedRootIdRef.current &&
          (!scanRefreshSelectionToken || isCurrentScanRefreshSelection(scanRefreshSelectionToken));
        const params = {
          rootId, folderId: folderId ?? undefined,
          includeDescendants: scope.includeDescendants ?? showChildFolderContentsRef.current
        };
        // A change can insert, remove or reorder rows anywhere in the sort.
        // Replace the first and visible windows together, keeping scroll and selection.
        const selectedIdBeforeReload = selectedMediaIdRef.current;
        const selectedSlotIndexBeforeReload =
          selectedIdBeforeReload === null
            ? undefined
            : [...mediaSlotsRef.current].find(([, item]) => item.id === selectedIdBeforeReload)?.[0];
        const first = await loadMediaPage({ ...params, offset: 0, limit: INITIAL_MEDIA_WINDOW_LIMIT });
        if (!isCurrent()) return;
        const total = first.totalCount ?? first.items.length;
        const viewport = requestedMediaWindowRef.current;
        const start = Math.max(first.items.length, Math.min(viewport.start, Math.max(0, total - INITIAL_MEDIA_WINDOW_LIMIT)));
        const end = Math.min(total, Math.max(viewport.end, start + INITIAL_MEDIA_WINDOW_LIMIT));
        const visible = viewport.end > first.items.length && viewport.start < total && start < total
          ? await loadMediaPage({ ...params, offset: start, limit: Math.min(MEDIA_WINDOW_MAX_LIMIT, end - start) })
          : undefined;
        if (!isCurrent()) return;
        let slots = applyMediaWindowSlots(new Map<number, MediaRecord>(), total, 0, first.items).slots;
        const displacedIncremental = new Set<number>();
        if (visible) {
          const applied = applyMediaWindowSlots(slots, total, start, visible.items);
          slots = applied.slots;
          for (const index of applied.displacedIndexes) displacedIncremental.add(index);
        }
        let selectedWindowStart = -1;
        let selectedWindowCount = 0;
        if (
          selectedSlotIndexBeforeReload !== undefined &&
          selectedSlotIndexBeforeReload < total &&
          !slots.has(selectedSlotIndexBeforeReload)
        ) {
          selectedWindowStart = Math.max(0, selectedSlotIndexBeforeReload - 24);
          const selectedWindowEnd = Math.min(total, selectedSlotIndexBeforeReload + 25);
          const selectedWindow = await loadMediaPage({
            ...params,
            offset: selectedWindowStart,
            limit: Math.min(MEDIA_WINDOW_MAX_LIMIT, Math.max(1, selectedWindowEnd - selectedWindowStart))
          });
          if (!isCurrent()) return;
          const applied = applyMediaWindowSlots(slots, total, selectedWindowStart, selectedWindow.items);
          slots = applied.slots;
          for (const index of applied.displacedIndexes) displacedIncremental.add(index);
          selectedWindowCount = selectedWindow.items.length;
        }
        const items = [...slots.values()];
        const selectedId = selectedMediaIdRef.current;
        const outsideWindow = selectedId !== null && !items.some(item => item.id === selectedId);
        let missing = outsideWindow && searchActiveRef.current &&
          (scope.changedFileId === selectedId || total === first.items.length);
        if (outsideWindow && !missing) {
          try {
            const selected = await client.getMedia(selectedId);
            if (!isCurrent()) return;
            if (selected.rootId !== rootId || (!params.includeDescendants && folderId != null && selected.folderId !== folderId)) {
              missing = true;
            } else if (selectedMediaIdRef.current === selectedId) {
              selectedMediaSnapshotRef.current = selected;
            }
          } catch (cause) {
            if (cause instanceof CoreApiError && cause.status === 404) missing = true;
            else throw cause;
          }
        }
        if (!isCurrent()) return;
        retireStaleMediaPageRequests();
        loadedMediaPageKeys.current.clear();
        mediaCursorByStartIndexRef.current.clear();
        let ranges = mergeLoadedMediaRanges([], 0, first.items.length);
        if (visible) ranges = mergeLoadedMediaRanges(ranges, start, start + visible.items.length);
        if (selectedWindowStart >= 0 && selectedWindowCount > 0) {
          ranges = mergeLoadedMediaRanges(ranges, selectedWindowStart, selectedWindowStart + selectedWindowCount);
        }
        if (displacedIncremental.size > 0) {
          ranges = excludeMediaSlots(ranges, displacedIncremental);
        }
        if (!searchActiveRef.current) {
          if (first.nextCursor) mediaCursorByStartIndexRef.current.set(first.items.length, first.nextCursor);
          if (visible?.nextCursor) mediaCursorByStartIndexRef.current.set(start + visible.items.length, visible.nextCursor);
        }
        setMediaNextCursor(visible ? visible.nextCursor : first.nextCursor);
        setMediaTotalCount(total);
        mediaSlotsRef.current = slots;
        setMediaSlots(slots);
        setMedia(items);
        loadedMediaRangesRef.current = ranges;
        setLoadedMediaRanges(ranges);
        if (missing) {
          const previousIndex = [...mediaSlotsRef.current].find(([, item]) => item.id === selectedId)?.[0] ?? 0;
          const next = scope.changedFileId === selectedId ? slots.get(Math.min(previousIndex, total - 1)) : null;
          selectMedia(current => current === selectedId ? next?.id ?? null : current);
        }
        setPresentationRevision((value) => value + 1);
        return;
      }

      const requestGeneration = ++mediaPageGeneration.current;
      retireStaleMediaPageRequests();
      const rootId = scope?.rootId ?? selectedRootIdRef.current;
      const setLoadingState = scope?.setLoadingState ?? false;
      if (setLoadingState) {
        setLoading(true);
      }
      if (rootId === null) {
        navigationPendingCommitRef.current = false;
        if (setLoadingState) {
          setLoading(false);
        }
        return;
      }

      const scanRefreshSelectionToken = scope?.scanRefreshSelectionToken;
      if (
        scanRefreshSelectionToken &&
        !isCurrentScanRefreshSelection(scanRefreshSelectionToken)
      ) {
        return;
      }

      const root = rootsRef.current.find((item) => item.id === rootId);
      if (!root) {
        navigationPendingCommitRef.current = false;
        if (setLoadingState) {
          setLoading(false);
        }
        return;
      }

      const folderId =
        scope && "folderId" in scope ? scope.folderId : selectedFolderIdRef.current;
      const includeDescendants =
        scope?.includeDescendants ?? showChildFolderContentsRef.current;
      const folderFilter = folderId !== null && folderId !== undefined ? folderId : undefined;
      inFlightMediaPageKeys.current.clear();
      loadedMediaPageKeys.current.clear();
      mediaCursorByStartIndexRef.current.clear();
      navigationPendingCommitRef.current = true;

      try {
        await loadMediaWindow({
          rootId: root.id,
          folderId: folderFilter,
          includeDescendants,
          offset: 0,
          limit: INITIAL_MEDIA_WINDOW_LIMIT,
          requestGeneration,
          selectFirst: scope?.selectFirst ?? true,
          replaceExisting: true
        });
        if (
          requestGeneration !== mediaPageGeneration.current ||
          (scanRefreshSelectionToken &&
            !isCurrentScanRefreshSelection(scanRefreshSelectionToken))
        ) {
          return;
        }
      } finally {
        if (
          requestGeneration === mediaPageGeneration.current &&
          (!scanRefreshSelectionToken ||
            isCurrentScanRefreshSelection(scanRefreshSelectionToken))
        ) {
          setLoading(false);
        }
      }
    },
    [
      client,
      isCurrentScanRefreshSelection,
      loadMediaPage,
      loadMediaWindow,
      retireStaleMediaPageRequests
    ]
  );

  const recoverRemovedFolder = useCallback(async (
    token: ScanRefreshSelectionToken, removedId: number, rootFolderId: number
  ) => {
    const missing = new Set<number>();
    let folderId = removedId;
    while (isCurrentScanRefreshSelection(token)) {
      missing.add(folderId);
      const parent = Object.entries(folderChildrenByParentRef.current)
        .find(([, items]) => items.some((item) => item.id === folderId));
      folderId = parent && !missing.has(Number(parent[0])) ? Number(parent[0]) : rootFolderId;
      folderAncestorPathCacheRef.current.clear();
      warmedAncestorFolderIdsRef.current.clear();
      try {
        await loadFolderChildren(folderId, { force: true, retainCount: folderChildrenByParentRef.current[folderId]?.length });
        if (folderId !== rootFolderId && isCurrentScanRefreshSelection(token)) {
          await revealFolderPath(folderId, { refreshCounts: true });
        }
        break;
      } catch (cause) {
        if (folderId === rootFolderId || !(cause instanceof CoreApiError && cause.status === 404)) throw cause;
      }
    }
    if (!isCurrentScanRefreshSelection(token)) return;
    prepareNavigationMediaReloadRef.current?.();
    selectedFolderIdRef.current = folderId;
    selectFolder(folderId);
    setExpandedFolderIds((current) => new Set([...current].filter((id) => !missing.has(id))));
    commitFolderNavigationHistory((current) => {
      const pruned = pruneNavigationHistory(
        current,
        (entry) => entry.folderId === null || !missing.has(entry.folderId)
      );
      const active = pruned.index >= 0 ? pruned.entries[pruned.index] : undefined;
      if (active && active.rootId === token.rootId && active.folderId === folderId) {
        return pruned;
      }
      const fallback = buildNavigationHistoryEntry({
        rootId: token.rootId,
        folderId,
        selectedMediaId: null,
        previewOpen: false
      });
      if (pruned.entries.length === 0) {
        return { entries: [fallback], index: 0 };
      }
      const entries = [...pruned.entries];
      const insertAt = Math.min(Math.max(0, pruned.index + 1), entries.length);
      entries.splice(insertAt, 0, fallback);
      return { entries, index: insertAt };
    });
    await reloadCurrentMedia({ rootId: token.rootId, folderId, setLoadingState: true, selectFirst: false });
  }, [
    buildNavigationHistoryEntry,
    commitFolderNavigationHistory,
    isCurrentScanRefreshSelection,
    loadFolderChildren,
    reloadCurrentMedia,
    revealFolderPath
  ]);

  const refreshCurrentScanView = useCallback(async () => {
    const reportingAttempt = createReportingAttempt();
    let failureTarget = `root:${selectedRootIdRef.current ?? "active"}`;
    try {
      const selectionToken = createScanRefreshSelectionToken();
      if (!selectionToken || !isCurrentScanRefreshSelection(selectionToken)) {
        return;
      }
      failureTarget = `root:${selectionToken.rootId}`;

      // Refresh only the roots LIST (status/lastScanAt) — do NOT re-select, or a
      // refresh that started before a folder click would snap the selection and
      // tree expansion back to the previously-selected folder.
      const refreshedRoots = await refreshRootsList();
      if (!isCurrentScanRefreshSelection(selectionToken)) {
        return;
      }
      const root = refreshedRoots.find((item) => item.id === selectionToken.rootId) ?? null;
      const resolvedFolderId = selectionToken.folderId ?? root?.rootFolderId ?? null;
      // A filesystem change can start a subtree task while the task poller is idle.
      if (!tasksRef.current.some(isTaskActive)) {
        void loadTasksSafely("task-sync", "library", "scan-task-load-failed");
      }
      if (selectionToken.folderId !== null || resolvedFolderId !== null) {
        const folderId = selectionToken.folderId ?? resolvedFolderId;
        if (folderId === null) {
          return;
        }
        failureTarget = `folder:${folderId}`;
        try {
          const existingCount = folderChildrenByParentRef.current[folderId]?.length;
          await loadFolderChildren(folderId, {
            force: true,
            retainCount: existingCount !== undefined ? Math.min(existingCount, 2000) : undefined
          });
          if (isCurrentScanRefreshSelection(selectionToken) && root?.rootFolderId && folderId !== root.rootFolderId
            && !tasksRef.current.some((task) => task.rootId === root.id && isTaskActive(task) && task.kind === "root_scan")
            && !folderChildrenByParentRef.current[root.rootFolderId]?.some((item) => item.id === folderId)) {
            await revealFolderPath(folderId, { refreshCounts: true });
          }
        } catch (cause) {
          if (!root?.rootFolderId || folderId === root.rootFolderId
            || !(cause instanceof CoreApiError && cause.status === 404)) throw cause;
          await recoverRemovedFolder(selectionToken, folderId, root.rootFolderId);
          return;
        }
        if (!isCurrentScanRefreshSelection(selectionToken)) {
          return;
        }
        if (
          root?.rootFolderId &&
          root.rootFolderId !== folderId &&
          expandedFolderIdsRef.current.has(root.rootFolderId)
        ) {
          const rootExistingCount = folderChildrenByParentRef.current[root.rootFolderId]?.length;
          await loadFolderChildren(root.rootFolderId, {
            force: true,
            retainCount: rootExistingCount !== undefined ? Math.min(rootExistingCount, 2000) : undefined
          });
        }
        await reloadCurrentMedia({
          rootId: selectionToken.rootId,
          folderId: selectionToken.folderId ?? resolvedFolderId,
          scanRefreshSelectionToken: selectionToken,
          incremental: true
        });
        return;
      }

      await reloadCurrentMedia({
        rootId: selectionToken.rootId,
        folderId: null,
        scanRefreshSelectionToken: selectionToken,
        incremental: true
      });
    } catch (cause) {
      if (isAbortError(cause)) {
        return;
      }
      return reportLibraryErrorAndRethrow(
        reportingAttempt,
        {
          source: "scan-refresh",
          code: libraryErrorCode(cause, "refresh-failed"),
          target: failureTarget,
          message: errorMessage(cause)
        },
        cause
      );
    }
  }, [
    createScanRefreshSelectionToken,
    createReportingAttempt,
    isCurrentScanRefreshSelection,
    loadFolderChildren,
    loadTasksSafely,
    recoverRemovedFolder,
    refreshRootsList,
    revealFolderPath,
    reloadCurrentMedia
  ]);

  const refreshRootFoldersAfterExclusionChange = useCallback(
    (rootId: number) => {
      const targetRoot = rootsRef.current.find((item) => item.id === rootId) ?? null;
      const rootFolderId = targetRoot?.rootFolderId ?? null;
      const invalidatedIds = new Set<number>();
      if (rootFolderId !== null) invalidatedIds.add(rootFolderId);
      for (const [parentKey, children] of Object.entries(folderChildrenByParentRef.current)) {
        const parentId = Number(parentKey);
        if (parentId === rootFolderId || children.some((child) => child.rootId === rootId)) {
          invalidatedIds.add(parentId);
          for (const child of children) {
            invalidatedIds.add(child.id);
          }
        }
      }

      const parentsToReload = new Set<number>();
      if (rootFolderId !== null) parentsToReload.add(rootFolderId);
      if (selectedRootIdRef.current === rootId && selectedFolderIdRef.current !== null) {
        parentsToReload.add(selectedFolderIdRef.current);
      }
      for (const id of expandedFolderIdsRef.current) {
        if (invalidatedIds.has(id)) {
          parentsToReload.add(id);
        }
      }

      const nextDescendants: Record<number, FolderRecord[]> = {};
      for (const [parentKey, descendants] of Object.entries(folderDescendantsByParentRef.current)) {
        const parentId = Number(parentKey);
        if (invalidatedIds.has(parentId) || descendants.some((child) => child.rootId === rootId)) {
          invalidatedIds.add(parentId);
        } else {
          nextDescendants[parentId] = descendants;
        }
      }
      folderDescendantsByParentRef.current = nextDescendants;
      setFolderDescendantsByParent(nextDescendants);

      for (const id of invalidatedIds) {
        folderChildrenLoadedRef.current.delete(id);
        folderDetailsCacheRef.current.delete(id);
        folderDetailsFetchedAtRef.current.delete(id);
        folderAncestorPathCacheRef.current.delete(id);
        warmedAncestorFolderIdsRef.current.delete(id);
      }
      setFolderChildNextCursorByParent((current) => {
        const next = { ...current };
        for (const id of invalidatedIds) delete next[id];
        return next;
      });
      setFolderDetailsRefreshVersion((value) => value + 1);

      for (const parentId of parentsToReload) {
        void loadFolderChildren(parentId, {
          force: true,
          retainCount: folderChildrenByParentRef.current[parentId]?.length
        }).catch(() => undefined);
      }
      void refreshRootsList().catch(() => undefined);
      if (selectedRootIdRef.current === rootId) {
        const targetFolderId = selectedFolderIdRef.current ?? rootFolderId;
        void reloadCurrentMedia({
          rootId,
          folderId: targetFolderId,
          incremental: false
        }).catch(() => undefined);
      }
    },
    [loadFolderChildren, refreshRootsList, reloadCurrentMedia]
  );

  const loadLibrary = useCallback(async (scope?: LibrarySelectionScope) => {
    if (scope?.signal?.aborted) return;
    if (!libraryAdmissionRef.current?.library) {
      if (libraryAdmissionRef.current) setLoading(false);
      return;
    }
    const reportingAttempt = createReportingAttempt();
    const navVersionAtStart = navigationVersionRef.current;
    const requestGeneration = ++mediaPageGeneration.current;
    retireStaleMediaPageRequests();
    abortStaleFolderRequests();
    inFlightMediaPageKeys.current.clear();
    loadedMediaPageKeys.current.clear();
    setLoading(true);
    try {
      const result = await loadRoots(scope);
      if (
        scope?.signal?.aborted ||
        requestGeneration !== mediaPageGeneration.current ||
        navigationVersionRef.current !== navVersionAtStart
      ) {
        return;
      }
      const root =
        result.roots.find((item) => item.id === selectedRootIdRef.current) ?? result.selectedRoot;
      const folderId = result.selectedFolderId ?? root?.rootFolderId ?? null;
      const includeDescendants = showChildFolderContentsRef.current;

      // Load the folder tree structure BEFORE tasks so the sidebar appears
      // immediately; tasks (scan progress) are not needed to render it and
      // GET /api/tasks can be slow mid-scan.
      if (folderId) {
        setExpandedFolderIds((current) => new Set(current).add(folderId));
        await loadFolderChildren(folderId, {
          force: Boolean(scope?.signal),
          signal: scope?.signal
        });
        if (
          scope?.signal?.aborted ||
          requestGeneration !== mediaPageGeneration.current ||
          navigationVersionRef.current !== navVersionAtStart
        ) {
          return;
        }
      } else {
        setFolderChildrenByParent({});
        setFolderDescendantsByParent({});
        setFolderChildNextCursorByParent({});
      }
      if (!scope?.signal?.aborted) {
        void loadTasksSafely("task-sync", "library", "library-task-load-failed");
      }

      if (root) {
        const folderFilter = folderId !== null && folderId !== undefined ? folderId : undefined;
        const emptySlots = new Map<number, MediaRecord>();
        mediaSlotsRef.current = emptySlots;
        loadedMediaRangesRef.current = [];
        mediaTotalCountRef.current = 0;
        setMedia([]);
        setMediaSlots(emptySlots);
        setMediaTotalCount(0);
        setLoadedMediaRanges([]);
        mediaCursorByStartIndexRef.current.clear();
        setMediaNextCursor(null);
        await loadMediaWindow({
          rootId: root.id,
          folderId: folderFilter,
          includeDescendants,
          offset: 0,
          limit: INITIAL_MEDIA_WINDOW_LIMIT,
          requestGeneration,
          selectFirst: scope?.selectFirst ?? (folderId === null),
          signal: scope?.signal
        });
      } else {
        setMedia([]);
        setMediaSlots(new Map());
        setMediaTotalCount(0);
        setLoadedMediaRanges([]);
        mediaCursorByStartIndexRef.current.clear();
        setMediaNextCursor(null);
        selectMedia(null);
      }
    } catch (cause) {
      if (scope?.signal?.aborted || isAbortError(cause)) return;
      void reportLibraryFailure(
        cause,
        "library-load",
        "library",
        "load-failed",
        reportingAttempt
      );
    } finally {
      if (requestGeneration === mediaPageGeneration.current) setLoading(false);
    }
  }, [
    libraryAdmission,
    loadMediaWindow,
    abortStaleFolderRequests,
    createReportingAttempt,
    loadFolderChildren,
    loadRoots,
    loadTasksSafely,
    reportLibraryFailure,
    retireStaleMediaPageRequests
  ]);

  const locateMedia = useCallback(async (
    request: MediaFocusRequest,
    locateOptions: { signal?: AbortSignal } = {}
  ): Promise<boolean> => {
    if (options.activeLibraryId && request.libraryId !== options.activeLibraryId) return false;
    const signal = locateOptions.signal ?? new AbortController().signal;
    if (signal.aborted) return false;
    try {
      const sort = searchStateRef.current.sort;
      const includeDescendants = showChildFolderContentsRef.current;
      return await runCancellableMediaFocusLocate({
        resolveTarget: async () => {
          const target = await client.getMedia(request.fileId);
          return target.id === request.fileId &&
            target.rootId === request.rootId &&
            target.folderId === request.folderId;
        },
        resolvePosition: async () => {
          const { index } = await client.getMediaPosition(request.fileId, {
            rootId: request.rootId,
            folderId: request.folderId,
            includeDescendants,
            sort
          });
          return index;
        },
        resetFilters: () => {
          if (searchActiveRef.current) skipNextFilterReloadRef.current = true;
          const nextSearchState: SearchState = {
            q: "",
            minRating: undefined,
            favorite: undefined,
            tagIds: [],
            sort: searchStateRef.current.sort
          };
          searchStateRef.current = nextSearchState;
          debouncedQRef.current = "";
          searchActiveRef.current = false;
          setSearchState(nextSearchState);
          setDebouncedQ("");
        },
        loadLibrary: () => loadLibrary({
          rootId: request.rootId,
          folderId: request.folderId,
          selectFirst: false,
          signal
        }),
        revealFolderPath: async () =>
          (await revealFolderPath(request.folderId, { force: true, signal })).length > 0,
        loadMediaWindow: async (index) => {
          const windowStart = Math.max(
            0,
            index - Math.floor(INITIAL_MEDIA_WINDOW_LIMIT / 2)
          );
          await loadMediaWindow({
            rootId: request.rootId,
            folderId: request.folderId,
            includeDescendants,
            offset: windowStart,
            limit: INITIAL_MEDIA_WINDOW_LIMIT,
            requestGeneration: mediaPageGeneration.current,
            signal
          });
        },
        selectMedia: () => {
          setSelectedFolderInfoState(null);
          selectedMediaIdRef.current = request.fileId;
          selectMedia(request.fileId);
          pushFolderNavigationEntry({
            rootId: request.rootId,
            folderId: request.folderId,
            showChildFolderContents: includeDescendants,
            search: emptyNavigationSearchState(searchStateRef.current.sort),
            selectedMediaId: request.fileId,
            previewOpen: previewOpenHistoryRef.current
          });
        }
      }, signal);
    } catch {
      return false;
    }
  }, [
    client,
    loadLibrary,
    loadMediaWindow,
    options.activeLibraryId,
    pushFolderNavigationEntry,
    revealFolderPath
  ]);

  useEffect(() => {
    let generation = 0;
    let controller: AbortController | null = null;
    const refresh = () => {
      const requestGeneration = ++generation;
      controller?.abort();
      controller = new AbortController();
      const reportingAttempt = createReportingAttempt();
      return client.getActiveLibrary({ signal: controller.signal }).then((snapshot) => {
        if (requestGeneration !== generation) return;
        const current = libraryAdmissionRef.current;
        if (current?.library?.libraryUuid === snapshot.library?.libraryUuid
            && current?.contextRevision === snapshot.contextRevision
            && current?.runtimeGeneration === snapshot.runtimeGeneration) return;
        libraryAdmissionRef.current = snapshot;
        setLibraryAdmission(snapshot);
      }).catch((cause: unknown) => {
        if (requestGeneration !== generation || isAbortError(cause)) return;
        setLoading(false);
        void reportLibraryFailure(cause, "library-load", "library", "context-load-failed", reportingAttempt);
      });
    };
    refreshLibraryAdmissionRef.current = refresh;
    void refresh();
    const unsubscribe = subscribeLibraryPhase((phase) => {
      if (phase === "loading-media" || phase === "ready") {
        if (phase === "loading-media") {
          libraryAdmissionRef.current = null;
          setLibraryAdmission(null);
        }
        void refresh();
      } else {
        generation += 1;
        controller?.abort();
        libraryAdmissionRef.current = null;
        setLibraryAdmission(null);
      }
    });
    return () => {
      generation += 1;
      controller?.abort();
      refreshLibraryAdmissionRef.current = null;
      unsubscribe();
    };
  }, [client, createReportingAttempt, reportLibraryFailure]);

  useEffect(() => {
    void loadLibrary();
  }, [loadLibrary]);

  useEffect(() => {
    const unsubscribe = subscribeLibraryPhase((phase) => {
      if (phase === "starting-core") {
        // An active Library context change has BEGUN. Tear the old
        // library's view down immediately — before the next context is admitted
        // — so no stale content lingers and no old-library thumbnail can bleed
        // into the new library (which reuses the same fileId integers). Bumping
        // the media-cache epoch invalidates every thumbnail/preview cache + any
        // still-in-flight (unabortable) thumbnail fetch in one shot.
        libraryRequestGenerationRef.current += 1;
        pendingExclusionScanTasksRef.current.clear();
        setSwitching(true);
        resetMediaCachesForLibrarySwitch();
        seenThumbnailPersistControllerRef.current?.abort();
        seenThumbnailPersistIdsRef.current.clear();
        persistedThumbnailSignaturesRef.current.clear();
        failedThumbnailRetrySignaturesRef.current.clear();
        thumbnailScopeRecencyRef.current.clear();
        thumbnailStateSignaturesByMediaIdRef.current = {};
        setThumbnailStatesByMediaId({});
        abortAllMediaPageRequests();
        prepareNavigationMediaReloadRef.current?.();
        navigationPendingCommitRef.current = false;
        setMedia([]);
        selectMedia(null);
        // A forgotten active Library can settle with no replacement. No media
        // load then runs, so its totals and virtual slots must retire here too.
        const emptySlots = new Map<number, MediaRecord>();
        mediaSlotsRef.current = emptySlots;
        loadedMediaRangesRef.current = [];
        mediaTotalCountRef.current = 0;
        setMediaTotalCount(0);
        setMediaSlots(emptySlots);
        setLoadedMediaRanges([]);
        setMediaNextCursor(null);
        mediaCursorByStartIndexRef.current.clear();
        loadedMediaPageKeys.current.clear();
        selectedRootIdRef.current = null;
        selectedFolderIdRef.current = null;
        selectedMediaIdRef.current = null;
        navigationVersionRef.current += 1;
        previewOpenHistoryRef.current = false;
        const emptyHistory = createEmptyNavigationHistory();
        folderNavigationHistoryRef.current = emptyHistory;
        setFolderNavigationHistory(emptyHistory);
        selectRoot(null);
        selectFolder(null);
        replaceRoots([]);
        userMetadataCacheRef.current.clear();
        mediaDetailsCacheRef.current.clear();
        folderDetailsCacheRef.current.clear();
        folderDetailsFetchedAtRef.current.clear();
        setSelectedFolderDetails(null);
        setSelectedMediaDetails(null);
        return;
      }
      if (phase === "opening-library") {
        // Still mid-teardown (new Core opening) — keep the switch state so the
        // sidebars stay clean.
        setSwitching(true);
        return;
      }
      if (phase === "loading-media") {
        libraryRequestGenerationRef.current += 1;
        pendingExclusionScanTasksRef.current.clear();
        setSwitching(false);
        activeLibraryContextRef.current = null;
        thumbnailCacheStatsControllerRef.current?.abort();
        thumbnailCacheStatsControllerRef.current = null;
        setThumbnailCacheStatsSnapshot(null);
        setThumbnailCacheStatsLoading(false);
        // Admission loads the new catalog. Replaying the startup snapshot on a
        // data callback change would overwrite a folder selected during launch.
        loadTasksRequestRef.current = null;
        return;
      }
      // "ready" or an error phase: the switch settled — clear the switch state so
      // empty-state placeholders show normally again for a genuinely empty library.
      setSwitching(false);
    });
    return unsubscribe;
  }, [abortAllMediaPageRequests, replaceRoots]);

  useEffect(() => {
    seenThumbnailPersistActiveRef.current = true;
    return () => {
      if (thumbnailPriorityScopeSyncTimerRef.current !== null) {
        window.clearTimeout(thumbnailPriorityScopeSyncTimerRef.current);
        thumbnailPriorityScopeSyncTimerRef.current = null;
      }
      thumbnailPriorityScopeSyncTrailingPendingRef.current = false;
      thumbnailPriorityScopeMicrotaskQueuedRef.current = false;
      seenThumbnailPersistActiveRef.current = false;
      seenThumbnailPersistIdsRef.current.clear();
      if (seenThumbnailPersistFlushTimerRef.current !== null) {
        window.clearTimeout(seenThumbnailPersistFlushTimerRef.current);
        seenThumbnailPersistFlushTimerRef.current = null;
      }
      seenThumbnailPersistControllerRef.current?.abort();
      seenThumbnailPersistControllerRef.current = null;
      abortAllControllers(mediaPageControllersRef.current);
      for (const controller of searchMediaPageControllersRef.current) {
        controller.abort();
      }
      searchMediaPageControllersRef.current.clear();
      for (const controller of retiredMediaPageControllersRef.current) {
        controller.abort();
      }
      retiredMediaPageControllersRef.current.clear();
      abortAllControllers(folderChildControllersRef.current);
      abortAllControllers(folderDescendantControllersRef.current);
      abortAllControllers(folderAncestorControllersRef.current);
      abortAllControllers(recursiveFolderExpandControllersRef.current);
      abortAllControllers(thumbnailStateControllersRef.current);
      interactiveFolderScanControllerRef.current?.abort();
      thumbnailPriorityScopeSyncControllerRef.current?.abort();
      thumbnailCacheStatsControllerRef.current?.abort();
      thumbnailCacheActionControllerRef.current?.abort();
      if (thumbnailCacheAutoRefreshTimerRef.current !== null) {
        window.clearTimeout(thumbnailCacheAutoRefreshTimerRef.current);
        thumbnailCacheAutoRefreshTimerRef.current = null;
      }
    };
  }, []);

  // Debounce the search query input
  useEffect(() => {
    if (searchState.q === debouncedQ) {
      return;
    }
    const handle = window.setTimeout(() => {
      debouncedQRef.current = searchState.q;
      setDebouncedQ(searchState.q);
      if (!restoringHistoryRef.current && selectedRootIdRef.current !== null) {
        pushFolderNavigationEntry({
          rootId: selectedRootIdRef.current,
          folderId: selectedFolderIdRef.current,
          search: { ...searchStateRef.current, q: searchState.q },
          selectedMediaId: selectedMediaIdRef.current,
          previewOpen: previewOpenHistoryRef.current
        });
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(handle);
  }, [searchState.q, debouncedQ, pushFolderNavigationEntry]);

  useEffect(() => {
    storeShowChildFolderContents(showChildFolderContents);
  }, [showChildFolderContents]);

  useEffect(() => {
    const syncShowChildFolderContents = () => {
      const next = readStoredShowChildFolderContents();
      if (next === showChildFolderContentsRef.current) return;
      showChildFolderContentsRef.current = next;
      setShowChildFolderContents(next);
      if (selectedRootIdRef.current !== null) {
        prepareNavigationMediaReloadRef.current?.({ preserveFolders: true });
        void reloadCurrentMedia({
          rootId: selectedRootIdRef.current,
          folderId: selectedFolderIdRef.current,
          includeDescendants: next,
          setLoadingState: true,
          selectFirst: false
        }).catch(() => undefined);
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== SHOW_SUBFOLDER_CONTENTS_STORAGE_KEY) return;
      syncShowChildFolderContents();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(SHOW_SUBFOLDER_CONTENTS_CHANGED_EVENT, syncShowChildFolderContents);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(SHOW_SUBFOLDER_CONTENTS_CHANGED_EVENT, syncShowChildFolderContents);
    };
  }, [reloadCurrentMedia]);

  // Reload media when filters/sort/debounced-q change
  useEffect(() => {
    if (skipNextFilterReloadRef.current) {
      skipNextFilterReloadRef.current = false;
      return;
    }
    if (!libraryAdmissionRef.current?.library || selectedRootIdRef.current === null) return;
    const attempt = createReportingAttempt();
    setSelectedFolderInfoState(null);
    void reloadCurrentMedia({ setLoadingState: true }).catch(cause => {
      if (!isAbortError(cause)) void reportLibraryFailure(cause, "library-load", "search", "load-failed", attempt);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    debouncedQ,
    searchState.extensions?.join(","),
    searchState.excludedExtensions?.join("\0"),
    searchState.excludedFileTerms?.join("\0"),
    searchState.excludedFolderTerms?.join("\0"),
    searchState.minBytes,
    searchState.maxBytes,
    searchState.modifiedSince,
    searchState.unrated,
    searchState.untagged,
    searchState.fileGroups?.join(","),
    searchState.minRating,
    searchState.favorite,
    searchState.sort,
    searchState.tagIds.join(",")
  ]);

  // Reload tags for each active context, including reactivation of the same Library.
  useEffect(() => {
    if (!libraryAdmission?.library) {
      setTags([]);
      return;
    }
    let cancelled = false;
    const reportingAttempt = createReportingAttempt();
    void client
      .listTags()
      .then((response) => {
        if (!cancelled) {
          setTags(response.items);
        }
      })
      .catch((cause) => {
        if (!cancelled) {
          void reportLibraryFailure(
            cause,
            "tag-load",
            "library",
            "list-failed",
            reportingAttempt
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, createReportingAttempt, libraryAdmission, reportLibraryFailure]);

  // Load user metadata for the currently selected media item.
  useEffect(() => {
    if (selectedMediaId === null) {
      setSelectedMetadata(null);
      return;
    }
    const cached = userMetadataCacheRef.current.get(selectedMediaId);
    if (cached) {
      setSelectedMetadata(cached);
    }
    let cancelled = false;
    const reportingAttempt = createReportingAttempt();
    const requestGeneration = metadataEditGenerationRef.current;
    const requestMediaId = selectedMediaId;
    void client
      .getUserMetadata(selectedMediaId)
      .then((record) => {
        if (
          !cancelled &&
          selectedMediaIdRef.current === requestMediaId &&
          metadataEditGenerationRef.current === requestGeneration
        ) {
          userMetadataCacheRef.current.set(requestMediaId, record);
          setSelectedMetadata(record);
        }
      })
      .catch((cause) => {
        if (!cancelled) {
          reportLibraryFailure(
            cause,
            "metadata-load",
            `file:${selectedMediaId}`,
            "load-failed",
            reportingAttempt
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, createReportingAttempt, reportLibraryFailure, selectedMediaId]);

  // Load details and editable metadata for the currently inspected folder.
  useEffect(() => {
    if (inspectedFolderId === null || !libraryAdmissionRef.current?.library) {
      setSelectedFolderDetails(null);
      return;
    }
    const cached = folderDetailsCacheRef.current.get(inspectedFolderId) ?? null;
    if (cached) {
      setSelectedFolderDetails(cached);
      const stamp = folderDetailsFetchedAtRef.current.get(inspectedFolderId);
      if (
        stamp &&
        stamp.refreshVersion === folderDetailsRefreshVersion &&
        Date.now() - stamp.fetchedAt < FOLDER_DETAILS_FRESH_TTL_MS
      ) {
        return;
      }
    }
    let cancelled = false;
    const controller = new AbortController();
    const requestFolderId = inspectedFolderId;
    const requestEditGen = folderMetadataEditGenerationRef.current;
    const requestLibGen = libraryRequestGenerationRef.current;
    void client
      .getFolderDetails(requestFolderId, controller.signal)
      .then((details) => {
        if (
          cancelled ||
          requestLibGen !== libraryRequestGenerationRef.current ||
          !details ||
          typeof details.folderId !== "number" ||
          details.folderId !== requestFolderId ||
          !details.metadata ||
          typeof details.metadata !== "object"
        ) {
          return;
        }
        const currentCached = folderDetailsCacheRef.current.get(requestFolderId);
        const merged: FolderDetailsResponse =
          requestEditGen !== folderMetadataEditGenerationRef.current && currentCached
            ? { ...details, metadata: currentCached.metadata }
            : details;
        folderDetailsCacheRef.current.set(requestFolderId, merged);
        folderDetailsFetchedAtRef.current.set(requestFolderId, {
          fetchedAt: Date.now(),
          refreshVersion: folderDetailsRefreshVersion
        });
        if (inspectedFolderIdRef.current === requestFolderId) {
          setSelectedFolderDetails(merged);
        }
      })
      .catch((cause) => {
        if (cancelled || isAbortError(cause)) return;
        if (cause instanceof CoreApiError && cause.status === 404) {
          folderDetailsCacheRef.current.delete(requestFolderId);
          folderDetailsFetchedAtRef.current.delete(requestFolderId);
          if (inspectedFolderIdRef.current === requestFolderId) {
            setSelectedFolderDetails(null);
          }
        }
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, folderDetailsRefreshVersion, inspectedFolderId, libraryAdmission]);

  const mediaListRef = useRef(media);
  mediaListRef.current = media;
  const mediaSlotsMapRef = useRef(mediaSlots);
  mediaSlotsMapRef.current = mediaSlots;

  // Load extended creation timestamp and image EXIF summary for the inspected file.
  useEffect(() => {
    if (selectedMediaId === null || !libraryAdmissionRef.current?.library) {
      setSelectedMediaDetails(null);
      return;
    }
    const cached = mediaDetailsCacheRef.current.get(selectedMediaId) ?? null;
    if (cached) {
      setSelectedMediaDetails(cached);
    }
    let cancelled = false;
    const controller = new AbortController();
    const requestMediaId = selectedMediaId;
    const requestLibGen = libraryRequestGenerationRef.current;
    void client
      .getMediaDetails(requestMediaId, controller.signal)
      .then((details) => {
        if (
          cancelled ||
          requestLibGen !== libraryRequestGenerationRef.current ||
          !details ||
          typeof details.fileId !== "number" ||
          details.fileId !== requestMediaId
        ) {
          return;
        }
        mediaDetailsCacheRef.current.delete(requestMediaId);
        mediaDetailsCacheRef.current.set(requestMediaId, details);
        while (mediaDetailsCacheRef.current.size > 64) {
          const oldestKey = mediaDetailsCacheRef.current.keys().next().value;
          if (oldestKey === undefined) break;
          mediaDetailsCacheRef.current.delete(oldestKey);
        }
        if (selectedMediaIdRef.current === requestMediaId) {
          setSelectedMediaDetails(details);
        }
      })
      .catch((cause) => {
        if (cancelled || isAbortError(cause)) return;
        if (cause instanceof CoreApiError && cause.status === 404) {
          mediaDetailsCacheRef.current.delete(requestMediaId);
          if (selectedMediaIdRef.current === requestMediaId) {
            setSelectedMediaDetails(null);
          }
        }
      });

    // Prefetch adjacent items so keyboard navigation resolves details & metadata on frame 0.
    const neighborIds: number[] = [];
    const currentMediaList = mediaListRef.current;
    const linearIndex = currentMediaList.findIndex((item) => item.id === requestMediaId);
    if (linearIndex >= 0) {
      if (linearIndex > 0) neighborIds.push(currentMediaList[linearIndex - 1].id);
      if (linearIndex + 1 < currentMediaList.length) {
        neighborIds.push(currentMediaList[linearIndex + 1].id);
      }
    } else if (mediaSlotsMapRef.current.size > 0) {
      for (const [slotIndex, slotItem] of mediaSlotsMapRef.current) {
        if (slotItem.id === requestMediaId) {
          const prev = mediaSlotsMapRef.current.get(slotIndex - 1);
          const next = mediaSlotsMapRef.current.get(slotIndex + 1);
          if (prev) neighborIds.push(prev.id);
          if (next) neighborIds.push(next.id);
          break;
        }
      }
    }
    for (const neighborId of neighborIds) {
      if (!mediaDetailsCacheRef.current.has(neighborId)) {
        void client
          .getMediaDetails(neighborId, controller.signal)
          .then((details) => {
            if (
              cancelled ||
              requestLibGen !== libraryRequestGenerationRef.current ||
              !details ||
              typeof details.fileId !== "number" ||
              details.fileId !== neighborId
            ) {
              return;
            }
            mediaDetailsCacheRef.current.delete(neighborId);
            mediaDetailsCacheRef.current.set(neighborId, details);
            while (mediaDetailsCacheRef.current.size > 64) {
              const oldestKey = mediaDetailsCacheRef.current.keys().next().value;
              if (oldestKey === undefined) break;
              mediaDetailsCacheRef.current.delete(oldestKey);
            }
          })
          .catch(() => undefined);
      }
      if (!userMetadataCacheRef.current.has(neighborId)) {
        void client
          .getUserMetadata(neighborId)
          .then((record) => {
            if (
              cancelled ||
              requestLibGen !== libraryRequestGenerationRef.current ||
              userMetadataCacheRef.current.has(neighborId)
            ) {
              return;
            }
            userMetadataCacheRef.current.set(neighborId, record);
          })
          .catch(() => undefined);
      }
    }
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, libraryAdmission, selectedMediaId]);

  useEffect(() => {
    if (!selectedMedia) {
      abortThumbnailStateControllersForPriority("selected");
      scheduleThumbnailPriorityScopeSync("selected", []);
      return;
    }
    requestThumbnailStates([selectedMedia.id], "selected");
  }, [
    requestThumbnailStates,
    abortThumbnailStateControllersForPriority,
    scheduleThumbnailPriorityScopeSync,
    selectedMedia,
    selectedMediaThumbnailRequestKey
  ]);

  useEffect(() => {
    if (!selectedMedia || !shouldRepollThumbnailState(selectedMedia, selectedThumbnail)) {
      return;
    }

    let timer: number | null = null;
    let attempt = 0;
    const scheduleNext = () => {
      const delay = Math.min(2000, SELECTED_THUMBNAIL_REPOLL_MS * Math.pow(1.6, Math.min(attempt, 4)));
      timer = window.setTimeout(() => {
        attempt += 1;
        if (!document.hidden) {
          requestThumbnailStates([selectedMedia.id], "selected");
        }
        scheduleNext();
      }, delay);
    };
    scheduleNext();
    return () => {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    };
  }, [
    requestThumbnailStates,
    selectedMedia,
    selectedMediaThumbnailRequestKey,
    selectedThumbnail?.state,
    selectedThumbnail?.updatedAt
  ]);

  const thumbnailCacheFailedCountRef = useRef<number | null>(null);
  thumbnailCacheFailedCountRef.current = thumbnailCacheStatsSnapshot?.stats.failedCount ?? null;

  useEffect(() => {
    if (sessionOnlyThumbnails || !options.persistentThumbnailCacheAutoRefresh || scanActiveRootTask) {
      if (thumbnailCacheAutoRefreshTimerRef.current !== null) {
        window.clearTimeout(thumbnailCacheAutoRefreshTimerRef.current);
        thumbnailCacheAutoRefreshTimerRef.current = null;
      }
      lastThumbnailCacheAutoRefreshScopeKeyRef.current = null;
      autoRefreshThumbnailsControllerRef.current?.abort();
      autoRefreshThumbnailsControllerRef.current = null;
      autoRetryFailedThumbnailsControllerRef.current?.abort();
      autoRetryFailedThumbnailsControllerRef.current = null;
      return;
    }

    const scope = currentThumbnailCacheScope();
    if (!scope || scope.folderId === undefined) {
      return;
    }

    const scopeKey = `${scope.rootId}:${scope.folderId}:${scope.includeDescendants ? "tree" : "folder"}`;
    if (lastThumbnailCacheAutoRefreshScopeKeyRef.current === scopeKey) {
      return;
    }
    if (thumbnailCacheAutoRefreshTimerRef.current !== null) {
      window.clearTimeout(thumbnailCacheAutoRefreshTimerRef.current);
      thumbnailCacheAutoRefreshTimerRef.current = null;
    }

    let cancelled = false;
    thumbnailCacheAutoRefreshTimerRef.current = window.setTimeout(() => {
      if (cancelled) {
        return;
      }
      lastThumbnailCacheAutoRefreshScopeKeyRef.current = scopeKey;
      autoRefreshThumbnailsControllerRef.current?.abort();
      const autoRefreshController = new AbortController();
      autoRefreshThumbnailsControllerRef.current = autoRefreshController;
      const enqueueReportingAttempt = createReportingAttempt();
      void runThumbnailCacheEnqueueBatches(
        client,
        scope,
        "staleOrMissing",
        autoRefreshController.signal,
        yieldToBrowser
      )
        .then(() => {
          if (autoRefreshController.signal.aborted) {
            return;
          }
          // Refresh real whole-library stats (the enqueue response no longer
          // carries whole-scope stats — that query blocked the writer).
          void refreshThumbnailCacheStats({ requestPriority: "background" });

          // Chain retryFailedAndStale after staleOrMissing finishes so the two
          // write loops never contend for DbWriter concurrently. Skip when the
          // library is known to have zero failed thumbnails.
          if (thumbnailCacheFailedCountRef.current === 0) {
            return;
          }
          autoRetryFailedThumbnailsControllerRef.current?.abort();
          const retryController = new AbortController();
          autoRetryFailedThumbnailsControllerRef.current = retryController;
          const retryReportingAttempt = createReportingAttempt();
          void runThumbnailCacheEnqueueBatches(
            client,
            scope,
            "retryFailedAndStale",
            retryController.signal,
            yieldToBrowser
          )
            .then(() => {
              if (retryController.signal.aborted) {
                return;
              }
              thumbnailPriorityScopeSyncKeyRef.current = null;
              const syncReportingAttempt = createReportingAttempt();
              void flushThumbnailPriorityScopeSync().catch((cause) => {
                if (!isAbortError(cause)) {
                  reportLibraryFailure(
                    cause,
                    "thumbnail-priority",
                    scopeKey,
                    "retry-sync-failed",
                    syncReportingAttempt
                  );
                }
              });
            })
            .catch((cause) => {
              if (!isAbortError(cause)) {
                reportLibraryFailure(
                  cause,
                  "thumbnail-cache",
                  scopeKey,
                  "auto-retry-failed",
                  retryReportingAttempt
                );
              }
            })
            .finally(() => {
              if (autoRetryFailedThumbnailsControllerRef.current === retryController) {
                autoRetryFailedThumbnailsControllerRef.current = null;
              }
            });
        })
        .catch((cause) => {
          if (!isAbortError(cause)) {
            reportLibraryFailure(
              cause,
              "thumbnail-cache",
              scopeKey,
              "auto-enqueue-failed",
              enqueueReportingAttempt
            );
          }
        })
        .finally(() => {
          if (autoRefreshThumbnailsControllerRef.current === autoRefreshController) {
            autoRefreshThumbnailsControllerRef.current = null;
          }
        });
    }, INTERACTIVE_FOLDER_SCAN_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      if (thumbnailCacheAutoRefreshTimerRef.current !== null) {
        window.clearTimeout(thumbnailCacheAutoRefreshTimerRef.current);
        thumbnailCacheAutoRefreshTimerRef.current = null;
      }
      autoRefreshThumbnailsControllerRef.current?.abort();
      autoRefreshThumbnailsControllerRef.current = null;
      autoRetryFailedThumbnailsControllerRef.current?.abort();
      autoRetryFailedThumbnailsControllerRef.current = null;
    };
  }, [
    client,
    createReportingAttempt,
    currentThumbnailCacheScope,
    flushThumbnailPriorityScopeSync,
    options.persistentThumbnailCacheAutoRefresh,
    scanActiveRootTask,
    sessionOnlyThumbnails,
    reportLibraryFailure,
    refreshThumbnailCacheStats,
    selectedFolderId,
    selectedRootId,
    showChildFolderContents
  ]);

  const browseStatus = useBrowseStatus(client, {
    context: libraryAdmission?.contextRevision,
    rootId: selectedRootId,
    folderId: selectedFolderId ?? selectedRoot?.rootFolderId ?? null,
    recursive: showChildFolderContents,
    scanning: scanActiveRootTask || addingRoot
  }, async (status, previous) => {
    if (loading || scanRefreshInFlightRef.current) return false;
    const lostOrder = previous?.orderedInventory && !status.orderedInventory;
    if (
      !lostOrder &&
      scanActiveRootTask &&
      !status.counting &&
      status.orderedInventory &&
      status.fileCount != null &&
      status.fileCount === mediaTotalCountRef.current &&
      mediaTotalCountRef.current > 0
    ) {
      // A completed inventory can satisfy a deep jump before the root scan
      // catches up. Retry just the missing viewport when a batch commits.
      if (!searchActiveRef.current && hasInventoryOrder(searchStateRef.current.sort)) {
        const { start, end } = requestedMediaWindowRef.current;
        requestMediaWindow(start, end);
      }
      return true;
    }
    if (scanActiveRootTask && selectedRoot?.lastScanAt != null) {
      const minPassiveIntervalMs = searchActiveRef.current
        ? 8000
        : mediaTotalCountRef.current >= 1000
          ? 4000
          : 0;
      if (
        minPassiveIntervalMs > 0 &&
        performance.now() - lastPassiveScanRefreshAtRef.current < minPassiveIntervalMs
      ) {
        return false;
      }
    }
    scanRefreshInFlightRef.current = true;
    lastPassiveScanRefreshAtRef.current = performance.now();
    try {
      await refreshCurrentScanView();
      if (status.fileCount == null && !status.counting && tasksRef.current.some(isTaskActive)) {
        void loadTasksSafely("task-sync", "library", "scan-task-load-failed");
      }
      return true;
    } catch (cause) {
      void retryLibraryErrorReport(cause);
      throw cause;
    } finally {
      scanRefreshInFlightRef.current = false;
    }
  });

  const selectionCovered = folderScanCovered(browseStatus, scanActiveRootTask && selectedRoot?.lastScanAt == null);

  useEffect(() => {
    const folderId = selectedRoot?.rootFolderId;
    if (loading || folderId == null || selectedFolderId !== null || selectedFolderIdRef.current !== null) return;
    selectedFolderIdRef.current = folderId;
    selectFolder(folderId);
    setExpandedFolderIds((current) => new Set(current).add(folderId));
    if (!(folderId in folderChildrenByParentRef.current)) {
      void loadFolderChildren(folderId).catch(retryLibraryErrorReport);
    }
  }, [loadFolderChildren, loading, retryLibraryErrorReport, selectedRoot?.rootFolderId, selectedFolderId]);

  useEffect(() => {
    lastAutoInteractiveScanKeyRef.current = null;
    lastPassiveScanRefreshAtRef.current = 0;
  }, [options.activeLibraryId, selectedRootId, selectedFolderId]);

  useEffect(() => {
    interactiveFolderScanControllerRef.current?.abort();
    interactiveFolderScanControllerRef.current = null;
    if (selectedFolderId === null) {
      pendingInteractiveScanRequestRef.current = null;
      return;
    }

    // A redundant interactive scan would preempt the root and discard its inventory.
    if (selectedRoot?.rootFolderId === selectedFolderId || selectionCovered) {
      pendingInteractiveScanRequestRef.current = null;
      return;
    }

    // For an already-scanned root, wait for browseStatus to confirm coverage
    // and never queue an interactive subfolder scan while a root_scan is active.
    if (selectedRoot?.lastScanAt != null && (browseStatus === undefined || scanActiveRootTask)) {
      pendingInteractiveScanRequestRef.current = null;
      return;
    }

    const rootId = selectedRootIdRef.current;
    if (rootId === null) {
      pendingInteractiveScanRequestRef.current = null;
      return;
    }

    const autoScanKey = `${options.activeLibraryId ?? ""}:${rootId}:${selectedFolderId}`;
    if (lastAutoInteractiveScanKeyRef.current === autoScanKey) {
      pendingInteractiveScanRequestRef.current = null;
      return;
    }

    pendingInteractiveScanRequestRef.current = {
      rootId,
      folderId: selectedFolderId,
      knownTaskIds: new Set(
        tasksRef.current
          .filter(
            (task) =>
              task.kind === "interactive_folder_scan" &&
              task.rootId === rootId &&
              task.folderId === selectedFolderId
          )
          .map((task) => task.id)
      )
    };

    const reportingAttempt = createReportingAttempt();
    let cancelled = false;
    const controller = new AbortController();
    interactiveFolderScanControllerRef.current = controller;
    const timer = window.setTimeout(() => {
      if (
        cancelled ||
        selectedRootIdRef.current !== rootId ||
        selectedFolderIdRef.current !== selectedFolderId
      ) {
        return;
      }
      lastAutoInteractiveScanKeyRef.current = autoScanKey;
      void client
        .enqueueInteractiveFolderScan(selectedFolderId, { signal: controller.signal })
        .then(() => {
          if (!cancelled) void loadTasksSafely("task-sync", "library", "scan-task-load-failed");
        })
        .catch((cause) => {
          if (!cancelled && !isAbortError(cause)) {
            lastAutoInteractiveScanKeyRef.current = null;
            pendingInteractiveScanRequestRef.current = null;
            reportLibraryFailure(
              cause,
              "folder-scan",
              `folder:${selectedFolderId}`,
              "enqueue-failed",
              reportingAttempt
            );
          }
        });
    }, INTERACTIVE_FOLDER_SCAN_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
      if (interactiveFolderScanControllerRef.current === controller) {
        interactiveFolderScanControllerRef.current = null;
      }
    };
  }, [
    browseStatus,
    client,
    createReportingAttempt,
    loadTasksSafely,
    options.activeLibraryId,
    reportLibraryFailure,
    scanActiveRootTask,
    selectedFolderId,
    selectionCovered,
    selectedRoot?.lastScanAt,
    selectedRoot?.rootFolderId
  ]);

  const autoGenerateAllLatchedKeyRef = useRef<string | null>(null);
  const autoGenerateAllInFlightKeyRef = useRef<string | null>(null);
  const autoGenerateAllRetryTimerRef = useRef<number | null>(null);
  const [allPersistTriggerVersion, setAllPersistTriggerVersion] = useState(0);
  const scheduleAllPersistRetrigger = useCallback(() => {
    if (generationModeRef.current !== "allPersist") {
      return;
    }
    autoGenerateAllLatchedKeyRef.current = null;
    if (autoGenerateAllRetryTimerRef.current !== null) {
      window.clearTimeout(autoGenerateAllRetryTimerRef.current);
    }
    autoGenerateAllRetryTimerRef.current = window.setTimeout(() => {
      autoGenerateAllRetryTimerRef.current = null;
      setAllPersistTriggerVersion((value) => value + 1);
    }, 1500);
  }, []);

  useEffect(() => {
    return () => {
      if (autoGenerateAllRetryTimerRef.current !== null) {
        window.clearTimeout(autoGenerateAllRetryTimerRef.current);
        autoGenerateAllRetryTimerRef.current = null;
      }
    };
  }, []);

  const previousTaskStatusRef = useRef<Map<number, TaskRecord["status"]>>(new Map());
  useEffect(() => {
    const previous = previousTaskStatusRef.current;
    // Selected root's scan finishing reloads the whole library view; a NON-
    // selected (background) root scan finishing only needs a lightweight roots
    // refresh so its just-scanned sidebar entry (media count + rootFolderId,
    // hence expandability) stops showing the empty pre-scan placeholder.
    const { reloadLibrary: shouldReloadLibrary, refreshRootsList: shouldRefreshRootsList } =
      decideRootScanRefresh(tasks, previous, selectedRootId);
    let interactiveRefreshScope: { rootId: number; folderId: number | null } | null = null;
    const pendingInteractiveScan = pendingInteractiveScanRequestRef.current;
    for (const task of tasks) {
      const prior = previous.get(task.id);
      const transitionedToSucceeded =
        Boolean(prior) && prior !== task.status && task.status === "succeeded";
      if (
        pendingInteractiveScan &&
        task.kind === "interactive_folder_scan" &&
        task.rootId !== null &&
        task.status === "succeeded" &&
        task.rootId === pendingInteractiveScan.rootId &&
        task.folderId === pendingInteractiveScan.folderId
      ) {
        const firstObservedSucceeded =
          !prior && !pendingInteractiveScan.knownTaskIds.has(task.id);
        if (transitionedToSucceeded || firstObservedSucceeded) {
          interactiveRefreshScope = {
            rootId: task.rootId,
            folderId: task.folderId
          };
          pendingInteractiveScanRequestRef.current = null;
        }
      }
    }
    const completedExclusionRootIds = new Set<number>();
    if (pendingExclusionScanTasksRef.current.size > 0) {
      for (const [taskId, targetRootId] of Array.from(pendingExclusionScanTasksRef.current.entries())) {
        const task = tasks.find((item) => item.id === taskId);
        if (task?.status === "succeeded") {
          pendingExclusionScanTasksRef.current.delete(taskId);
          completedExclusionRootIds.add(targetRootId);
        } else if (task?.status === "failed" || task?.status === "cancelled") {
          pendingExclusionScanTasksRef.current.delete(taskId);
        }
      }
    }
    previousTaskStatusRef.current = new Map(tasks.map((task) => [task.id, task.status]));
    if (
      shouldReloadLibrary ||
      shouldRefreshRootsList ||
      interactiveRefreshScope ||
      completedExclusionRootIds.size > 0
    ) {
      void refreshThumbnailCacheStats({ requestPriority: "background" });
      scheduleAllPersistRetrigger();
    }
    for (const targetRootId of completedExclusionRootIds) {
      refreshRootFoldersAfterExclusionChange(targetRootId);
    }
    if (shouldReloadLibrary) {
      setFolderDetailsRefreshVersion((value) => value + 1);
      void refreshCurrentScanView().catch(retryLibraryErrorReport);
      return;
    }
    if (shouldRefreshRootsList) {
      const reportingAttempt = createReportingAttempt();
      void refreshRootsList().catch((cause) => {
        void reportLibraryFailure(
          cause,
          "root-load",
          "library",
          "refresh-failed",
          reportingAttempt
        );
      });
    }
    if (interactiveRefreshScope) {
      setFolderDetailsRefreshVersion((value) => value + 1);
      const reportingAttempt = createReportingAttempt();
      if (interactiveRefreshScope.folderId !== null) {
        void loadFolderChildren(interactiveRefreshScope.folderId, {
          force: true,
          retainCount: folderChildrenByParentRef.current[interactiveRefreshScope.folderId]?.length
        }).catch(retryLibraryErrorReport);
      }
      if (!shouldRefreshRootsList) {
        void refreshRootsList().catch((cause) => {
          void reportLibraryFailure(
            cause,
            "root-load",
            "library",
            "refresh-failed",
            reportingAttempt
          );
        });
      }
      void reloadCurrentMedia({
        rootId: interactiveRefreshScope.rootId,
        folderId: interactiveRefreshScope.folderId,
        incremental: true
      }).catch((cause) => {
        reportLibraryFailure(
          cause,
          "media-load",
          `folder:${interactiveRefreshScope.folderId ?? "root"}`,
          "scan-refresh-failed",
          reportingAttempt
        );
      });
    }
  }, [
    createReportingAttempt,
    loadFolderChildren,
    refreshCurrentScanView,
    refreshRootFoldersAfterExclusionChange,
    refreshThumbnailCacheStats,
    reloadCurrentMedia,
    reportLibraryFailure,
    refreshRootsList,
    retryLibraryErrorReport,
    scheduleAllPersistRetrigger,
    selectedFolderId,
    selectedRootId,
    tasks
  ]);

  useEffect(() => {
    if (!tasksActive) {
      return;
    }

    let cancelled = false;
    let timer: number | undefined;
    const schedule = (failures: number) => {
      if (cancelled) {
        return;
      }
      const delay = failures === 0 ? 2000 : Math.min(15_000, 2000 * 2 ** Math.min(failures, 3));
      timer = window.setTimeout(() => {
        timer = undefined;
        void loadTasksSafely("task-sync", "library", "poll-failed").then((result) => {
          if (cancelled) {
            return;
          }
          if (result === null && !loadTasksControllerRef.current?.signal.aborted) {
            const nextFailures = failures + 1;
            setTaskPollFailures(nextFailures);
            schedule(nextFailures);
          } else {
            schedule(0);
          }
        });
      }, delay);
    };
    schedule(taskPollFailures);
    return () => {
      cancelled = true;
      if (timer !== undefined) {
        window.clearTimeout(timer);
      }
    };
  }, [loadTasksSafely, tasksActive, taskPollFailures]);

  const usesBrowseInventory = !searchActive && hasInventoryOrder(searchState.sort);
  const scanRefreshInterval = scanRefreshIntervalMs(
    browseStatus,
    usesBrowseInventory && (browseStatus?.orderedInventory === true ||
      (showChildFolderContents && selectedRoot?.rootFolderId === selectedFolderId)),
    mediaTotalCount,
    {
      searchActive,
      hasCompletedInitialScan: selectedRoot?.lastScanAt != null
    }
  );

  useEffect(() => {
    if (!scanActiveRootTask || scanRefreshFailures >= 3 || scanRefreshInterval == null) {
      return;
    }

    const timer = window.setInterval(() => {
      if (scanRefreshInFlightRef.current) {
        return;
      }
      scanRefreshInFlightRef.current = true;
      void refreshCurrentScanView()
        .then(() => {
          setScanRefreshFailures(0);
        })
        .catch((cause) => {
          setScanRefreshFailures((failures) => failures + 1);
          void retryLibraryErrorReport(cause);
        })
        .finally(() => {
          scanRefreshInFlightRef.current = false;
        });
    }, scanRefreshInterval);
    return () => window.clearInterval(timer);
  }, [refreshCurrentScanView, scanActiveRootTask, scanRefreshFailures, scanRefreshInterval]);

  useEffect(() => {
    if (!scanActiveRootTask) {
      scanRefreshActiveRootIdRef.current = null;
      return;
    }

    if (scanRefreshActiveRootIdRef.current !== selectedRootId) {
      scanRefreshActiveRootIdRef.current = selectedRootId;
      setScanRefreshFailures(0);
    }
  }, [scanActiveRootTask, selectedRootId]);

  const refresh = useCallback(async () => {
    await refreshLibraryAdmissionRef.current?.();
    await loadLibrary();
  }, [loadLibrary]);

  const resolveItemPathSync = useCallback((target: PathTarget): string | null => {
    const root = rootsRef.current.find((row) => row.id === target.rootId);
    if (!root) return null;
    const loadedFolders = Object.values(folderChildrenByParentRef.current).flat();
    const direct = libraryItemPath(root, loadedFolders, target);
    if (direct) return direct;
    if (target.folderId !== null) {
      const cachedPath = folderAncestorPathCacheRef.current.get(target.folderId);
      if (cachedPath) {
        const fromCached = libraryItemPath(root, cachedPath, target);
        if (fromCached) return fromCached;
      }
      if (folderAncestorPathCacheRef.current.size > 0) {
        const combined = [...loadedFolders];
        for (const path of folderAncestorPathCacheRef.current.values()) {
          combined.push(...path);
        }
        return libraryItemPath(root, combined, target);
      }
    }
    return null;
  }, []);

  const warmFolderAncestors = useCallback(
    (rootId: number, folderId: number) => {
      const root = rootsRef.current.find((row) => row.id === rootId);
      if (!root || folderId === root.rootFolderId) return;
      if (warmedAncestorFolderIdsRef.current.has(folderId)) return;
      if (resolveItemPathSync({ rootId, folderId }) !== null) {
        warmedAncestorFolderIdsRef.current.add(folderId);
        return;
      }
      warmedAncestorFolderIdsRef.current.add(folderId);
      const generation = libraryRequestGenerationRef.current;
      void client
        .listFolderAncestors(folderId, { requestPriority: "resource" })
        .then(({ items }) => {
          if (generation !== libraryRequestGenerationRef.current) return;
          if (items.length > 0 && items[items.length - 1]?.id === folderId) {
            folderAncestorPathCacheRef.current.set(folderId, items);
          }
        })
        .catch(() => {
          warmedAncestorFolderIdsRef.current.delete(folderId);
        });
    },
    [client, resolveItemPathSync]
  );

  const expandFolder = useCallback(
    (folderId: number) => {
      if (expandedFolderIdsRef.current.has(folderId)) return;
      const reportingAttempt = createReportingAttempt();
      setExpandedFolderIds((current) => {
        if (current.has(folderId)) return current;
        const next = new Set(current);
        next.add(folderId);
        return next;
      });
      void loadFolderChildren(folderId).catch((cause) => {
        reportLibraryFailure(
          cause,
          "folder-load",
          `folder:${folderId}`,
          "expand-load-failed",
          reportingAttempt
        );
      });
    },
    [createReportingAttempt, loadFolderChildren, reportLibraryFailure]
  );

  const collapseFolderRecursive = useCallback((folderId: number) => {
    const controllers = recursiveFolderExpandControllersRef.current;
    const direct = controllers.get(folderId);
    if (direct) {
      direct.abort();
      controllers.delete(folderId);
    }
    // Cancel any broader ancestor recursive expansion that could re-expand this branch.
    for (const [rootId, controller] of Array.from(controllers.entries())) {
      const branch = folderChildrenByParentRef.current[rootId];
      if (rootId === folderId || branch !== undefined) {
        controller.abort();
        controllers.delete(rootId);
      }
    }
    setExpandedFolderIds((current) =>
      collapseFolderBranchExpandedIds(current, folderChildrenByParentRef.current, folderId)
    );
  }, []);

  const expandFolderRecursive = useCallback(
    async (folderId: number) => {
      const controllers = recursiveFolderExpandControllersRef.current;
      controllers.get(folderId)?.abort();
      const controller = new AbortController();
      controllers.set(folderId, controller);
      const generation = libraryRequestGenerationRef.current;
      const { signal } = controller;

      const visited = new Set<number>([folderId]);
      const queue: number[] = [folderId];
      let processed = 0;
      let revealedItems = 0;

      setExpandedFolderIds((current) => expandFolderBranchExpandedIds(current, [folderId]));

      try {
        while (
          queue.length > 0 &&
          processed < RECURSIVE_EXPAND_MAX_FOLDERS &&
          revealedItems < RECURSIVE_EXPAND_MAX_REVEALED_ITEMS
        ) {
          if (signal.aborted || generation !== libraryRequestGenerationRef.current) {
            return;
          }
          const batch = queue.splice(0, RECURSIVE_EXPAND_CONCURRENCY);
          processed += batch.length;
          const results = await Promise.all(
            batch.map(async (id) => {
              const cached = folderChildrenByParentRef.current[id];
              const children =
                cached !== undefined && folderChildrenLoadedRef.current.has(id)
                  ? cached
                  : await loadFolderChildren(id, { signal }).catch(() => []);
              return { id, children };
            })
          );
          if (signal.aborted || generation !== libraryRequestGenerationRef.current) {
            return;
          }
          const parentsWithChildren: number[] = [];
          for (const { id, children } of results) {
            if (revealedItems >= RECURSIVE_EXPAND_MAX_REVEALED_ITEMS) {
              break;
            }
            if (children.length > 0) {
              parentsWithChildren.push(id);
              revealedItems += children.length;
            }
            if (revealedItems >= RECURSIVE_EXPAND_MAX_REVEALED_ITEMS) {
              break;
            }
            for (const child of children) {
              if (
                child.hasChildren !== false &&
                !visited.has(child.id) &&
                visited.size < RECURSIVE_EXPAND_MAX_FOLDERS
              ) {
                visited.add(child.id);
                queue.push(child.id);
              }
            }
          }
          if (parentsWithChildren.length > 0) {
            setExpandedFolderIds((current) =>
              expandFolderBranchExpandedIds(current, parentsWithChildren)
            );
          }
        }
      } finally {
        if (controllers.get(folderId) === controller) {
          controllers.delete(folderId);
        }
      }
    },
    [loadFolderChildren]
  );

  const toggleFolderExpandedRecursive = useCallback(
    (folderId: number) => {
      if (expandedFolderIdsRef.current.has(folderId)) {
        collapseFolderRecursive(folderId);
      } else {
        void expandFolderRecursive(folderId);
      }
    },
    [collapseFolderRecursive, expandFolderRecursive]
  );

  const runPathAction = useCallback(async (target: PathTarget, action: (path: string) => Promise<boolean>) => {
    const attempt = createReportingAttempt();
    const generation = libraryRequestGenerationRef.current;
    const root = rootsRef.current.find(row => row.id === target.rootId);
    try {
      if (!root) throw new Error("文件夹已不在当前资源库中。");
      let path = libraryItemPath(root, folders, target);
      if (!path && target.folderId !== null) {
        const { items } = await client.listFolderAncestors(target.folderId, { requestPriority: "navigation" });
        if (generation !== libraryRequestGenerationRef.current) return;
        path = libraryItemPath(root, items, target);
      }
      if (!path) throw new Error("无法获取完整路径，请刷新目录后重试。");
      if (!await action(path)) throw new Error("操作未完成，请检查文件位置、访问权限和系统默认应用。");
    } catch (cause) {
      await reportLibraryFailure(cause, "file-action", "path", "path-action-failed", attempt);
    }
  }, [client, folders, createReportingAttempt, reportLibraryFailure]);

  const refreshFolder = useCallback(async (rootId: number, folderId: number | null) => {
    const attempt = createReportingAttempt();
    try {
      if (folderId === null) {
        await refreshRootsList();
        return;
      }
      await loadFolderChildren(folderId, {
        force: true, retainCount: folderChildrenByParentRef.current[folderId]?.length
      });
      if (selectedRootIdRef.current === rootId && selectedFolderIdRef.current === folderId) {
        await reloadCurrentMedia({ rootId, folderId, incremental: true });
      }
      setFolderDetailsRefreshVersion((value) => value + 1);
    } catch (cause) {
      if (!isAbortError(cause)) await reportLibraryFailure(cause, "folder-load", "folder", "refresh-failed", attempt);
    }
  }, [loadFolderChildren, refreshRootsList, reloadCurrentMedia, createReportingAttempt, reportLibraryFailure]);

  const clearDisplayedMediaState = useCallback(() => {
    navigationPendingCommitRef.current = false;
    mediaSlotsRef.current = new Map();
    loadedMediaRangesRef.current = [];
    mediaTotalCountRef.current = 0;
    setMedia([]);
    setMediaSlots(new Map());
    setMediaTotalCount(0);
    setLoadedMediaRanges([]);
    setMediaNextCursor(null);
    selectMedia(null);
  }, []);

  const prepareNavigationMediaReload = useCallback(
    (options?: { preserveFolders?: boolean }) => {
      const preserveFolders = options?.preserveFolders === true;
      mediaPageGeneration.current += 1;
      requestedMediaWindowRef.current = { start: 0, end: INITIAL_MEDIA_WINDOW_LIMIT };
      scanRefreshSelectionVersionRef.current += 1;
      retireStaleMediaPageRequests();
      if (!preserveFolders) {
        abortStaleFolderRequests();
      }
      abortAllControllers(thumbnailStateControllersRef.current);
      if (!preserveFolders) {
        abortPendingThumbnailBlobs();
      }
      thumbnailPriorityScopeSyncControllerRef.current?.abort();
      thumbnailPriorityScopeSyncControllerRef.current = null;
      if (thumbnailPriorityScopeSyncTimerRef.current !== null) {
        window.clearTimeout(thumbnailPriorityScopeSyncTimerRef.current);
        thumbnailPriorityScopeSyncTimerRef.current = null;
      }
      thumbnailPriorityScopeSyncTrailingPendingRef.current = false;
      thumbnailPriorityScopeMicrotaskQueuedRef.current = false;
      thumbnailScopeRecencyRef.current.clear();
      setScanRefreshFailures(0);
      setLoading(true);
      setLoadingMoreMedia(false);
      inFlightMediaPageKeys.current.clear();
      loadedMediaPageKeys.current.clear();
      mediaCursorByStartIndexRef.current.clear();
      if (!preserveFolders) {
        setSelectedFolderInfoState(null);
      }
      thumbnailPriorityScopeRef.current = emptyThumbnailPriorityScope();
      thumbnailPriorityScopeSyncKeyRef.current = null;
      navigationPendingCommitRef.current = true;
    },
    [abortStaleFolderRequests, retireStaleMediaPageRequests]
  );
  prepareNavigationMediaReloadRef.current = prepareNavigationMediaReload;

  const selectLibraryFolder = useCallback(
    (
      entry: FolderNavigationEntry,
      selectOptions?: {
        recordHistory?: boolean;
        fromHistory?: boolean;
        restoreSearch?: SearchState;
        restoreShowChildFolderContents?: boolean;
        restoreSelectedMediaId?: number | null;
        restorePreviewOpen?: boolean;
        revealInSidebar?: boolean;
        onFolderMissing?: () => void;
      }
    ) => {
      const canonicalFolderId = canonicalizeFolderId(entry.rootId, entry.folderId);
      entry = { ...entry, folderId: canonicalFolderId };
      const currentCanonicalFolderId =
        selectedRootIdRef.current === null
          ? null
          : canonicalizeFolderId(selectedRootIdRef.current, selectedFolderIdRef.current);
      const sameDirectory =
        entry.rootId === selectedRootIdRef.current &&
        canonicalFolderId === currentCanonicalFolderId;
      const hadActiveSearch =
        searchActiveRef.current || searchStateRef.current.q.trim() !== "";
      const hasSearchRestore = selectOptions?.restoreSearch !== undefined;
      const searchChanged = hasSearchRestore
        ? navigationSearchKey(selectOptions!.restoreSearch!) !==
          navigationSearchKey(searchStateRef.current)
        : hadActiveSearch;
      const nextShowChild =
        selectOptions?.restoreShowChildFolderContents !== undefined
          ? selectOptions.restoreShowChildFolderContents
          : showChildFolderContentsRef.current;
      const showChildChanged = nextShowChild !== showChildFolderContentsRef.current;
      const sameGrid = sameDirectory && !searchChanged && !showChildChanged;
      const transition = selectOptions?.fromHistory
        ? undefined
        : onBeforeDirectorySwitchRef.current?.({
            rootId: entry.rootId,
            folderId: canonicalFolderId,
            sameDirectory,
            sameGrid
          });
      if (sameGrid) {
        setSelectedFolderInfoState(null);
        if (selectOptions?.fromHistory) {
          const restoredMediaId = selectOptions.restoreSelectedMediaId ?? null;
          selectedMediaIdRef.current = restoredMediaId;
          selectMedia(restoredMediaId);
          previewOpenHistoryRef.current = Boolean(selectOptions.restorePreviewOpen);
        } else {
          if (!transition?.preserveSelection) {
            selectedMediaIdRef.current = null;
            selectMedia(null);
          }
          previewOpenHistoryRef.current = false;
        }
        return;
      }
      if (hasSearchRestore) {
        const nextSearchState = cloneNavigationSearchState(selectOptions!.restoreSearch!);
        const searchWillChange =
          nextSearchState.q !== searchStateRef.current.q ||
          nextSearchState.q !== debouncedQRef.current ||
          JSON.stringify(nextSearchState) !== JSON.stringify(searchStateRef.current);
        if (searchWillChange) {
          skipNextFilterReloadRef.current = true;
        }
        searchStateRef.current = nextSearchState;
        debouncedQRef.current = nextSearchState.q;
        searchActiveRef.current = isNavigationSearchActive(nextSearchState);
        setSearchState(nextSearchState);
        setDebouncedQ(nextSearchState.q);
      } else if (hadActiveSearch) {
        if (searchActiveRef.current) {
          skipNextFilterReloadRef.current = true;
        }
        const nextSearchState: SearchState = emptyNavigationSearchState(searchStateRef.current.sort);
        searchStateRef.current = nextSearchState;
        debouncedQRef.current = "";
        searchActiveRef.current = false;
        setSearchState(nextSearchState);
        setDebouncedQ("");
      }
      if (showChildChanged) {
        showChildFolderContentsRef.current = nextShowChild;
        setShowChildFolderContents(nextShowChild);
      }
      const reportingAttempt = createReportingAttempt();
      const recordHistory = selectOptions?.recordHistory ?? true;
      navigationVersionRef.current += 1;
      prepareNavigationMediaReload();
      selectedRootIdRef.current = entry.rootId;
      selectedFolderIdRef.current = canonicalFolderId;
      selectRoot(entry.rootId);
      selectFolder(canonicalFolderId);
      const nextMediaId = selectOptions?.fromHistory
        ? (selectOptions.restoreSelectedMediaId ?? null)
        : null;
      selectedMediaIdRef.current = nextMediaId;
      selectMedia(nextMediaId);
      if (selectOptions?.fromHistory) {
        previewOpenHistoryRef.current = Boolean(selectOptions.restorePreviewOpen);
      } else {
        previewOpenHistoryRef.current = false;
      }
      if (recordHistory) {
        pushFolderNavigationEntry({
          rootId: entry.rootId,
          folderId: canonicalFolderId,
          hasChildren: entry.hasChildren,
          showChildFolderContents: nextShowChild,
          search: searchStateRef.current,
          selectedMediaId: nextMediaId,
          previewOpen: false
        });
      }
      if (entry.folderId !== null) {
        setExpandedFolderIds((current) =>
          reconcileFolderExpansionForSelection(current, entry.folderId as number, entry.hasChildren)
        );
        if (selectOptions?.revealInSidebar) {
          void revealFolderPath(entry.folderId).catch(() => undefined);
        }
        if (entry.hasChildren !== false) {
          void loadFolderChildren(entry.folderId).catch((cause) => {
            if (
              selectOptions?.onFolderMissing &&
              cause instanceof CoreApiError &&
              cause.status === 404
            ) {
              selectOptions.onFolderMissing();
              return;
            }
            reportLibraryFailure(
              cause,
              "folder-load",
              `folder:${entry.folderId}`,
              "navigation-child-load-failed",
              reportingAttempt
            );
          });
        }
      }
      void reloadCurrentMedia({
        rootId: entry.rootId,
        folderId: canonicalFolderId,
        includeDescendants: nextShowChild,
        setLoadingState: true,
        selectFirst: false
      }).catch(() => undefined);
    },
    [
      canonicalizeFolderId,
      loadFolderChildren,
      createReportingAttempt,
      prepareNavigationMediaReload,
      pushFolderNavigationEntry,
      reportLibraryFailure,
      reloadCurrentMedia,
      revealFolderPath
    ]
  );

  const navigateFolderHistory = useCallback(
    (direction: -1 | 1) => {
      const maxAttempts = folderNavigationHistoryRef.current.entries.length + 1;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const stepped = stepNavigationHistory(folderNavigationHistoryRef.current, direction);
        if (!stepped) {
          return;
        }
        const target = stepped.entry;
        const rootStillExists = rootsRef.current.some((root) => root.id === target.rootId);
        if (!rootStillExists) {
          commitFolderNavigationHistory((current) =>
            pruneNavigationHistory(current, (entry) => entry.rootId !== target.rootId)
          );
          continue;
        }
        const targetCanonicalFolderId = canonicalizeFolderId(target.rootId, target.folderId);
        const currentCanonicalFolderId =
          selectedRootIdRef.current === null
            ? null
            : canonicalizeFolderId(selectedRootIdRef.current, selectedFolderIdRef.current);
        const sameDirectory =
          target.rootId === selectedRootIdRef.current &&
          targetCanonicalFolderId === currentCanonicalFolderId;
        folderNavigationHistoryRef.current = stepped.history;
        setFolderNavigationHistory(stepped.history);
        restoringHistoryRef.current = true;
        try {
          selectLibraryFolder(
            {
              rootId: target.rootId,
              folderId: target.folderId,
              hasChildren: target.hasChildren
            },
            {
              recordHistory: false,
              fromHistory: true,
              restoreSearch: target.search,
              restoreShowChildFolderContents: target.showChildFolderContents,
              restoreSelectedMediaId: target.selectedMediaId,
              restorePreviewOpen: target.previewOpen,
              revealInSidebar: true,
              onFolderMissing: () => {
                if (target.folderId === null) return;
                const missingFolderId = target.folderId;
                commitFolderNavigationHistory((current) =>
                  pruneNavigationHistory(current, (entry) => entry.folderId !== missingFolderId)
                );
                navigateFolderHistory(direction);
              }
            }
          );
          onHistoryNavigateRef.current?.(target, { sameDirectory });
        } finally {
          restoringHistoryRef.current = false;
        }
        return;
      }
    },
    [canonicalizeFolderId, commitFolderNavigationHistory, selectLibraryFolder]
  );

  const recordPreviewHistory = useCallback(
    (previewOpen: boolean, mediaId: number | null) => {
      previewOpenHistoryRef.current = previewOpen;
      if (restoringHistoryRef.current) {
        return;
      }
      const rootId = selectedRootIdRef.current;
      if (rootId === null) {
        return;
      }
      pushFolderNavigationEntry({
        rootId,
        folderId: selectedFolderIdRef.current,
        selectedMediaId: mediaId,
        previewOpen
      });
    },
    [pushFolderNavigationEntry]
  );

  const addRoot = useCallback(
    async (path: string) => {
      const trimmedPath = path.trim();
      if (!trimmedPath) return;

      const reportingAttempt = createReportingAttempt();
      setAddingRoot(true);
      try {
        const response = await client.addRoot(trimmedPath);
        setLastScan(response.scan);
        if (response.rootId) {
          scanRefreshSelectionVersionRef.current += 1;
          setScanRefreshFailures(0);
          selectedRootIdRef.current = response.rootId;
          selectedFolderIdRef.current = null;
          selectRoot(response.rootId);
          selectFolder(null);
          setExpandedFolderIds(new Set());
          setFolderDescendantsByParent({});
          setFolderChildNextCursorByParent({});
        }
        await loadLibrary(response.rootId ? { rootId: response.rootId, folderId: null } : undefined);
        if (response.rootId) {
          pushFolderNavigationEntry({
            rootId: response.rootId,
            folderId: canonicalizeFolderId(response.rootId, null),
            selectedMediaId: null,
            previewOpen: false
          });
        }
      } catch (cause) {
        void reportLibraryFailure(
          cause,
          "root-action",
          "root:add",
          "add-failed",
          reportingAttempt
        );
      } finally {
        setAddingRoot(false);
      }
    },
    [
      canonicalizeFolderId,
      client,
      createReportingAttempt,
      loadLibrary,
      pushFolderNavigationEntry,
      reportLibraryFailure
    ]
  );

  const loadMoreMedia = useCallback(async () => {
    const loadedEnd = loadedMediaRangesRef.current.reduce(
      (maxEnd, range) => Math.max(maxEnd, range.end),
      0
    );
    requestMediaWindow(loadedEnd, loadedEnd + INITIAL_MEDIA_WINDOW_LIMIT);
  }, [requestMediaWindow]);

  const rescanRoot = useCallback(
    async (rootId: number) => {
      const reportingAttempt = createReportingAttempt();
      setRescanningRootIds((current) => new Set(current).add(rootId));
      try {
        await client.enqueueScan(rootId);
        await loadTasks();
      } catch (cause) {
        void reportLibraryFailure(
          cause,
          "root-scan",
          `root:${rootId}`,
          "enqueue-failed",
          reportingAttempt
        );
      } finally {
        setRescanningRootIds((current) => {
          const next = new Set(current);
          next.delete(rootId);
          return next;
        });
      }
    },
    [client, createReportingAttempt, loadTasks, reportLibraryFailure]
  );

  const removeRoot = useCallback(
    async (rootId: number) => {
      const reportingAttempt = createReportingAttempt();
      // Derive navigation from the latest committed snapshot before scheduling
      // React state. Functional updaters may run later, so values assigned from
      // inside one cannot safely drive the redirect below.
      const { nextRoots, survivingRoots } = prepareRootRemoval(rootsRef.current, rootId);
      replaceRoots(nextRoots);
      commitFolderNavigationHistory((current) =>
        pruneNavigationHistory(current, (entry) => entry.rootId !== rootId)
      );

      // If the inspector was highlighting a folder from the removed root, clear
      // it (its cover fetch would reference a now-removed root) — independent of
      // whether that root was the one open in the center.
      setSelectedFolderInfoState((current) =>
        current && current.rootId === rootId ? null : current
      );

      // Redirect (or blank) the center view when the OPEN root is the removed one,
      // so the deleted folder stops rendering. selectLibraryFolder reuses the
      // normal navigation reset (clears media/selection) + reloads.
      const redirect = decideRemoveRootRedirect({
        removedRootId: rootId,
        selectedRootId: selectedRootIdRef.current,
        inspectedFolderRootId: null, // inspector handled above
        survivingRoots
      });
      if (redirect.kind === "redirect") {
        selectLibraryFolder(
          { rootId: redirect.rootId, folderId: redirect.folderId },
          { recordHistory: false }
        );
      } else if (redirect.kind === "blank") {
        prepareNavigationMediaReload();
        setLoading(false);
        clearDisplayedMediaState();
        selectedRootIdRef.current = null;
        selectedFolderIdRef.current = null;
        selectedMediaIdRef.current = null;
        navigationVersionRef.current += 1;
        previewOpenHistoryRef.current = false;
        const emptyHistory = createEmptyNavigationHistory();
        folderNavigationHistoryRef.current = emptyHistory;
        setFolderNavigationHistory(emptyHistory);
        selectRoot(null);
        selectFolder(null);
      }

      let deleteSucceeded = true;
      try {
        await client.removeRoot(rootId);
      } catch (cause) {
        deleteSucceeded = false;
        await reportLibraryFailure(
          cause,
          "root-action",
          `root:${rootId}`,
          "remove-failed",
          reportingAttempt
        );
      }
      try {
        // Purge runs in the background; resync the lightweight roots list so any
        // server-side correction reconciles (without a full loadLibrary reflow).
        await refreshRootsList();
      } catch (cause) {
        await reportLibraryFailure(
          cause,
          "root-load",
          "library",
          "refresh-failed",
          reportingAttempt
        );
      }
      return deleteSucceeded;
    },
    [
      client,
      commitFolderNavigationHistory,
      createReportingAttempt,
      prepareNavigationMediaReload,
      refreshRootsList,
      replaceRoots,
      reportLibraryFailure,
      selectLibraryFolder
    ]
  );

  const listRootExclusions = useCallback(
    async (rootId: number, signal?: AbortSignal): Promise<RootExcludedDirectoryRecord[]> => {
      const context = libraryAdmissionRef.current;
      if (!context?.library) {
        throw new Error("资源库尚未就绪，请稍后重试。");
      }
      const response = await client.listRootExclusions(rootId, { signal });
      if (libraryAdmissionRef.current !== context) {
        throw new DOMException("Library changed", "AbortError");
      }
      return response.items;
    },
    [client]
  );

  const listRootExclusionCandidates = useCallback(
    async (
      rootId: number,
      parentRelativePath?: string | null,
      signal?: AbortSignal
    ): Promise<RootExclusionCandidateRecord[]> => {
      const context = libraryAdmissionRef.current;
      if (!context?.library) {
        throw new Error("资源库尚未就绪，请稍后重试。");
      }
      const response = await client.listRootExclusionCandidates(
        rootId,
        { parent: parentRelativePath ?? undefined },
        { signal }
      );
      if (libraryAdmissionRef.current !== context) {
        throw new DOMException("Library changed", "AbortError");
      }
      return response.items;
    },
    [client]
  );

  const addRootExclusion = useCallback(
    async (rootId: number, input: AddRootExclusionRequest): Promise<RootExclusionAddResponse> => {
      const context = libraryAdmissionRef.current;
      if (!context?.library) {
        throw new Error("资源库尚未就绪，请稍后重试。");
      }
      const generation = libraryRequestGenerationRef.current;
      const result = await client.addRootExclusion(rootId, input, {
        contextRevision: context.contextRevision
      });
      if (
        generation !== libraryRequestGenerationRef.current ||
        libraryAdmissionRef.current !== context
      ) {
        return result;
      }

      replaceRoots(
        rootsRef.current.map((item) =>
          item.id === rootId ? { ...item, excludedDirectoryCount: result.items.length } : item
        )
      );

      const targetRoot = rootsRef.current.find((item) => item.id === rootId) ?? null;
      const rootFolderId = targetRoot?.rootFolderId ?? null;
      const activeFolderIdNow = selectedFolderIdRef.current;
      const parentMapBeforeInvalidation =
        input.folderId != null ? buildFolderParentMap(folderChildrenByParentRef.current) : null;
      if (input.folderId != null && parentMapBeforeInvalidation) {
        const excludedFolderId = input.folderId;
        commitFolderNavigationHistory((current) =>
          pruneNavigationHistory(
            current,
            (entry) =>
              entry.rootId !== rootId ||
              entry.folderId === null ||
              (entry.folderId !== excludedFolderId &&
                !isFolderDescendantOf(entry.folderId, excludedFolderId, parentMapBeforeInvalidation))
          )
        );
      }
      let shouldRedirectToRoot = false;
      if (
        selectedRootIdRef.current === rootId &&
        activeFolderIdNow !== null &&
        rootFolderId !== null &&
        activeFolderIdNow !== rootFolderId
      ) {
        if (input.folderId != null && parentMapBeforeInvalidation) {
          if (isFolderDescendantOf(activeFolderIdNow, input.folderId, parentMapBeforeInvalidation)) {
            shouldRedirectToRoot = true;
          }
        }
        if (!shouldRedirectToRoot && result.retiredFolders > 0) {
          try {
            const { items } = await client.listFolderAncestors(activeFolderIdNow, {
              requestPriority: "navigation"
            });
            const tail = items[items.length - 1];
            if (!tail || tail.status !== "active") {
              shouldRedirectToRoot = true;
            }
          } catch {
            shouldRedirectToRoot = true;
          }
        }
      }

      // Invalidate cached folder children/descendants/details belonging to this root
      // so retired subtrees disappear immediately from sidebar and center pane.
      const invalidatedParentIds = new Set<number>();
      if (rootFolderId !== null) invalidatedParentIds.add(rootFolderId);
      const nextChildren: Record<number, FolderRecord[]> = {};
      for (const [parentKey, children] of Object.entries(folderChildrenByParentRef.current)) {
        const parentId = Number(parentKey);
        if (parentId === rootFolderId || children.some((child) => child.rootId === rootId)) {
          invalidatedParentIds.add(parentId);
          for (const child of children) {
            invalidatedParentIds.add(child.id);
          }
        } else {
          nextChildren[parentId] = children;
        }
      }
      folderChildrenByParentRef.current = nextChildren;
      setFolderChildrenByParent(nextChildren);

      const nextDescendants: Record<number, FolderRecord[]> = {};
      for (const [parentKey, descendants] of Object.entries(folderDescendantsByParentRef.current)) {
        const parentId = Number(parentKey);
        if (invalidatedParentIds.has(parentId) || descendants.some((child) => child.rootId === rootId)) {
          invalidatedParentIds.add(parentId);
        } else {
          nextDescendants[parentId] = descendants;
        }
      }
      folderDescendantsByParentRef.current = nextDescendants;
      setFolderDescendantsByParent(nextDescendants);

      for (const id of invalidatedParentIds) {
        folderChildrenLoadedRef.current.delete(id);
        folderDetailsCacheRef.current.delete(id);
        folderDetailsFetchedAtRef.current.delete(id);
        folderAncestorPathCacheRef.current.delete(id);
        warmedAncestorFolderIdsRef.current.delete(id);
      }
      setFolderChildNextCursorByParent((current) => {
        const next = { ...current };
        for (const id of invalidatedParentIds) delete next[id];
        return next;
      });
      setSelectedFolderInfoState((current) =>
        current && current.rootId === rootId && invalidatedParentIds.has(current.id)
          ? null
          : current
      );
      setFolderDetailsRefreshVersion((value) => value + 1);

      if (shouldRedirectToRoot && rootFolderId !== null) {
        selectLibraryFolder({ rootId, folderId: rootFolderId }, { recordHistory: false });
      } else {
        if (rootFolderId !== null) {
          void loadFolderChildren(rootFolderId, { force: true }).catch(() => undefined);
        }
        if (selectedRootIdRef.current === rootId) {
          const targetFolderId = selectedFolderIdRef.current ?? rootFolderId;
          if (targetFolderId !== null && targetFolderId !== rootFolderId) {
            void loadFolderChildren(targetFolderId, { force: true }).catch(() => undefined);
          }
          void reloadCurrentMedia({
            rootId,
            folderId: targetFolderId,
            incremental: false
          }).catch(() => undefined);
        }
      }

      void refreshRootsList().catch(() => undefined);
      return result;
    },
    [
      client,
      commitFolderNavigationHistory,
      loadFolderChildren,
      refreshRootsList,
      reloadCurrentMedia,
      replaceRoots,
      selectLibraryFolder
    ]
  );

  const removeRootExclusion = useCallback(
    async (rootId: number, exclusionId: number): Promise<RootExclusionRemoveResponse> => {
      const context = libraryAdmissionRef.current;
      if (!context?.library) {
        throw new Error("资源库尚未就绪，请稍后重试。");
      }
      const generation = libraryRequestGenerationRef.current;
      const result = await client.removeRootExclusion(rootId, exclusionId, {
        contextRevision: context.contextRevision
      });
      if (
        generation !== libraryRequestGenerationRef.current ||
        libraryAdmissionRef.current !== context
      ) {
        return result;
      }
      replaceRoots(
        rootsRef.current.map((item) =>
          item.id === rootId ? { ...item, excludedDirectoryCount: result.items.length } : item
        )
      );
      if (result.rescanQueued && result.taskId != null) {
        pendingExclusionScanTasksRef.current.set(result.taskId, rootId);
      }
      refreshRootFoldersAfterExclusionChange(rootId);
      void loadTasks().catch(() => undefined);
      return result;
    },
    [client, loadTasks, refreshRootFoldersAfterExclusionChange, replaceRoots]
  );

  const setQ = useCallback((q: string) => {
    setSearchState((current) => (current.q === q ? current : { ...current, q }));
  }, []);

  const applyFilters = useCallback(
    (filters: LibraryFilters) => {
      const next: SearchState = {
        ...filters,
        q: searchStateRef.current.q,
        sort: searchStateRef.current.sort
      };
      searchStateRef.current = next;
      setSearchState(next);
      if (!restoringHistoryRef.current && selectedRootIdRef.current !== null) {
        pushFolderNavigationEntry({
          rootId: selectedRootIdRef.current,
          folderId: selectedFolderIdRef.current,
          search: next,
          selectedMediaId: selectedMediaIdRef.current,
          previewOpen: previewOpenHistoryRef.current
        });
      }
    },
    [pushFolderNavigationEntry]
  );

  const setSort = useCallback((sort: LibrarySort) => {
    setSearchState((current) => (current.sort === sort ? current : { ...current, sort }));
  }, []);

  const patchLoadedMedia = useCallback((fileId: number, patch: Partial<MediaRecord>) => {
    const selected = selectedMediaSnapshotRef.current;
    if (selected?.id === fileId) selectedMediaSnapshotRef.current = { ...selected, ...patch };
    setMedia(current => current.map(item => item.id === fileId ? { ...item, ...patch } : item));
    setMediaSlots(current => {
      let next: Map<number, MediaRecord> | undefined;
      for (const [index, item] of current) {
        if (item.id !== fileId) continue;
        next ??= new Map(current);
        next.set(index, { ...item, ...patch });
      }
      return next ?? current;
    });
  }, []);

  const setCustomThumbnail = useCallback(async (fileId: number, image: Blob | null) => {
    const context = libraryAdmission;
    if (!context?.library || libraryAdmissionRef.current !== context) return false;
    const generation = libraryRequestGenerationRef.current;
    const attempt = createReportingAttempt();
    try {
      if (image && image.size > 12 * 1024 * 1024) throw new Error("缩略图不能超过 12 MB，请选择较小的图片。");
      const options = { contextRevision: context.contextRevision };
      const saved = image
        ? await client.setCustomThumbnail(fileId, image, options)
        : await client.resetCustomThumbnail(fileId, options);
      if (generation !== libraryRequestGenerationRef.current || libraryAdmissionRef.current !== context) return false;
      patchLoadedMedia(fileId, {
        customThumbnailVersion: saved.customThumbnailVersion,
        thumbnailState: saved.thumbnailState,
        presentation: saved.presentation
      });
      delete thumbnailStateSignaturesByMediaIdRef.current[fileId];
      setThumbnailStatesByMediaId(current => {
        if (!current[fileId]) return current;
        const next = { ...current };
        delete next[fileId];
        return next;
      });
      setPresentationRevision(revision => revision + 1);
      return true;
    } catch (cause) {
      reportLibraryFailure(cause, "thumbnail-save", `file:${fileId}`, "custom-thumbnail-failed", attempt);
      return false;
    }
  }, [client, createReportingAttempt, libraryAdmission, patchLoadedMedia, reportLibraryFailure]);

  const saveTextPreview = useCallback(
    async (fileId: number, text: string, expectedContentVersion: string) => {
      const context = libraryAdmissionRef.current ?? libraryAdmission;
      if (!context?.library) {
        throw new Error("当前没有可用的媒体库。");
      }
      const generation = libraryRequestGenerationRef.current;
      const saved = await client.saveTextPreview(
        fileId,
        { text, expectedContentVersion },
        { contextRevision: context.contextRevision }
      );
      if (
        generation === libraryRequestGenerationRef.current &&
        libraryAdmissionRef.current === context
      ) {
        patchLoadedMedia(fileId, {
          size: saved.media.size,
          mtime: saved.media.mtime,
          contentVersion: saved.media.contentVersion
        });
      }
      return saved;
    },
    [client, libraryAdmission, patchLoadedMedia]
  );

  const reflectMetadataLocally = useCallback(
    (fileId: number, patch: UserMetadataUpdate) => {
      const cachedBase = userMetadataCacheRef.current.get(fileId) ?? emptyUserMetadataRecord(fileId);
      const nextCached: UserMetadataRecord = { ...cachedBase };
      if ("rating" in patch) nextCached.rating = patch.rating ?? null;
      if ("favorite" in patch && patch.favorite !== undefined) nextCached.favorite = patch.favorite;
      if ("note" in patch) nextCached.note = patch.note ?? null;
      if ("links" in patch) nextCached.links = patch.links ?? [];
      nextCached.updatedAt = Date.now();
      userMetadataCacheRef.current.set(fileId, nextCached);
      setSelectedMetadata((current) => {
        if (current && current.fileId !== fileId) return current;
        if (!current && selectedMediaIdRef.current !== fileId) return current;
        const base = current ?? cachedBase;
        const next: UserMetadataRecord = { ...base };
        if ("rating" in patch) next.rating = patch.rating ?? null;
        if ("favorite" in patch && patch.favorite !== undefined) next.favorite = patch.favorite;
        if ("note" in patch) next.note = patch.note ?? null;
        if ("links" in patch) next.links = patch.links ?? [];
        next.updatedAt = Date.now();
        userMetadataCacheRef.current.set(fileId, next);
        return next;
      });
      if (patch.favorite !== undefined || "rating" in patch) patchLoadedMedia(fileId, {
        ...(patch.favorite !== undefined ? { favorite: patch.favorite } : {}),
        ...("rating" in patch ? { rating: patch.rating ?? null } : {})
      });
    },
    [patchLoadedMedia]
  );

  const refreshEditedSearch = useCallback((fileId: number, change: UserMetadataUpdate | "tags") => {
    const filters = searchStateRef.current;
    const keyword = Boolean(debouncedQRef.current.trim());
    const affectsResults = change === "tags"
      ? keyword || filters.untagged || filters.tagIds.length > 0
      : ("rating" in change && (filters.unrated || filters.minRating || filters.sort.startsWith("rating"))) ||
        ("favorite" in change && filters.favorite !== undefined) ||
        ("note" in change && keyword);
    if (!affectsResults) return;
    const attempt = createReportingAttempt();
    void reloadCurrentMedia({ incremental: true, changedFileId: fileId }).catch(cause => {
      if (!isAbortError(cause)) void reportLibraryFailure(cause, "library-load", "search", "load-failed", attempt);
    });
  }, [createReportingAttempt, reloadCurrentMedia, reportLibraryFailure]);

  const updateMetadata = useCallback(
    async (fileId: number, patch: UserMetadataUpdate) => {
      const reportingAttempt = createReportingAttempt();
      const previousMetadata =
        selectedMetadata && selectedMetadata.fileId === fileId ? selectedMetadata : null;
      const previousMediaRow = mediaByIdRef.current.get(fileId);
      const generation = libraryRequestGenerationRef.current;
      metadataEditGenerationRef.current += 1;
      reflectMetadataLocally(fileId, patch);
      setMetadataSaving(true);
      try {
        const record = await client.updateUserMetadata(fileId, patch);
        if (generation !== libraryRequestGenerationRef.current) return;
        reflectMetadataLocally(fileId, confirmedMetadataPatch(patch, record));
        refreshEditedSearch(fileId, patch);
      } catch (cause) {
        if (generation !== libraryRequestGenerationRef.current) return;
        if (previousMetadata) {
          setSelectedMetadata((current) =>
            current && current.fileId === fileId ? previousMetadata : current
          );
        }
        if (previousMediaRow) {
          patchLoadedMedia(fileId, {
            ...(patch.favorite !== undefined ? { favorite: previousMediaRow.favorite } : {}),
            ...("rating" in patch ? { rating: previousMediaRow.rating } : {})
          });
        }
        reportLibraryFailure(
          cause,
          "metadata-save",
          `file:${fileId}`,
          "update-failed",
          reportingAttempt
        );
      } finally {
        setMetadataSaving(false);
      }
    },
    [
      client,
      createReportingAttempt,
      patchLoadedMedia,
      reflectMetadataLocally,
      refreshEditedSearch,
      reportLibraryFailure,
      selectedMetadata
    ]
  );

  const reflectFileTagsLocally = useCallback((fileId: number, tagIds: number[]) => {
    const cachedBase = userMetadataCacheRef.current.get(fileId) ?? emptyUserMetadataRecord(fileId);
    userMetadataCacheRef.current.set(fileId, { ...cachedBase, tagIds, updatedAt: Date.now() });
    setSelectedMetadata((current) => {
      if (current && current.fileId !== fileId) return current;
      if (!current && selectedMediaIdRef.current !== fileId) return current;
      const base = current ?? cachedBase;
      const next = { ...base, tagIds, updatedAt: Date.now() };
      userMetadataCacheRef.current.set(fileId, next);
      return next;
    });
    patchLoadedMedia(fileId, { tagIds });
  }, [patchLoadedMedia]);

  const capturePreviousTagIds = useCallback(
    (fileId: number): number[] | null => {
      if (selectedMetadata && selectedMetadata.fileId === fileId) {
        return selectedMetadata.tagIds;
      }
      const mediaRow = mediaByIdRef.current.get(fileId);
      if (mediaRow && mediaRow.tagIds) {
        return [...mediaRow.tagIds];
      }
      return null;
    },
    [selectedMetadata]
  );

  const setFileTags = useCallback(
    async (fileId: number, tagIds: number[]) => {
      const reportingAttempt = createReportingAttempt();
      const generation = libraryRequestGenerationRef.current;
      const previous = capturePreviousTagIds(fileId);
      metadataEditGenerationRef.current += 1;
      reflectFileTagsLocally(fileId, tagIds);
      try {
        const response = await client.setFileTags(fileId, { tagIds });
        if (generation !== libraryRequestGenerationRef.current) return;
        reflectFileTagsLocally(fileId, response.tagIds);
        refreshEditedSearch(fileId, "tags");
      } catch (cause) {
        if (generation !== libraryRequestGenerationRef.current) return;
        if (previous) reflectFileTagsLocally(fileId, previous);
        reportLibraryFailure(
          cause,
          "tag-save",
          `file:${fileId}`,
          "replace-failed",
          reportingAttempt
        );
      }
    },
    [
      capturePreviousTagIds,
      client,
      createReportingAttempt,
      reflectFileTagsLocally,
      refreshEditedSearch,
      reportLibraryFailure
    ]
  );

  const addFileTag = useCallback(
    async (fileId: number, tagId: number) => {
      const reportingAttempt = createReportingAttempt();
      const generation = libraryRequestGenerationRef.current;
      const previous = capturePreviousTagIds(fileId);
      const optimistic = previous && previous.includes(tagId) ? previous : [...(previous ?? []), tagId];
      metadataEditGenerationRef.current += 1;
      reflectFileTagsLocally(fileId, optimistic);
      try {
        const response = await client.addFileTag(fileId, { tagId });
        if (generation !== libraryRequestGenerationRef.current) return;
        reflectFileTagsLocally(fileId, response.tagIds);
        refreshEditedSearch(fileId, "tags");
      } catch (cause) {
        if (generation !== libraryRequestGenerationRef.current) return;
        if (previous) reflectFileTagsLocally(fileId, previous);
        reportLibraryFailure(
          cause,
          "tag-save",
          `file:${fileId}`,
          "add-failed",
          reportingAttempt
        );
      }
    },
    [
      capturePreviousTagIds,
      client,
      createReportingAttempt,
      reflectFileTagsLocally,
      refreshEditedSearch,
      reportLibraryFailure
    ]
  );

  const removeFileTag = useCallback(
    async (fileId: number, tagId: number) => {
      const reportingAttempt = createReportingAttempt();
      const generation = libraryRequestGenerationRef.current;
      const previous = capturePreviousTagIds(fileId);
      const optimistic = (previous ?? []).filter((id) => id !== tagId);
      metadataEditGenerationRef.current += 1;
      reflectFileTagsLocally(fileId, optimistic);
      try {
        const response = await client.removeFileTag(fileId, tagId);
        if (generation !== libraryRequestGenerationRef.current) return;
        reflectFileTagsLocally(fileId, response.tagIds);
        refreshEditedSearch(fileId, "tags");
      } catch (cause) {
        if (generation !== libraryRequestGenerationRef.current) return;
        if (previous) reflectFileTagsLocally(fileId, previous);
        reportLibraryFailure(
          cause,
          "tag-save",
          `file:${fileId}`,
          "remove-failed",
          reportingAttempt
        );
      }
    },
    [
      capturePreviousTagIds,
      client,
      createReportingAttempt,
      reflectFileTagsLocally,
      refreshEditedSearch,
      reportLibraryFailure
    ]
  );

  const createTag = useCallback(
    async (name: string, color?: string | null) => {
      const reportingAttempt = createReportingAttempt();
      try {
        const tag = await client.createTag({ name, color: color ?? null });
        setTags((current) => {
          if (current.some((existing) => existing.id === tag.id)) return current;
          return [...current, tag].sort((a, b) => a.name.localeCompare(b.name));
        });
        return tag;
      } catch (cause) {
        reportLibraryFailure(
          cause,
          "tag-action",
          "tag:create",
          "create-failed",
          reportingAttempt
        );
        return null;
      }
    },
    [client, createReportingAttempt, reportLibraryFailure]
  );

  const reflectFolderMetadataLocally = useCallback(
    (folderId: number, updater: (current: FolderMetadataRecord) => FolderMetadataRecord) => {
      const cached = folderDetailsCacheRef.current.get(folderId);
      if (cached) {
        const nextDetails: FolderDetailsResponse = {
          ...cached,
          metadata: updater(cached.metadata)
        };
        folderDetailsCacheRef.current.set(folderId, nextDetails);
      }
      setSelectedFolderDetails((current) => {
        if (!current || current.folderId !== folderId) return current;
        const nextDetails: FolderDetailsResponse = {
          ...current,
          metadata: updater(current.metadata)
        };
        folderDetailsCacheRef.current.set(folderId, nextDetails);
        return nextDetails;
      });
    },
    []
  );

  const updateFolderMetadata = useCallback(
    async (folderId: number, patch: UserMetadataUpdate) => {
      const reportingAttempt = createReportingAttempt();
      const generation = libraryRequestGenerationRef.current;
      const previous =
        (selectedFolderDetails?.folderId === folderId
          ? selectedFolderDetails.metadata
          : folderDetailsCacheRef.current.get(folderId)?.metadata) ?? null;
      folderMetadataEditGenerationRef.current += 1;
      reflectFolderMetadataLocally(folderId, (current) => {
        const next: FolderMetadataRecord = { ...current };
        if ("rating" in patch) next.rating = patch.rating ?? null;
        if ("favorite" in patch && patch.favorite !== undefined) next.favorite = patch.favorite;
        if ("note" in patch) next.note = patch.note ?? null;
        if ("links" in patch) next.links = patch.links ?? [];
        next.updatedAt = Date.now();
        return next;
      });
      setFolderMetadataSaving(true);
      try {
        const saved = await client.updateFolderMetadata(folderId, patch, {
          contextRevision: libraryAdmissionRef.current?.contextRevision
        });
        if (generation !== libraryRequestGenerationRef.current) return;
        reflectFolderMetadataLocally(folderId, () => saved);
        if (!folderDetailsCacheRef.current.has(folderId)) {
          setFolderDetailsRefreshVersion((value) => value + 1);
        }
      } catch (cause) {
        if (generation !== libraryRequestGenerationRef.current) return;
        if (previous) {
          reflectFolderMetadataLocally(folderId, () => previous);
        }
        reportLibraryFailure(
          cause,
          "folder-metadata-save",
          `folder:${folderId}`,
          "update-failed",
          reportingAttempt
        );
      } finally {
        setFolderMetadataSaving(false);
      }
    },
    [
      client,
      createReportingAttempt,
      reflectFolderMetadataLocally,
      reportLibraryFailure,
      selectedFolderDetails
    ]
  );

  const setFolderTagsInternal = useCallback(
    async (folderId: number, nextTagIds: number[], fallbackCode: string) => {
      const reportingAttempt = createReportingAttempt();
      const generation = libraryRequestGenerationRef.current;
      const previous =
        (selectedFolderDetails?.folderId === folderId
          ? selectedFolderDetails.metadata.tagIds
          : folderDetailsCacheRef.current.get(folderId)?.metadata.tagIds) ?? [];
      folderMetadataEditGenerationRef.current += 1;
      reflectFolderMetadataLocally(folderId, (current) => ({
        ...current,
        tagIds: nextTagIds,
        updatedAt: Date.now()
      }));
      try {
        const response = await client.setFolderTags(folderId, nextTagIds, {
          contextRevision: libraryAdmissionRef.current?.contextRevision
        });
        if (generation !== libraryRequestGenerationRef.current) return;
        reflectFolderMetadataLocally(folderId, (current) => ({
          ...current,
          tagIds: response.tagIds,
          updatedAt: Date.now()
        }));
        if (!folderDetailsCacheRef.current.has(folderId)) {
          setFolderDetailsRefreshVersion((value) => value + 1);
        }
      } catch (cause) {
        if (generation !== libraryRequestGenerationRef.current) return;
        reflectFolderMetadataLocally(folderId, (current) => ({
          ...current,
          tagIds: previous
        }));
        reportLibraryFailure(
          cause,
          "folder-tag-save",
          `folder:${folderId}`,
          fallbackCode,
          reportingAttempt
        );
      }
    },
    [
      client,
      createReportingAttempt,
      reflectFolderMetadataLocally,
      reportLibraryFailure,
      selectedFolderDetails
    ]
  );

  const addFolderTag = useCallback(
    async (folderId: number, tagId: number) => {
      const current =
        (selectedFolderDetails?.folderId === folderId
          ? selectedFolderDetails.metadata.tagIds
          : folderDetailsCacheRef.current.get(folderId)?.metadata.tagIds) ?? [];
      if (current.includes(tagId)) return;
      await setFolderTagsInternal(folderId, [...current, tagId], "add-failed");
    },
    [selectedFolderDetails, setFolderTagsInternal]
  );

  const removeFolderTag = useCallback(
    async (folderId: number, tagId: number) => {
      const current =
        (selectedFolderDetails?.folderId === folderId
          ? selectedFolderDetails.metadata.tagIds
          : folderDetailsCacheRef.current.get(folderId)?.metadata.tagIds) ?? [];
      if (!current.includes(tagId)) return;
      await setFolderTagsInternal(
        folderId,
        current.filter((id) => id !== tagId),
        "remove-failed"
      );
    },
    [selectedFolderDetails, setFolderTagsInternal]
  );

  const transformImage = useCallback(
    async (fileId: number, input: TransformImageRequest): Promise<MediaRecord> => {
      const context = libraryAdmissionRef.current ?? libraryAdmission;
      if (!context?.library) {
        throw new Error("当前没有可用的媒体库。");
      }
      const generation = libraryRequestGenerationRef.current;
      const updated = await client.transformImage(fileId, input, {
        contextRevision: context.contextRevision
      });
      if (
        generation === libraryRequestGenerationRef.current &&
        libraryAdmissionRef.current === context
      ) {
        invalidateMediaResourceCaches(fileId);
        invalidatePreviewBitmapsForMedia(fileId);
        patchLoadedMedia(fileId, {
          width: updated.width,
          height: updated.height,
          size: updated.size,
          mtime: updated.mtime,
          contentVersion: updated.contentVersion,
          thumbnailState: updated.thumbnailState,
          presentation: updated.presentation
        });
        delete thumbnailStateSignaturesByMediaIdRef.current[fileId];
        setThumbnailStatesByMediaId((current) => {
          if (!current[fileId]) return current;
          const next = { ...current };
          delete next[fileId];
          return next;
        });
        setPresentationRevision((revision) => revision + 1);
      }
      return updated;
    },
    [client, libraryAdmission, patchLoadedMedia]
  );

  const deleteTag = useCallback(
    async (tagId: number) => {
      const reportingAttempt = createReportingAttempt();
      try {
        await client.deleteTag(tagId);
        setTags((current) => current.filter((tag) => tag.id !== tagId));
        setSearchState((current) => ({
          ...current,
          tagIds: current.tagIds.filter((id) => id !== tagId)
        }));
        for (const [fileId, record] of userMetadataCacheRef.current) {
          if (record.tagIds.includes(tagId)) {
            userMetadataCacheRef.current.set(fileId, {
              ...record,
              tagIds: record.tagIds.filter((id) => id !== tagId)
            });
          }
        }
        setSelectedMetadata((current) =>
          current && current.tagIds.includes(tagId)
            ? { ...current, tagIds: current.tagIds.filter((id) => id !== tagId) }
            : current
        );
        for (const [folderId, details] of folderDetailsCacheRef.current) {
          if (details.metadata.tagIds.includes(tagId)) {
            folderDetailsCacheRef.current.set(folderId, {
              ...details,
              metadata: {
                ...details.metadata,
                tagIds: details.metadata.tagIds.filter((id) => id !== tagId)
              }
            });
          }
        }
        setSelectedFolderDetails((current) =>
          current && current.metadata.tagIds.includes(tagId)
            ? {
                ...current,
                metadata: {
                  ...current.metadata,
                  tagIds: current.metadata.tagIds.filter((id) => id !== tagId)
                }
              }
            : current
        );
      } catch (cause) {
        reportLibraryFailure(
          cause,
          "tag-action",
          `tag:${tagId}`,
          "delete-failed",
          reportingAttempt
        );
      }
    },
    [client, createReportingAttempt, reportLibraryFailure]
  );

  useEffect(() => {
    let cancelled = false;
    void readDesktopDiagnostics().then((result) => {
      if (!cancelled) {
        setDiagnostics(result);
        setDiagnosticsProbed(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const createWebLink = useCallback(async (folderId: number, input: CreateWebLinkRequest) => {
    const context = libraryAdmission;
    if (!context?.library || libraryAdmissionRef.current !== context) {
      throw new Error("资源库已切换，请重新选择文件夹。");
    }
    let saved: WebLinkCreated;
    try {
      saved = await client.createWebLink(folderId, input, { contextRevision: context.contextRevision });
    } catch (cause) {
      const { code } = fileOpFailure(cause);
      if (code === "name_conflict") throw new Error("文件夹中已有同名文件，请更换文件名。");
      if (code === "invalid_name") throw new Error("此文件名不可用，请更换文件名。");
      if (code === "invalid_request") throw new Error("请检查网页地址。");
      if (code === "not_found" || code === "outside_root") throw new Error("文件夹暂不可用，请刷新目录后重试。");
      throw new Error("保存失败，请检查文件夹的写入权限。");
    }
    if (libraryAdmissionRef.current === context) {
      const attempt = createReportingAttempt();
      const refresh = async () => {
        const roots = await readRootsSnapshot();
        if (libraryAdmissionRef.current !== context) return;
        replaceRoots(roots);
        await reloadCurrentMedia({ incremental: true });
      };
      void refresh().catch(cause => {
        if (!isAbortError(cause)) void reportLibraryFailure(cause, "folder-load", "folder", "refresh-failed", attempt);
      });
    }
    return saved;
  }, [client, createReportingAttempt, libraryAdmission, readRootsSnapshot, reloadCurrentMedia, replaceRoots, reportLibraryFailure]);

  const renameFile = useCallback(
    async (fileId: number, newName: string): Promise<FileOpResult> => {
      const previousMedia = media;
      const previousMediaSlots = mediaSlotsRef.current;
      const previousSelectedMediaId = selectedMediaId;
      // Optimistic: update name in grid
      setMedia((current) =>
        current.map((item) => (item.id === fileId ? { ...item, name: newName } : item))
      );
      setMediaSlots((current) => {
        let changed = false;
        const next = new Map(current);
        for (const [slotIndex, item] of current) {
          if (item.id === fileId) {
            next.set(slotIndex, { ...item, name: newName });
            changed = true;
          }
        }
        return changed ? next : current;
      });
      try {
        await client.renameFileOp({ fileId, newName });
        await loadLibrary();
        return { ok: true };
      } catch (cause) {
        setMedia(previousMedia);
        setMediaSlots(previousMediaSlots);
        selectMedia(previousSelectedMediaId);
        const result = fileOpFailure(cause);
        return result;
      }
    },
    [client, loadLibrary, media, selectedMediaId]
  );

  const renameFolder = useCallback(
    async (folderId: number, newName: string): Promise<FileOpResult> => {
      const previousChildren = folderChildrenByParent;
      const previousDescendants = folderDescendantsByParent;
      const previousSelectedFolderInfo = selectedFolderInfo;
      // Optimistic: update folder name everywhere it appears
      setFolderChildrenByParent((current) => {
        let changed = false;
        const next: Record<number, FolderRecord[]> = {};
        for (const [parentId, children] of Object.entries(current)) {
          const updated = children.map((child) =>
            child.id === folderId ? { ...child, name: newName } : child
          );
          if (updated.some((child, idx) => child !== children[idx])) {
            changed = true;
          }
          next[Number(parentId)] = updated;
        }
        return changed ? next : current;
      });
      setFolderDescendantsByParent((current) => renameFolderInMap(current, folderId, newName));
      setSelectedFolderInfoState((current) =>
        current && current.id === folderId ? { ...current, name: newName } : current
      );
      try {
        await client.renameFileOp({ folderId, newName });
        folderDetailsCacheRef.current.delete(folderId);
        folderDetailsFetchedAtRef.current.delete(folderId);
        setFolderDetailsRefreshVersion((value) => value + 1);
        await loadLibrary();
        return { ok: true };
      } catch (cause) {
        setFolderChildrenByParent(previousChildren);
        setFolderDescendantsByParent(previousDescendants);
        setSelectedFolderInfoState(previousSelectedFolderInfo);
        const result = fileOpFailure(cause);
        return result;
      }
    },
    [client, folderChildrenByParent, folderDescendantsByParent, loadLibrary, selectedFolderInfo]
  );

  const moveItems = useCallback(
    async (input: {
      fileIds?: number[];
      folderIds?: number[];
      targetFolderId: number;
    }): Promise<FileOpResult> => {
      const fileIds = input.fileIds ?? [];
      const folderIds = input.folderIds ?? [];
      if (fileIds.length === 0 && folderIds.length === 0) {
        return { ok: true };
      }
      const previousMedia = media;
      const previousMediaSlots = mediaSlotsRef.current;
      const previousChildren = folderChildrenByParentRef.current;
      const previousDescendants = folderDescendantsByParentRef.current;
      const currentSelectedFolderId = selectedFolderIdRef.current;

      const extraFolders: FolderRecord[] = [];
      for (const items of Object.values(previousDescendants)) extraFolders.push(...items);
      for (const path of folderAncestorPathCacheRef.current.values()) extraFolders.push(...path);
      const parentsById = buildFolderParentMap(previousChildren, extraFolders);

      const affectedParentIds = new Set<number>([input.targetFolderId]);
      if (currentSelectedFolderId !== null) affectedParentIds.add(currentSelectedFolderId);
      for (const fileId of fileIds) {
        const record = mediaByIdRef.current.get(fileId);
        if (record) affectedParentIds.add(record.folderId);
      }
      for (const folderId of folderIds) {
        const parentId = parentsById.get(folderId);
        if (parentId != null) affectedParentIds.add(parentId);
      }
      if (folderIds.length > 0) {
        const targetParentId = parentsById.get(input.targetFolderId);
        if (targetParentId != null) affectedParentIds.add(targetParentId);
      }

      const targetInsideSelectedSubtree =
        currentSelectedFolderId !== null &&
        showChildFolderContentsRef.current &&
        isFolderDescendantOf(input.targetFolderId, currentSelectedFolderId, parentsById);

      // Optimistic: remove moved files when they leave the currently displayed scope
      if (
        fileIds.length > 0 &&
        input.targetFolderId !== currentSelectedFolderId &&
        !targetInsideSelectedSubtree
      ) {
        const movedSet = new Set(fileIds);
        mediaCursorByStartIndexRef.current.clear();
        setMedia((current) => current.filter((item) => !movedSet.has(item.id)));
        setMediaSlots((current) => {
          const next = new Map<number, MediaRecord>();
          for (const [slotIndex, item] of current) {
            if (!movedSet.has(item.id)) next.set(slotIndex, item);
          }
          return next;
        });
      }

      if (folderIds.length > 0) {
        const movedFolderSet = new Set(folderIds);
        const nextChildren: Record<number, FolderRecord[]> = {};
        for (const [parentKey, children] of Object.entries(previousChildren)) {
          nextChildren[Number(parentKey)] = children.filter(
            (child) => !movedFolderSet.has(child.id)
          );
        }
        folderChildrenByParentRef.current = nextChildren;
        setFolderChildrenByParent(nextChildren);
        const nextDescendants = removeFoldersFromMap(previousDescendants, folderIds);
        folderDescendantsByParentRef.current = nextDescendants;
        setFolderDescendantsByParent(nextDescendants);
      }

      try {
        const response = await client.moveFileOps({
          fileIds: fileIds.length > 0 ? fileIds : undefined,
          folderIds: folderIds.length > 0 ? folderIds : undefined,
          targetFolderId: input.targetFolderId
        });
        if (folderIds.length > 0) {
          folderAncestorPathCacheRef.current.clear();
          warmedAncestorFolderIdsRef.current.clear();
          folderDetailsCacheRef.current.clear();
          folderDetailsFetchedAtRef.current.clear();
          setFolderDetailsRefreshVersion((value) => value + 1);
          setFolderDescendantsByParent((current) => {
            const next = { ...current };
            for (const id of affectedParentIds) delete next[id];
            folderDescendantsByParentRef.current = next;
            return next;
          });
        }
        await loadLibrary();

        const parentsToReload = [...affectedParentIds].filter(
          (parentId) =>
            parentId === input.targetFolderId ||
            parentId in folderChildrenByParentRef.current ||
            expandedFolderIdsRef.current.has(parentId) ||
            selectedFolderIdRef.current === parentId
        );
        await Promise.all(
          parentsToReload.map((parentId) =>
            loadFolderChildren(parentId, {
              force: true,
              retainCount: folderChildrenByParentRef.current[parentId]?.length
            }).catch(() => undefined)
          )
        );
        if (
          folderIds.length > 0 &&
          currentSelectedFolderId !== null &&
          (folderIds.includes(currentSelectedFolderId) ||
            folderIds.some((id) => isFolderDescendantOf(currentSelectedFolderId, id, parentsById)))
        ) {
          await revealFolderPath(currentSelectedFolderId, { force: true }).catch(() => undefined);
        }
        return { ok: true, operations: response.operations };
      } catch (cause) {
        setMedia(previousMedia);
        setMediaSlots(previousMediaSlots);
        folderChildrenByParentRef.current = previousChildren;
        setFolderChildrenByParent(previousChildren);
        folderDescendantsByParentRef.current = previousDescendants;
        setFolderDescendantsByParent(previousDescendants);
        const result = fileOpFailure(cause);
        return result;
      }
    },
    [
      client,
      loadFolderChildren,
      loadLibrary,
      media,
      revealFolderPath
    ]
  );

  const deleteItems = useCallback(
    async (input: {
      fileIds?: number[];
      folderIds?: number[];
      permanent: boolean;
    }): Promise<FileOpResult> => {
      const fileIds = input.fileIds ?? [];
      const folderIds = input.folderIds ?? [];
      if (fileIds.length === 0 && folderIds.length === 0) {
        return { ok: true };
      }
      const previousMedia = media;
      const previousMediaSlots = mediaSlotsRef.current;
      const previousSelectedMediaId = selectedMediaId;
      const previousChildren = folderChildrenByParent;
      const previousDescendants = folderDescendantsByParent;

      // Optimistic: remove deleted items locally
      if (fileIds.length > 0) {
        const deletedSet = new Set(fileIds);
        mediaCursorByStartIndexRef.current.clear();
        setMedia((current) => current.filter((item) => !deletedSet.has(item.id)));
        setMediaSlots((current) => {
          const next = new Map<number, MediaRecord>();
          for (const [slotIndex, item] of current) {
            if (!deletedSet.has(item.id)) next.set(slotIndex, item);
          }
          return next;
        });
        if (selectedMediaId !== null && deletedSet.has(selectedMediaId)) {
          selectMedia(null);
        }
      }
      if (folderIds.length > 0) {
        setFolderChildrenByParent((current) => {
          const next: Record<number, FolderRecord[]> = {};
          for (const [parentId, children] of Object.entries(current)) {
            next[Number(parentId)] = children.filter((child) => !folderIds.includes(child.id));
          }
          return next;
        });
        setFolderDescendantsByParent((current) => removeFoldersFromMap(current, folderIds));
      }

      try {
        const response = await client.deleteFileOps({
          fileIds: fileIds.length > 0 ? fileIds : undefined,
          folderIds: folderIds.length > 0 ? folderIds : undefined,
          permanent: input.permanent
        });
        folderDetailsCacheRef.current.clear();
        folderDetailsFetchedAtRef.current.clear();
        setFolderDetailsRefreshVersion((value) => value + 1);
        if (folderIds.length > 0) {
          const deletedFolderSet = new Set(folderIds);
          commitFolderNavigationHistory((current) =>
            pruneNavigationHistory(
              current,
              (entry) => entry.folderId === null || !deletedFolderSet.has(entry.folderId)
            )
          );
        }
        await loadLibrary();
        return { ok: true, operations: response.operations };
      } catch (cause) {
        // Rollback
        setMedia(previousMedia);
        setMediaSlots(previousMediaSlots);
        selectMedia(previousSelectedMediaId);
        setFolderChildrenByParent(previousChildren);
        setFolderDescendantsByParent(previousDescendants);
        const result = fileOpFailure(cause);
        return result;
      }
    },
    [
      client,
      commitFolderNavigationHistory,
      folderChildrenByParent,
      folderDescendantsByParent,
      loadLibrary,
      media,
      selectedMediaId
    ]
  );

  const generateCurrentFolderThumbnailCache = useCallback(async () => {
    const scope = currentThumbnailCacheScope(false);
    if (!scope || scope.folderId === undefined) {
      return;
    }
    await enqueueThumbnailCacheLoop(scope, "staleOrMissing");
  }, [currentThumbnailCacheScope, enqueueThumbnailCacheLoop]);

  const generateCurrentTreeThumbnailCache = useCallback(async () => {
    const scope = currentThumbnailCacheScope(true);
    if (!scope || scope.folderId === undefined) {
      return;
    }
    await enqueueThumbnailCacheLoop(scope, "staleOrMissing");
  }, [currentThumbnailCacheScope, enqueueThumbnailCacheLoop]);

  const runGenerateAllThumbnailCache = useCallback(async (): Promise<boolean> => {
    const reportingAttempt = createReportingAttempt();
    // Whole-library generation walks the library with a keyset cursor: each
    // request scans one bounded window (Core returns `nextCursor`) and enqueues
    // the candidates in it. This keeps every writer job short so interactive
    // work interleaves, and makes the whole pass one scan total instead of the
    // O(files²) re-scan-from-the-start the folder-scoped loop would do over the
    // entire library. Progress comes from the separately-polled cache stats, so
    // we do not depend on per-batch stats here.
    thumbnailCacheActionControllerRef.current?.abort();
    const controller = new AbortController();
    thumbnailCacheActionControllerRef.current = controller;
    setThumbnailCacheActionBusy(true);
    let completed = false;
    try {
      await client.getActiveLibrary({ requestPriority: "background", signal: controller.signal });
      let afterFileId = 0;
      while (!controller.signal.aborted) {
        const response = await client.enqueueThumbnailCache(
          {
            refreshMode: "staleOrMissing",
            limit: MEDIA_WINDOW_MAX_LIMIT,
            afterFileId
          },
          { requestPriority: "background", signal: controller.signal }
        );
        if (response.nextCursor === undefined || response.nextCursor === null) {
          completed = !controller.signal.aborted;
          break;
        }
        afterFileId = response.nextCursor;
        await yieldToBrowser();
      }
      return completed;
    } catch (cause) {
      if (!isAbortError(cause)) {
        reportLibraryFailure(
          cause,
          "thumbnail-cache",
          "library",
          "generate-all-failed",
          reportingAttempt
        );
      }
      return false;
    } finally {
      if (thumbnailCacheActionControllerRef.current === controller) {
        thumbnailCacheActionControllerRef.current = null;
      }
      setThumbnailCacheActionBusy(false);
      void refreshThumbnailCacheStats({ requestPriority: "background" });
    }
  }, [
    client,
    createReportingAttempt,
    refreshThumbnailCacheStats,
    reportLibraryFailure
  ]);

  const generateAllThumbnailCache = useCallback(async () => {
    await runGenerateAllThumbnailCache();
  }, [runGenerateAllThumbnailCache]);

  // Whole-library background generation, only in "allPersist" mode. Keyed by
  // admitted library + runtime generation so it covers every root even when no
  // root is selected, only latches after a full cursor walk completes, and
  // re-triggers after scans, watcher changes, or cache clears.
  const generationMode = options.thumbnailGenerationMode ?? "renderedOnly";
  const lastObservedBrowseRevisionRef = useRef<number | null>(null);
  useEffect(() => {
    lastObservedBrowseRevisionRef.current = null;
    autoGenerateAllLatchedKeyRef.current = null;
    autoGenerateAllInFlightKeyRef.current = null;
  }, [libraryAdmission]);

  useEffect(() => {
    if (!libraryAdmission?.library || browseStatus?.revision === undefined) {
      return;
    }
    const prior = lastObservedBrowseRevisionRef.current;
    lastObservedBrowseRevisionRef.current = browseStatus.revision;
    if (scanActiveRootTask || browseStatus.counting) {
      return;
    }
    if (prior !== null && browseStatus.revision > prior) {
      scheduleAllPersistRetrigger();
    }
  }, [browseStatus?.counting, browseStatus?.revision, libraryAdmission, scanActiveRootTask, scheduleAllPersistRetrigger]);

  useEffect(() => {
    if (generationMode !== "allPersist") {
      autoGenerateAllLatchedKeyRef.current = null;
      autoGenerateAllInFlightKeyRef.current = null;
      return;
    }
    if (!libraryAdmission?.library || roots.length === 0) {
      return;
    }
    const latchKey = `${libraryAdmission.library.libraryUuid}:${libraryAdmission.runtimeGeneration}`;
    if (
      autoGenerateAllLatchedKeyRef.current === latchKey ||
      autoGenerateAllInFlightKeyRef.current === latchKey
    ) {
      return;
    }
    autoGenerateAllInFlightKeyRef.current = latchKey;
    void runGenerateAllThumbnailCache().then((completed) => {
      if (autoGenerateAllInFlightKeyRef.current === latchKey) {
        autoGenerateAllInFlightKeyRef.current = null;
      }
      if (completed && generationModeRef.current === "allPersist") {
        autoGenerateAllLatchedKeyRef.current = latchKey;
      }
    });
  }, [
    allPersistTriggerVersion,
    generationMode,
    libraryAdmission,
    roots.length,
    runGenerateAllThumbnailCache
  ]);

  // Cancel leftover bulk-priority queue ONLY when transitioning away from
  // "allPersist" to "renderedOnly"/"cacheOnly". Never cancel on startup or
  // admission in "renderedOnly" mode so manual "generate all" runs survive.
  const previousGenerationModeRef = useRef<ThumbnailGenerationMode | null>(null);
  useEffect(() => {
    if (!libraryAdmission?.library) {
      previousGenerationModeRef.current = null;
      return;
    }
    const previousMode = previousGenerationModeRef.current;
    previousGenerationModeRef.current = generationMode;
    if (previousMode !== "allPersist" || generationMode === "allPersist") {
      return;
    }
    const controller = new AbortController();
    void client
      .getActiveLibrary({ requestPriority: "background", signal: controller.signal })
      .then((snapshot) => {
        controller.signal.throwIfAborted();
        if (!snapshot.library
          || snapshot.library.libraryUuid !== libraryAdmission.library?.libraryUuid
          || snapshot.contextRevision !== libraryAdmission.contextRevision
          || snapshot.runtimeGeneration !== libraryAdmission.runtimeGeneration) return false;
        return client.cancelBulkThumbnailCache({ requestPriority: "background", signal: controller.signal }).then(() => true);
      })
      .then((cancelled) => {
        if (cancelled && !controller.signal.aborted) {
          void refreshThumbnailCacheStats({ requestPriority: "background" });
        }
      })
      .catch((cause) => {
        if (!isAbortError(cause)) {
          previousGenerationModeRef.current = "allPersist";
        }
      });
    return () => controller.abort();
  }, [client, generationMode, libraryAdmission, refreshThumbnailCacheStats]);

  // Receive delegated bulk thumbnail commands from the Settings window so long
  // cursor walks continue in the main window even if Settings is closed.
  useEffect(() => {
    const activeLibraryId = options.activeLibraryId ?? null;
    if (!activeLibraryId) {
      return;
    }
    return subscribeThumbnailBulkSync((message, ack) => {
      if (message.libraryId !== activeLibraryId) {
        return;
      }
      if (message.type === "start") {
        ack();
        if (message.scope && (message.scope.rootId !== undefined || message.scope.folderId !== undefined)) {
          void enqueueThumbnailCacheLoop(message.scope, "staleOrMissing");
        } else {
          void runGenerateAllThumbnailCache();
        }
      } else if (message.type === "retry") {
        ack();
        void enqueueThumbnailCacheLoop(message.scope ?? {}, "retryFailedAndStale");
      } else if (message.type === "stop") {
        thumbnailCacheActionControllerRef.current?.abort();
      } else if (message.type === "cleared") {
        persistedThumbnailSignaturesRef.current.clear();
        scheduleAllPersistRetrigger();
        void refreshThumbnailCacheStats({ requestPriority: "background" });
      }
    });
  }, [
    enqueueThumbnailCacheLoop,
    options.activeLibraryId,
    refreshThumbnailCacheStats,
    runGenerateAllThumbnailCache,
    scheduleAllPersistRetrigger
  ]);

  // Keep Notification Center thumbnail summary fresh after admission and while
  // bulk thumbnail work is active, without hammering the DB when idle.
  useEffect(() => {
    if (!libraryAdmission?.library) {
      return;
    }
    void refreshThumbnailCacheStats({ requestPriority: "background" });
  }, [libraryAdmission, refreshThumbnailCacheStats]);

  const activeBulkThumbnailWork =
    (thumbnailCacheStatsSnapshot?.stats.activeBulkTaskCount ?? 0) > 0 || thumbnailCacheActionBusy;
  useEffect(() => {
    if (!libraryAdmission?.library || !activeBulkThumbnailWork) {
      return;
    }
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) {
        return;
      }
      void refreshThumbnailCacheStats({ requestPriority: "background" });
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [activeBulkThumbnailWork, libraryAdmission, refreshThumbnailCacheStats]);

  const retryThumbnailCacheFailures = useCallback(async () => {
    await enqueueThumbnailCacheLoop(currentThumbnailCacheScope() ?? {}, "retryFailedAndStale");
  }, [currentThumbnailCacheScope, enqueueThumbnailCacheLoop]);

  const clearPersistentThumbnailCache = useCallback(async () => {
    const reportingAttempt = createReportingAttempt();
    try {
      setThumbnailCacheActionBusy(true);
      await client.clearThumbnailCache({ requestPriority: "interactive" });
      persistedThumbnailSignaturesRef.current.clear();
      await refreshThumbnailCacheStats();
    } catch (cause) {
      if (!isAbortError(cause)) {
        reportLibraryFailure(
          cause,
          "thumbnail-cache",
          "library",
          "clear-failed",
          reportingAttempt
        );
      }
    } finally {
      setThumbnailCacheActionBusy(false);
    }
  }, [
    client,
    createReportingAttempt,
    refreshThumbnailCacheStats,
    reportLibraryFailure
  ]);

  const knownCount = showChildFolderContents && loading
    ? selectedFolderId == null || selectedFolderId === selectedRoot?.rootFolderId
      ? selectedRoot?.fileCount
      : folders.find((folder) => folder.id === selectedFolderId)?.fileCount
    : undefined;
  return {
    roots,
    folders,
    media,
    mediaSlots,
    mediaGeneration: mediaPageGeneration.current,
    mediaTotalCount,
    inventoryCount: usesBrowseInventory ? browseStatus?.fileCount ?? knownCount : undefined,
    countingFiles: !searchActive && browseStatus?.counting,
    folderCoverRevision: browseStatus?.fileCount == null && !browseStatus?.counting
      ? browseStatus?.revision
      : undefined,
    loadedMediaRanges,
    showChildFolderContents,
    canNavigateFolderBack: folderNavigationHistory.index > 0,
    canNavigateFolderForward:
      folderNavigationHistory.index >= 0 &&
      folderNavigationHistory.index < folderNavigationHistory.entries.length - 1,
    selectedRootId,
    selectedFolderId,
    selectedFolderInfo: effectiveSelectedFolderInfo,
    selectedFolderDetails:
      inspectedFolderId === null
        ? null
        : selectedFolderDetails?.folderId === inspectedFolderId
          ? selectedFolderDetails
          : folderDetailsCacheRef.current.get(inspectedFolderId) ?? null,
    selectedMediaId,
    selectedMedia,
    selectedMediaDetails:
      selectedMediaId === null
        ? null
        : selectedMediaDetails?.fileId === selectedMediaId
          ? selectedMediaDetails
          : mediaDetailsCacheRef.current.get(selectedMediaId) ?? null,
    selectedMetadata:
      selectedMediaId === null
        ? null
        : selectedMetadata?.fileId === selectedMediaId
          ? selectedMetadata
          : userMetadataCacheRef.current.get(selectedMediaId) ?? null,
    folderChildrenByParent,
    folderDescendantsByParent,
    updateFolderAppearance,
    updateRootAppearance,
    getDirectorySort,
    updateDirectorySort,
    reorderFolderChildren,
    folderChildNextCursorByParent,
    expandedFolderIds,
    loadingFolderIds,
    failedFolderIds,
    loadingFolderDescendantIds,
    loadingMoreFolderIds,
    loading,
    switching,
    loadingMoreMedia,
    mediaHasMore,
    thumbnailStatesByMediaId: freshThumbnailStatesByMediaId,
    addingRoot,
    rescanningRootIds,
    scanningRootIds,
    scanningFolderIds,
    runningInteractiveFolderIds,
    scanActive,
    tags,
    tagsById,
    searchState,
    debouncedSearchQuery: debouncedQ,
    searchActive,
    metadataSaving,
    folderMetadataSaving,
    lastScan,
    diagnostics,
    diagnosticsProbed,
    thumbnailCacheStats: thumbnailCacheStatsSnapshot?.stats ?? null,
    thumbnailCacheStatsLibraryId: thumbnailCacheStatsSnapshot?.libraryId ?? null,
    thumbnailCacheStatsLibraryName: thumbnailCacheStatsSnapshot?.libraryName ?? null,
    thumbnailCacheStatsLoading,
    thumbnailCacheActionBusy,
    refreshThumbnailCacheStats,
    generateCurrentFolderThumbnailCache,
    generateCurrentTreeThumbnailCache,
    generateAllThumbnailCache,
    retryThumbnailCacheFailures,
    clearThumbnailCache: clearPersistentThumbnailCache,
    createWebLink,
    renameFile,
    renameFolder,
    moveItems,
    deleteItems,
    setSelectedRootId: (rootId: number) => {
      const root = rootsRef.current.find((item) => item.id === rootId);
      const rootFolderId = root?.rootFolderId ?? null;
      selectLibraryFolder({ rootId, folderId: rootFolderId });
    },
    setSelectedFolder: (folder: FolderRecord) => {
      selectLibraryFolder({
        rootId: folder.rootId,
        folderId: folder.id,
        hasChildren: folder.hasChildren
      });
    },
    setSelectedFolderInfo: (folder: FolderRecord | null) => {
      setSelectedFolderInfoState(folder);
      selectedMediaIdRef.current = null;
      selectMedia(null);
    },
    navigateFolderBack: () => navigateFolderHistory(-1),
    navigateFolderForward: () => navigateFolderHistory(1),
    recordPreviewHistory,
    toggleShowChildFolderContents: () => {
      const nextShowChildFolderContents = !showChildFolderContentsRef.current;
      showChildFolderContentsRef.current = nextShowChildFolderContents;
      setShowChildFolderContents(nextShowChildFolderContents);
      if (selectedRootIdRef.current !== null) {
        pushFolderNavigationEntry({
          rootId: selectedRootIdRef.current,
          folderId: selectedFolderIdRef.current,
          showChildFolderContents: nextShowChildFolderContents,
          selectedMediaId: selectedMediaIdRef.current,
          previewOpen: previewOpenHistoryRef.current
        });
      }
      prepareNavigationMediaReload({ preserveFolders: true });
      void reloadCurrentMedia({
        rootId: selectedRootIdRef.current ?? undefined,
        folderId: selectedFolderIdRef.current,
        includeDescendants: nextShowChildFolderContents,
        setLoadingState: true,
        selectFirst: false
      }).catch(() => undefined);
    },
    setSelectedMediaId: (mediaId: number | null) => {
      if (mediaId !== null) {
        setSelectedFolderInfoState(null);
      }
      selectedMediaIdRef.current = mediaId;
      selectMedia(mediaId);
      if (!restoringHistoryRef.current) {
        commitFolderNavigationHistory((current) =>
          updateCurrentNavigationEntry(current, { selectedMediaId: mediaId })
        );
      }
    },
    requestThumbnailStates,
    setExtraVisibleThumbnailIds,
    requestMediaWindow,
    requestFolderChildren: loadFolderChildren,
    runPathAction,
    resolveItemPathSync,
    warmFolderAncestors,
    refreshFolder,
    revealFolderPath,
    locateMedia,
    expandFolder,
    expandFolderRecursive,
    collapseFolderRecursive,
    toggleFolderExpandedRecursive,
    toggleFolderExpanded: (folderId: number) => {
      const reportingAttempt = createReportingAttempt();
      setExpandedFolderIds((current) => {
        const next = new Set(current);
        if (next.has(folderId)) {
          next.delete(folderId);
        } else {
          next.add(folderId);
          void loadFolderChildren(folderId).catch((cause) => {
            reportLibraryFailure(
              cause,
              "folder-load",
              `folder:${folderId}`,
              "expand-load-failed",
              reportingAttempt
            );
          });
        }
        return next;
      });
    },
    loadMoreFolderChildren,
    loadMoreMedia,
    rescanRoot,
    removeRoot,
    listRootExclusions,
    listRootExclusionCandidates,
    addRootExclusion,
    removeRootExclusion,
    refresh,
    addRoot,
    setQ,
    applyFilters,
    setSort,
    updateMetadata,
    updateFolderMetadata,
    addFolderTag,
    removeFolderTag,
    transformImage,
    setCustomThumbnail,
    saveTextPreview,
    setFileTags,
    addFileTag,
    removeFileTag,
    createTag,
    deleteTag
  };
}

function appendUniqueMedia(current: MediaRecord[], incoming: MediaRecord[]): MediaRecord[] {
  if (incoming.length === 0) {
    return current;
  }

  const next = [...current];
  const indexById = new Map(current.map((item, index) => [item.id, index]));
  let changed = false;
  for (const item of incoming) {
    const existingIndex = indexById.get(item.id);
    if (existingIndex === undefined) {
      indexById.set(item.id, next.length);
      next.push(item);
      changed = true;
    } else if (next[existingIndex] !== item) {
      next[existingIndex] = item;
      changed = true;
    }
  }
  return changed ? next : current;
}

function yieldToBrowser(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, 0);
  });
}

function abortAllControllers<K>(controllers: Map<K, AbortController>): void {
  for (const controller of controllers.values()) {
    controller.abort();
  }
  controllers.clear();
}

function isAbortError(cause: unknown): boolean {
  return cause instanceof Error && cause.name === "AbortError";
}

function mediaPageRequestKey(
  rootId: number,
  folderId: number | undefined,
  cursor: string,
  includeDescendants = false,
  generation?: number
): string {
  return [
    generation ?? "current",
    rootId,
    folderId ?? "root",
    includeDescendants ? "recursive" : "direct",
    cursor
  ].join(":");
}

function folderChildPageRequestKey(folderId: number, cursor: string): string {
  return [folderId, cursor].join(":");
}

function clearFolderChildPageKeys(keys: Set<string>, folderId: number): void {
  const prefix = `${folderId}:`;
  for (const key of keys) {
    if (key.startsWith(prefix)) {
      keys.delete(key);
    }
  }
}

function emptyUserMetadataRecord(fileId: number): UserMetadataRecord {
  return {
    favorite: false,
    fileId,
    links: [],
    note: null,
    rating: null,
    tagIds: [],
    updatedAt: Date.now()
  };
}

function confirmedMetadataPatch(
  requestedPatch: UserMetadataUpdate,
  record: UserMetadataRecord
): UserMetadataUpdate {
  const confirmed: UserMetadataUpdate = {};
  if ("rating" in requestedPatch) confirmed.rating = record.rating;
  if ("favorite" in requestedPatch) confirmed.favorite = record.favorite;
  if ("note" in requestedPatch) confirmed.note = record.note;
  if ("links" in requestedPatch) confirmed.links = record.links ?? [];
  return confirmed;
}

function emptyThumbnailPriorityScope(): ThumbnailPriorityScope {
  return {
    selected: [],
    visible: [],
    ahead: []
  };
}

function normalizeThumbnailScopeMediaIds(
  mediaIds: number[],
  priority: ThumbnailRequestPriority,
  selectedMediaId: number | null
): number[] {
  return [...new Set(mediaIds)]
    .filter((mediaId) => Number.isFinite(mediaId))
    .filter((mediaId) => priority === "selected" || mediaId !== selectedMediaId);
}

function nextThumbnailPriorityScope(
  current: ThumbnailPriorityScope,
  priority: ThumbnailRequestPriority,
  mediaIds: number[],
  selectedMediaId: number | null
): ThumbnailPriorityScope {
  if (priority === "background") {
    return current;
  }
  return {
    ...current,
    [priority]: normalizeThumbnailScopeMediaIds(mediaIds, priority, selectedMediaId)
  };
}

function thumbnailPriorityScopeRequestKey(input: {
  rootId: number;
  selectedFileIds: number[];
  visibleFileIds: number[];
  aheadFileIds: number[];
  retainedFileIds?: number[];
  generationMode?: string;
}): string {
  // Sort each id list so a set-order difference doesn't look like a scope
  // change (which would re-fire the sync needlessly). retained/mode are part of
  // the key so a retention change or mode switch DOES re-sync.
  const sorted = (ids: number[] | undefined) => [...(ids ?? [])].sort((a, b) => a - b);
  return JSON.stringify({
    rootId: input.rootId,
    selectedFileIds: sorted(input.selectedFileIds),
    visibleFileIds: sorted(input.visibleFileIds),
    aheadFileIds: sorted(input.aheadFileIds),
    retainedFileIds: sorted(input.retainedFileIds),
    generationMode: input.generationMode ?? null
  });
}

function mergeThumbnailStates(
  current: Record<number, ThumbnailResponse>,
  nextStates: Record<number, ThumbnailResponse>
): Record<number, ThumbnailResponse> {
  let next = current;
  for (const [mediaId, thumbnail] of Object.entries(nextStates)) {
    const key = Number(mediaId);
    const mergedThumbnail = pickPreferredThumbnailResponse(current[key], thumbnail);
    if (current[key] !== mergedThumbnail) {
      if (next === current) next = { ...current };
      next[key] = mergedThumbnail;
    }
  }
  return next;
}

function filterFreshThumbnailStates(
  current: Record<number, ThumbnailResponse>,
  mediaById: Map<number, MediaRecord>,
  signaturesByMediaId: Record<number, string>
): Record<number, ThumbnailResponse> {
  let changed = false;
  const next: Record<number, ThumbnailResponse> = {};
  for (const [mediaId, thumbnail] of Object.entries(current)) {
    const key = Number(mediaId);
    const mediaRecord = mediaById.get(key);
    if (
      mediaRecord &&
      signaturesByMediaId[key] === mediaContentSignature(mediaRecord) &&
      isFreshThumbnailForMediaRecord(mediaRecord, thumbnail)
    ) {
      next[key] = thumbnail;
    } else {
      changed = true;
      delete signaturesByMediaId[key];
    }
  }
  return changed ? next : current;
}

function renameFolderInMap(
  current: Record<number, FolderRecord[]>,
  folderId: number,
  newName: string
): Record<number, FolderRecord[]> {
  let changed = false;
  const next: Record<number, FolderRecord[]> = {};
  for (const [parentId, children] of Object.entries(current)) {
    const updated = children.map((child) =>
      child.id === folderId ? { ...child, name: newName } : child
    );
    if (updated.some((child, index) => child !== children[index])) {
      changed = true;
    }
    next[Number(parentId)] = updated;
  }
  return changed ? next : current;
}

function removeFoldersFromMap(
  current: Record<number, FolderRecord[]>,
  folderIds: number[]
): Record<number, FolderRecord[]> {
  const folderIdSet = new Set(folderIds);
  let changed = false;
  const next: Record<number, FolderRecord[]> = {};
  for (const [parentId, children] of Object.entries(current)) {
    const updated = children.filter((child) => !folderIdSet.has(child.id));
    if (updated.length !== children.length) {
      changed = true;
    }
    next[Number(parentId)] = updated;
  }
  return changed ? next : current;
}

function latestFailedThumbnailTaskForFile(tasks: TaskRecord[], fileId: number): TaskRecord | null {
  return (
    tasks
      .filter(
        (task) => task.kind === "thumbnail" && task.fileId === fileId && task.status === "failed"
      )
      .sort((left, right) => right.id - left.id)[0] ?? null
  );
}

function optimisticQueuedThumbnail(fileId: number): ThumbnailResponse {
  return {
    fileId,
    target: "grid_320",
    state: "queued",
    shortSidePx: 320,
    outputFormat: "image/webp",
    width: null,
    height: null,
    byteSize: null,
    servedBy: null,
    asset: null,
    error: null,
    updatedAt: null
  };
}

function explicitMediaThumbnailState(
  value: string | null | undefined
): ThumbnailResponse["state"] | null {
  if (
    value === "pending" ||
    value === "queued" ||
    value === "ready" ||
    value === "failed" ||
    value === "skipped_small"
  ) {
    return value;
  }
  return null;
}

function shouldRepollThumbnailState(
  mediaRecord: MediaRecord,
  thumbnail: ThumbnailResponse | undefined
): boolean {
  if (!shouldRequestThumbnailState(mediaRecord)) {
    return false;
  }
  return thumbnail?.state === undefined || thumbnail.state === "pending" || thumbnail.state === "queued";
}

function isTaskActive(task: TaskRecord): boolean {
  return task.status === "pending" || task.status === "running";
}

function buildSearchParams(
  state: SearchState,
  debouncedQ: string,
  scope: {
    rootId: number;
    folderId: number | undefined;
    includeDescendants: boolean;
    cursor?: string;
    offset?: number;
    limit: number;
  }
): SearchParams {
  const params: SearchParams = {
    extensions: state.extensions,
    excludedExtensions: state.excludedExtensions,
    excludedFileTerms: state.excludedFileTerms,
    excludedFolderTerms: state.excludedFolderTerms,
    minBytes: state.minBytes,
    maxBytes: state.maxBytes,
    modifiedSince: state.modifiedSince,
    untagged: state.untagged,
    unrated: state.unrated,
    rootId: scope.rootId,
    limit: scope.limit,
    sort: state.sort
  };
  if (scope.cursor) params.cursor = scope.cursor;
  if (typeof scope.offset === "number") params.offset = scope.offset;
  if (scope.folderId !== undefined) {
    params.folderId = scope.folderId;
    params.includeDescendants = scope.includeDescendants;
  }
  const q = debouncedQ.trim();
  if (q) params.q = q;
  if (state.fileGroups?.length === 1 && state.fileGroups[0] === "video") {
    params.kind = "video";
  } else if (state.fileGroups?.length) {
    params.fileGroups = state.fileGroups;
  }
  if (state.minRating !== undefined) params.minRating = state.minRating;
  if (state.favorite !== undefined) params.favorite = state.favorite;
  if (state.tagIds.length > 0) params.tagIds = [...state.tagIds];
  return params;
}

function errorMessage(cause: unknown): string {
  if (cause instanceof ReportedLibraryFailure) {
    return errorMessage(cause.originalCause);
  }
  if (cause instanceof Error) {
    return cause.message;
  }
  return typeof cause === "string" ? cause : "Core request failed";
}

function sameLibraryContext(
  left: NotificationLibraryContext | null,
  right: NotificationLibraryContext | null
): boolean {
  return left?.libraryId === right?.libraryId && left?.libraryName === right?.libraryName;
}

function fileOpFailure(cause: unknown): FileOpResult {
  if (cause instanceof CoreApiError) {
    const body = cause.body;
    let code: string | undefined;
    let message: string | undefined;
    if (body && typeof body === "object") {
      const record = body as Record<string, unknown>;
      if (typeof record.code === "string") code = record.code;
      if (typeof record.error === "string") message = record.error;
      else if (typeof record.message === "string") message = record.message;
    }
    return {
      ok: false,
      code,
      message: message ?? `Request failed (${cause.status})`
    };
  }
  return {
    ok: false,
    message: errorMessage(cause)
  };
}

export function readStoredShowChildFolderContents(): boolean {
  try {
    return window.localStorage.getItem(SHOW_SUBFOLDER_CONTENTS_STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
}

export function storeShowChildFolderContents(value: boolean): void {
  try {
    window.localStorage.setItem(SHOW_SUBFOLDER_CONTENTS_STORAGE_KEY, value ? "1" : "0");
    window.dispatchEvent(new CustomEvent(SHOW_SUBFOLDER_CONTENTS_CHANGED_EVENT));
  } catch {
    // Ignore storage failures.
  }
}
