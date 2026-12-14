import { useEffect, useState } from "react";
import type { WorkspaceReleaseStatus } from "@mangoo/core-client";
import { createCoreClient, DisclosureSummary, OverlayInlineStatus } from "@mangoo/web/plugin-host";

const labels = { restored: "已恢复原位置", exited: "窗口已退出", "left-in-windows": "已留在 Windows", "position-unconfirmed": "位置待确认" };
export function DesktopPanel({ refreshKey }: { enabled: boolean; refreshKey?: unknown }) {
  const [result, setResult] = useState<WorkspaceReleaseStatus>();
  const [error, setError] = useState("");
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const status = await createCoreClient().getWorkspaceReleaseStatus("com.mangoo.infinite-desktop");
        if (stopped) return;
        setResult(status);
        setError("");
        if (status.pendingCount) timer = setTimeout(read, 1000);
      } catch { if (!stopped) setError("无法读取窗口交还记录"); }
    }
    void read();
    return () => { stopped = true; clearTimeout(timer); };
  }, [refreshKey]);
  const outcomes = result?.lastRelease?.outcomes ?? [];
  if (!error && !result?.pendingCount && !outcomes.length) return null;
  return <section className="plugin-detail-section">
    {Boolean(result?.pendingCount) && <OverlayInlineStatus tone="info">正在交还窗口</OverlayInlineStatus>}
    {error && <OverlayInlineStatus tone="error">{error}</OverlayInlineStatus>}
    {outcomes.length > 0 && <details className="plugin-disclosure">
      <DisclosureSummary label={`上次交还 · ${outcomes.length} 扇窗口`} />
      <div className="plugin-disclosure-body">
        <dl className="plugin-detail-meta">{Object.entries(labels).map(([key, label]) => {
          const count = outcomes.filter(outcome => outcome.status === key).length;
          return count ? <div key={key}><dt>{label}</dt><dd>{count}</dd></div> : null;
        })}</dl>
      </div>
    </details>}
  </section>;
}
