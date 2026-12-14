import assert from "node:assert/strict";
import { test } from "node:test";
import { dragReadingWidth, fitReadingWidth, readingStops } from
  "../../../../bundled-plugins/com.mangoo.notebook/src/web/readingWidth.ts";
import { normalizeNotebookPreferences } from
  "../../../../bundled-plugins/com.mangoo.notebook/src/web/notebookPreferences.ts";

test("both edges track the pointer about the centre, including intermediate widths", () => {
  for (const [edge, delta] of [["left", -44.5], ["right", 44.5]] as const) {
    assert.deepEqual(dragReadingWidth(800, delta, edge, 1440, null, false), { width: 889, snap: null });
  }
  assert.deepEqual(dragReadingWidth(889, -500, "right", 1440, null, false), { width: 320, snap: null });
  assert.deepEqual(dragReadingWidth(889, -500, "left", 1440, null, false), { width: 1440, snap: null });
});

test("recommended widths attract, hold and release, with exact adjustment available inside the snap zone", () => {
  for (const { width } of readingStops(1500)) {
    assert.deepEqual(dragReadingWidth(width - 60, 24, "right", 1500, null, false), { width, snap: width });
    assert.deepEqual(dragReadingWidth(width - 60, 42, "right", 1500, width, false), { width, snap: width });
    assert.deepEqual(dragReadingWidth(width - 60, 42.5, "right", 1500, width, false),
      { width: width + 25, snap: null });
    assert.deepEqual(dragReadingWidth(width - 60, 28.5, "right", 1500, width, true),
      { width: width - 3, snap: null });
  }
  // Standard and full width can be just a few pixels apart. Both remain reachable.
  assert.deepEqual(dragReadingWidth(1000, 35, "right", 1070, null, false), { width: 1070, snap: 1070 });
  assert.equal(dragReadingWidth(1000, 50, "right", 1070, 1060, false).width, 1070);
});

test("recommendations and stored widths adapt to the centre pane without changing the preference", () => {
  assert.deepEqual(readingStops(700).map(stop => stop.width), [504, 700]);
  assert.deepEqual(readingStops(270).map(stop => stop.width), [270]);
  const preferred = normalizeNotebookPreferences({ readingWidth: 913 }).readingWidth;
  assert.deepEqual([685, 270, 1380].map(host => fitReadingWidth(preferred, host)), [685, 270, 913]);
  for (const legacyOrInvalid of [undefined, null, "913", NaN, 3, Infinity]) {
    assert.equal(normalizeNotebookPreferences({ readingWidth: legacyOrInvalid }).readingWidth, 1060);
  }
});
