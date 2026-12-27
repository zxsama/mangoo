import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Pause, Play, X } from "../../design/icons";
import {
  AnimationFramesGlyph,
  StepFrameNextGlyph,
  StepFramePrevGlyph,
  VideoLoopOffGlyph,
  VideoLoopOnGlyph
} from "../../design/layoutModeGlyphs";
import {
  AnchoredOverlay,
  OverlayMenuItem,
  OverlayMenuList,
  OverlaySurface,
  useOptionalOverlayPassiveBlur
} from "../../design/overlays";
import {
  ANIMATED_PLAYBACK_SPEEDS,
  formatFrameDurationMs,
  type AnimatedImageController,
  type AnimatedImageState
} from "./animatedFrames";
import { formatMediaTime } from "./videoPlayback";

export type FrameStepperSource =
  | {
      kind: "animated";
      controller: AnimatedImageController;
    }
  | {
      kind: "video";
      currentTime: number;
      duration: number;
      fps: number;
      fpsEstimated: boolean;
      playing: boolean;
      loop: boolean;
      speed: number;
      disabled: boolean;
      onPlayPause: () => void;
      onStep: (delta: number) => void;
      onSeekFrame: (index: number) => void;
      onSpeed: (speed: number) => void;
      onToggleLoop: () => void;
    };

interface FrameStepperPanelProps {
  open: boolean;
  onClose: () => void;
  stageRef: React.RefObject<HTMLDivElement | null>;
  source: FrameStepperSource | null;
  bottomClearancePx?: number;
}

type StepperPhase = "closed" | "opening" | "open" | "closing";

const PANEL_WIDTH_PX = 228;
const PANEL_ESTIMATED_HEIGHT_PX = 74;
const PANEL_MARGIN_PX = 14;
const SPEED_MENU_ID = "preview-frame-stepper-speed-menu";
const ENTER_DURATION_MS = 220;
const EXIT_DURATION_MS = 170;

function subscribeNoop(): () => void {
  return () => undefined;
}

function getNullAnimatedState(): AnimatedImageState | null {
  return null;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function formatFpsCompact(fps: number, estimated: boolean): string {
  const rounded = Math.round(fps * 100) / 100;
  const label = Number.isInteger(rounded)
    ? String(rounded)
    : rounded.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  return estimated ? `~${label}fps` : `${label}fps`;
}

function clampPositionToBounds(
  x: number,
  y: number,
  width: number,
  height: number,
  bounds: DOMRect | null
): { x: number; y: number } {
  const minX = (bounds?.left ?? 0) + PANEL_MARGIN_PX;
  const minY = (bounds?.top ?? 0) + PANEL_MARGIN_PX;
  const maxRight = bounds ? bounds.right : window.innerWidth;
  const maxBottom = bounds ? bounds.bottom : window.innerHeight;
  const maxX = Math.max(minX, maxRight - width - PANEL_MARGIN_PX);
  const maxY = Math.max(minY, maxBottom - height - PANEL_MARGIN_PX);
  return {
    x: Math.round(Math.max(minX, Math.min(maxX, x))),
    y: Math.round(Math.max(minY, Math.min(maxY, y)))
  };
}

function resolveDefaultPosition(
  bounds: DOMRect | null,
  width: number,
  height: number,
  bottomClearancePx: number
): { x: number; y: number } {
  const left = (bounds?.left ?? 0) + PANEL_MARGIN_PX;
  const bottom = bounds ? bounds.bottom : window.innerHeight;
  const rawY = bottom - bottomClearancePx - height;
  return clampPositionToBounds(left, rawY, width, height, bounds);
}

function useStepperPresence(open: boolean): { present: boolean; phase: StepperPhase } {
  const [phase, setPhase] = useState<StepperPhase>(() =>
    open ? (prefersReducedMotion() ? "open" : "opening") : "closed"
  );

  useEffect(() => {
    const reduced = prefersReducedMotion();
    if (open) {
      setPhase((current) => {
        if (reduced) return "open";
        if (current === "open") return "open";
        return "opening";
      });
    } else {
      setPhase((current) => {
        if (reduced || current === "closed") return "closed";
        return "closing";
      });
    }
  }, [open]);

  useEffect(() => {
    if (phase !== "opening" && phase !== "closing") return undefined;
    const duration = phase === "opening" ? ENTER_DURATION_MS : EXIT_DURATION_MS;
    const timer = window.setTimeout(() => {
      setPhase((current) => {
        if (current === "opening") return "open";
        if (current === "closing") return "closed";
        return current;
      });
    }, duration);
    return () => window.clearTimeout(timer);
  }, [phase]);

  return {
    present: phase !== "closed",
    phase
  };
}

export function FrameStepperPanel({
  open,
  onClose,
  stageRef,
  source,
  bottomClearancePx = 64
}: FrameStepperPanelProps) {
  const isVisible = open && source !== null;
  const presence = useStepperPresence(isVisible);
  const passiveBlur = useOptionalOverlayPassiveBlur();
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const speedButtonRef = useRef<HTMLButtonElement | null>(null);
  const scrubberTrackRef = useRef<HTMLDivElement | null>(null);
  const suppressNextSpeedClickRef = useRef(false);
  const speedMenuAnchor = useMemo(
    () => ({
      getBoundingClientRect: () => {
        const btnRect = speedButtonRef.current?.getBoundingClientRect();
        const panelRect = surfaceRef.current?.getBoundingClientRect();
        if (!btnRect) {
          return new DOMRect(0, 0, 0, 0);
        }
        if (!panelRect) {
          return btnRect;
        }
        return new DOMRect(
          btnRect.left,
          panelRect.top,
          btnRect.width,
          panelRect.height
        );
      }
    }),
    []
  );
  const [speedMenuOpen, setSpeedMenuOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const hasUserMovedRef = useRef(false);
  const dragOriginRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const scrubPointerIdRef = useRef<number | null>(null);

  const animatedController = source?.kind === "animated" ? source.controller : null;
  const animatedState = useSyncExternalStore(
    animatedController ? animatedController.subscribe : subscribeNoop,
    animatedController ? animatedController.getState : getNullAnimatedState,
    getNullAnimatedState
  );

  const lastRenderDataRef = useRef<{
    kind: "animated" | "video";
    frameIndex: number;
    totalFrames: number;
    metaText: string;
    metaTitle: string;
    playing: boolean;
    loop: boolean;
    speed: number;
    disabled: boolean;
  } | null>(null);

  if (source?.kind === "animated" && animatedState) {
    const frameDuration = animatedState.durations[animatedState.index] ?? 0;
    const elapsed = animatedState.startTimes[animatedState.index] ?? 0;
    lastRenderDataRef.current = {
      kind: "animated",
      frameIndex: animatedState.index,
      totalFrames: Math.max(1, animatedState.frameCount),
      metaText: `${formatFrameDurationMs(frameDuration)} · ${formatFrameDurationMs(elapsed)}`,
      metaTitle: `本帧 ${formatFrameDurationMs(frameDuration)} · ${formatFrameDurationMs(elapsed)} / ${formatFrameDurationMs(animatedState.totalMs)}`,
      playing: animatedState.playing,
      loop: animatedState.loop,
      speed: animatedState.speed,
      disabled: animatedState.frameCount < 2
    };
  } else if (source?.kind === "video") {
    const safeFps = source.fps > 0 ? source.fps : 30;
    const safeDuration = Number.isFinite(source.duration) && source.duration > 0 ? source.duration : 0;
    const totalFrames = safeDuration > 0 ? Math.max(1, Math.round(safeDuration * safeFps)) : 1;
    const frameIndex =
      safeDuration > 0
        ? Math.max(0, Math.min(totalFrames - 1, Math.round(source.currentTime * safeFps)))
        : 0;
    const fpsText = formatFpsCompact(safeFps, source.fpsEstimated);
    lastRenderDataRef.current = {
      kind: "video",
      frameIndex,
      totalFrames,
      metaText: `${fpsText} · ${formatMediaTime(source.currentTime)}`,
      metaTitle: `${fpsText} · ${formatMediaTime(source.currentTime)} / ${formatMediaTime(safeDuration)}`,
      playing: source.playing,
      loop: source.loop,
      speed: source.speed,
      disabled: source.disabled || safeDuration <= 0
    };
  }

  useEffect(() => {
    if (!isVisible) {
      setSpeedMenuOpen(false);
    }
  }, [isVisible]);

  // Register regional blur only while open/opening so the exit fade never leaves a hard blur box.
  useLayoutEffect(() => {
    if (!isVisible || !presence.present || !passiveBlur) return undefined;
    const surface = surfaceRef.current;
    if (!surface) return undefined;
    const unregister = passiveBlur.registerSurface("preview-frame-stepper", surface);
    passiveBlur.refreshGeometry();
    return unregister;
  }, [isVisible, passiveBlur, presence.present]);

  const syncPositionToBounds = useCallback(
    (forceReset = false) => {
      const bounds = stageRef.current?.getBoundingClientRect() ?? null;
      const surfaceRect = surfaceRef.current?.getBoundingClientRect();
      const width = surfaceRect && surfaceRect.width > 40 ? surfaceRect.width : PANEL_WIDTH_PX;
      const height =
        surfaceRect && surfaceRect.height > 32 ? surfaceRect.height : PANEL_ESTIMATED_HEIGHT_PX;
      setPosition((current) => {
        if (forceReset || !current || !hasUserMovedRef.current) {
          return resolveDefaultPosition(bounds, width, height, bottomClearancePx);
        }
        return clampPositionToBounds(current.x, current.y, width, height, bounds);
      });
    },
    [bottomClearancePx, stageRef]
  );

  useLayoutEffect(() => {
    if (!presence.present) return undefined;
    syncPositionToBounds(false);
    const raf = window.requestAnimationFrame(() => passiveBlur?.refreshGeometry());
    const stage = stageRef.current;
    const onResize = () => {
      syncPositionToBounds(false);
      passiveBlur?.refreshGeometry();
    };
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(onResize) : null;
    if (stage && observer) observer.observe(stage);
    window.addEventListener("resize", onResize);
    return () => {
      window.cancelAnimationFrame(raf);
      observer?.disconnect();
      window.removeEventListener("resize", onResize);
    };
  }, [bottomClearancePx, passiveBlur, presence.present, stageRef, syncPositionToBounds]);

  useLayoutEffect(() => {
    if (!isVisible || !presence.present || !passiveBlur) return undefined;
    passiveBlur.refreshGeometry();
    if (presence.phase !== "opening") return undefined;
    let rafId = 0;
    const start = performance.now();
    const trackEnter = (now: number) => {
      passiveBlur.refreshGeometry();
      if (now - start < ENTER_DURATION_MS + 32) {
        rafId = window.requestAnimationFrame(trackEnter);
      }
    };
    rafId = window.requestAnimationFrame(trackEnter);
    return () => {
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
    };
  }, [isVisible, passiveBlur, position?.x, position?.y, presence.phase, presence.present]);

  const handleHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button")) return;
    const current =
      position ??
      resolveDefaultPosition(
        stageRef.current?.getBoundingClientRect() ?? null,
        surfaceRef.current?.offsetWidth ?? PANEL_WIDTH_PX,
        surfaceRef.current?.offsetHeight ?? PANEL_ESTIMATED_HEIGHT_PX,
        bottomClearancePx
      );
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    setSpeedMenuOpen(false);
    setDragging(true);
    dragOriginRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: current.x,
      originY: current.y
    };
  };

  const handleHeaderPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragOriginRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const bounds = stageRef.current?.getBoundingClientRect() ?? null;
    const width = surfaceRef.current?.offsetWidth ?? PANEL_WIDTH_PX;
    const height = surfaceRef.current?.offsetHeight ?? PANEL_ESTIMATED_HEIGHT_PX;
    hasUserMovedRef.current = true;
    const next = clampPositionToBounds(
      drag.originX + (event.clientX - drag.startX),
      drag.originY + (event.clientY - drag.startY),
      width,
      height,
      bounds
    );
    setPosition(next);
  };

  const finishHeaderDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragOriginRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragOriginRef.current = null;
    setDragging(false);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore already released captures.
    }
    passiveBlur?.refreshGeometry();
  };

  const handleHeaderDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("button")) return;
    hasUserMovedRef.current = false;
    syncPositionToBounds(true);
  };

  const data = lastRenderDataRef.current;
  if (!presence.present || !data || typeof document === "undefined") {
    return null;
  }

  const maxFrameIndex = Math.max(0, data.totalFrames - 1);
  const progressFraction = maxFrameIndex > 0 ? Math.max(0, Math.min(1, data.frameIndex / maxFrameIndex)) : 0;

  const handlePlayPause = () => {
    if (!source) return;
    if (source.kind === "animated") {
      source.controller.playPause();
    } else {
      source.onPlayPause();
    }
  };

  const handleStep = (delta: number) => {
    if (!source) return;
    if (source.kind === "animated") {
      source.controller.step(delta);
    } else {
      source.onStep(delta);
    }
  };

  const handleSeekFrame = (frameIndex: number) => {
    if (!source || data.disabled) return;
    const clamped = Math.max(0, Math.min(maxFrameIndex, Math.round(frameIndex)));
    if (source.kind === "animated") {
      source.controller.seek(clamped);
    } else {
      source.onSeekFrame(clamped);
    }
  };

  const seekFromClientX = (clientX: number) => {
    const track = scrubberTrackRef.current;
    if (!track || maxFrameIndex <= 0) return;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;
    const fraction = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    handleSeekFrame(Math.round(fraction * maxFrameIndex));
  };

  const handleScrubberPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (data.disabled || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    scrubPointerIdRef.current = event.pointerId;
    setScrubbing(true);
    seekFromClientX(event.clientX);
  };

  const handleScrubberPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (scrubPointerIdRef.current !== event.pointerId) return;
    seekFromClientX(event.clientX);
  };

  const finishScrub = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (scrubPointerIdRef.current !== event.pointerId) return;
    scrubPointerIdRef.current = null;
    setScrubbing(false);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore already released captures.
    }
  };

  const handleScrubberKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (data.disabled) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      nextIndex = data.frameIndex - (event.shiftKey ? 10 : 1);
    } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      nextIndex = data.frameIndex + (event.shiftKey ? 10 : 1);
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = maxFrameIndex;
    }
    if (nextIndex !== null) {
      event.preventDefault();
      event.stopPropagation();
      handleSeekFrame(nextIndex);
    }
  };

  const handleSpeed = (speed: number) => {
    if (!source) return;
    if (source.kind === "animated") {
      source.controller.setSpeed(speed);
    } else {
      source.onSpeed(speed);
    }
    setSpeedMenuOpen(false);
  };

  const handleToggleLoop = () => {
    if (!source) return;
    if (source.kind === "animated") {
      source.controller.setLoop(!source.controller.getState().loop);
    } else {
      source.onToggleLoop();
    }
  };

  const pos = position ?? { x: PANEL_MARGIN_PX, y: PANEL_MARGIN_PX };

  return createPortal(
    <div
      aria-label={data.kind === "video" ? "视频逐帧调整" : "动图逐帧调整"}
      className="frame-stepper-float"
      data-dragging={dragging ? "true" : undefined}
      data-overlay-phase={presence.phase}
      data-skip-preview-pan="true"
      onContextMenu={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
      role="dialog"
      style={{
        left: `${pos.x}px`,
        top: `${pos.y}px`,
        width: `${PANEL_WIDTH_PX}px`
      }}
    >
      <OverlaySurface className="frame-stepper-surface" ref={surfaceRef} surfaceRole="popover">
        <div
          className="frame-stepper-header"
          onDoubleClick={handleHeaderDoubleClick}
          onLostPointerCapture={finishHeaderDrag}
          onPointerCancel={finishHeaderDrag}
          onPointerDown={handleHeaderPointerDown}
          onPointerMove={handleHeaderPointerMove}
          onPointerUp={finishHeaderDrag}
          title="拖动移动位置，双击复位"
        >
          <span aria-live="polite" className="frame-stepper-head-left">
            <AnimationFramesGlyph aria-hidden="true" className="frame-stepper-glyph" size={12} />
            <strong className="frame-stepper-count">
              {data.frameIndex + 1} / {data.totalFrames}
            </strong>
          </span>
          <span className="frame-stepper-head-right">
            <span className="frame-stepper-meta" title={data.metaTitle}>
              {data.metaText}
            </span>
            <button
              aria-label="关闭逐帧调整"
              className="frame-stepper-btn frame-stepper-btn--close"
              onClick={onClose}
              title="关闭"
              type="button"
            >
              <X aria-hidden="true" size={11} />
            </button>
          </span>
        </div>

        <div
          aria-disabled={data.disabled ? "true" : undefined}
          aria-label="帧位置"
          aria-valuemax={data.totalFrames}
          aria-valuemin={1}
          aria-valuenow={data.frameIndex + 1}
          aria-valuetext={`第 ${data.frameIndex + 1} 帧，共 ${data.totalFrames} 帧`}
          className="frame-stepper-scrubber"
          data-dragging={scrubbing ? "true" : undefined}
          data-pointer-glow="off"
          onDoubleClick={() => handleSeekFrame(0)}
          onKeyDown={handleScrubberKeyDown}
          onLostPointerCapture={finishScrub}
          onPointerCancel={finishScrub}
          onPointerDown={handleScrubberPointerDown}
          onPointerMove={handleScrubberPointerMove}
          onPointerUp={finishScrub}
          role="slider"
          tabIndex={data.disabled ? -1 : 0}
          title="拖动定位帧，双击回到第 1 帧"
        >
          <div className="frame-stepper-track" ref={scrubberTrackRef}>
            <span
              className="frame-stepper-track-fill"
              style={{ width: `${(progressFraction * 100).toFixed(3)}%` }}
            />
            <span
              className="frame-stepper-track-thumb"
              style={{ left: `${(progressFraction * 100).toFixed(3)}%` }}
            />
          </div>
        </div>

        <div className="frame-stepper-controls">
          <button
            aria-label="上一帧"
            className="frame-stepper-btn"
            data-shortcut-action="previewPreviousFrame"
            disabled={data.disabled}
            onClick={() => handleStep(-1)}
            title="上一帧"
            type="button"
          >
            <StepFramePrevGlyph aria-hidden="true" size={13} />
          </button>
          <button
            aria-label={data.playing ? "暂停" : "播放"}
            aria-pressed={data.playing}
            className="frame-stepper-btn frame-stepper-btn--play"
            data-active={data.playing ? "true" : undefined}
            data-shortcut-action="videoTogglePlayback"
            disabled={data.disabled}
            onClick={handlePlayPause}
            title={data.playing ? "暂停" : "播放"}
            type="button"
          >
            {data.playing ? (
              <Pause aria-hidden="true" size={12} />
            ) : (
              <Play aria-hidden="true" size={12} />
            )}
          </button>
          <button
            aria-label="下一帧"
            className="frame-stepper-btn"
            data-shortcut-action="previewNextFrame"
            disabled={data.disabled}
            onClick={() => handleStep(1)}
            title="下一帧"
            type="button"
          >
            <StepFrameNextGlyph aria-hidden="true" size={13} />
          </button>

          <span className="frame-stepper-spacer" />

          <button
            aria-expanded={speedMenuOpen}
            aria-haspopup="menu"
            aria-label="播放速度"
            className="frame-stepper-btn frame-stepper-btn--speed"
            data-active={speedMenuOpen ? "true" : undefined}
            disabled={data.disabled}
            onClick={() => {
              if (suppressNextSpeedClickRef.current) {
                suppressNextSpeedClickRef.current = false;
                return;
              }
              setSpeedMenuOpen((prev) => !prev);
            }}
            onPointerDown={() => {
              if (speedMenuOpen) {
                suppressNextSpeedClickRef.current = true;
              }
            }}
            ref={speedButtonRef}
            title="播放速度"
            type="button"
          >
            <span>{`${data.speed}×`}</span>
            <ChevronDown aria-hidden="true" size={10} />
          </button>

          <button
            aria-label={data.loop ? "取消循环播放" : "开启循环播放"}
            aria-pressed={data.loop}
            className="frame-stepper-btn frame-stepper-btn--loop"
            data-active={data.loop ? "true" : undefined}
            data-shortcut-action="videoToggleLoop"
            disabled={data.disabled}
            onClick={handleToggleLoop}
            title={data.loop ? "循环播放：开" : "循环播放：关"}
            type="button"
          >
            {data.loop ? (
              <VideoLoopOnGlyph aria-hidden="true" size={13} />
            ) : (
              <VideoLoopOffGlyph aria-hidden="true" size={13} />
            )}
          </button>
        </div>

        <AnchoredOverlay
          anchor={speedMenuOpen && isVisible ? speedMenuAnchor : null}
          ariaLabel="播放速度"
          className="overlay-titlebar-popover frame-stepper-speed-popover"
          id={SPEED_MENU_ID}
          minWidth={92}
          onDismiss={() => setSpeedMenuOpen(false)}
          open={speedMenuOpen && isVisible}
          placement="top-end"
          restoreFocusTarget={speedButtonRef.current}
          role="menu"
          rootId="select"
        >
          <OverlayMenuList ariaLabel="播放速度" className="frame-stepper-speed-menu">
            {ANIMATED_PLAYBACK_SPEEDS.map((speed) => {
              const selected = Math.abs(data.speed - speed) < 0.01;
              return (
                <OverlayMenuItem
                  key={speed}
                  onClick={() => handleSpeed(speed)}
                  selected={selected}
                >
                  <span className="frame-stepper-speed-label">{`${speed}×`}</span>
                  <span aria-hidden="true" className="frame-stepper-speed-check">
                    {selected ? <Check size={12} /> : null}
                  </span>
                </OverlayMenuItem>
              );
            })}
          </OverlayMenuList>
        </AnchoredOverlay>
      </OverlaySurface>
    </div>,
    document.body
  );
}
