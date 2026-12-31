import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import { buildRustEnv } from "../build/rust-build-env.mjs";

const root = process.cwd();
const cargoHome = process.env.CARGO_HOME ?? path.join(homedir(), ".cargo");

const rustcCandidates = ["rustc"];
const cargoCandidates = ["cargo"];

if (process.platform === "win32") {
  rustcCandidates.push(path.join(cargoHome, "bin", "rustc.exe"));
  cargoCandidates.push(path.join(cargoHome, "bin", "cargo.exe"));
} else {
  rustcCandidates.push(path.join(cargoHome, "bin", "rustc"));
  cargoCandidates.push(path.join(cargoHome, "bin", "cargo"));
}

function commandVersion(command) {
  const result = spawnSync(command, ["--version"], {
    encoding: "utf8",
    windowsHide: true
  });

  if (result.error || result.status !== 0) {
    return undefined;
  }
  return result.stdout.trim();
}

function findCommand(candidates) {
  for (const candidate of candidates) {
    if (candidate !== "rustc" && candidate !== "cargo" && !existsSync(candidate)) {
      continue;
    }
    const version = commandVersion(candidate);
    if (version) {
      return { command: candidate, version };
    }
  }
  return undefined;
}

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    windowsHide: true,
    env: buildRustEnv(process.env)
  });

  if (result.error) {
    console.error(`FAIL: ${command} ${args.join(" ")} failed: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

if (!existsSync("Cargo.toml") || !existsSync("crates/core/Cargo.toml")) {
  console.error("FAIL: Rust workspace files are missing");
  process.exit(1);
}

const rustc = findCommand(rustcCandidates);
const cargo = findCommand(cargoCandidates);

if (!rustc || !cargo) {
  console.error("FAIL: Rust verification requires rustc and cargo. Use npm run test:node for Node/Python checks only.");
  process.exit(1);
}

console.log(`PASS: ${rustc.version}`);
console.log(`PASS: ${cargo.version}`);

process.env.PATH = [process.env.PATH, path.join(cargoHome, "bin")].filter(Boolean).join(path.delimiter);
run(cargo.command, ["fmt", "--all", "--check"]);
run(process.execPath, ["tools/build/build-bundled-plugins.mjs"]);
run(cargo.command, ["test", "--workspace"]);
