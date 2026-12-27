import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from "react";
import {
  closeTransientOverlayLayers,
  closeOverlayRoot,
  createOverlayStackState,
  openOverlayRoot,
  overlayLayerZIndexes,
  popOverlayLayer,
  pushOverlayLayer,
  topOverlayLayer,
  unregisterOverlayLayer,
  type OverlayStackState
} from "./overlayStack";
import {
  bindOverlayDismissalListeners,
  resolveOverlayFocusRestoreTarget,
  shouldDismissOverlayLayer,
  shouldRestoreOverlayFocus,
  type OverlayDismissReason
} from "./overlayRuntime";
import {
  createOverlayRegionalBlurController,
  type OverlayPassiveBlurSurface,
  type OverlayRegionalBlurController
} from "./overlayRegionalBlur";
import type {
  OverlayLayerRegistration,
  OverlayRootId,
  OverlayStackApi
} from "./overlayTypes";
import { GlobalTooltipHost } from "./GlobalTooltipHost";
import { resolveOverlayScrollbarOwner } from "./overlayScrollbarOwner";

export const OVERLAY_NON_CLIENT_POINTER_DOWN_EVENT = "mangoo:non-client-pointer-down";

const OverlayStackContext = createContext<OverlayStackApi | null>(null);

interface OverlayFamilyFocusApi {
  isFocusOwnedByLayerAbove: (ownerSurface: HTMLElement, target: Node | null) => boolean;
}

const OverlayFamilyFocusContext = createContext<OverlayFamilyFocusApi | null>(null);

export interface OverlayPassiveBlurApi {
  registerSurface: (
    id: string,
    surface: HTMLElement | null,
    placement?: "below-layers" | "above-layers"
  ) => () => void;
  refreshGeometry: () => void;
}

const OverlayPassiveBlurContext = createContext<OverlayPassiveBlurApi | null>(null);

function isValidFocusOwner(element: HTMLElement | null | undefined): element is HTMLElement {
  return Boolean(
    element &&
    element !== document.body &&
    element !== document.documentElement
  );
}

function targetBelongsToLayer(layer: OverlayLayerRegistration, target: EventTarget | null): boolean {
  if (!(target instanceof Node)) return false;
  const owner = resolveOverlayScrollbarOwner(target) ?? target;
  if (layer.surface?.contains(owner)) return true;
  if (layer.kind === "modal") return false;
  if (!isValidFocusOwner(layer.trigger)) return false;
  return layer.trigger.contains(owner);
}

function restoreLayerFocus(layer: OverlayLayerRegistration, reason: OverlayDismissReason): void {
  if (!shouldRestoreOverlayFocus(layer, reason)) return;
  const focusTarget =
    layer.restoreFocusTarget !== undefined ? layer.restoreFocusTarget : layer.trigger;
  if (!isValidFocusOwner(focusTarget)) return;
  resolveOverlayFocusRestoreTarget(focusTarget, null)?.focus();
}

export function OverlayProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<OverlayStackState>(createOverlayStackState);
  const stateRef = useRef(state);
  const regionalBlurControllerRef = useRef<OverlayRegionalBlurController | null>(null);
  const passiveSurfacesRef = useRef<
    Map<string, { surface: HTMLElement; placement?: "below-layers" | "above-layers" }>
  >(new Map());

  const syncPassiveSurfaces = useCallback(() => {
    const entries: OverlayPassiveBlurSurface[] = [];
    for (const [id, entry] of passiveSurfacesRef.current) {
      entries.push({ id, surface: entry.surface, placement: entry.placement });
    }
    regionalBlurControllerRef.current?.setPassiveSurfaces(entries);
  }, []);

  useLayoutEffect(() => {
    const controller = createOverlayRegionalBlurController(document);
    regionalBlurControllerRef.current = controller;
    controller.setLayers(stateRef.current.layers);
    syncPassiveSurfaces();
    return () => {
      controller.destroy();
      if (regionalBlurControllerRef.current === controller) {
        regionalBlurControllerRef.current = null;
      }
    };
  }, [syncPassiveSurfaces]);

  useLayoutEffect(() => {
    regionalBlurControllerRef.current?.setLayers(state.layers);
    const indexes = overlayLayerZIndexes(state.layers);
    state.layers.forEach((layer, index) => {
      const surface = layer.surface;
      surface?.style.setProperty("--overlay-stack-z-index", String(indexes[index]));
      // A modal's fixed backdrop is its outer stacking context.
      surface?.closest<HTMLElement>(".overlay-modal-backdrop")?.style.setProperty(
        "--overlay-stack-z-index", String(indexes[index])
      );
    });
  }, [state.layers]);

  const commitState = useCallback((next: OverlayStackState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const dismissLayer = useCallback((
    layer: OverlayLayerRegistration,
    reason: OverlayDismissReason
  ): boolean => {
    const current = stateRef.current;
    if (!current.layers.some((item) => item.id === layer.id)) return false;
    if (current.layers.some((item) => item.isDismissLocked?.())) return false;

    let next = popOverlayLayer(current, layer.id);
    if (next.layers.length === 0) {
      next = closeOverlayRoot(next);
    }
    commitState(next);
    for (const descendant of [...current.layers].reverse()) {
      if (descendant !== layer && !next.layers.includes(descendant)) descendant.onDismiss();
    }
    layer.onDismiss();
    if (stateRef.current === next) {
      restoreLayerFocus(layer, reason);
    }
    return true;
  }, [commitState]);

  const openRoot = useCallback((rootId: OverlayRootId) => {
    const current = stateRef.current;
    if (current.activeRootId === rootId) return;
    if (current.layers.some((item) => item.isDismissLocked?.())) return;

    const previousLayers = [...current.layers].reverse();
    commitState(openOverlayRoot(current, rootId));
    for (const layer of previousLayers) {
      layer.onDismiss();
    }
  }, [commitState]);

  const closeRootFamily = useCallback((
    rootId: OverlayRootId | undefined,
    reason: OverlayDismissReason
  ) => {
    const current = stateRef.current;
    if (
      current.activeRootId === null ||
      (rootId !== undefined && current.activeRootId !== rootId)
    ) {
      return;
    }

    const rootLayer = current.layers.find((layer) => layer.kind === "root") ?? null;
    if (current.layers.some((item) => item.isDismissLocked?.())) return;
    const next = closeOverlayRoot(current, rootId);
    commitState(next);
    for (const layer of [...current.layers].reverse()) {
      layer.onDismiss();
    }
    if (rootLayer && stateRef.current === next) {
      restoreLayerFocus(rootLayer, reason);
    }
  }, [commitState]);

  const closeRoot = useCallback((rootId?: OverlayRootId) => {
    closeRootFamily(rootId, "programmatic");
  }, [closeRootFamily]);

  const registerLayer = useCallback((layer: OverlayLayerRegistration) => {
    let next = stateRef.current;
    if (next.activeRootId === null) {
      if (layer.kind === "nested") {
        layer.onDismiss();
        return () => undefined;
      }
      next = openOverlayRoot(next, layer.rootId);
    }
    const registeredState = pushOverlayLayer(next, layer);
    if (registeredState === next) {
      layer.onDismiss();
      return () => undefined;
    }
    commitState(registeredState);

    return () => {
      queueMicrotask(() => {
        const current = stateRef.current;
        const registered = current.layers.find((item) => item.id === layer.id);
        if (registered !== layer) return;

        if (layer.kind === "root") {
          const descendants = current.layers.filter((item) => item !== layer).reverse();
          const cleaned = closeOverlayRoot(current, layer.rootId);
          if (cleaned === current) return;
          commitState(cleaned);
          for (const descendant of descendants) {
            descendant.onDismiss();
          }
          if (stateRef.current === cleaned) {
            restoreLayerFocus(layer, "programmatic");
          }
          return;
        }

        let cleaned = unregisterOverlayLayer(current, layer);
        if (cleaned.layers.length === 0) {
          cleaned = closeOverlayRoot(cleaned);
        }
        commitState(cleaned);
        for (const descendant of [...current.layers].reverse()) {
          if (descendant !== layer && !cleaned.layers.includes(descendant)) descendant.onDismiss();
        }
        restoreLayerFocus(layer, "programmatic");
      });
    };
  }, [commitState]);

  const dismissTop = useCallback((): boolean => {
    const layer = topOverlayLayer(stateRef.current);
    return layer ? dismissLayer(layer, "programmatic") : false;
  }, [dismissLayer]);

  const hasLayers = state.layers.length > 0;

  useEffect(() => {
    if (!hasLayers) return;

    // A focused input can explicitly blur to the document body without a
    // subsequent focusin. Allow nested popups to restore focus first.
    let focusFrame = 0;
    const handleLostFocus = (event: FocusEvent) => {
      const previousTarget = event.target;
      if (event.relatedTarget !== null || !(previousTarget instanceof HTMLElement)) return;
      const layers = stateRef.current.layers;
      const familyIndex = layers.findIndex(item => item.dismissOnFamilyExit);
      if (familyIndex < 0 || !layers.slice(familyIndex).some(item => targetBelongsToLayer(item, event.target))) return;
      const owner = layers[familyIndex];
      cancelAnimationFrame(focusFrame);
      focusFrame = requestAnimationFrame(() => {
        // Chromium also sends a null-target blur when React removes a focused
        // option or a closing child popup. Only a still-live control lost focus.
        if (document.activeElement !== document.body || !previousTarget.isConnected ||
          previousTarget.closest('[aria-hidden="true"], [data-overlay-state="closing"]')) return;
        const registered = stateRef.current.layers.find(item => item.id === owner.id && item.surface === owner.surface);
        if (registered) dismissLayer(registered, "focus-outside");
      });
    };
    document.addEventListener("focusout", handleLostFocus, true);
    const unbind = bindOverlayDismissalListeners({
      documentTarget: document,
      windowTarget: window,
      getVisibilityState: () => document.visibilityState,
      onDismissRequest: (reason, event) => {
        const current = stateRef.current;
        const layer = topOverlayLayer(current);
        if (!layer) return false;

        if (
          reason === "window-blur" ||
          reason === "pagehide" ||
          reason === "visibility-hidden"
        ) {
          const transientLayers = current.layers.filter((item) => item.dismissOnWindowBlur);
          if (current.layers.some((item) => item.isDismissLocked?.())) return false;
          if (transientLayers.length === 0) return false;
          commitState(closeTransientOverlayLayers(current));
          for (const transientLayer of [...transientLayers].reverse()) {
            transientLayer.onDismiss();
          }
          return true;
        }

        if (reason === "outside-pointer" || reason === "focus-outside") {
          // An appearance editor and its portaled color/category controls act as
          // one transient surface. A focus move straight out of a child need
          // not produce a second event for its parent.
          const familyIndex = current.layers.findIndex(item => item.dismissOnFamilyExit);
          if (familyIndex >= 0 && !current.layers.slice(familyIndex).some(item => targetBelongsToLayer(item, event.target))) {
            return dismissLayer(current.layers[familyIndex], reason);
          }
        }
        const targetBelongs = targetBelongsToLayer(layer, event.target);
        if (!shouldDismissOverlayLayer(layer, reason, targetBelongs)) return false;
        return dismissLayer(layer, reason);
      }
    });
    const handleNonClientPointerDown = () => {
      const current = stateRef.current;
      const layer = topOverlayLayer(current);
      if (!layer) return;
      if (current.layers.some((item) => item.isDismissLocked?.())) return;
      if (layer.kind === "modal") {
        if (shouldDismissOverlayLayer(layer, "outside-pointer", false)) {
          dismissLayer(layer, "outside-pointer");
        }
        return;
      }
      const familyIndex = current.layers.findIndex((item) => item.dismissOnFamilyExit);
      if (familyIndex >= 0) {
        dismissLayer(current.layers[familyIndex], "outside-pointer");
        return;
      }
      const dismissibleNonModal = current.layers.find(
        (item) => item.kind !== "modal" && item.dismissOnOutsidePointer
      );
      if (dismissibleNonModal) {
        dismissLayer(dismissibleNonModal, "outside-pointer");
      } else if (shouldDismissOverlayLayer(layer, "outside-pointer", false)) {
        dismissLayer(layer, "outside-pointer");
      }
    };
    window.addEventListener(OVERLAY_NON_CLIENT_POINTER_DOWN_EVENT, handleNonClientPointerDown);
    return () => {
      cancelAnimationFrame(focusFrame);
      document.removeEventListener("focusout", handleLostFocus, true);
      unbind();
      window.removeEventListener(OVERLAY_NON_CLIENT_POINTER_DOWN_EVENT, handleNonClientPointerDown);
    };
  }, [commitState, dismissLayer, hasLayers]);

  const api = useMemo<OverlayStackApi>(() => ({
    activeRootId: state.activeRootId,
    openRoot,
    closeRoot,
    isRootOpen: (rootId) => state.activeRootId === rootId,
    registerLayer,
    dismissTop,
    getContainingLayer: (trigger) => {
      const layer = [...stateRef.current.layers].reverse().find(
        (candidate) => candidate.surface?.contains(trigger)
      );
      return layer ? { id: layer.id, rootId: layer.rootId } : null;
    }
  }), [closeRoot, dismissTop, openRoot, registerLayer, state.activeRootId]);

  const familyFocusApi = useMemo<OverlayFamilyFocusApi>(() => ({
    isFocusOwnedByLayerAbove: (ownerSurface, target) => {
      if (target === null) return false;
      const current = stateRef.current;
      const ownerIndex = current.layers.findIndex(
        (layer) => layer.surface === ownerSurface
      );
      if (ownerIndex < 0) return false;
      const owner = current.layers[ownerIndex];
      return current.layers.slice(ownerIndex + 1).some((layer) => (
        layer.rootId === owner.rootId && Boolean(layer.surface?.contains(target))
      ));
    }
  }), []);

  const passiveBlurApi = useMemo<OverlayPassiveBlurApi>(() => ({
    registerSurface: (id, surface, placement = "below-layers") => {
      if (surface) {
        passiveSurfacesRef.current.set(id, { surface, placement });
      } else {
        passiveSurfacesRef.current.delete(id);
      }
      syncPassiveSurfaces();
      return () => {
        if (!surface || passiveSurfacesRef.current.get(id)?.surface === surface) {
          passiveSurfacesRef.current.delete(id);
          syncPassiveSurfaces();
        }
      };
    },
    refreshGeometry: () => {
      regionalBlurControllerRef.current?.scheduleRefresh();
    }
  }), [syncPassiveSurfaces]);

  return (
    <OverlayPassiveBlurContext.Provider value={passiveBlurApi}>
      <OverlayFamilyFocusContext.Provider value={familyFocusApi}>
        <OverlayStackContext.Provider value={api}>
          {children}
          <GlobalTooltipHost />
        </OverlayStackContext.Provider>
      </OverlayFamilyFocusContext.Provider>
    </OverlayPassiveBlurContext.Provider>
  );
}

export function useOverlayStack(): OverlayStackApi {
  const value = useContext(OverlayStackContext);
  if (!value) {
    throw new Error("useOverlayStack must be used within OverlayProvider");
  }
  return value;
}

export function useOverlayFamilyFocus(): OverlayFamilyFocusApi {
  const value = useOptionalOverlayFamilyFocus();
  if (!value) {
    throw new Error("useOverlayFamilyFocus must be used within OverlayProvider");
  }
  return value;
}

/** Optional family coordination for independently usable focus primitives. */
export function useOptionalOverlayFamilyFocus(): OverlayFamilyFocusApi | null {
  return useContext(OverlayFamilyFocusContext);
}

/** Optional passive regional-blur coordination for non-modal floating chrome. */
export function useOptionalOverlayPassiveBlur(): OverlayPassiveBlurApi | null {
  return useContext(OverlayPassiveBlurContext);
}
