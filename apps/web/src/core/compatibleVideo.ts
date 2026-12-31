import { createCoreClient } from "./client.ts";
import type { VideoPlaybackLease } from "./videoPlaybackSession";

type CompatibleFormat = "mp4" | "webm";

interface NegotiatedCodec {
  format: CompatibleFormat;
  mime: string;
}

export function selectCompatibleCodec(
  audio: boolean,
  mediaSource: Pick<typeof MediaSource, "isTypeSupported"> | undefined = globalThis.MediaSource
): NegotiatedCodec | null {
  if (!mediaSource) return null;
  // The Core segment encoders produce H.264/AAC or VP8/Opus.
  const candidates: NegotiatedCodec[] = [
    { format: "mp4", mime: audio ? 'video/mp4; codecs="avc1.4d4029,mp4a.40.2"' : 'video/mp4; codecs="avc1.4d4029"' },
    { format: "webm", mime: audio ? 'video/webm; codecs="vp8,opus"' : 'video/webm; codecs="vp8"' }
  ];
  return candidates.find(candidate => mediaSource.isTypeSupported(candidate.mime)) ?? null;
}

export async function createCompatibleVideo(
  lease: VideoPlaybackLease,
  profile: "hover" | "preview",
  signal: AbortSignal,
  player: () => HTMLVideoElement | null,
  failed: () => void
) {
  const client = createCoreClient();
  const { duration, segmentSeconds, hasAudio } = await client.getPlaybackCompatibility(lease.session.id, { signal });
  signal.throwIfAborted();
  const audio = profile === "preview" && hasAudio;
  const codec = selectCompatibleCodec(audio);
  if (!Number.isFinite(duration) || duration <= 0 || !(segmentSeconds > 0) || !codec) {
    throw new Error("无法播放此视频");
  }
  const activeCodec = codec;
  const media = new MediaSource();
  const url = URL.createObjectURL(media);
  const count = Math.ceil(duration / segmentSeconds);
  const loaded = new Set<number>();
  let pending: { index: number; controller: AbortController } | null = null;
  let buffer: SourceBuffer;
  let appending: number | null = null;
  const fail = () => { if (!signal.aborted) failed(); };
  signal.addEventListener("abort", () => {
    pending?.controller.abort();
    URL.revokeObjectURL(url);
  }, { once: true });

  // Keep a small seek window. A jump can cancel work on a distant segment.
  function pump() {
    const video = player();
    if (signal.aborted || !video || media.readyState === "closed" || buffer.updating) return;
    const current = Math.min(count - 1, Math.max(0, Math.floor(video.currentTime / segmentSeconds)));
    if (pending) {
      if (loaded.has(current) || pending.index === current) return;
      pending.controller.abort();
      pending = null;
    }
    try {
      const first = Math.max(0, current - 3);
      const end = Math.min(count, current + 5);
      const stale = [...loaded].find(i => i < first || i >= end);
      if (stale !== undefined) {
        loaded.delete(stale);
        buffer.remove(stale * segmentSeconds, (stale + 1) * segmentSeconds);
        return;
      }
      const index = [current, current + 1, current + 2].find(i => i < count && !loaded.has(i));
      if (index === undefined) {
        if (loaded.has(count - 1) && media.readyState === "open") media.endOfStream();
        return;
      }
      const controller = new AbortController();
      pending = { index, controller };
      void client.getPlaybackSegment(lease.session.id, index, profile, {
        format: activeCodec.format,
        signal: controller.signal
      })
        .then(blob => blob.arrayBuffer())
        .then(bytes => {
          if (signal.aborted || controller.signal.aborted || media.readyState === "closed") return;
          pending = null;
          buffer.timestampOffset = index * segmentSeconds;
          appending = index;
          try {
            buffer.appendBuffer(bytes);
          } catch (error) {
            appending = null;
            if (error instanceof DOMException && error.name === "QuotaExceededError") {
              const evict = [...loaded].find((i) => i !== current);
              if (evict !== undefined && !buffer.updating) {
                loaded.delete(evict);
                buffer.remove(evict * segmentSeconds, (evict + 1) * segmentSeconds);
                return;
              }
            }
            fail();
          }
        })
        .catch(() => { if (!controller.signal.aborted) fail(); });
    } catch { fail(); }
  }

  media.addEventListener("sourceopen", () => {
    try {
      const video = player();
      if (!video || signal.aborted) return;
      buffer = media.addSourceBuffer(activeCodec.mime);
      media.duration = duration;
      buffer.addEventListener("error", fail, { signal });
      buffer.addEventListener("updateend", () => {
        if (appending !== null) {
          loaded.add(appending);
          appending = null;
        }
        pump();
      }, { signal });
      for (const event of ["timeupdate", "seeking", "waiting", "play"]) {
        video.addEventListener(event, pump, { signal });
      }
      pump();
    } catch { fail(); }
  }, { signal, once: true });
  return url;
}
