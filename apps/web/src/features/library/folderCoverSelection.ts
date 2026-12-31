import type { MediaRecord } from "@mangoo/core-client";

const IMAGE_LIKE_EXTENSIONS = new Set([
  "avif",
  "bmp",
  "cur",
  "dds",
  "dng",
  "exr",
  "gif",
  "hdr",
  "heic",
  "heif",
  "ico",
  "jpeg",
  "jpg",
  "jxl",
  "png",
  "psb",
  "psd",
  "raw",
  "svg",
  "tga",
  "tif",
  "tiff",
  "webp"
]);

function isAppleDoubleName(name: string): boolean {
  return name.startsWith("._");
}

function isUsableCoverThumbnailState(state: MediaRecord["thumbnailState"]): boolean {
  return state !== "failed" && state !== "unavailable";
}

function normalizedExtension(item: MediaRecord): string {
  const raw = (item.ext || "").trim().toLowerCase().replace(/^\.+/, "");
  if (raw) {
    return raw;
  }
  const dot = item.name.lastIndexOf(".");
  return dot >= 0 ? item.name.slice(dot + 1).toLowerCase() : "";
}

export function isImageLikeCoverCandidate(item: MediaRecord): boolean {
  if (isAppleDoubleName(item.name)) {
    return false;
  }
  if (item.kind === "image") {
    return true;
  }
  return IMAGE_LIKE_EXTENSIONS.has(normalizedExtension(item));
}

export function coverCandidateRank(item: MediaRecord): number {
  const appleDouble = isAppleDoubleName(item.name);
  const usable = isUsableCoverThumbnailState(item.thumbnailState);
  if (!appleDouble && item.kind === "image" && item.thumbnailState === "ready") return 0;
  if (!appleDouble && item.kind === "image" && usable) return 1;
  if (!appleDouble && isImageLikeCoverCandidate(item) && item.thumbnailState === "ready") return 2;
  if (!appleDouble && isImageLikeCoverCandidate(item) && usable) return 3;
  if (!appleDouble && item.kind === "video" && item.thumbnailState === "ready") return 4;
  if (!appleDouble && item.kind === "video" && usable) return 5;
  if (!appleDouble && item.thumbnailState === "ready") return 6;
  if (!appleDouble && usable) return 7;
  if (!appleDouble) return 8;
  return 9;
}

export function isUsableImageCoverCandidate(item: MediaRecord): boolean {
  return coverCandidateRank(item) <= 3;
}

export function rankFolderCoverCandidates(
  items: readonly MediaRecord[],
  maxCount = 4
): MediaRecord[] {
  if (items.length === 0 || maxCount <= 0) {
    return [];
  }
  const seen = new Set<number>();
  const indexed: Array<{ item: MediaRecord; rank: number; index: number }> = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (seen.has(item.id)) {
      continue;
    }
    seen.add(item.id);
    indexed.push({ item, rank: coverCandidateRank(item), index });
  }
  indexed.sort((left, right) => left.rank - right.rank || left.index - right.index);
  return indexed.slice(0, maxCount).map((entry) => entry.item);
}

export function pickBestFolderCoverMedia(items: readonly MediaRecord[]): MediaRecord | null {
  if (items.length === 0) {
    return null;
  }
  let best = items[0];
  let bestRank = coverCandidateRank(best);
  if (bestRank === 0) {
    return best;
  }
  for (let index = 1; index < items.length; index += 1) {
    const candidate = items[index];
    const rank = coverCandidateRank(candidate);
    if (rank < bestRank) {
      best = candidate;
      bestRank = rank;
      if (bestRank === 0) {
        return best;
      }
    }
  }
  return best;
}
