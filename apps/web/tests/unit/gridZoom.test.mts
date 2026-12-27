import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ZOOM_GESTURE_LOCK_MS,
  ZOOM_GESTURE_POINTER_DRIFT_PX,
  resolveZoomFlipTransform,
  shouldReuseZoomGestureAnchor,
  type ZoomGestureAnchor
} from "../../src/features/media-grid/gridZoom.ts";

describe("grid zoom gesture stability", () => {
  test("reuses locked anchor within continuous wheel burst when pointer stays near", () => {
    const locked: ZoomGestureAnchor = {
      folder: false,
      index: 42,
      ratio: 0.4,
      y: 280,
      clientX: 400,
      clientY: 320,
      expiresAt: 1000 + ZOOM_GESTURE_LOCK_MS
    };

    assert.equal(
      shouldReuseZoomGestureAnchor(locked, 418, 332, 1000 + ZOOM_GESTURE_LOCK_MS - 50),
      true
    );
    assert.equal(
      shouldReuseZoomGestureAnchor(locked, 418, 332, 1000 + ZOOM_GESTURE_LOCK_MS + 1),
      false
    );
    assert.equal(
      shouldReuseZoomGestureAnchor(
        locked,
        400 + ZOOM_GESTURE_POINTER_DRIFT_PX + 8,
        320,
        1120
      ),
      false
    );
    assert.equal(shouldReuseZoomGestureAnchor(null, 400, 320, 1120), false);
  });

  test("computes bounded FLIP transform and marks cross-row jumps as softened", () => {
    const viewport = { width: 1000, height: 700 };
    const near = resolveZoomFlipTransform(
      { left: 100, top: 200, width: 180, height: 220 },
      { left: 120, top: 210, width: 200, height: 240 },
      viewport
    );
    assert.equal(near.softFade, false);
    assert.equal(near.dx, -20);
    assert.equal(near.dy, -10);
    assert.ok(Math.abs(near.sx - 0.9) < 0.001);
    assert.ok(Math.abs(near.sy - 220 / 240) < 0.001);

    const wrapped = resolveZoomFlipTransform(
      { left: 820, top: 100, width: 160, height: 180 },
      { left: 20, top: 460, width: 220, height: 240 },
      viewport
    );
    assert.equal(wrapped.softFade, true);
    assert.ok(Math.abs(wrapped.dx) <= 96);
    assert.ok(Math.abs(wrapped.dy) <= 72);
  });
});
