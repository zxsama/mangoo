import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { FolderRecord, MediaRecord } from "@mangoo/core-client";
import type { LibraryState } from "../../core/useLibraryData";
import {
  collapseFolderBranchExpandedIds,
  expandFolderBranchExpandedIds
} from "../../core/folderTreeState";
import { shouldRequestThumbnailState } from "../../core/mediaResources";
import { prefersReducedMotion } from "../../core/motion";
import {
  MediaGrid,
  MediaGridRefreshIndicator,
  type MediaGridFolderEnterTransition,
  type MediaGridFolderSection,
  type MediaGridViewTransition,
  type MediaGridViewTransitionPhase,
  type MediaGridViewTransitionScope
} from "../media-grid/MediaGrid";
import { resolveLibraryViewTransitionScope } from "./viewTransitionScope";
import type { LibraryGridPreferences } from "../media-grid/gridPreferences";
import {
  DEFAULT_FOLDER_COVER_STACKED,
  DEFAULT_FOLDER_LAYOUT_MODE,
  type FolderLayoutMode,
  type LibraryLayoutMode
} from "../media-grid/layoutMode";
import { CentralPreviewStage } from "../preview/CentralPreviewStage";
import type {
  DoublePageDirection,
  PreviewReadingMode
} from "../preview/previewReadingMode";
import type { PreviewRenderFilter } from "../preview/previewRenderSettings";
import type { PreviewImageTransform } from "../preview/previewImageTransform";
import { InspectorMetadata } from "../preview/InspectorMetadata";
import { PreviewPanel, type DoublePageInspectorEntry } from "../preview/PreviewPanel";
import { X } from "../../design/icons";
import { describeActiveFilters } from "./FilterMenu";
import { SubfolderCard, SubfolderStrip } from "./SubfolderStrip";
import { buildVisibleSubfolderEntries } from "./subfolderHierarchy";
import { useFolderCovers } from "./useFolderCovers";
import {
  isUsableImageCoverCandidate,
  rankFolderCoverCandidates
} from "./folderCoverSelection";
import type { InlineRenameSession } from "../file-ops/InlineRenameInput";
import type { MediaGridLocateRequest } from "../../app/mediaFocusWorkflow";

const AHEAD_THUMBNAIL_ROW_COUNT = 4;
const DOUBLE_PAGE_COMPANION_THUMBNAIL_REPOLL_MS = 180;
const SUBFOLDER_CHILD_PROBE_LIMIT = 12;
const SUBFOLDER_RECURSIVE_EXPAND_CONCURRENCY = 6;
const EMPTY_FOLDER_COVER_MEDIA: MediaRecord[] = [];
const EMPTY_FOLDER_COVER_TARGETS: FolderRecord[] = [];
export const SUBFOLDER_RECURSIVE_EXPAND_MAX_FOLDERS = 120;
export const SUBFOLDER_RECURSIVE_EXPAND_MAX_REVEALED_ITEMS = 600;
const SUBFOLDER_STRIP_COLLAPSED_STORAGE_KEY = "mangoo.library.subfolder-strip-collapsed";

export interface RecursiveSubfolderCommand {
  folderId: number;
  action: "expand" | "collapse";
  requestId: number;
}

interface LibraryViewProps {
  activeLibraryId?: string | null;
  folderCoverStacked?: boolean;
  folderEnterTransition?: MediaGridFolderEnterTransition | null;
  folderLayoutMode?: FolderLayoutMode;
  gridPreferences: LibraryGridPreferences;
  inlineRename?: InlineRenameSession | null;
  library: LibraryState;
  layoutMode: LibraryLayoutMode;
  previewOpen: boolean;
  recursiveSubfolderCommand?: RecursiveSubfolderCommand | null;
  sidebarLayoutTransitionKey: string;
  mediaLocateRequest?: MediaGridLocateRequest | null;
  onMediaLocateSettled?: (requestId: string, ok: boolean) => void;
  onEnterFolderFromCover?: (folder: FolderRecord) => void;
  onLocateFolder: (folderId: number) => void;
  onOpenPreview: (mediaId: number) => void;
  onClosePreview: () => void;
  onPreviewPrevious: () => void;
  onPreviewNext: () => void;
  onPreviewMediaSettled: (mediaId: number) => void;
  onMeasuredMediaDimensions?: (mediaId: number, size: { width: number; height: number }) => void;
  onActiveVideoElementChange?: (element: HTMLVideoElement | null) => void;
  onScrubTo: (index: number) => void;
  onToggleScrubberPinned: () => void;
  onScrubberDraggingChange?: (dragging: boolean) => void;
  scrubberCurrent: number;
  scrubberEnabled?: boolean;
  scrubberPinned: boolean;
  scrubberTotal: number;
  scrubberDragging?: boolean;
  onPreviewViewStateChange: (state: { mode: "fit-long-edge" | "actual"; scale: number }) => void;
  previewViewState: { mode: "fit-long-edge" | "actual"; scale: number };
  previewRenderFilter?: PreviewRenderFilter;
  previewReadingMode?: PreviewReadingMode;
  previewDoublePageDirection?: DoublePageDirection;
  previewDoublePageCoverSolo?: boolean;
  previewPreservePosition?: boolean;
  previewImageTransform?: PreviewImageTransform;
  suppressPreviewTransformAnimation?: boolean;
  videoFullscreen?: boolean;
  videoFullscreenTargetMedia?: MediaRecord | null;
  onToggleVideoFullscreen?: (targetMedia?: MediaRecord | null) => void;
  onExitVideoFullscreen?: () => void;
  onPreviewMediaFrameReady?: (mediaId: number, contentVersion: string | null) => void;
  renderPreviewPageOverlay?: (media: MediaRecord) => ReactNode;
  onPreviewCommandChange: (commands: {
    reset: () => void;
    toggleActualSize: () => void;
  } | null) => void;
  onMediaContextMenu?: (event: {
    item: MediaRecord;
    x: number;
    y: number;
    shiftKey: boolean;
    fromPreview?: boolean;
  }) => void;
  onFolderContextMenu?: (event: {
    folder: FolderRecord;
    x: number;
    y: number;
    shiftKey: boolean;
    surface?: "grid" | "sidebar";
  }) => void;
}

export function LibraryView({
  activeLibraryId = null,
  folderCoverStacked = DEFAULT_FOLDER_COVER_STACKED,
  folderEnterTransition = null,
  folderLayoutMode = DEFAULT_FOLDER_LAYOUT_MODE,
  gridPreferences,
  inlineRename = null,
  library,
  layoutMode,
  onClosePreview,
  onEnterFolderFromCover,
  onFolderContextMenu,
  onLocateFolder,
  mediaLocateRequest,
  onMediaLocateSettled,
  onMediaContextMenu,
  onOpenPreview,
  onPreviewCommandChange,
  onPreviewMediaFrameReady,
  onPreviewMediaSettled,
  onMeasuredMediaDimensions,
  onActiveVideoElementChange,
  onScrubTo,
  onToggleScrubberPinned,
  onScrubberDraggingChange,
  scrubberCurrent,
  scrubberEnabled = true,
  scrubberPinned,
  scrubberTotal,
  scrubberDragging,
  onPreviewNext,
  onPreviewPrevious,
  onPreviewViewStateChange,
  previewViewState,
  previewRenderFilter,
  previewReadingMode,
  previewDoublePageDirection,
  previewDoublePageCoverSolo,
  previewPreservePosition,
  previewImageTransform,
  suppressPreviewTransformAnimation,
  videoFullscreen = false,
  videoFullscreenTargetMedia = null,
  onToggleVideoFullscreen,
  onExitVideoFullscreen,
  renderPreviewPageOverlay,
  previewOpen,
  recursiveSubfolderCommand,
  sidebarLayoutTransitionKey
}: LibraryViewProps) {
  return (
    <>
      <LibraryCenterPane
        activeLibraryId={activeLibraryId}
        folderCoverStacked={folderCoverStacked}
        folderEnterTransition={folderEnterTransition}
        folderLayoutMode={folderLayoutMode}
        gridPreferences={gridPreferences}
        inlineRename={inlineRename}
        library={library}
        layoutMode={layoutMode}
        onClosePreview={onClosePreview}
        onEnterFolderFromCover={onEnterFolderFromCover}
        onFolderContextMenu={onFolderContextMenu}
        onLocateFolder={onLocateFolder}
        mediaLocateRequest={mediaLocateRequest}
        onMediaLocateSettled={onMediaLocateSettled}
        onMediaContextMenu={onMediaContextMenu}
        onOpenPreview={onOpenPreview}
        onPreviewCommandChange={onPreviewCommandChange}
        onPreviewMediaFrameReady={onPreviewMediaFrameReady}
        onPreviewMediaSettled={onPreviewMediaSettled}
        onMeasuredMediaDimensions={onMeasuredMediaDimensions}
        onActiveVideoElementChange={onActiveVideoElementChange}
        onScrubTo={onScrubTo}
        onToggleScrubberPinned={onToggleScrubberPinned}
        onScrubberDraggingChange={onScrubberDraggingChange}
        scrubberCurrent={scrubberCurrent}
        scrubberEnabled={scrubberEnabled}
        scrubberPinned={scrubberPinned}
        scrubberTotal={scrubberTotal}
        scrubberDragging={scrubberDragging}
        onPreviewNext={onPreviewNext}
        onPreviewPrevious={onPreviewPrevious}
        onPreviewViewStateChange={onPreviewViewStateChange}
        previewViewState={previewViewState}
        previewRenderFilter={previewRenderFilter}
        previewReadingMode={previewReadingMode}
        previewDoublePageDirection={previewDoublePageDirection}
        previewDoublePageCoverSolo={previewDoublePageCoverSolo}
        previewPreservePosition={previewPreservePosition}
        previewImageTransform={previewImageTransform}
        suppressPreviewTransformAnimation={suppressPreviewTransformAnimation}
        videoFullscreen={videoFullscreen}
        videoFullscreenTargetMedia={videoFullscreenTargetMedia}
        onToggleVideoFullscreen={onToggleVideoFullscreen}
        onExitVideoFullscreen={onExitVideoFullscreen}
        renderPreviewPageOverlay={renderPreviewPageOverlay}
        previewOpen={previewOpen}
        recursiveSubfolderCommand={recursiveSubfolderCommand}
        sidebarLayoutTransitionKey={sidebarLayoutTransitionKey}
      />
      <LibraryInspectorPane library={library} previewOpen={previewOpen} />
    </>
  );
}

export function LibraryCenterPane({
  activeLibraryId = null,
  folderCoverStacked = DEFAULT_FOLDER_COVER_STACKED,
  folderEnterTransition = null,
  folderLayoutMode = DEFAULT_FOLDER_LAYOUT_MODE,
  gridPreferences,
  inlineRename = null,
  library,
  layoutMode,
  onClosePreview,
  onEnterFolderFromCover,
  onFolderContextMenu,
  onLocateFolder,
  mediaLocateRequest,
  onMediaLocateSettled,
  onMediaContextMenu,
  onOpenPreview,
  onPreviewCommandChange,
  onPreviewMediaFrameReady,
  onPreviewMediaSettled,
  onMeasuredMediaDimensions,
  onActiveVideoElementChange,
  onPreviewNext,
  onPreviewPrevious,
  onPreviewViewStateChange,
  onScrubTo,
  onToggleScrubberPinned,
  onScrubberDraggingChange,
  previewViewState,
  previewRenderFilter,
  previewReadingMode,
  previewDoublePageDirection,
  previewDoublePageCoverSolo,
  previewPreservePosition,
  previewImageTransform,
  suppressPreviewTransformAnimation,
  videoFullscreen = false,
  videoFullscreenTargetMedia = null,
  onToggleVideoFullscreen,
  onExitVideoFullscreen,
  renderPreviewPageOverlay,
  previewOpen,
  recursiveSubfolderCommand,
  scrubberCurrent,
  scrubberEnabled = true,
  scrubberPinned,
  scrubberTotal,
  scrubberDragging,
  sidebarLayoutTransitionKey
}: LibraryViewProps) {
  const selectedRoot = library.roots.find((root) => root.id === library.selectedRootId) ?? null;
  const selectedRootInitialScanPending =
    selectedRoot !== null && (selectedRoot.rootFolderId === null || selectedRoot.lastScanAt == null);
  const activeInteractiveFolderIds = library.runningInteractiveFolderIds ?? library.scanningFolderIds;
  const selectedMedia = library.selectedMedia;
  const previewMedia = previewOpen && selectedMedia ? selectedMedia : null;
  const filterTransitionKey = useMemo(
    () =>
      JSON.stringify({
        active: library.searchActive,
        q: (library.debouncedSearchQuery ?? library.searchState.q).trim(),
        fg: library.searchState.fileGroups ?? null,
        ext: library.searchState.extensions ?? null,
        exExt: library.searchState.excludedExtensions ?? null,
        exFile: library.searchState.excludedFileTerms ?? null,
        exDir: library.searchState.excludedFolderTerms ?? null,
        minB: library.searchState.minBytes ?? null,
        maxB: library.searchState.maxBytes ?? null,
        mod: library.searchState.modifiedSince ?? null,
        minR: library.searchState.minRating ?? null,
        unr: Boolean(library.searchState.unrated),
        fav: library.searchState.favorite ?? null,
        unt: Boolean(library.searchState.untagged),
        tags: library.searchState.tagIds,
        sort: library.searchState.sort
      }),
    [library.debouncedSearchQuery, library.searchActive, library.searchState]
  );
  const mediaScrollKey = library.searchActive
    ? `search:${activeLibraryId ?? "lib"}:${layoutMode}:${library.selectedRootId ?? "root"}:${library.selectedFolderId ?? "folder"}:${library.showChildFolderContents ? "desc" : "direct"}:${filterTransitionKey}`
    : mediaScrollPositionKey(
        activeLibraryId,
        layoutMode,
        library.selectedRootId,
        library.selectedFolderId,
        library.showChildFolderContents
      );
  const [subfolderStripCollapsed, setSubfolderStripCollapsed] = useState<boolean>(() =>
    readStoredSubfolderStripCollapsed()
  );
  const [showSearchFolders, setShowSearchFolders] = useState(false);
  const foldersCollapsed = library.searchActive ? !showSearchFolders : subfolderStripCollapsed;
  useEffect(() => setShowSearchFolders(false), [library.searchActive, library.selectedFolderId, library.selectedRootId]);

  const [folderCoverPriorityIndexes, setFolderCoverPriorityIndexes] = useState<number[]>([]);
  const [expandedSubfolderIds, setExpandedSubfolderIds] = useState<Set<number>>(() => new Set());
  const [newlyExpandedFolderIds, setNewlyExpandedFolderIds] = useState<Set<number>>(() => new Set());
  const folderToggleAnchorTokenRef = useRef(0);
  const [folderToggleAnchor, setFolderToggleAnchor] = useState<{
    folderKey: number;
    token: number;
  } | null>(null);
  const armFolderToggleAnchor = useCallback((folderId: number) => {
    folderToggleAnchorTokenRef.current += 1;
    setFolderToggleAnchor({
      folderKey: folderId,
      token: folderToggleAnchorTokenRef.current
    });
  }, []);
  const previousVisibleSubfolderContextRef = useRef<{
    folderId: number | null;
    visibleIds: Set<number>;
  }>({ folderId: null, visibleIds: new Set() });
  const newlyExpandedClearTimerRef = useRef<number | null>(null);
  // Dedup which subfolders we've already asked to load children / paginate for.
  // The probe + load-more effects below depend on the very state their loads
  // mutate (folderChildrenByParent / loadingFolderIds / cursors), so without a
  // request dedup every completed load re-triggers them and they re-issue —
  // an unbounded feedback cascade that hit React's update-depth limit and froze
  // the grid. These refs make effect re-runs idempotent: a folder/page is
  // requested at most once, so re-runs do no work. Cleared on folder/mode change.
  const probedChildFolderIdsRef = useRef<Set<number>>(new Set());
  const requestedLoadMorePagesRef = useRef<Set<string>>(new Set());
  const subfolderRecursiveExpandAbortRef = useRef<AbortController | null>(null);
  const folderChildrenByParentRef = useRef(library.folderChildrenByParent);
  folderChildrenByParentRef.current = library.folderChildrenByParent;
  const currentFolderId = library.selectedFolderId ?? selectedRoot?.rootFolderId ?? null;
  const excludedFolderTerms = library.searchState.excludedFolderTerms;
  const currentFolderRelativePrefix = useMemo(() => {
    if (!excludedFolderTerms?.length || currentFolderId === null) {
      return "";
    }
    const byId = new Map<number, FolderRecord>();
    for (const folder of library.folders) byId.set(folder.id, folder);
    for (const children of Object.values(library.folderChildrenByParent)) {
      for (const folder of children) byId.set(folder.id, folder);
    }
    const segments: string[] = [];
    const seen = new Set<number>();
    let cursor: number | null = currentFolderId;
    while (cursor !== null && !seen.has(cursor)) {
      seen.add(cursor);
      const record = byId.get(cursor);
      if (!record || record.parentId === null) break;
      segments.push(record.name);
      cursor = record.parentId;
    }
    segments.reverse();
    return segments.join("/");
  }, [currentFolderId, excludedFolderTerms, library.folderChildrenByParent, library.folders]);
  const rawVisibleSubfolderEntries = useMemo(() => {
    const normalizedTerms = excludedFolderTerms?.length
      ? excludedFolderTerms.map((term) => term.toLowerCase())
      : null;
    return buildVisibleSubfolderEntries({
      childFoldersByParentId: library.folderChildrenByParent,
      expandedFolderIds: expandedSubfolderIds,
      parentFolderId: currentFolderId,
      recursiveExpansionEnabled: library.showChildFolderContents,
      baseRelativePath: currentFolderRelativePrefix,
      shouldExcludeFolder: normalizedTerms
        ? (folder, relativePath) => {
            const nameLower = folder.name.toLowerCase();
            const relLower = relativePath.toLowerCase();
            return normalizedTerms.some((term) =>
              term.includes("/")
                ? relLower.includes(term)
                : nameLower.includes(term) || relLower.includes(term)
            );
          }
        : undefined
    });
  }, [
    currentFolderId,
    currentFolderRelativePrefix,
    excludedFolderTerms,
    expandedSubfolderIds,
    library.folderChildrenByParent,
    library.showChildFolderContents
  ]);
  const settledSubfolderSnapshotRef = useRef<{
    folderId: number | null;
    entries: typeof rawVisibleSubfolderEntries;
  }>({ folderId: currentFolderId, entries: rawVisibleSubfolderEntries });
  const holdOutgoingSubfolders =
    !library.searchActive &&
    library.loading &&
    currentFolderId !== settledSubfolderSnapshotRef.current.folderId;
  if (!holdOutgoingSubfolders) {
    settledSubfolderSnapshotRef.current = {
      folderId: currentFolderId,
      entries: rawVisibleSubfolderEntries
    };
  }
  const visibleSubfolderEntries = holdOutgoingSubfolders
    ? settledSubfolderSnapshotRef.current.entries
    : rawVisibleSubfolderEntries;
  const folderWindowEntries = useMemo(
    () =>
      visibleSubfolderEntries.map((entry, index) => ({
        ancestorGroupPositions: entry.ancestorGroupPositions,
        depth: entry.depth,
        hasExpandedChildren:
          entry.depth === 0 &&
          index + 1 < visibleSubfolderEntries.length &&
          visibleSubfolderEntries[index + 1].depth > 0
      })),
    [visibleSubfolderEntries]
  );

  useEffect(() => {
    const previous = previousVisibleSubfolderContextRef.current;
    const nextIds = new Set(visibleSubfolderEntries.map((entry) => entry.folder.id));
    if (previous.folderId !== currentFolderId) {
      previousVisibleSubfolderContextRef.current = { folderId: currentFolderId, visibleIds: nextIds };
      setNewlyExpandedFolderIds((current) => (current.size === 0 ? current : new Set()));
      return;
    }

    const addedNestedIds = new Set<number>();
    for (const entry of visibleSubfolderEntries) {
      if (entry.depth > 0 && !previous.visibleIds.has(entry.folder.id)) {
        addedNestedIds.add(entry.folder.id);
      }
    }
    previousVisibleSubfolderContextRef.current = { folderId: currentFolderId, visibleIds: nextIds };
    if (addedNestedIds.size === 0) {
      return;
    }

    setNewlyExpandedFolderIds(addedNestedIds);
    if (newlyExpandedClearTimerRef.current !== null) {
      window.clearTimeout(newlyExpandedClearTimerRef.current);
    }
    newlyExpandedClearTimerRef.current = window.setTimeout(() => {
      newlyExpandedClearTimerRef.current = null;
      setNewlyExpandedFolderIds((current) => (current.size === 0 ? current : new Set()));
    }, 260);
  }, [currentFolderId, visibleSubfolderEntries]);

  useEffect(() => () => {
    if (newlyExpandedClearTimerRef.current !== null) {
      window.clearTimeout(newlyExpandedClearTimerRef.current);
      newlyExpandedClearTimerRef.current = null;
    }
  }, []);
  const childFoldersLoading = currentFolderId
    ? library.loadingFolderIds.has(currentFolderId)
    : false;
  // Only render the subfolder section once child folders actually exist so
  // opening a leaf folder never flashes an empty header that shifts content down
  // and back up when its child query returns [].
  const showSubfolderStrip = visibleSubfolderEntries.length > 0;
  const folderCoverPriorityFolders = useMemo(() => {
    const indexes = folderCoverPriorityIndexes;
    const seen = new Set<number>();
    const folders: FolderRecord[] = [];
    for (const index of indexes) {
      const folder = visibleSubfolderEntries[index]?.folder;
      if (!folder || seen.has(folder.id)) {
        continue;
      }
      seen.add(folder.id);
      folders.push(folder);
    }
    return folders;
  }, [folderCoverPriorityIndexes, visibleSubfolderEntries]);
  const coverMediaByFolderId = useFolderCovers(folderCoverPriorityFolders, {
    disabled: foldersCollapsed,
    activeScan: library.scanActive,
    revision: library.folderCoverRevision
  });
  const pendingFolderCoverFileIds = useMemo(() => {
    if (foldersCollapsed || library.loading) {
      return [];
    }
    const ids: number[] = [];
    const seen = new Set<number>();
    for (const folder of folderCoverPriorityFolders) {
      const cover = coverMediaByFolderId.get(folder.id)?.[0];
      if (
        !cover ||
        seen.has(cover.id) ||
        (cover.kind !== "image" && cover.kind !== "video") ||
        cover.thumbnailState === "ready" ||
        cover.thumbnailState === "failed" ||
        cover.thumbnailState === "unavailable"
      ) {
        continue;
      }
      seen.add(cover.id);
      ids.push(cover.id);
    }
    return ids;
  }, [coverMediaByFolderId, folderCoverPriorityFolders, foldersCollapsed, library.loading]);
  const { setExtraVisibleThumbnailIds } = library;
  useEffect(() => {
    setExtraVisibleThumbnailIds(pendingFolderCoverFileIds);
  }, [pendingFolderCoverFileIds, setExtraVisibleThumbnailIds]);
  useEffect(() => () => {
    setExtraVisibleThumbnailIds([]);
  }, [setExtraVisibleThumbnailIds]);
  const contentCount = Math.max(library.mediaTotalCount, library.media.length, library.inventoryCount ?? 0);
  const contentCountLabel = library.countingFiles ? `统计中 · ${contentCount}` : `${contentCount}`;
  const handleVisibleFolderIndexesChange = useCallback((indexes: number[]) => {
    setFolderCoverPriorityIndexes((current) => {
      if (
        current.length === indexes.length &&
        current.every((value, index) => value === indexes[index])
      ) {
        return current;
      }
      return indexes;
    });
  }, []);
  const handleToggleSubfolderStripCollapsed = useCallback(() => {
    if (library.searchActive) setShowSearchFolders((current) => !current);
    else setSubfolderStripCollapsed((current) => !current);
  }, [library.searchActive]);
  const collapseSubfolderRecursive = useCallback((folderId: number) => {
    subfolderRecursiveExpandAbortRef.current?.abort();
    subfolderRecursiveExpandAbortRef.current = null;
    setExpandedSubfolderIds((current) =>
      collapseFolderBranchExpandedIds(current, folderChildrenByParentRef.current, folderId)
    );
  }, []);

  const expandSubfolderRecursive = useCallback(
    async (folderId: number) => {
      subfolderRecursiveExpandAbortRef.current?.abort();
      const controller = new AbortController();
      subfolderRecursiveExpandAbortRef.current = controller;
      const { signal } = controller;

      const visited = new Set<number>([folderId]);
      const queue: number[] = [folderId];
      let processed = 0;
      let revealedItems = 0;

      setExpandedSubfolderIds((current) => expandFolderBranchExpandedIds(current, [folderId]));

      try {
        while (
          queue.length > 0 &&
          processed < SUBFOLDER_RECURSIVE_EXPAND_MAX_FOLDERS &&
          revealedItems < SUBFOLDER_RECURSIVE_EXPAND_MAX_REVEALED_ITEMS
        ) {
          if (signal.aborted) return;
          const batch = queue.splice(0, SUBFOLDER_RECURSIVE_EXPAND_CONCURRENCY);
          processed += batch.length;
          const results = await Promise.all(
            batch.map(async (id) => {
              const cached = folderChildrenByParentRef.current[id];
              const children =
                cached !== undefined
                  ? cached
                  : await library.requestFolderChildren(id, { signal }).catch(() => []);
              return { id, children };
            })
          );
          if (signal.aborted) return;
          const parentsWithChildren: number[] = [];
          for (const { id, children } of results) {
            if (revealedItems >= SUBFOLDER_RECURSIVE_EXPAND_MAX_REVEALED_ITEMS) {
              break;
            }
            if (children.length > 0) {
              parentsWithChildren.push(id);
              revealedItems += children.length;
            }
            if (revealedItems >= SUBFOLDER_RECURSIVE_EXPAND_MAX_REVEALED_ITEMS) {
              break;
            }
            for (const child of children) {
              if (
                child.hasChildren !== false &&
                !visited.has(child.id) &&
                visited.size < SUBFOLDER_RECURSIVE_EXPAND_MAX_FOLDERS
              ) {
                visited.add(child.id);
                queue.push(child.id);
              }
            }
          }
          if (parentsWithChildren.length > 0) {
            setExpandedSubfolderIds((current) =>
              expandFolderBranchExpandedIds(current, parentsWithChildren)
            );
          }
        }
      } finally {
        if (subfolderRecursiveExpandAbortRef.current === controller) {
          subfolderRecursiveExpandAbortRef.current = null;
        }
      }
    },
    [library.requestFolderChildren]
  );

  const handleToggleSubfolderExpanded = useCallback(
    (folder: FolderRecord, options?: { recursive?: boolean }) => {
      armFolderToggleAnchor(folder.id);
      const folderChildrenLoaded = library.folderChildrenByParent[folder.id] !== undefined;
      const folderChildrenLoading = library.loadingFolderIds.has(folder.id);
      const hasLoadedChildren = (library.folderChildrenByParent[folder.id]?.length ?? 0) > 0;
      const isExpanded = expandedSubfolderIds.has(folder.id) && hasLoadedChildren;
      if (options?.recursive) {
        if (isExpanded) {
          collapseSubfolderRecursive(folder.id);
        } else {
          void expandSubfolderRecursive(folder.id);
        }
        return;
      }
      const expanding = !isExpanded;
      setExpandedSubfolderIds((current) => {
        const next = new Set(current);
        if (next.has(folder.id)) {
          next.delete(folder.id);
        } else {
          next.add(folder.id);
        }
        return next;
      });
      if (expanding && !folderChildrenLoaded && !folderChildrenLoading) {
        void library.requestFolderChildren(folder.id).catch(() => undefined);
      }
    },
    [
      armFolderToggleAnchor,
      collapseSubfolderRecursive,
      expandSubfolderRecursive,
      expandedSubfolderIds,
      library.folderChildrenByParent,
      library.loadingFolderIds,
      library.requestFolderChildren
    ]
  );
  const pendingCoverOpenFolderIdRef = useRef<number | null>(null);
  const handleEnterSubfolderFromCover = useCallback(
    (folder: FolderRecord) => {
      pendingCoverOpenFolderIdRef.current = folder.id;
      onEnterFolderFromCover?.(folder);
    },
    [onEnterFolderFromCover]
  );

  const folderSection = useMemo(
    () =>
      showSubfolderStrip
        ? {
            collapsed: foldersCollapsed,
            entries: folderWindowEntries,
            header: (
              <SubfolderStrip
                collapsed={foldersCollapsed}
                folderCount={visibleSubfolderEntries.length}
                loading={childFoldersLoading}
                showChildContents={library.showChildFolderContents}
                onToggleCollapsed={handleToggleSubfolderStripCollapsed}
                onToggleShowChildContents={library.toggleShowChildFolderContents}
              />
            ),
            itemCount: visibleSubfolderEntries.length,
            loading: childFoldersLoading,
            toggleAnchor: folderToggleAnchor,
            getFolderKey: (index: number) => visibleSubfolderEntries[index]?.folder.id ?? index,
            isNewlyExpanded: (index: number) => {
              const folder = visibleSubfolderEntries[index]?.folder;
              return folder ? newlyExpandedFolderIds.has(folder.id) : false;
            },
            onVisibleFolderIndexesChange: handleVisibleFolderIndexesChange,
            renderFolder: (index: number) => {
              const entry = visibleSubfolderEntries[index];
              const folder = entry?.folder;
              if (!folder) {
                return null;
              }
              const folderChildrenLoaded = library.folderChildrenByParent[folder.id] !== undefined;
              const folderChildren = library.folderChildrenByParent[folder.id] ?? [];
              const folderChildrenLoading = library.loadingFolderIds.has(folder.id);
              const folderChildrenFailed = library.failedFolderIds.has(folder.id);
              const hasLoadedChildren = folderChildren.length > 0;
              const hasMoreSubfolders = Boolean(library.folderChildNextCursorByParent[folder.id]);
              const knownChildFolderCount =
                typeof folder.childFolderCount === "number" &&
                Number.isFinite(folder.childFolderCount) &&
                folder.childFolderCount >= 0
                  ? Math.floor(folder.childFolderCount)
                  : null;
              const folderFileCount = folder.fileCount ?? folder.mediaCount;
              const fileCountPending =
                folder.fileCount == null ||
                Boolean(activeInteractiveFolderIds?.has(folder.id)) ||
                (folderFileCount === 0 && selectedRootInitialScanPending);
              const subfolderCountPending =
                knownChildFolderCount === null &&
                folder.hasChildren === true &&
                !folderChildrenLoaded &&
                !folderChildrenFailed;
              const subfolderCount =
                folderChildrenLoaded && !hasMoreSubfolders
                  ? folderChildren.length
                  : knownChildFolderCount !== null
                    ? Math.max(knownChildFolderCount, folderChildren.length)
                    : folderChildrenLoaded
                      ? folderChildren.length
                      : folder.hasChildren === false || folderChildrenFailed
                        ? 0
                        : null;
              const effectiveHasMoreSubfolders =
                knownChildFolderCount === null && hasMoreSubfolders;
              const countsLoading = fileCountPending || subfolderCountPending;
              const folderHasChildren = folderChildrenLoaded
                ? hasLoadedChildren
                : knownChildFolderCount !== null
                  ? knownChildFolderCount > 0
                  : folder.hasChildren === true;
              const childStatus = folderChildrenLoading
                ? "loading"
                : folderChildrenLoaded
                  ? hasLoadedChildren
                    ? "has-children"
                    : "empty"
                  : folderHasChildren
                    ? "has-children"
                    : folder.hasChildren === false || knownChildFolderCount === 0
                      ? "empty"
                      : "unknown";
              const folderExpanded = expandedSubfolderIds.has(folder.id) && hasLoadedChildren;
              const coverLoaded = coverMediaByFolderId.has(folder.id);
              const cardInlineRename =
                inlineRename &&
                inlineRename.surface === "grid" &&
                inlineRename.target.kind === "folder" &&
                inlineRename.target.folder.id === folder.id
                  ? inlineRename
                  : null;
              return (
                <SubfolderCard
                  ancestorGroupPositions={entry.ancestorGroupPositions}
                  childStatus={childStatus}
                  countsLoading={countsLoading}
                  coverLoaded={coverLoaded}
                  coverMedia={coverMediaByFolderId.get(folder.id) ?? EMPTY_FOLDER_COVER_MEDIA}
                  depth={entry.depth}
                  expandable={library.showChildFolderContents && folderHasChildren}
                  expanded={folderExpanded}
                  folder={folder}
                  folderCoverStacked={folderCoverStacked}
                  folderLayoutMode={folderLayoutMode}
                  hasExpandedChildren={folderExpanded}
                  hasMoreSubfolders={effectiveHasMoreSubfolders}
                  inheritedGroupPosition={entry.inheritedGroupPosition}
                  inlineRename={cardInlineRename}
                  loadingChildren={folderChildrenLoading}
                  nestedGroupPosition={entry.depth > 0 ? entry.siblingPosition : null}
                  newlyExpanded={newlyExpandedFolderIds.has(folder.id)}
                  onAfterOpenFolder={handleEnterSubfolderFromCover}
                  onFolderContextMenu={onFolderContextMenu}
                  onOpenFolder={library.setSelectedFolder}
                  onSelectFolder={library.setSelectedFolderInfo}
                  onToggleExpanded={handleToggleSubfolderExpanded}
                  selected={folder.id === library.selectedFolderInfo?.id}
                  subfolderCount={subfolderCount}
                />
              );
            }
          }
        : undefined,
    [
      childFoldersLoading,
      coverMediaByFolderId,
      expandedSubfolderIds,
      folderCoverStacked,
      folderLayoutMode,
      folderToggleAnchor,
      folderWindowEntries,
      foldersCollapsed,
      handleEnterSubfolderFromCover,
      handleToggleSubfolderExpanded,
      handleToggleSubfolderStripCollapsed,
      handleVisibleFolderIndexesChange,
      inlineRename,
      activeInteractiveFolderIds,
      library.countingFiles,
      library.failedFolderIds,
      library.folderChildNextCursorByParent,
      library.folderChildrenByParent,
      library.loadingFolderIds,
      library.runningInteractiveFolderIds,
      library.scanActive,
      library.scanningFolderIds,
      library.selectedFolderInfo?.id,
      library.setSelectedFolder,
      library.setSelectedFolderInfo,
      library.showChildFolderContents,
      library.toggleShowChildFolderContents,
      newlyExpandedFolderIds,
      onEnterFolderFromCover,
      onFolderContextMenu,
      selectedRootInitialScanPending,
      showSubfolderStrip,
      visibleSubfolderEntries
    ]
  );
  const activeFilterChips = useMemo(
    () => (library.searchActive ? describeActiveFilters(library.searchState, library.tagsById) : []),
    [library.searchActive, library.searchState, library.tagsById]
  );
  const hasActiveFilters = activeFilterChips.length > 0;
  const contentTitle = hasActiveFilters ? "筛选结果" : library.searchActive ? "搜索结果" : "内容";
  const filterActions = library.searchActive && (
    <>
      {hasActiveFilters ? (
        <div className="library-filter-summary library-filter-chips" aria-label="已应用筛选条件">
          {activeFilterChips.map((chip) => (
            <button
              key={chip.key}
              className="library-filter-chip"
              data-filter-tone={chip.tone}
              data-pointer-glow="off"
              onClick={() => library.applyFilters(chip.remove(library.searchState))}
              title={`移除筛选「${chip.label}」`}
              type="button"
            >
              {chip.color ? (
                <span
                  aria-hidden="true"
                  className="library-filter-chip-swatch"
                  style={{ background: chip.color }}
                />
              ) : null}
              <span>{chip.label}</span>
              <X size={11} aria-hidden="true" />
            </button>
          ))}
        </div>
      ) : null}
      <button
        className="library-filter-clear"
        onClick={() => hasActiveFilters ? library.applyFilters({ tagIds: [] }) : library.setQ("")}
        type="button"
      >
        <X size={13} aria-hidden="true" />
        {hasActiveFilters ? "清除筛选" : "清除搜索"}
      </button>
    </>
  );
  const contentHeader = contentCount > 0 ? (
    <div className="library-browser-content-header">
      <div className="library-browser-content-title">{`${contentTitle} (${contentCountLabel})`}</div>
      {filterActions}
    </div>
  ) : null;
  const activeCountingFiles =
    Boolean(library.countingFiles) &&
    (selectedRootInitialScanPending ||
      (currentFolderId !== null && Boolean(activeInteractiveFolderIds?.has(currentFolderId))));
  const emptyContent = activeCountingFiles
    ? <span role="status">正在统计文件…</span>
    : library.searchActive && !library.loading
      ? <div className="library-no-matches">
          <span role="status">没有符合条件的文件</span>
          {filterActions}
        </div>
      : undefined;

  useEffect(() => {
    if (previewOpen && !selectedMedia) {
      onClosePreview();
    }
  }, [onClosePreview, previewOpen, selectedMedia]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        SUBFOLDER_STRIP_COLLAPSED_STORAGE_KEY,
        subfolderStripCollapsed ? "1" : "0"
      );
    } catch {
      // Ignore storage failures.
    }
  }, [subfolderStripCollapsed]);

  useEffect(() => {
    setFolderCoverPriorityIndexes([]);
    setFolderToggleAnchor(null);
    probedChildFolderIdsRef.current = new Set();
    requestedLoadMorePagesRef.current = new Set();
    subfolderRecursiveExpandAbortRef.current?.abort();
    subfolderRecursiveExpandAbortRef.current = null;
  }, [currentFolderId]);

  useEffect(() => () => {
    subfolderRecursiveExpandAbortRef.current?.abort();
    subfolderRecursiveExpandAbortRef.current = null;
  }, []);

  useEffect(() => {
    if (!recursiveSubfolderCommand) return;
    if (recursiveSubfolderCommand.action === "expand") {
      if (library.showChildFolderContents) {
        armFolderToggleAnchor(recursiveSubfolderCommand.folderId);
        void expandSubfolderRecursive(recursiveSubfolderCommand.folderId);
      }
    } else {
      armFolderToggleAnchor(recursiveSubfolderCommand.folderId);
      collapseSubfolderRecursive(recursiveSubfolderCommand.folderId);
    }
  }, [
    armFolderToggleAnchor,
    collapseSubfolderRecursive,
    expandSubfolderRecursive,
    library.showChildFolderContents,
    recursiveSubfolderCommand
  ]);

  useEffect(() => {
    if (library.showChildFolderContents) {
      return;
    }
    subfolderRecursiveExpandAbortRef.current?.abort();
    subfolderRecursiveExpandAbortRef.current = null;
    setExpandedSubfolderIds(new Set());
  }, [library.showChildFolderContents]);

  useEffect(() => {
    if (foldersCollapsed) {
      return;
    }
    const probeIndexes =
      folderCoverPriorityIndexes.length > 0
        ? folderCoverPriorityIndexes
        : visibleSubfolderEntries
            .slice(0, SUBFOLDER_CHILD_PROBE_LIMIT)
            .map((_, index) => index);
    // SUBFOLDER_CHILD_PROBE_LIMIT is a *concurrency* cap, not a per-pass cap.
    // Count folder-child loads already in flight and only probe up to the
    // remaining budget. Without this, each pass probed a fresh batch of LIMIT
    // and the synchronous `setLoadingFolderIds` inside requestFolderChildren
    // re-ran this effect (loadingFolderIds is a dep), which probed the NEXT
    // batch, and so on — a synchronous nested-update cascade that walked the
    // whole priority list and tripped React's "maximum update depth" guard on
    // libraries with many subfolders. Gating on in-flight count bounds the
    // cascade: once LIMIT loads are outstanding a re-run probes nothing and
    // waits for async completions to free budget.
    const probeBudget = SUBFOLDER_CHILD_PROBE_LIMIT - library.loadingFolderIds.size;
    if (probeBudget <= 0) {
      return;
    }
    const folderIds = new Set<number>();
    for (const index of probeIndexes) {
      const folder = visibleSubfolderEntries[index]?.folder;
      if (!folder) {
        continue;
      }
      if (folder.hasChildren === false || typeof folder.childFolderCount === "number") {
        continue;
      }
      if (
        !probedChildFolderIdsRef.current.has(folder.id) &&
        library.folderChildrenByParent[folder.id] === undefined &&
        !library.loadingFolderIds.has(folder.id)
      ) {
        folderIds.add(folder.id);
      }
      if (folderIds.size >= probeBudget) {
        break;
      }
    }
    for (const folderId of folderIds) {
      probedChildFolderIdsRef.current.add(folderId);
      void library.requestFolderChildren(folderId).catch(() => {
        // Allow a genuine failure to be retried on a later viewport change.
        probedChildFolderIdsRef.current.delete(folderId);
      });
    }
  }, [
    folderCoverPriorityIndexes,
    library.folderChildrenByParent,
    library.loadingFolderIds,
    library.requestFolderChildren,
    foldersCollapsed,
    visibleSubfolderEntries
  ]);

  useEffect(() => {
    if (!library.showChildFolderContents || foldersCollapsed || folderCoverPriorityIndexes.length === 0) {
      return;
    }
    const parentIds = new Set<number>();
    for (const index of folderCoverPriorityIndexes) {
      const entry = visibleSubfolderEntries[index];
      if (!entry) {
        continue;
      }
      const cursor = library.folderChildNextCursorByParent[entry.parentId];
      if (
        entry.siblingIndex >= entry.siblingCount - 8 &&
        cursor &&
        !library.loadingMoreFolderIds.has(entry.parentId)
      ) {
        // Request each (parent, cursor) page at most once. The cursor advances
        // after a page loads, so genuine pagination still proceeds; only the
        // re-run re-issue that fed the render loop is suppressed.
        const pageKey = `${entry.parentId}:${cursor}`;
        if (!requestedLoadMorePagesRef.current.has(pageKey)) {
          requestedLoadMorePagesRef.current.add(pageKey);
          parentIds.add(entry.parentId);
        }
      }
    }
    for (const parentId of parentIds) {
      void library.loadMoreFolderChildren(parentId);
    }
  }, [
    folderCoverPriorityIndexes,
    foldersCollapsed,
    library.folderChildNextCursorByParent,
    library.folderChildrenByParent,
    library.loadMoreFolderChildren,
    library.loadingMoreFolderIds,
    library.showChildFolderContents,
    visibleSubfolderEntries
  ]);

  function handleOpenPreview(mediaId: number) {
    onOpenPreview(mediaId);
  }

  const folderStripContextKey = [
    selectedRoot?.path ?? "",
    library.selectedRootId ?? "root:none",
    currentFolderId ?? "folder:none"
  ].join("|");
  const dataScopeKey = [
    folderStripContextKey,
    library.showChildFolderContents ? "desc" : "direct",
    filterTransitionKey
  ].join("|");
  const viewTransitionKey = `${dataScopeKey}|${layoutMode}`;

  interface PresentedGridSnapshot {
    dataScopeKey: string;
    folderStripContextKey: string;
    filterTransitionKey: string;
    foldersCollapsed: boolean;
    showChildFolderContents: boolean;
    viewKey: string;
    scrollPositionKey: string | undefined;
    layoutMode: LibraryLayoutMode;
    items: MediaRecord[];
    mediaSlots: Map<number, MediaRecord>;
    totalCount: number;
    folderSection: MediaGridFolderSection | undefined;
    contentHeader: ReactNode;
    emptyContent: ReactNode;
  }

  const liveSnapshot: PresentedGridSnapshot = {
    dataScopeKey,
    folderStripContextKey,
    filterTransitionKey,
    foldersCollapsed,
    showChildFolderContents: library.showChildFolderContents,
    viewKey: viewTransitionKey,
    scrollPositionKey: mediaScrollKey,
    layoutMode,
    items: library.media,
    mediaSlots: library.mediaSlots,
    totalCount: contentCount,
    folderSection,
    contentHeader,
    emptyContent
  };

  const lastDataScopeKeyRef = useRef(dataScopeKey);
  const scopeInitialMediaGenRef = useRef(library.mediaGeneration);
  const scopeSawLoadingRef = useRef(false);
  const [scopeGraceVersion, setScopeGraceVersion] = useState(0);
  const scopeGraceExpiredRef = useRef(true);
  const childFolderGraceExpiredRef = useRef(true);

  if (lastDataScopeKeyRef.current !== dataScopeKey) {
    lastDataScopeKeyRef.current = dataScopeKey;
    scopeInitialMediaGenRef.current = library.mediaGeneration;
    scopeSawLoadingRef.current = library.loading;
    scopeGraceExpiredRef.current = false;
    childFolderGraceExpiredRef.current = false;
  }
  if (library.loading) {
    scopeSawLoadingRef.current = true;
  }

  const scopeDataSettled =
    !library.switching &&
    !library.loading &&
    (scopeSawLoadingRef.current ||
      library.mediaGeneration !== scopeInitialMediaGenRef.current ||
      scopeGraceExpiredRef.current);

  useEffect(() => {
    if (scopeGraceExpiredRef.current && childFolderGraceExpiredRef.current) return undefined;
    const scopeTimer = window.setTimeout(() => {
      scopeGraceExpiredRef.current = true;
      setScopeGraceVersion((value) => value + 1);
    }, 40);
    const childTimer = window.setTimeout(() => {
      childFolderGraceExpiredRef.current = true;
      setScopeGraceVersion((value) => value + 1);
    }, 90);
    return () => {
      window.clearTimeout(scopeTimer);
      window.clearTimeout(childTimer);
    };
  }, [dataScopeKey]);

  const childFoldersSettled =
    !childFoldersLoading ||
    rawVisibleSubfolderEntries.length > 0 ||
    childFolderGraceExpiredRef.current;

  const incomingReady =
    scopeDataSettled &&
    childFoldersSettled &&
    (rawVisibleSubfolderEntries.length > 0 || contentCount > 0 || !childFoldersLoading);

  const [viewTransitionState, setViewTransitionState] = useState<{
    phase: MediaGridViewTransitionPhase;
    scope: MediaGridViewTransitionScope;
    source: "folder-cover" | "sidebar" | "view-switch";
    token: number;
    enteringFolderId: number | null;
  }>({
    phase: "idle",
    scope: "all",
    source: "view-switch",
    token: 0,
    enteringFolderId: null
  });
  const viewTransitionTokenRef = useRef(0);
  const lastConsumedFolderEnterTokenRef = useRef<number | null>(
    folderEnterTransition?.token ?? null
  );
  const presentedSnapshotRef = useRef<PresentedGridSnapshot>(liveSnapshot);
  const liveSnapshotRef = useRef<PresentedGridSnapshot>(liveSnapshot);
  liveSnapshotRef.current = liveSnapshot;
  const wasPreviewOpenRef = useRef(previewOpen);
  const incomingReadyRef = useRef(incomingReady);
  incomingReadyRef.current = incomingReady;

  const bypassViewTransition = Boolean(previewMedia) || prefersReducedMotion();
  const viewKeyChanged = viewTransitionKey !== presentedSnapshotRef.current.viewKey;
  const pendingTransitionScope = resolveLibraryViewTransitionScope({
    previousFolderStripContextKey: presentedSnapshotRef.current.folderStripContextKey,
    nextFolderStripContextKey: liveSnapshot.folderStripContextKey,
    previousFilterTransitionKey: presentedSnapshotRef.current.filterTransitionKey,
    nextFilterTransitionKey: liveSnapshot.filterTransitionKey,
    previousFoldersCollapsed: presentedSnapshotRef.current.foldersCollapsed,
    nextFoldersCollapsed: liveSnapshot.foldersCollapsed,
    previousLayoutMode: presentedSnapshotRef.current.layoutMode,
    nextLayoutMode: liveSnapshot.layoutMode,
    previousShowChildFolderContents: presentedSnapshotRef.current.showChildFolderContents,
    nextShowChildFolderContents: liveSnapshot.showChildFolderContents,
    switching: library.switching
  });

  if (bypassViewTransition) {
    presentedSnapshotRef.current = liveSnapshot;
  } else if (
    !viewKeyChanged &&
    !library.switching &&
    (viewTransitionState.phase === "idle" || viewTransitionState.phase === "entering")
  ) {
    presentedSnapshotRef.current = liveSnapshot;
  }

  const snapshotHasVisibleContent = (snapshot: PresentedGridSnapshot): boolean =>
    snapshot.items.length > 0 ||
    snapshot.totalCount > 0 ||
    Boolean(snapshot.folderSection && snapshot.folderSection.itemCount > 0) ||
    Boolean(snapshot.contentHeader) ||
    Boolean(snapshot.emptyContent);

  const snapshotHasVisibleMediaContent = (snapshot: PresentedGridSnapshot): boolean =>
    snapshot.items.length > 0 ||
    snapshot.totalCount > 0 ||
    Boolean(snapshot.contentHeader) ||
    Boolean(snapshot.emptyContent);

  useLayoutEffect(() => {
    if (bypassViewTransition) {
      pendingCoverOpenFolderIdRef.current = null;
      if (folderEnterTransition) {
        lastConsumedFolderEnterTokenRef.current = folderEnterTransition.token;
      }
      if (viewTransitionState.phase !== "idle") {
        setViewTransitionState((current) => ({
          phase: "idle",
          scope: "all",
          source: current.source,
          token: current.token,
          enteringFolderId: null
        }));
      }
      return;
    }

    if (
      (viewTransitionState.phase === "exiting" || viewTransitionState.phase === "waiting") &&
      viewTransitionState.scope === "content" &&
      pendingTransitionScope === "all"
    ) {
      setViewTransitionState((current) =>
        current.scope === "content" ? { ...current, scope: "all" } : current
      );
      return;
    }

    const cameFromPreview = previewOpen || wasPreviewOpenRef.current;
    wasPreviewOpenRef.current = previewOpen;

    if (
      (viewKeyChanged || library.switching) &&
      (viewTransitionState.phase === "idle" || viewTransitionState.phase === "entering")
    ) {
      const enteringFolderId = pendingCoverOpenFolderIdRef.current;
      pendingCoverOpenFolderIdRef.current = null;
      const freshFolderEnterCover =
        folderEnterTransition !== null &&
        folderEnterTransition.token !== lastConsumedFolderEnterTokenRef.current &&
        folderEnterTransition.source === "folder-cover";
      if (folderEnterTransition !== null) {
        lastConsumedFolderEnterTokenRef.current = folderEnterTransition.token;
      }
      const source: "folder-cover" | "sidebar" | "view-switch" =
        enteringFolderId !== null || freshFolderEnterCover
          ? "folder-cover"
          : "view-switch";
      const nextScope: MediaGridViewTransitionScope =
        source === "folder-cover" ? "all" : pendingTransitionScope;
      const hasOutgoingVisible = cameFromPreview
        ? false
        : nextScope === "content"
          ? snapshotHasVisibleMediaContent(presentedSnapshotRef.current)
          : snapshotHasVisibleContent(presentedSnapshotRef.current);

      if (!hasOutgoingVisible) {
        if (incomingReady && !library.switching) {
          presentedSnapshotRef.current = liveSnapshotRef.current;
          viewTransitionTokenRef.current += 1;
          setViewTransitionState({
            phase: "entering",
            scope: nextScope,
            source,
            token: viewTransitionTokenRef.current,
            enteringFolderId: null
          });
        } else {
          setViewTransitionState({
            phase: "waiting",
            scope: nextScope,
            source,
            token: viewTransitionTokenRef.current,
            enteringFolderId: null
          });
        }
        return;
      }

      viewTransitionTokenRef.current += 1;
      setViewTransitionState({
        phase: "exiting",
        scope: nextScope,
        source,
        token: viewTransitionTokenRef.current,
        enteringFolderId
      });
      return;
    }

    if (viewTransitionState.phase === "waiting" && incomingReady) {
      presentedSnapshotRef.current = liveSnapshotRef.current;
      viewTransitionTokenRef.current += 1;
      setViewTransitionState((current) => ({
        phase: "entering",
        scope: current.scope,
        source: current.source,
        token: viewTransitionTokenRef.current,
        enteringFolderId: null
      }));
    }
  }, [
    bypassViewTransition,
    folderEnterTransition,
    incomingReady,
    library.switching,
    pendingTransitionScope,
    previewOpen,
    scopeGraceVersion,
    viewKeyChanged,
    viewTransitionKey,
    viewTransitionState.phase,
    viewTransitionState.scope
  ]);

  const handleViewExitComplete = useCallback((token: number) => {
    setViewTransitionState((current) => {
      if (current.phase !== "exiting" || current.token !== token) {
        return current;
      }
      if (incomingReadyRef.current) {
        presentedSnapshotRef.current = liveSnapshotRef.current;
        viewTransitionTokenRef.current += 1;
        return {
          phase: "entering",
          scope: current.scope,
          source: current.source,
          token: viewTransitionTokenRef.current,
          enteringFolderId: null
        };
      }
      return {
        phase: "waiting",
        scope: current.scope,
        source: current.source,
        token: current.token,
        enteringFolderId: null
      };
    });
  }, []);

  const handleViewEnterComplete = useCallback((token: number) => {
    setViewTransitionState((current) => {
      if (current.phase !== "entering" || current.token !== token) {
        return current;
      }
      return {
        phase: "idle",
        scope: "all",
        source: current.source,
        token: current.token,
        enteringFolderId: null
      };
    });
  }, []);

  const activeTransitionScope: MediaGridViewTransitionScope =
    viewTransitionState.phase === "idle"
      ? viewKeyChanged || library.switching
        ? pendingTransitionScope
        : "all"
      : viewTransitionState.scope === "content" && pendingTransitionScope === "all"
        ? "all"
        : viewTransitionState.scope;

  const mediaGridViewTransition = useMemo<MediaGridViewTransition>(
    () => ({
      phase: bypassViewTransition ? "idle" : viewTransitionState.phase,
      scope: bypassViewTransition ? "all" : activeTransitionScope,
      source: viewTransitionState.source,
      token: viewTransitionState.token,
      enteringFolderId: viewTransitionState.enteringFolderId,
      onExitComplete: handleViewExitComplete,
      onEnterComplete: handleViewEnterComplete
    }),
    [
      activeTransitionScope,
      bypassViewTransition,
      handleViewEnterComplete,
      handleViewExitComplete,
      viewTransitionState.enteringFolderId,
      viewTransitionState.phase,
      viewTransitionState.source,
      viewTransitionState.token
    ]
  );

  const holdingOutgoingSnapshot =
    !bypassViewTransition &&
    (viewTransitionState.phase === "exiting" ||
      viewTransitionState.phase === "waiting" ||
      viewKeyChanged ||
      library.switching);
  const displayedSnapshot = holdingOutgoingSnapshot
    ? presentedSnapshotRef.current
    : liveSnapshot;
  const effectiveFolderSection =
    holdingOutgoingSnapshot && activeTransitionScope === "content"
      ? liveSnapshot.folderSection
      : displayedSnapshot.folderSection;

  return (
    <section className="workspace" aria-label="Library workbench">
      <section
        className={previewMedia ? "grid-surface grid-surface-preview-active" : "grid-surface"}
        aria-label="Media workspace"
      >
        <div className="library-grid-content">
          <div
            aria-hidden={previewMedia ? true : undefined}
            className={
              previewMedia
                ? "library-browser-layout library-browser-layout--preview-covered"
                : "library-browser-layout"
            }
          >
            <MediaGrid
              hoverPlaybackEnabled={!previewOpen}
              previewCovered={Boolean(previewMedia)}
              aheadRowCount={AHEAD_THUMBNAIL_ROW_COUNT}
              contentHeader={displayedSnapshot.contentHeader}
              emptyContent={displayedSnapshot.emptyContent}
              folderCoverStacked={folderCoverStacked}
              folderEnterTransition={folderEnterTransition}
              folderLayoutMode={folderLayoutMode}
              folderSection={effectiveFolderSection}
              gridPreferences={gridPreferences}
              inlineRename={inlineRename}
              items={displayedSnapshot.items}
              layoutMode={displayedSnapshot.layoutMode}
              loading={holdingOutgoingSnapshot ? false : library.loading}
              loadingMore={holdingOutgoingSnapshot ? false : library.loadingMoreMedia}
              mediaSlots={displayedSnapshot.mediaSlots}
              onBackgroundClick={() => library.setSelectedFolderInfo(null)}
              onContextMenu={onMediaContextMenu}
              onLocateFolder={onLocateFolder}
              locateRequest={mediaLocateRequest}
              onLocateRequestSettled={onMediaLocateSettled}
              onOpenPreview={handleOpenPreview}
              onRequestMediaWindow={holdingOutgoingSnapshot ? undefined : library.requestMediaWindow}
              onRequestThumbnailStates={library.requestThumbnailStates}
              onSelect={library.setSelectedMediaId}
              scrollPositionKey={displayedSnapshot.scrollPositionKey}
              selectedMediaId={library.selectedMediaId}
              sidebarLayoutTransitionKey={sidebarLayoutTransitionKey}
              thumbnailStatesByMediaId={library.thumbnailStatesByMediaId}
              totalCount={displayedSnapshot.totalCount}
              viewTransition={mediaGridViewTransition}
            />
          </div>
        </div>
        <MediaGridRefreshIndicator
          active={!previewMedia && (library.loading || library.loadingMoreMedia)}
          label="Refreshing media"
        />
        {previewMedia ? (() => {
          const activePreviewMedia =
            videoFullscreen &&
            videoFullscreenTargetMedia &&
            videoFullscreenTargetMedia.kind === "video"
              ? videoFullscreenTargetMedia
              : previewMedia;
          const activePreviewReadingMode =
            videoFullscreen &&
            videoFullscreenTargetMedia &&
            videoFullscreenTargetMedia.kind === "video"
              ? "single"
              : previewReadingMode;
          return (
          <div className="central-preview-overlay">
            <CentralPreviewStage
              selectedMedia={activePreviewMedia}
              scrubberSource={library}
              onSaveTextPreview={library.saveTextPreview}
              onSetCover={library.setCustomThumbnail}
              thumbnail={library.thumbnailStatesByMediaId[activePreviewMedia.id]}
              videoFrameRate={
                library.selectedMediaDetails?.fileId === activePreviewMedia.id
                  ? library.selectedMediaDetails.videoInfo?.frameRate ?? null
                  : null
              }
              onClosePreview={onClosePreview}
              onCommandChange={onPreviewCommandChange}
              onMediaContextMenu={onMediaContextMenu}
              onMeasuredMediaDimensions={onMeasuredMediaDimensions}
              onActiveVideoElementChange={onActiveVideoElementChange}
              onPreviewMediaSettled={onPreviewMediaSettled}
              onScrubTo={onScrubTo}
              onToggleScrubberPinned={onToggleScrubberPinned}
              onScrubberDraggingChange={onScrubberDraggingChange}
              scrubberCurrent={scrubberCurrent}
              scrubberDragging={scrubberDragging}
              scrubberPinned={scrubberPinned}
              scrubberTotal={scrubberTotal}
              onPreviewNext={onPreviewNext}
              onPreviewPrevious={onPreviewPrevious}
              initialViewState={previewViewState}
              readingMode={activePreviewReadingMode}
              doublePageDirection={previewDoublePageDirection}
              doublePageCoverSolo={previewDoublePageCoverSolo}
              preservePosition={previewPreservePosition}
              imageTransform={previewImageTransform}
              suppressTransformAnimation={suppressPreviewTransformAnimation}
              videoFullscreen={videoFullscreen}
              onToggleVideoFullscreen={onToggleVideoFullscreen}
              onExitVideoFullscreen={onExitVideoFullscreen}
              onMediaFrameReady={onPreviewMediaFrameReady}
              renderFilter={previewRenderFilter}
              renderPageOverlay={renderPreviewPageOverlay}
              onViewStateChange={onPreviewViewStateChange}
            />
          </div>
          );
        })() : null}
      </section>
    </section>
  );
}

export function LibraryInspectorPane({
  library,
  previewOpen,
  activeVideoElement,
  doublePageMedia,
  measuredDimensionsByMediaId
}: Pick<LibraryViewProps, "library" | "previewOpen"> & {
  activeVideoElement?: HTMLVideoElement | null;
  doublePageMedia?: readonly DoublePageInspectorEntry[];
  measuredDimensionsByMediaId?: Record<number, { width: number; height: number }>;
}) {
  const selectedMedia = library.selectedMedia;
  const selectedFolder = library.selectedFolderInfo;
  const selectedFolderDetails =
    selectedFolder && library.selectedFolderDetails?.folderId === selectedFolder.id
      ? library.selectedFolderDetails
      : null;
  const selectedFolderPath = useMemo(() => {
    if (selectedFolderDetails?.fullPath) return selectedFolderDetails.fullPath;
    if (!selectedFolder) return null;
    return library.resolveItemPathSync({
      rootId: selectedFolder.rootId,
      folderId: selectedFolder.id
    });
  }, [library, selectedFolder, selectedFolderDetails?.fullPath]);
  const activeFolderId =
    library.selectedFolderId ??
    library.roots.find((root) => root.id === library.selectedRootId)?.rootFolderId ??
    null;
  const activeFolderRankedMedia = useMemo(() => {
    if (!selectedFolder || library.loading || selectedFolder.id !== activeFolderId) {
      return EMPTY_FOLDER_COVER_MEDIA;
    }
    return rankFolderCoverCandidates(library.media, 4);
  }, [activeFolderId, library.loading, library.media, selectedFolder]);
  const activeFolderHasUsableImage =
    activeFolderRankedMedia.length > 0 && isUsableImageCoverCandidate(activeFolderRankedMedia[0]);
  const shouldQuerySelectedFolderCover =
    selectedFolder !== null &&
    selectedFolder.fileCount !== 0 &&
    (selectedFolder.id !== activeFolderId || !activeFolderHasUsableImage);
  const selectedFolderCoverTargets = useMemo(
    () => (shouldQuerySelectedFolderCover && selectedFolder ? [selectedFolder] : EMPTY_FOLDER_COVER_TARGETS),
    [selectedFolder, shouldQuerySelectedFolderCover]
  );
  const selectedFolderCoverMediaByFolderId = useFolderCovers(
    selectedFolderCoverTargets,
    {
      disabled: !shouldQuerySelectedFolderCover,
      activeScan: library.scanActive,
      revision: library.folderCoverRevision
    }
  );
  const queriedFolderCoverMedia = selectedFolder
    ? selectedFolderCoverMediaByFolderId.get(selectedFolder.id) ?? []
    : [];
  const liveFolderCoverResolved =
    selectedFolder !== null &&
    (selectedFolderCoverMediaByFolderId.has(selectedFolder.id) ||
      (!library.loading && selectedFolder.id === activeFolderId && activeFolderHasUsableImage));
  const liveFolderCoverMedia =
    queriedFolderCoverMedia.length > 0 &&
    (activeFolderRankedMedia.length === 0 || isUsableImageCoverCandidate(queriedFolderCoverMedia[0]) || !activeFolderHasUsableImage)
      ? queriedFolderCoverMedia
      : activeFolderRankedMedia.length > 0
        ? activeFolderRankedMedia
        : queriedFolderCoverMedia;
  const parentId = selectedFolder?.parentId;
  const parentFolderName = useMemo(() => parentId == null ? undefined :
    library.roots.find(root => root.rootFolderId === parentId)?.displayName ??
    library.folders.find(folder => folder.id === parentId)?.name, [parentId, library.roots, library.folders]);

  const pendingFolderDetailsId =
    !selectedMedia && selectedFolder && !selectedFolderDetails
      ? selectedFolder.id
      : null;
  const [releasedPendingFolderId, setReleasedPendingFolderId] = useState<number | null>(null);
  useEffect(() => {
    if (pendingFolderDetailsId === null) {
      setReleasedPendingFolderId(null);
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setReleasedPendingFolderId(pendingFolderDetailsId);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [pendingFolderDetailsId]);

  const settledFolderSnapshotRef = useRef<{
    folder: FolderRecord;
    details: LibraryState["selectedFolderDetails"];
    path: string | null;
    parentFolderName: string | undefined;
    coverMedia: MediaRecord[];
    coverResolved: boolean;
  } | null>(null);

  if (selectedMedia || !selectedFolder) {
    settledFolderSnapshotRef.current = null;
  } else {
    const previousSnapshot = settledFolderSnapshotRef.current;
    const detailsReady =
      selectedFolderDetails !== null || releasedPendingFolderId === selectedFolder.id;
    const holdPreviousFolder =
      previousSnapshot !== null &&
      previousSnapshot.folder.id !== selectedFolder.id &&
      !detailsReady;

    if (!holdPreviousFolder) {
      const preservedCoverMedia =
        liveFolderCoverMedia.length > 0
          ? liveFolderCoverMedia
          : !liveFolderCoverResolved && previousSnapshot && previousSnapshot.coverMedia.length > 0
            ? previousSnapshot.coverMedia
            : liveFolderCoverMedia;
      settledFolderSnapshotRef.current = {
        folder: selectedFolder,
        details: selectedFolderDetails,
        path: selectedFolderPath,
        parentFolderName,
        coverMedia: preservedCoverMedia,
        coverResolved: liveFolderCoverResolved
      };
    }
  }

  const displayedFolderSnapshot = selectedMedia ? null : settledFolderSnapshotRef.current;
  const displayedFolder = displayedFolderSnapshot?.folder ?? selectedFolder;
  const displayedFolderDetails = displayedFolderSnapshot?.details ?? selectedFolderDetails;
  const displayedFolderPath = displayedFolderSnapshot?.path ?? selectedFolderPath;
  const displayedParentFolderName = displayedFolderSnapshot?.parentFolderName ?? parentFolderName;
  const selectedFolderCoverMedia = displayedFolderSnapshot?.coverMedia ?? liveFolderCoverMedia;
  const selectedFolderCoverPending =
    displayedFolderSnapshot !== null &&
    !displayedFolderSnapshot.coverResolved &&
    selectedFolderCoverMedia.length === 0;
  const selectedFolderCover = selectedFolderCoverMedia[0] ?? null;

  const doublePageCompanionEntries = useMemo(() => {
    if (!previewOpen || !doublePageMedia || doublePageMedia.length < 2) {
      return [];
    }
    return doublePageMedia.filter(
      (entry) =>
        entry.media.id !== selectedMedia?.id &&
        shouldRequestThumbnailState(entry.media)
    );
  }, [doublePageMedia, previewOpen, selectedMedia?.id]);

  const pendingDoublePageCompanionIds = useMemo(
    () =>
      doublePageCompanionEntries
        .filter((entry) => {
          const live = library.thumbnailStatesByMediaId[entry.media.id];
          const effectiveState = live?.state ?? entry.media.thumbnailState;
          return (
            effectiveState === undefined ||
            effectiveState === "pending" ||
            effectiveState === "queued"
          );
        })
        .map((entry) => entry.media.id),
    [doublePageCompanionEntries, library.thumbnailStatesByMediaId]
  );

  const pendingDoublePageCompanionKey = pendingDoublePageCompanionIds.join(":");
  const doublePageCompanionKey = doublePageCompanionEntries
    .map((entry) => `${entry.media.id}:${entry.media.contentVersion ?? ""}`)
    .join("|");

  // MediaGrid pauses visible-priority polling while covered by preview, and
  // useLibraryData only polls selectedMedia. Request and repoll companion
  // pages in double-page spreads so their thumbnail status and dimensions settle.
  useEffect(() => {
    if (doublePageCompanionEntries.length === 0) {
      return undefined;
    }
    const companionIds = doublePageCompanionEntries.map((entry) => entry.media.id);
    library.requestThumbnailStates(companionIds, "visible");
    if (pendingDoublePageCompanionIds.length === 0) {
      return undefined;
    }
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        library.requestThumbnailStates(pendingDoublePageCompanionIds, "visible");
      }
    }, DOUBLE_PAGE_COMPANION_THUMBNAIL_REPOLL_MS);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    doublePageCompanionKey,
    library.requestThumbnailStates,
    pendingDoublePageCompanionKey
  ]);

  return (
    <PreviewPanel
      activeVideoElement={activeVideoElement}
      doublePageMedia={doublePageMedia}
      measuredDimensionsByMediaId={measuredDimensionsByMediaId}
      onRenameFile={library.renameFile}
      onRenameFolder={library.renameFolder}
      onSelectMediaId={library.setSelectedMediaId}
      onUpdateFolderAppearance={(folder, icon, color) =>
        folder.parentId === null
          ? library.updateRootAppearance(folder.rootId, { icon, color })
          : library.updateFolderAppearance(folder.id, { icon, color })
      }
      selectedFolder={displayedFolder}
      selectedFolderDetails={displayedFolderDetails}
      selectedFolderPath={displayedFolderPath}
      parentFolderName={displayedParentFolderName}
      selectedFolderCoverMedia={selectedFolderCoverMedia}
      selectedFolderCoverPending={selectedFolderCoverPending}
      selectedMedia={selectedMedia}
      selectedMediaDetails={library.selectedMediaDetails}
      showPreviewImage={!previewOpen}
      suppressEmptyState={library.switching}
      thumbnail={selectedMedia ? library.thumbnailStatesByMediaId[selectedMedia.id] : undefined}
      thumbnailsByMediaId={library.thumbnailStatesByMediaId}
      selectedFolderCoverThumbnail={
        selectedFolderCover ? library.thumbnailStatesByMediaId[selectedFolderCover.id] : undefined
      }
    >
      {selectedMedia ? (
        <InspectorMetadata
          entityKind="file"
          fileId={selectedMedia.id}
          metadata={library.selectedMetadata}
          tags={library.tags}
          tagsById={library.tagsById}
          saving={library.metadataSaving}
          onUpdate={library.updateMetadata}
          onAddTag={library.addFileTag}
          onRemoveTag={library.removeFileTag}
          onCreateTag={library.createTag}
        />
      ) : displayedFolder ? (
        <InspectorMetadata
          entityKind="folder"
          fileId={displayedFolder.id}
          metadata={displayedFolderDetails?.metadata ?? null}
          tags={library.tags}
          tagsById={library.tagsById}
          saving={library.folderMetadataSaving}
          onUpdate={library.updateFolderMetadata}
          onAddTag={library.addFolderTag}
          onRemoveTag={library.removeFolderTag}
          onCreateTag={library.createTag}
        />
      ) : null}
    </PreviewPanel>
  );
}

function mediaScrollPositionKey(
  activeLibraryId: string | null | undefined,
  layoutMode: LibraryLayoutMode,
  rootId: number | null,
  folderId: number | null,
  showChildFolderContents: boolean
): string {
  return `${activeLibraryId ?? "lib"}:${layoutMode}:${rootId ?? "root"}:${folderId ?? "folder"}:${showChildFolderContents ? "desc" : "direct"}`;
}

function readStoredSubfolderStripCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SUBFOLDER_STRIP_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}
