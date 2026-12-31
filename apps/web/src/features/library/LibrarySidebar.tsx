import {
  ChevronRight,
  FolderX
} from "../../design/icons";
import { DEFAULT_FOLDER_COLOR, FolderGlyph } from "./FolderGlyph";
import type { CSSProperties, ReactNode, RefObject } from "react";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { folderShowsOpenIcon, isFolderKnownChildless } from "../../core/folderTreeState";
import { resolveTreeFileCountSpinnerState } from "../../core/scanRefresh";
import {
  resolveFolderLocationScrollDuration,
  resolveFolderLocationScrollFrame,
  type FolderLocationScrollSource
} from "./folderLocationScroll";
import { computeActiveStickyAncestors, type TreeBranchStickyCandidate } from "./sidebarSticky";
import { subscribeProgrammaticScroll } from "../../app-shell/useDampedWheelScroll";
import type { FolderRecord, RootRecord } from "../../core/types";
import type { LibraryState } from "../../core/useLibraryData";
import { InlineRenameInput, type InlineRenameSession } from "../file-ops/InlineRenameInput";
import { useLibraryDrag } from "../file-ops/LibraryDragProvider";

export interface LibrarySidebarLocateRequest {
  folderId: number;
  requestId: number | string;
  /** When true (e.g., folder cover double-click enter), move focus onto the target folder row after nonlinear scroll settles. */
  focusRow?: boolean;
  /** "folder-enter" uses a refined arrival transition without abrupt jump; default "locate". */
  source?: FolderLocationScrollSource;
}

interface LibrarySidebarProps {
  inlineRename?: InlineRenameSession | null;
  library: LibraryState;
  locateRequest?: LibrarySidebarLocateRequest;
  onRootContextMenu?: (event: {
    root: RootRecord;
    x: number;
    y: number;
    shiftKey: boolean;
  }) => void;
  onFolderContextMenu?: (event: {
    folder: FolderRecord;
    x: number;
    y: number;
    shiftKey: boolean;
    surface?: "grid" | "sidebar";
  }) => void;
}

const TREE_STICKY_ROW_HEIGHT = 28;
const TREE_STICKY_SYNC_EVENT = "mangoo:tree-sticky-sync";

export const LibrarySidebar = memo(function LibrarySidebar({
  inlineRename = null,
  library,
  locateRequest,
  onFolderContextMenu,
  onRootContextMenu
}: LibrarySidebarProps) {
  const sidebarRef = useRef<HTMLElement | null>(null);
  const [locateTarget, setLocateTarget] = useState<LibrarySidebarLocateRequest | null>(null);
  const [highlightedFolderId, setHighlightedFolderId] = useState<number | null>(null);
  const locateAnimationActiveRef = useRef(false);
  const locateAnimationCancelledRef = useRef(false);
  const programmaticFocusRef = useRef(false);
  const revealFolderPath = library.revealFolderPath;
  useTreeStickyOcclusion(sidebarRef, {
    roots: library.roots,
    expandedFolderIds: library.expandedFolderIds,
    folderChildrenByParent: library.folderChildrenByParent,
    folderChildNextCursorByParent: library.folderChildNextCursorByParent
  });

  const stopLocateHighlight = useCallback(() => {
    locateAnimationCancelledRef.current = true;
    setHighlightedFolderId(null);
  }, []);

  useEffect(() => {
    const stop = (event: Event) => {
      if (event.type === "focusin" && programmaticFocusRef.current) {
        return;
      }
      if (!locateAnimationActiveRef.current) {
        stopLocateHighlight();
      } else {
        locateAnimationCancelledRef.current = true;
      }
    };
    window.addEventListener("click", stop, true);
    window.addEventListener("contextmenu", stop, true);
    window.addEventListener("focusin", stop, true);
    window.addEventListener("keydown", stop, true);
    window.addEventListener("pointerdown", stop, true);
    window.addEventListener("wheel", stop, { capture: true, passive: true });
    return () => {
      window.removeEventListener("click", stop, true);
      window.removeEventListener("contextmenu", stop, true);
      window.removeEventListener("focusin", stop, true);
      window.removeEventListener("keydown", stop, true);
      window.removeEventListener("pointerdown", stop, true);
      window.removeEventListener("wheel", stop, true);
    };
  }, [stopLocateHighlight]);

  useEffect(() => {
    if (!locateRequest) return;
    setLocateTarget(null);
    stopLocateHighlight();
    let cancelled = false;
    void revealFolderPath(locateRequest.folderId)
      .then((path) => {
        if (!cancelled && path.length > 0) {
          setLocateTarget({ ...locateRequest });
        }
      })
      .catch(() => {
        // The library state owns the error; failed location must not select a row.
      });
    return () => {
      cancelled = true;
    };
  }, [
    locateRequest?.folderId,
    locateRequest?.requestId,
    locateRequest?.focusRow,
    locateRequest?.source,
    revealFolderPath,
    stopLocateHighlight
  ]);

  useLayoutEffect(() => {
    if (!locateTarget) return;
    const sidebar = sidebarRef.current;
    if (!sidebar) return;

    const queryTargetRow = () =>
      sidebar.querySelector<HTMLElement>(
        `.tree-item[data-folder-id="${locateTarget.folderId}"]`
      );
    const measureTargetTop = (row: HTMLElement): number => {
      const sidebarRect = sidebar.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const centeredTop =
        sidebar.scrollTop +
        rowRect.top -
        sidebarRect.top -
        Math.max(0, (sidebar.clientHeight - rowRect.height) / 2);
      const maxScrollTop = Math.max(0, sidebar.scrollHeight - sidebar.clientHeight);
      return Math.max(0, Math.min(maxScrollTop, centeredTop));
    };
    const hasAnimatingTreeGroups = () =>
      sidebar.querySelector(
        '.tree-group[data-tree-group-state="opening"], .tree-group[data-tree-group-state="closing"]'
      ) !== null;

    let frame = 0;
    let attempts = 0;
    let scrollFrame = 0;
    const locate = () => {
      frame = 0;
      const initialRow = queryTargetRow();
      if (!initialRow) {
        if (attempts < 8) {
          attempts += 1;
          frame = window.requestAnimationFrame(locate);
        }
        return;
      }

      const reducedMotion = prefersReducedTreeMotion();
      const source = locateTarget.source ?? "locate";
      const settleStartMs = performance.now();
      const maxGroupSettleMs = 900;
      let startTop = sidebar.scrollTop;
      let targetTop = measureTargetTop(initialRow);
      let durationMs = resolveFolderLocationScrollDuration({
        distance: targetTop - startTop,
        reducedMotion,
        source
      });
      let startedAt = settleStartMs;
      let previousFrameAt = settleStartMs;

      locateAnimationActiveRef.current = true;
      locateAnimationCancelledRef.current = false;

      const finish = (row: HTMLElement | null) => {
        if (row) {
          sidebar.scrollTop = measureTargetTop(row);
        } else {
          sidebar.scrollTop = targetTop;
        }
        updateTreeStickyOcclusion(sidebar);
        locateAnimationActiveRef.current = false;
        if (locateAnimationCancelledRef.current) {
          return;
        }
        setHighlightedFolderId(locateTarget.folderId);
        if (locateTarget.focusRow && row) {
          const labelButton = row.querySelector<HTMLButtonElement>(".tree-label");
          if (labelButton && !labelButton.disabled) {
            programmaticFocusRef.current = true;
            try {
              labelButton.focus({ preventScroll: true });
            } finally {
              programmaticFocusRef.current = false;
            }
          }
        }
      };

      if (reducedMotion || (durationMs === 0 && !hasAnimatingTreeGroups())) {
        finish(initialRow);
        return;
      }

      const animate = (now: number) => {
        scrollFrame = 0;
        if (locateAnimationCancelledRef.current) {
          locateAnimationActiveRef.current = false;
          return;
        }
        const liveRow = queryTargetRow();
        if (!liveRow) {
          locateAnimationActiveRef.current = false;
          return;
        }

        const liveTargetTop = measureTargetTop(liveRow);
        const groupsAnimating =
          hasAnimatingTreeGroups() && now - settleStartMs < maxGroupSettleMs;

        // Re-target smoothly when ancestor AnimatedTreeGroup expansion shifts the row mid-scroll.
        if (Math.abs(liveTargetTop - targetTop) > 1.5) {
          startTop = sidebar.scrollTop;
          targetTop = liveTargetTop;
          startedAt = previousFrameAt;
          durationMs = resolveFolderLocationScrollDuration({
            distance: targetTop - startTop,
            reducedMotion: false,
            source
          });
        }

        const next = resolveFolderLocationScrollFrame({
          from: startTop,
          to: targetTop,
          elapsedMs: now - startedAt,
          durationMs
        });
        sidebar.scrollTop = next.top;
        updateTreeStickyOcclusion(sidebar);
        previousFrameAt = now;

        if (next.done) {
          if (groupsAnimating) {
            scrollFrame = window.requestAnimationFrame(animate);
            return;
          }
          const settledTargetTop = measureTargetTop(liveRow);
          if (
            Math.abs(settledTargetTop - sidebar.scrollTop) > 1.5 &&
            now - settleStartMs < maxGroupSettleMs
          ) {
            startTop = sidebar.scrollTop;
            targetTop = settledTargetTop;
            startedAt = now;
            durationMs = resolveFolderLocationScrollDuration({
              distance: targetTop - startTop,
              reducedMotion: false,
              source
            });
            scrollFrame = window.requestAnimationFrame(animate);
            return;
          }
          finish(liveRow);
          return;
        }
        scrollFrame = window.requestAnimationFrame(animate);
      };

      scrollFrame = window.requestAnimationFrame(animate);
    };

    frame = window.requestAnimationFrame(locate);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      if (scrollFrame) window.cancelAnimationFrame(scrollFrame);
      locateAnimationActiveRef.current = false;
    };
  }, [locateTarget]);

  return (
    <aside
      className="library-sidebar"
      ref={sidebarRef}
      aria-label="Library folders"
    >
      <div className="tree-list" role="tree" aria-label="Folder tree">
        {library.roots.map((root) => (
          <RootNode
            key={root.id}
            inlineRename={inlineRename}
            library={library}
            onFolderContextMenu={onFolderContextMenu}
            onRootContextMenu={onRootContextMenu}
            root={root}
            highlightedFolderId={highlightedFolderId}
          />
        ))}
        {library.roots.length === 0 && !library.switching ? (
          <div className="empty-panel">No roots</div>
        ) : null}
      </div>
    </aside>
  );
}, areLibrarySidebarPropsEqual);

function areLibrarySidebarPropsEqual(
  prev: LibrarySidebarProps,
  next: LibrarySidebarProps
): boolean {
  if (
    prev.inlineRename !== next.inlineRename ||
    prev.locateRequest !== next.locateRequest ||
    prev.onFolderContextMenu !== next.onFolderContextMenu ||
    prev.onRootContextMenu !== next.onRootContextMenu
  ) {
    return false;
  }
  const a = prev.library;
  const b = next.library;
  return (
    a.roots === b.roots &&
    a.folderChildrenByParent === b.folderChildrenByParent &&
    a.folderChildNextCursorByParent === b.folderChildNextCursorByParent &&
    a.expandedFolderIds === b.expandedFolderIds &&
    a.loadingFolderIds === b.loadingFolderIds &&
    a.loadingMoreFolderIds === b.loadingMoreFolderIds &&
    a.failedFolderIds === b.failedFolderIds &&
    a.selectedRootId === b.selectedRootId &&
    a.selectedFolderId === b.selectedFolderId &&
    a.rescanningRootIds === b.rescanningRootIds &&
    a.scanningRootIds === b.scanningRootIds &&
    a.scanningFolderIds === b.scanningFolderIds &&
    a.runningInteractiveFolderIds === b.runningInteractiveFolderIds &&
    a.showChildFolderContents === b.showChildFolderContents &&
    a.searchActive === b.searchActive &&
    a.inventoryCount === b.inventoryCount &&
    a.countingFiles === b.countingFiles &&
    a.loading === b.loading &&
    a.switching === b.switching &&
    a.revealFolderPath === b.revealFolderPath &&
    a.toggleFolderExpanded === b.toggleFolderExpanded &&
    a.toggleFolderExpandedRecursive === b.toggleFolderExpandedRecursive &&
    a.expandFolder === b.expandFolder &&
    a.setSelectedRootId === b.setSelectedRootId &&
    a.setSelectedFolder === b.setSelectedFolder &&
    a.loadMoreFolderChildren === b.loadMoreFolderChildren
  );
}

type TreeGuide = { color: string; continues: boolean };

/** Row-local segments share the sticky row's clipping and never intercept input. */
function TreeGuides({ guides }: { guides: TreeGuide[] }) {
  return <span className="tree-guides" aria-hidden="true">
    {guides.map((guide, index) => {
      const directParent = index === guides.length - 1;
      if (!directParent && !guide.continues) return null;
      const terminal = directParent && !guide.continues;
      return <span
        key={index}
        className="tree-guide"
        data-tree-guide-direct={directParent ? "true" : undefined}
        data-tree-guide-connector={terminal ? "true" : undefined}
        data-tree-guide-last={terminal ? "true" : undefined}
        style={{ "--tree-guide-depth": String(index), color: guide.color } as CSSProperties}
      />;
    })}
  </span>;
}

function folderIsKnownChildless(library: LibraryState, folderId: number, hasChildren?: boolean) {
  return isFolderKnownChildless({
    hasChildren,
    // Ancestor hydration can populate the cache without completing a page.
    childrenLoaded: library.folderChildNextCursorByParent[folderId] === null,
    loadedChildCount: library.folderChildrenByParent[folderId]?.length ?? 0,
    hasMore: Boolean(library.folderChildNextCursorByParent[folderId]),
    loading: library.loadingFolderIds.has(folderId) || library.loadingMoreFolderIds.has(folderId),
    loadFailed: library.failedFolderIds.has(folderId)
  });
}

function TreeFileCount({ library, selected, stored, pending }: {
  library: LibraryState;
  selected: boolean;
  stored: number;
  pending: boolean;
}) {
  const useInventory = selected && library.showChildFolderContents && !library.searchActive;
  const count = selected && library.showChildFolderContents && library.inventoryCount != null
    ? Math.max(stored, library.inventoryCount)
    : stored;
  if (resolveTreeFileCountSpinnerState({
    count,
    useInventory,
    countingFiles: library.countingFiles,
    loading: library.loading,
    pending
  })) {
    return <span className="tree-media-count" aria-label="正在统计文件" title="正在统计文件">
      <svg aria-hidden="true" className="tree-count-progress" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
        <circle cx="8" cy="8" r="6" opacity="0.22" />
        <circle cx="8" cy="8" r="6" strokeLinecap="round" strokeDasharray="12 25.7" />
      </svg>
    </span>;
  }
  const label = treeCountNumberFormatter.format(count);
  return (
    <span data-button-content
      aria-label={`${count} files`}
      className="tree-media-count"
    >
      {label}
    </span>
  );
}

const treeCountNumberFormatter = new Intl.NumberFormat();

function prefersReducedTreeMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

const TREE_GROUP_MOTION_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

type TreeGroupPhase = "closed" | "opening" | "open" | "closing";

/**
 * Animates expand and collapse directly on the `[role="group"]` element so
 * `.tree-branch > [role="group"] > .tree-branch` hierarchy and sticky headers
 * stay intact without extra wrapper nodes.
 */
function AnimatedTreeGroup({
  expanded,
  hasContent,
  children
}: {
  expanded: boolean;
  hasContent: boolean;
  children: ReactNode;
}) {
  const [phase, setPhase] = useState<TreeGroupPhase>(() => (expanded ? "open" : "closed"));
  const groupRef = useRef<HTMLDivElement | null>(null);
  const animationRef = useRef<Animation | null>(null);
  const prevExpandedRef = useRef(expanded);

  useLayoutEffect(() => {
    const wasExpanded = prevExpandedRef.current;
    prevExpandedRef.current = expanded;

    if (prefersReducedTreeMotion()) {
      animationRef.current?.cancel();
      animationRef.current = null;
      setPhase(expanded ? "open" : "closed");
      return;
    }

    if (expanded) {
      if (!wasExpanded) {
        if (phase === "closed") {
          setPhase("opening");
        } else if (phase === "closing") {
          setPhase("opening");
        }
      }
      return;
    }

    if (wasExpanded) {
      if (phase === "open" || phase === "opening") {
        const element = groupRef.current;
        if (!element || element.getBoundingClientRect().height < 1) {
          animationRef.current?.cancel();
          animationRef.current = null;
          setPhase("closed");
        } else {
          setPhase("closing");
        }
      } else {
        setPhase("closed");
      }
    }
  }, [expanded, phase]);

  useLayoutEffect(() => {
    const element = groupRef.current;
    if (!element) return;

    const cancelCurrent = () => {
      if (animationRef.current) {
        try {
          animationRef.current.cancel();
        } catch {
          // Ignore cancellation errors on detached animations.
        }
        animationRef.current = null;
      }
    };

    if (phase === "open") {
      cancelCurrent();
      element.style.overflow = "";
      element.style.height = "";
      element.style.opacity = "";
      return;
    }

    if (phase === "opening") {
      if (!hasContent) {
        cancelCurrent();
        element.style.overflow = "clip";
        element.style.height = "0px";
        element.style.opacity = "0";
        return;
      }
      const computed = window.getComputedStyle(element);
      const startHeight = Math.max(0, element.getBoundingClientRect().height);
      const startOpacity = Number.parseFloat(computed.opacity);
      const fromOpacity = Number.isFinite(startOpacity) ? Math.min(1, Math.max(0, startOpacity)) : 0;

      cancelCurrent();
      element.style.overflow = "";
      element.style.height = "";
      element.style.opacity = "";
      const targetHeight = element.scrollHeight;

      if (targetHeight < 1 || typeof element.animate !== "function") {
        setPhase("open");
        return;
      }

      const fromHeight = startHeight > 1 && startHeight < targetHeight ? startHeight : 0;
      const duration = Math.min(280, Math.max(170, 155 + (targetHeight - fromHeight) * 0.16));
      element.style.overflow = "clip";
      const animation = element.animate(
        [
          { height: `${fromHeight}px`, opacity: fromHeight > 0 ? fromOpacity : 0 },
          { height: `${targetHeight}px`, opacity: 1 }
        ],
        {
          duration,
          easing: TREE_GROUP_MOTION_EASING
        }
      );
      animationRef.current = animation;
      const sidebar = element.closest<HTMLElement>(".library-sidebar");
      let tickFrame = 0;
      const tickSticky = () => {
        if (animationRef.current !== animation) return;
        sidebar?.dispatchEvent(new CustomEvent(TREE_STICKY_SYNC_EVENT));
        tickFrame = window.requestAnimationFrame(tickSticky);
      };
      if (sidebar) {
        tickFrame = window.requestAnimationFrame(tickSticky);
      }
      const finish = () => {
        if (tickFrame) {
          window.cancelAnimationFrame(tickFrame);
          tickFrame = 0;
        }
        if (animationRef.current !== animation) return;
        animationRef.current = null;
        element.style.overflow = "";
        setPhase("open");
        sidebar?.dispatchEvent(new CustomEvent(TREE_STICKY_SYNC_EVENT));
      };
      animation.onfinish = finish;
      return () => {
        if (tickFrame) {
          window.cancelAnimationFrame(tickFrame);
        }
      };
    }

    if (phase === "closing") {
      const computed = window.getComputedStyle(element);
      const startHeight = Math.max(0, element.getBoundingClientRect().height);
      const startOpacity = Number.parseFloat(computed.opacity);
      const fromOpacity = Number.isFinite(startOpacity) ? Math.min(1, Math.max(0, startOpacity)) : 1;

      cancelCurrent();
      element.style.height = "";
      element.style.opacity = "";

      if (startHeight < 1 || typeof element.animate !== "function") {
        element.style.overflow = "";
        setPhase("closed");
        return;
      }

      const duration = Math.min(240, Math.max(150, 135 + startHeight * 0.14));
      element.style.overflow = "clip";
      const animation = element.animate(
        [
          { height: `${startHeight}px`, opacity: fromOpacity },
          { height: "0px", opacity: 0 }
        ],
        {
          duration,
          easing: TREE_GROUP_MOTION_EASING,
          fill: "forwards"
        }
      );
      animationRef.current = animation;
      const sidebar = element.closest<HTMLElement>(".library-sidebar");
      let tickFrame = 0;
      const tickSticky = () => {
        if (animationRef.current !== animation) return;
        sidebar?.dispatchEvent(new CustomEvent(TREE_STICKY_SYNC_EVENT));
        tickFrame = window.requestAnimationFrame(tickSticky);
      };
      if (sidebar) {
        tickFrame = window.requestAnimationFrame(tickSticky);
      }
      const finish = () => {
        if (tickFrame) {
          window.cancelAnimationFrame(tickFrame);
          tickFrame = 0;
        }
        if (animationRef.current !== animation) return;
        animationRef.current = null;
        setPhase("closed");
        sidebar?.dispatchEvent(new CustomEvent(TREE_STICKY_SYNC_EVENT));
      };
      animation.onfinish = finish;
      return () => {
        if (tickFrame) {
          window.cancelAnimationFrame(tickFrame);
        }
      };
    }
  }, [hasContent, phase]);

  useEffect(() => {
    return () => {
      try {
        animationRef.current?.cancel();
      } catch {
        // Ignore cleanup cancellation errors.
      }
      animationRef.current = null;
    };
  }, []);

  if (phase === "closed") {
    return null;
  }

  return (
    <div
      ref={groupRef}
      role="group"
      className="tree-group"
      data-tree-group-state={phase}
      aria-hidden={phase === "closing" ? true : undefined}
    >
      {children}
    </div>
  );
}

function RootNode({
  inlineRename,
  library,
  root,
  highlightedFolderId,
  onFolderContextMenu,
  onRootContextMenu
}: {
  inlineRename?: InlineRenameSession | null;
  library: LibraryState;
  root: RootRecord;
  highlightedFolderId: number | null;
  onRootContextMenu?: LibrarySidebarProps["onRootContextMenu"];
  onFolderContextMenu?: LibrarySidebarProps["onFolderContextMenu"];
}) {
  const rootFolderId = root.rootFolderId;
  const knownChildless = rootFolderId !== null && folderIsKnownChildless(library, rootFolderId);
  const expandable = rootFolderId !== null && !knownChildless;
  const expanded = expandable && library.expandedFolderIds.has(rootFolderId);
  const children = rootFolderId !== null ? library.folderChildrenByParent[rootFolderId] ?? [] : [];
  const selected = root.id === library.selectedRootId && library.selectedFolderId === rootFolderId;
  const color = root.color ?? DEFAULT_FOLDER_COLOR;
  const customColor = hasCustomFolderColor(root.color);
  const hasMore = rootFolderId !== null && Boolean(library.folderChildNextCursorByParent[rootFolderId]);
  const initialScanPending = rootFolderId === null || root.lastScanAt == null;
  const activeInteractiveIds = library.runningInteractiveFolderIds ?? library.scanningFolderIds;
  const countPending = initialScanPending || root.fileCount == null ||
    (rootFolderId !== null && Boolean(activeInteractiveIds?.has(rootFolderId)));
  const libraryDrag = useLibraryDrag();
  const canAcceptDrop = rootFolderId !== null && root.enabled && root.reachable !== false;
  const dropHandlers =
    canAcceptDrop && libraryDrag
      ? libraryDrag.getDropHandlers(
          { rootId: root.id, folderId: rootFolderId, isRoot: true },
          {
            canAutoExpand: expandable && !expanded,
            onAutoExpand: () => library.expandFolder(rootFolderId)
          }
        )
      : undefined;

  return (
    <div className="tree-branch">
      <div
        className={selected ? "tree-item selected" : "tree-item"}
        data-custom-color={customColor ? "true" : undefined}
        data-interactive-pointer-target-selector=".tree-label"
        data-depth="0"
        data-folder-id={rootFolderId ?? undefined}
        data-root-id={root.id}
        data-drop-target={
          rootFolderId !== null && libraryDrag?.isDropTarget(rootFolderId) ? "active" : undefined
        }
        data-tree-locate-highlight={
          rootFolderId !== null && rootFolderId === highlightedFolderId ? "true" : undefined
        }
        role="treeitem"
        aria-expanded={expandable ? expanded : undefined}
        aria-selected={selected}
        style={treeItemStyle(0, color)}
        {...dropHandlers}
      >
        {expandable ? <button
          className="tree-disclosure"
          data-pointer-glow="off"
          onClick={(event) => {
            if (event.altKey) {
              library.toggleFolderExpandedRecursive(rootFolderId);
            } else {
              library.toggleFolderExpanded(rootFolderId);
            }
          }}
          title={expanded ? "收合目录（按住 Alt 点击可递归收合）" : "展开目录（按住 Alt 点击可递归展开）"}
          type="button"
          aria-label={expanded ? "Collapse root" : "Expand root"}
        >
          <ChevronRight size={12} weight="regular" className="tree-disclosure-chevron" />
        </button> : <span className="tree-disclosure tree-disclosure--leaf" aria-hidden="true" />}
        <button
          className="tree-label"
          onClick={() => library.setSelectedRootId(root.id)}
          onContextMenu={(event) => {
            if (!onRootContextMenu) return;
            event.preventDefault();
            onRootContextMenu({ root, x: event.clientX, y: event.clientY, shiftKey: event.shiftKey });
          }}
          type="button"
        >
          <FolderGlyph icon={root.icon} color={root.color} open={folderShowsOpenIcon({ expanded, knownChildless, selected })} size={18} />
          <span data-button-content className="tree-name">{root.displayName}</span>
          {root.reachable === false ? <FolderX size={14} className="tree-root-offline" aria-label="资源库离线" /> : null}
          <TreeFileCount library={library} selected={selected} stored={root.fileCount ?? root.mediaCount} pending={countPending} />
        </button>
      </div>
      <AnimatedTreeGroup expanded={expanded} hasContent={children.length > 0 || hasMore}>
        {children.map((folder, index) => (
          <FolderNode
            depth={1}
            guides={[{ color, continues: index < children.length - 1 || hasMore }]}
            folder={folder}
            inlineRename={inlineRename}
            pending={initialScanPending}
            key={folder.id}
            library={library}
            highlightedFolderId={highlightedFolderId}
            onFolderContextMenu={onFolderContextMenu}
          />
        ))}
        <LoadMoreChildren folderId={rootFolderId} library={library} guides={[{ color, continues: false }]} />
      </AnimatedTreeGroup>
    </div>
  );
}

const FolderNode = memo(function FolderNode({
  depth,
  guides,
  folder,
  inlineRename,
  pending,
  highlightedFolderId,
  library,
  onFolderContextMenu
}: FolderNodeProps) {
  const children = library.folderChildrenByParent[folder.id] ?? [];
  const selected = library.selectedFolderId === folder.id;
  const knownChildless = folderIsKnownChildless(library, folder.id, folder.hasChildren);
  const expanded = !knownChildless && library.expandedFolderIds.has(folder.id);
  const showsOpenIcon = folderShowsOpenIcon({ expanded, knownChildless, selected });
  const color = folder.color ?? DEFAULT_FOLDER_COLOR;
  const customColor = hasCustomFolderColor(folder.color);
  const hasMore = Boolean(library.folderChildNextCursorByParent[folder.id]);
  const activeInteractiveIds = library.runningInteractiveFolderIds ?? library.scanningFolderIds;
  const countPending = pending || folder.fileCount == null || Boolean(activeInteractiveIds?.has(folder.id));
  const isRenaming = Boolean(
    inlineRename &&
      inlineRename.surface === "sidebar" &&
      inlineRename.target.kind === "folder" &&
      inlineRename.target.folder.id === folder.id
  );
  const libraryDrag = useLibraryDrag();
  const draggable = Boolean(libraryDrag) && folder.parentId !== null && !isRenaming;
  const dropHandlers = libraryDrag
    ? libraryDrag.getDropHandlers(
        { rootId: folder.rootId, folderId: folder.id, parentId: folder.parentId },
        {
          canAutoExpand: !knownChildless && !expanded,
          onAutoExpand: () => library.expandFolder(folder.id),
          reorderAxis: "vertical"
        }
      )
    : undefined;

  return (
    <div className="tree-branch">
      <div
        className={selected ? "tree-item selected" : "tree-item"}
        data-custom-color={customColor ? "true" : undefined}
        data-interactive-pointer-target-selector=".tree-label"
        data-depth={depth}
        data-folder-id={folder.id}
        data-root-id={folder.rootId}
        data-dragging={libraryDrag?.isDraggingFolder(folder.id) ? "true" : undefined}
        data-drop-target={libraryDrag?.isDropTarget(folder.id) ? "active" : undefined}
        data-drop-reorder={libraryDrag?.getDropReorderPlacement(folder.id) ?? undefined}
        data-tree-locate-highlight={folder.id === highlightedFolderId ? "true" : undefined}
        draggable={draggable || undefined}
        onDragStart={
          draggable && libraryDrag
            ? (event) => {
                libraryDrag.beginFolderDrag(folder, event);
              }
            : undefined
        }
        onDragEnd={draggable && libraryDrag ? () => libraryDrag.endDrag() : undefined}
        role="treeitem"
        aria-expanded={knownChildless ? undefined : expanded}
        aria-selected={selected}
        style={treeItemStyle(depth, color)}
        {...dropHandlers}
      >
        <TreeGuides guides={guides} />
        {knownChildless ? (
          <span className="tree-disclosure tree-disclosure--leaf" aria-hidden="true" />
        ) : (
          <button
            className="tree-disclosure"
            data-pointer-glow="off"
            onClick={(event) => {
              if (event.altKey) {
                library.toggleFolderExpandedRecursive(folder.id);
              } else {
                library.toggleFolderExpanded(folder.id);
              }
            }}
            title={expanded ? "收合文件夹（按住 Alt 点击可递归收合）" : "展开文件夹（按住 Alt 点击可递归展开）"}
            type="button"
            aria-label={expanded ? "Collapse folder" : "Expand folder"}
          >
            <ChevronRight size={12} weight="regular" className="tree-disclosure-chevron" />
          </button>
        )}
        {isRenaming && inlineRename ? (
          <div className="tree-label tree-label--renaming">
            <FolderGlyph icon={folder.icon} color={folder.color} open={showsOpenIcon} size={18} />
            <InlineRenameInput
              busy={inlineRename.busy}
              currentName={folder.name}
              kind="folder"
              onCancel={inlineRename.onCancel}
              onSubmit={inlineRename.onSubmit}
              serverError={inlineRename.serverError}
              variant="tree"
            />
            <TreeFileCount library={library} selected={selected} stored={folder.fileCount ?? folder.mediaCount} pending={countPending} />
          </div>
        ) : (
          <button
            className="tree-label"
            onClick={() => library.setSelectedFolder(folder)}
            onContextMenu={(event) => {
              if (!onFolderContextMenu) return;
              event.preventDefault();
              onFolderContextMenu({
                folder,
                x: event.clientX,
                y: event.clientY,
                shiftKey: event.shiftKey,
                surface: "sidebar"
              });
            }}
            type="button"
          >
            <FolderGlyph icon={folder.icon} color={folder.color} open={showsOpenIcon} size={18} />
            <span data-button-content className="tree-name">{folder.name}</span>
            <TreeFileCount library={library} selected={selected} stored={folder.fileCount ?? folder.mediaCount} pending={countPending} />
          </button>
        )}
      </div>
      <AnimatedTreeGroup expanded={expanded} hasContent={children.length > 0 || hasMore}>
        {children.map((child, index) => (
          <FolderNode
            depth={depth + 1}
            guides={[...guides, { color, continues: index < children.length - 1 || hasMore }]}
            folder={child}
            inlineRename={inlineRename}
            pending={pending}
            key={child.id}
            library={library}
            highlightedFolderId={highlightedFolderId}
            onFolderContextMenu={onFolderContextMenu}
          />
        ))}
        <LoadMoreChildren depth={depth + 1} folderId={folder.id} library={library} guides={[...guides, { color, continues: false }]} />
      </AnimatedTreeGroup>
    </div>
  );
}, areFolderNodePropsEqual);

type FolderNodeProps = {
  depth: number;
  guides: TreeGuide[];
  folder: FolderRecord;
  inlineRename?: InlineRenameSession | null;
  pending: boolean;
  highlightedFolderId: number | null;
  library: LibraryState;
  onFolderContextMenu?: LibrarySidebarProps["onFolderContextMenu"];
};

function areTreeGuidesEqual(a: TreeGuide[], b: TreeGuide[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].color !== b[i].color || a[i].continues !== b[i].continues) {
      return false;
    }
  }
  return true;
}

export function areFolderNodePropsEqual(prev: FolderNodeProps, next: FolderNodeProps): boolean {
  if (
    prev.depth !== next.depth ||
    prev.folder !== next.folder ||
    prev.pending !== next.pending ||
    prev.onFolderContextMenu !== next.onFolderContextMenu ||
    !areTreeGuidesEqual(prev.guides, next.guides)
  ) {
    return false;
  }
  const id = next.folder.id;
  const a = prev.library;
  const b = next.library;
  const prevExpanded = a.expandedFolderIds.has(id);
  const nextExpanded = b.expandedFolderIds.has(id);
  if (prevExpanded !== nextExpanded) return false;
  if (nextExpanded) {
    if (
      prev.highlightedFolderId !== next.highlightedFolderId ||
      prev.inlineRename !== next.inlineRename ||
      a.selectedFolderId !== b.selectedFolderId ||
      a.expandedFolderIds !== b.expandedFolderIds ||
      a.folderChildrenByParent !== b.folderChildrenByParent ||
      a.folderChildNextCursorByParent !== b.folderChildNextCursorByParent ||
      a.loadingFolderIds !== b.loadingFolderIds ||
      a.loadingMoreFolderIds !== b.loadingMoreFolderIds ||
      a.failedFolderIds !== b.failedFolderIds ||
      (a.runningInteractiveFolderIds ?? a.scanningFolderIds) !==
        (b.runningInteractiveFolderIds ?? b.scanningFolderIds) ||
      a.setSelectedFolder !== b.setSelectedFolder ||
      a.expandFolder !== b.expandFolder ||
      a.toggleFolderExpanded !== b.toggleFolderExpanded ||
      a.toggleFolderExpandedRecursive !== b.toggleFolderExpandedRecursive ||
      a.loadMoreFolderChildren !== b.loadMoreFolderChildren
    ) {
      return false;
    }
    if (
      b.selectedFolderId !== null &&
      (a.showChildFolderContents !== b.showChildFolderContents ||
        a.searchActive !== b.searchActive ||
        a.inventoryCount !== b.inventoryCount ||
        a.countingFiles !== b.countingFiles ||
        a.loading !== b.loading)
    ) {
      return false;
    }
    return true;
  }
  const prevSelected = a.selectedFolderId === id;
  const nextSelected = b.selectedFolderId === id;
  if (prevSelected !== nextSelected) return false;
  // Selected rows reflect inventoryCount / countingFiles / searchActive.
  if (
    nextSelected &&
    (a.showChildFolderContents !== b.showChildFolderContents ||
      a.searchActive !== b.searchActive ||
      a.inventoryCount !== b.inventoryCount ||
      a.countingFiles !== b.countingFiles ||
      a.loading !== b.loading)
  ) {
    return false;
  }
  const prevHighlighted = prev.highlightedFolderId === id;
  const nextHighlighted = next.highlightedFolderId === id;
  if (prevHighlighted !== nextHighlighted) return false;
  const prevRenaming =
    prev.inlineRename?.surface === "sidebar" &&
    prev.inlineRename.target.kind === "folder" &&
    prev.inlineRename.target.folder.id === id;
  const nextRenaming =
    next.inlineRename?.surface === "sidebar" &&
    next.inlineRename.target.kind === "folder" &&
    next.inlineRename.target.folder.id === id;
  if (prevRenaming !== nextRenaming || (nextRenaming && prev.inlineRename !== next.inlineRename)) {
    return false;
  }
  const prevActiveInteractive = (a.runningInteractiveFolderIds ?? a.scanningFolderIds)?.has(id) ?? false;
  const nextActiveInteractive = (b.runningInteractiveFolderIds ?? b.scanningFolderIds)?.has(id) ?? false;
  if (prevActiveInteractive !== nextActiveInteractive) return false;
  if (
    a.folderChildNextCursorByParent[id] !== b.folderChildNextCursorByParent[id] ||
    a.folderChildrenByParent[id] !== b.folderChildrenByParent[id] ||
    a.loadingFolderIds.has(id) !== b.loadingFolderIds.has(id) ||
    a.loadingMoreFolderIds.has(id) !== b.loadingMoreFolderIds.has(id) ||
    a.failedFolderIds.has(id) !== b.failedFolderIds.has(id)
  ) {
    return false;
  }
  return (
    a.setSelectedFolder === b.setSelectedFolder &&
    a.expandFolder === b.expandFolder &&
    a.toggleFolderExpanded === b.toggleFolderExpanded &&
    a.toggleFolderExpandedRecursive === b.toggleFolderExpandedRecursive
  );
}

function treeItemStyle(depth: number, color = DEFAULT_FOLDER_COLOR): CSSProperties {
  return {
    "--tree-depth": String(depth),
    "--tree-identity-color": color,
    "--tree-sticky-z": String(80 - Math.min(depth, 60))
  } as CSSProperties;
}

type TreeStickyTracker = {
  pinned: Set<HTMLElement>;
  occluded: Set<HTMLElement>;
};

const stickyTrackers = new WeakMap<HTMLElement, TreeStickyTracker>();

function trackerForSidebar(sidebar: HTMLElement): TreeStickyTracker {
  let tracker = stickyTrackers.get(sidebar);
  if (!tracker) {
    tracker = { pinned: new Set(), occluded: new Set() };
    stickyTrackers.set(sidebar, tracker);
  }
  return tracker;
}

function useTreeStickyOcclusion(
  sidebarRef: RefObject<HTMLElement | null>,
  treeDeps: {
    roots: RootRecord[];
    expandedFolderIds: Set<number>;
    folderChildrenByParent: Record<number, FolderRecord[]>;
    folderChildNextCursorByParent: Record<number, string | null>;
  }
): void {
  useLayoutEffect(() => {
    const sidebar = sidebarRef.current;
    if (!sidebar) return;
    updateTreeStickyOcclusion(sidebar);
  }, [
    sidebarRef,
    treeDeps.roots,
    treeDeps.expandedFolderIds,
    treeDeps.folderChildrenByParent,
    treeDeps.folderChildNextCursorByParent
  ]);

  useEffect(() => {
    const sidebar = sidebarRef.current;
    if (!sidebar) return;

    let frame = 0;
    const syncImmediate = () => {
      if (frame) {
        window.cancelAnimationFrame(frame);
        frame = 0;
      }
      updateTreeStickyOcclusion(sidebar);
    };
    const scheduleUpdate = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        updateTreeStickyOcclusion(sidebar);
      });
    };

    sidebar.addEventListener("scroll", scheduleUpdate, { passive: true });
    sidebar.addEventListener(TREE_STICKY_SYNC_EVENT, syncImmediate);
    const unsubscribeProgrammaticScroll = subscribeProgrammaticScroll(sidebar, syncImmediate);
    window.addEventListener("resize", scheduleUpdate);

    const resizeObserver =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleUpdate);
    resizeObserver?.observe(sidebar);
    const tree = sidebar.querySelector<HTMLElement>(".tree-list");
    if (tree) {
      resizeObserver?.observe(tree);
    }

    syncImmediate();

    return () => {
      sidebar.removeEventListener("scroll", syncImmediate);
      sidebar.removeEventListener(TREE_STICKY_SYNC_EVENT, syncImmediate);
      unsubscribeProgrammaticScroll();
      window.removeEventListener("resize", scheduleUpdate);
      resizeObserver?.disconnect();
      if (frame) {
        window.cancelAnimationFrame(frame);
      }
      clearTreeStickyOcclusion(sidebar);
    };
  }, [sidebarRef]);
}

function updateTreeStickyOcclusion(sidebar: HTMLElement): void {
  const tracker = trackerForSidebar(sidebar);
  if (sidebar.clientWidth <= 0 || sidebar.scrollTop <= 0) {
    clearTrackedStickyState(tracker);
    return;
  }

  const tree = sidebar.querySelector<HTMLElement>(".tree-list");
  if (!tree) {
    clearTrackedStickyState(tracker);
    return;
  }

  // Only expanded tree rows can ever pin. Measuring only those avoids an O(N)
  // layout read pass over hundreds of collapsed/leaf rows on every scroll tick.
  const expandedRows = Array.from(
    tree.querySelectorAll<HTMLElement>(".tree-item[role='treeitem'][aria-expanded='true']")
  );
  if (expandedRows.length === 0) {
    clearTrackedStickyState(tracker);
    return;
  }

  // Phase 1 (reads): measure sidebar and expanded branches with zero writes.
  const sidebarRect = sidebar.getBoundingClientRect();
  const stickyBaseTop = sidebarRect.top;
  const expandedCandidates = expandedRows
    .map(resolveTreeBranchCandidate)
    .filter((candidate): candidate is TreeBranchStickyCandidate<HTMLElement, HTMLElement> => candidate !== null);
  const pinnedLayouts = computeActiveStickyAncestors(expandedCandidates, stickyBaseTop);

  if (pinnedLayouts.length === 0) {
    clearTrackedStickyState(tracker);
    return;
  }

  const occlusionTop = pinnedLayouts.reduce(
    (top, layout) => Math.min(top, layout.actualTop),
    pinnedLayouts[0]?.actualTop ?? stickyBaseTop
  );
  const occlusionBottom = pinnedLayouts.reduce(
    (bottom, layout) => Math.max(bottom, layout.actualBottom),
    stickyBaseTop
  );
  const pinnedRows = new Set(pinnedLayouts.map((layout) => layout.row));
  const pinnedClipTopByRow = resolvePinnedClipTops(pinnedLayouts);

  // Sync sticky pin state before scanning non-pinned rows so rows leaving the
  // pinned set return to natural document flow and never break binary-search
  // monotonicity or skip occlusion clipping during fast scroll jumps.
  for (const previous of tracker.pinned) {
    if (!pinnedRows.has(previous)) {
      clearTreeRowPinned(previous);
    }
  }
  for (const layout of pinnedLayouts) {
    const offsetValue = Number((layout.stackTop - stickyBaseTop).toFixed(2));
    const offsetPx = `${offsetValue}px`;
    if (layout.row.style.getPropertyValue("--tree-sticky-offset") !== offsetPx) {
      layout.row.style.setProperty("--tree-sticky-offset", offsetPx);
    }
    if (layout.row.dataset.treeStickyPinned !== "true") {
      layout.row.dataset.treeStickyPinned = "true";
    }
  }

  // Locate only the narrow band of non-pinned rows overlapping [occlusionTop, occlusionBottom]
  // via binary search in O(log N + visible_band) instead of reading every row in the tree.
  const allRows = tree.querySelectorAll<HTMLElement>(".tree-item[role='treeitem'], .tree-page-row");
  const occludedBand: Array<{ row: HTMLElement; height: number; clippedTop: number }> = [];
  if (allRows.length > 0) {
    const startIndex = findFirstRowAtOrBelow(allRows, occlusionTop, pinnedRows);
    for (let index = startIndex; index < allRows.length; index += 1) {
      const row = allRows[index]!;
      if (pinnedRows.has(row)) continue;
      const rect = row.getBoundingClientRect();
      if (rect.top >= occlusionBottom) break;
      if (rect.bottom <= occlusionTop) continue;
      const height = rect.height || TREE_STICKY_ROW_HEIGHT;
      const clippedTop = Math.max(0, Math.min(height, occlusionBottom - rect.top));
      if (clippedTop > 0) {
        occludedBand.push({ row, height, clippedTop });
      }
    }
  }

  // Apply only changed clip attributes and clear rows that left the occluded set.
  const nextOccluded = new Set<HTMLElement>();

  for (const layout of pinnedLayouts) {
    const clipTop = pinnedClipTopByRow.get(layout.row) ?? 0;
    if (clipTop > 0) {
      applyTreeRowClip(layout.row, clipTop, layout.height);
      nextOccluded.add(layout.row);
    }
  }

  for (const entry of occludedBand) {
    applyTreeRowClip(entry.row, entry.clippedTop, entry.height);
    nextOccluded.add(entry.row);
  }

  for (const previous of tracker.occluded) {
    if (!nextOccluded.has(previous)) {
      clearTreeRowOcclusion(previous);
    }
  }
  tracker.pinned = pinnedRows;
  tracker.occluded = nextOccluded;
}

type PinnedTreeRowLayout = {
  actualBottom: number;
  actualTop: number;
  height: number;
  row: HTMLElement;
};

function resolveTreeBranchCandidate(
  row: HTMLElement
): TreeBranchStickyCandidate<HTMLElement, HTMLElement> | null {
  const branch = row.closest<HTMLElement>(".tree-branch");
  if (!branch) {
    return null;
  }
  const parentBranch = branch.parentElement?.closest<HTMLElement>(".tree-branch") ?? null;
  const branchRect = branch.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  const height = rowRect.height || TREE_STICKY_ROW_HEIGHT;
  return {
    branch,
    parentBranch,
    branchTop: branchRect.top,
    branchBottom: branchRect.bottom,
    height,
    row
  };
}

function findFirstRowAtOrBelow(
  rows: NodeListOf<HTMLElement>,
  thresholdTop: number,
  pinnedRows: ReadonlySet<HTMLElement>
): number {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    let probe = mid;
    while (probe < high && pinnedRows.has(rows[probe]!)) {
      probe += 1;
    }
    if (probe >= high) {
      high = mid;
      continue;
    }
    const rect = rows[probe]!.getBoundingClientRect();
    if (rect.bottom <= thresholdTop) {
      low = probe + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

function clearTrackedStickyState(tracker: TreeStickyTracker): void {
  if (tracker.pinned.size > 0) {
    tracker.pinned.forEach(clearTreeRowPinned);
    tracker.pinned.clear();
  }
  if (tracker.occluded.size > 0) {
    tracker.occluded.forEach(clearTreeRowOcclusion);
    tracker.occluded.clear();
  }
}

function clearTreeRowPinned(row: HTMLElement): void {
  if (row.hasAttribute("data-tree-sticky-pinned")) {
    row.removeAttribute("data-tree-sticky-pinned");
  }
  if (row.style.getPropertyValue("--tree-sticky-offset")) {
    row.style.removeProperty("--tree-sticky-offset");
  }
}

function resolvePinnedClipTops(pinnedLayouts: PinnedTreeRowLayout[]): Map<HTMLElement, number> {
  const clipTopByRow = new Map<HTMLElement, number>();
  let previousBottom = Number.NEGATIVE_INFINITY;
  pinnedLayouts.forEach((layout) => {
    const clippedTop = Math.max(
      0,
      Math.min(layout.height, previousBottom - layout.actualTop)
    );
    clipTopByRow.set(layout.row, clippedTop);
    previousBottom = Math.max(previousBottom, layout.actualBottom);
  });
  return clipTopByRow;
}

function clearTreeStickyOcclusion(sidebar: HTMLElement): void {
  const tracker = stickyTrackers.get(sidebar);
  if (tracker) {
    clearTrackedStickyState(tracker);
  }
}

function clearTreeRowOcclusion(row: HTMLElement): void {
  if (row.style.clipPath !== "") row.style.clipPath = "";
  if (row.style.pointerEvents !== "") row.style.pointerEvents = "";
  if (row.hasAttribute("data-tree-sticky-occluded")) {
    row.removeAttribute("data-tree-sticky-occluded");
  }
}

function applyTreeRowClip(row: HTMLElement, clippedTop: number, rowHeight: number): void {
  if (clippedTop <= 0) {
    clearTreeRowOcclusion(row);
    return;
  }
  const normalizedClipTop = Math.max(0, Math.min(rowHeight, clippedTop));
  const fullyOccluded = normalizedClipTop >= rowHeight - 0.5;
  const nextClip = fullyOccluded
    ? "inset(100% 0 0 0)"
    : `inset(${Math.min(Math.ceil(rowHeight), Math.ceil(normalizedClipTop + 1))}px 0 0 0)`;
  const nextPointerEvents = fullyOccluded ? "none" : "";
  if (row.style.clipPath !== nextClip) row.style.clipPath = nextClip;
  if (row.style.pointerEvents !== nextPointerEvents) row.style.pointerEvents = nextPointerEvents;
  if (row.dataset.treeStickyOccluded !== "true") row.dataset.treeStickyOccluded = "true";
}

function LoadMoreChildren({
  depth = 1,
  folderId,
  guides,
  library
}: {
  depth?: number;
  folderId: number | null;
  guides: TreeGuide[];
  library: LibraryState;
}) {
  if (!folderId || !library.folderChildNextCursorByParent[folderId]) {
    return null;
  }

  const loading = library.loadingMoreFolderIds.has(folderId);

  return (
    <div className="tree-page-row" style={treeItemStyle(depth)}>
      <TreeGuides guides={guides} />
      <button
      className="tree-load-more"
      disabled={loading}
      onClick={() => void library.loadMoreFolderChildren(folderId)}
      type="button"
    >
      <span data-button-content>Load more children</span>
      </button>
    </div>
  );
}

function hasCustomFolderColor(color?: string | null): boolean {
  if (!color) {
    return false;
  }
  const normalized = color.trim().toLowerCase();
  return normalized.length > 0 && normalized !== "#ffffff" && normalized !== "#fff";
}
