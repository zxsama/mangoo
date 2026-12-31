import { strict as assert } from "node:assert";
import { afterEach, beforeEach, describe, test } from "node:test";

import { createCoreClient } from "../src/client.ts";
import type { FileOperationRecord, HostPluginProjection, LibraryPreflightRequest, LibraryPreflightResponse, LibrarySummary } from "../src/generated-contract.ts";

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  signal?: AbortSignal | null;
}

interface DeferredRecordedRequest extends RecordedRequest {
  settled: boolean;
  resolveJson: (responseBody: unknown, status?: number) => void;
  reject: (cause: unknown) => void;
}

interface HangingBodyRecordedRequest extends RecordedRequest {
  bodyAbortCount: number;
  bodyAbortReason: unknown;
}

const BASE_URL = "http://127.0.0.1:47321/api";
const CORE_RESOURCE_SLOT_COUNT = 4;

let originalFetch: typeof fetch;
let recorded: RecordedRequest[] = [];
let deferredFetchKeepAlive: ReturnType<typeof setInterval> | null = null;

function mockFetch(responseBody: unknown, status = 200, responseHeaders: Record<string, string> = {}) {
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const headers: Record<string, string> = {};
    const reqHeaders = new Headers(init?.headers);
    reqHeaders.forEach((value, key) => {
      headers[key] = value;
    });
    let body: string | null = null;
    if (init?.body) {
      body = init.body instanceof ArrayBuffer ? "" : String(init.body);
    }
    recorded.push({ url, method, headers, body, signal: init?.signal ?? null });
    return new Response(JSON.stringify(responseBody), {
      status,
      headers: { "content-type": "application/json", ...responseHeaders }
    });
  }) as typeof fetch;
}

function mockDeferredFetch() {
  const requests: DeferredRecordedRequest[] = [];
  deferredFetchKeepAlive = setInterval(() => undefined, 1000);
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const headers: Record<string, string> = {};
    const reqHeaders = new Headers(init?.headers);
    reqHeaders.forEach((value, key) => {
      headers[key] = value;
    });
    let body: string | null = null;
    if (init?.body) {
      body = init.body instanceof ArrayBuffer ? "" : String(init.body);
    }

    return new Promise<Response>((resolve, reject) => {
      const request: DeferredRecordedRequest = {
        url,
        method,
        headers,
        body,
        signal: init?.signal ?? null,
        settled: false,
        resolveJson: (responseBody: unknown, status = 200) => {
          if (request.settled) return;
          request.settled = true;
          resolve(
            new Response(JSON.stringify(responseBody), {
              status,
              headers: { "content-type": "application/json" }
            })
          );
        },
        reject: (cause: unknown) => {
          if (request.settled) return;
          request.settled = true;
          reject(cause);
        }
      };
      init?.signal?.addEventListener(
        "abort",
        () => request.reject(new DOMException("The operation was aborted.", "AbortError")),
        { once: true }
      );
      requests.push(request);
    });
  }) as typeof fetch;
  return requests;
}

function client() {
  return createCoreClient({ baseUrl: BASE_URL, sessionToken: "secret" });
}

async function waitForRequestCount(requests: DeferredRecordedRequest[], count: number) {
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    if (requests.length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${count} requests; saw ${requests.length}`);
}

// A fetch mock that models real Chromium/Electron behaviour where an aborted
// fetch can leave its promise PENDING (it neither resolves nor rejects). Used to
// prove the scheduler frees a request's slot on abort without depending on the
// fetch promise ever settling.
function mockHangOnAbortFetch() {
  const requests: DeferredRecordedRequest[] = [];
  deferredFetchKeepAlive = setInterval(() => undefined, 1000);
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return new Promise<Response>((resolve) => {
      const request: DeferredRecordedRequest = {
        url,
        method: init?.method ?? "GET",
        headers: {},
        body: null,
        signal: init?.signal ?? null,
        settled: false,
        resolveJson: (responseBody: unknown, status = 200) => {
          if (request.settled) return;
          request.settled = true;
          resolve(
            new Response(JSON.stringify(responseBody), {
              status,
              headers: { "content-type": "application/json" }
            })
          );
        },
        reject: () => undefined // deliberately never rejects on abort
      };
      requests.push(request);
      // Note: no "abort" listener — the promise stays pending forever on abort,
      // exactly the failure mode observed in the live renderer.
    });
  }) as typeof fetch;
  return requests;
}

function mockNeverEndingBodyFetch() {
  const requests: HangingBodyRecordedRequest[] = [];
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const signal = init?.signal ?? null;
    const request: HangingBodyRecordedRequest = {
      url,
      method: init?.method ?? "GET",
      headers: {},
      body: null,
      signal,
      bodyAbortCount: 0,
      bodyAbortReason: null
    };
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const abortBody = () => {
          request.bodyAbortCount += 1;
          request.bodyAbortReason = signal?.reason;
          controller.error(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
        };
        if (signal?.aborted) {
          abortBody();
        } else {
          signal?.addEventListener("abort", abortBody, { once: true });
        }
      }
    });
    requests.push(request);
    return new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }) as typeof fetch;
  return requests;
}

async function flushMicrotasks(iterations = 16): Promise<void> {
  for (let index = 0; index < iterations; index += 1) {
    await Promise.resolve();
  }
}

function requestPath(request: RecordedRequest) {
  return new URL(request.url).pathname;
}

function assertBoundedFetchSignal(
  actual: AbortSignal | null | undefined,
  caller: AbortSignal
): void {
  assert.ok(actual, "the fetch must receive a bounded signal");
  assert.notEqual(actual, caller, "the timeout wrapper must not reuse the caller signal");
  assert.equal(actual.aborted, false);
}

beforeEach(() => {
  recorded = [];
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  if (deferredFetchKeepAlive) {
    clearInterval(deferredFetchKeepAlive);
    deferredFetchKeepAlive = null;
  }
  globalThis.fetch = originalFetch;
});

describe("createCoreClient", () => {
  test("directory preferences preserve root identity, captured revisions and server ordering state", async () => {
    const sortState = { rootId: 9, folderId: null, explicitRule: { order: "name_desc", recursive: true }, effectiveOrder: "name_desc", source: { rootId: 9, folderId: null }, revision: "opaque-revision" };
    const saved = { state: sortState, invalidateDescendants: true };
    const api = createCoreClient({ baseUrl: BASE_URL, sessionToken: "fixture-session" });
    mockFetch(saved);
    assert.deepEqual(await api.updateRootSort(9, { order: "name_desc", recursive: true }, { contextRevision: 7 }), saved);
    assert.deepEqual(await api.updateFolderSort(42, { order: "name_asc", recursive: false }, { contextRevision: 7 }), saved);
    assert.deepEqual(await api.resetRootSort(9, { contextRevision: 7 }), saved);
    assert.deepEqual(await api.resetFolderSort(42, { contextRevision: 7 }), saved);
    assert.deepEqual(
      await api.reorderFolderChildren(
        42,
        { movedFolderId: 44, anchorFolderId: 43, placement: "before" },
        { contextRevision: 7 }
      ),
      saved
    );
    assert.deepEqual(recorded.slice(0, 5).map(r => [r.method, r.url.replace(BASE_URL, ""), r.headers["x-mangoo-context-revision"]]), [
      ["PATCH", "/roots/9/sort", "7"], ["PATCH", "/folders/42/sort", "7"],
      ["DELETE", "/roots/9/sort", "7"], ["DELETE", "/folders/42/sort", "7"],
      ["POST", "/folders/42/children/reorder", "7"]
    ]);
    assert.ok(recorded.every(r => r.headers["x-mangoo-session"] === "fixture-session"));
    mockFetch(sortState);
    assert.deepEqual(await api.getRootSort(9), sortState);
    assert.deepEqual(await api.getFolderSort(42), sortState);
    const page = { items: [], nextCursor: "opaque:cursor", totalCount: null, sortState };
    mockFetch(page);
    assert.deepEqual(await api.listFolderChildren(42, { cursor: "opaque:old", limit: 500 }), page);
    assert.match(recorded.at(-1)!.url, /cursor=opaque%3Aold/);
    const root = { id: 9, icon: "archive", color: "#abc", rootFolderId: null, reachable: false };
    mockFetch(root);
    assert.deepEqual(await api.updateRootAppearance(9, { icon: "archive", color: "#abc" }, { contextRevision: 7 }), root);
    assert.equal(recorded.at(-1)!.url, `${BASE_URL}/roots/9/appearance`);
    assert.equal(recorded.at(-1)!.headers["x-mangoo-context-revision"], "7");
  });
  test("web shortcuts use a folder ID and the captured Library revision", async () => {
    const saved = { fileId: 17, name: "参考资料.url" };
    const body = { name: "参考资料", address: "https://example.org/path?q=2" };
    mockFetch(saved, 201);
    const result = await client().createWebLink(42, body, { contextRevision: 7 });
    assert.deepEqual(result, saved);
    assert.equal(recorded[0].url, `${BASE_URL}/folders/42/web-links`);
    assert.equal(recorded[0].method, "POST");
    assert.equal(recorded[0].headers["x-mangoo-context-revision"], "7");
    assert.deepEqual(JSON.parse(recorded[0].body!), body);
  });
  test("folder appearance sends a complete pair with the captured context revision", async () => {
    const saved = { id: 42, rootId: 1, parentId: 2, name: "Folder", status: "active", hasChildren: false, mediaCount: 0, fileCount: 0, icon: "future-icon", color: "#abc" };
    mockFetch(saved, 200, { "x-mangoo-context-revision": "99" });
    const client = createCoreClient({ baseUrl: BASE_URL, sessionToken: "fixture-session" });
    const result = await client.updateFolderAppearance(42, { icon: "future-icon", color: "#abc" }, { contextRevision: 7 });
    assert.deepEqual(result, saved);
    assert.equal(recorded[0].url, `${BASE_URL}/folders/42/appearance`);
    assert.equal(recorded[0].method, "PATCH");
    assert.equal(recorded[0].headers["x-mangoo-context-revision"], "7");
    assert.equal(recorded[0].headers["x-mangoo-session"], "fixture-session");
    assert.deepEqual(JSON.parse(recorded[0].body!), { icon: "future-icon", color: "#abc" });
  });
  test("generic file presentation and unavailable thumbnail are preserved without retry", async () => {
    const file = { id: 7, rootId: 1, folderId: 2, name: "README", ext: "", size: 0, mtime: 3, kind: null, presentation: { previewKind: "static-thumbnail", thumbnail: "unavailable", generation: 2 } };
    const page = { items: [file], nextCursor: null, totalCount: 1 };
    mockFetch(page);
    assert.deepEqual(await client().listMedia({ kind: "other" }), page);
    assert.match(recorded[0].url, /kind=other/);
    const unavailable = { fileId: 7, target: "grid_320", state: "unavailable", shortSidePx: 320, outputFormat: "image/webp", width: null, height: null, byteSize: null, servedBy: null, asset: null, error: null, updatedAt: null };
    mockFetch(unavailable);
    assert.deepEqual(await client().getThumbnail(7), unavailable);
    assert.equal(recorded.length, 2);
  });
  test("plugin view document encodes identifiers and preserves verified response and error status", async () => {
    const document = { pluginId: "com.example.ui", lifecycleEpoch: 7, version: "1.0.0", viewId: "setup", title: "Setup", document: "<!doctype html><p>Example</p>" };
    mockFetch(document);
    const client = createCoreClient({ baseUrl: BASE_URL, sessionToken: "fixture" });
    assert.deepEqual(await client.getPluginViewDocument("com.example/ui", "view/id"), document);
    assert.equal(recorded[0].url, `${BASE_URL}/plugins/com.example%2Fui/views/view%2Fid`);
    assert.equal(recorded[0].headers["x-mangoo-session"], "fixture");
    mockFetch({ code: "plugin-ui-unavailable" }, 409);
    await assert.rejects(client.getPluginViewDocument("com.example.ui", "setup"), { status: 409, body: { code: "plugin-ui-unavailable" } });
  });

  test("client lifetime signal aborts active and queued plugin calls without affecting another client", async () => {
    const requests = mockDeferredFetch();
    const lifetime = new AbortController();
    const caller = new AbortController();
    const client = createCoreClient({ baseUrl: BASE_URL, signal: lifetime.signal });
    const pending = [client.getPluginViewDocument("com.example.ui", "setup", { signal: caller.signal }), client.beginPluginAuth("com.example.ui"),
      ...Array.from({ length: CORE_RESOURCE_SLOT_COUNT + 2 }, () => client.getPluginConfiguration("com.example.ui"))];
    assert.ok(requests.length < pending.length, "some calls must be queued before cancellation");
    const settled = Promise.allSettled(pending);
    lifetime.abort();
    assert.ok((await settled).every((result) => result.status === "rejected" && result.reason.name === "AbortError"));
    assert.ok(requests.every((request) => request.signal?.aborted));
    const before = requests.length;
    await assert.rejects(client.getPluginConfiguration("com.example.ui"), { name: "AbortError" });
    assert.equal(requests.length, before);
    const other = createCoreClient({ baseUrl: BASE_URL }).getPluginConfiguration("com.example.ui");
    requests.at(-1)!.resolveJson({ configured: false });
    await other;
  });

  test("per-call abort still cancels a client with a live lifetime signal", async () => {
    mockDeferredFetch();
    const lifetime = new AbortController();
    const caller = new AbortController();
    const client = createCoreClient({ baseUrl: BASE_URL, signal: lifetime.signal });
    const pending = client.getPluginViewDocument("com.example.ui", "setup", { signal: caller.signal });
    caller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(lifetime.signal.aborted, false);
  });

  test("plugin UI transport pins lifecycle headers for reads and self mutations", async () => {
    mockFetch({});
    const session = { pluginId: "com.example.ui", lifecycleEpoch: 7 };
    const client = createCoreClient({ baseUrl: BASE_URL, pluginUiSession: session });
    session.lifecycleEpoch = 9;
    await client.getPluginConfiguration("com.example.ui");
    await client.beginPluginAuth("com.example.ui");
    await client.commitPluginConfiguration("com.example.ui", { planUuid: "plan", expectedRevision: 1, confirmed: true });
    assert.equal(recorded.length, 3);
    assert.ok(recorded.every((r) => r.headers["x-mangoo-plugin-ui-id"] === "com.example.ui"
      && r.headers["x-mangoo-plugin-ui-epoch"] === "7"));
    assert.throws(() => createCoreClient({ baseUrl: BASE_URL, pluginUiSession: { pluginId: "../other", lifecycleEpoch: 1 } }), TypeError);
    assert.throws(() => createCoreClient({ baseUrl: BASE_URL, pluginUiSession: { pluginId: "com.example.ui", lifecycleEpoch: 0 } }), TypeError);
  });
  test("generic provider configuration and exact links preserve plugin identity and session", async () => {
    mockFetch({});
    const client = createCoreClient({ baseUrl: BASE_URL, sessionToken: "fixture-session" });
    const pluginId = "org.example.storage/second";
    await client.getPluginConfiguration(pluginId);
    await client.planPluginConfiguration(pluginId, { values: { workspace: "second", region: null }, expectedRevision: 7 });
    await client.commitPluginConfiguration(pluginId, { planUuid: "plan", expectedRevision: 7, confirmed: true });
    await client.resolvePluginExternalLink(pluginId, { kind: "authorization", id: "flow" });
    await client.resolvePluginExternalLink(pluginId, { kind: "help", id: "guide" });
    assert.deepEqual(recorded.map((r) => r.method), ["GET", "POST", "PUT", "POST", "POST"]);
    assert.ok(recorded.every((r) => r.url.startsWith(`${BASE_URL}/plugins/org.example.storage%2Fsecond/`)));
    assert.ok(recorded.every((r) => r.headers["x-mangoo-session"] === "fixture-session"));
    assert.deepEqual(JSON.parse(recorded[1]!.body!), { values: { workspace: "second", region: null }, expectedRevision: 7 });
    assert.deepEqual(JSON.parse(recorded[3]!.body!), { kind: "authorization", id: "flow" });
    assert.deepEqual(JSON.parse(recorded[4]!.body!), { kind: "help", id: "guide" });
  });
  test("session token is sent on every request", async () => {
    mockFetch({ items: [] });
    await client().listRoots();
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].headers["x-mangoo-session"], "secret");
  });

  test("listTasks forwards abort signal", async () => {
    mockFetch({ items: [] });
    const controller = new AbortController();
    await client().listTasks({ signal: controller.signal });
    assertBoundedFetchSignal(recorded[0].signal, controller.signal);
  });

  test("navigation requests preempt queued background resources across clients", async () => {
    const requests = mockDeferredFetch();
    const resourcesClient = createCoreClient({ baseUrl: BASE_URL, sessionToken: "secret" });
    const navigationClient = createCoreClient({ baseUrl: BASE_URL, sessionToken: "secret" });
    const blockers = Array.from({ length: CORE_RESOURCE_SLOT_COUNT }, (_value, index) =>
      resourcesClient.getThumbnailBlob(1000 + index, "grid_320", {
        requestPriority: "background"
      })
    );
    await waitForRequestCount(requests, CORE_RESOURCE_SLOT_COUNT);

    const queuedBackground = resourcesClient.getThumbnailBlob(2000, "grid_320", {
      requestPriority: "background"
    });
    const roots = navigationClient.listRoots();

    await waitForRequestCount(requests, CORE_RESOURCE_SLOT_COUNT + 1);
    assert.equal(requestPath(requests[CORE_RESOURCE_SLOT_COUNT]), "/api/roots");
    requests[0].resolveJson("thumbnail bytes");
    await waitForRequestCount(requests, CORE_RESOURCE_SLOT_COUNT + 2);
    assert.equal(
      requestPath(requests[CORE_RESOURCE_SLOT_COUNT + 1]),
      "/api/media/2000/thumbnail/blob"
    );

    for (const request of requests) {
      request.resolveJson({ items: [], nextCursor: null, totalCount: 0 });
    }
    await Promise.all([...blockers, queuedBackground, roots]);
  });

  test("navigation requests use reserved slots while resource requests are saturated", async () => {
    const requests = mockDeferredFetch();
    const resourcesClient = createCoreClient({ baseUrl: BASE_URL, sessionToken: "secret" });
    const navigationClient = createCoreClient({ baseUrl: BASE_URL, sessionToken: "secret" });
    const blockers = Array.from({ length: CORE_RESOURCE_SLOT_COUNT }, (_value, index) =>
      resourcesClient.getThumbnailBlob(4000 + index, "grid_320", {
        requestPriority: "resource"
      })
    );
    await waitForRequestCount(requests, CORE_RESOURCE_SLOT_COUNT);

    const roots = navigationClient.listRoots();

    await waitForRequestCount(requests, CORE_RESOURCE_SLOT_COUNT + 1);
    assert.equal(requestPath(requests[CORE_RESOURCE_SLOT_COUNT]), "/api/roots");

    for (const request of requests) {
      request.resolveJson(
        requestPath(request) === "/api/roots"
          ? { items: [], nextCursor: null, totalCount: 0 }
          : "thumbnail bytes"
      );
    }
    await Promise.all([...blockers, roots]);
  });

  test("thumbnail priority sync and folder scans use reserved interactive slots", async () => {
    const requests = mockDeferredFetch();
    const resourcesClient = createCoreClient({ baseUrl: BASE_URL, sessionToken: "secret" });
    const controlClient = createCoreClient({ baseUrl: BASE_URL, sessionToken: "secret" });
    const blockers = Array.from({ length: CORE_RESOURCE_SLOT_COUNT }, (_value, index) =>
      resourcesClient.getThumbnailBlob(5000 + index, "grid_320", {
        requestPriority: "resource"
      })
    );
    await waitForRequestCount(requests, CORE_RESOURCE_SLOT_COUNT);

    const scopeSync = controlClient.syncThumbnailPriorityScope({
      rootId: 1,
      selectedFileIds: [10],
      visibleFileIds: [11, 12],
      aheadFileIds: [13]
    });

    await waitForRequestCount(requests, CORE_RESOURCE_SLOT_COUNT + 1);
    assert.equal(requestPath(requests[CORE_RESOURCE_SLOT_COUNT]), "/api/tasks/thumbnail-priority-scope");

    const scan = controlClient.enqueueInteractiveFolderScan(42);
    await waitForRequestCount(requests, CORE_RESOURCE_SLOT_COUNT + 2);
    assert.equal(requestPath(requests[CORE_RESOURCE_SLOT_COUNT + 1]), "/api/tasks/interactive-folder-scan");

    for (const request of requests) {
      request.resolveJson(
        requestPath(request).startsWith("/api/tasks/")
          ? { taskId: 1 }
          : "thumbnail bytes"
      );
    }
    await Promise.all([...blockers, scopeSync, scan]);
  });

  test("queued requests honor abort signals before consuming a fetch slot", async () => {
    const requests = mockDeferredFetch();
    const resourcesClient = createCoreClient({ baseUrl: BASE_URL, sessionToken: "secret" });
    const queuedClient = createCoreClient({ baseUrl: BASE_URL, sessionToken: "secret" });
    const blockers = Array.from({ length: CORE_RESOURCE_SLOT_COUNT }, (_value, index) =>
      resourcesClient.getThumbnailBlob(3000 + index, "grid_320", {
        requestPriority: "background"
      })
    );
    await waitForRequestCount(requests, CORE_RESOURCE_SLOT_COUNT);

    const controller = new AbortController();
    const thumbnail = queuedClient.getThumbnailBlob(5000, "grid_320", {
      requestPriority: "resource",
      signal: controller.signal
    });
    controller.abort();
    await assert.rejects(thumbnail, (cause: Error) => cause.name === "AbortError");

    requests[0].resolveJson("thumbnail bytes");
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(
      requests.some((request) => requestPath(request) === "/api/media/5000/thumbnail/blob"),
      false
    );

    for (const request of requests) {
      request.resolveJson("thumbnail bytes");
    }
    await Promise.all(blockers);
  });

  test("aborting active requests frees their slots even if the fetch never settles", async () => {
    // Real Chromium/Electron can leave an aborted fetch's promise pending. The
    // scheduler must still free the slot from the abort signal, so a later
    // request is not blocked forever behind abandoned in-flight fetches.
    const requests = mockHangOnAbortFetch();
    const resourcesClient = createCoreClient({ baseUrl: BASE_URL, sessionToken: "secret" });
    const controller = new AbortController();
    const blockers = Array.from({ length: CORE_RESOURCE_SLOT_COUNT }, (_value, index) =>
      resourcesClient
        .getThumbnailBlob(6000 + index, "grid_320", {
          requestPriority: "resource",
          signal: controller.signal
        })
        .catch(() => undefined)
    );
    await waitForRequestCount(requests, CORE_RESOURCE_SLOT_COUNT);

    // Abort all in-flight requests at once (like a rapid folder switch). The
    // mock fetch does NOT settle on abort, so slot release must come from the
    // scheduler's own abort handling.
    controller.abort();
    await Promise.all(blockers);

    // A fresh request must now get a slot and actually reach fetch. If any slot
    // leaked, this request stays queued and never appears.
    const followUp = resourcesClient.getThumbnailBlob(7000, "grid_320", {
      requestPriority: "resource"
    });
    await waitForRequestCount(requests, CORE_RESOURCE_SLOT_COUNT + 1);
    assert.equal(
      requests.some((request) => requestPath(request) === "/api/media/7000/thumbnail/blob"),
      true,
      "follow-up request must reach fetch, proving aborted slots were freed"
    );

    for (const request of requests) {
      request.resolveJson("thumbnail bytes");
    }
    await followUp.catch(() => undefined);
  });

  test("a request that resolves and is aborted in the same tick frees exactly one slot", async () => {
    // Live signature: the blob arrives just as the tile scrolls away, so the
    // fetch resolves AND the signal aborts. Both the settle path and the abort
    // path run; the slot must be released exactly once (not leaked, not double).
    const requests = mockDeferredFetch();
    const resourcesClient = createCoreClient({ baseUrl: BASE_URL, sessionToken: "secret" });
    const controllers = Array.from(
      { length: CORE_RESOURCE_SLOT_COUNT },
      () => new AbortController()
    );
    const blockers = controllers.map((controller, index) =>
      resourcesClient
        .getThumbnailBlob(8000 + index, "grid_320", {
          requestPriority: "resource",
          signal: controller.signal
        })
        .catch(() => undefined)
    );
    await waitForRequestCount(requests, CORE_RESOURCE_SLOT_COUNT);

    // Resolve each request AND abort its signal in the same synchronous batch.
    for (let index = 0; index < requests.length; index += 1) {
      requests[index].resolveJson("thumbnail bytes");
      controllers[index].abort();
    }
    await Promise.all(blockers);

    // All slots must be free: a fresh full batch must all reach fetch.
    const followUps = Array.from({ length: CORE_RESOURCE_SLOT_COUNT }, (_value, index) =>
      resourcesClient
        .getThumbnailBlob(9000 + index, "grid_320", { requestPriority: "resource" })
        .catch(() => undefined)
    );
    await waitForRequestCount(requests, CORE_RESOURCE_SLOT_COUNT * 2);
    const followUpPaths = requests
      .map(requestPath)
      .filter((path) => path.startsWith("/api/media/9"));
    assert.equal(
      followUpPaths.length,
      CORE_RESOURCE_SLOT_COUNT,
      `all ${CORE_RESOURCE_SLOT_COUNT} follow-up requests must reach fetch, proving no slot leaked`
    );
    for (const request of requests) {
      request.resolveJson("thumbnail bytes");
    }
    await Promise.all(followUps);
  });

  test("getBrowseStatus scopes live counts to the requested folder and recursion mode", async () => {
    const status = { revision: 3, counting: true, fileCount: 2400, coveredByWatch: false, orderedInventory: false };
    mockFetch(status);
    const result = await client().getBrowseStatus({ rootId: 7, folderId: 23, includeDescendants: false });
    const url = new URL(recorded[0].url);
    assert.ok(url.pathname.endsWith("/browse/status"));
    assert.equal(url.searchParams.get("rootId"), "7");
    assert.equal(url.searchParams.get("folderId"), "23");
    assert.equal(url.searchParams.get("includeDescendants"), "false");
    assert.deepEqual(result, status);
  });

  test("listMedia serializes filters, offset window, and sort", async () => {
    mockFetch({ items: [], nextCursor: null, totalCount: 1234 });
    const page = await client().listMedia({
      rootId: 7,
      sort: "mtime_desc",
      kind: "image",
      limit: 50,
      offset: 100
    });
    const url = new URL(recorded[0].url);
    assert.equal(url.searchParams.get("rootId"), "7");
    assert.equal(url.searchParams.get("sort"), "mtime_desc");
    assert.equal(url.searchParams.get("kind"), "image");
    assert.equal(url.searchParams.get("limit"), "50");
    assert.equal(url.searchParams.get("offset"), "100");
    assert.equal(page.totalCount, 1234);
  });

  test("listMedia opts into inventory windows only when requested", async () => {
    mockFetch({ items: [], nextCursor: null, totalCount: null });
    await client().listMedia({ rootId: 7, sort: "name_asc", offset: 560000, preferInventory: true });
    await client().listMedia({ rootId: 7, sort: "name_asc", offset: 560000 });
    assert.equal(new URL(recorded[0].url).searchParams.get("preferInventory"), "true");
    assert.equal(new URL(recorded[1].url).searchParams.has("preferInventory"), false);
  });

  test("listMedia wraps the caller signal with the bounded network lifetime", async () => {
    mockFetch({ items: [], nextCursor: null, totalCount: 0 });
    const controller = new AbortController();
    await client().listMedia({ rootId: 7, limit: 50 }, { signal: controller.signal });
    assert.notEqual(recorded[0].signal, controller.signal);
    assert.equal(recorded[0].signal?.aborted, false);
  });

  test("getMedia cancels an obsolete presentation read", async () => {
    const requests = mockDeferredFetch();
    const controller = new AbortController();
    const pending = client().getMedia(42, { signal: controller.signal });
    await waitForRequestCount(requests, 1);
    const rejected = assert.rejects(pending, { name: "AbortError" });
    controller.abort();
    await rejected;
    assert.equal(requests[0].signal?.aborted, true);
  });

  test("listPlugins cancels a stopped capability monitor", async () => {
    const requests = mockDeferredFetch();
    const controller = new AbortController();
    const pending = client().listPlugins({ signal: controller.signal });
    await waitForRequestCount(requests, 1);
    const rejected = assert.rejects(pending, { name: "AbortError" });
    controller.abort();
    await rejected;
    assert.equal(requests[0].signal?.aborted, true);
  });

  test("listMedia aborts its bounded network response with the caller", async () => {
    const requests = mockDeferredFetch();
    const controller = new AbortController();
    const page = client().listMedia(
      { rootId: 7, limit: 50 },
      { signal: controller.signal }
    );
    const outcome = page.then(
      () => ({ error: null }),
      (error: unknown) => ({ error })
    );
    await waitForRequestCount(requests, 1);
    assert.notEqual(requests[0].signal, controller.signal);

    controller.abort();
    assert.equal((await outcome).error instanceof Error, true);
    assert.equal(requests[0].signal?.aborted, true);
    assert.equal(requests[0].settled, true);
  });

  test("caller abort bounds JSON body consumption and terminates the underlying stream", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const requests = mockNeverEndingBodyFetch();
    const controller = new AbortController();
    const unhandledRejections: unknown[] = [];
    const handleUnhandled = (cause: unknown) => unhandledRejections.push(cause);
    process.on("unhandledRejection", handleUnhandled);

    try {
      const outcome = client()
        .listMedia({ rootId: 7, limit: 50 }, { signal: controller.signal })
        .then(
          () => ({ error: null }),
          (error: unknown) => ({ error })
        );
      await flushMicrotasks();
      assert.equal(requests.length, 1);
      assert.equal(requests[0].bodyAbortCount, 0);

      controller.abort();
      const result = await outcome;
      assert.equal((result.error as Error | null)?.name, "AbortError");
      assert.equal(requests[0].signal?.aborted, true);
      assert.equal(requests[0].bodyAbortCount, 1);
      assert.equal(requests[0].bodyAbortReason, controller.signal.reason);

      context.mock.timers.tick(60_000);
      await flushMicrotasks();
      assert.equal(requests[0].bodyAbortCount, 1, "cleanup must prevent a timeout double-abort");
      assert.deepEqual(unhandledRejections, []);
    } finally {
      process.off("unhandledRejection", handleUnhandled);
      context.mock.timers.reset();
    }
  });

  test("the 60s ceiling bounds blob body consumption and releases scheduler slots without a caller signal", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const requests = mockNeverEndingBodyFetch();
    const resourcesClient = createCoreClient({ baseUrl: BASE_URL, sessionToken: "secret" });
    const unhandledRejections: unknown[] = [];
    const handleUnhandled = (cause: unknown) => unhandledRejections.push(cause);
    process.on("unhandledRejection", handleUnhandled);

    try {
      const blockers = Array.from({ length: CORE_RESOURCE_SLOT_COUNT }, (_value, index) =>
        resourcesClient.getThumbnailBlob(10_000 + index).then(
          () => ({ error: null }),
          (error: unknown) => ({ error })
        )
      );
      const queued = resourcesClient.getThumbnailBlob(20_000).then(
        () => ({ error: null }),
        (error: unknown) => ({ error })
      );
      await flushMicrotasks();
      assert.equal(
        requests.length,
        CORE_RESOURCE_SLOT_COUNT,
        "headers alone must not release scheduler ownership while the body is pending"
      );

      context.mock.timers.tick(59_999);
      await flushMicrotasks();
      assert.equal(requests.some((request) => request.signal?.aborted), false);

      context.mock.timers.tick(1);
      const blockerResults = await Promise.all(blockers);
      await flushMicrotasks();
      assert.equal(
        blockerResults.every(({ error }) => (error as Error | null)?.message === "Core request timed out"),
        true
      );
      assert.equal(
        requests.slice(0, CORE_RESOURCE_SLOT_COUNT).every((request) =>
          request.signal?.aborted &&
          request.bodyAbortCount === 1 &&
          (request.bodyAbortReason as Error | null)?.message === "Core request timed out"
        ),
        true
      );
      assert.equal(requests.length, CORE_RESOURCE_SLOT_COUNT + 1);

      context.mock.timers.tick(60_000);
      assert.equal((await queued).error instanceof Error, true);
      await flushMicrotasks();
      assert.equal(requests.at(-1)?.bodyAbortCount, 1);

      context.mock.timers.tick(60_000);
      await flushMicrotasks();
      assert.equal(
        requests.every((request) => request.bodyAbortCount === 1),
        true,
        "settled operations must remove timeout and abort listeners"
      );
      assert.deepEqual(unhandledRejections, []);
    } finally {
      context.mock.timers.tick(180_000);
      await flushMicrotasks();
      process.off("unhandledRejection", handleUnhandled);
      context.mock.timers.reset();
    }
  });

  test("listFolderChildren serializes recursive descendant mode", async () => {
    mockFetch({ items: [], nextCursor: null });
    await client().listFolderChildren(42, { includeDescendants: true, limit: 25 });
    const url = new URL(recorded[0].url);
    assert.equal(url.pathname, "/api/folders/42/children");
    assert.equal(url.searchParams.get("includeDescendants"), "true");
    assert.equal(url.searchParams.get("limit"), "25");
  });

  test("listFolderChildren forwards abort signal", async () => {
    mockFetch({ items: [], nextCursor: null });
    const controller = new AbortController();
    await client().listFolderChildren(42, { limit: 25 }, { signal: controller.signal });
    assertBoundedFetchSignal(recorded[0].signal, controller.signal);
  });

  test("listFolderAncestors requests the ordered folder path", async () => {
    mockFetch({ items: [], nextCursor: null });
    await client().listFolderAncestors(42);
    const url = new URL(recorded[0].url);
    assert.equal(url.pathname, "/api/folders/42/ancestors");
    assert.equal(recorded[0].method, "GET");
  });

  test("listFolderAncestors forwards abort signal", async () => {
    mockFetch({ items: [], nextCursor: null });
    const controller = new AbortController();
    await client().listFolderAncestors(42, { signal: controller.signal });
    assertBoundedFetchSignal(recorded[0].signal, controller.signal);
  });

  test("searchMedia repeats tagId for AND filtering and offset windows", async () => {
    mockFetch({ items: [], nextCursor: null });
    await client().searchMedia({
      rootId: 1,
      tagIds: [10, 20, 30],
      sort: "rating_desc",
      offset: 250
    });
    const url = new URL(recorded[0].url);
    const tagIds = url.searchParams.getAll("tagId");
    assert.deepEqual(tagIds, ["10", "20", "30"]);
    assert.equal(url.searchParams.get("sort"), "rating_desc");
    assert.equal(url.searchParams.get("offset"), "250");
  });

  test("searchMedia carries format, cleanup, size and time filters", async () => {
    mockFetch({ items: [], nextCursor: null });
    await client().searchMedia({
      fileGroups: ["image", "video"],
      extensions: ["mp4", "mkv"], minBytes: 0, maxBytes: 4096, modifiedSince: 123, untagged: true, unrated: true
    });
    const params = new URL(recorded[0].url).searchParams;
    assert.deepEqual(params.getAll("extension"), ["mp4", "mkv"]);
    assert.deepEqual(params.getAll("fileGroup"), ["image", "video"]);
    assert.deepEqual(["minBytes", "maxBytes", "modifiedSince", "untagged", "unrated"].map(key => params.get(key)),
      ["0", "4096", "123", "true", "true"]);
  });

  test("searchMedia wraps the caller signal with the bounded network lifetime", async () => {
    mockFetch({ items: [], nextCursor: null });
    const controller = new AbortController();
    await client().searchMedia({ rootId: 1, q: "cat" }, { signal: controller.signal });
    assert.notEqual(recorded[0].signal, controller.signal);
    assert.equal(recorded[0].signal?.aborted, false);
  });

  test("createTag posts JSON body", async () => {
    mockFetch({ id: 1, name: "Sample", color: null }, 201);
    const tag = await client().createTag({ name: "Sample", color: null });
    assert.equal(recorded[0].method, "POST");
    assert.equal(recorded[0].headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(recorded[0].body!), { name: "Sample", color: null });
    assert.equal(tag.id, 1);
  });

  test("updateUserMetadata uses PUT and includes the patch", async () => {
    mockFetch({
      fileId: 12,
      rating: 4,
      favorite: true,
      note: null,
      tagIds: [],
      links: [{ url: "https://example.com", label: "Example" }],
      updatedAt: 0
    });
    const updated = await client().updateUserMetadata(12, {
      rating: 4,
      favorite: true,
      links: [{ url: "https://example.com", label: "Example" }]
    });
    assert.equal(recorded[0].method, "PUT");
    assert.equal(recorded[0].url, `${BASE_URL}/media/12/metadata`);
    assert.deepEqual(JSON.parse(recorded[0].body!), {
      rating: 4,
      favorite: true,
      links: [{ url: "https://example.com", label: "Example" }]
    });
    assert.deepEqual(updated.links, [{ url: "https://example.com", label: "Example" }]);
  });

  test("getImageViewerFolder forwards recursive query flag when requested", async () => {
    mockFetch({ directory: "C:/photos", entries: [], truncated: false });
    await client().getImageViewerFolder("C:/photos");
    assert.equal(recorded[0].url, `${BASE_URL}/image-viewer/folder?path=C%3A%2Fphotos`);
    mockFetch({ directory: "C:/photos", entries: [], truncated: false });
    await client().getImageViewerFolder("C:/photos", { recursive: true });
    assert.equal(
      recorded[1].url,
      `${BASE_URL}/image-viewer/folder?path=C%3A%2Fphotos&recursive=true`
    );
  });

  test("file ops rename posts to /file-ops/rename", async () => {
    const fixture: FileOperationRecord = {
      id: 1,
      operation: "rename",
      sourcePath: "/old",
      targetPath: "/new",
      status: "succeeded",
      createdAt: 0,
      finishedAt: 0,
      error: null,
      operationGroupId: "019-group"
    };
    mockFetch(fixture);
    const result = await client().renameFileOp({ fileId: 5, newName: "new.jpg" });
    assert.equal(recorded[0].method, "POST");
    assert.equal(recorded[0].url, `${BASE_URL}/file-ops/rename`);
    assert.deepEqual(JSON.parse(recorded[0].body!), { fileId: 5, newName: "new.jpg" });
    assert.equal(result.operationGroupId, "019-group");
  });

  test("listFileOperations attaches limit and cursor", async () => {
    mockFetch({ items: [], nextCursor: null });
    await client().listFileOperations({ limit: 25, cursor: "42" });
    const url = new URL(recorded[0].url);
    assert.equal(url.searchParams.get("limit"), "25");
    assert.equal(url.searchParams.get("cursor"), "42");
  });

  test("listNotificationOutbox serializes polling parameters and forwards abort signal", async () => {
    mockFetch({ items: [], maxSequence: 41 });
    const controller = new AbortController();
    await client().listNotificationOutbox(
      { afterSequence: 41, limit: 100, waitMs: 20_000 },
      { signal: controller.signal }
    );
    const url = new URL(recorded[0].url);
    assert.equal(recorded[0].method, "GET");
    assert.equal(recorded[0].headers["x-mangoo-session"], "secret");
    assert.equal(url.pathname, "/api/notifications/outbox");
    assert.equal(url.searchParams.get("afterSequence"), "41");
    assert.equal(url.searchParams.get("limit"), "100");
    assert.equal(url.searchParams.get("waitMs"), "20000");
    assertBoundedFetchSignal(recorded[0].signal, controller.signal);
  });

  test("ackNotificationOutbox posts the acknowledged sequence", async () => {
    mockFetch({ acknowledged: true });
    await client().ackNotificationOutbox({ maxSequence: 57 });
    assert.equal(recorded[0].method, "POST");
    assert.equal(recorded[0].url, `${BASE_URL}/notifications/outbox/ack`);
    assert.equal(recorded[0].headers["x-mangoo-session"], "secret");
    assert.equal(recorded[0].headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(recorded[0].body!), { maxSequence: 57 });
  });

  test("listNotificationOutbox preserves zero query values and omits undefined values", async () => {
    mockFetch({ items: [], maxSequence: 0 });
    await client().listNotificationOutbox({ afterSequence: 0, limit: 0, waitMs: 0 });
    const zeroUrl = new URL(recorded[0].url);
    assert.equal(zeroUrl.searchParams.get("afterSequence"), "0");
    assert.equal(zeroUrl.searchParams.get("limit"), "0");
    assert.equal(zeroUrl.searchParams.get("waitMs"), "0");

    await client().listNotificationOutbox({
      afterSequence: undefined,
      limit: undefined,
      waitMs: undefined
    });
    const undefinedUrl = new URL(recorded[1].url);
    assert.equal(undefinedUrl.searchParams.has("afterSequence"), false);
    assert.equal(undefinedUrl.searchParams.has("limit"), false);
    assert.equal(undefinedUrl.searchParams.has("waitMs"), false);
  });

  test("notification sequences remain numeric at the JavaScript safe-integer boundary", async () => {
    mockFetch({ items: [], maxSequence: Number.MAX_SAFE_INTEGER });
    await client().listNotificationOutbox({
      afterSequence: Number.MAX_SAFE_INTEGER,
      limit: 200,
      waitMs: 0
    });
    await client().ackNotificationOutbox({ maxSequence: Number.MAX_SAFE_INTEGER });

    const listUrl = new URL(recorded[0].url);
    assert.equal(
      listUrl.searchParams.get("afterSequence"),
      String(Number.MAX_SAFE_INTEGER)
    );
    assert.deepEqual(JSON.parse(recorded[1].body!), {
      maxSequence: Number.MAX_SAFE_INTEGER
    });
  });

  test("library mutations attach the observed context revision", async () => {
    mockFetch({ contextRevision: 8, library: null });
    await client().activateLibrary("alpha/library", 7);
    await client().updateLibrary("alpha/library", 8, { name: "Renamed" });
    await client().removeLocalLibrary("alpha/library", 9);

    assert.deepEqual(recorded.map((request) => request.method), ["POST", "PATCH", "DELETE"]);
    assert.deepEqual(recorded.map((request) => request.headers["x-mangoo-context-revision"]), ["7", "8", "9"]);
    assert.ok(recorded.every((request) => request.url.includes("alpha%2Flibrary")));
    assert.deepEqual(JSON.parse(recorded[1].body!), { name: "Renamed" });
  });

  test("safe Library open and forget use distinct fenced endpoints and preserve partial activation results", async () => {
    const result = { library: { libraryUuid: "retained" }, activated: false, activationError: "library-runtime-busy" };
    mockFetch(result);
    assert.deepEqual(await client().openLibrary({ databasePath: "D:/Existing Library/Database" }, 12), result);
    assert.equal(recorded[0].url, `${BASE_URL}/libraries/open`);
    assert.equal(recorded[0].method, "POST");
    assert.equal(recorded[0].headers["x-mangoo-context-revision"], "12");
    assert.deepEqual(JSON.parse(recorded[0].body!), { databasePath: "D:/Existing Library/Database" });

    const active = { library: null, contextRevision: 13, runtimeGeneration: 4 };
    mockFetch(active);
    assert.deepEqual(await client().forgetLibrary("retained/library", 12), active);
    assert.equal(recorded[1].url, `${BASE_URL}/libraries/retained%2Flibrary/registration`);
    assert.equal(recorded[1].method, "DELETE");
    assert.equal(recorded[1].headers["x-mangoo-context-revision"], "12");
    assert.equal(recorded[1].body, null);
    assert.ok(recorded.every((request) => request.headers["x-mangoo-session"]));

    mockFetch({ code: "library_identity_conflict", error: "library-identity-conflict" }, 409);
    await assert.rejects(client().openLibrary({ databasePath: "D:/Conflict/Database" }, 13), { status: 409, body: { code: "library_identity_conflict", error: "library-identity-conflict" } });
    mockFetch({ code: "stale_library_context", error: "stale-library-context" }, 409);
    await assert.rejects(client().forgetLibrary("retained/library", 12), { status: 409, body: { code: "stale_library_context", error: "stale-library-context" } });
  });

  test("Library preflight and creation preserve the ordered all-path plan and partial activation", async () => {
    const draft: LibraryPreflightRequest = {
      name: "Example",
      databasePath: "D:/Libraries/Example/Database",
      contentRoots: [
        { path: "E:/Existing Photos", createIfMissing: false },
        { path: "D:/Libraries/Example/Files", createIfMissing: true }
      ]
    };
    const preflight: LibraryPreflightResponse = {
      ok: true, reason: "ok", pathRole: null, rootIndex: null,
      normalizedDatabasePath: draft.databasePath,
      normalizedContentRoots: draft.contentRoots,
      preflightToken: "all-path-plan", availableBytes: null
    };
    const core = client();
    mockFetch(preflight, 200, { "x-mangoo-context-revision": "42" });
    assert.deepEqual(await core.preflightLibrary(draft), preflight);
    assert.equal(recorded[0].url, `${BASE_URL}/libraries/preflight`);
    assert.equal(recorded[0].method, "POST");
    assert.deepEqual(JSON.parse(recorded[0].body!), draft);
    assert.equal(recorded[0].headers["x-mangoo-context-revision"], undefined);

    const library: LibrarySummary = {
      libraryUuid: "complete-library", rootUuid: "virtual-library-root", name: draft.name,
      databasePath: draft.databasePath, active: false, availability: "available",
      lifecycleState: "ready", bindingState: "local-only", contextRevision: 42
    };
    const result = { library, activated: false, activationError: "library-runtime-busy" };
    const creation = { ...draft, initialMode: "local-only" as const, preflightToken: preflight.preflightToken, activate: true, icon: null, color: "blue" };
    mockFetch(result);
    assert.deepEqual(await core.createLibrary(creation), result);
    assert.equal(recorded[1].url, `${BASE_URL}/libraries`);
    assert.deepEqual(JSON.parse(recorded[1].body!), creation);
    assert.equal(recorded[1].headers["x-mangoo-context-revision"], "42");
    assert.ok(recorded.every((request) => request.headers["x-mangoo-session"] === "secret"));
  });

  test("Library preflight failures preserve field indices and null normalized plans", async () => {
    for (const [reason, pathRole, rootIndex] of [
      ["content-roots-required", "content-root", null],
      ["content-roots-overlap", "content-root", 1],
      ["database-content-overlap", "database", null],
      ["invalid-path", "content-root", 2],
      ["invalid-name", null, null]
    ] as const) {
      const result: LibraryPreflightResponse = {
        ok: false, reason, pathRole, rootIndex,
        normalizedDatabasePath: null, normalizedContentRoots: null, preflightToken: null
      };
      mockFetch(result);
      assert.deepEqual(await client().preflightLibrary({ name: "Draft", databasePath: "D:/Draft/Database", contentRoots: [] }), result);
    }
    const failure = { code: "path-changed", message: "The inspected content folder changed", pathRole: "content-root", rootIndex: 1 };
    mockFetch(failure, 409);
    await assert.rejects(client().createLibrary({
      name: "Draft", databasePath: "D:/Draft/Database", initialMode: "local-only",
      contentRoots: [{ path: "E:/Existing", createIfMissing: false }]
    }), { status: 409, body: failure });
  });

  test("Library preflight and create forward caller cancellation without retry", async () => {
    const requests = mockDeferredFetch();
    const core = client();
    const draft = { name: "Draft", databasePath: "D:/Draft/Database", contentRoots: [{ path: "D:/Draft/Files", createIfMissing: true }] };
    for (const method of ["preflight", "create"] as const) {
      const controller = new AbortController();
      const pending = method === "preflight"
        ? core.preflightLibrary(draft, { signal: controller.signal })
        : core.createLibrary({ ...draft, initialMode: "local-only" }, { signal: controller.signal });
      const rejected = assert.rejects(pending, { name: "AbortError" });
      await waitForRequestCount(requests, method === "preflight" ? 1 : 2);
      controller.abort();
      await rejected;
      assert.equal(requests.at(-1)?.signal?.aborted, true);
    }
    assert.equal(requests.length, 2);
  });

  test("ordinary active-library mutations reuse the latest response revision fence", async () => {
    mockFetch({ items: [] }, 200, { "x-mangoo-context-revision": "42" });
    const core = client();
    await core.listTags();
    await core.createTag({ name: "fenced", color: null });

    assert.equal(recorded[0].headers["x-mangoo-context-revision"], undefined);
    assert.equal(recorded[1].headers["x-mangoo-context-revision"], "42");
  });

  test("plugin endpoints encode the id", async () => {
    mockFetch({ accepted: true });
    await client().unregisterPlugin("org.example/risky");
    assert.equal(recorded[0].method, "DELETE");
    // encoded slash so we don't accidentally hit /plugins/org.example/risky as two path segments
    assert.match(recorded[0].url, /\/plugins\/org\.example%2Frisky$/);
  });

  test("plugin list preserves the manifest display name projection", async () => {
    const plugin = {
      pluginId: "com.mangoo.onedrive",
      lifecycleEpoch: 1,
      contributions: null,
      name: "Mangoo OneDrive Sync Provider",
      selectedVersion: "1.0.0",
      knownGoodVersion: null,
      enabledIntent: false,
      runtimeState: "disabled",
      authState: null,
      capabilities: ["sync-provider.v1"],
      requestedPermissions: [],
      grantedPermissions: [],
      permissionRequired: false,
      accountUuid: null,
      accountDisplayName: null,
      accountKind: null,
      compatibilityReason: null,
      backoffUntil: null,
      lastHealthyAt: null,
      lastErrorCode: null,
      lastErrorDetail: null
    } satisfies HostPluginProjection;
    mockFetch({ items: [plugin] });

    const response = await client().listPlugins();

    assert.equal(response.items[0]?.name, "Mangoo OneDrive Sync Provider");
  });

  test("getPreviewBlob requests original media bytes", async () => {
    mockFetch("original bytes");
    const blob = await client().getPreviewBlob(42);
    assert.equal(recorded[0].method, "GET");
    assert.equal(recorded[0].url, `${BASE_URL}/media/42/preview`);
    assert.equal(recorded[0].headers["x-mangoo-session"], "secret");
    assert.equal(await blob.text(), JSON.stringify("original bytes"));
  });

  test("getPreviewBlob forwards abort signal", async () => {
    mockFetch("original bytes");
    const controller = new AbortController();
    await client().getPreviewBlob(42, { signal: controller.signal });
    assertBoundedFetchSignal(recorded[0].signal, controller.signal);
  });

  test("getPreviewBlob attaches version cache buster", async () => {
    mockFetch("original bytes");
    await client().getPreviewBlob(42, { version: "42:1000:2048:ready" });
    assert.equal(recorded[0].url, `${BASE_URL}/media/42/preview?v=42%3A1000%3A2048%3Aready`);
  });

  test("getPreviewResource serializes a measured viewport", async () => {
    mockFetch("tier bytes");
    const resource = await client().getPreviewResource(42, { viewportLongPx: 1366.4 });
    assert.equal(recorded[0].url, `${BASE_URL}/media/42/preview?viewportLongPx=1366`);
    // No x-mangoo-preview-tier on the mock response, so the client falls back to
    // "original" rather than reporting an undefined tier.
    assert.equal(resource.tier, "original");
  });

  test("getPreviewResource keeps tiered blob body consumption inside caller abort ownership", async () => {
    const requests = mockNeverEndingBodyFetch();
    const controller = new AbortController();
    const outcome = client()
      .getPreviewResource(42, { signal: controller.signal, viewportLongPx: 1366 })
      .then(
        () => ({ error: null }),
        (error: unknown) => ({ error })
      );
    await flushMicrotasks();
    assert.equal(requests.length, 1);

    controller.abort();
    assert.equal(((await outcome).error as Error | null)?.name, "AbortError");
    assert.equal(requests[0].signal?.aborted, true);
    assert.equal(requests[0].bodyAbortCount, 1);
  });

  test("getPreviewResource drops a non-finite viewport instead of sending NaN", async () => {
    // The viewport is measured off the DOM, so NaN is the ORDINARY failure mode
    // (unmounted or not-yet-laid-out element). `String(Math.round(NaN))` is the
    // literal "NaN", which the server's typed query extractor rejects with 400 —
    // the preview would fail to load entirely instead of degrading to the
    // original bytes.
    for (const viewportLongPx of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY
    ]) {
      recorded = [];
      mockFetch("original bytes");
      await client().getPreviewResource(42, { viewportLongPx });
      assert.equal(
        recorded[0].url,
        `${BASE_URL}/media/42/preview`,
        `viewportLongPx=${viewportLongPx} must be dropped, not serialized`
      );
    }
  });

  test("getThumbnail requests the default grid target", async () => {
    mockFetch({
      fileId: 42,
      target: "grid_320",
      state: "queued",
      shortSidePx: 320,
      outputFormat: "image/webp",
      width: null,
      height: null,
      byteSize: null,
      servedBy: null,
      asset: null,
      error: null,
      updatedAt: 1
    });
    await client().getThumbnail(42);
    assert.equal(recorded[0].method, "GET");
    assert.equal(
      recorded[0].url,
      `${BASE_URL}/media/42/thumbnail?target=grid_320&priority=background`
    );
  });

  test("getThumbnailStates sends ordered IDs with one priority and a shared abort signal", async () => {
    const batch = { items: [{ fileId: 9, state: "queued" }] };
    mockFetch(batch);
    const controller = new AbortController();
    const result = await client().getThumbnailStates([9, 5], "grid_320", "visible", {
      waitMs: 120, signal: controller.signal
    });
    assert.deepEqual(result, batch);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].method, "GET");
    assert.equal(
      recorded[0].url,
      `${BASE_URL}/thumbnails/states?fileIds=9%2C5&target=grid_320&priority=visible&waitMs=120`
    );
    assertBoundedFetchSignal(recorded[0].signal, controller.signal);
  });

  test("thumbnail decoding without persistence is opt-in and keeps the requested version", async () => {
    const version = "a".repeat(64);
    const requests: string[] = [];
    globalThis.fetch = (async (input: Request | string | URL) => {
      requests.push(input instanceof Request ? input.url : String(input));
      return new Response("webp", { headers: { "content-type": "image/webp" } });
    }) as typeof fetch;
    await client().getThumbnailBlob(7, "grid_320", { version });
    await client().getThumbnailBlob(7, "grid_320", { version, sessionOnly: true });
    const path = `${BASE_URL}/media/7/thumbnail/blob?target=grid_320&v=${version}`;
    assert.deepEqual(requests, [path, path + "&sessionOnly=true"]);
  });

  test("getThumbnailBlobs maps versioned WebP parts by file ID, skipping missing and unrelated files", async () => {
    const a = "a".repeat(64);
    const b = "b".repeat(64);
    const files = new Map([[7, a], [2, b], [6, b]]);
    const controller = new AbortController();
    let requested = "";
    let signal: AbortSignal | null | undefined;
    globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
      requested = input instanceof Request ? input.url : String(input);
      signal = init?.signal;
      const data = new FormData();
      for (const id of [6, 5, 7]) {
        data.append(String(id), new Blob([new Uint8Array([0, 255, id])], { type: "image/webp" }), id + ".webp");
      }
      return new Response(data);
    }) as typeof fetch;
    const blobs = await client().getThumbnailBlobs(files, "grid_320", { signal: controller.signal });
    assert.equal(requested,
      `${BASE_URL}/thumbnails/blobs?fileIds=7%2C2%2C6&versions=${a}%2C${b}%2C${b}&target=grid_320`);
    assertBoundedFetchSignal(signal ?? null, controller.signal);
    assert.deepEqual([...blobs.keys()], [7, 6]);
    assert.deepEqual(new Uint8Array(await blobs.get(6)!.arrayBuffer()), new Uint8Array([0, 255, 6]));
  });

  test("getThumbnail forwards explicit thumbnail priority", async () => {
    mockFetch({
      fileId: 42,
      target: "grid_320",
      state: "queued",
      shortSidePx: 320,
      outputFormat: "image/webp",
      width: null,
      height: null,
      byteSize: null,
      servedBy: null,
      asset: null,
      error: null,
      updatedAt: 1
    });
    await client().getThumbnail(42, "grid_320", "selected");
    assert.equal(recorded[0].method, "GET");
    assert.equal(
      recorded[0].url,
      `${BASE_URL}/media/42/thumbnail?target=grid_320&priority=selected`
    );
  });

  test("getThumbnail forwards abort signal", async () => {
    mockFetch({
      fileId: 42,
      target: "grid_320",
      state: "queued",
      shortSidePx: 320,
      outputFormat: "image/webp",
      width: null,
      height: null,
      byteSize: null,
      servedBy: null,
      asset: null,
      error: null,
      updatedAt: 1
    });
    const controller = new AbortController();
    await client().getThumbnail(42, "grid_320", "visible", { signal: controller.signal });
    assertBoundedFetchSignal(recorded[0].signal, controller.signal);
  });

  test("enqueueInteractiveFolderScan forwards abort signal", async () => {
    mockFetch({ taskId: 1 });
    const controller = new AbortController();
    await client().enqueueInteractiveFolderScan(42, { signal: controller.signal });
    assertBoundedFetchSignal(recorded[0].signal, controller.signal);
  });

  test("syncThumbnailPriorityScope forwards abort signal", async () => {
    mockFetch({ taskId: 1 });
    const controller = new AbortController();
    await client().syncThumbnailPriorityScope(
      {
        rootId: 1,
        selectedFileIds: [1],
        visibleFileIds: [2],
        aheadFileIds: [3]
      },
      { signal: controller.signal }
    );
    assertBoundedFetchSignal(recorded[0].signal, controller.signal);
  });

  test("getThumbnailCacheStats serializes scope query and forwards abort signal", async () => {
    mockFetch({
      cachedCount: 1,
      missingCount: 2,
      staleCount: 3,
      failedCount: 4,
      pendingCandidateCount: 5,
      totalBlobBytes: 6,
      activeBulkTaskCount: 7
    });
    const controller = new AbortController();
    await client().getThumbnailCacheStats(
      { rootId: 1, folderId: 2, includeDescendants: true },
      { signal: controller.signal }
    );
    assert.equal(recorded[0].method, "GET");
    assert.equal(
      recorded[0].url,
      `${BASE_URL}/thumbnails/cache/stats?rootId=1&folderId=2&includeDescendants=true`
    );
    assertBoundedFetchSignal(recorded[0].signal, controller.signal);
  });

  test("lists bounded thumbnail failure diagnostics", async () => {
    mockFetch({ items: [], truncated: false });
    const controller = new AbortController();
    await client().listThumbnailCacheFailures(75, { signal: controller.signal });
    assert.equal(recorded[0].method, "GET");
    assert.equal(recorded[0].url, `${BASE_URL}/thumbnails/cache/failures?limit=75`);
    assertBoundedFetchSignal(recorded[0].signal, controller.signal);
  });

  test("gets the media position in a scoped sorted folder", async () => {
    mockFetch({ index: 123 });
    const result = await client().getMediaPosition(42, {
      rootId: 3,
      folderId: 7,
      includeDescendants: true,
      sort: "name_asc"
    });
    assert.equal(result.index, 123);
    assert.equal(
      recorded[0].url,
      `${BASE_URL}/media/42/position?rootId=3&folderId=7&includeDescendants=true&sort=name_asc`
    );
  });

  test("enqueueThumbnailCache serializes refresh mode and forwards abort signal", async () => {
    mockFetch({
      acceptedCount: 2,
      cachedCount: 1,
      missingCount: 2,
      staleCount: 3,
      failedCount: 4,
      pendingCandidateCount: 5,
      totalBlobBytes: 6,
      activeBulkTaskCount: 7
    });
    const controller = new AbortController();
    await client().enqueueThumbnailCache(
      {
        rootId: 1,
        folderId: 2,
        includeDescendants: false,
        refreshMode: "retryFailedAndStale",
        limit: 256
      },
      { signal: controller.signal }
    );
    assert.equal(recorded[0].method, "POST");
    assert.equal(recorded[0].url, `${BASE_URL}/tasks/thumbnail-cache`);
    assert.equal(
      recorded[0].body,
      JSON.stringify({
        rootId: 1,
        folderId: 2,
        includeDescendants: false,
        refreshMode: "retryFailedAndStale",
        limit: 256
      })
    );
    assertBoundedFetchSignal(recorded[0].signal, controller.signal);
  });

  test("enqueueThumbnailCache serializes observed file ids for seen thumbnail persistence", async () => {
    mockFetch({
      acceptedCount: 3,
      cachedCount: 1,
      missingCount: 2,
      staleCount: 0,
      failedCount: 0,
      pendingCandidateCount: 0,
      totalBlobBytes: 6,
      activeBulkTaskCount: 0
    });
    await client().enqueueThumbnailCache({
      fileIds: [101, 102, 103],
      refreshMode: "staleOrMissing",
      limit: 3
    });
    assert.equal(recorded[0].method, "POST");
    assert.equal(recorded[0].url, `${BASE_URL}/tasks/thumbnail-cache`);
    assert.equal(
      recorded[0].body,
      JSON.stringify({
        fileIds: [101, 102, 103],
        refreshMode: "staleOrMissing",
        limit: 3
      })
    );
  });

  test("clearThumbnailCache posts the clear route", async () => {
    mockFetch({ cleared: true, deletedBlobCount: 2, resetThumbnailCount: 3 });
    await client().clearThumbnailCache();
    assert.equal(recorded[0].method, "POST");
    assert.equal(recorded[0].url, `${BASE_URL}/thumbnails/cache/clear`);
  });

  test("playback segments preserve the default and forward an explicit container format", async () => {
    mockFetch("segment bytes");
    const api = client();
    await api.getPlaybackSegment("abc/xyz", 4, "hover");
    await api.getPlaybackSegment("abc/xyz", 5, "preview", { format: "webm" });
    const base = `${BASE_URL}/playback-sessions/abc%2Fxyz/segments`;
    assert.equal(recorded[0].url, `${base}/4?profile=hover`);
    assert.equal(recorded[1].url, `${base}/5?profile=preview&format=webm`);
  });

  test("getThumbnailBlob requests the default grid target", async () => {
    mockFetch("thumbnail bytes");
    await client().getThumbnailBlob(42);
    assert.equal(recorded[0].method, "GET");
    assert.equal(recorded[0].url, `${BASE_URL}/media/42/thumbnail/blob?target=grid_320`);
  });

  test("getThumbnailBlob forwards abort signal", async () => {
    mockFetch("thumbnail bytes");
    const controller = new AbortController();
    await client().getThumbnailBlob(42, "grid_320", { signal: controller.signal });
    assertBoundedFetchSignal(recorded[0].signal, controller.signal);
  });

  test("getThumbnailBlob attaches version cache buster", async () => {
    mockFetch("thumbnail bytes");
    await client().getThumbnailBlob(42, "grid_320", { version: 1234 });
    assert.equal(recorded[0].url, `${BASE_URL}/media/42/thumbnail/blob?target=grid_320&v=1234`);
  });

  test("CoreApiError is thrown on non-2xx with parsed body", async () => {
    mockFetch({ error: "nope", code: "plugin_not_found" }, 404);
    await assert.rejects(() => client().getPlugin("missing"), (error: Error) => {
      assert.equal(error.name, "CoreApiError");
      const status = (error as Error & { status?: number }).status;
      const body = (error as Error & { body?: unknown }).body;
      assert.equal(status, 404);
      assert.deepEqual(body, { error: "nope", code: "plugin_not_found" });
      return true;
    });
  });

  test("empty successful responses retain the existing null body contract", async () => {
    globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch;
    const result = await client().ackNotificationOutbox({ maxSequence: 57 });
    assert.equal(result, null);
  });

  test("sync orchestration endpoints keep paths, idempotency bodies, and revision fences", async () => {
    mockFetch({ operationUuid: "op-1", state: "complete", phase: "complete", kind: "pause", updatedAt: 1 });
    const core = client();
    await core.pauseLibrarySync("library/one", 17, { operationUuid: "op-1" });
    assert.equal(recorded[0].method, "POST");
    assert.match(recorded[0].url, /\/libraries\/library%2Fone\/sync\/pause$/);
    assert.equal(recorded[0].headers["x-mangoo-context-revision"], "17");
    assert.deepEqual(JSON.parse(recorded[0].body!), { operationUuid: "op-1" });

    recorded.length = 0;
    mockFetch({ preflightToken: "00000000-0000-7000-8000-000000000001", expiresAt: 2, totalItems: 1, totalBytes: 42 });
    await core.preflightSyncRestore({
      items: [{ accountUuid: "account", libraryUuid: "remote", name: "Remote", placementBase: "D:/Remote" }]
    });
    assert.match(recorded[0].url, /\/sync\/restores\/preflight$/);

    recorded.length = 0;
    mockFetch({ items: [] });
    await core.startSyncRestore({
      operationUuid: "restore-op",
      preflightToken: "00000000-0000-7000-8000-000000000001",
      items: [{ accountUuid: "account", libraryUuid: "remote", name: "Remote", placementBase: "D:/Remote" }]
    });
    assert.equal(recorded[0].method, "POST");
    assert.match(recorded[0].url, /\/sync\/restores$/);
    assert.equal(JSON.parse(recorded[0].body!).items[0].placementBase, "D:/Remote");
  });

  test("restore plans keep Database, placement base and content destinations distinct", async () => {
    const core = client();
    const item = {
      restoreMode: "root-aware" as const, accountUuid: "account", libraryUuid: "remote",
      placementBase: "D:/Restored", inventoryFence: "inventory", roots: []
    };
    const plan = {
      restoreUuid: "restore", operationUuid: "operation", accountUuid: "account", libraryUuid: "remote",
      name: "Restored", databasePath: "D:/Restored/Database", placementBase: "D:/Restored", contentPaths: [],
      state: "running", phase: "catalog-restore", catalogReady: false, mediaItemsDone: 0, mediaBytesDone: 0, updatedAt: 1
    };
    mockFetch({ items: [plan] });
    assert.deepEqual(await core.startSyncRestore({ operationUuid: "operation", preflightToken: "token", items: [item] }), { items: [plan] });
    assert.deepEqual(JSON.parse(recorded[0].body!).items, [item]);
    mockFetch({ ...plan, contentPaths: ["E:/Chosen Photos", "F:/Chosen Videos"] });
    const restored = await core.getSyncRestore("restore");
    assert.equal(restored.databasePath, "D:/Restored/Database");
    assert.deepEqual(restored.contentPaths, ["E:/Chosen Photos", "F:/Chosen Videos"]);
  });

  test("managed-root-v2 endpoints encode identities and preserve revision fences", async () => {
    const core = client();
    mockFetch({ operationUuid: "00000000-0000-7000-8000-000000000010", libraryUuid: "library/one", rootUuid: "root/one", kind: "logical-rename", state: "running", phase: "validating-heads", operationRevision: 4, cutoverCommitted: false, createdAt: 1, updatedAt: 1 });
    await core.commitSyncFolderRename("library/one", "root/one", 19, {
      operationUuid: "00000000-0000-7000-8000-000000000010",
      expectedOperationRevision: 3,
      expectedBindingGeneration: 7,
      requestedName: "Photos",
      expectedLocationHeads: ["00000000-0000-7000-8000-000000000011"],
      supersedes: ["00000000-0000-7000-8000-000000000011"],
      planUuid: "00000000-0000-7000-8000-000000000012"
    });
    assert.match(recorded[0].url, /\/libraries\/library%2Fone\/sync-folders\/root%2Fone\/rename\/commit$/);
    assert.equal(recorded[0].headers["x-mangoo-context-revision"], "19");
    assert.deepEqual(JSON.parse(recorded[0].body!).expectedLocationHeads, ["00000000-0000-7000-8000-000000000011"]);
    assert.deepEqual(JSON.parse(recorded[0].body!).supersedes, ["00000000-0000-7000-8000-000000000011"]);

    recorded.length = 0;
    mockFetch({ items: [], nextCursor: null });
    await core.listSyncFolderConflicts("library one", "root one", { cursor: "head/1", limit: 25 });
    assert.match(recorded[0].url, /\/libraries\/library%20one\/sync-folders\/root%20one\/conflicts\?cursor=head%2F1&limit=25$/);

    recorded.length = 0;
    mockFetch({ items: [], nextCursor: null });
    const controller = new AbortController();
    await core.listSyncFolderComparisonItems("library", "root", "plan/one", { cursor: 0, limit: 50 }, { signal: controller.signal });
    assert.match(recorded[0].url, /\/reenable\/comparisons\/plan%2Fone\/items\?cursor=0&limit=50$/);
    assert.equal(recorded[0].signal?.aborted, false);

    recorded.length = 0;
    mockFetch({ items: [], nextCursor: null });
    await core.listRemoteLibraryRoots("account/one", "library/one", { cursor: "00000000-0000-7000-8000-000000000001", limit: 25 });
    assert.match(recorded[0].url, /\/sync\/remote-libraries\/account%2Fone\/library%2Fone\/roots\?cursor=00000000-0000-7000-8000-000000000001&limit=25$/);

    recorded.length = 0;
    mockFetch({ items: [], nextCursor: null });
    await core.listSyncFolderOperations("library/one", "root/one", { limit: 10, state: "active" });
    assert.match(recorded[0].url, /\/sync-folders\/root%2Fone\/operations\?limit=10&state=active$/);

    recorded.length = 0;
    mockFetch({ operationUuid: "00000000-0000-7000-8000-000000000010" });
    await core.getSyncFolderOperation("library/one", "root/one", "operation/one");
    assert.match(recorded[0].url, /\/sync-folders\/root%2Fone\/operations\/operation%2Fone$/);
  });

  test("managed-root-v2 mutation methods attach the active-library context fence", async () => {
    const core = client();
    const operationUuid = "00000000-0000-7000-8000-000000000020";
    const mutation = { operationUuid, expectedOperationRevision: 2 };

    mockFetch({ libraryUuid: "lib", libraryRootUuid: "00000000-0000-7000-8000-000000000021", defaultPlacementBase: "D:/Library", operationRevision: 3 });
    await core.updateSyncFolderSettings("lib", 41, { ...mutation, defaultPlacementBase: "D:/Library" });
    assert.equal(recorded[0].headers["x-mangoo-context-revision"], "41");

    recorded.length = 0;
    mockFetch({ operationUuid, libraryUuid: "lib", rootUuid: "root", kind: "stop-sync", state: "running", phase: "fencing", operationRevision: 3, cutoverCommitted: false, createdAt: 1, updatedAt: 1 });
    await core.commandSyncFolder("lib", "root", "stop-sync", 42, {
      ...mutation,
      expectedBindingGeneration: 5
    });
    assert.equal(recorded[0].headers["x-mangoo-context-revision"], "42");

    recorded.length = 0;
    mockFetch({
      planUuid: "00000000-0000-7000-8000-000000000022",
      operationUuid,
      rootUuid: "root",
      baseDigest: "a".repeat(64),
      localDigest: "b".repeat(64),
      remoteDigest: "c".repeat(64),
      baseFrontier: {},
      localFrontier: {},
      remoteFrontier: {},
      rootRevision: 2,
      accountGeneration: 3,
      providerGeneration: 4,
      status: "ready",
      itemCount: 0,
      conflictCount: 0,
      chosenMode: null,
      expiresAt: 100
    });
    await core.preflightSyncFolderReenable("lib", "root", {
      ...mutation,
      expectedBindingGeneration: 5
    });
    assert.equal(JSON.parse(recorded[0].body!).expectedBindingGeneration, 5);

    recorded.length = 0;
    mockFetch({ planUuid: "00000000-0000-7000-8000-000000000023", operationUuid, rootUuid: "root", localBindingUuid: "binding", bindingGeneration: 5, rootCaptureEpoch: "capture", rootActorEpoch: "actor", pendingWork: 1, publishedWork: 2, checkpointUuid: null, eventFrontier: {}, catalogSnapshotDigest: "d".repeat(64), providerReceipts: [], expiresAt: 100 });
    await core.preflightSyncFolderStop("lib", "root", {
      ...mutation,
      expectedBindingGeneration: 5
    });
    assert.match(recorded[0].url, /\/sync-folders\/root\/stop\/preflight$/);

    recorded.length = 0;
    mockFetch({ operationUuid, libraryUuid: "lib", rootUuid: "root", kind: "stop-sync", state: "running", phase: "reconciling-visibility", operationRevision: 3, cutoverCommitted: true, createdAt: 1, updatedAt: 1 });
    await core.commitSyncFolderStop("lib", "root", 43, {
      ...mutation,
      expectedBindingGeneration: 5,
      planUuid: "00000000-0000-7000-8000-000000000023"
    });
    assert.equal(recorded[0].headers["x-mangoo-context-revision"], "43");
    assert.match(recorded[0].url, /\/sync-folders\/root\/stop\/commit$/);

    recorded.length = 0;
    mockFetch({ operationUuid, libraryUuid: "lib", rootUuid: "root", kind: "relocate", state: "running", phase: "preflighting", operationRevision: 3, cutoverCommitted: false, createdAt: 1, updatedAt: 1 });
    await core.commandSyncFolderRelocation("lib", "root", operationUuid, "retry", 43, {
      ...mutation,
      expectedBindingGeneration: 5
    });

    assert.equal(recorded[0].headers["x-mangoo-context-revision"], "43");
    assert.match(recorded[0].url, /\/relocations\/00000000-0000-7000-8000-000000000020\/retry$/);
  });

  test("sync conflicts request only open items when paging the plugin panel", async () => {
    mockFetch({ items: [], nextCursor: null });
    await client().listLibrarySyncConflicts("library one", { openOnly: true, cursor: "head/1", limit: 5 });
    assert.match(recorded[0].url, /\/libraries\/library%20one\/sync\/conflicts\?openOnly=true&cursor=head%2F1&limit=5$/);
    assert.equal(recorded[0].method, "GET");
  });

  test("sync status uses background scheduling and diagnostics never alter context", async () => {
    mockFetch({ revision: 1, generatedAt: 1, schedulerState: "running", providers: [], libraries: [] });
    const core = client();
    await core.getSyncStatus();
    assert.match(recorded[0].url, /\/sync\/status$/);
    assert.equal(recorded[0].method, "GET");

    recorded.length = 0;
    mockFetch({ redacted: true });
    await core.exportLibrarySyncDiagnostics("library one");
    assert.match(recorded[0].url, /\/libraries\/library%20one\/sync\/diagnostics\/export$/);
    assert.equal(recorded[0].method, "POST");
  });

  test("blob helpers retain plain-text error bodies in CoreApiError", async () => {
    globalThis.fetch = (async () =>
      new Response("Core unavailable", {
        status: 503,
        headers: { "content-type": "text/plain" }
      })) as typeof fetch;
    await assert.rejects(() => client().getPreviewBlob(42), (error: Error) => {
      assert.equal(error.name, "CoreApiError");
      assert.equal((error as Error & { status?: number }).status, 503);
      assert.equal((error as Error & { body?: unknown }).body, "Core unavailable");
      return true;
    });
  });

  test("folder details, metadata, tags, and image transform forward signals and active context revision", async () => {
    const api = client();
    const details = {
      folderId: 12,
      rootId: 1,
      parentId: 2,
      name: "Photos",
      status: "active",
      mtime: 1000,
      icon: null,
      color: null,
      relativePath: "Photos",
      fullPath: "D:/Lib/Photos",
      directFileCount: 2,
      directMediaCount: 2,
      directSubfolderCount: 1,
      recursiveFileCount: 5,
      recursiveMediaCount: 4,
      recursiveSubfolderCount: 2,
      directSizeBytes: 2048,
      totalSizeBytes: 8192,
      coverFileId: 99,
      metadata: {
        folderId: 12,
        rating: 4,
        favorite: true,
        note: "Summer",
        tagIds: [3, 5],
        links: [{ url: "https://example.com", label: "Ref" }],
        updatedAt: 1234
      }
    };
    const controller = new AbortController();
    mockFetch(details, 200, { "x-mangoo-context-revision": "11" });
    assert.deepEqual(await api.getFolderDetails(12, controller.signal), details);
    assert.equal(recorded[0].method, "GET");
    assert.equal(recorded[0].url, `${BASE_URL}/folders/12/details`);
    assertBoundedFetchSignal(recorded[0].signal, controller.signal);

    mockFetch(details.metadata, 200, { "x-mangoo-context-revision": "11" });
    assert.deepEqual(await api.getFolderMetadata(12, controller.signal), details.metadata);
    assert.equal(recorded[1].method, "GET");
    assert.equal(recorded[1].url, `${BASE_URL}/folders/12/metadata`);

    mockFetch(details.metadata, 200, { "x-mangoo-context-revision": "11" });
    await api.updateFolderMetadata(12, { rating: 5, favorite: true, note: "Updated", links: [{ url: "https://example.com" }] });
    assert.equal(recorded[2].method, "PUT");
    assert.equal(recorded[2].url, `${BASE_URL}/folders/12/metadata`);
    assert.equal(recorded[2].headers["x-mangoo-context-revision"], "11");
    assert.deepEqual(JSON.parse(recorded[2].body!), { rating: 5, favorite: true, note: "Updated", links: [{ url: "https://example.com" }] });

    mockFetch({ folderId: 12, tagIds: [3, 8] }, 200, { "x-mangoo-context-revision": "11" });
    assert.deepEqual(await api.setFolderTags(12, [3, 8]), { folderId: 12, tagIds: [3, 8] });
    assert.equal(recorded[3].method, "PUT");
    assert.equal(recorded[3].url, `${BASE_URL}/folders/12/tags`);
    assert.equal(recorded[3].headers["x-mangoo-context-revision"], "11");
    assert.deepEqual(JSON.parse(recorded[3].body!), { tagIds: [3, 8] });

    const transformed = {
      id: 99,
      rootId: 1,
      folderId: 12,
      name: "pic.png",
      ext: "png",
      size: 4096,
      mtime: 2000,
      width: 600,
      height: 800
    };
    mockFetch(transformed, 200, { "x-mangoo-context-revision": "11" });
    assert.deepEqual(
      await api.transformImage(99, {
        rotation: 90,
        flipHorizontal: true,
        flipVertical: false,
        expectedContentVersion: "v1"
      }),
      transformed
    );
    assert.equal(recorded[4].method, "POST");
    assert.equal(recorded[4].url, `${BASE_URL}/media/99/image-transform`);
    assert.equal(recorded[4].headers["x-mangoo-context-revision"], "11");
    assert.deepEqual(JSON.parse(recorded[4].body!), {
      rotation: 90,
      flipHorizontal: true,
      flipVertical: false,
      expectedContentVersion: "v1"
    });
  });

  test("searchMedia serializes exclusion filters and root exclusion endpoints preserve context revision", async () => {
    const api = createCoreClient({ baseUrl: BASE_URL, sessionToken: "fixture-session" });
    mockFetch({ items: [], nextCursor: null, totalCount: 0 });
    await api.searchMedia({
      rootId: 3,
      excludedExtensions: ["psd", "tmp"],
      excludedFileTerms: ["_bak", "拷贝"],
      excludedFolderTerms: ["cache", "Art/Temp"],
      sort: "name_asc"
    });
    const searchUrl = new URL(recorded[0].url);
    assert.equal(searchUrl.pathname, "/api/search");
    assert.deepEqual(searchUrl.searchParams.getAll("excludeExtension"), ["psd", "tmp"]);
    assert.deepEqual(searchUrl.searchParams.getAll("excludeFile"), ["_bak", "拷贝"]);
    assert.deepEqual(searchUrl.searchParams.getAll("excludeFolder"), ["cache", "Art/Temp"]);

    const exclusionItem = {
      id: 10,
      rootId: 3,
      relativePath: ".moon",
      existsOnDisk: true,
      createdAt: 1700000000
    };
    mockFetch({ items: [exclusionItem] });
    assert.deepEqual(await api.listRootExclusions(3), { items: [exclusionItem] });
    assert.equal(recorded[1].method, "GET");
    assert.equal(recorded[1].url, `${BASE_URL}/roots/3/exclusions`);

    mockFetch({ items: [{ name: ".moon", relativePath: ".moon", excluded: true, hasChildren: true }] });
    await api.listRootExclusionCandidates(3, { parent: "Art/Sub" });
    assert.equal(recorded[2].method, "GET");
    const candUrl = new URL(recorded[2].url);
    assert.equal(candUrl.pathname, "/api/roots/3/exclusions/candidates");
    assert.equal(candUrl.searchParams.get("parent"), "Art/Sub");

    mockFetch({ item: exclusionItem, items: [exclusionItem], retiredFolders: 2, retiredFiles: 5 });
    await api.addRootExclusion(3, { path: ".moon" }, { contextRevision: 15 });
    assert.equal(recorded[3].method, "POST");
    assert.equal(recorded[3].url, `${BASE_URL}/roots/3/exclusions`);
    assert.equal(recorded[3].headers["x-mangoo-context-revision"], "15");
    assert.deepEqual(JSON.parse(recorded[3].body!), { path: ".moon" });

    mockFetch({ removed: exclusionItem, items: [], rescanQueued: true, taskId: 88 });
    await api.removeRootExclusion(3, 10, { contextRevision: 15 });
    assert.equal(recorded[4].method, "DELETE");
    assert.equal(recorded[4].url, `${BASE_URL}/roots/3/exclusions/10`);
    assert.equal(recorded[4].headers["x-mangoo-context-revision"], "15");
  });

  test("three-lane scheduler isolates interactive, metadata, and background requests", async () => {
    const requests = mockDeferredFetch();
    const api = client();

    // Fill the 2-slot metadata lane and verify a 3rd metadata call queues
    // while an interactive navigation call still starts immediately.
    const meta1 = api.getBrowseStatus({ rootId: 1 });
    const meta2 = api.getThumbnailCacheStats({}, { requestPriority: "metadata" });
    const meta3 = api.listTasks({ requestPriority: "metadata" });
    await waitForRequestCount(requests, 2);
    await flushMicrotasks();
    assert.equal(requests.length, 2, "3rd metadata request must wait for one of the 2 metadata slots");

    const interactive = api.listRoots({ requestPriority: "navigation" });
    await waitForRequestCount(requests, 3);
    assert.equal(requestPath(requests[2]!), "/api/roots", "interactive request must not wait behind metadata");

    // Resolve the interactive + metadata requests so we can verify metadata is
    // also isolated from a saturated 12-slot background/resource lane.
    requests[2]!.resolveJson({ items: [] });
    requests[0]!.resolveJson({ revision: 1, counting: false, orderedInventory: false, fileCount: 0, folderCount: 0 });
    requests[1]!.resolveJson({ cachedCount: 0, pendingCount: 0, failedCount: 0, activeBulkTaskCount: 0, totalBytes: 0, totalEligibleCount: 0, staleCount: 0 });
    await waitForRequestCount(requests, 4);
    requests[3]!.resolveJson({ items: [] });
    await Promise.all([meta1, meta2, meta3, interactive]);

    const bgStartIndex = requests.length;
    const bgPromises = Array.from({ length: CORE_RESOURCE_SLOT_COUNT + 1 }, (_, index) =>
      api.getThumbnail(index + 1, { requestPriority: "background" })
    );
    await waitForRequestCount(requests, bgStartIndex + CORE_RESOURCE_SLOT_COUNT);
    await flushMicrotasks();
    assert.equal(
      requests.length,
      bgStartIndex + CORE_RESOURCE_SLOT_COUNT,
      "13th background request must wait for one of the 12 background slots"
    );

    const metaWhileBgFull = api.getBrowseStatus({ rootId: 1 });
    await waitForRequestCount(requests, bgStartIndex + CORE_RESOURCE_SLOT_COUNT + 1);
    assert.equal(
      requestPath(requests.at(-1)!),
      "/api/browse/status",
      "metadata request must not wait behind saturated background slots"
    );

    requests.at(-1)!.resolveJson({ revision: 2, counting: false, orderedInventory: false, fileCount: 0, folderCount: 0 });
    await metaWhileBgFull;
    for (let i = bgStartIndex; i < bgStartIndex + CORE_RESOURCE_SLOT_COUNT; i += 1) {
      requests[i]!.resolveJson({
        fileId: i - bgStartIndex + 1,
        target: "grid_320",
        state: "pending",
        shortSidePx: 320,
        outputFormat: "image/webp",
        width: null,
        height: null,
        byteSize: null,
        servedBy: null,
        asset: null,
        error: null,
        updatedAt: null
      });
    }
    await waitForRequestCount(requests, bgStartIndex + CORE_RESOURCE_SLOT_COUNT + 2);
    requests.at(-1)!.resolveJson({
      fileId: CORE_RESOURCE_SLOT_COUNT + 1,
      target: "grid_320",
      state: "pending",
      shortSidePx: 320,
      outputFormat: "image/webp",
      width: null,
      height: null,
      byteSize: null,
      servedBy: null,
      asset: null,
      error: null,
      updatedAt: null
    });
    await Promise.all(bgPromises);
  });
});
