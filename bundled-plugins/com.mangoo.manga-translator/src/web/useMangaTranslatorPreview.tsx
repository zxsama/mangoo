import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  MangaFolderJobStatus,
  MangaPageTranslation,
  MangaTranslatorBackend,
  MangaTranslatorConfig,
  MediaRecord
} from "@mangoo/core-client";
import {
  AnchoredOverlay,
  CoreApiError,
  LiquidGlassButton,
  OverlayMenuItem,
  OverlayMenuList,
  QuietButton,
  createCoreClient,
  icons
} from "@mangoo/web/plugin-host";
import { MangaTranslationOverlay } from "./MangaTranslationOverlay.tsx";
import "./mangaTranslator.css";

export interface MangaTranslatorFolderScope {
  folderId: number | null;
  rootId: number | null;
  includeDescendants: boolean;
  fileIds?: number[];
}

export interface UseMangaTranslatorPreviewOptions {
  enabled: boolean;
  previewOpen: boolean;
  activeMediaIds: number[];
  upcomingMediaIds: number[];
  folderScope: MangaTranslatorFolderScope;
}

export interface MangaTranslatorPreviewController {
  config: MangaTranslatorConfig | null;
  overlayVisible: boolean;
  setOverlayVisible: (visible: boolean) => void;
  liveTranslateEnabled: boolean;
  setLiveTranslateEnabled: (enabled: boolean) => void;
  folderJob: MangaFolderJobStatus | null;
  currentPageTranslated: boolean;
  currentPageTranslating: boolean;
  translatePage: (fileId: number, options?: { force?: boolean }) => Promise<void>;
  startFolderPretranslate: (force?: boolean) => Promise<void>;
  cancelFolderPretranslate: () => Promise<void>;
  refreshConfig: () => Promise<void>;
  renderPageOverlay: (media: MediaRecord) => ReactNode;
}

function errorMessage(error: unknown): string {
  if (error instanceof CoreApiError) {
    const body = error.body as { error?: { message?: string } | string; message?: string } | null;
    if (body && typeof body === "object") {
      if (typeof body.error === "object" && body.error && typeof body.error.message === "string" && body.error.message.trim()) {
        return body.error.message;
      }
      if (typeof body.message === "string" && body.message.trim()) {
        return body.message;
      }
      if (typeof body.error === "string" && body.error.trim()) {
        return body.error;
      }
    }
    return error.message;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

function backendShortLabel(backend: MangaTranslatorBackend | undefined): string {
  switch (backend) {
    case "local-onnx":
      return "本地 ONNX";
    case "external-server":
      return "外部服务";
    default:
      return "视觉大模型";
  }
}

export function useMangaTranslatorPreview({
  enabled,
  previewOpen,
  activeMediaIds,
  upcomingMediaIds,
  folderScope
}: UseMangaTranslatorPreviewOptions): MangaTranslatorPreviewController {
  const client = useMemo(() => createCoreClient(), []);
  const [config, setConfig] = useState<MangaTranslatorConfig | null>(null);
  const [overlayVisible, setOverlayVisible] = useState(true);
  const [liveTranslateEnabled, setLiveTranslateEnabled] = useState(false);
  const [translationsById, setTranslationsById] = useState<Record<number, MangaPageTranslation>>({});
  const [translatingIds, setTranslatingIds] = useState<Set<number>>(() => new Set());
  const [errorsById, setErrorsById] = useState<Record<number, string>>({});
  const [folderJob, setFolderJob] = useState<MangaFolderJobStatus | null>(null);

  const translationsRef = useRef(translationsById);
  translationsRef.current = translationsById;
  const inFlightRef = useRef<Set<number>>(new Set());
  const checkedCacheRef = useRef<Set<number>>(new Set());
  const configStampRef = useRef<string>("");

  const refreshConfig = useCallback(async () => {
    if (!enabled) return;
    try {
      const next = await client.getMangaTranslatorConfig();
      const stamp = JSON.stringify([
        next.backend,
        next.sourceLanguage,
        next.targetLanguage,
        next.apiBaseUrl,
        next.apiModel,
        next.externalServerKind,
        next.externalServerUrl,
        next.useInpainting,
        next.customPrompt
      ]);
      if (configStampRef.current && configStampRef.current !== stamp) {
        // Translation settings changed; clear stale in-memory cache so pages re-check Core cache.
        setTranslationsById({});
        checkedCacheRef.current.clear();
      }
      configStampRef.current = stamp;
      setConfig(next);
    } catch {
      // Plugin may be temporarily stopping or unavailable.
    }
  }, [client, enabled]);

  useEffect(() => {
    if (!enabled) {
      setLiveTranslateEnabled(false);
      setFolderJob(null);
      setTranslationsById({});
      setErrorsById({});
      checkedCacheRef.current.clear();
      return;
    }
    void refreshConfig();
    void client
      .getMangaFolderJob()
      .then((status) => setFolderJob(status))
      .catch(() => {});
  }, [client, enabled, refreshConfig]);

  useEffect(() => {
    if (!enabled || !previewOpen) return undefined;
    void refreshConfig();
    const onFocus = () => {
      void refreshConfig();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [enabled, previewOpen, refreshConfig]);

  const checkPageCache = useCallback(
    async (fileId: number, forceCheck = false) => {
      if (!enabled) return null;
      if (!forceCheck && (translationsRef.current[fileId] || checkedCacheRef.current.has(fileId))) {
        return translationsRef.current[fileId] ?? null;
      }
      checkedCacheRef.current.add(fileId);
      try {
        const lookup = await client.getMangaPageTranslation(fileId);
        if (lookup.cached && lookup.translation) {
          setTranslationsById((current) => ({
            ...current,
            [fileId]: lookup.translation!
          }));
          return lookup.translation;
        }
      } catch {
        checkedCacheRef.current.delete(fileId);
      }
      return null;
    },
    [client, enabled]
  );

  const runTranslatePage = useCallback(
    async (
      fileId: number,
      { force = false, priority = "interactive" }: { force?: boolean; priority?: "interactive" | "prefetch" } = {}
    ) => {
      if (!enabled) return;
      if (!force && translationsRef.current[fileId]) return;
      if (inFlightRef.current.has(fileId)) return;

      inFlightRef.current.add(fileId);
      if (priority === "interactive") {
        setTranslatingIds((current) => {
          const next = new Set(current);
          next.add(fileId);
          return next;
        });
        setErrorsById((current) => {
          if (!(fileId in current)) return current;
          const next = { ...current };
          delete next[fileId];
          return next;
        });
      }

      try {
        const result = await client.translateMangaPage(fileId, { force, priority });
        checkedCacheRef.current.add(fileId);
        setTranslationsById((current) => ({
          ...current,
          [fileId]: result
        }));
        if (priority === "interactive") {
          setOverlayVisible(true);
        }
      } catch (error) {
        if (priority === "interactive") {
          setErrorsById((current) => ({
            ...current,
            [fileId]: errorMessage(error)
          }));
        }
      } finally {
        inFlightRef.current.delete(fileId);
        if (priority === "interactive") {
          setTranslatingIds((current) => {
            if (!current.has(fileId)) return current;
            const next = new Set(current);
            next.delete(fileId);
            return next;
          });
        }
      }
    },
    [client, enabled]
  );

  const translatePage = useCallback(
    async (fileId: number, options?: { force?: boolean }) => {
      setOverlayVisible(true);
      await runTranslatePage(fileId, { force: options?.force ?? false, priority: "interactive" });
    },
    [runTranslatePage]
  );

  const activeIdsKey = activeMediaIds.join(",");
  const upcomingIdsKey = upcomingMediaIds.join(",");

  // Silently hydrate disk cache for visible pages, and when live translation is ON,
  // immediately translate visible page(s) and prefetch ahead pages.
  useEffect(() => {
    if (!enabled || !previewOpen || activeMediaIds.length === 0) return undefined;
    let cancelled = false;
    const lookaheadLimit = Math.max(0, Math.min(6, config?.autoLookahead ?? 2));

    void (async () => {
      for (const fileId of activeMediaIds) {
        if (cancelled) return;
        const cached = await checkPageCache(fileId);
        if (!cancelled && liveTranslateEnabled && !cached) {
          void runTranslatePage(fileId, { priority: "interactive" });
        }
      }
      if (cancelled || !liveTranslateEnabled || lookaheadLimit === 0) return;

      const prefetchIds = upcomingMediaIds
        .filter((id) => !activeMediaIds.includes(id))
        .slice(0, lookaheadLimit);
      for (const nextId of prefetchIds) {
        if (cancelled) return;
        const cached = await checkPageCache(nextId);
        if (!cancelled && !cached) {
          void runTranslatePage(nextId, { priority: "prefetch" });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    activeIdsKey,
    checkPageCache,
    config?.autoLookahead,
    enabled,
    liveTranslateEnabled,
    previewOpen,
    runTranslatePage,
    upcomingIdsKey
  ]);

  const startFolderPretranslate = useCallback(
    async (force = false) => {
      if (!enabled) return;
      try {
        const status = await client.startMangaFolderJob({
          folderId: folderScope.folderId,
          rootId: folderScope.rootId,
          includeDescendants: folderScope.includeDescendants,
          fileIds: folderScope.fileIds?.length ? folderScope.fileIds : undefined,
          force
        });
        setFolderJob(status);
        setOverlayVisible(true);
      } catch (error) {
        setFolderJob({
          jobId: null,
          state: "failed",
          total: 0,
          completed: 0,
          skipped: 0,
          failed: 0,
          currentFileId: null,
          currentFileName: null,
          lastError: errorMessage(error),
          startedAtMs: null,
          updatedAtMs: Date.now()
        });
      }
    },
    [client, enabled, folderScope.fileIds, folderScope.folderId, folderScope.includeDescendants, folderScope.rootId]
  );

  const cancelFolderPretranslate = useCallback(async () => {
    if (!enabled) return;
    try {
      const status = await client.cancelMangaFolderJob();
      setFolderJob(status);
    } catch {
      // Ignore cancel race.
    }
  }, [client, enabled]);

  const folderJobRunning = folderJob?.state === "running";

  useEffect(() => {
    if (!enabled || !folderJobRunning) return undefined;
    const timer = window.setInterval(() => {
      void client
        .getMangaFolderJob()
        .then((status) => {
          setFolderJob(status);
          for (const id of activeMediaIds) {
            if (!translationsRef.current[id]) {
              void checkPageCache(id, true);
            }
          }
        })
        .catch(() => {});
    }, 900);
    return () => window.clearInterval(timer);
  }, [activeIdsKey, checkPageCache, client, enabled, folderJobRunning]);

  const dismissError = useCallback((fileId: number) => {
    setErrorsById((current) => {
      if (!(fileId in current)) return current;
      const next = { ...current };
      delete next[fileId];
      return next;
    });
  }, []);

  const fontScale = config?.fontScale ?? 1.0;

  const renderPageOverlay = useCallback(
    (media: MediaRecord): ReactNode => {
      if (!enabled || media.kind !== "image") return null;
      const translation = translationsById[media.id] ?? null;
      const translating = translatingIds.has(media.id);
      const error = errorsById[media.id] ?? null;
      if (!translation && !translating && !error) return null;
      return (
        <MangaTranslationOverlay
          error={error}
          fontScale={fontScale}
          onDismissError={() => dismissError(media.id)}
          onRetry={() => void translatePage(media.id, { force: true })}
          translating={translating}
          translation={translation}
          visible={overlayVisible}
        />
      );
    },
    [dismissError, enabled, errorsById, fontScale, overlayVisible, translatePage, translatingIds, translationsById]
  );

  const primaryId = activeMediaIds[0] ?? null;
  const currentPageTranslated = primaryId !== null && Boolean(translationsById[primaryId]);
  const currentPageTranslating = primaryId !== null && translatingIds.has(primaryId);

  return {
    config,
    overlayVisible,
    setOverlayVisible,
    liveTranslateEnabled,
    setLiveTranslateEnabled,
    folderJob,
    currentPageTranslated,
    currentPageTranslating,
    translatePage,
    startFolderPretranslate,
    cancelFolderPretranslate,
    refreshConfig,
    renderPageOverlay
  };
}

export interface MangaTranslatorToolbarMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selectedMedia: MediaRecord | null;
  controller: MangaTranslatorPreviewController;
  onOpenPlugins: () => void;
}

export function MangaTranslatorToolbarMenu({
  open,
  onOpenChange,
  selectedMedia,
  controller,
  onOpenPlugins
}: MangaTranslatorToolbarMenuProps) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const isImage = selectedMedia?.kind === "image";
  const job = controller.folderJob;
  const jobRunning = job?.state === "running";
  const jobPercent =
    job && job.total > 0 ? Math.min(100, Math.round((job.completed / job.total) * 100)) : 0;

  useEffect(() => {
    if (open) {
      void controller.refreshConfig();
    }
  }, [controller.refreshConfig, open]);

  const activeHighlight =
    open ||
    controller.liveTranslateEnabled ||
    jobRunning ||
    (controller.overlayVisible && controller.currentPageTranslated);

  return (
    <div className="manga-translator-menu">
      <LiquidGlassButton
        ref={buttonRef}
        active={activeHighlight}
        aria-controls="manga-translator-root"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="漫画翻译"
        className="titlebar-icon-button"
        data-titlebar-control="manga-translator"
        onClick={() => onOpenChange(!open)}
        title="漫画翻译（浏览图层 / 实时翻译 / 文件夹预翻译）"
        tone="control"
        type="button"
      >
        <icons.Translate aria-hidden="true" size={15} weight="regular" />
      </LiquidGlassButton>

      <AnchoredOverlay
        anchor={buttonRef.current}
        ariaLabel="漫画翻译控制"
        className="overlay-titlebar-popover manga-translator-root"
        id="manga-translator-root"
        onDismiss={() => onOpenChange(false)}
        open={open}
        placement="bottom-end"
        preferredWidth={304}
        restoreFocusTarget={buttonRef.current}
        role="group"
        rootId="manga-translator"
      >
        <div className="mt-popover-header">
          <span className="mt-popover-title">漫画翻译</span>
          <span className="mt-popover-meta">
            {backendShortLabel(controller.config?.backend)} ·{" "}
            {controller.config?.sourceLanguage ?? "ja"} →{" "}
            {controller.config?.targetLanguage ?? "zh-CN"}
          </span>
        </div>

        <div className="preview-render-group">
          <OverlayMenuList ariaLabel="翻译开关" className="overlay-titlebar-menu" role="menu">
            <OverlayMenuItem
              aria-checked={controller.overlayVisible}
              checked={controller.overlayVisible}
              onClick={() => {
                controller.setOverlayVisible(!controller.overlayVisible);
                onOpenChange(false);
              }}
              role="menuitemcheckbox"
              selected={controller.overlayVisible}
            >
              显示翻译图层（原图/译文切换）
            </OverlayMenuItem>
            <OverlayMenuItem
              aria-checked={controller.liveTranslateEnabled}
              checked={controller.liveTranslateEnabled}
              onClick={() => {
                controller.setLiveTranslateEnabled(!controller.liveTranslateEnabled);
                onOpenChange(false);
              }}
              role="menuitemcheckbox"
              selected={controller.liveTranslateEnabled}
            >
              实时自动翻译（含后续预取）
            </OverlayMenuItem>
          </OverlayMenuList>
        </div>

        <div className="preview-render-group">
          <div className="preview-render-group-label">当前页面</div>
          <OverlayMenuList ariaLabel="当前页翻译操作" className="overlay-titlebar-menu" role="menu">
            <OverlayMenuItem
              disabled={!isImage || controller.currentPageTranslating}
              onClick={() => {
                if (selectedMedia && isImage) {
                  void controller.translatePage(selectedMedia.id, { force: false });
                  onOpenChange(false);
                }
              }}
              role="menuitem"
            >
              {controller.currentPageTranslating ? "正在翻译当前页…" : "翻译当前页"}
            </OverlayMenuItem>
            {controller.currentPageTranslated ? (
              <OverlayMenuItem
                disabled={!isImage || controller.currentPageTranslating}
                onClick={() => {
                  if (selectedMedia && isImage) {
                    void controller.translatePage(selectedMedia.id, { force: true });
                    onOpenChange(false);
                  }
                }}
                role="menuitem"
              >
                重新翻译当前页（忽略缓存）
              </OverlayMenuItem>
            ) : null}
          </OverlayMenuList>
        </div>

        <div className="preview-render-group">
          <div className="preview-render-group-label">文件夹预翻译</div>
          <div className="mt-folder-job-box">
            {jobRunning && job ? (
              <>
                <div className="mt-folder-job-summary">
                  <span>
                    进度 {job.completed} / {job.total}（跳过 {job.skipped}，失败 {job.failed}）
                  </span>
                  <span>{jobPercent}%</span>
                </div>
                <div
                  aria-valuemax={100}
                  aria-valuemin={0}
                  aria-valuenow={jobPercent}
                  className="mt-progress-track"
                  role="progressbar"
                >
                  <div className="mt-progress-fill" style={{ width: `${jobPercent}%` }} />
                </div>
                {job.currentFileName ? (
                  <div className="mt-folder-job-file">正在处理：{job.currentFileName}</div>
                ) : null}
                <div className="mt-folder-job-actions">
                  <QuietButton onClick={() => void controller.cancelFolderPretranslate()}>
                    取消预翻译
                  </QuietButton>
                </div>
              </>
            ) : (
              <>
                <div className="mt-folder-job-actions">
                  <LiquidGlassButton
                    onClick={() => {
                      void controller.startFolderPretranslate(false);
                      onOpenChange(false);
                    }}
                    tone="primary"
                    type="button"
                  >
                    预翻译当前文件夹
                  </LiquidGlassButton>
                </div>
                {job && job.state !== "idle" ? (
                  <div className="mt-folder-job-summary">
                    <span>
                      {job.state === "completed"
                        ? `已完成 ${job.completed}/${job.total}（跳过 ${job.skipped}，失败 ${job.failed}）`
                        : job.state === "cancelled"
                          ? `已取消（已完成 ${job.completed}/${job.total}）`
                          : "预翻译未完成"}
                    </span>
                  </div>
                ) : null}
                {job?.lastError ? (
                  <div className="mt-folder-job-error">{job.lastError}</div>
                ) : null}
              </>
            )}
          </div>
        </div>

        <div className="preview-render-group">
          <OverlayMenuList ariaLabel="插件设置" className="overlay-titlebar-menu" role="menu">
            <OverlayMenuItem
              onClick={() => {
                onOpenChange(false);
                onOpenPlugins();
              }}
              role="menuitem"
            >
              插件设置与模型下载…
            </OverlayMenuItem>
          </OverlayMenuList>
        </div>
      </AnchoredOverlay>
    </div>
  );
}
