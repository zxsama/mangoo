import assert from "node:assert/strict";
import test from "node:test";
import { hasPassingRustTests } from "./run-evidence.mjs";

test("filtered Cargo runs require a passing test across all targets", () => {
  const empty = "test result: ok. 0 passed; 0 failed; 0 ignored; 970 filtered out";
  const ignored = "test result: ok. 0 passed; 0 failed; 1 ignored; 969 filtered out";
  const passed = "test result: ok. 1 passed; 0 failed; 0 ignored; 969 filtered out";
  assert.equal(hasPassingRustTests(""), false);
  assert.equal(hasPassingRustTests(`${empty}\n${ignored}`), false);
  assert.equal(hasPassingRustTests(`${empty}\r\n${passed}\r\n${empty}`), true);
});
