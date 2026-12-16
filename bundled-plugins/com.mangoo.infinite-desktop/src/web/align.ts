import { box, GAP, heads, minimized, rectOf, unitKey, units, type Card } from "./layout.ts";

export type Alignment = "left" | "center" | "right" | "top" | "middle" | "bottom";

export function selectionUnits(cards: Card[], ids: readonly string[], within?: string) {
  const shapes = new Map<string, Card[]>();
  const selected = within ? cards.filter(c => c.bundle === within) : units(cards, ids, true);
  const included = new Set(selected);
  const partial = new Set(cards.filter(c => c.bundle && !minimized(c) && !included.has(c)).map(c => c.bundle));
  const locked = new Set(cards.filter(c => c.bundle && c.pinned).map(c => c.bundle));
  for (const card of selected) {
    const key = unitKey(card, partial.has(card.bundle) ? card.bundle : within);
    const unit = shapes.get(key);
    if (unit) unit.push(card);
    else shapes.set(key, [card]);
  }
  return Array.from(shapes.values(), items => ({
    items, bounds: box(heads(items).map(rectOf)), locked: items.some(c => c.pinned || locked.has(c.bundle))
  }));
}

/** Move a tiling or tab stack as a unit. A pinned unit can serve as the reference. */
export function alignSelection(cards: Card[], ids: readonly string[], edge: Alignment, within?: string): Card[] {
  const shapes = selectionUnits(cards, ids, within);
  if (shapes.length < 2) return cards;
  const axis = ["left", "center", "right"].includes(edge) ? "x" : "y";
  const length = axis === "x" ? "width" : "height";
  const fraction = edge === "center" || edge === "middle" ? 0.5 : edge === "bottom" || edge === "right" ? 1 : 0;
  const anchor = (r: ReturnType<typeof box>) => r[axis] + r[length] * fraction;
  const locked = shapes.filter(s => s.locked);
  const line = anchor(locked[0]?.bounds ?? box(shapes.map(s => s.bounds)));
  if (locked.some(s => Math.abs(anchor(s.bounds) - line) > 0.001))
    throw Error("所选固定对象的对齐位置不同，请只保留一个作参照。");
  const shifts = new Map<string, number>();
  for (const s of shapes) {
    const delta = line - anchor(s.bounds);
    if (!s.locked && Math.abs(delta) > 0.001) for (const c of s.items) shifts.set(c.id, delta);
  }
  return shifts.size ? cards.map(c => shifts.has(c.id) ? { ...c, [axis]: c[axis] + shifts.get(c.id)! } : c) : cards;
}

/** Each fixed unit divides the selection into independent runs. Preserve the two endpoints. */
export function distributeSelection(cards: Card[], ids: readonly string[], axis: "x" | "y", within?: string): Card[] {
  const shapes = selectionUnits(cards, ids, within).sort((a, b) => a.bounds[axis] - b.bounds[axis]);
  const length = axis === "x" ? "width" : "height";
  const shifts = new Map<Card, number>();
  let first = 0;
  for (let last = 1; last < shapes.length; last++) {
    if (!shapes[last].locked && last !== shapes.length - 1) continue;
    if (last > first + 1) {
      const start = shapes[first].bounds[axis];
      const occupied = shapes.slice(first, last).reduce((sum, s) => sum + s.bounds[length], 0);
      const gap = (shapes[last].bounds[axis] - start - occupied) / (last - first);
      if (gap < 0) throw Error("间距不足，请先拉开两端的对象。");
      let cursor = start + shapes[first].bounds[length] + gap;
      for (const shape of shapes.slice(first + 1, last)) {
        const shift = cursor - shape.bounds[axis];
        if (Math.abs(shift) > 0.001) for (const c of shape.items) shifts.set(c, shift);
        cursor += shape.bounds[length] + gap;
      }
    }
    first = last;
  }
  return shifts.size ? cards.map(c => shifts.has(c) ? { ...c, [axis]: c[axis] + shifts.get(c)! } : c) : cards;
}

/** Pack a free group without resizing its clients or separating stacked tabs. */
export function packBundle(cards: Card[], bundle: string, mode: "row" | "column" | "grid"): Card[] {
  const units = selectionUnits(cards, [], bundle);
  if (units.length < 2 || units.some(u => u.locked)) return cards;
  const columns = mode === "row" ? units.length : mode === "column" ? 1 : Math.ceil(Math.sqrt(units.length));
  units.sort(({ bounds: a }, { bounds: b }) => mode === "row" ? a.x - b.x || a.y - b.y : a.y - b.y || a.x - b.x);
  const start = box(units.map(u => u.bounds));
  const widths = Array<number>(columns).fill(0);
  units.forEach(({ bounds }, i) => { widths[i % columns] = Math.max(widths[i % columns], bounds.width); });
  const placed = new Map<Card, Card>();
  let x = start.x, y = start.y, height = 0;
  units.forEach(({ items, bounds }, i) => {
    if (i && i % columns === 0) {
      y += height + GAP;
      x = start.x;
      height = 0;
    }
    for (const card of items) placed.set(card, { ...card, x: x + card.x - bounds.x, y: y + card.y - bounds.y });
    x += widths[i % columns] + GAP;
    height = Math.max(height, bounds.height);
  });
  return cards.map(c => placed.get(c) ?? c);
}
