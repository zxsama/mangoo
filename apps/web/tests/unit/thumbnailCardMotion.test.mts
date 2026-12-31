import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import {
  clampUnit,
  computeCardTiltPose,
  computeNeighborSqueezeOffset,
  LAUNCH_PARTING_MAX_PUSH_PX,
  LAUNCH_PARTING_PUSH_SCALE,
  LAUNCH_PARTING_REACH_SCALE,
  LAUNCH_PARTING_SHRINK_SCALE,
  LAUNCH_PARTING_STRENGTH,
  sampleContinuousImpulse
} from "../../src/features/media-grid/thumbnailCardMotion.ts";
import { computePreviewEnterTargetRect } from "../../src/features/preview/previewEnterAnimation.ts";
import {
  computeCoverMorphPose,
  PREVIEW_EXIT_SHRINK_EASING
} from "../../src/features/preview/previewExitAnimation.ts";

describe("thumbnail card motion math", () => {
  test("clampUnit bounds arbitrary and non-finite inputs to [-1, 1]", () => {
    assert.equal(clampUnit(0), 0);
    assert.equal(clampUnit(2.5), 1);
    assert.equal(clampUnit(-4), -1);
    assert.equal(clampUnit(Number.NaN), 0);
    assert.equal(clampUnit(Number.POSITIVE_INFINITY), 0);
  });

  test("computeCardTiltPose stays centered at rest and tilts symmetrically toward pointer corners", () => {
    const center = computeCardTiltPose(0, 0, 1);
    assert.equal(center.rotateX, 0);
    assert.equal(center.rotateY, 0);
    assert.equal(center.sheenX, 50);
    assert.equal(center.sheenY, 50);

    const topRight = computeCardTiltPose(1, -1, 1);
    const bottomLeft = computeCardTiltPose(-1, 1, 1);
    assert.ok(topRight.rotateY > 0);
    assert.ok(topRight.rotateX > 0);
    assert.equal(topRight.rotateX, -bottomLeft.rotateX);
    assert.equal(topRight.rotateY, -bottomLeft.rotateY);
    assert.ok(topRight.sheenOpacity > center.sheenOpacity);
    assert.ok(topRight.sheenX < center.sheenX);
    assert.ok(topRight.sheenY > center.sheenY);
  });

  test("computeCardTiltPose softens extreme panorama and tall-strip tilt", () => {
    const square = computeCardTiltPose(1, 1, 1);
    const wide = computeCardTiltPose(1, 1, 4);
    const tall = computeCardTiltPose(1, 1, 0.25);
    assert.ok(Math.abs(wide.rotateY) < Math.abs(square.rotateY));
    assert.ok(Math.abs(tall.rotateX) < Math.abs(square.rotateX));
  });

  test("computeNeighborSqueezeOffset pushes nearby neighbors radially outward and spares distant cards", () => {
    const source = { left: 200, top: 200, width: 160, height: 160 };
    const rightNeighbor = { left: 372, top: 200, width: 160, height: 160 };
    const leftNeighbor = { left: 28, top: 200, width: 160, height: 160 };
    const bottomNeighbor = { left: 200, top: 372, width: 160, height: 160 };
    const diagonalNeighbor = { left: 372, top: 372, width: 160, height: 160 };
    const farNeighbor = { left: 900, top: 200, width: 160, height: 160 };

    const right = computeNeighborSqueezeOffset(source, rightNeighbor, 1);
    const left = computeNeighborSqueezeOffset(source, leftNeighbor, 1);
    const bottom = computeNeighborSqueezeOffset(source, bottomNeighbor, 1);
    const diagonal = computeNeighborSqueezeOffset(source, diagonalNeighbor, 1);
    const far = computeNeighborSqueezeOffset(source, farNeighbor, 1);
    const launchRight = computeNeighborSqueezeOffset(source, rightNeighbor, 1.32);

    assert.ok(right.pushX > 0 && Math.abs(right.pushY) < 0.001);
    assert.ok(left.pushX < 0 && Math.abs(left.pushY) < 0.001);
    assert.ok(Math.abs(right.pushX + left.pushX) < 0.001);
    assert.ok(bottom.pushY > 0 && Math.abs(bottom.pushX) < 0.001);
    assert.ok(diagonal.pushX > 0 && diagonal.pushY > 0);
    assert.ok(diagonal.intensity > 0 && diagonal.intensity < right.intensity);
    assert.ok(right.scale < 1 && right.scale > 0.95);
    assert.ok(launchRight.pushX > right.pushX);
    assert.deepEqual(far, { pushX: 0, pushY: 0, scale: 1, intensity: 0 });
    assert.deepEqual(computeNeighborSqueezeOffset(source, rightNeighbor, 0), {
      pushX: 0,
      pushY: 0,
      scale: 1,
      intensity: 0
    });
  });

  test("computePreviewEnterTargetRect fits landscape, portrait, and square media centered in stage", () => {
    const stage = { left: 100, top: 50, width: 1000, height: 600 };

    const landscape = computePreviewEnterTargetRect(stage, 2, 24);
    assert.equal(landscape.width, 952);
    assert.equal(landscape.height, 476);
    assert.equal(landscape.left, 124);
    assert.equal(landscape.top, 50 + (600 - 476) / 2);

    const portrait = computePreviewEnterTargetRect(stage, 0.5, 24);
    assert.equal(portrait.height, 552);
    assert.equal(portrait.width, 276);
    assert.equal(portrait.top, 74);
    assert.equal(portrait.left, 100 + (1000 - 276) / 2);

    const square = computePreviewEnterTargetRect(stage, 1, 24);
    assert.equal(square.width, 552);
    assert.equal(square.height, 552);

    // Default paddingPx=0 matches CentralPreviewStage fitScaleForDimensions exactly.
    const exactFit = computePreviewEnterTargetRect(stage, 2);
    assert.equal(exactFit.width, 1000);
    assert.equal(exactFit.height, 500);
    assert.equal(exactFit.left, 100);
    assert.equal(exactFit.top, 100);

    // Small natural media is capped at 8x fit scale just like CentralPreviewStage.
    const tiny = computePreviewEnterTargetRect(stage, 1, 0, { width: 32, height: 32 });
    assert.equal(tiny.width, 256);
    assert.equal(tiny.height, 256);
    assert.equal(tiny.left, 100 + (1000 - 256) / 2);
    assert.equal(tiny.top, 50 + (600 - 256) / 2);
  });

  test("sampleContinuousImpulse supports double-click-aware click decay and monotonic launch expansion", () => {
    const clickParams = {
      mode: "click" as const,
      expandMs: 115,
      reboundMs: 320,
      startBoost: -0.02,
      peakBoost: 0.088
    };
    const atStart = sampleContinuousImpulse({ ...clickParams, elapsedMs: 0 });
    const midExpand = sampleContinuousImpulse({ ...clickParams, elapsedMs: 55 });
    const atPeak = sampleContinuousImpulse({ ...clickParams, elapsedMs: 115 });
    const duringDblClickWindow = sampleContinuousImpulse({ ...clickParams, elapsedMs: 185 });
    const midRebound = sampleContinuousImpulse({ ...clickParams, elapsedMs: 115 + 160 });
    const lateRebound = sampleContinuousImpulse({ ...clickParams, elapsedMs: 115 + 240 });
    const atEnd = sampleContinuousImpulse({ ...clickParams, elapsedMs: 435 });

    assert.equal(atStart.envelope, 0);
    assert.equal(atStart.boost, -0.02);
    assert.ok(midExpand.boost > atStart.boost && midExpand.boost < clickParams.peakBoost);
    assert.equal(atPeak.envelope, 1);
    assert.equal(atPeak.boost, clickParams.peakBoost);
    assert.equal(atPeak.done, false);

    // Smooth continuous decay with enough residual expansion during the double-click window.
    assert.ok(duringDblClickWindow.envelope > 0.55 && duringDblClickWindow.envelope < 1);
    assert.ok(duringDblClickWindow.boost > midRebound.boost);
    assert.ok(midRebound.boost > lateRebound.boost);
    assert.ok(lateRebound.boost > 0);
    assert.equal(atEnd.envelope, 0);
    assert.equal(atEnd.boost, 0);
    assert.equal(atEnd.done, true);

    // Launch mode expands monotonically outward with zero inward rebound.
    const launchParams = {
      mode: "launch" as const,
      expandMs: 230,
      reboundMs: 260,
      startBoost: 0.06,
      peakBoost: 0.18
    };
    const launchStart = sampleContinuousImpulse({ ...launchParams, elapsedMs: 0 });
    const launchMid = sampleContinuousImpulse({ ...launchParams, elapsedMs: 115 });
    const launchPeak = sampleContinuousImpulse({ ...launchParams, elapsedMs: 230 });
    const launchHold = sampleContinuousImpulse({ ...launchParams, elapsedMs: 380 });
    const launchDone = sampleContinuousImpulse({ ...launchParams, elapsedMs: 490 });

    assert.equal(launchStart.envelope, 0);
    assert.equal(launchStart.boost, 0.06);
    assert.ok(launchMid.envelope > 0.5 && launchMid.envelope < 1);
    assert.ok(launchMid.boost > launchStart.boost && launchMid.boost < launchPeak.boost);
    assert.equal(launchPeak.envelope, 1);
    assert.equal(launchPeak.boost, 0.18);
    assert.equal(launchHold.envelope, 1);
    assert.equal(launchHold.boost, 0.18);
    assert.equal(launchHold.done, false);
    assert.equal(launchDone.envelope, 1);
    assert.equal(launchDone.done, true);
  });

  test("computeCoverMorphPose maps full-aspect preview rect to cropped thumbnail without stretching", () => {
    const fullLandscape = { left: 100, top: 150, width: 1000, height: 500 };
    const squareThumb = { left: 300, top: 400, width: 200, height: 200 };
    const pose = computeCoverMorphPose(fullLandscape, squareThumb, 8);

    assert.equal(pose.scale, 0.4);
    assert.equal(pose.translateX, -200);
    assert.equal(pose.translateY, 100);
    assert.equal(pose.insetX, 250);
    assert.equal(pose.insetY, 0);
    assert.equal(pose.radiusPx, 20);

    const sameAspectThumb = { left: 200, top: 250, width: 200, height: 100 };
    const samePose = computeCoverMorphPose(fullLandscape, sameAspectThumb, 8);
    assert.equal(samePose.scale, 0.2);
    assert.equal(samePose.insetX, 0);
    assert.equal(samePose.insetY, 0);
    assert.equal(samePose.radiusPx, 40);

    const zoomed = { left: -4000, top: -2000, width: 10000, height: 5000 };
    const listThumb = { left: 30, top: 40, width: 48, height: 48 };
    const zoomedPose = computeCoverMorphPose(zoomed, listThumb, 4);
    assert.ok(Math.abs(zoomed.height * zoomedPose.scale - listThumb.height) < 0.001);
    assert.equal(zoomedPose.insetX, 2500);
  });

  test("computeNeighborSqueezeOffset supports wider, stronger parting push on double-click launch", () => {
    const source = { left: 200, top: 200, width: 160, height: 160 };
    const adjacent = { left: 372, top: 200, width: 160, height: 160 };
    const outerRing = { left: 580, top: 200, width: 160, height: 160 };

    const clickAdj = computeNeighborSqueezeOffset(source, adjacent, 1);
    const launchAdj = computeNeighborSqueezeOffset(source, adjacent, LAUNCH_PARTING_STRENGTH, {
      reachScale: LAUNCH_PARTING_REACH_SCALE,
      maxPushPx: LAUNCH_PARTING_MAX_PUSH_PX,
      pushScale: LAUNCH_PARTING_PUSH_SCALE,
      shrinkScale: LAUNCH_PARTING_SHRINK_SCALE
    });
    const clickOuter = computeNeighborSqueezeOffset(source, outerRing, 1);
    const launchOuter = computeNeighborSqueezeOffset(source, outerRing, LAUNCH_PARTING_STRENGTH, {
      reachScale: LAUNCH_PARTING_REACH_SCALE,
      maxPushPx: LAUNCH_PARTING_MAX_PUSH_PX,
      pushScale: LAUNCH_PARTING_PUSH_SCALE,
      shrinkScale: LAUNCH_PARTING_SHRINK_SCALE
    });

    assert.ok(launchAdj.pushX > clickAdj.pushX * 2.5);
    assert.ok(launchAdj.scale < clickAdj.scale);
    assert.equal(clickOuter.intensity, 0);
    assert.ok(launchOuter.pushX > 15 && launchOuter.intensity > 0);
    assert.equal(PREVIEW_EXIT_SHRINK_EASING, "cubic-bezier(0.2, 0.9, 0.24, 1)");
  });
});
