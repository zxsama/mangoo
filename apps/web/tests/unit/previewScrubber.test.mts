import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, it } from "node:test";

register("./resolve-source-imports.mjs", import.meta.url);

const {
  SCRUBBER_BOTTOM_OFFSET_PX,
  SCRUBBER_HIDE_DELAY_MS,
  SCRUBBER_MAX_WIDTH_PX,
  SCRUBBER_REVEAL_BAND_PX,
  SCRUBBER_THUMB_INSET_PX,
  SCRUBBER_VIDEO_CONTROLS_EXCLUSION_PX,
  commitScrubberPreviewFrame,
  createInitialScrubberPreviewStageState,
  isPointerInScrubberRevealZone,
  resolveScrubberHoverPrefetchIndices,
  resolveScrubberHoverSlotWindow,
  resolveScrubberThumbnailBox,
  resolveScrubberWarmupIndices,
  scrubberBarWidthPx,
  scrubberCommitCadenceMs,
  scrubberFractionForIndex,
  scrubberHoverPixelStep,
  scrubberIndexForPointerX,
  scrubberInsetTrack,
  scrubberStepFromWheelDelta,
  shouldShowScrubber,
  stepScrubberVisualFraction
} = await import("../../src/features/preview/previewScrubber.ts");

const TRACK = { left: 100, width: 800 };

describe("scrubber pointer mapping", () => {
  it("maps the track ends to the first and last image", () => {
    assert.equal(scrubberIndexForPointerX(100, TRACK, 31), 0);
    assert.equal(scrubberIndexForPointerX(900, TRACK, 31), 30);
  });

  it("maps the midpoint near the middle of the folder", () => {
    const middle = scrubberIndexForPointerX(500, TRACK, 31);
    assert.ok(middle >= 14 && middle <= 16, `got ${middle}`);
  });

  it("clamps a pointer dragged outside the track", () => {
    assert.equal(scrubberIndexForPointerX(-9999, TRACK, 31), 0);
    assert.equal(scrubberIndexForPointerX(9999, TRACK, 31), 30);
  });

  it("survives a single-image folder without dividing by zero", () => {
    for (const x of [100, 500, 900]) {
      const index = scrubberIndexForPointerX(x, TRACK, 1);
      assert.equal(index, 0, `x=${x}`);
      assert.ok(Number.isFinite(index));
    }
    assert.equal(scrubberFractionForIndex(0, 1), 0);
    assert.ok(Number.isFinite(scrubberFractionForIndex(0, 1)));
  });

  it("survives an empty folder without producing NaN", () => {
    const index = scrubberIndexForPointerX(500, TRACK, 0);
    assert.equal(index, 0);
    assert.ok(Number.isFinite(index));
    assert.ok(Number.isFinite(scrubberFractionForIndex(0, 0)));
  });

  it("survives a zero-width track", () => {
    const index = scrubberIndexForPointerX(500, { left: 100, width: 0 }, 31);
    assert.ok(Number.isFinite(index), `got ${index}`);
    assert.ok(index >= 0 && index <= 30);
  });

  it("round-trips index -> fraction -> index across a 20000-image folder", () => {
    // This is the property that makes thumb and image agree: wherever the thumb
    // is drawn, hit-testing that same spot must return the index it represents.
    const total = 20000;
    for (const index of [0, 1, 4999, 10000, 19998, 19999]) {
      const fraction = scrubberFractionForIndex(index, total);
      const pointerX = TRACK.left + fraction * TRACK.width;
      assert.equal(
        scrubberIndexForPointerX(pointerX, TRACK, total),
        index,
        `index ${index} did not round-trip (fraction ${fraction})`
      );
    }
  });

  it("produces the coarse step a large folder implies", () => {
    // 20000 images over 800px is ~25 per pixel. This is inherent to the
    // mapping, not throttling — it is why a drag that looks continuous visits
    // hundreds of images rather than 20000.
    const total = 20000;
    const atX = (x: number) => scrubberIndexForPointerX(x, TRACK, total);
    assert.equal(atX(500), atX(500), "same pixel must be stable");
    const step = atX(501) - atX(500);
    assert.ok(step > 10, `expected a coarse step, got ${step}`);
  });

  it("keeps fractions inside 0..1", () => {
    for (const [index, total] of [
      [0, 31],
      [30, 31],
      [0, 1],
      [19999, 20000]
    ] as const) {
      const fraction = scrubberFractionForIndex(index, total);
      assert.ok(fraction >= 0 && fraction <= 1, `${index}/${total} -> ${fraction}`);
    }
  });
});

describe("scrubber visibility", () => {
  const base = {
    previewOpen: true,
    pinned: false,
    pointerNearBottom: false,
    dragging: false
  };

  it("is hidden by default while the pointer is elsewhere", () => {
    assert.equal(shouldShowScrubber(base), false);
  });

  it("appears when the pointer nears the bottom", () => {
    assert.equal(shouldShowScrubber({ ...base, pointerNearBottom: true }), true);
  });

  it("stays visible when pinned regardless of the pointer", () => {
    assert.equal(shouldShowScrubber({ ...base, pinned: true }), true);
  });

  it("NEVER hides mid-drag, even when the pointer leaves the band", () => {
    // Releasing the thumb outside the bar must not make it vanish under the
    // cursor.
    assert.equal(
      shouldShowScrubber({ ...base, dragging: true, pointerNearBottom: false }),
      true
    );
  });

  it("is hidden whenever the preview is closed, whatever else is true", () => {
    for (const extra of [
      { pinned: true },
      { pointerNearBottom: true },
      { dragging: true },
      { pinned: true, dragging: true, pointerNearBottom: true }
    ]) {
      assert.equal(
        shouldShowScrubber({ ...base, ...extra, previewOpen: false }),
        false,
        JSON.stringify(extra)
      );
    }
  });

  it("exposes a reveal band tall enough to find without hunting", () => {
    assert.ok(SCRUBBER_REVEAL_BAND_PX >= 80, `got ${SCRUBBER_REVEAL_BAND_PX}`);
    assert.ok(SCRUBBER_HIDE_DELAY_MS >= 200, `got ${SCRUBBER_HIDE_DELAY_MS}`);
  });

  it("maps inset groove ends and midpoint symmetrically while surviving narrow tracks", () => {
    const inset = scrubberInsetTrack(TRACK, SCRUBBER_THUMB_INSET_PX);
    assert.equal(scrubberIndexForPointerX(TRACK.left, inset, 101), 0);
    assert.equal(scrubberIndexForPointerX(TRACK.left + TRACK.width / 2, inset, 101), 50);
    assert.equal(scrubberIndexForPointerX(TRACK.left + TRACK.width, inset, 101), 100);
    assert.equal(scrubberInsetTrack({ left: 10, width: 0 }, 10).width, 0);
    assert.ok(scrubberInsetTrack({ left: 10, width: 8 }, 10).width >= 1);
  });

  it("steps cleanly on wheel gestures and uses faster cadence for loaded slots", () => {
    assert.equal(scrubberStepFromWheelDelta(100, 0), 1);
    assert.equal(scrubberStepFromWheelDelta(-100, 0), -1);
    assert.equal(scrubberStepFromWheelDelta(0, 40), 1);
    assert.equal(scrubberStepFromWheelDelta(0, 0), 0);
    assert.ok(scrubberCommitCadenceMs(true) < scrubberCommitCadenceMs(false));
  });

  it("caps bar width and keeps hover thumbnails proportional across aspect ratios", () => {
    assert.ok(SCRUBBER_BOTTOM_OFFSET_PX >= 50);
    assert.equal(scrubberBarWidthPx(1920), SCRUBBER_MAX_WIDTH_PX);
    assert.ok(scrubberBarWidthPx(300) <= 272);

    const landscape = resolveScrubberThumbnailBox(1600, 900);
    assert.equal(landscape.width, 180);
    assert.equal(landscape.height, 101);

    const portrait = resolveScrubberThumbnailBox(900, 1600);
    assert.equal(portrait.height, 132);
    assert.equal(portrait.width, 74);

    const unknown = resolveScrubberThumbnailBox(null, null);
    assert.ok(unknown.width > 0 && unknown.height > 0);
  });

  it("narrows reveal to the bottom-center scrubber band and excludes video playback controls", () => {
    const stage = { stageLeft: 100, stageWidth: 1200, stageBottom: 800 };
    const centerX = 700;

    // Image preview: bottom-center activates; far left/right corners and high pointers do not.
    assert.equal(
      isPointerInScrubberRevealZone({ ...stage, clientX: centerX, clientY: 740, isVideo: false }),
      true
    );
    assert.equal(
      isPointerInScrubberRevealZone({ ...stage, clientX: 120, clientY: 740, isVideo: false }),
      false
    );
    assert.equal(
      isPointerInScrubberRevealZone({ ...stage, clientX: centerX, clientY: 680, isVideo: false }),
      false
    );

    // Video preview: hovering over the playback controls band never triggers the scrubber,
    // while hovering directly above it in the scrubber band does.
    assert.equal(
      isPointerInScrubberRevealZone({
        ...stage,
        clientX: centerX,
        clientY: 800 - (SCRUBBER_VIDEO_CONTROLS_EXCLUSION_PX - 8),
        isVideo: true
      }),
      false
    );
    assert.equal(
      isPointerInScrubberRevealZone({
        ...stage,
        clientX: centerX,
        clientY: 730,
        isVideo: true,
        overVideoControls: true
      }),
      false
    );
    assert.equal(
      isPointerInScrubberRevealZone({ ...stage, clientX: centerX, clientY: 730, isVideo: true }),
      true
    );
  });
});

describe("scrubber thumb non-linear damped motion", () => {
  it("moves non-linearly toward distant targets and decelerates as it approaches", () => {
    const first = stepScrubberVisualFraction({
      current: 0,
      target: 1,
      elapsedMs: 16,
      dragging: false
    });
    assert.equal(first.settled, false);
    assert.ok(first.value > 0.1 && first.value < 0.3, `first step=${first.value}`);

    const second = stepScrubberVisualFraction({
      current: first.value,
      target: 1,
      elapsedMs: 16,
      dragging: false
    });
    const firstDelta = first.value - 0;
    const secondDelta = second.value - first.value;
    assert.ok(secondDelta > 0 && secondDelta < firstDelta, "step size must decay non-linearly");
  });

  it("tracks faster while dragging and settles cleanly without overshooting", () => {
    const dragStep = stepScrubberVisualFraction({
      current: 0.2,
      target: 0.8,
      elapsedMs: 16,
      dragging: true
    });
    const jumpStep = stepScrubberVisualFraction({
      current: 0.2,
      target: 0.8,
      elapsedMs: 16,
      dragging: false
    });
    assert.ok(dragStep.value > jumpStep.value, "dragging should respond faster than jump easing");

    let value = 0;
    let settled = false;
    for (let i = 0; i < 60 && !settled; i += 1) {
      const next = stepScrubberVisualFraction({
        current: value,
        target: 0.85,
        elapsedMs: 16,
        dragging: false
      });
      assert.ok(next.value >= value && next.value <= 0.85);
      value = next.value;
      settled = next.settled;
    }
    assert.equal(settled, true);
    assert.equal(value, 0.85);
  });

  it("snaps immediately under reduced motion", () => {
    const next = stepScrubberVisualFraction({
      current: 0.1,
      target: 0.9,
      elapsedMs: 16,
      dragging: false,
      reducedMotion: true
    });
    assert.equal(next.settled, true);
    assert.equal(next.value, 0.9);
  });
});

describe("scrubber hover preview dual-slot transition state", () => {
  it("mounts first frame directly without size animation, then crossfades slots cleanly", () => {
    const empty = createInitialScrubberPreviewStageState<{ key: string; width: number; height: number }>();
    assert.equal(empty.slots[0], null);
    assert.equal(empty.slots[1], null);

    const first = commitScrubberPreviewFrame(empty, { key: "a", width: 180, height: 101 });
    assert.equal(first.activeSlot, 0);
    assert.equal(first.animated, false);
    assert.deepEqual(first.slots[0], { key: "a", width: 180, height: 101 });
    assert.equal(first.slots[1], null);

    // Same-key no-op preserves reference identity.
    assert.equal(commitScrubberPreviewFrame(first, { key: "a", width: 180, height: 101 }), first);

    // Switching to a portrait frame flips activeSlot while retaining outgoing frame for crossfade.
    const second = commitScrubberPreviewFrame(first, { key: "b", width: 74, height: 132 });
    assert.equal(second.activeSlot, 1);
    assert.equal(second.animated, true);
    assert.deepEqual(second.slots[0], { key: "a", width: 180, height: 101 });
    assert.deepEqual(second.slots[1], { key: "b", width: 74, height: 132 });

    // Switching again reuses slot 0 while keeping frame b in slot 1.
    const third = commitScrubberPreviewFrame(second, { key: "c", width: 132, height: 132 });
    assert.equal(third.activeSlot, 0);
    assert.equal(third.animated, true);
    assert.deepEqual(third.slots[0], { key: "c", width: 132, height: 132 });
    assert.deepEqual(third.slots[1], { key: "b", width: 74, height: 132 });
  });
});

describe("scrubber hover prefetch and slot window planning", () => {
  it("scales prefetch offsets by pixel step and biases toward pointer travel direction", () => {
    assert.equal(scrubberHoverPixelStep(50, 400), 1);
    assert.equal(scrubberHoverPixelStep(10001, 400), 25);

    const movingRight = resolveScrubberHoverPrefetchIndices(500, 10001, 400, 1);
    assert.deepEqual(movingRight.slice(0, 4), [525, 550, 575, 600]);
    assert.ok(movingRight.includes(475));
    assert.ok(!movingRight.includes(500));

    const movingLeft = resolveScrubberHoverPrefetchIndices(500, 10001, 400, -1);
    assert.deepEqual(movingLeft.slice(0, 4), [475, 450, 425, 400]);
    assert.ok(movingLeft.includes(525));

    const stationary = resolveScrubberHoverPrefetchIndices(10, 50, 400, 0);
    assert.deepEqual(stationary, [11, 9, 12, 8, 13, 7, 14, 6]);
  });

  it("warms nearby and spread anchor indices and centers unloaded slot requests", () => {
    const warmup = resolveScrubberWarmupIndices(100, 1000, 400, 12);
    assert.ok(warmup.length <= 12 && warmup.length >= 6);
    assert.equal(new Set(warmup).size, warmup.length);
    assert.ok(warmup.includes(0));
    assert.ok(warmup.includes(999));

    assert.deepEqual(resolveScrubberHoverSlotWindow(50, 1000, 24, 24), { start: 26, end: 74 });
    assert.deepEqual(resolveScrubberHoverSlotWindow(5, 1000, 24, 24), { start: 0, end: 29 });
    assert.deepEqual(resolveScrubberHoverSlotWindow(100, 101, 24, 24), { start: 76, end: 101 });
  });
});

const { DEFAULT_PREVIEW_PREFERENCES, normalizePreviewPreferences } = await import(
  "../../src/features/preview/previewPreferences.ts"
);

describe("scrubber enable & pin persistence", () => {
  it("defaults to enabled and unpinned", () => {
    assert.equal(DEFAULT_PREVIEW_PREFERENCES.previewScrubberEnabled, true);
    assert.equal(DEFAULT_PREVIEW_PREFERENCES.previewScrubberPinned, false);
  });

  it("falls back for a blob written before the keys existed", () => {
    const normalized = normalizePreviewPreferences({ previewBufferLimitMb: 900 });
    assert.equal(normalized.previewScrubberEnabled, true);
    assert.equal(normalized.previewScrubberPinned, false);
    assert.equal(normalized.previewBufferLimitMb, 900, "unrelated fields survive");
  });

  it("round-trips enabled=false and a pinned bar", () => {
    assert.equal(
      normalizePreviewPreferences({ previewScrubberEnabled: false }).previewScrubberEnabled,
      false
    );
    assert.equal(
      normalizePreviewPreferences({ previewScrubberPinned: true }).previewScrubberPinned,
      true
    );
  });

  it("coerces non-boolean stored values to their defaults", () => {
    assert.equal(
      normalizePreviewPreferences({ previewScrubberEnabled: "no" as never })
        .previewScrubberEnabled,
      true
    );
    assert.equal(
      normalizePreviewPreferences({ previewScrubberPinned: "yes" as never })
        .previewScrubberPinned,
      false
    );
  });
});
