import { icons } from "@mangoo/web/plugin-host";
import { detach, groupLocked, heads, isApplication, removeFromGroup, ungroupSelection, type Card, type Snapshot, type Tile } from "./layout.ts";
import { alignmentMenu, type selectionState } from "./arrangement.ts";
import type { DesktopAction } from "./DesktopMenu.tsx";
import type { DesktopStore } from "./store.ts";

export function layoutActions(store: DesktopStore, actions: {
  save(): void;
  update(): void;
  shortcuts(): void;
  rename(snapshot: Snapshot): void;
  remove(snapshot: Snapshot): void;
  restore(id: string): Promise<void>;
  collectMissing(): void;
  missingCount: number;
}) {
  const { snapshots, showDots, active } = store.document;
  const current = store.activeSnapshot;
  const save: DesktopAction[] = [
    { label: current ? "布局另存为…" : "保存布局…", icon: icons.Bookmark,
      shortcut: current ? "Ctrl+Shift+S" : "Ctrl+S", run: actions.save }
  ];
  if (current) {
    save.unshift({ label: "更新此布局", icon: icons.RefreshCw, shortcut: "Ctrl+S", disabled: !store.snapshotDirty, run: actions.update });
    save.push(
      { label: "重命名布局…", icon: icons.Pencil, run: () => actions.rename(current) },
      { label: "删除布局…", icon: icons.Trash2, danger: true, run: () => actions.remove(current) }
    );
  }
  const saved: DesktopAction[] = snapshots.map(snapshot => ({
    label: snapshot.name,
    icon: snapshot.id === active ? icons.Check : icons.Layers,
    shortcut: snapshot.id === active && store.snapshotDirty ? "还原已存版本" : heads(snapshot.scene.cards).length + " 项",
    selected: snapshot.id === active,
    run: () => actions.restore(snapshot.id)
  }));
  const view: DesktopAction[] = [
    { label: showDots === false ? "显示画布网点" : "隐藏画布网点", icon: icons.Checkerboard, run: () => store.toggleDots() },
    { label: "快捷键与手势…", icon: icons.Keyboard, shortcut: "?", run: actions.shortcuts }
  ];
  if (actions.missingCount)
    view.unshift({ label: "打开缺少的窗口…", icon: icons.Play, shortcut: String(actions.missingCount), run: actions.collectMissing });
  return [saved, save, view];
}

const colors = [
  ["跟随主题", undefined], ["湖蓝", "#589ce8"], ["薄荷", "#44b999"], ["青柠", "#9aba53"],
  ["琥珀", "#e4a344"], ["珊瑚", "#e8776e"], ["玫瑰", "#da71aa"], ["紫罗兰", "#9c81e6"]
] as const;

export function bundleActions(cards: Card[], current: Card, actions: {
  connected(id: string): boolean;
  starting(card: Card): boolean;
  edit(cards: Card[]): void;
  focus(items: Card[]): void;
  open(items: Card[]): void;
  rename(): void;
  close?: (items: Card[]) => void;
}): DesktopAction[][] {
  const bundle = current.bundle;
  if (!bundle) return [];
  const group = cards.filter(c => c.bundle === bundle);
  const locked = group.some(c => c.pinned);
  const apps = group.filter(isApplication);
  const live = apps.filter(c => actions.connected(c.id));
  const pending = apps.some(c => actions.starting(c));
  const waiting = apps.filter(c => c.target && !actions.connected(c.id));
  const minimized = apps.filter(c => c.collapsed);
  const update = (patch: Partial<Card>) => cards.map(c => c.bundle === bundle ? { ...c, ...patch } : c);
  const operations: DesktopAction[] = [];
  if (waiting.length || pending) operations.push({
    label: pending ? "正在启动…" : "启动整组", icon: icons.Play, shortcut: String(waiting.length),
    run: () => actions.open(group), disabled: pending
  });
  else if (minimized.length) operations.push({
    label: "还原整组", icon: icons.ExternalLink, shortcut: String(minimized.length), run: () => actions.open(group)
  });
  if (group.some(c => !c.collapsed)) operations.push({
    label: "查看整组", icon: icons.LocateFixed, run: () => actions.focus(group)
  });
  if (apps.length > minimized.length) operations.push({
    label: "最小化整组", icon: icons.Minus, run: () => actions.edit(cards.map(c =>
      c.bundle === bundle && isApplication(c) ? { ...c, collapsed: true } : c))
  });
  const appearance: DesktopAction[] = [
    { label: "重命名组…", icon: icons.Pencil, run: actions.rename },
    { label: "组颜色", icon: icons.Palette, children: [colors.map(([label, bundleColor]) => ({
      label, swatch: bundleColor ?? "var(--accent)", selected: current.bundleColor === bundleColor,
      preview: () => update({ bundleColor }), run: () => actions.edit(update({ bundleColor }))
    }))] },
    ...alignmentMenu(cards, group, actions.edit, bundle),
    { label: locked ? "解锁整组" : "锁定整组", icon: locked ? icons.PinOff : icons.Pin,
      run: () => actions.edit(update({ pinned: !locked })) }
  ];
  const end: DesktopAction[] = [
    { label: "取消编组", icon: icons.Layers, shortcut: "Ctrl+Shift+G", disabled: locked,
      run: () => actions.edit(ungroupSelection(cards, [current.id])) }
  ];
  if (live.length && actions.close) end.push({
    label: "关闭组内窗口…", icon: icons.X, danger: true, shortcut: String(live.length),
    run: () => actions.close?.(live)
  });
  return [operations, appearance, end];
}

interface CardControls {
  primary: DesktopAction[];
  arrange: DesktopAction[][];
  tiles: DesktopAction[];
  pinTile(launcherId?: string): void;
  edit(cards: Card[]): void;
  rename(): void;
  group: DesktopAction[][];
  join(bundle: string): void;
  remove(): void;
  close?(): Promise<void>;
  connected: number;
}

export function cardActions(cards: Card[], state: ReturnType<typeof selectionState>, current: Card, actions: CardControls): DesktopAction[][] {
  const { chosen, targets } = state;
  const multi = targets.length > 1;
  const bundled = chosen.some(c => c.bundle);
  const locked = chosen.some(c => c.pinned || groupLocked(cards, c));
  const launchers = cards.filter(c => c.kind === "launcher");
  const personal: DesktopAction[] = [];
  if (current.kind === "launcher") {
    personal.push({ label: "添加磁贴…", icon: icons.Plus, children: [actions.tiles], disabled: current.pinned });
  } else if (launchers.length > 1) {
    personal.push({ label: "固定到启动区", icon: icons.LayoutGrid, children: [launchers.map(c => ({
      label: c.name, disabled: c.pinned, icon: icons.LayoutGrid,
      shortcut: c.pinned ? "已固定" : (c.tiles?.length ?? 0) + " 项", run: () => actions.pinTile(c.id)
    }))] });
  } else {
    personal.push({ label: "固定到启动区", icon: icons.LayoutGrid, disabled: launchers[0]?.pinned, run: () => actions.pinTile() });
  }
  const rename = { label: "重命名…", icon: icons.Pencil, shortcut: multi ? undefined : "F2", run: actions.rename };
  if (!actions.close) personal.push(rename);
  if (current.stack) personal.push({ label: "从标签堆移出", icon: icons.Layers, disabled: current.pinned,
    run: () => actions.edit(detach(cards, current.id, { x: current.x + 40, y: current.y + 56 })) });
  if (current.bundle) {
    personal.push({ label: "组操作", icon: icons.Layers3, children: actions.group });
    personal.push({ label: "从组中移出", icon: icons.Layers, disabled: locked,
      run: () => actions.edit(removeFromGroup(cards, current.id)) });
  }
  if (!locked && !targets.some(c => c.screenFixed)) {
    const groups = new Map<string, Card>();
    const unavailable = new Set(cards.filter(c => c.pinned).map(c => c.bundle));
    for (const c of cards) if (c.bundle && !unavailable.has(c.bundle)) groups.set(c.bundle, c);
    const destinations: DesktopAction[] = [];
    for (const [id, c] of groups) if (targets.some(t => t.bundle !== id)) {
      destinations.push({ label: c.bundleName || c.name, swatch: c.bundleColor ?? "var(--accent)",
        run: () => actions.join(id) });
    }
    if (destinations.length) personal.push({ label: "加入组", icon: icons.Layers3, children: [destinations] });
  }
  const scope = multi ? targets.length + " 项" : undefined;
  const lock = { label: locked ? "解锁位置" : current.kind === "window" || current.kind === "library" ? "锁定布局" : "固定位置",
    icon: locked ? icons.PinOff : icons.Pin, shortcut: scope,
    run: () => actions.edit(cards.map(c => chosen.includes(c) ? { ...c, pinned: !locked } : c)) };
  const quick = actions.arrange.flat().filter(item => item.actionId);
  const selection: DesktopAction[] = [
    ...quick,
    ...(actions.close || bundled ? [] : [lock]),
    { label: "排列与层级…", icon: icons.Layers3, shortcut: scope,
      children: actions.arrange.map(section => section.filter(a => !quick.includes(a))).filter(section => section.length) }
  ];
  const returnAll = actions.connected > 0 && actions.connected === targets.length;
  const remove = { label: returnAll ? "移回桌面" : "移出画布", icon: returnAll ? icons.ExternalLink : icons.Trash2,
    danger: !returnAll, disabled: locked,
    shortcut: scope ?? "Del", run: actions.remove };
  if (actions.close) {
    const close = { label: "关闭窗口", icon: icons.X, danger: true, run: actions.close };
    if (current.collapsed) return [actions.primary, ...current.bundle ? [[{ label: "组操作", icon: icons.Layers3, children: actions.group }]] : [], [remove, close]];
    const primary = actions.primary.filter(a => a.actionId !== "configure");
    const options = actions.primary.filter(a => a.actionId === "configure");
    selection.push({ label: "窗口设置", icon: icons.Settings2, children: [bundled ? [rename] : [rename, lock], options] });
    return [primary, personal, selection, [remove, close]];
  }
  return [actions.primary, personal, selection, [remove]];
}

export function tileActions(cards: Card[], launcher: Card, tile: Tile, actions: {
  open(): void;
  rename(): void;
  appearance(): void;
  retarget(): Promise<void>;
  edit(cards: Card[]): void;
}): DesktopAction[][] {
  const disabled = launcher.pinned;
  const others = cards.filter(c => c.kind === "launcher" && c.id !== launcher.id);
  const without = { ...launcher, tiles: launcher.tiles!.filter(item => item.id !== tile.id) };
  const settings: DesktopAction[] = [
    { label: "重命名磁贴…", icon: icons.Pencil, disabled, run: actions.rename },
    { label: "图标与颜色…", icon: icons.Palette, disabled, run: actions.appearance },
    { label: tile.target?.kind === "folder" ? "重新选择目录…" : tile.target?.kind === "shortcut" ? "重新选择快捷方式…" : "选择启动应用…",
      icon: icons.Link, disabled, run: actions.retarget }
  ];
  if (others.length) settings.push({
    label: "移到其他启动区", icon: icons.FolderInput, disabled, children: [others.map(destination => ({
      label: destination.name, icon: icons.LayoutGrid, disabled: destination.pinned,
      run: () => actions.edit(cards.map(c => {
        if (c === launcher) return without;
        if (c !== destination) return c;
        return { ...c, collapsed: false, tiles: [...(c.tiles ?? []), tile] };
      }))
    }))]
  });
  return [[{ label: "打开或定位", icon: icons.ExternalLink, run: actions.open }], settings, [
    { label: "移除磁贴", icon: icons.Trash2, disabled, danger: true,
      run: () => actions.edit(cards.map(c => c === launcher ? without : c)) }
  ]];
}
