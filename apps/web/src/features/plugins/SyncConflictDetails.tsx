import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { SyncConflictRecord } from "@mangoo/core-client";
import type { createCoreClient } from "../../core/client";
import { getDesktopShellActions, revealPath } from "../../core/desktop";
import { libraryItemPath } from "../../core/libraryPath";
import { DisclosureSummary } from "../../design/SectionDisclosure";
import { LiquidGlassButton } from "../../design/liquid-glass";

type Props = {
  libraryUuid: string;
  client: ReturnType<typeof createCoreClient>;
  locked: boolean;
};

function guidance(row: SyncConflictRecord) {
  switch (row.conflictKind) {
    case "content-heads":
      return "不同设备各有修改。请先备份各版本，合并保存后重新扫描目录。";
    case "path-conflict":
      return row.details &&
        typeof row.details === "object" &&
        "code" in row.details &&
        row.details.code === "unsupported_destination"
        ? "无法写入此位置，请检查目标目录和文件名。"
        : "已保留本机同名文件。备份并移开后，系统会重试接收。";
    case "location-heads":
      return "不同设备移动或重命名了同一项目，请核对目录与名称。";
    default:
      return "请核对各设备上的版本和文件位置。";
  }
}

function ConflictPage({ client, libraryUuid, locked }: Props) {
  const [pages, setPages] = useState<string[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const cursor = pages.at(-1);
  const query = useQuery({
    queryKey: ["plugins", "library-conflicts", libraryUuid, cursor],
    gcTime: 0,
    refetchInterval: 15000,
    queryFn: async ({ signal }) => {
      const context = await client.getActiveLibrary({ signal });
      const active = context.library?.libraryUuid === libraryUuid;
      const page = await client.listLibrarySyncConflicts(
        libraryUuid,
        { cursor, limit: 5, openOnly: true },
        { signal }
      );
      const items = await Promise.all(
        page.items.map(async (row) => {
          const file =
            active && row.localFileId
              ? await client.getMedia(row.localFileId, { signal, requestPriority: "background" }).catch(() => null)
              : null;
          return { row, file };
        })
      );
      if (active && (await client.getActiveLibrary({ signal })).contextRevision !== context.contextRevision) {
        throw new Error("资源库已切换");
      }
      return { items, active, revision: context.contextRevision, next: page.nextCursor };
    }
  });
  const data = query.data;

  async function locate(fileId: number) {
    setProblem(null);
    try {
      const context = await client.getActiveLibrary();
      if (context.contextRevision !== data?.revision || context.library?.libraryUuid !== libraryUuid)
        throw new Error("资源库已切换");
      const [file, roots] = await Promise.all([client.getMedia(fileId), client.listRoots()]);
      const root = roots.items.find((item) => item.id === file.rootId);
      const target = { rootId: file.rootId, folderId: file.folderId, fileName: file.name };
      const path =
        root &&
        (libraryItemPath(root, [], target) ??
          libraryItemPath(root, (await client.listFolderAncestors(file.folderId)).items, target));
      if (
        !path ||
        (await client.getActiveLibrary()).contextRevision !== context.contextRevision ||
        !(await revealPath(path))
      )
        throw new Error("无法定位文件");
    } catch {
      setProblem("无法定位文件，请检查当前资源库和文件位置。");
      void query.refetch();
    }
  }

  if (query.isError)
    return (
      <div className="plugin-setting-row">
        <span role="alert">暂时无法读取冲突明细。</span>
        <LiquidGlassButton type="button" onClick={() => void query.refetch()}>
          重试
        </LiquidGlassButton>
      </div>
    );
  if (!data) return <span role="status">正在读取冲突明细…</span>;
  return (
    <div className="plugin-disclosure-body">
      {!data.active && <span>请先打开此库，再展开明细查看冲突文件名。</span>}
      {!data.items.length && <span role="status">本页没有待处理的冲突。</span>}
      {data.items.map(({ row, file }) => (
        <div key={row.conflictUuid} className="plugin-setting-row">
          <div className="plugin-setting-label">
            <strong>{file?.name ?? (row.conflictKind === "location-heads" ? "位置冲突" : "文件冲突")}</strong>
            <span>{guidance(row)}</span>
          </div>
          {file && getDesktopShellActions() && (
            <LiquidGlassButton type="button" disabled={locked} onClick={() => void locate(file.id)}>
              定位文件
            </LiquidGlassButton>
          )}
        </div>
      ))}
      {problem && <span role="alert">{problem}</span>}
      {(cursor || data.next) && (
        <div className="plugin-action-row">
          <LiquidGlassButton type="button" disabled={!cursor} onClick={() => setPages(pages.slice(0, -1))}>
            上一页
          </LiquidGlassButton>
          <LiquidGlassButton
            type="button"
            disabled={!data.next}
            onClick={() => data.next && setPages([...pages, data.next])}
          >
            下一页
          </LiquidGlassButton>
        </div>
      )}
    </div>
  );
}

export function SyncConflictDetails(props: Props) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details
      className="plugin-disclosure plugin-sync-conflicts"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <DisclosureSummary label="查看冲突明细" />
      {expanded && <ConflictPage {...props} />}
    </details>
  );
}
