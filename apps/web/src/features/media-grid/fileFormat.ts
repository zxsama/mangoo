import type { MediaRecord } from "../../core/types";
import formats from "../../../../../contracts/core-api/text-formats.json" with { type: "json" };

export type FileCategory = "image" | "video" | "document" | "archive" | "code" | "audio" | "font" | "model" | "web" | "file";

const categories: ReadonlyArray<readonly [FileCategory, readonly string[]]> = [
  ["image", ["jpg", "jpeg", "png", "gif", "webp", "tif", "tiff", "bmp", "avif", "heic", "heif", "svg", "psd", "ai", "ico", "ppm"]],
  ["video", ["3g2", "3gp", "3gpp", "asf", "avi", "divx", "f4v", "flv", "m2p", "m2t", "m2ts", "m2v", "m4v", "mkv", "mov", "mp4", "mpe", "mpeg", "mpg", "mts", "mxf", "ogv", "qt", "rm", "rmvb", "vob", "webm", "wmv"]],
  ["document", ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "rtf", "odt", "epub", ...formats.plain]],
  ["archive", ["zip", "7z", "rar", "tar", "gz", "bz2", "xz"]],
  ["web", [...formats.pages, ...formats.links]],
  ["code", formats.code],
  ["audio", ["mp3", "wav", "flac", "aac", "ogg", "m4a", "opus", "aiff"]],
  ["font", ["ttf", "otf", "woff", "woff2"]],
  ["model", ["obj", "stl", "fbx", "gltf", "glb", "blend", "3ds"]]
];
export function categoryExtensions(category: FileCategory | "other"): string[] {
  return [...(categories.find(([key]) => key === category)?.[1] ?? [])];
}

type FormatFile = Pick<MediaRecord, "name" | "ext"> & Partial<Pick<MediaRecord, "kind">>;
const namedSources = new Set(formats.names);
const byExtension = new Map(categories.flatMap(([key, list]) => list.map(ext => [ext, key] as const)));
const sourceFormats = new Set([...formats.code, ...formats.plain]);
const categoryColors: Record<FileCategory, string> = {
  code: "#547afd", document: "#517aec", audio: "#e35790", web: "#169eaf",
  video: "#995ed9", archive: "#dca145", image: "#43a581", font: "#a170af", model: "#4b9ccd", file: "#8596ab"
};
const formatColors: Record<string, string> = {
  pdf: "#e45756", epub: "#4baa79", xls: "#2f9c73", xlsx: "#2f9c73", ppt: "#e47748", pptx: "#e47748",
  js: "#bf8d26", ts: "#367cc1", rs: "#c36b45", py: "#4d89b9", json: "#b47837",
  css: "#875ac4", html: "#e4744d", md: "#627994", txt: "#708dad"
};

export function documentKind(file: FormatFile): "source" | "page" | "link" | null {
  if (file.kind === "video" || file.kind === "image") return null;
  const ext = file.ext?.toLowerCase().replace(/^\./, "") ?? "";
  if (formats.pages.includes(ext)) return "page";
  if (formats.links.includes(ext)) return "link";
  return sourceFormats.has(ext) || namedSources.has(file.name.toLowerCase()) ? "source" : null;
}

const categoryLabels: Record<FileCategory, string> = {
  image: "图片", video: "视频", document: "文档", archive: "压缩包", code: "代码",
  audio: "音频", font: "字体", model: "三维模型", web: "网页", file: "文件"
};

export function fileTypeLabel(file: FormatFile) {
  const { category, extension, label } = resolveFileFormat(file);
  const description = category === "web" && formats.links.includes(extension) ? "网页链接" : categoryLabels[category];
  return extension ? `${description} · ${label}` : description;
}

export function formatByteSize(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }

  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = bytes;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  return `${size.toFixed(unitIndex === 0 ? 0 : size >= 10 ? 1 : 2)} ${units[unitIndex]}`;
}

const palette = ["#77b9fa", "#c5a0f5", "#f2919c", "#e8bb72", "#81c9b1", "#e99ed3", "#a8b8f4", "#a6c977"];

/** Presentation only: these categories never decide decoder or original-read eligibility. */
export function resolveFileFormat(file: FormatFile) {
  const name = file.name.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  const suffix = file.ext?.trim().replace(/^\.+/, "") || (dot > 0 ? name.slice(dot + 1) : "");
  // Control and directional formatting characters must not leak into an overlay label.
  const extension = suffix.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim().toLowerCase();
  const category: FileCategory = file.kind === "video" || file.kind === "image" ? file.kind
    : namedSources.has(name.toLowerCase()) ? "code"
    : byExtension.get(extension) ?? "file";
  let hash = 0;
  for (const character of extension) hash = (hash * 31 + character.codePointAt(0)!) >>> 0;
  return {
    extension,
    label: extension ? extension.toUpperCase() : "FILE",
    showBadge: !["jpg", "jpeg", "png"].includes(extension),
    category,
    color: category === "file" ? palette[hash % palette.length] : category === "video" ? categoryColors.video
      : Object.hasOwn(formatColors, extension) ? formatColors[extension] : categoryColors[category]
  };
}
