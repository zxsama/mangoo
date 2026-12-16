import type { HostPluginProjection, PluginCapability } from "@mangoo/core-client";

const bundledCapabilities = new Map<string, PluginCapability>([
  ["com.mangoo.image-viewer", "image-viewer.v1"],
  ["com.mangoo.todo-notes", "todo-notes.v1"],
  ["com.mangoo.notebook", "notebook.v1"],
  ["com.mangoo.infinite-desktop", "infinite-desktop.v1"],
  ["com.mangoo.ppm-decoder", "file-decoder.v1"]
]);

// The runtime reports active capabilities only. A stopped plugin still needs a recognizable icon.
export function presentationCapability(plugin: HostPluginProjection): PluginCapability | undefined {
  return (
    plugin.capabilities[0] ??
    (plugin.requestedPermissions.some((permission) => permission.kind === "sync-folder")
      ? "sync-provider.v1"
      : bundledCapabilities.get(plugin.pluginId))
  );
}

export function orderPlugins(plugins: HostPluginProjection[]) {
  return plugins
    .slice()
    .sort((a, b) => Number(a.pluginId === "com.mangoo.fake-sync") - Number(b.pluginId === "com.mangoo.fake-sync"));
}
