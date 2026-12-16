import type { HostPluginProjection } from "@mangoo/core-client";
import { openPluginsWindow } from "../../core/desktop";

const requestKey = "mangoo:show-sync-folder";
const maxAge = 30_000;

// The window may already be mounted or may subscribe only after discovery.
export async function openFolderSyncPanel() {
  try {
    localStorage.setItem(requestKey, String(Date.now()));
  } catch {
    /* Storage can be disabled in Web mode. */
  }
  return openPluginsWindow();
}

export function listenForFolderSyncPanel(plugins: HostPluginProjection[], select: (id: string) => void) {
  const plugin = plugins.find((item) => item.requestedPermissions.some((p) => p.kind === "sync-folder"));
  if (!plugin) return;
  function consume() {
    try {
      const issued = Number(localStorage.getItem(requestKey));
      if (!issued) return;
      localStorage.removeItem(requestKey);
      if (Date.now() - issued <= maxAge) select(plugin!.pluginId);
    } catch {
      /* The user can still select the panel in the plugin list. */
    }
  }
  const changed = (event: StorageEvent) => {
    if (event.key === requestKey && event.newValue) consume();
  };
  window.addEventListener("storage", changed);
  consume();
  return () => window.removeEventListener("storage", changed);
}
