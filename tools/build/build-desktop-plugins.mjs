import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tscBin = path.join(root, "node_modules", "typescript", "bin", "tsc");

if (!fs.existsSync(tscBin)) {
  console.error(`Missing TypeScript compiler at ${tscBin}`);
  process.exit(1);
}

function runTsc(projectRelativePath) {
  const projectPath = path.join(root, projectRelativePath);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tscBin, "-p", projectPath], {
      cwd: root,
      stdio: "inherit",
      shell: false,
      windowsHide: true
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`tsc -p ${projectRelativePath} failed with exit code ${code ?? 1}`));
      }
    });
  });
}

// Build shared core-client declarations first, then compile the three desktop
// host-plugin packages concurrently without spawning nested npm processes.
try {
  await runTsc("packages/core-client/tsconfig.build.json");
  await Promise.all([
    runTsc("bundled-plugins/com.mangoo.image-viewer/tsconfig.desktop.json"),
    runTsc("bundled-plugins/com.mangoo.todo-notes/tsconfig.desktop.json"),
    runTsc("bundled-plugins/com.mangoo.infinite-desktop/tsconfig.desktop.json")
  ]);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
