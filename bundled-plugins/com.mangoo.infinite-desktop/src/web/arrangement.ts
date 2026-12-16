import { icons, type AppIcon } from "@mangoo/web/plugin-host";
import { alignSelection, distributeSelection, packBundle, selectionUnits, type Alignment } from "./align.ts";
import {
  arrange, box, heads, isApplication, minimized, onCanvas, resize, tidy, uid, units, type Arrangement, type Card
} from "./layout.ts";
import type { DesktopAction } from "./DesktopMenu.tsx";

const modes: [Arrangement, string, AppIcon][] = [
  ["row", "横向平铺", icons.GalleryVerticalEnd],
  ["column", "纵向平铺", icons.LayoutList],
  ["grid", "网格排列", icons.LayoutGrid],
  ["stack", "标签堆叠", icons.Layers]
];

const alignments: [Alignment, string][] = [
  ["left", "左对齐"], ["center", "水平居中"], ["right", "右对齐"],
  ["top", "顶端对齐"], ["middle", "垂直居中"], ["bottom", "底端对齐"]
];

export function alignmentMenu(cards: Card[], items: Card[], edit: (cards: Card[]) => void, within?: string): DesktopAction[] {
  const ids = items.map(c => c.id);
  const shapes = selectionUnits(cards, ids, within);
  const count = shapes.length;
  if (count < 2 || shapes.every(s => s.locked) || items.some(c => c.screenFixed)) return [];
  const operation = (label: string, compute: () => Card[]): DesktopAction => ({
    label, preview: compute, run: () => edit(compute())
  });
  const align = alignments.map(([edge, name]) => operation(name, () => alignSelection(cards, ids, edge, within)));
  const spacing = count < 3 ? [] : [
    operation("水平等间距", () => distributeSelection(cards, ids, "x", within)),
    operation("垂直等间距", () => distributeSelection(cards, ids, "y", within))
  ];
  const pack = within && !items.some(c => c.pinned) ? [
    operation("横向排齐", () => packBundle(cards, within, "row")),
    operation("纵向排齐", () => packBundle(cards, within, "column")),
    operation("网格排齐", () => packBundle(cards, within, "grid"))
  ] : [];
  return [{ label: within ? "对齐组内窗口" : "对齐所选对象…", icon: icons.LocateFixed,
    children: [pack, align.slice(0, 3), align.slice(3), spacing] }];
}

type Direction = "front" | "back" | "up" | "down";
function reorder(cards: Card[], chosen: Card[], direction: Direction) {
  const selected = new Set(chosen);
  if (direction === "front") return [...cards.filter(c => !selected.has(c)), ...chosen];
  if (direction === "back") return [...chosen, ...cards.filter(c => !selected.has(c))];
  const next = [...cards];
  const step = direction === "down" ? -1 : 1;
  for (const c of step === 1 ? [...chosen].reverse() : chosen) {
    const i = next.indexOf(c);
    const other = next[i + step];
    if (other && !selected.has(other)) {
      next[i] = other;
      next[i + step] = c;
    }
  }
  return next;
}

export function selectionState(cards: Card[], ids: string[]) {
  const keys = new Set(ids);
  const direct = ids.length ? cards.filter(c => keys.has(c.id)) : [];
  const active = direct.filter(c => !minimized(c)).map(c => c.id);
  const chosen = active.length ? units(cards, active) : direct;
  const wholeGroups = active.length ? units(cards, active, true) : [];
  const cells = heads(chosen.filter(c => !minimized(c)));
  const targets = cells.length ? cells : direct;
  const locked = chosen.some(c => c.pinned || c.screenFixed);
  const bundled = !!cells.length && chosen.some(c => c.bundle);
  const sameBundle = bundled && chosen.every(c => c.bundle === chosen[0].bundle);
  const oneBundle = sameBundle && cells.length > 1 && cards.every(c =>
    c.bundle !== chosen[0].bundle || minimized(c) || chosen.includes(c));
  return {
    chosen, wholeGroups, cells, targets, locked, oneBundle,
    windows: cells.filter(isApplication),
    canGroup: cells.length >= 2 && !sameBundle && !wholeGroups.some(c => c.pinned || c.screenFixed),
    canUngroup: bundled && !locked
  };
}

interface SelectionActions {
  cards: Card[];
  ids: string[];
  selection: ReturnType<typeof selectionState>;
  group(undo: boolean): void;
  minimize?: () => void;
  clear(): void;
  edit(cards: Card[]): void;
  tileVisible?: () => void;
  selectItems(items: Card[]): void;
  collectWindows(): void;
  history(redo: boolean): void;
  canUndo: boolean;
  canRedo: boolean;
}

/** The preview and the committed operation share the same geometry. */
export function arrangementActions(p: SelectionActions): DesktopAction[][] {
  const { cards, ids } = p;
  const { chosen, cells, wholeGroups, locked, oneBundle, canGroup, canUngroup } = p.selection;
  const sections: DesktopAction[][] = [];
  const operation = (label: string, compute: () => Card[], icon?: AppIcon): DesktopAction => ({
    label, icon, preview: compute, run: () => p.edit(compute())
  });
  const selection: DesktopAction[] = [];
  const all = heads(cards.filter(onCanvas));
  const windows = all.filter(c => c.kind === "window" || c.kind === "library");
  if (windows.length && (windows.length !== ids.length || windows.some(c => !ids.includes(c.id)))) {
    selection.push({ label: "选择全部窗口", icon: icons.CheckSquare, shortcut: String(windows.length), run: () => p.selectItems(windows) });
  }
  if (all.length > windows.length && cells.length !== all.length) {
    selection.push({ label: "全选对象", icon: icons.LayoutGrid, shortcut: "Ctrl+A", run: () => p.selectItems(all) });
  }
  if (!all.length) selection.push({ label: "收纳窗口…", icon: icons.Plus, shortcut: "Ctrl+O", run: p.collectWindows });
  if (cells.length > 1) selection.push({ label: "取消选择", icon: icons.X, shortcut: "Esc", run: p.clear });
  const automatic = p.tileVisible && { label: "自动排列可见窗口", icon: icons.Sparkles, shortcut: "Alt+A", run: p.tileVisible };
  if (automatic && cells.length < 2) sections.push([automatic]);
  const geometry: DesktopAction[] = [];
  if (canGroup)
    geometry.push({ actionId: "group", label: "编组", shortcut: "Shift+G", icon: icons.Layers3,
      run: () => p.group(false) });
  if (canUngroup)
    geometry.push({ actionId: "ungroup", label: "取消编组", shortcut: "Ctrl+Shift+G", icon: icons.Layers,
      run: () => p.group(true) });
  if (p.minimize) geometry.push({ actionId: "minimize", label: "最小化所选窗口", shortcut: "M", icon: icons.Minus, run: p.minimize });
  if (cells.length >= 2 && !locked) {
    for (const [mode, name, icon] of modes) {
      if (mode === "stack" && chosen.some(c => c.kind === "launcher" || c.kind === "media")) continue;
      const layout = () => arrange(cards, ids, mode, uid());
      geometry.push({ label: name, icon, preview: layout, run: () => {
        const next = layout();
        p.edit(next);
        p.selectItems(heads(units(next, ids).filter(c => !minimized(c))));
      } });
    }
  }
  if (wholeGroups.some(c => c.group) && !wholeGroups.some(c => c.pinned)) {
    const items = new Set(wholeGroups);
    geometry.push(operation("解除平铺", () => tidy(cards.map(c => items.has(c) ? { ...c, group: undefined } : c)), icons.LayoutPanelTop));
  }
  geometry.push(...alignmentMenu(cards, wholeGroups, p.edit, oneBundle ? chosen[0].bundle : undefined));
  sections.push(geometry);
  if (automatic && cells.length >= 2) sections.push([automatic]);
  sections.push(selection);
  if (cells.length && (cells.length === 1 || oneBundle) && !wholeGroups.some(c => c.pinned)) {
    const c = cells[0];
    const bounds = box(wholeGroups);
    const scale = (factor: number) =>
      resize(cards, c.id, "se", bounds.width * (factor - 1), bounds.height * (factor - 1), true, wholeGroups);
    sections.push([
      operation(oneBundle ? "放大整组" : "放大尺寸", () => scale(1.2), icons.Maximize2),
      operation(oneBundle ? "缩小整组" : "缩小尺寸", () => scale(1 / 1.2), icons.Minimize2)
    ]);
  }
  if (cells.length && !locked && all.some(c => !chosen.includes(c))) {
    const layers: [Direction, string, AppIcon][] = [
      ["front", "置于顶层", icons.StackTop], ["up", "上移一层", icons.ChevronUp],
      ["down", "下移一层", icons.ChevronDown], ["back", "置于底层", icons.Layers3]
    ];
    sections.push(layers.map(([direction, label, icon]) => ({
      label, icon, run: () => p.edit(reorder(cards, chosen, direction))
    })));
  }
  if (chosen.some(c => c.pinned) && !chosen.some(c => c.bundle)) sections.push([{ label: "解锁位置", icon: icons.PinOff,
    run: () => p.edit(cards.map(c => chosen.includes(c) ? { ...c, pinned: false } : c)) }]);
  if (p.canUndo || p.canRedo) sections.push([
    { label: "撤销", shortcut: "Ctrl+Z", icon: icons.RotateCcw, disabled: !p.canUndo, run: () => p.history(false) },
    { label: "重做", shortcut: "Ctrl+Y", icon: icons.RotateCw, disabled: !p.canRedo, run: () => p.history(true) }
  ]);
  return sections;
}
