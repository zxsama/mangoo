import { MOTION_EASE_SHEET, prefersReducedMotion } from "../../core/motion";
import {
  capturePreviewPages,
  imagePose,
  pageVisual,
  rasterizeElement,
  relativeRect,
  type PreviewImagePose,
  type PreviewPageFrame,
  type PreviewPagesSnapshot
} from "./previewPageVisual";

export type ModeTransitionHeroSnapshot = PreviewPagesSnapshot;

export interface ActiveModeTransitionController {
  notifyReady: () => void;
  cancel: () => void;
}

const HERO_FLIP_MS = 320;
const motion: KeyframeAnimationOptions = {
  duration: HERO_FLIP_MS,
  easing: MOTION_EASE_SHEET,
  fill: "both"
};

function findTarget(stage: HTMLElement, bounds: DOMRect, mediaId: number, primary: boolean) {
  const page = stage.querySelector<HTMLElement>(
    (primary ? ".central-preview-transform, " : "") +
    `.manga-scroll-page[data-preview-media-id="${mediaId}"], .double-page-slot[data-preview-media-id="${mediaId}"]`
  );
  if (!page || page.closest(".double-page-layer--incoming")) return null;
  const source = pageVisual(page);
  if (source?.dataset.previewMediaId && Number(source.dataset.previewMediaId) !== mediaId) return null;
  const to = (source && imagePose(source, bounds)) ?? relativeRect(page, bounds);
  if (to) return { page, source, to, visible: true };
  // A facing page may move past the edge of the scroll viewport. Follow it out at full opacity.
  if (!primary && page.classList.contains("manga-scroll-page")) {
    const rect = page.getBoundingClientRect();
    if (rect.width && rect.height) {
      return {
        page, source, visible: false,
        to: { left: rect.left - bounds.left, top: rect.top - bounds.top, width: rect.width, height: rect.height }
      };
    }
  }
  return null;
}

function imageTransform(rect: PreviewImagePose, width: number, height: number) {
  const x = rect.left + (rect.width - width) / 2;
  const y = rect.top + (rect.height - height) / 2;
  return `translate3d(${x}px, ${y}px, 0) ${rect.orientation ?? ""} scale(${rect.width / width}, ${rect.height / height})`;
}

function align(a: PreviewImagePose, b: PreviewImagePose) {
  const sx = b.width / a.width;
  const sy = b.height / a.height;
  return `translate3d(${b.left - a.left * sx}px, ${b.top - a.top * sy}px, 0) scale(${sx}, ${sy})`;
}

export function captureModeTransitionHero(
  stage: HTMLElement,
  mediaId: number
): ModeTransitionHeroSnapshot | null {
  if (prefersReducedMotion() || typeof stage.animate !== "function") return null;
  const bounds = stage.getBoundingClientRect();
  if (bounds.width < 32 || bounds.height < 32) return null;
  const snapshot = capturePreviewPages(stage, bounds, mediaId);
  return snapshot?.mediaId === mediaId ? snapshot : null;
}

export function startModeTransitionFlip(
  stage: HTMLElement,
  snapshot: ModeTransitionHeroSnapshot,
  options: { fallbackTimeoutMs: number; onComplete: () => void }
): ActiveModeTransitionController {
  const layer = document.createElement("div");
  layer.className = "preview-mode-transition-layer";
  layer.setAttribute("aria-hidden", "true");
  const frames = [snapshot, ...snapshot.companions];
  for (const frame of frames) {
    const { fromRect: from, canvas } = frame;
    canvas.className = frame === snapshot ? "preview-mode-transition-hero" : "preview-mode-transition-neighbor";
    canvas.dataset.previewMediaId = String(frame.mediaId);
    canvas.style.width = `${from.width}px`;
    canvas.style.height = `${from.height}px`;
    canvas.style.transform = imageTransform(from, from.width, from.height);
    layer.appendChild(canvas);
  }
  stage.appendChild(layer);
  stage.dataset.modeTransition = "moving";

  const targets: HTMLElement[] = [];
  const animations: Animation[] = [];
  let finished = false;
  let readyFrame = 0;
  const cleanup = () => {
    if (finished) return;
    finished = true;
    window.cancelAnimationFrame(readyFrame);
    window.clearTimeout(fallback);
    stage.removeEventListener("pointerdown", cleanup, true);
    stage.removeEventListener("wheel", cleanup, true);
    for (const animation of animations) animation.cancel();
    for (const page of targets) delete page.dataset.modeTransitionTarget;
    delete stage.dataset.modeTransition;
    layer.remove();
    options.onComplete();
  };

  function movePage(frame: PreviewPageFrame, target: NonNullable<ReturnType<typeof findTarget>>) {
    const { fromRect: from, canvas } = frame;
    const { page, source, to, visible } = target;
    targets.push(page);
    page.dataset.modeTransitionTarget = "true";
    if (visible) canvas.className = "preview-mode-transition-hero";
    if (source && to.width > from.width) rasterizeElement(source, to, canvas);
    const width = Math.max(from.width, to.width);
    const height = Math.max(from.height, to.height);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    const move = canvas.animate([
      { transform: imageTransform(from, width, height) },
      { transform: imageTransform(to, width, height) }
    ], motion);
    animations.push(move);
    return move;
  }

  function handoff() {
    if (finished) return;
    if (targets.some(page => page.isConnected && !pageVisual(page))) {
      readyFrame = window.requestAnimationFrame(handoff);
    } else {
      cleanup();
    }
  }

  function runFlip() {
    if (finished || targets.length) return;
    window.clearTimeout(fallback);
    const bounds = stage.getBoundingClientRect();
    const active = findTarget(stage, bounds, snapshot.mediaId, true);
    if (!active || prefersReducedMotion()) {
      cleanup();
      return;
    }
    const from = snapshot.fromRect;
    const { to } = active;
    const move = movePage(snapshot, active);
    for (const frame of snapshot.companions) {
      const target = findTarget(stage, bounds, frame.mediaId, false);
      if (target) {
        movePage(frame, target);
      } else {
        const { canvas } = frame;
        const initial = canvas.style.transform;
        animations.push(
          canvas.animate([{ transform: initial }, { transform: `${align(from, to)} ${initial}` }], motion),
          canvas.animate([{ opacity: 1 }, { opacity: 0 }], { ...motion, duration: 140 })
        );
      }
    }

    // Only unmatched incoming pages are exposed while matched canvases are moving.
    const host = active.page.closest<HTMLElement>(".preview-stage-mode-host");
    if (host && !host.classList.contains("central-preview-viewport")) {
      animations.push(
        host.animate([{ transform: align(to, from) }, { transform: "translate3d(0px, 0px, 0) scale(1, 1)" }], motion),
        host.animate([{ opacity: 0 }, { opacity: 1 }], {
          ...motion, delay: snapshot.companions.length ? 120 : 50, duration: 180
        })
      );
    }
    move.onfinish = handoff;
    move.oncancel = cleanup;
    fallback = window.setTimeout(cleanup, HERO_FLIP_MS + options.fallbackTimeoutMs);
  }

  let fallback = window.setTimeout(runFlip, options.fallbackTimeoutMs);
  stage.addEventListener("pointerdown", cleanup, { capture: true, passive: true });
  stage.addEventListener("wheel", cleanup, { capture: true, passive: true });
  return {
    notifyReady() {
      if (!finished && !targets.length && !readyFrame) {
        readyFrame = window.requestAnimationFrame(runFlip);
      }
    },
    cancel: cleanup
  };
}
