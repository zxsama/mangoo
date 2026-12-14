import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { availableLoopbackPort } from "../../tools/dev/web-dev-url.mjs";
import { connectCdp } from "../../tools/dev/cdp-client.mjs";

async function checkSceneMotion({cdp, click, wait, run, app, pid, fixtureCommand, observations, steps, documents}, sample) {
  const rapid = sample !== "scene";
  const live = sample === "live";
  const hostDrag = live || sample === "title";
  const direction = sample === "upward" ? -1 : 1;
  await fixtureCommand("scene-colors");
  await fixtureCommand("activate-host",String(app.pid));
  if (!live) await click("button","查看全部");
  await wait(()=>cdp.evalJson(`!document.querySelector('[data-zooming]') &&
    document.querySelectorAll('[data-map-slot]').length===2 && document.querySelectorAll('[data-window-slot]').length===2`),"two live previews");
  await click("button","漫游画布");
  await delay(320);
  // Keep the map and the tops of the applications within one short screen read.
  const at = await cdp.evalJson("document.querySelector('.infd-map').getBoundingClientRect().toJSON()");
  for (let i=0; i<=7; i++) {
    const travel = 1-Math.min(1,i/6);
    await cdp.send("Input.dispatchMouseEvent", {
      type:i===0?"mousePressed":i===7?"mouseReleased":"mouseMoved",button:"left",buttons:i===7?0:1,
      x:(at.x-14)*travel+60, y:(at.y-65)*travel+110, modifiers:8, clickCount:1
    });
  }
  await wait(()=>cdp.evalJson("document.querySelector('.infd-minimap').dataset.corner==='top-left'"),"top left map");
  await delay(220);
  if (live) {
    await click("button","漫游画布");
    await delay(420);
  }
  const { probes, ratio } = await cdp.evalJson(`(() => {
    const mark=document.createElement("span");
    mark.id="scene-marker";
    mark.style.cssText="position:absolute;left:45%;top:80px;background:#165bff;width:18px;height:14px;z-index:80";
    document.querySelector(${live ? "'.infd-canvas'" : "'[data-kind=library]'"}).append(mark);
    // Green marks the original, red the split. The two can also share a column.
    const cards=${JSON.stringify(documents)}.map(id=>document.querySelector('[data-card="'+CSS.escape(id)+'"]'));
    const clients=cards.map(card=>card.querySelector('[data-window-slot]'));
    const [a,b]=clients.map(el=>el.getBoundingClientRect());
    const [c,d]=cards.map(card=>card.querySelector('[data-caption-controls]').getBoundingClientRect());
    const [m,n]=clients.map(el=>document.querySelector('[data-map-slot="'+CSS.escape(el.dataset.windowSlot)+'"]').getBoundingClientRect());
    const view=document.querySelector('.infd-map b').getBoundingClientRect();
    const r=mark.getBoundingClientRect();
    const center=r=>r.x+r.width/2;
    const stripX = rect => rect.left + rect.width / 6;
    return { probes:[center(r),r.top-12,center(a),a.top-12,center(b),stripX(c),stripX(d),center(m),center(n),
      view.left+22, view.top-14, b.top-12, c.top+c.height/2, d.top+d.height/2]
      .map(v=>Math.round(v*devicePixelRatio)), ratio: m.width/a.width };
  })()`);
  await delay(120);
  if (direction < 0) for (const i of [1,3,11]) probes[i] -= 48;
  await fixtureCommand("sample-"+sample, String(app.pid), ...probes.map(String), String(pid));
  await delay(100);
  const point = (type,dy) => cdp.send("Input.dispatchMouseEvent", {
    type, button:"left", buttons:type==="mouseReleased"?0:1, x:650, y:314+direction*dy, clickCount:1
  });
  if (hostDrag) {
    const targets = await cdp.evalJson(`(() => {
      const bar = document.querySelector('.infd-toolbar');
      const buttons = [...bar.querySelectorAll('button')].filter(el=>el.offsetWidth && el.offsetHeight);
      return [bar.querySelector('.infd-titlebar-drag'),...buttons].flatMap(el=>{
        const r=el.getBoundingClientRect();
        return [r.x+r.width/2,r.y+r.height/2].map(v=>String(Math.round(v*devicePixelRatio)));
      });
    })()`);
    assert.ok(targets.length > 2, "visible toolbar buttons next to the drag space");
    await fixtureCommand(process.argv.includes("--hold-title") ? "hold-workspace" : "sweep-workspace",String(app.pid),...targets);
  } else await point("mousePressed",0);
  if (!hostDrag && rapid) {
    // Deliver input independently of render acknowledgments, then release immediately.
    const moves=[];
    const pathY=sample==="reversal" ? [8,20,36,52,68,84,98,90,71,60,39,17,4,0,10,21,39,55,46,40] :
      Array.from({length:20},(_,i)=>2*(i+1));
    for (const dy of pathY) {
      moves.push(point("mouseMoved",dy));
      await delay(sample==="reversal" ? 24 : 21);
    }
    await Promise.all(moves);
  } else if (!hostDrag) {
    for (let dy=4;dy<=40;dy+=4) {
      await delay(34);
      await point("mouseMoved",dy);
    }
    await delay(34);
  }
  if (!hostDrag) await point("mouseReleased",40);
  const file=path.join(run,"fixture",sample+".csv");
  const rows=await wait(()=>{
    const data=fs.readFileSync(file,"utf8").trim();
    return data && data.split(/\r?\n/).map(line=>line.split(",").map(Number));
  },"system compositor samples for the workspace");
  await cdp.evalJson("document.querySelector('#scene-marker').remove()");
  await fixtureCommand("capture-workspace",String(app.pid),(rapid ? sample : "pan")+"-with-map");
  const first=rows[0];
  const errors=rows.map(row=>{
    const delta=row[1]-first[1];
    return {
      clients: Math.max(...[2,3].map(i=>Math.abs(row[i]-first[i]-delta))),
      captions: Math.max(...[4,5].map(i=>Math.abs(row[i]-first[i]-delta))),
      strips: row[9]===row[11] && row[10]===row[12] ? Math.abs(row[9]-row[10]-first[9]+first[10]) : 0,
      map: hostDrag ? Math.max(...[6,7,8].map(i=>Math.abs(row[i]-first[i]-delta))) :
        Math.max(Math.abs(row[6]-first[6]), Math.abs(row[7]-first[7]), Math.abs(row[8]-first[8]+delta*ratio))
    };
  });
  const maximum=key=>Math.max(...errors.map(e=>e[key]));
  const motion={samples:rows.length,positions:new Set(rows.map(row=>row[1])).size,ratio,
    placements:new Set(rows.flatMap(row=>[row[9],row[11]])).size,
    clients:maximum("clients"),captions:maximum("captions"),strips:maximum("strips"),map:maximum("map")};
  observations[sample+"Motion"]=motion;
  assert.ok(rows.every(row=>row.slice(1).every(y=>y>0)), "all clients, captions, miniatures and viewport stay visible");
  const distance=rows.at(-1)[1]-first[1];
  if (hostDrag) {
    assert.ok(distance>=32 && distance<=40,"the system drag passed the threshold and settled");
    const peak = rows.findIndex(row=>row[1]-first[1]>=36);
    const turn = rows.findLastIndex(row=>row[1]-first[1]<=16);
    assert.ok(peak>0 && turn>peak,"saw both turns of the title drag");
    assert.ok(rows.slice(turn).every(row=>row[1]<=rows.at(-1)[1]+1),"the host did not jump back on release");
    motion.distance = distance;
    motion.held = process.argv.includes("--hold-title");
  }
  else assert.equal(distance,direction*40,"the entire pan was presented");
  assert.equal(rows.at(-1)[11]-first[9],distance,"native windows reached the target");
  if (sample==="reversal") {
    const turn=rows.findIndex(row=>row[1]-first[1]>=80);
    assert.ok(turn>0 && rows.slice(turn+1).some(row=>row[1]-first[1]<=16),
      "the camera reversed past the minimap's original margin and came back");
  }
  assert.ok(motion.positions>=8 && motion.placements>=8 &&
    maximum("clients")<=1 && maximum("captions")<=1 &&
    maximum("map")<=1 && maximum("strips")<=1, JSON.stringify({sample,...motion}));
  if (!live) await click("button","漫游画布");
  steps.push(sample+": both applications, glass captions, workspace and map tracked the same movement");
}

async function checkDragOutcomes({cdp, wait, run, app, fixtureCommand, observations, steps}) {
  const shell = () => cdp.evalJson("({x:screenX,y:screenY,w:outerWidth,h:outerHeight,work:[screen.availWidth,screen.availHeight]})");
  const frame = () => fs.readFileSync(path.join(run,"fixture","status"),"utf8").split("\n")[2].split(",").map(Number);
  async function drag(which) {
    const point = await cdp.evalJson(`(() => {
      const r = document.querySelector('.infd-titlebar-drag').getBoundingClientRect();
      return [r.x+r.width/2, r.y+r.height/2].map(v=>String(Math.round(v*devicePixelRatio)));
    })()`);
    await fixtureCommand(which+"-workspace",String(app.pid),...point);
    await delay(380);
    return shell();
  }
  const start=await shell(), editor=frame();
  const cancel=await drag("cancel");
  assert.deepEqual(cancel,start,"Escape cancelled a real drag");
  await wait(()=>frame().every((n,i)=>n===editor[i]),"native window back after Escape");
  const busy=await drag("busy");
  const dx=busy.x-start.x;
  assert.ok(dx>=80 && dx<=100 && start.y===busy.y,"the shell moved while the two clients were busy");
  const restored=await wait(()=>{
    const [x,y,w,h]=frame();
    return x===editor[0]+dx && y===editor[1] && w===editor[2] && h===editor[3] && [x,y,w,h];
  },"the busy client caught up at the original size");
  const recovered=await drag("recover");
  assert.ok(recovered.x-busy.x>=80 && recovered.y===busy.y, "the stationary pointer held the drag until recovery");
  const snap=await drag("snap");
  assert.ok(snap.w>=snap.work[0]-1 && snap.h>=snap.work[1]-1,"top edge maximized the workspace");
  observations.dragOutcomes={start,cancel,busy,editor,restored,recovered,snap};
  await fixtureCommand("capture-workspace",String(app.pid),"title-snap");
  steps.push("Escape cancelled, busy clients caught up before release, and top-edge snap maximized the shell");
}

async function checkSceneZoom({cdp,click,wait,run,app,fixtureCommand,observations,steps,documents},handoff=false) {
  await fixtureCommand("scene-colors");
  await fixtureCommand("activate-host",String(app.pid));
  await click("button","查看全部");
  await wait(()=>cdp.evalJson("!document.querySelector('[data-zooming]') && document.querySelectorAll('[data-window-slot]').length===2"),"two visible applications");
  await click("button","漫游画布");
  await delay(350);
  const view = () => cdp.evalJson(`(() => {
    const el=document.querySelector('.infd-canvas');
    const slots=${JSON.stringify(documents)}.map(id=>document.querySelector('[data-card="'+CSS.escape(id)+'"] [data-window-slot]'));
    const canvas=el.getBoundingClientRect();
    return {zoom:+el.dataset.zoom, ratio:devicePixelRatio, width:innerWidth,
      center:[canvas.left+canvas.width/2,canvas.top+canvas.height/2],
      slots:slots.map(s=>s.getBoundingClientRect().toJSON()), sizes:slots.map(s=>[s.offsetWidth,s.offsetHeight])};
  })()`);
  if (handoff) {
    await click(".infd-zoom button:nth-of-type(2)");
    await wait(()=>cdp.evalJson("!!document.querySelector('.infd-canvas[data-zoom=\"1\"]:not([data-zooming])')"),"native zoom");
    const {slots:[a,b],center:[cx,cy]}=await view();
    // Align the shared edge with the return anchor. Measure the whole trip,
    // including the change from native input to thumbnails and back.
    const pan=(type,x,y)=>cdp.send("Input.dispatchMouseEvent",{
      type,button:"left",buttons:type==="mouseReleased"?0:1,clickCount:1,x,y
    });
    await pan("mousePressed",a.left,(a.bottom+b.top)/2);
    await pan("mouseMoved",cx,cy);
    await pan("mouseReleased",cx,cy);
    await click("button","漫游画布");
    await delay(400);
  }
  const before=await view();
  const [a,b]=before.slots;
  assert.ok(Math.abs(a.left-b.left)<1 && a.bottom<b.top,"two applications share one vertical edge");
  if (handoff) {
    observations.handoffStart=before;
    assert.equal(before.zoom,1);
    assert.ok(Math.abs(a.left-before.center[0])<1 && Math.abs((a.bottom+b.top)/2-before.center[1])<1);
  }
  const x=Math.round(a.left), y=Math.round((a.bottom+b.top)/2);
  const band=[x-10,y-62,Math.min(before.width-x+8,Math.max(a.width,b.width)+20),124]
    .map(v=>String(Math.round(v*before.ratio)));
  const reduced=await cdp.evalJson("matchMedia('(prefers-reduced-motion: reduce)').matches");
  if (reduced) await cdp.send("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"no-preference"}]});
  await fixtureCommand("sample-wheel",String(app.pid),...band,...(handoff?["handoff"]:[]));
  const file=path.join(run,"fixture",handoff?"handoff.csv":"wheel.csv");
  const updates=[];
  for(let n=0;n<18 && !fs.existsSync(file);n++) {
    await delay(78);
    updates.push(cdp.send("Input.dispatchMouseEvent",{type:"mouseWheel",deltaX:0,deltaY:19,x,y}));
  }
  await Promise.all(updates);
  const rows=await wait(()=>{
    const csv=fs.readFileSync(file,"utf8").trim();
    return csv && csv.split(/\r?\n/).map(line=>line.split(",").map(Number));
  },"composited wheel samples");
  const ratio=(rows[0][2]-rows[0][1])/(rows[0][4]-rows[0][3]);
  const turn=handoff?rows.findIndex(r=>r[2]===Math.min(...rows.map(line=>line[2]))):rows.length;
  const movement={
    frames:rows.length,positions:new Set(rows.map(r=>r[2])).size,
    missing:rows.filter(r=>r.slice(1).includes(-1)).length,
    drift:Math.max(...rows.flatMap(r=>[1,3].map(i=>Math.abs(r[i]-rows[0][i])))),
    widthError:Math.max(...rows.map(r=>Math.abs((r[2]-r[1])-ratio*(r[4]-r[3])))),
    reversals:rows.slice(1).filter((r,j)=>[2,4].some(i=>(j<turn?1:-1)*(r[i]-rows[j][i])>1)).length
  };
  observations[handoff?"handoffMotion":"wheelMotion"]=movement;
  if (handoff) {
    assert.ok(turn>0 && turn<rows.length-1);
    assert.ok(rows.at(-1).slice(1).every((n,i)=>Math.abs(n-rows[0][i+1])<=1),"return to live window locations");
  }
  assert.ok(movement.positions>=10 && !movement.missing && !movement.reversals &&
    movement.drift<=1 && movement.widthError<=3,JSON.stringify(movement));
  await wait(()=>cdp.evalJson("!!document.querySelector('.infd-canvas[data-zoom=\"1\"]:not([data-zooming])')"),"wheel settles at native size");
  assert.deepEqual((await view()).sizes,before.sizes,"zoom preserved both application viewports");
  if (reduced) await cdp.send("Emulation.setEmulatedMedia",{features:[]});
  if (!handoff) await click("button","漫游画布");
  steps.push((handoff?"Native handover: ":"")+"Wheel zoom kept the common edge fixed, scaled both application surfaces and restored their original sizes");
}

async function checkFiles(cdp, click, wait, run, layout, steps) {
  const files = ["spline.png","lighting.webm"].map(name=>path.join(run,name));
  execFileSync("ffmpeg",["-hide_banner","-loglevel","error","-f","lavfi","-i","testsrc2=size=480x270:rate=24:duration=3",
    "-frames:v","1",files[0],"-c:v","libvpx","-deadline","realtime",files[1]], {windowsHide:true});
  const payload = {data:{files,items:[],dragOperationsMask:1},x:738,y:414};
  for (const type of ["dragEnter","dragOver","drop"]) await cdp.send("Input.dispatchDragEvent",{type,...payload});
  const ready = () => cdp.evalJson(`document.querySelector(".infd-media-content img")?.naturalWidth===480 &&
    document.querySelector(".infd-media-content video")?.videoWidth===480`);
  await wait(ready,"dropped image and video decoded by the current session");
  const rows = await wait(()=>{
    const rows = layout().scene.cards.filter(c=>c.kind==="media");
    return rows.length===2 && rows;
  },"dropped media in persistent layout");
  assert(rows.every(c=>c.media.localId && c.media.width===480 && c.media.height===270));
  assert(!JSON.stringify(rows).includes("mangoo-canvas:") && !JSON.stringify(rows).includes(path.basename(run)));
  assert(await cdp.evalJson(`[...document.querySelectorAll("[data-kind=media]")].every(c=>
    !c.querySelector("header") && getComputedStyle(c).borderTopWidth==="0px")`));
  await click(".infd-media-play");
  await wait(()=>cdp.evalJson("document.querySelector('.infd-media-content video')?.currentTime > .08"),"local playback");
  await cdp.evalJson(`(()=>{const v=document.querySelector(".infd-media-content video");v.pause();v.currentTime=1.2;return true;})()`);
  await wait(()=>cdp.evalJson(`(()=>{const v=document.querySelector(".infd-media-content video");return !v.seeking &&
    v.readyState>=2 && Math.abs(v.currentTime-1.2)<.1})()`),"local video seeking");
  await cdp.screenshot(path.join(run,"media-dropped.png"));
  steps.push("Real file drag decoded PNG and WebM, seek and saved reference IDs");
  return ready;
}

export async function checkArrivals({cdp, click, wait, run, app, fixtureCommand, fixtureTitle, enter, observations, steps, libraryFrame,
  disposeApplications,automatic,helperPid}) {
  assert.equal(process.env.USERNAME,"WDAGUtilityAccount","requires isolated desktop");
  const layout = () => JSON.parse(fs.readFileSync(path.join(run,"electron","com.mangoo.infinite-desktop","layout.json"),"utf8"));
  const cards = () => layout().scene.cards.filter(c=>c.kind==="window");
  const owner = await wait(()=>cards().find(c=>c.automatic && c.sourceTitle===fixtureTitle),"new editor automatically enrolled");
  const live = () => cdp.evalJson("document.querySelectorAll('[data-window-slot]').length===1 && !document.querySelector('[data-zooming]')");
  await wait(live,"auto editor settled");
  const pid = await wait(helperPid,"automatic session helper");
  await wait(async()=>{await fixtureCommand("capture-hosted-editor",String(app.pid),"134");return true;},"interactive automatic window");
  await fixtureCommand("caption-control",String(pid),"1");
  await wait(()=>cdp.evalJson("!!document.querySelector('[data-hosted][data-maximized]')"),"glass maximize");
  await delay(300);
  await fixtureCommand("caption-control",String(pid),"1");
  await wait(()=>cdp.evalJson("!document.querySelector('[data-maximized]')"),"glass restore");
  await delay(350);
  await fixtureCommand("open-dialog-button");
  const child = await wait(()=>cards().find(c=>c.sourceTitle===fixtureTitle+" dialog"),"automatic modal");
  assert(child.automatic);
  assert.equal(cards().length,2);
  await delay(500);
  await fixtureCommand("modal-input","432");
  await wait(()=>fs.readFileSync(path.join(run,"fixture","modal-input"),"utf8").includes("432"),"edit automatically placed modal");
  await fixtureCommand("end-dialog");
  await wait(()=>cards().length===1 && cards()[0].id===owner.id,"dialog cleanup without changing parent");
  await fixtureCommand("split-document");
  const split = await wait(()=>cards().find(c=>c.sourceTitle===fixtureTitle+" split"),"independent document from same app");
  assert.notEqual(split.instanceKey,owner.instanceKey);
  const fullscreen = process.argv.includes("--fullscreen-motion");
  if (fullscreen) {
    await click("button","全屏画布");
    await wait(()=>cdp.evalJson(`!!document.querySelector(".infd-toolbar[data-fullscreen]") &&
      Math.abs(innerWidth-screen.width)<=1 && Math.abs(innerHeight-screen.height)<=1`),"fullscreen canvas");
    await delay(500);
    observations.largeHost=await cdp.evalJson(`({size:[innerWidth,innerHeight],ratio:devicePixelRatio,
      screen:[screen.width,screen.height],origin:[screenX,screenY]})`);
  }
  const scene={cdp,click,wait,run,app,pid,fixtureCommand,observations,steps,documents:[owner.id,split.id]};
  if (process.argv.includes("--scene-zoom")) await checkSceneZoom(scene);
  const liveTitle=process.argv.includes("--live-title");
  if (liveTitle || process.argv.includes("--live-zoom")) await checkSceneZoom(scene,true);
  if (liveTitle) {
    await checkSceneMotion(scene,"live");
    await checkDragOutcomes(scene);
  }
  if (process.argv.includes("--title-motion")) {
    const edge=process.argv.includes("--edge-left") ? "left" : process.argv.includes("--edge-bottom") ? "bottom" : null;
    if (edge) {
      await fixtureCommand("edge-workspace",String(app.pid),edge);
      await delay(310);
      observations.titleStart={edge,...await cdp.evalJson("({x:screenX,y:screenY,width:outerWidth,height:outerHeight})")};
    }
    const before = libraryFrame();
    await checkSceneMotion(scene,"title");
    const after = libraryFrame();
    observations.dragPixels = {before, after};
    assert.deepEqual(after.slice(2), before.slice(2), "title drag kept the physical width and height");
  }
  if (process.argv.includes("--scene-motion")) {
    for (const sample of ["scene","rapid","upward","reversal"]) await checkSceneMotion(scene,sample);
  }
  if (fullscreen) {
    await click("button","退出全屏");
    await wait(()=>cdp.evalJson("!document.querySelector('.infd-toolbar[data-fullscreen]')"),"exit fullscreen");
    await delay(450);
  }
  await fixtureCommand("close-document");
  await wait(()=>cards().length===1,"closed split removed");
  assert.deepEqual(cards()[0],owner);
  steps.push("Auto editor, floating native maximize and restore, modal input, independent split and cleanup");

  const chrome = process.env.MANGOO_ROLE_BROWSER || "C:\\ChromeInstall\\chrome.exe";
  const port = await availableLoopbackPort(0);
  const pages = ["Materials board","Independent review"].map(title=>{
    const file = path.join(run,title+".html");
    fs.writeFileSync(file,'<!doctype html><title>'+title+'</title><style>body{font:24px Segoe UI;background:#275370;color:white;margin:40px}</style>'+title);
    return pathToFileURL(file).href;
  });
  const childProcess = spawn(chrome,["--no-first-run","--no-default-browser-check","--disable-background-networking",
    "--user-data-dir="+path.join(run,"browser-profile"),"--remote-debugging-port="+port,"--window-size=850,610",pages[0]],{stdio:"ignore"});
  disposeApplications.push(()=>{ if(childProcess.exitCode===null) childProcess.kill(); });
  const target = await wait(async()=>(await (await fetch("http://127.0.0.1:"+port+"/json")).json()).find(p=>p.url===pages[0]),"real Chrome");
  const browser = connectCdp(target.webSocketDebuggerUrl);
  await browser.ready;
  try {
    const browserCards=()=>cards().filter(c=>c.app?.toLowerCase()==="chrome");
    await wait(()=>browserCards().length===1,"real Chrome automatically enrolled");
    const first = browserCards()[0];
    const second = await browser.send("Target.createTarget",{url:pages[1],newWindow:true,width:760,height:560});
    await wait(()=>browserCards().length===2,"separate Chrome window");
    assert.notEqual(browserCards()[0].instanceKey,browserCards()[1].instanceKey);
    observations.autoWindows=cards().map(({name,width,height})=>({name,width,height}));
    await browser.send("Target.closeTarget",{targetId:second.targetId});
    await wait(()=>browserCards().length===1 && browserCards()[0].id===first.id,"closing one Chrome leaves the first intact");
    steps.push("Two native Chrome top-level windows in one browser session received distinct cards");
  } finally {
    await Promise.race([browser.send("Browser.close").catch(()=>{}),delay(1500)]);
    browser.close();
  }
  await wait(()=>cards().length===1,"browser closed");
  await click(automatic);
  await wait(()=>layout().autoCollect===false,"saved auto collection preference");
  await fixtureCommand("split-document");
  await delay(1100);
  assert.equal(cards().length,1);
  await fixtureCommand("close-document");
  await cdp.send("Page.bringToFront");
  const filesReady = await checkFiles(cdp,click,wait,run,layout,steps);
  await click(".shell-library-switcher-button");
  await click(".library-switcher-main");
  await wait(()=>!helperPid(),"return from automatic session");
  await enter();
  assert(await cdp.evalJson("document.querySelector('"+automatic+"')?.getAttribute('aria-pressed')==='false'"));
  await wait(filesReady,"media resolves under new session URL");
  assert(await cdp.evalJson("document.querySelector('.infd-media-content video').paused"));
  await wait(async()=>cards().length===1 && cards()[0].id===owner.id && await live(),
    "source editor rejoined with a live slot and no duplicate");
  steps.push("Paused collection, restored local media without autoplay and retained the original application");
}
