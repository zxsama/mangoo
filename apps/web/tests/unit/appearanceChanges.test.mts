import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { appearanceChanges, type Appearance } from "../../src/features/library/appearanceChanges.ts";

const original = { icon: null, color: null };
const first = { icon: "camera", color: "#ffffff" };
const middle = { icon: "camera", color: "#ffd166" };
const latest = { icon: "heart", color: "#224466" };

function recordWrites() {
  const calls: Array<{ value: Appearance; resolve(): void; reject(reason: unknown): void }> = [];
  function apply(icon: string | null, color: string | null) {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    calls.push({ value: { icon, color }, resolve, reject });
    return promise;
  }
  return { calls, apply };
}

it("coalesces rapid choices into the latest complete pair while one write is pending", async () => {
  const store = appearanceChanges("rapid", original);
  const writes = recordWrites();
  for (const value of [first, middle, latest]) store.choose(value, writes.apply);
  assert.deepEqual(store.read().appearance, latest);
  assert.deepEqual(writes.calls.map(call => call.value), [first]);

  writes.calls[0].resolve();
  await setImmediate();
  assert.deepEqual(writes.calls.map(call => call.value), [first, latest]);
  writes.calls[1].resolve();
  await setImmediate();
  assert.deepEqual(store.read(), { appearance: latest, error: null });
});

it("reopening a target during its save resumes the pending choices with the new caller", async () => {
  const old = appearanceChanges("reopen", original);
  const oldWrites = recordWrites();
  let oldNotifications = 0;
  const close = old.subscribe(() => { oldNotifications++; });
  old.choose(first, oldWrites.apply);
  close();
  const countWhenClosed = oldNotifications;

  const reopened = appearanceChanges("reopen", original);
  const newWrites = recordWrites();
  assert.deepEqual(reopened.read().appearance, first);
  reopened.choose(latest, newWrites.apply);
  assert.equal(newWrites.calls.length, 0);
  oldWrites.calls[0].resolve();
  await setImmediate();
  assert.deepEqual(oldWrites.calls.map(call => call.value), [first]);
  assert.deepEqual(newWrites.calls.map(call => call.value), [latest]);
  assert.equal(oldNotifications, countWhenClosed);
  newWrites.calls[0].resolve();
  await setImmediate();
  assert.deepEqual(reopened.read().appearance, latest);
});

it("active views of the same target share selections even before the first write starts", async () => {
  const left = appearanceChanges("shared", original);
  const closeLeft = left.subscribe(() => {});
  const right = appearanceChanges("shared", original);
  const closeRight = right.subscribe(() => {});
  const writes = recordWrites();
  left.choose(first, writes.apply);
  assert.deepEqual(right.read().appearance, first);
  right.choose(latest, writes.apply);
  assert.deepEqual(left.read().appearance, latest);
  assert.equal(writes.calls.length, 1);
  writes.calls[0].resolve();
  await setImmediate();
  assert.deepEqual(writes.calls[1].value, latest);
  writes.calls[1].resolve();
  await setImmediate();
  closeLeft();
  closeRight();
  assert.deepEqual(appearanceChanges("shared", middle).read().appearance, middle);
});

it("a failed write restores the last successful pair and the same choice can be retried", async () => {
  const store = appearanceChanges("retry", original);
  const writes = recordWrites();
  const failure = new Error("save failed");
  const failures: unknown[] = [];
  store.choose(first, writes.apply);
  store.choose(latest, writes.apply, cause => { failures.push(cause); });
  writes.calls[0].resolve();
  await setImmediate();
  writes.calls[1].reject(failure);
  await setImmediate();
  assert.deepEqual(store.read(), { appearance: first, error: failure });
  assert.deepEqual(failures, [failure]);

  store.choose(latest, writes.apply);
  assert.deepEqual(writes.calls.map(call => call.value), [first, latest, latest]);
  writes.calls[2].resolve();
  await setImmediate();
  assert.deepEqual(store.read(), { appearance: latest, error: null });
});

it("a held write for one target does not block or repaint a different target", async () => {
  const left = appearanceChanges("independent-left", original);
  const right = appearanceChanges("independent-right", original);
  const leftWrites = recordWrites();
  const rightWrites = recordWrites();
  left.choose(first, leftWrites.apply);
  right.choose(latest, rightWrites.apply);
  assert.deepEqual(rightWrites.calls.map(call => call.value), [latest]);
  rightWrites.calls[0].resolve();
  leftWrites.calls[0].reject(new Error("left failed"));
  await setImmediate();
  assert.deepEqual(left.read().appearance, original);
  assert.deepEqual(right.read(), { appearance: latest, error: null });
});
