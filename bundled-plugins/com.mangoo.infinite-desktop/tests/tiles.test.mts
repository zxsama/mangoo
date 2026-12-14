import assert from "node:assert/strict";
import test from "node:test";
import { createTargetIcons } from "../src/desktop/target-icons.ts";
import { moveTile } from "../src/web/tileOrder.ts";
import type { Card } from "../src/web/layout.ts";

const registered = { id: "one", path: "D:\\Editor.exe", kind: "application", fingerprint: "original" };

test("target art uses registered IDs, shares in-flight requests and ignores stale targets", async () => {
  const paths: string[] = [], icons: string[] = [];
  const art = createTargetIcons([registered], async path => {
    paths.push(path);
    if (path.endsWith("offline")) throw new Error("offline");
    return path.endsWith("replaced") ? "new" : "original";
  }, async target => { icons.push(target.path); return "png"; });
  assert.equal(await art.get("D:\\Unexpected.exe"), null);
  assert.equal(await art.get({ id: "one", path: registered.path }), null);
  assert.deepEqual(paths, []);
  assert.deepEqual(await Promise.all([art.get("one"), art.get("one")]), ["png", "png"]);
  assert.equal(await art.get("one"), "png");
  assert.deepEqual(paths, [registered.path]);
  for (const [id, path] of [["stale", "D:\\replaced"], ["missing", "D:\\offline"], ["share", "\\\\share\\remote"]]) {
    art.add({ ...registered, id, path });
    assert.equal(await art.get(id), null);
  }
  assert.deepEqual(paths, [registered.path, "D:\\replaced", "D:\\offline"]);
  assert.deepEqual(icons, [registered.path]);
  art.add({ ...registered, id: "link", path: "D:\\Tools.lnk", kind: "shortcut" });
  assert.equal(await art.get("link"), "png");
  assert.equal(icons.at(-1), "D:\\Tools.lnk");
});

test("failed icon reads have a short negative cache and cannot affect another session", async () => {
  let loads = 0;
  const session = () => createTargetIcons([registered], async () => "original", async () => {
    if (++loads === 1) throw Error("unavailable");
    return "png";
  });
  const first = session();
  assert.equal(await first.get("one"), null);
  assert.equal(await first.get("one"), null);
  assert.equal(await session().get("one"), "png");
  assert.equal(loads, 2);
});

const launcher = (id: string, ...tiles: string[]): Card => ({
  kind: "launcher", name: id, id, x: 0, y: 0, width: 300, height: 200, pinned: false,
  tiles: tiles.map(id => ({ id, name: id, color: null, icon: null, cardId: "editor" }))
});
const ids = (cards: Card[]) => cards.map(c => c.tiles!.map(t => t.id));

test("tile moves preserve identity, support end drops and transfer in one reversible edit", () => {
  const cards = [launcher("A", "a", "b", "c"), launcher("B", "d")];
  const sorted = moveTile(cards, "A", "a", "A");
  assert.deepEqual(ids(sorted), [["b", "c", "a"], ["d"]]);
  const moved = moveTile(sorted, "A", "c", "B", "d");
  assert.deepEqual(ids(moved), [["b", "a"], ["c", "d"]]);
  assert.equal(moved[1].tiles![0], cards[0].tiles![2]);
  assert.deepEqual(ids(cards), [["a", "b", "c"], ["d"]]);
  assert.equal(moveTile(cards, "A", "c", "A"), cards);
  assert.equal(moveTile(cards, "A", "a", "B", "gone"), cards);
});

test("locked or duplicate destinations cannot lose or duplicate tiles", () => {
  const cards = [launcher("A", "a"), { ...launcher("B", "b"), pinned: true }, launcher("C", "a")];
  assert.equal(moveTile(cards, "A", "a", "B"), cards);
  assert.equal(moveTile(cards, "B", "b", "A"), cards);
  assert.equal(moveTile(cards, "A", "a", "C"), cards);
});
