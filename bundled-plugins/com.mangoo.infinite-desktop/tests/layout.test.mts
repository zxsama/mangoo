import assert from "node:assert/strict";
import test from "node:test";
import {
  arrange,
  detach,
  emptyDocument,
  fit,
  fixedPosition,
  focusView,
  overviewView,
  groupSelection,
  joinGroup,
  heads,
  indexCards,
  initialWindowSize,
  intersects,
  makeCard,
  members,
  parseDocument,
  placeWindows,
  removeFromGroup,
  revealWindows,
  resize,
  screen,
  snap,
  snapResize,
  tidy,
  toggleScreenFixed,
  translate,
  ungroupSelection,
  world,
  zoomAt,
  type Card
} from "../src/web/layout.ts";
import { DesktopStore } from "../src/web/store.ts";
import { alignSelection, packBundle } from "../src/web/align.ts";
import { pairFrames, windowFrame } from "../src/web/presentation.ts";
import { mapDimensions } from "../src/web/mapProjection.ts";
import type { InfiniteDesktopBridge } from "../src/web/bridge.ts";

test("a full picker batch fits beside the minimap at all four corners", () => {
  const cards = Array.from({ length: 100 }, (_, i) => ({
    ...makeCard("window", "Editor " + i, { x: i % 10 * 1420, y: Math.floor(i / 10) * 814 }),
    width: 1390, height: 790
  }));
  for (const size of [{ width: 1438, height: 868 }, { width: 940, height: 600 }]) {
    const map = mapDimensions(size);
    const placed = placeWindows(cards, [], size, { x: 0, y: 0 }, true, true);
    for (const corner of ["top-left", "top-right", "bottom-left", "bottom-right"] as const) {
      const view = overviewView(placed, size, 1, corner);
      assert.ok((placed[1].x - placed[0].x - placed[0].width) * view.zoom >= 5);
      assert.ok((placed[10].y - placed[0].y - placed[0].height) * view.zoom >= 5);
      const bounds = { ...map, x: corner.endsWith("left") ? 14 : size.width - map.width - 14,
        y: corner.startsWith("top") ? 12 : size.height - map.height - 12 };
      for (const c of placed) {
        const rect = { ...screen(view, c), width: c.width * view.zoom, height: c.height * view.zoom };
        assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= size.width && rect.y + rect.height <= size.height);
        assert.ok(!intersects(bounds, rect));
      }
    }
    const row = cards.slice(0, 4);
    assert.deepEqual(overviewView(row, size, 1, "top-right"), overviewView(row, size));
  }
});

test("fitting a tall group keeps the entire menu above its topmost member inside the canvas", () => {
  const group = [0, 1].map(i => ({ ...makeCard("window", "Editor", { x: 40, y: i * 1060 }), bundle: "tools", height: 1010 }));
  const size = { width:1180, height:540 };
  for (const view of [overviewView(group, size), focusView(group, size)]) {
    assert.ok((group[0].y - view.y) * view.zoom >= 46);
    assert.ok((group[1].y + group[1].height - view.y) * view.zoom < size.height);
  }
});

test("the native window occupies its entire card, with one tab strip reserved for stacks", () => {
  const card = makeCard("window", "窗口", { x: 64, y: 48 });
  const viewport = { x: 32, y: 80, width: 1024, height: 768 };
  const view = { x: 16, y: 8, zoom: 1.25 };
  const plain = windowFrame(card, view, viewport);
  assert.deepEqual(plain, { x: 92, y: 130, width: card.width * view.zoom, height: card.height * view.zoom });
  const stacked = windowFrame({ ...card, stack: "s" }, view, viewport);
  assert.equal(stacked.y - plain.y, 36 * view.zoom);
  assert.equal(stacked.height + stacked.y, plain.height + plain.y);
});

// These adjacent rectangles model an existing user layout, independent of new-window defaults.
const windows = () => [0, 1, 2, 3].map((i) => ({
  ...makeCard("window", String(i), { x: i * 512, y: 120 }), width: 496, height: 364
}));
const ids = (cards: Card[]) => cards.map((c) => c.id);
const rect = ({ x, y, width, height }: Card) => [x, y, width, height];
const storageBridge = (saveLayout: InfiniteDesktopBridge["saveLayout"], readLayout = async (): Promise<unknown> => null) =>
  ({ readLayout, saveLayout }) as InfiniteDesktopBridge;

test("new windows retain a usable canvas size even when added from a compact host", () => {
  const viewport = { width: 1920, height: 1080 };
  assert.deepEqual(initialWindowSize(viewport, { width: 1430, height: 760 }), { width: 1430, height: 790 });
  assert.deepEqual(initialWindowSize(viewport, { width: 160, height: 80 }), { width: 1080, height: 720 });
  const compact = { width: 640, height: 420 };
  const size = initialWindowSize(compact, viewport);
  assert.deepEqual(size, { width: 592, height: 372 });
  const card = { ...windows()[0], ...size };
  const view = revealWindows([card], [], { x: 0, y: 0, zoom: 1 }, compact);
  assert.ok(card.width * view.zoom <= compact.width - 48 && card.height * view.zoom <= compact.height - 48);
  assert.ok(card.width * view.zoom >= 550 && card.height * view.zoom >= 360);
  assert.deepEqual(initialWindowSize(viewport, { width: NaN, height: 12 }), initialWindowSize(viewport));
});

test("locating a small native app keeps its original interactive scale", () => {
  const card = { ...makeCard("window", "Review", { x: 3600, y: 700 }), width: 655, height: 632 };
  for (const zoom of [.17, 1]) {
    const target = revealWindows([card], [], { x: 0, y: 0, zoom }, { width: 1440, height: 870 });
    assert.equal(target.zoom, 1);
    assert.ok(target.x <= card.x && target.x + 1440 >= card.x + card.width);
  }
});

test("inserting a small widget leaves existing launch zones in view", () => {
  const view = { x: 0, y: 0, zoom: 1 };
  const viewport = { width: 1360, height: 840 };
  for (const kind of ["launcher", "folder"] as const) {
    const card = makeCard(kind, "添加", { x: 540, y: 330 });
    assert.deepEqual([card.width, card.height], kind === "launcher" ? [348, 216] : [320, 168]);
    assert.equal(revealWindows([card], [], view, viewport), view);
    assert.equal(revealWindows([card], [], { ...view, zoom: 0.2 }, viewport).zoom, 1);
  }
  const old = { ...makeCard("launcher", "旧布局", { x: 0, y: 0 }), width: 256, height: 136 };
  assert.deepEqual(rect(archive([old]).scene.cards[0]), rect(old));
});

test("two windows fit side by side on a laptop whether added separately or as a pair", () => {
  const viewport = { width: 1360, height: 790 };
  for (const count of [1, 2]) {
    const scene = emptyDocument().scene;
    for (let i = 0; i < 2; i += count) {
      const center = world(scene.view, { x: viewport.width / 2, y: viewport.height / 2 });
      const cards = Array.from({ length: count }, () => ({
        ...makeCard("window", "new", center), ...initialWindowSize(viewport)
      }));
      const placed = placeWindows(cards, scene.cards, viewport, center, true);
      scene.view = revealWindows(placed, scene.cards.filter(c => c.kind === "window"), scene.view, viewport);
      scene.cards.push(...placed);
    }
    const pair = scene.cards.filter(c => c.kind === "window");
    assert.equal(pair[0].y, pair[1].y);
    assert.ok(pair[0].x + pair[0].width < pair[1].x);
    for (const card of pair) {
      const pos = screen(scene.view, card), width = card.width * scene.view.zoom, height = card.height * scene.view.zoom;
      assert.ok(width >= 610 && height >= 395);
      assert.ok(pos.x >= 0 && pos.y >= 0 && pos.x + width <= viewport.width && pos.y + height <= viewport.height);
    }
  }
});

test("successive pairs share an edge and leave a usable browser in a four-app overview", () => {
  const viewport = { width: 1440, height: 868 };
  const scene = emptyDocument().scene;
  function collect(sizes: number[][]) {
    const { width, height } = viewport;
    const view = scene.cards.length === 1 ? scene.view : fit(scene.cards, width, height);
    const center = world(view, { x: width / 2, y: height / 2 });
    const added = sizes.map(([w, h]) => ({
      ...makeCard("window", "Window", center), width: w, height: h
    }));
    const batch = placeWindows(added, scene.cards, viewport, center, true);
    scene.cards.push(...batch);
    return batch;
  }
  const [browser, files] = collect([[995, 820], [1133, 668]]);
  const [editor, engine] = collect([[1210, 820], [1390, 820]]);
  assert.equal(browser.x, editor.x);
  assert.equal(browser.y, files.y);
  assert.equal(editor.y, engine.y);
  assert.ok(browser.y + browser.height < editor.y);
  assert.equal(browser.width, files.width);
  assert.equal(editor.width, engine.width);
  const overview = fit(scene.cards, viewport.width, viewport.height);
  assert.ok(browser.width * overview.zoom - 10 >= 500);

  const manual = placeWindows([{ ...browser, width: 995 }, files], [], viewport, { x: 10, y: 20 }, false);
  assert.equal(manual[0].width, 995);
  assert.equal(manual[0].x, 10);
  assert.equal(manual[1].width, 1133);
});

test("mixed window sizes stay disjoint and an overview camera reveals a readable working window", () => {
  const viewport = { width: 1024, height: 690 };
  const existing = windows();
  const specs = [{ width: 1480, height: 900 }, { width: 820, height: 1040 }, { width: 400, height: 370 }];
  const added = specs.map((spec, i) => ({
    ...makeCard("window", "Add " + i, { x: 0, y: 0 }), ...initialWindowSize(viewport, spec)
  }));
  const placed = placeWindows(added, existing, viewport, { x: 100, y: 240 }, true);
  for (const [i, c] of placed.entries()) {
    for (const other of [...existing, ...placed.slice(0, i)]) {
      assert.ok(c.x + c.width < other.x || other.x + other.width < c.x || c.y + c.height < other.y || other.y + other.height < c.y);
    }
  }
  const view = revealWindows(placed, existing, { x: -2500, y: -100, zoom: 0.16 }, viewport);
  assert.equal(view.zoom, 1);
  const first = placed[0];
  assert.ok(first.x >= view.x && first.x + first.width <= view.x + viewport.width);
  assert.ok(first.y >= view.y && first.y + first.height <= view.y + viewport.height);
  const dropped = placeWindows(added, existing, viewport, { x: -123, y: 76 }, false);
  assert.equal(dropped[0].x, -123);
  assert.equal(dropped[0].y, 76);
});

test("viewport lookup includes outsize objects and preserves the paint order across negative coordinates", () => {
  const all = windows();
  all[0].x = -1e7;
  all[0].width = 2e7;
  all[1].x = -490;
  const query = indexCards(all);
  assert.deepEqual(query({ x: -501, y: 120, width: 20, height: 20 }), [all[0], all[1]]);
  assert.deepEqual(query({ x: 1e7 + 1, y: 120, width: 10, height: 5 }), []);
});

test("two visible Explorer windows may work together only on the same screen without occlusion", () => {
  const cards = windows().slice(0, 2),
    keys = ids(cards);
  const links = new Map(cards.map((c) => [c.id, { id: "session-" + c.id, title: c.name, app: "explorer.exe" }]));
  const view = { x: 0, y: 0, zoom: 1 },
    viewport = { x: 0, y: 45, width: 1100, height: 650 };
  const check = (scene = cards, screen = viewport) => pairFrames(scene, keys, links, view, viewport, screen);
  assert.deepEqual(
    check()?.map((x) => x.rect),
    cards.map((c) => windowFrame(c, view, viewport))
  );
  assert.equal(check(cards, { ...viewport, width: 500 }), null);
  assert.equal(check([...cards, { ...cards[0], id: "cover" }]), null);
  assert.equal(check([{ ...cards[0], x: 480 }, cards[1]]), null);
  links.get(cards[1].id)!.app = "other";
  assert.equal(check(), null);
});

test("zoom is anchored in screen space and fit includes negative world locations", () => {
  const view = { x: -2749, y: 926, zoom: 0.45 },
    point = { x: 63, y: 120 };
  assert.deepEqual(world(zoomAt(view, point, 2), point), world(view, point));
  assert.equal(zoomAt(view, point, 100).zoom, 4);
  assert.equal(zoomAt(view, point, 0).zoom, 0.05);
  const c = makeCard("folder", "目录", { x: -400, y: -700 }),
    fitted = fit([c], 1200, 800);
  assert.ok(fitted.x < c.x && fitted.y < c.y);
  assert.ok(fitted.x + 1200 / fitted.zoom > c.x + c.width);
});
test("frequent region changes and pointer-anchored zoom preserve the saved layout and the cursor anchor", () => {
  const [tiny, far] = windows();
  Object.assign(tiny, { x: -2500, y: 80, width: 260, height: 165 });
  Object.assign(far, { x: 15000, y: 7200 });
  const viewport = { width: 1280, height: 800 };
  const before = structuredClone([tiny, far]);
  const overview = focusView([tiny, far], viewport);
  assert.ok(overview.zoom < 0.16 && (far.x + far.width - overview.x) * overview.zoom < viewport.width);
  let view = focusView([tiny], viewport);
  assert.ok(view.zoom * tiny.width >= 960 && view.zoom * tiny.height >= 640);
  const pointer = { x: 159, y: 605 };
  const anchor = world(view, pointer);
  for (let i = 0; i < 200; i++) view = zoomAt(view, pointer, i % 2 ? 4 : 0.05);
  assert.ok(Math.abs(world(view, pointer).x - anchor.x) < 1e-8);
  assert.ok(Math.abs(world(view, pointer).y - anchor.y) < 1e-8);
  assert.deepEqual([tiny, far], before);
});
test("translated tilings move together; pinned peers block edits, free objects still move", () => {
  const all = windows(),
    grouped = arrange(all, ids(all.slice(0, 2)), "row", "tiling");
  const moving = translate(grouped, [grouped[0].id], 19, -6);
  assert.equal(moving[1].x - grouped[1].x, 19);
  const pinned = grouped.map((c, i) => (i === 0 ? { ...c, pinned: true } : c));
  const changed = translate(pinned, ids([pinned[1], pinned[2]]), 20, 5);
  assert.deepEqual(changed.slice(0, 2), pinned.slice(0, 2));
  assert.equal(changed[2].x - pinned[2].x, 20);
  assert.deepEqual(resize(pinned, pinned[1].id, "w", -50, 0, false), pinned);
  assert.throws(() => arrange(pinned, ids(pinned), "grid", "group"), /解锁/);
});
test("dividers and outer edges respect minimum size even after scaling a group", () => {
  const all = windows(),
    tiled = arrange(all, ids(all), "grid", "g");
  const larger = resize(tiled, tiled.at(-1)!.id, "se", 200, 100, true);
  const split = resize(larger, larger[0].id, "e", 30, 0, false);
  assert.equal(split[0].width - larger[0].width, 30);
  assert.equal(split[1].x - larger[1].x, 30);
  assert.equal(split[3].width - larger[3].width, -30);
  const shrunk = resize(split, split[0].id, "e", -10000, 0, false);
  assert.equal(shrunk[0].width, 200);
  assert.ok(shrunk.every((c) => c.width >= 200 && c.height >= 136));
});
test("stack tabs constitute one tile cell; detaching the final pair removes the stack", () => {
  const all = windows(),
    stacked = arrange(all, ids(all.slice(0, 2)), "stack", "stack");
  assert.equal(heads(stacked).length, 3);
  const tiled = arrange(stacked, [stacked[1].id, stacked[2].id], "column", "tiling");
  assert.deepEqual(rect(tiled[0]), rect(tiled[1]));
  assert.equal(members(tiled, [tiled[1].id], true).length, 3);
  const removed = detach(tiled, tiled[1].id, { x: -300, y: -500 });
  assert.ok(removed.every((item) => !item.stack));
  assert.equal(removed[1].x, -300);
  assert.ok(!removed[1].group && removed[0].group === removed[2].group);
});
test("arranging a group leaves minimized windows in the dock and keeps hidden tabs aligned", () => {
  const all = windows();
  const tabs = arrange(all, ids(all.slice(0, 2)), "stack", "tabs");
  const grouped = groupSelection(tabs, ids(tabs)).map((c, i) =>
    i === 1 || i === 3 ? { ...c, collapsed: true } : c);
  for (const mode of ["row", "column", "grid", "stack"] as const) {
    const result = arrange(grouped, [grouped[0].id], mode, "next");
    assert.deepEqual(rect(result[3]), rect(grouped[3]));
    assert.equal(result[3].collapsed, true);
    assert.equal(result[3].bundle, mode === "stack" ? undefined : grouped[3].bundle);
    assert.ok(!result[3].stack && !result[3].group);
    assert.equal(result[1].collapsed, true);
    assert.deepEqual(rect(result[1]), rect(result[0]));
    assert.equal(archive(result).scene.cards.length, 4);
  }
});
function archive(cards: Card[]) {
  const doc = emptyDocument();
  doc.scene.cards = cards;
  return parseDocument(JSON.parse(JSON.stringify(doc)));
}

test("fixing a tab preserves its screen position and independent size across snapshots and camera changes", () => {
  const viewport = { width: 1440, height: 900 };
  const view = { x: -120, y: 20, zoom: .5 };
  const cards = windows();
  const tabs = arrange(cards, ids(cards.slice(0, 2)), "stack", "tabs");
  const group = groupSelection(tabs, [tabs[1].id, tabs[2].id]);
  const tab = { ...group[1], automatic: true };
  const next = toggleScreenFixed(group, tab, view, viewport);
  const doc = emptyDocument();
  doc.scene = { cards: next, view };
  doc.active = "review";
  doc.snapshots = [{ id: "review", name: "校对", scene: doc.scene }];
  const saved = parseDocument(JSON.parse(JSON.stringify(doc)));
  const stored = saved.snapshots[0].scene.cards;
  assert.deepEqual(stored, saved.scene.cards);
  const fixed = stored.at(-1)!;
  assert.equal(fixed.id, tab.id);
  assert.equal(fixed.screenFixed, true);
  assert.ok(!fixed.stack && !fixed.bundle && !fixed.group && !fixed.automatic);
  assert.ok(!stored[0].stack && stored[0].bundle && stored[0].bundle === stored[1].bundle);
  assert.deepEqual(fixedPosition(fixed, viewport), screen(view, tab));
  assert.deepEqual(fixedPosition(fixed, { width: 460, height: 270 }), { x: 0, y: 0 });
  const current = { x: 490, y: -570, zoom: 2 };
  const released = toggleScreenFixed(stored, fixed, current, viewport).at(-1)!;
  assert.equal(released.screenFixed, undefined);
  assert.deepEqual(screen(current, released), screen(view, tab));
  assert.equal(released.width, tab.width);
  assert.equal(released.height, tab.height);
  assert.throws(() => archive([{ ...fixed, stack: "tabs" }]), /布局/);
});

test("free groups preserve geometry, carry whole stacks and tilings, and ungroup without dismantling them", () => {
  const all = windows();
  const stack = arrange(all, ids(all.slice(0, 2)), "stack", "tabs");
  const tiles = arrange(stack, [all[1].id, all[2].id], "row", "tile");
  const grouped = groupSelection(tiles, [all[1].id, all[3].id]);
  assert.ok(grouped[0].bundle && grouped.every(c => c.bundle === grouped[0].bundle));
  assert.deepEqual(grouped.map(rect), tiles.map(rect));
  assert.deepEqual(members(grouped, [all[3].id]), grouped);
  const movedTab = translate(grouped, [all[0].id], 68, -40);
  assert.deepEqual(rect(movedTab[0]), rect(movedTab[1]));
  assert.equal(movedTab[0].x, grouped[0].x + 68);
  assert.deepEqual(rect(movedTab[2]), rect(grouped[2]));
  assert.equal(archive(movedTab).scene.cards[2].group, undefined);
  const movedCell = resize(grouped, all[2].id, "se", 70, 50, false);
  assert.deepEqual(rect(movedCell[0]), rect(grouped[0]));
  assert.equal(movedCell[2].width, grouped[2].width + 70);
  const parted = removeFromGroup(grouped, all[2].id);
  assert.ok(!parted[2].bundle && parted[0].bundle && archive(parted));
  const aligned = arrange(grouped, [all[1].id, all[2].id], "column", "arranged");
  assert.deepEqual(aligned[3],grouped[3]);
  assert.equal(translate(aligned,[all[2].id],50,50)[0],aligned[0]);
  assert.equal(groupSelection(grouped, [all[1].id]), grouped);
  const moved = translate(grouped, [all[3].id], 15, -25);
  assert.deepEqual(moved.slice(0, 3), grouped.slice(0, 3));
  assert.ok(moved[3].x === tiles[3].x + 15 && moved[3].y === tiles[3].y - 25);
  const together = translate(grouped, ids(grouped), 15, -25);
  assert.ok(together.every((c, i) => c.x === tiles[i].x + 15 && c.y === tiles[i].y - 25));
  const resized = resize(moved, moved[3].id, "se", 240, 120, true);
  assert.deepEqual(resized.slice(0, 3), moved.slice(0, 3));
  assert.ok(resized[3].width > moved[3].width && resized[3].height > moved[3].height);
  assert.deepEqual(rect(resized[0]), rect(resized[1]));
  const ungrouped = ungroupSelection(archive(resized).scene.cards, [all[2].id]);
  assert.ok(ungrouped.every(c => !c.bundle && !c.bundleName));
  assert.deepEqual(ungrouped.map(c => [c.group, c.stack]), tiles.map(c => [c.group, c.stack]));
  assert.equal(members(ungrouped, [all[0].id], true).length, 3);
});

test("merging and removing members keeps group names consistent and dissolves singletons", () => {
  const all = windows();
  const first = groupSelection(all, ids(all.slice(0, 2))).map(c => c.bundle ? { ...c, bundleName: "工程" } : c);
  const both = groupSelection(first, ids(all.slice(2)));
  assert.notEqual(both[0].bundle, both[2].bundle);
  const merged = groupSelection(both, [all[1].id, all[2].id]);
  assert.ok(merged.every(c => c.bundle === first[0].bundle && c.bundleName === "工程"));
  const without = removeFromGroup(merged, all[1].id);
  assert.ok(!without[1].bundle && !without[1].bundleName && without[0].bundleName);
  assert.deepEqual(without.map(rect), all.map(rect));
  const remaining = tidy(without.slice(0, 2));
  assert.ok(remaining.every(c => !c.bundle && !c.bundleName));
  assert.throws(() => archive([{ ...merged[0], bundleName: "不同" }, ...merged.slice(1)]));
  const stacked = arrange(merged, [all[3].id], "stack", "s");
  assert.ok(archive(stacked).scene.cards.every(c => c.stack === "s" && !c.bundle && !c.bundleName));
});

test("join transfers only the requested member, inherits its destination and tidies the old group", () => {
  const all = windows();
  const first = groupSelection(all, ids(all.slice(0, 2)));
  const both = groupSelection(first, ids(first.slice(2))).map((c,i) => i<2 ? c :
    { ...c, bundleName:"调试器", bundleColor:"#589ce8" });
  const target = both[2].bundle!;
  const moved = archive(joinGroup(both, [both[1].id], target)).scene.cards;
  assert.deepEqual(moved.map(rect), all.map(rect));
  assert.equal(moved[0].bundle, undefined);
  assert.ok(moved.slice(1).every(c => c.bundle === target && c.bundleName === "调试器" && c.bundleColor === "#589ce8"));
  const locked = both.map(c => c.bundle === target ? { ...c, pinned:true } : c);
  assert.equal(joinGroup(locked, [both[0].id], target), locked);
  assert.equal(translate(locked, [both[3].id], 40, 0), locked);
});

test("group tint round-trips, follows merges and is removed on every exit", () => {
  const all = windows();
  const colored = groupSelection(all, ids(all.slice(0, 2))).map(c => c.bundle ? { ...c, bundleColor: "#589ce8" } : c);
  const merged = groupSelection(colored, [all[0].id, all[2].id]);
  assert.ok(archive(merged).scene.cards.slice(0, 3).every(c => c.bundleColor === "#589ce8"));
  assert.throws(() => archive([{ ...merged[0], bundleColor:"#ffffff" }, ...merged.slice(1)]));
  assert.throws(() => archive(merged.map(c => ({ ...c, bundleColor:"url(example)" }))));
  assert.throws(() => archive(all.map(c => ({ ...c, bundleColor:"#589ce8" }))));
  for (const next of [ungroupSelection(merged, [all[0].id]), removeFromGroup(merged, all[0].id),
    arrange(merged, [all[0].id], "stack", "s"), toggleScreenFixed(merged, merged[0], { x:0, y:0, zoom:1 }, { width:1200, height:700 })]) {
    assert.ok(archive(next).scene.cards.every(c => !!c.bundle === !!c.bundleColor));
  }
});

test("internal alignment preserves original sizes, locked layouts, unrelated windows and tabs", () => {
  const all = windows();
  const tabs = arrange(all, [all[0].id, all[1].id], "stack", "s");
  const grouped = groupSelection(tabs, [tabs[1].id, tabs[2].id]).map((c,i) => i === 2 ? { ...c, y:-32, height:490 } : c);
  const bundle = grouped[0].bundle!;
  const aligned = alignSelection(grouped, [], "top", bundle);
  assert.ok(aligned.slice(0, 3).every(c => c.y === -32));
  assert.equal(aligned[3], grouped[3]);
  for (const mode of ["row", "column", "grid"] as const) {
    const placed = archive(packBundle(grouped, bundle, mode)).scene.cards;
    assert.deepEqual(placed.map(c => rect(c).slice(2)), grouped.map(c => rect(c).slice(2)));
    assert.deepEqual(rect(placed[0]), rect(placed[1]));
    assert.deepEqual(placed[3], grouped[3]);
  }
  const pinned = grouped.map((c,i) => i === 0 ? { ...c, pinned:true } : c);
  assert.equal(packBundle(pinned, bundle, "grid"), pinned);
});

test("alignment moves only selected group members, keeping a fully selected group together", () => {
  const all = windows().map((c, i) => ({ ...c, y: (3 - i) * 100 }));
  const grouped = groupSelection(all, ids(all.slice(0, 3)));
  const pair = ids(grouped.slice(0, 2));
  const aligned = alignSelection(grouped, pair, "top");
  assert.deepEqual(aligned.slice(0, 2).map(c => c.y), [200, 200]);
  assert.deepEqual(aligned.slice(2), grouped.slice(2));
  const mixed = alignSelection(grouped, ids(grouped.slice(0, 4)), "top");
  assert.deepEqual(mixed.slice(0, 4).map(c => c.y), [200, 100, 0, 0]);
  const locked = grouped.map((c, i) => i === 2 ? { ...c, pinned: true } : c);
  assert.throws(() => alignSelection(locked, pair, "top"), /固定对象/);
});

test("pinned members block group changes and resizing without preventing independent movement", () => {
  const all = windows();
  const grouped = groupSelection(all, ids(all.slice(0, 3)));
  const pinned = grouped.map((c, i) => i === 1 ? { ...c, pinned: true } : c);
  const moved = translate(pinned, [pinned[0].id, pinned[3].id], 20, 0);
  assert.deepEqual(moved.slice(0, 3), pinned.slice(0, 3));
  assert.equal(moved[3].x, pinned[3].x + 20);
  assert.equal(groupSelection(pinned, ids(pinned)), pinned);
  assert.equal(ungroupSelection(pinned, [pinned[2].id]), pinned);
  assert.equal(removeFromGroup(pinned, pinned[0].id), pinned);
  assert.equal(toggleScreenFixed(pinned, pinned[0], { x:0, y:0, zoom:1 }, { width:1280, height:720 }), pinned);
  assert.equal(resize(pinned, pinned[0].id, "e", 40, 0, false), pinned);
  assert.equal(resize(pinned, pinned[0].id, "se", 40, 0, false), pinned);
});

test("photos and videos keep their ratios in every arrangement and on all resize handles", () => {
  const media = [[480, 270], [144, 360], [900, 104], [295, 295]].map(([width, height], i) => ({
    ...makeCard("media", "Media " + i, { x: i * 510, y: 0 }), width, height,
    media: { libraryUuid: "library", id: i + 1, kind: i ? "image" as const : "video" as const, width, height }
  }));
  const check = (cards: Card[]) => {
    for (const [i, card] of archive(cards).scene.cards.entries()) {
      if (card.kind !== "media") continue;
      assert.ok(Math.abs(card.width / card.height - media[i].width / media[i].height) < 1e-8);
    }
  };
  assert.throws(() => arrange(media, ids(media), "stack", "s"), /媒体/);
  assert.throws(() => archive([{ ...media[0], stack: "s" }]));
  assert.throws(() => archive([{ ...media[0], media: undefined }]));
  const mixed = [...media, windows()[0]];
  for (const mode of ["row", "column", "grid"] as const) {
    const arranged = arrange(media, ids(media), mode, "tile");
    check(arranged);
    if (mode === "row") assert.ok(arranged.every((c, i) => c.height === arranged[0].height &&
      (!i || c.x === arranged[i - 1].x + arranged[i - 1].width)));
    if (mode === "column") assert.ok(arranged.every((c, i) => c.width === arranged[0].width &&
      (!i || c.y === arranged[i - 1].y + arranged[i - 1].height)));
    check(arrange(mixed, ids(mixed), mode, "mixed"));
    for (const edge of ["e", "s", "n", "w", "ne", "se", "nw", "sw"] as const) {
      check(resize(arranged, media[0].id, edge, 94, -57, false));
      check(resize(media, media[1].id, edge, -999, 999, false));
    }
  }
});

test("desktop preferences and per-window reconnect flags are optional typed values", () => {
  const doc = archive([{ ...windows()[0], autoReconnect: false }]);
  assert.equal(doc.scene.cards[0].autoReconnect, false);
  assert.throws(() => parseDocument({ ...doc, scene: { ...doc.scene, cards: [{ ...windows()[0], autoReconnect: 1 }] } }));
  for (const key of ["fullscreen", "mapOpen", "autoCollect"] as const) {
    assert.equal(parseDocument({ ...doc, [key]: true })[key], true);
    assert.throws(() => parseDocument({ ...doc, [key]: "yes" }));
  }
  for (const wheelZoom of [true, false])
    assert.deepEqual(parseDocument({ ...doc, wheelZoom }), doc);
  assert.throws(() => parseDocument({ ...doc, wheelZoom: "yes" }));
});

test("snap enters at eight screen pixels and sticks to twelve", () => {
  const a = { x: 0, y: 0, width: 219, height: 151 },
    other = { x: 251, y: 200, width: 300, height: 200 };
  const first = snap(a, 30, 0, [other], 2);
  assert.equal(first.dx, 32);
  const held = snap(a, 37, 0, [other], 2, first.guides);
  assert.equal(held.dx, 32);
  const released = snap(a, 40, 0, [other], 2, held.guides);
  assert.equal(released.dx, 40);
});
test("object guides span only the two rectangles, with stable screen-space reach across zoom levels", () => {
  for (const zoom of [0.2, 1, 2.5]) {
    const a = { x: -180, y: -20, width: 200, height: 140 };
    const target = { x: 124, y: 120 + 100 / zoom, width: 210, height: 136 };
    const result = snap(a, 104 - 7 / zoom, 0, [target], zoom);
    assert.equal(result.dx, 104);
    const line = result.guides.find(g => g.axis === "x")!;
    assert.equal(line.at, 124);
    assert.equal(line.from, -20);
    assert.equal(line.to, target.y + target.height);
    assert.equal(line.anchor, 1);
    assert.equal(snap(a, 104 - 7 / zoom, 0, [{ ...target, y: 120 + 200 / zoom }], zoom).guides.length, 0);
    assert.deepEqual(snap(a, 32, 5, [], zoom), { dx: 32, dy: 5, guides: [] });
  }
});
test("centres match centres only and an exact previous match survives an equally close neighbour", () => {
  const a = { x: 0, y: 0, width: 200, height: 140 };
  const other = { x: 45, y: 250, width: 100, height: 140 };
  const result = snap(a, -4, 0, [other], 1);
  assert.equal(result.dx, -5);
  assert.equal(result.guides[0].anchor, 0.5);
  assert.equal(snap(a, 44, 0, [{ ...other, x: 0, width: 90 }], 1).dx, 44);
  const near = { ...other, x: 49 };
  assert.equal(snap(a, -1, 0, [near, other], 1, result.guides).dx, -5);
  assert.equal(snap(a, -1, 0, [near], 1, result.guides).dx, -1);
});
test("resizing snaps the active edge, preserves its opposite side and never draws an unreachable minimum-size guide", () => {
  const c = { ...windows()[0], x: 30, y: 100, width: 250, height: 160 };
  const other = { x: 325, y: 380, width: 210, height: 140 };
  const east = snapResize([c], c.id, "e", 40, 0, false, () => [other], 1);
  assert.equal(east.cards[0].x, 30);
  assert.equal(east.cards[0].width, 295);
  assert.deepEqual(east.guides.map(g => [g.axis, g.at]), [["x", 325]]);
  const belowMin = snapResize([c], c.id, "e", -120, 0, false, () => [{ ...other, x: 225 }], 1);
  assert.equal(belowMin.cards[0].width, 200);
  assert.deepEqual(belowMin.guides, []);
  const locked = snapResize([c], c.id, "se", 40, 4, true, () => [other], 1);
  assert.ok(Math.abs(locked.cards[0].width / locked.cards[0].height - c.width / c.height) < 1e-10);
  assert.equal(locked.guides[0].at, 325);
  const minor = snapResize([c], c.id, "se", 40, 4, true, () => [{ x: 450, y: 290, width: 220, height: 160 }], 1);
  assert.equal(minor.cards[0].y + minor.cards[0].height, 290);
  assert.deepEqual(minor.guides.map(g => g.axis), ["y"]);
});
test("a tiled divider snaps within the group's width and respects the adjacent minimum size", () => {
  const pair = windows().slice(0, 2);
  const grouped = arrange(pair, ids(pair), "row", "group");
  const [a, b] = grouped, before = a.x + a.width;
  const reference = { x: before + 40, y: a.y - 152, width: 210, height: 136 };
  const result = snapResize(grouped, a.id, "e", 35, 0, false, () => [reference], 1);
  assert.equal(result.cards[0].width, a.width + 40);
  assert.equal(result.cards[1].x + result.cards[1].width, b.x + b.width);
  assert.equal(result.guides[0].at, reference.x);
  const limit = b.x + b.width - 200 - (b.x - before);
  const blocked = snapResize(grouped, a.id, "e", 500, 0, false, () => [{ ...reference, x: limit + 4 }], 1);
  assert.equal(blocked.cards[1].width, 200);
  assert.deepEqual(blocked.guides, []);
});
test("first run includes a launch zone and round-trips the current schema", () => {
  const fresh = emptyDocument();
  assert.equal(parseDocument(null).scene.cards[0].kind, "launcher");
  assert.deepEqual(parseDocument(fresh), fresh);
});
test("invalid archives are preserved by failing before any write", async () => {
  const all = windows(),
    stacked = arrange(all, ids(all.slice(0, 2)), "stack", "s"),
    doc = emptyDocument();
  for (const bad of [
    { ...doc, version: 2 },
    { ...doc, scene: { ...doc.scene, cards: [all[0], all[0]] } },
    { ...doc, scene: { ...doc.scene, cards: [{ ...all[0], x: NaN }] } },
    { ...doc, scene: { ...doc.scene, cards: stacked.map((c, i) => (i ? c : { ...c, x: 10000 })) } }
  ]) {
    assert.throws(() => parseDocument(bad));
    let writes = 0;
    const store = new DesktopStore(
      storageBridge(
        async () => {
          writes++;
        },
        async () => bad
      )
    );
    await store.load();
    assert.equal(store.ready, false);
    await store.flush();
    assert.equal(writes, 0);
  }
});
test("restoring a named layout creates a working copy and keeps an undo step", async () => {
  const store = new DesktopStore(storageBridge(async () => {}));
  await store.load();
  const all = windows();
  store.edit(all);
  const id = store.saveAs("项目现场");
  store.edit(all.slice(1));
  assert.equal(store.document.snapshots[0].scene.cards.length, 4);
  await store.openSnapshot(id);
  assert.equal(store.document.scene.cards.length, 4);
  assert.equal(store.canUndo, true);
  store.history(false);
  assert.equal(store.document.scene.cards.length, 3);
  store.history(true);
  assert.equal(store.document.scene.cards.length, 4);
  store.edit(all.slice(0, 2));
  store.history(false);
  assert.equal(store.document.scene.cards.length, 4);
  store.history(true);
  assert.equal(store.document.scene.cards.length, 2);
  store.updateSnapshot();
  assert.equal(store.document.snapshots[0].name, "项目现场");
  assert.equal(store.document.snapshots[0].scene.cards.length, 2);
  await store.flush();
});
test("serialized writes coalesce and a failed save prevents snapshot navigation until retry", async () => {
  const writes: number[] = [];
  let unlock!: () => void,
    fail = false;
  const store = new DesktopStore(
    storageBridge(async (data) => {
      if (fail) throw new Error("disk full");
      writes.push(parseDocument(data).scene.cards.length);
      if (writes.length === 1)
        await new Promise<void>((r) => {
          unlock = r;
        });
    })
  );
  await store.load();
  const all = windows();
  store.edit(all.slice(0, 1));
  store.edit(all.slice(0, 2));
  store.edit(all);
  assert.deepEqual(writes, [1]);
  unlock();
  await store.flush();
  assert.deepEqual(writes, [1, 4]);
  store.saveAs("现场");
  await store.flush();
  const id = store.document.active!;
  fail = true;
  store.edit(all.slice(0, 2));
  await assert.rejects(() => store.openSnapshot(id), /disk full/);
  assert.equal(store.document.scene.cards.length, 2);
  fail = false;
  await store.flush();
  await store.openSnapshot(id);
  assert.equal(store.document.scene.cards.length, 4);
});
