import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type ReactPortal,
  type RefObject
} from "react";
import { createPortal, flushSync } from "react-dom";
import { useOverlayStack } from "./OverlayProvider";
import { OverlaySurface } from "./OverlaySurface";
import { measureOverlayIntrinsicWidth } from "./overlayMeasurement";
import {
  resolveAnchoredOverlayLayout,
  resolveAnchoredTriggerRect,
  resolveOverlayAnchorOffset,
  type AnchoredOverlayLayoutResult
} from "./overlayPosition";
import {
  OVERLAY_VIEWPORT_GUTTER_PX,
  type AnchoredOverlayStyle,
  type OverlayAnchor,
  type OverlayPlacement,
  type OverlayRootId
} from "./overlayTypes";
import { useOverlayPresence } from "./useOverlayPresence";
import { useOverlayFocusTrap } from "./useOverlayFocusTrap";

export interface AnchoredOverlayProps {
  anchor: OverlayAnchor | null;
  ariaLabel: string;
  autoFocus?: boolean;
  busy?: boolean;
  dismissOnFamilyExit?: boolean;
  dismissFamilyOnEscape?: boolean;
  isDismissLocked?: () => boolean;
  trapFocus?: boolean;
  children: ReactNode;
  className?: string;
  id: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
  integratedHeader?: ReactNode;
  interactivePointerOwner?: boolean;
  maxWidth?: number;
  minWidth?: number;
  onDismiss: () => void;
  onPresenceChange?: (present: boolean) => void;
  open: boolean;
  parentId?: string;
  placement?: OverlayPlacement;
  /** A menu taller than the space on either side of its anchor slides into the viewport instead of scrolling. */
  fitToViewport?: boolean;
  preferredWidth?: number;
  role?: "menu" | "listbox" | "dialog" | "group" | "status";
  restoreFocusTarget?: HTMLElement | null;
  restoreFocus?: boolean;
  rootId: OverlayRootId;
  surfaceRole?: "popover" | "nested";
}

function layoutUnchanged(
  current: AnchoredOverlayLayoutResult | null,
  next: AnchoredOverlayLayoutResult
): boolean {
  return Boolean(
    current &&
    current.left === next.left &&
    current.top === next.top &&
    current.maxWidth === next.maxWidth &&
    current.maxHeight === next.maxHeight &&
    current.placement === next.placement &&
    current.width === next.width
    && current.anchorHeight === next.anchorHeight
  );
}

export function AnchoredOverlay({
  anchor,
  ariaLabel,
  autoFocus = false,
  busy = false,
  dismissOnFamilyExit,
  dismissFamilyOnEscape,
  isDismissLocked,
  trapFocus = false,
  children,
  className,
  id,
  initialFocusRef,
  integratedHeader,
  interactivePointerOwner = false,
  maxWidth,
  minWidth,
  onDismiss,
  onPresenceChange,
  open,
  parentId,
  placement = "bottom-start",
  fitToViewport = false,
  preferredWidth,
  role = "menu",
  restoreFocusTarget,
  restoreFocus = true,
  rootId,
  surfaceRole
}: AnchoredOverlayProps): ReactPortal | null {
  const autoFocusCompletedRef = useRef(false);
  const surfaceRef = useRef<HTMLElement | null>(null);
  const retainedAnchorRef = useRef<OverlayAnchor | null>(anchor);
  const retainedChildrenRef = useRef<ReactNode>(children);
  const retainedHeaderRef = useRef<ReactNode>(integratedHeader);
  const [layout, setLayout] = useState<AnchoredOverlayLayoutResult | null>(null);
  const { openRoot, registerLayer } = useOverlayStack();
  const resolvedSurfaceRole = surfaceRole ?? (parentId ? "nested" : "popover");
  const kind = resolvedSurfaceRole === "nested" ? "nested" : "root";
  const presence = useOverlayPresence(open, kind);
  if (anchor) retainedAnchorRef.current = anchor;
  if (open) {
    retainedChildrenRef.current = children;
    retainedHeaderRef.current = integratedHeader;
  }
  const renderedAnchor = anchor ?? retainedAnchorRef.current;
  const renderedChildren = open ? children : retainedChildrenRef.current;
  const renderedHeader = open ? integratedHeader : retainedHeaderRef.current;
  const integratedAnchor = renderedHeader !== undefined;

  useLayoutEffect(() => {
    // The integrated header replaces the trigger. Keep that trigger painted
    // until the portal has a measured, visible surface to take its place.
    onPresenceChange?.(presence.present && (!integratedAnchor || layout !== null));
  }, [integratedAnchor, layout, onPresenceChange, presence.present]);

  useLayoutEffect(() => {
    surfaceRef.current = presence.present ? document.getElementById(id) : null;
    if (!presence.present) {
      autoFocusCompletedRef.current = false;
      setLayout(null);
      retainedAnchorRef.current = null;
      retainedChildrenRef.current = null;
      retainedHeaderRef.current = undefined;
    }
    return () => {
      surfaceRef.current = null;
    };
  }, [id, presence.present]);

  useOverlayFocusTrap(open && presence.present && layout !== null && trapFocus, surfaceRef, { initialFocusRef });

  useLayoutEffect(() => {
    if (!open || !presence.present || !autoFocus) {
      autoFocusCompletedRef.current = false;
      return;
    }
    if (!layout || autoFocusCompletedRef.current) return;
    const surface = surfaceRef.current;
    const target = initialFocusRef?.current;
    if (!surface || !target || !surface.contains(target)) return;
    autoFocusCompletedRef.current = true;
    target.focus();
  }, [autoFocus, initialFocusRef, layout, open, presence.present]);

  useEffect(() => {
    if (!open || !presence.present || autoFocus || !initialFocusRef) return;
    const trigger =
      typeof HTMLElement !== "undefined" && anchor instanceof HTMLElement
        ? anchor
        : null;
    if (!trigger) return;

    const handOffTriggerTab = (event: KeyboardEvent) => {
      if (
        event.key !== "Tab" ||
        event.shiftKey ||
        event.defaultPrevented ||
        document.activeElement !== trigger
      ) {
        return;
      }
      const surface = surfaceRef.current;
      const target = initialFocusRef.current;
      if (!surface || !target || !surface.contains(target)) return;
      event.preventDefault();
      target.focus();
    };

    trigger.addEventListener("keydown", handOffTriggerTab);
    return () => trigger.removeEventListener("keydown", handOffTriggerTab);
  }, [anchor, autoFocus, initialFocusRef, open, presence.present]);

  useLayoutEffect(() => {
    if (!open || !presence.present || !anchor) return;
    const surface = surfaceRef.current;
    if (!surface) return;

    if (kind === "root") {
      openRoot(rootId);
    }
    const anchorElement =
      typeof HTMLElement !== "undefined" &&
      anchor instanceof HTMLElement &&
      anchor !== document.body &&
      anchor !== document.documentElement
        ? anchor
        : null;
    const resolvedRestoreFocusTarget =
      restoreFocusTarget !== undefined
        ? (restoreFocusTarget &&
            restoreFocusTarget !== document.body &&
            restoreFocusTarget !== document.documentElement
            ? restoreFocusTarget
            : null)
        : anchorElement;

    return registerLayer({
      id,
      rootId,
      parentId,
      kind,
      trigger: anchorElement,
      restoreFocusTarget: resolvedRestoreFocusTarget,
      surface,
      dismissOnEscape: !busy,
      dismissOnFocusOutside: !busy,
      dismissOnFamilyExit,
      dismissFamilyOnEscape,
      dismissOnOutsidePointer: !busy,
      dismissOnWindowBlur: !busy,
      isDismissLocked,
      restoreFocus: restoreFocus && resolvedRestoreFocusTarget !== null,
      onDismiss
    });
  }, [
    anchor,
    busy,
    dismissOnFamilyExit,
    dismissFamilyOnEscape,
    isDismissLocked,
    id,
    kind,
    onDismiss,
    open,
    openRoot,
    parentId,
    presence.present,
    registerLayer,
    restoreFocus,
    restoreFocusTarget,
    rootId
  ]);

  useLayoutEffect(() => {
    if (!open || !presence.present || !anchor) return;
    const surface = surfaceRef.current;
    if (!surface) return;

    let frame = 0;
    const resolveParentSurface = (): HTMLElement | null => {
      if (kind !== "nested" || !parentId) return null;
      const candidate = document.getElementById(parentId);
      if (!candidate || candidate.dataset.overlayLayerKind === "modal") return null;
      return candidate;
    };
    const measure = () => {
      frame = 0;
      const rawTriggerRect = anchor.getBoundingClientRect();
      const parentSurface = resolveParentSurface();
      const triggerRect = resolveAnchoredTriggerRect(
        rawTriggerRect,
        parentSurface ? parentSurface.getBoundingClientRect() : null,
        placement
      );
      const intrinsicWidth = measureOverlayIntrinsicWidth(surface);
      const surfaceRect = surface.getBoundingClientRect();
      const optionsViewport = surface.querySelector<HTMLElement>(".overlay-scroll-viewport");
      const measuredHeight = integratedAnchor && optionsViewport
        ? triggerRect.height + Math.min(320, optionsViewport.scrollHeight)
        : surfaceRect.height;
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      const viewportMaxWidth = Math.max(
        0,
        viewport.width - OVERLAY_VIEWPORT_GUTTER_PX * 2
      );
      const resolvedMaxWidth =
        maxWidth !== undefined ? Math.min(viewportMaxWidth, Math.max(0, maxWidth)) : viewportMaxWidth;
      const next = resolveAnchoredOverlayLayout({
        trigger: triggerRect,
        overlay: { measuredWidth: intrinsicWidth, height: measuredHeight },
        integratedAnchor,
        viewport,
        preferredPlacement: placement,
        preferredWidth,
        minWidth,
        maxWidth: resolvedMaxWidth,
        offset: resolveOverlayAnchorOffset(anchor, kind === "nested"),
        gutter: OVERLAY_VIEWPORT_GUTTER_PX,
        fitToViewport
      });
      setLayout((current) => layoutUnchanged(current, next) ? current : next);
    };
    const scheduleMeasure = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    const resizeViewport = () => {
      if (frame) cancelAnimationFrame(frame);
      // A window resize can expose the prior anchor position on the next
      // paint, before an observer's deferred update has committed.
      flushSync(measure);
    };
    const handleScroll = (event: Event) => {
      if (event.target instanceof Node && surface.contains(event.target)) return;
      scheduleMeasure();
    };

    const resizeObserver = new ResizeObserver(scheduleMeasure);
    resizeObserver.observe(surface);
    if (integratedAnchor) {
      const content = surface.querySelector(".overlay-scroll-viewport")?.firstElementChild;
      if (content) resizeObserver.observe(content);
    }
    if (typeof HTMLElement !== "undefined" && anchor instanceof HTMLElement) {
      resizeObserver.observe(anchor);
    }
    const parentSurface = resolveParentSurface();
    if (parentSurface) {
      resizeObserver.observe(parentSurface);
    }
    window.addEventListener("resize", resizeViewport);
    window.addEventListener("scroll", handleScroll, true);
    measure();

    return () => {
      if (frame) cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      window.removeEventListener("resize", resizeViewport);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [anchor, fitToViewport, integratedAnchor, kind, maxWidth, minWidth, open, parentId, placement, preferredWidth, presence.present]);

  if (!presence.present || !renderedAnchor) return null;

  const viewportFallbackMaxWidth = Math.max(0, window.innerWidth - OVERLAY_VIEWPORT_GUTTER_PX * 2);
  const fallbackMaxWidth =
    maxWidth !== undefined
      ? Math.min(viewportFallbackMaxWidth, Math.max(0, maxWidth))
      : viewportFallbackMaxWidth;
  const fallbackMaxHeight = Math.max(0, window.innerHeight - OVERLAY_VIEWPORT_GUTTER_PX * 2);
  const style: AnchoredOverlayStyle = {
    position: "fixed",
    left: layout?.left ?? 0,
    top: layout?.top ?? 0,
    maxWidth: layout?.maxWidth ?? fallbackMaxWidth,
    maxHeight: layout?.maxHeight ?? fallbackMaxHeight,
    width: layout?.width,
    "--overlay-anchor-height": `${layout?.anchorHeight ?? 0}px`,
    visibility: layout ? "visible" : "hidden"
  };

  return createPortal(
    <OverlaySurface
      aria-label={ariaLabel}
      aria-busy={busy || undefined}
      aria-hidden={!open || undefined}
      className={className}
      data-overlay-layer-kind={kind}
      data-overlay-placement={layout?.placement ?? placement}
      data-overlay-state={presence.phase}
      data-interactive-pointer-owner={interactivePointerOwner ? "true" : undefined}
      id={id}
      interactive={interactivePointerOwner}
      role={role}
      style={style}
      surfaceRole={resolvedSurfaceRole}
    >
      {renderedHeader}
      <div
        className="overlay-scroll-viewport"
        data-overlay-scroll-viewport="true"
        style={{ maxHeight: integratedAnchor
          ? Math.min(320, Math.max(0, (layout?.maxHeight ?? fallbackMaxHeight) - (layout?.anchorHeight ?? 0)))
          : layout?.maxHeight ?? fallbackMaxHeight }}
      >
        {renderedChildren}
      </div>
    </OverlaySurface>,
    document.body
  );
}
