import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const output = path.join(root, ".tmp/infd-operation-review");
const fixturePath = path.relative(root, path.join(here, "interaction-fixture.jsx")).replaceAll("\\", "/");

async function start() {
  const { build, preview } = await import("vite");
  const { default: electron } = await import("electron");
  await fs.mkdir(output, { recursive: true });
  await fs.writeFile(
    path.join(output, "index.html"),
    '<!doctype html><meta charset=utf-8><style>html,body,#root{height:100%;margin:0}</style><div id=root></div><script type=module src="/' +
      fixturePath +
      '"></script>',
  );
  const config = {
    root: output,
    configFile: false,
    logLevel: "error",
    cacheDir: path.join(output, "vite-cache"),
    esbuild: { jsx: "automatic" },
    resolve: { alias: { ["/" + fixturePath]: path.join(here, "interaction-fixture.jsx") } },
  };
  await build(config);
  const server = await preview({ ...config, preview: { host: "127.0.0.1", port: 0 } });
  try {
    const main = path.join(output, "electron.cjs");
    await fs.writeFile(
      main,
      "const {app} = require('electron');app.disableHardwareAcceleration();app.setPath('userData',require('path').join(__dirname,'profile'));app.whenReady().then(()=>import(" +
        JSON.stringify(import.meta.url) +
        ")).catch(e=>{console.error(e);app.exit(1)})",
    );
    const child = spawn(electron, [main, server.resolvedUrls.local[0]], { windowsHide: true, stdio: "inherit" });
    const [code] = await once(child, "exit");
    process.exitCode = code ?? 1;
  } finally {
    await server.close();
  }
}

async function inspect() {
  const { app, BrowserWindow } = await import("electron");
  const win = new BrowserWindow({
    width: 1360,
    height: 840,
    useContentSize: true,
    show: false,
    webPreferences: { offscreen: true, backgroundThrottling: false },
  });
  const wc = win.webContents,
    url = process.argv.at(-1);
  wc.debugger.attach();
  const run = (expression) => wc.executeJavaScript(expression);
  const cmd = (name, data) => wc.debugger.sendCommand(name, data);
  const q = JSON.stringify;
  const rows = [];
  let actions = [];
  async function until(check, message) {
    for (let count = 0; count < 45; count++) {
      if (await run(check)) return;
      await pause(60);
    }
    throw Error(message + " / " + (await run("document.body.innerText")));
  }
  async function screenshot(name) {
    // Capture the settled geometry, including the last composited popup frame.
    if (name.startsWith("review-")) {
      await run(`new Promise(resolve => requestAnimationFrame(() => {
        const transitions = document.getAnimations().filter(a => a.effect?.getComputedTiming().endTime < 600);
        Promise.allSettled(transitions.map(a => a.finished)).then(() => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }))`);
    }
    await fs.writeFile(path.join(output, name + ".png"), (await wc.capturePage()).toPNG());
  }
  async function reset(doc, mode = "") {
    await run(doc ? "sessionStorage.setItem('layout'," + q(JSON.stringify(doc)) + ")" : "sessionStorage.clear()");
    await win.loadURL(url + "?mode=" + mode);
    await until("!!document.querySelector('.infd-toolbar button:not(:disabled)')", "workspace ready");
    await pause(120);
  }
  const el = (selector) => "document.querySelector(" + q(selector) + ")";
  const ctl = (name) =>
    "[...document.querySelectorAll(document.querySelector('[data-overlay-state=open]:has(button)')?'[data-overlay-state=open] button':'button')].find(b=>b.checkVisibility() && (b.ariaLabel===" +
    q(name) +
    " || b.title===" +
    q(name) +
    " || b.textContent.trim()===" +
    q(name) +
    "))";
  async function point(expr, rx = 0.5, ry = 0.5) {
    const result = await run(
      "(()=>{const e=(" +
        expr +
        ");if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width*" +
        rx +
        ",y:r.y+r.height*" +
        ry +
        "}})()",
    );
    assert(result, "missing " + expr + " / " + (await run("document.body.innerText")));
    return result;
  }
  const mouse = (type, point, extra = {}) => cmd("Input.dispatchMouseEvent", { type, ...point, ...extra });
  async function clickPoint(p, button = "left", modifiers = 0, clickCount = 1) {
    await mouse("mouseMoved", p, { modifiers });
    await mouse("mousePressed", p, { button, buttons: button === "right" ? 2 : 1, clickCount, modifiers });
    await mouse("mouseReleased", p, { button, clickCount, modifiers });
    await pause(165);
  }
  async function at(selector, button = "left", rx = 0.5, ry = 0.5, modifiers = 0) {
    actions.push(button + " " + selector);
    await until("!document.querySelector('[data-overlay-state=closing]')", "finish popup transition");
    await clickPoint(await point(el(selector), rx, ry), button, modifiers);
  }
  async function click(name) {
    actions.push(name);
    await until("!!(" + ctl(name) + ")", "visible " + name);
    assert.equal(await run("(" + ctl(name) + ").disabled"), false, "disabled " + name);
    await until("!document.querySelector('[data-overlay-state=closing]')", "finish popup transition");
    let p = await point(ctl(name));
    for (let frame = 0; frame < 12; frame++) {
      await pause(28);
      const next = await point(ctl(name));
      if (Math.abs(next.x - p.x) + Math.abs(next.y - p.y) < 0.15) break;
      p = next;
    }
    const hit = await run("(" + ctl(name) + ").contains(document.elementFromPoint(" + p.x + "," + p.y + "))");
    assert(
      hit,
      "covered " +
        name +
        " by " +
        (await run("document.elementFromPoint(" + p.x + "," + p.y + ")?.outerHTML.slice(0,200)")),
    );
    await clickPoint(p);
  }
  async function key(keyCode, modifiers = []) {
    actions.push([...modifiers, keyCode].join("+"));
    wc.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    if (keyCode === "Enter" && (await run("document.activeElement.matches('input,[data-dock-id]')")))
      wc.sendInputEvent({ type: "char", keyCode: "\r" });
    wc.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    await pause(170);
  }
  async function text(value) {
    await cmd("Input.insertText", { text: value });
    await pause(65);
  }
  const menu = async (top, label) => {
    await click(top);
    await click(label);
  };
  async function more(name, label) {
    await until("!document.querySelector('.infd-canvas[data-zooming]')", "camera reached the card");
    await click("更多操作 · " + name);
    await until("!!document.querySelector('[data-overlay-state=open]#infd-menu,[data-overlay-state=open] #infd-menu')", "card menu is open");
    await click(label);
  }
  const saved = () => run("fixture.saved");
  const cards = async () => (await saved())?.scene.cards ?? [];
  const selected = () => run("[...document.querySelectorAll('[data-card][data-selected=true]')].map(e=>e.ariaLabel)");
  const body = () => run("document.body.innerText");
  const status = async (s) => assert((await body()).includes(s), "expected " + s);
  const windows = ["Editor", "Files", "Notes"].map((title, i) => ({
    id: "w" + i,
    app: i === 1 ? "explorer" : "app" + i,
    title,
  }));
  async function add(choice = windows) {
    await run("fixture.choices=" + q(choice));
    await click("收纳窗口");
    await until("!document.querySelector('.infd-canvas[data-zooming]')", "the newly collected windows finish moving into view");
  }
  async function name(value) {
    await key("A", ["control"]);
    await text(value);
    await key("Enter");
  }
  const tileSelector = "[data-tile]";
  const base = (kind, id, x, y, extras = {}) => ({
    id,
    kind,
    name: id,
    x,
    y,
    width: 260,
    height: 165,
    pinned: false,
    ...extras,
  });
  const doc = (list, view = { x: 0, y: 0, zoom: 1 }) => ({
    version: 1,
    active: null,
    snapshots: [],
    scene: { cards: list, view },
  });
  async function scenario(id, test) {
    actions = [];
    try {
      await reset();
      await test();
      await fs.rm(path.join(output, id + ".png"), { force: true });
      rows.push({ id, result: "pass", actions });
      console.log("PASS", id);
    } catch (error) {
      rows.push({ id, result: "failed", actions, error: error.message });
      console.log("FAIL", id, error.message);
      console.log("Browser state", await run("JSON.stringify({picked:fixture.layoutKeys,cards:fixture.saved?.scene.cards.length,surfaces:fixture.surfaces.at(-1),visibility:document.visibilityState,focus:document.activeElement?.outerHTML.slice(0,90)})"));
      try {
        await screenshot(id);
      } catch (captureError) {
        console.error("Could not capture the failed scenario:", captureError.message);
      }
    }
    await fs.writeFile(
      path.join(output, "matrix.json"),
      JSON.stringify(
        { suite: "Real Chromium hit-testing and input, controlled bridge; no OS input forwarding measured.", rows },
        null,
        2,
      ),
    );
  }
  await win.loadURL(url);
  const worldPoint = point => run(`(() => {
    const root=document.querySelector('.infd-canvas'), r=root.getBoundingClientRect();
    const p=${q(point ?? null)};
    return { x:+root.dataset.viewX+(p ? p.x-r.left : r.width/2)/root.dataset.zoom,
      y:+root.dataset.viewY+(p ? p.y-r.top : r.height/2)/root.dataset.zoom };
  })()`);
  const centered = async expected => {
    const actual = await worldPoint();
    assert(Math.hypot(expected.x-actual.x, expected.y-actual.y)<1,
      "center " + JSON.stringify({actual,expected}));
  };
  await scenario("wheel-interpolation-brake-and-native-anchor", async () => {
    const work = [
      base("window", "Asset", 44, 80, { width: 720, height: 500, instanceKey: "a".repeat(64) }),
      base("library", "Library", 780, 80, { width: 1080, height: 720 }),
    ];
    const view = { x: -45, y: -78, zoom: .84 };
    await reset(doc(work, view), "composite");
    await until("!!fixture.zoomWheel && fixture.surfaces.at(-1)?.length===1", "native zoom available");
    const samples = await run(`(async () => {
      const root = document.querySelector('.infd-canvas'), bounds = root.getBoundingClientRect();
      const point = {x: bounds.x + 300, y: bounds.y + 236};
      const wheel = deltaY => fixture.zoomWheel({...point, deltaY, held:true});
      const zoom = () => Number(root.dataset.zoom);
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const series = [zoom()];
      wheel(-112);
      root.dispatchEvent(new WheelEvent('wheel', {bubbles:true, cancelable:true, metaKey:true,
        clientX:point.x, clientY:point.y, deltaY:-112}));
      for (let i = 0; i < 20; i++) {
        await frame();
        series.push(zoom());
      }
      const held = zoom();
      const readout = document.querySelector('.infd-titlebar-scale').textContent;
      const saved = fixture.saved.scene.view.zoom;
      fixture.zoomWheel({end:true});
      const returning = [];
      for (let i = 0; i < 50; i++) {
        await frame();
        returning.push(zoom());
        if (!root.dataset.zooming && zoom() === 1) break;
      }
      return {series, held, readout, saved, returning, reduced: matchMedia('(prefers-reduced-motion: reduce)').matches};
    })()`);
    assert(Math.abs(samples.held - view.zoom * Math.exp(112 * .002)) < .001, "no dead zone or duplicate DOM input");
    assert.equal(samples.readout, Math.round(samples.held * 100) + "%");
    assert.equal(samples.saved, view.zoom, "no transient magnitude in the saved layout");
    assert.equal(samples.returning.at(-1), 1);
    if (!samples.reduced) {
      assert(samples.series.some(z => z > view.zoom && z < 1), "animated intermediate poses");
      assert(samples.returning.some(z => z < samples.held && z > 1), "animation on release");
    }
    await until("fixture.saved.scene.view.zoom===1","only the final 1:1 view was saved");
    await run("for (const deltaY of [-40,-190]) { const b=document.querySelector('.infd-canvas').getBoundingClientRect(); fixture.zoomWheel({x:b.x+300, y:b.y+236, deltaY, held:true}); }");
    await until("Math.abs(+document.querySelector('.infd-canvas').dataset.zoom - Math.exp(.46)) < .001", "continued through 150%");
    assert.equal((await saved()).scene.view.zoom,1);
    await run("fixture.zoomWheel({end:true})");
    await until("!document.querySelector('[data-zooming]') && +document.querySelector('.infd-canvas').dataset.zoom===1", "return from above 150%");
    const after = (await saved()).scene.view;
    assert.equal(after.zoom, 1);
    for (const [axis, offset] of [["x", 300], ["y", 236]]) {
      assert(Math.abs(after[axis] + offset / after.zoom - view[axis] - offset / view.zoom) < .01);
    }
    assert.deepEqual(await cards(), work);
    await click("工作区");
    await until("!fixture.zoomWheel", "menu suspends Win+wheel");
    await key("Escape");
    await until("!!fixture.zoomWheel", "resume Win+wheel after menu");
    for (const [deltaY, count] of [[120, 3], [-120, 2]]) {
      await reset(doc(work), "composite");
      await until("!!fixture.zoomWheel", "native zoom available at 100%");
      const pulse = "fixture.zoomWheel({x:300, y:236, deltaY:" + deltaY + "})";
      for (let i = 1; i < count; i++) {
        await run(pulse);
        await pause(40);
        const displayed = await run("+document.querySelector('.infd-canvas').dataset.zoom");
        assert(deltaY > 0 ? displayed < 1 : displayed > 1, "each step moves through 50–150%");
        assert.equal((await saved()).scene.view.zoom, 1);
      }
      await run(pulse);
      await until("Math.abs(+document.querySelector('.infd-canvas').dataset.zoom - Math.exp(" + (-deltaY * count * .002) + ")) < .001", "full continuous scale before release");
      await until("!document.querySelector('[data-zooming]') && +document.querySelector('.infd-canvas').dataset.zoom === 1", "return after idle");
      assert.equal((await saved()).scene.view.zoom, 1);
    }
  });
  await scenario("release-zoom-control-interruption-and-reduced-motion", async () => {
    const initial = doc([
      base("window", "Editor", 40, 50, { width:860, height:580, instanceKey:"a".repeat(64) }),
      base("library", "Library", 960, 50, { width:960, height:680 }),
    ]);
    await reset(initial, "composite");
    await until("!!fixture.zoomWheel && fixture.surfaces.at(-1)?.[0]?.mirror===false", "1:1 surface");
    const scale = "+document.querySelector('.infd-canvas').dataset.zoom";
    const sendCtrl = type => cmd("Input.dispatchKeyEvent", { type, key: "Control", code: "ControlLeft",
      windowsVirtualKeyCode:17, modifiers:type === "keyDown" ? 2 : 0 });
    const hit = await point(el(".infd-canvas"), .41, .44);
    const anchor = {x:Math.round(hit.x),y:Math.round(hit.y)};
    await sendCtrl("keyDown");
    await mouse("mouseWheel", anchor, { modifiers:2, deltaX:0, deltaY:120 });
    await sendCtrl("keyUp");
    await pause(150);
    assert.equal(await run(scale), 1, "Ctrl+wheel leaves the canvas unchanged");
    assert.equal(await run("fixture.surfaces.at(-1)[0].mirror"),false);
    await run("fixture.zoomWheel("+q({...anchor,deltaY:120,held:true})+")");
    await pause(380);
    assert(Math.abs(await run(scale) - Math.exp(-.24)) < .001, "Win still down after the idle threshold");
    assert.equal((await saved()).scene.view.zoom,1);
    assert.equal(await run("fixture.surfaces.at(-1)[0].mirror"),true);
    await screenshot("review-zoom-held");
    const editorCenter = { x: 470, y: 340 };
    await run("fixture.zoomWheel("+q({...anchor,end:true})+")");
    await until("!document.querySelector('[data-zooming]') && fixture.surfaces.at(-1)[0]?.mirror===false","1:1 after key up");
    assert.equal(await run(scale),1);
    await centered(editorCenter);
    assert.deepEqual((await saved()).scene.cards, initial.scene.cards);
    await screenshot("review-zoom-settled");
    await run("fixture.zoomWheel({x:440,y:410,deltaY:475,held:true})");
    await until(scale+" < .39","deep zoom before hand pan");
    await pause(120);
    await drag(anchor, {x:anchor.x+28,y:anchor.y+31}, {button:"middle"});
    assert.equal((await saved()).scene.view.zoom,1,"panning inside a held wheel gesture saves no fractional scale");
    assert(await run(scale) < .39, "pan retains the held view");
    const releaseAt = await point(el("[data-card=Library]"), .25, .55);
    await run("fixture.zoomWheel(" + q({ end:true, ...releaseAt }) + ")");
    await until(scale+" === 1 && !document.querySelector('[data-zooming]')","release after panning");
    const afterPan=(await saved()).scene;
    await centered({ x: 1440, y: 390 });
    assert.deepEqual(afterPan.cards, initial.scene.cards);
    await run("fixture.zoomWheel({x:440, y:410, deltaY:120, held:true})");
    await pause(240);
    assert.equal(await run("fixture.surfaces.at(-1)[0].zoomPreview"),true, "Win preview is still temporary");
    await click("放大画布");
    await run("fixture.zoomWheel({end:true})");
    await pause(340);
    const stepped = Math.exp(-.24) * 1.2;
    assert(Math.abs(await run(scale) - stepped) < .001, "a toolbar command takes over at the displayed wheel scale");
    assert(Math.abs((await saved()).scene.view.zoom - stepped) < .001, "no delayed return overwrote an exact command");
    assert.equal(await run("!!fixture.surfaces.at(-1)[0].zoomPreview"),false, "the explicit view gives the keyboard to the canvas");
    await cmd("Emulation.setEmulatedMedia", {features:[{name:"prefers-reduced-motion",value:"reduce"}]});
    try {
      await run("fixture.zoomWheel({x:420,y:400,deltaY:-60,held:true})");
      await until(scale+" > 1", "reduced motion still exposes nearby magnifications");
      await run("fixture.zoomWheel({end:true})");
      await until(scale+" === 1 && !document.querySelector('[data-zooming]')", "no tween in reduced motion mode");
    } finally {
      await cmd("Emulation.setEmulatedMedia", {features:[]});
    }
  });
  await scenario("reduced-motion-keeps-builtins-and-native-handoffs-together", async () => {
    const scene = doc([
      base("window", "Editor", 44, 50, { width:660, height:540, instanceKey:"a".repeat(64) }),
      base("library", "Library", 736, 50, { width:960, height:680 })
    ]);
    await reset(scene, "composite");
    await until("!!fixture.zoomWheel && fixture.surfaces.at(-1)?.[0]?.mirror===false", "live editor");
    await run("fixture.software=true; fixture.zoomWheel({modifier:true})");
    await until("fixture.surfaces.at(-1)?.[0]?.zoomPreview", "project with Win held");
    await run("fixture.zoomWheel({modifier:false})");
    await until("fixture.surfaces.at(-1)?.[0]?.mirror===false", "return to live input");
    await cmd("Emulation.setEmulatedMedia", {features:[{name:"prefers-reduced-motion",value:"reduce"}]});
    try {
      const frames = await run(`(async () => {
        const library = document.querySelector('[data-card="Library"]');
        const canvas = library.closest('.infd-canvas');
        const start = library.getBoundingClientRect().width;
        const scale = () => library.getBoundingClientRect().width / start;
        const next = () => new Promise(resolve => requestAnimationFrame(resolve));
        const width = fixture.surfaces.at(-1)[0].rect.width;
        const poses = [];
        fixture.present = async ([editor]) => {
          if (!editor || (!poses.length && !editor.mirror)) return;
          const pose = { native: editor.rect.width / width, library: scale(), mirror: editor.mirror };
          poses.push(pose);
          if (poses.length === 1) {
            await next();
            pose.pending = scale();
          }
        };
        const box = canvas.getBoundingClientRect();
        fixture.zoomWheel({x:box.x+275, y:box.y+220, deltaY:360, held:true});
        for (let i=0; i<45 && !poses.some(p => p.native < .5); i++) await next();
        fixture.zoomWheel({end:true});
        for (let i=0; i<45 && (canvas.dataset.zooming || poses.at(-1)?.mirror); i++) await next();
        return poses;
      })()`);
      const first = frames.find(frame => frame.mirror);
      assert.equal(first?.native, 1, "start the handoff at the visible geometry");
      assert.equal(first.pending, 1, "the library waits for the stationary editor");
      assert.ok(frames.some(frame => frame.native < .5));
      for (const frame of frames) {
        assert.ok(Math.abs(frame.library - frame.native) < .002);
        assert.ok(frame.native === 1 || Math.abs(frame.native - Math.exp(-.72)) < .002);
      }
      assert.ok(frames.at(-2).mirror && frames.at(-2).native === 1, "present the exact return pose before restoring input");
      assert.equal(frames.at(-1).mirror, false);
      assert.equal(frames.at(-1).native, 1);
    } finally {
      await cmd("Emulation.setEmulatedMedia", {features:[]});
    }
  });

  for (const mode of ["reduce", "no-preference"]) await scenario("preserve-selection-during-zoom-" + mode, async () => {
    const editor = base("window","Editor",44,50,{width:660,height:540,instanceKey:"a".repeat(64)});
    await reset(doc([editor]),"composite");
    await until("fixture.surfaces.at(-1)?.[0]?.mirror===false", "live editor");
    await at("[data-card=Editor] .infd-window-grip");
    await run("fixture.zoomWheel({modifier:true})");
    await until("fixture.surfaces.at(-1)?.[0]?.zoomPreview", "stationary Win preview");
    await cmd("Emulation.setEmulatedMedia", {features:[{name:"prefers-reduced-motion",value:mode}]});
    try {
      const samples = await run(`(async () => {
        const card = document.querySelector('[data-card=Editor][data-selected=true]');
        const canvas = card.closest('.infd-canvas');
        const sample = () => ({zoom:+canvas.dataset.zoom, glow:getComputedStyle(card).boxShadow!=="none"});
        const next = () => new Promise(resolve=>requestAnimationFrame(resolve));
        await next();
        const frames = [sample()];
        const box = canvas.getBoundingClientRect();
        fixture.zoomWheel({x:box.x+275,y:box.y+220,deltaY:120,held:true});
        for (let i=0; i<30 && frames.at(-1).zoom===1; i++) {
          await next();
          frames.push(sample());
        }
        return frames;
      })()`);
      assert.ok(samples[0].glow, "the selected window starts highlighted");
      assert.ok(samples.every(p => p.glow), "the selected window never loses its highlight during projection");
      if (mode==="reduce") assert.ok(Math.abs(samples.at(-1).zoom-Math.exp(-.24))<.002, "skip intermediate scales");
      else assert.ok(samples.at(-1).zoom<1 && samples.at(-1).zoom>Math.exp(-.24), "show the first interpolated step");
    } finally {
      await run("fixture.zoomWheel({end:true})");
      await cmd("Emulation.setEmulatedMedia", {features:[]});
    }
  });
  await scenario("win-then-wheel-waits-for-a-delayed-first-frame", async () => {
    const scene = doc([
      base("window", "Editor", 60, 60, { width:620, height:495, instanceKey:"a".repeat(64) }),
      base("library", "Library", 730, 60, { width:610, height:470 })
    ]);
    await reset(scene, "composite");
    await until("!!fixture.zoomWheel && fixture.surfaces.at(-1)?.[0]?.mirror===false", "live editor");
    await run(`fixture.panSupported=true;
      fixture.present = async ([editor]) => {
        if (!editor?.zoomPreview || fixture.sent) return;
        fixture.sent=true;
        const canvas=document.querySelector('.infd-canvas');
        await new Promise(resolve=>setTimeout(resolve,2));
        fixture.zoomWheel({x:310,y:240,deltaY:360,held:true});
        await new Promise(resolve=>setTimeout(resolve,124));
        fixture.pendingScale=Number(canvas.dataset.zoom);
      };
      fixture.zoomWheel({modifier:true})`);
    await until("fixture.pendingScale && +document.querySelector('.infd-canvas').dataset.zoom<.52", "zoom after native acknowledgement");
    assert.equal(await run("fixture.pendingScale"),1,"the widget cannot lead the native Win handoff");
    await run("fixture.zoomWheel({end:true}); fixture.zoomWheel({modifier:false})");
    await until("!document.querySelector('[data-zooming],[data-win]') && fixture.surfaces.at(-1)?.[0]?.mirror===false", "restore original input");
  });
  await scenario("win-navigation-covers-builtins-without-starting-or-selecting-extra-windows", async () => {
    const items = [
      base("library", "Library", 40, 65, { width:750, height:520 }),
      base("launcher", "Tools", 820, 65, { tiles:[], width:320, height:210 }),
      base("window", "Waiting", 820, 305, { width:480, height:330, target:{ id:"tool", kind:"application", label:"Tool" } }),
      base("window", "Build", 3120, -460, { width:840, height:560 })
    ];
    for (const item of items.slice(0, 3)) {
      await reset(doc(items, { x:0, y:0, zoom:.58 }), "composite");
      await run("fixture.zoomWheel({modifier:true})");
      await until("!!document.querySelector('.infd-canvas[data-win]') && document.querySelectorAll('.infd-waypoint').length===3",
        "Win shows destinations over live and pending cards");
      const target = "[data-card=" + item.id + "]";
      const labels = await run(`[...document.querySelectorAll('.infd-waypoint')].map(guide => {
        const a = guide.getBoundingClientRect(), b = guide.closest('[data-card]').getBoundingClientRect();
        return { height:a.height, left:a.left-b.left, right:b.right-a.right, top:a.top-b.top, bottom:b.bottom-a.bottom };
      })`);
      assert.ok(labels.every(r => r.height >= 20 && r.left >= 0 && r.right >= 0 && r.top >= 0 && r.bottom >= 0 &&
        r.bottom < 20), JSON.stringify(labels));
      assert.equal(await run("getComputedStyle(" + el(target) + ").cursor"), "zoom-in");
      assert.equal(await run("document.querySelector('.infd-bearing')?.ariaLabel"), "前往 Build");
      if (item.kind === "library") await screenshot("review-win-navigation");
      await at(target, "left", .43, .6, 4);
      await run("fixture.zoomWheel({modifier:false})");
      await until("!document.querySelector('[data-zooming],[data-win]')", "navigation completed");
      await centered({ x:item.x+item.width/2, y:item.y+item.height/2 });
      assert.equal((await saved()).scene.view.zoom, 1);
      assert.deepEqual(await selected(), [item.id]);
      assert.deepEqual(await cards(), items);
      assert.deepEqual(await run("fixture.calls"), []);
    }
  });
  await scenario("win-directions-follow-the-rays-and-leave-the-map-accessible", async () => {
    const nearby = base("library","资料库",600,300,{width:900,height:600});
    const remote = [
      ["材质编辑器",-3,-2], ["构建日志",-.2,-3], ["运行时分析",4,-2], ["资源管理器",-3,.3],
      ["场景预览",3,-.1], ["光照调试",-3,2], ["关卡脚本",0,3], ["项目文档",3,2]
    ].map(([id,x,y]) => base("window",id,870+x*1080,518+y*1050,{ target:{ id,kind:"application",label:id } }));
    const bottom = base("window", "性能监视器", 810, 960, { width:460, height:530 });
    const corner = base("window", "材质预览", 1790, 800, { width:500, height:600 });
    await reset(doc([nearby,bottom,corner,...remote], {x:0,y:0,zoom:.64}), "composite");
    await run("fixture.zoomWheel({modifier:true})");
    await until("document.querySelectorAll('.infd-bearing').length===8", "all eight compass destinations");
    const rays = await run(`(() => {
      const view = document.querySelector('.infd-canvas').getBoundingClientRect();
      const map = document.querySelector('.infd-map').getBoundingClientRect();
      return [...document.querySelectorAll('.infd-bearing')].map(b => {
        const r = b.getBoundingClientRect(), arrow = b.querySelector('svg:last-child');
        const m = new DOMMatrixReadOnly(getComputedStyle(arrow).transform);
        const x = r.x+r.width/2-view.x-view.width/2, y = r.y+r.height/2-view.y-view.height/2;
        return {id:b.title, dx:x, dy:y, facing:-(m.a*x+m.b*y)/Math.hypot(x,y),
          clear:r.right<=map.x || r.bottom<=map.y || r.left>=map.right || r.top>=map.bottom};
      });
    })()`);
    assert.ok(rays.every(r=>r.clear && r.facing>.999), JSON.stringify(rays));
    const names = await run(`(() => {
      const overlays = [...document.querySelectorAll('.infd-bearing,.infd-map')].map(b=>b.getBoundingClientRect());
      return [...document.querySelectorAll('.infd-waypoint')].map(label=>{
        const r=label.getBoundingClientRect();
        return overlays.every(o=>r.right<=o.left || r.bottom<=o.top || r.left>=o.right || r.top>=o.bottom);
      });
    })()`);
    assert.deepEqual(names, [true,true,true], "clipped windows keep their names clear of the arrows and map");
    await screenshot("review-compass");
    await click("前往 项目文档");
    await run("fixture.zoomWheel({modifier:false})");
    await until("!document.querySelector('[data-zooming],.infd-bearing')", "complete the jump and hide navigation");
    const destination = remote.at(-1);
    await centered({x:destination.x+destination.width/2, y:destination.y+destination.height/2});
    assert.deepEqual(await selected(), [destination.id]);
    assert.deepEqual(await run("fixture.calls"), []);
  });
  await scenario("crowded-win-directions-include-the-group-and-each-window", async () => {
    const apps = Array.from({length:16}, (_,i) => base("window", "面板"+i, 2500+i*320,330,
      i<3 ? {bundle:"game", bundleName:"游戏场景",bundleColor:"#44b999"} : {}));
    await reset(doc([base("library","资源",250,150),...apps]), "composite");
    await run("fixture.zoomWheel({modifier:true})");
    await until("document.querySelectorAll('.infd-bearing').length === 17","all destinations fit on the same edge");
    const markers = await run(`Array.from(document.querySelectorAll('.infd-bearing'), b=>{
      const r = b.getBoundingClientRect(), panel = [...document.querySelectorAll('[data-bearing-surface]')].find(p => {
        const s = p.getBoundingClientRect();
        return s.left <= r.left && s.right >= r.right && s.top <= r.top && s.bottom >= r.bottom;
      });
      const style = getComputedStyle(panel);
      const click = document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
      return { ...r.toJSON(), name:b.title, blur:style.backdropFilter, facing:+b.dataset.bearing,
        fill:style.backgroundColor, visible:b.offsetWidth>0 && b.offsetHeight>0 && b.contains(click) };
    })`);
    const background = await run("getComputedStyle(document.querySelector('[data-card=资源]')).backgroundColor");
    assert.equal(new Set(markers.map(m=>m.name)).size,17);
    assert.ok(await run("document.querySelectorAll('[data-bearing-surface]').length <= 4"));
    for (const m of markers) {
      assert.ok(m.visible && m.blur.includes("blur(") && m.fill===background && Math.abs(m.facing)<.1,JSON.stringify(m));
      assert.ok(markers.every(n=>n===m || n.x>=m.right || n.right<=m.x || n.y>=m.bottom || n.bottom<=m.y));
    }
    await screenshot("review-direction-groups");
    await click("前往 游戏场景");
    await run("fixture.zoomWheel({modifier:false})");
    await until("!!document.querySelector('.infd-bundle[data-active=true]') && !document.querySelector('[data-zooming]')", "navigate to group");
    assert.deepEqual(await selected(), []);
  });
  await scenario("crowded-directions-share-glass-above-a-native-window", async () => {
    const labels = Array.from({length:24}, (_,i) => base("window","Tool "+i,3000+i*400,250));
    await reset(doc([base("window","Editor",0,0,{width:1800,height:1050,instanceKey:"a".repeat(64)}), ...labels]), "caption");
    await until("fixture.surfaces.at(-1)?.[0]?.mirror===false", "live editor");
    await run("fixture.zoomWheel({modifier:true})");
    await until("fixture.surfaces.at(-1)?.[0]?.mirror && document.querySelectorAll('.infd-bearing').length===24", "all directions");
    const result = await run(`(() => {
      const cuts = fixture.surfaces.at(-1)[0].occlusions;
      const clear = [...document.querySelectorAll('.infd-bearing')].every(b => {
        const r=b.getBoundingClientRect();
        return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)) &&
          cuts.some(c=>c.x<=r.left && c.y<=r.top && c.x+c.width>=r.right && c.y+c.height>=r.bottom);
      });
      return { clear, count:cuts.length };
    })()`);
    assert.ok(result.clear && result.count <= 8, JSON.stringify(result));
    await run("fixture.zoomWheel({modifier:false})");
    await until("!document.querySelector('[data-bearing-surface]') && fixture.surfaces.at(-1)[0].mirror===false", "interactive editor");
  });
  await scenario("win-release-keeps-the-label-until-the-window-fills-its-cutout", async () => {
    await reset(doc([
      base("window","Editor",0,0,{width:1800,height:1050,instanceKey:"a".repeat(64)}),
      base("window","Profiler",3000,190,{width:800,height:480})
    ]), "caption");
    await until("fixture.surfaces.at(-1)?.[0]?.mirror===false", "live editor");
    await run("fixture.zoomWheel({modifier:true})");
    await until(`fixture.surfaces.at(-1)?.[0]?.mirror && document.querySelector('.infd-bearing')?.title==="Profiler"`,
      "show a bearing above the editor");
    const cuts = await run("fixture.surfaces.at(-1)[0].occlusions.length");
    const arrow = await run(`(() => {
      const button = document.querySelector('.infd-bearing'), rect = button.getBoundingClientRect();
      const cut = fixture.surfaces.at(-1)[0].occlusions.find(r=>['x','y','width','height'].every(k=>Math.abs(rect[k]-r[k])<1));
      const panel = document.querySelector('[data-bearing-surface]'), glass = panel.getBoundingClientRect();
      return { cut:!!cut, label:button.title, angle:+button.dataset.bearing, filter:getComputedStyle(panel).backdropFilter,
        fit:['x','y','width','height'].every(k=>Math.abs(rect[k]-glass[k])<.1), fill:getComputedStyle(button).backgroundColor };
    })()`);
    assert.equal(arrow.label, "Profiler");
    assert.ok(arrow.cut && arrow.fit && arrow.filter.includes("blur("), "the same frosted control stays above a native editor");
    assert.equal(arrow.fill, "rgba(0, 0, 0, 0)", "the button never paints another background over the shared glass");
    assert(Math.abs(arrow.angle) < .25, "the arrow still points east");
    await run(`fixture.present = async ([editor]) => {
      if (editor && !editor.mirror) await new Promise(resolve=>{fixture.fillCutout = resolve});
    }; fixture.zoomWheel({modifier:false})`);
    await until("!!fixture.fillCutout", "native client is being restored");
    assert.equal(await run("fixture.surfaces.at(-1)[0].occlusions.length"), cuts - 1);
    assert.equal(await run(`!!document.querySelector('.infd-bearing:disabled[aria-hidden="true"]') &&
      getComputedStyle(document.querySelector('.infd-bearing')).pointerEvents==="none"`), true);
    await run("fixture.present = null; fixture.fillCutout()");
    await until("!document.querySelector('.infd-bearing')", "remove the label on presentation");
  });
  await scenario("win-overview-title-drag-moves-without-entering", async () => {
    const editor = base("window","Editor",90,80,{width:810,height:540,instanceKey:"a".repeat(64)});
    await reset(doc([editor],{x:0,y:0,zoom:.5}), "caption");
    await run("fixture.zoomWheel({modifier:true})");
    await until("!!document.querySelector('.infd-canvas[data-win]')", "overview ready");
    const title = "[data-card=Editor] .infd-window-grip";
    const start = await point(el(title));
    await drag(start,{x:start.x+57,y:start.y+42},{modifiers:4});
    const [moved] = await cards();
    assert.equal(moved.x,editor.x+114);
    assert.equal(moved.y,editor.y+84);
    assert.equal((await saved()).scene.view.zoom,.5);
    assert.deepEqual(await run("fixture.calls"),[]);
    await at(title,"left",.5,.5,4);
    await run("fixture.zoomWheel({modifier:false})");
    await until("!document.querySelector('[data-zooming],[data-win]')", "title click enters the editor");
    await centered({x:moved.x+moved.width/2,y:moved.y+moved.height/2});
    assert.equal((await saved()).scene.view.zoom,1);
  });
  await scenario("win-context-menu-holds-the-composed-overview-until-dismissal", async () => {
    const items = [base("window","Editor",40,50,{width:810,height:540,instanceKey:"a".repeat(64)}),
      base("window","Logs",890,40,{width:560,height:400,instanceKey:"b".repeat(64)})];
    await reset(doc(items), "caption");
    const scale = "+document.querySelector('.infd-canvas').dataset.zoom";
    await run("fixture.zoomWheel({x:500,y:319,deltaY:460,held:true})");
    await until(scale+" < .41", "temporary overview");
    await pause(180);
    await at("[data-card=Editor]", "right", .45, .6, 4);
    await until("!!document.querySelector('#infd-menu') && !fixture.zoomWheel", "window menu owns input");
    const held = await run(scale);
    await pause(400);
    assert.ok(held < .41 && held === await run(scale));
    assert.equal((await saved()).scene.view.zoom, 1);
    await screenshot("review-win-menu");
    await key("Escape");
    await until("!!fixture.zoomWheel && !document.querySelector('[data-zooming]') && "+scale+" === 1", "return after dismiss");
    await centered({ x:445, y:320 });
    assert.deepEqual(await cards(), items);
  });
  await scenario("win-middle-drag-restores-zoomed-card-and-releases-pointer", async () => {
    const items = [base("window","Editor",40,50,{width:810,height:540,instanceKey:"a".repeat(64)}),
      base("library","Library",870,40,{width:450,height:400})];
    const pan = (phase,x,y) => run("fixture.zoomWheel("+q({pan:phase,x,y})+")");
    for (const item of items) {
      await reset(doc(items), "caption");
      await at("[data-card=" + item.id + "] [aria-label=最大化窗口]");
      await until("!!fixture.zoomWheel && !!document.querySelector('[data-maximized]')", "Win+middle remains active");
      await pan("start",420,200);
      await pan("end",420,200);
      assert.ok(await run("!!document.querySelector('[data-maximized]')"));
      await pan("start",420,200);
      await pan("move",492,258);
      await until("!document.querySelector('[data-maximized]') && !!document.querySelector('[data-dragging=true]')", "restore on motion");
      await pan("end",528,267);
      await until("fixture.saved.scene.view.x===-108 && fixture.saved.scene.view.y===-67", "complete drag displacement");
      await pan("start",620,500);
      await pan("move",597,476);
      await pan("cancel",0,0);
      await until("!document.querySelector('[data-gesture],[data-dragging=true]')","no lingering capture");
      await at("[data-card=Editor] .infd-window-grip");
      assert.deepEqual(await selected(),["Editor"]);
      assert.deepEqual(await cards(), items);
    }
  });
  await scenario("wheel-stays-on-canvas-as-the-library-passes-under-it", async () => {
    await reset(doc([base("library", "Library", 80, 180, { width:680, height:480 })]), "composite");
    const position = await point(el(".infd-canvas"), .25, .1);
    const step = deltaY => mouse("mouseWheel", position, { deltaX:0, deltaY });
    await step(220);
    await until("fixture.saved.scene.view.y === 220", "pan library under pointer");
    assert.ok(await run(`!!document.elementFromPoint(${position.x},${position.y})?.closest(".infd-library-body")`));
    await step(40);
    await until("fixture.saved.scene.view.y === 260", "continue scrolling the canvas");
    await pause(300);
    await step(40);
    await pause(90);
    assert.equal((await saved()).scene.view.y, 260, "a separate gesture belongs to the library");
  });
  await scenario("pan-to-wheel-handoff-never-samples-a-masked-library", async () => {
    await reset(doc([
      base("window", "Editor", 60, 60, { width:620, height:495, instanceKey:"a".repeat(64) }),
      base("library", "Library", 730, 60, { width:610, height:470 })
    ]), "composite");
    await until("!!fixture.zoomWheel && fixture.surfaces.at(-1)?.length===1", "ready for consecutive gestures");
    await run(`fixture.panSupported = fixture.software = true;
      fixture.zoomWheel({pan:"start", x:670, y:230});
      fixture.zoomWheel({pan:"move", x:658, y:230})`);
    await until("!!document.querySelector('[data-card=Library]').style.mask && fixture.pan?.dx===-12", "native widget in motion");
    await run(`(() => {
      const card = document.querySelector('[data-card=Library]');
      let painted = false;
      const observer = new MutationObserver(() => {
        if (!card.style.mask) requestAnimationFrame(() => { if (!card.style.mask) painted = true; });
      });
      observer.observe(card, {attributes:true, attributeFilter:["style"]});
      fixture.present = () => {
        if (!fixture.pan?.scale || !fixture.pan.areas) return;
        fixture.recaptured = painted && !card.style.mask;
        observer.disconnect();
      };
      fixture.zoomWheel({pan:"cancel", x:658, y:230});
      fixture.zoomWheel({x:600, y:210, deltaY:240, held:true});
    })()`);
    await until("fixture.recaptured!==undefined", "switched to the zoom projection");
    assert.equal(await run("fixture.recaptured"), true);
    await run("fixture.zoomWheel({end:true})");
    await until("!document.querySelector('[data-zooming]') && !document.querySelector('[data-card=Library]').style.mask",
      "handed the library back after releasing Win");
  });
  await scenario("pan-handoff-clips-only-moving-widgets-and-recovers-on-cancel", async () => {
    const items = [
      base("library", "Library", 30, 40, { width:455, height:340 }),
      base("launcher", "Tools", 515, 40, { tiles:[], width:305, height:195 }),
      base("window", "Waiting", 30, 420, { width:360, height:240, target:{id:"tool",kind:"application",label:"Tool"} }),
      base("media", "Reference", 516, 244, {width:128, height:61, media:{kind:"image",libraryUuid:"studio",id:1}}),
      base("media", "Playback", 670, 244, {width:128, height:61, media:{kind:"video",libraryUuid:"studio",id:2}}),
      base("window", "Editor", 430, 310, { width:640, height:340, instanceKey:"a".repeat(64) }),
      base("window", "Fixed", 860, 30, { width:270, height:170, screenFixed:true })
    ];
    const pan = (phase,x,y) => run("fixture.zoomWheel("+q({pan:phase,x,y})+")");
    const masked = "[...document.querySelectorAll('[data-card]')].filter(e=>e.style.mask).map(e=>e.dataset.card).sort()";
    await reset(doc(items), "caption");
    await until("!!fixture.zoomWheel && fixture.surfaces.at(-1)?.length===1", "ready to pan");
    await run("fixture.panSupported = fixture.software = true");
    await pan("start",370,290);
    await pause(80);
    assert.deepEqual(await run(masked), []);
    await pan("end",370,290);
    assert.equal(await run("!!document.querySelector('[data-gesture],[data-panning],[data-navigating]')"), false);
    await pan("start",370,290);
    await pan("move",374,290);
    await until("fixture.pan?.areas?.length && ("+masked+").length===4", "take over visible workspace fragments");
    assert.deepEqual(await run(masked), ["Library","Reference","Tools","Waiting"], "video playback and fixed cards stay live");
    assert.equal(await run(`fixture.pan.areas.some(a => {
      const r = fixture.surfaces.at(-1)[0].rect;
      return a.x < r.x+r.width && a.x+a.width > r.x && a.y < r.y+r.height && a.y+a.height > r.y;
    })`), false);
    await pan("move",448,228);
    await until("fixture.pan?.dx===78 && fixture.pan?.dy===-62", "translate all widgets in the same pose");
    assert.ok(await run("!fixture.pan.areas && !!document.querySelector('[data-native-viewport]')"));
    assert.ok(await run(`fixture.pan.blockers.some(r=>{
      const map=document.querySelector('.infd-map');
      return r.width===map.offsetWidth && r.height===map.offsetHeight &&
        r.radius>0 && r.radius===parseFloat(getComputedStyle(map).borderTopLeftRadius);
    })`), "moving widgets cut around the same rounded minimap as the live windows");
    assert.equal(await run("getComputedStyle(document.querySelector('.infd-map b')).backgroundColor"),
      "rgba(0, 0, 0, 0)", "the renderer leaves no second viewport behind the native marker");
    await pan("cancel",448,228);
    await until("!("+masked+").length && (!fixture.pan || fixture.pan.markerOnly)", "restore DOM after interruption");
    await run("fixture.panSupported=false");
    await pan("start",370,290);
    await pan("move",389,308);
    await until("document.querySelector('.infd-canvas').dataset.panX==='-19'", "software fallback remains interactive");
    assert.deepEqual(await run(masked), []);
    await pan("end",389,308);
    await until("fixture.saved.scene.view.y===-18 && !document.querySelector('[data-native-viewport]')", "commit final pose");
    assert.notEqual(await run("getComputedStyle(document.querySelector('.infd-map b')).backgroundColor"), "rgba(0, 0, 0, 0)");
    assert.deepEqual(await cards(), items);
  });
  await scenario("zoom-moves-the-library-and-editor-together-and-hands-back-the-final-pose", async () => {
    const items = [
      base("library","Library",65,125,{width:434,height:340}),
      base("window","Editor",540,120,{width:486,height:326,instanceKey:"a".repeat(64)})
    ];
    await reset(doc(items, {x:-18, y:-45, zoom:.89}), "caption");
    await until("!!fixture.zoomWheel && fixture.surfaces.at(-1)?.length===1", "connected editor");
    await run(`fixture.panSupported=true;
      fixture.moves=[];
      fixture.present=items=>{
        const p=fixture.pan;
        if (!p?.scale) return;
        const library=document.querySelector('[data-card=Library]');
        const r=library.getBoundingClientRect();
        if (p.areas) fixture.begin={library:r,editor:items[0].rect};
        const error=(start,now)=>Math.max(Math.abs(start.x*p.scale+p.dx-now.x),
          Math.abs(start.y*p.scale+p.dy-now.y), Math.abs(start.width*p.scale-now.width));
        const hit = document.elementFromPoint(r.left + r.width/2, r.top + r.height/2);
        fixture.moves.push({scale:p.scale,masked:!!library.style.mask,
          hit:library.contains(hit),
          library:error(fixture.begin.library,r),editor:error(fixture.begin.editor,items[0].rect)});
      };
      fixture.zoomWheel({modifier:true});
      fixture.zoomWheel({x:710,y:248,deltaY:290,held:true});`);
    const released = "!document.querySelector('[data-scaling]') && (!fixture.pan || fixture.pan.markerOnly) && " +
      "!document.querySelector('[data-card=Library]').style.mask";
    await until("fixture.moves.some(m=>m.scale<.65) && " + released, "reveal library at the overview scale");
    await run("fixture.zoomWheel({end:true})");
    await until("fixture.moves.some(m=>m.scale>1.7) && " + released, "reveal library at native size");
    const moves=await run("fixture.moves");
    assert.ok(moves.some(m=>m.masked), "a projected widget cannot leave a second copy in the renderer");
    assert.ok(moves.every(m=>m.hit), "Win + click stays available while the library is scaling");
    assert.ok(moves.every(m=>m.library < 1 && m.editor < 1), JSON.stringify(moves));
    assert.deepEqual(await cards(),items);
  });
  await scenario("collect-new-windows-including-their-settings", async () => {
    await reset(doc([], {x:0,y:0,zoom:.72}),"composite");
    const active = "document.querySelector('button[aria-label=自动收录]').getAttribute('aria-pressed')";
    await until("fixture.collecting && "+active+"==='true'","automatic capture on by default");
    assert.equal(await run("document.querySelector('button[aria-label=自动收录]').textContent"), "");
    await click("自动收录");
    await until("!fixture.collecting && fixture.saved.autoCollect===false","pause automatic enrollment");
    await reset(await saved(),"composite");
    await until("fixture.collecting===false && "+active+"==='false'","pause persists");
    await click("自动收录");
    await until("fixture.collecting","resume");
    const send = (id, title, ownerId, foreground=false) => run("fixture.event("+q({
      kind:"collected",foreground,ownerId,choice:{id,title,app:"Editor",instanceKey:id.repeat(64),
        contentSize:ownerId?{width:360,height:160}:{width:850,height:540},caption:{inset:30,width:136,height:32}}
    })+")");
    const documents = async () => (await cards()).filter(c=>c.kind==="window");
    assert.equal((await cards()).filter(c=>c.kind==="library").length,1);
    await send("a","World",undefined,true);
    await until("fixture.saved.scene.cards.length===2 && fixture.surfaces.at(-1)?.some(s=>s.id==='a' && !s.mirror)","foreground document accepts input");
    const [editor] = await documents();
    assert(editor.automatic && editor.width===850 && editor.height===570);
    await send("a","World");
    await send("b","Settings","a",true);
    await until("fixture.saved.scene.cards.length===3 && fixture.surfaces.at(-1)?.length===2","settings above the same document");
    const [parent,dialog] = await documents();
    assert.deepEqual(parent,editor);
    assert.equal(parent.x+parent.width/2,dialog.x+dialog.width/2);
    assert.equal(parent.y+parent.height/2,dialog.y+dialog.height/2);
    await screenshot("review-settings-owner");
    await run("fixture.event({kind:'released',id:'b',closed:true})");
    await until("fixture.saved.scene.cards.length===2","no abandoned settings when closed");
    const savedView = (await saved()).scene.view;
    await send("c","Build log");
    await until("fixture.saved.scene.cards.length===3","background document enrolled");
    assert.deepEqual((await saved()).scene.view,savedView,"background window keeps the camera in place");
    assert.deepEqual((await documents())[0],editor);
    const caption = (phase, x) => run("fixture.event("+q({kind:"caption", caption:{phase,id:"a",x,y:200,alt:true}})+")");
    await caption("start",300);
    await caption("move",328);
    await until("!!document.querySelector('[data-dragging=true]')","drag in progress");
    await send("d","Output","a",true);
    await run("fixture.event({kind:'released',id:'c',closed:true})");
    await until("fixture.surfaces.at(-1)?.some(s=>s.id==='d') && !fixture.surfaces.at(-1)?.some(s=>s.id==='c')",
      "the drag preview reflects the newly opened and closed clients");
    await caption("end",354);
    await until("fixture.saved.scene.cards.some(c=>c.name==='World' && c.x!=="+editor.x+")","move recorded");
    const afterDrag = await documents();
    assert.deepEqual(afterDrag.map(c=>c.name),["World","Output"]);
    assert.deepEqual((await saved()).scene.view,savedView,"arrival during a drag keeps the camera in place");
    assert.ok(Math.abs(afterDrag[0].x-editor.x-54/savedView.zoom)<.01);
    await run("fixture.event({kind:'caption',caption:{phase:'collapse',id:'a',x:300,y:200}})");
    await until("fixture.saved.scene.cards.find(c=>c.name==='World')?.collapsed","glass controls can collapse a single window");
    assert(!(await documents())[1].collapsed);
    assert.equal((await cards()).filter(c=>c.kind==="library").length,1);
  });
  await scenario("layout-undo-keeps-live-arrivals-without-reopening-closed-dialogs", async () => {
    const board = base("library", "Library", 70, 80, {width:460, height:370});
    await reset(doc([board]), "caption");
    await at("[data-card=Library] header", "left", .32, .45);
    await key("Right",["shift"]);
    await until("fixture.saved.scene.cards[0].x === 94","layout change");
    await run("fixture.event({kind:'collected',choice:{id:'hot',title:'Log',app:'Editor',instanceKey:'e'.repeat(64),contentSize:{width:350,height:220}}})");
    await until("fixture.saved.scene.cards.some(c=>c.name==='Log')","background window was added");
    await key("Z",["control"]);
    await until("fixture.saved.scene.cards[0].x === 70","original edit was undone");
    assert.deepEqual((await cards()).map(c=>c.name),["Library","Log"]);
    assert.equal(await run("fixture.calls.some(c=>c[0]==='release')"), false);
    await run("fixture.event({kind:'released',id:'hot',closed:true})");
    await until("fixture.saved.scene.cards.length===1","closed the temporary window");
    await key("Y",["control"]);
    await until("fixture.saved.scene.cards[0].x === 94","original edit was redone");
    assert.deepEqual((await cards()).map(c=>c.name),["Library"]);
  });
  await scenario("fullscreen-reconnect-direct-drop-and-directions", async () => {
    const a = "a".repeat(64), b = "b".repeat(64);
    const savedSlots = doc([
      base("window", "素材评审", 60, 45, { app: "viewer", width: 900, height: 610, instanceKey: a }),
      base("window", "窗口笔记", 1060, 45, { width: 920, height: 660, instanceKey: b }),
    ], { x: 0, y: 0, zoom: 0.65 });
    await reset({ ...savedSlots, fullscreen: true }, "restore");
    await until("fixture.fullscreen===false && fixture.watching && fixture.surfaces.at(-1)?.[0]?.id==='resumed'", "restore without forcing fullscreen");
    assert.deepEqual(await run("fixture.reconnected"), [a, b]);
    assert.deepEqual((await saved()).scene, savedSlots.scene);
    assert.equal(await run("fixture.calls.length"), 0, "no launch or focus during restoration");
    await screenshot("review-maximized-host");
    await click("漫游画布");
    await until("fixture.surfaces.at(-1)?.length===1 && fixture.surfaces.at(-1)[0].mirror", "the scaled window remains a projection");
    const hit = await point(el("[data-card=素材评审]"), 0.42, 0.42);
    const start = {x:Math.round(hit.x),y:Math.round(hit.y)};
    const before = (await saved()).scene.view;
    await run("fixture.zoomWheel(" + q({ ...start, deltaY: -95, held:true }) + ")");
    await until("+document.querySelector('.infd-canvas').dataset.zoom > .75","hand tool zooms with Win");
    await run("fixture.zoomWheel(" + q({ ...start, end:true }) + ")");
    await until("!document.querySelector('[data-zooming]') && fixture.saved.scene.view.zoom === 1", "hand zoom returns on release");
    const zoomed = (await saved()).scene.view;
    assert(zoomed.zoom > before.zoom);
    await centered({ x:510, y:350 });
    await drag(start, { x: start.x + 72, y: start.y + 35 }, {button:"middle"});
    assert((await saved()).scene.view.x < zoomed.x);
    assert.deepEqual(await cards(), savedSlots.scene.cards);
    await at("[data-card=素材评审]");
    await key("Enter");
    await until("fixture.surfaces.at(-1)?.some(s=>s.id==='resumed'&&!s.mirror) && fixture.calls.some(c=>c[0]==='focus'&&c[1]==='resumed')", "click to work");
    assert.equal((await saved()).scene.view.zoom, 1);
    await click("下一个窗口");
    assert.deepEqual(await selected(), ["窗口笔记"]);
    await click("上一个窗口");
    assert.deepEqual(await selected(), ["素材评审"]);
    await click("上一视角");
    await click("工作区");
    await until("fixture.watching===false", "no background intake behind a popup");
    assert.equal((await body()).includes("滚轮直接缩放"), false);
    await key("Escape");
    await until("fixture.watching===true", "ready to receive a window");
    await run("fixture.event({kind:'dropped', choice:{id:'dropped',app:'notepad',title:'临时记录'}})");
    await until("fixture.saved.scene.cards.length===3", "direct native drop");
    assert.deepEqual((await cards()).slice(0, 2), savedSlots.scene.cards);
    assert.equal(await run("!!document.querySelector('.infd-map')"),true,"the map is visible by default");
    await key("F11");
    await until("fixture.fullscreen===true", "enter fullscreen on demand");
    await screenshot("review-fullscreen");
    await key("F11");
    await until("fixture.fullscreen===false", "leave fullscreen");
    await reset(await saved(), "restore");
    await until("fixture.fullscreen===false && !!document.querySelector('.infd-map')", "window preferences restored");
    assert.equal("wheelZoom" in await saved(), false);
    await menu("定位对象", "素材评审");
    await run("fixture.failedRelease='resumed'");
    await more("素材评审", "移回桌面");
    await until("fixture.calls.some(([kind,id])=>kind==='release' && id==='resumed')", "release attempted");
    assert((await cards()).some(c => c.name === "素材评审"), "failed release keeps the canvas entry");
    await run("fixture.failedRelease=null");
    await more("素材评审", "移回桌面");
    assert.equal((await cards()).some(c => c.name === "素材评审"), false);
    await reset(await saved(), "restore");
    assert.deepEqual(await run("fixture.reconnected"), [b], "manual release stays released");
  });
  await scenario("spatial-focus-collapse-arrange-and-return", async () => {
    const work = doc([
      base("window", "关卡编辑器", 42, 90, {width:620,height:450}),
      base("window", "着色器", 468, 150, {width:620,height:460}),
      base("window", "打包日志", 2800, 230, {width:860,height:490})
    ]);
    await reset(work);
    await at("[data-card=关卡编辑器] .infd-card-body", "left", 0.2, 0.5);
    await key("Right", ["alt"]);
    assert.deepEqual(await selected(), ["着色器"]);
    await key("M");
    await until("!!document.querySelector('[data-dock-id=着色器]') && !document.querySelector('[data-card=着色器]')", "minimized to dock");
    const collapsed = await saved();
    assert.equal(collapsed.scene.cards[1].width,620);
    await reset(collapsed);
    await screenshot("review-node");
    await click("还原窗口 · 着色器");
    assert.deepEqual(await selected(), ["着色器"]);
    await key("Right", ["alt"]);
    assert.deepEqual(await selected(), ["打包日志"]);
    await reset(work);
    await menu("排列", "自动排列可见窗口");
    await screenshot("review-arrange-visible");
    assert.deepEqual((await cards())[2],work.scene.cards[2]);
    assert.ok((await cards())[1].x > 661 || (await cards())[1].y > 539);
    await key("Z", ["control"]);
    assert.deepEqual((await saved()).scene, work.scene);
    await key("A", ["alt"]);
    assert.notDeepEqual((await saved()).scene, work.scene);
    await key("Z", ["control"]);
    assert.deepEqual((await saved()).scene, work.scene);
    await click("漫游画布");
    await screenshot("review-bearings");
    await click("前往 打包日志");
    assert.deepEqual(await selected(), ["打包日志"]);
    assert.equal(await run("document.querySelectorAll('.infd-bearing').length"),0);
  });
  await scenario("toolbar-labels-and-window-drag-space-survive-narrow-slots", async () => {
    const workspace = doc([]);
    workspace.active = "day";
    workspace.snapshots = [{ id: "day", name: "UE5 · 场景灯光对比与性能验证", scene: workspace.scene }];
    await reset(workspace, "restore");
    await add(windows.slice(0, 2));
    await key("A",["control"]);
    for (const width of [1220, 1161, 1160, 1081, 1080, 941, 940, 886, 885, 811, 810, 786, 785, 676, 675, 549, 548, 496, 495, 411, 410, 361, 360, 320]) {
      const slot = await run(`(() => {
        const root = document.querySelector('.infd-toolbar');
        root.style.cssText = 'width: ${width}px; flex:none';
        const buttons = [...root.querySelectorAll('button')].filter(e => e.offsetWidth);
        return {
          drag: root.querySelector('.infd-titlebar-drag').getBoundingClientRect().width,
          group: buttons.some(e => e.ariaLabel === "编组"),
          overflow: buttons.at(-1).getBoundingClientRect().right - root.getBoundingClientRect().right,
          cropped: [...root.querySelectorAll('.infd-compact-caption')].some(e => e.clientWidth && e.scrollWidth > e.clientWidth),
          smallIcon: buttons.some(e => e.querySelector('svg')?.getBoundingClientRect().width < 12)
        };
      })()`);
      assert.ok(slot.drag >= 24 && slot.overflow < 1 && !slot.cropped && !slot.smallIcon, width + " " + JSON.stringify(slot));
      if (width >= 900) assert.ok(slot.group, "group shortcut at " + width);
      if (width === 785) await screenshot("review-compact-toolbar");
    }
  });
  await scenario("select-with-ctrl-then-group-minimize-and-undo-in-one-step", async () => {
    const list = [
      base("window", "编辑器", 72, 78), base("window", "输出", 420, 152),
      base("launcher", "常用工具", 820, 164, { tiles: [] }),
      base("window", "后台", 140, 410, { collapsed: true })
    ];
    await reset(doc(list));
    await at("[data-card=编辑器] .infd-card-body");
    const origin = await point(el(".infd-canvas"), 0, 0);
    await drag({ x: origin.x + 385, y: origin.y + 118 }, { x: origin.x + 705, y: origin.y + 346 }, { modifiers: 2 });
    assert.deepEqual(await selected(), ["编辑器", "输出"]);
    assert.ok(await run("document.querySelector('.infd-titlebar-drag').getBoundingClientRect().width >= 24"));
    await screenshot("review-batch");
    await click("编组");
    assert.ok((await cards())[0].bundle);
    await click("取消编组");
    const ungrouped = await cards();
    assert.deepEqual(JSON.parse(JSON.stringify(ungrouped)), list);
    await click("最小化所选窗口");
    assert.deepEqual((await cards()).filter(c => c.collapsed).map(c => c.id), ["编辑器", "输出", "后台"]);
    assert.equal(await run("document.querySelectorAll('[data-dock-id]').length"), 3);
    await screenshot("review-batch-undo");
    await click("撤销最小化");
    assert.equal(await run("!!document.querySelector('.infd-status')"), false);
    assert.deepEqual(await cards(), ungrouped);
    await key("A", ["control"]);
    await key("Escape");
    assert.deepEqual(await selected(), []);
    await key("A", ["control"]);
    await click("排列");
    await screenshot("review-batch-menu");
    await click("取消选择");
    assert.deepEqual(await selected(), []);
    await key("A", ["control"]);
    await key("M");
    assert.deepEqual((await cards()).filter(c => !c.collapsed).map(c => c.id), ["常用工具"]);
    await key("Z", ["control"]);
    assert.deepEqual(await cards(), ungrouped);
    await at("[data-card=输出] .infd-card-body");
    await key("M");
    await click("聚焦所选");
    assert.deepEqual((await cards()).filter(c => c.collapsed).map(c => c.id), ["后台"]);
  });
  await scenario("group-handle-tint-align-close-and-start-preserve-membership", async () => {
    const apps = [
      base("window","Editor",65,120,{width:536,height:350,sourceTitle:"Editor",instanceKey:"1".repeat(64)}),
      base("window","Profiler",672,180,{width:412,height:280,sourceTitle:"Original title",instanceKey:"2".repeat(64)})
    ];
    await reset(doc(apps), "caption");
    await run("fixture.groupTargets=true");
    await key("A", ["control"]);
    await key("G", ["shift"]);
    await until("fixture.saved.scene.cards.every(c=>c.target?.id && c.bundle)", "group has reusable launch slots");
    const group = "组操作 · 编组 1";
    await menu(group, "组颜色");
    await click("薄荷");
    assert.ok((await cards()).every(c=>c.bundleColor==="#44b999"));
    const start = await point(el(".infd-bundle-bar strong"));
    await drag(start, { x:start.x+48, y:start.y+12 }, { modifiers:1 });
    assert.ok((await cards()).every((c,i)=>c.x===apps[i].x+48 && c.y===apps[i].y+12));
    await menu(group, "对齐组内窗口");
    await click("横向排齐");
    const aligned = await cards();
    assert.equal(aligned[0].y,aligned[1].y);
    assert.ok(aligned[1].x>=aligned[0].x+aligned[0].width);
    assert.ok(aligned.every((c,i)=>c.width===apps[i].width && c.height===apps[i].height));
    await menu(group, "关闭组内窗口…");
    await until("fixture.surfaces.at(-1)?.length===2 && fixture.surfaces.at(-1).every(s=>s.mirror && s.dimmed && !s.controls) && !fixture.thumbnails.length",
      "dialog dims both applications without floating native controls or map previews");
    await screenshot("review-group-close");
    await key("Escape");
    await until("fixture.surfaces.at(-1)?.every(s=>!s.dimmed && s.controls)", "restore each original control strip");
    assert.deepEqual(await run("fixture.calls"), []);
    await menu(group, "关闭组内窗口…");
    await click("关闭窗口");
    assert.deepEqual(await run("fixture.calls"), [["close","app0"],["close","app1"]]);
    await run("for (const id of ['app0','app1']) fixture.event({kind:'released',id,closed:true})");
    await until("document.querySelectorAll('.infd-placeholder').length===2", "closed applications keep their places");
    assert.equal(await run("[...document.querySelectorAll('.infd-placeholder button')].every(b=>b.textContent.trim()==='启动窗口')"),true);
    assert.deepEqual(await cards(),aligned);
    await menu(group, "启动整组");
    await until("fixture.surfaces.at(-1)?.filter(s=>s.id.startsWith('new-')).length===2 && !document.querySelector('[data-zooming]')",
      "both windows opened in their own slots");
    assert.deepEqual((await cards()).map(c => c.name), ["app0", "Profiler"], "only unedited titles follow reopened windows");
    assert.ok((await cards()).every((c,i)=>c.bundle===aligned[i].bundle && c.bundleColor===aligned[i].bundleColor &&
      c.x===aligned[i].x && c.y===aligned[i].y));
    await screenshot("review-group-running");
  });
  await scenario("free-group-name-move-focus-restore-and-undo", async () => {
    await reset(doc([base("window", "故事板", 92, 122), base("window", "分镜", 446, 225), base("window", "素材", 836, 82)]));
    await at(".infd-canvas", "left", 0.6, 0.9);
    await key("A", ["control"]);
    await key("G", ["control"]);
    let list = await cards();
    assert(list[0].bundle && list.every(c => c.bundle === list[0].bundle));
    await menu("组操作 · 编组 1", "重命名组…");
    await name("剪辑工作台");
    list = await cards();
    assert(list.every(c => c.bundleName === "剪辑工作台"));
    await at(".infd-canvas", "left", 0.6, 0.9);
    const pointA = await point(el("[data-card=故事板] .infd-card-body"));
    await drag(pointA, { x: pointA.x + 68, y: pointA.y + 87 }, { modifiers: 1 });
    assert((await cards()).every((c, i) => c.x === list[i].x + (i?0:68) && c.y === list[i].y + (i?0:87)));
    assert.deepEqual(await selected(), ["故事板"]);
    assert.ok(await run("Math.abs(parseFloat(document.querySelector('.infd-bundle').style.left)-148)<.1"));
    await at(".infd-bundle-bar strong");
    await at(".infd-canvas","middle",.6,.9);
    assert.ok(await run("!!document.querySelector('.infd-bundle[data-active=true]')"));
    assert.deepEqual(await selected(), []);
    await screenshot("review-group");
    await key("2");
    await reset(await saved());
    await click("定位对象");
    await text("剪辑工作台");
    await screenshot("review-group-find");
    await key("Enter");
    assert.ok(await run("!!document.querySelector('.infd-bundle[data-active=true]')"));
    assert.deepEqual(await selected(), []);
    await more("故事板", "从组中移出");
    assert(!(await cards())[0].bundle && (await cards())[1].bundle);
    await more("故事板","加入组");
    await click("剪辑工作台");
    assert.ok((await cards()).every(c=>c.bundleName==="剪辑工作台"));
    await menu("组操作 · 剪辑工作台", "锁定整组");
    const locked = await cards();
    const here = await point(el("[data-card=故事板] .infd-card-body"));
    await drag(here,{x:here.x+56,y:here.y+46});
    assert.deepEqual(await cards(),locked);
    await menu("组操作 · 剪辑工作台", "解锁整组");
    await at("[data-card=分镜] .infd-card-body");
    await key("G", ["control", "shift"]);
    assert((await cards()).every(c => !c.bundle && !c.bundleName));
    await key("Z", ["control"]);
    assert.equal((await cards())[1].bundleName, "剪辑工作台");
  });
  await scenario("media-drop-playback-arrangement-and-restore", async () => {
    await reset(doc([]), "media");
    await screenshot("review-empty");
    assert.equal(await run("!!document.querySelector('[aria-label=图片与视频],#infd-media')"), false);
    const drop = libraryUuid => run(`(() => {
      const target = document.querySelector('.infd-canvas');
      const dataTransfer = new DataTransfer();
      dataTransfer.setData('application/x-mangoo-media', JSON.stringify({libraryUuid:${q(libraryUuid)}, ids:[1,2,3,7,7]}));
      for (const type of ['dragover','drop']) target.dispatchEvent(new DragEvent(type,
        {bubbles:true,cancelable:true,dataTransfer,clientX:550,clientY:360}));
    })()`);
    await drop("unrelated-library");
    assert.equal((await cards()).length, 0, "a stale library drag cannot add records");
    await drop("fixture-library");
    await until("document.querySelectorAll('.infd-media-content img').length===4", "image and video drag loads unique records");
    assert(await run("[...document.querySelectorAll('[data-kind=media]')].every(c=>getComputedStyle(c).borderTopWidth==='0px' && !c.querySelector('header'))"));
    await screenshot("review-gallery");
    for (const [label, axis, shot] of [["横向平铺", "y", "row"], ["纵向平铺", "x", "column"]]) {
      await menu("排列", label);
      const line = await cards();
      assert.equal(new Set(line.map(c => c[axis])).size, 1);
      await screenshot("review-media-" + shot);
    }
    await menu("排列", "网格排列");
    assert.equal((await cards()).length, 4);
    assert((await cards()).every(c => c.media?.libraryUuid === "fixture-library" && !c.stack));
    await click("播放视频");
    await until("document.querySelector('video')?.currentTime>0.05", "playing video");
    await screenshot("review-playback");
    const snapshot = await saved();
    assert(!JSON.stringify(snapshot).includes("blob:"));
    await reset(snapshot, "media");
    await until("document.querySelectorAll('.infd-media-content img').length===4", "restored images and poster");
    assert.equal(await run("!!document.querySelector('video')"), false, "no autoplay after restart");
    await click("定位对象");
    await click("媒体");
    await screenshot("review-media-search");
    await reset(snapshot);
    await until("document.querySelectorAll('.infd-media-message').length===4", "wrong library is not read");
    await screenshot("review-media-offline");
  });
  await scenario("gesture-reference-in-menu-and-from-canvas-keyboard", async () => {
    await reset(undefined, "surfaces");
    await menu("工作区", "快捷键与手势…");
    await until("document.querySelector('#infd-shortcuts')?.dataset.overlayState === 'open'", "show gesture reference");
    await status("Win + 滚轮");
    await status("Ctrl + F");
    assert.ok(await run("Array.from(document.querySelectorAll('.infd-keys dl > div')).every(el=>el.scrollWidth <= el.clientWidth)"));
    await screenshot("review-shortcuts");
    await click("关闭");
    await until("!document.querySelector('#infd-shortcuts')", "dismiss help");
    await at(".infd-canvas", "left", .7, .7);
    await cmd("Input.dispatchKeyEvent", { type: "keyDown", code: "Slash", key: "?", modifiers: 8 });
    await cmd("Input.dispatchKeyEvent", { type: "keyUp", code: "Slash", key: "?" });
    await until("document.querySelector('#infd-shortcuts')?.dataset.overlayState === 'open'", "question mark opens shortcuts");
    await key("Escape");
    await until("document.activeElement.matches('.infd-canvas')", "focus returns to canvas");
    await key("F", ["control"]);
    await until("!!document.querySelector('#infd-menu input:focus')", "find resumes");
    await text("?");
    assert.equal(await run("!!document.querySelector('#infd-shortcuts')"), false);
  });
  await scenario("reviewer-manages-and-undoes-layouts", async () => {
    await screenshot("review-initial");
    await at(".infd-canvas", "left", 0.7, 0.7);
    await key("S", ["control"]);
    await text("关卡评审");
    await screenshot("review-save");
    await key("Enter");
    await until("fixture.saved?.snapshots.length===1", "keyboard layout save");
    await menu("工作区 · 关卡评审", "布局另存为…");
    await text("关卡评审");
    await status("此布局名称已被使用");
    assert(await run("(" + ctl("保存") + ").disabled"));
    await click("取消");
    await menu("工作区 · 关卡评审", "重命名布局…");
    await text("美术验收");
    await screenshot("review-rename");
    await click("保存");
    assert.ok(!(await body()).includes("已保存布局「关卡评审」"));
    await menu("添加内容", "新增启动区");
    assert.equal(await run("!!document.querySelector('.infd-modified')"), true);
    await click("工作区 · 美术验收");
    await screenshot("review-layouts");
    await click("美术验收");
    assert.equal((await cards()).length, 1);
    await menu("排列", "撤销");
    assert.equal((await cards()).length, 2);
    await menu("工作区 · 美术验收", "删除布局…");
    await screenshot("review-delete");
    await click("取消");
    assert.equal((await saved()).snapshots.length, 1);
    await menu("工作区 · 美术验收", "删除布局…");
    await click("删除");
    assert.equal((await saved()).snapshots.length, 0);
    assert.equal((await cards()).length, 2);
    await menu("排列", "撤销");
    assert.equal((await saved()).snapshots[0].name, "美术验收");
  });
  await scenario("saved-layouts-stay-navigable-with-a-long-list", async () => {
    const initial = doc([base("window", "程序", 120, 80)]);
    initial.snapshots = Array.from({ length: 24 }, (_, i) => ({
      id: "layout-" + i, name: "工作区 " + (i + 1), scene: initial.scene,
    }));
    initial.active = "layout-23";
    await reset(initial);
    await click("工作区 · 工作区 24");
    await screenshot("review-long-layout");
    await until("document.activeElement?.title === '工作区 24'", "active snapshot in view");
    const bounds = await run(`(() => {
      const list = document.querySelector('.infd-snapshots');
      const bottom = list.getBoundingClientRect().bottom;
      const save = document.querySelector('#infd-menu [title="更新此布局"]').getBoundingClientRect();
      return [list.scrollHeight > list.clientHeight, document.activeElement.getBoundingClientRect().bottom <= bottom + 1,
        bottom <= save.top && save.bottom <= innerHeight];
    })()`);
    assert.deepEqual(bounds, [true, true, true]);
    await key("Home");
    await key("Enter");
    await until("fixture.saved?.active === 'layout-0'", "restore first layout");
  });
  await scenario("arrange-from-the-first-launcher-or-empty-canvas", async () => {
    await menu("排列", "全选对象");
    assert.deepEqual(await selected(), ["启动区"]);
    await key("Delete");
    assert.equal((await cards()).length, 0);
    await click("排列");
    assert.ok(await run("!!document.querySelector('#infd-menu button[title=收纳窗口…]:enabled')"));
    await click("撤销");
    assert.equal((await cards()).length, 1);
  });
  await scenario("recover-an-empty-view-without-moving-or-restoring-windows", async () => {
    const list = [base("window", "A", 2400, 1800), base("launcher", "B", 2750, 2100, { tiles: [] }), base("window", "C", 0, 0, { collapsed: true })];
    await reset(doc(list));
    await until("!!document.querySelector('.infd-empty button[aria-keyshortcuts=\"1\"]')", "recover from blank area");
    await screenshot("review-offscreen");
    await click("查看全部对象");
    await until("!document.querySelector('.infd-empty,.infd-canvas[data-navigating]') && document.querySelectorAll('[data-card]').length===2", "show both canvas objects");
    assert.deepEqual(await cards(), list);
    await key("Backspace");
    await until("!!document.querySelector('.infd-empty')", "previous camera is still available");
    await key("1");
    await until("!document.querySelector('.infd-empty,.infd-canvas[data-navigating]') && document.querySelectorAll('[data-card]').length===2", "1 also returns home");
    await reset(doc([list[2]]));
    assert.equal(await run("!!document.querySelector('.infd-empty')"), false);
  });
  await scenario("switcher-filters-and-batch-returns-windows", async () => {
    await reset(doc([base("window", "客户修改", 70, 60, { app: "Code", sourceTitle: "Lighting.cpp" })]), "surfaces");
    const icon = await run(`(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 24;
      const context = canvas.getContext('2d');
      context.fillStyle = '#307ad6';
      context.fillRect(1,2,22,20);
      context.fillStyle = 'white';
      context.fillRect(5,6,14,2);
      context.fillRect(5,11,9,2);
      return canvas.toDataURL();
    })()`);
    await add(windows.slice(0, 2).map(w => ({...w,icon})));
    await click("定位对象");
    await until("document.querySelectorAll('#infd-menu .overlay-menu-item-icon img').length===2","original app icons");
    assert.ok(await run("[...document.querySelectorAll('#infd-menu .overlay-menu-item-icon img')].every(img=>img.src===" + q(icon) + " && img.naturalWidth>0)"));
    await screenshot("review-finder");
    await click("待关联");
    assert.equal(await run("document.querySelectorAll('#infd-results[role=listbox] [role=option]').length"), 1);
    await at("#infd-menu input");
    await text("lighting");
    await key("Enter");
    assert.deepEqual(await selected(), ["客户修改"]);
    await at(".infd-canvas", "left", 0.01, 0.03);
    await menu("排列", "选择全部窗口");
    assert.equal((await selected()).length, 3);
    await more("Editor", "移出画布");
    await until("fixture.calls.filter(c=>c[0]==='release').length===2", "return both selected live windows");
    assert.equal((await cards()).length, 0);
    assert.equal(await run("document.querySelectorAll('[data-window-slot]').length"), 0);
  });
  await scenario("finder-prefers-an-exact-name-and-keeps-text-editable", async () => {
    const entries = [
      base("window","Lightmass",60,40,{app:"Code",instanceKey:"a".repeat(64)}),
      base("window","Light",420,40,{app:"Editor",instanceKey:"b".repeat(64)}),
      base("window","Design",780,40,{app:"Explorer",instanceKey:"c".repeat(64),collapsed:true,
        target:{id:"d",label:"资料",kind:"folder",detail:"Z:\\项目\\关卡\\灯光"}}),
      base("library","Library",220,380)
    ];
    await reset(doc(entries), "caption");
    const choice = "document.getElementById(document.querySelector('#infd-menu input').getAttribute('aria-activedescendant'))";
    await click("定位对象");
    await text("ＬＩＧＨＴ");
    assert.equal(await run(choice + ".ariaLabel"), "Light", "exact width-normalized name first");
    await key("Down");
    assert.equal(await run(choice + ".ariaLabel"), "Lightmass");
    assert.equal(await run("document.activeElement.ariaLabel"), "搜索对象");
    await text("mass");
    assert.equal(await run("document.querySelectorAll('#infd-results [role=option]').length"),1);
    await key("F", ["control"]);
    await text("项目/关卡 灯光");
    assert.equal(await run(choice + ".ariaLabel"), "Design");
    assert.match(await run(choice + ".innerText"),/已最小化/);
    await click("媒体");
    await status("未找到匹配的对象");
    await click("在全部中搜索");
    assert.equal(await run("document.activeElement.value"),"项目/关卡 灯光");
    await screenshot("review-finder-ranked");
    await key("Enter");
    await until("!!document.querySelector('[data-card=Design][data-selected=true]')", "a hidden match is restored");
    assert.deepEqual(await selected(),["Design"]);
    assert.equal((await cards()).find(c=>c.id==="Design").collapsed,false);
  });
  await scenario("dock-and-tab-actions-never-release-another-window", async () => {
    const pair = [
      base("window","Editor",50,60,{width:530,height:350,bundle:"work",instanceKey:"1".repeat(64)}),
      base("window","Files",620,60,{width:530,height:350,bundle:"work",instanceKey:"2".repeat(64)})
    ];
    await reset(doc(pair), "caption");
    await until("fixture.surfaces.at(-1)?.length===2", "both windows are live");
    const send = (phase,id,ctrl=false) => run("fixture.event(" + q({kind:"caption",
      caption:{phase, id, x:180, y:120, ctrl}}) + ")");
    await send("select", "app0");
    await until("document.querySelectorAll('[data-card][data-selected=true]').length===1", "one grouped application selected");
    await send("select", "app1", true);
    await until("!document.querySelector('[data-card][data-selected=true]') && !!document.querySelector('.infd-bundle[data-active=true]')",
      "selecting the entire group highlights its frame");
    await send("collapse", "app0");
    await until("!!document.querySelector('[data-dock-id=Editor]')", "one window in dock");
    await key("G", ["control","shift"]);
    assert.ok((await cards()).every(c=>c.bundle==="work"), "docked window does not ungroup the canvas");
    await click("排列");
    assert.equal(await run("!!document.querySelector('#infd-menu [title=放大整组]')"), false);
    await key("Escape");
    await at("[data-dock-id=Editor]", "right");
    await click("移回桌面");
    await until("fixture.saved.scene.cards.length===1", "return only the clicked dock entry");
    assert.deepEqual(await run("fixture.calls.filter(c=>c[0]==='release')"), [["release", "app0"]]);
    assert.equal((await cards())[0].id, "Files");
    assert.ok(!(await cards())[0].bundle);
    await reset(doc(pair.map((c,i)=>({...c,x:50,stack:"tabs",bundle:undefined,tabOrder:i}))), "caption");
    await until("fixture.surfaces.at(-1)?.some(s=>s.id==='app1' && s.caption)", "current tab");
    await send("menu", "app1");
    await until("!!document.querySelector('[data-overlay-state=open]#infd-menu')", "native menu is open");
    await click("移回桌面");
    await until("fixture.saved.scene.cards.length===1", "the other tab stays on the desktop");
    assert.equal((await cards())[0].id,"Editor");
    assert.ok(!(await cards())[0].stack);
  });
  await scenario("batch-return-retains-only-the-window-that-could-not-leave", async () => {
    await reset(doc([]), "surfaces");
    await add();
    assert.equal((await selected()).length, 3);
    await run("fixture.failedRelease='w1'");
    await more("Editor", "移回桌面");
    await until("fixture.calls.filter(c=>c[0]==='release').length===3 && fixture.saved.scene.cards.length===1",
      "return continues past a busy window");
    assert.equal((await cards())[0].name, "Files");
    assert.deepEqual(await selected(), ["Files"]);
    assert.equal(await run("document.querySelector('[data-kind=window]').dataset.live"), "true");
    await status("原窗口暂时忙碌");
    await run("fixture.failedRelease=null");
    await more("Files", "移回桌面");
    assert.equal((await cards()).length, 0);
  });
  await scenario("arrangement-submenu-preview-and-even-spacing", async () => {
    const initial = [40, 340, 960].map((x, i) => base("window", "草图 " + i, x, 80 + i * 50));
    await reset(doc(initial));
    await at(".infd-canvas", "left", 0.5, 0.85);
    await key("A", ["control"]);
    await click("排列");
    await screenshot("review-arrange");
    await mouse("mouseMoved", await point(ctl("对齐所选对象…")));
    await until("!!document.querySelector('#infd-submenu-1[data-overlay-state=open]')", "hover opens the alignment submenu");
    assert.ok(await run("document.getElementById('infd-menu').getBoundingClientRect().right <= document.getElementById('infd-submenu-1').getBoundingClientRect().left + 6"));
    await screenshot("review-align");
    await click("对齐所选对象…");
    await key("Left");
    assert.equal(await run("document.activeElement.title"), "对齐所选对象…");
    await key("Right");
    await until("!!document.querySelector('#infd-submenu-1[data-overlay-state=open]')", "open submenu with right arrow");
    await mouse("mouseMoved", await point(ctl("水平等间距")));
    await until("document.querySelectorAll('[data-card]')[1].style.left==='500px'", "preview equal gaps");
    assert.deepEqual(await cards(), initial);
    await click("水平等间距");
    assert.equal((await cards())[1].x, 500);
    await menu("排列", "撤销");
    assert.deepEqual(await cards(), initial);
  });
  await scenario("organize-launchers-and-choose-which-apps-to-reopen", async () => {
    await menu("添加内容", "应用磁贴…");
    await menu("添加内容", "新增启动区");
    await at(tileSelector, "right");
    await click("移到其他启动区");
    await screenshot("review-move-tile");
    await click("启动区 2");
    assert.deepEqual((await cards()).map(c => c.tiles.length), [0, 1]);
    const work = ["引擎", "编辑器", "参考资料"].map((name, i) => base("window", name, 10 + i * 320, 100,
      { target: { kind: "application", label: name, id: String(i) } }));
    await reset(doc(work));
    await menu("工作区", "打开缺少的窗口…");
    await click("取消全选");
    assert.equal(await run("document.querySelector('#infd-missing [aria-checked=true]')"), null);
    await click("全选");
    await click("引擎");
    assert.equal(await run("document.querySelectorAll('.infd-restore-copy small').length"), 0);
    await screenshot("review-missing");
    await click("打开 (2)");
    assert.deepEqual(await run("fixture.calls.filter(c=>c[0]==='launch').map(c=>c[1])"), ["1", "2"]);
  });
  await scenario("recover-windows-by-path-across-filters-and-check-hidden-picks", async () => {
    const projects = ["Environment", "Materials", "Models", "Animation", "Blueprints", "FX", "Plugins", "Profiler", "Output"];
    const work = projects.map((folder, i) => base("window", "工作目录" + i, i * 280, 98, {
      name: "工程文件", app: "Explorer", sourceTitle: folder + " - 文件资源管理器",
      target: { kind: "folder", label: folder, id: "project-" + i, detail: "D:\\Engine\\Game\\" + folder }
    }));
    await reset(doc(work));
    await menu("工作区", "打开缺少的窗口…");
    await until("!!document.querySelector('#infd-missing input:focus')", "long lists open on search");
    assert.equal(await run("document.querySelectorAll('#infd-missing [aria-checked=true]').length"), 0);
    await text("game/Ｍａｔ");
    await until("document.querySelectorAll('.infd-restore-copy').length===1", "partial folder name and path");
    await click("全选结果");
    await at("#infd-missing input");
    await key("A", ["control"]);
    await text("explorer prof");
    await status("筛选外已选 1 项");
    await key("Down");
    await until("document.activeElement.matches('#infd-missing [role=checkbox]')", "move from search to matching row");
    await key("Space");
    await status("打开 (2)");
    await screenshot("review-missing-filtered");
    await click("筛选外已选 1 项");
    assert.equal(await run("document.querySelectorAll('#infd-missing [aria-checked=true]').length"), 2);
    await screenshot("review-missing-projects");
    await text("no-such-directory");
    await click("清除搜索");
    await click("打开 (2)");
    assert.deepEqual(await run("fixture.calls.filter(c=>c[0]==='launch').map(c=>c[1])"), ["project-1", "project-7"]);
    assert.equal(await run("!!document.querySelector('.infd-status')"), false);
  });
  await scenario("native-projections-scale-the-whole-client-and-chrome", async () => {
    const sources = Array.from({length: 6}, (_, i) => base("window", "test" + i,
      24 + (i % 3) * 550, 24 + Math.floor(i / 3) * 390, {
        width: 530, height: 350, app: "tool", instanceKey: String(i + 1).repeat(64)
      }));
    const library = base("library", "Library", 24, 808, {width: 1080, height: 720});
    const original = [...sources, library];
    const latest = () => run("fixture.surfaces.at(-1)");
    for (const zoom of [0.17, 0.37, 0.55, 1, 1.35]) {
      await reset(doc(original, {x:0, y:0, zoom}), "composite");
      await until("fixture.surfaces.at(-1)?.some(s=>s.id==='app0')", "restored original viewport");
      const surfaces = await latest();
      if (zoom < 1) {
        assert.equal(surfaces.length, sources.length, "no four-window capture limit");
        const natural = await run("document.querySelector('.host-library-window')?.clientWidth");
        assert(natural >= 1070, "embedded library did not reflow or unmount");
      }
      const card = await run("document.querySelector('[data-card=test0]').getBoundingClientRect().toJSON()");
      const {rect, mirror} = surfaces.find(s => s.id === "app0");
      assert.equal(mirror, zoom !== 1);
      const title = await run("document.querySelector('[data-card=test0] header').getBoundingClientRect().toJSON()");
      for (const [actual,world] of [[card.width,530],[card.height,350],[rect.width,530],[rect.height,320],
        [rect.x-card.x,0],[rect.y-card.y,30],[title.width,530],[title.height,30],[title.bottom-rect.y,0],
        [title.x-rect.x,0],[card.bottom-rect.y-rect.height,0]]) {
        assert(Math.abs(actual - zoom * world) < .1, JSON.stringify({ actual, world, zoom }));
      }
      assert.equal(await run("getComputedStyle(document.querySelector('[data-card=test0]')).borderLeftWidth"), "0px");
      assert.equal(await run("fixture.captures"), 0, "no screen capture requests on hosted windows");
      assert.deepEqual(await cards(), original);
      if (zoom === .17 || zoom === 1) {
        const start = await point(el("[data-card=test0] .infd-window-grip"));
        await drag(start, { x: start.x + 68, y: start.y + 57 }, { modifiers: 1, during: async () => {
          const slot = (await latest()).find(s=>s.id==="app0");
          assert(slot?.mirror, "drag projects the client throughout the gesture");
          assert(Math.abs(slot.rect.x-rect.x-68)<1 && Math.abs(slot.rect.y-rect.y-57)<1, "client tracks the card");
          assert(Math.abs(slot.rect.width-rect.width)<.1 && Math.abs(slot.rect.height-rect.height)<.1);
        }});
        assert.equal((await latest()).find(s=>s.id==="app0").mirror, zoom !== 1);
        assert.equal(await run("fixture.captures"), 0, "drag does not request captures");
        assert.equal(await run("fixture.calls.length"), 0, "drag does not transfer focus");
      }
      if (zoom === .37 || zoom === 1.35) {
        const viewBeforeClick = (await saved()).scene.view;
        assert.notEqual(await run("getComputedStyle(document.querySelector('[data-card=test0] .infd-card-body')).cursor"),"zoom-in");
        await at("[data-card=test0] .infd-card-body");
        assert.deepEqual(await selected(),["test0"]);
        assert.deepEqual((await saved()).scene.view,viewBeforeClick);
        assert.equal(await run("fixture.calls.length"),0,"ordinary click selects without entering");
        await at("[data-card=test0] .infd-card-body","left",.5,.5,4);
        await until("fixture.calls.some(c=>c[0]==='focus'&&c[1]==='app0')", "Win+click enters the real source");
        assert.equal((await saved()).scene.view.zoom, 1);
        assert.equal((await latest()).find(s=>s.id==="app0").mirror, false);
        assert.deepEqual(await cards(), original);
      }
      if (zoom === .55) {
        await at("[data-card=test0] .infd-window-grip");
        await key("Enter");
        await until("fixture.calls.some(c=>c[0]==='focus'&&c[1]==='app0')", "Enter returns to the native client");
        assert.equal((await saved()).scene.view.zoom, 1);
      }
    }
    await reset(doc(original), "composite");
    await click("漫游画布");
    assert((await latest()).every(s=>!s.mirror), "directions never take input from live windows");
    await click("漫游画布");
    await run("fixture.forceMirror = 'app0'");
    await at("[data-card=test0] .infd-window-grip");
    await key("Enter");
    await until("document.body.innerText.includes('暂时仅支持预览')", "constrained clients explain how to recover");
    assert.equal(await run("!!document.querySelector('[data-maximized=true]')"),false);
    assert.equal(await run("fixture.captures"), 0);
    assert.deepEqual(await cards(), original);
    const oversize = { ...sources[0], width: 1920, height: 1200 };
    const placed = [oversize, { ...library, y: 1260 }];
    await reset(doc(placed, {x:0, y:0, zoom:.37}), "composite");
    await at("[data-card=test0] .infd-card-body", "left", .5, .2, 4);
    await until("fixture.surfaces.at(-1).some(s=>s.oversized && !s.mirror) && fixture.calls.some(c=>c[0]==='focus'&&c[1]==='app0')",
      "oversized source can be operated at its own size");
    assert.equal(await run("!!document.querySelector('[data-maximized=true]')"),false);
    await key("Backspace");
    await until("!document.querySelector('[data-zooming]')","return to overview");
    assert.equal((await saved()).scene.view.zoom, .37);
    assert.deepEqual(await cards(), placed, "a temporary operation keeps the original geometry");
  });
  await scenario("native-title-drag-group-and-overlaid-controls", async () => {
    const original = [
      base("window","Editor",50,60,{width:530,height:350,bundle:"work",instanceKey:"1".repeat(64)}),
      base("window","Files",620,60,{width:530,height:350,bundle:"work",instanceKey:"2".repeat(64)}),
      base("library","Library",20,1240,{width:1080,height:720})
    ];
    const send = (phase, x=200, y=125) => run("fixture.event(" + q({kind:"caption",
      caption:{phase, id:"app0", x, y, alt:true, shift:false, ctrl:false}}) + ")");
    for (const zoom of [.17, .55, 1, 1.5]) {
      await reset(doc(original,{x:0,y:0,zoom}),"caption");
      await until("fixture.surfaces.at(-1)?.some(s=>s.id==='app0' && s.caption)", "native caption is part of the projection");
      const rect = await run("document.querySelector('[data-card=Editor]').getBoundingClientRect().toJSON()");
      const client = await run("fixture.surfaces.at(-1).find(s=>s.id==='app0')");
      assert(Math.abs(rect.y-client.rect.y)<.01 && Math.abs(rect.height-client.rect.height)<.01);
      assert.equal(await run("document.querySelector('[data-card=Editor] header strong').textContent"),"");
      const controls = await run("document.querySelector('[data-card=Editor] [data-caption-controls]').getBoundingClientRect().toJSON()");
      assert(Math.abs(controls.right-rect.right+2)<.04 && Math.abs(controls.top-rect.top-2)<.04);
      assert(client.radius > 0 && Math.abs(client.controls.x-controls.x)<.01 &&
        Math.abs(client.controls.width-Math.min(134,rect.width-4))<.1);
    }
    for (const zoom of [2.75,4]) {
      await reset(doc(original,{x:62,y:102,zoom}),"caption");
      await until("fixture.surfaces.at(-1)?.some(s=>s.id==='app0' && s.controls)", "zoomed proxy placement");
      const { controls, clip } = await run("fixture.surfaces.at(-1).find(s=>s.id==='app0')");
      assert(controls.x >= clip.x && controls.y >= clip.y && controls.x + controls.width <= clip.x + clip.width &&
        controls.y + controls.height <= clip.y + clip.height, "all caption actions stay inside the zoomed client");
      const buttons = await run(`Array.from(document.querySelectorAll('[data-card=Editor] [data-caption-controls] button'),
        el=>el.getBoundingClientRect().toJSON())`);
      assert.equal(buttons.length,3);
      assert(buttons.every(b=>Math.abs(b.width*3-controls.width)<1 && Math.abs(b.height-controls.height)<1));
    }
    await send("enter");
    await until("fixture.calls.some(c=>c[0]==='focus'&&c[1]==='app0')","native Win+click enters the requested surface");
    assert.equal((await saved()).scene.view.zoom,1);
    await reset(doc(original), "caption");
    await until("fixture.surfaces.at(-1)?.length===2 && !!fixture.zoomWheel", "both clients and wheel ready");
    const captionOpacity = name => run("getComputedStyle(document.querySelector('[data-card="+name+"] [data-caption-controls]')).opacity");
    await run("fixture.blockedPreview='app0'; fixture.zoomWheel({x:180,y:170,deltaY:440,held:true})");
    await until("document.querySelector('[data-card=Editor] .infd-placeholder')?.textContent.includes('Win + 左键进入')", "blocked surface offers entry");
    await until("+document.querySelector('.infd-canvas').dataset.zoom < .43", "zoom pending key release");
    assert.equal(await captionOpacity("Editor"),"1","the fallback still has its controls");
    assert.equal(await captionOpacity("Files"),"0","a native strip has no duplicate behind it");
    assert(await run("fixture.surfaces.at(-1).some(s=>s.id==='app1' && s.controls?.width>0)"),"glass hit targets remain measurable");
    await send("enter");
    await run("fixture.zoomWheel({x:180,y:170,end:true})");
    await until("!document.querySelector('[data-zooming]') && fixture.calls.some(c=>c[0]==='focus'&&c[1]==='app0')", "explicit entry wins over wheel return");
    assert.equal((await saved()).scene.view.zoom,1);
    assert.equal(await run("document.querySelectorAll('[data-card=Editor] .infd-placeholder').length"),0);
    await reset(doc(original), "caption");
    await until("fixture.surfaces.at(-1)?.length===2","two active clients");
    await send("start");
    await send("move",254,195);
    await until("fixture.surfaces.at(-1).every(s=>!s.mirror && (s.id==='app0' ? !s.contentSize : !!s.contentSize))", "native drag keeps both clients live");
    assert.equal(await captionOpacity("Editor"),"0","the strip travels with the dragged window");
    assert(await run("fixture.surfaces.at(-1).every(s => !!s.moving===(s.id==='app0') && s.controls && Math.abs(s.rect.y + 2 - s.controls.y)<.01 && Math.abs(s.rect.x + s.rect.width - 2 - s.controls.x - s.controls.width)<.01)"),
      "both native caption actions move in the same geometry update as the documents");
    await send("end",254,195);
    await until("fixture.surfaces.at(-1).every(s=>!s.mirror)", "group settles");
    assert.deepEqual((await cards()).slice(0,2).map(c=>[c.x,c.y]),[[104,130],[620,60]]);
    await send("toggle");
    await until("!!document.querySelector('[data-card=Editor][data-maximized]')","double-click on caption maximizes");
    await send("toggle");
    await until("!document.querySelector('[data-maximized]')", "double-click restores");
    await send("menu",305,200);
    await until("!!document.querySelector('#infd-menu') && fixture.surfaces.at(-1).some(s=>s.id==='app0' && s.occlusions.some(r=>r.height>60))", "native menu above editor");
    assert(await run("[...document.querySelectorAll('.infd-toolbar button:disabled,.infd-card button:disabled,#infd-menu button:disabled')].every(e=>getComputedStyle(e).cursor!=='not-allowed')"));
    await key("Escape");
    await send("start");
    await send("move",230,167);
    await send("cancel");
    assert.equal((await cards())[0].x,104);
  });
  await scenario("one-frame-for-pan-group-captions-and-map", async () => {
    const original = [
      base("window","Editor",75,80,{width:470,height:360,bundle:"work",instanceKey:"1".repeat(64)}),
      base("window","Files",588,80,{width:470,height:360,bundle:"work",instanceKey:"2".repeat(64)}),
      base("launcher","Tools",210,520,{width:340,height:185,tiles:[]}),
      base("library","Library",2440,1040,{width:1080,height:720})
    ];
    await reset(doc(original),"caption");
    await until("fixture.surfaces.at(-1)?.length===2 && fixture.thumbnails.length===2","both live titles and map slots");
    assert(await run("fixture.thumbnails.every(s=>s.minimap)"));
    await run(`(() => {
      fixture.frames = [];
      fixture.present = async (items, thumbnails) => {
        const canvas = document.querySelector('.infd-canvas'), r = canvas.getBoundingClientRect();
        const matrix = document.querySelector('.infd-map svg').getScreenCTM();
        const scale = +canvas.dataset.zoom;
        if (items.length === 2 && items.some(item=>item.moving)) {
          const errors = items.map(item => {
            const mini = thumbnails.find(t=>t.id===item.id);
            if (!mini?.caption || !item.controls) return 1000;
            const box = item.rect;
            const at = new DOMPoint(+canvas.dataset.viewX+(box.x-r.x)/scale,
              +canvas.dataset.viewY+(box.y-r.y)/scale).matrixTransform(matrix);
            return Math.max(Math.abs(box.y+2-item.controls.y),
              Math.abs(box.x+box.width-2-item.controls.x-item.controls.width),
              Math.abs(at.x-mini.rect.x), Math.abs(at.y-mini.rect.y),
              Math.abs(matrix.a*box.width/scale-mini.rect.width));
          });
          fixture.frames.push({roam:!!canvas.dataset.panning,scale,errors,
            distance:Math.abs(items[0].rect.x-items[1].rect.x)/scale});
        }
        await new Promise(resolve=>setTimeout(resolve, 33));
      };
    })()`);
    const grab = await point(el(".infd-bundle-bar strong"));
    await drag(grab,{x:grab.x+86,y:grab.y+29},{modifiers:1});
    await click("漫游画布");
    await drag({x:380,y:612},{x:430,y:636},{button:"middle"});
    await run("fixture.zoomWheel({x:490,y:310,deltaY:290,held:true})");
    await until("+document.querySelector('.infd-canvas').dataset.zoom < .6", "mid-zoom controls visible");
    await run("fixture.zoomWheel({end:true})");
    await until("!document.querySelector('[data-zooming]')", "settled after slow native presentation");
    const frames = await run("fixture.frames");
    assert.ok(frames.filter(f=>f.roam && f.scale===1).length >= 2 && frames.some(f=>!f.roam) &&
      frames.some(f=>f.scale<.65), "captured live, hand and scale gestures");
    for (const f of frames) {
      assert.ok(Math.max(...f.errors)<.16 && Math.abs(f.distance-513)<.16, JSON.stringify(f));
    }
    assert.equal(await run("getComputedStyle(document.querySelector('[data-card=Tools]')).transitionDuration"), "0s");
    await run("fixture.present=null");
    await click("漫游画布");
    await click("查看全部");
    await until("!document.querySelector('.infd-canvas[data-navigating]') && +document.querySelector('.infd-canvas').dataset.zoom < .5",
      "fit with a distant library");
    const mapPose = () => run(`(() => {
      const view = document.querySelector('.infd-map b').getBoundingClientRect();
      const mini = document.querySelector('[data-map-slot=app0]').getBoundingClientRect();
      return {view:view.y, mini:mini.y, scale:view.width/document.querySelector('.infd-canvas').clientWidth};
    })()`);
    const before = await mapPose();
    await drag({x:640,y:160},{x:640,y:244},{button:"middle"});
    const after = await mapPose();
    assert.ok(Math.abs(after.mini-before.mini)<.1 && Math.abs(after.view-before.view+84*before.scale)<.25,
      "fitting keeps enough minimap margin for the viewport to travel without moving the windows");
  });
  await scenario("software-paint-finishes-on-the-last-camera-pose", async () => {
    await reset(doc([
      base("window","Editor",140,120,{width:480,height:340,instanceKey:"1".repeat(64)}),
      base("library","Library",820,220,{width:1080,height:720})
    ]),"caption");
    await until("fixture.surfaces.at(-1)?.length === 1", "active editor");
    await run("fixture.software = true");
    await click("漫游画布");
    const start = await point(el("[data-card=Editor]"));
    const initial = await run("fixture.surfaces.at(-1)[0].rect.y");
    await mouse("mousePressed", start, {button:"middle",buttons:4,clickCount:1});
    for (const dy of [28, 62, -34, 18]) {
      await mouse("mouseMoved", {...start,y:start.y+dy},{button:"middle",buttons:4});
      await until("Number(document.querySelector('.infd-canvas').dataset.viewY) === " + -dy, "visible camera pose");
    }
    await mouse("mouseReleased",{...start,y:start.y+18},{button:"middle",clickCount:1});
    await until("fixture.surfaces.at(-1)[0]?.rect.y === " + (initial+18) + " && !fixture.surfaces.at(-1)[0].moving", "final placement");
    assert.ok(await run("fixture.surfaces.some(items=>items[0]?.moving)"));
    await click("漫游画布");
    await until("fixture.surfaces.at(-1)[0]?.mirror === false", "restore original application");
    assert.equal(await run("fixture.surfaces.at(-1)[0].rect.y"), initial+18);
  });
  await scenario("pan-through-start-keeps-projection-and-does-not-activate", async () => {
    const original = [
      base("window","Editor",140,120,{width:480,height:340,instanceKey:"1".repeat(64)}),
      base("library","Library",1250,220,{width:1080,height:720})
    ];
    await reset(doc(original),"caption");
    await click("漫游画布");
    const editor = el('[data-card=Editor]');
    const start = await point(editor);
    const cardPosition = 'document.querySelector("[data-card=Editor]").style.cssText';
    const initial = await run(cardPosition);
    await mouse("mouseMoved", start);
    await mouse("mousePressed", start, {button:"middle",buttons:4,clickCount:1});
    for (const dy of [48, 1, 0, -19, 0]) {
      await mouse("mouseMoved",{...start, y:start.y+dy},{button:"middle",buttons:4});
      await until(`document.querySelector('.infd-canvas[data-navigating]')?.dataset.viewY == ${-dy}`,
        "crossing the click threshold keeps the exact camera position");
      assert.equal(await run(cardPosition),initial,"the card keeps its local position while the world crosses zero");
    }
    await mouse("mouseReleased",start,{button:"middle",clickCount:1});
    await until("!document.querySelector('.infd-canvas[data-navigating]')","finish the reversal");
    assert.equal(await run("!!document.querySelector('[data-roaming],[data-gesture]')"),false,"the drag cannot lock future clicks into pan mode");
    await clickPoint(start);
    await until("!!document.querySelector('[data-card=Editor][data-selected=true]')","a subsequent click selects the editor");
  });
  await scenario("native-resize-and-blank-click-dismissal", async () => {
    const initial = [
      base("window", "Editor", 30, 70, {width:560, height:480, instanceKey:"a".repeat(64)}),
      base("window", "Files", 650, 70, {width:560, height:480, instanceKey:"b".repeat(64)}),
      base("library", "Library", 24, 1500, {width:1080, height:720}),
    ];
    await reset(doc(initial), "composite");
    const bothLive = "fixture.surfaces.at(-1)?.length===2 && fixture.surfaces.at(-1).every(s=>!s.mirror)";
    await until(bothLive, "two unobstructed 1:1 clients");
    await run("fixture.popupStart=fixture.surfaces.length");
    await at("[data-card=Editor] .infd-window-grip", "right", .22, .5);
    await until("!!document.getElementById('infd-menu') && fixture.surfaces.at(-1).some(s=>s.id==='app0' && s.occlusions.length)",
      "a right-click menu cuts out only its overlap with the editor");
    assert(await run("fixture.surfaces.at(-1).some(s=>s.id==='app1' && !s.occlusions.length)"),
      "an unrelated client is not occluded");
    await screenshot("review-live-context-menu");
    const blank = await point(el(".infd-canvas"), .5, .92);
    assert(await run("!document.elementFromPoint(" + blank.x + "," + blank.y + ").closest('.infd-minimap,[data-card]')"));
    await clickPoint(blank);
    await until("!document.getElementById('infd-menu') && fixture.surfaces.at(-1).every(s=>!s.occlusions.length)",
      "blank space dismisses the context menu and restores the affected region");
    assert(await run("fixture.surfaces.slice(fixture.popupStart).every(items=>items.length===2 && items.every(s=>!s.mirror))"),
      "no frame switches the clients to thumbnails when opening or closing the menu");
    await click("工作区");
    await until("!!document.getElementById('infd-menu')", "titlebar menu opened");
    await clickPoint(blank);
    await until("!document.getElementById('infd-menu')", "blank space dismisses the titlebar menu");
    await more("Editor", "重命名…");
    await until("!!document.querySelector('#infd-name input')", "rename dialog opened");
    await text("discard this draft");
    await clickPoint(blank);
    await until("!document.getElementById('infd-name')", "blank space cancels the rename dialog");
    assert.deepEqual(await cards(), initial, "dismissing the dialog never commits the draft");
    const edge = await point(el("[data-card=Editor] [data-edge=e]"));
    const original = await run("document.querySelector('[data-card=Editor]').getBoundingClientRect().toJSON()");
    assert(edge.x > original.right && edge.x <= original.right + 5, "the resize grip leaves the native scrollbar accessible");
    await drag(edge, {x:edge.x + 32, y:edge.y}, {modifiers:1,during:async () => {
      await until("fixture.surfaces.at(-1)?.some(s=>s.id==='app0' && s.mirror && s.contentSize?.width===592)",
        "the client resizes before releasing the edge");
      assert(await run("fixture.surfaces.at(-1).some(s=>s.id==='app1' && !s.mirror)"),"other clients stay live");
    }});
    await until(bothLive + " && fixture.surfaces.at(-1).some(s=>s.id==='app0' && s.rect.width===592 && s.rect.height===450)",
      "the original client fills the edited card, leaving only the title strip");
    assert.equal((await cards())[0].width, 592);
    assert.deepEqual((await cards())[1], initial[1]);
  });
  await scenario("overview-resize-hit-targets-and-drop-intent", async () => {
    const original = [
      base("window","Editor",80,120,{width:1000,height:630,instanceKey:"a".repeat(64)}),
      base("window","Files",1920,120,{width:1000,height:630,instanceKey:"b".repeat(64)}),
      base("library","Library",24,1700,{width:1080,height:720})
    ];
    for (const zoom of [.17,.37,.55]) {
      await reset(doc(original,{x:0,y:0,zoom}),"composite");
      await until("fixture.surfaces.at(-1)?.some(s=>s.id==='app0' && s.mirror)", "scaled app");
      const card = await run(el("[data-card=Editor]")+".getBoundingClientRect().toJSON()");
      for (const direction of ["n","s","w","e","nw","ne","sw","se"]) {
        const grip = el("[data-card=Editor] [data-edge="+direction+"]");
        const hit = await run("(()=>{const g="+grip+",r=g.getBoundingClientRect();return [Math.min(r.width,r.height),document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.dataset.edge]})()");
        assert(hit[0]>=4 && hit[1]===direction,JSON.stringify({direction,zoom,hit}));
      }
      const edge = await point(el("[data-card=Editor] [data-edge=e]"));
      assert(edge.x > card.right);
      await drag(edge,{x:edge.x+zoom*200,y:edge.y},{modifiers:1,during:async () => {
        await until("fixture.surfaces.at(-1)?.some(s=>s.id==='app0' && Math.abs(s.contentSize?.width-1200)<4 && s.contentSize?.height===600)",
          "overview resize updates logical size while the mouse is still down");
      }});
      assert(Math.abs((await cards())[0].width-1200)<4);
      const origin = await point(el("[data-card=Editor] .infd-window-grip"));
      await drag(origin,await point(el("[data-card=Files] .infd-card-body")));
      assert((await cards()).every(c=>!c.stack && !c.group), "dropping over content should not merge windows");
    }
  });
  await scenario("working-sizes-in-an-occupied-desktop", async () => {
    const roles = [
      ["Unreal Editor · Level", "UnrealEditor", 1740, 920],
      ["IDE · Build", "devenv", 1220, 820],
      ["Browser · Reference", "browser", 980, 780],
      ["Project brief", "writer", 740, 980],
      ["Sprint board", "planner", 1080, 690],
      ["Assets", "explorer", 810, 550]
    ];
    const existing = Array.from({ length: 18 }, (_, i) => {
      const [name, app, w, h] = roles[i % roles.length];
      return base("window", name + " " + i, (i % 6 - 2) * 1680, (Math.floor(i / 6) - 1) * 950,
        { app, width: w - i, height: h + i, pinned: i % 4 === 0 });
    });
    const overview = { x: -2100, y: -1800, zoom: 0.16 };
    const entries = roles.map(([title, app, width, height], i) => ({
      id: "role-" + i, title, app, contentSize: { width, height }
    }));
    const measurements = [];
    async function bodySize(id, minWidth, minHeight) {
      await until("!document.querySelector('.infd-canvas[data-zooming]') && fixture.surfaces.at(-1)?.some(s=>s.id===" + q(id) + ")", "new foreground client after camera settles");
      const surface = await run("fixture.surfaces.at(-1).find(s=>s.id===" + q(id) + ")");
      assert(surface.clip.width >= minWidth && surface.clip.height >= minHeight, JSON.stringify(surface));
      assert(Math.abs(surface.clip.width - surface.rect.width) < 1 && Math.abs(surface.clip.height - surface.rect.height) < 1,
        "new client edges are reachable");
      measurements.push({ id, width: surface.clip.width, height: surface.clip.height, zoom: (await saved()).scene.view.zoom });
    }
    try {
      win.setContentSize(1600, 960);
      await reset(doc(existing, overview), "surfaces");
      await add([entries[0]]);
      await bodySize(entries[0].id, 1400, 800);
      await click("上一视角");
      assert.deepEqual((await saved()).scene.view, overview);
      await add(entries.slice(1));
      for (const entry of entries.slice(1)) await bodySize(entry.id, 270, 190);
      const occupied = JSON.parse(JSON.stringify(await cards()));
      assert.equal(occupied.length, 24);
      const viewport = await run("(() => {const c=document.querySelector('.infd-canvas');return [c.clientWidth,c.clientHeight]})()");
      for (const [i,c] of occupied.slice(existing.length).entries()) {
        const original = entries[i].contentSize;
        assert(c.width <= viewport[0] - 48 && c.height <= viewport[1] - 48);
        assert(Math.abs(c.width/original.width - (c.height-30)/original.height) < .002);
        if (original.width <= viewport[0]-48 && original.height+30 <= viewport[1]-48)
          assert.deepEqual([c.width,c.height], [original.width,original.height+30]);
      }
      assert.deepEqual(occupied.slice(0, existing.length), existing);
      await click("上一视角");
      assert.deepEqual((await saved()).scene.view, overview);
      win.setContentSize(720, 560);
      await reset(doc(occupied, overview), "surfaces");
      await run("fixture.received=" + q({ ...entries[3], id: "compact-document", title: "Milestone review" }));
      await menu("添加内容", "开启拖入区…");
      await bodySize("compact-document", 310, 410);
      const afterDrop = await cards();
      const portrait = afterDrop.find(c => c.name === "Milestone review");
      assert(portrait.height <= 560 && Math.abs(portrait.width/(portrait.height-30)-740/980)<.002);
      assert.deepEqual(afterDrop.slice(0, occupied.length), occupied);
      await run("fixture.nextWindow=" + q({ ...entries[2], id: "new-reference" }));
      await menu("添加内容", "启动应用到画布…");
      await bodySize("new-reference", 510, 410);
      const reference = (await cards()).at(-1);
      assert.equal(reference.name, "Browser · Reference");
      assert(reference.width <= 720 && reference.height <= 560);
      assert(Math.abs(reference.width/(reference.height-30)-980/780)<.002, "the launched client fits at its original aspect ratio");
      assert.deepEqual((await cards()).slice(0, afterDrop.length), afterDrop);
      await fs.writeFile(path.join(output, "working-client-sizes.json"), JSON.stringify(measurements, null, 2));
    } finally {
      win.setContentSize(1360, 840);
    }
  });
  await scenario("developer-recovers-an-editor-from-an-occupied-desktop", async () => {
    const parked = Array.from({ length: 16 }, (_, i) => base("window", "旧项目 " + i, i * 900, -1500));
    const toolWindows = [
      { id: "editor-work", app: "Rider", title: "World Streaming" },
      { id: "tracker-work", app: "msedge", title: "World Streaming" },
      { id: "design-work", app: "Obsidian", title: "关卡说明" }
    ];
    await reset(doc(parked), "surfaces");
    await run("fixture.choices=" + q(toolWindows));
    await at(".infd-canvas", "left", 0.03, 0.05);
    await key("O", ["control"]);
    await until("fixture.saved?.scene.cards.length===19", "one collection added the three applications");
    await run("document.querySelector('.infd-canvas').focus()");
    await key("F", ["control"]);
    await until("!!document.querySelector('#infd-menu input')", "canvas search");
    await text("rider streaming");
    const searchView = (await saved()).scene.view;
    await key("Enter");
    const id = (await cards()).find(c => c.app === "Rider").id;
    const card = '[data-card="' + id + '"]';
    await until("!document.querySelector('[data-zooming]') && !!document.querySelector(" + q(card + '[data-selected=true]') + ")",
      "search reveals the matching editor");
    assert.equal((await saved()).scene.view.zoom, searchView.zoom, "search preserves the camera scale");
    if (searchView.zoom !== 1) await at(card + " .infd-card-body","left",.5,.5,4);
    await until("fixture.calls.some(c=>c[0]==='focus' && c[1]==='editor-work')", "enter the matching application");
    const layout = (await saved()).scene;
    const grip = await point(el(card + " .infd-window-grip"), 0.3);
    await clickPoint(grip, "left", 0, 2);
    await until("!!document.querySelector('[data-maximized=true]')", "double click maximizes the editor");
    const width = await run("fixture.surfaces.at(-1).find(s=>s.id==='editor-work')?.clip.width");
    assert(width > 1250, "the original editor receives the canvas width");
    await screenshot("review-maximized");
    assert.deepEqual((await saved()).scene, layout, "temporary work size must not overwrite the saved layout");
    await click("还原窗口大小");
    await until("!document.querySelector('[data-maximized=true]')", "restore the editor");
    assert.deepEqual((await saved()).scene, layout);
    await at(card + " .infd-window-grip");
    await key("F2");
    await text("地图串流排查");
    await key("Enter");
    await until("fixture.saved.scene.cards.some(c=>c.name==='地图串流排查')", "F2 renamed the working card");
    await at(card + " .infd-window-grip");
    await key("Z", ["control"]);
    assert.equal((await cards()).find(c => c.id === id).name, "World Streaming");
    await key("Y", ["control"]);
    assert.equal((await cards()).find(c => c.id === id).name, "地图串流排查");
    assert.deepEqual((await cards()).slice(0, parked.length), parked);
  });
  await scenario("coordinator-resumes-a-saved-review-with-same-caption-windows", async () => {
    const keys = ["a".repeat(64), "b".repeat(64)];
    const left = base("window", "讨论记录", 40, 50, { app: "msedge", instanceKey: keys[0], sourceTitle: "项目周会", pinned: true });
    const right = base("window", "交付清单", 470, 50, { app: "msedge", instanceKey: keys[1], sourceTitle: "项目周会" });
    const others = Array.from({ length: 12 }, (_, i) => base("window", "其他资料 " + i, 1400 + i * 310, 700));
    const before = doc([left, right, ...others]);
    await reset(before, "surfaces");
    await add([
      { id: "new-session-right", title: "项目周会", app: "msedge", instanceKey: keys[1] },
      { id: "new-session-left", title: "行动项", app: "msedge", instanceKey: keys[0] }
    ]);
    assert.deepEqual(await run("fixture.layoutKeys"), keys);
    assert.equal((await cards()).length, 14);
    assert.deepEqual((await saved()).scene.view, before.scene.view);
    assert.deepEqual((await cards()).slice(2), others);
    const persisted = await run("JSON.parse(sessionStorage.getItem('layout'))");
    assert.deepEqual(persisted.scene.cards.slice(0, 2), [{ ...left, sourceTitle: "行动项" }, right]);
    await until("fixture.surfaces.at(-1)?.length===2", "both original saved review slots are live");
    assert.equal(await run("document.querySelector('[data-card=\"讨论记录\"] [data-window-slot]').dataset.windowSlot"), "new-session-left");
    await at('[data-card="讨论记录"] .infd-window-grip');
    await at('[data-card="交付清单"] .infd-window-grip', "left", 0.5, 0.5, 2);
    assert.deepEqual(await selected(), ["讨论记录", "交付清单"]);
    await at('[data-card="讨论记录"] .infd-window-grip', "left", 0.5, 0.5, 2);
    assert.deepEqual(await selected(), ["交付清单"]);
  });
  await scenario("multi-add-cancel-duplicate-receive", async () => {
    await add([]);
    assert.equal(await run("document.querySelectorAll('[data-kind=window]').length"), 0);
    await add();
    assert.equal((await cards()).filter((c) => c.kind === "window").length, 3);
    assert.deepEqual(new Set(await selected()), new Set(windows.map((w) => w.title)));
    await screenshot("matrix-multi-add");
    await add([windows[0]]);
    assert.deepEqual(await selected(), ["Editor"]);
    assert.equal((await cards()).filter((c) => c.kind === "window").length, 3);
    await menu("添加内容", "开启拖入区…");
    assert.equal((await cards()).length, 4);
    await run("fixture.received={id:'drop',app:'drop',title:'Dropped'}");
    await menu("添加内容", "开启拖入区…");
    assert((await cards()).some((c) => c.name === "Dropped"));
  });
  await scenario("window-open-return-relink-revoke", async () => {
    await add([windows[0]]);
    await more("Editor", "进入窗口");
    assert.equal(await run("fixture.calls.at(-1)[0]"), "enter");
    await click("返回画布");
    assert.equal(await run("fixture.calls.at(-1)[0]"), "return");
    const previousFrame = (await cards()).find(c => c.kind === "window");
    await run("fixture.choices=" + q([{ ...windows[1], contentSize: { width: 320, height: 180 } }]));
    await more("Editor", "重新关联…");
    const relinked = (await cards()).find(c => c.kind === "window");
    assert.equal(relinked.name, "Files");
    for (const field of ["id", "x", "y", "width", "height"]) assert.equal(relinked[field], previousFrame[field]);
    assert.equal(await run("fixture.calls.at(-1)[0]"), "release");
    await more("Files", "设置启动应用…");
    assert((await cards()).find((c) => c.kind === "window").target);
    await run("fixture.event({kind:'released',id:'w1',positionUnconfirmed:true})");
    await until("document.body.innerText.includes('未能确认是否恢复到原位置')", "Windows placement notice");
    await more("Files", "选择已开的窗口…");
    assert.equal(await run("document.querySelector('[data-kind=window]').dataset.live"), "true");
    await run("fixture.event({kind:'revoked'})");
    await pause(120);
    await status("授权已结束");
  });
  await scenario("titlebar-locate-navigate-minimap", async () => {
    await menu("添加内容", "新增启动区");
    await click("放大画布");
    await click("当前缩放 120%，恢复 100%");
    await click("缩小画布");
    assert((await saved()).scene.view.zoom < 1);
    await click("查看全部");
    await click("上一视角");
    await click("收起小地图");
    await click("展开小地图");
    await click("在小地图中定位");
    await screenshot("review-map");
    await click("收起小地图");
    await click("定位对象");
    assert.equal(await run("document.activeElement.ariaLabel"), "搜索对象");
    await text("Missing");
    await status("未找到匹配的对象");
    await key("A", ["control"]);
    await text("启动区");
    await key("Down");
    await key("Enter");
    assert.equal((await selected()).length, 1);
  });
  await scenario("minimap-respects-front-cards-without-native-previews", async () => {
    const editor = base("window","Editor",80,90,{width:600,height:400,instanceKey:"a".repeat(64)});
    const tools = base("launcher","Tools",380,50,{width:420,height:180,tiles:[]});
    const front = base("window","Console",700,90,{width:460,height:220,instanceKey:"b".repeat(64)});
    await reset(doc([editor,tools,front]),"composite");
    await until("fixture.thumbnails.length===2 && fixture.surfaces.at(-1).length===2","live application previews");
    const [backSlot,frontSlot] = await run("fixture.thumbnails.slice().sort((a,b)=>a.rect.x-b.rect.x)");
    const cover = r => Math.abs(r.x-backSlot.rect.x-backSlot.rect.width/2)<.2 &&
      Math.abs(r.height-backSlot.rect.height*tools.height/editor.height)<.2 && r.width>backSlot.rect.width/2;
    assert(backSlot.occlusions.some(cover),"the launcher covers the preview behind it");
    assert(!frontSlot.occlusions.some(cover),"a preview in front of the launcher stays visible");
    await reset(doc([editor,{...tools,x:40,y:40,width:720,height:500}]),"composite");
    await until("document.querySelector('[data-map-kind=launcher]') && fixture.surfaces.length && !fixture.thumbnails.length",
      "no floating preview over a fully covered card");
  });
  await scenario("minimap-jump-pan-zoom-dock-and-resume", async () => {
    const workspace = doc([
      base("window","Editor",40,45,{ width:1270,height:730,instanceKey:"a".repeat(64) }),
      base("window","Distant",3810,-310,{width:930,height:640,instanceKey:"b".repeat(64)}),
      base("library","Library",-910,1240,{width:1080,height:680}),
      base("launcher","Tools",1760,1560,{width:370,height:240,tiles:[]})
    ]);
    await reset(workspace,"composite");
    const map = ".infd-minimap";
    await until("[...document.querySelectorAll('[data-map-kind]')].map(e=>e.getAttribute('d')).join('').split('M').length===5 && fixture.surfaces.at(-1)?.[0]?.occlusions.some(r=>r.radius>0)","curved map corners");
    assert.equal(await run("getComputedStyle(document.querySelector('[data-button-icon=MapTrifold]')).getPropertyValue('--button-icon-path').trim().startsWith('path(')"),true);
    const editor = await run("fixture.surfaces.at(-1)[0]");
    assert(!editor.mirror && editor.occlusions.every(r=>r.width < 230 && r.height < 162));
    assert.deepEqual(await run("fixture.thumbnails.map(s=>s.id).sort()"), ["app0","app1"], "map includes the offscreen window");
    assert(await run("fixture.thumbnails.every(s=>s.mirror && !s.contentSize && s.rect.width < 216)"));
    assert.equal(await run("document.querySelectorAll('.infd-minimap header, .infd-minimap button:not(.infd-map)').length"),0);
    assert.equal(await run("getComputedStyle(document.querySelector('.infd-map')).borderTopWidth"),"0px");
    assert(await run("[...document.querySelectorAll('.infd-map-label')].some(e=>e.textContent==='Editor')"),
      "wide markers identify their windows");
    const marker = await run("new DOMPoint(3810+930/2,-310+640/2).matrixTransform(document.querySelector('.infd-map svg').getScreenCTM()).toJSON()");
    await mouse("mouseMoved", marker);
    await until("document.querySelector('.infd-map').title==='Distant'", "map hover names the object");
    await screenshot("review-map-jump");
    await run("fixture.visiblePreviews = ['app0']");
    await clickPoint(marker);
    await until("fixture.surfaces.at(-1)?.some(s=>s.id==='app1' && !s.mirror)", "jump reaches interactive application size");
    assert.deepEqual(await selected(), ["Distant"]);
    assert.equal((await saved()).scene.view.zoom, 1);
    assert((await saved()).scene.view.x > 3000);
    await click("上一视角");
    await until("!document.querySelector('[data-zooming]') && fixture.saved.scene.view.x === 0","return from map");
    assert(!await run("[...document.querySelectorAll('.infd-map-label')].some(e=>e.textContent==='Editor')"),
      "a native thumbnail never shows the fallback title through its pixels");
    await run("fixture.visiblePreviews = []");
    const start = await point(el(".infd-map b"));
    const finish = { x:start.x + 19, y:start.y + 7 };
    await drag(start,finish,{during:async () => {
      await run("fixture.zoomWheel({x:440,y:410,deltaY:400,held:true})");
      await mouse("mouseWheel", finish, { deltaX:0,deltaY:400 });
      assert.equal(await run("!!document.querySelector('[data-zooming]')"),false, "the map has exclusive control during pan");
      assert.equal((await saved()).scene.view.x, 0,"no intermediate saves during map pan");
      assert.equal(await run("fixture.surfaces.at(-1).every(s=>!s.mirror && s.moving)"),true,"one-to-one pan keeps the live surfaces");
      assert(await run("fixture.thumbnails.every(t=>!t.occlusions.length)"), "panning the viewport keeps fixed thumbnails intact");
    }});
    const moved = (await saved()).scene.view;
    await until("[...document.querySelectorAll('.infd-map-label')].some(e=>e.textContent==='Editor')",
      "fallback title returns when the thumbnail is no longer available");
    assert(moved.x > 300 && moved.y > 80);
    assert.deepEqual(await cards(), workspace.scene.cards);
    await mouse("mouseWheel",await point(el(".infd-map")),{deltaX:0,deltaY:390});
    await until("+document.querySelector('.infd-canvas').dataset.zoom < .5", "map wheel controls zoom instead of panning the canvas below it");
    await until("!document.querySelector('[data-zooming]') && +document.querySelector('.infd-canvas').dataset.zoom===1", "return from map zoom");
    const z = (await saved()).scene.view;
    const viewport = await run("document.querySelector('.infd-canvas').getBoundingClientRect().toJSON()");
    assert(Math.abs(moved.x+viewport.width/2-z.x-viewport.width/2/z.zoom)<.01);
    assert(Math.abs(moved.y+viewport.height/2-z.y-viewport.height/2/z.zoom)<.01);
    await drag(await point(el(".infd-map")), { x:120, y:116 }, { modifiers:8 });
    await until("fixture.saved.mapCorner==='top-left'","corner preference persisted");
    await screenshot("review-map-docked");
    await click("收起小地图");
    assert.equal((await saved()).mapOpen,false);
    assert.equal(await run("!!document.querySelector('.infd-minimap')"),false);
    assert.equal(await run("fixture.thumbnails.length"),0);
    await reset(await saved(),"composite");
    assert.equal(await run("!!document.querySelector('.infd-minimap')"),false);
    await run("document.querySelector('.infd-canvas').focus()");
    await key("M",["shift"]);
    assert.equal(await run(el(map)+".dataset.corner"),"top-left");
    assert.deepEqual(await cards(),workspace.scene.cards);
    await run("document.querySelector('.infd-map').focus()");
    await key("Enter");
    await until("!document.querySelector('[data-zooming]') && fixture.saved.scene.view.zoom<.3","fit from map");
    assert.equal(await run("document.querySelectorAll('[data-card]').length"),4);
  });
  await scenario("layout-save-update-restore-missing-reopen", async () => {
    await add([windows[0]]);
    await more("Editor", "设置启动应用…");
    await menu("工作区", "保存布局…");
    assert.equal(await run("(" + ctl("保存") + ").disabled"), true);
    await click("取消");
    await menu("工作区", "保存布局…");
    await text("Work");
    await click("保存");
    await status("已保存布局「Work」");
    await click("工作区 · Work");
    assert.equal(await run("(" + ctl("更新此布局") + ").disabled"), true);
    await key("Escape");
    await at(".infd-canvas", "left", .96, .22);
    await key("A", ["control"]);
    await key("Right");
    await menu("工作区 · Work", "更新此布局");
    const snapshot = (await saved()).snapshots[0];
    assert.equal(snapshot.name, "Work");
    assert.deepEqual(snapshot.scene, (await saved()).scene);
    await menu("添加内容", "新增启动区");
    assert.equal((await cards()).length, 3);
    await menu("工作区 · Work", "Work");
    assert.equal((await cards()).length, 2);
    await screenshot("review-restore");
    assert.equal(await run("document.querySelector('[data-kind=window]').dataset.live"), "true");
    await run("fixture.event({kind:'released',id:'w0'})");
    await pause(130);
    await menu("工作区 · Work", "打开缺少的窗口…");
    await click("取消");
    await menu("工作区 · Work", "打开缺少的窗口…");
    await click("打开");
    assert.equal(await run("fixture.calls.at(-1)[0]"), "launch");
    await reset(await saved());
    assert.equal(await run("document.querySelector('.infd-toolbar button').ariaLabel"), "工作区 · Work");
  });
  await scenario("target-folder-widget-tiles", async () => {
    await run("fixture.cancelTarget=true");
    await menu("添加内容", "项目目录部件…");
    assert.equal(await run("document.querySelectorAll('[data-kind=folder]').length"), 0);
    await run("fixture.cancelTarget=false");
    await menu("添加内容", "项目目录部件…");
    await more("folder-1", "打开此目录");
    assert.equal(await run("fixture.calls.at(-1)[1]"), "folder-1");
    await more("folder-1", "重新选择目录…");
    await more("folder-2", "固定到启动区");
    await until("!document.querySelector('.infd-canvas[data-zooming]')","launcher is at its final position");
    await click("添加磁贴");
    await click("应用磁贴…");
    await menu("添加内容", "快捷方式磁贴…");
    await menu("添加内容", "目录磁贴…");
    assert.equal((await cards()).find((c) => c.kind === "launcher").tiles.length, 4);
    await screenshot("review-widgets");
    await click("折叠启动区");
    await screenshot("review-collapsed");
    assert.equal(await run("document.querySelectorAll('[data-tile]').length"), 0);
    await click("展开启动区");
    await menu("定位对象", "folder-2 · 启动区");
    assert.equal((await selected())[0], "启动区");
    await until("!document.querySelector('.infd-canvas[data-zooming]')","the located tile has stopped moving");
    await at(tileSelector, "right");
    await click("打开或定位");
    assert.deepEqual(await selected(), ["folder-2"]);
  });
  await scenario("tile-edit-launch-remove-undo", async () => {
    await menu("添加内容", "应用磁贴…");
    await at(tileSelector, "right");
    await screenshot("review-tile-menu");
    await click("重命名磁贴…");
    await name("Tools");
    assert.equal((await cards())[0].tiles[0].name, "Tools");
    await at(tileSelector, "right");
    await click("选择启动应用…");
    await at(tileSelector);
    assert.equal(await run("fixture.calls.at(-1)[0]"), "launch");
    await at(tileSelector, "right");
    await click("图标与颜色…");
    await until("document.querySelector('#infd-appearance')?.dataset.overlayState === 'open'", "appearance editor opened");
    await screenshot("review-appearance");
    await click("归档");
    await at("#infd-appearance button[data-color]:nth-of-type(2)");
    assert((await cards())[0].tiles[0].color);
    await at("#infd-appearance .color-picker-trigger");
    await screenshot("review-colors");
    await key("Escape");
    assert(await run("!!document.querySelector('#infd-appearance[data-overlay-state=open]')"));
    await click("恢复默认");
    assert.equal((await cards())[0].tiles[0].icon, null);
    await key("Escape");
    await at(tileSelector, "right");
    await click("移除磁贴");
    assert.equal((await cards())[0].tiles.length, 0);
    await menu("排列", "撤销");
    assert.equal((await cards())[0].tiles.length, 1);
    await menu("排列", "重做");
    assert.equal((await cards())[0].tiles.length, 0);
  });
  await scenario("scene-keyboard-lock-move-remove-retry", async () => {
    await at("[data-card] header", "left", 0.22, 0.5);
    await key("Right");
    assert.equal((await cards())[0].x, 33);
    await key("Down", ["shift"]);
    assert.equal((await cards())[0].y, 56);
    await key("F10", ["shift"]);
    await screenshot("review-card-menu");
    await click("固定位置");
    await at("[data-card] header", "left", 0.22, 0.5);
    await key("Delete");
    await status("先解锁");
    assert.equal((await cards()).length, 1);
    await more("启动区", "解锁位置");
    await more("启动区", "重命名…");
    await name("Custom");
    assert.equal((await cards())[0].name, "Custom");
    await run("fixture.saveError=true");
    await more("Custom", "移出画布");
    await status("写入失败");
    await run("fixture.saveError=false");
    await click("重试");
    assert.equal((await cards()).length, 0);
    await at(".infd-canvas", "right", 0.8, 0.8);
    await click("新增启动区");
    assert.equal((await cards()).length, 1);
    await at(".infd-canvas", "left", 0.05, 0.05);
    await key("A", ["control"]);
    await key("Delete");
    assert.equal((await cards()).length, 0);
    await key("Z", ["control"]);
    assert.equal((await cards()).length, 1);
    await key("Z", ["control", "shift"]);
    assert.equal((await cards()).length, 0);
  });
  await scenario("grid-four-windows-and-cycle-across-overlap", async () => {
    const group = ["项目", "笔记", "素材", "参考"].map((label, i) =>
      base("window", label, 112 + 30 * i, 60 + 28 * i, { width: 890, height: 550 }));
    await reset(doc(group));
    await at(".infd-canvas", "left", 0.96, 0.98);
    for (const item of group) {
      await click("下一个窗口");
      assert.deepEqual(await selected(), [item.id]);
    }
    await menu("排列", "选择全部窗口");
    await menu("排列", "网格排列");
    await screenshot("review-grid");
    const tiles = await cards();
    assert.equal(new Set(tiles.map(c => c.x)).size, 2);
    assert.equal(new Set(tiles.map(c => c.y)).size, 2);
  });
  await scenario("arrangements-layer-size-stack", async () => {
    await add(windows.slice(0, 2));
    for (const mode of ["横向平铺", "纵向平铺", "网格排列"]) {
      await menu("排列", mode);
      await screenshot("review-" + mode);
      const cs = (await cards()).filter((c) => c.kind === "window");
      assert(cs[0].group && cs[0].group === cs[1].group);
      if (mode === "纵向平铺") assert.equal(cs[0].x, cs[1].x);
      else assert.equal(cs[0].y, cs[1].y);
    }
    await menu("排列", "解除平铺");
    assert((await cards()).every((c) => !c.group));
    await menu("排列", "标签堆叠");
    assert.equal(await run("document.querySelectorAll('[role=tab]').length"), 2);
    await click("Editor");
    await screenshot("review-stack");
    await key("End");
    assert.equal(await run("document.querySelector('[role=tab][aria-selected=true]').textContent.trim()"), "Files");
    await more("Files", "从标签堆移出");
    assert((await cards()).every((c) => !c.stack));
    await menu("定位对象", "Editor");
    for (const op of ["放大尺寸", "缩小尺寸", "置于顶层", "下移一层", "上移一层"]) {
      const before = (await cards()).find((c) => c.name === "Editor");
      await more("Editor", "排列与层级…");
      if (op === "放大尺寸") await screenshot("review-arrange-submenu");
      await click(op);
      const changed = await cards(),
        after = changed.find((c) => c.id === before.id);
      if (op === "放大尺寸") assert(after.width > before.width);
      if (op === "缩小尺寸") assert(after.width < before.width);
      if (op === "置于顶层" || op === "上移一层") assert.equal(changed.at(-1).id, after.id);
      if (op === "下移一层") assert.notEqual(changed.at(-1).id, after.id);
    }
  });
  async function drag(start, end, { modifiers = 0, button = "left", during } = {}) {
    const buttons = button === "middle" ? 4 : 1;
    await mouse("mouseMoved", start, { modifiers });
    await mouse("mousePressed", start, { button, buttons, clickCount: 1, modifiers });
    for (let i = 1; i <= 8; i++) {
      await mouse(
        "mouseMoved",
        { x: start.x + ((end.x - start.x) * i) / 8, y: start.y + ((end.y - start.y) * i) / 8 },
        { button, buttons, modifiers },
      );
      await pause(18);
    }
    if (during) await during();
    await mouse("mouseReleased", end, { button, clickCount: 1, modifiers });
    await pause(175);
  }
  await scenario("marquee-moves-over-two-clients-without-reclipping-them", async () => {
    await reset(doc([
      base("window", "Studio", 100, 90, { width:460, height:450, instanceKey:"a".repeat(64) }),
      base("window", "Preview", 580, 90, { width:480, height:450, instanceKey:"b".repeat(64) })
    ]), "caption");
    await until("fixture.surfaces.at(-1)?.length===2", "both native clients present");
    await run("fixture.panSupported=true; fixture.surfaces.length=0");
    const blank = await point(el(".infd-canvas"), .015, .02);
    await drag(blank, {x:850,y:340}, {during:async () => {
      await until("!!document.querySelector('[data-native-marquee]') && !!fixture.pan?.marquee", "shared native outline");
      assert.ok(await run(`fixture.pan.markerOnly && fixture.pan.marquee.width>700 &&
        fixture.surfaces.length>=3 && fixture.surfaces.every(frame=>frame.length===2 &&
          frame.every(item=>!item.mirror && item.occlusions.every(c=>c.width>2 && c.height>2)))`));
      assert.equal(await run("document.querySelectorAll('.infd-selection-mark').length"),2);
    }});
    await until("!fixture.pan?.marquee && !document.querySelector('[data-native-marquee],.infd-box')", "removed outline");
    const count=await run("fixture.surfaces.length");
    await at(".infd-canvas","middle",.015,.02);
    assert.equal(await run("fixture.surfaces.length"),count,"a stationary middle click submits no projection");
    assert.equal((await selected()).length,2);
    await key("G",["shift"]);
    assert.ok(await run("!!document.querySelector('.infd-bundle[data-active=true]') && !document.querySelector('.infd-selection-mark')"));
  });
  await scenario("dot-grid-pan-resize-box-drag-align", async () => {
    await reset(doc([base("window", "A", 100, 100), base("window", "B", 515, 240)]));
    const grid = () => run("getComputedStyle(document.querySelector('.infd-dot-grid')).backgroundImage");
    assert((await grid()).includes("radial-gradient"));
    await menu("工作区", "隐藏画布网点");
    assert.equal((await saved()).showDots, false);
    await reset(await saved());
    assert.equal(await run("document.querySelector('.infd-canvas').hasAttribute('data-dots')"), false);
    await menu("工作区", "显示画布网点");
    assert((await grid()).includes("radial-gradient"));
    const target = el('[aria-label="A"] .infd-card-body'),
      p = await point(target);
    actions.push("Drag right edge to left of neighbour; Escape");
    await drag(
      p,
      { x: p.x + 153, y: p.y + 8 },
      {
        during: async () => {
          assert(await run("!!document.querySelector('.infd-guide.x')"));
          await screenshot("matrix-guides");
          await key("Escape");
        },
      },
    );
    assert.equal((await cards())[0].x, 100);
    assert.equal(await run("document.querySelectorAll('.infd-guide').length"), 0);
    await drag(p, { x: p.x + 153, y: p.y + 8 });
    assert.equal((await cards())[0].x + (await cards())[0].width, 515);
    const se = await point(el('[aria-label="A"] [data-edge=se]'));
    actions.push("Drag SE resize handle with Alt");
    await drag(se, { x: se.x - 40, y: se.y + 40 }, { modifiers: 1 });
    assert.equal((await cards())[0].width, 220);
    const blank = await point(el(".infd-canvas"), 0.015, 0.02);
    actions.push("Marquee select both windows");
    await drag(blank, { x: 850, y: 490 }, {during:async () => {
      await until("document.querySelectorAll('.infd-selection-mark').length===2 && document.querySelector('.infd-selection-total')?.textContent==='已选 2 项'", "live selection marks and count");
      assert.ok(await run(`[...document.querySelectorAll(".infd-selection-mark")].every(mark => {
        const badge = mark.getBoundingClientRect(), card = mark.closest('[data-card]').getBoundingClientRect();
        const title = mark.closest('[data-card]').querySelector('header strong').getBoundingClientRect();
        return badge.width === 18 && badge.right < title.left && badge.left > card.left && badge.right < card.right &&
          badge.top > card.top && badge.bottom < card.top + 32;
      })`));
      await screenshot("review-marquee");
    }});
    assert.equal((await selected()).length, 2);
    assert.equal(await run("document.querySelectorAll('.infd-selection-mark').length"), 2);
    actions.push("Middle button pan");
    await drag(blank, { x: blank.x + 72, y: blank.y + 40 }, { button: "middle" });
    assert(Math.abs((await saved()).scene.view.x + 72) < 0.01);
    const step = await point(el(".infd-canvas"), 0.6, 0.6);
    actions.push("Vertical scroll, Ctrl+wheel, reverse scroll and horizontal scroll");
    const start = (await saved()).scene.view;
    const selection = await selected();
    await mouse("mouseWheel", step, { deltaX: 0, deltaY: 70 });
    await until("fixture.saved.scene.view.y === " + (start.y + 70), "scroll vertically without cycling");
    assert.deepEqual((await saved()).scene.view, { ...start, y: start.y + 70 });
    await mouse("mouseWheel", step, { deltaX: 0, deltaY: -240, modifiers: 2 });
    await pause(100);
    assert.deepEqual((await saved()).scene.view, { ...start, y: start.y + 70 });
    await key("H");
    await mouse("mouseWheel", step, { deltaX: 0, deltaY: -70 });
    await until("fixture.saved.scene.view.y === " + start.y, "reverse scroll with directions visible");
    await mouse("mouseWheel", step, { deltaX: 0, deltaY: 64, modifiers: 8 });
    await until("fixture.saved.scene.view.x === " + (start.x + 64), "Shift+wheel pans horizontally");
    assert.deepEqual((await saved()).scene.view, { ...start, x: start.x + 64 });
    assert.deepEqual(await selected(), selection);
  });
  async function htmlDrag(from, to) {
    actions.push("HTML DragEvent " + from + " → " + to);
    await run(
      "(()=>{const source=document.querySelector(" +
        q(from) +
        "),dest=document.querySelector(" +
        q(to) +
        ");const r=dest.getBoundingClientRect();const data=new DataTransfer();for(const [el,type] of [[source,'dragstart'],[dest,'dragover'],[dest,'drop'],[source,'dragend']])el.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer:data,clientX:r.x+r.width/2,clientY:r.y+r.height/2}));})()",
    );
    await pause(200);
  }
  await scenario("launcher-grid-scales-and-minimized-dock-stays-actionable", async () => {
    const tiles = ["editor", "terminal", "assets"].map(id =>
      ({ id, name:id, icon:null, color:null, target:{ id, kind:"application", label:id } }));
    const original = [
      base("launcher", "tools", 36, 58, {width:348, height:216, tiles}),
      base("window", "folded", 405, 58, {width:540, height:360, collapsed:true})
    ];
    let reference;
    for (const zoom of [1, 1.75, .55, .37, .17, .05]) {
      await reset(doc(original, {x:0,y:0,zoom}), "tiles");
      await until("document.querySelector('[data-tile=editor] img')?.naturalWidth===32", "launcher artwork available");
      const metrics = await run(`(() => {
        const bounds = selector => document.querySelector(selector).getBoundingClientRect();
        const panel = bounds('[data-card=tools]');
        return ['[data-card=tools] header','[data-tile=editor] img','[data-tile=editor] [data-button-content]',
          '[data-tile=terminal]','[data-tile=assets]'].map(selector => {
          const r=bounds(selector);
          return [r.x-panel.x,r.y-panel.y,r.width,r.height];
        });
      })()`);
      reference ??= metrics;
      metrics.forEach((item,i) => {
        assert(item[2] > 0 && item[3] > 0, "tile artwork, labels and controls remain visible");
        item.forEach((value,k) => assert(Math.abs(value-reference[i][k]*zoom)<.2,
          "camera scale changes the whole launcher without tile reflow at " + zoom));
      });
      const folded = await run("document.querySelector('[data-dock-id=folded]').getBoundingClientRect().toJSON()");
      assert.equal(folded.width,42);
      assert.equal(folded.height,42);
      assert.equal(await run("!!document.querySelector('[data-card=folded]')"),false);
      assert.deepEqual(await cards(), original);
      if (zoom === .55) await screenshot("review-launcher-zoom");
    }
    await click("还原窗口 · folded");
    await until("!!document.querySelector('[data-card=folded]') && !document.querySelector('.infd-dock')", "dock restores the app");
    assert.equal((await cards())[1].width, 540);
    assert.equal((await cards())[1].height, 360);
  });
  await scenario("minimized-dock-overflow-and-keyboard-restore", async () => {
    const list = Array.from({ length: 34 }, (_, i) => base("window", "Doc" + i, 46, 84, {
      collapsed: true, width: 645, height: 410, instanceKey: (i + 1).toString(16).padStart(64, "0")
    }));
    await reset(doc([...list, base("library", "Library", 24, 1100)]), "caption");
    await until("document.querySelectorAll('[data-dock-id]').length===34", "minimized clients fit in a single scrollable row");
    await cmd("Emulation.setFocusEmulationEnabled", { enabled: true });
    try {
      const scroll = "document.querySelector('.infd-dock-list').scrollLeft";
      const dockPoint = await point(el(".infd-dock-list"));
      for (let i = 0; i < 8; i++) await mouse("mouseWheel", dockPoint, { deltaX: 0, deltaY: 8 });
      await until(scroll + " >= 48", "fine wheel deltas move the row instead of zooming the canvas");
      assert.equal((await saved()).scene.view.zoom, 1);
      await click("上一页窗口");
      await until(scroll + " < 2", "page back after fine scrolling");
      await click("下一页窗口");
      await until(scroll + " > 200", "overflow has a visible next page");
      await click("上一页窗口");
      await until(scroll + " < 2", "previous page returns to the first visible window");
      await click("查找最小化的窗口");
      await until("document.querySelectorAll('#infd-results [role=option]').length === 34", "show minimized windows only");
      await text("doc2");
      assert.equal(await run("document.querySelector('#infd-results [aria-selected=true]').ariaLabel"),"Doc2");
      assert.match(await run("document.querySelector('#infd-results [aria-selected=true]').innerText"), /#3\b/);
      await screenshot("review-dock-find");
      await click("全部");
      await key("F", ["control"]);
      await text("＃３");
      assert.match(await run("document.querySelector('#infd-results [aria-selected=true]').innerText"), /已最小化 #3\b/);
      assert.equal(await run("document.querySelector('#infd-results [aria-selected=true]').ariaLabel"),"Doc2");
      await key("Escape");
      await until("!document.querySelector('#infd-menu')", "cancel search without opening a window");
      await run("document.querySelector('[data-dock-id=Doc0]').focus()");
      await key("End");
      await until("document.activeElement.dataset.dockId==='Doc33' && document.querySelector('.infd-dock-list').scrollLeft>0", "last button visible");
      await until("document.querySelector('.infd-dock-preview')?.innerText.includes('Doc33')", "focus previews the last document");
      assert.equal(await run("document.activeElement.querySelector('.infd-dock-number')?.textContent"), "34");
      assert.equal(await run("document.querySelector('.infd-dock-preview').getBoundingClientRect().right < document.querySelector('.infd-map').getBoundingClientRect().left"), true);
      await screenshot("review-dock-overflow");
      await key("Enter");
      await until("!!document.querySelector('[data-card=Doc33]') && document.querySelectorAll('[data-dock-id]').length===33", "activate only one window");
      await key("M");
      await until("!!document.querySelector('[data-dock-id=Doc33]')", "minimize to a reachable icon");
      await key("Right");
      assert.equal(await run("document.activeElement.dataset.dockId"), "Doc33");
      await key("Right");
      assert.equal(await run("document.activeElement.dataset.dockId"), "Doc0");
      await key("M");
      await until("!!document.querySelector('[data-card=Doc0]')", "restore the focused window");
      const items = (await cards()).filter(c => c.kind === "window");
      assert.deepEqual(items.filter(c => !c.collapsed).map(c=>c.id), ["Doc0"]);
      assert.ok(items.every(c => c.x === 46 && c.y === 84), "keyboard navigation never nudges a hidden window");
    } finally {
      await cmd("Emulation.setFocusEmulationEnabled", { enabled: false });
    }
  });
  await scenario("tile-artwork-keyboard-and-cross-launcher-drag", async () => {
    const tile = (id, icon = null) => ({ id, name: id, icon, color: null, target: { id, kind: "application", label: id } });
    await reset(doc([
      base("launcher", "tools", 48, 70, { tiles: [tile("editor"), tile("custom", "folder"), tile("offline")] }),
      base("launcher", "more", 372, 70, { tiles: [] })
    ]), "tiles");
    await until("document.querySelector('[data-tile=editor] img')?.naturalWidth===32", "target artwork");
    assert.equal(await run("document.querySelectorAll('[data-tile] img').length"), 1);
    await run("document.querySelector('[data-tile=editor]').focus()");
    await key("Right", ["control"]);
    assert.deepEqual((await cards())[0].tiles.map(t=>t.id), ["custom", "editor", "offline"]);
    assert.equal(await run("document.activeElement.dataset.tile"), "editor");
    await htmlDrag("[data-tile=editor]", "[data-card=more] .infd-add-tile");
    assert.deepEqual((await cards()).map(c=>c.tiles.map(t=>t.id)), [["custom", "offline"], ["editor"]]);
    assert.equal(await run("document.querySelectorAll('[data-tile-drop]').length"), 0);
    assert(!JSON.stringify(await saved()).includes("data:image"));
    await menu("排列", "撤销");
    assert.deepEqual((await cards()).map(c=>c.tiles.map(t=>t.id)), [["custom", "editor", "offline"], []]);
  });
  await scenario("tiles-sort-stack-tab-sort-detach", async () => {
    await menu("添加内容", "应用磁贴…");
    await menu("添加内容", "快捷方式磁贴…");
    const from = '[data-tile][title="application-1"]',
      to = '[data-tile][title="shortcut-2"]';
    await htmlDrag(from, to);
    assert.equal((await cards())[0].tiles[1].name, "application-1");
    await add(windows.slice(0, 2));
    await menu("排列", "标签堆叠");
    await htmlDrag("[role=tab][title=Editor]", "[role=tab][title=Files]");
    assert.equal(await run("document.querySelectorAll('[role=tab]')[1].title"), "Editor");
    await htmlDrag("[role=tab][title=Editor]", ".infd-canvas");
    assert((await cards()).every((c) => !c.stack));
  });
  await scenario("tile-rejoins-only-the-same-tray-window", async () => {
    const key = "b".repeat(64);
    const target = { id: "player", kind: "application", label: "播放器" };
    const tools = base("launcher", "tools", 30, 60, {
      tiles: [{ id: "listen", name: "播放器", color: null, icon: null, target }]
    });
    const slot = base("window", "常听", 335, 202, {
      app: "player", instanceKey: key, collapsed: true, target, width: 610, height: 374
    });
    for (const same of [true, false]) {
      await reset(doc([tools, slot]), "restore");
      assert.deepEqual(await run("fixture.reconnected"), [key]);
      const choice = {id:"music", title:"当前曲目", app:"player", instanceKey:same ? key : "c".repeat(64)};
      await run("fixture.nextWindow=" + q(choice));
      await at("[data-tile=listen]");
      await until("fixture.surfaces.at(-1)?.some(s=>s.id==='music')", "launched the player");
      const windows = (await cards()).filter(card=>card.kind==="window");
      assert.equal(windows.length, same ? 1 : 2);
      assert.deepEqual(windows.find(c=>c.id===slot.id), same ? { ...slot, collapsed: false } : slot);
      assert.equal(await run("document.querySelector('[data-window-slot=music]').closest('[data-card]').dataset.card==='常听'"), same);
    }
  });
  await scenario("independent-folder-views-have-their-own-launch-and-navigation-state", async () => {
    const views = ["左侧", "右侧", "参考"].map((name,i) => base("window",name,40+i*440,148,{
      width:385,height:270,sourceTitle:"同名项目",bundle:"files",bundleName:"文件夹",
      target:{kind:"folder",id:i<2?"shared":"another",label:"同名项目"}
    }));
    await reset(doc(views), "caption");
    await run("fixture.folderLaunches=[]");
    const start = name => at('[data-card="'+name+'"] .infd-link-window');
    await start("左侧");
    await until("!!fixture.finishLaunch", "first shell launch is pending");
    assert.ok(await run("!!document.querySelector('[data-card=右侧] .infd-link-window:enabled')"));
    await start("右侧");
    await start("参考");
    await until("!!document.querySelector('[data-card=参考] [data-window-slot=shell2]')", "different path completes independently");
    assert.deepEqual(await run("fixture.folderLaunches"), [["shared",true],["another",true]]);
    await run("fixture.finishLaunch()");
    await until("document.querySelectorAll('[data-window-slot]').length===3", "three distinct window bindings");
    assert.deepEqual(await run("[...document.querySelectorAll('[data-window-slot]')].map(e=>e.dataset.windowSlot)"),
      ["shell1","shell3","shell2"]);
    const live = await cards();
    assert.equal(new Set(live.map(c=>c.instanceKey)).size,3);
    assert.ok(live.every((c,i)=>c.name===views[i].name && c.x===views[i].x && c.y===views[i].y));
    await screenshot("review-independent-folders");
  });
  await scenario("pending-launch-keeps-sibling-windows-visible", async () => {
    await reset(undefined, "surfaces");
    await add(windows.slice(0, 2));
    const latest = () => run("fixture.surfaces.at(-1)");
    await until("fixture.surfaces.at(-1)?.length===2", "both application slots visible");
    const before = await latest();
    assert(before.every((s) => s.clip.width > 0 && s.rect.height > 0));
    await run("fixture.event({kind:'focused',id:'w1'})");
    await pause(60);
    assert((await selected()).includes("Files"));
    // Hold a launch open across several render frames, including the
    // dismissal of its menu, then simulate a launch without a new window.
    await run("fixture.deferLaunch=true;fixture.nextWindow=null;fixture.surfaceStart=fixture.surfaces.length");
    await menu("添加内容", "启动应用到画布…");
    await until("!!fixture.finishLaunch", "pending native launch");
    await until("!!document.querySelector('.infd-status')", "a slow launch reports its progress");
    await click("关闭提示");
    assert.equal(await run("!!document.querySelector('.infd-status')"), false);
    assert.ok(await run("!!fixture.finishLaunch"));
    await until("!!fixture.zoomWheel", "native wheel remains subscribed during launch");
    await click("工作区");
    await until("!!document.getElementById('infd-menu')","menus remain available while starting");
    await key("Escape");
    const canvasPoint = await point(el(".infd-canvas"),.4,.55);
    const origin = (await saved()).scene.view;
    await drag(canvasPoint, {x:canvasPoint.x+28,y:canvasPoint.y+31},{button:"middle"});
    const panned = (await saved()).scene.view;
    assert(Math.abs((origin.x - panned.x) * origin.zoom - 28) < .1);
    assert(await run("fixture.surfaces.slice(fixture.surfaceStart-1).every(items=>['w0','w1'].every(id=>items.some(s=>s.id===id)))"),
      "a pending launch never blanks either sibling");
    await run("fixture.deferLaunch=false;fixture.finishLaunch()");
    await until("document.querySelectorAll('[data-kind=window]').length===3 && document.querySelectorAll('[data-kind=window][data-live=true]').length===2",
      "existing windows survive a launch without a new HWND");
    assert.deepEqual((await saved()).scene.view,panned,"late completion must not move the camera");
  });
  await scenario("native-surface-protocol-menu-stack-launch-revoke", async () => {
    await reset(undefined, "surfaces");
    await add(windows.slice(0, 2));
    const latest = () => run("fixture.surfaces.at(-1)");
    await until("fixture.surfaces.at(-1)?.length===2", "both application slots visible");
    await until("!document.querySelector('.infd-canvas[data-zooming]')", "camera settled");
    const projection = (await latest()).map(s => [s.id, s.mirror]);
    await click("排列");
    assert.deepEqual((await latest()).map(s => [s.id, s.mirror]), projection,
      "menus preserve both application views at the current zoom");
    await click("标签堆叠");
    await until("fixture.surfaces.at(-1)?.length===1", "one stack member exposed");
    const previously = (await latest())[0].id;
    const other = previously === "w0" ? "Files" : "Editor";
    await click(other);
    await until(
      "fixture.surfaces.at(-1)?.length===1 && fixture.surfaces.at(-1)[0].id!==" + q(previously),
      "active tab updates hosted id",
    );
    await run("fixture.nextWindow={id:'new',title:'Canvas app',app:'tool'}");
    await menu("添加内容", "启动应用到画布…");
    const card = (await cards()).find((c) => c.name === "Canvas app");
    assert(card.target);
    await until("fixture.surfaces.at(-1)?.some(s=>s.id==='new')", "new app is hosted");
    const current = (await cards()).filter((c) => c.kind === "window");
    const otherCard = current.find((c) => c.name === "Files");
    assert(
      card.x + card.width <= otherCard.x ||
        otherCard.x + otherCard.width <= card.x ||
        card.y + card.height <= otherCard.y ||
        otherCard.y + otherCard.height <= card.y,
      "separate titlebar launches avoid covering existing windows",
    );
    await run("fixture.event({kind:'released',id:'new'})");
    await pause(160);
    await more("Canvas app", "启动并关联窗口");
    assert.equal((await cards()).filter((c) => c.name === "Canvas app").length, 1);
    assert.equal((await cards()).find((c) => c.name === "Canvas app").id, card.id);
    await until("fixture.surfaces.at(-1)?.some(s=>s.id==='new')", "rebinding original card");
    await run("fixture.event({kind:'revoked'})");
    await until("fixture.surfaces.at(-1)?.length===0", "revocation clears last surface");
  });
  await scenario("manager-release-pending-and-details", async () => {
    await win.loadURL(url + "?mode=manager");
    await until("document.querySelector('.plugin-disclosure')!==null", "release status");
    await status("正在交还窗口");
    await at("summary");
    await until("fixture.managerReads>=2", "release polling");
    await screenshot("review-panel");
    for (const [label, count] of [
      ["已恢复原位置", "2"],
      ["窗口已退出", "1"],
      ["已留在 Windows", "1"],
      ["位置待确认", "1"],
    ]) {
      assert.equal(
        await run(
          "[...document.querySelectorAll('dt')].find(e=>e.textContent===" +
            q(label) +
            ").nextElementSibling.textContent",
        ),
        count,
      );
    }
    assert(!(await body()).includes("正在交还窗口"));
    await at("summary");
    assert.equal(await run("document.querySelector('details').open"), false);
  });
  await scenario("canvas-drop-bands-and-space-pan", async () => {
    const scene = doc([base("window", "A", 70, 65), base("window", "B", 530, 230)]);
    const bodyOf = (n) => el('[aria-label="' + n + '"] .infd-card-body');
    for (const [kind, ratio] of [
      ["stack", 0.5],
      ["group", 0.1],
    ]) {
      await reset(scene);
      const origin = await point(bodyOf("A")),
        destination = await point(bodyOf("B"), ratio, 0.13);
      actions.push("Drag card to " + kind + " drop zone");
      await drag(origin, destination, {
        during: async () => {
          assert(await run("!!document.querySelector('.infd-drop')"));
        },
      });
      const result = await cards();
      assert(result[0][kind] && result[0][kind] === result[1][kind]);
    }
    await reset(scene);
    const start = await point(el(".infd-canvas"), 0.08, 0.04);
    await clickPoint(start);
    actions.push("Hold Space and drag, release Space");
    wc.sendInputEvent({ type: "keyDown", keyCode: "Space" });
    await drag(start, { x: start.x + 62, y: start.y + 30 });
    wc.sendInputEvent({ type: "keyUp", keyCode: "Space" });
    assert(Math.abs((await saved()).scene.view.x + 62) < 0.05);
    wc.sendInputEvent({ type: "keyDown", keyCode: "Space" });
    await until("!!document.querySelector('[data-roaming]')", "temporary pan while Space is down");
    await run("document.querySelector('.infd-toolbar button:not(:disabled)').focus()");
    await until("!document.querySelector('[data-roaming]')", "return control on internal focus change even before key up");
    wc.sendInputEvent({ type: "keyUp", keyCode: "Space" });
  });
  await scenario("launch-missing-window-pick-in-place", async () => {
    await reset(undefined, "surfaces");
    await menu("添加内容", "启动应用到画布…");
    await until("!!document.querySelector('.infd-link-window') && !document.querySelector('.infd-canvas[data-zooming]')",
      "a launch without a window offers a direct picker on the card");
    const slot = (await cards()).find(c => c.kind === "window");
    assert.equal(await run("document.querySelector('.infd-placeholder small').textContent"),"未关联窗口");
    await screenshot("review-relink");
    await click("选择已开的窗口…");
    assert.deepEqual(await run("fixture.layoutKeys"), [], "opens the single-card picker");
    assert.deepEqual((await cards()).find(c => c.id === slot.id), slot, "cancel preserves the launch card");
    await run("fixture.choices=" + q([{ ...windows[0], target: slot.target }]));
    await click("选择已开的窗口…");
    await until("!!document.querySelector('[data-window-slot=w0]')", "the chosen window occupies the same card");
    assert.equal((await cards()).find(c => c.id === slot.id)?.name, "Editor");
    assert.equal((await cards()).filter(c => c.kind === "window").length, 1);
    assert.equal(await run("fixture.calls.filter(([op])=>op==='launch').length"),1);
    assert.equal(await run("!!document.querySelector('.infd-link-window')"),false);
  });
  await scenario("launch-null-reassociate-and-native-fallback", async () => {
    await reset(undefined, "surfaces");
    await menu("添加内容", "启动应用到画布…");
    await status("尚未识别到");
    const dormant = (await cards()).find((c) => c.kind === "window");
    assert(dormant.target);
    await run("fixture.choices=" + q([{ ...windows[0], target: dormant.target }]) + ";fixture.unavailable=['w0']");
    await more(dormant.name, "选择已开的窗口…");
    await until(
        "!!document.querySelector('[data-hosted=true] .infd-open')",
      "unhostable app exposes original window fallback",
    );
    await more("Editor", "固定到启动区");
    await click("移回桌面");
    assert.deepEqual(await run("fixture.calls.at(-1)"), ["release", "w0"]);
    assert.equal((await cards()).filter((c) => c.kind === "window").length, 0);
    const tile = (await cards()).find((c) => c.kind === "launcher").tiles[0];
    assert.equal(tile.target.id, dormant.target.id);
    await run("fixture.nextWindow=" + q(windows[1]));
    await at("[data-tile]");
    assert.equal((await cards()).find((c) => c.kind === "window").name, "Files");
  });
  await scenario("read-failure-repair-and-empty-missing", async () => {
    await run("sessionStorage.setItem('layout','{}')");
    await win.loadURL(url);
    await until("document.body.innerText.includes('原件已保留')", "invalid original still recoverable");
    assert.equal(await run("sessionStorage.getItem('layout')"), "{}");
    assert.equal(await run("document.querySelector('.infd-toolbar button').disabled"), true);
    await run("fixture.saved=null");
    await click("重试");
    await until("!document.querySelector('.infd-toolbar button').disabled", "enabled after retry");
    await click("工作区");
    assert.equal((await body()).includes("打开缺少的窗口…"), false);
    await key("Escape");
  });
  await scenario("collect-all-renders-the-first-overview-without-temporary-placeholders", async () => {
    await reset(doc([]), "surfaces");
    await run(`(() => {
      const canvas = document.querySelector(".infd-canvas");
      const watch = new MutationObserver(() => {
        const windows = [...canvas.querySelectorAll('[data-card][data-kind="window"]')];
        if (!windows.length) return;
        fixture.firstOverview = {
          count: windows.length,
          bound: windows.filter(el => el.hasAttribute("data-hosted")).length,
          selected: windows.filter(el => el.dataset.selected === "true").length,
          placeholders: canvas.querySelectorAll(".infd-placeholder").length
        };
        watch.disconnect();
      });
      watch.observe(canvas, { childList: true, subtree: true });
    })()`);
    await add(Array.from({ length: 100 }, (_, i) => ({
      id: "all-" + i, app: "app-" + (i % 50), title: "Document " + i,
      contentSize: { width: 1200, height: 720 }, caption: { inset: 0, width: 138, height: 32 }
    })));
    await until("!!fixture.firstOverview", "first batch render");
    assert.deepEqual(await run("fixture.firstOverview"), { count: 100, bound: 100, selected: 100, placeholders: 0 });
    assert.equal((await cards()).length, 100);
  });
  await scenario("collect-while-scrolling-and-attach-late-targets", async () => {
    await reset(doc([]), "surfaces");
    const choices = Array.from({ length: 100 }, (_, i) => ({
      id: "batch-" + i, app: "explorer", title: "folder-" + i, targetPending: i === 0,
      contentSize: { width: 2100, height: 1120 }
    }));
    await run("fixture.waitForPick=true;fixture.choices=" + q(choices));
    await click("收纳窗口");
    await until("!!fixture.finishPick", "the native picker is pending");
    const pointOnCanvas = await point(el(".infd-canvas"), .3, .3);
    await mouse("mouseWheel", pointOnCanvas, { deltaX: 0, deltaY: 83 });
    await until("fixture.saved.scene.view.y===83", "scroll during collection");
    const viewport = await run(`(() => {
      const canvas = document.querySelector(".infd-canvas");
      canvas.style.maxWidth = "804px";
      canvas.style.maxHeight = "480px";
      return { width:canvas.clientWidth, height:canvas.clientHeight };
    })()`);
    try {
      await run("fixture.finishPick()");
      await until("!!fixture.finishTargets && fixture.saved.scene.cards.length===100", "mount before folder metadata");
      assert.ok(viewport.width <= 804 && viewport.height <= 480);
      assert.ok((await cards()).every(c => c.width <= viewport.width && c.height <= viewport.height),
        "a resize while native windows are restoring sets the admission bounds");
    } finally {
      await run("Object.assign(document.querySelector('.infd-canvas').style, {maxWidth:'',maxHeight:''}); true");
    }
    assert.deepEqual(await run("fixture.pendingTargets"), ["batch-0"]);
    assert.deepEqual((await saved()).scene.view, { x: 0, y: 83, zoom: 1 });
    assert.deepEqual(await selected(), []);
    await run("fixture.finishTargets([{id:'batch-0',target:{id:'resolved',kind:'folder',label:'Project'}}])");
    await until("fixture.saved.scene.cards[0]?.target?.id==='resolved'", "merge the folder without moving the camera");
    assert.equal((await cards()).filter(c => c.target).length, 1);
    assert.deepEqual((await saved()).scene.view, { x: 0, y: 83, zoom: 1 });
  });
  await scenario("picker-cancel-relink-duplicate-error", async () => {
    await add(windows.slice(0, 2));
    await run("fixture.choices=[]");
    await more("Files", "重新关联…");
    assert.equal((await cards()).find((c) => c.name === "Files").app, "explorer");
    await run("fixture.choices=" + q([windows[0]]));
    await more("Files", "重新关联…");
    assert.equal((await cards()).filter((c) => c.kind === "window").length, 2);
    assert.deepEqual(await selected(), ["Editor"]);
    await status("已定位到原卡片");
    assert.deepEqual(await run("fixture.calls.filter(c=>c[0]==='release')"), []);
  });
  await scenario("successive-adds-and-explicit-overlap", async () => {
    await reset(undefined, "surfaces");
    await add([windows[0]]);
    await add([windows[1]]);
    await until("fixture.surfaces.at(-1)?.length===2", "separate additions remain visible");
    const [first, second] = (await cards()).filter((c) => c.kind === "window");
    assert(
      first.x + first.width <= second.x ||
        second.x + second.width <= first.x ||
        first.y + first.height <= second.y ||
        second.y + second.height <= first.y,
    );
    const pointOn = await point(el('[aria-label="Editor"] .infd-window-grip'), 0.35, 0.5);
    await drag(pointOn, { x: pointOn.x + 120, y: pointOn.y + 30 }, { modifiers: 1 });
    const overlapDoc = doc([base("window", "Back", 220, 150), base("window", "Front", 340, 220)]);
    await reset(overlapDoc, "surfaces");
    for (const [i, n] of ["Back", "Front"].entries()) {
      await run("fixture.choices=" + q([{ id: "link-" + i, title: n, app: "app" }]));
      await at('[aria-label="' + n + '"] .infd-card-body', "right", 0.12, 0.22);
      await click("选择已开的窗口…");
    }
    await until(
      "fixture.surfaces.at(-1)?.some(s=>s.occlusions.length>0)",
      "overlapping native region clipped to foreground card",
    );
    await more("Front", "进入窗口");
    await until("fixture.calls.some(c=>c[0]==='focus'&&c[1]==='link-1')", "original window receives focus request");
    await more("Front", "移回桌面");
    await until("fixture.surfaces.at(-1)?.length===1", "return removes original slot");
  });
  await scenario("legacy-explorer-pair-and-popup-keyboard", async () => {
    await add([
      { id: "one", title: "Explorer One", app: "explorer" },
      { id: "two", title: "Explorer Two", app: "Explorer.exe" },
    ]);
    await menu("排列", "横向平铺");
    await click("并排工作");
    assert.equal(await run("fixture.calls.at(-1)[0]"), "pair");
    assert.equal(await run("fixture.calls.at(-1)[1].length"), 2);
    await click("返回画布");
    await click("添加内容");
    await screenshot("review-add-menu");
    await key("End");
    assert.equal(await run("document.activeElement.title"), "目录磁贴…");
    await key("Home");
    assert.equal(await run("document.activeElement.title"), "开启拖入区…");
    await key("Escape");
    assert.equal(await run("document.activeElement.ariaLabel"), "添加内容");
  });
  await scenario("native-minimize-maximize-and-taskbar-restore", async () => {
    const source = (index, x, options = {}) => base("window", "source" + index, x, 50, {
      width: 480, height: 320, app: "tool", instanceKey: String(index + 1).repeat(64), ...options,
    });
    const initial = [source(0, 20), source(1, 530),
      source(2, 3500, { stack: "tabs", tabOrder: 0, collapsed: true }),
      source(3, 3500, { stack: "tabs", tabOrder: 1 }),
      base("library", "Library", 24, 1100, {width: 1080, height: 720})];
    await reset(doc(initial), "composite");
    const event = (kind, id = "app0") => run("fixture.event(" + q({kind, id}) + ")");
    const both = "['app0','app1'].every(id=>fixture.surfaces.at(-1)?.some(s=>s.id===id))";
    await until(both, "initial interactive cards");
    await event("maximized");
    await event("maximized");
    await until("fixture.surfaces.at(-1)?.some(s=>s.id==='app0' && s.maximized)", "native maximize");
    assert.deepEqual(await cards(), initial);
    await event("restored");
    await until(both, "return to the previous layout");
    await event("maximized");
    await until("!!document.querySelector('[data-card=source0][data-maximized]')", "maximize again");
    await event("minimized");
    await event("minimized");
    await until("fixture.surfaces.at(-1)?.length===1 && fixture.surfaces.at(-1)[0].id==='app1'", "only the minimized card folds");
    assert.deepEqual((await cards())[0], {...initial[0], collapsed: true});
    await event("locate");
    await until(both, "restore a minimized source");
    await event("focused", "app2");
    assert.deepEqual((await saved()).scene.view, { x: 0, y: 0, zoom: 1 });
    await event("locate", "app2");
    await until("fixture.calls.some(([op,id])=>op==='focus' && id==='app2')", "taskbar activation reveals a distant hidden tab");
    await until("fixture.saved.scene.view.x>2000", "saved the destination camera");
    assert.deepEqual((await cards()).at(-1), {...initial[2], collapsed: false});
    assert.equal((await cards()).length, initial.length);
    assert.deepEqual(await selected(), ["source2"]);
  });
  await scenario("screen-fixed-pin-pan-zoom-dock-and-release", async () => {
    const initial = [
      base("window","Player",70,52,{width:405,height:298,instanceKey:"a".repeat(64)}),
      base("window","Editor",540,58,{width:530,height:330,instanceKey:"b".repeat(64)}),
      base("library","Library",24,1100,{width:960,height:700})
    ];
    await reset(doc(initial), "caption");
    const rect = () => run("document.querySelector('[data-card=Player]').getBoundingClientRect().toJSON()");
    const slot = () => run("fixture.surfaces.at(-1).find(s=>s.id===document.querySelector('[data-card=Player] [data-window-slot]').dataset.windowSlot)");
    await until("fixture.surfaces.at(-1)?.length===2","two independent windows");
    const first = await rect();
    await more("Player","固定在屏幕上");
    await until("!!document.querySelector('.infd-fixed > [data-card=Player]')","pinned to viewport");
    assert.deepEqual(await rect(),first);
    await reset(await saved(),"caption");
    const playerId=await run("document.querySelector('[data-card=Player] [data-window-slot]').dataset.windowSlot");
    assert.deepEqual(await rect(),first,"screen coordinates survive reopening");
    const pan = (phase,x,y) => run("fixture.zoomWheel("+q({pan:phase,x,y})+")");
    await pan("start",240,190);
    await pan("move",188,149);
    await pan("end",153,136);
    await until("fixture.saved.scene.view.x===87 && fixture.saved.scene.view.y===54","Win+middle pans over a pinned editor");
    assert.deepEqual(await rect(),first);
    await click("缩小画布");
    await until("!document.querySelector('[data-zooming]') && fixture.saved.scene.view.zoom<1","persistent overview");
    assert.deepEqual(await rect(),first);
    assert.equal((await slot()).mirror,false,"pinned client remains interactive in overview");
    assert.equal(await run("!!fixture.thumbnails.find(s=>s.id==="+q(playerId)+")"),false);
    const view = (await saved()).scene.view;
    await run("fixture.event({kind:'locate',id:"+q(playerId)+"})");
    await until("fixture.calls.some(([op,id])=>op==='focus' && id==="+q(playerId)+")","activate the pinned app without changing view");
    assert.deepEqual((await saved()).scene.view,view);
    await run("fixture.event({kind:'caption',caption:{phase:'start',id:"+q(playerId)+",x:170,y:100}})");
    await run("fixture.event({kind:'caption',caption:{phase:'end',id:"+q(playerId)+",x:192,y:132}})");
    await until("fixture.saved.scene.cards.find(c=>c.id==='Player').x===92","fixed drag uses screen pixels");
    const moved=await rect();
    assert.equal(moved.y, first.y+32);
    await run("fixture.event({kind:'minimized',id:"+q(playerId)+"})");
    await until("!!document.querySelector('[data-dock-id=Player]')","native minimize goes to the dock");
    await at("[data-dock-id=Player]", "right");
    await until("document.querySelector('#infd-menu')?.innerText.includes('关闭窗口')", "actions on a minimized window");
    await screenshot("review-dock-menu");
    await key("Escape");
    await until("!document.getElementById('infd-menu')", "closing the menu leaves the window in the dock");
    await mouse("mouseMoved",{x:100,y:100});
    await mouse("mouseMoved",await point(el("[data-dock-id=Player]")));
    await until("fixture.thumbnails.some(s=>s.id==="+q(playerId)+" && !s.minimap && s.rect.width>200)","peek uses an opaque compositor thumbnail");
    await screenshot("review-dock-preview");
    await run(`(() => {
      fixture.calls=[];
      fixture.surfaces=[];
      fixture.pendingWindow=${q(playerId)};
      fixture.retryTimes=[];
      fixture.present=(items,thumbs)=>{
        if(items.length!==2) return;
        fixture.retryTimes.push([performance.now(),JSON.stringify([items,thumbs])]);
        if(fixture.retryTimes.length>30) fixture.pendingWindow=null;
      };
    })()`);
    await at(".infd-dock-preview");
    await until("fixture.surfaces.filter(v=>v.length===2).length>=3", "a pending restore continues to present both clients");
    assert.equal(await run("fixture.calls.some(c=>c[0]==='focus')"),false);
    const retries=await run("fixture.retryTimes");
    assert(retries.every(([time,pose],i)=>i===0 || pose!==retries[i-1][1] || time-retries[i-1][0]>=28),
      "identical pending layouts yield to input between retries");
    await run("fixture.pendingWindow=null;fixture.present=null");
    await until("fixture.calls.some(([op,id])=>op==='focus' && id==="+q(playerId)+")", "focus only when the native client is ready");
    assert.deepEqual(await rect(),moved);
    assert.deepEqual((await saved()).scene.view,view);
    await more("Player","取消屏幕固定");
    await until("!!document.querySelector('.infd-world > [data-card=Player]')", "returned to current camera");
    const released=await rect();
    assert(Math.abs(moved.x-released.x)<1 && Math.abs(moved.y-released.y)<1);
    assert.equal((await cards()).find(c=>c.id==="Player").width,405);
  });
  await scenario("copy-independent-window-and-confirm-close", async () => {
    const initial = [
      base("window","Source",100,80,{width:420,height:310,instanceKey:"a".repeat(64)}),
      base("library","Library",24,1100,{width:960,height:700})
    ];
    await reset(doc(initial),"caption");
    await more("Source","复制窗口");
    await until("document.body.innerText.includes('未能为 tool 新建独立窗口')","single instance is explained");
    await screenshot("review-copy-unavailable");
    assert.deepEqual(await cards(),initial);
    await run("fixture.deferLaunch=true;fixture.nextWindow={id:'new',instanceKey:'b'.repeat(64),title:'Copy',app:'tool',contentSize:{width:550,height:380}}");
    await more("Source","复制窗口");
    await until("!!fixture.finishLaunch","waiting for a separate application");
    await drag({x:780,y:466},{x:844,y:487},{button:"middle"});
    assert.equal((await saved()).scene.view.x,-64,"the desktop stays interactive");
    await run("fixture.finishLaunch()");
    await until("fixture.saved.scene.cards.length===3","new verified source");
    const copy=(await cards()).find(c=>c.name==="Copy");
    assert.ok(copy && copy.id!==initial[0].id && copy.instanceKey!==initial[0].instanceKey);
    assert.deepEqual((await cards())[0],initial[0]);
    assert(!(await body()).includes("未能为 tool"), "a new request clears the prior failure");
    await more("Source","窗口设置");
    await until("document.body.innerText.includes('重新关联…') && document.body.innerText.includes('设置启动应用…')", "association and launch options");
    await screenshot("review-window-settings");
    await key("Escape");
    await until("!document.getElementById('infd-submenu-1') && !!document.getElementById('infd-menu')","Esc closes the current level");
    await key("Escape");
    await until("!document.getElementById('infd-menu')","left the settings menu");
    await click("更多操作 · Source");
    await screenshot("review-window-actions");
    await click("关闭窗口");
    assert.deepEqual((await run("fixture.calls.filter(c=>c[0]==='close')")),[["close","app0"]]);
    assert.equal((await cards()).length,3,"a pending or cancelled close keeps the original");
    await run("fixture.event({kind:'released',id:'app0',closed:true})");
    await until("!fixture.saved.scene.cards.some(c=>c.id==='Source')","remove only after confirmed close");
    assert.deepEqual((await cards()).find(c=>c.id===copy.id),copy);
    assert.equal(await run("fixture.calls.some(c=>c[0]==='release' && c[1]==='new')"),false);
  });
  await scenario("switcher-expands-and-pans-without-resizing", async () => {
    const target = base("window","Distant",4800,-960,{ width:2048,height:1200,collapsed:true,instanceKey:"2".repeat(64) });
    const initial = [base("window","Editor",20,30,{width:700,height:540,instanceKey:"1".repeat(64)}),
      target,base("library","Library",200,2900,{width:800,height:500})];
    for (const zoom of [.37,1,1.8]) {
      await reset(doc(initial,{x:0,y:0,zoom}),"caption");
      await until("!!fixture.surfaces.at(-1)?.length", "workspace ready");
      await run("fixture.event({kind:'locate',id:'app1'})");
      await until("fixture.saved.scene.view.x>2500 && !document.querySelector('[data-zooming]')", "pan to distant card");
      assert.equal((await saved()).scene.view.zoom, zoom);
      assert.equal(await run("!!document.querySelector('[data-maximized]')"),false);
      assert.deepEqual((await cards()).find(c=>c.id==='Distant'), {...target,collapsed:false});
      assert.equal(await run("fixture.surfaces.at(-1).find(s=>s.id==='app1').contentSize?.width"),2048);
    }
  });
  const failures = rows.filter((row) => row.result === "failed");
  console.log(rows.length - failures.length + "/" + rows.length + " scenarios passed. " + output);
  app.exit(failures.length ? 1 : 0);
}

if (process.versions.electron) await inspect();
else await start();
