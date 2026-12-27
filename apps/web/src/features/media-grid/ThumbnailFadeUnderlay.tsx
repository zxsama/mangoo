import {
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
  type AnimationEvent
} from "react";
import type { MediaRecord } from "@mangoo/core-client";
import { FileFormatArtwork } from "./FileFormatArtwork";
import {
  createThumbnailFadeState,
  reduceThumbnailFade,
  THUMBNAIL_FADE_ANIMATION_NAME,
  THUMBNAIL_FADE_DURATION_MS,
  THUMBNAIL_FADE_SETTLE_GRACE_MS,
  thumbnailFadeActive
} from "./thumbnailFade";

function readReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function useThumbnailFade(available: boolean, animate: boolean) {
  const [reducedMotion, setReducedMotion] = useState(readReducedMotion);
  const [state, dispatch] = useReducer(
    reduceThumbnailFade,
    undefined,
    () => createThumbnailFadeState(available, animate, reducedMotion)
  );
  const imgRef = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return undefined;
    }
    const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReducedMotion(mediaQuery.matches);
    onChange();
    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", onChange);
      return () => mediaQuery.removeEventListener("change", onChange);
    }
    return undefined;
  }, []);

  useEffect(() => {
    dispatch({ type: "sync", available, animate, reducedMotion });
  }, [animate, available, reducedMotion]);

  const fadeActive = thumbnailFadeActive(state);

  useEffect(() => {
    if (!fadeActive) {
      return undefined;
    }
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0) {
      dispatch({ type: "image-loaded" });
    }
    const timer = window.setTimeout(() => {
      dispatch({ type: "animation-finished" });
    }, THUMBNAIL_FADE_DURATION_MS + THUMBNAIL_FADE_SETTLE_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [fadeActive]);

  const onLoad = useCallback(() => {
    dispatch({ type: "image-loaded" });
  }, []);

  const onAnimationEnd = useCallback((event: AnimationEvent<HTMLImageElement>) => {
    if (event.animationName === THUMBNAIL_FADE_ANIMATION_NAME) {
      dispatch({ type: "animation-finished" });
    }
  }, []);

  return { fadeActive, imgRef, onLoad, onAnimationEnd };
}

export function ThumbnailFadeUnderlay({
  active,
  fallbackUrl,
  file
}: {
  active: boolean;
  fallbackUrl?: string | null;
  file?: MediaRecord | null;
}) {
  if (!active) {
    return null;
  }
  return (
    <span aria-hidden="true" className="thumbnail-fade-underlay">
      {fallbackUrl ? (
        <img alt="" className="thumbnail-fade-underlay-image" src={fallbackUrl} />
      ) : file ? (
        <FileFormatArtwork file={file} />
      ) : null}
    </span>
  );
}
