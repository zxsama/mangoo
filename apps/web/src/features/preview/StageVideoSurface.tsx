import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject
} from "react";
import { flushSync } from "react-dom";
import type { MediaRecord } from "@mangoo/core-client";

import { ExitFullscreen, Fullscreen, Pause, Play, Volume2, VolumeX } from "../../design/icons";
import {
  mediaPreviewContentSignature,
  mediaThumbnailContentSignature,
  previewPlaceholderDataUrl,
  readCachedThumbnailObjectUrl,
  thumbnailObjectUrlCacheKey
} from "../../core/mediaResources";
import { openVideoSource } from "../../core/videoPlaybackSession";
import { isEmptyMediaFile, PreviewFailureNotice } from "./PreviewFailureNotice";
import { waitForVideoFrameReady } from "./videoFrameReady";
import {
  attemptVideoAutoplay,
  clampSeekTime,
  formatMediaTime,
  isAutoplayPolicyError,
  playbackProgress,
  readPreferredVideoAudio,
  writePreferredVideoAudio
} from "./videoPlayback";
import {
  readSessionVideoPosition,
  writeSessionVideoPosition
} from "./videoSessionPosition";

type VideoElementWithFrameCallback = HTMLVideoElement & {
  requestVideoFrameCallback?: (callback: () => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

export interface StageVideoController {
  mediaId: number;
  element: HTMLVideoElement;
  togglePlayback: () => void;
  toggleMuted: () => void;
}

export const StageVideoContext = createContext<((controller: StageVideoController) => () => void) | null>(null);

export interface StageVideoSurfaceProps {
  media: MediaRecord;
  viewportRef: RefObject<HTMLDivElement | null>;
  active: boolean;
  playbackActive: boolean;
  audioFocused?: boolean;
  fullscreen?: boolean;
  showControls: boolean;
  classPrefix: "manga-scroll" | "double-page";
  onMeasure: (size: { naturalWidth: number; naturalHeight: number }) => void;
  onFirstPaint?: () => void;
  onFailed?: () => void;
  onToggleFullscreen?: (media: MediaRecord) => void;
}

export function StageVideoSurface({
  media,
  viewportRef,
  active,
  playbackActive,
  audioFocused = true,
  fullscreen = false,
  showControls,
  classPrefix,
  onMeasure,
  onFirstPaint,
  onFailed,
  onToggleFullscreen
}: StageVideoSurfaceProps) {
  const shellRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const canvasCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const playbackRef = useRef<ReturnType<typeof openVideoSource> | null>(null);

  const mediaRef = useRef(media);
  mediaRef.current = media;
  const onMeasureRef = useRef(onMeasure);
  onMeasureRef.current = onMeasure;
  const onFirstPaintRef = useRef(onFirstPaint);
  onFirstPaintRef.current = onFirstPaint;
  const onFailedRef = useRef(onFailed);
  onFailedRef.current = onFailed;

  const playbackActiveRef = useRef(playbackActive);
  playbackActiveRef.current = playbackActive;
  const audioFocusedRef = useRef(audioFocused);
  audioFocusedRef.current = audioFocused;
  const isVisibleRef = useRef(classPrefix === "double-page");
  const userPausedRef = useRef(false);
  const userMutedRef = useRef(readPreferredVideoAudio().muted);
  const unmutingProgrammaticallyRef = useRef(false);
  const programmaticPauseRef = useRef(false);
  const autoplayInFlightRef = useRef(false);
  const requestSeqRef = useRef(0);
  const metadataAcceptedRef = useRef(false);
  const pendingRestoreSeekRef = useRef(false);
  const pendingRestoreSeekTimerRef = useRef<number | null>(null);
  const committingRef = useRef(false);
  const frameCommittedRef = useRef(false);
  const frameCancelRef = useRef<(() => void) | null>(null);
  const readyReportedRef = useRef(false);
  const scrubPointerIdRef = useRef<number | null>(null);

  const [src, setSrc] = useState<string | null>(null);
  const [frameReady, setFrameReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(() => readPreferredVideoAudio().muted || !audioFocused);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [scrubFraction, setScrubFraction] = useState<number | null>(null);

  const contentSignature = mediaPreviewContentSignature(media);
  const contentSignatureRef = useRef(contentSignature);
  contentSignatureRef.current = contentSignature;
  const thumbnailSignature = mediaThumbnailContentSignature(media);

  const poster = useMemo(() => {
    const currentMedia = mediaRef.current;
    return (
      readCachedThumbnailObjectUrl(
        thumbnailObjectUrlCacheKey(currentMedia.id, thumbnailSignature, null)
      ) ??
      previewPlaceholderDataUrl(currentMedia) ??
      undefined
    );
  }, [media.id, media.previewPlaceholder, thumbnailSignature]);

  const drawVideoFrameToCanvas = useCallback((video: HTMLVideoElement | null): boolean => {
    const canvas = canvasRef.current;
    const ctx = canvasCtxRef.current;
    if (!canvas || !ctx || !video || video.readyState < 2) {
      return false;
    }
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (width <= 0 || height <= 0) {
      return false;
    }
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    try {
      ctx.drawImage(video, 0, 0, width, height);
      return true;
    } catch {
      return false;
    }
  }, []);

  const handleCanvasRef = useCallback(
    (node: HTMLCanvasElement | null) => {
      canvasRef.current = node;
      if (!node) {
        canvasCtxRef.current = null;
        return;
      }
      let ctx: CanvasRenderingContext2D | null = null;
      try {
        ctx = node.getContext("2d", { alpha: false });
      } catch {
        ctx = null;
      }
      canvasCtxRef.current = ctx;
      if (ctx && frameCommittedRef.current) {
        drawVideoFrameToCanvas(videoRef.current);
      }
    },
    [drawVideoFrameToCanvas]
  );

  const clearPendingRestoreSeek = useCallback(() => {
    pendingRestoreSeekRef.current = false;
    if (pendingRestoreSeekTimerRef.current !== null) {
      window.clearTimeout(pendingRestoreSeekTimerRef.current);
      pendingRestoreSeekTimerRef.current = null;
    }
  }, []);

  const saveSessionPosition = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.readyState < 1 || !Number.isFinite(video.currentTime)) return;
    writeSessionVideoPosition(
      mediaRef.current.id,
      contentSignatureRef.current,
      video.currentTime,
      video.duration
    );
  }, []);

  const syncControlSnapshot = useCallback((video: HTMLVideoElement | null) => {
    if (!video) return;
    const nextDuration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const nextTime = Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0;
    const nextPlaying = !video.paused && !video.ended;
    const nextMuted = video.muted;
    setDuration((prev) => (Math.abs(prev - nextDuration) < 0.01 ? prev : nextDuration));
    setCurrentTime((prev) => (Math.abs(prev - nextTime) < 0.04 ? prev : nextTime));
    setPlaying((prev) => (prev === nextPlaying ? prev : nextPlaying));
    setMuted((prev) => (prev === nextMuted ? prev : nextMuted));
  }, []);

  const pauseProgrammatically = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.paused) return;
    saveSessionPosition();
    programmaticPauseRef.current = true;
    video.pause();
  }, [saveSessionPosition]);

  const syncAutoplay = useCallback(() => {
    const video = videoRef.current;
    if (!video || !frameCommittedRef.current) return;
    const shouldPlay = playbackActiveRef.current && isVisibleRef.current;
    if (!shouldPlay) {
      pauseProgrammatically();
      return;
    }
    if (userPausedRef.current || autoplayInFlightRef.current || !video.getAttribute("src") || video.readyState < 2) {
      return;
    }
    const preferredAudio = readPreferredVideoAudio();
    const shouldMute = userMutedRef.current || preferredAudio.muted || !audioFocusedRef.current;
    video.volume = preferredAudio.volume;
    if (!video.paused && !video.ended) {
      if (shouldMute) {
        if (!video.muted) {
          video.muted = true;
          syncControlSnapshot(video);
        }
        return;
      }
      if (video.muted) {
        unmutingProgrammaticallyRef.current = true;
        video.muted = false;
        window.queueMicrotask(() => {
          unmutingProgrammaticallyRef.current = false;
        });
        if (video.paused) {
          autoplayInFlightRef.current = true;
          void attemptVideoAutoplay(video, {
            preferredMuted: false,
            preferredVolume: preferredAudio.volume
          }).finally(() => {
            autoplayInFlightRef.current = false;
            syncControlSnapshot(videoRef.current);
          });
        } else {
          syncControlSnapshot(video);
        }
      }
      return;
    }
    autoplayInFlightRef.current = true;
    const playPromise = attemptVideoAutoplay(video, {
      preferredMuted: shouldMute,
      preferredVolume: preferredAudio.volume
    });
    void playPromise.finally(() => {
      autoplayInFlightRef.current = false;
      const currentVideo = videoRef.current;
      if (
        currentVideo &&
        (!playbackActiveRef.current || !isVisibleRef.current || userPausedRef.current) &&
        !currentVideo.paused
      ) {
        programmaticPauseRef.current = true;
        currentVideo.pause();
      }
      syncControlSnapshot(currentVideo);
    });
  }, [pauseProgrammatically, syncControlSnapshot]);

  const scheduleFrameCommit = useCallback(
    (video: HTMLVideoElement, seq: number) => {
      if (
        frameCommittedRef.current ||
        committingRef.current ||
        seq !== requestSeqRef.current ||
        video.readyState < 2
      ) {
        return;
      }
      committingRef.current = true;
      frameCancelRef.current?.();
      frameCancelRef.current = waitForVideoFrameReady(
        video,
        () => {
          frameCancelRef.current = null;
          committingRef.current = false;
          if (seq !== requestSeqRef.current) return;
          frameCommittedRef.current = true;
          drawVideoFrameToCanvas(video);
          flushSync(() => {
            setFrameReady(true);
          });
          syncControlSnapshot(video);
          if (!readyReportedRef.current) {
            readyReportedRef.current = true;
            onFirstPaintRef.current?.();
          }
          if (!playbackActiveRef.current || !isVisibleRef.current || userPausedRef.current) {
            pauseProgrammatically();
          } else {
            syncAutoplay();
          }
        },
        { fallbackTimeoutMs: 280, playMuted: true }
      );
    },
    [drawVideoFrameToCanvas, pauseProgrammatically, syncAutoplay, syncControlSnapshot]
  );

  const tryBeginRestoreSeek = useCallback(
    (video: HTMLVideoElement, seq: number): boolean => {
      const savedPosition = readSessionVideoPosition(
        mediaRef.current.id,
        contentSignatureRef.current
      );
      if (
        savedPosition === null ||
        !Number.isFinite(video.duration) ||
        video.duration <= 0 ||
        savedPosition >= video.duration - 0.25
      ) {
        return false;
      }
      clearPendingRestoreSeek();
      pendingRestoreSeekRef.current = true;
      try {
        video.currentTime = savedPosition;
      } catch {
        clearPendingRestoreSeek();
        return false;
      }
      pendingRestoreSeekTimerRef.current = window.setTimeout(() => {
        if (!pendingRestoreSeekRef.current || seq !== requestSeqRef.current) return;
        clearPendingRestoreSeek();
        if (video.readyState >= 2) {
          scheduleFrameCommit(video, seq);
        }
      }, 420);
      return true;
    },
    [clearPendingRestoreSeek, scheduleFrameCommit]
  );

  useEffect(() => {
    const currentMedia = mediaRef.current;
    const seq = ++requestSeqRef.current;
    clearPendingRestoreSeek();
    frameCancelRef.current?.();
    frameCancelRef.current = null;
    metadataAcceptedRef.current = false;
    committingRef.current = false;
    frameCommittedRef.current = false;
    readyReportedRef.current = false;
    userPausedRef.current = false;
    programmaticPauseRef.current = false;
    autoplayInFlightRef.current = false;

    if (isEmptyMediaFile(currentMedia)) {
      setFailed(true);
      setSrc(null);
      setFrameReady(false);
      readyReportedRef.current = true;
      onFailedRef.current?.();
      return undefined;
    }

    setFailed(false);
    setSrc(null);
    setFrameReady(false);
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);

    const controller = new AbortController();
    const playback = openVideoSource(
      currentMedia,
      "preview",
      controller.signal,
      () => videoRef.current,
      (url) => {
        if (!controller.signal.aborted && seq === requestSeqRef.current) {
          setSrc(url);
        }
      },
      () => {
        if (!controller.signal.aborted && seq === requestSeqRef.current) {
          setFailed(true);
          if (!readyReportedRef.current) {
            readyReportedRef.current = true;
            onFailedRef.current?.();
          }
        }
      }
    );
    playbackRef.current = playback;

    return () => {
      saveSessionPosition();
      clearPendingRestoreSeek();
      frameCancelRef.current?.();
      frameCancelRef.current = null;
      controller.abort();
      playbackRef.current = null;
      const el = videoRef.current;
      if (el) {
        programmaticPauseRef.current = true;
        el.pause();
        el.removeAttribute("src");
        el.load();
      }
    };
  }, [clearPendingRestoreSeek, contentSignature, saveSessionPosition]);

  // Continuous 2D canvas frame pump while playing (avoids DirectComposition YUV overlay dark-edge flicker).
  useEffect(() => {
    if (!frameReady) return undefined;
    const video = videoRef.current as VideoElementWithFrameCallback | null;
    if (!video) return undefined;

    let disposed = false;
    let rvfcId: number | null = null;
    let rafId = 0;
    let seekRafId = 0;
    let watchdogId: number | null = null;
    let rvfcAlive = false;
    let forceRafFallback = false;

    const paintNow = () => {
      if (disposed) return;
      drawVideoFrameToCanvas(video);
    };

    const stopPlaybackLoop = () => {
      if (rvfcId !== null && typeof video.cancelVideoFrameCallback === "function") {
        try {
          video.cancelVideoFrameCallback(rvfcId);
        } catch {
          // Ignore stale handles.
        }
        rvfcId = null;
      }
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (watchdogId !== null) {
        window.clearTimeout(watchdogId);
        watchdogId = null;
      }
    };

    const startRafLoop = () => {
      if (rafId || disposed || video.paused || video.ended) return;
      const tick = () => {
        rafId = 0;
        if (disposed || video.paused || video.ended) return;
        paintNow();
        rafId = window.requestAnimationFrame(tick);
      };
      rafId = window.requestAnimationFrame(tick);
    };

    const startPlaybackLoop = () => {
      if (disposed || video.paused || video.ended) return;
      if (forceRafFallback || typeof video.requestVideoFrameCallback !== "function") {
        startRafLoop();
        return;
      }
      if (rvfcId !== null) return;
      const onVideoFrame = () => {
        rvfcId = null;
        rvfcAlive = true;
        if (watchdogId !== null) {
          window.clearTimeout(watchdogId);
          watchdogId = null;
        }
        if (disposed) return;
        paintNow();
        if (!video.paused && !video.ended) {
          rvfcId = video.requestVideoFrameCallback!(onVideoFrame);
        }
      };
      rvfcId = video.requestVideoFrameCallback(onVideoFrame);
      if (!rvfcAlive && watchdogId === null) {
        watchdogId = window.setTimeout(() => {
          watchdogId = null;
          if (disposed || rvfcAlive || video.paused || video.ended) return;
          if (rvfcId !== null && typeof video.cancelVideoFrameCallback === "function") {
            try {
              video.cancelVideoFrameCallback(rvfcId);
            } catch {
              // Ignore stale handles.
            }
            rvfcId = null;
          }
          forceRafFallback = true;
          startRafLoop();
        }, 140);
      }
    };

    const syncLoop = () => {
      paintNow();
      syncControlSnapshot(video);
      if (!video.paused && !video.ended) {
        startPlaybackLoop();
      } else {
        stopPlaybackLoop();
      }
    };

    const handlePauseOrEnd = () => {
      stopPlaybackLoop();
      paintNow();
      syncControlSnapshot(video);
      saveSessionPosition();
    };

    const handleSeeked = () => {
      paintNow();
      syncControlSnapshot(video);
      saveSessionPosition();
      if (seekRafId) {
        window.cancelAnimationFrame(seekRafId);
      }
      seekRafId = window.requestAnimationFrame(() => {
        seekRafId = 0;
        paintNow();
      });
    };

    const handleTimeUpdate = () => {
      paintNow();
      syncControlSnapshot(video);
      saveSessionPosition();
    };

    const handleVolumeChange = () => {
      syncControlSnapshot(video);
    };

    video.addEventListener("play", syncLoop);
    video.addEventListener("playing", syncLoop);
    video.addEventListener("pause", handlePauseOrEnd);
    video.addEventListener("ended", handlePauseOrEnd);
    video.addEventListener("loadeddata", paintNow);
    video.addEventListener("canplay", paintNow);
    video.addEventListener("seeked", handleSeeked);
    video.addEventListener("timeupdate", handleTimeUpdate);
    video.addEventListener("volumechange", handleVolumeChange);
    video.addEventListener("resize", paintNow);

    syncLoop();

    return () => {
      disposed = true;
      stopPlaybackLoop();
      if (seekRafId) {
        window.cancelAnimationFrame(seekRafId);
        seekRafId = 0;
      }
      video.removeEventListener("play", syncLoop);
      video.removeEventListener("playing", syncLoop);
      video.removeEventListener("pause", handlePauseOrEnd);
      video.removeEventListener("ended", handlePauseOrEnd);
      video.removeEventListener("loadeddata", paintNow);
      video.removeEventListener("canplay", paintNow);
      video.removeEventListener("seeked", handleSeeked);
      video.removeEventListener("timeupdate", handleTimeUpdate);
      video.removeEventListener("volumechange", handleVolumeChange);
      video.removeEventListener("resize", paintNow);
    };
  }, [drawVideoFrameToCanvas, frameReady, saveSessionPosition, syncControlSnapshot]);

  // Track intersection with stage viewport to play only while visible.
  useEffect(() => {
    const shell = shellRef.current;
    const root = viewportRef.current;
    if (!shell || !root) return undefined;

    const updateVisibility = (visible: boolean) => {
      const wasVisible = isVisibleRef.current;
      isVisibleRef.current = visible;
      if (!visible) {
        userPausedRef.current = false;
        pauseProgrammatically();
      } else if (!wasVisible || playbackActiveRef.current) {
        syncAutoplay();
      }
    };

    const shellRect = shell.getBoundingClientRect();
    const rootRect = root.getBoundingClientRect();
    if (
      rootRect.width > 0 &&
      rootRect.height > 0 &&
      shellRect.width > 0 &&
      shellRect.height > 0
    ) {
      updateVisibility(
        shellRect.bottom > rootRect.top &&
          shellRect.top < rootRect.bottom &&
          shellRect.right > rootRect.left &&
          shellRect.left < rootRect.right
      );
    }

    if (typeof IntersectionObserver === "undefined") {
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        updateVisibility(entry.isIntersecting);
      },
      { root, threshold: 0 }
    );
    observer.observe(shell);
    return () => observer.disconnect();
  }, [pauseProgrammatically, syncAutoplay, viewportRef]);

  useEffect(() => {
    if (!playbackActive) {
      userPausedRef.current = false;
      pauseProgrammatically();
      return;
    }
    syncAutoplay();
  }, [audioFocused, pauseProgrammatically, playbackActive, src, syncAutoplay]);

  const togglePlayback = useCallback(() => {
    const video = videoRef.current;
    if (!video || !video.getAttribute("src")) return;
    if (video.paused || video.ended) {
      userPausedRef.current = false;
      programmaticPauseRef.current = false;
      const preferredAudio = readPreferredVideoAudio();
      video.volume = preferredAudio.volume;
      video.muted = userMutedRef.current || preferredAudio.muted;
      void video.play().catch((error) => {
        if (isAutoplayPolicyError(error)) {
          video.muted = true;
          void video.play().catch(() => undefined);
        }
      });
    } else {
      userPausedRef.current = true;
      programmaticPauseRef.current = false;
      video.pause();
    }
  }, []);

  const tapTimer = useRef<number | null>(null);
  const cancelVideoTap = useCallback(() => {
    if (tapTimer.current !== null) {
      window.clearTimeout(tapTimer.current);
      tapTimer.current = null;
    }
  }, []);
  useEffect(() => cancelVideoTap, [active, cancelVideoTap, media.id, playbackActive]);

  const toggleMuted = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const nextMuted = !video.muted;
    userMutedRef.current = nextMuted;
    video.muted = nextMuted;
    if (!nextMuted && video.volume === 0) {
      video.volume = 1;
      writePreferredVideoAudio({ muted: false, volume: 1 });
    } else {
      writePreferredVideoAudio({ muted: nextMuted });
    }
    setMuted(nextMuted);
  }, []);

  const registerVideo = useContext(StageVideoContext);
  useLayoutEffect(() => {
    const element = videoRef.current;
    if (!registerVideo || !active || !playbackActive || !audioFocused || failed || !element) return;
    return registerVideo({ mediaId: media.id, element, togglePlayback, toggleMuted });
  }, [active, audioFocused, failed, media.id, playbackActive, registerVideo, toggleMuted, togglePlayback]);

  const fractionForClientX = useCallback((clientX: number): number => {
    const track = trackRef.current;
    if (!track) return 0;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  }, []);

  const seekToFraction = useCallback(
    (fraction: number) => {
      const video = videoRef.current;
      if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
      const target = clampSeekTime(fraction * video.duration, video.duration);
      try {
        video.currentTime = target;
      } catch {
        // Ignore seek errors before media is seekable.
      }
      setCurrentTime(target);
      saveSessionPosition();
    },
    [saveSessionPosition]
  );

  const handleScrubPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || duration <= 0) return;
      event.preventDefault();
      event.stopPropagation();
      scrubPointerIdRef.current = event.pointerId;
      event.currentTarget.setPointerCapture(event.pointerId);
      const fraction = fractionForClientX(event.clientX);
      setScrubFraction(fraction);
      seekToFraction(fraction);
    },
    [duration, fractionForClientX, seekToFraction]
  );

  const handleScrubPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (scrubPointerIdRef.current !== event.pointerId) return;
      event.stopPropagation();
      const fraction = fractionForClientX(event.clientX);
      setScrubFraction(fraction);
      seekToFraction(fraction);
    },
    [fractionForClientX, seekToFraction]
  );

  const handleScrubPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (scrubPointerIdRef.current !== event.pointerId) return;
      event.stopPropagation();
      scrubPointerIdRef.current = null;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      const fraction = fractionForClientX(event.clientX);
      seekToFraction(fraction);
      setScrubFraction(null);
    },
    [fractionForClientX, seekToFraction]
  );

  const handleScrubKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (duration <= 0) return;
      const step = event.shiftKey ? 15 : 5;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        event.stopPropagation();
        seekToFraction(clampSeekTime(currentTime - step, duration) / duration);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        seekToFraction(clampSeekTime(currentTime + step, duration) / duration);
      } else if (event.key === "Home") {
        event.preventDefault();
        event.stopPropagation();
        seekToFraction(0);
      } else if (event.key === "End") {
        event.preventDefault();
        event.stopPropagation();
        seekToFraction(1);
      }
    },
    [currentTime, duration, seekToFraction]
  );

  if (failed) {
    return (
      <div className={classPrefix === "manga-scroll" ? "manga-scroll-nonimage-card" : "double-page-video-error"}>
        <PreviewFailureNotice
          file={media}
          reason={isEmptyMediaFile(media) ? "empty" : "corrupt"}
        />
      </div>
    );
  }

  const displayFraction =
    scrubFraction !== null ? scrubFraction : playbackProgress(currentTime, duration);
  const displayTime = scrubFraction !== null ? scrubFraction * duration : currentTime;

  return (
    <div
      className={`${classPrefix}-video-shell stage-video-shell`}
      data-paused={!playing && frameReady ? "true" : undefined}
      data-scrubbing={scrubFraction !== null ? "true" : undefined}
      ref={shellRef}
    >
      {poster && !frameReady ? (
        <img
          alt=""
          aria-hidden="true"
          className={`${classPrefix}-video-poster`}
          draggable={false}
          src={poster}
        />
      ) : null}
      <canvas
        aria-label={media.name}
        className="preview-canvas stage-video-canvas"
        data-frame-ready={frameReady ? "true" : "false"}
        data-preview-media-id={active ? media.id : undefined}
        onPointerDown={cancelVideoTap}
        onClick={(event) => {
          event.stopPropagation();
          cancelVideoTap();
          if (event.detail === 0) {
            togglePlayback();
          } else if (event.detail === 1) {
            tapTimer.current = window.setTimeout(() => {
              tapTimer.current = null;
              togglePlayback();
            }, 250);
          }
        }}
        onDoubleClick={cancelVideoTap}
        ref={handleCanvasRef}
      />
      <video
        aria-hidden="true"
        className="preview-video preview-video-decoder stage-video-decoder"
        data-preview-media-id={active ? media.id : undefined}
        data-video-version-key={contentSignature}
        loop
        playsInline
        preload="auto"
        ref={videoRef}
        src={src ?? undefined}
        onCanPlay={(event) => {
          const video = event.currentTarget;
          if (!video.getAttribute("src")) return;
          const seq = requestSeqRef.current;
          if (!metadataAcceptedRef.current) {
            if (!playbackRef.current?.metadata()) return;
            metadataAcceptedRef.current = true;
            if (tryBeginRestoreSeek(video, seq)) return;
          }
          if (pendingRestoreSeekRef.current && video.seeking) return;
          clearPendingRestoreSeek();
          scheduleFrameCommit(video, seq);
        }}
        onError={(event) => {
          if (!event.currentTarget.getAttribute("src")) return;
          playbackRef.current?.error();
        }}
        onLoadedData={(event) => {
          const video = event.currentTarget;
          if (!video.getAttribute("src")) return;
          const seq = requestSeqRef.current;
          if (!metadataAcceptedRef.current) {
            if (!playbackRef.current?.metadata()) return;
            metadataAcceptedRef.current = true;
            if (tryBeginRestoreSeek(video, seq)) return;
          }
          if (pendingRestoreSeekRef.current && video.seeking) return;
          clearPendingRestoreSeek();
          scheduleFrameCommit(video, seq);
        }}
        onLoadedMetadata={(event) => {
          const video = event.currentTarget;
          if (!video.getAttribute("src")) return;
          const seq = requestSeqRef.current;
          if (!playbackRef.current?.metadata()) return;
          metadataAcceptedRef.current = true;
          if (video.videoWidth > 0 && video.videoHeight > 0) {
            onMeasureRef.current({
              naturalWidth: video.videoWidth,
              naturalHeight: video.videoHeight
            });
          }
          syncControlSnapshot(video);
          if (frameCommittedRef.current) {
            const saved = readSessionVideoPosition(
              mediaRef.current.id,
              contentSignatureRef.current
            );
            if (
              saved !== null &&
              video.currentTime < 0.05 &&
              Number.isFinite(video.duration) &&
              saved < video.duration - 0.25
            ) {
              try {
                video.currentTime = saved;
              } catch {
                // Ignore seek error on refreshed stream.
              }
            }
            syncAutoplay();
            return;
          }
          if (tryBeginRestoreSeek(video, seq)) return;
          if (video.readyState >= 2) {
            scheduleFrameCommit(video, seq);
          }
        }}
        onPause={(event) => {
          if (programmaticPauseRef.current) {
            programmaticPauseRef.current = false;
            return;
          }
          if (unmutingProgrammaticallyRef.current) {
            unmutingProgrammaticallyRef.current = false;
            const pausedVideo = event.currentTarget;
            pausedVideo.muted = true;
            void pausedVideo.play().catch(() => undefined);
            syncControlSnapshot(pausedVideo);
            return;
          }
          if (!event.currentTarget.ended) {
            userPausedRef.current = true;
          }
        }}
        onPlay={() => {
          programmaticPauseRef.current = false;
          userPausedRef.current = false;
        }}
        onSeeked={(event) => {
          const video = event.currentTarget;
          if (!video.getAttribute("src")) return;
          if (pendingRestoreSeekRef.current) {
            clearPendingRestoreSeek();
            if (video.readyState >= 2) {
              scheduleFrameCommit(video, requestSeqRef.current);
            }
          }
        }}
      />
      {showControls && frameReady ? (
        <div
          className="stage-video-mini-controls"
          data-skip-preview-context-menu="true"
          data-skip-preview-pan="true"
          onPointerDownCapture={cancelVideoTap}
          onClick={(event) => event.stopPropagation()}
        >
          <button
            aria-label={playing ? "暂停" : "播放"}
            className="stage-video-control-button"
            data-interactive-pointer-target="true"
            onClick={togglePlayback}
            title={playing ? "暂停" : "播放"}
            type="button"
          >
            {playing ? <Pause size={13} strokeWidth={2} /> : <Play size={13} strokeWidth={2} />}
          </button>
          <div
            aria-label="视频进度"
            aria-valuemax={Math.round(duration)}
            aria-valuemin={0}
            aria-valuenow={Math.round(displayTime)}
            className="stage-video-scrubber"
            onKeyDown={handleScrubKeyDown}
            onLostPointerCapture={handleScrubPointerUp}
            onPointerCancel={handleScrubPointerUp}
            onPointerDown={handleScrubPointerDown}
            onPointerMove={handleScrubPointerMove}
            onPointerUp={handleScrubPointerUp}
            ref={trackRef}
            role="slider"
            tabIndex={0}
          >
            <div className="stage-video-scrubber-track">
              <div
                className="stage-video-scrubber-fill"
                style={{ width: `${Math.round(displayFraction * 1000) / 10}%` }}
              />
            </div>
          </div>
          <span className="stage-video-time">
            {formatMediaTime(displayTime)} / {formatMediaTime(duration)}
          </span>
          <button
            aria-label={muted ? "取消静音" : "静音"}
            className="stage-video-control-button"
            data-interactive-pointer-target="true"
            onClick={toggleMuted}
            title={muted ? "取消静音" : "静音"}
            type="button"
          >
            {muted ? <VolumeX size={13} strokeWidth={2} /> : <Volume2 size={13} strokeWidth={2} />}
          </button>
          {onToggleFullscreen ? (
            <button
              aria-label={fullscreen ? "退出全屏" : "全屏播放"}
              aria-pressed={fullscreen}
              className="stage-video-control-button"
              data-interactive-pointer-target="true"
              data-shortcut-action="videoToggleFullscreen"
              onClick={() => {
                saveSessionPosition();
                onToggleFullscreen(mediaRef.current);
              }}
              title={fullscreen ? "退出全屏" : "全屏播放"}
              type="button"
            >
              {fullscreen ? <ExitFullscreen size={13} /> : <Fullscreen size={13} />}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
