import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { BrowserWindow } from "electron";
import { createWindowMaterial } from "../src/window-material.ts";

class TestWindow extends EventEmitter {
  focused = false;
  color = "";
  materials: string[] = [];
  hookedMessages = new Map<number, (wParam: Buffer, lParam: Buffer) => void>();
  sentMessages: string[] = [];
  webContentsDestroyed = false;
  webContents = {
    isDestroyed: () => this.webContentsDestroyed,
    send: (channel: string) => { this.sentMessages.push(channel); }
  };
  isDestroyed() { return false; }
  isFocused() { return this.focused; }
  setBackgroundColor(value: string) { this.color = value; }
  setBackgroundMaterial(value: string) { this.materials.push(value); }
  hookWindowMessage(message: number, callback: (wParam: Buffer, lParam: Buffer) => void) {
    this.hookedMessages.set(message, callback);
  }
  unhookWindowMessage(message: number) {
    this.hookedMessages.delete(message);
  }
  get native() { return this as unknown as BrowserWindow; }
}

test("inactive acrylic is synchronous, shared, and respected by composition refreshes", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "mangoo-material-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const host = createWindowMaterial(dir);
  const main = new TestWindow();
  const plugin = new TestWindow();
  main.focused = true;
  host.applyWindowMaterial(main.native);
  host.applyWindowMaterial(main.native);
  host.applyWindowMaterial(plugin.native);
  plugin.emit("show");
  assert.equal(host.keepAcrylicWhenInactive, true);
  assert.equal(plugin.materials.at(-1), "acrylic");
  main.focused = false;
  main.materials = [];
  main.emit("blur");
  assert.deepEqual(main.materials, ["acrylic"]);
  main.focused = true;
  main.emit("focus");
  host.setKeepAcrylicWhenInactive(false);
  assert.equal(main.materials.at(-1), "acrylic");
  assert.equal(plugin.materials.at(-1), "none");
  assert.notEqual(plugin.color, "#00000000");
  main.focused = false;
  main.emit("blur");
  host.applyWindowMaterial(main.native);
  assert.deepEqual(main.materials.slice(-2), ["none", "none"]);
  plugin.focused = true;
  plugin.emit("focus");
  assert.equal(plugin.materials.at(-1), "acrylic");
  assert.equal(plugin.color, "#00000000");

  const restarted = createWindowMaterial(dir);
  const sticky = new TestWindow();
  restarted.applyWindowMaterial(sticky.native);
  sticky.emit("show");
  assert.equal(sticky.materials.at(-1), "none");
  restarted.setKeepAcrylicWhenInactive(true);
  assert.equal(sticky.materials.at(-1), "acrylic");
  assert.equal(createWindowMaterial(dir).keepAcrylicWhenInactive, true);
  sticky.emit("closed");
  restarted.setKeepAcrylicWhenInactive(false);
  assert.equal(sticky.materials.at(-1), "acrylic");
});

test("Win32 deactivation hooks keep unfocused main windows frosted after NCACTIVATE/ACTIVATEAPP", async t => {
  if (process.platform !== "win32") return;
  const dir = mkdtempSync(path.join(tmpdir(), "mangoo-material-win32-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const host = createWindowMaterial(dir);
  const main = new TestWindow();
  const settings = new TestWindow();
  main.focused = false;
  settings.focused = true;
  host.applyWindowMaterial(main.native);
  host.applyWindowMaterial(settings.native);

  // Clear initial calls, then simulate Settings losing app focus while main was already unfocused.
  main.materials = [];
  const inactiveWParam = Buffer.alloc(4);
  inactiveWParam.writeUInt32LE(0, 0);
  settings.focused = false;
  settings.hookedMessages.get(0x001c)?.(inactiveWParam, Buffer.alloc(4));
  main.hookedMessages.get(0x0086)?.(inactiveWParam, Buffer.alloc(4));
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.ok(main.materials.includes("acrylic"));
  assert.equal(main.materials.at(-1), "acrylic");

  // Switching preference off immediately applies solid fallback to unfocused windows.
  host.setKeepAcrylicWhenInactive(false);
  assert.equal(main.materials.at(-1), "none");
  main.emit("closed");
  settings.emit("closed");
  assert.equal(main.hookedMessages.size, 0);
});

test("Win32 non-client titlebar clicks emit pointer-down notification without blocking", t => {
  if (process.platform !== "win32") return;
  const dir = mkdtempSync(path.join(tmpdir(), "mangoo-material-nc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const host = createWindowMaterial(dir);
  const win = new TestWindow();
  host.applyWindowMaterial(win.native);

  const caption = Buffer.alloc(4);
  caption.writeUInt32LE(2, 0);
  const client = Buffer.alloc(4);
  client.writeUInt32LE(1, 0);
  const maxButton = Buffer.alloc(4);
  maxButton.writeUInt32LE(9, 0);

  win.hookedMessages.get(0x00a1)?.(caption, Buffer.alloc(4));
  win.hookedMessages.get(0x00a4)?.(caption, Buffer.alloc(4));
  win.hookedMessages.get(0x00a1)?.(client, Buffer.alloc(4));
  win.hookedMessages.get(0x00a4)?.(maxButton, Buffer.alloc(4));
  assert.deepEqual(win.sentMessages, [
    "mangoo:window-nc-pointer-down",
    "mangoo:window-nc-pointer-down"
  ]);

  win.webContentsDestroyed = true;
  win.hookedMessages.get(0x00a1)?.(caption, Buffer.alloc(4));
  assert.equal(win.sentMessages.length, 2);

  win.emit("closed");
  assert.equal(win.hookedMessages.size, 0);
});
