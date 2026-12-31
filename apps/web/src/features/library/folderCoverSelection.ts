import type { MediaRecord } from "@mangoo/core-client";

function isAppleDoubleName(name: string): boolean {
  return name.startsWith("._");
}

function isUsableCoverThumbnailState(state: MediaRecord["thumbnailState"]): boolean {
  return state !== "failed" && state !== "unavailable";
}

export function coverCandidateRank(item: MediaRecord): number {
  const appleDouble = isAppleDoubleName(item.name);
  const usable = isUsableCoverThumbnailState(item.thumbnailState);
  if (!appleDouble && item.kind === "image" && item.thumbnailState === "ready") return 0;
  if (!appleDouble && item.kind === "image" && usable) return 1;
  if (!appleDouble && item.kind === "video" && item.thumbnailState === "ready") return 2;
  if (!appleDouble && item.kind === "video" && usable) return 3;
  if (!appleDouble && item.thumbnailState === "ready") return 4;
  if (!appleDouble && usable) return 5;
  if (!appleDouble) return 6;
  return 7;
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
