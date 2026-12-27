import { useEffect, type RefObject } from "react";
import { DampedMotionAxis, normalizeWheelDelta } from "../core/dampedMotion";
import { prefersReducedMotion } from "../core/motion";

type DampedScrollState = {
  element: HTMLElement;
  frame: number;
  lastFrameTime: number;
  scrollX: number;
  scrollY: number;
  x: DampedMotionAxis;
  y: DampedMotionAxis;
};

interface ResolvedWheelTarget {
  element: HTMLElement;
  allowsX: boolean;
  allowsY: boolean;
}

interface WheelTargetCacheEntry {
  start: Element;
  resolved: ResolvedWheelTarget;
  timestamp: number;
}

interface RootBindingEntry {
  count: number;
  detach: () => void;
}

export interface DampedScrollOptions {
  instant?: boolean;
}

const SCROLL_DURATION_MS = 195;
const LINE_HEIGHT_PX = 18;
const EXTERNAL_SCROLL_DRIFT_PX = 4;
const WHEEL_TARGET_CACHE_TTL_MS = 140;
const TRACKPAD_MICRO_DELTA_PX = 36;

const scrollStates = new WeakMap<HTMLElement, DampedScrollState>();
const activeScrollStates = new Set<DampedScrollState>();
const rootBindings = new WeakMap<HTMLElement, RootBindingEntry>();
const programmaticScrollListeners = new WeakMap<HTMLElement, Set<() => void>>();

export function subscribeProgrammaticScroll(
  element: HTMLElement,
  listener: () => void
): () => void {
  let listeners = programmaticScrollListeners.get(element);
  if (!listeners) {
    listeners = new Set();
    programmaticScrollListeners.set(element, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = programmaticScrollListeners.get(element);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      programmaticScrollListeners.delete(element);
    }
  };
}

export function notifyProgrammaticScroll(element: HTMLElement): void {
  const listeners = programmaticScrollListeners.get(element);
  if (!listeners || listeners.size === 0) return;
  for (const listener of listeners) {
    listener();
  }
}

export function useDampedWheelScroll(rootRef?: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const root = rootRef ? rootRef.current : document.documentElement;
    if (!root) return undefined;

    const existing = rootBindings.get(root);
    if (existing) {
      existing.count += 1;
      return () => {
        existing.count -= 1;
        if (existing.count <= 0) {
          existing.detach();
          rootBindings.delete(root);
        }
      };
    }

    const detach = attachDampedWheelRoot(root);
    const entry: RootBindingEntry = { count: 1, detach };
    rootBindings.set(root, entry);

    return () => {
      entry.count -= 1;
      if (entry.count <= 0) {
        entry.detach();
        rootBindings.delete(root);
      }
    };
  }, [rootRef]);
}

export function stopDampedScroll(container: HTMLElement): void {
  const state = scrollStates.get(container);
  if (!state) return;
  if (state.frame) {
    window.cancelAnimationFrame(state.frame);
    state.frame = 0;
  }
  state.lastFrameTime = 0;
  state.x.stop();
  state.y.stop();
  state.scrollX = container.scrollLeft;
  state.scrollY = container.scrollTop;
  activeScrollStates.delete(state);
}

export function nudgeDampedScroll(
  container: HTMLElement,
  deltaX: number,
  deltaY: number,
  options?: DampedScrollOptions
): boolean {
  if (!container.isConnected) {
    return false;
  }
  const style = window.getComputedStyle(container);
  const allowsX = /auto|scroll|overlay/i.test(style.overflowX || style.overflow);
  const allowsY = /auto|scroll|overlay/i.test(style.overflowY || style.overflow);
  const canX = canScrollAxisWithAllowance(container, "x", deltaX, allowsX);
  const canY = canScrollAxisWithAllowance(container, "y", deltaY, allowsY);
  if (!canX && !canY) {
    return false;
  }

  applyDampedScrollDelta(container, canX ? deltaX : 0, canY ? deltaY : 0, options?.instant ?? false);
  return true;
}

function attachDampedWheelRoot(root: HTMLElement): () => void {
  let cachedTarget: WheelTargetCacheEntry | null = null;

  function clearWheelTargetCache() {
    cachedTarget = null;
  }

  function handlePointerOrTouchStart(event: Event) {
    cachedTarget = null;
    if (!(event.target instanceof Element)) return;
    stopDampedScrollForAncestors(event.target, root);
  }

  function resolveWheelTarget(
    start: Element,
    deltaX: number,
    deltaY: number,
    now: number
  ): ResolvedWheelTarget | null {
    if (
      cachedTarget &&
      cachedTarget.start === start &&
      now - cachedTarget.timestamp <= WHEEL_TARGET_CACHE_TTL_MS &&
      cachedTarget.resolved.element.isConnected &&
      (canScrollAxisWithAllowance(
        cachedTarget.resolved.element,
        "y",
        deltaY,
        cachedTarget.resolved.allowsY
      ) ||
        canScrollAxisWithAllowance(
          cachedTarget.resolved.element,
          "x",
          deltaX,
          cachedTarget.resolved.allowsX
        ))
    ) {
      cachedTarget.timestamp = now;
      return cachedTarget.resolved;
    }

    const resolved = findScrollableWheelTarget(start, root, deltaX, deltaY);
    if (resolved) {
      cachedTarget = { start, resolved, timestamp: now };
    } else {
      cachedTarget = null;
    }
    return resolved;
  }

  function onWheel(event: WheelEvent) {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey) {
      return;
    }
    const start = event.target instanceof Element ? event.target : null;
    if (!start || shouldUseNativeWheel(start)) {
      return;
    }

    let deltaX = normalizeWheelDelta(
      event.deltaX,
      event.deltaMode,
      LINE_HEIGHT_PX,
      root.clientWidth || window.innerWidth
    );
    let deltaY = normalizeWheelDelta(
      event.deltaY,
      event.deltaMode,
      LINE_HEIGHT_PX,
      root.clientHeight || window.innerHeight
    );
    if (deltaX === 0 && deltaY === 0) {
      return;
    }

    if (event.shiftKey && deltaX === 0 && deltaY !== 0) {
      const horizontalResolved = findScrollableWheelTarget(start, root, deltaY, 0);
      if (horizontalResolved) {
        deltaX = deltaY;
        deltaY = 0;
      }
    }

    const now = performance.now();
    const resolved = resolveWheelTarget(start, deltaX, deltaY, now);
    if (!resolved) {
      return;
    }
    const target = resolved.element;
    const canX = canScrollAxisWithAllowance(target, "x", deltaX, resolved.allowsX);
    const canY = canScrollAxisWithAllowance(target, "y", deltaY, resolved.allowsY);
    if (!canX && !canY) {
      return;
    }

    event.preventDefault();
    const state = scrollStates.get(target);
    const isTrackpadMicroDelta =
      event.deltaMode === WheelEvent.DOM_DELTA_PIXEL &&
      Math.abs(deltaX) < TRACKPAD_MICRO_DELTA_PX &&
      Math.abs(deltaY) < TRACKPAD_MICRO_DELTA_PX &&
      !(state && state.frame);

    applyDampedScrollDelta(
      target,
      canX ? deltaX : 0,
      canY ? deltaY : 0,
      isTrackpadMicroDelta
    );
  }

  root.addEventListener("wheel", onWheel, { capture: true, passive: false });
  root.addEventListener("pointerdown", handlePointerOrTouchStart, { capture: true, passive: true });
  root.addEventListener("touchstart", handlePointerOrTouchStart, { capture: true, passive: true });
  window.addEventListener("resize", clearWheelTargetCache, { passive: true });

  return () => {
    root.removeEventListener("wheel", onWheel, { capture: true });
    root.removeEventListener("pointerdown", handlePointerOrTouchStart, { capture: true });
    root.removeEventListener("touchstart", handlePointerOrTouchStart, { capture: true });
    window.removeEventListener("resize", clearWheelTargetCache);
    activeScrollStates.forEach((state) => {
      if (root.contains(state.element) || state.element === root) {
        stopDampedScroll(state.element);
      }
    });
  };
}

function applyDampedScrollDelta(
  target: HTMLElement,
  deltaX: number,
  deltaY: number,
  instant: boolean
): void {
  const state = stateForElement(target);
  if (instant || prefersReducedMotion()) {
    let mutated = false;
    if (deltaX !== 0) {
      state.x.stop();
      const maxScrollX = Math.max(0, target.scrollWidth - target.clientWidth);
      const nextLeft = clampScrollPosition(target.scrollLeft + deltaX, maxScrollX);
      state.scrollX = nextLeft;
      target.scrollLeft = nextLeft;
      mutated = true;
    }
    if (deltaY !== 0) {
      state.y.stop();
      const maxScrollY = Math.max(0, target.scrollHeight - target.clientHeight);
      const nextTop = clampScrollPosition(target.scrollTop + deltaY, maxScrollY);
      state.scrollY = nextTop;
      target.scrollTop = nextTop;
      mutated = true;
    }
    if (mutated) {
      notifyProgrammaticScroll(target);
    }
    if (!state.x.active && !state.y.active && state.frame) {
      window.cancelAnimationFrame(state.frame);
      state.frame = 0;
      state.lastFrameTime = 0;
      activeScrollStates.delete(state);
    }
    return;
  }

  if (!state.frame) {
    state.scrollX = target.scrollLeft;
    state.scrollY = target.scrollTop;
  }
  if (deltaX !== 0) {
    state.x.push(deltaX);
  }
  if (deltaY !== 0) {
    state.y.push(deltaY);
  }
  if (!state.frame && (state.x.active || state.y.active)) {
    activeScrollStates.add(state);
    state.lastFrameTime = 0;
    state.frame = window.requestAnimationFrame((frameTime) => stepScroll(target, state, frameTime));
  }
}

function stepScroll(element: HTMLElement, state: DampedScrollState, frameTime: number): void {
  state.frame = 0;
  if (!element.isConnected) {
    state.x.stop();
    state.y.stop();
    state.lastFrameTime = 0;
    activeScrollStates.delete(state);
    return;
  }

  const elapsedMs = state.lastFrameTime > 0 ? frameTime - state.lastFrameTime : undefined;
  state.lastFrameTime = frameTime;
  const xStep = state.x.step(elapsedMs);
  const yStep = state.y.step(elapsedMs);

  const currentX = xStep !== 0 ? element.scrollLeft : 0;
  const maxScrollX = xStep !== 0 ? Math.max(0, element.scrollWidth - element.clientWidth) : 0;
  const currentY = yStep !== 0 ? element.scrollTop : 0;
  const maxScrollY = yStep !== 0 ? Math.max(0, element.scrollHeight - element.clientHeight) : 0;

  let mutated = false;
  if (xStep !== 0) {
    if (Math.abs(currentX - state.scrollX) > EXTERNAL_SCROLL_DRIFT_PX) {
      state.scrollX = currentX;
      state.x.stop();
    } else {
      const nextX = clampScrollPosition(state.scrollX + xStep, maxScrollX);
      state.scrollX = nextX;
      element.scrollLeft = nextX;
      mutated = true;
      if ((xStep < 0 && nextX <= 0) || (xStep > 0 && nextX >= maxScrollX)) {
        state.x.stop();
      }
    }
  }

  if (yStep !== 0) {
    if (Math.abs(currentY - state.scrollY) > EXTERNAL_SCROLL_DRIFT_PX) {
      state.scrollY = currentY;
      state.y.stop();
    } else {
      const nextY = clampScrollPosition(state.scrollY + yStep, maxScrollY);
      state.scrollY = nextY;
      element.scrollTop = nextY;
      mutated = true;
      if ((yStep < 0 && nextY <= 0) || (yStep > 0 && nextY >= maxScrollY)) {
        state.y.stop();
      }
    }
  }

  if (mutated) {
    notifyProgrammaticScroll(element);
  }

  if (state.x.active || state.y.active) {
    state.frame = window.requestAnimationFrame((nextFrameTime) =>
      stepScroll(element, state, nextFrameTime)
    );
  } else {
    state.lastFrameTime = 0;
    activeScrollStates.delete(state);
  }
}

function stopDampedScrollForAncestors(start: Element, root: HTMLElement): void {
  let current: Element | null = start;
  while (current && (root.contains(current) || current === root)) {
    if (current instanceof HTMLElement && scrollStates.has(current)) {
      stopDampedScroll(current);
    }
    if (current === root) {
      break;
    }
    current = current.parentElement;
  }
}

function stateForElement(element: HTMLElement): DampedScrollState {
  const existing = scrollStates.get(element);
  if (existing) {
    return existing;
  }
  const state: DampedScrollState = {
    element,
    frame: 0,
    lastFrameTime: 0,
    scrollX: element.scrollLeft,
    scrollY: element.scrollTop,
    x: new DampedMotionAxis({
      acceleration: 0.36,
      accelerationDelta: 460,
      durationMs: SCROLL_DURATION_MS
    }),
    y: new DampedMotionAxis({
      acceleration: 0.36,
      accelerationDelta: 460,
      durationMs: SCROLL_DURATION_MS
    })
  };
  scrollStates.set(element, state);
  return state;
}

function findScrollableWheelTarget(
  start: Element,
  root: HTMLElement,
  deltaX: number,
  deltaY: number
): ResolvedWheelTarget | null {
  let current: Element | null = start;
  while (current && (root.contains(current) || current === root)) {
    if (current instanceof HTMLElement) {
      const canPotentiallyY =
        deltaY !== 0 &&
        current.scrollHeight > current.clientHeight &&
        (deltaY > 0
          ? current.scrollTop < current.scrollHeight - current.clientHeight
          : current.scrollTop > 0);
      const canPotentiallyX =
        deltaX !== 0 &&
        current.scrollWidth > current.clientWidth &&
        (deltaX > 0
          ? current.scrollLeft < current.scrollWidth - current.clientWidth
          : current.scrollLeft > 0);
      if (canPotentiallyY || canPotentiallyX) {
        const style = window.getComputedStyle(current);
        const allowsX = /auto|scroll|overlay/i.test(style.overflowX || style.overflow);
        const allowsY = /auto|scroll|overlay/i.test(style.overflowY || style.overflow);
        if ((canPotentiallyY && allowsY) || (canPotentiallyX && allowsX)) {
          return { element: current, allowsX, allowsY };
        }
      }
    }
    if (current === root) {
      break;
    }
    current = current.parentElement;
  }
  return null;
}

function canScrollAxisWithAllowance(
  element: HTMLElement,
  axis: "x" | "y",
  delta: number,
  allowsOverflow: boolean
): boolean {
  if (delta === 0 || !allowsOverflow) {
    return false;
  }
  const scrollPosition = axis === "x" ? element.scrollLeft : element.scrollTop;
  const scrollSize = axis === "x" ? element.scrollWidth : element.scrollHeight;
  const clientSize = axis === "x" ? element.clientWidth : element.clientHeight;
  const maxScroll = Math.max(0, scrollSize - clientSize);
  if (maxScroll <= 0) {
    return false;
  }
  return delta > 0 ? scrollPosition < maxScroll : scrollPosition > 0;
}

function shouldUseNativeWheel(target: Element): boolean {
  return Boolean(
    target.closest(
      [
        "input",
        "textarea",
        "select",
        "[contenteditable='true']",
        "[data-damped-wheel='off']"
      ].join(",")
    )
  );
}

function clampScrollPosition(value: number, maxScroll: number): number {
  return Math.max(0, Math.min(value, maxScroll));
}
