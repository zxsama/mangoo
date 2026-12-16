import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

export function sweepEnvironment(env = process.env) {
  const options = { ...env };
  const legacyPrefix = "MANGOO_ARTISTS_SWEEP_";
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith(legacyPrefix)) options["MANGOO_BROWSE_SWEEP_" + key.slice(legacyPrefix.length)] ??= value;
  }
  return options;
}

export function benchmarkRoot(variable, env = process.env) {
  const input = env[variable]?.trim() || env.MANGOO_BENCH_ROOT?.trim();
  if (!input) throw new Error("Set " + variable + " or MANGOO_BENCH_ROOT to a test media directory.");
  const directory = path.resolve(input);
  try {
    if (statSync(directory).isDirectory()) return directory;
  } catch {
    // Filesystem errors include the private source path.
  }
  throw new Error("The configured benchmark media directory is unavailable.");
}

export function requireBenchmarkRoot(variable, env = process.env) {
  try {
    return benchmarkRoot(variable, env);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

function physicalPath(input) {
  let parent = path.resolve(input);
  const tail = [];
  for (;;) {
    try {
      return path.join(realpathSync.native(parent), ...tail);
    } catch (error) {
      if (error.code !== "ENOENT" || path.dirname(parent) === parent) {
        throw new Error("Unable to verify benchmark directory separation.");
      }
      tail.unshift(path.basename(parent));
      parent = path.dirname(parent);
    }
  }
}

function contains(parent, child) {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

export function assertSeparateDirectories(media, scratch) {
  const source = physicalPath(media);
  const output = physicalPath(scratch);
  if (contains(source, output) || contains(output, source) || contains(output, import.meta.dirname)) {
    throw new Error("Use a separate, disposable benchmark data directory outside the media tree.");
  }
}

const hidden = "[redacted]";
const privateField = /(?:password|secret|cookie|authorization|token|apikey|credential|filename|foldername|rootname|medianame|username|hostname|path|directory|datadir|treelabel|folderlabels|medialabels)$|^(?:text|title|name|email|selectedlabel|displayname|labeltext|errorstrip|consoleerrors|xmangoosession|xmangoodesktopcontrol|mangoobasicauth)$/i;
const localPath = /(?:\bfile:(?:[\\/]|%2f)+|(?<![\w])[a-z](?::|%3a)(?:[\\/]|%5c|%2f)|(?:\\|%5c){2}[^\\\s"<>|]+(?:\\|%5c)|(?<![\w:])(?:\/|%2f){2}[^/\s"<>|]+(?:\/|%2f)|(?<![\w.-])(?:\/|%2f)(?:Users|home|private|root|tmp|mnt|Volumes|media|srv|storage|opt|var\/(?:folders|tmp|lib)|run\/media)(?:\/|%2f))[^\r\n"<>|]*/gi;
const privateAddress = /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168|169\.254|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))(?:\.\d{1,3}){2}\b|(?<![\w:])(?:f[cd][a-f\d]{2}|fe[89ab][a-f\d]):[a-f\d:]+/gi;

export function sampleFile(file) {
  const name = path.basename(file);
  return /^(?:small|exactish|medium|large|portrait|png|video_720p|video_1080p)_\d{4}\.(?:jpg|png|mp4)$/.test(name)
    ? name
    : "[sample]";
}

export function benchmarkText(input) {
  return String(input)
    .replace(/(?:https?|wss?):\/\/[^\s"'\x60<>]+/gi, "[endpoint]")
    .replace(/(?:^|[\s?&,;{"])(?:[\w-]*(?:token|secret|password|cookie|api[_-]?key|path)|authorization|x-mangoo-session|x-mangoo-desktop-control|mangoo_basic_auth)["']?\s*[:=]\s*[^\r\n]+/gi, " " + hidden)
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, hidden)
    .replace(localPath, hidden)
    .replace(privateAddress, hidden)
    .replace(/(?<![\w.+-])[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, hidden);
}

export function benchmarkJson(value, indent = 2) {
  return JSON.stringify(value, function (key, item) {
    // Timing records use fixed operation labels. DOM and media labels come from the user's library.
    const mediaLabel = key === "label" && !(Number.isInteger(this.index) && ("elapsedMs" in this || "reason" in this));
    if ((mediaLabel || privateField.test(key.replace(/[-_]/g, ""))) && item != null) {
      return Array.isArray(item) ? item.map(() => hidden) : hidden;
    }
    if (typeof item === "string") return benchmarkText(item);
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const keys = Object.keys(item);
      if (keys.some(k => benchmarkText(k) !== k)) {
        return Object.fromEntries(keys.map(k => [benchmarkText(k), item[k]]));
      }
    }
    return item;
  }, indent);
}

// Decode complete lines before filtering so a split path or credential cannot escape.
export function relayBenchmarkLog(input, output, prefix = "") {
  if (!input) return;
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on("line", line => {
    if (/^\s*[{[]/.test(line)) {
      try {
        output.write(prefix + benchmarkJson(JSON.parse(line), 0) + "\n");
        return;
      } catch {
        // Non-JSON child output still goes through the plain-text filter.
      }
    }
    output.write(prefix + benchmarkText(line) + "\n");
  });
  return lines;
}
