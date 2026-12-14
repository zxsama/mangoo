import assert from "node:assert/strict";
import test from "node:test";
import type { InfiniteDesktopBridge } from "../src/web/bridge.ts";
import { emptyDocument, makeCard, parseDocument, type DesktopDocument } from "../src/web/layout.ts";
import { DesktopStore } from "../src/web/store.ts";

function makeStore(
  saveLayout: InfiniteDesktopBridge["saveLayout"] = async () => {},
  readLayout: InfiniteDesktopBridge["readLayout"] = async () => null
) {
  return new DesktopStore({ saveLayout, readLayout } as InfiniteDesktopBridge);
}

function deferred<T>() {
  let resolve!: (result: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

test("rename, save as, update and delete preserve the working copy and support undo", async () => {
  const store = makeStore();
  await store.load();
  const first = store.saveAs("  Alpha ");
  assert.equal(store.activeSnapshot?.name, "Alpha");
  assert.equal(store.snapshotDirty, false);
  assert.throws(() => store.saveAs("  "), /名称/);
  assert.throws(() => store.saveAs("aLPHA"), /使用/);
  assert.equal(store.snapshotNameError("Alpha", first), "");
  const original = store.document.scene;
  store.edit([]);
  assert.equal(store.snapshotDirty, true);
  const second = store.saveAs("Beta");
  assert.equal(store.snapshotDirty, false);
  assert.throws(() => store.renameSnapshot(second, "Alpha"));
  store.renameSnapshot(first, " 新布局 ");
  assert.equal(store.document.snapshots[0].name, "新布局");
  assert.deepEqual(store.document.snapshots[0].scene, original);
  assert.equal(store.document.active, second);
  store.view({ x: 12, y: 48, zoom: 1.5 });
  assert.equal(store.snapshotDirty, true);
  store.updateSnapshot();
  assert.equal(store.snapshotDirty, false);
  store.history(false);
  assert.equal(store.snapshotDirty, true);
  assert.equal(store.activeSnapshot?.scene.view.zoom, 1);
  store.history(true);
  assert.equal(store.activeSnapshot?.scene.view.zoom, 1.5);
  const working = store.document.scene;
  store.deleteSnapshot(second);
  assert.equal(store.document.active, null);
  assert.equal(store.snapshotDirty, false);
  assert.deepEqual(store.document.scene, working);
  store.history(false);
  assert.equal(store.document.active, second);
  store.history(true);
  store.history(false);
  store.deleteSnapshot(first);
  assert.equal(store.canRedo, false);
  assert.equal(store.document.active, second);
  assert.equal(store.document.snapshots.length, 1);
  await store.flush();
});

test("switching restores cameras in both directions, ordinary edits preserve navigation and preferences", async () => {
  const store = makeStore();
  await store.load();
  const original = store.document.scene, first = store.saveAs("第一份");
  const otherView = { x: -150, y: 200, zoom: 0.6 };
  store.view(otherView);
  store.edit([]);
  const second = store.saveAs("第二份");
  store.edit([makeCard("window", "未更新", { x: 3, y: 6 })]);
  const working = store.document.scene;
  assert.equal(await store.openSnapshot(first), true);
  assert.deepEqual(store.document.scene, original);
  assert.equal(await store.openSnapshot(first), false);
  store.toggleDots();
  store.history(false);
  assert.equal(store.document.active, second);
  assert.deepEqual(store.document.scene, working);
  assert.equal(store.snapshotDirty, true);
  assert.equal(store.document.showDots, false);
  store.history(true);
  assert.equal(store.document.active, first);
  assert.deepEqual(store.document.scene, original);
  store.edit([]);
  store.view(otherView);
  store.history(false);
  assert.deepEqual(store.document.scene.view, otherView);
  assert.equal(store.snapshotDirty, true);
  store.view(original.view);
  assert.equal(store.snapshotDirty, false);
  assert.equal(store.canRedo, true);
  await store.flush();
});

test("undo is bounded and does not record repeated values, camera motion or pre-load edits", async () => {
  const store = makeStore();
  store.edit([]);
  assert.equal(store.canUndo, false);
  await store.load();
  const card = store.document.scene.cards[0];
  store.edit([{ ...card, collapsed: undefined }]);
  store.view({ x: 20, y: 40, zoom: 1 });
  assert.equal(store.canUndo, false);
  for (let i = 1; i <= 56; i++) store.edit([{ ...card, x: i }]);
  for (let i = 0; i < 50; i++) store.history(false);
  assert.equal(store.document.scene.cards[0].x, 6);
  assert.equal(store.canUndo, false);
  await store.flush();
});

test("background arrivals survive undo and redo without becoming part of a named layout", async () => {
  const store = makeStore();
  await store.load();
  const initial = store.document.scene;
  const layout = store.saveAs("工作");
  store.edit([{ ...initial.cards[0], x: 123 }]);
  store.history(false);
  const output = { ...makeCard("window", "编译结果", { x: 200, y: 180 }), automatic: true, instanceKey: "a".repeat(64) };
  store.syncWindowLifetime([output], []);
  assert.equal(store.canRedo, true);
  store.history(true);
  assert.deepEqual(store.document.scene.cards, [{ ...initial.cards[0], x: 123 }, output]);
  store.history(false);
  assert.deepEqual(store.document.scene.cards, [...initial.cards, output]);
  assert.deepEqual(store.activeSnapshot?.scene, initial);
  await store.openSnapshot(layout);
  const dialog = { ...output, name: "设置", id: "second", instanceKey: "b".repeat(64) };
  store.syncWindowLifetime([dialog], []);
  store.history(false);
  assert.deepEqual(store.document.scene.cards, [...initial.cards, output]);
  store.history(true);
  assert.deepEqual(store.document.scene.cards, [...initial.cards, dialog]);
  await store.flush();
});

test("a placeholder excluded from reconnection cannot swallow a new live instance", async () => {
  const store = makeStore();
  await store.load();
  const app = { ...makeCard("window", "Music", { x: 140, y: 240 }), instanceKey: "b".repeat(64) };
  const saved = { ...app, id: "slot", autoReconnect: false };
  store.edit([saved]);
  store.edit([{ ...saved, x: 280 }]);
  store.syncWindowLifetime([app], []);
  assert.equal(store.document.scene.cards.length, 2);
  store.history(false);
  assert.deepEqual(store.document.scene.cards, [saved, app]);
  await store.flush();
});

test("closing a transient window removes its obsolete history and dangling tile links, even after undo", async () => {
  const store = makeStore();
  await store.load();
  const base = store.document.scene.cards[0];
  const dialog = { ...makeCard("window", "设置", { x: 500, y: 100 }), automatic: true };
  store.syncWindowLifetime([dialog], []);
  const tile = { id: "temp", name: "设置", cardId: dialog.id, icon: null, color: null };
  store.edit([{ ...base, tiles: [tile] }, dialog]);
  store.edit([{ ...base, x: 160, tiles: [tile] }, dialog]);
  store.edit([{ ...base, x: 160, tiles: [tile] }, { ...dialog, x: 990 }]);
  store.history(false);
  store.syncWindowLifetime([], [dialog]);
  assert.equal(store.canRedo, false);
  assert.deepEqual(parseDocument(store.document).scene.cards, [{ ...base, x: 160 }]);
  store.history(false);
  assert.deepEqual(parseDocument(store.document).scene.cards, [base]);
  assert.equal(store.canUndo, false);
  await store.flush();
});

test("stale load completions and repeated mounts cannot overwrite an edited document", async () => {
  const old = deferred<DesktopDocument>();
  let reads = 0;
  const store = makeStore(undefined, async () => ++reads === 1 ? old.promise : null);
  const pending = store.load();
  await store.load();
  store.edit([]);
  old.resolve(emptyDocument());
  await pending;
  await store.load();
  assert.equal(reads, 2);
  assert.equal(store.document.scene.cards.length, 0);
  await store.flush();
});

test("only the latest layout request may commit, and a later edit cancels a pending switch", async () => {
  const gate = deferred<void>();
  let hold = false;
  const store = makeStore(async () => { if (hold) await gate.promise; });
  await store.load();
  const one = store.saveAs("A");
  store.edit([]);
  const two = store.saveAs("B");
  await store.flush();
  hold = true;
  store.view({ x: 33, y: 44, zoom: 1 });
  const stale = store.openSnapshot(one);
  store.view({ x: 55, y: 66, zoom: 1 });
  gate.resolve();
  assert.equal(await stale, false);
  assert.equal(store.document.scene.view.x, 55);
  const first = store.openSnapshot(one);
  const last = store.openSnapshot(two);
  assert.equal(await first, false);
  assert.equal(await last, true);
  assert.equal(store.document.active, two);
  assert.equal(store.snapshotDirty, false);
  await store.flush();
});

test("failed writes keep the latest edit and reuse the uncommitted revision on retry", async () => {
  const first = deferred<void>();
  const writes: Array<[number, number]> = [];
  let fail = true;
  const store = makeStore(async data => {
    const doc = data as DesktopDocument & { revision: number };
    writes.push([doc.revision, doc.scene.view.x]);
    if (writes.length === 1) return first.promise;
    if (fail) throw new Error("写入失败");
  });
  await store.load();
  store.edit([]);
  store.view({ x: 22, y: 44, zoom: 1 });
  assert.equal(store.saving, true);
  first.reject(new Error("第一笔写入失败"));
  await assert.rejects(store.flush(), /写入失败/);
  assert.equal(store.error, "写入失败");
  assert.equal(store.saving, false);
  assert.deepEqual(writes, [[1, 0], [1, 22]]);
  fail = false;
  await Promise.all([store.flush(), store.flush()]);
  assert.equal(store.error, "");
  assert.equal(store.saving, false);
  store.toggleDots();
  await store.flush();
  assert.deepEqual(writes, [[1, 0], [1, 22], [1, 22], [2, 22]]);
});

test("an edit in the microtask following a rejection is not stranded behind the failed request", async () => {
  const first = deferred<void>();
  const writes: number[] = [];
  const store = makeStore(data => {
    writes.push((data as DesktopDocument).scene.cards.length);
    return writes.length === 1 ? first.promise : Promise.resolve();
  });
  await store.load();
  store.edit([]);
  first.reject(new Error("暂时失败"));
  queueMicrotask(() => store.edit([makeCard("launcher", "新内容", { x: 2, y: 8 })]));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(writes, [0, 1]);
  assert.equal(store.error, "");
  assert.equal(store.saving, false);
});

test("a delayed save cannot force intermediate camera frames to disk", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gate = deferred<void>();
  const views: number[] = [];
  const store = makeStore(async data => {
    views.push((data as DesktopDocument).scene.view.x);
    if (views.length === 1) await gate.promise;
  });
  await store.load();
  store.edit([]);
  store.view({ x: 100, y: 90, zoom: 1 });
  gate.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(80);
  store.view({ x: 200, y: 90, zoom: 1 });
  t.mock.timers.tick(80);
  assert.deepEqual(views, [0]);
  t.mock.timers.tick(40);
  assert.deepEqual(views, [0, 200]);
  await store.flush();
});
