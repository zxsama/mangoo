import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { assertCoreTrust, assertSelectedInventory, currentPlatform, DEFAULT_PLUGIN_IDS, HOST_ENGINE_PLUGIN_IDS, INFINITE_DESKTOP_PLUGIN_ID, FAKE_PLUGIN_ID, IMAGE_VIEWER_PLUGIN_ID, PPM_PLUGIN_ID, SYNCTHING_PLUGIN_ID, INVENTORY_FILE, MAX_UI_DOCUMENT_BYTES, parsePluginArgs, readInventory, renderTrust, sha256, stageArtifacts, validateArtifact, validateSelection } from "./plugin-artifacts.mjs";

import { runtimeReport, verifyWindowsRuntimes } from "./windows-release.mjs";
import { dragFilename, helperDirectory, helperFilename, readDesktopHelper } from "./infinite-desktop-helper.mjs";

const platform = currentPlatform();
const entry = platform === "windowsX64" ? "bin/provider.exe" : "bin/provider";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mangoo-artifact-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function artifact(root, id = "com.example.storage", change = {}) {
  const dir = path.join(root, id);
  const bytes = Buffer.from(`fixture:${id}`);
  const manifest = { manifestVersion: 2, id, name: "Fixture", version: "1.2.3", engine: "process",
    entry: { [platform]: entry }, integrity: { sha256: sha256(bytes) },
    rpc: JSON.parse(fs.readFileSync(new URL("../../contracts/plugins/fixtures/valid-ui-provider-v2.json", import.meta.url), "utf8")).rpc,
    activationEvents: ["sync-enabled"], requestedPermissions: [], ...change };
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, entry), bytes);
  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify(manifest));
  return dir;
}

function hostArtifact(root, change = {}, id = IMAGE_VIEWER_PLUGIN_ID) {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = { ...JSON.parse(fs.readFileSync(new URL(`../../bundled-plugins/${id}/plugin.template.json`, import.meta.url), "utf8")), ...change };
  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify(manifest));
  return dir;
}

function decoderFields() {
  const { rpc, activationEvents, requestedPermissions } = JSON.parse(fs.readFileSync(new URL("../../contracts/plugins/fixtures/valid-file-decoder-v2.json", import.meta.url), "utf8"));
  return { rpc, activationEvents, requestedPermissions };
}

function syncthingArtifact(root) {
  const { rpc, activationEvents, requestedPermissions, contributions } = JSON.parse(fs.readFileSync(new URL("../../bundled-plugins/com.mangoo.syncthing/plugin.template.json", import.meta.url), "utf8"));
  return validateArtifact(artifact(root, SYNCTHING_PLUGIN_ID, { rpc, activationEvents, requestedPermissions, contributions }));
}

test("default selection stages all built-in plugins and removes stale generated artifacts", (t) => {
  const root = fixture(t);
  const fake = validateArtifact(artifact(root, FAKE_PLUGIN_ID));
  const ppm = validateArtifact(artifact(root, PPM_PLUGIN_ID, decoderFields()));
  const syncthing = syncthingArtifact(root);
  const builtins = [fake, ppm, syncthing, ...HOST_ENGINE_PLUGIN_IDS.map((id) => validateArtifact(hostArtifact(root, {}, id)))];
  const external = validateArtifact(artifact(root));
  const targetRoot = path.join(root, "target");
  stageArtifacts({ targetRoot, profile: "debug", artifacts: [...builtins, external] });
  const stale = path.join(targetRoot, "debug", "bundled-plugins", external.row.id);
  assert.equal(fs.existsSync(stale), true);
  stageArtifacts({ targetRoot, profile: "debug", artifacts: builtins });
  assert.equal(fs.existsSync(stale), false);
  const inventory = readInventory(path.join(targetRoot, "debug", "bundled-plugins"));
  assert.deepEqual(inventory.plugins.map((row) => row.id), DEFAULT_PLUGIN_IDS);
  assertSelectedInventory(inventory, []);
  assert.throws(() => assertSelectedInventory(inventory, [external]), /explicitly selected/);
  assert.equal(fs.existsSync(path.join(external.root, entry)), true);
  const backup = fs.readdirSync(path.join(targetRoot, "debug")).find((name) => name.startsWith(".bundled-plugins-backup-"));
  const previous = readInventory(path.join(targetRoot, "debug", backup, "previous"));
  assert.deepEqual(previous.plugins.map((row) => row.id).sort(), [external.row.id, ...DEFAULT_PLUGIN_IDS].sort());
});

test("Windows release cache rejects missing or changed app-local runtime dependencies", (t) => {
  const root = fixture(t);
  const unpacked = path.join(root, "win-unpacked");
  const directory = path.join(unpacked, "resources", "core");
  fs.mkdirSync(directory, { recursive: true });
  const bytes = Buffer.from("signed runtime fixture");
  const file = { file: "resources/core/vcruntime140.dll", sha256: sha256(bytes), imports: [] };
  const report = { schemaVersion: 1, binaries: [{ file: "resources/core/mangoo-core.exe", vcImports: ["vcruntime140.dll"] }], files: [] };
  const writeReport = () => fs.writeFileSync(path.join(root, runtimeReport), JSON.stringify(report));
  writeReport();
  assert.throws(() => verifyWindowsRuntimes(unpacked), /unresolved/);
  report.files.push(file);
  writeReport();
  assert.throws(() => verifyWindowsRuntimes(unpacked));
  const destination = path.join(unpacked, file.file);
  fs.writeFileSync(destination, bytes);
  verifyWindowsRuntimes(unpacked);
  fs.appendFileSync(destination, "changed");
  assert.throws(() => verifyWindowsRuntimes(unpacked), /changed/);
});

test("desktop helper inventory rejects missing, changed and mismatched resources", (t) => {
  const profile = fixture(t);
  const directory = path.join(profile, helperDirectory);
  const file = path.join(directory, helperFilename);
  const manifestPath = path.join(directory, "inventory.json");
  const bytes = Buffer.from("desktop helper fixture");
  const drag = path.join(directory, dragFilename);
  const moduleBytes = Buffer.from("host drag fixture");
  const metadata = { protocolVersion: 1, platform: "windowsX64", sha256: sha256(bytes), dragSha256: sha256(moduleBytes) };
  assert.throws(() => readDesktopHelper(profile));
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(file, bytes);
  fs.writeFileSync(manifestPath, JSON.stringify(metadata));
  assert.throws(() => readDesktopHelper(profile));
  fs.writeFileSync(drag, bytes);
  assert.throws(() => readDesktopHelper(profile), /digest/);
  fs.writeFileSync(drag, moduleBytes);
  assert.deepEqual(readDesktopHelper(profile), metadata);
  fs.writeFileSync(manifestPath, JSON.stringify({ ...metadata, protocolVersion: 2 }));
  assert.throws(() => readDesktopHelper(profile), /protocol/);
  fs.writeFileSync(manifestPath, JSON.stringify(metadata));
  fs.appendFileSync(file, "changed");
  assert.throws(() => readDesktopHelper(profile), /digest/);
});

test("infinite desktop has a manifest-only Windows x64 artifact and selected-object permissions", (t) => {
  const dir = hostArtifact(fixture(t), {}, INFINITE_DESKTOP_PLUGIN_ID);
  const item = validateArtifact(dir, "windowsX64");
  assert.equal(item.row.engine, "host");
  assert.throws(() => validateArtifact(dir, "linuxX64"), /Windows x64/);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "plugin.json"), "utf8"));
  assert.deepEqual(manifest.requestedPermissions, [
    { kind: "desktop-windows", scope: "user-selected" }, { kind: "desktop-launch", scope: "user-selected" }
  ]);
  const alias = { ...manifest, id: "com.example.workspace" };
  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify(alias));
  assert.throws(() => validateArtifact(dir, "windowsX64"), /schema/);
  manifest.requestedPermissions[0].scope = "all";
  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify(manifest));
  assert.throws(() => validateArtifact(dir, "windowsX64"), /schema/);
});

test("host-engine artifacts are exactly a schema-valid manifest pinned with the no-executable marker", (t) => {
  const root = fixture(t);
  const viewer = validateArtifact(hostArtifact(root));
  assert.deepEqual(Object.keys(viewer.row), ["id", "version", "platform", "engine", "manifestSha256"]);
  assert.equal(viewer.row.engine, "host");
  const output = path.join(root, "target", "debug", "bundled-plugins");
  stageArtifacts({ targetRoot: path.join(root, "target"), profile: "debug", artifacts: [viewer] });
  assert.deepEqual(fs.readdirSync(path.join(output, IMAGE_VIEWER_PLUGIN_ID)), ["plugin.json"]);
  const trust = renderTrust([viewer.row]);
  assert.match(trust, /"com.mangoo.image-viewer"/);
  assert.match(trust, /"engine": "host"/);
  assert.ok(!trust.includes('"sha256"'));
  // Extra files, process fields and contributions are rejected.
  fs.writeFileSync(path.join(viewer.root, "extra.js"), "x");
  assert.throws(() => validateArtifact(viewer.root), /outside the current inventory/);
  fs.rmSync(path.join(viewer.root, "extra.js"));
  const withEntry = fixture(t);
  assert.throws(() => validateArtifact(hostArtifact(withEntry, { entry: { [platform]: entry } })), /must not declare entry/);
  const withPermission = fixture(t);
  assert.throws(() => validateArtifact(hostArtifact(withPermission, { requestedPermissions: [{ kind: "temp-storage", maxBytes: 1 }] })), /schema/);
  // A process row can never borrow the host marker.
  assert.throws(() => renderTrust([{ ...viewer.row, engine: undefined, sha256: "0".repeat(64) }]), /invalid plugin trust row/);
});

test("explicit artifact selection preserves exact identity, platform, executable and manifest hashes", (t) => {
  const root = fixture(t);
  const fake = validateArtifact(artifact(root, FAKE_PLUGIN_ID));
  const ppm = validateArtifact(artifact(root, PPM_PLUGIN_ID, decoderFields()));
  const external = validateArtifact(artifact(root));
  const host = HOST_ENGINE_PLUGIN_IDS.map((id) => validateArtifact(hostArtifact(root, {}, id)));
  const inventory = stageArtifacts({ targetRoot: path.join(root, "target"), profile: "release", artifacts: [external, fake, ppm, syncthingArtifact(root), ...host] });
  const loaded = readInventory(path.join(root, "target", "release", "bundled-plugins"));
  assert.deepEqual(loaded, inventory);
  assertSelectedInventory(loaded, [external]);
  const trust = renderTrust(loaded.plugins);
  assert.ok(trust.startsWith("MANGOO-BUNDLED-TRUST-V1\0"));
  assert.match(trust, /"com.example.storage"/);
  assert.match(trust, /"1.2.3"/);
  assert.ok(trust.includes(platform));
  for (const row of loaded.plugins) {
    assert.match(row.manifestSha256, /^[a-f0-9]{64}$/);
    assert.ok(trust.includes(row.manifestSha256));
    if (row.engine !== "host") assert.ok(trust.includes(row.sha256));
  }
  const changed = { ...external, row: { ...external.row, manifestSha256: "0".repeat(64) } };
  assert.throws(() => assertSelectedInventory(loaded, [changed]), /selected artifact changed/);
  assert.throws(() => assertSelectedInventory(loaded, []), /explicitly selected/);
});

test("malformed identity, version, hash and current-platform entries fail before staging", (t) => {
  const root = fixture(t);
  const invalid = [
    [{ id: "../outside" }, /plugin id/],
    [{ id: `com.${"a".repeat(255)}` }, /plugin id/],
    [{ version: '1.2.3";invalid' }, /plugin version/],
    [{ version: "1.2.3-01" }, /plugin version/],
    [{ integrity: { sha256: "0".repeat(63) } }, /plugin sha256/],
    [{ integrity: { sha256: "0".repeat(64) } }, /does not match/],
    [{ entry: {} }, /relative path/],
    ...["../provider", "bin/../../provider", "C:/provider.exe", "/provider", "bin/provider:stream", "bin/../provider", "bin/./provider", "bin/provider. ", "plugin.json", `bin/${"界".repeat(171)}`].map((value) => [{ entry: { [platform]: value } }, /relative path|metadata/]),
  ];
  for (const [change, error] of invalid) assert.throws(() => validateArtifact(artifact(root, "com.example.storage", change)), error);
});

test("duplicate IDs and incomplete external CLI arguments are rejected", (t) => {
  const root = fixture(t);
  const selected = validateArtifact(artifact(root));
  assert.throws(() => validateSelection([selected, selected]), /duplicate plugin id/);
  const fake = validateArtifact(artifact(root, FAKE_PLUGIN_ID));
  assert.throws(() => assertSelectedInventory({ plugins: [fake.row] }, [fake]), /duplicate plugin id/);
  assert.throws(() => parsePluginArgs(["--external-plugin"]), /incomplete/);
  assert.throws(() => parsePluginArgs(["--external-plugin", "--release"]), /incomplete/);
  assert.throws(() => parsePluginArgs(["--unexpected"]), /unknown/);
  assert.equal(parsePluginArgs(["--release-profile", "--external-plugin", root, "--external-plugin", root]).externalPlugins.length, 2);
  assert.throws(() => currentPlatform("win32", "arm64"), /unsupported/);
});

test("junction input, entry and generated output cannot escape their roots", (t) => {
  const root = fixture(t);
  const original = artifact(root);
  const linkedRoot = path.join(root, "linked");
  fs.symlinkSync(original, linkedRoot, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => validateArtifact(linkedRoot), /symlink or junction/);
  const nested = artifact(root, "com.example.nested");
  fs.rmSync(path.join(nested, "bin"), { recursive: true });
  fs.symlinkSync(path.join(original, "bin"), path.join(nested, "bin"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => validateArtifact(nested), /symlink or junction/);
  const targetRoot = path.join(root, "target");
  fs.mkdirSync(path.join(targetRoot, "debug"), { recursive: true });
  fs.symlinkSync(original, path.join(targetRoot, "debug", "bundled-plugins"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => stageArtifacts({ targetRoot, profile: "debug", artifacts: [validateArtifact(original)] }), /symlink or junction/);
  assert.equal(fs.existsSync(path.join(original, entry)), true);
});

test("inventory rejects changed executable, changed manifest, missing and extra artifacts", (t) => {
  const root = fixture(t);
  const fake = validateArtifact(artifact(root, FAKE_PLUGIN_ID));
  const targetRoot = path.join(root, "target");
  const output = path.join(targetRoot, "debug", "bundled-plugins");
  const reset = () => stageArtifacts({ targetRoot, profile: "debug", artifacts: [fake] });
  reset();
  fs.writeFileSync(path.join(output, FAKE_PLUGIN_ID, entry), "modified");
  assert.throws(() => readInventory(output), /does not match/);
  reset();
  fs.appendFileSync(path.join(output, FAKE_PLUGIN_ID, "plugin.json"), " ");
  assert.throws(() => readInventory(output), /stale plugin inventory/);
  reset();
  fs.mkdirSync(path.join(output, "com.example.stale"));
  assert.throws(() => readInventory(output), /outside the current inventory/);
  reset();
  fs.rmSync(path.join(output, INVENTORY_FILE));
  assert.throws(() => readInventory(output), /ENOENT/);
});

test("inventory rejects duplicate rows and unlisted nested payloads", (t) => {
  const root = fixture(t);
  const fake = validateArtifact(artifact(root, FAKE_PLUGIN_ID));
  const targetRoot = path.join(root, "target");
  const output = path.join(targetRoot, "debug", "bundled-plugins");
  const inventory = stageArtifacts({ targetRoot, profile: "debug", artifacts: [fake] });
  fs.writeFileSync(path.join(output, INVENTORY_FILE), JSON.stringify({ ...inventory, plugins: [fake.row, fake.row] }));
  assert.throws(() => readInventory(output), /duplicate plugin id/);
  fs.writeFileSync(path.join(output, INVENTORY_FILE), JSON.stringify(inventory));
  fs.writeFileSync(path.join(output, FAKE_PLUGIN_ID, "bin", "unlisted"), "extra");
  assert.throws(() => readInventory(output), /outside the current inventory/);
});

test("staging rejects contained inputs and unknown existing output without changing files", (t) => {
  const root = fixture(t);
  const fake = validateArtifact(artifact(root, FAKE_PLUGIN_ID));
  const targetRoot = path.join(root, "target");
  const output = path.join(targetRoot, "debug", "bundled-plugins");
  const inventory = stageArtifacts({ targetRoot, profile: "debug", artifacts: [fake] });
  assert.throws(() => stageArtifacts({ targetRoot, profile: "debug", artifacts: [validateArtifact(path.join(output, FAKE_PLUGIN_ID))] }), /input must be outside/);
  assert.deepEqual(readInventory(output), inventory);
  const unknown = path.join(output, "notes.txt");
  fs.writeFileSync(unknown, "preserve");
  assert.throws(() => stageArtifacts({ targetRoot, profile: "debug", artifacts: [fake] }), /unexpected file/);
  assert.equal(fs.readFileSync(unknown, "utf8"), "preserve");
  assert.equal(fs.readFileSync(path.join(output, INVENTORY_FILE), "utf8"), `${JSON.stringify(inventory, null, 2)}\n`);
});

test("an identical fully validated inventory reuses its directory and exact trust bytes", (t) => {
  const root = fixture(t);
  const fake = validateArtifact(artifact(root, FAKE_PLUGIN_ID));
  const targetRoot = path.join(root, "target");
  const output = path.join(targetRoot, "debug", "bundled-plugins");
  const stage = () => stageArtifacts({ targetRoot, profile: "debug", artifacts: [fake] });
  const expected = stage();
  const temporary = t.mock.method(fs, "mkdtempSync", () => { throw Error("unexpected generation"); });
  assert.deepEqual(stage(), expected);
  assert.equal(temporary.mock.callCount(), 0);
  temporary.mock.restore();
  // The Cargo trust envelope contains the JSON file byte-for-byte.
  fs.writeFileSync(path.join(output, INVENTORY_FILE), JSON.stringify(expected));
  stage();
  assert.equal(fs.readFileSync(path.join(output, INVENTORY_FILE), "utf8"), JSON.stringify(expected, null, 2) + "\n");
});

test("transient rename contention during backup, publication and rollback is retried", (t) => {
  const root = fixture(t);
  const fake = validateArtifact(artifact(root, FAKE_PLUGIN_ID));
  const external = validateArtifact(artifact(root));
  const targetRoot = path.join(root, "target");
  const output = path.join(targetRoot, "debug", "bundled-plugins");
  const stage = artifacts => stageArtifacts({ targetRoot, profile: "debug", artifacts });
  stage([fake]);
  const rename = fs.renameSync;
  const blocked = new Set();
  let rejectPublication = false;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (rejectPublication && String(from).includes(".bundled-plugins-stage-")) throw Error("unrecoverable publish failure");
    if (!blocked.has(from)) {
      blocked.add(from);
      throw Object.assign(Error("temporary handle"), { code: process.platform === "win32" ? "EPERM" : "EBUSY" });
    }
    return rename(from, to);
  });
  const published = stage([fake, external]);
  assert.deepEqual(readInventory(output), published);
  assert.equal(blocked.size, 2);
  rejectPublication = true;
  assert.throws(() => stage([fake]), /unrecoverable publish failure/);
  assert.deepEqual(readInventory(output), published);
  assert.equal(blocked.size, 3);
});

test("write and swap failures preserve the last usable generated inventory", (t) => {
  const root = fixture(t);
  const fake = validateArtifact(artifact(root, FAKE_PLUGIN_ID));
  const external = validateArtifact(artifact(root));
  const targetRoot = path.join(root, "target");
  const output = path.join(targetRoot, "debug", "bundled-plugins");
  const inventory = stageArtifacts({ targetRoot, profile: "debug", artifacts: [fake] });
  const write = fs.writeFileSync;
  const writeMock = t.mock.method(fs, "writeFileSync", (file, ...args) => {
    if (String(file).includes(".bundled-plugins-stage-") && path.basename(file) === INVENTORY_FILE) throw new Error("simulated write failure");
    return write(file, ...args);
  });
  assert.throws(() => stageArtifacts({ targetRoot, profile: "debug", artifacts: [fake, external] }), /simulated write failure/);
  writeMock.mock.restore();
  assert.deepEqual(readInventory(output), inventory);
  const rename = fs.renameSync;
  const renameMock = t.mock.method(fs, "renameSync", (from, to) => {
    if (String(from).includes(".bundled-plugins-stage-") && to === output) throw new Error("simulated swap failure");
    return rename(from, to);
  });
  assert.throws(() => stageArtifacts({ targetRoot, profile: "debug", artifacts: [fake, external] }), /simulated swap failure/);
  renameMock.mock.restore();
  assert.deepEqual(readInventory(output), inventory);
  assert.equal(fs.readdirSync(path.dirname(output)).some((name) => name.startsWith(".bundled-plugins-stage-")), false);
});

test("Linux manifests cannot be staged under a normalized path different from their entry", (t) => {
  const root = fixture(t);
  const source = artifact(root, "com.example.storage", { entry: { linuxX64: "bin\\provider" } });
  assert.throws(() => validateArtifact(source, "linuxX64"), /forward slashes/);
  assert.throws(() => validateArtifact(source, "unsupported"), /unsupported plugin platform/);
});

test("interleaved debug and release staging bind each Core to the inventory in its own target profile", (t) => {
  const root = fixture(t);
  const fake = validateArtifact(artifact(root, FAKE_PLUGIN_ID));
  const external = validateArtifact(artifact(root));
  const targetRoot = path.join(root, "custom target");
  const stage = (profile, artifacts) => stageArtifacts({ targetRoot, profile, artifacts });
  const debug = stage("debug", [fake]);
  const release = stage("release", [fake, external]);
  const fakeCore = path.join(root, "fixture-core");
  // Use the staged bytes in the same envelope layout as the Cargo build script.
  const compiled = profile => Buffer.concat([Buffer.from("binary-MANGOO-BUNDLED-TRUST-V1\0"),
    fs.readFileSync(path.join(targetRoot, profile, "bundled-plugins", INVENTORY_FILE)), Buffer.from("\0END-MANGOO-BUNDLED-TRUST-tail")]);
  fs.writeFileSync(fakeCore, compiled("release"));
  assert.doesNotThrow(() => assertCoreTrust(fakeCore, release));
  assert.throws(() => assertCoreTrust(fakeCore, debug), /does not contain/);
  stage("debug", [external]);
  assert.doesNotThrow(() => assertCoreTrust(fakeCore, readInventory(path.join(targetRoot, "release/bundled-plugins"))));
  fs.writeFileSync(fakeCore, compiled("debug"));
  assert.throws(() => assertCoreTrust(fakeCore, release), /does not contain/);
});

function uiArtifact(root, bytes = Buffer.from("<!doctype html><script>window.fixture = true</script>"), changeUi = {}, change = {}) {
  const ui = { apiVersion: 1, entry: "ui/index.html", sha256: sha256(bytes), views: [{ id: "settings", title: "Settings", slot: "library-settings" }], ...changeUi };
  const source = artifact(root, "com.example.ui", { requestedPermissions: [{ kind: "host-ui", operations: ["core-api"] }], contributions: { configuration: [], authentication: null, presentation: null, primaryCredential: null, ui }, ...change });
  fs.mkdirSync(path.join(source, "ui"), { recursive: true });
  fs.writeFileSync(path.join(source, "ui/index.html"), bytes);
  return source;
}

test("UI inventory copies exact document and detects tamper and self-declared replacement", (t) => {
  const root = fixture(t);
  const external = validateArtifact(uiArtifact(root));
  const targetRoot = path.join(root, "target");
  const inventory = stageArtifacts({ targetRoot, profile: "debug", artifacts: [external] });
  const output = path.join(targetRoot, "debug/bundled-plugins");
  const staged = path.join(output, external.row.id);
  assert.deepEqual(readInventory(output), inventory);
  assert.deepEqual(fs.readFileSync(path.join(staged, "ui/index.html")), external.uiBytes);
  fs.writeFileSync(path.join(staged, "ui/index.html"), "changed");
  assert.throws(() => readInventory(output), /UI sha256/);
  const manifest = JSON.parse(external.manifestBytes);
  manifest.contributions.ui.sha256 = sha256(Buffer.from("changed"));
  fs.writeFileSync(path.join(staged, "plugin.json"), JSON.stringify(manifest));
  assert.throws(() => readInventory(output), /stale plugin inventory/);
  const substituted = validateArtifact(staged);
  assert.notEqual(renderTrust([external.row]), renderTrust([substituted.row]));
});

test("notification-center view survives artifact staging and inventory validation", (t) => {
  const root = fixture(t);
  const views = [{ id: "status", title: "Status", slot: "notification-center" }];
  const external = validateArtifact(uiArtifact(root, undefined, { views }));
  const targetRoot = path.join(root, "target");
  const inventory = stageArtifacts({ targetRoot, profile: "debug", artifacts: [external] });
  const output = path.join(targetRoot, "debug/bundled-plugins");
  assert.deepEqual(readInventory(output), inventory);
  const staged = JSON.parse(fs.readFileSync(path.join(output, external.row.id, "plugin.json"), "utf8"));
  assert.deepEqual(staged.contributions.ui.views, views);
});

test("UI declarations reject unknown, duplicate, oversized, ungranted and escaping input", (t) => {
  const root = fixture(t);
  for (const change of [
    { apiVersion: 2 }, { unknown: true }, { sha256: "0".repeat(64) }, { views: [] },
    { views: [{ id: "settings", title: "A", slot: "root-menu" }, { id: "settings", title: "B", slot: "library-menu" }] },
    { views: [{ id: "settings", title: "A", slot: "unknown" }] },
    ...["../ui/index.html", "/ui/index.html", "ui\\index.html", "ui/index.html:stream", "ui./index.html", "ui/./index.html"].map((entry) => ({ entry })),
  ]) assert.throws(() => validateArtifact(uiArtifact(root, undefined, change)), /plugin UI/);
  assert.throws(() => validateArtifact(uiArtifact(root, undefined, {}, { requestedPermissions: [] })), /permission/);
  assert.throws(() => validateArtifact(uiArtifact(root, undefined, {}, { requestedPermissions: [{ kind: "host-ui", operations: ["core-api", "unknown"] }] })), /permission/);
  assert.throws(() => validateArtifact(uiArtifact(root, Buffer.alloc(MAX_UI_DOCUMENT_BYTES + 1))), /bounded/);
  assert.throws(() => validateArtifact(uiArtifact(root, Buffer.from([0xff]))), /encoded data/);
  const source = uiArtifact(root);
  fs.writeFileSync(path.join(source, "extra.js"), "unlisted");
  assert.throws(() => validateArtifact(source), /outside the current inventory/);
});

test("UI directory junction is rejected before staging", (t) => {
  const root = fixture(t);
  const source = uiArtifact(root);
  const original = path.join(root, "original-ui");
  fs.renameSync(path.join(source, "ui"), original);
  fs.symlinkSync(original, path.join(source, "ui"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => validateArtifact(source), /symlink or junction/);
});

test("manifest JSON schema accepts UI fixture and rejects invalid UI declarations and permissions", () => {
  const schema = JSON.parse(fs.readFileSync(new URL("../../contracts/plugins/manifest.schema.json", import.meta.url), "utf8"));
  const validate = new Ajv2020({ strict: false, allErrors: true }).compile(schema);
  const valid = JSON.parse(fs.readFileSync(new URL("../../contracts/plugins/fixtures/valid-ui-provider-v2.json", import.meta.url), "utf8"));
  assert.equal(validate(valid), true, JSON.stringify(validate.errors));
  for (const edit of [
    (m) => { m.contributions.ui.apiVersion = 2; },
    (m) => { m.contributions.ui.extra = true; },
    (m) => { m.contributions.ui = null; },
    (m) => { m.contributions.ui.views = []; },
    (m) => { m.contributions.ui.views[0].slot = "unknown"; },
    (m) => { m.contributions.ui.views[0].id = "../view"; },
    (m) => { m.contributions.ui.views[0].title = "\n"; },
    (m) => { m.contributions.ui.views[0].title = "界".repeat(129); },
    (m) => { m.requestedPermissions = []; },
    (m) => { m.requestedPermissions[0].operations = ["unknown"]; },
    (m) => { m.requestedPermissions[0].operations = ["core-api", "core-api"]; },
    ...["../index.html", "ui\\index.html", "ui./index.html", "ui/./index.html", "ui/index.html:stream"].map((entry) => (m) => { m.contributions.ui.entry = entry; }),
  ]) {
    const invalid = structuredClone(valid);
    edit(invalid);
    assert.equal(validate(invalid), false, JSON.stringify(invalid.contributions.ui));
  }
  delete valid.contributions.ui;
  valid.requestedPermissions = [];
  assert.equal(validate(valid), true, JSON.stringify(validate.errors));
});
