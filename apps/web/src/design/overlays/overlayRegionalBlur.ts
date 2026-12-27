import {
  buildOverlayRegionalBlurPlans,
  type OverlayRegionalBlurPlan,
  type OverlayRegionalLayerGeometry,
  type OverlayRegionalMask,
  type OverlayRegionalRect,
  type OverlayRegionalTargetGeometry
} from "./overlayRegionalBlurPlan";
import type { OverlayLayerKind, OverlayLayerRegistration } from "./overlayTypes";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const APP_ROOT_TARGET_ID = "app-root";
const SOLID_FALLBACK_FILL = "--overlay-solid-fallback-fill";
const ROUNDED_MASK_SIGMA_RATIO = 0.54;
const ROUNDED_MASK_PILL_SIGMA_RATIO = 0.7;
const ROUNDED_MASK_ALPHA_SLOPE = 16;
const MAX_SHADOW_OUTSET_PX = 256;
let controllerSequence = 0;

function approxErf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const poly =
    (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t +
      0.254829592) *
    t;
  return sign * (1 - poly * Math.exp(-ax * ax));
}

export interface OverlayPassiveBlurSurface {
  id: string;
  surface: HTMLElement | null;
  placement?: "below-layers" | "above-layers";
}

export interface OverlayRegionalBlurController {
  setLayers(layers: readonly OverlayLayerRegistration[]): void;
  setPassiveSurfaces(surfaces: readonly OverlayPassiveBlurSurface[]): void;
  scheduleRefresh(): void;
  destroy(): void;
}

interface OverlayRegionalFilterOutset {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const ZERO_FILTER_OUTSET: OverlayRegionalFilterOutset = {
  left: 0,
  top: 0,
  right: 0,
  bottom: 0
};

interface RegionalTarget extends OverlayRegionalTargetGeometry {
  element: HTMLElement;
  filterOutset: OverlayRegionalFilterOutset;
}

interface PreparedRegionalFilter {
  filterId: string;
  plan: OverlayRegionalBlurPlan;
  target: RegionalTarget;
}

function toRegionalRect(rect: DOMRect): OverlayRegionalRect {
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height
  };
}

function cssNumber(value: string, fallback: number): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function splitTopLevelCommas(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  const tail = value.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseBoxShadowOutset(boxShadow: string): OverlayRegionalFilterOutset {
  if (!boxShadow || boxShadow === "none") return ZERO_FILTER_OUTSET;
  let left = 0;
  let top = 0;
  let right = 0;
  let bottom = 0;
  for (const layer of splitTopLevelCommas(boxShadow)) {
    if (!layer || /\binset\b/i.test(layer)) continue;
    const withoutFunctions = layer.replace(/[a-z-]+\([^)]*\)/gi, " ");
    const lengths = [...withoutFunctions.matchAll(/(-?\d*\.?\d+)(?:px)?\b/gi)]
      .map((match) => Number.parseFloat(match[1]))
      .filter((number) => Number.isFinite(number));
    if (lengths.length < 2) continue;
    const [offsetX, offsetY, blur = 0, spread = 0] = lengths;
    const blurPad = Math.ceil(Math.max(0, blur) * 2 + Math.max(0, spread));
    left = Math.max(left, blurPad - offsetX);
    right = Math.max(right, blurPad + offsetX);
    top = Math.max(top, blurPad - offsetY);
    bottom = Math.max(bottom, blurPad + offsetY);
  }
  const clamp = (value: number) =>
    Math.min(MAX_SHADOW_OUTSET_PX, Math.max(0, Math.ceil(value)));
  return {
    left: clamp(left),
    top: clamp(top),
    right: clamp(right),
    bottom: clamp(bottom)
  };
}

function setAttributes(element: Element, attributes: Record<string, string | number>): void {
  for (const [name, value] of Object.entries(attributes)) {
    element.setAttribute(name, String(value));
  }
}

function isFullTargetPlan(plan: OverlayRegionalBlurPlan): boolean {
  if (plan.masks.length !== 1) return false;
  const [mask] = plan.masks;
  return (
    mask.left === 0 &&
    mask.top === 0 &&
    mask.width === plan.targetRect.width &&
    mask.height === plan.targetRect.height
  );
}

function svgElement<K extends keyof SVGElementTagNameMap>(
  ownerDocument: Document,
  name: K
): SVGElementTagNameMap[K] {
  return ownerDocument.createElementNS(SVG_NAMESPACE, name);
}

function maskPrimitiveBounds(mask: OverlayRegionalMask, sigma: number) {
  const expansion = sigma * 3;
  return {
    x: mask.left - expansion,
    y: mask.top - expansion,
    width: mask.width + expansion * 2,
    height: mask.height + expansion * 2
  };
}

function appendRoundedMaskPrimitives(
  ownerDocument: Document,
  filter: SVGFilterElement,
  plan: OverlayRegionalBlurPlan
): string {
  const maskResults = plan.masks.map((mask, index) => {
    const sourceResult = `regional-mask-${index}-source`;
    const flood = svgElement(ownerDocument, "feFlood");
    setAttributes(flood, {
      x: mask.left,
      y: mask.top,
      width: mask.width,
      height: mask.height,
      "flood-color": "white",
      "flood-opacity": 1,
      result: sourceResult,
      "data-overlay-regional-mask-primitive": "true"
    });
    filter.append(flood);
    if (mask.radius <= 0) return sourceResult;

    const minDim = Math.min(mask.width, mask.height);
    const pillRatio = minDim > 0 ? Math.min(1, (mask.radius * 2) / minDim) : 0;
    const pillBlend = Math.max(0, Math.min(1, (pillRatio - 0.5) / 0.5));
    const sigmaRatio =
      ROUNDED_MASK_SIGMA_RATIO +
      (ROUNDED_MASK_PILL_SIGMA_RATIO - ROUNDED_MASK_SIGMA_RATIO) * pillBlend * pillBlend;
    const maskSigma = mask.radius * sigmaRatio;
    const bounds = maskPrimitiveBounds(mask, maskSigma);
    const softenedResult = `regional-mask-${index}-softened`;
    const softened = svgElement(ownerDocument, "feGaussianBlur");
    setAttributes(softened, {
      in: sourceResult,
      stdDeviation: maskSigma,
      edgeMode: "none",
      ...bounds,
      result: softenedResult,
      "data-overlay-regional-mask-rounding": "true"
    });

    const roundedUnclippedResult = `regional-mask-${index}-rounded`;
    const rounded = svgElement(ownerDocument, "feComponentTransfer");
    setAttributes(rounded, { in: softenedResult, ...bounds, result: roundedUnclippedResult });
    const alpha = svgElement(ownerDocument, "feFuncA");
    const centerAlpha = pillBlend > 0
      ? approxErf(minDim / (2 * Math.SQRT2 * maskSigma))
      : 1;
    const alphaThreshold = 0.5 * centerAlpha;
    setAttributes(alpha, {
      type: "linear",
      slope: ROUNDED_MASK_ALPHA_SLOPE,
      intercept: 0.5 - ROUNDED_MASK_ALPHA_SLOPE * alphaThreshold
    });
    rounded.append(alpha);
    const clippedResult = `regional-mask-${index}-clipped`;
    const clipped = svgElement(ownerDocument, "feComposite");
    setAttributes(clipped, {
      in: roundedUnclippedResult,
      in2: sourceResult,
      operator: "in",
      result: clippedResult
    });
    filter.append(softened, rounded, clipped);
    return clippedResult;
  });

  if (maskResults.length === 1) return maskResults[0];
  const mergedResult = "regional-mask-union";
  const union = svgElement(ownerDocument, "feMerge");
  union.setAttribute("result", mergedResult);
  for (const input of maskResults) {
    const node = svgElement(ownerDocument, "feMergeNode");
    node.setAttribute("in", input);
    union.append(node);
  }
  filter.append(union);
  return mergedResult;
}

function buildFilterElement(
  ownerDocument: Document,
  prepared: PreparedRegionalFilter,
  sigma: number,
  saturation: number
): SVGFilterElement {
  const { filterId, plan, target } = prepared;
  const outset = target.filterOutset;
  const filterX = -outset.left;
  const filterY = -outset.top;
  const filterWidth = plan.targetRect.width + outset.left + outset.right;
  const filterHeight = plan.targetRect.height + outset.top + outset.bottom;
  const filter = svgElement(ownerDocument, "filter");
  setAttributes(filter, {
    id: filterId,
    x: filterX,
    y: filterY,
    width: filterWidth,
    height: filterHeight,
    filterUnits: "userSpaceOnUse",
    primitiveUnits: "userSpaceOnUse",
    "color-interpolation-filters": "sRGB",
    "data-overlay-regional-blur-target": plan.targetId,
    "data-overlay-regional-full-target": isFullTargetPlan(plan) ? "true" : "false",
    "data-overlay-regional-mask-count": plan.masks.length
  });

  const blur = svgElement(ownerDocument, "feGaussianBlur");
  setAttributes(blur, {
    in: "SourceGraphic",
    stdDeviation: sigma,
    edgeMode: "duplicate",
    x: plan.blurBounds.left,
    y: plan.blurBounds.top,
    width: plan.blurBounds.width,
    height: plan.blurBounds.height,
    result: "blurred"
  });

  const saturated = svgElement(ownerDocument, "feColorMatrix");
  setAttributes(saturated, {
    in: "blurred",
    type: "saturate",
    values: saturation,
    x: plan.blurBounds.left,
    y: plan.blurBounds.top,
    width: plan.blurBounds.width,
    height: plan.blurBounds.height,
    result: "saturated"
  });

  filter.append(blur, saturated);
  const maskResult = appendRoundedMaskPrimitives(ownerDocument, filter, plan);

  const blurredInside = svgElement(ownerDocument, "feComposite");
  setAttributes(blurredInside, {
    in: "saturated",
    in2: maskResult,
    operator: "in",
    result: "blurred-inside"
  });

  const clearOutside = svgElement(ownerDocument, "feComposite");
  setAttributes(clearOutside, {
    in: "SourceGraphic",
    in2: maskResult,
    operator: "out",
    x: filterX,
    y: filterY,
    width: filterWidth,
    height: filterHeight,
    result: "clear-outside"
  });

  const merge = svgElement(ownerDocument, "feComposite");
  setAttributes(merge, {
    in: "blurred-inside",
    in2: "clear-outside",
    operator: "arithmetic",
    x: filterX,
    y: filterY,
    width: filterWidth,
    height: filterHeight,
    k1: 0,
    k2: 1,
    k3: 1,
    k4: 0
  });

  filter.append(blurredInside, clearOutside, merge);
  return filter;
}

function stableSurfaceRect(
  element: HTMLElement,
  view: Window,
  style = view.getComputedStyle(element)
): OverlayRegionalRect {
  const rect = element.getBoundingClientRect();
  const transform = style.transform;
  if (!transform || transform === "none") return toRegionalRect(rect);
  try {
    const matrix = new DOMMatrixReadOnly(transform);
    const axisAligned = Math.abs(matrix.m12) < 0.001 && Math.abs(matrix.m21) < 0.001;
    if (axisAligned && matrix.m11 > 0.001 && matrix.m22 > 0.001) {
      const width = rect.width / matrix.m11;
      const height = rect.height / matrix.m22;
      const [originXValue = "0", originYValue = "0"] = style.transformOrigin.split(/\s+/);
      const originX = cssNumber(originXValue, width / 2);
      const originY = cssNumber(originYValue, height / 2);
      const left = rect.left - matrix.m41 - originX * (1 - matrix.m11);
      const top = rect.top - matrix.m42 - originY * (1 - matrix.m22);
      return {
        left,
        top,
        right: left + width,
        bottom: top + height,
        width,
        height
      };
    }
    return {
      left: rect.left - matrix.m41,
      top: rect.top - matrix.m42,
      right: rect.right - matrix.m41,
      bottom: rect.bottom - matrix.m42,
      width: rect.width,
      height: rect.height
    };
  } catch {
    return toRegionalRect(rect);
  }
}

export function createOverlayRegionalBlurController(
  ownerDocument: Document
): OverlayRegionalBlurController {
  const view = ownerDocument.defaultView;
  if (!view) {
    return {
      setLayers: () => undefined,
      setPassiveSurfaces: () => undefined,
      scheduleRefresh: () => undefined,
      destroy: () => undefined
    };
  }
  const runtimeView = view;

  const sequence = ++controllerSequence;
  let currentLayers: readonly OverlayLayerRegistration[] = [];
  let currentPassiveSurfaces: readonly OverlayPassiveBlurSurface[] = [];
  let destroyed = false;
  let scheduledFrame = 0;
  let filterRevision = 0;
  let installedSignature: string | null = null;
  let definitions: SVGSVGElement | null = null;
  let scrollListening = false;
  const previousInlineFilters = new Map<HTMLElement, string>();
  const observedSurfaces = new Set<HTMLElement>();
  const elementIds = new WeakMap<HTMLElement, number>();
  let nextElementId = 0;

  const allBlurLayers = (): Array<{
    id: string;
    kind: OverlayLayerKind;
    surface: HTMLElement | null;
  }> => {
    const belowPassive: Array<{
      id: string;
      kind: OverlayLayerKind;
      surface: HTMLElement | null;
    }> = [];
    const abovePassive: Array<{
      id: string;
      kind: OverlayLayerKind;
      surface: HTMLElement | null;
    }> = [];
    for (const entry of currentPassiveSurfaces) {
      const layer = {
        id: `passive:${entry.id}`,
        kind: "root" as const,
        surface: entry.surface
      };
      if (entry.placement === "above-layers") {
        abovePassive.push(layer);
      } else {
        belowPassive.push(layer);
      }
    }
    return [...belowPassive, ...currentLayers, ...abovePassive];
  };

  const elementIdentity = (element: HTMLElement): number => {
    const existing = elementIds.get(element);
    if (existing !== undefined) return existing;
    const identity = ++nextElementId;
    elementIds.set(element, identity);
    return identity;
  };

  const restoreTarget = (target: HTMLElement) => {
    const previous = previousInlineFilters.get(target);
    if (previous === undefined) return;
    target.style.filter = previous;
    target.removeAttribute("data-overlay-regional-blur");
    previousInlineFilters.delete(target);
  };

  const clearAppliedFilters = () => {
    for (const target of [...previousInlineFilters.keys()]) restoreTarget(target);
    definitions?.remove();
    definitions = null;
    installedSignature = null;
  };

  const resizeObserver = typeof view.ResizeObserver === "function"
    ? new view.ResizeObserver(() => scheduleRefresh())
    : null;
  const rootMutationObserver = typeof view.MutationObserver === "function"
    ? new view.MutationObserver(() => refreshImmediately())
    : null;
  const surfaceMutationObserver = typeof view.MutationObserver === "function"
    ? new view.MutationObserver(() => refreshImmediately())
    : null;
  const reducedTransparency = view.matchMedia?.("(prefers-reduced-transparency: reduce)") ?? null;

  const handleGeometrySettled = (event?: Event) => {
    if (event?.currentTarget instanceof HTMLElement && event.target !== event.currentTarget) return;
    refreshImmediately();
  };

  const handleWindowResize = () => scheduleRefresh();

  const handleScroll = (event: Event) => {
    const layers = allBlurLayers();
    if (layers.length === 0 && previousInlineFilters.size === 0) {
      return;
    }
    if (
      event.target instanceof Node &&
      layers.some((layer) => layer.surface?.contains(event.target as Node))
    ) {
      return;
    }
    scheduleRefresh();
  };

  const syncScrollListener = (active: boolean) => {
    if (active === scrollListening) return;
    scrollListening = active;
    if (active) {
      view.addEventListener("scroll", handleScroll, { capture: true, passive: true });
    } else {
      view.removeEventListener("scroll", handleScroll, true);
    }
  };

  const cancelScheduledFrame = () => {
    if (scheduledFrame) view.cancelAnimationFrame(scheduledFrame);
    scheduledFrame = 0;
  };

  function scheduleRefresh(): void {
    if (destroyed || scheduledFrame) return;
    scheduledFrame = runtimeView.requestAnimationFrame(() => {
      scheduledFrame = 0;
      refreshImmediately();
    });
  }

  const regionalFilterSupported = () => (
    typeof view.CSS?.supports === "function" &&
    view.CSS.supports("filter", 'url("#mangoo-overlay-regional-blur-support")')
  );

  const materialSettings = () => {
    const rootStyle = view.getComputedStyle(ownerDocument.documentElement);
    const rawSaturation =
      rootStyle.getPropertyValue("--glass-dialog-saturation").trim() ||
      rootStyle.getPropertyValue("--glass-center-saturation").trim();
    return {
      fallback: rootStyle.getPropertyValue(SOLID_FALLBACK_FILL).trim() !== "",
      saturation: Math.max(0, cssNumber(rawSaturation, 1)),
      sigma: Math.max(
        0,
        Math.min(128, cssNumber(rootStyle.getPropertyValue("--glass-dialog-blur"), 0))
      )
    };
  };

  const filteringDisabled = (settings = materialSettings()) => (
    settings.sigma <= 0 ||
    settings.fallback ||
    reducedTransparency?.matches === true ||
    !regionalFilterSupported()
  );

  const collectGeometry = () => {
    const appRoot = ownerDocument.getElementById("root");
    if (!(appRoot instanceof view.HTMLElement)) return null;
    const visibleLayers: Array<{
      layer: { id: string; kind: OverlayLayerKind; surface: HTMLElement };
      rect: OverlayRegionalRect;
      style: CSSStyleDeclaration;
    }> = [];
    for (const layer of allBlurLayers()) {
      const surface = layer.surface;
      if (!(surface instanceof view.HTMLElement) || !surface.isConnected) continue;
      const style = view.getComputedStyle(surface);
      if (style.visibility === "hidden" || style.display === "none") continue;
      const rect = stableSurfaceRect(surface, view, style);
      if (
        !Number.isFinite(rect.left) ||
        !Number.isFinite(rect.top) ||
        !Number.isFinite(rect.right) ||
        !Number.isFinite(rect.bottom) ||
        !Number.isFinite(rect.width) ||
        !Number.isFinite(rect.height) ||
        rect.width <= 0 ||
        rect.height <= 0
      ) {
        continue;
      }
      visibleLayers.push({
        layer: { id: layer.id, kind: layer.kind, surface },
        rect,
        style
      });
    }
    if (visibleLayers.length === 0) return null;

    const appRootRect = toRegionalRect(appRoot.getBoundingClientRect());
    if (
      !Number.isFinite(appRootRect.left) ||
      !Number.isFinite(appRootRect.top) ||
      !Number.isFinite(appRootRect.right) ||
      !Number.isFinite(appRootRect.bottom) ||
      appRootRect.width <= 0 ||
      appRootRect.height <= 0
    ) {
      return null;
    }
    const layerGeometry: OverlayRegionalLayerGeometry[] = visibleLayers.map(({ layer, rect, style }) => ({
      id: layer.id,
      kind: layer.kind,
      radius: Math.max(0, cssNumber(style.borderTopLeftRadius, 0)),
      rect
    }));
    const targets: RegionalTarget[] = [{
      id: APP_ROOT_TARGET_ID,
      layerIndex: -1,
      rect: appRootRect,
      element: appRoot,
      filterOutset: ZERO_FILTER_OUTSET
    }];
    for (let index = 0; index < visibleLayers.length - 1; index += 1) {
      const { layer, rect, style } = visibleLayers[index];
      targets.push({
        id: `layer:${layer.id}`,
        layerIndex: index,
        rect,
        element: layer.surface,
        filterOutset: parseBoxShadowOutset(style.boxShadow)
      });
    }
    return { layerGeometry, targets };
  };

  const buildSnapshot = () => {
    const settings = materialSettings();
    if (filteringDisabled(settings)) return null;
    const geometry = collectGeometry();
    if (!geometry) return null;
    const plans = buildOverlayRegionalBlurPlans({
      sigma: settings.sigma,
      targets: geometry.targets,
      layers: geometry.layerGeometry
    });
    if (plans.length === 0) return null;
    const signature = JSON.stringify({
      sigma: settings.sigma,
      saturation: settings.saturation,
      layers: geometry.layerGeometry,
      targets: geometry.targets.map((target) => ({
        id: target.id,
        layerIndex: target.layerIndex,
        rect: target.rect,
        filterOutset: target.filterOutset,
        element: elementIdentity(target.element)
      })),
      plans
    }, (_key, value) => (
      typeof value === "number" ? Number(value.toFixed(3)) : value
    ));
    return { geometry, plans, settings, signature };
  };

  const installPreparedFilters = (
    preparedFilters: readonly PreparedRegionalFilter[],
    sigma: number,
    saturation: number
  ) => {
    const nextDefinitions = svgElement(ownerDocument, "svg");
    setAttributes(nextDefinitions, {
      "aria-hidden": "true",
      "data-overlay-regional-blur-defs": "true",
      focusable: "false",
      width: 0,
      height: 0
    });
    nextDefinitions.style.position = "fixed";
    nextDefinitions.style.pointerEvents = "none";
    const defs = svgElement(ownerDocument, "defs");
    for (const prepared of preparedFilters) {
      defs.append(buildFilterElement(ownerDocument, prepared, sigma, saturation));
    }
    nextDefinitions.append(defs);
    ownerDocument.body.prepend(nextDefinitions);

    const nextTargets = new Set(preparedFilters.map((prepared) => prepared.target.element));
    for (const target of [...previousInlineFilters.keys()]) {
      if (!nextTargets.has(target)) restoreTarget(target);
    }
    for (const prepared of preparedFilters) {
      const { element } = prepared.target;
      if (!previousInlineFilters.has(element)) {
        previousInlineFilters.set(element, element.style.filter);
      }
      element.style.filter = `url("#${prepared.filterId}")`;
      element.setAttribute("data-overlay-regional-blur", "active");
    }

    definitions?.remove();
    definitions = nextDefinitions;
  };

  function refreshImmediately(): void {
    if (destroyed) return;
    cancelScheduledFrame();
    try {
      const snapshot = buildSnapshot();
      if (!snapshot) {
        clearAppliedFilters();
        return;
      }
      if (snapshot.signature === installedSignature && definitions?.isConnected) {
        return;
      }

      const targetById = new Map(
        snapshot.geometry.targets.map((target) => [target.id, target])
      );
      const graphRevision = ++filterRevision;
      const preparedFilters = snapshot.plans.map((plan, index): PreparedRegionalFilter => {
        const target = targetById.get(plan.targetId);
        if (!target) throw new Error(`regional blur target is missing: ${plan.targetId}`);
        return {
          filterId: `mangoo-overlay-regional-blur-${sequence}-${graphRevision}-${index}`,
          plan,
          target
        };
      });
      installPreparedFilters(
        preparedFilters,
        snapshot.settings.sigma,
        snapshot.settings.saturation
      );
      installedSignature = snapshot.signature;
    } catch {
      clearAppliedFilters();
    }
  }

  const resetSurfaceObservers = () => {
    resizeObserver?.disconnect();
    surfaceMutationObserver?.disconnect();
    const appRoot = ownerDocument.getElementById("root");
    if (appRoot instanceof view.HTMLElement) resizeObserver?.observe(appRoot);
    for (const surface of observedSurfaces) {
      surface.removeEventListener("animationend", handleGeometrySettled);
      surface.removeEventListener("transitionend", handleGeometrySettled);
    }
    observedSurfaces.clear();
    for (const layer of allBlurLayers()) {
      const surface = layer.surface;
      if (!(surface instanceof view.HTMLElement)) continue;
      resizeObserver?.observe(surface);
      surface.addEventListener("animationend", handleGeometrySettled);
      surface.addEventListener("transitionend", handleGeometrySettled);
      surfaceMutationObserver?.observe(surface, {
        attributes: true,
        attributeFilter: ["style", "class", "data-overlay-state"]
      });
      observedSurfaces.add(surface);
    }
    syncScrollListener(observedSurfaces.size > 0);
  };

  rootMutationObserver?.observe(ownerDocument.documentElement, {
    attributes: true,
    attributeFilter: ["style", "data-overlay-solid-fallback"]
  });
  view.addEventListener("resize", handleWindowResize, { passive: true });
  reducedTransparency?.addEventListener?.("change", handleGeometrySettled);

  return {
    setLayers(layers) {
      if (destroyed) return;
      currentLayers = [...layers];
      resetSurfaceObservers();
      refreshImmediately();
    },
    setPassiveSurfaces(surfaces) {
      if (destroyed) return;
      currentPassiveSurfaces = [...surfaces];
      resetSurfaceObservers();
      refreshImmediately();
    },
    scheduleRefresh() {
      scheduleRefresh();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      cancelScheduledFrame();
      resizeObserver?.disconnect();
      rootMutationObserver?.disconnect();
      surfaceMutationObserver?.disconnect();
      for (const surface of observedSurfaces) {
        surface.removeEventListener("animationend", handleGeometrySettled);
        surface.removeEventListener("transitionend", handleGeometrySettled);
      }
      observedSurfaces.clear();
      view.removeEventListener("resize", handleWindowResize);
      syncScrollListener(false);
      reducedTransparency?.removeEventListener?.("change", handleGeometrySettled);
      clearAppliedFilters();
      currentLayers = [];
      currentPassiveSurfaces = [];
    }
  };
}
