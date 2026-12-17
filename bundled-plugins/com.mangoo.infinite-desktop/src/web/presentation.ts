import type { DesktopRect, WindowChoice } from "./bridge.ts";
import { heads, intersects, minimized, screen, WINDOW_TITLE_HEIGHT, type Card, type View } from "./layout.ts";

export function dockNumbers(cards: Card[], bindings: ReadonlyMap<string, WindowChoice>) {
  const byApp = new Map<string, string[]>();
  for (const card of cards) {
    if (!minimized(card)) continue;
    const app = (bindings.get(card.id)?.app ?? card.app)?.toLowerCase();
    if (!app) continue;
    const group = byApp.get(app);
    if (group) group.push(card.id);
    else byApp.set(app, [card.id]);
  }
  const result = new Map<string, number>();
  for (const ids of byApp.values()) {
    if (ids.length > 1) ids.forEach((id, i) => result.set(id, i + 1));
  }
  return result;
}

function contains(outer: DesktopRect, inner: DesktopRect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

export function windowFrame(c: Card, view: View, viewport: DesktopRect): DesktopRect {
  const pos = screen(view, c);
  const header = c.stack ? STACK_TAB_HEIGHT : 0;
  return {
    x: viewport.x + pos.x,
    y: viewport.y + pos.y + header * view.zoom,
    width: c.width * view.zoom,
    height: (c.height - header) * view.zoom
  };
}
export const STACK_TAB_HEIGHT = 36;

export function captionPlacement(caption: NonNullable<WindowChoice["caption"]>, card: DesktopRect, viewport: DesktopRect, zoom: number, stacked: boolean, badgeSpace = 0) {
  const width = Math.max(1, caption.width - 4), height = Math.max(1, caption.height - 4);
  const y = card.y + (stacked ? WINDOW_TITLE_HEIGHT : 0);
  const x = card.x + card.width;
  const inset = 2 / zoom;
  let right = (caption.right ?? 0) + inset, marginTop = (caption.top ?? 0) + inset;
  let room = card.width - right - inset, depth = card.y + card.height - y - marginTop - inset;
  if (zoom > 1) {
    const top = Math.max(marginTop, viewport.y - y + inset);
    const edge = Math.max(right, x - viewport.x - viewport.width + inset);
    const w = x - edge - Math.max(card.x, viewport.x) - inset;
    const h = Math.min(card.y + card.height, viewport.y + viewport.height) - y - top - inset;
    if (w * zoom >= 68 && h * zoom >= 22) {
      right = edge;
      marginTop = top;
      room = w;
      depth = h;
    }
  }
  // A mark cutting through the acrylic strip would split it into four HWNDs.
  if (badgeSpace) room = Math.min(room, x - right - Math.max(card.x, viewport.x) - badgeSpace / zoom);
  const scale = Math.max(0, Math.min(1 / zoom, room / width, depth / height));
  return { width: width * scale, height: height * scale, right, marginTop };
}
export function focusFrame(viewport: DesktopRect): DesktopRect {
  return { x: viewport.x + 12, y: viewport.y + 12, width: viewport.width - 24, height: viewport.height - 52 };
}
export function pairFrames(
  cards: Card[],
  ids: string[],
  bindings: Map<string, WindowChoice>,
  view: View,
  viewport: DesktopRect,
  visibleScreen: DesktopRect
) {
  if (ids.length !== 2) return null;
  const cells = heads(cards);
  const pair: { id: string; rect: DesktopRect }[] = [];
  for (const id of ids) {
    const c = cells.find((c) => c.id === id),
      choice = bindings.get(id);
    if (!c || c.kind !== "window" || c.stack || !choice || !/^explorer(?:\.exe)?$/i.test(choice.app)) return null;
    const pos = screen(view, c),
      full = { x: viewport.x + pos.x, y: viewport.y + pos.y, width: c.width * view.zoom, height: c.height * view.zoom };
    const rect = windowFrame(c, view, viewport);
    if (rect.width < 100 || rect.height < 64 || !contains(viewport, full) || !contains(visibleScreen, full)) return null;
    if (cells.slice(cells.indexOf(c) + 1).some((other) => intersects(c, other))) return null;
    pair.push({ id: choice.id, rect });
  }
  return intersects(pair[0].rect, pair[1].rect) ? null : pair;
}

const nativeMessages: Record<string, string> = {
  "application-size-unavailable": "应用无法采用这个尺寸，请放大卡片后再试。",
  "window-disconnected": "原窗口已关闭或失去关联，请选择已开的窗口。",
  "window-busy": "请先在 Windows 中完成当前对话框或拖放操作。",
  "window-taken-over": "窗口已在 Windows 中接手，请重新关联。",
  "window-outside-workspace": "请将窗口完整移入当前显示器上的画布。",
  "pair-outside-workspace": "请让两个窗口完整显示在同一显示器上，并留出间隔。",
  "window-position-unconfirmed": "Windows 尚未确认窗口的位置，请检查原窗后重试。",
  "pair-position-unconfirmed": "未能确认两个窗口均已就位，请检查原窗后重试。",
  "window-desktop-unavailable": "请切回原窗口所在的 Windows 桌面。",
  "window-no-longer-eligible": "当前窗口状态不支持原位操作，请在 Windows 中继续。",
  "window-access-denied": "Windows 未授予此窗口的操作权限。",
  "restore-window-in-windows": "请在 Windows 中展开原窗口，再进入画布。",
  "placement-unavailable": "Windows 暂时无法读取窗口位置。",
  "lease-expired": "桌面会话已结束，请重新进入无限桌面。"
};
export function describeNativeFailure(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return (
    Object.entries(nativeMessages).find(([code]) => raw.includes(code))?.[1] ??
    raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, "")
  );
}
