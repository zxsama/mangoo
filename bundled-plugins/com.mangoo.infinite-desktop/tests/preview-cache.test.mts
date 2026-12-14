import assert from "node:assert/strict";
import test from "node:test";
import { PreviewCache } from "../src/desktop/preview-cache.ts";

test("handoff keeps only the four most recent window images and never renews their expiry", () => {
  const cache = new PreviewCache();
  try {
    const started = performance.now() - 3200;
    for (let i = 0; i < 24; i++) cache.keep(String(i), "frame-" + i, started);
    for (let i = 0; i < 20; i++) assert.equal(cache.read(String(i)), null);
    const frame = cache.read("20");
    assert.ok(frame && "dataUrl" in frame);
    assert.equal(frame.dataUrl, "frame-20");
    assert.ok(frame.expiresAt <= Date.now() + 1801);
    assert.deepEqual(cache.read("20", frame.frameId), { retain: true });
    assert.equal(cache.read("20")?.dataUrl, "frame-20", "a remounted or newly visible card can still receive the permitted frame");
    cache.keep("21", "stale", performance.now() - 5001);
    assert.equal(cache.read("21"), null);
    cache.clear();
    assert.equal(cache.read("22"), null);
  } finally { cache.clear(); }
});
