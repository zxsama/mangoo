import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Exercise two independent HTTP clients and restart the real Core on the same
// isolated Host database. This never opens a Library or touches Windows apps.
const binary = path.resolve(process.argv[2] ?? path.join(process.env.CARGO_TARGET_DIR ?? "target", "debug", "mangoo-core.exe"));
const directory = await fs.mkdtemp(path.join(os.tmpdir(), "mangoo-workspace-core-"));
const ordinary = randomUUID();
const control = randomUUID();
const owner = randomUUID();
const plugin = "com.mangoo.infinite-desktop";
const workspace = "/host/workspace-leases/";
const pluginPath = "/plugins/" + plugin;
let core;
let base;
let closed;

async function verifyLocalRuntime(pid) {
  const reportPath = path.resolve(path.dirname(binary), "../../..", "windows-runtime-report.json");
  const report = await fs.readFile(reportPath, "utf8").then(JSON.parse).catch(error => {
    if (error.code === "ENOENT") return null; // Plain development Core has no packaged dependency report.
    throw error;
  });
  if (process.platform !== "win32" || !report) return;
  const imports = report.binaries.find(row => row.file === "resources/core/mangoo-core.exe").vcImports;
  const powershell = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const modules = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command",
    "[Diagnostics.Process]::GetProcessById(" + pid + ").Modules | ForEach-Object { $_.FileName }"],
    { encoding: "utf8", windowsHide: true, timeout: 8000 }).trim().split(/\r?\n/);
  for (const name of imports) {
    const location = path.join(path.dirname(binary), name).toLowerCase();
    assert.ok(modules.some(file => file.toLowerCase() === location), "Core must load its app-local " + name);
  }
  console.log("PASS: running Core loaded its packaged VC runtime", imports.join(", "));
}

async function start(helperReady) {
  const socket = net.createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = "127.0.0.1:" + socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  base = "http://" + address + "/api";
  core = spawn(binary, [], {
    windowsHide: true,
    stdio: "ignore",
    env: {
      ...process.env, MANGOO_HOST_DB_PATH: path.join(directory, "host.sqlite"),
      MANGOO_LIBRARIES_DIR: path.join(directory, "libraries"),
      MANGOO_PLUGINS_DIR: path.join(path.dirname(binary), "bundled-plugins"),
      MANGOO_CORE_ADDR: address, MANGOO_SESSION_TOKEN: ordinary, MANGOO_BASIC_AUTH: "",
      MANGOO_DESKTOP_OWNER_ID: owner, MANGOO_DESKTOP_CONTROL_TOKEN: control,
      MANGOO_DESKTOP_HELPER_READY: helperReady ? "1" : "0"
    }
  });
  closed = once(core, "exit");
  for (let attempt = 0; attempt < 150; attempt++) {
    if (core.exitCode !== null) throw Error("Isolated Core exited during startup");
    try {
      const response = await fetch(base + "/health", { headers: { "x-mangoo-session": ordinary } });
      if (response.ok) return;
    } catch {}
    await delay(100);
  }
  throw Error("Isolated Core startup timed out");
}

async function stop() {
  if (!core) return;
  core.kill();
  await closed;
  core = undefined;
}

async function api(endpoint, { method = "GET", privateControl = false, body, status = 200 } = {}) {
  const response = await fetch(base + endpoint, {
    method, signal: AbortSignal.timeout(5000),
    headers: { "x-mangoo-session": ordinary, "content-type": "application/json",
      ...(privateControl ? { "x-mangoo-desktop-control": control } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  assert.equal(response.status, status, method + " " + endpoint + " " + JSON.stringify(data));
  return data;
}
const post = (endpoint, body, status = 200, privateControl = true) =>
  api(endpoint, { method: "POST", privateControl, body, status });
const grants = (permissions) => api(pluginPath + "/grants", { method: "PUT", body: { permissions } });
const fence = ({ sessionId, bootId, lifecycleEpoch }) => ({ sessionId, bootId, lifecycleEpoch });

try {
  await start(true);
  await verifyLocalRuntime(core.pid);
  const initial = await api(pluginPath);
  assert.equal(initial.enabledIntent, false);
  const open = { pluginId: plugin, requestId: randomUUID() };
  await post(workspace + "open", open, 403);
  await post(pluginPath + "/enable", undefined, 200, false);
  await post(workspace + "open", open, 403);
  await grants(initial.requestedPermissions);
  await post(workspace + "open", open, 403, false);
  await api(workspace + "pending", { status: 403 });
  const lease = await post(workspace + "open", open);
  assert.equal(lease.ttlMs, 3000);
  assert.deepEqual(await post(workspace + "open", open), lease);
  const first = fence(lease);
  await post(workspace + "renew", first);
  await grants(initial.requestedPermissions.slice(0, 1));
  await post(workspace + "renew", first, 403);
  assert.equal((await api(pluginPath)).runtimeState, "stopping");
  assert.equal((await api(workspace + plugin)).pendingCount, 1);
  const cleanup = { ...first, outcomes: [{ objectId: "selected-1", status: "left-in-windows" }] };
  await post(workspace + "release", cleanup, 403, false);
  await stop();
  await start(true);
  assert.deepEqual((await api(workspace + "pending", { privateControl: true })).sessions, [first]);
  await grants(initial.requestedPermissions);
  await post(workspace + "renew", first, 409);
  await post(workspace + "open", {pluginId: plugin}, 409);
  const receipt = await post(workspace + "release", cleanup);
  assert.equal(receipt.pendingCount, 0);
  assert.deepEqual(receipt.lastRelease.outcomes, cleanup.outcomes);
  assert.deepEqual(await post(workspace + "release", cleanup), receipt);
  await post(workspace + "release", { ...first, outcomes: [] }, 409);
  const second = fence(await post(workspace + "open", { pluginId: plugin }));
  assert.notEqual(first.bootId, second.bootId);
  await post(workspace + "release", cleanup);
  await post(workspace + "renew", second);
  await post(pluginPath + "/disable", undefined, 200, false);
  assert.equal((await api(pluginPath)).runtimeState, "stopping");
  await post(workspace + "release", { ...second, outcomes: [] });
  assert.equal((await api(pluginPath)).runtimeState, "disabled");
  await stop();
  await start(false);
  assert.equal((await api(pluginPath)).runtimeState, "incompatible");
  await post(workspace + "open", { pluginId: plugin }, 403);
  console.log("PASS: no-Library Core workspace admission, private control, external grant revocation, restart, immutable receipts and missing helper");
} finally {
  await stop();
  await fs.rm(directory, { recursive: true, force: true, maxRetries: 5 });
}
