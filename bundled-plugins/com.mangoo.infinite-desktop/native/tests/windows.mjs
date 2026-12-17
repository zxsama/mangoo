import assert from 'node:assert/strict';
import {execFile, spawn, spawnSync} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const here = path.dirname(fileURLToPath(import.meta.url));
const scratch = path.resolve('.tmp/infinite-native');
await mkdir(scratch, {recursive: true});
const run = await mkdtemp(path.join(scratch, 'run-'));
const framework = path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
const helperFlag = process.argv.indexOf('--helper');
const helper = helperFlag >= 0 ? path.resolve(process.argv[helperFlag + 1]) : path.join(scratch, 'mangoo-infinite-desktop.exe');
const fixture = process.argv.includes('--window-kinds') ? path.join(run, 'fixture-' + path.basename(run) + '.exe') : path.join(scratch, 'fixture.exe');
if (helperFlag < 0) {
  assert.equal(
      spawnSync(process.execPath, [path.join(here, '../build.mjs'), helper], {stdio: 'inherit'}).status, 0);
}
assert.equal(
    spawnSync(
        path.join(framework, 'csc.exe'),
        [
          '/nologo',
          '/platform:x64',
          '/target:winexe',
          '/reference:System.Windows.Forms.dll',
          '/reference:System.Drawing.dll',
          ...['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase'].map(
              s => '/reference:' + path.join(framework, 'WPF', s + '.dll')),
          '/out:' + fixture,
          path.join(here, 'Fixture.cs'),
        ],
        {stdio: 'inherit'})
        .status,
    0);
const children = [];
const closeLaunchedWindows = [];
const title = 'Mangoo.Native.Fixture.' + path.basename(run);
async function until(action, description, timeout = 7000) {
  const end = Date.now() + timeout;
  do {
    try {
      const value = await action();
      if (value)
        return value;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'EPERM' && error.code !== 'EBUSY')
        throw error;
    }
    await delay(60);
  } while (Date.now() < end);
  throw new Error('Timed out waiting for ' + description);
}
async function ui(name, isHost = false) {
  const dir = path.join(run, name);
  await mkdir(dir);
  const caption = name === 'target' ? title : title + '.' + name;
  const executable = process.argv.includes('--navigation') && name === 'target' ? path.join(run,'CanvasSample.exe') : fixture;
  if (executable !== fixture) await copyFile(fixture,executable);
  const child = spawn(executable, [caption, dir, ...(isHost ? ['host'] : [])], {stdio: 'ignore'});
  children.push(child);
  async function state() {
    // File.Replace can briefly lock the previous snapshot on Windows.
    const snapshot = await until(() => readFile(path.join(dir, 'status'), 'utf8'), name + ' status');
    const [hwnd, pid, bounds, show, modal, ...rest] = snapshot.split('\n');
    const focus = rest.pop(), contents = rest.join('\n');
    return {hwnd, pid, bounds: bounds.split(',').map(Number), show, modal, contents, focus};
  }
  async function command(...args) {
    await rm(path.join(dir, 'done'), {force: true});
    await writeFile(path.join(dir, 'next'), args.join('\n'), 'utf8');
    await rename(path.join(dir, 'next'), path.join(dir, 'command'));
    const answer = await until(() => readFile(path.join(dir, 'done'), 'utf8'), 'fixture command ' + args[0]);
    assert.equal(answer, 'ok');
  }
  async function display() {
    const [count, monitor, dpi] = (await readFile(path.join(dir, 'display'), 'utf8')).split('\n');
    return {count: Number(count), monitor, dpi: Number(dpi)};
  }
  return {initial: await state(), state, command, caption, display, dir};
}
function start(host, stateDir = path.join(run, 'journal')) {
  const child = spawn(
      helper,
      [
        '--session', crypto.randomUUID(), '--state', stateDir, '--host-pid', host.initial.pid,
        '--host-window', host.initial.hwnd
      ],
      {stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true});
  children.push(child);
  let id = 0;
  const pending = new Map(), events = [];
  createInterface({input: child.stdout}).on('line', line => {
    const message = JSON.parse(line);
    if (message.event)
      events.push(message);
    const job = pending.get(message.id);
    if (job) {
      pending.delete(message.id);
      message.ok ? job.resolve(message.result) : job.reject(new Error(message.error));
    }
  });
  child.stdin.on('error', () => {});
  child.on('exit', (code) => {
    for (const job of pending.values())
      job.reject(new Error('helper exit ' + code + ' ' + JSON.stringify(events)));
    pending.clear();
  });
  function call(op, fields = {}) {
    return new Promise((resolve, reject) => {
      if (child.exitCode !== null) {
        reject(new Error('helper exited'));
        return;
      }
      const current = ++id;
      pending.set(current, {resolve, reject});
      child.stdin.write(JSON.stringify({id: current, op, ...fields}) + '\n');
    });
  }
  return {child, events, call};
}
const glassTheme = {background:'#17242c',foreground:'#f2f7fa',muted:'#b3c0cb',accent:'#98cde9',opacity:0.65,
  light:'#47515687',end:'#17242cb3',control:'#ffffff15',outline:'#ffffff25',focus:'#92cddb',onAccent:'#15262c',
  controlRadius:9,tightRadius:7};
async function verifyPickers(host, target, second, s) {
  const {call} = s;
  for (const variant of ['light', 'dark']) {
    const theme = variant === 'light'
        ? {background:'#eeeeee',foreground:'#19222a',muted:'#45535d',accent:'#12658c',opacity:0.66,
           control:'#ffffff86',outline:'#16364835',focus:'#12658c',onAccent:'#ffffff',controlRadius:9,tightRadius:7}
        : {background:'#25292e',foreground:'#eff1f4',muted:'#adb3bb',accent:'#92cddb',opacity:0.80,
           fontFamily:'Geist Sans, Aptos, Segoe UI Variable, Segoe UI',
           control:'#ffffff15',outline:'#ffffff25',focus:'#92cddb',onAccent:'#15262c',controlRadius:9,tightRadius:7};
    await host.command('expose-for-drag');
    await host.command('click');
    const picking = call('pick', {theme});
    // Report the fixture's actual UI assertion if the picker is closed in cleanup.
    picking.catch(() => {});
    await until(async () => {
      try {
        await target.command('probe-picker', String(s.child.pid), title, target.caption, second.caption, variant);
        return true;
      } catch (error) {
        if (error.message.includes('picker-not-found')) return false;
        throw error;
      }
    }, 'ready themed picker');
    if (variant === 'light') await call('cancelPicker');
    const {windows} = await picking;
    assert.equal(windows.length, variant === 'light' ? 0 : 2);
    for (const chosen of windows) {
      assert.equal(chosen.canPreview, false);
      assert.equal((await call('preview', {objectId: chosen.objectId})).dataUrl, null);
      await call('release', {objectId: chosen.objectId});
    }
  }
  observations.push('custom light/dark pickers: app filtering, Ctrl+F, Ctrl+A, selection review, deselection, clearing, empty state, preserved multi-selection, preview opt-out and cancellation');
}
const observations = [];
let renew;
function createShortcut(link,target) {
  const script = '$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:MANGOO_LINK); $s.TargetPath=$env:MANGOO_TARGET; $s.Save()';
  // Slow shell startup must not block renewal of the helper's lease.
  return promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{
    windowsHide:true, env:{...process.env,MANGOO_LINK:link,MANGOO_TARGET:target}
  });
}
async function exercise() {
  // PowerShell startup and Shell enumeration are synchronous. Complete these
  // independent probes before acquiring the live helper's renewable lease.
  if (process.argv.includes('--canvas')) {
    for (const script of ['shell-frames.ps1','foreground-handoff.ps1','canvas-state.ps1']) {
      assert.equal(spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass',
        '-File',path.join(here,script),'-Helper',helper],{stdio:'inherit',windowsHide:true}).status,0);
    }
  }
  const host = await ui('host', true);
  const target = await ui('target');
  const s = start(host);
  const call = s.call;
  assert.equal((await call('hello')).protocol, 1);
  await call('lease', {ttlMs: 3000});
  renew = setInterval(() => call('lease', {ttlMs: 3000}).catch(() => {}), 750);
  const other = start(host, path.join(run, 'other-profile'));
  await until(() => other.child.exitCode !== null, 'second writer rejection');
  assert.equal(other.events[0]?.error, 'workspace-in-use');
  observations.push('second writer refused');
  async function pickChoice(source = target, gesture = false, session = s, canvas = false) {
    const pending = session.call(gesture ? 'drag' : 'pick', {theme:glassTheme, canvas});
    pending.catch(error => console.error('native picker:', error.message));
    if (gesture) {
      await until(async () => {
        try {
          await source.command('drag', String(session.child.pid));
          return true;
        } catch (error) {
          if (/strip-not-found/.test(error.message))
            return false;
          throw error;
        }
      }, 'native drop strip');
      const gestureResult = await until(() => readFile(path.join(source.dir, 'drag-result'), 'utf8'), 'fixture titlebar drag');
      assert.equal(gestureResult, 'ok');
    }
    await until(async () => {
      if (session.child.exitCode !== null)
        throw new Error('picker session exited: ' + JSON.stringify(session.events));
      try {
        await source.command('pick', String(session.child.pid), source.caption);
        return true;
      } catch (error) {
        // The automation peer is visible before WPF has materialized its rows.
        if (/picker-not-found|fixture-row-not-found/.test(error.message))
          return false;
        throw error;
      }
    }, 'native picker', 12000);
    const {windows} = await pending;
    assert.equal(windows.length, 1);
    assert.equal(windows[0].title, source.caption);
    return windows[0];
  }
  async function pick(...args) { return (await pickChoice(...args)).objectId; }
  if (['--host-clip','--host-motion','--zoom-motion','--overview-motion','--client-matrix'].some(name=>process.argv.includes(name))) {
    const {verifyCanvasMotion} = await import('./canvas-motion.mjs');
    await verifyCanvasMotion({host,target,session:s,pick,pickChoice,ui,until,run,glassTheme});
    return;
  }
  if(process.argv.includes('--new-tray')) {
    assert.equal(process.env.USERNAME,'WDAGUtilityAccount');
    const hwnd=process.env.MANGOO_TEST_TRAY_HWND;
    assert.match(hwnd,/^[1-9]\d*$/);
    const app=process.env.MANGOO_TEST_MUSIC_APP;
    assert.equal(path.basename(app),'cloudmusic.exe');
    await host.command('expose-for-drag');
    await host.command('click');
    const startTime=Date.now();
    const {window}=await call('launch',{kind:'application',path:app});
    const result={elapsed:Date.now()-startTime,same:window?.sourceId.split(':')[1]===hwnd,source:window?.sourceId};
    console.log(result);
    await writeFile(path.join(run,'results.json'),JSON.stringify(result));
    await call('close');
    assert.equal(result.same,true);
    assert.equal(window.canPreview,false);
    return;
  }
  if (process.argv.includes('--tray-session')) {
    assert.equal(process.env.USERNAME,'WDAGUtilityAccount');
    const app=process.env.MANGOO_TEST_MUSIC_APP;
    assert.equal(path.basename(app),'cloudmusic.exe');
    await host.command('expose-for-drag');
    await host.command('click');
    const fields={kind:'application',path:app};
    const {window:first}=await call('launch',fields);
    assert.equal(first.app,'cloudmusic');
    assert.equal(first.canPreview,false);
    const hwnd=first.sourceId.split(':')[1];
    await call('close');
    clearInterval(renew);
    await until(()=>s.child.exitCode===0,'previous workspace stopped');
    try {
      await host.command('hide-player',hwnd);
      // A separate visit can replace the release receipt while the player
      // stays in the tray. Only the saved card should keep its identity.
      if (process.argv.includes('--intervening')) {
        const otherVisit=start(host);
        await otherVisit.call('hello');
        await otherVisit.call('lease',{ttlMs:3000});
        renew=setInterval(()=>otherVisit.call('lease',{ttlMs:3000}).catch(()=>{}),750);
        assert.deepEqual((await otherVisit.call('reconnect',{layoutKeys:[first.instanceKey]})).windows,[]);
        await pickChoice(target,false,otherVisit,true);
        await otherVisit.call('close');
        clearInterval(renew);
        await until(()=>otherVisit.child.exitCode===0,'intervening workspace stopped');
        const receipt=JSON.parse(await readFile(path.join(run,'journal','last-window-release.json'),'utf8'));
        assert.ok(!receipt.previewGrants.includes(first.instanceKey));
      }
      const next=start(host);
      await next.call('hello');
      await next.call('lease',{ttlMs:3000});
      renew=setInterval(()=>next.call('lease',{ttlMs:3000}).catch(()=>{}),750);
      assert.deepEqual((await next.call('reconnect',{layoutKeys:[first.instanceKey]})).windows,[]);
      await host.command('click');
      const begin=Date.now();
      const {window:again}=await next.call('launch',fields);
      const result={elapsed:Date.now()-begin,found:!!again,same:first.instanceKey===again?.instanceKey};
      console.log(result);
      await writeFile(path.join(run,'results.json'),JSON.stringify(result));
      assert.ok(result.same,'wake only the known matching player');
      assert.equal(again.canPreview,false);
      await next.call('close');
    } finally { await host.command('reveal-player',hwnd); }
    return;
  }
  if (process.argv.includes('--player-entry')) {
    assert.equal(process.env.USERNAME,'WDAGUtilityAccount','Use an isolated, signed-out player');
    const app = process.env.MANGOO_TEST_MUSIC_APP;
    assert.ok(app && path.basename(app).toLowerCase()==='cloudmusic.exe');
    const shortcut=path.join(run,'Music player.lnk');
    await createShortcut(shortcut,app);
    await call('watchDrops',{enabled:true,theme:glassTheme});
    await call('autoCollect',{enabled:true});
    const launch = async (name,link=false) => {
      await host.command('expose-for-drag');
      await host.command('click');
      const start = Date.now();
      const {window} = await call('launch',link ? {kind:'shortcut',path:shortcut} : {kind:'application',path:app});
      const result = {name,ms:Date.now()-start,source:window?.sourceId};
      observations.push(result);
      console.log(result);
      assert.equal(window?.app,'cloudmusic',name+' returns the main player');
      assert.ok(window.contentSize.width>800 && window.contentSize.height>450);
      assert.equal(s.events.some(e=>e.event==='collected' && e.windows.some(w=>w.sourceId===window.sourceId)),false);
      return window;
    };
    const first = await launch('initial');
    const release = async ({objectId}) => {
      assert.equal((await call('release',{objectId})).results[0].state,'restored');
      await delay(300);
    };
    await release(first);
    const again = await launch('running');
    assert.equal(again.instanceKey,first.instanceKey);
    const linked = await launch('already bound');
    assert.equal(linked.objectId,again.objectId);
    const fromLink = await launch('desktop shortcut',true);
    assert.equal(fromLink.objectId,again.objectId);
    await call('autoCollect',{enabled:false});
    await release(again);
    await host.command('minimize-player',first.sourceId.split(':')[1]);
    const minimized = await launch('minimized');
    assert.equal(minimized.instanceKey,first.instanceKey);
    assert.deepEqual(minimized.contentSize,first.contentSize);
    if (process.argv.includes('--duplicate')) {
      const {window} = await call('duplicateWindow',{objectId:minimized.objectId});
      assert.equal(window,null,'the original player cannot be returned as a new copy');
    }
    await release(minimized);
    await host.command('expose-for-drag');
    await host.command('click');
    await host.command('raise-player',first.sourceId.split(':')[1]);
    await until(async () => {
      await host.command('foreground-info');
      return (await readFile(path.join(host.dir,'foreground'),'utf8'))==='cloudmusic';
    },'activated player');
    const hwnd=first.sourceId.split(':')[1];
    async function dragFromTitle(name, expected) {
      const start=s.events.length;
      await host.command('drop-player',hwnd,String(s.child.pid));
      const receipt = await until(()=>readFile(path.join(host.dir,'drag-result'),'utf8'),'direct drop from custom title');
      assert.equal(receipt,'ok');
      const dropped = await until(()=>s.events.slice(start).find(event=>event.event==='dropped'),'custom player drag');
      const [choice] = dropped.windows;
      assert.equal(choice.instanceKey,first.instanceKey);
      assert.deepEqual(choice.contentSize,expected);
      observations.push({name,source:choice.sourceId,contentSize:choice.contentSize});
      await release(choice);
    }
    await dragFromTitle('title-drag',first.contentSize);
    await host.command('expose-for-drag');
    await host.command('click');
    await host.command('raise-player',first.sourceId.split(':')[1]);
    const manual = call('drag',{theme:glassTheme,canvas:true});
    manual.catch(()=>{});
    await until(async () => {
      try {
        await host.command('drop-player',first.sourceId.split(':')[1],String(s.child.pid),'manual');
        return true;
      } catch (error) {
        if (error.message.includes('strip-not-found')) return false;
        throw error;
      }
    },'manual drop strip for player');
    assert.equal(await until(()=>readFile(path.join(host.dir,'drag-result'),'utf8'),'manual title drag'),'ok');
    await until(async () => {
      try { await host.command('pick',String(s.child.pid),first.title); return true; }
      catch (error) {
        if (/picker-not-found|fixture-row-not-found/.test(error.message)) return false;
        throw error;
      }
    },'confirm the dragged player');
    const [confirmed] = (await manual).windows;
    assert.equal(confirmed.instanceKey,first.instanceKey);
    assert.deepEqual(confirmed.contentSize,first.contentSize);
    observations.push({name:'manual-strip',source:confirmed.sourceId});
    await release(confirmed);
    if (process.argv.includes('--maximized')) {
      await host.command('expose-for-drag');
      await host.command('click');
      await host.command('raise-player',hwnd);
      try {
        await host.command('maximize-player',hwnd);
        await delay(500);
        await dragFromTitle('maximized-drag',first.contentSize);
      } finally { await host.command('restore-player',hwnd); }
    }
    if (process.argv.includes('--hidden')) {
      try {
        await host.command('hide-player', hwnd);
        const hidden = await launch('hidden',true);
        assert.equal(hidden.instanceKey,first.instanceKey);
        assert.deepEqual(hidden.contentSize,first.contentSize);
        await release(hidden);
      } finally { await host.command('reveal-player', hwnd); }
    }
    await call('close');
    await writeFile(path.join(run,'results.json'),JSON.stringify(observations,null,2));
    return;
  }
  if (process.argv.includes('--folder-windows')) {
    assert.equal(process.env.USERNAME, 'WDAGUtilityAccount', 'Use the isolated Windows desktop');
    const paths = ['material', 'lighting'].map(folder => path.join(run, folder, 'Reference'));
    await Promise.all(paths.map(folder => mkdir(folder, {recursive:true})));
    await host.command('expose-for-drag');
    await host.command('click');
    const launch = async folder => (await call('launch', {kind:'folder', path:folder, groupWindow:true})).window;
    const started = await Promise.all(paths.map(launch));
    started.push(await launch(paths[0]));
    const expected = [...paths, paths[0]];
    assert.ok(started.every(w => w?.objectId && w.instanceKey && w.sourceId), 'three independent Explorer views');
    for (const key of ['objectId', 'instanceKey', 'sourceId'])
      assert.equal(new Set(started.map(w=>w[key])).size, 3, key+' is unique');
    const check = async index => {
      const {target} = await call('windowTarget', {objectId:started[index].objectId});
      assert.equal(target?.kind, 'folder', 'the view still has its own target: '+index);
      assert.equal(path.resolve(target.path).toLowerCase(), expected[index].toLowerCase());
    };
    await Promise.all(started.map((_, i)=>check(i)));
    await call('closeWindow', {objectId:started[0].objectId});
    await until(()=>s.events.some(e=>e.objectId===started[0].objectId && e.state==='closed'), 'one view closed');
    for (const i of [1,2]) {
      await check(i);
      await call('closeWindow', {objectId:started[i].objectId});
    }
    observations.push('Same-named directories and a second view of one directory restore and close independently');
    await call('close');
    await writeFile(path.join(run,'results.json'), JSON.stringify(observations, null, 2));
    console.log(JSON.stringify({run, observations}, null, 2));
    return;
  }
  if (process.argv.includes('--targets')) {
    const folder = path.join(run,'Workspace');
    await mkdir(path.join(folder,'Workspace folder'),{recursive:true});
    const targetFile = path.join(folder,'Workspace app.exe');
    await copyFile(fixture,targetFile);
    await createShortcut(path.join(folder,'Workspace link.lnk'),targetFile);
    for (const [kind,caption,name] of [
      ['folder','选择文件夹','Workspace folder'],['application','选择应用程序','Workspace app.exe'],['shortcut','选择快捷方式','Workspace link.lnk']
    ]) {
      await host.command('expose-for-drag');
      await host.command('click');
      const choice = call('target',{kind,theme:glassTheme});
      choice.catch(()=>{});
      const probe = spawn('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',
        path.resolve('tests/infinite-desktop/infinite-desktop-target-picker.ps1'),String(s.child.pid),caption,folder,name,
        path.join(target.dir,kind+'.png'),...(kind === 'folder' ? ['-CheckEditMenu'] : [])],
        {windowsHide:true,stdio:['ignore','ignore','inherit']});
      children.push(probe);
      assert.equal(await new Promise(resolve=>probe.on('exit',resolve)),0);
      assert.equal((await choice).path,path.join(folder,name));
      observations.push('Trusted '+kind+' chooser: filter, keyboard and explicit selection');
    }
    await call('close');
    await writeFile(path.join(run,'results.json'),JSON.stringify(observations,null,2));
    console.log(JSON.stringify({run,observations},null,2));
    return;
  }
  if (process.argv.includes('--auto')) {
    assert.equal(process.env.USERNAME,'WDAGUtilityAccount','Use the isolated Windows desktop');
    const arrivals = () => s.events.filter(e=>e.event==='collected');
    const get = title => until(()=>arrivals().find(e=>e.windows[0].title===title),'collect '+title);
    await host.command('expose-for-drag');
    await host.command('quick-click');
    await target.command('group-tab');
    await call('autoCollect',{enabled:true});
    await delay(650);
    assert.equal(arrivals().length,0,'the launch snapshot is left untouched');
    await target.command('detach-tab');
    const detached=(await get(target.caption)).windows[0];
    assert.ok(detached.caption && !detached.canPreview);
    const other=await ui('other-editor');
    const owner=(await get(other.caption)).windows[0];
    assert.notEqual(owner.objectId,detached.objectId);
    const rect = {x:110,y:150,width:450,height:330};
    const primary = {objectId:owner.objectId,rect,clip:rect,occlusions:[],radius:8,caption:true};
    assert.deepEqual((await call('syncCanvas',{items:[primary]})).unavailable,[]);
    await other.command('split-document');
    const split = await get(other.caption+' split');
    assert.notEqual(split.windows[0].objectId,owner.objectId);
    assert.notEqual(split.windows[0].instanceKey,owner.instanceKey);
    await other.command('hide-document');
    await until(()=>s.events.some(e=>e.objectId===split.windows[0].objectId && e.state==='closed'),'hidden tool window removed');
    await other.command('show-document');
    const reopened=await until(()=>arrivals().find(e=>e.windows[0].instanceKey===split.windows[0].instanceKey &&
      e.windows[0].objectId!==split.windows[0].objectId),'new enrolment when showing the same HWND');
    await other.command('close-document');
    await until(()=>s.events.some(e=>e.objectId===reopened.windows[0].objectId && e.state==='closed'),'released reopened window');
    await other.command('dialog');
    const settings = await get(other.caption+' dialog');
    assert.equal(settings.ownerId,owner.objectId);
    const box = {x:145,y:180,width:330,height:210};
    const dialog = {objectId:settings.windows[0].objectId,rect:box,clip:box,occlusions:[],radius:8,caption:true};
    assert.deepEqual((await call('syncCanvas',{items:[dialog,{...primary,occlusions:[box]}]})).unavailable,[]);
    await delay(320);
    await other.command('modal-input','123');
    await until(async()=>(await readFile(path.join(other.dir,'modal-input'),'utf8')).includes('123'),'settings accepts input');
    await other.command('end-dialog');
    await until(()=>s.events.some(e=>e.objectId===dialog.objectId && e.state==='closed'),'remove closed settings');
    assert.deepEqual((await call('syncCanvas',{items:[primary]})).unavailable,[]);
    await other.command('hide-main');
    const stateForOwner = state => s.events.filter(e=>e.event==='state' && e.objectId===owner.objectId && e.state===state);
    await until(()=>stateForOwner('minimized').length, 'tray hides the main window into the dock');
    await call('syncCanvas',{items:[primary]});
    await call('syncCanvas',{items:[]});
    await delay(2800);
    assert.equal(stateForOwner('minimized').length,1);
    assert.ok(!s.events.some(e=>e.objectId===owner.objectId && e.state==='closed'));
    const restoreOwner = async () => {
      assert.deepEqual((await call('syncCanvas',{items:[primary]})).unavailable,[]);
      await until(async()=>{
        try { await other.command('check-visible'); return true; }
        catch(error) { if (!/main-window-hidden/.test(error.message)) throw error; }
      },'dock restore reopens the same main window');
      assert.deepEqual((await call('syncCanvas',{items:[primary]})).unavailable,[]);
    };
    await restoreOwner();
    await call('syncCanvas',{items:[]});
    await other.command('hide-main');
    await until(()=>stateForOwner('minimized').length===2, 'offscreen player is also retained in the dock');
    await delay(2800);
    assert.ok(!s.events.some(e=>e.objectId===owner.objectId && e.state==='closed'));
    await restoreOwner();
    await other.command('decline-close');
    await call('closeWindow',{objectId:owner.objectId});
    await until(async()=>await readFile(path.join(other.dir,'declined'),'utf8')==='kept','ordinary close may be cancelled');
    assert.deepEqual((await call('syncCanvas',{items:[primary]})).unavailable,[]);
    await other.command('check-visible');
    observations.push('A tray-hidden main window retained its binding, was restored from the dock and could decline a close request');
    await call('release',{objectId:detached.objectId});
    assert.equal(s.events.findLast(e=>e.objectId===detached.objectId && e.event==='state')?.state, 'released',
      'a release is distinct from restoring a maximized card');
    await delay(800);
    assert.equal(arrivals().length,5,'no repeat collection after release, resize or focus changes');
    await call('autoCollect',{enabled:false});
    const paused=await ui('opened-while-paused');
    await call('autoCollect',{enabled:true});
    await delay(800);
    assert.ok(!arrivals().some(e=>e.windows[0].title===paused.caption));
    const resumed=await ui('opened-after-resume');
    await get(resumed.caption);
    assert.equal(arrivals().length,6);
    await call('close');
    observations.push('Initial baseline, simulated group detachment, independent same-process document, owned modal with input, release, pause and resume');
    await writeFile(path.join(run,'results.json'),JSON.stringify(observations,null,2));
    console.log(JSON.stringify({run,observations},null,2));
    return;
  }
  if (process.argv.includes('--fullscreen')) {
    assert.equal(process.env.USERNAME,'WDAGUtilityAccount','Use the isolated Windows desktop');
    const objectId = await pick();
    const second = await ui('second');
    const otherId = await pick(second);
    await host.command('fullscreen-host');
    await host.command('expose-for-drag');
    await host.command('quick-click');
    await host.command('activation-background');
    const [x,y,w,h] = (await readFile(path.join(host.dir,'client-bounds'),'utf8')).split(',').map(Number);
    const rect = {x:x+28,y:y+h-360,width:460,height:360};
    const items = [{objectId,rect,clip:rect,occlusions:[]}];
    const coverage = async (name,foreground,rightSurface = host) => {
      await delay(360);
      await host.command('taskbar-coverage');
      const [left,right,tray,active,topmost] = (await readFile(path.join(host.dir,'coverage'),'utf8')).split(',');
      observations.push({name,left,right,tray,active,topmost});
      await writeFile(path.join(run,'results.json'),JSON.stringify(observations,null,2));
      if (foreground) {
        assert.equal(active,foreground.initial.hwnd);
        assert.equal(left,target.initial.hwnd,'editor fills the taskbar area');
        assert.equal(right,rightSurface.initial.hwnd,'canvas or second editor fills the taskbar area');
      } else assert.equal(right,tray,'normal taskbar after exiting fullscreen');
      assert.equal(topmost,'0','no global topmost flag');
    };
    await call('fullscreen',{enabled:true});
    assert.deepEqual((await call('syncCanvas',{items})).mirrored,[]);
    await coverage('host',host);
    const otherRect = {...rect, x: x + w - rect.width - 28};
    await call('syncCanvas',{items:[...items,{objectId:otherId,rect:otherRect,clip:otherRect,occlusions:[]}]});
    await coverage('two live clients',host,second);
    await call('syncCanvas',{items});
    await coverage('one client leaves',host);
    for (let i=0; i<3; i++) {
      await target.command('click');
      await coverage('editor',target);
      await host.command('quick-click');
      await coverage('return',host);
    }
    const open = call('pick',{theme:glassTheme,canvas:true});
    await until(async () => {
      try { await target.command('outside-picker', String(s.child.pid), host.initial.hwnd, 'fullscreen'); return true; }
      catch (error) { if (/picker-not-found/.test(error.message)) return false; throw error; }
    }, 'fullscreen picker above the canvas without exposing the taskbar');
    assert.deepEqual((await open).windows, []);
    await coverage('dismiss-picker',host);
    await host.command('screen','primary');
    await call('fullscreen',{enabled:false});
    await call('syncCanvas',{items:[]});
    await coverage('exit');
    await call('close');
    return;
  }
  if (process.argv.includes('--focus-surface')) {
    assert.equal(process.env.USERNAME,'WDAGUtilityAccount','Use the isolated Windows desktop');
    const read = async (window,name) => (await readFile(path.join(window.dir,name),'utf8')).split(',').map(Number);
    const objectId = await pick();
    const peer = await ui('selected-neighbor');
    await peer.command('mark-document','right');
    const neighbor = await pick(peer);
    await host.command('maximize');
    await host.command('expose-for-drag');
    await host.command('activation-background');
    const [x,y,w,h] = await read(host,'client-bounds');
    const rect = {x:x+28,y:y+85,width:460,height:360};
    const item = {objectId,rect,clip:rect,occlusions:[]};
    const side = {x:x+556,y:rect.y,width:324,height:266};
    const check = {x:side.x+6,y:side.y+6,width:20,height:20,radius:10};
    const selected = {objectId:neighbor,rect:side,clip:side,mirror:true,selectionMark:true,occlusions:[check]};
    await call('watchDrops',{enabled:true,theme:glassTheme});
    const first = await call('syncCanvas',{items:[item,selected]});
    assert.deepEqual(first.projectedMarks,[neighbor]);
    await delay(200);
    await target.command('sample-switches',host.initial.pid,String(x+605),String(y+64),String(side.x+170));
    const switches = (await readFile(path.join(target.dir,'activation.csv'),'utf8')).trim().split(/\r?\n/)
      .map(row=>row.split(',').slice(1).map(Number));
    const place = async (dx,moving) => {
      const frame = {...rect,x:rect.x+dx};
      const controls = {x:frame.x+frame.width-135,y:frame.y+1,width:135,height:28};
      const reply = await call('syncCanvas',{items:[{...item,rect:frame,clip:frame,controls,caption:true,moving}]});
      assert.deepEqual(reply.unavailable,[]);
      assert.deepEqual(reply.mirrored,[]);
    };
    await place(0,false);
    await delay(180);
    await target.command('sample-landing',String(s.child.pid));
    for (let i=0;i<8;i++) {
      // Release with an additional delta after the last delivered move.
      await place(12,true);
      await delay(27);
      await place(72,false);
      await delay(31);
    }
    const landing = (await until(()=>readFile(path.join(target.dir,'landing.csv'),'utf8'),'caption drop frames'))
      .trim().split(/\r?\n/).map(row=>row.split(',').map(Number));
    assert.ok(new Set(landing.map(row=>row[10])).size>=3,'sampled the initial, drag and release positions');
    assert.ok(landing.every(row=>row[9] && Math.abs(row[7]-landing[0][7])<=1),
      'the backing never extends past the visible title controls while dropping the editor');
    await call('syncCanvas',{items:[item]});
    await call('watchDrops',{enabled:false});
    const top = 50;
    await call('watchZoom',{enabled:true,rect:{x:0,y:top,width:w,height:h-top}});
    await call('watchZoom',{enabled:false});
    const choosing = call('pick',{theme:glassTheme,canvas:true});
    await delay(500);
    const during = await call('syncCanvas',{items:[item]});
    await host.command('layer-of',target.initial.hwnd);
    const layer = await read(host,'layer');
    await until(async () => {
      try { await target.command('outside-picker',String(s.child.pid),host.initial.hwnd); return true; }
      catch(error) { if (/picker-not-found/.test(error.message)) return false; throw error; }
    },'click the workspace outside its native picker');
    const [l,t,r,b] = await read(target,'picker-bounds');
    const offset = [(l+r-w)/2-x,(t+b-h-top)/2-y];
    assert.deepEqual((await choosing).windows,[]);
    await call('close');
    await writeFile(path.join(run,'results.json'), JSON.stringify({switches,layer,during,offset,landing},null,2));
    assert.deepEqual(during.mirrored, [],'Opening the collector leaves the editor live');
    assert.notEqual(layer[1],0,'The editor stays visible');
    assert.ok(offset.every(n=>Math.abs(n)<=1),'Native picker is centered in the canvas');
    assert.ok(switches.every(([total,hits,painted,black,activated])=>total && activated && !black && painted===total),
      'The desktop compositor keeps the window visible across focus changes');
    assert.ok(switches.every(([total,,,,,visible])=>total===visible),
      'Activating the editor never raises the host above the selected neighbor');
    return;
  }
  if (process.argv.includes('--navigation')) {
    assert.equal(process.env.USERNAME,'WDAGUtilityAccount','Use the isolated Windows desktop');
    const objectId = await pick();
    await host.command('expose-for-drag'); await host.command('click-caption');
    const [x,y] = host.initial.bounds;
    const rect = {x:x+65,y:y+85,width:460,height:360};
    const sync = (overrides={})=>call('syncCanvas',{items:[{objectId,rect,clip:rect,occlusions:[],...overrides}]});
    const command = async state => {
      await until(()=>s.events.some(e=>e.objectId===objectId && e.state===state),state);
      assert.equal(s.events.filter(e=>e.objectId===objectId && e.state===state).length,1);
      observations.push(state);
      s.events.length=0;
    };
    await sync();
    await target.command('click');
    await until(async()=>(await target.state()).focus==='foreground','initial focus');
    await target.command('wheel-document');
    await call('watchZoom',{enabled:true,rect:{x:0,y:30,width:900,height:600}});
    await target.command('win-wheel');
    const wheel = await until(()=>s.events.find(e=>e.event==='zoomWheel'),'native Win + wheel');
    assert.equal(wheel.deltaY,120);
    assert.equal(wheel.held,true);
    await until(()=>s.events.some(e=>e.event==='zoomWheel' && e.end),'native Win release');
    await until(()=>s.events.some(e=>e.event==='navigation' && !e.modifier),'dismiss Win navigation');
    assert.deepEqual(s.events.filter(e=>e.event==='navigation').map(e=>e.modifier),[true,false]);
    assert.ok(wheel.x>65 && wheel.x<150 && wheel.y>55 && wheel.y<155);
    await delay(420);
    await target.command('wheel-line');
    assert.equal(await readFile(path.join(target.dir,'first-line'),'utf8'),'0');
    await target.command('foreground-info');
    const foreground = await readFile(path.join(target.dir,'foreground'),'utf8');
    const afterWheel = await until(target.state, 'fixture status after Win release');
    assert.equal(afterWheel.focus,'foreground','Win release should leave the target in focus, got '+foreground);
    observations.push(wheel);
    s.events.length=0;
    await target.command('win-pan','12','-6');
    const pan = await until(()=>s.events.find(e=>e.event==='zoomWheel' && e.pan==='end'),'Win + middle drag completes');
    const startPan = s.events.find(e=>e.pan==='start');
    assert.deepEqual([pan.x-startPan.x,pan.y-startPan.y],[72,-36]);
    assert.equal(s.events.filter(e=>e.pan==='end').length,1);
    assert.equal(s.events.some(e=>e.deltaY),false);
    await delay(400);
    assert.equal((await target.state()).focus,'foreground','Win pan does not open Start or activate the host');
    observations.push({pan});
    const winClick = async (surface,side,drag=false) => {
      s.events.length=0;
      await surface.command('win-click',String(rect.x+85),String(rect.y+93),side,...(drag ? ['drag'] : []));
      await delay(360);
      const entries = s.events.filter(e=>e.event==='caption' && e.phase==='enter');
      assert.deepEqual(entries.map(e=>e.objectId),drag ? [] : [objectId]);
      assert.equal((await surface.state()).focus,'foreground','Win release should not open Start');
      assert(!s.events.some(e=>e.event==='zoomWheel'), 'no wheel gesture or recenter on key-up');
      assert.deepEqual(s.events.filter(e=>e.event==='navigation').map(e=>e.modifier),[true,false]);
    };
    await winClick(target,'left');
    await sync({mirror:true});
    await until(async()=>(await host.state()).focus==='foreground','workspace owns the projection');
    await winClick(host,'right');
    await winClick(host,'left',true);
    await sync();
    await target.command('click');
    await until(async()=>(await target.state()).focus==='foreground','live editor after Win click');
    observations.push('Win+left click enters the exact live or projected client, never a drag');
    async function holdAndProject(zoomPreview) {
      s.events.length=0;
      const gesture=target.command('win-wheel','1','hold');
      await until(()=>s.events.some(e=>e.event==='zoomWheel' && e.held),'wheel press over editor');
      await sync({mirror:true,zoomPreview});
      await gesture;
      await until(()=>s.events.some(e=>e.event==='zoomWheel' && e.end),'release while projected');
      if (zoomPreview)
        assert.equal((await target.state()).focus,'foreground','the visible preview retains the caret during a peek');
      else await until(async()=>(await host.state()).focus==='foreground','a persistent overview gives the keyboard to the host');
    }
    await holdAndProject(false);
    await sync();
    await target.command('click');
    await until(async()=>(await target.state()).focus==='foreground','working in the editor again');
    await holdAndProject(true);
    await sync();
    await until(async()=>(await target.state()).focus==='foreground','the live editor resumes after the 1:1 return');
    observations.push('editor resumes input after zoom');
    await holdAndProject(true);
    await delay(1200);
    assert.equal((await target.state()).focus, 'foreground', 'a delayed 1:1 frame must not transfer the caret to the host');
    const neighbor = await ui('unrelated');
    await until(async () => {
      await neighbor.command('expose-for-drag');
      try { await neighbor.command('click'); return true; }
      catch (error) {
        if (!/fixture-editor-obstructed/.test(error.message)) throw error;
        return false;
      }
    }, 'the independent fixture is ready to receive its first click');
    await until(async()=>(await neighbor.state()).focus==='foreground','other app owns focus');
    await sync();
    assert.equal((await neighbor.state()).focus,'foreground','the zoom return never reactivates a background app');
    for (const surface of [target, host]) {
      s.events.length=0;
      await surface.command('background-win-wheel',neighbor.initial.hwnd);
      const input = await until(()=>s.events.find(e=>e.event==='zoomWheel'),'Win + wheel over inactive workspace');
      assert.equal(input.deltaY,120);
      await until(()=>s.events.some(e=>e.event==='zoomWheel' && e.end),'Win release over inactive workspace');
      assert.equal(s.events.filter(e=>e.event==='zoomWheel' && e.end).length,1);
      await delay(420);
      assert.equal((await until(neighbor.state,'other app status')).focus,'foreground','quick right Win release must not open Start or activate the workspace');
      observations.push({background:surface===host?'canvas':'window',input});
    }
    await neighbor.command('exit');
    await until(() => children.find(c=>c.pid === Number(neighbor.initial.pid))?.exitCode != null, "other app closed");
    await sync();
    await delay(250);
    await target.command('click');
    await until(async()=>(await target.state()).focus==='foreground','editor is previous switcher entry');
    await delay(260);
    await host.command('expose-for-drag'); await host.command('click-caption');
    await until(async()=>(await host.state()).focus==='foreground','canvas foreground before Alt+Tab');
    await delay(300);
    s.events.length=0;
    await host.command('switch-last');
    await command('locate');
    observations.push('Alt+Tab located the live editor');
    await call('watchZoom',{enabled:false});
    await target.command('maximize');
    await command('maximized');
    await sync({maximized:true});
    await until(async()=>(await target.state()).show==='Normal','native restore into full card');
    await target.command('maximize');
    await command('restored');
    await sync();
    await target.command('minimize');
    await command('minimized');
    await sync();
    assert.equal((await target.state()).show,'Minimized','a stale slot cannot reopen the editor');
    await call('focusCanvas',{objectId});
    await until(async()=>(await target.state()).show==='Normal','explicit entry resumes the editor before the dock acknowledgement');
    s.events.length=0;
    await target.command('minimize');
    await command('minimized');
    await call('syncCanvas',{items:[]});
    await delay(250);
    assert.equal((await until(target.state, 'minimized fixture status')).show,'Minimized');
    await target.command('taskbar');
    await command('locate');
    await sync();
    await host.command('expose-for-drag'); await host.command('click-caption');
    await sync({mirror:true});
    await delay(400);
    await target.command('empty-restore');
    await sync({mirror:true});
    await until(async()=>(await target.state()).bounds[2] > 160, 'parked normal HWND recovered from minimized geometry');
    assert.equal((await host.state()).focus, 'foreground', 'automatic repair keeps the canvas active');
    await sync();
    await target.command('quick-click');
    await until(async()=>(await target.state()).focus==='foreground', 'recovered client accepts input');
    await host.command('expose-for-drag'); await host.command('click-caption');
    await sync({mirror:true});
    await delay(400);
    await target.command('taskbar');
    await command('locate');
    await sync();
    await target.command('preview-sibling');
    await host.command('expose-for-drag'); await host.command('click-caption');
    await sync({mirror:true});
    await delay(450);
    await host.command('taskbar-preview',target.caption);
    await command('locate');
    observations.push({thumbnail:await readFile(path.join(host.dir,'preview-surface'),'utf8')});
    await sync();
    const controls = {x:rect.x+316,y:rect.y+4,width:138,height:28};
    const verifyStrips = async (options, expected) => {
      await sync({caption:true,controls,oversized:true,...options});
      const wanted = expected.map(r=>[r.x,r.y,r.width,r.height].join(',')).sort();
      await until(async () => {
        await host.command('caption-bounds', String(s.child.pid));
        const rows = (await readFile(path.join(host.dir,'caption-bounds'),'utf8')).trim().split(/\r?\n/).filter(Boolean).sort();
        return rows.length===wanted.length && wanted.every((v,i)=>rows[i]===v);
      }, 'frosted caption is physically cropped at '+JSON.stringify(expected));
    };
    for (const clip of [controls, {...controls,width:92}, {...controls,x:controls.x+48,width:90},
        {...controls,y:controls.y+12,height:16}, controls]) {
      await verifyStrips({clip},[clip]);
    }
    observations.push('Clipped and restored the actual caption surface at both sides and the top of the viewport');
    const left = {...controls,width:46}, middle = {...left,x:controls.x+46}, right = {...left,x:controls.x+92};
    await verifyStrips({occlusions:[{...controls,width:92}]},[right]);
    await verifyStrips({mirror:true,occlusions:[middle]},[left,right]);
    await verifyStrips({mirror:true,occlusions:[controls]},[]);
    await verifyStrips({mirror:true},[controls]);
    observations.push('Physical glass stays clear of front cards, even when the middle of a projected strip is covered');
    await sync();
    assert.equal((await call('release',{objectId})).results[0].state,'restored');
    await call('close');
    await writeFile(path.join(run,'results.json'),JSON.stringify(observations,null,2));
    console.log(JSON.stringify({run,observations},null,2));
    return;
  }
  const steam = process.argv.includes('--steam');
  if (process.argv.includes('--rejoin-projection')) {
    assert.equal(process.env.USERNAME, 'WDAGUtilityAccount', 'isolated Windows desktop only');
    const music = process.argv.includes('--player');
    if (!music && !steam) await target.command('paint-quadrants');
    await pick(music || steam ? {command:target.command,caption:music ? '网易云音乐' : 'Sign in to Steam'} : target);
    await call('close');
    clearInterval(renew);
    await until(()=>s.child.exitCode===0,'previous workspace stopped');
    const receipt = path.join(run,'journal','last-window-release.json');
    const [key] = JSON.parse(await readFile(receipt,'utf8')).previewGrants;
    assert.ok(key);
    // A layout can outlive the last session receipt, including its screenshot grant.
    await rename(receipt,receipt+'.prior');
    const next = start(host);
    await next.call('hello');
    await next.call('lease',{ttlMs:3000});
    renew = setInterval(()=>next.call('lease',{ttlMs:3000}).catch(()=>{}),750);
    const {windows} = await next.call('reconnect',{layoutKeys:[key]});
    assert.equal(windows.length,1);
    const [{objectId,instanceKey,canPreview,sourceId}] = windows;
    assert.equal(instanceKey,key);
    assert.equal(canPreview,false);
    await host.command('maximize');
    await host.command('expose-for-drag');
    const [x,y,w,h] = (await until(async()=> {
      const state = await host.state();
      return state.show === 'Maximized' && state;
    },'maximized fixture host')).bounds;
    const viewport = {x:x+55, y:y+86, width:w-120, height:h-150};
    const [width,height] = music ? [1144,896] : steam ? [700,440] : [540,384];
    assert.ok(viewport.width >= width && viewport.height >= height, 'test display must fit the 1:1 source');
    const frames = [];
    const guards = {
      right: {x:viewport.x+viewport.width+2, y:viewport.y+40, width:12, height:90},
      bottom: {x:viewport.x+40, y:viewport.y+viewport.height+2, width:90, height:12}
    };
    const args = r => [r.x,r.y,r.width,r.height].map(String);
    const readGuard = async (edge, prefix) => {
      await host.command('inspect-guard',...args(guards[edge]),prefix+'-'+edge);
      return (await readFile(path.join(host.dir,'samples'),'utf8')).split(',');
    };
    // A live source can cast a shadow past its client. Measure the bare
    // host before placing it, with a distinct color even under a white app.
    const baseline = {};
    for (const [edge,region] of Object.entries(guards)) {
      await host.command('paint-guard',...args(region));
      baseline[edge] = await until(async () => {
        const pixels = await readGuard(edge,'before');
        return pixels.at(-1)==='0' && pixels;
      },edge+' reference band fully visible');
    }
    async function check(name, scale, dx=0, dy=0, size={width,height}) {
      const rect = {x:viewport.x+dx,y:viewport.y+dy,width:Math.round(size.width*scale),height:Math.round(size.height*scale)};
      const clip = {x:Math.max(viewport.x,rect.x), y:Math.max(viewport.y,rect.y)};
      clip.width = Math.min(rect.x+rect.width, viewport.x+viewport.width)-clip.x;
      clip.height = Math.min(rect.y+rect.height, viewport.y+viewport.height)-clip.y;
      const thumbnail = {x:x+w-204,y:y+h-140,width:144,height:96};
      const moving = !!dx || !!dy;
      const mirror = scale!==1 || (moving && name!=='guarded-drag');
      const result = await next.call('syncCanvas',{items:[{objectId,rect,clip,content:size,
        caption:true,mirror,radius:9,occlusions:[],moving}],
        thumbnails:[{objectId,rect:thumbnail,clip:thumbnail,occlusions:[],mirror:true,minimap:name==='minimap'}]});
      assert.deepEqual(result.unavailable,[]);
      assert.deepEqual(result.miniatures,[objectId]);
      const projected = mirror || name==='fixed-frame';
      assert.deepEqual(result.placeholders, []);
      assert.deepEqual(result.mirrored,projected ? [objectId] : []);
      const sample = async (region,label,live=false) => {
        await host.command('inspect-mirror', ...args(region),
          label, ...(live ? [sourceId.split(':')[1]] : []));
        return (await readFile(path.join(host.dir,'samples'),'utf8')).split(',');
      };
      const visible = values => values.some(color => color!=='FFFFFF' && color!=='000000');
      const deadline = Date.now()+1600;
      let pixels, map;
      do {
        await delay(100);
        pixels = await sample(clip,name,!projected);
        map = await sample(thumbnail,name+'-map');
      } while ((!visible(pixels) || !visible(map)) && Date.now()<deadline);
      if (guards[name]) assert.deepEqual(await readGuard(name,'outside'),baseline[name],name+' crop stays inside the viewport');
      frames.push({name,pixels,map,empty:!visible(pixels)||!visible(map)});
    }
    await check('original',1);
    // Dragging a guarded 1:1 client keeps native input. Overview motion
    // explicitly hands input to the canvas, even at the same coordinates.
    await check('guarded-drag',1,-Math.round(width*.28));
    await check('left',1,-Math.round(width*.28));
    await check('top',1,0,-Math.round(height*.28));
    await check('right',1,viewport.width-Math.round(width*.75));
    await check('bottom',1,0,viewport.height-Math.round(height*.75));
    await check('minimap',.7);
    await check('overview',.37);
    await check('resized',.55,0,0,{width:width-48,height:height-80});
    if (steam) {
      assert.deepEqual(windows[0].caption.fixedSize,{width,height});
      await check('fixed-frame',1,0,0,{width:width+160,height:height+100});
    }
    await check('enlarged',1.2);
    await check('return',1);
    assert.equal((await next.call('preview',{objectId})).dataUrl,null,'local composition grants no screenshots');
    await next.call('close');
    await until(()=>next.child.exitCode===0,'reconnected workspace stopped');
    const final = JSON.parse(await readFile(receipt,'utf8'));
    assert.deepEqual(final.previewGrants,[]);
    await writeFile(path.join(run,'results.json'),JSON.stringify(frames,null,2));
    assert.deepEqual(frames.filter(f=>f.empty).map(f=>f.name),[],'every clipped and resized view and its miniature have content');
    assert.deepEqual(final.canvasOnly,[key]);
    console.log(JSON.stringify({run,frames},null,2));
    return;
  }
  if (steam || process.argv.includes('--player') || process.argv.includes('--resize-projection')) {
    assert.equal(process.env.USERNAME, 'WDAGUtilityAccount', 'isolated Windows desktop only');
    const player = steam || process.argv.includes('--player');
    if (!player) {
      await target.command('paint-quadrants');
      await target.command('minimize');
      await until(async () => (await target.state()).show === 'Minimized', 'iconic source');
      await target.command('iconic-shape');
    }
    const objectId = await pick(player
      ? { command:target.command, caption:steam ? 'Sign in to Steam' : '网易云音乐' }
      : target);
    await host.command('expose-for-drag');
    await host.command('click-caption');
    const [x,y] = (await host.state()).bounds;
    const project = async (name, width, height, scale) => {
      const rect = { x:x+55,y:y+84,width:Math.round(width*scale),height:Math.round(height*scale) };
      const result = await call('syncCanvas',{items:[{objectId,rect,clip:rect,occlusions:[],
        content:{width,height},mirror:true}]});
      assert.deepEqual(result.unavailable,[]);
      assert.deepEqual(result.mirrored,[objectId]);
      await delay(player ? 850 : 160);
      const colors = await until(async () => {
        await host.command('inspect-mirror',...[rect.x,rect.y,rect.width,rect.height].map(String),name);
        const samples = await readFile(path.join(host.dir,'samples'),'utf8');
        return samples.split(',').some(c => c !== 'FFFFFF' && c !== '000000') && samples;
      }, 'first composed nonempty frame after '+name);
      if (!player) {
        assert.equal(colors,'FF0000,00FF00,0000FF,FFFF00','every corner fills its resized slot');
        await target.command('window-metadata');
        const actual = (await readFile(path.join(target.dir,'metadata'),'utf8')).trim().split(/\r?\n/).slice(3,5).map(Number);
        assert.deepEqual(actual,[width,height],'logical dimensions follow the card even in overview');
      } else {
        assert.ok(colors.split(',').some(c => c!=='000000' && c!=='FFFFFF'), 'player has composed pixels');
      }
      observations.push({ name, width,height,scale,rect,colors });
    };
    if (steam) {
      // Use the offline, signed-out SDL window. Keep its fixed client size
      // throughout the zoom sequence and retain each frame for inspection.
      await project('steam-overview',700,440,.55);
      await project('steam-far',700,440,.17);
      await project('steam-return',700,440,.37);
    } else if (player) {
      await project('music-overview',1062,752,.45);
      await project('music-tall',1080,912,.37);
      await project('music-return',1062,752,.55);
    } else {
      await project('restored',600,360,.5);
      await project('tall',400,620,.45);
      await project('wide',730,350,.75);
      await project('zoom-only',730,350,.35);
    }
    if (player) {
      const [width,height] = steam ? [700,440] : [1062,752];
      const name = steam ? 'steam' : 'music';
      const rect = {x:x+55,y:y+84,width,height};
      const clip = {...rect,width:Math.min(width,868),height:Math.min(height,550)};
      const live = {objectId,rect,clip,occlusions:[],oversized:true};
      const dock = {x:x+379,y:y+336,width:268,height:Math.round(268*height/width)};
      const journal = JSON.parse(await readFile(path.join(run,'journal/window-session.json'),'utf8'));
      const source = journal.Windows.find(w=>w.ObjectId===objectId).Hwnd;
      const observe = async (region,phase,interactive=false) => {
        const colors = await until(async () => {
          await host.command('inspect-mirror',...[region.x,region.y,region.width,region.height].map(String),phase,...(interactive ? [String(source)] : []));
          const sample = await readFile(path.join(host.dir,'samples'),'utf8');
          return sample.split(',').some(c => c !== 'FFFFFF' && c !== '000000') && sample;
        },phase+' has visible pixels');
        observations.push({name:phase,rect:region,colors});
      };
      for (let i=1; i<=3; i++) {
        const result = await call('syncCanvas',{items:[live]});
        assert.deepEqual(result.unavailable,[]);
        await delay(340);
        await observe(clip,name+'-active-'+i,!result.mirrored.length);
        assert.deepEqual(result.mirrored,[],name+' accepts native input at 1:1');
        await host.command('focus-player',String(source),String(rect.x),String(rect.y));
        await delay(240);
        await host.command('quick-click');
        await until(async()=>(await host.state()).focus==='foreground','focus returned to the workspace');
        await delay(260);
        await observe(clip,name+'-inactive-'+i,!result.mirrored.length);
        await call('syncCanvas',{items:[]});
        await delay(185);
        await call('syncCanvas',{items:[],thumbnails:[{objectId,rect:dock,clip:dock,mirror:true,radius:7,occlusions:[]}]});
        await delay(240);
        await observe(dock,name+'-dock-'+i);
        await project(name+'-restored-'+i,width,height,[.17,.55,.37][i-1]);
        assert.equal(s.events.some(e=>e.objectId===objectId && ['closed','released'].includes(e.state)),false);
      }
    }
    assert.equal((await call('release',{objectId})).results[0].state,'restored');
    await call('close');
    await writeFile(path.join(run,'results.json'),JSON.stringify(observations,null,2));
    console.log(JSON.stringify({run,observations},null,2));
    return;
  }
  if (process.argv.includes('--mirror')) {
    const layer = async () => {
      await host.command('layer-of',target.initial.hwnd);
      return (await readFile(path.join(host.dir,'layer'),'utf8')).split(',').map(Number);
    };
    const original = await layer();
    const displays = await target.display();
    if (displays.count > 1) {
      await target.command('move-to-second');
      await until(async()=>(await target.display()).monitor!==(await host.display()).monitor,'different displays');
    }
    await target.command('paint-quadrants');
    const metadata = async () => {
      await target.command('window-metadata');
      return (await readFile(path.join(target.dir,'metadata'),'utf8')).trim().split(/\r?\n/);
    };
    const before = await metadata();
    const objectId = await pick();
    await host.command('expose-for-drag');
    await host.command('click-caption');
    const [x,y] = (await host.state()).bounds;
    const draw = async (rect, clip=rect, occlusions=[]) => {
      const response = await call('syncCanvas',{items:[{objectId,rect,clip,occlusions,mirror:true}]});
      assert.deepEqual(response.unavailable,[]);
      assert.deepEqual(response.mirrored,[objectId]);
    };
    const colors = async (rect,name) => {
      await host.command('inspect-mirror',...[rect.x,rect.y,rect.width,rect.height].map(String),name);
      return readFile(path.join(host.dir,'samples'),'utf8');
    };
    const base = {x:x+100,y:y+95};
    const source = {width:Number(before[3]),height:Number(before[4])};
    const full = 'FF0000,00FF00,0000FF,FFFF00';
    for (const zoom of [.17,.37,.55,1.2,.37]) {
      const rect = {...base,width:Math.round(source.width*zoom),height:Math.round(source.height*zoom)};
      await draw(rect);
      await until(async()=>await colors(rect,'zoom-'+zoom)===full,'live client at '+zoom);
      assert.deepEqual(await layer(),[original[0]|0x80020,0],'preserve taskbar styling while hidden');
      const now = await metadata();
      for (const i of [0,1,3,4,5,6,7]) assert.equal(now[i],before[i],'original geometry during zoom');
      observations.push({zoom,rect,source,colors:full,displays:displays.count});
    }
    // Returning directly from explicit maximize to overview must not
    // leave a differently proportioned viewport behind the mirror.
    const enlarged = {...base,width:540,height:350};
    const maximized = await call('syncCanvas',{items:[{objectId,rect:enlarged,clip:enlarged,occlusions:[],maximized:true}]});
    assert.deepEqual(maximized.unavailable,[]);
    assert.deepEqual(maximized.mirrored,[]);
    await until(async()=>Number((await metadata())[3])===enlarged.width,'temporary native maximize');
    await draw(observations.at(-1).rect);
    await until(async()=>await colors(observations.at(-1).rect,'unmaximize')===full,'mirror after maximize');
    assert.deepEqual((await metadata()).slice(3,5),before.slice(3,5));
    for (let i=0;i<90;i++) await draw({x:base.x+i*4,y:base.y+i*2,width:300,height:200});
    const rect = {...base,width:420,height:Math.round(source.height/source.width*420)};
    const right = {...rect,x:rect.x+250,width:170};
    await draw(rect,right);
    await until(async()=>await colors(right,'crop')==='00FF00,00FF00,FFFF00,FFFF00','right edge crops without squeezing');
    await draw(rect,rect,[right]);
    await until(async()=>await colors(right,'occluded')==='FFFFFF,FFFFFF,FFFFFF,FFFFFF','occlusion removes thumbnail pixels');
    await draw(rect);
    await until(async()=>await colors(rect,'restored')===full,'full client returns after motion');
    await call('syncCanvas',{items:[]});
    assert.deepEqual(await layer(),[original[0]|0x80020,0]);
    await until(async()=>await colors(rect,'hidden')==='FFFFFF,FFFFFF,FFFFFF,FFFFFF','no orphan after leaving viewport');
    const neighbor = await ui('projected-neighbor');
    await neighbor.command('paint-quadrants');
    const second = await pick(neighbor);
    await host.command('expose-for-drag');
    await host.command('click-caption');
    await host.command('client-origin');
    const [ox,oy]=(await readFile(path.join(host.dir,'client-origin'),'utf8')).split(',').map(Number);
    const slot = (id,x,y=80,width=180) => {
      const body = {x,y,width,height:Math.round(width*source.height/source.width)};
      return {objectId:id,rect:body,clip:body,mirror:true,moving:true,radius:8,occlusions:[]};
    };
    const mini = slot(objectId,35,310,96);
    const project = async items => {
      const result=await call('syncCanvas',{clientRelative:true,items,thumbnails:[mini]});
      assert.deepEqual(result.unavailable,[]);
      assert.deepEqual(result.mirrored.sort(),items.map(item=>item.objectId).sort());
    };
    const checkSlot = async (surface, name, pixels=full) => {
      const sample={...surface.rect,x:ox+surface.rect.x,y:oy+surface.rect.y};
      await until(async()=>await colors(sample,name)===pixels,name);
    };
    await project([slot(objectId,330)]);
    await checkSlot(mini,'miniature-in-place');
    await project([slot(second,85),slot(objectId,280)]);
    await checkSlot(slot(second,85),'new-neighbor');
    await checkSlot(slot(objectId,280),'retained-client');
    await project([slot(second,315)]);
    await checkSlot(slot(second,315),'neighbor-moved');
    await checkSlot(slot(second,85),'no-stale-neighbor','FFFFFF,FFFFFF,FFFFFF,FFFFFF');
    await checkSlot(mini,'offscreen-source-in-map');
    await project([slot(objectId,85),slot(second,315)]);
    await checkSlot(slot(objectId,85),'client-reentered');
    await checkSlot(slot(second,315),'stationary-neighbor');
    await checkSlot(mini,'map-still-anchored');
    if (process.env.USERNAME === 'WDAGUtilityAccount') {
      const minimized = () => s.events.filter(e=>e.objectId===objectId && e.state==='minimized').length;
      const count = minimized();
      await target.command('minimize');
      await until(async () => (await target.state()).show === 'Minimized', 'original document minimized');
      await until(()=>minimized()===count+1,'projected document reports its own minimize');
      const stale = await call('syncCanvas',{clientRelative:true,
        items:[slot(objectId,85),slot(second,315)],thumbnails:[mini]});
      assert.deepEqual(stale.mirrored,[second],'a late frame cannot reopen the minimized source');
      await checkSlot(slot(second,315),'unaffected-neighbor');
      await project([]);
      await checkSlot(mini,'iconic-dock-preview');
      assert.equal((await target.state()).show,'Minimized','hover does not restore a minimized application');
      await project([slot(objectId,85)]);
      await checkSlot(slot(objectId,85),'restored-from-dock');
      await until(async () => (await target.state()).show === 'Normal','explicitly restored projected document');
      assert.equal(minimized(),count+1,'no duplicate minimize while restoring the client');
    }
    observations.push('projected windows entering and leaving the viewport with a fixed map');
    assert.equal((await call('release',{objectId:second})).results[0].state,'restored');
    await neighbor.command('exit');
    await draw(rect);
    assert.equal((await call('release',{objectId})).results[0].state,'restored');
    assert.deepEqual(await layer(),original);
    assert.deepEqual(await metadata(),before);
    await call('close');
    await writeFile(path.join(run,'results.json'),JSON.stringify(observations,null,2));
    console.log(JSON.stringify({run,observations},null,2));
    return;
  }
  if (process.argv.includes('--library-switch')) {
    const normal = await ui('normal'), max = await ui('max'), busy = await ui('dialog'), manual = await ui('manual');
    const sources = [normal,max,busy,manual];
    await max.command('maximize');
    await until(async () => (await max.state()).show === 'Maximized','maximized before collection');
    await host.command('expose-for-drag');
    await host.command('click-caption');
    const picked = call('pick',{canvas:true,theme:glassTheme});
    picked.catch(()=>{});
    await until(async () => {
      try { await target.command('pick-many', String(s.child.pid), ...sources.map(w=>w.caption)); return true; }
      catch (error) { if (/picker-not-found|fixture-list-not-found/.test(error.message)) return false; throw error; }
    },'fixture picker');
    const {windows} = await picked;
    const links = sources.map(w => windows.find(item=>item.title===w.caption));
    assert.equal(windows.length,4);
    assert.ok(links.every(Boolean));
    const {bounds:[x,y]} = await host.state();
    const items = links.map(({objectId},i)=>{
      const rect={x:x+50+i%2*355,y:y+75+Math.floor(i/2)*248,width:315,height:190};
      return {objectId,rect,clip:rect,occlusions:[]};
    });
    await host.command('expose-for-drag');
    await host.command('click-caption');
    assert.deepEqual((await call('syncCanvas',{items})).unavailable,[]);
    await until(async () => (await max.state()).show === 'Normal','maximized source is live on the canvas');
    assert.equal((await call('release',{objectId:links[3].objectId})).results[0].state,'restored');
    // A persistent floating editor notification must not behave like the
    // document-blocking dialog on the neighbouring window.
    await normal.command('notice');
    await target.command('candidate-handles',helper,host.initial.pid,normal.initial.pid);
    assert.deepEqual((await readFile(path.join(target.dir,'candidates'),'utf8')).trim().split(/\r?\n/),
      [normal.initial.hwnd], 'picker lists the editor without its anonymous floating notification');
    await busy.command('dialog');
    await until(async () => (await busy.state()).modal === 'modal','busy dialog');
    const receipt = await call('close',{minimize:true});
    clearInterval(renew);
    await until(()=>s.child.exitCode === 0,'close for library navigation');
    for (const [index,source] of sources.entries()) {
      const expected = index===2?'left-in-windows':'restored';
      assert.equal(receipt.results.find(item=>item.objectId===links[index].objectId).state,expected);
      assert.equal((await source.state()).show,index<2?'Minimized':'Normal',source.caption);
    }
    assert.equal((await busy.state()).modal,'modal');
    assert.deepEqual((await manual.state()).bounds,manual.initial.bounds);
    assert.equal((await target.state()).show,'Normal');
    await busy.command('end-dialog');
    await max.command('restore');
    await until(async () => (await max.state()).show === 'Maximized','taskbar restore remembers maximized state');
    await max.command('normal');
    await until(async () => String((await max.state()).bounds)===String(max.initial.bounds),'original normal bounds of maximized window');
    const next = start(host);
    await next.call('hello'); await next.call('lease',{ttlMs:3000});
    renew = setInterval(()=>next.call('lease',{ttlMs:3000}).catch(()=>{}),750);
    const joined = (await next.call('reconnect',{layoutKeys:[links[0].instanceKey]})).windows;
    assert.equal(joined.length,1);
    assert.equal(joined[0].sourceId,links[0].sourceId);
    assert.equal((await normal.state()).show,'Minimized','saved card outside the viewport remains minimized');
    await host.command('expose-for-drag');
    await host.command('click-caption');
    assert.deepEqual((await next.call('syncCanvas',{items:[{...items[0],objectId:joined[0].objectId}]})).unavailable,[]);
    await until(async () => (await normal.state()).show === 'Normal','restored only when shown');
    assert.equal((await next.call('close')).results[0].state,'restored');
    await until(async () => (await normal.state()).show === 'Minimized','ordinary shutdown restores the original minimized state');
    await normal.command('restore');
    await until(async () => String((await normal.state()).bounds)===String(normal.initial.bounds),'taskbar restore preserves original geometry');
    observations.push('Library switch minimizes live windows only, preserves geometry and maximized state, leaves busy and returned windows alone, rejoins a minimized instance on demand');
    await writeFile(path.join(run,'results.json'),JSON.stringify(observations,null,2));
    console.log(JSON.stringify({run,observations},null,2));
    return;
  }
  if (process.argv.includes('--direct')) {
    const theme = glassTheme;
    await call('watchDrops',{enabled:true,theme});
    async function directDrag(mode,source = target) {
      await host.command('expose-for-drag');
      await source.command('expose-for-drag');
      const before = (await source.state()).bounds;
      await source.command('drag',String(s.child.pid),mode);
      const receipt = await until(()=>readFile(path.join(source.dir,'drag-result'),'utf8'),'direct drop');
      assert.equal(receipt,'ok');
      return before;
    }
    async function originalSize(source) {
      await source.command('window-metadata');
      const [, , , width, height, dpi] = (await readFile(path.join(source.dir,'metadata'),'utf8')).split(/\r?\n/).map(Number);
      return {width:width*96/dpi,height:height*96/dpi};
    }
    function verifyContentSize(choice,expected) {
      assert.ok(Math.abs(choice.contentSize.width-expected.width)<=1,choice.title+' client width');
      assert.ok(Math.abs(choice.contentSize.height-expected.height)<=1,choice.title+' client height');
    }
    const size = await originalSize(target);
    const original = await directDrag('hit');
    const drop = await until(()=>s.events.find(item=>item.event === 'dropped'),'collected drag');
    assert.equal(drop.windows.length,1);
    const choice = drop.windows[0];
    assert.equal(choice.title,target.caption);
    verifyContentSize(choice,size);
    assert.equal(choice.canPreview,false);
    assert.deepEqual((await call('reconnect',{layoutKeys:[choice.instanceKey]})).windows,[]);
    const projected = {x:380,y:50,width:280,height:195};
    const thumb = {x:32,y:58,width:82,height:48};
    const current = await call('syncCanvas',{clientRelative:true,
      items:[{objectId:choice.objectId,rect:projected,clip:projected,mirror:true,occlusions:[]}],
      thumbnails:[{objectId:choice.objectId,rect:thumb,clip:thumb,mirror:true,minimap:true,occlusions:[]}]});
    assert.deepEqual(current.mirrored,[choice.objectId]);
    assert.deepEqual(current.miniatures,[choice.objectId]);
    const second = await ui('another');
    await directDrag('miss',second);
    assert.equal(s.events.filter(item=>item.event === 'dropped').length,1);
    const moved = (await second.state()).bounds;
    const wide = await ui('wide');
    const restoredSize = await originalSize(wide);
    await wide.command('maximize');
    await until(async () => (await wide.state()).show === 'Maximized','maximized before title drag');
    const fullSize = await originalSize(wide);
    await directDrag('hit',wide);
    const maximizedDrop = await until(()=>s.events.find(item=>item.event === 'dropped' && item.windows[0].title===wide.caption),'maximized title drag');
    assert.notDeepEqual(restoredSize, fullSize);
    verifyContentSize(maximizedDrop.windows[0],restoredSize);
    await until(async()=>(await wide.state()).show==='Normal','normalized title drop');
    assert.equal((await call('release',{objectId:maximizedDrop.windows[0].objectId})).results[0].state,'restored');
    await until(async () => (await wide.state()).show === 'Maximized','pre-drag maximization restored');
    await wide.command('exit');
    assert.equal((await call('release',{objectId:choice.objectId})).results[0].state,'restored');
    await until(async()=>JSON.stringify((await target.state()).bounds) === JSON.stringify(original),'pre-drag bounds');
    observations.push('Title drags use the normal client size and restore the original show state on release');
    await call('watchDrops',{enabled:false});
    assert.deepEqual((await call('reconnect',{layoutKeys:['0'.repeat(64)]})).windows,[]);
    // A reader without FILE_SHARE_DELETE blocks the first atomic replacement.
    // Let go only after seeing the staged journal, then verify the same request completes.
    const journal = path.join(run,'journal','window-session.json');
    const reader = spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',
      "$f=[IO.File]::OpenRead($env:MANGOO_TEST_JOURNAL); try { [Console]::WriteLine('ready');" +
      "$timer=[Diagnostics.Stopwatch]::StartNew(); while (![IO.File]::Exists($env:MANGOO_TEST_JOURNAL+'.tmp')) {" +
      "if ($timer.ElapsedMilliseconds -gt 3000) {exit 2}; [Threading.Thread]::Sleep(5) }; [Threading.Thread]::Sleep(50) } finally {$f.Dispose()}"],
      {windowsHide:true,env:{...process.env,MANGOO_TEST_JOURNAL:journal}});
    children.push(reader);
    let ready = '';
    reader.stdout.on('data',chunk=>{ready+=chunk;});
    await until(()=>ready.includes('ready'),'brief read lock on the test journal');
    const matches = await call('reconnect',{layoutKeys:[choice.instanceKey,choice.instanceKey]});
    await until(()=>reader.exitCode===0,'observed and released the staged write');
    assert.equal(matches.windows.length,1);
    assert.equal(matches.windows[0].title,target.caption);
    assert.equal(matches.windows[0].canPreview,false);
    assert.deepEqual((await second.state()).bounds,moved);
    await pick(second);
    await call('watchDrops',{enabled:true,theme});
    await call('close');
    clearInterval(renew);
    await until(()=>s.child.exitCode === 0,'receiver shutdown');
    await until(async()=>JSON.stringify((await target.state()).bounds) === JSON.stringify(original),'auto-rejoin release');
    const grants = JSON.parse(await readFile(path.join(run,'journal','last-window-release.json'),'utf8')).previewGrants;
    assert.equal(grants.length,1);
    const next = start(host);
    await next.call('hello'); await next.call('lease',{ttlMs:3000});
    renew = setInterval(() => next.call('lease',{ttlMs:3000}).catch(() => {}),750);
    const restored = (await next.call('reconnect',{layoutKeys:[choice.instanceKey,...grants]})).windows;
    assert.equal(restored.length,2);
    assert.equal(restored.find(row=>row.instanceKey===choice.instanceKey).canPreview,false);
    assert.equal(restored.find(row=>row.instanceKey===grants[0]).canPreview,true);
    await next.call('close');
    observations.push('Reopened session: per-instance preview choices preserved, including opt-out');
    observations.push('Direct drop: miss ignored, original bounds, exact rejoin only, receiver shutdown');
    await writeFile(path.join(run, 'results.json'), JSON.stringify(observations, null, 2));
    console.log(JSON.stringify({run, observations}, null, 2));
    return;
  }
  if (process.argv.includes('--window-kinds')) {
    const clip = {x:160, y:110, width:280, height:180};
    const missing = Array.from({length:24}, (_,i) => ({
      objectId:'missing-fixture-' + i, rect:clip, clip,
      occlusions:Array.from({length:32}, (_,j) => ({x:160+j, y:110+j, width:4, height:4}))
    }));
    assert.ok(JSON.stringify(missing).length > 32768);
    assert.deepEqual(new Set((await call('syncCanvas',{items:missing})).unavailable),new Set(missing.map(item => item.objectId)));
    await call('syncCanvas',{items:[]});
    observations.push('overlapping-card batch reports stale IDs without ending the session');
    async function metadata(source) {
      await source.command('window-metadata');
      return (await readFile(path.join(source.dir,'metadata'),'utf8')).trim().split(/\r?\n/);
    }
    for (const kind of ['owned-tool', 'topmost', 'untitled', 'maximized', 'minimized']) {
      const source = await ui(kind);
      const beforeMaximize = kind === 'maximized' && await metadata(source);
      await source.command('window-kind', kind);
      const normal = beforeMaximize || await metadata(source);
      if (kind === 'minimized') await source.command('minimize');
      const original = await metadata(source);
      const name = kind === 'untitled' ? path.basename(fixture,'.exe') + '（无标题）' : source.caption;
      async function choose() {
        const result = call('pick',{canvas:true});
        result.catch(() => {});
        await until(async () => {
          try { await target.command('pick', String(s.child.pid), name, helper, host.initial.pid); return true; }
          catch (error) { if (/picker-not-found|fixture-row-not-found/.test(error.message)) return false; throw error; }
        }, 'picker row for ' + kind);
        const {windows} = await result;
        assert.equal(windows.length,1,kind);
        assert.equal(windows[0].sourceId, 'window:' + original[0] + ':0');
        return windows[0];
      }
      const link = await choose();
      if (beforeMaximize) assert.equal((await metadata(source))[6],'Normal');
      assert.ok(Math.abs(link.contentSize.width - Number(normal[3]) * 96 / Number(normal[5])) <= 1, kind + ' initial client width');
      assert.ok(Math.abs(link.contentSize.height - Number(normal[4]) * 96 / Number(normal[5])) <= 1, kind + ' initial client height');
      await host.command('expose-for-drag'); await host.command('click-caption');
      const [x,y] = (await until(host.state,'current test host bounds')).bounds;
      const rect = {x:x + 150, y:y + 96, width:320, height:210};
      const items = [{objectId:link.objectId,rect,clip:rect,occlusions:[]}];
      assert.deepEqual((await call('syncCanvas',{items})).unavailable,[]);
      async function hittable() {
        await host.command('root-at',String(rect.x+180),String(rect.y+80));
        return await readFile(path.join(host.dir,'root-at'),'utf8') === original[0];
      }
      await until(hittable, kind + ' receives clicks');
      await source.command('click'); await source.command('type');
      await until(async () => (await source.state()).contents.includes('428641'), kind + ' retains editor input');
      assert.ok((await call('focusCanvas',{objectId:link.objectId})).focused,kind + ' owner-aware focus');
      const again = await choose();
      assert.equal(again.objectId,link.objectId);
      assert.deepEqual(again.contentSize,link.contentSize);
      await call('syncCanvas',{items:[]});
      await until(async () => !await hittable(), kind + ' off canvas');
      await host.command('expose-for-drag'); await host.command('click-caption');
      await call('syncCanvas',{items});
      await until(hittable,kind + ' back on canvas');
      const released = await call('release',{objectId:link.objectId});
      assert.equal(released.results[0].state,'restored',kind);
      assert.deepEqual(await metadata(source),original,kind + ' restores handle, owner, styles, client, show state and bounds');
      observations.push(kind + ': real picker, input, repeated selection, hide/return and original placement');
      await source.command('exit');
    }
    const documents = await ui('same-title-documents');
    const otherDocument = await ui('other-document');
    for (const [mode,term,previous] of [
      ['single',documents.caption], ['preserve',otherDocument.caption,documents.caption], ['multiple',title]
    ]) {
      await host.command('expose-for-drag'); await host.command('click-caption');
      const selection = call('pick',{canvas:true});
      selection.catch(() => {});
      await until(async () => {
        try { await target.command('search-enter',String(s.child.pid),mode,term,...(previous ? [previous] : [])); return true; }
        catch (error) { if (/picker-not-found/.test(error.message)) return false; throw error; }
      },'search and press Enter for ' + mode);
      const picked = (await selection).windows;
      assert.deepEqual(picked.map(row => row.sourceId),mode === 'multiple' ? [] : ['window:' + documents.initial.hwnd + ':0']);
      for (const row of picked) assert.equal((await call('release',{objectId:row.objectId})).results[0].state,'restored');
    }
    observations.push('Enter in search adds one exact result, preserves explicit selections across searches, and leaves an ambiguous list open');
    await documents.command('same-title-document');
    const initialPick = call('pick',{canvas:true});
    initialPick.catch(() => {});
    await until(async () => {
      try { await target.command('pick-many',String(s.child.pid),documents.caption,documents.caption); return true; }
      catch (error) { if (/picker-not-found|fixture-row-not-found/.test(error.message)) return false; throw error; }
    },'both same-title documents');
    const sameTitle = (await initialPick).windows;
    assert.equal(sameTitle.length,2);
    for (const w of sameTitle) assert.match(w.instanceKey,/^[a-f0-9]{64}$/);
    assert.notEqual(sameTitle[0].instanceKey,sameTitle[1].instanceKey);
    assert.deepEqual((await call('close')).results.slice(-2).map(r => r.state),['restored','restored']);
    clearInterval(renew);
    await until(() => s.child.exitCode !== null,'old helper exits before reopening saved layout');
    const next = start(host);
    await next.call('hello'); await next.call('lease',{ttlMs:3000});
    renew = setInterval(() => next.call('lease',{ttlMs:3000}).catch(() => {}),750);
    async function layoutChoice(expected) {
      const query = next.call('pick',{canvas:true,layoutKeys:[sameTitle[1].instanceKey,'0'.repeat(64)]});
      query.catch(() => {});
      await until(async () => {
        try { await target.command('saved-layout',String(next.child.pid),documents.caption,String(expected)); return true; }
        catch (error) { if (/picker-not-found/.test(error.message)) return false; throw error; }
      }, 'choose exact document from saved layout');
      return (await query).windows;
    }
    const rebound = await layoutChoice(1);
    assert.equal(rebound.length,1);
    assert.equal(rebound[0].sourceId,sameTitle[1].sourceId);
    assert.equal(rebound[0].instanceKey,sameTitle[1].instanceKey);
    assert.notEqual(rebound[0].objectId,sameTitle[1].objectId);
    assert.deepEqual(await layoutChoice(0),[]);
    assert.equal((await next.call('close')).results[0].state,'restored');
    observations.push('same process and duplicate document titles: saved-layout selection requires confirmation, picks only the exact live window, and omits already collected matches');
    await writeFile(path.join(run,'results.json'), JSON.stringify(observations,null,2));
    console.log(JSON.stringify({run,observations},null,2));
    return;
  }
  if (process.argv.includes('--canvas')) {
    const rootAt = async (x,y) => {
      await host.command('root-at',String(x),String(y));
      return readFile(path.join(host.dir,'root-at'),'utf8');
    };
    const folder = path.join(run, 'Canvas documents');
    const doc = 'Canvas document.txt';
    await mkdir(folder); await writeFile(path.join(folder,doc),'Canvas native drop evidence');
    const editor = await pick();
    const [x,y,width,height] = host.initial.bounds;
    const make = (objectId,x,y,width,height) => ({objectId,rect:{x,y,width,height},clip:{x,y,width,height},occlusions:[]});
    let position = x + 12;
    const updateEditor = () => call('syncCanvas',{items:[make(editor,position+=25,y+70,430,300)]});
    assert.deepEqual((await updateEditor()).unavailable,[]);
    async function launchWhileMoving(target) {
      const pending = call('launch',target);
      const started = performance.now();
      await delay(25);
      const moved = await Promise.race([pending.then(()=>null),updateEditor()]);
      const elapsed = Math.round(performance.now()-started);
      const {window} = await pending;
      assert.ok(moved, 'moving the editor should complete before discovery of the new window');
      assert.deepEqual(moved.unavailable,[]);
      assert.deepEqual(moved.mirrored,[]);
      observations.push({launch:target.kind,liveUpdateMs:elapsed});
      return window;
    }
    const opened = await launchWhileMoving({kind:'folder',path:folder});
    assert.ok(opened,'launch directly into the canvas from a folder target');
    closeLaunchedWindows.push(() => spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
      "$shell=New-Object -ComObject Shell.Application; $shell.Windows() | Where-Object { $_.HWND -eq [long]$env:MANGOO_TEST_WINDOW -and $_.Document.Folder.Self.Path -eq $env:MANGOO_TEST_FOLDER } | ForEach-Object { $_.Quit() }"],
      {windowsHide:true,env:{...process.env,MANGOO_TEST_WINDOW:opened.sourceId.split(':')[1],MANGOO_TEST_FOLDER:folder}}));
    const accessory = await launchWhileMoving({kind:'application',path:path.join(process.env.WINDIR,'System32/mmc.exe')});
    assert.ok(accessory,'launch a second application with no existing window');
    const explorer = opened.sourceId.split(':')[1], map = accessory.sourceId.split(':')[1];
    const record=JSON.parse(await readFile(path.join(run,'journal/window-session.json'),'utf8')).Windows.find(w=>w.Hwnd===Number(map));
    closeLaunchedWindows.push(() => spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
      "$p=Get-Process -Id ([int]$env:MANGOO_TEST_PID) -ErrorAction SilentlyContinue; if($p.ProcessName -eq 'mmc' -and $p.MainWindowHandle.ToInt64() -eq [long]$env:MANGOO_TEST_WINDOW){[void]$p.CloseMainWindow()}"],
      {windowsHide:true,env:{...process.env,MANGOO_TEST_PID:String(record.Pid),MANGOO_TEST_WINDOW:map}}));
    // Exercise native input with three usable 1:1 slots. A 210x70 slot
    // below MMC's minimum now deliberately belongs to the canvas.
    const left = make(opened.objectId,x+12,y+60,Math.floor(width*.57),height-300);
    const right = make(editor,left.rect.x+left.rect.width+10,y+60,Math.floor(width*.37),height-300);
    const bottom = make(accessory.objectId,x+12,y+height-230,540,208);
    const visible = [left,right,bottom];
    await host.command('expose-for-drag'); await host.command('click-caption');
    const sync = async (items) => assert.deepEqual((await call('syncCanvas',{items})).unavailable,[]);
    const initial = await call('syncCanvas',{items:visible});
    assert.deepEqual(initial.unavailable,[]);
    assert.deepEqual(initial.mirrored,[], 'all three working areas permit native interaction');
    const hit = (item) => rootAt(item.rect.x+item.rect.width/2|0,item.rect.y+item.rect.height/2|0);
    await until(async () => await hit(left)===explorer && await hit(right)===target.initial.hwnd && await hit(bottom)===map,'three separate HWND hit targets');
    await target.command('quick-click');
    await until(async () => (await target.state()).focus === 'foreground' && await hit(right) === target.initial.hwnd,'short click preserves the live receiving window');
    await target.command('type');
    await until(async () => (await target.state()).contents.includes('428641'),'actual editor text');
    const dragArgs=['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.resolve('tests/infinite-desktop/infinite-desktop-explorer.ps1'),
      'drag',explorer,'-DestinationWindow',target.initial.hwnd,'-SourceItem',doc,'-DropX',String(Math.round(right.rect.x+right.rect.width/2)),
      '-DropY',String(Math.round(right.rect.y+right.rect.height/2))];
    const drag = spawn('powershell.exe',dragArgs,{windowsHide:true,stdio:['ignore','ignore','pipe']});
    let reason = ''; drag.stderr.on('data',x=>reason+=x);
    assert.equal(await new Promise(resolve=>drag.on('exit',resolve)),0,reason);
    assert.equal((await readFile(path.join(target.dir,'dropped-files'),'utf8')).trim().replace(/^\uFEFF/,''),path.join(folder,doc));
    const hole = {x:right.rect.x+80,y:right.rect.y+50,width:100,height:75};
    await sync([left,{...right,occlusions:[hole]},bottom]);
    assert.equal(await rootAt(hole.x+30,hole.y+30),host.initial.hwnd);
    await sync([]);
    assert.equal(await hit(left),host.initial.hwnd);
    await sync(visible);
    assert.equal(await hit(left),explorer);
    await target.command('open-dialog-button');
    await until(async()=>(await target.state()).modal==='modal','real application modal opened');
    await target.command('modal-input','123');
    await until(async()=>(await readFile(path.join(target.dir,'modal-input'),'utf8')).includes('123'),'actual native modal text 123');
    const switchAway=await ui('modal-switch-away');
    await switchAway.command('expose-for-drag'); await switchAway.command('click');
    await switchAway.command('exit'); await host.command('expose-for-drag'); await host.command('click-caption');
    await until(async()=>{
      try { await target.command('modal-input','456'); return true; }
      catch(error) { if (/obscured|obstructed/.test(error.message)) return false; throw error; }
    },'application-owned dialog clickable again after changing foreground');
    await until(async()=>(await readFile(path.join(target.dir,'modal-input'),'utf8')).includes('456'),'actual native modal text 456');
    await target.command('close-modal-key');
    await until(async()=>(await target.state()).modal==='none','application modal closed with keyboard');
    await target.command('click'); await target.command('type');
    const hidden = async () => {
      for (const hwnd of [explorer,map,target.initial.hwnd]) {
        await host.command('region-of',hwnd);
        if ((await readFile(path.join(host.dir,'region'),'utf8'))!=='1') {
          await host.command('layer-of',hwnd);
          const [style,alpha]=(await readFile(path.join(host.dir,'layer'),'utf8')).split(',').map(Number);
          if ((style & 0x80020)!==0x80020 || alpha!==0) return false;
        }
      }
      return true;
    };
    await host.command('minimize');
    await until(hidden,'host minimization hides all native regions');
    await host.command('normal'); await host.command('expose-for-drag'); await host.command('click-caption');
    await until(async()=>await hit(right)===target.initial.hwnd,'host restore reveals original app');
    const otherApp=await ui('unrelated');
    await otherApp.command('expose-for-drag'); await otherApp.command('click');
    await delay(480);
    assert.equal((await otherApp.state()).focus,'foreground','leave the unrelated app in front');
    assert.equal(await hit(right),target.initial.hwnd,'uncovered app remains visible and interactive in the background');
    assert.equal(await hit(bottom),map,'second background app stays visible');
    const [otherX,otherY,otherWidth,otherHeight] = (await otherApp.state()).bounds;
    const overlap = () => rootAt(otherX + (otherWidth >> 1), otherY + (otherHeight >> 1));
    assert.equal(await overlap(),otherApp.initial.hwnd,'the other application covers part of the workspace');
    await target.command('quick-click');
    await until(async () => (await target.state()).focus === 'foreground' && await overlap() === explorer,
      'activating a visible editor brings the entire workspace back without covering the active editor');
    assert.equal(await hit(right),target.initial.hwnd);
    observations.push('foreground editor restored the canvas and its sibling without changing keyboard focus');
    await otherApp.command('exit'); await host.command('expose-for-drag'); await host.command('click-caption');
    await until(async()=>await hit(right)===target.initial.hwnd,'returning from the other app restores canvas input');
    await host.command('dialog');
    await until(hidden,'the host modal suspends canvas input');
    await host.command('end-dialog');
    await host.command('move');
    const translated = async () => {
      const [newX,newY] = (await host.state()).bounds;
      return rootAt(Math.round(right.rect.x+right.rect.width/2 + newX-x),Math.round(right.rect.y+right.rect.height/2 + newY-y));
    };
    await until(async()=>await translated()===target.initial.hwnd,'host movement carries live window hit regions');
    await host.command('maximize');
    await until(async()=>await translated()===target.initial.hwnd,'maximizing keeps its live window accessible');
    await host.command('normal');
    // A killed helper cannot take independent application HWNDs with it.
    clearInterval(renew); s.child.kill();
    await until(()=>s.child.exitCode!==null || s.child.signalCode!==null,'interrupted canvas helper');
    const recovery = spawnSync(helper,['--recover','--state',path.join(run,'journal')],{encoding:'utf8',windowsHide:true});
    assert.equal(recovery.status,0,recovery.stderr);
    const outcomes=JSON.parse(recovery.stdout.trim()).results;
    assert.deepEqual(outcomes.map(r=>r.state),['restored','restored','restored']);
    assert.deepEqual((await target.state()).bounds,target.initial.bounds);
    const next=start(host);
    await next.call('hello'); await next.call('lease',{ttlMs:3000});
    renew=setInterval(()=>next.call('lease',{ttlMs:3000}).catch(()=>{}),750);
    const again=await pick(target,false,next), now=await until(host.state,'current host bounds');
    await host.command('expose-for-drag'); await host.command('click-caption');
    const liveEditor=make(again,now.bounds[0]+120,now.bounds[1]+90,450,330);
    await next.call('syncCanvas',{items:[liveEditor]});
    await target.command('open-dialog-button');
    await until(async()=>(await target.state()).modal==='modal','open native draft at shutdown');
    await target.command('modal-input','789');
    const draft=await until(async()=>{const value=await readFile(path.join(target.dir,'modal-input'),'utf8');return value.includes('789') && value;},'unsaved modal text before release');
    const release=await next.call('close');
    assert.equal(release.results.find(w=>w.objectId===again).state,'left-in-windows');
    assert.equal(await readFile(path.join(target.dir,'modal-input'),'utf8'),draft);
    await target.command('modal-input','987');
    await until(async()=>(await readFile(path.join(target.dir,'modal-input'),'utf8')).includes('987'),'actual native modal text 987');
    await target.command('close-modal-key');
    await until(async()=>(await target.state()).modal==='none','modal stayed operable upon disable');
    await target.command('click'); await target.command('type');
    observations.push({editor:target.initial, explorer:opened.app, accessory:accessory.app, realOleDrop:doc,
      verified:["three native hit targets","short click preserves live input","original keyboard input","native occlusion hole","suspend and restore",
        "host minimize and restore","unrelated foreground","own app modal text/Alt+F4 across focus changes","own app modal still editable after release",
        "host modal","host movement and maximize","recovery after helper termination"],outcomes, modalRelease:release.results});
    await writeFile(path.join(run,'results.json'),JSON.stringify(observations,null,2));
    console.log(JSON.stringify({run,observations},null,2));
    return;
  }
  if (process.argv.includes('--restore-geometry')) {
    const initial = target.initial.bounds;
    const id = await pick();
    await until(async () => (await call('preview', {objectId: id})).dataUrl, 'real frame before parking', 12000);
    const rect = {x: host.initial.bounds[0] + 90, y: host.initial.bounds[1] + 100, width: 460, height: 300};
    for (let cycle = 0; cycle < 20; cycle++) {
      assert.equal((await call('park', {objectId: id, hasPreview: true})).state, 'parked');
      await until(async () => (await target.state()).show === 'Minimized', 'actual taskbar minimization');
      const position = {...rect, x: rect.x + cycle};
      await call('present', {objectId: id, rect: position});
      const expected = [position.x, position.y, position.width, position.height];
      await until(async () => {
        const current = await target.state();
        return current.show === 'Normal' && current.bounds.every((v, i) => Math.abs(v - expected[i]) <= 2);
      }, 'actual restored native frame');
    }
    assert.equal((await call('release', {objectId: id})).results[0].state, 'restored');
    await until(async () => JSON.stringify((await target.state()).bounds) === JSON.stringify(initial), 'original bounds after 20 restores');
    const userWindow = await pick();
    await call('present', {objectId: userWindow, rect});
    await target.command('move');
    const moved = await until(async () => {
      const current = (await target.state()).bounds;
      return current[0] > rect.x + 40 && current;
    }, 'window moved by its owner');
    assert.equal((await call('release', {objectId: userWindow})).results[0].state, 'left-in-windows');
    assert.deepEqual((await target.state()).bounds, moved);
    await call('close');
    observations.push({taskbarRestores: 20, original: initial, ownerMovePreserved: moved});
    await writeFile(path.join(run, 'results.json'), JSON.stringify(observations, null, 2));
    console.log(JSON.stringify({run, observations}, null, 2));
    return;
  }
  if (process.argv.includes('--lease-ui')) {
    const samples = [];
    const outstanding = [];
    const timer = setInterval(() => {
      const sent = performance.now();
      const response = call('lease', {ttlMs: 3000}).then(() => samples.push(performance.now() - sent));
      // Keep failures observable even if a helper exits while UI Automation is still running.
      response.catch(() => {});
      outstanding.push(response);
    }, 100);
    let objectId;
    try {
      objectId = await pick();
    } finally {
      clearInterval(timer);
    }
    await Promise.all(outstanding);
    assert.ok(samples.length > 0);
    const longest = Math.max(...samples);
    assert.ok(longest < 800, 'cold picker heartbeat took ' + longest.toFixed(1) + ' ms');
    clearInterval(renew);
    assert.equal((await call('close')).results.find(item => item.objectId === objectId)?.state, 'restored');
    await until(() => s.child.exitCode !== null, 'first helper exit');
    observations.push({coldPickerHeartbeats: samples.length, maximumMs: Math.round(longest)});

    for (const [operation, stop] of [['pick', 'close'], ['drag', 'eof'], ['target', 'expiry']]) {
      const session = start(host);
      await session.call('hello');
      await session.call('lease', {ttlMs: stop === 'expiry' ? 250 : 3000});
      const opening = session.call(operation, operation === 'target' ? {kind: 'folder'} : {});
      opening.catch(() => {});
      await delay(stop === 'expiry' ? 350 : 60);
      if (stop === 'close') {
        assert.deepEqual((await session.call('close')).results, []);
      } else if (stop === 'eof') {
        session.child.stdin.end();
      } else {
        await assert.rejects(session.call('lease', {ttlMs: 3000}), /helper exit/);
      }
      await until(() => session.child.exitCode !== null, operation + ' stopped during cold construction', 10000);
      assert.equal(session.child.exitCode, 0);
      if (stop !== 'close') {
        assert.deepEqual(session.events.find(event => event.event === 'released')?.results, []);
      }
      await assert.rejects(opening);
      observations.push({operation, stop, released: true});
    }
    await writeFile(path.join(run, 'results.json'), JSON.stringify(observations, null, 2));
    console.log(JSON.stringify({run, observations}, null, 2));
    return;
  }
  if (process.argv.includes('--picker-ui')) {
    const second = await ui('second');
    await verifyPickers(host, target, second, s);
    if (process.env.USERNAME === 'WDAGUtilityAccount') {
      await host.command('expose-for-drag');
      const choosing = call('pick',{theme:glassTheme,canvas:true});
      await until(async () => {
        try { await target.command('outside-picker',String(s.child.pid),host.initial.hwnd); return true; }
        catch(error) { if (/picker-not-found/.test(error.message)) return false; throw error; }
      },'click the workspace outside its native picker');
      const dismissed = await Promise.race([choosing,delay(2200).then(()=>null)]);
      assert.deepEqual(dismissed?.windows, [], 'blank press dismisses the picker without selecting anything');
      observations.push('blank workspace click cancels a native picker');
    }
    await second.command('minimize');
    await until(async () => (await second.state()).show === 'Minimized', 'clear test drag origin');
    await target.command('expose-for-drag');
    const original = (await target.state()).bounds;
    const id = await pick(target, true);
    assert.equal((await call('release', {objectId: id})).results[0].state, 'restored');
    await until(async () => JSON.stringify((await target.state()).bounds) === JSON.stringify(original), 'pre-drag native position');
    observations.push('real titlebar drag, compact confirmation and return to pre-drag position');
    await target.command('expose-for-drag');
    const cancelledDrag=call('drag', {theme:glassTheme});
    cancelledDrag.catch(()=>{});
    await until(async()=>{
      try { await target.command('drag',String(s.child.pid)); return true; }
      catch (error) { if(error.message.includes('strip-not-found'))return false; throw error; }
    },'second native titlebar drag');
    await until(async()=>{
      try { await target.command('cancel-confirmation',String(s.child.pid)); return true; }
      catch (error) { if(error.message.includes('confirmation-not-ready'))return false; throw error; }
    },'cancel native drag confirmation');
    assert.deepEqual((await cancelledDrag).windows,[]);
    assert.equal(JSON.parse(await readFile(path.join(run,'journal/window-session.json'),'utf8')).Windows.length,0);
    observations.push('cancelled the actual compact drag confirmation and verified no window was collected');
    const open = call('pick').catch(() => null);
    await until(async () => {
      try { await target.command('probe-picker', String(s.child.pid), title, target.caption, second.caption, 'shutdown'); return true; }
      catch (error) { if (error.message.includes('picker-not-found')) return false; throw error; }
    }, 'open chooser before shutdown');
    await call('close');
    await open;
    assert.equal(s.child.exitCode, 0);
    observations.push('closing the session dismissed the trusted picker and exited its process');
    await writeFile(path.join(run, 'results.json'), JSON.stringify(observations, null, 2));
    console.log(JSON.stringify({run, observations}, null, 2));
    return;
  }
  const id = await pick();
  const image = await call('preview', {objectId: id});
  const original = target.initial.bounds;
  const targetRect =
      {x: host.initial.bounds[0] + 100, y: host.initial.bounds[1] + 110, width: 480, height: 310};
  function bounds(rect) {
    return [rect.x, rect.y, rect.width, rect.height];
  }
  const parked = await call('park', {objectId: id, hasPreview: !!image.dataUrl});
  assert.equal(parked.state, image.dataUrl ? 'parked' : 'linked');
  if (image.dataUrl) {
    assert.match(image.dataUrl, /^data:image\/(png|jpeg);base64,/);
    await until(async () => (await target.state()).show === 'Minimized', 'collected window minimized');
  }
  observations.push(
      'WGC first frame ' +
      (image.dataUrl ? Buffer.from(image.dataUrl.split(',')[1], 'base64').length + ' encoded bytes' :
                       'unavailable; retained visible window'));
  await call('present', {objectId: id, rect: targetRect});
  await until(
      async () => JSON.stringify((await target.state()).bounds) === JSON.stringify(bounds(targetRect)),
      'real DWM frame');
  await target.command('focus');
  await until(async () => (await target.state()).focus === 'foreground', 'fixture keyboard focus');
  await target.command('type');
  await until(async () => (await target.state()).contents === '428641', 'keyboard input to real Edit');
  observations.push('DWM visible frame ' + bounds(targetRect).join(',') + ' and real keyboard input 428641');
  const release = await call('release', {objectId: id});
  assert.equal(release.results[0].state, 'restored');
  assert.deepEqual(await call('release', {objectId: id}), release);
  await assert.rejects(call('release', {objectId: crypto.randomUUID()}), /window-disconnected/);
  await until(
      async () => JSON.stringify((await target.state()).bounds) === JSON.stringify(original),
      'original observed rectangle');
  observations.push('restored original DWM frame ' + original.join(','));
  await target.command('maximize');
  await until(async () => (await target.state()).show === 'Maximized', 'fixture maximized');
  const maximized = await pick();
  await call('present', {objectId: maximized, rect: targetRect});
  assert.equal((await call('release', {objectId: maximized})).results[0].state, 'restored');
  await until(async () => (await target.state()).show === 'Maximized', 'maximized show state restored');
  await target.command('minimize');
  await until(async () => (await target.state()).show === 'Minimized', 'fixture pre-minimized');
  const minimized = await pick();
  assert.equal((await call('preview', {objectId: minimized})).dataUrl, null);
  await assert.rejects(call('present', {objectId: minimized, rect: targetRect}), /restore-window-in-windows/);
  await call('release', {objectId: minimized});
  assert.equal((await target.state()).show, 'Minimized');
  await target.command('normal');
  observations.push('maximized placement restored; originally minimized window stayed minimized and gave no frame');
  const primary = await target.display();
  if (primary.count > 1) {
    await host.command('screen', 'secondary');
    await until(async () => (await host.display()).monitor !== primary.monitor, 'host on physical second screen');
    const hb = (await host.state()).bounds;
    const rect = {x: hb[0] + 80, y: hb[1] + 100, width: 500, height: 330};
    const linked = await pick();
    await call('present', {objectId: linked, rect});
    await until(async () => JSON.stringify((await target.state()).bounds) === JSON.stringify(bounds(rect)), 'cross-monitor DWM frame');
    const secondary = await target.display();
    assert.notEqual(secondary.monitor, primary.monitor);
    assert.equal((await call('release', {objectId: linked})).results[0].state, 'restored');
    await until(async () => JSON.stringify((await target.state()).bounds) === JSON.stringify(original), 'original physical display restoration');
    await host.command('screen', 'primary');
    await until(async () => (await host.display()).monitor === primary.monitor, 'host back on primary display');
    observations.push('physical cross-monitor placement ' + bounds(rect).join(',') + ', DPI ' + primary.dpi + ' → ' + secondary.dpi + ' → ' + (await target.display()).dpi);
  }
  const id2 = await pick();
  await call('present', {objectId: id2, rect: targetRect});
  await target.command('dialog');
  await until(async () => (await target.state()).modal === 'modal', 'owned modal');
  const modalResult = await call('release', {objectId: id2});
  assert.equal(modalResult.results[0].state, 'left-in-windows');
  assert.equal((await target.state()).modal, 'modal');
  assert.deepEqual((await target.state()).bounds, bounds(targetRect));
  observations.push('owned modal remained open at working position on release');
  await target.command('end-dialog');
  const second = await ui('second');
  await verifyPickers(host, target, second, s);
  const leftId = await pick();
  const rightId = await pick(second);
  const leftRect = {...targetRect, width: 290};
  const rightRect = {...leftRect, x: leftRect.x + 310};
  await assert.rejects(
      call('pair', {items: [{objectId: leftId, rect: leftRect}, {objectId: rightId, rect: leftRect}]}),
      /pair-outside-workspace/);
  await call('pair', {items: [{objectId: leftId, rect: leftRect}, {objectId: rightId, rect: rightRect}]});
  await until(
      async () => JSON.stringify((await target.state()).bounds) === JSON.stringify(bounds(leftRect)),
      'first paired DWM frame');
  await until(
      async () => JSON.stringify((await second.state()).bounds) === JSON.stringify(bounds(rightRect)),
      'second paired DWM frame');
  for (const item of [target, second]) {
    await item.command('click');
    await until(async () => (await item.state()).focus === 'foreground', 'paired input ownership');
    await delay(220);
    await item.command('type');
  }
  assert.equal((await target.state()).contents.length, 12);
  await until(async () => (await second.state()).contents === '428641', 'second fixture input');
  await call('park', {objectId: rightId, hasPreview: false});
  assert.deepEqual((await call('release', {objectId: leftId})).results.map(r => r.state), ['restored']);
  assert.deepEqual((await call('release', {objectId: rightId})).results.map(r => r.state), ['restored']);
  await until(
      async () => JSON.stringify((await second.state()).bounds) === JSON.stringify(second.initial.bounds),
      'paired release');
  observations.push(
      'two independent native windows accepted focus and keyboard input at their separate verified DWM frames; overlap rejected and both restored');
  await second.command('exit');
  await target.command('focus');
  const beforeDrag = (await target.state()).bounds;
  const dragId = await pick(target, true);
  const landed = (await target.state()).bounds;
  assert.notDeepEqual(landed, beforeDrag);
  await call('present', {objectId: dragId, rect: targetRect});
  assert.equal((await call('release', {objectId: dragId})).results[0].state, 'restored');
  await until(
      async () => JSON.stringify((await target.state()).bounds) === JSON.stringify(beforeDrag),
      'pre-drag placement restored');
  observations.push(
      'physical titlebar move and drop onto native strip + picker confirmation restored pre-drag position');
  const id3 = await pick();
  const finalRect = {...targetRect, x: targetRect.x + 50};
  await call('present', {objectId: id3, rect: finalRect});
  await host.command('click');
  await until(async () => (await host.state()).focus === 'foreground', 'host regained genuine foreground');
  const refreshImage = await call('preview', {objectId: id3});
  await call('park', {objectId: id3, hasPreview: !!refreshImage.dataUrl});
  clearInterval(renew);
  s.child.stdin.end();
  await until(() => s.child.exitCode !== null, 'EOF cleanup');
  await until(
      async () => JSON.stringify((await target.state()).bounds) === JSON.stringify(bounds(targetRect)),
      'pipe-close restore');
  observations.push('host foreground, preview, park, then pipe EOF restored original bounds and helper exited ' + s.child.exitCode);
  const crashed = start(host);
  await crashed.call('hello');
  await crashed.call('lease', {ttlMs: 3000});
  renew = setInterval(() => crashed.call('lease', {ttlMs: 3000}).catch(() => {}), 700);
  const interrupted = await pick(target, false, crashed);
  await crashed.call('present', {objectId: interrupted, rect: finalRect});
  clearInterval(renew);
  crashed.child.kill();
  await until(
      () => crashed.child.exitCode !== null || crashed.child.signalCode !== null,
      'crashed helper termination');
  const replay = spawnSync(
      helper, ['--recover', '--state', path.join(run, 'journal')], {encoding: 'utf8', windowsHide: true});
  assert.equal(replay.status, 0);
  assert.deepEqual(JSON.parse(replay.stdout).results, [{objectId: interrupted, state: 'restored'}]);
  await until(
      async () => JSON.stringify((await target.state()).bounds) === JSON.stringify(beforeDrag),
      'restore-only helper recovery');
  observations.push(
      'abrupt helper termination recovered once through same logon lock and verified window identity');
  const expired = start(host);
  await expired.call('hello');
  await expired.call('lease', {ttlMs: 3000});
  const timeoutId = await pick(target, false, expired);
  await expired.call('present', {objectId: timeoutId, rect: finalRect});
  await expired.call('lease', {ttlMs: 400});
  await until(() => expired.child.exitCode !== null, 'lease deadline');
  await until(
      async () => JSON.stringify((await target.state()).bounds) === JSON.stringify(beforeDrag),
      'lease timeout restore');
  observations.push('lost renewal restored the window and ended the helper');
  if (process.argv.includes('--cycles20')) {
    const timings = [];
    let frames = 0;
    for (let index = 0; index < 20; index++) {
      const cycle = start(host);
      await cycle.call('hello');
      await cycle.call('lease', {ttlMs: 3000});
      renew = setInterval(() => cycle.call('lease', {ttlMs: 3000}).catch(() => {}), 750);
      const objectId = await pick(target, false, cycle);
      const frame = await cycle.call('preview', {objectId});
      if (frame.dataUrl) frames++;
      await cycle.call('park', {objectId, hasPreview: !!frame.dataUrl});
      const startTime = performance.now();
      await cycle.call('present', {objectId, rect: finalRect});
      timings.push(performance.now() - startTime);
      assert.equal((await cycle.call('close')).results[0].state, 'restored');
      clearInterval(renew);
      await until(() => cycle.child.exitCode !== null, 'cycle helper process to exit');
      await until(async () => JSON.stringify((await target.state()).bounds) === JSON.stringify(beforeDrag),
                  'cycle original frame');
    }
    timings.sort((a, b) => a - b);
    observations.push('20 full native sessions exited and restored their source; ' + frames +
                      ' first frames, present acknowledgement P95 ' + timings[18].toFixed(1) + ' ms');
  }
  await writeFile(path.join(run, 'results.json'), JSON.stringify(observations, null, 2));
  console.log(JSON.stringify({run, observations}, null, 2));
}
try {
  await exercise();
} finally {
  clearInterval(renew);
  for (const child of children)
    if (child.stdin && child.exitCode === null)
      child.stdin.end();
  await delay(500);
  for (const child of children.reverse())
    if (child.exitCode === null)
      child.kill();
  for (const close of closeLaunchedWindows) close();
}
