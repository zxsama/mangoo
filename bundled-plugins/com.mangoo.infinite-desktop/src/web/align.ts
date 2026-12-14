import { box, heads, members, rectOf, unitKey, type Card } from "./layout.ts";

export type Alignment = "left" | "center" | "right" | "top" | "middle" | "bottom";

function selectionUnits(cards: Card[], ids: readonly string[]) {
  const units = new Map<string, Card[]>();
  for (const card of members(cards, ids, true)) {
    const key = unitKey(card);
    const unit = units.get(key);
    if (unit) unit.push(card);
    else units.set(key, [card]);
  }
  return Array.from(units.values(), items => ({
    items, bounds: box(heads(items).map(rectOf)), locked: items.some(c => c.pinned)
  }));
}

/** Move a tiling or tab stack as a unit. A pinned unit can serve as the reference. */
export function alignSelection(cards: Card[], ids: readonly string[], edge: Alignment): Card[] {
  const shapes = selectionUnits(cards, ids);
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
export function distributeSelection(cards: Card[], ids: readonly string[], axis: "x" | "y"): Card[] {
  const shapes = selectionUnits(cards, ids).sort((a, b) => a.bounds[axis] - b.bounds[axis]);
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
