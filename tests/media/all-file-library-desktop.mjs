// Actual desktop/Host acceptance using only a fresh local fixture Library.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
import { connectCdp } from "../../tools/dev/cdp-client.mjs";
import { createAndActivateManagedLibrary, addExistingMediaRoot, managedLibraryHostEnv, resolveCoreBinary } from "../../tools/dev/managed-library-harness.mjs";

const root = process.cwd();
const output = path.join(root, ".tmp", "all-file-library-validation");
await mkdir(output, { recursive: true });
const directory = await mkdtemp(path.join(output, "desktop-"));
const mediaRoot = path.join(directory, "media");
await mkdir(path.join(mediaRoot, "nested"), { recursive: true });
const raster = { create: { width: 320, height: 180, channels: 3, background: "#458fa8" } };
await sharp(raster).png().toFile(path.join(mediaRoot, "01-image.png"));
await sharp(raster).jpeg().toFile(path.join(mediaRoot, "02-image.JPG"));
await sharp(raster).webp().toFile(path.join(mediaRoot, "03-image.webp"));
const ppm = Buffer.concat([Buffer.from("P6\n1600 900\n255\n"), Buffer.alloc(1600 * 900 * 3)]);
for (let i = ppm.length - 1600 * 900 * 3; i < ppm.length; i += 3) { ppm[i] = 225; ppm[i + 1] = 95; ppm[i + 2] = 60; }
await writeFile(path.join(mediaRoot, "04-decoder.ppm"), ppm);
for (const name of ["05-notes.txt", "06-code.ts", "07-archive.zip", "08-document.pdf", "09-unknown.exampletype", "10-no-extension", ".ordinary-hidden", "nested/nested-note.txt"]) {
  await writeFile(path.join(mediaRoot, name), "Local all-file acceptance fixture\n");
}
await writeFile(path.join(mediaRoot, "11-empty.bin"), "");
await writeFile(path.join(mediaRoot, "06-code.ts"), "export function count(items: string[]) {\n  return items.length;\n}\n");
await writeFile(path.join(mediaRoot, "12-page.html"), "<!doctype html><h1>Local page</h1><script>document.title = 'untrusted'</script>");
await mkdir(path.join(mediaRoot,"nested","第一层","第二层"), { recursive:true });
let savedPageRequests = 0;
const webpage = createServer((request, response) => {
  if (request.url?.startsWith("/new-link")) savedPageRequests++;
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("X-Frame-Options", "DENY");
  response.end("<body style='background:#197b67;color:white;font:22px sans-serif;padding:40px'><h1>Mangoo</h1>网页缩略图测试</body>");
});
webpage.unref();
await new Promise(resolve => webpage.listen(0, "127.0.0.1", resolve));
const address = "http://127.0.0.1:" + webpage.address().port + "/";
await writeFile(path.join(mediaRoot, "13-website.url"), `[InternetShortcut]\r\nURL=${address}\r\n`);
const expectedCount = 15;
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer(); server.on("error", reject);
  server.listen(0, "127.0.0.1", () => { const port = server.address().port; server.close(() => resolve(port)); });
});
const port = await freePort(), debugPort = await freePort();
const origin = `http://127.0.0.1:${port}`, token = randomUUID();
const env = { ...process.env, ...managedLibraryHostEnv(directory), MANGOO_CORE_ADDR: `127.0.0.1:${port}`,
  MANGOO_SESSION_TOKEN: token, MANGOO_ALLOWED_ORIGIN: origin, MANGOO_SERVE_WEB: "1", MANGOO_WEB_DIR: path.join(root, "apps/web/dist"),
  MANGOO_PLUGINS_DIR: process.env.MANGOO_PLUGINS_DIR ?? path.join(path.dirname(resolveCoreBinary({ root })), "bundled-plugins"), MANGOO_PLUGIN_STATE_DIR: path.join(directory, "plugin-state"), MANGOO_PARENT_PID: String(process.pid) };
delete env.ELECTRON_RUN_AS_NODE;
const core = spawn(resolveCoreBinary({ root }), [], { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
let log = "", desktop;
core.stdout.on("data", (data) => log += data); core.stderr.on("data", (data) => log += data);
const connections = [];
const api = async (route, body, method = body === undefined ? "GET" : "POST") => {
  const response = await fetch(`${origin}/api${route}`, { method, headers: { "x-mangoo-session": token, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text(); assert.ok(response.ok, `${method} ${route}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
};
const wait = async (check, label, timeout = 45000) => {
  const deadline = Date.now() + timeout; let lastError;
  while (Date.now() < deadline) { try { const value = await check(); if (value) return value; } catch (error) { lastError = error; } await delay(100); }
  throw new Error(`Timed out: ${label}${lastError ? `: ${lastError.message}` : ""}`);
};
const evaluate = async (cdp, expression) => {
  const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
};
const connect = async (hash = "") => {
  const target = await wait(async () => {
    const rows = await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json();
    return rows.find((row) => row.type === "page" && (hash ? row.url.includes(hash) : !row.url.includes("#/")));
  }, `desktop ${hash || "main"}`);
  const cdp = connectCdp(target.webSocketDebuggerUrl); await cdp.ready; connections.push(cdp);
  await cdp.send("Runtime.enable"); await cdp.send("Page.enable"); await cdp.send("Log.enable");
  // Observe product requests without introducing requests or changing timing.
  const observeRequests = `(() => {
    if (window.__allFileRequests) return;
    window.__allFileRequests = [];
    const original = window.fetch;
    window.fetch = function(input, init) {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href);
      const tracked = /\\/api\\/(media|plugins|roots|search)(\\/|$)/.test(url.pathname);
      const entry = { at: Date.now(), path: url.pathname + url.search, method: init?.method ?? 'GET' };
      if (tracked) window.__allFileRequests.push(entry);
      return original.call(this, input, init).then(response => {
        if (tracked) {
          entry.status = response.status;
          if (response.headers.get('content-type')?.includes('application/json')) response.clone().json().then(body => {
            entry.rows = (body.items ?? [body]).map(item => ({ id: item.id ?? item.fileId ?? item.pluginId, name: item.name, fileCount: item.fileCount, presentation: item.presentation, thumbnailState: item.thumbnailState, state: item.state, runtimeState: item.runtimeState }));
          }).catch(() => {});
        }
        return response;
      }, error => { if (tracked) entry.error = error.name; throw error; });
    };
  })()`;
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {source: observeRequests,runImmediately: true});
  return cdp;
};
const click = (cdp, selector) => evaluate(cdp, `(() => {const e=document.querySelector(${JSON.stringify(selector)}); if(!e || e.disabled) throw Error('Unavailable: '+${JSON.stringify(selector)}); e.click(); return true;})()`);
const tile = (id) => `.media-tile[data-media-id="${id}"]`;
const openPreview = async (cdp, id) => {
  await evaluate(cdp, `document.querySelector(${JSON.stringify(tile(id))}).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await wait(() => evaluate(cdp, "Boolean(document.querySelector('.central-preview-overlay .preview-placeholder'))"), "central preview");
};
const escape = async (cdp) => {
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
};
const report = { passed: false, directory, layouts: [], noAccountConfigured: true };
try {
  await wait(() => api("/libraries"), "Core ready");
  const created = await createAndActivateManagedLibrary({ baseUrl: `${origin}/api`, token, name: "All-file acceptance", databasePath: path.join(directory, "Library", "Database"), contentRoots: [{ path: path.join(directory, "Library", "Files"), createIfMissing: true }] });
  const added = await addExistingMediaRoot({ baseUrl: `${origin}/api`, token, contextRevision: created.contextRevision, mediaRoot });
  const media = await wait(async () => { const page = await api("/media?sort=name_asc&limit=100"); return page.items.length === expectedCount ? page.items : false; }, "all ordinary files indexed");
  const unknown = media.find((item) => item.name === "09-unknown.exampletype"), decoded = media.find((item) => item.name === "04-decoder.ppm");
  assert.ok(unknown && decoded);
  const search = await api("/search?q=exampletype"); assert.ok(search.items.some((item) => item.id === unknown.id));
  const roots = await api("/roots"); assert.ok(roots.items.some((item) => item.fileCount === expectedCount));
  const before = await api(`/media/${decoded.id}`);
  desktop = spawn(path.join(root, "node_modules/electron/dist/electron.exe"), [`--remote-debugging-port=${debugPort}`, `--user-data-dir=${path.join(directory, "electron-user-data")}`, "apps/desktop/dist/main.js", "--mangoo-visual-harness=1", `--mangoo-visual-run-id=all-file-${Date.now()}`], {
    cwd: root, env: { ...env, MANGOO_CORE_EXTERNAL: "1", MANGOO_CORE_URL: `${origin}/api`, MANGOO_WEB_URL: origin,
      MANGOO_VISUAL_HARNESS: "1", MANGOO_VISUAL_OS_BACKDROP: "1", MANGOO_ELECTRON_USER_DATA_DIR: path.join(directory, "electron-user-data") }, windowsHide: true, stdio: "ignore",
  });
  const main = await connect();
  const fixtureRoot = roots.items.find((item) => item.fileCount === expectedCount);
  const fixtureRootSelector = `.tree-item[data-root-id="${fixtureRoot.id}"] .tree-label`;
  await wait(() => evaluate(main, `Boolean(document.querySelector(${JSON.stringify(fixtureRootSelector)}))`), "fixture root in sidebar");
  await click(main, fixtureRootSelector);
  await wait(() => evaluate(main, `Boolean(document.querySelector(${JSON.stringify(tile(unknown.id))}))`), "unknown file tile");
  const rootControl = `.tree-item[data-root-id="${fixtureRoot.id}"] button.tree-disclosure`;
  if (
    await evaluate(
      main,
      `document.querySelector(${JSON.stringify(rootControl)})?.getAttribute("aria-label") === "Expand root"`
    )
  )
    await click(main, rootControl);
  for (const name of ["nested", "第一层"]) {
    await wait(
      () =>
        evaluate(
          main,
          `[...document.querySelectorAll('.tree-name')].some(el=>el.textContent===${JSON.stringify(name)})`
        ),
      "visible tree row " + name,
      6000
    );
    await evaluate(
      main,
      `(() => {
      const row=[...document.querySelectorAll('.tree-name')].find(el=>el.textContent===${JSON.stringify(name)}).closest('.tree-item');
      row.querySelector("button[aria-label='Expand folder']")?.click();
    })()`
    );
  }
  await wait(
    () => evaluate(main, "[...document.querySelectorAll('.tree-name')].some(el=>el.textContent==='第二层')"),
    "expanded tree",
    6000
  );
  await delay(500);
  assert.ok(await evaluate(main, `document.querySelector('${fixtureRootSelector}').closest('.tree-item').getAttribute('aria-selected') === 'true'`), "launch keeps the first explicit root selection");
  await main.screenshot(path.join(directory, "expanded-tree.png"));
  const setField = (selector, value) => evaluate(main, `(() => {
    const input=document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(value)});
    input.dispatchEvent(new Event("input",{bubbles:true}));
  })()`);
  const folderFilter = async () => {
    await click(main, '[data-titlebar-control="library-filter"]');
    await wait(
      () => evaluate(main, "Boolean(document.querySelector('#filter-root .filter-menu-apply'))"),
      "filter open",
      5000
    );
  };
  const choose = async (label) =>
    evaluate(
      main,
      `[...document.querySelectorAll('#filter-root .filter-menu-item')].find(el=>el.textContent.trim()===${JSON.stringify(label)}).click()`
    );
  const submitFilter = async () => {
    await click(main, ".filter-menu-apply");
    await wait(() => evaluate(main, "!document.querySelector('#filter-root')"), "filter closed", 5000);
  };
  const searches = () =>
    evaluate(main, "window.__allFileRequests.filter(r=>r.path.startsWith('/api/search')).length");
  const beforeFilter = await searches();
  await folderFilter();
  await choose("代码");
  await choose("近 7 天");
  await choose("小于 1 MB");
  await choose("未评分");
  await delay(380);
  assert.equal(await evaluate(main, "document.querySelectorAll('#filter-root .filter-menu-item[aria-checked=true] .filter-menu-check').length"), 4);
  await main.screenshot(path.join(directory, "combined-filter.png"));
  assert.equal(await searches(), beforeFilter);
  await submitFilter();
  const code = media.find((item) => item.name === "06-code.ts");
  await wait(
    () =>
      evaluate(
        main,
        `document.querySelectorAll('.media-tile').length===1 && !!document.querySelector(${JSON.stringify(tile(code.id))})`
      ),
    "filtered TypeScript file",
    8000
  );
  assert.equal(await searches(), beforeFilter + 1);
  assert.equal(await evaluate(main, "document.querySelector('.metadata-list dd')?.textContent"), code.name);
  report.singleFilterQuery = true;
  await folderFilter();
  await choose("压缩包");
  await submitFilter();
  const archive = media.find((item) => item.name === "07-archive.zip");
  await wait(
    () => evaluate(main, `document.querySelectorAll('.media-tile').length===2 &&
      !!document.querySelector(${JSON.stringify(tile(code.id))}) && !!document.querySelector(${JSON.stringify(tile(archive.id))})`),
    "code and archive filter union",
    8000
  );
  assert.equal(await searches(), beforeFilter + 2);
  const groupUrl = await evaluate(main, "window.__allFileRequests.findLast(r=>r.path.startsWith('/api/search')).path");
  const groupParams = new URL(groupUrl, origin).searchParams;
  assert.deepEqual(groupParams.getAll("fileGroup"), ["code", "archive"]);
  assert.equal(groupParams.has("extension"), false);
  report.multiGroupQuery = true;
  assert.equal(await evaluate(main, "document.querySelector('.library-browser-content-title').textContent"), "筛选结果 (2)");
  assert.ok(await evaluate(main, "document.querySelector('.library-filter-summary').textContent.includes('代码、压缩包')"));
  assert.ok(await evaluate(main, "!!document.querySelector('.subfolder-strip.is-collapsed')"));
  await main.screenshot(path.join(directory, "filtered-files.png"));
  await click(main, '.rating-star[aria-label="4 星"]');
  await wait(() => evaluate(main, `document.querySelectorAll('.media-tile').length===1 &&
    !!document.querySelector(${JSON.stringify(tile(archive.id))}) &&
    document.querySelector('.metadata-list dd')?.textContent===${JSON.stringify(archive.name)}`),
    "rating removes item from unrated results and moves selection", 8000);
  report.filteredEditsUpdateSelection = true;
  await setField(".search-bar .overlay-field-input", "exampletype");
  await wait(() => evaluate(main, "!!document.querySelector('.library-no-matches .library-filter-clear')"), "clear from no results", 8000);
  assert.ok(await evaluate(main, "!document.querySelector('.inspector-metadata, .metadata-list')"));
  await main.screenshot(path.join(directory, "filtered-empty.png"));
  await click(main, ".library-no-matches .library-filter-clear");
  await wait(() => evaluate(main, `document.querySelectorAll('.media-tile').length===1 &&
    !!document.querySelector(${JSON.stringify(tile(unknown.id))}) && document.querySelector('.search-bar input').value==="exampletype"`),
    "clearing filters preserves keyword", 8000);
  await click(main, ".library-filter-clear");
  report.clearFiltersKeepsKeyword = true;
  await wait(
    () => evaluate(main, `!!document.querySelector(${JSON.stringify(tile(unknown.id))}) &&
      !!document.querySelector('.subfolder-strip:not(.is-collapsed)') && document.querySelectorAll('.media-tile').length>1`),
    "restored after filtering",
    8000
  );
  const sortFiles = async (label, expected) => {
    await click(main, '[data-titlebar-control="library-sort"]');
    await wait(() => evaluate(main, "!!document.querySelector('#sort-root [role=option]')"), "sort open", 4000);
    await evaluate(main, `[...document.querySelectorAll('#sort-root [role=option]')].find(el=>el.textContent.trim()===${JSON.stringify(label)}).click()`);
    await wait(() => evaluate(main, `!document.querySelector('#sort-root') &&
      document.querySelector('.media-tile')?.matches(${JSON.stringify(tile(expected.id))})`),
      label + " first file", 8000);
  };
  await sortFiles("大文件优先", [...media].sort((a, b) => b.size - a.size || b.id - a.id)[0]);
  await sortFiles("小文件优先", [...media].sort((a, b) => a.size - b.size || a.id - b.id)[0]);
  report.unfilteredSizeOrder = true;
  await sortFiles("评分从高到低", code);
  await sortFiles("名称升序", media[0]);
  report.unfilteredRatingOrder = true;
  const openDocument = async (file, selector) => {
    await evaluate(
      main,
      `document.querySelector(${JSON.stringify(tile(file.id))}).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`
    );
    await wait(
      () => evaluate(main, `!!document.querySelector(${JSON.stringify(selector)})`),
      "document " + file.name,
      8000
    );
    await delay(300);
  };
  await openDocument(code, ".source-preview .cm-line span");
  assert.ok(await evaluate(main, "document.querySelector('.source-preview').textContent.includes('TypeScript')"));
  assert.ok(await evaluate(main, "document.querySelector('.metadata-list').textContent.includes('代码 · TS')"));
  await main.screenshot(path.join(directory, "code-preview.png"));
  await escape(main);
  await wait(() => evaluate(main, "!document.querySelector('.central-preview-overlay')"), "close code", 5000);
  await openDocument(
    media.find((item) => item.name === "12-page.html"),
    ".document-preview iframe"
  );
  assert.ok(
    await evaluate(main, "!document.querySelector('.document-preview iframe').srcdoc.includes('<script>')")
  );
  assert.ok(await evaluate(main, "document.querySelector('.metadata-list').textContent.includes('网页 · HTML')"));
  await main.screenshot(path.join(directory, "html-preview.png"));
  await escape(main);
  await wait(() => evaluate(main, "!document.querySelector('.central-preview-overlay')"), "close page", 5000);
  const link = media.find(item => item.name === "13-website.url");
  await openDocument(link, ".document-preview button[aria-label='设为缩略图']:enabled");
  assert.equal(await evaluate(main, "document.querySelector('.document-address').textContent"), address);
  await click(main, ".document-preview button[aria-label='设为缩略图']");
  const version = await wait(async () => (await api(`/media/${link.id}`)).customThumbnailVersion, "website capture", 6500);
  const cover = await fetch(`${origin}/api/media/${link.id}/thumbnail/blob?v=${encodeURIComponent(version)}`, {
    headers: { "x-mangoo-session": token }
  });
  assert.equal(cover.status, 200);
  const bytes = Buffer.from(await cover.arrayBuffer());
  const { width, height } = await sharp(bytes).metadata();
  assert.ok(width > 128 && height > 128 && Math.max(width, height) <= 640);
  const pixel = await sharp(bytes).resize(1, 1).removeAlpha().raw().toBuffer();
  assert.ok(pixel[1] - pixel[0] > 60 && pixel[2] - pixel[0] > 40, "the cover contains the page background");
  report.webpageCover = { width, height };
  await escape(main);
  await wait(() => evaluate(main, "!document.querySelector('.central-preview-overlay')"), "close shortcut", 5000);
  await wait(() => evaluate(main, `!!document.querySelector('${tile(link.id)} img')`), "cover in library", 6000);
  await openDocument(
    media.find((item) => item.name === "01-image.png"),
    ".central-preview-stage"
  );
  await delay(400);
  const stage = await evaluate(
    main,
    "document.querySelector('.central-preview-stage').getBoundingClientRect().toJSON()"
  );
  const pointer = (x, y, type = "mouseMoved", buttons = 0) =>
    main.send("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      buttons,
      ...(type === "mouseMoved" ? { button: buttons ? "left" : "none" } : { button: "left", clickCount: 1 })
    });
  await pointer(stage.x + stage.width / 2, stage.bottom - 12);
  await wait(
    () =>
      evaluate(main, "!!document.querySelector('[data-preview-scrubber-visible=true] .preview-scrubber-track')"),
    "scrubber visible",
    6000
  );
  await delay(400);
  const track = await evaluate(
    main,
    "document.querySelector('.preview-scrubber-track').getBoundingClientRect().toJSON()"
  );
  const y = track.y + track.height / 2;
  const x = track.x + track.width * 0.57;
  await pointer(x, y);
  await delay(450);
  assert.ok(await evaluate(main, "Boolean(document.querySelector('.preview-scrubber-bubble'))"));
  await main.screenshot(path.join(directory, "hover-scrubber.png"));
  await pointer(x, y, "mousePressed", 1);
  await pointer(track.x + track.width * 0.22, y, "mouseMoved", 1);
  await pointer(track.x + track.width * 0.22, y, "mouseReleased");
  await wait(
    () =>
      evaluate(
        main,
        "document.querySelector('.central-preview')?.getAttribute('aria-label')==='Preview for 03-image.webp' && document.querySelector('.preview-scrubber-track')?.getAttribute('aria-valuenow')==='4' && document.querySelector('.preview-scrubber-track')?.dataset.dragging==='false'"
      ),
    "scrubber settled",
    7000
  );
  await delay(250);
  await main.screenshot(path.join(directory, "scrubbed.png"));
  await escape(main);
  await wait(() => evaluate(main, "!document.querySelector('.central-preview-overlay')"), "close preview", 5000);
  report.documents = ["TypeScript", "HTML"];
  report.scrubbedTo = "03-image.webp";
  for (const [mode, label] of [
    ["adaptive", "Adaptive"],
    ["waterfall", "Waterfall"],
    ["grid", "Grid"],
    ["list", "List"]
  ]) {
    await click(main, ".layout-menu-trigger");
    await wait(
      () => evaluate(main, "Boolean(document.querySelector('#layout-root [role=option]'))"),
      "layout menu"
    );
    await evaluate(
      main,
      `([...document.querySelectorAll('#layout-root [role=option]')].find(e=>e.textContent.trim()===${JSON.stringify(label)})).click()`
    );
    await wait(() => evaluate(main, `Boolean(document.querySelector('.media-tile--${mode}'))`), mode);
    const thumbWidth = () =>
      evaluate(
        main,
        "document.querySelector('.media-tile .media-tile-thumb-shell').getBoundingClientRect().width"
      );
    const bounds = await evaluate(
      main,
      "document.querySelector('.media-tile .media-tile-thumb-shell').getBoundingClientRect().toJSON()"
    );
    const wheel = (deltaY) =>
      main.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        modifiers: 2,
        deltaX: 0,
        deltaY,
        x: bounds.x + bounds.width / 2,
        y: bounds.y + bounds.height / 2
      });
    const startWidth = await thumbWidth();
    await wheel(-100);
    await wait(async () => (await thumbWidth()) > startWidth, mode + " zoom in", 3000);
    await wheel(100);
    await wait(async () => Math.abs((await thumbWidth()) - startWidth) < 1, mode + " zoom out", 3000);
    const badges = await evaluate(
      main,
      `([...document.querySelectorAll('.media-tile')].map(e=>({name:e.getAttribute('aria-label'),badge:e.querySelector('.file-format-badge')?.textContent??null})))`
    );
    for (const entry of badges) {
      if (/0[12]-image\./.test(entry.name)) assert.equal(entry.badge, null);
      if (entry.name.includes("09-unknown.exampletype")) assert.equal(entry.badge, "EXAMPLETYPE");
    }
    await openPreview(main, unknown.id);
    assert.ok(
      await evaluate(
        main,
        "Boolean(document.querySelector('.central-preview-overlay .preview-placeholder.file-fallback .file-format-artwork'))"
      )
    );
    await main.screenshot(path.join(directory, `${mode}-unknown-preview.png`));
    await escape(main);
    await wait(
      () =>
        evaluate(
          main,
          `!document.querySelector('.central-preview-overlay') && Boolean(document.querySelector(${JSON.stringify(tile(unknown.id))}))`
        ),
      "preview return"
    );
    await main.screenshot(path.join(directory, `${mode}-library.png`));
    report.layouts.push(mode);
  }
  await click(main, `.tree-item[data-root-id="${fixtureRoot.id}"] .tree-label`);
  await wait(
    () =>
      evaluate(main, "Boolean(document.querySelector('.subfolder-card-main[aria-label^=\"Select nested;\"]'))"),
    "nested folder strip"
  );
  await wait(
    () => evaluate(main, "Boolean(document.querySelector('.subfolder-card .file-format-artwork'))"),
    "generic folder cover"
  );
  await evaluate(
    main,
    "document.querySelector('.subfolder-card-main[aria-label^=\"Select nested;\"]').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))"
  );
  const nested = media.find((item) => item.name === "nested-note.txt");
  await wait(
    () => evaluate(main, `Boolean(document.querySelector(${JSON.stringify(tile(nested.id))}))`),
    "nested folder contents"
  );
  await main.screenshot(path.join(directory, "nested-folder.png"));
  await click(main, `.tree-item[data-root-id="${fixtureRoot.id}"] .tree-label`);
  await wait(
    () => evaluate(main, `Boolean(document.querySelector(${JSON.stringify(tile(decoded.id))}))`),
    "root return"
  );
  report.folderCoverAndNavigation = true;
  // Enable through the actual plugin manager, exercising cross-window invalidation.
  await evaluate(main, "window.mangooDesktop.openPluginsWindow()");
  const manager = await connect("#/plugins");
  await wait(() => evaluate(manager, "Boolean(document.getElementById('plugin-tab-com.mangoo.ppm-decoder'))"), "decoder card");
  await click(manager, '[id="plugin-tab-com.mangoo.ppm-decoder"]');
  if (!(await api("/plugins/com.mangoo.ppm-decoder")).enabledIntent) {
    await click(manager, '[aria-label="启用插件"]');
  }
  await wait(async () => (await api("/plugins/com.mangoo.ppm-decoder")).enabledIntent, "decoder enabled intent");
  if ((await api("/plugins/com.mangoo.ppm-decoder")).permissionRequired) {
    await wait(() => evaluate(manager, "[...document.querySelectorAll('button')].some(e=>e.textContent.trim()==='允许所列权限'&&!e.disabled)"), "decoder permissions");
    await evaluate(manager, "[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='允许所列权限').click()");
  }
  await main.send("Page.bringToFront");
  await wait(() => evaluate(main, `document.querySelector(${JSON.stringify(tile(decoded.id))})?.getAttribute('data-thumb-state') === 'ready'`), "plugin content appears in existing grid", 60000);
  await openPreview(main, decoded.id);
  const previewDimensions = await wait(() => evaluate(main, "(() => { const image = document.querySelector('.central-preview-overlay .preview-placeholder.ready img'); return image?.complete && image.naturalWidth > 1024 && image.alt === '04-decoder.ppm' ? { width: image.naturalWidth, height: image.naturalHeight } : false; })()"), "decoded larger image on the central preview surface");
  await main.screenshot(path.join(directory, "decoder-preview.png"));
  const after = await api(`/media/${decoded.id}`); assert.equal(after.id, before.id);
  await escape(main);
  await manager.send("Page.bringToFront"); await click(manager, '[aria-label="停用插件"]');
  await wait(async () => !(await api("/plugins/com.mangoo.ppm-decoder")).enabledIntent, "decoder disabled");
  await main.send("Page.bringToFront");
  await wait(() => evaluate(main, `document.querySelector(${JSON.stringify(tile(decoded.id))})?.getAttribute('data-thumb-state') === 'ready'`), "validated image survives disable");
  await writeFile(path.join(mediaRoot, "12-after-disable.ppm"), ppm);
  const newFile = await wait(async () => (await api("/media?limit=100")).items.find((item) => item.name === "12-after-disable.ppm"), "new file collected with decoder disabled");
  assert.equal(newFile.presentation.thumbnail, "unavailable");
  await wait(() => evaluate(main, `(() => {
    const grid = document.querySelector('.virtual-grid');
    grid.scrollTop = grid.scrollHeight;
    const item = document.querySelector(${JSON.stringify(tile(newFile.id))});
    return item?.getAttribute('data-thumb-state') === 'unavailable' && Boolean(item.querySelector('.file-format-artwork')) && !item.querySelector('img, video');
  })()`), "new disabled-decoder file uses artwork in the actual grid");
  await main.screenshot(path.join(directory, "disabled-new-file-artwork.png"));
  const countStartedAt = Date.now();
  await wait(() => evaluate(main, `(() => {
    const sidebar = document.querySelector('.tree-item[data-root-id="${fixtureRoot.id}"] .tree-media-count');
    return sidebar?.getAttribute('aria-label') === '${expectedCount + 1} files';
  })()`), "sidebar count converges after watched file collection", 15000);
  report.countConvergence = { sidebar: expectedCount + 1, delayMs: Date.now() - countStartedAt };
  await main.screenshot(path.join(directory, "counts-converged.png"));
  const capture = await evaluate(main, "window.mangooDesktop.visual.capturePage()");
  const captureBytes = Buffer.from(capture, "base64"); assert.ok(captureBytes.length > 1000);
  await writeFile(path.join(directory, "native-capture.png"), captureBytes);
  const contextAction = async (selector, label, shot) => {
    await wait(
      () =>
        evaluate(
          main,
          `(() => {
      const item=document.querySelector(${JSON.stringify(selector)});
      if (!item) return false;
      item.scrollIntoView({block:"nearest"});
      const box=item.getBoundingClientRect();
      item.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:box.left+15,clientY:box.top+5}));
      return true;
    })()`
        ),
      "right-click target " + label,
      8000
    );
    await wait(
      () => evaluate(main, "!!document.querySelector('#context-menu-root [role=menuitem]')"),
      "menu " + label,
      4000
    );
    await delay(250);
    if (shot) await main.screenshot(path.join(directory, shot + ".png"));
    await evaluate(
      main,
      `(() => {
      const action=[...document.querySelectorAll('#context-menu-root [role=menuitem]')].find(item=>item.textContent.trim()===${JSON.stringify(label)});
      if(!action || action.disabled) throw Error("Action unavailable: "+${JSON.stringify(label)});
      action.click();
    })()`
    );
  };
  const renameTo = async (selector, name, shot) => {
    await contextAction(selector, "重命名…", shot);
    await wait(() => evaluate(main, "!!document.querySelector('#rename-dialog input')"), "rename input", 4000);
    await evaluate(
      main,
      `(() => {
      const input=document.querySelector('#rename-dialog input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(name)});
      input.dispatchEvent(new Event("input",{bubbles:true}));
    })()`
    );
    await wait(
      () => evaluate(main, "!!document.querySelector('#rename-dialog button[type=submit]:enabled')"),
      "valid name",
      4000
    );
    await click(main, "#rename-dialog button[type=submit]");
    await wait(() => evaluate(main, "!document.getElementById('rename-dialog')"), "rename " + name, 8000);
  };
  const renamed = "样本 14.ppm";
  await renameTo(tile(newFile.id), renamed, "file-actions");
  assert.equal((await api(`/media/${newFile.id}`)).name, renamed);
  assert.deepEqual(await readFile(path.join(mediaRoot, renamed)), ppm);
  await wait(
    () =>
      evaluate(
        main,
        `document.querySelector(${JSON.stringify(tile(newFile.id))})?.getAttribute("aria-label")?.includes(${JSON.stringify(renamed)})`
      ),
    "file renamed in grid",
    7000
  );
  await contextAction(tile(newFile.id), "移动到…");
  await wait(
    () => evaluate(main, "!!document.querySelector('#move-dialog .move-row:not([aria-disabled=true])')"),
    "valid destination",
    6000
  );
  await delay(320);
  await main.screenshot(path.join(directory, "move-destination.png"));
  await evaluate(
    main,
    `(() => {
    const list = [...document.querySelectorAll('#move-dialog .move-row')];
    if(list.some(item=>item.textContent.includes('Files')) || !list.some(item=>item.textContent.includes('当前位置')&&item.getAttribute('aria-disabled')==='true')) throw Error("Invalid move destination");
    list.find(item=>item.textContent.trim()==='nested').click();
  })()`
  );
  await click(main, "#move-dialog .overlay-dialog-button-primary");
  await wait(() => evaluate(main, "!document.getElementById('move-dialog')"), "move completed", 8000);
  assert.deepEqual(await readFile(path.join(mediaRoot, "nested", renamed)), ppm);
  await assert.rejects(access(path.join(mediaRoot, renamed)), { code: "ENOENT" });
  assert.equal((await api(`/media/${newFile.id}`)).folderId, nested.folderId);
  const nestedSelector = `.tree-item[data-folder-id="${nested.folderId}"] .tree-label`;
  await renameTo(nestedSelector, "资料 目录", "directory-actions");
  assert.deepEqual(await readFile(path.join(mediaRoot, "资料 目录", renamed)), ppm);
  await wait(
    () =>
      evaluate(
        main,
        `document.querySelector(${JSON.stringify(nestedSelector)})?.textContent.includes('资料 目录')`
      ),
    "directory renamed in tree",
    6500
  );
  report.windowsFileActions = { renameFile: true, moveFile: true, renameFolder: true, identityPreserved: true };
  const newAddress = address + "new-link?x=1&y=2";
  const addLink = async (selector) => {
    await contextAction(selector, "添加网页链接…");
    await wait(() => evaluate(main, "!!document.getElementById('web-link-address')"), "new web link address", 4000);
    await setField("#web-link-address", "file:///unsupported");
    assert.ok(await evaluate(main, "document.querySelector('#web-link-dialog button[type=submit]').disabled"));
    await setField("#web-link-address", newAddress);
    await wait(() => evaluate(main, "document.querySelector('#web-link-name').value === '127.0.0.1'"), "suggest filename", 4000);
  };
  await addLink(fixtureRootSelector);
  await setField("#web-link-name", "13-website");
  await click(main, "#web-link-dialog button[type=submit]");
  await wait(() => evaluate(main, "document.getElementById('web-link-dialog')?.innerText.includes('同名文件')"), "existing shortcut kept", 6000);
  assert.equal(await readFile(path.join(mediaRoot, "13-website.url"), "utf8"), `[InternetShortcut]\r\nURL=${address}\r\n`);
  await escape(main);
  await wait(() => evaluate(main, "!document.getElementById('web-link-dialog')"), "cancel duplicate", 4500);
  await addLink(nestedSelector);
  await setField("#web-link-name", "网页 示例.url");
  await delay(270);
  await main.screenshot(path.join(directory, "add-web-link.png"));
  await click(main, "#web-link-dialog button[type=submit]");
  await wait(() => evaluate(main, "!document.getElementById('web-link-dialog')"), "shortcut saved", 6000);
  assert.equal(await readFile(path.join(mediaRoot, "资料 目录", "网页 示例.url"), "utf8"), `[InternetShortcut]\r\nURL=${newAddress}\r\n`);
  const webLinks = (await api("/search?fileGroup=web")).items;
  const savedLink = webLinks.find(item => item.name === "网页 示例.url");
  assert.equal(savedLink?.folderId, nested.folderId);
  assert.equal(webLinks.length, 3);
  assert.equal(savedPageRequests, 0);
  await click(main, nestedSelector);
  await wait(() => evaluate(main, `!!document.querySelector(${JSON.stringify(tile(savedLink.id))})`), "new shortcut tile", 6000);
  await openDocument(savedLink, ".document-preview button[aria-label='设为缩略图']:enabled");
  assert.equal(await evaluate(main, "document.querySelector('.document-address').textContent"), newAddress);
  assert.ok(savedPageRequests > 0);
  report.addWebLink = { preservedExisting: true, indexed: true, openedOnDemand: true };
  report.fileCount = expectedCount; report.root = added; report.searchVisible = true; report.decoder = { enabledFromUi: true, preview: true, previewDimensions, cachedImageSurvivesDisable: true, newFileFallsBack: true, newFileGridArtwork: true, identityPreserved: true };
  report.nativeCaptureBytes = captureBytes.length; report.passed = true;
  await writeFile(path.join(directory, "result.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.error = error.stack;
  report.apiState = { plugins: await api("/plugins").catch(() => null), roots: await api("/roots").catch(() => null), media: await api("/media?limit=100").catch(() => null) };
  for (const [index, cdp] of connections.entries()) await writeFile(path.join(directory, `requests-${index}.json`), JSON.stringify(await evaluate(cdp, "(async () => ({ hidden: document.hidden, phase: await window.mangooDesktop.getLibraryPhase(), requests: window.__allFileRequests, tiles: [...document.querySelectorAll('.media-tile')].map(e => ({ id: e.dataset.mediaId, state: e.dataset.thumbState, rect: e.getBoundingClientRect().toJSON() })) }))()").catch(error => ({ error: String(error) })), null, 2));
  for (const [index, cdp] of connections.entries()) { await cdp.screenshot(path.join(directory, `failure-${index}.png`)).catch(() => {}); await writeFile(path.join(directory, `failure-${index}.txt`), await evaluate(cdp, "document.body.innerText").catch(() => "unavailable")); }
  await writeFile(path.join(directory, "result.json"), JSON.stringify(report, null, 2)); console.error(`Evidence: ${directory}`); throw error;
} finally {
  webpage.close();
  for (const cdp of connections) cdp.close();
  if (desktop?.exitCode === null) spawnSync("taskkill", ["/PID", String(desktop.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  if (core.exitCode === null) core.kill();
  await Promise.race([new Promise((resolve) => core.once("exit", resolve)), delay(5000)]);
  await writeFile(path.join(directory, "core.log"), log.replaceAll(token, "[session]"));
}
