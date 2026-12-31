import type { OverlayLayerRegistration } from "./overlayTypes";

export type OverlayDismissReason =
  | "escape"
  | "outside-pointer"
  | "focus-outside"
  | "window-blur"
  | "pagehide"
  | "visibility-hidden"
  | "programmatic";

export interface OverlayFocusTargetState {
  isConnected: boolean;
  getAttribute(name: string): string | null;
  matches(selector: string): boolean;
}

export function shouldDismissOverlayLayer(
  layer: OverlayLayerRegistration,
  reason: OverlayDismissReason,
  targetBelongsToLayer = false
): boolean {
  switch (reason) {
    case "escape":
      return layer.dismissOnEscape;
    case "outside-pointer":
      return layer.dismissOnOutsidePointer && !targetBelongsToLayer;
    case "focus-outside":
      return layer.kind !== "modal" && layer.dismissOnFocusOutside && !targetBelongsToLayer;
    case "window-blur":
    case "pagehide":
    case "visibility-hidden":
      return layer.dismissOnWindowBlur;
    case "programmatic":
      return true;
  }
}

export function resolveOverlayDismissTarget(
  layers: readonly OverlayLayerRegistration[],
  reason: OverlayDismissReason,
  targetBelongs: (layer: OverlayLayerRegistration) => boolean
): OverlayLayerRegistration | null {
  if (layers.length === 0) return null;
  const topLayer = layers[layers.length - 1];

  if (reason === "outside-pointer" || reason === "focus-outside") {
    if (topLayer.kind === "modal") {
      return shouldDismissOverlayLayer(topLayer, reason, targetBelongs(topLayer)) ? topLayer : null;
    }
    if (!shouldDismissOverlayLayer(topLayer, reason, targetBelongs(topLayer))) {
      return null;
    }
    let chainStart = 0;
    for (let index = layers.length - 1; index >= 0; index -= 1) {
      if (layers[index].kind === "modal") {
        chainStart = index + 1;
        break;
      }
    }
    let targetIndex = layers.length - 1;
    while (targetIndex > chainStart) {
      const parent = layers[targetIndex - 1];
      if (targetBelongs(parent)) break;
      if (!shouldDismissOverlayLayer(parent, reason, false)) break;
      targetIndex -= 1;
    }
    return layers[targetIndex];
  }

  if (reason === "escape") {
    if (!shouldDismissOverlayLayer(topLayer, "escape", false)) return null;
    if (topLayer.kind === "modal") return topLayer;
    let chainStart = 0;
    for (let index = layers.length - 1; index >= 0; index -= 1) {
      if (layers[index].kind === "modal") {
        chainStart = index + 1;
        break;
      }
    }
    for (let index = layers.length - 1; index >= chainStart; index -= 1) {
      const candidate = layers[index];
      if (!shouldDismissOverlayLayer(candidate, "escape", false)) break;
      if (candidate.dismissFamilyOnEscape) return candidate;
    }
    return topLayer;
  }

  return shouldDismissOverlayLayer(topLayer, reason, targetBelongs(topLayer)) ? topLayer : null;
}

export function shouldRestoreOverlayFocus(
  layer: OverlayLayerRegistration,
  reason: OverlayDismissReason
): boolean {
  return layer.restoreFocus && reason !== "focus-outside";
}

export function canRestoreOverlayFocus(target: OverlayFocusTargetState): boolean {
  return target.isConnected &&
    !target.matches(":disabled") &&
    !target.matches(
      '[aria-hidden="true"], [aria-hidden="true"] *, ' +
      '[data-overlay-state="closing"], [data-overlay-state="closing"] *'
    ) &&
    target.getAttribute("aria-disabled")?.toLocaleLowerCase() !== "true";
}

export function resolveOverlayFocusRestoreTarget<T extends OverlayFocusTargetState>(
  requested: T | null | undefined,
  fallback: T | null | undefined
): T | null {
  if (requested && canRestoreOverlayFocus(requested)) return requested;
  return fallback && canRestoreOverlayFocus(fallback) ? fallback : null;
}

export interface BindOverlayDismissalListenersInput {
  documentTarget: EventTarget;
  windowTarget: EventTarget;
  getVisibilityState: () => DocumentVisibilityState;
  onDismissRequest: (reason: OverlayDismissReason, event: Event) => boolean;
}

export function bindOverlayDismissalListeners({
  documentTarget,
  windowTarget,
  getVisibilityState,
  onDismissRequest
}: BindOverlayDismissalListenersInput): () => void {
  const handlePointerDown = (event: Event) => {
    onDismissRequest("outside-pointer", event);
  };
  const handleFocusIn = (event: Event) => {
    onDismissRequest("focus-outside", event);
  };
  const handleKeyDown = (event: Event) => {
    if ((event as KeyboardEvent).key !== "Escape") return;
    if (onDismissRequest("escape", event)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const handleWindowBlur = (event: Event) => {
    onDismissRequest("window-blur", event);
  };
  const handlePageHide = (event: Event) => {
    onDismissRequest("pagehide", event);
  };
  const handleVisibilityChange = (event: Event) => {
    if (getVisibilityState() === "hidden") {
      onDismissRequest("visibility-hidden", event);
    }
  };

  documentTarget.addEventListener("pointerdown", handlePointerDown, true);
  documentTarget.addEventListener("focusin", handleFocusIn, true);
  documentTarget.addEventListener("keydown", handleKeyDown);
  documentTarget.addEventListener("visibilitychange", handleVisibilityChange);
  windowTarget.addEventListener("blur", handleWindowBlur);
  windowTarget.addEventListener("pagehide", handlePageHide);

  return () => {
    documentTarget.removeEventListener("pointerdown", handlePointerDown, true);
    documentTarget.removeEventListener("focusin", handleFocusIn, true);
    documentTarget.removeEventListener("keydown", handleKeyDown);
    documentTarget.removeEventListener("visibilitychange", handleVisibilityChange);
    windowTarget.removeEventListener("blur", handleWindowBlur);
    windowTarget.removeEventListener("pagehide", handlePageHide);
  };
}
