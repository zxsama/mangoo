import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent
} from "react";
import { IdentityArtwork, LiquidGlassButton, LiquidGlassSurface, QuietButton, icons, type AppIcon } from "@mangoo/web/plugin-host";
import { Minimap } from "./Minimap.tsx";
import { WindowDock } from "./WindowDock.tsx";
import { offscreenTargets } from "./spatial.ts";
import { MediaContent, useMediaDrop } from "./mediaView.tsx";
import { libraryTransfer } from "./mediaDrop.ts";
import type { MediaItem } from "./media.ts";
import { moveTile } from "./tileOrder.ts";
import { STACK_TAB_HEIGHT } from "./presentation.ts";
import { useWindowSurfaces } from "./useWindowSurfaces.ts";
import { SurfaceFrames } from "./surfaceFrames.ts";
import { useCameraMotion, type CameraControls } from "./useCameraMotion.ts";
import { displayView, dotLayers } from "./zoomMotion.ts";
import type { CaptionInput, DesktopRect, InfiniteDesktopBridge, WindowChoice } from "./bridge.ts";
import {
  arrange,
  box,
  detach,
  fixedPosition,
  GUIDE_REACH,
  heads,
  intersects,
  minimized,
  movableMembers,
  onCanvas,
  rectOf,
  resize,
  resizeRect,
  screen,
  snap,
  snapResize,
  indexCards,
  translate,
  uid,
  WINDOW_TITLE_HEIGHT,
  world,
  isApplication,
  type Arrangement,
  type Card,
  type Edge,
  type Guide,
  type MapCorner,
  type Point,
  type Scene,
  type Tile,
  type View
} from "./layout.ts";

export interface CanvasMenu {
  type: "add" | "card" | "tile";
  point: Point;
  world: Point;
  trigger?: HTMLElement;
  id?: string;
  tile?: string;
  unavailable?: boolean;
}
interface CanvasProps extends CameraControls {
  libraryWindow?: React.ReactNode;
  toggleNode(card: Card): void;
  maximizedId: string | null;
  toggleWindowSize(card: Card): void;
  rename(card: Card): void;
  collectWindows(): void;
  addMedia(items: MediaItem[], at: Point): void;
  focusCard(card: Card): void;
  hand: boolean;
  findObject(minimizedFrom?: HTMLButtonElement): void;
  showDots: boolean;
  focusRequest: { id: string } | null;
  scene: Scene;
  selected: string[];
  bindings: Map<string, WindowChoice>;
  captionInput: React.MutableRefObject<(event: CaptionInput) => void>;
  starting: ReadonlyMap<string, string>;
  bridge: InfiniteDesktopBridge;
  working: string | null;
  size: { width: number; height: number };
  mapOpen: boolean;
  mapCorner: MapCorner;
  moveMap(corner: MapCorner): void;
  toggleMap(): void;
  fitAll(): void;
  mapJump(view: View): void;
  disabled: boolean;
  select(ids: string[]): void;
  edit(cards: Card[] | ((current: Card[]) => Card[])): void;
  navigate(view: View): void;
  park(): void;
  activate(card: Card): void;
  chooseWindow(card: Card): void;
  openTile(card: Card, tile: Tile): void;
  menu(m: CanvasMenu): void;
  remove(targets?: Card[]): void;
  history(redo: boolean): void;
  error(message: string): void;
  canvasRef: React.RefObject<HTMLDivElement>;
}
const edges: Edge[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];
type PointerSample = Pick<PointerEvent, "pointerId" | "clientX" | "clientY" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey" | "button">;
const nativePointer = -1;
interface Gesture {
  pointer: number;
  start: Point;
  clientStart: Point;
  travelled?: boolean;
  view: View;
  cards: Card[];
  ids: string[];
  mode: "move" | "resize" | "pan" | "box";
  id?: string;
  singleOnClick?: string;
  enterOnClick?: boolean;
  edge?: Edge;
  guides: Guide[];
  shift: boolean;
  query: ReturnType<typeof indexCards>;
  moving: Set<Card>;
  fixed?: Card;
  bounds: DesktopRect;
  lastPoint?: Pick<PointerEvent, "clientX" | "clientY" | "altKey" | "shiftKey">;
  capture: Element;
}
interface Draft {
  base?: Card[];
  cards?: Card[];
  view?: View;
  selection?: string[];
  rect?: DesktopRect;
  guides?: Guide[];
  drop?: { id: string; mode: Arrangement };
}
// Native applications can open, close or change state during a pointer grab.
// Only the geometry of the dragged members belongs to the gesture.
function mergeGeometry(base: Card[], preview: Card[], current: Card[]) {
  if (base === current) return preview;
  const changed = new Map<string, number>();
  preview.forEach((c, i) => { if (base[i] !== c) changed.set(c.id, i); });
  return current.map(card => {
    const index = changed.get(card.id);
    if (index === undefined || card.pinned) return card;
    const before = base[index], next = preview[index];
    if (before.kind !== card.kind || before.instanceKey !== card.instanceKey || before.screenFixed !== card.screenFixed) return card;
    if (before === card) return next;
    return {
      ...card, x: next.x, y: next.y,
      width: before.width === next.width ? card.width : next.width,
      height: before.height === next.height ? card.height : next.height
    };
  });
}
export function IconButton({
  icon: Icon,
  label,
  action,
  disabled,
  text,
  pressed
}: {
  icon: AppIcon;
  label: string;
  action: (el: HTMLButtonElement) => void;
  disabled?: boolean;
  text?: boolean;
  pressed?: boolean;
}) {
  return (
    <QuietButton
      type="button"
      className="infd-button"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      active={pressed}
      disabled={disabled}
      onClick={(e) => action(e.currentTarget)}
    >
      <Icon size={17} />
      {text && <span>{label}</span>}
    </QuietButton>
  );
}
export function TileIcon({ tile, bridge, size = 24 }: {
  tile: Pick<Tile, "icon" | "color" | "target">;
  bridge: InfiniteDesktopBridge;
  size?: number;
}) {
  const id = !tile.icon && !tile.color ? tile.target?.id : undefined;
  const [image, setImage] = useState<{ id: string; url: string }>();
  useEffect(() => {
    if (!id || !bridge.targetIcon) return;
    let mounted = true;
    void bridge.targetIcon(id).then(url => {
      if (mounted && url?.startsWith("data:image/png;base64,")) setImage({ id, url });
    }).catch(() => { /* Unavailable icons use the themed fallback. */ });
    return () => { mounted = false; };
  }, [id, bridge]);
  if (image && image.id === id) return <img className="infd-target-icon" data-button-content
    src={image.url} width={size} height={size} alt="" draggable={false} onError={() => setImage(undefined)} />;
  return (
    <IdentityArtwork
      icon={tile.icon ?? (tile.target?.kind === "folder" ? "folder" : "box")}
      color={tile.color ?? "var(--accent)"}
      size={size}
    />
  );
}
/** The DOM rectangle includes canvas scaling. DPR includes display and Electron page zoom. */
export function previewPixels(rect: Pick<DOMRect, "width" | "height">, dpr: number) {
  const extent = (css: number) => Math.max(1, Math.min(4096, Math.ceil(css * dpr / 64) * 64));
  return { width: extent(rect.width), height: extent(rect.height) };
}

/** A single recent image per visible card. A parked image keeps its original expiry. */
function WindowPreview({
  bridge,
  choice,
  poll,
  zoom
}: {
  bridge: InfiniteDesktopBridge;
  choice?: WindowChoice;
  poll: boolean;
  zoom: number;
}) {
  const img = useRef<HTMLImageElement>(null);
  const resized = useRef<() => void>();
  useEffect(() => { resized.current?.(); }, [zoom]);
  useEffect(() => {
    const el = img.current;
    const container = el?.parentElement;
    if (!el || !container || !choice || !poll || !bridge.previewWindow) return;
    let stopped = false,
      generation = 0,
      timer = 0,
      expiry = 0,
      inFlight = false,
      lastWidth = 0,
      lastHeight = 0;
    let displayed: number | undefined;
    const clear = () => {
      displayed = undefined;
      el.removeAttribute("src");
      el.hidden = true;
    };
    const schedule = (ms: number) => {
      clearTimeout(timer);
      if (!stopped && !document.hidden) timer = window.setTimeout(tick, ms);
    };
    const tick = async () => {
      if (stopped || document.hidden || inFlight || !bridge.previewWindow) return;
      const epoch = generation;
      const size = previewPixels(container.getBoundingClientRect(), window.devicePixelRatio);
      lastWidth = size.width;
      lastHeight = size.height;
      inFlight = true;
      let next = 1450;
      try {
        const result = await bridge.previewWindow(choice.id, { ...size, displayed });
        if (stopped || generation !== epoch || document.hidden) return;
        if (result && "retain" in result) {
          if (result.busy) next = 250;
        } else {
          clearTimeout(expiry);
          const remaining = result ? Math.min(5000, result.expiresAt - Date.now()) : 0;
          if (!result || remaining <= 0 || !result.dataUrl.startsWith("data:image/")) clear();
          else {
            el.src = result.dataUrl;
            el.hidden = false;
            displayed = result.frameId;
            expiry = window.setTimeout(clear, remaining);
          }
        }
      } catch {
        if (!stopped && generation === epoch) clear();
      } finally {
        inFlight = false;
        schedule(generation === epoch ? next : 0);
      }
    };
    resized.current = () => {
      const size = previewPixels(container.getBoundingClientRect(), window.devicePixelRatio);
      if (size.width !== lastWidth || size.height !== lastHeight) schedule(150);
    };
    const observer = new ResizeObserver(() => resized.current?.());
    observer.observe(container);
    const refresh = () => {
      generation++;
      clearTimeout(timer);
      clear();
      if (!document.hidden) void tick();
    };
    void tick();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(expiry);
      resized.current = undefined;
      observer.disconnect();
      clear();
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [bridge, choice, poll]);
  return <img ref={img} className="infd-preview" alt="窗口预览" draggable={false} hidden />;
}
const typeIcon = (c: Card) =>
  c.kind === "folder" ? icons.Folder : c.kind === "launcher" ? icons.LayoutGrid : icons.LayoutPanelTop;

function FoldedIcon({ card, choice, bridge }: { card: Card; choice?: WindowChoice; bridge: InfiniteDesktopBridge }) {
  const [missing, setMissing] = useState<string>();
  if (choice?.icon && choice.icon !== missing)
    return <img src={choice.icon} alt="" width={26} height={26} draggable={false} onError={() => setMissing(choice.icon)} />;
  if (card.target)
    return <TileIcon tile={{ target: card.target, icon: null, color: null }} bridge={bridge} size={26} />;
  const Icon = card.kind === "library" ? icons.Images : icons.LayoutPanelTop;
  return <Icon size={23} aria-hidden="true" />;
}

function revealActiveTab(list: HTMLDivElement | null) {
  list?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function moveTileFocus(event: KeyboardEvent<HTMLDivElement>, reorder: (id: string, at: string | undefined) => void) {
  if (!event.key.startsWith("Arrow") && event.key !== "Home" && event.key !== "End") return;
  const grid = event.currentTarget;
  const buttons = Array.from(grid.querySelectorAll<HTMLButtonElement>("button:enabled"));
  const index = buttons.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  const columns = getComputedStyle(grid).gridTemplateColumns.split(" ").length;
  const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 :
    index + (event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 :
      event.key === "ArrowUp" ? -columns : columns);
  event.preventDefault();
  const tile = buttons[index].dataset.tile;
  if (tile && (event.ctrlKey || event.metaKey)) {
    if (next >= 0) reorder(tile, buttons[next]?.dataset.tile);
    return;
  }
  buttons[next]?.focus();
}

export function Canvas(p: CanvasProps) {
  const { canvasRef, scene } = p;
  const gesture = useRef<Gesture | null>(null),
    space = useRef(false),
    wheelPan = useRef({ x: 0, y: 0 });
  const frames = useMemo(() => new SurfaceFrames(), []);
  const [mapPosition, setMapPosition] = useState<Point | null>(null);
  const mapDrag = useRef(false);
  const [draft, setDraft] = useState<Draft>({}),
    [dragging, setDragging] = useState(false),
    [spaceDown, setSpaceDown] = useState(false),
    [zooming, setZooming] = useState(false);
  const tabDrag = useRef<string | null>(null),
    tileDrag = useRef<{ card: string; tile: string; marker?: HTMLElement } | null>(null);
  function markTileDrop(marker?: HTMLElement) {
    const drag = tileDrag.current;
    if (!drag || marker === drag.marker) return;
    if (drag.marker) delete drag.marker.dataset.tileDrop;
    if (marker) marker.dataset.tileDrop = "true";
    drag.marker = marker;
  }
  function transferTile(from: string, tile: string, to: string, at?: string) {
    const next = moveTile(scene.cards, from, tile, to, at);
    if (next === scene.cards || p.disabled) return;
    p.edit(next);
    requestAnimationFrame(() => {
      const button = canvasRef.current?.querySelector<HTMLElement>(
        `[data-card="${CSS.escape(to)}"] [data-tile="${CSS.escape(tile)}"]`);
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }
  function addTileMenu(c: Card, trigger: HTMLButtonElement) {
    const r = trigger.getBoundingClientRect();
    p.menu({ type: "add", id: c.id, point: { x: r.x, y: r.bottom }, world: c, trigger });
  }
  const motion = useCameraMotion(p, frames);
  const droppedMedia = useMediaDrop(p.bridge);
  const view = draft.view ?? motion.view;
  const cards = useMemo(() => draft.base && draft.cards
    ? mergeGeometry(draft.base, draft.cards, scene.cards) : scene.cards, [draft.base, draft.cards, scene.cards]);
  const selected = draft.selection ?? p.selected;
  const boxed = useRef<string[]>();
  const showSelection = !!draft.rect || selected.length > 1 || selected === boxed.current;
  const roaming = (p.hand || spaceDown) && !p.maximizedId;
  // Drag and resize preserve order and identity for untouched cards. Keep
  // those HWNDs interactive instead of hiding every client on each move.
  const moving = useMemo(() => draft.cards && new Set(cards.filter((c, i) => c !== scene.cards[i])),
    [cards, draft.cards, scene.cards]);
  const mirror = !p.maximizedId && (motion.scaling || Math.abs(view.zoom - 1) > 1e-6 || roaming);
  const nativeSurfaces = !!p.bridge.syncWindows && p.bindings.size > 0;
  const { unavailable, mirrored, placeholders, miniatures, projectedMarks, refresh } = useWindowSurfaces(p.bridge, canvasRef, frames,
    !p.disabled && !p.working, nativeSurfaces, mirror, p.focusRequest, p.error);
  const all = useMemo(() => heads(cards.filter(onCanvas)), [cards]);
  const fixedCards = useMemo(() => cards.filter(c => c.screenFixed && !c.collapsed), [cards]);
  const folded = useMemo(() => cards.filter(minimized), [cards]);
  const mapped = useMemo(() => folded.length ? [...all, ...folded.filter(c => !c.screenFixed)] : all, [all, folded]);
  const bundles = useMemo(() => {
    const groups = new Map<string, Card[]>();
    for (const c of all) if (c.bundle) {
      if (!groups.has(c.bundle)) groups.set(c.bundle, []);
      groups.get(c.bundle)!.push(c);
    }
    return groups;
  }, [all]);
  const { selectedSet, pickedGroups } = useMemo(() => {
    const selectedSet = new Set(selected);
    const pickedGroups = new Set<string>();
    for (const [id, group] of bundles) if (group.some(c => selectedSet.has(c.id))) {
      pickedGroups.add(id);
      for (const c of group) selectedSet.add(c.id);
    }
    return { selectedSet, pickedGroups };
  }, [selected, bundles]);
  function toggleSelection(id: string) {
    if (!selectedSet.has(id)) return [...p.selected, id];
    const group = cards.find(c => c.id === id)?.bundle;
    const unit = group && bundles.get(group);
    return p.selected.filter(i => i !== id && (!unit || !unit.some(c => c.id === i)));
  }
  const locked = useMemo(() => {
    const stacks = new Set<string>(), groups = new Set<string>();
    for (const c of scene.cards) if (c.pinned) {
      if (c.stack) stacks.add(c.stack);
      if (c.group) groups.add(c.group);
    }
    return { stacks, groups };
  }, [scene.cards]);
  function selectTab(tab: Card) {
    if (!all.includes(tab)) p.edit([...cards.filter(c => c.id !== tab.id), tab]);
    p.select([tab.id]);
    requestAnimationFrame(() => {
      const active = canvasRef.current?.querySelector<HTMLButtonElement>(`[data-card="${CSS.escape(tab.id)}"] [role="tab"][aria-selected="true"]`);
      active?.focus({ preventScroll: true });
    });
  }
  const index = useMemo(() => indexCards(all), [all]);
  const display = nativeSurfaces ? displayView(view, window.devicePixelRatio, motion.scaling) : view;
  const clip = { ...display, width: p.size.width / view.zoom, height: p.size.height / view.zoom };
  const maximized = p.maximizedId ? cards.find(c => c.id === p.maximizedId && !minimized(c)) : undefined;
  const visible = maximized ? [maximized] : index({ x: clip.x - 64, y: clip.y - 64, width: clip.width + 128, height: clip.height + 128 });
  const capturable = p.bridge.syncWindows ? [] : visible
    .filter((c, i) => {
      const r = rectOf(c);
      return (
        c.kind === "window" &&
        p.bindings.has(c.id) &&
        !visible.slice(i + 1).some((above) => {
          const a = rectOf(above);
          return a.x <= r.x && a.y <= r.y && a.x + a.width >= r.x + r.width && a.y + a.height >= r.y + r.height;
        })
      );
    })
    .sort((a, b) => Number(selected.includes(b.id)) - Number(selected.includes(a.id)))
    .slice(0, 4);
  const latest = useRef(p);
  latest.current = p;
  const renderDockIcon = useCallback((card: Card) => (
    <FoldedIcon card={card} choice={p.bindings.get(card.id)} bridge={p.bridge} />
  ), [p.bindings, p.bridge]);
  const dockMenu = useCallback((card: Card, trigger: HTMLElement, point: Point) => {
    latest.current.select([card.id]);
    latest.current.menu({ type: "card", id: card.id, trigger, point, world: card });
  }, []);
  const camera = useRef(view);
  camera.current = view;
  const middlePan = useRef<(phase: string, x: number, y: number) => void>();
  middlePan.current = (phase, clientX, clientY) => {
    const target = canvasRef.current;
    if (!target || mapDrag.current || document.hidden) return;
    const sample = { pointerId: nativePointer, button: 1, clientX, clientY,
      altKey: false, shiftKey: false, ctrlKey: false, metaKey: true };
    if (phase === "start") down({ ...sample, target, preventDefault() {} });
    else if (gesture.current?.mode === "pan" && gesture.current.pointer === nativePointer) {
      if (phase === "end") up(sample);
      else move(sample);
    }
  };
  const local = (clientX: number, clientY: number): Point => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: clientX - r.left, y: clientY - r.top };
  };
  const cancel = (position?: View) => {
    const g = gesture.current;
    gesture.current = null;
    if (g) motion.endDrag(position);
    if (canvasRef.current) delete canvasRef.current.dataset.gesture;
    if (g && g.pointer !== nativePointer && g.capture.hasPointerCapture(g.pointer)) g.capture.releasePointerCapture(g.pointer);
    frames.cancel("drag");
    setDraft({});
    setDragging(false);
  };
  useLayoutEffect(() => {
    if ((p.disabled || p.working) && gesture.current) cancel();
  }, [p.disabled, p.working]);
  useEffect(() => {
    const keyUp = (e: globalThis.KeyboardEvent) => {
      if (e.code === "Space") { space.current = false; setSpaceDown(false); }
    };
    const blur = () => {
      space.current = false;
      setSpaceDown(false);
      cancel();
    };
    window.addEventListener("keyup", keyUp);
    window.addEventListener("blur", blur);
    return () => {
      frames.stop();
      window.removeEventListener("keyup", keyUp);
      window.removeEventListener("blur", blur);
    };
  }, []);
  useLayoutEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const off = !p.disabled && !p.working && !p.maximizedId && p.bridge.onZoomWheel?.(event => {
      if ("pan" in event) return middlePan.current?.(event.pan, event.x, event.y);
      if ("end" in event) {
        const { x, y } = event, rect = el.getBoundingClientRect();
        const inside = x !== undefined && y !== undefined && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
        motion.release("Win", inside && !document.elementFromPoint(x, y)?.closest(".infd-minimap")
          ? { x: x - rect.left, y: y - rect.top } : undefined);
        return;
      }
      const { x, y, deltaY, held } = event;
      if (gesture.current || mapDrag.current || document.hidden) return;
      const rect = el.getBoundingClientRect();
      if (x < rect.left || y < rect.top || x >= rect.right || y >= rect.bottom) return;
      const overMap = document.elementFromPoint(x, y)?.closest(".infd-minimap");
      motion.wheel(overMap ? { x: rect.width / 2, y: rect.height / 2 } :
        { x: x - rect.left, y: y - rect.top }, deltaY, held ? "Win" : undefined);
    });
    return () => { if (off) off(); };
  }, [canvasRef, p.bridge, p.disabled, p.working, p.maximizedId]);
  useLayoutEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    let settled = 0;
    const wheel = (e: WheelEvent) => {
      if (latest.current.maximizedId) return;
      const dock = (e.target as Element).closest<HTMLElement>(".infd-dock, .infd-dock-preview");
      if (dock) {
        e.preventDefault();
        const list = dock.querySelector<HTMLElement>(".infd-dock-list");
        if (list && !latest.current.disabled) {
          const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
          list.scrollLeft += delta * (e.deltaMode === 2 ? list.clientWidth : e.deltaMode === 1 ? 16 : 1);
        }
        return;
      }
      const tiles = (e.target as Element).closest<HTMLElement>(".infd-tiles");
      if (latest.current.disabled || gesture.current || mapDrag.current) return;
      if (e.ctrlKey && !e.metaKey) {
        if (!(e.target as Element).closest(".infd-library-body")) e.preventDefault();
        return;
      }
      // The native listener owns Win+wheel on both Electron and application
      // surfaces. Some systems deliver an extra DOM event to Electron too.
      if (e.metaKey && latest.current.bridge.onZoomWheel && !latest.current.working) {
        e.preventDefault();
        return;
      }
      const hand = latest.current.hand || space.current;
      if (!hand && !e.metaKey && (e.target as Element).closest(".infd-library-body")) return;
      if (!hand && !e.metaKey) {
        if (tiles && tiles.scrollHeight > tiles.clientHeight) return;
        const tabs = (e.target as Element).closest<HTMLElement>(".infd-tabs");
        if (tabs && tabs.scrollWidth > tabs.clientWidth) {
          e.preventDefault();
          tabs.scrollLeft += (e.deltaX || e.deltaY) * (e.deltaMode === 1 ? 16 : 1);
          return;
        }
      }
      e.preventDefault();
      const amount = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
      const overMap = (e.target as Element).closest(".infd-minimap");
      const scale = overMap || e.metaKey || (!e.shiftKey && !e.deltaX);
      if (scale) {
        motion.wheel(overMap ? { x: el.clientWidth / 2, y: el.clientHeight / 2 } :
          local(e.clientX, e.clientY), e.deltaY * amount, e.metaKey ? "Meta" : undefined);
        return;
      }
      if (latest.current.bindings.size && !hand) {
        // Hold native projection across a burst of wheel pans. Scale
        // gestures have their own lifetime in useCameraMotion.
        setZooming(true);
        clearTimeout(settled);
        settled = window.setTimeout(() => setZooming(false), 125);
      }
      wheelPan.current.x += e.deltaX * amount;
      wheelPan.current.y += e.deltaY * amount;
      frames.request("pan", () => {
        const v = camera.current, delta = wheelPan.current;
        wheelPan.current = { x: 0, y: 0 };
        if (gesture.current || mapDrag.current || latest.current.disabled || latest.current.maximizedId) return;
        motion.beginDrag();
        camera.current = { ...v, x: v.x + delta.x / v.zoom, y: v.y + delta.y / v.zoom };
        motion.endDrag(camera.current);
      });
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      clearTimeout(settled);
      el.removeEventListener("wheel", wheel);
    };
  }, [canvasRef]);
  p.captionInput.current = event => {
    if (event.phase === "cancel") {
      if (gesture.current?.pointer === nativePointer) cancel();
      return;
    }
    const sample = { pointerId: nativePointer, button: 0, clientX: event.x, clientY: event.y,
      altKey: event.alt, shiftKey: event.shift, ctrlKey: event.ctrl, metaKey: false };
    if (event.phase === "move") return move(sample);
    if (event.phase === "end") return up(sample);
    const card = scene.cards.find(c => p.bindings.get(c.id)?.id === event.id);
    if (!card || p.disabled || p.working) return;
    if (event.phase === "enter") {
      if (!gesture.current && !mapDrag.current && !document.hidden) p.activate(card);
    } else if (event.phase === "menu") {
      if (!selectedSet.has(card.id)) p.select([card.id]);
      p.menu({ type: "card", id: card.id, point: { x: event.x, y: event.y }, world: card });
    } else if (event.phase === "toggle") p.toggleWindowSize(card);
    else if (event.phase === "collapse") p.toggleNode(card);
    else if (event.phase === "select") {
      p.select(event.ctrl || event.shift ? toggleSelection(card.id) : [card.id]);
    } else {
      const target = canvasRef.current?.querySelector<HTMLElement>(`[data-card="${CSS.escape(card.id)}"] .infd-card-tools`);
      if (target) down({ ...sample, target, preventDefault() {} });
    }
  };
  function down(e: PointerSample & Pick<PointerEvent, "target" | "preventDefault">) {
    if (p.disabled || gesture.current || (e.button !== 0 && e.button !== 1)) return;
    if (maximized) return;
    if (p.working) {
      if (!(e.target as Element).closest("button")) p.park();
      return;
    }
    const target = e.target as HTMLElement,
      el = target.closest<HTMLElement>("[data-card]"),
      id = el?.dataset.card;
    const edge = target.closest<HTMLElement>("[data-edge]")?.dataset.edge as Edge | undefined;
    const pan = e.button === 1 || space.current || p.hand;
    if (target.closest(".infd-bearing")) return;
    if (!pan && target.closest(".infd-library-body")) {
      if (id && !selectedSet.has(id)) p.select([id]);
      return;
    }
    if (!pan && target.closest("button,input,[draggable=true],[data-media-control]")) return;
    const enterOnClick = !pan && e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && !edge &&
      el?.dataset.mirrored === "true" && !!target.closest(".infd-card-body");
    e.preventDefault();
    canvasRef.current?.focus({ preventScroll: true });
    let ids = p.selected;
    let singleOnClick: string | undefined;
    if (!pan && id) {
      const toggle = (e.shiftKey || e.ctrlKey || e.metaKey) && !edge && !enterOnClick;
      const card = cards.find(c => c.id === id);
      const unit = card?.bundle ? bundles.get(card.bundle)?.map(c => c.id) ?? [id] : [id];
      ids = toggle ? toggleSelection(id) :
        selectedSet.has(id) ? ids : [id];
      if (!edge && !toggle && ids.length > 1) singleOnClick = id;
      p.select(ids);
      if (!edge && !target.closest("[data-drag-title]")) {
        if (singleOnClick) p.select([singleOnClick]);
        return;
      }
      if (!ids.includes(id) && !unit.some(i => ids.includes(i))) return;
    }
    if (!pan && !id && !e.shiftKey && !e.ctrlKey) {
      ids = [];
      p.select([]);
    }
    const capture = pan ? canvasRef.current! : target.closest<HTMLElement>("[data-drag-title]") ?? el ?? canvasRef.current!;
    const fixed = !pan && id && el?.dataset.screenFixed ? cards.find(c => c.id === id) : undefined;
    const moving = pan || !id ? [] : movableMembers(scene.cards, edge || fixed ? [id] : ids)
      .filter(c => !!c.screenFixed === !!fixed);
    if (!pan && id && !moving.some(c => c.id === id) && !enterOnClick) {
      if (singleOnClick) p.select([singleOnClick]);
      return;
    }
    motion.beginDrag();
    gesture.current = {
      pointer: e.pointerId,
      start: local(e.clientX, e.clientY),
      clientStart: { x: e.clientX, y: e.clientY },
      view,
      cards: scene.cards,
      ids,
      mode: pan ? "pan" : edge ? "resize" : id ? "move" : "box",
      id,
      singleOnClick,
      enterOnClick,
      edge,
      guides: [],
      shift: e.shiftKey || e.ctrlKey,
      query: index,
      moving: new Set(moving),
      fixed,
      bounds: box(heads(moving).map(rectOf)),
      capture
    };
    if (e.pointerId !== nativePointer) capture.setPointerCapture(e.pointerId);
    canvasRef.current!.dataset.gesture = "true";
    // Arm the projected surfaces before the first pointer delta arrives.
    if (pan) {
      setDragging(true);
      setDraft({ view });
    }
  }
  function compute(e: NonNullable<Gesture["lastPoint"]>, g: Gesture): Draft {
    const pt = local(e.clientX, e.clientY),
      z = g.fixed ? 1 : g.view.zoom,
      dx = (pt.x - g.start.x) / z,
      dy = (pt.y - g.start.y) / z;
    const nearStart = Math.hypot(dx * z, dy * z) < 3;
    if (!nearStart) g.travelled = true;
    if (g.mode === "pan") {
      // The click threshold applies once. Crossing the start on a reversal
      // must keep the same projection, camera and minimap gesture alive.
      return { view: g.travelled ? { ...g.view, x: g.view.x - dx, y: g.view.y - dy } : g.view };
    }
    if (nearStart) {
      g.guides = [];
      return {};
    }
    if (g.mode === "move" && !g.moving.size) return {};
    if (g.fixed) {
      const base = { ...g.fixed, ...fixedPosition(g.fixed, p.size) };
      const rect = g.edge ? resizeRect(base, g.edge, dx, dy, e.shiftKey) : { ...base, x: base.x + dx, y: base.y + dy };
      return { cards: g.cards.map(c => c === g.fixed ? { ...c, ...rect, ...fixedPosition(rect, p.size) } : c) };
    }
    const point = world(g.view, pt);
    if (g.mode === "box") {
      const start = world(g.view, g.start),
        rect = { x: Math.min(start.x, point.x), y: Math.min(start.y, point.y), width: Math.abs(dx), height: Math.abs(dy) };
      return {
        rect,
        selection: [...new Set([...(g.shift ? g.ids : []), ...g.query(rect).map((c) => c.id)])]
      };
    }
    const margin = GUIDE_REACH / z;
    const viewport = { ...g.view, width: p.size.width / z, height: p.size.height / z };
    const nearby = (r: DesktopRect) => g.query({
      x: r.x - margin, y: r.y - margin, width: r.width + 2 * margin, height: r.height + 2 * margin
    }).filter(c => !g.moving.has(c) && intersects(rectOf(c), viewport));
    if (g.mode === "resize") {
      const result = e.altKey
        ? { cards: resize(g.cards, g.id!, g.edge!, dx, dy, e.shiftKey), guides: [] }
        : snapResize(g.cards, g.id!, g.edge!, dx, dy, e.shiftKey, r => nearby(r).map(rectOf), z, g.guides);
      g.guides = result.guides;
      return result;
    }
    const bounds = g.bounds;
    const others = nearby({ ...bounds, x: bounds.x + dx, y: bounds.y + dy });
    const drop =
      g.ids.length === 1 && ![...g.moving].some(c => c.bundle) &&
      !e.altKey &&
      others
        .slice()
        .reverse()
        .find(
          (c) => !c.pinned && !c.collapsed && !c.bundle && !(c.stack && locked.stacks.has(c.stack)) && !(c.group && locked.groups.has(c.group)) &&
            point.x > c.x && point.x < c.x + c.width && point.y > c.y &&
            point.y < c.y + Math.min(56 / z, Math.max(56, rectOf(c).height / 4))
        );
    let mode: Arrangement = "stack";
    if (drop) mode = point.x < drop.x + drop.width * 0.22 || point.x > drop.x + drop.width * 0.78 ? "row" : "stack";
    const canStack = (c: Card) => c.kind !== "launcher" && c.kind !== "media";
    const validDrop = drop && ![...g.moving].some(c => c.collapsed) &&
      (mode !== "stack" || (canStack(drop) && [...g.moving].every(canStack)));
    const delta = e.altKey || validDrop ? { dx, dy, guides: [] } : snap(bounds, dx, dy, others.map(rectOf), z, g.guides);
    g.guides = delta.guides;
    return {
      cards: translate(g.cards, g.ids, delta.dx, delta.dy, g.moving),
      guides: delta.guides,
      drop: validDrop && drop ? { id: drop.id, mode } : undefined
    };
  }
  function move(e: PointerSample) {
    const g = gesture.current;
    if (!g || g.pointer !== e.pointerId) return;
    if (!g.travelled && Math.hypot(e.clientX - g.clientStart.x, e.clientY - g.clientStart.y) >= 3)
      g.travelled = true;
    g.lastPoint = { clientX: e.clientX, clientY: e.clientY, shiftKey: e.shiftKey, altKey: e.altKey };
    updateDraft(g);
  }
  function updateDraft(g: Gesture) {
    frames.request("drag", () => {
      if (gesture.current !== g || !g.lastPoint) return;
      setDragging(true);
      setDraft({ base: g.cards, ...compute(g.lastPoint, g) });
    });
  }
  function previewMap(view: View | null) {
    if (view) frames.request("map", () => { if (mapDrag.current) setDraft({ view }); });
    else {
      frames.cancel("map");
      setDraft({});
    }
  }
  function up(e: PointerSample) {
    const g = gesture.current;
    if (!g || g.pointer !== e.pointerId) return;
    const result = compute(e, g);
    try {
      if (g.mode === "move" && !g.travelled && !result.cards && !e.ctrlKey && !e.shiftKey && g.id) {
        const card = cards.find(c => c.id === g.id);
        if (!e.metaKey && card?.collapsed && isApplication(card)) p.toggleNode(card);
        else if (card && g.enterOnClick) p.activate(card);
      }
      if (g.mode === "pan" && p.hand && g.id && e.button === 0 && !g.travelled) {
        const card = cards.find(c => c.id === g.id);
        if (card?.kind === "window" && p.bridge.syncWindows && p.bindings.has(card.id)) p.activate(card);
        else if (card) p.focusCard(card);
      }
      if (g.singleOnClick && !g.travelled)
        p.select([g.singleOnClick]);
      const { drop, cards: preview } = result;
      if (drop && scene.cards.some(c => c.id === drop.id)) {
        const ids = [drop.id, ...g.ids];
        p.edit(current => ids.every(id => current.some(c => c.id === id))
          ? arrange(current, ids, drop.mode, uid()) : current);
        p.select(ids);
      } else if (preview && preview !== g.cards) p.edit(current => mergeGeometry(g.cards, preview, current));
      if (result.selection) {
        boxed.current = result.selection;
        p.select(result.selection);
      }
    } catch (error) {
      p.error(String(error));
    }
    cancel(g.travelled ? result.view : undefined);
  }
  function key(e: KeyboardEvent<HTMLDivElement>) {
    if ((e.target as Element).closest(".infd-library-body") || e.altKey) return;
    if (maximized && !p.disabled && e.key === "Escape" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      p.toggleWindowSize(maximized);
      return;
    }
    if (p.disabled || p.working || e.nativeEvent.isComposing || e.defaultPrevented ||
        (e.target as Element).closest("[data-media-control]")) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
      const shortcut = e.key.toLowerCase();
      if (shortcut === "o" || shortcut === "f") {
        e.preventDefault();
        if (shortcut === "o") p.collectWindows();
        else p.findObject();
        return;
      }
    }
    if (maximized) return;
    if (e.target !== canvasRef.current) {
      if (e.key === "Escape") {
        e.preventDefault();
        canvasRef.current?.focus({ preventScroll: true });
      }
      return;
    }
    if (e.key === "Escape" && gesture.current) {
      e.preventDefault();
      cancel();
      return;
    }
    if (gesture.current) {
      updateModifiers(e);
      return;
    }
    if (e.code === "Space") {
      e.preventDefault();
      space.current = true;
      setSpaceDown(true);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      p.history(e.shiftKey);
      return;
    }
    if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === "y") {
      e.preventDefault();
      p.history(true);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
      e.preventDefault();
      p.select(all.map((c) => c.id));
      return;
    }
    const c = cards.find((c) => c.id === selected.at(-1));
    if (c && selected.length === 1 && e.key === "F2") {
      e.preventDefault();
      p.rename(c);
      return;
    }
    if (e.key === "Delete") {
      e.preventDefault();
      p.remove();
    }
    if (c && e.key === "Enter") {
      e.preventDefault();
      p.activate(c);
    }
    if (e.key === "F10" && e.shiftKey) {
      e.preventDefault();
      if (c && minimized(c)) {
        const trigger = canvasRef.current?.querySelector<HTMLElement>(`[data-dock-id="${CSS.escape(c.id)}"]`);
        if (trigger) {
          const r = trigger.getBoundingClientRect();
          dockMenu(c, trigger, { x: r.x, y: r.y });
        }
        return;
      }
      const at = c?.screenFixed ? fixedPosition(c, p.size) : c ? screen(view, c) : { x: 30, y: 30 },
        r = canvasRef.current!.getBoundingClientRect();
      p.menu({ type: c ? "card" : "add", id: c?.id, point: { x: r.x + at.x + 18, y: r.y + at.y + 24 }, world: world(view, at) });
    }
    if (e.key.startsWith("Arrow")) {
      e.preventDefault();
      if (!selected.length) {
        if (all[0]) p.select([all[0].id]);
        return;
      }
      if (c && minimized(c)) {
        canvasRef.current?.querySelector<HTMLElement>(`[data-dock-id="${CSS.escape(c.id)}"]`)?.focus();
        return;
      }
      const step = e.shiftKey ? 24 : 1;
      const dx = (Number(e.key === "ArrowRight") - Number(e.key === "ArrowLeft")) * step;
      const dy = (Number(e.key === "ArrowDown") - Number(e.key === "ArrowUp")) * step;
      if (c?.screenFixed) {
        if (c.pinned) return;
        const at = fixedPosition(c, p.size);
        const next = fixedPosition({ ...c, x: at.x + dx, y: at.y + dy }, p.size);
        if (next.x !== at.x || next.y !== at.y) p.edit(cards.map(item => item === c ? { ...c, ...next } : item));
      } else p.edit(translate(cards, selected, dx, dy));
    }
  }
  function updateModifiers(e: KeyboardEvent<HTMLDivElement>) {
    const g = gesture.current;
    if (!g || (e.key !== "Alt" && e.key !== "Shift")) return;
    e.preventDefault();
    if (g.lastPoint) {
      g.lastPoint = { ...g.lastPoint, altKey: e.altKey, shiftKey: e.shiftKey };
      updateDraft(g);
    }
  }
  // Pan one parent instead of invalidating each card's material at every tick.
  // A boundary crossing should not re-layout every card on each reversal.
  const origin = useRef({ x: 0, y: 0 });
  const originX = Math.abs(view.x - origin.current.x) > 4096 ? Math.round(view.x / 4096) * 4096 : origin.current.x;
  const originY = Math.abs(view.y - origin.current.y) > 4096 ? Math.round(view.y / 4096) * 4096 : origin.current.y;
  useLayoutEffect(() => { origin.current = { x: originX, y: originY }; }, [originX, originY]);
  const navigating = !!draft.view || zooming || motion.animating;
  const outside = !p.disabled && !p.working && !maximized && !roaming && !dragging && !navigating && !draft.rect &&
    all.length > 0 && !fixedCards.length && !visible.some(c => intersects(rectOf(c), clip));
  function renderCard(c: Card) {
    const Icon = typeIcon(c),
      choice = p.bindings.get(c.id);
    const hosted = !!(choice && p.bridge.syncWindows);
    const media = c.kind === "media";
    const library = c.kind === "library";
    const fixed = c.screenFixed && !maximized;
    const zoom = fixed || maximized ? 1 : view.zoom;
    const position = fixed ? fixedPosition(c, p.size) : { x: c.x - originX, y: c.y - originY };
    const fallback = choice && unavailable.includes(choice.id);
    const blocked = choice && placeholders.includes(choice.id);
    const inMotion = hosted && moving?.has(c);
    const caption = hosted && !fallback ? choice?.caption : undefined;
    const resizing = inMotion && gesture.current?.mode === "resize";
    const projectMove = inMotion && (!caption || resizing);
    const projected = hosted && !fallback && ((!fixed && mirror) || projectMove || mirrored.includes(choice!.id));
    const openLabel = fallback ? "移回桌面" : c.kind === "folder" ? "打开此目录" :
      choice ? "进入窗口" : c.target ? "启动并关联窗口" : "选择已开的窗口";
    const launching = !!c.target && !choice && p.starting.has(c.target.id);
    const tabs = c.stack ? cards.filter((t) => t.stack === c.stack && !minimized(t)).sort((a, b) => (a.tabOrder ?? 0) - (b.tabOrder ?? 0)) : [];
    const bounds = rectOf(c);
    const screenControls = media || c.kind === "folder";
    const compact = !maximized && screenControls && bounds.width * zoom < 72;
    const marked = !maximized && showSelection && selectedSet.has(c.id);
    // Keep a usable hit target even in an overview. Only the invisible
    // edges compensate for zoom, never the application or its title.
    const handleScale = screenControls || zoom >= 1 ? undefined : Math.max(1, Math.round(2 / zoom) / 2);
    const more = <IconButton label={"更多操作 · " + c.name}
      icon={compact ? c.stack ? icons.Layers : Icon : icons.MoreHorizontal} disabled={p.disabled} action={(el) => {
      if (!selectedSet.has(c.id)) p.select([c.id]);
      const r = el.getBoundingClientRect();
      p.menu({ type: "card", id: c.id, point: { x: r.left, y: r.bottom }, world: c, trigger: el, unavailable: !!fallback });
    }} />;
    const controls = <>
      {(c.pinned || fixed) && !caption && <icons.Pin size={14} aria-label="已固定" />}
      {isApplication(c) && (!maximized || !!caption) &&
        <IconButton label="最小化窗口" icon={icons.Minus} action={() => p.toggleNode(c)} disabled={p.disabled} />}
      {(hosted || library) && !fallback ? <IconButton label={maximized ? "还原窗口大小" : "最大化窗口"}
        icon={maximized ? icons.Minimize2 : icons.Maximize2} action={() => p.toggleWindowSize(c)} disabled={p.disabled} />
      : <QuietButton type="button" className="infd-open" disabled={p.disabled || launching}
        title={openLabel} aria-label={openLabel} aria-busy={launching || undefined}
        onClick={() => fallback ? p.remove([c]) : p.activate(c)}>
        {c.kind === "window" && !choice ? c.target ? <icons.Play size={15} /> : <icons.Link size={15} /> : <icons.ExternalLink size={15} />}
        <span data-button-content>{fallback ? "移回桌面" : c.kind === "folder" ? "打开" : choice ? "进入" : c.target ? "启动" : "关联"}</span>
      </QuietButton>}
      {more}
    </>;
    return (
      <LiquidGlassSurface as="article" tone="panel" outlineOnly={media || c.kind === "window"}
        id={"infd-card-" + c.id}
        key={c.id}
        className="infd-card"
        data-card={c.id}
        data-screen-fixed={fixed || undefined}
        data-kind={c.kind}
        data-selected={selectedSet.has(c.id)}
        data-compact={compact || undefined}
        data-collapsed={c.collapsed || undefined}
        data-current={selected.at(-1) === c.id}
        data-group={!!c.group}
        data-bundle={c.bundle}
        data-mirrored={projected || undefined}
        data-moving={inMotion || undefined}
        data-resizing={resizing || undefined}
        data-project-move={projectMove || undefined}
        aria-label={c.name}
        data-stacked={tabs.length > 0}
        data-live={library || !!choice}
        data-hosted={hosted || undefined}
        data-native-caption={!!caption || undefined}
        data-maximized={!!maximized || undefined}
        style={maximized ? { inset: 0, width: "100%", height: "100%" } :
          { left: position.x, top: position.y, width: bounds.width, height: bounds.height,
            "--infd-selection-gap": marked && !caption ? 32 / (screenControls ? 1 : zoom) + "px" : undefined,
            "--infd-ui-scale": screenControls ? 1 / zoom : undefined } as CSSProperties}
      >
        {/* The world transform scales the application, chrome and native slot as one rectangle. */}
        <div className="infd-card-content">
          {c.kind === "launcher" && (
            <header
              data-drag-title
              onDoubleClick={(e) => {
                if (!p.disabled && !(e.target as Element).closest("button")) p.activate(c);
              }}
            >
              <Icon size={17} aria-hidden="true" />
              <strong title={c.name}>{c.name}</strong>
              {!!c.tiles?.length && <small>{c.tiles.length}</small>}
              {c.pinned && <icons.Pin size={14} aria-label="已固定" />}
              {!!c.tiles?.length && !c.collapsed && !c.pinned &&
                <IconButton label="添加磁贴" icon={icons.Plus} disabled={p.disabled} action={el => addTileMenu(c, el)} />}
              <IconButton
                label={c.collapsed ? "展开启动区" : "折叠启动区"}
                icon={c.collapsed ? icons.ChevronDown : icons.ChevronUp}
                action={() => {
                  if (!c.pinned) p.edit(cards.map((t) => (t.id === c.id ? { ...t, collapsed: !c.collapsed } : t)));
                }}
                disabled={c.pinned || p.disabled}
              />
              {more}
            </header>
          )}
          {!media && c.kind !== "launcher" && <header className="infd-card-tools" data-drag-title
            style={caption && !tabs.length ? { height: (caption.top ?? 0) + caption.height } : undefined}
            onDoubleClick={e => {
              if (p.disabled || (e.target as Element).closest("button")) return;
              if ((hosted || library) && !fallback) p.toggleWindowSize(c);
              else if (!fallback) p.activate(c);
            }}>
            {tabs.length > 0 ? (
              <>
                <span className="infd-window-grip" title={c.name}><icons.GripVertical size={16} /></span>
                <div className="infd-tabs" role="tablist" aria-label="堆叠窗口" ref={revealActiveTab}>
                  {tabs.map((t) => (
                    <QuietButton
                      key={t.id}
                      type="button"
                      role="tab"
                      aria-selected={t.id === c.id}
                      active={t.id === c.id}
                      tabIndex={t.id === c.id ? 0 : -1}
                      title={t.name}
                      onKeyDown={(event) => {
                        const index = tabs.indexOf(t);
                        const next = event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length
                          : event.key === "ArrowRight" ? (index + 1) % tabs.length
                          : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
                        if (next < 0) return;
                        event.preventDefault();
                        const target = tabs[next];
                        selectTab(target);
                      }}
                      disabled={p.disabled}
                      draggable={!t.pinned && !p.disabled}
                      onDragStart={(e) => {
                        tabDrag.current = t.id;
                        e.dataTransfer.setData("text/plain", "");
                      }}
                      onDragEnd={() => {
                        tabDrag.current = null;
                      }}
                      onDragOver={(e) => {
                        if (tabDrag.current) e.preventDefault();
                      }}
                      onDrop={(e) => {
                        const id = tabDrag.current;
                        tabDrag.current = null;
                        if (!id) return;
                        e.preventDefault();
                        e.stopPropagation();
                        const moved = tabs.find((x) => x.id === id);
                        if (!moved || tabs.some((x) => x.pinned)) return;
                        const next = tabs.filter((x) => x !== moved);
                        next.splice(tabs.indexOf(t), 0, moved);
                        p.edit(
                          cards.map((item) =>
                            item.stack === c.stack ? { ...item, tabOrder: next.findIndex((x) => x.id === item.id) } : item
                          )
                        );
                      }}
                      onClick={() => selectTab(t)}
                    >
                      <span data-button-content>{t.name}</span>
                    </QuietButton>
                  ))}
                </div>
              </>
            ) : (
              <strong className="infd-window-grip" title={c.name}>{caption ? null : c.name}</strong>
            )}
            {caption ? <div data-caption-controls={blocked ? "fallback" : "native"} style={{ width: caption.width - 4, height: caption.height - 4,
              right: (caption.right ?? 0) + 2, marginTop: (caption.top ?? 0) + 2 }}>
              {controls}
            </div> : controls}
          </header>}
          {media && <div className="infd-media-body" data-drag-title
            onDoubleClick={e => {
              if (!p.disabled && !(e.target as Element).closest("[data-media-control]")) p.focusCard(c);
            }}>
            <MediaContent card={c} />
          </div>}
          {!media && !c.collapsed &&
            (library ? (
              <div className="infd-library-body">{p.libraryWindow}</div>
            ) : c.kind === "launcher" ? (
              <div className="infd-tiles" data-empty={!c.tiles?.length} data-dense={(c.tiles?.length ?? 0) > 8 || undefined}
                onKeyDown={e => moveTileFocus(e, (tile, at) => transferTile(c.id, tile, c.id, at))}
                onDragOver={e => {
                  if (!tileDrag.current || p.disabled || c.pinned) return;
                  e.preventDefault();
                  e.stopPropagation();
                  e.dataTransfer.dropEffect = "move";
                  markTileDrop((e.target as Element).closest("button") ?? e.currentTarget);
                }}
                onDragLeave={e => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) markTileDrop();
                }}
                onDrop={e => {
                  const from = tileDrag.current;
                  if (!from) return;
                  e.preventDefault();
                  e.stopPropagation();
                  markTileDrop();
                  tileDrag.current = null;
                  transferTile(from.card, from.tile, c.id, (e.target as Element).closest<HTMLElement>("[data-tile]")?.dataset.tile);
                }}>
                {(c.tiles ?? []).map((t) => (
                  <QuietButton
                    key={t.id}
                    type="button"
                    data-tile={t.id}
                    aria-busy={t.target && p.starting.has(t.target.id) || undefined}
                    title={t.name}
                    disabled={p.disabled}
                    onKeyDown={e => {
                      if (e.key !== "ContextMenu" && !(e.key === "F10" && e.shiftKey)) return;
                      e.preventDefault();
                      const r = e.currentTarget.getBoundingClientRect();
                      p.select([c.id]);
                      p.menu({ type: "tile", id: c.id, tile: t.id, point: { x: r.left, y: r.bottom },
                        world: c, trigger: e.currentTarget });
                    }}
                    draggable={!c.pinned && !p.disabled}
                    onDragStart={(e) => {
                      if (p.disabled || c.pinned) { e.preventDefault(); return; }
                      tileDrag.current = { card: c.id, tile: t.id };
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("application/x-mangoo-tile", t.id);
                    }}
                    onDragEnd={() => {
                      markTileDrop();
                      tileDrag.current = null;
                    }}
                    aria-label={t.name}
                    aria-description={!c.pinned ? "拖到其他启动区或用 Ctrl 加方向键排序" : undefined}
                    onClick={() => p.openTile(c, t)}
                  >
                    <TileIcon tile={t} bridge={p.bridge} size={32} />
                    <span data-button-content>{t.name}</span>
                  </QuietButton>
                ))}
                {!c.tiles?.length && <QuietButton
                  type="button"
                  title="添加启动磁贴"
                  className="infd-add-tile"
                  aria-label="添加磁贴"
                  disabled={c.pinned || p.disabled}
                  onClick={e => addTileMenu(c, e.currentTarget)}
                >
                  <icons.Plus size={18} />
                  <span data-button-content>添加磁贴</span>
                </QuietButton>}
              </div>
            ) : (
              <div
                className="infd-card-body"
                data-drag-title
                onDoubleClick={(e) => {
                  if (!fallback && !p.disabled && !(e.target as Element).closest("button")) {
                    if (!projected) p.activate(c);
                  }
                }}
              >
                {hosted && <div className="infd-window-slot" data-window-slot={choice!.id} />}
                {c.kind === "window" && !hosted && (
                  <WindowPreview
                    bridge={p.bridge}
                    choice={choice}
                    zoom={zoom}
                    poll={!p.working && capturable.includes(c)}
                  />
                )}
                {(!hosted || fallback || blocked) && <div className="infd-placeholder">
                  {c.kind === "folder" ? <>
                    <TileIcon tile={{ target: c.target, icon: null, color: null }} bridge={p.bridge} size={36} />
                    {c.target?.detail && <small title={c.target.detail}>{c.target.detail}</small>}
                  </> : <>
                    <FoldedIcon card={c} choice={choice} bridge={p.bridge} />
                    {(roaming || zooming || blocked) && !!choice && <small>{c.app || c.name}</small>}
                    {blocked && !fallback && <small>暂不可预览 · Win + 左键进入</small>}
                    {(!choice || fallback) && <small>
                      {c.app && c.app !== c.name && <span>{c.app} · </span>}
                      {fallback ? "无法原位显示" : launching ? "正在启动…" : "未关联窗口"}
                    </small>}
                    {!choice && c.target && !launching && (
                      <LiquidGlassButton type="button" className="infd-link-window" disabled={p.disabled}
                        onClick={() => p.chooseWindow(c)}>
                        <icons.Link size={15} aria-hidden="true" />
                        <span data-button-content>选择已开的窗口…</span>
                      </LiquidGlassButton>
                    )}
                  </>}
                </div>}
              </div>
            ))}
          {draft.drop?.id === c.id && <span className="infd-drop"><span>{draft.drop.mode === "stack" ? "叠放" : "横向平铺"}</span></span>}
          {!maximized && !c.pinned &&
            !c.collapsed &&
            edges.map((edge) => <div key={edge} data-edge={edge} className={"infd-edge infd-edge-" + edge}
              style={handleScale ? { zoom: handleScale } : undefined} aria-hidden="true" />)}
        </div>
        {marked &&
          <span className="infd-selection-mark" role="img" aria-label="已选中"
            style={{ position: "absolute", zIndex: 5, transform: `scale(${1 / zoom})`,
              opacity: projected && choice && projectedMarks.includes(choice.id) ? 0 : undefined,
              left: Math.max(0, fixed ? 0 : display.x - c.x) + 6 / zoom,
              top: Math.max(0, fixed ? 0 : display.y - c.y) + 6 / zoom }}>
            <icons.Check size={14} />
          </span>}
      </LiquidGlassSurface>
    );
  }
  return (
    <div
      className="infd-canvas"
      ref={canvasRef}
      tabIndex={0}
      role="region"
      aria-label="无限桌面画布"
      data-dragging={dragging}
      data-zoom={maximized ? 1 : view.zoom}
      data-view-x={view.x}
      data-view-y={view.y}
      data-zooming={motion.animating || undefined}
      data-zoom-preview={motion.zoomPreview || undefined}
      data-navigating={navigating || undefined}
      data-roaming={roaming || undefined}
      aria-activedescendant={selected.at(-1) ? "infd-card-" + selected.at(-1) : undefined}
      data-dots={p.showDots || undefined}
      style={{
        "--infd-tabs-height": STACK_TAB_HEIGHT + "px",
        "--infd-window-title-height": WINDOW_TITLE_HEIGHT + "px"
      } as CSSProperties}
      onKeyDown={key}
      onKeyUp={updateModifiers}
      onPointerDown={down}
      onPointerMove={e => {
        if (motion.animating && !gesture.current && !(e.target as Element).closest(".infd-minimap"))
          motion.trackPointer(local(e.clientX, e.clientY));
        move(e);
      }}
      onPointerUp={up}
      onPointerCancel={() => cancel()}
      onLostPointerCapture={() => {
        if (gesture.current) cancel();
      }}
      onDragOver={(e) => {
        if (tabDrag.current) e.preventDefault();
        if (tileDrag.current) markTileDrop();
        if (!tabDrag.current && !tileDrag.current &&
            (e.dataTransfer.types.includes(libraryTransfer) || e.dataTransfer.types.includes("Files"))) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }
      }}
      onDrop={(e) => {
        const id = tabDrag.current;
        tabDrag.current = null;
        if (id) {
          e.preventDefault();
          p.edit(detach(cards, id, world(view, local(e.clientX, e.clientY))));
          p.select([id]);
        } else if (e.dataTransfer.types.includes(libraryTransfer) || e.dataTransfer.files.length) {
          e.preventDefault();
          if (p.disabled || p.working) return;
          const at = world(view, local(e.clientX, e.clientY));
          void droppedMedia(e.dataTransfer).then(items => latest.current.addMedia(items, at))
            .catch(error => latest.current.error(error instanceof Error ? error.message : "无法读取拖入的文件"));
        }
      }}
      onContextMenu={(e) => {
        if (p.disabled || (e.target as Element).closest(".infd-library-body")) return;
        e.preventDefault();
        if (gesture.current) cancel();
        const el = e.target as HTMLElement,
          id = el.closest<HTMLElement>("[data-card]")?.dataset.card,
          tile = el.closest<HTMLElement>("[data-tile]")?.dataset.tile;
        if (id && !selectedSet.has(id)) p.select([id]);
        p.menu({
          type: tile ? "tile" : id ? "card" : "add",
          point: { x: e.clientX, y: e.clientY },
          world: world(view, local(e.clientX, e.clientY)),
          id,
          tile,
          unavailable: !!id && unavailable.includes(p.bindings.get(id)?.id ?? "")
        });
      }}
    >
      {p.showDots && dotLayers(display).map(grid => <div key={grid.level} aria-hidden="true" className="infd-dot-grid" style={{
        opacity: grid.opacity,
        backgroundSize: `${grid.pitch}px ${grid.pitch}px`,
        transform: `translate(${grid.x - grid.pitch}px, ${grid.y - grid.pitch}px)`
      }} />)}
      {(!cards.length || outside) && <LiquidGlassSurface tone="elevated" className="infd-empty">
        {outside ? <QuietButton aria-label="查看全部对象" aria-keyshortcuts="1" onClick={() => {
          canvasRef.current?.focus({ preventScroll: true });
          p.fitAll();
        }}>
          <icons.LocateFixed size={18} />
          <span data-button-content>查看全部</span>
          <kbd>1</kbd>
        </QuietButton> : <QuietButton disabled={p.disabled} aria-keyshortcuts="Control+O" onClick={p.collectWindows}>
          <icons.Plus size={18} />
          <span data-button-content>收纳窗口</span>
          <kbd>Ctrl+O</kbd>
        </QuietButton>}
      </LiquidGlassSurface>}
      <div className="infd-world" style={{ transform: maximized ? undefined : `scale(${view.zoom}) translate(${originX - display.x}px, ${originY - display.y}px)` }}>
      {!maximized && [...bundles].map(([id, group]) => {
        const bounds = box(group.map(rectOf));
        if (!intersects(bounds, clip)) return null;
        const active = pickedGroups.has(id);
        return <div key={id} className="infd-bundle" data-active={active} aria-hidden="true"
          style={{ left: bounds.x - originX - 5 / view.zoom, top: bounds.y - originY - 5 / view.zoom,
            width: bounds.width + 10 / view.zoom, height: bounds.height + 10 / view.zoom }}>
          {group[0].bundleName && <span>{group[0].bundleName}</span>}
        </div>;
      })}
      {visible.map(renderCard)}
      </div>
      {!maximized && fixedCards.length > 0 && <div className="infd-fixed">{fixedCards.map(renderCard)}</div>}
      {draft.rect && (
        <div
          className="infd-box"
          style={{
            left: screen(view, draft.rect).x,
            top: screen(view, draft.rect).y,
            width: draft.rect.width * view.zoom,
            height: draft.rect.height * view.zoom
          }}
        />
      )}
      {draft.rect && selectedSet.size > 0 &&
        <span role="status" className="infd-selection-total">已选 {selectedSet.size} 项</span>}
      {draft.guides?.map((g) => (
        <div
          key={g.axis}
          className={"infd-guide " + g.axis}
          data-center={g.anchor === 0.5 || undefined}
          aria-hidden="true"
          style={g.axis === "x"
            ? { left: Math.round((g.at - view.x) * view.zoom), top: Math.round((g.from - view.y) * view.zoom) - 4, height: (g.to - g.from) * view.zoom + 8 }
            : { top: Math.round((g.at - view.y) * view.zoom), left: Math.round((g.from - view.x) * view.zoom) - 4, width: (g.to - g.from) * view.zoom + 8 }}
        />
      ))}
      {p.hand && !maximized && !dragging && offscreenTargets(all, clip).map(([edge, { card }]) =>
        <QuietButton key={edge} className="infd-bearing" data-side={edge} disabled={p.disabled}
          aria-label={"前往 " + card.name} title={card.name} onClick={() => p.focusCard(card)}>
          <icons.ArrowLeft size={15} aria-hidden="true" />
          <span data-button-content>{card.bundleName || card.name}</span>
        </QuietButton>
      )}
      {p.mapOpen && !maximized && <Minimap cards={mapped} bindings={p.bindings} miniatures={miniatures} selected={selectedSet} clip={clip}
        disabled={p.disabled} moving={dragging} navigating={navigating} size={p.size} corner={p.mapCorner}
        position={mapPosition} positionPreview={setMapPosition} dock={p.moveMap}
        fitAll={p.fitAll} focus={p.focusCard} jump={p.mapJump}
        dragging={mapDrag} interrupt={motion.beginDrag} endDrag={motion.endDrag} preview={previewMap}
        navigate={p.navigate} />}
      {!!folded.length && !maximized && <WindowDock cards={folded} bindings={p.bindings} selected={selectedSet}
        size={p.size} mapCorner={p.mapOpen ? p.mapCorner : undefined} libraryWindow={p.libraryWindow}
        disabled={p.disabled || !!p.working} moving={dragging || navigating}
        renderIcon={renderDockIcon} refresh={refresh} restore={p.toggleNode} find={p.findObject} menu={dockMenu} />}
    </div>
  );
}
