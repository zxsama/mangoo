export interface VideoFrameReadyTarget {
  muted: boolean;
  play: () => Promise<void>;
  requestVideoFrameCallback?: (callback: () => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
}

export interface WaitForVideoFrameReadyOptions {
  fallbackTimeoutMs?: number;
  playMuted?: boolean;
  scheduleFrame?: (callback: () => void) => number;
  cancelFrame?: (id: number) => void;
  setTimer?: (callback: () => void, ms: number) => number;
  clearTimer?: (id: number) => void;
}

// Confirms that a decoded video frame has reached presentation before swapping
// a standby <video> into view, with a bounded fallback so 1-frame or throttled
// streams never stall.
export function waitForVideoFrameReady(
  video: VideoFrameReadyTarget,
  onReady: () => void,
  options: WaitForVideoFrameReadyOptions = {}
): () => void {
  const scheduleFrame = options.scheduleFrame ?? ((cb) => window.requestAnimationFrame(cb));
  const cancelFrame = options.cancelFrame ?? ((id) => window.cancelAnimationFrame(id));
  const setTimer = options.setTimer ?? ((cb, ms) => window.setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((id) => window.clearTimeout(id));
  const shouldPlayMuted = options.playMuted ?? true;
  const fallbackTimeoutMs = options.fallbackTimeoutMs ?? 90;

  let settled = false;
  let frameCallbackId: number | null = null;
  let raf1 = 0;
  let raf2 = 0;
  let timeoutId: number | null = null;

  const cleanup = () => {
    if (frameCallbackId !== null && typeof video.cancelVideoFrameCallback === "function") {
      try {
        video.cancelVideoFrameCallback(frameCallbackId);
      } catch {
        // Ignore stale callback handles.
      }
      frameCallbackId = null;
    }
    if (raf1) {
      cancelFrame(raf1);
      raf1 = 0;
    }
    if (raf2) {
      cancelFrame(raf2);
      raf2 = 0;
    }
    if (timeoutId !== null) {
      clearTimer(timeoutId);
      timeoutId = null;
    }
  };

  const finish = () => {
    if (settled) return;
    settled = true;
    cleanup();
    onReady();
  };

  const waitTwoFrames = () => {
    if (settled) return;
    raf1 = scheduleFrame(() => {
      raf1 = 0;
      if (settled) return;
      raf2 = scheduleFrame(() => {
        raf2 = 0;
        finish();
      });
    });
  };

  if (shouldPlayMuted && typeof video.requestVideoFrameCallback === "function") {
    video.muted = true;
    frameCallbackId = video.requestVideoFrameCallback(finish);
    void video.play().catch(waitTwoFrames);
    timeoutId = setTimer(finish, fallbackTimeoutMs);
  } else {
    waitTwoFrames();
  }

  return () => {
    settled = true;
    cleanup();
  };
}
