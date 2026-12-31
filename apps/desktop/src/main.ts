import { resolveLibraryCreationPaths } from "./library-creation-paths.js";
import { WebPreviewHost } from "./web-preview.js";
import type { ResolveLibraryCreationPathsRequest } from "@mangoo/notification-contract";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  powerMonitor,
  screen,
  shell,
  Tray,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
  type WebContents
} from "electron";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  startCoreProcess,
  stopCoreProcessHandleAndClear,
  stopCoreProcessesBeforeReplacement,
  waitForCoreHealth,
  type CoreProcessHandle
} from "./core-process.js";
import { createCoreSession, type CoreSession } from "./core-session.js";
import {
  assertDesktopIpcAccess,
  canAccessDesktopIpc,
  parseSafeExternalHttpUrl,
  type DesktopIpcWindowRole
} from "./desktop-ipc-permissions.js";
import { desktopLogger, processLogBuffer } from "./desktop-logger.js";
import { parseFolderPickerRequest, showFolderPicker } from "./folder-picker.js";
import {
  buildFallbackDragIconPng,
  parseFileDragRequest,
  resolveExistingDragFiles
} from "./file-drag.js";
import { createCoreClient } from "@mangoo/core-client/node";
import * as electronModule from "electron";
import { createImageViewerHost, type ImageViewerHost } from "@mangoo/plugin-image-viewer/desktop";
import { createInfiniteDesktopHost } from "@mangoo/plugin-infinite-desktop/desktop";
import { BACKGROUND_LAUNCH_SWITCH, createTodoNotesHost, type TodoNotesHost } from "@mangoo/plugin-todo-notes/desktop";
import { notificationPluginEntries, resolveNotificationPluginIntent } from "./plugin-notification-views.js";
import { openPluginExternalLink, parsePluginExternalLinkInput } from "./plugin-external-link.js";
import {
  OAuthReturnFocusEntitlements,
  restoreOAuthReturnFocus
} from "./oauth-return-focus.js";
import {
  CoreLifecycleQueue,
  LifecycleCancelledError,
  throwIfLifecycleAborted
} from "./core-lifecycle-queue.js";
import {
  LibraryLoadState,
  prepareColdLibraryStartup,
  type DesktopLibraryLoadPhase
} from "./library-load-state.js";
import {
  LatestValueBroadcastQueue,
  NOTIFICATION_IPC_CHANNELS,
  NotificationIpcBroadcastTargets,
  NotificationIpcTargetLifecycle,
  ProcessLogIpcSubscriptions,
  assertNotificationIpcAccess,
  parseNotificationAction,
  parseManagedRootNotificationTarget,
  parseNotificationHistoryQuery,
  parseMediaFocusRequest,
  parseMediaFocusCompletion,
  parseMediaFocusStageUpdate,
  parseNotificationWindowIntent,
  parseProcessLogFilter,
  parseProcessLogSubscriptionId,
  parseRendererErrorReport,
  parseRendererLogEntries,
  parseThumbnailCacheSummary,
  type NotificationIpcWindowRole
} from "./notification-ipc.js";
import { MediaFocusCoordinator } from "./media-focus-coordinator.js";
import { runNotificationSafeCoreTransition } from "./notification-core-transition.js";
import { NotificationRuntime } from "./notification-runtime.js";
import { createNotificationService, type NotificationService } from "./notification-service.js";
import { runRecoverableNotificationShutdown } from "./notification-shutdown.js";
import { createNotificationStore, notificationDatabasePath } from "./notification-store.js";
import type { NotificationCompactSnapshot } from "./notification-types.js";
import type { NotificationWindowIntent } from "@mangoo/notification-contract";
import {
  NATIVE_WINDOW_WARMUP_MS,
  createSecondaryWindowRevealState,
  revealSecondaryNativeWindow,
  waitForSecondaryNativeWindowWarmup,
  type SecondaryWindowRevealState
} from "./secondary-window-reveal.js";
import { SecondaryWindowOpeningCoordinator } from "./secondary-window-opening.js";
import { createWindowMaterial } from "./window-material.js";
import {
  createWindowCloseAction,
  isMainWindowCloseAction
} from "./window-close-action.js";
import {
  configurePackagedRuntime,
  mainWindowSkipsTaskbarDuringBootstrap,
  applicationIdentity,
  windowIconPath,
  rendererUrlForSession,
  withDefaultHostStorage
} from "./product-runtime.js";
import {
  createStartupLogEmitter,
  type StartupLogEmitter
} from "./startup-logging.js";

let mainWindow: BrowserWindow | null = null;
let webPreview: WebPreviewHost | null = null;
const oauthReturnFocusEntitlements = new OAuthReturnFocusEntitlements();
const oauthReturnFocusNavigationEpochs = new Map<number, number>();
const oauthReturnFocusTrackedSenders = new Set<number>();
const mediaFocusCoordinator = new MediaFocusCoordinator();
const emitMainStartupReady = createStartupLogEmitter(
  desktopLogger,
  "main",
  "Mangoo desktop ready"
);
const rendererStartupEmitters = new WeakMap<WebContents, StartupLogEmitter>();
type SecondaryWindowRole = "settings" | "plugins" | "notifications";
type SecondaryWindowConfig = {
  title: string;
  route: string;
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
};
type SecondaryWindowPosition = { x: number; y: number };
const secondaryWindows: Record<SecondaryWindowRole, BrowserWindow | null> = {
  settings: null,
  plugins: null,
  notifications: null
};
const secondaryWindowOpenings = new SecondaryWindowOpeningCoordinator<SecondaryWindowRole>();
type SecondaryWindowReadiness = {
  windowId: number;
  revealState: SecondaryWindowRevealState<SecondaryWindowRevealResult | false>;
  nativeWarmupStartedAt: number | null;
  nativeWindowRevealedAt: number | null;
  fallbackTimer: NodeJS.Timeout | null;
};
type SecondaryWindowRevealResult = {
  nativeWarmupStartedAt: number;
  nativeWindowRevealedAt: number;
  fallback: boolean;
};
const secondaryWindowReadiness: Record<SecondaryWindowRole, SecondaryWindowReadiness | null> = {
  settings: null,
  plugins: null,
  notifications: null
};
const pendingSecondaryWindowIntents: Partial<Record<SecondaryWindowRole, NotificationWindowIntent>> = {};
const secondaryWindowPositions: Record<SecondaryWindowRole, SecondaryWindowPosition | null> = {
  settings: null,
  plugins: null,
  notifications: null
};
const SECONDARY_WINDOW_CONFIGS: Record<SecondaryWindowRole, SecondaryWindowConfig> = {
  settings: {
    title: "Mangoo 设置",
    route: "#/settings",
    width: 900,
    height: 640,
    minWidth: 560,
    minHeight: 420
  },
  plugins: {
    title: "Mangoo Plugins",
    route: "#/plugins",
    width: 1040,
    height: 720,
    minWidth: 720,
    minHeight: 500
  },
  notifications: {
    title: "Mangoo 通知中心",
    route: "#/notifications",
    width: 1040,
    height: 720,
    minWidth: 820,
    minHeight: 560
  }
};
let coreProcess: CoreProcessHandle | null = null;
let pendingCoreProcess: CoreProcessHandle | null = null;
let coreSession: CoreSession | null = null;
let coreReadyPromise: Promise<CoreSession> | null = null;
const libraryLoadState = new LibraryLoadState();
let cachedFfmpegAvailable: boolean | null = null;
let persisted = false;
let isQuitting = false;
let mainWindowHiddenToTray = false;
let appTray: Tray | null = null;
let shutdownFinalized = false;
let shutdownPromise: Promise<void> | null = null;
const coreLifecycleQueue = new CoreLifecycleQueue();
let notificationRuntime: NotificationRuntime<NotificationService> | null = null;
let notificationChangeSubscription: (() => void) | null = null;
const processLogSubscriptions = new ProcessLogIpcSubscriptions(
  processLogBuffer,
  NOTIFICATION_IPC_CHANNELS.logsChanged
);
const notificationBroadcastTargets = new NotificationIpcBroadcastTargets<NotificationCompactSnapshot>(
  NOTIFICATION_IPC_CHANNELS.changed
);
const notificationIpcTargetLifecycle = new NotificationIpcTargetLifecycle((targetId) => {
  processLogSubscriptions.clearTarget(targetId);
  notificationBroadcastTargets.clearTarget(targetId);
});
const notificationBroadcastQueue = new LatestValueBroadcastQueue<NotificationCompactSnapshot>(
  broadcastNotificationSnapshot
);
let persistDebounceTimer: NodeJS.Timeout | null = null;
let mainWindowReadyToShow: Promise<void> | null = null;
let shellReadyRevealPromise: Promise<boolean> | null = null;
let shellReadyVisibleWindowId: number | null = null;
let shellReadyFailureFallbackTimer: NodeJS.Timeout | null = null;
let activeWindowDrag: {
  windowId: number;
  pointerOffsetX: number;
  pointerOffsetY: number;
} | null = null;
let launchWindowPlacement: WindowPlacement | null = null;
let launchWindowMaximized = false;
let windowStatePersistenceEnabled = false;
const WINDOW_COMPOSITION_BOOTSTRAP_MARGIN_PX = 96;
const PERSIST_DEBOUNCE_MS = 500;
const SHELL_READY_FAILURE_TIMEOUT_MS = 4000;
const SECONDARY_WINDOW_READY_TIMEOUT_MS = 4000;
const AUTO_CORE_STARTUP_MAX_ATTEMPTS = 3;
const CORE_REUSE_HEALTH_TIMEOUT_MS = 1_000;
const WINDOW_COMPOSITION_REFRESH_DELAYS_MS = [34, 140, 420] as const;
const CHROMIUM_OVERLAY_SCROLLBAR_FEATURES = [
  "OverlayScrollbar",
  "FluentOverlayScrollbar"
].join(",");

app.commandLine.appendSwitch("enable-features", CHROMIUM_OVERLAY_SCROLLBAR_FEATURES);
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
if (process.platform === "win32") {
  app.commandLine.appendSwitch("disable-direct-composition-video-overlays");
}

interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  maximized: boolean;
  secondaryWindows?: Partial<Record<SecondaryWindowRole, SecondaryWindowPosition>>;
}

interface WindowPlacement {
  width: number;
  height: number;
  x: number;
  y: number;
}

const DEFAULT_WINDOW_STATE: WindowState = {
  width: 1440,
  height: 920,
  maximized: false
};

function userDataDir(): string {
  return app.getPath("userData");
}
function coreLogHandlerForSession(session: CoreSession) {
  const emitCoreStartupReady = createStartupLogEmitter(
    desktopLogger,
    "core",
    "Mangoo Core ready"
  );
  return (source: "core", level: Parameters<typeof desktopLogger.log>[1], message: string, metadata?: Readonly<Record<string, unknown>>) => {
    if (level === "info" && message === "Mangoo Core ready" && metadata?.eventKind === "startup_ready") {
      emitCoreStartupReady(metadata);
      return;
    }
    desktopLogger.structured(source, level, message, {
      ...(metadata ?? {})
    });
  };
}
function pushLibraryPhase(phase: DesktopLibraryLoadPhase): void {
  libraryLoadState.publish(phase);
  // Secondary windows share the same Core URL/token. Broadcast restart phases
  // to every renderer so settings/plugin requests do not remain on stale state.
  for (const win of [mainWindow, ...Object.values(secondaryWindows)]) {
    if (win && !win.isDestroyed()) {
      win.webContents.send("mangoo:library-load-phase", phase);
    }
  }
}

function windowForIpcEvent(event: IpcMainInvokeEvent | IpcMainEvent): BrowserWindow | null {
  const window = BrowserWindow.fromWebContents(event.sender);
  return window && !window.isDestroyed() ? window : null;
}

function roleForWebContents(sender: WebContents): DesktopIpcWindowRole | null {
  const window = BrowserWindow.fromWebContents(sender);
  if (!window || window.isDestroyed()) return null;
  if (window === mainWindow) return "main";
  if (imageViewerHost?.ownsWindow(window)) return "image-viewer";
  if (todoNotesHost?.ownsWindow(window)) return "todo-notes";
  for (const role of Object.keys(secondaryWindows) as SecondaryWindowRole[]) {
    if (secondaryWindows[role] === window) return role;
  }
  return null;
}

function requireDesktopIpcAccess(
  event: IpcMainInvokeEvent | IpcMainEvent,
  channel: string
): DesktopIpcWindowRole {
  const role = roleForWebContents(event.sender);
  assertDesktopIpcAccess(role, channel);
  return role;
}

function requireNotificationIpcAccess(
  event: IpcMainInvokeEvent | IpcMainEvent,
  channel: string
): NotificationIpcWindowRole {
  const windowRole = roleForWebContents(event.sender);
  // Host-engine plugin windows have no notification access.
  const role = windowRole === "image-viewer" || windowRole === "todo-notes" ? null : windowRole;
  assertNotificationIpcAccess(role, channel);
  return role;
}

function broadcastNotificationSnapshot(snapshot: NotificationCompactSnapshot): void {
  notificationBroadcastTargets.broadcast(snapshot);
}

function ensureNotificationRuntime(): NotificationRuntime<NotificationService> {
  if (notificationRuntime) return notificationRuntime;
  notificationRuntime = new NotificationRuntime<NotificationService>(async (runtimeSignal) => {
    const service = await createNotificationService({
      openStore: (serviceSignal) =>
        createNotificationStore({
          databasePath: notificationDatabasePath(userDataDir()),
          signal: AbortSignal.any([runtimeSignal, serviceSignal])
        })
    });
    if (runtimeSignal.aborted) {
      await service.close();
      throw new DOMException("Notification runtime closed during startup", "AbortError");
    }
    return service;
  });
  return notificationRuntime;
}

async function ensureNotificationService(): Promise<NotificationService> {
  const service = await ensureNotificationRuntime().start();
  if (!notificationChangeSubscription) {
    notificationChangeSubscription = service.subscribe((snapshot) => {
      notificationBroadcastQueue.publish(snapshot);
    });
  }
  return service;
}

async function detachNotificationServiceForCoreReplacement(): Promise<void> {
  const service = await ensureNotificationService();
  await service.detachLibrary();
}

async function attachNotificationServiceForSession(
  session: CoreSession,
  generation: number,
  signal: AbortSignal
): Promise<void> {
  assertCurrentCoreGeneration(generation, signal);
  const service = await ensureNotificationService();
  assertCurrentCoreGeneration(generation, signal);
  if (coreSession !== session) {
    throw new LifecycleCancelledError("Core session changed before notification attach");
  }
  const active = await activeHostLibrary(session, signal);
  assertCurrentCoreGeneration(generation, signal);
  if (active) await service.attachLibrary(active, session);
  else await service.detachLibrary();
  assertCurrentCoreGeneration(generation, signal);
}

function refreshActiveLibraryNotifications(session: CoreSession): Promise<void> {
  // A hot switch keeps the same Host session. Resolve its current Library inside
  // the lifecycle queue so a delayed lookup cannot overwrite a later switch.
  return coreLifecycleQueue.enqueue((signal) =>
    attachNotificationServiceForSession(session, coreLifecycleQueue.currentGeneration, signal)
  );
}

async function quiesceNotificationRuntime(): Promise<void> {
  const runtime = notificationRuntime;
  if (!runtime) return;
  try {
    await withShutdownTimeout(runtime.detachLibrary(), 2_000);
  } catch (error) {
    desktopLogger.warn("main", "[mangoo] notification quiesce skipped during shutdown:", error);
  }
}

function withShutdownTimeout<T>(task: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    task,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function closeNotificationRuntime(): Promise<void> {
  const runtime = notificationRuntime;
  notificationRuntime = null;
  notificationChangeSubscription?.();
  notificationChangeSubscription = null;
  notificationBroadcastQueue.close();
  notificationIpcTargetLifecycle.clear();
  notificationBroadcastTargets.clear();
  processLogSubscriptions.clear();
  await runtime?.close();
}

async function restoreNotificationsAfterFailedCoreStop(
  session: CoreSession | null,
  generation: number
): Promise<void> {
  if (
    !session ||
    coreLifecycleQueue.currentGeneration !== generation ||
    coreSession !== session
  ) {
    return;
  }
  const service = await ensureNotificationService();
  if (
    coreLifecycleQueue.currentGeneration !== generation ||
    coreSession !== session
  ) {
    await service.detachLibrary();
    return;
  }
  const active = await activeHostLibrary(session);
  if (!active) return;
  await service.attachLibrary(active, session);
  if (
    coreLifecycleQueue.currentGeneration !== generation ||
    coreSession !== session
  ) {
    await service.detachLibrary();
  }
}

async function activeHostLibrary(
  session: CoreSession,
  signal?: AbortSignal
): Promise<{ id: string; name: string } | null> {
  const response = await fetch(`${session.baseUrl}/libraries/active`, {
    headers: { "x-mangoo-session": session.sessionToken },
    signal
  });
  if (!response.ok) throw new Error(`Core active Library lookup failed: ${response.status}`);
  const body = await response.json() as {
    library?: { libraryUuid?: string; name?: string } | null;
  };
  const library = body.library;
  return library?.libraryUuid && library.name
    ? { id: library.libraryUuid, name: library.name }
    : null;
}

function beginOAuthReturnFocusAttempt(sender: WebContents): number {
  if (!oauthReturnFocusTrackedSenders.has(sender.id)) {
    oauthReturnFocusTrackedSenders.add(sender.id);
    oauthReturnFocusNavigationEpochs.set(sender.id, 0);
    sender.on("did-start-navigation", (_event, _url, _isInPlace, isMainFrame) => {
      if (!isMainFrame) return;
      oauthReturnFocusNavigationEpochs.set(
        sender.id,
        (oauthReturnFocusNavigationEpochs.get(sender.id) ?? 0) + 1
      );
      oauthReturnFocusEntitlements.revoke(sender.id);
    });
    sender.once("destroyed", () => {
      oauthReturnFocusEntitlements.revoke(sender.id);
      oauthReturnFocusNavigationEpochs.delete(sender.id);
      oauthReturnFocusTrackedSenders.delete(sender.id);
    });
  }
  const attemptEpoch = (oauthReturnFocusNavigationEpochs.get(sender.id) ?? 0) + 1;
  oauthReturnFocusNavigationEpochs.set(sender.id, attemptEpoch);
  oauthReturnFocusEntitlements.revoke(sender.id);
  return attemptEpoch;
}

async function registeredNotificationLibrary(libraryId: string): Promise<{ id: string; name: string }> {
  const session = coreSession ?? await ensureCoreReady();
  const active = await activeHostLibrary(session);
  if (!active || active.id !== libraryId) throw new Error("notification library is not active");
  return active;
}

function formatProcessLogExport(
  lines: ReturnType<typeof processLogBuffer.snapshot>
): string {
  return lines
    .map((line) => {
      let metadata = "";
      if (line.metadata) {
        try {
          metadata = ` ${JSON.stringify(line.metadata)}`;
        } catch {
          metadata = " [metadata unavailable]";
        }
      }
      return `${new Date(line.timestamp).toISOString()} #${line.sequence} [${line.source}/${line.level}] ${line.message}${metadata}`;
    })
    .join("\r\n");
}


ipcMain.handle("mangoo:pick-folder", async (event, rawRequest?: unknown) => {
  requireDesktopIpcAccess(event, "mangoo:pick-folder");
  const request = rawRequest === undefined ? null : parseFolderPickerRequest(rawRequest);
  if (rawRequest !== undefined && !request) {
    throw new Error("Invalid folder picker request");
  }
  const owner = windowForIpcEvent(event) ?? mainWindow;
  return showFolderPicker(dialog.showOpenDialog.bind(dialog), owner, request);
});

ipcMain.handle("mangoo:choose-catalog", async (event) => {
  requireDesktopIpcAccess(event, "mangoo:choose-catalog");
  const owner = windowForIpcEvent(event) ?? mainWindow;
  const options: Electron.OpenDialogOptions = {
    title: "选择资源库中的 catalog.sqlite",
    properties: ["openFile"],
    filters: [{ name: "Mangoo 资源库数据库", extensions: ["sqlite"] }]
  };
  const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
  return result.canceled ? null : result.filePaths[0] ?? null;
});

ipcMain.handle("mangoo:diagnostics", async (event) => {
  requireDesktopIpcAccess(event, "mangoo:diagnostics");
  const session = coreSession;
  return {
    ffmpegAvailable: await detectFfmpeg(),
    dbPath: null,
    pluginsDir: session ? resolvePluginsDir() : null
  };
});

ipcMain.handle("mangoo:window-minimize", (event) => {
  requireDesktopIpcAccess(event, "mangoo:window-minimize");
  windowForIpcEvent(event)?.minimize();
});

ipcMain.handle("mangoo:window-maximize", (event) => {
  requireDesktopIpcAccess(event, "mangoo:window-maximize");
  const window = windowForIpcEvent(event);
  if (!window) return false;
  if (window.isMaximized()) {
    window.unmaximize();
    return false;
  }
  window.maximize();
  return true;
});

ipcMain.handle("mangoo:window-close", (event) => {
  requireDesktopIpcAccess(event, "mangoo:window-close");
  windowForIpcEvent(event)?.close();
});

ipcMain.handle("mangoo:window-is-maximized", (event) => {
  requireDesktopIpcAccess(event, "mangoo:window-is-maximized");
  return windowForIpcEvent(event)?.isMaximized() ?? false;
});

ipcMain.handle("mangoo:window-is-fullscreen", (event) => {
  requireDesktopIpcAccess(event, "mangoo:window-is-fullscreen");
  return windowForIpcEvent(event)?.isFullScreen() ?? false;
});

ipcMain.handle("mangoo:window-set-fullscreen", async (event, fullscreen?: boolean) => {
  requireDesktopIpcAccess(event, "mangoo:window-set-fullscreen");
  const window = windowForIpcEvent(event);
  if (!window || window.isDestroyed()) return false;
  const target = typeof fullscreen === "boolean" ? fullscreen : !window.isFullScreen();
  if (window.isFullScreen() === target) {
    return target;
  }
  infiniteDesktop?.returnToCanvas();
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (target) {
        window.removeListener("enter-full-screen", finish);
      } else {
        window.removeListener("leave-full-screen", finish);
      }
      window.removeListener("closed", finish);
      resolve();
    };
    const timer = setTimeout(finish, 900);
    if (target) {
      window.once("enter-full-screen", finish);
    } else {
      window.once("leave-full-screen", finish);
    }
    window.once("closed", finish);
    window.setFullScreen(target);
  });
  return !window.isDestroyed() && window.isFullScreen();
});

ipcMain.handle("mangoo:window-get-bounds", (event) => {
  requireDesktopIpcAccess(event, "mangoo:window-get-bounds");
  const bounds = windowForIpcEvent(event)?.getBounds();
  if (!bounds) {
    return null;
  }
  return bounds;
});

ipcMain.handle("mangoo:window-set-position", (event, x: number, y: number) => {
  requireDesktopIpcAccess(event, "mangoo:window-set-position");
  const window = windowForIpcEvent(event);
  if (!window) return false;
  window.setPosition(Math.round(x), Math.round(y));
  return true;
});

ipcMain.handle(
  "mangoo:window-begin-drag",
  (
    event,
    payload: { clientX: number; screenX: number; screenY: number; titlebarOffsetY: number; viewportWidth: number }
  ) => {
    requireDesktopIpcAccess(event, "mangoo:window-begin-drag");
    const window = windowForIpcEvent(event);
    if (!window) return null;

    const cursor = screen.getCursorScreenPoint();
    if (window.isMaximized()) {
      const restored = window.getNormalBounds();
      const pointerRatioX = clampNumber(payload.clientX / Math.max(payload.viewportWidth, 1), 0, 1);
      const targetX = Math.round(cursor.x - restored.width * pointerRatioX);
      const targetY = Math.round(cursor.y - Math.max(0, payload.titlebarOffsetY));
      window.unmaximize();
      window.setBounds({
        x: targetX,
        y: targetY,
        width: restored.width,
        height: restored.height
      });
      refreshWindowComposition(window);
      activeWindowDrag = {
        windowId: window.id,
        pointerOffsetX: cursor.x - targetX,
        pointerOffsetY: cursor.y - targetY
      };
      return {
        x: targetX,
        y: targetY,
        width: restored.width,
        height: restored.height,
        restoredFromMaximized: true
      };
    }

    const bounds = window.getBounds();
    activeWindowDrag = {
      windowId: window.id,
      pointerOffsetX: cursor.x - bounds.x,
      pointerOffsetY: cursor.y - bounds.y
    };
    return {
      ...bounds,
      restoredFromMaximized: false
    };
  }
);

ipcMain.handle("mangoo:window-drag-move", (event) => {
  requireDesktopIpcAccess(event, "mangoo:window-drag-move");
  const window = windowForIpcEvent(event);
  if (!window || !activeWindowDrag || activeWindowDrag.windowId !== window.id) return false;
  const cursor = screen.getCursorScreenPoint();
  window.setPosition(
    Math.round(cursor.x - activeWindowDrag.pointerOffsetX),
    Math.round(cursor.y - activeWindowDrag.pointerOffsetY)
  );
  return true;
});

ipcMain.handle("mangoo:window-end-drag", (event) => {
  requireDesktopIpcAccess(event, "mangoo:window-end-drag");
  const window = windowForIpcEvent(event);
  if (!window || activeWindowDrag?.windowId !== window.id) return false;
  activeWindowDrag = null;
  return true;
});

ipcMain.handle("mangoo:web-preview", (event, request: unknown) => {
  requireDesktopIpcAccess(event, "mangoo:web-preview");
  if (event.senderFrame !== event.sender.mainFrame) return false;
  return webPreview?.handle(request) ?? false;
});

ipcMain.handle("mangoo:web-preview-cover", (event, id: unknown) => {
  requireDesktopIpcAccess(event, "mangoo:web-preview-cover");
  if (event.senderFrame !== event.sender.mainFrame) return null;
  return webPreview?.capture(id) ?? null;
});

ipcMain.handle("mangoo:shell-reveal-path", async (event, targetPath: string) => {
  requireDesktopIpcAccess(event, "mangoo:shell-reveal-path");
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
    return false;
  }
  const location = path.normalize(targetPath);
  if (!path.isAbsolute(location) || !await fsp.stat(location).catch(() => null)) return false;
  shell.showItemInFolder(location);
  return true;
});

ipcMain.handle("mangoo:shell-open-path", async (event, targetPath: string) => {
  requireDesktopIpcAccess(event, "mangoo:shell-open-path");
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
    return false;
  }
  const location = path.normalize(targetPath);
  if (!path.isAbsolute(location)) return false;
  const error = await shell.openPath(location);
  return error.length === 0;
});

ipcMain.handle("mangoo:shell-open-external-url", async (event, rawUrl: unknown) => {
  requireDesktopIpcAccess(event, "mangoo:shell-open-external-url");
  const safeUrl = parseSafeExternalHttpUrl(rawUrl);
  if (!safeUrl) return false;
  try {
    await shell.openExternal(safeUrl);
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle("mangoo:shell-start-drag", async (event, input: unknown) => {
  requireDesktopIpcAccess(event, "mangoo:shell-start-drag");
  if (event.senderFrame !== event.sender.mainFrame) return false;
  const parsed = parseFileDragRequest(input);
  if (!parsed) return false;
  const validPaths = await resolveExistingDragFiles(parsed.paths);
  if (validPaths.length === 0) return false;

  let icon = parsed.iconDataUrl ? nativeImage.createFromDataURL(parsed.iconDataUrl) : nativeImage.createEmpty();
  if (!icon.isEmpty()) {
    const size = icon.getSize();
    if (size.width > 96 || size.height > 96) {
      icon = icon.resize(size.width >= size.height ? { width: 96 } : { height: 96 });
    }
  }
  if (icon.isEmpty()) {
    icon = nativeImage.createFromBuffer(buildFallbackDragIconPng());
  }
  if (event.sender.isDestroyed()) return false;
  try {
    event.sender.startDrag({
      file: validPaths[0]!,
      files: validPaths,
      icon
    });
    return true;
  } catch (error) {
    desktopLogger.warn("main", "startDrag failed", {
      error: error instanceof Error ? error.message : String(error),
      count: validPaths.length
    });
    return false;
  }
});

ipcMain.handle("mangoo:clipboard-write-text", async (event, text: string) => {
  requireDesktopIpcAccess(event, "mangoo:clipboard-write-text");
  if (typeof text !== "string") {
    return false;
  }
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle("mangoo:shell-ready", async (event) => {
  requireDesktopIpcAccess(event, "mangoo:shell-ready");
  const window = mainWindow;
  if (!window || window.isDestroyed()) {
    return false;
  }
  if (shellReadyVisibleWindowId === window.id) {
    return true;
  }
  if (shellReadyRevealPromise) {
    return shellReadyRevealPromise;
  }

  clearShellReadyFailureFallback();
  const revealPromise = revealMainWindowForShellReady(window);
  shellReadyRevealPromise = revealPromise;
  try {
    return await revealPromise;
  } finally {
    if (shellReadyRevealPromise === revealPromise) {
      shellReadyRevealPromise = null;
    }
  }
});

ipcMain.handle("mangoo:get-main-window-close-action", (event) => {
  requireDesktopIpcAccess(event, "mangoo:get-main-window-close-action");
  return windowCloseAction.action;
});

ipcMain.handle("mangoo:set-main-window-close-action", (event, action: unknown) => {
  requireDesktopIpcAccess(event, "mangoo:set-main-window-close-action");
  if (!isMainWindowCloseAction(action)) throw new TypeError("Expected a valid main window close action");
  windowCloseAction.setAction(action);
  syncApplicationTray();
});

ipcMain.handle("mangoo:get-keep-acrylic-when-inactive", (event) => {
  requireDesktopIpcAccess(event, "mangoo:get-keep-acrylic-when-inactive");
  return windowMaterial.keepAcrylicWhenInactive;
});

ipcMain.handle("mangoo:set-keep-acrylic-when-inactive", (event, enabled: unknown) => {
  requireDesktopIpcAccess(event, "mangoo:set-keep-acrylic-when-inactive");
  if (typeof enabled !== "boolean") throw new TypeError("Expected a boolean window material preference");
  windowMaterial.setKeepAcrylicWhenInactive(enabled);
  infiniteDesktop?.setKeepAcrylicWhenInactive(enabled);
});

ipcMain.handle("mangoo:open-settings-window", async (event) => {
  requireDesktopIpcAccess(event, "mangoo:open-settings-window");
  await openSecondaryWindow("settings");
  return true;
});

ipcMain.handle("mangoo:close-settings-window", (event) => {
  requireDesktopIpcAccess(event, "mangoo:close-settings-window");
  closeSecondaryWindow("settings");
  return true;
});

ipcMain.handle("mangoo:open-plugins-window", async (event) => {
  requireDesktopIpcAccess(event, "mangoo:open-plugins-window");
  await openSecondaryWindow("plugins");
  return true;
});

ipcMain.handle("mangoo:close-plugins-window", (event) => {
  requireDesktopIpcAccess(event, "mangoo:close-plugins-window");
  closeSecondaryWindow("plugins");
  return true;
});

ipcMain.handle(NOTIFICATION_IPC_CHANNELS.openWindow, async (event, input: unknown) => {
  requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.openWindow);
  const intent = input == null ? null : parseNotificationWindowIntent(input);
  await openSecondaryWindow("notifications");
  const window = secondaryWindows.notifications;
  if (intent && window && !window.isDestroyed()) {
    const readiness = secondaryWindowReadiness.notifications;
    if (readiness?.windowId === window.id && !readiness.revealState.settled) {
      pendingSecondaryWindowIntents.notifications = intent;
    } else {
      window.webContents.send(NOTIFICATION_IPC_CHANNELS.windowIntent, intent);
    }
  }
  return true;
});

ipcMain.handle(NOTIFICATION_IPC_CHANNELS.closeWindow, (event) => {
  requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.closeWindow);
  closeSecondaryWindow("notifications");
  return true;
});

ipcMain.handle(NOTIFICATION_IPC_CHANNELS.focusMedia, async (event, input: unknown) => {
  requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.focusMedia);
  const request = parseMediaFocusRequest(input);
  const window = mainWindow;
  if (!window || window.isDestroyed()) return false;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  return mediaFocusCoordinator.request(
    request,
    (command) => {
      if (window.isDestroyed()) throw new Error("main window closed before media focus delivery");
      window.webContents.send(NOTIFICATION_IPC_CHANNELS.focusMediaRequested, command);
    },
    (cancellation) => {
      if (!window.isDestroyed()) {
        window.webContents.send(NOTIFICATION_IPC_CHANNELS.focusMediaCancelled, cancellation);
      }
    }
  );
});

ipcMain.handle(NOTIFICATION_IPC_CHANNELS.focusMediaCompleted, (event, input: unknown) => {
  requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.focusMediaCompleted);
  return mediaFocusCoordinator.complete(parseMediaFocusCompletion(input));
});

ipcMain.handle(NOTIFICATION_IPC_CHANNELS.focusMediaStage, (event, input: unknown) => {
  requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.focusMediaStage);
  return mediaFocusCoordinator.updateStage(parseMediaFocusStageUpdate(input));
});

ipcMain.handle(NOTIFICATION_IPC_CHANNELS.compact, async (event) => {
  requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.compact);
  notificationBroadcastTargets.register(event.sender);
  const service = await ensureNotificationService();
  return service.compactSnapshot();
});

ipcMain.handle(NOTIFICATION_IPC_CHANNELS.historyFacets, async (event) => {
  requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.historyFacets);
  const facets = await (await ensureNotificationService()).historyFacets();
  return {
    libraries: facets.libraries,
    kinds: facets.kinds
  };
});

ipcMain.handle(NOTIFICATION_IPC_CHANNELS.history, async (event, input: unknown) => {
  requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.history);
  return (await ensureNotificationService()).history(parseNotificationHistoryQuery(input));
});

ipcMain.handle(
  NOTIFICATION_IPC_CHANNELS.cancel,
  async (event, libraryId: unknown, operationId: unknown) => {
    requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.cancel);
    const action = parseNotificationAction(libraryId, operationId);
    return (await ensureNotificationService()).cancelOperation(
      action.libraryId,
      action.operationId
    );
  }
);

ipcMain.handle(
  NOTIFICATION_IPC_CHANNELS.retry,
  async (event, libraryId: unknown, operationId: unknown) => {
    requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.retry);
    const action = parseNotificationAction(libraryId, operationId);
    return (await ensureNotificationService()).retryOperation(
      action.libraryId,
      action.operationId
    );
  }
);

ipcMain.handle(NOTIFICATION_IPC_CHANNELS.dismissManagedRoot, async (event, input: unknown) => {
  requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.dismissManagedRoot);
  const target = parseManagedRootNotificationTarget(input);
  return (await ensureNotificationService()).dismissManagedRoot(target.libraryId, target.operationId, target.rootUuid, target.inventoryRevision);
});

ipcMain.handle("mangoo:notification-plugin-entries", async (event) => {
  requireDesktopIpcAccess(event, "mangoo:notification-plugin-entries");
  const session = coreSession ?? await ensureCoreReady();
  const client = createCoreClient({ baseUrl: session.baseUrl, sessionToken: session.sessionToken });
  const plugins = await client.listPlugins();
  requireDesktopIpcAccess(event, "mangoo:notification-plugin-entries");
  if (coreSession !== session) return [];
  return notificationPluginEntries(plugins.items);
});

ipcMain.handle("mangoo:open-notification-plugin-view", async (event, input: unknown) => {
  requireDesktopIpcAccess(event, "mangoo:open-notification-plugin-view");
  const session = coreSession ?? await ensureCoreReady();
  const client = createCoreClient({ baseUrl: session.baseUrl, sessionToken: session.sessionToken });
  const intent = await resolveNotificationPluginIntent(input, client);
  await openSecondaryWindow("plugins");
  const current = await resolveNotificationPluginIntent(input, client);
  requireDesktopIpcAccess(event, "mangoo:open-notification-plugin-view");
  if (coreSession !== session || current.lifecycleEpoch !== intent.lifecycleEpoch || current.contextRevision !== intent.contextRevision) throw new Error("Plugin notification context changed");
  const window = secondaryWindows.plugins;
  if (!window || window.isDestroyed()) return false;
  window.webContents.send("mangoo:plugin-view-intent", intent);
  return true;
});

ipcMain.handle(NOTIFICATION_IPC_CHANNELS.reviewManagedRoot, async (event, input: unknown) => {
  requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.reviewManagedRoot);
  const target = parseManagedRootNotificationTarget(input);
  const service = await ensureNotificationService();
  const validation = await service.validateManagedRootTarget(
    target.libraryId,
    target.operationId,
    target.rootUuid,
    target.inventoryRevision
  );
  if (!validation.ok) return validation;
  const session = coreSession ?? await ensureCoreReady();
  const activeResponse = await fetch(`${session.baseUrl}/libraries/active`, {
    headers: { "x-mangoo-session": session.sessionToken }
  });
  if (!activeResponse.ok) return { ok: false, message: "Unable to read the active Library" };
  const active = await activeResponse.json() as {
    library?: { libraryUuid?: string | null } | null;
    contextRevision?: number;
  };
  if (active.library?.libraryUuid !== target.libraryId) {
    if (!Number.isSafeInteger(active.contextRevision) || (active.contextRevision ?? -1) < 0) {
      return { ok: false, message: "The active Library context is unavailable" };
    }
    const response = await fetch(
      `${session.baseUrl}/libraries/${encodeURIComponent(target.libraryId)}/activate`,
      {
        method: "POST",
        headers: {
          "x-mangoo-session": session.sessionToken,
          "x-mangoo-context-revision": String(active.contextRevision)
        }
      }
    );
    if (!response.ok) return { ok: false, message: "The Library is no longer available" };
    await refreshActiveLibraryNotifications(session);
    const activated = await activeHostLibrary(session);
    if (!activated || activated.id !== target.libraryId) {
      return { ok: false, message: "The Library could not be activated" };
    }
  }
  const rootResponse = await fetch(
    `${session.baseUrl}/libraries/${encodeURIComponent(target.libraryId)}/sync-folders/${encodeURIComponent(target.rootUuid)}`,
    { headers: { "x-mangoo-session": session.sessionToken } }
  );
  if (!rootResponse.ok) return { ok: false, message: "The synchronized folder is no longer available" };
  // Historical Core notifications have no plugin/view identifier. Preserve
  // their target validation, but route to the generic plugin manager rather
  // than resurrecting a built-in synchronized-folder settings page.
  await openSecondaryWindow("plugins");
  const window = secondaryWindows.plugins;
  if (!window || window.isDestroyed()) {
    return { ok: false, message: "Plugins could not be opened" };
  }
  return { ok: true, message: null };
});

ipcMain.handle(NOTIFICATION_IPC_CHANNELS.reportError, async (event, input: unknown) => {
  requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.reportError);
  const report = parseRendererErrorReport(input);
  const library = await registeredNotificationLibrary(report.libraryId);
  await (await ensureNotificationService()).reportRendererError({
    ...report,
    libraryName: library.name
  });
  return true;
});

ipcMain.handle(NOTIFICATION_IPC_CHANNELS.thumbnailSummary, async (event, input: unknown) => {
  requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.thumbnailSummary);
  const summary = parseThumbnailCacheSummary(input);
  const library = await registeredNotificationLibrary(summary.libraryId);
  await (await ensureNotificationService()).publishThumbnailSummary({
    ...summary,
    libraryName: library.name
  });
  return true;
});

ipcMain.handle(NOTIFICATION_IPC_CHANNELS.logsPage, (event, input: unknown) => {
  requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.logsPage);
  return processLogBuffer.page(parseProcessLogFilter(input));
});

ipcMain.handle(NOTIFICATION_IPC_CHANNELS.logsExport, async (event, input: unknown) => {
  requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.logsExport);
  const { limit: _limit, ...filter } = parseProcessLogFilter(input);
  const lines = processLogBuffer.snapshot(filter);
  const owner = windowForIpcEvent(event);
  const defaultPath = path.join(
    app.getPath("documents"),
    `mangoo-process-logs-${new Date().toISOString().replaceAll(":", "-")}.txt`
  );
  const options = {
    defaultPath,
    filters: [{ name: "Text", extensions: ["txt"] }]
  };
  const result = owner
    ? await dialog.showSaveDialog(owner, options)
    : await dialog.showSaveDialog(options);
  if (result.canceled || !result.filePath) {
    return { saved: false, canceled: true, filePath: null, lineCount: 0, error: null };
  }
  try {
    await fsp.writeFile(result.filePath, formatProcessLogExport(lines), "utf8");
    return {
      saved: true,
      canceled: false,
      filePath: result.filePath,
      lineCount: lines.length,
      error: null
    };
  } catch (error) {
    return {
      saved: false,
      canceled: false,
      filePath: result.filePath,
      lineCount: 0,
      error: error instanceof Error ? error.message : String(error)
    };
  }
});

ipcMain.handle(NOTIFICATION_IPC_CHANNELS.logsSubscribe, (event, input: unknown) => {
  requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.logsSubscribe);
  return processLogSubscriptions.snapshotAndSubscribe(
    event.sender,
    parseProcessLogFilter(input)
  );
});

ipcMain.on(NOTIFICATION_IPC_CHANNELS.logsUnsubscribe, (event, subscriptionId: unknown) => {
  try {
    requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.logsUnsubscribe);
    processLogSubscriptions.unsubscribe(
      event.sender.id,
      parseProcessLogSubscriptionId(subscriptionId)
    );
  } catch {
    // Fire-and-forget unsubscribe is intentionally silent for stale windows.
  }
});

ipcMain.handle(NOTIFICATION_IPC_CHANNELS.logsClear, (event) => {
  requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.logsClear);
  processLogBuffer.clear();
  return true;
});

ipcMain.on(NOTIFICATION_IPC_CHANNELS.rendererLogs, (event, input: unknown) => {
  try {
    requireNotificationIpcAccess(event, NOTIFICATION_IPC_CHANNELS.rendererLogs);
    for (const entry of parseRendererLogEntries(input)) {
      if (
        entry.level === "info" &&
        entry.message === "Mangoo renderer ready" &&
        entry.metadata?.eventKind === "startup_ready"
      ) {
        let emitStartupReady = rendererStartupEmitters.get(event.sender);
        if (!emitStartupReady) {
          emitStartupReady = createStartupLogEmitter(
            desktopLogger,
            "renderer",
            "Mangoo renderer ready"
          );
          rendererStartupEmitters.set(event.sender, emitStartupReady);
        }
        emitStartupReady(entry.metadata);
        continue;
      }
      if (entry.metadata) {
        desktopLogger.structured("renderer", entry.level, entry.message, entry.metadata);
      } else {
        desktopLogger.log("renderer", entry.level, entry.message);
      }
    }
  } catch (error) {
    desktopLogger.warn("main", "[mangoo] rejected renderer log batch:", error);
  }
});

ipcMain.handle("mangoo:secondary-window-ready", async (event, role: unknown) => {
  if (!isSecondaryWindowRole(role)) return false;
  const window = windowForIpcEvent(event);
  if (!window || secondaryWindows[role] !== window) return false;
  const readiness = secondaryWindowReadiness[role];
  if (!readiness || readiness.windowId !== window.id) return false;
  readiness.revealState.rendererReady = true;
  const pendingIntent = pendingSecondaryWindowIntents[role];
  if (pendingIntent) {
    delete pendingSecondaryWindowIntents[role];
    window.webContents.send(NOTIFICATION_IPC_CHANNELS.windowIntent, pendingIntent);
  }
  revealSecondaryWindowWhenReady(role, window);
  return readiness.revealState.result;
});

ipcMain.handle("mangoo:visual-capture-page", async (event) => {
  const window = windowForIpcEvent(event);
  if (!isVisualHarnessEnabled() || !window) {
    return null;
  }
  if (window.isMinimized()) {
    window.restore();
  }
  window.show();
  window.focus();
  await new Promise((resolve) => setTimeout(resolve, 120));

  const bounds = window.getContentBounds();
  const image = await window.webContents.capturePage({
    x: 0,
    y: 0,
    width: Math.max(1, bounds.width),
    height: Math.max(1, bounds.height)
  });
  if (image.isEmpty()) {
    return null;
  }
  return image.toPNG().toString("base64");
});

ipcMain.handle("mangoo:get-library-load-phase", (event) => {
  requireDesktopIpcAccess(event, "mangoo:get-library-load-phase");
  return libraryLoadState.snapshot();
});
ipcMain.handle("mangoo:library-context-settled", async (event) => {
  requireDesktopIpcAccess(event, "mangoo:library-context-settled");
  const session = coreSession ?? await ensureCoreReady();
  await refreshActiveLibraryNotifications(session);
});
ipcMain.handle("mangoo:retry-library-load", async (event) => {
  requireDesktopIpcAccess(event, "mangoo:retry-library-load");
  try {
    const recoveredSession = await ensureCoreReady();
    await coreLifecycleQueue.enqueue(async (signal) => {
      const currentSession = await currentHealthyCoreSession(signal);
      if (!currentSession || currentSession !== recoveredSession) {
        throw new LifecycleCancelledError(
          "Core session changed before library recovery completed"
        );
      }
      const generation = coreLifecycleQueue.currentGeneration;
      await attachNotificationServiceForSession(currentSession, generation, signal);
    });
    pushLibraryPhase("loading-media");
    return { ok: true };
  } catch (error) {
    const message = `Library retry failed: ${String(error)}`;
    desktopLogger.error("main", "[mangoo] library retry failed:", error);
    pushLibraryPhase({ kind: "error", message });
    return { ok: false, error: message };
  }
});

ipcMain.handle("mangoo:resolve-library-creation-paths", (event, input: ResolveLibraryCreationPathsRequest) => {
  requireDesktopIpcAccess(event, "mangoo:resolve-library-creation-paths");
  return resolveLibraryCreationPaths(app.getPath("documents"), input);
});

ipcMain.handle("mangoo:pick-new-library-path", async (event, defaultName?: string) => {
  requireDesktopIpcAccess(event, "mangoo:pick-new-library-path");
  const safeName = (defaultName ?? "Library")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .replace(/[. ]+$/g, "")
    .trim() || "Library";
  // Documents may be redirected into OneDrive by Known Folder Move. Keep the
  // managed-library default outside that implicit sync root; Core still owns
  // the authoritative cloud-root/reparse validation at preflight and commit.
  const suggestedRoot = path.join(app.getPath("home"), "Mangoo Libraries", safeName);
  const options = {
    title: "Choose an empty folder for this Mangoo library",
    defaultPath: suggestedRoot,
    properties: ["openDirectory", "createDirectory"] as ("openDirectory" | "createDirectory")[]
  };
  const owner = windowForIpcEvent(event) ?? mainWindow;
  const result = owner
    ? await dialog.showOpenDialog(owner, options)
    : await dialog.showOpenDialog(options);
  return result.canceled ? null : (result.filePaths[0] ?? null);
});

ipcMain.handle("mangoo:open-plugin-external-link", async (event, input: unknown) => {
  requireDesktopIpcAccess(event, "mangoo:open-plugin-external-link");
  const request = parsePluginExternalLinkInput(input);
  if (!request) return { ok: false, error: "external_browser_rejected" } as const;
  const originatingWindow = windowForIpcEvent(event);
  if (!originatingWindow) {
    return { ok: false, error: "external_browser_open_failed" } as const;
  }
  const session = coreSession ?? await ensureCoreReady();
  const client = createCoreClient({ baseUrl: session.baseUrl, sessionToken: session.sessionToken });
  const attemptEpoch = request.kind === "authorization" ? beginOAuthReturnFocusAttempt(event.sender) : null;
  const isCurrent = () => coreSession === session
    && !event.sender.isDestroyed() && !originatingWindow.isDestroyed()
    && (attemptEpoch === null || oauthReturnFocusNavigationEpochs.get(event.sender.id) === attemptEpoch);
  return openPluginExternalLink(
    request,
    client.resolvePluginExternalLink,
    (url) => shell.openExternal(url),
    {
      allowLoopback: !app.isPackaged && process.env.MANGOO_PLUGIN_ALLOW_LOOPBACK_AUTH === "1",
      isCurrent,
      onAuthorizationOpened: () => oauthReturnFocusEntitlements.grant(event.sender.id),
    }
  );
});

ipcMain.handle("mangoo:request-oauth-return-focus", (event) => {
  requireDesktopIpcAccess(event, "mangoo:request-oauth-return-focus");
  if (!oauthReturnFocusEntitlements.consume(event.sender.id)) return false;
  const originatingWindow = windowForIpcEvent(event);
  if (!originatingWindow) return false;
  return restoreOAuthReturnFocus(originatingWindow);
});

async function createWindow(): Promise<void> {
  const session = await ensureCoreReady();
  const state = await loadWindowState();
  restoreSecondaryWindowPositions(state.secondaryWindows);
  const placement = resolveVisibleWindowPlacement(clampWindowPlacement(state));
  const bootstrapPlacement = compositionBootstrapPlacement(placement);
  const runId = visualHarnessRunId();
  launchWindowPlacement = placement;
  launchWindowMaximized = state.maximized;
  windowStatePersistenceEnabled = false;
  const windowIcon = windowIconPath(app.isPackaged, process.resourcesPath);

  mainWindow = new BrowserWindow({
    title: runId ? `Mangoo ${runId}` : "Mangoo",
    width: placement.width,
    height: placement.height,
    x: bootstrapPlacement.x,
    y: bootstrapPlacement.y,
    minWidth: 560,
    minHeight: 420,
    backgroundMaterial: "acrylic",
    transparent: false,
    backgroundColor: "#00000000",
    roundedCorners: true,
    ...(windowIcon ? { icon: windowIcon } : {}),
    show: true,
    frame: false,
    skipTaskbar: mainWindowSkipsTaskbarDuringBootstrap(app.isPackaged),
    webPreferences: {
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: [
        `--mangoo-core-url=${session.baseUrl}`,
        `--mangoo-session-token=${session.sessionToken}`,
        `--mangoo-window=main`,
        ...(infiniteDesktop?.enabled ? ["--mangoo-workspace-windows=1"] : []),
        ...(isVisualHarnessEnabled() ? ["--mangoo-visual-harness=1"] : [])
      ]
    }
  });
  const window = mainWindow;
  const preview = new WebPreviewHost(window, session.baseUrl);
  webPreview = preview;
  window.webContents.on("render-process-gone", () => preview.close());
  window.webContents.on("did-start-navigation", (_event, _url, inPlace, isMainFrame) => {
    if (!inPlace && isMainFrame) preview.close();
  });
  window.on("closed", () => {
    preview.close();
    if (webPreview === preview) webPreview = null;
  });
  window.webContents.on("will-frame-navigate", (event) => {
    // Notebook pages may run their own inline scripts in an opaque iframe.
    // Keep user-authored documents inside the local preview on navigation.
    const fromLocalPreview = event.frame?.url.startsWith("about:srcdoc") ||
      event.frame?.name === "mangoo-notebook-preview";
    if (!event.isMainFrame && fromLocalPreview && event.url !== "about:srcdoc" && event.url !== "about:blank") {
      event.preventDefault();
    }
  });
  installVisualFixtureLifecycle(window);
  const releaseIpcTargetLifecycle = notificationIpcTargetLifecycle.track(window.webContents);
  applyWindowMaterial(window);
  shellReadyVisibleWindowId = null;
  shellReadyRevealPromise = null;
  clearShellReadyFailureFallback();
  mainWindowReadyToShow = new Promise<void>((resolve) => {
    window.once("ready-to-show", () => {
      void (async () => {
        await prepareWindowCompositionForReveal(window);
        armShellReadyFailureFallback(window);
        resolve();
      })();
    });
  });

  window.webContents.on(
    "did-fail-load",
    (_event, errorCode, _errorDescription, _validatedUrl, isMainFrame) => {
      if (!isMainFrame) return;
      desktopLogger.error("renderer", "Main renderer failed to load", { errorCode });
      mediaFocusCoordinator.failAll();
      void revealMainWindowForLaunchFailure(window, `did-fail-load:${errorCode}`);
    }
  );
  window.webContents.on("render-process-gone", (_event, details) => {
    infiniteDesktop?.invalidate();
    desktopLogger.error("renderer", "Main renderer process gone", {
      reason: details.reason,
      exitCode: details.exitCode
    });
    mediaFocusCoordinator.failAll();
    void revealMainWindowForLaunchFailure(window, `render-process-gone:${details.reason}`);
  });
  window.webContents.on(
    "did-start-navigation",
    (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) {
        infiniteDesktop?.invalidate();
        mediaFocusCoordinator.failAll();
      }
    }
  );

  // Persist on move/resize so a forced shutdown loses at most
  // PERSIST_DEBOUNCE_MS of window state. The `before-quit` handler still
  // writes synchronously so a clean exit always flushes the latest bounds.
  window.on("move", schedulePersistWindowState);
  window.on("resize", () => {
    refreshWindowComposition(window);
    schedulePersistWindowState();
  });
  window.on("maximize", () => refreshWindowComposition(window));
  window.on("unmaximize", () => refreshWindowComposition(window));
  window.on("enter-full-screen", () => {
    if (!window.isDestroyed()) {
      window.webContents.send("mangoo:window-fullscreen-changed", true);
    }
  });
  window.on("leave-full-screen", () => {
    if (!window.isDestroyed()) {
      refreshWindowComposition(window);
      window.webContents.send("mangoo:window-fullscreen-changed", false);
    }
  });
  window.on("app-command", (_event, command) => {
    if (window.isDestroyed()) return;
    if (command === "browser-backward") {
      window.webContents.send("mangoo:window-navigate-history", "back");
    } else if (command === "browser-forward") {
      window.webContents.send("mangoo:window-navigate-history", "forward");
    }
  });
  window.on("blur", () => {
    if (activeWindowDrag?.windowId === window.id) {
      activeWindowDrag = null;
    }
  });
  window.on("show", () => {
    mainWindowHiddenToTray = false;
    syncApplicationTray();
  });
  window.on("close", (event) => {
    if (!isQuitting && windowCloseAction.action === "minimize-to-tray" && syncApplicationTray(true)) {
      event.preventDefault();
      mainWindowHiddenToTray = true;
      infiniteDesktop?.invalidate();
      window.hide();
      return;
    }
    infiniteDesktop?.invalidate();
    closeAllSecondaryWindows();
    if (!isQuitting) {
      initiateApplicationExit(window);
    }
  });
  const endNativePresentation = () => infiniteDesktop?.returnToCanvas();
  window.on("focus", endNativePresentation);
  window.on("move", endNativePresentation);
  window.on("resize", endNativePresentation);
  window.on("minimize", endNativePresentation);

  window.on("closed", () => {
    mediaFocusCoordinator.failAll();
    releaseIpcTargetLifecycle();
    if (activeWindowDrag?.windowId === window.id) {
      activeWindowDrag = null;
    }
    launchWindowPlacement = null;
    launchWindowMaximized = false;
    windowStatePersistenceEnabled = false;
    clearShellReadyFailureFallback();
    mainWindowReadyToShow = null;
    shellReadyRevealPromise = null;
    shellReadyVisibleWindowId = null;
    mainWindow = null;
  });

  const rendererUrl = process.env.MANGOO_WEB_URL ?? rendererUrlForSession(session);
  try {
    await window.loadURL(rendererUrl);
    armShellReadyFailureFallback(window);
  } catch (error) {
    await revealMainWindowForLaunchFailure(window, "loadURL-rejected");
    desktopLogger.warn("main", "[mangoo] desktop renderer loadURL rejected:", error);
  }
}

function focusExistingSecondaryWindow(role: SecondaryWindowRole): boolean {
  const existing = secondaryWindows[role];
  if (!existing || existing.isDestroyed()) return false;
  if (existing.isMinimized()) existing.restore();
  const readiness = secondaryWindowReadiness[role];
  if (readiness?.windowId === existing.id && !readiness.revealState.settled) {
    void revealSecondaryWindowWhenReady(role, existing);
    return true;
  }
  existing.show();
  existing.focus();
  return true;
}

// Settings, Plugins, and Notifications use the same controlled secondary-window lifecycle:
// non-modal child windows, shared preload/Core session, frameless acrylic, and
// one live instance per role. Re-opening restores and focuses the existing one.
function openSecondaryWindow(role: SecondaryWindowRole): Promise<void> {
  if (focusExistingSecondaryWindow(role)) return Promise.resolve();
  return secondaryWindowOpenings.run(role, async (openingToken) => {
    const session = await ensureCoreReady();
    if (focusExistingSecondaryWindow(role)) return;
    await createSecondaryWindow(role, session, openingToken);
  });
}

async function createSecondaryWindow(
  role: SecondaryWindowRole,
  session: CoreSession,
  openingToken: symbol
): Promise<void> {
  const config = SECONDARY_WINDOW_CONFIGS[role];
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  const position = resolveSecondaryWindowPosition(role, parent, config);
  const windowIcon = windowIconPath(app.isPackaged, process.resourcesPath);
  const window = new BrowserWindow({
    title: config.title,
    width: config.width,
    height: config.height,
    x: position.x,
    y: position.y,
    minWidth: config.minWidth,
    minHeight: config.minHeight,
    parent,
    modal: false,
    backgroundMaterial: "acrylic",
    opacity: 0,
    transparent: false,
    backgroundColor: "#00000000",
    roundedCorners: true,
    ...(windowIcon ? { icon: windowIcon } : {}),
    show: false,
    frame: false,
    skipTaskbar: false,
    webPreferences: {
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: [
        `--mangoo-core-url=${session.baseUrl}`,
        `--mangoo-session-token=${session.sessionToken}`,
        `--mangoo-window=${role}`,
        ...(isVisualHarnessEnabled() ? ["--mangoo-visual-harness=1"] : [])
      ]
    }
  });
  installVisualFixtureLifecycle(window);
  const releaseIpcTargetLifecycle = notificationIpcTargetLifecycle.track(window.webContents);
  secondaryWindows[role] = window;
  secondaryWindowReadiness[role] = {
    windowId: window.id,
    revealState: createSecondaryWindowRevealState<SecondaryWindowRevealResult | false>(),
    nativeWarmupStartedAt: null,
    nativeWindowRevealedAt: null,
    fallbackTimer: setTimeout(() => {
      forceSecondaryWindowReveal(role, window);
    }, SECONDARY_WINDOW_READY_TIMEOUT_MS)
  };
  applyWindowMaterial(window);
  window.once("ready-to-show", () => {
    const readiness = secondaryWindowReadiness[role];
    if (!readiness || readiness.windowId !== window.id) return;
    readiness.revealState.nativeReady = true;
    revealSecondaryWindowWhenReady(role, window);
  });
  window.webContents.on(
    "did-fail-load",
    (_event, errorCode, _errorDescription, _validatedUrl, isMainFrame) => {
      if (!isMainFrame) return;
      desktopLogger.error("renderer", `${role} renderer failed to load`, { errorCode });
      destroyFailedSecondaryWindow(
        role,
        window,
        openingToken,
        releaseIpcTargetLifecycle
      );
    }
  );
  window.webContents.on("render-process-gone", (_event, details) => {
    desktopLogger.error("renderer", `${role} renderer process exited`, {
      reason: details.reason,
      exitCode: details.exitCode
    });
    destroyFailedSecondaryWindow(
      role,
      window,
      openingToken,
      releaseIpcTargetLifecycle
    );
  });
  window.on("blur", () => {
    if (activeWindowDrag?.windowId === window.id) {
      activeWindowDrag = null;
    }
  });
  window.on("move", () => {
    rememberSecondaryWindowPosition(role, window);
    schedulePersistWindowState();
  });
  window.on("closed", () => {
    clearSecondaryWindowState(
      role,
      window,
      openingToken,
      releaseIpcTargetLifecycle
    );
  });

  const rendererUrl = process.env.MANGOO_WEB_URL
    ? `${process.env.MANGOO_WEB_URL}${config.route}`
    : rendererUrlForSession(session, config.route);
  try {
    await window.loadURL(rendererUrl);
  } catch (error) {
    desktopLogger.warn("main", `[mangoo] ${role} window loadURL rejected:`, error);
    destroyFailedSecondaryWindow(
      role,
      window,
      openingToken,
      releaseIpcTargetLifecycle
    );
    throw error;
  }
}

function clearSecondaryWindowState(
  role: SecondaryWindowRole,
  window: BrowserWindow,
  openingToken: symbol,
  releaseIpcTargetLifecycle: () => void
): void {
  secondaryWindowOpenings.clear(role, openingToken);
  releaseIpcTargetLifecycle();
  if (activeWindowDrag?.windowId === window.id) activeWindowDrag = null;
  if (secondaryWindows[role] === window) secondaryWindows[role] = null;
  delete pendingSecondaryWindowIntents[role];
  clearSecondaryWindowReadyFallback(role, window.id);
  const readiness = secondaryWindowReadiness[role];
  if (readiness?.windowId === window.id) {
    readiness.revealState.settle(false);
    secondaryWindowReadiness[role] = null;
  }
}

function destroyFailedSecondaryWindow(
  role: SecondaryWindowRole,
  window: BrowserWindow,
  openingToken: symbol,
  releaseIpcTargetLifecycle: () => void
): void {
  clearSecondaryWindowState(
    role,
    window,
    openingToken,
    releaseIpcTargetLifecycle
  );
  if (!window.isDestroyed()) window.destroy();
}

function isSecondaryWindowRole(value: unknown): value is SecondaryWindowRole {
  return value === "settings" || value === "plugins" || value === "notifications";
}

function restoreSecondaryWindowPositions(
  positions: Partial<Record<SecondaryWindowRole, SecondaryWindowPosition>> | undefined
): void {
  for (const role of Object.keys(secondaryWindowPositions) as SecondaryWindowRole[]) {
    const position = positions?.[role];
    secondaryWindowPositions[role] =
      position && Number.isFinite(position.x) && Number.isFinite(position.y)
        ? { x: Math.round(position.x), y: Math.round(position.y) }
        : null;
  }
}

function resolveSecondaryWindowPosition(
  role: SecondaryWindowRole,
  parent: BrowserWindow | undefined,
  config: SecondaryWindowConfig
): SecondaryWindowPosition {
  const saved = secondaryWindowPositions[role];
  if (saved) {
    return clampSecondaryWindowPosition(saved, config.width, config.height);
  }

  const anchor = parent && !parent.isDestroyed() ? parent.getBounds() : screen.getPrimaryDisplay().workArea;
  return clampSecondaryWindowPosition(
    {
      x: Math.round(anchor.x + (anchor.width - config.width) / 2),
      y: Math.round(anchor.y + (anchor.height - config.height) / 2)
    },
    config.width,
    config.height
  );
}

function clampSecondaryWindowPosition(
  position: SecondaryWindowPosition,
  width: number,
  height: number
): SecondaryWindowPosition {
  const display = screen.getDisplayMatching({ x: position.x, y: position.y, width, height });
  const workArea = display.workArea;
  const maxX = Math.max(workArea.x, workArea.x + workArea.width - width);
  const maxY = Math.max(workArea.y, workArea.y + workArea.height - height);
  return {
    x: Math.round(Math.min(maxX, Math.max(workArea.x, position.x))),
    y: Math.round(Math.min(maxY, Math.max(workArea.y, position.y)))
  };
}

function rememberSecondaryWindowPosition(role: SecondaryWindowRole, window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  const bounds = window.isMaximized() ? window.getNormalBounds() : window.getBounds();
  secondaryWindowPositions[role] = { x: bounds.x, y: bounds.y };
}

function clearSecondaryWindowReadyFallback(role: SecondaryWindowRole, windowId: number): void {
  const readiness = secondaryWindowReadiness[role];
  if (!readiness || readiness.windowId !== windowId || !readiness.fallbackTimer) return;
  clearTimeout(readiness.fallbackTimer);
  readiness.fallbackTimer = null;
}

function revealSecondaryWindowWhenReady(
  role: SecondaryWindowRole,
  window: BrowserWindow
): void {
  if (window.isDestroyed() || secondaryWindows[role] !== window) return;
  const readiness = secondaryWindowReadiness[role];
  if (!readiness || readiness.windowId !== window.id) return;
  const warmupToken = readiness.revealState.beginWarmup();
  if (warmupToken === null) return;
  void warmSecondaryWindowNativeHost(role, window, readiness, warmupToken)
    .catch((error) => {
      desktopLogger.warn("main", `[mangoo] ${role} native window warm-up failed:`, error);
      forceSecondaryWindowReveal(role, window);
    })
    .finally(() => {
      readiness.revealState.finishWarmup(warmupToken);
    });
}

async function warmSecondaryWindowNativeHost(
  role: SecondaryWindowRole,
  window: BrowserWindow,
  readiness: SecondaryWindowReadiness,
  warmupToken: number
): Promise<void> {
  if (window.isMinimized()) window.restore();
  applyWindowMaterial(window);
  window.showInactive();
  if (readiness.nativeWarmupStartedAt === null) {
    readiness.nativeWarmupStartedAt = Date.now();
  }
  const didWarm = await waitForSecondaryNativeWindowWarmup(
    readiness.revealState,
    warmupToken,
    waitForRendererFrame(window),
    NATIVE_WINDOW_WARMUP_MS
  );
  if (!didWarm) return;
  if (window.isDestroyed() || secondaryWindows[role] !== window) {
    readiness.revealState.settle(false);
    return;
  }
  clearSecondaryWindowReadyFallback(role, window.id);
  readiness.nativeWindowRevealedAt = Date.now();
  const result: SecondaryWindowRevealResult = {
    nativeWarmupStartedAt: readiness.nativeWarmupStartedAt,
    nativeWindowRevealedAt: readiness.nativeWindowRevealedAt,
    fallback: false
  };
  revealSecondaryNativeWindow(readiness.revealState, result, window);
}

function forceSecondaryWindowReveal(
  role: SecondaryWindowRole,
  window: BrowserWindow
): SecondaryWindowRevealResult | null {
  if (window.isDestroyed() || secondaryWindows[role] !== window) return null;
  const readiness = secondaryWindowReadiness[role];
  if (!readiness || readiness.windowId !== window.id) return null;
  if (readiness.revealState.settled) {
    const value = readiness.revealState.value;
    return value === false ? null : (value ?? null);
  }
  clearSecondaryWindowReadyFallback(role, window.id);
  if (window.isMinimized()) window.restore();
  applyWindowMaterial(window);
  if (!window.isVisible()) window.showInactive();
  if (readiness.nativeWarmupStartedAt === null) {
    readiness.nativeWarmupStartedAt = Date.now();
  }
  readiness.nativeWindowRevealedAt = Date.now();
  const result: SecondaryWindowRevealResult = {
    nativeWarmupStartedAt: readiness.nativeWarmupStartedAt,
    nativeWindowRevealedAt: readiness.nativeWindowRevealedAt,
    fallback: true
  };
  if (!revealSecondaryNativeWindow(readiness.revealState, result, window)) {
    const value = readiness.revealState.value;
    return value === false ? null : (value ?? null);
  }
  return result;
}

function closeSecondaryWindow(role: SecondaryWindowRole): void {
  const window = secondaryWindows[role];
  if (window && !window.isDestroyed()) {
    window.close();
  }
}

function closeAllSecondaryWindows(): void {
  for (const role of Object.keys(secondaryWindows) as SecondaryWindowRole[]) {
    closeSecondaryWindow(role);
  }
}

async function ensureCoreReady(): Promise<CoreSession> {
  if (coreReadyPromise) {
    return coreReadyPromise;
  }

  const startup = coreLifecycleQueue.enqueue(async (signal) => {
    throwIfLifecycleAborted(signal);
    const reusable = await currentHealthyCoreSession(signal);
    if (reusable) return reusable;

    const generation = coreLifecycleQueue.beginGeneration();
    return runNotificationSafeCoreTransition({
      assertCurrent: () => assertCurrentCoreGeneration(generation, signal),
      detachNotifications: detachNotificationServiceForCoreReplacement,
      stopOldCore: stopDesktopCoreProcesses,
      startHealthyCore: () => startCoreSession(signal, generation),
      commitActiveLibrary: () => undefined,
      attachNotifications: (session) =>
        attachNotificationServiceForSession(session, generation, signal)
    });
  });
  coreReadyPromise = startup;
  const clearReadyPromise = () => {
    if (coreReadyPromise === startup) coreReadyPromise = null;
  };
  void startup.then(clearReadyPromise, clearReadyPromise);
  return startup;
}

async function currentHealthyCoreSession(signal: AbortSignal): Promise<CoreSession | null> {
  throwIfLifecycleAborted(signal);
  const handle = coreProcess;
  const session = coreSession;
  if (!handle || !session) return null;
  const generation = coreLifecycleQueue.currentGeneration;
  try {
    await waitForCoreHealth(
      session.baseUrl,
      session.sessionToken,
      CORE_REUSE_HEALTH_TIMEOUT_MS,
      signal
    );
  } catch (error) {
    throwIfLifecycleAborted(signal);
    desktopLogger.warn("main", "[mangoo] current Core health recheck failed; restarting tracked process:", error);
    return null;
  }
  throwIfLifecycleAborted(signal);
  if (
    !coreLifecycleQueue.isCurrentGeneration(generation) ||
    coreProcess !== handle ||
    coreSession !== session
  ) {
    return null;
  }
  return session;
}

function assertCurrentCoreGeneration(generation: number, signal: AbortSignal): void {
  throwIfLifecycleAborted(signal);
  if (!coreLifecycleQueue.isCurrentGeneration(generation)) {
    throw new LifecycleCancelledError("Stale Core lifecycle generation");
  }
}

async function startCoreSession(signal: AbortSignal, generation: number): Promise<CoreSession> {
  const maxAttempts = shouldRetryAutoCoreStartup() ? AUTO_CORE_STARTUP_MAX_ATTEMPTS : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let pendingProcess: CoreProcessHandle | null = null;

    assertCurrentCoreGeneration(generation, signal);
    try {
      await stopPendingCoreProcess();
    } catch (error) {
      // A failed pending child may still own the bind port. Do not launch a
      // second child while it is retained for the next switch or shutdown.
      coreReadyPromise = null;
      desktopLogger.warn("main", "[mangoo] pending Core cleanup failed before startup; retaining process for retry:", error);
      throw error;
    }

    try {
      assertCurrentCoreGeneration(generation, signal);
      const session = coreSession ?? (await createColdStartSession());
      assertCurrentCoreGeneration(generation, signal);
      if (coreProcess) {
        const reusable = await currentHealthyCoreSession(signal);
        if (reusable) return reusable;
        throw new LifecycleCancelledError("Tracked Core changed before startup");
      }
      pendingProcess = startCoreProcess(session, coreLogHandlerForSession(session), infiniteDesktop?.coreEnvironment);
      pendingCoreProcess = pendingProcess;
      await waitForCoreHealth(session.baseUrl, session.sessionToken, 12_000, signal, pendingProcess);
      assertCurrentCoreGeneration(generation, signal);
      if (coreProcess && coreProcess !== pendingProcess) {
        throw new LifecycleCancelledError("A newer Core process was committed before startup completed");
      }
      coreProcess = pendingProcess;
      pendingCoreProcess = null;
      coreSession = session;
      if (attempt > 1) {
        desktopLogger.info("main", `[mangoo] Core startup recovered on attempt ${attempt}/${maxAttempts}`);
      }
      return session;
    } catch (error) {
      let cleanupFailed = false;
      if (pendingProcess) {
        try {
          await stopPendingCoreProcess();
        } catch (stopError) {
          cleanupFailed = true;
          desktopLogger.warn("main", "[mangoo] pending Core cleanup failed; retaining process for retry:", stopError);
        }
      }
      if (coreProcess === pendingProcess) coreProcess = null;

      // Do not start another child while an unhealthy pending child may still
      // own the bind port. The next library switch or shutdown retries it.
      if (cleanupFailed) {
        coreReadyPromise = null;
        throw error;
      }
      assertCurrentCoreGeneration(generation, signal);

      if (attempt < maxAttempts) {
        desktopLogger.warn(
          "main",
          `[mangoo] Core startup attempt ${attempt}/${maxAttempts} failed; retrying with a fresh session/port:`,
          error
        );
        continue;
      }

      coreReadyPromise = null;
      desktopLogger.error(
        "main",
        `[mangoo] Core startup attempt ${attempt}/${maxAttempts} failed; no retries remain:`,
        error
      );
      throw error;
    }
  }

  coreReadyPromise = null;
  throw new Error("Core startup retry loop exited without a session");
}

// The Desktop owns one long-lived Host process; library activation is a Core API mutation.
async function createColdStartSession(): Promise<CoreSession> {
  const base = await createCoreSession();
  return withDefaultHostStorage(base, userDataDir());
}

// Gracefully restart Core pointed at a new database file, reusing the same
// bind address + session token so the renderer keeps its injected coreUrl/token
// (spec Decision 6). Pushes load phases to the renderer as it goes.
async function stopPendingCoreProcess(): Promise<void> {
  const handle = pendingCoreProcess;
  await stopCoreProcessHandleAndClear(handle, () => {
    if (pendingCoreProcess === handle) pendingCoreProcess = null;
  });
}

async function stopDesktopCoreProcesses(): Promise<void> {
  const pending = pendingCoreProcess;
  const current = coreProcess;
  await stopCoreProcessesBeforeReplacement(
    pending,
    current,
    () => {
      if (pendingCoreProcess === pending) pendingCoreProcess = null;
    },
    () => {
      if (coreProcess === current) coreProcess = null;
    }
  );
}

function shouldRetryAutoCoreStartup(): boolean {
  return (
    process.env.MANGOO_CORE_EXTERNAL !== "1" &&
    !process.env.MANGOO_CORE_ADDR?.trim() &&
    !process.env.MANGOO_CORE_URL?.trim()
  );
}

function installVisualFixtureLifecycle(window: BrowserWindow): void {
  if (!isVisualHarnessEnabled()) return;
  window.webContents.on("did-create-window", (child, details) => {
    if (window.isDestroyed()) return;
    const parentUrl = window.webContents.getURL();
    const isFixtureUrl = (value: string): boolean => {
      try {
        const parent = new URL(parentUrl);
        const candidate = new URL(value);
        return (parent.protocol === "http:" || parent.protocol === "https:") &&
          candidate.origin === parent.origin &&
          candidate.pathname.startsWith("/tests/fixtures/");
      } catch {
        return false;
      }
    };
    if (!isFixtureUrl(details.url)) return;
    child.webContents.once("did-finish-load", () => {
      if (window.isDestroyed() || child.isDestroyed() || child.webContents.isDestroyed()) return;
      if (!isFixtureUrl(child.webContents.getURL())) return;
      // Electron script-opened fixtures can report visible/focused while their
      // input widget remains unshown. Explicit show initializes native input.
      child.show();
    });
  });
}

function isVisualHarnessEnabled(): boolean {
  return (
    process.env.MANGOO_VISUAL_HARNESS === "1" ||
    process.argv.some((arg) => arg === "--mangoo-visual-harness=1")
  );
}

function visualHarnessRunId(): string | null {
  const fromEnv = process.env.MANGOO_VISUAL_RUN_ID?.trim();
  if (fromEnv) return fromEnv;
  const arg = process.argv.find((item) => item.startsWith("--mangoo-visual-run-id="));
  return arg ? arg.slice("--mangoo-visual-run-id=".length) : null;
}

async function waitForRendererFrame(window: BrowserWindow) {
  if (window.isDestroyed()) return;
  try {
    await window.webContents.executeJavaScript(
      `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`,
      true
    );
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 34));
  }
}

function clearShellReadyFailureFallback() {
  if (!shellReadyFailureFallbackTimer) {
    return;
  }
  clearTimeout(shellReadyFailureFallbackTimer);
  shellReadyFailureFallbackTimer = null;
}

function armShellReadyFailureFallback(window: BrowserWindow) {
  if (window.isDestroyed() || shellReadyVisibleWindowId === window.id || shellReadyRevealPromise) {
    return;
  }
  clearShellReadyFailureFallback();
  shellReadyFailureFallbackTimer = setTimeout(() => {
    shellReadyFailureFallbackTimer = null;
    void revealMainWindowForLaunchFailure(window, "shell-ready-timeout");
  }, SHELL_READY_FAILURE_TIMEOUT_MS);
}

async function revealMainWindow(
  window: BrowserWindow,
  { waitForRendererPaint = false }: { waitForRendererPaint?: boolean } = {}
): Promise<boolean> {
  clearShellReadyFailureFallback();
  if (window.isDestroyed()) {
    return false;
  }
  if (shellReadyVisibleWindowId === window.id) {
    return true;
  }
  applyWindowMaterial(window);
  restoreWindowFromCompositionBootstrap(window);
  if (waitForRendererPaint) {
    await waitForRendererFrame(window);
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  if (window.isDestroyed()) {
    return false;
  }
  scheduleWindowCompositionRefresh(window);
  window.setSkipTaskbar(false);
  window.show();
  window.focus();
  windowStatePersistenceEnabled = true;
  shellReadyVisibleWindowId = window.id;
  return true;
}

async function revealMainWindowForShellReady(window: BrowserWindow): Promise<boolean> {
  await prepareWindowCompositionForReveal(window);
  return revealMainWindow(window);
}

async function revealMainWindowForLaunchFailure(
  window: BrowserWindow,
  reason: string
): Promise<boolean> {
  if (window.isDestroyed() || shellReadyVisibleWindowId === window.id) {
    clearShellReadyFailureFallback();
    return !window.isDestroyed();
  }
  const didReveal = await revealMainWindow(window);
  if (didReveal) {
    desktopLogger.warn("main", `[mangoo] revealing window after renderer startup failure: ${reason}`);
  }
  return didReveal;
}

function windowStatePath(): string {
  return path.join(app.getPath("userData"), "window-state.json");
}

async function loadWindowState(): Promise<WindowState> {
  try {
    const raw = await fsp.readFile(windowStatePath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<WindowState>;
    return {
      width: typeof parsed.width === "number" ? parsed.width : DEFAULT_WINDOW_STATE.width,
      height: typeof parsed.height === "number" ? parsed.height : DEFAULT_WINDOW_STATE.height,
      x: typeof parsed.x === "number" ? parsed.x : undefined,
      y: typeof parsed.y === "number" ? parsed.y : undefined,
      maximized: parsed.maximized === true,
      secondaryWindows: readSecondaryWindowPositions(parsed.secondaryWindows)
    };
  } catch {
    return { ...DEFAULT_WINDOW_STATE };
  }
}

function readSecondaryWindowPositions(value: unknown):
  | Partial<Record<SecondaryWindowRole, SecondaryWindowPosition>>
  | undefined {
  if (!value || typeof value !== "object") return undefined;
  const source = value as Record<string, unknown>;
  const positions: Partial<Record<SecondaryWindowRole, SecondaryWindowPosition>> = {};
  for (const role of ["settings", "plugins", "notifications"] as const) {
    const candidate = source[role];
    if (!candidate || typeof candidate !== "object") continue;
    const position = candidate as { x?: unknown; y?: unknown };
    if (typeof position.x === "number" && typeof position.y === "number") {
      positions[role] = { x: position.x, y: position.y };
    }
  }
  return positions;
}

/// Bounds-check a saved window placement against the currently connected
/// displays. After a monitor disconnect a saved (x, y) can land entirely
/// offscreen, so we look up a display that contains the saved rect and
/// either clamp the position into its `workArea` or drop x/y entirely
/// (Electron then picks a sensible default). Width/height are always
/// honored — a too-wide window is still preferable to ignoring the user's
/// preference outright.
function clampWindowPlacement(state: WindowState): {
  width: number;
  height: number;
  x?: number;
  y?: number;
} {
  if (typeof state.x !== "number" || typeof state.y !== "number") {
    return { width: state.width, height: state.height };
  }

  const savedBounds = {
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height
  };
  const display = screen.getDisplayMatching(savedBounds);
  const workArea = display.workArea;

  // Reject the saved x/y if the saved rect doesn't actually overlap the
  // matched display's work area. `getDisplayMatching` always returns *a*
  // display, even when the saved rect is far outside any monitor, so this
  // overlap check is what catches the post-disconnect case.
  const overlapsHorizontally =
    savedBounds.x + savedBounds.width > workArea.x &&
    savedBounds.x < workArea.x + workArea.width;
  const overlapsVertically =
    savedBounds.y + savedBounds.height > workArea.y &&
    savedBounds.y < workArea.y + workArea.height;

  if (!overlapsHorizontally || !overlapsVertically) {
    return { width: state.width, height: state.height };
  }

  // Clamp x/y so the window is fully within the matched display's work
  // area. Partial overlap becomes fully visible.
  const maxX = workArea.x + workArea.width - savedBounds.width;
  const maxY = workArea.y + workArea.height - savedBounds.height;
  const clampedX = Math.max(workArea.x, Math.min(savedBounds.x, maxX));
  const clampedY = Math.max(workArea.y, Math.min(savedBounds.y, maxY));

  return {
    width: state.width,
    height: state.height,
    x: clampedX,
    y: clampedY
  };
}

function resolveVisibleWindowPlacement(placement: {
  width: number;
  height: number;
  x?: number;
  y?: number;
}): WindowPlacement {
  if (typeof placement.x === "number" && typeof placement.y === "number") {
    return {
      width: placement.width,
      height: placement.height,
      x: placement.x,
      y: placement.y
    };
  }

  const workArea = screen.getPrimaryDisplay().workArea;
  return {
    width: placement.width,
    height: placement.height,
    x: Math.round(workArea.x + Math.max(0, (workArea.width - placement.width) / 2)),
    y: Math.round(workArea.y + Math.max(0, (workArea.height - placement.height) / 2))
  };
}

function schedulePersistWindowState(): void {
  if (!windowStatePersistenceEnabled) {
    return;
  }
  if (persistDebounceTimer) {
    clearTimeout(persistDebounceTimer);
  }
  persistDebounceTimer = setTimeout(() => {
    persistDebounceTimer = null;
    void persistWindowState();
  }, PERSIST_DEBOUNCE_MS);
}

async function prepareWindowCompositionForReveal(window: BrowserWindow): Promise<void> {
  if (window.isDestroyed()) {
    return;
  }
  window.setSkipTaskbar(mainWindowSkipsTaskbarDuringBootstrap(app.isPackaged));
  applyWindowMaterial(window);
  primeWindowComposition(window);
  await new Promise((resolve) => setTimeout(resolve, 80));
  if (!window.isDestroyed()) {
    primeWindowComposition(window);
  }
}

function restoreWindowFromCompositionBootstrap(window: BrowserWindow): void {
  const placement = launchWindowPlacement;
  if (!placement || window.isDestroyed()) {
    return;
  }

  windowStatePersistenceEnabled = false;
  window.setBounds(
    {
      x: placement.x,
      y: placement.y,
      width: placement.width,
      height: placement.height
    },
    false
  );
  refreshWindowComposition(window);
  if (launchWindowMaximized) {
    window.maximize();
  }
}

function refreshWindowComposition(window: BrowserWindow): void {
  applyWindowMaterial(window);
}

function scheduleWindowCompositionRefresh(window: BrowserWindow): void {
  refreshWindowComposition(window);
  for (const delay of WINDOW_COMPOSITION_REFRESH_DELAYS_MS) {
    setTimeout(() => {
      if (!window.isDestroyed()) {
        refreshWindowComposition(window);
      }
    }, delay);
  }
}

function primeWindowComposition(window: BrowserWindow): void {
  if (window.isDestroyed()) {
    return;
  }
  const bounds = window.getBounds();
  if (!window.isMaximized() && bounds.width > 2 && bounds.height > 2) {
    window.setBounds({ ...bounds, width: bounds.width + 1 }, false);
    window.setBounds(bounds, false);
  }
  refreshWindowComposition(window);
}

function clampNumber(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function compositionBootstrapPlacement(placement: {
  width: number;
  height: number;
}): { x: number; y: number } {
  const displays = screen.getAllDisplays();
  const union = displays.reduce(
    (acc, display) => {
      const bounds = display.bounds;
      return {
        left: Math.min(acc.left, bounds.x),
        top: Math.min(acc.top, bounds.y),
        right: Math.max(acc.right, bounds.x + bounds.width),
        bottom: Math.max(acc.bottom, bounds.y + bounds.height)
      };
    },
    {
      left: Number.POSITIVE_INFINITY,
      top: Number.POSITIVE_INFINITY,
      right: Number.NEGATIVE_INFINITY,
      bottom: Number.NEGATIVE_INFINITY
    }
  );

  if (!Number.isFinite(union.left) || !Number.isFinite(union.bottom)) {
    const primary = screen.getPrimaryDisplay().bounds;
    return {
      x: primary.x - placement.width - WINDOW_COMPOSITION_BOOTSTRAP_MARGIN_PX,
      y: primary.y - placement.height - WINDOW_COMPOSITION_BOOTSTRAP_MARGIN_PX
    };
  }

  return {
    x: union.left,
    y: union.bottom + WINDOW_COMPOSITION_BOOTSTRAP_MARGIN_PX
  };
}

async function persistWindowState(): Promise<void> {
  // Temporary workspace maximization and fullscreen must not replace the library's placement.
  if (!mainWindow || mainWindow.isFullScreen() || infiniteDesktop?.isActive()) return;
  const maximized = mainWindow.isMaximized();
  const bounds = maximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
  const state: WindowState = {
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    maximized,
    secondaryWindows: Object.fromEntries(
      Object.entries(secondaryWindowPositions).filter((entry): entry is [string, SecondaryWindowPosition] => entry[1] !== null)
    ) as Partial<Record<SecondaryWindowRole, SecondaryWindowPosition>>
  };
  const targetPath = windowStatePath();
  // Atomic write: render to a sibling temp file, then rename. A crash
  // mid-write leaves `window-state.json` untouched instead of corrupting it
  // to truncated JSON the next launch can't parse.
  const tempPath = `${targetPath}.${process.pid}.tmp`;
  try {
    await fsp.mkdir(path.dirname(targetPath), { recursive: true });
    await fsp.writeFile(tempPath, JSON.stringify(state), "utf8");
    await fsp.rename(tempPath, targetPath);
  } catch {
    // Best-effort persistence; never block app shutdown on this. Try to
    // clean up the temp file if we created one.
    try {
      await fsp.unlink(tempPath);
    } catch {
      // ignore
    }
  }
}

async function detectFfmpeg(): Promise<boolean> {
  if (cachedFfmpegAvailable !== null) {
    return cachedFfmpegAvailable;
  }
  cachedFfmpegAvailable = await new Promise<boolean>((resolve) => {
    try {
      const child = spawn("ffmpeg", ["-version"], {
        stdio: "ignore",
        windowsHide: true
      });
      child.on("error", () => resolve(false));
      child.on("exit", (code) => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
  return cachedFfmpegAvailable;
}

function resolvePluginsDir(): string {
  const fromEnv = process.env.MANGOO_PLUGINS_DIR;
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv;
  }
  const profile = process.env.MANGOO_CORE_PROFILE === "release" ? "release" : "debug";
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "..",
    "target",
    profile,
    "bundled-plugins"
  );
}

/** The image viewer's File Explorer thumbnail provider (Windows only). */
function explorerThumbnailDllPath(): string | null {
  if (process.platform !== "win32") return null;
  if (app.isPackaged) return path.join(process.resourcesPath, "core", "mangoo_explorer_thumbnails.dll");
  const profile = process.env.MANGOO_CORE_PROFILE === "release" ? "release" : "debug";
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "target", profile, "mangoo_explorer_thumbnails.dll");
}

configurePackagedRuntime({
  isPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  parentPid: process.pid
});
const identity = applicationIdentity();
app.setName(identity.name);
if (identity.appUserModelId) {
  app.setAppUserModelId(identity.appUserModelId);
}

const hasSingleInstanceLock = !app.isPackaged || app.requestSingleInstanceLock();
const windowMaterial = createWindowMaterial(userDataDir());
const { applyWindowMaterial } = windowMaterial;
const windowCloseAction = createWindowCloseAction(userDataDir());
declare const __MANGOO_INFINITE_DESKTOP_SHA256__: string;
declare const __MANGOO_HOST_DRAG_SHA256__: string;
const helperProfile = process.env.MANGOO_CORE_PROFILE === "release" ? "release" : "debug";
const helperRoot = app.isPackaged ? process.resourcesPath :
  path.join(process.env.CARGO_TARGET_DIR ?? fileURLToPath(new URL("../../../target/", import.meta.url)), helperProfile);
const infiniteDesktop = hasSingleInstanceLock && process.platform === "win32" ? createInfiniteDesktopHost(electronModule, {
  binary: path.join(helperRoot, "desktop-helpers", "infinite-desktop", "mangoo-infinite-desktop.exe"),
  expectedDigest: typeof __MANGOO_INFINITE_DESKTOP_SHA256__ === "string" ? __MANGOO_INFINITE_DESKTOP_SHA256__ : undefined,
  expectedDragDigest: typeof __MANGOO_HOST_DRAG_SHA256__ === "string" ? __MANGOO_HOST_DRAG_SHA256__ : undefined,
  packaged: app.isPackaged, dataDir: app.getPath("userData"), getCore: () => ensureCoreReady(), mainWindow: () => mainWindow,
  expectedOrigin: core => new URL(process.env.MANGOO_WEB_URL ?? core.baseUrl).origin
}) : null;
infiniteDesktop?.setKeepAcrylicWhenInactive(windowMaterial.keepAcrylicWhenInactive);
if (!hasSingleInstanceLock) {
  app.quit();
}

// Built-in Host-engine plugin com.mangoo.image-viewer: a standalone viewer
// window for files the OS opens with Mangoo. Enabled/disabled through the
// ordinary plugin lifecycle; while disabled every viewer surface is off.
const imageViewerHost: ImageViewerHost | null = hasSingleInstanceLock
  ? createImageViewerHost(electronModule, {
      userDataDir: app.getPath("userData"),
      preloadPath: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      windowIconPath: windowIconPath(app.isPackaged, process.resourcesPath) ?? null,
      associationIconPath: app.isPackaged
        ? path.join(process.resourcesPath, "icon.png")
        : fileURLToPath(new URL("../build/icon.png", import.meta.url)),
      explorerThumbnailDllPath: explorerThumbnailDllPath(),
      ensureCoreSession: () => ensureCoreReady(),
      rendererUrl: (session, route) =>
        process.env.MANGOO_WEB_URL
          ? `${process.env.MANGOO_WEB_URL}${route}`
          : rendererUrlForSession(session, route),
      applyWindowMaterial,
      openMainWindow: showOrCreateMainWindow,
      authorizeHostWindow: (event, channel) => canAccessDesktopIpc(roleForWebContents(event.sender), channel),
      extraRendererArguments: () => (isVisualHarnessEnabled() ? ["--mangoo-visual-harness=1"] : []),
      beginWindowDrag: (window) => {
        if (window.isDestroyed()) return false;
        const cursor = screen.getCursorScreenPoint();
        const bounds = window.getBounds();
        refreshWindowComposition(window);
        activeWindowDrag = {
          windowId: window.id,
          pointerOffsetX: cursor.x - bounds.x,
          pointerOffsetY: cursor.y - bounds.y
        };
        return true;
      },
      log: (level, message, data) => desktopLogger[level]("main", `[mangoo] ${message}`, data ?? "")
    })
  : null;

// Built-in Host-engine plugin com.mangoo.todo-notes: a TODO notes window, a
// notification-area icon and notes pinned to the desktop. Its records live in
// the active Library through Core's generic plugin-data service. While the
// plugin is disabled none of its windows, tray icon, shortcut or login item
// exist and Mangoo behaves exactly as without it.
const todoNotesHost: TodoNotesHost | null = hasSingleInstanceLock
  ? createTodoNotesHost(electronModule, {
      userDataDir: app.getPath("userData"),
      preloadPath: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      windowIconPath: windowIconPath(app.isPackaged, process.resourcesPath) ?? null,
      trayIconPath: windowIconPath(app.isPackaged, process.resourcesPath) ?? null,
      ensureCoreSession: () => ensureCoreReady(),
      rendererUrl: (session, route) =>
        process.env.MANGOO_WEB_URL
          ? `${process.env.MANGOO_WEB_URL}${route}`
          : rendererUrlForSession(session, route),
      applyWindowMaterial,
      openMainWindow: showOrCreateMainWindow,
      quitApplication: () => initiateApplicationExit(),
      onTrayContributionChanged: () => syncApplicationTray(),
      authorizeHostWindow: (event, channel) => canAccessDesktopIpc(roleForWebContents(event.sender), channel),
      extraRendererArguments: () => (isVisualHarnessEnabled() ? ["--mangoo-visual-harness=1"] : []),
      log: (level, message, data) => desktopLogger[level]("main", `[mangoo] ${message}`, data ?? "")
    })
  : null;
/** Login-item start (todo-notes "launch at login"): tray and pinned notes only. */
const launchedInBackground = process.argv.includes(BACKGROUND_LAUNCH_SWITCH);

// macOS delivers Finder "Open with" through open-file (queued until ready).
app.on("open-file", (event, filePath) => {
  if (!imageViewerHost) return;
  event.preventDefault();
  imageViewerHost.handleOpenFile(filePath);
});

function destroyApplicationTray(): void {
  if (appTray && !appTray.isDestroyed()) {
    appTray.destroy();
  }
  appTray = null;
}

function buildApplicationTrayIcon(iconPath: string) {
  const source = nativeImage.createFromPath(iconPath);
  if (source.isEmpty()) return null;
  const image = nativeImage.createEmpty();
  for (const scaleFactor of [1, 2, 3]) {
    const size = 16 * scaleFactor;
    image.addRepresentation({
      scaleFactor,
      width: size,
      height: size,
      buffer: source.resize({ width: size, height: size, quality: "best" }).toPNG()
    });
  }
  return image;
}

function syncApplicationTray(forceWanted = false): boolean {
  if (isQuitting) {
    destroyApplicationTray();
    return false;
  }
  const todoContribution = todoNotesHost?.trayContribution() ?? null;
  const wanted =
    forceWanted ||
    mainWindowHiddenToTray ||
    windowCloseAction.action === "minimize-to-tray" ||
    Boolean(todoContribution);
  const iconPath = windowIconPath(app.isPackaged, process.resourcesPath);
  if (!wanted || !iconPath) {
    destroyApplicationTray();
    return false;
  }
  if (!appTray || appTray.isDestroyed()) {
    const icon = buildApplicationTrayIcon(iconPath);
    if (!icon) {
      desktopLogger.warn("main", "[mangoo] application tray icon could not be loaded", { path: iconPath });
      return false;
    }
    appTray = new Tray(icon);
    appTray.on("click", () => {
      const contribution = todoNotesHost?.trayContribution() ?? null;
      const shouldShowMain =
        mainWindowHiddenToTray ||
        windowCloseAction.action === "minimize-to-tray" ||
        !mainWindow ||
        mainWindow.isDestroyed() ||
        !mainWindow.isVisible();
      if (shouldShowMain || !contribution) {
        void showOrCreateMainWindow();
      } else {
        contribution.onClick();
      }
    });
    appTray.on("double-click", () => {
      const contribution = todoNotesHost?.trayContribution() ?? null;
      if (mainWindowHiddenToTray || windowCloseAction.action === "minimize-to-tray" || !contribution) {
        void showOrCreateMainWindow();
      } else {
        contribution.onDoubleClick();
      }
    });
  }
  const template: MenuItemConstructorOptions[] = [
    { label: "显示主窗口", click: () => void showOrCreateMainWindow() }
  ];
  if (todoContribution) {
    template.push({ type: "separator" }, ...todoContribution.menuItems);
  }
  template.push(
    { type: "separator" },
    { label: "退出 Mangoo", click: () => initiateApplicationExit() }
  );
  appTray.setToolTip(todoContribution ? todoContribution.tooltip : "Mangoo");
  appTray.setContextMenu(Menu.buildFromTemplate(template));
  return true;
}

function initiateApplicationExit(closingWindow?: BrowserWindow): void {
  if (isQuitting) return;
  isQuitting = true;
  mainWindowHiddenToTray = false;
  destroyApplicationTray();
  imageViewerHost?.dispose();
  todoNotesHost?.dispose();
  closeAllSecondaryWindows();
  for (const win of BrowserWindow.getAllWindows()) {
    if (win === closingWindow || win.isDestroyed()) continue;
    win.destroy();
  }
  app.quit();
}

async function showOrCreateMainWindow(): Promise<void> {
  const window = mainWindow;
  if (window && !window.isDestroyed()) {
    mainWindowHiddenToTray = false;
    if (window.isMinimized()) window.restore();
    window.show();
    applyWindowMaterial(window);
    window.focus();
    syncApplicationTray();
    return;
  }
  await createWindow();
}

if (app.isPackaged) {
  app.on("second-instance", (_event, argv, workingDirectory) => {
    void (async () => {
      // Files opened from the OS go to the viewer when its plugin is enabled.
      if (imageViewerHost && (await imageViewerHost.handleSecondInstance(argv, workingDirectory))) return;
      await showOrCreateMainWindow();
    })().catch((error) => desktopLogger.warn("main", "[mangoo] second instance handling failed:", error));
  });
}

ipcMain.handle("mangoo:plugins-changed", async (event) => {
  requireDesktopIpcAccess(event, "mangoo:plugins-changed");
  await infiniteDesktop?.refresh();
  // Disabling a plugin that owns the active Library kind can close that Library.
  if (coreSession) {
    await refreshActiveLibraryNotifications(coreSession).catch((error) =>
      desktopLogger.warn("main", "[mangoo] notification Library refresh failed:", error)
    );
  }
  await imageViewerHost?.refresh();
  await todoNotesHost?.refresh();
  syncApplicationTray();
  return true;
});

if (hasSingleInstanceLock) app
  .whenReady()
  .then(async () => {
    void ensureNotificationService().catch((error) => {
      desktopLogger.warn("main", "[mangoo] notification service startup degraded:", error);
    });
    await prepareColdLibraryStartup({
      ensureCoreReady,
      prepareLibrary: maybeAutoAddRoot,
      publishPhase: pushLibraryPhase
    });
    // A launch that only opens image files shows just the viewer window, like
    // any standalone image viewer; every other launch opens the Library.
    const viewerLaunch = imageViewerHost ? await imageViewerHost.start() : { openedViewer: false };
    await todoNotesHost?.start();
    syncApplicationTray();
    // A login-item launch stays in the tray when the TODO plugin keeps one.
    const backgroundOnly = launchedInBackground && Boolean(todoNotesHost?.keepsAppAlive());
    if (!viewerLaunch.openedViewer && !backgroundOnly) await createWindow();
    app.on("browser-window-focus", () => { void wakeCoreSync("foreground"); });
    powerMonitor.on("resume", () => { void wakeCoreSync("foreground"); });
    powerMonitor.on("unlock-screen", () => { void wakeCoreSync("foreground"); });
    powerMonitor.on("lock-screen", () => infiniteDesktop?.invalidate());
    powerMonitor.on("suspend", () => infiniteDesktop?.invalidate());
    if (coreSession) void infiniteDesktop?.reconcileReceipts(coreSession).catch(error =>
      desktopLogger.warn("main", "[mangoo] workspace release pending:", error));
    emitMainStartupReady();
  })
  .catch(handleDesktopStartupFailure);

async function wakeCoreSync(reason: "foreground" | "network"): Promise<void> {
  const session = coreSession;
  if (!session) return;
  try {
    await fetch(`${session.baseUrl}/sync/wake?reason=${reason}`, {
      method: "POST",
      headers: { "x-mangoo-session": session.sessionToken }
    });
  } catch (error) {
    desktopLogger.warn("main", "[mangoo] sync wake failed:", error);
  }
}

function handleDesktopStartupFailure(error: unknown): void {
  desktopLogger.error("main", "[mangoo] desktop startup failed:", error);
  requestDesktopShutdown(1);
}

function requestDesktopShutdown(exitCode: number): void {
  if (shutdownFinalized || shutdownPromise) return;
  const shutdown = coreLifecycleQueue.shutdown(async () => {
    const generation = coreLifecycleQueue.currentGeneration;
    const session = coreSession;
    await runRecoverableNotificationShutdown({
      quiesceNotifications: quiesceNotificationRuntime,
      stopCore: stopDesktopCoreProcesses,
      restoreNotifications: () =>
        restoreNotificationsAfterFailedCoreStop(session, generation),
      closeNotifications: closeNotificationRuntime
    });
    await desktopLogger.close();
    pendingCoreProcess = null;
    coreProcess = null;
    coreReadyPromise = null;
    coreSession = null;
    shutdownFinalized = true;
    app.exit(exitCode);
  });
  shutdownPromise = shutdown;
  void shutdown.catch((error) => {
    desktopLogger.error("main", "[mangoo] Core shutdown failed; retaining process for retry:", error);
    if (shutdownPromise === shutdown) shutdownPromise = null;
  });
}

async function maybeAutoAddRoot(session: CoreSession): Promise<void> {
  const target = process.env.MANGOO_AUTO_ADD_ROOT?.trim();
  if (!target) return;
  try {
    let bootstrapRootId: number | null = null;
    const activeResponse = await fetch(`${session.baseUrl}/libraries/active`, {
      headers: {
        "x-mangoo-session": session.sessionToken
      }
    });
    if (!activeResponse.ok) {
      const text = await activeResponse.text();
      desktopLogger.warn(
        "main",
        `[mangoo] MANGOO_AUTO_ADD_ROOT could not read active Library (${activeResponse.status}): ${text}`
      );
      return;
    }
    const active = (await activeResponse.json()) as {
      library?: unknown;
      contextRevision?: unknown;
    };
    if (typeof active.contextRevision !== "number") {
      desktopLogger.warn("main", "[mangoo] MANGOO_AUTO_ADD_ROOT active Library revision is unavailable");
      return;
    }
    let contextRevision = active.contextRevision;
    if (active.library == null) {
      // MANGOO_AUTO_ADD_ROOT is a development/visual-harness seam. Host mode no
      // longer creates an implicit Default catalog, so establish an explicit
      // managed Library before adding the fixture's existing media directory.
      const placementBase =
        process.env.MANGOO_AUTO_LIBRARY_BASE?.trim() ||
        path.join(path.dirname(target), ".mangoo-managed-library");
      const databasePath = path.join(placementBase, "Database");
      const defaultContentPath = path.join(placementBase, "Files");
      const contentRoots = [{ path: defaultContentPath, createIfMissing: true }];
      const libraryName = path.basename(target) || "Development Library";
      const preflightResponse = await fetch(`${session.baseUrl}/libraries/preflight`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-mangoo-session": session.sessionToken
        },
        body: JSON.stringify({ name: libraryName, databasePath, contentRoots })
      });
      if (!preflightResponse.ok) {
        const text = await preflightResponse.text();
        desktopLogger.warn(
          "main",
          `[mangoo] MANGOO_AUTO_ADD_ROOT preflight failed (${preflightResponse.status}): ${text}`
        );
        return;
      }
      const preflight = (await preflightResponse.json()) as {
        ok?: unknown;
        preflightToken?: unknown;
      };
      if (preflight.ok !== true) {
        desktopLogger.warn("main", "[mangoo] MANGOO_AUTO_ADD_ROOT managed Library preflight was rejected");
        return;
      }
      const createResponse = await fetch(`${session.baseUrl}/libraries`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-mangoo-session": session.sessionToken
        },
        body: JSON.stringify({
          name: libraryName,
          databasePath,
          contentRoots,
          initialMode: "local-only",
          preflightToken:
            typeof preflight.preflightToken === "string" ? preflight.preflightToken : null,
          activate: true
        })
      });
      if (!createResponse.ok) {
        const text = await createResponse.text();
        desktopLogger.warn(
          "main",
          `[mangoo] MANGOO_AUTO_ADD_ROOT Library creation failed (${createResponse.status}): ${text}`
        );
        return;
      }
      await createResponse.json();
      const refreshedActiveResponse = await fetch(`${session.baseUrl}/libraries/active`, {
        headers: { "x-mangoo-session": session.sessionToken }
      });
      if (!refreshedActiveResponse.ok) {
        desktopLogger.warn("main", "[mangoo] MANGOO_AUTO_ADD_ROOT could not refresh created Library context");
        return;
      }
      const refreshedActive = (await refreshedActiveResponse.json()) as { contextRevision?: unknown };
      if (typeof refreshedActive.contextRevision !== "number") {
        desktopLogger.warn("main", "[mangoo] MANGOO_AUTO_ADD_ROOT created Library revision is unavailable");
        return;
      }
      contextRevision = refreshedActive.contextRevision;
      const rootsResponse = await fetch(`${session.baseUrl}/roots`, {
        headers: { "x-mangoo-session": session.sessionToken }
      });
      if (rootsResponse.ok) {
        const roots = (await rootsResponse.json()) as { items?: Array<{ id?: unknown; path?: unknown }> };
        const normalizedDefaultContentPath = path.resolve(defaultContentPath).toLowerCase();
        const bootstrapRoot = roots.items?.find(
          (item) =>
            typeof item.id === "number" &&
            typeof item.path === "string" &&
            path.resolve(item.path).toLowerCase() === normalizedDefaultContentPath
        );
        bootstrapRootId = typeof bootstrapRoot?.id === "number" ? bootstrapRoot.id : null;
      }
    }
    const response = await fetch(`${session.baseUrl}/roots`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mangoo-session": session.sessionToken,
        "x-mangoo-context-revision": String(contextRevision)
      },
      body: JSON.stringify({ path: target, displayName: path.basename(target) })
    });
    if (!response.ok) {
      const text = await response.text();
      desktopLogger.warn("main", `[mangoo] MANGOO_AUTO_ADD_ROOT addRoot failed (${response.status}): ${text}`);
    } else {
      const addedRoot = (await response.json()) as { rootId?: unknown };
      const runId = isVisualHarnessEnabled() ? visualHarnessRunId() : null;
      const receipt = runId
        ? createHash("sha256").update(JSON.stringify([runId, target])).digest("hex").slice(0, 24)
        : null;
      desktopLogger.info("main", receipt ? `[mangoo] auto-added root ${receipt}` : "[mangoo] auto-added root");
      // The harness creates an empty Files root alongside Database. The
      // development harness adds an existing media tree instead; retire the
      // empty bootstrap root before the renderer loads so it opens the fixture
      // users asked the harness to exercise, not an empty storage directory.
      if (bootstrapRootId === null && typeof addedRoot.rootId === "number") {
        const rootsResponse = await fetch(`${session.baseUrl}/roots`, {
          headers: { "x-mangoo-session": session.sessionToken }
        });
        if (rootsResponse.ok) {
          const roots = (await rootsResponse.json()) as { items?: Array<{ id?: unknown }> };
          const onlyOtherRoot = roots.items?.find(
            (item) => typeof item.id === "number" && item.id !== addedRoot.rootId
          );
          bootstrapRootId = typeof onlyOtherRoot?.id === "number" ? onlyOtherRoot.id : null;
        }
      }
      if (bootstrapRootId !== null) {
        let retireResponse: Response | null = null;
        const deadline = Date.now() + 5_000;
        do {
          retireResponse = await fetch(`${session.baseUrl}/roots/${bootstrapRootId}`, {
            method: "DELETE",
            headers: {
              "x-mangoo-session": session.sessionToken,
              "x-mangoo-context-revision": String(contextRevision)
            }
          });
          if (retireResponse.ok || retireResponse.status !== 500 || Date.now() >= deadline) break;
          await retireResponse.text();
          await new Promise((resolve) => setTimeout(resolve, 50));
        } while (true);
        if (retireResponse === null || !retireResponse.ok) {
          const text = await retireResponse.text();
          desktopLogger.warn(
            "main",
            `[mangoo] MANGOO_AUTO_ADD_ROOT could not retire bootstrap root (${retireResponse.status}): ${text}`
          );
        } else {
          const deadline = Date.now() + 10_000;
          while (Date.now() < deadline) {
            const rootsResponse = await fetch(`${session.baseUrl}/roots`, {
              headers: { "x-mangoo-session": session.sessionToken }
            });
            if (rootsResponse.ok) {
              const roots = (await rootsResponse.json()) as { items?: Array<{ id?: unknown }> };
              if (!roots.items?.some((item) => item.id === bootstrapRootId)) break;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }
      }
    }
  } catch (error) {
    desktopLogger.warn("main", "[mangoo] MANGOO_AUTO_ADD_ROOT request failed:", error);
  }
}

app.on("window-all-closed", () => {
  if (isQuitting) {
    app.quit();
    return;
  }
  // Keep Mangoo running headless only when hidden to tray or started as a background login item.
  if (mainWindowHiddenToTray || (launchedInBackground && todoNotesHost?.keepsAppAlive())) return;
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    void createWindow();
  }
});

app.on("before-quit", (event) => {
  isQuitting = true;
  mainWindowHiddenToTray = false;
  destroyApplicationTray();
  oauthReturnFocusEntitlements.clear();
  imageViewerHost?.dispose();
  todoNotesHost?.dispose();
  // Persist window state synchronously before tearing Core down. The
  // `persisted` guard prevents the second `before-quit` (after `app.exit`)
  // from re-entering this branch — Node would otherwise double-stop Core
  // and double-flush the JSON.
  if (!persisted) {
    event.preventDefault();
    persisted = true;
    if (persistDebounceTimer) {
      clearTimeout(persistDebounceTimer);
      persistDebounceTimer = null;
    }
    void (async () => {
      try {
        if (infiniteDesktop) {
          await withShutdownTimeout(infiniteDesktop.close(), 2_500);
        }
        await withShutdownTimeout(persistWindowState(), 2_500);
      } catch (error) {
        desktopLogger.warn("main", "[mangoo] window state persistence failed during shutdown:", error);
      } finally {
        requestDesktopShutdown(0);
      }
    })();
    return;
  }

  if (shutdownFinalized) return;
  event.preventDefault();
  requestDesktopShutdown(0);
});
