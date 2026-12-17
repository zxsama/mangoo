import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

export async function verifyCanvasMotion({host,target,session,pick,pickChoice,ui,until,run,glassTheme}) {
  assert.equal(process.env.USERNAME,'WDAGUtilityAccount','Use the isolated desktop');
  const {call,child}=session;
  const frame = async source => {
    await host.command('frame-of',String(source));
    return readFile(path.join(host.dir,'frame'),'utf8');
  };
  const samples = async () => (await readFile(path.join(host.dir,'samples'),'utf8')).split(',');
  if (process.argv.includes('--overview-motion')) {
    const live = process.argv.includes('--direct-client');
    const clients = await Promise.all(Array.from({length:live?3:12},(_,i)=>ui('overview-'+String(i).padStart(2,'0'))));
    await Promise.all(clients.map((c,i)=>c.command('mark-document',(live ? i===1 : i>=4 && i<8) ? 'right' : 'left')));
    const pending = call('pick',{theme:glassTheme,canvas:true});
    await until(async () => {
      try { await host.command('pick-many',String(child.pid),...clients.map(c=>c.caption)); return true; }
      catch (error) {
        if (/picker-not-found|fixture-row-not-found/.test(error.message)) return false;
        throw error;
      }
    },'pick overview clients',20000);
    const {windows} = await pending;
    assert.equal(windows.length,clients.length);
    const ids=clients.map(client=>windows.find(w=>w.title===client.caption).objectId);
    const field=await ui('background');
    await field.command('guard-field');
    await field.command('expose-for-drag');
    await host.command('mark-document','host');
    await host.command('host-box','268','163','1000','710');
    await host.command('expose-for-drag');
    await host.command('click-caption');
    await call('watchDrops',{enabled:true,theme:glassTheme});
    await call('watchZoom',{enabled:true,rect:{x:0,y:58,width:980,height:589}});
    const sync = async (dy,moving) => {
      const items=ids.map((objectId,i)=>{
        const x=22+(i%4)*235;
        if (live) {
          const y=275+(i===1?dy:0);
          const rect={x,y,width:190,height:139};
          return {objectId,rect,clip:rect,occlusions:[],controls:{x:x+56,y:y+2,width:132,height:28},
            content:{width:190,height:139},outline:i===1?2:0,radius:4,caption:true,mirror:false,moving:moving && i===1};
        }
        const y=86+Math.floor(i/4)*189+dy;
        const top=Math.max(y,58), bottom=Math.min(y+139,647);
        return {objectId,rect:{x,y,width:190,height:139},clip:{x,y:top,width:190,height:bottom-top},
          occlusions:[{x:x+110,y:y+3,width:76,height:18,radius:2}],
          content:{width:380,height:278},outline:2,radius:4,caption:true,mirror:true,moving};
      });
      const state=await call('syncCanvas',{clientRelative:true,items});
      assert.deepEqual(state.unavailable,[]);
      assert.deepEqual(state.placeholders,[]);
      assert.equal(state.outlines.length,live?1:clients.length);
      if (live) assert.deepEqual(state.mirrored,[]);
    };
    await sync(0,false);
    await delay(300);
    await host.command('sample-batch',live?'live':'overview');
    try {
      for (let i=0;i<=72;i++) {
        await sync(Math.round(84*Math.sin(Math.PI*i/18)),true);
        await delay(15);
      }
      // Release and grab the middle window repeatedly. Its two neighbors
      // must stay visible as the compositor changes destination coordinates.
      if (live) for (let i=0;i<16;i++) {
        const dy=i%2?12:-12;
        await sync(dy,true);
        await delay(24);
        await sync(dy,false);
        await delay(24);
      }
      await sync(0,false);
      await delay(120);
    } finally {
      await host.command('end-batch');
    }
    const rows=(await until(()=>readFile(path.join(host.dir,'batch.csv'),'utf8'),'overview frames'))
      .trim().split(/\r?\n/).map(line=>line.split(',').map(Number));
    const positions=new Set(rows.map(r=>r[1])).size;
    const summary={frames:rows.length,positions,leaks:rows.filter(r=>r[3]>0).length,
      brokenOutlines:rows.filter(r=>r[4]>0).length,missing:rows.filter(r=>r[1]<0 || r[2]<0).length,
      missingNeighbors:rows.filter(r=>r[5]>0).length};
    console.log(summary);
    await writeFile(path.join(run,'results.json'),JSON.stringify(summary,null,2));
    assert.ok(positions>8,'sampled a moving overview');
    assert.equal(summary.missing,0,'every frame includes the center row');
    assert.equal(summary.leaks,0,'no client or selection on the toolbar or below the canvas');
    assert.equal(summary.brokenOutlines,0,'both edges of the selected row move with its contents');
    assert.equal(summary.missingNeighbors,0,'stationary clients remain visible through every release');
    await call('close');
    return;
  }
  if (process.argv.includes('--client-matrix')) {
    const {App,HWND,Title}=JSON.parse(process.env.MANGOO_TEST_WINDOW);
    assert.ok(App && Title && Number.isSafeInteger(HWND) && HWND>0);
    const before=await frame(HWND);
    const cycle = process.argv.includes('--cycle');
    if (cycle) await host.command('host-box','288','72','1456','928');
    else await host.command('host-box','433','235','925','623');
    await host.command('expose-for-drag');
    await host.command('click-caption');
    const choice=await pickChoice({command:target.command,caption:Title},false,session,true);
    assert.equal(choice.app,App);
    assert.equal(Number(choice.sourceId.split(':')[1]),HWND);
    await host.command('expose-for-drag');
    await host.command('click-caption');
    await host.command('client-origin');
    const [x,y]=(await readFile(path.join(host.dir,'client-origin'),'utf8')).split(',').map(Number);
    const {objectId,contentSize,caption}=choice;
    if (cycle) {
      assert.equal(App.toLowerCase(), 'chrome', 'Use a disposable browser window for the hit test');
      const width=655, height=632, area={x:1,y:52,width:1438,height:867};
      await call('watchZoom',{enabled:true,rect:area});
      await call('watchDrops',{enabled:true,theme:glassTheme});
      const cycles=[];
      for (let tick=0;tick<10;tick++) {
        for (const stage of ['edge','overview','return','live']) {
          const z=stage==='overview' ? .37 : 1;
          const startX = tick % 2 ? -80 : 241;
          const rect={x:stage==='edge' ? startX : 392,y:169,width:Math.round(width*z),height:Math.round(height*z)};
          const controls={x:rect.x+rect.width-Math.round(132*z),y:rect.y+2,width:Math.round(130*z),height:Math.round(28*z)};
          const moving=stage==='overview'||stage==='return';
          const mark={x:rect.x+6,y:rect.y+6,width:20,height:20,radius:10};
          const covered=stage==='overview' && tick%2===1;
          const occlusions=covered ? [{...mark,x:mark.x+12,radius:0},mark] : moving ? [mark] : [];
          const item={objectId,rect,clip:rect,controls,content:{width,height},oversized:true,caption:true,
            moving,mirror:moving,radius:10,selectionMark:moving,occlusions};
          const reply=await call('syncCanvas',{clientRelative:true,items:[item]});
          assert.deepEqual(reply.unavailable,[]);
          assert.deepEqual(reply.placeholders,[]);
          assert.deepEqual(reply.projectedMarks,moving && !covered ? [objectId] : [],
            'project only the unobstructed check and return it to the canvas with live input');
          if (stage==='live') {
            assert.deepEqual(reply.mirrored,[]);
            await host.command('probe-clip',...[HWND,x+rect.x+rect.width,y+rect.y+rect.height-23].map(String));
            const rows=(await readFile(path.join(host.dir,'hit-area.csv'),'utf8')).trim().split(/\r?\n/).map(l=>l.split(',').map(Number));
            const bad=rows.filter(([,shape,left,right,inside,outside])=>shape===0 || right-left!==width || !inside || outside);
            console.log('restore', tick + 1, {samples:rows.length, failures:bad.length});
            cycles.push({tick,samples:rows.length,bad});
          } else await delay(45);
        }
      }
      assert.equal((await call('release',{objectId})).results[0].state,'restored');
      await until(async()=>await frame(HWND)===before,'restore client frame');
      await writeFile(path.join(run,'results.json'),JSON.stringify(cycles,null,2));
      await call('close');
      assert.ok(cycles.every(c=>c.samples>0 && !c.bad.length),'client input follows the displayed edges after every projection');
      return;
    }
    const width=contentSize.width, height=contentSize.height+caption.inset;
    const clip={x:0,y:58,width:895,height:485};
    await call('watchZoom',{enabled:true,rect:clip});
    await call('watchDrops',{enabled:true,theme:glassTheme});
    const toolbar=[x+12,y+8,864,41].map(String);
    await host.command('paint-guard',...toolbar);
    const result={app:App,before,width,height,frames:[]};
    const zoom=Math.min(.6,815/width,427/height);
    const phases=[['live',22,84,1],['edge',-58,-37,1],['zoom',20,82,zoom],
      ['smaller',109,122,zoom*.72],['restore',9,72,1]];
    if (process.argv.includes('--frame-cycle')) phases.push(['contained',24,78,1]);
    for (const [name,l,t,scale] of phases) {
      const content = name==='contained' ? {width:Math.min(width,840),height:Math.min(height,436)} : {width,height};
      const rect={x:l,y:t,width:Math.round(content.width*scale),height:Math.round(content.height*scale)};
      const moving=scale!==1;
      const item={objectId,rect,clip,content,oversized:true,caption:true,mirror:moving,moving,radius:9,occlusions:[]};
      const start=Date.now();
      let passes=0;
      const r=await until(async()=>{
        passes++;
        const reply=await call('syncCanvas',{clientRelative:true,items:[item]});
        assert.deepEqual(reply.unavailable,[]);
        return !reply.pending.includes(objectId) && reply;
      },'initial restoration of '+App);
      const time=Date.now()-start;
      assert.deepEqual(r.placeholders,[]);
      assert.deepEqual(r.mirrored,moving?[objectId]:[]);
      await delay(350);
      await host.command('inspect-guard',...toolbar,name+'-title');
      const overlap=Number((await samples()).at(-1));
      assert.equal(overlap,0,'toolbar pixels');
      const left=Math.max(l,0), top=Math.max(clip.y,t);
      const body=[Math.min(clip.width,l+rect.width)-left,Math.min(clip.y+clip.height,t+rect.height)-top];
      await host.command('inspect-mirror',...[x+left,y+top,...body].map(String),name,moving?host.initial.hwnd:String(HWND),'colors');
      const paint=await samples();
      const colors=Number(paint.pop());
      assert.ok(colors>=4,App+' '+name+' must show content inside the window');
      const policy=await frame(HWND);
      if (name==='contained') assert.equal(policy.split(',')[0],before.split(',')[0],'visible system caption restored after clipping');
      result.frames.push({name,mirror:moving,passes,time,policy,overlap,unavailable:r.unavailable.length,placeholders:r.placeholders.length,body,paint,colors});
      console.log(name,body,paint);
    }
    assert.equal((await call('release',{objectId})).results[0].state,'restored');
    await until(async()=>await frame(HWND)===before,'restore '+App+' system frame');
    result.after=await frame(HWND);
    await writeFile(path.join(run,'results.json'),JSON.stringify(result,null,2));
    await call('close');
    return;
  }
  if (process.argv.includes('--host-clip')) {
    const steam = process.argv.includes('--steam');
    const music = process.argv.includes('--player');
    const title = steam ? 'Sign in to Steam' : music ? '网易云音乐' : target.caption;
    if (!steam && !music) await target.command('paint-quadrants');
    const objectId = await pick({command:target.command,caption:title});
    const {Hwnd:source} = JSON.parse(await readFile(path.join(run,'journal/window-session.json'),'utf8')).Windows.find(w=>w.ObjectId===objectId);
    const original = await frame(source);
    const field = await ui('background');
    await field.command('guard-field');
    await field.command('expose-for-drag');
    await host.command('host-box','432','284','528','369');
    await host.command('expose-for-drag');
    await host.command('click-caption');
    await host.command('client-origin');
    const [x,y] = (await readFile(path.join(host.dir,'client-origin'),'utf8')).split(',').map(Number);
    const viewport = {x:0,y:58,width:508,height:263};
    await call('watchZoom',{enabled:true,rect:viewport});
    await call('watchDrops',{enabled:true,theme:glassTheme});
    const bands = {
      left:[x-110,y+129,18,91], right:[x+600,y+129,18,91], top:[x+180,y-107,90,12], bottom:[x+175,y+411,90,12],
      title:[x+12,y+3,475,45]
    };
    await host.command('paint-guard',...bands.title.map(String));
    const checks = [];
    async function inspect(stage) {
      const results = {};
      await host.command('exterior',stage);
      results.exterior=Number((await samples()).at(-1));
      for(const [name,box] of Object.entries(bands)){
        const owner=name==='title'?host:field;
        await owner.command('inspect-guard',...box.map(String),stage+'-'+name);
        const values=(await readFile(path.join(owner.dir,'samples'),'utf8')).split(',');
        results[name]=Number(values.at(-1));
      }
      console.log(stage,results);
      checks.push({stage,results});
    }
    await delay(350);
    await inspect('before');
    await inspect('idle');
    const [width,height] = music ? [1057,752] : steam ? [700,440] : [912,600];
    const sync = async (dx,dy,mirror=false,clip=viewport,strip=false,w=width,h=height) => {
      const rect = {x:dx,y:dy,width:w,height:h};
      const controls=strip?{x:dx+w-132,y:dy+2,width:130,height:28}:undefined;
      const item={objectId,rect,clip,controls,content:{width:w,height:h},oversized:true,caption:true,mirror,radius:9,occlusions:[]};
      const result=await call('syncCanvas',{clientRelative:true,items:[item]});
      assert.deepEqual(result.unavailable,[]);
      assert.deepEqual(result.mirrored,mirror ? [objectId] : []);
      await delay(275);
    };
    await sync(-170,0);
    await inspect('left');
    await sync(-170,0,false,{...viewport,y:30,height:viewport.height+28});
    await inspect('stale-title');
    await sync(-18,-102);
    await inspect('right');
    await sync(-20,-100,true);
    await inspect('zoom');
    await sync(viewport.width-width-1,59,false,viewport,true);
    await inspect('buttons');
    await sync(viewport.width-width+62,54,false,viewport,true);
    await inspect('cut-buttons');
    const full = {...viewport, width: viewport.width+4, height:viewport.height+9};
    await sync(full.width-width+1,56,false,full,true);
    await inspect('right-buttons');
    await sync(66-width,56,false,full,true);
    await inspect('left-buttons');
    await sync(260-width,full.y+full.height-20,false,full,true);
    await inspect('bottom-buttons');
    if (!steam && !music) {
      await sync(27,59,false,viewport,true,480,260);
      await inspect('inside');
    }
    await sync(-150,-114);
    if (!steam && !music) {
      await target.command('replace-region');
      await delay(300);
      await inspect('rebuilt');
      // A WinForms Region disables its own system frame. Return the app to
      // default framing and verify that removing its region is safe as well.
      await target.command('reset-region');
      await delay(300);
      await inspect('reset');
    }
    await host.command('root-at',String(x+220),String(y+120));
    assert.equal(await readFile(path.join(host.dir,'root-at'),'utf8'),String(source),'native body still receives input');
    assert.equal((await call('release',{objectId})).results[0].state,'restored');
    await until(async()=>await frame(source)===original,'original system frame and corners');
    await call('close');
    await writeFile(path.join(run,'results.json'),JSON.stringify(checks,null,2));
    assert.ok(checks.every(({results})=>Object.values(results).every(n=>n===0)),'host title and all exterior bands stay clear');
    return;
  }
  const zoom = process.argv.includes('--zoom-motion');
  const outline = zoom && process.argv.includes('--outline-motion');
  const peer = await ui('moving-peer');
  await target.command('mark-document','left');
  await peer.command('mark-document','right');
  await host.command('mark-document','host');
  const left = await pick(), right = await pick(peer);
  const fixed = zoom && process.argv.includes('--fixed-edge') ? await ui('pinned') : null;
  let pinned, arriving, atRest;
  if (fixed) {
    const third=await ui('entering');
    await fixed.command('mark-document','fixed');
    await third.command('mark-document','entering');
    pinned=await pick(fixed);
    arriving=await pick(third);
  }
  const field = await ui('background');
  await field.command('guard-field');
  await field.command('expose-for-drag');
  await host.command('expose-for-drag');
  await host.command('click-caption');
  await call('watchDrops',{enabled:true,theme:glassTheme});
  await call('watchZoom',{enabled:true,rect:{x:0,y:58,width:980,height:589}});
  const make = (objectId,x,y,z) => {
    const l=Math.round(500+(x-500)*z), t=Math.round(320+(y-320)*z);
    const r=Math.round(500+(x+400-500)*z), b=Math.round(320+(y+230-320)*z);
    const rect={x:l,y:t,width:r-l,height:b-t};
    const controls={x:r-132,y:t+2,width:130,height:28};
    const label = zoom && z < .94 && (objectId === left || objectId === right);
    const width = Math.min(172, rect.width - 12);
    const occlusions = label ? [{x:Math.round((l+r-width)/2),y:b-35,width,height:26,radius:7}] : [];
    return {objectId,rect,controls,clip:rect,content:{width:400,height:230},occlusions,
      outline:outline && (objectId===left || objectId===right) ? 2 : 0,
      waypoint:label ? '工作窗口 & Render' : undefined,
      radius:Math.round(10*z),caption:true,mirror:z!==1 || (!fixed && objectId===right),moving:z!==1};
  };
  const sync = async z => {
    const items=[make(left,65,70,z),make(right,535,340,z)];
    if (fixed) {
      const rect={x:664,y:95,width:212,height:132};
      items.push({objectId:pinned,rect,clip:rect,content:{width:212,height:132},occlusions:[],radius:8,caption:true});
      const edge=make(arriving,-646,345,z);
      const width=edge.rect.x+edge.rect.width;
      if (width>0) items.unshift({...edge,clip:{...edge.rect,x:0,width}});
    }
    const travel=items.find(i=>i.objectId===left).rect.x-65;
    const viewport={x:224,y:451,width:96+Math.floor(travel/4),height:56+Math.floor(travel/8)};
    const map=zoom ? {x:viewport.x+viewport.width-68,y:462,width:60,height:34} : {x:30,y:571,width:112,height:64};
    const result=await call('syncCanvas',{clientRelative:true,items,
      pan:zoom ? {dx:0,dy:0,markerOnly:true,stroke:2,viewport,blockers:[]} : undefined,
      thumbnails:[{objectId:right,rect:map,clip:map,mirror:true,minimap:true,occlusions:[]}]});
    assert.deepEqual(result.unavailable,[]);
    assert.deepEqual(result.placeholders,[]);
    assert.deepEqual(result.miniatures,[right]);
    if (outline) assert.deepEqual(result.outlines.slice().sort(),[left,right].sort());
    if (zoom) assert.equal(result.tracking,true);
    assert.deepEqual(result.projectedLabels.slice().sort(), zoom && z < .94 ? [left,right].sort() : [],
      'a roaming label is projected above each complete window');
    if (fixed) {
      assert.ok(!result.mirrored.includes(pinned));
      assert.equal(result.mirrored.includes(arriving),items.length===4);
    }
  };
  if (zoom && !fixed) {
    // Navigation labels can cut an oversized editor into dozens of DWM bands.
    const cuts = Array.from({length:6},(_,i)=>({x:12,y:84+80*i,width:164,height:32,radius:8}));
    const crowded = Array.from({length:24},(_,i)=>({x:12+Math.floor(i/12)*172,y:84+(i%12)*40,width:164,height:32,radius:8}));
    const show = async (labels,mirror,holes=cuts) => {
      const item = {objectId:left, rect:{x:-184,y:-132,width:1320,height:940},
        content:{width:1320,height:940},clip:{x:0,y:58,width:980,height:578},
        occlusions:labels ? holes : [], oversized:true, radius:10, caption:true,
        mirror, moving:labels, zoomPreview:labels};
      const result=await call('syncCanvas',{clientRelative:true,items:[item]});
      assert.deepEqual(result.unavailable,[]);
      assert.deepEqual(result.placeholders,[]);
      assert.equal(result.mirrored.includes(left),mirror);
      await delay(105);
    };
    await show(false,false);
    await delay(220);
    await host.command('sample-cutouts');
    try {
      for (let cycle=0;cycle<8;cycle++) {
        await show(true,true);
        await show(false,cycle%2===0);
      }
      await show(true,true,crowded);
      await show(false,false);
    } finally {
      await host.command('end-cutouts');
    }
    const samples = (await until(()=>readFile(path.join(host.dir,'cutouts.csv'),'utf8'),'cutout samples'))
      .trim().split(/\r?\n/).map(line=>line.split(',').map(Number));
    assert.ok(samples.length>=12 && new Set(samples.map(r=>r[1])).size===2,'observed covered and uncovered areas');
    assert.equal(samples.filter(r=>r[2]!==0).length,0,'showing edge labels never cuts across the middle of the editor');
  }
  if (zoom) {
    const item = make(left,65,70,.8);
    const check = {x:item.rect.x+5,y:item.rect.y+5,width:18,height:18,radius:9};
    const covered = {...item.occlusions[0],width:16};
    for (const blocker of [[], [covered], []]) {
      const withCheck = {...item,selectionMark:true,occlusions:[...blocker,...item.occlusions,check]};
      const result = await call('syncCanvas',{clientRelative:true,items:[withCheck]});
      assert.deepEqual(result.projectedMarks,[left]);
      assert.deepEqual(result.projectedLabels,blocker.length ? [] : [left],
        'a higher surface must mask only the part it actually covers');
    }
    // A live resize and its Escape rollback can land on different projection planes.
    for (const [width,moving] of [[400,false],[496,true],[400,false]]) {
      const rect={...item.rect,width:Math.round(width*.8)};
      const controls={...item.controls,x:item.controls.x+rect.width-item.rect.width};
      const slot={...item,rect,clip:rect,controls,moving,content:{width,height:230}};
      const result=await call('syncCanvas',{clientRelative:true,items:[slot]});
      assert.deepEqual(result.mirrored,[left]);
      await until(async()=>(await target.state()).bounds[2]===width,
        'the projected client must follow resize and cancel at width '+width);
    }
  }
  await sync(1);
  await delay(510);
  if (fixed) atRest=(await fixed.state()).bounds;
  const name=zoom?'center':'host';
  await host.command('sample-'+name,String(child.pid),outline?'outline':'plain');
  if (zoom) {
    await delay(125);
    // A wheel burst can arrive without a stationary projection frame.
    // Exercise a direct jump from two interactive clients to the overview.
    const first = fixed ? .88 : 1;
    if (fixed) await sync(first);
    for (const end of [.36,1]) {
      const start=performance.now(), from=end===1 ? .36 : first;
      const times=[];
      let ratio=0;
      while (ratio<1) {
        const before=performance.now();
        ratio=Math.min(1,(before-start)/910);
        await sync(from+(end-from)*ratio);
        times.push(Math.round(performance.now()-before));
        await delay(Math.max(1,before+15-performance.now()));
      }
      await writeFile(path.join(run,'present-'+end+'.json'),JSON.stringify(times));
      await delay(85);
      if (fixed) assert.deepEqual((await fixed.state()).bounds,atRest,'pinned window keeps native geometry');
    }
    await host.command('end-center');
  }
  const rows=(await until(()=>readFile(path.join(host.dir,name+'.csv'),'utf8'),'motion samples')).trim()
    .split(/\r?\n/).map(line=>line.split(',').map(Number));
  const visible=rows.filter(r=>r.slice(1,5).every(n=>n>=0));
  const bad=rows.length-visible.length;
  const departures=visible.map(([,a,b,c,d])=>zoom ? Math.max(Math.abs(a+d-1000),Math.abs(b+c-1000)) :
    Math.max(Math.abs(b-a-70),Math.abs(c-a-340),Math.abs(d-a-571)));
  const positions=new Set(visible.map(r=>r[1])).size;
  const peak=zoom ? Math.max(...visible.map(row=>row[1])) : 0;
  const turn=visible.findIndex(row=>row[1]===peak);
  const reversals=zoom ? visible.slice(1).filter((row,i)=>[1,2,3,4].some(column=>{
    const direction=(i<turn ? 1 : -1)*(column<=2 ? 1 : -1);
    return direction*(row[column]-visible[i][column]) < -1;
  })).length : undefined;
  const stripError = rows.reduce((max,r)=>Math.max(max,Math.abs((r[6]-r[5]) - (rows[0][6]-rows[0][5])),
    Math.abs((r[8]-r[7]) - (rows[0][8]-rows[0][7]))),0);
  const glyphError=Math.max(...rows.flatMap(row=>[9,10].map(i=>
    zoom ? row[i] : Math.abs(row[i]-row[1]-rows[0][i]+rows[0][1]))));
  const missingGlyphs=rows.filter(row=>row[9]<0 || row[10]<0).length;
  const duplicateStrips=zoom ? rows.filter(row=>row[11]!==0).length : undefined;
  const brokenMap=zoom ? rows.filter(row=>row[12]!==0).length : undefined;
  const brokenOutlines=outline ? rows.filter(row=>row[13]!==0).length : undefined;
  const summary={sample:name,frames:rows.length,positions,bad,reversals,missingGlyphs,duplicateStrips,brokenMap,brokenOutlines,
    stripError:zoom ? undefined : stripError,glyphError,max:Math.max(...departures),
    wrong:departures.filter(d=>d>1).length,settled:departures.at(-1)};
  console.log(summary);
  await writeFile(path.join(run,'results.json'),JSON.stringify(summary,null,2));
  await host.command('caption-control',String(child.pid),'2','left');
  await until(()=>session.events.find(e=>e.event==='caption' && e.objectId===left && e.phase==='menu'),
    'first click on the left document after motion');
  await call('close');
  assert.equal(missingGlyphs,0,'both collapse glyphs remain visible');
  if (!zoom) {
    assert.equal(rows.at(-1)[1]-rows[0][1],60,'captured the host through release');
    assert.ok(stripError<=1,'both physical control strips travel together');
    assert.ok(glyphError<=1,'both glyphs stay on their documents');
  }
  else {
    assert.ok(glyphError<=3,'scaled glyphs follow the top right of each document');
    assert.equal(duplicateStrips,0,'the previous caption has left its original position');
    assert.equal(brokenMap,0,'the four viewport edges and moving miniature match the document on every frame');
    if (outline) assert.equal(brokenOutlines,0,'the selection touches both sides of each document throughout the move');
    assert.ok(peak>301 && rows.at(-1)[1]===65,'zoom out and return to the original position');
    assert.equal(reversals,0,'all four edges move monotonically within each half of the zoom');
  }
  assert.ok(positions>=12 && !bad && summary.max<=1,JSON.stringify(summary));
}
