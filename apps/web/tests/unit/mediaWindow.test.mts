import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mergeLoadedMediaRanges, missingMediaWindow } from "../../src/core/mediaWindow.ts";

describe("media window loading", () => {
  const loaded = [{ start: 200, end: 296 }];

  it("extends the newly visible edge in either direction", () => {
    assert.deepEqual(missingMediaWindow(loaded, 207, 303, 500, 48), { start: 296, end: 344 });
    assert.deepEqual(missingMediaWindow(loaded, 193, 289, 500, 48), { start: 152, end: 200 });
    assert.equal(missingMediaWindow(loaded, 200, 296, 500, 48), null);
    assert.deepEqual(missingMediaWindow(loaded, 15, 138, 500, 48), { start: 15, end: 138 });
  });

  it("limits extra rows to the gap between cached pages and to the directory size", () => {
    const gap = mergeLoadedMediaRanges(loaded, 316, 412);
    assert.deepEqual(missingMediaWindow(gap, 240, 355, 500, 48), { start: 296, end: 316 });
    const filled = mergeLoadedMediaRanges(gap, 296, 316);
    assert.deepEqual(filled, [{ start: 200, end: 412 }]);
    assert.equal(missingMediaWindow(filled, 240, 355, 500, 48), null);
    assert.deepEqual(missingMediaWindow(filled, 411, 420, 435, 48), { start: 412, end: 435 });
    assert.deepEqual(missingMediaWindow([{ start: 12, end: 40 }], 5, 28, 80, 48), { start: 0, end: 12 });
    assert.deepEqual(missingMediaWindow(loaded, 180, 324, 500, 48), { start: 180, end: 324 });
  });
});
