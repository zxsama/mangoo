import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { canAccessDesktopIpc } from "../src/desktop-ipc-permissions.ts";
import {
  buildFallbackDragIconPng,
  parseFileDragRequest,
  resolveExistingDragFiles
} from "../src/file-drag.ts";

test("mangoo:shell-start-drag is restricted to the main window role", () => {
  assert.equal(canAccessDesktopIpc("main", "mangoo:shell-start-drag"), true);
  assert.equal(canAccessDesktopIpc("settings", "mangoo:shell-start-drag"), false);
  assert.equal(canAccessDesktopIpc("plugins", "mangoo:shell-start-drag"), false);
  assert.equal(canAccessDesktopIpc("notifications", "mangoo:shell-start-drag"), false);
  assert.equal(canAccessDesktopIpc(null, "mangoo:shell-start-drag"), false);
});

test("parseFileDragRequest normalizes, deduplicates, and rejects relative or invalid entries", () => {
  const absA = path.resolve("a.png");
  const absB = path.resolve("b.jpg");
  const parsed = parseFileDragRequest({
    paths: ["relative.png", "", "bad\0path.png", absA, absA, absB],
    iconDataUrl: "data:image/png;base64,iVBORw0KGgo="
  });
  assert.ok(parsed);
  assert.deepEqual(parsed.paths, [absA, absB]);
  assert.equal(parsed.iconDataUrl, "data:image/png;base64,iVBORw0KGgo=");

  const invalidIcon = parseFileDragRequest({
    paths: [absA],
    iconDataUrl: "javascript:alert(1)"
  });
  assert.ok(invalidIcon);
  assert.equal(invalidIcon.iconDataUrl, null);

  assert.equal(parseFileDragRequest({ paths: ["relative-only.png"] }), null);
  assert.equal(parseFileDragRequest(null), null);
});

test("resolveExistingDragFiles admits only existing regular files and excludes directories", async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "mangoo-file-drag-"));
  try {
    const fileA = path.join(tempDir, "sample.png");
    const subDir = path.join(tempDir, "nested");
    const missing = path.join(tempDir, "missing.png");
    await fsp.writeFile(fileA, Buffer.from([1, 2, 3, 4]));
    await fsp.mkdir(subDir);

    const resolved = await resolveExistingDragFiles([fileA, subDir, missing]);
    assert.deepEqual(resolved, [fileA]);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test("buildFallbackDragIconPng produces a valid 32x32 PNG buffer", () => {
  const png = buildFallbackDragIconPng();
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.subarray(12, 16).toString("ascii"), "IHDR");
  assert.equal(png.readUInt32BE(16), 32);
  assert.equal(png.readUInt32BE(20), 32);
});
