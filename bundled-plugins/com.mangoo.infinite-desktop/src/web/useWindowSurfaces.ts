import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { DesktopRect, InfiniteDesktopBridge, PanSurface, WindowSurface } from "./bridge.ts";
import { cuts, intersection, rectangle, WidgetPan } from "./panSurfaces.ts";
import { describeNativeFailure } from "./presentation.ts";
import type { SurfaceFrames } from "./surfaceFrames.ts";

function popupSurfaces() {
  return Array.from(document.body.querySelectorAll<HTMLElement>(
    "[data-overlay-layer-kind]:not(.overlay-modal-backdrop)"));
}

function rounded(element: Element): DesktopRect {
  const rect = element.getBoundingClientRect();
  const radius = parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0;
  const width = element instanceof HTMLElement && radius ? element.offsetWidth : 0;
  const scale = width ? rect.width / width : 1;
  return { ...rectangle(rect), radius: Math.min(48, radius * scale) };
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
function measure(canvas: HTMLElement, mirror: boolean, modal: boolean, panels: HTMLElement[], prepare?: WidgetPan) {
  const viewport = canvas.getBoundingClientRect();
  // Snapping guides run through gaps. Cutting a one-pixel hole into a native
  // document for them would reset its acrylic material on every snap.
  type Cutout = NonNullable<WindowSurface["occlusions"]>[number];
  const bearings: Cutout[] = [];
  let bearingMask = false;
  const above: Cutout[] = Array.from(canvas.parentElement!.querySelectorAll<HTMLElement>(
    ".infd-status,[data-bearing-surface],.infd-drop > span,.infd-dock,.infd-selection-total"), element => {
      const bounds: Cutout = rounded(element);
      if (element.hasAttribute("data-bearing-surface")) bearings.push(bounds);
      return bounds;
    });
  // A backdrop spans the entire work area. Only the dialog or menu itself
  // covers the view. Leave the rest visible, routed to the overlay for input.
  for (const panel of panels) if (panel.style.visibility !== "hidden") above.push(rounded(panel));
  const preview = canvas.querySelector<HTMLElement>(".infd-dock-preview");
  const thumbnails = preview && !modal ? miniatures(preview, above) : [];
  if (preview) above.push(rounded(preview));
  const map = canvas.querySelector<HTMLElement>(".infd-map");
  if (map && !modal) thumbnails.push(...miniatures(map, above).slice(0, 32 - thumbnails.length));
  if (map) above.push(rounded(map));
  const box = !panels.length && canvas.querySelector(".infd-box")?.getBoundingClientRect();
  const marquee = box && box.width && box.height ? intersection(box, viewport) : undefined;
  const items: WindowSurface[] = [];
  const fixedLayers = above.slice();
  const cards = canvas.querySelectorAll<HTMLElement>(":scope > :is(.infd-world,.infd-fixed) > [data-card]");
  for (let index = cards.length - 1; index >= 0; index--) {
    const card = cards[index];
    const bounds = rounded(card);
    if (card.dataset.screenFixed) fixedLayers.push(bounds);
    else if (prepare && !card.dataset.hosted && card.dataset.mediaKind !== "video")
      prepare.include(card, bounds, viewport, above);
    const buttons = modal ? null : card.querySelector<HTMLElement>("[data-caption-controls]");
    // Reserve the real canvas controls in a dense overview. A separate acrylic
    // HWND for every miniature would serialize the entire desktop on each pan.
    const overview = buttons?.dataset.captionControls === "overview" && rounded(buttons);
    if (overview) above.push(overview);
    const guide = card.querySelector(".infd-waypoint");
    const label = guide && rounded(guide);
    if (label) above.push(label);
    const mark = modal ? null : card.querySelector<HTMLElement>(".infd-selection-mark");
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
        const controls = overview ? undefined : buttons?.getBoundingClientRect();
        const occlusions = cuts(above, clip);
        if (!bearingMask && bearings.length) bearingMask = occlusions.some(r => bearings.includes(r));
        const selectionMark = selection && occlusions.at(-1) === selection && covers(clip, selection) &&
          (!controls || !intersection(controls, selection)) || undefined;
        const waypoint = label && occlusions.at(selectionMark ? -2 : -1) === label ? guide.querySelector("span")?.textContent ?? "" : undefined;
        const overviewControls = overview && occlusions.at(-1 - Number(!!selectionMark) - Number(waypoint !== undefined)) === overview || undefined;
        const radius = bounds.radius;
        if (!occlusions.some(r => covers(r, clip))) items.push({ id: slot.dataset.windowSlot, rect, clip, occlusions, radius,
          selected: card.dataset.selected === "true" && !card.dataset.maximized && !modal || undefined, selectionMark,
          waypoint, overviewControls,
          controls: controls?.width && controls.height ? rectangle(controls) : undefined,
          moving: (!fixed && (!!canvas.dataset.navigating || !!canvas.dataset.win)) || !!card.dataset.moving,
          oversized: rect.width > viewport.width + .5 || rect.height > viewport.height + .5 || undefined,
          caption: !!card.dataset.nativeCaption || undefined,
          contentSize: (card.dataset.moving && !card.dataset.resizing) || card.dataset.maximized ? undefined :
            { width: slot.offsetWidth, height: slot.offsetHeight },
          mirror: modal || (!fixed && mirror) || card.dataset.projectMove === "true",
          dimmed: modal || undefined,
          zoomPreview: (!fixed && mirror && canvas.dataset.zoomPreview === "true" && panels.length === 0) || undefined,
          maximized: card.dataset.maximized === "true" || undefined });
      }
    }
    above.push(bounds);
  }
  if (prepare) {
    for (const frame of Array.from(canvas.querySelectorAll<HTMLElement>("[data-bundle-id]")).reverse()) {
      const bounds = rounded(frame);
      prepare.include(frame, bounds, viewport, above);
      above.push(bounds);
    }
  }
  const indicator = !panels.length && map?.querySelector("b")?.getBoundingClientRect();
  const marker = indicator && indicator.width && indicator.height && map?.getBoundingClientRect();
  const viewportMarker = marker && covers(marker, indicator) ? rectangle(indicator) : undefined;
  return { items, thumbnails, fixedLayers, viewportMarker, bearingMask, marquee };
}

export function useWindowSurfaces(bridge: InfiniteDesktopBridge, canvas: RefObject<HTMLElement>, frames: SurfaceFrames,
  enabled: boolean, hasWindows: boolean, mirror: boolean, focus: { id: string; preserveSize?: boolean } | null, report: (message: string) => void) {
  const [surfaces, setSurfaces] = useState(() => ({
    unavailable: [] as string[], mirrored: [] as string[], placeholders: [] as string[], miniatures: [] as string[],
    projectedMarks: [] as string[], projectedLabels: [] as string[], projectedStrips: [] as string[], outlines: [] as string[]
  }));
  const refresh = useRef<(() => void) | undefined>();
  const [retainBearings, setRetainBearings] = useState(false);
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
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let software = false;
    let widgets: WidgetPan | undefined;
    let attempted = false;
    let finishPan = 0;
    let releasePaint: (() => void) | undefined;
    let panelCount = 0;
    let dismissing = false;
    // A software frame can still be waiting for the Windows compositor
    // on the second callback. Use the same fence in both directions.
    const transferPaints = () => software ? 3 : 2;
    const afterPaint = (count: number) => new Promise<void>(resolve => {
      function resume() {
        releasePaint = undefined;
        clearTimeout(timeout);
        cancelAnimationFrame(next);
        resolve();
      }
      function painted() {
        if (--count) next = requestAnimationFrame(painted);
        else resume();
      }
      releasePaint = resume;
      let next = requestAnimationFrame(painted);
      const timeout = setTimeout(resume, Math.max(120, count * 60));
    });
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
      const removed = panels.length < panelCount;
      panelCount = panels.length;
      if (removed && !document.hidden && !el.dataset.navigating) {
        // Keep the cutout through Chromium's last popup frame. Read the new
        // layout after the paint, since the action may have moved a window.
        busy = dismissing = true;
        await afterPaint(2);
        busy = dismissing = false;
        if (!disposed) flush();
        return;
      }
      // Native visibility follows the host HWND. An inactive or temporarily
      // occluded renderer and a pending launch still have a valid layout.
      // Clip only pixels underneath a popup. Parking every interactive HWND
      // for a context menu tears down hardware surfaces and flashes black.
      const modal = panels.some(panel => panel.dataset.overlayLayerKind === "modal");
      const scaling = !!el.dataset.scaling;
      const tracking = (!!el.dataset.panning || scaling) && !panels.length && !document.hidden;
      if (tracking && widgets && scaling !== widgets.scaling) {
        // Pan and zoom use different native planes. Leave the old copy on top
        // until Chromium has painted the unmasked widgets for the new one.
        cancelAnimationFrame(finishPan);
        finishPan = 0;
        widgets.show(false);
        widgets = undefined;
        attempted = false;
        frames.nativeDrag(false);
        const resume = frames.presenting(160);
        busy = true;
        await afterPaint(transferPaints());
        busy = false;
        if (!disposed) flush();
        resume();
        return;
      }
      // A new wheel tick can arrive before the previous handoff finishes.
      // Reuse the same source pixels rather than capturing a masked client.
      if (!tracking) attempted = false;
      else if (widgets) attempted = true;
      const prepare = tracking && !attempted ? new WidgetPan(el, scaling) : undefined;
      if (prepare) {
        attempted = true;
        widgets = prepare;
      }
      const { items, thumbnails, fixedLayers, viewportMarker, bearingMask, marquee } = measure(el, projecting.current, modal, panels, prepare);
      const handoff = !tracking && !!widgets && !panels.length && !document.hidden && (!el.dataset.navigating || widgets.scaling);
      const pan = (handoff || tracking && (!prepare || items.some(item => item.moving)))
        ? widgets?.frame(fixedLayers, !!prepare) : undefined;
      const handBack = () => {
        if (!handoff || !pan || finishPan || !widgets) return;
        // Keep the native layer at the exact release pose until the renderer
        // has repainted the uncovered cards underneath it.
        widgets.show(false);
        const retiring = widgets;
        let paints = transferPaints();
        finishPan = requestAnimationFrame(function painted() {
          if (--paints) { finishPan = requestAnimationFrame(painted); return; }
          finishPan = 0;
          if (widgets === retiring) { widgets = undefined; flush(); }
        });
      };
      if (!widgets?.scaling) handBack();
      if (!handoff) { cancelAnimationFrame(finishPan); finishPan = 0; }
      if (!pan || handoff) frames.nativeDrag(false);
      if (!pan) { widgets?.show(false); widgets = undefined; }
      const projection: PanSurface | undefined = pan ?? (viewportMarker || marquee
        ? { dx: 0, dy: 0, blockers: [], markerOnly: true } : undefined);
      if (projection) {
        projection.viewport = viewportMarker;
        projection.marquee = marquee ?? undefined;
      }
      const key = window.devicePixelRatio + ":" + JSON.stringify([items, thumbnails,
        projection?.areas ? { ...projection, areas: undefined } : projection]);
      const { navigating, gesture, viewX, viewY } = el.dataset;
      if (!navigating) inMotion = false;
      const request = wanted.current;
      const shouldFocus = active.current && !document.hidden && !!request && readyForInput() && request !== handled.current &&
        items.some(i => i.id === request.id && !i.mirror);
      if (!pan?.areas && key === previous && (!shouldFocus || pending.includes(request.id))) {
        setRetainBearings(bearingMask);
        handBack();
        return;
      }
      busy = true;
      const entering = !inMotion && !!navigating && (!gesture || (viewX === lastX && viewY === lastY));
      lastX = viewX;
      lastY = viewY;
      inMotion = !!navigating;
      // Software compositing submits the browser layer one paint later. Allow
      // the next camera pose to be drawn while this one waits for that paint.
      const deferred = !pan && software && !document.hidden && !!navigating &&
        !entering && !reduced.matches && items.some(item => item.moving);
      // Win can start the native handoff just before the wheel arrives. Keep
      // that first pose stationary until the compositor acknowledges it.
      const arming = pan?.areas || (!navigating && el.dataset.win);
      const presented = deferred ? undefined : frames.presenting(arming ? 300 : 64);
      try {
        if (deferred) {
          await afterPaint(1);
          if (dirty && (!el.dataset.navigating || document.hidden)) return;
        } else if (entering && !pan) {
          // Let the stationary handoff paint. Submit a changed pointer position immediately.
          await scheduler?.yield?.();
        }
        if (disposed) return;
        // Keep the last labels over their cutouts until the compositor has
        // presented a frame with the underlying clients filled in.
        if (bearingMask) setRetainBearings(true);
        const result = await bridge.syncWindows!(items, thumbnails, projection);
        if (!disposed && !bearingMask) setRetainBearings(false);
        if (!disposed) el.toggleAttribute("data-native-viewport", !!result.tracking);
        if (!disposed) el.toggleAttribute("data-native-marquee", !!result.marquee);
        software = !!result.softwareCompositing;
        if (pan && widgets && !disposed) {
          const moving = widgets.scaling ? el.dataset.scaling : el.dataset.panning;
          const covered = !!result.panning && tracking && !!moving;
          widgets.show(covered);
          if (covered && pan.areas) {
            // Paint the mask while the native copy is still stationary.
            await afterPaint(transferPaints());
            if (disposed) return;
          }
          frames.nativeDrag(!!result.panning && !!el.dataset.panning && !widgets.scaling, software);
          if (!result.panning) widgets = undefined;
          else handBack();
        }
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
          const { unavailable, mirrored = [], placeholders = [], miniatures = [], projectedMarks = [], projectedLabels = [],
            projectedStrips = [], outlines = [] } = result;
          setSurfaces(current => sameIds(current.unavailable, unavailable) && sameIds(current.mirrored, mirrored) &&
            sameIds(current.placeholders, placeholders) && sameIds(current.miniatures, miniatures) &&
            sameIds(current.projectedMarks, projectedMarks) && sameIds(current.projectedLabels, projectedLabels) &&
            sameIds(current.projectedStrips, projectedStrips) && sameIds(current.outlines, outlines)
            ? current : { unavailable, mirrored, placeholders, miniatures, projectedMarks, projectedLabels, projectedStrips, outlines });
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
          setRetainBearings(false);
          widgets?.show(false);
          widgets = undefined;
          frames.nativeDrag(false);
          el.removeAttribute("data-native-viewport");
          el.removeAttribute("data-native-marquee");
          error.current(describeNativeFailure(cause));
          clearTimeout(retry);
          retry = setTimeout(schedule, 1000);
        }
      } finally {
        // Present any newly queued pose before releasing the camera clock. A Win press
        // and its first wheel event can arrive in the same display frame.
        busy = false;
        if (dirty && !disposed) flush();
        // On pointer-down hand off the stationary windows before committing
        // a translated pose. Keep only the newest pointer position while arming.
        if (presented && gesture && entering && !pan?.areas && !disposed) requestAnimationFrame(presented);
        else presented?.();
      }
    };
    function schedule() {
      dirty = true;
      if (!busy && !frame && !disposed) frame = requestAnimationFrame(() => void sync());
    }
    // Coalesce intermediate poses while a native update is still in flight.
    function flush() {
      dirty = true;
      if (releasePaint && (dismissing ? el.dataset.navigating || document.hidden : !el.dataset.navigating)) releasePaint();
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
      frames.nativeDrag(false);
      el.removeAttribute("data-native-viewport");
      el.removeAttribute("data-native-marquee");
      widgets?.show(false);
      cancelAnimationFrame(finishPan);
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
  return { ...surfaces, refresh, retainBearings: hasWindows && retainBearings };
}

function sameIds(a: string[], b: string[]) {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}
