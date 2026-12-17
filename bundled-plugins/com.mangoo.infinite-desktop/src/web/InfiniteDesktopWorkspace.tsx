import { type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import {
  IdentityAppearanceEditor,
  LiquidGlassButton,
  LiquidGlassSurface,
  OverlayInlineStatus,
  QuietButton,
  useOverlayStack,
  icons
} from "@mangoo/web/plugin-host";
import { Canvas, TileIcon } from "./Canvas.tsx";
import { WorkspaceTitlebar } from "./WorkspaceTitlebar.tsx";
import { withLibrary, arrangeVisible, canArrangeVisible, directionalTarget, nativeView } from "./spatial.ts";
import { useWorkspaceWindow } from "./useWorkspaceWindow.ts";
import { useWorkspaceStatus } from "./useWorkspaceStatus.ts";
import type { MediaItem } from "./media.ts";
import { createMediaCards } from "./mediaPlacement.ts";
import type { CaptionInput, LaunchTarget, TargetKind, WindowChoice } from "./bridge.ts";
import {
  initialWindowSize,
  isApplication,
  isWindowOverview,
  box,
  placeWindows,
  revealWindows,
  fit,
  overviewView,
  focusView,
  groupLocked,
  groupSelection,
  joinGroup,
  ungroupSelection,
  heads,
  labelOf,
  makeCard,
  onCanvas as inWorld,
  rectOf,
  screen,
  withoutCards,
  toggleScreenFixed,
  uid,
  world,
  zoomAt,
  type Snapshot,
  type Card,
  type Point,
  type Tile,
  type View
} from "./layout.ts";
import type { DesktopStore } from "./store.ts";
import { DesktopMenu, type DesktopAction, type Menu } from "./DesktopMenu.tsx";
import { CloseGroupDialog, DeleteLayoutDialog, MissingWindowsDialog, NameDialog, ShortcutsDialog, type TextDialog } from "./WorkspaceDialogs.tsx";
import { bundleActions, layoutActions, cardActions, tileActions } from "./workspaceActions.ts";
import { arrangementActions, selectionState } from "./arrangement.ts";
import { objectResults } from "./objectSearch.ts";
import { automaticWindow, launchKey, reconnectSlots, savedWindowMatches, temporaryWindow, WindowLaunchQueue } from "./reconnect.ts";
import { describeNativeFailure, focusFrame, pairFrames, windowFrame } from "./presentation.ts";
import "./workspace.css";

function availableLauncherName(cards: Card[]) {
  const existing = new Set(cards.filter(c => c.kind === "launcher").map(c => c.name));
  if (!existing.has("启动区")) return "启动区";
  let index = 2;
  while (existing.has("启动区 " + index)) index++;
  return "启动区 " + index;
}

export function InfiniteDesktopWorkspace({ store, titlebarTarget, onReady, libraryWindow }: {
  libraryWindow?: React.ReactNode;
  store: DesktopStore;
  titlebarTarget?: HTMLElement | null;
  onReady?: () => void;
}) {
  const { bridge } = store;
  const overlays = useOverlayStack();
  useSyncExternalStore(store.subscribe, store.revision);
  const { scene } = store.document,
    cards = scene.cards;
  const [selected, select] = useState<string[]>([]),
    [menu, setMenu] = useState<Menu | null>(null),
    [dialog, setDialog] = useState<TextDialog | null>(null);
  const [appearance, setAppearance] = useState<Menu | null>(null);
  const [deleteLayout, setDeleteLayout] = useState<Snapshot | null>(null);
  const [closingGroup, setClosingGroup] = useState<{ bundle: string; sources: Map<string, string> } | null>(null);
  const [working, setWorking] = useState<string | null>(null),
    [nativeBusy, setNativeBusy] = useState(false),
    [collecting, setCollecting] = useState(false);
  const [trail, setTrail] = useState<View[]>([]),
    [layoutPreview, setLayoutPreview] = useState<Card[] | null>(null);
  const [missing, setMissing] = useState<Set<string> | null>(null);
  const [shortcuts, setShortcuts] = useState(false);
  const [starting, setStarting] = useState<ReadonlyMap<string, string>>(new Map());
  const status = useWorkspaceStatus(store, starting);
  const { setNotice } = status;
  const [directions, setDirections] = useState(false);
  const mapOpen = store.document.mapOpen !== false;
  const mapCorner = store.document.mapCorner ?? "bottom-right";
  const reservedCorner = mapOpen ? mapCorner : undefined;
  const blocked = nativeBusy || !!menu || !!dialog || !!appearance || !!missing || !!deleteLayout || shortcuts || !!closingGroup;
  const { fullscreen, toggleFullscreen } = useWorkspaceWindow(store, blocked || !!working, setNotice);
  const [bindings, setBindings] = useState(new Map<string, WindowChoice>());
  const closingItems = closingGroup ? cards.filter(c => c.bundle === closingGroup.bundle &&
    closingGroup.sources.has(c.id) && bindings.get(c.id)?.id === closingGroup.sources.get(c.id)) : [];
  useEffect(() => {
    if (closingGroup && !closingItems.length) setClosingGroup(null);
  }, [closingGroup, closingItems.length]);
  const restorable = useMemo(() => cards.filter(c => c.kind === "window" && c.target &&
    !bindings.has(c.id) && !starting.has(launchKey(c.target.id, c.id))), [cards, bindings, starting]);
  const [focusRequest, requestFocus] = useState<{ id: string; preserveSize?: boolean } | null>(null);
  const [maximized, setMaximized] = useState<{ card: string; window: string; view: View } | null>(null);
  const bindingsRef = useRef(bindings),
    live = useRef(false),
    busy = useRef(false),
    pendingLaunch = useRef(new Map<string, string>()),
    launches = useRef(new WindowLaunchQueue()),
    closeRequests = useRef(new Map<string, number>()),
    launchContext = useRef(0), interaction = useRef(0),
    workingRef = useRef<string | null>(null),
    parking = useRef<Promise<void> | null>(null),
    releases = useRef<Promise<void>>(Promise.resolve()),
    nativeGeneration = useRef(0),
    workingIds = useRef<string[]>([]);
  const [size, setSize] = useState({ width: 900, height: 580 }),
    canvas = useRef<HTMLDivElement>(null),
    zoomCanvas = useRef<((factor: number | "reset") => void) | null>(null),
    showScale = useRef<((percent: number | null) => void) | null>(null),
    flyTo = useRef<((view: View) => void) | null>(null),
    input = useRef<HTMLInputElement>(null),
    menuOpener = useRef<HTMLElement | null>(null);
  const dropped = useRef<(choice: WindowChoice) => void>(() => {});
  const collected = useRef<(choice: WindowChoice, foreground?: boolean, ownerId?: string) => void>(() => {});
  const captionInput = useRef<(event: CaptionInput) => void>(() => {});
  const nativeAction = useRef<(kind: "locate" | "minimized" | "maximized" | "restored", id: string) => void>(() => {});
  const currentSnapshot = store.activeSnapshot,
    ids = useMemo(() => {
      const valid = new Set(cards.map(c => c.id));
      return selected.every(id => valid.has(id)) ? selected : selected.filter(id => valid.has(id));
    }, [cards, selected]);
  const selection = useMemo(() => selectionState(cards, ids), [cards, ids]);
  const current = cards.find((c) => c.id === (menu?.id ?? ids.at(-1))),
    tile = current?.tiles?.find((t) => t.id === menu?.tile);
  const maximizedId = maximized && maximized.view === scene.view && ids.includes(maximized.card) &&
    (bindings.get(maximized.card)?.id === maximized.window ||
      cards.some(c => c.id === maximized.card && c.kind === "library" && !c.collapsed)) ? maximized.card : null;
  const restoring = ids.length === 1 && current?.collapsed && isApplication(current);
  const multi = !maximizedId && !restoring && selection.cells.length > 1;
  const canMinimize = multi && selection.windows.length > 0;
  useEffect(() => {
    if (maximized && !maximizedId) setMaximized(null);
  }, [maximized, maximizedId]);
  function toggleWindowSize(c: Card) {
    const choice = bindingsRef.current.get(c.id);
    if (!choice && c.kind !== "library") return;
    select([c.id]);
    if (maximizedId === c.id) {
      setMaximized(null);
      canvas.current?.focus({ preventScroll: true });
    } else {
      setMaximized({ card: c.id, window: choice?.id ?? c.id, view: store.document.scene.view });
      requestFocus(choice ? { id: choice.id } : null);
    }
  }
  const editedLauncher = cards.find((c) => c.id === appearance?.id),
    editedTile = editedLauncher?.tiles?.find((t) => t.id === appearance?.tile);
  useEffect(() => {
    if (store.ready || store.error) onReady?.();
  }, [store.ready, store.error, onReady]);
  useEffect(() => {
    if (store.recoveryNotice) setNotice(store.recoveryNotice);
  }, [store.recoveryNotice]);

  function publishBindings(next: Map<string, WindowChoice>) {
    bindingsRef.current = next;
    setBindings(next);
  }
  function moveCamera(view: View) {
    if (flyTo.current) flyTo.current(view);
    else store.view(view);
  }
  function setPrevious(view: View | null) {
    setTrail(previous => {
      if (!view) return [];
      const last = previous.at(-1);
      if (last && last.x === view.x && last.y === view.y && last.zoom === view.zoom) return previous;
      return [...previous.slice(-23), view];
    });
  }
  function previousView() {
    const view = trail.at(-1);
    if (!view) return;
    onCanvas(() => {
      requestFocus(null);
      setMaximized(null);
      moveCamera(view);
      setTrail(items => items.slice(0, -1));
    });
  }
  function finishWorking(message: string, restoreFocus = false) {
    nativeGeneration.current++;
    workingIds.current = [];
    workingRef.current = null;
    setWorking(null);
    setNotice(message);
    const active = document.activeElement;
    if (
      restoreFocus &&
      document.hasFocus() &&
      (active === document.body || active === canvas.current || active?.hasAttribute("data-infd-return")) &&
      !document.querySelector('[data-overlay-layer-kind]:not([aria-hidden="true"]):not([data-overlay-state="closing"])')
    ) {
      canvas.current?.focus({ preventScroll: true });
    }
  }
  useEffect(() => {
    live.current = true;
    const noteInput = () => { interaction.current++; };
    for (const name of ["pointerdown", "wheel", "keydown"]) window.addEventListener(name, noteInput, true);
    void store.load();
    const unsubscribe = bridge.onChange?.((event) => {
      if (event.kind === "caption" && event.caption) {
        if (event.caption.phase !== "move") noteInput();
        captionInput.current(event.caption);
        return;
      }
      if (event.kind === "dropped") {
        if (event.choice) dropped.current(event.choice);
        return;
      }
      if (event.kind === "collected") {
        if (event.choice) collected.current(event.choice, event.foreground, event.ownerId);
        return;
      }
      if (event.kind === "focused") {
        noteInput();
        const card = [...bindingsRef.current].find(([, choice]) => choice.id === event.id);
        if (card) select(previous => previous.includes(card[0]) ? previous : [card[0]]);
        return;
      }
      if (event.kind === "minimized" || event.kind === "maximized" || event.kind === "restored" || event.kind === "locate") {
        noteInput();
        if (event.id) nativeAction.current(event.kind, event.id);
        return;
      }
      if (event.kind === "returned") {
        finishWorking("");
        return;
      }
      if (event.kind !== "released" && event.kind !== "revoked") return;
      const next = new Map(bindingsRef.current);
      for (const [id, choice] of next)
        if (event.kind === "revoked" || choice.id === event.id) {
          next.delete(id);
          const requested = (closeRequests.current.get(choice.id) ?? 0) > performance.now();
          closeRequests.current.delete(choice.id);
          requestFocus(previous => previous?.id === choice.id ? null : previous);
          setMenu(previous => previous?.id === id ? null : previous);
          if (event.positionUnconfirmed) setNotice("窗口已交由 Windows 管理，未能确认是否恢复到原位置。");
          if (event.closed) {
            const current = store.document.scene;
            const card = current.cards.find(c => c.id === id);
            if (card && (requested || temporaryWindow(card, current.cards))) {
              select(previous => previous.filter(selected => selected !== id));
              store.syncWindowLifetime([], [card]);
            }
          }
        }
      publishBindings(next);
      if (event.kind === "revoked") {
        launchContext.current++;
        setMenu(null);
        finishWorking("工作区授权已结束");
      } else if (workingIds.current.some((id) => !next.has(id))) finishWorking("已返回画布，窗口可重新关联。");
    });
    return () => {
      live.current = false;
      launchContext.current++;
      for (const name of ["pointerdown", "wheel", "keydown"]) window.removeEventListener(name, noteInput, true);
      unsubscribe?.();
    };
  }, [store, bridge]);
  const restored = useRef<DesktopStore | null>(null);
  useEffect(() => {
    if (!store.ready || restored.current === store) return;
    restored.current = store;
    if (libraryWindow) {
      store.applyScene(withLibrary(store.document.scene, canvasSize()), true);
    }
    canvas.current?.focus({ preventScroll: true });
    if (bridge.reconnectWindows && reconnectSlots(store.document.scene.cards, bindingsRef.current).size)
      void guarded(reconnect);
  }, [store, store.ready, bridge, libraryWindow]);
  useLayoutEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const update = () => setSize({ width: el.clientWidth, height: el.clientHeight });
    update();
    const obs = new ResizeObserver(update);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);
  function report(e: unknown) {
    if (live.current) setNotice(describeNativeFailure(e));
  }
  async function guarded(fn: () => Promise<void>, collect = false) {
    if (busy.current || !store.ready) return;
    busy.current = true;
    const update = collect ? setCollecting : setNativeBusy;
    update(true);
    try {
      await releases.current;
      if (live.current) await fn();
    } catch (error) {
      report(error);
    } finally {
      busy.current = false;
      if (live.current) update(false);
    }
  }
  async function reconnect() {
    if (!bridge.reconnectWindows) return;
    const slots = reconnectSlots(store.document.scene.cards, bindingsRef.current);
    if (!slots.size) return;
    const context = launchContext.current;
    const choices = await bridge.reconnectWindows([...slots.keys()]);
    if (!live.current || context !== launchContext.current) return;
    const current = reconnectSlots(store.document.scene.cards, bindingsRef.current);
    const links = new Map(bindingsRef.current);
    for (const choice of choices) {
      const slot = choice.instanceKey && current.get(choice.instanceKey);
      if (slot && slots.get(choice.instanceKey!)?.id === slot.id && !links.has(slot.id)) links.set(slot.id, choice);
      else if (![...links.values()].some(link => link.id === choice.id)) await bridge.releaseWindow(choice.id);
    }
    if (!live.current || context !== launchContext.current) return;
    const scene = store.document.scene;
    const gone = scene.cards.filter(c => c.instanceKey && slots.has(c.instanceKey) &&
      !links.has(c.id) && temporaryWindow(c, scene.cards));
    if (gone.length) store.syncWindowLifetime([], gone);
    if (links.size !== bindingsRef.current.size) publishBindings(links);
  }
  function reconcileBindings(next: Card[], checkIdentity = false) {
    const slots = new Map(next.map(c => [c.id, c]));
    const links = new Map(bindingsRef.current);
    for (const [id, choice] of links) {
      const slot = slots.get(id);
      if (slot?.kind === "window" && (!checkIdentity ||
          (choice.instanceKey ? slot.instanceKey === choice.instanceKey : slot.app === choice.app))) continue;
      links.delete(id);
      releases.current = releases.current.then(() => bridge.releaseWindow(choice.id)).catch(report);
    }
    if (links.size !== bindingsRef.current.size) publishBindings(links);
  }
  function edit(next: Card[]) {
    if (!store.ready || store.document.scene.cards === next) return;
    store.edit(next);
    reconcileBindings(next);
  }
  function history(redo: boolean) {
    if (!store.ready) return;
    const before = store.document.scene.view;
    const scope = store.history(redo);
    if (!scope) return;
    if (before !== store.document.scene.view) setPrevious(null);
    reconcileBindings(store.document.scene.cards, true);
    if (scope === "layout") {
      const context = ++launchContext.current;
      void releases.current.then(() => {
        if (live.current && launchContext.current === context) return reconnect();
      }).catch(report);
    }
    select(ids.filter((id) => store.document.scene.cards.some((c) => c.id === id)));
  }
  function canvasSize() {
    return { width: canvas.current?.clientWidth || size.width, height: canvas.current?.clientHeight || size.height };
  }
  const center = (viewport = size) => world(store.document.scene.view, { x: viewport.width / 2, y: viewport.height / 2 });
  function locate(c: Card, keepVisibleView = false, native?: WindowChoice, switching = false, centerAtNative = false) {
    setDirections(false);
    const fixed = !switching && native?.caption?.fixedSize;
    const restoreSize = fixed && (Math.abs(c.width - fixed.width) > 1 || Math.abs(c.height - fixed.height) > 1);
    if (restoreSize) c = { ...c, ...fixed };
    const expand = isApplication(c) && c.collapsed;
    if (expand) c = { ...c, collapsed: false };
    if (!keepVisibleView || maximizedId !== c.id || fixed) setMaximized(null);
    const latest = store.document.scene.cards;
    const visible = heads(latest.filter(item => !!item.screenFixed === !!c.screenFixed && !item.collapsed)),
      index = visible.findIndex(item => item.id === c.id);
    const covered = visible.slice(index + 1).some(item => {
      const r = rectOf(item);
      return r.x < c.x + c.width && r.y < c.y + rectOf(c).height && r.x + r.width > c.x && r.y + r.height > c.y;
    });
    // Expanding a hidden tab and raising it is one edit and one undo step.
    if (index < 0 || covered) edit([...latest.filter(item => item.id !== c.id), c]);
    else if (expand || restoreSize) edit(latest.map(item => item.id === c.id ? c : item));
    const view = store.document.scene.view;
    const top = screen(view, c);
    if (c.screenFixed) {
      requestFocus(native ? { id: native.id, preserveSize: true } : null);
    } else if (centerAtNative) {
      setPrevious(view);
      moveCamera(nativeView(c, size));
      requestFocus(native ? { id: native.id, preserveSize: true } : null);
    } else if (switching) {
      const full = maximizedId === c.id;
      if (!full && (top.x < 0 || top.y < 0 || top.x + c.width * view.zoom > size.width ||
        top.y + c.height * view.zoom > size.height)) {
        const next = { x: c.x + (c.width - size.width / view.zoom) / 2,
          y: c.y - Math.max(0, size.height / view.zoom - c.height) / 2, zoom: view.zoom };
        if (Math.abs(next.x - view.x) > .5 || Math.abs(next.y - view.y) > .5) {
          setPrevious(view);
          moveCamera(next);
        }
      }
      requestFocus(native && (full || view.zoom === 1) ? { id: native.id, preserveSize: true } : null);
    } else if (native) {
      // Consume the projected click here. Only the next click can reach the
      // original application, once its 1:1 client is in place.
      if ((maximizedId !== c.id || fixed) && (view.zoom !== 1 || canvas.current?.dataset.zooming || top.x < 0 || top.y < 0 ||
          top.x + c.width > size.width || top.y + c.height > size.height)) {
        setPrevious(view);
        moveCamera({ x: c.x - Math.max(0, size.width - c.width) / 2,
          y: c.y - Math.max(0, size.height - c.height) / 2, zoom: 1 });
      }
      requestFocus({ id: native.id });
    } else if (!keepVisibleView || (maximizedId !== c.id &&
      ((isApplication(c) && isWindowOverview(c, view.zoom)) ||
        top.x < 0 || top.y < 0 || top.x + c.width * view.zoom > size.width ||
        top.y + rectOf(c).height * view.zoom > size.height))) {
      setPrevious(view);
      // Stop at an interactive size when navigating to a hosted application.
      // Oversized clients fit into the overview until the user enters them.
      moveCamera(bridge.syncWindows && bindingsRef.current.has(c.id)
        ? fit([rectOf(c)], size.width, size.height, 1, 0) : focusView([c], size));
    }
    select([c.id]);
    canvas.current?.focus({ preventScroll: true });
  }
  function focusCard(c: Card) {
    requestFocus(null);
    const source = bindingsRef.current.get(c.id);
    if (source) locate(c, true, source, true);
    else locate(c);
  }
  function zoomToCard(c: Card) {
    locate(c, false, bindingsRef.current.get(c.id), false, true);
  }
  // Resolve the live binding at delivery time. Repeated shell notifications
  // must set a state rather than toggle whichever card is currently selected.
  nativeAction.current = (kind, id) => {
    if (!live.current || !store.ready) return;
    const scene = store.document.scene;
    const card = scene.cards.find(c => c.kind === "window" && bindingsRef.current.get(c.id)?.id === id);
    if (!card) return;
    if (kind === "minimized" || kind === "restored") {
      setMaximized(previous => previous?.window === id ? null : previous);
      requestFocus(previous => previous?.id === id ? null : previous);
      if (kind === "minimized" && !card.collapsed)
        edit(scene.cards.map(c => c === card ? { ...card, collapsed: true } : c));
      return;
    }
    setMenu(null);
    setLayoutPreview(null);
    if (kind === "locate") {
      locate(card, true, bindingsRef.current.get(card.id), true);
      return;
    }
    if (card.collapsed) edit(scene.cards.map(c => c === card ? { ...card, collapsed: false } : c));
    setDirections(false);
    select([card.id]);
    setMaximized({ card: card.id, window: id, view: scene.view });
    requestFocus({ id });
  };
  // Raising a partially covered card changes paint order. Keep cycling in spatial order.
  const navigable = useMemo(() => heads(cards).filter(c => isApplication(c) || c.kind === "media")
    .sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id)), [cards]);
  function cycle(step: number) {
    if (!navigable.length) return;
    const index = navigable.findIndex(c => c.id === ids.at(-1));
    const offset = index < 0 && step < 0 ? 0 : index;
    const next = navigable[(offset + step + navigable.length) % navigable.length];
    focusCard(next);
  }
  function toggleDirections() {
    requestFocus(null);
    setDirections(value => !value);
    canvas.current?.focus({ preventScroll: true });
  }
  function toggleNode(card: Card) {
    if (!isApplication(card)) return;
    setMaximized(null);
    requestFocus(null);
    if (card.collapsed) {
      const source = bindingsRef.current.get(card.id);
      locate(card, true, source, true);
      return;
    }
    edit(cards.map(c => c.id === card.id ? { ...c, collapsed: true } : c));
    select([card.id]);
    canvas.current?.focus({ preventScroll: true });
  }
  function clearSelection() {
    select([]);
    canvas.current?.focus({ preventScroll: true });
  }
  function minimizeSelection() {
    if (!canMinimize) return;
    requestFocus(null);
    const targets = new Set(selection.windows);
    edit(cards.map(c => targets.has(c) ? { ...c, collapsed: true } : c));
    status.confirm(`已最小化 ${targets.size} 个窗口`, true);
    clearSelection();
  }
  function changeGroup(ungroup: boolean) {
    if (ungroup ? !selection.canUngroup : !selection.canGroup) return;
    const next = ungroup ? ungroupSelection(cards, ids) : groupSelection(cards, ids);
    if (next === cards) return;
    edit(next);
    const bundle = next.find(c => c.id === ids[0])?.bundle;
    select(bundle ? next.filter(c => c.bundle === bundle).map(c => c.id) : selection.cells.map(c => c.id));
    if (!ungroup) rememberGroup(bundle);
    canvas.current?.focus({ preventScroll: true });
  }
  function rememberTargets(context: number, targets: Map<string, { source: WindowChoice; target: LaunchTarget }>, bundle?: string) {
    if (!live.current || context !== launchContext.current || !targets.size) return;
    const scene = store.document.scene;
    const next = scene.cards.map(c => {
      const found = targets.get(c.id);
      return found && (!bundle || c.bundle === bundle) && !c.target && bindingsRef.current.get(c.id) === found.source
        ? { ...c, target: found.target } : c;
    });
    if (next.some((c, i) => c !== scene.cards[i])) store.applyScene({ ...scene, cards: next }, true);
  }
  function rememberGroup(bundle?: string) {
    if (!bundle || !bridge.windowTarget) return;
    const resolve = bridge.windowTarget;
    const context = launchContext.current;
    const pending = store.document.scene.cards.filter(c => c.bundle === bundle && !c.target && bindingsRef.current.has(c.id));
    const targets = new Map<string, { source: WindowChoice; target: LaunchTarget }>();
    const worker = async () => {
      while (live.current && context === launchContext.current && pending.length) {
        const card = pending.shift()!;
        const source = bindingsRef.current.get(card.id);
        if (!source || !store.document.scene.cards.some(c => c.id === card.id && c.bundle === bundle)) continue;
        const target = await resolve(source.id).catch(() => null);
        if (target) targets.set(card.id, { source, target });
      }
    };
    if (pending.length) void Promise.all([worker(), worker()]).then(() => rememberTargets(context, targets, bundle)).catch(report);
  }
  function tileVisibleWindows() {
    const original = store.document.scene;
    const next = arrangeVisible(original, size);
    if (next === original) {
      setNotice("可见区域内需要至少两扇可移动的窗口。");
      return;
    }
    setMaximized(null);
    requestFocus(null);
    store.applyScene(next);
    canvas.current?.focus({ preventScroll: true });
  }
  function revealAdded(added: Card[], previousCards: Card[], viewport = size) {
    const view = store.document.scene.view;
    const neighbours = heads(previousCards).filter(c => {
      if (c.kind !== "window" || !inWorld(c)) return false;
      const pos = screen(view, c);
      return pos.x < viewport.width && pos.y < viewport.height && pos.x + c.width * view.zoom > 0 && pos.y + c.height * view.zoom > 0;
    });
    const target = revealWindows(added, neighbours, view, viewport);
    if (target === view) return;
    setPrevious(view);
    moveCamera(target);
  }
  collected.current = (choice, foreground, ownerId) => {
    const links = new Map(bindingsRef.current);
    if ([...links.values()].some(link => link.id === choice.id)) return;
    const scene = store.document.scene;
    const owner = ownerId ? scene.cards.find(c => links.get(c.id)?.id === ownerId) : undefined;
    const prior = choice.instanceKey ? reconnectSlots(scene.cards, links).get(choice.instanceKey) : undefined;
    const card = prior ?? automaticWindow(scene, size, choice, owner);
    links.set(card.id, choice);
    if (!prior) store.syncWindowLifetime([card], []);
    publishBindings(links);
    if (!foreground || blocked || working || canvas.current?.matches('[data-gesture],[data-navigating]')) return;
    const oversized = card.width > size.width || card.height > size.height;
    locate(card, true, choice, oversized);
  };
  dropped.current = choice => {
    if (busy.current || !store.ready) {
      if (![...bindingsRef.current.values()].some(link => link.id === choice.id)) void bridge.releaseWindow(choice.id).catch(report);
      return;
    }
    setDirections(false);
    void pick(center(), false, undefined, true, choice);
  };
  async function pick(at: Point, receive = false, replace?: string, autoPlace = false, droppedChoice?: WindowChoice) {
    const batchPicker = !replace && !receive && !droppedChoice;
    await guarded(async () => {
      setNotice("");
      const slots = () => store.document.scene.cards.filter(c => c.kind === "window" && c.id !== replace && !bindingsRef.current.has(c.id));
      const layoutKeys = replace ? [] : slots().flatMap(c => c.instanceKey ? [c.instanceKey] : []);
      const context = launchContext.current, intent = interaction.current;
      const picked = droppedChoice ? [droppedChoice] :
        receive ? [await bridge.receiveWindow()].filter((v): v is WindowChoice => !!v) : await bridge.pickWindows(layoutKeys);
      if (!live.current) return;
      if (!picked.length) return;
      if (context !== launchContext.current) {
        const retained = new Set([...bindingsRef.current.values()].map(b => b.id));
        for (const win of picked) if (!retained.has(win.id)) await bridge.releaseWindow(win.id);
        return;
      }
      let next = [...store.document.scene.cards];
      const viewport = canvasSize();
      const newCards: Card[] = [];
      const links = new Map(bindingsRef.current),
        chosen: string[] = [],
        duplicates: string[] = [];
      const bound = new Map([...links].map(([id, win]) => [win.id, id]));
      const positions = new Map(next.map((c, i) => [c.id, i]));
      const reconnect = savedWindowMatches(picked.filter((win, i) => !bound.has(win.id) && !(replace && i === 0)), slots());
      for (const [index, choice] of picked.entries()) {
        const existing = bound.get(choice.id);
        if (existing) {
          if (positions.has(existing) || chosen.includes(existing)) {
            chosen.push(existing);
            duplicates.push(existing);
            if (replace && replace !== existing) setNotice("这扇窗口已在画布中，已定位到原卡片。");
          }
          continue;
        }
        const prior = index === 0 && replace ? next.find((c) => c.id === replace) : reconnect.get(choice.id);
        const sourceTitle = labelOf(choice.title, choice.app);
        const c = prior
          ? { ...prior, name: (prior.sourceTitle ? prior.name !== prior.sourceTitle : reconnect.has(choice.id)) ? prior.name : sourceTitle,
              sourceTitle, instanceKey: choice.instanceKey, app: choice.app, autoReconnect: undefined,
              target: choice.target ?? (prior.app === choice.app ? prior.target : undefined) }
          : {
              ...makeCard("window", choice.title, at),
              ...initialWindowSize(viewport, choice.contentSize, true, choice.caption?.inset),
              app: choice.app, target: choice.target, instanceKey: choice.instanceKey, sourceTitle
            };
        if (prior) {
          const old = links.get(prior.id);
          if (old) await bridge.releaseWindow(old.id);
          next[positions.get(prior.id)!] = c;
        } else newCards.push(c);
        bound.set(choice.id, c.id);
        links.set(c.id, choice);
        chosen.push(c.id);
      }
      const placed = placeWindows(newCards, next, viewport, autoPlace ? center(viewport) : at, autoPlace, true);
      const previousCards = next;
      next = [...previousCards, ...placed];
      const keepView = batchPicker && intent !== interaction.current;
      const selectedIds = new Set(chosen);
      const batch = !keepView && chosen.length > 1 && placed.length
        ? heads(next.filter(c => selectedIds.has(c.id) && inWorld(c))) : [];
      const overview = batch.length ? overviewView(batch, viewport, 1, reservedCorner) : undefined;
      // The external store publishes synchronously. Give bindings and selection
      // the same priority so Chromium never builds a batch of unbound cards.
      flushSync(() => {
        if (duplicates.length !== picked.length) edit(next);
        publishBindings(links);
        if (keepView) return;
        select(chosen);
        if (overview) {
          setPrevious(store.document.scene.view);
          if (placed.length > 8) store.view(overview);
        }
      });
      const pending = picked.filter(win => win.targetPending);
      if (pending.length && bridge.collectedTargets) {
        void bridge.collectedTargets(pending.map(win => win.id)).then(resolved => {
          const targets = new Map<string, { source: WindowChoice; target: LaunchTarget }>();
          for (const { id, target } of resolved) {
            const card = bound.get(id);
            if (!card) continue;
            const source = links.get(card);
            if (source?.targetPending) targets.set(card, { source, target });
          }
          rememberTargets(context, targets);
        }).catch(() => {});
      }
      // Do not take the camera or selection from a user already navigating.
      if (keepView) {
        if (placed.length) status.confirm(`已收纳 ${placed.length} 扇窗口`);
        return;
      }
      if (overview) {
        if (placed.length <= 8) moveCamera(overview);
      } else if (chosen.length === 1 && (duplicates.includes(chosen[0]) || reconnect.size > 0)) {
        const c = next.find((c) => c.id === chosen[0]);
        if (c) locate(c, reconnect.size > 0);
      } else if (placed.length === 1 && (droppedChoice || receive)) {
        setPrevious(store.document.scene.view);
        moveCamera(fit(placed, viewport.width, viewport.height, 1, 5));
      } else if (placed.length) revealAdded(placed, previousCards, viewport);
      if (reconnect.size) setNotice(`已在原布局中收纳 ${reconnect.size} 扇窗口。`);
    }, batchPicker);
  }
  function leaveWindow(restoreFocus = false) {
    if (parking.current) return parking.current;
    parking.current = bridge
      .returnToCanvas()
      .then(() => {
        if (live.current) finishWorking("", restoreFocus);
      })
      .finally(() => {
        parking.current = null;
      });
    return parking.current;
  }
  function onCanvas(fn: () => void) {
    if (workingRef.current || parking.current)
      void leaveWindow()
        .then(() => {
          if (live.current) fn();
        })
        .catch(report);
    else fn();
  }
  function currentPair() {
    const viewport = canvas.current?.getBoundingClientRect();
    if (!bridge.enterPair || !viewport) return null;
    const display = window.screen as Screen & { availLeft?: number; availTop?: number };
    const work = {
      x: (display.availLeft ?? 0) - window.screenX,
      y: (display.availTop ?? 0) - window.screenY,
      width: display.availWidth,
      height: display.availHeight
    };
    return pairFrames(store.document.scene.cards, ids, bindingsRef.current, store.document.scene.view, viewport, work);
  }
  function enterPair() {
    return guarded(async () => {
      const pair = currentPair();
      if (!pair || !bridge.enterPair) throw new Error("请将两扇资源管理器窗口完整平铺在同一显示器上。");
      const generation = nativeGeneration.current;
      const result = await bridge.enterPair(pair);
      if (!live.current || generation !== nativeGeneration.current) return;
      workingIds.current = ids;
      workingRef.current = ids[0];
      setWorking(ids[0]);
      setNotice(result === "已进入并排工作" ? "" : result);
    });
  }
  async function enter(c: Card) {
    const choice = bindingsRef.current.get(c.id);
    if (!choice) {
      if (c.target) await launch(c.target, c.id);
      else await pick(c, false, c.id);
      return;
    }
    if (bridge.syncWindows) {
      locate(c, true, choice);
      return;
    }
    await guarded(async () => {
      if (workingRef.current) await leaveWindow();
      const el = canvas.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width < 220 || rect.height < 180) throw new Error("请放大 Mangoo 窗口后再进入原窗。");
      const v = store.document.scene.view,
        pos = screen(v, c);
      let target = windowFrame(c, v, rect);
      // A larger temporary viewport gives the native application room while preserving the saved layout.
      if (
        pos.x < 0 ||
        pos.y < 0 ||
        pos.x + c.width * v.zoom > rect.width ||
        pos.y + c.height * v.zoom > rect.height ||
        target.width < 200 ||
        target.height < 136
      ) {
        target = focusFrame(rect);
      }
      select([c.id]);
      const generation = nativeGeneration.current;
      let result: string;
      try {
        result = await bridge.enterWindow(choice.id, target);
      } catch (error) {
        if (!String(error).includes("application-size-unavailable") || !live.current || generation !== nativeGeneration.current)
          throw error;
        result = await bridge.enterWindow(choice.id, focusFrame(rect));
      }
      if (!live.current || generation !== nativeGeneration.current) return;
      workingIds.current = [c.id];
      workingRef.current = c.id;
      setWorking(c.id);
      setNotice(result === "已进入窗口" ? "" : result);
    });
  }
  async function launch(source: LaunchTarget | { copy: WindowChoice }, cardId?: string, at?: Point, newWindow = false, batch = false) {
    const copy = "copy" in source ? source.copy : undefined;
    const target = "copy" in source ? undefined : source;
    const key = "copy" in source ? "copy:" + source.copy.id : launchKey(source.id, cardId);
    const label = "copy" in source ? source.copy.app : source.label;
    if (!live.current || !store.ready || pendingLaunch.current.has(key)) return;
    if (target && !cardId && !newWindow && bridge.syncWindows) {
      const existing = store.document.scene.cards.find(c => c.kind === "window" && c.target?.id === target.id && bindingsRef.current.has(c.id));
      if (existing) {
        locate(existing, true, bindingsRef.current.get(existing.id), true);
        return;
      }
    }
    const context = launchContext.current, intent = ++interaction.current;
    const view = store.document.scene.view, origin = at ?? center();
    setNotice("");
    pendingLaunch.current.set(key, label);
    setStarting(new Map(pendingLaunch.current));
    try {
      const result = await launches.current.run(target?.id ?? key, async () => {
        await releases.current;
        if (!live.current || launchContext.current !== context) return;
        const scene = store.document.scene;
        if (cardId && (bindingsRef.current.has(cardId) || !scene.cards.some(c =>
          c.id === cardId && c.kind === "window" && c.target?.id === target?.id))) return;
        const independent = batch || newWindow || (!!cardId && (target?.kind === "folder" ||
          scene.cards.some(c => c.id !== cardId && c.kind === "window" && c.target?.id === target?.id)));
        return { choice: copy ? await bridge.duplicateWindow?.(copy.id) : await bridge.launchTarget(target!.id, independent) };
      });
      if (!result) return;
      const { choice } = result;
      if (!live.current || !bridge.syncWindows) return;
      // A pointer drag owns a draft of the scene until it commits or cancels.
      while (live.current && canvas.current?.dataset.gesture === "true")
        await new Promise(resolve => setTimeout(resolve, 32));
      if (!live.current) return;
      const currentCards = store.document.scene.cards;
      const foreground = !batch && interaction.current === intent && view === store.document.scene.view &&
        !canvas.current?.dataset.zooming && !busy.current;
      const existing = choice && [...bindingsRef.current].find(([, win]) => win.id === choice.id);
      if (copy && (!choice || choice.id === copy.id || existing ||
          (copy.instanceKey && choice.instanceKey === copy.instanceKey))) {
        if (launchContext.current === context) setNotice(`未能为 ${label} 新建独立窗口，原窗口已保留。`);
        return;
      }
      if (existing) {
        const card = currentCards.find(c => c.id === existing[0]);
        if (launchContext.current !== context) return;
        if ((cardId && cardId !== existing[0]) || newWindow) setNotice(label + " 使用了已有窗口，原窗口位置已保留。");
        else if (foreground && card) locate(card, true, choice, true);
        return;
      }
      const slot = currentCards.find(c => c.id === cardId && c.kind === "window" &&
        c.target?.id === target?.id && !bindingsRef.current.has(c.id));
      if (launchContext.current !== context || (cardId && !slot)) {
        if (choice) await bridge.releaseWindow(choice.id);
        return;
      }
      // A tray window can be absent during reconnect and surface only after
      // a tile launches it. Match its instance before allocating another card.
      if (choice?.instanceKey && !cardId && !copy) {
        const prior = reconnectSlots(currentCards, bindingsRef.current).get(choice.instanceKey);
        if (prior) {
          publishBindings(new Map(bindingsRef.current).set(prior.id, choice));
          if (foreground) {
            select([prior.id]);
            locate(prior, true, choice, true);
          }
          return;
        }
      }
      const identity = choice ? { instanceKey: choice.instanceKey, sourceTitle: labelOf(choice.title, choice.app), autoReconnect: undefined } : {};
      const viewport = canvasSize();
      const card: Card = slot ? { ...slot, ...identity, app: choice?.app ?? slot.app, target,
        name: identity.sourceTitle && slot.name === slot.sourceTitle ? identity.sourceTitle : slot.name } :
        placeWindows([{
          ...makeCard("window", choice?.title || label, origin),
          ...initialWindowSize(viewport, choice?.contentSize, true, choice?.caption?.inset),
          app: choice?.app, target: target ?? choice?.target, automatic: copy ? true : undefined, ...identity
        }], currentCards, viewport, origin, !at)[0];
      const next = slot ? currentCards.map(c => c === slot ? card : c) : [...currentCards, card];
      edit(next);
      if (choice) {
        publishBindings(new Map(bindingsRef.current).set(card.id, choice));
        if (foreground) requestFocus(null);
      }
      else setNotice("应用已启动，尚未识别到窗口。可在卡片上手动关联。");
      if (!foreground) return;
      select([card.id]);
      if (!slot) revealAdded([card], currentCards, viewport);
      if (choice && store.document.scene.view.zoom === 1) requestFocus({ id: choice.id });
    } catch (error) {
      if (live.current && launchContext.current === context) {
        if (copy) setNotice(`无法复制 ${label}。` + describeNativeFailure(error));
        else report(error);
      }
    } finally {
      pendingLaunch.current.delete(key);
      if (live.current) setStarting(new Map(pendingLaunch.current));
    }
  }
  async function closeWindow(card: Card, preserveSlot = false) {
    const source = bindingsRef.current.get(card.id);
    if (!source || !bridge.closeWindow) return;
    if (preserveSlot) closeRequests.current.delete(source.id);
    else closeRequests.current.set(source.id, performance.now() + 60000);
    try {
      await bridge.closeWindow(source.id);
    } catch (error) {
      closeRequests.current.delete(source.id);
      if (live.current && bindingsRef.current.get(card.id) === source)
        setNotice("无法关闭窗口。" + describeNativeFailure(error));
    }
  }
  function launchMissing(targets: Card[], bundle?: string) {
    const context = launchContext.current;
    const groups = new Map<string, Card[]>();
    for (const item of targets) {
      if (!item.target || item.kind !== "window" || bindingsRef.current.has(item.id)) continue;
      const group = groups.get(item.target.id);
      if (group) group.push(item);
      else groups.set(item.target.id, [item]);
    }
    // A single executable can claim only one new window in each discovery interval.
    const queue = [...groups.values()];
    const next = async () => {
      while (live.current && context === launchContext.current && queue.length) {
        for (const item of queue.shift()!) {
          if (!live.current || context !== launchContext.current) return;
          if (item.target && !bindingsRef.current.has(item.id) && store.document.scene.cards.some(c =>
            c.id === item.id && (!bundle || c.bundle === bundle) && c.target?.id === item.target?.id))
            await launch(item.target, item.id, undefined, false, !!bundle);
        }
      }
    };
    for (let i = 0; i < 3; i++) void next();
  }
  function groupMenu(card: Card) {
    return bundleActions(cards, card, {
      connected: id => bindings.has(id), starting: card => !!card.target && starting.has(launchKey(card.target.id, card.id)), edit,
      focus: selectItems,
      open: group => {
        const next = cards.map(c => c.bundle === card.bundle && isApplication(c) && c.collapsed ? { ...c, collapsed: false } : c);
        edit(next);
        selectItems(next.filter(c => c.bundle === card.bundle));
        launchMissing(group, card.bundle);
      },
      rename: () => nameDialog("组名称", card.bundleName ?? "", bundleName => {
        edit(store.document.scene.cards.map(c => c.bundle === card.bundle ? { ...c, bundleName } : c));
      }),
      close: bridge.closeWindow && card.bundle ? items => setClosingGroup({
        bundle: card.bundle!, sources: new Map(items.map(c => [c.id, bindings.get(c.id)!.id]))
      }) : undefined
    });
  }
  function activate(c: Card) {
    if (isApplication(c) && c.collapsed) toggleNode(c);
    else if (c.kind === "library") focusCard(c);
    else if (c.kind === "window") void enter(c);
    else if (c.kind === "media") locate(c);
    else if (c.kind === "folder" && c.target) void launch(c.target);
    else if (!c.pinned) edit(cards.map((item) => (item.id === c.id ? { ...item, collapsed: !item.collapsed } : item)));
  }
  function remove(targets = selection.targets) {
    if (!targets.length) return;
    if (targets.some(c => c.pinned)) {
      setNotice("先解锁固定对象，再移除所选项。");
      return;
    }
    const removed = new Set(targets.map(c => c.id));
    const commit = () => {
      if (!removed.size) return;
      edit(withoutCards(store.document.scene.cards, removed));
      select(previous => previous.filter(id => !removed.has(id)));
    };
    const original = bindingsRef.current;
    if (!targets.some(c => original.has(c.id))) return commit();
    return guarded(async () => {
      requestFocus(null);
      const failed: string[] = [];
      for (const c of targets) {
        if (!live.current) return;
        const choice = original.get(c.id);
        if (!choice || bindingsRef.current.get(c.id)?.id !== choice.id) continue;
        try {
          await bridge.releaseWindow(choice.id);
        } catch (error) {
          removed.delete(c.id);
          failed.push(c.name + " " + describeNativeFailure(error));
        }
      }
      if (!live.current) return;
      // Commit the whole batch once, preserving any new bindings made while
      // Windows was restoring the previous applications.
      const next = new Map(bindingsRef.current);
      for (const id of removed) {
        const current = next.get(id);
        if (current && current.id !== original.get(id)?.id) removed.delete(id);
        else next.delete(id);
      }
      if (next.size !== bindingsRef.current.size) publishBindings(next);
      commit();
      if (failed.length) setNotice(failed.join("，"));
    });
  }
  function openMenu(m: Menu) {
    const display = () => {
      requestFocus(null);
      menuOpener.current = m.trigger ?? canvas.current;
      setLayoutPreview(null);
      setMenu(m);
    };
    onCanvas(display);
  }
  const fromButton = (type: Menu["type"], el: HTMLElement, filter?: Menu["filter"]) => {
    if (menu?.trigger === el && menu.type === type) {
      closeMenu();
      return;
    }
    const r = el.getBoundingClientRect(),
      p = center();
    openMenu({ type, titlebar: true, trigger: el, filter, point: { x: r.x, y: r.bottom }, world: { x: p.x - 180, y: p.y - 106 } });
  };
  function collectWindows() {
    requestFocus(null);
    setDirections(false);
    const at = center();
    onCanvas(() => void pick({ x: at.x - 180, y: at.y - 106 }, false, undefined, true));
  }
  function addMedia(items: MediaItem[], at: Point) {
    if (!live.current || !store.ready) return;
    if (!items.length) { setNotice("请拖入可用的图片或视频。"); return; }
    requestFocus(null);
    setDirections(false);
    setMaximized(null);
    const { view, cards } = store.document.scene;
    const added = createMediaCards(items, { x: 0, y: 0 }, size);
    const bounds = box(added);
    const x = Math.max(view.x, Math.min(at.x - bounds.width / 2, view.x + size.width / view.zoom - bounds.width));
    const y = Math.max(view.y, Math.min(at.y - bounds.height / 2, view.y + size.height / view.zoom - bounds.height));
    edit([...cards, ...added.map(c => ({ ...c, x: c.x + x, y: c.y + y }))]);
    select(added.map(c => c.id));
    canvas.current?.focus({ preventScroll: true });
  }

  function findObject(minimizedFrom?: HTMLButtonElement) {
    const trigger = minimizedFrom ?? titlebarTarget?.querySelector<HTMLElement>('button[aria-keyshortcuts="Control+F"]') ?? canvas.current;
    if (trigger) fromButton("locate", trigger, minimizedFrom ? "minimized" : "all");
  }
  function closeMenu() {
    setMenu(null);
    setLayoutPreview(null);
    if (!menu?.trigger || menu.trigger === canvas.current) {
      requestAnimationFrame(() => {
        if (live.current && document.activeElement === document.body && document.hasFocus() &&
            !document.querySelector('[data-overlay-layer-kind]:not([data-overlay-state="closing"])'))
          canvas.current?.focus({ preventScroll: true });
      });
    }
  }
  function closeAppearance() {
    const trigger = menuOpener.current;
    const ownedFocus = document.getElementById("infd-appearance")?.contains(document.activeElement);
    setAppearance(null);
    // Canvas controls become enabled on the next commit. Only restore focus
    // if dismissing the editor left it on the document itself.
    if (ownedFocus && trigger) requestAnimationFrame(() => {
      if (live.current && !document.hidden && document.activeElement === document.body && trigger.isConnected)
        trigger.focus({ preventScroll: true });
    });
  }
  const nameDialog = (title: string, name: string, save: (v: string) => void) => setDialog({ title, name, save });
  function renameCard(c: Card) {
    menuOpener.current = canvas.current;
    nameDialog("对象名称", c.name, name => edit(store.document.scene.cards.map(card => card.id === c.id ? { ...card, name } : card)));
  }
  function patchTile(id: string, tileId: string, patch: Partial<Tile>) {
    edit(
      store.document.scene.cards.map((c) =>
        c.id !== id ? c : { ...c, tiles: c.tiles?.map((t) => (t.id === tileId ? { ...t, ...patch } : t)) }
      )
    );
  }
  function insertWidget(card: Card, autoPlace = false) {
    const previous = store.document.scene.cards;
    const placed = autoPlace ? placeWindows([card], previous, size, center(), true)[0] : card;
    edit([...previous, placed]);
    select([placed.id]);
    if (autoPlace) revealAdded([placed], previous);
  }
  function addTile(tile: Tile, at: Point, id?: string) {
    const latest = store.document.scene.cards;
    const dest = id ? latest.find(c => c.kind === "launcher" && c.id === id)
      : latest.find(c => c.kind === "launcher" && !c.pinned) ?? latest.find(c => c.kind === "launcher");
    if (dest?.pinned) {
      setNotice("先解锁启动区，再编辑磁贴。");
      return;
    }
    if (!dest) {
      insertWidget({ ...makeCard("launcher", availableLauncherName(latest), at), tiles: [tile] }, true);
      return;
    }
    const tiles = dest.tiles ?? [];
    const existing = tile.cardId && tiles.find(t => t.cardId === tile.cardId);
    const updated = { ...dest, collapsed: false, tiles: existing ? tiles : [...tiles, tile] };
    if (!existing || dest.collapsed) edit(latest.map(c => c === dest ? updated : c));
    const linked = tile.cardId && latest.find(card => card.id === tile.cardId);
    if (linked) {
      // A nearby launcher and its source should remain reachable after pinning.
      const pair = fit([rectOf(updated), rectOf(linked)], size.width, size.height);
      if (pair.zoom >= Math.min(0.6, store.document.scene.view.zoom)) fitCards([updated, linked]);
    } else locate(updated, true);
    const key = existing ? existing.id : tile.id;
    requestAnimationFrame(() => {
      canvas.current?.querySelector<HTMLElement>('[data-tile="' + CSS.escape(key) + '"]')
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }
  function addTarget(kind: TargetKind, widget: boolean, at: Point, launcher?: string, replace?: string, autoPlace = false) {
    return guarded(async () => {
      const target = await bridge.pickTarget(kind);
      if (!target || !live.current) return;
      if (widget) {
        const c = { ...makeCard("folder", target.label, at), target };
        if (replace) {
          edit(store.document.scene.cards.map((item) => (item.id === replace ? { ...item, target, name: c.name } : item)));
          select([replace]);
        } else insertWidget(c, autoPlace);
      } else addTile({ id: uid(), name: target.label, color: null, icon: null, target }, at, launcher);
    });
  }
  function pinToLauncher(c: Card, launcherId?: string) {
    addTile({ id: uid(), name: c.name, color: null, icon: null, target: c.target, cardId: c.id }, c, launcherId);
  }
  async function restore(id: string) {
    if (store.document.active === id && !store.snapshotDirty) return;
    await guarded(async () => {
      if (workingRef.current) await leaveWindow();
      if (!live.current || !await store.openSnapshot(id) || !live.current) return;
      launchContext.current++;
      if (libraryWindow) store.applyScene(withLibrary(store.document.scene, size), true);
      reconcileBindings(store.document.scene.cards, true);
      select([]);
      setPrevious(null);
      setNotice("");
      await releases.current;
      if (live.current) await reconnect();
    });
  }
  function openTile(c: Card, t: Tile) {
    const linked = cards.find((card) => card.id === t.cardId);
    if (linked) {
      const binding = bindingsRef.current.get(linked.id);
      if (binding && bridge.syncWindows) return locate(linked, true, binding, true);
      locate(linked, true);
      if (linked.kind === "window" && !binding) void enter(linked);
      else if (linked.kind === "folder" && linked.target) void launch(linked.target);
    }
    else if (t.target) void launch(t.target);
    else setNotice("请从磁贴菜单重新选择启动目标。");
  }
  function collectMissing() {
    if (!restorable.length) setNotice("没有待启动的窗口。");
    else setMissing(new Set(restorable.map(c => c.id)));
  }
  function saveAs() {
    setDialog({
      title: store.activeSnapshot ? "布局另存为" : "保存布局", name: "",
      validate: value => store.snapshotNameError(value),
      save: value => { store.saveAs(value); confirmSaved(); }
    });
  }
  function confirmSaved() {
    const layout = store.activeSnapshot;
    void store.flush().then(() => {
      if (live.current && layout && store.activeSnapshot === layout && !store.snapshotDirty && !store.error)
        status.confirm(`已保存布局「${layout.name}」`);
    }).catch(report);
  }
  function updateLayout() {
    store.updateSnapshot();
    confirmSaved();
  }
  function fitCards(items: Card[]) {
    const visible = heads(items.filter(inWorld));
    if (!visible.length) return;
    requestFocus(null);
    setMaximized(null);
    setPrevious(store.document.scene.view);
    moveCamera(overviewView(visible, size, visible.length === 1 && visible[0].kind === "media" ? 2.5 : 1, reservedCorner));
  }
  function selectItems(items: Card[]) {
    setDirections(false);
    select(items.map(c => c.id));
    fitCards(items);
    canvas.current?.focus({ preventScroll: true });
  }
  function fitSelection() {
    if (restoring && current) return toggleNode(current);
    const items = selection.cells.filter(inWorld);
    if (!items.length) return;
    requestFocus(null);
    setMaximized(null);
    setPrevious(store.document.scene.view);
    moveCamera(focusView(items, size, reservedCorner));
  }
  function arrangeMenu() {
    return arrangementActions({
      cards, ids, edit, selectItems, collectWindows, selection,
      group: changeGroup, minimize: canMinimize ? minimizeSelection : undefined, clear: clearSelection,
      tileVisible: !maximizedId && canArrangeVisible(scene, size) ? tileVisibleWindows : undefined,
      history, canUndo: store.canUndo, canRedo: store.canRedo
    });
  }
  function addTiles(m: Menu): DesktopAction[] {
    const destination = m.id ?? (ids.length === 1 && current?.kind === "launcher" ? current.id : undefined);
    return ([
      ["application", "应用磁贴…", icons.Box],
      ["shortcut", "快捷方式磁贴…", icons.ExternalLink],
      ["folder", "目录磁贴…", icons.Folder]
    ] as const).map(([kind, label, icon]) => ({
      label, icon, run: () => addTarget(kind, false, m.world, destination)
    }));
  }
  function addActions(m: Menu): DesktopAction[][] {
    if (m.id) return [addTiles(m)];
    const windows: DesktopAction[] = [];
    if (!m.titlebar) windows.push({
      label: "收纳窗口…", icon: icons.Inbox, shortcut: "Ctrl+O", run: () => pick(m.world)
    });
    if (bridge.syncWindows) windows.push({
      label: "启动应用到画布…", icon: icons.Play, run: () => guarded(async () => {
        const target = await bridge.pickTarget("application");
        if (live.current && target) void launch(target, undefined, m.titlebar ? undefined : m.world, true);
      })
    });
    windows.push({ label: "开启拖入区…", icon: icons.FolderInput, run: () => pick(m.world, true, undefined, m.titlebar) });
    return [windows, [
      { label: "项目目录部件…", icon: icons.FolderOpen, run: () => addTarget("folder", true, m.world, undefined, undefined, m.titlebar) },
      { label: "新增启动区", icon: icons.LayoutGrid, run: () => {
        const name = availableLauncherName(cards);
        insertWidget(makeCard("launcher", name, m.world), m.titlebar);
      } }
    ], addTiles(m)];
  }
  function primaryActions(c: Card, unavailable?: boolean): DesktopAction[] {
    if (c.kind === "launcher") return [];
    if (c.kind === "media") return [
      { label: "聚焦媒体", icon: icons.LocateFixed, shortcut: "Enter", run: () => locate(c) }
    ];
    if (c.kind === "folder") return [
      { label: "打开此目录", icon: icons.FolderOpen, run: () => launch(c.target!) },
      { label: "重新选择目录…", icon: icons.Folder, run: () => addTarget("folder", true, c, undefined, c.id) }
    ];
    const nodeAction = { label: c.collapsed ? "还原窗口" : canMinimize ? "仅最小化此窗口" : "最小化窗口",
      icon: c.collapsed ? icons.ExternalLink : icons.Minus, shortcut: canMinimize ? undefined : "M", run: () => toggleNode(c) };
    const present = bindings.get(c.id);
    const actions: DesktopAction[] = [];
    if (!c.collapsed && c.kind === "window" && !unavailable) actions.push({
      label: present ? "进入窗口" : c.target ? "启动并关联窗口" : "选择已开的窗口…",
      icon: icons.ExternalLink, shortcut: ids.length === 1 ? present && bridge.syncWindows ? "Win+左键" : "Enter" : undefined,
      run: () => enter(c)
    });
    if (!c.collapsed && ((present && bridge.syncWindows && !unavailable) || c.kind === "library")) actions.push({
      label: maximizedId === c.id ? "还原窗口大小" : "最大化窗口",
      icon: maximizedId === c.id ? icons.Minimize2 : icons.Maximize2,
      run: () => toggleWindowSize(c)
    });
    actions.push(nodeAction);
    actions.push({ label: c.screenFixed ? "取消屏幕固定" : "固定在屏幕上", icon: c.screenFixed ? icons.PinOff : icons.Pin,
      disabled: groupLocked(cards, c),
      run: () => {
        setMaximized(null);
        const { cards, view } = store.document.scene;
        edit(toggleScreenFixed(cards, c, view, size));
        select([c.id]);
      }
    });
    if (c.kind === "library") return actions;
    if (present && bridge.duplicateWindow) actions.push({
      label: "复制窗口", icon: icons.Copy, disabled: starting.has("copy:" + present.id),
      run: () => launch({ copy: present })
    });
    if (!c.collapsed && (present || c.target)) actions.push({
      actionId: "configure", label: present ? "重新关联…" : "选择已开的窗口…", icon: icons.Link, run: () => pick(c, false, c.id)
    });
    if (c.collapsed) return actions;
    actions.push({ actionId: "configure", label: "设置启动应用…", icon: icons.Play, run: () => guarded(async () => {
      const target = await bridge.pickTarget("application");
      if (target && live.current) edit(store.document.scene.cards.map(item => item.id === c.id ? { ...item, target } : item));
    }) });
    return actions;
  }
  function getSections(m: Menu): DesktopAction[][] {
    switch (m.type) {
      case "add": return addActions(m);
      case "arrange": return arrangeMenu();
      case "bundle": return current?.bundle ? groupMenu(current) : [];
      case "layouts": return layoutActions(store, {
        save: saveAs, update: updateLayout, shortcuts: () => setShortcuts(true), restore, collectMissing, remove: setDeleteLayout,
        missingCount: restorable.length,
        rename: snapshot => setDialog({
          title: "重命名布局", name: snapshot.name,
          validate: value => store.snapshotNameError(value, snapshot.id),
          save: value => store.renameSnapshot(snapshot.id, value)
        })
      });
      case "locate": return objectResults(cards, bindings, (card, tile) => {
        const target = tile && card.collapsed ? { ...card, collapsed: false } : card;
        if (target !== card) edit(cards.map(c => c === card ? target : c));
        const bound = bindings.get(card.id);
        if (bound && bridge.syncWindows) return locate(target, true, bound, true);
        locate(target);
        if (tile) requestAnimationFrame(() => {
          canvas.current?.querySelector<HTMLElement>('[data-tile="' + CSS.escape(tile.id) + '"]')
            ?.scrollIntoView({ block: "nearest", inline: "nearest" });
        });
      }, selectItems);
      case "card": {
        if (!current) return [];
        const connected = selection.targets.filter(c => bindings.has(c.id));
        return cardActions(cards, selection, current, {
          primary: primaryActions(current, m.unavailable), arrange: arrangeMenu(), tiles: addTiles(m),
          close: bindings.has(current.id) && bridge.closeWindow ? () => closeWindow(current) : undefined,
          pinTile: id => pinToLauncher(current, id), edit, remove, rename: () => renameCard(current),
          group: current.bundle ? groupMenu(current) : [],
          join: bundle => {
            const next = joinGroup(cards, selection.targets.map(c => c.id), bundle);
            if (next === cards) return;
            edit(next);
            rememberGroup(bundle);
            canvas.current?.focus({ preventScroll: true });
          },
          connected: connected.length
        });
      }
      case "tile": {
        if (!current || !tile) return [];
        return tileActions(cards, current, tile, {
          open: () => openTile(current, tile), edit,
          rename: () => nameDialog("磁贴名称", tile.name, name => patchTile(current.id, tile.id, { name })),
          appearance: () => {
            overlays.dismissTop();
            menuOpener.current = canvas.current?.querySelector<HTMLElement>('[data-tile="' + CSS.escape(tile.id) + '"]') ?? canvas.current;
            setAppearance(m);
          },
          retarget: () => guarded(async () => {
            const target = await bridge.pickTarget(tile.target?.kind ?? "application");
            if (target && live.current) patchTile(current.id, tile.id, { target, cardId: undefined });
          })
        });
      }
    }
  }
  function toggleMap() {
    setMaximized(null);
    store.preference("mapOpen", !!maximizedId || !mapOpen);
    canvas.current?.focus({ preventScroll: true });
  }
  function workspaceKey(e: KeyboardEvent<HTMLElement>) {
    if (!store.ready || blocked || working ||
        e.nativeEvent.isComposing || e.defaultPrevented) return;
    const control = e.ctrlKey || e.metaKey;
    if (!e.altKey && !maximizedId && (control || e.shiftKey) && (e.code === "KeyG" || e.key.toLowerCase() === "g") &&
        !(e.target as Element).closest("input,textarea,select,[contenteditable],.infd-library-body,[data-media-control]")) {
      e.preventDefault();
      if (!e.repeat) changeGroup(control && e.shiftKey);
      return;
    }
    if (!control && e.shiftKey && !e.altKey && e.key.toLowerCase() === "m" &&
        (e.target === canvas.current || (e.target as Element).closest(".infd-minimap"))) {
      e.preventDefault();
      if (!e.repeat) toggleMap();
      return;
    }
    if (e.target !== canvas.current) return;
    if (e.altKey) {
      if (control || e.shiftKey) return;
      if (e.key.toLowerCase() === "a" && !maximizedId) tileVisibleWindows();
      else if (e.key.startsWith("Arrow")) {
        const target = directionalTarget(scene, size, ids.at(-1), e.key);
        if (target) focusCard(target);
      } else return;
    } else if (!control && current && !e.repeat && e.key.toLowerCase() === "m") {
      if (canMinimize) minimizeSelection();
      else toggleNode(current);
    } else if (control && e.key.toLowerCase() === "s") {
      menuOpener.current = canvas.current;
      if (e.shiftKey || !store.activeSnapshot) saveAs();
      else updateLayout();
    } else if (!control && (e.key === "?" || e.key === "？" || (e.shiftKey && e.code === "Slash"))) {
      menuOpener.current = canvas.current;
      setShortcuts(true);
    } else if (!control && e.key === "Escape" && directions) toggleDirections();
    else if (!control && e.key === "Escape" && multi) clearSelection();
    else if (!control && e.key === "Escape" && fullscreen) toggleFullscreen?.();
    else if (!control && !e.shiftKey && e.key === "1") fitCards(cards);
    else if (!control && !e.shiftKey && e.key === "2") fitSelection();
    else if (!control && !e.shiftKey && e.key === "0") zoom("reset");
    else if (!control && e.key === "Backspace") previousView();
    else if (!control && !maximizedId && e.key.toLowerCase() === "h") toggleDirections();
    else if (!control && (e.key === "[" || e.key === "]")) cycle(e.key === "[" ? -1 : 1);
    else if (!control && !maximizedId && ["+", "=", "-"].includes(e.key)) zoom(e.key === "-" ? 1 / 1.2 : 1.2);
    else return;
    e.preventDefault();
  }
  const zoom = (factor: number | "reset") => onCanvas(() => {
    if (zoomCanvas.current) zoomCanvas.current(factor);
    else store.view(zoomAt(scene.view, { x: size.width / 2, y: size.height / 2 }, factor === "reset" ? 1 : scene.view.zoom * factor));
  });
  return (
    <section className="infd-workspace" aria-label="无限桌面" onKeyDown={workspaceKey}>
      {titlebarTarget && <WorkspaceTitlebar
        target={titlebarTarget}
        layoutName={currentSnapshot?.name}
        modified={store.snapshotDirty}
        selection={multi ? selection.cells.length : ids.length}
        canFit={cards.some(inWorld)}
        canFocus={!!restoring || selection.cells.some(inWorld)}
        selectionTools={multi && !working ? {
          group: selection.canGroup ? () => changeGroup(false) : undefined,
          ungroup: selection.canUngroup ? () => changeGroup(true) : undefined,
          minimize: canMinimize ? minimizeSelection : undefined
        } : undefined}
        maximized={!!maximizedId}
        restoreSize={() => setMaximized(null)}
        menu={menu?.titlebar ? menu.type : undefined}
        openMenu={fromButton}
        collectWindows={collectWindows}
        autoCollect={store.document.autoCollect !== false}
        toggleAutoCollect={() => store.preference("autoCollect", store.document.autoCollect === false)}
        fullscreen={fullscreen}
        toggleFullscreen={toggleFullscreen}
        directions={directions}
        toggleDirections={toggleDirections}
        cycle={cycle}
        canCycle={navigable.length > 1}
        ready={store.ready}
        busy={nativeBusy}
        collecting={collecting}
        working={!!working}
        canPair={!bridge.syncWindows && !working && !!currentPair()}
        returnToCanvas={() => void leaveWindow(true).catch(report)}
        enterPair={() => void enterPair()}
        scale={scene.view.zoom}
        showScale={showScale}
        zoom={zoom}
        previousView={trail.length ? previousView : undefined}
        fitAll={() => onCanvas(() => fitCards(cards))}
        fitSelection={() => onCanvas(fitSelection)}
        mapOpen={mapOpen && !maximizedId}
        toggleMap={toggleMap}
      />}
      <Canvas
        captionInput={captionInput}
        zoomCanvas={zoomCanvas}
        showScale={showScale}
        flyTo={flyTo}
        libraryWindow={libraryWindow}
        toggleNode={toggleNode}
        maximizedId={maximizedId}
        toggleWindowSize={toggleWindowSize}
        rename={renameCard}
        collectWindows={collectWindows}
        addMedia={addMedia}
        focusCard={focusCard}
        zoomToCard={zoomToCard}
        focusGroup={selectItems}
        menuOpen={!!menu}
        directions={directions}
        findObject={findObject}
        focusRequest={focusRequest}
        showDots={store.document.showDots !== false}
        scene={layoutPreview ? { ...scene, cards: layoutPreview } : scene}
        selected={ids}
        bindings={bindings}
        starting={starting}
        bridge={bridge}
        working={working}
        size={size}
        mapOpen={mapOpen}
        mapCorner={mapCorner}
        moveMap={corner => store.moveMap(corner)}
        toggleMap={toggleMap}
        fitAll={() => fitCards(cards)}
        mapJump={view => {
          requestFocus(null);
          setPrevious(store.document.scene.view);
          moveCamera(view);
        }}
        disabled={!store.ready || blocked}
        select={select}
          edit={next => onCanvas(() => edit(typeof next === "function" ? next(store.document.scene.cards) : next))}
        navigate={(v) => onCanvas(() => store.view(v))}
        park={() => onCanvas(() => {})}
        activate={(c) => onCanvas(() => activate(c))}
        chooseWindow={(c) => onCanvas(() => void pick(c, false, c.id))}
        openTile={(c, t) => onCanvas(() => openTile(c, t))}
        menu={openMenu}
        history={history}
        error={setNotice}
        remove={remove}
        canvasRef={canvas}
      />
      {status.text && <LiquidGlassSurface tone="elevated" className="infd-status">
        <OverlayInlineStatus tone={store.error ? "error" : "info"}>
          <span title={status.text}>{status.text}</span>
          {store.error ? <LiquidGlassButton type="button" onClick={() => void (store.ready ? store.flush() : store.load()).catch(report)}>
              重试
            </LiquidGlassButton> : <>
            {status.undoable && <QuietButton type="button" aria-label="撤销最小化" onClick={() => {
              history(false);
              canvas.current?.focus({ preventScroll: true });
            }}>撤销</QuietButton>}
            <QuietButton type="button" aria-label="关闭提示" onClick={() => {
              status.dismiss();
              canvas.current?.focus({ preventScroll: true });
            }}><icons.X size={14} /></QuietButton>
          </>}
        </OverlayInlineStatus>
      </LiquidGlassSurface>}
      {menu && <DesktopMenu menu={menu} bridge={bridge} canvas={canvas} sections={getSections(menu)}
        close={closeMenu} preview={setLayoutPreview} report={report} />}
      <NameDialog dialog={dialog} opener={menuOpener} input={input} change={setDialog} close={() => setDialog(null)} />
      <ShortcutsDialog open={shortcuts} opener={menuOpener} close={() => setShortcuts(false)}
        native={!!bridge.syncWindows} fullscreen={!!toggleFullscreen} />
      <DeleteLayoutDialog snapshot={deleteLayout} opener={menuOpener}
        remove={id => store.deleteSnapshot(id)} close={() => setDeleteLayout(null)} />
      <CloseGroupDialog items={closingItems} opener={menuOpener} close={() => setClosingGroup(null)}
        confirm={() => {
          setClosingGroup(null);
          for (const item of closingItems) {
            if (bindingsRef.current.get(item.id)?.id === closingGroup?.sources.get(item.id)) void closeWindow(item, true);
          }
        }} />
      <MissingWindowsDialog cards={missing ? restorable.filter(c => missing.has(c.id)) : null}
        searchable={!!missing && missing.size > 6} bridge={bridge} opener={menuOpener} close={() => setMissing(null)}
        launch={launchMissing} />
      {appearance && editedTile && editedLauncher && (
        <IdentityAppearanceEditor
          id="infd-appearance"
          rootId="plugin-view"
          identityLabel="磁贴"
          name={editedTile.name}
          targetKey={editedTile.id}
          icon={editedTile.icon}
          color={editedTile.color}
          open
          anchor={menuOpener.current}
          restoreFocusRef={menuOpener}
          onClose={closeAppearance}
          renderGlyph={(icon, color, size) => <TileIcon tile={{ ...editedTile, icon, color }} bridge={bridge} size={size} />}
          onApply={(icon, color) => patchTile(editedLauncher.id, editedTile.id, { icon, color })}
        />
      )}
    </section>
  );
}
