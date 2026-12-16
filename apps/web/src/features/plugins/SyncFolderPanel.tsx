import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type {
  HostPluginProjection,
  LibrarySyncStatus,
  PluginConfigurationPlan,
  RemoteLibraryRoot,
  RemoteLibrarySummary,
  SyncOperation,
  SyncUnbindPlan
} from "@mangoo/core-client";
import { createCoreClient } from "../../core/client";
import {
  broadcastLibraryRegistryChange,
  canPickNativeFolder,
  pickNativeFolder,
  pickSyncFolder,
  switchLibrary
} from "../../core/desktop";
import { Database, Download, FolderOpen, Loader2, Pause, Play, RefreshCw } from "../../design/icons";
import { LiquidGlassButton } from "../../design/liquid-glass";
import { OverlayInlineStatus } from "../../design/overlays";
import { broadcastPluginChange } from "./pluginQuerySync";
import { errorMessage, pluginConfigurationQueryKey } from "./usePluginAuth";
import { SyncConflictDetails } from "./SyncConflictDetails";
import { restoreFolders, restoreItem, syncPhaseText, syncProblem, type RestoreFolder } from "./syncFolderModel";

type Props = {
  plugin: HostPluginProjection;
  field: string;
  onRefresh: () => void | Promise<void>;
};

type RestoreDraft = { remote: RemoteLibrarySummary; placement: string; fence: string; roots: RestoreFolder[] };
type Confirmation =
  | { kind: "folder"; plan: PluginConfigurationPlan }
  | { kind: "publish"; state: LibrarySyncStatus }
  | { kind: "cancel-restore"; state: LibrarySyncStatus; restoreUuid: string }
  | { kind: "unbind"; state: LibrarySyncStatus; plan: SyncUnbindPlan };

const commands = {
  "sync-now": { label: "立即同步", icon: RefreshCw, method: "syncLibraryNow" },
  pause: { label: "暂停", icon: Pause, method: "pauseLibrarySync" },
  resume: { label: "继续", icon: Play, method: "resumeLibrarySync" },
  retry: { label: "重试", icon: RefreshCw, method: "retryLibrarySync" }
} as const;

function requireOperation(operation: SyncOperation) {
  if (operation.state === "failed" || operation.state === "cancelled")
    throw new Error(operation.errorCode ?? "同步操作未完成");
}

export function SyncFolderPanel({ plugin, field, onRefresh }: Props) {
  const client = useMemo(() => createCoreClient(), []);
  const { pluginId, accountUuid, enabledIntent, runtimeState, permissionRequired } = plugin;
  const ready = enabledIntent && runtimeState === "ready" && plugin.authState === "authenticated" && !!accountUuid;
  const [edited, setEdited] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [restore, setRestore] = useState<RestoreDraft | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const notice = useRef<HTMLDivElement>(null);
  const [restoredId, setRestoredId] = useState<string | null>(null);
  const config = useQuery({
    queryKey: pluginConfigurationQueryKey(pluginId),
    queryFn: () => client.getPluginConfiguration(pluginId),
    enabled: enabledIntent && !permissionRequired
  });
  const currentFolder = config.data?.values[field] ?? "";
  const path = edited ?? currentFolder;
  const editing = !currentFolder || edited !== null;
  const snapshot = useQuery({
    queryKey: ["plugins", pluginId, "sync-folder", accountUuid, plugin.lifecycleEpoch],
    queryFn: async ({ signal }) => {
      const [status, remote] = await Promise.all([
        client.getSyncStatus({ signal }),
        client.listRemoteLibraries({ signal })
      ]);
      return {
        local: status.libraries.filter(
          (library) =>
            !library.providerId || (library.providerId === pluginId && library.accountUuid === accountUuid)
        ),
        remote: remote.items.filter((library) => library.accountUuid === accountUuid && !library.boundLocally)
      };
    },
    enabled: ready,
    refetchInterval: (query) =>
      query.state.data?.local.some((row) => row.lifecycle === "enabling" || row.lifecycle === "restoring")
        ? 2000
        : 6000
  });
  const observedRegistry = useRef<string>();
  const registry = snapshot.data?.local.map((row) => [row.libraryUuid, row.catalogReadiness].join("/")).join(",");
  useEffect(() => {
    if (registry === undefined || !ready) return;
    if (observedRegistry.current !== undefined && observedRegistry.current !== registry)
      broadcastLibraryRegistryChange();
    observedRegistry.current = registry;
  }, [registry, ready]);
  useEffect(() => {
    if (confirm || message) notice.current?.scrollIntoView({ block: "nearest" });
  }, [confirm, message]);
  useEffect(() => {
    if (enabledIntent && !permissionRequired) return;
    setEdited(null);
    setConfirm(null);
    setRestore(null);
    setMessage(null);
  }, [enabledIntent, permissionRequired]);
  useEffect(() => {
    if (runtimeState !== "starting" && runtimeState !== "stopping") return;
    const timer = window.setInterval(() => void onRefresh(), 1200);
    return () => window.clearInterval(timer);
  }, [runtimeState, onRefresh]);

  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage(null);
    try {
      await action();
    } catch (cause) {
      setMessage(syncProblem(errorMessage(cause)));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function commitFolder(plan: PluginConfigurationPlan) {
    await client.commitPluginConfiguration(pluginId, {
      planUuid: plan.planUuid,
      expectedRevision: plan.expectedRevision,
      confirmed: true
    });
    setEdited(null);
    setRestore(null);
    setConfirm(null);
    broadcastPluginChange();
    await Promise.all([config.refetch(), onRefresh()]);
  }

  async function saveFolder() {
    if (!config.data || !path.trim()) return;
    const plan = await client.planPluginConfiguration(pluginId, {
      values: { [field]: path.trim() },
      expectedRevision: config.data.revision
    });
    if (plan.requiresConfirmation) setConfirm({ kind: "folder", plan });
    else await commitFolder(plan);
  }

  async function applyConfirmation() {
    if (!confirm) return;
    if (confirm.kind === "folder") return commitFolder(confirm.plan);
    if (confirm.kind === "cancel-restore") {
      await client.cancelSyncRestore(confirm.restoreUuid);
      setConfirm(null);
      setRestoredId(null);
      broadcastLibraryRegistryChange();
      await snapshot.refetch();
      return;
    }
    const id = confirm.state.libraryUuid;
    const { contextRevision } = await client.getActiveLibrary();
    if (confirm.kind === "publish") {
      if (!accountUuid) return;
      const source = { providerId: pluginId, accountUuid };
      const check = await client.preflightLibrarySync(id, { ...source, remoteLibraryUuid: null });
      if (!check.ok || !check.preflightToken) throw new Error(check.reason || "资源库暂时无法同步");
      requireOperation(
        await client.startLibrarySyncEnable(id, contextRevision, {
          ...source,
          preflightToken: check.preflightToken,
          operationUuid: crypto.randomUUID()
        })
      );
    } else {
      requireOperation(
        await client.commitLibrarySyncUnbind(id, contextRevision, {
          operationUuid: crypto.randomUUID(),
          planUuid: confirm.plan.planUuid,
          choice: "drain-before-unbind"
        })
      );
    }
    setConfirm(null);
    await snapshot.refetch();
  }

  async function prepareRestore(remote: RemoteLibrarySummary) {
    const roots: RemoteLibraryRoot[] = [];
    let fence = "",
      cursor: string | undefined;
    if (remote.kind !== "notes") {
      do {
        const page = await client.listRemoteLibraryRoots(remote.accountUuid, remote.libraryUuid, {
          cursor,
          limit: 200
        });
        if (fence && fence !== page.inventoryFence) throw new Error("目录已变化，请重新读取资源库。");
        fence = page.inventoryFence;
        roots.push(...page.items);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
    }
    setRestore({ remote, placement: "", fence, roots: restoreFolders(roots, "") });
  }

  function changePlacement(placement: string) {
    setRestore(
      (draft) =>
        draft && {
          ...draft,
          placement,
          roots: restoreFolders(draft.roots, placement).map((root, index) => ({
            ...root,
            selected: draft.roots[index].selected
          }))
        }
    );
  }

  function editRoot(id: string, patch: Partial<Pick<RestoreFolder, "selected" | "targetPath">>) {
    setRestore(
      (draft) =>
        draft && {
          ...draft,
          roots: draft.roots.map((root) => (root.rootUuid === id ? { ...root, ...patch } : root))
        }
    );
  }

  async function startRestore() {
    if (!restore) return;
    const { remote, placement, fence, roots } = restore;
    const items = [restoreItem(remote, placement.trim(), fence, roots)];
    const plan = await client.preflightSyncRestore({ items });
    if (!plan.ok || !plan.preflightToken) {
      const mismatch = plan.rootResults.find((root) => !root.ok);
      const title = roots.find((root) => root.rootUuid === mismatch?.rootUuid)?.materializedName;
      if (plan.volumeResults.some((volume) => !volume.ok)) throw new Error(syncProblem("insufficient-space"));
      const problem = syncProblem(mismatch?.reason ?? "请选择独立的空文件夹，并确认剩余空间足够。");
      throw new Error(title ? "「" + title + "」" + problem : problem);
    }
    const result = await client.startSyncRestore({
      items,
      operationUuid: crypto.randomUUID(),
      preflightToken: plan.preflightToken
    });
    const started = result.items.find((item) => item.libraryUuid === remote.libraryUuid);
    if (!started || started.state === "failed")
      throw new Error(started?.errorCode ?? "恢复未能启动，请检查空目录是否可写。");
    setRestoredId(remote.libraryUuid);
    setRestore(null);
    broadcastLibraryRegistryChange();
    await snapshot.refetch();
  }

  function libraryRow(state: LibrarySyncStatus) {
    const id = state.libraryUuid;
    const locked = busy || !!confirm || !!restore;
    return (
      <div key={id} className="plugin-setting-row" data-sync-state={state.lifecycle}>
        <div className="plugin-setting-label">
          <strong>{state.name}</strong>
          <span>{syncPhaseText(state)}</span>
          {state.lastErrorCode && <span role="alert">{syncProblem(state.lastErrorCode)}</span>}
        </div>
        <div className="plugin-action-row">
          {(restoredId === id || state.restoreUuid || state.conflictCount > 0) &&
            (state.catalogReadiness === "ready" || state.catalogReadiness === "catalog-ready") && (
              <LiquidGlassButton
                disabled={locked}
                type="button"
                onClick={() =>
                  void run(async () => {
                    const result = await switchLibrary(id);
                    if (!result.ok) throw new Error(result.error ?? "打开资源库失败。");
                  })
                }
              >
                打开资源库
              </LiquidGlassButton>
            )}
          {state.allowedActions.includes("cancel-before-catalog") && state.restoreUuid && (
            <LiquidGlassButton
              disabled={locked}
              type="button"
              onClick={() => setConfirm({ kind: "cancel-restore", state, restoreUuid: state.restoreUuid! })}
            >
              取消恢复
            </LiquidGlassButton>
          )}
          {state.allowedActions.includes("enable") && (
            <LiquidGlassButton
              disabled={locked}
              type="button"
              onClick={() => setConfirm({ kind: "publish", state })}
            >
              启用同步
            </LiquidGlassButton>
          )}
          {state.allowedActions.map((action) => {
            if (!(action in commands)) return null;
            const { label, icon: Icon, method } = commands[action as keyof typeof commands];
            return (
              <LiquidGlassButton
                key={action}
                disabled={locked}
                type="button"
                onClick={() =>
                  void run(async () => {
                    const { contextRevision } = await client.getActiveLibrary();
                    requireOperation(
                      await client[method](id, contextRevision, { operationUuid: crypto.randomUUID() })
                    );
                    await snapshot.refetch();
                  })
                }
              >
                <Icon size={14} />
                {label}
              </LiquidGlassButton>
            );
          })}
          {state.allowedActions.includes("unbind") && (
            <LiquidGlassButton
              type="button"
              disabled={locked}
              onClick={() =>
                void run(async () =>
                  setConfirm({ kind: "unbind", state, plan: await client.planLibrarySyncUnbind(id) })
                )
              }
            >
              断开
            </LiquidGlassButton>
          )}
        </div>
        {state.conflictCount > 0 && <SyncConflictDetails client={client} libraryUuid={id} locked={locked} />}
      </div>
    );
  }

  const error = message ?? (config.error || snapshot.error ? errorMessage(config.error ?? snapshot.error) : null);
  const pick = canPickNativeFolder();
  return (
    <section aria-label="共享文件夹同步" aria-busy={busy} className="plugin-sync-panel">
      <div className="plugin-detail-section">
        <h3>本机同步目录</h3>
        {(!ready || editing) && (
          <p className="plugin-detail-description">{plugin.contributions?.presentation?.setupSteps[0]?.body}</p>
        )}
        {enabledIntent &&
          !permissionRequired &&
          (editing ? (
            <div className="plugin-path-row">
              <input
                type="text"
                aria-label="同步目录"
                value={path}
                placeholder="已共享的本机文件夹"
                disabled={busy || !!confirm}
                onChange={(event) => setEdited(event.target.value)}
              />
              {pick && (
                <LiquidGlassButton
                  type="button"
                  disabled={busy || !!confirm}
                  onClick={() =>
                    void run(async () => {
                      const folder = await pickNativeFolder();
                      if (folder) setEdited(folder);
                    })
                  }
                >
                  <FolderOpen size={14} />
                  选择
                </LiquidGlassButton>
              )}
              {currentFolder && (
                <LiquidGlassButton type="button" disabled={busy || !!confirm} onClick={() => setEdited(null)}>
                  取消
                </LiquidGlassButton>
              )}
              <LiquidGlassButton
                type="button"
                tone="primary"
                disabled={busy || !!confirm || !config.data || !path.trim() || path === currentFolder}
                onClick={() => void run(saveFolder)}
              >
                保存目录
              </LiquidGlassButton>
            </div>
          ) : (
            <div className="plugin-setting-row">
              <span className="plugin-sync-path" title={path}>
                {path}
              </span>
              <LiquidGlassButton
                type="button"
                disabled={busy || !!confirm || !!restore}
                onClick={() => setEdited(currentFolder)}
              >
                更改
              </LiquidGlassButton>
            </div>
          ))}
        {!enabledIntent && (
          <span className="plugin-detail-empty">启用插件后可连接本机目录，并从其他设备恢复资源库。</span>
        )}
        {busy && <Loader2 aria-label="正在处理" size={16} className="spin" />}
      </div>
      {(confirm || error) && (
        <div className="plugin-sync-notice" ref={notice}>
          {error && <OverlayInlineStatus tone="error">{error}</OverlayInlineStatus>}
          {confirm && (
            <div className="plugin-sync-confirm" role="group" aria-label="确认同步操作">
              <p>
                {confirm.kind === "folder"
                  ? "更换目录将暂停 " + confirm.plan.affectedLibraries + " 个资源库的同步，并重新读取共享目录。"
                  : confirm.kind === "cancel-restore"
                    ? "仅取消本机对「" + confirm.state.name + "」的恢复。共享目录中的资源库将保留。"
                    : confirm.kind === "publish"
                      ? "将「" +
                        confirm.state.name +
                        "」的文件和资料写入共享目录。能访问该目录的设备可以恢复此资源库。"
                      : "将剩余 " +
                        confirm.plan.pendingCount +
                        " 项同步后断开「" +
                        confirm.state.name +
                        "」。本机文件和共享目录中的数据都会保留。"}
              </p>
              <div className="plugin-action-row">
                <LiquidGlassButton
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setConfirm(null);
                    setMessage(null);
                  }}
                >
                  取消
                </LiquidGlassButton>
                <LiquidGlassButton
                  type="button"
                  disabled={busy}
                  tone="primary"
                  onClick={() => void run(applyConfirmation)}
                >
                  {confirm.kind === "publish"
                    ? "开始同步"
                    : confirm.kind === "folder"
                      ? "确认更换"
                      : confirm.kind === "cancel-restore"
                        ? "确认取消恢复"
                        : "同步后断开"}
                </LiquidGlassButton>
              </div>
            </div>
          )}
        </div>
      )}
      {ready && !editing && (
        <>
          <div className="plugin-detail-section">
            <h3>
              <Database size={15} />
              本机资源库
            </h3>
            {snapshot.data?.local.map(libraryRow)}
            {snapshot.data?.local.length === 0 && (
              <span className="plugin-detail-empty">本机还没有可连接的资源库。</span>
            )}
          </div>
          <div className="plugin-detail-section">
            <h3>
              <Download size={15} />
              从共享目录恢复
            </h3>
            {snapshot.isLoading && <Loader2 aria-label="正在读取资源库" size={16} className="spin" />}
            {!restore &&
              snapshot.data?.remote.map((remote) => (
                <div key={remote.libraryUuid} className="plugin-setting-row">
                  <div className="plugin-setting-label">
                    <strong>{remote.name}</strong>
                    <span>
                      {!remote.compatible
                        ? (remote.errorCode ?? "版本不兼容")
                        : remote.kind === "notes"
                          ? "笔记库"
                          : remote.mediaCount == null
                            ? "资源库"
                            : remote.mediaCount.toLocaleString() + " 项"}
                    </span>
                  </div>
                  <LiquidGlassButton
                    type="button"
                    disabled={busy || !!confirm || !remote.compatible}
                    onClick={() => void run(() => prepareRestore(remote))}
                  >
                    选择位置…
                  </LiquidGlassButton>
                </div>
              ))}
            {!restore && snapshot.data?.remote.length === 0 && (
              <span className="plugin-detail-empty">暂无可恢复的资源库。其他设备发布并传输完成后会自动出现。</span>
            )}
            {restore && (
              <div className="plugin-sync-restore">
                <strong>恢复「{restore.remote.name}」</strong>
                <p className="plugin-detail-description">
                  选择已存在的空目录。数据库保存在 Database 子目录中，每个文件夹也可以单独指定位置。
                </p>
                <div className="plugin-path-row">
                  <input
                    type="text"
                    aria-label="资源库恢复位置"
                    placeholder="资源库恢复位置"
                    value={restore.placement}
                    disabled={busy}
                    onChange={(e) => changePlacement(e.target.value)}
                  />
                  {pick && (
                    <LiquidGlassButton
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          const folder = await pickSyncFolder({
                            mode: "materialize-remote",
                            libraryUuid: restore.remote.libraryUuid,
                            rootUuid: null,
                            dialogTitle: "选择资源库恢复位置",
                            suggestedPath: null
                          });
                          if (folder) changePlacement(folder);
                        })
                      }
                    >
                      选择
                    </LiquidGlassButton>
                  )}
                </div>
                {restore.roots.map((root) => (
                  <div className="plugin-sync-root" key={root.rootUuid}>
                    <label>
                      <input
                        type="checkbox"
                        disabled={!root.compatible || busy}
                        checked={root.selected}
                        onChange={(event) => editRoot(root.rootUuid, { selected: event.target.checked })}
                      />
                      {root.materializedName}
                      {!root.compatible && "（暂不兼容）"}
                    </label>
                    {root.selected && restore.placement.trim() && (
                      <div className="plugin-path-row">
                        <input
                          type="text"
                          aria-label={root.materializedName + " 的文件位置"}
                          value={root.targetPath}
                          disabled={busy}
                          onChange={(event) => editRoot(root.rootUuid, { targetPath: event.target.value })}
                        />
                        {pick && (
                          <LiquidGlassButton
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void run(async () => {
                                const targetPath = await pickSyncFolder({
                                  mode: "materialize-remote",
                                  libraryUuid: restore.remote.libraryUuid,
                                  rootUuid: root.rootUuid,
                                  dialogTitle: "选择文件位置",
                                  suggestedPath: root.targetPath
                                });
                                if (targetPath) editRoot(root.rootUuid, { targetPath });
                              })
                            }
                          >
                            更改
                          </LiquidGlassButton>
                        )}
                      </div>
                    )}
                  </div>
                ))}
                <div className="plugin-action-row">
                  <LiquidGlassButton
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setRestore(null);
                      setMessage(null);
                    }}
                  >
                    取消
                  </LiquidGlassButton>
                  <LiquidGlassButton
                    type="button"
                    disabled={
                      busy ||
                      !restore.placement.trim() ||
                      restore.roots.some((root) => root.selected && !root.targetPath.trim())
                    }
                    tone="primary"
                    onClick={() => void run(startRestore)}
                  >
                    开始恢复
                  </LiquidGlassButton>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
