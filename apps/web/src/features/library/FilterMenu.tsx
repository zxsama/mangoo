import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TagRecord } from "@mangoo/core-client";
import type { LibraryFilters } from "../../core/useLibraryData";
import {
  Calendar,
  Check,
  Compass,
  Database,
  File,
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileText,
  FileVideo,
  Heart,
  RotateCcw,
  SlidersHorizontal,
  Star,
  Tag,
  X,
  type AppIcon
} from "../../design/icons";
import {
  AnchoredOverlay,
  OverlayMenuItem,
  OverlayMenuList,
  OverlayMenuSearchField
} from "../../design/overlays";
import { LiquidGlassButton } from "../../design/liquid-glass";
import { titlebarIcon } from "../../design/tokens";

type FileGroupKey = NonNullable<LibraryFilters["fileGroups"]>[number];
type SizeUnit = "KB" | "MB" | "GB";
type FilterCategoryId = "file-type" | "time" | "size" | "rating" | "tags";

const SUBMENU_HOVER_CLOSE_DELAY_MS = 160;

interface FilterMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value: LibraryFilters;
  tags: TagRecord[];
  onApply: (value: LibraryFilters) => void;
}

export interface ActiveFilterDescriptor {
  key: string;
  label: string;
  color?: string | null;
  remove: (current: LibraryFilters) => LibraryFilters;
}

interface FileTypeSpec {
  key: FileGroupKey;
  label: string;
  icon: AppIcon;
  quickExtensions: readonly string[];
}

const FILE_TYPES: readonly FileTypeSpec[] = [
  { key: "image", label: "图片", icon: FileImage, quickExtensions: ["jpg", "png", "webp", "gif", "psd"] },
  { key: "video", label: "视频", icon: FileVideo, quickExtensions: ["mp4", "mkv", "mov", "webm", "avi"] },
  { key: "audio", label: "音频", icon: FileAudio, quickExtensions: ["mp3", "flac", "wav", "m4a", "ogg"] },
  { key: "document", label: "文档", icon: FileText, quickExtensions: ["pdf", "md", "txt", "docx", "xlsx"] },
  { key: "code", label: "代码", icon: FileCode2, quickExtensions: ["ts", "tsx", "py", "rs", "json"] },
  { key: "web", label: "网页", icon: Compass, quickExtensions: ["html", "css", "svg", "mhtml"] },
  { key: "archive", label: "压缩包", icon: FileArchive, quickExtensions: ["zip", "7z", "rar", "tar"] },
  { key: "other", label: "其他", icon: File, quickExtensions: [] }
];

const DEFAULT_QUICK_EXTENSIONS = ["jpg", "png", "webp", "mp4", "pdf", "zip"] as const;

const KB = 1024;
const MB = 1024 * KB;
const GB = 1024 * MB;

const SIZE_UNIT_BYTES: Record<SizeUnit, number> = {
  KB,
  MB,
  GB
};

const SIZE_PRESETS: readonly (readonly [string, number | undefined, number | undefined])[] = [
  ["< 1 MB", undefined, MB - 1],
  ["1–10 MB", MB, 10 * MB - 1],
  ["10–100 MB", 10 * MB, 100 * MB - 1],
  ["100 MB–1 GB", 100 * MB, GB - 1],
  ["≥ 100 MB", 100 * MB, undefined],
  ["≥ 1 GB", GB, undefined]
];

const TIME_PRESETS = [
  [1, "今天"],
  [7, "近 7 天"],
  [30, "近 30 天"],
  [365, "近一年"]
] as const;

const EXTENSION_TOKEN_PATTERN = /^[a-z0-9_+#-]{1,32}$/;

function since(days: number): number {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - days + 1);
  return Math.floor(date.getTime() / 1000);
}

function formatDateInputValue(unixSeconds: number): string {
  const date = new Date(unixSeconds * 1000);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseDateInputValue(value: string): number | undefined {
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

function formatSizeRangeLabel(minBytes?: number, maxBytes?: number): string | null {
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

function inferSizeUnit(minBytes?: number, maxBytes?: number): SizeUnit {
  const sample = Math.max(minBytes ?? 0, maxBytes ?? 0);
  if (sample >= GB && sample % MB === 0 && sample >= GB) return "GB";
  if (sample > 0 && sample < MB) return "KB";
  return "MB";
}

function bytesToUnitInput(bytes: number | undefined, unit: SizeUnit): string {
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

function normalizeFilters(filters: LibraryFilters): LibraryFilters {
  const fileGroups = filters.fileGroups?.length ? [...filters.fileGroups] : undefined;
  const extensions = filters.extensions?.length ? [...filters.extensions] : undefined;
  return {
    fileGroups,
    extensions,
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

function areArraysEqual<T>(a?: readonly T[], b?: readonly T[]): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

export function areFiltersEqual(a: LibraryFilters, b: LibraryFilters): boolean {
  return (
    areArraysEqual(a.fileGroups, b.fileGroups) &&
    areArraysEqual(a.extensions, b.extensions) &&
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

  for (const spec of FILE_TYPES) {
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

  return items;
}

export function summarizeFilters(
  value: LibraryFilters,
  tags?: ReadonlyMap<number, TagRecord>
): string[] {
  const labels: string[] = [];
  const types = FILE_TYPES.filter((spec) => value.fileGroups?.includes(spec.key)).map(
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
  return labels;
}

function FilterChoice({
  active,
  children,
  className,
  onClick,
  showCheck = false,
  title
}: {
  active: boolean;
  children: ReactNode;
  className?: string;
  onClick: () => void;
  showCheck?: boolean;
  title?: string;
}) {
  return (
    <button
      aria-checked={active}
      className={className ? `filter-menu-item ${className}` : "filter-menu-item"}
      data-overlay-menu-item="true"
      role="menuitemcheckbox"
      title={title}
      onClick={onClick}
      type="button"
    >
      {children}
      {showCheck && active ? (
        <Check aria-hidden="true" className="filter-menu-check" size={12} weight="bold" />
      ) : null}
    </button>
  );
}

const CATEGORY_META: Record<
  FilterCategoryId,
  { label: string; icon: AppIcon; width: number }
> = {
  "file-type": { label: "文件类型", icon: FileImage, width: 260 },
  time: { label: "修改时间", icon: Calendar, width: 244 },
  size: { label: "文件大小", icon: Database, width: 256 },
  rating: { label: "评分与收藏", icon: Star, width: 244 },
  tags: { label: "标签", icon: Tag, width: 248 }
};

export function FilterMenu({ open, onOpenChange, value, tags, onApply }: FilterMenuProps) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const count = summarizeFilters(value).length;
  const [submenu, setSubmenu] = useState<{
    category: FilterCategoryId;
    anchor: HTMLElement;
    autoFocus: boolean;
  } | null>(null);
  const lastSubmenuRef = useRef<{
    category: FilterCategoryId;
    anchor: HTMLElement;
    autoFocus: boolean;
  } | null>(null);
  if (open && submenu) {
    lastSubmenuRef.current = submenu;
  }
  const closeTimerRef = useRef<number | null>(null);

  const cancelSubmenuClose = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const scheduleSubmenuClose = () => {
    if (!submenu) return;
    cancelSubmenuClose();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setSubmenu(null);
    }, SUBMENU_HOVER_CLOSE_DELAY_MS);
  };

  const openCategorySubmenu = (
    category: FilterCategoryId,
    anchor: HTMLElement,
    autoFocus: boolean
  ) => {
    cancelSubmenuClose();
    setSubmenu((current) => {
      if (current && current.category === category && current.anchor === anchor && current.autoFocus === autoFocus) {
        return current;
      }
      return { category, anchor, autoFocus };
    });
  };

  useEffect(() => {
    if (!open) {
      cancelSubmenuClose();
      setSubmenu(null);
    }
  }, [open]);

  useEffect(() => () => cancelSubmenuClose(), []);

  useEffect(() => {
    if (!open || !submenu) {
      cancelSubmenuClose();
      return;
    }
    const handleMouseOver = (event: Event) => {
      if (!(event.target instanceof Element)) return;
      const submenuLayer = event.target.closest<HTMLElement>("#filter-submenu");
      if (submenuLayer) {
        cancelSubmenuClose();
      }
    };
    document.addEventListener("mouseover", handleMouseOver, true);
    return () => {
      document.removeEventListener("mouseover", handleMouseOver, true);
    };
  }, [open, submenu]);

  const normalizedValue = useMemo(() => normalizeFilters(value), [value]);
  const [extensionText, setExtensionText] = useState(() => value.extensions?.join(", ") ?? "");
  const [tagText, setTagText] = useState("");
  const [tagLimit, setTagLimit] = useState(24);
  const [sizeUnit, setSizeUnit] = useState<SizeUnit>(() =>
    inferSizeUnit(value.minBytes, value.maxBytes)
  );
  const [minSizeInput, setMinSizeInput] = useState(() =>
    bytesToUnitInput(value.minBytes, inferSizeUnit(value.minBytes, value.maxBytes))
  );
  const [maxSizeInput, setMaxSizeInput] = useState(() =>
    bytesToUnitInput(value.maxBytes, inferSizeUnit(value.minBytes, value.maxBytes))
  );

  useEffect(() => {
    const nextExt = value.extensions?.join(", ") ?? "";
    setExtensionText((current) => {
      const currentParsed = parseExtensionTokens(current);
      if (!currentParsed.invalid && areArraysEqual(currentParsed.tokens, value.extensions)) {
        return current;
      }
      return nextExt;
    });
    const matchedPreset = SIZE_PRESETS.find(
      ([, min, max]) => min === value.minBytes && max === value.maxBytes
    );
    if (matchedPreset || (value.minBytes === undefined && value.maxBytes === undefined)) {
      setMinSizeInput("");
      setMaxSizeInput("");
    }
  }, [value.extensions, value.minBytes, value.maxBytes]);

  const tagsById = useMemo(() => new Map(tags.map((tag) => [tag.id, tag])), [tags]);
  const groups = normalizedValue.fileGroups ?? [];
  const selectedTags = useMemo(() => new Set(normalizedValue.tagIds), [normalizedValue.tagIds]);
  const { invalid: extensionInvalid } = useMemo(
    () => parseExtensionTokens(extensionText),
    [extensionText]
  );

  const customSizeParse = useMemo(() => {
    const minTrim = minSizeInput.trim();
    const maxTrim = maxSizeInput.trim();
    if (!minTrim && !maxTrim) {
      return { invalid: false, error: null as string | null };
    }
    const minNum = minTrim ? Number(minTrim) : undefined;
    const maxNum = maxTrim ? Number(maxTrim) : undefined;
    if (
      (minNum !== undefined && (!Number.isFinite(minNum) || minNum < 0)) ||
      (maxNum !== undefined && (!Number.isFinite(maxNum) || maxNum < 0))
    ) {
      return { invalid: true, error: "请输入大于等于 0 的数字。" };
    }
    if (minNum !== undefined && maxNum !== undefined && minNum > maxNum) {
      return { invalid: true, error: "最小值不能大于最大值。" };
    }
    return { invalid: false, error: null as string | null };
  }, [minSizeInput, maxSizeInput]);

  const quickExtensions = useMemo(() => {
    if (groups.length === 0) {
      return [...DEFAULT_QUICK_EXTENSIONS];
    }
    const collected: string[] = [];
    for (const spec of FILE_TYPES) {
      if (groups.includes(spec.key)) {
        for (const ext of spec.quickExtensions) {
          if (!collected.includes(ext)) collected.push(ext);
        }
      }
    }
    return collected.slice(0, 8);
  }, [groups]);

  const filteredTags = useMemo(() => {
    const query = tagText.trim().toLowerCase();
    const matches = query
      ? tags.filter((tag) => tag.name.toLowerCase().includes(query))
      : tags;
    if (!selectedTags.size) return matches;
    return [
      ...matches.filter((tag) => selectedTags.has(tag.id)),
      ...matches.filter((tag) => !selectedTags.has(tag.id))
    ];
  }, [tags, tagText, selectedTags]);

  const commitFilters = (next: LibraryFilters) => {
    const normalized = normalizeFilters(next);
    if (!areFiltersEqual(normalized, normalizedValue)) {
      onApply(normalized);
    }
  };

  const patchAndApply = (delta: Partial<LibraryFilters>) => {
    commitFilters({ ...normalizedValue, ...delta });
  };

  const syncCustomSize = (nextMinText: string, nextMaxText: string, unit: SizeUnit) => {
    const minTrim = nextMinText.trim();
    const maxTrim = nextMaxText.trim();
    if (!minTrim && !maxTrim) {
      patchAndApply({ minBytes: undefined, maxBytes: undefined });
      return;
    }
    const minNum = minTrim ? Number(minTrim) : undefined;
    const maxNum = maxTrim ? Number(maxTrim) : undefined;
    if (
      (minNum !== undefined && (!Number.isFinite(minNum) || minNum < 0)) ||
      (maxNum !== undefined && (!Number.isFinite(maxNum) || maxNum < 0))
    ) {
      return;
    }
    const factor = SIZE_UNIT_BYTES[unit];
    const nextMinBytes = minNum !== undefined ? Math.round(minNum * factor) : undefined;
    const nextMaxBytes = maxNum !== undefined ? Math.round(maxNum * factor) : undefined;
    if (nextMinBytes !== undefined && nextMaxBytes !== undefined && nextMinBytes > nextMaxBytes) {
      return;
    }
    patchAndApply({ minBytes: nextMinBytes, maxBytes: nextMaxBytes });
  };

  const toggleExtensionToken = (ext: string) => {
    const current = normalizedValue.extensions ?? [];
    const nextTokens = current.includes(ext)
      ? current.filter((item) => item !== ext)
      : [...current, ext];
    setExtensionText(nextTokens.join(", "));
    patchAndApply({ extensions: nextTokens.length ? nextTokens : undefined });
  };

  const activeDescriptors = useMemo(
    () => describeActiveFilters(normalizedValue, tagsById),
    [normalizedValue, tagsById]
  );

  const categorySummaries = useMemo(() => {
    const typeParts = [
      ...FILE_TYPES.filter((spec) => groups.includes(spec.key)).map((spec) => spec.label),
      ...(normalizedValue.extensions ?? []).map((ext) => `.${ext}`)
    ];
    const typeSummary =
      typeParts.length === 0
        ? "全部"
        : typeParts.length <= 2
          ? typeParts.join("、")
          : `${typeParts.slice(0, 2).join("、")} +${typeParts.length - 2}`;

    const matchedTime = TIME_PRESETS.find(([days]) => since(days) === normalizedValue.modifiedSince);
    const timeSummary =
      normalizedValue.modifiedSince === undefined
        ? "不限"
        : matchedTime?.[1] ?? `${formatDateInputValue(normalizedValue.modifiedSince)} 起`;

    const sizeSummary = formatSizeRangeLabel(normalizedValue.minBytes, normalizedValue.maxBytes) ?? "不限";

    const ratingParts: string[] = [];
    if (normalizedValue.favorite === true) ratingParts.push("已收藏");
    else if (normalizedValue.favorite === false) ratingParts.push("未收藏");
    if (normalizedValue.unrated) ratingParts.push("未评分");
    else if (normalizedValue.minRating) ratingParts.push(`${normalizedValue.minRating}+ 星`);
    const ratingSummary = ratingParts.length ? ratingParts.join(" · ") : "不限";

    let tagSummary = "不限";
    if (normalizedValue.untagged) {
      tagSummary = "无标签";
    } else if (normalizedValue.tagIds.length === 1) {
      tagSummary = tagsById.get(normalizedValue.tagIds[0])?.name ?? "1 个标签";
    } else if (normalizedValue.tagIds.length > 1) {
      tagSummary = `已选 ${normalizedValue.tagIds.length} 个`;
    }

    return {
      "file-type": { text: typeSummary, active: typeParts.length > 0 },
      time: { text: timeSummary, active: normalizedValue.modifiedSince !== undefined },
      size: {
        text: sizeSummary,
        active: normalizedValue.minBytes !== undefined || normalizedValue.maxBytes !== undefined
      },
      rating: { text: ratingSummary, active: ratingParts.length > 0 },
      tags: {
        text: tagSummary,
        active: Boolean(normalizedValue.untagged) || normalizedValue.tagIds.length > 0
      }
    } as Record<FilterCategoryId, { text: string; active: boolean }>;
  }, [groups, normalizedValue, tagsById]);

  const handleResetAll = () => {
    setExtensionText("");
    setTagText("");
    setMinSizeInput("");
    setMaxSizeInput("");
    commitFilters({ tagIds: [] });
  };

  const renderedSubmenu = open ? (submenu ?? lastSubmenuRef.current) : lastSubmenuRef.current;
  const submenuOpen = open && submenu !== null;
  const activeCategory = renderedSubmenu?.category ?? "file-type";
  const ActiveCategoryIcon = CATEGORY_META[activeCategory].icon;
  const activeCategoryHasSelection = categorySummaries[activeCategory].active;

  const clearCategory = (category: FilterCategoryId) => {
    if (category === "file-type") {
      setExtensionText("");
      patchAndApply({ fileGroups: undefined, extensions: undefined });
    } else if (category === "time") {
      patchAndApply({ modifiedSince: undefined });
    } else if (category === "size") {
      setMinSizeInput("");
      setMaxSizeInput("");
      patchAndApply({ minBytes: undefined, maxBytes: undefined });
    } else if (category === "rating") {
      patchAndApply({ minRating: undefined, unrated: undefined, favorite: undefined });
    } else if (category === "tags") {
      patchAndApply({ untagged: undefined, tagIds: [] });
    }
  };

  const renderSubmenuContent = (category: FilterCategoryId) => {
    if (category === "file-type") {
      return (
        <>
          <div className="filter-menu-section" aria-label="文件类型" data-filter-group="Kind" role="group">
            <div className="filter-menu-section-head">
              <div className="filter-menu-section-title">分类（可多选）</div>
              <span className="filter-menu-section-hint">点击即生效</span>
            </div>
            <div className="filter-menu-options filter-menu-types">
              {FILE_TYPES.map(({ key, label, icon: Icon }) => {
                const active = groups.includes(key);
                return (
                  <FilterChoice
                    active={active}
                    className="filter-menu-type-item"
                    key={key}
                    showCheck
                    onClick={() => {
                      patchAndApply({
                        fileGroups: active
                          ? groups.filter((group) => group !== key)
                          : [...groups, key]
                      });
                    }}
                  >
                    <Icon
                      aria-hidden="true"
                      className="filter-menu-type-icon"
                      size={14}
                      weight={active ? "fill" : "regular"}
                    />
                    <span>{label}</span>
                  </FilterChoice>
                );
              })}
            </div>
          </div>

          <div className="filter-menu-section" aria-label="扩展名" role="group">
            <div className="filter-menu-section-head">
              <div className="filter-menu-section-title">格式扩展名</div>
              <span className="filter-menu-section-hint">多选</span>
            </div>
            {quickExtensions.length > 0 ? (
              <div className="filter-menu-ext-presets" aria-label="常用格式快捷切换">
                {quickExtensions.map((ext) => {
                  const active = (normalizedValue.extensions ?? []).includes(ext);
                  return (
                    <FilterChoice
                      active={active}
                      className="filter-menu-ext-chip"
                      key={ext}
                      onClick={() => toggleExtensionToken(ext)}
                    >
                      .{ext}
                    </FilterChoice>
                  );
                })}
              </div>
            ) : null}
            <OverlayMenuSearchField
              aria-invalid={extensionInvalid}
              aria-label="按扩展名筛选"
              onChange={(event) => {
                const text = event.target.value;
                setExtensionText(text);
                const parsed = parseExtensionTokens(text);
                if (!parsed.invalid) {
                  patchAndApply({ extensions: parsed.tokens.length ? parsed.tokens : undefined });
                }
              }}
              onKeyDown={(event) => {
                if (event.key !== "Escape") event.stopPropagation();
              }}
              placeholder={groups.length ? "限定扩展名，如 mp4, mkv" : "输入扩展名，如 png, webp"}
              value={extensionText}
            />
            {extensionInvalid ? (
              <span role="alert" className="filter-menu-error">
                用空格或逗号分隔扩展名，最多 128 项。
              </span>
            ) : null}
          </div>
        </>
      );
    }

    if (category === "time") {
      return (
        <>
          <div className="filter-menu-section" aria-label="快捷时间" role="group">
            <div className="filter-menu-options filter-menu-times">
              {TIME_PRESETS.map(([days, label]) => {
                const time = since(days);
                const active = normalizedValue.modifiedSince === time;
                return (
                  <FilterChoice
                    active={active}
                    key={days}
                    onClick={() => patchAndApply({ modifiedSince: active ? undefined : time })}
                  >
                    {label}
                  </FilterChoice>
                );
              })}
            </div>
          </div>

          <div className="filter-menu-section" aria-label="自定义起始日期" role="group">
            <label className="filter-menu-date-row">
              <span className="filter-menu-inline-label">起始日期</span>
              <input
                aria-label="自定义修改起始日期"
                className="filter-menu-date-input"
                data-pointer-glow="off"
                max={formatDateInputValue(Math.floor(Date.now() / 1000))}
                onChange={(event) => {
                  const parsed = parseDateInputValue(event.target.value);
                  patchAndApply({ modifiedSince: parsed });
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Escape") event.stopPropagation();
                }}
                type="date"
                value={
                  normalizedValue.modifiedSince
                    ? formatDateInputValue(normalizedValue.modifiedSince)
                    : ""
                }
              />
            </label>
          </div>
        </>
      );
    }

    if (category === "size") {
      const hasCustomSizeInput = Boolean(minSizeInput.trim() || maxSizeInput.trim());
      return (
        <>
          <div className="filter-menu-section" aria-label="常用大小区间" role="group">
            <div className="filter-menu-options filter-menu-sizes">
              {SIZE_PRESETS.map(([label, minBytes, maxBytes]) => {
                const active =
                  !hasCustomSizeInput &&
                  normalizedValue.minBytes === minBytes &&
                  normalizedValue.maxBytes === maxBytes;
                return (
                  <FilterChoice
                    key={label}
                    active={active}
                    onClick={() => {
                      setMinSizeInput("");
                      setMaxSizeInput("");
                      patchAndApply({
                        minBytes: active ? undefined : minBytes,
                        maxBytes: active ? undefined : maxBytes
                      });
                    }}
                  >
                    {label}
                  </FilterChoice>
                );
              })}
            </div>
          </div>

          <div className="filter-menu-section" aria-label="自定义范围" role="group">
            <div className="filter-menu-section-head">
              <div className="filter-menu-section-title">自定义区间</div>
            </div>
            <div className="filter-menu-size-custom">
              <input
                aria-invalid={customSizeParse.invalid}
                aria-label="最小文件大小"
                className="filter-menu-number-input"
                data-pointer-glow="off"
                inputMode="decimal"
                min="0"
                onChange={(event) => {
                  const nextMin = event.target.value;
                  setMinSizeInput(nextMin);
                  syncCustomSize(nextMin, maxSizeInput, sizeUnit);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Escape") event.stopPropagation();
                }}
                placeholder="最小"
                step="any"
                type="number"
                value={minSizeInput}
              />
              <span aria-hidden="true" className="filter-menu-range-sep">–</span>
              <input
                aria-invalid={customSizeParse.invalid}
                aria-label="最大文件大小"
                className="filter-menu-number-input"
                data-pointer-glow="off"
                inputMode="decimal"
                min="0"
                onChange={(event) => {
                  const nextMax = event.target.value;
                  setMaxSizeInput(nextMax);
                  syncCustomSize(minSizeInput, nextMax, sizeUnit);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Escape") event.stopPropagation();
                }}
                placeholder="最大"
                step="any"
                type="number"
                value={maxSizeInput}
              />
              <div className="filter-menu-unit-switch" role="group" aria-label="文件大小单位">
                {(["KB", "MB", "GB"] as const).map((unit) => (
                  <button
                    aria-checked={sizeUnit === unit}
                    className="filter-menu-unit-btn"
                    data-pointer-glow="off"
                    key={unit}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      setSizeUnit(unit);
                      syncCustomSize(minSizeInput, maxSizeInput, unit);
                    }}
                    role="menuitemcheckbox"
                    type="button"
                  >
                    {unit}
                  </button>
                ))}
              </div>
            </div>
            {customSizeParse.error ? (
              <span role="alert" className="filter-menu-error">
                {customSizeParse.error}
              </span>
            ) : null}
          </div>
        </>
      );
    }

    if (category === "rating") {
      return (
        <>
          <div className="filter-menu-section" aria-label="收藏状态" data-filter-group="Favorite" role="group">
            <div className="filter-menu-section-head">
              <div className="filter-menu-section-title">收藏</div>
            </div>
            <div className="filter-menu-options filter-menu-flags">
              <FilterChoice
                active={normalizedValue.favorite === true}
                onClick={() =>
                  patchAndApply({ favorite: normalizedValue.favorite === true ? undefined : true })
                }
              >
                <Heart
                  aria-hidden="true"
                  size={12}
                  weight={normalizedValue.favorite === true ? "fill" : "regular"}
                />
                <span>已收藏</span>
              </FilterChoice>
              <FilterChoice
                active={normalizedValue.favorite === false}
                onClick={() =>
                  patchAndApply({ favorite: normalizedValue.favorite === false ? undefined : false })
                }
              >
                <span>未收藏</span>
              </FilterChoice>
            </div>
          </div>

          <div className="filter-menu-section" aria-label="评分" data-filter-group="Rating" role="group">
            <div className="filter-menu-section-head">
              <div className="filter-menu-section-title">评分</div>
            </div>
            <div className="filter-menu-options filter-menu-rating">
              <FilterChoice
                active={Boolean(normalizedValue.unrated)}
                className="filter-menu-rating-unrated"
                onClick={() =>
                  patchAndApply({
                    unrated: normalizedValue.unrated ? undefined : true,
                    minRating: undefined
                  })
                }
              >
                未评分
              </FilterChoice>
              {([1, 2, 3, 4, 5] as const).map((rating) => {
                const active = normalizedValue.minRating === rating;
                return (
                  <FilterChoice
                    key={rating}
                    active={active}
                    onClick={() =>
                      patchAndApply({
                        minRating: active ? undefined : rating,
                        unrated: undefined
                      })
                    }
                    title={`评分 ${rating} 星及以上`}
                  >
                    <Star aria-hidden="true" size={11} weight={active ? "fill" : "regular"} />
                    <span>{rating}+</span>
                  </FilterChoice>
                );
              })}
            </div>
          </div>
        </>
      );
    }

    return (
      <div className="filter-menu-section" aria-label="标签筛选" data-filter-group="Tags" role="group">
        <div className="filter-menu-section-head">
          <div className="filter-menu-section-title">
            可多选{selectedTags.size ? ` · 已选 ${selectedTags.size}` : ""}
          </div>
          <FilterChoice
            active={Boolean(normalizedValue.untagged)}
            className="filter-menu-inline-toggle"
            onClick={() =>
              patchAndApply({
                untagged: normalizedValue.untagged ? undefined : true,
                tagIds: []
              })
            }
          >
            无标签
          </FilterChoice>
        </div>
        {tags.length > 0 ? (
          <>
            {tags.length > 6 ? (
              <OverlayMenuSearchField
                aria-label="查找标签"
                onChange={(event) => {
                  setTagText(event.target.value);
                  setTagLimit(24);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Escape") event.stopPropagation();
                }}
                placeholder="查找标签"
                value={tagText}
              />
            ) : null}
            <div className="filter-menu-tags">
              {filteredTags.slice(0, tagLimit).map((tag) => {
                const active = selectedTags.has(tag.id);
                return (
                  <button
                    aria-checked={active}
                    className="filter-menu-item filter-menu-tag"
                    data-overlay-menu-item="true"
                    key={tag.id}
                    onClick={() =>
                      patchAndApply({
                        untagged: undefined,
                        tagIds: active
                          ? normalizedValue.tagIds.filter((id) => id !== tag.id)
                          : [...normalizedValue.tagIds, tag.id]
                      })
                    }
                    role="menuitemcheckbox"
                    type="button"
                  >
                    {active ? (
                      <Check aria-hidden="true" className="filter-menu-check" size={11} weight="bold" />
                    ) : null}
                    {tag.color ? (
                      <span
                        aria-hidden="true"
                        className="filter-menu-tag-swatch"
                        style={{ background: tag.color }}
                      />
                    ) : null}
                    <span>{tag.name}</span>
                  </button>
                );
              })}
              {filteredTags.length === 0 ? (
                <span className="filter-menu-empty">没有匹配的标签</span>
              ) : null}
              {filteredTags.length > tagLimit ? (
                <button
                  className="filter-menu-more-tags"
                  data-pointer-glow="off"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => setTagLimit((current) => current + 36)}
                  type="button"
                >
                  展开更多 (+{filteredTags.length - tagLimit})
                </button>
              ) : null}
            </div>
          </>
        ) : (
          <span className="filter-menu-empty">暂无标签，可按「无标签」筛选未分类文件</span>
        )}
      </div>
    );
  };

  return (
    <div className="filter-menu">
      <LiquidGlassButton
        ref={buttonRef}
        active={open || count > 0}
        aria-controls="filter-root"
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label="筛选文件"
        className="filter-menu-trigger"
        data-titlebar-control="library-filter"
        onClick={() => onOpenChange(!open)}
        title={count ? `已应用 ${count} 组筛选条件` : "筛选文件"}
        tone="control"
        type="button"
      >
        <SlidersHorizontal {...titlebarIcon.filter} />
        {count > 0 ? <span className="filter-menu-dot" aria-hidden="true" /> : null}
      </LiquidGlassButton>
      <AnchoredOverlay
        anchor={buttonRef.current}
        ariaLabel="筛选文件"
        className="overlay-titlebar-popover filter-menu-root"
        id="filter-root"
        onDismiss={() => {
          cancelSubmenuClose();
          setSubmenu(null);
          onOpenChange(false);
        }}
        onPresenceChange={(present) => {
          if (!present) {
            lastSubmenuRef.current = null;
          }
        }}
        open={open}
        placement="bottom-start"
        minWidth={192}
        maxWidth={216}
        preferredWidth={204}
        restoreFocusTarget={buttonRef.current}
        role="group"
        rootId="filter"
      >
        <OverlayMenuList ariaLabel="筛选文件" className="filter-menu-content">
          <div className="filter-menu-heading">
            <div className="filter-menu-heading-main">
              <strong>筛选文件</strong>
              {activeDescriptors.length > 0 ? (
                <span className="filter-menu-heading-count">{activeDescriptors.length} 项</span>
              ) : null}
            </div>
            <button
              aria-label="Clear filters"
              className="filter-menu-heading-reset"
              data-pointer-glow="off"
              disabled={activeDescriptors.length === 0 && !extensionText.trim()}
              onMouseDown={(event) => event.preventDefault()}
              onClick={handleResetAll}
              type="button"
            >
              <RotateCcw aria-hidden="true" size={12} />
              <span>重置</span>
            </button>
          </div>

          <div className="filter-menu-categories" role="group" aria-label="筛选分类">
            {(["file-type", "time", "size", "rating", "tags"] as const).map((category) => {
              const meta = CATEGORY_META[category];
              const Icon = meta.icon;
              const summary = categorySummaries[category];
              const isSubmenuActive = submenuOpen && submenu?.category === category;
              return (
                <OverlayMenuItem
                  aria-expanded={isSubmenuActive}
                  className="filter-menu-category-item"
                  data-active-submenu={isSubmenuActive ? "true" : undefined}
                  data-filter-category={category}
                  data-has-selection={summary.active ? "true" : undefined}
                  icon={<Icon aria-hidden="true" size={14} weight={summary.active ? "fill" : "regular"} />}
                  key={category}
                  onClick={(event) => {
                    openCategorySubmenu(category, event.currentTarget, true);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowRight") {
                      event.preventDefault();
                      event.stopPropagation();
                      openCategorySubmenu(category, event.currentTarget, true);
                    }
                  }}
                  onMouseEnter={(event) => {
                    openCategorySubmenu(category, event.currentTarget, false);
                  }}
                  role="menuitem"
                  submenu
                >
                  <span className="filter-menu-category-row">
                    <span className="filter-menu-category-title">{meta.label}</span>
                    <span className="filter-menu-category-summary">{summary.text}</span>
                  </span>
                </OverlayMenuItem>
              );
            })}
          </div>

          {activeDescriptors.length > 0 ? (
            <div
              className="filter-menu-active-strip"
              aria-label="已选筛选条件"
              onMouseEnter={() => scheduleSubmenuClose()}
            >
              {activeDescriptors.map((item) => (
                <button
                  key={item.key}
                  className="filter-menu-active-chip"
                  data-pointer-glow="off"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    const next = item.remove(normalizedValue);
                    if (item.key.startsWith("ext:")) {
                      setExtensionText(next.extensions?.join(", ") ?? "");
                    }
                    if (item.key === "size") {
                      setMinSizeInput("");
                      setMaxSizeInput("");
                    }
                    commitFilters(next);
                  }}
                  title={`移除「${item.label}」`}
                  type="button"
                >
                  {item.color ? (
                    <span
                      aria-hidden="true"
                      className="filter-menu-tag-swatch"
                      style={{ background: item.color }}
                    />
                  ) : null}
                  <span>{item.label}</span>
                  <X aria-hidden="true" size={11} />
                </button>
              ))}
            </div>
          ) : null}
        </OverlayMenuList>
      </AnchoredOverlay>

      <AnchoredOverlay
        anchor={submenuOpen ? submenu.anchor : null}
        ariaLabel={CATEGORY_META[activeCategory].label}
        autoFocus={Boolean(renderedSubmenu?.autoFocus)}
        className="overlay-titlebar-popover filter-menu-submenu"
        dismissOnFamilyExit={false}
        fitToViewport
        id="filter-submenu"
        onDismiss={() => {
          cancelSubmenuClose();
          setSubmenu(null);
        }}
        open={submenuOpen}
        parentId="filter-root"
        placement="right-start"
        preferredWidth={CATEGORY_META[activeCategory].width}
        restoreFocusTarget={renderedSubmenu?.anchor ?? null}
        role="group"
        rootId="filter"
        surfaceRole="nested"
      >
        <div
          className="filter-menu-submenu-body"
          onKeyDown={(event) => {
            if (
              event.key === "ArrowLeft" &&
              !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
            ) {
              event.preventDefault();
              event.stopPropagation();
              const anchor = renderedSubmenu?.anchor;
              setSubmenu(null);
              anchor?.focus();
            }
          }}
        >
          <div className="filter-menu-submenu-head">
            <span className="filter-menu-submenu-title">
              <ActiveCategoryIcon aria-hidden="true" size={14} weight="fill" />
              <span>{CATEGORY_META[activeCategory].label}</span>
            </span>
            {activeCategoryHasSelection ? (
              <button
                className="filter-menu-section-reset"
                data-pointer-glow="off"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => clearCategory(activeCategory)}
                type="button"
              >
                清除
              </button>
            ) : null}
          </div>
          {renderSubmenuContent(activeCategory)}
        </div>
      </AnchoredOverlay>
    </div>
  );
}
