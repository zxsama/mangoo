import { randomUUID } from "node:crypto";

import { rendererErrorOperationId } from "@mangoo/notification-contract";

import type {
  FileOperationKind,
  FileOperationRecord,
  NotificationOutboxAckRequest,
  NotificationOutboxAckResponse
} from "@mangoo/core-client/generated-contract";

import type { CoreSession } from "./core-session.js";
import type {
  DesktopNotificationOperation,
  NotificationActionResult,
  NotificationCompactSnapshot,
  NotificationHistoryPage,
  NotificationHistoryFacets,
  NotificationHistoryQuery,
  NotificationLibraryIdentity,
  NotificationLocalRecoveryBatch,
  NotificationOperationInput,
  NotificationRendererErrorRecordResult,
  NotificationRetentionResult,
  NotificationRetryableFailureReference,
  NotificationStoreEvent,
  NotificationStoredSnapshot,
  NotificationSyncHealth,
  NotificationSyncState,
  RendererErrorReport,
  ThumbnailCacheSummary
} from "./notification-types.js";

const OUTBOX_LIMIT = 200;
const OUTBOX_WAIT_MS = 30_000;
const LEGACY_PAGE_LIMIT = 200;
const LEGACY_LOGICAL_LIMIT = 2_000;
const LEGACY_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const CORE_UNIX_SECOND_MS = 1_000;
const RETENTION_CADENCE_MS = 5 * 60 * 1_000;
const FALLBACK_RECORD_LIMIT = 500;
const FALLBACK_REPORT_ID_LIMIT = 2_048;
const MIN_RETRY_MS = 250;
const MAX_RETRY_MS = 5_000;
const OPERATION_CATEGORIES = new Set(["task", "file_operation", "error", "thumbnail_cache", "sync"]);
const OPERATION_ORIGINS = new Set(["user", "background", "recovery", "system"]);
const OPERATION_PRESENTATIONS = new Set(["important", "history_only", "status_only"]);
const OPERATION_STATUSES = new Set(["pending", "running", "succeeded", "failed", "cancelled"]);
const LEGACY_OPERATION_KINDS = [
  "rename",
  "move",
  "delete_recycle",
  "delete_permanent"
] as const satisfies readonly FileOperationKind[];
const LEGACY_OPERATION_LABELS: Record<FileOperationKind, string> = {
  rename: "Rename",
  move: "Move",
  delete_recycle: "Move to recycle bin",
  delete_permanent: "Delete permanently"
};

export type NotificationCoreSession = Pick<CoreSession, "baseUrl" | "sessionToken">;

export interface NotificationServiceStore {
  applyOutboxBatch(
    library: NotificationLibraryIdentity,
    events: NotificationStoreEvent[],
    maxSequence: number
  ): Promise<void>;
  upsertOperations(
    library: NotificationLibraryIdentity,
    operations: NotificationOperationInput[]
  ): Promise<void>;
  cursor(libraryId: string): Promise<number>;
  syncState(libraryId: string): Promise<NotificationSyncState>;
  markAcknowledged(libraryId: string, sequence: number): Promise<void>;
  compactSnapshot(): Promise<NotificationStoredSnapshot>;
  dismissManagedRoot(libraryId: string, operationId: string, rootUuid: string, inventoryRevision: number): Promise<void>;
  history(query: NotificationHistoryQuery): Promise<NotificationHistoryPage>;
  historyFacets(): Promise<NotificationHistoryFacets>;
  getOperation(
    libraryId: string,
    operationId: string
  ): Promise<DesktopNotificationOperation | null>;
  setOperationActionError(
    libraryId: string,
    operationId: string,
    expectedRevision: number,
    detail: string | null,
    updatedAt?: number
  ): Promise<DesktopNotificationOperation | null>;
  publishThumbnailSummary(summary: ThumbnailCacheSummary): Promise<void>;
  applyLocalRecoveryBatch(
    batch: NotificationLocalRecoveryBatch,
    appliedAt: number
  ): Promise<boolean>;
  recordRendererError(
    library: NotificationLibraryIdentity,
    report: RendererErrorReport,
    reportId: string,
    occurredAt: number
  ): Promise<NotificationRendererErrorRecordResult>;
  hasLegacyImport(libraryId: string): Promise<boolean>;
  importLegacyOperations(
    library: NotificationLibraryIdentity,
    operations: NotificationOperationInput[],
    importedAt: number
  ): Promise<boolean>;
  cleanupRetention(now: number): Promise<NotificationRetentionResult>;
  close?(): Promise<void>;
}

export interface NotificationServiceOptions {
  store?: NotificationServiceStore;
  openStore?: (signal: AbortSignal) => Promise<NotificationServiceStore>;
  fetch?: typeof fetch;
  now?: () => number;
  retryDelay?: (delayMs: number, signal: AbortSignal) => Promise<void>;
  createReportId?: () => string;
}

interface ActiveLibrary {
  library: NotificationLibraryIdentity;
  session: NotificationCoreSession;
  controller: AbortController;
  generation: number;
  loop: Promise<void>;
  legacyImport: Promise<void> | null;
  legacyImportRequested: boolean;
  legacyImportComplete: boolean;
  latestContextRevision: string | null;
}

interface PendingOutboxBatch {
  library: NotificationLibraryIdentity;
  events: NotificationStoreEvent[];
  maxSequence: number;
}

interface PendingRendererError {
  library: NotificationLibraryIdentity;
  report: RendererErrorReport;
  occurrenceCount: number;
  uncertainReportId: string | null;
  occurredAt: number;
}

interface PendingActionError {
  operation: DesktopNotificationOperation;
  detail: string | null;
  updatedAt: number;
}

interface LegacyFileOperationPage {
  items: FileOperationRecord[];
  nextCursor: string | null;
}

function abortableDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timeoutId);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(
    signal?.aborted ||
      (error instanceof DOMException && error.name === "AbortError") ||
      (error instanceof Error && error.name === "AbortError")
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emptyStoredSnapshot(): NotificationStoredSnapshot {
  return {
    active: [],
    thumbnailSummaries: [],
    latestImportantResults: [],
    retryableFailures: []
  };
}

function assertSafeSequence(value: unknown, name: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer`);
  }
}

function coreUnixSecondsToDesktopMilliseconds(value: number, name: string): number {
  const milliseconds = value * CORE_UNIX_SECOND_MS;
  assertSafeSequence(milliseconds, name);
  return milliseconds;
}

function legacyRetentionCutoffMilliseconds(now: number): number {
  return (
    Math.floor((now - LEGACY_RETENTION_MS) / CORE_UNIX_SECOND_MS) * CORE_UNIX_SECOND_MS
  );
}

function parseNotificationOutboxAckResponse(value: unknown): NotificationOutboxAckResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("invalid notification outbox acknowledgement response");
  }
  const acknowledged = (value as { acknowledged?: unknown }).acknowledged;
  if (typeof acknowledged !== "boolean") {
    throw new TypeError("invalid notification outbox acknowledgement response");
  }
  return { acknowledged };
}

function validateOutboxOperation(value: unknown): NotificationOperationInput {
  if (!value || typeof value !== "object") throw new TypeError("invalid notification operation");
  const operation = value as Partial<NotificationOperationInput>;
  for (const [name, field] of [
    ["operationId", operation.operationId],
    ["kind", operation.kind],
    ["title", operation.title]
  ] as const) {
    if (typeof field !== "string" || field.length === 0) {
      throw new TypeError(`notification ${name} must be a non-empty string`);
    }
  }
  assertSafeSequence(operation.revision, "notification revision");
  assertSafeSequence(operation.currentValue, "notification currentValue");
  assertSafeSequence(operation.attempt, "notification attempt");
  assertSafeSequence(operation.occurrenceCount, "notification occurrenceCount");
  assertSafeSequence(operation.startedAt, "notification startedAt");
  assertSafeSequence(operation.updatedAt, "notification updatedAt");
  for (const [name, field] of [
    ["taskId", operation.taskId],
    ["rootId", operation.rootId],
    ["folderId", operation.folderId],
    ["fileId", operation.fileId],
    ["totalValue", operation.totalValue],
    ["completedAt", operation.completedAt]
  ] as const) {
    if (field !== null) assertSafeSequence(field, `notification ${name}`);
  }
  if (!(OPERATION_CATEGORIES as Set<unknown>).has(operation.category)) {
    throw new TypeError("invalid notification category");
  }
  if (!(OPERATION_ORIGINS as Set<unknown>).has(operation.origin)) {
    throw new TypeError("invalid notification origin");
  }
  if (!(OPERATION_PRESENTATIONS as Set<unknown>).has(operation.presentation)) {
    throw new TypeError("invalid notification presentation");
  }
  if (!(OPERATION_STATUSES as Set<unknown>).has(operation.status)) {
    throw new TypeError("invalid notification status");
  }
  for (const [name, field] of [
    ["phase", operation.phase],
    ["summary", operation.summary],
    ["unit", operation.unit],
    ["errorCode", operation.errorCode],
    ["errorDetail", operation.errorDetail]
  ] as const) {
    if (field !== null && typeof field !== "string") {
      throw new TypeError(`notification ${name} must be a string or null`);
    }
  }
  if (typeof operation.cancellable !== "boolean" || typeof operation.retryable !== "boolean") {
    throw new TypeError("notification capabilities must be boolean");
  }
  return operation as NotificationOperationInput;
}

interface LegacyOperationAggregate {
  operationId: string;
  operation: FileOperationKind;
  total: number;
  succeeded: number;
  failed: number;
  startedAt: number;
  completedAt: number;
  firstError: string | null;
}

interface LegacyKindSummary {
  total: number;
  succeeded: number;
  failed: number;
}

interface LegacyImportSummaryAggregate extends LegacyKindSummary {
  startedAt: number | null;
  completedAt: number | null;
  firstError: string | null;
  byKind: Record<FileOperationKind, LegacyKindSummary>;
}

function validateHistoryQuery(query: NotificationHistoryQuery): void {
  if (!query || typeof query !== "object") throw new TypeError("history query must be an object");
  const limit = query.limit ?? 50;
  const offset = query.offset ?? 0;
  assertSafeSequence(limit, "history limit");
  assertSafeSequence(offset, "history offset");
  if (limit < 1 || limit > 200) throw new RangeError("history limit must be between 1 and 200");
  if (query.libraryId !== undefined && typeof query.libraryId !== "string") {
    throw new TypeError("history libraryId must be a string");
  }
  if (query.search !== undefined && typeof query.search !== "string") {
    throw new TypeError("history search must be a string");
  }
  if (query.statuses !== undefined) {
    if (!Array.isArray(query.statuses) || query.statuses.length === 0) {
      throw new TypeError("history statuses must be a non-empty array");
    }
    if (query.statuses.some((status) => !(OPERATION_STATUSES as Set<unknown>).has(status))) {
      throw new TypeError("history status is invalid");
    }
  }
  if (query.categories !== undefined) {
    if (!Array.isArray(query.categories) || query.categories.length === 0) {
      throw new TypeError("history categories must be a non-empty array");
    }
    if (query.categories.some((category) => !(OPERATION_CATEGORIES as Set<unknown>).has(category))) {
      throw new TypeError("history category is invalid");
    }
  }
  if (query.origins !== undefined) {
    if (!Array.isArray(query.origins) || query.origins.length === 0) {
      throw new TypeError("history origins must be a non-empty array");
    }
    if (query.origins.some((origin) => !(OPERATION_ORIGINS as Set<unknown>).has(origin))) {
      throw new TypeError("history origin is invalid");
    }
  }
  if (query.kinds !== undefined) {
    if (!Array.isArray(query.kinds) || query.kinds.length === 0) {
      throw new TypeError("history kinds must be a non-empty array");
    }
    if (
      query.kinds.length > 50 ||
      query.kinds.some(
        (kind) => typeof kind !== "string" || kind.length === 0 || kind.length > 128
      )
    ) {
      throw new TypeError("history kind is invalid");
    }
  }
}

function libraryKey(libraryId: string, operationId: string): string {
  return `${libraryId}\u0000${operationId}`;
}

function fallbackOperationKey(libraryId: string, operationId: string): string {
  return `operation\u0000${libraryId}\u0000${operationId}`;
}

function fallbackThumbnailKey(libraryId: string): string {
  return `thumbnail\u0000${libraryId}`;
}

function sameNotificationOperationPayload(
  left: DesktopNotificationOperation,
  right: DesktopNotificationOperation
): boolean {
  const { libraryId: _leftLibraryId, libraryName: _leftLibraryName, ...leftPayload } = left;
  const { libraryId: _rightLibraryId, libraryName: _rightLibraryName, ...rightPayload } = right;
  return JSON.stringify(leftPayload) === JSON.stringify(rightPayload);
}

function cloneCompactSnapshot(snapshot: NotificationCompactSnapshot): NotificationCompactSnapshot {
  return {
    active: snapshot.active.map((item) => ({ ...item })),
    thumbnailSummaries: snapshot.thumbnailSummaries.map(cloneThumbnailSummary),
    latestImportantResults: snapshot.latestImportantResults.map((item) => ({ ...item })),
    hasRetryableFailure: snapshot.hasRetryableFailure,
    syncHealth: { ...snapshot.syncHealth }
  };
}

function cloneThumbnailSummary(summary: ThumbnailCacheSummary): ThumbnailCacheSummary {
  return {
    ...summary,
    failureDetails: (summary.failureDetails ?? []).map((detail) => ({ ...detail }))
  };
}

function projectOperationCapabilities(
  operation: DesktopNotificationOperation,
  activeLibraryId: string | null
): DesktopNotificationOperation {
  if (operation.libraryId === activeLibraryId) return operation;
  if (!operation.cancellable && !operation.retryable) return operation;
  return { ...operation, cancellable: false, retryable: false };
}

export class NotificationService {
  private store: NotificationServiceStore | null;
  private readonly openStore: ((signal: AbortSignal) => Promise<NotificationServiceStore>) | null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly retryDelay: (delayMs: number, signal: AbortSignal) => Promise<void>;
  private readonly createReportId: () => string;
  private active: ActiveLibrary | null = null;
  private activeGeneration = 0;
  private closed = false;
  private storedSnapshot = emptyStoredSnapshot();
  private health: NotificationSyncHealth;
  private readonly fencedSessions = new WeakSet<NotificationCoreSession>();
  private readonly listeners = new Set<(snapshot: NotificationCompactSnapshot) => void>();
  private readonly pendingOutbox = new Map<string, PendingOutboxBatch>();
  private readonly fallbackOperations = new Map<string, DesktopNotificationOperation>();
  private readonly durableRetryableFailures = new Map<
    string,
    NotificationRetryableFailureReference
  >();
  private readonly fallbackRetryableFailures = new Map<
    string,
    NotificationRetryableFailureReference
  >();
  private readonly fallbackThumbnails = new Map<string, ThumbnailCacheSummary>();
  private readonly fallbackRecordOrder = new Map<string, true>();
  private readonly fallbackReportIds = new Map<string, true>();
  private readonly pendingRendererErrors = new Map<string, PendingRendererError>();
  private readonly pendingLocalThumbnails = new Map<string, ThumbnailCacheSummary>();
  private readonly pendingActionErrors = new Map<string, PendingActionError>();
  private readonly pendingRecoveryBatches: NotificationLocalRecoveryBatch[] = [];
  private readonly protectedRecoveryBatchIds = new Set<string>();
  private readonly appliedRecoveryRecordKeys = new Set<string>();
  private readonly fallbackActionBaseDetails = new Map<string, string | null>();
  private lastRetentionAt: number | null = null;
  private retentionPromise: Promise<void> | null = null;
  private lifecycleTail: Promise<void> = Promise.resolve();
  private storeMutationTail: Promise<void> = Promise.resolve();
  private readonly closeController = new AbortController();

  constructor(options: NotificationServiceOptions) {
    this.store = options.store ?? null;
    this.openStore = options.openStore ?? null;
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.retryDelay = options.retryDelay ?? abortableDelay;
    this.createReportId = options.createReportId ?? randomUUID;
    this.health = {
      state: this.store ? "healthy" : "degraded",
      libraryId: null,
      detail: this.store ? null : "Notification history store is unavailable",
      updatedAt: this.now()
    };
  }

  async initialize(): Promise<void> {
    if (!this.store && this.openStore) {
      await this.tryRecoverStore(this.closeController.signal);
      return;
    }
    if (!this.store) return;
    try {
      await this.cleanupRetentionIfDue(this.store, true);
      this.storedSnapshot = await this.store.compactSnapshot();
      this.setHealth("healthy", null, null, false);
    } catch (error) {
      await this.markStoreUnavailable(error);
    }
  }

  async attachLibrary(
    library: NotificationLibraryIdentity,
    session: NotificationCoreSession
  ): Promise<void> {
    return this.enqueueLifecycle(() => this.attachLibraryNow(library, session));
  }

  private async attachLibraryNow(
    library: NotificationLibraryIdentity,
    session: NotificationCoreSession
  ): Promise<void> {
    if (this.closed) throw new Error("notification service is closed");
    if (
      this.active?.library.id === library.id &&
      this.active.session.baseUrl === session.baseUrl &&
      this.active.session.sessionToken === session.sessionToken &&
      !this.active.controller.signal.aborted
    ) {
      return;
    }
    await this.stopActiveLoop();

    const controller = new AbortController();
    const active: ActiveLibrary = {
      library,
      session,
      controller,
      generation: ++this.activeGeneration,
      loop: Promise.resolve(),
      legacyImport: null,
      legacyImportRequested: false,
      legacyImportComplete: false,
      latestContextRevision: null
    };
    this.active = active;
    this.setHealth(this.store ? "syncing" : "degraded", library.id, this.health.detail);
    active.loop = this.runDrainLoop(active).catch((error) => {
      if (!isAbort(error, controller.signal)) {
        this.setHealth(this.store ? "syncing" : "degraded", library.id, errorMessage(error));
      }
    });
    void this.ensureLegacyImport(active);
  }

  async detachLibrary(): Promise<void> {
    return this.enqueueLifecycle(async () => {
      await this.stopActiveLoop();
      this.setHealth(this.store ? "healthy" : "degraded", null, this.health.detail);
    });
  }

  async close(): Promise<void> {
    return this.enqueueLifecycle(async () => {
      if (this.closed) return;
      this.closed = true;
      this.closeController.abort(new DOMException("Notification service closed", "AbortError"));
      await this.stopActiveLoop();
      await this.storeMutationTail.catch(() => undefined);
      const store = this.store;
      this.store = null;
      await store?.close?.().catch(() => undefined);
      this.listeners.clear();
    });
  }

  compactSnapshot(): Promise<NotificationCompactSnapshot> {
    return Promise.resolve(cloneCompactSnapshot(this.currentCompactSnapshot()));
  }

  async history(query: NotificationHistoryQuery): Promise<NotificationHistoryPage> {
    validateHistoryQuery(query);
    if (this.store) {
      try {
        const page = await this.store.history(query);
        return {
          ...page,
          items: page.items.map((operation) =>
            projectOperationCapabilities(operation, this.active?.library.id ?? null)
          )
        };
      } catch (error) {
        await this.markStoreUnavailable(error);
      }
    }
    return this.fallbackHistory(query);
  }

  async historyFacets(): Promise<NotificationHistoryFacets> {
    if (this.store) {
      try {
        return await this.store.historyFacets();
      } catch (error) {
        await this.markStoreUnavailable(error);
      }
    }
    const libraries = new Map<string, string>();
    const kinds = new Set<string>();
    for (const operation of this.fallbackOperations.values()) {
      libraries.set(operation.libraryId, operation.libraryName || operation.libraryId);
      if (operation.kind) kinds.add(operation.kind);
    }
    return {
      libraries: [...libraries]
        .map(([id, name]) => ({ id, name }))
        .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id)),
      kinds: [...kinds].sort((left, right) => left.localeCompare(right))
    };
  }

  subscribe(listener: (snapshot: NotificationCompactSnapshot) => void): () => void {
    this.listeners.add(listener);
    this.notifyListener(listener, this.currentCompactSnapshot());
    return () => this.listeners.delete(listener);
  }

  async cancelOperation(
    libraryId: string,
    operationId: string
  ): Promise<NotificationActionResult> {
    return this.performTaskAction("cancel", libraryId, operationId);
  }

  async retryOperation(
    libraryId: string,
    operationId: string
  ): Promise<NotificationActionResult> {
    return this.performTaskAction("retry", libraryId, operationId);
  }

  async dismissManagedRoot(libraryId: string, operationId: string, rootUuid: string, inventoryRevision: number): Promise<NotificationActionResult> {
    if (!this.store) return { ok:false, message:"Notification history store is unavailable" };
    const operation = await this.findOperation(libraryId, operationId);
    const action = operation?.managedRootAction;
    if (
      action?.kind !== "review-placement" ||
      action.libraryUuid !== libraryId ||
      action.rootUuid !== rootUuid ||
      action.inventoryRevision !== inventoryRevision
    ) {
      return { ok: false, message: "The managed-root notification is no longer available" };
    }
    try {
      await this.store.dismissManagedRoot(libraryId, operationId, rootUuid, inventoryRevision);
      this.storedSnapshot = await this.store.compactSnapshot();
      this.emitSnapshot();
      return { ok:true, message:null };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async validateManagedRootTarget(libraryId: string, operationId: string, rootUuid: string, inventoryRevision: number): Promise<NotificationActionResult> {
    const operation = await this.findOperation(libraryId, operationId);
    const action = operation?.managedRootAction;
    return action?.kind === "review-placement" &&
      action.libraryUuid === libraryId &&
      action.rootUuid === rootUuid &&
      action.inventoryRevision === inventoryRevision
      ? { ok: true, message: null }
      : { ok: false, message: "The managed-root notification is no longer available" };
  }

  async reportRendererError(report: RendererErrorReport): Promise<void> {
    const reportId = report.reportId ?? this.createReportId();
    if (typeof reportId !== "string" || reportId.length === 0) {
      throw new TypeError("renderer report id must be a non-empty string");
    }
    const occurredAt = this.now();
    return this.enqueueStoreMutation(() =>
      this.reportRendererErrorNow(report, reportId, occurredAt)
    );
  }

  private async reportRendererErrorNow(
    report: RendererErrorReport,
    reportId: string,
    occurredAt: number
  ): Promise<void> {
    const library = { id: report.libraryId, name: report.libraryName };
    let uncertainReportId: string | null = null;
    if (this.store) {
      const store = this.store;
      let result: NotificationRendererErrorRecordResult | null = null;
      try {
        result = await store.recordRendererError(library, report, reportId, occurredAt);
      } catch (error) {
        uncertainReportId = reportId;
        await this.markStoreUnavailable(error);
      }
      if (result) {
        if (this.store === store) {
          try {
            await this.cleanupRetentionIfDue(store);
          } catch (error) {
            await this.markStoreUnavailable(error);
          }
        }
        if (this.store === store && (await this.refreshStoredSnapshot())) return;
        if (result.operation) {
          this.upsertFallbackOperation(result.operation);
          this.emitSnapshot();
        }
        return;
      }
    }
    const operationId = rendererErrorOperationId(library.id, report);
    const key = libraryKey(library.id, operationId);
    const pending = this.pendingRendererErrors.get(key);
    if (!this.rememberFallbackReportId(reportId)) return;
    this.recordFallbackRendererError(library, report, occurredAt);
    if (!this.fallbackOperations.has(key)) return;
    this.pendingRendererErrors.set(key, {
      library,
      report,
      occurrenceCount: (pending?.occurrenceCount ?? 0) + 1,
      uncertainReportId: pending?.uncertainReportId ?? uncertainReportId,
      occurredAt: Math.max(pending?.occurredAt ?? occurredAt, occurredAt)
    });
    this.emitSnapshot();
  }

  async publishThumbnailSummary(summary: ThumbnailCacheSummary): Promise<void> {
    return this.enqueueStoreMutation(() => this.publishThumbnailSummaryNow(summary));
  }

  private async publishThumbnailSummaryNow(summary: ThumbnailCacheSummary): Promise<void> {
    const library = { id: summary.libraryId, name: summary.libraryName };
    if (this.store) {
      const store = this.store;
      let committed = false;
      try {
        await store.publishThumbnailSummary(summary);
        committed = true;
      } catch (error) {
        await this.markStoreUnavailable(error);
      }
      if (committed) {
        if (this.store === store) {
          try {
            await this.cleanupRetentionIfDue(store);
          } catch (error) {
            await this.markStoreUnavailable(error);
          }
        }
        if (this.store === store && (await this.refreshStoredSnapshot())) return;
        this.upsertFallbackThumbnail(summary);
        this.emitSnapshot();
        return;
      }
    }
    if (!this.upsertFallbackThumbnail(summary)) return;
    const pending = this.pendingLocalThumbnails.get(summary.libraryId);
    if (!pending || summary.observedAt >= pending.observedAt) {
      this.pendingLocalThumbnails.set(summary.libraryId, summary);
    }
    this.emitSnapshot();
  }

  async runOneDrainForTest(
    library: NotificationLibraryIdentity,
    session: NotificationCoreSession,
    signal = new AbortController().signal
  ): Promise<void> {
    await this.runOneDrain(library, session, signal);
  }

  async runLegacyImportForTest(
    library: NotificationLibraryIdentity,
    session: NotificationCoreSession,
    signal = new AbortController().signal
  ): Promise<void> {
    await this.importLegacyFileOperations(library, session, signal);
  }

  private async runDrainLoop(active: ActiveLibrary): Promise<void> {
    let delayMs = MIN_RETRY_MS;
    while (!active.controller.signal.aborted && this.active === active) {
      try {
        await this.runOneDrain(active.library, active.session, active.controller.signal);
        if (this.store) {
          delayMs = MIN_RETRY_MS;
        } else {
          await this.retryDelay(delayMs, active.controller.signal);
          delayMs = Math.min(delayMs * 2, MAX_RETRY_MS);
        }
      } catch (error) {
        if (isAbort(error, active.controller.signal)) return;
        this.setHealth(
          this.store ? "syncing" : "degraded",
          active.library.id,
          errorMessage(error)
        );
        await this.retryDelay(delayMs, active.controller.signal);
        delayMs = Math.min(delayMs * 2, MAX_RETRY_MS);
      }
    }
  }

  private async runOneDrain(
    library: NotificationLibraryIdentity,
    session: NotificationCoreSession,
    signal: AbortSignal
  ): Promise<void> {

    const pending = this.pendingOutbox.get(library.id);
    if (!this.store && (await this.tryRecoverStore(signal))) {
      void this.requestLegacyImport(library, session, signal);
    }
    if (!this.store && pending) {
      return;
    }

    let cursor = 0;
    let needsAcknowledgement = false;
    if (this.store) {
      const store = this.store;
      let syncState: NotificationSyncState;
      try {
        syncState = await store.syncState(library.id);
        assertSafeSequence(syncState.persistedSequence, "persisted notification cursor");
        assertSafeSequence(syncState.ackedSequence, "acknowledged notification cursor");
        if (syncState.ackedSequence > syncState.persistedSequence) {
          throw new RangeError("acknowledged notification cursor exceeds persisted cursor");
        }
      } catch (error) {
        await this.markStoreUnavailable(error);
        throw error;
      }
      cursor = syncState.persistedSequence;
      needsAcknowledgement = syncState.persistedSequence > syncState.ackedSequence;
    }

    // A Host Core can switch Libraries without changing its URL or session. Read
    // the page's authoritative identity before applying or acknowledging anything.
    const page = await this.listOutbox(
      library,
      session,
      cursor,
      signal,
      this.store && !needsAcknowledgement ? OUTBOX_WAIT_MS : 0
    );
    signal.throwIfAborted();
    if (
      page.contextRevision !== null &&
      this.active?.library.id === library.id &&
      this.active.session === session
    ) {
      this.active.latestContextRevision = page.contextRevision;
    }
    if (needsAcknowledgement && this.store) {
      const store = this.store;
      await this.acknowledge(session, cursor, signal, page.contextRevision);
      try {
        await store.markAcknowledged(library.id, cursor);
        const acknowledgedBatch = this.pendingOutbox.get(library.id);
        if (acknowledgedBatch && acknowledgedBatch.maxSequence <= cursor) {
          this.pendingOutbox.delete(library.id);
        }
      } catch (error) {
        await this.markStoreUnavailable(error);
        throw error;
      }
    }
    if (this.store) {
      const store = this.store;
      try {
        if (signal.aborted) throw signal.reason;
        await this.cleanupRetentionIfDue(store);
        if (signal.aborted) throw signal.reason;
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        await this.markStoreUnavailable(error);
        if (page.events.length > 0) {
          const batch: PendingOutboxBatch = {
            library,
            events: page.events,
            maxSequence: page.maxSequence
          };
          this.rememberPendingOutbox(batch);
          this.mergeFallbackEvents(library, page.events);
          this.emitSnapshot();
        }
        return;
      }
    }
    if (page.events.length === 0) {
      if (this.store) this.setHealth("healthy", library.id, null);
      return;
    }
    const batch: PendingOutboxBatch = {
      library,
      events: page.events,
      maxSequence: page.maxSequence
    };

    if (!this.store) {
      this.rememberPendingOutbox(batch);
      this.mergeFallbackEvents(library, page.events);
      this.emitSnapshot();
      return;
    }

    try {
      await this.store.applyOutboxBatch(library, page.events, page.maxSequence);
    } catch (error) {
      await this.markStoreUnavailable(error);
      this.rememberPendingOutbox(batch);
      this.mergeFallbackEvents(library, page.events);
      this.emitSnapshot();
      return;
    }

    const refreshed = await this.refreshStoredSnapshot();
    if (!refreshed || !this.store) {
      this.mergeFallbackEvents(library, page.events);
      this.emitSnapshot();
      return;
    }
    await this.acknowledge(session, page.maxSequence, signal, page.contextRevision);
    try {
      await this.store.markAcknowledged(library.id, page.maxSequence);
    } catch (error) {
      await this.markStoreUnavailable(error);
      throw error;
    }
    this.pendingOutbox.delete(library.id);
    this.setHealth("healthy", library.id, null);
  }

  private async listOutbox(
    library: NotificationLibraryIdentity,
    session: NotificationCoreSession,
    afterSequence: number,
    signal: AbortSignal,
    waitMs = OUTBOX_WAIT_MS
  ): Promise<{ events: NotificationStoreEvent[]; maxSequence: number; contextRevision: string | null }> {
    const query = new URLSearchParams({
      afterSequence: String(afterSequence),
      limit: String(OUTBOX_LIMIT),
      waitMs: String(waitMs)
    });
    let contextRevision: string | null = null;
    const body = await this.requestJson(
      `${session.baseUrl}/notifications/outbox?${query}`,
      session,
      { signal },
      (headers) => {
        contextRevision = this.readLibraryRevision(headers, library, session);
      }
    );
    if (!body || typeof body !== "object" || !Array.isArray((body as { items?: unknown }).items)) {
      throw new TypeError("invalid notification outbox response");
    }
    const maxSequence = (body as { maxSequence?: unknown }).maxSequence;
    assertSafeSequence(maxSequence, "notification maxSequence");
    if (maxSequence < afterSequence) {
      throw new RangeError("notification maxSequence cannot move backwards");
    }
    const events = (body as { items: unknown[] }).items.map((item) => {
      if (!item || typeof item !== "object") throw new TypeError("invalid notification outbox event");
      const sequence = (item as { sequence?: unknown }).sequence;
      assertSafeSequence(sequence, "notification sequence");
      if (sequence > maxSequence) throw new RangeError("notification sequence exceeds maxSequence");
      const operation = validateOutboxOperation((item as { operation?: unknown }).operation);
      return { sequence, operation };
    });
    for (let index = 1; index < events.length; index += 1) {
      if (events[index]!.sequence <= events[index - 1]!.sequence) {
        throw new RangeError("notification sequences must be strictly increasing");
      }
    }
    return { events, maxSequence, contextRevision };
  }

  private readLibraryRevision(
    headers: Headers,
    library: NotificationLibraryIdentity,
    session: NotificationCoreSession
  ): string | null {
    const libraryId = headers.get("x-mangoo-library-id");
    const revision = headers.get("x-mangoo-context-revision");
    // Standalone single-catalog Core has neither header. A Host session must
    // never silently fall back to that unfenced transport after discovery.
    if (libraryId === null && revision === null && !this.fencedSessions.has(session)) return null;
    this.fencedSessions.add(session);
    if (libraryId !== library.id) {
      throw new Error("Notification data belongs to a different active Library");
    }
    if (revision === null || !/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision))) {
      throw new TypeError("Invalid notification Library context revision");
    }
    return revision;
  }

  private async acknowledge(
    session: NotificationCoreSession,
    maxSequence: number,
    signal: AbortSignal,
    contextRevision: string | null
  ): Promise<void> {
    const request: NotificationOutboxAckRequest = { maxSequence };
    const body = await this.requestJson(`${session.baseUrl}/notifications/outbox/ack`, session, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        ...(contextRevision === null ? {} : { "x-mangoo-context-revision": contextRevision })
      },
      body: JSON.stringify(request)
    });
    const acknowledgement = parseNotificationOutboxAckResponse(body);
    if (!acknowledgement.acknowledged) {
      throw new Error("Core did not acknowledge the notification outbox sequence");
    }
  }

  private async requestJson(
    url: string,
    session: NotificationCoreSession,
    init: RequestInit = {},
    inspectHeaders?: (headers: Headers) => void
  ): Promise<unknown> {
    const headers = new Headers(init.headers);
    headers.set("x-mangoo-session", session.sessionToken);
    init.signal?.throwIfAborted();
    const result = await this.fetchImpl(url, { ...init, headers });
    const text = await result.text();
    init.signal?.throwIfAborted();
    if (!result.ok) {
      throw new Error(`Core request failed (${result.status}): ${text || result.statusText}`);
    }
    inspectHeaders?.(result.headers);
    if (!text) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new TypeError("Core returned invalid JSON");
    }
  }

  private requestLegacyImport(
    library: NotificationLibraryIdentity,
    session: NotificationCoreSession,
    signal: AbortSignal
  ): Promise<void> {
    const active = this.active;
    if (
      active &&
      active.library.id === library.id &&
      active.session.baseUrl === session.baseUrl &&
      active.session.sessionToken === session.sessionToken
    ) {
      return this.ensureLegacyImport(active);
    }
    return this.importLegacyFileOperations(library, session, signal)
      .catch((error) => {
        if (!isAbort(error, signal)) {
          this.setHealth(this.store ? "syncing" : "degraded", library.id, errorMessage(error));
        }
      });
  }

  private ensureLegacyImport(active: ActiveLibrary): Promise<void> {
    active.legacyImportRequested = true;
    if (!this.isCurrentActive(active) || active.legacyImportComplete) {
      return Promise.resolve();
    }
    if (active.legacyImport) return active.legacyImport;

    let running!: Promise<void>;
    running = this.runLegacyImportLoop(active)
      .catch((error) => {
        if (!isAbort(error, active.controller.signal)) {
          this.setHealth(
            this.store ? "syncing" : "degraded",
            active.library.id,
            errorMessage(error)
          );
        }
      })
      .finally(() => {
        if (active.legacyImport !== running) return;
        active.legacyImport = null;
        if (
          this.store &&
          this.isCurrentActive(active) &&
          active.legacyImportRequested &&
          !active.legacyImportComplete
        ) {
          void this.ensureLegacyImport(active);
        }
      });
    active.legacyImport = running;
    return running;
  }

  private async runLegacyImportLoop(active: ActiveLibrary): Promise<void> {
    let delayMs = MIN_RETRY_MS;
    while (
      this.isCurrentActive(active) &&
      active.legacyImportRequested &&
      !active.legacyImportComplete
    ) {
      const store = this.store;
      if (!store) return;
      try {
        await this.importLegacyFileOperations(
          active.library,
          active.session,
          active.controller.signal
        );
      } catch (error) {
        if (!this.isCurrentActive(active)) return;
        this.setHealth(
          this.store ? "syncing" : "degraded",
          active.library.id,
          errorMessage(error)
        );
        await this.retryDelay(delayMs, active.controller.signal);
        delayMs = Math.min(delayMs * 2, MAX_RETRY_MS);
        continue;
      }

      if (!this.isCurrentActive(active)) return;
      if (this.store === store) {
        active.legacyImportComplete = true;
        active.legacyImportRequested = false;
        return;
      }
      delayMs = MIN_RETRY_MS;
    }
  }

  private isCurrentActive(active: ActiveLibrary): boolean {
    return (
      !this.closed &&
      !active.controller.signal.aborted &&
      this.active === active &&
      this.activeGeneration === active.generation
    );
  }

  private async importLegacyFileOperations(
    library: NotificationLibraryIdentity,
    session: NotificationCoreSession,
    signal: AbortSignal
  ): Promise<void> {
    if (!this.store) return;
    const store = this.store;
    if (await store.hasLegacyImport(library.id)) return;

    const cutoff = legacyRetentionCutoffMilliseconds(this.now());
    const groupedOperations = new Map<string, LegacyOperationAggregate>();
    const ungroupedSummary: LegacyImportSummaryAggregate = {
      total: 0,
      succeeded: 0,
      failed: 0,
      startedAt: null,
      completedAt: null,
      firstError: null,
      byKind: {
        rename: { total: 0, succeeded: 0, failed: 0 },
        move: { total: 0, succeeded: 0, failed: 0 },
        delete_recycle: { total: 0, succeeded: 0, failed: 0 },
        delete_permanent: { total: 0, succeeded: 0, failed: 0 }
      }
    };
    let cursor: string | null = null;
    let reachedLogicalLimit = false;
    while (!signal.aborted) {
      const query = new URLSearchParams({ limit: String(LEGACY_PAGE_LIMIT) });
      if (cursor) query.set("cursor", cursor);
      const body = await this.requestJson(
        `${session.baseUrl}/file-ops?${query}`, session, { signal },
        (headers) => this.readLibraryRevision(headers, library, session)
      );
      const page = this.parseLegacyPage(body);
      const eligible = page.items.filter((item) => item.createdAt >= cutoff);
      for (const item of eligible) {
        const completedAt = item.finishedAt ?? item.createdAt;
        if (item.operationGroupId) {
          const existing = groupedOperations.get(item.operationGroupId);
          if (!existing && groupedOperations.size >= LEGACY_LOGICAL_LIMIT) {
            reachedLogicalLimit = true;
            break;
          }
          groupedOperations.set(item.operationGroupId, {
            operationId: item.operationGroupId,
            operation: existing?.operation ?? item.operation,
            total: (existing?.total ?? 0) + 1,
            succeeded: (existing?.succeeded ?? 0) + (item.status === "succeeded" ? 1 : 0),
            failed: (existing?.failed ?? 0) + (item.status === "failed" ? 1 : 0),
            startedAt: Math.min(existing?.startedAt ?? item.createdAt, item.createdAt),
            completedAt: Math.max(existing?.completedAt ?? completedAt, completedAt),
            firstError: existing?.firstError ?? item.error
          });
          continue;
        }

        const kind = ungroupedSummary.byKind[item.operation];
        ungroupedSummary.total += 1;
        ungroupedSummary.succeeded += item.status === "succeeded" ? 1 : 0;
        ungroupedSummary.failed += item.status === "failed" ? 1 : 0;
        ungroupedSummary.startedAt = Math.min(
          ungroupedSummary.startedAt ?? item.createdAt,
          item.createdAt
        );
        ungroupedSummary.completedAt = Math.max(
          ungroupedSummary.completedAt ?? completedAt,
          completedAt
        );
        ungroupedSummary.firstError ??= item.error;
        kind.total += 1;
        kind.succeeded += item.status === "succeeded" ? 1 : 0;
        kind.failed += item.status === "failed" ? 1 : 0;
      }
      const reachedCutoff = page.items.some((item) => item.createdAt < cutoff);
      if (
        reachedLogicalLimit ||
        reachedCutoff ||
        !page.nextCursor ||
        page.items.length === 0
      ) {
        break;
      }
      cursor = page.nextCursor;
    }
    if (signal.aborted) throw signal.reason;
    const operations: NotificationOperationInput[] = [];
    for (const aggregate of groupedOperations.values()) {
      if (await store.getOperation(library.id, aggregate.operationId)) continue;
      operations.push(this.legacyOperation(library.id, aggregate));
    }
    if (ungroupedSummary.total > 0) {
      operations.push(this.legacyImportSummaryOperation(library.id, ungroupedSummary));
    }
    await store.importLegacyOperations(library, operations, this.now());
    await this.cleanupRetentionIfDue(store);
    if (this.store === store) await this.refreshStoredSnapshot();
  }

  private parseLegacyPage(body: unknown): LegacyFileOperationPage {
    if (!body || typeof body !== "object" || !Array.isArray((body as { items?: unknown }).items)) {
      throw new TypeError("invalid legacy file operation response");
    }
    const nextCursor = (body as { nextCursor?: unknown }).nextCursor;
    if (nextCursor !== null && nextCursor !== undefined && typeof nextCursor !== "string") {
      throw new TypeError("invalid legacy file operation cursor");
    }
    const items = (body as { items: unknown[] }).items.map((value) => {
      if (!value || typeof value !== "object") throw new TypeError("invalid legacy file operation");
      const item = value as Partial<FileOperationRecord>;
      assertSafeSequence(item.id, "legacy file operation id");
      assertSafeSequence(item.createdAt, "legacy file operation createdAt");
      if (item.finishedAt !== null) assertSafeSequence(item.finishedAt, "legacy file operation finishedAt");
      if (!(LEGACY_OPERATION_KINDS as readonly unknown[]).includes(item.operation)) {
        throw new TypeError("invalid legacy file operation kind");
      }
      if (item.status !== "succeeded" && item.status !== "failed") {
        throw new TypeError("invalid legacy file operation status");
      }
      if (typeof item.sourcePath !== "string") throw new TypeError("invalid legacy sourcePath");
      if (item.targetPath !== null && typeof item.targetPath !== "string") {
        throw new TypeError("invalid legacy targetPath");
      }
      if (item.error !== null && typeof item.error !== "string") {
        throw new TypeError("invalid legacy file operation error");
      }
      if (
        item.operationGroupId !== null &&
        item.operationGroupId !== undefined &&
        (typeof item.operationGroupId !== "string" || item.operationGroupId.length === 0)
      ) {
        throw new TypeError("invalid legacy operationGroupId");
      }
      return {
        ...item,
        createdAt: coreUnixSecondsToDesktopMilliseconds(
          item.createdAt,
          "legacy file operation createdAt milliseconds"
        ),
        finishedAt:
          item.finishedAt === null
            ? null
            : coreUnixSecondsToDesktopMilliseconds(
                item.finishedAt,
                "legacy file operation finishedAt milliseconds"
              )
      } as FileOperationRecord;
    });
    return { items, nextCursor: nextCursor ?? null };
  }

  private legacyOperation(
    libraryUuid: string,
    aggregate: LegacyOperationAggregate
  ): NotificationOperationInput {
    const status = aggregate.failed > 0 ? "failed" : "succeeded";
    return {
      operationId: aggregate.operationId,
      libraryUuid,
      rootUuid: null,
      revision: 0,
      kind: aggregate.operation,
      category: "file_operation",
      origin: "user",
      presentation: "history_only",
      status,
      phase: "completed",
      title: LEGACY_OPERATION_LABELS[aggregate.operation],
      summary: `${aggregate.succeeded} succeeded, ${aggregate.failed} failed (${aggregate.total} total)`,
      taskId: null,
      rootId: null,
      folderId: null,
      fileId: null,
      currentValue: aggregate.total,
      totalValue: aggregate.total,
      unit: "items",
      errorCode: status === "failed" ? "legacy_file_operation_failed" : null,
      errorDetail: aggregate.firstError,
      cancellable: false,
      retryable: false,
      attempt: 1,
      occurrenceCount: 1,
      startedAt: aggregate.startedAt,
      updatedAt: aggregate.completedAt,
      completedAt: aggregate.completedAt
    };
  }

  private legacyImportSummaryOperation(
    libraryId: string,
    aggregate: LegacyImportSummaryAggregate
  ): NotificationOperationInput {
    const status = aggregate.failed > 0 ? "failed" : "succeeded";
    const kindSummary = LEGACY_OPERATION_KINDS.filter(
      (kind) => aggregate.byKind[kind].total > 0
    )
      .map((kind) => {
        const counts = aggregate.byKind[kind];
        return `${LEGACY_OPERATION_LABELS[kind]}: ${counts.total} (${counts.succeeded} succeeded, ${counts.failed} failed)`;
      })
      .join("; ");
    const completedAt = aggregate.completedAt ?? this.now();
    return {
      operationId: `legacy-import:${libraryId}`,
      libraryUuid: libraryId,
      rootUuid: null,
      revision: 0,
      kind: "legacy_file_operations",
      category: "file_operation",
      origin: "user",
      presentation: "history_only",
      status,
      phase: "imported",
      title: "Imported legacy file operations",
      summary: `${aggregate.succeeded} succeeded, ${aggregate.failed} failed (${aggregate.total} total); ${kindSummary}`,
      taskId: null,
      rootId: null,
      folderId: null,
      fileId: null,
      currentValue: aggregate.total,
      totalValue: aggregate.total,
      unit: "items",
      errorCode: status === "failed" ? "legacy_file_operation_failed" : null,
      errorDetail: aggregate.firstError,
      cancellable: false,
      retryable: false,
      attempt: 1,
      occurrenceCount: 1,
      startedAt: aggregate.startedAt ?? completedAt,
      updatedAt: completedAt,
      completedAt
    };
  }

  private async performTaskAction(
    action: "cancel" | "retry",
    libraryId: string,
    operationId: string
  ): Promise<NotificationActionResult> {
    const active = this.active;
    if (!active || active.library.id !== libraryId) {
      return { ok: false, message: "This operation belongs to an inactive library." };
    }
    const activeLibraryId = active.library.id;
    const generation = active.generation;
    const signal = active.controller.signal;
    const operation = await this.findOperation(libraryId, operationId);
    if (
      signal.aborted ||
      this.active !== active ||
      this.active.generation !== generation ||
      this.active.library.id !== activeLibraryId
    ) {
      return { ok: false, message: "This operation belongs to an inactive library." };
    }
    if (!operation || operation.taskId === null) {
      return { ok: false, message: "The task is no longer available." };
    }
    if (action === "cancel" && !operation.cancellable) {
      return { ok: false, message: "This operation cannot be cancelled." };
    }
    if (action === "retry" && !operation.retryable) {
      return { ok: false, message: "This operation cannot be retried." };
    }
    const postAction = async (contextRevision: string | null): Promise<void> => {
      await this.requestJson(
        `${active.session.baseUrl}/tasks/${operation.taskId}/${action}`,
        active.session,
        {
          method: "POST",
          signal,
          headers:
            contextRevision === null
              ? undefined
              : { "x-mangoo-context-revision": contextRevision }
        },
        (headers) => {
          if (this.isCurrentActive(active)) {
            const revision = this.readLibraryRevision(headers, active.library, active.session);
            if (revision !== null) active.latestContextRevision = revision;
          }
        }
      );
    };
    try {
      const sentRevision = active.latestContextRevision;
      try {
        await postAction(sentRevision);
      } catch (firstError) {
        if (
          isAbort(firstError, signal) ||
          !this.isCurrentActive(active) ||
          !errorMessage(firstError).includes("(409)")
        ) {
          throw firstError;
        }
        let refreshedRevision: string | null = null;
        await this.requestJson(
          `${active.session.baseUrl}/libraries/active`,
          active.session,
          { method: "GET", signal },
          (headers) => {
            refreshedRevision = this.readLibraryRevision(headers, active.library, active.session);
          }
        );
        if (!this.isCurrentActive(active)) {
          return { ok: false, message: "This operation belongs to an inactive library." };
        }
        if (refreshedRevision !== null && refreshedRevision !== sentRevision) {
          active.latestContextRevision = refreshedRevision;
          await postAction(refreshedRevision);
        } else {
          throw firstError;
        }
      }
      await this.persistActionError(operation, null);
      return { ok: true, message: null };
    } catch (error) {
      if (isAbort(error, signal) || this.active !== active) {
        return { ok: false, message: "This operation belongs to an inactive library." };
      }
      const message = errorMessage(error);
      await this.persistActionError(operation, message);
      return { ok: false, message };
    }
  }

  private async persistActionError(
    operation: DesktopNotificationOperation,
    detail: string | null
  ): Promise<void> {
    return this.enqueueStoreMutation(() => this.persistActionErrorNow(operation, detail));
  }

  private async persistActionErrorNow(
    operation: DesktopNotificationOperation,
    detail: string | null
  ): Promise<void> {
    const key = libraryKey(operation.libraryId, operation.operationId);
    const updatedAt = this.now();
    if (this.store) {
      const store = this.store;
      try {
        const updated = await store.setOperationActionError(
          operation.libraryId,
          operation.operationId,
          operation.revision,
          detail,
          updatedAt
        );
        if (updated) {
          try {
            await this.cleanupRetentionIfDue(store);
          } catch (error) {
            await this.markStoreUnavailable(error);
          }
          if (this.store === store && (await this.refreshStoredSnapshot())) return;
          this.upsertFallbackOperation(operation);
          this.applyFallbackActionOverlay(operation, detail);
          this.reconcileFallbackRetryableFailure(operation, detail !== null);
          this.emitSnapshot();
        }
        return;
      } catch (error) {
        await this.markStoreUnavailable(error);
      }
    }
    if (this.applyFallbackActionOverlay(operation, detail)) {
      this.pendingActionErrors.set(key, { operation, detail, updatedAt });
    }
    this.reconcileFallbackRetryableFailure(operation, detail !== null);
    this.emitSnapshot();
  }

  private async findOperation(
    libraryId: string,
    operationId: string
  ): Promise<DesktopNotificationOperation | null> {
    if (this.store) {
      try {
        return await this.store.getOperation(libraryId, operationId);
      } catch (error) {
        await this.markStoreUnavailable(error);
      }
    }
    return this.fallbackOperations.get(libraryKey(libraryId, operationId)) ?? null;
  }

  private async tryRecoverStore(signal: AbortSignal): Promise<boolean> {
    return this.enqueueStoreMutation(() => this.tryRecoverStoreNow(signal));
  }

  private async tryRecoverStoreNow(signal: AbortSignal): Promise<boolean> {
    if (this.store) return true;
    if (!this.openStore) return false;
    let store: NotificationServiceStore | null = null;
    try {
      store = await this.openStoreWithSignal(signal);
      if (signal.aborted) throw signal.reason;
      await this.flushPendingOutboxState(store);
      await this.flushPendingLocalState(store);
      await this.cleanupRetentionIfDue(store, true);
      const snapshot = await store.compactSnapshot();
      if (signal.aborted) throw signal.reason;
      this.store = store;
      this.storedSnapshot = snapshot;
    } catch (error) {
      void store?.close?.().catch(() => undefined);
      if (isAbort(error, signal)) throw error;
      this.setHealth("degraded", this.active?.library.id ?? null, errorMessage(error));
      return false;
    }
    this.pendingOutbox.clear();
    this.pendingRecoveryBatches.length = 0;
    this.protectedRecoveryBatchIds.clear();
    this.clearFallbackFromDurableState();
    this.setHealth("healthy", this.active?.library.id ?? null, null);
    return true;
  }

  private async flushPendingLocalState(store: NotificationServiceStore): Promise<void> {
    if (
      this.pendingRendererErrors.size > 0 ||
      this.pendingLocalThumbnails.size > 0 ||
      this.pendingActionErrors.size > 0
    ) {
      const pendingBatch: NotificationLocalRecoveryBatch = {
        batchId: randomUUID(),
        rendererErrors: [...this.pendingRendererErrors.values()],
        thumbnails: [...this.pendingLocalThumbnails.values()],
        actionErrors: [...this.pendingActionErrors.values()].map((pending) => ({
          libraryId: pending.operation.libraryId,
          operationId: pending.operation.operationId,
          expectedRevision: pending.operation.revision,
          detail: pending.detail,
          updatedAt: pending.updatedAt
        })),
        createdAt: this.now()
      };
      const mutableBatch = this.pendingRecoveryBatches.find(
        (batch) => !this.protectedRecoveryBatchIds.has(batch.batchId)
      );
      if (mutableBatch) {
        this.mergeLocalRecoveryBatch(mutableBatch, pendingBatch);
      } else {
        this.pendingRecoveryBatches.push(pendingBatch);
      }
      this.pendingRendererErrors.clear();
      this.pendingLocalThumbnails.clear();
      this.pendingActionErrors.clear();
    }
    while (this.pendingRecoveryBatches.length > 0) {
      const batch = this.pendingRecoveryBatches[0]!;
      // Once transmission starts, keep the payload stable even if the commit response is lost.
      this.protectedRecoveryBatchIds.add(batch.batchId);
      await store.applyLocalRecoveryBatch(batch, this.now());
      this.rememberAppliedRecoveryRecords(batch);
      this.pendingRecoveryBatches.shift();
      this.protectedRecoveryBatchIds.delete(batch.batchId);
    }
  }

  private mergeLocalRecoveryBatch(
    target: NotificationLocalRecoveryBatch,
    incoming: NotificationLocalRecoveryBatch
  ): void {
    const rendererErrors = new Map(
      target.rendererErrors.map((pending) => [
        libraryKey(
          pending.library.id,
          rendererErrorOperationId(pending.library.id, pending.report)
        ),
        pending
      ])
    );
    for (const pending of incoming.rendererErrors) {
      const key = libraryKey(
        pending.library.id,
        rendererErrorOperationId(pending.library.id, pending.report)
      );
      const existing = rendererErrors.get(key);
      rendererErrors.set(
        key,
        existing
          ? {
              ...pending,
              occurrenceCount: existing.occurrenceCount + pending.occurrenceCount,
              uncertainReportId: existing.uncertainReportId ?? pending.uncertainReportId,
              occurredAt: Math.max(existing.occurredAt, pending.occurredAt)
            }
          : pending
      );
    }
    target.rendererErrors = [...rendererErrors.values()];

    const thumbnails = new Map(target.thumbnails.map((summary) => [summary.libraryId, summary]));
    for (const summary of incoming.thumbnails) {
      const existing = thumbnails.get(summary.libraryId);
      if (!existing || summary.observedAt >= existing.observedAt) {
        thumbnails.set(summary.libraryId, summary);
      }
    }
    target.thumbnails = [...thumbnails.values()];

    const actionErrors = new Map(
      target.actionErrors.map((pending) => [
        libraryKey(pending.libraryId, pending.operationId),
        pending
      ])
    );
    for (const pending of incoming.actionErrors) {
      const key = libraryKey(pending.libraryId, pending.operationId);
      const existing = actionErrors.get(key);
      if (!existing || pending.updatedAt >= existing.updatedAt) actionErrors.set(key, pending);
    }
    target.actionErrors = [...actionErrors.values()];
    target.createdAt = Math.min(target.createdAt, incoming.createdAt);
  }

  private rememberAppliedRecoveryRecords(batch: NotificationLocalRecoveryBatch): void {
    for (const pending of batch.rendererErrors) {
      this.appliedRecoveryRecordKeys.add(
        fallbackOperationKey(
          pending.library.id,
          rendererErrorOperationId(pending.library.id, pending.report)
        )
      );
    }
    for (const summary of batch.thumbnails) {
      this.appliedRecoveryRecordKeys.add(fallbackThumbnailKey(summary.libraryId));
    }
    for (const pending of batch.actionErrors) {
      this.appliedRecoveryRecordKeys.add(
        fallbackOperationKey(pending.libraryId, pending.operationId)
      );
    }
  }

  private async flushPendingOutboxState(store: NotificationServiceStore): Promise<void> {
    const pending = [...this.pendingOutbox.values()];
    for (const batch of pending) {
      await store.applyOutboxBatch(batch.library, batch.events, batch.maxSequence);
    }
  }

  private async refreshStoredSnapshot(): Promise<boolean> {
    if (!this.store) return false;
    try {
      this.storedSnapshot = await this.store.compactSnapshot();
      this.emitSnapshot();
      return true;
    } catch (error) {
      await this.markStoreUnavailable(error);
      return false;
    }
  }

  private async cleanupRetentionIfDue(
    store: NotificationServiceStore,
    force = false
  ): Promise<void> {
    const now = this.now();
    if (
      !force &&
      this.lastRetentionAt !== null &&
      now - this.lastRetentionAt < RETENTION_CADENCE_MS
    ) {
      return;
    }
    if (this.retentionPromise) {
      await this.retentionPromise;
      return;
    }
    const cleanup = (async () => {
      await store.cleanupRetention(now);
      this.lastRetentionAt = now;
    })();
    this.retentionPromise = cleanup;
    try {
      await cleanup;
    } finally {
      if (this.retentionPromise === cleanup) this.retentionPromise = null;
    }
  }

  private async markStoreUnavailable(error: unknown): Promise<void> {
    const failed = this.store;
    this.store = null;
    this.seedFallbackFromStoredSnapshot();
    this.setHealth("degraded", this.active?.library.id ?? null, errorMessage(error));
    void failed?.close?.().catch(() => undefined);
  }

  private seedFallbackFromStoredSnapshot(): void {
    this.durableRetryableFailures.clear();
    this.fallbackRetryableFailures.clear();
    for (const failure of this.storedSnapshot.retryableFailures) {
      const key = libraryKey(failure.libraryId, failure.operationId);
      const existing = this.durableRetryableFailures.get(key);
      if (!existing || failure.revision > existing.revision) {
        this.durableRetryableFailures.set(key, { ...failure });
      }
    }
    for (const operation of [
      ...this.storedSnapshot.active,
      ...this.storedSnapshot.latestImportantResults
    ]) {
      this.seedFallbackOperation(operation);
    }
    for (const summary of this.storedSnapshot.thumbnailSummaries) {
      this.upsertFallbackThumbnail(summary);
    }
  }

  private mergeFallbackEvents(
    library: NotificationLibraryIdentity,
    events: NotificationStoreEvent[]
  ): void {
    for (const event of events) {
      this.upsertFallbackOperation({
        ...event.operation,
        libraryId: library.id,
        libraryName: library.name
      });
    }
  }

  private rememberPendingOutbox(batch: PendingOutboxBatch): void {
    this.pendingOutbox.delete(batch.library.id);
    this.pendingOutbox.set(batch.library.id, batch);
    let eventCount = [...this.pendingOutbox.values()].reduce(
      (total, item) => total + item.events.length,
      0
    );
    while (eventCount > FALLBACK_RECORD_LIMIT) {
      const oldest = this.pendingOutbox.entries().next().value as
        | [string, PendingOutboxBatch]
        | undefined;
      if (!oldest) break;
      this.pendingOutbox.delete(oldest[0]);
      eventCount -= oldest[1].events.length;
    }
  }

  private recordFallbackRendererError(
    library: NotificationLibraryIdentity,
    report: RendererErrorReport,
    occurredAt: number
  ): DesktopNotificationOperation {
    const operationId = rendererErrorOperationId(library.id, report);
    const key = libraryKey(library.id, operationId);
    const existing = this.fallbackOperations.get(key);
    const occurrenceCount = (existing?.occurrenceCount ?? 0) + 1;
    const value: DesktopNotificationOperation = {
      operationId,
      libraryUuid: library.id,
      rootUuid: null,
      revision: (existing?.revision ?? 0) + 1,
      kind: "renderer_error",
      category: "error",
      origin: "system",
      presentation: "important",
      status: "failed",
      phase: "reported",
      title: report.title,
      summary: report.message,
      taskId: null,
      rootId: null,
      folderId: null,
      fileId: null,
      currentValue: occurrenceCount,
      totalValue: null,
      unit: "occurrences",
      errorCode: report.code,
      errorDetail: report.detail,
      cancellable: false,
      retryable: false,
      attempt: 1,
      occurrenceCount,
      startedAt: existing?.startedAt ?? occurredAt,
      updatedAt: occurredAt,
      completedAt: occurredAt,
      libraryId: library.id,
      libraryName: library.name
    };
    this.upsertFallbackOperation(value);
    return value;
  }

  private upsertFallbackOperation(operation: DesktopNotificationOperation): void {
    const key = libraryKey(operation.libraryId, operation.operationId);
    const existing = this.fallbackOperations.get(key);
    const durableFailure = this.durableRetryableFailures.get(key);
    const fallbackFailure = this.fallbackRetryableFailures.get(key);
    const knownRevision = Math.max(
      existing?.revision ?? -1,
      durableFailure?.revision ?? -1,
      fallbackFailure?.revision ?? -1
    );
    if (operation.revision < knownRevision) return;
    if (operation.revision === knownRevision) {
      if (!existing) return;
      const comparableExisting = this.fallbackActionBaseDetails.has(key)
        ? {
            ...existing,
            errorDetail: this.fallbackActionBaseDetails.get(key) ?? null
          }
        : existing;
      if (sameNotificationOperationPayload(comparableExisting, operation)) return;
      this.recordFallbackRevisionConflict(operation);
      return;
    }
    if (existing && operation.revision > existing.revision) {
      this.fallbackActionBaseDetails.delete(key);
      this.pendingActionErrors.delete(key);
    } else if (existing && this.fallbackActionBaseDetails.has(key)) {
      operation = { ...operation, errorDetail: existing.errorDetail };
    }
    this.fallbackOperations.delete(key);
    this.fallbackOperations.set(key, operation);
    this.reconcileFallbackRetryableFailure(operation, undefined, knownRevision);
    this.touchFallbackRecord(fallbackOperationKey(operation.libraryId, operation.operationId));
  }

  private seedFallbackOperation(operation: DesktopNotificationOperation): void {
    const key = libraryKey(operation.libraryId, operation.operationId);
    const existing = this.fallbackOperations.get(key);
    if (existing && operation.revision <= existing.revision) return;
    this.fallbackOperations.set(key, operation);
    this.touchFallbackRecord(fallbackOperationKey(operation.libraryId, operation.operationId));
  }

  private recordFallbackRevisionConflict(operation: DesktopNotificationOperation): void {
    this.health = {
      state: "degraded",
      libraryId: operation.libraryId,
      detail: `Notification fallback conflict for ${operation.libraryId}/${operation.operationId} revision ${operation.revision}`,
      updatedAt: this.now()
    };
  }

  private applyFallbackActionOverlay(
    operation: DesktopNotificationOperation,
    detail: string | null
  ): boolean {
    const key = libraryKey(operation.libraryId, operation.operationId);
    const existing = this.fallbackOperations.get(key);
    if (!existing || existing.revision !== operation.revision) return false;

    const baseDetail = this.fallbackActionBaseDetails.has(key)
      ? this.fallbackActionBaseDetails.get(key) ?? null
      : existing.errorDetail;
    if (detail === null) {
      this.fallbackActionBaseDetails.delete(key);
      this.fallbackOperations.set(key, { ...existing, errorDetail: baseDetail });
    } else {
      this.fallbackActionBaseDetails.set(key, baseDetail);
      this.fallbackOperations.set(key, { ...existing, errorDetail: detail });
    }
    this.touchFallbackRecord(fallbackOperationKey(operation.libraryId, operation.operationId));
    return this.fallbackOperations.has(key);
  }

  private reconcileFallbackRetryableFailure(
    operation: DesktopNotificationOperation,
    actionFailure?: boolean,
    previousRevision?: number
  ): void {
    const key = libraryKey(operation.libraryId, operation.operationId);
    const durableFailure = this.durableRetryableFailures.get(key);
    const fallbackFailure = this.fallbackRetryableFailures.get(key);
    const knownRevision =
      previousRevision ??
      Math.max(
        this.fallbackOperations.get(key)?.revision ?? -1,
        durableFailure?.revision ?? -1,
        fallbackFailure?.revision ?? -1
      );
    if (operation.revision < knownRevision) return;

    const terminal = operation.status !== "pending" && operation.status !== "running";
    if (actionFailure !== undefined) {
      if (!terminal) return;
      if (actionFailure) {
        this.durableRetryableFailures.delete(key);
        this.fallbackRetryableFailures.set(key, {
          libraryId: operation.libraryId,
          operationId: operation.operationId,
          revision: operation.revision
        });
        return;
      }

      this.fallbackRetryableFailures.delete(key);
      if (operation.status === "failed" && operation.retryable) {
        if (durableFailure?.revision === operation.revision) return;
        this.durableRetryableFailures.delete(key);
        this.fallbackRetryableFailures.set(key, {
          libraryId: operation.libraryId,
          operationId: operation.operationId,
          revision: operation.revision
        });
      } else {
        this.durableRetryableFailures.delete(key);
      }
      return;
    }

    if (operation.revision <= knownRevision) return;

    this.durableRetryableFailures.delete(key);
    this.fallbackRetryableFailures.delete(key);

    if (terminal && operation.status === "failed" && operation.retryable) {
      this.fallbackRetryableFailures.set(key, {
        libraryId: operation.libraryId,
        operationId: operation.operationId,
        revision: operation.revision
      });
    }
  }

  private fallbackHistory(query: NotificationHistoryQuery): NotificationHistoryPage {
    const offset = query.offset ?? 0;
    const limit = Math.min(query.limit ?? 50, 200);
    let items = [...this.fallbackOperations.values()];
    if (query.libraryId) items = items.filter((item) => item.libraryId === query.libraryId);
    if (query.statuses) items = items.filter((item) => query.statuses?.includes(item.status));
    if (query.categories) items = items.filter((item) => query.categories?.includes(item.category));
    if (query.origins) items = items.filter((item) => query.origins?.includes(item.origin));
    if (query.kinds) items = items.filter((item) => query.kinds?.includes(item.kind));
    if (query.search?.trim()) {
      const search = query.search.trim().toLocaleLowerCase();
      items = items.filter((item) => {
        const targets = [
          item.rootId === null ? "" : `Root ${item.rootId}`,
          item.folderId === null ? "" : `Folder ${item.folderId}`,
          item.fileId === null ? "" : `File ${item.fileId}`
        ].join(" ");
        return `${item.title} ${item.summary ?? ""} ${item.errorCode ?? ""} ${item.errorDetail ?? ""} ${targets}`
          .toLocaleLowerCase()
          .includes(search);
      });
    }
    items.sort(
      (left, right) =>
        (right.completedAt ?? right.updatedAt) - (left.completedAt ?? left.updatedAt) ||
        right.updatedAt - left.updatedAt ||
        left.operationId.localeCompare(right.operationId)
    );
    return {
      items: items
        .slice(offset, offset + limit)
        .map((operation) =>
          projectOperationCapabilities(operation, this.active?.library.id ?? null)
        ),
      total: items.length,
      nextOffset: offset + limit < items.length ? offset + limit : null
    };
  }

  private currentCompactSnapshot(): NotificationCompactSnapshot {
    if (this.store) {
      return {
        active: this.storedSnapshot.active.map((operation) =>
          projectOperationCapabilities(operation, this.active?.library.id ?? null)
        ),
        thumbnailSummaries: this.storedSnapshot.thumbnailSummaries,
        latestImportantResults: this.storedSnapshot.latestImportantResults.map((operation) =>
          projectOperationCapabilities(operation, this.active?.library.id ?? null)
        ),
        hasRetryableFailure: this.storedSnapshot.retryableFailures.length > 0,
        syncHealth: this.health
      };
    }
    const operations = [...this.fallbackOperations.values()];
    return {
      active: operations
        .filter((item) => item.status === "pending" || item.status === "running")
        .sort((left, right) => right.updatedAt - left.updatedAt)
        .map((operation) =>
          projectOperationCapabilities(operation, this.active?.library.id ?? null)
        ),
      thumbnailSummaries: [...this.fallbackThumbnails.values()].sort((left, right) =>
        left.libraryName.localeCompare(right.libraryName)
      ),
      latestImportantResults: operations
        .filter(
          (item) =>
            item.status !== "pending" &&
            item.status !== "running" &&
            item.presentation === "important"
        )
        .sort(
          (left, right) =>
            (right.completedAt ?? right.updatedAt) - (left.completedAt ?? left.updatedAt) ||
            right.updatedAt - left.updatedAt
        )
        .slice(0, 3)
        .map((operation) =>
          projectOperationCapabilities(operation, this.active?.library.id ?? null)
        ),
      hasRetryableFailure:
        this.durableRetryableFailures.size > 0 || this.fallbackRetryableFailures.size > 0,
      syncHealth: this.health
    };
  }

  private clearFallbackFromDurableState(): void {
    this.fallbackOperations.clear();
    this.durableRetryableFailures.clear();
    this.fallbackRetryableFailures.clear();
    this.fallbackThumbnails.clear();
    this.fallbackActionBaseDetails.clear();
    this.fallbackRecordOrder.clear();
    this.fallbackReportIds.clear();
    this.appliedRecoveryRecordKeys.clear();
  }

  private rememberFallbackReportId(reportId: string): boolean {
    if (this.fallbackReportIds.has(reportId)) return false;
    this.fallbackReportIds.set(reportId, true);
    while (this.fallbackReportIds.size > FALLBACK_REPORT_ID_LIMIT) {
      const oldest = this.fallbackReportIds.keys().next().value;
      if (typeof oldest !== "string") break;
      this.fallbackReportIds.delete(oldest);
    }
    return true;
  }

  private upsertFallbackThumbnail(summary: ThumbnailCacheSummary): boolean {
    const existing = this.fallbackThumbnails.get(summary.libraryId);
    if (existing && summary.observedAt < existing.observedAt) return false;
    this.fallbackThumbnails.delete(summary.libraryId);
    this.fallbackThumbnails.set(summary.libraryId, cloneThumbnailSummary(summary));
    this.touchFallbackRecord(fallbackThumbnailKey(summary.libraryId));
    return this.fallbackThumbnails.has(summary.libraryId);
  }

  private touchFallbackRecord(recordKey: string): void {
    this.fallbackRecordOrder.delete(recordKey);
    this.fallbackRecordOrder.set(recordKey, true);
    while (this.fallbackRecordOrder.size > FALLBACK_RECORD_LIMIT) {
      let oldest: string | undefined;
      for (const key of this.fallbackRecordOrder.keys()) {
        if (!this.appliedRecoveryRecordKeys.has(key)) {
          oldest = key;
          break;
        }
      }
      if (typeof oldest !== "string") break;
      this.evictFallbackRecord(oldest);
    }
  }

  private evictFallbackRecord(recordKey: string): void {
    this.fallbackRecordOrder.delete(recordKey);
    const [kind, libraryId, ...rest] = recordKey.split("\u0000");
    if (kind === "thumbnail") {
      this.fallbackThumbnails.delete(libraryId);
      this.pendingLocalThumbnails.delete(libraryId);
      for (let index = this.pendingRecoveryBatches.length - 1; index >= 0; index -= 1) {
        const batch = this.pendingRecoveryBatches[index]!;
        if (this.protectedRecoveryBatchIds.has(batch.batchId)) continue;
        batch.thumbnails = batch.thumbnails.filter((item) => item.libraryId !== libraryId);
        if (
          batch.rendererErrors.length === 0 &&
          batch.thumbnails.length === 0 &&
          batch.actionErrors.length === 0
        ) {
          this.pendingRecoveryBatches.splice(index, 1);
        }
      }
      return;
    }
    if (kind !== "operation") return;
    const operationId = rest.join("\u0000");
    const key = libraryKey(libraryId, operationId);
    this.fallbackOperations.delete(key);
    this.fallbackRetryableFailures.delete(key);
    this.pendingRendererErrors.delete(key);
    this.pendingActionErrors.delete(key);
    this.fallbackActionBaseDetails.delete(key);
    for (const [pendingLibraryId, batch] of this.pendingOutbox) {
      if (
        batch.library.id === libraryId &&
        batch.events.some((event) => event.operation.operationId === operationId)
      ) {
        this.pendingOutbox.delete(pendingLibraryId);
      }
    }
    for (let index = this.pendingRecoveryBatches.length - 1; index >= 0; index -= 1) {
      const batch = this.pendingRecoveryBatches[index]!;
      if (this.protectedRecoveryBatchIds.has(batch.batchId)) continue;
      batch.rendererErrors = batch.rendererErrors.filter(
        (pending) =>
          pending.library.id !== libraryId ||
          rendererErrorOperationId(pending.library.id, pending.report) !== operationId
      );
      batch.actionErrors = batch.actionErrors.filter(
        (pending) => pending.libraryId !== libraryId || pending.operationId !== operationId
      );
      if (
        batch.rendererErrors.length === 0 &&
        batch.thumbnails.length === 0 &&
        batch.actionErrors.length === 0
      ) {
        this.pendingRecoveryBatches.splice(index, 1);
      }
    }
  }

  private setHealth(
    state: NotificationSyncHealth["state"],
    libraryId: string | null,
    detail: string | null,
    emit = true
  ): void {
    this.health = { state, libraryId, detail, updatedAt: this.now() };
    if (emit) this.emitSnapshot();
  }

  private emitSnapshot(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.currentCompactSnapshot();
    for (const listener of this.listeners) this.notifyListener(listener, snapshot);
  }

  private notifyListener(
    listener: (snapshot: NotificationCompactSnapshot) => void,
    snapshot: NotificationCompactSnapshot
  ): void {
    try {
      listener(cloneCompactSnapshot(snapshot));
    } catch {
      this.listeners.delete(listener);
    }
  }

  private async stopActiveLoop(): Promise<void> {
    const active = this.active;
    if (!active) return;
    this.active = null;
    active.controller.abort(new DOMException("Library detached", "AbortError"));
    await Promise.all([
      active.loop.catch(() => undefined),
      active.legacyImport?.catch(() => undefined)
    ]);
  }

  private async openStoreWithSignal(signal: AbortSignal): Promise<NotificationServiceStore> {
    if (!this.openStore) throw new Error("notification history store opener is unavailable");
    if (signal.aborted) throw signal.reason;
    const opening = Promise.resolve().then(() => this.openStore!(signal));
    let onAbort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([opening, aborted]);
    } catch (error) {
      if (signal.aborted) {
        void opening.then(
          (store) => store.close?.().catch(() => undefined),
          () => undefined
        );
      }
      throw error;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  private enqueueStoreMutation<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.storeMutationTail.then(operation, operation);
    this.storeMutationTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private enqueueLifecycle(operation: () => Promise<void>): Promise<void> {
    const run = this.lifecycleTail.then(operation, operation);
    this.lifecycleTail = run.catch(() => undefined);
    return run;
  }
}

export async function createNotificationService(
  options: NotificationServiceOptions
): Promise<NotificationService> {
  const service = new NotificationService(options);
  await service.initialize();
  return service;
}
