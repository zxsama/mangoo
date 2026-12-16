import type {
  LibrarySyncStatus,
  RemoteLibraryRoot,
  RemoteLibrarySummary,
  SyncRestoreStartItem
} from "@mangoo/core-client";
import { shellPath } from "../../core/libraryPath.ts";

export function syncPhaseText(state: LibrarySyncStatus) {
  if (state.lifecycle === "paused") return "已暂停";
  if (state.lifecycle === "local-only") return "仅本机";
  if (state.phase === "compatibility-locked") return "请更新 Mangoo 再继续同步";
  if (state.lifecycle === "error") return "同步中断";
  if (state.lifecycle === "unbinding") return "正在断开";
  if (state.lifecycle === "restoring") {
    if (state.conflictCount) return "恢复中 · " + state.conflictCount + " 项冲突";
    if (state.restoreItemsTotal != null && state.restoreItemsTotal > 0) {
      return "正在恢复文件 · " + (state.restoreItemsDone ?? 0) + " / " + state.restoreItemsTotal;
    }
    return state.catalogReadiness === "restoring" ? "正在恢复目录" : "正在恢复文件";
  }
  if (state.lifecycle === "enabling") return state.phase === "publishing" ? "正在发布资源库" : "准备首次同步";
  if (state.phase === "retry-wait") return "等待重试";
  const change = [];
  if (state.pendingUploadItems) change.push("待发送 " + state.pendingUploadItems);
  if (state.pendingDownloadItems) change.push("待接收 " + state.pendingDownloadItems);
  if (state.conflictCount) change.push("冲突 " + state.conflictCount);
  if (change.length) return change.join(" · ");
  return state.lastSuccessAt
    ? "上次检查 " +
        new Date(state.lastSuccessAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    : "等待首次检查";
}

export function syncProblem(code: string) {
  switch (code) {
    case "path-unavailable":
    case "invalid-path":
      return "请选择本机已有的空目录，并确认有读写权限。";
    case "path-occupied":
    case "path-overlap":
      return "目录中已有文件或与现有位置重叠，请更换空目录。";
    case "insufficient-space":
      return "目标磁盘空间不足，请换一个位置。";
    case "inventory-changed":
      return "另一台设备已更新目录，请重新选择要恢复的资源库。";
    case "restore-action-not-allowed":
      return "目录已经开始写入，请等待恢复完成。";
    case "stale-library-context":
    case "stale_library_context":
      return "当前资源库已切换，请重新确认。";
    case "invalid_sync_folder":
      return "请选择独立的共享目录，避开数据库和原始文件夹。";
    case "authorization-required":
      return "请重新检查同步目录和插件权限。";
    default:
      return code;
  }
}

export function childPath(base: string, part: string) {
  const parent = shellPath(base.trim());
  const split = parent.includes("\\") ? "\\" : "/";
  return parent.replace(/[\\/]+$/, "") + split + part;
}

export function restoreFolders(roots: RemoteLibraryRoot[], placement: string) {
  const taken = new Set(["database", "mangoosync"]);
  return roots.map((root, index) => {
    const label = root.materializedName
      .trim()
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
      .replace(/[. ]+$/, "");
    const stem =
      !label || /^(con|nul|prn|aux|lpt[0-9]|com[0-9])(?:\.|$)/i.test(label) ? "Files " + (index + 1) : label;
    let name = stem;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = stem + " (" + n + ")";
    taken.add(name.toLowerCase());
    return {
      ...root,
      selected: root.compatible && root.selectedByDefault,
      targetPath: childPath(placement, name)
    };
  });
}

export type RestoreFolder = ReturnType<typeof restoreFolders>[number];

export function restoreItem(
  remote: RemoteLibrarySummary,
  placementBase: string,
  inventoryFence: string,
  folders: RestoreFolder[]
): SyncRestoreStartItem {
  const { accountUuid, libraryUuid, name } = remote;
  if (!folders.length) return { restoreMode: "legacy-library", accountUuid, libraryUuid, placementBase, name };
  return {
    restoreMode: "root-aware",
    accountUuid,
    libraryUuid,
    placementBase,
    inventoryFence,
    roots: folders.map((folder) => ({
      rootUuid: folder.rootUuid,
      expectedLogicalRevision: folder.logicalRevision,
      expectedMaterializationFingerprint: folder.materializationFingerprint,
      selected: folder.selected,
      ...(folder.selected ? { targetPath: folder.targetPath.trim() } : {})
    }))
  };
}
