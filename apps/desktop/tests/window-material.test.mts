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
  isDestroyed() { return false; }
  isFocused() { return this.focused; }
  setBackgroundColor(value: string) { this.color = value; }
  setBackgroundMaterial(value: string) { this.materials.push(value); }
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
