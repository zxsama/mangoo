import { GAP, clamp, makeCard, type Card, type Point } from "./layout.ts";
import type { MediaItem } from "./media.ts";

/** Equal-height rows, without cropping or expanding shorter cells to match a column. */
export function createMediaCards(items: MediaItem[], at: Point, viewport: Pick<Card, "width" | "height">): Card[] {
  if (!items.length) return [];
  const ratios = items.map(({ media }) => media.width && media.height
    ? media.width / media.height : media.kind === "video" ? 16 / 9 : 4 / 3);
  const typical = ratios.reduce((sum, ratio) => sum + clamp(ratio, 0.5, 2), 0) / items.length;
  const wide = clamp(viewport.width * 0.8, 420, 1920);
  const tall = clamp(viewport.height * 0.75, 280, 1080);
  const columns = clamp(Math.round(Math.sqrt(items.length * wide / tall / typical)), 1, items.length);
  const rows = Math.ceil(items.length / columns);
  const height = clamp(Math.min((wide - (columns - 1) * GAP) / columns / typical,
    (tall - (rows - 1) * GAP) / rows), 240, 600);
  let x = at.x, y = at.y, rowHeight = 0;
  return items.map(({ name, media }, i) => {
    if (i && i % columns === 0) {
      x = at.x;
      y += rowHeight + GAP;
      rowHeight = 0;
    }
    const ratio = ratios[i];
    const h = Math.min(820, 1100 / ratio, Math.max(160 / ratio, height));
    const card = { ...makeCard("media", name, { x, y }), width: Math.max(1, h * ratio), height: Math.max(1, h), media };
    rowHeight = Math.max(rowHeight, card.height);
    x += card.width + GAP;
    return card;
  });
}
