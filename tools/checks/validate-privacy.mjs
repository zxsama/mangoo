import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(import.meta.dirname, "../..");
const ignoredFolders = new Set([
  ".git", ".data", ".tmp", "tmp", ".turbo", ".vite", ".codex", ".claude", ".serena", ".agents",
  ".superpowers", "node_modules", "target", "dist", "bench-results"
]);
const unsafeFile = /(?:^|\/)(?:(?!\.env\.example$)\.env(?:\.[^/]*)?|\.netrc|\.npmrc|\.git-credentials|credentials\.json|id_(?:rsa|dsa|ed25519|ecdsa)|[^/]+\.(?:pem|key|pfx|p12|log|user|local\.json|(?:sqlite3?|db)(?:-\w+)?))$/i;
const localAddress = /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168|169\.254|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))(?:\.\d{1,3}){2}\b|(?<![\w:])(?:f[cd][a-f\d]{2}|fe[89ab][a-f\d]):[a-f\d:]{2,}/i;
const machineName = /\b(?:DESKTOP|LAPTOP)-[A-Z\d]{6,12}\b|\b[\dA-Fa-f]{2}(?:[:-][\dA-Fa-f]{2}){5}\b|\bS-1-5-21-(?:\d+-){3}\d+\b|\b[\w-]+\.(?:lan|localdomain|home\.arpa)\b/;
const address = /(?<![\w.+-])[\w.+-]+@([\w-]+(?:\.[\w-]+)*\.[a-z]{2,})\b/gi;
const exampleDomain = /(?:^|\.)(?:invalid|test|example|example\.(?:com|net|org))$/i;
const credential = /-----BEGIN (?:[A-Z\d ]+ )?PRIVATE KEY-----|\b(?:gh[pousr]_[a-z\d]{24,}|github_pat_[\w]{30,}|glpat-[\w-]{16,}|(?:AKIA|ASIA)[A-Z\d]{16}|(?:sk|rk)[-_][\w-]{20,}|AIza[\w-]{30,}|xox[baprs]-[\w-]{15,}|eyJ[\w-]{6,}\.[\w-]{8,}\.[\w-]{8,})\b/i;
const embeddedAuth = /\b[a-z][a-z\d+.-]*:\/\/[^\s/:@"'<>]+:[^\s/@"'<>]+@|[?&](?:access_token|api[_-]?key|password|token|signature|sig)=[\w+%.-]{8,}|\b(?:Basic|Bearer)[ \t]+[A-Za-z\d+/_.=-]{20,}/i;
const assignment = /(?<![\w/.-])(?:[\w-]*(?:password|passwd|passphrase|secret|api[_-]?key|access[_-]?key|private[_-]?key|session[_-]?token|auth[_-]?token|access[_-]?token|refresh[_-]?token|basic[_-]?auth|secret[_-]?key)|token|authorization|x-mangoo-(?:session|desktop-control))["']?\s*[:=]\s*(?:["'\x60]([^"'\x60$\r\n]{4,})["'\x60]|([\w+./=-]{6,})\s*$)/gi;
const testInput = /(?:^|\/)(?:tests?|fixtures)(?:\/|$)|\.test\.[cm]?[jt]sx?$|^tools\/checks\/validate_sqlite_schema\.py$/;
const profilePath = /(?:^|[^\w.-])\/(?:Users|home|mnt|Volumes|run\/user|private\/var|var\/folders)\/[\p{L}\p{N}_.%+-]+|(?:^|[^\w.-])\/(?:[a-z]|cygdrive\/[a-z])\/(?:[\w.-]+\/)+[\w.-]+|(?:^|\/)\.codex\/worktrees\//iu;
const windowsDrive = /(?<![\w.-])[a-z]:(?!\\[sSdDwW][*+?{])[\\/](?!\/)/i;
const namedShare = /(?:^|[\s"'(\x60=])(?:\\{2,}|\/\/)(?:\?\\+UNC\\+)?([\p{L}\p{N}_.-]+)[\\/]+[\p{L}\p{N}_$.-]+/giu;

function decodePath(text) {
  return text.replace(/%(?:25)?(?:3a|2f|5c)|\\(?:u00|x)(?:3a|2f|5c)|&#(?:58|47|92);/gi, code => {
    if (code.startsWith("&")) return String.fromCharCode(Number(code.slice(2, -1)));
    return String.fromCharCode(Number.parseInt(code.slice(-2), 16));
  });
}

function isPrivatePath(decoded, fixture, file) {
  const normalized = decoded.replace(/\\+/g, "/");
  const input = file === "Dockerfile" ? decoded.replace(/--home \/home\/mangoo --create-home/, "") : decoded;
  if (profilePath.test(input) || /(?:^|[^\w.-])\/Users\/[\p{L}\p{N}_.%+-]+/iu.test(normalized) ||
      /\b[a-z]:\/(?:Mangoo|Repos?|Repository|worktrees|Desktop|Downloads|Projects|AppData|Documents(?: and Settings)?|OneDrive|Private|Secrets|Workspace)(?:\/|["'\x60\s]|$)/i.test(normalized)) {
    return true;
  }
  if (!fixture && (windowsDrive.test(input) || /(?:^|[^\w.-])\/(?:root|tmp|private|var\/tmp)\/[\p{L}\p{N}_.%-]+/iu.test(input))) return true;
  for (const [, host] of decoded.matchAll(namedShare)) {
    if (exampleDomain.test(host)) continue;
    if (fixture && /^(?:server|nas|host|fileserver|storage|media|share|fs|aa|\.)$/i.test(host)) continue;
    return true;
  }
  return false;
}

function hasCredential(text, fixture, file) {
  if (credential.test(text)) return true;
  const filtered = fixture
    ? text.replace(/:\/\/[^\s/@"'<>]+@([\w.-]+)/g, (value, host) => exampleDomain.test(host) ? "://" + host : value)
    : text;
  if (embeddedAuth.test(filtered)) return true;
  for (const [, quoted, bare] of text.matchAll(assignment)) {
    const value = quoted ?? bare;
    if (bare && /\.[cm]?[jt]sx?$|\.rs$/.test(file) && /^[a-z_]\w*(?:\.[a-z_]\w*)*$/i.test(bare)) continue;
    if (/^(?:--|<|\[|process\.env\.|env\.|null$|false$|true$|undefined$)/i.test(value)) continue;
    if (/^(?:test|fixture|dummy|fake|sample|example|placeholder|mock|redacted)(?:[-_. ]|$)/i.test(value)) continue;
    if (fixture && (value.length < 16 || /\b(?:test|fixture|dummy|mock|sample|secret|fake)\b/i.test(value))) continue;
    return true;
  }
  return false;
}

function category(line, file, fixture, identity) {
  const decoded = decodePath(line);
  if (identity?.test(decoded)) return "local identity";
  if (isPrivatePath(decoded, fixture, file)) return "machine path";
  if (hasCredential(decoded, fixture, file)) return "credential";
  if (localAddress.test(decoded) || machineName.test(decoded)) return "private network or machine identifier";
  for (const [, domain] of decoded.matchAll(address)) {
    if (!exampleDomain.test(domain)) return "email address";
  }
  return null;
}

export function inspectFile(file, contents, identity) {
  const fileIssue = unsafeFile.test(file) || /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|secrets)\/(?!\.gitignore$)/.test(file)
    || /[\x00-\x1f]/.test(file) || category(file, "", false, identity);
  if (fileIssue) {
    const id = createHash("sha256").update(file).digest("hex").slice(0, 10);
    return [`[file-${id}] sensitive filename`];
  }
  const findings = [];
  const fixture = testInput.test(file);
  let rustTestModule = false;
  let testAttribute = false;
  let number = 0;
  for (const line of contents.split(/\r?\n/)) {
    number++;
    if (!fixture && file.endsWith(".rs")) {
      if (testAttribute && /^(?:pub\s+)?mod \w+\s*\{/.test(line)) rustTestModule = true;
      if (/^}/.test(line)) rustTestModule = false;
      testAttribute = /^#\[cfg\(test\)\]/.test(line);
    }
    // Compact SVG path decimals can look like a dotted IP address.
    const text = file.endsWith(".svg") ? line.replace(/\bd="[mM][MmLlHhVvCcSsQqTtAaZzEe\d+.,\s-]+"/g, "") : line;
    const issue = category(text, file, fixture || rustTestModule, identity);
    if (issue) findings.push(`${file}:${number} ${issue}`);
  }
  return findings;
}

function git(...args) {
  return execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
}

function gitFiles(...args) {
  return new Set(git(...args, "-z").toString("utf8").split("\0").filter(Boolean));
}

function decodeContents(bytes) {
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf16le" : "utf8";
  return bytes.toString(encoding);
}

function* sourceTree(directory = "") {
  for (const item of readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const name = path.posix.join(directory, item.name);
    if (!item.isDirectory()) yield name;
    else if (!ignoredFolders.has(item.name)) yield* sourceTree(name);
  }
}

function localIdentity() {
  const names = [process.env.USERNAME, process.env.USER, hostname(), path.basename(homedir())]
    .filter(name => name && name.length >= 5 && !/^(?:administrator|admin|default|docker|runner|build|builder|jenkins|ubuntu|developer|guest|system|public|users)$/i.test(name));
  if (!names.length) return null;
  const escaped = [...new Set(names)].map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`(?<![a-z0-9])(?:${escaped.join("|")})(?![a-z0-9])`, "i");
}

export function checkRepository() {
  const inGit = existsSync(path.join(root, ".git"));
  const files = inGit ? gitFiles("ls-files", "--cached", "--others", "--exclude-standard") : sourceTree();
  const identity = localIdentity();
  const findings = [];
  let checked = 0;
  for (const file of files) {
    const full = path.join(root, file);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(full);
      if (path.isAbsolute(target) || path.relative(root, path.resolve(path.dirname(full), target)).startsWith("..")) {
        findings.push("Source link points outside the project");
        continue;
      }
      findings.push(...inspectFile(file, target, identity));
    } else if (stat.isFile()) {
      findings.push(...inspectFile(file, decodeContents(readFileSync(full)), identity));
    } else {
      findings.push("Unexpected source entry");
    }
    checked++;
  }
  // Partial staging can leave a private value in the index even when the working copy is clean.
  if (inGit) {
    const staged = gitFiles("diff", "--cached", "--no-renames", "--name-only", "--diff-filter=ACMT");
    if (staged.size) {
      for (const file of gitFiles("diff", "--no-renames", "--name-only")) {
        if (!staged.has(file)) continue;
        const contents = decodeContents(git("cat-file", "blob", ":" + file));
        for (const issue of inspectFile(file, contents, identity)) findings.push("[staged] " + issue);
      }
    }
  }
  return { checked, findings };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { checked, findings } = checkRepository();
    if (findings.length) {
      console.error(`Privacy check found ${findings.length} issue(s) in ${checked} files.`);
      for (const location of findings.slice(0, 60)) console.error(location);
      process.exitCode = 1;
    } else {
      console.log(`PASS: privacy check for ${checked} project files`);
    }
  } catch {
    console.error("Privacy check could not read the project. No file contents were printed.");
    process.exitCode = 1;
  }
}
