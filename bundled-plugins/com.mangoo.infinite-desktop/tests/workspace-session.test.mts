import assert from "node:assert/strict";
import test from "node:test";
import { createWorkspaceSession, type WorkspaceTransport } from "../src/workspaceSession.ts";

function fixture(write: (payload: unknown) => Promise<void> = async () => {}) {
  const calls: string[] = [];
  const reasons: unknown[] = [];
  let emit!: Parameters<WorkspaceTransport["subscribe"]>[0];
  const transport: WorkspaceTransport = {
    async open() { return "current"; },
    async call<T>(session: string, operation: string, payload?: unknown) {
      assert.equal(session, "current");
      calls.push(operation);
      if (operation === "close") reasons.push(payload);
      if (operation === "saveLayout") await write(payload);
      return null as T;
    },
    subscribe(listener) {
      emit = listener;
      return () => calls.push("unsubscribe");
    }
  };
  const session = createWorkspaceSession(transport, "current", () => calls.push("exit"));
  return { ...session, calls, reasons, revoke: (id = "current") => emit({ kind: "revoked", session: id }) };
}

test("switch away drains a pending view after the in-flight edit, then closes once", async () => {
  let release!: () => void;
  const first = new Promise<void>(resolve => { release = resolve; });
  const writes: unknown[] = [];
  const { store, calls, close, reasons } = fixture(async data => { writes.push(data); await first; });
  await store.load();
  store.saveAs("开发");
  store.view({ x: 88, y: 76, zoom: 0.7 });
  const done = close("library");
  assert.equal(close(), done);
  await assert.rejects(store.bridge.syncWindows!([]), /会话已结束/);
  assert.deepEqual(calls, ["readLayout", "saveLayout"]);
  release();
  await done;
  assert.deepEqual(calls, ["readLayout", "saveLayout", "saveLayout", "unsubscribe", "close"]);
  assert.deepEqual(reasons, ["library"]);
  const saved = writes[1] as { scene: { view: { x: number } }; revision: number };
  assert.equal(saved.scene.view.x, 88);
  assert.equal(saved.revision, 2);
});

test("normal teardown never minimizes, even if a later cleanup mentions library navigation", async () => {
  const { store, close, reasons } = fixture();
  await store.load();
  const stopped = close();
  assert.equal(close("library"), stopped);
  await stopped;
  assert.deepEqual(reasons, [undefined]);
});

test("a revoked session cannot emit geometry, save or close IPC during later unmount", async () => {
  const { store, revoke, calls, close } = fixture();
  store.bridge.onChange!(event => calls.push(event.kind));
  revoke("old");
  await store.load();
  revoke();
  revoke();
  await assert.rejects(store.bridge.syncWindows!([]), /会话已结束/);
  await assert.rejects(store.bridge.saveLayout({}), /会话已结束/);
  await close("library");
  assert.deepEqual(calls, ["readLayout", "revoked", "exit", "unsubscribe"]);
});

test("failure to persist never prevents returning native windows", async () => {
  const { store, close, calls } = fixture(async () => { throw Error("无法写入"); });
  await store.load();
  store.view({ x: 4, y: 8, zoom: 1 });
  await assert.rejects(close(), /无法写入/);
  assert.deepEqual(calls, ["readLayout", "saveLayout", "readLayout", "unsubscribe", "close"]);
});
