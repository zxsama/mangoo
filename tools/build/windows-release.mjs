import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoLinks, sha256 } from "./plugin-artifacts.mjs";

const windowsTarget = "x86_64-pc-windows-msvc";
export const runtimeReport = "windows-runtime-report.json";
export const staticWindowsDirectory = (targetRoot) => path.join(targetRoot, windowsTarget, "release");

// Explorer and the manifest-verified process plugins have their own loaders.
// Build their portable binaries separately from the regular Core/dev profile.
export function buildStaticWindowsComponents(root) {
  const env = { ...process.env };
  if (env.CARGO_ENCODED_RUSTFLAGS !== undefined) {
    env.CARGO_ENCODED_RUSTFLAGS = [env.CARGO_ENCODED_RUSTFLAGS, "-Ctarget-feature=+crt-static"].filter(Boolean).join("\x1f");
  } else {
    env.RUSTFLAGS = [env.RUSTFLAGS, "-Ctarget-feature=+crt-static"].filter(Boolean).join(" ");
  }
  execFileSync("cargo", ["build", "--release", "--target", windowsTarget,
    "-p", "mangoo-explorer-thumbnails", "-p", "mangoo-fake-provider", "-p", "mangoo-ppm-decoder", "-p", "mangoo-syncthing-provider"],
  { cwd: root, env, stdio: "inherit", windowsHide: true });
}

export function installWindowsRuntimes(unpacked) {
  const script = fileURLToPath(new URL("./windows-vc-runtime.ps1", import.meta.url));
  const powershell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", script, "-PackageDirectory", unpacked], { stdio: "inherit", windowsHide: true });
  verifyWindowsRuntimes(unpacked);
}

export function verifyWindowsRuntimes(unpacked) {
  const report = JSON.parse(fs.readFileSync(path.join(unpacked, "..", runtimeReport), "utf8").replace(/^\uFEFF/, ""));
  if (report.schemaVersion !== 1 || !Array.isArray(report.files) || !Array.isArray(report.binaries)
      || !report.binaries.some(row => row.file === "resources/core/mangoo-core.exe")) {
    throw new Error("Windows native dependency verification is missing; rebuild the desktop package");
  }
  const files = new Set(report.files.map(file => file.file.toLowerCase()));
  const requireImports = (file, names) => {
    for (const name of names) {
      const destination = path.posix.join(path.posix.dirname(file), name).toLowerCase();
      if (!files.has(destination)) throw new Error("unresolved packaged VC runtime: " + destination);
    }
  };
  for (const binary of report.binaries) {
    if (!binary.externalPlugin) requireImports(binary.file, binary.vcImports);
  }
  for (const file of report.files) {
    requireImports(file.file, file.imports);
    const location = path.resolve(unpacked, file.file);
    const relative = path.relative(unpacked, location);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("invalid Windows runtime report path");
    assertNoLinks(location);
    if (sha256(fs.readFileSync(location)) !== file.sha256) throw new Error("changed Windows runtime: " + file.file);
  }
}
