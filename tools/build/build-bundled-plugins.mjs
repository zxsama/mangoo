import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { assertNoLinks, currentPlatform, DEFAULT_PLUGIN_IDS, HOST_ENGINE_PLUGIN_IDS, PPM_PLUGIN_ID, SYNCTHING_PLUGIN_ID, parsePluginArgs, sha256, stageArtifacts, validateArtifact, validateSelection } from "./plugin-artifacts.mjs";

import { buildStaticWindowsComponents, staticWindowsDirectory } from "./windows-release.mjs";
import { buildDesktopHelper } from "./infinite-desktop-helper.mjs";
import { buildRustEnv } from "./rust-build-env.mjs";

const rustEnv = buildRustEnv(process.env);

const root = process.cwd();
const options = parsePluginArgs(process.argv.slice(2));
const profile = options.releaseProfile ? "release" : "debug";
const platform = currentPlatform();
const targetRoot = path.resolve(root, process.env.CARGO_TARGET_DIR ?? "target");
const dataRelative = path.relative(path.join(root, ".data"), targetRoot);
if (!dataRelative.startsWith(`..${path.sep}`) && dataRelative !== ".." && !path.isAbsolute(dataRelative)) throw new Error("bundled build output must not use the production data directory");
const external = validateSelection(options.externalPlugins.map((artifact) => validateArtifact(artifact, platform)));
if (external.some((artifact) => DEFAULT_PLUGIN_IDS.includes(artifact.row.id))) throw new Error("duplicate built-in plugin id");
const staticWindowsRelease = platform === "windowsX64" && options.releaseProfile;
const binariesDir = staticWindowsRelease ? staticWindowsDirectory(targetRoot) : path.join(targetRoot, profile);
if (staticWindowsRelease) {
  buildStaticWindowsComponents(root);
} else {
  execFileSync("cargo", ["build", ...(options.releaseProfile ? ["--release"] : []), "-p", "mangoo-ppm-decoder", "-p", "mangoo-syncthing-provider"], {
    cwd: root, stdio: "inherit", shell: false, windowsHide: true, env: rustEnv,
  });
}
if (platform === "windowsX64") buildDesktopHelper(root, path.join(targetRoot, profile), { reuseBuild: profile === "debug" });
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mangoo-bundle-"));
let inventory;
try {
  const defaults = [];
  for (const [id, executable] of [[PPM_PLUGIN_ID, "mangoo-ppm-decoder"], [SYNCTHING_PLUGIN_ID, "mangoo-syncthing-provider"]]) {
    const binary = platform === "windowsX64" ? `${executable}.exe` : executable;
    const built = path.join(binariesDir, binary);
    assertNoLinks(built);
    const bytes = fs.readFileSync(built);
    const manifestTemplate = fs.readFileSync(path.join(root, "bundled-plugins", id, "plugin.template.json"), "utf8");
    const directory = path.join(scratch, id);
    fs.mkdirSync(path.join(directory, "bin"), { recursive: true });
    fs.writeFileSync(path.join(directory, "bin", binary), bytes);
    fs.writeFileSync(path.join(directory, "plugin.json"), manifestTemplate.replaceAll("__SHA256__", sha256(bytes)));
    defaults.push(validateArtifact(directory, platform));
  }
  // Host-engine built-ins ship only their manifest; their feature code is
  // compiled into Core, Desktop and Web from the plugin directory.
  for (const id of HOST_ENGINE_PLUGIN_IDS) {
    const directory = path.join(scratch, id);
    fs.mkdirSync(directory, { recursive: true });
    fs.copyFileSync(path.join(root, "bundled-plugins", id, "plugin.template.json"), path.join(directory, "plugin.json"));
    defaults.push(validateArtifact(directory, platform));
  }
  inventory = stageArtifacts({ targetRoot, profile, artifacts: [...defaults, ...external] });
} finally {
  assertNoLinks(scratch);
  fs.rmSync(scratch, { recursive: true, force: true });
}
for (const plugin of inventory.plugins) console.log(`[bundled-plugin] ${plugin.id} ${plugin.version} ${plugin.platform} ${plugin.engine === "host" ? "host-engine" : plugin.sha256}`);
if (options.release) {
  execFileSync("cargo", ["build", "--release", "-p", "mangoo-core"], { cwd: root, stdio: "inherit", shell: false, windowsHide: true, env: rustEnv });
}
