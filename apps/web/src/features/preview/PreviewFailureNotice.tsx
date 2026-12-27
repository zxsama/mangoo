import type { MediaRecord } from "@mangoo/core-client";

import { FileFormatArtwork } from "../media-grid/FileFormatArtwork";

export type PreviewFailureReason = "empty" | "corrupt";

export function isEmptyMediaFile(media: Pick<MediaRecord, "size">): boolean {
  return media.size === 0;
}

export function previewFailureCopy(
  media: Pick<MediaRecord, "kind">,
  reason: PreviewFailureReason
): { title: string; detail: string } {
  if (reason === "empty") {
    return {
      title: "空文件 (0 B)",
      detail: "文件内容为空，无法预览"
    };
  }
  if (media.kind === "video") {
    return {
      title: "视频无法解码",
      detail: "文件可能已损坏或格式不受支持，请检查文件及 FFmpeg，或用系统应用打开"
    };
  }
  return {
    title: "文件已损坏或无法预览",
    detail: "无法解码当前文件内容，请检查文件是否完整"
  };
}

export function PreviewFailureNotice({
  file,
  reason
}: {
  file: Pick<MediaRecord, "name" | "ext" | "kind">;
  reason: PreviewFailureReason;
}) {
  const copy = previewFailureCopy(file, reason);
  return (
    <>
      <FileFormatArtwork file={file} />
      <div className="preview-failure-copy">
        <strong className="preview-failure-title">{copy.title}</strong>
        <span className="preview-failure-detail">{copy.detail}</span>
      </div>
    </>
  );
}
