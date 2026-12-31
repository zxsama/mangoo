export interface PreviewImagePose {
  left: number;
  top: number;
  width: number;
  height: number;
  orientation?: string;
}

const MAX_HERO_EDGE_PX = 4096;
const MAX_HERO_PIXELS = 3840 * 2160;

export type Visual = HTMLCanvasElement | HTMLImageElement;

export const PAGE_SELECTOR = [
  ".central-preview-transform",
  ".manga-scroll-page[data-preview-media-id]",
  ".double-page-slot[data-preview-media-id]"
].join(", ");

export function positionElement(element: HTMLElement, rect: PreviewImagePose, origin?: PreviewImagePose) {
  element.style.left = `${rect.left - (origin?.left ?? 0)}px`;
  element.style.top = `${rect.top - (origin?.top ?? 0)}px`;
  element.style.width = `${rect.width}px`;
  element.style.height = `${rect.height}px`;
}

export function sameImageBounds(a: PreviewImagePose, b: PreviewImagePose) {
  return Math.abs(a.left - b.left) < 0.25 && Math.abs(a.top - b.top) < 0.25 &&
    Math.abs(a.width - b.width) < 0.25 && Math.abs(a.height - b.height) < 0.25;
}

export function pageVisual(page: HTMLElement): Visual | null {
  for (const source of page.querySelectorAll<Visual>(
    "canvas.preview-canvas:not([hidden]), img.preview-image:not(.preview-image-pending), " +
    "img.manga-scroll-video-poster, img.double-page-video-poster"
  )) {
    if (source.closest(".preview-lane-standby") || source.dataset.frameReady === "false") continue;
    if (source instanceof HTMLCanvasElement) {
      if (source.width && source.height) return source;
    } else if (source.complete && source.naturalWidth && source.naturalHeight) {
      return source;
    }
  }
  return null;
}

export function rasterizeElement(
  source: Visual,
  rect: PreviewImagePose,
  existing?: HTMLCanvasElement
): HTMLCanvasElement | null {
  const sourceWidth = source instanceof HTMLCanvasElement ? source.width : source.naturalWidth;
  const sourceHeight = source instanceof HTMLCanvasElement ? source.height : source.naturalHeight;
  if (sourceWidth <= 0 || sourceHeight <= 0) return null;
  // Keep the moving image as sharp as the viewport without copying an entire long strip.
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const pixelBudget = Math.min(MAX_HERO_PIXELS, rect.width * rect.height * dpr * dpr);
  const scale = Math.min(
    1,
    MAX_HERO_EDGE_PX / Math.max(sourceWidth, sourceHeight),
    Math.sqrt(pixelBudget / (sourceWidth * sourceHeight))
  );
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  if (existing && (width <= existing.width || height <= existing.height)) return existing;
  const canvas = existing ?? document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  try {
    ctx.drawImage(source, 0, 0, width, height);
    return canvas;
  } catch {
    return null;
  }
}

export function relativeRect(element: HTMLElement, stageRect: DOMRect): PreviewImagePose | null {
  const rect = element.getBoundingClientRect();
  if (rect.width < 16 || rect.height < 16) return null;
  const left = rect.left - stageRect.left;
  const top = rect.top - stageRect.top;
  if (
    left + rect.width <= 0 ||
    top + rect.height <= 0 ||
    left >= stageRect.width ||
    top >= stageRect.height
  ) {
    return null;
  }
  return { left, top, width: rect.width, height: rect.height };
}

export function imagePose(source: Visual, stageRect: DOMRect): PreviewImagePose | null {
  const rect = relativeRect(source, stageRect);
  const plane = source.closest(".central-preview-transform, .preview-mode-transition-hero");
  if (!rect || !plane) return rect;
  // A rotated bounding box swaps the image axes. Keep the pixel plane centred at its true size.
  const transform = getComputedStyle(plane).transform;
  if (transform === "none") return rect;
  const { a, b, c, d } = new DOMMatrixReadOnly(transform);
  if (!b && !c && a >= 0 && d >= 0) return rect;
  const sx = Math.hypot(a, b);
  const sy = Math.hypot(c, d);
  if (!sx || !sy) return rect;
  const width = source.offsetWidth * sx;
  const height = source.offsetHeight * sy;
  return {
    left: rect.left + (rect.width - width) / 2,
    top: rect.top + (rect.height - height) / 2,
    width,
    height,
    orientation: `matrix(${a / sx}, ${b / sx}, ${c / sy}, ${d / sy}, 0, 0)`
  };
}

export interface PreviewPageFrame {
  mediaId: number;
  fromRect: PreviewImagePose;
  canvas: HTMLCanvasElement;
}

export interface PreviewPagesSnapshot extends PreviewPageFrame {
  companions: PreviewPageFrame[];
}

export function capturePreviewPages(stage: Element, stageRect: DOMRect, mediaId: number): PreviewPagesSnapshot | null {
  const frames = new Map<number, PreviewPageFrame>();
  const capture = (id: number, visual: Visual) => {
    if (!Number.isFinite(id) || frames.has(id)) return;
    const fromRect = imagePose(visual, stageRect);
    if (!fromRect) return;
    const canvas = rasterizeElement(visual, fromRect);
    if (canvas) frames.set(id, { mediaId: id, fromRect, canvas });
  };

  // During a second switch, use the current positions of all moving pages.
  const moving = stage.querySelectorAll<HTMLCanvasElement>(".preview-mode-transition-hero");
  if (moving.length) {
    for (const canvas of moving) capture(Number(canvas.dataset.previewMediaId), canvas);
  } else {
    for (const page of stage.querySelectorAll<HTMLElement>(PAGE_SELECTOR)) {
      if (page.closest(".double-page-layer--incoming")) continue;
      const visual = pageVisual(page);
      if (visual) capture(Number(visual.dataset.previewMediaId ?? page.dataset.previewMediaId ?? mediaId), visual);
    }
  }
  const primary = frames.get(mediaId) ?? frames.values().next().value;
  if (!primary) return null;
  frames.delete(primary.mediaId);
  return { ...primary, companions: Array.from(frames.values()) };
}
