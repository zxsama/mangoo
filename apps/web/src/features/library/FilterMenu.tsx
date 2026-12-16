import { useMemo, useRef, useState, type ReactNode } from "react";
import type { TagRecord } from "@mangoo/core-client";
import type { LibraryFilters } from "../../core/useLibraryData";
import { Check, Heart, SlidersHorizontal, Star } from "../../design/icons";
import { AnchoredOverlay, OverlayMenuItem, OverlayMenuList, OverlayMenuSearchField } from "../../design/overlays";
import { LiquidGlassButton } from "../../design/liquid-glass";
import { titlebarIcon } from "../../design/tokens";

interface FilterMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value: LibraryFilters;
  tags: TagRecord[];
  onApply: (value: LibraryFilters) => void;
}

const TYPES = [
  ["image", "图片"], ["video", "视频"], ["audio", "音频"], ["document", "文档"],
  ["code", "代码"], ["web", "网页"], ["archive", "压缩包"], ["other", "其他"]
] as const;
const MB = 1024 * 1024;
const SIZES = [
  ["小于 1 MB", undefined, MB - 1],
  ["1–100 MB", MB, 100 * MB - 1],
  ["≥ 100 MB", 100 * MB, undefined],
  ["≥ 1 GB", 1024 * MB, undefined]
] as const;
const DAYS = [[1, "今天"], [7, "近 7 天"], [30, "近 30 天"], [365, "近一年"]] as const;

function since(days: number) {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - days + 1);
  return date.getTime() / 1000;
}

function FilterChoice({ active, children, onClick }: {
  active: boolean; children: ReactNode; onClick: () => void;
}) {
  return <button aria-checked={active} className="filter-menu-item" data-overlay-menu-item="true"
    role="menuitemcheckbox" onClick={onClick} type="button">
    {active && <Check aria-hidden="true" className="filter-menu-check" size={12} weight="bold" />}
    {children}
  </button>;
}

export function summarizeFilters(value: LibraryFilters, tags?: ReadonlyMap<number, TagRecord>): string[] {
  const labels: string[] = [];
  const types = TYPES.filter(([key]) => value.fileGroups?.includes(key)).map(([, label]) => label);
  const formats = value.extensions?.join("、");
  const fileTypes = [types.join("、"), formats].filter(Boolean).join(" / ");
  if (fileTypes) labels.push(fileTypes);
  if (value.modifiedSince !== undefined) {
    const preset = DAYS.find(([days]) => since(days) === value.modifiedSince);
    labels.push(preset?.[1] ?? `${new Date(value.modifiedSince * 1000).toLocaleDateString()} 起`);
  }
  const size = SIZES.find(([, min, max]) => min === value.minBytes && max === value.maxBytes);
  if (size) labels.push(size[0]);
  if (value.minRating) labels.push(`${value.minRating} 星及以上`);
  if (value.unrated) labels.push("未评分");
  if (value.favorite !== undefined) labels.push(value.favorite ? "已收藏" : "未收藏");
  if (value.untagged) labels.push("无标签");
  if (value.tagIds.length) {
    const names = value.tagIds.map(id => tags?.get(id)?.name).filter(Boolean);
    labels.push(names.length === value.tagIds.length ? names.join(" + ") : `${value.tagIds.length} 个标签`);
  }
  return labels;
}

export function FilterMenu({ open, onOpenChange, value, tags, onApply }: FilterMenuProps) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const count = summarizeFilters(value).length;
  return <div className="filter-menu">
    <LiquidGlassButton ref={buttonRef} active={open || count > 0} aria-controls="filter-root"
      aria-expanded={open} aria-haspopup="menu" aria-label="筛选文件" className="filter-menu-trigger"
      data-titlebar-control="library-filter" onClick={() => onOpenChange(!open)}
      title={count ? `已应用 ${count} 组筛选条件` : "筛选文件"} tone="control" type="button">
      <SlidersHorizontal {...titlebarIcon.filter} />
      {count > 0 && <span className="filter-menu-dot" aria-hidden="true" />}
    </LiquidGlassButton>
    <AnchoredOverlay anchor={buttonRef.current} ariaLabel="筛选文件" className="overlay-titlebar-popover filter-menu-root"
      id="filter-root" onDismiss={() => onOpenChange(false)} open={open} placement="bottom-start"
      preferredWidth={320} restoreFocusTarget={buttonRef.current} role="group" rootId="filter">
      {open && <FilterEditor value={value} tags={tags} onApply={next => { onApply(next); onOpenChange(false); }} />}
    </AnchoredOverlay>
  </div>;
}

function FilterEditor({ value, tags, onApply }: Pick<FilterMenuProps, "value" | "tags" | "onApply">) {
  const [draft, setDraft] = useState(value);
  const [tagText, setTagText] = useState("");
  const [tagLimit, setTagLimit] = useState(20);
  const [extensionText, setExtensionText] = useState(() => value.extensions?.join(", ") ?? "");
  const groups = draft.fileGroups ?? [];
  const selectedTags = useMemo(() => new Set(draft.tagIds), [draft.tagIds]);
  const filteredTags = useMemo(() => {
    const q = tagText.trim().toLowerCase();
    const matches = q ? tags.filter(tag => tag.name.toLowerCase().includes(q)) : tags;
    if (!selectedTags.size) return matches;
    return [...matches.filter(tag => selectedTags.has(tag.id)), ...matches.filter(tag => !selectedTags.has(tag.id))];
  }, [tags, tagText, selectedTags]);
  const patch = (next: Partial<LibraryFilters>) => setDraft(prev => ({ ...prev, ...next }));
  const extensions = [...new Set(extensionText.toLowerCase().split(/[\s,，;；]+/).map(s => s.replace(/^\./, "")).filter(Boolean))];
  const invalid = extensions.length > 128 || extensions.some(s => !/^[a-z0-9_+#-]{1,32}$/.test(s));
  const apply = () => {
    if (!invalid) onApply(extensionText.trim() ? { ...draft, extensions: extensions.length ? extensions : undefined } : draft);
  };
  const count = summarizeFilters(draft).length;
  return <OverlayMenuList ariaLabel="筛选文件" className="filter-menu-content">
    <div className="filter-menu-heading"><strong>筛选文件</strong>
      <span>{count ? `已选 ${count} 组` : "可组合条件"}</span></div>
    <div className="filter-menu-section" aria-label="Kind" role="group">
      <div className="filter-menu-section-title">文件类型 · 可多选</div>
      <div className="filter-menu-options">
        {TYPES.map(([key, label]) => {
          const active = groups.includes(key);
          return <FilterChoice active={active} key={key} onClick={() => {
            patch({ fileGroups: active ? groups.filter(group => group !== key) : [...groups, key] });
          }}>{label}</FilterChoice>;
        })}
      </div>
      <OverlayMenuSearchField aria-label="按扩展名筛选" placeholder={groups.length ? "在所选类型中限定扩展名" : "指定格式，如 png, webp"} value={extensionText}
        aria-invalid={invalid} onChange={event => {
          const text = event.target.value;
          setExtensionText(text);
          patch({ extensions: text.trim() ? [text] : undefined });
        }} onKeyDown={event => {
          if (event.key !== "Escape") event.stopPropagation();
          if (event.key === "Enter" && !event.nativeEvent.isComposing) apply();
        }} />
      {invalid && <span role="alert" className="filter-menu-error">用空格或逗号分隔扩展名，最多 128 项。</span>}
    </div>
    <div className="filter-menu-section" role="group" aria-label="修改时间">
      <div className="filter-menu-section-title">修改时间</div>
      <div className="filter-menu-options">
        {DAYS.map(([days, label]) => {
          const time = since(days);
          const active = draft.modifiedSince === time;
          return <FilterChoice active={active} key={days} onClick={() => patch({ modifiedSince: active ? undefined : time })}>{label}</FilterChoice>;
        })}
      </div>
    </div>
    <div className="filter-menu-section" role="group" aria-label="文件大小">
      <div className="filter-menu-section-title">文件大小</div>
      <div className="filter-menu-options filter-menu-sizes">
        {SIZES.map(([label, minBytes, maxBytes]) => {
          const active = draft.minBytes === minBytes && draft.maxBytes === maxBytes;
          return <FilterChoice key={label} active={active} onClick={() => patch({
            minBytes: active ? undefined : minBytes, maxBytes: active ? undefined : maxBytes
          })}>{label}</FilterChoice>;
        })}
      </div>
    </div>
    <div className="filter-menu-section" aria-label="Rating" role="group">
      <div className="filter-menu-section-title">最低评分</div>
      <div className="filter-menu-options filter-menu-rating">
        {([1, 2, 3, 4, 5] as const).map(rating => <FilterChoice key={rating} active={draft.minRating === rating}
          onClick={() => patch({ minRating: draft.minRating === rating ? undefined : rating, unrated: undefined })}>
          <Star aria-hidden="true" size={12} weight={draft.minRating === rating ? "fill" : "regular"} />{rating}+
        </FilterChoice>)}
      </div>
    </div>
    <div className="filter-menu-section" aria-label="Favorite" role="group">
      <div className="filter-menu-options filter-menu-flags">
        <FilterChoice active={draft.favorite === true} onClick={() => patch({ favorite: draft.favorite ? undefined : true })}>
          <Heart size={13} aria-hidden="true" />已收藏
        </FilterChoice>
        <FilterChoice active={!!draft.unrated} onClick={() => patch({ unrated: draft.unrated ? undefined : true, minRating: undefined })}>未评分</FilterChoice>
        <FilterChoice active={!!draft.untagged} onClick={() => patch({ untagged: draft.untagged ? undefined : true, tagIds: [] })}>无标签</FilterChoice>
      </div>
    </div>
    {tags.length > 0 && <div className="filter-menu-section" aria-label="Tags" role="group">
      <div className="filter-menu-section-title">同时具有标签{selectedTags.size ? ` · ${selectedTags.size}` : ""}</div>
      {tags.length > 12 && <OverlayMenuSearchField aria-label="查找标签" placeholder="查找标签" value={tagText}
        onKeyDown={event => { if (event.key !== "Escape") event.stopPropagation(); }}
        onChange={event => { setTagText(event.target.value); setTagLimit(20); }} />}
      <div className="filter-menu-tags">
        {filteredTags.slice(0, tagLimit).map(tag => {
          const active = selectedTags.has(tag.id);
          return <button aria-checked={active} className="filter-menu-item filter-menu-tag" type="button"
            data-overlay-menu-item="true" role="menuitemcheckbox" key={tag.id}
            onClick={() => patch({ untagged: undefined, tagIds: active ? draft.tagIds.filter(id => id !== tag.id) : [...draft.tagIds, tag.id] })}>
            {active && <Check aria-hidden="true" className="filter-menu-check" size={12} weight="bold" />}
            {tag.color && <span aria-hidden="true" className="filter-menu-tag-swatch" style={{ background: tag.color }} />}
            <span>{tag.name}</span>
          </button>;
        })}
        {!filteredTags.length && <span className="filter-menu-empty">没有匹配的标签</span>}
        {filteredTags.length > tagLimit && <OverlayMenuItem onClick={() => setTagLimit(tagLimit + 40)}>更多标签</OverlayMenuItem>}
      </div>
    </div>}
    <div className="filter-menu-actions">
      <OverlayMenuItem aria-label="Clear filters" className="filter-menu-clear" disabled={!count && !extensionText}
        onClick={() => { setDraft({ tagIds: [] }); setExtensionText(""); setTagText(""); }}>重置</OverlayMenuItem>
      <OverlayMenuItem className="filter-menu-apply" icon={<Check size={15} aria-hidden="true" />}
        disabled={invalid} onClick={apply}>应用筛选</OverlayMenuItem>
    </div>
  </OverlayMenuList>;
}
