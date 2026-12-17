import test from "node:test";
import assert from "node:assert/strict";
import { emptyDocument, fit, initialWindowSize, intersects, makeCard, parseDocument, placeWindows, rectOf, type Scene, type Card } from "../src/web/layout.ts";
import { automaticWindow } from "../src/web/reconnect.ts";
import { arrangeVisible, bearingPanels, canArrangeVisible, directionalTarget, groupHeaderSlot, nearestCard, nativeView, offscreenTargets, waypointLayout, waypointName, withLibrary } from "../src/web/spatial.ts";
import { intersection, uncovered } from "../src/web/panSurfaces.ts";

test("small navigation labels distinguish windows with a shared folder prefix", () => {
  assert.equal(waypointName("D:\\Scenes\\Build 1\\"), "Build 1");
  assert.equal(waypointName("\\\\studio.example\\Scenes\\Build 2"), "Build 2");
  assert.equal(waypointName("D:\\"), "D:\\");
  assert.equal(waypointName("Notes \\ Lighting"), "Notes \\ Lighting");
});

test("the group menu moves into a free gap above its members even with overlapping applications", () => {
  const band = { x:100, y:363, width:940, height:60 };
  const editor = { x:114, y:102, width:420, height:307 };
  const log = { ...editor, x:913 };
  assert.deepEqual(groupHeaderSlot(band, [log, editor], .7), { offset:434, width:379 });
  assert.deepEqual(groupHeaderSlot(band, [log, {...editor, y:423}], .7), { offset:0, width:813 });
  assert.deepEqual(groupHeaderSlot(band, [band], .7), { offset:0, width:940 });
});

test("the widget handoff never transfers the toolbar, viewport overlays or already covered pixels", () => {
  const card = { x:-24, y:12, width:144, height:140 };
  const visible = intersection(card, { x:0, y:52, width:180, height:150 })!;
  assert.deepEqual(visible, { x:0, y:52, width:120, height:100 });
  const masks = [{ x:12, y:68, width:50, height:60 }, { x:30, y:88, width:60, height:44 }];
  const parts = uncovered(visible, masks);
  assert.equal(parts.reduce((total, r) => total + r.width*r.height, 0), 12000 - 3000 - 2640 + 32*40);
  for (const r of parts) {
    assert.deepEqual(intersection(r, visible), r);
    assert.equal(masks.some(m => intersection(m, r)), false);
    assert.equal(parts.some(o => r !== o && intersection(o, r)), false);
  }
  assert.deepEqual(uncovered(visible, [card]), []);
  assert.deepEqual(uncovered(visible, [{ ...card, x:120 }]), [visible]);
});

const size = { width: 1500, height: 900 };
const view = { x: 0, y: 0, zoom: 1 };
const card = (name: string, x: number, y: number, extra: Partial<Card> = {}): Card => ({
  ...makeCard("window", name, { x, y }), width: 520, height: 420, ...extra
});
const scene = (...cards: Card[]): Scene => ({ cards, view });

test("zoom return uses the foremost visible card or the nearest edge and preserves original geometry", () => {
  const ide = card("IDE", -380, 100, { width: 2000 });
  const dialog = card("Options", 40, 180, { width: 270 });
  const docs = card("Docs", 1700, 40);
  assert.equal(nearestCard([ide, dialog, docs], { x: 100, y: 215 }), dialog);
  assert.equal(nearestCard([ide, dialog, docs], { x: 1640, y: 220 }), ide);
  assert.equal(nearestCard([ide, dialog, docs], { x: 1680, y: 220 }), docs);
  assert.deepEqual(nativeView(ide, size), { x: -130, y: -140, zoom: 1 });
  assert.equal(nearestCard([], { x: 0, y: 0 }), undefined);
});

test("navigation rays follow diagonals, skip the map and leave room between targets", () => {
  const right = card("Tools", 2400, -40);
  const corner = card("Corner", 2600, 1630);
  const left = card("Notes", -910, 720);
  const behind = card("Distant", 3500, 2250);
  const clip = { x:0, y:0, width:2000, height:1200 };
  const markers = offscreenTargets([behind, left, corner, right, card("Visible",100,100)], clip, size, "bottom-right", true);
  assert.equal(markers.length, 4);
  for (const marker of markers) {
    const { card: target, x, y, width, height, angle } = marker;
    const direction = Math.atan2(target.y + target.height / 2 - 600, target.x + target.width / 2 - 1000);
    assert.ok(Math.abs(angle-direction)<1e-9);
    if (target !== behind) assert.ok(Math.abs(Math.atan2(y + height / 2 - 450, x + width / 2 - 750) - direction)<1e-9);
    assert.ok(x >= 11 && y >= 11 && y + height <= 821 && x + width <= 1489);
    assert.ok(!intersects(marker, { x:1272, y:766, width:216, height:122 }));
    assert.ok(markers.every(other => other === marker || !intersects(marker, other)));
  }
});

test("a crowded edge shows every window and the group with its own direction", () => {
  const clip = { ...view, ...size };
  const east = Array.from({length:38}, (_,i) => card("项目 " + i, 1800+i*260, 240, i<6
    ? { bundle:"test", bundleName:"构建" } : {}));
  for (const screen of [size, {width:720, height:510}, {width:430, height:300}]) {
    const labels = offscreenTargets(east, clip, screen, "bottom-right", true);
    assert.equal(new Set(labels.map(m => m.label)).size, 39);
    assert.deepEqual(labels.find(m => m.label === "构建")!.group, east.slice(0,6));
    const panels = bearingPanels(labels);
    assert.ok(panels.length < 10, "a crowded edge needs only a few native cutouts");
    assert.deepEqual(new Set(panels.flatMap(p => p.labels)), new Set(labels));
    for (const p of panels) {
      assert.ok(panels.every(other => other === p || !intersects(p, other)));
      assert.ok(p.labels.every(m => p.x <= m.x && p.y <= m.y &&
        p.x + p.width >= m.x + m.width && p.y + p.height >= m.y + m.height));
    }
    for (const label of labels) {
      assert.equal(label.angle, 0);
      assert.ok(label.x >= 11 && label.x + label.width <= screen.width - 11 && label.y >= 11 &&
        label.y + label.height <= screen.height - 79);
      assert.ok(labels.every(m => m === label || !intersects(label,m)));
      assert.equal(intersects(label,{x:screen.width-172,y:screen.height-100,width:158,height:88}),false);
    }
  }
});

test("a neighbouring destination entering the view doesn't move an existing navigation target", () => {
  const items = Array.from({ length: 24 }, (_,i) => card("工具 " + i, 1800 + i * 280, 240,
    i >= 18 ? { bundle: "tools", bundleName: "工具组" } : {}));
  const clip = { ...view, ...size };
  const before = offscreenTargets(items, clip, size, "bottom-right");
  const next = offscreenTargets(items, { ...clip, x: 580 }, size, "bottom-right", false, undefined, before);
  assert.equal(next.length, before.length - 1);
  assert.deepEqual(next.map(({ label, x, y }) => [label, x, y]), before.slice(1).map(({ label, x, y }) => [label, x, y]));
  const moved = offscreenTargets(items, clip, size, "top-right", false, undefined, next);
  const map = { x: size.width - 230, y: 12, width: 216, height: 122 };
  assert.equal(moved.length, before.length);
  assert.ok(moved.every(a => !intersects(map, a) && moved.every(b => b === a || !intersects(a, b))));
  const left = offscreenTargets(items, { ...clip, x: 9800 }, size, "bottom-right", false, undefined, moved);
  assert.equal(left.length, before.length);
  assert.ok(left.every(b => b.x < size.width / 2 && Math.cos(b.angle) < -.99));
});

test("Win labels clear the arrows, minimap and dock in the visible part of each window", () => {
  const view = { x: -600, y: 40, width: 2880, height: 1700, zoom: .5 };
  const slot = waypointLayout(view, [{ x: 100, y: 806, width: 168, height: 32 }], "bottom-right");
  const left = { x: -1000, y: 40, width: 980, height: 2100 };
  const right = { ...left, x: 1960 };
  assert.deepEqual(slot(left), { left: 690, top: (806 - 19) * 2, width: 208 });
  assert.deepEqual(slot(right), { left: 160, top: (850 - 12 - 122 - 19) * 2, width: 148 });
  assert.equal(slot({ ...right, y: 1500 }), undefined);
  const dock = waypointLayout(view, [], undefined, true);
  assert.equal(dock(left)?.top, (850 - 68 - 19) * 2);
  assert.equal(dock({ ...left, width: 500 })?.width, 38);
});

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

test("admission preserves small tools and fits oversized clients inside the visible canvas", () => {
  const client = { width: 420, height: 286 };
  assert.deepEqual(initialWindowSize(size, client, true), { width: 420, height: 316 });
  assert.deepEqual(initialWindowSize(size, { width: 2560, height: 1440 }, true), { width: 1452, height: 847 });
  for (const viewport of [size, { width: 620, height: 430 }, { width: 870, height: 1560 }]) {
    for (const content of [undefined, client, { width: 900, height: 2400 }, { width: 3300, height: 1500 }]) {
      for (const inset of [0, 28, 41]) {
        const card = initialWindowSize(viewport, content, true, inset);
        assert.ok(card.width <= viewport.width - 48 && card.height <= viewport.height - 48);
        if (content && card.width > 200 && card.height > 136) {
          assert.ok(Math.abs(card.width / content.width - (card.height - inset) / content.height) < .003);
        }
      }
    }
  }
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
