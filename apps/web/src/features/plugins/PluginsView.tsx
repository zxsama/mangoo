import { useMemo, useState } from "react";
import type { HostPluginProjection, PluginCapability, PluginRuntimeState } from "@mangoo/core-client";
import { AlertTriangle } from "../../design/icons";
import { MediaLoadingRing } from "../loading/MediaLoadingRing";
import { LiquidGlassButton, LiquidGlassSurface } from "../../design/liquid-glass";
import { SearchField } from "../../design/SearchField";
import { ModalSurface, OverlayDialogActions, OverlayDialogBody, OverlayDialogHeader } from "../../design/overlays";
import { PluginCard } from "./PluginCard";
import { PluginDetail } from "./PluginDetail";
import { presentationCapability } from "./pluginPresentation";
import { usePluginsData } from "./usePluginsData";

const CAPABILITY_SEARCH_LABEL: Record<PluginCapability, string> = {
  "infinite-desktop.v1": "无限桌面",
  "sync-provider.v1": "资源库同步",
  "file-decoder.v1": "文件解析",
  "image-viewer.v1": "看图",
  "todo-notes.v1": "便笺",
  "notebook.v1": "笔记库",
  "manga-translator.v1": "漫画翻译"
};

const STATUS_SEARCH_LABEL: Record<PluginRuntimeState, string> = {
  disabled: "已停用",
  stopping: "停止中",
  "permission-required": "待授权",
  starting: "启动中",
  ready: "运行中",
  degraded: "运行异常",
  "crashed-backoff": "待重试",
  incompatible: "不兼容",
  "configuration-required": "待设置"
};

function matchesPluginQuery(plugin: HostPluginProjection, tokens: readonly string[]): boolean {
  const capability = presentationCapability(plugin);
  const capabilityLabels = [
    ...plugin.capabilities,
    ...(capability ? [capability] : [])
  ].flatMap((entry) => [entry, CAPABILITY_SEARCH_LABEL[entry] ?? ""]);

  const haystack = [
    plugin.name,
    plugin.pluginId,
    `v${plugin.selectedVersion}`,
    plugin.runtimeState,
    STATUS_SEARCH_LABEL[plugin.runtimeState] ?? "",
    plugin.enabledIntent ? "已启用 enabled" : "已停用 disabled",
    plugin.compatibilityReason ?? "",
    plugin.lastErrorDetail ?? "",
    ...capabilityLabels
  ]
    .join(" ")
    .toLowerCase();

  return tokens.every((token) => haystack.includes(token));
}

export function PluginsView() {
  const plugins = usePluginsData();
  const [query, setQuery] = useState("");
  const trimmedQuery = query.trim();
  const selected = plugins.selectedPlugin;
  const totalCount = plugins.plugins.length;
  const enabledCount = plugins.plugins.filter((plugin) => plugin.enabledIntent).length;

  const filteredPlugins = useMemo(() => {
    if (!trimmedQuery) return plugins.plugins;
    const tokens = trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return plugins.plugins;
    return plugins.plugins.filter((plugin) => matchesPluginQuery(plugin, tokens));
  }, [plugins.plugins, trimmedQuery]);

  return (
    <section className="workspace simple-workspace" aria-label="Plugins workbench">
      <div className="plugins-body">
        <div className="plugins-layout">
          <aside className="plugins-sidebar">
            <div className="plugins-list-heading">
              <h2>
                已安装{" "}
                <span>
                  {trimmedQuery ? `${filteredPlugins.length} / ${totalCount}` : totalCount}
                </span>
              </h2>
              <span>已启用 {enabledCount}</span>
            </div>
            {totalCount > 0 ? (
              <div className="plugins-search-wrap">
                <SearchField
                  ariaLabel="搜索已安装的插件"
                  onChange={setQuery}
                  placeholder="搜索插件名称、功能或状态…"
                  value={query}
                />
              </div>
            ) : null}
            {plugins.error ? (
              <div className="plugins-error" role="alert">
                <AlertTriangle aria-hidden="true" size={14} />
                <span>{plugins.error}</span>
              </div>
            ) : null}

            {plugins.lastDiscovery && plugins.lastDiscovery.errors.length > 0 ? (
              <div className="plugins-discovery-errors" role="alert">
                <AlertTriangle aria-hidden="true" size={14} />
                <span className="plugins-discovery-summary">
                  有 {plugins.lastDiscovery.errors.length} 个插件未能加载。
                </span>
              </div>
            ) : null}

            <div
              aria-label="已安装的插件"
              aria-orientation="vertical"
              className="plugins-list"
              role="tablist"
            >
              {plugins.loading && totalCount === 0 ? (
                <div aria-label="Refreshing plugins" className="empty-panel empty-panel-busy" role="status">
                  <MediaLoadingRing size={18} />
                </div>
              ) : totalCount === 0 ? (
                <div className="plugins-empty">
                  <p className="plugins-empty-title">尚未发现插件</p>
                  <p className="plugins-empty-hint">
                    内置插件会自动显示在这里。
                  </p>
                </div>
              ) : filteredPlugins.length === 0 ? (
                <div className="plugins-search-empty" role="status">
                  <p>未找到与“{trimmedQuery}”匹配的插件</p>
                  <LiquidGlassButton onClick={() => setQuery("")} type="button">
                    清空搜索
                  </LiquidGlassButton>
                </div>
              ) : (
                filteredPlugins.map((plugin) => (
                  <PluginCard
                    key={plugin.pluginId}
                    onSelect={() => plugins.selectPlugin(plugin.pluginId)}
                    plugin={plugin}
                    selected={plugins.selectedPluginId === plugin.pluginId}
                  />
                ))
              )}
            </div>
          </aside>
          <LiquidGlassSurface
            as="div"
            className="plugins-detail-pane"
            key={selected?.pluginId}
            interactive
            scrollable
            tone="panel"
          >
            {selected ? (
              <PluginDetail
                busy={plugins.busyPluginIds.has(selected.pluginId)}
                onApprovePermissions={() => void plugins.approvePermissions(selected.pluginId)}
                onToggleEnabled={() => {
                  if (selected.enabledIntent) {
                    void plugins.disable(selected.pluginId);
                  } else {
                    void plugins.enable(selected.pluginId);
                  }
                }}
                onRetry={() => void plugins.retry(selected.pluginId)}
                onRemove={() => void plugins.remove(selected.pluginId)}
                onRefresh={plugins.refresh}
                plugin={selected}
              />
            ) : (
              <div className="plugins-detail-empty">
                {totalCount === 0
                  ? "安装后，插件会自动显示在这里。"
                  : "选择插件以查看功能和权限。"}
              </div>
            )}
          </LiquidGlassSurface>
        </div>
      </div>
      <ModalSurface
        ariaDescribedBy="plugin-removal-error-description"
        ariaLabelledBy="plugin-removal-error-title"
        id="plugin-removal-error-dialog"
        onDismiss={plugins.dismissRemovalError}
        open={Boolean(plugins.removalError)}
        role="alertdialog"
        rootId="library"
      >
        <OverlayDialogHeader
          description="需要先解除使用关系"
          descriptionId="plugin-removal-error-description"
          title="无法移除插件"
          titleId="plugin-removal-error-title"
        />
        <OverlayDialogBody>
          <p className="overlay-dialog-text">{plugins.removalError}</p>
        </OverlayDialogBody>
        <OverlayDialogActions>
          <LiquidGlassButton onClick={plugins.dismissRemovalError} tone="primary" type="button">知道了</LiquidGlassButton>
        </OverlayDialogActions>
      </ModalSurface>
    </section>
  );
}
