import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createServer } from "./viteTestServer.mts";

test("conflict comparison retries, preserves local text, fences choices and locks pending dismissal", async () => {
  const scratch = fileURLToPath(new URL("../../../../.tmp/notebook-conflict/", import.meta.url));
  const server = await createServer({ root: fileURLToPath(new URL("../../", import.meta.url)),
    cacheDir: scratch + "vite", logLevel: "error", server: { host: "127.0.0.1", port: 0 } });
  try {
    await server.listen();
    const address = server.httpServer!.address();
    assert.ok(address && typeof address === "object");
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const electron = (await import("electron")).default as unknown as string;
    const { stdout } = await promisify(execFile)(electron, [
      fileURLToPath(new URL("../fixtures/runOverlayLifecycle.mjs", import.meta.url)),
      `http://127.0.0.1:${address.port}/tests/fixtures/notebook-conflict.html`,
    ], { cwd: fileURLToPath(new URL("../../", import.meta.url)), env, windowsHide: true, timeout: 40000 });
    const marker = "OVERLAY_LIFECYCLE_RESULT:";
    const result = JSON.parse(stdout.slice(stdout.lastIndexOf(marker) + marker.length));
    assert.equal(result.ok, true, result.error);
  } finally {
    await server.close();
  }
});
