import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {execFileSync,spawn} from "node:child_process";
import {setTimeout as delay} from "node:timers/promises";

export async function activateCanvas(cdp, fixtureCommand, app) {
  await cdp.send("Page.bringToFront");
  const drag = await cdp.evalJson(`(() => {
    const el = document.querySelector('.infd-toolbar .infd-titlebar-drag');
    if (!el) return [];
    const r = el.getBoundingClientRect(), x = r.left + r.width/2, y = r.top + r.height/2;
    if (document.elementFromPoint(x,y) !== el) throw Error("titlebar covered");
    const border=(outerWidth-innerWidth)/2;
    return [Math.round((screenX+border+x)*devicePixelRatio), Math.round((screenY+outerHeight-innerHeight-border+y)*devicePixelRatio)];
  })()`);
  await fixtureCommand("activate-host",String(app.pid),...drag.map(String));
}

export async function prepareReviewFolder(cdp, explorerInput, folder, rows) {
  const [width,height]=await cdp.evalJson("(() => { const el=document.querySelector('.infd-canvas');return [el.clientWidth,el.clientHeight];})()");
  const size = {width:Math.min(850,Math.floor((width-96)/2)),height:Math.min(640,Math.floor((height-96)/rows))};
  explorerInput("size-review-folder",folder,["-SourceItem",folder.folder,"-WindowWidth",String(size.width),"-WindowHeight",String(size.height)]);
  return size;
}

// Select via the real title grips. Fit sets the camera centre, then the scale
// reset brings up simultaneous native input without changing any card size.
export async function directView({cdp, click, wait}, ids) {
  await click("button","查看全部");
  const settled = () => cdp.evalJson("!!document.querySelector('.infd-canvas:not([data-zooming])')");
  await wait(settled,"settled overview before selecting native titlebars");
  for (const [i,id] of ids.entries()) {
    const card=await wait(()=>cdp.evalJson(`document.querySelector('[data-window-slot="${id}"]')?.closest('[data-card]')?.dataset.card`),"visible window "+id);
    await click('[data-card="'+card+'"] .infd-window-grip',undefined,i===0?0:2);
  }
  await wait(()=>cdp.evalJson(`document.querySelectorAll('.infd-card[data-selected="true"]').length===${ids.length}`),"select the working set");
  await click("button","聚焦所选");
  await wait(settled,"centered working set");
  await click('.infd-zoom button[aria-label^="当前缩放"]');
  await wait(async()=>await settled() && await cdp.evalJson("Math.abs(+document.querySelector('.infd-canvas').dataset.zoom-1)<1e-6"),"1:1 working view");
}

export async function checkCanvasApplications({cdp,click,wait,run,control,state,initial,app,fixtureCommand,fixtureTitle,newExplorer,explorerInput,
  helperPid,api,plugin,steps,observations,enter,helperBinary,disposeApplications,openPicker,addMenuLabel,revokeDuringDrag}) {
  const source = "Canvas document.txt";
  const contents = "Mangoo original application file-drop " + path.basename(run);
  const left = await newExplorer("Same","Documents","left");
  fs.writeFileSync(path.join(left.folder,source),contents);
  const right = await newExplorer("Same","Canvas target","right");
  assert.notEqual(left.hwnd,right.hwnd); assert.equal(left.title,right.title);
  for (const folder of [left,right]) await prepareReviewFolder(cdp,explorerInput,folder,2);
  observations.candidates = [left, right].map(item => JSON.parse(explorerInput("ready",item,["-Helper",helperBinary])));
  assert.ok(observations.candidates.every(item => item.eligible), "both same-caption Explorer windows must be independently available");
  const journal = path.join(run,"electron","com.mangoo.infinite-desktop","window-session.json");
  const records = () => JSON.parse(fs.readFileSync(journal,"utf8")).Windows;
  const closeLaunched = (pid, hwnd) => execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",
    "$p=Get-Process -Id ([int]$env:MANGOO_TEST_PID) -ErrorAction SilentlyContinue; if(!$p){exit 0}; if($p.ProcessName -eq 'mmc' -and $p.MainWindowHandle.ToInt64() -eq [long]$env:MANGOO_TEST_HWND){[void]$p.CloseMainWindow()}"],
    {windowsHide:true,env:{...process.env,MANGOO_TEST_PID:String(pid),MANGOO_TEST_HWND:String(hwnd)}});
  const systemEvidence = (name,points=[]) => JSON.parse(execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",
    path.resolve("tests/infinite-desktop/infinite-desktop-system-evidence.ps1"),String(app.pid),journal,path.join(run,name+".png"),
    ...(points.length ? ["-Samples",points.map(p=>p.join(",")).join(";")] : [])],
    {windowsHide:true,encoding:"utf8",timeout:15000}));
  const wake = () => activateCanvas(cdp, fixtureCommand, app);
  const slot = async (hwnd) => {
    const id = records().find(r=>r.Hwnd===Number(hwnd))?.ObjectId;
    assert.ok(id);
    return cdp.evalJson(`(() => {const el=document.querySelector('[data-window-slot="'+${JSON.stringify(id)}+'"]'); if(!el)return null;
      const p=el.getBoundingClientRect(),d=devicePixelRatio,border=(outerWidth-innerWidth)/2;
      return {x:Math.round((screenX+border+p.x+p.width/2)*d),y:Math.round((screenY+outerHeight-innerHeight-border+p.y+p.height/2)*d),
      w:Math.round(p.width*d),h:Math.round(p.height*d),id:el.dataset.windowSlot};})()`);
  };
  const rootAt = async point => {
    if (!point) return 0;
    await fixtureCommand("root-at",String(point.x),String(point.y));
    return Number(fs.readFileSync(path.join(control,"root-at"),"utf8"));
  };
  async function addMany(titles) {
    await wake(); await openPicker();
    await wait(async () => { await fixtureCommand("pick-many",String(await helperPid()),...titles); return true; },"batch select native rows");
  }
  const batch = [fixtureTitle,path.basename(left.folder),path.basename(right.folder)];
  await addMany(batch);
  await wait(()=>records().length===3,"three enrolled windows");
  const ids = records().map(r=>r.ObjectId).sort();
  assert.equal(ids.length,3);
  await addMany(batch);
  await wait(async()=>records().length===3 && !(await cdp.evalJson("!!document.querySelector('#infd-menu')")),"second batch settled");
  assert.deepEqual(records().map(r=>r.ObjectId).sort(),ids);
  steps.push("Collected one independent editor and two same-caption Explorer HWNDs in one dialog; reselecting all three retained their original identities");
  await wake(); await directView({cdp,click,wait},ids);
  try { await wait(async () => {
    const probe=[];
    for (const hwnd of [Number(initial[0]),left.hwnd,right.hwnd]) {
      const point=await slot(hwnd);
      probe.push({hwnd,point,hit:await rootAt(point)});
    }
    observations.hitTest=probe;
    return probe.every(p=>p.hwnd===p.hit);
  },"three simultaneous on-screen native HWNDs"); }
  finally { observations.system = systemEvidence("canvas-windows"); }
  const badges=await cdp.evalJson(`(() => {
    const border=(outerWidth-innerWidth)/2, d=devicePixelRatio;
    return [...document.querySelectorAll('[data-hosted] .infd-selection-mark')].map(el=>{
      const r=el.getBoundingClientRect(), ctx=document.createElement('canvas').getContext('2d');
      ctx.fillStyle=getComputedStyle(el).backgroundColor;
      ctx.fillRect(0,0,1,1);
      return {point:[Math.round((screenX+border+r.x+r.width/2)*d),
        Math.round((screenY+outerHeight-innerHeight-border+r.y+r.height/4)*d)],
        color:[...ctx.getImageData(0,0,1,1).data.slice(0,3)]};
    });
  })()`);
  assert.equal(badges.length,3);
  const marks=observations.badges=systemEvidence("canvas-selection",badges.map(b=>b.point));
  for (const [i,badge] of badges.entries()) {
    const sample=marks.samples[i];
    assert.equal(sample.root,marks.hostHwnd,"selection badge receives input above the original frame");
    assert.ok(sample.rgb.every((value,k)=>Math.abs(value-badge.color[k])<20),
      "selection visible over both system backdrops and regular clients "+JSON.stringify(sample));
  }
  await fixtureCommand("click");
  await fixtureCommand("wheel-document");
  const readLine=async()=>{await fixtureCommand("wheel-line");return Number(fs.readFileSync(path.join(control,"first-line"),"utf8"));};
  const canvasGeometry=()=>cdp.evalJson("[...document.querySelectorAll('[data-window-slot]')].map(el=>{const r=el.getBoundingClientRect();return [el.dataset.windowSlot,r.x,r.y,r.width,r.height]}).sort()");
  const firstLine=await readLine(),geometry=await canvasGeometry();
  const aim = await slot(initial[0]);
  explorerInput("wheel",{hwnd:initial[0]},["-DropX",String(aim.x),"-DropY",String(aim.y)]);
  observations.wheel={before:firstLine,after:firstLine,canvasGeometry:geometry};
  const lastLine=await wait(async()=>{const line=await readLine();observations.wheel.after=line;return line>firstLine && line;},"physical wheel scrolled original document");
  assert.deepEqual(await canvasGeometry(),geometry);
  observations.wheel={before:firstLine,after:lastLine,canvasGeometry:geometry};
  await fixtureCommand("clear-document"); await fixtureCommand("type");
  await wait(()=>state()[5].includes("428641"),"keyboard reached the original editor");
  await fixtureCommand("open-dialog-button");
  await wait(()=>state()[4]==="modal","opened editor dialog from its on-screen button");
  await fixtureCommand("modal-input","2746");
  observations.editedDialog = await wait(()=>{
    const value=fs.readFileSync(path.join(control,"modal-input"),"utf8");
    return value.includes("2746") && ["","draft"].includes(value.replace("2746","")) && value;
  },"edited the original dialog field");
  await fixtureCommand("close-modal-key");
  await wait(()=>state()[4]==="none","closed editor dialog with the keyboard");
  await fixtureCommand("click"); await fixtureCommand("type");
  observations.continuedDraft=await wait(()=>{
    const value=state()[5];return value.replace("428641","")==="428641" && value;
  },"same editor accepted follow-up input");
  steps.push("Used the editor's own dialog, edited its field, closed it by keyboard and continued the original draft");
  await wait(async()=>{const current=await slot(initial[0]);return current && current.h>0;},"editor stayed in place");
  const editor=await slot(initial[0]);
  const dragArgs=["-DestinationWindow",initial[0],"-SourceItem",source,"-DropX",String(editor.x),"-DropY",String(editor.y)];
  if (revokeDuringDrag) {
    const hold=path.join(run,"held-drop");
    const worker=spawn("powershell.exe",["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",
      path.resolve("tests/infinite-desktop/infinite-desktop-explorer.ps1"),"drag",String(left.hwnd),...dragArgs,"-HoldFile",hold],{windowsHide:true,stdio:["ignore","ignore","pipe"]});
    let error="";
    worker.stderr.on("data",data=>error+=data);
    const ended=new Promise(resolve=>worker.once("exit",resolve));
    try {
      await wait(()=>fs.existsSync(hold+".held"),"physical file held over the destination");
      await api(plugin+"/disable","POST");
      await wait(()=>!helperPid(),"revoked helper terminated during OLE");
      assert.ok(!fs.existsSync(path.join(control,"dropped-files")));
    } finally { fs.writeFileSync(hold,"release"); }
    assert.equal(await ended,0,error);
  } else explorerInput("drag",left,dragArgs);
  const dropped = await wait(() => fs.readFileSync(path.join(control,"dropped-files"),"utf8").replace(/^\uFEFF/,"").trim(),"file received by application");
  assert.equal(dropped,path.join(left.folder,source));
  assert.equal(fs.readFileSync(dropped,"utf8"),contents);
  if (revokeDuringDrag) {
    observations.releaseReceipt=await wait(async()=>{const l=await api("/host/workspace-leases/com.mangoo.infinite-desktop");return !l.pendingCount && l.lastRelease;},
      "drag-time revocation receipt");
    const outcomes=observations.releaseReceipt.outcomes;
    assert.equal(new Set(outcomes.map(o=>o.objectId)).size,3,"all three live windows were released");
    assert.ok(outcomes.every(o=>o.status==="left-in-windows"),"no live window was repositioned under the held file");
    steps.push("Revoked the plugin while a real OLE text-file drop was held, then verified one delivery and matching content after mouse release");
    return;
  }
  observations.canvasApps = {editor:state(), left, right, geometry:[await slot(left.hwnd),await slot(right.hwnd),editor]};
  steps.push("Typed in the editor and delivered its first real OLE file-drop event from Explorer using pointer input on the same canvas");
  explorerInput("drag",left,["-DestinationWindow",String(right.hwnd),"-SourceItem",source,"-DestinationItem","Canvas target"]);
  const destination=path.join(right.folder,"Canvas target",source);
  await wait(()=>fs.existsSync(destination) && !fs.existsSync(dropped),"Explorer performed one same-volume file move");
  assert.equal(fs.readFileSync(destination,"utf8"),contents);
  assert.deepEqual(fs.readdirSync(path.dirname(destination)),[source]);
  observations.explorerFile={source:dropped,destination,contents};
  steps.push("Dragged the same .txt between both original Explorer windows and verified one move, its exact destination and original content");
  await wake(); await click("button",addMenuLabel);
  // The menu clips only the pixels it covers. Uncovered editors and Explorer
  // windows should retain their own HWNDs throughout the interaction.
  const menu = await wait(()=>cdp.evalJson(`(() => {
    const element=document.querySelector('#infd-menu[data-overlay-state=open]');
    if (!element?.checkVisibility({visibilityProperty:true})) return null;
    const r=element.getBoundingClientRect(),d=devicePixelRatio,border=(outerWidth-innerWidth)/2;
    if (!element.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))) return null;
    const x=screenX+border,y=screenY+outerHeight-innerHeight-border;
    return {left:(x+r.left)*d,top:(y+r.top)*d,right:(x+r.right)*d,bottom:(y+r.bottom)*d};
  })()`),"add menu open");
  const clients = [left.hwnd,right.hwnd,Number(initial[0])];
  const probes = [];
  for (const hwnd of clients) {
    const {x,y,w,h}=await slot(hwnd);
    const free = [x,x+w/3,x-w/3].flatMap(a=>[y,y+h/3,y-h/3].map(b=>({x:Math.round(a),y:Math.round(b)})))
      .find(p=>p.x<menu.left-4 || p.x>menu.right+4 || p.y<menu.top-4 || p.y>menu.bottom+4);
    if (free) probes.push({point:free,hwnd});
    const l=Math.max(menu.left,x-w/2), r=Math.min(menu.right,x+w/2);
    const t=Math.max(menu.top,y-h/2), b=Math.min(menu.bottom,y+h/2);
    if (r-l>20 && b-t>20) probes.push({point:{x:Math.round((l+r)/2),y:Math.round((t+b)/2)},hwnd:null});
  }
  assert.ok(probes.some(p=>p.hwnd),"at least one unobscured application");
  probes.push({point:{x:Math.round((menu.left+menu.right)/2),y:Math.round((menu.top+menu.bottom)/2)},hwnd:null});
  observations.menuInput=probes;
  try {
    for (const probe of probes) await wait(async()=>{
      const root=probe.actual=await rootAt(probe.point);
      return probe.hwnd ? root===probe.hwnd : root && !clients.includes(root);
    },probe.hwnd ? "unobscured original client still interactive " + probe.hwnd : "menu receives input above the client");
    observations.addMenu=systemEvidence("canvas-add-menu");
  } catch (error) {
    observations.menuFailure=systemEvidence("menu-failure");
    throw error;
  }
  await click("#infd-menu button","启动应用到画布…");
  const pid=await wait(helperPid,"native helper");
  const framework=execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",
    path.resolve("tests/infinite-desktop/infinite-desktop-target-picker.ps1"), String(pid),"选择应用程序",path.join(process.env.WINDIR,"System32"),"mmc.exe",
    path.join(run,"pick-launch.png"),"-FullPath"],{windowsHide:true,encoding:"utf8",timeout:35000}).trim();
  assert.equal(framework,"WPF");
  const launched = await wait(()=>records().find(r=>r.App==="mmc"),"new MMC process enrolled");
  disposeApplications.push(()=>closeLaunched(launched.Pid,launched.Hwnd));
  await wait(()=>records().length===4,"application added without prior desktop window");
  observations.launched= {pid:launched.Pid,objectId:launched.ObjectId,hwnd:launched.Hwnd};
  await cdp.screenshot(path.join(run,"canvas-multi.png"));
  await wake(); await click(".shell-library-switcher-button"); await click(".library-switcher-main");
  await wait(()=>!helperPid(),"all native surfaces released");
  await wait(()=>state()[3]==="Minimized","switch to library minimizes editor");
  for (const [i,e] of [left,right].entries()) {
    const current=JSON.parse(explorerInput("ready",e,["-Helper",helperBinary]));
    assert.ok(current.eligible);
    assert.equal(current.show,2,"Explorer minimized on switch");
    const original=observations.candidates[i];
    assert.equal(current.extendedStyle & 0x80020,original.extendedStyle & 0x80020,"restore input and layer flags");
    assert.equal(current.backdrop,original.backdrop,"restore the native system material");
  }
  await enter();
  await click("button","查看全部");
  await wait(()=>cdp.evalJson("document.querySelectorAll('.infd-card[data-kind=window][data-live=true]').length===4"),"all four original windows automatically reconnected");
  assert.deepEqual(records().map(r=>r.Hwnd).sort(),[left.hwnd,right.hwnd,Number(initial[0]),launched.Hwnd].sort());
  observations.restoredOverview=systemEvidence("restored-overview");
  await directView({cdp,click,wait}, records().filter(r=>r.Hwnd!==launched.Hwnd).map(r=>r.ObjectId));
  await wait(async()=>await rootAt(await slot(initial[0]))===Number(initial[0]),"restored editor interactive");
  for (const folder of [left,right]) {
    await wait(async()=>await rootAt(await slot(folder.hwnd))===folder.hwnd,"restored Explorer interactive "+folder.hwnd);
  }
  observations.restoredLive=systemEvidence("restored-live");
  await cdp.screenshot(path.join(run,"restored.png"));
  const action = async (id, label) => {
    await click('[data-card]:has([data-window-slot="'+id+'"]) button[aria-label^="更多操作"]');
    await click("#infd-menu button", label);
    await wait(() => cdp.evalJson("!document.querySelector('#infd-menu')"), "completed " + label);
  };
  await wake();
  const initialFrames = records().map(r=>r.Hwnd).sort();
  const original = await slot(left.hwnd);
  await action(original.id, "固定在屏幕上");
  await wait(() => cdp.evalJson(`!!document.querySelector('[data-screen-fixed] [data-window-slot="${original.id}"]')`),
    "Explorer is attached to the screen");
  const fixed = await slot(left.hwnd);
  await click("button", "缩小画布");
  await wait(() => cdp.evalJson("Number(document.querySelector('.infd-canvas:not([data-zooming])')?.dataset.zoom)<1"), "zoom around fixed Explorer");
  assert.deepEqual(await slot(left.hwnd), fixed);
  await wait(async () => await rootAt(fixed) === left.hwnd, "fixed Explorer retains direct input");
  await fixtureCommand("capture-workspace", String(app.pid), "workspace-fixed");
  await action(original.id, "取消屏幕固定");
  await click("button", "查看全部");
  await wait(() => cdp.evalJson("!!document.querySelector('.infd-canvas:not([data-zooming])')"), "settled overview");
  await action(original.id, "复制窗口");
  const copy = await wait(()=>records().find(r=>r.App==="explorer" && !initialFrames.includes(r.Hwnd)),
    "independent Explorer for the chosen folder");
  const matching = `$shell=New-Object -ComObject Shell.Application; $shell.Windows() |
    Where-Object { $_.FullName -like '*\\explorer.exe' -and $_.HWND -eq [long]$env:MANGOO_COPY_HWND -and
      $_.Document.Folder.Self.Path -eq $env:MANGOO_COPY_FOLDER }`;
  const inspectCopy = command => execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",matching+command],
    {windowsHide:true,encoding:"utf8",timeout:10000,env:{...process.env,MANGOO_COPY_HWND:String(copy.Hwnd),MANGOO_COPY_FOLDER:left.folder}}).trim();
  assert.equal(inspectCopy(" | Select-Object -ExpandProperty HWND"),String(copy.Hwnd));
  disposeApplications.push(()=>inspectCopy(" | ForEach-Object { $_.Quit() }"));
  await wake();
  await click("button","查看全部");
  await wait(() => cdp.evalJson("document.querySelectorAll('.infd-canvas:not([data-zooming]) [data-window-slot]').length===5"),
    "both same-caption Explorer windows and the separate copy");
  // The last camera frame reaches Windows after the renderer commits its zoom.
  observations.copiedOverview=await wait(()=>{
    const snapshot=systemEvidence("copied-overview");
    return snapshot.windows.length===5 && snapshot.windows.every(w=>w.alpha===0) && snapshot;
  },"all five sources yielded to their overview previews");
  await fixtureCommand("capture-workspace", String(app.pid), "workspace-copied");
  await action(copy.ObjectId, "关闭窗口");
  await wait(()=>records().length===4 && !inspectCopy(" | Select-Object -ExpandProperty HWND"),"closed only the independent copy");
  await wait(() => cdp.evalJson("document.querySelectorAll('.infd-card[data-kind=window]').length===4"), "closed copy leaves no placeholder");
  assert.deepEqual(records().map(r=>r.Hwnd).sort(),initialFrames);
  observations.screenFixed = fixed;
  observations.duplicate = {source:left.hwnd, copy:copy.Hwnd, surviving:initialFrames};
  steps.push("Kept a live Explorer stationary during zoom, copied its specific folder, closed only the copy and kept all four original HWNDs");
  const before = await api("/host/workspace-leases/com.mangoo.infinite-desktop");
  assert.ok(before.lastRelease.outcomes.filter(o=>o.status==="restored").length>=4);
  await click("button","查看全部");
  closeLaunched(launched.Pid,launched.Hwnd);
  const saved = observations.launched;
  await wait(()=>{try{process.kill(saved.pid,0);return false;}catch{return true;}},"close the original canvas-launched MMC");
  await wait(()=>cdp.evalJson("document.querySelectorAll('.infd-card[data-kind=window][data-live=false]').length===1"),"only the exited window becomes a placeholder");
  await wake(); await click("button","查看全部");
  const selector=await cdp.evalJson(`[...document.querySelectorAll('.infd-card[data-kind=window]')].find(e=>e.ariaLabel===${JSON.stringify(launched.Title)})?.dataset.card`);
  assert.ok(selector,"persisted launch card");
  await click('[data-card="'+selector+'"] .infd-card-body',undefined,0,2);
  const reopened=await wait(()=>records().find(r=>r.App==="mmc" && r.Pid!==saved.pid),"start a fresh MMC process from its saved card");
  disposeApplications.push(()=>closeLaunched(reopened.Pid,reopened.Hwnd));
  await api(plugin+"/disable","POST"); await wait(()=>!helperPid(),"native helper exit");
  await wait(()=>cdp.evalJson("!document.querySelector('.infd-workspace')"),"disabled workspace removed");
  observations.firstRelease=before.lastRelease;
  observations.reopened={pid:reopened.Pid,hwnd:reopened.Hwnd,card:selector};
  await delay(100);
  steps.push("Launched real Microsoft Management Console from its canvas menu, switched Libraries, verified saved cards and original app recovery, disabled the plugin");
}
