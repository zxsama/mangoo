// Production one-click launcher for the Mangoo DESKTOP app.
//
// Behavior (what start-desktop-prod.bat runs):
//   - Hash all build and packaging inputs. If the hash matches the last
//     successful package AND every runtime artifact exists, launch immediately.
//   - If anything changed (or an output is missing), build the production
//     artifacts — web `vite build`, desktop `tsc`, Core `cargo build --release`
//     — package a real Windows `Mangoo.exe`, then record the new hash.
//   - Launch the packaged executable and exit. The runtime contains no Node,
//     npm, CMD, or Vite preview parent process.
//
// This is the desktop product path only (no web/docker server). `npm run dev`
// remains the hot-reload dev path.

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { staticWindowsDirectory, verifyWindowsRuntimes } from "../build/windows-release.mjs";
import { helperDirectory, readDesktopHelper, verifyDesktopHelper } from "../build/infinite-desktop-helper.mjs";
import { assertCoreTrust, assertSelectedInventory, parsePluginArgs, readInventory, validateArtifact } from "../build/plugin-artifacts.mjs";

const root = path.resolve(import.meta.dirname, "..", "..");
const releaseDir = path.resolve(root, process.env.CARGO_TARGET_DIR ?? "target", "release");
const dataDir = path.join(root, ".data");
const hostDir = path.join(dataDir, "mangoo", "host");
const hashFile = path.join(root, ".data", ".prod-build-hash");
const packagedExecutable = path.join(root, ".data", "desktop-release", "win-unpacked", "Mangoo.exe");
const { externalPlugins } = parsePluginArgs(process.argv.slice(2));
const externalArtifacts = externalPlugins.map((artifact) => validateArtifact(artifact));
const externalPluginArgs = externalPlugins.flatMap((artifact) => ["--external-plugin", artifact]);

fs.mkdirSync(dataDir, { recursive: true });

if (process.platform !== "win32") {
  throw new Error("start-desktop-prod.bat packages and launches the Windows desktop build only");
}

function shouldUseShell(command) {
  return process.platform === "win32" && ["npm", "npx"].includes(command);
}

function run(command, args, label) {
  console.log(`[prod] ${label}: ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    shell: shouldUseShell(command),
    env: process.env
  });
  if (result.status !== 0) {
    console.error(`[prod] ${label} failed (exit ${result.status ?? "?"})`);
    process.exit(result.status ?? 1);
  }
}

function findCargoCommand() {
  if (process.env.CARGO?.trim()) return process.env.CARGO;
  const cargoHome = process.env.CARGO_HOME ?? path.join(process.env.USERPROFILE ?? "", ".cargo");
  const cargoExe = process.platform === "win32" ? "cargo.exe" : "cargo";
  const cargoPath = path.join(cargoHome, "bin", cargoExe);
  return fs.existsSync(cargoPath) ? cargoPath : "cargo";
}

// ── Hash gate ──────────────────────────────────────────────────────────────
// Recursively hash the content of every source file under the build-input
// directories plus the manifests, so any code/config change busts the cache.
// Build OUTPUTS are excluded (they're derived); only inputs count.
const HASH_INPUTS = [
  "apps/web/src",
  "apps/desktop/src",
  "apps/web/public",
  "crates/core/src",
  "crates/core/tests",
  "crates/core/migrations",
  "crates/core/host_migrations",
  "crates/syncthing-provider/src",
  "crates/ppm-decoder/src",
  "crates/explorer-thumbnails/src",
  "bundled-plugins",
  "packages/core-client/src",
  "packages/notification-contract/src"
];
const HASH_FILES = [
  "Cargo.toml",
  "Cargo.lock",
  "crates/core/Cargo.toml",
  "crates/syncthing-provider/Cargo.toml",
  "crates/ppm-decoder/Cargo.toml",
  "crates/explorer-thumbnails/Cargo.toml",
  "crates/core/build.rs",
  "tsconfig.base.json",
  "apps/web/index.html",
  "apps/web/tsconfig.json",
  "apps/web/vite.config.ts",
  "apps/web/package.json",
  "apps/desktop/tsconfig.json",
  "apps/desktop/package.json",
  "packages/core-client/package.json",
  "packages/core-client/tsconfig.json",
  "packages/core-client/tsconfig.build.json",
  "packages/notification-contract/package.json",
  "packages/notification-contract/tsconfig.json",
  "package.json",
  "package-lock.json",
  "tools/build/build-bundled-plugins.mjs",
  "tools/build/plugin-artifacts.mjs",
  "tools/build/infinite-desktop-helper.mjs",
  "tools/build/windows-release.mjs",
  "tools/build/windows-vc-runtime.ps1",
  "tools/dev/run-prod.mjs",
  "tools/build/package-desktop.mjs",
  "tools/build/generate-desktop-icon.mjs"
];

function hashInputs() {
  const hash = crypto.createHash("sha256");
  const bundledPluginsDir = path.join(root, "bundled-plugins");
  for (const artifact of externalArtifacts.toSorted((a, b) => a.row.id.localeCompare(b.row.id))) {
    hash.update(JSON.stringify(artifact.row));
  }
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // Desktop prebuild generates each host plugin's dist directory.
        if (entry.name === "dist" && path.dirname(dir) === bundledPluginsDir) continue;
        walk(full);
      } else {
        hash.update(full);
        hash.update(fs.readFileSync(full));
      }
    }
  };
  for (const dir of HASH_INPUTS) walk(path.join(root, dir));
  for (const file of HASH_FILES) {
    const full = path.join(root, file);
    if (fs.existsSync(full)) {
      hash.update(full);
      hash.update(fs.readFileSync(full));
    }
  }
  return hash.digest("hex");
}

const requiredOutputs = [
  path.join(root, "apps", "web", "dist", "index.html"),
  path.join(root, "apps", "desktop", "dist", "main.js"),
  path.join(releaseDir, "mangoo-core.exe"),
  path.join(staticWindowsDirectory(path.dirname(releaseDir)), "mangoo_explorer_thumbnails.dll"),
  packagedExecutable,
  path.join(root, ".data", "desktop-release", "win-unpacked", "resources", "app.asar"),
  path.join(root, ".data", "desktop-release", "win-unpacked", "resources", "icon.png"),
  path.join(root, ".data", "desktop-release", "win-unpacked", "resources", "web", "index.html"),
  path.join(root, ".data", "desktop-release", "win-unpacked", "resources", "core", "mangoo-core.exe"),
  path.join(root, ".data", "desktop-release", "win-unpacked", "resources", "core", "mangoo_explorer_thumbnails.dll")
];

function missingOutputs() {
  const missing = requiredOutputs.filter((output) => !fs.existsSync(output) || !fs.statSync(output).isFile());
  try {
    const built = readInventory(path.join(releaseDir, "bundled-plugins"));
    const packagedCore = path.join(root, ".data", "desktop-release", "win-unpacked", "resources", "core");
    verifyWindowsRuntimes(path.join(packagedCore, "..", ".."));
    const helper = readDesktopHelper(releaseDir);
    verifyDesktopHelper(path.join(packagedCore, "..", helperDirectory), helper);
    const packaged = readInventory(path.join(packagedCore, "bundled-plugins"));
    assertCoreTrust(path.join(releaseDir, "mangoo-core.exe"), built);
    assertCoreTrust(path.join(packagedCore, "mangoo-core.exe"), packaged);
    assertSelectedInventory(built, externalArtifacts);
    if (JSON.stringify(built) !== JSON.stringify(packaged)) throw new Error("packaged plugin inventory differs from release build");
  } catch (error) {
    missing.push(`plugin artifacts: ${error.message}`);
  }
  return missing;
}

function outputsExist() {
  return missingOutputs().length === 0;
}

// ── Main ─────────────────────────────────────────────────────────────────────
const currentHash = hashInputs();
const storedHash = fs.existsSync(hashFile) ? fs.readFileSync(hashFile, "utf8").trim() : null;
const upToDate = storedHash === currentHash && outputsExist();

if (upToDate) {
  console.log("[prod] no source changes — skipping build, launching directly.");
} else {
  console.log("[prod] changes detected (or missing outputs) — building production artifacts…");
  // Build order: Core (slowest, release) can run while we build the JS, but keep
  // it simple and sequential for clear output. Each tool skips its own unchanged
  // work internally, so a partial change is still fast.
  // The selected artifact hashes also participate in the warm-launch cache key.
  run("node", ["tools/build/build-bundled-plugins.mjs", "--release-profile", ...externalPluginArgs], "build bundled Providers");
  run(findCargoCommand(), ["build", "--release", "-p", "mangoo-core"], "build Core (release)");
  run("npm", ["--workspace", "@mangoo/web", "run", "build"], "build web");
  run("npm", ["--workspace", "@mangoo/desktop", "run", "build"], "build desktop");
  run("node", ["tools/build/package-desktop.mjs"], "package desktop");
  const missing = missingOutputs();
  if (missing.length > 0) {
    throw new Error(`desktop package is incomplete; missing:\n${missing.join("\n")}`);
  }
  fs.writeFileSync(hashFile, currentHash);
  console.log("[prod] build complete.");
}

console.log(`[prod] launching ${packagedExecutable}`);
const desktopArgs = process.env.MANGOO_ELECTRON_USER_DATA_DIR
  ? [`--user-data-dir=${path.resolve(process.env.MANGOO_ELECTRON_USER_DATA_DIR)}`]
  : [];
const desktop = spawn(packagedExecutable, desktopArgs, {
  cwd: path.dirname(packagedExecutable),
  env: {
    ...process.env,
    MANGOO_HOST_DB_PATH: process.env.MANGOO_HOST_DB_PATH ?? path.join(hostDir, "host.sqlite"),
    MANGOO_LIBRARIES_DIR: process.env.MANGOO_LIBRARIES_DIR ?? path.join(hostDir, "libraries")
  },
  detached: true,
  stdio: "ignore",
  shell: false,
  windowsHide: false
});
await new Promise((resolve, reject) => {
  desktop.once("spawn", resolve);
  desktop.once("error", reject);
});
desktop.unref();
console.log("[prod] Mangoo started; build launcher exiting.");
