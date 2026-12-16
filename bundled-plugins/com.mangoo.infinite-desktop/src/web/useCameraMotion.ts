import { useLayoutEffect, useReducer, useRef, type MutableRefObject } from "react";
import { heads, onCanvas, world, zoomAt, type Point, type Scene, type View } from "./layout.ts";
import { nearestCard, nativeView } from "./spatial.ts";
import { cameraFrame, jumpDuration, releasedView, wheelTarget, WHEEL_IDLE_MS } from "./zoomMotion.ts";
import type { SurfaceFrames } from "./surfaceFrames.ts";

const duration = { wheel: 112, fine: 52, step: 125 };
type Motion = keyof typeof duration | "jump" | "return";
interface Flight {
  from: View;
  to: View;
  visible: View;
  started: number;
  updated: number;
  length: number;
  kind: Motion;
  returnAnchor?: Point;
}
type Modifier = "Meta" | "Win";
interface Gesture {
  base: View;
  target: View;
  anchor: Point;
  focus?: Point;
  modifier?: Modifier;
  ending: boolean;
  paused?: boolean;
  menu?: boolean;
}
export interface CameraControls {
  zoomCanvas?: MutableRefObject<((factor: number | "reset") => void) | null>;
  flyTo?: MutableRefObject<((view: View) => void) | null>;
  showScale?: MutableRefObject<((percent: number | null) => void) | null>;
}
const same = (a: View, b: View) => a.zoom === b.zoom && a.x === b.x && a.y === b.y;

export function useCameraMotion(props: CameraControls & {
  scene: Scene;
  menuOpen: boolean;
  navigate(view: View): void;
  size: { width: number; height: number };
  maximizedId: string | null;
  working: string | null;
  disabled: boolean;
}, frames: SurfaceFrames) {
  const latest = useRef(props);
  latest.current = props;
  const motion = useRef<Flight | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const idle = useRef(0);
  const keys = useRef(new Set<string>());
  const [, paint] = useReducer((x: number) => x + 1, 0);
  const { zoomCanvas, flyTo, showScale } = props;
  const destination = props.scene.view;
  const pending = gesture.current;
  const current = motion.current;
  const interrupted = !!props.maximizedId || !!props.working ||
    (pending ? !same(pending.base, destination) : !!current && !same(current.to, destination));
  const view = interrupted ? destination : current?.visible ?? pending?.target ?? destination;
  const animating = !interrupted && !!(current || pending);
  const scaling = animating && (!!current && current.from.zoom !== current.to.zoom ||
    !!pending && !pending.paused && pending.base.zoom !== pending.target.zoom);
  const zoomPreview = animating && !props.disabled && (pending
    ? pending.modifier === "Win" && pending.base.zoom === 1
    : current?.kind === "return" && current.to.zoom === 1);

  function stop() {
    clearTimeout(idle.current);
    frames.cancel("camera");
    motion.current = null;
    gesture.current = null;
  }
  useLayoutEffect(() => {
    if (interrupted) stop();
    else if (pending && props.menuOpen && pending.modifier && !pending.menu) {
      pending.target = pose();
      pending.menu = true;
      pending.ending = false;
      pending.focus = world(pending.target, pending.anchor);
      frames.cancel("camera");
      motion.current = null;
      clearTimeout(idle.current);
      paint();
    } else if (pending?.menu && !props.disabled) {
      pending.menu = false;
      release();
    } else if (props.disabled && pending && !pending.menu) release();
  }, [interrupted, props.disabled, props.menuOpen, pending]);
  // Only the zoom readout needs frame-by-frame updates outside Canvas.
  const percent = animating ? Math.round(view.zoom * 100) : null;
  useLayoutEffect(() => { showScale?.current?.(percent); }, [percent, showScale]);

  // Commit the starting pose before scheduling the first scale change. The
  // native surfaces can then hand off at the same size as the library.
  useLayoutEffect(() => {
    if (motion.current && motion.current.visible === motion.current.from) frames.request("camera", tick);
  });

  function tick(time: number) {
    const flight = motion.current;
    if (!flight) return;
    time = Math.max(flight.updated, time);
    // Time spent handing off input is not camera travel. Keep a delayed
    // first wheel frame from skipping most of the interpolation.
    if (flight.from.zoom !== flight.to.zoom && flight.visible === flight.from)
      flight.started = Math.max(flight.started, time - 24);
    const t = flight.length ? (time - flight.started) / flight.length : 1;
    // Present the exact 1:1 destination before handing input back to the
    // native clients. The final easing step can span several pixels.
    const handoff = !gesture.current && flight.from.zoom !== 1 && flight.to.zoom === 1 && flight.visible !== flight.to;
    if (t >= 1 && !handoff) {
      motion.current = null;
      if (gesture.current?.ending) {
        release();
        return;
      }
    } else {
      flight.visible = cameraFrame(flight.from, flight.to, t, flight.kind === "jump" || flight.kind === "return", flight.kind === "return");
      flight.updated = time;
      frames.request("camera", tick);
    }
    paint();
  }
  function pose() {
    return motion.current?.visible ?? gesture.current?.target ?? latest.current.scene.view;
  }
  function animate(from: View, to: View, kind: Motion, returnAnchor?: Point) {
    const previous = motion.current;
    const now = performance.now();
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (same(from, to) || latest.current.working || (reduced && from.zoom === to.zoom)) {
      frames.cancel("camera");
      motion.current = null;
    } else {
      const continuing = previous && (kind === "wheel" || kind === "fine");
      const started = continuing ? Math.max(now - 24, previous.updated) : now;
      // Reduced motion still needs both endpoints, with no interpolation.
      const length = reduced ? 0 : kind === "jump" ? jumpDuration(from, to, latest.current.size) :
        kind === "return" ? 205 + Math.min(145, 50 * Math.abs(Math.log2(from.zoom))) : duration[kind];
      motion.current = { from, to, visible: from, started, updated: started, length, kind, returnAnchor };
      // Retarget the scheduled frame. High-resolution wheels can send
      // several deltas before a single refresh of the monitor.
      if (continuing) return;
    }
    paint();
  }
  function travel(to: View, kind: Motion = "jump", returnAnchor?: Point) {
    const from = pose();
    clearTimeout(idle.current);
    gesture.current = null;
    animate(from, to, kind, returnAnchor);
    latest.current.navigate(to);
  }
  function trackPointer(point: Point) {
    const g = gesture.current;
    if (g && !g.ending && !g.paused && !g.menu) g.anchor = point;
  }
  function release(modifier?: Modifier, point?: Point) {
    const g = gesture.current;
    if (!g || g.menu || (modifier && g.modifier !== modifier)) return;
    clearTimeout(idle.current);
    if (point) trackPointer(point);
    if (!g.paused && !g.focus) g.focus = world(pose(), g.anchor);
    // Even a quick tap must show the actual wheel movement before easing back.
    if (motion.current || g.paused) {
      g.ending = true;
      return;
    }
    const { scene, size } = latest.current;
    const target = g.modifier && g.target.zoom < 1 - 1e-8 && g.focus &&
      nearestCard(heads(scene.cards.filter(onCanvas)), g.focus);
    const end = target ? nativeView(target, size) : releasedView(g.target, g.anchor, size, g.focus);
    // A short excursion from 100% should not dirty the layout due to rounding.
    const original = g.base.zoom === end.zoom && Math.abs(g.base.x - end.x) < 1e-8 && Math.abs(g.base.y - end.y) < 1e-8;
    travel(original ? g.base : end, "return", g.anchor);
  }
  function wheel(point: Point, pixels: number, modifier?: Modifier) {
    if (!Number.isFinite(pixels) || !pixels) return;
    const from = pose();
    const scale = gesture.current?.target.zoom ?? from.zoom;
    const zoom = wheelTarget(scale, pixels);
    const target = zoom === scale && gesture.current ? gesture.current.target : zoomAt(from, point, zoom);
    // Keep intermediate magnifications local. A held modifier can outlive
    // the autosave debounce, especially when inspecting an application.
    gesture.current = { base: latest.current.scene.view, target, anchor: point, modifier, ending: false };
    if (motion.current?.to !== target) animate(from, target, Math.abs(pixels) <= 24 ? "fine" : "wheel");
    clearTimeout(idle.current);
    if (!modifier || (modifier !== "Win" && !keys.current.has(modifier)))
      idle.current = window.setTimeout(() => release(), WHEEL_IDLE_MS);
  }
  function interrupt() {
    if (!gesture.current && !motion.current) return;
    const position = pose();
    stop();
    latest.current.navigate(position);
    paint();
  }
  // Panning or arranging a window while inspecting the canvas must not
  // commit the temporary wheel scale to the saved scene.
  function beginDrag() {
    const flight = motion.current;
    if (flight?.returnAnchor) gesture.current = {
      base: flight.to, target: flight.visible, anchor: flight.returnAnchor, ending: true
    };
    const g = gesture.current;
    if (!g) return interrupt();
    g.target = pose();
    g.focus = undefined;
    g.paused = true;
    frames.cancel("camera");
    motion.current = null;
  }
  function endDrag(position?: View) {
    const g = gesture.current;
    if (!g?.paused) {
      if (position) latest.current.navigate(position);
      return;
    }
    g.paused = false;
    if (position) g.target = position;
    if (g.ending) release();
    else paint();
  }
  useLayoutEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.key === "Meta") keys.current.add(e.key);
    };
    const up = (e: KeyboardEvent) => {
      keys.current.delete(e.key);
      if (e.key === "Meta") release(e.key);
    };
    const blur = () => {
      keys.current.clear();
      if (gesture.current?.modifier !== "Win") release();
    };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    window.addEventListener("blur", blur);
    if (zoomCanvas) zoomCanvas.current = factor => {
      const { size, scene } = latest.current;
      const scale = factor === "reset" ? 1 : (gesture.current?.target.zoom ?? scene.view.zoom) * factor;
      travel(zoomAt(pose(), { x: size.width / 2, y: size.height / 2 },
        Math.abs(scale - 1) < 1e-9 ? 1 : scale), "step");
    };
    if (flyTo) flyTo.current = view => travel(view);
    return () => {
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
      window.removeEventListener("blur", blur);
      stop();
      if (zoomCanvas) zoomCanvas.current = null;
      if (flyTo) flyTo.current = null;
    };
  }, [zoomCanvas, flyTo, frames]);
  return { view, animating, scaling, tweening: !!current, jumping: current?.kind === "jump",
    zoomPreview, wheel, beginDrag, endDrag, release, trackPointer, travel };
}
