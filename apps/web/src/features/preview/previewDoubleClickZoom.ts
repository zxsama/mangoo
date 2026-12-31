export type PreviewDoubleClickMode = "fit-long-edge" | "actual";

export interface DoubleClickZoomTargetInput {
  currentMode: PreviewDoubleClickMode;
  currentScale: number;
  fitScale: number | null;
  naturalWidth?: number | null;
  naturalHeight?: number | null;
  minActualZoomFactor?: number;
}

export interface DoubleClickZoomTargetResult {
  mode: PreviewDoubleClickMode;
  scale: number;
  needsNaturalUpgrade: boolean;
}

export interface PostMeasureDoubleClickUpgradeInput {
  fitScale: number;
  naturalWidth: number;
  naturalHeight: number;
  minActualZoomFactor?: number;
}

export const DEFAULT_MIN_ACTUAL_ZOOM_FACTOR = 2;
const ACTUAL_ZOOM_DISTINCTION_RATIO = 1.15;

export function resolveDoubleClickZoomTarget(
  input: DoubleClickZoomTargetInput
): DoubleClickZoomTargetResult {
  const {
    currentMode,
    currentScale,
    fitScale,
    naturalWidth,
    naturalHeight,
    minActualZoomFactor = DEFAULT_MIN_ACTUAL_ZOOM_FACTOR
  } = input;

  const safeFit =
    fitScale !== null && Number.isFinite(fitScale) && fitScale > 0 ? fitScale : null;
  const safeCurrent =
    Number.isFinite(currentScale) && currentScale > 0 ? currentScale : safeFit ?? 1;

  if (currentMode === "actual") {
    return {
      mode: "fit-long-edge",
      scale: safeFit ?? 1,
      needsNaturalUpgrade: false
    };
  }

  const naturalKnown =
    typeof naturalWidth === "number" &&
    Number.isFinite(naturalWidth) &&
    naturalWidth > 0 &&
    typeof naturalHeight === "number" &&
    Number.isFinite(naturalHeight) &&
    naturalHeight > 0;

  if (naturalKnown && safeFit !== null && 1.0 > safeFit * ACTUAL_ZOOM_DISTINCTION_RATIO) {
    return {
      mode: "actual",
      scale: 1.0,
      needsNaturalUpgrade: false
    };
  }

  const baseline = safeFit ?? safeCurrent;
  const zoomedScale = Math.max(1.0, baseline * minActualZoomFactor);
  return {
    mode: "actual",
    scale: zoomedScale,
    needsNaturalUpgrade: !naturalKnown
  };
}

export function resolvePostMeasureDoubleClickUpgrade(
  input: PostMeasureDoubleClickUpgradeInput
): { scale: number } {
  const {
    fitScale,
    minActualZoomFactor = DEFAULT_MIN_ACTUAL_ZOOM_FACTOR
  } = input;
  const safeFit = Number.isFinite(fitScale) && fitScale > 0 ? fitScale : 1;
  if (1.0 > safeFit * ACTUAL_ZOOM_DISTINCTION_RATIO) {
    return { scale: 1.0 };
  }
  return { scale: Math.max(1.0, safeFit * minActualZoomFactor) };
}
