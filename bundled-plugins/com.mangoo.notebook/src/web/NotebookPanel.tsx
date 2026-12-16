export function NotebookPanel({ enabled }: { enabled: boolean }) {
  return (
    <section className="plugin-detail-section" aria-label="笔记库使用说明">
      <h3>{enabled ? "创建或切换笔记库" : "整理笔记与附件"}</h3>
      <p className="plugin-detail-description">
        {enabled
          ? "从主窗口左上角的资源库菜单选择「创建笔记库…」，也可以切换到已有的笔记库。"
          : "启用并授权后，可创建独立的笔记库，保存 Markdown、HTML 和文档附件。"}
      </p>
      {enabled && <p className="plugin-detail-description">在「设置 → 笔记」中调整默认视图、源码换行和 Markdown 排版。</p>}
    </section>
  );
}
