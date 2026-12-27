import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, it } from "node:test";

register("./resolve-source-imports.mjs", import.meta.url);

const {
  MEDIA_LOCATE_SCROLL_MAX_DURATION_MS,
  MEDIA_LOCATE_SCROLL_MIN_DURATION_MS,
  resolveAnimatedLocateScrollPlan,
  resolveCenteredMediaScrollTop,
  resolvePhysicalLocateScrollTop
} = await import("../../src/features/media-grid/mediaGridLocateScroll.ts");

describe("media grid animated locate scroll", () => {
  it("centers a target placement within total scrollable bounds", () => {
    assert.equal(resolveCenteredMediaScrollTop({ top: 1000, height: 200 }, 600, 4000), 800);
    assert.equal(resolveCenteredMediaScrollTop({ top: 20, height: 100 }, 600, 4000), 0);
    assert.equal(resolveCenteredMediaScrollTop({ top: 3850, height: 150 }, 600, 4000), 3400);
  });

  it("animates directly for nearby targets and bounds huge cross-folder jumps", () => {
    const nearby = resolveAnimatedLocateScrollPlan({
      currentScrollTop: 200,
      targetScrollTop: 900,
      viewportHeight: 600,
      reducedMotion: false
    });
    assert.equal(nearby.from, 200);
    assert.equal(nearby.to, 900);
    assert.ok(
      nearby.durationMs >= MEDIA_LOCATE_SCROLL_MIN_DURATION_MS &&
        nearby.durationMs <= MEDIA_LOCATE_SCROLL_MAX_DURATION_MS
    );

    const far = resolveAnimatedLocateScrollPlan({
      currentScrollTop: 0,
      targetScrollTop: 50000,
      viewportHeight: 600,
      reducedMotion: false
    });
    assert.ok(far.from > 45000 && far.from < 50000);
    assert.equal(far.to, 50000);
    assert.equal(far.durationMs, MEDIA_LOCATE_SCROLL_MAX_DURATION_MS);

    const reduced = resolveAnimatedLocateScrollPlan({
      currentScrollTop: 0,
      targetScrollTop: 1200,
      viewportHeight: 600,
      reducedMotion: true
    });
    assert.equal(reduced.from, 1200);
    assert.equal(reduced.durationMs, 0);
  });

  it("preserves scroll position when target media is already visible below folders", () => {
    // Folders occupy 380px above content; viewport is 800px at scrollTop=0.
    // Row 1 [380..580] and Row 2 [592..772] are both visible and must not jump to 380.
    assert.equal(
      resolvePhysicalLocateScrollTop({
        placement: { top: 0, height: 200 },
        mediaOffset: 380,
        currentScrollTop: 0,
        viewportHeight: 800,
        totalMediaSize: 4000,
        animated: false,
        preserveIfVisible: true
      }),
      0
    );
    assert.equal(
      resolvePhysicalLocateScrollTop({
        placement: { top: 212, height: 180 },
        mediaOffset: 380,
        currentScrollTop: 0,
        viewportHeight: 800,
        totalMediaSize: 4000,
        animated: true,
        preserveIfVisible: true
      }),
      0
    );
    // Partially scrolled past folders: item [680..880] inside [120..920] stays at 120.
    assert.equal(
      resolvePhysicalLocateScrollTop({
        placement: { top: 300, height: 200 },
        mediaOffset: 380,
        currentScrollTop: 120,
        viewportHeight: 800,
        totalMediaSize: 4000,
        animated: false,
        preserveIfVisible: true
      }),
      120
    );
    // Item below viewport [980..1180] scrolls minimally to 380 (non-animated) or centers at 680 (animated).
    assert.equal(
      resolvePhysicalLocateScrollTop({
        placement: { top: 600, height: 200 },
        mediaOffset: 380,
        currentScrollTop: 0,
        viewportHeight: 800,
        totalMediaSize: 4000,
        animated: false,
        preserveIfVisible: true
      }),
      380
    );
    assert.equal(
      resolvePhysicalLocateScrollTop({
        placement: { top: 600, height: 200 },
        mediaOffset: 380,
        currentScrollTop: 0,
        viewportHeight: 800,
        totalMediaSize: 4000,
        animated: true,
        preserveIfVisible: true
      }),
      680
    );
  });
});
