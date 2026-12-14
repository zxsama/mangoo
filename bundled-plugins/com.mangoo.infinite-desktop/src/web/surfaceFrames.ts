import { flushSync } from "react-dom";

type Track = "camera" | "drag" | "map" | "pan";

/** A canvas has one presentation clock. Keep the latest input per gesture
 * while Windows is committing a frame. Never wait on a stalled application. */
export class SurfaceFrames {
  private pending = new Map<Track, FrameRequestCallback>();
  private raf = 0;
  private until = 0;
  private sequence = 0;

  request(track: Track, draw: FrameRequestCallback) {
    this.pending.set(track, draw);
    if (!this.raf) this.raf = requestAnimationFrame(this.tick);
  }

  cancel(track: Track) {
    this.pending.delete(track);
    if (!this.pending.size) this.stop();
  }

  stop() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.pending.clear();
  }

  presenting() {
    const frame = ++this.sequence;
    this.until = performance.now() + 64;
    return () => { if (this.sequence === frame) this.until = 0; };
  }

  private tick = (time: number) => {
    if (performance.now() < this.until) {
      this.raf = requestAnimationFrame(this.tick);
      return;
    }
    this.raf = 0;
    const batch = Array.from(this.pending.values());
    this.pending.clear();
    // React's normal event queue can commit after the current paint. Native
    // windows would then be one display refresh ahead of the web surfaces.
    flushSync(() => {
      for (const draw of batch) draw(time);
    });
  };
}
