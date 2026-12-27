import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import { DampedMotionAxis, normalizeWheelDelta } from "../../src/core/dampedMotion.ts";

const FRAME_MS = 1000 / 60;

function runToSettle(axis: DampedMotionAxis, maxFrames = 200) {
  const frames: number[] = [];
  let guard = 0;
  while (axis.active && guard < maxFrames) {
    frames.push(axis.step(FRAME_MS));
    guard += 1;
  }
  return frames;
}

describe("damped wheel motion", () => {
  test("spreads one wheel delta across decelerating frames and preserves the distance", () => {
    const axis = new DampedMotionAxis({ durationMs: 220 });
    axis.push(100);

    const frames = runToSettle(axis);
    const [first, second, third] = frames;

    assert.ok(first! > 0 && first! < 100, `first frame should be eased, got ${first}`);
    assert.ok(second! > 0 && second! < first!, `second frame should decelerate, got ${second}`);
    assert.ok(third! > 0 && third! < second!, `third frame should decelerate, got ${third}`);

    const total = frames.reduce((sum, value) => sum + value, 0);
    assert.ok(Math.abs(total - 100) < 1e-6, `total motion should preserve wheel distance, got ${total}`);
  });

  test("stops after the configured duration instead of crawling", () => {
    const axis = new DampedMotionAxis({ durationMs: 220 });
    axis.push(120);

    const frames = runToSettle(axis);
    const durationFrames = Math.ceil(220 / FRAME_MS);

    assert.equal(axis.active, false);
    assert.ok(frames.length <= durationFrames + 1, `should settle within duration, took ${frames.length}`);
    assert.equal(axis.step(FRAME_MS), 0);
  });

  test("accelerates when wheel input arrives during the tail", () => {
    const single = new DampedMotionAxis();
    single.push(100);
    single.step(FRAME_MS);
    single.step(FRAME_MS);
    const decayedSecondFrame = single.step(FRAME_MS);

    const stacked = new DampedMotionAxis();
    stacked.push(100);
    stacked.step(FRAME_MS);
    stacked.push(100);
    const stackedSecondFrame = stacked.step(FRAME_MS);

    assert.ok(
      stackedSecondFrame > decayedSecondFrame,
      `new input should accelerate ${stackedSecondFrame} > ${decayedSecondFrame}`
    );
  });

  test("is frame-rate independent between 60Hz and 120Hz", () => {
    const wholeFrame = new DampedMotionAxis();
    const halfFrames = new DampedMotionAxis();
    wholeFrame.push(100);
    halfFrames.push(100);

    let wholeTotal = 0;
    let splitTotal = 0;
    for (let frame = 0; frame < 40; frame += 1) {
      wholeTotal += wholeFrame.step(FRAME_MS);
      splitTotal += halfFrames.step(FRAME_MS / 2);
      splitTotal += halfFrames.step(FRAME_MS / 2);
    }

    assert.ok(
      Math.abs(wholeTotal - splitTotal) < 1e-6,
      `two 120Hz half-steps should match one 60Hz step ${splitTotal} ~= ${wholeTotal}`
    );
    assert.equal(wholeFrame.active, false);
    assert.equal(halfFrames.active, false);
  });

  test("can make large wheel deltas respond with stronger distance", () => {
    const slow = new DampedMotionAxis({ acceleration: 0.5, accelerationDelta: 400 });
    const fast = new DampedMotionAxis({ acceleration: 0.5, accelerationDelta: 400 });

    slow.push(80);
    fast.push(400);

    const slowFrameRatio = slow.step() / 80;
    const fastFrameRatio = fast.step() / 400;

    assert.ok(
      fastFrameRatio > slowFrameRatio,
      `fast input should ramp harder ${fastFrameRatio} > ${slowFrameRatio}`
    );
  });

  test("caps extreme deltas to the velocity limit", () => {
    const axis = new DampedMotionAxis({ durationMs: 200, maxVelocity: 3000 });
    axis.push(1_000_000);
    const frames = runToSettle(axis);
    const peakPerFrame = Math.max(...frames);
    // Peak velocity is 3*distance/duration; per frame it is 1/60 of a second of motion.
    const maxPerFrame = 3000 * (FRAME_MS / 1000) + 1e-6;
    assert.ok(peakPerFrame <= maxPerFrame, `peak ${peakPerFrame} exceeded ${maxPerFrame}`);
  });

  test("stop cancels pending motion", () => {
    const axis = new DampedMotionAxis();
    axis.push(100);
    axis.step(FRAME_MS);
    axis.stop();
    assert.equal(axis.active, false);
    assert.equal(axis.step(FRAME_MS), 0);
  });

  test("normalizes wheel line and page units to pixels", () => {
    assert.equal(normalizeWheelDelta(2, 0, 16, 800), 2);
    assert.equal(normalizeWheelDelta(2, 1, 16, 800), 32);
    assert.equal(normalizeWheelDelta(2, 2, 16, 800), 1600);
  });
});
