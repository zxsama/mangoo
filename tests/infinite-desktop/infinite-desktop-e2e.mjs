// Exercises the shipped Electron renderer, its own Host Core, the native picker
// and real Windows application windows. All writable data is unique to this run.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { availableLoopbackPort } from "../../tools/dev/web-dev-url.mjs";
import { managedLibraryHostEnv, createAndActivateManagedLibrary } from "../../tools/dev/managed-library-harness.mjs";
import { connectCdp } from "../../tools/dev/cdp-client.mjs";

if (process.platform !== "win32") throw Error("This acceptance test requires an interactive Windows desktop.");
const bulk = process.argv.includes("--bulk") || process.argv.includes("--bulk-100");
if (bulk && (process.env.USERNAME !== "WDAGUtilityAccount" || process.argv.includes("--auto")))
  throw Error("Run --bulk in a disposable Windows Sandbox with the test windows already open.");
const manyWindows = process.argv.includes("--many");
const scale = process.argv.find(arg=>arg.startsWith("--display-scale="))?.split("=")[1];
if (scale !== undefined && (!["1.25","1.5"].includes(scale) || !process.argv.includes("--auto") ||
    process.env.USERNAME !== "WDAGUtilityAccount" || !process.env.MANGOO_WORKSPACE_TEST_APP))
  throw Error("Run --auto --display-scale=1.25 or 1.5 with a packaged app in Windows Sandbox.");
if (manyWindows && (!process.argv.includes("--auto") || process.env.USERNAME !== "WDAGUtilityAccount"))
  throw Error("Run --auto --many in Windows Sandbox.");
const base = path.resolve(".tmp/infinite-desktop-e2e");
fs.mkdirSync(base, { recursive: true });
const run = fs.mkdtempSync(path.join(base, "run-"));
const control = path.join(run, "fixture");
fs.mkdirSync(control);
const fixtureTitle = "Mangoo.Workspace." + path.basename(run);
const fixture = path.join(run, "fixture.exe");
const framework = path.join(process.env.WINDIR, "Microsoft.NET/Framework64/v4.0.30319");
execFileSync(path.join(framework, "csc.exe"), ["/nologo", "/platform:x64", "/target:winexe", "/reference:System.Windows.Forms.dll", "/reference:System.Drawing.dll",
  ...["UIAutomationClient", "UIAutomationTypes", "WindowsBase"].map(name => "/reference:" + path.join(framework, "WPF", name + ".dll")),
  "/out:" + fixture, path.resolve("bundled-plugins/com.mangoo.infinite-desktop/native/tests/Fixture.cs")], { windowsHide: true });
const port = await availableLoopbackPort(0);
const debug = await availableLoopbackPort(0);
let origin = "http://127.0.0.1:" + port;
const packaged = process.env.MANGOO_WORKSPACE_TEST_APP;
const helperBinary = path.resolve(packaged ? path.join(path.dirname(packaged), "resources") : "target/debug",
  "desktop-helpers/infinite-desktop/mangoo-infinite-desktop.exe");
const token = randomBytes(32).toString("hex");
const plugin = "/plugins/com.mangoo.infinite-desktop";
const api = async (route, method = "GET", body) => {
  const res = await fetch(origin + "/api" + route, { method, headers: { "x-mangoo-session": token, "content-type": "application/json" }, body: body && JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw Error(route + " " + res.status + " " + text);
  return text && JSON.parse(text);
};
const steps = [];
const observations = {};
const appearanceOnly = process.argv.includes("--appearance");
const appearance = appearanceOnly ? await import("./infinite-desktop-appearance.mjs") : null;
async function wait(action, description, ms = 20000) {
  const end = Date.now() + ms;
  let last;
  do {
    try { const value = await action(); if (value) return value; } catch (error) { last = error; }
    await delay(110);
  } while (Date.now() < end);
  throw Error(description + (last ? ": " + last.message : ""));
}
async function fixtureCommand(...args) {
  fs.rmSync(path.join(control, "done"), { force: true });
  fs.writeFileSync(path.join(control, "next"), args.join("\n"));
  fs.renameSync(path.join(control, "next"), path.join(control, "command"));
  // The full native selection includes opening the picker and walking its UI
  // automation tree. Submit it once so a late acknowledgement cannot select twice.
  const result = await wait(() => fs.readFileSync(path.join(control, "done"), "utf8"), args[0],
    args[0] === "bulk-pick" ? 20000 : 4000);
  assert.equal(result, "ok");
}
const state = () => fs.readFileSync(path.join(control, "status"), "utf8").split("\n");
const env = { ...process.env, ...managedLibraryHostEnv(run),
  MANGOO_CORE_EXTERNAL: "0", MANGOO_CORE_ADDR: "127.0.0.1:" + port, MANGOO_WEB_URL: origin, MANGOO_ALLOWED_ORIGIN: origin,
  MANGOO_CORE_URL: origin + "/api", MANGOO_SERVE_WEB: "1", MANGOO_WEB_DIR: path.resolve("apps/web/dist"),
  MANGOO_SESSION_TOKEN: token, MANGOO_PLUGIN_STATE_DIR: path.join(run, "plugins-state"),
  MANGOO_ELECTRON_USER_DATA_DIR: path.join(run, "electron") };
if (packaged) {
  delete env.MANGOO_WEB_DIR;
  delete env.MANGOO_WEB_URL;
  delete env.MANGOO_CORE_ADDR;
  delete env.MANGOO_CORE_URL;
  delete env.MANGOO_ALLOWED_ORIGIN;
  delete env.MANGOO_CORE_BINARY;
  delete env.MANGOO_PLUGINS_DIR;
}
delete env.ELECTRON_RUN_AS_NODE;
const log = fs.openSync(path.join(run, "desktop.log"), "w");
const app = spawn(packaged ?? path.resolve("node_modules/electron/dist/electron.exe"), [
  ...(scale ? ["--force-device-scale-factor=" + scale] : []),
  "--remote-debugging-port=" + debug, "--user-data-dir=" + env.MANGOO_ELECTRON_USER_DATA_DIR, ...(packaged ? [] : ["apps/desktop/dist/main.js"])
], { env, windowsHide: true, stdio: ["ignore", log, log] });
let cdp, ownedWindow;
const powershell = (command, customEnv) => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command],
  { windowsHide: true, encoding: "utf8", timeout: 10000, env: { ...process.env, ...customEnv } }).trim();
const explorers = [];
const disposeApplications = [];
const explorerWindows = "$shell=New-Object -ComObject Shell.Application; $shell.Windows() | Where-Object { $_.FullName -like '*\\explorer.exe' }";
function folderViews(folder) {
  const found = powershell(explorerWindows + " | Where-Object { $_.Document.Folder.Self.Path -eq $env:MANGOO_E2E_FOLDER } | Select-Object -ExpandProperty HWND", { MANGOO_E2E_FOLDER: folder });
  return found ? found.split(/\s+/).map(Number) : [];
}
function ownedExplorer(folder) {
  return folderViews(folder)[0];
}
function registerFolderCopy(original, hwnd) {
  const views = folderViews(original.folder);
  if (original.hwnd === hwnd || !views.includes(original.hwnd) || !views.includes(hwnd)) return false;
  explorers.push({folder:original.folder,hwnd});
  return true;
}
function explorerInput(operation, explorer, args = []) {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
    path.resolve("tests/infinite-desktop/infinite-desktop-explorer.ps1"), operation, String(explorer.hwnd), ...args], {
    windowsHide: true, encoding: "utf8", timeout: 16000
  }).trim();
}
async function newExplorer(label, childFolder, side = "") {
  const folder = path.join(run, side, label + "-" + path.basename(run));
  fs.mkdirSync(path.join(folder, childFolder), { recursive: true });
  const existing = powershell(explorerWindows + " | Select-Object -ExpandProperty HWND").split(/\s+/).map(Number);
  powershell("$shell=New-Object -ComObject Shell.Application; $shell.ShellExecute($env:MANGOO_E2E_FOLDER,'','','opennewwindow',1)",
    {MANGOO_E2E_FOLDER:folder});
  const hwnd = await wait(() => ownedExplorer(folder), "Explorer " + label);
  assert(!existing.includes(hwnd), "refuse to use a pre-existing Explorer");
  const explorer = { folder, hwnd };
  explorers.push(explorer);
  await wait(() => {
    const evidence = JSON.parse(explorerInput("ready", explorer, ["-Helper",helperBinary]));
    observations[label] = evidence;
    return evidence.eligible;
  }, "visible controllable Explorer " + label);
  explorer.title = explorerInput("caption", explorer);
  assert(explorer.title.includes(label));
  explorer.selector = '.infd-card[aria-label="' + CSSescape(explorer.title) + '"]';
  return explorer;
}
try {
  console.log("Evidence:", run);
  observations.executable = app.spawnfile;
  if (packaged) {
    const local = await wait(async () => (await (await fetch("http://127.0.0.1:" + debug + "/json")).json())
      .find(t => t.type === "page" && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url)), "packaged Core origin");
    origin = new URL(local.url).origin;
  }
  await wait(() => api("/plugins"), "Core startup");
  const source = path.join(run, "media");
  fs.mkdirSync(source);
  await createAndActivateManagedLibrary({ baseUrl: origin + "/api", token, name: "Workspace Test Library", databasePath: path.join(run, "database"), contentRoots: [{ path: source, createIfMissing: false }] });
  await api("/plugins/discover", "POST", {});
  const meta = await api(plugin);
  await api(plugin + "/grants", "PUT", { permissions: meta.requestedPermissions });
  await api(plugin + "/enable", "POST");
  const page = await wait(async () => (await (await fetch("http://127.0.0.1:" + debug + "/json")).json()).find(t => t.type === "page" && t.url.startsWith(origin)), "main window");
  cdp = connectCdp(page.webSocketDebuggerUrl); await cdp.ready;
  await cdp.send("Runtime.enable");
  // The renderer may already have opened its first-run wizard while this test
  // was provisioning the isolated library through the Core API.
  await wait(() => cdp.evalJson("document.readyState === 'complete' && !!document.querySelector('#root > *')"), "first renderer load");
  const initialDocument = await cdp.evalJson("performance.timeOrigin");
  // A cold Electron renderer can still be creating its isolated preload world.
  // Skip reloading it altogether when it already has the provisioned library.
  // The loading shell also renders a placeholder switcher. Its presence
  // alone does not tell us which library the first renderer connected to.
  const libraryReady = "document.querySelector('.shell-library-switcher-button')?.textContent.includes('Workspace Test Library') && !document.querySelector('#managed-library-wizard-title,.library-loading-overlay')";
  if (!await wait(() => cdp.evalJson(libraryReady), "initial library", 2500).catch(() => false)) {
    await cdp.send("Page.reload");
    await wait(() => cdp.evalJson(`performance.timeOrigin !== ${initialDocument} && document.readyState === 'complete'`), "start with provisioned library");
  }
  // The second client announces the change using the same channel as the plugin manager.
  await wait(() => cdp.evalJson(libraryReady), "provisioned library renderer");
  await cdp.evalJson("(() => {const channel=new BroadcastChannel('mangoo-plugin-state');channel.postMessage({kind:'changed',source:'integration-test'});channel.close();return true})()");
  async function hover(selector, label) {
    const point = await wait(() => cdp.evalJson(`(() => {
      for (const el of document.querySelectorAll(${JSON.stringify(selector)})) {
        const label = ${JSON.stringify(label ?? "")};
        if (!el.checkVisibility() || el.disabled || (label && el.textContent.trim() !== label && el.ariaLabel !== label)) continue;
        const r = el.getBoundingClientRect();
        for (const [u,v] of [[.5,.5],[.2,.2],[.8,.2],[.2,.8],[.8,.8]]) {
          const x=r.x+r.width*u, y=r.y+r.height*v;
          if (r.width && el.contains(document.elementFromPoint(x,y))) return {x,y};
        }
      }
    })()`), "visible control " + (label ?? selector));
    await cdp.send("Input.dispatchMouseEvent", { type:"mouseMoved", ...point });
    return point;
  }
  async function click(selector, label, modifiers = 0, count = 1) {
    const point = await hover(selector, label);
    for (let clickCount = 1; clickCount <= count; clickCount++) {
      for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", {
        type, ...point, modifiers, button:"left", buttons: type === "mousePressed" ? 1 : 0, clickCount
      });
    }
  }
  async function placement() {
    const reply = await cdp.send("Runtime.evaluate", {
      expression: `(async () => {
        const host = window.mangooDesktop.windowControls;
        return { maximized:await host.isMaximized(), bounds:await host.getBounds(),
          fullscreen:!!document.querySelector('.infd-toolbar[data-fullscreen]'),
          size:[innerWidth,innerHeight], work:[screen.availWidth,screen.availHeight],
          screen:[screen.width,screen.height] };
      })()`, awaitPromise:true, returnByValue:true
    });
    if (reply.exceptionDetails) throw Error("Unable to inspect main window: "+reply.exceptionDetails.text);
    return reply.result.value;
  }
  const unchangedWorkspace = () => wait(async () => {
    const active = await placement();
    observations.workspacePlacement = active;
    return active.maximized === originalPlacement.maximized && !active.fullscreen &&
      active.size.every((v,i) => Math.abs(v-originalPlacement.size[i])<=1) &&
      ["x","y","width","height"].every(k=>Math.abs(active.bounds[k]-originalPlacement.bounds[k])<=1) && active;
  }, "canvas retains the current window placement and taskbar");
  const enter = async () => {
    await cdp.send("Page.bringToFront");
    await wait(async () => {
      if (await cdp.evalJson("[...document.querySelectorAll('button')].some(b=>b.checkVisibility() && b.textContent.trim()==='无限桌面')")) return true;
      if (await cdp.evalJson("document.querySelector('.shell-library-switcher-button')?.getAttribute('aria-expanded')!=='true'")) {
        await click(".shell-library-switcher-button");
        await delay(160);
      }
      return false;
    },"enabled workspace in the library switcher",30000);
    await click("button", "无限桌面");
    await wait(() => cdp.evalJson("!!document.querySelector('.infd-toolbar button:not(:disabled)')"), "canvas ready");
    await unchangedWorkspace();
  };
  const appearanceControls = {cdp, click, wait, run};
  await cdp.send("Page.bringToFront");
  // The shell first paints off-screen and primes acrylic with a temporary width.
  // Measure the library only after the real window is on its display.
  await wait(() => cdp.evalJson(`!document.hidden && !document.querySelector('.library-loading-overlay') &&
    screenX < screen.availLeft + screen.width && screenY < screen.availTop + screen.height &&
    screenX + outerWidth > screen.availLeft && screenY + outerHeight > screen.availTop`), "visible library");
  const reference = appearance && await appearance.libraryMenuReference(appearanceControls);
  function libraryFrame(...bounds) {
    const file = path.join(control,"library-frame");
    execFileSync(fixture, ["library-frame", String(app.pid), file, ...bounds.map(String)], { windowsHide:true, timeout:5000 });
    return fs.readFileSync(file,"utf8").split(",").map(Number);
  }
  async function stableLibrarySize(physical = false) {
    let lastSize, stableSince;
    return wait(async () => {
      const {size, bounds} = await placement();
      // At a forced fractional scale Chromium and Electron can round the
      // startup frame in opposite directions. Compare both native rectangles.
      const client = physical ? libraryFrame("client").slice(2) : size;
      const outer = physical ? libraryFrame().slice(2) : [bounds.width, bounds.height];
      if (client.some((value, i) => value <= 0 || value > outer[i])) {
        lastSize = undefined;
        return false;
      }
      const snapshot = String([size, client, outer]);
      if (snapshot !== lastSize) {
        stableSince = Date.now();
        lastSize = snapshot;
      }
      return Date.now() - stableSince >= 400 && size;
    }, "stable library size after acrylic initialization");
  }
  if (scale) {
    // Apply sub-DIP edges only once the shell has completed its startup resize.
    await wait(async () => {
      const {data} = await cdp.send("Page.captureScreenshot", {clip:{x:0,y:0,width:16,height:16,scale:1}});
      return data;
    }, "first composited library frame before testing physical pixels");
    await stableLibrarySize(true);
    const raw = scale==="1.5" ? [105,10,1810,1091] : [122,44,1710,950];
    assert.deepEqual(libraryFrame(...raw), raw);
    observations.libraryPixels = raw;
  }
  const librarySize = observations.librarySize = await stableLibrarySize();
  if (scale) {
    assert.deepEqual(libraryFrame(), observations.libraryPixels, "stable physical fixture before entering");
    observations.simulatedScreen = await cdp.evalJson("({size:[innerWidth,innerHeight],ratio:devicePixelRatio,screen:[screen.width,screen.height],origin:[screenX,screenY]})");
    assert.equal(observations.simulatedScreen.ratio, Number(scale));
  }
  const originalPlacement = observations.libraryPlacement = await placement();
  const libraryRestored = () => wait(async () => {
    const restored = await placement();
    observations.restoredPlacement = restored;
    return restored.maximized === originalPlacement.maximized && !restored.fullscreen &&
      restored.size.every((v,i)=>v===librarySize[i]) &&
      ["x","y","width","height"].every(key=>Math.abs(restored.bounds[key]-originalPlacement.bounds[key])<=1);
  }, "original library position, window state and size after leaving the workspace");
  if (appearance) await appearance.watchOpening(cdp);
  await enter();
  if (scale) assert.deepEqual(libraryFrame(), observations.libraryPixels, "exact library frame on entry");
  steps.push("Entered workspace without changing host window bounds or maximization");
  const automatic = ".infd-toolbar button[aria-label=自动收录]";
  await wait(() => cdp.evalJson("document.querySelector('" + automatic + "')?.getAttribute('aria-pressed')==='true'"),
    "auto collection enabled by default");
  if (!process.argv.includes("--auto")) {
    await click(automatic);
    await wait(() => cdp.evalJson("document.querySelector('" + automatic + "')?.getAttribute('aria-pressed')==='false'"),
      "pause automatic collection for manual actions");
  }
  const hasQuickCollect = await cdp.evalJson("!!document.querySelector('button[aria-label=收纳窗口]')");
  const addMenuLabel = hasQuickCollect ? "添加内容" : "添加";
  const openPicker = async () => {
    if (hasQuickCollect) return click("button","收纳窗口");
    await click("button",addMenuLabel);
    await click("button,[role=menuitem]","添加窗口…");
  };
  observations.collect = hasQuickCollect ? "titlebar" : "menu";
  await wait(() => cdp.evalJson("document.querySelectorAll('.infd-card[data-kind=library] .host-library-window').length===1"),
    "one live Mangoo library in the workspace");
  assert.equal(await cdp.evalJson("document.querySelectorAll('.host-library-window .shell-library-switcher-button,.host-library-window .infd-toolbar').length"), 0);
  assert.equal(await cdp.evalJson("document.querySelectorAll('.shell-library-switcher-button').length"), 1);
  steps.push("One shared library with no nested workspace switcher");
  const isFull = () => cdp.evalJson("!!document.querySelector('.infd-toolbar[data-fullscreen]') && Math.abs(innerWidth-screen.width)<=1 && Math.abs(innerHeight-screen.height)<=1");
  if (appearance) {
    observations.initialDesk = await cdp.evalJson(`(() => {
      const canvas = document.querySelector('.infd-canvas'), bounds = canvas.getBoundingClientRect();
      const rect = kind => document.querySelector('.infd-card[data-kind=' + kind + ']').getBoundingClientRect();
      const library = rect("library"), tools = rect("launcher");
      return {width:bounds.width, height:bounds.height, zoom:+canvas.dataset.zoom,
        library:[library.width,library.height], tools:[tools.width,tools.height],
        inside:[library,tools].every(r=>r.top>=bounds.top && r.left>=bounds.left && r.right<=bounds.right && r.bottom<=bounds.bottom),
        separate:tools.right<=library.left || library.right<=tools.left || library.bottom<=tools.top};
    })()`);
    assert.ok(observations.initialDesk.inside && observations.initialDesk.separate, "the initial library and launcher are both in view");
    if (observations.initialDesk.width >= 980 && observations.initialDesk.height >= 620)
      assert.equal(observations.initialDesk.zoom, 1, "native-size library on a fresh desk");
    await cdp.screenshot(path.join(run,"initial-placement.png"));
    await click("button", "全屏画布");
    await wait(isFull, "explicit fullscreen canvas");
    observations.fullscreen = (await placement()).size;
    await cdp.screenshot(path.join(run, "fullscreen.png"));
    await click(".host-library-window .layout-menu-trigger");
    await wait(() => cdp.evalJson("document.querySelector('#layout-root')?.dataset.overlayState==='open'"), "embedded library layout menu");
    await cdp.screenshot(path.join(run,"embedded-layout.png"));
    await click(".host-library-window .layout-menu-trigger");
    await wait(() => cdp.evalJson("!document.querySelector('#layout-root')"),"dismiss embedded menu");
    await click("[data-kind=library] button", "最大化窗口");
    await wait(() => cdp.evalJson("!!document.querySelector('[data-kind=library][data-maximized] .host-library-window')"),"maximize Mangoo in place");
    await wait(() => cdp.evalJson("document.querySelector('.host-library-window').getBoundingClientRect().width >= innerWidth-50 && !!document.elementFromPoint(innerWidth/2,innerHeight/2)?.closest('.host-library-window')"),"embedded content is visible and accepts input");
    await delay(240);
    await cdp.screenshot(path.join(run,"embedded-maximized.png"));
    await click("[data-kind=library] button","还原窗口大小");
    await click("button", "退出全屏");
    await unchangedWorkspace();
    await cdp.screenshot(path.join(run, "windowed.png"));
    await click("button", "全屏画布");
    await wait(isFull, "re-enter fullscreen");
    steps.push("Manual fullscreen, return to the original bounds and enter fullscreen again");
    observations.menus = await appearance.checkMenus({...appearanceControls, reference, addMenuLabel});
    observations.material = await appearance.checkMaterial(cdp, run);
  }
  const before = await api("/libraries/active");
  assert.equal(before.library.name, "Workspace Test Library"); steps.push("workspace entry preserves active Library");
  ownedWindow = spawn(fixture, [fixtureTitle, control], { stdio: "ignore" });
  const initial = await wait(state, "fixture window");
  if (process.argv.includes("--auto")) {
    await fixtureCommand("expose-for-drag");
    await fixtureCommand("click-caption");
  }
  observations.initial = initial;
  const helperPid = () => Number(powershell("Get-CimInstance Win32_Process -Filter \"Name='mangoo-infinite-desktop.exe'\" | Where-Object ParentProcessId -eq ([int]$env:MANGOO_E2E_PID) | Select-Object -First 1 -ExpandProperty ProcessId", { MANGOO_E2E_PID: String(app.pid) }));
  if (process.argv.includes("--direct")) {
    await wait(() => cdp.evalJson("!document.querySelector('.library-loading-overlay')"), "canvas ready for title drag");
    const pid = await wait(helperPid, "workspace helper");
    await fixtureCommand("activate-host",String(app.pid));
    await fixtureCommand("expose-for-drag");
    const source = (await wait(state, "fixture source placement"))[2];
    await fixtureCommand("drag", String(pid), "hit");
    assert.equal(await wait(() => fs.readFileSync(path.join(control,"drag-result"),"utf8"), "drag to workspace"), "ok");
    const liveCard = () => cdp.evalJson("document.querySelector('.infd-card[data-live=true] [data-window-slot]')?.closest('[data-card]')?.dataset.card");
    const card = await wait(liveCard, "external titlebar drop added a live card");
    const layout = () => JSON.parse(fs.readFileSync(path.join(run, "electron", "com.mangoo.infinite-desktop", "layout.json"), "utf8"));
    const visibleScale = () => cdp.evalJson("Number(document.querySelector('.infd-canvas:not([data-zooming])')?.dataset.zoom)");
    const beforeZoom = await wait(visibleScale,"completed automatic placement");
    await click("button", "缩小画布");
    const scene = await wait(async () => {
      const current=await visibleScale();
      const saved=layout().scene;
      return current < Math.min(1,beforeZoom) && current === saved.view.zoom && saved;
    }, "saved zoomed scene");
    assert.equal(scene.cards.filter(item => item.kind === "window").length, 1);
    const added = scene.cards.find(item => item.id===card);
    const [,,width,height] = source.split(",").map(Number);
    const scale = await cdp.evalJson("devicePixelRatio");
    const original = JSON.parse(fs.readFileSync(path.join(run,"electron","com.mangoo.infinite-desktop","window-session.json"),"utf8")).Windows[0];
    assert.ok(added.width <= width/scale + 1 && added.height <= height/scale + 1);
    assert.equal(added.width, original.OriginalContentSize.width);
    assert.ok(added.height > original.OriginalContentSize.height, "include the test editor's own caption");
    observations.droppedSize = {original:[width,height], scale, client: original.OriginalContentSize,
      world:[added.width,added.height]};
    await fixtureCommand("wheel-document");
    const parked = async () => {
      await fixtureCommand("layer-of", String(original.Hwnd));
      return fs.readFileSync(path.join(control,"layer"),"utf8") === String(original.Canvas.TaskbarStyle|0x80020)+",0";
    };
    await wait(parked, "scaled source is transparent and passes input to the canvas");
    await cdp.screenshot(path.join(run, "after-drop.png"));
    await click('[data-card="' + card + '"]', null, 4);
    await wait(() => cdp.evalJson("!document.querySelector('[data-roaming]')"), "Win-click focuses without latching pan");
    await wait(() => cdp.evalJson("!!document.querySelector('.infd-canvas[data-zoom=\"1\"]:not([data-zooming])')"),"enter the original 1:1 client");
    await wait(async () => { await fixtureCommand("capture-hosted-editor", String(app.pid)); return true; }, "composited test editor");
    const reenterOverview = async () => {
      await click("button", "上一视角");
      await wait(() => layout().scene.view.zoom === scene.view.zoom, "saved previous view");
      await wait(parked, "returning to the original zoom hides the source again");
      await click(".shell-library-switcher-button");
      await click(".library-switcher-main");
      await wait(() => !helperPid(), "all windows returned");
      await libraryRestored();
      observations.restoredSize = observations.restoredPlacement.size;
      await wait(() => state()[3] === "Minimized", "library switch minimizes the original editor");
      await enter();
      await wait(async () => await liveCard() === card,"original instance on original card");
      assert.deepEqual(layout().scene, scene);
    };
    await reenterOverview();
    await cdp.screenshot(path.join(run, "restored.png"));
    if (process.env.USERNAME === "WDAGUtilityAccount") {
      const settled = compare => cdp.evalJson(`(() => {
        const el = document.querySelector('.infd-canvas');
        return !!el && !el.dataset.zooming && +el.dataset.zoom ${compare};
      })()`);
      const recordFocus = async (result, phase) => {
        await fixtureCommand("foreground-info");
        const editor = await wait(state, "editor state " + phase);
        result[phase] = {foreground:fs.readFileSync(path.join(control, "foreground"),"utf8"),
          show:editor[3], focus:editor.at(-1), zoom:await cdp.evalJson("document.querySelector('.infd-canvas')?.dataset.zoom")};
      };
      const enterProjected = async key => {
        const cursor = await cdp.evalJson(`(() => {
          const body = document.querySelector('[data-hosted] .infd-card-body');
          const rect = body.getBoundingClientRect();
          for (const [u,v] of [[.5,.5],[.2,.2],[.8,.2],[.2,.8]]) {
            const x = rect.x + u*rect.width, y = rect.y + v*rect.height;
            if (body.contains(document.elementFromPoint(x,y))) {
              const frame = (outerWidth-innerWidth)/2;
              return [Math.round((screenX+frame+x)*devicePixelRatio),Math.round((screenY+outerHeight-innerHeight-frame+y)*devicePixelRatio)];
            }
          }
        })()`);
        assert.ok(cursor,'visible part of the projected application');
        await fixtureCommand("win-click", ...cursor.map(String), key, "enter", String(app.pid));
      };
      const enterFromTaskbar = async (result, pause, key) => {
        await wait(async () => state()[3] === "Normal" && await parked(), "parked after reconnect");
        await recordFocus(result, "beforeTaskbar");
        await fixtureCommand("taskbar");
        await delay(pause);
        await recordFocus(result, "afterTaskbar");
        await wait(() => settled("=== " + scene.view.zoom), "taskbar activation preserves the previous scale");
        assert.deepEqual(layout().scene.cards, scene.cards, "the taskbar jump preserves the window size");
        await click('[data-hosted] .infd-card-body');
        await delay(300);
        assert.equal(await settled("=== " + scene.view.zoom), true, "plain click selects without zooming");
        await enterProjected(key);
        await wait(() => settled("=== 1"), "Win + click enters the projected editor at full size");
      };
      await enterFromTaskbar(observations, 600, "left");
      const hostedSlot = () => cdp.evalJson(`(() => {
        const slot=document.querySelector("[data-hosted] [data-window-slot]").getBoundingClientRect();
        const frame=(outerWidth-innerWidth)/2;
        return [screenX+frame+slot.x,screenY+outerHeight-innerHeight-frame+slot.y,slot.width,slot.height]
          .map(n=>String(Math.round(n*devicePixelRatio)));
      })()`);
      const captureControls = async (width, slot) => {
        const expected = slot ?? await hostedSlot();
        await wait(async () => {
          await fixtureCommand("check-restored-editor", String(app.pid), String(Math.round(width * scale)), ...expected);
          return true;
        }, "visible editor edges and all three controls match the final canvas slot");
        const contrast = fs.readFileSync(path.join(control, "control-contrast"),"utf8").split(",").map(Number);
        assert.ok(contrast.length === 3 && contrast.every(delta => delta > 45),
          "all three caption icons painted on return " + JSON.stringify(contrast));
        return contrast;
      };
      const captionWidth = await cdp.evalJson("document.querySelector('[data-hosted] [data-caption-controls]').offsetWidth");
      observations.initialContrast = await captureControls(captionWidth);
      if (process.argv.includes("--repeat-taskbar")) {
        observations.reconnectCycles = [];
        for (const pause of [600, 180, 475, 800, 180, 475, 800, 600]) {
          const cycle = { pause };
          await reenterOverview();
          await enterFromTaskbar(cycle, pause, observations.reconnectCycles.length % 2 ? "right" : "left");
          cycle.contrast = await captureControls(captionWidth);
          await fixtureCommand("quick-click");
          await wait(() => state()[3] === "Normal" && state().at(-1) === "foreground", "input after taskbar activation");
          assert.deepEqual(layout().scene.cards, scene.cards);
          observations.reconnectCycles.push(cycle);
        }
        steps.push("Eight additional taskbar activations after reconnect restored the same interactive editor");
      }
      await fixtureCommand("click");
      await wait(() => state().at(-1) === "foreground", "native focus before Win gestures");
      const beforeDetent = await wait(() => {
        const current = layout().scene;
        return current.view.zoom === 1 && current;
      }, "native view saved before Win + middle drag");
      const startFrame = (await wait(state, "editor frame before panning"))[2].split(",").map(Number);
      const panSteps = [];
      for (const direction of [1, -1]) {
        await fixtureCommand("win-pan", String(direction * 12), String(direction * -6));
        const [dx,dy] = direction > 0 ? [72,-36] : [0,0];
        const moved = await wait(() => {
          const current = layout().scene;
          const frame = state()[2].split(",").map(Number);
          return Math.abs((current.view.x-beforeDetent.view.x)*scale+dx) <= 1 &&
            Math.abs((current.view.y-beforeDetent.view.y)*scale+dy) <= 1 &&
            Math.abs(frame[0]-startFrame[0]-dx) <= 1 && Math.abs(frame[1]-startFrame[1]-dy) <= 1 &&
            { current,frame };
        }, "Win + middle moves the camera and the original editor together");
        assert.equal(moved.current.view.zoom, 1);
        assert.deepEqual(moved.current.cards, beforeDetent.cards);
        assert.deepEqual(moved.frame.slice(2), startFrame.slice(2));
        assert.equal(await cdp.evalJson("!!document.querySelector('[data-maximized],[data-gesture]')"), false);
        assert.equal((await wait(state, "editor after panning")).at(-1), "foreground", "Win release leaves keyboard focus in the document");
        panSteps.push({view:moved.current.view, frame:moved.frame});
      }
      observations.middlePan = {startFrame, start:beforeDetent.view, panSteps};
      steps.push("Panned over a focused editor with Win + middle drag in both directions without changing focus or size");
      const reduced = await cdp.evalJson("matchMedia('(prefers-reduced-motion: reduce)').matches");
      if (reduced) await cdp.send("Emulation.setEmulatedMedia", {
        features:[{ name:"prefers-reduced-motion", value:"no-preference" }]
      });
      await cdp.evalJson(`(() => {
        const el = document.querySelector('.infd-canvas');
        const start = performance.now();
        window.wheelSamples = [];
        function sample() {
          const time = performance.now() - start;
          window.wheelSamples.push({ time, zoom:+el.dataset.zoom, x:+el.dataset.viewX, y:+el.dataset.viewY,
            label:document.querySelector('.infd-titlebar-scale')?.textContent });
          if (time < 2500) requestAnimationFrame(sample);
        }
        sample();
        return true;
      })()`);
      await fixtureCommand("win-wheel","1","hold", String(app.pid));
      await wait(() => settled("=== 1"), "release after short Win gesture settles at native size");
      await wait(() => cdp.evalJson("window.wheelSamples.at(-1)?.zoom === 1"), "capture the final return frame");
      const samples = await cdp.evalJson("window.wheelSamples");
      const lowest = Math.min(...samples.map(s => s.zoom));
      const held = samples.filter(s => Math.abs(s.zoom - Math.exp(-.24)) < .001);
      assert(held.length >= 2 && held.at(-1).time - held[0].time > 210, "holding Win keeps the intermediate zoom visible");
      assert(held.some(s => s.label === "79%"), "titlebar displays actual magnification during the gesture");
      const returning = samples.filter(s => s.time > held.at(-1).time && s.zoom < 1 && s.zoom > lowest);
      assert(returning.length > 0, "release animates from the held value to 1:1");
      if (reduced) await cdp.send("Emulation.setEmulatedMedia", { features:[] });
      const [wheelX,wheelY] = fs.readFileSync(path.join(control,"wheel-point"),"utf8").split(",").map(Number);
      const viewport = await cdp.evalJson("document.querySelector('.infd-canvas').getBoundingClientRect().toJSON()");
      const under = beforeDetent.cards.find(item=>item.id===card);
      const center = {x:under.x+under.width/2, y:under.y+under.height/2};
      const recentered = await wait(() => {
        const view=layout().scene.view;
        return Math.abs(view.x+viewport.width/2-center.x)<1 &&
          Math.abs(view.y+viewport.height/2-center.y)<1 && view;
      },"release centers the editor under the pointer at its original size");
      observations.recenter = {center, wheelX, wheelY, before:beforeDetent.view, recentered};
      assert.deepEqual(layout().scene.cards, beforeDetent.cards, "short Win gesture preserves viewport sizes and world coordinates");
      observations.wheelRelease = { lowest, holdMs: held.at(-1).time - held[0].time, returnFrames: returning.length,
        motionEnabledForTest: reduced, samples };
      steps.push("Held Win+wheel at 79%, returned to 100% with the pointed editor at the canvas center");
      await captureControls(captionWidth);
      await wait(() => state().at(-1) === "foreground", "keyboard focus returns to the editor without an extra click", 2500);
      steps.push("Continued editing after 1:1 return with no refocus click");
      const slowPlacement = process.argv.includes("--slow-placement");
      const sampleMotion = async (name, duration) => {
        const rows = await wait(() => {
          const p = path.join(control, name+".csv");
          if (!fs.existsSync(p)) return;
          const rows = fs.readFileSync(p,"utf8").trim().split(/\r?\n/).map(row=>row.split(",").map(Number));
          if (rows.at(-1)[0] >= duration) return rows;
        }, "physical display samples during "+name);
        const missing = rows.filter(r => Math.min(...r.slice(1,4)) < 215);
        const result = { samples:rows.length, elapsed:rows.at(-1)[0], missing,
          positions:new Set(rows.map(r=>r[4]+","+r[5])).size,
          maxOffset:Math.max(...rows.map(r=>Math.max(Math.abs(r[7]-rows[0][7]),Math.abs(r[8]-rows[0][8])))) };
        observations[name+"Pixels"] = result;
        assert.deepEqual(missing, [], "white editor stays painted throughout "+name);
        if (name !== "zoom") {
          result.hidden = rows.filter(row => !row[9]).length;
          if (name === "pan") {
            result.positions = new Set(rows.map(row=>row[10])).size;
            result.drift = rows.map(row => row[10]-row[11]-rows[0][10]+rows[0][11]);
            assert.ok(result.drift.every(offset=>Math.abs(offset)<=1),
              "library and editor stay on the same frame during the pan");
            assert.ok(rows.every(row=>row[11]>=0), "the library marker stays visible");
            assert.ok(rows.every(row => row[4]===0 && row[5]===0), "the parked client stays still while panning its projection");
          } else {
            if (slowPlacement) {
              result.opacity = [...new Set(rows.map(row=>row[12]))];
              assert.equal(rows[0][12], 1, "the delayed application has a projected input surface");
              assert.deepEqual(result.opacity, [1, 255], "the same input surface supplies the document throughout the drag");
              assert.equal(rows.at(-1)[12], 1, "the delayed application is ready for a grouped move");
            }
            result.maxPositionDelta = Math.max(...rows.map(row=>row[6]));
            assert.ok(rows.at(-1)[6] <= 1, "native window and glass have the same final position");
          }
          assert.equal(result.hidden,0, "caption controls never disappear during "+name);
          assert.ok(result.positions > 2, "sampled intermediate positions during "+name);
          assert.ok(result.maxOffset <= 1, "caption controls move with the visible window");
        }
      };
      await fixtureCommand("sample-zoom");
      const deepZoom = fixtureCommand("win-wheel","4","hold");
      await Promise.all([deepZoom,wait(() => cdp.evalJson("+document.querySelector('.infd-canvas').dataset.zoom < .4"),
        "held Win + wheel reaches below 40% in a hosted editor", 1500)]);
      await wait(() => settled("=== 1"), "releasing Win at any scale animates back to 100%");
      await wait(() => state().at(-1) === "foreground", "deep zoom returns to the editor without opening Start");
      await sampleMotion("zoom", 1430);
      await fixtureCommand("minimize");
      await wait(() => cdp.evalJson('!!document.querySelector("[data-dock-id]")'),
        "native minimize collapsed the card");
      await fixtureCommand("taskbar");
      await wait(() => cdp.evalJson('!document.querySelector("[data-dock-id]")'),
        "taskbar restore expanded the card");
      await captureControls(captionWidth);
      await cdp.screenshot(path.join(run, "taskbar-return.png"));
      steps.push("Win + wheel in an active editor, taskbar return from overview and native minimize/restore");
      await click("button","缩小画布");
      await wait(() => settled("< 1"), "zoomed-out view for resizing");
      const beforeResize = await wait(() => {
        const scene = layout().scene;
        return scene.view.zoom < 1 && scene.cards;
      }, "saved card state after restoring from the taskbar");
      const previousWidth = Number((await wait(state, "initial editor dimensions"))[2].split(",")[2]);
      const handle = await cdp.evalJson(`(() => {
        const edge = document.querySelector('[data-hosted] [data-edge=e]');
        const r = edge.getBoundingClientRect();
        const x=r.x+r.width/2, y=r.y+r.height/2;
        return document.elementFromPoint(x,y)===edge && {x,y};
      })()`);
      assert.ok(handle, "right edge available in overview");
      const resize = (type,dx=0) => cdp.send("Input.dispatchMouseEvent", {type, x:handle.x+dx, y:handle.y,
        button:"left", buttons:type==="mouseReleased"?0:1, modifiers:1, clickCount:1});
      await resize("mousePressed");
      await resize("mouseMoved",80);
      const resizedWidth = await wait(() => {
        const width = Number(state()[2].split(",")[2]);
        return Math.abs(width - previousWidth - 96*scale)<3 && width;
      }, "native viewport follows the logical edge while dragging");
      await cdp.send("Input.dispatchKeyEvent", {type:"keyDown", key:"Escape", code:"Escape", windowsVirtualKeyCode:27});
      await resize("mouseReleased",80);
      await cdp.send("Input.dispatchKeyEvent", {type:"keyUp", key:"Escape", code:"Escape", windowsVirtualKeyCode:27});
      await wait(() => Number(state()[2].split(",")[2]) === previousWidth, "canceling restores the original viewport");
      const mapScale = await cdp.evalJson("+document.querySelector('.infd-canvas').dataset.zoom");
      const marker = await cdp.evalJson(`(() => {
        const transform=document.querySelector('.infd-map svg').getScreenCTM();
        const {x,y}=new DOMPoint(${added.x+added.width/2},${added.y+added.height/2}).matrixTransform(transform);
        return {x,y};
      })()`);
      for (const type of ["mouseMoved","mousePressed","mouseReleased"]) await cdp.send("Input.dispatchMouseEvent",{
        type,...marker,button:"left",buttons:type==="mousePressed"?1:0,clickCount:1
      });
      await delay(300);
      await wait(() => settled("=== " + mapScale),"map jump maintains the selected scale");
      if (slowPlacement) await fixtureCommand("slow-placement");
      await enterProjected("right");
      await wait(() => settled("=== 1"), "map return reaches native scale before measuring the editor");
      const mapContrast = await captureControls(captionWidth);
      await wait(() => layout().scene.view.zoom === 1, "persisted the map destination");
      assert.deepEqual(layout().scene.cards, beforeResize, "canceling the resize and jumping from the map preserves the scene");
      observations.resizeAndMap = { previousWidth, resizedWidth,
        restoredWidth: Number((await wait(state, "restored dimensions"))[2].split(",")[2]), marker, mapContrast };
      steps.push("Live edge resize in overview, Escape restores original, map marker preserves scale, Win+click enters editor");
      await fixtureCommand("capture-workspace", String(app.pid), "workspace");
      const overlay = await cdp.evalJson(`(() => {
        const c = document.querySelector('[data-hosted]');
        const button = c.querySelector('[data-caption-controls]').getBoundingClientRect();
        const slot = c.querySelector('[data-window-slot]').getBoundingClientRect();
        return { count:c.querySelectorAll('[data-caption-controls] button').length, width:button.width,
          top:button.top-slot.top, right:button.right-slot.right,
          extraHeight:c.getBoundingClientRect().height-slot.height };
      })()`);
      assert.equal(overlay.count, 3);
      assert.ok(Math.abs(overlay.extraHeight) <= 1 && overlay.top >= 1 && overlay.top <= 12 &&
        overlay.right <= -1 && overlay.right >= -12, JSON.stringify(overlay));
      await cdp.screenshot(path.join(run,"renderer-card.png"));
      await fixtureCommand("caption-control", String(await wait(helperPid,"current canvas helper")), "2");
      const menu = await wait(() => cdp.evalJson(`(() => {
        const menu = document.querySelector('#infd-menu');
        if (!menu || !menu.checkVisibility({visibilityProperty:true})) return;
        const r=menu.getBoundingClientRect(),s=document.querySelector('[data-hosted] [data-window-slot]').getBoundingClientRect();
        const overlaps=r.left < s.right && r.right > s.left && r.top < s.bottom && r.bottom > s.top;
        return overlaps && {overlaps, cursors:[...menu.querySelectorAll('button')].map(b=>getComputedStyle(b).cursor)};
      })()`), "window operations menu overlapping the editor");
      assert.ok(!menu.cursors.includes("not-allowed"), JSON.stringify(menu));
      await delay(550);
      await cdp.screenshot(path.join(run,"renderer-menu.png"));
      await fixtureCommand("capture-workspace", String(app.pid), "workspace-menu");
      const hits = await cdp.evalJson(`(() => {
        const map = document.querySelector('.infd-map'), menu = document.querySelector('#infd-menu');
        return [document.querySelector('[data-hosted] [data-caption-controls] button:last-child'), menu, map].map(el => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return [Math.round((screenX+(outerWidth-innerWidth)/2+r.x+14)*devicePixelRatio),
            Math.round((screenY+outerHeight-innerHeight-(outerWidth-innerWidth)/2+r.y+14)*devicePixelRatio)];
        });
      })()`);
      observations.menuHits = [];
      for (const point of hits) {
        if (!point) continue;
        await fixtureCommand("root-at", ...point.map(String));
        observations.menuHits.push({point,root:fs.readFileSync(path.join(control,"root-at"),"utf8")});
      }
      assert.equal(observations.menuHits.length, 3);
      assert.equal(observations.menuHits[1].root, observations.menuHits[2].root, "menu is above the native frame");
      assert.ok(observations.menuHits.every(h=>h.root !== initial[0]),"all three hit targets are above the editor");
      await cdp.send("Input.dispatchKeyEvent", {type:"keyDown", key:"Escape", code:"Escape", windowsVirtualKeyCode:27});
      await cdp.send("Input.dispatchKeyEvent", {type:"keyUp", key:"Escape", code:"Escape", windowsVirtualKeyCode:27});
      await wait(() => cdp.evalJson("!document.querySelector('#infd-menu')"), "window menu dismissed");
      await delay(200);
      const pos = () => layout().scene.cards.find(c => c.id === card);
      const start = pos();
      const motionHelper=String(await helperPid());
      await cdp.evalJson(`(() => {
        const el=document.querySelector('[data-hosted]');
        const record=()=>window.captionFrames.push([performance.now(), el.style.left, el.style.top]);
        window.captionFrames=[];
        window.captionEvents=[];
        window.stopCaptionTracker=window.mangooDesktop.infiniteDesktop.subscribe(e=>{
          if (e.kind==="caption") window.captionEvents.push([performance.now(),e.caption.phase,e.caption.x,e.caption.y]);
        });
        window.tracker=new MutationObserver(record);
        window.tracker.observe(el,{attributes:true,attributeFilter:['style']});
        record();
        return true;
      })()`);
      await fixtureCommand("move-caption", "72", "42", motionHelper);
      observations.captionEvents=await cdp.evalJson("(() => { window.stopCaptionTracker(); return window.captionEvents; })()");
      const moved = await wait(() => {
        const c = pos();
        return Math.abs(c.x-start.x-72/scale)<2 && Math.abs(c.y-start.y-42/scale)<2 && c;
      },"move the actual native caption and persist the new world position");
      assert.deepEqual([moved.width, moved.height], [start.width, start.height]);
      observations.captionFrames=await cdp.evalJson("(() => {window.tracker.disconnect(); return window.captionFrames;})()");
      await sampleMotion("motion", 650);
      const meter = await cdp.evalJson(`(() => {
        const library = document.querySelector('.infd-card[data-kind=library]');
        const b = library.getBoundingClientRect();
        const editor = document.querySelector('[data-hosted] [data-window-slot]').getBoundingClientRect();
        const left = Math.max(14, b.left+16);
        const right = Math.min(innerWidth-120, b.right-20);
        const x = left < editor.left-24 ? Math.min(editor.left-24, right) : Math.max(left, editor.right+24);
        const y = Math.max(b.top+40, editor.top+54);
        if (x < left || x > right || y > b.bottom-20 || y > editor.top+110) return 0;
        const mark = document.createElement("span");
        mark.id="motion-marker";
        mark.style.cssText="position:absolute;background:#00ff48;width:10px;height:16px;z-index:80";
        mark.style.left=x-b.x+"px";
        mark.style.top=y-b.y+"px";
        library.append(mark);
        const r = mark.getBoundingClientRect();
        if (r.x < 10 || r.right > innerWidth) return 0;
        return Math.round((r.x+screenX+(outerWidth-innerWidth)/2)*devicePixelRatio);
      })()`);
      assert.ok(meter > 0);
      await delay(100);
      await fixtureCommand("sample-pan", motionHelper, String(meter));
      await cdp.evalJson("document.querySelector('.infd-canvas').focus()");
      const space = type => cdp.send("Input.dispatchKeyEvent", {type,key:" ",code:"Space",windowsVirtualKeyCode:32});
      await space("keyDown");
      await wait(parked,"holding space projects the test editor");
      const panPath = async (sign) => {
        for (let i = 0; i <= 11; i++) {
          await cdp.send("Input.dispatchMouseEvent", {
            type:i===0?"mousePressed":i===11?"mouseReleased":"mouseMoved",
            x:880+sign*6*Math.min(i,10),y:168+sign*2*Math.min(i,10),button:"left",buttons:i===11?0:1,clickCount:1
          });
          await delay(22);
        }
      };
      await panPath(1);
      await sampleMotion("pan", 1200);
      await panPath(-1);
      await space("keyUp");
      await wait(()=>cdp.evalJson("!document.querySelector('[data-roaming]')"), "release ends temporary panning");
      await cdp.evalJson("document.querySelector('#motion-marker').remove()");
      await wait(async () => !(await parked()), "return from hand panning to live editor");
      steps.push("Panned the library and native editor together with uninterrupted glass controls");
      await delay(300);
      await captureControls(overlay.width);
      await fixtureCommand("capture-workspace", String(app.pid), "workspace-moved");
      observations.caption = {overlay, menu, start, moved};
      steps.push("DWM editor caption, overlay controls and menu share the native frame, dragging moves the card");
      const [origin,corner] = await cdp.evalJson(`(() => {
        const r=document.querySelector('[data-hosted] [data-window-slot]').getBoundingClientRect();
        const b=document.querySelector('.infd-card[data-kind=library]').getBoundingClientRect();
        const fromLeft = b.left > r.left;
        return [{x:fromLeft?r.left-20:r.right+20,y:r.top-20},{x:r.left+r.width/2,y:r.bottom+20}];
      })()`);
      const marquee = (type,point) => cdp.send("Input.dispatchMouseEvent",{
        type,...point,button:"left",buttons:type==="mouseReleased"?0:1,clickCount:1
      });
      await marquee("mousePressed",origin);
      await marquee("mouseMoved",corner);
      const mark = await wait(()=>cdp.evalJson(`(() => {
        const el=document.querySelector('[data-hosted] .infd-selection-mark');
        if (!el || document.querySelector('.infd-selection-total')?.textContent!=='已选 1 项') return;
        const r=el.getBoundingClientRect(), border=(outerWidth-innerWidth)/2;
        const ctx=document.createElement('canvas').getContext('2d');
        ctx.fillStyle=getComputedStyle(el).backgroundColor;
        ctx.fillRect(0,0,1,1);
        return [Math.round((screenX+border+r.left+r.width/2)*devicePixelRatio),
          Math.round((screenY+outerHeight-innerHeight-border+r.top+r.height/2)*devicePixelRatio),
          ...ctx.getImageData(0,0,1,1).data.slice(0,3)];
      })()`),"visible marquee mark on the live editor");
      const markHit = async () => {
        await fixtureCommand("root-at",...mark.slice(0,2).map(String));
        return fs.readFileSync(path.join(control,"root-at"),"utf8");
      };
      await wait(async()=>await markHit()===observations.menuHits[1].root,"mark is above the native surface");
      assert.ok(!await parked(),"selection preserves direct input");
      await fixtureCommand("selection-pixels",String(app.pid),...mark.map(String));
      observations.selectionPixels = fs.readFileSync(path.join(control,"selection-pixels"),"utf8").split(",").map(Number);
      await fixtureCommand("capture-workspace",String(app.pid),"selection");
      assert.ok(observations.selectionPixels.slice(-3).every(n=>n>=50), "the selection badge stays painted above the editor");
      await marquee("mouseReleased",corner);
      await wait(()=>cdp.evalJson("!document.querySelector('.infd-selection-total') && !!document.querySelector('[data-hosted] .infd-selection-mark')"),
        "selection remains visible after the pointer is released");
      await marquee("mousePressed",origin);
      await marquee("mouseReleased",origin);
      await wait(async()=>await markHit()===initial[0],"clearing the selection restores the exact input region");
      steps.push("Marquee badge above the native client, live selection count and blank click to clear");
      const blank = await cdp.evalJson(`(() => {
        const r=document.querySelector('.infd-canvas').getBoundingClientRect();
        const x=r.x+r.width*.7,y=r.y+r.height*.13;
        if (document.elementFromPoint(x,y).closest("[data-card]")) return null;
        return [Math.round((screenX+(outerWidth-innerWidth)/2+x)*devicePixelRatio),
          Math.round((screenY+outerHeight-innerHeight-(outerWidth-innerWidth)/2+y)*devicePixelRatio)];
      })()`);
      assert.ok(blank);
      await fixtureCommand("sample-switches", String(app.pid), ...blank.map(String));
      const transitions = fs.readFileSync(path.join(control,"activation.csv"),"utf8").trim().split(/\r?\n/).map(row=>{
        const [destination, ...numbers] = row.split(",");
        const [samples,hits,painted,black,activated] = numbers.map(Number);
        return {destination,samples,hits,painted,black,activated};
      });
      observations.transitions = transitions;
      assert.ok(transitions.every(t=>t.activated && t.samples && !t.black && t.painted === t.samples),
        "the editor must stay visible when activation moves between it and the workspace");
      steps.push("Eight physical focus changes sampled on the desktop compositor");
      observations.taskbar = [];
      const coverage = async (fullscreen, editor) => {
        const row = await wait(async () => {
          await fixtureCommand("taskbar-coverage", String(app.pid));
          const [left,right,tray,active,topmost,host] = fs.readFileSync(path.join(control,"coverage"),"utf8").split(",");
          if (fullscreen && (right !== host || ![host,initial[0]].includes(left) ||
              active !== (editor ? initial[0] : host))) return;
          if (!fullscreen && right !== tray) return;
          return {left,right,tray,active,topmost,host};
        }, "the actual taskbar area follows fullscreen and activation", 4000);
        assert.equal(row.topmost, "0");
        observations.taskbar.push(row);
      };
      await fixtureCommand("activate-host", String(app.pid));
      await click("button", "全屏画布");
      await wait(isFull, "full monitor bounds");
      await coverage(true, false);
      await fixtureCommand("capture-workspace", String(app.pid), "fullscreen-editor");
      await wait(async () => { await fixtureCommand("quick-click"); return true; }, "full screen editor focus");
      await coverage(true, true);
      await fixtureCommand("activate-host", String(app.pid));
      await delay(300);
      await coverage(true, false);
      await click("button", "退出全屏");
      await wait(() => cdp.evalJson("!document.querySelector('.infd-toolbar[data-fullscreen]')"), "leave fullscreen");
      await coverage(false, false);
      await click("button", "全屏画布");
      await wait(isFull, "re-enter fullscreen with an active editor and minimap");
      await coverage(true, false);
      await click("button", "退出全屏");
      await coverage(false, false);
      steps.push("Fullscreen covers the taskbar across host and editor activation and re-entry, then restores the taskbar");
      await click("[data-hosted] button","最小化窗口");
      await wait(() => pos().collapsed && parked(), "collapse without closing the editor");
      await wait(()=>cdp.evalJson(`(() => {
        const icon = document.querySelector('.infd-dock img');
        const marker = document.querySelector('.infd-map [data-map-icon]');
        return icon?.naturalWidth>0 && marker?.naturalWidth>0 && marker.src===icon.src;
      })()`),"original minimized app icon on both canvas and map");
      await fixtureCommand("capture-workspace", String(app.pid), "workspace-folded");
      const foldedView = layout().scene.view;
      const dockPoint = await cdp.evalJson(`(() => {
        const r = document.querySelector('[data-dock-id]').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await cdp.send("Input.dispatchMouseEvent", {type:"mouseMoved", ...dockPoint});
      await wait(() => cdp.evalJson('!!document.querySelector(".infd-dock-preview [data-map-slot]")'),
        "hover over the dock to preview the editor");
      await delay(300);
      await fixtureCommand("capture-workspace", String(app.pid), "workspace-dock-preview");
      await click("[data-dock-id]");
      await wait(async () => !pos().collapsed && !(await parked()), "dock icon restores the editor");
      assert.deepEqual(layout().scene.view, foldedView);
      assert.deepEqual([pos().x,pos().y,pos().width,pos().height],[moved.x,moved.y,moved.width,moved.height]);
      await click("[data-hosted] button","最小化窗口");
      await wait(() => pos().collapsed && parked(), "minimize before map restore");
      steps.push("The dock previews and restores the editor at its saved position and size");
      const mapPoint = await cdp.evalJson(`(() => {
        const icon = document.querySelector('.infd-map [data-map-icon]');
        const r = icon.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
        return document.elementFromPoint(x, y) === icon.closest('button') && { x, y };
      })()`);
      assert.ok(mapPoint, "the map receives pointer input at the folded icon");
      for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", {
        type, ...mapPoint, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1
      });
      await wait(async () => !pos().collapsed && !(await parked()), "map icon restores interactive editor");
      assert.deepEqual(layout().scene.view, foldedView);
      assert.deepEqual([pos().x,pos().y,pos().width,pos().height],[moved.x,moved.y,moved.width,moved.height]);
      await fixtureCommand("caption-control", motionHelper, "0");
      await wait(() => pos().collapsed && parked(), "fold with the floating controls");
      steps.push("Minimized application icon restores native input, original size and camera from the map");
      const pan = await cdp.evalJson(`(() => {
        const r=document.querySelector('.infd-canvas').getBoundingClientRect();
        return { x:r.x+r.width*.9, y:r.y+r.height*.14, to:r.x+r.width*.04 };
      })()`);
      for (const type of ["mousePressed","mouseMoved","mouseReleased"]) {
        await cdp.send("Input.dispatchMouseEvent", {type, x:type==="mousePressed"?pan.x:pan.to, y:pan.y,
          button:"middle",buttons:type==="mouseReleased"?0:4,clickCount:1});
      }
      const away = await wait(() => {
        const view=layout().scene.view;
        return view.x > moved.x + moved.width && view;
      }, "the collapsed editor is now outside the viewport");
      const nativeSize = () => state()[2].split(",").slice(2).map(Number);
      const clientSize = async () => {
        await fixtureCommand("window-metadata");
        return fs.readFileSync(path.join(control,"metadata"), "utf8").split(/\r?\n/).slice(3,5).map(Number);
      };
      const beforeSwitch = await wait(nativeSize, "native dimensions before the switch");
      const sizes = observations.switchSizes = { beforeSwitch, client:await clientSize() };
      await fixtureCommand("capture-workspace", String(app.pid), "switch-away");
      if (reduced) await cdp.send("Emulation.setEmulatedMedia", {
        features:[{ name:"prefers-reduced-motion", value:"no-preference" }]
      });
      await cdp.evalJson(`(() => {
        window.switchFrames=[];
        const sample=()=>{
          const c=document.querySelector(".infd-canvas");
          if (!c || !window.switchFrames || window.switchFrames.length >= 250) return;
          window.switchFrames.push([+c.dataset.viewX,+c.dataset.zoom]);
          requestAnimationFrame(sample);
        };
        sample(); return true;
      })()`);
      await fixtureCommand("switch-last", String(app.pid));
      await wait(() => !pos().collapsed && layout().scene.view.x < moved.x, "Alt+Tab pans to and expands the editor");
      await wait(async () => state().at(-1) === "foreground" && await settled("=== 1"), "switch returned to the editor");
      const frames = await cdp.evalJson("(() => {const frames=window.switchFrames; window.switchFrames=null; return frames;})()");
      if (reduced) await cdp.send("Emulation.setEmulatedMedia", {features:[]});
      assert.ok(frames.length && frames.every(([,zoom]) => zoom === away.zoom), "no scale changes in a switch");
      const returned = layout().scene.view;
      assert.ok(frames.some(([x])=>x < away.x - 1 && x > returned.x + 1), "the switch contains an intermediate camera position");
      sizes.first = await wait(nativeSize, "first native dimensions on return");
      await wait(async () => !await parked(), "direct application input after Alt+Tab");
      sizes.returned = await clientSize();
      assert.deepEqual(sizes.returned, sizes.client, "Alt+Tab must preserve the live client size");
      const afterSwitch = sizes.afterSwitch = await wait(nativeSize, "native dimensions after the switch");
      assert.deepEqual(afterSwitch,beforeSwitch,"Alt+Tab must preserve the visible frame");
      assert.deepEqual([pos().x,pos().y,pos().width,pos().height],[moved.x,moved.y,moved.width,moved.height]);
      const contrast = await captureControls(overlay.width);
      await fixtureCommand("capture-workspace", String(app.pid), "switch-return");
      observations.switcher = {away, returned, beforeSwitch, afterSwitch,
        frames:frames.length, positions:new Set(frames.map(([x])=>x)).size, contrast};
      steps.push("Alt+Tab returned to a folded offscreen editor without resizing the application or zooming the canvas");
      const beforeMax = layout().scene;
      const initialFrame = (await wait(state, "editor frame before maximize"))[2].split(",").map(Number);
      await click("[data-hosted] button", "最大化窗口");
      await wait(() => cdp.evalJson("!!document.querySelector('[data-hosted][data-maximized]')"), "maximize only the editor");
      const maximumFrame = await wait(() => {
        const frame = state()[2].split(",").map(Number);
        return frame[2] > initialFrame[2] && frame[3] > initialFrame[3] && frame;
      }, "the native client fills the workspace");
      await wait(async () => { await fixtureCommand("quick-click"); return true; }, "maximized client accepts a real click");
      await wait(() => state().at(-1) === "foreground", "focused maximized native client");
      await fixtureCommand("win-pan", "12", "-6");
      const restoredFrame = await wait(() => {
        const view = layout().scene.view;
        const frame = state()[2].split(",").map(Number);
        return Math.abs((view.x-beforeMax.view.x)*scale+72)<=1 && Math.abs((view.y-beforeMax.view.y)*scale-36)<=1 &&
          Math.abs(frame[0]-initialFrame[0]-72)<=1 && Math.abs(frame[1]-initialFrame[1]+36)<=1 && frame;
      }, "a single drag both restores the original frame and pans the workspace");
      assert.equal(await cdp.evalJson("!!document.querySelector('[data-maximized],[data-gesture]')"), false);
      assert.deepEqual(restoredFrame.slice(2), initialFrame.slice(2));
      assert.deepEqual(layout().scene.cards, beforeMax.cards);
      assert.equal(state().at(-1), "foreground");
      await fixtureCommand("capture-workspace", String(app.pid), "restored-by-pan");
      await fixtureCommand("win-pan", "-12", "6");
      await wait(() => state()[2] === initialFrame.join(","), "return to original editor frame");
      await fixtureCommand("win-wheel", "1", "hold");
      await wait(() => settled("=== 1"), "return to native scale following a maximize and pan");
      await wait(async () => { await fixtureCommand("quick-click"); return state().at(-1) === "foreground"; },
        "the restored editor receives a physical click after a second zoom");
      assert.deepEqual(layout().scene.cards, beforeMax.cards);
      const restoredSlot = await hostedSlot();
      const restoredContrast = await captureControls(overlay.width, restoredSlot);
      observations.maximizedPan = { initialFrame, maximumFrame, restoredFrame, restoredSlot, restoredContrast };
      steps.push("One Win + middle drag restored the maximized editor, moved it by the pointer delta and left it interactive");
      const [x,y,width,height] = restoredSlot.map(Number);
      const zoom = () => cdp.evalJson("+document.querySelector('.infd-canvas').dataset.zoom");
      const menuOpen = () => cdp.evalJson("!!document.querySelector('#infd-menu')?.checkVisibility({visibilityProperty:true})");
      let menuZoom;
      try {
        await fixtureCommand("view-wheel",String(Math.round(x+width/2)),String(Math.round(y+height/2)),"360");
        await wait(async () => await zoom() < .54, "physical Win+wheel opens the overview");
        await wait(() => cdp.evalJson("document.querySelector('[data-hosted] .infd-waypoint')?.style.opacity==='0'"),
          "the projected editor has one native label without a second DOM copy");
        await delay(240);
        await fixtureCommand("capture-workspace",String(app.pid),"roaming-label");
        await fixtureCommand("view-context",String(app.pid));
        await wait(menuOpen, "right click on the projected window with Win still down");
        menuZoom = await zoom();
        assert.ok(menuZoom < .54);
        await delay(320);
        assert.equal(await zoom(),menuZoom);
      } finally {
        await fixtureCommand("end-view-wheel");
      }
      await delay(445);
      assert.ok(await menuOpen());
      assert.equal(await zoom(),menuZoom, "releasing Win leaves the menu at the chosen scale");
      await fixtureCommand("capture-workspace",String(app.pid),"overview-menu");
      for (const type of ["keyDown","keyUp"])
        await cdp.send("Input.dispatchKeyEvent",{type,key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
      await wait(async () => !await menuOpen() && await settled("=== 1"), "menu dismissal returns to native scale");
      assert.deepEqual(layout().scene.cards,beforeMax.cards);
      observations.winMenu = { held:menuZoom, returned:await zoom(), contrast:await captureControls(overlay.width) };
      steps.push("Held Win+wheel and right click kept the overview until the window menu closed");
      for (const type of ["mousePressed","mouseMoved","mouseReleased"]) {
        const start = type === "mousePressed";
        await cdp.send("Input.dispatchMouseEvent", {type, x:start ? pan.x : pan.to, y:pan.y+(start ? 0 : 175),
          button:"middle",buttons:type==="mouseReleased"?0:4,clickCount:1});
      }
      await wait(() => layout().scene.view.x > pos().x + pos().width, "editor offscreen to the lower left");
      try {
        await fixtureCommand("view-wheel",String(Math.round(x+width/2)),String(Math.round(y+height/2)),"120");
        await wait(async () => await zoom() < .8, "Win exposes navigation while zoomed out");
        const label = JSON.stringify("前往 " + pos().name);
        const bearing = await wait(() => cdp.evalJson(`(() => {
          const target = [...document.querySelectorAll('.infd-bearing')].find(el => el.ariaLabel === ${label});
          if (!target) return;
          const r = target.getBoundingClientRect(), canvas = target.closest('.infd-canvas').getBoundingClientRect();
          const x = r.x+r.width/2, y = r.y+r.height/2;
          return target.contains(document.elementFromPoint(x,y)) && {
            direction:[x-canvas.x-canvas.width/2,y-canvas.y-canvas.height/2],
            point:[x,y].map(n => String(Math.round(n*devicePixelRatio))) };
        })()`), "offscreen editor navigation is reachable");
        assert.ok(bearing.direction[0]<0 && bearing.direction[1]>10, "diagonal target follows the editor");
        await fixtureCommand("capture-workspace",String(app.pid),"roaming-direction");
        await fixtureCommand("view-select",String(app.pid),...bearing.point);
        await wait(() => settled("=== 1"), "physical click on the direction restores the native zoom");
        observations.navigation=bearing;
      } finally { await fixtureCommand("end-view-wheel"); }
      await wait(() => cdp.evalJson("!document.querySelector('.infd-bearing')"), "navigation closes on release");
      await wait(() => state()[2]===initialFrame.join(","), "directional navigation recenters the original editor");
      assert.deepEqual(layout().scene.cards,beforeMax.cards);
      await captureControls(overlay.width);
      steps.push("Win navigation points diagonally toward an offscreen editor and accepts a real click");
    }
    await api(plugin + "/disable", "POST");
    await wait(() => !helperPid(), "reconnected window released");
    await wait(() => state()[3] === "Minimized", "return to second session's initial minimized state");
    await fixtureCommand("restore");
    await wait(() => state()[2] === source, "fixture restored after disable");
    await libraryRestored();
    steps.push("Title drop, navigation, automatic save and exact instance restoration across workspace sessions");
  } else if (bulk) {
    const { checkBulk } = await import("./infinite-desktop-bulk.mjs");
    await checkBulk({ app, cdp, click, control, fixtureCommand, helperBinary, helperPid, openPicker,
      observations, run, steps, wait, api, plugin, libraryRestored });
  } else if (manyWindows) {
    const { checkCollection } = await import("./infinite-desktop-collection.mjs");
    await checkCollection({ app, cdp, click, control, disposeApplications, fixture, fixtureCommand, helperPid, observations, run, steps, wait });
  } else if (process.argv.includes("--auto")) {
    const { checkArrivals } = await import("./infinite-desktop-arrivals.mjs");
    await checkArrivals({cdp,click,wait,run,app,fixtureCommand,fixtureTitle,enter,observations,steps,libraryFrame,
      disposeApplications,automatic,helperPid});
    if (scale) {
      observations.restoredPixels = libraryFrame();
      assert.deepEqual(observations.restoredPixels, observations.libraryPixels, "exact library frame after re-entry");
      steps.push("Library recovered all four physical edges at simulated scale "+scale);
    }
  } else if (appearance) {
    const pid = await wait(helperPid, "owned helper");
    if (process.env.USERNAME === "WDAGUtilityAccount") {
      const { activateCanvas } = await import("./infinite-desktop-canvas-apps.mjs");
      await activateCanvas(cdp, fixtureCommand, app);
      const host = powershell("(Get-Process -Id ([int]$env:MANGOO_E2E_PID)).MainWindowHandle.ToInt64()", { MANGOO_E2E_PID: String(app.pid) });
      const center = await cdp.evalJson(`(() => {
        const r = document.querySelector(".infd-canvas").getBoundingClientRect();
        const border = (outerWidth - innerWidth) / 2;
        return [(screenX + border + r.left + r.width / 2) * devicePixelRatio,
          (screenY + outerHeight - innerHeight - border + r.top + r.height / 2) * devicePixelRatio];
      })()`);
      await openPicker();
      await wait(async () => {
        await fixtureCommand("outside-picker", String(pid), host, "capture");
        return true;
      }, "owned window picker above the canvas");
      const [l, t, r, b] = fs.readFileSync(path.join(control, "picker-bounds"), "utf8").split(",").map(Number);
      observations.collectorOffset = [(l + r) / 2 - center[0], (t + b) / 2 - center[1]];
      assert.ok(observations.collectorOffset.every(v => Math.abs(v) <= 1), "collector centered on the canvas " + observations.collectorOffset);
      await wait(() => cdp.evalJson("!document.querySelector('.infd-toolbar button[aria-label=收纳窗口]').disabled"),
        "click outside dismisses the collector");
      steps.push("Window picker centered on the actual fullscreen canvas and dismissed by a blank click");
    }
    observations.targetPickers = await appearance.checkTargetPickers({cdp,run,fixture,click,wait,pid});
    const folder = path.join(run,"Target-picker","Workspace folder");
    assert.ok(!ownedExplorer(folder),"the folder tile begins without an open Explorer window");
    await click("[data-tile]","Workspace folder");
    const hwnd = await wait(()=>ownedExplorer(folder),"tile launched its folder");
    explorers.push({folder,hwnd});
    observations.explorer = JSON.parse(explorerInput("ready", {hwnd}, ["-Helper",helperBinary]));
    await wait(()=>cdp.evalJson("!!document.querySelector('[data-window-slot]')"),"folder tile bound its new native window");
    observations.tileLaunch={folder,hwnd};
    await cdp.screenshot(path.join(run,"workspace.png"));
    await api(plugin + "/disable","POST");
    await wait(() => !helperPid(),"all picker resources released");
    await wait(() => cdp.evalJson("!document.querySelector('.infd-workspace')"),"workspace closed");
    await libraryRestored();
    steps.push("Shared library loading, titlebar material, themed pickers and opening a new native Explorer directly from a folder tile");
  } else if (process.argv.includes("--roles")) {
    const { checkRoleWorkflow } = await import("./infinite-desktop-roles.mjs");
    await checkRoleWorkflow({cdp, click, hover, wait, run, app, fixtureCommand, newExplorer, explorerInput, registerFolderCopy, helperPid, helperBinary,
      openPicker, enter, observations, steps});
  } else {
    const { checkCanvasApplications } = await import("./infinite-desktop-canvas-apps.mjs");
    await checkCanvasApplications({cdp,click,wait,run,control,state,initial,app,fixtureCommand,fixtureTitle,newExplorer,explorerInput,
      helperPid,api,plugin,steps,observations,enter,helperBinary,disposeApplications,openPicker,addMenuLabel,revokeDuringDrag:process.argv.includes("--revoke-during-drag")});
  }
  fs.writeFileSync(path.join(run, "result.json"), JSON.stringify({ passed:true, steps, receipt:observations.releaseReceipt, observations, consoleErrors:cdp.consoleErrors }, null, 2));
  console.log("PASS", steps.join("\n"));
} catch (error) {
  if (cdp && app.exitCode === null) {
    await cdp.screenshot(path.join(run, "failure.png")).catch(()=>{});
    const ui = await cdp.evalJson("document.body.innerText.slice(-1500)").catch(()=>null);
    fs.writeFileSync(path.join(run,"failure.json"), JSON.stringify({steps, observations, error:String(error), ui, consoleErrors:cdp.consoleErrors},null,2));
  } else fs.writeFileSync(path.join(run,"failure.json"),JSON.stringify({steps,observations,error:String(error)},null,2));
  throw error;
} finally {
  if (app.exitCode === null) {
    await api(plugin + "/disable","POST").catch(()=>{});
    await wait(async () => {
      const status = await api("/host/workspace-leases/com.mangoo.infinite-desktop");
      return status.pendingCount === 0;
    }, "finish the test profile's own release", 9000).catch(()=>{});
  }
  if (app.exitCode === null && cdp) {
    await Promise.race([cdp.send("Browser.close").catch(()=>{}), delay(1500)]);
    await wait(() => app.exitCode !== null, "close test Electron", 4000).catch(()=>{});
  }
  for (const e of explorers) powershell(explorerWindows + " | Where-Object { $_.HWND -eq [long]$env:MANGOO_E2E_HWND -and $_.Document.Folder.Self.Path -eq $env:MANGOO_E2E_FOLDER } | ForEach-Object { $_.Quit() }", {MANGOO_E2E_HWND:String(e.hwnd),MANGOO_E2E_FOLDER:e.folder});
  for (const dispose of disposeApplications) dispose();
  if (ownedWindow && ownedWindow.exitCode === null) ownedWindow.kill();
  cdp?.close(); if (app.exitCode === null) app.kill();
  fs.closeSync(log);
}
function CSSescape(text) { return text.replaceAll("\\", "\\\\").replaceAll('"', '\\"'); }
