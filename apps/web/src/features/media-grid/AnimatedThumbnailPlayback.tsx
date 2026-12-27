import { useEffect, useRef, useState } from "react";
import type { MediaRecord } from "@mangoo/core-client";
import {
  captureOriginalFallbackObjectUrlToken,
  createOriginalFallbackObjectUrl,
  discardOriginalFallbackObjectUrl,
  mediaFileContentSignature,
  preloadImageObjectUrl,
  readCachedOriginalFallbackObjectUrl,
  readCachedOriginalPreviewBlob,
  readDecodedImageDimensions,
  registerMediaCacheResetListener,
  requestOriginalPreviewBlob
} from "../../core/mediaResources";
import { prefersReducedMotion } from "../../core/motion";
import {
  clearAnimatedProbeCache,
  isAnimatedImageBlob,
  isAnimatedThumbnailCandidate,
  readCachedAnimatedProbe,
  rememberAnimatedProbe
} from "./animatedThumbnailModel";

registerMediaCacheResetListener(() => {
  clearAnimatedProbeCache();
});

const ANIMATED_LOAD_DEBOUNCE_MS = 60;
const MAX_CONCURRENT_ANIMATED_LOADS = 3;

let activeAnimatedLoads = 0;
const animatedLoadQueue: Array<() => void> = [];

function acquireAnimatedLoadSlot(signal: AbortSignal): Promise<() => void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  if (activeAnimatedLoads < MAX_CONCURRENT_ANIMATED_LOADS) {
    activeAnimatedLoads += 1;
    let released = false;
    return Promise.resolve(() => {
      if (released) return;
      released = true;
      activeAnimatedLoads = Math.max(0, activeAnimatedLoads - 1);
      const next = animatedLoadQueue.shift();
      next?.();
    });
  }
  return new Promise<() => void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const idx = animatedLoadQueue.indexOf(grant);
      if (idx >= 0) animatedLoadQueue.splice(idx, 1);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const grant = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      activeAnimatedLoads += 1;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        activeAnimatedLoads = Math.max(0, activeAnimatedLoads - 1);
        const next = animatedLoadQueue.shift();
        next?.();
      });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    animatedLoadQueue.push(grant);
  });
}

/** Passive overlay that plays animated images (GIF / APNG / animated WebP / AVIF) in visible grid tiles. */
export function AnimatedThumbnailPlayback({
  active,
  item,
  onMeasureDimensions
}: {
  active: boolean;
  item: MediaRecord;
  onMeasureDimensions?: (width: number, height: number) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const itemRef = useRef(item);
  itemRef.current = item;
  const onMeasureRef = useRef(onMeasureDimensions);
  onMeasureRef.current = onMeasureDimensions;

  const candidate = isAnimatedThumbnailCandidate(item);
  const signature = mediaFileContentSignature(item);
  const [inViewport, setInViewport] = useState(true);
  const [documentVisible, setDocumentVisible] = useState(() =>
    typeof document === "undefined" ? true : !document.hidden
  );
  const [src, setSrc] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    if (!candidate) return undefined;
    const onVisibility = () => setDocumentVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [candidate]);

  useEffect(() => {
    const node = hostRef.current;
    if (!candidate || !node || typeof IntersectionObserver === "undefined") return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.some((entry) => entry.isIntersecting);
        setInViewport(visible);
      },
      { rootMargin: "48px 0px" }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [candidate]);

  const shouldPlay =
    candidate &&
    active &&
    inViewport &&
    documentVisible &&
    !prefersReducedMotion();

  useEffect(() => {
    if (!shouldPlay) {
      setPlaying(false);
      setSrc(null);
      return undefined;
    }

    const currentItem = itemRef.current;
    const cachedProbe = readCachedAnimatedProbe(currentItem);
    if (cachedProbe === false) {
      setPlaying(false);
      setSrc(null);
      return undefined;
    }

    const token = captureOriginalFallbackObjectUrlToken(currentItem);
    if (cachedProbe === true) {
      const cachedUrl = readCachedOriginalFallbackObjectUrl(token);
      if (cachedUrl) {
        setSrc(cachedUrl);
        return undefined;
      }
    }

    let cancelled = false;
    const controller = new AbortController();

    const start = async () => {
      let release: (() => void) | null = null;
      try {
        let blob = readCachedOriginalPreviewBlob(currentItem);
        if (!blob) {
          release = await acquireAnimatedLoadSlot(controller.signal);
          if (cancelled || controller.signal.aborted) return;
          blob = await requestOriginalPreviewBlob(currentItem, {
            abortWhenUnused: true,
            requestPriority: "resource",
            resourcePriority: "fallback",
            signal: controller.signal
          });
        }
        if (cancelled || controller.signal.aborted) return;

        let animated = readCachedAnimatedProbe(currentItem);
        if (animated === undefined) {
          animated = await isAnimatedImageBlob(blob, currentItem.ext);
          rememberAnimatedProbe(currentItem, animated);
        }
        if (cancelled || controller.signal.aborted || !animated) return;

        const objectUrl = createOriginalFallbackObjectUrl(token, blob);
        if (!objectUrl || cancelled || controller.signal.aborted) return;

        try {
          await preloadImageObjectUrl(objectUrl);
        } catch {
          if (!cancelled) {
            discardOriginalFallbackObjectUrl(token, objectUrl);
          }
          return;
        }
        if (cancelled || controller.signal.aborted) return;

        const dims = readDecodedImageDimensions(objectUrl);
        if (dims && dims.width > 0 && dims.height > 0) {
          onMeasureRef.current?.(dims.width, dims.height);
        }
        setSrc(objectUrl);
      } catch {
        // Ignore aborted or failed animated upgrades; static thumbnail remains visible.
      } finally {
        release?.();
      }
    };

    const delayMs = cachedProbe === true ? 0 : ANIMATED_LOAD_DEBOUNCE_MS;
    const timer = delayMs > 0
      ? window.setTimeout(() => {
          void start();
        }, delayMs)
      : null;
    if (delayMs === 0) {
      void start();
    }

    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      controller.abort();
    };
  }, [shouldPlay, signature]);

  if (!candidate) return null;

  return (
    <div
      aria-hidden="true"
      className="animated-thumb-overlay"
      data-playing={src !== null && playing ? "true" : undefined}
      ref={hostRef}
    >
      {src ? (
        <img
          alt=""
          className="animated-thumb-image"
          decoding="async"
          draggable={false}
          onError={() => {
            setPlaying(false);
            setSrc(null);
          }}
          onLoad={(event) => {
            const img = event.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              onMeasureRef.current?.(img.naturalWidth, img.naturalHeight);
            }
            setPlaying(true);
          }}
          src={src}
        />
      ) : null}
    </div>
  );
}
