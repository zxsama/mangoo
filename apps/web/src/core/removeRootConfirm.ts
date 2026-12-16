export const REMOVE_ROOT_CONFIRM = {
  title: (name: string) => `从库移除「${name}」?`,
  body:
    "重新添加文件夹时，可重建索引和自动缩略图。\n" +
    "评分、标签、备注和自定义缩略图将永久丢失，无法恢复。\n" +
    "磁盘上的原文件不受影响。",
  confirmLabel: "移除",
  cancelLabel: "取消"
} as const;
