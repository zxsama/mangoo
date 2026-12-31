export type DesktopIpcWindowRole = "main" | "settings" | "plugins" | "notifications" | "image-viewer" | "todo-notes";

const ALL_WINDOW_ROLES = new Set<DesktopIpcWindowRole>([
  "main",
  "settings",
  "plugins",
  "notifications",
  // The Host-engine image viewer window owns frameless chrome too. Its own
  // feature channels are authorized by the plugin host, not this table.
  "image-viewer",
  // TODO notes windows (main notes window and pinned notes), likewise.
  "todo-notes"
]);
const PRIVILEGED_WINDOW_ROLES = new Set<DesktopIpcWindowRole>([
  "main",
  "settings",
  "plugins"
]);
const MAIN_WINDOW_ONLY = new Set<DesktopIpcWindowRole>(["main"]);
const NOTIFICATION_PLUGIN_CHANNELS = new Set(["mangoo:notification-plugin-entries", "mangoo:open-notification-plugin-view"]);

const COMMON_WINDOW_CHANNELS = new Set([
  "mangoo:window-minimize",
  "mangoo:window-maximize",
  "mangoo:window-close",
  "mangoo:window-is-maximized",
  "mangoo:window-is-fullscreen",
  "mangoo:window-set-fullscreen",
  "mangoo:window-get-bounds",
  "mangoo:window-set-position",
  "mangoo:window-begin-drag",
  "mangoo:window-drag-move",
  "mangoo:window-end-drag"
]);
const MAIN_ONLY_CHANNELS = new Set([
  "mangoo:shell-ready",
  "mangoo:choose-catalog",
  "mangoo:web-preview",
  "mangoo:web-preview-cover",
  "mangoo:shell-start-drag"
]);
const SETTINGS_ONLY_CHANNELS = new Set([
  "mangoo:get-keep-acrylic-when-inactive",
  "mangoo:set-keep-acrylic-when-inactive",
  "mangoo:get-main-window-close-action",
  "mangoo:set-main-window-close-action"
]);
const LIBRARY_MANAGEMENT_CHANNELS = new Set(["mangoo:resolve-library-creation-paths", "mangoo:library-context-settled"]);
const PRIVILEGED_CHANNELS = new Set([
  "mangoo:pick-folder",
  "mangoo:diagnostics",
  "mangoo:shell-reveal-path",
  "mangoo:shell-open-path",
  "mangoo:shell-open-external-url",
  "mangoo:open-plugin-external-link",
  "mangoo:request-oauth-return-focus",
  "mangoo:clipboard-write-text",
  "mangoo:open-settings-window",
  "mangoo:close-settings-window",
  "mangoo:open-plugins-window",
  "mangoo:close-plugins-window",
  "mangoo:get-library-load-phase",
  "mangoo:retry-library-load",
  "mangoo:pick-new-library-path",
  // Generic Host-engine plugin reconcile after a plugin lifecycle mutation.
  "mangoo:plugins-changed",
  // Image viewer plugin: association management and Library "open in viewer".
  "mangoo:image-viewer:association-status",
  "mangoo:image-viewer:set-association",
  "mangoo:image-viewer:open-default-apps-settings",
  "mangoo:image-viewer:open-files",
  // TODO notes plugin: open the notes window and manage its Desktop settings.
  "mangoo:todo-notes:open-window",
  "mangoo:todo-notes:status",
  "mangoo:todo-notes:get-settings",
  "mangoo:todo-notes:set-settings",
  "mangoo:todo-notes:open-settings"
]);

export function canAccessDesktopIpc(
  role: DesktopIpcWindowRole | null,
  channel: string
): boolean {
  if (!role) return false;
  if (NOTIFICATION_PLUGIN_CHANNELS.has(channel)) return role === "notifications";
  if (COMMON_WINDOW_CHANNELS.has(channel)) return ALL_WINDOW_ROLES.has(role);
  if (MAIN_ONLY_CHANNELS.has(channel)) return MAIN_WINDOW_ONLY.has(role);
  if (SETTINGS_ONLY_CHANNELS.has(channel)) return role === "settings";
  if (LIBRARY_MANAGEMENT_CHANNELS.has(channel)) return role === "main" || role === "settings";
  if (PRIVILEGED_CHANNELS.has(channel)) return PRIVILEGED_WINDOW_ROLES.has(role);
  return false;
}

export function assertDesktopIpcAccess(
  role: DesktopIpcWindowRole | null,
  channel: string
): asserts role is DesktopIpcWindowRole {
  if (!canAccessDesktopIpc(role, channel)) {
    throw new Error(`Desktop IPC access denied for ${role ?? "unknown"}: ${channel}`);
  }
}

const MAX_EXTERNAL_HTTP_URL_LENGTH = 8192;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export function parseSafeExternalHttpUrl(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_EXTERNAL_HTTP_URL_LENGTH ||
    CONTROL_CHAR_PATTERN.test(trimmed)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.hostname.length === 0) return null;
  return parsed.toString();
}
