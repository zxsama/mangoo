import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyMediaWindowSlots,
  excludeMediaSlots,
  folderCoverWindow,
  folderScanCovered,
  mediaWindowEviction,
  mergeLoadedMediaRanges,
  missingMediaWindow,
  scanRefreshIntervalMs
} from "../../src/core/mediaWindow.ts";

describe("media window loading", () => {
  const loaded = [{ start: 200, end: 296 }];

  it("requests visible covers first, with at most one adjacent row on each side", () => {
    const rendered = Array.from({ length: 18 }, (_, index) => index);
    const visible = [6, 7, 8, 9, 10, 11];
    assert.deepEqual(folderCoverWindow(visible, rendered, 3, false), [...visible, 3, 4, 5, 12, 13, 14]);
    assert.deepEqual(folderCoverWindow([], rendered, 3, false), []);
    assert.deepEqual(folderCoverWindow(visible, rendered, 3, true), []);
  });

  it("preserves the initial root inventory on folder changes and allows reconciliation on invalidation", () => {
    const status = { revision: 3, counting: true, fileCount: null, coveredByWatch: false };
    assert.equal(folderScanCovered(undefined, true), true);
    assert.equal(folderScanCovered(undefined, false), false);
    assert.equal(folderScanCovered(status, true), true);
    assert.equal(folderScanCovered(status, false), false);
    const ready = { ...status, fileCount: 14843, counting: false, orderedInventory: true };
    assert.equal(folderScanCovered(ready, false), true);
    assert.equal(folderScanCovered({ ...ready, orderedInventory: false }, true), false);
    assert.equal(folderScanCovered({ ...status, coveredByWatch: true }, false), true);
    assert.equal(scanRefreshIntervalMs(ready, true, 14843), null);
  });

  it("keeps the viewport during ordered publication and resumes refresh on invalidation", () => {
    const status = { revision: 2, counting: false, fileCount: 660403, coveredByWatch: false, orderedInventory: true };
    assert.equal(scanRefreshIntervalMs(status, true, status.fileCount), null);
    assert.equal(scanRefreshIntervalMs(status, true, 96), 1500);
    assert.equal(scanRefreshIntervalMs(status, false, status.fileCount), 1500);
    assert.equal(scanRefreshIntervalMs({ ...status, orderedInventory: false }, true, status.fileCount), 4000);
    assert.equal(scanRefreshIntervalMs(undefined, true, status.fileCount), 1500);
    assert.equal(scanRefreshIntervalMs(status, false, status.fileCount, { searchActive: true }), null);
    assert.equal(scanRefreshIntervalMs(undefined, false, status.fileCount, { searchActive: true }), null);
    assert.equal(
      scanRefreshIntervalMs({ revision: 2, counting: false, fileCount: null, coveredByWatch: false }, false, 1000, {
        hasCompletedInitialScan: true
      }),
      null
    );
    assert.equal(
      scanRefreshIntervalMs(undefined, false, 1000, { hasCompletedInitialScan: true }),
      null
    );
  });

  it("bounds distant rows without displacing the first screen, selection, viewport or incoming page", () => {
    const slots = new Map(Array.from({ length: 4096 }, (_, index) => [index, { id: index + 1 }] as const));
    const viewport = { start: 800, end: 900 };
    const page = { start: 1250, end: 1346 };
    assert.equal(mediaWindowEviction(slots, 20_000, viewport, page, null), undefined);
    assert.equal(mediaWindowEviction(slots, 660_403, viewport, { start: 80, end: 80 }, null), undefined);
    const evicted = mediaWindowEviction(slots, 660_403, viewport, page, 451);
    assert.ok(evicted);
    assert.equal(evicted.indexes.size, 1024);
    for (const i of [0, 95, 449, 450, 451, 799, 899, 1250, 1346, 4095]) {
      assert.ok(!evicted.indexes.has(i) && !evicted.ids.has(i + 1));
    }
    const kept = excludeMediaSlots([{ start: 0, end: slots.size }], evicted.indexes);
    assert.deepEqual(missingMediaWindow(kept, 150, 250, 660_403, 48), { start: 150, end: 250 });
    assert.equal(missingMediaWindow(kept, 800, 900, 660_403, 48), null);
    for (const index of slots.keys()) {
      assert.equal(kept.some(({ start, end }) => start <= index && index < end), !evicted.indexes.has(index));
    }
  });

  it("keeps cached rows and ranges in sync during repeated sparse jumps", () => {
    const slots = new Map<number, { id: number }>();
    let ranges: Array<{ start: number; end: number }> = [];
    for (let step = 0; step < 320; step++) {
      const start = (step * 3217) % 660_000;
      const end = start + 96;
      const page = { start, end };
      const evicted = mediaWindowEviction(slots, 660_403, page, page, null);
      if (evicted) {
        for (const index of evicted.indexes) slots.delete(index);
        ranges = excludeMediaSlots(ranges, evicted.indexes);
      }
      for (let i = start; i < end; i++) slots.set(i, { id: i + 1 });
      ranges = mergeLoadedMediaRanges(ranges, start, end);
      assert.equal(missingMediaWindow(ranges, start, end, 660_403, 48), null);
      assert.equal(ranges.reduce((size, range) => size + range.end - range.start, 0), slots.size);
      assert.ok(slots.size <= 4096 && slots.has(0));
    }
  });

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

  it("deduplicates shifted media ids across slots and reports displaced indexes", () => {
    const initial = new Map([
      [21984, { id: 100 }],
      [21985, { id: 101 }],
      [21986, { id: 102 }],
      [71337, { id: 999 }]
    ]);
    const { slots, displacedIndexes } = applyMediaWindowSlots(
      initial,
      71337,
      21986,
      [{ id: 101 }, { id: 102 }, { id: 103 }]
    );
    assert.deepEqual([...displacedIndexes].sort((a, b) => a - b), [21985, 71337]);
    assert.equal(slots.has(21985), false);
    assert.equal(slots.has(71337), false);
    assert.equal(slots.get(21984)?.id, 100);
    assert.equal(slots.get(21986)?.id, 101);
    assert.equal(slots.get(21987)?.id, 102);
    assert.equal(slots.get(21988)?.id, 103);

    const updatedRanges = mergeLoadedMediaRanges(
      excludeMediaSlots([{ start: 21984, end: 21987 }], displacedIndexes),
      21986,
      21989
    );
    assert.deepEqual(updatedRanges, [
      { start: 21984, end: 21985 },
      { start: 21986, end: 21989 }
    ]);
  });
});
