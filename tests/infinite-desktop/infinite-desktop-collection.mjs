import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function checkCollection({ app, cdp, click, control, disposeApplications, fixture, fixtureCommand,
  helperPid, observations, run, steps, wait }) {
  assert.equal(process.env.USERNAME, "WDAGUtilityAccount", "Windows Sandbox only");
  const model = () => JSON.parse(fs.readFileSync(path.join(run, "electron", "com.mangoo.infinite-desktop", "layout.json"), "utf8"));
  const clients = () => model().scene.cards.filter(c => c.kind === "window");
  const bounds = () => clients().map(({ id, x, y, width, height }) => [id, x, y, width, height]);
  const docked = () => cdp.evalJson("document.querySelectorAll('[data-dock-id]').length");
  const ready = (expr, label) => wait(() => cdp.evalJson(expr), label);
  const capture = async name => {
    await delay(350);
    await fixtureCommand("capture-workspace", String(app.pid), name);
  };
  const key = async (key, modifiers = 0) => {
    const enter = key === "Enter";
    for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", {
      type, key, modifiers, code: enter ? key : "Key" + key.toUpperCase(),
      windowsVirtualKeyCode: enter ? 13 : key.toUpperCase().charCodeAt(0),
      ...(enter && type === "keyDown" ? { text: "\r", unmodifiedText: "\r" } : {})
    });
  };
  const focusCanvas = async () => {
    const gap = await cdp.evalJson(`(() => {
      const c = document.querySelector('.infd-canvas'), r = c.getBoundingClientRect();
      for (let y = r.y + 12; y < r.bottom - 45; y += 10) for (let x = r.left + 20; x < r.right - 40; x += 30) {
        const hit = document.elementFromPoint(x,y);
        if (hit === c || hit.matches('.infd-world')) return { x, y };
      }
    })()`);
    assert.ok(gap, "blank canvas area");
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", {
      type, ...gap, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1
    });
    await ready("document.activeElement.matches('.infd-canvas')", "canvas focus");
  };

  const count = 28;
  const start = Date.now();
  await wait(() => clients().length === 1, "first editor auto-captured");
  const roles = ["Materials", "Lightmass", "World Outliner", "Shader Graph", "Reference", "Engine Log"];
  for (let i = 1; i < count; i++) {
    const folder = path.join(run, "window" + i);
    fs.mkdirSync(folder);
    const title = roles[i % roles.length] + " " + String(i).padStart(2, "0");
    const child = spawn(fixture, [title, folder], { stdio: "ignore" });
    disposeApplications.push(() => { if (child.exitCode === null) child.kill(); });
    await delay(185);
  }
  await wait(() => clients().length === count, "automatic collection of all independent documents", 47000);
  observations.accepted = clients().length;
  observations.collectionMs = Date.now() - start;
  const original = bounds();
  assert.equal(new Set(original.map(row => row[0])).size, count);
  await fixtureCommand("activate-host", String(app.pid));
  const pid = await wait(helperPid, "workspace helper");
  await delay(500);
  const nativeWidths = await cdp.evalJson(`Array.from(document.querySelectorAll('[data-caption-controls="native"]'), el =>
    [el.closest('[data-card]').dataset.card, Math.round(el.getBoundingClientRect().width * devicePixelRatio)])`);
  await fixtureCommand("sample-overview", String(pid));
  observations.click = Date.now();
  await click("button", "查看全部");
  await cdp.send("Input.dispatchMouseEvent", { type:"mouseMoved", x:8, y:55, button:"none" });
  await ready("!document.querySelector('[data-zooming]') && document.querySelectorAll('[data-window-slot]').length===28",
    "all editor windows on screen");
  observations.rendered = Date.now();
  observations.overview = await cdp.evalJson("Number(document.querySelector('.infd-canvas').dataset.zoom)");
  await ready("!!document.querySelector('[data-native-surface] [data-projected-strip]')", "first composited controls");
  observations.controlsMs = Date.now() - observations.click;
  await ready(`document.querySelectorAll('[data-native-surface] [data-projected-strip]').length === ${count}`,
    "every control strip shares its document projection");
  observations.completeMs = Date.now() - observations.click;
  await capture("many");

  const file = path.join(control, "overview.csv");
  await wait(() => fs.existsSync(file), "captions sampled");
  const frames = fs.readFileSync(file, "utf8").trim().split(/\r?\n/).map(line => {
    const [time, ...entries] = line.split(",");
    const widths = entries.filter(Boolean).map(r => Number(r.split(" ")[2]));
    return { at: Number(time) - observations.click, widths };
  });
  const before = frames[0].widths;
  const after = frames.at(-1).widths;
  const expected = await cdp.evalJson(`Array.from(document.querySelectorAll('[data-projected-strip]'), el => {
    const r = el.getBoundingClientRect();
    const hits = Array.from(el.querySelectorAll('button'), b => {
      const p = b.getBoundingClientRect();
      return !b.disabled && document.elementFromPoint(p.x + p.width/2, p.y + p.height/2)?.closest('button') === b;
    });
    return { id:el.closest('[data-card]').dataset.card, box:[r.x,r.y,r.width,r.height].map(n => Math.round(n*devicePixelRatio)), hits };
  })`);
  assert.equal(expected.length, count);
  const cap = Math.max(...expected.map(entry => entry.box[2]));
  assert.ok(before.length > 0 && before.every(w => nativeWidths.some(([,width]) => Math.abs(w-width)<=1)),
    "the native buttons match their 100% hit areas");
  const widths = new Map(expected.map(({id,box}) => [id,box[2]]));
  for (const [id,width] of nativeWidths) assert.ok(Math.abs(widths.get(id)-width)<=1, "each strip keeps its physical width");
  assert.equal(after.length, 0, "no duplicate native strips above the shared projection");
  const stale = frames.filter(r => r.widths.length > before.length && r.widths.some(w => w > cap + 1));
  assert.equal(stale.length, 0, "existing captions travel before new controls are added");
  for (const entry of expected) assert.deepEqual(entry.hits, [true,true,true], "each strip has three working targets");
  await fixtureCommand("check-overview-controls", String(app.pid), ...expected.map(entry => entry.box.join(",")));
  const pixels = fs.readFileSync(path.join(control, "overview-controls.csv"), "utf8").trim().split(/\r?\n/)
    .map(row => row.split(",").map(Number));
  assert.equal(pixels.length, count);
  assert.ok(pixels.every(row => row.length === 3 && row.every(n => n > 48)), "all glyphs visible at their physical targets");
  observations.captionCount = pixels.length;
  const geometry = await cdp.evalJson(`Array.from(document.querySelectorAll('[data-window-slot]'), node => {
    const { x, y, right, bottom } = node.getBoundingClientRect();
    return { x, y, right, bottom, inside: x >= 0 && y >= 0 && right <= innerWidth && bottom <= innerHeight };
  })`);
  assert.ok(geometry.every(r => r.inside));
  for (const [i, r] of geometry.entries()) for (const other of geometry.slice(0, i))
    assert.ok(other.right < r.x || r.right < other.x || other.bottom < r.y || r.bottom < other.y);
  await capture("many-settled");
  steps.push("Collected 28 windows, checked disjoint projected regions and positions of existing caption controls");

  await focusCanvas();
  await key("s", 2);
  await ready("!!document.querySelector('#infd-name input:focus')", "save layout via Ctrl+S");
  await cdp.send("Input.insertText", { text: "Lighting review" });
  await key("Enter");
  await wait(() => model().snapshots.length === 1, "new layout saved");
  await ready("!document.querySelector('#infd-name')", "save dialog exits");
  const minimize = async show => {
    await focusCanvas();
    await key("a", 2);
    await ready("!!document.querySelector('button[aria-label=最小化所选窗口]')", "all selected");
    if (show) await capture("many-selected");
    await key("m");
    await wait(async () => await docked() === count + 1, "clients and library minimized");
  };
  await minimize(true);
  await capture("many-dock");
  await click("button", "撤销最小化");
  await wait(async () => await docked() === 0 && clients().every(c => !c.collapsed), "bulk undo");
  assert.deepEqual(bounds(), original);
  steps.push("Saved the layout, minimized the selection and undid the whole operation without moving a document");

  await minimize(false);
  observations.dockCount = await docked();
  await click("button", "下一页窗口");
  await ready("document.querySelector('.infd-dock-list').scrollLeft>100", "dock scrolls");
  await click("button", "查找最小化的窗口");
  await ready("!!document.querySelector('#infd-menu input:focus')", "dock search accepts input");
  await cdp.send("Input.insertText", { text: "＃３" });
  await ready("document.querySelector('#infd-results [aria-selected=true]')?.innerText.includes('#3')", "full-width ordinal");
  observations.numberThree = await cdp.evalJson("document.querySelector('#infd-results [aria-selected=true]').ariaLabel");
  await capture("many-search");
  await key("Enter");
  await wait(async () => await docked() === count && clients().filter(c => !c.collapsed).length === 1, "one client restored");
  assert.equal(clients().find(c => !c.collapsed).name, observations.numberThree);
  const byId = (a, b) => a[0].localeCompare(b[0]);
  assert.deepEqual(bounds().sort(byId), original.slice().sort(byId));
  assert.ok(model().snapshots[0].scene.cards.every(c => c.kind !== "window" || !c.collapsed));
  await capture("many-restored");
  steps.push("Paged through the dock, restored only #3 via search and preserved the saved layout");
}
