import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// An isolated desktop with real, already-open clients. Never enroll a user's entire desktop.
export async function checkBulk({ app, cdp, click, control, fixtureCommand, helperBinary, helperPid,
  openPicker, observations, run, steps, wait, api, plugin, libraryRestored }) {
  assert.equal(process.env.USERNAME, "WDAGUtilityAccount");
  const read = name => fs.readFileSync(path.join(control, name), "utf8").trim();
  const sources = name => read(name + ".csv").split(/\r?\n/).map(row => {
    const [handle, pid, app, zoom, icon, frame, ...bounds] = row.split(",");
    return { handle, pid, app, maximized: zoom === "True", minimized: icon === "True",
      frame: Number(frame), bounds: bounds.map(Number) };
  });
  const scene = () => JSON.parse(fs.readFileSync(path.join(run, "electron", "com.mangoo.infinite-desktop", "layout.json"), "utf8")).scene;
  const clients = () => scene().cards.filter(c => c.kind === "window");
  const pid = await wait(helperPid, "native helper");
  await fixtureCommand("bulk-input", helperBinary, String(app.pid));
  const original = sources("bulk-input");
  observations.programs = [...new Map(original.map(s => [s.app.toLowerCase(), s.app])).values()].sort();
  assert.equal(new Set(original.map(s => s.handle)).size, original.length, "distinct native windows");
  observations.inputs = original.length;
  observations.maximized = original.filter(s => s.maximized).length;
  observations.minimized = original.filter(s => s.minimized).length;
  const large = process.argv.includes("--bulk-100");
  assert.ok(original.length >= (large ? 100 : 40) && observations.programs.length >= (large ? 50 : 20),
    "prepare the full real-application workload in Windows Sandbox");
  assert.ok(observations.maximized > 0, "include a maximized client");
  await fixtureCommand("activate-host", String(app.pid));
  const viewport = observations.viewport = await cdp.evalJson(`(() => {
    const c = document.querySelector(".infd-canvas");
    return { width:c.clientWidth, height:c.clientHeight };
  })()`);
  const started = Date.now();
  await openPicker();
  const sample = () => cdp.evalJson(`(() => {
    const frames = window.bulkFrames = [];
    const tasks = window.bulkLongTasks = [];
    window.bulkObserver?.disconnect();
    window.bulkObserver = new PerformanceObserver(batch => {
      for (const task of batch.getEntries()) tasks.push([performance.timeOrigin + task.startTime, task.duration]);
    });
    window.bulkObserver.observe({type:"longtask"});
    const start = performance.now();
    requestAnimationFrame(function sample(time) {
      frames.push(performance.timeOrigin + time);
      if (frames === window.bulkFrames && time < start + 30000) requestAnimationFrame(sample);
    });
    return true;
  })()`);
  const frameStats = async (from = 0) => {
    const times = (await cdp.evalJson("window.bulkFrames.splice(0)")).filter(t => t >= from);
    const tasks = await cdp.evalJson("(window.bulkObserver.disconnect(),window.bulkLongTasks.splice(0))");
    const gaps = times.slice(1).map((t,i) => Math.round(t-times[i]));
    const origin = from || times[0];
    const pauses = gaps.flatMap((duration,i) => duration >= 100 ? [{
      at: Math.round(times[i]-origin), duration,
      mainThread: tasks.filter(([start,ms]) => start < times[i+1] && start + ms > times[i])
        .map(([,ms]) => Math.round(ms))
    }] : []);
    gaps.sort((a,b) => a-b);
    return { count:gaps.length, p95:gaps[Math.floor(gaps.length*.95)], max:gaps.at(-1), pauses };
  };
  await sample();
  await fixtureCommand("bulk-pick", String(pid));
  const [selected, confirmed, label, ready, opened] = read("bulk-confirm").split(",");
  observations.openMs = Number(opened) - started;
  observations.controlsReadyMs = Number(ready) - started;
  observations.selectMs = Number(confirmed) - Number(selected);
  observations.selected = Number(label.match(/\d+/)?.[0]);
  assert.equal(observations.selected, original.length);
  const slots = () => cdp.evalJson("document.querySelectorAll('[data-window-slot]').length");
  const blankPoint = () => cdp.evalJson(`(() => {
    const canvas=document.querySelector(".infd-canvas"), bounds=canvas.getBoundingClientRect();
    for(let y=bounds.y+12; y<bounds.bottom-30; y+=19) for(let x=bounds.x+16; x<bounds.right-16; x+=32) {
      const hit=document.elementFromPoint(x,y);
      if(hit===canvas || hit?.matches(".infd-world")) return {x,y};
    }
  })()`);
  const view = () => cdp.evalJson(`(() => {
    const c=document.querySelector('.infd-canvas');
    const transform = getComputedStyle(c.querySelector('.infd-world')).transform;
    const {e:x, f:y} = new DOMMatrix(transform);
    return { zoom:Number(c.dataset.zoom), transform, x, y };
  })()`);
  let interrupted;
  if (process.argv.includes("--navigate-collect")) {
    await delay(320);
    const position = await blankPoint();
    assert.ok(position);
    const initial = await view(), begin = Date.now();
    await cdp.send("Input.dispatchMouseEvent", {type:"mouseWheel", ...position, deltaX:0, deltaY:96});
    interrupted = await wait(async () => {
      const current = await view();
      return current.y < initial.y && current;
    }, "scroll during native enrollment", 1200);
    observations.whileCollecting = {ms:Date.now()-begin, mounted:await slots(), dy:interrupted.y-initial.y};
    assert.equal(observations.whileCollecting.mounted, 0, "scroll completed before the collection arrived");
    assert.equal(interrupted.zoom, initial.zoom);
  }
  if (interrupted) {
    await wait(() => clients().length === original.length, "save every client", 30000);
    observations.whileCollecting.visible = await slots();
    assert.ok(observations.whileCollecting.visible < original.length, "offscreen windows stay culled at 1:1");
    assert.deepEqual(await view(), interrupted, "late collection must leave the camera alone");
    steps.push("Used the canvas while the native collection was pending and kept the new position");
    await click("button", "查看全部");
    await wait(() => cdp.evalJson("!!document.querySelector('.infd-canvas:not([data-zooming])') && +document.querySelector('.infd-canvas').dataset.zoom<.5"), "return to overview");
    await cdp.evalJson("document.querySelector('.infd-canvas').focus()");
    for (const type of ["keyDown","keyUp"]) await cdp.send("Input.dispatchKeyEvent", {
      type, key:"a", code:"KeyA", windowsVirtualKeyCode:65, modifiers:2
    });
  }
  await wait(async () => {
    const n = await slots();
    observations.mounted = n;
    if (n && observations.firstMs == null) observations.firstMs = Date.now() - Number(confirmed);
    return n >= original.length;
  }, "all window surfaces mounted", 30000);
  observations.mountedMs = Date.now() - Number(confirmed);
  if (!interrupted) await wait(() => clients().length === original.length, "save every client");
  const projections = () => cdp.evalJson(`(() => {
    const hosted = [...document.querySelectorAll(".infd-card[data-hosted]")];
    return {
      projected: hosted.filter(card => card.dataset.nativeSurface).length,
      fallback: hosted.filter(card => card.querySelector(".infd-placeholder")).map(c => c.getAttribute("aria-label")),
      missing: hosted.filter(card => !card.dataset.nativeSurface || !card.dataset.nativeOutline)
        .map(c => ({ name:c.getAttribute("aria-label"), rect:c.getBoundingClientRect().toJSON() })),
      selected: hosted.filter(card => card.dataset.nativeOutline).length,
      badges: hosted.filter(card => card.querySelector(".infd-selection-mark")).length,
      canvasStrips: hosted.filter(card => card.querySelector('[data-caption-controls="overview"]')).length,
      projectedStrips: hosted.filter(card => card.querySelector('[data-projected-strip]')).length,
      visibleStrips: hosted.filter(card => card.querySelector('[data-projected-strip]') ||
        card.querySelector('[data-caption-controls="overview"]')?.checkVisibility({ opacityProperty:true, visibilityProperty:true })).length,
    };
  })()`);
  const projected = await wait(async () => {
    const details = observations.projections = await projections();
    return details.projected === original.length && details.selected === original.length ||
      details.projected + details.fallback.length === original.length && Date.now() - Number(confirmed) > 6500;
  }, "native compositor acknowledged every window and its selection", 10500).catch(error => {
    observations.projectionError = error.message;
    return false;
  });
  if (projected && !observations.projections.missing.length) observations.projectedMs = Date.now() - Number(confirmed);
  observations.collectionFrames = await frameStats(Number(confirmed));
  if (!interrupted) {
    const count = await cdp.evalJson("document.querySelector('.infd-selection-count')?.textContent");
    assert.equal(count, String(original.length), "the toolbar shows the exact number of selected windows");
  }
  // Exercise the fully populated overview, including all deferred control strips.
  // Modal owners have no buttons and a split strip can use multiple HWNDs.
  const stripCount = async () => {
    await fixtureCommand("caption-bounds", String(pid));
    return read("caption-bounds").split(/\r?\n/).filter(Boolean).length;
  };
  const settling = Date.now();
  let changed = settling;
  do {
    await delay(250);
    const count = await stripCount();
    if (count !== observations.captions) changed = Date.now();
    observations.captions = count;
  } while (Date.now() - changed < 800 && Date.now() - settling < 20000);
  observations.captionMs = changed - Number(confirmed);
  const cards = clients();
  observations.accepted = cards.length;
  observations.reopen = {
    applications: cards.filter(c => c.target?.kind === "application").length,
    folders: cards.filter(c => c.target?.kind === "folder").length
  };
  observations.oversized = cards.filter(c => c.width > viewport.width || c.height > viewport.height).map(c => c.app);
  assert.equal(new Set(cards.map(c => c.instanceKey)).size, original.length);
  await fixtureCommand("bulk-state");
  const active = sources("bulk-state");
  fs.copyFileSync(path.join(control,"bulk-state.csv"),path.join(control,"bulk-active.csv"));
  observations.stillMaximized = active.filter(s => s.maximized).map(s => s.app);
  const scale = await cdp.evalJson("window.devicePixelRatio");
  observations.oversizedPlacements = active.filter(({ bounds:[left,top,right,bottom] }) =>
    right-left > Math.ceil(viewport.width*scale) || bottom-top > Math.ceil(viewport.height*scale)).map(s => s.app);
  observations.lostFrames = active.filter(s => original.find(o => o.handle === s.handle)?.frame === 1 &&
    s.frame !== 1).map(s => s.app);
  await fixtureCommand("capture-workspace", String(app.pid), "bulk-overview");
  steps.push("Selected every client in one native picker operation and saved all window identities");
  const point = await blankPoint();
  assert.ok(point);
  const before = await view();
  await sample();
  for (const [i, deltaY] of [30,30,30,30,-30,-30,-30,-30].entries()) {
    await cdp.send("Input.dispatchMouseEvent", { type:"mouseWheel", ...point, deltaX:0, deltaY });
    await delay(55);
    if (i === 3) observations.scrolled = await view();
  }
  await delay(650);
  observations.frames = await frameStats();
  await cdp.evalJson("delete window.bulkObserver && delete window.bulkLongTasks && delete window.bulkFrames");
  observations.before = before;
  observations.after = await view();
  observations.returnedCaptions = await stripCount();
  await fixtureCommand("capture-workspace", String(app.pid), "bulk-return");
  if (observations.projections.canvasStrips) {
    const begin = Date.now();
    await click('[data-caption-controls="overview"] button[aria-label^="更多操作"]');
    await wait(() => cdp.evalJson("!!document.querySelector('#infd-menu')?.checkVisibility({visibilityProperty:true})"),
      "open a caption menu in the loaded overview");
    observations.menuMs = Date.now()-begin;
    for (const type of ["keyDown","keyUp"]) await cdp.send("Input.dispatchKeyEvent", {
      type, key:"Escape", code:"Escape", windowsVirtualKeyCode:27
    });
    await wait(() => cdp.evalJson("!document.querySelector('#infd-menu')"), "close the menu");
    await wait(async () => (await projections()).selected === original.length, "return to selected overview");
    steps.push("Opened and dismissed the window action menu with all clients selected");
  }
  const explorer = cards.find(c => c.app?.toLowerCase() === "explorer");
  if (process.argv.includes("--exercise-wheel") || process.argv.includes("--hold-win"))
    assert.ok(explorer, "include an Explorer window to exercise Win gestures");
  if (explorer) {
    const point = await cdp.evalJson(`(() => {
      const card = document.getElementById(${JSON.stringify("infd-card-" + explorer.id)});
      const body = card.querySelector(".infd-card-body"), rect = body.getBoundingClientRect();
      const x = rect.x + rect.width * .5, y = rect.y + rect.height * .72;
      if (!body.contains(document.elementFromPoint(x, y))) return null;
      const frame = (outerWidth-innerWidth)/2;
      return [Math.round((screenX+frame+x)*devicePixelRatio),Math.round((screenY+outerHeight-innerHeight-frame+y)*devicePixelRatio)];
    })()`);
    assert.ok(point, "clickable Explorer surface");
    const started = Date.now();
    const mode = process.argv.includes("--hold-win") ? "held" : "enter";
    await fixtureCommand("win-click", ...point.map(String), "left", mode, String(app.pid));
    await wait(() => cdp.evalJson("!!document.querySelector('.infd-canvas[data-zoom=\"1\"]:not([data-zooming])')"),
      "jump to a real Explorer window");
    const focused = await wait(async () => {
      await fixtureCommand("bulk-state");
      return sources("bulk-state").find(s => s.handle === read("bulk-focus") && s.app.toLowerCase() === "explorer");
    }, "Explorer received foreground and keyboard input", 7500);
    const initial = original.find(o => o.handle === focused.handle);
    observations.explorer = { mode, ms: Date.now()-started, before:initial.frame, active:focused.frame };
    fs.copyFileSync(path.join(control, "bulk-state.csv"), path.join(control, "bulk-live.csv"));
    await fixtureCommand("bulk-explorer", String(app.pid));
    assert.equal(focused.frame, initial.frame);
    assert.ok(!focused.minimized && !focused.maximized);
    steps.push("Entered File Explorer at 1:1 and checked its active non-client rendering policy");
    if (process.argv.includes("--exercise-wheel")) {
      const cursor = await cdp.evalJson(`(() => {
        const box = document.querySelector(".infd-canvas").getBoundingClientRect();
        const frame = (outerWidth-innerWidth)/2;
        return [Math.round((screenX+frame+box.x+box.width/2)*devicePixelRatio),
          Math.round((screenY+outerHeight-innerHeight-frame+box.y+box.height/2)*devicePixelRatio)];
      })()`);
      const zoom = () => cdp.evalJson("Number(document.querySelector('.infd-canvas').dataset.zoom)");
      const initial = clients().map(({ id,x,y,width,height })=>({ id,x,y,width,height }));
      const start=Date.now();
      try {
        for (let i=0;i<6;i++) await fixtureCommand("view-wheel",...cursor.map(String),"120");
        await wait(async () => await zoom() < .4,"zoom out while the editor owns input");
        await delay(900);
        observations.roam = { scale:await zoom(), ms:Date.now()-start, surfaces:await slots() };
        await fixtureCommand("capture-workspace", String(app.pid), "bulk-roam");
      } finally {
        await fixtureCommand("end-view-wheel");
      }
      const released = Date.now();
      await wait(() => cdp.evalJson("!!document.querySelector('.infd-canvas[data-zoom=\"1\"]:not([data-zooming])')"),
        "return from the physical wheel gesture",12000);
      await wait(async () => {
        await fixtureCommand("bulk-state");
        return read("bulk-focus") === focused.handle;
      },"return input to the active editor",12000);
      observations.roam.returnMs = Date.now()-released;
      assert.equal(await zoom(),1);
      assert.deepEqual(clients().map(({ id,x,y,width,height })=>({ id,x,y,width,height })),initial);
      steps.push("Zoomed out with Win + wheel and returned to the same editor at 1:1 without changing document bounds");
    }
    if (process.argv.includes("--drag-bulk")) {
      const { dragLiveClient } = await import("./infinite-desktop-roles.mjs");
      await fixtureCommand("activate-host", String(app.pid));
      const passes = [];
      for (let i = 0; i < 4; i++) {
        passes.push(await dragLiveClient({ cdp, app, fixtureCommand, run }, focused.handle, "Explorer"));
        fs.copyFileSync(path.join(control, "live-drag"), path.join(control, "bulk-drag-" + i + ".csv"));
      }
      observations.motion = { passes, samples:passes.reduce((sum,p)=>sum+p.samples,0), max:Math.max(...passes.map(p=>p.max)) };
      steps.push("Dragged the Electron title bar with the editor live and checked all four native edges on each step");
    }
  }
  const closing = Date.now();
  await api(plugin + "/disable", "POST");
  await wait(() => { try { process.kill(pid, 0); return false; } catch (e) { return e.code === "ESRCH"; } },
    "release all windows", 25000);
  observations.releaseMs = Date.now()-closing;
  await libraryRestored();
  await fixtureCommand("bulk-state");
  const returned = sources("bulk-state");
  observations.notRestored = original.filter(s => !returned.some(r => r.handle===s.handle && r.pid===s.pid &&
    s.maximized===r.maximized && s.minimized===r.minimized && s.frame===r.frame)).map(s => s.app);
  observations.displaced = original.flatMap(s => {
    const next = returned.find(r => r.handle === s.handle);
    return next && next.bounds.some((v, i) => Math.abs(v - s.bounds[i]) > 1)
      ? [{ app:s.app, before:s.bounds, after:next.bounds }] : [];
  });
  assert.deepEqual(observations.notRestored, []);
  if (observations.motion) assert.ok(observations.motion.max <= 1, "Explorer travels with the host during a physical window drag");
  assert.deepEqual(observations.displaced, []);
  assert.deepEqual(observations.lostFrames, []);
  assert.equal(active.length, original.length);
  assert.deepEqual(observations.projections.missing, []);
  assert.equal(observations.projections.selected, original.length);
  assert.deepEqual(observations.oversized, []);
  assert.deepEqual(observations.stillMaximized, []);
  assert.deepEqual(observations.oversizedPlacements, []);
  assert.equal(observations.projections.projected, original.length);
  assert.equal(observations.projections.visibleStrips, observations.projections.canvasStrips, "each miniature has visible controls");
  assert.ok(observations.captions + observations.projections.visibleStrips >= original.length * .9, "projected controls must be visible");
  assert.ok(!observations.projections.canvasStrips || observations.projections.projectedStrips > 0, "compose miniature controls with their documents");
  assert.equal(observations.scrolled.zoom, before.zoom);
  assert.equal(observations.scrolled.x, before.x, "vertical wheel leaves the horizontal position intact");
  assert.ok(observations.scrolled.y < before.y, "wheel down moves the content up");
  assert.deepEqual(observations.before, observations.after);
  steps.push("Scrolled the collection in both directions and restored the original native states");
}
