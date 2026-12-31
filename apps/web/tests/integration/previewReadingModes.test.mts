import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createServer, type ViteDevServer } from "./viteTestServer.mts";

async function videoFixture(t: TestContext) {
  const base = fileURLToPath(new URL("../../../../.tmp/", import.meta.url));
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(`${base}preview-video-`);
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const clip = `${dir}/page.mp4`;
  await promisify(execFile)("ffmpeg", [
    "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=960x1440:rate=24", "-t", "6",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart", clip
  ], { windowsHide: true });
  return {
    name: "preview-video-fixture",
    configureServer(server: ViteDevServer) {
      server.middlewares.use((request, _response, next) => {
        if (request.url?.startsWith("/api/playback/")) request.url = `/@fs/${clip.replaceAll("\\", "/")}`;
        next();
      });
    }
  };
}

async function runPreviewScenario(t: TestContext, query = "") {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const plugins = query === "?video" ? [await videoFixture(t)] : [];
  const server = await createServer({ root, plugins, logLevel: "error", server: { host: "127.0.0.1", port: 0 } });
  t.after(() => server.close());
  await server.listen();
  const address = server.httpServer!.address();
  assert.ok(address && typeof address === "object");
  const electron = (await import("electron")).default as unknown as string;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(electron, [
    fileURLToPath(new URL("../fixtures/runOverlayLifecycle.mjs", import.meta.url)),
    `http://127.0.0.1:${address.port}/tests/fixtures/preview-reading-modes.html${query}`
  ], { cwd: root, env, windowsHide: true, timeout: 60000 });
  const marker = "OVERLAY_LIFECYCLE_RESULT:";
  const result = JSON.parse(stdout.slice(stdout.lastIndexOf(marker) + marker.length));
  assert.equal(result.ok, true, result.error);
  if (query === "?video") assert.deepEqual(result.modes, ["manga", "double-page"]);
  else assert.deepEqual(result.reads, [1, 1]);
}

it("keeps cached originals sharp and visible across reading modes and single-page navigation",
  t => runPreviewScenario(t));
it("eases manga page jumps, keeps scrubber drags direct and yields to wheel input",
  t => runPreviewScenario(t, "?jump"));
it("returns each reading mode to its thumbnails in place and fades out directly when switching directories",
  t => runPreviewScenario(t, "?exit"));
it("expands thumbnails into the full manga page and either selected page of a spread",
  t => runPreviewScenario(t, "?enter"));
it("moves both visible pages independently between manga and double-page layouts",
  t => runPreviewScenario(t, "?pair"));
it("zooms and drags the video canvas without toggling playback in manga and double-page layouts",
  t => runPreviewScenario(t, "?video"));
