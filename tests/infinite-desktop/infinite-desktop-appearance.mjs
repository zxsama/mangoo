import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";

async function escape(cdp) {
  for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent",
    {type, key:"Escape", code:"Escape", windowsVirtualKeyCode:27});
}

async function menuRows(cdp, selector) {
  return cdp.evalJson(`(() => {
    const menu = document.querySelector(${JSON.stringify(selector)});
    if (!menu || getComputedStyle(menu).visibility !== "visible") return null;
    return Array.from(menu.querySelectorAll('.overlay-menu-item')).map(el => {
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      return {x:r.x, top:r.top, bottom:r.bottom, width:r.width, fill:s.backgroundColor,
        selected:el.dataset.selected === 'true', style:[s.display,s.borderTopWidth,s.fontFamily,s.fontSize,s.textAlign,s.borderRadius]};
    });
  })()`);
}

export async function libraryMenuReference({cdp, click, wait, run}) {
  await cdp.send("Page.bringToFront");
  const base = await cdp.evalJson(`(() => {
    const menu = document.createElement('div'), item = document.createElement('button');
    menu.className = 'overlay-menu-list'; item.className = 'overlay-menu-item';
    menu.style.position = 'fixed'; menu.style.left = '-10000px';
    menu.append(item); document.body.append(menu);
    try {
      const s = getComputedStyle(item);
      return [getComputedStyle(menu).display, s.display, s.borderTopWidth, s.backgroundColor, s.appearance];
    } finally { menu.remove(); }
  })()`);
  assert.deepEqual(base, ["grid","flex","0px","rgba(0, 0, 0, 0)","none"], "shared menu base");
  const rows = await wait(async () => {
    const rows = await menuRows(cdp, "#layout-root .overlay-titlebar-menu");
    if (rows?.length) return rows;
    if (!await cdp.evalJson("!!document.querySelector('.layout-menu-trigger[aria-expanded=true]')")) await click(".layout-menu-trigger");
    return null;
  }, "Library menu rows");
  await wait(() => cdp.evalJson("document.querySelector('#layout-root')?.dataset.overlayState === 'open'"), "Library menu transition");
  await cdp.screenshot(path.join(run, "library-menu.png"));
  await escape(cdp);
  await wait(() => cdp.evalJson("!document.getElementById('layout-root')"), "Library menu closed");
  return rows.find(row => !row.selected).style;
}

export async function checkMenus({cdp, click, wait, run, reference, addMenuLabel}) {
  const observed = {};
  for (const [key, label] of [["layout","工作区"],["add",addMenuLabel],["arrange","排列"],["locate","定位对象"],["objects","更多操作 · 启动区"]]) {
    if (key === "objects") {
      const point = await cdp.evalJson(`(() => {
        const r = document.querySelector('.infd-card[aria-label="启动区"]').getBoundingClientRect();
        return {x:r.x+r.width/2,y:r.y+15};
      })()`);
      await cdp.send("Input.dispatchMouseEvent", {type:"mouseMoved", ...point});
    }
    await click("button", label);
    const selector = key === "objects" ? "#infd-menu.context-menu" : "#infd-menu .overlay-titlebar-menu";
    const rows = await wait(async () => {
      const rows = await menuRows(cdp, selector);
      return rows?.length && rows[0].width > 0 ? rows : null;
    }, "project menu rows for " + label);
    for (const [i,row] of rows.entries()) {
      assert.equal(row.style[1], "0px");
      if (!row.selected) assert.equal(row.fill, "rgba(0, 0, 0, 0)", "native button fill in " + label);
      assert.ok(Math.abs(row.width - rows[0].width) < 1 && Math.abs(row.x - rows[0].x) < 1, "one row per action");
      if (i) assert.ok(row.top >= rows[i-1].bottom - 0.5, "menu rows overlap");
      if (key !== "objects") assert.deepEqual(row.style, reference, "Library menu style for " + label);
    }
    observed[key] = rows.length;
    await wait(() => cdp.evalJson("document.querySelector('#infd-menu')?.dataset.overlayState === 'open'"), "plugin menu transition");
    if (key === "locate") {
      assert.ok(await cdp.evalJson(`(() => {
        const input = document.querySelector('#infd-menu [role=combobox]');
        const selected = document.querySelector('#infd-results [role=option][aria-selected=true]');
        return !!selected && input === document.activeElement && input.getAttribute("aria-activedescendant") === selected.id;
      })()`), "the finder keeps input focus and identifies the Enter target");
    }
    await cdp.screenshot(path.join(run, "menu-" + key + ".png"));
    if (key === "locate") {
      await cdp.send("Input.insertText", {text:"启动"});
      await wait(() => cdp.evalJson(`(() => {
        const matches = document.querySelectorAll('#infd-results [role=option]');
        return matches.length === 1 && matches[0].ariaLabel === '启动区' &&
          matches[0].id === document.activeElement?.getAttribute("aria-activedescendant");
      })()`), "typing directly filters the finder and updates the Enter target");
    }
    if (key === "layout") {
      await click("#infd-menu button", "保存布局…");
      await wait(() => cdp.evalJson("!!document.querySelector('#infd-name.library-operation-dialog .overlay-field-input:focus')"), "focused shared dialog field");
      await wait(() => cdp.evalJson("document.querySelector('#infd-name')?.dataset.overlayState === 'open'"), "layout dialog transition");
      await cdp.screenshot(path.join(run, "layout-dialog.png"));
    }
    await escape(cdp);
    await wait(() => cdp.evalJson("!document.querySelector('#infd-menu,#infd-name')"), "plugin popup closed");
  }
  await click("button", "工作区");
  await click("#infd-menu button", "快捷键与手势…");
  await wait(() => cdp.evalJson("document.querySelector('#infd-shortcuts')?.dataset.overlayState === 'open'"), "gesture guide");
  assert.ok(await cdp.evalJson(`(() => {
    const dialog = document.querySelector('#infd-shortcuts'), r = dialog.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= innerHeight && !!dialog.querySelector('button') &&
      Array.from(dialog.querySelectorAll('dl > div')).every(el => el.scrollWidth <= el.clientWidth + 1) &&
      dialog.innerText.includes('Win + 滚轮') && dialog.innerText.includes('F11');
  })()`), "Windows navigation shortcuts fit the shared modal");
  await cdp.screenshot(path.join(run, "gesture-guide.png"));
  await escape(cdp);
  await wait(() => cdp.evalJson("!document.querySelector('#infd-shortcuts')"), "gesture guide closed");
  return observed;
}

export async function watchOpening(cdp) {
  await cdp.evalJson(`(() => {
    window.__testWorkspaceOpening = null;
    const observer = new MutationObserver(() => {
      const card = document.querySelector('.library-loading-overlay--solid .library-loading-card');
      if (card?.textContent.includes('无限桌面') && card.querySelector('.library-loading-spinner')) {
        window.__testWorkspaceOpening = card.textContent;
        observer.disconnect();
      }
    });
    observer.observe(document.body,{subtree:true,childList:true,characterData:true});
    return true;
  })()`);
}

export async function checkMaterial(cdp, run) {
  const opening = await cdp.evalJson("window.__testWorkspaceOpening");
  assert.equal(opening, "正在打开无限桌面…");
  const variants = [];
  for (const [name, color, opacity] of [["cool", "#385a81", 0.45], ["warm", "#88582f", 0.9]]) {
    await cdp.evalJson(`(() => {
      const channel = new BroadcastChannel('mangoo-preferences');
      channel.postMessage({source:'workspace-appearance-test',kind:'interfaceStyle',
        value:{centerOverlayColor:${JSON.stringify(color)},centerOpacity:${opacity}}});
      channel.close();
      return true;
    })()`);
    await delay(400);
    const sample = await cdp.evalJson(`(() => {
      const column = document.querySelector('.workbench-column-center');
      const title = column.querySelector('.shell-titlebar'), tools = column.querySelector('.infd-toolbar');
      const canvas = column.querySelector('.infd-canvas');
      const titleBox = title.getBoundingClientRect(), toolsBox = tools.getBoundingClientRect(), scene = canvas.getBoundingClientRect();
      const drag = tools.querySelector('.infd-titlebar-drag').getBoundingClientRect();
      const x = Math.round(drag.x + drag.width / 2);
      function layers(el) {
        const chain = [];
        while(el && el!==column) {
          const s = getComputedStyle(el);
          chain.push([el.className, s.backgroundColor,s.backgroundImage,s.backdropFilter]);
          el = el.parentElement;
        }
        return chain;
      }
      return {titleBottom:titleBox.bottom, canvasTop:scene.top, toolbarInTitle:title.contains(tools),
        dragWidth:drag.width, points:[titleBox.bottom-6,toolsBox.top+6,scene.top+10].map(y=>({x,y:Math.round(y)})),
        width:innerWidth,fill:getComputedStyle(column).getPropertyValue('--glass-center-fill'),
        layers:[...layers(title),...layers(tools),...layers(canvas)]};
    })()`);
    assert.ok(sample.toolbarInTitle && Math.abs(sample.canvasTop-sample.titleBottom) < 1, "single titlebar above canvas");
    assert.ok(sample.dragWidth >= 24, "visible titlebar drag space");
    for (const [layer, fill, image, filter] of sample.layers) {
      assert.deepEqual([fill,image,filter], ["rgba(0, 0, 0, 0)","none","none"], "unexpected material on " + layer);
    }
    const file = path.join(run, "appearance-" + name + ".png");
    await cdp.screenshot(file);
    const {data, info} = await sharp(file).ensureAlpha().raw().toBuffer({resolveWithObject:true});
    const scale = info.width / sample.width;
    const pixels = sample.points.map(({x,y}) => {
      const offset = (Math.round(y*scale)*info.width+Math.round(x*scale))*4;
      return [...data.subarray(offset,offset+4)];
    });
    for (const pixel of pixels.slice(1)) {
      assert.ok(pixel.every((v,i)=>Math.abs(v-pixels[0][i])<=12), name+" material seam: "+JSON.stringify(pixels));
    }
    variants.push({name,fill:sample.fill,pixels});
  }
  assert.notEqual(variants[0].fill, variants[1].fill);
  assert.notDeepEqual(variants[0].pixels[2], variants[1].pixels[2]);
  return {opening, variants};
}

export async function checkTargetPickers({cdp, run, fixture, click, wait, pid}) {
  const folder = path.join(run, "Target-picker");
  fs.mkdirSync(folder);
  const directory = "Workspace folder";
  const application = "Workspace app.exe";
  const shortcut = "Workspace link.lnk";
  fs.mkdirSync(path.join(folder, directory));
  fs.copyFileSync(fixture,path.join(folder,application));
  execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",
    "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:MANGOO_LINK); $s.TargetPath=$env:MANGOO_TARGET; $s.Save()"],
    {windowsHide:true,env:{...process.env,MANGOO_LINK:path.join(folder,shortcut),MANGOO_TARGET:path.join(folder,application)}});
  const verified = [];
  for (const [menu,title,item] of [
    ["目录磁贴…","选择文件夹",directory],["应用磁贴…","选择应用程序",application],["快捷方式磁贴…","选择快捷方式",shortcut]
  ]) {
    await click("button","添加磁贴");
    await click("button,[role=menuitem]",menu);
    const image = path.join(run,"target-"+verified.length+".png");
    const framework = execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",
      path.resolve("tests/infinite-desktop/infinite-desktop-target-picker.ps1"),String(pid),title,folder,item,image,
      ...(verified.length ? [] : ["-CheckEditMenu"])],
      {windowsHide:true,encoding:"utf8",timeout:30000}).trim();
    assert.equal(framework,"WPF");
    await wait(() => cdp.evalJson(`[...document.querySelectorAll('.infd-tiles button')].some(el=>el.textContent.includes(${JSON.stringify(item)}))`), "added " + item);
    verified.push({menu, title, item, ...(verified.length ? {} : {editMenu:"right-click and Escape restored field focus"})});
  }
  await wait(() => cdp.evalJson("[...document.querySelectorAll('.infd-tiles [data-tile] img.infd-target-icon')].filter(i=>i.naturalWidth>0).length>=3"), "three native tile icons");
  await cdp.screenshot(path.join(run,"native-icons.png"));
  // Exercise both branches of the tile context menu on a real saved target.
  for (const [action, panel, image] of [
    ["重命名磁贴…", "#infd-name.library-operation-dialog", "tile-name.png"],
    ["图标与颜色…", "#infd-appearance.library-appearance-editor", "tile-appearance.png"]
  ]) {
    const point = await cdp.evalJson(`(() => {
      const tile = document.querySelector('.infd-tiles button[data-tile]'), r = tile.getBoundingClientRect();
      return {x:r.x+r.width/2,y:r.y+r.height/2};
    })()`);
    await cdp.send("Input.dispatchMouseEvent", {type:"mouseMoved", ...point});
    for (const type of ["mousePressed","mouseReleased"]) await cdp.send("Input.dispatchMouseEvent",
      {type, ...point, button:"right", buttons:type === "mousePressed" ? 2 : 0, clickCount:1});
    await click("#infd-menu.context-menu button",action);
    await wait(() => cdp.evalJson(`document.querySelector(${JSON.stringify(panel)})?.dataset.overlayState === 'open'`), action);
    await cdp.screenshot(path.join(run,image));
    await escape(cdp);
    await wait(() => cdp.evalJson(`!document.querySelector(${JSON.stringify(panel)})`), "dismiss " + action);
  }
  return verified;
}
