import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createWindowCloseAction, isMainWindowCloseAction } from "../src/window-close-action.ts";

test("main window close action defaults to exit, persists atomically, and ignores invalid JSON", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "mangoo-close-action-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(isMainWindowCloseAction("exit"), true);
  assert.equal(isMainWindowCloseAction("minimize-to-tray"), true);
  assert.equal(isMainWindowCloseAction("hide"), false);

  const initial = createWindowCloseAction(dir);
  assert.equal(initial.action, "exit");

  initial.setAction("minimize-to-tray");
  assert.equal(initial.action, "minimize-to-tray");
  assert.equal(createWindowCloseAction(dir).action, "minimize-to-tray");

  initial.setAction("exit");
  assert.equal(createWindowCloseAction(dir).action, "exit");

  writeFileSync(path.join(dir, "window-close-action.json"), "{invalid", "utf8");
  assert.equal(createWindowCloseAction(dir).action, "exit");

  writeFileSync(
    path.join(dir, "window-close-action.json"),
    JSON.stringify({ mainWindowCloseAction: "unknown" }),
    "utf8"
  );
  assert.equal(createWindowCloseAction(dir).action, "exit");
});
