import { useRef, useState, type RefObject } from "react";
import {
  icons, LiquidGlassButton, ModalSurface, OverlayDialogActions, OverlayDialogBody, OverlayDialogHeader,
  OverlayField, QuietButton
} from "@mangoo/web/plugin-host";
import { labelOf, type Card, type Snapshot } from "./layout.ts";
import type { InfiniteDesktopBridge } from "./bridge.ts";
import { TileIcon } from "./Canvas.tsx";
import { keywords } from "./objectSearch.ts";

export interface TextDialog {
  name: string;
  title: string;
  save(value: string): void;
  validate?(value: string): string;
}

interface DialogProps {
  opener: RefObject<HTMLElement>;
  close(): void;
}

const shortcuts = [
  ["画布视角", [
    ["平移画布", "中键拖动"], ["方向标签", "H"], ["上下滚动", "滚轮"], ["横向滚动", "Shift + 滚轮"],
    ["保持缩放", "+ / −"], ["原始比例", "0"], ["查看全部 / 聚焦所选", "1 / 2"], ["上一视角", "Backspace"]
  ]],
  ["窗口导航", [
    ["收纳窗口", "Ctrl + O"], ["查找对象", "Ctrl + F"], ["上一个 / 下一个", "[ / ]"],
    ["按方向切换", "Alt + 方向键"], ["最小化 / 还原", "M"], ["切换小地图", "Shift + M"], ["移动小地图", "Shift + 拖动"]
  ]],
  ["选择与整理", [
    ["追加选择", "Ctrl + 框选"], ["编组", "Shift + G / Ctrl + G"], ["取消编组", "Ctrl + Shift + G"],
    ["排列可见窗口", "Alt + A"], ["撤销 / 重做", "Ctrl + Z / Y"], ["移出画布", "Del"], ["取消多选", "Esc"]
  ]],
  ["工作区", [
    ["显示导航", "Win"], ["居中并进入窗口", "Win + 左键"], ["跨窗口平移", "Win + 中键拖动"], ["临时缩放，松手回到 100%", "Win + 滚轮"],
    ["保存布局", "Ctrl + S"], ["布局另存为", "Ctrl + Shift + S"], ["全屏画布", "F11"], ["快捷键与手势", "?"]
  ]]
] as const;

export function ShortcutsDialog({ open, close, opener, native, fullscreen }: DialogProps & {
  open: boolean;
  native: boolean;
  fullscreen: boolean;
}) {
  return <ModalSurface
    id="infd-shortcuts" className="library-operation-dialog infd-keys" rootId="plugin-view" open={open}
    ariaLabelledBy="infd-shortcuts-title" onDismiss={close} restoreFocusRef={opener}
  >
    <OverlayDialogHeader title="快捷键与手势" titleId="infd-shortcuts-title" />
    <OverlayDialogBody>
      {shortcuts.map(([title, items]) => <section key={title}>
        <h3>{title}</h3>
        <dl>{items.map(([label, keys]) => {
          if ((!native && keys.startsWith("Win")) || (!fullscreen && keys === "F11")) return null;
          return <div key={label}><dt>{label}</dt><dd><kbd>{keys}</kbd></dd></div>;
        })}</dl>
      </section>)}
    </OverlayDialogBody>
    <OverlayDialogActions>
      <LiquidGlassButton type="button" onClick={close}>关闭</LiquidGlassButton>
    </OverlayDialogActions>
  </ModalSurface>;
}

export function NameDialog({ dialog, opener, close, change, input }: DialogProps & {
  dialog: TextDialog | null;
  change(dialog: TextDialog): void;
  input: RefObject<HTMLInputElement>;
}) {
  const text = dialog?.name.trim() ?? "";
  const error = text ? dialog?.validate?.(text) : "";
  return <ModalSurface
    id="infd-name" className="library-operation-dialog" rootId="plugin-view" open={!!dialog}
    ariaLabelledBy="infd-name-title" onDismiss={close} initialFocusRef={input} restoreFocusRef={opener}
  >
    <OverlayDialogHeader title={dialog?.title ?? ""} titleId="infd-name-title" />
    <form onSubmit={e => {
      e.preventDefault();
      if (!dialog || !text || error) return;
      dialog.save(labelOf(text, "布局"));
      close();
    }}>
      <OverlayDialogBody>
        <OverlayField inputRef={input} aria-label="名称" autoComplete="off" maxLength={240}
          value={dialog?.name ?? ""} error={error} onFocus={e => e.currentTarget.select()}
          onChange={e => { if (dialog) change({ ...dialog, name: e.target.value }); }} />
      </OverlayDialogBody>
      <OverlayDialogActions>
        <LiquidGlassButton type="button" onClick={close}>取消</LiquidGlassButton>
        <LiquidGlassButton tone="primary" type="submit" disabled={!text || !!error}>保存</LiquidGlassButton>
      </OverlayDialogActions>
    </form>
  </ModalSurface>;
}

export function DeleteLayoutDialog({ snapshot, close, opener, remove }: DialogProps & {
  snapshot: Snapshot | null;
  remove(id: string): void;
}) {
  return <ModalSurface
    id="infd-delete-layout" className="library-operation-dialog library-forget-dialog" rootId="plugin-view"
    open={!!snapshot} ariaLabelledBy="infd-delete-title" onDismiss={close} restoreFocusRef={opener}
  >
    <OverlayDialogHeader title="删除布局" titleId="infd-delete-title" />
    <OverlayDialogBody>
      <p className="infd-dialog-delete">删除「{snapshot?.name}」？已打开的窗口会保留。</p>
    </OverlayDialogBody>
    <OverlayDialogActions>
      <LiquidGlassButton type="button" onClick={close}>取消</LiquidGlassButton>
      <LiquidGlassButton type="button" tone="danger" onClick={() => {
        if (snapshot) remove(snapshot.id);
        close();
      }}>删除</LiquidGlassButton>
    </OverlayDialogActions>
  </ModalSurface>;
}

export function CloseGroupDialog({ items, close, opener, confirm }: DialogProps & {
  items: Card[];
  confirm(): void;
}) {
  const withoutTarget = items.filter(c => !c.target).length;
  return <ModalSurface id="infd-close-group" className="library-operation-dialog library-forget-dialog" rootId="plugin-view"
    open={!!items.length} ariaLabelledBy="infd-close-group-title" onDismiss={close} restoreFocusRef={opener}>
    <OverlayDialogHeader title={"关闭组内 " + items.length + " 个窗口？"} titleId="infd-close-group-title" />
    <OverlayDialogBody>
      <p className="infd-dialog-delete">{items.slice(0, 3).map(c => c.name).join("、")}{items.length > 3 ? " 等" : ""}</p>
      <p>保留组和窗口位置。再次启动时，打开的文档和标签页由应用自行恢复。</p>
      {withoutTarget > 0 && <p>{withoutTarget} 个窗口没有启动项，关闭后需要手动关联。</p>}
    </OverlayDialogBody>
    <OverlayDialogActions>
      <LiquidGlassButton type="button" onClick={close}>取消</LiquidGlassButton>
      <LiquidGlassButton type="button" tone="danger" onClick={confirm}>关闭窗口</LiquidGlassButton>
    </OverlayDialogActions>
  </ModalSurface>;
}

export function MissingWindowsDialog({ cards, searchable, bridge, close, opener, launch }: DialogProps & {
  cards: Card[] | null;
  searchable: boolean;
  bridge: InfiniteDesktopBridge;
  launch(cards: Card[]): void;
}) {
  const [selected, setSelected] = useState<Set<string>>();
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const terms = keywords(query).split(" ").filter(Boolean);
  const all = cards ?? [];
  const visible = !terms.length ? all : all.filter(c => {
    const text = keywords(c.name, c.sourceTitle, c.app, c.target?.label, c.target?.detail);
    return terms.every(term => text.includes(term));
  });
  const checked = (c: Card) => selected?.has(c.id) ?? !searchable;
  const included = all.filter(checked);
  const hidden = included.length - visible.filter(checked).length;
  const allVisible = visible.length > 0 && visible.every(checked);
  function toggle(items: Card[], on: boolean) {
    const next = new Set(included.map(c => c.id));
    for (const card of items) {
      if (on) next.add(card.id);
      else next.delete(card.id);
    }
    setSelected(next);
  }
  function resetFilter() {
    setQuery("");
    search.current?.focus({ preventScroll: true });
  }
  function dismiss() {
    setSelected(undefined);
    setQuery("");
    close();
  }
  return <ModalSurface
    id="infd-missing" className="library-operation-dialog infd-restore" rootId="plugin-view" open={cards !== null}
    initialFocusRef={searchable ? search : undefined}
    ariaLabelledBy="infd-missing-title" onDismiss={dismiss} restoreFocusRef={opener}
  >
    <OverlayDialogHeader title="打开缺少的窗口" titleId="infd-missing-title" />
    <OverlayDialogBody>
      {searchable && <OverlayField inputRef={search} type="search" aria-label="搜索待打开的窗口"
        autoComplete="off" placeholder="搜索窗口、应用或路径" value={query}
        onChange={e => { setQuery(e.target.value); if (list.current) list.current.scrollTop = 0; }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.keyCode === 229 || e.key !== "ArrowDown") return;
          e.preventDefault();
          list.current?.querySelector("button")?.focus();
        }} />}
      {cards && (searchable || cards.length > 2) && <div className="infd-restore-selection">
        <span role="status">已选 {included.length} / {cards.length}</span>
        {hidden > 0 && <QuietButton type="button" onClick={resetFilter}>筛选外已选 {hidden} 项</QuietButton>}
        <QuietButton type="button" disabled={!visible.length} onClick={() => toggle(visible, !allVisible)}>
          {terms.length ? allVisible ? "取消选择结果" : "全选结果" : allVisible ? "取消全选" : "全选"}
        </QuietButton>
      </div>}
      <div className="infd-restore-list" data-searchable={searchable || undefined} ref={list}
        onKeyDown={e => {
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          const row = (e.target as HTMLElement).closest("button");
          if (!row) return;
          e.preventDefault();
          const next = e.key === "ArrowDown" ? row.nextElementSibling : row.previousElementSibling ?? search.current;
          if (next instanceof HTMLElement) next.focus();
        }}>
        {!visible.length && <div className="infd-restore-empty" role="status">
          {all.length ? <>没有匹配的窗口<QuietButton type="button" onClick={resetFilter}>清除搜索</QuietButton></> : "没有待启动的窗口"}
        </div>}
        {visible.map(card => {
          const detail = [card.target?.detail, card.sourceTitle, card.target?.label, card.app]
            .find(label => label && label !== card.name);
          const Icon = checked(card) ? icons.CheckSquare : icons.Square;
          return <QuietButton key={card.id} type="button" role="checkbox" aria-checked={checked(card)}
            aria-label={card.name} aria-description={detail} title={detail ? card.name + "\n" + detail : card.name}
            onClick={() => toggle([card], !checked(card))}>
            <Icon size={17} aria-hidden="true" />
            <TileIcon tile={{ target: card.target, icon: null, color: null }} bridge={bridge} size={22} />
            <span className="infd-restore-copy">
              <strong>{card.name}</strong>
              {detail && <small>{detail}</small>}
            </span>
          </QuietButton>;
        })}
      </div>
    </OverlayDialogBody>
    <OverlayDialogActions>
      <LiquidGlassButton type="button" onClick={dismiss}>取消</LiquidGlassButton>
      <LiquidGlassButton tone="primary" type="button" disabled={!included.length}
        onClick={() => { dismiss(); launch(included); }}>
        {cards && cards.length > 1 ? "打开 (" + included.length + ")" : "打开"}
      </LiquidGlassButton>
    </OverlayDialogActions>
  </ModalSurface>;
}
