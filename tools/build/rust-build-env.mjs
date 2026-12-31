import fs from "node:fs";
import path from "node:path";
import process from "node:process";

let cachedWindowsLldLink;

function findWindowsLldLink(env = process.env) {
  if (cachedWindowsLldLink !== undefined) {
    return cachedWindowsLldLink;
  }
  const pathEntries = (env.PATH ?? env.Path ?? "")
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const candidates = pathEntries.map((dir) => path.join(dir, "lld-link.exe"));
  const programFiles = env.ProgramFiles ?? env.PROGRAMFILES;
  if (programFiles) {
    candidates.push(path.join(programFiles, "LLVM", "bin", "lld-link.exe"));
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        cachedWindowsLldLink = candidate;
        return candidate;
      }
    } catch {
      // Ignore unreadable PATH entries and continue probing.
    }
  }
  cachedWindowsLldLink = null;
  return null;
}

/**
 * Returns a Cargo execution environment that opts into `lld-link.exe` on
 * Windows MSVC when LLVM is installed locally, while leaving environments
 * without LLVM (or with an explicit linker override) untouched.
 */
export function buildRustEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  if (
    process.platform === "win32" &&
    process.arch === "x64" &&
    env.MANGOO_DISABLE_LLD !== "1" &&
    !env.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER
  ) {
    const lldLink = findWindowsLldLink(env);
    if (lldLink) {
      env.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER = lldLink;
    }
  }
  return env;
}
