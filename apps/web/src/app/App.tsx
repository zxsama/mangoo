import { useActiveLibraryIdentity } from "../core/useActiveLibraryIdentity";
import {
  ArrowDownUp,
  Copy,
  ExternalLink,
  FolderInput,
  FolderMinus,
  FolderOpen,
  FolderX,
  MoreHorizontal,
  Palette,
  Pencil,
  RotateCcw,
  RefreshCw,
  Translate,
  Trash2
} from "../design/icons";
import { Image as ImageIcon } from "../design/icons";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CoreApiError } from "@mangoo/core-client";
import type { FolderRecord, MediaRecord, RootRecord } from "@mangoo/core-client";
import type { MediaFocusCommand, NotificationWindowIntent } from "@mangoo/notification-contract";
import { AppShell } from "../app-shell/AppShell";
import { documentKind } from "../features/media-grid/fileFormat";
import { useOverlayScrollbars } from "../app-shell/useOverlayScrollbars";
import { useShellNotificationOverlay } from "../app-shell/useShellNotificationOverlay";
import {
  ShellOverlayHost,
  type ShellContextMenuState
} from "../app-shell/ShellOverlayHost";
import {
  LibraryTitlebarToolbar,
  PreviewTitlebarToolbar,
  ShellSidebarToggle,
  ShellTitlebarPrimaryActions,
  ShellRightActions,
} from "../app-shell/ShellTopBar";
import {
  copyText,
  getDesktopBridge,
  getDesktopShellActions,
  getWindowControls,
  notifyDesktopShellReady,
  openNotificationsWindow,
  openPluginsWindow,
  openPath,
  revealPath,
  retryLibraryLoad,
  switchLibrary,
  subscribeLibraryPhase
} from "../core/desktop";
import { type LibraryLoadPhase } from "../core/libraryTypes";
import {
  configureThumbnailCache,
  prefetchOriginalPreview
} from "../core/mediaResources";
import { useLibraryData, type LibraryState } from "../core/useLibraryData";
import type { NavigationHistoryEntry } from "../core/navigationHistory";
import { LiquidGlassLayer, useInterfaceStyle } from "../design/liquid-glass";
import {
  AnchoredOverlay,
  OverlayMenuItem,
  OverlayMenuList,
  useOverlayStack,
  type OverlayRootId
} from "../design/overlays";
import { type ContextMenuItem } from "../features/file-ops/ContextMenu";
import { type InlineRenameSession } from "../features/file-ops/InlineRenameInput";
import { LibraryDragProvider } from "../features/file-ops/LibraryDragProvider";
import {
  useFileOpsController,
  type FileOpsController
} from "../features/file-ops/useFileOps";
import { FolderAppearanceEditor } from "../features/library/FolderAppearanceEditor";
import { reportAppearanceFailure } from "../features/library/libraryOperationError";
import { DirectorySortMenu } from "../features/library/DirectorySortMenu";
import { RootExclusionsMenu } from "../features/library/RootExclusionsMenu";
import { LibraryLoadingOverlay } from "../features/library/LibraryLoadingOverlay";
import {
  LibrarySidebar,
  type LibrarySidebarLocateRequest
} from "../features/library/LibrarySidebar";
import { LibrarySwitcher, RootRemovalDialog } from "../features/library/LibrarySwitcher";
import {
  QuickSearchDialog,
  type QuickSearchFolderCandidate
} from "../features/library/QuickSearchDialog";
import { usePluginContributionViews, usePluginViewLauncher } from "../features/plugins/PluginContributionsSlot";
import { useHostCapability } from "../features/plugins/hostPlugins";
import { HostWorkspaceStage, useHostWorkspaces } from "../features/plugins/hostWorkspaces";
import { broadcastPluginChange } from "../features/plugins/pluginQuerySync";
import { openInImageViewer } from "../core/desktop";
import {
  LibraryCenterPane,
  LibraryInspectorPane,
  type RecursiveSubfolderCommand
} from "../features/library/LibraryView";
import { useVideoFullscreen } from "../features/preview/useVideoFullscreen";
import type { MediaGridFolderEnterTransition } from "../features/media-grid/MediaGrid";
import {
  DEFAULT_FOLDER_COVER_STACKED,
  DEFAULT_FOLDER_LAYOUT_MODE,
  DEFAULT_LIBRARY_LAYOUT_MODE,
  isFolderLayoutMode,
  isLibraryLayoutMode,
  type FolderLayoutMode,
  type LibraryLayoutMode
} from "../features/media-grid/layoutMode";
import {
  readStoredLibraryGridPreferences,
  storeLibraryGridPreferences,
  type LibraryGridPreferences
} from "../features/media-grid/gridPreferences";
import { OnboardingHero } from "../features/onboarding/OnboardingHero";
import { useNotifications } from "../features/notifications/useNotifications";
import {
  readStoredPreviewPreferences,
  storePreviewPreferences,
  type PreviewPreferences
} from "../features/preview/previewPreferences";
import { broadcastPreference, subscribePreference } from "../core/preferenceSync";
import { emitRendererStartupLog } from "../core/notificationReporting";
import { runCoordinatedMediaFocusSwitch } from "../core/mediaFocusLocateWorkflow";
import {
  beginFileOperationOverlay,
  useShortcuts
} from "../features/shortcuts/useShortcuts";
import {
  formatDoublePagePreviewTitle,
  formatPreviewTitle,
  resolvePreviewTitlePosition
} from "./previewTitle";
import { buildPreviewPrefetchWindow } from "./previewPrefetchWindow";
import {
  previewLandingWindow,
  resolvePendingPreviewSelection,
  type PendingPreviewSelection,
  resolvePreviewMediaWindow
} from "./previewMediaWindow";
import { canNavigatePreview, canStartPreviewNavigation } from "./previewNavigationGate";
import {
  capturePreviewEnterSnapshot,
  startPreviewEnterExpandAnimation
} from "../features/preview/previewEnterAnimation";
import {
  cancelActivePreviewExitAnimations,
  capturePreviewDismissSnapshot,
  capturePreviewExitSnapshot,
  startPreviewDismissAnimation,
  startPreviewExitShrinkAnimation
} from "../features/preview/previewExitAnimation";
import {
  PreviewRenderMenu,
  type PreviewImageProcessingControls
} from "../features/preview/PreviewRenderMenu";
import {
  canSaveTransformedImageFile,
  flipPreviewImageHorizontal,
  flipPreviewImageVertical,
  IDENTITY_PREVIEW_IMAGE_TRANSFORM,
  isPreviewImageTransformIdentity,
  rotatePreviewImageLeft,
  rotatePreviewImageRight,
  type PreviewImageTransform
} from "../features/preview/previewImageTransform";
import {
  resolveDoublePageSpread,
  stepDoublePageIndex
} from "../features/preview/previewReadingMode";
import {
  MangaTranslatorToolbarMenu,
  useMangaTranslatorPreview
} from "@mangoo/plugin-manga-translator/web";
import {
  channelFilterId,
  imageRenderingForFilter
} from "../features/preview/previewRenderSettings";
import { previewViewportLongPx } from "../features/preview/MediaPreview";
import {
  configurePreviewBuffers,
  prefetchPreviewBitmap,
  previewPrefetchBudgetBytes
} from "../features/preview/previewBitmapSource";
import { selectPreviewRenderLane } from "../features/preview/previewRenderLane";
import {
  prepareMediaFocusNavigation,
  type MediaGridLocateRequest
} from "./mediaFocusWorkflow";

type PreviewViewState = { mode: "fit-long-edge" | "actual"; scale: number };
type PreviewViewCommands = { reset: () => void; toggleActualSize: () => void };

const DEFAULT_PREVIEW_VIEW_STATE: PreviewViewState = {
  mode: "fit-long-edge",
  scale: 1
};
const LIBRARY_LAYOUT_STORAGE_KEY = "mangoo.library.layout-mode";
const LIBRARY_FOLDER_LAYOUT_STORAGE_KEY = "mangoo.library.folder-layout-mode";
const LIBRARY_FOLDER_COVER_STACKED_STORAGE_KEY = "mangoo.library.folder-cover-stacked";
const PREVIEW_EXIT_LOCATE_REQUEST_PREFIX = "preview-exit-locate-";

const NotebookWorkspace = lazy(() => import("@mangoo/plugin-notebook/web").then((module) => ({ default: module.NotebookWorkspace })));

export function App() {
  useOverlayScrollbars();
  const rootContributions = usePluginContributionViews("root-menu");
  // Host-engine image viewer: Library images can open in its standalone window.
  const imageViewerAvailable = useHostCapability("image-viewer.v1");
  const notebookEnabled = useHostCapability("notebook.v1");
  const mangaTranslatorAvailable = useHostCapability("manga-translator.v1");
  const workspaces = useHostWorkspaces();
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const workspace = workspaces.find(item => item.id === workspaceId);
  const workspaceActive = Boolean(workspace);
  const returningToLibrary = useRef(false);
  const libraryWindow = useRef<HTMLDivElement>(null);
  const leaveWorkspace = useCallback(() => {
    returningToLibrary.current = true;
    setWorkspaceId(null);
  }, []);
  const onWorkspaceEnded = useCallback(() => { setWorkspaceId(null); broadcastPluginChange(); }, []);
  useEffect(() => { if (!workspaceActive) setWorkspaceId(null); }, [workspaceActive]);
  const pluginView = usePluginViewLauncher();
  const overlays = useOverlayStack();
  useEffect(() => {
    emitRendererStartupLog();
  }, []);
  const interfaceStyle = useInterfaceStyle();
  const [menu, setMenu] = useState<ShellContextMenuState | null>(null);
  const contextMenuReturnFocusRef = useRef<HTMLElement | null>(null);
  const notifications = useNotifications();
  const notificationModel = notifications.compact;
  const {
    closeNotifications,
    notificationAnchor,
    notificationAutoFocus,
    notificationButtonRef,
    notificationsOpen,
    onToggleNotifications
  } = useShellNotificationOverlay();
  const [previewOpen, setPreviewOpen] = useState(false);
  const [activePreviewVideoElement, setActivePreviewVideoElement] = useState<HTMLVideoElement | null>(null);
  useEffect(() => {
    if (!previewOpen) {
      setActivePreviewVideoElement(null);
    }
  }, [previewOpen]);
  const [scrubberDragging, setScrubberDragging] = useState(false);
  const [previewDisplayedMediaId, setPreviewDisplayedMediaId] = useState<number | null>(null);
  const [measuredDimensionsByMediaId, setMeasuredDimensionsByMediaId] = useState<
    Record<number, { width: number; height: number }>
  >({});
  // The media whose pixels are actually on screen. Written on EVERY paint —
  // including PreviewCanvas's error path, so a media that fails to decode
  // releases the navigation gate instead of trapping it forever.
  const paintedMediaIdRef = useRef<number | null>(null);
  // Latest preview index requested outside the loaded window; selected on arrival.
  const pendingPreviewSelectionRef = useRef<PendingPreviewSelection | null>(null);
  const [sidebarsHidden, setSidebarsHidden] = useState(false);
  const [notebookTitlebarTarget, setNotebookTitlebarTarget] = useState<HTMLDivElement | null>(null);
  const [workspaceTitlebarTarget, setWorkspaceTitlebarTarget] = useState<HTMLDivElement | null>(null);
  const [notebookSidebarTarget, setNotebookSidebarTarget] = useState<HTMLDivElement | null>(null);
  const [notebookSidebarOpen, setNotebookSidebarOpen] = useState(true);
  const [notebookLocateRequest, setNotebookLocateRequest] = useState(0);
  const [locateRequest, setLocateRequest] =
    useState<LibrarySidebarLocateRequest | undefined>(undefined);
  const locateRequestIdRef = useRef(0);
  const [folderEnterTransition, setFolderEnterTransition] =
    useState<MediaGridFolderEnterTransition | null>(null);
  const folderEnterTransitionSeqRef = useRef(0);
  const [previewImageTransform, setPreviewImageTransform] = useState<PreviewImageTransform>(
    IDENTITY_PREVIEW_IMAGE_TRANSFORM
  );
  const [previewImageSaving, setPreviewImageSaving] = useState(false);
  const [previewImageError, setPreviewImageError] = useState<string | null>(null);
  const [suppressPreviewTransformAnimation, setSuppressPreviewTransformAnimation] = useState(false);
  const pendingImageSaveCommitRef = useRef<{
    mediaId: number;
    targetContentVersion: string | null;
    fallbackTimer: number | null;
  } | null>(null);
  const recursiveSubfolderSeqRef = useRef(0);
  const [recursiveSubfolderCommand, setRecursiveSubfolderCommand] =
    useState<RecursiveSubfolderCommand | null>(null);
  const handleRecursiveSubfolderExpand = useCallback(
    (folderId: number, action: "expand" | "collapse") => {
      recursiveSubfolderSeqRef.current += 1;
      setRecursiveSubfolderCommand({
        folderId,
        action,
        requestId: recursiveSubfolderSeqRef.current
      });
    },
    []
  );
  const [previewViewState, setPreviewViewState] =
    useState<PreviewViewState>(DEFAULT_PREVIEW_VIEW_STATE);
  const [previewViewCommands, setPreviewViewCommands] =
    useState<PreviewViewCommands | null>(null);
  const [layoutMode, setLayoutMode] = useState<LibraryLayoutMode>(() =>
    readStoredLibraryLayoutMode()
  );
  const [folderLayoutMode, setFolderLayoutMode] = useState<FolderLayoutMode>(() =>
    readStoredFolderLayoutMode()
  );
  const [folderCoverStacked, setFolderCoverStacked] = useState<boolean>(() =>
    readStoredFolderCoverStacked()
  );
  const [gridPreferences, setGridPreferences] = useState<LibraryGridPreferences>(() =>
    readStoredLibraryGridPreferences()
  );
  const [previewPreferences, setPreviewPreferences] = useState<PreviewPreferences>(() =>
    readStoredPreviewPreferences()
  );
  const [libraryPhase, setLibraryPhase] = useState<LibraryLoadPhase>("starting-core");
  const [librarySwitcherAnchor, setLibrarySwitcherAnchor] =
    useState<HTMLButtonElement | null>(null);
  const hadWorkspace = useRef(false);
  useEffect(() => {
    if (hadWorkspace.current && !workspaceActive) librarySwitcherAnchor?.focus({ preventScroll: true });
    hadWorkspace.current = workspaceActive;
  }, [workspaceActive, librarySwitcherAnchor]);
  const [librarySwitcherSource, setLibrarySwitcherSource] =
    useState<HTMLButtonElement | null>(null);
  const [librarySwitcherAutoFocus, setLibrarySwitcherAutoFocus] = useState(false);
  const { activeContextRevision, activeLibraryKind, activeLibraryId, activeLibraryName, activeLibraryIcon, activeLibraryColor } = useActiveLibraryIdentity(libraryPhase, notebookEnabled);
  const [removalRoot, setRemovalRoot] = useState<RootRecord | null>(null);
  const [removalBusy, setRemovalBusy] = useState(false);
  const removalPendingRef = useRef(false);
  useEffect(() => { setRemovalRoot(null); setMeasuredDimensionsByMediaId({}); }, [activeLibraryId]);
  useEffect(() => {
    if (libraryPhase === "starting-core" || libraryPhase === "opening-library") {
      setRemovalRoot(null);
    }
  }, [libraryPhase]);
  const [pendingMediaFocus, setPendingMediaFocus] = useState<MediaFocusCommand | null>(null);
  const pendingMediaFocusRef = useRef<MediaFocusCommand | null>(null);
  const mediaFocusAbortRef = useRef<{
    requestId: string;
    controller: AbortController;
  } | null>(null);
  const [mediaGridLocateRequest, setMediaGridLocateRequest] =
    useState<MediaGridLocateRequest | null>(null);
  const mediaGridLocateRequestRef = useRef<MediaGridLocateRequest | null>(null);
  const previewExitLocateSeqRef = useRef(0);
  const previewEnterAnimationCleanupRef = useRef<(() => void) | null>(null);
  const previewExitAnimationCleanupRef = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      previewEnterAnimationCleanupRef.current?.();
      previewEnterAnimationCleanupRef.current = null;
      previewExitAnimationCleanupRef.current?.();
      previewExitAnimationCleanupRef.current = null;
    },
    []
  );
  const mediaFocusSwitchKeyRef = useRef<string | null>(null);
  const mediaFocusLocateKeyRef = useRef<string | null>(null);
  const handleHistoryNavigateRef = useRef<
    (entry: NavigationHistoryEntry, meta: { sameDirectory: boolean }) => void
  >(() => {});
  const handleBeforeDirectorySwitchRef = useRef<
    (target: { rootId: number; folderId: number | null; sameDirectory: boolean }) => void
  >(() => {});
  const library = useLibraryData({
    activeLibraryId,
    activeLibraryName,
    persistentThumbnailCacheAutoRefresh:
      previewPreferences.persistentThumbnailCacheAutoRefresh,
    thumbnailGenerationMode: previewPreferences.thumbnailGenerationMode,
    onBeforeDirectorySwitch: (target) => handleBeforeDirectorySwitchRef.current(target),
    onHistoryNavigate: (entry, meta) => handleHistoryNavigateRef.current(entry, meta)
  });

  // Apply preference changes broadcast from the separate settings OS window so the
  // main window updates live while that window is open. We only mirror into local
  // state here (the settings window owns persistence) — no re-broadcast, so there
  // is no echo loop.
  useEffect(() => {
    const unsubscribers = [
      subscribePreference("grid", (value) =>
        setGridPreferences(value as LibraryGridPreferences)
      ),
      subscribePreference("preview", (value) =>
        setPreviewPreferences(value as PreviewPreferences)
      ),
      subscribePreference("interfaceStyle", (value) =>
        interfaceStyle.setInterfaceStyle(value as Parameters<typeof interfaceStyle.setInterfaceStyle>[0])
      )
    ];
    return () => unsubscribers.forEach((off) => off());
  }, [interfaceStyle]);
  const fileOps = useFileOpsController(library);
  const previewMediaWindow = useMemo(
    () => previewOpen
      ? resolvePreviewMediaWindow(library.mediaSlots, library.selectedMediaId)
      : { loadedMedia: [], selectedAbsoluteIndex: -1, selectedLoadedIndex: -1 },
    [previewOpen, library.mediaSlots, library.selectedMediaId]
  );
  const orderedPreviewMedia = previewMediaWindow.loadedMedia;
  const selectedMediaIndex = previewMediaWindow.selectedAbsoluteIndex;
  const previewTitlePosition = previewOpen ? resolvePreviewTitlePosition({
    media: library.media,
    mediaSlots: library.mediaSlots,
    mediaTotalCount: library.mediaTotalCount,
    selectedMediaId: library.selectedMediaId
  }) : null;
  // The number of images the FOLDER holds, not the number currently loaded.
  //
  // Bounding navigation on the loaded slot count was a dead end: in a 220-image
  // folder the preview refused to advance past 124 — the edge of what the grid
  // happened to have fetched — while the title and scrubber correctly showed
  // "124/220". MediaGrid already bounds this way (`Math.max(items.length,
  // totalCount)`); the preview did not, and nothing asked for the next window.
  const previewItemCount = library.mediaTotalCount;
  const isDoublePageActive =
    previewOpen &&
    previewPreferences.previewReadingMode === "double-page" &&
    (library.selectedMedia?.kind === "image" || library.selectedMedia?.kind === "video") &&
    !documentKind(library.selectedMedia);
  const doublePageInspectorPages = useMemo(() => {
    if (!isDoublePageActive || selectedMediaIndex < 0) {
      return undefined;
    }
    const spread = resolveDoublePageSpread({
      slots: library.mediaSlots,
      totalCount: previewItemCount,
      selectedIndex: selectedMediaIndex,
      coverSolo: previewPreferences.previewDoublePageCoverSolo,
      direction: previewPreferences.previewDoublePageDirection
    });
    if (spread.visualOrderIndices.length < 2) {
      return undefined;
    }
    const entries: Array<{
      media: MediaRecord;
      pageNumber: number;
      side: "left" | "right";
    }> = [];
    for (let pos = 0; pos < spread.visualOrderIndices.length; pos += 1) {
      const slotIndex = spread.visualOrderIndices[pos];
      const item = library.mediaSlots.get(slotIndex);
      if (item) {
        entries.push({
          media: item,
          pageNumber: slotIndex + 1,
          side: pos === 0 ? "left" : "right"
        });
      }
    }
    return entries.length >= 2 ? entries : undefined;
  }, [
    isDoublePageActive,
    library.mediaSlots,
    previewItemCount,
    previewPreferences.previewDoublePageCoverSolo,
    previewPreferences.previewDoublePageDirection,
    selectedMediaIndex
  ]);
  const canPreviewPrevious = isDoublePageActive
    ? stepDoublePageIndex({
        slots: library.mediaSlots,
        totalCount: previewItemCount,
        selectedIndex: selectedMediaIndex,
        direction: "previous",
        coverSolo: previewPreferences.previewDoublePageCoverSolo,
        readingDirection: previewPreferences.previewDoublePageDirection
      }) !== null
    : canNavigatePreview({
        previewOpen,
        selectedMediaIndex,
        itemCount: previewItemCount,
        direction: "previous"
      });
  const canPreviewNext = isDoublePageActive
    ? stepDoublePageIndex({
        slots: library.mediaSlots,
        totalCount: previewItemCount,
        selectedIndex: selectedMediaIndex,
        direction: "next",
        coverSolo: previewPreferences.previewDoublePageCoverSolo,
        readingDirection: previewPreferences.previewDoublePageDirection
      }) !== null
    : canNavigatePreview({
        previewOpen,
        selectedMediaIndex,
        itemCount: previewItemCount,
        direction: "next"
      });

  useEffect(() => {
    if (!previewOpen || selectedMediaIndex < 0 || scrubberDragging) return;
    const controller = new AbortController();
    const bufferBytes = previewBufferLimitMbToBytes(previewPreferences.previewBufferLimitMb);
    const viewportLongPx = previewViewportLongPx();
    // Size the window against the DECODED-frame budget, not the raw setting.
    //
    // `buildPreviewPrefetchWindow` measures candidates in compressed file
    // bytes, but the pool that actually holds them is bounded in decoded bytes
    // and only gets PREVIEW_BITMAP_POOL_BUDGET_RATIO of the setting. A decoded
    // frame is 10-50x its file size, so sizing by the full budget picked a
    // window an order of magnitude larger than the pool could hold: most of it
    // fetched, decoded, and was evicted before it could ever be painted.
    // Collect only the contiguous slot run around `selectedMediaIndex` so sparse
    // gaps in `mediaSlots` never prefetch far-away unrelated slots as neighbors.
    let contiguousStart = selectedMediaIndex;
    while (contiguousStart > 0 && library.mediaSlots.has(contiguousStart - 1)) {
      contiguousStart -= 1;
    }
    const contiguousItems: MediaRecord[] = [];
    for (let slotIndex = contiguousStart; ; slotIndex += 1) {
      const slotItem = library.mediaSlots.get(slotIndex);
      if (!slotItem) break;
      contiguousItems.push(slotItem);
    }
    const contiguousSelectedIndex = selectedMediaIndex - contiguousStart;
    const prefetchSource =
      contiguousItems.length > 0 && contiguousSelectedIndex >= 0
        ? contiguousItems
        : orderedPreviewMedia;
    const prefetchSelectedIndex =
      contiguousItems.length > 0 && contiguousSelectedIndex >= 0
        ? contiguousSelectedIndex
        : previewMediaWindow.selectedLoadedIndex;
    const prefetchWindow = buildPreviewPrefetchWindow(
      prefetchSource,
      prefetchSelectedIndex,
      previewPrefetchBudgetBytes(bufferBytes, viewportLongPx)
    );
    for (const neighbor of prefetchWindow) {
      // Still images are warmed as DECODED bitmaps — that is what makes the
      // next step paint in one tick. Animated ones keep the <img> lane, so warm
      // their compressed bytes instead; warming both would double-fetch.
      if (
        selectPreviewRenderLane({
          source: "original",
          kind: neighbor.kind,
          ext: neighbor.ext,
          presentation: neighbor.presentation
        }) === "canvas"
      ) {
        prefetchPreviewBitmap(neighbor, { signal: controller.signal, viewportLongPx });
      } else {
        prefetchOriginalPreview(neighbor, { signal: controller.signal });
      }
    }
    return () => controller.abort();
  }, [
    orderedPreviewMedia,
    previewOpen,
    previewPreferences.previewBufferLimitMb,
    previewMediaWindow.selectedLoadedIndex,
    scrubberDragging
  ]);

  const handleClosePreview = useCallback(
    (closeOptions?: {
      recordHistory?: boolean;
      reason?: "return-to-grid" | "directory-switch";
    }) => {
      const targetMediaId = library.selectedMediaId;
      const reason = closeOptions?.reason ?? "return-to-grid";
      const shouldAnimateLocate =
        reason === "return-to-grid" &&
        previewOpen &&
        targetMediaId !== null &&
        pendingMediaFocusRef.current === null;
      previewEnterAnimationCleanupRef.current?.();
      previewEnterAnimationCleanupRef.current = null;
      previewExitAnimationCleanupRef.current?.();
      previewExitAnimationCleanupRef.current = null;
      cancelActivePreviewExitAnimations();
      const appliedTransform =
        previewPreferences.previewReadingMode === "single" ? previewImageTransform : undefined;
      const exitSnapshot =
        shouldAnimateLocate && targetMediaId !== null
          ? capturePreviewExitSnapshot(targetMediaId, appliedTransform)
          : null;
      const dismissSnapshot =
        reason === "directory-switch" && previewOpen && targetMediaId !== null
          ? capturePreviewDismissSnapshot(targetMediaId, appliedTransform)
          : null;
      pendingPreviewSelectionRef.current = null;
      setScrubberDragging(false);
      setPreviewOpen(false);
      setPreviewDisplayedMediaId(null);
      setPreviewViewCommands(null);
      setPreviewViewState({ mode: "fit-long-edge", scale: 1 });
      if (closeOptions?.recordHistory !== false && previewOpen && reason === "return-to-grid") {
        library.recordPreviewHistory(false, targetMediaId);
      }
      if (shouldAnimateLocate) {
        previewExitLocateSeqRef.current += 1;
        const locateRequest: MediaGridLocateRequest = {
          requestId: `${PREVIEW_EXIT_LOCATE_REQUEST_PREFIX}${previewExitLocateSeqRef.current}`,
          mediaId: targetMediaId,
          animated: exitSnapshot === null
        };
        mediaGridLocateRequestRef.current = locateRequest;
        setMediaGridLocateRequest(locateRequest);
        if (exitSnapshot) {
          previewExitAnimationCleanupRef.current = startPreviewExitShrinkAnimation(exitSnapshot);
        }
      } else if (dismissSnapshot) {
        previewExitAnimationCleanupRef.current = startPreviewDismissAnimation(dismissSnapshot);
      }
    },
    [
      library,
      previewImageTransform,
      previewOpen,
      previewPreferences.previewReadingMode
    ]
  );

  const clearMediaFocusState = useCallback((requestId: string) => {
    if (mediaFocusAbortRef.current?.requestId === requestId) {
      mediaFocusAbortRef.current.controller.abort();
      mediaFocusAbortRef.current = null;
    }
    if (pendingMediaFocusRef.current?.requestId === requestId) {
      pendingMediaFocusRef.current = null;
      setPendingMediaFocus(null);
    }
    setMediaGridLocateRequest((current) =>
      current?.requestId === requestId ? null : current
    );
    if (mediaGridLocateRequestRef.current?.requestId === requestId) {
      mediaGridLocateRequestRef.current = null;
    }
    if (mediaFocusSwitchKeyRef.current === requestId) mediaFocusSwitchKeyRef.current = null;
    if (mediaFocusLocateKeyRef.current === requestId) mediaFocusLocateKeyRef.current = null;
  }, []);

  const completeMediaFocus = useCallback((requestId: string, ok: boolean) => {
    const bridge = getDesktopBridge();
    void bridge?.completeMediaFocus?.({ requestId, ok });
    clearMediaFocusState(requestId);
  }, [clearMediaFocusState]);

  useEffect(() => {
    const bridge = getDesktopBridge();
    return bridge?.onFocusMedia?.((command) => {
      setWorkspaceId(null);
      if (
        mediaFocusAbortRef.current &&
        mediaFocusAbortRef.current.requestId !== command.requestId
      ) {
        mediaFocusAbortRef.current.controller.abort();
      }
      const previous = pendingMediaFocusRef.current;
      if (previous && previous.requestId !== command.requestId) {
        void bridge.completeMediaFocus?.({ requestId: previous.requestId, ok: false });
      }
      const previousLocate = mediaGridLocateRequestRef.current;
      if (previousLocate && previousLocate.requestId !== command.requestId) {
        void bridge.completeMediaFocus?.({ requestId: previousLocate.requestId, ok: false });
      }
      pendingMediaFocusRef.current = command;
      mediaFocusAbortRef.current = {
        requestId: command.requestId,
        controller: new AbortController()
      };
      mediaGridLocateRequestRef.current = null;
      mediaFocusSwitchKeyRef.current = null;
      mediaFocusLocateKeyRef.current = null;
      setMediaGridLocateRequest(null);
      setPendingMediaFocus(command);
    });
  }, []);

  useEffect(() => {
    const bridge = getDesktopBridge();
    return bridge?.onFocusMediaCancelled?.(({ requestId }) => {
      if (mediaFocusAbortRef.current?.requestId !== requestId) return;
      clearMediaFocusState(requestId);
    });
  }, [clearMediaFocusState]);

  useEffect(() => {
    if (!pendingMediaFocus) return;
    const requestKey = pendingMediaFocus.requestId;
    const signal = mediaFocusAbortRef.current?.requestId === requestKey
      ? mediaFocusAbortRef.current.controller.signal
      : null;
    if (!signal || signal.aborted) return;
    if (activeLibraryId !== pendingMediaFocus.libraryId) {
      if (mediaFocusSwitchKeyRef.current === requestKey) return;
      mediaFocusSwitchKeyRef.current = requestKey;
      const bridge = getDesktopBridge();
      void runCoordinatedMediaFocusSwitch({
        libraryId: pendingMediaFocus.libraryId,
        requestId: requestKey,
        signal,
        switchLibrary,
        updateStage: async (update) =>
          (await bridge?.updateMediaFocusStage?.(update)) === true
      })
        .then((ok) => {
          if (signal.aborted || pendingMediaFocusRef.current?.requestId !== requestKey) return;
          if (!ok) {
            completeMediaFocus(requestKey, false);
          }
        })
        .catch(() => completeMediaFocus(requestKey, false));
      return;
    }
    if (libraryPhase !== "ready" || library.loading) return;
    mediaFocusSwitchKeyRef.current = null;
    if (mediaFocusLocateKeyRef.current === requestKey) return;
    mediaFocusLocateKeyRef.current = requestKey;
    const bridge = getDesktopBridge();
    void Promise.resolve(
      bridge?.updateMediaFocusStage?.({ requestId: requestKey, stage: "locating" }) ?? false
    )
      .then((accepted) => {
        if (signal.aborted || pendingMediaFocusRef.current?.requestId !== requestKey) return;
        if (!accepted) {
          completeMediaFocus(requestKey, false);
          return;
        }
        return prepareMediaFocusNavigation(pendingMediaFocus, {
          closePreview: () => handleClosePreview({ reason: "directory-switch" }),
          locateMedia: (command, locateSignal) =>
            library.locateMedia(command, { signal: locateSignal })
        }, signal).then((locateRequest) => {
          if (signal.aborted || pendingMediaFocusRef.current?.requestId !== requestKey) return;
          if (!locateRequest) {
            completeMediaFocus(requestKey, false);
            return;
          }
          pendingMediaFocusRef.current = null;
          setPendingMediaFocus(null);
          mediaGridLocateRequestRef.current = locateRequest;
          setMediaGridLocateRequest(locateRequest);
        });
      })
      .catch(() => completeMediaFocus(requestKey, false));
  }, [
    activeLibraryId,
    completeMediaFocus,
    handleClosePreview,
    library.loading,
    library.locateMedia,
    libraryPhase,
    pendingMediaFocus
  ]);

  const handleMediaLocateSettled = useCallback((requestId: string, ok: boolean) => {
    if (
      requestId.startsWith(PREVIEW_EXIT_LOCATE_REQUEST_PREFIX) ||
      requestId.startsWith("quick-search-locate:")
    ) {
      setMediaGridLocateRequest((current) =>
        current?.requestId === requestId ? null : current
      );
      if (mediaGridLocateRequestRef.current?.requestId === requestId) {
        mediaGridLocateRequestRef.current = null;
      }
      return;
    }
    completeMediaFocus(requestId, ok);
  }, [completeMediaFocus]);

  const toggleSidebars = useCallback(() => {
    setSidebarsHidden((current) => !current);
  }, []);

  const locateFolder = useCallback((folderId: number | null | undefined) => {
    if (folderId == null) {
      return;
    }
    locateRequestIdRef.current += 1;
    setSidebarsHidden(false);
    setLocateRequest({
      folderId,
      requestId: locateRequestIdRef.current
    });
  }, []);

  const handleEnterFolderFromCover = useCallback(
    (folder: FolderRecord) => {
      folderEnterTransitionSeqRef.current += 1;
      setFolderEnterTransition({
        key: `${layoutMode}:${folder.rootId}:${folder.id}`,
        token: folderEnterTransitionSeqRef.current,
        source: "folder-cover"
      });
      if (!sidebarsHidden) {
        locateRequestIdRef.current += 1;
        setLocateRequest({
          folderId: folder.id,
          requestId: locateRequestIdRef.current,
          focusRow: true,
          source: "folder-enter"
        });
      }
    },
    [layoutMode, sidebarsHidden]
  );

  const clearPendingImageSaveCommit = useCallback(() => {
    const pending = pendingImageSaveCommitRef.current;
    if (!pending) return;
    if (pending.fallbackTimer !== null) {
      window.clearTimeout(pending.fallbackTimer);
    }
    pendingImageSaveCommitRef.current = null;
  }, []);

  const commitSavedImageTransformReset = useCallback(() => {
    if (!pendingImageSaveCommitRef.current) return;
    clearPendingImageSaveCommit();
    setSuppressPreviewTransformAnimation(true);
    setPreviewImageTransform(IDENTITY_PREVIEW_IMAGE_TRANSFORM);
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        setSuppressPreviewTransformAnimation(false);
      });
    });
  }, [clearPendingImageSaveCommit]);

  useEffect(() => {
    clearPendingImageSaveCommit();
    setPreviewImageTransform(IDENTITY_PREVIEW_IMAGE_TRANSFORM);
    setPreviewImageSaving(false);
    setPreviewImageError(null);
    setSuppressPreviewTransformAnimation(false);
  }, [
    clearPendingImageSaveCommit,
    library.selectedMedia?.id,
    previewOpen,
    previewPreferences.previewReadingMode
  ]);

  useEffect(() => () => clearPendingImageSaveCommit(), [clearPendingImageSaveCommit]);

  const handlePreviewMediaFrameReady = useCallback(
    (mediaId: number, contentVersion: string | null) => {
      const pending = pendingImageSaveCommitRef.current;
      if (!pending || pending.mediaId !== mediaId) return;
      if (
        pending.targetContentVersion === null ||
        contentVersion === pending.targetContentVersion
      ) {
        commitSavedImageTransformReset();
      }
    },
    [commitSavedImageTransformReset]
  );

  const applyPreviewImageTransform = useCallback(
    (updater: (current: PreviewImageTransform) => PreviewImageTransform) => {
      if (previewImageSaving) return;
      clearPendingImageSaveCommit();
      setSuppressPreviewTransformAnimation(false);
      setPreviewImageError(null);
      setPreviewImageTransform(updater);
    },
    [clearPendingImageSaveCommit, previewImageSaving]
  );

  const handleSavePreviewImageTransform = useCallback(async () => {
    const target = library.selectedMedia;
    if (!target || previewImageSaving || isPreviewImageTransformIdentity(previewImageTransform)) {
      return;
    }
    const savable = canSaveTransformedImageFile(target);
    if (!savable.savable) {
      setPreviewImageError(savable.reason ?? "当前格式不支持保存");
      return;
    }
    setPreviewImageSaving(true);
    setPreviewImageError(null);
    try {
      const updated = await library.transformImage(target.id, {
        rotation: previewImageTransform.rotation,
        flipHorizontal: previewImageTransform.flipHorizontal,
        flipVertical: previewImageTransform.flipVertical,
        expectedContentVersion: target.contentVersion ?? null
      });
      setMeasuredDimensionsByMediaId((current) => {
        if (!(target.id in current)) return current;
        const next = { ...current };
        delete next[target.id];
        return next;
      });
      clearPendingImageSaveCommit();
      const fallbackTimer = window.setTimeout(() => {
        commitSavedImageTransformReset();
      }, 600);
      pendingImageSaveCommitRef.current = {
        mediaId: target.id,
        targetContentVersion: updated.contentVersion ?? null,
        fallbackTimer
      };
    } catch (cause) {
      setPreviewImageError(formatImageTransformSaveError(cause));
    } finally {
      setPreviewImageSaving(false);
    }
  }, [
    clearPendingImageSaveCommit,
    commitSavedImageTransformReset,
    library,
    previewImageSaving,
    previewImageTransform
  ]);

  const locateCurrentFolder = useCallback(() => {
    const selectedRoot =
      library.roots.find((root) => root.id === library.selectedRootId) ?? null;
    const folderId =
      previewOpen && library.selectedMedia
        ? library.selectedMedia.folderId
        : library.selectedFolderId ?? selectedRoot?.rootFolderId ?? null;
    locateFolder(folderId);
  }, [
    library.roots,
    library.selectedFolderId,
    library.selectedMedia,
    library.selectedRootId,
    locateFolder,
    previewOpen
  ]);

  useEffect(() => {
    void notifyDesktopShellReady();
  }, []);

  useEffect(
    () =>
      subscribeLibraryPhase((phase) => {
        setLibraryPhase(phase);
      }),
    []
  );

  useEffect(() => {
    if (!library.loading && library.roots.length >= 0) {
      // Data settled (roots resolved, even if empty) → the loading overlay can
      // clear. Desktop cold start and library switches replay "loading-media";
      // browser-only use has no Desktop phase producer and settles from its initial
      // phase here as well.
      setLibraryPhase((p) =>
        p === "ready" || (typeof p === "object" && p.kind === "error") ? p : "ready"
      );
    }
  }, [library.loading, library.roots.length]);

  useEffect(() => {
    try {
      window.localStorage.setItem(LIBRARY_LAYOUT_STORAGE_KEY, layoutMode);
    } catch {
      // Ignore storage failures in hardened/browser-restricted environments.
    }
  }, [layoutMode]);

  useEffect(() => {
    try {
      window.localStorage.setItem(LIBRARY_FOLDER_LAYOUT_STORAGE_KEY, folderLayoutMode);
    } catch {
      // Ignore storage failures in hardened/browser-restricted environments.
    }
  }, [folderLayoutMode]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        LIBRARY_FOLDER_COVER_STACKED_STORAGE_KEY,
        folderCoverStacked ? "1" : "0"
      );
    } catch {
      // Ignore storage failures in hardened/browser-restricted environments.
    }
  }, [folderCoverStacked]);

  useEffect(() => {
    storeLibraryGridPreferences(gridPreferences);
  }, [gridPreferences]);

  // Publish the render settings as CSS custom properties on <body>. styles.css
  // consumes them on the shared `.preview-image` class, so the canvas, <img>
  // and <video> lanes are all covered by one rule with no repaint and no
  // re-decode.
  //
  // The VALUES come from previewRenderSettings, not from CSS selectors, so the
  // mapping lives in exactly one tested place instead of being duplicated as a
  // keyword list in the stylesheet. Both defaults (`auto`, `none`) are the CSS
  // initial values, so the untouched common case costs nothing.
  useEffect(() => {
    const channel = channelFilterId(previewPreferences.previewChannel);
    document.body.style.setProperty(
      "--preview-image-rendering",
      imageRenderingForFilter(previewPreferences.previewRenderFilter)
    );
    document.body.style.setProperty(
      "--preview-channel-filter",
      channel === null ? "none" : `url(#${channel})`
    );
  }, [previewPreferences.previewChannel, previewPreferences.previewRenderFilter]);

  useEffect(() => {
    storePreviewPreferences(previewPreferences);
    configurePreviewBuffers(
      previewBufferLimitMbToBytes(previewPreferences.previewBufferLimitMb)
    );
    configureThumbnailCache(
      thumbnailCacheLimitMbToBytes(previewPreferences.thumbnailCacheLimitMb)
    );
  }, [previewPreferences]);

  const dismissContextMenuState = useCallback(() => {
    setMenu(null);
    contextMenuReturnFocusRef.current = null;
  }, []);
  const closeContextMenu = useCallback(() => {
    setMenu(null);
    overlays.closeRoot("context-menu");
    contextMenuReturnFocusRef.current = null;
  }, [overlays]);
  const openContextMenu = useCallback(
    (nextMenu: ShellContextMenuState) => {
      const active = document.activeElement;
      const restoreFocusTarget =
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== document.documentElement
          ? active
          : null;
      overlays.openRoot("context-menu");
      contextMenuReturnFocusRef.current = restoreFocusTarget;
      setMenu(nextMenu);
    },
    [overlays],
  );
  const beginFileOperation = useCallback(
    (openOperation: () => void, restoreFocusTarget?: HTMLElement | null) =>
      beginFileOperationOverlay({
        fileOperationRestoreFocusRef: contextMenuReturnFocusRef,
        onDismissContextMenu: dismissContextMenuState,
        openOperation,
        overlays,
        restoreFocusTarget,
      }),
    [dismissContextMenuState, overlays],
  );
  const fileOperationOpen = Boolean(
    (fileOps.rename.target && fileOps.rename.mode === "dialog") ||
    fileOps.move.target ||
    fileOps.remove.target ||
    removalRoot,
  );
  const inlineRenameSession = useMemo<InlineRenameSession | null>(() => {
    const target = fileOps.rename.target;
    if (
      !target ||
      fileOps.rename.mode !== "inline" ||
      (target.kind !== "file" && target.kind !== "folder")
    ) {
      return null;
    }
    return {
      target,
      surface: fileOps.rename.surface,
      busy: fileOps.rename.busy,
      serverError: fileOps.rename.serverError,
      onSubmit: (newName: string) => void fileOps.submitRename(newName),
      onCancel: fileOps.cancelRename
    };
  }, [
    fileOps.cancelRename,
    fileOps.rename.busy,
    fileOps.rename.mode,
    fileOps.rename.serverError,
    fileOps.rename.surface,
    fileOps.rename.target,
    fileOps.submitRename
  ]);
  const previousFileOperationOpenRef = useRef(false);

  useEffect(() => {
    if (previousFileOperationOpenRef.current && !fileOperationOpen) {
      overlays.closeRoot("file-operation");
      const restoreFocusOwner = contextMenuReturnFocusRef.current;
      const clearFrame = window.requestAnimationFrame(() => {
        if (
          !fileOperationOpen &&
          contextMenuReturnFocusRef.current === restoreFocusOwner
        ) {
          contextMenuReturnFocusRef.current = null;
        }
      });
      previousFileOperationOpenRef.current = fileOperationOpen;
      return () => window.cancelAnimationFrame(clearFrame);
    }
    previousFileOperationOpenRef.current = fileOperationOpen;
  }, [fileOperationOpen, overlays]);

  const filterMenuOpen = overlays.isRootOpen("filter");
  const sortMenuOpen = overlays.isRootOpen("sort");
  const layoutMenuOpen = overlays.isRootOpen("layout");
  const previewRenderMenuOpen = overlays.isRootOpen("preview-render");
  const mangaTranslatorMenuOpen = overlays.isRootOpen("manga-translator");
  const librarySwitcherOpen = overlays.isRootOpen("library");
  const quickSearchOpen = overlays.isRootOpen("quick-search");
  const quickSearchRestoreFocusRef = useRef<HTMLElement | null>(null);
  const quickSearchLocateSeqRef = useRef(0);

  const setRootOpen = useCallback(
    (rootId: OverlayRootId, open: boolean) => {
      if (open) overlays.openRoot(rootId);
      else overlays.closeRoot(rootId);
    },
    [overlays]
  );

  const closeQuickSearch = useCallback(() => {
    setRootOpen("quick-search", false);
  }, [setRootOpen]);

  const toggleQuickSearch = useCallback(() => {
    if (quickSearchOpen) {
      setRootOpen("quick-search", false);
      return;
    }
    const active = document.activeElement;
    quickSearchRestoreFocusRef.current =
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
        ? active
        : null;
    dismissContextMenuState();
    setRootOpen("quick-search", true);
  }, [dismissContextMenuState, quickSearchOpen, setRootOpen]);

  const openLibrarySwitcher = useCallback((source: HTMLButtonElement, autoFocus: boolean) => {
    setLibrarySwitcherSource(source);
    setLibrarySwitcherAutoFocus(autoFocus);
    setRootOpen("library", true);
  }, [setRootOpen]);
  const toggleLibrarySwitcher = useCallback((source: HTMLButtonElement, autoFocus: boolean) => {
    if (librarySwitcherOpen) {
      setRootOpen("library", false);
      return;
    }
    setLibrarySwitcherSource(source);
    setLibrarySwitcherAutoFocus(autoFocus);
    setRootOpen("library", true);
  }, [librarySwitcherOpen, setRootOpen]);
  const closeLibrarySwitcher = useCallback(() => {
    setRootOpen("library", false);
  }, [setRootOpen]);

  const setFilterOpen = useCallback(
    (open: boolean) => {
      setRootOpen("filter", open);
    },
    [setRootOpen]
  );

  const setSortOpen = useCallback(
    (open: boolean) => {
      setRootOpen("sort", open);
    },
    [setRootOpen]
  );

  const setLayoutOpen = useCallback(
    (open: boolean) => {
      setRootOpen("layout", open);
    },
    [setRootOpen]
  );

  const handleOpenNotificationCenter = useCallback((intent?: NotificationWindowIntent) => {
    closeNotifications();
    void openNotificationsWindow(intent);
  }, [closeNotifications]);

  const shellRightActions = (
    <ShellRightActions
      notificationButtonRef={notificationButtonRef}
      notificationIndicator={notificationModel.indicator}
      notificationsOpen={notificationsOpen}
      onToggleNotifications={onToggleNotifications}
    />
  );

  const handleOpenPreview = useCallback(
    (mediaId: number) => {
      fileOps.cancelRename();
      previewEnterAnimationCleanupRef.current?.();
      previewEnterAnimationCleanupRef.current = null;
      previewExitAnimationCleanupRef.current?.();
      previewExitAnimationCleanupRef.current = null;
      let targetItem =
        library.selectedMedia?.id === mediaId
          ? library.selectedMedia
          : library.media.find((item) => item.id === mediaId);
      if (!targetItem) {
        for (const item of library.mediaSlots.values()) {
          if (item.id === mediaId) {
            targetItem = item;
            break;
          }
        }
      }
      const preferredNaturalSize =
        targetItem?.width && targetItem?.height && targetItem.width > 0 && targetItem.height > 0
          ? { width: targetItem.width, height: targetItem.height }
          : null;
      const preferredAspectRatio = preferredNaturalSize
        ? preferredNaturalSize.width / preferredNaturalSize.height
        : undefined;
      const enterSnapshot = capturePreviewEnterSnapshot(
        mediaId,
        preferredAspectRatio,
        preferredNaturalSize
      );
      paintedMediaIdRef.current = null;
      setPreviewDisplayedMediaId(null);
      library.setSelectedMediaId(mediaId);
      library.recordPreviewHistory(true, mediaId);
      setPreviewViewCommands(null);
      setPreviewViewState({ mode: "fit-long-edge", scale: 1 });
      setPreviewOpen(true);
      if (enterSnapshot) {
        previewEnterAnimationCleanupRef.current = startPreviewEnterExpandAnimation(enterSnapshot);
      }
    },
    [fileOps, library]
  );

  handleBeforeDirectorySwitchRef.current = ({ sameDirectory }) => {
    if (previewOpen) {
      handleClosePreview({
        recordHistory: false,
        reason: sameDirectory ? "return-to-grid" : "directory-switch"
      });
    }
  };

  handleHistoryNavigateRef.current = (
    entry: NavigationHistoryEntry,
    meta: { sameDirectory: boolean }
  ) => {
    if (entry.folderId !== null && !sidebarsHidden) {
      locateRequestIdRef.current += 1;
      setLocateRequest({
        folderId: entry.folderId,
        requestId: locateRequestIdRef.current
      });
    }
    if (entry.previewOpen && entry.selectedMediaId !== null) {
      if (!previewOpen) {
        paintedMediaIdRef.current = null;
        setPreviewDisplayedMediaId(null);
        setPreviewViewCommands(null);
        setPreviewOpen(true);
      }
    } else if (previewOpen) {
      handleClosePreview({
        recordHistory: false,
        reason: meta.sameDirectory ? "return-to-grid" : "directory-switch"
      });
    }
  };

  useEffect(() => {
    let lastHistoryStepAt = 0;
    const triggerHistory = (direction: "back" | "forward") => {
      if (
        overlays.activeRootId !== null ||
        notificationsOpen ||
        Boolean(document.querySelector('[role="dialog"], [role="alertdialog"]'))
      ) {
        return;
      }
      const now = performance.now();
      if (now - lastHistoryStepAt < 120) {
        return;
      }
      lastHistoryStepAt = now;
      if (direction === "back") {
        library.navigateFolderBack();
      } else {
        library.navigateFolderForward();
      }
    };

    const unsubscribeNative = getWindowControls()?.onNavigateHistory?.((direction) => {
      triggerHistory(direction);
    });
    const handleMouseUp = (event: MouseEvent) => {
      if (event.button === 3) {
        event.preventDefault();
        triggerHistory("back");
      } else if (event.button === 4) {
        event.preventDefault();
        triggerHistory("forward");
      }
    };
    window.addEventListener("mouseup", handleMouseUp);
    return () => {
      unsubscribeNative?.();
      window.removeEventListener("mouseup", handleMouseUp);
    };
  }, [library, notificationsOpen, overlays.activeRootId]);

  function startPreviewNavigation(
    target: MediaRecord | undefined,
    direction: "previous" | "next"
  ) {
    if (!target) return;
    // Drop, do not queue. A wheel flick emits many events and a held arrow key
    // repeats far faster than a cold image can start painting; queueing would
    // bank those steps and skip images the user never saw.
    if (
      !canStartPreviewNavigation({
        previewOpen,
        selectedMediaIndex,
        itemCount: previewItemCount,
        direction,
        selectedMediaId: library.selectedMediaId,
        paintedMediaId: paintedMediaIdRef.current
      })
    ) {
      return;
    }
    library.setSelectedMediaId(target.id);
  }

  // The preview window is the single loader for every preview-side consumer.
  // Callers receive a loaded slot immediately or leave one absolute index to
  // be selected by the arrival effect below.
  const ensurePreviewMediaAtIndex = useCallback(
    (index: number): MediaRecord | undefined => {
      if (index < 0 || index >= library.mediaTotalCount) return undefined;
      const loaded = library.mediaSlots.get(index);
      if (loaded) {
        pendingPreviewSelectionRef.current = null;
        const missingPrev = index > 0 && !library.mediaSlots.has(Math.max(0, index - 4));
        const missingNext =
          index + 1 < library.mediaTotalCount &&
          !library.mediaSlots.has(Math.min(library.mediaTotalCount - 1, index + 4));
        if (missingPrev || missingNext) {
          const [start, end] = previewLandingWindow(index, library.mediaTotalCount);
          library.requestMediaWindow(start, end);
        }
        return loaded;
      }
      pendingPreviewSelectionRef.current = {
        index,
        mediaGeneration: library.mediaGeneration
      };
      const [start, end] = previewLandingWindow(index, library.mediaTotalCount);
      library.requestMediaWindow(start, end);
      return undefined;
    },
    [library]
  );

  // Steps to an adjacent index. When that index is inside the loaded window the
  // media is already in hand; when it is past the edge there is nothing to
  // select yet, so request that window and let the arriving slot be selected by
  // the effect below. Previously this returned early and navigation dead-ended.
  const stepPreview = useCallback(
    (direction: "previous" | "next") => {
      if (selectedMediaIndex < 0) return;
      if (isDoublePageActive) {
        const spreadTargetIndex = stepDoublePageIndex({
          slots: library.mediaSlots,
          totalCount: previewItemCount,
          selectedIndex: selectedMediaIndex,
          direction,
          coverSolo: previewPreferences.previewDoublePageCoverSolo,
          readingDirection: previewPreferences.previewDoublePageDirection
        });
        if (spreadTargetIndex === null) return;
        const target = ensurePreviewMediaAtIndex(spreadTargetIndex);
        if (target) {
          library.setSelectedMediaId(target.id);
        }
        return;
      }
      const targetIndex = selectedMediaIndex + (direction === "next" ? 1 : -1);
      if (targetIndex < 0 || targetIndex > previewItemCount - 1) return;
      const target = ensurePreviewMediaAtIndex(targetIndex);
      if (target) {
        if (previewPreferences.previewReadingMode === "manga") {
          library.setSelectedMediaId(target.id);
        } else {
          startPreviewNavigation(target, direction);
        }
      }
    },
    [
      ensurePreviewMediaAtIndex,
      isDoublePageActive,
      library,
      previewItemCount,
      previewPreferences.previewDoublePageCoverSolo,
      previewPreferences.previewDoublePageDirection,
      previewPreferences.previewReadingMode,
      selectedMediaIndex
    ]
  );

  // Completes the latest step or scrub that crossed the loaded edge.
  useEffect(() => {
    const resolution = resolvePendingPreviewSelection({
      pending: pendingPreviewSelectionRef.current,
      previewOpen,
      mediaGeneration: library.mediaGeneration,
      mediaSlots: library.mediaSlots
    });
    if (resolution.status === "discard") {
      pendingPreviewSelectionRef.current = null;
      return;
    }
    if (resolution.status !== "apply") return;
    pendingPreviewSelectionRef.current = null;
    library.setSelectedMediaId(resolution.media.id);
  }, [library, previewOpen]);

  const handlePreviewPrevious = useCallback(() => {
    stepPreview("previous");
  }, [stepPreview]);

  const handlePreviewNext = useCallback(() => {
    stepPreview("next");
  }, [stepPreview]);

  const handleScrubToIndex = useCallback(
    (index: number) => {
      // Deliberately NOT startPreviewNavigation: the first-paint gate exists to
      // stop the keyboard and wheel outrunning the display, but a drag must
      // keep the thumb and the image in agreement, so it commits immediately.
      const slotMedia = ensurePreviewMediaAtIndex(index);
      if (slotMedia) {
        library.setSelectedMediaId(slotMedia.id);
      }
    },
    [ensurePreviewMediaAtIndex, library]
  );

  const updatePreviewPreferences = useCallback(
    (updater: (current: PreviewPreferences) => PreviewPreferences) => {
      setPreviewPreferences((current) => {
        const next = updater(current);
        if (next !== current) {
          storePreviewPreferences(next);
          broadcastPreference("preview", next);
        }
        return next;
      });
    },
    []
  );

  const handleToggleScrubberPinned = useCallback(() => {
    updatePreviewPreferences((current) => {
      if (!current.previewScrubberEnabled) {
        return current;
      }
      return {
        ...current,
        previewScrubberPinned: !current.previewScrubberPinned
      };
    });
  }, [updatePreviewPreferences]);

  const handlePreviewMediaSettled = useCallback(
    (mediaId: number) => {
      // Recorded BEFORE the early return: a paint that lands after the user
      // already moved on still proves this media reached the screen.
      paintedMediaIdRef.current = mediaId;
      if (mediaId !== library.selectedMediaId) return;
      setPreviewDisplayedMediaId(mediaId);
    },
    [library.selectedMediaId]
  );

  const handleMeasuredMediaDimensions = useCallback(
    (mediaId: number, size: { width: number; height: number }) => {
      if (size.width <= 0 || size.height <= 0) return;
      setMeasuredDimensionsByMediaId((current) => {
        const existing = current[mediaId];
        if (existing && existing.width === size.width && existing.height === size.height) {
          return current;
        }
        return { ...current, [mediaId]: size };
      });
    },
    []
  );

  const notebookActive = activeLibraryKind === "notes";
  const videoFullscreen = useVideoFullscreen({
    enabled: previewOpen && !notebookActive && !workspaceActive,
    selectedMedia: library.selectedMedia
  });
  const shellSidebarsHidden = notebookActive ? !notebookSidebarOpen : sidebarsHidden;
  useShortcuts({
    enabled: !notebookActive,
    scope: workspaceActive ? libraryWindow : undefined,
    fileOperationRestoreFocusRef: contextMenuReturnFocusRef,
    fileOps,
    library,
    onClosePreview: handleClosePreview,
    onExitVideoFullscreen: videoFullscreen.exit,
    onPreviewNext: handlePreviewNext,
    onPreviewPrevious: handlePreviewPrevious,
    onRecursiveSubfolderExpand: handleRecursiveSubfolderExpand,
    onDismissContextMenu: dismissContextMenuState,
    onToggleQuickSearch: toggleQuickSearch,
    onToggleSidebars: toggleSidebars,
    onVideoToggleFullscreen: () => videoFullscreen.toggle(),
    previewOpen,
    videoFullscreen: videoFullscreen.active
  });

  const handleQuickSearchOpenFolder = useCallback(
    (candidate: QuickSearchFolderCandidate) => {
      if (previewOpen) {
        handleClosePreview({ reason: "directory-switch" });
      }
      if (candidate.kind === "root") {
        library.setSelectedRootId(candidate.rootId);
        if (candidate.folderId !== null) {
          locateFolder(candidate.folderId);
        }
        return;
      }
      if (candidate.folder) {
        library.setSelectedFolder(candidate.folder);
        locateFolder(candidate.folder.id);
      }
    },
    [handleClosePreview, library, locateFolder, previewOpen]
  );

  const handleQuickSearchLocateMedia = useCallback(
    (media: MediaRecord) => {
      if (previewOpen) {
        handleClosePreview({
          reason:
            media.folderId === library.selectedFolderId ? "return-to-grid" : "directory-switch"
        });
      }
      void library
        .locateMedia({
          libraryId: activeLibraryId ?? "",
          rootId: media.rootId,
          folderId: media.folderId,
          fileId: media.id
        })
        .then((ok) => {
          if (!ok) return;
          locateFolder(media.folderId);
          quickSearchLocateSeqRef.current += 1;
          const locateRequest: MediaGridLocateRequest = {
            requestId: `quick-search-locate:${quickSearchLocateSeqRef.current}`,
            mediaId: media.id,
            animated: true
          };
          mediaGridLocateRequestRef.current = locateRequest;
          setMediaGridLocateRequest(locateRequest);
        });
    },
    [activeLibraryId, handleClosePreview, library, locateFolder, previewOpen]
  );

  const handleQuickSearchOpenMediaPreview = useCallback(
    (media: MediaRecord) => {
      let alreadyLoaded = library.media.some((item) => item.id === media.id);
      if (!alreadyLoaded) {
        for (const item of library.mediaSlots.values()) {
          if (item.id === media.id) {
            alreadyLoaded = true;
            break;
          }
        }
      }
      if (alreadyLoaded) {
        handleOpenPreview(media.id);
        return;
      }
      void library
        .locateMedia({
          libraryId: activeLibraryId ?? "",
          rootId: media.rootId,
          folderId: media.folderId,
          fileId: media.id
        })
        .then((ok) => {
          if (ok) {
            handleOpenPreview(media.id);
          }
        });
    },
    [activeLibraryId, handleOpenPreview, library]
  );

  const handleQuickSearchApplyToLibrary = useCallback(
    (searchQuery: string) => {
      if (previewOpen) {
        handleClosePreview({ reason: "directory-switch" });
      }
      library.setQ(searchQuery);
    },
    [handleClosePreview, library, previewOpen]
  );

  const { activeIds: mangaTranslatorActiveIds, upcomingIds: mangaTranslatorUpcomingIds } = useMemo(() => {
    if (!previewOpen || !library.selectedMedia) {
      return { activeIds: [] as number[], upcomingIds: [] as number[] };
    }
    const activeIds: number[] = [];
    if (isDoublePageActive && selectedMediaIndex >= 0) {
      const spread = resolveDoublePageSpread({
        slots: library.mediaSlots,
        totalCount: previewItemCount,
        selectedIndex: selectedMediaIndex,
        coverSolo: previewPreferences.previewDoublePageCoverSolo,
        direction: previewPreferences.previewDoublePageDirection
      });
      for (const slotIndex of spread.indices) {
        const item = library.mediaSlots.get(slotIndex);
        if (item && item.kind === "image" && !activeIds.includes(item.id)) {
          activeIds.push(item.id);
        }
      }
    }
    if (activeIds.length === 0 && library.selectedMedia.kind === "image") {
      activeIds.push(library.selectedMedia.id);
    }
    if (activeIds.length === 0) {
      return { activeIds, upcomingIds: [] as number[] };
    }

    const upcomingIds: number[] = [];
    if (selectedMediaIndex >= 0) {
      for (let offset = 1; offset <= 8 && upcomingIds.length < 6; offset += 1) {
        const item = library.mediaSlots.get(selectedMediaIndex + offset);
        if (item && item.kind === "image" && !activeIds.includes(item.id)) {
          upcomingIds.push(item.id);
        }
      }
    }
    return { activeIds, upcomingIds };
  }, [
    isDoublePageActive,
    library.mediaSlots,
    library.selectedMedia,
    previewItemCount,
    previewOpen,
    previewPreferences.previewDoublePageCoverSolo,
    previewPreferences.previewDoublePageDirection,
    selectedMediaIndex
  ]);

  const mangaTranslatorFolderScope = useMemo(() => {
    const selectedRoot = library.roots.find((root) => root.id === library.selectedRootId) ?? null;
    const folderId = library.selectedFolderId ?? selectedRoot?.rootFolderId ?? null;
    const loadedImageIds =
      library.mediaTotalCount <= orderedPreviewMedia.length && orderedPreviewMedia.length > 0
        ? orderedPreviewMedia.filter((item) => item.kind === "image").map((item) => item.id)
        : undefined;
    return {
      folderId,
      rootId: library.selectedRootId,
      includeDescendants: library.showChildFolderContents,
      fileIds: loadedImageIds
    };
  }, [
    library.mediaTotalCount,
    library.roots,
    library.selectedFolderId,
    library.selectedRootId,
    library.showChildFolderContents,
    orderedPreviewMedia
  ]);

  const mangaTranslator = useMangaTranslatorPreview({
    enabled: mangaTranslatorAvailable,
    previewOpen,
    activeMediaIds: mangaTranslatorActiveIds,
    upcomingMediaIds: mangaTranslatorUpcomingIds,
    folderScope: mangaTranslatorFolderScope
  });

  const libraryRef = useRef(library);
  libraryRef.current = library;
  const fileOpsRef = useRef(fileOps);
  fileOpsRef.current = fileOps;
  const mangaTranslatorRef = useRef(mangaTranslator);
  mangaTranslatorRef.current = mangaTranslator;

  const handleMediaContextMenu = useCallback(
    ({
      item,
      x,
      y,
      shiftKey,
      fromPreview = false
    }: {
      item: MediaRecord;
      x: number;
      y: number;
      shiftKey: boolean;
      fromPreview?: boolean;
    }) => {
      openContextMenu({
        x,
        y,
        items: buildFileItems({
          file: item,
          library: libraryRef.current,
          shiftKey,
          fileOps: fileOpsRef.current,
          fromPreview,
          beginFileOperation,
          closeMenu: closeContextMenu,
          imageViewerAvailable,
          mangaTranslatorAvailable,
          onTranslateMangaPage: (fileId) => void mangaTranslatorRef.current.translatePage(fileId),
          onPretranslateMangaFolder: () => void mangaTranslatorRef.current.startFolderPretranslate(false),
        })
      });
    },
    [
      beginFileOperation,
      closeContextMenu,
      imageViewerAvailable,
      mangaTranslatorAvailable,
      openContextMenu
    ]
  );

  const handleFolderContextMenu = useCallback(
    ({
      folder,
      x,
      y,
      shiftKey,
      surface = "grid"
    }: {
      folder: FolderRecord;
      x: number;
      y: number;
      shiftKey: boolean;
      surface?: "grid" | "sidebar";
    }) => {
      openContextMenu({
        x,
        y,
        items: buildFolderItems({
          folder,
          library: libraryRef.current,
          shiftKey,
          surface,
          fileOps: fileOpsRef.current,
          renderAppearance: (anchor, onClose, autoFocus, open = true) => (
            <FolderAppearanceEditor
              anchor={anchor}
              autoFocus={autoFocus}
              dismissOnFamilyExit={false}
              folder={folder}
              id="folder-appearance-editor"
              onApply={(icon, color) => libraryRef.current.updateFolderAppearance(folder.id, { icon, color })}
              onClose={onClose}
              onFailure={(cause) =>
                reportAppearanceFailure(
                  activeLibraryId ? { libraryId: activeLibraryId, libraryName: activeLibraryName } : null,
                  "folder-set-icon",
                  String(folder.id),
                  cause,
                )
              }
              open={open}
              parentId="context-menu-root"
              rootId="context-menu"
              targetKey={`folder:${activeLibraryId}:${folder.id}`}
            />
          ),
          sortMenu: { id: "folder-sort", label: "文件夹排序", icon: <ArrowDownUp size={14} />, renderSubmenu: (anchor, onClose, onDismissAll, options) =>
            <DirectorySortMenu anchor={anchor} open={options?.open ?? true} onClose={onClose} onComplete={onDismissAll} library={libraryRef.current} target={{ kind: "folder", id: folder.id }} /> },
          moreMenu: {
            id: "folder-more",
            label: "更多",
            icon: <MoreHorizontal size={14} />,
            disabled: folder.parentId === null,
            renderSubmenu:
              folder.parentId === null
                ? undefined
                : (anchor, onClose, onDismissAll, options) => (
                    <AnchoredOverlay
                      anchor={anchor}
                      ariaLabel="更多目录操作"
                      className="context-menu"
                      id="folder-more-menu"
                      onDismiss={onClose}
                      open={options?.open ?? true}
                      parentId="context-menu-root"
                      placement="right-start"
                      preferredWidth={204}
                      restoreFocusTarget={anchor}
                      role="group"
                      rootId="context-menu"
                      surfaceRole="nested"
                    >
                      <OverlayMenuList
                        ariaLabel="更多目录操作"
                        onKeyDown={(event) => {
                          if (event.key === "ArrowLeft") {
                            event.preventDefault();
                            event.stopPropagation();
                            onClose();
                          }
                        }}
                      >
                        <OverlayMenuItem
                          icon={<FolderMinus size={14} />}
                          onClick={() => {
                            onDismissAll();
                            void libraryRef.current
                              .addRootExclusion(folder.rootId, { folderId: folder.id })
                              .catch((cause) =>
                                reportAppearanceFailure(
                                  activeLibraryId
                                    ? { libraryId: activeLibraryId, libraryName: activeLibraryName }
                                    : null,
                                  "root-exclude-directory",
                                  String(folder.id),
                                  cause
                                )
                              );
                          }}
                        >
                          从扫描中排除此目录
                        </OverlayMenuItem>
                      </OverlayMenuList>
                    </AnchoredOverlay>
                  )
          },
          onRefreshAndRescan: (target) => {
            void libraryRef.current.refreshFolder(target.rootId, target.id);
            void libraryRef.current.rescanRoot(target.rootId);
          },
          beginFileOperation,
          closeMenu: closeContextMenu,
        })
      });
    },
    [activeLibraryId, activeLibraryName, beginFileOperation, closeContextMenu, openContextMenu]
  );

  const handleRootContextMenu = useCallback(
    ({
      root,
      x,
      y
    }: {
      root: RootRecord;
      x: number;
      y: number;
      shiftKey: boolean;
    }) => {
      openContextMenu({
        x,
        y,
        items: [...buildRootItems({
          root,
          renderAppearance: (anchor, onClose, autoFocus, open = true) => (
            <FolderAppearanceEditor
              anchor={anchor}
              autoFocus={autoFocus}
              dismissOnFamilyExit={false}
              folder={{ name: root.displayName, icon: root.icon, color: root.color }}
              id="folder-appearance-editor"
              onApply={(icon, color) => libraryRef.current.updateRootAppearance(root.id, { icon, color })}
              onClose={onClose}
              onFailure={(cause) =>
                reportAppearanceFailure(
                  activeLibraryId ? { libraryId: activeLibraryId, libraryName: activeLibraryName } : null,
                  "root-set-icon",
                  String(root.id),
                  cause,
                )
              }
              open={open}
              parentId="context-menu-root"
              rootId="context-menu"
              targetKey={`root:${activeLibraryId}:${root.id}`}
            />
          ),
          sortMenu: { id: "root-sort", label: "文件夹排序", icon: <ArrowDownUp size={14} />, renderSubmenu: (anchor, onClose, onDismissAll, options) =>
            <DirectorySortMenu anchor={anchor} open={options?.open ?? true} onClose={onClose} onComplete={onDismissAll} library={libraryRef.current} target={{ kind: "root", id: root.id }} /> },
          exclusionsMenu: {
            id: "root-exclusions",
            label: (
              <span className="context-menu-item-split">
                <span>排除目录</span>
                {root.excludedDirectoryCount ? (
                  <span className="context-menu-item-meta">{root.excludedDirectoryCount} 项</span>
                ) : null}
              </span>
            ),
            icon: <FolderX size={14} />,
            renderSubmenu: (anchor, onClose, _onDismissAll, options) => (
              <RootExclusionsMenu
                anchor={anchor}
                activeLibraryId={activeLibraryId}
                library={libraryRef.current}
                onClose={onClose}
                open={options?.open ?? true}
                root={root}
              />
            )
          },
          library: libraryRef.current,
          onRemove: (target) => beginFileOperation(() => setRemovalRoot(target)),
          onRefreshAndRescan: () => {
            void libraryRef.current.refreshFolder(root.id, root.rootFolderId);
            void libraryRef.current.rescanRoot(root.id);
          },
          closeMenu: closeContextMenu,
        }), ...rootContributions.map(({ plugin, view }) => ({ id: `plugin:${plugin.pluginId}:${view.id}`, label: view.title, onSelect: () => { closeContextMenu(); pluginView.open({ plugin, viewId: view.id, libraryUuid: activeLibraryId, rootId: root.id, rootUuid: null }); } }))]
      });
    },
    [activeLibraryId, activeLibraryName, beginFileOperation, closeContextMenu, openContextMenu, rootContributions, pluginView]
  );

  function renderCenterTitlebar() {
    const primaryActions = sidebarsHidden ? (
      <ShellSidebarToggle
        sidebarsHidden
        onToggleSidebars={toggleSidebars}
      />
    ) : undefined;
    if (previewOpen && library.selectedMedia) {
      const supportsZoom =
        previewPreferences.previewReadingMode === "manga" ||
        !documentKind(library.selectedMedia);
      const selectedPreviewTitle =
        doublePageInspectorPages && previewTitlePosition
          ? formatDoublePagePreviewTitle(
              doublePageInspectorPages.map((entry) => ({
                name: entry.media.name,
                pageNumber: entry.pageNumber
              })),
              previewTitlePosition.total
            )
          : formatPreviewTitle(library.selectedMedia.name, previewTitlePosition);
      const supportsImageProcessing =
        library.selectedMedia.kind === "image" &&
        !documentKind(library.selectedMedia) &&
        previewPreferences.previewReadingMode === "single";
      const imageSaveSupport = supportsImageProcessing
        ? canSaveTransformedImageFile(library.selectedMedia)
        : null;
      const imageProcessingControls: PreviewImageProcessingControls | undefined =
        supportsImageProcessing && imageSaveSupport
          ? {
              transform: previewImageTransform,
              dirty: !isPreviewImageTransformIdentity(previewImageTransform),
              saving: previewImageSaving,
              canSave: imageSaveSupport.savable,
              saveDisabledReason: imageSaveSupport.reason,
              error: previewImageError,
              onRotateLeft: () => applyPreviewImageTransform(rotatePreviewImageLeft),
              onRotateRight: () => applyPreviewImageTransform(rotatePreviewImageRight),
              onFlipHorizontal: () => applyPreviewImageTransform(flipPreviewImageHorizontal),
              onFlipVertical: () => applyPreviewImageTransform(flipPreviewImageVertical),
              onReset: () =>
                applyPreviewImageTransform(() => IDENTITY_PREVIEW_IMAGE_TRANSFORM),
              onSave: () => {
                void handleSavePreviewImageTransform();
              }
            }
          : undefined;
      return (
        <PreviewTitlebarToolbar
          supportsZoom={supportsZoom}
          canGoNext={canPreviewNext}
          canGoPrevious={canPreviewPrevious}
          mode={previewViewState.mode}
          scale={previewViewState.scale}
          selectedName={selectedPreviewTitle}
          shellActions={sidebarsHidden && !workspaceActive ? shellRightActions : undefined}
          sidebarsHidden={sidebarsHidden}
          onBack={handleClosePreview}
          onGoNext={handlePreviewNext}
          onGoPrevious={handlePreviewPrevious}
          primaryActions={primaryActions}
          onToggleActualSize={() => previewViewCommands?.toggleActualSize()}
          renderActions={(
            <>
              {supportsZoom && mangaTranslatorAvailable ? (
                <MangaTranslatorToolbarMenu
                  controller={mangaTranslator}
                  onOpenChange={(open) => setRootOpen("manga-translator", open)}
                  onOpenPlugins={handleOpenPlugins}
                  open={mangaTranslatorMenuOpen}
                  selectedMedia={library.selectedMedia}
                />
              ) : null}
              <PreviewRenderMenu
                channel={previewPreferences.previewChannel}
                doublePageCoverSolo={previewPreferences.previewDoublePageCoverSolo}
                doublePageDirection={previewPreferences.previewDoublePageDirection}
                filter={previewPreferences.previewRenderFilter}
                imageProcessing={imageProcessingControls}
                onChangeChannel={(previewChannel) =>
                  updatePreviewPreferences((current) => ({ ...current, previewChannel }))
                }
                onChangeDoublePageCoverSolo={(previewDoublePageCoverSolo) =>
                  updatePreviewPreferences((current) => ({ ...current, previewDoublePageCoverSolo }))
                }
                onChangeDoublePageDirection={(previewDoublePageDirection) =>
                  updatePreviewPreferences((current) => ({ ...current, previewDoublePageDirection }))
                }
                onChangeFilter={(previewRenderFilter) =>
                  updatePreviewPreferences((current) => ({ ...current, previewRenderFilter }))
                }
                onChangePreservePosition={(previewPreservePosition) =>
                  updatePreviewPreferences((current) => ({ ...current, previewPreservePosition }))
                }
                onChangeReadingMode={(previewReadingMode) =>
                  updatePreviewPreferences((current) => ({ ...current, previewReadingMode }))
                }
                onOpenChange={(open) => setRootOpen("preview-render", open)}
                open={previewRenderMenuOpen}
                preservePosition={previewPreferences.previewPreservePosition}
                readingMode={previewPreferences.previewReadingMode}
                supportsZoom={supportsZoom}
              />
            </>
          )}
        />
      );
    }

    const selectedRoot =
      library.roots.find((root) => root.id === library.selectedRootId) ?? null;
    const selectedFolder = library.folders.find(
      (folder) => folder.id === library.selectedFolderId
    );
    return (
      <LibraryTitlebarToolbar
        canNavigateFolderBack={library.canNavigateFolderBack}
        canNavigateFolderForward={library.canNavigateFolderForward}
        filters={library.searchState}
        onApplyFilters={library.applyFilters}
        filterOpen={filterMenuOpen}
        folderCoverStacked={folderCoverStacked}
        folderLayoutMode={folderLayoutMode}
        layoutMode={layoutMode}
        layoutOpen={layoutMenuOpen}
        mediaCount={Math.max(library.mediaTotalCount, library.media.length, library.inventoryCount ?? 0)}
        onFilterOpenChange={setFilterOpen}
        onFolderCoverStackedChange={setFolderCoverStacked}
        onFolderLayoutModeChange={setFolderLayoutMode}
        onLayoutModeChange={setLayoutMode}
        onLayoutOpenChange={setLayoutOpen}
        onNavigateFolderBack={library.navigateFolderBack}
        onNavigateFolderForward={library.navigateFolderForward}
        onSetQ={library.setQ}
        onSortOpenChange={setSortOpen}
        onSetSort={library.setSort}
        primaryActions={primaryActions}
        q={library.searchState.q}
        scanActive={library.scanActive}
        searchActive={library.searchActive}
        shellActions={sidebarsHidden && !workspaceActive ? shellRightActions : undefined}
        sidebarsHidden={sidebarsHidden}
        sort={library.searchState.sort}
        sortOpen={sortMenuOpen}
        tags={library.tags}
        title={selectedFolder?.name ?? selectedRoot?.displayName ?? "Library"}
      />
    );
  }

  function renderPrimaryTitlebarActions() {
    return (
      <ShellTitlebarPrimaryActions
        activeLibraryColor={activeLibraryColor}
        activeLibraryIcon={activeLibraryIcon}
        activeLibraryName={workspace?.name ?? activeLibraryName}
        showLibraryControls={!workspaceActive}
        librarySwitcherButtonRef={setLibrarySwitcherAnchor}
        librarySwitcherOpen={librarySwitcherOpen}
        onOpenLibrarySwitcher={toggleLibrarySwitcher}
        onOpenPlugins={handleOpenPlugins}
        onOpenSettings={handleOpenSettings}
        locateLabel={notebookActive ? "在目录中定位当前笔记" : undefined}
        onLocateFolder={notebookActive ? () => {
          setNotebookSidebarOpen(true);
          setNotebookLocateRequest(request => request + 1);
        } : locateCurrentFolder}
        onToggleSidebars={notebookActive ? () => setNotebookSidebarOpen(false) : toggleSidebars}
        sidebarsHidden={shellSidebarsHidden}
        sidebarToggleLabel={notebookActive ? "收起笔记目录" : undefined}
      />
    );
  }

  function renderSidebar() {
    return (
      <LibrarySidebar
        inlineRename={inlineRenameSession}
        library={library}
        locateRequest={locateRequest}
        onFolderContextMenu={handleFolderContextMenu}
        onRootContextMenu={handleRootContextMenu}
      />
    );
  }

  function renderCenterPane() {
    // During a library switch, render nothing in the center: the
    // `.workbench-column-center` already IS a frosted-glass surface, so leaving
    // it empty shows that existing glass (no stale grid, no OnboardingHero
    // flash) — do NOT stack another blurred overlay on top of it.
    if (library.switching) {
      return null;
    }
    if (notebookActive) return notebookEnabled && activeLibraryId ? (
      <Suspense fallback={<p role="status">正在打开笔记库…</p>}>
        <NotebookWorkspace key={`${activeLibraryId}:${activeContextRevision}`} libraryId={activeLibraryId}
          contextRevision={activeContextRevision} titlebarTarget={notebookTitlebarTarget}
          sidebarTarget={notebookSidebarTarget} sidebarOpen={notebookSidebarOpen}
          onSidebarOpenChange={setNotebookSidebarOpen} locateRequest={notebookLocateRequest} />
      </Suspense>
    ) : <p role="status">笔记库已关闭，可从左上角切换资源库。</p>;
    return library.roots.length === 0 && !library.loading ? (
      <OnboardingHero
        rootCount={library.roots.length}
        loading={library.loading}
        onAddRoot={(path) => library.addRoot(path)}
      />
    ) : (
      <LibraryCenterPane
        activeLibraryId={activeLibraryId}
        folderCoverStacked={folderCoverStacked}
        folderEnterTransition={folderEnterTransition}
        folderLayoutMode={folderLayoutMode}
        gridPreferences={gridPreferences}
        inlineRename={inlineRenameSession}
        library={library}
        layoutMode={layoutMode}
        onClosePreview={handleClosePreview}
        onEnterFolderFromCover={handleEnterFolderFromCover}
        onFolderContextMenu={handleFolderContextMenu}
        onMediaContextMenu={handleMediaContextMenu}
        onOpenPreview={handleOpenPreview}
        onLocateFolder={locateFolder}
        mediaLocateRequest={mediaGridLocateRequest}
        onMediaLocateSettled={handleMediaLocateSettled}
        onPreviewCommandChange={setPreviewViewCommands}
        onMeasuredMediaDimensions={handleMeasuredMediaDimensions}
        onActiveVideoElementChange={setActivePreviewVideoElement}
        onPreviewMediaFrameReady={handlePreviewMediaFrameReady}
        onPreviewMediaSettled={handlePreviewMediaSettled}
        onScrubTo={handleScrubToIndex}
        onToggleScrubberPinned={handleToggleScrubberPinned}
        onScrubberDraggingChange={setScrubberDragging}
        scrubberCurrent={previewTitlePosition?.current ?? 0}
        scrubberDragging={scrubberDragging}
        scrubberEnabled={previewPreferences.previewScrubberEnabled}
        scrubberPinned={previewPreferences.previewScrubberPinned}
        scrubberTotal={Math.max(previewTitlePosition?.total ?? 0, library.mediaTotalCount)}
        onPreviewNext={handlePreviewNext}
        onPreviewPrevious={handlePreviewPrevious}
        onPreviewViewStateChange={setPreviewViewState}
        previewViewState={previewViewState}
        previewRenderFilter={previewPreferences.previewRenderFilter}
        previewReadingMode={previewPreferences.previewReadingMode}
        previewDoublePageDirection={previewPreferences.previewDoublePageDirection}
        previewDoublePageCoverSolo={previewPreferences.previewDoublePageCoverSolo}
        previewPreservePosition={previewPreferences.previewPreservePosition}
        previewImageTransform={
          previewPreferences.previewReadingMode === "single"
            ? previewImageTransform
            : IDENTITY_PREVIEW_IMAGE_TRANSFORM
        }
        suppressPreviewTransformAnimation={suppressPreviewTransformAnimation}
        videoFullscreen={videoFullscreen.active}
        videoFullscreenTargetMedia={videoFullscreen.targetMedia}
        onToggleVideoFullscreen={videoFullscreen.toggle}
        onExitVideoFullscreen={videoFullscreen.exit}
        renderPreviewPageOverlay={mangaTranslatorAvailable ? mangaTranslator.renderPageOverlay : undefined}
        previewOpen={previewOpen}
        recursiveSubfolderCommand={recursiveSubfolderCommand}
        sidebarLayoutTransitionKey={sidebarsHidden ? "hidden" : "visible"}
      />
    );
  }

  function renderRightPane() {
    return (
      <LibraryInspectorPane
        activeVideoElement={activePreviewVideoElement}
        doublePageMedia={doublePageInspectorPages}
        library={library}
        measuredDimensionsByMediaId={measuredDimensionsByMediaId}
        previewOpen={previewOpen}
      />
    );
  }

  function renderOverlays() {
    return (
      <>
        <ShellOverlayHost
          contextMenu={menu}
          contextMenuReturnFocusRef={contextMenuReturnFocusRef}
          fileOps={fileOps}
          library={library}
          notificationAnchor={notificationAnchor}
          notificationAutoFocus={notificationAutoFocus}
          notificationModel={notificationModel}
          notificationsOpen={notificationsOpen}
          onCloseNotifications={closeNotifications}
          onDismissContextMenu={dismissContextMenuState}
          onOpenNotificationCenter={handleOpenNotificationCenter}
        />
        <RootRemovalDialog
          name={removalRoot?.displayName ?? null}
          rootId="file-operation"
          pending={removalBusy}
          restoreFocusRef={contextMenuReturnFocusRef}
          onCancel={() => {
            if (!removalPendingRef.current) setRemovalRoot(null);
          }}
          onConfirm={async () => {
            if (!removalRoot || removalPendingRef.current) return;
            removalPendingRef.current = true;
            setRemovalBusy(true);
            try {
              if (await library.removeRoot(removalRoot.id)) setRemovalRoot(current => current === removalRoot ? null : current);
            } finally {
              removalPendingRef.current = false;
              setRemovalBusy(false);
            }
          }}
        />
        <LibrarySwitcher
          workspaces={workspaces.map(item => ({ id: item.id, name: item.name, selected: workspaceId === item.id, enter: () => {
            returningToLibrary.current = false;
            setWorkspaceId(item.id);
          } }))}
          onReturnToLibrary={leaveWorkspace}
          notebookEnabled={notebookEnabled}
          anchor={librarySwitcherAnchor}
          autoFocus={librarySwitcherAutoFocus}
          library={library}
          notificationContext={
            activeLibraryId
              ? { libraryId: activeLibraryId, libraryName: activeLibraryName }
              : null
          }
          onClose={closeLibrarySwitcher}
          open={librarySwitcherOpen}
          restoreFocusTarget={librarySwitcherSource}
        />
        <QuickSearchDialog
          library={library}
          onApplyToLibrarySearch={handleQuickSearchApplyToLibrary}
          onClose={closeQuickSearch}
          onLocateMedia={handleQuickSearchLocateMedia}
          onOpenFolder={handleQuickSearchOpenFolder}
          onOpenMediaPreview={handleQuickSearchOpenMediaPreview}
          open={quickSearchOpen}
          restoreFocusRef={quickSearchRestoreFocusRef}
        />
      </>
    );
  }

  function handleOpenSettings() {
    void getDesktopBridge()?.openSettingsWindow?.();
  }

  function handleOpenPlugins() {
    void openPluginsWindow();
  }

  return (
    <LiquidGlassLayer>
      <LibraryDragProvider
        library={library}
        notificationContext={
          activeLibraryId
            ? { libraryId: activeLibraryId, libraryName: activeLibraryName }
            : null
        }
      >
        <AppShell
        layout="library"
        sidebarsHidden={workspaceActive || shellSidebarsHidden}
        inspectorHidden={workspaceActive || notebookActive}
        videoFullscreen={videoFullscreen.active}
        titlebarLeft={workspaceActive || shellSidebarsHidden ? null : renderPrimaryTitlebarActions()}
        titlebarCenter={workspaceActive ? (
          <div className="host-workspace-titlebar">
            {renderPrimaryTitlebarActions()}
            <div className="host-workspace-titlebar-slot" ref={setWorkspaceTitlebarTarget} />
            {shellRightActions}
          </div>
        ) : notebookActive ? (
          <div className="notebook-shell-toolbar">
            {!notebookSidebarOpen && <ShellSidebarToggle sidebarsHidden label="展开笔记目录"
              onToggleSidebars={() => setNotebookSidebarOpen(true)} />}
            <div className="notebook-titlebar-tabs" ref={setNotebookTitlebarTarget} />
            <div className="notebook-titlebar-drag-space" aria-hidden="true" />
            {shellRightActions}
          </div>
        ) : renderCenterTitlebar()}
        titlebarRight={notebookActive || sidebarsHidden ? null : shellRightActions}
        sidebar={workspaceActive ? null : notebookActive ? <div className="notebook-sidebar-host" ref={setNotebookSidebarTarget} /> : renderSidebar()}
        centerPane={workspace ? (
          <HostWorkspaceStage key={workspace.id} workspace={workspace} titlebarTarget={workspaceTitlebarTarget}
            mediaLibraryUuid={activeLibraryKind === "media" ? activeLibraryId : null} onExit={onWorkspaceEnded}
            content={{
              leavingForLibrary: () => returningToLibrary.current,
              // Reuse the active library and preview state. Only the outer shell owns
              // the library switcher, window commands and overlay stack.
              libraryWindow: <div className="host-library-window" ref={libraryWindow} tabIndex={-1}
                role="region" aria-label={activeLibraryName || "Mangoo"} data-sidebar={!shellSidebarsHidden}>
                <div className="host-library-toolbar">
                  {!shellSidebarsHidden && <ShellSidebarToggle sidebarsHidden={false}
                    onToggleSidebars={notebookActive ? () => setNotebookSidebarOpen(false) : toggleSidebars} />}
                  {notebookActive && !notebookSidebarOpen && <ShellSidebarToggle sidebarsHidden
                    onToggleSidebars={() => setNotebookSidebarOpen(true)} />}
                  <strong>{activeLibraryName}</strong>
                  <div className="shell-titlebar shell-titlebar-center">
                    {notebookActive ? <div className="notebook-titlebar-tabs" ref={setNotebookTitlebarTarget} /> : renderCenterTitlebar()}
                  </div>
                </div>
                {!shellSidebarsHidden && <div className="host-library-navigation">
                  {notebookActive ? <div className="notebook-sidebar-host" ref={setNotebookSidebarTarget} /> : renderSidebar()}
                </div>}
                <div className="host-library-content">{renderCenterPane()}</div>
                {!shellSidebarsHidden && !notebookActive && <div className="host-library-inspector">{renderRightPane()}</div>}
              </div>
            }} />
        ) :
          <>
            {renderCenterPane()}
            <LibraryLoadingOverlay
              phase={libraryPhase}
              onRetry={() => void retryLibraryLoad()}
              onSwitchLibrary={openLibrarySwitcher}
            />
          </>
        }
        rightPane={workspaceActive || notebookActive ? null : renderRightPane()}
        overlays={<>{renderOverlays()}{pluginView.view}</>}
      />
      </LibraryDragProvider>
    </LiquidGlassLayer>
  );
}

// How many neighbours to pull in around a preview landing.
//
// A landing used to request exactly ONE item, which stranded the user on an
// island: after scrubbing far ahead you could step back into the previously
// loaded region but forward died immediately, because nothing after the landing
// slot existed. Requesting a span around the target means a landing always
// arrives with room to keep moving. MediaGrid does the equivalent with a row's
// worth of columns.
function previewBufferLimitMbToBytes(limitMb: number): number {
  return Math.max(0, Math.round(limitMb * 1024 * 1024));
}

function thumbnailCacheLimitMbToBytes(limitMb: number): number {
  return Math.max(0, Math.round(limitMb * 1024 * 1024));
}

function readStoredLibraryLayoutMode(): LibraryLayoutMode {
  try {
    const value = window.localStorage.getItem(LIBRARY_LAYOUT_STORAGE_KEY);
    return isLibraryLayoutMode(value) ? value : DEFAULT_LIBRARY_LAYOUT_MODE;
  } catch {
    return DEFAULT_LIBRARY_LAYOUT_MODE;
  }
}

function readStoredFolderLayoutMode(): FolderLayoutMode {
  try {
    const value = window.localStorage.getItem(LIBRARY_FOLDER_LAYOUT_STORAGE_KEY);
    return isFolderLayoutMode(value) ? value : DEFAULT_FOLDER_LAYOUT_MODE;
  } catch {
    return DEFAULT_FOLDER_LAYOUT_MODE;
  }
}

function formatImageTransformSaveError(cause: unknown): string {
  if (cause instanceof CoreApiError) {
    const body =
      cause.body && typeof cause.body === "object"
        ? (cause.body as Record<string, unknown>)
        : null;
    const code = typeof body?.code === "string" ? body.code : "";
    if (cause.status === 415 || code === "unsupported_format" || code === "animated_image") {
      return "当前图片为动图、多页图或不支持的格式，无法直接保存。";
    }
    if (cause.status === 409 || code === "file_locked" || code === "content_changed") {
      return "文件已被占用或已发生变更，请重试。";
    }
    if (cause.status === 404) {
      return "原文件不存在，无法保存。";
    }
    if (typeof body?.error === "string" && body.error.trim()) {
      return body.error;
    }
    if (typeof body?.message === "string" && body.message.trim()) {
      return body.message;
    }
  }
  if (cause instanceof Error && cause.message.trim()) {
    return cause.message;
  }
  return "保存图片处理结果失败，请检查文件权限。";
}

function readStoredFolderCoverStacked(): boolean {
  try {
    const value = window.localStorage.getItem(LIBRARY_FOLDER_COVER_STACKED_STORAGE_KEY);
    if (value === "0" || value === "false") {
      return false;
    }
    if (value === "1" || value === "true") {
      return true;
    }
    return DEFAULT_FOLDER_COVER_STACKED;
  } catch {
    return DEFAULT_FOLDER_COVER_STACKED;
  }
}

interface BuildFileItemsArgs {
  file: MediaRecord;
  library: LibraryState;
  shiftKey: boolean;
  fileOps: FileOpsController;
  fromPreview?: boolean;
  beginFileOperation: (openOperation: () => void) => void;
  closeMenu: () => void;
  /** The image viewer plugin is enabled (Host-engine capability image-viewer.v1). */
  imageViewerAvailable?: boolean;
  /** The manga translator plugin is enabled (Host-engine capability manga-translator.v1). */
  mangaTranslatorAvailable?: boolean;
  onTranslateMangaPage?: (fileId: number) => void;
  onPretranslateMangaFolder?: () => void;
}

interface BuildFolderItemsArgs {
  folder: FolderRecord;
  library: LibraryState;
  shiftKey: boolean;
  surface: "grid" | "sidebar";
  fileOps: FileOpsController;
  renderAppearance: (anchor: HTMLElement, onClose: () => void, autoFocus: boolean, open?: boolean) => ReactNode;
  sortMenu: ContextMenuItem;
  moreMenu: ContextMenuItem;
  onRefreshAndRescan: (folder: FolderRecord) => void;
  beginFileOperation: (openOperation: () => void) => void;
  closeMenu: () => void;
}

interface BuildRootItemsArgs {
  root: RootRecord;
  library: LibraryState;
  onRemove: (root: RootRecord) => void;
  renderAppearance: (anchor: HTMLElement, onClose: () => void, autoFocus: boolean, open?: boolean) => ReactNode;
  sortMenu: ContextMenuItem;
  exclusionsMenu: ContextMenuItem;
  onRefreshAndRescan: () => void;
  closeMenu: () => void;
}

function buildFileItems({
  file,
  library,
  shiftKey,
  fileOps,
  fromPreview = false,
  beginFileOperation,
  closeMenu,
  imageViewerAvailable = false,
  mangaTranslatorAvailable = false,
  onTranslateMangaPage,
  onPretranslateMangaFolder
}: BuildFileItemsArgs): ContextMenuItem[] {
  const run = (action: (path: string) => Promise<boolean>) =>
    void library.runPathAction({ rootId: file.rootId, folderId: file.folderId, fileName: file.name }, action);
  const coverItems: ContextMenuItem[] = [];
  if (file.kind !== "image" || /\.(gif|a?png|webp|avif|jxl)$/i.test(file.name) || file.customThumbnailVersion) {
    coverItems.push({
      id: "choose-cover",
      label: file.customThumbnailVersion ? "更换自定义缩略图…" : "设置自定义缩略图…",
      icon: <ImageIcon size={14} />,
      onSelect: () => {
        closeMenu();
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "image/jpeg,image/png,image/webp";
        input.onchange = () => {
          const image = input.files?.[0];
          if (image) void library.setCustomThumbnail(file.id, image);
        };
        input.click();
      }
    });
  }
  if (file.customThumbnailVersion) {
    coverItems.push({
      id: "reset-cover",
      label: "恢复自动缩略图",
      icon: <RotateCcw size={14} />,
      onSelect: () => {
        closeMenu();
        void library.setCustomThumbnail(file.id, null);
      }
    });
  }
  const viewerItems: ContextMenuItem[] = imageViewerAvailable && file.kind === "image"
    ? [{
        id: "open-image-viewer",
        label: "用 Mangoo 看图打开",
        icon: <ImageIcon size={14} />,
        onSelect: () => {
          closeMenu();
          run(path => openInImageViewer([path]));
        }
      }]
    : [];
  const mangaTranslatorItems: ContextMenuItem[] =
    mangaTranslatorAvailable && fromPreview && file.kind === "image"
      ? [
          {
            id: "manga-translate-page",
            label: "翻译此页",
            icon: <Translate size={14} />,
            onSelect: () => {
              closeMenu();
              onTranslateMangaPage?.(file.id);
            }
          },
          {
            id: "manga-pretranslate-folder",
            label: "预翻译当前文件夹",
            icon: <Translate size={14} />,
            onSelect: () => {
              closeMenu();
              onPretranslateMangaFolder?.();
            }
          }
        ]
      : [];
  return [
    ...mangaTranslatorItems,
    {
      id: "open",
      label: "用默认应用打开",
      icon: <ExternalLink size={14} />,
      disabled: !getDesktopShellActions(),
      onSelect: () => {
        closeMenu();
        run(openPath);
      }
    },
    ...viewerItems,
    ...coverItems,
    { id: "file-primary-separator", separator: true },
    {
      id: "rename",
      label: "重命名…",
      icon: <Pencil size={14} />,
      onSelect: () => {
        if (fromPreview) {
          beginFileOperation(() =>
            fileOps.openRename({ kind: "file", file }, { mode: "dialog", surface: "grid" })
          );
        } else {
          closeMenu();
          fileOps.openRename({ kind: "file", file }, { mode: "inline", surface: "grid" });
        }
      }
    },
    {
      id: "move",
      label: "移动到…",
      icon: <FolderInput size={14} />,
      onSelect: () => {
        beginFileOperation(() => fileOps.openMove({ kind: "file", file }));
      }
    },
    {
      id: "delete",
      label: "删除…",
      danger: true,
      icon: <Trash2 size={14} />,
      onSelect: () => {
        beginFileOperation(() => fileOps.openDelete({ kind: "file", file }, shiftKey));
      }
    },
    ...pathMenuItems(run, closeMenu)
  ];
}

function buildFolderItems({
  folder,
  library,
  shiftKey,
  surface,
  fileOps,
  renderAppearance,
  sortMenu,
  moreMenu,
  onRefreshAndRescan,
  beginFileOperation,
  closeMenu
}: BuildFolderItemsArgs): ContextMenuItem[] {
  const run = (action: (path: string) => Promise<boolean>) =>
    void library.runPathAction({ rootId: folder.rootId, folderId: folder.id }, action);
  return [
    {
      id: "folder-appearance",
      label: "图标与颜色",
      icon: <Palette size={14} />,
      disabled: folder.parentId === null,
      renderSubmenu:
        folder.parentId === null
          ? undefined
          : (anchor, onClose, _onDismissAll, options) =>
              renderAppearance(anchor, onClose, options?.autoFocus ?? false, options?.open ?? true)
    },
    {
      ...sortMenu
    },
    {
      id: "refresh-folder",
      label: "刷新并重新扫描",
      icon: <RefreshCw size={14} />,
      onSelect: () => {
        closeMenu();
        onRefreshAndRescan(folder);
      }
    },
    { id: "folder-primary-separator", separator: true },
    {
      id: "rename",
      label: "重命名…",
      icon: <Pencil size={14} />,
      onSelect: () => {
        closeMenu();
        fileOps.openRename({ kind: "folder", folder }, { mode: "inline", surface });
      }
    },
    {
      id: "move",
      label: "移动到…",
      icon: <FolderInput size={14} />,
      onSelect: () => {
        beginFileOperation(() => fileOps.openMove({ kind: "folder", folder }));
      }
    },
    {
      id: "delete",
      label: "删除…",
      danger: true,
      icon: <Trash2 size={14} />,
      onSelect: () => {
        beginFileOperation(() => fileOps.openDelete({ kind: "folder", folder }, shiftKey));
      }
    },
    ...pathMenuItems(run, closeMenu),
    { id: "folder-more-separator", separator: true },
    moreMenu
  ];
}

function buildRootItems({
  root,
  library,
  onRemove,
  renderAppearance,
  sortMenu,
  exclusionsMenu,
  onRefreshAndRescan,
  closeMenu
}: BuildRootItemsArgs): ContextMenuItem[] {
  const run = (action: (path: string) => Promise<boolean>) =>
    void library.runPathAction({ rootId: root.id, folderId: null }, action);
  return [
    {
      id: "root-appearance",
      label: "图标与颜色",
      icon: <Palette size={14} />,
      renderSubmenu: (anchor, onClose, _onDismissAll, options) =>
        renderAppearance(anchor, onClose, options?.autoFocus ?? false, options?.open ?? true)
    },
    sortMenu,
    exclusionsMenu,
    {
      id: "refresh-root",
      label: "刷新并重新扫描",
      icon: <RefreshCw size={14} />,
      onSelect: () => {
        closeMenu();
        onRefreshAndRescan();
      }
    },
    { id: "root-management-separator", separator: true },
    {
      id: "delete-root",
      label: "从资源库移除…",
      icon: <Trash2 size={14} />,
      danger: true,
      onSelect: () => onRemove(root)
    },
    ...pathMenuItems(run, closeMenu)
  ];
}

function pathMenuItems(
  run: (action: (path: string) => Promise<boolean>) => void,
  closeMenu: () => void
): ContextMenuItem[] {
  const execute = (action: (path: string) => Promise<boolean>) => () => {
    closeMenu();
    run(action);
  };
  const desktop = Boolean(getDesktopShellActions());
  return [
    { id: "shell-separator", separator: true },
    { id: "copy-path", label: "复制路径", icon: <Copy size={14} />, onSelect: execute(copyText) },
    {
      id: "reveal",
      label: "在资源管理器中定位",
      icon: <FolderOpen size={14} />,
      disabled: !desktop,
      onSelect: execute(revealPath)
    }
  ];
}

export function PlaceholderView({ title, detail }: { title: string; detail: string }) {
  return (
    <section className="workspace simple-workspace" aria-label={`${title} workbench`}>
      <header className="toolbar">
        <div>
          <div className="toolbar-title">{title}</div>
          <div className="toolbar-meta">{detail}</div>
        </div>
      </header>
    </section>
  );
}
