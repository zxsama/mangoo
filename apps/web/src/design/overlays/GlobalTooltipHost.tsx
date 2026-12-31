import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from "react";
import { createPortal } from "react-dom";
import { useOptionalOverlayPassiveBlur } from "./OverlayProvider";
import {
  resolveTooltipContent,
  resolveTooltipPosition,
  shouldSuppressRedundantTooltip,
  type TooltipContent,
  type TooltipPlacement,
  type TooltipPreferredPlacement
} from "./tooltipModel";

export interface GlobalTooltipHostProps {
  resolveShortcut?: (actionId: string) => string | null;
  shortcutRevision?: string;
}

interface TooltipShortcutContextValue {
  resolveShortcut?: (actionId: string) => string | null;
  shortcutRevision?: string;
}

const TooltipShortcutContext = createContext<TooltipShortcutContextValue>({});

export function TooltipShortcutProvider({
  children,
  resolveShortcut,
  shortcutRevision
}: TooltipShortcutContextValue & { children: ReactNode }) {
  const value = useMemo(
    () => ({ resolveShortcut, shortcutRevision }),
    [resolveShortcut, shortcutRevision]
  );
  return (
    <TooltipShortcutContext.Provider value={value}>
      {children}
    </TooltipShortcutContext.Provider>
  );
}

type TooltipPhase = "closed" | "opening" | "open" | "closing";

interface ActiveTooltipState {
  target: HTMLElement;
  content: TooltipContent;
  preferredPlacement: TooltipPreferredPlacement;
  phase: TooltipPhase;
}

interface TooltipCoords {
  left: number;
  top: number;
  placement: TooltipPlacement;
  measured: boolean;
}

const STASHED_TITLE_ATTR = "data-mangoo-stashed-title";
const HOVER_COLD_DELAY_MS = 650;
const HOVER_WARM_DELAY_MS = 220;
const HOVER_WARM_WINDOW_MS = 380;
const POINTER_REST_MOVE_THRESHOLD_PX = 4;
const FOCUS_DELAY_MS = 140;
const ENTER_DURATION_MS = 180;
const EXIT_DURATION_MS = 130;

const EXCLUDED_TAG_NAMES = new Set([
  "HTML",
  "BODY",
  "HEAD",
  "TITLE",
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "META",
  "LINK",
  "IFRAME",
  "OPTION",
  "OPTGROUP"
]);

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "image",
  "radio",
  "range",
  "reset",
  "submit"
]);

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function isTextEditableElement(element: HTMLElement): boolean {
  if (element.isContentEditable) return true;
  if (element.tagName === "TEXTAREA") return true;
  if (element.tagName === "INPUT") {
    const inputType = (element.getAttribute("type") ?? "text").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }
  return false;
}

function parsePreferredPlacement(element: HTMLElement): TooltipPreferredPlacement {
  const raw = element.getAttribute("data-tooltip-placement");
  if (raw === "top" || raw === "bottom" || raw === "left" || raw === "right") {
    return raw;
  }
  return "auto";
}

function isElementVisible(element: HTMLElement): boolean {
  if (!element.isConnected) return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 || rect.height > 0;
}

function isElementTextOverflowing(element: HTMLElement): boolean {
  return (
    element.scrollWidth > element.clientWidth + 1 ||
    element.scrollHeight > element.clientHeight + 1
  );
}

type ElementTooltipLookup =
  | { kind: "show"; content: TooltipContent }
  | { kind: "suppressed" }
  | null;

function readElementTooltipLookup(
  element: HTMLElement,
  resolveShortcut?: (actionId: string) => string | null
): ElementTooltipLookup {
  if (
    EXCLUDED_TAG_NAMES.has(element.tagName) ||
    element.getAttribute("data-tooltip") === "off" ||
    element.getAttribute("data-native-tooltip") === "true"
  ) {
    return null;
  }

  const tooltipAttr = element.getAttribute("data-tooltip");
  const titleAttr =
    element.getAttribute("title") ?? element.getAttribute(STASHED_TITLE_ATTR);
  if (!tooltipAttr && !titleAttr) return null;

  const content = resolveTooltipContent({
    tooltipAttr,
    titleAttr,
    shortcutActionAttr: element.getAttribute("data-shortcut-action"),
    shortcutAttr: element.getAttribute("data-shortcut"),
    resolveShortcut
  });
  if (!content) return null;

  const overflowOnly = element.getAttribute("data-tooltip-when") === "overflow";
  if (
    shouldSuppressRedundantTooltip({
      content,
      hasExplicitTooltip: Boolean(tooltipAttr),
      visibleText: element.textContent ?? "",
      isOverflowing: isElementTextOverflowing(element),
      overflowOnly
    })
  ) {
    return { kind: "suppressed" };
  }

  return { kind: "show", content };
}

function readElementTooltipContent(
  element: HTMLElement,
  resolveShortcut?: (actionId: string) => string | null
): TooltipContent | null {
  const lookup = readElementTooltipLookup(element, resolveShortcut);
  return lookup?.kind === "show" ? lookup.content : null;
}

type TooltipTargetMatch =
  | { kind: "show"; element: HTMLElement; content: TooltipContent }
  | { kind: "suppressed"; element: HTMLElement }
  | null;

function findTooltipTarget(
  start: EventTarget | null,
  resolveShortcut?: (actionId: string) => string | null
): TooltipTargetMatch {
  if (!(start instanceof Node)) return null;
  let current: Element | null =
    start instanceof Element ? start : start.parentElement;
  let suppressedElement: HTMLElement | null = null;

  while (current) {
    if (current instanceof HTMLElement) {
      const lookup = readElementTooltipLookup(current, resolveShortcut);
      if (lookup?.kind === "show") {
        return { kind: "show", element: current, content: lookup.content };
      }
      if (lookup?.kind === "suppressed" && !suppressedElement) {
        suppressedElement = current;
      }
    }
    current = current.parentElement;
  }

  return suppressedElement ? { kind: "suppressed", element: suppressedElement } : null;
}

export function GlobalTooltipHost({
  resolveShortcut: resolveShortcutProp,
  shortcutRevision: shortcutRevisionProp
}: GlobalTooltipHostProps = {}) {
  const shortcutContext = useContext(TooltipShortcutContext);
  const resolveShortcut = resolveShortcutProp ?? shortcutContext.resolveShortcut;
  const shortcutRevision = shortcutRevisionProp ?? shortcutContext.shortcutRevision;
  const passiveBlur = useOptionalOverlayPassiveBlur();

  const [active, setActive] = useState<ActiveTooltipState | null>(null);
  const [coords, setCoords] = useState<TooltipCoords>({
    left: -9999,
    top: -9999,
    placement: "top",
    measured: false
  });

  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const resolveShortcutRef = useRef(resolveShortcut);
  resolveShortcutRef.current = resolveShortcut;

  const activeTargetRef = useRef<HTMLElement | null>(null);
  const activeModeRef = useRef<"hover" | "focus" | null>(null);
  const pendingTargetRef = useRef<HTMLElement | null>(null);
  const pendingDelayRef = useRef<number>(HOVER_COLD_DELAY_MS);
  const pointerAnchorRef = useRef<{ x: number; y: number } | null>(null);
  const showTimerRef = useRef<number | null>(null);
  const phaseTimerRef = useRef<number | null>(null);
  const lastVisibleAtRef = useRef(0);
  const inputModalityRef = useRef<"pointer" | "keyboard">("pointer");
  const stashedTitlesRef = useRef<Map<HTMLElement, string>>(new Map());
  const observerRef = useRef<MutationObserver | null>(null);

  const clearShowTimer = useCallback(() => {
    if (showTimerRef.current !== null) {
      window.clearTimeout(showTimerRef.current);
      showTimerRef.current = null;
    }
  }, []);

  const clearPhaseTimer = useCallback(() => {
    if (phaseTimerRef.current !== null) {
      window.clearTimeout(phaseTimerRef.current);
      phaseTimerRef.current = null;
    }
  }, []);

  const disconnectObserver = useCallback(() => {
    observerRef.current?.disconnect();
    observerRef.current = null;
  }, []);

  const restoreStashedTitles = useCallback(() => {
    for (const [el, title] of stashedTitlesRef.current.entries()) {
      el.removeAttribute(STASHED_TITLE_ATTR);
      if (el.isConnected && el.getAttribute("title") === null) {
        el.setAttribute("title", title);
      }
    }
    stashedTitlesRef.current.clear();
  }, []);

  const stashTitleChain = useCallback(
    (target: HTMLElement) => {
      const nextChain = new Set<HTMLElement>();
      let cursor: HTMLElement | null = target;
      while (cursor && cursor !== document.body && cursor !== document.documentElement) {
        nextChain.add(cursor);
        cursor = cursor.parentElement;
      }

      // Restore elements that are no longer part of the active ancestor chain.
      for (const [el, title] of [...stashedTitlesRef.current.entries()]) {
        if (!nextChain.has(el)) {
          el.removeAttribute(STASHED_TITLE_ATTR);
          if (el.isConnected && el.getAttribute("title") === null) {
            el.setAttribute("title", title);
          }
          stashedTitlesRef.current.delete(el);
        }
      }

      // Suppress native browser tooltips on the active element and its ancestors.
      for (const el of nextChain) {
        const liveTitle = el.getAttribute("title");
        if (liveTitle !== null) {
          stashedTitlesRef.current.set(el, liveTitle);
          if (el === target) {
            el.setAttribute(STASHED_TITLE_ATTR, liveTitle);
          }
          el.removeAttribute("title");
        } else if (el === target && stashedTitlesRef.current.has(el)) {
          el.setAttribute(STASHED_TITLE_ATTR, stashedTitlesRef.current.get(el) ?? "");
        }
      }
    },
    []
  );

  const hideTooltip = useCallback(
    (immediate = false) => {
      clearShowTimer();
      clearPhaseTimer();
      disconnectObserver();
      pendingTargetRef.current = null;
      activeTargetRef.current = null;
      activeModeRef.current = null;
      restoreStashedTitles();

      setActive((current) => {
        if (!current || current.phase === "closed") return null;
        if (immediate || prefersReducedMotion()) {
          return null;
        }
        if (current.phase === "closing") return current;
        lastVisibleAtRef.current = performance.now();
        phaseTimerRef.current = window.setTimeout(() => {
          phaseTimerRef.current = null;
          setActive((latest) => (latest?.phase === "closing" ? null : latest));
        }, EXIT_DURATION_MS);
        return { ...current, phase: "closing" };
      });
    },
    [clearPhaseTimer, clearShowTimer, disconnectObserver, restoreStashedTitles]
  );

  const observeTarget = useCallback(
    (target: HTMLElement) => {
      disconnectObserver();
      if (typeof MutationObserver === "undefined") return;
      const observer = new MutationObserver(() => {
        if (activeTargetRef.current !== target) return;
        if (!isElementVisible(target)) {
          hideTooltip(true);
          return;
        }
        const liveTitle = target.getAttribute("title");
        if (liveTitle !== null) {
          stashedTitlesRef.current.set(target, liveTitle);
          target.setAttribute(STASHED_TITLE_ATTR, liveTitle);
          target.removeAttribute("title");
        }
        const nextContent = readElementTooltipContent(target, resolveShortcutRef.current);
        if (!nextContent) {
          hideTooltip(true);
          return;
        }
        const nextPreferred = parsePreferredPlacement(target);
        setActive((current) => {
          if (!current || current.target !== target || current.phase === "closing") {
            return current;
          }
          return {
            ...current,
            content: nextContent,
            preferredPlacement: nextPreferred
          };
        });
      });
      observer.observe(target, {
        attributes: true,
        attributeFilter: [
          "title",
          "data-tooltip",
          "data-shortcut",
          "data-shortcut-action",
          "data-tooltip-placement",
          "disabled",
          "aria-disabled"
        ]
      });
      observerRef.current = observer;
    },
    [disconnectObserver, hideTooltip]
  );

  const openTooltipForTarget = useCallback(
    (target: HTMLElement, mode: "hover" | "focus") => {
      if (!isElementVisible(target)) {
        hideTooltip(true);
        return;
      }
      stashTitleChain(target);
      const content = readElementTooltipContent(target, resolveShortcutRef.current);
      if (!content) {
        hideTooltip(true);
        return;
      }

      clearPhaseTimer();
      activeTargetRef.current = target;
      activeModeRef.current = mode;
      pendingTargetRef.current = null;
      lastVisibleAtRef.current = performance.now();
      observeTarget(target);

      const reduced = prefersReducedMotion();
      const preferredPlacement = parsePreferredPlacement(target);
      setActive({
        target,
        content,
        preferredPlacement,
        phase: reduced ? "open" : "opening"
      });

      if (!reduced) {
        phaseTimerRef.current = window.setTimeout(() => {
          phaseTimerRef.current = null;
          setActive((current) =>
            current && current.target === target && current.phase === "opening"
              ? { ...current, phase: "open" }
              : current
          );
        }, ENTER_DURATION_MS);
      }
    },
    [clearPhaseTimer, hideTooltip, observeTarget, stashTitleChain]
  );

  const scheduleTooltipForTarget = useCallback(
    (target: HTMLElement, mode: "hover" | "focus") => {
      if (activeTargetRef.current === target && activeModeRef.current === mode) {
        return;
      }
      if (pendingTargetRef.current === target && activeModeRef.current === mode) {
        return;
      }

      clearShowTimer();
      stashTitleChain(target);
      pendingTargetRef.current = target;
      activeModeRef.current = mode;

      const warm =
        activeTargetRef.current !== null ||
        performance.now() - lastVisibleAtRef.current <= HOVER_WARM_WINDOW_MS;
      const delay =
        mode === "focus"
          ? FOCUS_DELAY_MS
          : warm
            ? HOVER_WARM_DELAY_MS
            : HOVER_COLD_DELAY_MS;
      pendingDelayRef.current = delay;

      showTimerRef.current = window.setTimeout(() => {
        showTimerRef.current = null;
        if (pendingTargetRef.current !== target) return;
        openTooltipForTarget(target, mode);
      }, delay);
    },
    [clearShowTimer, openTooltipForTarget, stashTitleChain]
  );

  // Refresh displayed shortcut chips immediately when user updates shortcut bindings.
  useEffect(() => {
    const target = activeTargetRef.current;
    if (!target || !target.isConnected) return;
    const nextContent = readElementTooltipContent(target, resolveShortcutRef.current);
    if (!nextContent) {
      hideTooltip(true);
      return;
    }
    setActive((current) =>
      current && current.target === target ? { ...current, content: nextContent } : current
    );
  }, [hideTooltip, shortcutRevision]);

  // Global delegated pointer, focus, scroll, and keyboard listeners.
  useEffect(() => {
    const handlePointerMove = (event: PointerEvent) => {
      inputModalityRef.current = "pointer";
      if (
        activeModeRef.current === "focus" &&
        activeTargetRef.current &&
        event.target instanceof Node &&
        !activeTargetRef.current.contains(event.target)
      ) {
        hideTooltip(false);
      }
      const pendingTarget = pendingTargetRef.current;
      if (
        activeModeRef.current !== "hover" ||
        !pendingTarget ||
        showTimerRef.current === null
      ) {
        pointerAnchorRef.current = { x: event.clientX, y: event.clientY };
        return;
      }
      const prev = pointerAnchorRef.current;
      if (!prev) {
        pointerAnchorRef.current = { x: event.clientX, y: event.clientY };
        return;
      }
      const distance = Math.hypot(event.clientX - prev.x, event.clientY - prev.y);
      if (distance < POINTER_REST_MOVE_THRESHOLD_PX) {
        return;
      }
      // Require the pointer to settle before revealing a hover tooltip so
      // sweeping across buttons or panels does not pop hints mid-motion.
      pointerAnchorRef.current = { x: event.clientX, y: event.clientY };
      clearShowTimer();
      showTimerRef.current = window.setTimeout(() => {
        showTimerRef.current = null;
        if (pendingTargetRef.current !== pendingTarget) return;
        openTooltipForTarget(pendingTarget, "hover");
      }, pendingDelayRef.current);
    };

    const handlePointerOver = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      inputModalityRef.current = "pointer";
      pointerAnchorRef.current = { x: event.clientX, y: event.clientY };
      const match = findTooltipTarget(event.target, resolveShortcutRef.current);
      if (!match || match.kind === "suppressed") {
        if (activeModeRef.current !== null) {
          hideTooltip(false);
        }
        if (match?.kind === "suppressed") {
          stashTitleChain(match.element);
        }
        return;
      }
      scheduleTooltipForTarget(match.element, "hover");
    };

    const handlePointerOut = (event: PointerEvent) => {
      const related = event.relatedTarget;
      if (activeModeRef.current !== "hover") {
        if (stashedTitlesRef.current.size > 0) {
          const nextMatch = findTooltipTarget(related, resolveShortcutRef.current);
          if (!nextMatch) {
            restoreStashedTitles();
          }
        }
        return;
      }
      const currentTarget = activeTargetRef.current ?? pendingTargetRef.current;
      if (!currentTarget) return;
      if (related instanceof Node && currentTarget.contains(related)) return;
      const nextMatch = findTooltipTarget(related, resolveShortcutRef.current);
      if (nextMatch?.kind === "show" && nextMatch.element === currentTarget) return;
      if (nextMatch?.kind === "show") {
        scheduleTooltipForTarget(nextMatch.element, "hover");
        return;
      }
      hideTooltip(false);
      if (nextMatch?.kind === "suppressed") {
        stashTitleChain(nextMatch.element);
      }
    };

    const handlePointerDown = () => {
      inputModalityRef.current = "pointer";
      hideTooltip(true);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        hideTooltip(true);
        return;
      }
      if (
        event.key === "Tab" ||
        event.key === "ArrowUp" ||
        event.key === "ArrowDown" ||
        event.key === "ArrowLeft" ||
        event.key === "ArrowRight"
      ) {
        inputModalityRef.current = "keyboard";
        return;
      }
      if (activeModeRef.current === "hover") {
        hideTooltip(true);
      }
    };

    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (isTextEditableElement(target)) {
        hideTooltip(true);
        return;
      }
      let focusVisible = false;
      try {
        focusVisible = target.matches(":focus-visible");
      } catch {
        focusVisible = false;
      }
      if (!focusVisible && inputModalityRef.current !== "keyboard") {
        return;
      }
      const match = findTooltipTarget(target, resolveShortcutRef.current);
      if (!match || match.kind !== "show") {
        if (activeModeRef.current === "focus") {
          hideTooltip(true);
        }
        return;
      }
      scheduleTooltipForTarget(match.element, "focus");
    };

    const handleFocusOut = (event: FocusEvent) => {
      if (activeModeRef.current !== "focus") return;
      const currentTarget = activeTargetRef.current ?? pendingTargetRef.current;
      if (!currentTarget) return;
      const related = event.relatedTarget;
      if (related instanceof Node && currentTarget.contains(related)) return;
      hideTooltip(false);
    };

    const handleDismissOnScrollOrBlur = () => {
      hideTooltip(true);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") {
        hideTooltip(true);
      }
    };

    document.addEventListener("pointermove", handlePointerMove, { passive: true });
    document.addEventListener("pointerover", handlePointerOver, true);
    document.addEventListener("pointerout", handlePointerOut, true);
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    document.addEventListener("focusin", handleFocusIn, true);
    document.addEventListener("focusout", handleFocusOut, true);
    document.addEventListener("wheel", handleDismissOnScrollOrBlur, { capture: true, passive: true });
    window.addEventListener("scroll", handleDismissOnScrollOrBlur, { capture: true, passive: true });
    window.addEventListener("resize", handleDismissOnScrollOrBlur, { passive: true });
    window.addEventListener("blur", handleDismissOnScrollOrBlur);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      document.removeEventListener("pointermove", handlePointerMove);
      document.removeEventListener("pointerover", handlePointerOver, true);
      document.removeEventListener("pointerout", handlePointerOut, true);
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      document.removeEventListener("focusin", handleFocusIn, true);
      document.removeEventListener("focusout", handleFocusOut, true);
      document.removeEventListener("wheel", handleDismissOnScrollOrBlur, true);
      window.removeEventListener("scroll", handleDismissOnScrollOrBlur, true);
      window.removeEventListener("resize", handleDismissOnScrollOrBlur);
      window.removeEventListener("blur", handleDismissOnScrollOrBlur);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      clearShowTimer();
      clearPhaseTimer();
      disconnectObserver();
      restoreStashedTitles();
    };
  }, [
    clearPhaseTimer,
    clearShowTimer,
    disconnectObserver,
    hideTooltip,
    openTooltipForTarget,
    restoreStashedTitles,
    scheduleTooltipForTarget,
    stashTitleChain
  ]);

  // Synchronously position the tooltip before paint whenever content or target changes.
  useLayoutEffect(() => {
    if (!active) {
      setCoords((prev) => (prev.measured ? { ...prev, measured: false } : prev));
      return;
    }
    const tooltipEl = tooltipRef.current;
    if (!tooltipEl || !active.target.isConnected) return;

    const anchorRect = active.target.getBoundingClientRect();
    if (anchorRect.width === 0 && anchorRect.height === 0) {
      hideTooltip(true);
      return;
    }
    const tooltipRect = tooltipEl.getBoundingClientRect();
    const next = resolveTooltipPosition(
      anchorRect,
      { width: tooltipRect.width, height: tooltipRect.height },
      { width: window.innerWidth, height: window.innerHeight },
      active.preferredPlacement
    );
    setCoords({
      left: next.left,
      top: next.top,
      placement: next.placement,
      measured: true
    });
  }, [active, hideTooltip]);

  // Register regional frosted-glass blur above open menus while tooltip is visible;
  // unregister during closing fade so no hard blur rectangle lingers.
  const blurVisible = Boolean(active && active.phase !== "closing" && coords.measured);
  useLayoutEffect(() => {
    if (!blurVisible || !passiveBlur) return undefined;
    const tooltipEl = tooltipRef.current;
    if (!tooltipEl) return undefined;
    const unregister = passiveBlur.registerSurface(
      "mangoo-global-tooltip",
      tooltipEl,
      "above-layers"
    );
    passiveBlur.refreshGeometry();
    return unregister;
  }, [blurVisible, passiveBlur]);

  useLayoutEffect(() => {
    if (!blurVisible || !passiveBlur) return;
    passiveBlur.refreshGeometry();
  }, [blurVisible, coords.left, coords.top, active?.content, passiveBlur]);

  if (!active || typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div
      aria-live="off"
      className="mangoo-global-tooltip"
      data-tooltip-phase={active.phase}
      data-tooltip-placement={coords.placement}
      id="mangoo-global-tooltip"
      ref={tooltipRef}
      role="tooltip"
      style={{
        left: `${coords.left}px`,
        top: `${coords.top}px`,
        visibility: coords.measured ? "visible" : "hidden"
      }}
    >
      {active.content.text ? (
        <span className="mangoo-global-tooltip-text">{active.content.text}</span>
      ) : null}
      {active.content.shortcuts.length > 0 ? (
        <span className="mangoo-global-tooltip-shortcuts" aria-hidden="true">
          {active.content.shortcuts.map((combo, comboIndex) => (
            <Fragment key={`${combo.join("+")}-${comboIndex}`}>
              {comboIndex > 0 ? (
                <span className="mangoo-global-tooltip-shortcut-sep">/</span>
              ) : null}
              <span className="mangoo-global-tooltip-combo">
                {combo.map((key, keyIndex) => (
                  <kbd className="mangoo-global-tooltip-kbd" key={`${key}-${keyIndex}`}>
                    {key}
                  </kbd>
                ))}
              </span>
            </Fragment>
          ))}
        </span>
      ) : null}
    </div>,
    document.body
  );
}
