import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { MediaRecord, TextPreviewResponse } from "@mangoo/core-client";
import { createCoreClient } from "../../core/client";
import { LiquidGlassButton } from "../../design/liquid-glass";
import { MediaLoadingRing } from "../loading/MediaLoadingRing";
import { documentKind } from "../media-grid/fileFormat";
import { shortcutAddress } from "./documentSource";
import "./documentPreview.css";

const SourcePreview = lazy(() => import("./SourcePreview"));
const WebPreview = lazy(() => import("./WebPreview"));

export default function DocumentPreview({ file, onReady, onClose, onSetCover }: {
  file: MediaRecord;
  onSetCover?: (fileId: number, image: Blob) => Promise<boolean>;
  onReady: () => void;
  onClose: () => void;
}) {
  const [content, setContent] = useState<TextPreviewResponse>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [source, setSource] = useState(false);
  const ready = useRef(onReady);
  ready.current = onReady;
  const kind = documentKind(file);
  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    void createCoreClient().getTextPreview(file.id, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setContent(result);
    }).catch(() => {
      if (!controller.signal.aborted) setError(true);
    }).finally(() => {
      if (!controller.signal.aborted) ready.current();
    });
    return () => controller.abort();
  }, [file.id, attempt]);

  const loading = <div className="document-preview-status" role="status"><MediaLoadingRing /> 正在读取文件</div>;
  const address = kind === "link" && content && !content.truncated ? shortcutAddress(content.text) : null;
  const page = kind === "page" && !content?.truncated;
  const canDisplay = page || !!address;
  return <div className="document-preview" data-no-drag="true" onKeyDown={event => {
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      onClose();
    }
    event.stopPropagation();
  }}>
    <Suspense fallback={loading}>
      {error ? (
        <div className="document-preview-status" role="alert">无法读取文本，文件可能已移动或使用了不支持的编码。
          <LiquidGlassButton type="button" onClick={() => setAttempt(value => value + 1)}>重试</LiquidGlassButton>
        </div>
      ) : !content ? loading : source || !canDisplay ? (
        <>
          {kind !== "source" && <div className="document-preview-bar">
            {canDisplay ? <LiquidGlassButton type="button" tone="control" onClick={() => setSource(false)}>返回网页</LiquidGlassButton>
              : <span>{kind === "link" ? "没有可打开的 HTTP 或 HTTPS 链接" : "网页过大，已切换为源码预览"}</span>}
          </div>}
          <SourcePreview fileName={file.name} content={content} />
        </>
      ) : (
        <WebPreview name={file.name} address={address} html={page ? content.text : null}
          hasCover={!!file.customThumbnailVersion} saveCover={onSetCover ? image => onSetCover(file.id, image) : undefined}
          onSource={() => setSource(true)} onClose={onClose} />
      )}
    </Suspense>
  </div>;
}
