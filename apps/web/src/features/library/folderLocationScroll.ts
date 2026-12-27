export type FolderLocationScrollSource = "locate" | "folder-enter";

export function resolveFolderLocationScrollDuration({
  distance,
  reducedMotion = false,
  source = "locate"
}: {
  distance: number;
  reducedMotion?: boolean;
  source?: FolderLocationScrollSource;
}): number {
  const absDistance = Math.abs(distance);
  if (reducedMotion || absDistance < 0.5) {
    return 0;
  }
  if (source === "folder-enter") {
    return Math.min(360, Math.max(190, absDistance * 0.42));
  }
  return Math.min(420, Math.max(180, absDistance * 0.45));
}

export function resolveFolderLocationScrollFrame({
  from,
  to,
  elapsedMs,
  durationMs
}: {
  from: number;
  to: number;
  elapsedMs: number;
  durationMs: number;
}): { done: boolean; top: number } {
  if (durationMs <= 0 || elapsedMs >= durationMs) {
    return { done: true, top: to };
  }

  const progress = Math.max(0, elapsedMs / durationMs);
  const easedProgress = 1 - Math.pow(1 - progress, 3);
  return {
    done: false,
    top: from + (to - from) * easedProgress
  };
}
