// Session-scoped (in-memory only) video playback position store.
// Preserves playback timestamps across file switches and preview reopenings during
// the current application launch, and clears naturally when the app restarts.

const MAX_SESSION_ENTRIES = 500;
const MIN_SAVED_SECONDS = 0.05;
const EOF_RESET_THRESHOLD_SECONDS = 0.25;

const sessionPositions = new Map<string, number>();

function positionKey(mediaId: number, versionKey?: string | null): string {
  return versionKey ? `${mediaId}:${versionKey}` : String(mediaId);
}

export function readSessionVideoPosition(
  mediaId: number,
  versionKey?: string | null
): number | null {
  const key = positionKey(mediaId, versionKey);
  const saved = sessionPositions.get(key);
  if (typeof saved !== "number" || !Number.isFinite(saved) || saved < MIN_SAVED_SECONDS) {
    return null;
  }
  // Touch LRU order.
  sessionPositions.delete(key);
  sessionPositions.set(key, saved);
  return saved;
}

export function writeSessionVideoPosition(
  mediaId: number,
  versionKey: string | null | undefined,
  currentTime: number,
  duration?: number
): void {
  const key = positionKey(mediaId, versionKey);
  if (!Number.isFinite(currentTime) || currentTime < MIN_SAVED_SECONDS) {
    sessionPositions.delete(key);
    return;
  }
  if (
    typeof duration === "number" &&
    Number.isFinite(duration) &&
    duration > 0 &&
    duration - currentTime <= EOF_RESET_THRESHOLD_SECONDS
  ) {
    sessionPositions.delete(key);
    return;
  }
  sessionPositions.delete(key);
  sessionPositions.set(key, currentTime);
  if (sessionPositions.size > MAX_SESSION_ENTRIES) {
    const oldestKey = sessionPositions.keys().next().value;
    if (oldestKey !== undefined) {
      sessionPositions.delete(oldestKey);
    }
  }
}

export function clearSessionVideoPosition(
  mediaId: number,
  versionKey?: string | null
): void {
  sessionPositions.delete(positionKey(mediaId, versionKey));
}

export function resetAllSessionVideoPositions(): void {
  sessionPositions.clear();
}
