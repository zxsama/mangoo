import type { LibrarySort } from "../../core/useLibraryData";
import { ArrowDownUp } from "../../design/icons";
import {
  SortAscGlyph,
  SortDescGlyph,
  SortRatingAscGlyph,
  SortRatingDescGlyph,
  SortSizeAscGlyph,
  SortSizeDescGlyph,
  SortTimeAscGlyph,
  SortTimeDescGlyph
} from "../../design/layoutModeGlyphs";
import { useRef, type ComponentType } from "react";
import {
  AnchoredOverlay,
  OverlayMenuItem,
  OverlayMenuList
} from "../../design/overlays";
import { LiquidGlassButton } from "../../design/liquid-glass";
import { titlebarIcon } from "../../design/tokens";

export type SortOption = LibrarySort;

interface SortMenuProps {
  iconOnly?: boolean;
  open: boolean;
  value: SortOption;
  onChange: (sort: SortOption) => void;
  onOpenChange: (open: boolean) => void;
}

const SORT_OPTIONS: Array<{
  value: SortOption;
  label: string;
  Glyph: ComponentType<{ size?: number }>;
}> = [
  { value: "mtime_desc", label: "最近修改优先", Glyph: SortTimeDescGlyph },
  { value: "mtime_asc", label: "最早修改优先", Glyph: SortTimeAscGlyph },
  { value: "name_asc", label: "名称升序", Glyph: SortAscGlyph },
  { value: "name_desc", label: "名称降序", Glyph: SortDescGlyph },
  { value: "size_desc", label: "大文件优先", Glyph: SortSizeDescGlyph },
  { value: "size_asc", label: "小文件优先", Glyph: SortSizeAscGlyph },
  { value: "rating_desc", label: "评分从高到低", Glyph: SortRatingDescGlyph },
  { value: "rating_asc", label: "评分从低到高", Glyph: SortRatingAscGlyph }
];

const SORT_LABEL: Record<SortOption, string> = Object.fromEntries(
  SORT_OPTIONS.map((option) => [option.value, option.label])
) as Record<SortOption, string>;

export function SortMenu({
  iconOnly = false,
  open,
  value,
  onChange,
  onOpenChange
}: SortMenuProps) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const selectedLabel = SORT_LABEL[value];

  function handleSelect(sort: SortOption) {
    onChange(sort);
    onOpenChange(false);
  }

  return (
    <div className="sort-menu">
      <LiquidGlassButton
        ref={buttonRef}
        active={open}
        aria-controls="sort-root"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={`排序 · ${selectedLabel}`}
        className={`sort-menu-trigger${iconOnly ? " sort-menu-trigger-icon-only" : ""}${
          open ? " sort-menu-trigger-open" : ""
        }`}
        data-titlebar-control="library-sort"
        onClick={() => onOpenChange(!open)}
        title={`排序 · ${selectedLabel}`}
        tone="control"
        type="button"
      >
        <ArrowDownUp {...titlebarIcon.sort} />
        {iconOnly ? null : <span>{selectedLabel}</span>}
      </LiquidGlassButton>

      <AnchoredOverlay
        anchor={buttonRef.current}
        ariaLabel="文件排序"
        className="overlay-titlebar-popover sort-menu-root"
        id="sort-root"
        onDismiss={() => onOpenChange(false)}
        open={open}
        placement="bottom-start"
        preferredWidth={180}
        restoreFocusTarget={buttonRef.current}
        role="group"
        rootId="sort"
      >
        <OverlayMenuList
          ariaLabel="文件排序"
          className="overlay-titlebar-menu sort-menu-options"
          role="listbox"
        >
          {SORT_OPTIONS.map((option) => {
            const selected = value === option.value;
            const Glyph = option.Glyph;
            return (
              <OverlayMenuItem
                aria-selected={selected}
                icon={<Glyph size={15} />}
                key={option.value}
                onClick={() => handleSelect(option.value)}
                role="option"
                selected={selected}
              >
                {option.label}
              </OverlayMenuItem>
            );
          })}
        </OverlayMenuList>
      </AnchoredOverlay>
    </div>
  );
}
