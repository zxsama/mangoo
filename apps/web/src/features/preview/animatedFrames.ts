// WebCodecs ImageDecoder-backed animated image frame controller for Library preview.
// Decodes multi-frame GIF / APNG / animated WebP / AVIF onto an HTMLCanvasElement so
// PreviewScrubberBar captures the live current frame (never frame 0) and users can
// pause, scrub, step frame-by-frame, adjust playback speed, and toggle looping.

export const ANIMATED_PLAYBACK_SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2] as const;

const MIN_FRAME_DURATION_MS = 20;
const DEFAULT_FRAME_DURATION_MS = 100;

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  gif: "image/gif",
  png: "image/png",
  apng: "image/apng",
  webp: "image/webp",
  avif: "image/avif"
};

export interface AnimatedFrameTimeline {
  durations: number[];
  starts: number[];
  total: number;
}

export interface AnimatedImageState {
  mediaId: number;
  frameCount: number;
  index: number;
  playing: boolean;
  speed: number;
  loop: boolean;
  durations: number[];
  startTimes: number[];
  totalMs: number;
}

export interface AnimatedImageController {
  readonly mediaId: number;
  readonly frameCount: number;
  getState(): AnimatedImageState;
  subscribe(listener: () => void): () => void;
  playPause(): void;
  step(delta: number): void;
  seek(index: number): void;
  setSpeed(speed: number): void;
  setLoop(loop: boolean): void;
}

interface DecodedVideoFrameLike {
  displayWidth: number;
  displayHeight: number;
  duration: number | null;
  close(): void;
}

interface ImageDecoderLike {
  tracks: {
    ready: Promise<void>;
    selectedTrack: {
      frameCount: number;
      repetitionCount: number;
      animated: boolean;
    } | null;
  };
  completed: Promise<void>;
  decode(options: {
    frameIndex: number;
    completeFramesOnly?: boolean;
  }): Promise<{ image: DecodedVideoFrameLike }>;
  close(): void;
}

type ImageDecoderCtor = {
  new (init: { data: ArrayBuffer | ReadableStream; type: string }): ImageDecoderLike;
  isTypeSupported(type: string): Promise<boolean>;
};

function getImageDecoderCtor(): ImageDecoderCtor | null {
  return (globalThis as { ImageDecoder?: ImageDecoderCtor }).ImageDecoder ?? null;
}

export function normalizeAnimatedExtension(ext?: string | null): string {
  if (!ext) return "";
  return ext.replace(/^\./, "").toLowerCase();
}

export function isAnimatedFrameCandidateExtension(ext?: string | null): boolean {
  const normalized = normalizeAnimatedExtension(ext);
  return Object.prototype.hasOwnProperty.call(MIME_BY_EXTENSION, normalized);
}

export function normalizeFrameDurationMs(ms: number | null | undefined): number {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
    return DEFAULT_FRAME_DURATION_MS;
  }
  return Math.max(MIN_FRAME_DURATION_MS, Math.round(ms));
}

export function buildAnimatedTimeline(durations: readonly number[]): AnimatedFrameTimeline {
  const normalized: number[] = [];
  const starts: number[] = [];
  let total = 0;
  for (let i = 0; i < durations.length; i += 1) {
    const duration = normalizeFrameDurationMs(durations[i]);
    starts.push(total);
    normalized.push(duration);
    total += duration;
  }
  return { durations: normalized, starts, total };
}

export function animatedFrameAt(timeline: AnimatedFrameTimeline, elapsedMs: number): number {
  const count = timeline.durations.length;
  if (count <= 1 || timeline.total <= 0) return 0;
  const wrapped = ((elapsedMs % timeline.total) + timeline.total) % timeline.total;
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (timeline.starts[mid] <= wrapped) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

export function stepAnimatedFrame(
  frameCount: number,
  currentIndex: number,
  delta: number,
  loop = true
): number {
  if (frameCount <= 1) return 0;
  if (loop) {
    return (((currentIndex + delta) % frameCount) + frameCount) % frameCount;
  }
  return Math.max(0, Math.min(frameCount - 1, currentIndex + delta));
}

export function formatFrameDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 ms";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`;
  const totalSec = ms / 1000;
  const mins = Math.floor(totalSec / 60);
  const secs = (totalSec - mins * 60).toFixed(1).padStart(4, "0");
  return `${mins}:${secs}`;
}

export class AnimatedImageSession {
  readonly frameCount: number;
  readonly width: number;
  readonly height: number;
  readonly repetitionCount: number;
  readonly timeline: AnimatedFrameTimeline;
  private readonly decoder: ImageDecoderLike;
  private readonly cache = new Map<number, ImageBitmap>();
  private readonly pending = new Map<number, Promise<ImageBitmap>>();
  private readonly budgetFrames: number;
  private disposed = false;

  private constructor(
    decoder: ImageDecoderLike,
    frameCount: number,
    width: number,
    height: number,
    repetitionCount: number,
    durations: number[],
    firstBitmap: ImageBitmap | null
  ) {
    this.decoder = decoder;
    this.frameCount = frameCount;
    this.width = width;
    this.height = height;
    this.repetitionCount = repetitionCount;
    this.timeline = buildAnimatedTimeline(durations);
    const frameBytes = Math.max(1, width * height * 4);
    this.budgetFrames = Math.max(8, Math.floor((192 * 1024 * 1024) / frameBytes));
    if (firstBitmap) {
      this.cache.set(0, firstBitmap);
    }
  }

  static async open(
    blob: Blob,
    ext?: string | null,
    signal?: AbortSignal
  ): Promise<AnimatedImageSession | null> {
    const Decoder = getImageDecoderCtor();
    const normalizedExt = normalizeAnimatedExtension(ext);
    const mime = MIME_BY_EXTENSION[normalizedExt] ?? (blob.type || "");
    if (!Decoder || !mime) return null;
    const supported = await Decoder.isTypeSupported(mime).catch(() => false);
    if (!supported || signal?.aborted) return null;

    const buffer = await blob.arrayBuffer();
    if (signal?.aborted) return null;

    const decoder = new Decoder({ data: buffer, type: mime });
    let firstBitmap: ImageBitmap | null = null;
    try {
      await decoder.tracks.ready;
      await decoder.completed.catch(() => undefined);
      if (signal?.aborted) {
        decoder.close();
        return null;
      }
      const track = decoder.tracks.selectedTrack;
      if (!track || track.frameCount < 2) {
        decoder.close();
        return null;
      }

      const durations: number[] = [];
      let width = 0;
      let height = 0;
      for (let index = 0; index < track.frameCount; index += 1) {
        if (signal?.aborted) {
          firstBitmap?.close();
          decoder.close();
          return null;
        }
        const { image } = await decoder.decode({
          frameIndex: index,
          completeFramesOnly: true
        });
        try {
          if (index === 0) {
            width = image.displayWidth;
            height = image.displayHeight;
            firstBitmap = await createImageBitmap(image as unknown as CanvasImageSource);
          }
          durations.push(
            normalizeFrameDurationMs(image.duration === null ? null : image.duration / 1000)
          );
        } finally {
          image.close();
        }
      }

      if (signal?.aborted || width <= 0 || height <= 0) {
        firstBitmap?.close();
        decoder.close();
        return null;
      }

      const repetition = Number.isFinite(track.repetitionCount) ? track.repetitionCount : 0;
      return new AnimatedImageSession(
        decoder,
        track.frameCount,
        width,
        height,
        repetition,
        durations,
        firstBitmap
      );
    } catch {
      firstBitmap?.close();
      decoder.close();
      return null;
    }
  }

  getCachedFrame(index: number): ImageBitmap | null {
    if (this.disposed) return null;
    return this.cache.get(index) ?? null;
  }

  async frame(index: number): Promise<ImageBitmap> {
    if (this.disposed) throw new Error("animated image session disposed");
    const cached = this.cache.get(index);
    if (cached) {
      this.cache.delete(index);
      this.cache.set(index, cached);
      return cached;
    }
    const inflight = this.pending.get(index);
    if (inflight) return inflight;

    const promise = (async () => {
      const { image } = await this.decoder.decode({
        frameIndex: index,
        completeFramesOnly: true
      });
      try {
        const bitmap = await createImageBitmap(image as unknown as CanvasImageSource);
        if (this.disposed) {
          bitmap.close();
          throw new Error("animated image session disposed");
        }
        this.cache.set(index, bitmap);
        while (this.cache.size > this.budgetFrames) {
          const oldest = this.cache.entries().next().value as [number, ImageBitmap] | undefined;
          if (!oldest) break;
          this.cache.delete(oldest[0]);
          oldest[1].close();
        }
        return bitmap;
      } finally {
        image.close();
      }
    })().finally(() => {
      this.pending.delete(index);
    });

    this.pending.set(index, promise);
    return promise;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const bitmap of this.cache.values()) {
      bitmap.close();
    }
    this.cache.clear();
    this.pending.clear();
    this.decoder.close();
  }
}
