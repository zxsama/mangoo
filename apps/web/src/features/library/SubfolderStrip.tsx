import { Check, ChevronDown, ChevronRight } from "../../design/icons";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { FolderGlyph } from "./FolderGlyph";
import type { FolderRecord, MediaRecord } from "@mangoo/core-client";
import {
  mediaFileContentSignature,
  mediaThumbnailContentSignature,
  isBrowserRenderableImageExtension,
  mediaPreviewKind,
  preloadImageObjectUrl,
  previewPlaceholderDataUrl,
  readCachedThumbnailObjectUrl,
  rememberThumbnailObjectUrl,
  requestOriginalPreviewBlob,
  requestThumbnailBlob,
  requestThumbnailState,
  thumbnailObjectUrlCacheKey
} from "../../core/mediaResources";
import type { SubfolderSiblingPosition } from "./subfolderHierarchy";
import {
  formatSubfolderMagazineMeta,
  resolveMagazineTitleLengthTier
} from "./subfolderCountSummary.ts";
import { FileFormatArtwork, FileFormatBadge } from "../media-grid/FileFormatArtwork";
import { ThumbnailFadeUnderlay, useThumbnailFade } from "../media-grid/ThumbnailFadeUnderlay";
import { MediaLoadingRing } from "../loading/MediaLoadingRing";
import { InlineRenameInput, type InlineRenameSession } from "../file-ops/InlineRenameInput";
import { useLibraryDrag } from "../file-ops/LibraryDragProvider";
import {
  DEFAULT_FOLDER_COVER_STACKED,
  DEFAULT_FOLDER_LAYOUT_MODE,
  type FolderLayoutMode
} from "../media-grid/layoutMode";
import "./subfolderDrawer.css";

interface SubfolderStripProps {
  collapsed: boolean;
  folderCount: number;
  loading: boolean;
  showChildContents: boolean;
  onToggleCollapsed: () => void;
  onToggleShowChildContents: () => void;
}

interface SubfolderCardProps {
  ancestorGroupPositions?: readonly SubfolderSiblingPosition[];
  countsLoading?: boolean;
  coverLoaded: boolean;
  coverMedia: MediaRecord[];
  depth?: number;
  expandable?: boolean;
  expanded?: boolean;
  childStatus?: "empty" | "has-children" | "loading" | "unknown";
  hasExpandedChildren?: boolean;
  hasMoreSubfolders?: boolean;
  folder: FolderRecord;
  folderCoverStacked?: boolean;
  folderLayoutMode?: FolderLayoutMode;
  inheritedGroupPosition?: SubfolderSiblingPosition | null;
  inlineRename?: InlineRenameSession | null;
  loadingChildren?: boolean;
  nestedGroupPosition?: SubfolderSiblingPosition | null;
  newlyExpanded?: boolean;
  selected: boolean;
  subfolderCount?: number | null;
  onFolderContextMenu?: (event: {
    folder: FolderRecord;
    x: number;
    y: number;
    shiftKey: boolean;
    surface?: "grid" | "sidebar";
  }) => void;
  onOpenFolder: (folder: FolderRecord) => void;
  onAfterOpenFolder?: (folder: FolderRecord) => void;
  onSelectFolder: (folder: FolderRecord) => void;
  onToggleExpanded?: (folder: FolderRecord, options?: { recursive?: boolean }) => void;
}

export function SubfolderStrip({
  collapsed,
  folderCount,
  loading,
  showChildContents,
  onToggleCollapsed,
  onToggleShowChildContents
}: SubfolderStripProps) {
  const title = useMemo(() => {
    if (loading && folderCount === 0) {
      return "子文件夹";
    }
    return `子文件夹 (${folderCount})`;
  }, [folderCount, loading]);

  return (
    <section
      className={`subfolder-strip${collapsed ? " is-collapsed" : ""}`}
      aria-label="Child folders"
    >
      <header className="subfolder-strip-header">
        <button
          aria-expanded={!collapsed}
          aria-label={collapsed ? "Expand child folders" : "Collapse child folders"}
          className="subfolder-strip-header-button subfolder-strip-heading-button"
          data-pointer-glow="off"
          onClick={onToggleCollapsed}
          type="button"
        >
          <span data-button-content className="subfolder-strip-title">{title}</span>
          <span data-button-content className="subfolder-strip-heading-icon" aria-hidden="true">
            <ChevronDown size={15} className="subfolder-strip-heading-chevron" />
          </span>
        </button>

        <label
          className="subfolder-strip-header-button library-browser-content-toggle"
          data-button-feedback
          data-shortcut-action="toggleSubfolderContents"
          data-tooltip="切换显示子文件夹内容"
        >
          <input
            checked={showChildContents}
            onChange={() => onToggleShowChildContents()}
            type="checkbox"
          />
          <span className="library-browser-content-toggle-indicator" data-button-content aria-hidden="true">
            <Check size={12} className="library-browser-content-toggle-check" />
          </span>
          <span className="library-browser-content-toggle-label" data-button-content>显示子文件夹内容</span>
        </label>
      </header>
    </section>
  );
}

export const SubfolderCard = memo(function SubfolderCard({
  ancestorGroupPositions,
  countsLoading = false,
  coverLoaded,
  coverMedia,
  depth = 0,
  expandable = false,
  expanded = false,
  childStatus = "unknown",
  hasExpandedChildren = false,
  hasMoreSubfolders = false,
  folder,
  folderCoverStacked = DEFAULT_FOLDER_COVER_STACKED,
  folderLayoutMode = DEFAULT_FOLDER_LAYOUT_MODE,
  inheritedGroupPosition = null,
  inlineRename = null,
  loadingChildren = false,
  nestedGroupPosition = null,
  newlyExpanded = false,
  onFolderContextMenu,
  onOpenFolder,
  onAfterOpenFolder,
  onSelectFolder,
  onToggleExpanded,
  selected,
  subfolderCount = folder.hasChildren === false ? 0 : null
}: SubfolderCardProps) {
  const isNested = depth > 0;
  const nestedCoverScale = isNested ? Math.max(0.6, Math.pow(0.9, depth)) : 1;
  const parentCoverScale = isNested ? Math.max(0.6, Math.pow(0.9, Math.max(0, depth - 1))) : 1;
  const drawerLayers = useMemo(() => {
    if (!isNested) {
      return [];
    }
    const positions =
      ancestorGroupPositions && ancestorGroupPositions.length === depth
        ? ancestorGroupPositions
        : Array.from({ length: depth }, (_, idx) =>
            idx === 0
              ? (inheritedGroupPosition ?? "single")
              : idx === depth - 1
                ? (nestedGroupPosition ?? "single")
                : "middle"
          );
    return positions.map((position, idx) => {
      const level = idx + 1;
      const insetScale = Math.max(0.6, Math.pow(0.9, level - 1));
      return { insetScale, level, position };
    });
  }, [ancestorGroupPositions, depth, inheritedGroupPosition, isNested, nestedGroupPosition]);
  const isRenaming = Boolean(
    inlineRename &&
      inlineRename.surface === "grid" &&
      inlineRename.target.kind === "folder" &&
      inlineRename.target.folder.id === folder.id
  );
  const libraryDrag = useLibraryDrag();
  const handleDoubleClickOpen = () => {
    onAfterOpenFolder?.(folder);
    onOpenFolder(folder);
  };
  const draggable = Boolean(libraryDrag) && folder.parentId !== null && !isRenaming;
  const dropHandlers = libraryDrag
    ? libraryDrag.getDropHandlers(
        { rootId: folder.rootId, folderId: folder.id, parentId: folder.parentId },
        { reorderAxis: "horizontal" }
      )
    : undefined;
  const reorderPlacement = libraryDrag?.getDropReorderPlacement(folder.id) ?? null;
  const folderTint =
    folder.color &&
    /^#[0-9a-fA-F]{3,8}$/.test(folder.color) &&
    folder.color.toLowerCase() !== "#ffffff" &&
    folder.color.toLowerCase() !== "#fff"
      ? folder.color
      : undefined;
  const magazineMeta = formatSubfolderMagazineMeta({
    fileCount: folder.fileCount ?? folder.mediaCount,
    subfolderCount,
    hasMoreSubfolders,
    pending: countsLoading
  });
  const magazineTitleTier = resolveMagazineTitleLengthTier(folder.name);
  const countSummaryLabel = magazineMeta.label;
  const style = {
    "--subfolder-depth": String(depth),
    "--subfolder-depth-indent": "0px",
    "--subfolder-nested-cover-scale": nestedCoverScale.toFixed(4),
    "--subfolder-parent-cover-scale": parentCoverScale.toFixed(4),
    ...(folderTint ? { "--subfolder-folder-tint": folderTint } : {})
  } as CSSProperties;

  const coverMagazineOverlay = (
    <span className="subfolder-card-magazine-overlay">
      {!isRenaming ? (
        <span
          className="subfolder-card-magazine-head"
          data-has-expand={expandable ? "true" : undefined}
          aria-hidden="true"
        >
          <span
            className="subfolder-card-magazine-masthead"
            data-title-length={magazineTitleTier}
          >
            {folder.name}
          </span>
          <span className="subfolder-card-magazine-rule" />
        </span>
      ) : (
        <span className="subfolder-card-magazine-head-spacer" aria-hidden="true" />
      )}
      <span className="subfolder-card-magazine-footer">
        <span
          className="subfolder-card-magazine-stats"
          aria-label={countSummaryLabel}
        >
          <span aria-hidden="true" className="subfolder-card-magazine-colophon-rule" />
          {magazineMeta.loading ? (
            <span className="subfolder-card-magazine-loading-row">
              <MediaLoadingRing
                className="media-loading-ring subfolder-card-magazine-spinner"
                size={11}
              />
              <span className="subfolder-card-magazine-loading-tag">INDEX</span>
            </span>
          ) : (
            <span className="subfolder-card-magazine-colophon">
              <span className="subfolder-card-magazine-colophon-primary">
                <span className="subfolder-card-magazine-numeral">{magazineMeta.primaryCount}</span>
                <span className="subfolder-card-magazine-unit">{magazineMeta.primaryUnit}</span>
              </span>
              {magazineMeta.secondaryCount && magazineMeta.secondaryUnit ? (
                <span className="subfolder-card-magazine-colophon-secondary">
                  <span aria-hidden="true" className="subfolder-card-magazine-sep">/</span>
                  <span className="subfolder-card-magazine-subnum">{magazineMeta.secondaryCount}</span>
                  <span className="subfolder-card-magazine-subunit">{magazineMeta.secondaryUnit}</span>
                </span>
              ) : null}
            </span>
          )}
        </span>
      </span>
    </span>
  );

  return (
    <div
      className={selected ? "subfolder-card selected" : "subfolder-card"}
      data-cover-count={coverMedia.length}
      data-child-status={childStatus}
      data-depth={depth}
      data-folder-id={folder.id}
      data-folder-layout={folderLayoutMode}
      data-folder-stacked={folderCoverStacked ? "true" : undefined}
      data-folder-tinted={folderTint ? "true" : undefined}
      data-dragging={libraryDrag?.isDraggingFolder(folder.id) ? "true" : undefined}
      data-drop-target={libraryDrag?.isDropTarget(folder.id) ? "active" : undefined}
      data-drop-reorder={reorderPlacement ?? undefined}
      data-expanded-children={hasExpandedChildren ? "true" : undefined}
      data-inherited-position={isNested ? inheritedGroupPosition ?? "single" : undefined}
      data-nested={isNested ? "true" : undefined}
      data-nested-layer={depth > 1 ? "true" : undefined}
      data-nested-position={isNested ? nestedGroupPosition ?? "single" : undefined}
      data-newly-expanded={newlyExpanded ? "true" : undefined}
      draggable={draggable || undefined}
      onDragStart={
        draggable && libraryDrag
          ? (event) => {
              if (
                event.target instanceof Element &&
                event.target.closest("[data-card-overlay-button='true']")
              ) {
                event.preventDefault();
                return;
              }
              libraryDrag.beginFolderDrag(folder, event);
            }
          : undefined
      }
      onDragEnd={draggable && libraryDrag ? () => libraryDrag.endDrag() : undefined}
      style={style}
      {...dropHandlers}
    >
      {reorderPlacement ? (
        <span
          aria-hidden="true"
          className="subfolder-card-reorder-indicator"
          data-placement={reorderPlacement}
        />
      ) : null}
      {drawerLayers.map(({ insetScale, level, position }) => (
        <span
          aria-hidden="true"
          className="subfolder-card-drawer-tray"
          data-drawer-depth={level}
          data-drawer-position={position}
          key={level}
          style={
            {
              "--drawer-depth": String(level),
              "--drawer-inset-scale": insetScale.toFixed(4)
            } as CSSProperties
          }
        />
      ))}
      <div className="subfolder-card-motion-body">
        <div className="subfolder-card-cover-stage">
          {isRenaming && inlineRename ? (
            <div className="subfolder-card-main subfolder-card-main--renaming">
              <span className="subfolder-card-cover">
                <FolderCoverPreview folder={folder} coverLoaded={coverLoaded} coverMedia={coverMedia} />
                {coverMagazineOverlay}
                <span aria-hidden="true" className="thumbnail-card-sheen" />
                <span className="subfolder-card-pointer-surface" />
                <span className="library-thumbnail-interaction-ring" />
                <div
                  className="subfolder-card-rename-overlay"
                  data-has-expand={expandable ? "true" : undefined}
                >
                  <InlineRenameInput
                    busy={inlineRename.busy}
                    currentName={folder.name}
                    kind="folder"
                    onCancel={inlineRename.onCancel}
                    onSubmit={inlineRename.onSubmit}
                    serverError={inlineRename.serverError}
                    variant="cover"
                  />
                </div>
              </span>
            </div>
          ) : (
            <button
              aria-label={`Select ${folder.name} (${countSummaryLabel}); double-click to open folder`}
              aria-pressed={selected}
              className="subfolder-card-main"
              data-interactive-pointer-target-selector=".subfolder-card-pointer-surface"
              onClick={() => onSelectFolder(folder)}
              onDoubleClick={handleDoubleClickOpen}
              onContextMenu={(event) => {
                if (!onFolderContextMenu) return;
                event.preventDefault();
                onFolderContextMenu({
                  folder,
                  x: event.clientX,
                  y: event.clientY,
                  shiftKey: event.shiftKey,
                  surface: "grid"
                });
              }}
              type="button"
            >
              <span className="subfolder-card-cover">
                <FolderCoverPreview folder={folder} coverLoaded={coverLoaded} coverMedia={coverMedia} />
                {coverMagazineOverlay}
                <span aria-hidden="true" className="thumbnail-card-sheen" />
                <span className="subfolder-card-pointer-surface" />
                <span className="library-thumbnail-interaction-ring" />
              </span>
            </button>
          )}
          {expandable ? (
            <button
              aria-busy={loadingChildren || undefined}
              aria-disabled={loadingChildren || undefined}
              aria-label={expanded ? `Collapse ${folder.name}` : `Expand ${folder.name}`}
              aria-pressed={expanded}
              className="subfolder-card-expand"
              data-card-overlay-button="true"
              data-glass-surface="center"
              draggable={false}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                if (loadingChildren) return;
                onToggleExpanded?.(folder, { recursive: event.altKey });
              }}
              onDoubleClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onDragStart={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onMouseDown={(event) => {
                event.stopPropagation();
              }}
              onMouseUp={(event) => {
                event.stopPropagation();
              }}
              onPointerDown={(event) => {
                event.stopPropagation();
              }}
              onPointerUp={(event) => {
                event.stopPropagation();
              }}
              title={expanded ? "Collapse folder (Alt+click for all levels)" : "Expand folder (Alt+click for all levels)"}
              type="button"
            >
              {loadingChildren ? (
                <MediaLoadingRing className="media-loading-ring subfolder-card-expand-spinner" size={13} />
              ) : (
                <ChevronRight size={13} className="subfolder-card-expand-chevron" />
              )}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
});

function FolderCoverPreview({
  folder,
  coverLoaded,
  coverMedia
}: {
  folder: FolderRecord;
  coverLoaded: boolean;
  coverMedia: MediaRecord[];
}) {
  const coverSignature = coverMedia.map((item) => item.id).join(",");
  const [candidateIndex, setCandidateIndex] = useState(0);
  const prevCoverSignatureRef = useRef(coverSignature);
  if (prevCoverSignatureRef.current !== coverSignature) {
    prevCoverSignatureRef.current = coverSignature;
    if (candidateIndex !== 0) {
      setCandidateIndex(0);
    }
  }
  const safeCandidateIndex = Math.min(candidateIndex, Math.max(0, coverMedia.length - 1));
  const coverMediaItem = coverMedia[safeCandidateIndex] ?? null;
  const hasNextCandidate = safeCandidateIndex + 1 < coverMedia.length;
  const cacheKey = coverMediaItem
    ? thumbnailObjectUrlCacheKey(
        coverMediaItem.id,
        `folder-cover:${mediaFileContentSignature(coverMediaItem)}`,
        coverMediaItem.customThumbnailVersion ?? null
      )
    : null;
  const sharedCacheKey = coverMediaItem
    ? thumbnailObjectUrlCacheKey(
        coverMediaItem.id,
        mediaThumbnailContentSignature(coverMediaItem),
        null
      )
    : null;
  const [src, setSrc] = useState<string | null>(() =>
    (cacheKey ? readCachedThumbnailObjectUrl(cacheKey) : null) ??
    (sharedCacheKey ? readCachedThumbnailObjectUrl(sharedCacheKey) : null)
  );
  const [failed, setFailed] = useState(false);
  const presentationGeneration = coverMediaItem?.presentation?.generation;
  const [retryTick, setRetryTick] = useState(0);
  const retryCountRef = useRef(0);
  const repairRetryCountRef = useRef(0);
  const retryCacheKeyRef = useRef<string | null>(cacheKey);
  if (retryCacheKeyRef.current !== cacheKey) {
    retryCacheKeyRef.current = cacheKey;
    retryCountRef.current = 0;
    repairRetryCountRef.current = 0;
  }
  const loadedCacheKeyRef = useRef<string | null>(src ? cacheKey : null);
  const objectUrlRef = useRef<string | null>(src);
  const cacheOwnsObjectUrlRef = useRef(src !== null);
  const shouldFadeInRef = useRef(src === null);
  const fade = useThumbnailFade(Boolean(src) && !failed, shouldFadeInRef.current);

  useEffect(() => {
    if (!coverMediaItem || !cacheKey) {
      setSrc(null);
      setFailed(false);
      loadedCacheKeyRef.current = null;
      objectUrlRef.current = null;
      cacheOwnsObjectUrlRef.current = false;
      return undefined;
    }

    const cachedObjectUrl =
      readCachedThumbnailObjectUrl(cacheKey) ??
      (sharedCacheKey ? readCachedThumbnailObjectUrl(sharedCacheKey) : null);
    if (cachedObjectUrl) {
      shouldFadeInRef.current = false;
      loadedCacheKeyRef.current = cacheKey;
      objectUrlRef.current = cachedObjectUrl;
      cacheOwnsObjectUrlRef.current = true;
      setSrc(cachedObjectUrl);
      setFailed(false);
      return undefined;
    }

    let revoked = false;
    let objectUrl: string | null = null;
    let retryTimer: number | undefined;
    const controller = new AbortController();
    setFailed(false);
    if (loadedCacheKeyRef.current !== cacheKey) {
      loadedCacheKeyRef.current = null;
      setSrc(null);
    }

    const contentVersion =
      coverMediaItem.customThumbnailVersion ?? coverMediaItem.contentVersion;
    const canTryOriginalFallback =
      mediaPreviewKind(coverMediaItem) === "original-image" &&
      isBrowserRenderableImageExtension(coverMediaItem.ext) &&
      coverMediaItem.size <= 16 * 1024 * 1024;

    const schedulePendingRetry = () => {
      if (revoked || retryCountRef.current >= 15) {
        return;
      }
      const attempt = retryCountRef.current;
      retryCountRef.current += 1;
      const delayMs = attempt < 4 ? 450 : attempt < 9 ? 900 : 1500;
      retryTimer = window.setTimeout(() => {
        if (!revoked) setRetryTick((value) => value + 1);
      }, delayMs);
    };

    const scheduleRepairRetry = (): boolean => {
      if (revoked || repairRetryCountRef.current >= 3) {
        return false;
      }
      repairRetryCountRef.current += 1;
      retryTimer = window.setTimeout(() => {
        if (!revoked) setRetryTick((value) => value + 1);
      }, 600);
      return true;
    };

    const fetchViaThumbnailState = async (): Promise<Blob | null> => {
      const thumbnail = await requestThumbnailState(coverMediaItem, "visible", {
        signal: controller.signal
      });
      if (revoked) return null;
      if (thumbnail.state === "ready" && thumbnail.updatedAt !== null) {
        const shared = sharedCacheKey ? readCachedThumbnailObjectUrl(sharedCacheKey) : null;
        if (shared) {
          shouldFadeInRef.current = false;
          loadedCacheKeyRef.current = cacheKey;
          objectUrlRef.current = shared;
          cacheOwnsObjectUrlRef.current = true;
          setSrc(shared);
          return null;
        }
        try {
          return await requestThumbnailBlob(coverMediaItem.id, thumbnail.updatedAt, {
            contentVersion,
            requestPriority: "resource",
            resourcePriority: "visible",
            signal: controller.signal
          });
        } catch (blobCause) {
          if (isAbortError(blobCause)) {
            throw blobCause;
          }
          if (scheduleRepairRetry()) {
            return null;
          }
          throw blobCause;
        }
      }
      if (thumbnail.state === "pending" || thumbnail.state === "queued") {
        schedulePendingRetry();
        return null;
      }
      if (!canTryOriginalFallback) {
        if (hasNextCandidate && !revoked) {
          setCandidateIndex((value) => Math.min(coverMedia.length - 1, value + 1));
        }
        return null;
      }
      return requestOriginalPreviewBlob(coverMediaItem, {
        requestPriority: "resource",
        resourcePriority: "visible",
        signal: controller.signal
      });
    };

    const loadCoverBlob = async (): Promise<Blob | null> => {
      if (
        coverMediaItem.thumbnailState === "ready" &&
        contentVersion &&
        repairRetryCountRef.current === 0
      ) {
        try {
          return await requestThumbnailBlob(coverMediaItem.id, null, {
            contentVersion,
            requestPriority: "resource",
            resourcePriority: "visible",
            signal: controller.signal
          });
        } catch (cause) {
          if (isAbortError(cause)) {
            throw cause;
          }
          return fetchViaThumbnailState();
        }
      }
      return fetchViaThumbnailState();
    };

    loadCoverBlob()
      .catch((cause) => {
        if (isAbortError(cause)) {
          throw cause;
        }
        if (!canTryOriginalFallback) {
          return null;
        }
        return requestOriginalPreviewBlob(coverMediaItem, {
          requestPriority: "resource",
          resourcePriority: "visible",
          signal: controller.signal
        });
      })
      .then(async (blob) => {
        if (!blob || revoked) return;
        const createdUrl = URL.createObjectURL(blob);
        objectUrl = createdUrl;
        try {
          await preloadImageObjectUrl(createdUrl);
        } catch (decodeCause) {
          if (objectUrl === createdUrl && objectUrlRef.current !== createdUrl) {
            URL.revokeObjectURL(createdUrl);
            objectUrl = null;
          }
          throw decodeCause;
        }
        if (revoked) {
          if (objectUrl === createdUrl && objectUrlRef.current !== createdUrl) {
            URL.revokeObjectURL(createdUrl);
            objectUrl = null;
          }
          return;
        }
        loadedCacheKeyRef.current = cacheKey;
        objectUrlRef.current = createdUrl;
        cacheOwnsObjectUrlRef.current = rememberThumbnailObjectUrl(
          cacheKey,
          createdUrl,
          blob.size
        );
        setSrc(createdUrl);
        setFailed(false);
      })
      .catch((cause) => {
        if (objectUrl && objectUrlRef.current !== objectUrl) {
          URL.revokeObjectURL(objectUrl);
          objectUrl = null;
        }
        if (!revoked && !isAbortError(cause)) {
          if (hasNextCandidate) {
            setCandidateIndex((value) => Math.min(coverMedia.length - 1, value + 1));
          } else {
            setFailed(true);
          }
        }
      });

    return () => {
      revoked = true;
      window.clearTimeout(retryTimer);
      controller.abort();
      if (objectUrl && objectUrlRef.current !== objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
      if (objectUrl && objectUrlRef.current === objectUrl && !cacheOwnsObjectUrlRef.current) {
        URL.revokeObjectURL(objectUrl);
        objectUrlRef.current = null;
      }
    };
    // Keyed on cover content identity (`cacheKey` / `sharedCacheKey`) so viewport
    // re-prioritization does not re-fetch unchanged folder covers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey, sharedCacheKey, presentationGeneration, retryTick]);

  if ((!src || failed) && coverMediaItem) {
    const placeholder = previewPlaceholderDataUrl(coverMediaItem);
    return <span className="subfolder-card-cover-image-frame" data-cover-status="file">
      {placeholder ? <img alt="" className="subfolder-card-cover-image" draggable={false} src={placeholder} /> : <FileFormatArtwork file={coverMediaItem} />}
      <FileFormatBadge file={coverMediaItem} />
    </span>;
  }

  if (!src || failed) {
    const coverStatus = failed ? "failed" : coverMediaItem ? "loading" : coverLoaded ? "empty" : "loading";
    return (
      <span
        className="subfolder-card-cover-fallback"
        data-cover-status={coverStatus}
      >
        <FolderGlyph icon={folder.icon} color={folder.color} size={22} />
      </span>
    );
  }

  const underlayPlaceholder = coverMediaItem ? previewPlaceholderDataUrl(coverMediaItem) : null;
  return (
    <span className="subfolder-card-cover-image-frame" data-cover-status="ready">
      <ThumbnailFadeUnderlay active={fade.fadeActive} fallbackUrl={underlayPlaceholder} file={coverMediaItem} />
      <img
        alt=""
        className={
          shouldFadeInRef.current
            ? "subfolder-card-cover-image subfolder-card-cover-image--fade"
            : "subfolder-card-cover-image"
        }
        decoding="async"
        draggable={false}
        loading="eager"
        onAnimationEnd={fade.onAnimationEnd}
        onLoad={fade.onLoad}
        ref={fade.imgRef}
        src={src}
        onError={() => {
          if (hasNextCandidate) {
            setCandidateIndex((value) => Math.min(coverMedia.length - 1, value + 1));
          } else {
            setFailed(true);
          }
        }}
      />
      {coverMediaItem ? <FileFormatBadge file={coverMediaItem} /> : null}
    </span>
  );
}

function isAbortError(cause: unknown): boolean {
  return cause instanceof Error && cause.name === "AbortError";
}
