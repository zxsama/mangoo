import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import {
  assertSeparateDirectories, benchmarkJson, benchmarkRoot, benchmarkText, relayBenchmarkLog, sampleFile, sweepEnvironment
} from "../benchmark-privacy.mjs";

test("real media benchmarks require an explicit directory before starting a child or creating output", () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith("MANGOO_")) delete env[key];
  }
  for (const script of ["real-load-test.mts", "real-hot-loop-test.mts", "desktop-interaction-test.mjs",
    "large-library-desktop-sweep.mjs", "../thumbnail/persistent_cache_pressure_harness.mjs"]) {
    const run = spawnSync(process.execPath, ["--no-warnings", "--experimental-strip-types", path.join(import.meta.dirname, script)], {
      env, encoding: "utf8", windowsHide: true, timeout: 15_000
    });
    assert.equal(run.status, 1, script);
    assert.match(run.stderr, /Set MANGOO_\w+ or MANGOO_BENCH_ROOT/);
    assert.ok(!run.stderr.includes(process.cwd()));
  }
});

test("explicit roots take precedence and the reset directory cannot overlap the media tree", t => {
  const scratch = mkdtempSync(path.join(tmpdir(), "bench-test-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const media = path.join(scratch, "test media");
  const output = path.join(scratch, "results");
  mkdirSync(media);
  assert.equal(benchmarkRoot("ROOT", { MANGOO_BENCH_ROOT: media }), media);
  assert.equal(benchmarkRoot("ROOT", { ROOT: media, MANGOO_BENCH_ROOT: output }), media);
  assert.throws(() => benchmarkRoot("ROOT", { ROOT: output }), /^Error: The configured benchmark media directory is unavailable\.$/);
  assert.equal(sweepEnvironment({ MANGOO_ARTISTS_SWEEP_ROOT: media }).MANGOO_BROWSE_SWEEP_ROOT, media);
  assertSeparateDirectories(media, output);
  for (const invalid of [media, scratch, path.join(media, "future", "scratch")]) {
    assert.throws(() => assertSeparateDirectories(media, invalid), /separate/);
  }
  const alias = path.join(scratch, "alias");
  symlinkSync(media, alias, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => assertSeparateDirectories(media, path.join(alias, "scratch")), /separate/);
});

test("reports keep numeric results and operation labels while masking source and DOM values", () => {
  const source = ["X:", "sensitive folder", "sensitive file"].join("\\");
  assert.equal(sampleFile(path.join("fixtures", "portrait_0007.jpg")), "portrait_0007.jpg");
  assert.equal(sampleFile(path.join("fixtures", "sensitive.jpg")), "[sample]");
  const report = {
    [source]: "value", source, encoded: encodeURIComponent(source),
    address: [192, 168, 17, 41].join("."), header: "Bearer sensitive-value",
    token: "sensitive-token", path: "sensitive-root", selectedTreeLabel: "sensitive-folder",
    clickedMediaLabels: ["sensitive-one", "sensitive-two"], seenMediaIds: [17, 43],
    record: { label: "scroll", index: 7, elapsedMs: 1.75, actionResult: { label: "sensitive-photo" } },
    nested: { file_name: "sensitive.jpg", relative_path: "sensitive-folder/pic" }
  };
  const text = benchmarkJson(report);
  assert.doesNotMatch(text, /sensitive/);
  assert.ok(!text.includes(report.address));
  const summary = JSON.parse(text);
  assert.equal(summary.record.label, "scroll");
  assert.equal(summary.record.elapsedMs, 1.75);
  assert.equal(summary.clickedMediaLabels.length, 2);
  assert.deepEqual(summary.seenMediaIds, [17, 43]);
  const endpoint = new URL("https://example.invalid/");
  endpoint.searchParams.set("token", report.token);
  assert.equal(benchmarkText(endpoint), "[endpoint]");
});

test("child logs are decoded and redacted across arbitrary stream boundaries", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.setEncoding("utf8").on("data", chunk => { text += chunk; });
  const relay = relayBenchmarkLog(input, output, "[test] ");
  const done = once(relay, "close");
  const privatePath = ["", "", "sensitive-host", "sensitive folder", "file.jpg"].join("\\");
  const data = Buffer.from(["诊断 " + privatePath, "Authorization: Bearer sensitive-auth",
    JSON.stringify({ relative_path: "sensitive.jpg", event: "scan", count: 2 })].join("\r\n"));
  for (const byte of data) input.write(Buffer.of(byte));
  input.end();
  await done;
  assert.doesNotMatch(text, /sensitive|file\.jpg/);
  assert.match(text, /诊断/);
  assert.match(text, /"count":2/);
});
