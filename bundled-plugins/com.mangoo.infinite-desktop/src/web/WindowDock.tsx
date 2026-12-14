import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { LiquidGlassSurface, QuietButton, icons } from "@mangoo/web/plugin-host";
import type { WindowChoice } from "./bridge.ts";
import { clamp, type Card, type MapCorner, type Point } from "./layout.ts";
import { mapDimensions } from "./mapProjection.ts";
import { dockNumbers } from "./presentation.ts";

interface Props {
  cards: Card[];
  bindings: ReadonlyMap<string, WindowChoice>;
  selected: Set<string>;
  size: { width: number; height: number };
  mapCorner?: MapCorner;
  libraryWindow?: ReactNode;
  disabled: boolean;
  moving: boolean;
  renderIcon(card: Card): ReactNode;
  refresh: RefObject<(() => void) | undefined>;
  restore(card: Card): void;
  find(trigger: HTMLButtonElement): void;
  menu(card: Card, trigger: HTMLElement, point: Point): void;
}

const step = 46;
const dockPadding = 10;

export const WindowDock = memo(function WindowDock(p: Props) {
  const [peek, setPeek] = useState<{ id: string; center: number }>();
  const delay = useRef<number>();
  const list = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ before: false, after: false });
  const updateEdges = () => {
    const row = list.current;
    if (!row) return;
    const before = row.scrollLeft > 1, after = row.scrollLeft + row.clientWidth < row.scrollWidth - 1;
    setEdges(old => old.before === before && old.after === after ? old : { before, after });
  };
  function page(direction: number) {
    const row = list.current;
    if (!row) return;
    dismiss();
    const count = Math.max(1, Math.floor((row.clientWidth + 4) / step) - 1);
    const left = step * (Math.round(row.scrollLeft / step) + count * direction);
    row.scrollTo({ left, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }
  function dismiss() {
    clearTimeout(delay.current);
    setPeek(undefined);
  }
  function leave() {
    clearTimeout(delay.current);
    delay.current = window.setTimeout(dismiss, 150);
  }
  function preview(card: Card, button: HTMLElement) {
    clearTimeout(delay.current);
    delay.current = window.setTimeout(() => {
      const canvas = button.closest(".infd-canvas");
      if (!canvas || button.matches(":disabled") || !button.matches(":hover, :focus-visible")) return;
      const rect = button.getBoundingClientRect();
      setPeek({ id: card.id, center: rect.left - canvas.getBoundingClientRect().left + rect.width / 2 });
    }, peek ? 50 : 180);
  }
  useEffect(() => () => clearTimeout(delay.current), []);
  useLayoutEffect(() => {
    if (p.disabled || p.moving) dismiss();
  }, [p.disabled, p.moving]);
  useLayoutEffect(() => { p.refresh.current?.(); }, [peek, p.refresh]);
  const card = peek && !p.disabled && !p.moving ? p.cards.find(c => c.id === peek.id) : undefined;
  const source = card && p.bindings.get(card.id);
  const reserved = p.mapCorner?.startsWith("bottom") ? mapDimensions(p.size).width + 12 : 0;
  const left = p.mapCorner === "bottom-left" ? 12 + reserved : 12;
  const available = Math.max(56, p.size.width - 24 - reserved);
  const overflow = step * p.cards.length + dockPadding > available;
  const search = overflow && available >= 220;
  const pages = overflow && available >= 126;
  const tools = (pages ? 60 : 0) + (search ? 58 : 0);
  const capacity = Math.max(1, Math.floor((available - tools - dockPadding) / step));
  const dockWidth = Math.min(available, step * Math.min(p.cards.length, capacity) + dockPadding + tools);
  const width = Math.min(available, 292);
  const scale = card ? Math.min((width - 16) / card.width, clamp(p.size.height - 148, 40, 176) / card.height) : 1;
  const height = card ? Math.round(card.height * scale) : 0;
  const active = p.cards.find(c => p.selected.has(c.id))?.id;
  useLayoutEffect(() => {
    dismiss();
    updateEdges();
  }, [dockWidth, p.cards.length, p.mapCorner, p.size.width, p.size.height]);
  const numbers = useMemo(() => dockNumbers(p.cards, p.bindings), [p.cards, p.bindings]);
  useLayoutEffect(() => {
    if (!active || !list.current) return;
    list.current.querySelector<HTMLElement>(`[data-dock-id="${CSS.escape(active)}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, dockWidth]);
  function restore(target: Card) {
    dismiss();
    p.restore(target);
  }
  return <>
    <LiquidGlassSurface className="infd-dock" tone="elevated" role="group" aria-label="已最小化的窗口"
      style={{ width: dockWidth, left: clamp((p.size.width - dockWidth) / 2, left, left + available - dockWidth) }}
      onPointerDown={e => e.stopPropagation()} onPointerLeave={leave}
      onContextMenu={e => { e.preventDefault(); e.stopPropagation(); }}
      onKeyDown={e => {
        if (e.key === "Escape") { dismiss(); return; }
        const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("[data-dock-id]"));
        const i = buttons.indexOf(e.target as HTMLButtonElement);
        if (i < 0 || e.altKey || e.metaKey || e.ctrlKey) return;
        if (i >= 0 && !e.repeat && !e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === "m") {
          e.preventDefault();
          restore(p.cards[i]);
          return;
        }
        const next = e.key === "ArrowRight" ? (i + 1) % buttons.length :
          e.key === "ArrowLeft" ? (i + buttons.length - 1) % buttons.length :
          e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : -1;
        if (next < 0) return;
        e.preventDefault();
        buttons[next]?.focus();
      }}>
      {pages && <QuietButton type="button" className="infd-dock-page" aria-label="上一页窗口" title="上一页窗口"
        disabled={p.disabled || !edges.before} onClick={() => page(-1)}><icons.ChevronLeft size={15} /></QuietButton>}
      <div ref={list} className="infd-dock-list" onScroll={() => { if (peek) dismiss(); updateEdges(); }}>
        {p.cards.map(c => <QuietButton key={c.id} id={"infd-card-" + c.id} type="button" data-dock-id={c.id}
          aria-label={"还原窗口 · " + c.name} disabled={p.disabled} active={p.selected.has(c.id)}
          tabIndex={c.id === (active ?? p.cards[0]?.id) ? 0 : -1}
          aria-description={c.target?.detail || c.sourceTitle || c.app}
          onPointerEnter={e => preview(c, e.currentTarget)} onFocus={e => preview(c, e.currentTarget)}
          onBlur={dismiss} onClick={() => restore(c)}
          onContextMenu={e => {
            e.preventDefault();
            e.stopPropagation();
            dismiss();
            const rect = e.currentTarget.getBoundingClientRect();
            p.menu(c, e.currentTarget, { x: rect.x, y: rect.y });
          }}>
          {p.renderIcon(c)}
          {numbers.has(c.id) && <span className="infd-dock-number" aria-hidden="true">{numbers.get(c.id)}</span>}
        </QuietButton>)}
      </div>
      {pages && <QuietButton type="button" className="infd-dock-page" aria-label="下一页窗口" title="下一页窗口"
        disabled={p.disabled || !edges.after} onClick={() => page(1)}><icons.ChevronRight size={15} /></QuietButton>}
      {search && <QuietButton type="button" className="infd-dock-find" aria-label="查找最小化的窗口"
        title={"查找最小化的窗口 · " + p.cards.length} aria-haspopup="dialog"
        disabled={p.disabled} onClick={e => { dismiss(); p.find(e.currentTarget); }}>
        <icons.Search size={14} /><span data-button-content>{p.cards.length > 99 ? "99+" : p.cards.length}</span>
      </QuietButton>}
    </LiquidGlassSurface>
    {peek && card && <LiquidGlassSurface className="infd-dock-preview" tone="elevated"
      role="button" aria-label={"从预览还原 · " + card.name} tabIndex={-1}
      onPointerEnter={() => clearTimeout(delay.current)} onPointerLeave={leave}
      onPointerDown={e => { e.preventDefault(); e.stopPropagation(); }}
      onContextMenu={e => { e.preventDefault(); e.stopPropagation(); }}
      onKeyDown={e => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); restore(card); }
        if (e.key === "Escape") dismiss();
      }}
      onClick={() => restore(card)}
      style={{ width, left: clamp(peek.center - width / 2, left, left + available - width) }}>
      <div className="infd-dock-label">
        {card.screenFixed && <icons.Pin size={14} aria-label="已固定在屏幕上" />}
        <span title={card.name}>{card.name}</span>
        {numbers.has(card.id) && <small>#{numbers.get(card.id)}</small>}
      </div>
      {card.target?.kind === "folder" && card.target.detail && <div className="infd-dock-detail"
        title={card.target.detail}>{card.target.detail}</div>}
      {(source || card.kind === "library") && <div className="infd-dock-image" aria-hidden="true"
        data-map-slot={source?.id} data-map-caption={!!source?.caption || undefined}
        style={{ height, width: Math.round(card.width * scale) }}>
        {card.kind === "library" ? <div className="infd-library-body"
          ref={el => { if (el) el.inert = true; }}
          style={{ width: card.width, height: card.height, transform: "scale(" + scale + ")", transformOrigin: "top left" }}>
          {p.libraryWindow}
        </div> : p.renderIcon(card)}
      </div>}
    </LiquidGlassSurface>}
  </>;
});
