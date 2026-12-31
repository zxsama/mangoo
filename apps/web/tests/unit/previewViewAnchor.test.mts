import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, it } from "node:test";

register("./resolve-source-imports.mjs", import.meta.url);

const {
  PREVIEW_MIN_VISIBLE_EDGE_PX,
  capturePreviewViewAnchor,
  captureSpreadViewAnchor,
  clampPanForStage,
  resolvePreviewViewTransform,
  resolveSpreadViewTransform
} = await import("../../src/features/preview/previewViewAnchor.ts");

const {
  DEFAULT_PREVIEW_PREFERENCES,
  normalizePreviewPreferences
} = await import("../../src/features/preview/previewPreferences.ts");

function near(actual: number, expected: number, eps = 1e-6) {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `expected ${actual} to be within ${eps} of ${expected}`
  );
}

describe("previewViewAnchor relative position preservation", () => {
  const stage = { width: 1200, height: 800 };

  it("keeps corner pan with zero drift across identical aspect ratios at different resolutions", () => {
    const fitA = Math.min(stage.width / 1000, stage.height / 1000); // 0.8
    const scaleA = fitA * 2; // 1.6 -> rendered 1600x1600
    // Place the image's top-left corner at the viewport center.
    const panA = { x: 800, y: 800 };

    const anchor = capturePreviewViewAnchor({
      pan: panA,
      scale: scaleA,
      fitScale: fitA,
      effectiveWidth: 1000,
      effectiveHeight: 1000,
      stageWidth: stage.width,
      stageHeight: stage.height
    });
    assert.ok(anchor);

    const fitB = Math.min(stage.width / 2000, stage.height / 2000); // 0.4
    const resolvedB = resolvePreviewViewTransform({
      anchor,
      effectiveWidth: 2000,
      effectiveHeight: 2000,
      fitScale: fitB,
      minScale: 0.05,
      maxScale: 8,
      stageWidth: stage.width,
      stageHeight: stage.height
    });
    near(resolvedB.scale, 0.8);
    near(resolvedB.pan.x, 800);
    near(resolvedB.pan.y, 800);

    const fitC = Math.min(stage.width / 500, stage.height / 500); // 1.6
    const resolvedC = resolvePreviewViewTransform({
      anchor,
      effectiveWidth: 500,
      effectiveHeight: 500,
      fitScale: fitC,
      minScale: 0.05,
      maxScale: 8,
      stageWidth: stage.width,
      stageHeight: stage.height
    });
    near(resolvedC.scale, 3.2);
    near(resolvedC.pan.x, 800);
    near(resolvedC.pan.y, 800);
  });

  it("avoids cumulative drift when scrubbing across tiny icons, different aspects, and video stage heights", () => {
    const fit1 = Math.min(stage.width / 3000, stage.height / 2000);
    const scale1 = fit1 * 2.5;
    const pan1 = { x: -720, y: 490 };

    const anchor = capturePreviewViewAnchor({
      pan: pan1,
      scale: scale1,
      fitScale: fit1,
      effectiveWidth: 3000,
      effectiveHeight: 2000,
      stageWidth: stage.width,
      stageHeight: stage.height
    });
    assert.ok(anchor);

    // Tiny 16x16 icon saturates maxScale = 8.
    const tiny = resolvePreviewViewTransform({
      anchor,
      effectiveWidth: 16,
      effectiveHeight: 16,
      fitScale: 8,
      minScale: 0.05,
      maxScale: 8,
      stageWidth: stage.width,
      stageHeight: stage.height
    });
    assert.equal(tiny.scale, 8);

    // Video with 38px controls bar temporarily shrinks stage height.
    const videoStageH = stage.height - 38;
    const videoFit = Math.min(stage.width / 1920, videoStageH / 1080);
    const video = resolvePreviewViewTransform({
      anchor,
      effectiveWidth: 1920,
      effectiveHeight: 1080,
      fitScale: videoFit,
      minScale: 0.05,
      maxScale: 8,
      stageWidth: stage.width,
      stageHeight: videoStageH
    });
    assert.ok(video.scale > 0);

    // Returning to a 3000x2000 image restores the exact original scale and corner pan.
    const restored = resolvePreviewViewTransform({
      anchor,
      effectiveWidth: 3000,
      effectiveHeight: 2000,
      fitScale: fit1,
      minScale: 0.05,
      maxScale: 8,
      stageWidth: stage.width,
      stageHeight: stage.height
    });
    near(restored.scale, scale1);
    near(restored.pan.x, pan1.x);
    near(restored.pan.y, pan1.y);
  });

  it("keeps zoomed-out images tucked in a corner instead of snapping back to center", () => {
    const fitA = Math.min(stage.width / 1000, stage.height / 1000); // 0.8
    const scaleA = fitA * 0.5; // rendered 400x400
    const panA = { x: 380, y: 180 };

    const anchor = capturePreviewViewAnchor({
      pan: panA,
      scale: scaleA,
      fitScale: fitA,
      effectiveWidth: 1000,
      effectiveHeight: 1000,
      stageWidth: stage.width,
      stageHeight: stage.height
    });
    assert.ok(anchor);

    const fitB = Math.min(stage.width / 1600, stage.height / 900); // 0.75
    const resolvedB = resolvePreviewViewTransform({
      anchor,
      effectiveWidth: 1600,
      effectiveHeight: 900,
      fitScale: fitB,
      minScale: 0.05,
      maxScale: 8,
      stageWidth: stage.width,
      stageHeight: stage.height
    });
    near(resolvedB.pan.x, 380);
    near(resolvedB.pan.y, 180);
  });

  it("prevents media from vanishing completely off-screen while allowing corners inside viewport", () => {
    const cornerAtCenter = clampPanForStage({ x: 800, y: 800 }, 1600, 1600, 1200, 800);
    near(cornerAtCenter.x, 800);
    near(cornerAtCenter.y, 800);

    const farOffscreen = clampPanForStage({ x: 99999, y: -99999 }, 1600, 1600, 1200, 800);
    // Left edge of media (pan.x - 800) must remain at least PREVIEW_MIN_VISIBLE_EDGE_PX inside stage right (+600).
    near(farOffscreen.x, (1600 + 1200) / 2 - PREVIEW_MIN_VISIBLE_EDGE_PX);
    near(farOffscreen.y, -((1600 + 800) / 2 - PREVIEW_MIN_VISIBLE_EDGE_PX));
  });

  it("preserves double-page spread zoom and pan across 2-page to 1-page cover transitions", () => {
    const anchor = captureSpreadViewAnchor({
      pan: { x: 520, y: -310 },
      zoom: 2,
      spreadWidth: 1000,
      spreadHeight: 700,
      stageWidth: stage.width,
      stageHeight: stage.height
    });
    assert.ok(anchor);

    const singleCover = resolveSpreadViewTransform({
      anchor,
      spreadWidth: 500,
      spreadHeight: 700,
      stageWidth: stage.width,
      stageHeight: stage.height,
      minZoom: 0.25,
      maxZoom: 8
    });
    near(singleCover.zoom, 2);
    near(singleCover.pan.y, -310);

    const backToSpread = resolveSpreadViewTransform({
      anchor,
      spreadWidth: 1000,
      spreadHeight: 700,
      stageWidth: stage.width,
      stageHeight: stage.height,
      minZoom: 0.25,
      maxZoom: 8
    });
    near(backToSpread.zoom, 2);
    near(backToSpread.pan.x, 520);
    near(backToSpread.pan.y, -310);
  });
});

describe("previewPreservePosition preference", () => {
  it("defaults to disabled (fit-to-screen) and survives older stored blobs without the key", () => {
    assert.equal(DEFAULT_PREVIEW_PREFERENCES.previewPreservePosition, false);
    assert.equal(
      normalizePreviewPreferences({ previewBufferLimitMb: 900 }).previewPreservePosition,
      false
    );
  });

  it("round-trips explicit true/false and falls back on non-boolean values", () => {
    assert.equal(
      normalizePreviewPreferences({ previewPreservePosition: true }).previewPreservePosition,
      true
    );
    assert.equal(
      normalizePreviewPreferences({ previewPreservePosition: false }).previewPreservePosition,
      false
    );
    assert.equal(
      normalizePreviewPreferences({ previewPreservePosition: "no" as never }).previewPreservePosition,
      false
    );
  });
});
