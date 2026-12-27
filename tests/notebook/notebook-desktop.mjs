// Exercise the packaged web bundle, Electron shell and real Core against an isolated host.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { zipSync, strToU8 } from "fflate";
import sharp from "sharp";
import { connectCdp } from "../../tools/dev/cdp-client.mjs";
import { verifyNotebookReadingLayout } from "./notebook-reading-layout.mjs";
import { availableLoopbackPort } from "../../tools/dev/web-dev-url.mjs";
import {
  managedLibraryHostEnv,
  createAndActivateManagedLibrary,
  resolveCoreBinary,
} from "../../tools/dev/managed-library-harness.mjs";

const repo = process.cwd();
const output = path.join(repo, ".tmp", "notebook-desktop");
await mkdir(output, { recursive: true });
const dir = await mkdtemp(path.join(output, "run-"));
const port = await availableLoopbackPort(0);
const debugPort = await availableLoopbackPort(0);
const origin = "http://127.0.0.1:" + port;
const token = randomBytes(32).toString("hex");
const packaged = process.argv.includes("--packaged");
const appDirectory = path.join(repo, ".data", "desktop-release", "win-unpacked");
const binary = packaged ? path.join(appDirectory, "resources", "core", "mangoo-core.exe") : resolveCoreBinary({});
const env = {
  ...process.env,
  ...managedLibraryHostEnv(dir),
  MANGOO_CORE_ADDR: "127.0.0.1:" + port,
  MANGOO_SESSION_TOKEN: token,
  MANGOO_ALLOWED_ORIGIN: origin,
  MANGOO_WEB_DIR: packaged ? path.join(appDirectory, "resources", "web") : path.join(repo, "apps/web/dist"),
  MANGOO_SERVE_WEB: "1",
  MANGOO_PLUGINS_DIR: path.join(path.dirname(binary), "bundled-plugins"),
  MANGOO_PLUGIN_STATE_DIR: path.join(dir, "plugin-state"),
  MANGOO_PARENT_PID: String(process.pid),
};
const isolatedBinary = path.join(dir, path.basename(binary));
await copyFile(binary, isolatedBinary);
const isolatedPlugins = path.join(dir, "bundled-plugins");
await cp(env.MANGOO_PLUGINS_DIR, isolatedPlugins, { recursive: true });
env.MANGOO_PLUGINS_DIR = isolatedPlugins;
const core = spawn(isolatedBinary, [], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
const stopped = once(core, "close");
let coreLog = "";
core.stdout.on("data", (b) => (coreLog += b));
core.stderr.on("data", (b) => (coreLog += b));
const api = async (route, method = "GET", body) => {
  const r = await fetch(origin + "/api" + route, {
    method,
    headers: { "x-mangoo-session": token, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const text = await r.text();
  assert.ok(r.ok, route + " " + r.status + " " + text);
  return text ? JSON.parse(text) : null;
};
const wait = async (fn, label, timeout = 30000) => {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      const ok = await fn();
      if (ok) {
        console.log(`${label} · ${Date.now() - (end - timeout)} ms`);
        return ok;
      }
    } catch (e) {
      last = e;
    }
    await delay(100);
  }
  throw Error("Timed out: " + label + (last ? " · " + last.message : ""));
};
const archives = (obj) =>
  Buffer.from(
    zipSync(Object.fromEntries(Object.entries(obj).map(([key, value]) => [key, strToU8(value)]))),
  ).toString("base64");
// A visible offline reference strip exercises image collection and reading width.
const swatches = await sharp(Buffer.from([41, 57, 64, 75, 100, 99, 124, 151, 137,
  171, 172, 144, 195, 157, 112, 166, 119, 95]), { raw: { width: 6, height: 1, channels: 3 } })
  .resize(510, 36, { kernel: "nearest", fit: "fill" }).png().toBuffer();
const files = [
  [
    "材质评审手册.md",
    Buffer.from([
      "在相同的观察条件下比较陶瓷与织物，记录不同光照下的高光边缘和漫反射过渡。",
      "## 参考色组",
      "![材质参考色](sample.png)",
      "## 评审清单",
      "- [x] 固定相机和参考光源\n- [ ] 补充侧光下的材质对比",
      "> 同一组对比图使用同一套相机和色彩空间设置。",
      "## 取样记录",
      "| 材质 | 观察项 |\n| --- | --- |\n| 陶瓷 | 高光边缘 |\n| 棉布 | 漫反射过渡 |",
    ].join("\n\n")).toString("base64"),
    "text/markdown",
  ],
  [
    "sample.png",
    swatches.toString("base64"),
    "image/png",
  ],
  [
    "网页.html",
    Buffer.from("<!doctype html><h1>网页示例</h1><script>document.title='demo'</script>").toString(
      "base64",
    ),
    "text/html",
  ],
  [
    "电子书.epub",
    archives({
      mimetype: "application/epub+zip",
      "META-INF/container.xml": '<container><rootfile full-path="OEBPS/content.opf"/></container>',
      "OEBPS/content.opf":
        '<package><manifest><item id="c1" href="chapter.xhtml"/></manifest><spine><itemref idref="c1"/></spine></package>',
      "OEBPS/chapter.xhtml": "<html><body><h1>第一章</h1><p>离线阅读</p></body></html>",
    }),
    "application/epub+zip",
  ],
  [
    "计划.docx",
    archives({
      "[Content_Types].xml":
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      "_rels/.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
      "word/document.xml":
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>目录审阅</w:t></w:r></w:p></w:body></w:document>',
    }),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ],
];
let electron, cdp, manager, settingsCdp;
const browser = async (expression) => {
  const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails)
    throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
const click = (label) =>
  browser(
    `(()=>{const el=[...document.querySelectorAll('button')].find(x=>(x.getAttribute('aria-label')===${JSON.stringify(label)} || x.textContent.trim()===${JSON.stringify(label)}) && x.offsetWidth && !x.disabled);if(!el)throw Error('Button unavailable: '+${JSON.stringify(label)});el.click()})()`,
  );
async function clickDocumentButton(label) {
  const point = await browser(`(() => {
    const button = [...document.querySelectorAll('.notebook-document button')].find(el =>
      el.checkVisibility() && !el.disabled && (el.ariaLabel === ${JSON.stringify(label)} || el.textContent.trim() === ${JSON.stringify(label)}));
    const rect = button.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  })()`);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdp.send("Input.dispatchMouseEvent", { ...point, type, button: "left", clickCount: 1 });
  }
}
const capturedMenus = new Set();
async function chooseNotebookCommand(menu, command) {
  const visiblePoint = (selector, name) => browser(`(() => {
    for (const option of document.querySelectorAll(${JSON.stringify(selector)})) {
      if ((option.ariaLabel || option.textContent.trim()) !== ${JSON.stringify(name)} ||
        option.disabled || option.getAttribute('aria-disabled') === 'true') continue;
      const r = option.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      if (r.width && r.height && option.contains(document.elementFromPoint(x, y))) return { x, y };
    }
    return null;
  })()`);
  const clickPoint = async (selector, label) => {
    const point = await wait(() => visiblePoint(selector, label), "visible notebook command " + label, 5000);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
    }
  };
  const trigger = menu === "添加" ? '.workbench-column-body-left .nb-tree-tools button[aria-haspopup="menu"]' : 'button[aria-haspopup="menu"]';
  await clickPoint(trigger, menu);
  if (menu === "添加") {
    const listed = await wait(() => browser(`(() => {
      const rows = [...document.querySelectorAll('[role=menu][aria-label="添加到目录"] [role=menuitem]')].filter(el => el.checkVisibility());
      return rows.length && rows.map(el => el.ariaLabel || el.textContent.trim());
    })()`), "add menu lists create and import actions");
    assert.deepEqual(listed, ["新建 Markdown 笔记", "新建 HTML 笔记", "新建文件夹", "导入文件", "导入文件夹"]);
  }
  if (!capturedMenus.has(menu)) {
    await wait(() => browser("!!document.querySelector('[data-overlay-state=open] [role=menuitem]')"), "notebook menu finished opening");
    const menuRowsAligned = await browser(`(() => {
      const rows = [...document.querySelectorAll('[data-overlay-state=open] [role=menuitem]')];
      return rows.length > 0 && rows.every(row => {
        const box = row.getBoundingClientRect(), list = row.closest('[role=menu]').getBoundingClientRect();
        return box.height >= 30 && Math.abs(box.width - list.width) <= 1 && getComputedStyle(row).borderTopWidth === '0px';
      });
    })()`);
    assert.ok(menuRowsAligned, menu + " uses full-width, aligned menu targets");
    await cdp.screenshot(path.join(dir, menu === "添加" ? "add-menu.png" : "note-actions.png"));
    capturedMenus.add(menu);
  }
  await clickPoint('[role="menuitem"]', command);
}
const fill = (selector, text) =>
  browser(
    `(()=>{const el=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,${JSON.stringify(text)});el.dispatchEvent(new Event("input",{bubbles:true}))})()`,
  );
const has = (selector) => browser(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
const switcher = () => wait(async () => {
  if (await has(".library-switcher-list[aria-busy=false] .library-switcher-main")) return true;
  if (await has(".shell-library-switcher-button[aria-expanded=false]:not(:disabled)")) {
    await titlebarClick("library-switcher");
  }
  return false;
}, "open the ready library switcher");
const leftControls = ["library-switcher", "open-plugins", "open-settings", "locate-folder", "toggle-sidebars"];
const shellControls = [...leftControls, "utility-separator", "notifications", "window-minimize", "window-maximize", "window-close"];
async function verifyButtonIcons(client, selector) {
  const evidence = await client.evalJson(`(() => {
    const svgs = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(svg => svg.checkVisibility());
    const mismatches = [];
    for (const svg of svgs) {
      const path = svg.querySelector('path:last-child');
      const originalStyle = path.getAttribute('style');
      const style = getComputedStyle(path);
      const before = [style.d, style.transform];
      const bold = style.getPropertyValue('--button-icon-path').trim();
      const fit = style.getPropertyValue('--button-icon-transform').trim();
      path.style.d = bold;
      path.style.transform = fit;
      if (!bold || !fit || before[0] !== style.d || before[1] !== style.transform) mismatches.push(svg.dataset.buttonIcon);
      if (originalStyle === null) path.removeAttribute('style'); else path.setAttribute('style', originalStyle);
    }
    return { count: svgs.length, mismatches };
  })()`);
  assert.ok(evidence.count > 0, "expected button icons in " + selector);
  assert.deepEqual(evidence.mismatches, [], "bold artwork and calibrated fit in " + selector);
}
const titlebarGeometry = () => browser(`(() => {
  const selectors = ${JSON.stringify(shellControls)};
  return Object.fromEntries(selectors.map(id => {
    const selector = id === 'utility-separator' ? '.shell-titlebar-utility-separator' : '[data-titlebar-control="' + id + '"]';
    const element = [...document.querySelectorAll(selector)].find(el => el.checkVisibility() && el.offsetWidth);
    const rect = element.getBoundingClientRect();
    return [id, { x: rect.x, y: rect.y, w: rect.width, h: rect.height, region: getComputedStyle(element).webkitAppRegion,
      inLeftHeader: !!element.closest('.workbench-column-left .shell-titlebar-left') }];
  }));
})()`);
async function settledChrome(libraryName) {
  await wait(() => browser(`document.querySelector('.shell-library-switcher-name')?.textContent === ${JSON.stringify(libraryName)}`), "active titlebar library " + libraryName);
  let previous;
  return wait(async () => {
    const current = await titlebarGeometry();
    const isStable = previous && JSON.stringify(previous) === JSON.stringify(current);
    previous = current;
    return isStable && current;
  }, "settled titlebar controls");
}
const titlebarClick = async id => {
  const { x, y } = await browser(`(() => {
    const selector = '[data-titlebar-control="' + ${JSON.stringify(id)} + '"]';
    for (const element of document.querySelectorAll(selector)) {
      const { left, top, width, height } = element.getBoundingClientRect();
      const x = left + width / 2, y = top + height / 2;
      if (width && height && element.contains(document.elementFromPoint(x, y))) return { x, y };
    }
    throw Error('No clickable control ' + selector);
  })()`);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  }
};
async function verifyRightChrome() {
  const controls = await browser(`[...document.querySelectorAll('.shell-right-actions [data-titlebar-control]')]
    .filter(button => button.checkVisibility() && button.offsetWidth)
    .map(button => {
      const svg = button.querySelector('svg');
      const icon = svg.getBoundingClientRect();
      const path = svg.querySelector('path:last-child');
      const artwork = path.getBoundingClientRect();
      const hit = button.getBoundingClientRect();
      return {
        id: button.dataset.titlebarControl, path: path.getAttribute('d'), label: button.ariaLabel,
        size: [icon.width, icon.height], hit: [hit.width, hit.height], artworkWidth: artwork.width,
        dx: icon.x + icon.width / 2 - hit.x - hit.width / 2,
        dy: icon.y + icon.height / 2 - hit.y - hit.height / 2
      };
    })`);
  const byId = Object.fromEntries(controls.map(control => [control.id, control]));
  const maximize = byId["window-maximize"];
  assert.ok(["最大化", "还原"].includes(maximize?.label), "expected a visible maximize or restore control");
  for (const [id, size, hitWidth] of [
    ["notifications", 15, 28],
    ["window-minimize", 14, 32],
    ["window-maximize", 13, 32],
    ["window-close", 14, 32],
  ]) {
    const control = byId[id];
    assert.deepEqual(control.size, [size, size], id + " renders at native size");
    assert.deepEqual(control.hit, [hitWidth, 30], id + " retains its hit target");
    assert.ok(Math.abs(control.dx) <= 0.5 && Math.abs(control.dy) <= 0.5, id + " is centered in its button");
    assert.ok(Math.round(control.artworkWidth) >= 9, id + " artwork width was " + control.artworkWidth);
  }
  return maximize;
}
const treeItem = ".workbench-column-body-left .notebook-index .notebook-item";
const dividerGeometry = () => browser(`(() => {
  const shell = document.querySelector('.app-shell').getBoundingClientRect();
  const column = document.querySelector('.workbench-column-left');
  const header = column.querySelector('.shell-titlebar-left').getBoundingClientRect();
  const tree = column.querySelector('.workbench-column-body-left .notebook-index').getBoundingClientRect();
  const center = document.querySelector('.workbench-column-center');
  const rail = document.querySelector('.shell-column-resizer-left');
  const divider = rail.getBoundingClientRect();
  const seam = getComputedStyle(rail, '::after');
  const sample = document.createElement('canvas').getContext('2d');
  sample.fillStyle = seam.backgroundColor;
  sample.fillRect(0, 0, 1, 1);
  const rect = column.getBoundingClientRect();
  const paintedEdge = (element, side) => {
    const css = getComputedStyle(element);
    const color = css.getPropertyValue('border-' + side + '-color');
    return parseFloat(css.getPropertyValue('border-' + side + '-width')) > 0
      && !['none', 'hidden'].includes(css.getPropertyValue('border-' + side + '-style'))
      && color !== 'transparent' && !color.endsWith(', 0)');
  };
  return { x: divider.x + divider.width / 2, y: divider.y + divider.height / 2,
    top: divider.top, bottom: divider.bottom, shellTop: shell.top, shellBottom: shell.bottom,
    columnTop: rect.top, columnBottom: rect.bottom, edge: rect.right, headerEdge: header.right, treeEdge: tree.right,
    headerBottom: header.bottom, treeTop: tree.top, treeWidth: tree.width,
    adjacentBorders: paintedEdge(column, 'right') || paintedEdge(center, 'left'),
    seamWidth: parseFloat(seam.width), hitWidth: divider.width, seamAlpha: sample.getImageData(0, 0, 1, 1).data[3] / 255 };
})()`);
async function dragDivider(offset) {
  const { x, y } = await dividerGeometry();
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x + offset, y, button: "left", buttons: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: x + offset, y, button: "left", clickCount: 1 });
}
const targetFor = async route => (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json())
  .find(target => target.type === "page" && target.url.startsWith(origin) && target.url.includes(route));
async function verifyNotebookHistory(libraryId) {
  await titlebarClick("notifications");
  await wait(() => has(".notification-open-center"), "open notebook titlebar bell");
  await click("打开完整通知中心");
  const target = await wait(() => targetFor("#/notifications"), "open the host notification center from the bell");
  const center = connectCdp(target.webSocketDebuggerUrl);
  await center.ready;
  try {
    await wait(() => center.evalJson("!!document.querySelector('#notification-tab-history')"), "notification history navigation");
    await center.evalJson("document.querySelector('#notification-tab-history').click()");
    await wait(() => center.evalJson("!!document.querySelector('input[aria-label=搜索通知]')"), "history search field");
    const searchHistory = query => center.evalJson(`(() => {
      const field = document.querySelector('input[aria-label=搜索通知]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(query)});
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await searchHistory("笔记保存失败");
    await wait(() => center.evalJson(`(() => {
      const rows = document.querySelectorAll('[data-notification-operation]');
      return rows.length === 1 && rows[0].dataset.notificationOperation.startsWith(${JSON.stringify(libraryId + ":plugin:com.mangoo.notebook:")}) &&
        rows[0].querySelector('strong')?.textContent === '笔记保存失败' && rows[0].querySelector('.notification-status-pill')?.textContent === '失败';
    })()`), "host history has exactly one recovered save-failure receipt");
    await center.evalJson("document.querySelector('[data-notification-operation] [aria-expanded=false]').click()");
    await wait(() => center.evalJson("document.querySelector('.notification-history-details')?.innerText.includes('《连续写作乙》保存失败，编辑内容保留在本机草稿中。')"),
      "recovered notification identifies the note and its protected draft");
    await searchHistory("笔记导入");
    const rows = await wait(() => center.evalJson(`(() => {
      const rows = [...document.querySelectorAll('[data-notification-operation]')];
      if (rows.length < 4 || !rows.every(row => row.querySelector('strong')?.textContent.startsWith('笔记导入'))) return false;
      return rows.map(row => ({
        id: row.dataset.notificationOperation,
        title: row.querySelector('strong').textContent,
        meta: row.querySelector('.notification-history-meta').innerText,
        status: row.querySelector('.notification-status-pill').textContent
      }));
    })()`), "load every notebook import batch from history");
    assert.equal(await center.evalJson("document.querySelector('.notification-history-heading .notification-heading-actions span').textContent"), "4 条记录",
      "exactly one history record for each of the four import batches");
    assert.equal(new Set(rows.map(row => row.id)).size, 4);
    const details = [];
    for (const row of rows) {
      assert.ok(row.id.startsWith(libraryId + ":plugin:com.mangoo.notebook:"), "record belongs to the active notebook plugin");
      assert.ok(row.meta.includes("工作笔记") && row.meta.includes("com.mangoo.notebook"), "history identifies the notebook library and plugin source");
      const selector = JSON.stringify('[data-notification-operation="' + row.id + '"]');
      await center.evalJson(`document.querySelector(${selector}).querySelector('[aria-expanded=false]').click()`);
      const detail = await wait(() => center.evalJson(`document.querySelector(${selector})?.querySelector('.notification-history-details')?.innerText`),
        "expand host history details for " + row.title);
      details.push({ ...row, detail });
      if (row.title === "笔记导入部分完成") await center.screenshot(path.join(dir, "notebook-import-history.png"));
      await center.evalJson(`document.querySelector(${selector}).querySelector('[aria-expanded=true]').click()`);
    }
    for (const [title, status, fragments] of [
      ["笔记导入完成", "已完成", ["成功 4 篇"]],
      ["笔记导入完成", "已完成", ["成功 1 篇"]],
      ["笔记导入部分完成", "失败", ["成功 2 篇", "失败 1 个", "不可读.zip", "无法读取 ZIP 笔记归档"]],
      ["笔记导入已停止", "已取消", ["成功 1 篇", "未导入 1 个", "停止后跳过.md"]]
    ]) {
      assert.equal(details.filter(row => row.title === title && row.status === status && fragments.every(fragment => row.detail.includes(fragment))).length, 1,
        title + " should preserve its counts and file details: " + JSON.stringify(details));
    }
  } catch (cause) {
    await center.screenshot(path.join(dir, "notebook-import-history-failure.png")).catch(() => {});
    console.error("Notification history", await center.evalJson("document.body.innerText").catch(() => ""));
    throw cause;
  } finally {
    center.close();
    await cdp.send("Target.closeTarget", { targetId: target.id });
    await cdp.send("Page.bringToFront");
  }
}
// Read the painted frame's accessibility tree. Checking srcdoc alone can pass
// while Chromium is still showing the previous document or an empty frame.
async function previewContains(text) {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const frameId = frameTree.childFrames?.find(child => child.frame.name === "mangoo-notebook-preview")?.frame.id;
  const match = tree => tree.nodes.some(node => node.role?.value === "StaticText" && node.name?.value.includes(text));
  if (frameId && match(await cdp.send("Accessibility.getFullAXTree", { frameId }))) return true;
  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json();
  for (const target of targets.filter(item => item.type === "iframe" && item.url === "about:srcdoc")) {
    const frame = connectCdp(target.webSocketDebuggerUrl);
    try {
      await frame.ready;
      if (match(await frame.send("Accessibility.getFullAXTree"))) return true;
    } finally { frame.close(); }
  }
  return false;
}
async function checkReadingGlass(filename, selector, horizontalFraction) {
  const area = await browser(`(() => {
    const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: rect.left + rect.width * ${horizontalFraction}, y: rect.top + rect.height * 0.64,
      width: innerWidth, height: innerHeight };
  })()`);
  const screenshot = path.join(dir, filename);
  await cdp.screenshot(screenshot);
  const { data, info } = await sharp(screenshot).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const x = Math.floor(area.x * info.width / area.width);
  const y = Math.floor(area.y * info.height / area.height);
  const alpha = data[(y * info.width + x) * 4 + 3];
  assert.ok(alpha > 0 && alpha < 235, `${filename} must transmit the backdrop in the reading area (alpha ${alpha}/255)`);
  return alpha;
}
try {
  await wait(() => api("/libraries"), "Core");
  const media = await createAndActivateManagedLibrary({
    baseUrl: origin + "/api",
    token,
    name: "媒体",
    databasePath: path.join(dir, "MediaDB"),
    contentRoots: [{ path: path.join(dir, "MediaFiles"), createIfMissing: true }],
  });
  await api("/plugins/discover", "POST", {});
  const plugin = "/plugins/com.mangoo.notebook";
  const installed = await api(plugin);
  await api(plugin + "/grants", "PUT", { permissions: installed.requestedPermissions });
  await api(plugin + "/enable", "POST");
  const userData = path.join(dir, "electron");
  electron = spawn(
    packaged ? path.join(appDirectory, "Mangoo.exe") : path.join(repo, "node_modules/electron/dist/electron.exe"),
    [
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userData}`,
      ...(packaged ? [] : ["apps/desktop/dist/main.js"]),
      "--mangoo-visual-harness=1",
      "--mangoo-visual-run-id=notes-acceptance",
    ],
    {
      env: {
        ...env,
        MANGOO_CORE_EXTERNAL: "1",
        MANGOO_CORE_URL: origin + "/api",
        MANGOO_WEB_URL: origin,
        MANGOO_VISUAL_HARNESS: "1",
        MANGOO_ELECTRON_USER_DATA_DIR: userData,
      },
      windowsHide: true,
      stdio: "ignore",
    },
  );
  const page = await wait(
    async () =>
      (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()).find(
        (x) => x.type === "page" && x.url.startsWith(origin),
      ),
    "desktop window",
  );
  cdp = connectCdp(page.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");
  await cdp.send("Page.enable");
  await cdp.send("Page.bringToFront");
  await wait(() => has(".shell-library-switcher-button"), "library selector");
  const mediaChrome = await settledChrome("媒体");
  const iconSizes = {
    "open-plugins": 16, "open-settings": 16, "locate-folder": 16, "toggle-sidebars": 16,
    "library-filter": 15, "library-sort": 14, "library-layout": 14
  };
  const renderedIcons = await browser(`(() => {
    const sizes = ${JSON.stringify(iconSizes)};
    return Object.fromEntries(Object.entries(sizes).map(([id, originalSize]) => {
      const selector = '[data-titlebar-control="' + id + '"] svg';
      const svg = [...document.querySelectorAll(selector)].find(el => el.getBoundingClientRect().width);
      const { width, height } = svg.getBoundingClientRect();
      const original = svg.cloneNode(false);
      original.setAttribute('width', originalSize);
      original.setAttribute('height', originalSize);
      original.setAttribute('viewBox', '0 0 256 256');
      original.removeAttribute('preserveAspectRatio');
      svg.replaceWith(original);
      const baseline = original.getBoundingClientRect();
      original.replaceWith(svg);
      return [id, {
        width, height, nominal: [Number(svg.getAttribute('width')), Number(svg.getAttribute('height'))],
        baseline: [baseline.width, baseline.height],
        fit: svg.getAttribute('preserveAspectRatio') ?? 'xMidYMid meet'
      }];
    }));
  })()`);
  for (const [id, size] of Object.entries(iconSizes)) {
    const icon = renderedIcons[id];
    assert.deepEqual(icon.nominal, [size, size], id + " keeps its original SVG dimensions");
    assert.deepEqual([icon.width, icon.height], icon.baseline, id + " keeps its original layout dimensions");
    if (icon.width < size) assert.equal(icon.fit, "xMidYMid meet", id + " keeps the drawing centered and proportional");
  }
  const switcherIcons = await browser(`[...document.querySelectorAll('.shell-library-switcher-button svg')].map(svg => svg.getBoundingClientRect().width).filter(Boolean)`);
  assert.deepEqual(switcherIcons, [16, 14], "Library identity and switcher chevrons retain their sizes");
  const initialCaption = await verifyRightChrome();
  for (const label of [initialCaption.label === "还原" ? "最大化" : "还原", initialCaption.label]) {
    await titlebarClick("window-maximize");
    await wait(() => has('[data-titlebar-control="window-maximize"][aria-label="' + label + '"]'), "window action " + label);
    await settledChrome("媒体");
    const caption = await verifyRightChrome();
    assert.equal(caption.label, label);
    assert.equal(caption.path === initialCaption.path, label === initialCaption.label, "maximize and restore use distinct symbols");
  }
  await cdp.screenshot(path.join(dir, "library-titlebar.png"));
  await cdp.screenshot(path.join(dir, "media.png"));
  await titlebarClick("library-switcher");
  await wait(async () => { await click("创建资源库…"); return true; }, "new media library action");
  await wait(() => browser("document.querySelector('#managed-library-wizard')?.dataset.overlayState === 'open'"), "media creation dialog");
  const disclosure = await browser(`(() => {
    const control = document.querySelector('.managed-library-database-toggle');
    const icon = control.querySelector('.section-disclosure-chevron').getBoundingClientRect();
    const label = control.querySelector('.section-disclosure-label').getBoundingClientRect();
    return { gap: label.left - icon.right, stroke: getComputedStyle(control).borderTopWidth, expanded: control.ariaExpanded };
  })()`);
  assert.ok(disclosure.gap >= 0 && disclosure.gap <= 8 && disclosure.stroke === "0px" && disclosure.expanded === "false");
  await verifyButtonIcons(cdp, "#managed-library-wizard button svg[data-button-icon]");
  await cdp.screenshot(path.join(dir, "create-library.png"));
  await click("取消");
  await wait(async () => !(await has("#managed-library-wizard")), "dismiss media creation");
  if (!(await has(".library-switcher-footer-action"))) await titlebarClick("library-switcher");
  await wait(async () => {
    await click("创建笔记库…");
    return true;
  }, "new notebook action");
  await wait(() => has('#managed-library-wizard input[aria-label="资源库名称"]'), "creation wizard");
  await fill('input[aria-label="资源库名称"]', "工作笔记");
  await browser("document.querySelector('.managed-library-database-toggle').click()");
  await fill("#managed-library-database-editor input", path.join(dir, "NotebookDB"));
  await wait(async () => {
    await click("创建并打开");
    return true;
  }, "submit creation");
  await wait(() => has(".notebook-workspace"), "notebook workspace", 12000);
  const id = (await api("/libraries/active")).library.libraryUuid;
  const notes = "/notebooks/" + id + "/notes";
  const createFolder = async (name) => {
    await chooseNotebookCommand("添加", "新建文件夹");
    await wait(() => has('input[aria-label="文件夹名称"]'), "folder name");
    await fill('input[aria-label="文件夹名称"]', name);
    await click("确认新建文件夹");
    await wait(() => browser(`[...document.querySelectorAll('[role=treeitem][data-folder-id]')].some(node => node.textContent.includes(${JSON.stringify(name)}))`), "folder created " + name);
  };
  await createFolder("项目资料");
  await createFolder("视觉开发");
  await wait(() => has("[data-folder-id][aria-level='2'][aria-label='视觉开发']"), "nested folder position");
  await click("重命名文件夹");
  await fill('input[aria-label="文件夹名称"]', "材质研究");
  await click("确认重命名");
  await wait(() => has("[data-folder-id][aria-label='材质研究']"), "renamed nested folder");
  await createFolder("临时");
  await click("删除空文件夹");
  await click("确认删除空文件夹");
  await wait(async () => !(await has("[data-folder-id][aria-label='临时']")), "removed empty folder");
  await chooseNotebookCommand("添加", "新建 Markdown 笔记");
  await wait(() => has(".cm-content"), "live editor");
  await fill('input[aria-label="笔记标题"]', "渲染调研");
  await fill(".notebook-search input", "曝光");
  await browser("document.querySelector('.cm-content').focus()");
  await cdp.send("Input.insertText", { text: "# 光照笔记\n\n记录材质与曝光。" });
  await click("搜索正文");
  await wait(() => browser("document.querySelector('.notebook-search-feedback')?.textContent.includes('标题和正文 · 1 篇')"),
    "immediate full-text search saves the current draft first");
  await browser("document.querySelector('[role=treeitem][data-note-id]').click()");
  await wait(() => browser("document.querySelector('.cm-search input')?.value === '曝光' && document.querySelector('.cm-searchMatch-selected')?.textContent === '曝光'"),
    "opening a search result locates the query in the note");
  await browser("document.querySelector('.cm-search button[name=close]').click()");
  await fill(".notebook-search input", "");
  await wait(async () => {
    const list = await api(notes);
    return (
      list[0]?.title === "渲染调研" && (await api(notes + "/" + list[0].id)).markdown.includes("曝光")
    );
  }, "autosaved note");
  await browser(
    `(()=>{const data=new DataTransfer(); for(const [name,b64,type] of ${JSON.stringify(files)})data.items.add(new File([Uint8Array.from(atob(b64),v=>v.charCodeAt(0))],name,{type}));const input=document.querySelector('input[type=file][accept]');input.files=data.files;input.dispatchEvent(new Event('change',{bubbles:true}))})()`,
  );
  await wait(
    async () =>
      (await api(notes)).length === 5 &&
      !(await browser("document.querySelector('.notebook-document')?.getAttribute('aria-busy') === 'true'")),
    "completed import",
  );
  const directoryCount = ".workbench-column-body-left .nb-tree-tools [aria-label='选择根目录'] .nb-tree-count[aria-label='5 篇笔记']";
  await wait(() => has(directoryCount), "directory heading shows the imported library total");
  const selectNote = async (name) => {
    const id = (await api(notes)).find(note => note.title === name)?.id;
    assert.ok(id, "No stored note " + name);
    await wait(
      async () =>
        browser(
          `(()=>{const el=document.querySelector('[data-note-id="'+${JSON.stringify(id)}+'"][role="treeitem"]:not(:disabled)');if(el && el.offsetWidth)el.click();return !!el?.offsetWidth})()`,
        ),
      "select " + name,
    );
    await wait(
      () => browser(`document.querySelector('.notebook-title')?.value===${JSON.stringify(name)}`),
      "open " + name,
    );
  };
  const expectMaterialNoteIcon = async (name, icon, selectedKey = null) => {
    await wait(() => browser(`(() => {
      const tab = document.querySelector('.notebook-titlebar-tabs [role=tab][aria-selected=true]');
      if (tab?.title !== ${JSON.stringify(name)}) return false;
      const id = tab.closest('[data-tab-id]').dataset.tabId;
      const row = document.querySelector('[role=treeitem][data-note-id="' + CSS.escape(id) + '"]');
      return [row, tab].every(item => {
        const svg = item?.querySelector(':scope > svg');
        if (svg?.dataset.materialIcon !== ${JSON.stringify(icon)} || svg.getAttribute('data-identity-icon') !== ${JSON.stringify(selectedKey)}) return false;
        const artwork = svg.getBBox();
        return artwork.width > 0 && artwork.height > 0;
      });
    })()`), name + " shows the " + icon + " theme artwork in its directory row and titlebar tab");
  };
  await fill(".notebook-search input", "曝光");
  await click("搜索正文");
  await wait(
    () =>
      browser(
        "document.querySelectorAll('[role=treeitem][data-note-id]').length === 1 && document.querySelector('[role=treeitem][data-note-id]')?.ariaLabel === '渲染调研.md'",
      ),
    "library full-text search",
  );
  assert.ok(await has(directoryCount), "the filtered directory keeps its library total");
  await fill(".notebook-search input", "");
  await selectNote("网页");
  await expectMaterialNoteIcon("网页", "html");
  await selectNote("材质评审手册");
  await expectMaterialNoteIcon("材质评审手册", "markdown");
  const directoryFiles = await browser(`[...document.querySelectorAll('.workbench-column-body-left [role=treeitem][data-note-id]')]
    .map(row => {
      const stem = row.querySelector('.nb-tree-basename').getBoundingClientRect();
      const suffix = row.querySelector('.nb-tree-extension').getBoundingClientRect();
      return { name: row.textContent.trim(), label: row.ariaLabel, tooltip: row.title,
        icon: row.querySelector(':scope > svg')?.dataset.materialIcon,
        inline: suffix.width > 0 && Math.abs(stem.right - suffix.left) < .05 && Math.abs(stem.top - suffix.top) < .05 };
    })`);
  const filenameIcons = { "渲染调研.md": "markdown", "材质评审手册.md": "markdown", "网页.html": "html", "电子书.epub": "epub", "计划.docx": "word" };
  assert.deepEqual(directoryFiles.map(file => file.name).sort(), Object.keys(filenameIcons).sort(),
    "the directory shows each new and imported filename with its extension exactly once");
  for (const file of directoryFiles) {
    assert.equal(file.icon, filenameIcons[file.name], "Material file artwork for " + file.name);
    assert.ok(file.inline, "suffix follows the basename on the same line for " + file.name);
    assert.equal(file.label, file.name, "accessible filename for " + file.name);
    assert.equal(file.tooltip, file.name, "full filename tooltip for " + file.name);
  }
  await fill(".notebook-search input", "网页.HTML");
  const htmlFilenameResult = '[role=treeitem][aria-label="网页.html"]';
  await wait(async () => await has(htmlFilenameResult) && await browser("document.querySelectorAll('[role=treeitem][data-note-id]').length === 1"), "find the displayed filename with its extension");
  await click("搜索正文");
  await wait(() => browser("document.querySelector('.notebook-search-feedback')?.textContent.includes('标题和正文')"), "full-text filename search completes");
  assert.ok(await has(htmlFilenameResult), "submitting the filename keeps its matching note");
  await fill(".notebook-search input", "");
  await wait(() => has('[role=treeitem][aria-label="材质评审手册.md"]'), "clearing the filename search restores the directory");
  assert.ok(await browser(`(() => {
    const tree = document.querySelector('.workbench-column-body-left [role=tree]');
    const rails = [...tree.querySelectorAll('.nb-tree-scope, .nb-tree-stem')];
    const rowHeights = new Set([...tree.querySelectorAll('[role=treeitem]')].map(row => row.offsetHeight));
    return !tree.querySelector('.nb-tree-guide, .nb-tree-scope-start') && rowHeights.size > 1 && rails.some(rail => rail.dataset.terminal === 'true') &&
      rails.every(rail => rail.offsetWidth === 1 && (rail.matches('.nb-tree-stem') || rail.offsetHeight > 0) && rail.checkVisibility());
  })()`), "expanded directory renders thin branches and distinct file and folder heights");
  const treeAlignment = await browser(`(() => {
    const sidebar = document.querySelector('.notebook-index');
    const searchLeft = sidebar.querySelector('.notebook-search').getBoundingClientRect().left;
    const rows = [...sidebar.querySelectorAll('[role=treeitem]')];
    const folders = rows.filter(row => row.querySelector('.nb-tree-disclosure svg'));
    const root = folders.find(row => row.getAttribute('aria-level') === '1');
    if (!root) return { missingRoot: true, rows: [] };
    const rootIcon = root.querySelector(':scope > svg').getBoundingClientRect();
    const rootArrow = root.querySelector('.nb-tree-disclosure svg').getBoundingClientRect();
    return { rootInset: rootIcon.left - searchLeft, arrowInGutter: rootArrow.right <= searchLeft,
      rows: folders.map(row => {
        const bounds = row.getBoundingClientRect(), glyph = row.querySelector(':scope > svg').getBoundingClientRect();
        const arrow = row.querySelector('.nb-tree-disclosure svg').getBoundingClientRect(), gap = glyph.left - arrow.right;
        const path = row.querySelector('.nb-tree-disclosure svg path').getBoundingClientRect();
        const axis = row.querySelector('.nb-tree-scope[data-disclosure]')?.getBoundingClientRect() ?? arrow;
        return { name: row.ariaLabel, inside: arrow.left >= bounds.left && arrow.right <= bounds.right, gap,
          dx: path.left + path.width / 2 - axis.left - axis.width / 2,
          dy: path.top + path.height / 2 - bounds.top - bounds.height / 2 };
      }) };
  })()`);
  assert.ok(treeAlignment.arrowInGutter && Math.abs(treeAlignment.rootInset - 3) <= 1 &&
    treeAlignment.rows.every(row => row.inside && row.gap >= 2 && row.gap <= 5 && Math.abs(row.dx) < 0.05 && Math.abs(row.dy) < 0.05),
    "Folder artwork and rail alignment: " + JSON.stringify(treeAlignment));
  await wait(
    () => browser("document.querySelector('.nb-embed img')?.naturalWidth===510"),
    "managed image visible",
  );
  await wait(
    () => browser("document.querySelector('.nb-writing table')?.textContent.includes('陶瓷') && document.querySelectorAll('.nb-writing input[type=checkbox]').length === 2"),
    "live task list and table",
  );
  await cdp.screenshot(path.join(dir, "notebook-directory.png"));
  await wait(() => browser("document.querySelectorAll('.shell-titlebar .notebook-titlebar-tabs [role=tab]').length >= 3 && !document.querySelector('.notebook-document [role=tablist]')"), "multiple tabs inside native titlebar");
  const noteChrome = await settledChrome("工作笔记");
  await verifyRightChrome();
  await writeFile(path.join(dir, "titlebar.json"), JSON.stringify({ media: mediaChrome, notebook: noteChrome }, null, 2));
  for (const id of shellControls) {
    const before = mediaChrome[id], after = noteChrome[id];
    if (leftControls.includes(id) || id === "utility-separator") {
      assert.ok(before.inLeftHeader && after.inLeftHeader, id + " is in the host's left navigation header in both libraries");
    }
    if (id !== "utility-separator") assert.equal(after.region, "no-drag", id + " stays clickable");
    assert.ok(after.w > 0 && after.h > 0, id + " is visible");
    for (const key of ["x", "y", "h", ...(id === "library-switcher" ? [] : ["w"])]) {
      assert.ok(Math.abs(before[key] - after[key]) <= 1, id + " " + key + " moved " + JSON.stringify({ before, after }));
    }
  }
  const tabRow = await browser(`(() => {
    const tab = document.querySelector('.notebook-tablist [aria-selected=true]');
    const bounds = tab.getBoundingClientRect(), y = bounds.y + bounds.height/2;
    const right = document.querySelector('[data-titlebar-control="notifications"]').getBoundingClientRect().left;
    const start = document.querySelector('.notebook-tab-add').getBoundingClientRect().right;
    let dragWidth = 0, run = 0;
    for (let x = Math.ceil(start); x < right; x++) {
      let el = document.elementFromPoint(x, y), region;
      while (el && !(region = ['no-drag','drag'].find(value => value === getComputedStyle(el).webkitAppRegion))) el = el.parentElement;
      run = region === 'drag' ? run + 1 : 0; dragWidth = Math.max(dragWidth, run);
    }
    return { y, dragWidth, region: getComputedStyle(tab).webkitAppRegion };
  })()`);
  assert.equal(tabRow.region, "no-drag");
  assert.ok(Math.abs(tabRow.y - (noteChrome["open-settings"].y + noteChrome["open-settings"].h/2)) <= 1, "Titlebar vertical alignment");
  assert.ok(tabRow.dragWidth >= 16, "Native caption hit area between tabs and window controls: " + JSON.stringify(tabRow));
  await click("文档大纲");
  await wait(() => has(".nb-outline nav button[title='评审清单']"), "outline chapters");
  const geometry = await browser(`(() => {
    const bounds = selector => document.querySelector(selector).getBoundingClientRect();
    return { title: bounds('.notebook-title').left, toolbar: bounds('.nb-editor-tools').left,
      body: bounds('.nb-writing .cm-content').left, right: bounds('.notebook-document').right,
      sidebar: bounds('.notebook-index').width, width: innerWidth };
  })()`);
  assert.ok(Math.abs(geometry.title - geometry.toolbar) <= 2 && Math.abs(geometry.title - geometry.body) <= 2, "Document column alignment " + JSON.stringify(geometry));
  const divider = await dividerGeometry();
  assert.ok(!divider.adjacentBorders && divider.seamWidth === 1 && divider.hitWidth >= 10 &&
    divider.seamAlpha > 0 && divider.seamAlpha < 0.12, "Single low-contrast divider with a full resize target " + JSON.stringify(divider));
  for (const [a, b] of [["columnTop", "shellTop"], ["columnBottom", "shellBottom"], ["top", "shellTop"],
    ["bottom", "shellBottom"], ["edge", "x"], ["edge", "headerEdge"], ["edge", "treeEdge"], ["headerBottom", "treeTop"]]) {
    assert.ok(Math.abs(divider[a] - divider[b]) <= 2, "Continuous host seam: " + a + "/" + b + " " + JSON.stringify(divider));
  }
  const tabInset = () => browser(`(() => {
    const tablist = document.querySelector('.shell-titlebar-center .notebook-tablist').getBoundingClientRect();
    return tablist.left - document.querySelector('.workbench-column-left').getBoundingClientRect().right;
  })()`);
  const insetBefore = await tabInset();
  assert.ok(insetBefore >= -1 && insetBefore <= 20, "Tabs start at the center pane's leading edge: " + insetBefore);
  await dragDivider(36);
  await wait(async () => Math.abs((await dividerGeometry()).treeWidth - divider.treeWidth - 36) <= 2, "drag host divider widens notebook directory");
  await wait(async () => Math.abs(await tabInset() - insetBefore) <= 1, "tabs follow resized host column");
  await cdp.screenshot(path.join(dir, "notebook-resized.png"));
  await dragDivider(-36);
  await wait(async () => Math.abs((await dividerGeometry()).treeWidth - divider.treeWidth) <= 2, "restore host width");
  await titlebarClick("toggle-sidebars");
  await wait(() => browser(`(() => {
    const left = document.querySelector('.workbench-column-left');
    const button = document.querySelector('.shell-titlebar-center .shell-sidebar-toggle[aria-pressed=true]');
    return !!button?.offsetWidth && (!left.checkVisibility({ visibilityProperty: true }) || left.offsetWidth < 2);
  })()`), "collapse directory and expose shared restore control");
  assert.equal(await browser("document.querySelector('.notebook-title').value"), "材质评审手册");
  await cdp.screenshot(path.join(dir, "notebook-collapsed.png"));
  await titlebarClick("toggle-sidebars");
  await wait(() => browser(`document.querySelector('.workbench-column-body-left .notebook-index')?.getBoundingClientRect().width >= ${divider.treeWidth - 2}`), "restore directory and its previous width");
  assert.equal(await has('[aria-label="导入结果"]'), false, "successful import leaves the reading area clear");
  const writingAlpha = await checkReadingGlass("notebook.png", ".notebook-document", 0.025);
  await verifyNotebookReadingLayout({ browser, cdp, wait, selectNote, dir });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 760, height: 720, deviceScaleFactor: 1, mobile: false });
  await wait(() => browser("innerWidth===760 && document.querySelector('.nb-doc-editor').clientWidth < 590"), "compact editor");
  await wait(() => browser(`(() => {
    const list = document.querySelector('.notebook-tablist').getBoundingClientRect();
    const tab = document.querySelector('.notebook-tab[data-active=true]').getBoundingClientRect();
    return tab.left >= list.left - 1 && tab.right <= list.right + 1;
  })()`), "current tab and close button remain visible after shrinking");
  assert.ok(await browser("document.documentElement.scrollWidth <= innerWidth + 1 && document.querySelector('.nb-editor-tools').scrollWidth <= document.querySelector('.nb-editor-tools').clientWidth + 1"), "Compact workspace fits");
  assert.ok(await browser(`(() => {
    const bounds = sel => document.querySelector(sel).getBoundingClientRect();
    const tabs = bounds('.notebook-tablist'), plus = bounds('.notebook-tab-add');
    return tabs.width > 32 && tabs.left >= bounds('.shell-titlebar-left [data-titlebar-control=toggle-sidebars]').right
      && tabs.right <= plus.left + 1 && plus.right <= bounds('[data-titlebar-control=notifications]').left
      && bounds('[data-titlebar-control=window-close]').right <= innerWidth;
  })()`), "Compact tabs and shell controls do not overlap");
  await cdp.screenshot(path.join(dir, "compact.png"));
  const overflowScroll = await browser(`(() => {
    const list = document.querySelector('.notebook-tablist');
    const saved = list.scrollLeft;
    list.scrollLeft = 0;
    list.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 }));
    const moved = list.scrollLeft;
    list.scrollLeft = saved;
    return { capacity: list.scrollWidth - list.clientWidth, moved };
  })()`);
  assert.ok(overflowScroll.capacity > 0 && overflowScroll.moved > 0, "Overflowing titlebar tabs scroll by wheel " + JSON.stringify(overflowScroll));
  assert.ok(await browser(`(() => {
    const thumb = document.querySelector('.mangoo-overlay-scrollbar-horizontal[data-scrollbar-visible=true] .mangoo-overlay-scrollbar-thumb');
    return !thumb || thumb.getBoundingClientRect().top >= document.querySelector('.notebook-tab[data-active=true]').getBoundingClientRect().bottom;
  })()`), "Titlebar scrollbar clears tab text and close buttons");
  await cdp.send("Emulation.clearDeviceMetricsOverride");
  await browser("document.querySelector('.notebook-breadcrumb button[title=\"在目录中定位：项目资料\"]').click()");
  await wait(() => has("[data-folder-id][aria-label='项目资料'][aria-selected='true']"), "breadcrumb reveals folder");
  await titlebarClick("locate-folder");
  await wait(() => browser(`(() => {
    const note = document.querySelector('.workbench-column-body-left [role=treeitem][data-note-id][aria-selected=true]');
    if (note?.getAttribute('aria-label') !== '材质评审手册.md') return false;
    const rect = note.getBoundingClientRect();
    return note.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  })()`), "titlebar locator reveals current note in the host directory");
  const metadata = await api("/notebooks/" + id + "/tree");
  const parentId = metadata.folders.find(folder => folder.name === "项目资料").id;
  const introId = (await api(notes)).find(note => note.title === "渲染调研").id;
  await browser(`(() => {
    const src = document.querySelector('[data-note-id="${introId}"]');
    const dest = document.querySelector('[data-folder-id="${parentId}"]');
    const data = new DataTransfer();
    for (const [element, type] of [[src,'dragstart'],[dest,'dragover'],[dest,'drop'],[src,'dragend']]) {
      element.dispatchEvent(new DragEvent(type,{ dataTransfer: data, bubbles: true, cancelable: true }));
    }
  })()`);
  await wait(async () => (await api("/notebooks/" + id + "/tree")).noteParents[introId] === parentId, "move note to parent by drag");
  const originalParent = metadata.noteParents[introId];
  await selectNote("渲染调研");
  await click("移动到文件夹");
  await browser(`(() => {
    const field = document.querySelector('select[aria-label="目标文件夹"]');
    field.value = ${JSON.stringify(originalParent)};
    field.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await click("确认移动");
  await wait(async () => (await api("/notebooks/" + id + "/tree")).noteParents[introId] === originalParent, "restore nested note via move toolbar");
  await selectNote("材质评审手册");
  const downloads = path.join(dir, "downloads");
  await mkdir(downloads);
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  await chooseNotebookCommand("笔记操作", "导出笔记");
  const archive = await wait(() => readFile(path.join(downloads, "材质评审手册.zip")), "portable export");
  await browser(`(()=>{const data=new DataTransfer();data.items.add(new File([Uint8Array.from(atob(${JSON.stringify(archive.toString("base64"))}),v=>v.charCodeAt(0))],"手册.zip",{type:"application/zip"}));const input=document.querySelector('input[type=file][accept]');input.files=data.files;input.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await wait(async()=> {
    const copies = (await api(notes)).filter(item=>item.title==="材质评审手册");
    if(copies.length !== 2) return false;
    const documents = await Promise.all(copies.map(item=>api(notes+"/"+item.id)));
    return documents.every(item=>item.attachments.length===1 && item.markdown.includes(item.attachments[0].id));
  }, "archive round trip");
  for (const [title, expected, icon] of [
    ["电子书.epub", "第一章", "epub"],
    ["计划.docx", "目录审阅", "word"],
  ]) {
    await selectNote(title);
    await expectMaterialNoteIcon(title, icon);
    await wait(
      () =>
        browser(
          `document.querySelector('.notebook-reader iframe')?.srcdoc.includes(${JSON.stringify(expected)})`,
        ),
      "inline " + title,
      15000,
    );
    await wait(() => previewContains(expected), "rendered original text " + title);
  }
  const originalAlpha = await checkReadingGlass("office.png", ".notebook-original iframe", 0.7);
  await writeFile(path.join(dir, "reading-glass.json"), JSON.stringify({ writingAlpha, originalAlpha }, null, 2));
  const officeId = (await api(notes)).find(note => note.title === "计划.docx").id;
  const office = await api(notes + "/" + officeId);
  await clickDocumentButton("编辑批注");
  await wait(() => browser("document.activeElement?.matches('.notebook-writing .cm-content')"), "annotation opens ready for typing");
  await clickDocumentButton("查看原件");
  await wait(() => previewContains("目录审阅"), "return to original without editing");
  assert.equal((await api(notes + "/" + officeId)).revision, office.revision, "viewing the annotation does not write a revision");
  await clickDocumentButton("编辑批注");
  await wait(() => browser("document.activeElement?.matches('.notebook-writing .cm-content')"), "return directly to writing an annotation");
  await cdp.send("Input.insertText", { text: "复核批注" });
  await clickDocumentButton("查看原件");
  await wait(() => previewContains("目录审阅"), "return to readable original after editing");
  await wait(async () => {
    const saved = await api(notes + "/" + officeId);
    return saved.markdown.endsWith("复核批注") && saved.attachments.some(a => a.id === office.attachments[0].id);
  }, "annotation persisted alongside original");
  const activeTab = await browser("document.querySelector('.notebook-tablist [aria-selected=true]').id");
  const previousOrder = await browser("Array.from(document.querySelectorAll('.notebook-tablist [role=tab]'), t=>t.id)");
  const oldIndex = previousOrder.indexOf(activeTab);
  const key = oldIndex > 0 ? "PageUp" : "PageDown";
  await browser("document.querySelector('.notebook-tablist [aria-selected=true]').focus()");
  for (const type of ["keyDown", "keyUp"]) {
    await cdp.send("Input.dispatchKeyEvent", { type, key, code: key, modifiers: 10, windowsVirtualKeyCode: key === "PageUp" ? 33 : 34 });
  }
  await wait(() => browser(`document.querySelector('.notebook-tablist [aria-selected=true]').id === ${JSON.stringify(activeTab)}
    && Array.from(document.querySelectorAll('.notebook-tablist [role=tab]'), t=>t.id).indexOf(${JSON.stringify(activeTab)}) === ${oldIndex + (key === "PageUp" ? -1 : 1)}`), "reorder tabs with document retained");
  const retainedTabs = await browser("Array.from(document.querySelectorAll('.notebook-tablist [role=tab]'), t => t.id)");
  assert.ok(retainedTabs.length >= 3);
  await click("关闭标签页 网页");
  await wait(() => browser(`document.querySelectorAll('.notebook-tablist [role=tab]').length === ${retainedTabs.length - 1} && document.querySelector('.notebook-title').value === '计划.docx'`), "background tab closed");
  const currentTabs = await browser("Array.from(document.querySelectorAll('.notebook-tablist [role=tab]'), t => t.id)");
  const sendCtrl = async (key, code, virtualKey, modifiers = 2) => {
    const event = { key, code, modifiers, windowsVirtualKeyCode: virtualKey };
    await cdp.send("Input.dispatchKeyEvent", { ...event, type: "keyDown" });
    await cdp.send("Input.dispatchKeyEvent", { ...event, type: "keyUp" });
  };
  await sendCtrl("Tab", "Tab", 9);
  await wait(() => browser("document.querySelector('.notebook-title')?.value !== '计划.docx'"), "cycle document tabs");
  await selectNote("计划.docx");
  const previousPage = await browser("performance.timeOrigin");
  await cdp.send("Page.reload");
  await wait(() => browser(`performance.timeOrigin !== ${previousPage}`), "new desktop document");
  await wait(() => has(treeItem), "restored selection");
  await wait(() => browser("document.querySelector('.notebook-title')?.value === '计划.docx'"), "active tab restored");
  assert.deepEqual(await browser("Array.from(document.querySelectorAll('.notebook-tablist [role=tab]'), t=>t.id)"), currentTabs);
  await browser("document.querySelector('.shell-titlebar [role=tab][aria-selected=true]').focus()");
  await sendCtrl("w", "KeyW", 87);
  await wait(() => browser(`document.querySelectorAll('.notebook-tablist [role=tab]').length === ${currentTabs.length - 1} && !!document.querySelector('.notebook-title') && document.querySelector('.notebook-document')?.getAttribute('aria-busy') === 'false'`), "close active tab without closing window");
  await wait(() => browser("document.activeElement.matches('.notebook-tab-select[aria-selected=true]')"), "keyboard focus follows the next tab");
  for (let count = currentTabs.length - 1; count > 0; count--) {
    await sendCtrl("w", "KeyW", 87);
    await wait(() => browser(`document.querySelectorAll('.notebook-tablist [role=tab]').length === ${count - 1} && document.querySelector('.notebook-document')?.getAttribute('aria-busy') === 'false'`), "close remaining tab");
  }
  await wait(() => has(".notebook-empty-actions"), "empty workspace stays usable");
  await wait(() => browser("document.activeElement.matches('.notebook-tab-add')"), "closing last focused tab returns to new tab button");
  const emptyPage = await browser("performance.timeOrigin");
  await cdp.send("Page.reload");
  await wait(() => browser(`performance.timeOrigin !== ${emptyPage} && !!document.querySelector('.notebook-empty-actions') && !document.querySelector('.notebook-tablist [role=tab]')`), "empty tab state persists after reload");
  for (const [name, selector] of [["连续写作甲", ".notebook-empty-actions"], ["连续写作乙", ".notebook-titlebar-tabs"]]) {
    await browser(`document.querySelector('${selector} button[aria-label="新建 Markdown 笔记"]').click()`);
    await wait(() => browser("document.querySelector('.notebook-title')?.value === '无标题' && document.querySelector('.notebook-document')?.getAttribute('aria-busy') === 'false'"), "create keyboard writing note");
    await fill(".notebook-title", name);
    await browser("document.querySelector('.cm-content').focus()");
    await cdp.send("Input.insertText", { text: name + "正文" });
  }
  const expectWritingFocus = title => wait(() => browser(`document.querySelector('.notebook-title')?.value === ${JSON.stringify(title)} && document.activeElement?.matches('.cm-content')`), "resume writing in " + title);
  async function verifyWritingTabs(title, expectDirty = false) {
    const tabs = await browser(`Array.from(document.querySelectorAll('.notebook-tablist .notebook-tab'), tab => {
      const bounds = tab.getBoundingClientRect();
      const center = bounds.top + bounds.height / 2;
      const parts = ['.notebook-tab-select svg', '.notebook-tab-label', '.notebook-tab-dirty', '.notebook-tab-close svg'];
      const boxes = parts.map(selector => {
        const rect = tab.querySelector(selector)?.getBoundingClientRect();
        return rect && { left: rect.left, right: rect.right, height: rect.height, offset: rect.top + rect.height / 2 - center };
      });
      const line = getComputedStyle(tab, '::before');
      const marked = line.content !== 'none' && line.content !== 'normal' && line.display !== 'none' &&
        line.visibility === 'visible' && Number(line.opacity) > 0 && parseFloat(line.height) > 0 &&
        parseFloat(line.width) > parseFloat(line.height) && line.backgroundColor !== 'rgba(0, 0, 0, 0)';
      return { title: tab.querySelector('[role=tab]').title, boxes, marked, bottom: parseFloat(line.bottom) };
    })`);
    assert.deepEqual(tabs.filter(tab => tab.marked).map(tab => tab.title), [title], "only the selected note has an underline");
    for (const tab of tabs) {
      const [icon, label, dirty, close] = tab.boxes;
      assert.ok(icon && label && close, "visible tab parts for " + tab.title);
      if (tab.title === title) {
        assert.equal(Boolean(dirty), expectDirty, "active note's unsaved marker");
        assert.ok(tab.bottom >= 0 && tab.bottom <= 3, "underline at the bottom of the selected note");
      }
      let previousRight = -Infinity;
      for (const box of tab.boxes.filter(Boolean)) {
        assert.ok(box.height > 0 && box.right > box.left && Math.abs(box.offset) <= 1.5 && box.left >= previousRight,
          "aligned tab contents in reading order: " + JSON.stringify(tab));
        previousRight = box.right;
      }
    }
  }
  const expectWritten = async (title, text) => wait(async () => {
    const summary = (await api(notes)).find(item => item.title === title);
    return summary && (await api(notes + "/" + summary.id)).markdown.includes(text);
  }, "keyboard text saved to " + title);
  await expectWritten("连续写作乙", "连续写作乙正文");
  const networkConditions = { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
  await cdp.send("Network.enable");
  try {
    await cdp.send("Network.emulateNetworkConditions", { ...networkConditions, latency: 250 });
    await sendCtrl("Tab", "Tab", 9);
    await wait(() => browser("document.querySelector('.notebook-writing')?.inert === true"), "slow opening paints busy writing state");
    await expectWritingFocus("连续写作甲");
  } finally { await cdp.send("Network.emulateNetworkConditions", networkConditions); }
  await verifyWritingTabs("连续写作甲");
  await cdp.send("Input.insertText", { text: "正向切换继续写" });
  await expectWritten("连续写作甲", "正向切换继续写");
  await sendCtrl("Tab", "Tab", 9, 10);
  await expectWritingFocus("连续写作乙");
  await cdp.send("Input.insertText", { text: "反向切换继续写" });
  await expectWritten("连续写作乙", "反向切换继续写");
  try {
    await cdp.send("Network.emulateNetworkConditions", { ...networkConditions, latency: 250 });
    await sendCtrl("Tab", "Tab", 9);
    await wait(() => browser("document.querySelector('.notebook-writing')?.inert === true"), "opening can yield focus to another control");
    await browser("document.querySelector('.notebook-search input').focus()");
    await wait(() => browser("document.querySelector('.notebook-title')?.value === '连续写作甲' && document.querySelector('.notebook-document')?.getAttribute('aria-busy') === 'false'"), "slow opening completes after user changes focus");
    assert.ok(await browser("document.activeElement.matches('.notebook-search input')"), "opening must not steal focus back from search");
  } finally { await cdp.send("Network.emulateNetworkConditions", networkConditions); }
  await browser("document.querySelector('.cm-content').focus()");
  await sendCtrl("Tab", "Tab", 9);
  await expectWritingFocus("连续写作乙");
  try {
    await cdp.send("Network.emulateNetworkConditions", { ...networkConditions, offline: true });
    await cdp.send("Input.insertText", { text: "关闭失败仍保留" });
    await sendCtrl("w", "KeyW", 87);
    await wait(() => has('.notebook-save-state[data-status="failed"]'), "failed close reports unsaved content");
    await expectWritingFocus("连续写作乙");
    assert.equal(await browser("document.querySelectorAll('.notebook-tablist [role=tab]').length"), 2, "failed close retains the writing tab");
    await verifyWritingTabs("连续写作乙", true);
    await wait(() => browser(`[...document.querySelectorAll('.notebook-message[role=alert]')].some(el =>
      el.textContent.includes('「笔记保存失败」尚未送达通知中心。') && el.textContent.includes('编辑内容保留在本机草稿中'))`), "offline failure reports both pending delivery and a stored local draft");
    const draftBody = await browser(`new Promise((resolve, reject) => {
      const open = indexedDB.open('mangoo.notebook.drafts');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('bodies');
        const request = tx.objectStore('bodies').getAll();
        tx.oncomplete = () => { db.close(); resolve(request.result.find(item => item.title === '连续写作乙')?.markdown); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    })`);
    assert.ok(draftBody?.includes("关闭失败仍保留"), "the failed immediate close persisted the last keystrokes in IndexedDB");
    await cdp.screenshot(path.join(dir, "notebook-offline-close.png"));
  } finally { await cdp.send("Network.emulateNetworkConditions", networkConditions); }
  await expectWritten("连续写作乙", "关闭失败仍保留");
  await wait(() => browser(`document.querySelector('.notebook-save-state')?.dataset.status === 'saved' &&
    !document.querySelector('button[aria-label=重试发送]')`), "reconnection saves the note and delivers the queued notification without user input");
  await verifyWritingTabs("连续写作乙");
  await cdp.screenshot(path.join(dir, "notebook-tab-alignment.png"));
  await cdp.send("Input.insertText", { text: "失败恢复继续写" });
  await sendCtrl("s", "KeyS", 83);
  await expectWritten("连续写作乙", "关闭失败仍保留");
  await expectWritten("连续写作乙", "失败恢复继续写");
  await sendCtrl("w", "KeyW", 87);
  await expectWritingFocus("连续写作甲");
  await cdp.send("Input.insertText", { text: "关闭后继续写" });
  await expectWritten("连续写作甲", "关闭后继续写");
  await cdp.screenshot(path.join(dir, "keyboard-writing-focus.png"));
  await sendCtrl("w", "KeyW", 87);
  await wait(() => browser("!!document.querySelector('.notebook-empty-actions') && document.activeElement?.matches('.notebook-empty-actions button')"), "last writing tab returns to creation action");
  assert.ok(await browser("!document.querySelector('.notebook-empty-actions button').closest('[inert]')"), "empty workspace must not retain writing's busy inert state");
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await wait(() => browser("document.querySelector('.notebook-title')?.value === '无标题' && document.querySelector('.notebook-document')?.getAttribute('aria-busy') === 'false'"), "empty workspace creation works with keyboard");
  await click("关闭标签页 无标题");
  await wait(() => has(".notebook-empty-actions"), "close keyboard-created note");
  await selectNote("无标题");
  const disposable = (await api(notes)).find(item => item.title === "无标题").id;
  await browser("document.querySelector('.cm-content').focus()");
  await cdp.send("Input.insertText", { text: "draft1 draft2 Draft3 draft4x" });
  await sendCtrl("f", "KeyF", 70);
  await wait(() => has(".cm-search input[name=replace]"), "open document find and replace");
  await browser(`(() => {
    const panel = document.querySelector('.cm-search');
    for (const name of ['case', 're', 'word']) panel.querySelector('input[name=' + name + ']').click();
    for (const [name, value] of [['search', 'draft[0-9]'], ['replace', '终稿']]) {
      const input = panel.querySelector('input[name=' + name + ']');
      input.value = value;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    for (const name of ['next', 'prev', 'select', 'replaceAll', 'close']) panel.querySelector('button[name=' + name + ']').click();
  })()`);
  await wait(async () => (await api(notes + "/" + disposable)).markdown === "终稿 终稿 Draft3 draft4x",
    "case-sensitive whole-word regex replaces only the two matching words");
  await chooseNotebookCommand("笔记操作", "删除当前笔记");
  await wait(() => browser("document.querySelector('#notebook-delete')?.contains(document.activeElement) && document.activeElement.textContent.trim() === '取消'"),
    "delete confirmation starts on cancel");
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await wait(() => browser("!document.querySelector('#notebook-delete') && document.activeElement?.ariaLabel === '笔记操作'"),
    "Escape cancels deletion and restores the notebook actions trigger");
  assert.ok((await api(notes)).some(item => item.id === disposable), "cancel preserves the note");
  await chooseNotebookCommand("笔记操作", "删除当前笔记");
  await wait(() => browser("document.querySelector('#notebook-delete')?.contains(document.activeElement) && document.activeElement.textContent.trim() === '取消'"),
    "reopened confirmation is ready for the selected note");
  await click("确认删除");
  await wait(async () => !(await api(notes)).some(item => item.id === disposable) && await has(".notebook-empty-actions"),
    "confirm deletes the chosen note and returns to an available workspace");
  await wait(() => browser("document.activeElement?.matches('.notebook-empty-actions button')"), "keyboard can continue after deletion");
  // Exercise Chromium's actual directory selection and the resulting relative paths.
  const sourceFolder = path.join(dir, "项目交接");
  await mkdir(path.join(sourceFolder, "附录"), { recursive: true });
  await writeFile(path.join(sourceFolder, "说明.md"), "# 交接说明");
  await writeFile(path.join(sourceFolder, "不可读.zip"), "invalid local test file");
  await writeFile(path.join(sourceFolder, "附录", "离线网页.html"), "<main>已归档的网页</main>");
  const { root: dom } = await cdp.send("DOM.getDocument");
  const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: dom.nodeId, selector: "input[webkitdirectory]" });
  await cdp.send("DOM.setFileInputFiles", { nodeId, files: [sourceFolder] });
  await wait(async () => (await api(notes)).some(item => item.title === "离线网页") &&
    await has('.notebook-document[aria-busy="false"]'), "directory import finishes before the next batch");
  assert.equal(await has(".notebook-import-summary"), false, "directory results use the host notification center");
  const importedTree = await api("/notebooks/" + id + "/tree");
  const importedNotes = await api(notes);
  const importedRoot = importedTree.folders.find(folder => folder.name === "项目交接");
  const importedChild = importedTree.folders.find(folder => folder.name === "附录" && folder.parentId === importedRoot?.id);
  assert.ok(importedRoot && importedChild, "imported folder hierarchy is preserved");
  // Stop between two files through the same button the user sees. Latency leaves the
  // first write in flight until the stop request has been registered.
  const stopFiles = ["保留首篇.md", "停止后跳过.md"];
  for (const name of stopFiles) await writeFile(path.join(dir, name), name);
  const { nodeId: filePicker } = await cdp.send("DOM.querySelector", {
    nodeId: dom.nodeId, selector: "input[type=file][accept]"
  });
  try {
    await cdp.send("Network.emulateNetworkConditions", { ...networkConditions, latency: 500 });
    await cdp.send("DOM.setFileInputFiles", { nodeId: filePicker, files: stopFiles.map(name => path.join(dir, name)) });
    await wait(() => browser("document.querySelector('.notebook-save-state')?.textContent.includes('保留首篇.md')"),
      "first file is being imported");
    await click("停止导入");
  } finally { await cdp.send("Network.emulateNetworkConditions", networkConditions); }
  await wait(() => browser("document.querySelector('.notebook-title')?.value === '保留首篇' && document.querySelector('.notebook-document')?.getAttribute('aria-busy') === 'false'"),
    "stopping the import retains its completed note");
  const stoppedNotes = await api(notes);
  assert.ok(stoppedNotes.some(item => item.title === "保留首篇") && !stoppedNotes.some(item => item.title === "停止后跳过"),
    "the unprocessed file never becomes a note");
  const styledNote = { ...importedNotes.find(note => note.title === "离线网页"), fileName: "离线网页.html" };
  await fill(".notebook-search input", styledNote.title);
  await selectNote(styledNote.title);
  await fill(".notebook-search input", "");
  await titlebarClick("locate-folder");
  const treeRow = item => `[role="treeitem"][aria-label="${item.fileName ?? item.name}"]`;
  const appearancePanel = '[role="dialog"][aria-label="图标与颜色"]';
  async function clickAppearanceControl(selector, button = "left") {
    const point = await wait(() => browser(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || el.disabled || !el.checkVisibility()) return null;
      el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`), "appearance control " + selector, 8000);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send("Input.dispatchMouseEvent", { type, ...point, button, clickCount: 1 });
    }
  }
  async function editAppearance(item, { icon, color, custom, reset, dismiss = "escape", toolbar, previousIcon }, expectedIcon, expectedColor) {
    await clickAppearanceControl(toolbar ? '.nb-tree-tools button[aria-label="更改图标和颜色"]' : treeRow(item), toolbar ? "left" : "right");
    await wait(() => browser(`document.querySelector('${appearancePanel} .library-appearance-preview-name')?.textContent === ${JSON.stringify(item.title ?? item.name)}`), "appearance editor belongs to " + (item.title ?? item.name));
    if (previousIcon) {
      await wait(() => has(`${appearancePanel} .library-appearance-preview-glyph svg[data-identity-icon="${previousIcon}"]`), "reopened appearance preview shows " + previousIcon);
      await wait(() => has(`${appearancePanel} [role="radio"][data-icon="${previousIcon}"][aria-checked=true]`), "the existing icon grid retains the saved Material selection");
      const clip = await browser(`(async () => {
        const panel = document.querySelector('${appearancePanel}');
        const grid = panel.querySelector('.library-icon-picker-grid');
        const material = grid.querySelector('[data-icon-category=material]');
        const colors = panel.querySelector('.library-icon-picker-colors');
        const reset = panel.querySelector('.library-appearance-preview button[aria-label="恢复默认"]');
        const name = panel.querySelector('.library-appearance-preview-name');
        const custom = colors.querySelector('button[aria-label*="自定义颜色"]');
        if (!reset || reset.textContent.trim() || reset.getBoundingClientRect().left < name.getBoundingClientRect().right - 1 ||
            colors.children.length !== 11 || !colors.firstElementChild.matches('button') ||
            !colors.matches('[role=radiogroup][aria-label$="颜色"]') || custom !== [...colors.querySelectorAll('button')].at(-1) ||
            panel.querySelector('.overlay-dialog-header, .library-custom-color, .library-appearance-apply, .overlay-dialog-actions')) {
          throw Error('Appearance must expose an icon-only reset beside the name and a single palette ending in custom color');
        }
        if (material.previousElementSibling?.dataset.iconCategory !== 'chinese-numerals' ||
            !grid.nextElementSibling?.matches('.library-icon-picker-colors') ||
            panel.querySelector('select[aria-label="图标分类"]').value !== 'all') {
          throw Error('The existing picker must append Material after the original groups and retain its original controls');
        }
        const animations = [];
        for (let el = panel; el; el = el.parentElement) animations.push(...el.getAnimations());
        await Promise.allSettled(animations.filter(a => Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a => a.finished));
        grid.scrollTop += material.getBoundingClientRect().top - grid.getBoundingClientRect().top - 30;
        await new Promise(requestAnimationFrame);
        const r = panel.getBoundingClientRect();
        return {x:r.x, y:r.y, width:r.width, height:r.height, scale:1};
      })()`);
      const shot = await cdp.send("Page.captureScreenshot", { format: "png", clip });
      await writeFile(path.join(dir, "material-icon-picker.png"), Buffer.from(shot.data, "base64"));
      await fill(appearancePanel + " input[type=search]", previousIcon);
      await wait(() => has(`${appearancePanel} [role="radio"][data-icon="${previousIcon}"][aria-checked=true]`), "the saved icon is checked after reopening");
    }
    if (reset) await clickAppearanceControl(appearancePanel + " .library-appearance-reset");
    if (icon) {
      await fill(appearancePanel + " input[type=search]", icon);
      await clickAppearanceControl(`${appearancePanel} [role="radio"][data-icon="${icon}"]`);
    }
    if (color) await clickAppearanceControl(`${appearancePanel} [role="radio"][data-color="${color}"]`);
    if (custom) {
      await clickAppearanceControl(appearancePanel + ' .library-icon-picker-colors button[aria-label*="自定义颜色"]');
      const hexField = '.color-picker-popup input[aria-label="HEX 颜色"]';
      await wait(() => has(hexField), "the last swatch opens its color picker");
      await fill(hexField, custom);
      await wait(async () => (await api("/notebooks/" + id + "/tree")).appearances?.[item.id]?.color === custom,
        "custom HEX persists with the color picker still open");
      assert.ok(await has(appearancePanel) && await has(hexField), "custom color stays inside the appearance focus family");
      await clickAppearanceControl(".color-picker-popup .color-picker-close");
      await wait(async () => !(await has(hexField)), "only the nested color picker closes");
    }
    await wait(async () => {
      const stored = (await api("/notebooks/" + id + "/tree")).appearances?.[item.id];
      return (stored?.icon ?? null) === expectedIcon && (stored?.color ?? null) === expectedColor;
    }, "live appearance persisted while panel is open for " + (item.title ?? item.name));
    assert.ok(await has(appearancePanel), "selecting and saving keeps the appearance panel open");
    if (dismiss === "focus") {
      await browser("document.querySelector('.notebook-title').focus()");
    } else if (dismiss === "blur") {
      await browser("document.activeElement.blur()");
    } else if (dismiss === "outside") {
      await clickAppearanceControl(".notebook-title");
    } else {
      for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    }
    await wait(async () => !(await has(appearancePanel)), "appearance editor closed");
    const stored = (await api("/notebooks/" + id + "/tree")).appearances?.[item.id];
    assert.deepEqual([stored?.icon ?? null, stored?.color ?? null], [expectedIcon, expectedColor], "read back " + (item.title ?? item.name) + " appearance from Core");
  }
  const rootTint = "#7cc4ff", childTint = "#5ce1a6", fileTint = "#ffd166";
  await editAppearance(importedRoot, { color: rootTint }, null, rootTint);
  await wait(() => has(treeRow(importedRoot) + ' > svg[data-material-icon="folder-open"]'), "setting only a folder color keeps its expanded theme artwork");
  await editAppearance(importedRoot, { icon: "archive" }, "archive", rootTint);
  await editAppearance(importedChild, { icon: "book" }, "book", null);
  await editAppearance(importedChild, { color: childTint, dismiss: "blur" }, "book", childTint);
  await clickAppearanceControl(treeRow(styledNote));
  const chosenMaterialIcon = "material-markdown";
  await editAppearance(styledNote, { toolbar: true, icon: chosenMaterialIcon }, chosenMaterialIcon, null);
  await expectMaterialNoteIcon(styledNote.title, "markdown", chosenMaterialIcon);
  await editAppearance(styledNote, { previousIcon: chosenMaterialIcon, reset: true }, null, null);
  await expectMaterialNoteIcon(styledNote.title, "html");
  await editAppearance(styledNote, { toolbar: true, icon: "star", color: fileTint }, "star", fileTint);
  await editAppearance(styledNote, { dismiss: "focus" }, "star", fileTint);
  await editAppearance(styledNote, { reset: true, dismiss: "outside" }, null, null);
  const tabButton = `[data-tab-id="${styledNote.id}"] [role="tab"]`;
  await expectMaterialNoteIcon(styledNote.title, "html");
  await editAppearance(styledNote, { custom: "#8054ab" }, null, "#8054ab");
  await editAppearance(styledNote, { icon: "star", color: fileTint }, "star", fileTint);
  for (const [selector, icon, rgb] of [
    [treeRow(importedRoot), "archive", "rgb(124, 196, 255)"],
    [treeRow(importedChild), "book", "rgb(92, 225, 166)"],
    [treeRow(styledNote), "star", "rgb(255, 209, 102)"],
    [tabButton, "star", "rgb(255, 209, 102)"],
  ]) {
    const artwork = selector + ` > svg[data-identity-icon="${icon}"]`;
    await wait(() => browser(`(() => { const svg = document.querySelector(${JSON.stringify(artwork)}); return svg && getComputedStyle(svg).color === ${JSON.stringify(rgb)}; })()`), "visible custom artwork " + artwork);
  }
  const outerPixelEdge = (svg, edge) => {
    const box = svg.getBBox(), matrix = svg.getScreenCTM();
    const start = new DOMPoint(box.x, box.y).matrixTransform(matrix);
    const end = new DOMPoint(box.x + box.width, box.y + box.height).matrixTransform(matrix);
    const row = svg.closest('[role=treeitem]').getBoundingClientRect();
    const origin = edge === "left" ? row.left : row.top;
    return origin + (edge === "bottom" ? Math.ceil(end.y - origin - 0.001)
      : Math.floor((edge === "left" ? start.x : start.y) - origin + 0.001));
  };
  const paintedStemTop = folder => {
    const stem = folder.querySelector(".nb-tree-stem")?.getBoundingClientRect();
    if (!stem) return NaN;
    if (stem.height > 0) return stem.top;
    const next = folder.closest('[role=tree]').querySelector('[data-tree-row="' + (Number(folder.dataset.treeRow) + 1) + '"]');
    const rail = next?.querySelector('.nb-tree-scope[data-guide-owner="' + CSS.escape(folder.dataset.folderId) + '"]');
    return rail ? rail.getBoundingClientRect().top + parseFloat(getComputedStyle(rail).paddingTop) : NaN;
  };
  const scopeColors = await browser(`(() => {
    const row = document.querySelector(${JSON.stringify(treeRow(styledNote))});
    const rails = [...row.querySelectorAll(".nb-tree-scope")];
    const center = bounds => bounds.left + bounds.width / 2;
    return [${JSON.stringify(importedRoot.id)}, ${JSON.stringify(importedChild.id)}].map((id, index) => {
      const folder = document.querySelector('[role=treeitem][data-folder-id="' + id + '"]');
      const stems = [...folder.querySelectorAll(".nb-tree-stem")];
      const artwork = folder.querySelector(":scope > svg"), glyph = artwork.getBoundingClientRect();
      const stem = stems[0]?.getBoundingClientRect();
      const rail = rails[index];
      return rail && { ownerColor: rail.style.getPropertyValue("--nb-guide-color").trim(), painted: getComputedStyle(rail).backgroundColor,
        aligned: rails.length === 2 && rail.dataset.guideOwner === id && stems.length === 1 && stems[0].dataset.guideOwner === id &&
          Math.abs(center(rail.getBoundingClientRect()) - center(glyph)) <= 1 && Math.abs(center(stem) - center(glyph)) <= 1 &&
          Math.abs((${paintedStemTop})(folder) - (${outerPixelEdge})(artwork, "bottom") - 6) < 0.05 && getComputedStyle(stems[0]).color === getComputedStyle(rail).color,
        width: rail.offsetWidth, height: rail.offsetHeight };
    });
  })()`);
  assert.deepEqual(scopeColors.map(rail => rail?.ownerColor), [rootTint, childTint], "each enclosing folder supplies its own branch color");
  assert.ok(scopeColors.every(rail => rail.aligned), "each rail shares the origin and column of its owner's icon stem");
  assert.ok(scopeColors.every(rail => rail.width === 1 && rail.height > 0 && rail.painted !== "rgba(0, 0, 0, 0)") && scopeColors[0].painted !== scopeColors[1].painted,
    "the nested file has two independently painted folder rails");
  const folderIconSelector = treeRow(importedChild) + " > svg";
  const hoverPoint = await browser(`(() => {
    const bounds = document.querySelector(${JSON.stringify(folderIconSelector)}).getBoundingClientRect();
    return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
  })()`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...hoverPoint });
  await wait(() => browser(`document.querySelector(${JSON.stringify(treeRow(importedChild))}).matches(':hover')`), "pointer rests on the custom folder");
  const hoverGap = await browser(`(async () => {
    const icon = document.querySelector(${JSON.stringify(folderIconSelector)});
    await new Promise(requestAnimationFrame);
    await Promise.allSettled(icon.getAnimations({ subtree: true })
      .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation => animation.finished));
    return (${paintedStemTop})(icon.parentElement) - (${outerPixelEdge})(icon, "bottom");
  })()`);
  assert.ok(Math.abs(hoverGap - 6) < 0.05, "hovered folder keeps six pixels below the painted icon: " + hoverGap);
  for (const [fileName, parentId] of [["离线网页.html", importedChild.id], ["说明.md", importedRoot.id]]) {
    const terminal = await browser(`(() => {
      const row = document.querySelector(${JSON.stringify(treeRow({ fileName }))});
      const tree = row.closest('[role=tree]');
      const next = tree.querySelector('[data-tree-row="' + (Number(row.dataset.treeRow) + 1) + '"]');
      const owner = '[data-guide-owner=' + CSS.escape(${JSON.stringify(parentId)}) + ']';
      const rail = row.querySelector('.nb-tree-scope[data-terminal=true][data-elbow]' + owner);
      if (!rail || !next) return false;
      const bounds = row.getBoundingClientRect(), line = rail.getBoundingClientRect();
      const arm = getComputedStyle(rail, '::after');
      const iconEdge = (${outerPixelEdge})(row.querySelector(':scope > svg'), "left");
      const armEnd = line.left + parseFloat(arm.left) + parseFloat(arm.width);
      return Math.abs(line.top - bounds.top) < 0.05 && Math.abs(line.bottom - bounds.top - bounds.height / 2) <= 0.5 &&
        line.width === 1 && arm.content === '""' && parseFloat(arm.width) > 0 && parseFloat(arm.height) === 1 &&
        parseFloat(arm.left) === line.width && parseFloat(arm.bottom) === 0 && arm.backgroundColor === getComputedStyle(rail).color &&
        Math.abs(iconEdge - armEnd - 6) < 0.05 &&
        !next.querySelector('.nb-tree-join' + owner);
    })()`);
    assert.ok(terminal, fileName + " ends its parent's branch with a painted elbow at the row midpoint");
  }
  assert.ok(await browser(`(() => {
    const tree = document.querySelector('.notebook-index [role=tree]');
    const item = title => tree.querySelector('[role=treeitem][aria-label="' + title + '"]');
    const owner = item("项目资料"), previous = item("渲染调研.md"), next = item("连续写作甲.md");
    if (!owner || !previous || !next || Number(next.dataset.treeRow) !== Number(previous.dataset.treeRow) + 1) return false;
    const ownerSelector = '[data-guide-owner="' + owner.dataset.folderId + '"]';
    const rail = previous.querySelector('.nb-tree-scope[data-terminal=true][data-connects-next=true]' + ownerSelector);
    const joins = next.querySelectorAll('.nb-tree-join');
    if (!rail || joins.length !== 1 || !joins[0].matches(ownerSelector)) return false;
    const above = rail.getBoundingClientRect(), below = joins[0].getBoundingClientRect();
    const paintedEnd = below.height > 0 ? below.bottom : above.bottom - parseFloat(getComputedStyle(rail).paddingBottom);
    const artwork = next.querySelector(':scope > svg'), icon = artwork.getBoundingClientRect();
    const close = (a, b) => Math.abs(a - b) <= 1;
    return close(above.bottom, previous.getBoundingClientRect().bottom) && close(below.top, next.getBoundingClientRect().top) &&
      close(above.bottom, below.top) && close(above.left, below.left) && Math.abs((${outerPixelEdge})(artwork, "top") - paintedEnd - 6) < 0.05 &&
      close(below.left + below.width / 2, icon.left + icon.width / 2) && below.width === 1 && above.width === 1 &&
      getComputedStyle(joins[0]).backgroundColor === getComputedStyle(rail).color;
  })()`), "项目资料's rail continues past 渲染调研 and leaves a six-pixel gap above 连续写作甲");
  // Capture sibling folders, nested notes and root notes together at the actual sidebar width.
  const treeClip = await browser(`(() => {
    const sidebar = document.querySelector('.notebook-index').getBoundingClientRect();
    const list = document.querySelector('.nb-tree-list').getBoundingClientRect();
    return { x: sidebar.left, y: sidebar.top, width: sidebar.width,
      height: Math.min(sidebar.bottom, list.bottom + 8) - sidebar.top, scale: 1 };
  })()`);
  const treeShot = await cdp.send("Page.captureScreenshot", { format: "png", clip: treeClip });
  await writeFile(path.join(dir, "notebook-tree-branches.png"), Buffer.from(treeShot.data, "base64"));
  await verifyNotebookHistory(id);
  for (const [title, folder, ext] of [["说明", importedRoot.id, ".md"], ["离线网页", importedChild.id, ".html"]]) {
    const stored = importedNotes.find(note => note.title === title);
    assert.equal(importedTree.noteParents[stored.id], folder);
    await fill(".notebook-search input", title);
    await selectNote(title);
    await chooseNotebookCommand("笔记操作", "导出笔记");
    const expectedText = (await api(notes + "/" + stored.id)).markdown;
    await wait(async () => (await readFile(path.join(downloads, title + ext), "utf8")) === expectedText, "export original text " + ext);
  }
  await fill(".notebook-search input", "说明");
  await selectNote("说明");
  const competingNote = importedNotes.find(item => item.title === "说明");
  const competingPath = notes + "/" + competingNote.id;
  const current = await api(competingPath);
  const { contextRevision } = await api("/libraries/active");
  const elsewhere = await fetch(origin + "/api" + competingPath, {
    method: "PUT", headers: { "content-type": "application/json", "x-mangoo-session": token,
      "x-mangoo-context-revision": String(contextRevision) },
    body: JSON.stringify({ title: current.title, markdown: "另一窗口的交接记录", format: current.format,
      styles: current.styles, expectedRevision: current.revision })
  });
  assert.ok(elsewhere.ok, "second writer updates the isolated note");
  await browser("document.querySelector('.cm-content').focus()");
  await cdp.send("Input.insertText", { text: "本机补充" });
  await wait(() => has('.notebook-save-state[data-status=conflict]'), "concurrent edit keeps the local draft");
  await click("比较版本…");
  await wait(() => browser("document.querySelector('[aria-label=本机编辑正文]')?.textContent.includes('本机补充') && document.querySelector('[aria-label=资料库版本正文]')?.textContent === '另一窗口的交接记录'"),
    "compare the two actual saved versions");
  await click("使用资料库版本");
  await wait(() => browser("!document.querySelector('.notebook-conflict-dialog') && document.querySelector('.cm-content')?.textContent.includes('另一窗口的交接记录')"),
    "selected version becomes the editable note");
  await fill(".notebook-search input", "");
  if (process.argv.includes("--large")) {
    await browser(`(() => {
      const section = "Reference samples are recorded at the same angle and light intensity.\\n\\n";
      const contents = "# Large notebook\\n\\n" + section.repeat(Math.ceil(5 * 1024 ** 2 / section.length));
      const files = new DataTransfer();
      files.items.add(new File([contents], "长篇编辑验收.md", { type: "text/markdown" }));
      const picker = document.querySelector('input[type=file][accept]');
      picker.files = files.files; picker.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await wait(() => browser("document.querySelector('.notebook-title')?.value === '长篇编辑验收' && document.querySelector('.notebook-document').getAttribute('aria-busy') === 'false' && !!document.querySelector('.cm-content')"), "import and display five MiB Markdown", 90000);
    await browser("document.querySelector('.cm-content').focus()");
    await sendCtrl("End", "End", 35);
    await cdp.send("Input.insertText", { text: "终稿校验" });
    const largeId = (await api(notes)).find(note => note.title === "长篇编辑验收").id;
    await wait(async () => {
      const result = await api(notes + "/" + largeId);
      return Buffer.byteLength(result.markdown) > 5 * 1024 ** 2 && result.markdown.endsWith("终稿校验");
    }, "large source last-line edit persisted", 90000);
  }
  await switcher();
  await wait(
    async () =>
      browser(
        `(()=>{const b=[...document.querySelectorAll('.library-switcher-list[aria-busy=false] .library-switcher-main:not(:disabled)')].find(b=>b.offsetWidth && b.getAttribute('aria-current') !== 'true' && b.textContent.includes('媒体'));if(b)b.click();return !!b})()`,
      ),
    "switch to media",
  );
  await wait(
    async () =>
      (await api("/libraries/active")).library?.libraryUuid === media.library.libraryUuid &&
      !(await has(".notebook-workspace")) && (await browser("document.querySelector('.shell-library-switcher-name')?.textContent === '媒体'")),
    "media restored", 12000,
  );
  await switcher();
  await wait(
    async () =>
      browser(
        "(()=>{const el=[...document.querySelectorAll('.library-switcher-list[aria-busy=false] .library-switcher-main:not(:disabled)')].find(el=>el.offsetWidth && el.getAttribute('aria-current') !== 'true' && el.textContent.includes('工作笔记')); if(el)el.click();return !!el})()",
      ),
    "reopen notebook",
  );
  await wait(() => has(treeItem), "notebook survives switching", 12000);
  await selectNote("渲染调研");
  const storedBeforePrefs = await api(notes + "/" + introId);
  await titlebarClick("open-settings");
  const openSettings = async () => {
    const target = await wait(() => targetFor("#/settings"), "settings opened from notebook titlebar");
    settingsCdp = connectCdp(target.webSocketDebuggerUrl);
    await settingsCdp.ready;
    await wait(() => settingsCdp.evalJson("!!document.querySelector('.settings-window[data-secondary-content-visible=true] .settings-dialog-nav-item')"), "settings navigation visible after native window reveal");
    return target;
  };
  const settings = await openSettings();
  await settingsCdp.send("Page.bringToFront");
  await settingsCdp.send("Runtime.evaluate", { awaitPromise: true, expression: `(async () => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  })()` });
  await settingsCdp.screenshot(path.join(dir, "settings-general.png"));
  await verifyButtonIcons(settingsCdp, ".settings-dialog-nav-item svg[data-button-icon]");
  const buttonGeometry = () => settingsCdp.evalJson(`(() => {
    const button = document.querySelector('.host-settings-jumps button');
    const box = button.getBoundingClientRect();
    const icon = button.querySelector('svg');
    const label = button.querySelector('span');
    const text = document.createRange();
    text.selectNodeContents(label);
    return {
      frame: [box.x, box.y, box.width, box.height],
      iconY: icon.getBoundingClientRect().y,
      labelY: text.getBoundingClientRect().y,
      hover: button.matches(':hover'),
      pressed: button.matches(':active'),
      transitionsOff: [icon, label].every(element => getComputedStyle(element).transitionProperty === 'none'),
      moving: button.getAnimations({subtree: true}).some(animation => animation.transitionProperty === 'translate'),
      reduced: matchMedia('(prefers-reduced-motion: reduce)').matches
    };
  })()`);
  const movePointer = (x, y) => settingsCdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await movePointer(4, 4);
  const rest = await wait(async () => {
    const box = await buttonGeometry();
    return !box.hover && !box.moving && box;
  }, "stationary shortcut foreground");
  const [left, top, width, height] = rest.frame;
  const center = { x: left + width / 2, y: top + height / 2 };
  const verifyShortcutMotion = async reduced => {
    const expectPosition = (offset, hover, pressed, message) => wait(async () => {
      const current = await buttonGeometry();
      return current.hover === hover && current.pressed === pressed && current.reduced === reduced &&
        (!reduced || current.transitionsOff) && !current.moving &&
        Math.abs(current.iconY - rest.iconY - offset) < 0.05 &&
        Math.abs(current.labelY - rest.labelY - offset) < 0.05 &&
        current.frame.every((value, index) => value === rest.frame[index]);
    }, message);
    await movePointer(center.x, center.y);
    await expectPosition(-1, true, false, "hover lifts shortcut icon and label by one pixel");
    await settingsCdp.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", buttons: 1, clickCount: 1, ...center });
    await expectPosition(0, true, true, "press restores the shortcut foreground inside its frame");
    // Release outside the shortcut so this geometry check does not navigate.
    await settingsCdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", buttons: 1, x: 4, y: 4 });
    await settingsCdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", buttons: 0, clickCount: 1, x: 4, y: 4 });
    await expectPosition(0, false, false, "leaving the shortcut restores its foreground");
  };
  await verifyShortcutMotion(rest.reduced);
  try {
    await settingsCdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: rest.reduced ? "no-preference" : "reduce" }] });
    await verifyShortcutMotion(!rest.reduced);
  } finally {
    await settingsCdp.send("Emulation.setEmulatedMedia", { features: [] });
  }
  assert.deepEqual(await settingsCdp.evalJson("[...document.querySelectorAll('.settings-dialog-nav-item')].map(el => el.textContent.trim()).sort()"),
    ["常用","资源库","缩略图","外观","快捷键","诊断","笔记"].sort());
  const sectionOrder = await settingsCdp.evalJson(`(() => {
    const scroll = document.querySelector('.settings-layout-scroll');
    const links = [...document.querySelectorAll('.settings-dialog-nav-item')];
    return {
      links: links.map(link => link.getAttribute('aria-controls')),
      panels: [...scroll.querySelectorAll('.host-settings-category[data-section]')].map(panel => panel.id),
      scrollable: scroll.scrollHeight > scroll.clientHeight,
    };
  })()`);
  assert.deepEqual(sectionOrder.panels, sectionOrder.links, "all available settings share one page in navigation order");
  assert.ok(sectionOrder.scrollable);
  const scrollState = () => settingsCdp.evalJson(`(() => {
    const pane = document.querySelector('.host-settings');
    return { top: pane.scrollTop, end: pane.scrollHeight - pane.clientHeight };
  })()`);
  const wheelAt = (point, deltaY) => settingsCdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", ...point, deltaX: 0, deltaY });
  const sidebarPoint = await settingsCdp.evalJson(`(() => {
    const nav = document.querySelector('.settings-layout-nav').getBoundingClientRect();
    return {x: nav.left + nav.width / 2, y: nav.top + nav.height / 2};
  })()`);
  await wheelAt(sidebarPoint, 200);
  await wait(async () => (await scrollState()).top > 0, "wheel over fixed categories scrolls the form");
  const railPoint = await settingsCdp.evalJson(`(() => {
    const rect = document.querySelector('.mangoo-overlay-scrollbar-vertical').getBoundingClientRect();
    return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
  })()`);
  for (const direction of [1, -1]) {
    let state = await scrollState();
    const reached = () => direction > 0 ? state.end - state.top <= 1 : state.top <= 1;
    for (let step = 0; step < Math.ceil(state.end / 500) + 3 && !reached(); step++) {
      const previous = state.top;
      await wheelAt(railPoint, direction * 500);
      await wait(async () => Math.abs((await scrollState()).top - previous) > 1, "wheel over the scrollbar advances the page");
      state = await scrollState();
    }
    assert.ok(reached(), direction > 0 ? "wheel reaches the final settings row" : "wheel returns to the first row");
  }
  const currentCategory = () => settingsCdp.evalJson("document.querySelector('.settings-dialog-nav-item[aria-current=location]')?.getAttribute('aria-controls')");
  const wheel = await settingsCdp.evalJson(`(() => {
    const view = document.querySelector('.settings-layout-scroll').getBoundingClientRect();
    const target = document.querySelector('#settings-thumbnails').getBoundingClientRect();
    return { x: view.left + view.width / 2, y: view.top + view.height / 2, deltaY: Math.ceil(target.top - view.top) };
  })()`);
  await settingsCdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", deltaX: 0, ...wheel });
  await wait(async () => await currentCategory() === "settings-thumbnails", "wheel across sections updates the sidebar");
  const showCategory = async (id) => {
    await settingsCdp.send("Page.bringToFront");
    const panel = "settings-" + id;
    await settingsCdp.evalJson(`document.querySelector('[aria-controls="${panel}"]').click()`);
    await wait(() => settingsCdp.evalJson(`(() => {
      const target = document.getElementById('${panel}');
      const scroller = target.closest('.settings-layout-scroll');
      const offset = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
      return document.querySelector('[aria-controls="${panel}"]').getAttribute('aria-current') === 'location' &&
        offset >= -1 && (offset <= 24 || (atBottom && offset < scroller.clientHeight));
    })()`), id + " settings scrolled into view");
  };
  await showCategory("thumbnails");
  assert.equal(await settingsCdp.evalJson("document.querySelectorAll('.settings-stat-grid dt').length"), 5);
  assert.equal(await settingsCdp.evalJson("document.querySelectorAll('#settings-thumbnails [role=radiogroup] [role=radio]').length"), 3);
  await wait(() => settingsCdp.evalJson("document.querySelector('.settings-progress-caption')?.textContent.includes('当前资源库没有') && document.querySelector('[role=progressbar]').getAttribute('aria-valuenow') === '0'"), "empty library shows idle thumbnail progress");
  assert.ok(await settingsCdp.evalJson("[...document.querySelectorAll('.host-settings-actions button')].length > 0 && [...document.querySelectorAll('.host-settings-actions button')].every(b => parseFloat(getComputedStyle(b).fontSize) <= 13)"));
  await settingsCdp.screenshot(path.join(dir, "settings-thumbnails.png"));
  await settingsCdp.send("Emulation.setDeviceMetricsOverride", { width: 640, height: 600, deviceScaleFactor: 1, mobile: false });
  assert.ok(await settingsCdp.evalJson("document.querySelector('.settings-layout-scroll').scrollWidth <= document.querySelector('.settings-layout-scroll').clientWidth + 1"));
  await settingsCdp.screenshot(path.join(dir, "thumbnails-compact.png"));
  await settingsCdp.send("Emulation.clearDeviceMetricsOverride");
  await showCategory("appearance");
  assert.ok(await settingsCdp.evalJson("!!document.querySelector('[data-section=appearance] #panel-control-corner-radius')"), "existing appearance settings remain accessible");
  await settingsCdp.screenshot(path.join(dir, "settings-appearance.png"));
  await settingsCdp.evalJson("document.querySelector('#library-grid-gap').closest('.host-settings-group').scrollIntoView({ block: 'start', behavior: 'instant' })");
  const checkParameterLayout = async () => {
    const misaligned = await settingsCdp.evalJson(`(() => {
      const centerY = rect => rect.top + rect.height / 2;
      return [...document.querySelectorAll('.host-settings-parameter')].filter(row => {
        if (!row.getBoundingClientRect().height) return false;
        const input = row.querySelector('input[type=range]');
        const capsule = input.closest('.settings-style-slider-control');
        const style = getComputedStyle(capsule);
        const box = capsule.getBoundingClientRect();
        const labelText = document.createRange();
        labelText.selectNodeContents(input.labels[0]);
        const label = input.labels[0].getBoundingClientRect();
        const field = row.querySelector('.host-settings-parameter-value');
        const number = field.querySelector('input[type=number]');
        const value = field.getBoundingClientRect();
        const gap = value.left - box.right;
        const rowWidth = row.getBoundingClientRect().width;
        return labelText.getClientRects().length !== 1 ||
          (input.id === 'library-grid-gap' && box.width <= rowWidth / 2) ||
          number.id !== input.id + '-value' || gap < 0 || gap > 5 ||
          number.getBoundingClientRect().left - box.right > 12 || label.right > box.left ||
          Math.abs(centerY(label) - centerY(box)) > 1 || Math.abs(centerY(value) - centerY(box)) > 1 ||
          Math.abs(value.right - row.getBoundingClientRect().right) > 1 || box.width < 100 ||
          box.height !== 28 || style.paddingLeft !== '10px' || parseFloat(style.borderTopLeftRadius) < box.height / 2;
      }).map(row => row.querySelector('label').textContent);
    })()`);
    assert.deepEqual(misaligned, [], "each visible setting aligns its label, original capsule and value on one line");
  };
  await checkParameterLayout();
  await settingsCdp.screenshot(path.join(dir, "settings-parameters.png"));
  await settingsCdp.send("Emulation.setDeviceMetricsOverride", { width: 540, height: 600, deviceScaleFactor: 1, mobile: false });
  await settingsCdp.evalJson("document.querySelector('#library-grid-gap').closest('.host-settings-group').scrollIntoView({ block: 'start', behavior: 'instant' })");
  await checkParameterLayout();
  const compactSliders = await settingsCdp.evalJson(`(() => {
    const group = document.querySelector('#library-grid-gap').closest('.host-settings-group');
    const sliders = [...group.querySelectorAll('input[type=range]')].map(el => el.getBoundingClientRect());
    return sliders.every((rect, index) => index === 0 || (rect.left === sliders[0].left && rect.top > sliders[index - 1].bottom));
  })()`);
  assert.ok(compactSliders, "narrow settings place parameters in a single aligned column");
  await settingsCdp.screenshot(path.join(dir, "settings-parameters-compact.png"));
  await settingsCdp.send("Emulation.clearDeviceMetricsOverride");
  await showCategory("appearance");
  const accent = "#d7a6ff";
  const colorPopup = '.color-picker-popup:not([aria-hidden="true"])';
  const originalAccent = await settingsCdp.evalJson("JSON.parse(localStorage.getItem('mangoo.interfaceStyle')).accentColor");
  const storedAccent = () => settingsCdp.evalJson("JSON.parse(localStorage.getItem('mangoo.interfaceStyle')).accentColor");
  const displayedAccent = () => settingsCdp.evalJson("document.querySelector('#theme-accent-color .color-picker-trigger-value').textContent.toLowerCase()");
  const startColorEdit = async (id, value) => {
    const point = await settingsCdp.evalJson(`(() => {
      const trigger = document.getElementById(${JSON.stringify(id)});
      trigger.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      const box = trigger.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    })()`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await settingsCdp.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
    }
    const hex = JSON.stringify(colorPopup + ' [aria-label="HEX 颜色"]');
    await wait(() => settingsCdp.evalJson(`!!document.querySelector(${hex}) && document.activeElement === document.querySelector(${hex})`), "color editor receives focus");
    await settingsCdp.evalJson(`(() => {
    const field = document.querySelector(${hex});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
    return field.value;
    })()`);
  };
  const liveTabColor = () => browser("getComputedStyle(document.querySelector('.notebook-tab[data-active=true] .notebook-tab-select svg')).color");
  const originalTabColor = await liveTabColor();
  const finishColor = async (action) => {
    await settingsCdp.evalJson(`document.querySelector(${JSON.stringify(colorPopup + " " + action)}).click()`);
  };
  for (const dismiss of ["close", "escape", "outside", "focus", "blur"]) {
    await startColorEdit("theme-accent-color", accent);
    await wait(async () => await liveTabColor() === "rgb(215, 166, 255)", "preview reaches notebook");
    assert.equal(await displayedAccent(), accent);
    assert.equal(await storedAccent(), originalAccent);
    if (dismiss === "close") {
      await settingsCdp.screenshot(path.join(dir, "color-picker.png"));
      await finishColor(".color-picker-close");
    } else if (dismiss === "escape") {
      for (const type of ["keyDown", "keyUp"]) await settingsCdp.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    } else if (dismiss === "outside") {
      const point = await settingsCdp.evalJson(`(() => {
        const r = document.querySelector('.settings-dialog-nav-item[aria-current]').getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`);
      for (const type of ["mousePressed", "mouseReleased"]) await settingsCdp.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
    } else if (dismiss === "focus") {
      await settingsCdp.evalJson("document.querySelector('.settings-dialog-nav-item[aria-current]').focus()");
    } else {
      await cdp.send("Page.bringToFront");
    }
    await wait(async () => (await liveTabColor()) === originalTabColor && await settingsCdp.evalJson("document.querySelector('#theme-accent-color').getAttribute('aria-expanded') === 'false'"), dismiss + " restores confirmed color across windows");
    assert.equal(await storedAccent(), originalAccent);
    if (dismiss === "blur") await settingsCdp.send("Page.bringToFront");
  }
  await startColorEdit("theme-accent-color", accent);
  await finishColor(".color-picker-confirm");
  await wait(async () => await storedAccent() === accent, "confirm persists accent");
  await wait(async () => await liveTabColor() === "rgb(215, 166, 255)", "custom theme recolors an active notebook tab in the main window");
  assert.equal(await settingsCdp.evalJson("getComputedStyle(document.querySelector('.settings-layout-nav-item[data-active=true] svg')).color"), "rgb(215, 166, 255)");
  assert.equal(await settingsCdp.evalJson("document.querySelector('.host-settings-role-colors').open"), false);
  await settingsCdp.evalJson("document.querySelector('.host-settings-role-colors summary').click()");
  await startColorEdit("theme-role-success", "#89c5fd");
  await finishColor(".color-picker-confirm");
  await wait(() => browser("getComputedStyle(document.querySelector('.notebook-save-state[data-status=saved] svg')).color === 'rgb(137, 197, 253)'"), "status color changes independently of the theme in a plugin");
  await verifyButtonIcons(cdp, ".notebook-workspace button svg[data-button-icon]");
  await cdp.screenshot(path.join(dir, "notebook-accent.png"));
  await settingsCdp.evalJson("document.querySelector('.host-settings-role-colors summary').click()");
  await settingsCdp.screenshot(path.join(dir, "appearance-accent.png"));
  const slider = await settingsCdp.evalJson(`(() => {
    const el = document.querySelector('#library-grid-gap');
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width * 0.8, y: r.y + r.height / 2, value: el.value };
  })()`);
  async function clickSlider(clickCount) {
    for (const type of ["mousePressed", "mouseReleased"]) {
      await settingsCdp.send("Input.dispatchMouseEvent", { type, x: slider.x, y: slider.y, button: "left", clickCount });
    }
  }
  const gapValue = () => settingsCdp.evalJson("document.querySelector('#library-grid-gap').value");
  await settingsCdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: slider.x, y: slider.y });
  await wait(() => settingsCdp.evalJson(`(() => {
    const input = document.getElementById('library-grid-gap');
    const capsule = input.closest('.settings-style-slider-control');
    const rect = capsule.getBoundingClientRect();
    const style = getComputedStyle(capsule);
    return !input.hasAttribute('data-interactive-pointer-target') &&
      capsule.getAttribute('data-interactive-pointer-target') === 'true' &&
      Number(style.getPropertyValue('--interactive-pointer-opacity')) > 0 &&
      Math.abs(parseFloat(style.getPropertyValue('--interactive-pointer-x')) - (${slider.x} - rect.left)) < 1;
  })()`), "original capsule carries a single cursor-following highlight");
  await clickSlider(1);
  await wait(async () => (await gapValue()) !== slider.value, "single click adjusts grid spacing");
  assert.equal(await settingsCdp.evalJson("document.getElementById('library-grid-gap-value').value"), await gapValue(),
    "moving the slider updates the numeric editor");
  await clickSlider(2);
  await wait(async () => (await gapValue()) === slider.value, "double-click restores only the slider default");
  const pressSettingKey = async (key, code) => {
    for (const type of ["keyDown", "keyUp"]) {
      await settingsCdp.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code });
    }
  };
  await pressSettingKey("ArrowRight", 39);
  await wait(async () => (await gapValue()) !== slider.value, "arrow key adjusts the focused slider");
  await pressSettingKey("Enter", 13);
  await wait(async () => (await gapValue()) === slider.value, "Enter restores the focused slider default");
  const typeNumber = async (id, text) => {
    await settingsCdp.evalJson(`(() => {
      const field = document.getElementById(${JSON.stringify(id + "-value")});
      field.focus();
      field.select();
    })()`);
    if (text) await settingsCdp.send("Input.insertText", { text });
    else await pressSettingKey("Backspace", 8);
  };
  const expectParameter = async (id, value) => {
    await wait(() => settingsCdp.evalJson(`(() => {
      const range = document.getElementById(${JSON.stringify(id)});
      return range.valueAsNumber === ${value} && document.getElementById(range.id + '-value').valueAsNumber === ${value};
    })()`), id + " slider and numeric field show " + value);
  };
  await typeNumber("library-grid-gap", "12");
  await pressSettingKey("Enter", 13);
  await expectParameter("library-grid-gap", 12);
  await typeNumber("library-grid-gap", "8");
  await pressSettingKey("Escape", 27);
  await expectParameter("library-grid-gap", 12);
  await typeNumber("library-grid-gap", "");
  await pressSettingKey("Tab", 9);
  await expectParameter("library-grid-gap", 12);
  await typeNumber("library-grid-gap", "999");
  await pressSettingKey("Tab", 9);
  await expectParameter("library-grid-gap", Number(await settingsCdp.evalJson("document.getElementById('library-grid-gap').max")));
  await typeNumber("library-grid-gap", slider.value);
  await pressSettingKey("Enter", 13);
  await expectParameter("library-grid-gap", Number(slider.value));
  const opacityControl = await settingsCdp.evalJson(`(() => {
    const input = document.getElementById('side-opacity');
    const group = input.closest('details');
    const open = group.open;
    group.open = true;
    return { value: input.value, open };
  })()`);
  await typeNumber("side-opacity", "0.73");
  await pressSettingKey("Enter", 13);
  await expectParameter("side-opacity", 0.75);
  await typeNumber("side-opacity", opacityControl.value);
  await pressSettingKey("Enter", 13);
  await expectParameter("side-opacity", Number(opacityControl.value));
  if (!opacityControl.open) await settingsCdp.evalJson("document.getElementById('side-opacity').closest('details').open = false");
  const caption = await settingsCdp.evalJson(`(() => {
    const titlebar = document.querySelector('.secondary-window-titlebar');
    const scrollChain = [];
    for (let el = titlebar.parentElement; el; el = el.parentElement) {
      if (el.scrollTop) scrollChain.push([el.id || el.className || el.tagName, el.scrollTop]);
    }
    return { top: titlebar.getBoundingClientRect().top, scrollChain };
  })()`);
  assert.ok(caption.top >= 0 && caption.top < 3, "settings titlebar stays anchored when a slider receives focus: " + JSON.stringify(caption));
  assert.equal(await displayedAccent(), accent);
  const showNotebookSettings = async () => {
    await showCategory("notebook");
    await wait(() => settingsCdp.evalJson("!!document.querySelector('[data-notebook-settings] [role=radiogroup]')"), "notebook preference controls");
  };
  await showNotebookSettings();
  const chooseMarkdownMode = (mode) => settingsCdp.evalJson(`(() => {
    const group = document.querySelector('[aria-label="Markdown 默认视图"]');
    const radio = [...group.querySelectorAll('[role=radio]')].find(el => el.textContent.trim() === ${JSON.stringify(mode)});
    radio.click(); return true;
  })()`);
  await chooseMarkdownMode("源码");
  await wait(() => has(".nb-source .cm-lineNumbers"), "changing default mode updates open note across windows");
  const wrapSelector = '[data-notebook-settings] input[aria-label="源码自动换行"]';
  await settingsCdp.evalJson(`document.querySelector(${JSON.stringify(wrapSelector)}).click()`);
  await wait(async () => !(await has(".nb-source .cm-lineWrapping")), "source wrap changed live");
  await chooseMarkdownMode("实时写作");
  await wait(() => has(".nb-writing .cm-lineWrapping"), "live Markdown retains writing wrap");
  await settingsCdp.evalJson("document.querySelector('[role=switch][aria-label=默认展开文档大纲]').click()");
  await wait(() => has(".nb-outline"), "default outline updates an unmodified tab");
  await settingsCdp.evalJson("document.querySelector('[role=switch][aria-label=默认展开文档大纲]').click()");
  await settingsCdp.evalJson("[...document.querySelector('[aria-label=\"HTML 默认视图\"]').querySelectorAll('[role=radio]')].find(el => el.textContent.trim() === '预览').click()");
  await selectNote("网页");
  await wait(() => has(".nb-html-output iframe") , "HTML preference opens the rendered webpage");
  assert.ok(await has(".nb-source[hidden]"), "HTML code pane starts collapsed");
  await selectNote("渲染调研");
  const weightSelect = root => `[...document.querySelector(${JSON.stringify(root)}).querySelectorAll('label')].find(label => label.firstChild?.textContent?.trim() === '字重')?.control`;
  const setWeight = (root, weight) => `(() => {
    const select = ${weightSelect(root)};
    select.value = ${JSON.stringify(String(weight))};
    select.dispatchEvent(new Event('change', {bubbles:true})); return true;
  })()`;
  const matchesWeight = weight => browser(`getComputedStyle(document.querySelector('.nb-writing .cm-content')).fontWeight === ${JSON.stringify(String(weight))}`);
  await settingsCdp.evalJson(setWeight("[data-notebook-settings]", 700));
  await wait(() => matchesWeight(700), "Markdown inherits device default weight");
  assert.equal((await api(notes + "/" + introId)).revision, storedBeforePrefs.revision, "device defaults do not rewrite a note");
  await settingsCdp.screenshot(path.join(dir, "settings-notebook.png"));
  await settingsCdp.send("Emulation.setDeviceMetricsOverride", { width: 640, height: 600, deviceScaleFactor: 1, mobile: false });
  await wait(() => settingsCdp.evalJson(`(() => {
    const scroll = document.querySelector('.settings-layout-scroll');
    const section = document.querySelector('[data-notebook-settings]');
    const top = section.closest('.host-settings-category').getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    return innerWidth === 640 && scroll.scrollWidth <= scroll.clientWidth + 1 && section.getBoundingClientRect().right <= innerWidth &&
      document.querySelector('[aria-controls="settings-notebook"]').getAttribute('aria-current') === 'location' && Math.abs(top) < 30;
  })()`), "resizing preserves the notebook heading, navigation and reading column");
  await settingsCdp.screenshot(path.join(dir, "settings-compact.png"));
  await settingsCdp.send("Emulation.clearDeviceMetricsOverride");
  await click("元素样式");
  await wait(() => has("#notebook-element-styles select"), "note-specific style controls");
  await browser(setWeight("#notebook-element-styles", 400));
  await settingsCdp.evalJson(setWeight("[data-notebook-settings]", 900));
  await wait(async () => (await api(notes + "/" + introId)).styles?.body?.fontWeight === 400 && (await matchesWeight(400)), "saved per-note weight takes precedence");
  await cdp.screenshot(path.join(dir, "note-style.png"));
  await browser("document.querySelector('#notebook-element-styles .nb-reset').click()");
  await wait(() => matchesWeight(900), "resetting a note element reveals device preference");
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  settingsCdp.close();
  await cdp.send("Target.closeTarget", { targetId: settings.id });
  await wait(async () => !(await targetFor("#/settings")), "closed settings window");
  await cdp.send("Page.bringToFront");
  await titlebarClick("open-settings");
  await openSettings();
  await showCategory("appearance");
  assert.equal(await displayedAccent(), accent);
  await showNotebookSettings();
  assert.equal(await settingsCdp.evalJson(`document.querySelector(${JSON.stringify(wrapSelector)}).checked`), false);
  assert.equal(await settingsCdp.evalJson(`(${weightSelect("[data-notebook-settings]")}).value`), "900");
  await settingsCdp.evalJson(`document.querySelector('[data-notebook-settings] button[aria-label="恢复笔记默认设置"]').click()`);
  await wait(() => matchesWeight(400), "reset restores the built-in notebook defaults in the editor");
  await wait(() => settingsCdp.evalJson(`document.querySelector('[data-notebook-settings] button[aria-label="恢复笔记默认设置"]')?.disabled`),
    "reset is unavailable once all notebook preferences are at their defaults");
  await cdp.send("Page.bringToFront");
  await titlebarClick("open-plugins");
  const managerTarget = await wait(() => targetFor("#/plugins"), "plugins opened from notebook titlebar");
  manager = connectCdp(managerTarget.webSocketDebuggerUrl);
  await manager.ready;
  await wait(
    () => manager.evalJson("Boolean(document.getElementById('plugin-tab-com.mangoo.notebook'))"),
    "notebook plugin card",
  );
  await manager.run("document.getElementById('plugin-tab-com.mangoo.notebook').click()");
  await wait(
    () => manager.evalJson("Boolean(document.querySelector('.plugin-toggle input:checked'))"),
    "enabled toggle",
  );
  await manager.run("document.querySelector('.plugin-toggle input:checked').click()");
  await wait(
    async () => !(await api(plugin)).enabledIntent && !(await has(".notebook-workspace")),
    "live disable", 12000,
  );
  assert.equal((await api("/libraries/active")).library, null);
  await wait(() => settingsCdp.evalJson("!document.querySelector('[data-notebook-settings]') && ![...document.querySelectorAll('.settings-dialog-nav-item')].some(el=>el.textContent.trim()==='笔记')"), "disabling notebook removes its settings from the open window", 15000);
  const fallbackSection = await currentCategory();
  assert.ok(fallbackSection && fallbackSection !== "settings-notebook", "a visible section takes over after notebook is disabled");
  await cdp.send("Page.bringToFront");
  await switcher();
  await wait(() => has(".library-switcher-main"), "disabled selector");
  assert.equal(
    await browser("document.querySelector('.library-switcher').innerText.includes('工作笔记')"),
    false,
  );
  assert.equal(
    await browser("document.querySelector('.library-switcher').innerText.includes('创建笔记库')"),
    false,
  );
  await manager.evalJson("document.querySelector('.plugin-toggle input:not(:checked)').click()");
  await wait(() => settingsCdp.evalJson("!!document.querySelector('.settings-dialog-nav-item[aria-controls=settings-notebook]') && !!document.querySelector('#settings-notebook')"), "re-enabling restores notebook navigation and content", 15000);
  assert.equal(await currentCategory(), fallbackSection, "restoring notebook leaves the reader in the same section");
  await showNotebookSettings();
  console.log("PASS notebook desktop", dir);
} catch (cause) {
  if (cdp) {
    console.error("Before failure capture", await browser(`({ visibility: document.visibilityState,
      hidden: document.hidden, windowFocused: document.hasFocus(),
      activeElement: document.activeElement?.outerHTML?.slice(0, 500),
      query: document.querySelector('.cm-search input')?.value,
      matches: [...document.querySelectorAll('.cm-searchMatch')].map(node => ({ text: node.textContent, className: node.className })) })`).catch(() => null));
  }
  if (settingsCdp) {
    await settingsCdp.screenshot(path.join(dir, "settings-failure.png")).catch(() => {});
    console.error(await settingsCdp.evalJson(`(() => {
      const scroll = document.querySelector('.settings-layout-scroll');
      return { width: innerWidth, windowFocused: document.hasFocus(), activeElement: document.activeElement?.outerHTML?.slice(0, 300),
        activeSection: document.querySelector('.settings-dialog-nav-item[aria-current=location]')?.textContent,
        openPicker: document.querySelector('.color-picker-popup:not([aria-hidden=true])')?.getAttribute('aria-label'),
        scroll: scroll && [scroll.clientWidth, scroll.scrollWidth], overflow:
        [...document.querySelectorAll('.settings-layout-scroll *')]
          .filter(el => el.getBoundingClientRect().width && el.getBoundingClientRect().right > innerWidth + 1)
          .slice(0, 20).map(el => [el.tagName, el.className, el.getBoundingClientRect().right]) };
    })()`).catch(() => null));
  }
  if (cdp) {
    await cdp.screenshot(path.join(dir, "failure.png")).catch(() => {});
    console.error("Focused element", await browser("document.activeElement?.outerHTML?.slice(0, 500)").catch(() => ""));
    console.error("Search selection", await browser(`({ query: document.querySelector('.cm-search input')?.value,
      matches: [...document.querySelectorAll('.cm-searchMatch')].map(node => ({ text: node.textContent, className: node.className })),
      content: document.querySelector('.cm-content')?.innerHTML.slice(0, 1200) })`).catch(() => null));
    console.error(await browser("document.body.innerText").catch(() => ""), cdp.consoleErrors);
    console.error(await browser("performance.getEntriesByType('resource').filter(e=>e.name.includes('/libraries') || e.duration>3000).slice(-30).map(e=>[new URL(e.name).pathname,e.startTime,e.duration,e.responseStatus])").catch(()=>[]));
  }
  console.error(dir);
  throw cause;
} finally {
  settingsCdp?.close();
  manager?.close();
  cdp?.close();
  electron?.kill();
  core.kill();
  await stopped;
  await rm(isolatedBinary, { force: true });
  assert.equal(path.dirname(path.resolve(isolatedPlugins)), dir);
  await rm(isolatedPlugins, { recursive: true, force: true });
  await writeFile(path.join(dir, "core.log"), coreLog);
}
