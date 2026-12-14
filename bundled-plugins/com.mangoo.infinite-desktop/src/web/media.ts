import type { MediaRecord } from "@mangoo/core-client";

interface Dimensions {
  kind: "image" | "video";
  width?: number;
  height?: number;
}
export type LibraryMedia = Dimensions & { libraryUuid: string; id: number; localId?: never };
export type LocalMedia = Dimensions & { localId: string; libraryUuid?: never; id?: never };
export type MediaRef = LibraryMedia | LocalMedia;

export interface MediaItem { name: string; media: MediaRef }

function dimension(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 1e9;
}

export function validMedia(value: unknown): value is MediaRef {
  if (!value || typeof value !== "object") return false;
  const ref = value as Partial<MediaRef>;
  if (ref.kind !== "image" && ref.kind !== "video") return false;
  if ((ref.width !== undefined || ref.height !== undefined) && (!dimension(ref.width) || !dimension(ref.height))) return false;
  if (ref.localId !== undefined) return typeof ref.localId === "string" && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(ref.localId)
    && ref.id === undefined && ref.libraryUuid === undefined;
  return typeof ref.libraryUuid === "string" && ref.libraryUuid.trim().length > 0 && ref.libraryUuid.length <= 256
    && typeof ref.id === "number" && Number.isSafeInteger(ref.id) && ref.id > 0;
}

export function acceptsMedia(record: MediaRecord): record is MediaRecord & { kind: "image" | "video" } {
  return record.kind === "image" || record.kind === "video";
}

export function mediaItem(libraryUuid: string, record: MediaRecord): MediaItem | null {
  if (!acceptsMedia(record)) return null;
  const { id, kind, name, width, height } = record;
  const media: MediaRef = { libraryUuid, id, kind };
  if (dimension(width) && dimension(height)) Object.assign(media, { width, height });
  return validMedia(media) ? { name, media } : null;
}
