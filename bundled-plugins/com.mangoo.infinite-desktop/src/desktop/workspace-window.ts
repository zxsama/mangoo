import type { BrowserWindow, Display, Rectangle } from "electron";

export function workspaceDisplayRect(display: Pick<Display, "bounds" | "workArea">, fullscreen: boolean) {
  return fullscreen ? display.bounds : display.workArea;
}

type DragDisplay = { single: boolean; scale: number; workAreas?: () => Rectangle[] };

// Display work areas are disjoint. A bounding box would include the taskbar
// and the empty space above a landscape monitor beside a portrait display.
function covered(x: number, y: number, { width, height }: Rectangle, areas: Rectangle[]) {
  let remaining = width * height;
  for (const area of areas) {
    const w = Math.min(x + width, area.x + area.width) - Math.max(x, area.x);
    const h = Math.min(y + height, area.y + area.height) - Math.max(y, area.y);
    if (w > 0 && h > 0) remaining -= w * h;
  }
  return remaining === 0;
}

// WM_MOVING includes the invisible resize border. Use the helper's physical
// frame including that border to recognize a translation.
export function workspaceDrag(move: (rect: Rectangle) => Promise<boolean>, now = () => performance.now()) {
  let pending: Rectangle | undefined;
  let started: number | undefined;
  let retryAt = 0;
  function fallback() {
    pending = undefined;
    retryAt = now() + 300;
  }
  async function dispatch(rect: Rectangle) {
    started = now();
    try {
      if (!await move(rect)) fallback();
    } catch { fallback(); }
    finally {
      started = undefined;
      const next = pending;
      pending = undefined;
      if (next) void dispatch(next);
    }
  }
  // Sliding parallel to a clipped edge preserves the same local viewport.
  function sameClip(from: number, to: number, size: number, start: number, length: number) {
    const end = start + length;
    if (from === to) return to < end && to + size > start;
    return Math.min(from, to) >= start && Math.max(from, to) + size <= end;
  }
  function drag(rect: Rectangle, area: Rectangle, frame?: Rectangle, client?: Pick<Rectangle, "x" | "y">,
                display: DragDisplay = { single: false, scale: 1 }) {
    pending = undefined;
    // A frameless Electron window still has resize margins. The helper gives
    // their actual offset from the client origin, including fractional DPI.
    const x = client?.x ?? 0, y = client?.y ?? 0;
    // WM_MOVING and Electron round the two DIP edges independently.
    // A pure translation always keeps the helper's physical dimensions.
    const rounding = Math.ceil(display.scale);
    if (!frame || Math.abs(frame.width - rect.width) > rounding || Math.abs(frame.height - rect.height) > rounding ||
        now() < retryAt) return false;
    if (!display.single && (!sameClip(x + frame.x, rect.x, frame.width, area.x, area.width) ||
        !sameClip(y + frame.y, rect.y, frame.height, area.y, area.height))) {
      const areas = display.workAreas?.();
      if (!areas || !covered(x + frame.x, y + frame.y, frame, areas) || !covered(rect.x, rect.y, frame, areas)) return false;
    }
    rect = { ...rect, width: frame.width, height: frame.height };
    // Allow two compositor frames at 30 Hz before giving the drag back
    // to Windows. Keep only the latest position during that interval.
    if (started === undefined) void dispatch(rect);
    else if (now() - started < 67) pending = rect;
    else { fallback(); return false; }
    return true;
  }
  // The move loop can end before the last native placement replies.
  // Deliver the latest negotiated rectangle with the release itself.
  function takePending() {
    const next = pending;
    pending = undefined;
    return next;
  }
  return Object.assign(drag, { takePending });
}

// Windows can replay the previous WM_MOVING rectangle between losing
// capture and exiting the move loop. Only correct that exact echo, once.
export function workspaceDragEnd() {
  type Step = { from: Rectangle; to?: Rectangle };
  let start: Rectangle | undefined, last: Step | undefined;
  let released = false, pendingPlacement = false;
  const same = (a: Rectangle, b: Rectangle) =>
    a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
  function reset() {
    start = last = undefined;
    released = pendingPlacement = false;
  }
  return {
    reset,
    begin(from: Rectangle, scale = 1) {
      start ??= from;
      released = pendingPlacement = false;
      const step: Step = last = { from };
      return (to: Rectangle) => {
        // A physical translation can round opposing DIP edges in different directions.
        const rounding = Number.isInteger(scale) ? 0 : 1;
        if (step === last && Math.abs(from.width - to.width) <= rounding &&
            Math.abs(from.height - to.height) <= rounding && !same(from, to)) step.to = to;
      };
    },
    release() {
      pendingPlacement = !!last;
      // Returning to the original rectangle can be an Escape cancellation.
      released = !!(start && last?.to && !same(start, last.from));
    },
    takePlacement() {
      const pending = pendingPlacement;
      pendingPlacement = false;
      return pending;
    },
    correction(read: () => Rectangle) {
      if (!released || !last?.to) return;
      const { from, to } = last;
      reset();
      if (same(from, read())) return to;
    }
  };
}

type Host = Pick<BrowserWindow, "isDestroyed" | "isFullScreen" | "setFullScreen" |
  "isMaximized" | "maximize" | "unmaximize" | "getNormalBounds" | "setBounds">;

export function setWorkspaceFullscreen(win: Host, enabled: boolean, sync: (actual: boolean) => Promise<void>) {
  if (win.isFullScreen() !== enabled) win.setFullScreen(enabled);
  const actual = win.isFullScreen();
  // Electron owns the titlebar state even while the taskbar integration is starting.
  void sync(actual).catch(error => {
    if (!win.isDestroyed() && win.isFullScreen() === actual) console.warn("无法同步无限桌面的全屏状态", error);
  });
  return actual;
}

/** Reuse the library window at its current size. F11 belongs to the session. */
export function enterWorkspaceWindow(win: Host) {
  const fullscreen = win.isFullScreen();
  if (fullscreen) win.setFullScreen(false);
  const maximized = win.isMaximized();
  const bounds = win.getNormalBounds();

  return (preferPhysical = false, usedFullscreen = false) => {
    if (win.isDestroyed()) return;
    if (win.isFullScreen()) win.setFullScreen(false);
    // Normally the OS still has the right restore rectangle. Avoid a second
    // resize unless the user moved or resized the host in this session.
    const current = win.getNormalBounds();
    const moved = bounds.x !== current.x || bounds.y !== current.y ||
      bounds.width !== current.width || bounds.height !== current.height;
    if ((!maximized || moved) && win.isMaximized()) win.unmaximize();
    // A fullscreen round trip may change individual physical edges without
    // changing the normal DIP bounds reported by Electron.
    if ((moved || usedFullscreen) && preferPhysical && !maximized && !fullscreen) return bounds;
    if (moved) win.setBounds(bounds);
    if (maximized && !win.isMaximized()) win.maximize();
    if (fullscreen) win.setFullScreen(true);
  };
}
