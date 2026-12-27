import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, it } from "node:test";

import type { MediaRecord } from "@mangoo/core-client";

register("./resolve-source-imports.mjs", import.meta.url);
(globalThis as typeof globalThis & { window: Record<string, unknown> }).window = {
  mangooDesktop: { coreUrl: "http://127.0.0.1:47321/api" }
};

const {
  adoptThumbnailObjectUrl,
  captureOriginalFallbackObjectUrlToken,
  configureSessionOnlyThumbnails,
  createOriginalFallbackObjectUrl,
  gridOriginalLoad,
  inFlightOriginalPreviewRequests,
  invalidateFailedThumbnailState,
  originalPreviewBlobCache,
  mediaContentSignature,
  mediaFileContentSignature,
  mediaThumbnailContentSignature,
  mediaPreviewContentSignature,
  requestThumbnailBlob,
  requestThumbnailState,
  readCachedThumbnailStates,
  readCachedOriginalFallbackObjectUrl,
  readCachedOriginalPreviewBlob,
  readCachedThumbnailObjectUrl,
  readDecodedImageDimensions,
  recordDecodedImageDimensions,
  registerMediaCacheResetListener,
  subscribeThumbnailMisses,
  rememberThumbnailObjectUrl,
  requestOriginalPreviewBlob,
  resetMediaCachesForLibrarySwitch,
  thumbnailObjectUrlCacheKey
} = await import("../../src/core/mediaResources.ts");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function media(id: number): MediaRecord {
  return {
    id,
    rootId: 1,
    folderId: 2,
    name: "same-id.jpg",
    ext: "jpg",
    size: 8,
    mtime: 100,
    kind: "image",
    width: 100,
    height: 100
  };
}

const thumbnail = (fileId: number, state = "ready") => ({
  fileId, target: "grid_320", state, updatedAt: 11, shortSidePx: 320,
  outputFormat: "image/webp", width: 320, height: 400, byteSize: 100, servedBy: "db_blob",
  asset: { width: 320, height: 400, byteSize: 100 }, error: null
});

describe("viewport thumbnail state loading", () => {
  it("keeps session-only results in the versioned URL cache and restores persistent requests on mode change", async () => {
    const originalFetch = globalThis.fetch;
    const calls: URL[] = [];
    const image = { ...media(42), contentVersion: "a".repeat(64) };
    globalThis.fetch = (async (input: Request | string | URL) => {
      const url = new URL(input instanceof Request ? input.url : input);
      calls.push(url);
      if (url.pathname.endsWith("/thumbnail")) return Response.json(thumbnail(image.id));
      assert.equal(url.pathname, "/api/media/42/thumbnail/blob");
      assert.equal(url.searchParams.get("sessionOnly"), "true");
      return new Response("webp", { headers: { "content-type": "image/webp" } });
    }) as typeof fetch;
    try {
      resetMediaCachesForLibrarySwitch();
      configureSessionOnlyThumbnails(true);
      const [visible, ahead] = await Promise.all([
        requestThumbnailState(image, "visible"), requestThumbnailState(image, "ahead")
      ]);
      assert.equal(visible, ahead);
      assert.equal(visible.state, "ready");
      const key = thumbnailObjectUrlCacheKey(image.id, mediaFileContentSignature(image), null);
      assert.ok(readCachedThumbnailObjectUrl(key));
      assert.equal(await requestThumbnailState(image), visible);
      assert.equal(calls.length, 1);
      const replacement = { ...image, contentVersion: "b".repeat(64) };
      assert.equal(readCachedThumbnailStates([replacement])[image.id], undefined);
      await requestThumbnailState(replacement, "visible");
      assert.deepEqual(calls.map((url) => url.searchParams.get("v")), [image.contentVersion, replacement.contentVersion]);
      configureSessionOnlyThumbnails(false);
      assert.equal(readCachedThumbnailStates([replacement])[image.id], undefined);
      assert.equal((await requestThumbnailState(replacement, "visible")).servedBy, "db_blob");
      assert.equal(calls.at(-1)?.pathname, "/api/media/42/thumbnail");
    } finally {
      globalThis.fetch = originalFetch;
      configureSessionOnlyThumbnails(false);
      resetMediaCachesForLibrarySwitch();
    }
  });

  it("avoids a second large read for passive tiles while keeping direct, cached and small previews", () => {
    const large = { ...media(51), size: 1024 * 1024 };
    assert.equal(gridOriginalLoad(large, "resource", false), "none");
    assert.equal(gridOriginalLoad(large, "interactive", false), "immediate");
    assert.equal(gridOriginalLoad(large, "resource", true), "immediate");
    assert.equal(gridOriginalLoad(media(52), "resource", false), "delayed");
    originalPreviewBlobCache.set(large.id, {
      mediaSignature: mediaPreviewContentSignature(large),
      blob: new Blob(["test"]), byteSize: 4
    });
    try {
      assert.equal(gridOriginalLoad(large, "resource", false), "immediate");
      assert.equal(gridOriginalLoad({ ...large, mtime: 200 }, "resource", false), "none");
    } finally {
      originalPreviewBlobCache.delete(large.id);
    }
  });

  it("abandons a session decode only after the last consumer and never queues a repair for a stale version", async () => {
    const originalFetch = globalThis.fetch;
    const started = deferred<AbortSignal>();
    const record = { ...media(63), contentVersion: "c".repeat(64) };
    const repairs: number[] = [];
    const unsubscribe = subscribeThumbnailMisses((id) => repairs.push(id));
    let calls = 0;
    globalThis.fetch = (async (_input: Request | string | URL, init?: RequestInit) => {
      if (++calls > 1) return Response.json({ error: "stale" }, { status: 404 });
      const signal = init!.signal!;
      started.resolve(signal);
      return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }) as typeof fetch;
    try {
      resetMediaCachesForLibrarySwitch();
      configureSessionOnlyThumbnails(true);
      const a = new AbortController();
      const b = new AbortController();
      const first = assert.rejects(requestThumbnailState(record, "visible", a), { name: "AbortError" });
      const second = assert.rejects(requestThumbnailState(record, "ahead", b), { name: "AbortError" });
      const signal = await started.promise;
      a.abort();
      await first;
      assert.equal(signal.aborted, false);
      b.abort();
      await second;
      assert.equal(signal.aborted, true);
      await assert.rejects(requestThumbnailState(record, "visible"), { status: 404 });
      assert.deepEqual(repairs, []);
      assert.equal(readCachedThumbnailStates([record])[63], undefined);
    } finally {
      unsubscribe();
      globalThis.fetch = originalFetch;
      configureSessionOnlyThumbnails(false);
      resetMediaCachesForLibrarySwitch();
    }
  });

  it("groups by priority and content, bounds batches and isolates missing rows", async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<[string | null, number[]]> = [];
    globalThis.fetch = (async (input: Request | string | URL) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const list = url.searchParams.get("fileIds");
      const ids = list ? list.split(",").map(Number) : [Number(url.pathname.split("/").at(-2))];
      const priority = url.searchParams.get("priority");
      assert.equal(url.searchParams.get("waitMs"), priority === "visible" && list ? "200" : null);
      calls.push([priority, ids]);
      const items = ids.filter((id) => id !== 3).map((id) => thumbnail(id)).reverse();
      return Response.json(list ? { items } : items[0]);
    }) as typeof fetch;
    try {
      resetMediaCachesForLibrarySwitch();
      const visible = Array.from({ length: 66 }, (_, i) => requestThumbnailState(media(i + 1), "visible"));
      const same = requestThumbnailState(media(1), "ahead");
      const ahead = [67, 68].map((id) => requestThumbnailState(media(id), "ahead"));
      const selected = requestThumbnailState(media(69), "selected");
      const results = await Promise.allSettled(visible);
      assert.equal(results[2].status, "rejected");
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 65);
      assert.equal((await same).fileId, 1);
      assert.deepEqual((await Promise.all(ahead)).map((r) => r.fileId), [67, 68]);
      assert.equal((await selected).fileId, 69);
      assert.deepEqual(calls.map(([priority, ids]) => [priority, ids.length]), [
        ["selected", 1], ["visible", 64], ["visible", 2], ["ahead", 2]
      ]);
      assert.equal(readCachedThumbnailStates([media(3)])[3], undefined);
      assert.equal((await requestThumbnailState(media(12), "visible")).fileId, 12);
      assert.equal(calls.length, 4);
    } finally {
      resetMediaCachesForLibrarySwitch();
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps the replacement state when an older file request finishes last", async () => {
    const originalFetch = globalThis.fetch;
    const first = deferred<Response>();
    let calls = 0;
    globalThis.fetch = (async () => ++calls === 1
      ? first.promise
      : Response.json(thumbnail(7, "queued"))) as typeof fetch;
    try {
      resetMediaCachesForLibrarySwitch();
      const oldFile = { ...media(7), contentVersion: "old" };
      const newFile = { ...oldFile, contentVersion: "new" };
      const old = requestThumbnailState(oldFile, "visible");
      const next = await requestThumbnailState(newFile, "visible");
      first.resolve(Response.json(thumbnail(7)));
      await assert.rejects(old, { name: "AbortError" });
      assert.equal(readCachedThumbnailStates([oldFile])[7], undefined);
      assert.equal(readCachedThumbnailStates([newFile])[7], next);
    } finally {
      resetMediaCachesForLibrarySwitch();
      globalThis.fetch = originalFetch;
    }
  });

  it("rechecks a failed file after retry without invalidating another version", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => Response.json(thumbnail(7, ++calls === 1 ? "failed" : "queued"))) as typeof fetch;
    try {
      resetMediaCachesForLibrarySwitch();
      const record = { ...media(7), contentVersion: "current" };
      const failed = await requestThumbnailState(record, "visible");
      assert.equal(failed.state, "failed");
      invalidateFailedThumbnailState({ ...record, contentVersion: "previous" });
      assert.equal(await requestThumbnailState(record, "visible"), failed);
      invalidateFailedThumbnailState(record);
      const retried = await requestThumbnailState(record, "visible");
      assert.equal(retried.state, "queued");
      invalidateFailedThumbnailState(record);
      assert.equal(readCachedThumbnailStates([record])[7], retried);
      assert.equal(calls, 2);
    } finally {
      resetMediaCachesForLibrarySwitch();
      globalThis.fetch = originalFetch;
    }
  });

  it("drops departing files before dispatch and keeps a shared tile alive", async () => {
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async (input: Request | string | URL) => {
      requests.push(new URL(input instanceof Request ? input.url : input).pathname);
      return Response.json(thumbnail(2));
    }) as typeof fetch;
    try {
      resetMediaCachesForLibrarySwitch();
      const left = new AbortController();
      const first = requestThumbnailState(media(1), "visible", { signal: left.signal });
      const second = requestThumbnailState(media(2), "visible", { signal: left.signal });
      const shared = requestThumbnailState(media(2), "selected");
      const abandoned = requestThumbnailState(media(3), "ahead", { signal: left.signal });
      left.abort();
      await Promise.all([first, second, abandoned].map((p) => assert.rejects(p, { name: "AbortError" })));
      assert.equal((await shared).fileId, 2);
      assert.deepEqual(requests, ["/api/media/2/thumbnail"]);
    } finally {
      resetMediaCachesForLibrarySwitch();
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps a partial batch alive and discards late results after a library switch", async () => {
    const originalFetch = globalThis.fetch;
    const first = deferred<Response>();
    const signals: AbortSignal[] = [];
    globalThis.fetch = (async (_input: Request | string | URL, init?: RequestInit) => {
      assert.ok(init?.signal);
      signals.push(init.signal);
      return signals.length === 1 ? first.promise : Response.json(thumbnail(1, "queued"));
    }) as typeof fetch;
    try {
      resetMediaCachesForLibrarySwitch();
      const one = new AbortController();
      const a = requestThumbnailState(media(1), "visible", { signal: one.signal });
      const b = requestThumbnailState(media(2), "visible");
      const result = Promise.allSettled([a, b]);
      await new Promise((resolve) => setImmediate(resolve));
      one.abort();
      assert.equal(signals[0].aborted, false);
      resetMediaCachesForLibrarySwitch();
      assert.equal(signals[0].aborted, true);
      await requestThumbnailState(media(1), "visible");
      first.resolve(Response.json({ items: [thumbnail(1), thumbnail(2)] }));
      assert.deepEqual((await result).map((r) => r.status === "rejected" && r.reason.name), ["AbortError", "AbortError"]);
      const cached = readCachedThumbnailStates([media(1), media(2)]);
      assert.equal(cached[1].state, "queued");
      assert.equal(cached[2], undefined);
    } finally {
      resetMediaCachesForLibrarySwitch();
      globalThis.fetch = originalFetch;
    }
  });
});

describe("media resource library isolation", () => {
  it("refreshes custom covers separately from source bytes and ordinary previews", () => {
    const original = { ...media(8), ext: "gif", contentVersion: "source" };
    const covered = { ...original, customThumbnailVersion: "custom-a" };
    const replaced = { ...original, customThumbnailVersion: "custom-b" };
    assert.equal(mediaFileContentSignature(original), mediaFileContentSignature(covered));
    assert.equal(mediaPreviewContentSignature(original), mediaPreviewContentSignature(covered));
    assert.deepEqual(captureOriginalFallbackObjectUrlToken(original), captureOriginalFallbackObjectUrlToken(replaced));
    assert.notEqual(mediaThumbnailContentSignature(original), mediaThumbnailContentSignature(covered));
    assert.notEqual(mediaThumbnailContentSignature(covered), mediaThumbnailContentSignature(replaced));
    assert.notEqual(mediaContentSignature(covered), mediaContentSignature(replaced));
    assert.equal(mediaThumbnailContentSignature(covered), mediaThumbnailContentSignature({ ...covered, thumbnailState: "ready" }));
    assert.notEqual(mediaPreviewContentSignature({ ...original, kind: null }), mediaPreviewContentSignature({ ...covered, kind: null }));
  });

  it("isolates same-size replacements across thumbnail, preview and immutable HTTP caches", async () => {
    const before = { ...media(7), contentVersion: "a" };
    const after = { ...before, contentVersion: "b" };
    assert.notEqual(mediaContentSignature(before), mediaContentSignature(after));
    assert.notEqual(mediaFileContentSignature(before), mediaFileContentSignature(after));
    assert.notEqual(mediaPreviewContentSignature(before), mediaPreviewContentSignature(after));
    assert.notEqual(captureOriginalFallbackObjectUrlToken(before).cacheKey, captureOriginalFallbackObjectUrlToken(after).cacheKey);
    const originalFetch = globalThis.fetch;
    const versions: (string | null)[] = [];
    globalThis.fetch = (async (input: Request | string | URL) => {
      const version = new URL(input instanceof Request ? input.url : input).searchParams.get("v");
      versions.push(version);
      return new Response(version, { status: 200, headers: { "content-type": "image/webp" } });
    }) as typeof fetch;
    try {
      resetMediaCachesForLibrarySwitch();
      const results = await Promise.all([
        requestThumbnailBlob(7, 100, { contentVersion: before.contentVersion }),
        requestThumbnailBlob(7, null, { contentVersion: before.contentVersion, resourcePriority: "ahead" }),
        requestThumbnailBlob(7, 100, { contentVersion: after.contentVersion })
      ]);
      assert.deepEqual(await Promise.all(results.map((blob) => blob.text())), ["a", "a", "b"]);
      assert.deepEqual(versions.sort(), ["a", "b"]);
      const legacy = await Promise.all([
        requestThumbnailBlob(7, 101),
        requestThumbnailBlob(7, 102)
      ]);
      assert.deepEqual(await Promise.all(legacy.map((blob) => blob.text())), ["101", "102"]);
    } finally {
      resetMediaCachesForLibrarySwitch();
      globalThis.fetch = originalFetch;
    }
  });

  it("reads versioned blobs in visible-first groups and reports only missing file IDs", async () => {
    const originalFetch = globalThis.fetch;
    const calls: number[][] = [];
    const misses: number[] = [];
    const remove = subscribeThumbnailMisses((id) => misses.push(id));
    const contentVersion = "a".repeat(64);
    globalThis.fetch = (async (input: Request | string | URL) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const ids = url.searchParams.get("fileIds")!.split(",").map(Number);
      calls.push(ids);
      assert.deepEqual(url.searchParams.get("versions")!.split(","), ids.map(() => contentVersion));
      const parts = new FormData();
      for (const id of ids) {
        if (id !== 9) parts.append(String(id), new Blob([String(id)], { type: "image/webp" }), "tile.webp");
      }
      return new Response(parts);
    }) as typeof fetch;
    try {
      resetMediaCachesForLibrarySwitch();
      const ahead = [13, 14].map((id) => requestThumbnailBlob(id, null, { resourcePriority: "ahead", contentVersion }));
      const visible = Array.from({ length: 12 }, (_, index) => requestThumbnailBlob(index + 1, null, { contentVersion }));
      const same = requestThumbnailBlob(1, null, { contentVersion });
      const result = await Promise.allSettled(visible);
      assert.equal(await (await same).text(), "1");
      assert.deepEqual(await Promise.all((await Promise.all(ahead)).map((item) => item.text())), ["13", "14"]);
      assert.equal(result[8].status, "rejected");
      assert.equal(result.filter((v) => v.status === "fulfilled").length, 11);
      assert.deepEqual(misses, [9]);
      assert.deepEqual(calls, [Array.from({ length: 12 }, (_, i) => i + 1), [13, 14]]);
    } finally {
      remove();
      resetMediaCachesForLibrarySwitch();
      globalThis.fetch = originalFetch;
    }
  });

  it("leaves grouped bytes available to another consumer and aborts the group across libraries", async () => {
    const originalFetch = globalThis.fetch;
    const requested = deferred<AbortSignal>();
    const contentVersion = "b".repeat(64);
    globalThis.fetch = (async (_input: Request | string | URL, init?: RequestInit) => {
      const transport = init!.signal!;
      requested.resolve(transport);
      return new Promise<Response>((_, reject) => {
        transport.addEventListener("abort", () => reject(transport.reason), { once: true });
      });
    }) as typeof fetch;
    try {
      resetMediaCachesForLibrarySwitch();
      const controller = new AbortController();
      const leaving = assert.rejects(
        requestThumbnailBlob(101, null, { contentVersion, signal: controller.signal }), { name: "AbortError" }
      );
      const remaining = [101, 102].map((id) =>
        assert.rejects(requestThumbnailBlob(id, null, { contentVersion }), { name: "AbortError" })
      );
      const signal = await requested.promise;
      controller.abort();
      await leaving;
      assert.equal(signal.aborted, false);
      resetMediaCachesForLibrarySwitch();
      await Promise.all(remaining);
      assert.equal(signal.aborted, true);
    } finally {
      resetMediaCachesForLibrarySwitch();
      globalThis.fetch = originalFetch;
    }
  });

  it("signals a shared missing blob once and ignores other errors and retired libraries", async () => {
    const originalFetch = globalThis.fetch;
    const pending = deferred<Response>();
    let calls = 0;
    const misses: Array<[number, string | undefined]> = [];
    const remove = subscribeThumbnailMisses((id, version) => misses.push([id, version]));
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 3) return pending.promise;
      return Response.json({ error: "failure" }, { status: calls === 2 ? 503 : 404 });
    }) as typeof fetch;
    try {
      resetMediaCachesForLibrarySwitch();
      await Promise.all([1, 2].map(() => assert.rejects(
        requestThumbnailBlob(7, null, { contentVersion: "a" }),
        { status: 404 }
      )));
      await assert.rejects(requestThumbnailBlob(8), { status: 503 });
      const stale = requestThumbnailBlob(9, null, { contentVersion: "b" });
      const result = assert.rejects(stale);
      await new Promise((resolve) => setImmediate(resolve));
      resetMediaCachesForLibrarySwitch();
      pending.resolve(Response.json({}, { status: 404 }));
      await result;
      remove();
      await assert.rejects(requestThumbnailBlob(10), { status: 404 });
      assert.equal(calls, 4);
      assert.deepEqual(misses, [[7, "a"]]);
    } finally {
      remove();
      resetMediaCachesForLibrarySwitch();
      globalThis.fetch = originalFetch;
    }
  });

  it("consumes a late stale thumbnail URL exactly once without publishing it", () => {
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const revoked: string[] = [];
    URL.revokeObjectURL = ((objectUrl: string) => {
      revoked.push(objectUrl);
    }) as typeof URL.revokeObjectURL;

    try {
      resetMediaCachesForLibrarySwitch();
      const oldKey = thumbnailObjectUrlCacheKey(7, "7:100:8", null);

      resetMediaCachesForLibrarySwitch();
      const displayedLateUrl = adoptThumbnailObjectUrl(oldKey, "blob:late-old", 10);
      assert.equal(displayedLateUrl, null, "a stale candidate must never become the image src");
      assert.deepEqual(revoked, ["blob:late-old"]);

      const newKey = thumbnailObjectUrlCacheKey(7, "7:100:8", null);
      const displayedNewUrl = adoptThumbnailObjectUrl(newKey, "blob:new", 10);
      assert.equal(displayedNewUrl, "blob:new");
      assert.equal(readCachedThumbnailObjectUrl(newKey), "blob:new");
      assert.deepEqual(revoked, ["blob:late-old"]);

      resetMediaCachesForLibrarySwitch();
      assert.deepEqual(
        revoked,
        ["blob:late-old", "blob:new"],
        "the consumed stale candidate and cached current URL must each be revoked once"
      );
    } finally {
      resetMediaCachesForLibrarySwitch();
      URL.revokeObjectURL = originalRevokeObjectUrl;
    }
  });

  it("revokes fallback object URLs and rejects a late same-signature old-library write", () => {
    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const revoked: string[] = [];
    let nextObjectUrl = 1;
    URL.createObjectURL = (() => `blob:media-${nextObjectUrl++}`) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((objectUrl: string) => {
      revoked.push(objectUrl);
    }) as typeof URL.revokeObjectURL;

    try {
      resetMediaCachesForLibrarySwitch();
      const oldToken = captureOriginalFallbackObjectUrlToken(media(7));
      const oldThumbnailKey = thumbnailObjectUrlCacheKey(7, "7:100:8", null);
      const oldObjectUrl = createOriginalFallbackObjectUrl(oldToken, new Blob(["old"]));
      assert.equal(oldObjectUrl, "blob:media-1");
      assert.equal(readCachedOriginalFallbackObjectUrl(oldToken), oldObjectUrl);

      resetMediaCachesForLibrarySwitch();
      assert.deepEqual(revoked, ["blob:media-1"], "switch teardown must synchronously revoke old URLs");

      const newToken = captureOriginalFallbackObjectUrlToken(media(7));
      assert.equal(readCachedOriginalFallbackObjectUrl(oldToken), null);
      assert.equal(readCachedOriginalFallbackObjectUrl(newToken), null);
      const newObjectUrl = createOriginalFallbackObjectUrl(newToken, new Blob(["new"]));
      assert.equal(newObjectUrl, "blob:media-2");

      const lateOldObjectUrl = createOriginalFallbackObjectUrl(oldToken, new Blob(["late-old"]));
      assert.equal(lateOldObjectUrl, null);
      assert.deepEqual(revoked, ["blob:media-1", "blob:media-3"]);
      assert.equal(readCachedOriginalFallbackObjectUrl(newToken), newObjectUrl);
      assert.equal(rememberThumbnailObjectUrl(oldThumbnailKey, "blob:late-thumbnail", 10), false);
      assert.equal(readCachedThumbnailObjectUrl(oldThumbnailKey), null);
    } finally {
      resetMediaCachesForLibrarySwitch();
      URL.createObjectURL = originalCreateObjectUrl;
      URL.revokeObjectURL = originalRevokeObjectUrl;
    }
  });

  it("aborts and rejects an old-library original that finishes after the new cache is populated", async () => {
    const originalFetch = globalThis.fetch;
    const oldResponse = deferred<Response>();
    const newResponse = deferred<Response>();
    const requestSignals: AbortSignal[] = [];
    let fetchCount = 0;
    globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
      fetchCount += 1;
      assert.ok(init?.signal);
      requestSignals.push(init.signal);
      return fetchCount === 1 ? oldResponse.promise : newResponse.promise;
    }) as typeof fetch;

    try {
      resetMediaCachesForLibrarySwitch();
      const oldRequest = requestOriginalPreviewBlob(media(7));
      const oldOutcome = oldRequest.then(
        () => ({ error: null }),
        (error: unknown) => ({ error })
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(fetchCount, 1);

      resetMediaCachesForLibrarySwitch();
      assert.equal(requestSignals[0]?.aborted, true, "switch teardown must abort the old request");
      const newRequest = requestOriginalPreviewBlob(media(7));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(fetchCount, 2);

      newResponse.resolve(new Response("new-byte", { status: 200 }));
      assert.equal(await (await newRequest).text(), "new-byte");

      oldResponse.resolve(new Response("old-byte", { status: 200 }));
      const oldResult = await oldOutcome;
      assert.equal((oldResult.error as Error | null)?.name, "AbortError");
      await Promise.resolve();

      const cached = await requestOriginalPreviewBlob(media(7));
      assert.equal(await cached.text(), "new-byte");
      assert.equal(fetchCount, 2, "the late old request must not evict the new cache entry");
      assert.equal(await originalPreviewBlobCache.get(7)?.blob.text(), "new-byte");
    } finally {
      resetMediaCachesForLibrarySwitch();
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps a shared original request alive after its only view consumer departs", async () => {
    const originalFetch = globalThis.fetch;
    const response = deferred<Response>();
    let requestSignal: AbortSignal | undefined;
    let fetchCount = 0;
    globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
      fetchCount += 1;
      requestSignal = init?.signal ?? undefined;
      return response.promise;
    }) as typeof fetch;

    try {
      resetMediaCachesForLibrarySwitch();
      const consumer = new AbortController();
      const request = requestOriginalPreviewBlob(media(8), { signal: consumer.signal });
      const outcome = request.then(
        () => ({ error: null }),
        (error: unknown) => ({ error })
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(fetchCount, 1);

      consumer.abort();
      assert.equal((await outcome).error instanceof Error, true);
      assert.equal(requestSignal?.aborted, false, "view cleanup must not abort the cacheable shared request");

      response.resolve(new Response("cached-after-departure", { status: 200 }));
      await new Promise((resolve) => setImmediate(resolve));
      const cached = await requestOriginalPreviewBlob(media(8));
      assert.equal(await cached.text(), "cached-after-departure");
      assert.equal(fetchCount, 1, "the completed shared request must satisfy the next consumer from cache");
    } finally {
      resetMediaCachesForLibrarySwitch();
      globalThis.fetch = originalFetch;
    }
  });

  it("bounds an abandoned shared original request and releases its scheduler slot", async (context) => {
    const originalFetch = globalThis.fetch;
    const consumerControllers = Array.from({ length: 3 }, () => new AbortController());
    const requestSignals: AbortSignal[] = [];
    let fetchCount = 0;
    context.mock.timers.enable({ apis: ["setTimeout"] });
    globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
      fetchCount += 1;
      assert.ok(init?.signal);
      requestSignals.push(init.signal);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init.signal?.addEventListener(
            "abort",
            () => controller.error(init.signal?.reason),
            { once: true }
          );
        }
      });
      return Promise.resolve(new Response(body, { status: 200 }));
    }) as typeof fetch;

    try {
      resetMediaCachesForLibrarySwitch();
      const callerOutcomes = consumerControllers.map((consumer, index) =>
        requestOriginalPreviewBlob(media(100 + index), { signal: consumer.signal }).then(
          () => ({ error: null }),
          (error: unknown) => ({ error })
        )
      );
      assert.equal(fetchCount, 2, "the third preview request must wait for an interactive slot");

      consumerControllers.forEach((consumer) => consumer.abort());
      const callerResults = await Promise.all(callerOutcomes);
      assert.equal(
        callerResults.every(({ error }) => (error as Error | null)?.name === "AbortError"),
        true,
        "every departed caller must settle immediately"
      );
      assert.equal(requestSignals.some((signal) => signal.aborted), false);

      context.mock.timers.tick(59_999);
      await Promise.resolve();
      assert.equal(requestSignals.some((signal) => signal.aborted), false);

      context.mock.timers.tick(1);
      for (let index = 0; index < 12; index += 1) await Promise.resolve();
      assert.equal(
        requestSignals.slice(0, 2).every((signal) => signal.aborted),
        true,
        "the production 60s ceiling must terminate every abandoned fetch"
      );
      assert.equal(fetchCount, 3, "a timed-out request must release the queued scheduler slot");

      context.mock.timers.tick(60_000);
      for (let index = 0; index < 12; index += 1) await Promise.resolve();
      assert.equal(inFlightOriginalPreviewRequests.size, 0, "timed-out cache entries must be removed");
    } finally {
      resetMediaCachesForLibrarySwitch();
      context.mock.timers.reset();
      globalThis.fetch = originalFetch;
    }
  });
});

describe("media cache reset listeners", () => {
  it("notifies registered listeners on a library switch", () => {
    let calls = 0;
    const unregister = registerMediaCacheResetListener(() => {
      calls += 1;
    });

    resetMediaCachesForLibrarySwitch();
    assert.equal(calls, 1);

    unregister();
    resetMediaCachesForLibrarySwitch();
    assert.equal(calls, 1, "an unregistered listener must not fire again");
  });

  it("keeps clearing caches even if a listener throws", () => {
    const unregister = registerMediaCacheResetListener(() => {
      throw new Error("listener exploded");
    });
    let secondRan = false;
    const unregisterSecond = registerMediaCacheResetListener(() => {
      secondRan = true;
    });

    resetMediaCachesForLibrarySwitch();

    assert.equal(secondRan, true, "one bad listener must not strand the rest");
    unregister();
    unregisterSecond();
  });
});

describe("empty media file resource guards", () => {
  it("skips grid fallback and rejects original preview requests for 0-byte files", async () => {
    const originalFetch = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches += 1;
      return new Response(new Uint8Array(), { status: 200, headers: { "content-type": "image/jpeg" } });
    }) as typeof fetch;
    try {
      resetMediaCachesForLibrarySwitch();
      const empty = { ...media(2798), name: "2798.jpg", size: 0 };
      assert.equal(gridOriginalLoad(empty, "interactive", true), "none");
      await assert.rejects(requestOriginalPreviewBlob(empty), /empty file/i);
      assert.equal(fetches, 0);

      const emptyResponseMedia = { ...media(2799), name: "2799.jpg", size: 512 };
      await assert.rejects(requestOriginalPreviewBlob(emptyResponseMedia), /empty file/i);
      assert.equal(originalPreviewBlobCache.has(emptyResponseMedia.id), false);
    } finally {
      resetMediaCachesForLibrarySwitch();
      globalThis.fetch = originalFetch;
    }
  });

  it("cancels opt-in abortWhenUnused hover fetches when lone consumer leaves without disrupting shared callers", async () => {
    const originalFetch = globalThis.fetch;
    const signals: AbortSignal[] = [];
    const responses = [deferred<Response>(), deferred<Response>(), deferred<Response>()];
    let index = 0;
    globalThis.fetch = ((_input: Request | string | URL, init?: RequestInit) => {
      const slot = index++;
      signals.push(init!.signal!);
      return responses[slot].promise;
    }) as typeof fetch;

    try {
      resetMediaCachesForLibrarySwitch();
      const contentVersion = "e".repeat(64);

      // Lone abortWhenUnused thumbnail request aborts immediately on leave.
      const hoverThumb = new AbortController();
      const thumbReq = requestThumbnailBlob(301, null, {
        contentVersion,
        requestPriority: "resource",
        resourcePriority: "visible",
        batch: false,
        abortWhenUnused: true,
        signal: hoverThumb.signal
      });
      await new Promise((resolve) => setImmediate(resolve));
      hoverThumb.abort();
      await assert.rejects(thumbReq, { name: "AbortError" });
      assert.equal(signals[0]?.aborted, true);

      // Lone abortWhenUnused original request aborts immediately on leave.
      const hoverOriginal = new AbortController();
      const originalReq = requestOriginalPreviewBlob(media(302), {
        requestPriority: "resource",
        resourcePriority: "visible",
        abortWhenUnused: true,
        signal: hoverOriginal.signal
      });
      await new Promise((resolve) => setImmediate(resolve));
      hoverOriginal.abort();
      await assert.rejects(originalReq, { name: "AbortError" });
      assert.equal(signals[1]?.aborted, true);

      // Shared with a durable caller: aborting the hover consumer keeps transport alive.
      const sharedHover = new AbortController();
      const sharedA = requestOriginalPreviewBlob(media(303), {
        requestPriority: "resource",
        resourcePriority: "visible",
        abortWhenUnused: true,
        signal: sharedHover.signal
      });
      const sharedB = requestOriginalPreviewBlob(media(303));
      await new Promise((resolve) => setImmediate(resolve));
      sharedHover.abort();
      await assert.rejects(sharedA, { name: "AbortError" });
      assert.equal(signals[2]?.aborted, false);
      responses[2].resolve(new Response("ok", { status: 200 }));
      assert.equal(await (await sharedB).text(), "ok");
      assert.equal(await readCachedOriginalPreviewBlob(media(303))?.text(), "ok");

      // Decoded image dimensions cache resets cleanly across library switches.
      recordDecodedImageDimensions("blob:thumb-1", 320, 200);
      assert.deepEqual(readDecodedImageDimensions("blob:thumb-1"), { width: 320, height: 200 });
      resetMediaCachesForLibrarySwitch();
      assert.equal(readDecodedImageDimensions("blob:thumb-1"), null);
    } finally {
      resetMediaCachesForLibrarySwitch();
      globalThis.fetch = originalFetch;
    }
  });
});
