import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { readLayout, saveLayout, saveWorkspaceLayout } from "../src/desktop/storage.ts";
import { emptyDocument } from "../src/web/layout.ts";
import { DesktopStore } from "../src/web/store.ts";
import type { InfiniteDesktopBridge } from "../src/web/bridge.ts";

function temporaryLayout(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mangoo-workspace-storage-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "layout.json");
}

function storeFor(file: string) {
  return new DesktopStore({
    readLayout: async () => readLayout(file),
    saveLayout: async (data: unknown) => saveLayout(file, data)
  } as InfiniteDesktopBridge);
}

test("recover a validated backup after a damaged or missing primary and preserve the original bytes", async t => {
  const file = temporaryLayout(t);
  assert.equal(readLayout(file), null);
  const first = { ...emptyDocument(), revision: 1 };
  saveLayout(file, first);
  saveLayout(file, { ...emptyDocument(), revision: 2 });
  fs.writeFileSync(file, "{");
  assert.deepEqual(readLayout(file), { ...first, recoveredFromBackup: true });
  fs.unlinkSync(file);
  assert.deepEqual(readLayout(file), { ...first, recoveredFromBackup: true });
  const damaged = JSON.stringify({ ...first, active: "missing" });
  fs.writeFileSync(file, damaged);
  const store = storeFor(file);
  await store.load();
  assert.match(store.recoveryNotice, /备份/);
  assert.deepEqual(store.document.scene, first.scene);
  assert.equal(fs.readFileSync(file, "utf8"), damaged);
  store.saveAs("恢复完成");
  await store.flush();
  assert.equal(readLayout(file)?.revision, 2);
  assert.equal(readLayout(file)?.recoveredFromBackup, undefined);
  assert.deepEqual(readLayout(file + ".bak"), first);
  const dir = path.dirname(file);
  const original = fs.readdirSync(dir).find(name => name.endsWith(".damaged"));
  assert.ok(original);
  assert.equal(fs.readFileSync(path.join(dir, original), "utf8"), damaged);
});

test("reject invalid or oversized writes before touching the primary or its previous backup", t => {
  const file = temporaryLayout(t);
  const first = { ...emptyDocument(), revision: 1 };
  const second = { ...emptyDocument(), revision: 2 };
  saveLayout(file, first);
  saveLayout(file, second);
  assert.throws(() => saveLayout(file, []));
  assert.throws(() => saveLayout(file, { ...second, revision: 3, active: "missing" }));
  assert.throws(() => saveLayout(file, { ...second, revision: 3, overflow: "大".repeat(3 * 1024 * 1024) }), /过大/);
  assert.throws(() => saveLayout(file, { ...second, revision: 3.5 }));
  assert.deepEqual(readLayout(file), second);
  assert.deepEqual(readLayout(file + ".bak"), first);
});

test("a brief Windows replacement conflict yields to input and rechecks the active session", async t => {
  const file = temporaryLayout(t);
  const first = { ...emptyDocument(), revision: 1 };
  const next = { ...emptyDocument(), revision: 2 };
  saveLayout(file, first);
  const rename = fs.renameSync;
  let conflict = true, checks = 0;
  t.mock.method(fs, "renameSync", (src: string, dst: string) => {
    if (conflict && dst === file) throw Object.assign(Error("busy"), { syscall: "rename", code: "EPERM" });
    rename(src, dst);
  });
  const pending = saveWorkspaceLayout(file, next, () => { checks++; });
  assert.deepEqual(readLayout(file), first);
  conflict = false;
  await pending;
  assert.equal(checks, 2);
  assert.deepEqual(readLayout(file), next);
  assert.deepEqual(readLayout(file + ".bak"), first);
  conflict = true;
  let active = true;
  const leaving = saveWorkspaceLayout(file, { ...next, revision: 3 }, () => {
    if (!active) throw Error("session ended");
  });
  active = false;
  await assert.rejects(leaving, /session ended/);
  assert.deepEqual(readLayout(file), next);
  assert.ok(fs.readdirSync(path.dirname(file)).every(name => !name.endsWith(".tmp")));
});

test("unknown versions never fall back to or overwrite a previous layout", async t => {
  const file = temporaryLayout(t);
  const newer = { ...emptyDocument(), version: 2, revision: 3 };
  fs.writeFileSync(file, JSON.stringify(newer));
  fs.writeFileSync(file + ".bak", JSON.stringify({ ...emptyDocument(), revision: 2 }));
  const store = storeFor(file);
  await store.load();
  assert.equal(store.ready, false);
  assert.match(store.error, /版本/);
  assert.throws(() => saveLayout(file, { ...emptyDocument(), revision: 3 }));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), newer);
});

test("a broken original without a valid backup is never interpreted as a new workspace", t => {
  const file = temporaryLayout(t);
  for (const malformed of ["null", "{", "{}", "[]"]) {
    fs.writeFileSync(file, malformed);
    assert.throws(() => readLayout(file));
    assert.throws(() => saveLayout(file, { ...emptyDocument(), revision: 1 }));
    assert.equal(fs.readFileSync(file, "utf8"), malformed);
  }
});

test("upgrade revisionless layouts on edit, reject stale writers, and accept an identical retry", async t => {
  const file = temporaryLayout(t);
  const legacy = emptyDocument();
  fs.writeFileSync(file, JSON.stringify(legacy));
  const a = storeFor(file), b = storeFor(file);
  await Promise.all([a.load(), b.load()]);
  assert.deepEqual(a.document, legacy);
  assert.deepEqual(readLayout(file), legacy);
  a.saveAs("最新");
  await a.flush();
  const saved = readLayout(file);
  assert.equal(saved?.revision, 1);
  saveLayout(file, saved);
  assert.deepEqual(readLayout(file + ".bak"), legacy);
  b.saveAs("另一份");
  await assert.rejects(b.flush(), /未覆盖/);
  assert.equal(b.activeSnapshot?.name, "另一份");
  assert.deepEqual(readLayout(file), saved);
  assert.deepEqual(readLayout(file + ".bak"), legacy);
  const reopened = storeFor(file);
  await reopened.load();
  assert.equal(reopened.activeSnapshot?.name, "最新");
  assert.equal(reopened.snapshotDirty, false);
  reopened.view({ x: 900, y: -400, zoom: 2 });
  await reopened.flush();
  assert.deepEqual(readLayout(file + ".bak"), saved);
  assert.equal(readLayout(file)?.revision, 2);
});

test("a lost acknowledgement followed by a newer edit does not block the writer", async t => {
  const file = temporaryLayout(t);
  const store = new DesktopStore({
    readLayout: async () => readLayout(file),
    saveLayout: async (data: unknown) => {
      saveLayout(file, data);
      if (readLayout(file)?.revision === 1) throw new Error("回执丢失");
    }
  } as InfiniteDesktopBridge);
  await store.load();
  const id = store.saveAs("第一份");
  store.renameSnapshot(id, "最新名称");
  await store.flush();
  assert.equal(store.error, "");
  assert.equal(readLayout(file)?.revision, 2);
  assert.equal(readLayout(file)?.snapshots[0].name, "最新名称");
  assert.equal(readLayout(file + ".bak")?.snapshots[0].name, "第一份");
});
