import { flushSync } from "react-dom";

type Track = "camera" | "drag" | "map" | "pan";

/** A canvas has one presentation clock. Keep the latest input per gesture
 * while Windows is committing a frame. Never wait on a stalled application. */
export class SurfaceFrames {
  private pending = new Map<Track, FrameRequestCallback>();
  private raf = 0;
  private delayed = 0;
  private until = 0;
  private sequence = 0;
  private timer = 0;
  private direct = false;
  private lastDrag = 0;
  private armedAt = 0;

  request(track: Track, draw: FrameRequestCallback) {
    this.pending.set(track, draw);
    this.schedule();
  }

  // Once the moving surfaces share a native plane, a compositor acknowledgement
  // can advance the drag without waiting for another renderer paint.
  nativeDrag(active: boolean, software = false) {
    if (active === this.direct) return;
    this.direct = active;
    this.armedAt = software ? performance.now() : -Infinity;
    this.schedule(true);
  }

  // A software paint can span many input events. Ease through the queued
  // distance during handoff, then track the pointer one-to-one.
  get panProgress() {
    if (!this.direct) return 1;
    const t = Math.min(1, (performance.now() - this.armedAt) / 120);
    return t * (2 - t);
  }

  private schedule(resume = false) {
    if (resume) {
      cancelAnimationFrame(this.raf);
      clearTimeout(this.timer);
      this.raf = this.timer = 0;
    }
    if (!this.pending.size || this.raf || this.timer) return;
    if (this.direct && this.pending.has("drag")) {
      const delay = Math.max(this.lastDrag + 1000 / 90, this.until) - performance.now();
      this.timer = window.setTimeout(() => this.tick(performance.now()), Math.max(0, Math.ceil(delay)));
    } else this.raf = requestAnimationFrame(this.tick);
  }

  cancel(track: Track) {
    this.pending.delete(track);
    if (!this.pending.size) this.stop();
  }

  stop() {
    if (this.raf) cancelAnimationFrame(this.raf);
    clearTimeout(this.timer);
    this.raf = this.timer = this.delayed = 0;
    this.pending.clear();
  }

  presenting(budget = 64) {
    const frame = ++this.sequence;
    this.delayed = 0;
    this.until = performance.now() + budget;
    return () => {
      if (this.sequence !== frame) return;
      this.until = 0;
      if (this.direct) this.schedule(true);
      else if (this.delayed && this.raf && this.pending.has("camera")) {
        // The compositor finished just after the animation callback. Use
        // that tick now rather than discarding a refresh on every zoom step.
        cancelAnimationFrame(this.raf);
        this.tick(this.delayed);
      }
    };
  }

  private tick = (time: number) => {
    this.raf = this.timer = 0;
    if (performance.now() < this.until) {
      this.delayed = time;
      this.schedule();
      return;
    }
    this.delayed = 0;
    if (this.direct) this.lastDrag = time;
    const batch = Array.from(this.pending.values());
    this.pending.clear();
    // React's normal event queue can commit after the current paint. Native
    // windows would then be one display refresh ahead of the web surfaces.
    flushSync(() => {
      for (const draw of batch) draw(time);
    });
  };
}
