import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent
} from "react";
import type { MediaRecord } from "@mangoo/core-client";
import { ExitFullscreen, Fullscreen, Pause, Play, Volume2, VolumeX } from "../../design/icons";
import {
  AnimationFramesGlyph,
  VideoLoopOffGlyph,
  VideoLoopOnGlyph
} from "../../design/layoutModeGlyphs";
import { ParameterSlider } from "../../design/ParameterSlider";
import { LiquidGlassButton } from "../../design/liquid-glass";
import { createVideoPlaybackLease, type VideoPlaybackLease } from "../../core/videoPlaybackSession";
import {
  EMPTY_VIDEO_PLAYBACK_SNAPSHOT,
  clampSeekTime,
  formatMediaTime,
  playbackProgress,
  type VideoPlaybackSnapshot
} from "./videoPlayback";
import "./videoScrubber.css";

const NATIVE_SEEK_PREVIEW_EXTENSIONS = new Set([
  "mp4",
  "webm",
  "m4v",
  "mov",
  "mkv",
  "ogv",
  "3gp",
  "3gpp"
]);

const PREVIEW_CANVAS_MAX_W = 164;
const PREVIEW_CANVAS_MAX_H = 96;
const PREVIEW_CACHE_LIMIT = 90;
const DRAG_LIVE_SEEK_THROTTLE_MS = 85;
const PREVIEW_LEASE_IDLE_MS = 25_000;

function quantizePreviewTime(time: number, duration: number): number {
  const step =
    duration <= 15
      ? 0.25
      : duration <= 120
        ? 0.5
        : duration <= 600
          ? 1
          : Math.max(1.5, Math.round(duration / 300));
  return Math.min(Math.max(0, Math.round(time / step) * step), Math.max(0, duration - 0.02));
}

function canUseNativeFramePreview(media?: Pick<MediaRecord, "id" | "ext"> | null): boolean {
  if (!media) return false;
  const ext = media.ext?.replace(/^\./, "").toLowerCase() ?? "";
  return !ext || NATIVE_SEEK_PREVIEW_EXTENSIONS.has(ext);
}

interface HoverPreviewState {
  visible: boolean;
  fraction: number;
  time: number;
  centerX: number;
}

export function VideoPlaybackControls({
  disabled,
  frameStepperOpen = false,
  fullscreen = false,
  media,
  onSeek,
  onSeekEnd,
  onSeekStart,
  onToggleFrameStepper,
  onToggleFullscreen,
  onToggleLoop,
  onToggleMuted,
  onTogglePlayback,
  onVolumeChange,
  state
}: {
  disabled: boolean;
  frameStepperOpen?: boolean;
  fullscreen?: boolean;
  media?: Pick<MediaRecord, "id" | "ext"> | null;
  onSeek: (time: number, options?: { commit?: boolean }) => void;
  onSeekEnd?: (time: number) => void;
  onSeekStart?: () => void;
  onToggleFrameStepper?: () => void;
  onToggleFullscreen?: () => void;
  onToggleLoop?: () => void;
  onToggleMuted: () => void;
  onTogglePlayback: () => void;
  onVolumeChange: (volume: number) => void;
  state: VideoPlaybackSnapshot;
}) {
  const duration = Number.isFinite(state.duration) && state.duration > 0 ? state.duration : 0;
  const scrubberRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [dragFraction, setDragFraction] = useState<number | null>(null);
  const dragPointerIdRef = useRef<number | null>(null);
  const dragFractionRef = useRef<number | null>(null);
  const lastLiveSeekAtRef = useRef(0);
  const liveSeekTimerRef = useRef<number | null>(null);
  const pendingLiveSeekTimeRef = useRef<number | null>(null);

  const [hoverPreview, setHoverPreview] = useState<HoverPreviewState>({
    visible: false,
    fraction: 0,
    time: 0,
    centerX: 0
  });
  const [hasPreviewFrame, setHasPreviewFrame] = useState(false);

  // Dedicated offscreen video + playback lease for hover/drag frame thumbnails.
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const previewLeaseRef = useRef<VideoPlaybackLease | null>(null);
  const previewLeaseAbortRef = useRef<AbortController | null>(null);
  const previewIdleTimerRef = useRef<number | null>(null);
  const previewReadyRef = useRef(false);
  const previewSeekingRef = useRef(false);
  const previewPendingTargetRef = useRef<number | null>(null);
  const previewActiveTargetRef = useRef<number | null>(null);
  const previewUnsupportedRef = useRef(false);
  const previewFrameCacheRef = useRef<Map<number, HTMLCanvasElement>>(new Map());
  const previewMediaIdRef = useRef<number | null>(null);

  const paintCanvasFrame = useCallback((source: HTMLCanvasElement | HTMLVideoElement) => {
    const target = previewCanvasRef.current;
    if (!target) return false;
    const sourceW = source instanceof HTMLVideoElement ? source.videoWidth : source.width;
    const sourceH = source instanceof HTMLVideoElement ? source.videoHeight : source.height;
    if (sourceW <= 0 || sourceH <= 0) return false;
    const scale = Math.min(PREVIEW_CANVAS_MAX_W / sourceW, PREVIEW_CANVAS_MAX_H / sourceH, 1);
    const drawW = Math.max(1, Math.round(sourceW * scale));
    const drawH = Math.max(1, Math.round(sourceH * scale));
    if (target.width !== drawW || target.height !== drawH) {
      target.width = drawW;
      target.height = drawH;
    }
    const ctx = target.getContext("2d");
    if (!ctx) return false;
    ctx.clearRect(0, 0, drawW, drawH);
    ctx.drawImage(source, 0, 0, drawW, drawH);
    return true;
  }, []);

  const disposePreviewDecoder = useCallback(() => {
    if (previewIdleTimerRef.current !== null) {
      window.clearTimeout(previewIdleTimerRef.current);
      previewIdleTimerRef.current = null;
    }
    previewLeaseAbortRef.current?.abort();
    previewLeaseAbortRef.current = null;
    previewLeaseRef.current?.release();
    previewLeaseRef.current = null;
    const video = previewVideoRef.current;
    if (video) {
      video.onloadedmetadata = null;
      video.onseeked = null;
      video.onerror = null;
      video.removeAttribute("src");
      video.load();
      previewVideoRef.current = null;
    }
    previewReadyRef.current = false;
    previewSeekingRef.current = false;
    previewPendingTargetRef.current = null;
    previewActiveTargetRef.current = null;
  }, []);

  useEffect(() => {
    if (previewMediaIdRef.current !== (media?.id ?? null)) {
      previewMediaIdRef.current = media?.id ?? null;
      disposePreviewDecoder();
      previewFrameCacheRef.current.clear();
      previewUnsupportedRef.current = !canUseNativeFramePreview(media);
      setHasPreviewFrame(false);
    }
  }, [disposePreviewDecoder, media]);

  useEffect(() => {
    return () => {
      if (liveSeekTimerRef.current !== null) {
        window.clearTimeout(liveSeekTimerRef.current);
        liveSeekTimerRef.current = null;
      }
      disposePreviewDecoder();
      previewFrameCacheRef.current.clear();
    };
  }, [disposePreviewDecoder]);

  const schedulePreviewIdleDispose = useCallback(() => {
    if (previewIdleTimerRef.current !== null) {
      window.clearTimeout(previewIdleTimerRef.current);
    }
    previewIdleTimerRef.current = window.setTimeout(() => {
      previewIdleTimerRef.current = null;
      disposePreviewDecoder();
    }, PREVIEW_LEASE_IDLE_MS);
  }, [disposePreviewDecoder]);

  const pumpPreviewSeek = useCallback(() => {
    const video = previewVideoRef.current;
    if (!video || !previewReadyRef.current || previewSeekingRef.current) return;
    const target = previewPendingTargetRef.current;
    if (target === null) return;
    previewPendingTargetRef.current = null;

    const cached = previewFrameCacheRef.current.get(target);
    if (cached) {
      if (paintCanvasFrame(cached)) {
        setHasPreviewFrame(true);
      }
      return;
    }

    previewSeekingRef.current = true;
    previewActiveTargetRef.current = target;
    try {
      const safeDuration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : duration;
      const clamped = clampSeekTime(target, safeDuration);
      if (Math.abs(video.currentTime - clamped) < 0.015 && video.readyState >= 2) {
        previewSeekingRef.current = false;
        const snapshot = document.createElement("canvas");
        const scale = Math.min(
          PREVIEW_CANVAS_MAX_W / Math.max(1, video.videoWidth),
          PREVIEW_CANVAS_MAX_H / Math.max(1, video.videoHeight),
          1
        );
        snapshot.width = Math.max(1, Math.round(video.videoWidth * scale));
        snapshot.height = Math.max(1, Math.round(video.videoHeight * scale));
        snapshot.getContext("2d")?.drawImage(video, 0, 0, snapshot.width, snapshot.height);
        previewFrameCacheRef.current.set(target, snapshot);
        if (paintCanvasFrame(snapshot)) {
          setHasPreviewFrame(true);
        }
        return;
      }
      video.currentTime = clamped;
    } catch {
      previewSeekingRef.current = false;
    }
  }, [duration, paintCanvasFrame]);

  const ensurePreviewDecoder = useCallback(() => {
    if (!media || previewUnsupportedRef.current || previewVideoRef.current || previewLeaseAbortRef.current) {
      return;
    }
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.crossOrigin = "anonymous";
    previewVideoRef.current = video;

    const controller = new AbortController();
    previewLeaseAbortRef.current = controller;

    video.onloadedmetadata = () => {
      if (controller.signal.aborted) return;
      if (video.videoWidth <= 0 || video.videoHeight <= 0) {
        previewUnsupportedRef.current = true;
        disposePreviewDecoder();
        return;
      }
      previewReadyRef.current = true;
      pumpPreviewSeek();
    };

    video.onseeked = () => {
      previewSeekingRef.current = false;
      if (controller.signal.aborted) return;
      const bucket = previewActiveTargetRef.current;
      if (bucket !== null && video.videoWidth > 0 && video.videoHeight > 0) {
        const scale = Math.min(
          PREVIEW_CANVAS_MAX_W / video.videoWidth,
          PREVIEW_CANVAS_MAX_H / video.videoHeight,
          1
        );
        const snapshot = document.createElement("canvas");
        snapshot.width = Math.max(1, Math.round(video.videoWidth * scale));
        snapshot.height = Math.max(1, Math.round(video.videoHeight * scale));
        const snapCtx = snapshot.getContext("2d");
        if (snapCtx) {
          snapCtx.drawImage(video, 0, 0, snapshot.width, snapshot.height);
          previewFrameCacheRef.current.delete(bucket);
          previewFrameCacheRef.current.set(bucket, snapshot);
          while (previewFrameCacheRef.current.size > PREVIEW_CACHE_LIMIT) {
            const oldestKey = previewFrameCacheRef.current.keys().next().value;
            if (oldestKey === undefined) break;
            previewFrameCacheRef.current.delete(oldestKey);
          }
          if (paintCanvasFrame(snapshot)) {
            setHasPreviewFrame(true);
          }
        }
      }
      if (previewPendingTargetRef.current !== null) {
        pumpPreviewSeek();
      }
    };

    video.onerror = () => {
      previewUnsupportedRef.current = true;
      disposePreviewDecoder();
    };

    void createVideoPlaybackLease(
      media.id,
      controller.signal,
      () => {
        disposePreviewDecoder();
      },
      (replacementSrc) => {
        if (!controller.signal.aborted && previewVideoRef.current === video) {
          video.src = replacementSrc;
        }
      }
    )
      .then((lease) => {
        if (controller.signal.aborted) {
          lease.release();
          return;
        }
        previewLeaseRef.current = lease;
        video.src = lease.session.src;
      })
      .catch(() => {
        disposePreviewDecoder();
      });
  }, [disposePreviewDecoder, media, paintCanvasFrame, pumpPreviewSeek]);

  const requestFramePreviewAt = useCallback(
    (time: number) => {
      if (duration <= 0 || previewUnsupportedRef.current || !media) return;
      schedulePreviewIdleDispose();
      const bucket = quantizePreviewTime(time, duration);
      const cached = previewFrameCacheRef.current.get(bucket);
      if (cached) {
        previewFrameCacheRef.current.delete(bucket);
        previewFrameCacheRef.current.set(bucket, cached);
        if (paintCanvasFrame(cached)) {
          setHasPreviewFrame(true);
        }
        return;
      }
      previewPendingTargetRef.current = bucket;
      ensurePreviewDecoder();
      pumpPreviewSeek();
    },
    [duration, ensurePreviewDecoder, media, paintCanvasFrame, pumpPreviewSeek, schedulePreviewIdleDispose]
  );

  const computePointerFraction = useCallback(
    (clientX: number): { fraction: number; centerX: number; width: number } => {
      const scrubber = scrubberRef.current;
      if (!scrubber) return { fraction: 0, centerX: 0, width: 0 };
      const scrubberRect = scrubber.getBoundingClientRect();
      const trackRect = trackRef.current?.getBoundingClientRect() ?? scrubberRect;
      const trackWidth = Math.max(1, trackRect.width);
      const rawTrackX = Math.min(trackWidth, Math.max(0, clientX - trackRect.left));
      const fraction = rawTrackX / trackWidth;
      const scrubberWidth = Math.max(1, scrubberRect.width);
      const rawScrubberX = rawTrackX + (trackRect.left - scrubberRect.left);
      const halfPopover = hasPreviewFrame ? 90 : 30;
      const minX = Math.min(scrubberWidth / 2, halfPopover);
      const maxX = Math.max(scrubberWidth / 2, scrubberWidth - halfPopover);
      const centerX = Math.min(maxX, Math.max(minX, rawScrubberX));
      return { fraction, centerX, width: trackWidth };
    },
    [hasPreviewFrame]
  );

  const scheduleThrottledLiveSeek = useCallback(
    (time: number) => {
      const now = performance.now();
      const elapsed = now - lastLiveSeekAtRef.current;
      if (elapsed >= DRAG_LIVE_SEEK_THROTTLE_MS) {
        lastLiveSeekAtRef.current = now;
        pendingLiveSeekTimeRef.current = null;
        if (liveSeekTimerRef.current !== null) {
          window.clearTimeout(liveSeekTimerRef.current);
          liveSeekTimerRef.current = null;
        }
        onSeek(time, { commit: false });
        return;
      }
      pendingLiveSeekTimeRef.current = time;
      if (liveSeekTimerRef.current === null) {
        liveSeekTimerRef.current = window.setTimeout(() => {
          liveSeekTimerRef.current = null;
          const pending = pendingLiveSeekTimeRef.current;
          pendingLiveSeekTimeRef.current = null;
          if (pending !== null && dragFractionRef.current !== null) {
            lastLiveSeekAtRef.current = performance.now();
            onSeek(pending, { commit: false });
          }
        }, Math.max(12, DRAG_LIVE_SEEK_THROTTLE_MS - elapsed));
      }
    },
    [onSeek]
  );

  const handleScrubberPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || duration <= 0 || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const { fraction, centerX } = computePointerFraction(event.clientX);
    const targetTime = clampSeekTime(fraction * duration, duration);
    dragPointerIdRef.current = event.pointerId;
    dragFractionRef.current = fraction;
    setDragFraction(fraction);
    setHoverPreview({ visible: true, fraction, time: targetTime, centerX });
    event.currentTarget.setPointerCapture(event.pointerId);
    onSeekStart?.();
    requestFramePreviewAt(targetTime);
    scheduleThrottledLiveSeek(targetTime);
  };

  const handleScrubberPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || duration <= 0) return;
    const { fraction, centerX } = computePointerFraction(event.clientX);
    const targetTime = clampSeekTime(fraction * duration, duration);
    setHoverPreview({ visible: true, fraction, time: targetTime, centerX });
    requestFramePreviewAt(targetTime);

    if (dragPointerIdRef.current === event.pointerId) {
      event.preventDefault();
      event.stopPropagation();
      dragFractionRef.current = fraction;
      setDragFraction(fraction);
      scheduleThrottledLiveSeek(targetTime);
    }
  };

  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    if (dragPointerIdRef.current !== event.pointerId) return;
    dragPointerIdRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (liveSeekTimerRef.current !== null) {
      window.clearTimeout(liveSeekTimerRef.current);
      liveSeekTimerRef.current = null;
    }
    const finalFraction = dragFractionRef.current;
    dragFractionRef.current = null;
    setDragFraction(null);
    if (!cancelled && finalFraction !== null && duration > 0) {
      const targetTime = clampSeekTime(finalFraction * duration, duration);
      onSeek(targetTime, { commit: true });
      onSeekEnd?.(targetTime);
    } else if (finalFraction !== null && duration > 0) {
      onSeekEnd?.(clampSeekTime(finalFraction * duration, duration));
    }
    if (cancelled) {
      setHoverPreview((prev) => ({ ...prev, visible: false }));
      return;
    }
    const node = scrubberRef.current;
    if (node) {
      const rect = node.getBoundingClientRect();
      const inside =
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom;
      if (!inside) {
        setHoverPreview((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      }
    }
  };

  const handleScrubberPointerLeave = () => {
    if (dragPointerIdRef.current === null) {
      setHoverPreview((prev) => (prev.visible ? { ...prev, visible: false } : prev));
    }
  };

  const handleScrubberKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || duration <= 0) return;
    const step = event.shiftKey ? 10 : 5;
    let targetTime: number | null = null;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      targetTime = clampSeekTime(state.currentTime - step, duration);
    } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      targetTime = clampSeekTime(state.currentTime + step, duration);
    } else if (event.key === "PageDown") {
      targetTime = clampSeekTime(state.currentTime - 15, duration);
    } else if (event.key === "PageUp") {
      targetTime = clampSeekTime(state.currentTime + 15, duration);
    } else if (event.key === "Home") {
      targetTime = 0;
    } else if (event.key === "End") {
      targetTime = duration;
    }
    if (targetTime !== null) {
      event.preventDefault();
      event.stopPropagation();
      onSeek(targetTime, { commit: true });
    }
  };

  const isDragging = dragFraction !== null;
  const displayProgress = isDragging ? dragFraction : playbackProgress(state.currentTime, duration);
  const displayTime = isDragging ? dragFraction * duration : state.currentTime;
  const bufferedFraction = Math.min(1, Math.max(0, state.bufferedFraction ?? 0));
  const isBuffering = Boolean(state.buffering || (disabled && duration === 0));
  const timeClass = duration >= 3600 ? "video-playback-time video-timeline-time video-timeline-time--long" : "video-playback-time video-timeline-time video-timeline-time--short";

  return (
    <div
      aria-label="Video playback controls"
      className="video-playback-controls"
      data-skip-preview-pan="true"
      role="group"
    >
      <LiquidGlassButton
        aria-label={state.playing ? "Pause video" : "Play video"}
        className="titlebar-icon-button video-playback-button"
        data-shortcut-action="videoTogglePlayback"
        disabled={disabled}
        onClick={onTogglePlayback}
        title={state.playing ? "Pause" : "Play"}
        tone="control"
        variant="clear"
      >
        {state.playing ? <Pause aria-hidden="true" size={15} /> : <Play aria-hidden="true" size={15} />}
      </LiquidGlassButton>

      <span className={timeClass}>{formatMediaTime(displayTime)}</span>
      <div
        aria-disabled={disabled || duration <= 0 ? "true" : undefined}
        aria-label="Video position"
        aria-valuemax={Math.round(duration)}
        aria-valuemin={0}
        aria-valuenow={Math.round(displayTime)}
        aria-valuetext={`${formatMediaTime(displayTime)} / ${formatMediaTime(duration)}`}
        className="video-timeline-scrubber"
        data-buffering={isBuffering ? "true" : undefined}
        data-dragging={isDragging ? "true" : undefined}
        data-hovering={hoverPreview.visible ? "true" : undefined}
        data-pointer-glow="off"
        onKeyDown={handleScrubberKeyDown}
        onLostPointerCapture={(event) => finishDrag(event, false)}
        onPointerCancel={(event) => finishDrag(event, true)}
        onPointerDown={handleScrubberPointerDown}
        onPointerLeave={handleScrubberPointerLeave}
        onPointerMove={handleScrubberPointerMove}
        onPointerUp={(event) => finishDrag(event, false)}
        ref={scrubberRef}
        role="slider"
        tabIndex={disabled || duration <= 0 ? -1 : 0}
      >
        <div
          aria-hidden="true"
          className="video-timeline-preview-popover"
          data-has-frame={hasPreviewFrame ? "true" : "false"}
          data-visible={hoverPreview.visible && duration > 0 ? "true" : "false"}
          style={{ left: `${hoverPreview.centerX}px` }}
        >
          <div
            className="video-timeline-preview-frame-shell"
            style={{ display: hasPreviewFrame ? undefined : "none" }}
          >
            <canvas className="video-timeline-preview-canvas" ref={previewCanvasRef} />
          </div>
          <span className="video-timeline-preview-time">{formatMediaTime(hoverPreview.time)}</span>
        </div>

        <div className="video-timeline-track" ref={trackRef}>
          <div className="video-timeline-track-fill-clip">
            <div
              className="video-timeline-buffered"
              style={{ width: `${Math.round(bufferedFraction * 10000) / 100}%` }}
            />
            <div
              className="video-timeline-hover-fill"
              style={{ width: `${Math.round(hoverPreview.fraction * 10000) / 100}%` }}
            />
            <div
              className="video-timeline-progress"
              style={{ width: `${Math.round(displayProgress * 10000) / 100}%` }}
            />
            <div className="video-timeline-loading" />
          </div>
          <div
            className="video-timeline-hover-marker"
            style={{ left: `${Math.round(hoverPreview.fraction * 10000) / 100}%` }}
          />
          <div
            className="video-timeline-thumb"
            style={{ left: `${Math.round(displayProgress * 10000) / 100}%` }}
          />
        </div>
      </div>
      <span className={timeClass}>{formatMediaTime(duration)}</span>

      <LiquidGlassButton
        aria-label={state.muted ? "Unmute video" : "Mute video"}
        className="titlebar-icon-button video-playback-button"
        data-shortcut-action="videoToggleMute"
        disabled={disabled}
        onClick={onToggleMuted}
        title={state.muted ? "Unmute" : "Mute"}
        tone="control"
        variant="clear"
      >
        {state.muted || state.volume === 0 ? (
          <VolumeX aria-hidden="true" size={15} />
        ) : (
          <Volume2 aria-hidden="true" size={15} />
        )}
      </LiquidGlassButton>
      <label className="video-volume-range-control" data-pointer-glow="off">
        <ParameterSlider
          aria-label="Video volume"
          disabled={disabled}
          max="1"
          min="0"
          onChange={onVolumeChange}
          resetLabel={`${EMPTY_VIDEO_PLAYBACK_SNAPSHOT.volume * 100}%`}
          resetValue={EMPTY_VIDEO_PLAYBACK_SNAPSHOT.volume}
          step="0.01"
          value={state.volume}
        />
      </label>
      {onToggleLoop ? (
        <LiquidGlassButton
          active={state.loop}
          aria-label={state.loop ? "取消循环播放" : "开启循环播放"}
          aria-pressed={state.loop}
          className="titlebar-icon-button video-playback-button video-playback-loop-button"
          data-shortcut-action="videoToggleLoop"
          disabled={disabled}
          onClick={onToggleLoop}
          title={state.loop ? "循环播放：开" : "循环播放：关"}
          tone="control"
          variant="clear"
        >
          {state.loop ? (
            <VideoLoopOnGlyph aria-hidden="true" size={16} />
          ) : (
            <VideoLoopOffGlyph aria-hidden="true" size={16} />
          )}
        </LiquidGlassButton>
      ) : null}
      {onToggleFrameStepper ? (
        <LiquidGlassButton
          active={frameStepperOpen}
          aria-label={frameStepperOpen ? "关闭逐帧调整" : "打开逐帧调整"}
          aria-pressed={frameStepperOpen}
          className="titlebar-icon-button video-playback-button video-playback-loop-button"
          data-shortcut-action="previewPreviousFrame previewNextFrame"
          disabled={disabled}
          onClick={onToggleFrameStepper}
          title="逐帧调整"
          tone="control"
          variant="clear"
        >
          <AnimationFramesGlyph aria-hidden="true" size={16} />
        </LiquidGlassButton>
      ) : null}
      {onToggleFullscreen ? (
        <LiquidGlassButton
          active={fullscreen}
          aria-label={fullscreen ? "退出全屏" : "全屏播放"}
          aria-pressed={fullscreen}
          className="titlebar-icon-button video-playback-button"
          data-shortcut-action="videoToggleFullscreen"
          disabled={disabled}
          onClick={onToggleFullscreen}
          title={fullscreen ? "退出全屏" : "全屏播放"}
          tone="control"
          variant="clear"
        >
          {fullscreen ? (
            <ExitFullscreen aria-hidden="true" size={15} />
          ) : (
            <Fullscreen aria-hidden="true" size={15} />
          )}
        </LiquidGlassButton>
      ) : null}
      {state.autoplayBlocked ? (
        <span className="video-autoplay-status" role="status">Click play to start</span>
      ) : null}
    </div>
  );
}
