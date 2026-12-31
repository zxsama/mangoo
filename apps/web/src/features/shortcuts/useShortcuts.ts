import { useEffect, type MutableRefObject } from "react";
import { getDesktopBridge } from "../../core/desktop";
import type { LibraryState } from "../../core/useLibraryData";
import { useOverlayStack, type OverlayStackApi } from "../../design/overlays";
import type { FileOpsController } from "../file-ops/useFileOps";
import {
  matchCloseOrReturnShortcut,
  matchShortcut,
  useShortcutBindings
} from "./shortcutBindings";

export interface UseShortcutsOptions {
  enabled?: boolean;
  scope?: React.RefObject<HTMLElement>;
  library: LibraryState;
  fileOps: FileOpsController;
  previewOpen: boolean;
  videoFullscreen?: boolean;
  onExitVideoFullscreen?: () => void;
  onClosePreview: () => void;
  onPreviewNext?: () => void;
  onPreviewPrevious?: () => void;
  onRecursiveSubfolderExpand?: (folderId: number, action: "expand" | "collapse") => void;
  onToggleQuickSearch?: () => void;
  onToggleSidebars: () => void;
  onOpenSettings?: () => void;
  onToggleScrubberPinned?: () => void;
  onVideoTogglePlayback?: () => void;
  onVideoToggleMute?: () => void;
  onVideoToggleLoop?: () => void;
  onVideoToggleFullscreen?: () => void;
  fileOperationRestoreFocusRef: MutableRefObject<HTMLElement | null>;
  onDismissContextMenu: () => void;
}

interface BeginFileOperationOverlayOptions {
  fileOperationRestoreFocusRef: MutableRefObject<HTMLElement | null>;
  onDismissContextMenu: () => void;
  openOperation: () => void;
  overlays: Pick<OverlayStackApi, "openRoot">;
  restoreFocusTarget?: HTMLElement | null;
}

export function beginFileOperationOverlay({
  fileOperationRestoreFocusRef,
  onDismissContextMenu,
  openOperation,
  overlays,
  restoreFocusTarget,
}: BeginFileOperationOverlayOptions): void {
  const focusOwner = restoreFocusTarget === undefined
    ? fileOperationRestoreFocusRef.current
    : restoreFocusTarget;
  overlays.openRoot("file-operation");
  onDismissContextMenu();
  fileOperationRestoreFocusRef.current = focusOwner;
  openOperation();
}

/**
 * Wires global keyboard shortcuts while suppressing destructive or view-level
 * actions when an editable input or registered overlay surface owns focus.
 */
export function useShortcuts({
  enabled = true,
  scope,
  fileOps,
  library,
  onClosePreview,
  onExitVideoFullscreen,
  onOpenSettings,
  onPreviewNext,
  onPreviewPrevious,
  onRecursiveSubfolderExpand,
  onToggleQuickSearch,
  onToggleScrubberPinned,
  onToggleSidebars,
  onVideoToggleFullscreen,
  onVideoToggleLoop,
  onVideoToggleMute,
  onVideoTogglePlayback,
  fileOperationRestoreFocusRef,
  onDismissContextMenu,
  previewOpen,
  videoFullscreen = false
}: UseShortcutsOptions): void {
  const { bindings } = useShortcutBindings();
  const overlays = useOverlayStack();

  useEffect(() => {
    if (!enabled) return;
    function handler(event: KeyboardEvent) {
      if (isShortcutCaptureTarget(event.target)) {
        return;
      }
      if (onToggleQuickSearch && !event.defaultPrevented && matchShortcut(event, bindings, "quickSearch")) {
        event.preventDefault();
        onToggleQuickSearch();
        return;
      }
      if (scope && (!(event.target instanceof Node) || !scope.current?.contains(event.target))) return;
      if (event.defaultPrevented ||
        (event.target instanceof HTMLElement && overlays.getContainingLayer(event.target)) ||
        (document.activeElement instanceof HTMLElement && overlays.getContainingLayer(document.activeElement))) {
        return;
      }

      const editableTarget = isEditableTarget(event.target);
      if (editableTarget) {
        if (!matchShortcut(event, bindings, "closeOrReturn")) {
          return;
        }
      }

      const dialogOpen =
        (fileOps.rename.target !== null && fileOps.rename.mode === "dialog") ||
        fileOps.move.target !== null ||
        fileOps.remove.target !== null;
      const inlineRenameOpen =
        fileOps.rename.target !== null && fileOps.rename.mode === "inline";

      if (matchCloseOrReturnShortcut(event, bindings, { allowSecondary: !editableTarget })) {
        if (dialogOpen) {
          return;
        }
        if (inlineRenameOpen) {
          event.preventDefault();
          fileOps.cancelRename();
          return;
        }
        if (videoFullscreen && onExitVideoFullscreen) {
          event.preventDefault();
          onExitVideoFullscreen();
          return;
        }
        if (previewOpen) {
          event.preventDefault();
          onClosePreview();
          return;
        }
        if (library.selectedMediaId !== null) {
          event.preventDefault();
          library.setSelectedMediaId(null);
        }
        return;
      }

      if (dialogOpen || inlineRenameOpen) {
        return;
      }

      const recursiveExpandMatched = !previewOpen && matchShortcut(event, bindings, "expandFolderRecursive");
      const recursiveCollapseMatched = !previewOpen && matchShortcut(event, bindings, "collapseFolderRecursive");
      if (recursiveExpandMatched || recursiveCollapseMatched) {
        const action = recursiveExpandMatched ? "expand" : "collapse";
        const activeElement =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const focusInSidebar = Boolean(activeElement?.closest(".library-sidebar"));
        if (
          !focusInSidebar &&
          library.selectedFolderInfo &&
          library.showChildFolderContents &&
          onRecursiveSubfolderExpand
        ) {
          event.preventDefault();
          onRecursiveSubfolderExpand(library.selectedFolderInfo.id, action);
          return;
        }
        const selectedRoot =
          library.roots.find((root) => root.id === library.selectedRootId) ?? null;
        const targetFolderId = library.selectedFolderId ?? selectedRoot?.rootFolderId ?? null;
        if (targetFolderId !== null) {
          event.preventDefault();
          if (action === "expand") {
            void library.expandFolderRecursive(targetFolderId);
          } else {
            library.collapseFolderRecursive(targetFolderId);
          }
          return;
        }
      }

      if (matchShortcut(event, bindings, "navigateFolderBack")) {
        if (library.canNavigateFolderBack) {
          event.preventDefault();
          library.navigateFolderBack();
        }
        return;
      }

      if (matchShortcut(event, bindings, "navigateFolderForward")) {
        if (library.canNavigateFolderForward) {
          event.preventDefault();
          library.navigateFolderForward();
        }
        return;
      }

      if (!previewOpen && matchShortcut(event, bindings, "toggleSubfolderContents")) {
        event.preventDefault();
        library.toggleShowChildFolderContents();
        return;
      }

      if (matchShortcut(event, bindings, "openSettings")) {
        event.preventDefault();
        if (onOpenSettings) {
          onOpenSettings();
        } else {
          void getDesktopBridge()?.openSettingsWindow?.();
        }
        return;
      }

      if (matchShortcut(event, bindings, "toggleSidebars")) {
        event.preventDefault();
        onToggleSidebars();
        return;
      }

      if (matchShortcut(event, bindings, "focusSearch")) {
        const search = document.querySelector<HTMLInputElement>(
          '[aria-label="Search library"]'
        );
        if (search) {
          event.preventDefault();
          search.focus();
          search.select();
        }
        return;
      }

      const selected = library.selectedMedia;

      if (matchShortcut(event, bindings, "previewPrevious")) {
        if (previewOpen) {
          event.preventDefault();
          onPreviewPrevious?.();
        }
        return;
      }

      if (matchShortcut(event, bindings, "previewNext")) {
        if (previewOpen) {
          event.preventDefault();
          onPreviewNext?.();
        }
        return;
      }

      if (matchShortcut(event, bindings, "zoomIn")) {
        if (previewOpen) {
          event.preventDefault();
          window.dispatchEvent(new CustomEvent("mangoo:preview-zoom", { detail: { direction: "in" } }));
        }
        return;
      }

      if (matchShortcut(event, bindings, "zoomOut")) {
        if (previewOpen) {
          event.preventDefault();
          window.dispatchEvent(new CustomEvent("mangoo:preview-zoom", { detail: { direction: "out" } }));
        }
        return;
      }

      if (matchShortcut(event, bindings, "zoomReset")) {
        if (previewOpen) {
          event.preventDefault();
          window.dispatchEvent(new CustomEvent("mangoo:preview-zoom", { detail: { direction: "reset" } }));
        }
        return;
      }

      if (matchShortcut(event, bindings, "zoomActualSize")) {
        if (previewOpen) {
          event.preventDefault();
          window.dispatchEvent(new CustomEvent("mangoo:preview-zoom", { detail: { direction: "actual" } }));
        }
        return;
      }

      if (matchShortcut(event, bindings, "previewToggleScrubber")) {
        if (previewOpen) {
          event.preventDefault();
          if (onToggleScrubberPinned) {
            onToggleScrubberPinned();
          } else {
            window.dispatchEvent(new CustomEvent("mangoo:preview-scrubber-toggle"));
          }
        }
        return;
      }

      if (matchShortcut(event, bindings, "videoTogglePlayback")) {
        const hasAnimatedPreview = Boolean(document.querySelector("canvas.preview-animated-canvas"));
        if (previewOpen && (selected?.kind === "video" || hasAnimatedPreview)) {
          event.preventDefault();
          if (selected?.kind === "video" && onVideoTogglePlayback) {
            onVideoTogglePlayback();
          } else {
            window.dispatchEvent(
              new CustomEvent("mangoo:preview-video-action", { detail: { action: "toggle-playback" } })
            );
          }
        }
        return;
      }

      if (matchShortcut(event, bindings, "videoToggleMute")) {
        if (previewOpen && selected?.kind === "video") {
          event.preventDefault();
          if (onVideoToggleMute) {
            onVideoToggleMute();
          } else {
            window.dispatchEvent(
              new CustomEvent("mangoo:preview-video-action", { detail: { action: "toggle-mute" } })
            );
          }
        }
        return;
      }

      if (matchShortcut(event, bindings, "videoToggleLoop")) {
        const hasAnimatedPreview = Boolean(document.querySelector("canvas.preview-animated-canvas"));
        if (previewOpen && (selected?.kind === "video" || hasAnimatedPreview)) {
          event.preventDefault();
          if (selected?.kind === "video" && onVideoToggleLoop) {
            onVideoToggleLoop();
          } else {
            window.dispatchEvent(
              new CustomEvent("mangoo:preview-video-action", { detail: { action: "toggle-loop" } })
            );
          }
        }
        return;
      }

      if (matchShortcut(event, bindings, "videoToggleFullscreen")) {
        if (previewOpen && (selected?.kind === "video" || videoFullscreen)) {
          event.preventDefault();
          if (onVideoToggleFullscreen) {
            onVideoToggleFullscreen();
          } else {
            window.dispatchEvent(
              new CustomEvent("mangoo:preview-video-action", { detail: { action: "toggle-fullscreen" } })
            );
          }
        }
        return;
      }

      if (matchShortcut(event, bindings, "previewPreviousFrame")) {
        const hasAnimatedPreview = Boolean(document.querySelector("canvas.preview-animated-canvas"));
        if (previewOpen && (selected?.kind === "video" || hasAnimatedPreview)) {
          event.preventDefault();
          window.dispatchEvent(
            new CustomEvent("mangoo:preview-frame-action", { detail: { delta: -1 } })
          );
        }
        return;
      }

      if (matchShortcut(event, bindings, "previewNextFrame")) {
        const hasAnimatedPreview = Boolean(document.querySelector("canvas.preview-animated-canvas"));
        if (previewOpen && (selected?.kind === "video" || hasAnimatedPreview)) {
          event.preventDefault();
          window.dispatchEvent(
            new CustomEvent("mangoo:preview-frame-action", { detail: { delta: 1 } })
          );
        }
        return;
      }

      if (matchShortcut(event, bindings, "renameSelected")) {
        if (previewOpen) {
          if (selected) {
            event.preventDefault();
            beginFileOperationOverlay({
              fileOperationRestoreFocusRef,
              onDismissContextMenu,
              openOperation: () =>
                fileOps.openRename(
                  { kind: "file", file: selected },
                  { mode: "dialog", surface: "grid" }
                ),
              overlays,
              restoreFocusTarget:
                document.activeElement instanceof HTMLElement ? document.activeElement : null,
            });
          }
          return;
        }

        const activeElement =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const focusInSidebar = Boolean(activeElement?.closest(".library-sidebar"));
        const sidebarFolder = findRenamableSidebarFolder(library);
        if (focusInSidebar && sidebarFolder) {
          event.preventDefault();
          fileOps.openRename(
            { kind: "folder", folder: sidebarFolder },
            { mode: "inline", surface: "sidebar" }
          );
          return;
        }
        if (selected) {
          event.preventDefault();
          fileOps.openRename(
            { kind: "file", file: selected },
            { mode: "inline", surface: "grid" }
          );
          return;
        }
        if (library.selectedFolderInfo && library.selectedFolderInfo.parentId !== null) {
          event.preventDefault();
          fileOps.openRename(
            { kind: "folder", folder: library.selectedFolderInfo },
            { mode: "inline", surface: "grid" }
          );
          return;
        }
        if (sidebarFolder) {
          event.preventDefault();
          fileOps.openRename(
            { kind: "folder", folder: sidebarFolder },
            { mode: "inline", surface: "sidebar" }
          );
        }
        return;
      }

      if (matchShortcut(event, bindings, "permanentDelete")) {
        if (selected) {
          event.preventDefault();
          beginFileOperationOverlay({
            fileOperationRestoreFocusRef,
            onDismissContextMenu,
            openOperation: () => fileOps.openDelete({ kind: "file", file: selected }, true),
            overlays,
            restoreFocusTarget:
              document.activeElement instanceof HTMLElement ? document.activeElement : null,
          });
        }
        return;
      }

      if (matchShortcut(event, bindings, "recycleDelete")) {
        if (selected) {
          event.preventDefault();
          beginFileOperationOverlay({
            fileOperationRestoreFocusRef,
            onDismissContextMenu,
            openOperation: () => fileOps.openDelete({ kind: "file", file: selected }, false),
            overlays,
            restoreFocusTarget:
              document.activeElement instanceof HTMLElement ? document.activeElement : null,
          });
        }
        return;
      }
    }

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [
    enabled,
    scope,
    bindings,
    fileOperationRestoreFocusRef,
    fileOps,
    library,
    onClosePreview,
    onExitVideoFullscreen,
    onOpenSettings,
    onPreviewNext,
    onPreviewPrevious,
    onRecursiveSubfolderExpand,
    onDismissContextMenu,
    onToggleQuickSearch,
    onToggleScrubberPinned,
    onToggleSidebars,
    onVideoToggleFullscreen,
    onVideoToggleLoop,
    onVideoToggleMute,
    onVideoTogglePlayback,
    overlays,
    previewOpen,
    videoFullscreen
  ]);
}

function isShortcutCaptureTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return Boolean(target.closest("[data-shortcut-capture='true']"));
}

function findRenamableSidebarFolder(library: LibraryState) {
  const folderId = library.selectedFolderId;
  if (folderId === null) {
    return null;
  }
  const direct = library.folders.find((folder) => folder.id === folderId);
  if (direct) {
    return direct.parentId !== null ? direct : null;
  }
  for (const children of Object.values(library.folderChildrenByParent)) {
    const match = children.find((folder) => folder.id === folderId);
    if (match) {
      return match.parentId !== null ? match : null;
    }
  }
  return null;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (target.isContentEditable) {
    return true;
  }
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  return false;
}
