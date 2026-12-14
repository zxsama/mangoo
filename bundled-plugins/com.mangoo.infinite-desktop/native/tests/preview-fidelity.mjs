import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const scratch = path.resolve(".tmp", "infinite-preview-fidelity");
mkdirSync(scratch, { recursive: true });
const run = mkdtempSync(path.join(scratch, "run-"));
const binary = path.join(run, "mangoo-infinite-desktop.exe");
const fixture = path.join(run, "preview-fixture.exe");
const compiler = path.join(process.env.WINDIR, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
assert.equal(process.platform, "win32", "Requires an interactive Windows desktop");
execFileSync(process.execPath, [path.join(here, "../build.mjs"), binary], { stdio: "inherit" });
execFileSync(compiler, ["/nologo", "/target:exe", "/platform:x64", "/reference:System.Windows.Forms.dll",
  "/reference:System.Drawing.dll", "/reference:System.Web.Extensions.dll", "/out:" + fixture, path.join(here, "PreviewFixture.cs")], { stdio: "inherit" });
execFileSync(fixture, [run, binary, ...process.argv.slice(2).map(p => path.resolve(p))], { stdio: "inherit", timeout: 20000 });
console.log("Preview fidelity evidence", path.join(run, "result.json"));
