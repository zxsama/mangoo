import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { assertNoLinks, sha256 } from "./plugin-artifacts.mjs";

export const helperDirectory = "desktop-helpers/infinite-desktop";
export const helperFilename = "mangoo-infinite-desktop.exe";

export function verifyDesktopHelper(directory, expectedDigest) {
  const binary = path.join(directory, helperFilename);
  assertNoLinks(binary);
  const digest = sha256(fs.readFileSync(binary));
  if (!/^[a-f0-9]{64}$/.test(expectedDigest) || digest !== expectedDigest) {
    throw new Error("infinite desktop helper digest mismatch");
  }
  return binary;
}

export function verifyHelperProtocol(binary) {
  const version = execFileSync(binary, ["--protocol-version"], {
    encoding: "utf8", timeout: 5000, windowsHide: true
  }).trim();
  if (version !== "1") throw new Error("infinite desktop helper reports an unsupported protocol");
}

export function readDesktopHelper(profileRoot) {
  const directory = path.join(profileRoot, helperDirectory);
  const inventory = path.join(directory, "inventory.json");
  assertNoLinks(inventory);
  const metadata = JSON.parse(fs.readFileSync(inventory, "utf8"));
  if (metadata.protocolVersion !== 1 || metadata.platform !== "windowsX64") {
    throw new Error("infinite desktop helper protocol or platform mismatch");
  }
  verifyDesktopHelper(directory, metadata.sha256);
  return metadata;
}

export function buildDesktopHelper(root, profileRoot, { reuseBuild = false } = {}) {
  const source = path.join(root, "bundled-plugins", "com.mangoo.infinite-desktop", "native");
  const directory = path.join(profileRoot, helperDirectory);
  assertNoLinks(directory, { allowMissing: true });
  fs.mkdirSync(directory, { recursive: true });
  const inputs = createHash("sha256");
  const artworkPackage = new URL("../package.json", import.meta.resolve("@phosphor-icons/react"));
  inputs.update("@phosphor-icons/react:" + JSON.parse(fs.readFileSync(artworkPackage, "utf8")).version);
  for (const name of fs.readdirSync(source).filter((name) => name === "build.mjs" || /\.(cs|xaml)$/.test(name)).sort()) {
    const file = path.join(source, name);
    assertNoLinks(file);
    inputs.update(name).update("\0").update(sha256(fs.readFileSync(file)));
  }
  const sourceHash = inputs.digest("hex");
  if (reuseBuild) {
    try {
      const existing = readDesktopHelper(profileRoot);
      if (existing.sourceSha256 === sourceHash) return existing;
    } catch (error) {
      if (error.code !== "ENOENT" && !error.message.startsWith("infinite desktop helper") && !(error instanceof SyntaxError)) throw error;
    }
  }
  const scratch = fs.mkdtempSync(path.join(directory, ".build-"));
  try {
    const built = path.join(scratch, helperFilename);
    execFileSync(process.execPath, [path.join(source, "build.mjs"), built], {
      cwd: root, stdio: "inherit", windowsHide: true
    });
    verifyHelperProtocol(built);
    const digest = sha256(fs.readFileSync(built));
    const metadata = { protocolVersion: 1, platform: "windowsX64", sha256: digest, sourceSha256: sourceHash };
    const destination = path.join(directory, helperFilename);
    assertNoLinks(destination, { allowMissing: true });
    if (!fs.existsSync(destination) || sha256(fs.readFileSync(destination)) !== digest) {
      fs.renameSync(built, destination);
    }
    const metadataFile = path.join(directory, "inventory.json");
    assertNoLinks(metadataFile, { allowMissing: true });
    fs.writeFileSync(path.join(scratch, "inventory.json"), JSON.stringify(metadata, null, 2) + "\n");
    fs.renameSync(path.join(scratch, "inventory.json"), metadataFile);
    return readDesktopHelper(profileRoot);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
