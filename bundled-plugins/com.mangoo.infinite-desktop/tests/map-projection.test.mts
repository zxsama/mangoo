import assert from "node:assert/strict";
import test from "node:test";
import { mapDimensions, mapHit, mapProjection, mapSize, nearestCorner } from "../src/web/mapProjection.ts";

test("minimap centers wide and tall scenes and maps a clicked card back to world coordinates", () => {
  for (const bounds of [
    { x: -1000, y: -300, width: 9500, height: 800 },
    { x: 1300, y: -4600, width: 500, height: 12500 }
  ]) {
    const map = mapProjection(bounds);
    const area = map.position(bounds);
    assert.ok(Math.abs(area.left + area.width / 2 - mapSize.width / 2) < 1e-8);
    assert.ok(Math.abs(area.top + area.height / 2 - mapSize.height / 2) < 1e-8);
    assert.ok(Math.abs(area.width / area.height - bounds.width / bounds.height) < 1e-8);
    const card = { x: bounds.x + 50, y: bounds.y + 80, width: 400, height: 600 };
    const rect = map.position(card);
    const center = map.world(rect.left + rect.width / 2, rect.top + rect.height / 2);
    assert.ok(Math.abs(center.x - card.x - card.width / 2) < 1e-8);
    assert.ok(Math.abs(center.y - card.y - card.height / 2) < 1e-8);
  }
});

test("far away objects remain visible without changing the drag scale", () => {
  const map = mapProjection({ x: -1e8, y: 0, width: 2e8, height: 720 });
  const marker = map.position({ x: 0, y: 0, width: 200, height: 136 });
  assert.equal(marker.width, 2);
  assert.equal(marker.height, 2);
  const center = map.world(marker.left + 1, marker.top + 1);
  assert.ok(Math.abs(center.x - 100) < 1e-6 && Math.abs(center.y - 68) < 1e-6);
  assert.equal(map.world(100, 54).x - map.world(92, 54).x, 8 / map.scale);
});

test("panning past each map edge moves the reference continuously and reverses without drift", () => {
  for (const size of [mapSize, mapDimensions({ width: 600, height: 430 })]) {
    const card = { x: -360, y: 120, width: 1320, height: 790 };
    const start = mapProjection(card, size);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      let last = start.position(card);
      for (let i = 0; i <= 960; i++) {
        const distance = Math.min(i, 960 - i);
        const offset = { x: card.x + dx * distance, y: card.y + dy * distance };
        const extent = {
          x: Math.min(card.x, offset.x), y: Math.min(card.y, offset.y),
          width: card.width + Math.abs(offset.x - card.x), height: card.height + Math.abs(offset.y - card.y)
        };
        const map = mapProjection(extent, size, start);
        const area = map.position(extent), next = map.position(card);
        assert.ok(area.left >= 1.999 && area.top >= 1.999 &&
          area.left + area.width <= size.width - 1.999 && area.top + area.height <= size.height - 1.999);
        assert.ok(Math.max(Math.abs(next.left - last.left), Math.abs(next.top - last.top)) < .5,
          "one screen pixel should never recenter the entire minimap");
        if (distance <= 24) {
          assert.ok(Math.abs(next.left - start.position(card).left) < 1e-6);
          assert.ok(Math.abs(next.top - start.position(card).top) < 1e-6);
        }
        const world = map.world(next.left, next.top);
        assert.ok(Math.abs(world.x - card.x) < 1e-6 && Math.abs(world.y - card.y) < 1e-6);
        last = next;
      }
    }
  }
});

test("the viewport and the marker layer have identical coordinates on compact displays", () => {
  const size = mapDimensions({ width: 810, height: 520 });
  assert.ok(size.width < mapSize.width);
  const data = { x: -1200, y: 432, width: 2300, height: 4800 };
  const projection = mapProjection(data, size);
  const [x,y,w,h] = projection.viewBox.split(" ").map(Number);
  const rect = projection.position(data);
  assert.ok(Math.abs((data.x - x) / w * size.width - rect.left) < .001);
  assert.ok(Math.abs((data.y - y) / h * size.height - rect.top) < .001);
  assert.equal(nearestCorner({ x: 120, y: 72 }, size), "bottom-right");
  assert.equal(nearestCorner({ x: 6, y: 4 }, size), "top-left");
});

test("minimap jumps prioritize topmost hits and keep tiny distant targets selectable", () => {
  const objects = [
    { x: 0, y: 0, width: 800, height: 560 },
    { x: 300, y: 200, width: 700, height: 400 },
    { x: 8000, y: -300, width: 12, height: 15 }
  ];
  assert.equal(mapHit(objects, { x: 350, y: 250 }, .01), 1);
  assert.equal(mapHit(objects, { x: 350, y: 250 }, .1, new Map([[1, "icon"]])), 0,
    "a minimized window cannot intercept clicks beyond its icon");
  assert.equal(mapHit(objects, { x: 270, y: 230 }, .01), 0);
  assert.equal(mapHit(objects, { x: 8100, y: -313 }, .01), 2);
  assert.equal(mapHit(objects, { x: 8100, y: -313 }, .5), -1);
  assert.equal(mapHit(objects, { x: 3600, y: 250 }, .01), -1);
});
