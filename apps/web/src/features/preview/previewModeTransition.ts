import { prefersReducedMotion } from "../../core/motion";

export interface ModeTransitionRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ModeTransitionHeroSnapshot {
  mediaId: number;
  stageWidth: number;
  stageHeight: number;
  backdropCanvas: HTMLCanvasElement | null;
  heroCanvas: HTMLCanvasElement | null;
  fromRect: ModeTransitionRect | null;
}

export interface ActiveModeTransitionController {
  notifyReady: () => void;
  cancel: () => void;
}

const MAX_HERO_EDGE_PX = 720;
const MAX_TARGET_POLL_FRAMES = 12;
const BACKDROP_FADE_MS = 220;
const HERO_FLIP_MS = 280;
const TRANSITION_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

function findActiveMediaVisual(
  stageContainer: HTMLElement,
  mediaId: number
): HTMLElement | null {
  const selectors = [
    `.manga-scroll-page[data-preview-media-id="${mediaId}"] .preview-canvas`,
    `.manga-scroll-page[data-preview-media-id="${mediaId}"] .preview-image:not(.preview-image-pending)`,
    `.manga-scroll-page[data-preview-media-id="${mediaId}"] video:not(.preview-video-decoder)`,
    `.double-page-slot[data-preview-media-id="${mediaId}"] .preview-canvas`,
    `.double-page-slot[data-preview-media-id="${mediaId}"] .preview-image:not(.preview-image-pending)`,
    `.double-page-slot[data-preview-media-id="${mediaId}"] video:not(.preview-video-decoder)`,
    `.central-preview-transform [data-preview-media-id="${mediaId}"]`,
    `.central-preview-transform .preview-canvas`,
    `.central-preview-transform .preview-image:not(.preview-image-pending)`,
    `.central-preview-transform video:not(.preview-video-decoder)`,
    `[data-preview-media-id="${mediaId}"]`
  ];
  for (const selector of selectors) {
    const candidate = stageContainer.querySelector<HTMLElement>(selector);
    if (!candidate) continue;
    if (candidate.closest(".double-page-layer--incoming, .preview-lane-standby")) continue;
    const rect = candidate.getBoundingClientRect();
    if (rect.width >= 16 && rect.height >= 16) {
      return candidate;
    }
  }
  return null;
}

function rasterizeElement(element: HTMLElement): HTMLCanvasElement | null {
  const source =
    element instanceof HTMLCanvasElement ||
    element instanceof HTMLImageElement ||
    element instanceof HTMLVideoElement
      ? element
      : element.querySelector<HTMLCanvasElement | HTMLImageElement | HTMLVideoElement>(
          "canvas.preview-canvas, img.preview-image, video"
        );
  if (!source) return null;
  const sourceWidth =
    source instanceof HTMLCanvasElement
      ? source.width
      : source instanceof HTMLVideoElement
        ? source.videoWidth
        : source.naturalWidth;
  const sourceHeight =
    source instanceof HTMLCanvasElement
      ? source.height
      : source instanceof HTMLVideoElement
        ? source.videoHeight
        : source.naturalHeight;
  if (sourceWidth <= 0 || sourceHeight <= 0) return null;
  const scale = Math.min(1, MAX_HERO_EDGE_PX / Math.max(sourceWidth, sourceHeight, 1));
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  const canvas = document.createElement("canvas");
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

function relativeRect(element: HTMLElement, stageRect: DOMRect): ModeTransitionRect | null {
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

export function captureModeTransitionHero(
  stageContainer: HTMLElement | null,
  mediaId: number,
  backdropCanvas: HTMLCanvasElement | null = null
): ModeTransitionHeroSnapshot | null {
  if (!stageContainer || typeof document === "undefined") {
    return null;
  }
  const stageRect = stageContainer.getBoundingClientRect();
  if (stageRect.width < 32 || stageRect.height < 32) {
    return null;
  }
  const visual = findActiveMediaVisual(stageContainer, mediaId);
  const fromRect = visual ? relativeRect(visual, stageRect) : null;
  const heroCanvas = visual && fromRect ? rasterizeElement(visual) : null;
  if (!backdropCanvas && !heroCanvas) {
    return null;
  }
  return {
    mediaId,
    stageWidth: stageRect.width,
    stageHeight: stageRect.height,
    backdropCanvas,
    heroCanvas,
    fromRect
  };
}

export function startModeTransitionFlip(
  stageContainer: HTMLElement,
  snapshot: ModeTransitionHeroSnapshot,
  mediaId: number,
  options: {
    fallbackTimeoutMs?: number;
    onComplete?: () => void;
  } = {}
): ActiveModeTransitionController {
  const { fallbackTimeoutMs = 650, onComplete } = options;

  if (
    prefersReducedMotion() ||
    typeof document === "undefined" ||
    typeof stageContainer.animate !== "function"
  ) {
    onComplete?.();
    return {
      notifyReady: () => undefined,
      cancel: () => undefined
    };
  }

  let finished = false;
  let flipStarted = false;
  let pollFrameId = 0;
  let fallbackTimer: number | null = null;
  const activeAnimations: Animation[] = [];

  const layer = document.createElement("div");
  layer.className = "preview-mode-transition-layer";
  layer.setAttribute("aria-hidden", "true");

  let backdropNode: HTMLCanvasElement | null = null;
  if (snapshot.backdropCanvas) {
    backdropNode = snapshot.backdropCanvas;
    backdropNode.className = "preview-mode-transition-backdrop";
    layer.appendChild(backdropNode);
  }

  let heroNode: HTMLCanvasElement | null = null;
  if (snapshot.heroCanvas && snapshot.fromRect) {
    heroNode = snapshot.heroCanvas;
    heroNode.className = "preview-mode-transition-hero";
    heroNode.style.left = `${snapshot.fromRect.left}px`;
    heroNode.style.top = `${snapshot.fromRect.top}px`;
    heroNode.style.width = `${snapshot.fromRect.width}px`;
    heroNode.style.height = `${snapshot.fromRect.height}px`;
    layer.appendChild(heroNode);
  }

  stageContainer.appendChild(layer);

  const cleanup = () => {
    if (finished) return;
    finished = true;
    if (pollFrameId) {
      window.cancelAnimationFrame(pollFrameId);
      pollFrameId = 0;
    }
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    for (const anim of activeAnimations) {
      try {
        anim.cancel();
      } catch {
        // Ignore cancellation errors on detached animations.
      }
    }
    activeAnimations.length = 0;
    layer.remove();
    onComplete?.();
  };

  const runFlip = () => {
    if (finished || flipStarted) return;
    flipStarted = true;
    if (pollFrameId) {
      window.cancelAnimationFrame(pollFrameId);
      pollFrameId = 0;
    }
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }

    const stageRect = stageContainer.getBoundingClientRect();
    const targetVisual = findActiveMediaVisual(stageContainer, mediaId);
    const toRect =
      targetVisual && stageRect.width > 0 && stageRect.height > 0
        ? relativeRect(targetVisual, stageRect)
        : null;

    let remaining = 0;
    const onAnimDone = () => {
      remaining -= 1;
      if (remaining <= 0) {
        cleanup();
      }
    };

    if (backdropNode) {
      remaining += 1;
      const backdropAnim = backdropNode.animate(
        [
          { opacity: 1, transform: "scale(1)" },
          { opacity: 0, transform: "scale(0.99)" }
        ],
        {
          duration: BACKDROP_FADE_MS,
          easing: TRANSITION_EASING,
          fill: "forwards"
        }
      );
      activeAnimations.push(backdropAnim);
      backdropAnim.onfinish = onAnimDone;
      backdropAnim.oncancel = onAnimDone;
    }

    if (heroNode && snapshot.fromRect) {
      remaining += 1;
      const from = snapshot.fromRect;
      if (toRect) {
        const fromCx = from.left + from.width / 2;
        const fromCy = from.top + from.height / 2;
        const toCx = toRect.left + toRect.width / 2;
        const toCy = toRect.top + toRect.height / 2;
        const dx = toCx - fromCx;
        const dy = toCy - fromCy;
        const scaleX = Math.max(0.1, toRect.width / Math.max(1, from.width));
        const scaleY = Math.max(0.1, toRect.height / Math.max(1, from.height));
        const heroAnim = heroNode.animate(
          [
            {
              transform: "translate3d(0px, 0px, 0) scale(1, 1)",
              opacity: 1
            },
            {
              transform: `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0) scale(${scaleX.toFixed(4)}, ${scaleY.toFixed(4)})`,
              opacity: 0
            }
          ],
          {
            duration: HERO_FLIP_MS,
            easing: TRANSITION_EASING,
            fill: "forwards"
          }
        );
        activeAnimations.push(heroAnim);
        heroAnim.onfinish = onAnimDone;
        heroAnim.oncancel = onAnimDone;
      } else {
        const heroFade = heroNode.animate(
          [
            { transform: "scale(1)", opacity: 1 },
            { transform: "scale(0.96)", opacity: 0 }
          ],
          {
            duration: BACKDROP_FADE_MS,
            easing: TRANSITION_EASING,
            fill: "forwards"
          }
        );
        activeAnimations.push(heroFade);
        heroFade.onfinish = onAnimDone;
        heroFade.oncancel = onAnimDone;
      }
    }

    if (remaining === 0) {
      cleanup();
      return;
    }

    fallbackTimer = window.setTimeout(cleanup, Math.max(BACKDROP_FADE_MS, HERO_FLIP_MS) + 120);
  };

  let attempts = 0;
  const pollTarget = () => {
    if (finished || flipStarted) return;
    attempts += 1;
    const stageRect = stageContainer.getBoundingClientRect();
    const candidate = findActiveMediaVisual(stageContainer, mediaId);
    const hasTargetRect =
      candidate !== null &&
      stageRect.width > 0 &&
      stageRect.height > 0 &&
      relativeRect(candidate, stageRect) !== null;
    if (hasTargetRect || attempts >= MAX_TARGET_POLL_FRAMES) {
      runFlip();
      return;
    }
    pollFrameId = window.requestAnimationFrame(pollTarget);
  };

  pollFrameId = window.requestAnimationFrame(pollTarget);
  fallbackTimer = window.setTimeout(runFlip, fallbackTimeoutMs);

  return {
    notifyReady: () => {
      if (finished || flipStarted) return;
      if (pollFrameId) {
        window.cancelAnimationFrame(pollFrameId);
      }
      pollFrameId = window.requestAnimationFrame(() => {
        pollFrameId = 0;
        runFlip();
      });
    },
    cancel: cleanup
  };
}
