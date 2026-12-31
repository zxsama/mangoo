import type { CoreRequestPriority, MediaRecord, ThumbnailResponse } from "@mangoo/core-client";
import { CoreApiError } from "@mangoo/core-client";
import { createCoreClient } from "./client";
import {
  mediaContentSignature as createMediaContentSignature,
  normalizeMediaThumbnailState
} from "./mediaContentSignature";
import {
  clearThumbnailObjectUrlCache as clearThumbnailObjectUrlCacheInternal,
  readCachedThumbnailObjectUrl as readCachedThumbnailObjectUrlInternal,
  rememberThumbnailObjectUrl as rememberThumbnailObjectUrlInternal,
  thumbnailObjectUrlCache as thumbnailObjectUrlCacheInternal
} from "./thumbnailObjectUrlCache";
import {
  createMissingMediaCache,
  isNotFoundMediaError
} from "./missingMediaCache";

export { isNotFoundMediaError };

// The durable thumbnail object-URL cache is an isolated, unit-tested unit;
// re-export it so existing consumers keep importing it from here.
export {
  clearThumbnailObjectUrlCache,
  configureThumbnailCache,
  DEFAULT_THUMBNAIL_CACHE_LIMIT_BYTES,
  THUMBNAIL_OBJECT_URL_CACHE_MIN_ENTRIES,
  thumbnailObjectUrlCache
} from "./thumbnailObjectUrlCache";

export type ThumbnailStateByMediaId = Record<number, ThumbnailResponse>;

const BROWSER_RENDERABLE_IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".jfif",
  ".webp",
  ".gif",
  ".avif",
  ".bmp",
  ".ico",
  ".svg",
  ".apng"
]);

export function isBrowserRenderableImageExtension(ext: string | null | undefined): boolean {
  if (!ext) return false;
  const normalized = ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
  return BROWSER_RENDERABLE_IMAGE_EXTENSIONS.has(normalized);
}

export function mediaPreviewKind(media: MediaRecord) {
  if (media.presentation) return media.presentation.previewKind;
  if (media.kind === "image") return "original-image";
  if (media.kind === "video") return "original-video";
  return "static-thumbnail";
}

export function isThumbnailUnavailable(media: MediaRecord): boolean {
  return media.presentation?.thumbnail === "unavailable" || (!media.presentation && mediaPreviewKind(media) === "static-thumbnail");
}
export type ThumbnailRequestPriority = "background" | "ahead" | "visible" | "selected";
type CachedThumbnailEntry = {
  sequence: number;
  mediaSignature: string;
  thumbnail: ThumbnailResponse;
};
type CachedOriginalPreviewEntry = {
  byteSize: number;
  mediaSignature: string;
  blob: Blob;
};
export type OriginalFallbackObjectUrlToken = Readonly<{
  cacheKey: string;
  epoch: number;
}>;
type SharedRequest<T> = {
  request: Promise<T>;
  controller: AbortController;
  activeConsumers: number;
  hasUnabortableConsumer: boolean;
  abortWhenUnused?: boolean;
};
type OriginalPreviewRequestOptions = {
  requestPriority?: CoreRequestPriority;
  resourcePriority?: ForegroundResourcePriority;
  abortWhenUnused?: boolean;
  signal?: AbortSignal;
};

type ThumbnailStateRequestOptions = {
  signal?: AbortSignal;
};

type ThumbnailBlobRequestOptions = {
  contentVersion?: string;
  requestPriority?: CoreRequestPriority;
  resourcePriority?: ForegroundResourcePriority;
  batch?: boolean;
  abortWhenUnused?: boolean;
  signal?: AbortSignal;
};

export const GRID_THUMBNAIL_TARGET = "grid_320";

const thumbnailClient = createCoreClient();
const pendingThumbnailPrefetches = new Set<string>();
const MAX_CACHED_THUMBNAIL_STATES = 8192;
let thumbnailStateSequence = 0;
let sessionOnlyThumbnails = false;
export const thumbnailResourceCache = new Map<number, CachedThumbnailEntry>();
export const inFlightThumbnailRequests = new Map<string, SharedRequest<ThumbnailResponse>>();
export const inFlightThumbnailBlobRequests = new Map<string, SharedRequest<Blob>>();
export const originalPreviewBlobCache = new Map<number, CachedOriginalPreviewEntry>();
export const inFlightOriginalPreviewRequests = new Map<string, SharedRequest<Blob>>();
export const DEFAULT_ORIGINAL_PREVIEW_BUFFER_LIMIT_BYTES = 1200 * 1024 * 1024;
const ORIGINAL_FALLBACK_OBJECT_URL_CACHE_LIMIT = 128;
const originalFallbackObjectUrlCache = new Map<string, string>();
const DECODED_IMAGE_DIMENSION_CACHE_LIMIT = 1024;
const decodedImageDimensionsCache = new Map<string, { width: number; height: number }>();
const MAX_FOREGROUND_RESOURCE_REQUESTS = 12;
const MAX_INTERACTIVE_FOREGROUND_RESOURCE_REQUESTS = 2;
// Off-screen prefetch (one screen above/below the viewport) is "ahead" priority.
// Visible requests still win by scheduler rank, so a slightly higher ahead
// concurrency lets the prefetched screen finish before it scrolls into view
// without starving the visible tiles.
const MAX_AHEAD_FOREGROUND_RESOURCE_REQUESTS = 6;
const MAX_FALLBACK_FOREGROUND_RESOURCE_REQUESTS = 6;

type ForegroundResourcePriority = ThumbnailRequestPriority | "preview" | "fallback";
type QueuedForegroundResourceRequest = {
  sequence: number;
  priority: ForegroundResourcePriority;
  signal: AbortSignal;
  run: (signal: AbortSignal) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  abort: () => void;
};

let foregroundResourceRequestSequence = 0;
let activeForegroundResourceRequests = 0;
let activeInteractiveForegroundResourceRequests = 0;
let activeAheadForegroundResourceRequests = 0;
let activeFallbackForegroundResourceRequests = 0;
let originalPreviewBlobCacheBytes = 0;
let originalPreviewBlobCacheLimitBytes = DEFAULT_ORIGINAL_PREVIEW_BUFFER_LIMIT_BYTES;
// Monotonic per-library epoch. Every switch to a different library bumps this,
// and it is baked into every string cache/dedup key below. A fresh .sqlite
// reuses the same fileId integers (1, 2, 3, ...), so a cache/in-flight entry
// keyed by fileId alone would be served for the NEW library's same-id file —
// the cross-library "串图" bleed. Threading the epoch guarantees old-library
// keys can never match new-library lookups. Bumping (vs only clearing) also
// neutralises in-flight thumbnail fetches that deliberately run without an
// AbortSignal: they resolve into a now-dead epoch key that nothing reads.
let mediaCacheEpoch = 0;

export function mediaCacheEpochToken(): number {
  return mediaCacheEpoch;
}

// Consumers outside `core/` (the preview bitmap pool lives in `features/`) need
// to release resources on a library switch. A listener registry keeps the
// dependency pointing the right way — core never imports a feature.
const mediaCacheResetListeners = new Set<() => void>();
const mediaFileInvalidationListeners = new Set<(fileId: number) => void>();

const missingMediaSourceCache = createMissingMediaCache();

export function isMediaSourceKnownMissing(
  mediaId: number,
  contentSignature?: string | null
): boolean {
  return missingMediaSourceCache.isKnownMissing(mediaCacheEpoch, mediaId, contentSignature);
}

export function markMediaSourceMissing(
  mediaId: number,
  contentSignature?: string | null,
  ttlMs?: number
): void {
  missingMediaSourceCache.markMissing(mediaCacheEpoch, mediaId, contentSignature, ttlMs);
}

export function registerMediaCacheResetListener(listener: () => void): () => void {
  mediaCacheResetListeners.add(listener);
  return () => {
    mediaCacheResetListeners.delete(listener);
  };
}

export function registerMediaFileInvalidationListener(
  listener: (fileId: number) => void
): () => void {
  mediaFileInvalidationListeners.add(listener);
  return () => {
    mediaFileInvalidationListeners.delete(listener);
  };
}

function cacheKeyHasSegmentAt(key: string, segmentIndex: number, expected: string): boolean {
  let start = 0;
  for (let index = 0; index < segmentIndex; index += 1) {
    const colon = key.indexOf(":", start);
    if (colon < 0) return false;
    start = colon + 1;
  }
  const end = key.indexOf(":", start);
  const segment = end < 0 ? key.slice(start) : key.slice(start, end);
  return segment === expected;
}

export function invalidateMediaResourceCaches(fileId: number): void {
  const targetId = String(fileId);
  thumbnailResourceCache.delete(fileId);
  deleteOriginalPreviewCacheEntry(fileId);
  missingMediaSourceCache.invalidateMediaId(fileId);

  for (const [key, entry] of [...inFlightThumbnailRequests.entries()]) {
    if (cacheKeyHasSegmentAt(key, 1, targetId)) {
      entry.controller.abort();
      inFlightThumbnailRequests.delete(key);
    }
  }
  for (const [priority, batch] of [...pendingThumbnailBatches.entries()]) {
    if (batch.ids.delete(fileId) && batch.ids.size === 0) {
      batch.controller.abort();
      pendingThumbnailBatches.delete(priority);
    }
  }
  for (const [key, entry] of [...inFlightThumbnailBlobRequests.entries()]) {
    if (cacheKeyHasSegmentAt(key, 1, targetId)) {
      entry.controller.abort();
      inFlightThumbnailBlobRequests.delete(key);
    }
  }
  if (pendingThumbnailBlobBatch) {
    pendingThumbnailBlobBatch.versions.delete(fileId);
  }
  for (const key of [...pendingThumbnailPrefetches]) {
    if (cacheKeyHasSegmentAt(key, 1, targetId)) {
      pendingThumbnailPrefetches.delete(key);
    }
  }
  for (const [key, entry] of [...inFlightOriginalPreviewRequests.entries()]) {
    if (cacheKeyHasSegmentAt(key, 1, targetId)) {
      entry.controller.abort();
      inFlightOriginalPreviewRequests.delete(key);
    }
  }
  for (const [key, entry] of [...thumbnailObjectUrlCacheInternal.entries()]) {
    if (cacheKeyHasSegmentAt(key, 1, targetId)) {
      thumbnailObjectUrlCacheInternal.delete(key);
      decodedImageDimensionsCache.delete(entry.objectUrl);
      URL.revokeObjectURL(entry.objectUrl);
    }
  }
  for (const [key, objectUrl] of [...originalFallbackObjectUrlCache.entries()]) {
    if (cacheKeyHasSegmentAt(key, 2, targetId)) {
      originalFallbackObjectUrlCache.delete(key);
      decodedImageDimensionsCache.delete(objectUrl);
      URL.revokeObjectURL(objectUrl);
    }
  }

  for (const listener of [...mediaFileInvalidationListeners]) {
    try {
      listener(fileId);
    } catch {
      // Keep running remaining invalidation listeners.
    }
  }
}

// Invalidate ALL media/thumbnail/preview caches for a library switch: bump the
// epoch (so any straggler in-flight request resolves into a dead key) and clear
// the number-keyed caches (which carry no epoch in their key). Call this the
// instant a switch begins ("starting-core"), before the new Core is healthy.
export function resetMediaCachesForLibrarySwitch(): void {
  mediaCacheEpoch += 1;
  abortSharedRequests(inFlightThumbnailRequests);
  pendingThumbnailBatches.clear();
  pendingThumbnailBlobBatch = undefined;
  pendingThumbnailPrefetches.clear();
  abortSharedRequests(inFlightThumbnailBlobRequests);
  abortSharedRequests(inFlightOriginalPreviewRequests);
  thumbnailResourceCache.clear();
  originalPreviewBlobCache.clear();
  originalPreviewBlobCacheBytes = 0;
  clearThumbnailObjectUrlCacheInternal();
  clearOriginalFallbackObjectUrlCache();
  decodedImageDimensionsCache.clear();
  missingMediaSourceCache.clear();

  for (const listener of [...mediaCacheResetListeners]) {
    try {
      listener();
    } catch {
      // One listener failing must never strand the rest of the invalidation:
      // a half-cleared cache is exactly the cross-library "串图" bug.
    }
  }
}

export function abortPendingThumbnailBlobs(): void {
  pendingThumbnailBlobBatch = undefined;
  pendingThumbnailPrefetches.clear();
  abortSharedRequests(inFlightThumbnailBlobRequests);
}
const foregroundResourceRequestQueue: QueuedForegroundResourceRequest[] = [];
let foregroundPumpScheduled = false;

export function configureSessionOnlyThumbnails(enabled: boolean): boolean {
  if (sessionOnlyThumbnails === enabled) return false;
  sessionOnlyThumbnails = enabled;
  abortSharedRequests(inFlightThumbnailRequests);
  pendingThumbnailBatches.clear();
  thumbnailResourceCache.clear();
  return true;
}

export async function requestThumbnailState(
  mediaRecord: MediaRecord,
  priority: ThumbnailRequestPriority = "background",
  options: ThumbnailStateRequestOptions = {}
): Promise<ThumbnailResponse> {
  const mediaId = mediaRecord.id;
  const requestKey = thumbnailRequestKey(mediaRecord);
  const cached = thumbnailResourceCache.get(mediaId);
  if (
    cached &&
    isFreshCachedThumbnailForMediaRecord(mediaRecord, cached) &&
    cached.thumbnail.state !== "pending" &&
    cached.thumbnail.state !== "queued"
  ) {
    return cached.thumbnail;
  }

  if (isThumbnailUnavailable(mediaRecord) && mediaRecord.thumbnailState !== "ready") {
    return {
      fileId: mediaId, target: GRID_THUMBNAIL_TARGET, state: "unavailable", updatedAt: null,
      shortSidePx: 320, outputFormat: "image/webp", width: null, height: null,
      byteSize: null, servedBy: null, asset: null, error: null
    };
  }

  const inFlight = inFlightThumbnailRequests.get(requestKey);
  if (inFlight && !inFlight.controller.signal.aborted) {
    return withThumbnailStateConsumer(inFlight, options.signal);
  }

  if (options.signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  const controller = new AbortController();
  const request = fetchThumbnailState(mediaRecord, priority, controller.signal).finally(() => {
    if (inFlightThumbnailRequests.get(requestKey)?.request === request) {
      inFlightThumbnailRequests.delete(requestKey);
    }
  });
  const entry: SharedRequest<ThumbnailResponse> = {
    request,
    controller,
    activeConsumers: 0,
    hasUnabortableConsumer: false
  };
  inFlightThumbnailRequests.set(requestKey, entry);
  return withThumbnailStateConsumer(entry, options.signal);
}

type ThumbnailMissListener = (fileId: number, contentVersion?: string) => void;
const thumbnailMissListeners = new Set<ThumbnailMissListener>();

export function subscribeThumbnailMisses(listener: ThumbnailMissListener): () => void {
  thumbnailMissListeners.add(listener);
  return () => { thumbnailMissListeners.delete(listener); };
}

export function isThumbnailBlobMissing(cause: unknown): boolean {
  return cause instanceof CoreApiError && cause.status === 404;
}

export async function requestThumbnailBlob(
  fileId: number,
  updatedAt: number | null = null,
  options: ThumbnailBlobRequestOptions = {}
): Promise<Blob> {
  if (options.signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  const resourcePriority = options.resourcePriority ?? "visible";
  const coreRequestPriority =
    options.requestPriority ?? foregroundResourceCoreRequestPriority(resourcePriority);
  // The source version identifies both persistent reads and session-only decodes.
  const versionKey = options.contentVersion ?? updatedAt;
  const epoch = mediaCacheEpoch;
  const sessionOnly = sessionOnlyThumbnails;
  const allowBatch = options.batch !== false;
  const callerAbortWhenUnused = Boolean(sessionOnly || options.abortWhenUnused);
  const requestKey = [epoch, fileId, GRID_THUMBNAIL_TARGET, versionKey, sessionOnly].join(":");
  const inFlight = inFlightThumbnailBlobRequests.get(requestKey);
  if (inFlight && !inFlight.controller.signal.aborted) {
    if (!callerAbortWhenUnused) {
      inFlight.abortWhenUnused = false;
    }
    return withSharedAbortSignal(
      inFlight,
      options.signal,
      () => {
        if (inFlight.abortWhenUnused) {
          inFlight.controller.abort();
        }
      }
    );
  }

  const controller = new AbortController();
  const request = scheduleForegroundResourceRequest(
    resourcePriority,
    (signal) => fetchThumbnailBlob(fileId, versionKey, signal, coreRequestPriority, sessionOnly, allowBatch),
    controller
  ).finally(() => {
    if (inFlightThumbnailBlobRequests.get(requestKey)?.request === request) {
      inFlightThumbnailBlobRequests.delete(requestKey);
    }
  }).catch((cause) => {
    if (!sessionOnly && epoch === mediaCacheEpoch && !controller.signal.aborted && isThumbnailBlobMissing(cause)) {
      for (const listener of thumbnailMissListeners) listener(fileId, options.contentVersion);
    }
    throw cause;
  });
  const entry: SharedRequest<Blob> = {
    request,
    controller,
    activeConsumers: 0,
    hasUnabortableConsumer: false,
    abortWhenUnused: callerAbortWhenUnused
  };
  inFlightThumbnailBlobRequests.set(requestKey, entry);
  return withSharedAbortSignal(
    entry,
    options.signal,
    () => {
      if (entry.abortWhenUnused) {
        controller.abort();
      }
    }
  );
}

export function thumbnailObjectUrlCacheKey(
  fileId: number,
  mediaSignature: string,
  versionKey: string | number | null
): string {
  return `${mediaCacheEpoch}:${fileId}:${GRID_THUMBNAIL_TARGET}:${mediaSignature}:${versionKey ?? ""}`;
}

export function readCachedThumbnailObjectUrl(cacheKey: string): string | null {
  if (!isCurrentMediaCacheKey(cacheKey)) return null;
  return readCachedThumbnailObjectUrlInternal(cacheKey);
}

export function rememberThumbnailObjectUrl(
  cacheKey: string,
  objectUrl: string,
  byteSize: number
): boolean {
  if (!isCurrentMediaCacheKey(cacheKey)) return false;
  return rememberThumbnailObjectUrlInternal(cacheKey, objectUrl, byteSize);
}

// Consumes a newly-created thumbnail object URL. A current-epoch candidate is
// either adopted by the shared cache or replaced by the cache's racing URL;
// a stale-epoch candidate is revoked immediately and is never publishable.
export function adoptThumbnailObjectUrl(
  cacheKey: string,
  candidateObjectUrl: string,
  byteSize: number
): string | null {
  if (rememberThumbnailObjectUrl(cacheKey, candidateObjectUrl, byteSize)) {
    return candidateObjectUrl;
  }

  const cachedObjectUrl = readCachedThumbnailObjectUrl(cacheKey);
  if (cachedObjectUrl === candidateObjectUrl) return cachedObjectUrl;
  URL.revokeObjectURL(candidateObjectUrl);
  return cachedObjectUrl;
}

export function captureOriginalFallbackObjectUrlToken(
  mediaRecordOrSignature: MediaRecord | string
): OriginalFallbackObjectUrlToken {
  const epoch = mediaCacheEpoch;
  const mediaSignature =
    typeof mediaRecordOrSignature === "string"
      ? mediaRecordOrSignature
      : mediaFileContentSignature(mediaRecordOrSignature);
  return {
    cacheKey: `${epoch}:original:${mediaSignature}`,
    epoch
  };
}

export function readCachedOriginalFallbackObjectUrl(
  token: OriginalFallbackObjectUrlToken
): string | null {
  if (token.epoch !== mediaCacheEpoch) return null;
  const objectUrl = originalFallbackObjectUrlCache.get(token.cacheKey);
  if (!objectUrl) return null;
  originalFallbackObjectUrlCache.delete(token.cacheKey);
  originalFallbackObjectUrlCache.set(token.cacheKey, objectUrl);
  return objectUrl;
}

export function createOriginalFallbackObjectUrl(
  token: OriginalFallbackObjectUrlToken,
  blob: Blob
): string | null {
  const objectUrl = URL.createObjectURL(blob);
  if (token.epoch !== mediaCacheEpoch) {
    URL.revokeObjectURL(objectUrl);
    return null;
  }

  const existing = originalFallbackObjectUrlCache.get(token.cacheKey);
  if (existing) {
    URL.revokeObjectURL(objectUrl);
    originalFallbackObjectUrlCache.delete(token.cacheKey);
    originalFallbackObjectUrlCache.set(token.cacheKey, existing);
    return existing;
  }

  originalFallbackObjectUrlCache.set(token.cacheKey, objectUrl);
  while (originalFallbackObjectUrlCache.size > ORIGINAL_FALLBACK_OBJECT_URL_CACHE_LIMIT) {
    const firstKey = originalFallbackObjectUrlCache.keys().next().value;
    if (firstKey === undefined) break;
    const staleObjectUrl = originalFallbackObjectUrlCache.get(firstKey);
    originalFallbackObjectUrlCache.delete(firstKey);
    if (staleObjectUrl) URL.revokeObjectURL(staleObjectUrl);
  }
  return objectUrl;
}

export function discardOriginalFallbackObjectUrl(
  token: OriginalFallbackObjectUrlToken,
  expectedObjectUrl: string
): void {
  if (originalFallbackObjectUrlCache.get(token.cacheKey) !== expectedObjectUrl) return;
  originalFallbackObjectUrlCache.delete(token.cacheKey);
  URL.revokeObjectURL(expectedObjectUrl);
}

function clearOriginalFallbackObjectUrlCache(): void {
  for (const objectUrl of originalFallbackObjectUrlCache.values()) {
    URL.revokeObjectURL(objectUrl);
  }
  originalFallbackObjectUrlCache.clear();
}

function isCurrentMediaCacheKey(cacheKey: string): boolean {
  return cacheKey.startsWith(`${mediaCacheEpoch}:`);
}

/// Prefetch a ready thumbnail's WebP bytes into the decoded object-URL cache so
/// a tile that later scrolls into view renders instantly — no blob fetch, no
/// decode, no placeholder flash or fade-in at mount. This is the "ahead"
/// counterpart to `ReadyThumbnail`'s own on-mount fetch: it uses the SAME
/// content-keyed cache (`thumbnailObjectUrlCacheKey`) and the same shared,
/// deduped `requestThumbnailBlob`, so when the tile mounts,
/// `readCachedThumbnailObjectUrl` already returns the URL.
///
/// No-ops when the URL is already cached, when the media isn't a fresh ready
/// thumbnail, or on any fetch/decode error (best-effort prefetch, never surfaces
/// an error). `resourcePriority` defaults to "ahead" so it yields to visible
/// tile fetches in the request scheduler. `assumeReady` lets a caller that
/// already knows the polled thumbnail state is "ready" bypass the record-based
/// readiness check — needed for a freshly-scanned folder whose media records
/// don't yet carry thumbnail state (readiness arrives via the state poll).
export function prefetchThumbnailBlob(
  mediaRecord: MediaRecord,
  options: {
    resourcePriority?: "visible" | "ahead";
    signal?: AbortSignal;
    assumeReady?: boolean;
  } = {}
): void {
  if (!options.assumeReady && !isReadyThumbnailMediaRecord(mediaRecord)) {
    return;
  }
  const contentSignature = mediaThumbnailContentSignature(mediaRecord);
  const cacheKey = thumbnailObjectUrlCacheKey(mediaRecord.id, contentSignature, null);
  if (pendingThumbnailPrefetches.has(cacheKey) || readCachedThumbnailObjectUrl(cacheKey)) {
    return;
  }
  pendingThumbnailPrefetches.add(cacheKey);
  const resourcePriority = options.resourcePriority ?? "ahead";
  void requestThumbnailBlob(mediaRecord.id, null, {
    contentVersion: mediaRecord.customThumbnailVersion ?? mediaRecord.contentVersion,
    requestPriority: "resource",
    resourcePriority,
    signal: options.signal
  })
    .then((blob) => {
      // Re-check under the async boundary: the tile may have mounted and cached
      // it, or the media content may have changed. Only cache a still-missing,
      // still-valid entry.
      if (readCachedThumbnailObjectUrl(cacheKey)) {
        return;
      }
      const objectUrl = URL.createObjectURL(blob);
      // Decode before publishing so the tile's <img> paints synchronously on
      // mount instead of decoding on the main thread mid-scroll.
      return preloadImageObjectUrl(objectUrl)
        .then(() => {
          if (!rememberThumbnailObjectUrl(cacheKey, objectUrl, blob.size)) {
            URL.revokeObjectURL(objectUrl);
          }
        })
        .catch(() => {
          URL.revokeObjectURL(objectUrl);
        });
    })
    .catch(() => {
      // Best-effort prefetch: swallow aborts and fetch failures. The tile's own
      // on-mount fetch will retry if it actually scrolls into view.
    })
    .finally(() => pendingThumbnailPrefetches.delete(cacheKey));
}

export function readDecodedImageDimensions(
  url: string
): { width: number; height: number } | null {
  const hit = decodedImageDimensionsCache.get(url);
  if (!hit) return null;
  decodedImageDimensionsCache.delete(url);
  decodedImageDimensionsCache.set(url, hit);
  return hit;
}

export function recordDecodedImageDimensions(
  url: string,
  width: number,
  height: number
): void {
  if (!url || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return;
  }
  decodedImageDimensionsCache.delete(url);
  decodedImageDimensionsCache.set(url, { width, height });
  if (decodedImageDimensionsCache.size > DECODED_IMAGE_DIMENSION_CACHE_LIMIT) {
    const oldest = decodedImageDimensionsCache.keys().next().value;
    if (oldest !== undefined) decodedImageDimensionsCache.delete(oldest);
  }
}

export function preloadImageObjectUrl(
  objectUrl: string
): Promise<{ naturalHeight: number; naturalWidth: number }> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = "async";

    const cleanup = () => {
      image.onload = null;
      image.onerror = null;
    };

    image.onload = () => {
      const decode = typeof image.decode === "function" ? image.decode() : Promise.resolve();
      decode
        .catch(() => undefined)
        .then(() => {
          cleanup();
          if (image.naturalWidth > 0 && image.naturalHeight > 0) {
            recordDecodedImageDimensions(objectUrl, image.naturalWidth, image.naturalHeight);
          }
          resolve({
            naturalHeight: image.naturalHeight,
            naturalWidth: image.naturalWidth
          });
        });
    };
    image.onerror = () => {
      cleanup();
      reject(new Error("image preload failed"));
    };
    image.src = objectUrl;
  });
}

export function readCachedOriginalPreviewBlob(mediaRecord: MediaRecord): Blob | null {
  const cached = originalPreviewBlobCache.get(mediaRecord.id);
  if (!cached || cached.mediaSignature !== mediaPreviewContentSignature(mediaRecord)) {
    return null;
  }
  originalPreviewBlobCache.delete(mediaRecord.id);
  originalPreviewBlobCache.set(mediaRecord.id, cached);
  return cached.blob;
}

export function configureOriginalPreviewBuffer(maxBytes: number): void {
  originalPreviewBlobCacheLimitBytes = Math.max(0, Math.floor(maxBytes));
  pruneOriginalPreviewCache();
}

// An automatic grid fallback competes with the worker reading the same source.
// Reuse an existing preview and only race small files against thumbnail generation.
const GRID_ORIGINAL_FALLBACK_LIMIT = 1024 * 1024;

export function gridOriginalLoad(
  media: MediaRecord,
  priority: "interactive" | "resource",
  skippedSmall: boolean
): "immediate" | "delayed" | "none" {
  if (media.size === 0 || !isBrowserRenderableImageExtension(media.ext)) {
    return "none";
  }
  if (priority === "interactive" || skippedSmall ||
      originalPreviewBlobCache.get(media.id)?.mediaSignature === mediaPreviewContentSignature(media)) {
    return "immediate";
  }
  return media.size < GRID_ORIGINAL_FALLBACK_LIMIT ? "delayed" : "none";
}

export function requestOriginalPreviewBlob(
  mediaRecord: MediaRecord,
  options: OriginalPreviewRequestOptions = {}
): Promise<Blob> {
  if (mediaRecord.size === 0) {
    return Promise.reject(new Error("Original preview unavailable: empty file"));
  }
  if (mediaRecord.kind === "image" && !isBrowserRenderableImageExtension(mediaRecord.ext)) {
    return Promise.reject(new Error("Original preview unavailable: format requires transcoded preview"));
  }
  if (mediaPreviewKind(mediaRecord) === "static-thumbnail" && isThumbnailUnavailable(mediaRecord)) {
    return Promise.reject(new Error("Original preview unavailable for this file"));
  }
  const mediaSignature = mediaPreviewContentSignature(mediaRecord);
  if (isMediaSourceKnownMissing(mediaRecord.id, mediaSignature)) {
    return Promise.reject(
      new CoreApiError(404, { message: "Original preview unavailable (cached 404)" })
    );
  }
  const cached = originalPreviewBlobCache.get(mediaRecord.id);
  if (cached) {
    if (cached.mediaSignature === mediaSignature) {
      originalPreviewBlobCache.delete(mediaRecord.id);
      originalPreviewBlobCache.set(mediaRecord.id, cached);
      return withAbortSignal(Promise.resolve(cached.blob), options.signal);
    }
    deleteOriginalPreviewCacheEntry(mediaRecord.id);
  }

  if (options.signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  const resourcePriority = options.resourcePriority ?? "preview";
  const coreRequestPriority =
    options.requestPriority ?? foregroundResourceCoreRequestPriority(resourcePriority);
  const requestKey = [
    originalPreviewRequestKey(mediaRecord)
  ].join(":");
  const callerAbortWhenUnused = Boolean(options.abortWhenUnused);
  const inFlight = inFlightOriginalPreviewRequests.get(requestKey);
  if (inFlight && !inFlight.controller.signal.aborted) {
    if (!callerAbortWhenUnused) {
      inFlight.abortWhenUnused = false;
    }
    return withSharedAbortSignal(
      inFlight,
      options.signal,
      () => {
        if (inFlight.abortWhenUnused) {
          inFlight.controller.abort();
        }
      }
    );
  }

  const controller = new AbortController();
  const requestEpoch = mediaCacheEpoch;
  const request = scheduleForegroundResourceRequest(
    resourcePriority,
    (signal) => fetchOriginalPreviewBlob(
      mediaRecord,
      mediaSignature,
      requestEpoch,
      signal,
      coreRequestPriority
    ),
    controller
  ).finally(() => {
    if (inFlightOriginalPreviewRequests.get(requestKey)?.request === request) {
      inFlightOriginalPreviewRequests.delete(requestKey);
    }
  });
  const entry: SharedRequest<Blob> = {
    request,
    controller,
    activeConsumers: 0,
    hasUnabortableConsumer: false,
    abortWhenUnused: callerAbortWhenUnused
  };
  inFlightOriginalPreviewRequests.set(requestKey, entry);
  return withSharedAbortSignal(
    entry,
    options.signal,
    () => {
      if (entry.abortWhenUnused) {
        controller.abort();
      }
    }
  );
}

export function prefetchOriginalPreview(
  mediaRecord: MediaRecord,
  options: OriginalPreviewRequestOptions = {}
): void {
  if (
    mediaRecord.size === 0 ||
    mediaPreviewKind(mediaRecord) !== "original-image" ||
    !isBrowserRenderableImageExtension(mediaRecord.ext) ||
    isMediaSourceKnownMissing(mediaRecord.id, mediaPreviewContentSignature(mediaRecord))
  ) {
    return;
  }
  void requestOriginalPreviewBlob(mediaRecord, {
    ...options,
    requestPriority: options.requestPriority ?? "resource",
    resourcePriority: options.resourcePriority ?? "ahead"
  }).catch((cause) => {
    if (isAbortError(cause)) {
      return;
    }
  });
}

export function readCachedThumbnailStates(mediaRecords: MediaRecord[]): ThumbnailStateByMediaId {
  const states: ThumbnailStateByMediaId = {};
  for (const mediaRecord of mediaRecords) {
    const entry = thumbnailResourceCache.get(mediaRecord.id);
    if (!entry) {
      continue;
    }
    if (isFreshCachedThumbnailForMediaRecord(mediaRecord, entry)) {
      states[mediaRecord.id] = entry.thumbnail;
    }
  }
  return states;
}

export function invalidateFailedThumbnailState(mediaRecord: MediaRecord): void {
  const cached = thumbnailResourceCache.get(mediaRecord.id);
  if (cached?.thumbnail.state === "failed" && isFreshCachedThumbnailForMediaRecord(mediaRecord, cached)) {
    thumbnailResourceCache.delete(mediaRecord.id);
  }
}

export function shouldRequestThumbnailState(mediaRecord: MediaRecord): boolean {
  if (isThumbnailUnavailable(mediaRecord) && mediaRecord.thumbnailState !== "ready") return false;
  const mediaState = normalizeMediaThumbnailState(mediaRecord.thumbnailState);
  if (mediaState === "failed" || mediaState === "skipped_small" || mediaState === "unavailable") {
    return false;
  }
  return true;
}

/// Whether this media has a ready thumbnail worth prefetching. True when either
/// the record itself reports "ready" or the polled thumbnail-state cache has a
/// fresh "ready" entry for it. Used to gate ahead-of-viewport blob prefetch so
/// we never fetch blobs for pending/failed/skipped tiles.
function isReadyThumbnailMediaRecord(mediaRecord: MediaRecord): boolean {
  if (explicitMediaThumbnailState(mediaRecord.thumbnailState) === "ready") {
    return true;
  }
  const cached = thumbnailResourceCache.get(mediaRecord.id);
  return Boolean(
    cached &&
      cached.thumbnail.state === "ready" &&
      isFreshCachedThumbnailForMediaRecord(mediaRecord, cached)
  );
}

export function isFreshThumbnailForMediaRecord(
  mediaRecord: MediaRecord,
  thumbnail: ThumbnailResponse
): boolean {
  return isFreshThumbnailResponseForMediaRecord(mediaRecord, thumbnail);
}

export function pickPreferredThumbnailResponse(
  current: ThumbnailResponse | undefined,
  next: ThumbnailResponse
): ThumbnailResponse {
  if (!current) {
    return next;
  }

  const currentRank = thumbnailStateRank(current.state);
  const nextRank = thumbnailStateRank(next.state);
  if (nextRank > currentRank) {
    return next;
  }
  if (nextRank < currentRank) {
    return current;
  }

  if (
    (next.state === "pending" || next.state === "queued") &&
    next.state === current.state &&
    next.updatedAt === current.updatedAt &&
    next.error === current.error
  ) {
    return current;
  }
  if (next.state === "ready" && current.state === "ready") {
    const currentUpdatedAt = current.updatedAt ?? -1;
    const nextUpdatedAt = next.updatedAt ?? -1;
    if (nextUpdatedAt > currentUpdatedAt) {
      return next;
    }
    if (nextUpdatedAt < currentUpdatedAt) {
      return current;
    }
  }

  return next;
}

export function isFreshCachedThumbnailForMediaRecord(
  mediaRecord: MediaRecord,
  entry: CachedThumbnailEntry
): boolean {
  if (entry.mediaSignature !== mediaContentSignature(mediaRecord)) {
    return false;
  }
  return isFreshThumbnailResponseForMediaRecord(mediaRecord, entry.thumbnail);
}

function isFreshThumbnailResponseForMediaRecord(
  mediaRecord: MediaRecord,
  thumbnail: ThumbnailResponse
): boolean {
  if (thumbnail.fileId !== mediaRecord.id) {
    return false;
  }
  if (thumbnail.target !== GRID_THUMBNAIL_TARGET) {
    return false;
  }
  const mediaState = explicitMediaThumbnailState(mediaRecord.thumbnailState);
  if (mediaState === "ready" && thumbnail.state !== "ready") {
    return false;
  }
  return true;
}

export function isLiveThumbnailResponseForMediaRecord(
  mediaRecord: MediaRecord,
  thumbnail: ThumbnailResponse
): boolean {
  return thumbnail.fileId === mediaRecord.id && thumbnail.target === GRID_THUMBNAIL_TARGET;
}

function explicitMediaThumbnailState(
  value: string | null | undefined
): ThumbnailResponse["state"] | null {
  if (
    value === "pending" ||
    value === "queued" ||
    value === "ready" ||
    value === "failed" ||
    value === "skipped_small" ||
    value === "unavailable"
  ) {
    return value;
  }
  return null;
}

export function previewPlaceholderDataUrl(mediaRecord: MediaRecord): string | null {
  const bytes = mediaRecord.previewPlaceholder;
  if (!bytes || bytes.length === 0) {
    return null;
  }
  const mediaType = mediaRecord.previewPlaceholderFormat ?? "image/webp";
  return `data:${mediaType};base64,${bytesToBase64(bytes)}`;
}

function thumbnailRequestKey(mediaRecord: MediaRecord): string {
  // Dedup by content identity only, not priority (see requestThumbnailBlob): the
  // same record polled at "visible" then "ahead" must share one in-flight state
  // request, not fire two.
  return [mediaCacheEpoch, mediaContentSignature(mediaRecord), GRID_THUMBNAIL_TARGET].join(":");
}

function thumbnailStateSchedulerPriority(
  priority: ThumbnailRequestPriority
): ForegroundResourcePriority {
  return priority;
}

function originalPreviewRequestKey(mediaRecord: MediaRecord): string {
  return [mediaCacheEpoch, mediaPreviewContentSignature(mediaRecord), "original"].join(":");
}

function rememberOriginalPreviewBlob(
  mediaRecord: MediaRecord,
  mediaSignature: string,
  blob: Blob
): void {
  deleteOriginalPreviewCacheEntry(mediaRecord.id);
  const byteSize = blob.size;
  originalPreviewBlobCache.set(mediaRecord.id, {
    blob,
    byteSize,
    mediaSignature
  });
  originalPreviewBlobCacheBytes += byteSize;
  pruneOriginalPreviewCache();
}

function abortSharedRequests<T>(requests: Map<string, SharedRequest<T>>): void {
  for (const request of requests.values()) {
    request.controller.abort();
  }
  requests.clear();
}

function deleteOriginalPreviewCacheEntry(fileId: number): void {
  const cached = originalPreviewBlobCache.get(fileId);
  if (cached) {
    originalPreviewBlobCacheBytes = Math.max(0, originalPreviewBlobCacheBytes - cached.byteSize);
  }
  originalPreviewBlobCache.delete(fileId);
}

function pruneOriginalPreviewCache(): void {
  while (originalPreviewBlobCacheBytes > originalPreviewBlobCacheLimitBytes) {
    const firstKey = originalPreviewBlobCache.keys().next().value;
    if (firstKey === undefined) break;
    deleteOriginalPreviewCacheEntry(firstKey);
  }
}

function scheduleForegroundResourceRequest<T>(
  priority: ForegroundResourcePriority,
  run: (signal: AbortSignal) => Promise<T>,
  controller: AbortController
): Promise<T> {
  const signal = controller.signal;
  if (signal.aborted) {
    return Promise.reject(createAbortError());
  }

  return new Promise<T>((resolve, reject) => {
    const entry: QueuedForegroundResourceRequest = {
      sequence: foregroundResourceRequestSequence++,
      priority,
      signal,
      run: run as (signal: AbortSignal) => Promise<unknown>,
      resolve: resolve as (value: unknown) => void,
      reject,
      abort: () => undefined
    };
    entry.abort = () => {
      const queuedIndex = foregroundResourceRequestQueue.indexOf(entry);
      if (queuedIndex >= 0) {
        foregroundResourceRequestQueue.splice(queuedIndex, 1);
      }
      signal.removeEventListener("abort", entry.abort);
      reject(createAbortError());
    };

    signal.addEventListener("abort", entry.abort, { once: true });
    foregroundResourceRequestQueue.push(entry);
    if (isInteractiveForegroundResourceRequest(priority)) {
      pumpForegroundResourceRequests();
      return;
    }
    // A render may mount the rows above the viewport first. Rank the whole
    // group together so those neighbors cannot occupy the visible slots.
    if (!foregroundPumpScheduled) {
      foregroundPumpScheduled = true;
      queueMicrotask(() => {
        foregroundPumpScheduled = false;
        pumpForegroundResourceRequests();
      });
    }
  });
}

function pumpForegroundResourceRequests(): void {
  if (
    activeNonInteractiveForegroundResourceRequests() >= MAX_FOREGROUND_RESOURCE_REQUESTS &&
    activeInteractiveForegroundResourceRequests >= MAX_INTERACTIVE_FOREGROUND_RESOURCE_REQUESTS
  ) {
    return;
  }

  foregroundResourceRequestQueue.sort((left, right) => {
    const priorityDelta =
      thumbnailRequestPriorityRank(right.priority) - thumbnailRequestPriorityRank(left.priority);
    return priorityDelta === 0 ? left.sequence - right.sequence : priorityDelta;
  });

  while (foregroundResourceRequestQueue.length > 0) {
    const entryIndex = foregroundResourceRequestQueue.findIndex((candidate) =>
      canStartForegroundResourceRequest(candidate.priority)
    );
    if (entryIndex < 0) {
      return;
    }
    const entry = foregroundResourceRequestQueue.splice(entryIndex, 1)[0];
    if (!entry) {
      return;
    }
    if (entry.signal.aborted) {
      entry.signal.removeEventListener("abort", entry.abort);
      entry.reject(createAbortError());
      continue;
    }

    activeForegroundResourceRequests += 1;
    const isInteractiveRequest = isInteractiveForegroundResourceRequest(entry.priority);
    const isAheadRequest = isAheadForegroundResourceRequest(entry.priority);
    const isFallbackRequest = isFallbackForegroundResourceRequest(entry.priority);
    if (isInteractiveRequest) {
      activeInteractiveForegroundResourceRequests += 1;
    }
    if (isAheadRequest) {
      activeAheadForegroundResourceRequests += 1;
    }
    if (isFallbackRequest) {
      activeFallbackForegroundResourceRequests += 1;
    }
    entry
      .run(entry.signal)
      .then(entry.resolve, entry.reject)
      .finally(() => {
        entry.signal.removeEventListener("abort", entry.abort);
        activeForegroundResourceRequests = Math.max(0, activeForegroundResourceRequests - 1);
        if (isInteractiveRequest) {
          activeInteractiveForegroundResourceRequests = Math.max(
            0,
            activeInteractiveForegroundResourceRequests - 1
          );
        }
        if (isAheadRequest) {
          activeAheadForegroundResourceRequests = Math.max(
            0,
            activeAheadForegroundResourceRequests - 1
          );
        }
        if (isFallbackRequest) {
          activeFallbackForegroundResourceRequests = Math.max(
            0,
            activeFallbackForegroundResourceRequests - 1
          );
        }
        pumpForegroundResourceRequests();
      });
  }
}

function activeNonInteractiveForegroundResourceRequests(): number {
  return Math.max(0, activeForegroundResourceRequests - activeInteractiveForegroundResourceRequests);
}

function canStartForegroundResourceRequest(priority: ForegroundResourcePriority): boolean {
  if (isInteractiveForegroundResourceRequest(priority)) {
    return activeInteractiveForegroundResourceRequests < MAX_INTERACTIVE_FOREGROUND_RESOURCE_REQUESTS;
  }
  if (
    isAheadForegroundResourceRequest(priority) &&
    activeAheadForegroundResourceRequests >= MAX_AHEAD_FOREGROUND_RESOURCE_REQUESTS
  ) {
    return false;
  }
  if (
    isFallbackForegroundResourceRequest(priority) &&
    activeFallbackForegroundResourceRequests >= MAX_FALLBACK_FOREGROUND_RESOURCE_REQUESTS
  ) {
    return false;
  }
  return activeNonInteractiveForegroundResourceRequests() < MAX_FOREGROUND_RESOURCE_REQUESTS;
}

function isInteractiveForegroundResourceRequest(priority: ForegroundResourcePriority): boolean {
  return priority === "selected" || priority === "preview";
}

function isAheadForegroundResourceRequest(priority: ForegroundResourcePriority): boolean {
  return priority === "ahead" || priority === "background";
}

function isFallbackForegroundResourceRequest(priority: ForegroundResourcePriority): boolean {
  return priority === "fallback";
}

function thumbnailRequestPriorityRank(priority: ForegroundResourcePriority): number {
  switch (priority) {
    case "selected":
    case "preview":
      return 4;
    case "visible":
      return 3;
    case "fallback":
      return 2.5;
    case "ahead":
      return 2;
    case "background":
    default:
      return 1;
  }
}

const THUMBNAIL_BLOB_BATCH_LIMIT = 12;
type ThumbnailBlobBatch = {
  versions: Map<number, string>;
  signals: AbortSignal[];
  result: Promise<Map<number, Blob>>;
};
let pendingThumbnailBlobBatch: ThumbnailBlobBatch | undefined;

function createThumbnailBlobBatch(): ThumbnailBlobBatch {
  const versions = new Map<number, string>();
  const signals: AbortSignal[] = [];
  const result = Promise.resolve().then(async () => {
    if (pendingThumbnailBlobBatch?.versions === versions) pendingThumbnailBlobBatch = undefined;
    // These are the shared transport signals. A departing tile only releases
    // its own consumer. A library switch cancels the entire transport.
    const signal = AbortSignal.any(signals);
    if (versions.size === 1) {
      const [id, version] = [...versions][0];
      const blob = await thumbnailClient.getThumbnailBlob(id, GRID_THUMBNAIL_TARGET, {
        signal, version, requestPriority: "resource"
      });
      return new Map([[id, blob]]);
    }
    return thumbnailClient.getThumbnailBlobs(versions, GRID_THUMBNAIL_TARGET, {
      signal, requestPriority: "resource"
    });
  });
  return { versions, signals, result };
}

async function fetchThumbnailBlob(
  fileId: number,
  versionKey: string | number | null,
  signal: AbortSignal,
  coreRequestPriority: CoreRequestPriority,
  sessionOnly: boolean,
  allowBatch = true
): Promise<Blob> {
  if (sessionOnly && typeof versionKey === "string" && /^[a-f0-9]{64}$/.test(versionKey)) {
    return thumbnailClient.getThumbnailBlob(fileId, GRID_THUMBNAIL_TARGET, {
      requestPriority: coreRequestPriority, signal, version: versionKey, sessionOnly: true
    });
  }
  if (
    allowBatch &&
    coreRequestPriority === "resource" &&
    typeof versionKey === "string" &&
    /^[a-f0-9]{64}$/.test(versionKey)
  ) {
    let batch = pendingThumbnailBlobBatch;
    if (!batch || batch.versions.size >= THUMBNAIL_BLOB_BATCH_LIMIT || batch.versions.has(fileId)) {
      pendingThumbnailBlobBatch = batch = createThumbnailBlobBatch();
    }
    batch.versions.set(fileId, versionKey);
    batch.signals.push(signal);
    const blobs = await batch.result;
    if (signal.aborted) throw createAbortError();
    const blob = blobs.get(fileId);
    if (!blob) throw new CoreApiError(404, { message: "Thumbnail missing or stale" });
    return blob;
  }
  return thumbnailClient.getThumbnailBlob(fileId, GRID_THUMBNAIL_TARGET, {
    requestPriority: coreRequestPriority,
    signal,
    version: versionKey
  });
}

const THUMBNAIL_STATE_BATCH_LIMIT = 64;
type ThumbnailStateBatch = {
  ids: Set<number>;
  controller: AbortController;
  result: Promise<Map<number, ThumbnailResponse>>;
};
const pendingThumbnailBatches = new Map<ThumbnailRequestPriority, ThumbnailStateBatch>();

function createThumbnailBatch(priority: ThumbnailRequestPriority): ThumbnailStateBatch {
  const ids = new Set<number>();
  const controller = new AbortController();
  // One viewport reports its files synchronously. Schedule the entire group as
  // one resource so queued state checks leave slots free for visible blobs.
  const result = Promise.resolve().then(async () => {
    if (pendingThumbnailBatches.get(priority)?.controller === controller) {
      pendingThumbnailBatches.delete(priority);
    }
    const items = await scheduleForegroundResourceRequest(
      thumbnailStateSchedulerPriority(priority),
      async (signal) => {
        const fileIds = [...ids];
        if (fileIds.length === 1) {
          return [await thumbnailClient.getThumbnail(fileIds[0], GRID_THUMBNAIL_TARGET, priority, { signal })];
        }
        const batch = await thumbnailClient.getThumbnailStates(fileIds, GRID_THUMBNAIL_TARGET, priority, {
          signal,
          waitMs: priority === "visible" ? 200 : undefined
        });
        return batch.items;
      },
      controller
    );
    return new Map(items.map((item) => [item.fileId, item]));
  });
  const batch = { ids, controller, result };
  pendingThumbnailBatches.set(priority, batch);
  return batch;
}

async function fetchThumbnailState(
  mediaRecord: MediaRecord,
  priority: ThumbnailRequestPriority,
  signal: AbortSignal
): Promise<ThumbnailResponse> {
  const epoch = mediaCacheEpoch;
  const id = mediaRecord.id;
  const sequence = ++thumbnailStateSequence;
  const thumbnail = sessionOnlyThumbnails
    ? await loadSessionThumbnail(mediaRecord, priority, signal)
    : await readQueuedThumbnailState(id, priority, signal);
  if (signal.aborted || epoch !== mediaCacheEpoch) throw createAbortError();
  if (!thumbnail || !isLiveThumbnailResponseForMediaRecord(mediaRecord, thumbnail)) {
    throw new Error("Thumbnail state unavailable");
  }
  const mediaSignature = mediaContentSignature(mediaRecord);
  const cachedEntry = thumbnailResourceCache.get(id);
  if (cachedEntry && cachedEntry.sequence > sequence) throw createAbortError();
  const preferred = cachedEntry?.mediaSignature === mediaSignature
    ? pickPreferredThumbnailResponse(cachedEntry.thumbnail, thumbnail)
    : thumbnail;
  if (cachedEntry) thumbnailResourceCache.delete(id);
  thumbnailResourceCache.set(id, { sequence, mediaSignature, thumbnail: preferred });
  if (thumbnailResourceCache.size > MAX_CACHED_THUMBNAIL_STATES) {
    const oldest = thumbnailResourceCache.keys().next().value;
    if (oldest !== undefined) thumbnailResourceCache.delete(oldest);
  }
  return preferred;
}

// A state poll for an uncached file would enqueue a persistent thumbnail task.
// Publish readiness only once this renderer owns the versioned bytes.
async function loadSessionThumbnail(
  media: MediaRecord,
  priority: ThumbnailRequestPriority,
  signal: AbortSignal
): Promise<ThumbnailResponse> {
  const result: ThumbnailResponse = {
    fileId: media.id, target: GRID_THUMBNAIL_TARGET, state: "ready", updatedAt: null,
    shortSidePx: 320, outputFormat: "image/webp", width: null, height: null,
    byteSize: null, servedBy: null, asset: null, error: null
  };
  if (media.thumbnailState === "skipped_small") return { ...result, state: "skipped_small" };
  const key = thumbnailObjectUrlCacheKey(media.id, mediaThumbnailContentSignature(media), null);
  if (!readCachedThumbnailObjectUrl(key)) {
    try {
      const blob = await requestThumbnailBlob(media.id, null, {
        contentVersion: media.customThumbnailVersion ?? media.contentVersion, resourcePriority: priority, signal
      });
      if (signal.aborted || !adoptThumbnailObjectUrl(key, URL.createObjectURL(blob), blob.size)) {
        throw createAbortError();
      }
      result.byteSize = blob.size;
    } catch (cause) {
      if (!(cause instanceof CoreApiError && cause.status === 400)) throw cause;
      return { ...result, state: "failed", error: cause.message };
    }
  }
  result.updatedAt = Math.floor(Date.now() / 1000);
  return result;
}

async function readQueuedThumbnailState(
  id: number,
  priority: ThumbnailRequestPriority,
  signal: AbortSignal
): Promise<ThumbnailResponse | undefined> {
  let batch = pendingThumbnailBatches.get(priority);
  if (
    !batch || batch.controller.signal.aborted ||
    batch.ids.size >= THUMBNAIL_STATE_BATCH_LIMIT || batch.ids.has(id)
  ) {
    batch = createThumbnailBatch(priority);
  }
  batch.ids.add(id);
  const leave = () => {
    batch.ids.delete(id);
    if (!batch.ids.size) batch.controller.abort();
  };
  signal.addEventListener("abort", leave, { once: true });
  try {
    return (await batch.result).get(id);
  } finally {
    signal.removeEventListener("abort", leave);
  }
}

function fetchOriginalPreviewBlob(
  mediaRecord: MediaRecord,
  mediaSignature: string,
  requestEpoch: number,
  signal: AbortSignal | undefined,
  coreRequestPriority: CoreRequestPriority
): Promise<Blob> {
  return thumbnailClient
    .getPreviewBlob(mediaRecord.id, {
      requestPriority: coreRequestPriority,
      signal,
      version: mediaSignature
    })
    .then((blob) => {
      if (blob.size === 0) {
        throw new Error("Original preview unavailable: empty file");
      }
      if (requestEpoch === mediaCacheEpoch) {
        rememberOriginalPreviewBlob(mediaRecord, mediaSignature, blob);
      }
      return blob;
    })
    .catch((cause) => {
      if (requestEpoch === mediaCacheEpoch && isNotFoundMediaError(cause)) {
        markMediaSourceMissing(mediaRecord.id, null);
      }
      throw cause;
    });
}

function foregroundResourceCoreRequestPriority(
  priority: ForegroundResourcePriority
): CoreRequestPriority {
  switch (priority) {
    case "selected":
    case "preview":
      return "interactive";
    case "visible":
    case "ahead":
    case "fallback":
      return "resource";
    case "background":
    default:
      return "background";
  }
}

function withAbortSignal<T>(request: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return request;
  if (signal.aborted) return Promise.reject(createAbortError());

  return new Promise((resolve, reject) => {
    const abort = () => reject(createAbortError());
    signal.addEventListener("abort", abort, { once: true });
    request.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", abort);
    });
  });
}

// Release the transport when no tile needs this state or session decode.
// Persistent image transfers stay alive for scroll-back.
function withThumbnailStateConsumer(
  entry: SharedRequest<ThumbnailResponse>,
  signal?: AbortSignal
): Promise<ThumbnailResponse> {
  return withSharedAbortSignal(entry, signal, () => entry.controller.abort());
}

function withSharedAbortSignal<T>(
  entry: SharedRequest<T>,
  signal?: AbortSignal,
  onUnused?: () => void
): Promise<T> {
  if (!signal) {
    entry.hasUnabortableConsumer = true;
    return entry.request;
  }
  if (signal.aborted) return Promise.reject(createAbortError());

  entry.activeConsumers += 1;
  let released = false;

  return new Promise((resolve, reject) => {
    const release = () => {
      if (released) return;
      released = true;
      signal.removeEventListener("abort", abort);
      entry.activeConsumers = Math.max(0, entry.activeConsumers - 1);
    };
    const abort = () => {
      release();
      if (!entry.hasUnabortableConsumer && entry.activeConsumers === 0) onUnused?.();
      reject(createAbortError());
    };

    signal.addEventListener("abort", abort, { once: true });
    entry.request.then(
      (value) => {
        release();
        resolve(value);
      },
      (error) => {
        release();
        reject(error);
      }
    );
  });
}

function createAbortError(): Error {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function isAbortError(cause: unknown): boolean {
  return cause instanceof Error && cause.name === "AbortError";
}

export function mediaContentSignature(mediaRecord: MediaRecord): string {
  return createMediaContentSignature(mediaRecord);
}

export function mediaFileContentSignature(mediaRecord: MediaRecord): string {
  const signature = [mediaRecord.id, mediaRecord.mtime, mediaRecord.size].join(":");
  return mediaRecord.contentVersion ? `${signature}:${mediaRecord.contentVersion}` : signature;
}

export function mediaThumbnailContentSignature(mediaRecord: MediaRecord): string {
  const source = mediaFileContentSignature(mediaRecord);
  return mediaRecord.customThumbnailVersion ? `${source}:${mediaRecord.customThumbnailVersion}` : source;
}

export function mediaPreviewContentSignature(mediaRecord: MediaRecord): string {
  // Decoder output may change with capabilities even when source bytes do not.
  return mediaPreviewKind(mediaRecord) === "static-thumbnail"
    ? [mediaThumbnailContentSignature(mediaRecord), mediaRecord.presentation?.generation ?? "legacy"].join(":")
    : mediaFileContentSignature(mediaRecord);
}

function thumbnailStateRank(state: ThumbnailResponse["state"]): number {
  switch (state) {
    case "ready":
      return 4;
    case "failed":
      return 3;
    case "skipped_small":
    case "unavailable":
      return 2;
    case "queued":
      return 1;
    case "pending":
    default:
      return 0;
  }
}

function bytesToBase64(bytes: number[]): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    const chunk = bytes.slice(offset, offset + 8192);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}
