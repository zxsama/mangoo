import type { DesktopRect } from "./bridge.ts";
import type { MapCorner, Point } from "./layout.ts";

type Size = Pick<DesktopRect, "width" | "height">;
type Reference = Size & { scale: number; world(left: number, top: number): Point };
export const mapSize = { width: 216, height: 122 };

export function mapDimensions(size: Size) {
  if (size.width < 960 || size.height < 630) return { width: 158, height: 88 };
  return mapSize;
}

export function nearestCorner(center: Point, canvas: Size): MapCorner {
  return `${center.y < canvas.height / 2 ? "top" : "bottom"}-${center.x < canvas.width / 2 ? "left" : "right"}`;
}

/** Letterbox the world without changing aspect ratio. Input and output use the same origin. */
export function mapProjection(bounds: DesktopRect, { width, height }: Size = mapSize, reference?: Reference) {
  const previous = reference?.width === width && reference.height === height ? reference : undefined;
  const fit = (inset: number) => Math.min(
    (width - inset * 2) / Math.max(1, bounds.width),
    (height - inset * 2) / Math.max(1, bounds.height)
  );
  // Leave room for the viewport to travel. At the edge move only by the
  // overflow, then zoom out if both opposing edges are constrained.
  const preferred = fit(height * .12);
  const edge = 2;
  const scale = previous ? Math.max(preferred * .75, Math.min(previous.scale, fit(edge))) : preferred;
  const center = previous?.world(width / 2, height / 2);
  function origin(start: number, length: number, pixels: number, anchor?: number) {
    if (anchor === undefined) return start + (length - pixels / scale) / 2;
    const low = start + length - (pixels - edge) / scale, high = start - edge / scale;
    return Math.max(low, Math.min(high, anchor - pixels / (2 * scale)));
  }
  const x = origin(bounds.x, bounds.width, width, center?.x);
  const y = origin(bounds.y, bounds.height, height, center?.y);
  const cx = x + width / (2 * scale), cy = y + height / (2 * scale);
  return {
    scale, width, height,
    viewBox: [x, y, width / scale, height / scale].join(" "),
    world: (left: number, top: number) => ({
      x: cx + (left - width / 2) / scale, y: cy + (top - height / 2) / scale
    }),
    position: (rect: DesktopRect) => ({
      left: width / 2 + (rect.x - cx) * scale - Math.max(0, 2 - rect.width * scale) / 2,
      top: height / 2 + (rect.y - cy) * scale - Math.max(0, 2 - rect.height * scale) / 2,
      width: Math.max(2, rect.width * scale), height: Math.max(2, rect.height * scale)
    })
  };
}

/** Prefer exact hits in paint order, then offer a small target for distant specks. */
export function mapHit(rects: DesktopRect[], point: Point, scale: number, icons?: ReadonlyMap<number, string>) {
  let nearby = -1;
  let distance = 4 / scale;
  for (let i = rects.length - 1; i >= 0; i--) {
    if (icons?.has(i)) continue;
    const r = rects[i];
    const dx = Math.max(0, r.x - point.x, point.x - r.x - r.width);
    const dy = Math.max(0, r.y - point.y, point.y - r.y - r.height);
    if (!dx && !dy) return i;
    const d = Math.hypot(dx, dy);
    if (d < distance) { nearby = i; distance = d; }
  }
  return nearby;
}
