import { build as buildElectron, Platform } from "electron-builder";
import { build as buildJavaScript } from "esbuild";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { assertCoreTrust, assertNoLinks, INVENTORY_FILE, readInventory, sha256 } from "./plugin-artifacts.mjs";

import { installWindowsRuntimes, staticWindowsDirectory } from "./windows-release.mjs";
import { dragFilename, helperDirectory, helperFilename, readDesktopHelper, verifyDesktopHelper, verifyHelperProtocol } from "./infinite-desktop-helper.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const releaseDir = path.resolve(root, process.env.CARGO_TARGET_DIR ?? "target", "release");
const staticDir = staticWindowsDirectory(path.dirname(releaseDir));
const explorerDll = path.join(staticDir, "mangoo_explorer_thumbnails.dll");
const desktopDir = path.join(root, "apps", "desktop");
const isolated = process.argv.includes("--isolated");
if (process.argv.slice(2).some(arg => arg !== "--isolated")) throw new Error("unsupported packaging option");
const temporaryRoot = path.join(root, ".tmp");
if (isolated) {
  assertNoLinks(temporaryRoot, { allowMissing: true });
  fs.mkdirSync(temporaryRoot, { recursive: true });
}
const packageRoot = isolated ? fs.mkdtempSync(path.join(temporaryRoot, "desktop-package-")) : path.join(root, ".data");
const stageDir = path.join(packageRoot, "desktop-package-stage");
const outputDir = path.join(packageRoot, "desktop-release");
const iconIco = path.join(desktopDir, "build", "icon.ico");
const iconPng = path.join(desktopDir, "build", "icon.png");

if (process.platform !== "win32") {
  throw new Error("desktop packaging currently supports Windows only");
}

// Requiring Electron also downloads the runtime on a clean build.
const requireDesktop = createRequire(path.join(desktopDir, "package.json"));
const electronDist = path.dirname(requireDesktop("electron"));
const electronVersion = fs.readFileSync(path.join(electronDist, "version"), "utf8").trim();
if (electronVersion !== requireDesktop("./package.json").dependencies.electron) {
  throw new Error(`Electron ${electronVersion} does not match apps/desktop/package.json. Run npm ci before packaging.`);
}

function assertFile(filePath, label) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new Error(`${label} is missing at ${filePath}`);
  }
}

assertFile(path.join(root, "apps", "web", "dist", "index.html"), "web build");
assertFile(path.join(releaseDir, "mangoo-core.exe"), "release Core");
assertFile(explorerDll, "Static Explorer provider (run node tools/build/build-bundled-plugins.mjs --release-profile)");
const bundledRoot = path.join(releaseDir, "bundled-plugins");
const inventory = readInventory(bundledRoot);
for (const plugin of inventory.plugins.filter(p => ["com.mangoo.ppm-decoder", "com.mangoo.syncthing"].includes(p.id))) {
  const binary = path.join(staticDir, path.basename(plugin.entry));
  assertFile(binary, "Static process plugin (run node tools/build/build-bundled-plugins.mjs --release-profile)");
  if (sha256(fs.readFileSync(binary)) !== plugin.sha256) throw new Error("Rebuild the bundled release plugins and release Core to refresh the Windows static binaries and trust inventory");
}
assertCoreTrust(path.join(releaseDir, "mangoo-core.exe"), inventory);
const helper = readDesktopHelper(releaseDir);
if (!inventory.plugins.some((plugin) => plugin.id === "com.mangoo.infinite-desktop" && plugin.platform === "windowsX64")) throw new Error("infinite desktop manifest missing from Windows release");
assertFile(iconIco, "Windows icon");
assertFile(iconPng, "window icon");
assertFile(path.join(electronDist, "electron.exe"), "local Electron distribution");

assertNoLinks(stageDir, { allowMissing: true });
fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });
const stagedDist = path.join(stageDir, "dist");
fs.mkdirSync(stagedDist, { recursive: true });
await buildJavaScript({
  entryPoints: [
    path.join(desktopDir, "src", "main.ts"),
    path.join(desktopDir, "src", "notification-store-worker.ts")
  ],
  bundle: true,
  define: {
    __MANGOO_INFINITE_DESKTOP_SHA256__: JSON.stringify(helper.sha256),
    __MANGOO_HOST_DRAG_SHA256__: JSON.stringify(helper.dragSha256)
  },
  platform: "node",
  format: "esm",
  target: "node22",
  outdir: stagedDist,
  external: ["electron"],
  sourcemap: false,
  legalComments: "none"
});
fs.copyFileSync(path.join(desktopDir, "dist", "preload.cjs"), path.join(stagedDist, "preload.cjs"));
fs.copyFileSync(
  path.join(desktopDir, "dist", "notification-ipc-channels.cjs"),
  path.join(stagedDist, "notification-ipc-channels.cjs")
);
const rootPackage = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
fs.writeFileSync(
  path.join(stageDir, "package.json"),
  `${JSON.stringify(
    {
      name: "mangoo-desktop",
      productName: "Mangoo",
      version: rootPackage.version,
      description: "Windows-first local media browser.",
      author: "Mangoo",
      type: "module",
      main: "dist/main.js"
    },
    null,
    2
  )}\n`
);

await buildElectron({
  projectDir: root,
  targets: Platform.WINDOWS.createTarget(["dir"]),
  config: {
    appId: "com.mangoo.desktop",
    productName: "Mangoo",
    executableName: "Mangoo",
    electronVersion,
    electronDist,
    directories: {
      app: stageDir,
      output: outputDir,
      buildResources: path.join(desktopDir, "build")
    },
    files: ["package.json", "dist/**/*"],
    asar: true,
    extraResources: [
      { from: path.join(releaseDir, helperDirectory, helperFilename), to: helperDirectory + "/" + helperFilename },
      { from: path.join(releaseDir, helperDirectory, dragFilename), to: helperDirectory + "/" + dragFilename },
      {
        from: path.join(root, "apps", "web", "dist"),
        to: "web"
      },
      {
        from: path.join(releaseDir, "mangoo-core.exe"),
        to: "core/mangoo-core.exe"
      },
      {
        from: explorerDll,
        to: "core/mangoo_explorer_thumbnails.dll"
      },
      {
        from: path.join(bundledRoot, INVENTORY_FILE),
        to: `core/bundled-plugins/${INVENTORY_FILE}`
      },
      ...inventory.plugins.flatMap((plugin) => [
        { from: path.join(bundledRoot, plugin.id, "plugin.json"), to: `core/bundled-plugins/${plugin.id}/plugin.json` },
        ...(plugin.entry ? [{ from: path.join(bundledRoot, plugin.id, plugin.entry), to: `core/bundled-plugins/${plugin.id}/${plugin.entry}` }] : []),
        ...(plugin.ui ? [{ from: path.join(bundledRoot, plugin.id, plugin.ui.entry), to: `core/bundled-plugins/${plugin.id}/${plugin.ui.entry}` }] : [])
      ]),
      {
        from: iconPng,
        to: "icon.png"
      }
    ],
    win: {
      icon: iconIco,
      requestedExecutionLevel: "asInvoker",
      signAndEditExecutable: true
    },
    // esbuild already bundles all non-Electron runtime dependencies into stageDir/dist.
    // Returning false from beforeBuild skips both native rebuilds and redundant node_modules collection.
    beforeBuild: () => false
  }
});

const executable = path.join(outputDir, "win-unpacked", "Mangoo.exe");
assertFile(executable, "packaged Mangoo executable");
for (const [relativePath, label] of [
  ["resources/app.asar", "packaged application archive"],
  ["resources/icon.png", "packaged window icon"],
  ["resources/web/index.html", "packaged web entry"],
  ["resources/core/mangoo-core.exe", "packaged Core"],
  ["resources/core/mangoo_explorer_thumbnails.dll", "packaged Explorer thumbnail provider"]
]) {
  assertFile(path.join(outputDir, "win-unpacked", ...relativePath.split("/")), label);
}
installWindowsRuntimes(path.join(outputDir, "win-unpacked"));
const archive = fs.readFileSync(path.join(outputDir, "win-unpacked", "resources", "app.asar"));
if (![helper.sha256, helper.dragSha256].every(digest => archive.includes(Buffer.from(digest)))) {
  throw new Error("packaged Desktop is missing a pinned helper digest");
}
verifyHelperProtocol(verifyDesktopHelper(path.join(outputDir, "win-unpacked", "resources", helperDirectory), helper));
const packagedInventory = readInventory(path.join(outputDir, "win-unpacked", "resources", "core", "bundled-plugins"));
if (JSON.stringify(packagedInventory) !== JSON.stringify(inventory)) throw new Error("packaged plugin inventory differs from release build");
assertCoreTrust(path.join(outputDir, "win-unpacked", "resources", "core", "mangoo-core.exe"), packagedInventory);
console.log(`[desktop-package] ready: ${executable}`);
