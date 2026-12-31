import { CoreApiError, type MediaRecord } from "@mangoo/core-client";

import { createCoreClient } from "../../core/client";
import {
  configureOriginalPreviewBuffer,
  isBrowserRenderableImageExtension,
  isMediaSourceKnownMissing,
  isNotFoundMediaError,
  markMediaSourceMissing,
  mediaCacheEpochToken,
  mediaFileContentSignature,
  registerMediaCacheResetListener,
  registerMediaFileInvalidationListener
} from "../../core/mediaResources";
import {
  invalidatePreviewBitmapsForMedia,
  previewBitmapPool,
  PREVIEW_BITMAP_POOL_BUDGET_RATIO,
  previewBitmapKey,
  registerPreviewBitmapInvalidationListener,
  type PoolableBitmap
} from "./previewBitmapPool";

export { invalidatePreviewBitmapsForMedia, previewBitmapPool } from "./previewBitmapPool";

export type DecodeRequestMessage = { id: number; blob: Blob };
export type DecodeResponseMessage =
  | { id: number; ok: true; bitmap: PoolableBitmap }
  | { id: number; ok: false; error: string };

export type DecodeTransport = {
  post(message: DecodeRequestMessage, transfer: Transferable[]): void;
  subscribe(handler: (message: DecodeResponseMessage) => void): void;
};

export type PooledPreviewFrame = {
  bitmap: PoolableBitmap;
  tier: string;
  key: string;
};

export type PreviewBitmapRequestOptions = {
  /** Longest side of the preview viewport, in CSS pixels. */
  viewportLongPx?: number;
  /** Ask Core for the untiered original — the background sharpening upgrade. */
  original?: boolean;
  resourcePriority?: "preview" | "ahead";
  signal?: AbortSignal;
};

const ORIGINAL_TIER = "original";
const MAX_INTERACTIVE_PREVIEW_FETCHES = 4;
const MAX_AHEAD_PREVIEW_FETCHES = 2;

/**
 * Latest-wins concurrency gate for interactive preview requests. Callers that
 * abort while queued never dispatch a network request, preventing obsolete
 * scrub targets from queuing behind each other or surfacing abort errors.
 */
export function createLatestWinsFetchGate(maxConcurrent = MAX_INTERACTIVE_PREVIEW_FETCHES) {
  let active = 0;
  const waiting: Array<{
    signal?: AbortSignal;
    start: () => void;
    cancel: () => void;
  }> = [];

  const pump = () => {
    while (active < maxConcurrent && waiting.length > 0) {
      const next = waiting.pop()!;
      if (next.signal?.aborted) {
        next.cancel();
        continue;
      }
      active += 1;
      next.start();
    }
  };

  return {
    run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      if (signal?.aborted) {
        return Promise.reject(new DOMException("aborted", "AbortError"));
      }
      if (active < maxConcurrent) {
        active += 1;
        return task().finally(() => {
          active = Math.max(0, active - 1);
          pump();
        });
      }
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          const index = waiting.indexOf(entry);
          if (index >= 0) waiting.splice(index, 1);
          entry.cancel();
        };
        const entry = {
          signal,
          cancel: () => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener("abort", onAbort);
            reject(new DOMException("aborted", "AbortError"));
          },
          start: () => {
            if (settled) {
              active = Math.max(0, active - 1);
              pump();
              return;
            }
            settled = true;
            signal?.removeEventListener("abort", onAbort);
            task().then(resolve, reject).finally(() => {
              active = Math.max(0, active - 1);
              pump();
            });
          }
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        waiting.push(entry);
      });
    },
    queuedCount(): number {
      return waiting.length;
    }
  };
}

const interactivePreviewFetchGate = createLatestWinsFetchGate();
const aheadPreviewFetchGate = createLatestWinsFetchGate(MAX_AHEAD_PREVIEW_FETCHES);

const MAX_INVALIDATED_KEY_HISTORY = 128;
const invalidatedBitmapKeys = new Set<string>();
const invalidatedMediaSignatures = new Set<string>();

function rememberBoundedKey(target: Set<string>, value: string): void {
  target.delete(value);
  target.add(value);
  if (target.size > MAX_INVALIDATED_KEY_HISTORY) {
    const oldest = target.keys().next().value;
    if (oldest !== undefined) {
      target.delete(oldest);
    }
  }
}

function isInvalidatedBitmapKey(key: string): boolean {
  if (invalidatedBitmapKeys.has(key)) {
    return true;
  }
  const first = key.indexOf(":");
  if (first < 0) return false;
  const second = key.indexOf(":", first + 1);
  if (second < 0) return false;
  const third = key.indexOf(":", second + 1);
  if (third < 0) return false;
  const epoch = key.slice(0, first);
  const mediaId = key.slice(first + 1, second);
  const contentSignature = key.slice(third + 1);
  return invalidatedMediaSignatures.has(`${epoch}:${mediaId}:${contentSignature}`);
}

/**
 * Pools a bitmap whose requester aborted before the decode landed. Returns
 * false when there is nowhere to put it (unknown key, invalidated, or the
 * library moved on), in which case the caller must close it.
 */
function adoptAbandonedBitmap(key: string | null, bitmap: PoolableBitmap): boolean {
  if (!key) {
    return false;
  }
  if (!key.startsWith(`${mediaCacheEpochToken()}:`)) {
    return false;
  }
  if (isInvalidatedBitmapKey(key)) {
    return false;
  }
  if (previewBitmapPool.has(key)) {
    return false;
  }
  previewBitmapPool.set(key, bitmap);
  return true;
}
const client = createCoreClient();

/**
 * Correlates decode replies to their requests by id. Extracted from the Worker
 * plumbing so the interesting behaviour — out-of-order replies, abort, orphaned
 * bitmaps, transport death — is unit-testable without a browser.
 */
export function createDecodeDispatcher(transport: DecodeTransport) {
  type Pending = {
    resolve: (bitmap: PoolableBitmap) => void;
    reject: (reason: Error) => void;
    aborted: boolean;
    /** Where to pool a bitmap whose caller aborted before it finished. */
    abandonKey: string | null;
  };
  const pending = new Map<number, Pending>();
  let nextId = 0;

  transport.subscribe((message) => {
    const entry = pending.get(message.id);
    if (!entry) {
      // Nothing is waiting: the request was already settled. If a bitmap still
      // arrived, release it — an unreferenced ImageBitmap leaks until GC.
      if (message.ok) {
        message.bitmap.close();
      }
      return;
    }
    pending.delete(message.id);
    if (!message.ok) {
      entry.reject(new Error(message.error));
      return;
    }
    if (entry.aborted) {
      // The caller has already given up, but the decode is DONE. Hand it to the
      // adopter (which pools it) rather than closing it — the App prefetch
      // effect aborts on every navigation, so at a held-arrow-key repeat rate
      // essentially every prefetch was aborted mid-decode and its finished
      // bitmap destroyed, making a cold walk decode every frame twice.
      // Pooling is budget-bounded, so this cannot grow without limit.
      if (!adoptAbandonedBitmap(entry.abandonKey, message.bitmap)) {
        message.bitmap.close();
      }
      return;
    }
    entry.resolve(message.bitmap);
  });

  return {
    decode(blob: Blob, signal?: AbortSignal, abandonKey?: string): Promise<PoolableBitmap> {
      if (signal?.aborted) {
        return Promise.reject(new DOMException("aborted", "AbortError"));
      }
      const id = (nextId += 1);
      return new Promise<PoolableBitmap>((resolve, reject) => {
        const entry: Pending = { resolve, reject, aborted: false, abandonKey: abandonKey ?? null };
        pending.set(id, entry);
        signal?.addEventListener(
          "abort",
          () => {
            // Keep the entry registered so the late bitmap can be closed above;
            // only the caller's promise settles now.
            entry.aborted = true;
            reject(new DOMException("aborted", "AbortError"));
          },
          { once: true }
        );
        transport.post({ id, blob }, []);
      });
    },
    rejectAll(reason: Error): void {
      for (const entry of [...pending.values()]) {
        entry.reject(reason);
      }
      pending.clear();
    },
    pendingCount(): number {
      return pending.size;
    }
  };
}

type Dispatcher = ReturnType<typeof createDecodeDispatcher>;

/**
 * Holds the lazily-created Worker dispatcher and — the part that matters — lets
 * it be INVALIDATED.
 *
 * A dead Worker's dispatcher must never stay cached. Posting to a terminated
 * Worker gets no reply, so the pending entry never settles and the caller's
 * promise hangs forever; every later decode would hang too. Dropping the
 * dispatcher on failure means the next decode builds a fresh Worker, or falls
 * back to the main thread, instead of posting into the void.
 */
export function createDispatcherHolder(make: () => Dispatcher | null) {
  let current: Dispatcher | null = null;
  return {
    get(): Dispatcher | null {
      if (!current) {
        current = make();
      }
      return current;
    },
    invalidate(dispatcherToDrop: Dispatcher): void {
      // Identity-checked so a late failure from an already-replaced Worker
      // cannot discard its healthy successor.
      if (current === dispatcherToDrop) {
        current = null;
      }
    },
    peek(): Dispatcher | null {
      return current;
    }
  };
}

const workerHolder = createDispatcherHolder(() => {
  if (typeof Worker === "undefined") {
    return null;
  }
  try {
    // Same-origin module URL: allowed by the app CSP (which has no worker-src
    // and therefore falls back to default-src 'self'). A blob: worker would be
    // blocked outright.
    const worker = new Worker(new URL("./previewDecodeWorker.ts", import.meta.url), {
      type: "module"
    });
    let onMessage: ((message: DecodeResponseMessage) => void) | null = null;
    worker.onmessage = (event: MessageEvent<DecodeResponseMessage>) => onMessage?.(event.data);
    const created = createDecodeDispatcher({
      post: (message) => worker.postMessage(message),
      subscribe: (handler) => {
        onMessage = handler;
      }
    });
    worker.onerror = () => {
      created.rejectAll(new Error("preview decode worker failed"));
      workerHolder.invalidate(created);
      worker.terminate();
    };
    return created;
  } catch {
    // Bundler or CSP refused the worker; fall back to main-thread decoding
    // rather than losing preview entirely.
    return null;
  }
});

/**
 * Main-thread decode, used when no Worker could be created. `createBitmap` is
 * injected so the abort contract is testable in the DOM-less test harness.
 */
export async function decodeBlobOnMainThread(
  blob: Blob,
  signal: AbortSignal | undefined,
  createBitmap: (input: Blob) => Promise<PoolableBitmap>
): Promise<PoolableBitmap> {
  if (signal?.aborted) {
    throw new DOMException("aborted", "AbortError");
  }
  const bitmap = await createBitmap(blob);
  if (signal?.aborted) {
    // The Worker path closes a bitmap that lands after an abort; this path has
    // to behave identically, or an aborted navigation silently keeps a live
    // bitmap that nothing will ever pool, paint, or close.
    bitmap.close();
    throw new DOMException("aborted", "AbortError");
  }
  return bitmap;
}

export function isPreviewAbortError(cause: unknown): boolean {
  if (typeof DOMException === "function" && cause instanceof DOMException && cause.name === "AbortError") {
    return true;
  }
  return (
    typeof cause === "object" &&
    cause !== null &&
    "name" in cause &&
    (cause as { name?: unknown }).name === "AbortError"
  );
}

export function isTransientPreviewError(cause: unknown): boolean {
  if (isPreviewAbortError(cause)) {
    return false;
  }
  if (typeof cause === "object" && cause !== null) {
    const status = (cause as { status?: unknown }).status;
    if (
      typeof status === "number" &&
      (status === 408 || status === 429 || (status >= 500 && status <= 504))
    ) {
      return true;
    }
    const code = (cause as { code?: unknown }).code;
    if (code === "source_unavailable") {
      return true;
    }
  }
  if (cause instanceof Error) {
    return /timed out|timeout|network|failed to fetch|load failed|preview decode worker failed|library switched/i.test(
      cause.message
    );
  }
  return false;
}

async function decodeBlob(
  blob: Blob,
  signal?: AbortSignal,
  abandonKey?: string
): Promise<PoolableBitmap> {
  if (blob.size === 0) {
    throw new Error("empty preview image");
  }
  const worker = workerHolder.get();
  if (worker) {
    try {
      return await worker.decode(blob, signal, abandonKey);
    } catch (cause) {
      if (
        !signal?.aborted &&
        cause instanceof Error &&
        cause.message === "preview decode worker failed"
      ) {
        return decodeBlobOnMainThread(
          blob,
          signal,
          async (input) => (await createImageBitmap(input)) as unknown as PoolableBitmap
        );
      }
      throw cause;
    }
  }
  return decodeBlobOnMainThread(
    blob,
    signal,
    async (input) => (await createImageBitmap(input)) as unknown as PoolableBitmap
  );
}

/** Splits the user's preview-buffer budget; see the pool module for the ratio. */
export function configurePreviewBitmapBudget(previewBufferBytes: number): void {
  previewBitmapPool.configure(
    Math.max(0, Math.floor(previewBufferBytes * PREVIEW_BITMAP_POOL_BUDGET_RATIO))
  );
}

/**
 * Applies the user's single "预览缓冲区" number to BOTH preview caches.
 *
 * The decoded-bitmap pool takes the larger share because it is what actually
 * makes navigation instant; the compressed-byte cache is only its staging
 * buffer, and Core re-serves those bytes cheaply from the OS cache. Splitting
 * here — rather than handing the same number to both — keeps the setting honest
 * instead of silently doubling the app's memory ceiling.
 */
export function configurePreviewBuffers(previewBufferBytes: number): void {
  configurePreviewBitmapBudget(previewBufferBytes);
  configureOriginalPreviewBuffer(
    Math.max(0, Math.floor(previewBufferBytes * (1 - PREVIEW_BITMAP_POOL_BUDGET_RATIO)))
  );
}

/**
 * Converts the user's preview-buffer setting into a budget the neighbour
 * prefetch window can be measured against IN FILE BYTES.
 *
 * The window builder counts compressed bytes; the pool it feeds counts decoded
 * bytes and owns only `PREVIEW_BITMAP_POOL_BUDGET_RATIO` of the setting. A
 * decoded frame is far larger than its file, so we divide the pool's share by a
 * conservative expansion factor to get an equivalent file-byte budget. Getting
 * this wrong in the generous direction is what made most of the window fetch,
 * decode, and evict without ever being painted.
 *
 * The factor is deliberately a fixed, pessimistic constant rather than a
 * per-image estimate: `media.width/height` are frequently still pending while
 * thumbnails generate, so a "smart" estimate would be wrong exactly when the
 * window matters most.
 */
export function previewPrefetchBudgetBytes(
  previewBufferBytes: number,
  _viewportLongPx: number
): number {
  const poolBytes = Math.max(0, previewBufferBytes * PREVIEW_BITMAP_POOL_BUDGET_RATIO);
  return Math.max(0, Math.floor(poolBytes / DECODED_TO_FILE_BYTES_RATIO));
}

/**
 * How much larger a decoded RGBA frame is than the file it came from. A 3 MB
 * JPEG decoding to ~130 MB is ~43x; 20 is a deliberately conservative floor, so
 * the window under-fills rather than thrashes the pool.
 */
const DECODED_TO_FILE_BYTES_RATIO = 20;

export function pinPreviewFrame(key: string | null): void {
  previewBitmapPool.pin(key);
}

export function pinPreviewBitmapKey(key: string): void {
  previewBitmapPool.pinKey(key);
}

export function unpinPreviewBitmapKey(key: string): void {
  previewBitmapPool.unpinKey(key);
}

export function readPooledPreviewFrame(
  media: MediaRecord,
  tier: string
): PoolableBitmap | null {
  return previewBitmapPool.get(
    previewBitmapKey(mediaCacheEpochToken(), media.id, tier, mediaFileContentSignature(media))
  );
}

// Sharpest first: an already-upgraded original beats a tier, and a bigger tier
// beats a smaller one. This is the synchronous "can I paint RIGHT NOW?" probe
// the canvas runs before it awaits anything.
const TIER_PREFERENCE = [ORIGINAL_TIER, "preview_3072", "preview_2048", "preview_native"];

/**
 * "Is any frame for this media already decoded?" — using `peek`, so a warmth
 * probe does not reorder the LRU. `readAnyPooledPreviewFrame` deliberately does
 * touch recency, because it is the paint path.
 */
export function isPooledPreviewFrame(media: MediaRecord): boolean {
  const epoch = mediaCacheEpochToken();
  const contentSignature = mediaFileContentSignature(media);
  return TIER_PREFERENCE.some(
    (tier) => previewBitmapPool.peek(previewBitmapKey(epoch, media.id, tier, contentSignature)) !== null
  );
}

export function readAnyPooledPreviewFrame(media: MediaRecord): PooledPreviewFrame | null {
  const epoch = mediaCacheEpochToken();
  const contentSignature = mediaFileContentSignature(media);
  for (const tier of TIER_PREFERENCE) {
    const key = previewBitmapKey(epoch, media.id, tier, contentSignature);
    const bitmap = previewBitmapPool.get(key);
    if (bitmap) {
      return { bitmap, tier, key };
    }
  }
  return null;
}

type InFlightPreviewRequest = {
  dedupKey: string;
  epoch: number;
  mediaId: number;
  contentSignature: string;
  resourcePriority: "preview" | "ahead";
  controller: AbortController;
  promise: Promise<PooledPreviewFrame>;
  waiters: number;
};

const inFlightPreviewRequests = new Map<string, InFlightPreviewRequest>();

function attachCallerToInFlight(
  entry: InFlightPreviewRequest,
  signal?: AbortSignal
): Promise<PooledPreviewFrame> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("aborted", "AbortError"));
  }
  entry.waiters += 1;
  return new Promise<PooledPreviewFrame>((resolve, reject) => {
    let settled = false;
    const releaseWaiter = (abortIfEmpty: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (abortIfEmpty && entry.waiters === 0) {
        entry.controller.abort();
        if (inFlightPreviewRequests.get(entry.dedupKey) === entry) {
          inFlightPreviewRequests.delete(entry.dedupKey);
        }
      }
    };
    const onAbort = () => {
      releaseWaiter(true);
      reject(new DOMException("aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    entry.promise.then(
      (value) => {
        releaseWaiter(false);
        resolve(value);
      },
      (error) => {
        releaseWaiter(false);
        reject(error);
      }
    );
  });
}

export async function requestPreviewBitmap(
  media: MediaRecord,
  options: PreviewBitmapRequestOptions = {}
): Promise<PooledPreviewFrame> {
  if (options.signal?.aborted) {
    throw new DOMException("aborted", "AbortError");
  }
  if (media.size === 0) {
    throw new Error("empty preview image");
  }
  const epoch = mediaCacheEpochToken();
  const contentSignature = mediaFileContentSignature(media);
  if (isMediaSourceKnownMissing(media.id, contentSignature)) {
    throw new CoreApiError(404, { message: "Preview media unavailable (cached 404)" });
  }
  const effectiveOriginal =
    Boolean(options.original) && isBrowserRenderableImageExtension(media.ext);
  const effectiveViewportLongPx = effectiveOriginal
    ? undefined
    : (options.viewportLongPx ?? (options.original ? 4096 : 2048));
  if (effectiveOriginal) {
    const originalKey = previewBitmapKey(epoch, media.id, ORIGINAL_TIER, contentSignature);
    const pooledOriginal = previewBitmapPool.get(originalKey);
    if (pooledOriginal) {
      return { bitmap: pooledOriginal, tier: ORIGINAL_TIER, key: originalKey };
    }
  } else {
    const wantedViewport = effectiveViewportLongPx ?? 0;
    const warmed = warmedViewportByMediaId.get(media.id);
    if (
      warmed?.viewportLongPx === wantedViewport &&
      warmed.contentSignature === contentSignature
    ) {
      const warmFrame = readAnyPooledPreviewFrame(media);
      if (warmFrame) {
        return warmFrame;
      }
    }
  }

  const requestedPriority: "preview" | "ahead" =
    options.resourcePriority === "ahead" ? "ahead" : "preview";
  const dedupKey = `${epoch}:${media.id}:${contentSignature}:${effectiveOriginal ? ORIGINAL_TIER : (effectiveViewportLongPx ?? 0)}`;
  const existingRequest = inFlightPreviewRequests.get(dedupKey);
  if (
    existingRequest &&
    !existingRequest.controller.signal.aborted &&
    !(requestedPriority === "preview" && existingRequest.resourcePriority === "ahead")
  ) {
    return attachCallerToInFlight(existingRequest, options.signal);
  }

  const controller = new AbortController();
  const fetchResource = () =>
    client.getPreviewResource(media.id, {
      requestPriority: requestedPriority === "ahead" ? "resource" : "interactive",
      signal: controller.signal,
      version: contentSignature,
      viewportLongPx: effectiveOriginal ? undefined : effectiveViewportLongPx
    });

  const sharedPromise = (async (): Promise<PooledPreviewFrame> => {
    let resource;
    try {
      resource = requestedPriority === "ahead"
        ? await aheadPreviewFetchGate.run(fetchResource, controller.signal)
        : await interactivePreviewFetchGate.run(fetchResource, controller.signal);
    } catch (cause) {
      if (mediaCacheEpochToken() === epoch && isNotFoundMediaError(cause)) {
        markMediaSourceMissing(media.id, null);
      }
      throw cause;
    }
    if (resource.blob.size === 0) {
      throw new Error("empty preview image");
    }

    const key = previewBitmapKey(epoch, media.id, resource.tier, contentSignature);
    const pooled = previewBitmapPool.get(key);
    if (pooled) {
      if (!effectiveOriginal) {
        warmedViewportByMediaId.set(media.id, {
          viewportLongPx: effectiveViewportLongPx ?? 0,
          contentSignature
        });
      }
      return { bitmap: pooled, tier: resource.tier, key };
    }

    const bitmap = await decodeBlob(resource.blob, controller.signal, key);
    if (mediaCacheEpochToken() !== epoch || controller.signal.aborted) {
      bitmap.close();
      throw new DOMException("aborted", "AbortError");
    }
    const liveBitmap = previewBitmapPool.set(key, bitmap);
    if (!effectiveOriginal) {
      warmedViewportByMediaId.set(media.id, {
        viewportLongPx: effectiveViewportLongPx ?? 0,
        contentSignature
      });
    }
    return { bitmap: liveBitmap, tier: resource.tier, key };
  })();

  const entry: InFlightPreviewRequest = {
    dedupKey,
    epoch,
    mediaId: media.id,
    contentSignature,
    resourcePriority: requestedPriority,
    controller,
    promise: sharedPromise,
    waiters: 0
  };
  inFlightPreviewRequests.set(dedupKey, entry);
  void sharedPromise
    .catch(() => undefined)
    .finally(() => {
      if (inFlightPreviewRequests.get(dedupKey) === entry) {
        inFlightPreviewRequests.delete(dedupKey);
      }
    });

  return attachCallerToInFlight(entry, options.signal);
}

/**
 * Remembers which `viewportLongPx` and `contentSignature` produced each media's
 * pooled frame so prefetch can distinguish a valid warm frame from a stale tier
 * or pre-edit file version.
 */
const warmedViewportByMediaId = new Map<
  number,
  { viewportLongPx: number; contentSignature: string }
>();

export function prefetchPreviewBitmap(
  media: MediaRecord,
  options: PreviewBitmapRequestOptions = {}
): void {
  if (media.size === 0) {
    return;
  }
  const wantedViewport = options.viewportLongPx ?? 0;
  const contentSignature = mediaFileContentSignature(media);
  if (isMediaSourceKnownMissing(media.id, contentSignature)) {
    return;
  }
  const warmed = warmedViewportByMediaId.get(media.id);
  if (
    warmed?.viewportLongPx === wantedViewport &&
    warmed.contentSignature === contentSignature &&
    isPooledPreviewFrame(media)
  ) {
    return;
  }
  void requestPreviewBitmap(media, { ...options, resourcePriority: "ahead" }).catch(
    () => undefined
  );
}

export function releasePreviewBitmaps(): void {
  for (const entry of inFlightPreviewRequests.values()) {
    entry.controller.abort();
  }
  previewBitmapPool.clear();
  warmedViewportByMediaId.clear();
  inFlightPreviewRequests.clear();
  invalidatedBitmapKeys.clear();
  invalidatedMediaSignatures.clear();
  workerHolder.peek()?.rejectAll(new Error("library switched"));
}

registerPreviewBitmapInvalidationListener((mediaId, evictedKeys) => {
  warmedViewportByMediaId.delete(mediaId);
  for (const key of evictedKeys) {
    rememberBoundedKey(invalidatedBitmapKeys, key);
  }
  for (const [dedupKey, entry] of [...inFlightPreviewRequests.entries()]) {
    if (entry.mediaId === mediaId) {
      rememberBoundedKey(
        invalidatedMediaSignatures,
        `${entry.epoch}:${entry.mediaId}:${entry.contentSignature}`
      );
      entry.controller.abort();
      inFlightPreviewRequests.delete(dedupKey);
    }
  }
});

// A library switch must release every decoded frame: ImageBitmaps do not free
// themselves, and the next library reuses the same file ids.
registerMediaCacheResetListener(releasePreviewBitmaps);
registerMediaFileInvalidationListener(invalidatePreviewBitmapsForMedia);
