import {
  box, clamp, fit, GAP, heads, indexCards, intersects, isApplication, makeCard, placeWindows,
  onCanvas, rectOf, world, type Card, type Point, type Scene
} from "./layout.ts";
import type { DesktopRect } from "./bridge.ts";

type Size = Pick<DesktopRect, "width" | "height">;
const mid = (r: DesktopRect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
const center = (size: Size) => ({ x: size.width / 2, y: size.height / 2 });

/** At most one target per edge. Only used in hand mode, when native slots are parked. */
export function offscreenTargets(items: Card[], viewport: DesktopRect) {
  const origin = mid(viewport);
  const closest = new Map<"left" | "right" | "top" | "bottom", { card: Card; distance: number }>();
  for (const card of items) {
    const rect = rectOf(card);
    if (intersects(viewport, rect)) continue;
    const point = mid(rect);
    const dx = point.x - origin.x, dy = point.y - origin.y;
    const edge = Math.abs(dx) * viewport.height > Math.abs(dy) * viewport.width
      ? dx < 0 ? "left" : "right" : dy < 0 ? "top" : "bottom";
    const distance = dx * dx + dy * dy;
    if (distance < (closest.get(edge)?.distance ?? Infinity)) closest.set(edge, {card, distance});
  }
  return [...closest];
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
