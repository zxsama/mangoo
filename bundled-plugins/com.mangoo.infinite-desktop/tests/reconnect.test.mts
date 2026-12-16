import test from "node:test";
import assert from "node:assert/strict";
import { makeCard } from "../src/web/layout.ts";
import { launchKey, reconnectSlots, savedWindowMatches, WindowLaunchQueue } from "../src/web/reconnect.ts";
import type { WindowChoice } from "../src/web/bridge.ts";

const card = (id: string, name: string, instanceKey?: string) => ({
  ...makeCard("window", name, { x: 1040, y: 180 }), id, app: "msedge", instanceKey
});
const choice = (id: string, title: string, instanceKey?: string): WindowChoice => ({ id, app: "msedge.exe", title, instanceKey });

test("separate slots queue for the same target and an unrelated launch can finish first", async () => {
  const queue = new WindowLaunchQueue();
  assert.notEqual(launchKey("engine", "left"), launchKey("engine", "right"));
  const order: string[] = [];
  let finish!: () => void;
  const first = queue.run("engine", async () => {
    order.push("first");
    await new Promise<void>(resolve => { finish = resolve; });
    throw new Error("first unavailable");
  });
  const second = queue.run("engine", async () => { order.push("second"); return "new instance"; });
  await queue.run("docs", async () => { order.push("docs"); });
  assert.deepEqual(order, ["first", "docs"]);
  finish();
  await assert.rejects(first, /first unavailable/);
  assert.equal(await second, "new instance");
  assert.deepEqual(order, ["first", "docs", "second"]);
});

test("only unique, idle, previously collected windows rejoin automatically", () => {
  const key = "a".repeat(64);
  const first = card("first", "评审", key);
  const other = card("other", "评审", "b".repeat(64));
  const returned = { ...other, autoReconnect: false };
  assert.deepEqual([...reconnectSlots([first, returned, card("legacy", "评审")], new Map()).values()], [first]);
  assert.equal(reconnectSlots([first, { ...other, instanceKey: key }], new Map()).size, 0);
  assert.equal(reconnectSlots([first], new Map([[other.id, choice("id", "评审", key)]])).size, 0);
  assert.equal(reconnectSlots([first], new Map([[first.id, choice("id", "文档")]])).size, 0);
});

test("restore two same-caption windows in reverse picker order, even after a tab changes title", () => {
  const left = card("left", "测试资料", "left-instance"), right = card("right", "项目排期", "right-instance");
  const hits = savedWindowMatches([choice("b", "看板", right.instanceKey), choice("a", "评审", left.instanceKey)], [left, right]);
  assert.equal(hits.get("a"), left);
  assert.equal(hits.get("b"), right);
});
test("only unambiguous older labels are reused when no instance reference is available", () => {
  const old = card("left", "项目");
  assert.equal(savedWindowMatches([choice("a", "项目")], [old]).get("a"), old);
  assert.equal(savedWindowMatches([choice("a", "项目"), choice("b", "项目")], [old]).size, 0);
  assert.equal(savedWindowMatches([choice("a", "项目")], [old, card("right", "项目")]).size, 0);
  assert.equal(savedWindowMatches([choice("a", "项目", "new")], [card("left", "项目", "old")]).size, 0);
});
test("another Explorer on the same folder cannot occupy a saved instance's card", () => {
  const target = { kind: "folder" as const, id: "art-drop", label: "UI" };
  const saved = { ...card("saved", "美术交付区", "original"), target };
  const other = { ...choice("another", "UI", "different"), target };
  assert.equal(savedWindowMatches([other], [saved]).size, 0);
  assert.equal(savedWindowMatches([other], [{ ...saved, instanceKey: undefined }]).get(other.id)?.id, saved.id);
});
