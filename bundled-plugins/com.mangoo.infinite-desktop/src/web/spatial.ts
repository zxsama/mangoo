import {
  box, clamp, fit, GAP, heads, indexCards, intersects, isApplication, makeCard, placeWindows,
  onCanvas, rectOf, screen, world, type Card, type MapCorner, type Point, type Scene, type View
} from "./layout.ts";
import type { DesktopRect } from "./bridge.ts";
import { mapDimensions } from "./mapProjection.ts";
import { intersection } from "./panSurfaces.ts";

type Size = Pick<DesktopRect, "width" | "height">;
const mid = (r: DesktopRect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
const center = (size: Size) => ({ x: size.width / 2, y: size.height / 2 });

/** Use the free part of the group header when a neighbouring window overlaps it. */
export function groupHeaderSlot(band: DesktopRect, neighbours: DesktopRect[], zoom: number) {
  const end = band.x + band.width;
  let start = band.x;
  let best = { offset: 0, width: 0 };
  for (const card of [...neighbours].sort((a, b) => a.x - b.x)) {
    if (card.y + card.height <= band.y || card.y >= band.y + band.height) continue;
    const width = Math.min(card.x, end) - start;
    if (width > best.width) best = { offset: start - band.x, width };
    if (width * zoom >= 180) return best;
    start = Math.max(start, card.x + card.width);
    if (start >= end) break;
  }
  if (end - start > best.width) best = { offset: start - band.x, width: end - start };
  return best.width * zoom >= 28 ? best : { offset: 0, width: band.width };
}

/** Paint order breaks ties, including the case of two overlapping windows. */
export function nearestCard(items: Card[], point: Point) {
  let distance = Infinity, target: Card | undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const card = items[i];
    const rect = rectOf(card);
    const x = Math.max(0, rect.x - point.x, point.x - rect.x - rect.width);
    const y = Math.max(0, rect.y - point.y, point.y - rect.y - rect.height);
    const d = x * x + y * y;
    if (d === 0) return card;
    if (d < distance) { distance = d; target = card; }
  }
  return target;
}

export function nativeView(card: Card, size: Size) {
  const point = mid(rectOf(card));
  return { x: point.x - size.width / 2, y: point.y - size.height / 2, zoom: 1 };
}

export function waypointName(title: string) {
  if (!/^(?:[a-z]:\\|\\\\)/i.test(title)) return title;
  const path = title.replace(/\\+$/, "");
  const last = path.lastIndexOf("\\");
  return last < 0 ? title : path.slice(last + 1);
}

/** A label stays inside its visible window. Reserve the navigation controls in screen pixels. */
export function waypointLayout(view: View & Size, bearings: DesktopRect[], map?: MapCorner, dock = false, position?: Point | null) {
  const size = { width: view.width * view.zoom, height: view.height * view.zoom };
  const reserved = [...bearings];
  if (map) {
    const panel = mapDimensions(size);
    reserved.push({ ...panel,
      x: position?.x ?? (map.endsWith("right") ? size.width - panel.width - 14 : 14),
      y: position?.y ?? (map.startsWith("bottom") ? size.height - panel.height - 12 : 12) });
  }
  if (dock) reserved.push({ x: 0, y: size.height - 68, width: size.width, height: 68 });
  reserved.sort((a, b) => b.y - a.y);
  return (bounds: DesktopRect) => {
    const box = intersection(bounds, view);
    if (!box) return;
    const height = box.height * view.zoom, width = Math.min(208, box.width * view.zoom - 12);
    if (height < 26 || width < 22) return;
    const top = screen(view, box);
    const x = top.x + box.width * view.zoom / 2;
    let y = top.y + height - Math.min(height / 2, 23);
    const reach = (width < 86 ? 22 : width) / 2 + 6;
    for (const rect of reserved) {
      if (rect.x >= x + reach || rect.x + rect.width <= x - reach || rect.y >= y + 19 || rect.y + rect.height <= y - 19) continue;
      y = rect.y - 19;
    }
    if (y < top.y + 13) return;
    return { left: box.x - bounds.x + box.width / 2, top: box.y - bounds.y + (y - top.y) / view.zoom, width };
  };
}

type Destination = {
  card: Card; group?: Card[]; label: string; angle: number; distance: number;
};
type Bearing = DesktopRect & Destination;
type Ray = Destination & { dx: number; dy: number; order: number };
const separateLabels = 8;

function reserveSlots(slots: Point[], targets: Ray[], previous: Bearing[], width: number, height: number) {
  const placed: Bearing[] = [];
  if (!previous.length || targets.length <= separateLabels ||
      previous[0].width !== width || previous[0].height !== height) return placed;
  // Keep nearby directions still while another window enters or leaves the view.
  const key = (p: Destination) => p.group ? "group:" + p.card.bundle : "card:" + p.card.id;
  const cell = (p: Point) => p.x + ":" + p.y;
  const before = new Map(previous.map(p => [key(p), p]));
  const free = new Set(slots.map(cell));
  for (const target of targets) {
    const old = before.get(key(target));
    if (!old || Math.round(old.angle * 8) !== Math.round(target.angle * 8) || !free.delete(cell(old))) continue;
    const { card, group, label, angle, distance } = target;
    placed[target.order] = { card, group, label, angle, distance, x: old.x, y: old.y, width, height };
  }
  let count = 0;
  for (const slot of slots) if (free.has(cell(slot))) slots[count++] = slot;
  slots.length = count;
  return placed;
}

/** Adjacent destinations can share a single glass surface and one native cutout. */
export function bearingPanels(labels: Bearing[]) {
  type Panel = DesktopRect & { labels: Bearing[] };
  let panels: Panel[] = labels.map(item => ({
    x: item.x, y: item.y, width: item.width, height: item.height, labels: [item]
  }));
  if (labels.length <= separateLabels) return panels;
  for (const vertical of [true, false]) {
    const [at, line, length, span] = vertical ? ["y", "x", "height", "width"] as const : ["x", "y", "width", "height"] as const;
    const gap = Math.min(vertical ? 14 : 42, labels[0][length] - 1);
    panels.sort((a, b) => a[line] - b[line] || a[at] - b[at]);
    const merged: Panel[] = [];
    for (const p of panels) {
      const prev = merged.at(-1);
      if (prev && prev[line] === p[line] && prev[span] === p[span] && p[at] - (prev[at] + prev[length]) <= gap) {
        prev[length] = p[at] + p[length] - prev[at];
        prev.labels.push(...p.labels);
      } else merged.push(p);
    }
    panels = merged;
  }
  return panels;
}

/** Keep a free slot for each remaining label, even if every ray hits the same edge. */
function bearingSlots(size: Size, count: number, avoid?: DesktopRect) {
  let width = Math.min(168, Math.max(100, Math.floor(size.width * .24)));
  let height = 32, gap = 6;
  for (;;) {
    const columns = Math.floor((size.width + gap) / (width + gap));
    const rows = Math.floor((size.height + gap) / (height + gap));
    const slots: Point[] = [];
    for (let row = 0; row < rows; row++) {
      const y = 12 + Math.round((size.height - height) * (rows > 1 ? row / (rows - 1) : .5));
      for (let col = 0; col < columns; col++) {
        const x = 12 + Math.round((size.width - width) * (columns > 1 ? col / (columns - 1) : .5));
        if (!avoid || !intersects({ x, y, width, height }, avoid)) slots.push({ x, y });
      }
    }
    if (slots.length >= count || (width === 1 && height === 1)) return { slots, width, height, gap };
    width = Math.max(1, Math.floor(width * .83));
    height = Math.max(1, Math.floor(height * .90));
    gap = Math.max(0, gap - 1);
  }
}

/** A displaced label keeps the actual angle to its destination. */
export function offscreenTargets(items: Card[], viewport: DesktopRect, size: Size, map?: MapCorner, dock = false,
  position?: Point | null, previous: Bearing[] = []): Bearing[] {
  const available = { width: size.width - 24, height: size.height - 24 - (dock ? 68 : 0) };
  if (available.width < 60 || available.height < 32) return [];
  const origin = mid(viewport), half = center(size);
  const groups = new Map<string, Card[]>();
  const targets: Ray[] = [];
  function add(card: Card, rect: DesktopRect, label: string, group?: Card[]) {
    if (intersection(viewport, rect)) return;
    const point = mid(rect);
    const dx = point.x - origin.x, dy = point.y - origin.y;
    targets.push({ card, group, label, dx, dy, angle: Math.atan2(dy, dx), distance: dx * dx + dy * dy, order: targets.length });
  }
  for (const card of items) {
    add(card, rectOf(card), card.name);
    if (!card.bundle) continue;
    if (!groups.has(card.bundle)) groups.set(card.bundle, []);
    groups.get(card.bundle)!.push(card);
  }
  let number = 0;
  for (const group of groups.values()) {
    number++;
    add(group[0], box(group.map(rectOf)), group[0].bundleName || "编组 " + number, group);
  }
  if (!targets.length) return [];
  const panel = mapDimensions(size);
  const avoid = map && available.width > panel.width + 12 ? {
    x: (position?.x ?? (map.endsWith("right") ? size.width - panel.width - 14 : 14)) - 6,
    y: (position?.y ?? (map.startsWith("bottom") ? size.height - panel.height - 12 : 12)) - 6,
    width: panel.width + 12, height: panel.height + 12
  } : undefined;
  const { slots, width, height, gap } = bearingSlots(available, targets.length, avoid);
  const placed = reserveSlots(slots, targets, previous, width, height);
  const overlaps = (a: Point, b: Point) => Math.abs(a.x - b.x) < width + gap && Math.abs(a.y - b.y) < height + gap;
  const right = half.x - width / 2 - 12, bottom = half.y - height / 2 - 12;
  const pending = targets.filter(t => !placed[t.order]).sort((a, b) => a.distance - b.distance);
  for (const [index, { dx, dy, order, ...target }] of pending.entries()) {
    const ax = Math.abs(dx), ay = Math.abs(dy);
    const vertical = dy > 0 && dock ? Math.max(0, bottom - 68) : bottom;
    let t = Math.min(ax ? right / ax : Infinity, ay ? vertical / ay : Infinity);
    if (avoid) {
      const x = half.x + t * dx, y = half.y + t * dy;
      if (x + width / 2 > avoid.x && x - width / 2 < avoid.x + avoid.width &&
          y + height / 2 > avoid.y && y - height / 2 < avoid.y + avoid.height) {
        const entryX = dx ? (avoid.x + (dx > 0 ? -width / 2 : avoid.width + width / 2) - half.x) / dx : 0;
        const entryY = dy ? (avoid.y + (dy > 0 ? -height / 2 : avoid.height + height / 2) - half.y) / dy : 0;
        t = Math.max(entryX, entryY) * (1 - 1e-10);
      }
    }
    const ideal = { x: half.x + dx * t - width / 2, y: half.y + dy * t - height / 2 };
    let point = ideal;
    const room = slots.length - (pending.length - index);
    if (targets.length <= separateLabels && room >= 3 && t > 0 && ideal.y + height <= available.height + 12.01 &&
        !placed.some(p => overlaps(ideal, p)) && (!avoid || !intersects({ ...ideal, width, height }, avoid))) {
      // At most four grid cells intersect a free-positioned label.
      for (let i = slots.length - 1; i >= 0; i--) if (overlaps(ideal, slots[i])) slots.splice(i, 1);
    } else if (slots.length) {
      let best = 0, score = Infinity;
      for (let i = 0; i < slots.length; i++) {
        const x = slots[i].x - ideal.x, y = slots[i].y - ideal.y;
        const distance = x * x + y * y + 2 * (x * dx + y * dy) ** 2 / target.distance;
        if (distance < score) { score = distance; best = i; }
      }
      point = slots.splice(best, 1)[0];
    }
    placed[order] = { ...target, ...point, width, height };
  }
  return placed;
}

/** A built-in library card has no native handle, registered target or second session. */
export function withLibrary(scene: Scene, size: Size): Scene {
  if (scene.cards.some(c => c.kind === "library")) return scene;
  const at = world(scene.view, center(size));
  const wide = size.width >= 2220;
  const library = { ...makeCard("library", "Mangoo", at),
    width: wide ? 1480 : 1080, height: wide ? 920 : 720 };
  const launcher = scene.cards[0];
  if (scene.cards.length === 1 && launcher.kind === "launcher" && launcher.name === "启动区" && !launcher.tiles?.length &&
      !launcher.pinned && !launcher.collapsed && launcher.x === 32 && launcher.y === 32 &&
      launcher.width === 348 && launcher.height === 216 && scene.view.x === 0 && scene.view.y === 0 && scene.view.zoom === 1) {
    // Keep library text at native scale. On short displays the spare space below
    // the launcher also leaves the lower right corner free for the map.
    const width = size.width - 48, height = size.height - 48;
    const beside = wide || (height < library.height + GAP + launcher.height && width >= 920 + GAP + 260);
    const tools = { ...launcher };
    if (beside) tools.width = clamp(width - library.width - GAP, 260, launcher.width);
    else if (height < 560 + GAP + tools.height) tools.collapsed = true;
    const main = {
      ...library,
      x: tools.x + (wide ? tools.width + GAP : 0),
      y: tools.y,
      width: clamp(width - (beside ? tools.width + GAP : 0), 800, library.width),
      height: clamp(height - (beside ? 0 : rectOf(tools).height + GAP), 520, library.height)
    };
    if (!beside) tools.y += main.height + GAP;
    else if (!wide) tools.x += main.width + GAP;
    const cards = [tools, main];
    return { cards, view: fit(cards.map(rectOf), size.width, size.height) };
  }
  const [card] = placeWindows([library], scene.cards, size, at, true);
  const cards = [...scene.cards, card];
  return { cards, view: scene.view };
}

export function directionalTarget(scene: Scene, size: Size, selected: string | undefined, key: string) {
  const items = heads(scene.cards.filter(onCanvas));
  const active = items.find(c => c.id === selected);
  const from = active ? mid(rectOf(active)) : world(scene.view, center(size));
  const horizontal = key === "ArrowRight" || key === "ArrowLeft";
  const sign = key === "ArrowRight" || key === "ArrowDown" ? 1 : -1;
  let best: Card | undefined, score = Infinity;
  for (const card of items) {
    if (card === active) continue;
    const r = rectOf(card), to = mid(r);
    const along = sign * (horizontal ? to.x - from.x : to.y - from.y);
    if (along <= 0) continue;
    const across = Math.abs(horizontal ? to.y - from.y : to.x - from.x);
    // Prefer a neighbour in the same row or column over a close diagonal.
    const offset = Math.max(0, across - (horizontal ? r.height : r.width) / 2);
    const distance = Math.hypot(along, across) + 2 * offset;
    if (distance < score) { best = card; score = distance; }
  }
  return best;
}

function visibleUnits(scene: Scene, size: Size) {
  const { view, cards } = scene;
  const viewport = { x: view.x, y: view.y, width: size.width / view.zoom, height: size.height / view.zoom };
  const units = new Map<string, Card[]>();
  for (const card of cards) {
    if (card.screenFixed) continue;
    const key = card.bundle ?? card.group ?? card.stack ?? card.id;
    const items = units.get(key);
    if (items) items.push(card);
    else units.set(key, [card]);
  }
  const moving: { items: Card[]; bounds: DesktopRect }[] = [];
  const staticCards: Card[] = [];
  for (const items of units.values()) {
    const visible = heads(items.filter(onCanvas));
    if (items.some(c => c.pinned) || !visible.some(c => isApplication(c) && intersects(rectOf(c), viewport))) {
      staticCards.push(...visible);
    } else moving.push({ items, bounds: box(visible.map(rectOf)) });
  }
  return { moving, staticCards };
}

export function canArrangeVisible(scene: Scene, size: Size) {
  return visibleUnits(scene, size).moving.length >= 2;
}

/** Stacks, tilings and free groups move as units. Other objects keep their space. */
export function arrangeVisible(scene: Scene, size: Size): Scene {
  const { moving, staticCards } = visibleUnits(scene, size);
  if (moving.length < 2) return scene;
  moving.sort((a,b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x);
  const avoid = indexCards(staticCards);
  // Round to whole columns before wrapping. In particular, two landscape
  // editors usually fit side by side on a widescreen monitor.
  const width = moving.reduce((sum, { bounds }) => sum + bounds.width + GAP, 0) / moving.length;
  const tall = moving.reduce((sum, { bounds }) => sum + bounds.height + GAP, 0) / moving.length;
  let columns = 1, bestScale = 0;
  for (let count = 1; count <= moving.length; count++) {
    const scale = Math.min(size.width / (width * count), size.height / (tall * Math.ceil(moving.length / count)));
    if (scale > bestScale) { columns = count; bestScale = scale; }
  }
  const top = Math.min(...moving.map(u => u.bounds.y));
  const left = Math.min(...moving.map(u => u.bounds.x));
  const shifts = new Map<Card, Point>();
  const placed: DesktopRect[] = [];
  let x = left, y = top, height = 0, column = 0;
  for (const { items, bounds } of moving) {
    if (column === columns) {
      x = left;
      y += height + GAP;
      height = 0;
      column = 0;
    }
    let obstacles = avoid({ ...bounds, x, y });
    while (obstacles.length) {
      x = Math.max(...obstacles.map(c => c.x + rectOf(c).width)) + GAP;
      obstacles = avoid({ ...bounds, x, y });
    }
    const shift = { x: x - bounds.x, y: y - bounds.y };
    for (const item of items) shifts.set(item, shift);
    placed.push({ ...bounds, x, y });
    height = Math.max(height, bounds.height);
    x += bounds.width + GAP;
    column++;
  }
  return { cards: scene.cards.map(c => {
    const d = shifts.get(c);
    return d ? { ...c, x: c.x + d.x, y: c.y + d.y } : c;
  }), view: fit(placed, size.width, size.height, 1) };
}
