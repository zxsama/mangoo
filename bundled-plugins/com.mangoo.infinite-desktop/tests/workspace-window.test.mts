import assert from "node:assert/strict";
import test from "node:test";
import { enterWorkspaceWindow, setWorkspaceFullscreen, workspaceDrag, workspaceDragEnd } from "../src/desktop/workspace-window.ts";

function shell(maximized = false, fullscreen = false) {
  const initial = { x: -1760, y: 27, width: 1350, height: 870 };
  const calls: string[] = [];
  return {
    initial, calls, maximized, fullscreen, destroyed: false, bounds: { ...initial },
    isDestroyed() { return this.destroyed; },
    isFullScreen() { return this.fullscreen; },
    setFullScreen(value: boolean) { this.fullscreen = value; calls.push(value ? "enter" : "exit"); },
    isMaximized() { return this.maximized; },
    maximize() { this.maximized = true; calls.push("maximize"); },
    unmaximize() { this.maximized = false; calls.push("restore"); },
    getNormalBounds() { return { ...this.bounds }; },
    setBounds(value: Partial<typeof initial>) { Object.assign(this.bounds, value); calls.push("bounds"); }
  };
}

test("only batch pure title drags within the current work area and keep the newest move", async () => {
  const area = { x: -2560, y: 0, width: 2560, height: 1392 };
  const frame = { x: -2400, y: 180, width: 1456, height: 928 };
  const offsets: number[] = [];
  let release!: (value: boolean) => void;
  const drag = workspaceDrag(rect => {
    offsets.push(rect.x);
    return new Promise<boolean>(resolve => { release = resolve; });
  }, () => 0);
  assert.equal(drag(frame, area), false);
  assert.equal(drag({ ...frame, width: 1490 }, area, frame), false);
  assert.equal(drag({ ...frame, x: -1200 }, area, frame), false);
  assert.equal(drag({ ...frame, y: 480 }, area, frame), false);
  for (const x of [-2400, -2300, -2200]) assert.equal(drag({ ...frame, x }, area, frame), true);
  assert.deepEqual(offsets, [-2400]);
  release(true);
  await Promise.resolve();
  assert.deepEqual(offsets, [-2400, -2200]);
  assert.equal(drag(frame, area, frame), true);
  assert.equal(drag({ ...frame, y: -1 }, area, frame), false);
  release(true);
  await Promise.resolve();
  assert.deepEqual(offsets, [-2400, -2200]);
});

test("batch a title drag along a clipped boundary until the visible part changes", async () => {
  const area = { x: 0, y: 0, width: 2032, height: 1063 };
  const frame = { x: -26, y: 72, width: 1456, height: 928 };
  const placed: typeof frame[] = [];
  const drag = workspaceDrag(async rect => { placed.push(rect); return true; });
  const along = { ...frame, y: 112 };
  assert.equal(drag(along, area, { ...frame, x: -8, y: 0 }, { x: -18, y: 72 }), true);
  await Promise.resolve();
  assert.equal(drag({ ...along, x: -25 }, area, along), false);
  assert.equal(drag({ ...along, y: 168 }, area, along), false);
  assert.equal(drag({ ...along, x: 6 }, area, along), false);
  const bottom = { ...frame, x: 4, y: 180 };
  assert.equal(drag({ ...bottom, x: 90 }, area, bottom), true);
  assert.deepEqual(placed, [along, { ...bottom, x: 90 }]);
});

test("a seam between equal-scale work areas keeps the host, clients and minimap in one drag", async () => {
  const main = { x: 0, y: 0, width: 2560, height: 1392 };
  const portrait = { x: 2560, y: -1130, width: 1440, height: 2560 };
  const display = { single: false, scale: 1, workAreas: () => [main, portrait] };
  const placed: typeof main[] = [];
  const drag = workspaceDrag(async rect => { placed.push(rect); return true; });
  const left = { x: 860, y: 44, width: 1300, height: 900 };
  const middle = { ...left, x: 1880 };
  const right = { ...left, x: 2630 };
  assert.equal(drag(middle, main, left, undefined, display), true);
  await Promise.resolve();
  assert.equal(drag(right, main, middle, undefined, display), true);
  await Promise.resolve();
  assert.equal(drag(middle, portrait, right, undefined, display), true);
  await Promise.resolve();
  assert.equal(drag({ ...middle, y: -20 }, portrait, right, undefined, display), false, "above the landscape screen");
  assert.equal(drag({ ...middle, y: 510 }, main, middle, undefined, display), false, "over the taskbar");
  assert.equal(drag(middle, main, left, undefined, { ...display, workAreas: () => [main] }), false, "different scale");
  assert.deepEqual(placed, [middle, right, middle]);
});

test("dragging at 150% keeps the raw client size at an outer screen edge", async () => {
  const area = { x: 0, y: 0, width: 2032, height: 1063 };
  const frame = { x: -11, y: 0, width: 1734, height: 1091 };
  const client = { x: 127, y: 53 };
  const display = { single: true, scale: 1.5 };
  const raw = { x: 116, y: 77, width: 1735, height: 1093 };
  const placed: typeof frame[] = [];
  const drag = workspaceDrag(async rect => { placed.push(rect); return true; });
  assert.equal(drag(raw, area, frame, client, { ...display, single: false }), false);
  assert.equal(drag(raw, area, frame, client, display), true);
  await Promise.resolve();
  assert.equal(drag({ ...raw, height: 1150 }, area, frame, client, display), false);
  assert.deepEqual(placed, [{ ...raw, width: frame.width, height: frame.height }]);
});

test("release carries the last negotiated position exactly once while a placement is pending", async () => {
  const area = { x: 0, y: 0, width: 1920, height: 1080 };
  const frame = { x: 120, y: 72, width: 1456, height: 928 };
  const placed: number[] = [];
  let done!: (value: boolean) => void;
  const drag = workspaceDrag(rect => {
    placed.push(rect.y);
    return new Promise(resolve => { done = resolve; });
  }, () => 0);
  for (const y of [100, 96, 108]) assert.ok(drag({ ...frame, y }, area, frame));
  assert.deepEqual(drag.takePending(), { ...frame, y: 108 });
  done(true);
  await Promise.resolve();
  assert.equal(drag.takePending(), undefined);
  assert.deepEqual(placed, [100]);
});

test("a stalled or unavailable helper immediately gives the next drag back to Windows", async () => {
  let clock = 0, count = 0;
  let release!: (value: boolean) => void;
  const drag = workspaceDrag(async () => {
    count++;
    if (count === 1) return new Promise<boolean>(resolve => { release = resolve; });
    throw new Error("offline");
  }, () => clock);
  const frame = { x: 60, y: 60, width: 1100, height: 720 };
  const area = { x: 0, y: 0, width: 1920, height: 1032 };
  assert.equal(drag(frame, area, frame), true);
  clock = 62;
  assert.equal(drag({ ...frame, y: 68 }, area, frame), true, "two slow frames keep the host in the shared move");
  clock = 70;
  assert.equal(drag(frame, area, frame), false);
  release(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drag(frame, area, frame), false);
  clock = 500;
  assert.equal(drag(frame, area, frame), true);
  await Promise.resolve();
  assert.equal(drag(frame, area, frame), false);
  assert.equal(count, 2);
});

test("only the last acknowledged title movement can correct a single release echo", () => {
  const finish = workspaceDragEnd();
  const a = { x: -1204, y: 60, width: 1100, height: 720 };
  const b = { ...a, y: 76 };
  const c = { ...a, y: 72 };
  const stale = finish.begin(a);
  finish.begin(b)(c);
  stale(b);
  assert.equal(finish.correction(() => b), undefined);
  finish.release();
  assert.deepEqual(finish.correction(() => b), c);
  assert.equal(finish.correction(() => b), undefined);
});

test("only the first placement after a title drag requests early native verification", () => {
  const finish = workspaceDragEnd();
  const a = { x: 10, y: 20, width: 1300, height: 800 };
  const b = { ...a, y: 39 };
  finish.release();
  assert.equal(finish.takePlacement(), false);
  const late = finish.begin(a);
  assert.equal(finish.takePlacement(), false);
  finish.release();
  assert.equal(finish.takePlacement(), true);
  late(b);
  assert.equal(finish.takePlacement(), false);
  finish.begin(b)(a);
  finish.release();
  finish.begin(a);
  assert.equal(finish.takePlacement(), false);
  finish.release();
  finish.reset();
  assert.equal(finish.takePlacement(), false);
});

test("fractional display scaling tolerates one rounded DIP only on the acknowledged move", () => {
  const a = { x: 105, y: 35, width: 1355, height: 754 };
  const b = { ...a, y: 61 };
  const c = { ...a, y: 64, height: 753 };
  function replay(scale: number, to = c, observed = b) {
    const finish = workspaceDragEnd();
    finish.begin(a, scale)(b);
    finish.begin(b, scale)(to);
    finish.release();
    return finish.correction(() => observed);
  }
  assert.deepEqual(replay(1.25), c);
  assert.equal(replay(1), undefined);
  assert.equal(replay(1.25, { ...c, height: 756 }), undefined);
  assert.equal(replay(1.25, c, { ...b, height: 753 }), undefined);
});

test("release keeps Windows in charge on cancellation, snap, resize or a late helper reply", () => {
  const a = { x: 220, y: 60, width: 1100, height: 720 };
  const b = { ...a, y: 76 };
  const c = { ...a, y: 72 };
  const finish = workspaceDragEnd();
  finish.begin(a)(b);
  finish.release();
  assert.equal(finish.correction(() => a), undefined);
  for (const place of [a, { ...b, y: 0 }, { ...b, width: 1200 }, c]) {
    finish.reset();
    finish.begin(a)(b);
    finish.begin(b)(c);
    finish.release();
    assert.equal(finish.correction(() => place), undefined);
    assert.equal(finish.correction(() => b), undefined);
  }
  finish.begin(a)(b);
  const late = finish.begin(b);
  finish.release();
  late(c);
  assert.equal(finish.correction(() => b), undefined);
  finish.begin(b)(c);
  finish.release();
  finish.reset();
  assert.equal(finish.correction(() => b), undefined);
});

test("fullscreen entry and exit follow the real window during a delayed taskbar update", async () => {
  const win = shell();
  const sent: boolean[] = [];
  let complete!: () => void;
  const startup = new Promise<void>(resolve => { complete = resolve; });
  const sync = (value: boolean) => { sent.push(value); return startup; };
  assert.equal(setWorkspaceFullscreen(win, true, sync), true);
  assert.equal(setWorkspaceFullscreen(win, false, sync), false);
  assert.deepEqual(sent, [true, false]);
  complete();
  await startup;
  assert.deepEqual(win.calls, ["enter", "exit"]);
  assert.equal(win.isFullScreen(), false);
});

test("entering a workspace keeps the window at its current size and position", () => {
  const win = shell();
  const restore = enterWorkspaceWindow(win);
  assert.deepEqual(win.calls, []);
  assert.deepEqual(win.bounds, win.initial);
  win.setFullScreen(true); // F11 before switching library
  restore();
  assert.deepEqual(win.calls, ["enter", "exit"]);
  assert.equal(win.maximized, false);
  assert.equal(win.fullscreen, false);
  assert.deepEqual(win.bounds, win.initial);
});

test("an already maximized library has no redundant window transitions", () => {
  const win = shell(true);
  const restore = enterWorkspaceWindow(win);
  restore();
  assert.deepEqual(win.calls, []);
});

test("the library's restore rectangle survives an in-session move and resize", () => {
  for (const maximized of [false, true]) {
    const win = shell(maximized);
    const restore = enterWorkspaceWindow(win);
    win.unmaximize();
    win.setBounds({ x: 123, y: 80, width: 1000, height: 760 });
    restore();
    assert.deepEqual(win.bounds, win.initial);
    assert.equal(win.maximized, maximized);
  }
});

test("a moved, normal library defers fractional-DPI restoration to the helper", () => {
  for (const [maximized, fullscreen] of [[false, false], [true, false], [false, true]]) {
    const win = shell(maximized, fullscreen);
    const restore = enterWorkspaceWindow(win);
    win.setBounds({ y: 175 });
    win.calls.length = 0;
    const fallback = restore(true);
    if (maximized || fullscreen) {
      assert.equal(fallback, undefined);
      assert.deepEqual(win.bounds, win.initial);
      assert.equal(win.maximized, maximized);
      assert.equal(win.fullscreen, fullscreen);
    } else {
      assert.deepEqual(fallback, win.initial);
      assert.deepEqual(win.calls, []);
    }
  }
  const win = shell();
  assert.equal(enterWorkspaceWindow(win)(true), undefined);
  assert.deepEqual(win.calls, []);
});

test("a fullscreen round trip rechecks physical pixels even when normal bounds still match", () => {
  for (const maximized of [false, true]) {
    const win = shell(maximized);
    const restore = enterWorkspaceWindow(win);
    win.setFullScreen(true);
    win.setFullScreen(false);
    assert.deepEqual(restore(true, true), maximized ? undefined : win.initial);
    assert.deepEqual(win.calls, ["enter", "exit"]);
  }
});

test("an initially fullscreen library regains its previous state and teardown is safe", () => {
  const win = shell(false, true);
  const restore = enterWorkspaceWindow(win);
  assert.equal(win.fullscreen, false);
  assert.equal(win.maximized, false);
  restore();
  assert.equal(win.fullscreen, true);
  const close = enterWorkspaceWindow(win);
  win.destroyed = true;
  const count = win.calls.length;
  close();
  assert.equal(win.calls.length, count);
});
