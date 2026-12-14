import { useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type PointerEvent } from "react";
import { QuietButton } from "@mangoo/web/plugin-host";
import { box, clamp, intersects, rectOf, type Card, type MapCorner, type Point, type View } from "./layout.ts";
import type { DesktopRect, WindowChoice } from "./bridge.ts";
import { mapDimensions, mapHit, mapProjection, nearestCorner } from "./mapProjection.ts";

interface MinimapProps {
  cards: Card[];
  bindings: Map<string, WindowChoice>;
  miniatures: string[];
  selected: Set<string>;
  clip: DesktopRect & View;
  size: { width: number; height: number };
  disabled: boolean;
  moving: boolean;
  navigating: boolean;
  corner: MapCorner;
  position: Point | null;
  dragging: MutableRefObject<boolean>;
  positionPreview(position: Point | null): void;
  dock(corner: MapCorner): void;
  fitAll(): void;
  focus(card: Card): void;
  jump(view: View): void;
  interrupt(): void;
  endDrag(view?: View): void;
  preview(view: View | null): void;
  navigate(view: View): void;
}
type Drag = {
  pointer: number;
  button: HTMLButtonElement;
  start: Point;
  moved: boolean;
} & (
  { mode: "view"; offset: Point; map: ReturnType<typeof mapProjection>; zoom: number } |
  { mode: "dock"; panel: DOMRect; canvas: DOMRect }
);
const corners: MapCorner[] = ["bottom-right", "bottom-left", "top-left", "top-right"];

export function Minimap(p: MinimapProps) {
  const { cards, clip, selected, disabled } = p;
  const drag = useRef<Drag | null>(null);
  const [hover, setHover] = useState<string>();
  const dimensions = mapDimensions(p.size);
  // Most scenes only need a viewBox change per frame. Keep the geometry and
  // marker elements stable even for large layouts with many offscreen windows.
  const shapes = useMemo(() => cards.map(rectOf), [cards]);
  const bounds = useMemo(() => shapes.length ? box(shapes) : null, [shapes]);
  const live = useMemo(() => {
    const sources = new Set(p.miniatures);
    const ids = new Set<string>();
    if (sources.size) for (const [id, binding] of p.bindings) {
      if (sources.has(binding.id)) ids.add(id);
    }
    return ids;
  }, [p.bindings, p.miniatures]);
  const foldedIcons = useMemo(() => {
    const icons = new Map<number, string>();
    for (let i = cards.length - 1; i >= 0 && icons.size < 32; i--) {
      const icon = cards[i].collapsed && p.bindings.get(cards[i].id)?.icon;
      if (icon) icons.set(i, icon);
    }
    return icons;
  }, [cards, p.bindings]);
  const markers = useMemo(() => {
    // One path per paint, not one SVG layout node per document. Hit testing
    // still uses the individual logical rectangles in their original order.
    const layers = { window: "", media: "", launcher: "", selected: "", previewSelected: "" };
    for (let i = 0; i < cards.length; i++) {
      if (foldedIcons.has(i)) continue;
      const card = cards[i];
      const layer = selected.has(card.id) ? (live.has(card.id) && !card.collapsed ? "previewSelected" : "selected") :
        card.kind === "media" || card.kind === "launcher" ? card.kind : "window";
      const { x, y, width, height } = shapes[i];
      layers[layer] += `M${x},${y}h${width}v${height}h${-width}Z`;
    }
    return Object.entries(layers).map(([layer, d]) => d &&
      <path key={layer} data-map-kind={layer} d={d} vectorEffect="non-scaling-stroke" />);
  }, [cards, shapes, selected, foldedIcons, live]);
  const g = drag.current;
  // Use one reference for the entire gesture, including reversals.
  const lastMap = useRef<{ map: ReturnType<typeof mapProjection>; zoom: number; size: MinimapProps["size"] }>();
  // A larger host needs fresh travel margins even when the zoom stays at 100%.
  const previous = lastMap.current?.size.width === p.size.width && lastMap.current.size.height === p.size.height
    ? lastMap.current : undefined;
  const extent = bounds ? box([bounds, clip]) : clip;
  const overview = clip.zoom !== previous?.zoom &&
    extent.width <= clip.width + 1 && extent.height <= clip.height + 1;
  const map = g?.mode === "view" ? g.map : mapProjection(extent, dimensions, overview ? undefined : previous?.map);
  useLayoutEffect(() => {
    if (!previous || (!p.moving && !p.navigating)) lastMap.current = { map, zoom: clip.zoom, size: p.size };
  }, [map, p.moving, p.navigating, clip.zoom, p.size, previous]);
  const previews = useMemo(() => {
    if (!p.bindings.size) return [];
    const sources = cards.flatMap((card, index) => {
      const source = p.bindings.get(card.id);
      return source && !card.collapsed ? [{ index, id: source.id, rect: shapes[index] }] : [];
    }).sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height)
      .slice(0, 32);
    if (!sources.length) return [];
    const slots = new Map(sources.map(s => [s.index, s.id]));
    // Native previews sit above the SVG. Only materialize a mask for a card
    // that actually overlaps a lower preview, in the same order as the canvas.
    return shapes.flatMap((rect, index) => {
      const id = slots.get(index);
      if (!id && (foldedIcons.has(index) || !sources.some(s => s.index < index && intersects(s.rect, rect)))) return [];
      return [{ index, id, rect }];
    });
  }, [cards, shapes, p.bindings, foldedIcons]);
  const labels = cards.length <= 32 && cards.map((card, i) => {
    if (foldedIcons.has(i)) return null;
    if (!card.collapsed && live.has(card.id)) return null;
    const rect = shapes[i];
    const r = map.position(rect);
    if (r.width < 36 || r.height < 17) return null;
    const line = { ...rect, y: rect.y + (rect.height - 15 / map.scale) / 2, height: 15 / map.scale };
    if (shapes.some((other, j) => j > i && !foldedIcons.has(j) && intersects(line, other))) return null;
    return <span key={card.id} aria-hidden="true" className="infd-map-label" data-selected={selected.has(card.id)}
      style={{ left:r.left, top:r.top + r.height / 2, width:r.width }}>{card.name}</span>;
  });
  function end(position?: View) {
    const active = drag.current;
    if (!active) return;
    drag.current = null;
    p.dragging.current = false;
    if (active.button.hasPointerCapture(active.pointer)) active.button.releasePointerCapture(active.pointer);
    if (active.moved) {
      if (active.mode === "view") {
        p.endDrag(position);
        p.preview(null);
      }
      else p.positionPreview(null);
    }
  }
  useLayoutEffect(() => {
    if (disabled) end();
    const blur = () => end();
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("blur", blur);
      end();
    };
  }, [disabled, p.size.width, p.size.height]);
  const point = (e: PointerEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return map.world(e.clientX - r.left, e.clientY - r.top);
  };
  const hit = (at: Point) => {
    for (const i of foldedIcons.keys()) {
      const rect = shapes[i];
      if (Math.abs(at.x - rect.x - rect.width / 2) * map.scale <= 7 &&
          Math.abs(at.y - rect.y - rect.height / 2) * map.scale <= 7) return cards[i];
    }
    return cards[mapHit(shapes, at, map.scale, foldedIcons)];
  };
  const center = (at: Point) => p.jump({ x: at.x - clip.width / 2, y: at.y - clip.height / 2, zoom: clip.zoom });
  function down(e: PointerEvent<HTMLButtonElement>, mode: Drag["mode"]) {
    if (disabled || p.moving || drag.current || e.button !== 0) return;
    const button = e.currentTarget;
    const start = { x: e.clientX, y: e.clientY };
    const base = { pointer: e.pointerId, button, start, moved: false };
    if (mode === "dock") {
      const panel = button.closest(".infd-minimap")!;
      drag.current = { ...base, mode, panel: panel.getBoundingClientRect(), canvas: panel.parentElement!.getBoundingClientRect() };
    } else {
      const at = point(e);
      const dx = at.x - clip.x, dy = at.y - clip.y;
      const inside = dx >= 0 && dy >= 0 && dx <= clip.width && dy <= clip.height;
      const offset = inside ? { x: dx, y: dy } : { x: clip.width / 2, y: clip.height / 2 };
      drag.current = { ...base, mode, offset, map, zoom: clip.zoom };
    }
    p.dragging.current = true;
    button.setPointerCapture(e.pointerId);
  }
  function update(e: PointerEvent<HTMLButtonElement>, commit: boolean) {
    const active = drag.current;
    if (!active) {
      if (!commit && e.currentTarget.classList.contains("infd-map")) setHover(hit(point(e))?.name);
      return;
    }
    if (active.pointer !== e.pointerId || disabled) return;
    const dx = e.clientX - active.start.x, dy = e.clientY - active.start.y;
    if (!active.moved && Math.hypot(dx, dy) < 3) {
      if (commit) {
        if (active.mode === "view") {
          const at = point(e), card = hit(at);
          if (card) p.focus(card);
          else center(at);
        }
        end();
      }
      return;
    }
    if (!active.moved && active.mode === "view") p.interrupt();
    active.moved = true;
    setHover(undefined);
    if (active.mode === "dock") {
      const { panel, canvas } = active;
      const x = clamp(panel.x - canvas.x + dx, 0, canvas.width - panel.width);
      const y = clamp(panel.y - canvas.y + dy, 0, canvas.height - panel.height);
      if (commit) p.dock(nearestCorner({ x: x + panel.width / 2, y: y + panel.height / 2 }, canvas));
      else p.positionPreview({ x, y });
    } else {
      const at = point(e);
      const view = { x: at.x - active.offset.x, y: at.y - active.offset.y, zoom: active.zoom };
      if (commit) return end(view);
      else p.preview(view);
    }
    if (commit) end();
  }
  const moveCorner = () => p.dock(corners[(corners.indexOf(p.corner) + 1) % corners.length]);
  return (
    <aside className="infd-minimap" aria-label="画布小地图"
      data-corner={p.corner}
      style={p.position ? { left: p.position.x, top: p.position.y, right: "auto", bottom: "auto" } : undefined}
      onPointerDown={e => e.stopPropagation()}
      onContextMenu={e => { e.preventDefault(); e.stopPropagation(); }}
      onKeyDown={e => {
        if (e.key === "Escape" && drag.current) {
          e.preventDefault();
          end();
        }
      }}>
      <QuietButton
        className="infd-map" data-pointer-glow="off"
        aria-label="在小地图中定位" title={hover || "拖动视野 · Shift 拖动小地图"}
        style={dimensions} disabled={disabled}
        onPointerDown={e => down(e, e.shiftKey ? "dock" : "view")}
        onPointerMove={e => update(e, false)}
        onPointerUp={e => update(e, true)}
        onPointerCancel={() => end()}
        onLostPointerCapture={() => end()}
        onPointerLeave={() => setHover(undefined)}
        onClick={e => { if (e.detail === 0 && bounds) p.fitAll(); }}
        onKeyDown={e => {
          if (e.key === "Enter") {
            e.preventDefault();
            if (e.shiftKey) moveCorner();
            else if (bounds) p.fitAll();
            return;
          }
          if (e.key.startsWith("Arrow") && !drag.current) {
            e.preventDefault();
            const step = e.shiftKey ? .5 : .1;
            p.navigate({
              x: clip.x + clip.width * step * (Number(e.key === "ArrowRight") - Number(e.key === "ArrowLeft")),
              y: clip.y + clip.height * step * (Number(e.key === "ArrowDown") - Number(e.key === "ArrowUp")),
              zoom: clip.zoom
            });
          }
        }}>
        <svg aria-hidden="true" width={dimensions.width} height={dimensions.height} viewBox={map.viewBox}>{markers}</svg>
        {labels}
        {previews.map(({ id, index, rect }) => {
          const bounds = map.position(rect);
          if (!id || bounds.width < 7 || bounds.height < 5)
            return <span key={cards[index].id} data-map-cover aria-hidden="true" style={bounds} />;
          return <span key={id} data-map-slot={id} data-map-caption={!!p.bindings.get(cards[index].id)?.caption || undefined}
            aria-hidden="true" style={bounds} />;
        })}
        {Array.from(foldedIcons).reverse().map(([i, src]) => {
          const r = map.position(shapes[i]);
          return <img key={cards[i].id} data-map-icon src={src} alt="" width={14} height={14} draggable={false}
            style={{ left: r.left + r.width / 2 - 7, top: r.top + r.height / 2 - 7 }} />;
        })}
        <b aria-hidden="true" style={map.position(clip)} />
      </QuietButton>
    </aside>
  );
}
