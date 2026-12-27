import {
  FlipHorizontal,
  FlipVertical,
  Loader2,
  RotateCcw,
  RotateCw,
  SlidersHorizontal
} from "../../design/icons";
import {
  DirectionLtrGlyph,
  DirectionRtlGlyph,
  ReadingDoubleGlyph,
  ReadingMangaGlyph,
  ReadingSingleGlyph
} from "../../design/layoutModeGlyphs";
import { useRef, type CSSProperties } from "react";

import { LiquidGlassButton } from "../../design/liquid-glass";
import { titlebarIcon } from "../../design/tokens";
import { AnchoredOverlay, OverlayMenuItem, OverlayMenuList } from "../../design/overlays";

import { type PreviewImageTransform } from "./previewImageTransform";
import "./previewImageTransform.css";
import {
  type DoublePageDirection,
  type PreviewReadingMode
} from "./previewReadingMode";
import {
  PREVIEW_CHANNEL_COMPONENTS,
  PREVIEW_RENDER_FILTERS,
  previewChannelMask,
  soloPreviewChannelComponent,
  togglePreviewChannelComponent,
  type PreviewChannel,
  type PreviewRenderFilter
} from "./previewRenderSettings";

export interface PreviewImageProcessingControls {
  transform: PreviewImageTransform;
  dirty: boolean;
  saving: boolean;
  canSave: boolean;
  saveDisabledReason?: string;
  error?: string | null;
  onRotateLeft: () => void;
  onRotateRight: () => void;
  onFlipHorizontal: () => void;
  onFlipVertical: () => void;
  onReset: () => void;
  onSave: () => void;
}

interface PreviewRenderMenuProps {
  open: boolean;
  supportsZoom: boolean;
  readingMode: PreviewReadingMode;
  doublePageDirection: DoublePageDirection;
  doublePageCoverSolo: boolean;
  preservePosition: boolean;
  filter: PreviewRenderFilter;
  channel: PreviewChannel;
  imageProcessing?: PreviewImageProcessingControls;
  onChangeReadingMode: (mode: PreviewReadingMode) => void;
  onChangeDoublePageDirection: (direction: DoublePageDirection) => void;
  onChangeDoublePageCoverSolo: (coverSolo: boolean) => void;
  onChangePreservePosition: (preservePosition: boolean) => void;
  onChangeFilter: (filter: PreviewRenderFilter) => void;
  onChangeChannel: (channel: PreviewChannel) => void;
  onOpenChange: (open: boolean) => void;
}

const READING_MODE_ITEMS: ReadonlyArray<{
  value: PreviewReadingMode;
  label: string;
  shortLabel: string;
  Glyph: typeof ReadingSingleGlyph;
}> = [
  { value: "single", label: "单页模式", shortLabel: "单页", Glyph: ReadingSingleGlyph },
  { value: "manga", label: "漫画模式", shortLabel: "漫画", Glyph: ReadingMangaGlyph },
  { value: "double-page", label: "双页模式", shortLabel: "双页", Glyph: ReadingDoubleGlyph }
];

const DIRECTION_ITEMS: ReadonlyArray<{
  value: DoublePageDirection;
  label: string;
  Glyph: typeof DirectionLtrGlyph;
}> = [
  { value: "ltr", label: "从左到右", Glyph: DirectionLtrGlyph },
  { value: "rtl", label: "从右到左", Glyph: DirectionRtlGlyph }
];

export function PreviewRenderMenu({
  open,
  supportsZoom,
  readingMode,
  doublePageDirection,
  doublePageCoverSolo,
  preservePosition,
  filter,
  channel,
  imageProcessing,
  onChangeReadingMode,
  onChangeDoublePageDirection,
  onChangeDoublePageCoverSolo,
  onChangePreservePosition,
  onChangeFilter,
  onChangeChannel,
  onOpenChange
}: PreviewRenderMenuProps) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const activeChannels = previewChannelMask(channel);
  const activeModeIndex = Math.max(
    0,
    READING_MODE_ITEMS.findIndex((item) => item.value === readingMode)
  );
  const isDoublePage = readingMode === "double-page";
  const showPreservePosition = supportsZoom && readingMode !== "manga";
  const hasReadingSubOptions = isDoublePage || showPreservePosition;
  const activeDirectionIndex = doublePageDirection === "ltr" ? 0 : 1;

  return (
    <div className="preview-render-menu">
      <LiquidGlassButton
        ref={buttonRef}
        active={open}
        aria-controls="preview-render-root"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="浏览设置"
        className="titlebar-icon-button"
        data-titlebar-control="preview-render"
        onClick={() => onOpenChange(!open)}
        title="浏览设置"
        tone="control"
        type="button"
      >
        <SlidersHorizontal {...titlebarIcon.filter} />
      </LiquidGlassButton>

      <AnchoredOverlay
        anchor={buttonRef.current}
        ariaLabel="浏览设置"
        className="overlay-titlebar-popover preview-render-root"
        id="preview-render-root"
        onDismiss={() => onOpenChange(false)}
        open={open}
        placement="bottom-end"
        preferredWidth={236}
        restoreFocusTarget={buttonRef.current}
        role="group"
        rootId="preview-render"
      >
        <div className="preview-render-content">
          <div className="preview-render-group">
            <div className="preview-render-group-label">浏览模式</div>
            <div className="preview-reading-mode-box">
              <div
                aria-label="浏览模式"
                className="overlay-segmented-control preview-reading-mode-icons"
                role="radiogroup"
                style={{ "--seg-count": READING_MODE_ITEMS.length, "--seg-index": activeModeIndex } as CSSProperties}
              >
                <span aria-hidden="true" className="overlay-segmented-thumb preview-segmented-pill" />
                {READING_MODE_ITEMS.map(({ value, label, shortLabel, Glyph }) => {
                  const selected = readingMode === value;
                  return (
                    <button
                      aria-checked={selected}
                      aria-label={label}
                      className="overlay-segmented-option preview-reading-mode-icon-button"
                      data-pointer-glow="off"
                      data-reading-mode={value}
                      key={value}
                      onClick={() => onChangeReadingMode(value)}
                      role="radio"
                      title={label}
                      type="button"
                    >
                      <span className="preview-reading-mode-glyph" data-button-content>
                        <Glyph active={selected} size={18} />
                      </span>
                      <span className="preview-reading-mode-caption" data-button-content>
                        {shortLabel}
                      </span>
                    </button>
                  );
                })}
              </div>

              <div
                aria-hidden="true"
                className="preview-reading-mode-divider-wrap"
                data-expanded={hasReadingSubOptions ? "true" : "false"}
              >
                <div className="preview-reading-mode-divider-inner">
                  <div className="preview-reading-mode-divider" />
                </div>
              </div>

              <div
                aria-hidden={!isDoublePage}
                className="preview-reading-mode-expandable"
                data-expanded={isDoublePage ? "true" : "false"}
              >
                <div className="preview-reading-mode-expandable-inner preview-reading-mode-double-inner">
                  <div
                    aria-label="翻页方向"
                    className="overlay-segmented-control preview-double-page-direction"
                    role="radiogroup"
                    style={{ "--seg-count": DIRECTION_ITEMS.length, "--seg-index": activeDirectionIndex } as CSSProperties}
                  >
                    <span aria-hidden="true" className="overlay-segmented-thumb preview-segmented-pill" />
                    {DIRECTION_ITEMS.map(({ value, label, Glyph }) => {
                      const selected = doublePageDirection === value;
                      return (
                        <button
                          aria-checked={selected}
                          aria-label={label}
                          className="overlay-segmented-option preview-double-page-dir-button"
                          data-pointer-glow="off"
                          disabled={!isDoublePage}
                          key={value}
                          onClick={() => onChangeDoublePageDirection(value)}
                          role="radio"
                          tabIndex={isDoublePage ? 0 : -1}
                          title={label}
                          type="button"
                        >
                          <span className="preview-double-page-dir-glyph" data-button-content>
                            <Glyph active={selected} size={18} />
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <OverlayMenuList
                    ariaLabel="双页选项"
                    autoFocus={false}
                    className="overlay-titlebar-menu preview-render-menu-list"
                    role="menu"
                  >
                    <OverlayMenuItem
                      aria-checked={doublePageCoverSolo}
                      checked={doublePageCoverSolo}
                      className="overlay-menu-switch-item"
                      disabled={!isDoublePage}
                      onClick={() => onChangeDoublePageCoverSolo(!doublePageCoverSolo)}
                      role="menuitemcheckbox"
                      selected={false}
                      shortcut={
                        <span
                          aria-hidden="true"
                          className="menu-toggle-switch"
                          data-checked={doublePageCoverSolo ? "true" : "false"}
                        >
                          <span className="menu-toggle-switch-thumb" />
                        </span>
                      }
                      tabIndex={isDoublePage ? 0 : -1}
                    >
                      首页单独显示
                    </OverlayMenuItem>
                  </OverlayMenuList>
                </div>
              </div>

              <div
                aria-hidden={!showPreservePosition}
                className="preview-reading-mode-expandable"
                data-expanded={showPreservePosition ? "true" : "false"}
              >
                <div className="preview-reading-mode-expandable-inner">
                  <OverlayMenuList
                    ariaLabel="浏览选项"
                    autoFocus={false}
                    className="overlay-titlebar-menu preview-render-menu-list"
                    role="menu"
                  >
                    <OverlayMenuItem
                      aria-checked={preservePosition}
                      checked={preservePosition}
                      className="overlay-menu-switch-item"
                      disabled={!showPreservePosition}
                      onClick={() => onChangePreservePosition(!preservePosition)}
                      role="menuitemcheckbox"
                      selected={false}
                      shortcut={
                        <span
                          aria-hidden="true"
                          className="menu-toggle-switch"
                          data-checked={preservePosition ? "true" : "false"}
                        >
                          <span className="menu-toggle-switch-thumb" />
                        </span>
                      }
                      tabIndex={showPreservePosition ? 0 : -1}
                      title="切换图片时按比例保持缩放与位置"
                    >
                      保持位置
                    </OverlayMenuItem>
                  </OverlayMenuList>
                </div>
              </div>
            </div>
          </div>

          {supportsZoom ? (
            <>
              <div className="preview-render-group">
                <div className="preview-render-group-label">缩放插值</div>
                <OverlayMenuList
                  ariaLabel="缩放插值"
                  className="overlay-titlebar-menu preview-render-menu-list"
                  role="listbox"
                >
                  {PREVIEW_RENDER_FILTERS.map((option) => {
                    const selected = filter === option.value;
                    return (
                      <OverlayMenuItem
                        aria-selected={selected}
                        checked={selected}
                        key={option.value}
                        onClick={() => {
                          onChangeFilter(option.value);
                          onOpenChange(false);
                        }}
                        role="option"
                        selected={selected}
                      >
                        {option.label}
                      </OverlayMenuItem>
                    );
                  })}
                </OverlayMenuList>
              </div>

              <div className="preview-render-group">
                <div className="preview-render-group-label">通道</div>
                <div
                  aria-label="通道"
                  className="preview-channel-buttons"
                  role="group"
                >
                  {PREVIEW_CHANNEL_COMPONENTS.map(({ key, label }) => {
                    const active = activeChannels[key];
                    return (
                      <button
                        aria-label={`${label} 通道（左键切换，右键单独显示或排除）`}
                        aria-pressed={active}
                        className="preview-channel-button"
                        data-channel={key}
                        key={key}
                        onClick={() => onChangeChannel(togglePreviewChannelComponent(channel, key))}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          onChangeChannel(soloPreviewChannelComponent(key, channel));
                        }}
                        title={`左键切换 ${label} 通道，右键单独显示，再次右键排除 ${label} 通道`}
                        type="button"
                      >
                        <span data-button-content>{label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          ) : null}

          {imageProcessing ? (
            <>
              <div className="overlay-menu-separator" role="separator" />
              <div className="preview-render-group preview-image-processing-group">
                <div className="preview-render-group-label preview-image-processing-header">
                  <span>图片处理</span>
                  {imageProcessing.saving ? (
                    <span className="preview-image-processing-status" data-state="saving">
                      正在保存…
                    </span>
                  ) : imageProcessing.dirty ? (
                    <span className="preview-image-processing-status" data-state="dirty">
                      未保存
                    </span>
                  ) : null}
                </div>
                <div
                  aria-label="图片变换"
                  className="preview-image-processing-grid"
                  role="group"
                >
                  <LiquidGlassButton
                    aria-label="向左旋转 90°"
                    className="preview-image-transform-btn"
                    disabled={imageProcessing.saving}
                    onClick={imageProcessing.onRotateLeft}
                    title="向左旋转 90°"
                    tone="control"
                    type="button"
                  >
                    <RotateCcw size={14} />
                  </LiquidGlassButton>
                  <LiquidGlassButton
                    aria-label="向右旋转 90°"
                    className="preview-image-transform-btn"
                    disabled={imageProcessing.saving}
                    onClick={imageProcessing.onRotateRight}
                    title="向右旋转 90°"
                    tone="control"
                    type="button"
                  >
                    <RotateCw size={14} />
                  </LiquidGlassButton>
                  <LiquidGlassButton
                    aria-label="水平翻转"
                    className="preview-image-transform-btn"
                    disabled={imageProcessing.saving}
                    onClick={imageProcessing.onFlipHorizontal}
                    title="水平翻转"
                    tone="control"
                    type="button"
                  >
                    <FlipHorizontal size={14} />
                  </LiquidGlassButton>
                  <LiquidGlassButton
                    aria-label="垂直翻转"
                    className="preview-image-transform-btn"
                    disabled={imageProcessing.saving}
                    onClick={imageProcessing.onFlipVertical}
                    title="垂直翻转"
                    tone="control"
                    type="button"
                  >
                    <FlipVertical size={14} />
                  </LiquidGlassButton>
                </div>
                <div className="preview-image-processing-actions">
                  <span className="preview-image-action-slot">
                    <LiquidGlassButton
                      className="preview-image-action-btn"
                      disabled={!imageProcessing.dirty || imageProcessing.saving}
                      onClick={imageProcessing.onReset}
                      tone="control"
                      type="button"
                    >
                      重置
                    </LiquidGlassButton>
                  </span>
                  <span
                    className="preview-image-action-slot"
                    title={!imageProcessing.canSave ? imageProcessing.saveDisabledReason : undefined}
                  >
                    <LiquidGlassButton
                      className="preview-image-action-btn"
                      disabled={
                        !imageProcessing.dirty ||
                        imageProcessing.saving ||
                        !imageProcessing.canSave
                      }
                      onClick={imageProcessing.onSave}
                      title={
                        !imageProcessing.canSave ? imageProcessing.saveDisabledReason : undefined
                      }
                      tone={
                        imageProcessing.dirty &&
                        imageProcessing.canSave &&
                        !imageProcessing.saving
                          ? "primary"
                          : "control"
                      }
                      type="button"
                    >
                      {imageProcessing.saving ? <Loader2 className="spin" size={13} /> : null}
                      <span>保存</span>
                    </LiquidGlassButton>
                  </span>
                </div>
                {imageProcessing.error ? (
                  <div className="preview-image-processing-error" role="alert">
                    {imageProcessing.error}
                  </div>
                ) : null}
              </div>
            </>
          ) : null}
        </div>
      </AnchoredOverlay>
    </div>
  );
}
