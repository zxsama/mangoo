import { useCallback, useEffect, useRef, useState } from "react";

/**
 * One reveal model for every piece of floating chrome (titlebar, toolbar,
 * edge arrows). Each zone is revealed while the pointer is NEAR it — not
 * merely anywhere in the window — and hides after a short grace delay once
 * the pointer leaves, so crossing the boundary never flickers. Zones stay up
 * while the pointer is over them, while a menu/dialog is open, or while the
 * zone is pinned.
 */

export type ChromeZone = "top" | "bottom" | "left" | "right";

export interface ProximityOptions {
  /** Element per zone; the zone's band is measured from its edge, and the
   * pointer anywhere over the element keeps it shown. */
  anchors?: Partial<Record<ChromeZone, () => Element | null>>;
  /** Distance from the window edge that reveals each zone (px). */
  reach: Record<ChromeZone, number>;
  /** Extra distance the pointer may move away before a visible zone hides. */
  hysteresis: number;
  /** Delay before a zone hides after the pointer leaves it (ms). */
  hideDelay: number;
  /** Zones that are always visible. */
  pinned: Partial<Record<ChromeZone, boolean>>;
  /** Freeze every zone visible (menus, dialogs, dragging a panel). */
  hold: boolean;
  /** Elements that block a zone's reveal while the pointer is over them. */
  blockers?: Partial<Record<ChromeZone, string>>;
  /**
   * Zones that turn into a native OS drag region once shown (the titlebar of
   * a maximized window). Over such a region the page gets a pointerleave and
   * no further moves, so leaving through it must NOT hide the zone — it stays
   * until the pointer is seen again in the page, away from it.
   */
  nativeRegion?: Partial<Record<ChromeZone, boolean>>;
}

export function zoneWanted(zone: ChromeZone, x: number, y: number, width: number, height: number, distance: number): boolean {
  switch (zone) {
    case "top": return y <= distance;
    case "bottom": return y >= height - distance;
    case "left": return x <= distance && y > height * 0.2 && y < height * 0.8;
    case "right": return x >= width - distance && y > height * 0.2 && y < height * 0.8;
  }
}

const ZONES: readonly ChromeZone[] = ["top", "bottom", "left", "right"];

interface CachedZoneAnchor {
  element: Element | null;
  rect: DOMRect | null;
}

export function useProximityChrome(options: ProximityOptions) {
  const [visible, setVisible] = useState<Record<ChromeZone, boolean>>({ top: false, bottom: false, left: false, right: false });
  const timers = useRef<Partial<Record<ChromeZone, number>>>({});
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  const setZone = useCallback((zone: ChromeZone, show: boolean) => {
    const pending = timers.current[zone];
    if (show) {
      if (pending) window.clearTimeout(pending);
      timers.current[zone] = undefined;
      if (!visibleRef.current[zone]) setVisible((current) => ({ ...current, [zone]: true }));
      return;
    }
    if (!visibleRef.current[zone] || pending) return;
    timers.current[zone] = window.setTimeout(() => {
      timers.current[zone] = undefined;
      setVisible((current) => ({ ...current, [zone]: false }));
    }, optionsRef.current.hideDelay);
  }, []);

  useEffect(() => {
    const cache: Record<ChromeZone, CachedZoneAnchor> = {
      top: { element: null, rect: null },
      bottom: { element: null, rect: null },
      left: { element: null, rect: null },
      right: { element: null, rect: null }
    };
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    let dirty = true;
    let rafId = 0;
    let pendingPoint: { x: number; y: number; target: Element | null } | null = null;
    const observed = new Set<Element>();

    const resizeObserver = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          dirty = true;
        })
      : null;

    const refreshCache = () => {
      viewport.width = window.innerWidth;
      viewport.height = window.innerHeight;
      const anchors = optionsRef.current.anchors;
      for (const zone of ZONES) {
        const prev = cache[zone].element;
        const element = prev && prev.isConnected ? prev : (anchors?.[zone]?.() ?? null);
        if (element && resizeObserver && !observed.has(element)) {
          observed.add(element);
          resizeObserver.observe(element);
        }
        cache[zone] = {
          element,
          rect: element ? element.getBoundingClientRect() : null
        };
      }
      dirty = false;
    };

    const evaluate = (x: number, y: number, hit: Element | null) => {
      const { reach, hysteresis, anchors, blockers } = optionsRef.current;
      // Refresh cached rects only when layout changed or an anchor mounted/unmounted.
      if (
        dirty ||
        ZONES.some((zone) => {
          const entry = cache[zone];
          if (entry.element && !entry.element.isConnected) return true;
          if (!entry.element && anchors?.[zone]) return true;
          return false;
        })
      ) {
        refreshCache();
      }
      const { width, height } = viewport;
      for (const zone of ZONES) {
        const distance = reach[zone] + (visibleRef.current[zone] ? hysteresis : 0);
        const { element, rect: box } = cache[zone];
        let wanted: boolean;
        if (box && box.width > 0 && box.height > 0) {
          const over = x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
          const near = zone === "top" ? y <= box.bottom + distance
            : zone === "bottom" ? y >= box.top - distance
            : zone === "left" ? x <= box.right + distance && y >= box.top - 40 && y <= box.bottom + 40
            : x >= box.left - distance && y >= box.top - 40 && y <= box.bottom + 40;
          wanted = over || near;
        } else {
          wanted = zoneWanted(zone, x, y, width, height, distance);
        }
        const blocker = blockers?.[zone];
        const atVeryEdge = zone === "top" ? y <= 6 : zone === "bottom" ? y >= height - 6 : false;
        if (wanted && !atVeryEdge && blocker && hit?.closest(blocker) && !(element && element.contains(hit))) {
          wanted = false;
        }
        setZone(zone, wanted);
      }
    };

    const onMove = (event: PointerEvent) => {
      // Never thrash proximity chrome while actively dragging/panning.
      if (event.buttons !== 0) return;
      pendingPoint = {
        x: event.clientX,
        y: event.clientY,
        target: event.target instanceof Element ? event.target : null
      };
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        const point = pendingPoint;
        pendingPoint = null;
        if (point) evaluate(point.x, point.y, point.target);
      });
    };

    const onLeave = (event: PointerEvent) => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
        pendingPoint = null;
      }
      if (dirty) refreshCache();
      const { nativeRegion } = optionsRef.current;
      for (const zone of ZONES) {
        if (nativeRegion?.[zone] && visibleRef.current[zone]) {
          const box = cache[zone].rect;
          if (box && event.clientX >= box.left - 2 && event.clientX <= box.right + 2 && event.clientY >= box.top - 2 && event.clientY <= box.bottom + 2) continue;
        }
        setZone(zone, false);
      }
    };

    const onResize = () => {
      dirty = true;
    };

    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("resize", onResize, { passive: true });
    document.documentElement.addEventListener("pointerleave", onLeave);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("resize", onResize);
      document.documentElement.removeEventListener("pointerleave", onLeave);
      if (rafId) window.cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      for (const timer of Object.values(timers.current)) if (timer) window.clearTimeout(timer);
    };
  }, [setZone]);

  /** Briefly show a zone (e.g. after a keyboard navigation). */
  const flash = useCallback((zone: ChromeZone) => {
    setZone(zone, true);
    setZone(zone, false);
  }, [setZone]);

  const shown = (zone: ChromeZone) => Boolean(options.pinned[zone]) || options.hold || visible[zone];
  return { shown, flash };
}
