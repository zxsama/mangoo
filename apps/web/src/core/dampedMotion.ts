export interface DampedMotionAxisOptions {
  /**
   * Time one wheel impulse takes to settle. Finite on purpose: an exponential
   * decay keeps a sub-pixel crawl alive for half a second and reads as a stall.
   */
  durationMs?: number;
  acceleration?: number;
  accelerationDelta?: number;
  maxVelocity?: number;
}

const DEFAULT_DURATION_MS = 220;
const DEFAULT_ACCELERATION = 0;
const DEFAULT_ACCELERATION_DELTA = 480;
const DEFAULT_MAX_VELOCITY = 12_000;
const REFERENCE_FRAME_MS = 1000 / 60;
const MAX_FRAME_MS = 100;

interface MotionImpulse {
  distance: number;
  startMs: number;
}

/**
 * Finite-time, frame-rate independent motion axis.
 *
 * Every wheel delta becomes one impulse that travels its full distance along
 * an ease-out curve and then stops. Impulses superpose, so a new wheel tick
 * arriving mid-flight accelerates the motion instead of restarting it, while
 * the tail still ends crisply at `start + durationMs` instead of crawling.
 */
export class DampedMotionAxis {
  private acceleration: number;
  private accelerationDelta: number;
  private durationMs: number;
  private maxVelocity: number;
  private clockMs = 0;
  private impulses: MotionImpulse[] = [];

  constructor(options: DampedMotionAxisOptions = {}) {
    this.acceleration = Math.max(0, options.acceleration ?? DEFAULT_ACCELERATION);
    this.accelerationDelta = Math.max(1, options.accelerationDelta ?? DEFAULT_ACCELERATION_DELTA);
    this.durationMs = Math.max(1, options.durationMs ?? DEFAULT_DURATION_MS);
    this.maxVelocity = Math.max(1, options.maxVelocity ?? DEFAULT_MAX_VELOCITY);
  }

  get active(): boolean {
    return this.impulses.length > 0;
  }

  push(delta: number): void {
    if (!Number.isFinite(delta) || delta === 0) {
      return;
    }
    const distance = clamp(
      delta * this.acceleratedGain(delta),
      -this.maxDistance(),
      this.maxDistance()
    );
    this.impulses.push({ distance, startMs: this.clockMs });
  }

  step(elapsedMs = REFERENCE_FRAME_MS): number {
    if (this.impulses.length === 0) {
      return 0;
    }
    const deltaMs = normalizeStepMs(elapsedMs);
    const before = this.clockMs;
    const after = this.clockMs + deltaMs;
    this.clockMs = after;
    let output = 0;
    const remaining: MotionImpulse[] = [];
    for (const impulse of this.impulses) {
      const beforePosition = easeOutCubic(progress(impulse.startMs, before, this.durationMs));
      const endMs = impulse.startMs + this.durationMs;
      if (after >= endMs) {
        // Finish the remainder up to the exact end of the curve so the whole
        // impulse distance is delivered, then drop it.
        output += impulse.distance * (1 - beforePosition);
      } else {
        const afterPosition = easeOutCubic(progress(impulse.startMs, after, this.durationMs));
        output += impulse.distance * (afterPosition - beforePosition);
        remaining.push(impulse);
      }
    }
    this.impulses = remaining;
    return output;
  }

  stop(): void {
    this.impulses = [];
  }

  private acceleratedGain(delta: number): number {
    if (this.acceleration <= 0) {
      return 1;
    }
    const intensity = clamp(Math.abs(delta) / this.accelerationDelta, 0, 1);
    return 1 + this.acceleration * intensity;
  }

  private maxDistance(): number {
    // Peak velocity of the ease-out curve is 3 * distance / duration.
    return this.maxVelocity * this.durationMs / 3000;
  }
}

export function normalizeWheelDelta(
  delta: number,
  deltaMode: number,
  lineHeightPx = 16,
  pageSizePx = 800
): number {
  if (!Number.isFinite(delta) || delta === 0) {
    return 0;
  }
  if (deltaMode === 1) {
    return delta * lineHeightPx;
  }
  if (deltaMode === 2) {
    return delta * pageSizePx;
  }
  return delta;
}

function normalizeStepMs(elapsedMs: number): number {
  return Number.isFinite(elapsedMs) && elapsedMs > 0
    ? Math.min(elapsedMs, MAX_FRAME_MS)
    : REFERENCE_FRAME_MS;
}

function easeOutCubic(progressValue: number): number {
  const inverse = 1 - progressValue;
  return 1 - inverse * inverse * inverse;
}

function progress(startMs: number, nowMs: number, durationMs: number): number {
  return clamp((nowMs - startMs) / durationMs, 0, 1);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
