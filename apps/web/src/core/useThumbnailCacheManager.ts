import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ThumbnailCacheSnapshotResponse } from "@mangoo/core-client";
import { createCoreClient } from "./client";
import { readDesktopDiagnostics, type DesktopDiagnostics } from "./desktop";
import {
  createLibraryErrorReportAttempt,
  publishThumbnailCacheStats,
  reportLibraryError,
  type NotificationLibraryContext
} from "./notificationReporting";
import { sendThumbnailBulkCommand } from "./thumbnailBulkSync";
import { runThumbnailCacheEnqueueBatches } from "./thumbnailCacheEnqueue";

export interface ThumbnailCacheActionFeedback {
  tone: "info" | "success" | "error";
  message: string;
}

export interface CoreDiagnosticsStatus {
  state: "checking" | "online" | "offline";
  latencyMs: number | null;
  error: string | null;
}

export interface ThumbnailCacheManagerState {
  thumbnailCacheStats: ThumbnailCacheSnapshotResponse | null;
  thumbnailCacheStatsLibraryId: string | null;
  thumbnailCacheStatsLibraryName: string | null;
  thumbnailCacheStatsLoading: boolean;
  thumbnailCacheActionBusy: boolean;
  thumbnailCacheActionFeedback: ThumbnailCacheActionFeedback | null;
  diagnostics: DesktopDiagnostics | null;
  diagnosticsProbed: boolean;
  diagnosticsLoading: boolean;
  coreStatus: CoreDiagnosticsStatus;
  rootsCount: number | null;
  refreshThumbnailCacheStats: (options?: {
    requireNotificationPersistence?: boolean;
  }) => Promise<ThumbnailCacheSnapshotResponse | null>;
  generateAllThumbnailCache: () => Promise<void>;
  retryThumbnailCacheFailures: () => Promise<void>;
  clearThumbnailCache: () => Promise<void>;
  cancelBulkThumbnailCache: () => Promise<void>;
  probeDiagnostics: () => Promise<void>;
}

export interface UseThumbnailCacheManagerOptions {
  activeLibraryId: string | null;
  activeLibraryName: string | null;
}

function isAbortError(cause: unknown): boolean {
  return (
    (cause instanceof DOMException && cause.name === "AbortError") ||
    (cause instanceof Error && cause.name === "AbortError")
  );
}

function errorMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message) return cause.message;
  return typeof cause === "string" ? cause : String(cause);
}

function sameLibraryContext(
  left: NotificationLibraryContext | null,
  right: NotificationLibraryContext | null
): boolean {
  return (
    (left?.libraryId ?? null) === (right?.libraryId ?? null) &&
    (left?.libraryName ?? null) === (right?.libraryName ?? null)
  );
}

function yieldToBrowser(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, 0);
  });
}

export function useThumbnailCacheManager(
  options: UseThumbnailCacheManagerOptions
): ThumbnailCacheManagerState {
  const client = useMemo(() => createCoreClient(), []);
  const activeLibraryContext = useMemo<NotificationLibraryContext | null>(
    () =>
      options.activeLibraryId && options.activeLibraryName
        ? { libraryId: options.activeLibraryId, libraryName: options.activeLibraryName }
        : null,
    [options.activeLibraryId, options.activeLibraryName]
  );
  const activeLibraryContextRef = useRef<NotificationLibraryContext | null>(activeLibraryContext);
  activeLibraryContextRef.current = activeLibraryContext;

  const [statsSnapshot, setStatsSnapshot] = useState<{
    libraryId: string | null;
    libraryName: string | null;
    stats: ThumbnailCacheSnapshotResponse;
  } | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<ThumbnailCacheActionFeedback | null>(null);
  const [diagnostics, setDiagnostics] = useState<DesktopDiagnostics | null>(null);
  const [diagnosticsProbed, setDiagnosticsProbed] = useState(false);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
  const [coreStatus, setCoreStatus] = useState<CoreDiagnosticsStatus>({
    state: "checking",
    latencyMs: null,
    error: null
  });
  const [rootsCount, setRootsCount] = useState<number | null>(null);

  const statsControllerRef = useRef<AbortController | null>(null);
  const enqueueControllerRef = useRef<AbortController | null>(null);
  const diagnosticsControllerRef = useRef<AbortController | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);

  const showFeedback = useCallback((feedback: ThumbnailCacheActionFeedback | null) => {
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    setActionFeedback(feedback);
    if (feedback && feedback.tone !== "error") {
      feedbackTimerRef.current = window.setTimeout(() => {
        feedbackTimerRef.current = null;
        setActionFeedback(null);
      }, 5000);
    }
  }, []);

  const reportFailure = useCallback(
    async (cause: unknown, code: string, context: NotificationLibraryContext | null) => {
      const attempt = createLibraryErrorReportAttempt(context);
      await reportLibraryError(attempt, {
        source: "thumbnail-cache",
        code,
        target: "library",
        message: errorMessage(cause)
      });
    },
    []
  );

  const refreshThumbnailCacheStats = useCallback(
    async (refreshOptions: { requireNotificationPersistence?: boolean } = {}) => {
      statsControllerRef.current?.abort();
      const controller = new AbortController();
      const requestContext = activeLibraryContextRef.current;
      statsControllerRef.current = controller;
      setStatsLoading(true);
      try {
        const stats = await client.getThumbnailCacheStats(
          {},
          { requestPriority: "metadata", signal: controller.signal }
        );
        const isCurrent = () =>
          statsControllerRef.current === controller &&
          sameLibraryContext(requestContext, activeLibraryContextRef.current);
        if (isCurrent()) {
          setStatsSnapshot({
            libraryId: requestContext?.libraryId ?? null,
            libraryName: requestContext?.libraryName ?? null,
            stats
          });
          const persistence = publishThumbnailCacheStats(stats, requestContext, Date.now());
          if (refreshOptions.requireNotificationPersistence) {
            const published = await persistence;
            if (!published || !isCurrent()) return null;
          } else {
            void persistence;
          }
        } else if (refreshOptions.requireNotificationPersistence) {
          return null;
        }
        return stats;
      } catch (cause) {
        if (isAbortError(cause)) return null;
        void reportFailure(cause, "stats-load-failed", requestContext);
        return null;
      } finally {
        if (statsControllerRef.current === controller) {
          statsControllerRef.current = null;
        }
        if (statsControllerRef.current === null) {
          setStatsLoading(false);
        }
      }
    },
    [client, reportFailure]
  );

  const probeDiagnostics = useCallback(async () => {
    diagnosticsControllerRef.current?.abort();
    const controller = new AbortController();
    diagnosticsControllerRef.current = controller;
    setDiagnosticsLoading(true);
    setCoreStatus((current) => ({ ...current, state: "checking", error: null }));

    const startedAt = performance.now();
    const desktopPromise = readDesktopDiagnostics().catch(() => null);
    const corePromise = Promise.all([
      client.getActiveLibrary({ requestPriority: "metadata", signal: controller.signal }),
      client.listRoots()
    ]);

    try {
      const [desktopInfo, coreResult] = await Promise.all([
        desktopPromise,
        corePromise
          .then(([, roots]) => ({
            ok: true as const,
            latencyMs: Math.max(1, Math.round(performance.now() - startedAt)),
            rootsCount: roots.items.length
          }))
          .catch((cause) => ({
            ok: false as const,
            cause
          }))
      ]);
      if (controller.signal.aborted || diagnosticsControllerRef.current !== controller) {
        return;
      }
      setDiagnostics(desktopInfo);
      setDiagnosticsProbed(true);
      if (coreResult.ok) {
        setCoreStatus({
          state: "online",
          latencyMs: coreResult.latencyMs,
          error: null
        });
        setRootsCount(coreResult.rootsCount);
      } else if (!isAbortError(coreResult.cause)) {
        setCoreStatus({
          state: "offline",
          latencyMs: null,
          error: errorMessage(coreResult.cause)
        });
        setRootsCount(null);
      }
    } finally {
      if (diagnosticsControllerRef.current === controller) {
        diagnosticsControllerRef.current = null;
      }
      if (diagnosticsControllerRef.current === null) {
        setDiagnosticsLoading(false);
      }
    }
  }, [client]);

  const primeContextRevision = useCallback(
    async (signal?: AbortSignal) => {
      try {
        await client.getActiveLibrary({ requestPriority: "metadata", signal });
      } catch (cause) {
        if (isAbortError(cause)) throw cause;
      }
    },
    [client]
  );

  const generateAllThumbnailCache = useCallback(async () => {
    enqueueControllerRef.current?.abort();
    const controller = new AbortController();
    enqueueControllerRef.current = controller;
    setActionBusy(true);
    showFeedback({ tone: "info", message: "正在扫描并排队生成全库缩略图…" });
    try {
      await primeContextRevision(controller.signal);
      const libraryId = activeLibraryContextRef.current?.libraryId ?? null;
      if (libraryId) {
        const delegated = await sendThumbnailBulkCommand({ type: "start", libraryId }, 150);
        if (delegated) {
          if (!controller.signal.aborted) {
            showFeedback({ tone: "success", message: "已交由主窗口后台队列持续生成全库缩略图。" });
          }
          return;
        }
      }
      await runThumbnailCacheEnqueueBatches(
        client,
        {},
        "staleOrMissing",
        controller.signal,
        yieldToBrowser
      );
      if (!controller.signal.aborted) {
        showFeedback({ tone: "success", message: "已将全库待生成缩略图加入后台队列。" });
      }
    } catch (cause) {
      if (!isAbortError(cause)) {
        void reportFailure(cause, "enqueue-all-failed", activeLibraryContextRef.current);
        showFeedback({ tone: "error", message: `触发生成失败：${errorMessage(cause)}` });
      }
    } finally {
      if (enqueueControllerRef.current === controller) {
        enqueueControllerRef.current = null;
        setActionBusy(false);
      }
      void refreshThumbnailCacheStats();
    }
  }, [client, primeContextRevision, refreshThumbnailCacheStats, reportFailure, showFeedback]);

  const retryThumbnailCacheFailures = useCallback(async () => {
    enqueueControllerRef.current?.abort();
    const controller = new AbortController();
    enqueueControllerRef.current = controller;
    setActionBusy(true);
    showFeedback({ tone: "info", message: "正在重新排队失败与过期缩略图…" });
    try {
      await primeContextRevision(controller.signal);
      const libraryId = activeLibraryContextRef.current?.libraryId ?? null;
      if (libraryId) {
        const delegated = await sendThumbnailBulkCommand({ type: "retry", libraryId }, 150);
        if (delegated) {
          if (!controller.signal.aborted) {
            showFeedback({ tone: "success", message: "已交由主窗口后台队列重试失败与过期缩略图。" });
          }
          return;
        }
      }
      await runThumbnailCacheEnqueueBatches(
        client,
        {},
        "retryFailedAndStale",
        controller.signal,
        yieldToBrowser
      );
      if (!controller.signal.aborted) {
        showFeedback({ tone: "success", message: "已提交失败与过期缩略图重试任务。" });
      }
    } catch (cause) {
      if (!isAbortError(cause)) {
        void reportFailure(cause, "retry-failed", activeLibraryContextRef.current);
        showFeedback({ tone: "error", message: `重试失败：${errorMessage(cause)}` });
      }
    } finally {
      if (enqueueControllerRef.current === controller) {
        enqueueControllerRef.current = null;
        setActionBusy(false);
      }
      void refreshThumbnailCacheStats();
    }
  }, [client, primeContextRevision, refreshThumbnailCacheStats, reportFailure, showFeedback]);

  const cancelBulkThumbnailCache = useCallback(async () => {
    enqueueControllerRef.current?.abort();
    enqueueControllerRef.current = null;
    setActionBusy(true);
    try {
      const libraryId = activeLibraryContextRef.current?.libraryId ?? null;
      if (libraryId) {
        void sendThumbnailBulkCommand({ type: "stop", libraryId }, 0);
      }
      await primeContextRevision();
      await client.cancelBulkThumbnailCache({ requestPriority: "interactive" });
      showFeedback({ tone: "success", message: "已停止后台缩略图生成任务。" });
    } catch (cause) {
      if (!isAbortError(cause)) {
        void reportFailure(cause, "cancel-bulk-failed", activeLibraryContextRef.current);
        showFeedback({ tone: "error", message: `停止任务失败：${errorMessage(cause)}` });
      }
    } finally {
      setActionBusy(false);
      void refreshThumbnailCacheStats();
    }
  }, [client, primeContextRevision, refreshThumbnailCacheStats, reportFailure, showFeedback]);

  const clearThumbnailCache = useCallback(async () => {
    enqueueControllerRef.current?.abort();
    enqueueControllerRef.current = null;
    setActionBusy(true);
    try {
      await primeContextRevision();
      await client.clearThumbnailCache({ requestPriority: "interactive" });
      const libraryId = activeLibraryContextRef.current?.libraryId ?? null;
      if (libraryId) {
        void sendThumbnailBulkCommand({ type: "cleared", libraryId }, 0);
      }
      showFeedback({ tone: "success", message: "已清空持久化缩略图库。" });
      await refreshThumbnailCacheStats();
    } catch (cause) {
      if (!isAbortError(cause)) {
        void reportFailure(cause, "clear-failed", activeLibraryContextRef.current);
        showFeedback({ tone: "error", message: `清空失败：${errorMessage(cause)}` });
      }
    } finally {
      setActionBusy(false);
    }
  }, [client, primeContextRevision, refreshThumbnailCacheStats, reportFailure, showFeedback]);

  useEffect(() => {
    statsControllerRef.current?.abort();
    statsControllerRef.current = null;
    enqueueControllerRef.current?.abort();
    enqueueControllerRef.current = null;
    setStatsSnapshot(null);
    setStatsLoading(false);
    setActionBusy(false);
    void probeDiagnostics();
    void refreshThumbnailCacheStats();
  }, [options.activeLibraryId, options.activeLibraryName, probeDiagnostics, refreshThumbnailCacheStats]);

  useEffect(() => {
    return () => {
      statsControllerRef.current?.abort();
      enqueueControllerRef.current?.abort();
      diagnosticsControllerRef.current?.abort();
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  return useMemo(
    () => ({
      thumbnailCacheStats: statsSnapshot?.stats ?? null,
      thumbnailCacheStatsLibraryId: statsSnapshot?.libraryId ?? options.activeLibraryId,
      thumbnailCacheStatsLibraryName: statsSnapshot?.libraryName ?? options.activeLibraryName,
      thumbnailCacheStatsLoading: statsLoading,
      thumbnailCacheActionBusy: actionBusy,
      thumbnailCacheActionFeedback: actionFeedback,
      diagnostics,
      diagnosticsProbed,
      diagnosticsLoading,
      coreStatus,
      rootsCount,
      refreshThumbnailCacheStats,
      generateAllThumbnailCache,
      retryThumbnailCacheFailures,
      clearThumbnailCache,
      cancelBulkThumbnailCache,
      probeDiagnostics
    }),
    [
      actionBusy,
      actionFeedback,
      cancelBulkThumbnailCache,
      clearThumbnailCache,
      coreStatus,
      diagnostics,
      diagnosticsLoading,
      diagnosticsProbed,
      generateAllThumbnailCache,
      options.activeLibraryId,
      options.activeLibraryName,
      probeDiagnostics,
      refreshThumbnailCacheStats,
      retryThumbnailCacheFailures,
      rootsCount,
      statsLoading,
      statsSnapshot
    ]
  );
}
