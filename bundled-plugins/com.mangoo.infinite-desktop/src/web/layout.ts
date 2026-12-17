import type { DesktopRect, LaunchTarget } from "./bridge.ts";
import { mapDimensions } from "./mapProjection.ts";
import { validMedia, type MediaRef } from "./media.ts";

export type Point = { x: number; y: number };
export type View = Point & { zoom: number };
export type Arrangement = "row" | "column" | "grid" | "stack";
export type Edge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
export interface Tile {
  id: string;
  name: string;
  icon: string | null;
  color: string | null;
  target?: LaunchTarget;
  cardId?: string;
}
export interface Card extends DesktopRect {
  id: string;
  kind: "window" | "library" | "folder" | "launcher" | "media";
  name: string;
  app?: string;
  instanceKey?: string;
  autoReconnect?: boolean;
  automatic?: boolean;
  sourceTitle?: string;
  target?: LaunchTarget;
  media?: MediaRef;
  pinned: boolean;
  /** Screen-fixed windows store x/y in viewport pixels, outside the camera transform. */
  screenFixed?: boolean;
  /** A free group preserves the member positions and any internal tilings or stacks. */
  bundle?: string;
  bundleName?: string;
  bundleColor?: string;
  group?: string;
  stack?: string;
  tabOrder?: number;
  tiles?: Tile[];
  collapsed?: boolean;
}
export interface Scene {
  view: View;
  cards: Card[];
}
export interface Snapshot {
  id: string;
  name: string;
  scene: Scene;
}
export type MapCorner = "top-left" | "top-right" | "bottom-left" | "bottom-right";
export interface DesktopDocument {
  version: 1;
  showDots?: boolean;
  fullscreen?: boolean;
  mapOpen?: boolean;
  mapCorner?: MapCorner;
  autoCollect?: boolean;
  scene: Scene;
  active: string | null;
  snapshots: Snapshot[];
}

export const MIN_W = 200;
export const MIN_H = 136;
const WINDOW_W = 1080;
const WINDOW_H = 720;
export const WINDOW_TITLE_HEIGHT = 30;
const WORKING_W = 800;
const WORKING_H = 520 + WINDOW_TITLE_HEIGHT;
export const GAP = 12;
export const ZOOM_MIN = 0.05;
export const ZOOM_MAX = 4;
export const uid = () => crypto.randomUUID();
export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
export const labelOf = (value: string, fallback: string) => value.trim().slice(0, 240) || fallback;

export function makeCard(kind: Card["kind"], name: string, at: Point): Card {
  return {
    id: uid(),
    kind,
    name: labelOf(name, "窗口"),
    x: at.x,
    y: at.y,
    width: kind === "window" ? WINDOW_W : kind === "launcher" ? 348 : 320,
    height: kind === "window" ? WINDOW_H : kind === "launcher" ? 216 : 168,
    pinned: false,
    ...(kind === "launcher" ? { tiles: [] } : {})
  };
}
export function emptyDocument(): DesktopDocument {
  return {
    version: 1,
    active: null,
    snapshots: [],
    scene: { view: { x: 0, y: 0, zoom: 1 }, cards: [makeCard("launcher", "启动区", { x: 32, y: 32 })] }
  };
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object";
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1e9;
const string = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 8192;
const optionalText = (v: unknown) => v === undefined || string(v);
function validTarget(v: unknown): boolean {
  return (
    v === undefined ||
    (object(v) &&
      string(v.id) &&
      string(v.label) &&
      optionalText(v.detail) &&
      ["application", "folder", "shortcut"].includes(String(v.kind)))
  );
}
function validTile(v: unknown): boolean {
  return (
    object(v) &&
    string(v.id) &&
    string(v.name) &&
    (v.icon === null || string(v.icon)) &&
    (v.color === null || string(v.color)) &&
    optionalText(v.cardId) &&
    validTarget(v.target) &&
    !!(v.cardId || v.target)
  );
}
function validCard(v: unknown): v is Card {
  return (
    object(v) &&
    string(v.id) &&
    string(v.name) &&
    ["window", "library", "folder", "launcher", "media"].includes(String(v.kind)) &&
    (v.kind !== "library" || (v.target === undefined && v.instanceKey === undefined && v.app === undefined)) &&
    finite(v.x) &&
    finite(v.y) &&
    finite(v.width) &&
    v.width >= (v.kind === "media" ? 1 : MIN_W) &&
    finite(v.height) &&
    v.height >= (v.kind === "media" ? 1 : MIN_H) &&
    typeof v.pinned === "boolean" &&
    (v.screenFixed === undefined || (typeof v.screenFixed === "boolean" && (v.kind === "window" || v.kind === "library") &&
      (!v.screenFixed || (!v.group && !v.stack && !v.bundle)))) &&
    optionalText(v.bundle) &&
    (v.bundleName === undefined || (!!v.bundle && string(v.bundleName))) &&
    (v.bundleColor === undefined || (!!v.bundle && typeof v.bundleColor === "string" && /^#[0-9a-f]{6}$/i.test(v.bundleColor))) &&
    optionalText(v.group) &&
    optionalText(v.stack) &&
    optionalText(v.app) &&
    optionalText(v.instanceKey) &&
    (v.autoReconnect === undefined || (v.kind === "window" && typeof v.autoReconnect === "boolean")) &&
    (v.automatic === undefined || (v.kind === "window" && typeof v.automatic === "boolean")) &&
    (v.kind === "media" ? validMedia(v.media) && v.stack === undefined && v.target === undefined : v.media === undefined) &&
    optionalText(v.sourceTitle) &&
    (v.tabOrder === undefined || finite(v.tabOrder)) &&
    validTarget(v.target) &&
    (v.kind !== "folder" || (object(v.target) && v.target.kind === "folder")) &&
    (v.kind !== "launcher" ||
      (Array.isArray(v.tiles) &&
        v.tiles.every(validTile) &&
        new Set(v.tiles.map((tile) => tile.id)).size === v.tiles.length &&
        v.stack === undefined)) &&
    (v.collapsed === undefined || typeof v.collapsed === "boolean")
  );
}
function validScene(v: unknown): v is Scene {
  if (
    !object(v) ||
    !object(v.view) ||
    !finite(v.view.x) ||
    !finite(v.view.y) ||
    !finite(v.view.zoom) ||
    v.view.zoom < ZOOM_MIN ||
    v.view.zoom > ZOOM_MAX ||
    !Array.isArray(v.cards) ||
    !v.cards.every(validCard) ||
    new Set(v.cards.map((c) => c.id)).size !== v.cards.length
  )
    return false;
  const stacks = new Map<string, Card>();
  const bundles = new Map<string, Card>();
  const tilings = new Map<string, string | undefined>();
  const linkable = new Set(v.cards.filter((c) => c.kind !== "launcher").map((c) => c.id));
  if (v.cards.filter(c => c.kind === "library").length > 1) return false;
  for (const card of v.cards) {
    if (card.kind !== "launcher" && (card.tiles !== undefined || (card.collapsed && !isApplication(card)))) return false;
    if (card.tiles?.some((tile) => tile.cardId && !linkable.has(tile.cardId))) return false;
    if (card.bundle) {
      const first = bundles.get(card.bundle);
      if (first && (first.bundleName !== card.bundleName || first.bundleColor !== card.bundleColor)) return false;
      bundles.set(card.bundle, card);
    }
    if (card.group) {
      if (tilings.has(card.group) && tilings.get(card.group) !== card.bundle) return false;
      tilings.set(card.group, card.bundle);
    }
    if (!card.stack) continue;
    const first = stacks.get(card.stack);
    if (
      first &&
      (first.group !== card.group ||
        first.bundle !== card.bundle ||
        first.x !== card.x ||
        first.y !== card.y ||
        first.width !== card.width ||
        first.height !== card.height)
    )
      return false;
    stacks.set(card.stack, card);
  }
  return true;
}
export function parseDocument(value: unknown): DesktopDocument {
  if (value == null) return emptyDocument();
  if (
    !object(value) ||
    value.version !== 1 ||
    [value.showDots, value.fullscreen, value.mapOpen, value.wheelZoom, value.autoCollect].some(v => v !== undefined && typeof v !== "boolean") ||
    (value.mapCorner !== undefined && (typeof value.mapCorner !== "string" || !/^(top|bottom)-(left|right)$/.test(value.mapCorner))) ||
    !validScene(value.scene) ||
    !Array.isArray(value.snapshots) ||
    !value.snapshots.every((s) => object(s) && string(s.id) && string(s.name) && validScene(s.scene)) ||
    new Set(value.snapshots.map((s) => s.id)).size !== value.snapshots.length ||
    (value.active !== null && !value.snapshots.some((s) => s.id === value.active))
  )
    throw new Error("本机布局版本或数据无效，原件已保留。");
  const { wheelZoom: _legacyWheelZoom, ...document } = value;
  return document as unknown as DesktopDocument;
}

export function world(view: View, point: Point): Point {
  return { x: view.x + point.x / view.zoom, y: view.y + point.y / view.zoom };
}
export function screen(view: View, point: Point): Point {
  return { x: (point.x - view.x) * view.zoom, y: (point.y - view.y) * view.zoom };
}
/** Keep a world-space lattice readable at both ends of the zoom range. */
export function dotGrid(view: View) {
  const step = 24 * 2 ** -Math.floor(Math.log2(view.zoom));
  const pitch = step * view.zoom;
  const phase = (origin: number) => (((-origin % step) + step) % step) * view.zoom;
  return { pitch, x: phase(view.x), y: phase(view.y) };
}
export function zoomAt(view: View, point: Point, scale: number): View {
  const focus = world(view, point);
  const zoom = clamp(scale, ZOOM_MIN, ZOOM_MAX);
  return { x: focus.x - point.x / zoom, y: focus.y - point.y / zoom, zoom };
}
export function box(cards: DesktopRect[]): DesktopRect {
  if (!cards.length) return { x: 0, y: 0, width: 1, height: 1 };
  let x = Infinity,
    y = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const c of cards) {
    x = Math.min(x, c.x);
    y = Math.min(y, c.y);
    right = Math.max(right, c.x + c.width);
    bottom = Math.max(bottom, c.y + c.height);
  }
  return { x, y, width: right - x, height: bottom - y };
}
export function fit(cards: DesktopRect[], w: number, h: number, limit = 1, singleInset = 24): View {
  const rect = box(cards);
  // Scale the overview's world-space margin too, with a small screen-space floor for edge handles.
  const available = Math.min(w / (rect.width + 48), h / (rect.height + 48));
  const inset = cards.length > 1 ? clamp(Math.floor(24 * available), 8, 24) : singleInset;
  const zoom = clamp(Math.min((w - 2 * inset) / rect.width, (h - 2 * inset) / rect.height, limit), ZOOM_MIN, ZOOM_MAX);
  return { x: rect.x + (rect.width - w / zoom) / 2, y: rect.y + (rect.height - h / zoom) / 2, zoom };
}
export const intersects = (a: DesktopRect, b: DesktopRect) =>
  a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y;
export const isApplication = (card: Card) => card.kind === "window" || card.kind === "library";
export const minimized = (card: Card) => isApplication(card) && !!card.collapsed;
export const onCanvas = (card: Card) => !card.screenFixed && !minimized(card);

export function fixedPosition(rect: DesktopRect, viewport: Size): Point {
  const spare = viewport.width - rect.width;
  return {
    x: clamp(rect.x, Math.min(0, spare), Math.max(0, spare)),
    y: clamp(rect.y, 0, Math.max(0, viewport.height - rect.height))
  };
}

export function groupLocked(cards: Card[], card: Card) {
  return !!card.bundle && cards.some(c => c.bundle === card.bundle && c.pinned);
}

export function toggleScreenFixed(cards: Card[], current: Card, view: View, viewport: Size): Card[] {
  if (!isApplication(current) || groupLocked(cards, current)) return cards;
  const point = current.screenFixed ? world(view, fixedPosition(current, viewport))
    : fixedPosition({ ...current, ...screen(view, current) }, viewport);
  const changed = { ...current, ...point, screenFixed: current.screenFixed ? undefined : true,
    automatic: current.screenFixed ? current.automatic : undefined,
    stack: undefined, tabOrder: undefined, group: undefined, ...noBundle };
  return tidy([...cards.filter(c => c.id !== current.id), changed]);
}

/** Minimized windows keep their original world bounds for the map and restore. */
export function rectOf(card: Card): DesktopRect {
  const { x, y, width, height } = card;
  return { x, y, width, height: card.kind === "launcher" && card.collapsed ? 36 : height };
}

/** The last member in the paint order is the visible tab. */
export function heads(cards: Card[]): Card[] {
  const last = new Map<string, string>();
  for (const c of cards) if (c.stack) last.set(c.stack, c.id);
  return cards.filter((c) => !c.stack || last.get(c.stack) === c.id);
}

/** Grid buckets make camera movement independent of the number of offscreen cards.
 * Oversize rectangles stay in a separate list to bound indexing cost. */
export function indexCards(cards: Card[]): (region: DesktopRect) => Card[] {
  const buckets = new Map<string, number[]>(),
    oversized: number[] = [];
  const cells = (rect: DesktopRect) => {
    const left = Math.floor(rect.x / 512),
      top = Math.floor(rect.y / 512);
    const right = Math.floor((rect.x + rect.width) / 512),
      bottom = Math.floor((rect.y + rect.height) / 512);
    if ((right - left + 1) * (bottom - top + 1) > 256) return null;
    const keys: string[] = [];
    for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) keys.push(x + "," + y);
    return keys;
  };
  cards.forEach((card, i) => {
    const keys = cells(rectOf(card));
    if (!keys) {
      oversized.push(i);
      return;
    }
    for (const key of keys) {
      const bucket = buckets.get(key);
      if (bucket) bucket.push(i);
      else buckets.set(key, [i]);
    }
  });
  return (region) => {
    const keys = cells(region);
    if (!keys) return cards.filter((c) => intersects(rectOf(c), region));
    const found = new Set(oversized);
    for (const key of keys) for (const i of buckets.get(key) ?? []) found.add(i);
    return [...found]
      .sort((a, b) => a - b)
      .map((i) => cards[i])
      .filter((c) => intersects(rectOf(c), region));
  };
}
/** A tab shares its rectangle with its stack. A free group shares no geometry. */
export function units(cards: Card[], ids: readonly string[], groups = false): Card[] {
  const keys = new Set(ids);
  const selected = cards.filter((c) => keys.has(c.id));
  const stacks = new Set(selected.map((c) => c.stack).filter(Boolean));
  const tilings = new Set(groups ? selected.map((c) => !c.bundle && c.group).filter(Boolean) : []);
  return cards.filter((c) => keys.has(c.id) || (c.stack && stacks.has(c.stack)) ||
    (c.group && tilings.has(c.group)));
}

export function members(cards: Card[], ids: readonly string[], groups = false): Card[] {
  const selected = units(cards, ids, groups);
  const bundles = new Set(selected.map(c => c.bundle).filter(Boolean));
  if (!bundles.size) return selected;
  const included = new Set(selected);
  return cards.filter(c => included.has(c) || (c.bundle && bundles.has(c.bundle)));
}

const noBundle = { bundle: undefined, bundleName: undefined, bundleColor: undefined };

/** A free group can contain whole tilings and stacks, never half a tiling or half a stack. */
export function groupSelection(cards: Card[], ids: readonly string[]): Card[] {
  if (heads(members(cards, ids)).length < 2) return cards;
  const chosen = members(cards, ids, true);
  const existing = chosen.find(c => c.bundle);
  if (chosen.some(c => c.pinned || c.screenFixed) || (existing && chosen.every(c => c.bundle === existing.bundle))) return cards;
  const items = new Set(chosen);
  const bundle = existing?.bundle ?? uid();
  let bundleName = existing?.bundleName;
  if (!bundleName) {
    const names = new Set(cards.filter(c => c.bundle).map(c => c.bundleName));
    let index = 1;
    while (names.has("编组 " + index)) index++;
    bundleName = "编组 " + index;
  }
  return cards.map(c => items.has(c) ? { ...c, bundle, bundleName, bundleColor: existing?.bundleColor } : c);
}

export function ungroupSelection(cards: Card[], ids: readonly string[]): Card[] {
  const chosen = members(cards, ids).filter(c => c.bundle);
  if (!chosen.length || chosen.some(c => c.pinned)) return cards;
  const items = new Set(chosen);
  return cards.map(c => items.has(c) ? { ...c, ...noBundle } : c);
}

export function removeFromGroup(cards: Card[], id: string): Card[] {
  const current = cards.find(c => c.id === id);
  if (!current?.bundle || groupLocked(cards, current)) return cards;
  const leaving = new Set(units(cards, [id]));
  return tidy(cards.map(c => leaving.has(c) ? { ...c, group: undefined, ...noBundle } : c));
}

export function joinGroup(cards: Card[], ids: readonly string[], bundle: string): Card[] {
  const target = cards.find(c => c.bundle === bundle);
  if (!target || members(cards, [...ids, target.id], true).some(c => c.pinned || c.screenFixed)) return cards;
  const moving = new Set(units(cards, ids).filter(c => c.bundle !== bundle));
  if (!moving.size) return cards;
  return tidy(cards.map(c => moving.has(c)
    ? { ...c, group: undefined, bundle, bundleName: target.bundleName, bundleColor: target.bundleColor } : c));
}

export function withoutCards(cards: Card[], removed: ReadonlySet<string>) {
  return tidy(cards.filter(c => !removed.has(c.id)).map(c => c.tiles?.some(t => t.cardId && removed.has(t.cardId)) ? {
    ...c, tiles: c.tiles.flatMap(t =>
      !t.cardId || !removed.has(t.cardId) ? [t] : t.target ? [{ ...t, cardId: undefined }] : [])
  } : c));
}

export type Size = Pick<DesktopRect, "width" | "height">;

export function overviewView(visible: Card[], viewport: Size, limit = 1, corner?: MapCorner): View {
  const rects = visible.map(rectOf);
  const frame = (width: number, height: number) => {
    const view = fit(rects, width, height, limit);
    if (!visible.some((c, i) => c.bundle && (rects[i].y - view.y) * view.zoom < 46)) return view;
    // Group headers have a constant height on screen.
    const extra = Math.min(40, height / 4);
    const inset = fit(rects, width, height - extra, limit);
    return { ...inset, y: inset.y - extra / inset.zoom };
  };
  const { width, height } = viewport;
  const view = frame(width, height);
  if (!corner || rects.length < 2) return view;
  const map = mapDimensions(viewport);
  const left = corner.endsWith("left"), top = corner.startsWith("top");
  const dx = map.width + 14, dy = map.height + 12;
  const reserved = { x: left ? 0 : width - dx, y: top ? 0 : height - dy, width: dx, height: dy };
  if (!rects.some(r => intersects(reserved, {
    ...screen(view, r), width: r.width * view.zoom, height: r.height * view.zoom
  }))) return view;
  // Use the side that leaves more working space. Keep empty corners available.
  const beside = frame(width - dx, height), above = frame(width, height - dy);
  if (beside.zoom > above.zoom) return { ...beside, x: beside.x - (left ? dx / beside.zoom : 0) };
  return { ...above, y: above.y - (top ? dy / above.zoom : 0) };
}

export function isWindowOverview(card: Size, zoom: number) {
  const portrait = card.height > card.width;
  return zoom < 0.7 && (card.width * zoom < (portrait ? 320 : 400) || card.height * zoom < 235);
}

/** Focusing a small legacy window should give it working space without changing its stored rectangle. */
export function focusView(cards: Card[], viewport: Size, corner?: MapCorner): View {
  const visible = heads(cards);
  const limit = visible.reduce((scale, c) => {
    if (c.kind === "media") return ZOOM_MAX;
    if (!isApplication(c)) return scale;
    return Math.max(scale, 1.5, WINDOW_W / c.width, WINDOW_H / c.height);
  }, 1);
  return overviewView(visible, viewport, limit, corner);
}

export function initialWindowSize(viewport: Size, content?: Size, keepOriginal = false, titleHeight = WINDOW_TITLE_HEIGHT): Size {
  const measured = content && finite(content.width) && finite(content.height) && content.width > 0 && content.height > 0;
  const width = Math.max(MIN_W, Math.floor(viewport.width) - 48);
  const height = Math.max(MIN_H, Math.floor(viewport.height) - 48);
  if (keepOriginal && measured) {
    // Fit once at admission. Only the client scales, the caption is measured in DIPs.
    const scale = Math.min(1, width / content.width, (height - titleHeight) / content.height);
    return {
      width: clamp(Math.round(content.width * scale), MIN_W, width),
      height: clamp(Math.round(content.height * scale + titleHeight), MIN_H, height)
    };
  }
  return {
    width: Math.min(width, Math.max(measured ? Math.ceil(content.width) : 0, WINDOW_W)),
    height: Math.min(height, Math.max(measured ? Math.ceil(content.height) + titleHeight : 0, WINDOW_H))
  };
}

/** Arrange a picker's batch together. Explicit canvas drops retain their chosen anchor. */
export function placeWindows(added: Card[], cards: Card[], viewport: Size, at: Point, centered: boolean,
  preserveSize = false): Card[] {
  if (!added.length) return [];
  const columns = Math.ceil(Math.sqrt(added.length));
  const widths = new Array<number>(columns).fill(0);
  const heights = new Array<number>(Math.ceil(added.length / columns)).fill(0);
  added.forEach((card, i) => {
    const col = i % columns, row = Math.floor(i / columns);
    widths[col] = Math.max(widths[col], card.width);
    heights[row] = Math.max(heights[row], card.height);
  });
  // Similar windows form an even grid without shrinking any client. Keep intentionally
  // different sizes (and explicit drops) intact.
  const balance = (sizes: number[]) => {
    const largest = Math.max(...sizes);
    if (centered && !preserveSize && largest <= Math.min(...sizes) * 1.2) sizes.fill(largest);
  };
  balance(widths);
  balance(heights);
  // Leave a visible gap between adjacent selection outlines in the initial overview.
  const spacing = (sizes: number[], available: number) =>
    8 * sizes.reduce((sum, size) => sum + size, 0) / Math.max(available / 2, available - 8 * (sizes.length - 1), 1);
  const gap = preserveSize && added.length > 1
    ? Math.ceil(Math.max(GAP, spacing(widths, viewport.width), spacing(heights, viewport.height))) : GAP;
  const offsets = (sizes: number[]) => {
    let offset = 0;
    return sizes.map(size => { const start = offset; offset += size + gap; return start; });
  };
  const x = offsets(widths), y = offsets(heights);
  const expand = (size: number, cell: number) => centered && !preserveSize && cell <= size * 1.2 ? cell : size;
  const batch = added.map((c, i) => {
    const col = i % columns, row = Math.floor(i / columns);
    if (c.kind === "media") return {
      ...c, x: x[col] + (centered ? (widths[col] - c.width) / 2 : 0),
      y: y[row] + (centered ? (heights[row] - c.height) / 2 : 0)
    };
    return { ...c, x: x[col], y: y[row], width: expand(c.width, widths[col]), height: expand(c.height, heights[row]) };
  });
  let origin = at;
  if (centered) {
    const wanted = { x: at.x - added[0].width / 2, y: at.y - added[0].height / 2 };
    origin = availableWindowPosition(cards, wanted, box(batch), viewport, !!added[0].automatic);
  }
  return batch.map(c => ({ ...c, x: origin.x + c.x, y: origin.y + c.y }));
}

function availableWindowPosition(cards: Card[], at: Point, size: Size, viewport: Size, automatic: boolean): Point {
  const existing = heads(cards.filter(onCanvas));
  const query = indexCards(existing);
  const collisions = (p: Point) => query({ ...p, width: size.width, height: size.height });
  const overlaps = collisions(at);
  if (!overlaps.length) return at;
  const width = Math.max(1, viewport.width), height = Math.max(1, viewport.height);
  const distance = (p: Point) => Math.hypot((p.x - at.x) / width, (p.y - at.y) / height);
  const adjacent = (c: Card, { x, y }: Point, local = false) => {
    const points: Point[] = [];
    if (!local || Math.abs(y - at.y) <= height / 2)
      points.push({ x: c.x + c.width + GAP, y }, { x: c.x - size.width - GAP, y });
    if (!local || Math.abs(x - at.x) <= width / 2)
      points.push({ x, y: c.y + rectOf(c).height + GAP }, { x, y: c.y - size.height - GAP });
    return points;
  };
  // Keep consecutive picker batches aligned with the user's chosen row or column.
  if (!automatic) {
    for (const align of [true, false]) {
      const candidates = overlaps.flatMap(c => adjacent(c, align ? c : at, true));
      const closest = candidates.sort((a, b) => distance(a) - distance(b)).find(p => !collisions(p).length);
      if (closest) return closest;
    }
  }
  // Only the connected work area influences how much of the screen a new row will occupy.
  const nearby = new Set(overlaps);
  for (const c of nearby) {
    if (nearby.size === existing.length) break;
    const { x, y, width, height } = rectOf(c);
    for (const next of query({ x: x - GAP, y: y - GAP, width: width + GAP * 2, height: height + GAP * 2 })) {
      nearby.add(next);
    }
  }
  const area = box(Array.from(nearby, rectOf));
  const vacancy = (group: Iterable<Card>) => {
    let best: Point | undefined, score = Infinity;
    for (const c of group) for (const p of adjacent(c, c)) {
      const span = box([area, { ...size, ...p }]);
      const w = span.width / width, h = span.height / height;
      // Prioritize overview scale, then compactness and proximity to the current view.
      const cost = Math.max(w, h) + 0.12 * (w + h) + 0.15 * distance(p);
      if (cost >= score || collisions(p).length) continue;
      best = p;
      score = cost;
    }
    return best;
  };
  return vacancy(nearby) ?? vacancy(existing) ?? at;
}

/** Keep a usable working window after collection, including when starting in an overview. */
export function revealWindows(added: Card[], neighbours: Card[], view: View, viewport: Size): View {
  if (!added.length) return view;
  const { width, height } = viewport;
  // Keep peers visible only while each application has room for its controls.
  const minWidth = (c: Card) => c.kind === "window" ? WORKING_W : Math.min(c.width, 348);
  const minHeight = (c: Card) => c.kind === "window" ? WORKING_H : Math.min(c.height, 216);
  const readable = (items: Card[], zoom: number) => {
    // A side-by-side pair can share a laptop display with a 600 × 360 client on each side.
    const pair = items.length === 2 && items.every(c => c.kind === "window");
    return items.every(c => c.width * zoom >= Math.min(pair ? 600 : minWidth(c), width - 48) &&
      c.height * zoom >= Math.min(pair ? 360 + WINDOW_TITLE_HEIGHT : minHeight(c), height - 48));
  };
  const visible = (c: Card) => {
    const pos = screen(view, c);
    return pos.x >= 0 && pos.y >= 0 && pos.x + c.width * view.zoom <= width && pos.y + c.height * view.zoom <= height;
  };
  if (readable(added, view.zoom) && added.every(visible)) return view;
  const nearby = added.length === 1 ? neighbours.slice().sort((a, b) =>
    Math.hypot(a.x - added[0].x, a.y - added[0].y) - Math.hypot(b.x - added[0].x, b.y - added[0].y)) : [];
  const together: Card[] = [added[0]];
  // A small native client is already interactive at 1:1. Enlarging it to a
  // suggested working width would leave the user in a non-interactive preview.
  let target = fit(together, width, height, Math.max(1, view.zoom));
  for (const c of [...added.slice(1), ...nearby]) {
    const next = [...together, c], candidate = fit(next, width, height, Math.max(1, view.zoom));
    if (!readable(next, candidate.zoom)) break;
    together.push(c);
    target = candidate;
  }
  return target;
}
export function tidy(cards: Card[]): Card[] {
  const stackSizes = new Map<string, number>(),
    bundles = new Map<string, Set<string>>(),
    groups = new Map<string, Set<string>>();
  for (const c of cards) {
    if (c.stack) stackSizes.set(c.stack, (stackSizes.get(c.stack) ?? 0) + 1);
    const cell = c.stack ? "stack:" + c.stack : "card:" + c.id;
    if (c.group) {
      if (!groups.has(c.group)) groups.set(c.group, new Set());
      groups.get(c.group)!.add(cell);
    }
    if (c.bundle) {
      if (!bundles.has(c.bundle)) bundles.set(c.bundle, new Set());
      bundles.get(c.bundle)!.add(cell);
    }
  }
  return cards.map(c => {
    const stack = c.stack && stackSizes.get(c.stack)! > 1 ? c.stack : undefined;
    const group = c.group && groups.get(c.group)!.size > 1 ? c.group : undefined;
    const bundle = c.bundle && bundles.get(c.bundle)!.size > 1 ? c.bundle : undefined;
    if (stack === c.stack && group === c.group && bundle === c.bundle) return c;
    return { ...c, stack, group, ...(bundle ? {} : noBundle),
      tabOrder: stack ? c.tabOrder : undefined };
  });
}

/** Pack media edge-to-edge at a common row height (or column width), preserving each ratio. */
function mediaLayout(cells: Card[], columns: number, at: Point): DesktopRect[] {
  const vertical = columns === 1;
  const sizes = cells.map(c => vertical ? c.width : c.height).sort((a, b) => a - b);
  const side = sizes[Math.floor(sizes.length / 2)];
  let x = at.x, y = at.y;
  return cells.map((c, i) => {
    if (!vertical && i && i % columns === 0) {
      x = at.x;
      y += side;
    }
    const ratio = c.width / c.height;
    const width = vertical ? side : Math.max(1, side * ratio);
    const height = vertical ? Math.max(1, side / ratio) : side;
    const rect = { x, y, width, height };
    if (vertical) y += height;
    else x += width;
    return rect;
  });
}

function fitMedia(card: Card, cell: DesktopRect): DesktopRect {
  const scale = Math.min(cell.width / card.width, cell.height / card.height);
  const width = Math.max(1, card.width * scale);
  const height = Math.max(1, card.height * scale);
  return { x: cell.x + (cell.width - width) / 2, y: cell.y + (cell.height - height) / 2, width, height };
}

export function arrange(cards: Card[], ids: string[], mode: Arrangement, groupId: string): Card[] {
  const chosen = ids.length === 1 ? members(cards, ids) : units(cards, ids);
  const cells = heads(chosen.filter(c => !minimized(c)));
  // A minimized tab shares its visible stack's bounds but never occupies its own cell.
  const stacks = new Set(cells.map(c => c.stack).filter(Boolean));
  const selected = chosen.filter(c => !minimized(c) || (c.stack && stacks.has(c.stack)));
  if (cells.length < 2) throw new Error("请至少选择两个对象。");
  if (selected.some((c) => c.pinned)) throw new Error("先解锁固定对象，再一起排列。");
  if (selected.some(c => c.screenFixed)) throw new Error("请先取消屏幕固定，再一起排列。");
  if (mode === "stack" && selected.some((c) => c.kind === "launcher" || c.kind === "media"))
    throw new Error("启动区和媒体不支持标签堆叠。");
  const bounds = box(cells),
    cols = mode === "column" ? 1 : mode === "grid" ? Math.ceil(Math.sqrt(cells.length)) : cells.length;
  const rows = Math.ceil(cells.length / cols);
  const windows = selected.filter(c => c.kind === "window");
  const width = Math.max(MIN_W, Math.min(WORKING_W, Math.max(...windows.map(c => c.width))),
    (bounds.width - GAP * (cols - 1)) / cols);
  const height = Math.max(MIN_H, Math.min(WORKING_H, Math.max(...windows.map(c => c.height))),
    (bounds.height - GAP * (rows - 1)) / rows);
  const anchor = cells.find((c) => c.id === ids[0]) ?? cells[0];
  const tiling = selected.some(c => c.bundle) ? undefined : groupId;
  const media = cells.every(c => c.kind === "media") ? mediaLayout(cells, cols, bounds) : null;
  const positions = new Map<string, DesktopRect>();
  cells.forEach((cell, i) => {
    const rect = { x: bounds.x + (i % cols) * (width + GAP), y: bounds.y + Math.floor(i / cols) * (height + GAP), width, height };
    positions.set(cell.stack ?? cell.id, media?.[i] ?? (cell.kind === "media" ? fitMedia(cell, rect) : rect));
  });
  const order = new Map(selected.map((c, i) => [c, i]));
  return tidy(cards.map(c => {
    if (!order.has(c)) return c;
    if (mode === "stack") return { ...c, x: anchor.x, y: anchor.y, width: anchor.width, height: anchor.height, collapsed: minimized(c), group: undefined,
      stack: groupId, tabOrder: order.get(c), ...noBundle };
    return { ...c, ...positions.get(c.stack ?? c.id), group: tiling, collapsed: minimized(c) };
  }));
}
export function detach(cards: Card[], id: string, at?: Point): Card[] {
  const c = cards.find((card) => card.id === id);
  if (!c || c.pinned || members(cards, [id]).some((m) => m.pinned)) return cards;
  return tidy(cards.map((card) => (card.id === id ? { ...card, ...at, group: undefined, stack: undefined,
    tabOrder: undefined, ...noBundle } : card)));
}
export function unitKey(c: Card, within?: string) {
  return c.bundle && c.bundle !== within ? "bundle:" + c.bundle : !c.bundle && c.group ? "group:" + c.group : c.stack ? "stack:" + c.stack : "card:" + c.id;
}
export function movableMembers(cards: Card[], ids: string[]): Card[] {
  const locked = new Set(cards.filter(c => c.pinned).map(c => unitKey(c)));
  return units(cards, ids, true).filter(c => !locked.has(unitKey(c)));
}
export function translate(cards: Card[], ids: string[], dx: number, dy: number, moving = new Set(movableMembers(cards, ids))) {
  if (!moving.size || (!dx && !dy)) return cards;
  const next = cards.map((c) => (moving.has(c) ? { ...c, x: c.x + dx, y: c.y + dy } : c));
  return splitTiling(next, moving);
}
// An old tiling survives grouping until its members are moved independently.
function splitTiling(next: Card[], moving: Set<Card>) {
  const ids = new Set<string>();
  for (const c of moving) if (c.bundle && c.group) ids.add(c.group);
  if (!ids.size) return next;
  const moved = new Set(Array.from(moving, c => c.id));
  const split = new Set(next.filter(c => c.group && ids.has(c.group) && !moved.has(c.id)).map(c => c.group));
  if (!split.size) return next;
  return tidy(next.map(c => c.group && split.has(c.group) && moved.has(c.id) ? { ...c, group: undefined } : c));
}
export function resizeRect(
  c: DesktopRect,
  edge: Edge,
  dx: number,
  dy: number,
  ratio = false,
  minW = MIN_W,
  minH = MIN_H
): DesktopRect {
  let width = Math.max(minW, c.width + (edge.includes("e") ? dx : edge.includes("w") ? -dx : 0));
  let height = Math.max(minH, c.height + (edge.includes("s") ? dy : edge.includes("n") ? -dy : 0));
  if (ratio) {
    const horizontal = edge.length === 1 ? edge === "e" || edge === "w" : Math.abs(dx) >= Math.abs(dy);
    const factor = Math.max(minW / c.width, minH / c.height, horizontal ? width / c.width : height / c.height);
    width = c.width * factor;
    height = c.height * factor;
  }
  return {
    x: c.x + (edge.includes("w") ? c.width - width : edge.includes("e") ? 0 : (c.width - width) / 2),
    y: c.y + (edge.includes("n") ? c.height - height : edge.includes("s") ? 0 : (c.height - height) / 2),
    width,
    height
  };
}

/** An internal edge divides adjacent columns/rows; the outline scales the full tiling. */
export function resize(cards: Card[], id: string, edge: Edge, dx: number, dy: number, ratio: boolean,
  group = movableMembers(cards, [id])): Card[] {
  const card = group.find((c) => c.id === id);
  if (!card || group.some((c) => c.pinned)) return cards;
  const outer = box(group);
  const hasMedia = group.some(c => c.kind === "media");
  const axis = edge === "e" || edge === "w" ? "x" : "y",
    size = axis === "x" ? "width" : "height";
  const positive = edge === "e" || edge === "s";
  const boundary = card[axis] + (positive ? card[size] : 0);
  if (!hasMedia && edge.length === 1 && Math.abs(boundary - outer[axis] - (positive ? outer[size] : 0)) > 1) {
    const low = positive ? boundary : Math.max(...group.map((c) => c[axis] + c[size]).filter((end) => end < boundary));
    const high = positive ? Math.min(...group.map((c) => c[axis]).filter((start) => start > boundary)) : boundary;
    const near = group.filter((c) => Math.abs(c[axis] + c[size] - low) < 1);
    const far = group.filter((c) => Math.abs(c[axis] - high) < 1);
    if (!near.length || !far.length) return cards;
    const min = axis === "x" ? MIN_W : MIN_H;
    const d = clamp(
      axis === "x" ? dx : dy,
      Math.max(...near.map((c) => min - c[size])),
      Math.min(...far.map((c) => c[size] - min))
    );
    return cards.map((c) =>
      near.includes(c) ? { ...c, [size]: c[size] + d } : far.includes(c) ? { ...c, [axis]: c[axis] + d, [size]: c[size] - d } : c
    );
  }
  const mediaFloor = (c: Card) => Math.min(1, Math.max(1 / Math.min(c.width, c.height), 96 / Math.max(c.width, c.height)));
  const minW = outer.width * Math.max(...group.map(c => c.kind === "media" ? mediaFloor(c) : MIN_W / c.width)),
    minH = outer.height * Math.max(...group.map(c => c.kind === "media" ? mediaFloor(c) : MIN_H / c.height));
  const next = resizeRect(outer, edge, dx, dy, hasMedia || (ratio && edge.length === 2), minW, minH);
  const sx = next.width / outer.width,
    sy = next.height / outer.height;
  const affected = new Set(group);
  return splitTiling(cards.map((c) =>
    affected.has(c)
      ? { ...c, x: next.x + (c.x - outer.x) * sx, y: next.y + (c.y - outer.y) * sy,
          width: Math.max(c.kind === "media" ? 1 : MIN_W, c.width * sx),
          height: Math.max(c.kind === "media" ? 1 : MIN_H, c.height * sy) }
      : c
  ), affected);
}

export interface Guide {
  axis: "x" | "y";
  at: number;
  anchor: 0 | 0.5 | 1;
  target: DesktopRect;
  from: number;
  to: number;
}
/** All interaction distances are CSS pixels, including the distance across a gap. */
export const GUIDE_REACH = 160;
const anchors = [0, 1, 0.5] as const;
const sizeAxis = (axis: "x" | "y") => axis === "x" ? "width" : "height";
function guideShift(rect: DesktopRect, g: Guide) {
  return g.at - (rect[g.axis] + rect[sizeAxis(g.axis)] * g.anchor);
}
function guideSpan(rect: DesktopRect, g: Guide) {
  const axis = g.axis === "x" ? "y" : "x", size = sizeAxis(axis);
  return { ...g, from: Math.min(rect[axis], g.target[axis]), to: Math.max(rect[axis] + rect[size], g.target[axis] + g.target[size]) };
}
function matchingGuides(rect: DesktopRect, others: DesktopRect[], zoom: number, previous: Guide[], edge?: Edge) {
  const guides: Guide[] = [];
  for (const axis of ["x", "y"] as const) {
    const size = sizeAxis(axis);
    const cross = axis === "x" ? "y" : "x", crossSize = sizeAxis(cross);
    const active = !edge ? anchors : anchors.filter(a =>
      a === 0 ? edge.includes(axis === "x" ? "w" : "n") : a === 1 && edge.includes(axis === "x" ? "e" : "s"));
    const last = previous.find(g => g.axis === axis);
    let best: Guide | undefined, bestScore = Infinity, bestGap = Infinity;
    for (const target of others) {
      const gap = Math.max(0, rect[cross] - target[cross] - target[crossSize], target[cross] - rect[cross] - rect[crossSize]);
      if (gap * zoom > GUIDE_REACH) continue;
      for (const anchor of active) {
        for (const otherAnchor of anchors) {
          if ((anchor === 0.5) !== (otherAnchor === 0.5)) continue;
          const at = target[axis] + target[size] * otherAnchor;
          const distance = Math.abs(at - rect[axis] - rect[size] * anchor) * zoom;
          const held = last?.anchor === anchor && last.at === at &&
            last.target[cross] === target[cross] && last.target[crossSize] === target[crossSize];
          if (distance > (held ? 12 : 8)) continue;
          const score = held ? -1 : distance;
          if (score < bestScore || (score === bestScore && gap < bestGap)) {
            best = { axis, at, anchor, target, from: 0, to: 0 };
            bestScore = score;
            bestGap = gap;
          }
        }
      }
    }
    if (best) guides.push(best);
  }
  return guides;
}
export function snap(rect: DesktopRect, dx: number, dy: number, others: DesktopRect[], zoom: number, previous: Guide[] = []) {
  const moved = { ...rect, x: rect.x + dx, y: rect.y + dy };
  const hits = matchingGuides(moved, others, zoom, previous);
  for (const g of hits) moved[g.axis] += guideShift(moved, g);
  return { dx: moved.x - rect.x, dy: moved.y - rect.y, guides: hits.map(g => guideSpan(moved, g)) };
}
/** Inspect the actual resized edge, so minimum sizes, dividers and aspect lock never advertise a false match. */
export function snapResize(cards: Card[], id: string, edge: Edge, dx: number, dy: number, ratio: boolean,
  nearby: (rect: DesktopRect) => DesktopRect[], zoom: number, previous: Guide[] = []) {
  const group = movableMembers(cards, [id]);
  const raw = resize(cards, id, edge, dx, dy, ratio, group);
  if (raw === cards) return { cards, guides: [] };
  const ids = new Set(group.map(c => c.id));
  const bounds = (next: Card[]) => group.length > 1 && edge.length === 2
    ? box(next.filter(c => ids.has(c.id))) : rectOf(next.find(c => c.id === id)!);
  const rect = bounds(raw);
  const hits = matchingGuides(rect, nearby(rect), zoom, previous, edge);
  if (!hits.length) return { cards: raw, guides: [] };
  if ((ratio || group.some(c => c.kind === "media")) && edge.length === 2) {
    // Convert an edge match into a common scale, including matches on the minor axis.
    const original = box(group);
    const signX = edge.includes("w") ? -1 : 1;
    const signY = edge.includes("n") ? -1 : 1;
    const score = (g: Guide) => Math.abs(guideShift(rect, g)) / original[sizeAxis(g.axis)];
    const best = hits.reduce((a, b) => score(a) <= score(b) ? a : b);
    const size = sizeAxis(best.axis);
    const sign = best.axis === "x" ? signX : signY;
    const scale = (rect[size] + sign * guideShift(rect, best)) / original[size];
    dx = (scale - 1) * original.width * signX;
    dy = (scale - 1) * original.height * signY;
  } else {
    for (const g of hits) {
      if (g.axis === "x") dx += guideShift(rect, g);
      else dy += guideShift(rect, g);
    }
  }
  const adjusted = resize(cards, id, edge, dx, dy, ratio, group);
  const result = bounds(adjusted);
  return { cards: adjusted, guides: hits.filter(g => Math.abs(guideShift(result, g)) < 0.001).map(g => guideSpan(result, g)) };
}
