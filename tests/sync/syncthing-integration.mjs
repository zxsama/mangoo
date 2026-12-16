import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCoreClient } from "@mangoo/core-client/node";
import {
  createAndActivateManagedLibrary,
  managedLibraryHostEnv,
  resolveCoreBinary
} from "../../tools/dev/managed-library-harness.mjs";

const pluginId = "com.mangoo.syncthing";
const desktop = process.argv.includes("--desktop");
const root = path.resolve(import.meta.dirname, "../..");
const output = path.join(root, ".tmp/syncthing-integration");
await mkdir(output, { recursive: true });
const work = await mkdtemp(path.join(output, "run-"));
const cli = process.env.MANGOO_SYNCTHING_BINARY;
const children = [];
const peers = [];
const summary = { transport: cli ? "syncthing-loopback" : "shared-folder" };
console.log(path.relative(root, work));

async function port() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const n = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return n;
}

function launch(label, bin, args, env) {
  const child = spawn(bin, args, { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const row = { child, label, log: "" };
  children.push(row);
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (data) => {
      row.log = (row.log + data).slice(-120000);
    });
  return child;
}

async function until(label, read, accept, timeout = 60000) {
  let latest;
  const end = Date.now() + timeout;
  do {
    for (const { child, label: name } of children) assert.equal(child.exitCode, null, name + " exited");
    latest = await read();
    if (accept(latest)) return latest;
    await delay(300);
  } while (Date.now() < end);
  throw new Error(label + " timed out " + JSON.stringify(latest));
}

async function peer(tag) {
  const home = path.join(work, tag, "transport");
  const folder = path.join(work, tag, "share");
  await mkdir(folder, { recursive: true });
  execFileSync(cli, ["generate", "--home", home, "--no-port-probing"], { windowsHide: true, stdio: "pipe" });
  const config = await readFile(path.join(home, "config.xml"), "utf8");
  const id = config.match(/<device id="([^"]+)"/)[1];
  return { tag, home, folder, id, listen: await port(), gui: await port(), key: randomUUID(), config };
}

async function connect(local, remote) {
  let config = local.config;
  const address = "127.0.0.1:" + local.gui;
  for (const [name, value] of Object.entries({
    globalAnnounceEnabled: false,
    localAnnounceEnabled: false,
    relaysEnabled: false,
    natEnabled: false,
    startBrowser: false,
    urAccepted: -1,
    autoUpgradeIntervalH: 0,
    crashReportingEnabled: false,
    listenAddress: "tcp://127.0.0.1:" + local.listen
  })) {
    const tag = new RegExp("<" + name + ">[^<]*</" + name + ">");
    assert.ok(tag.test(config), "unexpected CLI configuration, missing " + name);
    config = config.replace(tag, "<" + name + ">" + value + "</" + name + ">");
  }
  const escaped = local.folder.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  config = config.replace(
    /<configuration[^>]*>/,
    (start) =>
      start +
      '<folder id="mangoo-test" label="test" type="sendreceive" path="' +
      escaped +
      '" rescanIntervalS="2" fsWatcherEnabled="true" fsWatcherDelayS="1" ignorePerms="true">' +
      '<device id="' +
      local.id +
      '"/><device id="' +
      remote.id +
      '"/></folder>' +
      '<device id="' +
      remote.id +
      '" name="peer"><address>tcp://127.0.0.1:' +
      remote.listen +
      "</address></device>"
  );
  await writeFile(path.join(local.home, "config.xml"), config);
  const env = { ...process.env, STGUIAPIKEY: local.key };
  launch(
    local.tag + "-syncthing",
    cli,
    [
      "serve",
      "--home",
      local.home,
      "--no-browser",
      "--no-upgrade",
      "--no-restart",
      "--gui-address",
      address,
      "--log-file",
      "-"
    ],
    env
  );
  local.rest = (url, method = "GET") =>
    fetch("http://" + address + "/rest/" + url, {
      method,
      headers: { "X-API-Key": local.key },
      signal: AbortSignal.timeout(3000)
    });
  peers.push(local);
  await until(
    "Syncthing startup",
    () =>
      local
        .rest("system/ping")
        .then((res) => res.ok)
        .catch(() => false),
    Boolean,
    15000
  );
}

async function start(tag) {
  const dir = path.join(work, tag);
  const token = randomUUID();
  const addr = "127.0.0.1:" + (await port());
  const baseUrl = "http://" + addr + "/api";
  const bin = resolveCoreBinary({ root });
  await mkdir(dir, { recursive: true });
  launch(tag + "-core", bin, [], {
    ...process.env,
    ...managedLibraryHostEnv(dir),
    MANGOO_SESSION_TOKEN: token,
    MANGOO_CORE_ADDR: addr,
    MANGOO_BASIC_AUTH: "",
    MANGOO_PARENT_PID: String(process.pid),
    MANGOO_SERVE_WEB: desktop && tag === "b" ? "1" : "0",
    MANGOO_WEB_DIR: path.join(root, "apps/web/dist"),
    MANGOO_ALLOWED_ORIGIN: "http://" + addr,
    MANGOO_PLUGINS_DIR: path.join(path.dirname(bin), "bundled-plugins"),
    MANGOO_PLUGIN_STATE_DIR: path.join(dir, "private")
  });
  const client = createCoreClient({ baseUrl, sessionToken: token });
  await until("Core startup", () => client.getActiveLibrary().catch(() => null), Boolean, 20000);
  return { tag, dir, token, baseUrl, client };
}

async function configure(host, folder, invalid) {
  const c = host.client;
  const plugin = await c.getPlugin(pluginId);
  assert.ok(plugin.requestedPermissions.some((p) => p.kind === "sync-folder"));
  assert.equal(plugin.enabledIntent, false);
  await c.enablePlugin(pluginId);
  await c.updatePluginGrants(pluginId, { permissions: plugin.requestedPermissions });
  const { revision } = await c.getPluginConfiguration(pluginId);
  async function save(folder) {
    const plan = await c.planPluginConfiguration(pluginId, { expectedRevision: revision, values: { folder } });
    return c.commitPluginConfiguration(pluginId, {
      planUuid: plan.planUuid,
      expectedRevision: revision,
      confirmed: true
    });
  }
  if (invalid)
    await assert.rejects(
      save(invalid),
      (error) => error.status === 400 && error.body?.code === "invalid_sync_folder"
    );
  const result = await save(folder);
  assert.equal(result.configured, true);
  const ready = await until(
    "provider access",
    () => c.getPlugin(pluginId),
    (p) => p.runtimeState === "ready" && p.authState === "authenticated",
    15000
  );
  assert.equal(ready.accountKind, null);
  console.log(host.tag, "ready");
  return ready.accountUuid;
}

try {
  let sourceShare, targetShare;
  if (cli) {
    const left = await peer("a"),
      right = await peer("b");
    await Promise.all([connect(left, right), connect(right, left)]);
    await until(
      "peer connection",
      () => left.rest("system/connections").then((r) => r.json()),
      (data) => data.connections?.[right.id]?.connected,
      30000
    );
    sourceShare = left.folder;
    targetShare = right.folder;
    summary.syncthing = execFileSync(cli, ["--version"], { windowsHide: true, encoding: "utf8" })
      .split(" ")
      .slice(0, 2)
      .join(" ");
  } else {
    sourceShare = targetShare = path.join(work, "shared");
    await mkdir(sourceShare);
  }
  const a = await start("a");
  const source = path.join(a.dir, "originals");
  await mkdir(source);
  const filename = "note.ts";
  const content = "export const text = 'Syncthing 验证';\n".repeat(256);
  await writeFile(path.join(source, filename), content);
  const created = await createAndActivateManagedLibrary({
    baseUrl: a.baseUrl,
    token: a.token,
    name: "共享素材",
    databasePath: path.join(a.dir, "catalog"),
    contentRoots: [{ path: source, createIfMissing: false }]
  });
  const id = created.library.libraryUuid;
  const client = a.client;
  const file = await until(
    "indexing",
    async () => (await client.listMedia()).items.find((f) => f.name === filename),
    Boolean
  );
  const active = await client.getActiveLibrary();
  await client.updateUserMetadata(file.id, { favorite: true, rating: 4 });
  const picture = new Blob(
    [
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64"
      )
    ],
    { type: "image/png" }
  );
  const cover = await client.setCustomThumbnail(file.id, picture, { contextRevision: active.contextRevision });
  assert.match(cover.customThumbnailVersion, /^[0-9a-f]{64}$/);
  assert.equal(cover.contentVersion, file.contentVersion);
  const accountUuid = await configure(a, sourceShare, source);
  const args = { providerId: pluginId, accountUuid };
  const preflight = await client.preflightLibrarySync(id, { ...args, remoteLibraryUuid: null });
  assert.ok(preflight.ok);
  const operation = await client.startLibrarySyncEnable(id, active.contextRevision, {
    ...args,
    preflightToken: preflight.preflightToken,
    operationUuid: randomUUID()
  });
  assert.notEqual(operation.state, "failed");
  const state = (h) => h.client.getSyncStatus().then((s) => s.libraries.find((l) => l.libraryUuid === id));
  await until(
    "publication",
    () => state(a),
    (s) => s?.lifecycle === "syncing" && s?.catalogReadiness === "ready"
  );
  console.log("published");
  const b = await start("b");
  const accountB = await configure(b, targetShare);
  const remote = await until(
    "remote discovery",
    () => b.client.listRemoteLibraries(),
    (page) => page.items.some((r) => r.libraryUuid === id && r.accountUuid === accountB && r.compatible),
    90000
  );
  assert.equal(remote.items.find((r) => r.libraryUuid === id).boundLocally, false);
  const inventory = await b.client.listRemoteLibraryRoots(accountB, id);
  const placementBase = path.join(b.dir, "restored");
  await mkdir(placementBase);
  const targetPath = path.join(placementBase, "originals");
  const entries = inventory.items.map((item) => ({
    rootUuid: item.rootUuid,
    expectedLogicalRevision: item.logicalRevision,
    expectedMaterializationFingerprint: item.materializationFingerprint,
    selected: true,
    targetPath
  }));
  console.log("discovered", entries.length, "roots");
  const spec = { accountUuid: accountB, libraryUuid: id, placementBase };
  const items = [
    entries.length
      ? { ...spec, restoreMode: "root-aware", inventoryFence: inventory.inventoryFence, roots: entries }
      : { ...spec, restoreMode: "legacy-library", name: "共享素材" }
  ];
  const prep = await b.client.preflightSyncRestore({ items });
  assert.equal(prep.ok, true, JSON.stringify(prep));
  let restoreUuid;
  if (desktop) {
    const { restoreFromDesktop } = await import("./syncthing-restore-ui.mjs");
    restoreUuid = await restoreFromDesktop({
      root,
      host: b,
      libraryUuid: id,
      placementBase,
      debugPort: await port(),
      launch,
      until
    });
    summary.firstRunRestore = true;
  } else {
    const restored = await b.client.startSyncRestore({
      items,
      preflightToken: prep.preflightToken,
      operationUuid: randomUUID()
    });
    restoreUuid = restored.items[0].restoreUuid;
  }
  const plan = await until(
    "catalog and media restore",
    () => b.client.getSyncRestore(restoreUuid),
    (p) => p.catalogReady && p.mediaItemsDone >= 1,
    90000
  );
  const readback = await readFile(path.join(plan.contentPaths[0] ?? targetPath, filename), "utf8");
  assert.equal(readback, content);
  const context = await b.client.getActiveLibrary();
  if (context.library?.libraryUuid !== id) await b.client.activateLibrary(id, context.contextRevision);
  const secondFile = await until(
    "restored item",
    async () => (await b.client.listMedia()).items.find((f) => f.name === filename),
    Boolean
  );
  assert.equal(secondFile.customThumbnailVersion, cover.customThumbnailVersion);
  const restoredCover = await b.client.getThumbnailBlob(secondFile.id, "grid_320", {
    version: cover.customThumbnailVersion
  });
  assert.equal(
    createHash("sha256")
      .update(Buffer.from(await restoredCover.arrayBuffer()))
      .digest("hex"),
    cover.customThumbnailVersion
  );
  const metadata = await b.client.getUserMetadata(secondFile.id);
  assert.equal(metadata.favorite, true);
  assert.equal(metadata.rating, 4);
  const receiverContext = await b.client.getActiveLibrary();
  await b.client.pauseLibrarySync(id, receiverContext.contextRevision, { operationUuid: randomUUID() });
  assert.equal((await state(b)).lifecycle, "paused");
  await b.client.resumeLibrarySync(id, receiverContext.contextRevision, { operationUuid: randomUUID() });
  await b.client.updateUserMetadata(secondFile.id, { rating: 5, note: "另一台设备的备注" });
  await b.client.resetCustomThumbnail(secondFile.id, { contextRevision: receiverContext.contextRevision });
  await until(
    "bidirectional metadata",
    () => client.getUserMetadata(file.id),
    (row) => row.rating === 5 && row.note === "另一台设备的备注" && row.favorite === true,
    60000
  );
  await until(
    "custom cover reset",
    async () => (await client.listMedia()).items.find((item) => item.id === file.id),
    (row) => row && !row.customThumbnailVersion
  );
  summary.customCoverAndReset = true;
  summary.reverseChange = true;
  const sharedFiles = await readdir(sourceShare, { recursive: true });
  assert.ok(!sharedFiles.some((name) => /\.sqlite(?:-|$)|\.db$|\.upload$/.test(name)));
  summary.objects = sharedFiles.filter((name) => name.endsWith(".mgo")).length;
  summary.restored = plan.mediaItemsDone;
  summary.metadata = { favorite: metadata.favorite, rating: metadata.rating };
  await writeFile(path.join(work, "result.json"), JSON.stringify(summary, null, 2));
  console.log(summary);
} catch (error) {
  console.error(error.body ?? error.message);
  throw error;
} finally {
  await Promise.allSettled(peers.map((p) => p.rest("system/shutdown", "POST")));
  for (const { child, label, log } of children) {
    if (child.exitCode === null) child.kill();
    await writeFile(path.join(work, label + ".log"), log);
  }
}
