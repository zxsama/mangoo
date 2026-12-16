import { Database, Loader2, Trash2 } from "../../design/icons";
import { DisclosureSummary } from "../../design/SectionDisclosure";
import type { HostPluginProjection, PluginCapability } from "@mangoo/core-client";
import { LiquidGlassButton } from "../../design/liquid-glass";
import { presentationCapability } from "./pluginPresentation";
import { StatusPill } from "./StatusPill";
import { SyncFolderPanel } from "./SyncFolderPanel";
import { PluginAccountSetup } from "./PluginAccountSetup";
import { pluginPanelId, pluginTabId } from "./PluginCard";
import { PluginContributionsSlot } from "./PluginContributionsSlot";
import { HostPluginPanel, permissionLabel } from "./hostPlugins";

interface PluginDetailProps {
  plugin: HostPluginProjection;
  busy: boolean;
  onApprovePermissions: () => void;
  onToggleEnabled: () => void;
  onRetry: () => void;
  onRemove: () => void;
  onRefresh: () => void | Promise<void>;
}

const CAPABILITY_LABEL: Record<PluginCapability, string> = {
  "infinite-desktop.v1": "无限桌面",
  "sync-provider.v1": "资源库同步",
  "file-decoder.v1": "文件解析",
  "image-viewer.v1": "看图",
  "todo-notes.v1": "便笺",
  "notebook.v1": "笔记库"
};

function Permissions({ plugin }: Pick<PluginDetailProps, "plugin">) {
  if (!plugin.requestedPermissions.length) return <div className="plugin-detail-empty">未请求额外权限。</div>;
  return (
    <ul className="plugin-permission-list">
      {plugin.requestedPermissions.map((permission, index) => (
        <li key={`${permission.kind}-${index}`}>{permissionLabel(permission)}</li>
      ))}
    </ul>
  );
}

export function PluginDetail({
  plugin,
  busy,
  onApprovePermissions,
  onToggleEnabled,
  onRetry,
  onRemove,
  onRefresh
}: PluginDetailProps) {
  const folderPermission = plugin.requestedPermissions.find((permission) => permission.kind === "sync-folder");
  const hasSetup =
    !folderPermission &&
    !plugin.contributions?.ui &&
    Boolean(plugin.contributions?.configuration.length || plugin.contributions?.authentication);
  const toggleDisabled = busy || plugin.runtimeState === "incompatible" || plugin.runtimeState === "stopping";
  const toggleUnavailable = plugin.runtimeState === "incompatible";
  const toggleLabel = plugin.enabledIntent ? "停用插件" : "启用插件";

  return (
    <section
      aria-labelledby={pluginTabId(plugin.pluginId)}
      className="plugin-detail"
      id={pluginPanelId(plugin.pluginId)}
      role="tabpanel"
    >
      <header className="plugin-detail-header">
        <div className="plugin-detail-heading">
          <div className="plugin-detail-titles">
            <div className="plugin-detail-title">{plugin.name}</div>
            <div className="plugin-detail-subtitle">
              <span>v{plugin.selectedVersion}</span>
              {!hasSetup && (
                <StatusPill status={plugin.runtimeState} title={plugin.lastErrorDetail ?? undefined} />
              )}
            </div>
          </div>
          <div className="plugin-detail-enable-row">
            <span>启用插件</span>
            <label
              aria-busy={busy || undefined}
              aria-disabled={toggleDisabled}
              className={`plugin-toggle${plugin.enabledIntent ? " on" : ""}${toggleUnavailable ? " disabled" : ""}${toggleDisabled && !toggleUnavailable ? " busy" : ""}`}
              title={
                plugin.runtimeState === "incompatible" ? (plugin.compatibilityReason ?? "插件不兼容") : toggleLabel
              }
            >
              <input
                aria-label={toggleLabel}
                checked={plugin.enabledIntent}
                disabled={toggleUnavailable}
                onChange={() => {
                  if (toggleDisabled) return;
                  onToggleEnabled();
                }}
                type="checkbox"
              />
              <span aria-hidden="true" className="plugin-toggle-track">
                <span className="plugin-toggle-thumb" />
              </span>
              {busy ? <Loader2 aria-hidden="true" className="plugin-toggle-busy spin" size={12} /> : null}
            </label>
          </div>
        </div>
        {presentationCapability(plugin) === "infinite-desktop.v1" && (
          <p className="plugin-detail-description">
            从主窗口的资源库菜单进入无限桌面，收纳窗口、整理布局或切换工作区。
          </p>
        )}
        {presentationCapability(plugin) === "file-decoder.v1" && !plugin.contributions?.ui && (
          <p className="plugin-detail-description">为支持的文件生成缩略图和预览，浏览资源库时自动使用。</p>
        )}
        {plugin.pluginId === "com.mangoo.fake-sync" && (
          <p className="plugin-detail-description">供本机开发测试使用。要在设备间同步，请选择 Syncthing 文件夹同步。</p>
        )}
        {plugin.compatibilityReason && (
          <p className="plugin-detail-warning" role="status">
            {plugin.compatibilityReason}
          </p>
        )}
      </header>

      {plugin.permissionRequired && !hasSetup && (
        <section className="plugin-detail-section plugin-access" aria-label="插件授权">
          <h3>需要以下权限</h3>
          <Permissions plugin={plugin} />
          <div className="plugin-action-row">
            <LiquidGlassButton
              className="plugin-action"
              disabled={busy}
              onClick={onApprovePermissions}
              tone="primary"
              type="button"
            >
              允许所列权限
            </LiquidGlassButton>
          </div>
        </section>
      )}
      {(plugin.runtimeState === "crashed-backoff" || plugin.runtimeState === "degraded") && (
        <div className="plugin-primary-actions">
          <span className="plugin-detail-warning">插件运行异常，可在技术信息中查看原因。</span>
          <LiquidGlassButton className="plugin-action" disabled={busy} onClick={onRetry} type="button">
            重新启动
          </LiquidGlassButton>
        </div>
      )}
      {folderPermission && (
        <SyncFolderPanel plugin={plugin} field={folderPermission.field} onRefresh={onRefresh} />
      )}
      {hasSetup ? (
        <div className="plugin-detail-section plugin-detail-primary-section">
          <PluginAccountSetup key={plugin.pluginId} pluginId={plugin.pluginId} onChanged={onRefresh} />
        </div>
      ) : null}
      <PluginContributionsSlot slot="plugin-detail" pluginId={plugin.pluginId} />
      <HostPluginPanel plugin={plugin} />

      <details className="plugin-disclosure plugin-technical-details">
        <DisclosureSummary label="技术信息" />
        <div className="plugin-disclosure-body">
          <div className="plugin-detail-section">
            <div className="plugin-detail-section-title">提供功能</div>
            {plugin.capabilities.length === 0 ? (
              <div className="plugin-detail-empty">当前没有运行中的功能。</div>
            ) : (
              <div className="plugin-capability-chips">
                {plugin.capabilities.map((capability) => (
                  <span className="plugin-capability-chip" key={capability}>
                    <Database size={12} aria-hidden="true" />
                    <span>{CAPABILITY_LABEL[capability]}</span>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="plugin-detail-section">
            <div className="plugin-detail-section-title">权限</div>
            <Permissions plugin={plugin} />
          </div>

          <div className="plugin-detail-section">
            <div className="plugin-detail-section-title">运行状态</div>
            <dl className="plugin-detail-meta">
              <div>
                <dt>上次正常运行</dt>
                <dd>{plugin.lastHealthyAt ? new Date(plugin.lastHealthyAt).toLocaleString() : "尚未运行"}</dd>
              </div>
              <div>
                <dt>下次重试</dt>
                <dd>{plugin.backoffUntil ? new Date(plugin.backoffUntil).toLocaleString() : "无计划"}</dd>
              </div>
            </dl>
          </div>

          {plugin.lastErrorDetail ? (
            <div className="plugin-detail-section">
              <div className="plugin-detail-section-title">最近错误</div>
              <pre className="plugin-detail-error">{plugin.lastErrorDetail}</pre>
            </div>
          ) : null}

          <div className="plugin-detail-actions">
            <LiquidGlassButton
              className="plugin-action plugin-action-danger"
              disabled={busy}
              onClick={onRemove}
              tone="danger"
              type="button"
            >
              <Trash2 aria-hidden="true" size={14} />
              <span>从注册表移除</span>
            </LiquidGlassButton>
          </div>
        </div>
      </details>
    </section>
  );
}
