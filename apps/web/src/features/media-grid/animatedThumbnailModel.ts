import type { MediaRecord } from "@mangoo/core-client";

const ALWAYS_ANIMATED_EXTENSIONS = new Set(["gif", "apng"]);
const PROBE_ANIMATED_EXTENSIONS = new Set(["webp", "avif"]);

export const MAX_ANIMATED_THUMBNAIL_BYTES = 32 * 1024 * 1024;
export const MAX_PROBED_ANIMATED_THUMBNAIL_BYTES = 12 * 1024 * 1024;
const MAX_ANIMATED_PROBE_CACHE_ENTRIES = 4096;

const animatedProbeCache = new Map<string, boolean>();

function isOriginalImageMedia(item: MediaRecord): boolean {
  if (item.presentation) return item.presentation.previewKind === "original-image";
  return item.kind === "image";
}

function animatedProbeCacheKey(item: MediaRecord): string {
  const signature = [item.id, item.mtime, item.size].join(":");
  return item.contentVersion ? `${signature}:${item.contentVersion}` : signature;
}

export function normalizeAnimatedThumbnailExtension(ext?: string | null): string {
  if (!ext) return "";
  return ext.replace(/^\./, "").toLowerCase();
}

export function isAnimatedThumbnailCandidate(item: MediaRecord): boolean {
  if (!isOriginalImageMedia(item)) return false;
  if (item.size <= 0 || item.customThumbnailVersion) return false;
  const ext = normalizeAnimatedThumbnailExtension(item.ext);
  if (ALWAYS_ANIMATED_EXTENSIONS.has(ext)) {
    return item.size <= MAX_ANIMATED_THUMBNAIL_BYTES;
  }
  if (PROBE_ANIMATED_EXTENSIONS.has(ext)) {
    return item.size <= MAX_PROBED_ANIMATED_THUMBNAIL_BYTES;
  }
  return false;
}

export function readCachedAnimatedProbe(item: MediaRecord): boolean | undefined {
  const key = animatedProbeCacheKey(item);
  const hit = animatedProbeCache.get(key);
  if (hit !== undefined) {
    animatedProbeCache.delete(key);
    animatedProbeCache.set(key, hit);
  }
  return hit;
}

export function rememberAnimatedProbe(item: MediaRecord, animated: boolean): void {
  const key = animatedProbeCacheKey(item);
  animatedProbeCache.delete(key);
  animatedProbeCache.set(key, animated);
  if (animatedProbeCache.size > MAX_ANIMATED_PROBE_CACHE_ENTRIES) {
    const oldest = animatedProbeCache.keys().next().value;
    if (oldest !== undefined) animatedProbeCache.delete(oldest);
  }
}

export function clearAnimatedProbeCache(): void {
  animatedProbeCache.clear();
}

function matchesAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) >>> 0) |
    (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) |
    bytes[offset + 3]
  ) >>> 0;
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset] |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    ((bytes[offset + 3] << 24) >>> 0)
  ) >>> 0;
}

export function detectAnimatedImageBytes(bytes: Uint8Array, ext?: string | null): boolean {
  const normalized = normalizeAnimatedThumbnailExtension(ext);
  if (normalized === "gif") {
    return matchesAscii(bytes, 0, "GIF8");
  }
  if (normalized === "webp") {
    if (bytes.length < 21 || !matchesAscii(bytes, 0, "RIFF") || !matchesAscii(bytes, 8, "WEBP")) {
      return false;
    }
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      if (matchesAscii(bytes, offset, "VP8X")) {
        return offset + 8 < bytes.length && (bytes[offset + 8] & 0x02) !== 0;
      }
      if (matchesAscii(bytes, offset, "ANIM")) {
        return true;
      }
      const chunkSize = readUint32LE(bytes, offset + 4);
      const step = 8 + chunkSize + (chunkSize & 1);
      if (step <= 8 || offset + step > bytes.length) break;
      offset += step;
    }
    return false;
  }
  if (normalized === "apng" || normalized === "png") {
    if (
      bytes.length < 16 ||
      bytes[0] !== 0x89 ||
      bytes[1] !== 0x50 ||
      bytes[2] !== 0x4e ||
      bytes[3] !== 0x47 ||
      bytes[4] !== 0x0d ||
      bytes[5] !== 0x0a ||
      bytes[6] !== 0x1a ||
      bytes[7] !== 0x0a
    ) {
      return false;
    }
    let offset = 8;
    while (offset + 8 <= bytes.length) {
      const length = readUint32BE(bytes, offset);
      if (matchesAscii(bytes, offset + 4, "acTL")) return true;
      if (matchesAscii(bytes, offset + 4, "IDAT")) return false;
      const step = 12 + length;
      if (step < 12 || offset + step > bytes.length) break;
      offset += step;
    }
    return false;
  }
  if (normalized === "avif") {
    if (bytes.length < 16 || !matchesAscii(bytes, 4, "ftyp")) return false;
    const boxSize = Math.min(bytes.length, readUint32BE(bytes, 0) || bytes.length);
    if (matchesAscii(bytes, 8, "avis")) return true;
    for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
      if (matchesAscii(bytes, offset, "avis")) return true;
    }
    return false;
  }
  return false;
}

export async function isAnimatedImageBlob(blob: Blob, ext?: string | null): Promise<boolean> {
  const normalized = normalizeAnimatedThumbnailExtension(ext);
  const sliceBytes = normalized === "apng" || normalized === "png" ? 65536 : 256;
  const headerBuffer = await blob.slice(0, Math.min(blob.size, sliceBytes)).arrayBuffer();
  return detectAnimatedImageBytes(new Uint8Array(headerBuffer), normalized);
}
