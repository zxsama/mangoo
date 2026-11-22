export const defaultReadingWidth = 1060;
export const minimumReadingWidth = 320;
export type ReadingEdge = "left" | "right";

export function normalizeReadingWidth(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimumReadingWidth
    ? value
    : defaultReadingWidth;
}

export function fitReadingWidth(value: number, available: number): number {
  return Math.min(available, Math.max(minimumReadingWidth, Math.round(value)));
}

export function readingStops(available: number) {
  const narrow = fitReadingWidth(Math.min(680, available * 0.72), available);
  const standard = Math.min(defaultReadingWidth, available);
  const stops = [{ width: narrow, label: "窄幅" }];
  if (standard > narrow) stops.push({ width: standard, label: "标准" });
  const wide = Math.min(1320, available);
  if (wide > standard) stops.push({ width: wide, label: "宽幅" });
  return stops;
}

export function dragReadingWidth(startWidth: number, deltaX: number, edge: ReadingEdge,
  available: number, previousSnap: number | null, bypassSnap: boolean) {
  // Both edges move symmetrically about the centre of the document pane.
  const requested = startWidth + deltaX * (edge === "right" ? 2 : -2);
  const raw = fitReadingWidth(requested, available);
  if (bypassSnap || requested < minimumReadingWidth || requested > available) return { width: raw, snap: null };
  const stops = readingStops(available);
  if (previousSnap !== null && Math.abs(previousSnap - raw) <= 24) return { width: previousSnap, snap: previousSnap };
  const snap = stops.filter(stop => Math.abs(stop.width - raw) <= 12)
    .sort((a, b) => Math.abs(a.width - raw) - Math.abs(b.width - raw))[0];
  return { width: snap?.width ?? raw, snap: snap?.width ?? null };
}
