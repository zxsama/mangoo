import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { inspectFile } from "./validate-privacy.mjs";

test("the privacy check covers documents, code, fixtures and encoded paths", () => {
  const drive = ["X:", "Users", "example-person", "sensitive.jpg"].join("\\");
  const posix = ["", "home", "example-person", "sensitive.jpg"].join("/");
  const share = ["", "", "private-fixture", "pictures", "sensitive.jpg"].join("\\");
  for (const sample of [
    drive.replace("example-person", "测试用户"), posix.replace("example-person", "测试用户"),
    drive, JSON.stringify(drive), drive.replaceAll("\\", "/"), encodeURIComponent(drive),
    drive.replaceAll("\\", "\\u005c"), posix, "file://" + posix, encodeURIComponent(posix), share,
    JSON.stringify(share), share.replace("private-fixture", "测试共享"), encodeURIComponent(share), ["", "mnt", "x", "documents"].join("/")
  ]) {
    for (const file of ["docs/example.md", "src/example.ts", "tests/example.mjs", "report.json"]) {
      const findings = inspectFile(file, "heading\n" + sample);
      assert.deepEqual(findings, [file + ":2 machine path"]);
    }
  }
  assert.equal(inspectFile("src/main.ts", ["X:", "project", "src"].join("\\")).length, 1);
});

test("the privacy check reports categories without printing sensitive data", () => {
  const privateIp = [192, 168, 17, 41].join(".");
  const personalEmail = ["private-fixture", "mailbox.demo"].join("@");
  const key = "ghp_" + "a".repeat(38);
  const privateKey = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
  const url = ["https", "://", "sample", ":", "value", "@", "host.demo/"].join("");
  for (const sample of [key, privateKey, url, privateIp, personalEmail,
    ["apiKey", JSON.stringify("undisclosed-value")].join(": "),
    ["MANGOO_BASIC_AUTH", "opaque-value"].join("="), ["PASSWORD", "opaque-value"].join("="), ["Bearer", "a".repeat(28)].join(" ")]) {
    const findings = inspectFile("docs/sample.md", sample);
    assert.equal(findings.length, 1);
    assert.ok(!findings.join().includes(sample));
  }
  for (const name of ["config/.env.production", "storage/archive.sqlite-wal", "private.pfx",
    "docs/" + privateIp + ".md", "docs/" + key + ".md", "secrets/config.json"]) {
    assert.match(inspectFile(name, "").join(), /^\[file-[a-f\d]{10}\] sensitive filename$/);
  }
});

test("synthetic fixtures, reserved addresses, relative paths and API routes stay valid", () => {
  const win = ["X:", "Fixtures", "Library"].join("\\");
  assert.deepEqual(inspectFile("tests/fixture.mts", win), []);
  assert.deepEqual(inspectFile("crates/lib.rs", "#[cfg(test)]\nmod tests {\n" + win + "\n}"), []);
  assert.deepEqual(inspectFile(".env.example", "API_KEY=<set-locally>"), []);
  assert.deepEqual(inspectFile("README.md", [
    "GET /api/media/1", "packages/example/src", "person@example.com",
    "https://storage.invalid/files/", "http://127.0.0.1:8080", "process.env.MANGOO_BENCH_ROOT"
  ].join("\n")), []);
});

test("the CLI checks partially staged content without printing the value or altering the index", t => {
  const repo = mkdtempSync(path.join(tmpdir(), "privacy-check-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const checks = path.join(repo, "tools", "checks");
  const script = path.join(checks, "validate-privacy.mjs");
  mkdirSync(checks, { recursive: true });
  copyFileSync(new URL("./validate-privacy.mjs", import.meta.url), script);
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) delete env[key];
  const options = { cwd: repo, env, encoding: "utf8", windowsHide: true };
  const git = (...args) => execFileSync("git", args, options);
  const check = () => spawnSync(process.execPath, [script], options);
  const sample = path.join(repo, "sample.md");
  const privateValue = ["X:", "Users", "private-sentinel", "fixture.dat"].join("\\");
  git("init", "--quiet");
  writeFileSync(sample, privateValue);
  git("add", "sample.md");
  writeFileSync(sample, "portable sample");
  const result = check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[staged\] sample\.md:1 machine path/);
  assert.ok(!result.stderr.includes("private-sentinel"));
  assert.equal(git("show", ":sample.md"), privateValue);
  git("add", "sample.md");
  assert.equal(check().status, 0);
  writeFileSync(path.join(repo, "new.md"), Buffer.from("\ufeff" + privateValue, "utf16le"));
  assert.match(check().stderr, /new\.md:1 machine path/);
});
