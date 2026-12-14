import test from "node:test";
import assert from "node:assert/strict";
import { emptyDocument, fit, initialWindowSize, intersects, makeCard, parseDocument, placeWindows, rectOf, type Scene, type Card } from "../src/web/layout.ts";
import { automaticWindow } from "../src/web/reconnect.ts";
import { arrangeVisible, canArrangeVisible, directionalTarget, withLibrary } from "../src/web/spatial.ts";

const size = { width: 1500, height: 900 };
const view = { x: 0, y: 0, zoom: 1 };
const card = (name: string, x: number, y: number, extra: Partial<Card> = {}): Card => ({
  ...makeCard("window", name, { x, y }), width: 520, height: 420, ...extra
});
const scene = (...cards: Card[]): Scene => ({ cards, view });

test("the library is a single local card with no native identity or launch target", () => {
  const previous = scene(card("IDE", 10, 96));
  const next = withLibrary(previous, size);
  const item = next.cards[1];
  assert.equal(item.kind, "library");
  assert.equal(next.view, previous.view);
  assert.equal(next.cards[0], previous.cards[0]);
  assert.ok(!intersects(next.cards[0], item));
  assert.equal(withLibrary(next, size), next);
  const document = { scene: next, snapshots: [], active: null, version: 1 };
  assert.deepEqual(parseDocument(document), document);
  assert.throws(() => parseDocument({ ...document, scene: scene(item, { ...item, id: "duplicate" }) }));
  assert.throws(() => parseDocument({ ...document, scene: scene({ ...item, instanceKey: "bad" }) }));
});

test("a fresh desk shares one column on narrow displays without relocating a customized launcher", () => {
  const seed = emptyDocument().scene;
  const [launcher, library] = withLibrary(seed, {width:2032, height:1069}).cards;
  assert.equal(launcher.x, library.x);
  assert.ok(launcher.y >= library.y + library.height);
  const [left, right] = withLibrary(seed, {width:2560, height:1398}).cards;
  assert.ok(left.x + left.width <= right.x);
  assert.equal(left.y, right.y);
  const moved = { ...seed.cards[0], x: 340 };
  assert.equal(withLibrary(scene(moved), size).cards[0], moved);
  const renamed = { ...seed.cards[0], name: "引擎工具" };
  assert.equal(withLibrary(scene(renamed), size).cards[0], renamed);
});

test("a fresh library and launcher fit at 1:1 across laptop, tall and wide work areas", () => {
  for (const [width, height] of [[980, 630], [1180, 846], [1280, 658], [1360, 790], [1440, 868], [1920, 990], [2400, 880]]) {
    const { cards, view } = withLibrary(emptyDocument().scene, { width, height });
    assert.equal(view.zoom, 1);
    const [tools, main] = cards.map(rectOf);
    assert.ok(!intersects(tools, main));
    assert.ok(main.width >= 920 && main.height >= 520);
    for (const r of [tools, main]) {
      assert.ok(r.x >= view.x + 24 && r.y >= view.y + 24);
      assert.ok(r.x + r.width <= view.x + width - 24 && r.y + r.height <= view.y + height - 24);
    }
    if (width >= 1280 && width < 2220 && height < 996) {
      assert.ok(main.x < tools.x && main.y === tools.y);
      assert.ok(!cards[0].collapsed);
    }
  }
});

test("successive automatic windows stay compact around the work area, even as focus moves", () => {
  for (const viewport of [{ width: 1440, height: 868 }, { width: 900, height: 1440 }]) {
    for (const follow of [false, true]) {
      const desk = withLibrary(emptyDocument().scene, viewport);
      const original = desk.cards.map(rectOf);
      const distant = card("Other workspace", 100000, -70000);
      for (let i = 0; i < 28; i++) {
        const choice = { id: String(i), app: "Tools", title: "Editor " + i,
          contentSize: { width: 434, height: 322 }, caption: { inset: 0, width: 110, height: 32 } };
        const window = automaticWindow(desk, viewport, choice);
        const withDistant = automaticWindow({ ...desk, cards: [...desk.cards, distant] }, viewport, choice);
        assert.deepEqual(rectOf(window), rectOf(withDistant));
        assert.deepEqual([window.width, window.height], [434, 322]);
        assert.ok(!original.some(r => intersects(window, r)));
        desk.cards.push(window);
        original.push(rectOf(window));
        if (follow) desk.view = { zoom: 1, x: window.x + (window.width - viewport.width) / 2,
          y: window.y + (window.height - viewport.height) / 2 };
      }
      assert.deepEqual(desk.cards.map(rectOf), original);
      assert.ok(fit(original, viewport.width, viewport.height).zoom > 0.38);
    }
  }
});

test("dragging preserves both small tools and clients larger than the display in world coordinates", () => {
  const client = { width: 420, height: 286 };
  assert.deepEqual(initialWindowSize(size, client, true), { width: 420, height: 316 });
  assert.deepEqual(initialWindowSize(size, { width: 2560, height: 1440 }, true), { width: 2560, height: 1470 });
  assert.deepEqual(initialWindowSize(size, undefined, true), initialWindowSize(size));
});

test("a batch of measured clients aligns by columns and retains every size, even similar ones", () => {
  const windows = [card("editor",0,0), card("browser",0,0,{width:540,height:460}),
    card("chat",0,0,{width:550,height:470})];
  const placed = placeWindows(windows, [], size, {x:640,y:420}, true, true);
  assert.deepEqual(placed.map(c=>[c.width,c.height]), windows.map(c=>[c.width,c.height]));
  assert.equal(placed[0].x, placed[2].x);
  assert.equal(placed[0].y, placed[1].y);
  assert.ok(placed[0].x + placed[2].width < placed[1].x && placed[0].y + placed[1].height < placed[2].y);
});

test("directional focus follows aligned neighbours, including offscreen nodes, and ignores hidden tabs", () => {
  const a = card("viewport", 0, 0), b = card("shader", 700, 0, { stack: "tabs" });
  const c = card("files", 700, 0, { stack: "tabs" }), d = card("logs", 220, 550);
  const e = card("output", 1900, 50, { collapsed: true });
  const s = scene(a,b,c,d,e);
  assert.equal(directionalTarget(s,size,a.id,"ArrowRight"),c);
  assert.equal(directionalTarget(s,size,a.id,"ArrowDown"),d);
  assert.equal(directionalTarget(s,size,c.id,"ArrowRight"),undefined);
  assert.equal(directionalTarget(s,size,a.id,"ArrowLeft"),undefined);
  assert.equal(directionalTarget(scene(a,b,c,d,{ ...e, collapsed:false }),size,c.id,"ArrowRight")?.id,e.id);
});

test("dock and map use the original window center regardless of label or scale", () => {
  const app = card("output", 480, 490, { collapsed: true });
  assert.deepEqual(rectOf(app), { x: 480, y: 490, width: 520, height: 420 });
  assert.deepEqual(rectOf(app), rectOf({ ...app, collapsed:false, name: "材质与着色器编辑器 · 场景" }));
  const zone = { ...makeCard("launcher", "Tools", app), collapsed: true };
  assert.equal(rectOf(zone).height, 36);
});

test("visible arrange translates groups intact, leaving pinned and distant windows untouched", () => {
  const original = scene(card("assets",0,0,{pinned:true}),card("notes",4000,30),
    card("engine",200,80,{bundle:"work"}),card("details",752,80,{bundle:"work"}),card("ide",250,100));
  assert.equal(canArrangeVisible(original, size), true);
  assert.equal(canArrangeVisible(scene(...original.cards.slice(0, 4)), size), false);
  const result = arrangeVisible(original, size);
  const [a,b,c,d,e] = result.cards;
  assert.equal(a, original.cards[0]);
  assert.equal(b, original.cards[1]);
  assert.equal(d.x - c.x, 552);
  assert.equal(d.y, c.y);
  assert.equal(c.x === original.cards[2].x, false);
  for (const fixed of [a,b,e]) assert.ok(!intersects(fixed,c) && !intersects(fixed,d));
  assert.deepEqual(result.cards.map(c=>[c.width,c.height]),original.cards.map(c=>[c.width,c.height]));
  assert.equal(original.cards[2].x, 200);
});
