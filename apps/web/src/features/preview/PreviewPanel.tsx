import { FolderGlyph } from "../library/FolderGlyph";
import { type ReactNode } from "react";
import type { FolderRecord, MediaRecord, ThumbnailResponse } from "@mangoo/core-client";
import { MediaLoadingRing } from "../loading/MediaLoadingRing";
import { MediaPreview } from "./MediaPreview";
import { fileTypeLabel } from "../media-grid/fileFormat";
import { FileFormatBadge } from "../media-grid/FileFormatArtwork";
import { isThumbnailUnavailable } from "../../core/mediaResources";

interface PreviewPanelProps {
  selectedFolder: FolderRecord | null;
  parentFolderName?: string;
  selectedFolderCoverMedia: MediaRecord[];
  selectedFolderCoverThumbnail?: ThumbnailResponse;
  selectedMedia: MediaRecord | null;
  thumbnail?: ThumbnailResponse;
  showPreviewImage?: boolean;
  // Suppress the "No selection" placeholder (e.g. during a library switch, when
  // the transient empty state should read as blank, not as a real empty panel).
  suppressEmptyState?: boolean;
  children?: ReactNode;
}

export function PreviewPanel({
  selectedFolder,
  parentFolderName,
  selectedFolderCoverMedia,
  selectedFolderCoverThumbnail,
  selectedMedia,
  showPreviewImage = true,
  suppressEmptyState = false,
  thumbnail,
  children
}: PreviewPanelProps) {
  const folderCoverMedia = selectedFolderCoverMedia[0] ?? null;

  return (
    <aside
      className="inspector-panel preview-panel"
      aria-label="Preview"
    >
      {selectedMedia ? (
        <>
          {showPreviewImage ? (
            <div className="preview-stage">
              <MediaPreview
                media={selectedMedia}
                onMediaReady={undefined}
                source="thumbnail"
                thumbnail={thumbnail}
                preserveNaturalFrame={false}
                preferOriginalWhilePending
              />
              <FileFormatBadge file={selectedMedia} />
            </div>
          ) : null}
          <dl className="metadata-list">
            <dt>名称</dt>
            <dd>{selectedMedia.name}</dd>
            <dt>类型</dt>
            <dd>{fileTypeLabel(selectedMedia)}</dd>
            <dt>大小</dt>
            <dd>{formatBytes(selectedMedia.size)}</dd>
            {selectedMedia.width && selectedMedia.height ? (
              <><dt>尺寸</dt><dd>{selectedMedia.width} × {selectedMedia.height}</dd></>
            ) : null}
            {selectedMedia.durationMs ? (
              <><dt>时长</dt><dd>{formatDuration(selectedMedia.durationMs)}</dd></>
            ) : null}
            {selectedMedia.mtime > 0 && selectedMedia.mtime <= 8.64e12 ? (
              <><dt>修改时间</dt><dd>{modifiedAt.format(selectedMedia.mtime * 1000)}</dd></>
            ) : null}
            <dt>缩略图</dt>
            <dd>{selectedMedia.customThumbnailVersion ? "自定义" : thumbnailStatus(thumbnail?.state ??
              (isThumbnailUnavailable(selectedMedia) && selectedMedia.thumbnailState !== "ready" ? "unavailable" : selectedMedia.thumbnailState))}</dd>
          </dl>
          {children}
        </>
      ) : selectedFolder ? (
        <>
          <div className="preview-stage">
            {folderCoverMedia ? (
              <MediaPreview
                media={folderCoverMedia}
                onMediaReady={undefined}
                source="thumbnail"
                thumbnail={selectedFolderCoverThumbnail}
                preserveNaturalFrame={false}
                preferOriginalWhilePending
              />
            ) : (
              <div className="preview-folder-cover-empty" aria-hidden="true">
                <FolderGlyph icon={selectedFolder.icon} color={selectedFolder.color} size={34} />
              </div>
            )}
          </div>
          <dl className="metadata-list">
            <dt>名称</dt>
            <dd>{selectedFolder.name}</dd>
            <dt>类型</dt>
            <dd>{selectedFolder.parentId === null ? "根目录" : "文件夹"}</dd>
            {parentFolderName && <><dt>上级目录</dt><dd>{parentFolderName}</dd></>}
          </dl>
        </>
      ) : (
        suppressEmptyState ? null : (
          <div className="empty-panel">选择文件或文件夹查看详情</div>
        )
      )}
    </aside>
  );
}

function thumbnailStatus(state: ThumbnailResponse["state"] | string | null | undefined): ReactNode {
  if (state === "ready") {
    return "已生成";
  }
  if (state === "failed") {
    return "生成失败";
  }
  if (state === "skipped_small") {
    return "使用原图";
  }
  if (state === "unavailable") return "文件图标";
  return (
    <span aria-label="正在加载缩略图" className="metadata-inline-spinner" role="status">
      <MediaLoadingRing size={16} />
    </span>
  );
}

const modifiedAt = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false
});

function formatDuration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return [hours || null, minutes, seconds % 60].filter(value => value !== null)
    .map((value, index) => index ? String(value).padStart(2, "0") : value).join(":");
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(2)} GB`;
}
