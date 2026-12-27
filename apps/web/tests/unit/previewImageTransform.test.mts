import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, it } from "node:test";

import type { MediaRecord } from "@mangoo/core-client";

register("./resolve-source-imports.mjs", import.meta.url);
(globalThis as typeof globalThis & { window: Record<string, unknown> }).window = {
  mangooDesktop: { coreUrl: "http://127.0.0.1:47321/api" }
};

const {
  canSaveTransformedImageFile,
  effectiveTransformedSize,
  flipPreviewImageHorizontal,
  flipPreviewImageVertical,
  IDENTITY_PREVIEW_IMAGE_TRANSFORM,
  isPreviewImageTransformIdentity,
  isQuarterTurnRotated,
  rotatePreviewImageLeft,
  rotatePreviewImageRight
} = await import("../../src/features/preview/previewImageTransform.ts");

const {
  invalidatePreviewBitmapsForMedia,
  previewBitmapKey,
  previewBitmapPool
} = await import("../../src/features/preview/previewBitmapPool.ts");

const {
  configurePreviewBitmapBudget,
  requestPreviewBitmap
} = await import("../../src/features/preview/previewBitmapSource.ts");

const {
  captureOriginalFallbackObjectUrlToken,
  createOriginalFallbackObjectUrl,
  invalidateMediaResourceCaches,
  mediaFileContentSignature,
  mediaPreviewContentSignature,
  originalPreviewBlobCache,
  readCachedOriginalFallbackObjectUrl,
  readCachedThumbnailObjectUrl,
  rememberThumbnailObjectUrl,
  resetMediaCachesForLibrarySwitch,
  thumbnailObjectUrlCacheKey,
  thumbnailResourceCache
} = await import("../../src/core/mediaResources.ts");

type PixelGrid = number[][];
type ScreenOp = "rotR" | "rotL" | "flipH" | "flipV";

const INITIAL_GRID_2X3: PixelGrid = [
  [1, 2],
  [3, 4],
  [5, 6]
];

function gridRotateCW(grid: PixelGrid): PixelGrid {
  const height = grid.length;
  const width = grid[0].length;
  const out: PixelGrid = Array.from({ length: width }, () => Array<number>(height).fill(0));
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      out[x][height - 1 - y] = grid[y][x];
    }
  }
  return out;
}

function gridRotateCCW(grid: PixelGrid): PixelGrid {
  return gridRotateCW(gridRotateCW(gridRotateCW(grid)));
}

function gridFlipH(grid: PixelGrid): PixelGrid {
  return grid.map((row) => [...row].reverse());
}

function gridFlipV(grid: PixelGrid): PixelGrid {
  return [...grid].reverse().map((row) => [...row]);
}

function applyScreenOpToGrid(grid: PixelGrid, op: ScreenOp): PixelGrid {
  switch (op) {
    case "rotR":
      return gridRotateCW(grid);
    case "rotL":
      return gridRotateCCW(grid);
    case "flipH":
      return gridFlipH(grid);
    case "flipV":
      return gridFlipV(grid);
  }
}

function applyScreenOpToTransform(
  transform: typeof IDENTITY_PREVIEW_IMAGE_TRANSFORM,
  op: ScreenOp
) {
  switch (op) {
    case "rotR":
      return rotatePreviewImageRight(transform);
    case "rotL":
      return rotatePreviewImageLeft(transform);
    case "flipH":
      return flipPreviewImageHorizontal(transform);
    case "flipV":
      return flipPreviewImageVertical(transform);
  }
}

/** Core Rust canonical order: CW rotation first, then screen-space flipH, then flipV. */
function applyCoreCanonicalTransform(
  grid: PixelGrid,
  transform: typeof IDENTITY_PREVIEW_IMAGE_TRANSFORM
): PixelGrid {
  let result = grid.map((row) => [...row]);
  const quarterTurns = transform.rotation / 90;
  for (let i = 0; i < quarterTurns; i += 1) {
    result = gridRotateCW(result);
  }
  if (transform.flipHorizontal) {
    result = gridFlipH(result);
  }
  if (transform.flipVertical) {
    result = gridFlipV(result);
  }
  return result;
}

/** CSS stage transform: scale(flipX, flipY) * rotate(visualRotationDeg deg) around image center. */
function applyCssMatrixTransform(
  grid: PixelGrid,
  transform: typeof IDENTITY_PREVIEW_IMAGE_TRANSFORM
): PixelGrid {
  const srcH = grid.length;
  const srcW = grid[0].length;
  const { width: dstW, height: dstH } = effectiveTransformedSize(srcW, srcH, transform.rotation);
  const out: PixelGrid = Array.from({ length: dstH }, () => Array<number>(dstW).fill(0));
  const rad = (transform.visualRotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const sx = transform.flipHorizontal ? -1 : 1;
  const sy = transform.flipVertical ? -1 : 1;

  for (let y = 0; y < srcH; y += 1) {
    for (let x = 0; x < srcW; x += 1) {
      const cx = x + 0.5 - srcW / 2;
      const cy = y + 0.5 - srcH / 2;
      const rx = cx * cos - cy * sin;
      const ry = cx * sin + cy * cos;
      const fx = rx * sx;
      const fy = ry * sy;
      const dstX = Math.round(fx + dstW / 2 - 0.5);
      const dstY = Math.round(fy + dstH / 2 - 0.5);
      out[dstY][dstX] = grid[y][x];
    }
  }
  return out;
}

function gridsEqual(a: PixelGrid, b: PixelGrid): boolean {
  if (a.length !== b.length) return false;
  for (let y = 0; y < a.length; y += 1) {
    if (a[y].length !== b[y].length) return false;
    for (let x = 0; x < a[y].length; x += 1) {
      if (a[y][x] !== b[y][x]) return false;
    }
  }
  return true;
}

function makeMedia(overrides: Partial<MediaRecord> = {}): MediaRecord {
  return {
    id: 42,
    rootId: 1,
    folderId: 2,
    name: "sample.jpg",
    ext: "jpg",
    size: 2048,
    mtime: 1000,
    kind: "image",
    width: 2000,
    height: 1000,
    contentVersion: "v1",
    ...overrides
  };
}

describe("D4 preview image transform algebra", () => {
  it("matches Core canonical order and CSS matrix pixel-for-pixel across all 1..4-step sequences", () => {
    const ops: ScreenOp[] = ["rotR", "rotL", "flipH", "flipV"];

    function walk(
      depth: number,
      maxDepth: number,
      grid: PixelGrid,
      transform: typeof IDENTITY_PREVIEW_IMAGE_TRANSFORM,
      history: ScreenOp[]
    ) {
      if (depth > 0) {
        const coreGrid = applyCoreCanonicalTransform(INITIAL_GRID_2X3, transform);
        const cssGrid = applyCssMatrixTransform(INITIAL_GRID_2X3, transform);
        assert.deepEqual(
          coreGrid,
          grid,
          `Core canonical mismatch for [${history.join(", ")}] -> ${JSON.stringify(transform)}`
        );
        assert.deepEqual(
          cssGrid,
          grid,
          `CSS matrix mismatch for [${history.join(", ")}] -> ${JSON.stringify(transform)}`
        );
        assert.equal(
          ((transform.visualRotationDeg % 360) + 360) % 360,
          transform.rotation,
          `visualRotationDeg must stay congruent mod 360 for [${history.join(", ")}]`
        );
        assert.equal(
          isPreviewImageTransformIdentity(transform),
          gridsEqual(grid, INITIAL_GRID_2X3),
          `identity check mismatch for [${history.join(", ")}] -> ${JSON.stringify(transform)}`
        );
      }
      if (depth >= maxDepth) return;
      for (const op of ops) {
        walk(
          depth + 1,
          maxDepth,
          applyScreenOpToGrid(grid, op),
          applyScreenOpToTransform(transform, op),
          [...history, op]
        );
      }
    }

    walk(0, 4, INITIAL_GRID_2X3, IDENTITY_PREVIEW_IMAGE_TRANSFORM, []);
  });

  it("preserves exact parity across a long mixed 12-operation sequence", () => {
    const chain: ScreenOp[] = [
      "flipH",
      "rotR",
      "rotR",
      "flipV",
      "rotL",
      "flipH",
      "rotR",
      "rotR",
      "rotR",
      "flipV",
      "rotL",
      "flipH"
    ];
    let grid = INITIAL_GRID_2X3;
    let transform = IDENTITY_PREVIEW_IMAGE_TRANSFORM;
    for (const op of chain) {
      grid = applyScreenOpToGrid(grid, op);
      transform = applyScreenOpToTransform(transform, op);
    }
    assert.deepEqual(applyCoreCanonicalTransform(INITIAL_GRID_2X3, transform), grid);
    assert.deepEqual(applyCssMatrixTransform(INITIAL_GRID_2X3, transform), grid);
  });

  it("detects both canonical identities (0° + no flips, and 180° + flipH + flipV)", () => {
    assert.equal(isPreviewImageTransformIdentity(IDENTITY_PREVIEW_IMAGE_TRANSFORM), true);
    assert.equal(
      isPreviewImageTransformIdentity({
        rotation: 0,
        flipHorizontal: false,
        flipVertical: false,
        visualRotationDeg: 720
      }),
      true
    );
    assert.equal(
      isPreviewImageTransformIdentity({
        rotation: 180,
        flipHorizontal: true,
        flipVertical: true,
        visualRotationDeg: 180
      }),
      true
    );

    let composed = flipPreviewImageHorizontal(IDENTITY_PREVIEW_IMAGE_TRANSFORM);
    composed = flipPreviewImageVertical(composed);
    composed = rotatePreviewImageRight(composed);
    composed = rotatePreviewImageRight(composed);
    assert.equal(composed.rotation, 180);
    assert.equal(composed.flipHorizontal, true);
    assert.equal(composed.flipVertical, true);
    assert.equal(isPreviewImageTransformIdentity(composed), true);

    for (const rotation of [0, 90, 180, 270] as const) {
      for (const flipHorizontal of [false, true]) {
        for (const flipVertical of [false, true]) {
          const expected =
            (rotation === 0 && !flipHorizontal && !flipVertical) ||
            (rotation === 180 && flipHorizontal && flipVertical);
          assert.equal(
            isPreviewImageTransformIdentity({
              rotation,
              flipHorizontal,
              flipVertical,
              visualRotationDeg: rotation
            }),
            expected
          );
        }
      }
    }
  });

  it("keeps visualRotationDeg strictly monotonic during repeated rotations in both reflection parities", () => {
    let t = IDENTITY_PREVIEW_IMAGE_TRANSFORM;
    const unreflectedRight: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      t = rotatePreviewImageRight(t);
      unreflectedRight.push(t.visualRotationDeg);
    }
    assert.deepEqual(unreflectedRight, [90, 180, 270, 360, 450]);

    t = IDENTITY_PREVIEW_IMAGE_TRANSFORM;
    const unreflectedLeft: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      t = rotatePreviewImageLeft(t);
      unreflectedLeft.push(t.visualRotationDeg);
    }
    assert.deepEqual(unreflectedLeft, [-90, -180, -270, -360]);

    // Odd reflection reverses internal rotate() angle so screen rotation stays CW/CCW.
    t = flipPreviewImageHorizontal(IDENTITY_PREVIEW_IMAGE_TRANSFORM);
    const reflectedRight: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      t = rotatePreviewImageRight(t);
      reflectedRight.push(t.visualRotationDeg);
    }
    assert.deepEqual(reflectedRight, [-90, -180, -270, -360]);
    const back = rotatePreviewImageLeft(t);
    assert.equal(back.visualRotationDeg, -270);
    assert.equal(back.rotation, 90);

    // Even reflection (both flips) restores standard +90 deg step for CW rotation.
    t = flipPreviewImageVertical(flipPreviewImageHorizontal(IDENTITY_PREVIEW_IMAGE_TRANSFORM));
    t = rotatePreviewImageRight(t);
    assert.equal(t.visualRotationDeg, 90);
    assert.equal(t.rotation, 90);
  });

  it("swaps effective dimensions only on quarter-turn rotations", () => {
    assert.equal(isQuarterTurnRotated(0), false);
    assert.equal(isQuarterTurnRotated(90), true);
    assert.equal(isQuarterTurnRotated(180), false);
    assert.equal(isQuarterTurnRotated(270), true);

    assert.deepEqual(effectiveTransformedSize(2000, 1000, 0), { width: 2000, height: 1000 });
    assert.deepEqual(effectiveTransformedSize(2000, 1000, 90), { width: 1000, height: 2000 });
    assert.deepEqual(effectiveTransformedSize(2000, 1000, 180), { width: 2000, height: 1000 });
    assert.deepEqual(effectiveTransformedSize(2000, 1000, 270), { width: 1000, height: 2000 });
  });

  it("gates save eligibility by media kind and supported image extensions", () => {
    for (const name of [
      "a.jpg",
      "a.JPEG",
      "a.png",
      "a.WebP",
      "a.bmp",
      "a.GIF",
      "a.tif",
      "multi.dot.TIFF"
    ]) {
      assert.deepEqual(canSaveTransformedImageFile({ kind: "image", name }), { savable: true });
    }

    for (const name of ["a.avif", "a.heic", "a.svg", "a.psd", "a.jxl", "noext", ".jpg"]) {
      const result = canSaveTransformedImageFile({ kind: "image", name });
      assert.equal(result.savable, false, `${name} should not be savable`);
      assert.ok(result.reason && result.reason.length > 0);
    }

    assert.equal(canSaveTransformedImageFile({ kind: "video", name: "clip.jpg" }).savable, false);
    assert.equal(canSaveTransformedImageFile({ kind: null, name: "clip.png" }).savable, false);
    assert.equal(canSaveTransformedImageFile(null).savable, false);
  });
});

describe("post-save bitmap and resource cache invalidation", () => {
  it("isolates bitmap keys by contentSignature and closes only the invalidated media entries", () => {
    const keyV1 = previewBitmapKey(0, 4, "preview_2048", "4:100:200:v1");
    const keyV2 = previewBitmapKey(0, 4, "preview_2048", "4:101:200:v2");
    const otherKey = previewBitmapKey(0, 42, "preview_2048", "42:100:200:v1");
    assert.notEqual(keyV1, keyV2);

    const makeFakeBitmap = () => {
      const bmp = { width: 100, height: 100, closed: false, close() { bmp.closed = true; } };
      return bmp;
    };

    previewBitmapPool.clear();
    configurePreviewBitmapBudget(64 * 1024 * 1024);
    const bmp4 = makeFakeBitmap();
    const bmp42 = makeFakeBitmap();
    previewBitmapPool.set(keyV1, bmp4);
    previewBitmapPool.pinKey(keyV1);
    previewBitmapPool.set(otherKey, bmp42);

    invalidatePreviewBitmapsForMedia(4);

    assert.equal(bmp4.closed, true);
    assert.equal(previewBitmapPool.has(keyV1), false);
    assert.equal(bmp42.closed, false);
    assert.equal(previewBitmapPool.has(otherKey), true);
    previewBitmapPool.clear();
  });

  it("refetches fresh decoded frames when contentVersion changes instead of hitting stale bitmaps", async () => {
    const originalFetch = globalThis.fetch;
    const originalCreateImageBitmap = globalThis.createImageBitmap;
    const fetchedUrls: string[] = [];
    let decodedVersion = 0;
    globalThis.fetch = (async (input: Request | string | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      fetchedUrls.push(url);
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "x-mangoo-preview-tier": "preview_2048" }
      });
    }) as typeof fetch;
    globalThis.createImageBitmap = (async () => {
      decodedVersion += 1;
      const width = decodedVersion === 1 ? 2000 : 1000;
      const height = decodedVersion === 1 ? 1000 : 2000;
      return { width, height, close() {} } as unknown as ImageBitmap;
    }) as typeof createImageBitmap;

    try {
      resetMediaCachesForLibrarySwitch();
      configurePreviewBitmapBudget(64 * 1024 * 1024);
      const before = makeMedia({ id: 701, contentVersion: "before-save" });
      const after = makeMedia({ id: 701, contentVersion: "after-save", width: 1000, height: 2000 });

      const first = await requestPreviewBitmap(before, { viewportLongPx: 2048 });
      assert.equal(first.bitmap.width, 2000);
      assert.equal(fetchedUrls.length, 1);

      const second = await requestPreviewBitmap(after, { viewportLongPx: 2048 });
      assert.equal(second.bitmap.width, 1000);
      assert.equal(fetchedUrls.length, 2);
      assert.notEqual(fetchedUrls[0], fetchedUrls[1]);
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.createImageBitmap = originalCreateImageBitmap;
      resetMediaCachesForLibrarySwitch();
    }
  });

  it("evicts thumbnail, preview blob, and fallback caches for only the targeted fileId", () => {
    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const revoked: string[] = [];
    let nextUrl = 1;
    URL.createObjectURL = (() => `blob:test-${nextUrl++}`) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((url: string) => {
      revoked.push(url);
    }) as typeof URL.revokeObjectURL;

    try {
      resetMediaCachesForLibrarySwitch();
      const target = makeMedia({ id: 7 });
      const sibling = makeMedia({ id: 70 });

      const targetThumbKey = thumbnailObjectUrlCacheKey(7, mediaFileContentSignature(target), null);
      const siblingThumbKey = thumbnailObjectUrlCacheKey(70, mediaFileContentSignature(sibling), null);
      rememberThumbnailObjectUrl(targetThumbKey, "blob:thumb-7", 128);
      rememberThumbnailObjectUrl(siblingThumbKey, "blob:thumb-70", 128);

      const targetFallbackToken = captureOriginalFallbackObjectUrlToken(target);
      const siblingFallbackToken = captureOriginalFallbackObjectUrlToken(sibling);
      const targetFallbackUrl = createOriginalFallbackObjectUrl(targetFallbackToken, new Blob(["a"]));
      const siblingFallbackUrl = createOriginalFallbackObjectUrl(siblingFallbackToken, new Blob(["b"]));

      originalPreviewBlobCache.set(7, {
        mediaSignature: mediaPreviewContentSignature(target),
        blob: new Blob(["target"]),
        byteSize: 6
      });
      originalPreviewBlobCache.set(70, {
        mediaSignature: mediaPreviewContentSignature(sibling),
        blob: new Blob(["sibling"]),
        byteSize: 7
      });
      thumbnailResourceCache.set(7, {
        sequence: 1,
        mediaSignature: "sig-7",
        thumbnail: {
          fileId: 7,
          target: "grid_320",
          state: "ready",
          updatedAt: 1,
          shortSidePx: 320,
          outputFormat: "image/webp",
          width: 320,
          height: 160,
          byteSize: 100,
          servedBy: "db_blob",
          asset: null,
          error: null
        }
      });
      thumbnailResourceCache.set(70, {
        sequence: 2,
        mediaSignature: "sig-70",
        thumbnail: {
          fileId: 70,
          target: "grid_320",
          state: "ready",
          updatedAt: 1,
          shortSidePx: 320,
          outputFormat: "image/webp",
          width: 320,
          height: 160,
          byteSize: 100,
          servedBy: "db_blob",
          asset: null,
          error: null
        }
      });

      invalidateMediaResourceCaches(7);

      assert.equal(readCachedThumbnailObjectUrl(targetThumbKey), null);
      assert.equal(readCachedThumbnailObjectUrl(siblingThumbKey), "blob:thumb-70");
      assert.equal(readCachedOriginalFallbackObjectUrl(targetFallbackToken), null);
      assert.equal(readCachedOriginalFallbackObjectUrl(siblingFallbackToken), siblingFallbackUrl);
      assert.equal(originalPreviewBlobCache.has(7), false);
      assert.equal(originalPreviewBlobCache.has(70), true);
      assert.equal(thumbnailResourceCache.has(7), false);
      assert.equal(thumbnailResourceCache.has(70), true);
      assert.deepEqual(revoked.sort(), [targetFallbackUrl, "blob:thumb-7"].sort());
    } finally {
      resetMediaCachesForLibrarySwitch();
      URL.createObjectURL = originalCreateObjectUrl;
      URL.revokeObjectURL = originalRevokeObjectUrl;
    }
  });
});
