/**
 * Pure navigation model for the viewer: ordering a folder like a file manager
 * does and moving through it. Kept free of React and DOM so it is unit tested.
 */

export type ImageSortKey = "name" | "modified" | "size" | "type";
export type ImageSortDirection = "asc" | "desc";

export interface ImageEntry {
  path: string;
  name: string;
  ext: string;
  sizeBytes: number;
  modifiedAtMs: number;
  /** Camera RAW (has an embedded JPEG preview). */
  cameraRaw?: boolean;
  /** The other half of a camera RAW+JPEG pair. */
  pairPath?: string;
  /** Path relative to the opened root folder (used for recursive sorting and local web drops). */
  relativePath?: string;
  /** Browser-dropped File/Blob when running without the Desktop bridge. */
  localFile?: Blob;
}

export interface SortEntriesOptions {
  recursive?: boolean;
  baseDirectory?: string | null;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Natural, case-insensitive name order ("img2" < "img10"), like Explorer. */
export function compareNames(left: string, right: string): number {
  return collator.compare(left, right) || (left < right ? -1 : left > right ? 1 : 0);
}

/**
 * Natural relative-path ordering for recursive folder listings: compares
 * ancestor directory segments first (keeping each folder's images grouped
 * together before its subfolders), then compares filenames naturally.
 */
export function compareRelativePaths(left: string, right: string): number {
  const leftParts = left.split(/[\\/]+/).filter(Boolean);
  const rightParts = right.split(/[\\/]+/).filter(Boolean);
  const leftDirs = leftParts.slice(0, -1);
  const rightDirs = rightParts.slice(0, -1);
  const shared = Math.min(leftDirs.length, rightDirs.length);
  for (let index = 0; index < shared; index += 1) {
    const order = compareNames(leftDirs[index], rightDirs[index]);
    if (order !== 0) return order;
  }
  if (leftDirs.length !== rightDirs.length) return leftDirs.length - rightDirs.length;
  return compareNames(leftParts[leftParts.length - 1] ?? left, rightParts[rightParts.length - 1] ?? right);
}

function relativeSortKey(entry: ImageEntry, baseDirectory?: string | null): string {
  if (entry.relativePath) return entry.relativePath;
  if (baseDirectory) {
    const trimmedBase = baseDirectory.replace(/[\\/]+$/, "");
    const windowsLike = /^[a-zA-Z]:[\\/]|^\\\\/.test(trimmedBase) || /^[a-zA-Z]:[\\/]|^\\\\/.test(entry.path);
    const normalizedBase = windowsLike ? trimmedBase.replace(/\//g, "\\").toLowerCase() : trimmedBase;
    const normalizedPath = windowsLike ? entry.path.replace(/\//g, "\\").toLowerCase() : entry.path;
    const sep = windowsLike ? "\\" : "/";
    if (normalizedPath.startsWith(`${normalizedBase}${sep}`)) {
      return entry.path.slice(trimmedBase.length + 1);
    }
  }
  return entry.path;
}

export function sortEntries(
  entries: readonly ImageEntry[],
  key: ImageSortKey,
  direction: ImageSortDirection,
  options?: SortEntriesOptions
): ImageEntry[] {
  const sign = direction === "asc" ? 1 : -1;
  const recursive = Boolean(options?.recursive);
  const baseDirectory = options?.baseDirectory ?? null;
  const byName = recursive
    ? (a: ImageEntry, b: ImageEntry) =>
        compareRelativePaths(relativeSortKey(a, baseDirectory), relativeSortKey(b, baseDirectory))
        || compareNames(a.name, b.name)
    : (a: ImageEntry, b: ImageEntry) => compareNames(a.name, b.name);
  const compare = (a: ImageEntry, b: ImageEntry): number => {
    switch (key) {
      case "modified":
        return (a.modifiedAtMs - b.modifiedAtMs) * sign || byName(a, b);
      case "size":
        return (a.sizeBytes - b.sizeBytes) * sign || byName(a, b);
      case "type":
        return compareNames(a.ext, b.ext) * sign || byName(a, b);
      case "name":
      default:
        return byName(a, b) * sign;
    }
  };
  return [...entries].sort(compare);
}

/** Case-insensitive on Windows-style paths, exact elsewhere. */
export function samePath(left: string, right: string): boolean {
  if (left === right) return true;
  const windowsLike = /^[a-zA-Z]:[\\/]|^\\\\/.test(left) || /^[a-zA-Z]:[\\/]|^\\\\/.test(right);
  return windowsLike && left.replace(/\//g, "\\").toLowerCase() === right.replace(/\//g, "\\").toLowerCase();
}

export function indexOfPath(entries: readonly ImageEntry[], path: string): number {
  return entries.findIndex((entry) => samePath(entry.path, path));
}

/**
 * Next index when stepping by `delta`. With `loop`, the folder wraps like most
 * viewers; without it the ends clamp. Returns -1 for an empty list.
 */
export function stepIndex(length: number, current: number, delta: number, loop: boolean): number {
  if (length <= 0) return -1;
  const from = current < 0 ? 0 : current;
  const target = from + delta;
  if (loop) return ((target % length) + length) % length;
  return Math.min(length - 1, Math.max(0, target));
}

/**
 * After the current entry disappears (deleted / renamed away), stay at the
 * same position so the user lands on the next picture, as in Explorer viewers.
 */
export function indexAfterRemoval(length: number, removedIndex: number): number {
  if (length <= 0) return -1;
  return Math.min(removedIndex, length - 1);
}

/** Neighbours worth prefetching around `index`, nearest first. */
export function prefetchOrder(length: number, index: number, radius: number, loop: boolean): number[] {
  const result: number[] = [];
  for (let distance = 1; distance <= radius; distance += 1) {
    for (const delta of [distance, -distance]) {
      const candidate = loop
        ? (((index + delta) % length) + length) % length
        : index + delta;
      if (candidate >= 0 && candidate < length && candidate !== index && !result.includes(candidate)) {
        result.push(candidate);
      }
    }
  }
  return result;
}

/** A user-typed new file name: no separators, reserved names or traversal. */
export function validateFileName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "名称不能为空";
  if (trimmed.length > 255) return "名称过长";
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(trimmed)) return "名称不能包含 \\ / : * ? \" < > | 等字符";
  if (trimmed === "." || trimmed === ".." || /[. ]$/.test(trimmed)) return "名称不能以点或空格结尾";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(trimmed)) return "该名称为系统保留名称";
  return null;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[unit]}`;
}

/**
 * Camera RAW+JPEG pairs (the camera wrote both) show as ONE picture: the RAW
 * entry stays (it is the original; its embedded/companion JPEG is one toggle
 * away), the JPEG is hidden. Opening the JPEG itself focuses its RAW.
 */
export function collapseRawPairs(entries: ImageEntry[], keepPath: string | null = null): ImageEntry[] {
  const keep = keepPath?.toLowerCase() ?? null;
  // The JPEG the user opened stands for the pair; its RAW is hidden instead.
  const keptJpeg = keep ? entries.find((entry) => !entry.cameraRaw && entry.pairPath && entry.path.toLowerCase() === keep) : undefined;
  const hiddenRaw = keptJpeg?.pairPath?.toLowerCase() ?? null;
  const raws = new Set(entries.filter((entry) => entry.cameraRaw && entry.pairPath).map((entry) => entry.path.toLowerCase()));
  return entries.filter((entry) => {
    const path = entry.path.toLowerCase();
    if (entry === keptJpeg) return true;
    if (entry.cameraRaw) return path !== hiddenRaw;
    return !entry.pairPath || !raws.has(entry.pairPath.toLowerCase());
  });
}

/** The other half of `entry`'s RAW+JPEG pair, when the pair is shown as one. */
export function hiddenPairOf(entry: ImageEntry | null, visible: readonly ImageEntry[]): string | null {
  if (!entry?.pairPath) return null;
  return visible.some((other) => samePath(other.path, entry.pairPath ?? "")) ? null : entry.pairPath;
}
