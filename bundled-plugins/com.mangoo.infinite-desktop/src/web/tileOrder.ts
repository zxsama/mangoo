import type { Card } from "./layout.ts";

/** Drop onto a tile to take its position, or onto a grid's empty area to append.
 * Keep the whole transfer in a single edit so Undo never leaves a duplicate. */
export function moveTile(cards: Card[], fromId: string, tileId: string, toId: string, atId?: string): Card[] {
  const from = cards.find(c => c.kind === "launcher" && c.id === fromId);
  const to = cards.find(c => c.kind === "launcher" && c.id === toId);
  if (!from?.tiles || !to?.tiles || from.pinned || to.pinned) return cards;
  const tile = from.tiles.find(item => item.id === tileId);
  if (!tile || (to !== from && to.tiles.some(t => t.id === tileId))) return cards;
  const at = atId === undefined ? to.tiles.length : to.tiles.findIndex(t => t.id === atId);
  if (at < 0) return cards;
  const rest = from.tiles.filter(item => item !== tile);
  const next = from === to ? rest : [...to.tiles];
  const position = Math.min(at, next.length);
  if (from === to && from.tiles[position] === tile) return cards;
  next.splice(position, 0, tile);
  return cards.map(c => c === to ? { ...c, tiles: next } : c === from ? { ...c, tiles: rest } : c);
}
