import assert from "node:assert/strict";
import {execFileSync, spawn} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {pathToFileURL} from "node:url";
import {connectCdp} from "../../tools/dev/cdp-client.mjs";
import {availableLoopbackPort} from "../../tools/dev/web-dev-url.mjs";
import {directView,prepareReviewFolder} from "./infinite-desktop-canvas-apps.mjs";

export const toolbarGeometry = cdp => cdp.evalJson(`(() => {
    const bar = document.querySelector('.infd-toolbar');
    const point = el => {
      const r = el.getBoundingClientRect();
      return [r.x+r.width/2,r.y+r.height/2].map(n=>String(Math.round(n*devicePixelRatio)));
    };
    const buttons = [...bar.querySelectorAll('button')].filter(el=>el.offsetWidth && el.offsetHeight);
    return {drag:point(bar.querySelector('.infd-titlebar-drag')),buttons:buttons.flatMap(point),
      toggle:point(bar.querySelector('button[aria-label$="小地图"]'))};
  })()`);

export async function dragLiveClient({ cdp, app, fixtureCommand, run }, hwnd, name) {
  const {drag:grip,buttons:icons}=await toolbarGeometry(cdp);
  await fixtureCommand("drag-live-client",String(app.pid),...grip,...icons,String(hwnd));
  const positions=fs.readFileSync(path.join(run,"fixture","live-drag"),"utf8").trim().split(/\r?\n/).map(row=>row.split(",").map(Number));
  const travel=positions.map(row=>row.map((val,j)=>val-positions[0][j]));
  const error=([x,y,left,top,right,bottom])=>Math.max(Math.abs(x-left),Math.abs(x-right),Math.abs(y-top),Math.abs(y-bottom));
  const held=travel.slice(1,-1);
  const last=travel.at(-1);
  assert.ok(held.length>=16 && Math.abs(last[0])>=80 && Math.abs(last[1])>=30,"exercise host with a live "+name);
  assert.equal(error(last),0,name+" native input frame caught up");
  return {samples:held.length,max:Math.max(...held.map(error)),delta:last.slice(0,2)};
}

// Run only in the disposable desktop. All browser/editor profiles and documents
// belong to this run. The UE PID names the guest's already-open scratch project.
export async function checkRoleWorkflow({cdp, click, hover, wait, run, app, fixtureCommand, newExplorer, explorerInput, registerFolderCopy,
  helperPid, helperBinary, openPicker, enter, observations, steps}) {
  assert.equal(process.env.USERNAME,"WDAGUtilityAccount");
  const workspace = path.join(run,"Level review");
  fs.mkdirSync(workspace);
  const recordFile = path.join(run,"electron","com.mangoo.infinite-desktop","window-session.json");
  const records = () => JSON.parse(fs.readFileSync(recordFile,"utf8")).Windows;
  const native = (hwnd) => JSON.parse(explorerInput("ready",{hwnd},["-Helper",helperBinary]));
  const snapshot = (name,points=[]) => JSON.parse(execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass",
    "-File",path.resolve("tests/infinite-desktop/infinite-desktop-system-evidence.ps1"),String(app.pid),recordFile,path.join(run,name+".png"),
    ...(points.length ? ["-Samples",points.map(pair=>pair.map(Math.round).join(",")).join(";")]:[])],
    {windowsHide:true, encoding:"utf8",timeout:30000}));
  const wake = async () => {
    await cdp.send("Page.bringToFront");
    await wait(()=>{explorerInput("activate-workspace",{hwnd:app.pid});return true;},"activate test workspace");
  };
  const capture = async (...titles) => {
    console.log("Collecting",titles.join(" / "));
    await wake(); await openPicker();
    await wait(async () => {await fixtureCommand("pick-many",String(await helperPid()),...titles);return true;},"find selected windows in native picker");
    return wait(()=>titles.map(title=>records().find(r=>r.Title.startsWith(title))).every(Boolean) && records(),"selected windows recorded");
  };
  const geometry = hwnd => {
    const record = records().find(r=>r.Hwnd===hwnd);
    return cdp.evalJson(`(() => {const slot=document.querySelector('[data-window-slot="'+${JSON.stringify(record.ObjectId)}+'"]');
      if(!slot)return null;const card=slot.closest('[data-card]'),r=slot.getBoundingClientRect(),d=devicePixelRatio;
      const box=card.getBoundingClientRect(), canvas=slot.closest('.infd-canvas');
      const border=(outerWidth-innerWidth)/2, clientX=screenX+border, clientY=screenY+outerHeight-innerHeight-border;
      return {world:[card.style.width,card.style.height],zoom:Number(canvas.dataset.zoom),dpr:d,
        card:card.dataset.card,mirrored:card.dataset.mirrored==='true',frame:[box.width*d,box.height*d],
        radius:Math.round(parseFloat(getComputedStyle(card).borderBottomLeftRadius)*box.width/card.offsetWidth*d),
        left:(clientX+r.left)*d,bottom:(clientY+r.bottom)*d,origin:[r.left,r.top],
        width:Math.round(r.width*d),height:Math.round(r.height*d),x:Math.round((clientX+r.x+r.width/2)*d),y:Math.round((clientY+r.y+r.height/2)*d)};})()`);
  };
  async function hit(hwnd) {
    return wait(async()=>{const p=await geometry(hwnd);if(!p)return null;
      await fixtureCommand("root-at",String(p.x),String(p.y));
      return Number(fs.readFileSync(path.join(run,"fixture","root-at"),"utf8"))===hwnd && p;},"real window center for "+hwnd);
  }
  const settled = () => cdp.evalJson("!!document.querySelector('.infd-canvas:not([data-navigating],[data-zooming])')");
  async function cardButton(record, button) {
    await wait(settled, "camera settled before clicking "+button);
    console.log(button,record.Title);
    const card=await cdp.evalJson(`document.querySelector('[data-window-slot="'+${JSON.stringify(record.ObjectId)}+'"]').closest('[data-card]').dataset.card`);
    const selector='[data-card="'+card+'"] ';
    const grip=await cdp.evalJson(`(() => {const r=document.querySelector('${selector}.infd-window-grip').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await cdp.send("Input.dispatchMouseEvent",{type:"mouseMoved",...grip});
    await click(selector+"button",button);
  }
  const candidates = () => JSON.parse(execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",
    "$win=[Reflection.Assembly]::LoadFile($env:MANGOO_QA_HELPER).GetType('Win'); $windows=$win.GetMethod('Candidates').Invoke($null,@([int]$env:MANGOO_QA_PID)); ConvertTo-Json -InputObject @($windows | Select-Object Title,App,Pid,@{Name='hwnd';Expression={$_.Handle.ToInt64()}}) -Compress"],
    {encoding:"utf8",windowsHide:true,timeout:18000,env:{...process.env,MANGOO_QA_HELPER:helperBinary,MANGOO_QA_PID:String(app.pid)}}));
  const toolbar = () => toolbarGeometry(cdp);
  const ownedProcesses = [];
  let browser, referenceBrowser, codeInspector;
  try {
    if (process.argv.includes("--mixed-clients")) {
      const names = JSON.parse(process.env.MANGOO_TEST_CLIENTS);
      assert.ok(Array.isArray(names) && names.length >= 3 && names.length <= 12 && new Set(names).size===names.length);
      const sources = candidates();
      const requested = names.map(name => {
        const matches = sources.filter(c=>c.App.toLowerCase()===name && c.Title);
        assert.equal(matches.length,1,"one isolated client for "+name);
        return matches[0];
      });
      const clients=await capture(...requested.map(c=>c.Title));
      assert.equal(clients.length,names.length);
      const ordered=requested.map(c=>clients.find(r=>r.Hwnd===c.hwnd));
      assert.ok(ordered.every(Boolean));
      const group=observations.mixedClients={names,stages:[],focus:[]};
      const views=()=>Promise.all(ordered.map(c=>geometry(c.Hwnd)));
      let saved;
      async function checkGroup(name) {
        const all=await wait(async()=>{
          const slots=await views();
          return slots.every(s=>s?.mirrored) && slots;
        },"all clients visible in the overview");
        const world=all.map(s=>s.world);
        if (!saved) saved=world;
        else assert.deepEqual(world,saved);
        await delay(220);
        const shot=snapshot("mixed-"+name,all.map(s=>[s.x,s.y]));
        assert.equal(shot.windows.length,names.length);
        assert.ok(shot.windows.every(w=>w.alpha===0));
        group.stages.push({name,zoom:all[0].zoom,slots:all});
        return all;
      }
      await wake();
      await click("button","查看全部");
      await wait(settled,"project all clients");
      const base=await checkGroup("overview");
      const point = (type,dy) => cdp.send("Input.dispatchMouseEvent",{
        type,button:"middle",buttons:type==="mouseReleased"?0:4,x:568,y:340+dy,clickCount:1
      });
      await point("mousePressed",0);
      try {
        for (const dy of [10,16,32,45,62,80,56,20,-15,-32,-5,22,32]) {
          await point("mouseMoved",dy);
          await delay(26);
        }
      } finally { await point("mouseReleased",32); }
      await wait(settled,"finish pan");
      const panned=await checkGroup("pan");
      for(const [i,s] of panned.entries()){
        assert.ok(Math.abs(s.origin[1]-base[i].origin[1]-32)<1,names[i]+" pan distance");
        assert.equal(s.width,base[i].width);
      }
      const {drag,buttons}=await toolbar();
      await fixtureCommand("drag-workspace",String(app.pid),...drag,...buttons);
      await wait(async()=>((await geometry(ordered[0].Hwnd))?.x||0)-panned[0].x>40,"moved workspace");
      const moved=await checkGroup("moved");
      const dx=moved[0].x-panned[0].x, dy=moved[0].y-panned[0].y;
      for (const [i,s] of moved.entries()) {
        assert.deepEqual([s.x-panned[i].x,s.y-panned[i].y],[dx,dy],names[i]+" title movement");
        assert.deepEqual(s.origin,panned[i].origin);
      }
      for (const [i,client] of ordered.entries()) {
        await wake();
        await directView({cdp,click,wait},[client.ObjectId]);
        const live=await hit(client.Hwnd);
        assert.deepEqual(live.world,saved[i]);
        assert.equal(live.zoom,1);
        assert.equal(await cdp.evalJson("!!document.querySelector('[data-maximized=true]')"),false);
        snapshot("mixed-live-"+names[i]);
        const motion = await dragLiveClient({ cdp, app, fixtureCommand, run }, client.Hwnd, names[i]);
        const returned=await hit(client.Hwnd);
        assert.deepEqual(returned.world,live.world);
        assert.deepEqual(returned.origin,live.origin);
        group.focus.push({name:names[i],live,motion});
      }
      await wake();
      await click("button","查看全部");
      await wait(settled,"overview after working at 100%");
      await checkGroup("return");
      steps.push("One workspace kept every client at its original size during pan, title drag, individual focus and overview");
      if (process.argv.includes("--follow-bearings")) {
        const route=group.bearings=[];
        let current=0;
        const visited=new Set([current]);
        const center=(i,k)=>base[i].origin[k]+base[i].frame[k]/(2*base[i].dpr);
        const difference=(a,b)=>Math.abs(Math.atan2(Math.sin(a-b),Math.cos(a-b)));
        await directView({cdp,click,wait},[ordered[current].ObjectId]);
        for (let turn=0;turn<Math.min(4,ordered.length);turn++) {
          const home=await hit(ordered[current].Hwnd);
          assert.deepEqual(home.world,saved[current]);
          try {
            await fixtureCommand("view-wheel",String(home.x),String(home.y),"120");
            await wait(()=>cdp.evalJson(`!!document.querySelector('.infd-canvas[data-win]:not([data-scaling]) .infd-bearing') &&
              Number(document.querySelector('.infd-canvas').dataset.zoom)<.8`),"one Win wheel step with directions");
            await fixtureCommand("root-at",String(home.x),String(home.y));
            assert.notEqual(Number(fs.readFileSync(path.join(run,"fixture","root-at"),"utf8")),ordered[current].Hwnd,
              "parked client must leave the Win-wheel interaction to the canvas");
            const flags=await cdp.evalJson(`[...document.querySelectorAll('.infd-bearing')].map(b=>{
              const r=b.getBoundingClientRect();
              const x=r.x+r.width/2,y=r.y+r.height/2;
              const a=new DOMMatrix(getComputedStyle(b.querySelector('svg:last-child')).transform);
              return {id:b.dataset.destination,angle:Math.atan2(-a.b,-a.a),
                target:Number(b.dataset.bearing),
                point:[x,y].map(p=>String(Math.round(p*devicePixelRatio))),
                clickable:b.contains(document.elementFromPoint(x,y))};
            })`);
            const targets=[];
            for (const flag of flags) {
              assert.ok(flag.clickable && difference(flag.target,flag.angle)<.004,"a displaced arrow keeps the destination angle");
              const next=ordered.findIndex(c=>c.ObjectId===flag.id);
              if (next<0) continue;
              const angle=Math.atan2(center(next,1)-center(current,1),center(next,0)-center(current,0));
              const error=difference(flag.angle,angle);
              assert.ok(error<.012,"direction agrees with the actual client centers");
              targets.push({next,error,point:flag.point});
            }
            const distance=i=>Math.hypot(center(i,0)-center(current,0),center(i,1)-center(current,1));
            targets.sort((a,b)=>distance(b.next)-distance(a.next));
            const target=targets.find(t=>!visited.has(t.next)) ?? targets[0];
            if (!target && turn) break;
            assert.ok(target,"start with a window that has a neighbour outside the viewport");
            await fixtureCommand("capture-workspace",String(app.pid),"bearing-"+turn);
            await fixtureCommand("view-select",String(app.pid),...target.point);
            await wait(()=>cdp.evalJson(`+document.querySelector('.infd-canvas').dataset.zoom===1 &&
              !document.querySelector('[data-navigating],[data-zooming]')`),"fly to the client at 100%");
            route.push({from:names[current],to:names[target.next],targets});
            visited.add(target.next);
            current=target.next;
          } finally { await fixtureCommand("end-view-wheel"); }
          await wait(()=>cdp.evalJson("!document.querySelector('.infd-bearing')"),"release Win");
          assert.deepEqual((await hit(ordered[current].Hwnd)).world,saved[current]);
        }
        steps.push("Followed edge directions with Win held and returned to original interactive clients");
      }
      return;
    }
    if (process.argv.includes("--music-tile")) {
      const music = candidates().find(c=>c.App==="cloudmusic" && c.Title==="网易云音乐");
      assert.ok(music);
      const exe = process.env.MANGOO_TEST_MUSIC_APP;
      assert.equal(path.basename(exe),"cloudmusic.exe");
      await wake();
      await click("button","添加磁贴");
      await click("button,[role=menuitem]","应用磁贴…");
      assert.equal(execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",
        path.resolve("tests/infinite-desktop/infinite-desktop-target-picker.ps1"),String(helperPid()),"选择应用程序",
        path.dirname(exe),path.basename(exe),path.join(run,"music-target.png"),"-FullPath"],
        {windowsHide:true,encoding:"utf8",timeout:35000}).trim(),"WPF");
      const tile = '[data-tile][title="cloudmusic.exe"]';
      const open = async name => {
        await wake();
        await click("button","查看全部");
        await wait(()=>cdp.evalJson("!!document.querySelector('.infd-canvas:not([data-navigating]) "+tile+"')"),"player tile");
        await delay(380);
        const start = Date.now();
        await click(tile);
        const same = await wait(async () => {
          const items=records();
          return items.length===1 && items[0].Hwnd===music.hwnd && await geometry(music.hwnd);
        },name+" attaches the same main window");
        const elapsed=Date.now()-start;
        await delay(660);
        const count=await cdp.evalJson("document.querySelectorAll('[data-kind=window]').length");
        console.log(name,elapsed,count);
        assert.equal(count,1,"only one card owns the main window");
        assert.equal(records().length,1);
        snapshot("music-tile-"+name);
        observations[name]={elapsed,card:same.card,count};
        return same;
      };
      const first=await open("initial");
      await directView({cdp,click,wait},[records()[0].ObjectId]);
      await hit(music.hwnd);
      await cardButton(records()[0], "最小化窗口");
      await wait(()=>cdp.evalJson("!!document.querySelector('[data-dock-id]')"),"player is docked");
      const second=await open("docked");
      assert.equal(second.card,first.card);
      await wake();
      await click(".shell-library-switcher-button");
      await click(".library-switcher-main");
      await wait(()=>!helperPid(),"release prior workspace");
      try {
        await fixtureCommand("hide-player",String(music.hwnd));
        await enter();
        const reopened=await open("session");
        assert.equal(reopened.card,first.card);
      } finally { await fixtureCommand("reveal-player",String(music.hwnd)); }
      steps.push("Launched the running player by its tile, found it in the dock and rejoined the same tray window in a second session");
      return;
    }
    if (process.argv.includes("--players")) {
      const titles = ["网易云音乐", "Sign in to Steam"];
      const clients = await capture(...titles);
      assert.equal(clients.length, 2);
      const ordered = titles.map(title => clients.find(r => r.Title.startsWith(title)));
      const overview = async () => {
        await wake();
        await click("button", "查看全部");
        let last;
        await wait(async () => {
          const current = await cdp.evalJson(`(() => {
            const c=document.querySelector('.infd-canvas:not([data-navigating],[data-zooming])');
            return c && [c.dataset.viewX,c.dataset.viewY,c.dataset.zoom].join(',');
          })()`);
          const settled = current && current === last;
          last = current;
          return settled;
        }, "settled players");
      };
      await overview();
      const players = observations.players = [];
      const probe = slot => [[.25,.21],[.27,.42],[.56,.71],[.79,.67],[.65,.31],[.76,.79],[.21,.61],[.38,.86],[.67,.88]]
        .map(([x,y])=>[slot.left+slot.width*x,slot.bottom-slot.height*(1-y)]);
      for (const client of ordered) {
        const initial = await wait(() => geometry(client.Hwnd), "player is in the overview");
        await directView({cdp,click,wait}, [client.ObjectId]);
        const live = await hit(client.Hwnd);
        assert.deepEqual(live.world, initial.world);
        assert.equal(live.zoom, 1);
        await fixtureCommand("focus-player", String(client.Hwnd), String(Math.round(live.left)), String(live.bottom-live.height));
        await wake();
        const back = await hit(client.Hwnd);
        assert.deepEqual(back.world, initial.world);
        const key = client === ordered[0] ? "music" : "steam";
        const controls = key === "music" ? [101,71,41].map(x => [live.left+live.width-x,live.bottom-live.height+35]) : [];
        const view = snapshot("player-" + key, [[live.x,live.y], ...controls, ...probe(live)]);
        assert.equal(view.samples[0].root, client.Hwnd);
        assert.equal(await cdp.evalJson("!!document.querySelector('[data-maximized=true]')"), false);
        if (key === "music") {
          const helper = await helperPid();
          assert.ok(view.samples.slice(1,1+controls.length).every(s => s.owner===helper), "glass buttons cover the wide player's own controls");
          await fixtureCommand("drag-player", String(client.Hwnd), String(Math.round(live.left)), String(live.bottom-live.height));
          await wait(async () => {
            const rect = await geometry(client.Hwnd);
            return rect && rect.x===live.x-32 && rect.y===live.y+18;
          }, "drag the top margin without resizing the player");
          assert.deepEqual((await hit(client.Hwnd)).world,live.world);
        }
        players.push({key, hwnd:client.Hwnd, live, initial, view});
        await cardButton(client, "最小化窗口");
        await wait(() => cdp.evalJson(`!!document.querySelector('[data-dock-id="${initial.card}"] img')?.naturalWidth`),
          "minimized player keeps its icon");
        await overview();
      }
      const session = records().map(r=>r.ObjectId).sort();
      for (const player of players) {
        const button = '[data-dock-id="'+player.initial.card+'"]';
        const point=await cdp.evalJson(`(() => {const r=document.querySelector('${button}').getBoundingClientRect();
          return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
        await cdp.send("Input.dispatchMouseEvent", {type:"mouseMoved", ...point});
        const id = clients.find(c => c.Hwnd === player.hwnd).ObjectId;
        await wait(() => cdp.evalJson(`!!document.querySelector('.infd-dock-preview [data-map-slot="${id}"]')`),
          "preview identifies only the hovered player");
        await delay(250);
        await fixtureCommand("capture-workspace", String(app.pid), "players-dock-" + player.key);
        await click(button);
        await wait(() => geometry(player.hwnd), "restored the requested player");
        await overview();
        const restored = await geometry(player.hwnd);
        assert.deepEqual(restored.world, player.initial.world);
        assert.deepEqual(records().map(r=>r.ObjectId).sort(), session);
      }
      await wait(() => cdp.evalJson("!document.querySelector('.infd-dock')"), "both players restored");
      const overviews = await Promise.all(players.map(p=>geometry(p.hwnd)));
      assert.ok(overviews.every(p=>p.mirrored && p.zoom<1), "both players are in the projected overview");
      const restored = observations.projectedPlayers = snapshot("players-overview",overviews.flatMap(probe));
      for (const [index,player] of players.entries()) {
        const count=probe(player.live).length;
        const source=player.view.samples.slice(-count);
        const actual=restored.samples.slice(index*count,(index+1)*count);
        const matching=actual.filter((pixel,i)=>pixel.rgb.every((v,c)=>Math.abs(v-source[i].rgb[c])<16));
        assert.ok(matching.length>count/2, player.key+" still shows the original client pixels after dock restore");
      }
      await fixtureCommand("capture-workspace", String(app.pid), "players-together");
      steps.push("Kept both signed-out clients bound across native focus, separate minimizations, hover previews and independent restores");
      if (process.argv.includes("--move-host")) {
        await wake();
        await fixtureCommand("size-workspace", String(app.pid), "1100", "720");
        const viewport = await wait(()=>cdp.evalJson(`innerWidth===1100 && innerHeight===720 &&
          document.querySelector('.infd-canvas').getBoundingClientRect().toJSON()`),"non-maximized, short workspace");
        const [music] = ordered;
        await directView({cdp,click,wait}, [music.ObjectId]);
        const start = await hit(music.Hwnd);
        assert.ok(start.origin[1]<viewport.top && start.height>viewport.height,"a native app extends under the titlebar");
        async function checkToolbar() {
          const {toggle,buttons} = await toolbar();
          assert.ok(buttons.length>=20);
          for(const visible of [false,true]) {
            await fixtureCommand("click-map", String(app.pid), ...toggle);
            await wait(async () => (await cdp.evalJson("!!document.querySelector('.infd-map')"))===visible,"map toggled by physical pointer");
          }
          const {drag} = await toolbar();
          const origin = () => cdp.evalJson("[screenX,screenY]");
          const [x,y] = await origin();
          await fixtureCommand("drag-workspace", String(app.pid), ...drag, ...buttons);
          const [dx,dy] = await wait(async () => {
            const [left,top] = await origin();
            return left>x+70 && top>y+25 && [left-x,top-y];
          },"native caption moves the entire workspace");
          return {buttons:buttons.length / 2,dx,dy};
        }
        const liveDrag = await checkToolbar();
        observations.liveDrag = liveDrag;
        const end = await wait(async () => {
          const pos=await geometry(music.Hwnd);
          return pos && pos.x===start.x+liveDrag.dx && pos.y===start.y+liveDrag.dy && hit(music.Hwnd);
        },"the client follows the system titlebar drag");
        assert.deepEqual(end.world,start.world);
        assert.deepEqual(end.origin,start.origin);
        snapshot("players-short-live");
        await overview();
        const projected = await geometry(music.Hwnd);
        assert.ok(projected.mirrored);
        const previewDrag = await checkToolbar();
        const final = await wait(async () => {
          const pos=await geometry(music.Hwnd);
          return pos && pos.x===projected.x+previewDrag.dx && pos.y===projected.y+previewDrag.dy && pos;
        },"projected content follows the system titlebar drag");
        assert.deepEqual(final.origin,projected.origin);
        snapshot("players-short-overview");
        observations.hostMovement = {liveDrag,previewDrag,start,end,projected,final};
        steps.push("Moved a windowed workspace by its titlebar at 100% and in overview, tested toolbar hits and toggled the minimap with a physical pointer");
      }
      return;
    }
    const boardTitle = "Level review " + path.basename(run);
    const boardPath = path.join(workspace,"board.html");
    const boardUrl = pathToFileURL(boardPath).href;
    fs.writeFileSync(boardPath,`<!doctype html><meta charset=utf-8><title>${boardTitle}</title>
      <style>body{font:16px Segoe UI;margin:18px}textarea{width:85%;height:4em}p{padding:12px;background:#eef2f7}</style>
      <style>.corner{position:fixed;bottom:0;left:0;background:#e0008c;width:48px;height:48px;pointer-events:none}
      .right{left:auto;right:0;background:#00ac66}.top{bottom:auto;top:0;height:88px;background:#7022ff}</style>
      <i class="corner"></i><i class="corner right"></i><i class="corner right top"></i>
      <h2>Level review</h2><label>Current notes<br><textarea aria-label="Current notes">Lighting review</textarea></label>
      <p>Drop a reference file to attach it to this issue.</p><output></output><script>
      window.attachments=[];document.addEventListener('dragover',e=>e.preventDefault());
      document.addEventListener('drop',async e=>{e.preventDefault();for(const file of e.dataTransfer.files) {
      attachments.push({name:file.name,contents:await file.text()});document.querySelector('output').textContent=file.name;}});</script>`);
    const chrome = process.env.MANGOO_ROLE_BROWSER;
    assert.ok(chrome, "Set MANGOO_ROLE_BROWSER to the browser executable.");
    const ide = process.env.MANGOO_ROLE_IDE;
    assert.ok(ide, "Set MANGOO_ROLE_IDE to the editor executable.");
    const port = await availableLoopbackPort(0);
    const browserProc = spawn(chrome,["--no-first-run","--no-default-browser-check","--disable-background-networking",
      "--force-renderer-accessibility","--user-data-dir="+path.join(run,"browser-profile"),"--remote-debugging-port="+port,boardUrl],{stdio:"ignore"});
    ownedProcesses.push(browserProc);
    const target = await wait(async()=>(await (await fetch("http://127.0.0.1:"+port+"/json")).json()).find(p=>p.url===boardUrl),"real browser and scratch issue");
    browser=connectCdp(target.webSocketDebuggerUrl); await browser.ready;
    let references=browser;
    if(process.argv.includes("--edge-references")) {
      const edge=path.join(process.env["ProgramFiles(x86)"],"Microsoft","Edge","Application","msedge.exe");
      const edgePort=await availableLoopbackPort(0);
      ownedProcesses.push(spawn(edge,["--no-first-run","--no-default-browser-check","--disable-background-networking",
        "--user-data-dir="+path.join(run,"edge-profile"),"--remote-debugging-port="+edgePort,"about:blank"],{stdio:"ignore"}));
      const page=await wait(async()=>(await (await fetch("http://127.0.0.1:"+edgePort+"/json")).json()).find(t=>t.type==="page"),"reference browser");
      referenceBrowser=connectCdp(page.webSocketDebuggerUrl); await referenceBrowser.ready;
      references=referenceBrowser;
    }
    for (const [i,title] of ["Build notes","References","Daily review","Build notes","Reference art","Weekly planning"].entries()) {
      const file=path.join(workspace,"reference-"+i+".html");
      fs.writeFileSync(file,"<!doctype html><title>"+title+"</title><h1>"+title+"</h1>");
      await references.send("Target.createTarget",{url:pathToFileURL(file).href,newWindow:true});
    }
    const codeTitle="Lighting-"+path.basename(run)+".txt";
    const codePath=path.join(workspace,codeTitle);
    fs.writeFileSync(codePath,"Review ");
    const codeProfile=path.join(run,"code-profile");
    fs.mkdirSync(path.join(codeProfile,"User"),{recursive:true});
    fs.writeFileSync(path.join(codeProfile,"User","settings.json"),JSON.stringify({"security.workspace.trust.enabled":false,"workbench.startupEditor":"none","workbench.tips.enabled":false,"update.mode":"none","telemetry.telemetryLevel":"off","editor.accessibilitySupport":"on","chat.disableAIFeatures":true,"workbench.secondarySideBar.defaultVisibility":"hidden","workbench.welcomePage.walkthroughs.openOnInstall":false}));
    const codePort=await availableLoopbackPort(0);
    const code=spawn(ide,["--new-window","--disable-extensions",
      "--remote-debugging-port="+codePort,"--user-data-dir",codeProfile,"--extensions-dir",path.join(run,"extensions"),codePath],{stdio:"ignore"});
    ownedProcesses.push(code);
    const codePage=await wait(async()=>(await (await fetch("http://127.0.0.1:"+codePort+"/json")).json()).find(p=>p.type==="page" && /workbench/i.test(p.url)),"isolated code editor");
    codeInspector=connectCdp(codePage.webSocketDebuggerUrl);await codeInspector.ready;
    const folder=await newExplorer("Reference material","Approved");
    const size=await prepareReviewFolder(cdp,explorerInput,folder,1);
    const {windowId,bounds}=await browser.send("Browser.getWindowForTarget",{targetId:target.id});
    if (bounds.windowState!=="normal") await browser.send("Browser.setWindowBounds",{windowId,bounds:{windowState:"normal"}});
    await browser.send("Browser.setWindowBounds",{windowId,bounds:size});
    const filename="Lighting reference.txt", contents="Key light angle 27";
    fs.writeFileSync(path.join(folder.folder,filename),contents);
    const stock=await wait(()=>{const list=candidates();
      return list.some(w=>w.Title.startsWith(codeTitle)) && list.filter(w=>["chrome","msedge"].includes(w.App)).length>=7 && list;},
      "six reference windows, issue board and actual IDE",60000);
    observations.roleCandidates=stock;
    console.log("Windows offered by the picker:",stock.length);
    const enginePid=Number(process.env.MANGOO_ROLE_ENGINE_PID);
    const engine=stock.find(w=>w.Pid===enginePid && /UE4Editor|UnrealEditor/i.test(w.App) && /LevelReview/.test(w.Title));
    if(enginePid) assert.ok(engine,"guest scratch UE project must be an eligible window");
    const browserOriginal=stock.find(w=>w.Title.startsWith(boardTitle));
    assert.ok(browserOriginal,"the original issue window is available");
    observations.browserBefore=native(browserOriginal.hwnd);
    const pageSize=()=>browser.evalJson("[Math.round(innerWidth*devicePixelRatio),Math.round(innerHeight*devicePixelRatio)]");
    const viewport=observations.viewportBefore=await pageSize();
    let board;
    const editBoard=(text,quick=false)=>explorerInput("edit",{hwnd:board.Hwnd},["-SourceItem","Current notes","-AppendText",text,
      "-TraceFile",path.join(run,"board-click-"+text.trim()+".log"),...(quick?["-QuickClick","-PeerWindow",String(folder.hwnd)]:[])]);
    async function reviewIssue() {
      await capture(boardTitle,path.basename(folder.folder));
      board=records().find(r=>r.Title.startsWith(boardTitle));
      observations.boardDefault=await wait(()=>geometry(board.Hwnd),"initial issue card");
      const ids=[board.ObjectId,records().find(r=>r.Hwnd===folder.hwnd).ObjectId];
      await wake(); await directView({cdp,click,wait},ids);
      await hit(board.Hwnd); await hit(folder.hwnd);
      if (process.env.MANGOO_ROLE_LOCATE_BEFORE_EDIT==="1") {
        await click("button","定位对象");
        await cdp.send("Input.insertText",{text:boardTitle});
        await click("#infd-menu button",board.Title);
        await hit(board.Hwnd);
        observations.explicitBoardFocus=snapshot("role-focused-issue");
        await wake(); await directView({cdp,click,wait},ids);
        await hit(board.Hwnd); await hit(folder.hwnd);
      }
      editBoard(" ready");
      assert.equal(await browser.evalJson("document.querySelector('textarea').value"),"Lighting review ready");
      const drop=await hit(board.Hwnd);
      explorerInput("drag",folder,["-DestinationWindow",String(board.Hwnd),"-SourceItem",filename,"-DropX",String(drop.x),"-DropY",String(drop.y)]);
      await wait(async()=>(await browser.evalJson("attachments")).length===1,"browser received Explorer attachment");
      assert.deepEqual(await browser.evalJson("attachments"),[{name:filename,contents}]);
      observations.boardFile=snapshot("role-board");
      explorerInput("select",folder,["-SourceItem",filename,"-TraceFile",path.join(run,"explorer-selection.log"),"-QuickClick","-PeerWindow",String(board.Hwnd)]);
      const activeSource=snapshot("role-selected-file");
      assert.equal(activeSource.foreground,folder.hwnd,"Explorer has focus before clicking directly in Chrome");
      editBoard(" checked",true);
      assert.equal(await browser.evalJson("document.querySelector('textarea').value"),"Lighting review ready checked");
      steps.push("Located the project issue among six open reference windows, edited it and attached the exact file from Explorer");
    }
    async function editProject() {
      const selected=await capture(codeTitle,...(engine?[engine.Title]:[]));
      const editor=selected.find(r=>r.Title.startsWith(codeTitle));
      if(engine) observations.engine=selected.find(r=>r.Pid===enginePid);
      observations.editorDefault=await wait(()=>geometry(editor.Hwnd),"initial code card");
      await wake(); await click("button","查看全部");
      await wait(settled,"camera settled before measuring the IDE overview");
      const beforeSize=await wait(()=>geometry(editor.Hwnd),"IDE overview");
      await cardButton(editor,"最大化窗口");
      const point=await wait(async()=>{const p=await hit(editor.Hwnd);return p.width>beforeSize.width && p;},"enlarged IDE content");
      const textLine=await wait(()=>codeInspector.evalJson(`(() => {
        const el=[...document.querySelectorAll('.view-line')].find(x=>x.textContent.includes('Review'));
        if(!el)return null;const r=el.getBoundingClientRect(),d=devicePixelRatio;
        return {x:Math.round((screenX+(outerWidth-innerWidth)/2+r.x+25)*d),y:Math.round((screenY+outerHeight-innerHeight-(outerWidth-innerWidth)/2+r.y+r.height/2)*d)};
      })()`),"visible source line in real VS Code");
      observations.ideInput={...textLine,title:await codeInspector.evalJson("document.title")};
      snapshot("role-ide-maximized");
      explorerInput("code",{hwnd:editor.Hwnd},["-DropX",String(textLine.x),"-DropY",String(textLine.y),"-AppendText","approved27"]);
      await wait(()=>fs.readFileSync(codePath,"utf8")==="Review approved27","saved real VS Code edit");
      await wake(); await cardButton(editor,"还原窗口大小");
      const restoredSize=await wait(async()=>{const p=await geometry(editor.Hwnd);return p && p.width===beforeSize.width && p.height===beforeSize.height && p;},"original working layout");
      assert.deepEqual(restoredSize.world, beforeSize.world, "restored the IDE's unscaled dimensions");
      observations.editorSizing={beforeSize,point,restoredSize};
      if(engine) {
        const engineRecord=observations.engine;
        await wake(); await cardButton(engineRecord,"最大化窗口");
        observations.enginePoint=await hit(engineRecord.Hwnd);
        explorerInput("asset-search",{hwnd:engineRecord.Hwnd},["-DropX",String(observations.enginePoint.x),"-DropY",String(observations.enginePoint.y)]);
        observations.engineSearch=snapshot("role-engine-asset-search");
        assert.equal(observations.engineSearch.active.pid,enginePid);
        explorerInput("dismiss-search",{hwnd:engineRecord.Hwnd});
        await wake(); await cardButton(engineRecord,"还原窗口大小");
        await wait(async()=>{const p=await geometry(editor.Hwnd);return p && p.width===beforeSize.width && p.height===beforeSize.height;},"editor back in its original frame");
        steps.push("Opened asset search in the original Unreal Editor project, entered a search, closed the search and restored the working layout");
      }
    }
    if (process.env.MANGOO_ROLE_ORDER==="engine-first") { await editProject(); await reviewIssue(); }
    else { await reviewIssue(); await editProject(); }
    await wake(); await click("button","查看全部");
    await wait(()=>cdp.evalJson("document.querySelectorAll('[data-window-slot]').length==="+records().length),"all enrolled applications in the overview");
    await wait(()=>cdp.evalJson("!document.querySelector('.infd-canvas[data-zooming]')"),"overview settled");
    // Leave the lower-right corner free for Unreal's project notifications.
    await cdp.evalJson("document.querySelector('.infd-map').focus()");
    for (const type of ["keyDown","keyUp"]) await cdp.send("Input.dispatchKeyEvent",
      {type, key:"Enter",code:"Enter",windowsVirtualKeyCode:13,modifiers:8});
    await wait(()=>cdp.evalJson("!!document.querySelector('.infd-minimap[data-corner=bottom-left]')"),"dock minimap opposite project notifications");
    observations.mixed=snapshot("role-applications");
    assert.equal(board.Hwnd,browserOriginal.hwnd);
    await directView({cdp,click,wait},[board.ObjectId]);
    const original=await hit(board.Hwnd);
    assert.deepEqual(await pageSize(),viewport,"Chrome kept its original viewport during enrollment");
    assert.ok(viewport[0]>0 && Math.abs(viewport[0]-original.width)<=1,"Chrome's viewport fits its 1:1 slot");
    const results=observations.composition={};
    const checkComposition=async (name,mirror) => {
      const slot=await wait(async()=>{
        const s=await geometry(board.Hwnd);
        return s && s.mirrored===mirror && s;
      },"expected composition at "+name);
      const {zoom:z,left,bottom,width,height,dpr}=slot;
      const size=24*z*dpr;
      // Two bottom corners and the page's top-right corner. This verifies the
      // real composited pixels, including Chromium's tabs and address bar.
      const controls=await cdp.evalJson(`(() => {
        const r=document.querySelector('[data-card="${slot.card}"] [data-caption-controls]').getBoundingClientRect();
        return (r.bottom-${slot.origin[1]})*devicePixelRatio;
      })()`);
      const pageProbe=Math.max(bottom-viewport[1]*z+size,bottom-height+controls+3*dpr);
      const probes=[[left+size,bottom-size],[left+width-size,bottom-size],
        [left+width-size,pageProbe],[left+width+5,bottom-size],
        [left+width-20*dpr,bottom-height+14*dpr],[left+2,bottom-size],[left+width-3,bottom-size],
        [left-3,bottom-size],[left+width+2,bottom-size]];
      const corners = [];
      if (["direct","middle","win"].includes(name) && dpr===1) {
        const radius = slot.radius;
        assert.ok(radius>=4 && radius<=24, "the document has rounded corners");
        for (let y=0; y<=radius; y++) {
          const dy=Math.max(0,radius-y-.5);
          const inset=Math.round(radius-Math.sqrt(radius*radius-dy*dy));
          for (const x of [inset-1,inset]) {
            corners.push([left+x,bottom-y-1],[left+width-1-x,bottom-y-1]);
          }
        }
      }
      const view=snapshot("role-browser-"+name,probes.concat(corners));
      const edgeSamples=view.samples.splice(probes.length);
      const source=view.windows.find(w=>w.hwnd===board.Hwnd);
      const record=results[name]={slot,source,samples:view.samples,viewport:await pageSize()};
      const context=name+": "+JSON.stringify(record);
      assert.deepEqual(record.viewport,viewport,"no page reflow "+context);
      assert.deepEqual(slot.world,original.world,"unchanged stored size "+context);
      assert.ok(Math.abs(slot.frame[0]-width)<=1 && Math.abs(slot.frame[1]-height)<=1,
        "the projected window includes its own caption with no extra strip "+context);
      for (const [current,initial] of [[width,original.width],[height,original.height],
        [slot.frame[0],original.frame[0]],[slot.frame[1],original.frame[1]]]) {
        assert.ok(Math.abs(current-initial*z)<=1.5,"whole-frame scaling "+context);
      }
      assert.deepEqual(source.client,[original.width,original.height],"unchanged native client "+context);
      const colors=[[224,0,140],[0,172,102],[112,34,255]];
      const matches=(sample,rgb)=>sample.rgb.every((c,i)=>Math.abs(c-rgb[i])<35);
      assert.equal(edgeSamples.length,corners.length);
      for (const [i,point] of edgeSamples.entries())
        assert.equal(matches(point,colors[i%2]),i%4>=2,name+" follows both corner arcs at row "+Math.floor(i/4));
      if (edgeSamples.length) record.cornerRows=edgeSamples.length/4;
      if (name==="win" || name==="middle") {
        const button=view.samples[4], initial=results.direct.samples[4];
        assert.equal(button.root,initial.root,"same native controls through "+name);
        assert.ok(button.rgb.every((v,i)=>Math.abs(v-initial.rgb[i])<=12),"the glass material stays stable through "+name);
      }
      for (const [i,color] of colors.entries()) {
        assert.ok(matches(view.samples[i],color),"browser corner "+i+" follows card "+context);
        assert.equal(view.samples[i].root,mirror?view.hostHwnd:board.Hwnd,"input owner "+context);
      }
      const outside=view.samples[3];
      assert.ok(matches(view.samples[5],colors[0]) && matches(view.samples[6],colors[1]),
        "both sides of the client meet the visible frame "+context);
      for (const point of view.samples.slice(7)) {
        assert.notEqual(point.root,board.Hwnd, "resize margins do not take input");
        assert.ok(!matches(point,colors[0]) && !matches(point,colors[1]),"the frame clips both client edges");
      }
      assert.notEqual(outside.root,board.Hwnd,"no input outside Chrome");
      assert.ok(!matches(outside,colors[1]),"no browser pixels extending past the frame "+context);
      if (mirror) {
        assert.equal(source.alpha,0,"the real Chrome window must be hidden on every monitor "+context);
      } else {
        assert.equal(source.alpha,255,"browser visible at 1:1");
        if (source.raw.Right-source.raw.Left>source.client[0] && observations.browserBefore.backdrop>=2)
          assert.equal(source.backdrop,1,"the system material cannot draw outside a clipped frame");
        else assert.equal(source.backdrop,observations.browserBefore.backdrop,"unclipped windows keep their backdrop");
        assert.equal(view.samples[4].owner, await helperPid(), "the floating window menu receives clicks above Chrome");
        assert.ok(Math.abs(source.region.Right-source.region.Left-width)<=1,"interactive region matches actual card");
        const inside=source.edge.find(p=>p.offset<0), outside=source.edge.filter(p=>p.offset>0);
        assert.equal(inside?.root,board.Hwnd,"browser receives input up to the right edge");
        assert.ok(outside.length && outside.every(p=>p.root!==board.Hwnd),"no native hit beyond the right edge");
      }
    };
    await checkComposition("direct",false);
    await browser.evalJson("(() => {window.resizes=[];addEventListener('resize',()=>resizes.push([innerWidth,innerHeight]));return true;})()");
    const mouse=(type,options)=>cdp.send("Input.dispatchMouseEvent",{type,...options});
    const scale=()=>cdp.evalJson("+document.querySelector('.infd-canvas').dataset.zoom");
    const centre=await cdp.evalJson("(() => {const r=document.querySelector('.infd-canvas').getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()");
    const pixels=await cdp.evalJson("(()=>{const b=(outerWidth-innerWidth)/2;return {x:screenX+b,y:screenY+outerHeight-innerHeight-b,d:devicePixelRatio}})()");
    const position=point=>[Math.round((pixels.x+point.x)*pixels.d),Math.round((pixels.y+point.y)*pixels.d)].map(String);
    const controls = () => cdp.evalJson(`(() => {
      const r = document.querySelector('[data-card="${original.card}"] [data-caption-controls]').getBoundingClientRect();
      return [r.width,r.height].map(Math.round);
    })()`);
    const originalControls = await controls();
    await mouse("mousePressed",{...centre,button:"middle",buttons:4,clickCount:1});
    await delay(150);
    await checkComposition("middle",false);
    await mouse("mouseReleased",{...centre,button:"middle",buttons:0,clickCount:1});
    assert.deepEqual(results.middle.slot.origin,original.origin);
    await fixtureCommand("hold-view",...position(centre));
    await wait(()=>cdp.evalJson("!!document.querySelector('.infd-canvas[data-win]')"),"Win shows directions");
    await delay(230);
    await checkComposition("win",(await geometry(board.Hwnd)).mirrored);
    assert.deepEqual(results.win.slot.origin,original.origin);
    assert.deepEqual(await controls(),originalControls,"holding Win leaves controls at the same screen size");
    for (const percent of [55,17,37]) {
      const target=percent/100;
      // Hold the modifier throughout navigation, including the edge pan.
      for (let i=0;i<6;i++) {
        const before=await scale();
        if (Math.abs(before-target)<=0.0007) break;
        const deltaY=Math.max(-500,Math.min(500,Math.round(Math.log(before/target)/.002)));
        await fixtureCommand("view-wheel",...position(centre),String(deltaY));
        await wait(async()=>Math.abs(await scale()-before)>1e-6,"wheel changes zoom");
        await delay(180);
      }
      assert.ok(Math.abs(await scale()-target)<=0.001,"reproduced "+percent+"% zoom");
      await delay(220);
      await checkComposition(String(percent),true);
      if (results[percent].slot.width >= (originalControls[0]+4)*results[percent].slot.dpr)
        assert.deepEqual(await controls(),originalControls, "controls keep their screen size at "+percent+"%");
      if (percent===55) {
        // Pan across the desktop edge and back without modifying the layout.
        // The remaining strip must be a crop, not a squeezed copy of Chrome.
        const start=results[55].slot;
        const edge=await cdp.evalJson("document.querySelector('.infd-canvas').getBoundingClientRect().right");
        const dx=Math.round(edge-start.origin[0]-start.width*.75/start.dpr);
        const held={...centre,button:"middle",buttons:4};
        await mouse("mousePressed",{...held,clickCount:1});
        try {
          await mouse("mouseMoved",{...held,x:centre.x+dx});
          const partial=await wait(async()=>{
            const s=await geometry(board.Hwnd);
            return s && Math.abs(s.origin[0]-start.origin[0]-dx)<1 && s;
          },"right edge of Chrome beyond the canvas");
          const inset=24*partial.dpr*partial.zoom;
          const y=partial.bottom-inset;
          const screenEdge=partial.left+(edge-partial.origin[0])*partial.dpr;
          assert.ok(partial.left+partial.width>screenEdge+40);
          const clipped=snapshot("role-browser-clipped",[[partial.left+inset,y],[screenEdge-inset,y]]);
          const [left,right]=clipped.samples;
          assert.deepEqual([left.root,right.root],[clipped.hostHwnd,clipped.hostHwnd],"clipped image never receives native input");
          assert.ok(left.rgb[0]>180 && left.rgb[1]<35 && left.rgb[2]>105,"left corner stays visible");
          assert.ok(right.rgb.every(c=>c>215),"white page reaches screen edge and the green right corner stays beyond it");
          assert.equal(clipped.windows.find(w=>w.hwnd===board.Hwnd).alpha,0);
          assert.deepEqual(await pageSize(),viewport,"screen-edge clipping preserves the source layout");
          observations.zoomedOut=clipped;
          await mouse("mouseMoved",held);
        } finally {
          await mouse("mouseReleased",{...held,buttons:0,clickCount:1});
        }
        await wait(async()=>Math.abs((await geometry(board.Hwnd)).origin[0]-start.origin[0])<1,"pan returned to original position");
      }
    }
    // Hold the title grip during a real pointer drag, then bring it back.
    const grip=await cdp.evalJson(`(() => {const r=document.querySelector('[data-card="${original.card}"] .infd-window-grip').getBoundingClientRect();
      return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};})()`);
    const start=results[37].slot;
    const at=(offset)=>({...grip,y:grip.y+offset,button:"left",buttons:1,modifiers:1});
    await mouse("mouseMoved",grip);
    await mouse("mousePressed",{...at(0),clickCount:1});
    try {
      for (let dy=-8;dy>=-64;dy-=8) await mouse("mouseMoved",at(dy));
      await wait(async()=>Math.abs((await geometry(board.Hwnd)).origin[1]-start.origin[1]+64)<1,"drag moved the frame 64px");
      await checkComposition("drag",true);
      await mouse("mouseMoved",at(0));
    } finally {
      await mouse("mouseReleased",{...at(0),buttons:0,clickCount:1});
    }
    await wait(async()=>Math.abs((await geometry(board.Hwnd)).origin[1]-start.origin[1])<1,"returned title to its starting point");
    await checkComposition("returned",true);
    const release={x:centre.x+49,y:centre.y-16};
    await mouse("mouseMoved",release);
    const point=[release.x,release.y];
    assert.ok(results.returned.slot.origin.every((v,i)=>point[i]>=v && point[i]<v+results.returned.slot.frame[i]),
      "the final pointer is inside the Chrome preview");
    await fixtureCommand("end-view-wheel",...position(release));
    await wait(async()=>await scale()===1, "Win release returns to native size after the edge pan and title drag");
    const restored=await hit(board.Hwnd);
    const centred=restored.origin.map((v,i)=>v+restored.frame[i]/2);
    assert.ok(Math.abs(centred[0]-centre.x)<=1 && Math.abs(centred[1]-centre.y)<=1, "the window under the pointer reaches canvas center");
    observations.returnedFocus={release,centred,centre};
    await checkComposition("restored",false);
    assert.deepEqual(await browser.evalJson("resizes"),[],"even transient canvas gestures must not resize the Chrome document");
    steps.push("Verified Chrome 55%, 17%, 37%, title drag and return to 1:1 with live pixels, input ownership, native client dimensions and no page reflow");
    const identities=records().map(r=>r.ObjectId).sort();
    await capture(codeTitle,boardTitle);
    assert.deepEqual(records().map(r=>r.ObjectId).sort(),identities);
    await wake(); await click("button","定位对象");
    await wait(()=>cdp.evalJson(`[...document.querySelectorAll('#infd-menu .overlay-menu-item-icon img')].filter(i=>i.naturalWidth>0).length>=${identities.length}`),
      "all connected applications show their own icon in search");
    observations.search=snapshot("role-search-icons");
    await cdp.send("Input.insertText",{text:boardTitle});
    await click("#infd-menu button",board.Title);
    await hit(board.Hwnd);
    editBoard(" approved");
    assert.equal(await browser.evalJson("document.querySelector('textarea').value"),"Lighting review ready checked approved");
    await wake(); await click("button","查看全部");
    await wait(()=>geometry(board.Hwnd),"board available for renaming in overview");
    await wait(()=>cdp.evalJson("!document.querySelector('.infd-canvas[data-zooming]')"),"stable overview");
    await cardButton(board,"更多操作 · "+board.Title);
    await click("#infd-menu button","复制窗口");
    const duplicate = await wait(()=>records().find(r=>r.App===board.App && !identities.includes(r.ObjectId)),
      "new independent browser window");
    assert.notEqual(duplicate.Hwnd, board.Hwnd);
    assert.ok(!stock.some(r=>r.hwnd===duplicate.Hwnd), "never select an existing browser in another profile");
    await wake(); await click("button","查看全部");
    await wait(()=>cdp.evalJson(`!!document.querySelector('.infd-canvas:not([data-zooming]) [data-window-slot="${duplicate.ObjectId}"]')`),
      "copied browser on the canvas");
    observations.copiedBrowser=snapshot("role-copied-browser");
    await click('[data-card]:has([data-window-slot="'+duplicate.ObjectId+'"]) button[aria-label^="更多操作"]');
    await click("#infd-menu button","关闭窗口");
    await wait(()=>!records().some(r=>r.Hwnd===duplicate.Hwnd),"closed the new browser");
    assert.deepEqual(records().map(r=>r.ObjectId).sort(),identities);
    assert.equal(await browser.evalJson("document.querySelector('textarea').value"),"Lighting review ready checked approved");
    steps.push("Opened a separate browser window and closed just that window without changing the editor, issue draft or original windows");
    await wake(); await click("button","查看全部");
    await wait(()=>cdp.evalJson("!document.querySelector('.infd-canvas[data-zooming]')"),"settled after closing the duplicate");
    const explorer = records().find(r=>r.Hwnd===folder.hwnd);
    const more = id => click('[data-card]:has([data-window-slot="'+id+'"]) button[aria-label^="更多操作"]');
    await more(explorer.ObjectId);
    await click("#infd-menu button","复制窗口");
    const copy = await wait(()=>records().find(r=>r.App===explorer.App && !identities.includes(r.ObjectId)),
      "second independent Explorer window");
    assert.ok(!stock.some(r=>r.hwnd===copy.Hwnd), "a copy must not adopt a different open folder");
    await wait(()=>registerFolderCopy(folder, copy.Hwnd), "both Shell views point to the same test directory");
    await wake(); await click("button","查看全部");
    await wait(async()=>await settled() && await geometry(copy.Hwnd) && await geometry(folder.hwnd),
      "both folder views are on the canvas");
    observations.folderPair=snapshot("role-folder-pair");
    await more(copy.ObjectId);
    await click("#infd-menu button","关闭窗口");
    await wait(()=>!records().some(r=>r.Hwnd===copy.Hwnd), "closed the duplicate folder");
    assert.deepEqual(records().map(r=>r.ObjectId).sort(),identities);
    await wake(); await click("button","查看全部");
    await wait(async()=>await settled() && await geometry(folder.hwnd), "the original folder remains available");
    steps.push("Opened the same directory twice and closed the new view independently");
    const cards = () => cdp.evalJson(`[...document.querySelectorAll('.infd-card[data-kind=window]')].map(c=>({
      id:c.dataset.card,title:c.ariaLabel,position:[c.style.left,c.style.top],size:[c.style.width,c.style.height]})).sort((a,b)=>a.id.localeCompare(b.id))`);
    await cardButton(board,"更多操作 · "+board.Title);
    await hover('#infd-menu[data-overlay-state=open] button',"窗口设置");
    await wait(()=>cdp.evalJson(`!!document.querySelector('#infd-menu [aria-label="窗口设置"][aria-expanded=true]') &&
      !!document.querySelector('#infd-submenu-1[data-overlay-state=open] button[aria-label="重命名…"]')`),
      "hover opens window settings without a click");
    observations.windowSettings=snapshot("role-window-settings");
    await click("#infd-submenu-1 button","重命名…");
    await click("#infd-name input");
    await cdp.send("Input.dispatchKeyEvent",{type:"keyDown",key:"a",code:"KeyA",modifiers:2,windowsVirtualKeyCode:65});
    await cdp.send("Input.dispatchKeyEvent",{type:"keyUp",key:"a",code:"KeyA",modifiers:2,windowsVirtualKeyCode:65});
    await cdp.send("Input.insertText",{text:"Lighting issue"});
    await click("#infd-name button","保存");
    await wait(async()=>(await cards()).some(c=>c.title==="Lighting issue"),"saved the issue alias");
    const originalCards=await cards();
    const originalHandles=records().map(r=>r.Hwnd).sort((a,b)=>a-b);
    await click(".shell-library-switcher-button"); await click(".library-switcher-main");
    await wait(()=>!helperPid(),"returned the entire working set");
    const released=native(board.Hwnd);
    assert.equal(released.backdrop,observations.browserBefore.backdrop,"switching libraries restores the original backdrop");
    assert.equal(released.show,2,"switching libraries minimizes the issue board");
    assert.deepEqual(released.normal,observations.browserBefore.normal,"keeps the original restore bounds");
    assert.equal(await browser.evalJson("document.querySelector('textarea').value"),"Lighting review ready checked approved");
    assert.equal(fs.readFileSync(codePath,"utf8"),"Review approved27");
    await enter();
    await wait(()=>records().length===identities.length,"automatically reconnected original work set");
    await click("button","查看全部");
    await wait(()=>cdp.evalJson("document.querySelectorAll('.infd-card[data-kind=window][data-live=true]').length==="+identities.length),"re-enter the saved review desk");
    assert.equal(await cdp.evalJson("document.querySelectorAll('.infd-card[data-kind=library]').length"),1);
    assert.deepEqual(records().map(r=>r.Hwnd).sort((a,b)=>a-b),originalHandles);
    await wake(); await click("button","查看全部");
    await wait(()=>cdp.evalJson("document.querySelectorAll('[data-window-slot]').length==="+identities.length),"all restored cards visible");
    assert.deepEqual(await cards(),originalCards);
    const returned=records().find(r=>r.Hwnd===board.Hwnd);
    await directView({cdp,click,wait},[returned.ObjectId]);
    await hit(board.Hwnd);
    assert.equal(await browser.evalJson("document.querySelector('textarea').value"),"Lighting review ready checked approved");
    observations.recollected={cards:originalCards,windows:records().map(r=>({app:r.App,title:r.Title,hwnd:r.Hwnd}))};
    const beforeClose=records();
    await Promise.race([cdp.send("Browser.close").catch(()=>{}),delay(1200)]);
    await wait(()=>app.exitCode!==null,"close the real desktop package normally");
    await wait(()=>!helperPid(),"close the native workspace helper");
    assert.equal(records().length,0);
    const closeResults=beforeClose.map(record=>{
      const restored=native(record.Hwnd), original=record.Original.Normal;
      assert.equal(restored.show,2,record.Title+" entered the second session minimized");
      assert.deepEqual(restored.normal,[original.Left,original.Top,original.Right,original.Bottom],record.Title);
      if (record.Hwnd===board.Hwnd) assert.equal(restored.backdrop,observations.browserBefore.backdrop);
      return {title:record.Title,hwnd:record.Hwnd,frame:restored.frame,backdrop:restored.backdrop};
    });
    observations.normalClose=closeResults;
    observations.roleResult={savedCode:fs.readFileSync(codePath,"utf8"),boardText:await browser.evalJson("document.querySelector('textarea').value"),
      attachments:await browser.evalJson("attachments"),released,workingWindows:identities.length,referenceWindows:6};
    steps.push("Edited and saved the source note in VS Code, switched back to the original issue, preserved identities and drafts and reopened the saved workspace");
  } catch(error) {
    if(app.exitCode===null && fs.existsSync(recordFile)) observations.roleFailure=snapshot("role-failure");
    throw error;
  } finally {
    await fixtureCommand("end-view-wheel").catch(()=>{});
    codeInspector?.close();
    for (const connection of [referenceBrowser,browser]) if(connection) {
      await Promise.race([connection.send("Browser.close").catch(()=>{}),delay(1200)]); connection.close();
    }
    for(const proc of ownedProcesses) if(proc.exitCode===null)proc.kill();
  }
}
