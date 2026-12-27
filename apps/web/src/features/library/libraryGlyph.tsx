import { Check, Plus, Search, X } from "../../design/icons";
import { ColorPicker } from "../../design/ColorPicker";
import { relativeLuminance } from "../../design/themeColors";
import { OverlaySelect } from "../../design/overlays";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { IDENTITY_ICONS, IDENTITY_CATEGORIES, IdentityArtwork, matchesIdentityIcon, resolveIdentityIcon } from "./identityArtwork";
import { identityThemeColor, libraryArtworkColor, MATERIAL_CATEGORY, MATERIAL_IDENTITY_ICONS } from "./identityCatalog";

export const LIBRARY_ICONS = [...IDENTITY_ICONS, ...MATERIAL_IDENTITY_ICONS];
const iconGroups = [...IDENTITY_CATEGORIES, MATERIAL_CATEGORY].map(category => ({
  ...category, icons: LIBRARY_ICONS.filter(icon => icon.category === category.key),
}));
const PickerArtwork = memo(IdentityArtwork);

export const LIBRARY_COLORS: string[] = [
  "#ffffff",
  "#7cc4ff",
  "#5ce1a6",
  "#ffd166",
  "#ff8c69",
  "#f06595",
  "#b197fc",
  "#4dd0e1",
  "#a3e635",
  "#ff922b"
];

export const DEFAULT_LIBRARY_ICON = "library";
export const DEFAULT_LIBRARY_COLOR = "#ffffff";

export const resolveLibraryIcon = resolveIdentityIcon;

export function LibraryGlyph({ icon, color, size = 15 }: {
  icon?: string;
  color?: string;
  selected?: boolean;
  size?: number;
}) {
  return <IdentityArtwork icon={icon} color={libraryArtworkColor(icon, color)} size={size} />;
}

// Controlled draft choices shared by all Library appearance entrypoints.
export interface LibraryIconPickerProps {
  kind?: "library" | "folder";
  identityLabel?: string;
  useThemeColor?: boolean;
  color?: string | null;
  disabled?: boolean;
  icon?: string | null;
  searchRef?: RefObject<HTMLInputElement>;
  resetRevision?: number;
  onPick: (icon: string, color: string, changed: "icon" | "color") => void;
}

const COLOR_LABELS = ["白色", "蓝色", "绿色", "黄色", "珊瑚色", "粉色", "紫色", "青色", "黄绿色", "橙色"];

/** Presentation only: never normalize or rewrite the saved CSS color. */
export function libraryColorCheckColor(color: string): string {
  let rgb: number[] | undefined;
  const hex = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(color)?.[1];
  if (hex) {
    const expanded = hex.length === 3 ? [...hex].map((part) => part + part).join("") : hex;
    rgb = [0, 2, 4].map((offset) => Number.parseInt(expanded.slice(offset, offset + 2), 16));
  } else if (typeof document !== "undefined") {
    // The contract retains arbitrary CSS color strings. Let the browser parse
    // its supported formats instead of imposing a new hex-only data contract.
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (context) {
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      rgb = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
    }
  }
  if (!rgb) return "#18202b";
  const luminance = relativeLuminance(rgb);
  // Relative luminance of #18202b is 0.0141. Choose the greater contrast.
  return 1.05 / (luminance + 0.05) > (luminance + 0.05) / 0.0641 ? "#ffffff" : "#18202b";
}

export function LibraryIconPicker({ icon, color, disabled = false, onPick, searchRef, resetRevision, kind = "library", useThemeColor = true, identityLabel = kind === "folder" ? "文件夹" : "资源库" }: LibraryIconPickerProps) {
  const currentIcon = icon ?? (kind === "folder" ? "folder" : DEFAULT_LIBRARY_ICON);
  const selectedIcon = icon === null ? null : currentIcon;
  const currentColor = color ?? DEFAULT_LIBRARY_COLOR;
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [customFocused, setCustomFocused] = useState(false);
  const explicitColor = useRef(false);
  useLayoutEffect(() => {
    explicitColor.current = false;
    setQuery("");
    setCategory("all");
    setCustomFocused(false);
  }, [resetRevision]);
  const selectedColorRef = useRef<HTMLSpanElement>(null);
  const [checkColor, setCheckColor] = useState(() => libraryColorCheckColor(currentColor));
  useEffect(() => {
    const swatch = selectedColorRef.current;
    setCheckColor(libraryColorCheckColor(swatch ? getComputedStyle(swatch).backgroundColor : currentColor));
  }, [currentColor]);
  const groups: Array<{ key: string; label: string; icons: ReadonlyArray<{ key: string; label: string }> }> = useMemo(() => {
    const filtered = iconGroups.filter(group => category === "all" || group.key === category);
    if (!query.trim()) return filtered;
    return filtered.map(group => ({ ...group, icons: group.icons.filter(icon => matchesIdentityIcon(icon, query)) }))
      .filter(group => group.icons.length > 0);
  }, [query, category]).slice();
  if (resolveIdentityIcon(currentIcon).key !== currentIcon && !query && category === "all") {
    groups.push({ key: "current", label: "当前图标", icons: [{ key: currentIcon, label: "当前图标" }] });
  }
  const icons = groups.flatMap((entry) => entry.icons);
  const tabIcon = icons.some((entry) => entry.key === selectedIcon) ? selectedIcon : icons[0]?.key;
  function selectColor(value: string) {
    explicitColor.current = true;
    onPick(currentIcon, value, "color");
  }
  function selectIcon(key: string) {
    const canUseThemeColor = useThemeColor && !explicitColor.current
      && (currentColor.toLowerCase() === DEFAULT_LIBRARY_COLOR || currentColor.toLowerCase() === identityThemeColor(currentIcon)?.toLowerCase());
    const nextColor = canUseThemeColor ? identityThemeColor(key) || DEFAULT_LIBRARY_COLOR : currentColor;
    onPick(key, nextColor, "icon");
  }
  const presetColor = LIBRARY_COLORS.find(value => value === currentColor.toLowerCase());
  const customSelected = presetColor === undefined;
  const colorCheck = <Check aria-hidden="true" className="library-icon-picker-check" size={14} style={{ color: checkColor }} />;

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (disabled || event.altKey || event.ctrlKey || event.metaKey) return;
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="radio"]:not(:disabled)')];
    const current = buttons.findIndex((button) => button === event.target);
    if (current < 0 || buttons.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    let next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : (current + (event.key === "ArrowLeft" ? -1 : 1) + buttons.length) % buttons.length;
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      // Group boundaries and partial rows cannot be navigated with a fixed column stride.
      const rows: Array<Array<{ index: number; top: number; center: number }>> = [];
      buttons.forEach((button, index) => {
        const rect = button.getBoundingClientRect();
        const cell = { index, top: rect.top, center: rect.left + rect.width / 2 };
        const row = rows[rows.length - 1];
        // Treat vertically overlapping cells as one row, including at enlarged zoom.
        if (row && Math.abs(row[0].top - rect.top) < rect.height / 2) row.push(cell);
        else rows.push([cell]);
      });
      const rowIndex = rows.findIndex((row) => row.some((cell) => cell.index === current));
      const center = rows[rowIndex].find((cell) => cell.index === current)!.center;
      const targetRow = rows[(rowIndex + (event.key === "ArrowUp" ? -1 : 1) + rows.length) % rows.length];
      next = targetRow.reduce((nearest, cell) => Math.abs(cell.center - center) < Math.abs(nearest.center - center) ? cell : nearest).index;
    }
    buttons[next].focus();
    // The final swatch opens a dialog. Arrows visit it; Enter or Space opens it.
    if (!buttons[next].hasAttribute("aria-haspopup")) buttons[next].click();
  }

  return <div className="library-icon-picker">
    <div className="library-icon-picker-tools">
      <div
        className="library-icon-search-field"
        data-has-value={query.length > 0 ? "true" : undefined}
      >
        <span aria-hidden="true" className="library-icon-search-icon">
          <Search aria-hidden="true" size={14} />
        </span>
        <input aria-label="搜索图标" className="library-icon-search" disabled={disabled} onChange={(event) => setQuery(event.target.value)} placeholder="搜索图标" ref={searchRef} type="search" value={query} />
        {query ? (
          <button
            aria-label="清空搜索"
            className="library-icon-search-clear"
            disabled={disabled}
            onClick={() => {
              setQuery("");
              searchRef?.current?.focus();
            }}
            onMouseDown={(event) => event.preventDefault()}
            type="button"
          >
            <X aria-hidden="true" size={13} />
          </button>
        ) : null}
      </div>
      <OverlaySelect aria-label="图标分类" className="library-icon-category" disabled={disabled} label="图标分类" onChange={(event) => setCategory(event.target.value)} value={category}>
        <option value="all">全部图标</option>
        {IDENTITY_CATEGORIES.map((entry) => <option key={entry.key} value={entry.key}>{entry.label}</option>)}
        <option value={MATERIAL_CATEGORY.key}>Material 图标</option>
      </OverlaySelect>
    </div>
    <div aria-label={`${identityLabel}图标`} className="library-icon-picker-grid" onKeyDown={navigate} role="radiogroup">
      {groups.map((group) => <div className="library-icon-picker-group" data-icon-category={group.key} key={group.key}>
        <h3 className="library-icon-picker-group-heading">{group.label}</h3>
        <div className="library-icon-picker-group-grid">
          {group.icons.map(({ key, label }) => <button
            aria-checked={key === selectedIcon} aria-label={label} className="library-icon-picker-cell"
            data-icon={key} data-interactive-pointer-target="true" disabled={disabled} key={key}
            onClick={() => selectIcon(key)} role="radio" tabIndex={key === tabIcon ? 0 : -1} title={label} type="button"
          ><PickerArtwork icon={key} color={group.key === MATERIAL_CATEGORY.key ? null : "currentColor"} variant="symbol" size={18} /></button>)}
        </div>
      </div>)}
      {icons.length === 0 ? <span className="library-icon-picker-empty" role="status">未找到图标</span> : null}
    </div>
    <div aria-label={`${identityLabel}颜色`} className="library-icon-picker-colors" onKeyDown={navigate} role="radiogroup">
      {LIBRARY_COLORS.map((value, index) => <button
        aria-checked={color !== null && value === presetColor} aria-label={`${COLOR_LABELS[index]} ${value}`} className="library-icon-picker-swatch"
        data-color={value} data-interactive-pointer-target="true" disabled={disabled} key={value}
        onClick={() => selectColor(value)} role="radio" tabIndex={value === presetColor && !customFocused ? 0 : -1} title={`${COLOR_LABELS[index]} ${value}`} type="button"
      ><span className="library-icon-picker-color" ref={value === presetColor ? selectedColorRef : undefined} style={{ backgroundColor: value }} />{color !== null && value === presetColor ? colorCheck : null}</button>)}
      <ColorPicker label="自定义颜色" disabled={disabled} value={currentColor} resetValue={DEFAULT_LIBRARY_COLOR} onChange={selectColor} live renderTrigger={props =>
        <button {...props} role="radio" aria-checked={customSelected} tabIndex={customSelected || customFocused ? 0 : -1}
          onFocus={() => setCustomFocused(true)} onBlur={() => setCustomFocused(false)}
          className="color-picker-trigger library-icon-picker-swatch" data-interactive-pointer-target="true" data-color={customSelected ? currentColor : undefined}>
          {customSelected ? <>
            <span className="library-icon-picker-color" ref={selectedColorRef} style={{ backgroundColor: currentColor }} />
            {colorCheck}
          </> : <span className="library-icon-picker-color library-icon-picker-spectrum"><Plus aria-hidden="true" size={13} /></span>}
        </button>} />
    </div>
  </div>;
}
