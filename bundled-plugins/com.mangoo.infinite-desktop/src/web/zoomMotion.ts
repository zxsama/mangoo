import { dotGrid, world, zoomAt, ZOOM_MAX, ZOOM_MIN, type Point, type Size, type View } from "./layout.ts";

/** The map can be zoomed without holding a modifier. */
export const WHEEL_IDLE_MS = 210;

/** Keep discrete wheel notches immediate. Group a trackpad's fine deltas into steps. */
export function wheelNavigation() {
  let accumulated = 0, last = -Infinity, lastStep = -Infinity;
  return (pixels: number, time: number) => {
    if (!pixels || !Number.isFinite(pixels)) return 0;
    if (time - last > 155 || pixels * accumulated < 0) accumulated = 0;
    last = time;
    accumulated += pixels;
    if (Math.abs(pixels) < 48 && (Math.abs(accumulated) < 42 || time - lastStep < 135)) return 0;
    lastStep = time;
    accumulated = 0;
    return Math.sign(pixels);
  };
}

// Quantize one shared translation, never each window independently. The
// logical camera stays precise for wheel anchors, interpolation and storage.
export function displayView(view: View, pixelRatio: number, scaling = false) {
  // During a scale change the origin and the anchor move by different
  // fractions of a pixel. Only the final projected edges should be rounded.
  if (scaling && view.zoom !== 1) return view;
  const unit = view.zoom * pixelRatio;
  return { x: Math.round(view.x * unit) / unit, y: Math.round(view.y * unit) / unit, zoom: view.zoom };
}

/** Every detent moves the canvas, including those close to native resolution. */
export function wheelTarget(zoom: number, deltaY: number) {
  if (!Number.isFinite(deltaY) || !deltaY) return zoom;
  const next = zoom * Math.exp(-Math.max(-500, Math.min(500, deltaY)) * .002);
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, next));
}

/** Wheel gestures are temporary. Commands such as Fit and +/- set a persistent scale. */
export function releasedView(view: View, anchor: Point, viewport: Size, focus = world(view, anchor)): View {
  if (view.zoom >= 1 - 1e-8) return view.zoom === 1 ? view : zoomAt(view, anchor, 1);
  return { x: focus.x - viewport.width / 2, y: focus.y - viewport.height / 2, zoom: 1 };
}

export function jumpDuration(from: View, to: View, viewport: { width: number; height: number }) {
  if (from.zoom !== to.zoom) return 230;
  const distance = Math.hypot((to.x - from.x) / Math.max(1, viewport.width),
    (to.y - from.y) / Math.max(1, viewport.height)) * from.zoom;
  return 180 + Math.min(180, 130 * Math.sqrt(distance));
}

export function cameraFrame(from: View, to: View, t: number, flight: boolean, returning = false): View {
  if (t <= 0) return from;
  if (t >= 1) return to;
  // Ease out immediately for wheel input, accelerate and brake on a jump.
  let k = flight ? t * t * (3 - 2 * t) : t * (2 - t);
  // Space large returns evenly in octaves, then apply that progress to the span.
  if (returning && Math.abs(from.zoom - to.zoom) > 1e-6) {
    const ratio = from.zoom / to.zoom;
    k = (ratio ** k - 1) / (ratio - 1);
  }
  // Interpolating the world-space span, not the scale itself, keeps the
  // world point under a wheel gesture stationary on *every* displayed frame.
  return {
    x: from.x + (to.x - from.x) * k,
    y: from.y + (to.y - from.y) * k,
    zoom: from.zoom === to.zoom ? from.zoom : 1 / ((1 - k) / from.zoom + k / to.zoom)
  };
}

/** Bring in the next grid before the octave change, keeping both lattices aligned. */
export function dotLayers(view: View) {
  const grid = dotGrid(view);
  const level = Math.floor(Math.log2(view.zoom));
  const t = Math.max(0, (grid.pitch - 36) / 12);
  const mix = t * t * (3 - 2 * t);
  const layers = [{ ...grid, level, opacity: 1 - mix }];
  if (mix > 0) {
    const pitch = grid.pitch / 2;
    layers.push({ level: level + 1, pitch, x: grid.x % pitch, y: grid.y % pitch, opacity: mix });
  }
  return layers;
}
