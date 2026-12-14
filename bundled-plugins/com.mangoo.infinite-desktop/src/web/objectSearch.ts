import { icons } from "@mangoo/web/plugin-host";
import type { WindowChoice } from "./bridge.ts";
import type { DesktopAction, SearchGroup } from "./DesktopMenu.tsx";
import { minimized, type Card, type Tile } from "./layout.ts";
import { dockNumbers } from "./presentation.ts";

function normalize(value: string) {
  return value.normalize("NFKC").toLowerCase().trim().replaceAll("\\", "/").replace(/\s+/g, " ");
}

export function keywords(...fields: Array<string | undefined>) {
  return normalize(fields.filter(Boolean).join(" "));
}

export function searchRows(sections: DesktopAction[][], group: SearchGroup, query: string) {
  const phrase = normalize(query);
  const terms = phrase.split(" ");
  const rows = sections.map(section => section.filter(({ search }) => search &&
    (group === "all" || (group === "minimized" ? search.minimized : search.group === group)) &&
    terms.every(term => search.text.includes(term))));
  if (!phrase) return rows;
  // A hit on the visible name wins over the same word in a path or in a group.
  const ranked = rows.flat().map(action => {
    const label = normalize(action.label);
    const rank = label === phrase || action.search?.badge === phrase ? 0 : label.startsWith(phrase) ? 1 :
      label.includes(phrase) ? 2 : terms.every(term => label.includes(term)) ? 3 :
        action.search!.group === "live" ? 4 : 5;
    return { action, rank };
  });
  return [ranked.sort((a, b) => a.rank - b.rank).map(item => item.action)];
}

/** Preserve stable order among duplicates. A tile is located without launching it. */
export function objectResults(cards: Card[], bindings: Map<string, WindowChoice>,
  select: (card: Card, tile?: Tile) => void, selectGroup: (group: Card[]) => void) {
  const live: DesktopAction[] = [], waiting: DesktopAction[] = [], media: DesktopAction[] = [], other: DesktopAction[] = [];
  const numbers = dockNumbers(cards, bindings);
  const counts = new Map<string, number>();
  const groups = new Map<string, Card[]>();
  for (const card of cards) {
    counts.set(card.name, (counts.get(card.name) ?? 0) + 1);
    if (!card.bundle) continue;
    if (!groups.has(card.bundle)) groups.set(card.bundle, []);
    groups.get(card.bundle)!.push(card);
  }
  const bundles: DesktopAction[] = [...groups.values()].map((items, index) => {
    const label = items[0].bundleName || "编组 " + (index + 1);
    return {
      label, icon: icons.Layers3, secondary: items.length + " 个对象 · " + items.map(c => c.name).join("、"),
      search: { id: "group-" + items[0].bundle, group: "other", text: keywords(label, "编组"),
        image: items.map(item => bindings.get(item.id)?.icon).find(Boolean) }, run: () => selectGroup(items)
    };
  });
  for (const card of cards) {
    const choice = card.kind === "library" ? { title: "Mangoo 资料库" } : bindings.get(card.id);
    const isWindow = card.kind === "window" || card.kind === "library";
    const group = isWindow ? choice ? "live" : "waiting" : card.kind === "media" ? "media" : "other";
    const folder = card.target?.kind === "folder" ? card.target.detail : undefined;
    const source = card.sourceTitle && card.sourceTitle !== card.name ? card.sourceTitle : undefined;
    const subtitle = [folder, source, choice?.title, card.app, card.target?.label].find(value => value && value !== card.name);
    const duplicate = counts.get(card.name)! > 1;
    const position = duplicate ? Math.round(card.x) + ", " + Math.round(card.y) : undefined;
    const stack = duplicate && card.tabOrder !== undefined ? "标签 " + (card.tabOrder + 1) : "标签堆";
    const state = card.bundle ? card.bundleName ?? "编组" : card.stack ? stack : card.group ? "平铺组" : undefined;
    const status = minimized(card) ? "已最小化" : card.collapsed ? "已折叠" :
      isWindow && !choice ? "待关联" : card.screenFixed ? "屏幕固定" : card.pinned ? "布局锁定" : undefined;
    const badge = numbers.has(card.id) ? "#" + numbers.get(card.id) : undefined;
    const detail = [state, subtitle, badge ? undefined : position].filter(Boolean).join(" · ");
    const collection = isWindow ? choice ? live : waiting : card.kind === "media" ? media : other;
    collection.push({
      label: card.name,
      secondary: detail,
      shortcut: badge ? status + " " + badge : status,
      icon: card.kind === "library" ? icons.Images : isWindow ? choice ? icons.LayoutPanelTop : icons.CircleDashed : card.kind === "folder" ? icons.Folder :
        card.kind === "media" ? card.media?.kind === "video" ? icons.FileVideo : icons.FileImage : icons.LayoutGrid,
      search: { id: "card-" + card.id, group, image: bindings.get(card.id)?.icon, target: card.target,
        minimized: minimized(card), badge, text: keywords(card.name, state, status, badge, card.app, source, choice?.title,
          card.target?.label, card.target?.detail, card.screenFixed ? "固定在屏幕上" : undefined,
          card.pinned ? "锁定布局" : undefined, isWindow && !choice ? "待关联" : undefined) },
      run: () => select(card)
    });
    for (const tile of card.tiles ?? []) {
      other.push({
        label: tile.name + " · " + card.name,
        secondary: tile.target?.detail,
        icon: icons.Bookmark,
        search: { id: "tile-" + card.id + "-" + tile.id, group: "other", image: tile.cardId ? bindings.get(tile.cardId)?.icon : undefined, target: tile.target,
          text: keywords(card.name, tile.name, tile.target?.label, tile.target?.detail) },
        run: () => select(card, tile)
      });
    }
  }
  return [bundles, live, waiting, media, other];
}
