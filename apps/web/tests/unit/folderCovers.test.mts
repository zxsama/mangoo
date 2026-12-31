import { strict as assert } from "node:assert";
import { register } from "node:module";
import { describe, test } from "node:test";

import type { MediaRecord } from "@mangoo/core-client";

import {
  isImageLikeCoverCandidate,
  pickBestFolderCoverMedia,
  rankFolderCoverCandidates
} from "../../src/features/library/folderCoverSelection.ts";

register("./resolve-source-imports.mjs", import.meta.url);
(globalThis as typeof globalThis & { window: Record<string, unknown> }).window = {
  mangooDesktop: { coreUrl: "http://127.0.0.1:47321/api" }
};
const { FOLDER_COVER_CONCURRENT_FETCH_LIMIT } = await import(
  "../../src/features/library/useFolderCovers.ts"
);

function makeMedia(overrides: Partial<MediaRecord> & { id: number; name: string }): MediaRecord {
  return {
    id: overrides.id,
    rootId: 1,
    folderId: 10,
    relativePath: overrides.name,
    name: overrides.name,
    ext: overrides.ext ?? "png",
    kind: overrides.kind ?? "image",
    size: overrides.size ?? 1024,
    mtimeMs: overrides.mtimeMs ?? 1,
    width: overrides.width ?? 100,
    height: overrides.height ?? 100,
    durationMs: null,
    thumbnailState: overrides.thumbnailState ?? "pending",
    thumbnailUpdatedAt: null,
    contentVersion: "1:1024",
    customThumbnailVersion: null,
    rating: null,
    favorite: false,
    note: null,
    tags: [],
    ...overrides
  } as MediaRecord;
}

describe("pickBestFolderCoverMedia", () => {
  test("returns null for empty candidate lists", () => {
    assert.equal(pickBestFolderCoverMedia([]), null);
  });

  test("prefers ready images over pending images, videos, and non-media", () => {
    const doc = makeMedia({ id: 1, name: "00_readme.txt", ext: "txt", kind: "other", thumbnailState: "unavailable" });
    const pendingImg = makeMedia({ id: 2, name: "01_pending.png", kind: "image", thumbnailState: "pending" });
    const readyVideo = makeMedia({ id: 3, name: "02_clip.mp4", ext: "mp4", kind: "video", thumbnailState: "ready" });
    const readyImg = makeMedia({ id: 4, name: "03_ready.jpg", ext: "jpg", kind: "image", thumbnailState: "ready" });
    assert.equal(pickBestFolderCoverMedia([doc, pendingImg, readyVideo, readyImg])?.id, 4);
  });

  test("skips macOS AppleDouble ._ files and failed/unavailable thumbnails when a usable image exists", () => {
    const appleDouble = makeMedia({ id: 1, name: "._00_cover.png", kind: "image", thumbnailState: "ready" });
    const failedImg = makeMedia({ id: 2, name: "01_broken.psd", ext: "psd", kind: "image", thumbnailState: "failed" });
    const unavailImg = makeMedia({ id: 3, name: "02_skip.raw", ext: "raw", kind: "image", thumbnailState: "unavailable" });
    const usableImg = makeMedia({ id: 4, name: "03_valid.webp", ext: "webp", kind: "image", thumbnailState: "queued" });
    assert.equal(pickBestFolderCoverMedia([appleDouble, failedImg, unavailImg, usableImg])?.id, 4);
  });

  test("prefers usable videos over broken images and non-media files", () => {
    const failedImg = makeMedia({ id: 1, name: "00_bad.png", kind: "image", thumbnailState: "failed" });
    const doc = makeMedia({ id: 2, name: "01_doc.pdf", ext: "pdf", kind: "other", thumbnailState: "pending" });
    const pendingVideo = makeMedia({ id: 3, name: "02_anim.mp4", ext: "mp4", kind: "video", thumbnailState: "pending" });
    const readyVideo = makeMedia({ id: 4, name: "03_anim.mp4", ext: "mp4", kind: "video", thumbnailState: "ready" });
    assert.equal(pickBestFolderCoverMedia([failedImg, doc, pendingVideo, readyVideo])?.id, 4);
    assert.equal(pickBestFolderCoverMedia([failedImg, doc, pendingVideo])?.id, 3);
  });

  test("falls back gracefully when only non-media or AppleDouble items exist", () => {
    const appleDouble = makeMedia({ id: 1, name: "._meta.txt", ext: "txt", kind: "other", thumbnailState: "failed" });
    const nonMedia = makeMedia({ id: 2, name: "scene.fbx", ext: "fbx", kind: "other", thumbnailState: "unavailable" });
    assert.equal(pickBestFolderCoverMedia([appleDouble, nonMedia])?.id, 2);
    assert.equal(pickBestFolderCoverMedia([appleDouble])?.id, 1);
  });

  test("prefers non-media files with ready embedded thumbnails over pending or unavailable non-media", () => {
    const unavailableDoc = makeMedia({ id: 1, name: "00_notes.txt", ext: ".txt", kind: null, thumbnailState: "unavailable" });
    const pendingContainer = makeMedia({ id: 2, name: "01_scene.max", ext: ".max", kind: null, thumbnailState: "pending" });
    const readyRdc = makeMedia({ id: 3, name: "02_capture.rdc", ext: ".rdc", kind: null, thumbnailState: "ready" });
    const pendingVideo = makeMedia({ id: 4, name: "03_clip.mp4", ext: ".mp4", kind: "video", thumbnailState: "pending" });
    assert.equal(pickBestFolderCoverMedia([unavailableDoc, pendingContainer, readyRdc])?.id, 3);
    assert.equal(pickBestFolderCoverMedia([unavailableDoc, pendingContainer])?.id, 2);
    assert.equal(pickBestFolderCoverMedia([unavailableDoc, readyRdc, pendingVideo])?.id, 4);
  });

  test("prefers image-like files (.svg/.ico) over videos and non-media and ranks multiple candidates", () => {
    const doc = makeMedia({ id: 1, name: "00_readme.txt", ext: "txt", kind: "other", thumbnailState: "unavailable" });
    const video = makeMedia({ id: 2, name: "01_clip.mp4", ext: "mp4", kind: "video", thumbnailState: "ready" });
    const svg = makeMedia({ id: 3, name: "02_logo.svg", ext: "svg", kind: "other", thumbnailState: "ready" });
    const img1 = makeMedia({ id: 4, name: "03_a.png", ext: "png", kind: "image", thumbnailState: "pending" });
    const img2 = makeMedia({ id: 5, name: "04_b.jpg", ext: "jpg", kind: "image", thumbnailState: "ready" });
    assert.equal(isImageLikeCoverCandidate(svg), true);
    assert.equal(isImageLikeCoverCandidate(video), false);
    assert.equal(pickBestFolderCoverMedia([doc, video, svg])?.id, 3);
    assert.deepEqual(
      rankFolderCoverCandidates([doc, video, svg, img1, img2], 4).map((item) => item.id),
      [5, 4, 3, 2]
    );
  });

  test("caps concurrent folder cover fetches at <= 3 so interactive HTTP/1.1 slots stay free", () => {
    assert.equal(FOLDER_COVER_CONCURRENT_FETCH_LIMIT, 3);
  });
});
