import { useCallback, useEffect, useState } from "react";
import type {
  BackupConfigPatch,
  BackupConfigResponse,
  BackupRecord,
  BackupScope,
  DatabaseStatusResponse
} from "@mangoo/core-client";
import {
  canPickNativeFolder,
  deleteCoreBackup,
  getBackupConfig,
  getDatabaseStatus,
  listBackups,
  openPath,
  optimizeDatabases,
  pickNativeFolder,
  restoreCoreBackup,
  revealPath,
  runCoreBackups,
  subscribeLibraryRegistry,
  updateBackupConfig
} from "../../core/desktop";
import {
  Archive,
  CheckCircle2,
  Database,
  FolderOpen,
  History,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2
} from "../../design/icons";
import { LiquidGlassButton } from "../../design/liquid-glass";
import { SettingRow, SettingsSegmented, SettingsSwitch } from "../../design/SettingsControls";
import { formatByteSize } from "../media-grid/fileFormat";

const BACKUP_INTERVAL_OPTIONS = [
  { value: "6", label: "6 小时", title: "每 6 小时自动检查并备份发生变更的资源库核心内容。" },
  { value: "12", label: "12 小时", title: "每 12 小时执行一次滚动备份。" },
  { value: "24", label: "每天", title: "每 24 小时执行一次滚动备份（推荐）。" },
  { value: "72", label: "每 3 天", title: "每 3 天执行一次滚动备份。" },
  { value: "168", label: "每周", title: "每 7 天执行一次滚动备份。" }
] as const;

const BACKUP_RETENTION_OPTIONS = [
  { value: "3", label: "3 份", title: "每个资源库保留最近 3 份核心备份，超出自动清理最早备份。" },
  { value: "5", label: "5 份", title: "每个资源库保留最近 5 份核心备份。" },
  { value: "7", label: "7 份", title: "每个资源库保留最近 7 份核心备份（推荐）。" },
  { value: "14", label: "14 份", title: "每个资源库保留最近 14 份核心备份。" },
  { value: "30", label: "30 份", title: "每个资源库保留最近 30 份核心备份。" }
] as const;

const BACKUP_SCOPE_OPTIONS = [
  { value: "all", label: "全部资源库", title: "自动滚动备份本机全部可用资源库的核心内容。" },
  { value: "active", label: "仅当前库", title: "仅备份当前打开的活动资源库核心内容。" }
] as const;

interface ActionNotice {
  tone: "success" | "error";
  text: string;
}

function formatDateTime(timestampMs: number | null | undefined): string {
  if (!timestampMs) return "尚未执行";
  try {
    return new Date(timestampMs).toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit"
    });
  } catch {
    return String(timestampMs);
  }
}

function triggerLabel(triggerKind: BackupRecord["triggerKind"]): string {
  if (triggerKind === "auto") return "定时滚动";
  if (triggerKind === "pre_restore") return "恢复前安全快照";
  return "手动备份";
}

export function DatabaseBackupSection({ active }: { active: boolean }) {
  const [status, setStatus] = useState<DatabaseStatusResponse | null>(null);
  const [config, setConfig] = useState<BackupConfigResponse | null>(null);
  const [backups, setBackups] = useState<BackupRecord[]>([]);
  const [resolvedDir, setResolvedDir] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<
    null | "optimize-fast" | "optimize-deep" | "backup" | "config" | "restore" | "delete"
  >(null);
  const [dbNotice, setDbNotice] = useState<ActionNotice | null>(null);
  const [backupNotice, setBackupNotice] = useState<ActionNotice | null>(null);
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);
  const nativePicker = canPickNativeFolder();

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [dbStatus, backupConfig, backupList] = await Promise.all([
        getDatabaseStatus(),
        getBackupConfig().catch(() => null),
        listBackups().catch(() => null)
      ]);
      setStatus(dbStatus);
      if (backupConfig) {
        setConfig(backupConfig);
        setResolvedDir(backupConfig.resolvedDirectory);
      }
      if (backupList) {
        setBackups(backupList.items);
        if (backupList.resolvedDirectory) {
          setResolvedDir(backupList.resolvedDirectory);
        }
      }
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "读取数据库与备份状态失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshAll();
    return subscribeLibraryRegistry(() => {
      void refreshAll();
    });
  }, [refreshAll]);

  useEffect(() => {
    if (active) {
      void refreshAll();
    }
  }, [active, refreshAll]);

  const handleOptimize = useCallback(
    async (reclaimSpace: boolean) => {
      setBusyAction(reclaimSpace ? "optimize-deep" : "optimize-fast");
      setDbNotice(null);
      try {
        const result = await optimizeDatabases({ reclaimSpace });
        const reclaimed =
          (result.activeLibrary?.reclaimedBytes ?? 0) + (result.host?.reclaimedBytes ?? 0);
        const duration =
          (result.activeLibrary?.durationMs ?? 0) + (result.host?.durationMs ?? 0);
        const ok =
          (result.activeLibrary?.integrityOk ?? true) && (result.host?.integrityOk ?? true);
        setDbNotice({
          tone: ok ? "success" : "error",
          text: ok
            ? `${reclaimSpace ? "深度整理" : "快速优化"}已完成（耗时 ${duration} ms${
                reclaimed > 0 ? `，回收 ${formatByteSize(reclaimed)}` : ""
              }，完整性校验通过）。`
            : "优化已执行，但完整性校验返回异常，请立即创建核心备份并查看运行日志。"
        });
        await refreshAll();
      } catch (error) {
        setDbNotice({
          tone: "error",
          text: error instanceof Error ? error.message : "数据库优化失败"
        });
      } finally {
        setBusyAction(null);
      }
    },
    [refreshAll]
  );

  const patchConfig = useCallback(async (patch: BackupConfigPatch) => {
    setBusyAction("config");
    setBackupNotice(null);
    try {
      const next = await updateBackupConfig(patch);
      setConfig(next);
      setResolvedDir(next.resolvedDirectory);
    } catch (error) {
      setBackupNotice({
        tone: "error",
        text: error instanceof Error ? error.message : "保存备份配置失败"
      });
    } finally {
      setBusyAction(null);
    }
  }, []);

  const handlePickDirectory = useCallback(async () => {
    try {
      const selected = await pickNativeFolder();
      if (selected) {
        await patchConfig({ customDirectory: selected });
      }
    } catch (error) {
      setBackupNotice({
        tone: "error",
        text: error instanceof Error ? error.message : "选择备份目录失败"
      });
    }
  }, [patchConfig]);

  const handleRunBackup = useCallback(async () => {
    setBusyAction("backup");
    setBackupNotice(null);
    try {
      const result = await runCoreBackups();
      const totalBytes = result.created.reduce((sum, item) => sum + item.sizeBytes, 0);
      if (result.errors.length > 0 && result.created.length === 0) {
        setBackupNotice({
          tone: "error",
          text: `备份失败：${result.errors.join("；")}`
        });
      } else {
        setBackupNotice({
          tone: result.errors.length === 0 ? "success" : "error",
          text:
            result.created.length > 0
              ? `已生成 ${result.created.length} 份核心快照（共 ${formatByteSize(totalBytes)}）${
                  result.prunedCount > 0 ? `，已滚动清理 ${result.prunedCount} 份旧备份` : ""
                }${result.errors.length > 0 ? `；另有 ${result.errors.length} 项失败` : ""}。`
              : "当前没有可备份的可用资源库。"
        });
      }
      await refreshAll();
    } catch (error) {
      setBackupNotice({
        tone: "error",
        text: error instanceof Error ? error.message : "执行核心备份失败"
      });
    } finally {
      setBusyAction(null);
    }
  }, [refreshAll]);

  const handleDeleteBackup = useCallback(
    async (backupId: string) => {
      setBusyAction("delete");
      setBackupNotice(null);
      try {
        await deleteCoreBackup(backupId);
        if (confirmRestoreId === backupId) setConfirmRestoreId(null);
        await refreshAll();
      } catch (error) {
        setBackupNotice({
          tone: "error",
          text: error instanceof Error ? error.message : "删除备份失败"
        });
      } finally {
        setBusyAction(null);
      }
    },
    [confirmRestoreId, refreshAll]
  );

  const handleRestoreBackup = useCallback(
    async (backupId: string) => {
      setBusyAction("restore");
      setBackupNotice(null);
      try {
        const result = await restoreCoreBackup(backupId);
        setConfirmRestoreId(null);
        setBackupNotice({
          tone: "success",
          text: `已成功恢复「${result.libraryName}」的核心内容${
            result.preRestoreBackup ? "（已自动保留恢复前安全快照）" : ""
          }，缩略图缓存将在浏览时按需重建。`
        });
        await refreshAll();
      } catch (error) {
        setBackupNotice({
          tone: "error",
          text: error instanceof Error ? error.message : "恢复备份失败"
        });
      } finally {
        setBusyAction(null);
      }
    },
    [refreshAll]
  );

  const activeDb = status?.activeLibrary ?? null;
  const hostDb = status?.host ?? null;
  const busy = busyAction !== null;

  return (
    <>
      <section className="settings-control-section host-settings-group" data-setting-id="database-health">
        <h3 className="settings-control-heading">数据库健康与优化</h3>
        <div className="settings-control-rows settings-group-body">
          {loadError ? (
            <div className="host-settings-action-feedback" data-tone="error" role="alert">
              {loadError}
            </div>
          ) : null}

          <div className="host-settings-db-overview">
            <div className="host-settings-db-overview-head">
              <div className="host-settings-db-identity">
                <Database aria-hidden="true" size={14} />
                <span className="host-settings-db-title">
                  {status?.activeLibraryName ? `当前资源库：${status.activeLibraryName}` : "当前活动资源库"}
                </span>
                {activeDb ? (
                  <span className="host-settings-db-badge" data-tone={activeDb.integrityOk ? "ok" : "error"}>
                    <CheckCircle2 aria-hidden="true" size={11} />
                    <span>{activeDb.journalMode.toUpperCase()} · {activeDb.integrityOk ? "正常" : "需检查"}</span>
                  </span>
                ) : null}
              </div>
              <LiquidGlassButton
                disabled={loading || busy}
                onClick={() => void refreshAll()}
                type="button"
              >
                <RefreshCw aria-hidden="true" className={loading ? "spin" : undefined} size={13} />
                <span>刷新</span>
              </LiquidGlassButton>
            </div>

            {activeDb ? (
              <div className="host-settings-db-metrics">
                <div className="host-settings-db-metric">
                  <span className="host-settings-db-metric-label">核心数据估算</span>
                  <strong className="host-settings-db-metric-value">
                    {formatByteSize(activeDb.estimatedCoreBytes)}
                  </strong>
                  <span className="host-settings-db-metric-sub">标签、评分、备注与索引</span>
                </div>
                <div className="host-settings-db-metric">
                  <span className="host-settings-db-metric-label">可再生缓存</span>
                  <strong className="host-settings-db-metric-value">
                    {formatByteSize(activeDb.cacheBlobBytes)}
                  </strong>
                  <span className="host-settings-db-metric-sub">缩略图与预览（不占备份）</span>
                </div>
                <div className="host-settings-db-metric">
                  <span className="host-settings-db-metric-label">WAL 日志</span>
                  <strong className="host-settings-db-metric-value">
                    {formatByteSize(activeDb.walBytes)}
                  </strong>
                  <span className="host-settings-db-metric-sub">
                    库文件 {formatByteSize(activeDb.fileBytes)}
                  </span>
                </div>
                <div className="host-settings-db-metric">
                  <span className="host-settings-db-metric-label">可回收空闲页</span>
                  <strong className="host-settings-db-metric-value">
                    {formatByteSize(activeDb.reclaimableBytes)}
                  </strong>
                  <span className="host-settings-db-metric-sub">{activeDb.freelistPages} 页空闲</span>
                </div>
              </div>
            ) : (
              <p className="host-settings-db-empty">
                {loading ? "正在读取数据库统计信息…" : "当前未打开活动资源库。"}
              </p>
            )}

            {hostDb ? (
              <div className="host-settings-db-host-strip">
                <span>全局配置库（host.sqlite）</span>
                <span>
                  {formatByteSize(hostDb.fileBytes)} · WAL {formatByteSize(hostDb.walBytes)} · 空闲页{" "}
                  {formatByteSize(hostDb.reclaimableBytes)}
                </span>
              </div>
            ) : null}

            <div className="host-settings-db-actions" data-setting-id="database-optimize">
              <LiquidGlassButton
                disabled={busy || (!activeDb && !hostDb)}
                onClick={() => void handleOptimize(false)}
                tone="primary"
                type="button"
              >
                <Sparkles aria-hidden="true" size={13} />
                <span>{busyAction === "optimize-fast" ? "优化中…" : "快速优化数据库"}</span>
              </LiquidGlassButton>
              <LiquidGlassButton
                disabled={busy || (!activeDb && !hostDb)}
                onClick={() => void handleOptimize(true)}
                type="button"
              >
                <Archive aria-hidden="true" size={13} />
                <span>{busyAction === "optimize-deep" ? "整理中…" : "深度整理并回收空间"}</span>
              </LiquidGlassButton>
            </div>
            <p className="host-settings-db-hint">
              快速优化会执行 WAL 截断、查询统计刷新（PRAGMA optimize / ANALYZE）与完整性校验；深度整理会额外执行 VACUUM 以压缩磁盘空闲页，建议在批量删除或清理缓存后使用。
            </p>
            {dbNotice ? (
              <div
                className="host-settings-action-feedback"
                data-tone={dbNotice.tone}
                role={dbNotice.tone === "error" ? "alert" : "status"}
              >
                {dbNotice.text}
              </div>
            ) : null}
          </div>
        </div>
      </section>

      <section className="settings-control-section host-settings-group" data-setting-id="core-backup-config">
        <h3 className="settings-control-heading">核心内容滚动备份</h3>
        <div className="settings-control-rows settings-group-body">
          {config ? (
            <>
              <SettingRow
                description="自动按周期生成轻量级核心 SQLite 快照，保存标签、评分、备注、目录组织、自定义封面与笔记数据；自动排除可再生的缩略图与预览缓存，不复制外部原始媒体文件。"
                htmlFor="core-backup-enabled"
                title="启用定时滚动备份"
              >
                <SettingsSwitch
                  checked={config.enabled}
                  disabled={busy}
                  id="core-backup-enabled"
                  label="启用定时滚动备份"
                  onChange={(enabled) => void patchConfig({ enabled })}
                />
              </SettingRow>

              <SettingRow
                description="Core 在后台按所选周期检查并备份到期的资源库核心数据。"
                title="滚动备份周期"
              >
                <div data-setting-id="core-backup-interval">
                  <SettingsSegmented
                    disabled={busy || !config.enabled}
                    label="滚动备份周期"
                    onChange={(value) => void patchConfig({ intervalHours: Number(value) })}
                    options={BACKUP_INTERVAL_OPTIONS}
                    value={
                      BACKUP_INTERVAL_OPTIONS.some((opt) => Number(opt.value) === config.intervalHours)
                        ? String(config.intervalHours)
                        : "24"
                    }
                  />
                </div>
              </SettingRow>

              <SettingRow
                description="按资源库独立滚动保留最近 N 份核心快照，超出后自动清理最早的过期备份。"
                title="单库保留份数"
              >
                <div data-setting-id="core-backup-retention">
                  <SettingsSegmented
                    disabled={busy}
                    label="单库保留份数"
                    onChange={(value) => void patchConfig({ maxBackupsPerLibrary: Number(value) })}
                    options={BACKUP_RETENTION_OPTIONS}
                    value={
                      BACKUP_RETENTION_OPTIONS.some(
                        (opt) => Number(opt.value) === config.maxBackupsPerLibrary
                      )
                        ? String(config.maxBackupsPerLibrary)
                        : "7"
                    }
                  />
                </div>
              </SettingRow>

              <SettingRow
                description="选择定时与手动备份涵盖本机全部可用资源库，或仅限当前打开的资源库。"
                title="备份范围"
              >
                <div data-setting-id="core-backup-scope">
                  <SettingsSegmented
                    disabled={busy}
                    label="备份范围"
                    onChange={(value) => void patchConfig({ backupScope: value as BackupScope })}
                    options={BACKUP_SCOPE_OPTIONS}
                    value={config.backupScope}
                  />
                </div>
              </SettingRow>

              <SettingRow
                description="同步备份 host.sqlite（资源库列表、插件授权与备份策略等全局配置）。"
                htmlFor="core-backup-include-host"
                title="包含全局配置库"
              >
                <SettingsSwitch
                  checked={config.includeHostRegistry}
                  disabled={busy}
                  id="core-backup-include-host"
                  label="包含全局配置库"
                  onChange={(includeHostRegistry) => void patchConfig({ includeHostRegistry })}
                />
              </SettingRow>

              <SettingRow stacked title="备份存放目录">
                <div className="host-settings-path-row">
                  <code className="settings-path" title={resolvedDir}>
                    {resolvedDir || "默认数据目录下的 backups 文件夹"}
                  </code>
                  <div className="host-settings-path-actions">
                    {nativePicker ? (
                      <LiquidGlassButton
                        disabled={busy}
                        onClick={() => void handlePickDirectory()}
                        type="button"
                      >
                        <FolderOpen aria-hidden="true" size={12} />
                        <span>更改目录</span>
                      </LiquidGlassButton>
                    ) : null}
                    {config.customDirectory ? (
                      <LiquidGlassButton
                        disabled={busy}
                        onClick={() => void patchConfig({ customDirectory: null })}
                        type="button"
                      >
                        <RotateCcw aria-hidden="true" size={12} />
                        <span>恢复默认</span>
                      </LiquidGlassButton>
                    ) : null}
                    {resolvedDir ? (
                      <LiquidGlassButton
                        onClick={() => void openPath(resolvedDir)}
                        type="button"
                      >
                        <FolderOpen aria-hidden="true" size={12} />
                        <span>打开目录</span>
                      </LiquidGlassButton>
                    ) : null}
                  </div>
                </div>
              </SettingRow>

              <div className="host-settings-db-backup-bar">
                <LiquidGlassButton
                  disabled={busy}
                  onClick={() => void handleRunBackup()}
                  tone="primary"
                  type="button"
                >
                  <Archive aria-hidden="true" size={13} />
                  <span>{busyAction === "backup" ? "正在备份核心内容…" : "立即备份核心内容"}</span>
                </LiquidGlassButton>
                <span className="host-settings-db-last-check">
                  最近自动巡检：{formatDateTime(config.lastAutoCheckAt)}
                </span>
              </div>

              {backupNotice ? (
                <div
                  className="host-settings-action-feedback"
                  data-tone={backupNotice.tone}
                  role={backupNotice.tone === "error" ? "alert" : "status"}
                >
                  {backupNotice.text}
                </div>
              ) : null}
            </>
          ) : (
            <p className="host-settings-db-empty">
              {loading ? "正在读取核心备份配置…" : "当前运行模式不支持 Host 滚动备份配置。"}
            </p>
          )}
        </div>
      </section>

      <section className="settings-control-section host-settings-group" data-setting-id="core-backup-history">
        <h3 className="settings-control-heading">
          <span>历史核心快照</span>
          {backups.length > 0 ? <span className="host-settings-db-count">{backups.length}</span> : null}
        </h3>
        <div className="settings-control-rows settings-group-body">
          {backups.length === 0 ? (
            <div className="host-settings-db-history-empty">
              <History aria-hidden="true" size={16} />
              <span>暂无核心备份快照。点击上方“立即备份核心内容”即可生成第一份核心数据快照。</span>
            </div>
          ) : (
            <ul className="host-settings-backup-list">
              {backups.map((item) => {
                const confirming = confirmRestoreId === item.backupId;
                return (
                  <li className="host-settings-backup-row" key={item.backupId}>
                    <div className="host-settings-backup-main">
                      <div className="host-settings-backup-title-line">
                        <strong className="host-settings-backup-name">{item.libraryName}</strong>
                        <span className="host-settings-backup-pill" data-kind={item.targetKind}>
                          {item.targetKind === "host" ? "全局配置" : "资源库"}
                        </span>
                        <span className="host-settings-backup-pill" data-trigger={item.triggerKind}>
                          {triggerLabel(item.triggerKind)}
                        </span>
                        {!item.fileExists ? (
                          <span className="host-settings-backup-pill" data-missing="true">
                            文件已缺失
                          </span>
                        ) : null}
                      </div>
                      <div className="host-settings-backup-meta">
                        <span>{formatDateTime(item.createdAt)}</span>
                        <span>核心快照 {formatByteSize(item.sizeBytes)}</span>
                        <span>原库 {formatByteSize(item.sourceSizeBytes)}</span>
                        <span>{item.coreRowCount.toLocaleString("zh-CN")} 条核心记录</span>
                      </div>
                    </div>

                    <div className="host-settings-backup-actions">
                      {item.fileExists ? (
                        <LiquidGlassButton
                          disabled={busy}
                          onClick={() => void revealPath(item.filePath)}
                          title={item.filePath}
                          type="button"
                        >
                          <FolderOpen aria-hidden="true" size={12} />
                          <span>定位</span>
                        </LiquidGlassButton>
                      ) : null}
                      {item.targetKind === "library" && item.fileExists ? (
                        <LiquidGlassButton
                          disabled={busy}
                          onClick={() => setConfirmRestoreId(confirming ? null : item.backupId)}
                          type="button"
                        >
                          <RotateCcw aria-hidden="true" size={12} />
                          <span>恢复</span>
                        </LiquidGlassButton>
                      ) : null}
                      <LiquidGlassButton
                        disabled={busy}
                        onClick={() => void handleDeleteBackup(item.backupId)}
                        tone="danger"
                        type="button"
                      >
                        <Trash2 aria-hidden="true" size={12} />
                        <span>删除</span>
                      </LiquidGlassButton>
                    </div>

                    {confirming ? (
                      <div className="host-settings-inline-confirm host-settings-backup-confirm" role="alert">
                        <span>
                          恢复会将「{item.libraryName}」还原到此时间点的核心数据，恢复前会自动保存当前状态的安全快照。确认继续？
                        </span>
                        <div className="host-settings-backup-confirm-buttons">
                          <LiquidGlassButton
                            disabled={busy}
                            onClick={() => setConfirmRestoreId(null)}
                            type="button"
                          >
                            取消
                          </LiquidGlassButton>
                          <LiquidGlassButton
                            disabled={busy}
                            onClick={() => void handleRestoreBackup(item.backupId)}
                            tone="primary"
                            type="button"
                          >
                            {busyAction === "restore" ? "正在恢复…" : "确认恢复"}
                          </LiquidGlassButton>
                        </div>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>
    </>
  );
}
