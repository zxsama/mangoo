// A budget-bounded LRU of DECODED preview frames.
//
// This is the accelerator behind instant prev/next: a pooled frame paints with
// a synchronous `drawImage`, while an unpooled one costs a full-resolution
// decode (measured: 337ms for a 16384px image, 323ms for 10032px).
//
// Pure on purpose — no DOM, no Core client — so `node --test` can drive the
// whole eviction/lifecycle contract with plain objects. `ImageBitmap`
// structurally satisfies `PoolableBitmap`.

/** Anything with pixels and an explicit release. A real `ImageBitmap` fits. */
export type PoolableBitmap = {
  readonly width: number;
  readonly height: number;
  close(): void;
};

/**
 * Closed/detached ImageBitmaps report zero dimensions in the browser.
 * Guarding against zero-sized bitmaps prevents Canvas2D/WebGL InvalidStateError crashes.
 */
export function isDetachedBitmap(bitmap: PoolableBitmap | null | undefined): boolean {
  return !bitmap || !Number.isFinite(bitmap.width) || !Number.isFinite(bitmap.height) || bitmap.width <= 0 || bitmap.height <= 0;
}

// Bitmaps are RGBA8 in GPU/CPU memory regardless of how well the source file
// compressed. This is the ONLY correct unit for this budget: the sibling
// `originalPreviewBlobCache` counts compressed bytes, and a 3 MB JPEG is 130 MB
// decoded.
const BYTES_PER_DECODED_PIXEL = 4;

// Share of the user's "预览缓冲区" budget that goes to decoded frames rather
// than to the compressed-byte cache. Decoded frames are what actually make
// navigation instant; the byte cache is only their staging buffer, and Core
// re-serves those bytes cheaply from the OS cache.
export const PREVIEW_BITMAP_POOL_BUDGET_RATIO = 0.75;

/**
 * Cache key. The epoch comes from `mediaCacheEpochToken()` so a library switch
 * can never serve the previous library's frame for a reused file id — the same
 * "串图" guard the thumbnail caches already use. The tier is part of the key
 * because a media item legitimately has both a `preview_2048` frame and a
 * sharper `original` one. When supplied, `contentSignature` isolates edited
 * versions of the same file id so newly saved pixels never hit a stale bitmap.
 */
export function previewBitmapKey(
  epoch: number,
  mediaId: number,
  tier: string,
  contentSignature?: string | null
): string {
  return contentSignature
    ? `${epoch}:${mediaId}:${tier}:${contentSignature}`
    : `${epoch}:${mediaId}:${tier}`;
}

export function isPreviewBitmapKeyForMedia(key: string, mediaId: number): boolean {
  const firstColon = key.indexOf(":");
  if (firstColon < 0) {
    return false;
  }
  const secondColon = key.indexOf(":", firstColon + 1);
  if (secondColon < 0) {
    return false;
  }
  return key.slice(firstColon + 1, secondColon) === String(mediaId);
}

/** Non-finite (NaN/Infinity) dimensions are treated as 0, never propagated. */
function finiteNonNegative(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

export function decodedBitmapBytes(bitmap: PoolableBitmap): number {
  return (
    finiteNonNegative(bitmap.width) * finiteNonNegative(bitmap.height) * BYTES_PER_DECODED_PIXEL
  );
}

type PoolEntry = {
  bitmap: PoolableBitmap;
  bytes: number;
};

/** Non-finite (NaN/Infinity) budgets are treated as 0, never propagated. */
function sanitizeBudgetBytes(budgetBytes: number): number {
  return Number.isFinite(budgetBytes) ? Math.max(0, Math.floor(budgetBytes)) : 0;
}

export class PreviewBitmapPool {
  // Insertion order IS recency order: JS Map preserves it, and re-inserting
  // moves a key to the end. Same technique the thumbnail object-URL cache uses.
  private readonly entries = new Map<string, PoolEntry>();
  private readonly pinnedCounts = new Map<string, number>();
  private budgetBytes: number;
  private currentBytes = 0;
  private singlePinnedKey: string | null = null;

  constructor(budgetBytes: number) {
    this.budgetBytes = sanitizeBudgetBytes(budgetBytes);
  }

  get size(): number {
    return this.entries.size;
  }

  get sizeBytes(): number {
    return this.currentBytes;
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  configure(budgetBytes: number): void {
    this.budgetBytes = sanitizeBudgetBytes(budgetBytes);
    this.evictUntilWithinBudget();
  }

  /** Marks the frame currently painted on a single-slot canvas so it is never evicted. */
  pin(key: string | null): void {
    if (this.singlePinnedKey === key) {
      return;
    }
    const previous = this.singlePinnedKey;
    this.singlePinnedKey = key;
    if (key !== null) {
      this.pinKey(key);
    }
    if (previous !== null) {
      this.unpinKey(previous);
    }
  }

  /** Ref-counted pin for multi-page preview stages (Manga Scroll, Double-Page). */
  pinKey(key: string): void {
    this.pinnedCounts.set(key, (this.pinnedCounts.get(key) ?? 0) + 1);
  }

  unpinKey(key: string): void {
    const count = this.pinnedCounts.get(key);
    if (!count) {
      return;
    }
    if (count <= 1) {
      this.pinnedCounts.delete(key);
    } else {
      this.pinnedCounts.set(key, count - 1);
    }
  }

  isPinned(key: string): boolean {
    return (this.pinnedCounts.get(key) ?? 0) > 0;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  /** Read + recency touch. Use this on the paint path. */
  get(key: string): PoolableBitmap | null {
    const entry = this.entries.get(key);
    if (!entry) {
      return null;
    }
    if (isDetachedBitmap(entry.bitmap)) {
      this.entries.delete(key);
      this.currentBytes = Math.max(0, this.currentBytes - entry.bytes);
      this.pinnedCounts.delete(key);
      if (key === this.singlePinnedKey) {
        this.singlePinnedKey = null;
      }
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.bitmap;
  }

  /** Read WITHOUT touching recency. Use this for "is it warm?" probes. */
  peek(key: string): PoolableBitmap | null {
    const entry = this.entries.get(key);
    if (!entry || isDetachedBitmap(entry.bitmap)) {
      return null;
    }
    return entry.bitmap;
  }

  set(key: string, bitmap: PoolableBitmap): PoolableBitmap {
    const existing = this.entries.get(key);
    if (existing && existing.bitmap === bitmap) {
      // Re-setting the exact same object under its own key must be a no-op:
      // `delete()` below would close() the bitmap the caller is still holding
      // and then store the now-closed object under the same key.
      return existing.bitmap;
    }
    if (existing && this.isPinned(key) && !isDetachedBitmap(existing.bitmap)) {
      // Never close an actively pinned bitmap that a mounted canvas holds.
      // Touch recency, discard the redundant incoming decode, and return the live entry.
      this.entries.delete(key);
      this.entries.set(key, existing);
      bitmap.close();
      return existing.bitmap;
    }
    this.delete(key);
    const bytes = decodedBitmapBytes(bitmap);
    this.entries.set(key, { bitmap, bytes });
    this.currentBytes += bytes;
    // Protect the entry just admitted — it is what the caller is about to
    // paint/hold, so the eviction sweep must never be allowed to close it.
    this.evictUntilWithinBudget(key);
    return bitmap;
  }

  delete(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) {
      return;
    }
    this.entries.delete(key);
    this.currentBytes -= entry.bytes;
    this.pinnedCounts.delete(key);
    if (key === this.singlePinnedKey) {
      this.singlePinnedKey = null;
    }
    entry.bitmap.close();
  }

  /** Closes and evicts every pooled frame belonging to `mediaId`. */
  deleteByMediaId(mediaId: number): string[] {
    const evictedKeys: string[] = [];
    for (const key of [...this.entries.keys()]) {
      if (isPreviewBitmapKeyForMedia(key, mediaId)) {
        this.delete(key);
        evictedKeys.push(key);
      }
    }
    return evictedKeys;
  }

  /** Releases every frame, pinned included. This is the library-switch path. */
  clear(): void {
    for (const entry of this.entries.values()) {
      entry.bitmap.close();
    }
    this.entries.clear();
    this.pinnedCounts.clear();
    this.currentBytes = 0;
    this.singlePinnedKey = null;
  }

  private evictUntilWithinBudget(protectedKey: string | null = null): void {
    for (const key of [...this.entries.keys()]) {
      if (this.currentBytes <= this.budgetBytes) {
        return;
      }
      if (this.isPinned(key) || key === protectedKey) {
        continue;
      }
      this.delete(key);
    }
  }
}

export const previewBitmapPool = new PreviewBitmapPool(0);

type PreviewBitmapInvalidationListener = (mediaId: number, evictedKeys: string[]) => void;
const previewBitmapInvalidationListeners = new Set<PreviewBitmapInvalidationListener>();

export function registerPreviewBitmapInvalidationListener(
  listener: PreviewBitmapInvalidationListener
): () => void {
  previewBitmapInvalidationListeners.add(listener);
  return () => {
    previewBitmapInvalidationListeners.delete(listener);
  };
}

export function invalidatePreviewBitmapsForMedia(mediaId: number): void {
  const evictedKeys = previewBitmapPool.deleteByMediaId(mediaId);
  for (const listener of [...previewBitmapInvalidationListeners]) {
    try {
      listener(mediaId, evictedKeys);
    } catch {
      // Keep running remaining invalidation listeners.
    }
  }
}
