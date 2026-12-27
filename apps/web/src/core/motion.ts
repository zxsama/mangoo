import { useEffect, useState } from "react";

export const MOTION_EASE_OUT = "cubic-bezier(0.22, 1, 0.36, 1)";
export const MOTION_EASE_SHEET = "cubic-bezier(0.32, 0.72, 0, 1)";
export const MOTION_EASE_SPRING = "cubic-bezier(0.22, 1, 0.36, 1)";

export const MOTION_DURATION_FAST_MS = 160;
export const MOTION_DURATION_NORMAL_MS = 220;
export const MOTION_DURATION_LAYOUT_MS = 280;

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => prefersReducedMotion());

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mediaQuery = window.matchMedia(REDUCED_MOTION_QUERY);
    const update = () => setReduced(mediaQuery.matches);
    update();
    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", update);
      return () => mediaQuery.removeEventListener("change", update);
    }
    mediaQuery.addListener(update);
    return () => mediaQuery.removeListener(update);
  }, []);

  return reduced;
}
