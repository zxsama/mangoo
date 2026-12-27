import {
  NESTED_OVERLAY_OFFSET_PX,
  ROOT_OVERLAY_OFFSET_PX,
  type OverlayAnchor,
  type OverlayPlacement,
  type OverlayPositionResult,
  type OverlayRect,
  type OverlaySize,
  type OverlayViewport,
  type OverlayVirtualAnchor
} from "./overlayTypes.ts";

const pointOverlayAnchors = new WeakSet<OverlayVirtualAnchor>();

export interface ResolveOverlayPositionInput {
  trigger: OverlayRect;
  overlay: OverlaySize;
  viewport: OverlayViewport;
  preferredPlacement: OverlayPlacement;
  offset: number;
  gutter: number;
  /** Allow the surface to shift within both viewport gutters as its content grows. */
  fitToViewport?: boolean;
}

export interface ResolveOverlayWidthInput {
  measuredWidth: number;
  preferredWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  viewportWidth: number;
  gutter: number;
}

function resolveOverlayMaxWidth({
  maxWidth,
  viewportWidth,
  gutter
}: Pick<ResolveOverlayWidthInput, "maxWidth" | "viewportWidth" | "gutter">): number {
  const safeViewportWidth = Math.max(0, viewportWidth - gutter * 2);
  return Math.min(safeViewportWidth, Math.max(0, maxWidth ?? safeViewportWidth));
}

export function resolveOverlayWidth(input: ResolveOverlayWidthInput): number {
  const maxWidth = resolveOverlayMaxWidth(input);
  const minWidth = Math.min(Math.max(0, input.minWidth ?? 0), maxWidth);
  const requestedWidth = Math.max(0, input.preferredWidth ?? input.measuredWidth);
  return Math.min(Math.max(requestedWidth, minWidth), maxWidth);
}

export function resolveOverlayAnchorOffset(anchor: OverlayAnchor, nested: boolean): number {
  if (nested) return NESTED_OVERLAY_OFFSET_PX;
  return pointOverlayAnchors.has(anchor as OverlayVirtualAnchor)
    ? 0
    : ROOT_OVERLAY_OFFSET_PX;
}

export function resolveAnchoredTriggerRect(
  trigger: OverlayRect,
  parentSurface: OverlayRect | null,
  placement: OverlayPlacement
): OverlayRect {
  if (!parentSurface || (placement !== "right-start" && placement !== "left-start")) {
    return trigger;
  }
  const left = Math.min(trigger.left, parentSurface.left);
  const right = Math.max(trigger.right, parentSurface.right);
  return {
    left,
    top: trigger.top,
    right,
    bottom: trigger.bottom,
    width: Math.max(0, right - left),
    height: trigger.height
  };
}

export function pointOverlayAnchor(x: number, y: number): OverlayVirtualAnchor {
  const value: OverlayRect = {
    left: x,
    top: y,
    right: x,
    bottom: y,
    width: 0,
    height: 0
  };
  const anchor = { getBoundingClientRect: () => value };
  pointOverlayAnchors.add(anchor);
  return anchor;
}

export interface ResolveAnchoredOverlayLayoutInput {
  integratedAnchor?: boolean;
  trigger: OverlayRect;
  overlay: { measuredWidth: number; height: number };
  viewport: OverlayViewport;
  preferredPlacement: OverlayPlacement;
  preferredWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  offset: number;
  gutter: number;
  fitToViewport?: boolean;
}

export interface AnchoredOverlayLayoutResult extends OverlayPositionResult {
  width: number;
  anchorHeight: number;
}

export function resolveAnchoredOverlayLayout(
  input: ResolveAnchoredOverlayLayoutInput
): AnchoredOverlayLayoutResult {
  const widthInput = {
    measuredWidth: input.overlay.measuredWidth,
    preferredWidth: input.integratedAnchor ? input.trigger.width : input.preferredWidth,
    minWidth: input.minWidth,
    maxWidth: input.maxWidth,
    viewportWidth: input.viewport.width,
    gutter: input.gutter
  };
  const width = resolveOverlayWidth(widthInput);
  const position = resolveOverlayPosition({
    trigger: input.trigger,
    overlay: { width, height: input.overlay.height },
    viewport: input.viewport,
    preferredPlacement: input.preferredPlacement,
    offset: input.integratedAnchor ? -input.trigger.height : input.offset,
    gutter: input.gutter,
    fitToViewport: input.fitToViewport
  });
  return {
    ...position,
    maxWidth: resolveOverlayMaxWidth(widthInput),
    width,
    anchorHeight: input.trigger.height
  };
}

export function resolveOverlayPosition(
  input: ResolveOverlayPositionInput
): OverlayPositionResult {
  const { trigger, overlay, viewport, offset, gutter } = input;
  const maxWidth = Math.max(0, viewport.width - gutter * 2);
  const availableBelow = viewport.height - gutter - trigger.bottom - offset;
  const availableAbove = trigger.top - gutter - offset;
  const availableRight = viewport.width - gutter - trigger.right - offset;
  const availableLeft = trigger.left - gutter - offset;
  let placement = input.preferredPlacement;

  if (placement.startsWith("bottom") && overlay.height > availableBelow && availableAbove > availableBelow) {
    placement = placement === "bottom-end" ? "top-end" : "top-start";
  } else if (placement.startsWith("top") && overlay.height > availableAbove && availableBelow > availableAbove) {
    placement = placement === "top-end" ? "bottom-end" : "bottom-start";
  } else if (placement === "right-start" && overlay.width > availableRight && availableLeft > availableRight) {
    placement = "left-start";
  } else if (placement === "left-start" && overlay.width > availableLeft && availableRight > availableLeft) {
    placement = "right-start";
  }

  const isTop = placement.startsWith("top");
  const isBottom = placement.startsWith("bottom");
  const isEnd = placement.endsWith("end");
  const rawLeft = placement === "right-start"
    ? trigger.right + offset
    : placement === "left-start"
      ? trigger.left - overlay.width - offset
      : isEnd
        ? trigger.right - overlay.width
        : trigger.left;
  const rawTop = isTop
    ? trigger.top - overlay.height - offset
    : isBottom
      ? trigger.bottom + offset
      : trigger.top;
  const left = Math.min(
    Math.max(gutter, rawLeft),
    Math.max(gutter, viewport.width - gutter - Math.min(overlay.width, maxWidth))
  );
  const isSidePlacement = placement === "left-start" || placement === "right-start";
  const sideOverlayHeight = Math.min(overlay.height, Math.max(0, viewport.height - gutter * 2));
  // A menu taller than the space on either side of its anchor (a context
  // menu opened mid-window) slides to fit the viewport rather than being cut
  // off behind an internal scroll: it may then overlap the anchor point.
  const fitsNeitherSide = input.fitToViewport === true && !isSidePlacement
    && overlay.height > Math.max(availableAbove, availableBelow)
    && overlay.height <= viewport.height - gutter * 2;
  const top = isSidePlacement || fitsNeitherSide
    ? Math.min(
        Math.max(gutter, fitsNeitherSide ? viewport.height - gutter - overlay.height : rawTop),
        Math.max(gutter, viewport.height - gutter - (fitsNeitherSide ? overlay.height : sideOverlayHeight))
      )
    : Math.max(gutter, rawTop);
  // A side panel with changing search results can grow upward. Capping it
  // at the space below its current top would lock it to its filtered height.
  const heightOrigin = isSidePlacement && input.fitToViewport ? gutter : top;
  const maxHeight = Math.max(
    0,
    fitsNeitherSide
      ? viewport.height - top - gutter
      : placement.startsWith("top")
        ? trigger.top - offset - gutter
        : placement.startsWith("bottom")
          ? viewport.height - trigger.bottom - offset - gutter
          : viewport.height - heightOrigin - gutter
  );

  return { left, top, maxWidth, maxHeight, placement };
}
