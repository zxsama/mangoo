// Run with Node from the repository root. The same file is the Electron main entry.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

const script = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(script), "../../..");
const fixture = `
import React from "react";
import { createRoot } from "react-dom/client";
import { OverlayProvider, LiquidGlassLayer } from "@mangoo/web/plugin-host";
import { DesktopStore, InfiniteDesktopWorkspace } from "@mangoo/plugin-infinite-desktop/web";
import "WORKSPACE/styles.css";
import "WORKSPACE/design/overlays/overlay.css";
const cards = Array.from({length:1000},(_,i)=>({id:"card-"+i,kind:"window",name:"窗口 "+i,app:"sample",
  x:28+(i%40)*500, y:30+Math.floor(i/40)*360, width:416,height:284,pinned:false}));
const doc = { version:1, active:null,snapshots:[],scene:{view:{x:0,y:0,zoom:1},cards} };
window.bench={writes:0,read:0,lastX:0,previewCalls:0,react:React.version};
const bridge={readLayout:async()=>{window.bench.read++;return doc;},
  saveLayout:async doc=>{window.bench.writes++;window.bench.lastX=doc.scene.view.x;},
  previewWindow:async()=>{window.bench.previewCalls++;return null;}};
const store = new DesktopStore(bridge);
window.readView = () => {
  const {viewX,viewY,zoom} = document.querySelector('.infd-canvas').dataset;
  return {x:+viewX,y:+viewY,zoom:+zoom};
};
function BenchmarkWorkspace() {
  const [titlebarTarget, setTitlebarTarget] = React.useState(null);
  return <div className="app-shell" style={{height:"100%",gridTemplateAreas:"none",gridTemplateColumns:"minmax(0,1fr)",gridTemplateRows:"var(--shell-titlebar-height) minmax(0,1fr)"}}>
    <header className="shell-titlebar"><div className="shell-titlebar-center" ref={setTitlebarTarget}/></header>
    <InfiniteDesktopWorkspace store={store} titlebarTarget={titlebarTarget}/>
  </div>;
}
createRoot(document.getElementById("root")).render(<OverlayProvider><LiquidGlassLayer><BenchmarkWorkspace/></LiquidGlassLayer></OverlayProvider>);
`;
async function rendererRun() {
  console.log("Preparing renderer");
  const { app, BrowserWindow } = await import("electron");
  const url = process.argv.at(-1),
    dir = process.env.MANGOO_CANVAS_BENCH_DIR;
  app.setPath("userData", path.join(dir, "profile"));
  app.commandLine.appendSwitch("force-device-scale-factor", "1");
  await app.whenReady();
  const win = new BrowserWindow({
    width: 1920,
    height: 1080,
    frame: false,
    useContentSize: true,
    show: false,
    webPreferences: { offscreen: true, backgroundThrottling: false }
  });
  const wc = win.webContents,
    evaluate = (source) => wc.executeJavaScript(source);
  console.log("Created benchmark window");
  wc.setFrameRate(60);
  const metrics = async () =>
    Object.fromEntries((await wc.debugger.sendCommand("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
  const diff = (before, after) => ({
    wallMs: Math.round((after.Timestamp - before.Timestamp) * 1000),
    rendererTaskMs: +((after.TaskDuration - before.TaskDuration) * 1000).toFixed(2),
    styleMs: +((after.RecalcStyleDuration - before.RecalcStyleDuration) * 1000).toFixed(2),
    layoutMs: +((after.LayoutDuration - before.LayoutDuration) * 1000).toFixed(2),
    jsHeapMiB: +(after.JSHeapUsedSize / 1048576).toFixed(2)
  });
  try {
    console.log("Loading benchmark bundle");
    await win.loadURL(url);
    wc.debugger.attach();
    await wc.debugger.sendCommand("Performance.enable");
    for (let i = 0; i < 150 && !(await evaluate("document.querySelectorAll('[data-card]').length>=12")); i++) await delay(100);
    const baseline = await evaluate(
      "({ ...window.bench, viewport:[innerWidth,innerHeight], visible:document.querySelectorAll('[data-card]').length, dpr:devicePixelRatio })"
    );
    if (baseline.visible !== 12) throw new Error("Expected 12 initial card nodes, found " + baseline.visible);
    console.log("Measuring idle canvas");
    await delay(1000);
    const before = await metrics();
    await delay(5000);
    const idle = await metrics();
    const idleState = await evaluate("({...window.bench,visible:document.querySelectorAll('[data-card]').length})");
    console.log("Measuring 30 s of pan");
    const pan = await evaluate(`new Promise(resolve=>{
      const canvas=document.querySelector('.infd-canvas'), durations=[], dispatch=[], sizes=[];
      let last, start;
      function draw(now) {
        if(start===undefined)start=now;
        if(last!==undefined) {
          const dt=now-last;durations.push(dt);const before=performance.now();
          canvas.dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,deltaX:dt*.35,clientX:900,clientY:500}));
          dispatch.push(performance.now()-before);
        }
        if(durations.length%30===0)sizes.push(canvas.querySelectorAll('[data-card]').length);
        if(now-start>=30000) {
          const description=values=>{const sorted=[...values].sort((a,b)=>a-b);const pct=n=>+sorted[Math.ceil(sorted.length*n)-1].toFixed(2);
            return {median:pct(.5),p95:pct(.95),p99:pct(.99),max:pct(1)};};
          resolve({wallMs:Math.round(now-start), frames:durations.length, frameMs:description(durations), dispatchMs:description(dispatch),
            above20ms:durations.filter(v=>v>20).length, cardNodesRange:[Math.min(...sizes),Math.max(...sizes)]});return;
        }
        last=now; requestAnimationFrame(draw);
      }
      requestAnimationFrame(draw);
    })`);
    const after = await metrics();
    await delay(300);
    const final = await evaluate("({...window.bench,visible:document.querySelectorAll('[data-card]').length})");
    if (final.lastX < 10000 || pan.cardNodesRange[1] > 24) throw Error("Camera or viewport culling did not advance as expected");
    const aligned = await evaluate(`(() => {
      const canvas = document.querySelector('.infd-canvas').getBoundingClientRect();
      return [...document.querySelectorAll('[data-card]')].every(card => {
        const index = Number(card.dataset.card.slice(5));
        const expected = 28 + (index % 40) * 500 - window.bench.lastX;
        return Math.abs(card.getBoundingClientRect().left - canvas.left - expected) < 0.1;
      });
    })()`);
    if (!aligned) throw Error("Visible card geometry drifted after panning across a world origin");
    const ctrlMoved = await evaluate(`new Promise(resolve => {
      const canvas = document.querySelector('.infd-canvas');
      const start = window.readView();
      canvas.dispatchEvent(new WheelEvent('wheel', {bubbles:true, cancelable:true, ctrlKey:true,
        deltaY:120, clientX:900, clientY:500}));
      let checks = 0;
      function inspect() {
        const view = window.readView();
        if (canvas.hasAttribute('data-zooming') || view.x !== start.x || view.y !== start.y || view.zoom !== start.zoom)
          return resolve(true);
        if (++checks === 12) return resolve(false);
        requestAnimationFrame(inspect);
      }
      requestAnimationFrame(inspect);
    })`);
    if (ctrlMoved) throw Error("Ctrl+wheel must leave the canvas camera unchanged");
    console.log("Measuring repeated anchored Win+wheel zoom");
    const zoom = await evaluate(`new Promise(resolve => {
      const canvas = document.querySelector('.infd-canvas');
      const bounds = canvas.getBoundingClientRect();
      const x = Math.round(bounds.width * 0.65), y = Math.round(bounds.height * 0.45);
      const center = v => [v.x + x / v.zoom, v.y + y / v.zoom];
      const start = center(window.readView());
      const samples = [];
      window.dispatchEvent(new KeyboardEvent('keydown',{key:'Meta',code:'MetaLeft',metaKey:true}));
      let previous, maxDrift = 0, minScale = 1, maxNodes = 0;
      function draw(now) {
        if (previous !== undefined) samples.push(now - previous);
        previous = now;
        const v = window.readView(), anchor = center(v);
        maxDrift = Math.max(maxDrift, Math.hypot(anchor[0]-start[0], anchor[1]-start[1]));
        minScale = Math.min(minScale, v.zoom);
        maxNodes = Math.max(maxNodes, canvas.querySelectorAll('[data-card]').length);
        if (samples.length === 360) {
          const directions = Array.from(canvas.querySelectorAll('[data-bearing]'), b => b.title);
          const panels = canvas.querySelectorAll('[data-bearing-surface]').length;
          const visible = Array.from(canvas.querySelectorAll('[data-card]'), c => c.getAttribute('aria-label'));
          const reachable = new Set([...visible, ...directions]).size;
          window.dispatchEvent(new KeyboardEvent('keyup',{key:'Meta',code:'MetaLeft'}));
          samples.sort((a,b) => a-b);
          const pct = q => +samples[Math.ceil(samples.length*q)-1].toFixed(2);
          resolve({directions:directions.length, distinct:new Set(directions).size, reachable, panels,
            frames:samples.length,frameMs:{median:pct(.5),p95:pct(.95),p99:pct(.99),max:pct(1)},
            above20ms:samples.filter(v=>v>20).length,maxDrift,minScale,maxNodes,lastFrame:v.zoom});
          return;
        }
        canvas.dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,metaKey:true,
          deltaY:samples.length % 60 < 30 ? 10 : -10,clientX:bounds.left+x,clientY:bounds.top+y}));
        requestAnimationFrame(draw);
      }
      requestAnimationFrame(draw);
    })`);
    await delay(600);
    const settled = await evaluate("({view:window.readView(), active:!!document.querySelector('.infd-canvas[data-zooming]'), markers:[...document.querySelectorAll('[data-map-kind]')].reduce((n,p)=>n + p.getAttribute('d').split('M').length-1,0)})");
    zoom.ctrlMoved = ctrlMoved;
    zoom.finalScale = settled.view.zoom;
    zoom.mapMarkers = settled.markers;
    zoom.writes = (await evaluate("window.bench.writes")) - final.writes;
    if (zoom.reachable !== 1000 || zoom.distinct !== zoom.directions || !zoom.panels) {
      throw Error("Missing offscreen destinations during zoom: " + JSON.stringify(zoom));
    }
    if (settled.active || zoom.mapMarkers !== 1000 || zoom.minScale > 0.56 || Math.abs(zoom.finalScale - 1) > 1e-6 || zoom.maxDrift > 0.01) {
      throw Error("Repeated wheel zoom lost the point under the cursor: " + JSON.stringify(zoom));
    }
    const { gpuDevice } = await app.getGPUInfo("basic");
    const result = {
      time: new Date().toISOString(),
      environment: {
        os: os.type() + " " + os.release(),
        cpu: os.cpus()[0].model,
        memoryGiB: Math.round(os.totalmem() / 2 ** 30),
        gpu: gpuDevice.map((d) => ({ vendor: d.vendorString, device: d.deviceString, vendorId: d.vendorId, deviceId: d.deviceId })),
        electron: process.versions.electron,
        chromium: process.versions.chrome,
        react: final.react
      },
      baseline,
      idle: { ...diff(before, idle), state: idleState },
      pan: { ...pan, mainThread: diff(idle, after) },
      zoom,
      final
    };
    const file = path.join(dir, "result.json");
    await fs.writeFile(file, JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
    console.log(file);
    app.exit(0);
  } catch (e) {
    console.error(e);
    app.exit(1);
  }
}
async function run() {
  const { build, preview } = await import("vite");
  const { default: electron } = await import("electron");
  const dir = path.join(root, ".tmp", "infinite-desktop-canvas-bench", String(Date.now()));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "index.html"),
    '<!DOCTYPE html><meta charset="utf-8"><style>html,body,#root{width:100%;height:100%;margin:0}</style><div id="root"></div><script type="module" src="./entry.tsx"></script>'
  );
  await fs.writeFile(
    path.join(dir, "entry.tsx"),
    fixture.replaceAll("WORKSPACE", path.join(root, "apps/web/src").replaceAll(path.sep, "/"))
  );
  const config = {
    root: dir,
    configFile: false,
    logLevel: "error",
    publicDir: false,
    esbuild: { jsx: "automatic" },
    build: { reportCompressedSize: false }
  };
  console.log("Building canvas fixture");
  await build(config);
  console.log("Starting local fixture");
  const server = await preview({ ...config, preview: { host: "127.0.0.1", port: 0 } });
  try {
    const main = path.join(dir, "start.cjs");
    await fs.mkdir(path.join(dir, "profile"), { recursive: true });
    await fs.writeFile(
      main,
      "const {app}=require('electron');app.setPath('userData',require('path').join(__dirname,'profile'));app.whenReady().then(()=>import(" +
        JSON.stringify(import.meta.url) +
        ")).catch(e=>{console.error(e);process.exit(1)});"
    );
    console.log("Opening offscreen Electron at " + server.resolvedUrls.local[0]);
    const child = spawn(electron, [main, server.resolvedUrls.local[0]], {
      windowsHide: true,
      stdio: "inherit",
      env: { ...process.env, MANGOO_CANVAS_BENCH_DIR: dir }
    });
    const [code, signal] = await once(child, "exit");
    if (code !== 0) console.error("Electron exit", code, signal);
    process.exitCode = code ?? 1;
  } finally {
    await server.close();
  }
}
if (process.versions.electron)
  void rendererRun().catch((error) => {
    console.error(error);
    process.exit(1);
  });
else await run();
