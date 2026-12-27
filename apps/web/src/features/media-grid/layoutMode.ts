export type LibraryLayoutMode = "adaptive" | "waterfall" | "grid" | "list";
export type FolderLayoutMode = "cover" | "landscape";

export const LIBRARY_LAYOUT_MODES: Array<{
  value: LibraryLayoutMode;
  label: string;
}> = [
  { value: "adaptive", label: "Adaptive" },
  { value: "waterfall", label: "Waterfall" },
  { value: "grid", label: "Grid" },
  { value: "list", label: "List" }
];

export const FOLDER_LAYOUT_MODES: Array<{
  value: FolderLayoutMode;
  label: string;
  title: string;
}> = [
  { value: "cover", label: "封面 · 竖构图", title: "封面模式（竖构图）" },
  { value: "landscape", label: "图片 · 横构图", title: "图片展示（横构图）" }
];

export const DEFAULT_LIBRARY_LAYOUT_MODE: LibraryLayoutMode = "adaptive";
export const DEFAULT_FOLDER_LAYOUT_MODE: FolderLayoutMode = "cover";
export const DEFAULT_FOLDER_COVER_STACKED = true;

export function isLibraryLayoutMode(value: string | null | undefined): value is LibraryLayoutMode {
  return value === "adaptive" || value === "waterfall" || value === "grid" || value === "list";
}

export function isFolderLayoutMode(value: string | null | undefined): value is FolderLayoutMode {
  return value === "cover" || value === "landscape";
}
