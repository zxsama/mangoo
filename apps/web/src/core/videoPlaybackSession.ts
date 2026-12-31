import { CoreApiError, type MediaRecord, type PlaybackSession } from "@mangoo/core-client";
import { createCoreClient } from "./client";
import {
  isMediaSourceKnownMissing,
  isNotFoundMediaError,
  markMediaSourceMissing,
  mediaCacheEpochToken
} from "./mediaResources";

export interface VideoPlaybackLease {
  session: PlaybackSession;
  release(): void;
}

const opening = new Set<Promise<PlaybackSession>>();

function waitForOpeningSlot(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Playback cancelled", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException("Playback cancelled", "AbortError"));
    };
    const done = () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void Promise.race(opening).then(done, done);
  });
}

async function acquireSession(fileId: number, signal: AbortSignal) {
  if (isMediaSourceKnownMissing(fileId)) {
    throw new CoreApiError(404, { message: "Playback media unavailable (cached 404)" });
  }
  const client = createCoreClient();
  const epoch = mediaCacheEpochToken();
  // Keep obsolete crossings from filling the grant pool while allowing the
  // active tile to start when both interactive request slots are occupied.
  while (opening.size >= 3) {
    await waitForOpeningSlot(signal);
    signal.throwIfAborted();
  }
  const request = client.createPlaybackSession(fileId, {
    requestPriority: opening.size < 2 ? "interactive" : "resource"
  });
  opening.add(request);
  try { return await request; }
  catch (cause) {
    if (mediaCacheEpochToken() === epoch && isNotFoundMediaError(cause)) {
      markMediaSourceMissing(fileId);
    }
    throw cause;
  }
  finally { opening.delete(request); }
}

/** An abortable session lease, deliberately separate from image/Blob caches. */
export async function createVideoPlaybackLease(fileId: number, signal: AbortSignal, onFailure: () => void, onReplace: (src: string) => void): Promise<VideoPlaybackLease> {
  const client = createCoreClient();
  signal.throwIfAborted();
  // Collect even a late grant so a fast pointer crossing can revoke it.
  let session = await acquireSession(fileId, signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let released = false;
  const revoke = (id: string) => { void client.revokePlaybackSession(id).catch(() => { /* Server TTL covers a disconnected client. */ }); };
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", release);
    revoke(session.id);
  };
  if (signal.aborted) { release(); throw new DOMException("Playback cancelled", "AbortError"); }
  signal.addEventListener("abort", release, { once: true });
  const renew = () => {
    timer = setTimeout(() => {
      void client.renewPlaybackSession(session.id, { signal }).then(async (next) => {
        if (released || signal.aborted) return;
        // Close to the absolute deadline, acquire a fresh authenticated grant
        // while retaining the same single renderer owner and playback position.
        if (next.renewAfterMs < 10_000) {
          const replacement = await acquireSession(fileId, signal);
          if (released || signal.aborted) { revoke(replacement.id); return; }
          revoke(session.id);
          session = replacement;
          onReplace(replacement.src);
          renew();
          return;
        }
        session = next;
        renew();
      }).catch(() => { if (!released) { release(); onFailure(); } });
    }, Math.max(1, session.renewAfterMs));
  };
  renew();
  return { get session() { return session; }, release };
}

const UNSUPPORTED_NATIVE_AUDIO_CODECS = new Set([
  "ac3",
  "eac3",
  "dts",
  "dca",
  "truehd",
  "mlp",
  "wmav1",
  "wmav2",
  "wmapro",
  "wmalossless",
  "alac",
  "mp2",
  "amr_nb",
  "amr_wb",
  "pcm_s16le",
  "pcm_s16be",
  "pcm_s24le",
  "pcm_s24be",
  "pcm_s32le",
  "pcm_s32be",
  "pcm_f32le",
  "pcm_f64le",
  "pcm_u8",
  "pcm_alaw",
  "pcm_mulaw",
  "adpcm_ms",
  "adpcm_ima_wav"
]);

function isUnsupportedNativeAudioCodec(codec: string | null | undefined): boolean {
  if (!codec) return false;
  const normalized = codec.trim().toLowerCase();
  if (!normalized) return false;
  if (UNSUPPORTED_NATIVE_AUDIO_CODECS.has(normalized)) return true;
  return normalized.startsWith("pcm_") || normalized.startsWith("adpcm_") || normalized.startsWith("ra_");
}

type AudioTelemetryVideo = HTMLVideoElement & {
  webkitAudioDecodedByteCount?: number;
};

export function openVideoSource(
  item: Pick<MediaRecord, "id" | "ext">,
  profile: "hover" | "preview",
  signal: AbortSignal,
  player: () => HTMLVideoElement | null,
  setSource: (url: string) => void,
  onFailure: () => void
) {
  let lease: VideoPlaybackLease | null = null;
  let compatible = false;
  let replacing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let audioProbeTimer: ReturnType<typeof setTimeout> | undefined;
  let probedHasAudio: boolean | null = null;
  const clearTimers = () => {
    clearTimeout(timer);
    clearTimeout(audioProbeTimer);
  };
  const failed = () => {
    clearTimers();
    if (!signal.aborted) onFailure();
  };
  const convert = () => {
    if (!lease || signal.aborted || compatible) return;
    compatible = true;
    replacing = true;
    clearTimers();
    const current = lease;
    void import("./compatibleVideo").then(({ createCompatibleVideo }) =>
      createCompatibleVideo(current, profile, signal, player, failed)
    ).then(url => {
      if (signal.aborted) return;
      replacing = false;
      setSource(url);
    }).catch(failed);
  };
  const scheduleSilentAudioCheck = (attempt = 0) => {
    if (profile !== "preview" || compatible || signal.aborted || probedHasAudio !== true) {
      return;
    }
    clearTimeout(audioProbeTimer);
    audioProbeTimer = setTimeout(() => {
      if (compatible || signal.aborted || probedHasAudio !== true) return;
      const video = player() as AudioTelemetryVideo | null;
      if (!video) return;
      // Wait until the video has actively played unmuted for >0.35s so Chromium
      // has had a real chance to decode audio frames before judging silence.
      if (video.paused || video.muted || video.volume <= 0 || video.readyState < 2 || video.currentTime < 0.35) {
        if (attempt < 16) {
          scheduleSilentAudioCheck(attempt + 1);
        }
        return;
      }
      if (
        typeof video.webkitAudioDecodedByteCount === "number" &&
        video.webkitAudioDecodedByteCount === 0
      ) {
        convert();
      }
    }, attempt === 0 ? 700 : 450);
  };
  const inspectAudioCompatibility = (sessionId: string) => {
    if (profile !== "preview" || compatible || signal.aborted) return;
    const client = createCoreClient();
    void client
      .getPlaybackCompatibility(sessionId, { requestPriority: "resource", signal })
      .then((info) => {
        if (signal.aborted || compatible) return;
        probedHasAudio = info.hasAudio;
        if (!info.hasAudio) return;
        if (isUnsupportedNativeAudioCodec(info.audioCodec)) {
          convert();
          return;
        }
        scheduleSilentAudioCheck(0);
      })
      .catch(() => {
        // Ignore probe failures (e.g. ffprobe unavailable) so native playback continues unaffected.
      });
  };
  const native = (src: string) => {
    if (compatible || signal.aborted) return;
    setSource(src);
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (player()?.readyState === 0) convert();
    }, 5000);
  };
  signal.addEventListener("abort", clearTimers, { once: true });
  void createVideoPlaybackLease(item.id, signal, failed, native).then(next => {
    if (signal.aborted) { next.release(); return; }
    lease = next;
    const ext = item.ext?.replace(/^\./, "").toLowerCase();
    if (ext && !["mp4", "webm", "m4v", "mov", "mkv", "ogv", "3gp", "3gpp"].includes(ext)) {
      convert();
    } else {
      native(next.session.src);
      inspectAudioCompatibility(next.session.id);
    }
  }).catch(failed);
  return {
    metadata() {
      clearTimeout(timer);
      if (player()?.videoWidth === 0 && !compatible) {
        convert();
        return false;
      }
      if (!compatible && probedHasAudio === true) {
        scheduleSilentAudioCheck(0);
      }
      return !replacing;
    },
    error() {
      if (signal.aborted || replacing) return;
      if (!compatible && player()?.error) convert();
      else failed();
    }
  };
}
