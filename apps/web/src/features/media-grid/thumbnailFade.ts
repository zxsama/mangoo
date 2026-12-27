export const THUMBNAIL_FADE_DURATION_MS = 400;
export const THUMBNAIL_FADE_SETTLE_GRACE_MS = 80;
export const THUMBNAIL_FADE_ANIMATION_NAME = "tileThumbImageFadeIn";

export type ThumbnailFadeState =
  | { phase: "waiting" }
  | { phase: "fading"; imageLoaded: boolean; animationFinished: boolean }
  | { phase: "settled" };

export type ThumbnailFadeAction =
  | { type: "sync"; available: boolean; animate: boolean; reducedMotion: boolean }
  | { type: "image-loaded" }
  | { type: "animation-finished" };

export function createThumbnailFadeState(
  available: boolean,
  animate: boolean,
  reducedMotion: boolean
): ThumbnailFadeState {
  if (!available) {
    return { phase: "waiting" };
  }
  if (!animate || reducedMotion) {
    return { phase: "settled" };
  }
  return { phase: "fading", imageLoaded: false, animationFinished: false };
}

export function reduceThumbnailFade(
  state: ThumbnailFadeState,
  action: ThumbnailFadeAction
): ThumbnailFadeState {
  switch (action.type) {
    case "sync": {
      if (!action.available) {
        return state.phase === "waiting" ? state : { phase: "waiting" };
      }
      if (!action.animate || action.reducedMotion) {
        return state.phase === "settled" ? state : { phase: "settled" };
      }
      if (state.phase === "waiting") {
        return { phase: "fading", imageLoaded: false, animationFinished: false };
      }
      return state;
    }
    case "image-loaded": {
      if (state.phase !== "fading" || state.imageLoaded) {
        return state;
      }
      if (state.animationFinished) {
        return { phase: "settled" };
      }
      return { phase: "fading", imageLoaded: true, animationFinished: false };
    }
    case "animation-finished": {
      if (state.phase !== "fading" || state.animationFinished) {
        return state;
      }
      if (state.imageLoaded) {
        return { phase: "settled" };
      }
      return { phase: "fading", imageLoaded: false, animationFinished: true };
    }
  }
}

export function thumbnailFadeActive(state: ThumbnailFadeState): boolean {
  return state.phase === "fading";
}
