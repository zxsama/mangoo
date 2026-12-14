type MediaRange = { start: number; end: number };

export function mergeLoadedMediaRanges(current: MediaRange[], start: number, end: number): MediaRange[] {
  if (end <= start) return current;
  const ranges = [...current, { start, end }].sort((a, b) => a.start - b.start);
  const merged: MediaRange[] = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (!previous || range.start > previous.end) {
      merged.push({ ...range });
    } else {
      previous.end = Math.max(previous.end, range.end);
    }
  }
  return merged;
}

// Trim both loaded edges. A small gap along the moving edge can read a few
// more rows in the same direction without fetching the neighboring page again.
export function missingMediaWindow(
  ranges: readonly MediaRange[],
  start: number,
  end: number,
  total: number,
  minimum: number
): MediaRange | null {
  let lower = 0;
  let upper = total;
  for (const range of ranges) {
    if (range.start <= start) {
      start = Math.max(start, range.end);
      lower = range.end;
      if (start >= end) return null;
    } else if (range.end >= end) {
      upper = range.start;
      end = Math.min(end, upper);
      break;
    }
  }
  if (start >= end) return null;
  if (end - start < minimum) {
    if (end === upper) {
      start = Math.max(lower, end - minimum);
    } else {
      end = Math.min(upper, start + minimum);
    }
  }
  return { start, end };
}
