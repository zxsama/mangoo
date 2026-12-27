export interface PreviewViewPoint {
  x: number;
  y: number;
}

export interface PreviewViewAnchor {
  /** Zoom level relative to the media's fit-long-edge scale (1 = fit-to-stage). */
  zoomMultiple: number;
  /**
   * Normalized viewport offset relative to `Math.max(rendered, stage)` on each axis:
   * `normX = -pan.x / Math.max(renderedW, stageW)`.
   *
   * - When zoomed in (`rendered >= stage`), preserves the fractional media coordinate
   *   `(0.5 + normX, 0.5 + normY)` under the viewport center.
   * - When zoomed out (`rendered < stage`), preserves the fractional viewport position
   *   so media tucked into a corner stays in that corner across aspect ratios.
   */
  normX: number;
  normY: number;
}

export const PREVIEW_MIN_VISIBLE_EDGE_PX = 48;

/**
 * Gently guards pan so at least a grab-able margin of media remains visible inside
 * the stage, while allowing any image corner to sit anywhere inside the viewport.
 */
export function clampPanForStage(
  pan: PreviewViewPoint,
  renderedWidth: number,
  renderedHeight: number,
  stageWidth: number,
  stageHeight: number
): PreviewViewPoint {
  if (
    !Number.isFinite(renderedWidth) ||
    !Number.isFinite(renderedHeight) ||
    !Number.isFinite(stageWidth) ||
    !Number.isFinite(stageHeight) ||
    renderedWidth <= 0 ||
    renderedHeight <= 0 ||
    stageWidth <= 0 ||
    stageHeight <= 0
  ) {
    return pan;
  }
  const minVisibleX = Math.min(PREVIEW_MIN_VISIBLE_EDGE_PX, renderedWidth * 0.5, stageWidth * 0.5);
  const minVisibleY = Math.min(PREVIEW_MIN_VISIBLE_EDGE_PX, renderedHeight * 0.5, stageHeight * 0.5);
  const maxPanX = Math.max(0, (renderedWidth + stageWidth) * 0.5 - minVisibleX);
  const maxPanY = Math.max(0, (renderedHeight + stageHeight) * 0.5 - minVisibleY);
  return {
    x: Math.max(-maxPanX, Math.min(maxPanX, pan.x)),
    y: Math.max(-maxPanY, Math.min(maxPanY, pan.y))
  };
}

export function capturePreviewViewAnchor(params: {
  pan: PreviewViewPoint;
  scale: number;
  fitScale: number;
  effectiveWidth: number;
  effectiveHeight: number;
  stageWidth: number;
  stageHeight: number;
}): PreviewViewAnchor | null {
  const { pan, scale, fitScale, effectiveWidth, effectiveHeight, stageWidth, stageHeight } = params;
  if (
    !Number.isFinite(scale) ||
    !Number.isFinite(fitScale) ||
    !Number.isFinite(effectiveWidth) ||
    !Number.isFinite(effectiveHeight) ||
    !Number.isFinite(stageWidth) ||
    !Number.isFinite(stageHeight) ||
    !Number.isFinite(pan.x) ||
    !Number.isFinite(pan.y) ||
    scale <= 0 ||
    fitScale <= 0 ||
    effectiveWidth <= 0 ||
    effectiveHeight <= 0 ||
    stageWidth <= 0 ||
    stageHeight <= 0
  ) {
    return null;
  }
  const renderedW = effectiveWidth * scale;
  const renderedH = effectiveHeight * scale;
  const spanX = Math.max(renderedW, stageWidth);
  const spanY = Math.max(renderedH, stageHeight);
  return {
    zoomMultiple: scale / fitScale,
    normX: -pan.x / spanX,
    normY: -pan.y / spanY
  };
}

export function resolvePreviewViewTransform(params: {
  anchor: PreviewViewAnchor;
  effectiveWidth: number;
  effectiveHeight: number;
  fitScale: number;
  minScale: number;
  maxScale: number;
  stageWidth: number;
  stageHeight: number;
}): { scale: number; pan: PreviewViewPoint } {
  const {
    anchor,
    effectiveWidth,
    effectiveHeight,
    fitScale,
    minScale,
    maxScale,
    stageWidth,
    stageHeight
  } = params;
  const scale = Math.min(maxScale, Math.max(minScale, anchor.zoomMultiple * fitScale));
  const renderedW = effectiveWidth * scale;
  const renderedH = effectiveHeight * scale;
  const spanX = Math.max(renderedW, stageWidth);
  const spanY = Math.max(renderedH, stageHeight);
  const rawPan = {
    x: -anchor.normX * spanX,
    y: -anchor.normY * spanY
  };
  return {
    scale,
    pan: clampPanForStage(rawPan, renderedW, renderedH, stageWidth, stageHeight)
  };
}

export function captureSpreadViewAnchor(params: {
  pan: PreviewViewPoint;
  zoom: number;
  spreadWidth: number;
  spreadHeight: number;
  stageWidth: number;
  stageHeight: number;
}): PreviewViewAnchor | null {
  return capturePreviewViewAnchor({
    pan: params.pan,
    scale: params.zoom,
    fitScale: 1,
    effectiveWidth: params.spreadWidth,
    effectiveHeight: params.spreadHeight,
    stageWidth: params.stageWidth,
    stageHeight: params.stageHeight
  });
}

export function resolveSpreadViewTransform(params: {
  anchor: PreviewViewAnchor;
  spreadWidth: number;
  spreadHeight: number;
  stageWidth: number;
  stageHeight: number;
  minZoom: number;
  maxZoom: number;
}): { zoom: number; pan: PreviewViewPoint } {
  const resolved = resolvePreviewViewTransform({
    anchor: params.anchor,
    effectiveWidth: params.spreadWidth,
    effectiveHeight: params.spreadHeight,
    fitScale: 1,
    minScale: params.minZoom,
    maxScale: params.maxZoom,
    stageWidth: params.stageWidth,
    stageHeight: params.stageHeight
  });
  return {
    zoom: resolved.scale,
    pan: resolved.pan
  };
}
