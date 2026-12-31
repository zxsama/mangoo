import { useEffect, useRef, type RefObject } from "react";

export interface CardRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CardTiltPose {
  nx: number;
  ny: number;
  rotateX: number;
  rotateY: number;
  sheenX: number;
  sheenY: number;
  sheenAngle: number;
  sheenOpacity: number;
}

export interface NeighborSqueezeOffset {
  pushX: number;
  pushY: number;
  scale: number;
  intensity: number;
}

export interface ContinuousImpulseSample {
  /** Normalized progress of the impulse envelope in [0, 1] (0 at rest, 1 at peak). */
  envelope: number;
  /** Scale boost offset above the card's resting/hovered base scale. */
  boost: number;
  /** True once the full expand + fast-out-slow-in rebound arc has completed. */
  done: boolean;
}

const MAX_TILT_DEG = 9.5;
const HOVER_LIFT_PX = -4;
const HOVER_SCALE = 1.044;
const SELECTED_SCALE = 1.03;
const SELECTED_HOVER_SCALE = 1.06;

const ENTER_SPRING_STIFFNESS = 0.2;
const ENTER_SPRING_DAMPING = 0.6;
const PRESS_FOLLOW_FACTOR = 0.34;
const TILT_FOLLOW_FACTOR = 0.24;
const RETRACT_FOLLOW_FACTOR = 0.22;
const SETTLE_EPSILON = 0.002;

const PRESS_BOOST = -0.032;
const CLICK_PEAK_BOOST = 0.092;
const CLICK_EXPAND_MS = 115;
const CLICK_REBOUND_MS = 320;

const LAUNCH_PEAK_BOOST = 0.18;
const LAUNCH_EXPAND_MS = 230;
const LAUNCH_HOLD_MS = 260;

export const LAUNCH_PARTING_STRENGTH = 2.6;
export const LAUNCH_PARTING_REACH_SCALE = 2.8;
export const LAUNCH_PARTING_MAX_PUSH_PX = 76;
export const LAUNCH_PARTING_PUSH_SCALE = 0.22;
export const LAUNCH_PARTING_SHRINK_SCALE = 0.048;

export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-1, Math.min(1, value));
}

/**
 * Evaluates a continuous pop-and-rebound curve adapted to single-vs-double-click
 * cadence:
 * - Click (`mode: "click"`): brisk ease-out expand into a smooth rounded crest
 *   that keeps the card and neighbors parted through the double-click window,
 *   then glides home without any pause or kink.
 * - Launch (`mode: "launch"`): monotonic outward push with zero inward rebound
 *   so double-click continues parting surrounding cards seamlessly.
 */
export function sampleContinuousImpulse({
  elapsedMs,
  expandMs,
  reboundMs,
  startBoost,
  peakBoost,
  mode = "click"
}: {
  elapsedMs: number;
  expandMs: number;
  reboundMs: number;
  startBoost: number;
  peakBoost: number;
  mode?: "click" | "launch";
}): ContinuousImpulseSample {
  if (elapsedMs <= 0) {
    return { envelope: 0, boost: startBoost, done: false };
  }
  const safeExpand = Math.max(1, expandMs);
  const safeRebound = Math.max(1, reboundMs);
  if (elapsedMs < safeExpand) {
    const u = elapsedMs / safeExpand;
    const eased = 1 - Math.pow(1 - u, mode === "launch" ? 3 : 2.6);
    return {
      envelope: eased,
      boost: startBoost + (peakBoost - startBoost) * eased,
      done: false
    };
  }
  const tailElapsed = elapsedMs - safeExpand;
  if (mode === "launch") {
    if (tailElapsed >= safeRebound) {
      return { envelope: 1, boost: peakBoost, done: true };
    }
    return { envelope: 1, boost: peakBoost, done: false };
  }
  if (tailElapsed >= safeRebound) {
    return { envelope: 0, boost: 0, done: true };
  }
  const v = tailElapsed / safeRebound;
  const remaining = Math.pow(1 - Math.pow(v, 1.35), 2.4);
  return {
    envelope: remaining,
    boost: peakBoost * remaining,
    done: false
  };
}

/**
 * Computes holographic trading-card tilt angles and specular sheen placement
 * from normalized pointer coordinates `nx, ny` in [-1, 1] inside a card.
 */
export function computeCardTiltPose(
  nxRaw: number,
  nyRaw: number,
  aspectRatio = 1
): CardTiltPose {
  const nx = clampUnit(nxRaw);
  const ny = clampUnit(nyRaw);
  const safeAspect = Number.isFinite(aspectRatio) && aspectRatio > 0 ? aspectRatio : 1;
  const xDamp = safeAspect > 1.8 ? Math.max(0.58, 1.8 / safeAspect) : 1;
  const yDamp = safeAspect < 0.55 ? Math.max(0.58, safeAspect / 0.55) : 1;
  const rotateY = nx * MAX_TILT_DEG * xDamp || 0;
  const rotateX = -ny * MAX_TILT_DEG * yDamp || 0;
  const radial = Math.min(1, Math.hypot(nx, ny));
  const sheenX = 50 - nx * 44;
  const sheenY = 50 - ny * 44;
  const sheenAngle = 116 + nx * 26 - ny * 20;
  const sheenOpacity = 0.24 + radial * 0.3;
  return {
    nx,
    ny,
    rotateX,
    rotateY,
    sheenX,
    sheenY,
    sheenAngle,
    sheenOpacity
  };
}

/**
 * Computes outward push and subtle compression for a neighboring grid cell when
 * `source` expands on click or double-click. Pure geometry so it runs with zero
 * forced reflows from inline cell coordinates.
 */
export function computeNeighborSqueezeOffset(
  source: CardRect,
  neighbor: CardRect,
  strength: number,
  options?: {
    reachScale?: number;
    maxPushPx?: number;
    pushScale?: number;
    shrinkScale?: number;
  }
): NeighborSqueezeOffset {
  if (
    strength <= 0 ||
    source.width <= 0 ||
    source.height <= 0 ||
    neighbor.width <= 0 ||
    neighbor.height <= 0
  ) {
    return { pushX: 0, pushY: 0, scale: 1, intensity: 0 };
  }

  const sourceCx = source.left + source.width / 2;
  const sourceCy = source.top + source.height / 2;
  const neighborCx = neighbor.left + neighbor.width / 2;
  const neighborCy = neighbor.top + neighbor.height / 2;
  const dx = neighborCx - sourceCx;
  const dy = neighborCy - sourceCy;
  const centerDist = Math.hypot(dx, dy);
  if (centerDist < 1) {
    return { pushX: 0, pushY: 0, scale: 1, intensity: 0 };
  }

  const gapX = Math.max(0, Math.abs(dx) - (source.width + neighbor.width) / 2);
  const gapY = Math.max(0, Math.abs(dy) - (source.height + neighbor.height) / 2);
  const edgeDistance = Math.hypot(gapX, gapY);

  const reachScale = options?.reachScale ?? 1;
  const baseRadius = Math.max(125, Math.min(290, Math.max(source.width, source.height) * 1.22));
  const reachRadius = baseRadius * reachScale;
  if (edgeDistance >= reachRadius) {
    return { pushX: 0, pushY: 0, scale: 1, intensity: 0 };
  }

  const t = 1 - edgeDistance / reachRadius;
  const falloff = t * t * (3 - 2 * t);
  const intensity = Math.max(0, Math.min(2.6, falloff * strength));

  const maxPushCap = options?.maxPushPx ?? 16;
  const pushScale = options?.pushScale ?? 0.068;
  const minBasePush = pushScale > 0.12 ? 22 : 8;
  const baseExpansionPx = Math.min(
    maxPushCap,
    Math.max(minBasePush, Math.min(source.width, source.height) * pushScale)
  );
  const pushMagnitude = Math.min(maxPushCap * 1.35, baseExpansionPx * intensity);
  const invDist = 1 / centerDist;
  const pushX = dx * invDist * pushMagnitude;
  const pushY = dy * invDist * pushMagnitude;
  const shrinkFactor = options?.shrinkScale ?? 0.025;
  const scale = Math.max(0.86, 1 - shrinkFactor * intensity);

  return { pushX, pushY, scale, intensity };
}

export function readCellInlineRect(cell: HTMLElement): CardRect | null {
  const left = Number.parseFloat(cell.style.left);
  const top = Number.parseFloat(cell.style.top);
  const width = Number.parseFloat(cell.style.width);
  const height = Number.parseFloat(cell.style.height);
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return { left, top, width, height };
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

interface CoupledNeighbor {
  target: HTMLElement;
  startPushX: number;
  startPushY: number;
  startShrink: number;
  maxPushX: number;
  maxPushY: number;
  maxShrink: number;
}

interface ActiveImpulse {
  mode: "click" | "launch";
  startedAt: number;
  expandMs: number;
  reboundMs: number;
  startBoost: number;
  peakBoost: number;
  neighbors: CoupledNeighbor[];
}

interface CardMotionState {
  cell: HTMLElement;
  card: HTMLElement;
  surface: HTMLElement;
  rect: CardRect;
  aspectRatio: number;
  hovered: boolean;
  pressed: boolean;
  targetNx: number;
  targetNy: number;
  currentNx: number;
  currentNy: number;
  currentActive: number;
  activeVelocity: number;
  pressBoost: number;
  currentBoost: number;
  impulse: ActiveImpulse | null;
}

export interface ThumbnailCardMotionController {
  triggerClickImpulse: (cell: HTMLElement) => void;
  triggerLaunchImpulse: (cell: HTMLElement) => void;
  clearAll: () => void;
}

const NOOP_CONTROLLER: ThumbnailCardMotionController = {
  triggerClickImpulse: () => {},
  triggerLaunchImpulse: () => {},
  clearAll: () => {}
};

function resolveCardParts(
  target: EventTarget | null,
  grid: HTMLElement,
  options?: { allowOverlayButtons?: boolean }
): { cell: HTMLElement; card: HTMLElement; surface: HTMLElement } | null {
  if (!(target instanceof Element)) return null;
  if (target.closest("[data-inline-rename='true']")) {
    return null;
  }
  if (
    !options?.allowOverlayButtons &&
    target.closest(".subfolder-card-expand, .media-tile-locate-button, [data-card-overlay-button='true']")
  ) {
    return null;
  }
  const mediaTile = target.closest<HTMLElement>(".media-tile:not(.media-tile--list):not(.skeleton)");
  if (mediaTile && grid.contains(mediaTile)) {
    const cell = mediaTile.closest<HTMLElement>(".media-gridcell");
    const surface = mediaTile.querySelector<HTMLElement>(".media-tile-thumb-shell");
    if (cell && surface) {
      return { cell, card: mediaTile, surface };
    }
  }
  const subfolderCard = target.closest<HTMLElement>(".subfolder-card");
  if (subfolderCard && grid.contains(subfolderCard)) {
    const cell = subfolderCard.closest<HTMLElement>(".folder-gridcell");
    const surface = subfolderCard.querySelector<HTMLElement>(".subfolder-card-cover-stage");
    if (cell && surface) {
      return { cell, card: subfolderCard, surface };
    }
  }
  return null;
}

function resolveCardPartsFromCell(
  cell: HTMLElement
): { cell: HTMLElement; card: HTMLElement; surface: HTMLElement } | null {
  const mediaTile = cell.querySelector<HTMLElement>(".media-tile:not(.media-tile--list):not(.skeleton)");
  if (mediaTile) {
    const surface = mediaTile.querySelector<HTMLElement>(".media-tile-thumb-shell");
    if (surface) return { cell, card: mediaTile, surface };
  }
  const subfolderCard = cell.querySelector<HTMLElement>(".subfolder-card");
  if (subfolderCard) {
    const surface = subfolderCard.querySelector<HTMLElement>(".subfolder-card-cover-stage");
    if (surface) return { cell, card: subfolderCard, surface };
  }
  return null;
}

export function resolveSqueezeTarget(cell: HTMLElement): HTMLElement | null {
  if (cell.classList.contains("media-gridcell")) {
    return cell.querySelector<HTMLElement>(".media-gridcell-content");
  }
  if (cell.classList.contains("folder-gridcell")) {
    return (
      cell.querySelector<HTMLElement>(".subfolder-card-motion-body") ??
      cell.querySelector<HTMLElement>(".subfolder-card-main")
    );
  }
  return null;
}

function readLiveNeighborPush(target: HTMLElement): {
  pushX: number;
  pushY: number;
  shrink: number;
} {
  const pushX = Number.parseFloat(target.style.getPropertyValue("--card-push-x")) || 0;
  const pushY = Number.parseFloat(target.style.getPropertyValue("--card-push-y")) || 0;
  const scaleRaw = Number.parseFloat(target.style.getPropertyValue("--card-push-scale"));
  const scale = Number.isFinite(scaleRaw) && scaleRaw > 0.5 ? scaleRaw : 1;
  return { pushX, pushY, shrink: Math.max(0, 1 - scale) };
}

function collectCoupledNeighbors(
  grid: HTMLElement,
  sourceCell: HTMLElement,
  mode: "click" | "launch"
): CoupledNeighbor[] {
  const sourceRect = readCellInlineRect(sourceCell);
  if (!sourceRect) return [];
  const spacer = grid.querySelector<HTMLElement>(".virtual-grid-spacer");
  if (!spacer) return [];
  const isLaunch = mode === "launch";
  const strength = isLaunch ? LAUNCH_PARTING_STRENGTH : 1.08;
  const reachScale = isLaunch ? LAUNCH_PARTING_REACH_SCALE : 1.05;
  const maxPushPx = isLaunch ? LAUNCH_PARTING_MAX_PUSH_PX : 16;
  const pushScale = isLaunch ? LAUNCH_PARTING_PUSH_SCALE : 0.068;
  const shrinkScale = isLaunch ? LAUNCH_PARTING_SHRINK_SCALE : 0.025;
  const results: CoupledNeighbor[] = [];
  const cells = spacer.querySelectorAll<HTMLElement>(".media-gridcell, .folder-gridcell");
  for (const candidate of cells) {
    if (candidate === sourceCell) continue;
    const target = resolveSqueezeTarget(candidate);
    if (!target) continue;
    const neighborRect = readCellInlineRect(candidate);
    if (!neighborRect) continue;
    const offset = computeNeighborSqueezeOffset(sourceRect, neighborRect, strength, {
      reachScale,
      maxPushPx,
      pushScale,
      shrinkScale
    });
    if (offset.intensity > 0.01) {
      const live = isLaunch ? readLiveNeighborPush(target) : { pushX: 0, pushY: 0, shrink: 0 };
      const targetPushX =
        Math.abs(offset.pushX) >= Math.abs(live.pushX) || Math.sign(offset.pushX) !== Math.sign(live.pushX)
          ? offset.pushX
          : live.pushX;
      const targetPushY =
        Math.abs(offset.pushY) >= Math.abs(live.pushY) || Math.sign(offset.pushY) !== Math.sign(live.pushY)
          ? offset.pushY
          : live.pushY;
      results.push({
        target,
        startPushX: live.pushX,
        startPushY: live.pushY,
        startShrink: live.shrink,
        maxPushX: targetPushX,
        maxPushY: targetPushY,
        maxShrink: Math.max(live.shrink, 1 - offset.scale)
      });
    }
  }
  return results;
}

function applyNeighborsEnvelope(
  neighbors: CoupledNeighbor[],
  envelope: number,
  mode: "click" | "launch"
) {
  if (mode === "click" && envelope <= 0.002) {
    clearNeighborsStyles(neighbors);
    return;
  }
  for (const item of neighbors) {
    if (!item.target.isConnected) continue;
    const pushX =
      mode === "launch"
        ? item.startPushX + (item.maxPushX - item.startPushX) * envelope
        : item.maxPushX * envelope;
    const pushY =
      mode === "launch"
        ? item.startPushY + (item.maxPushY - item.startPushY) * envelope
        : item.maxPushY * envelope;
    const shrink =
      mode === "launch"
        ? item.startShrink + (item.maxShrink - item.startShrink) * envelope
        : item.maxShrink * envelope;
    const scale = 1 - shrink;
    item.target.style.setProperty("--card-push-x", `${pushX.toFixed(2)}px`);
    item.target.style.setProperty("--card-push-y", `${pushY.toFixed(2)}px`);
    item.target.style.setProperty("--card-push-scale", scale.toFixed(4));
    item.target.dataset.cardSqueezed = "true";
  }
}

function clearNeighborsStyles(neighbors: CoupledNeighbor[]) {
  for (const item of neighbors) {
    item.target.style.removeProperty("--card-push-x");
    item.target.style.removeProperty("--card-push-y");
    item.target.style.removeProperty("--card-push-scale");
    delete item.target.dataset.cardSqueezed;
  }
}

function applyMotionStyles(state: CardMotionState) {
  const active = Math.max(0, state.currentActive);
  const clampedActive = Math.min(1, active);
  const pose = computeCardTiltPose(
    state.currentNx * clampedActive,
    state.currentNy * clampedActive,
    state.aspectRatio
  );
  const selected = state.card.classList.contains("selected");
  const baseScale = selected ? SELECTED_SCALE : 1;
  const targetHoverScale = selected ? SELECTED_HOVER_SCALE : HOVER_SCALE;
  const scale = Math.max(
    0.92,
    baseScale + (targetHoverScale - baseScale) * active + state.currentBoost
  );
  const boostLift = state.currentBoost > 0 ? -state.currentBoost * 26 : 0;
  const liftY = HOVER_LIFT_PX * active + boostLift;
  const sheenBoost = state.currentBoost > 0 ? Math.min(0.26, state.currentBoost * 1.9) : 0;
  const sheenOpacity = Math.min(0.74, pose.sheenOpacity * clampedActive + sheenBoost);

  state.card.style.setProperty("--card-tilt-x", `${pose.rotateX.toFixed(2)}deg`);
  state.card.style.setProperty("--card-tilt-y", `${pose.rotateY.toFixed(2)}deg`);
  state.card.style.setProperty("--card-hover-lift", `${liftY.toFixed(2)}px`);
  state.card.style.setProperty("--card-hover-scale", scale.toFixed(4));
  state.card.style.setProperty("--card-nx", (state.currentNx * clampedActive).toFixed(3));
  state.card.style.setProperty("--card-ny", (state.currentNy * clampedActive).toFixed(3));
  state.card.style.setProperty("--card-sheen-x", `${pose.sheenX.toFixed(1)}%`);
  state.card.style.setProperty("--card-sheen-y", `${pose.sheenY.toFixed(1)}%`);
  state.card.style.setProperty("--card-sheen-angle", `${pose.sheenAngle.toFixed(1)}deg`);
  state.card.style.setProperty("--card-sheen-opacity", sheenOpacity.toFixed(3));
}

function clearMotionStyles(state: CardMotionState) {
  if (state.impulse) {
    clearNeighborsStyles(state.impulse.neighbors);
    state.impulse = null;
  }
  const { card, cell } = state;
  card.style.removeProperty("--card-tilt-x");
  card.style.removeProperty("--card-tilt-y");
  card.style.removeProperty("--card-hover-lift");
  card.style.removeProperty("--card-hover-scale");
  card.style.removeProperty("--card-nx");
  card.style.removeProperty("--card-ny");
  card.style.removeProperty("--card-sheen-x");
  card.style.removeProperty("--card-sheen-y");
  card.style.removeProperty("--card-sheen-angle");
  card.style.removeProperty("--card-sheen-opacity");
  delete cell.dataset.cardHover;
  delete cell.dataset.cardImpulse;
  delete cell.dataset.cardLaunch;
  delete card.dataset.cardHover;
  delete card.dataset.cardImpulse;
  delete card.dataset.cardLaunch;
  delete card.dataset.cardMotion;
  delete card.dataset.cardPressed;
}

export function useThumbnailCardMotion(
  gridRef: RefObject<HTMLElement | null>,
  options: {
    disabled?: boolean;
    layoutMode: string;
  }
): RefObject<ThumbnailCardMotionController> {
  const controllerRef = useRef<ThumbnailCardMotionController>(NOOP_CONTROLLER);

  useEffect(() => {
    const grid = gridRef.current;
    if (!grid || options.disabled || options.layoutMode === "list") {
      controllerRef.current = NOOP_CONTROLLER;
      return undefined;
    }

    const activeCards = new Map<HTMLElement, CardMotionState>();
    let hoveredCard: HTMLElement | null = null;
    let rafId = 0;
    let lastFrameTime = 0;

    const getOrCreateState = (parts: {
      cell: HTMLElement;
      card: HTMLElement;
      surface: HTMLElement;
    }): CardMotionState | null => {
      const existing = activeCards.get(parts.card);
      if (existing) {
        existing.cell = parts.cell;
        existing.surface = parts.surface;
        return existing;
      }
      const domRect = parts.surface.getBoundingClientRect();
      if (domRect.width < 12 || domRect.height < 12) return null;
      const rect: CardRect = {
        left: domRect.left,
        top: domRect.top,
        width: domRect.width,
        height: domRect.height
      };
      const state: CardMotionState = {
        cell: parts.cell,
        card: parts.card,
        surface: parts.surface,
        rect,
        aspectRatio: rect.width / rect.height,
        hovered: false,
        pressed: false,
        targetNx: 0,
        targetNy: 0,
        currentNx: 0,
        currentNy: 0,
        currentActive: 0,
        activeVelocity: 0,
        pressBoost: 0,
        currentBoost: 0,
        impulse: null
      };
      activeCards.set(parts.card, state);
      parts.card.dataset.cardMotion = "true";
      return state;
    };

    const stepMotion = (now: number) => {
      rafId = 0;
      const dtMs = lastFrameTime > 0 ? Math.min(32, Math.max(4, now - lastFrameTime)) : 16.6667;
      lastFrameTime = now;
      const dt = dtMs / 16.6667;

      const tiltFactor = 1 - Math.pow(1 - TILT_FOLLOW_FACTOR, dt);
      const retractFactor = 1 - Math.pow(1 - RETRACT_FOLLOW_FACTOR, dt);
      const pressFactor = 1 - Math.pow(1 - PRESS_FOLLOW_FACTOR, dt);
      const enterDamp = Math.pow(ENTER_SPRING_DAMPING, dt);

      let needsNextFrame = false;

      for (const [card, state] of Array.from(activeCards.entries())) {
        if (
          !card.isConnected ||
          grid.dataset.scrolling === "true" ||
          card.querySelector("[data-inline-rename='true']") !== null
        ) {
          clearMotionStyles(state);
          activeCards.delete(card);
          if (hoveredCard === card) hoveredCard = null;
          continue;
        }

        if (state.hovered) {
          const activeForce = (1 - state.currentActive) * ENTER_SPRING_STIFFNESS * dt;
          state.activeVelocity = (state.activeVelocity + activeForce) * enterDamp;
          state.currentActive += state.activeVelocity * dt;
          state.currentNx += (state.targetNx - state.currentNx) * tiltFactor;
          state.currentNy += (state.targetNy - state.currentNy) * tiltFactor;
        } else {
          state.activeVelocity = 0;
          state.currentActive += (0 - state.currentActive) * retractFactor;
          state.currentNx += (0 - state.currentNx) * retractFactor;
          state.currentNy += (0 - state.currentNy) * retractFactor;
        }

        let boostSettled = true;
        if (state.impulse) {
          const sample = sampleContinuousImpulse({
            elapsedMs: now - state.impulse.startedAt,
            expandMs: state.impulse.expandMs,
            reboundMs: state.impulse.reboundMs,
            startBoost: state.impulse.startBoost,
            peakBoost: state.impulse.peakBoost,
            mode: state.impulse.mode
          });
          state.currentBoost = sample.boost;
          applyNeighborsEnvelope(state.impulse.neighbors, sample.envelope, state.impulse.mode);
          if (sample.done) {
            clearNeighborsStyles(state.impulse.neighbors);
            delete state.cell.dataset.cardImpulse;
            delete state.card.dataset.cardImpulse;
            delete state.cell.dataset.cardLaunch;
            delete state.card.dataset.cardLaunch;
            state.impulse = null;
            state.pressBoost = state.pressed ? PRESS_BOOST : 0;
            state.currentBoost = state.pressBoost;
            boostSettled = !state.pressed;
          } else {
            boostSettled = false;
          }
        } else {
          const targetPress = state.pressed ? PRESS_BOOST : 0;
          state.pressBoost += (targetPress - state.pressBoost) * pressFactor;
          if (Math.abs(targetPress - state.pressBoost) < SETTLE_EPSILON) {
            state.pressBoost = targetPress;
          } else {
            boostSettled = false;
          }
          state.currentBoost = state.pressBoost;
        }

        const targetActive = state.hovered ? 1 : 0;
        const activeSettled =
          Math.abs(targetActive - state.currentActive) < SETTLE_EPSILON &&
          Math.abs(state.activeVelocity) < SETTLE_EPSILON;
        const tiltSettled =
          Math.abs(state.targetNx - state.currentNx) < SETTLE_EPSILON &&
          Math.abs(state.targetNy - state.currentNy) < SETTLE_EPSILON;

        if (activeSettled) {
          state.currentActive = targetActive;
          state.activeVelocity = 0;
        }
        if (tiltSettled) {
          state.currentNx = state.targetNx;
          state.currentNy = state.targetNy;
        }

        const canRelease =
          !state.hovered &&
          !state.pressed &&
          state.impulse === null &&
          activeSettled &&
          tiltSettled &&
          boostSettled;

        if (canRelease) {
          clearMotionStyles(state);
          activeCards.delete(card);
        } else {
          applyMotionStyles(state);
          if (!(activeSettled && tiltSettled && boostSettled)) {
            needsNextFrame = true;
          }
        }
      }

      grid.dispatchEvent(new Event("mangoo:card-motion", { bubbles: true }));
      if (needsNextFrame) {
        rafId = window.requestAnimationFrame(stepMotion);
      } else {
        lastFrameTime = 0;
      }
    };

    const ensureLoop = () => {
      if (!rafId) {
        lastFrameTime = performance.now();
        rafId = window.requestAnimationFrame(stepMotion);
      }
    };

    const releaseHovered = () => {
      if (!hoveredCard) return;
      const state = activeCards.get(hoveredCard);
      hoveredCard = null;
      if (!state) return;
      state.hovered = false;
      state.targetNx = 0;
      state.targetNy = 0;
      delete state.cell.dataset.cardHover;
      delete state.card.dataset.cardHover;
      ensureLoop();
    };

    const triggerImpulse = (cell: HTMLElement, mode: "click" | "launch") => {
      if (prefersReducedMotion() || grid.dataset.scrolling === "true") {
        return;
      }
      const parts = resolveCardPartsFromCell(cell);
      if (!parts || parts.card.querySelector("[data-inline-rename='true']")) {
        return;
      }
      const state = getOrCreateState(parts);
      if (!state) return;

      const isLaunch = mode === "launch";
      // Clear any previous impulse on another card so neighbor push sets never conflict.
      for (const other of activeCards.values()) {
        if (other !== state && other.impulse) {
          clearNeighborsStyles(other.impulse.neighbors);
          delete other.cell.dataset.cardImpulse;
          delete other.card.dataset.cardImpulse;
          delete other.cell.dataset.cardLaunch;
          delete other.card.dataset.cardLaunch;
          other.impulse = null;
          other.currentBoost = other.pressed ? other.pressBoost : 0;
        }
      }
      const previousNeighbors = state.impulse?.neighbors ?? null;
      const neighbors = collectCoupledNeighbors(grid, cell, mode);
      if (previousNeighbors) {
        if (isLaunch) {
          const nextTargets = new Set(neighbors.map((entry) => entry.target));
          clearNeighborsStyles(previousNeighbors.filter((entry) => !nextTargets.has(entry.target)));
        } else {
          clearNeighborsStyles(previousNeighbors);
        }
      }

      state.pressed = false;
      delete parts.card.dataset.cardPressed;
      parts.cell.dataset.cardImpulse = "true";
      parts.card.dataset.cardImpulse = "true";
      if (isLaunch) {
        parts.cell.dataset.cardLaunch = "true";
        parts.card.dataset.cardLaunch = "true";
      } else {
        delete parts.cell.dataset.cardLaunch;
        delete parts.card.dataset.cardLaunch;
      }

      state.impulse = {
        mode,
        startedAt: performance.now(),
        expandMs: isLaunch ? LAUNCH_EXPAND_MS : CLICK_EXPAND_MS,
        reboundMs: isLaunch ? LAUNCH_HOLD_MS : CLICK_REBOUND_MS,
        startBoost: isLaunch ? Math.max(0, state.currentBoost) : state.currentBoost,
        peakBoost: isLaunch ? LAUNCH_PEAK_BOOST : CLICK_PEAK_BOOST,
        neighbors
      };

      ensureLoop();
    };

    const clearAll = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      lastFrameTime = 0;
      hoveredCard = null;
      for (const state of activeCards.values()) {
        clearMotionStyles(state);
      }
      activeCards.clear();
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (
        event.pointerType === "touch" ||
        grid.dataset.scrolling === "true" ||
        prefersReducedMotion()
      ) {
        if (hoveredCard) releaseHovered();
        return;
      }

      if (event.buttons !== 0) {
        if (
          hoveredCard &&
          (!(event.target instanceof Node) || !hoveredCard.contains(event.target))
        ) {
          releaseHovered();
        }
        return;
      }

      const parts = resolveCardParts(event.target, grid, { allowOverlayButtons: true });
      if (!parts) {
        if (hoveredCard) releaseHovered();
        return;
      }

      if (hoveredCard !== parts.card) {
        if (hoveredCard) releaseHovered();
        const state = getOrCreateState(parts);
        if (!state) return;
        const domRect = parts.surface.getBoundingClientRect();
        if (domRect.width >= 12 && domRect.height >= 12) {
          state.rect = {
            left: domRect.left,
            top: domRect.top,
            width: domRect.width,
            height: domRect.height
          };
          state.aspectRatio = domRect.width / domRect.height;
        }
        state.hovered = true;
        hoveredCard = parts.card;
        parts.cell.dataset.cardHover = "true";
        parts.card.dataset.cardHover = "true";
      }

      const state = activeCards.get(parts.card);
      if (!state) return;

      const { rect } = state;
      if (
        event.clientX < rect.left - 24 ||
        event.clientX > rect.left + rect.width + 24 ||
        event.clientY < rect.top - 24 ||
        event.clientY > rect.top + rect.height + 24
      ) {
        const refreshed = parts.surface.getBoundingClientRect();
        if (refreshed.width >= 12 && refreshed.height >= 12) {
          state.rect = {
            left: refreshed.left,
            top: refreshed.top,
            width: refreshed.width,
            height: refreshed.height
          };
          state.aspectRatio = refreshed.width / refreshed.height;
        }
      }

      state.targetNx = clampUnit(((event.clientX - state.rect.left) / state.rect.width) * 2 - 1);
      state.targetNy = clampUnit(((event.clientY - state.rect.top) / state.rect.height) * 2 - 1);
      ensureLoop();
    };

    const handlePointerLeave = () => {
      releaseHovered();
    };

    const handlePointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || prefersReducedMotion() || grid.dataset.scrolling === "true") {
        return;
      }
      const parts = resolveCardParts(event.target, grid);
      if (!parts) return;
      const state = getOrCreateState(parts);
      if (!state) return;
      if (event.detail >= 2 && state.impulse) {
        return;
      }
      state.pressed = true;
      parts.card.dataset.cardPressed = "true";
      if (!state.impulse) {
        ensureLoop();
      }
      const clearPress = () => {
        state.pressed = false;
        delete parts.card.dataset.cardPressed;
        if (!state.impulse) {
          ensureLoop();
        }
      };
      window.addEventListener("pointerup", clearPress, { once: true });
      window.addEventListener("pointercancel", clearPress, { once: true });
      window.addEventListener("dragstart", clearPress, { once: true });
    };

    const handleClick = (event: MouseEvent) => {
      if (event.button !== 0 || event.detail >= 2) return;
      const parts = resolveCardParts(event.target, grid);
      if (!parts) return;
      triggerImpulse(parts.cell, "click");
    };

    const handleDoubleClick = (event: MouseEvent) => {
      if (event.button !== 0) return;
      const parts = resolveCardParts(event.target, grid);
      if (!parts) return;
      triggerImpulse(parts.cell, "launch");
    };

    const handleScroll = () => {
      if (activeCards.size > 0) {
        clearAll();
      }
    };

    const handleDragStart = () => {
      clearAll();
    };

    controllerRef.current = {
      triggerClickImpulse: (cell) => triggerImpulse(cell, "click"),
      triggerLaunchImpulse: (cell) => triggerImpulse(cell, "launch"),
      clearAll
    };

    grid.addEventListener("pointermove", handlePointerMove, { passive: true });
    grid.addEventListener("pointerleave", handlePointerLeave, { passive: true });
    grid.addEventListener("pointerdown", handlePointerDown, { passive: true });
    grid.addEventListener("click", handleClick);
    grid.addEventListener("dblclick", handleDoubleClick);
    grid.addEventListener("scroll", handleScroll, { passive: true });
    grid.addEventListener("dragstart", handleDragStart, { passive: true });

    return () => {
      grid.removeEventListener("pointermove", handlePointerMove);
      grid.removeEventListener("pointerleave", handlePointerLeave);
      grid.removeEventListener("pointerdown", handlePointerDown);
      grid.removeEventListener("click", handleClick);
      grid.removeEventListener("dblclick", handleDoubleClick);
      grid.removeEventListener("scroll", handleScroll);
      grid.removeEventListener("dragstart", handleDragStart);
      clearAll();
    };
  }, [gridRef, options.disabled, options.layoutMode]);

  return controllerRef;
}
