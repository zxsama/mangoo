import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent
} from "react";
import type { FolderRecord, MediaRecord, SearchParams } from "@mangoo/core-client";
import { createCoreClient } from "../../core/client";
import {
  mediaFileContentSignature,
  readCachedThumbnailObjectUrl,
  requestThumbnailState,
  thumbnailObjectUrlCacheKey
} from "../../core/mediaResources";
import { prefersReducedMotion } from "../../core/motion";
import type { LibraryState } from "../../core/useLibraryData";
import {
  ArrowRight,
  FolderOpen,
  History,
  LocateFixed,
  Search,
  X
} from "../../design/icons";
import { ModalSurface } from "../../design/overlays";
import { MediaLoadingRing } from "../loading/MediaLoadingRing";
import { formatByteSize } from "../media-grid/fileFormat";
import { FileFormatArtwork } from "../media-grid/FileFormatArtwork";
import { FolderGlyph } from "./FolderGlyph";
import {
  clearRecentQuickSearches,
  filterQuickSearchFolders,
  QUICK_SEARCH_FOLDER_LIMIT,
  readRecentQuickSearches,
  recordRecentQuickSearch,
  splitHighlightMatches,
  type QuickSearchFolderCandidate,
  type QuickSearchScope
} from "./quickSearchModel";
import "./quickSearch.css";

export type { QuickSearchFolderCandidate, QuickSearchScope };

type QuickSearchResultItem =
  | { kind: "folder"; id: string; folder: QuickSearchFolderCandidate }
  | { kind: "media"; id: string; media: MediaRecord };

interface IndicatorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function sameIndicatorRect(a: IndicatorRect | null, b: IndicatorRect | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function measureRelativeLayoutRect(
  node: HTMLElement,
  container: HTMLElement
): IndicatorRect | null {
  let x = 0;
  let y = 0;
  let current: HTMLElement | null = node;
  let reached = false;

  while (current && current !== container) {
    x += current.offsetLeft;
    y += current.offsetTop;
    const parent: Element | null = current.offsetParent;
    if (!(parent instanceof HTMLElement)) {
      break;
    }
    if (parent === container) {
      reached = true;
      break;
    }
    x += parent.clientLeft - parent.scrollLeft;
    y += parent.clientTop - parent.scrollTop;
    current = parent;
  }

  if (reached) {
    const width = node.offsetWidth;
    const height = node.offsetHeight;
    if (width <= 0 || height <= 0) return null;
    return { x, y, width, height };
  }

  const containerRect = container.getBoundingClientRect();
  const nodeRect = node.getBoundingClientRect();
  const width = node.offsetWidth || nodeRect.width;
  const height = node.offsetHeight || nodeRect.height;
  if (width <= 0 || height <= 0) return null;
  return {
    x: nodeRect.left - containerRect.left + container.scrollLeft - container.clientLeft,
    y: nodeRect.top - containerRect.top + container.scrollTop - container.clientTop,
    width,
    height
  };
}

interface QuickSearchDialogProps {
  open: boolean;
  library: LibraryState;
  onClose: () => void;
  onOpenFolder: (candidate: QuickSearchFolderCandidate) => void;
  onOpenMediaPreview: (media: MediaRecord) => void;
  onLocateMedia: (media: MediaRecord) => void;
  onApplyToLibrarySearch: (query: string) => void;
  restoreFocusRef?: React.RefObject<HTMLElement | null>;
}

const QUICK_SEARCH_DEBOUNCE_MS = 140;
const QUICK_SEARCH_MEDIA_LIMIT = 24;

const SCOPE_OPTIONS: ReadonlyArray<{ id: QuickSearchScope; label: string }> = [
  { id: "all", label: "全部" },
  { id: "files", label: "文件" },
  { id: "folders", label: "文件夹" },
  { id: "image", label: "图片" },
  { id: "video", label: "视频" },
  { id: "document", label: "文档" }
];

function collectFolderCandidates(
  roots: LibraryState["roots"],
  folders: LibraryState["folders"],
  folderChildrenByParent: LibraryState["folderChildrenByParent"]
): QuickSearchFolderCandidate[] {
  const rootNameById = new Map<number, string>();
  const seenFolderIds = new Set<number>();
  const candidates: QuickSearchFolderCandidate[] = [];

  for (const root of roots) {
    rootNameById.set(root.id, root.displayName);
    if (root.rootFolderId !== null) {
      seenFolderIds.add(root.rootFolderId);
    }
    candidates.push({
      key: `root:${root.id}`,
      kind: "root",
      rootId: root.id,
      folderId: root.rootFolderId,
      name: root.displayName,
      subtitle: "根目录",
      fileCount: root.fileCount ?? root.mediaCount ?? null,
      icon: root.icon,
      color: root.color,
      root
    });
  }

  const folderById = new Map<number, FolderRecord>();
  const registerFolder = (folder: FolderRecord) => {
    if (!folderById.has(folder.id)) {
      folderById.set(folder.id, folder);
    }
  };
  folders.forEach(registerFolder);
  for (const children of Object.values(folderChildrenByParent)) {
    children.forEach(registerFolder);
  }

  const resolveSubtitle = (folder: FolderRecord): string => {
    const segments: string[] = [];
    let parentId = folder.parentId;
    let guard = 0;
    while (parentId !== null && guard < 8) {
      const parent = folderById.get(parentId);
      if (!parent) break;
      if (parent.parentId !== null) {
        segments.unshift(parent.name);
      }
      parentId = parent.parentId;
      guard += 1;
    }
    const rootName = rootNameById.get(folder.rootId);
    if (rootName) {
      segments.unshift(rootName);
    }
    return segments.join(" / ") || "文件夹";
  };

  for (const folder of folderById.values()) {
    if (seenFolderIds.has(folder.id) || folder.parentId === null) {
      continue;
    }
    seenFolderIds.add(folder.id);
    candidates.push({
      key: `folder:${folder.id}`,
      kind: "folder",
      rootId: folder.rootId,
      folderId: folder.id,
      name: folder.name,
      subtitle: resolveSubtitle(folder),
      fileCount: folder.fileCount ?? folder.mediaCount ?? null,
      icon: folder.icon,
      color: folder.color,
      folder
    });
  }

  return candidates;
}

function fileGroupsForScope(scope: QuickSearchScope): SearchParams["fileGroups"] | undefined {
  if (scope === "image") return ["image"];
  if (scope === "video") return ["video"];
  if (scope === "document") return ["document", "code", "web"];
  return undefined;
}

function HighlightedText({ text, query }: { text: string; query: string }) {
  const segments = useMemo(() => splitHighlightMatches(text, query), [text, query]);
  return (
    <>
      {segments.map((segment, index) =>
        segment.matched ? (
          <mark className="quick-search-highlight" key={index}>
            {segment.text}
          </mark>
        ) : (
          <span key={index}>{segment.text}</span>
        )
      )}
    </>
  );
}

function QuickSearchMediaThumb({ media }: { media: MediaRecord }) {
  const cacheKey = useMemo(
    () =>
      thumbnailObjectUrlCacheKey(
        media.id,
        mediaFileContentSignature(media),
        media.customThumbnailVersion ?? null
      ),
    [media]
  );
  const [src, setSrc] = useState<string | null>(() => readCachedThumbnailObjectUrl(cacheKey));

  useEffect(() => {
    const cached = readCachedThumbnailObjectUrl(cacheKey);
    if (cached) {
      setSrc(cached);
      return undefined;
    }
    setSrc(null);
    if (media.kind !== "image" && media.kind !== "video" && !media.customThumbnailVersion) {
      return undefined;
    }
    let active = true;
    const controller = new AbortController();
    void requestThumbnailState(media, "visible", { signal: controller.signal })
      .then((thumb) => {
        if (!active || thumb.state !== "ready") return;
        const url = readCachedThumbnailObjectUrl(cacheKey);
        if (url) {
          setSrc(url);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
      controller.abort();
    };
  }, [cacheKey, media]);

  if (src) {
    return (
      <span className="quick-search-thumb">
        <img alt="" className="quick-search-thumb-img" decoding="async" draggable={false} src={src} />
      </span>
    );
  }
  return (
    <span className="quick-search-thumb quick-search-thumb--fallback">
      <FileFormatArtwork file={media} />
    </span>
  );
}

export function QuickSearchDialog({
  open,
  library,
  onClose,
  onOpenFolder,
  onOpenMediaPreview,
  onLocateMedia,
  onApplyToLibrarySearch,
  restoreFocusRef
}: QuickSearchDialogProps) {
  const titleId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const scopePillsRef = useRef<HTMLDivElement | null>(null);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const scrollAnimFrameRef = useRef<number | null>(null);
  const scrollTargetTopRef = useRef<number | null>(null);
  const scopeIndicatorAnimatedRef = useRef(false);
  const rowIndicatorAnimatedRef = useRef(false);
  const scopeAnimFrameRef = useRef<number | null>(null);
  const rowAnimFrameRef = useRef<number | null>(null);
  const client = useMemo(() => createCoreClient(), []);

  const [scopePillsNode, setScopePillsNode] = useState<HTMLDivElement | null>(null);
  const [listNode, setListNode] = useState<HTMLDivElement | null>(null);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<QuickSearchScope>("all");
  const [currentFolderOnly, setCurrentFolderOnly] = useState(false);
  const [recentSearches, setRecentSearches] = useState<string[]>(() => readRecentQuickSearches());
  const [mediaResults, setMediaResults] = useState<MediaRecord[]>([]);
  const [searchingMedia, setSearchingMedia] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [scopeIndicator, setScopeIndicator] = useState<IndicatorRect | null>(null);
  const [rowIndicator, setRowIndicator] = useState<IndicatorRect | null>(null);

  const handleScopePillsRef = useCallback((node: HTMLDivElement | null) => {
    scopePillsRef.current = node;
    setScopePillsNode(node);
  }, []);

  const handleListRef = useCallback((node: HTMLDivElement | null) => {
    listRef.current = node;
    setListNode(node);
  }, []);

  const cancelIndicatorAnimFrames = useCallback(() => {
    if (scopeAnimFrameRef.current !== null) {
      window.cancelAnimationFrame(scopeAnimFrameRef.current);
      scopeAnimFrameRef.current = null;
    }
    if (rowAnimFrameRef.current !== null) {
      window.cancelAnimationFrame(rowAnimFrameRef.current);
      rowAnimFrameRef.current = null;
    }
  }, []);

  const trimmedQuery = query.trim();

  const stopDampedScroll = useCallback(() => {
    if (scrollAnimFrameRef.current !== null) {
      window.cancelAnimationFrame(scrollAnimFrameRef.current);
      scrollAnimFrameRef.current = null;
    }
    scrollTargetTopRef.current = null;
  }, []);

  const smoothScrollBodyTo = useCallback(
    (targetTop: number) => {
      const container = listRef.current;
      if (!container) return;
      const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
      const clamped = Math.max(0, Math.min(maxTop, targetTop));
      if (prefersReducedMotion() || Math.abs(container.scrollTop - clamped) < 1) {
        stopDampedScroll();
        container.scrollTop = clamped;
        return;
      }
      scrollTargetTopRef.current = clamped;
      if (scrollAnimFrameRef.current !== null) return;

      let lastTime = performance.now();
      const step = (now: number) => {
        const body = listRef.current;
        const goal = scrollTargetTopRef.current;
        if (!body || goal === null) {
          scrollAnimFrameRef.current = null;
          return;
        }
        const dt = Math.min(48, Math.max(4, now - lastTime));
        lastTime = now;
        const delta = goal - body.scrollTop;
        if (Math.abs(delta) <= 0.6) {
          body.scrollTop = goal;
          scrollTargetTopRef.current = null;
          scrollAnimFrameRef.current = null;
          return;
        }
        const alpha = 1 - Math.exp(-dt * 0.018);
        body.scrollTop += delta * alpha;
        scrollAnimFrameRef.current = window.requestAnimationFrame(step);
      };
      scrollAnimFrameRef.current = window.requestAnimationFrame(step);
    },
    [stopDampedScroll]
  );

  useEffect(() => {
    if (!open) {
      stopDampedScroll();
      cancelIndicatorAnimFrames();
      scopeIndicatorAnimatedRef.current = false;
      rowIndicatorAnimatedRef.current = false;
      setScopeIndicator(null);
      setRowIndicator(null);
      return;
    }
    setRecentSearches(readRecentQuickSearches());
    setSearchError(null);
    setActiveIndex(0);
    lastPointerRef.current = null;
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => {
      window.cancelAnimationFrame(frame);
      stopDampedScroll();
      cancelIndicatorAnimFrames();
    };
  }, [cancelIndicatorAnimFrames, open, stopDampedScroll]);

  const allFolderCandidates = useMemo(() => {
    if (!open) return [];
    const collected = collectFolderCandidates(
      library.roots,
      library.folders,
      library.folderChildrenByParent
    );
    if (!currentFolderOnly || library.selectedRootId === null) {
      return collected;
    }
    return collected.filter((candidate) => candidate.rootId === library.selectedRootId);
  }, [
    currentFolderOnly,
    library.folderChildrenByParent,
    library.folders,
    library.roots,
    library.selectedRootId,
    open
  ]);

  const matchedFolders = useMemo(() => {
    if (!open) return [];
    if (scope !== "all" && scope !== "folders") return [];
    const limit = trimmedQuery
      ? scope === "folders"
        ? 18
        : QUICK_SEARCH_FOLDER_LIMIT
      : 5;
    return filterQuickSearchFolders(allFolderCandidates, trimmedQuery, limit);
  }, [allFolderCandidates, open, scope, trimmedQuery]);

  const quickIdleMedia = useMemo(() => {
    if (!open || trimmedQuery || scope === "folders") return [];
    const groups = fileGroupsForScope(scope);
    const items: MediaRecord[] = [];
    for (const item of library.media) {
      if (groups) {
        if (scope === "image" && item.kind !== "image") continue;
        if (scope === "video" && item.kind !== "video") continue;
        if (scope === "document" && item.kind !== "other") continue;
      }
      items.push(item);
      if (items.length >= 6) break;
    }
    return items;
  }, [library.media, open, scope, trimmedQuery]);

  useEffect(() => {
    if (!open) return undefined;
    if (!trimmedQuery || scope === "folders") {
      setMediaResults([]);
      setSearchingMedia(false);
      setSearchError(null);
      return undefined;
    }

    const controller = new AbortController();
    setSearchingMedia(true);
    setSearchError(null);

    const timer = window.setTimeout(() => {
      const params: SearchParams = {
        q: trimmedQuery,
        limit: QUICK_SEARCH_MEDIA_LIMIT,
        sort: "mtime_desc",
        includeDescendants: true
      };
      const fileGroups = fileGroupsForScope(scope);
      if (fileGroups) {
        params.fileGroups = fileGroups;
      }
      if (currentFolderOnly) {
        if (library.selectedRootId !== null) params.rootId = library.selectedRootId;
        if (library.selectedFolderId !== null) params.folderId = library.selectedFolderId;
      }
      void client
        .searchMedia(params, { signal: controller.signal, requestPriority: "interactive" })
        .then((page) => {
          if (controller.signal.aborted) return;
          setMediaResults(page.items);
          setSearchingMedia(false);
        })
        .catch((cause) => {
          if (controller.signal.aborted) return;
          setMediaResults([]);
          setSearchingMedia(false);
          setSearchError(cause instanceof Error ? cause.message : "搜索请求失败");
        });
    }, QUICK_SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    client,
    currentFolderOnly,
    library.selectedFolderId,
    library.selectedRootId,
    open,
    scope,
    trimmedQuery
  ]);

  const displayedMedia = trimmedQuery ? mediaResults : quickIdleMedia;

  const flatResults = useMemo<QuickSearchResultItem[]>(() => {
    const items: QuickSearchResultItem[] = [];
    for (const folder of matchedFolders) {
      items.push({ kind: "folder", id: folder.key, folder });
    }
    for (const media of displayedMedia) {
      items.push({ kind: "media", id: `media:${media.id}`, media });
    }
    return items;
  }, [displayedMedia, matchedFolders]);

  useEffect(() => {
    setActiveIndex((current) => {
      if (flatResults.length === 0) return 0;
      return Math.max(0, Math.min(current, flatResults.length - 1));
    });
  }, [flatResults.length]);

  const measureScopeIndicator = useCallback(() => {
    const container = scopePillsRef.current;
    if (!container || !open) return;
    const activePill = container.querySelector<HTMLElement>('[data-active="true"]');
    const next = activePill ? measureRelativeLayoutRect(activePill, container) : null;
    setScopeIndicator((prev) => (sameIndicatorRect(prev, next) ? prev : next));
    if (!next) {
      if (scopeAnimFrameRef.current !== null) {
        window.cancelAnimationFrame(scopeAnimFrameRef.current);
        scopeAnimFrameRef.current = null;
      }
      scopeIndicatorAnimatedRef.current = false;
      return;
    }
    if (!scopeIndicatorAnimatedRef.current && scopeAnimFrameRef.current === null) {
      scopeAnimFrameRef.current = window.requestAnimationFrame(() => {
        scopeAnimFrameRef.current = null;
        scopeIndicatorAnimatedRef.current = true;
      });
    }
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !scopePillsNode) return undefined;
    measureScopeIndicator();
    const handleAnimationEnd = () => {
      measureScopeIndicator();
    };
    scopePillsNode.addEventListener("animationend", handleAnimationEnd);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measureScopeIndicator);
      observer.observe(scopePillsNode);
      const activePill = scopePillsNode.querySelector<HTMLElement>('[data-active="true"]');
      if (activePill) {
        observer.observe(activePill);
      }
    }
    return () => {
      scopePillsNode.removeEventListener("animationend", handleAnimationEnd);
      observer?.disconnect();
    };
  }, [measureScopeIndicator, open, scope, scopePillsNode]);

  const measureRowIndicator = useCallback(() => {
    const container = listRef.current;
    if (!container || !open || flatResults.length === 0) {
      if (rowAnimFrameRef.current !== null) {
        window.cancelAnimationFrame(rowAnimFrameRef.current);
        rowAnimFrameRef.current = null;
      }
      rowIndicatorAnimatedRef.current = false;
      setRowIndicator((prev) => (prev === null ? prev : null));
      return;
    }
    const activeNode = container.querySelector<HTMLElement>(
      `[data-quick-search-index="${activeIndex}"]`
    );
    const next = activeNode ? measureRelativeLayoutRect(activeNode, container) : null;
    setRowIndicator((prev) => (sameIndicatorRect(prev, next) ? prev : next));
    if (!next) {
      if (rowAnimFrameRef.current !== null) {
        window.cancelAnimationFrame(rowAnimFrameRef.current);
        rowAnimFrameRef.current = null;
      }
      rowIndicatorAnimatedRef.current = false;
      return;
    }
    if (!rowIndicatorAnimatedRef.current && rowAnimFrameRef.current === null) {
      rowAnimFrameRef.current = window.requestAnimationFrame(() => {
        rowAnimFrameRef.current = null;
        rowIndicatorAnimatedRef.current = true;
      });
    }
  }, [activeIndex, flatResults.length, open]);

  useLayoutEffect(() => {
    if (!open || !listNode) return undefined;
    measureRowIndicator();
    const handleAnimationEnd = () => {
      measureRowIndicator();
    };
    listNode.addEventListener("animationend", handleAnimationEnd);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measureRowIndicator);
      observer.observe(listNode);
      const activeNode = listNode.querySelector<HTMLElement>(
        `[data-quick-search-index="${activeIndex}"]`
      );
      if (activeNode) {
        observer.observe(activeNode);
      }
    }
    return () => {
      listNode.removeEventListener("animationend", handleAnimationEnd);
      observer?.disconnect();
    };
  }, [activeIndex, flatResults, listNode, measureRowIndicator, open, recentSearches.length]);

  const ensureActiveRowVisible = useCallback(
    (nextIndex: number) => {
      const container = listRef.current;
      if (!container) return;
      const activeNode = container.querySelector<HTMLElement>(
        `[data-quick-search-index="${nextIndex}"]`
      );
      if (!activeNode) return;
      const rowRect = measureRelativeLayoutRect(activeNode, container);
      if (!rowRect) return;
      const rowTop = rowRect.y;
      const rowBottom = rowRect.y + rowRect.height;
      const margin = 10;
      if (rowTop < container.scrollTop + margin) {
        smoothScrollBodyTo(rowTop - margin);
      } else if (rowBottom > container.scrollTop + container.clientHeight - margin) {
        smoothScrollBodyTo(rowBottom - container.clientHeight + margin);
      }
    },
    [smoothScrollBodyTo]
  );

  const handleRowMouseMove = useCallback(
    (itemIndex: number, event: ReactMouseEvent<HTMLElement>) => {
      const last = lastPointerRef.current;
      if (last && last.x === event.clientX && last.y === event.clientY) {
        return;
      }
      lastPointerRef.current = { x: event.clientX, y: event.clientY };
      if (activeIndex !== itemIndex) {
        setActiveIndex(itemIndex);
      }
    },
    [activeIndex]
  );

  const commitRecent = useCallback(() => {
    if (trimmedQuery) {
      setRecentSearches(recordRecentQuickSearch(trimmedQuery));
    }
  }, [trimmedQuery]);

  const activateItem = useCallback(
    (item: QuickSearchResultItem, mode: "default" | "locate") => {
      commitRecent();
      onClose();
      if (item.kind === "folder") {
        onOpenFolder(item.folder);
        return;
      }
      if (mode === "locate") {
        onLocateMedia(item.media);
      } else {
        onOpenMediaPreview(item.media);
      }
    },
    [commitRecent, onClose, onLocateMedia, onOpenFolder, onOpenMediaPreview]
  );

  const handleApplyToLibrary = useCallback(() => {
    if (!trimmedQuery) return;
    commitRecent();
    onClose();
    onApplyToLibrarySearch(trimmedQuery);
  }, [commitRecent, onApplyToLibrarySearch, onClose, trimmedQuery]);

  const handleInputKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.key === "ArrowDown") {
        if (flatResults.length > 0) {
          event.preventDefault();
          const nextIndex = (activeIndex + 1) % flatResults.length;
          setActiveIndex(nextIndex);
          ensureActiveRowVisible(nextIndex);
        }
        return;
      }
      if (event.key === "ArrowUp") {
        if (flatResults.length > 0) {
          event.preventDefault();
          const nextIndex = (activeIndex - 1 + flatResults.length) % flatResults.length;
          setActiveIndex(nextIndex);
          ensureActiveRowVisible(nextIndex);
        }
        return;
      }
      if (event.key === "Enter") {
        if (event.shiftKey && trimmedQuery) {
          event.preventDefault();
          handleApplyToLibrary();
          return;
        }
        const selected = flatResults[activeIndex];
        if (selected) {
          event.preventDefault();
          activateItem(selected, event.ctrlKey || event.metaKey ? "locate" : "default");
          return;
        }
        if (trimmedQuery) {
          event.preventDefault();
          handleApplyToLibrary();
        }
      }
    },
    [
      activateItem,
      activeIndex,
      ensureActiveRowVisible,
      flatResults,
      handleApplyToLibrary,
      trimmedQuery
    ]
  );

  let runningIndex = 0;

  return (
    <ModalSurface
      ariaLabelledBy={titleId}
      className="quick-search-dialog"
      id="mangoo-quick-search-dialog"
      initialFocusRef={inputRef}
      onDismiss={onClose}
      open={open}
      restoreFocusRef={restoreFocusRef}
      rootId="quick-search"
    >
      <div className="quick-search-shell">
        <h2 className="quick-search-sr-title" id={titleId}>
          快速搜索
        </h2>
        <div className="quick-search-header">
          <div
            className="quick-search-input-box"
            data-has-value={query ? "true" : undefined}
          >
            <span aria-hidden="true" className="quick-search-leading-icon">
              <Search aria-hidden="true" size={15} />
            </span>
            <input
              aria-label="全局快速搜索文件名、文件夹、标签或备注"
              autoComplete="off"
              className="quick-search-input"
              data-pointer-glow="off"
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={handleInputKeyDown}
              placeholder="快速搜索文件、文件夹、标签与备注…"
              ref={inputRef}
              spellCheck={false}
              type="search"
              value={query}
            />
            {searchingMedia ? (
              <span aria-label="正在搜索" className="quick-search-busy" role="status">
                <MediaLoadingRing size={14} />
              </span>
            ) : null}
            {query ? (
              <button
                aria-label="清空搜索"
                className="quick-search-clear"
                onClick={() => {
                  setQuery("");
                  setActiveIndex(0);
                  inputRef.current?.focus();
                }}
                onMouseDown={(event) => event.preventDefault()}
                type="button"
              >
                <X aria-hidden="true" size={13} />
              </button>
            ) : null}
            <kbd className="quick-search-esc-badge">Esc</kbd>
          </div>

          <div className="quick-search-filters" role="tablist" aria-label="搜索类型筛选">
            <div
              className="quick-search-scope-pills"
              data-indicator-ready={scopeIndicator ? "true" : undefined}
              ref={handleScopePillsRef}
            >
              <span
                aria-hidden="true"
                className="quick-search-scope-indicator"
                data-animated={scopeIndicatorAnimatedRef.current ? "true" : undefined}
                data-visible={scopeIndicator ? "true" : undefined}
                style={
                  scopeIndicator
                    ? {
                        width: `${scopeIndicator.width}px`,
                        height: `${scopeIndicator.height}px`,
                        transform: `translate3d(${scopeIndicator.x}px, ${scopeIndicator.y}px, 0)`
                      }
                    : undefined
                }
              />
              {SCOPE_OPTIONS.map((option) => (
                <button
                  aria-selected={scope === option.id}
                  className="quick-search-scope-pill"
                  data-active={scope === option.id ? "true" : undefined}
                  key={option.id}
                  onClick={() => {
                    setScope(option.id);
                    setActiveIndex(0);
                    inputRef.current?.focus();
                  }}
                  onMouseDown={(event) => event.preventDefault()}
                  role="tab"
                  type="button"
                >
                  <span data-button-content>{option.label}</span>
                </button>
              ))}
            </div>
            <button
              aria-pressed={currentFolderOnly}
              className="quick-search-location-toggle"
              data-active={currentFolderOnly ? "true" : undefined}
              onClick={() => {
                setCurrentFolderOnly((current) => !current);
                setActiveIndex(0);
                inputRef.current?.focus();
              }}
              onMouseDown={(event) => event.preventDefault()}
              title="切换搜索范围：全部资源库 / 仅当前目录"
              type="button"
            >
              <FolderOpen aria-hidden="true" size={13} />
              <span data-button-content>{currentFolderOnly ? "当前目录" : "全部资源库"}</span>
            </button>
          </div>
        </div>

        <div
          aria-label="快速搜索结果"
          className="quick-search-body"
          data-row-indicator-ready={rowIndicator ? "true" : undefined}
          onPointerDown={stopDampedScroll}
          onWheel={stopDampedScroll}
          ref={handleListRef}
          role="listbox"
        >
          <div
            aria-hidden="true"
            className="quick-search-active-indicator"
            data-animated={rowIndicatorAnimatedRef.current ? "true" : undefined}
            data-visible={rowIndicator ? "true" : undefined}
            style={
              rowIndicator
                ? {
                    width: `${rowIndicator.width}px`,
                    height: `${rowIndicator.height}px`,
                    transform: `translate3d(${rowIndicator.x}px, ${rowIndicator.y}px, 0)`
                  }
                : undefined
            }
          />

          {!trimmedQuery && recentSearches.length > 0 ? (
            <section className="quick-search-section">
              <div className="quick-search-section-header">
                <span>最近搜索</span>
                <button
                  className="quick-search-section-action"
                  onClick={() => {
                    clearRecentQuickSearches();
                    setRecentSearches([]);
                    inputRef.current?.focus();
                  }}
                  onMouseDown={(event) => event.preventDefault()}
                  type="button"
                >
                  <span data-button-content>清空</span>
                </button>
              </div>
              <div className="quick-search-recent-chips">
                {recentSearches.map((entry) => (
                  <button
                    className="quick-search-recent-chip"
                    key={entry}
                    onClick={() => {
                      setQuery(entry);
                      setActiveIndex(0);
                      inputRef.current?.focus();
                    }}
                    onMouseDown={(event) => event.preventDefault()}
                    type="button"
                  >
                    <History aria-hidden="true" size={12} />
                    <span>{entry}</span>
                  </button>
                ))}
              </div>
            </section>
          ) : null}

          {searchError ? (
            <div className="quick-search-empty" role="alert">
              搜索暂时不可用：{searchError}
            </div>
          ) : null}

          {matchedFolders.length > 0 ? (
            <section className="quick-search-section">
              <div className="quick-search-section-header">
                <span>{trimmedQuery ? `文件夹 (${matchedFolders.length})` : "快速跳转目录"}</span>
              </div>
              <div className="quick-search-list">
                {matchedFolders.map((folder) => {
                  const itemIndex = runningIndex++;
                  const isActive = itemIndex === activeIndex;
                  const resultItem: QuickSearchResultItem = {
                    kind: "folder",
                    id: folder.key,
                    folder
                  };
                  return (
                    <button
                      aria-selected={isActive}
                      className="quick-search-row"
                      data-active={isActive ? "true" : undefined}
                      data-quick-search-index={itemIndex}
                      key={folder.key}
                      onClick={() => activateItem(resultItem, "default")}
                      onMouseMove={(event) => handleRowMouseMove(itemIndex, event)}
                      role="option"
                      type="button"
                    >
                      <span className="quick-search-folder-badge">
                        <FolderGlyph icon={folder.icon} color={folder.color} size={18} />
                      </span>
                      <span className="quick-search-row-copy">
                        <span className="quick-search-row-title">
                          <HighlightedText query={trimmedQuery} text={folder.name} />
                        </span>
                        <span className="quick-search-row-subtitle">{folder.subtitle}</span>
                      </span>
                      {folder.fileCount !== null ? (
                        <span className="quick-search-row-meta">
                          {folder.fileCount.toLocaleString()} 项
                        </span>
                      ) : null}
                      <ArrowRight aria-hidden="true" className="quick-search-row-chevron" size={14} />
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          {displayedMedia.length > 0 ? (
            <section className="quick-search-section">
              <div className="quick-search-section-header">
                <span>
                  {trimmedQuery
                    ? `文件 (${displayedMedia.length}${displayedMedia.length >= QUICK_SEARCH_MEDIA_LIMIT ? "+" : ""})`
                    : "当前目录文件"}
                </span>
                {trimmedQuery ? (
                  <button
                    className="quick-search-section-action"
                    onClick={handleApplyToLibrary}
                    type="button"
                  >
                    <span data-button-content>在主视图中筛选</span>
                  </button>
                ) : null}
              </div>
              <div className="quick-search-list">
                {displayedMedia.map((media) => {
                  const itemIndex = runningIndex++;
                  const isActive = itemIndex === activeIndex;
                  const resultItem: QuickSearchResultItem = {
                    kind: "media",
                    id: `media:${media.id}`,
                    media
                  };
                  const dims =
                    media.width && media.height ? `${media.width} × ${media.height}` : "";
                  const sizeLabel = media.size > 0 ? formatByteSize(media.size) : "";
                  const metaParts = [media.ext?.toUpperCase(), dims, sizeLabel].filter(Boolean);
                  return (
                    <div
                      aria-selected={isActive}
                      className="quick-search-row quick-search-row--media"
                      data-active={isActive ? "true" : undefined}
                      data-interactive-pointer-owner="true"
                      data-quick-search-index={itemIndex}
                      key={media.id}
                      onMouseMove={(event) => handleRowMouseMove(itemIndex, event)}
                      role="option"
                    >
                      <button
                        className="quick-search-row-main"
                        onClick={() => activateItem(resultItem, "default")}
                        type="button"
                      >
                        <QuickSearchMediaThumb media={media} />
                        <span className="quick-search-row-copy">
                          <span className="quick-search-row-title">
                            <HighlightedText query={trimmedQuery} text={media.name} />
                          </span>
                          <span className="quick-search-row-subtitle">
                            {metaParts.join(" · ") || "媒体文件"}
                          </span>
                        </span>
                      </button>
                      <button
                        aria-label={`定位 ${media.name} 所在文件夹`}
                        className="quick-search-row-action"
                        onClick={(event) => {
                          event.stopPropagation();
                          activateItem(resultItem, "locate");
                        }}
                        title="在文件夹中定位 (Ctrl+Enter)"
                        type="button"
                      >
                        <LocateFixed aria-hidden="true" size={14} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}

          {!searchingMedia && !searchError && flatResults.length === 0 ? (
            <div className="quick-search-empty">
              <span>
                {trimmedQuery
                  ? `未找到与“${trimmedQuery}”匹配的内容`
                  : "输入关键词以搜索全部文件、文件夹、标签或备注"}
              </span>
              {trimmedQuery ? (
                <button
                  className="quick-search-empty-apply"
                  onClick={handleApplyToLibrary}
                  type="button"
                >
                  <span data-button-content>在主视图中应用筛选</span>
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        <footer className="quick-search-footer">
          <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
          <span><kbd>Enter</kbd> 打开 / 预览</span>
          <span><kbd>Ctrl</kbd>+<kbd>Enter</kbd> 定位文件</span>
          <span><kbd>Shift</kbd>+<kbd>Enter</kbd> 主视图筛选</span>
        </footer>
      </div>
    </ModalSurface>
  );
}
