import type { TagRecord } from "@mangoo/core-client";
import type { LibraryFilters } from "../../core/useLibraryData.ts";

export type FileGroupKey = NonNullable<LibraryFilters["fileGroups"]>[number];
export type SizeUnit = "KB" | "MB" | "GB";

export interface ActiveFilterDescriptor {
  key: string;
  label: string;
  color?: string | null;
  tone?: "exclude";
  remove: (current: LibraryFilters) => LibraryFilters;
}

export interface FileTypeModelSpec {
  key: FileGroupKey;
  label: string;
  quickExtensions: readonly string[];
}

export const FILE_TYPE_SPECS: readonly FileTypeModelSpec[] = [
  { key: "image", label: "图片", quickExtensions: ["jpg", "png", "webp", "gif", "psd"] },
  { key: "video", label: "视频", quickExtensions: ["mp4", "mkv", "mov", "webm", "avi"] },
  { key: "audio", label: "音频", quickExtensions: ["mp3", "flac", "wav", "m4a", "ogg"] },
  { key: "document", label: "文档", quickExtensions: ["pdf", "md", "txt", "docx", "xlsx"] },
  { key: "code", label: "代码", quickExtensions: ["ts", "tsx", "py", "rs", "json"] },
  { key: "web", label: "网页", quickExtensions: ["html", "css", "svg", "mhtml"] },
  { key: "archive", label: "压缩包", quickExtensions: ["zip", "7z", "rar", "tar"] },
  { key: "other", label: "其他", quickExtensions: [] }
];

export const DEFAULT_QUICK_EXTENSIONS = ["jpg", "png", "webp", "mp4", "pdf", "zip"] as const;
export const EXCLUDE_QUICK_EXTENSIONS = ["psd", "txt", "zip", "json", "raw", "tmp"] as const;

export const KB = 1024;
export const MB = 1024 * KB;
export const GB = 1024 * MB;

export const SIZE_UNIT_BYTES: Record<SizeUnit, number> = {
  KB,
  MB,
  GB
};

export const SIZE_PRESETS: readonly (readonly [string, number | undefined, number | undefined])[] = [
  ["< 1 MB", undefined, MB - 1],
  ["1–10 MB", MB, 10 * MB - 1],
  ["10–100 MB", 10 * MB, 100 * MB - 1],
  ["100 MB–1 GB", 100 * MB, GB - 1],
  ["≥ 100 MB", 100 * MB, undefined],
  ["≥ 1 GB", GB, undefined]
];

export const TIME_PRESETS = [
  [1, "今天"],
  [7, "近 7 天"],
  [30, "近 30 天"],
  [365, "近一年"]
] as const;

const EXTENSION_TOKEN_PATTERN = /^[a-z0-9_+#-]{1,32}$/;

export function since(days: number): number {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - days + 1);
  return Math.floor(date.getTime() / 1000);
}

export function formatDateInputValue(unixSeconds: number): string {
  const date = new Date(unixSeconds * 1000);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function parseDateInputValue(value: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (
    Number.isNaN(date.getTime()) ||
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return undefined;
  }
  return Math.floor(date.getTime() / 1000);
}

function formatCompactBytes(bytes: number): string {
  if (bytes >= GB && bytes % GB === 0) return `${bytes / GB} GB`;
  if (bytes >= GB) return `${Number((bytes / GB).toFixed(2))} GB`;
  if (bytes >= MB && bytes % MB === 0) return `${bytes / MB} MB`;
  if (bytes >= MB) return `${Number((bytes / MB).toFixed(1))} MB`;
  if (bytes >= KB) return `${Number((bytes / KB).toFixed(0))} KB`;
  return `${bytes} B`;
}

export function formatSizeRangeLabel(minBytes?: number, maxBytes?: number): string | null {
  if (minBytes === undefined && maxBytes === undefined) return null;
  const preset = SIZE_PRESETS.find(([, min, max]) => min === minBytes && max === maxBytes);
  if (preset) return preset[0];
  if (minBytes !== undefined && maxBytes !== undefined) {
    return `${formatCompactBytes(minBytes)}–${formatCompactBytes(maxBytes)}`;
  }
  if (minBytes !== undefined) {
    return `≥ ${formatCompactBytes(minBytes)}`;
  }
  return `≤ ${formatCompactBytes(maxBytes!)}`;
}

export function inferSizeUnit(minBytes?: number, maxBytes?: number): SizeUnit {
  const sample = Math.max(minBytes ?? 0, maxBytes ?? 0);
  if (sample >= GB && sample % MB === 0 && sample >= GB) return "GB";
  if (sample > 0 && sample < MB) return "KB";
  return "MB";
}

export function bytesToUnitInput(bytes: number | undefined, unit: SizeUnit): string {
  if (bytes === undefined) return "";
  const scaled = bytes / SIZE_UNIT_BYTES[unit];
  return Number.isInteger(scaled) ? String(scaled) : String(Number(scaled.toFixed(2)));
}

export function parseExtensionTokens(text: string): {
  tokens: string[];
  invalid: boolean;
} {
  const tokens = [
    ...new Set(
      text
        .toLowerCase()
        .split(/[\s,，;；]+/)
        .map((segment) => segment.replace(/^\.+/, ""))
        .filter(Boolean)
    )
  ];
  const invalid =
    tokens.length > 128 || tokens.some((token) => !EXTENSION_TOKEN_PATTERN.test(token));
  return { tokens, invalid };
}

export function parseExclusionTerms(text: string, mode: "file" | "folder"): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of text.split(/[,，;；\r\n]+/)) {
    let cleaned = raw.trim();
    if (mode === "folder") {
      cleaned = cleaned.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").trim();
    }
    if (!cleaned || cleaned.length > 128) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(cleaned);
    if (terms.length >= 64) break;
  }
  return terms;
}

export function normalizeExclusionTerms(
  values: readonly string[] | undefined,
  mode: "file" | "folder"
): string[] | undefined {
  if (!values?.length) return undefined;
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of values) {
    let cleaned = raw.trim();
    if (mode === "folder") {
      cleaned = cleaned.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").trim();
    }
    if (!cleaned || cleaned.length > 128) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(cleaned);
    if (terms.length >= 64) break;
  }
  return terms.length ? terms : undefined;
}

export function normalizeFilters(filters: LibraryFilters): LibraryFilters {
  const fileGroups = filters.fileGroups?.length ? [...filters.fileGroups] : undefined;
  const extensions = filters.extensions?.length ? [...filters.extensions] : undefined;
  const excludedExtensions = filters.excludedExtensions?.length
    ? [
        ...new Set(
          filters.excludedExtensions
            .map((item) => item.trim().toLowerCase().replace(/^\.+/, ""))
            .filter((item) => EXTENSION_TOKEN_PATTERN.test(item))
        )
      ]
    : undefined;
  const excludedFileTerms = normalizeExclusionTerms(filters.excludedFileTerms, "file");
  const excludedFolderTerms = normalizeExclusionTerms(filters.excludedFolderTerms, "folder");
  return {
    fileGroups,
    extensions,
    excludedExtensions: excludedExtensions?.length ? excludedExtensions : undefined,
    excludedFileTerms,
    excludedFolderTerms,
    minBytes: filters.minBytes,
    maxBytes: filters.maxBytes,
    modifiedSince: filters.modifiedSince,
    minRating: filters.minRating,
    unrated: filters.unrated || undefined,
    favorite: filters.favorite,
    untagged: filters.untagged || undefined,
    tagIds: filters.tagIds.length ? [...filters.tagIds] : []
  };
}

export function areArraysEqual<T>(a?: readonly T[], b?: readonly T[]): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

export function areFiltersEqual(a: LibraryFilters, b: LibraryFilters): boolean {
  return (
    areArraysEqual(a.fileGroups, b.fileGroups) &&
    areArraysEqual(a.extensions, b.extensions) &&
    areArraysEqual(a.excludedExtensions, b.excludedExtensions) &&
    areArraysEqual(a.excludedFileTerms, b.excludedFileTerms) &&
    areArraysEqual(a.excludedFolderTerms, b.excludedFolderTerms) &&
    a.minBytes === b.minBytes &&
    a.maxBytes === b.maxBytes &&
    a.modifiedSince === b.modifiedSince &&
    a.minRating === b.minRating &&
    Boolean(a.unrated) === Boolean(b.unrated) &&
    a.favorite === b.favorite &&
    Boolean(a.untagged) === Boolean(b.untagged) &&
    areArraysEqual(a.tagIds, b.tagIds)
  );
}

export function describeActiveFilters(
  value: LibraryFilters,
  tags?: ReadonlyMap<number, TagRecord>
): ActiveFilterDescriptor[] {
  const items: ActiveFilterDescriptor[] = [];

  for (const spec of FILE_TYPE_SPECS) {
    if (value.fileGroups?.includes(spec.key)) {
      items.push({
        key: `group:${spec.key}`,
        label: spec.label,
        remove: (current) => {
          const nextGroups = (current.fileGroups ?? []).filter((group) => group !== spec.key);
          return normalizeFilters({ ...current, fileGroups: nextGroups });
        }
      });
    }
  }

  for (const ext of value.extensions ?? []) {
    items.push({
      key: `ext:${ext}`,
      label: `.${ext}`,
      remove: (current) => {
        const nextExtensions = (current.extensions ?? []).filter((item) => item !== ext);
        return normalizeFilters({ ...current, extensions: nextExtensions });
      }
    });
  }

  if (value.modifiedSince !== undefined) {
    const preset = TIME_PRESETS.find(([days]) => since(days) === value.modifiedSince);
    items.push({
      key: "time",
      label: preset ? preset[1] : `${formatDateInputValue(value.modifiedSince)} 起`,
      remove: (current) => normalizeFilters({ ...current, modifiedSince: undefined })
    });
  }

  const sizeLabel = formatSizeRangeLabel(value.minBytes, value.maxBytes);
  if (sizeLabel) {
    items.push({
      key: "size",
      label: sizeLabel,
      remove: (current) =>
        normalizeFilters({ ...current, minBytes: undefined, maxBytes: undefined })
    });
  }

  if (value.minRating) {
    items.push({
      key: "rating",
      label: `${value.minRating} 星及以上`,
      remove: (current) => normalizeFilters({ ...current, minRating: undefined })
    });
  }

  if (value.unrated) {
    items.push({
      key: "unrated",
      label: "未评分",
      remove: (current) => normalizeFilters({ ...current, unrated: undefined })
    });
  }

  if (value.favorite !== undefined) {
    items.push({
      key: "favorite",
      label: value.favorite ? "已收藏" : "未收藏",
      remove: (current) => normalizeFilters({ ...current, favorite: undefined })
    });
  }

  if (value.untagged) {
    items.push({
      key: "untagged",
      label: "无标签",
      remove: (current) => normalizeFilters({ ...current, untagged: undefined })
    });
  }

  for (const tagId of value.tagIds) {
    const tag = tags?.get(tagId);
    items.push({
      key: `tag:${tagId}`,
      label: tag?.name ?? `标签 #${tagId}`,
      color: tag?.color,
      remove: (current) =>
        normalizeFilters({
          ...current,
          tagIds: current.tagIds.filter((id) => id !== tagId)
        })
    });
  }

  for (const ext of value.excludedExtensions ?? []) {
    items.push({
      key: `exclude-ext:${ext}`,
      label: `排除 .${ext}`,
      tone: "exclude",
      remove: (current) => {
        const nextExcluded = (current.excludedExtensions ?? []).filter((item) => item !== ext);
        return normalizeFilters({ ...current, excludedExtensions: nextExcluded });
      }
    });
  }

  for (const term of value.excludedFileTerms ?? []) {
    items.push({
      key: `exclude-file:${term.toLowerCase()}`,
      label: `排除文件: ${term}`,
      tone: "exclude",
      remove: (current) => {
        const nextTerms = (current.excludedFileTerms ?? []).filter(
          (item) => item.toLowerCase() !== term.toLowerCase()
        );
        return normalizeFilters({ ...current, excludedFileTerms: nextTerms });
      }
    });
  }

  for (const term of value.excludedFolderTerms ?? []) {
    items.push({
      key: `exclude-folder:${term.toLowerCase()}`,
      label: `排除目录: ${term}`,
      tone: "exclude",
      remove: (current) => {
        const nextTerms = (current.excludedFolderTerms ?? []).filter(
          (item) => item.toLowerCase() !== term.toLowerCase()
        );
        return normalizeFilters({ ...current, excludedFolderTerms: nextTerms });
      }
    });
  }

  return items;
}

export function summarizeFilters(
  value: LibraryFilters,
  tags?: ReadonlyMap<number, TagRecord>
): string[] {
  const labels: string[] = [];
  const types = FILE_TYPE_SPECS.filter((spec) => value.fileGroups?.includes(spec.key)).map(
    (spec) => spec.label
  );
  const formats = value.extensions?.map((ext) => `.${ext}`).join("、");
  const fileTypes = [types.join("、"), formats].filter(Boolean).join(" / ");
  if (fileTypes) labels.push(fileTypes);

  if (value.modifiedSince !== undefined) {
    const preset = TIME_PRESETS.find(([days]) => since(days) === value.modifiedSince);
    labels.push(preset?.[1] ?? `${formatDateInputValue(value.modifiedSince)} 起`);
  }

  const sizeLabel = formatSizeRangeLabel(value.minBytes, value.maxBytes);
  if (sizeLabel) labels.push(sizeLabel);

  if (value.minRating) labels.push(`${value.minRating} 星及以上`);
  if (value.unrated) labels.push("未评分");
  if (value.favorite !== undefined) labels.push(value.favorite ? "已收藏" : "未收藏");
  if (value.untagged) labels.push("无标签");

  if (value.tagIds.length) {
    const names = value.tagIds.map((id) => tags?.get(id)?.name).filter(Boolean);
    labels.push(
      names.length === value.tagIds.length
        ? names.join(" + ")
        : `${value.tagIds.length} 个标签`
    );
  }

  const excludeCount =
    (value.excludedExtensions?.length ?? 0) +
    (value.excludedFileTerms?.length ?? 0) +
    (value.excludedFolderTerms?.length ?? 0);
  if (excludeCount > 0) {
    labels.push(`排除 ${excludeCount} 项`);
  }
  return labels;
}
