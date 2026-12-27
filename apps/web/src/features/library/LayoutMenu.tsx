import {
  GalleryVerticalEnd,
  Layers,
  LayoutGrid,
  LayoutList,
  LayoutPanelTop,
  type AppIcon
} from "../../design/icons";
import {
  FolderLandscapeGlyph,
  FolderPortraitGlyph
} from "../../design/layoutModeGlyphs";
import { useRef, type CSSProperties } from "react";
import {
  AnchoredOverlay,
  OverlayMenuItem,
  OverlayMenuList
} from "../../design/overlays";
import { LiquidGlassButton } from "../../design/liquid-glass";
import { titlebarIcon } from "../../design/tokens";
import {
  DEFAULT_FOLDER_COVER_STACKED,
  DEFAULT_FOLDER_LAYOUT_MODE,
  FOLDER_LAYOUT_MODES,
  LIBRARY_LAYOUT_MODES,
  type FolderLayoutMode,
  type LibraryLayoutMode
} from "../media-grid/layoutMode";

interface LayoutMenuProps {
  folderCoverStacked?: boolean;
  folderLayoutMode?: FolderLayoutMode;
  iconOnly?: boolean;
  open: boolean;
  value: LibraryLayoutMode;
  onChange: (mode: LibraryLayoutMode) => void;
  onFolderCoverStackedChange?: (stacked: boolean) => void;
  onFolderLayoutModeChange?: (mode: FolderLayoutMode) => void;
  onOpenChange: (open: boolean) => void;
  titlebarControlId?: string;
}

const LAYOUT_ICON: Record<LibraryLayoutMode, AppIcon> = {
  adaptive: LayoutPanelTop,
  waterfall: GalleryVerticalEnd,
  grid: LayoutGrid,
  list: LayoutList
};

const LAYOUT_LABEL: Record<LibraryLayoutMode, string> = Object.fromEntries(
  LIBRARY_LAYOUT_MODES.map((option) => [option.value, option.label])
) as Record<LibraryLayoutMode, string>;

const FOLDER_LAYOUT_SHORT_LABEL: Record<FolderLayoutMode, string> = {
  cover: "竖构图",
  landscape: "横构图"
};

export function LayoutMenu({
  folderCoverStacked = DEFAULT_FOLDER_COVER_STACKED,
  folderLayoutMode = DEFAULT_FOLDER_LAYOUT_MODE,
  iconOnly = true,
  open,
  onChange,
  onFolderCoverStackedChange,
  onFolderLayoutModeChange,
  onOpenChange,
  titlebarControlId = "library-layout",
  value
}: LayoutMenuProps) {
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const selectedLabel = LAYOUT_LABEL[value];
  const TriggerIcon = LAYOUT_ICON[value];
  const activeFolderLayoutIndex = Math.max(
    0,
    FOLDER_LAYOUT_MODES.findIndex((option) => option.value === folderLayoutMode)
  );

  function handleSelect(mode: LibraryLayoutMode) {
    onChange(mode);
    onOpenChange(false);
  }

  function handleSelectFolderLayout(mode: FolderLayoutMode) {
    onFolderLayoutModeChange?.(mode);
  }

  const showFolderControls = Boolean(onFolderLayoutModeChange || onFolderCoverStackedChange);

  return (
    <div className="sort-menu layout-menu">
      <LiquidGlassButton
        ref={buttonRef}
        active={open}
        aria-controls="layout-root"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={`Layout: ${selectedLabel}`}
        className={`sort-menu-trigger layout-menu-trigger${
          iconOnly ? " sort-menu-trigger-icon-only" : ""
        }${open ? " sort-menu-trigger-open" : ""}`}
        data-titlebar-control={titlebarControlId}
        onClick={() => onOpenChange(!open)}
        title={`Layout: ${selectedLabel}`}
        tone="control"
        type="button"
      >
        <TriggerIcon {...(open ? { size: 14, weight: "fill" as const, "aria-hidden": true } : titlebarIcon.layout[value])} />
        {iconOnly ? null : <span>{selectedLabel}</span>}
      </LiquidGlassButton>

      <AnchoredOverlay
        anchor={buttonRef.current}
        ariaLabel="Layout options"
        className="overlay-titlebar-popover layout-menu-root"
        id="layout-root"
        onDismiss={() => onOpenChange(false)}
        open={open}
        placement="bottom-start"
        preferredWidth={180}
        restoreFocusTarget={buttonRef.current}
        role="group"
        rootId="layout"
      >
        <div className="overlay-titlebar-menu layout-menu-options">
          <div className="layout-menu-section">
            <div className="layout-menu-section-label">文件布局</div>
            <OverlayMenuList
              ariaLabel="File layout options"
              role="listbox"
            >
              {LIBRARY_LAYOUT_MODES.map((option) => {
                const OptionIcon = LAYOUT_ICON[option.value];
                const selected = value === option.value;
                return (
                  <OverlayMenuItem
                    aria-selected={selected}
                    icon={<OptionIcon aria-hidden="true" size={14} weight={selected ? "fill" : "regular"} />}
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
          </div>

          {showFolderControls ? (
            <>
              <div className="layout-menu-divider" role="separator" />
              <div className="layout-menu-section">
                <div className="layout-menu-section-label">文件夹布局</div>
                {onFolderLayoutModeChange ? (
                  <div
                    aria-label="Folder layout orientation"
                    className="overlay-segmented-control layout-menu-folder-icons"
                    role="radiogroup"
                    style={{ "--seg-count": FOLDER_LAYOUT_MODES.length, "--seg-index": activeFolderLayoutIndex } as CSSProperties}
                  >
                    <span aria-hidden="true" className="overlay-segmented-thumb layout-menu-folder-icons-pill" />
                    {FOLDER_LAYOUT_MODES.map((option) => {
                      const selected = folderLayoutMode === option.value;
                      const Glyph = option.value === "cover" ? FolderPortraitGlyph : FolderLandscapeGlyph;
                      return (
                        <button
                          aria-checked={selected}
                          aria-label={option.title}
                          className="overlay-segmented-option layout-menu-folder-icon-button"
                          data-folder-layout={option.value}
                          data-pointer-glow="off"
                          key={option.value}
                          onClick={() => handleSelectFolderLayout(option.value)}
                          role="radio"
                          title={option.title}
                          type="button"
                        >
                          <span className="layout-menu-folder-icon-glyph" data-button-content>
                            <Glyph active={selected} size={20} />
                          </span>
                          <span className="layout-menu-folder-icon-caption" data-button-content>
                            {FOLDER_LAYOUT_SHORT_LABEL[option.value]}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
                {onFolderCoverStackedChange ? (
                  <OverlayMenuList
                    ariaLabel="Folder stacking options"
                    autoFocus={false}
                    role="menu"
                  >
                    <OverlayMenuItem
                      aria-checked={folderCoverStacked}
                      checked={folderCoverStacked}
                      className="overlay-menu-switch-item"
                      icon={<Layers aria-hidden="true" size={14} weight={folderCoverStacked ? "fill" : "regular"} />}
                      onClick={() => onFolderCoverStackedChange(!folderCoverStacked)}
                      role="menuitemcheckbox"
                      selected={false}
                      shortcut={
                        <span
                          aria-hidden="true"
                          className="menu-toggle-switch"
                          data-checked={folderCoverStacked ? "true" : "false"}
                        >
                          <span className="menu-toggle-switch-thumb" />
                        </span>
                      }
                      title="开启后多行文件夹封面以杂志方式层叠遮盖显示"
                    >
                      封面遮盖
                    </OverlayMenuItem>
                  </OverlayMenuList>
                ) : null}
              </div>
            </>
          ) : null}
        </div>
      </AnchoredOverlay>
    </div>
  );
}
