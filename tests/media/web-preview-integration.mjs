import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow } from "electron";
import { WebPreviewHost } from "../../apps/desktop/dist/web-preview.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const directory = path.join(root, ".tmp", "visual-check", "web-preview-" + Date.now());
mkdirSync(directory, { recursive: true });
app.setPath("userData", directory);
const server = createServer((request, response) => {
  response.setHeader("Content-Type", "text/html");
  response.setHeader("X-Frame-Options", "DENY");
  response.end("<h1>Test page</h1><a href='/two'>Second</a>");
});

async function until(check) {
  for (let i = 0; i < 200; ++i) {
    if (check()) return;
    await delay(25);
  }
  throw new Error("Page did not finish loading");
}

async function main() {
  try {
    await app.whenReady();
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + server.address().port + "/";
    const window = new BrowserWindow({ show: false, width: 740, height: 560 });
    await window.loadURL("data:text/html,<p>Host</p>");
    const host = new WebPreviewHost(window, "http://127.0.0.1:5555/api");
    const before = new Set(window.contentView.children);
    const request = (action, data) => host.handle({ id: "test", action, ...data });
    for (const invalid of ["file:///page.html", "about:blank", "http://127.0.0.1:5555/api", "https://name:secret@example.org"]) {
      assert.equal(request("open", { url: invalid }), false);
    }
    assert.equal(request("open", { url }), true);
    const view = window.contentView.children.find(child => !before.has(child));
    assert.ok(view);
    const contents = view.webContents;
    assert.notEqual(contents.session, window.webContents.session);
    assert.equal(request("layout", { bounds: { x: 12, y: 91, width: 570, height: 280 } }), true);
    assert.deepEqual(view.getBounds(), { x: 12, y: 91, width: 570, height: 280 });
    await until(() => !contents.isLoading() && contents.getURL() === url);
    assert.deepEqual(await contents.executeJavaScript("[document.querySelector('h1').textContent, typeof window.mangooDesktop, typeof require, typeof process]"),
      ["Test page", "undefined", "undefined", "undefined"]);
    assert.equal(await host.capture("stale"), null);
    const throttling = contents.getBackgroundThrottling();
    const cover = await host.capture("test");
    assert.equal(contents.getBackgroundThrottling(), throttling);
    assert.ok(cover && cover.byteLength > 1024 && cover.byteLength < 1024 * 1024);
    assert.deepEqual(Array.from(cover.subarray(0, 2)), [255, 216]);
    await contents.executeJavaScript("document.querySelector('a').click()", true);
    await until(() => contents.getURL() === url + "two" && !contents.isLoading());
    assert.equal(request("back"), true);
    await until(() => contents.getURL() === url && !contents.isLoading());
    assert.equal(request("layout", { bounds: null }), true);
    assert.equal(view.getVisible(), false);
    assert.equal(await host.capture("test"), null);
    assert.equal(request("close", { id: "stale" }), false);
    assert.equal(request("layout", { bounds: { x: 12, y: 91, width: 570, height: 280 } }), true);
    const pending = host.capture("test");
    assert.equal(request("close"), true);
    assert.equal(await pending, null);
    assert.equal(await host.capture("test"), null);
    await until(() => contents.isDestroyed());
    assert.equal(window.contentView.children.length, before.size);
    window.destroy();
    console.log("PASS isolated web preview, real page navigation, page-only JPEG cover, overlay visibility, close and ownership");
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  } finally {
    server.close();
  }
}
void main();
