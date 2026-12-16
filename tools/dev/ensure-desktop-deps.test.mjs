import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const checker = path.join(import.meta.dirname, "ensure-desktop-deps.mjs");

function fixture(t) {
  mkdirSync(".tmp", { recursive: true });
  const root = mkdtempSync(path.resolve(".tmp", "desktop-deps-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (name) => path.join(root, name);
  function write(name, json) {
    mkdirSync(path.dirname(file(name)), { recursive: true });
    writeFileSync(file(name), JSON.stringify(json));
  }

  const packages = {
    "node_modules/electron": { version: "45.7.0" },
    "node_modules/electron-builder": { version: "26.15.3" },
    "plugins/desktop": { version: "1.0.0" },
    "node_modules/@mangoo/desktop": { link: true, resolved: "plugins/desktop" }
  };
  write("package-lock.json", { packages: {
    "": {}, ...packages, "node_modules/other-platform": { version: "1.0.0", optional: true }
  } });
  for (const [dir, pkg] of Object.entries(packages)) {
    if (!pkg.link) write(`${dir}/package.json`, pkg);
  }
  mkdirSync(file("node_modules/@mangoo"));
  symlinkSync(file("plugins/desktop"), file("node_modules/@mangoo/desktop"), "junction");
  write("node_modules/.package-lock.json", { packages });

  const windows = process.platform === "win32";
  writeFileSync(file(windows ? "npm.cmd" : "npm"), windows
    ? "@echo npm %*\r\n@exit /b 17\r\n"
    : '#!/bin/sh\necho "npm $*"\nexit 17\n', { mode: 0o755 });
  function check(stale) {
    const result = spawnSync(process.execPath, [checker], {
      cwd: root, encoding: "utf8", env: { ...process.env, PATH: root }
    });
    assert.equal(result.status, stale ? 17 : 0, result.stderr || result.stdout);
    if (stale) assert.match(result.stdout, /^npm ci --include=dev$/m);
    else assert.equal(result.stdout, "");
  }
  return { check, file, write, packages };
}

test("reuses a matching install without optional packages and detects outdated Electron", (t) => {
  const { check, packages, write } = fixture(t);
  check(false);
  packages["node_modules/electron"].version = "43.1.0";
  write("node_modules/.package-lock.json", { packages });
  check(true);
});

test("repairs actual package and workspace drift even when npm metadata matches", (t) => {
  const { check, file, write } = fixture(t);
  write("node_modules/electron/package.json", { version: "43.1.0" });
  check(true);
  write("node_modules/electron/package.json", { version: "45.7.0" });
  rmSync(file("node_modules/@mangoo/desktop"), { recursive: true });
  check(true);
});

test("missing or broken install metadata triggers npm ci and propagates failure", (t) => {
  const { check, file } = fixture(t);
  rmSync(file("node_modules/.package-lock.json"));
  check(true);
  writeFileSync(file("node_modules/.package-lock.json"), "{");
  check(true);
});
