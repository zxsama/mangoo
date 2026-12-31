import { CoreApiError } from "@mangoo/core-client";

const MAX_MISSING_MEDIA_CACHE = 512;
const DEFAULT_MISSING_MEDIA_TTL_MS = 60_000;

export function isNotFoundMediaError(cause: unknown): boolean {
  return cause instanceof CoreApiError && (cause.status === 404 || cause.status === 410);
}

export function createMissingMediaCache(
  maxEntries = MAX_MISSING_MEDIA_CACHE,
  defaultTtlMs = DEFAULT_MISSING_MEDIA_TTL_MS
) {
  const entries = new Map<string, number>();

  const buildKey = (
    epoch: number,
    mediaId: number,
    contentSignature?: string | null
  ): string => `${epoch}:${mediaId}:${contentSignature ?? "*"}`;

  return {
    isKnownMissing(
      epoch: number,
      mediaId: number,
      contentSignature?: string | null,
      now = Date.now()
    ): boolean {
      const specificKey = buildKey(epoch, mediaId, contentSignature);
      const specificExpiresAt = entries.get(specificKey);
      if (specificExpiresAt !== undefined) {
        if (specificExpiresAt > now) {
          return true;
        }
        entries.delete(specificKey);
      }
      if (contentSignature != null) {
        const wildcardKey = buildKey(epoch, mediaId, null);
        const wildcardExpiresAt = entries.get(wildcardKey);
        if (wildcardExpiresAt !== undefined) {
          if (wildcardExpiresAt > now) {
            return true;
          }
          entries.delete(wildcardKey);
        }
      }
      return false;
    },

    markMissing(
      epoch: number,
      mediaId: number,
      contentSignature?: string | null,
      ttlMs = defaultTtlMs,
      now = Date.now()
    ): void {
      const key = buildKey(epoch, mediaId, contentSignature);
      entries.delete(key);
      entries.set(key, now + Math.max(0, ttlMs));
      while (entries.size > maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }
    },

    invalidateMediaId(mediaId: number): void {
      const segment = `:${mediaId}:`;
      for (const key of [...entries.keys()]) {
        if (key.includes(segment)) {
          entries.delete(key);
        }
      }
    },

    clear(): void {
      entries.clear();
    },

    size(): number {
      return entries.size;
    }
  };
}
