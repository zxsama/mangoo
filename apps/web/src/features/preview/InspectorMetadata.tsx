import {
  Check,
  Clock,
  Copy,
  ExternalLink,
  Heart,
  Link,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  SlidersHorizontal,
  Sparkles,
  Star,
  Tag,
  X
} from "../../design/icons";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { MediaLinkRecord, TagRecord } from "@mangoo/core-client";
import { AnchoredOverlay } from "../../design/overlays";
import { LiquidGlassSurface } from "../../design/liquid-glass";
import { copyText, openExternalUrl } from "../../core/desktop";
import { TagChip } from "../library/TagChip";
import { InspectorSection } from "./InspectorSection";

const RECENT_TAGS_STORAGE_KEY = "mangoo.inspector.recentTagIds";
const MAX_RECENT_TAGS = 12;
const MAX_RECOMMENDED_TAGS = 6;

type TagPickerSectionKind = "recent" | "recommended" | "other";

interface TagPickerSection {
  kind: TagPickerSectionKind;
  title: string;
  items: TagRecord[];
}

function readRecentTagIds(): number[] {
  try {
    const raw = window.localStorage.getItem(RECENT_TAGS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is number => typeof item === "number" && Number.isInteger(item) && item > 0)
      .slice(0, MAX_RECENT_TAGS);
  } catch {
    return [];
  }
}

function writeRecentTagIds(ids: number[]): void {
  try {
    window.localStorage.setItem(RECENT_TAGS_STORAGE_KEY, JSON.stringify(ids.slice(0, MAX_RECENT_TAGS)));
  } catch {
    // Ignore storage quota errors.
  }
}

export interface EditableEntityMetadata {
  rating: number | null;
  favorite: boolean;
  note: string | null;
  tagIds: number[];
  links?: MediaLinkRecord[];
}

interface InspectorMetadataProps {
  fileId: number;
  entityKind?: "file" | "folder";
  metadata: EditableEntityMetadata | null;
  tags: TagRecord[];
  tagsById: Map<number, TagRecord>;
  saving: boolean;
  onUpdate: (
    entityId: number,
    patch: {
      rating?: number | null;
      favorite?: boolean;
      note?: string | null;
      links?: MediaLinkRecord[];
    }
  ) => Promise<void> | void;
  onAddTag: (entityId: number, tagId: number) => Promise<void> | void;
  onRemoveTag: (entityId: number, tagId: number) => Promise<void> | void;
  onCreateTag: (name: string, color?: string | null) => Promise<TagRecord | null>;
}

const STARS: ReadonlyArray<1 | 2 | 3 | 4 | 5> = [1, 2, 3, 4, 5];
const NOTE_URL_PATTERN = /https?:\/\/[^\s<>"{}|\\^`[\]]+/gi;

function normalizeExternalLinkInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^[a-z0-9.-]+\.[a-z]{2,}(?:[/:?#].*)?$/i.test(trimmed)
      ? `https://${trimmed}`
      : trimmed;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function displayLinkHost(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host.replace(/^www\./i, "");
  } catch {
    return url;
  }
}

function extractNoteUrls(note: string): string[] {
  if (!note) return [];
  const matches = note.match(NOTE_URL_PATTERN);
  if (!matches) return [];
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const match of matches) {
    const cleaned = match.replace(/[),.;!?]+$/, "");
    const normalized = normalizeExternalLinkInput(cleaned);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      urls.push(normalized);
    }
  }
  return urls;
}

export function InspectorMetadata({
  fileId,
  entityKind = "file",
  metadata,
  tags,
  tagsById,
  saving,
  onUpdate,
  onAddTag,
  onRemoveTag,
  onCreateTag
}: InspectorMetadataProps) {
  const [noteDraft, setNoteDraft] = useState<string>("");
  const [hoveredStar, setHoveredStar] = useState<number | null>(null);
  const [justRatedStar, setJustRatedStar] = useState<number | null>(null);

  const [tagMenuOpen, setTagMenuOpen] = useState(false);
  const [tagSearch, setTagSearch] = useState("");
  const [tagPickerPinned, setTagPickerPinned] = useState(false);
  const [tagSortByUsage, setTagSortByUsage] = useState(false);
  const [recentTagIds, setRecentTagIds] = useState<number[]>(readRecentTagIds);
  const [activeTagIndex, setActiveTagIndex] = useState<number>(-1);
  const tagEditButtonRef = useRef<HTMLButtonElement | null>(null);
  const tagSearchInputRef = useRef<HTMLInputElement | null>(null);
  const tagOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const [linkUrlDraft, setLinkUrlDraft] = useState("");
  const [linkError, setLinkError] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);

  const tagIds = metadata?.tagIds ?? [];
  const links = metadata?.links ?? [];
  const rating = metadata?.rating ?? null;
  const favorite = metadata?.favorite === true;

  useEffect(() => {
    setNoteDraft(metadata?.note ?? "");
  }, [entityKind, fileId, metadata?.note]);

  useEffect(() => {
    setTagSearch("");
    if (!tagPickerPinned) {
      setTagMenuOpen(false);
    }
    setActiveTagIndex(-1);
    setLinkUrlDraft("");
    setLinkError(null);
    setHoveredStar(null);
  }, [entityKind, fileId, tagPickerPinned]);

  useEffect(() => {
    if (!tagMenuOpen) {
      setActiveTagIndex(-1);
      return;
    }
    const timer = window.setTimeout(() => {
      tagSearchInputRef.current?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [tagMenuOpen]);

  useEffect(() => {
    if (justRatedStar === null) return;
    const timer = window.setTimeout(() => setJustRatedStar(null), 340);
    return () => window.clearTimeout(timer);
  }, [justRatedStar]);

  useEffect(() => {
    if (!copiedUrl) return;
    const timer = window.setTimeout(() => setCopiedUrl(null), 1500);
    return () => window.clearTimeout(timer);
  }, [copiedUrl]);

  const tagPickerSections = useMemo<TagPickerSection[]>(() => {
    const query = tagSearch.trim().toLowerCase();
    const matchesQuery = (tag: TagRecord) =>
      query.length === 0 || tag.name.toLowerCase().includes(query);
    const compareTags = (a: TagRecord, b: TagRecord) => {
      if (tagSortByUsage) {
        const diff = (b.usageCount ?? 0) - (a.usageCount ?? 0);
        if (diff !== 0) return diff;
      }
      return a.name.localeCompare(b.name, "zh-CN");
    };

    const usedIds = new Set<number>();
    const recentItems: TagRecord[] = [];
    for (const id of recentTagIds) {
      const tag = tagsById.get(id);
      if (tag && matchesQuery(tag) && !usedIds.has(tag.id)) {
        recentItems.push(tag);
        usedIds.add(tag.id);
      }
    }
    if (tagSortByUsage && recentItems.length > 1) {
      recentItems.sort(compareTags);
    }

    const remaining = tags.filter((tag) => !usedIds.has(tag.id) && matchesQuery(tag));
    const recommendedCandidates = [...remaining].sort((a, b) => {
      const aUnassigned = tagIds.includes(a.id) ? 1 : 0;
      const bUnassigned = tagIds.includes(b.id) ? 1 : 0;
      if (aUnassigned !== bUnassigned) return aUnassigned - bUnassigned;
      const usageDiff = (b.usageCount ?? 0) - (a.usageCount ?? 0);
      if (usageDiff !== 0) return usageDiff;
      return a.name.localeCompare(b.name, "zh-CN");
    });

    const recommendedItems: TagRecord[] = [];
    const hasSignalForRecommend = remaining.length > 4 || recentItems.length > 0;
    if (hasSignalForRecommend) {
      for (const tag of recommendedCandidates) {
        if (recommendedItems.length >= MAX_RECOMMENDED_TAGS) break;
        if ((tag.usageCount ?? 0) > 0 || recommendedItems.length < Math.min(4, Math.floor(remaining.length / 2))) {
          recommendedItems.push(tag);
          usedIds.add(tag.id);
        }
      }
    }

    const otherItems = tags
      .filter((tag) => !usedIds.has(tag.id) && matchesQuery(tag))
      .sort(compareTags);

    const sections: TagPickerSection[] = [];
    if (recentItems.length > 0) {
      sections.push({ kind: "recent", title: "最近使用", items: recentItems });
    }
    if (recommendedItems.length > 0) {
      sections.push({ kind: "recommended", title: "推荐", items: recommendedItems });
    }
    if (otherItems.length > 0) {
      sections.push({ kind: "other", title: "其它", items: otherItems });
    }
    return sections;
  }, [recentTagIds, tagIds, tagSearch, tagSortByUsage, tags, tagsById]);

  const tagPickerNavLayout = useMemo(() => {
    const flatTags: TagRecord[] = [];
    const rows: number[][] = [];
    const sectionStartIndices: number[] = [];
    for (const section of tagPickerSections) {
      sectionStartIndices.push(flatTags.length);
      for (let i = 0; i < section.items.length; i += 2) {
        const row: number[] = [];
        const firstIdx = flatTags.length;
        flatTags.push(section.items[i]);
        row.push(firstIdx);
        if (i + 1 < section.items.length) {
          const secondIdx = flatTags.length;
          flatTags.push(section.items[i + 1]);
          row.push(secondIdx);
        }
        rows.push(row);
      }
    }
    return { flatTags, rows, sectionStartIndices };
  }, [tagPickerSections]);

  useEffect(() => {
    setActiveTagIndex((current) => {
      if (tagPickerNavLayout.flatTags.length === 0) return -1;
      if (current >= tagPickerNavLayout.flatTags.length) {
        return tagPickerNavLayout.flatTags.length - 1;
      }
      return current;
    });
  }, [tagPickerNavLayout.flatTags.length]);

  useEffect(() => {
    if (activeTagIndex < 0) return;
    tagOptionRefs.current[activeTagIndex]?.scrollIntoView({ block: "nearest" });
  }, [activeTagIndex]);

  const exactTagMatch = useMemo(() => {
    const normalized = tagSearch.trim().toLowerCase();
    if (!normalized) return null;
    return tags.find((tag) => tag.name.toLowerCase() === normalized) ?? null;
  }, [tagSearch, tags]);

  const detectedNoteUrls = useMemo(() => extractNoteUrls(noteDraft), [noteDraft]);

  function recordRecentTag(tagId: number) {
    setRecentTagIds((current) => {
      const next = [tagId, ...current.filter((id) => id !== tagId)].slice(0, MAX_RECENT_TAGS);
      writeRecentTagIds(next);
      return next;
    });
  }

  function commitNote() {
    if ((metadata?.note ?? "") === noteDraft) return;
    void onUpdate(fileId, { note: noteDraft.length === 0 ? null : noteDraft });
  }

  function handleStarClick(value: 1 | 2 | 3 | 4 | 5) {
    setJustRatedStar(value);
    if (rating === value) {
      void onUpdate(fileId, { rating: null });
    } else {
      void onUpdate(fileId, { rating: value });
    }
  }

  function handleToggleTag(tag: TagRecord) {
    if (tagIds.includes(tag.id)) {
      void onRemoveTag(fileId, tag.id);
    } else {
      recordRecentTag(tag.id);
      void onAddTag(fileId, tag.id);
    }
  }

  async function handleCreateAndAttachTag() {
    const name = tagSearch.trim();
    if (!name) return;
    if (exactTagMatch) {
      recordRecentTag(exactTagMatch.id);
      if (!tagIds.includes(exactTagMatch.id)) {
        await onAddTag(fileId, exactTagMatch.id);
      }
      setTagSearch("");
      return;
    }
    const created = await onCreateTag(name, null);
    if (created) {
      recordRecentTag(created.id);
      await onAddTag(fileId, created.id);
      setTagSearch("");
    }
  }

  function moveActiveTagByArrow(direction: "up" | "down" | "left" | "right") {
    const { flatTags, rows } = tagPickerNavLayout;
    if (flatTags.length === 0 || rows.length === 0) return;
    if (activeTagIndex < 0) {
      setActiveTagIndex(direction === "up" ? flatTags.length - 1 : 0);
      return;
    }
    let rowIdx = 0;
    let colIdx = 0;
    for (let r = 0; r < rows.length; r += 1) {
      const c = rows[r].indexOf(activeTagIndex);
      if (c !== -1) {
        rowIdx = r;
        colIdx = c;
        break;
      }
    }
    if (direction === "left") {
      if (colIdx > 0) {
        setActiveTagIndex(rows[rowIdx][colIdx - 1]);
      } else {
        const prevRow = rows[(rowIdx - 1 + rows.length) % rows.length];
        setActiveTagIndex(prevRow[prevRow.length - 1]);
      }
      return;
    }
    if (direction === "right") {
      if (colIdx + 1 < rows[rowIdx].length) {
        setActiveTagIndex(rows[rowIdx][colIdx + 1]);
      } else {
        const nextRow = rows[(rowIdx + 1) % rows.length];
        setActiveTagIndex(nextRow[0]);
      }
      return;
    }
    if (direction === "down") {
      const nextRow = rows[(rowIdx + 1) % rows.length];
      setActiveTagIndex(nextRow[Math.min(colIdx, nextRow.length - 1)]);
      return;
    }
    const prevRow = rows[(rowIdx - 1 + rows.length) % rows.length];
    setActiveTagIndex(prevRow[Math.min(colIdx, prevRow.length - 1)]);
  }

  function handleTagPickerKeyDown(event: KeyboardEvent<HTMLElement>) {
    const inSearchInput = event.target === tagSearchInputRef.current;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveActiveTagByArrow("down");
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveActiveTagByArrow("up");
      return;
    }
    if (event.key === "ArrowLeft") {
      if (inSearchInput && tagSearch.length > 0) return;
      event.preventDefault();
      moveActiveTagByArrow("left");
      return;
    }
    if (event.key === "ArrowRight") {
      if (inSearchInput && tagSearch.length > 0) return;
      event.preventDefault();
      moveActiveTagByArrow("right");
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const activeTag =
        activeTagIndex >= 0 ? tagPickerNavLayout.flatTags[activeTagIndex] : null;
      if (activeTag) {
        handleToggleTag(activeTag);
      } else if (tagSearch.trim().length > 0) {
        void handleCreateAndAttachTag();
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (tagSearch.length > 0) {
        setTagSearch("");
        setActiveTagIndex(-1);
      } else {
        setTagMenuOpen(false);
      }
    }
  }

  function commitInlineLink() {
    const trimmed = linkUrlDraft.trim();
    if (!trimmed) {
      setLinkError(null);
      return;
    }
    const normalizedUrl = normalizeExternalLinkInput(trimmed);
    if (!normalizedUrl) {
      setLinkError("请输入有效的 http:// 或 https:// 链接");
      return;
    }
    if (links.some((item) => item.url === normalizedUrl)) {
      setLinkError("该链接已存在");
      return;
    }
    const nextLinks: MediaLinkRecord[] = [
      ...links,
      { url: normalizedUrl, label: null }
    ];
    void onUpdate(fileId, { links: nextLinks });
    setLinkUrlDraft("");
    setLinkError(null);
  }

  function handleInlineLinkKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      commitInlineLink();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setLinkUrlDraft("");
      setLinkError(null);
      event.currentTarget.blur();
    }
  }

  function handleRemoveLink(urlToRemove: string) {
    const nextLinks = links.filter((item) => item.url !== urlToRemove);
    void onUpdate(fileId, { links: nextLinks });
  }

  function handleCopyLink(url: string) {
    void copyText(url).then((ok) => {
      if (ok) setCopiedUrl(url);
    });
  }

  const sectionPrefix = entityKind === "folder" ? "folder-" : "";
  const ariaLabel = entityKind === "folder" ? "编辑文件夹扩展信息" : "编辑文件扩展信息";

  return (
    <div className="inspector-metadata" aria-label={ariaLabel}>
      <InspectorSection id={`${sectionPrefix}library-info`} title="库信息">
        <div className="inspector-meta-blocks">
          <div className="inspector-meta-block inspector-meta-block--appraisal">
            <div className="inspector-appraisal-row">
              <button
                aria-label={favorite ? "取消收藏" : "收藏"}
                aria-pressed={favorite}
                className="inspector-favorite-btn"
                data-active={favorite ? "true" : "false"}
                onClick={() => void onUpdate(fileId, { favorite: !favorite })}
                title={favorite ? "已收藏" : "收藏"}
                type="button"
              >
                <span data-button-content>
                  <Heart aria-hidden="true" size={15} weight={favorite ? "fill" : "regular"} />
                </span>
              </button>

              <span aria-hidden="true" className="inspector-appraisal-sep" />

              <div
                aria-busy={saving || undefined}
                aria-label="评分"
                className="inspector-stars-group"
                onPointerLeave={() => setHoveredStar(null)}
                role="radiogroup"
              >
                {STARS.map((value) => {
                  const active = rating !== null && value <= rating;
                  const previewActive = hoveredStar !== null && value <= hoveredStar && !active;
                  return (
                    <button
                      aria-checked={rating === value}
                      aria-label={`${value} 星${rating === value ? "，再次点击清除评分" : ""}`}
                      className={`rating-star${active ? " rating-star-active" : ""}`}
                      data-just-rated={justRatedStar === value ? "true" : undefined}
                      data-pointer-glow="off"
                      data-preview-active={previewActive ? "true" : undefined}
                      key={value}
                      onClick={() => handleStarClick(value)}
                      onPointerEnter={() => setHoveredStar(value)}
                      role="radio"
                      type="button"
                    >
                      <Star size={15} weight={active || previewActive ? "fill" : "regular"} />
                    </button>
                  );
                })}
                {rating !== null ? (
                  <button
                    className="inspector-star-clear"
                    data-pointer-glow="off"
                    onClick={() => void onUpdate(fileId, { rating: null })}
                    title="清除评分"
                    type="button"
                  >
                    清除
                  </button>
                ) : null}
              </div>
            </div>
          </div>

          <div className="inspector-meta-block inspector-meta-block--tags">
            <div className="inspector-tags-header">
              <span className="inspector-tags-label">
                <span>标签</span>
                {tagIds.length > 0 ? (
                  <span className="inspector-meta-subhead-count">{tagIds.length}</span>
                ) : null}
              </span>

              <button
                aria-expanded={tagMenuOpen}
                aria-haspopup="dialog"
                aria-label="编辑标签"
                className="inspector-section-action-btn"
                data-active={tagMenuOpen ? "true" : "false"}
                onClick={() => setTagMenuOpen((open) => !open)}
                ref={tagEditButtonRef}
                title="编辑标签"
                type="button"
              >
                <span data-button-content>
                  <Pencil aria-hidden="true" size={12} />
                </span>
              </button>
            </div>

            {tagIds.length > 0 ? (
              <div className="inspector-tags-chips">
                {tagIds.map((tagId) => {
                  const tag = tagsById.get(tagId);
                  if (!tag) return null;
                  return (
                    <TagChip
                      key={tagId}
                      onRemove={() => void onRemoveTag(fileId, tagId)}
                      size="sm"
                      tag={tag}
                    />
                  );
                })}
              </div>
            ) : null}

            <AnchoredOverlay
              anchor={tagEditButtonRef.current}
              ariaLabel="编辑标签"
              className="inspector-tag-editor-overlay"
              fitToViewport
              id="inspector-tags-editor"
              maxWidth={340}
              minWidth={292}
              onDismiss={() => setTagMenuOpen(false)}
              open={tagMenuOpen}
              placement="bottom-end"
              preferredWidth={324}
              restoreFocusTarget={tagEditButtonRef.current}
              role="dialog"
              rootId="inspector-tags-editor"
              surfaceRole="popover"
            >
              <div
                className="inspector-tag-editor-popover"
                onKeyDown={handleTagPickerKeyDown}
              >
                <div
                  className="inspector-tag-editor-header"
                  data-has-value={tagSearch.length > 0 ? "true" : undefined}
                >
                  <span aria-hidden="true" className="inspector-tag-editor-search-icon">
                    <Search size={13.5} />
                  </span>
                  <input
                    aria-label="搜索或新建标签"
                    autoComplete="off"
                    onChange={(event) => {
                      setTagSearch(event.target.value);
                      setActiveTagIndex(-1);
                    }}
                    placeholder="搜索或新建标签..."
                    ref={tagSearchInputRef}
                    type="text"
                    value={tagSearch}
                  />
                  {tagSearch.length > 0 ? (
                    <button
                      aria-label="清空搜索"
                      className="inspector-tag-header-btn"
                      data-pointer-glow="off"
                      onClick={() => {
                        setTagSearch("");
                        setActiveTagIndex(-1);
                        tagSearchInputRef.current?.focus();
                      }}
                      title="清空搜索"
                      type="button"
                    >
                      <X aria-hidden="true" size={13} />
                    </button>
                  ) : null}
                  <button
                    aria-label={tagSortByUsage ? "当前按使用频次排序，点击按名称排序" : "按使用频次排序"}
                    aria-pressed={tagSortByUsage}
                    className="inspector-tag-header-btn"
                    data-active={tagSortByUsage ? "true" : "false"}
                    onClick={() => setTagSortByUsage((current) => !current)}
                    title={tagSortByUsage ? "按使用频次排序（点击恢复名称排序）" : "按使用频次排序"}
                    type="button"
                  >
                    <span data-button-content>
                      <SlidersHorizontal aria-hidden="true" size={13} />
                    </span>
                  </button>
                  <button
                    aria-label={tagPickerPinned ? "取消固定标签面板" : "固定标签面板"}
                    aria-pressed={tagPickerPinned}
                    className="inspector-tag-header-btn"
                    data-active={tagPickerPinned ? "true" : "false"}
                    onClick={() => setTagPickerPinned((current) => !current)}
                    title={tagPickerPinned ? "已固定：切换项目时保持展开" : "切换项目时保持展开"}
                    type="button"
                  >
                    <span data-button-content>
                      {tagPickerPinned ? (
                        <PinOff aria-hidden="true" size={13} />
                      ) : (
                        <Pin aria-hidden="true" size={13} />
                      )}
                    </span>
                  </button>
                </div>

                {tagSearch.trim().length > 0 && !exactTagMatch ? (
                  <div className="inspector-tag-create-wrap">
                    <button
                      className="inspector-tag-editor-create"
                      onClick={() => void handleCreateAndAttachTag()}
                      type="button"
                    >
                      <span aria-hidden="true" className="inspector-tag-create-icon">
                        <Plus size={12} />
                      </span>
                      <span className="inspector-tag-create-label" data-button-content>
                        新建并添加 “{tagSearch.trim()}”
                      </span>
                      <kbd aria-hidden="true" className="inspector-tag-create-kbd">↵</kbd>
                    </button>
                  </div>
                ) : null}

                <LiquidGlassSurface
                  aria-label="可选标签"
                  aria-multiselectable="true"
                  as="div"
                  className="inspector-tag-suggestions"
                  outlineOnly
                  role="listbox"
                  tone="panel"
                  variant="regular"
                >
                  {tagPickerSections.length === 0 ? (
                    <div className="inspector-tag-empty-state">
                      <span aria-hidden="true" className="inspector-tag-empty-icon">
                        <Tag size={15} />
                      </span>
                      <span className="inspector-tag-empty-title">
                        {tags.length === 0 ? "尚无可用标签" : "无匹配标签"}
                      </span>
                      <span className="inspector-tag-empty-hint">
                        {tags.length === 0
                          ? "在上方输入标签名称并按回车新建"
                          : "可直接按回车新建该标签"}
                      </span>
                    </div>
                  ) : (
                    tagPickerSections.map((section, sectionIndex) => {
                      const baseIndex = tagPickerNavLayout.sectionStartIndices[sectionIndex] ?? 0;
                      return (
                        <div className="inspector-tag-section" key={section.kind}>
                          <div className="inspector-tag-section-head">
                            <span>{section.title}</span>
                            <span className="inspector-tag-section-count">({section.items.length})</span>
                          </div>
                          <div className="inspector-tag-grid">
                            {section.items.map((tag, itemOffset) => {
                              const flatIndex = baseIndex + itemOffset;
                              const selected = tagIds.includes(tag.id);
                              const active = activeTagIndex === flatIndex;
                              const usageCount = tag.usageCount;
                              return (
                                <button
                                  aria-selected={selected}
                                  className="inspector-tag-editor-item"
                                  data-highlighted={active ? "true" : undefined}
                                  data-selected={selected ? "true" : "false"}
                                  key={tag.id}
                                  onClick={() => handleToggleTag(tag)}
                                  onPointerEnter={() => setActiveTagIndex(flatIndex)}
                                  ref={(node) => {
                                    tagOptionRefs.current[flatIndex] = node;
                                  }}
                                  role="option"
                                  title={
                                    typeof usageCount === "number"
                                      ? `${tag.name} (${usageCount})`
                                      : tag.name
                                  }
                                  type="button"
                                >
                                  <span aria-hidden="true" className="inspector-tag-item-glyph">
                                    {section.kind === "recent" ? (
                                      <Clock size={12} weight="fill" />
                                    ) : section.kind === "recommended" ? (
                                      <Sparkles size={12} weight="fill" />
                                    ) : (
                                      <span
                                        className="inspector-tag-editor-dot"
                                        style={tag.color ? { background: tag.color } : undefined}
                                      />
                                    )}
                                  </span>
                                  <span className="inspector-tag-editor-name" data-button-content>
                                    {tag.name}
                                  </span>
                                  {typeof usageCount === "number" &&
                                  (section.kind !== "recommended" || usageCount > 0) ? (
                                    <span className="inspector-tag-item-count">({usageCount})</span>
                                  ) : null}
                                  {selected ? (
                                    <span aria-hidden="true" className="inspector-tag-editor-check">
                                      <Check size={11} weight="bold" />
                                    </span>
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })
                  )}
                </LiquidGlassSurface>

                <div aria-hidden="true" className="inspector-tag-editor-footer">
                  <div className="inspector-tag-footer-group">
                    <span>移动</span>
                    <span className="inspector-tag-kbd-group">
                      <kbd>↑</kbd>
                      <kbd>↓</kbd>
                      <kbd>←</kbd>
                      <kbd>→</kbd>
                    </span>
                    <span className="inspector-tag-footer-spacer">选中</span>
                    <kbd>↵</kbd>
                  </div>
                  <div className="inspector-tag-footer-group">
                    <span>关闭</span>
                    <kbd>ESC</kbd>
                  </div>
                </div>
              </div>
            </AnchoredOverlay>
          </div>

          <div className="inspector-meta-block inspector-meta-block--unified">
            <div className="inspector-unified-fields">
              <textarea
                aria-label="添加备注"
                className="inspector-unified-note"
                data-pointer-glow="off"
                onBlur={commitNote}
                onChange={(event) => setNoteDraft(event.target.value)}
                placeholder="添加备注"
                rows={3}
                value={noteDraft}
              />

              <div aria-hidden="true" className="inspector-unified-divider" />

              {links.length > 0 ? (
                <div className="inspector-links-list">
                  {links.map((item) => (
                    <div className="inspector-link-card" key={item.url}>
                      <button
                        className="inspector-link-open"
                        data-pointer-glow="off"
                        onClick={() => void openExternalUrl(item.url)}
                        title={`在浏览器中打开 ${item.url}`}
                        type="button"
                      >
                        <ExternalLink aria-hidden="true" size={12} />
                        <span className="inspector-link-text">
                          <span className="inspector-link-title">
                            {item.label?.trim() || displayLinkHost(item.url)}
                          </span>
                          <span className="inspector-link-url">{item.url}</span>
                        </span>
                      </button>
                      <button
                        aria-label="复制链接"
                        className="inspector-link-icon-btn"
                        data-pointer-glow="off"
                        onClick={() => handleCopyLink(item.url)}
                        title={copiedUrl === item.url ? "已复制" : "复制链接"}
                        type="button"
                      >
                        {copiedUrl === item.url ? (
                          <Check aria-hidden="true" size={12} />
                        ) : (
                          <Copy aria-hidden="true" size={12} />
                        )}
                      </button>
                      <button
                        aria-label="移除链接"
                        className="inspector-link-icon-btn"
                        data-pointer-glow="off"
                        onClick={() => handleRemoveLink(item.url)}
                        title="移除链接"
                        type="button"
                      >
                        <X aria-hidden="true" size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}

              <input
                aria-label="添加链接"
                className="inspector-unified-link-input"
                data-pointer-glow="off"
                onBlur={commitInlineLink}
                onChange={(event) => {
                  setLinkUrlDraft(event.target.value);
                  if (linkError) setLinkError(null);
                }}
                onKeyDown={handleInlineLinkKeyDown}
                placeholder="添加链接"
                type="text"
                value={linkUrlDraft}
              />
              {linkError ? <div className="inspector-link-error">{linkError}</div> : null}
            </div>

            {detectedNoteUrls.length > 0 ? (
              <div className="inspector-note-detected-links" aria-label="备注中的链接">
                {detectedNoteUrls.map((url) => (
                  <button
                    className="inspector-note-link-chip"
                    data-pointer-glow="off"
                    key={url}
                    onClick={() => void openExternalUrl(url)}
                    title={`在浏览器中打开 ${url}`}
                    type="button"
                  >
                    <Link aria-hidden="true" size={11} />
                    <span>{displayLinkHost(url)}</span>
                    <ExternalLink aria-hidden="true" size={10} />
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </InspectorSection>
    </div>
  );
}
