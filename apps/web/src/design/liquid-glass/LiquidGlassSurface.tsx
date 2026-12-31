import {
  createElement,
  forwardRef,
  useEffect,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type HTMLAttributes,
  type PointerEvent as ReactPointerEvent,
  type ReactNode
} from "react";

type LiquidGlassTag =
  | "article"
  | "aside"
  | "div"
  | "header"
  | "main"
  | "nav"
  | "section";

interface LiquidGlassSurfaceProps extends HTMLAttributes<HTMLElement> {
  as?: LiquidGlassTag;
  variant?: "regular" | "clear";
  tone?: "chrome" | "panel" | "elevated" | "control" | "primary" | "danger";
  interactive?: boolean;
  interactiveBackground?: boolean;
  backgroundGlow?: boolean;
  outlineOnly?: boolean;
  pressable?: boolean;
  scrollable?: boolean;
  active?: boolean;
  children?: ReactNode;
}

interface LiquidGlassButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "regular" | "clear";
  tone?: "chrome" | "panel" | "elevated" | "control" | "primary" | "danger";
  backgroundGlow?: boolean;
  active?: boolean;
}

const POINTER_OPACITY_HIDDEN = "0";
// Fallback cursor-proximity radius (px) used only before interfaceStyle writes the
// `--glass-pointer-sensing-distance` var. The live, settings-adjustable radius is
// read from that var each frame in pointerEdgeProximity().
const GLASS_POINTER_EDGE_PROXIMITY_PX = 112;
const SCROLL_GLOW_SETTLE_MS = 220;
const LAYOUT_TRANSITION_SETTLE_MS = 420;
const LAYOUT_TRANSITION_PROPERTIES = new Set([
  "top",
  "left",
  "right",
  "bottom",
  "width",
  "height",
  "transform",
  "margin-top",
  "margin-left",
  "grid-template-columns"
]);

// Per-element bounding-rect cache for the interactive-affordance hover glow.
// The glow recomputes on every pointer-move frame; without a cache it called
// getBoundingClientRect() on EVERY affordance target (every .tile-thumb — hundreds
// in the media grid) each frame, forcing a synchronous layout each time. During
// thumbnail generation the grid mutates constantly, so those forced reflows were
// never free — measured ~2s of getBoundingClientRect over a 6s span (~48% main-
// thread blocked = the reported jank). Content swaps leave grid geometry intact.
// Card transforms invalidate only nearby targets, not the entire virtual grid.
let affordanceRectCache = new WeakMap<HTMLElement, DOMRect>();
let bypassRectCacheUntil = 0;
const measuredBorderInsetTargets = new WeakSet<HTMLElement>();
let cachedAffordanceTargetIndex: {
  sidebar: HTMLElement | null;
  sidebarTargets: HTMLElement[];
  otherTargets: HTMLElement[];
  borderOnlyTargets: HTMLElement[];
} | null = null;

function invalidateAffordanceRectCache() {
  affordanceRectCache = new WeakMap();
}

function markAffordanceLayoutTransition(durationMs = LAYOUT_TRANSITION_SETTLE_MS) {
  invalidateAffordanceRectCache();
  if (typeof performance !== "undefined") {
    bypassRectCacheUntil = Math.max(bypassRectCacheUntil, performance.now() + durationMs);
  }
}

function invalidateAffordanceTargetIndex() {
  cachedAffordanceTargetIndex = null;
}

function cachedBoundingRect(target: HTMLElement, forceLive = false): DOMRect {
  const bypass =
    forceLive || (typeof performance !== "undefined" && performance.now() < bypassRectCacheUntil);
  if (!bypass) {
    const cached = affordanceRectCache.get(target);
    if (cached) return cached;
  }
  // Pure read only: never interleave style writes inside the geometry read pass.
  const rect = target.getBoundingClientRect();
  if (!bypass) {
    affordanceRectCache.set(target, rect);
  }
  return rect;
}

function readBorderInsets(target: HTMLElement): readonly [number, number, number, number] {
  const style = getComputedStyle(target);
  return [
    Number.parseFloat(style.getPropertyValue("border-top-width") || "0"),
    Number.parseFloat(style.getPropertyValue("border-right-width") || "0"),
    Number.parseFloat(style.getPropertyValue("border-bottom-width") || "0"),
    Number.parseFloat(style.getPropertyValue("border-left-width") || "0")
  ];
}
const INTERACTIVE_POINTER_TARGET_SELECTOR_ATTRIBUTE = "data-interactive-pointer-target-selector";
const INTERACTIVE_AFFORDANCE_OWNER_SELECTOR = [
  '[data-interactive-pointer-owner="true"]',
  ".tree-item",
  ".tile-thumb",
  ".settings-style-slider-control",
  // Clickable list rows. These were previously highlighted by their own
  // rectangular :hover border+background; they now route through the single
  // circular pointer-distance glow like every other interactive element. Disabled
  // move rows opt out via :not(.move-row-disabled).
  ".move-row:not(.move-row-disabled)",
  ".settings-dialog-nav-item",
  ".settings-radio",
  // Glass BUTTONS (LiquidGlassButton renders data-liquid-glass="button"). They
  // are unified into the single circular pointer-distance glow like every other
  // control. Glass SURFACES/panels (data-liquid-glass="surface") are NOT included
  // — panels/background never glow, only clickable elements do.
  '[data-liquid-glass="button"]'
].join(",");
const INTERACTIVE_AFFORDANCE_SELECTOR = [
  INTERACTIVE_AFFORDANCE_OWNER_SELECTOR,
  'button:not([data-liquid-glass])',
  'input:not([type="range"]):not([data-liquid-glass])',
  'select:not([data-liquid-glass])',
  'textarea:not([data-liquid-glass])'
].join(",");

export function LiquidGlassLayer({ children }: { children: ReactNode }) {
  useEffect(() => {
    let animationFrame = 0;
    let cardFrame = 0;
    let latestPointer: { x: number; y: number } | null = null;
    // The last cursor position we saw, retained across frames. Layout changes
    // (scroll / resize / folder expand) move the affordances under a stationary
    // cursor, so we re-run the driver at this position after invalidating the rect
    // cache — otherwise the glow stays anchored to where the rows used to be.
    let lastCursor: { x: number; y: number } | null = null;
    let scrollActive = false;
    let scrollSettleTimer = 0;
    let pendingTargetIndexInvalidation = false;

    function clearPointerFrame() {
      latestPointer = null;
      if (cardFrame) {
        window.cancelAnimationFrame(cardFrame);
        cardFrame = 0;
      }
      if (animationFrame) {
        window.cancelAnimationFrame(animationFrame);
        animationFrame = 0;
      }
    }

    function requestPointerUpdate(x: number, y: number) {
      lastCursor = { x, y };
      if (scrollActive) {
        return;
      }
      latestPointer = { x, y };
      if (animationFrame) return;
      animationFrame = window.requestAnimationFrame(() => {
        animationFrame = 0;
        if (latestPointer && !scrollActive) {
          updateInteractiveAffordancePointers(latestPointer.x, latestPointer.y);
        }
      });
    }

    // A layout shift moved the affordances under the cursor; re-anchor the glow to
    // the same cursor against the fresh geometry. Bypass the rect cache throughout
    // the layout transition window and schedule a post-transition refresh so cards
    // shifted downward (e.g. after expanding subfolders) never retain stale rects.
    let layoutSettleFrame = 0;
    let layoutSettleTimer = 0;
    function schedulePointerReanchor() {
      if (!lastCursor || scrollActive) return;
      if (layoutSettleFrame) return;
      layoutSettleFrame = window.requestAnimationFrame(() => {
        layoutSettleFrame = window.requestAnimationFrame(() => {
          layoutSettleFrame = 0;
          if (scrollActive) return;
          invalidateAffordanceRectCache();
          if (lastCursor) {
            updateInteractiveAffordancePointers(lastCursor.x, lastCursor.y);
          }
        });
      });
    }

    function handleLayoutShift() {
      markAffordanceLayoutTransition(LAYOUT_TRANSITION_SETTLE_MS);
      schedulePointerReanchor();
      if (layoutSettleTimer) {
        window.clearTimeout(layoutSettleTimer);
      }
      layoutSettleTimer = window.setTimeout(() => {
        layoutSettleTimer = 0;
        invalidateAffordanceRectCache();
        schedulePointerReanchor();
      }, LAYOUT_TRANSITION_SETTLE_MS + 24);
    }

    function handleTransitionStart(event: TransitionEvent) {
      if (!LAYOUT_TRANSITION_PROPERTIES.has(event.propertyName)) return;
      markAffordanceLayoutTransition(LAYOUT_TRANSITION_SETTLE_MS);
    }

    function handleTransitionSettled(event: TransitionEvent) {
      if (!LAYOUT_TRANSITION_PROPERTIES.has(event.propertyName)) return;
      invalidateAffordanceRectCache();
      schedulePointerReanchor();
    }

    function handleAnimationSettled() {
      invalidateAffordanceRectCache();
      schedulePointerReanchor();
    }

    // Suspend affordance layout measurements during active scrolling so virtualized
    // scroll bursts stay free of querySelectorAll / getBoundingClientRect reflows,
    // then re-anchor once scrolling settles.
    function handleScroll() {
      invalidateAffordanceRectCache();
      if (!scrollActive) {
        scrollActive = true;
        clearPointerFrame();
        if (layoutSettleFrame) {
          window.cancelAnimationFrame(layoutSettleFrame);
          layoutSettleFrame = 0;
        }
        hideInteractiveAffordancePointers();
      }
      if (scrollSettleTimer) {
        window.clearTimeout(scrollSettleTimer);
      }
      scrollSettleTimer = window.setTimeout(() => {
        scrollSettleTimer = 0;
        scrollActive = false;
        if (pendingTargetIndexInvalidation) {
          pendingTargetIndexInvalidation = false;
          invalidateAffordanceTargetIndex();
        }
        handleLayoutShift();
      }, SCROLL_GLOW_SETTLE_MS);
    }

    // Scripted card transforms don't emit transition events. Refresh the lit
    // targets even when the pointer stops before the spring settles.
    function handleCardMotion(event: Event) {
      const grid = event.target;
      if (!lastCursor || scrollActive || !(grid instanceof HTMLElement)) return;
      let changed = false;
      for (const target of litAffordanceTargets) {
        if (!grid.contains(target)) continue;
        affordanceRectCache.delete(target);
        changed = true;
      }
      if (!changed || animationFrame || cardFrame) return;
      cardFrame = window.requestAnimationFrame(() => {
        cardFrame = 0;
        if (!lastCursor || scrollActive || animationFrame) return;
        const positions = [];
        for (const target of litAffordanceTargets) {
          if (!grid.contains(target)) continue;
          const rect = cachedBoundingRect(target, true);
          positions.push({ target, x: lastCursor.x - rect.left, y: lastCursor.y - rect.top });
        }
        for (const { target, x, y } of positions) {
          writeInteractivePointerPosition(target, x, y);
        }
      });
    }

    function handlePointerMove(event: globalThis.PointerEvent) {
      requestPointerUpdate(event.clientX, event.clientY);
    }

    function handleMouseMove(event: globalThis.MouseEvent) {
      requestPointerUpdate(event.clientX, event.clientY);
    }

    function handlePointerExit(event?: Event) {
      if (event && pointerEventInsideViewport(event)) {
        return;
      }
      lastCursor = null;
      clearPointerFrame();
      hideInteractiveAffordancePointers();
    }

    window.addEventListener("pointermove", handlePointerMove, { passive: true });
    window.addEventListener("mousemove", handleMouseMove, { passive: true });
    window.addEventListener("pointerdown", handlePointerMove, { capture: true, passive: true });
    window.addEventListener("mousedown", handleMouseMove, { capture: true, passive: true });
    window.addEventListener("contextmenu", handleMouseMove, { capture: true, passive: true });
    window.addEventListener("pointerleave", handlePointerExit);
    window.addEventListener("blur", handlePointerExit);
    window.addEventListener("scroll", handleScroll, { capture: true, passive: true });
    // A native disclosure changes the positions of existing controls without
    // inserting children or resizing the window.
    document.addEventListener("toggle", handleLayoutShift, true);
    document.addEventListener("mangoo:card-motion", handleCardMotion);
    document.addEventListener("transitionstart", handleTransitionStart, true);
    document.addEventListener("transitionend", handleTransitionSettled, true);
    document.addEventListener("transitioncancel", handleTransitionSettled, true);
    document.addEventListener("animationend", handleAnimationSettled, true);
    window.addEventListener("resize", handleLayoutShift, { passive: true });
    const resizeObserver =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(handleLayoutShift);
    resizeObserver?.observe(document.body);
    const mutationObserver =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver((records) => {
            // Thumbnail images and fade underlays swap inside fixed-size boxes
            // without changing any interactive target's membership or position.
            let affectsTargets = false;
            let onlyVirtualGridMutations = true;
            for (const record of records) {
              const target = record.target;
              if (
                target instanceof Element &&
                target.closest(".tile-thumb, .subfolder-card-cover")
              ) {
                continue;
              }
              affectsTargets = true;
              if (
                !(
                  target instanceof Element &&
                  target.closest(".virtual-grid-spacer, .virtual-grid")
                )
              ) {
                onlyVirtualGridMutations = false;
                break;
              }
            }
            if (!affectsTargets) return;
            if (scrollActive && onlyVirtualGridMutations) {
              pendingTargetIndexInvalidation = true;
              return;
            }
            pendingTargetIndexInvalidation = false;
            invalidateAffordanceTargetIndex();
            handleLayoutShift();
          });
    mutationObserver?.observe(document.body, { childList: true, subtree: true });

    return () => {
      clearPointerFrame();
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("pointerdown", handlePointerMove, { capture: true });
      window.removeEventListener("mousedown", handleMouseMove, { capture: true });
      window.removeEventListener("contextmenu", handleMouseMove, { capture: true });
      window.removeEventListener("pointerleave", handlePointerExit);
      window.removeEventListener("blur", handlePointerExit);
      window.removeEventListener("scroll", handleScroll, { capture: true });
      document.removeEventListener("toggle", handleLayoutShift, true);
      document.removeEventListener("mangoo:card-motion", handleCardMotion);
      document.removeEventListener("transitionstart", handleTransitionStart, true);
      document.removeEventListener("transitionend", handleTransitionSettled, true);
      document.removeEventListener("transitioncancel", handleTransitionSettled, true);
      document.removeEventListener("animationend", handleAnimationSettled, true);
      window.removeEventListener("resize", handleLayoutShift);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      invalidateAffordanceTargetIndex();
      invalidateAffordanceRectCache();
      if (scrollSettleTimer) window.clearTimeout(scrollSettleTimer);
      if (layoutSettleFrame) window.cancelAnimationFrame(layoutSettleFrame);
      if (layoutSettleTimer) window.clearTimeout(layoutSettleTimer);
      hideInteractiveAffordancePointers();
    };
  }, []);

  return (
    <>
      <LiquidGlassRefractionDefs />
      {children}
    </>
  );
}

export const LiquidGlassSurface = forwardRef<HTMLElement, LiquidGlassSurfaceProps>(
  function LiquidGlassSurface(
    {
      active = false,
      as = "div",
      children,
      className,
      backgroundGlow,
      interactive = false,
      interactiveBackground = interactive,
      onPointerDown,
      onPointerLeave,
      onPointerMove,
      onPointerUp,
      outlineOnly = false,
      pressable = false,
      scrollable = false,
      style,
      tone = "panel",
      variant = "regular",
      ...props
    },
    ref
  ) {
    const showBackgroundGlow =
      interactiveBackground && (backgroundGlow ?? (interactive && tone === "control"));
    const eventProps = buildPointerEventProps({
      interactive,
      pressable,
      onPointerDown,
      onPointerLeave,
      onPointerMove,
      onPointerUp
    });

    return createElement(
      as,
      {
        ...props,
        ...eventProps,
        className: liquidGlassClassName({ active, className, scrollable, tone, variant }),
        "data-glass-active": active ? "true" : undefined,
        "data-glass-background-glow": showBackgroundGlow ? "true" : undefined,
        "data-glass-interactive": interactive ? "true" : undefined,
        "data-glass-interactive-background": interactiveBackground ? "true" : "false",
        "data-glass-outline-only": outlineOnly ? "true" : undefined,
        "data-glass-pressable": pressable ? "true" : undefined,
        "data-glass-scrollable": scrollable ? "true" : undefined,
        "data-glass-tone": tone,
        "data-glass-variant": variant,
        "data-liquid-glass": "surface",
        ref,
        style: withInitialPressure(style)
      },
      <LiquidGlassMaterialLayers outlineOnly={outlineOnly} variant={variant} />,
      scrollable ? <div className="liquid-glass-content">{children}</div> : children
    );
  }
);

export const LiquidGlassButton = forwardRef<HTMLButtonElement, LiquidGlassButtonProps>(
  function LiquidGlassButton(
    {
      active = false,
      backgroundGlow,
      children,
      className,
      onPointerDown,
      onPointerLeave,
      onPointerMove,
      onPointerUp,
      style,
      tone = "control",
      type = "button",
      variant = "regular",
      ...props
    },
    ref
  ) {
    const showBackgroundGlow = backgroundGlow ?? !props.disabled;
    const eventProps = buildPointerEventProps<HTMLButtonElement>({
      interactive: !props.disabled,
      pressable: !props.disabled,
      onPointerDown,
      onPointerLeave,
      onPointerMove,
      onPointerUp
    });

    return (
      <button
        {...props}
        {...eventProps}
        className={liquidGlassClassName(
          { active, className, scrollable: false, tone, variant },
          "liquid-glass-button no-drag"
        )}
        data-glass-active={active ? "true" : undefined}
        data-glass-background-glow={showBackgroundGlow && !props.disabled ? "true" : undefined}
        data-glass-interactive={props.disabled ? undefined : "true"}
        data-glass-pressable={props.disabled ? undefined : "true"}
        data-no-drag="true"
        data-glass-tone={tone}
        data-glass-variant={variant}
        data-direct-contact-feedback="foreground"
        data-liquid-glass="button"
        ref={ref}
        style={withInitialPressure(style)}
        type={type}
      >
        <LiquidGlassMaterialLayers variant={variant} />
        <span className="liquid-glass-content">{children}</span>
      </button>
    );
  }
);

function LiquidGlassMaterialLayers({
  outlineOnly = false,
  variant
}: {
  outlineOnly?: boolean;
  variant: "regular" | "clear";
}) {
  // Keep a sharp child content layer above the refractive backdrop/lens layers.
  return (
    <>
      {variant === "clear" && !outlineOnly ? (
        <span
          aria-hidden="true"
          className="liquid-glass-dim"
          data-glass-variant="clear"
        />
      ) : null}
      {outlineOnly ? null : <span aria-hidden="true" className="liquid-glass-backdrop" />}
      {outlineOnly ? null : <span aria-hidden="true" className="liquid-glass-lens" />}
      {outlineOnly ? null : <span aria-hidden="true" className="liquid-glass-dither" />}
      <span aria-hidden="true" className="liquid-glass-edge" />
    </>
  );
}

function LiquidGlassRefractionDefs() {
  return (
    <svg
      aria-hidden="true"
      className="liquid-glass-defs"
      focusable="false"
      height="0"
      width="0"
    >
      <defs>
        <filter
          id="mangoo-liquid-glass-refraction"
          colorInterpolationFilters="sRGB"
          x="-20%"
          y="-20%"
          width="140%"
          height="140%"
        >
          <feTurbulence
            type="fractalNoise"
            baseFrequency="0.011 0.017"
            numOctaves="2"
            seed="17"
            result="glassNoise"
          />
          <feGaussianBlur in="glassNoise" stdDeviation="0.45" result="softGlassNoise" />
          <feDisplacementMap
            in="SourceGraphic"
            in2="softGlassNoise"
            scale="14"
            xChannelSelector="R"
            yChannelSelector="G"
            result="refracted"
          />
          <feColorMatrix
            in="refracted"
            type="matrix"
            values="1.015 0 0 0 0  0 1.025 0 0 0  0 0 1.05 0 0  0 0 0 1 0"
            result="chromaticLift"
          />
          <feComposite in="chromaticLift" in2="SourceGraphic" operator="over" />
        </filter>
        <filter
          id="mangoo-liquid-glass-edge"
          colorInterpolationFilters="sRGB"
          x="-30%"
          y="-30%"
          width="160%"
          height="160%"
        >
          <feTurbulence
            type="turbulence"
            baseFrequency="0.028 0.04"
            numOctaves="1"
            seed="29"
            result="edgeNoise"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="edgeNoise"
            scale="8"
            xChannelSelector="R"
            yChannelSelector="B"
          />
        </filter>
      </defs>
    </svg>
  );
}

function buildPointerEventProps<TElement extends HTMLElement = HTMLElement>({
  interactive,
  pressable,
  onPointerDown,
  onPointerLeave,
  onPointerMove,
  onPointerUp
}: {
  interactive: boolean;
  pressable: boolean;
  onPointerDown?: (event: ReactPointerEvent<TElement>) => void;
  onPointerLeave?: (event: ReactPointerEvent<TElement>) => void;
  onPointerMove?: (event: ReactPointerEvent<TElement>) => void;
  onPointerUp?: (event: ReactPointerEvent<TElement>) => void;
}) {
  return {
    onPointerDown(event: ReactPointerEvent<TElement>) {
      if (interactive) {
        if (shouldPressSurface(event, pressable)) {
          event.currentTarget.setAttribute("data-glass-pressed", "true");
          event.currentTarget.style.setProperty("--glass-pressure", "1");
        }
      }
      onPointerDown?.(event);
    },
    onPointerLeave(event: ReactPointerEvent<TElement>) {
      onPointerLeave?.(event);
    },
    onPointerMove(event: ReactPointerEvent<TElement>) {
      onPointerMove?.(event);
    },
    onPointerUp(event: ReactPointerEvent<TElement>) {
      if (interactive) {
        event.currentTarget.removeAttribute("data-glass-pressed");
        event.currentTarget.style.setProperty("--glass-pressure", "0");
      }
      onPointerUp?.(event);
    }
  };
}

function shouldPressSurface<TElement extends HTMLElement>(
  event: ReactPointerEvent<TElement>,
  pressable: boolean
) {
  const { target, currentTarget } = event;
  return pressable && (target === currentTarget || currentTarget.contains(target as Node));
}

function nearestPointOnGlassEdge(clientX: number, clientY: number, rect: DOMRect) {
  const x = clamp(clientX, rect.left, rect.right);
  const y = clamp(clientY, rect.top, rect.bottom);
  const inside =
    clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;

  if (!inside) {
    return { x, y };
  }

  const candidates = [
    { x, y: rect.top, distance: clientY - rect.top },
    { x: rect.right, y, distance: rect.right - clientX },
    { x, y: rect.bottom, distance: rect.bottom - clientY },
    { x: rect.left, y, distance: clientX - rect.left }
  ];
  return candidates.reduce((nearest, candidate) =>
    candidate.distance < nearest.distance ? candidate : nearest
  );
}

function distanceToGlassEdge(clientX: number, clientY: number, rect: DOMRect) {
  const edgePoint = nearestPointOnGlassEdge(clientX, clientY, rect);
  return Math.hypot(clientX - edgePoint.x, clientY - edgePoint.y);
}

function distanceToRect(clientX: number, clientY: number, rect: DOMRect) {
  const dx =
    clientX < rect.left ? rect.left - clientX : clientX > rect.right ? clientX - rect.right : 0;
  const dy =
    clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
  return Math.hypot(dx, dy);
}


function isOccludedFolderTarget(
  ownerCell: Element,
  rect: DOMRect,
  clientX: number,
  clientY: number
): boolean {
  if (typeof document.elementFromPoint !== "function") {
    return false;
  }
  const insetX = Math.min(2, rect.width / 4);
  const insetY = Math.min(2, rect.height / 4);
  const sampleX = clamp(clientX, rect.left + insetX, rect.right - insetX);
  const sampleY = clamp(clientY, rect.top + insetY, rect.bottom - insetY);
  const hit = document.elementFromPoint(sampleX, sampleY);
  if (!hit || ownerCell.contains(hit)) {
    return false;
  }
  const hitCell = hit.closest(".folder-gridcell");
  if (hitCell && hitCell !== ownerCell) {
    return true;
  }
  return Boolean(
    hit.closest(
      ".overlay-popover, .overlay-dialog, .virtual-grid-section-header, .titlebar, .library-sidebar"
    )
  );
}

// Targets lit (opacity > 0) on the previous pointer frame. We only write style to
// targets that ENTER, STAY IN, or LEAVE the ignite radius — the hundreds of
// off-screen affordances (virtualized tree rows, tiles below the fold) are never
// touched, so a pointer-move frame costs O(near-cursor targets), not O(all
// targets). data-interactive-pointer-target is a static marker set once; the live
// glow is driven purely by the --interactive-pointer-* vars (no per-frame
// attribute writes — nothing reads data-interactive-pointer).
let litAffordanceTargets = new Set<HTMLElement>();

function writeInteractivePointerPosition(target: HTMLElement, localX: number, localY: number) {
  target.style.setProperty("--interactive-pointer-x", `${localX.toFixed(1)}px`);
  target.style.setProperty("--interactive-pointer-y", `${localY.toFixed(1)}px`);
}

function updateInteractiveAffordancePointers(clientX: number, clientY: number) {
  const index = resolveAffordanceTargetIndex();
  const maxDistance = pointerEdgeProximity();
  const pendingWrites: Array<{
    target: HTMLElement;
    localX: number;
    localY: number;
    insets: readonly [number, number, number, number] | null;
    borderOnly: boolean;
  }> = [];

  // Phase 1 (pure layout reads — zero style/attribute writes): inspect targets
  // without interleaving DOM writes that would force synchronous reflows.
  const inspectTargets = (list: HTMLElement[], clipRect: DOMRect | null) => {
    for (const target of list) {
      if (!target.isConnected) continue;
      const folderCell = target.closest(".folder-gridcell");
      const rect = cachedBoundingRect(target, folderCell !== null);
      if (rect.width <= 0 || rect.height <= 0) {
        continue;
      }
      if (
        clipRect &&
        (rect.bottom < clipRect.top - maxDistance ||
          rect.top > clipRect.bottom + maxDistance ||
          rect.right < clipRect.left - maxDistance ||
          rect.left > clipRect.right + maxDistance)
      ) {
        continue;
      }
      const distance = distanceToGlassEdge(clientX, clientY, rect);
      if (distance > maxDistance || interactiveAffordanceDisabled(target)) {
        continue;
      }
      if (folderCell && isOccludedFolderTarget(folderCell, rect, clientX, clientY)) {
        continue;
      }
      // Single screen-space circle model: every target renders the SAME circle
      // (centred on the real cursor, radius = sensing distance in absolute px). We
      // write the cursor position in this element's LOCAL pixel space — it can fall
      // outside the element (negative / larger than the box), which is what lets the
      // one circle span neighbouring rows/buttons instead of each element lighting
      // up on its own. The radial gradient in CSS does ALL the falloff, so the
      // element-level opacity is just an on/off gate (no per-element dimming that
      // would flatten the circle into a vertical band).
      const localX = clientX - rect.left;
      const localY = clientY - rect.top;
      const insets = measuredBorderInsetTargets.has(target) ? null : readBorderInsets(target);
      pendingWrites.push({ target, localX, localY, insets, borderOnly: false });
    }
  };

  inspectTargets(index.otherTargets, null);

  for (const target of index.borderOnlyTargets) {
    if (!target.isConnected) continue;
    const rect = cachedBoundingRect(target, true);
    if (rect.width <= 0 || rect.height <= 0) {
      continue;
    }
    const distance = distanceToGlassEdge(clientX, clientY, rect);
    if (distance > maxDistance) {
      continue;
    }
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    pendingWrites.push({ target, localX, localY, insets: null, borderOnly: true });
  }

  if (index.sidebar && index.sidebar.isConnected && index.sidebarTargets.length > 0) {
    const sidebarRect = cachedBoundingRect(index.sidebar);
    if (
      sidebarRect.width > 0 &&
      sidebarRect.height > 0 &&
      distanceToRect(clientX, clientY, sidebarRect) <= maxDistance
    ) {
      inspectTargets(index.sidebarTargets, sidebarRect);
    }
  }

  // Phase 2 (pure writes): only elements entering/staying/leaving the sensing
  // radius receive data-interactive-pointer-target and inline CSS vars, keeping
  // hundreds of off-screen folder rows free of mask-composite pseudo-layers.
  const nextLit = new Set<HTMLElement>();
  for (const { target, localX, localY, insets, borderOnly } of pendingWrites) {
    if (!borderOnly && !target.dataset.interactivePointerTarget) {
      target.dataset.interactivePointerTarget = "true";
    }
    if (insets) {
      target.style.setProperty("--interactive-pointer-top", `${-insets[0]}px`);
      target.style.setProperty("--interactive-pointer-right", `${-insets[1]}px`);
      target.style.setProperty("--interactive-pointer-bottom", `${-insets[2]}px`);
      target.style.setProperty("--interactive-pointer-left", `${-insets[3]}px`);
      measuredBorderInsetTargets.add(target);
    }
    writeInteractivePointerPosition(target, localX, localY);
    target.style.setProperty("--interactive-pointer-opacity", "1");
    nextLit.add(target);
  }
  // Extinguish targets that were lit last frame but are no longer in range.
  for (const target of litAffordanceTargets) {
    if (!nextLit.has(target)) {
      target.style.setProperty("--interactive-pointer-opacity", POINTER_OPACITY_HIDDEN);
    }
  }
  litAffordanceTargets = nextLit;
}

function resolveAffordanceTargetIndex() {
  if (cachedAffordanceTargetIndex) {
    return cachedAffordanceTargetIndex;
  }
  const targets = interactiveAffordanceTargets();
  const sidebar = document.querySelector<HTMLElement>(".library-sidebar");
  const sidebarTargets: HTMLElement[] = [];
  const otherTargets: HTMLElement[] = [];
  for (const target of targets) {
    if (sidebar && sidebar.contains(target)) {
      sidebarTargets.push(target);
    } else {
      otherTargets.push(target);
    }
  }
  const borderOnlyTargets = Array.from(
    document.querySelectorAll<HTMLElement>('[data-pointer-border-only="true"]')
  ).filter((target) => !targets.has(target));
  cachedAffordanceTargetIndex = { sidebar, sidebarTargets, otherTargets, borderOnlyTargets };
  return cachedAffordanceTargetIndex;
}

function interactiveAffordanceTargets() {
  const candidates = document.querySelectorAll<HTMLElement>(INTERACTIVE_AFFORDANCE_SELECTOR);
  const targets = new Set<HTMLElement>();
  for (const candidate of candidates) {
    // Explicit opt-out: elements (or their subtree) marked data-pointer-glow="off"
    // never get the circular pointer glow. Used for text-like controls where the
    // unified interactive affordance would read as noise.
    if (candidate.closest('[data-pointer-glow="off"]')) {
      clearInteractiveAffordancePointer(candidate);
      continue;
    }
    const owner = candidate.closest<HTMLElement>(INTERACTIVE_AFFORDANCE_OWNER_SELECTOR);
    const target = owner ?? candidate;
    const visualTarget = interactiveAffordanceVisualTarget(target);
    if (owner && owner !== candidate && candidate !== visualTarget) {
      clearInteractiveAffordancePointer(candidate);
    }
    if (visualTarget !== target) {
      clearInteractiveAffordancePointer(target);
    }
    targets.add(visualTarget);
  }
  return targets;
}

function interactiveAffordanceVisualTarget(target: HTMLElement) {
  const selector = target.getAttribute(INTERACTIVE_POINTER_TARGET_SELECTOR_ATTRIBUTE);
  if (!selector) {
    return target;
  }
  try {
    return target.querySelector<HTMLElement>(selector) ?? target;
  } catch {
    return target;
  }
}

function interactiveAffordanceDisabled(target: HTMLElement) {
  if (target.matches(":disabled,[aria-disabled='true']")) {
    return true;
  }
  return target.matches(".settings-style-slider-control") && Boolean(target.querySelector("input:disabled"));
}

function hideInteractiveAffordancePointers() {
  for (const target of litAffordanceTargets) {
    target.style.setProperty("--interactive-pointer-opacity", POINTER_OPACITY_HIDDEN);
  }
  litAffordanceTargets = new Set();
}

function clearInteractiveAffordancePointer(target: HTMLElement) {
  // Steady-state no-op: only touch the DOM the first time we demote an element
  // (e.g. an inner tree button that redirects to its row owner), so re-running
  // this every frame over hundreds of child candidates costs nothing.
  if (!target.hasAttribute("data-interactive-pointer-target")) {
    return;
  }
  target.removeAttribute("data-interactive-pointer-target");
  target.style.setProperty("--interactive-pointer-opacity", POINTER_OPACITY_HIDDEN);
  litAffordanceTargets.delete(target);
}

function pointerEdgeProximity() {
  // Read the sensing distance from the inline CSS var that interfaceStyle writes
  // onto <html>. Reading an inline style property is cheap (no getComputedStyle,
  // no reflow); we call this once per pointer frame, not per target. Falls back to
  // the base radius when the var is unset (e.g. before styles apply).
  const raw = document.documentElement.style.getPropertyValue("--glass-pointer-sensing-distance");
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : GLASS_POINTER_EDGE_PROXIMITY_PX;
}

function pointerEventInsideViewport(event: Event) {
  if (!("clientX" in event) || !("clientY" in event)) {
    return false;
  }
  const clientX = Number(event.clientX);
  const clientY = Number(event.clientY);
  return (
    Number.isFinite(clientX) &&
    Number.isFinite(clientY) &&
    clientX >= 0 &&
    clientX <= window.innerWidth &&
    clientY >= 0 &&
    clientY <= window.innerHeight
  );
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function liquidGlassClassName(
  {
    active,
    className,
    scrollable,
    tone,
    variant
  }: {
    active: boolean;
    className?: string;
    scrollable: boolean;
    tone: "chrome" | "panel" | "elevated" | "control" | "primary" | "danger";
    variant: "regular" | "clear";
  },
  extra?: string
) {
  return [
    "liquid-glass",
    `liquid-glass-${variant}`,
    `liquid-glass-tone-${tone}`,
    scrollable ? "liquid-glass-scrollable" : "",
    active ? "liquid-glass-active" : "",
    extra ?? "",
    className ?? ""
  ]
    .filter(Boolean)
    .join(" ");
}

// Seed the press-feedback var so the first pointerdown has a value to animate
// from. (The old pointer-glow surface plane — --glass-pointer-x/y/opacity — was
// removed; the hover glow now lives entirely on the --interactive-pointer-* vars
// driven by the global affordance loop.)
function withInitialPressure(style: CSSProperties | undefined): CSSProperties {
  return {
    "--glass-pressure": 0,
    ...style
  } as CSSProperties;
}
