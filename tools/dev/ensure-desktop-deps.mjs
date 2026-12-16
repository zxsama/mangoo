import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function staleDependency(required) {
  const installed = readJson("node_modules/.package-lock.json")?.packages;
  if (!installed) return "node_modules/.package-lock.json";
  for (const [dir, expected] of Object.entries(required)) {
    if (!dir) continue; // npm omits the project root from the installed lockfile.
    const actual = installed[dir];
    if (!actual && expected.optional) continue;
    if (!actual || ["version", "integrity", "resolved", "link"].some((key) => actual[key] !== expected[key])) {
      return dir;
    }

    if (expected.link) {
      if (realpathSync(dir) !== realpathSync(expected.resolved)) return dir;
    } else if (readJson(`${dir}/package.json`)?.version !== expected.version) {
      return dir;
    }
  }
  return Object.keys(installed).find((dir) => !required[dir]);
}

const required = readJson("package-lock.json").packages;
let stale;
try {
  stale = staleDependency(required);
} catch (error) {
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR" && !(error instanceof SyntaxError)) throw error;
  stale = error.path ?? "invalid dependency metadata";
}

if (stale) {
  console.log(`[Mangoo] Missing or outdated dependencies (${stale}). Running npm ci --include=dev...`);
  const result = spawnSync("npm ci --include=dev", { shell: true, stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
