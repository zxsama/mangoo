import type { PluginNotificationRequest } from "@mangoo/core-client";
import type { NoteImportResult } from "./importNotes";

export type NotebookNotice = Omit<PluginNotificationRequest, "occurrenceId" | "libraryId">;

function limitText(value: string, limit: number) {
  const characters = Array.from(value.trim());
  return characters.length > limit ? characters.slice(0, limit - 1).join("") + "…" : characters.join("");
}

export function notebookNoticeRequest(notice: NotebookNotice) {
  return {
    occurrenceId: crypto.randomUUID(),
    status: notice.status,
    origin: notice.origin ?? "user",
    title: limitText(notice.title, 120),
    summary: limitText(notice.summary, 1000),
    ...(notice.detail?.trim() ? { detail: limitText(notice.detail, 8192) } : {}),
  };
}

export function notebookImportNotice(result: NoteImportResult): NotebookNotice {
  const { imported, failures, skipped, missing, cancelled, stoppedReason } = result;
  const failed = failures.length > 0 || !!stoppedReason || !imported.length;
  const title = cancelled ? "笔记导入已停止" : failed
    ? (imported.length ? "笔记导入部分完成" : "笔记导入失败") : "笔记导入完成";
  const counts = [`成功 ${imported.length} 篇`];
  if (failures.length) counts.push(`失败 ${failures.length} 个`);
  if (skipped.length) counts.push(`未导入 ${skipped.length} 个`);
  if (missing.length) counts.push(`缺少 ${missing.length} 个资源`);

  const sections: string[] = [];
  if (cancelled) sections.push("已保留导入成功的笔记，剩余文件未处理。");
  if (stoppedReason) sections.push("停止原因：" + limitText(stoppedReason, 512));
  // Reserve room for each category even when a batch has many long filenames.
  const categories = [failures, skipped, missing].filter(items => items.length > 0).length;
  const available = 8192 - Array.from(sections.join("\n\n")).length - 2 * categories;
  const sectionLimit = Math.floor(available / Math.max(categories, 1));
  const list = (label: string, count: number, item: (index: number) => string) => {
    if (!count) return;
    const lines = Array.from({ length: Math.min(count, 50) }, (_, index) => item(index));
    if (count > lines.length) lines.push(`另有 ${count - lines.length} 项`);
    sections.push(limitText(label + "\n" + lines.join("\n"), sectionLimit));
  };
  list("未能导入", failures.length, index => {
    const { name, message } = failures[index];
    const filename = name.slice(name.lastIndexOf("/") + 1);
    return filename && message.startsWith(filename + " 导入失败")
      ? name + message.slice(filename.length) : name + " · " + message;
  });
  list("未处理或不支持的文件", skipped.length, index => skipped[index]);
  list("正文已保留，请补充这些资源", missing.length, index => missing[index]);
  return {
    status: cancelled ? "cancelled" : failed ? "failed" : "succeeded",
    title, summary: counts.join(" · "), detail: sections.join("\n\n") || undefined,
  };
}
