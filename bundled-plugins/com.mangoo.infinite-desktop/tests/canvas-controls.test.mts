import assert from "node:assert/strict";
import test from "node:test";
import { alignSelection, distributeSelection } from "../src/web/align.ts";
import { arrange, dotGrid, emptyDocument, makeCard, parseDocument } from "../src/web/layout.ts";
import { DesktopStore } from "../src/web/store.ts";
import type { InfiniteDesktopBridge } from "../src/web/bridge.ts";
import { workspaceDisplayRect } from "../src/desktop/workspace-window.ts";

test("only explicit fullscreen can cover the taskbar on either monitor", () => {
  const bounds = {x:0, y:0, width:2032, height:1111};
  for (const display of [
    {bounds, workArea:{...bounds, height:1063}},
    {bounds:{...bounds,x:-2032,y:-160}, workArea:{...bounds,x:-1960,y:-160,width:1960}},
  ]) {
    assert.deepEqual(workspaceDisplayRect(display, true), display.bounds);
    assert.deepEqual(workspaceDisplayRect(display, false), display.workArea);
  }
});

test("the grid stays on world coordinates across negative pans and zoom levels", () => {
  for (const zoom of [0.16, 0.25, 0.99, 1, 1.6, 2.5]) {
    const view = { x: -492.125, y: 10257.75, zoom };
    const grid = dotGrid(view);
    assert.ok(grid.pitch >= 24 && grid.pitch < 48);
    for (const axis of ["x", "y"] as const) {
      const periods = (grid[axis] + view[axis] * zoom) / grid.pitch;
      assert.ok(Math.abs(periods - Math.round(periods)) < 1e-9);
    }
  }
});

test("existing layouts gain dots and the preference survives edits, snapshots and restart", async () => {
  let data: unknown = emptyDocument();
  const bridge = { readLayout: async () => data, saveLayout: async (doc: unknown) => { data = doc; } } as InfiniteDesktopBridge;
  const store = new DesktopStore(bridge);
  await store.load();
  assert.notEqual(store.document.showDots, false);
  store.saveAs("原布局");
  store.toggleDots();
  store.edit([]);
  await store.openSnapshot(store.document.snapshots[0].id);
  await store.flush();
  assert.equal(parseDocument(data).showDots, false);
  const reopened = new DesktopStore(bridge);
  await reopened.load();
  assert.equal(reopened.document.showDots, false);
});

test("distributing uneven widths uses equal gaps, preserves pinned anchors and refuses overlap", () => {
  const cards = [0, 540, 800, 1150, 1540].map((x, i) => ({
    ...makeCard("window", String(i), { x, y: 0 }), pinned: i === 2, width: i === 1 ? 280 : 200
  }));
  const ids = cards.map(c => c.id);
  const result = distributeSelection(cards, ids, "x");
  assert.deepEqual(result.map(c => c.x), [0, 360, 800, 1170, 1540]);
  assert.equal(result[2], cards[2]);
  assert.throws(() => distributeSelection(cards, ids, "y"), /间距不足/);
});

test("all six alignments keep the pinned reference and move every member of the selected tiling together", () => {
  const a = makeCard("window", "A", { x: -40, y: 68 });
  const b = makeCard("window", "B", { x: 400, y: 28 });
  const fixed = { ...makeCard("window", "C", { x: 1234, y: -144 }), pinned: true };
  const tiled = arrange([a, b, fixed], [a.id, b.id], "row", "tiling");
  for (const [edge, axis, size, ratio] of [
    ["left", "x", "width", 0], ["center", "x", "width", 0.5], ["right", "x", "width", 1],
    ["top", "y", "height", 0], ["middle", "y", "height", 0.5], ["bottom", "y", "height", 1]
  ] as const) {
    const next = alignSelection(tiled, [a.id, fixed.id], edge);
    assert.equal(next[2], tiled[2]);
    assert.equal(next[0][axis] - tiled[0][axis], next[1][axis] - tiled[1][axis]);
    const end = Math.max(...next.slice(0, 2).map(c => c[axis] + c[size]));
    assert.equal(next[0][axis] + (end - next[0][axis]) * ratio, fixed[axis] + fixed[size] * ratio);
  }
});
