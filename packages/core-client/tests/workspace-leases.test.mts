import assert from "node:assert/strict";
import { test } from "node:test";
import { createCoreClient } from "../src/client.ts";

test("Desktop lease requests carry the private control only on the owner operations", async (t) => {
  const requests: Request[] = [];
  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(url, init));
    return Response.json({});
  });
  const client = createCoreClient({ baseUrl: "http://localhost/api", sessionToken: "ordinary" });
  const fence = { sessionId: "page", bootId: "boot", lifecycleEpoch: 3 };
  const pluginId = "com.mangoo.infinite-desktop";
  await client.openWorkspaceLease({ pluginId }, "private");
  await client.renewWorkspaceLease(fence, "private");
  await client.releaseWorkspaceLease({ ...fence, outcomes: [] }, "private");
  await client.getPendingWorkspaceLeases("private");
  await client.getWorkspaceReleaseStatus(pluginId);

  assert.deepEqual(requests.map((req) => req.method + " " + new URL(req.url).pathname), [
    "POST /api/host/workspace-leases/open", "POST /api/host/workspace-leases/renew",
    "POST /api/host/workspace-leases/release", "GET /api/host/workspace-leases/pending",
    "GET /api/host/workspace-leases/com.mangoo.infinite-desktop",
  ]);
  assert.ok(requests.every((req) => req.headers.get("x-mangoo-session") === "ordinary"));
  assert.deepEqual(requests.map((req) => req.headers.get("x-mangoo-desktop-control")), [
    "private", "private", "private", "private", null,
  ]);
  assert.deepEqual(await requests[1].json(), fence);
});
