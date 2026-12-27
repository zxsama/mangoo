import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { MediaRecord } from "@mangoo/core-client";
import {
  clearAnimatedProbeCache,
  detectAnimatedImageBytes,
  isAnimatedThumbnailCandidate,
  MAX_ANIMATED_THUMBNAIL_BYTES,
  MAX_PROBED_ANIMATED_THUMBNAIL_BYTES,
  readCachedAnimatedProbe,
  rememberAnimatedProbe
} from "../../src/features/media-grid/animatedThumbnailModel.ts";

function makeMedia(overrides: Partial<MediaRecord> = {}): MediaRecord {
  return {
    id: 1,
    rootId: 1,
    name: "sample.gif",
    kind: "image",
    ext: "gif",
    mime: "image/gif",
    size: 4096,
    mtime: 1_700_000_000_000,
    width: 320,
    height: 240,
    durationMs: null,
    favorite: false,
    rating: 0,
    note: "",
    annotationUrl: "",
    tags: [],
    folderId: null,
    relPath: "sample.gif",
    thumbnailState: "ready",
    customThumbnailVersion: null,
    ...overrides
  } as MediaRecord;
}

function asciiBytes(text: string): number[] {
  return [...text].map((ch) => ch.charCodeAt(0));
}

describe("animatedThumbnailModel", () => {
  test("filters animated candidates by extension, size limit, and custom cover", () => {
    assert.equal(isAnimatedThumbnailCandidate(makeMedia({ ext: ".GIF", mime: "image/gif" })), true);
    assert.equal(isAnimatedThumbnailCandidate(makeMedia({ ext: "apng", mime: "image/apng" })), true);
    assert.equal(isAnimatedThumbnailCandidate(makeMedia({ ext: "webp", mime: "image/webp" })), true);
    assert.equal(isAnimatedThumbnailCandidate(makeMedia({ ext: "avif", mime: "image/avif" })), true);

    assert.equal(isAnimatedThumbnailCandidate(makeMedia({ ext: "jpg", mime: "image/jpeg" })), false);
    assert.equal(isAnimatedThumbnailCandidate(makeMedia({ kind: "video", ext: "mp4", mime: "video/mp4" })), false);
    assert.equal(isAnimatedThumbnailCandidate(makeMedia({ ext: "gif", size: 0 })), false);
    assert.equal(
      isAnimatedThumbnailCandidate(makeMedia({ ext: "gif", customThumbnailVersion: "v1" })),
      false
    );
    assert.equal(
      isAnimatedThumbnailCandidate(
        makeMedia({ ext: "gif", size: MAX_ANIMATED_THUMBNAIL_BYTES + 1 })
      ),
      false
    );
    assert.equal(
      isAnimatedThumbnailCandidate(
        makeMedia({ ext: "webp", mime: "image/webp", size: MAX_PROBED_ANIMATED_THUMBNAIL_BYTES + 1 })
      ),
      false
    );
  });

  test("sniffs GIF, APNG, WebP, and AVIF animation headers accurately", () => {
    assert.equal(detectAnimatedImageBytes(new Uint8Array(asciiBytes("GIF89a......")), "gif"), true);
    assert.equal(detectAnimatedImageBytes(new Uint8Array(asciiBytes("PNG89a......")), "gif"), false);

    // WebP with VP8X chunk (4-byte chunk size = 10, followed by flags byte with bit 1 = 0x02).
    const animatedWebp = new Uint8Array([
      ...asciiBytes("RIFF"),
      0x20, 0x00, 0x00, 0x00,
      ...asciiBytes("WEBP"),
      ...asciiBytes("VP8X"),
      0x0a, 0x00, 0x00, 0x00,
      0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00
    ]);
    const staticWebp = new Uint8Array([
      ...asciiBytes("RIFF"),
      0x20, 0x00, 0x00, 0x00,
      ...asciiBytes("WEBP"),
      ...asciiBytes("VP8X"),
      0x0a, 0x00, 0x00, 0x00,
      0x10, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00
    ]);
    assert.equal(detectAnimatedImageBytes(animatedWebp, "webp"), true);
    assert.equal(detectAnimatedImageBytes(staticWebp, "webp"), false);

    // APNG (acTL before IDAT) vs static PNG (IDAT only).
    const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    const ihdrChunk = [0, 0, 0, 0, ...asciiBytes("IHDR"), 0, 0, 0, 0];
    const actlChunk = [0, 0, 0, 0, ...asciiBytes("acTL"), 0, 0, 0, 0];
    const idatChunk = [0, 0, 0, 0, ...asciiBytes("IDAT"), 0, 0, 0, 0];
    assert.equal(
      detectAnimatedImageBytes(new Uint8Array([...pngSig, ...ihdrChunk, ...actlChunk, ...idatChunk]), "apng"),
      true
    );
    assert.equal(
      detectAnimatedImageBytes(new Uint8Array([...pngSig, ...ihdrChunk, ...idatChunk]), "apng"),
      false
    );

    // AVIF sequence brand "avis" vs still "avif".
    const animatedAvif = new Uint8Array([
      0, 0, 0, 24,
      ...asciiBytes("ftyp"),
      ...asciiBytes("avif"),
      0, 0, 0, 0,
      ...asciiBytes("mif1"),
      ...asciiBytes("avis")
    ]);
    const staticAvif = new Uint8Array([
      0, 0, 0, 20,
      ...asciiBytes("ftyp"),
      ...asciiBytes("avif"),
      0, 0, 0, 0,
      ...asciiBytes("mif1")
    ]);
    assert.equal(detectAnimatedImageBytes(animatedAvif, "avif"), true);
    assert.equal(detectAnimatedImageBytes(staticAvif, "avif"), false);
  });

  test("caches probe outcomes keyed by media file content signature", () => {
    clearAnimatedProbeCache();
    const item = makeMedia({ id: 42, ext: "webp", mime: "image/webp", size: 8192 });
    assert.equal(readCachedAnimatedProbe(item), undefined);
    rememberAnimatedProbe(item, true);
    assert.equal(readCachedAnimatedProbe(item), true);
    const updatedItem = makeMedia({ id: 42, ext: "webp", mime: "image/webp", size: 9999 });
    assert.equal(readCachedAnimatedProbe(updatedItem), undefined);
    clearAnimatedProbeCache();
    assert.equal(readCachedAnimatedProbe(item), undefined);
  });
});
