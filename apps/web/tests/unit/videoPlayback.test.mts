import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { selectCompatibleCodec } from "../../src/core/compatibleVideo.ts";

import {
  attemptVideoAutoplay,
  bufferedProgress,
  clampSeekTime,
  EMPTY_VIDEO_PLAYBACK_SNAPSHOT,
  formatMediaTime,
  normalizeVolume,
  playbackProgress
} from "../../src/features/preview/videoPlayback.ts";
import { waitForVideoFrameReady } from "../../src/features/preview/videoFrameReady.ts";

describe("video playback helpers", () => {
  test("selects only container and codec pairs produced by the Core segment encoders", () => {
    const webm = { isTypeSupported: (mime: string) => mime.startsWith("video/webm") };
    assert.equal(selectCompatibleCodec(true, { isTypeSupported: () => true })?.format, "mp4");
    assert.deepEqual(selectCompatibleCodec(true, webm), { format: "webm", mime: 'video/webm; codecs="vp8,opus"' });
    assert.equal(selectCompatibleCodec(false, webm)?.mime, 'video/webm; codecs="vp8"');
    assert.equal(selectCompatibleCodec(true, { isTypeSupported: mime => mime.includes("vp9") }), null);
  });

  test("formats safe media times", () => {
    assert.equal(formatMediaTime(Number.NaN), "0:00");
    assert.equal(formatMediaTime(-3), "0:00");
    assert.equal(formatMediaTime(65), "1:05");
    assert.equal(formatMediaTime(3661), "1:01:01");
  });

  test("clamps seek, progress, and volume values", () => {
    assert.equal(clampSeekTime(-2, 10), 0);
    assert.equal(clampSeekTime(12, 10), 10);
    assert.equal(playbackProgress(5, 10), 0.5);
    assert.equal(playbackProgress(5, 0), 0);
    assert.equal(normalizeVolume(-1), 0);
    assert.equal(normalizeVolume(2), 1);
  });

  test("computes buffered progress for covering and fallback ranges", () => {
    const ranges = (pairs: Array<[number, number]>) => ({
      length: pairs.length,
      start: (index: number) => pairs[index][0],
      end: (index: number) => pairs[index][1]
    });
    assert.equal(EMPTY_VIDEO_PLAYBACK_SNAPSHOT.bufferedFraction, 0);
    assert.equal(EMPTY_VIDEO_PLAYBACK_SNAPSHOT.buffering, false);
    assert.equal(bufferedProgress(null, 5, 100), 0);
    assert.equal(bufferedProgress(ranges([]), 5, 100), 0);
    assert.equal(bufferedProgress(ranges([[0, 30], [60, 90]]), 10, 100), 0.3);
    assert.equal(bufferedProgress(ranges([[0, 30], [60, 90]]), 70, 100), 0.9);
    assert.equal(bufferedProgress(ranges([[0, 30], [60, 90]]), 45, 100), 0.9);
    assert.equal(bufferedProgress(ranges([[0, 120]]), 10, 100), 1);
  });

  test("autoplays with sound when permitted", async () => {
    const video = { muted: true, play: async () => undefined };
    assert.equal(await attemptVideoAutoplay(video), "playing");
    assert.equal(video.muted, false);
  });

  test("retries muted only after a policy rejection", async () => {
    let attempts = 0;
    const video = {
      muted: false,
      play: async () => {
        attempts += 1;
        if (attempts === 1) throw { name: "NotAllowedError" };
      }
    };
    assert.equal(await attemptVideoAutoplay(video), "playing-muted");
    assert.equal(video.muted, true);
    assert.equal(attempts, 2);
  });

  test("does not retry non-policy playback errors", async () => {
    let attempts = 0;
    const video = {
      muted: false,
      play: async () => {
        attempts += 1;
        throw { name: "NotSupportedError" };
      }
    };
    assert.equal(await attemptVideoAutoplay(video), "failed");
    assert.equal(attempts, 1);
  });

  test("reports blocked when both policy-gated attempts are rejected", async () => {
    let attempts = 0;
    const video = {
      muted: false,
      play: async () => {
        attempts += 1;
        throw { name: "NotAllowedError" };
      }
    };
    assert.equal(await attemptVideoAutoplay(video), "blocked");
    assert.equal(video.muted, true);
    assert.equal(attempts, 2);
  });

  test("commits standby video once requestVideoFrameCallback fires and cleans up cancellation", () => {
    let vfcCallback: (() => void) | null = null;
    let cancelledHandle: number | null = null;
    let readyCount = 0;
    let clearedTimer = false;
    const video = {
      muted: false,
      play: async () => undefined,
      requestVideoFrameCallback: (cb: () => void) => {
        vfcCallback = cb;
        return 7;
      },
      cancelVideoFrameCallback: (handle: number) => {
        cancelledHandle = handle;
      }
    };

    const cancel = waitForVideoFrameReady(video, () => {
      readyCount += 1;
    }, {
      setTimer: () => 42,
      clearTimer: () => {
        clearedTimer = true;
      }
    });

    assert.equal(video.muted, true);
    assert.equal(readyCount, 0);
    vfcCallback?.();
    assert.equal(readyCount, 1);
    assert.equal(clearedTimer, true);
    cancel();

    vfcCallback = null;
    cancelledHandle = null;
    clearedTimer = false;
    readyCount = 0;
    const cancelEarly = waitForVideoFrameReady(video, () => {
      readyCount += 1;
    }, {
      setTimer: () => 43,
      clearTimer: () => {
        clearedTimer = true;
      }
    });
    cancelEarly();
    assert.equal(cancelledHandle, 7);
    assert.equal(clearedTimer, true);
    vfcCallback?.();
    assert.equal(readyCount, 0);
  });

  test("falls back to two animation frames when requestVideoFrameCallback is unavailable", () => {
    const frames: Array<() => void> = [];
    let readyCount = 0;
    const video = {
      muted: true,
      play: async () => undefined
    };

    waitForVideoFrameReady(video, () => {
      readyCount += 1;
    }, {
      scheduleFrame: (cb) => {
        frames.push(cb);
        return frames.length;
      },
      cancelFrame: () => undefined
    });

    assert.equal(readyCount, 0);
    assert.equal(frames.length, 1);
    frames[0]();
    assert.equal(readyCount, 0);
    assert.equal(frames.length, 2);
    frames[1]();
    assert.equal(readyCount, 1);
  });
});
