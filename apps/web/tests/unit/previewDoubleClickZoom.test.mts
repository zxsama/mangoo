import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  resolveDoubleClickZoomTarget,
  resolvePostMeasureDoubleClickUpgrade
} from "../../src/features/preview/previewDoubleClickZoom.ts";

describe("previewDoubleClickZoom", () => {
  it("zooms meaningfully even while natural dimensions are still unknown (loading)", () => {
    const result = resolveDoubleClickZoomTarget({
      currentMode: "fit-long-edge",
      currentScale: 1,
      fitScale: null,
      naturalWidth: null,
      naturalHeight: null
    });
    assert.equal(result.mode, "actual");
    assert.equal(result.scale, 2);
    assert.equal(result.needsNaturalUpgrade, true);
  });

  it("zooms to 1:1 actual size for large known images where 1.0 exceeds fit scale", () => {
    const result = resolveDoubleClickZoomTarget({
      currentMode: "fit-long-edge",
      currentScale: 0.4,
      fitScale: 0.4,
      naturalWidth: 4000,
      naturalHeight: 3000
    });
    assert.equal(result.mode, "actual");
    assert.equal(result.scale, 1);
    assert.equal(result.needsNaturalUpgrade, false);
  });

  it("never produces a 1 -> 1 no-op on small images where fit scale is already >= 1", () => {
    const result = resolveDoubleClickZoomTarget({
      currentMode: "fit-long-edge",
      currentScale: 1.2,
      fitScale: 1.2,
      naturalWidth: 600,
      naturalHeight: 400
    });
    assert.equal(result.mode, "actual");
    assert.equal(result.scale, 2.4);
    assert.equal(result.needsNaturalUpgrade, false);
  });

  it("toggles cleanly back to fit-long-edge when already in actual mode", () => {
    const result = resolveDoubleClickZoomTarget({
      currentMode: "actual",
      currentScale: 2,
      fitScale: 0.5,
      naturalWidth: 2000,
      naturalHeight: 1500
    });
    assert.equal(result.mode, "fit-long-edge");
    assert.equal(result.scale, 0.5);
    assert.equal(result.needsNaturalUpgrade, false);
  });

  it("upgrades loading-phase double-click zoom cleanly once natural dimensions arrive", () => {
    const large = resolvePostMeasureDoubleClickUpgrade({
      fitScale: 0.35,
      naturalWidth: 3840,
      naturalHeight: 2160
    });
    assert.equal(large.scale, 1);

    const small = resolvePostMeasureDoubleClickUpgrade({
      fitScale: 1.5,
      naturalWidth: 400,
      naturalHeight: 300
    });
    assert.equal(small.scale, 3);
  });
});
