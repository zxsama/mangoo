import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  getDesktopBridge,
  notifyDesktopShellReady,
  subscribeNonClientPointerDown
} from "./core/desktop";
import { applyInterfaceStyleVariables, readInterfaceStyle } from "./design/liquid-glass";
import {
  OVERLAY_NON_CLIENT_POINTER_DOWN_EVENT,
  OverlayProvider,
  TooltipShortcutProvider
} from "./design/overlays";
import { installSyncWakeBridge, queryClient } from "./core/queryClient";
import {
  formatShortcutDisplay,
  useShortcutBindings,
  type ShortcutActionId
} from "./features/shortcuts/shortcutBindings";
import "./styles.css";
import "./design/overlays/overlay.css";

// Apply persisted material variables before any role-specific dynamic import or
// first paint. Hooks keep them current after mount; this closes the blank default
// CSS frame that used to appear before Settings/Plugins initialized.
applyInterfaceStyleVariables(readInterfaceStyle());
installSyncWakeBridge();

function ApplicationProviders({ children }: { children: React.ReactNode }) {
  const { bindings } = useShortcutBindings();
  const resolveShortcut = React.useCallback(
    (actionId: string) => {
      const raw = bindings[actionId as ShortcutActionId];
      return raw ? formatShortcutDisplay(raw) : null;
    },
    [bindings]
  );
  const shortcutRevision = React.useMemo(() => JSON.stringify(bindings), [bindings]);

  React.useEffect(
    () =>
      subscribeNonClientPointerDown(() => {
        window.dispatchEvent(new Event(OVERLAY_NON_CLIENT_POINTER_DOWN_EVENT));
      }),
    []
  );

  return (
    <QueryClientProvider client={queryClient}>
      <TooltipShortcutProvider
        resolveShortcut={resolveShortcut}
        shortcutRevision={shortcutRevision}
      >
        <OverlayProvider>{children}</OverlayProvider>
      </TooltipShortcutProvider>
    </QueryClientProvider>
  );
}

// Secondary OS windows load this same bundle with a role + matching hash route.
// Hash detection also gives browser builds a safe named-window fallback.
const windowRole = getDesktopBridge()?.windowRole;
const isSettingsWindow =
  window.location.hash.startsWith("#/settings") || windowRole === "settings";
const isPluginsWindow =
  window.location.hash.startsWith("#/plugins") || windowRole === "plugins";
const isNotificationsWindow =
  window.location.hash.startsWith("#/notifications") || windowRole === "notifications";
// Host-engine plugin windows: the built-in image viewer (com.mangoo.image-viewer)
// and its standalone settings window. Settings is matched first: its route
// shares the viewer's prefix.
const isImageViewerSettingsWindow =
  window.location.hash.startsWith("#/image-viewer-settings") || windowRole === "image-viewer-settings";
const isImageViewerWindow =
  !isImageViewerSettingsWindow && (window.location.hash.startsWith("#/image-viewer") || windowRole === "image-viewer");
// TODO notes (com.mangoo.todo-notes): the notes window and each pinned note.
const isTodoStickyWindow = window.location.hash.startsWith("#/todo-sticky") || windowRole === "todo-sticky";
// Settings first: its route shares the notes window's prefix.
const isTodoSettingsWindow = window.location.hash.startsWith("#/todo-notes-settings") || windowRole === "todo-notes-settings";
const isTodoNotesWindow = !isTodoStickyWindow && !isTodoSettingsWindow && (window.location.hash.startsWith("#/todo-notes") || windowRole === "todo-notes");

if (isTodoSettingsWindow) {
  void import("@mangoo/plugin-todo-notes/web").then(({ TodoSettingsWindow }) => {
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <ApplicationProviders><TodoSettingsWindow /></ApplicationProviders>
      </React.StrictMode>
    );
  });
} else if (isTodoStickyWindow) {
  void import("@mangoo/plugin-todo-notes/web").then(({ TodoStickyWindow }) => {
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <ApplicationProviders><TodoStickyWindow /></ApplicationProviders>
      </React.StrictMode>
    );
  });
} else if (isTodoNotesWindow) {
  void import("@mangoo/plugin-todo-notes/web").then(({ TodoNotesWindow }) => {
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <ApplicationProviders><TodoNotesWindow /></ApplicationProviders>
      </React.StrictMode>
    );
  });
} else if (isImageViewerSettingsWindow) {
  void import("@mangoo/plugin-image-viewer/web").then(({ ImageViewerSettingsWindow }) => {
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <ApplicationProviders><ImageViewerSettingsWindow /></ApplicationProviders>
      </React.StrictMode>
    );
  });
} else if (isImageViewerWindow) {
  void import("@mangoo/plugin-image-viewer/web").then(({ ImageViewerWindow }) => {
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <ApplicationProviders><ImageViewerWindow /></ApplicationProviders>
      </React.StrictMode>
    );
  });
} else if (isNotificationsWindow) {
  void import("./features/notifications/NotificationWindow").then(({ NotificationWindow }) => {
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <ApplicationProviders><NotificationWindow /></ApplicationProviders>
      </React.StrictMode>
    );
  });
} else if (isPluginsWindow) {
  void import("./features/plugins/PluginsWindow").then(({ PluginsWindow }) => {
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <ApplicationProviders><PluginsWindow /></ApplicationProviders>
      </React.StrictMode>
    );
  });
} else if (isSettingsWindow) {
  void import("./features/settings/SettingsWindow").then(({ SettingsWindow }) => {
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <ApplicationProviders><SettingsWindow /></ApplicationProviders>
      </React.StrictMode>
    );
  });
} else {
  void notifyDesktopShellReady();
  void import("./app/App").then(({ App }) => {
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <ApplicationProviders><App /></ApplicationProviders>
      </React.StrictMode>
    );
    preloadSecondaryWindowRenderers();
  });
}

function preloadSecondaryWindowRenderers() {
  const preload = () => {
    void import("./features/plugins/PluginsWindow");
    void import("./features/settings/SettingsWindow");
    void import("./features/notifications/NotificationWindow");
  };
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(preload, { timeout: 1200 });
  } else {
    window.setTimeout(preload, 0);
  }
}
