import type { PluginRuntimeState } from "@mangoo/core-client";

const STATUS_LABEL: Record<PluginRuntimeState, string> = {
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

interface StatusPillProps {
  status: PluginRuntimeState;
  title?: string;
}

export function StatusPill({ status, title }: StatusPillProps) {
  return (
    <span
      className={`plugin-status-pill plugin-status-pill-${status}`}
      title={title}
    >
      <span data-button-content>{STATUS_LABEL[status]}</span>
    </span>
  );
}
