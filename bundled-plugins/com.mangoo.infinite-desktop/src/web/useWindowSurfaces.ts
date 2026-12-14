import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { DesktopRect, InfiniteDesktopBridge, WindowSurface } from "./bridge.ts";
import { describeNativeFailure } from "./presentation.ts";
import type { SurfaceFrames } from "./surfaceFrames.ts";

const rectangle = ({ x, y, width, height }: DesktopRect): DesktopRect => ({ x, y, width, height });
export function intersection(a: DesktopRect, b: DesktopRect): DesktopRect | null {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

function popupSurfaces() {
  return Array.from(document.body.querySelectorAll<HTMLElement>(
    "[data-overlay-layer-kind]:not(.overlay-modal-backdrop)"));
}

function perimeter({ x, y, width, height, right, bottom }: DOMRect, line: number): DesktopRect[] {
  return [{ x, y, width, height: line }, { x, y: bottom - line, width, height: line },
    { x, y, width: line, height }, { x: right - line, y, width: line, height }];
}

function rounded(element: Element): DesktopRect {
  const rect = element.getBoundingClientRect();
  const radius = parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0;
  const width = element instanceof HTMLElement && radius ? element.offsetWidth : 0;
  const scale = width ? rect.width / width : 1;
  return { ...rectangle(rect), radius: Math.min(48, radius * scale) };
}

function cuts(above: DesktopRect[], clip: DesktopRect) {
  // Preserve original corners without allocating an intersection per pair.
  const right = clip.x + clip.width, bottom = clip.y + clip.height;
  return above.filter(r => r.width > 0 && r.height > 0 && r.x < right && r.y < bottom &&
    r.x + r.width > clip.x && r.y + r.height > clip.y);
}

function covers(rect: DesktopRect, clip: DesktopRect) {
  const inset = rect.radius ?? 0;
  return rect.x + inset <= clip.x && rect.y + inset <= clip.y &&
    rect.x + rect.width - inset >= clip.x + clip.width && rect.y + rect.height - inset >= clip.y + clip.height;
}

function miniatures(map: HTMLElement, overlays: DesktopRect[]): WindowSurface[] {
  const viewport = map.getBoundingClientRect();
  // The viewport slides under the translucent thumbnails. Its movement never
  // changes the cutouts of a stationary application.
  const above = [...overlays];
  for (const icon of map.querySelectorAll("[data-map-icon]")) above.push(rounded(icon));
  const items: WindowSurface[] = [];
  const preview = map.classList.contains("infd-dock-preview");
  const slots = map.querySelectorAll<HTMLElement>("[data-map-slot],[data-map-cover]");
  for (let index = slots.length - 1; index >= 0; index--) {
    const slot = slots[index];
    const rect = preview ? rounded(slot) : rectangle(slot.getBoundingClientRect());
    const clip = intersection(rect, viewport);
    if (!clip) continue;
    if (!slot.dataset.mapSlot) {
      above.push(rect);
      continue;
    }
    const occlusions = cuts(above, clip);
    const radius = preview ? rect.radius : Math.min(2, clip.height / 5);
    if (occlusions.length <= 256 && !occlusions.some(r => covers(r, clip)))
      items.push({ id: slot.dataset.mapSlot, rect, clip, occlusions, radius, mirror: true, minimap: !preview,
        caption: slot.hasAttribute("data-map-caption") || undefined });
    above.push({ ...rect, radius });
  }
  return items;
}

/** Chromium surfaces and native application windows share the same clipping and stacking order. */
function measure(canvas: HTMLElement, mirror: boolean, modal: boolean, panels: HTMLElement[]) {
  const viewport = canvas.getBoundingClientRect();
  // Snapping guides run through gaps. Cutting a one-pixel hole into a native
  // document for them would reset its acrylic material on every snap.
  const above: DesktopRect[] = Array.from(canvas.parentElement!.querySelectorAll(
    ".infd-status,.infd-bearing,.infd-drop > span,.infd-dock,.infd-selection-total"), rounded);
  // A backdrop spans the entire work area. Only the dialog or menu itself
  // covers the view. Leave the rest visible, routed to the overlay for input.
  for (const panel of panels) if (panel.style.visibility !== "hidden") above.push(rounded(panel));
  const preview = canvas.querySelector<HTMLElement>(".infd-dock-preview");
  const thumbnails = preview ? miniatures(preview, above) : [];
  if (preview) above.push(rounded(preview));
  const map = canvas.querySelector<HTMLElement>(".infd-map");
  if (map) thumbnails.push(...miniatures(map, above).slice(0, 32 - thumbnails.length));
  if (map) above.push(rounded(map));
  const marquee = canvas.querySelector(".infd-box")?.getBoundingClientRect();
  if (marquee) above.push(...perimeter(marquee, 1));
  const items: WindowSurface[] = [];
  const cards = canvas.querySelectorAll<HTMLElement>(":scope > :is(.infd-world,.infd-fixed) > [data-card]");
  for (let index = cards.length - 1; index >= 0; index--) {
    const card = cards[index];
    const bounds = rounded(card);
    const mark = card.querySelector<HTMLElement>(".infd-selection-mark");
    let selection: DesktopRect | undefined;
    if (mark) {
      const full = mark.getBoundingClientRect();
      const rect = intersection(full, bounds);
      if (rect) {
        const hole = { ...rect, radius: Math.min(rect.width, rect.height) / 2 };
        if (covers({ ...bounds, radius: (bounds.radius ?? 0) * .3 }, full) && !cuts(above, full).length) selection = hole;
        above.push(hole);
      }
    }
    const slot = card.querySelector<HTMLElement>("[data-window-slot]");
    if (slot?.dataset.windowSlot) {
      const rect = rectangle(slot.getBoundingClientRect());
      const clip = intersection(rect, viewport);
      if (clip) {
        const fixed = !!card.dataset.screenFixed;
        const controls = card.querySelector<HTMLElement>("[data-caption-controls]")?.getBoundingClientRect();
        const occlusions = cuts(above, clip);
        const radius = bounds.radius;
        if (!occlusions.some(r => covers(r, clip))) items.push({ id: slot.dataset.windowSlot, rect, clip, occlusions, radius,
          selectionMark: selection && occlusions.at(-1) === selection && covers(clip, selection) &&
            (!controls || !intersection(controls, selection)) || undefined,
          controls: controls?.width && controls.height ? rectangle(controls) : undefined,
          moving: (!fixed && !!canvas.dataset.navigating) || !!card.dataset.moving,
          oversized: rect.width > viewport.width + .5 || rect.height > viewport.height + .5 || undefined,
          caption: !!card.dataset.nativeCaption || undefined,
          contentSize: (card.dataset.moving && !card.dataset.resizing) || card.dataset.maximized ? undefined :
            { width: slot.offsetWidth, height: slot.offsetHeight },
          mirror: modal || (!fixed && mirror) || card.dataset.projectMove === "true",
          zoomPreview: (!fixed && mirror && canvas.dataset.zoomPreview === "true" && panels.length === 0) || undefined,
          maximized: card.dataset.maximized === "true" || undefined });
      }
    }
    above.push(bounds);
  }
  return { items, thumbnails };
}

export function useWindowSurfaces(bridge: InfiniteDesktopBridge, canvas: RefObject<HTMLElement>, frames: SurfaceFrames,
  enabled: boolean, hasWindows: boolean, mirror: boolean, focus: { id: string; preserveSize?: boolean } | null, report: (message: string) => void) {
  const [surfaces, setSurfaces] = useState(() => ({
    unavailable: [] as string[], mirrored: [] as string[], placeholders: [] as string[], miniatures: [] as string[],
    projectedMarks: [] as string[]
  }));
  const refresh = useRef<(() => void) | undefined>();
  const active = useRef(enabled);
  const projecting = useRef(mirror);
  const error = useRef(report);
  const wanted = useRef(focus), handled = useRef<typeof focus>(null);
  wanted.current = focus;
  active.current = enabled;
  projecting.current = mirror;
  error.current = report;
  useLayoutEffect(() => {
    if (!bridge.syncWindows || !hasWindows || !canvas.current) return;
    const el = canvas.current;
    const { scheduler } = window as Window & { scheduler?: { yield?(): Promise<void> } };
    let frame = 0, busy = false, disposed = false, dirty = false, previous: string | undefined;
    let pending: string[] = [];
    let inMotion = false;
    let lastX: string | undefined, lastY: string | undefined;
    let software = false;
    let releasePaint: (() => void) | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const readyForInput = () => !el.dataset.navigating && !el.dataset.roaming;
    const focusClient = async (request: NonNullable<typeof focus>) => {
      try {
        const message = await bridge.focusWindow?.(request.id);
        if (!disposed && wanted.current === request && message && message !== "已进入窗口") error.current(message);
      } catch (cause) {
        if (!disposed && wanted.current === request) error.current(describeNativeFailure(cause));
      }
    };
    const sync = async () => {
      frame = 0;
      if (disposed || busy) return;
      dirty = false;
      const panels = popupSurfaces();
      // Native visibility follows the host HWND. An inactive or temporarily
      // occluded renderer and a pending launch still have a valid layout.
      // Clip only pixels underneath a popup. Parking every interactive HWND
      // for a context menu tears down hardware surfaces and flashes black.
      const modal = panels.some(panel => panel.dataset.overlayLayerKind === "modal");
      const { items, thumbnails } = measure(el, projecting.current, modal, panels);
      const key = window.devicePixelRatio + ":" + JSON.stringify([items, thumbnails]);
      const { navigating, gesture, viewX, viewY } = el.dataset;
      if (!navigating) inMotion = false;
      const request = wanted.current;
      const shouldFocus = active.current && !document.hidden && !!request && readyForInput() && request !== handled.current &&
        items.some(i => i.id === request.id && !i.mirror);
      if (key === previous && (!shouldFocus || pending.includes(request.id))) return;
      busy = true;
      const entering = !inMotion && !!navigating && (!gesture || (viewX === lastX && viewY === lastY));
      lastX = viewX;
      lastY = viewY;
      inMotion = !!navigating;
      // Software compositing submits the browser layer one paint later. Allow
      // the next camera pose to be drawn while this one waits for that paint.
      const deferred = software && !document.hidden && !!navigating && items.some(item => item.moving);
      const presented = deferred ? undefined : frames.presenting();
      try {
        if (deferred) {
          await new Promise<void>(resolve => {
            function resume() {
              releasePaint = undefined;
              clearTimeout(timeout);
              cancelAnimationFrame(next);
              resolve();
            }
            releasePaint = resume;
            const next = requestAnimationFrame(resume);
            const timeout = setTimeout(resume, 120);
          });
          if (dirty && (!el.dataset.navigating || document.hidden)) return;
        } else if (entering) {
          // Let the stationary handoff paint. Submit a changed pointer position immediately.
          await scheduler?.yield?.();
        }
        if (disposed) return;
        const result = await bridge.syncWindows!(items, thumbnails);
        software = !!result.softwareCompositing;
        previous = key;
        pending = result.pending ?? [];
        if (!disposed) {
          clearTimeout(retry);
          // A restore can trigger layout effects while USER32 still reports
          // a zero-size client. Only retry that same pose on the timer.
          if (pending.length) retry = setTimeout(() => {
            previous = undefined;
            schedule();
          }, 32);
          const { unavailable, mirrored = [], placeholders = [], miniatures = [], projectedMarks = [] } = result;
          setSurfaces(current => sameIds(current.unavailable, unavailable) && sameIds(current.mirrored, mirrored) &&
            sameIds(current.placeholders, placeholders) && sameIds(current.miniatures, miniatures) &&
            sameIds(current.projectedMarks, projectedMarks)
            ? current : { unavailable, mirrored, placeholders, miniatures, projectedMarks });
        }
        if (!disposed && !dirty && shouldFocus && !result.pending?.includes(request.id) &&
          readyForInput() && wanted.current === request && active.current && !document.hidden &&
          !document.body.querySelector(":scope > [data-overlay-layer-kind]")) {
          handled.current = request;
          if (result.unavailable.includes(request.id)) error.current("该窗口暂时无法在画布内操作，可从窗口菜单移回桌面。");
          else if (result.mirrored?.includes(request.id)) {
            if (!request.preserveSize) error.current("应用暂时仅支持预览，可从窗口菜单调整大小或移回桌面。");
          }
          else void focusClient(request);
        }
      } catch (cause) {
        if (!disposed) {
          error.current(describeNativeFailure(cause));
          clearTimeout(retry);
          retry = setTimeout(schedule, 1000);
        }
      } finally {
        // On pointer-down hand off the stationary windows before committing
        // a translated pose. Keep only the newest pointer position while arming.
        if (presented && gesture && entering && !disposed) requestAnimationFrame(presented);
        else presented?.();
        busy = false;
        if (dirty && !disposed) flush();
      }
    };
    function schedule() {
      dirty = true;
      if (!busy && !frame && !disposed) frame = requestAnimationFrame(() => void sync());
    }
    // Coalesce intermediate poses while a native update is still in flight.
    function flush() {
      dirty = true;
      if (releasePaint && !el.dataset.navigating) releasePaint();
      if (busy || disposed) return;
      if (frame) cancelAnimationFrame(frame);
      void sync();
    }
    refresh.current = flush;
    // All shell popup portals (including the library switcher) live directly on the body.
    const size = new ResizeObserver(schedule);
    size.observe(el);
    const popupPlacement = new MutationObserver(schedule);
    let panels: HTMLElement[] = [];
    function updatePanels() {
      popupPlacement.disconnect();
      for (const panel of panels) size.unobserve(panel);
      panels = popupSurfaces();
      for (const panel of panels) {
        size.observe(panel);
        popupPlacement.observe(panel, { attributes: true, attributeFilter: ["data-overlay-state", "data-overlay-placement", "style"] });
      }
      schedule();
    }
    const overlays = new MutationObserver(updatePanels);
    overlays.observe(document.body, { childList: true });
    updatePanels();
    let resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    function displayChanged() {
      resolution.removeEventListener("change", displayChanged);
      resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      resolution.addEventListener("change", displayChanged);
      schedule();
    }
    resolution.addEventListener("change", displayChanged);
    el.addEventListener("transitionend", schedule);
    document.addEventListener("animationend", schedule);
    document.addEventListener("visibilitychange", schedule);
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      disposed = true;
      refresh.current = undefined;
      releasePaint?.();
      cancelAnimationFrame(frame);
      clearTimeout(retry);
      overlays.disconnect();
      popupPlacement.disconnect();
      size.disconnect();
      resolution.removeEventListener("change", displayChanged);
      el.removeEventListener("transitionend", schedule);
      document.removeEventListener("animationend", schedule);
      document.removeEventListener("visibilitychange", schedule);
      window.removeEventListener("resize", schedule);
      void bridge.syncWindows!([]).catch(() => {});
    };
  }, [bridge, canvas, hasWindows, frames]);
  useLayoutEffect(() => { refresh.current?.(); });
  return { ...surfaces, refresh };
}

function sameIds(a: string[], b: string[]) {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}
