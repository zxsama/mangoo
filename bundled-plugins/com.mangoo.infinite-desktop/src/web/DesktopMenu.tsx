import { Fragment, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  AnchoredOverlay, icons, OverlayMenuItem, OverlayMenuList, OverlayMenuSearchField,
  pointOverlayAnchor, QuietButton, SettingsSegmented, type AppIcon
} from "@mangoo/web/plugin-host";
import { TileIcon, type CanvasMenu } from "./Canvas.tsx";
import type { Card, Tile } from "./layout.ts";
import type { InfiniteDesktopBridge } from "./bridge.ts";
import { searchRows } from "./objectSearch.ts";
import "./menus.css";

export type Menu = Omit<CanvasMenu, "type"> & {
  type: CanvasMenu["type"] | "arrange" | "layouts" | "locate";
  titlebar?: boolean;
  filter?: SearchGroup;
};

export type SearchGroup = "all" | "live" | "minimized" | "waiting" | "media" | "other";
interface ActionInfo {
  actionId?: "group" | "ungroup" | "configure" | "minimize";
  label: string;
  icon?: AppIcon;
  swatch?: string;
  shortcut?: string;
  secondary?: string;
  disabled?: boolean;
  danger?: boolean;
  selected?: boolean;
  preview?(): Card[];
  search?: { id: string; group: SearchGroup; text: string; minimized?: boolean; badge?: string; image?: string; target?: Tile["target"] };
}

export type DesktopAction = ActionInfo & (
  | { run(): void | Promise<unknown>; children?: never }
  | { children: DesktopAction[][]; run?: never }
);

const filters = [
  { value: "all", label: "全部" }, { value: "live", label: "已收纳" },
  { value: "minimized", label: "最小化" }, { value: "waiting", label: "待关联" },
  { value: "media", label: "媒体" }, { value: "other", label: "部件" }
] as const;

interface Props {
  menu: Menu;
  bridge: InfiniteDesktopBridge;
  sections: DesktopAction[][];
  canvas: RefObject<HTMLDivElement>;
  close(): void;
  preview(cards: Card[] | null): void;
  report(error: unknown): void;
}

function SearchIcon({ action, bridge }: { action: DesktopAction; bridge: InfiniteDesktopBridge }) {
  const { image, target } = action.search!;
  const [missing, setMissing] = useState<string>();
  if (image && image !== missing) return <img src={image} className="infd-target-icon" alt="" width={20} height={20}
    draggable={false} onError={() => setMissing(image)} />;
  if (target) return <TileIcon tile={{ target, icon: null, color: null }} bridge={bridge} size={20} />;
  return action.icon ? <action.icon size={18} /> : null;
}

interface Branch {
  trigger: HTMLButtonElement;
  label: string;
  keyboard: boolean;
}

export function DesktopMenu({ menu, sections, canvas, bridge, close, preview, report }: Props) {
  const anchor = useMemo(() => menu.trigger ?? pointOverlayAnchor(menu.point.x, menu.point.y), [menu]);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState<SearchGroup>(menu.filter ?? "all");
  const [cursor, setCursor] = useState<string>();
  const [path, setPath] = useState<Branch[]>([]);
  const hover = useRef<number>();
  const cancelHover = () => clearTimeout(hover.current);
  const locating = menu.type === "locate";
  const titlebar = menu.titlebar;
  useLayoutEffect(() => {
    setGroup(menu.filter ?? "all");
    setCursor(undefined);
    setQuery("");
    setPath([]);
    return cancelHover;
  }, [menu]);

  const rows = useMemo(() => locating ? searchRows(sections, group, query) : sections, [locating, sections, group, query]);
  const results = useMemo(() => locating ? rows.flat() : [], [locating, rows]);
  const active = results.find(a => a.search?.id === cursor) ?? results[0];
  const resultIds = useMemo(() => new Map(results.map((a, i) => [a, "infd-result-" + i])), [results]);
  const activeId = active && resultIds.get(active);
  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId, group, query]);
  function filter(value: SearchGroup) {
    setGroup(value);
    setCursor(undefined);
    search.current?.focus({ preventScroll: true });
  }
  const levels = [rows];
  for (const { label } of path) {
    const children = levels.at(-1)!.flat().find(action => action.label === label)?.children;
    if (!children) break;
    levels.push(children);
  }
  const idFor = (depth: number) => depth ? "infd-submenu-" + depth : "infd-menu";
  function goBack(depth: number, focus = false) {
    cancelHover();
    preview(null);
    if (focus) path[depth - 1]?.trigger.focus({ preventScroll: true });
    setPath(previous => previous.slice(0, depth - 1));
  }

  function activate(action: DesktopAction, trigger: HTMLButtonElement, depth: number, keyboard: boolean) {
    cancelHover();
    if (action.disabled) return;
    preview(null);
    if (action.children) {
      setPath(previous => [...previous.slice(0, depth), { label: action.label, trigger, keyboard }]);
      return;
    }
    close();
    try {
      void Promise.resolve(action.run()).catch(report);
    } catch (error) {
      report(error);
    }
  }

  function renderSection(section: DesktopAction[], depth: number) {
    return section.map((a, index) => <OverlayMenuItem
      key={a.search?.id ?? index}
      id={resultIds.get(a)}
      role={a.search ? "option" : undefined}
      title={a.search && a.secondary ? a.label + "\n" + a.secondary : a.label}
      aria-label={a.label}
      aria-description={a.search ? [a.secondary, a.shortcut].filter(Boolean).join(" · ") || undefined : a.secondary}
      secondary={a.secondary}
      disabled={a.disabled}
      selected={a.search ? a === active : a.selected}
      onFocus={a.search ? () => setCursor(a.search!.id) : undefined}
      danger={a.danger}
      submenu={!!a.children}
      aria-expanded={a.children ? path[depth]?.label === a.label : undefined}
      aria-controls={a.children && path[depth]?.label === a.label ? idFor(depth + 1) : undefined}
      shortcut={group === "minimized" ? a.search?.badge : group === "waiting" && a.shortcut === "待关联" ? undefined : a.shortcut}
      icon={a.search ? <SearchIcon action={a} bridge={bridge} /> : a.swatch ?
        <span className="infd-bundle-dot" style={{ background: a.swatch }} /> : a.icon && <a.icon size={titlebar ? 16 : 14} />}
      onPointerEnter={event => {
        cancelHover();
        if (event.pointerType === "touch" || a.disabled) return;
        const trigger = event.currentTarget;
        if (trigger === path[depth]?.trigger) return;
        if (!a.children && !path[depth] && !a.preview) return;
        hover.current = window.setTimeout(() => {
          if (!trigger.isConnected) return;
          if (a.children) return activate(a, trigger, depth, false);
          if (path[depth]) setPath(previous => previous.slice(0, depth));
          if (a.preview) {
            try { preview(a.preview()); } catch { preview(null); }
          }
        }, path[depth] ? 210 : 120);
      }}
      onPointerLeave={() => { cancelHover(); if (a.preview) preview(null); }}
      onClick={e => activate(a, e.currentTarget, depth, true)}
    >
      {a.label}
    </OverlayMenuItem>);
  }

  function list(sections: DesktopAction[][], depth: number, focus: boolean) {
    return <OverlayMenuList
      ariaLabel={depth ? path[depth - 1].label : locating ? "定位结果" : "桌面操作"}
      role={locating ? "listbox" : "menu"}
      id={locating ? "infd-results" : undefined}
      className={titlebar ? "overlay-titlebar-menu" : undefined}
      autoFocus={focus}
      onPointerEnter={cancelHover}
      onKeyDown={e => {
        cancelHover();
        if (depth && (e.key === "ArrowLeft" || e.key === "Backspace")) {
          e.preventDefault();
          goBack(depth, true);
        }
        if (locating && ((e.key === "ArrowUp" && e.target === e.currentTarget.querySelector("[data-overlay-menu-item]")) ||
          ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f"))) {
          e.preventDefault();
          search.current?.focus();
          if (e.ctrlKey || e.metaKey) search.current?.select();
        }
      }}
    >
      {sections.filter(section => section.length).map((section, i) => <Fragment key={i}>
        {i > 0 && <div role={locating ? "presentation" : "separator"} className={titlebar ? "library-switcher-menu-separator" : "overlay-menu-separator"} />}
        {menu.type === "layouts" && !depth && rows[0] === section
          ? <div role="group" aria-label="已保存的布局" className="infd-snapshots">{renderSection(section, depth)}</div>
          : renderSection(section, depth)}
      </Fragment>)}
    </OverlayMenuList>;
  }
  const surface = titlebar ? "overlay-titlebar-popover infd-menu" : "context-menu infd-menu";
  return <><AnchoredOverlay
    id="infd-menu"
    rootId="plugin-view"
    anchor={anchor}
    ariaLabel={locating ? "定位对象" : "桌面操作"}
    className={surface}
    role={locating ? "dialog" : "group"}
    open
    onDismiss={close}
    preferredWidth={locating ? 464 : menu.type === "layouts" ? 306 : titlebar ? 256 : 246}
    fitToViewport
    autoFocus
    initialFocusRef={locating ? search : undefined}
    // The shared overlay treats the trigger's entire subtree as inside.
    // A point menu must never claim the canvas as its trigger.
    restoreFocusTarget={menu.trigger === canvas.current ? null : menu.trigger ?? null}
  >
    {locating && <div className="infd-search-tools">
      <div className="library-switcher-header">
        <OverlayMenuSearchField
          inputRef={search}
          aria-label="搜索对象"
          role="combobox"
          aria-controls="infd-results"
          aria-autocomplete="list"
          aria-expanded={true}
          aria-activedescendant={activeId}
          autoComplete="off"
          placeholder="搜索窗口、组、媒体或部件"
          value={query}
          onChange={e => { setQuery(e.target.value); setCursor(undefined); }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
              e.preventDefault();
              e.currentTarget.select();
              return;
            }
            if (!active || e.altKey || e.ctrlKey || e.metaKey || !["ArrowDown", "ArrowUp", "Enter"].includes(e.key)) return;
            e.preventDefault();
            if (e.key === "Enter") {
              if (!e.repeat && activeId) document.getElementById(activeId)?.click();
              return;
            }
            const step = e.key === "ArrowDown" ? 1 : -1;
            setCursor(results[(results.indexOf(active) + step + results.length) % results.length].search!.id);
          }}
        />
        <span className="infd-hit-count" role="status" aria-atomic="true">{results.length} 项</span>
        {query && <QuietButton type="button" className="library-switcher-close" aria-label="清空搜索" title="清空搜索"
          onClick={() => { setQuery(""); setCursor(undefined); search.current?.focus(); }}>
          <icons.X size={15} />
        </QuietButton>}
      </div>
      <SettingsSegmented<SearchGroup> label="筛选对象" options={filters} value={group} onChange={filter} />
    </div>}
    {list(rows, 0, !locating)}
    {locating && !results.length && <div className="library-switcher-status infd-no-results" role="status">
      {query.trim() ? "未找到匹配的对象" : group === "minimized" ? "没有最小化的窗口" :
        group !== "all" ? "此分类暂无对象" : "桌面中还没有对象"}
      {group !== "all" && <QuietButton type="button" onClick={() => filter("all")}>
        {query.trim() ? "在全部中搜索" : "查看全部对象"}
      </QuietButton>}
    </div>}
  </AnchoredOverlay>
  {levels.slice(1).map((children, index) => {
    const branch = path[index], depth = index + 1;
    return <AnchoredOverlay key={depth + branch.label} id={idFor(depth)} rootId="plugin-view"
      parentId={idFor(index)} anchor={branch.trigger} ariaLabel={branch.label} className={surface}
      role="group" placement="right-start" open fitToViewport preferredWidth={222}
      autoFocus={branch.keyboard} restoreFocus={branch.keyboard} onDismiss={() => goBack(depth)}>
      {list(children, depth, branch.keyboard)}
    </AnchoredOverlay>;
  })}
  </>;
}
