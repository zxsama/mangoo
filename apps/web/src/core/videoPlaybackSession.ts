import type { MediaRecord, PlaybackSession } from "@mangoo/core-client";
import { createCoreClient } from "./client";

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
  const client = createCoreClient();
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
  const failed = () => {
    clearTimeout(timer);
    if (!signal.aborted) onFailure();
  };
  const convert = () => {
    if (!lease || signal.aborted || compatible) return;
    compatible = true;
    replacing = true;
    clearTimeout(timer);
    const current = lease;
    void import("./compatibleVideo").then(({ createCompatibleVideo }) =>
      createCompatibleVideo(current, profile, signal, player, failed)
    ).then(url => {
      if (signal.aborted) return;
      replacing = false;
      setSource(url);
    }).catch(failed);
  };
  const native = (src: string) => {
    if (compatible || signal.aborted) return;
    setSource(src);
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (player()?.readyState === 0) convert();
    }, 5000);
  };
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  void createVideoPlaybackLease(item.id, signal, failed, native).then(next => {
    if (signal.aborted) { next.release(); return; }
    lease = next;
    const ext = item.ext?.replace(/^\./, "").toLowerCase();
    if (ext && !["mp4", "webm", "m4v", "mov", "mkv", "ogv", "3gp", "3gpp"].includes(ext)) convert();
    else native(next.session.src);
  }).catch(failed);
  return {
    metadata() {
      clearTimeout(timer);
      if (player()?.videoWidth === 0 && !compatible) {
        convert();
        return false;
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
