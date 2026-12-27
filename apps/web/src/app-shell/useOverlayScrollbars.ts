import { useEffect } from "react";
import { normalizeWheelDelta } from "../core/dampedMotion";
import { registerOverlayScrollbarOwner, resolveOverlayScrollbarOwner } from "../design/overlays/overlayScrollbarOwner";
import {
  notifyProgrammaticScroll,
  nudgeDampedScroll,
  stopDampedScroll
} from "./useDampedWheelScroll";

type ScrollAxis = "vertical" | "horizontal";

interface ScrollbarElements {
  rail: HTMLDivElement;
  thumb: HTMLDivElement;
}

interface DragState {
  axis: ScrollAxis;
  pointerStart: number;
  scrollStart: number;
  scrollRange: number;
  thumbTravel: number;
}

interface CachedOverlayMetrics {
  element: HTMLElement;
  visible: boolean;
  rect: DOMRect;
  inlineInset: number;
  clientWidth: number;
  clientHeight: number;
  scrollWidth: number;
  scrollHeight: number;
  canScrollVertical: boolean;
  canScrollHorizontal: boolean;
  thumbHeight: number;
  thumbWidth: number;
  thumbTravelVertical: number;
  thumbTravelHorizontal: number;
  scrollRangeVertical: number;
  scrollRangeHorizontal: number;
}

const SCROLLBAR_RAIL_SIZE_PX = 10;
const SCROLLBAR_MIN_THUMB_PX = 32;
const SCROLLBAR_SCROLL_IDLE_MS = 180;

export function useOverlayScrollbars(primaryViewportSelector?: string) {
  useEffect(() => {
    const vertical = createScrollbar("vertical");
    const horizontal = createScrollbar("horizontal");
    const primaryViewport = primaryViewportSelector ? document.querySelector<HTMLElement>(primaryViewportSelector) : null;
    let activeElement: HTMLElement | null = null;
    let dragging: DragState | null = null;
    let animationFrame = 0;
    let scrollIdleFrame = 0;
    let scrollActiveUntil = 0;
    let visibilityObserver: MutationObserver | null = null;
    let cachedMetrics: CachedOverlayMetrics | null = null;

    document.body.append(vertical.rail, horizontal.rail);
    const unregisterOwners = [vertical, horizontal].map((scrollbar) =>
      registerOverlayScrollbarOwner([scrollbar.rail, scrollbar.thumb], () => {
        if (!activeElement || document.body.dataset.shellResizing === "true") return null;
        const canScroll = scrollbar === vertical
          ? activeElement.scrollHeight > activeElement.clientHeight + 1
          : activeElement.scrollWidth > activeElement.clientWidth + 1;
        return canScroll ? activeElement : null;
      })
    );

    const cleanup = () => {
      if (animationFrame) {
        window.cancelAnimationFrame(animationFrame);
        animationFrame = 0;
      }
      if (scrollIdleFrame) {
        window.cancelAnimationFrame(scrollIdleFrame);
        scrollIdleFrame = 0;
      }
      visibilityObserver?.disconnect();
      unregisterOwners.forEach((unregister) => unregister());
      vertical.rail.remove();
      horizontal.rail.remove();
    };

    function scheduleOverlaySync() {
      if (animationFrame) return;
      animationFrame = window.requestAnimationFrame(() => {
        animationFrame = 0;
        syncOverlay();
      });
    }

    function invalidateMetrics() {
      cachedMetrics = null;
    }

    function setActiveElement(element: HTMLElement | null) {
      if (element === activeElement) {
        scheduleOverlaySync();
        return;
      }
      activeElement?.removeEventListener("scroll", scheduleOverlaySync);
      activeElement = element;
      cachedMetrics = null;
      activeElement?.addEventListener("scroll", scheduleOverlaySync, { passive: true });
      scheduleOverlaySync();
    }

    function scheduleScrollIdleCheck() {
      if (scrollIdleFrame) return;
      const tickScrollActivity = (now: number) => {
        scrollIdleFrame = 0;
        if (now >= scrollActiveUntil) {
          scheduleOverlaySync();
          return;
        }
        scrollIdleFrame = window.requestAnimationFrame(tickScrollActivity);
      };
      scrollIdleFrame = window.requestAnimationFrame(tickScrollActivity);
    }

    function markScrollActivity() {
      const wasActive = performance.now() < scrollActiveUntil;
      scrollActiveUntil = performance.now() + SCROLLBAR_SCROLL_IDLE_MS;
      if (!wasActive) {
        scheduleOverlaySync();
      }
      scheduleScrollIdleCheck();
    }

    function resolveMetrics(element: HTMLElement): CachedOverlayMetrics {
      const clientWidth = element.clientWidth;
      const clientHeight = element.clientHeight;
      const scrollWidth = element.scrollWidth;
      const scrollHeight = element.scrollHeight;
      if (
        cachedMetrics &&
        cachedMetrics.element === element &&
        cachedMetrics.clientWidth === clientWidth &&
        cachedMetrics.clientHeight === clientHeight &&
        cachedMetrics.scrollWidth === scrollWidth &&
        cachedMetrics.scrollHeight === scrollHeight
      ) {
        return cachedMetrics;
      }

      const elementStyle = getComputedStyle(element);
      const visible =
        elementStyle.visibility !== "hidden" &&
        elementStyle.display !== "none" &&
        element.getClientRects().length > 0;
      const rect = visible ? element.getBoundingClientRect() : new DOMRect();
      const inlineInset = visible ? readOverlayScrollbarInset(element, "--scrollbar-edge-inset") : 0;
      const canScrollVertical = scrollHeight > clientHeight + 1;
      const canScrollHorizontal = scrollWidth > clientWidth + 1;
      const railHeight = Math.max(0, rect.height);
      const railWidth = Math.max(0, rect.width);
      const thumbHeight = resolveThumbSize(clientHeight, scrollHeight, railHeight);
      const thumbWidth = resolveThumbSize(clientWidth, scrollWidth, railWidth);

      const nextMetrics: CachedOverlayMetrics = {
        element,
        visible,
        rect,
        inlineInset,
        clientWidth,
        clientHeight,
        scrollWidth,
        scrollHeight,
        canScrollVertical,
        canScrollHorizontal,
        thumbHeight,
        thumbWidth,
        thumbTravelVertical: Math.max(1, railHeight - thumbHeight),
        thumbTravelHorizontal: Math.max(1, railWidth - thumbWidth),
        scrollRangeVertical: Math.max(1, scrollHeight - clientHeight),
        scrollRangeHorizontal: Math.max(1, scrollWidth - clientWidth)
      };

      if (visible) {
        if (canScrollVertical) {
          vertical.rail.style.left = `${Math.round(rect.right - SCROLLBAR_RAIL_SIZE_PX - inlineInset)}px`;
          vertical.rail.style.top = `${Math.round(rect.top)}px`;
          vertical.rail.style.width = `${SCROLLBAR_RAIL_SIZE_PX}px`;
          vertical.rail.style.height = `${Math.round(rect.height)}px`;
          vertical.thumb.style.width = "";
          vertical.thumb.style.height = `${Math.round(thumbHeight)}px`;
        }
        if (canScrollHorizontal) {
          horizontal.rail.style.left = `${Math.round(rect.left)}px`;
          horizontal.rail.style.top = `${Math.round(rect.bottom - SCROLLBAR_RAIL_SIZE_PX - inlineInset)}px`;
          horizontal.rail.style.width = `${Math.round(rect.width)}px`;
          horizontal.rail.style.height = `${SCROLLBAR_RAIL_SIZE_PX}px`;
          horizontal.thumb.style.width = `${Math.round(thumbWidth)}px`;
          horizontal.thumb.style.height = "";
        }
      }

      cachedMetrics = nextMetrics;
      return nextMetrics;
    }

    function syncOverlay() {
      if (document.body.dataset.shellResizing === "true") {
        setOverlayVisible(vertical, false);
        setOverlayVisible(horizontal, false);
        return;
      }
      const element = activeElement;
      if (!element || !element.isConnected) {
        if (primaryViewport?.isConnected) {
          setActiveElement(primaryViewport);
          return;
        }
        if (!vertical.rail.hidden) vertical.rail.hidden = true;
        if (!horizontal.rail.hidden) horizontal.rail.hidden = true;
        setOverlayVisible(vertical, false);
        setOverlayVisible(horizontal, false);
        return;
      }

      const metrics = resolveMetrics(element);
      if (!metrics.visible) {
        if (element !== primaryViewport && primaryViewport?.isConnected) {
          setActiveElement(primaryViewport);
          return;
        }
        setOverlayVisible(vertical, false);
        setOverlayVisible(horizontal, false);
        return;
      }

      const scrollActive = performance.now() < scrollActiveUntil;
      const scrollbarHovered =
        vertical.rail.dataset.scrollbarHover === "true" ||
        horizontal.rail.dataset.scrollbarHover === "true" ||
        vertical.rail.dataset.scrollbarAreaHover === "true" ||
        horizontal.rail.dataset.scrollbarAreaHover === "true";
      const overlayVisible = element === primaryViewport || Boolean(dragging) || scrollActive || scrollbarHovered;

      updateScrollbar(vertical, "vertical", element, metrics, overlayVisible);
      updateScrollbar(horizontal, "horizontal", element, metrics, overlayVisible);
    }

    function updateScrollbar(
      scrollbar: ScrollbarElements,
      axis: ScrollAxis,
      element: HTMLElement,
      metrics: CachedOverlayMetrics,
      overlayVisible: boolean
    ) {
      const canScroll = axis === "vertical" ? metrics.canScrollVertical : metrics.canScrollHorizontal;
      if (scrollbar.rail.hidden === canScroll) scrollbar.rail.hidden = !canScroll;
      setOverlayVisible(scrollbar, canScroll && overlayVisible);
      const draggingFlag = dragging?.axis === axis ? "true" : "false";
      if (scrollbar.rail.getAttribute("data-scrollbar-dragging") !== draggingFlag) {
        scrollbar.rail.setAttribute("data-scrollbar-dragging", draggingFlag);
      }
      if (!canScroll) return;

      if (axis === "vertical") {
        const thumbOffset = (element.scrollTop / metrics.scrollRangeVertical) * metrics.thumbTravelVertical;
        scrollbar.thumb.style.transform = `translate3d(0, ${Math.round(thumbOffset)}px, 0)`;
        return;
      }

      const thumbOffset = (element.scrollLeft / metrics.scrollRangeHorizontal) * metrics.thumbTravelHorizontal;
      scrollbar.thumb.style.transform = `translate3d(${Math.round(thumbOffset)}px, 0, 0)`;
    }

    function handlePointerMove(event: PointerEvent) {
      if (!dragging || !activeElement) return;
      const currentPointer = dragging.axis === "vertical" ? event.clientY : event.clientX;
      const pointerDelta = currentPointer - dragging.pointerStart;
      const scrollDelta = (pointerDelta / dragging.thumbTravel) * dragging.scrollRange;
      if (dragging.axis === "vertical") {
        activeElement.scrollTop = dragging.scrollStart + scrollDelta;
      } else {
        activeElement.scrollLeft = dragging.scrollStart + scrollDelta;
      }
      notifyProgrammaticScroll(activeElement);
      scheduleOverlaySync();
    }

    function handlePointerDown(event: PointerEvent) {
      const axis = event.currentTarget === vertical.rail ? "vertical" : "horizontal";
      if (!activeElement || resolveOverlayScrollbarOwner(event.target) !== activeElement) return;

      event.preventDefault();
      stopDampedScroll(activeElement);
      const rail = axis === "vertical" ? vertical.rail : horizontal.rail;
      const thumb = axis === "vertical" ? vertical.thumb : horizontal.thumb;
      const railRect = rail.getBoundingClientRect();
      const thumbRect = thumb.getBoundingClientRect();
      const railSize = axis === "vertical" ? railRect.height : railRect.width;
      const thumbSize = axis === "vertical" ? thumbRect.height : thumbRect.width;
      const viewportSize = axis === "vertical" ? activeElement.clientHeight : activeElement.clientWidth;
      const scrollSize = axis === "vertical" ? activeElement.scrollHeight : activeElement.scrollWidth;

      dragging = {
        axis,
        pointerStart: axis === "vertical" ? event.clientY : event.clientX,
        scrollStart: axis === "vertical" ? activeElement.scrollTop : activeElement.scrollLeft,
        scrollRange: Math.max(1, scrollSize - viewportSize),
        thumbTravel: Math.max(1, railSize - thumbSize)
      };
      rail.setAttribute("data-scrollbar-dragging", "true");
      event.currentTarget instanceof Element && event.currentTarget.setPointerCapture?.(event.pointerId);
      scheduleOverlaySync();
    }

    function handlePointerUp(event: PointerEvent) {
      if (!dragging) return;
      const axis = dragging.axis;
      dragging = null;
      const rail = axis === "vertical" ? vertical.rail : horizontal.rail;
      rail.setAttribute("data-scrollbar-dragging", "false");
      event.currentTarget instanceof Element && event.currentTarget.releasePointerCapture?.(event.pointerId);
      markScrollActivity();
      scheduleOverlaySync();
    }

    function handleScroll(event: Event) {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (usesNativeScrollbar(target)) {
        if (activeElement) {
          scrollActiveUntil = 0;
          setActiveElement(null);
        }
        return;
      }
      if (target === activeElement) {
        markScrollActivity();
        scheduleOverlaySync();
        return;
      }
      if (isScrollableElement(target)) {
        setActiveElement(target);
        markScrollActivity();
      }
    }

    function handleRailWheel(event: WheelEvent) {
      const owner = resolveOverlayScrollbarOwner(event.target);
      if (!owner || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
      const lineHeight =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? parseFloat(getComputedStyle(owner).lineHeight) || 18
          : 18;
      let deltaX = normalizeWheelDelta(event.deltaX, event.deltaMode, lineHeight, owner.clientWidth);
      let deltaY = normalizeWheelDelta(event.deltaY, event.deltaMode, lineHeight, owner.clientHeight);
      if ((event.currentTarget === horizontal.rail || event.shiftKey) && deltaX === 0 && deltaY !== 0) {
        deltaX = deltaY;
        deltaY = 0;
      }
      if (deltaX === 0 && deltaY === 0) return;
      event.preventDefault();
      const isTrackpadMicroDelta =
        event.deltaMode === WheelEvent.DOM_DELTA_PIXEL &&
        Math.abs(deltaX) < 36 &&
        Math.abs(deltaY) < 36;
      nudgeDampedScroll(owner, deltaX, deltaY, { instant: isTrackpadMicroDelta });
    }

    function handleShellResizeState() {
      invalidateMetrics();
      if (document.body.dataset.shellResizing === "true") {
        scrollActiveUntil = 0;
        setActiveElement(null);
        setOverlayVisible(vertical, false);
        setOverlayVisible(horizontal, false);
        return;
      }
      scheduleOverlaySync();
    }

    function handleResize() {
      invalidateMetrics();
      scheduleOverlaySync();
    }

    function handleVerticalThumbEnter() {
      vertical.rail.dataset.scrollbarHover = "true";
      scheduleOverlaySync();
    }

    function handleHorizontalThumbEnter() {
      horizontal.rail.dataset.scrollbarHover = "true";
      scheduleOverlaySync();
    }

    function handleVerticalThumbLeave() {
      vertical.rail.dataset.scrollbarHover = "false";
      scheduleOverlaySync();
    }

    function handleHorizontalThumbLeave() {
      horizontal.rail.dataset.scrollbarHover = "false";
      scheduleOverlaySync();
    }

    function handleVerticalRailEnter() {
      vertical.rail.dataset.scrollbarAreaHover = "true";
      scheduleOverlaySync();
    }

    function handleHorizontalRailEnter() {
      horizontal.rail.dataset.scrollbarAreaHover = "true";
      scheduleOverlaySync();
    }

    function handleVerticalRailLeave() {
      vertical.rail.dataset.scrollbarAreaHover = "false";
      scheduleOverlaySync();
    }

    function handleHorizontalRailLeave() {
      horizontal.rail.dataset.scrollbarAreaHover = "false";
      scheduleOverlaySync();
    }

    vertical.rail.addEventListener("pointerdown", handlePointerDown);
    vertical.rail.addEventListener("wheel", handleRailWheel, { passive: false });
    horizontal.rail.addEventListener("wheel", handleRailWheel, { passive: false });
    horizontal.rail.addEventListener("pointerdown", handlePointerDown);
    vertical.thumb.addEventListener("pointerenter", handleVerticalThumbEnter);
    horizontal.thumb.addEventListener("pointerenter", handleHorizontalThumbEnter);
    vertical.thumb.addEventListener("pointerleave", handleVerticalThumbLeave);
    horizontal.thumb.addEventListener("pointerleave", handleHorizontalThumbLeave);
    vertical.rail.addEventListener("pointerenter", handleVerticalRailEnter);
    horizontal.rail.addEventListener("pointerenter", handleHorizontalRailEnter);
    vertical.rail.addEventListener("pointerleave", handleVerticalRailLeave);
    horizontal.rail.addEventListener("pointerleave", handleHorizontalRailLeave);

    if (typeof MutationObserver !== "undefined") {
      visibilityObserver = new MutationObserver((records) => {
        for (const record of records) {
          const target = record.target;
          if (!(target instanceof HTMLElement)) continue;
          if (target === vertical.rail || target === horizontal.rail || target === vertical.thumb || target === horizontal.thumb) {
            continue;
          }
          if (
            target === activeElement ||
            target === primaryViewport ||
            (activeElement !== null && target.contains(activeElement)) ||
            (primaryViewport !== null && target.contains(primaryViewport))
          ) {
            invalidateMetrics();
            scheduleOverlaySync();
            return;
          }
          if (
            target.classList.contains("virtual-grid-spacer") &&
            (target.parentElement === activeElement || target.parentElement === primaryViewport)
          ) {
            scheduleOverlaySync();
            return;
          }
        }
      });
      visibilityObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ["class", "style", "hidden", "data-secondary-content-visible"],
        subtree: true
      });
    }

    document.addEventListener("pointermove", handlePointerMove, { passive: true });
    document.addEventListener("pointerup", handlePointerUp);
    document.addEventListener("pointercancel", handlePointerUp);
    document.addEventListener("scroll", handleScroll, true);
    window.addEventListener("mangoo:shell-resize-state", handleShellResizeState);
    window.addEventListener("resize", handleResize, { passive: true });
    if (primaryViewport) setActiveElement(primaryViewport);

    return () => {
      activeElement?.removeEventListener("scroll", scheduleOverlaySync);
      vertical.rail.removeEventListener("pointerdown", handlePointerDown);
      vertical.rail.removeEventListener("wheel", handleRailWheel);
      horizontal.rail.removeEventListener("wheel", handleRailWheel);
      horizontal.rail.removeEventListener("pointerdown", handlePointerDown);
      vertical.thumb.removeEventListener("pointerenter", handleVerticalThumbEnter);
      horizontal.thumb.removeEventListener("pointerenter", handleHorizontalThumbEnter);
      vertical.thumb.removeEventListener("pointerleave", handleVerticalThumbLeave);
      horizontal.thumb.removeEventListener("pointerleave", handleHorizontalThumbLeave);
      vertical.rail.removeEventListener("pointerenter", handleVerticalRailEnter);
      horizontal.rail.removeEventListener("pointerenter", handleHorizontalRailEnter);
      vertical.rail.removeEventListener("pointerleave", handleVerticalRailLeave);
      horizontal.rail.removeEventListener("pointerleave", handleHorizontalRailLeave);
      document.removeEventListener("pointermove", handlePointerMove);
      document.removeEventListener("pointerup", handlePointerUp);
      document.removeEventListener("pointercancel", handlePointerUp);
      document.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("mangoo:shell-resize-state", handleShellResizeState);
      window.removeEventListener("resize", handleResize);
      cleanup();
    };
  }, [primaryViewportSelector]);
}

function readOverlayScrollbarInset(element: HTMLElement, propertyName: string) {
  const value = window.getComputedStyle(element).getPropertyValue(propertyName);
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

function createScrollbar(axis: ScrollAxis): ScrollbarElements {
  const rail = document.createElement("div");
  const thumb = document.createElement("div");
  rail.className = `mangoo-overlay-scrollbar mangoo-overlay-scrollbar-${axis}`;
  rail.setAttribute("data-scrollbar-visible", "false");
  rail.setAttribute("data-scrollbar-hover", "false");
  rail.setAttribute("data-scrollbar-area-hover", "false");
  rail.setAttribute("data-scrollbar-dragging", "false");
  thumb.className = "mangoo-overlay-scrollbar-thumb";
  thumb.dataset.scrollbarAxis = axis;
  rail.append(thumb);
  return { rail, thumb };
}

function setOverlayVisible(scrollbar: ScrollbarElements, visible: boolean) {
  const next = visible ? "true" : "false";
  if (scrollbar.rail.getAttribute("data-scrollbar-visible") !== next) {
    scrollbar.rail.setAttribute("data-scrollbar-visible", next);
  }
  if (!visible) {
    if (scrollbar.rail.getAttribute("data-scrollbar-hover") !== "false") {
      scrollbar.rail.setAttribute("data-scrollbar-hover", "false");
    }
    if (scrollbar.rail.getAttribute("data-scrollbar-area-hover") !== "false") {
      scrollbar.rail.setAttribute("data-scrollbar-area-hover", "false");
    }
  }
}

function resolveThumbSize(viewportSize: number, scrollSize: number, railSize: number) {
  if (scrollSize <= 0 || railSize <= 0) return 0;
  return Math.max(SCROLLBAR_MIN_THUMB_PX, (viewportSize / scrollSize) * railSize);
}

function usesNativeScrollbar(element: HTMLElement) {
  return Boolean(element.closest('[data-native-scrollbar="true"]'));
}

function isScrollableElement(element: HTMLElement) {
  if (usesNativeScrollbar(element)) {
    return false;
  }
  const style = window.getComputedStyle(element);
  const canScrollY =
    element.scrollHeight > element.clientHeight + 1 &&
    allowsScroll(style.overflowY);
  const canScrollX =
    element.scrollWidth > element.clientWidth + 1 &&
    allowsScroll(style.overflowX);
  return canScrollY || canScrollX;
}

function allowsScroll(value: string) {
  return value === "auto" || value === "scroll" || value === "overlay";
}
