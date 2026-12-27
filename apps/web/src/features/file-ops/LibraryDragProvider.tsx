import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactNode
} from "react";
import type { FolderRecord, MediaRecord } from "@mangoo/core-client";
import { getDesktopShellActions, startFileDrag } from "../../core/desktop";
import {
  createLibraryErrorReportAttempt,
  reportLibraryError,
  type NotificationLibraryContext
} from "../../core/notificationReporting";
import type { FileOpResult, LibraryState } from "../../core/useLibraryData";
import {
  buildFolderParentMap,
  canDropLibraryPayload,
  canReorderSiblingFolder,
  MANGOO_LIBRARY_DRAG_MIME,
  parseDragPayload,
  resolveDropEffect,
  resolveSiblingReorderPlacement,
  serializeDragPayload,
  type FolderReorderAxis,
  type FolderReorderPlacement,
  type LibraryDragPayload,
  type LibraryDropTarget
} from "./libraryDragDrop";

const AUTO_EXPAND_HOVER_MS = 500;
const NATIVE_DRAG_DROP_GRACE_MS = 220;
const DRAG_ICON_MAX_EDGE_PX = 72;

export interface DropTargetOptions {
  canAutoExpand?: boolean;
  onAutoExpand?: () => void;
  reorderAxis?: FolderReorderAxis;
}

export interface DropTargetHandlers {
  onDragEnter: (event: DragEvent<HTMLElement>) => void;
  onDragOver: (event: DragEvent<HTMLElement>) => void;
  onDragLeave: (event: DragEvent<HTMLElement>) => void;
  onDrop: (event: DragEvent<HTMLElement>) => void;
}

export interface LibraryDragContextValue {
  activePayload: LibraryDragPayload | null;
  dropTargetFolderId: number | null;
  warmFilePath: (item: MediaRecord) => void;
  beginFileDrag: (
    item: MediaRecord,
    event: DragEvent<HTMLElement>,
    sourceEl: HTMLElement | null
  ) => void;
  beginFolderDrag: (folder: FolderRecord, event: DragEvent<HTMLElement>) => void;
  endDrag: () => void;
  isDraggingFile: (fileId: number) => boolean;
  isDraggingFolder: (folderId: number) => boolean;
  isDropTarget: (folderId: number) => boolean;
  getDropReorderPlacement: (folderId: number) => FolderReorderPlacement | null;
  getDropHandlers: (
    target: LibraryDropTarget,
    options?: DropTargetOptions
  ) => DropTargetHandlers;
}

const LibraryDragContext = createContext<LibraryDragContextValue | null>(null);

export function useLibraryDrag(): LibraryDragContextValue | null {
  return useContext(LibraryDragContext);
}

export function LibraryDragProvider({
  children,
  library,
  notificationContext = null
}: {
  children: ReactNode;
  library: LibraryState;
  notificationContext?: NotificationLibraryContext | null;
}) {
  const [activePayload, setActivePayload] = useState<LibraryDragPayload | null>(null);
  const [dropTargetFolderId, setDropTargetFolderId] = useState<number | null>(null);
  const [dropReorderTarget, setDropReorderTarget] = useState<{
    folderId: number;
    placement: FolderReorderPlacement;
  } | null>(null);

  const activePayloadRef = useRef<LibraryDragPayload | null>(null);
  const dropTargetFolderIdRef = useRef<number | null>(null);
  const dropReorderTargetRef = useRef<{
    folderId: number;
    placement: FolderReorderPlacement;
  } | null>(null);
  const dragSessionTokenRef = useRef(0);
  const nativeCleanupTimerRef = useRef<number | null>(null);
  const autoExpandTimerRef = useRef<number | null>(null);
  const autoExpandFolderIdRef = useRef<number | null>(null);
  const moveInFlightRef = useRef(false);
  const libraryRef = useRef(library);
  libraryRef.current = library;
  const notificationContextRef = useRef(notificationContext);
  notificationContextRef.current = notificationContext;

  const folderParentsById = useMemo(() => {
    const extra: FolderRecord[] = [];
    for (const items of Object.values(library.folderDescendantsByParent)) {
      extra.push(...items);
    }
    return buildFolderParentMap(library.folderChildrenByParent, extra);
  }, [library.folderChildrenByParent, library.folderDescendantsByParent]);
  const folderParentsByIdRef = useRef(folderParentsById);
  folderParentsByIdRef.current = folderParentsById;

  const clearAutoExpandTimer = useCallback(() => {
    if (autoExpandTimerRef.current !== null) {
      window.clearTimeout(autoExpandTimerRef.current);
      autoExpandTimerRef.current = null;
    }
    autoExpandFolderIdRef.current = null;
  }, []);

  const clearNativeCleanupTimer = useCallback(() => {
    if (nativeCleanupTimerRef.current !== null) {
      window.clearTimeout(nativeCleanupTimerRef.current);
      nativeCleanupTimerRef.current = null;
    }
  }, []);

  const setHoveredDropTarget = useCallback(
    (folderId: number | null) => {
      if (dropTargetFolderIdRef.current === folderId) return;
      dropTargetFolderIdRef.current = folderId;
      setDropTargetFolderId(folderId);
      if (folderId === null || autoExpandFolderIdRef.current !== folderId) {
        clearAutoExpandTimer();
      }
    },
    [clearAutoExpandTimer]
  );

  const setHoveredDropReorder = useCallback(
    (next: { folderId: number; placement: FolderReorderPlacement } | null) => {
      const current = dropReorderTargetRef.current;
      if (
        current?.folderId === next?.folderId &&
        current?.placement === next?.placement
      ) {
        return;
      }
      dropReorderTargetRef.current = next;
      setDropReorderTarget(next);
    },
    []
  );

  const clearDragSession = useCallback(() => {
    clearNativeCleanupTimer();
    clearAutoExpandTimer();
    activePayloadRef.current = null;
    setActivePayload(null);
    setHoveredDropTarget(null);
    setHoveredDropReorder(null);
  }, [clearAutoExpandTimer, clearNativeCleanupTimer, setHoveredDropReorder, setHoveredDropTarget]);

  const scheduleNativeCleanup = useCallback(
    (sessionToken: number) => {
      clearNativeCleanupTimer();
      nativeCleanupTimerRef.current = window.setTimeout(() => {
        nativeCleanupTimerRef.current = null;
        if (dragSessionTokenRef.current !== sessionToken) return;
        clearDragSession();
      }, NATIVE_DRAG_DROP_GRACE_MS);
    },
    [clearDragSession, clearNativeCleanupTimer]
  );

  useEffect(() => {
    // Prevent Chromium from navigating the window to file:// URLs if an OS-bridged
    // file drag is released over non-target areas of the Mangoo window.
    const onWindowDragOver = (event: globalThis.DragEvent) => {
      if (event.defaultPrevented || !activePayloadRef.current) return;
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "none";
      }
      setHoveredDropTarget(null);
      setHoveredDropReorder(null);
    };
    const onWindowDrop = (event: globalThis.DragEvent) => {
      if (event.defaultPrevented || !activePayloadRef.current) return;
      event.preventDefault();
      clearDragSession();
    };
    const onWindowDragEnd = () => {
      if (activePayloadRef.current) {
        clearDragSession();
      }
    };
    window.addEventListener("dragover", onWindowDragOver);
    window.addEventListener("drop", onWindowDrop);
    window.addEventListener("dragend", onWindowDragEnd);
    return () => {
      window.removeEventListener("dragover", onWindowDragOver);
      window.removeEventListener("drop", onWindowDrop);
      window.removeEventListener("dragend", onWindowDragEnd);
      clearNativeCleanupTimer();
      clearAutoExpandTimer();
    };
  }, [
    clearAutoExpandTimer,
    clearDragSession,
    clearNativeCleanupTimer,
    setHoveredDropReorder,
    setHoveredDropTarget
  ]);

  const warmFilePath = useCallback((item: MediaRecord) => {
    libraryRef.current.warmFolderAncestors(item.rootId, item.folderId);
  }, []);

  const beginFileDrag = useCallback(
    (item: MediaRecord, event: DragEvent<HTMLElement>, sourceEl: HTMLElement | null) => {
      clearNativeCleanupTimer();
      clearAutoExpandTimer();
      const sessionToken = ++dragSessionTokenRef.current;
      const payload: LibraryDragPayload = {
        kind: "files",
        rootId: item.rootId,
        fileIds: [item.id],
        sourceFolderIds: [item.folderId]
      };
      activePayloadRef.current = payload;
      setActivePayload(payload);
      setHoveredDropTarget(null);

      try {
        event.dataTransfer.setData(MANGOO_LIBRARY_DRAG_MIME, serializeDragPayload(payload));
        event.dataTransfer.setData("text/plain", item.name);
        event.dataTransfer.effectAllowed = "copyMove";
      } catch {
        // Synthetic or restricted DataTransfer instances may disallow mutation.
      }

      const desktopPath = libraryRef.current.resolveItemPathSync({
        rootId: item.rootId,
        folderId: item.folderId,
        fileName: item.name
      });
      const hasNativeDrag = Boolean(getDesktopShellActions()?.startFileDrag);
      if (hasNativeDrag && desktopPath && event.nativeEvent.isTrusted) {
        event.preventDefault();
        const iconDataUrl = captureThumbnailDragIcon(sourceEl);
        void startFileDrag({
          paths: [desktopPath],
          iconDataUrl: iconDataUrl ?? undefined
        }).finally(() => {
          // DoDragDrop exits right after queuing Chromium's async drop event; keep
          // the payload briefly so an internal drop target can consume it.
          scheduleNativeCleanup(sessionToken);
        });
      }
    },
    [clearAutoExpandTimer, clearNativeCleanupTimer, scheduleNativeCleanup, setHoveredDropTarget]
  );

  const beginFolderDrag = useCallback(
    (folder: FolderRecord, event: DragEvent<HTMLElement>) => {
      if (folder.parentId === null) {
        event.preventDefault();
        return;
      }
      clearNativeCleanupTimer();
      clearAutoExpandTimer();
      dragSessionTokenRef.current += 1;
      const payload: LibraryDragPayload = {
        kind: "folder",
        rootId: folder.rootId,
        folderId: folder.id,
        parentId: folder.parentId
      };
      activePayloadRef.current = payload;
      setActivePayload(payload);
      setHoveredDropTarget(null);

      try {
        event.dataTransfer.setData(MANGOO_LIBRARY_DRAG_MIME, serializeDragPayload(payload));
        event.dataTransfer.setData("text/plain", folder.name);
        event.dataTransfer.effectAllowed = "move";
      } catch {
        // Synthetic or restricted DataTransfer instances may disallow mutation.
      }
    },
    [clearAutoExpandTimer, clearNativeCleanupTimer, setHoveredDropTarget]
  );

  const endDrag = useCallback(() => {
    clearDragSession();
  }, [clearDragSession]);

  const scheduleAutoExpand = useCallback(
    (folderId: number, onAutoExpand: () => void) => {
      if (autoExpandFolderIdRef.current === folderId) return;
      clearAutoExpandTimer();
      autoExpandFolderIdRef.current = folderId;
      autoExpandTimerRef.current = window.setTimeout(() => {
        autoExpandTimerRef.current = null;
        if (dropTargetFolderIdRef.current !== folderId || !activePayloadRef.current) return;
        onAutoExpand();
      }, AUTO_EXPAND_HOVER_MS);
    },
    [clearAutoExpandTimer]
  );

  const executeDropMove = useCallback(
    async (payload: LibraryDragPayload, targetFolderId: number) => {
      if (moveInFlightRef.current) return;
      moveInFlightRef.current = true;
      try {
        const result =
          payload.kind === "files"
            ? await libraryRef.current.moveItems({
                fileIds: payload.fileIds,
                targetFolderId
              })
            : await libraryRef.current.moveItems({
                folderIds: [payload.folderId],
                targetFolderId
              });
        if (!result.ok) {
          void reportLibraryError(
            createLibraryErrorReportAttempt(notificationContextRef.current),
            {
              source: "file-move",
              target: `folder:${targetFolderId}`,
              code: result.code ?? "move-failed",
              message: formatDragMoveFailure(result)
            }
          );
        }
      } finally {
        moveInFlightRef.current = false;
      }
    },
    []
  );

  const executeFolderReorder = useCallback(
    async (
      parentFolderId: number,
      movedFolderId: number,
      anchorFolderId: number,
      placement: FolderReorderPlacement
    ) => {
      if (moveInFlightRef.current) return;
      moveInFlightRef.current = true;
      try {
        await libraryRef.current.reorderFolderChildren(
          parentFolderId,
          movedFolderId,
          anchorFolderId,
          placement
        );
      } catch (cause) {
        if (cause instanceof DOMException && cause.name === "AbortError") {
          return;
        }
        const message =
          cause instanceof Error && cause.message
            ? cause.message
            : "调整文件夹排序失败，请重试。";
        void reportLibraryError(
          createLibraryErrorReportAttempt(notificationContextRef.current),
          {
            source: "folder-reorder",
            target: `folder:${parentFolderId}`,
            code: "reorder-failed",
            message
          }
        );
      } finally {
        moveInFlightRef.current = false;
      }
    },
    []
  );

  const getDropHandlers = useCallback(
    (target: LibraryDropTarget, options?: DropTargetOptions): DropTargetHandlers => {
      const resolvePointerReorderPlacement = (
        event: DragEvent<HTMLElement>,
        payload: LibraryDragPayload | null
      ): FolderReorderPlacement | null => {
        if (!options?.reorderAxis || !canReorderSiblingFolder(payload, target)) {
          return null;
        }
        const rect = event.currentTarget.getBoundingClientRect();
        const span = options.reorderAxis === "vertical" ? rect.height : rect.width;
        if (span <= 0) return null;
        const offset =
          options.reorderAxis === "vertical"
            ? event.clientY - rect.top
            : event.clientX - rect.left;
        return resolveSiblingReorderPlacement(offset / span, options.reorderAxis);
      };

      const handleDragEnterOrOver = (event: DragEvent<HTMLElement>) => {
        const payload = activePayloadRef.current;
        const reorderPlacement = resolvePointerReorderPlacement(event, payload);
        if (reorderPlacement) {
          event.preventDefault();
          event.stopPropagation();
          try {
            event.dataTransfer.dropEffect = resolveDropEffect(event.dataTransfer.effectAllowed);
          } catch {
            // Ignore read-only DataTransfer in synthetic events.
          }
          setHoveredDropTarget(null);
          setHoveredDropReorder({ folderId: target.folderId, placement: reorderPlacement });
          return;
        }
        if (dropReorderTargetRef.current?.folderId === target.folderId) {
          setHoveredDropReorder(null);
        }
        if (!canDropLibraryPayload(payload, target, folderParentsByIdRef.current)) {
          if (dropTargetFolderIdRef.current === target.folderId) {
            setHoveredDropTarget(null);
          }
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        try {
          event.dataTransfer.dropEffect = resolveDropEffect(event.dataTransfer.effectAllowed);
        } catch {
          // Ignore read-only DataTransfer in synthetic events.
        }
        setHoveredDropTarget(target.folderId);
        if (options?.canAutoExpand && options.onAutoExpand) {
          scheduleAutoExpand(target.folderId, options.onAutoExpand);
        }
      };

      const handleDragLeave = (event: DragEvent<HTMLElement>) => {
        const related = event.relatedTarget as Node | null;
        if (related && event.currentTarget.contains(related)) return;
        if (!related) {
          const rect = event.currentTarget.getBoundingClientRect();
          const inside =
            event.clientX > rect.left + 1 &&
            event.clientX < rect.right - 1 &&
            event.clientY > rect.top + 1 &&
            event.clientY < rect.bottom - 1;
          if (inside) return;
        }
        if (dropTargetFolderIdRef.current === target.folderId) {
          setHoveredDropTarget(null);
        }
        if (dropReorderTargetRef.current?.folderId === target.folderId) {
          setHoveredDropReorder(null);
        }
      };

      const handleDrop = (event: DragEvent<HTMLElement>) => {
        let payload = activePayloadRef.current;
        if (!payload) {
          try {
            payload = parseDragPayload(event.dataTransfer.getData(MANGOO_LIBRARY_DRAG_MIME));
          } catch {
            payload = null;
          }
        }
        const reorderPlacement =
          resolvePointerReorderPlacement(event, payload) ??
          (dropReorderTargetRef.current?.folderId === target.folderId
            ? dropReorderTargetRef.current.placement
            : null);
        if (
          reorderPlacement &&
          payload?.kind === "folder" &&
          canReorderSiblingFolder(payload, target) &&
          target.parentId !== undefined &&
          target.parentId !== null
        ) {
          event.preventDefault();
          event.stopPropagation();
          clearDragSession();
          void executeFolderReorder(
            target.parentId,
            payload.folderId,
            target.folderId,
            reorderPlacement
          );
          return;
        }
        if (!canDropLibraryPayload(payload, target, folderParentsByIdRef.current) || !payload) {
          setHoveredDropTarget(null);
          setHoveredDropReorder(null);
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        clearDragSession();
        void executeDropMove(payload, target.folderId);
      };

      return {
        onDragEnter: handleDragEnterOrOver,
        onDragOver: handleDragEnterOrOver,
        onDragLeave: handleDragLeave,
        onDrop: handleDrop
      };
    },
    [
      clearDragSession,
      executeDropMove,
      executeFolderReorder,
      scheduleAutoExpand,
      setHoveredDropReorder,
      setHoveredDropTarget
    ]
  );

  const isDraggingFile = useCallback(
    (fileId: number) =>
      activePayload?.kind === "files" && activePayload.fileIds.includes(fileId),
    [activePayload]
  );

  const isDraggingFolder = useCallback(
    (folderId: number) =>
      activePayload?.kind === "folder" && activePayload.folderId === folderId,
    [activePayload]
  );

  const isDropTarget = useCallback(
    (folderId: number) => dropTargetFolderId === folderId,
    [dropTargetFolderId]
  );

  const getDropReorderPlacement = useCallback(
    (folderId: number) =>
      dropReorderTarget?.folderId === folderId ? dropReorderTarget.placement : null,
    [dropReorderTarget]
  );

  const value = useMemo<LibraryDragContextValue>(
    () => ({
      activePayload,
      dropTargetFolderId,
      warmFilePath,
      beginFileDrag,
      beginFolderDrag,
      endDrag,
      isDraggingFile,
      isDraggingFolder,
      isDropTarget,
      getDropReorderPlacement,
      getDropHandlers
    }),
    [
      activePayload,
      dropTargetFolderId,
      warmFilePath,
      beginFileDrag,
      beginFolderDrag,
      endDrag,
      isDraggingFile,
      isDraggingFolder,
      isDropTarget,
      getDropReorderPlacement,
      getDropHandlers
    ]
  );

  return <LibraryDragContext.Provider value={value}>{children}</LibraryDragContext.Provider>;
}

function captureThumbnailDragIcon(sourceEl: HTMLElement | null): string | null {
  if (!sourceEl || typeof document === "undefined") return null;
  const img = sourceEl.querySelector<HTMLImageElement>("img.tile-thumb-image");
  if (!img || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) return null;

  const scale = Math.min(
    1,
    DRAG_ICON_MAX_EDGE_PX / Math.max(img.naturalWidth, img.naturalHeight)
  );
  const width = Math.max(1, Math.round(img.naturalWidth * scale));
  const height = Math.max(1, Math.round(img.naturalHeight * scale));

  try {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const radius = Math.min(6, Math.floor(Math.min(width, height) / 4));
    ctx.beginPath();
    ctx.moveTo(radius, 0);
    ctx.lineTo(width - radius, 0);
    ctx.quadraticCurveTo(width, 0, width, radius);
    ctx.lineTo(width, height - radius);
    ctx.quadraticCurveTo(width, height, width - radius, height);
    ctx.lineTo(radius, height);
    ctx.quadraticCurveTo(0, height, 0, height - radius);
    ctx.lineTo(0, radius);
    ctx.quadraticCurveTo(0, 0, radius, 0);
    ctx.closePath();
    ctx.clip();
    ctx.drawImage(img, 0, 0, width, height);
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

function formatDragMoveFailure(result: FileOpResult): string {
  switch (result.code) {
    case "name_conflict":
      return "目标文件夹中已存在同名文件或文件夹，移动已取消。";
    case "cross_root":
      return "暂不支持跨根目录拖动移动。";
    case "offline_root":
      return "目标或源根目录离线，无法移动。";
    case "permission_denied":
      return "没有写入权限，无法移动到目标文件夹。";
    case "invalid_move":
    case "self_or_descendant":
      return "不能将文件夹移动到自身或其子文件夹中。";
    default:
      return result.message ?? "移动失败，请检查文件状态后重试。";
  }
}
