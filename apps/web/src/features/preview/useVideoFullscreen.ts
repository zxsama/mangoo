import { useCallback, useEffect, useRef, useState } from "react";
import type { MediaRecord } from "@mangoo/core-client";
import { getWindowControls } from "../../core/desktop";

export interface VideoFullscreenController {
  active: boolean;
  targetMedia: MediaRecord | null;
  enter: (targetMedia?: MediaRecord | null) => void;
  exit: () => void;
  toggle: (targetMedia?: MediaRecord | null) => void;
}

export function useVideoFullscreen(options: {
  enabled: boolean;
  selectedMedia: MediaRecord | null;
}): VideoFullscreenController {
  const { enabled, selectedMedia } = options;
  const [active, setActive] = useState(false);
  const [targetMedia, setTargetMedia] = useState<MediaRecord | null>(null);
  const activeRef = useRef(false);
  activeRef.current = active;
  const enteredViaControllerRef = useRef(false);

  const applyNativeFullscreen = useCallback((next: boolean) => {
    const windowControls = getWindowControls();
    if (windowControls?.setFullScreen) {
      void windowControls.setFullScreen(next).catch(() => undefined);
      return;
    }
    if (typeof document === "undefined") return;
    if (next) {
      if (!document.fullscreenElement && typeof document.documentElement?.requestFullscreen === "function") {
        void document.documentElement.requestFullscreen().catch(() => undefined);
      }
    } else if (document.fullscreenElement && typeof document.exitFullscreen === "function") {
      void document.exitFullscreen().catch(() => undefined);
    }
  }, []);

  const exit = useCallback(() => {
    const shouldExitNative = activeRef.current || enteredViaControllerRef.current;
    enteredViaControllerRef.current = false;
    activeRef.current = false;
    setActive(false);
    setTargetMedia(null);
    if (shouldExitNative) {
      applyNativeFullscreen(false);
    }
  }, [applyNativeFullscreen]);

  const enter = useCallback(
    (explicitTarget?: MediaRecord | null) => {
      if (!enabled) return;
      const candidate = explicitTarget ?? selectedMedia;
      if (!candidate || candidate.kind !== "video") return;
      enteredViaControllerRef.current = true;
      activeRef.current = true;
      setTargetMedia(explicitTarget ?? null);
      setActive(true);
      applyNativeFullscreen(true);
    },
    [applyNativeFullscreen, enabled, selectedMedia]
  );

  const toggle = useCallback(
    (explicitTarget?: MediaRecord | null) => {
      if (activeRef.current) {
        exit();
      } else {
        enter(explicitTarget);
      }
    },
    [enter, exit]
  );

  useEffect(() => {
    const windowControls = getWindowControls();
    if (windowControls?.onFullScreenChange) {
      return windowControls.onFullScreenChange((isFullScreen) => {
        if (!isFullScreen && activeRef.current) {
          enteredViaControllerRef.current = false;
          activeRef.current = false;
          setActive(false);
          setTargetMedia(null);
        }
      });
    }
    if (typeof document === "undefined") return undefined;
    const handleFullscreenChange = () => {
      if (!document.fullscreenElement && activeRef.current) {
        enteredViaControllerRef.current = false;
        activeRef.current = false;
        setActive(false);
        setTargetMedia(null);
      }
    };
    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", handleFullscreenChange);
  }, []);

  useEffect(() => {
    if (!active) return;
    if (!enabled) {
      exit();
      return;
    }
    if (!targetMedia && selectedMedia?.kind !== "video") {
      exit();
    }
  }, [active, enabled, exit, selectedMedia?.id, selectedMedia?.kind, targetMedia]);

  useEffect(() => {
    return () => {
      if (enteredViaControllerRef.current) {
        enteredViaControllerRef.current = false;
        applyNativeFullscreen(false);
      }
    };
  }, [applyNativeFullscreen]);

  return { active, targetMedia, enter, exit, toggle };
}
