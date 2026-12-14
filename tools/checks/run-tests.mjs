import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

const [level, ...flags] = process.argv.slice(2);
if (!["fast", "node", "full"].includes(level) || flags.some(flag => !["--verbose", "--serial"].includes(flag))) {
  throw new Error("Usage: npm run test[:fast|:node] -- [--verbose] [--serial]");
}
const verbose = flags.includes("--verbose");
const started = performance.now();
const elapsed = start => `${((performance.now() - start) / 1000).toFixed(1)}s`;
const reports = ".tmp/test-results";
const node = (name, ...args) => ({ name, command: process.execPath, args });
const workspace = (name, script, ...packages) => node(
  name, process.env.npm_execpath, ...packages.map(pkg => `--workspace=@mangoo/${pkg}`), "run", script
);

const boundaries = node("boundaries", "--experimental-strip-types", "--test", "--test-concurrency=4",
    "tools/checks/validate-*.mjs", "tools/checks/sync-legacy-absence.mjs",
    "tools/checks/*.test.mjs", "tools/dev/*.test.mjs", "tools/bench/browsing/*.test.mjs",
    "tools/bench/browsing/*.test.mts", "tests/support/*.test.mjs", "tests/visual/*.test.mjs");
const fast = [
  { name: "schema", command: "python", args: ["tools/checks/validate_sqlite_schema.py"] },
  workspace("contracts", "check", "core-client", "notification-contract"),
  workspace("client", "test", "core-client"),
  node("web-unit", "apps/web/tests/run-tests.mjs", "unit")
];
const hostPlugins = ["plugin-image-viewer", "plugin-todo-notes"];
const local = [
  workspace("artifacts", "check:plugin-artifacts"),
  workspace("sdk", "check:plugin-sdk"),
  // Desktop pretypecheck builds the client and all three Host plugins once.
  workspace("types", "typecheck", "core-client", "notification-contract", "desktop", "web"),
  workspace("plugin-types", "typecheck:web", ...hostPlugins),
  workspace("plugins", "test", ...hostPlugins, "plugin-infinite-desktop"),
  workspace("desktop", "test", "desktop")
];
const integration = [
  node("web-integration", "apps/web/tests/run-tests.mjs", "integration"),
  node("rust", "tools/checks/verify-rust.mjs")
];

async function run({ name, command, args }) {
  const start = performance.now();
  const log = path.join(reports, `${process.pid}-${name}.log`);
  const fd = verbose ? undefined : openSync(log, "w");
  const child = spawn(command, args, {
    windowsHide: true,
    stdio: verbose ? "inherit" : ["ignore", fd, fd]
  });
  if (fd !== undefined) closeSync(fd);
  child.on("error", error => console.error(`${name}: ${error.message}`));
  const code = await new Promise(resolve => child.once("close", resolve));
  if (code !== 0) {
    console.error(`FAIL ${name} (${elapsed(start)})`);
    if (!verbose) {
      const output = readFileSync(log, "utf8");
      const lines = output.trimEnd().split(/\r?\n/);
      const failure = lines.findIndex(line => /^(?:# )?(?:FAIL:|\s*not ok |error\[|error:|✖ )/.test(line));
      const excerpt = failure === -1 ? lines.slice(-40) : lines.slice(failure, failure + 40);
      console.error(excerpt.join("\n").slice(0, 6000));
      console.error(`Full output: ${log}`);
    }
    process.exitCode = 1;
    return false;
  }
  if (!verbose) unlinkSync(log);
  console.log(`PASS ${name} (${elapsed(start)})`);
  return true;
}

async function batch(steps) {
  if (!flags.includes("--serial")) {
    await Promise.all(steps.map(run));
    return;
  }
  for (const step of steps) if (!await run(step)) break;
}

if (!verbose) mkdirSync(reports, { recursive: true });
if (await run(boundaries)) await batch(fast);
if (level !== "fast" && !process.exitCode) {
  for (const step of local) if (!await run(step)) break;
}
if (level === "full" && !process.exitCode) {
  await batch(integration);
}
console.log(`${process.exitCode ? "FAIL" : "PASS"} ${level} (${elapsed(started)})`);
