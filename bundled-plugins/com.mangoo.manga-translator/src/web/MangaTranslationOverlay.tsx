import type { CSSProperties } from "react";
import type { MangaPageTranslation, MangaTextBlock } from "@mangoo/core-client";
import { icons } from "@mangoo/web/plugin-host";
import "./mangaTranslator.css";

export interface MangaTranslationOverlayProps {
  visible: boolean;
  translation: MangaPageTranslation | null;
  translating: boolean;
  error: string | null;
  fontScale: number;
  onRetry?: () => void;
  onDismissError?: () => void;
}

function computeBlockFontSizeCqw(
  block: MangaTextBlock,
  imageAspect: number,
  fontScale: number
): number {
  const text = block.translatedText.trim();
  const charCount = Math.max(1, [...text].length);
  const bw = Math.max(2, block.w * 100);
  const bh = Math.max(2, block.h * 100 * imageAspect);
  const area = bw * bh;
  const baseFromRatio =
    block.fontSizeRatio > 0 ? block.fontSizeRatio * 100 : Math.sqrt((area * 0.72) / (charCount * 1.18));
  const minDimBound = Math.min(bw, bh) * 0.72;
  const fitted = Math.min(baseFromRatio, Math.max(1.25, minDimBound));
  const clamped = Math.min(4.2, Math.max(1.25, fitted));
  return Number((clamped * Math.min(1.8, Math.max(0.6, fontScale))).toFixed(2));
}

function isDarkHex(hex: string): boolean {
  const cleaned = hex.trim().replace(/^#/, "");
  if (cleaned.length !== 6) return false;
  const r = Number.parseInt(cleaned.slice(0, 2), 16);
  const g = Number.parseInt(cleaned.slice(2, 4), 16);
  const b = Number.parseInt(cleaned.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return false;
  return 0.299 * r + 0.587 * g + 0.114 * b < 130;
}

export function MangaTranslationOverlay({
  visible,
  translation,
  translating,
  error,
  fontScale,
  onRetry,
  onDismissError
}: MangaTranslationOverlayProps) {
  if (!visible && !translating && !error) {
    return null;
  }

  const imageAspect =
    translation && translation.imageWidth > 0 && translation.imageHeight > 0
      ? translation.imageHeight / translation.imageWidth
      : 1.4;
  const hasInpaint = Boolean(translation?.inpaintedDataUrl);

  return (
    <div className="manga-translation-overlay" aria-live="polite">
      {visible && translation?.inpaintedDataUrl ? (
        <img
          alt=""
          className="manga-translation-inpaint"
          draggable={false}
          src={translation.inpaintedDataUrl}
        />
      ) : null}

      {visible && translation
        ? translation.blocks.map((block, index) => {
            const fontSizeCqw = computeBlockFontSizeCqw(block, imageAspect, fontScale);
            const haloColor = isDarkHex(block.textColor)
              ? "rgba(255, 255, 255, 0.85)"
              : "rgba(15, 18, 24, 0.85)";
            const style: CSSProperties = {
              left: `${(block.x * 100).toFixed(3)}%`,
              top: `${(block.y * 100).toFixed(3)}%`,
              width: `${(block.w * 100).toFixed(3)}%`,
              height: `${(block.h * 100).toFixed(3)}%`,
              color: block.textColor,
              fontSize: `${fontSizeCqw}cqw`,
              backgroundColor: hasInpaint ? "transparent" : block.backgroundColor,
              boxShadow: hasInpaint ? undefined : `0 0 0.5cqw 0.15cqw ${block.backgroundColor}`,
              textShadow: `0 0 0.22cqw ${haloColor}, 0 0 0.45cqw ${haloColor}`
            };
            return (
              <div
                className="manga-translation-block"
                data-mode={hasInpaint ? "inpainted" : "bubble"}
                data-vertical={block.vertical ? "true" : "false"}
                key={`${translation.translationKey}:${index}`}
                style={style}
              >
                <span className="manga-translation-block-text">{block.translatedText}</span>
              </div>
            );
          })
        : null}

      {translating ? (
        <div className="manga-translation-pill" role="status">
          <icons.Loader2 aria-hidden="true" className="spin" size={13} />
          <span>正在翻译本页…</span>
        </div>
      ) : null}

      {!translating && error ? (
        <div
          className="manga-translation-pill"
          data-skip-preview-context-menu="true"
          data-skip-preview-pan="true"
          data-tone="error"
          role="alert"
        >
          <icons.AlertTriangle aria-hidden="true" size={13} />
          <span>{error}</span>
          {onRetry ? (
            <button
              className="manga-translation-pill-button"
              data-skip-preview-context-menu="true"
              data-skip-preview-pan="true"
              onClick={onRetry}
              type="button"
            >
              重试
            </button>
          ) : null}
          {onDismissError ? (
            <button
              aria-label="关闭错误提示"
              className="manga-translation-pill-button"
              data-skip-preview-context-menu="true"
              data-skip-preview-pan="true"
              onClick={onDismissError}
              type="button"
            >
              关闭
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
