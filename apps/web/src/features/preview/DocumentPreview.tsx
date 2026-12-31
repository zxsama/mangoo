import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { MediaRecord, SaveTextPreviewResponse, TextPreviewResponse } from "@mangoo/core-client";
import { createCoreClient } from "../../core/client";
import { LiquidGlassButton } from "../../design/liquid-glass";
import { MediaLoadingRing } from "../loading/MediaLoadingRing";
import { documentKind } from "../media-grid/fileFormat";
import { matchCloseOrReturnShortcut, useShortcutBindings } from "../shortcuts/shortcutBindings";
import { shortcutAddress } from "./documentSource";
import "./documentPreview.css";

const SourcePreview = lazy(() => import("./SourcePreview"));
const WebPreview = lazy(() => import("./WebPreview"));

const MAX_DOCUMENT_PREVIEW_CACHE_ENTRIES = 16;

interface DisplayedDocumentState {
  file: MediaRecord;
  content: TextPreviewResponse;
}

const documentPreviewCache = new Map<string, TextPreviewResponse>();
let activeDocumentSnapshot: DisplayedDocumentState | null = null;
let mountedDocumentPreviewCount = 0;

function documentCacheKey(file: MediaRecord): string {
  return `${file.id}:${file.contentVersion ?? file.mtime ?? ""}`;
}

function readCachedDocumentPreview(file: MediaRecord): TextPreviewResponse | undefined {
  const key = documentCacheKey(file);
  const cached = documentPreviewCache.get(key);
  if (!cached) return undefined;
  documentPreviewCache.delete(key);
  documentPreviewCache.set(key, cached);
  return cached;
}

function writeCachedDocumentPreview(file: MediaRecord, content: TextPreviewResponse): void {
  const key = documentCacheKey(file);
  documentPreviewCache.delete(key);
  documentPreviewCache.set(key, content);
  while (documentPreviewCache.size > MAX_DOCUMENT_PREVIEW_CACHE_ENTRIES) {
    const oldestKey = documentPreviewCache.keys().next().value;
    if (oldestKey === undefined) break;
    documentPreviewCache.delete(oldestKey);
  }
}

export default function DocumentPreview({ file, onReady, onClose, onSaveTextPreview, onSetCover }: {
  file: MediaRecord;
  onSaveTextPreview?: (
    fileId: number,
    text: string,
    expectedContentVersion: string
  ) => Promise<SaveTextPreviewResponse>;
  onSetCover?: (fileId: number, image: Blob) => Promise<boolean>;
  onReady: () => void;
  onClose: () => void;
}) {
  const { bindings } = useShortcutBindings();
  const [displayed, setDisplayed] = useState<DisplayedDocumentState | null>(() => {
    const cached = readCachedDocumentPreview(file);
    if (cached) {
      return { file, content: cached };
    }
    return activeDocumentSnapshot;
  });
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [source, setSource] = useState(false);
  const ready = useRef(onReady);
  ready.current = onReady;
  const fileRef = useRef(file);
  fileRef.current = file;
  const flushSaveRef = useRef<(() => Promise<boolean>) | null>(null);

  useEffect(() => {
    mountedDocumentPreviewCount += 1;
    return () => {
      mountedDocumentPreviewCount = Math.max(0, mountedDocumentPreviewCount - 1);
      queueMicrotask(() => {
        if (mountedDocumentPreviewCount === 0) {
          activeDocumentSnapshot = null;
        }
      });
    };
  }, []);

  useEffect(() => {
    const currentFile = fileRef.current;
    const cached = readCachedDocumentPreview(currentFile);
    setError(false);
    if (cached) {
      const next: DisplayedDocumentState = { file: currentFile, content: cached };
      activeDocumentSnapshot = next;
      setDisplayed(next);
      setSource(false);
      ready.current();
    }

    const controller = new AbortController();
    void createCoreClient().getTextPreview(currentFile.id, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      writeCachedDocumentPreview(currentFile, result);
      const next: DisplayedDocumentState = { file: currentFile, content: result };
      activeDocumentSnapshot = next;
      setDisplayed(next);
      setSource(false);
    }).catch(() => {
      if (!controller.signal.aborted && !cached) setError(true);
    }).finally(() => {
      if (!controller.signal.aborted) ready.current();
    });
    return () => controller.abort();
  }, [file.id, file.contentVersion, attempt]);

  const handleClose = useCallback(() => {
    activeDocumentSnapshot = null;
    void flushSaveRef.current?.();
    onClose();
  }, [onClose]);

  const handleReturnToWeb = useCallback(() => {
    void flushSaveRef.current?.().finally(() => {
      setSource(false);
    });
  }, []);

  const handleSavedContent = useCallback((preview: TextPreviewResponse) => {
    const currentFile = fileRef.current;
    writeCachedDocumentPreview(currentFile, preview);
    const next: DisplayedDocumentState = { file: currentFile, content: preview };
    activeDocumentSnapshot = next;
    setDisplayed(next);
  }, []);

  const displayedFile = displayed?.file ?? file;
  const content = displayed?.content;
  const isShowingCurrentFile = displayed?.file.id === file.id;
  const kind = documentKind(displayedFile);
  const loading = <div className="document-preview-status" role="status"><MediaLoadingRing /> 正在读取文件</div>;
  const address = kind === "link" && content && !content.truncated ? shortcutAddress(content.text) : null;
  const page = kind === "page" && !content?.truncated;
  const canDisplay = page || !!address;

  return <div className="document-preview" data-no-drag="true" onKeyDown={event => {
    const editableTarget =
      event.target instanceof HTMLElement &&
      (event.target.isContentEditable ||
        event.target.tagName === "INPUT" ||
        event.target.tagName === "TEXTAREA" ||
        event.target.tagName === "SELECT");
    if (!event.defaultPrevented && matchCloseOrReturnShortcut(event, bindings, { allowSecondary: !editableTarget })) {
      event.preventDefault();
      event.stopPropagation();
      handleClose();
    }
  }}>
    <Suspense fallback={loading}>
      {error ? (
        <div className="document-preview-status" role="alert">无法读取文本，文件可能已移动或使用了不支持的编码。
          <LiquidGlassButton type="button" onClick={() => setAttempt(value => value + 1)}>重试</LiquidGlassButton>
        </div>
      ) : !content ? loading : source || !canDisplay ? (
        <>
          {kind !== "source" && <div className="document-preview-bar">
            {canDisplay ? <LiquidGlassButton type="button" tone="control" onClick={handleReturnToWeb}>返回网页</LiquidGlassButton>
              : <span>{kind === "link" ? "没有可打开的 HTTP 或 HTTPS 链接" : "网页过大，已切换为源码预览"}</span>}
          </div>}
          <SourcePreview
            key={displayedFile.id}
            content={content}
            contentVersion={displayedFile.contentVersion ?? ""}
            fileId={displayedFile.id}
            fileName={displayedFile.name}
            flushSaveRef={flushSaveRef}
            onSaveTextPreview={isShowingCurrentFile ? onSaveTextPreview : undefined}
            onSavedContent={handleSavedContent}
          />
        </>
      ) : (
        <WebPreview name={displayedFile.name} address={address} html={page ? content.text : null}
          hasCover={!!displayedFile.customThumbnailVersion} saveCover={isShowingCurrentFile && onSetCover ? image => onSetCover(displayedFile.id, image) : undefined}
          onSource={() => setSource(true)} onClose={handleClose} />
      )}
    </Suspense>
  </div>;
}
