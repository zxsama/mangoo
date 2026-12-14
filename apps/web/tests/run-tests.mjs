import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";

const suites = { unit: [], integration: [] };
for (const file of readdirSync(import.meta.dirname, { recursive: true }).sort()) {
  if (!file.endsWith(".test.mts")) continue;
  const [name] = file.split(path.sep);
  if (!Object.hasOwn(suites, name)) {
    throw new Error(`Unassigned Web test ${file}. Move it to tests/unit/ or tests/integration/.`);
  }
  suites[name].push(path.join("tests", file));
}

const [requested, ...extra] = process.argv.slice(2);
for (const name of requested ? [requested] : Object.keys(suites)) {
  if (!Object.hasOwn(suites, name) || !suites[name].length || extra.length) {
    throw new Error("Expected a non-empty Web suite: unit or integration");
  }
  const concurrency = name === "integration" ? 1 : Math.min(4, availableParallelism());
  console.log(`Web ${name} (${suites[name].length} files, concurrency ${concurrency})`);
  const result = spawnSync(process.execPath, [
    "--experimental-strip-types", "--test", "--test-reporter=spec",
    `--test-concurrency=${concurrency}`, ...suites[name]
  ], { cwd: path.dirname(import.meta.dirname), stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
