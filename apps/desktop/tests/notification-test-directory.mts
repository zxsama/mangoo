import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after } from "node:test";

const root = mkdtempSync(path.join(tmpdir(), "mangoo-notifications-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

export function temporaryDirectory(): string {
  return mkdtempSync(path.join(root, "store-"));
}
