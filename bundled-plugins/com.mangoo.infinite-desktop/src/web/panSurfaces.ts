import type { DesktopRect, PanSurface } from "./bridge.ts";

export const rectangle = ({ x, y, width, height }: DesktopRect): DesktopRect => ({ x, y, width, height });
export function intersection(a: DesktopRect, b: DesktopRect): DesktopRect | null {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

export function cuts(above: DesktopRect[], clip: DesktopRect) {
  // Preserve original corners without allocating an intersection per pair.
  const right = clip.x + clip.width, bottom = clip.y + clip.height;
  return above.filter(r => r.width > 0 && r.height > 0 && r.x < right && r.y < bottom &&
    r.x + r.width > clip.x && r.y + r.height > clip.y);
}

// Only transfer pixels already painted by the workspace. Portions originally
// behind the map or outside the viewport stay live when the pan reveals them.
export function uncovered(area: DesktopRect, cuts: DesktopRect[]) {
  let parts = [area];
  for (const cover of cuts) {
    const next: DesktopRect[] = [];
    for (const part of parts) {
      const hit = intersection(part, cover);
      if (!hit) { next.push(part); continue; }
      const { x, y, width, height } = part;
      const right = hit.x + hit.width, bottom = hit.y + hit.height;
      if (y < hit.y) next.push({ x, y, width, height: hit.y - y });
      if (bottom < y + height) next.push({ x, y: bottom, width, height: y + height - bottom });
      if (x < hit.x) next.push({ x, y: hit.y, width: hit.x - x, height: hit.height });
      if (right < x + width) next.push({ x: right, y: hit.y, width: x + width - right, height: hit.height });
    }
    if (next.length > 96) return [];
    parts = next;
  }
  return parts.filter(r => r.width >= 2 && r.height >= 2);
}

export class WidgetPan {
  private x: number;
  private y: number;
  private zoom: number;
  private scale = window.devicePixelRatio;
  private areas: DesktopRect[] = [];
  private masks = new Map<HTMLElement, string>();
  private visible = false;
  private canvas: HTMLElement;
  readonly scaling: boolean;
  constructor(canvas: HTMLElement, scaling = false) {
    this.canvas = canvas;
    this.scaling = scaling;
    this.x = Number(canvas.dataset.panX);
    this.y = Number(canvas.dataset.panY);
    this.zoom = Number(canvas.dataset.zoom);
  }
  include(card: HTMLElement, bounds: DesktopRect, viewport: DesktopRect, above: DesktopRect[]) {
    const area = intersection(bounds, viewport);
    if (!area) return;
    const parts = uncovered(area, cuts(above, area));
    if (!parts.length || this.areas.length + parts.length > 96) return;
    this.areas.push(...parts);
    // A visual mask leaves the card available for Win + click even before
    // the animation settles. Exclude only the disjoint, projected fragments.
    const first = parts[0];
    if (first.width === bounds.width && first.height === bounds.height) {
      this.masks.set(card, "linear-gradient(transparent 0 0)");
      return;
    }
    const opaque = "linear-gradient(black 0 0)";
    const cells = parts.map(r => {
      const x = (r.x - bounds.x) / this.zoom, y = (r.y - bounds.y) / this.zoom;
      return `${opaque} ${x}px ${y}px / ${r.width / this.zoom}px ${r.height / this.zoom}px no-repeat exclude`;
    });
    this.masks.set(card, [...cells, opaque].join(", "));
  }
  frame(blockers: DesktopRect[], starting: boolean): PanSurface | undefined {
    const { panX, panY, zoom } = this.canvas.dataset;
    if (!this.areas.length || blockers.length > 128 || this.scale !== window.devicePixelRatio ||
      !panX || !panY || !zoom || (!this.scaling && this.zoom !== Number(zoom))) return;
    const next = Number(zoom);
    const ratio = next / this.zoom;
    const origin = ratio === 1 ? null : this.canvas.getBoundingClientRect();
    return { dx: (this.x - Number(panX)) * next + (1 - ratio) * (origin?.left ?? 0),
      dy: (this.y - Number(panY)) * next + (1 - ratio) * (origin?.top ?? 0),
      scale: this.scaling ? ratio : undefined,
      areas: starting ? this.areas : undefined, blockers };
  }
  show(value: boolean) {
    if (this.visible === value) return;
    this.visible = value;
    for (const [card, mask] of this.masks) card.style.mask = value ? mask : "";
  }
}
