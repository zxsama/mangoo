import { X } from "../design/icons";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode
} from "react";
import {
  getDesktopBridge,
  notifySecondaryWindowReady,
  type DesktopSecondaryWindowRole
} from "../core/desktop";
import { LiquidGlassLayer, LiquidGlassSurface } from "../design/liquid-glass";
import { useDampedWheelScroll } from "./useDampedWheelScroll";

export function SecondaryWindowFrame({
  bodyClassName,
  children,
  onRequestClose,
  role,
  title,
  windowClassName
}: {
  bodyClassName?: string;
  children: ReactNode;
  onRequestClose: () => void | Promise<unknown>;
  role: DesktopSecondaryWindowRole;
  title: string;
  windowClassName?: string;
}) {
  const controls = getDesktopBridge()?.windowControls;
  const frameRef = useRef<HTMLElement | null>(null);
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);
  useDampedWheelScroll();

  const handleAnimatedClose = useCallback(() => {
    if (closingRef.current) return;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      void onRequestClose();
      return;
    }
    closingRef.current = true;
    setClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      void onRequestClose();
    }, 110);
  }, [onRequestClose]);

  useEffect(() => () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      handleAnimatedClose();
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [handleAnimatedClose]);

  useLayoutEffect(() => {
    let contentRevealFrame = 0;
    const firstFrame = window.requestAnimationFrame(() => {
      const frame = frameRef.current;
      if (!frame) return;
      frame.dataset.secondaryRendererReady = "true";
      performance.mark(`mangoo-secondary-${role}-renderer-ready`);
      void notifySecondaryWindowReady(role).then((result) => {
        const currentFrame = frameRef.current;
        if (!result || !currentFrame) return;
        currentFrame.setAttribute(
          "data-secondary-native-warmup-started-at",
          String(result.nativeWarmupStartedAt)
        );
        currentFrame.setAttribute(
          "data-secondary-native-window-revealed-at",
          String(result.nativeWindowRevealedAt)
        );
        currentFrame.setAttribute(
          "data-secondary-reveal-fallback",
          String(result.fallback)
        );
        currentFrame.dataset.secondaryWindowVisible = "true";
        performance.mark(`mangoo-secondary-${role}-native-window-revealed`);
        contentRevealFrame = window.requestAnimationFrame(() => {
          const revealFrame = frameRef.current;
          if (!revealFrame) return;
          revealFrame.setAttribute("data-secondary-content-visible", "true");
          revealFrame.setAttribute("data-secondary-content-visible-at", String(Date.now()));
          performance.mark(`mangoo-secondary-${role}-content-visible`);
        });
      });
    });
    return () => {
      window.cancelAnimationFrame(firstFrame);
      if (contentRevealFrame) window.cancelAnimationFrame(contentRevealFrame);
    };
  }, [role]);

  function handlePointerDown(event: ReactPointerEvent<HTMLElement>) {
    if ((event.target as HTMLElement).closest("button")) return;
    if (!controls) return;
    void controls.beginDrag({
      clientX: event.clientX,
      screenX: event.screenX,
      screenY: event.screenY,
      titlebarOffsetY: event.clientY,
      viewportWidth: window.innerWidth
    });
  }

  return (
    <LiquidGlassLayer>
      <LiquidGlassSurface
        as="div"
        className={`secondary-window${windowClassName ? ` ${windowClassName}` : ""}`}
        data-secondary-closing={closing ? "true" : undefined}
        data-secondary-content-visible="false"
        ref={frameRef}
        tone="chrome"
      >
        <header
          className="secondary-window-titlebar"
          onPointerDown={handlePointerDown}
          onPointerMove={() => void controls?.moveDrag()}
          onPointerUp={() => void controls?.endDrag()}
        >
          <span className="secondary-window-title">{title}</span>
          <button
            aria-label="关闭"
            className="secondary-window-close no-drag"
            onClick={handleAnimatedClose}
            type="button"
          >
            <X aria-hidden="true" size={16} />
          </button>
        </header>
        <div className={`secondary-window-body${bodyClassName ? ` ${bodyClassName}` : ""}`}>
          {children}
        </div>
      </LiquidGlassSurface>
    </LiquidGlassLayer>
  );
}
