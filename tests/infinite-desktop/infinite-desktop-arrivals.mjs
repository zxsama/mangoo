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
  if (live) await delay(420);
  const { probes, ratio } = await cdp.evalJson(`(() => {
    const mark=document.createElement("span");
    mark.id="scene-marker";
    // Expose a stale top edge after a short downward pan. Leave room for
    // the upward pass to clear the toolbar at the end of its travel.
    mark.style.cssText="position:absolute;left:45%;top:${live || direction < 0 ? 80 : 8}px;background:#165bff;width:18px;height:14px;z-index:80";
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
  // Wait for the reference pixel to be painted even when software
  // compositing takes longer than the setup interval.
  await cdp.evalJson("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))");
  await delay(120);
  if (direction < 0) for (const i of [1,3,11]) probes[i] -= 48;
  await fixtureCommand("sample-"+sample, String(app.pid), ...probes.map(String), String(pid));
  await delay(100);
  const point = (type,dy) => cdp.send("Input.dispatchMouseEvent", {
    type, button:"middle", buttons:type==="mouseReleased"?0:4, x:650, y:314+direction*dy, clickCount:1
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
  assert.ok(await cdp.evalJson("!document.querySelector('.infd-canvas[data-roaming]')"),"no lingering hand mode");
  steps.push(sample+": both applications, glass captions, workspace and map tracked the same movement");
}

async function checkDragOutcomes({cdp, wait, run, app, fixtureCommand, libraryFrame, observations, steps}) {
  const shell = async () => ({
    ...await cdp.evalJson("({x:screenX,y:screenY,w:outerWidth,h:outerHeight,work:[screen.availWidth,screen.availHeight]})"),
    physical:libraryFrame(),
  });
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
  const dx=busy.physical[0]-start.physical[0];
  assert.ok(dx>=80 && dx<=100 && start.physical[1]===busy.physical[1],"the shell moved while the two clients were busy");
  const restored=await wait(()=>{
    const [x,y,w,h]=frame();
    return x===editor[0]+dx && y===editor[1] && w===editor[2] && h===editor[3] && [x,y,w,h];
  },"the busy client caught up at the original size");
  const recovered=await drag("recover");
  assert.ok(recovered.physical[0]-busy.physical[0]>=80 && recovered.physical[1]===busy.physical[1], "the stationary pointer held the drag until recovery");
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
      type,button:"middle",buttons:type==="mouseReleased"?0:4,clickCount:1,x,y
    });
    await pan("mousePressed",a.left,(a.bottom+b.top)/2);
    await pan("mouseMoved",cx,cy);
    await pan("mouseReleased",cx,cy);
    if (process.argv.includes("--slow-placement")) {
      await delay(220);
      await fixtureCommand("slow-placement");
    }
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
  const x=a.left, y=(a.bottom+b.top)/2;
  const band=[x-10,y-62,Math.min(before.width-x+8,Math.max(a.width,b.width)+20),124]
    .map(v=>String(Math.round(v*before.ratio)));
  const reduced=await cdp.evalJson("matchMedia('(prefers-reduced-motion: reduce)').matches");
  if (reduced) await cdp.send("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"no-preference"}]});
  await fixtureCommand("sample-wheel",String(app.pid),...band,
    ...[x,y].map(v=>String(Math.round(v*before.ratio))),
    ...(handoff?["handoff",process.argv.includes("--quick-wheel")?"immediate":"normal"]:[]));
  const file=path.join(run,"fixture",handoff?"handoff.csv":"wheel.csv");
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
    movement.releaseMs=Number(fs.readFileSync(path.join(run,"fixture","handoff-release"),"utf8"));
    assert.ok(movement.releaseMs>0 && rows.at(-1)[0]-movement.releaseMs>=1000,"sampled the full return after releasing Win");
    assert.ok(turn>0 && turn<rows.length-1);
    assert.ok(rows.at(-1).slice(1).every((n,i)=>Math.abs(n-rows[0][i+1])<=1),"return to live window locations");
  }
  assert.ok(movement.positions>=10 && !movement.missing && !movement.reversals &&
    movement.drift<=1 && movement.widthError<=3,JSON.stringify(movement));
  await wait(()=>cdp.evalJson("!!document.querySelector('.infd-canvas[data-zoom=\"1\"]:not([data-zooming])')"),"wheel settles at native size");
  const after=await view();
  assert.deepEqual(after.sizes,before.sizes,"zoom preserved both application viewports");
  if (!handoff) assert.ok(after.slots.some(r=>Math.abs(r.left+r.width/2-after.center[0])<=1 &&
    Math.abs(r.top+r.height/2-after.center[1])<=1),"release centers one of the two adjacent windows");
  if (reduced) await cdp.send("Emulation.setEmulatedMedia",{features:[]});
  assert.ok(await cdp.evalJson("!document.querySelector('.infd-canvas[data-roaming]')"),"wheel returns to direct input");
  if (!observations[handoff?"zoomRounds":"overviewRounds"]?.length)
    steps.push((handoff?"Native handover: ":"")+"Wheel zoom kept the common edge fixed, scaled both application surfaces and restored their original sizes");
}

async function checkWidgetPan({app, cdp, click, wait, run, fixtureCommand, observations, steps}) {
  await fixtureCommand("widget-colors");
  await click("button","漫游画布");
  const probes = await cdp.evalJson(`(() => {
    const widgets = [document.querySelector('[data-kind=library]'),document.querySelector('[data-kind=launcher]'),
      ...document.querySelectorAll('[data-kind=window]:not([data-hosted])')];
    const markers = widgets.map(el => {
      const mark = document.createElement("span");
      mark.className = "widget-probe";
      mark.style.cssText = "position:absolute;left:40%;top:62px;background:#165bff;width:18px;height:14px;z-index:80;pointer-events:none";
      el.append(mark);
      return mark;
    });
    return [document.querySelector('[data-window-slot]'),...markers].flatMap(el => {
      const box = el.getBoundingClientRect();
      return [box.x+box.width/2,box.y].map(point=>Math.round(point*devicePixelRatio));
    });
  })()`);
  assert.equal(probes.length,10,"one editor, a library, a launcher and two waiting windows");
  await delay(260);
  await fixtureCommand("sample-widgets",String(app.pid),...probes.map(String));
  await delay(130);
  const point = (type,y) => cdp.send("Input.dispatchMouseEvent", {
    type,button:"middle",buttons:type==="mouseReleased"?0:4,x:540,y:350+y,clickCount:1
  });
  await point("mousePressed",0);
  for (const dy of [6,12,19,24,30,36,42,47,52,58,64,60,54,48,42,36,30,24,18,12,6,0]) {
    await point("mouseMoved",dy);
    await delay(25);
  }
  await point("mouseReleased",0);
  await fixtureCommand("end-widgets");
  const file = path.join(run,"fixture","widgets.csv");
  const rows = await wait(() => {
    if (!fs.existsSync(file)) return;
    const data = fs.readFileSync(file,"utf8").trim();
    if (data) return data.split(/\r?\n/).map(row=>row.split(",").map(Number));
  },"widget motion frames");
  await cdp.evalJson("document.querySelectorAll('.widget-probe').forEach(el=>el.remove())");
  assert.ok(await cdp.evalJson("!document.querySelector('.infd-canvas[data-roaming]')"),"bearings leave direct input enabled");
  await click("button","漫游画布");
  assert.ok(rows.every(row=>row.length===5 && row.every(y=>y>0)),"all five surfaces stay visible");
  const first=rows[0];
  const errors=first.slice(1).map((start,i)=>Math.max(...rows.map(row=>Math.abs(row[i+1]-start-row[0]+first[0]))));
  const motion=observations.widgetPan={frames:rows.length,positions:new Set(rows.map(r=>r[0])).size,
    library:errors[0],launcher:errors[1],waiting:errors.slice(2)};
  const tones=fs.readFileSync(path.join(run,"fixture","widget-tones.csv"),"utf8").trim().split(/\r?\n/).map(row=>row.split(",").map(Number));
  assert.equal(tones.length,rows.length);
  motion.brightnessChange=Math.max(...tones.flatMap(row=>row.map((value,i)=>Math.abs(value-tones[0][i]))));
  assert.ok(motion.brightnessChange<10, "widget chrome stayed at its initial brightness: "+JSON.stringify(motion));
  assert.ok(motion.positions>=8 && Math.max(...errors)<=1,JSON.stringify(motion));
  assert.deepEqual(rows.at(-1),first,"all surfaces returned to their original positions");
  steps.push("A library, launcher and both closed group members tracked the native editor through a pan and reversal");
}

async function checkWindowGroup({app, cdp, click, wait, run, cards, fixtureCommand, disposeApplications, observations, steps}) {
  const exe=path.join(run,"workpad.exe");
  fs.copyFileSync(path.join(run,"fixture.exe"),exe,fs.constants.COPYFILE_EXCL);
  const members = () => cards().filter(c=>c.app?.toLowerCase()==="workpad");
  const slots = () => members().map(({ id,bundle,bundleColor,x,y,width,height })=>({id,bundle,bundleColor,x,y,width,height}));
  const settled = () => cdp.evalJson("!document.querySelector('[data-navigating],[data-zooming]')");
  async function capture(name, prompt = false) {
    await wait(settled, "settled group view");
    await wait(async () => await cdp.evalJson("!!document.querySelector('#infd-close-group-title')") === prompt,
      "group prompt visibility");
    await cdp.send("Runtime.evaluate", { awaitPromise: true, expression: `(async () => {
      const tick = () => new Promise(resolve => requestAnimationFrame(resolve));
      await tick();
      const opening = document.getAnimations().filter(a => a.effect?.getComputedTiming().endTime < 600);
      await Promise.allSettled(opening.map(a => a.finished));
      await tick();
      await tick();
    })()` });
    await fixtureCommand("capture-workspace",String(app.pid),name);
  }
  for (let i=0;i<2;i++) {
    const child = spawn(exe, [], {stdio:"ignore"});
    disposeApplications.push(()=>{ if(child.exitCode===null) child.kill(); });
    await wait(()=>members().length===i+1,"collect independent editors");
  }
  await fixtureCommand("activate-host",String(app.pid));
  await click("button","查看全部");
  await wait(settled,"overview after collection");
  for (const [i,{id}] of members().entries()) await click('[data-card="'+id+'"] .infd-window-grip',null,i ? 2 : 0);
  for(const type of ["keyDown","keyUp"]) await cdp.send("Input.dispatchKeyEvent",
    {type,key:"G",code:"KeyG",windowsVirtualKeyCode:71,modifiers:8});
  await wait(()=>members().length===2 && members().every(c=>c.bundle && c.target?.id),"group launch targets saved");
  assert.ok(await cdp.evalJson(`!!document.querySelector('.infd-bundle[data-active=true]') &&
    !document.querySelector('[data-bundle][data-selected=true]')`),"Shift+G selects the group frame only");
  const menu = async label => {
    await click(".infd-bundle-bar button");
    await click("button",label);
  };
  await menu("组颜色");
  await click("button","薄荷");
  await wait(()=>members().every(c=>c.bundleColor==="#44b999"),"apply the group tint");
  await menu("对齐组内窗口");
  await click("button","横向排齐");
  await wait(()=>members()[0].y===members()[1].y,"align the two applications");
  await click("button","查看全部");
  await wait(settled,"fit both group members");
  const before=slots();
  assert.equal(before[0].bundle,before[1].bundle);
  const first=before.toSorted((a,b)=>a.x-b.x);
  assert.ok(first[0].x+first[0].width<=first[1].x);
  await capture("group-before");
  const {start, end}=await cdp.evalJson(`(() => {
    const target=document.querySelector('[data-bundle] [data-window-slot]').getBoundingClientRect();
    const area=document.querySelector('.infd-canvas').getBoundingClientRect();
    const end={x:target.left+target.width*.6,y:target.top+target.height*.6};
    for(let y=area.top+16;y<area.bottom-12;y+=32) for(let x=area.left+16;x<area.right-12;x+=32) {
      if(Math.abs(end.x-x)<160 || Math.abs(end.y-y)<100) continue;
      const hit=document.elementFromPoint(x,y);
      if(hit?.matches('.infd-canvas,.infd-world')) return {start:{x,y},end};
    }
  })()`);
  const pointer = (type,p)=>cdp.send("Input.dispatchMouseEvent", {
    type,button:"left",buttons:type==="mouseReleased"?0:1,clickCount:1,...p
  });
  await pointer("mousePressed",start);
  for(let i=1;i<=8;i++) {
    await pointer("mouseMoved",{x:start.x+(end.x-start.x)*i/8,y:start.y+(end.y-start.y)*i/8});
    await delay(25);
  }
  await wait(()=>cdp.evalJson("!!document.querySelector('[data-native-marquee] .infd-selection-total')"),"marquee presented above clients");
  await delay(120);
  await fixtureCommand("capture-workspace",String(app.pid),"group-marquee");
  await pointer("mouseReleased",end);
  await wait(()=>cdp.evalJson("!document.querySelector('[data-native-marquee],.infd-box')"),"marquee released");
  assert.deepEqual(slots(),before);
  steps.push("Marquee moved over running windows on an independent outline and released without resizing a member");
  const close = async () => {
    await menu("关闭组内窗口…");
    await capture("group-prompt",true);
    await click("button","关闭窗口");
    await wait(()=>cdp.evalJson("document.querySelectorAll('.infd-placeholder').length===2 && document.querySelectorAll('[data-window-slot]').length===1"),
      "only the two disposable clients close");
  };
  await close();
  assert.deepEqual(slots(),before);
  await capture("group-waiting");
  await checkWidgetPan({app,cdp,click,wait,run,fixtureCommand,observations,steps});
  await menu("启动整组");
  await wait(()=>cdp.evalJson("document.querySelectorAll('[data-window-slot]').length===3 && !document.querySelector('.infd-placeholder,[data-zooming]')"),
    "both clients returned to their slots",20000);
  await wait(()=>members().length===2 && cards().length===3,"no second automatic copy");
  assert.ok(members().every(c=>c.sourceTitle && c.name===c.sourceTitle),"automatic titles follow each new window");
  assert.deepEqual(slots(),before);
  await capture("group-restored");
  observations.group={before,after:slots()};
  await close();
  steps.push("A tinted group aligned, closed and reopened two separate windows of one application with the unrelated editor untouched");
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
    await wait(()=>cdp.evalJson(`!!document.querySelector(".infd-toolbar[data-fullscreen]")`),"fullscreen canvas");
    await delay(500);
    observations.largeHost=await cdp.evalJson(`({size:[innerWidth,innerHeight],ratio:devicePixelRatio,
      screen:[screen.width,screen.height],origin:[screenX,screenY]})`);
    // Read all three physical rectangles directly. Chromium rounds innerHeight
    // to whole CSS pixels and can apply a forced scale twice to screen.width.
    const host=observations.largeHost;
    host.display=libraryFrame("display");
    host.physical=libraryFrame();
    host.client=libraryFrame("client");
    assert.deepEqual(host.physical,host.display,"fullscreen host matches physical monitor");
    assert.deepEqual(host.client,host.display,"fullscreen content covers physical monitor");
  }
  const scene={cdp,click,wait,run,app,pid,fixtureCommand,libraryFrame,observations,steps,documents:[owner.id,split.id]};
  function passes(option) {
    const arg=process.argv.find(value=>value.startsWith(option+"="));
    if (!arg) return 0;
    const count=Number(arg.slice(option.length+1));
    assert.ok(Number.isInteger(count) && count>=1 && count<=20,option+" accepts 1 to 20 passes");
    return count;
  }
  const titlePasses=passes("--live-title");
  const liveTitle=titlePasses>0 || process.argv.includes("--live-title");
  for (const flag of ["--scene-zoom","--live-zoom"]) {
    const handoff=flag==="--live-zoom";
    const rounds=passes(flag);
    if (!rounds) {
      if (process.argv.includes(flag) || (handoff && liveTitle)) await checkSceneZoom(scene,handoff);
      continue;
    }
    const samples=observations[handoff?"zoomRounds":"overviewRounds"]=[];
    const files=handoff ? /^handoff(?:-\d+\.png|-release|\.csv)$/ : /^wheel(?:-\d+\.png|\.csv)$/;
    const folder=path.join(run,"fixture");
    for (let i=0;i<rounds;i++) {
      await checkSceneZoom(scene,handoff);
      const measurement=handoff ? observations.handoffMotion : observations.wheelMotion;
      samples.push(measurement);
      console.log((handoff?"cycle ":"overview ")+i+": "+JSON.stringify(measurement));
      for (const file of fs.readdirSync(folder)) {
        if (files.test(file))
          fs.renameSync(path.join(folder,file),path.join(folder,"test-"+i+"-"+file));
      }
    }
  }
  if (liveTitle) {
    const before=libraryFrame();
    if (titlePasses) observations.titleRounds=[];
    for (let i=0; i<(titlePasses || 1); i++) {
      if (i) {
        assert.deepEqual(libraryFrame(...before),before);
        await delay(440);
      }
      await checkSceneMotion(scene,"live");
      const after=libraryFrame();
      assert.deepEqual(after.slice(2),before.slice(2),"live title drag kept the physical width and height");
      assert.equal(after[1]-before[1],observations.liveMotion.distance,"physical and visible release positions match");
      if (titlePasses) {
        observations.titleRounds.push(observations.liveMotion);
        const folder=path.join(run,"fixture");
        fs.renameSync(path.join(folder,"live.csv"),path.join(folder,"run-"+i+"-live.csv"));
        console.log("title "+i+": "+JSON.stringify(observations.liveMotion));
      }
    }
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
  const panPasses = passes("--scene-motion");
  if (panPasses || process.argv.includes("--scene-motion")) {
    const folder = path.join(run, "fixture");
    if (panPasses) observations.panRounds = [];
    for (let i = 0; i < (panPasses || 1); i++) {
      for (const sample of ["scene","rapid","upward","reversal"]) {
        await checkSceneMotion(scene, sample);
        if (panPasses) {
          observations.panRounds.push({ sample, ...observations[sample+"Motion"] });
          fs.renameSync(path.join(folder, sample+".csv"), path.join(folder, "run-"+i+"-"+sample+".csv"));
        }
      }
    }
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
  if (process.argv.includes("--group-workflow"))
    return checkWindowGroup({app,cdp,click,wait,run,cards,fixtureCommand,disposeApplications,observations,steps});

  const chrome = process.env.MANGOO_ROLE_BROWSER;

  assert.ok(chrome, "Set MANGOO_ROLE_BROWSER to the browser executable.");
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
