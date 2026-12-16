import assert from "node:assert/strict";
import test from "node:test";
import { world, zoomAt, ZOOM_MAX, ZOOM_MIN } from "../src/web/layout.ts";
import { SurfaceFrames } from "../src/web/surfaceFrames.ts";
import { cameraFrame, displayView, dotLayers, jumpDuration, releasedView, wheelNavigation, wheelTarget } from "../src/web/zoomMotion.ts";

test("a delayed compositor acknowledgement resumes only the most recent camera tick", t => {
  let sequence = 0;
  const pending = new Map<number, (time: number) => void>();
  const fake = {
    requestAnimationFrame(callback: (time: number) => void) { pending.set(++sequence, callback); return sequence; },
    cancelAnimationFrame(id: number) { pending.delete(id); }
  };
  for (const [key, value] of Object.entries(fake)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const paint = (time: number) => {
    const tasks = [...pending.values()];
    pending.clear();
    for (const step of tasks) step(time);
  };
  const frames = new SurfaceFrames();
  const ticks: number[] = [];
  const superseded = frames.presenting(1000);
  const ready = frames.presenting(1000);
  frames.request("camera", time => ticks.push(time));
  paint(10);
  paint(20);
  superseded();
  assert.deepEqual(ticks, []);
  ready();
  assert.deepEqual(ticks, [20]);
  assert.equal(pending.size, 0);
  const late = frames.presenting(1000);
  frames.request("camera", time => ticks.push(time));
  paint(30);
  frames.cancel("camera");
  late();
  assert.deepEqual(ticks, [20]);
});

test("wheel navigation preserves detents and accumulates fine trackpad motion without skipping windows", () => {
  const step = wheelNavigation();
  assert.deepEqual([step(100, 0), step(100, 10), step(-120, 11)], [1, 1, -1]);
  assert.deepEqual([step(17, 250), step(15, 260), step(15, 270), step(25, 290)], [0, 0, 1, 0]);
  assert.deepEqual([step(-15, 445), step(-20, 690), step(-25, 704)], [0, 0, -1]);
});

const size = { width: 1501, height: 903 };

test("fractional DPI and zoom move every window and caption by the same physical pixels", () => {
  for (const dpi of [1, 1.25, 1.5, 1.75, 2]) for (const zoom of [.17, .37, .55, 1, 1.42]) {
    const camera = { x: -4095.85, y: 803.58, zoom };
    const start = displayView(camera, dpi);
    const next = displayView({ x: camera.x - 3.17, y: camera.y + 9.032, zoom }, dpi);
    const pixels = (x: number) => Math.round(x * zoom * dpi);
    for (const axis of ["x", "y"] as const) {
      const shifts = [1.43, -57.72, 308.46, 2209.81].map(edge => pixels(edge-next[axis])-pixels(edge-start[axis]));
      assert.equal(new Set(shifts).size, 1);
      assert.ok(Math.abs(camera[axis] - start[axis]) * zoom * dpi <= .5 + 1e-9);
    }
  }
});

test("a fractional window edge stays on one pixel throughout an anchored zoom", () => {
  const from = { x: -1032.751, y: 2950.64, zoom: .33 };
  for (const dpi of [1, 1.25, 1.5, 1.75, 2]) {
    const anchor = { x: 139.25 / dpi, y: 383.68 / dpi };
    const edge = world(from, anchor);
    const to = zoomAt(from, anchor, 1.76);
    for (let step = 0; step <= 90; step++) {
      const frame = displayView(cameraFrame(from, to, step / 90, false), dpi, true);
      assert.equal(Math.round((edge.x - frame.x) * frame.zoom * dpi), 139);
      assert.equal(Math.round((edge.y - frame.y) * frame.zoom * dpi), 384);
    }
  }
});

test("the native handover and the last projected pose share the exact pixel grid", () => {
  const end = { x: -873.835, y: 356.26, zoom: 1 };
  for (const dpi of [1, 1.25, 1.5, 1.75, 2]) {
    const last = cameraFrame({ ...end, zoom: .36 }, end, 1.03, true, true);
    assert.equal(last, end);
    assert.deepEqual(displayView(last, dpi, true), displayView(end, dpi));
  }
});

test("returning from an overview centers the release point and preserves magnified anchors", () => {
  const anchor = { x: 604.5, y: 49 };
  for (const zoom of [ZOOM_MIN, .17, .5, .51, .8, 1, 1.1, 1.5, 2.8, ZOOM_MAX]) {
    const held = { x: -455, y: 1630, zoom };
    const end = releasedView(held, anchor, size);
    assert.equal(end.zoom, 1);
    const mid = cameraFrame(held, end, .5, true, true);
    assert.ok(Math.abs(mid.zoom - Math.sqrt(zoom)) < 1e-9);
    if (zoom < 1) {
      assert.deepEqual(world(end, { x: size.width / 2, y: size.height / 2 }), world(held, anchor));
    } else for (const t of [0, .1, .5, .9, 1]) {
      const shown = cameraFrame(held, end, t, true, true);
      for (const axis of ["x", "y"] as const)
        assert.ok(Math.abs(world(shown, anchor)[axis] - world(held, anchor)[axis]) < 1e-8);
    }
  }
  assert.equal(wheelTarget(.8, 0), .8);
  assert.equal(wheelTarget(.8, NaN), .8);
});

test("a rapid release uses the visible pose, even if the last wheel frame is still queued", () => {
  const anchor = { x: 170, y: 408 };
  const focus = world({ zoom: .45, x: -1470, y: -2210 }, anchor);
  const end = releasedView({ zoom: .35, x: -1640, y: -2380 }, anchor, size, focus);
  assert.deepEqual(world(end, { x: size.width / 2, y: size.height / 2 }), focus);
});

test("detents continue while held and restart from native scale after release", () => {
  for (const delta of [-120, 120]) {
    const first = wheelTarget(1, delta);
    assert.notEqual(first, 1);
    const fresh = wheelTarget(releasedView({ zoom:first, x:0, y:0 }, { x:0, y:0 }, size).zoom, delta);
    assert.equal(first, fresh);
    const next = wheelTarget(fresh, delta);
    assert.ok(delta < 0 ? next > 1.5 : next < first);
    assert.ok(Math.abs(wheelTarget(first, -delta) - 1) < 1e-12);
  }
});

test("fine scroll deltas cross the whole resistance zone without sticking or drifting", () => {
  let step = wheelTarget(.4, -5);
  for (let i = 1; i < 300; i++) {
    const previous = step;
    step = wheelTarget(step, i < 150 ? -5 : 5);
    assert.ok(i < 150 ? step > previous : step < previous);
    if (i === 20 || i === 290) assert.ok(step < .5);
    if (i === 149) assert.ok(step > 1.5);
    if (i === 90 || i === 210) assert.equal(releasedView({x:0, y:0, zoom:step}, {x:0, y:0}, size).zoom, 1);
  }
  assert.ok(Math.abs(step - .4) < 1e-9);
  assert.equal(wheelTarget(ZOOM_MAX, -130), ZOOM_MAX);
  assert.equal(wheelTarget(ZOOM_MIN, 130), ZOOM_MIN);
});

test("the first quarter of a wheel gesture covers less than half its scale change", () => {
  const start = { x: 0, y: 0, zoom: 1 };
  const anchor = { x: 640, y: 480 };
  for (const delta of [19, -19, 120, -120]) {
    const target = zoomAt(start, anchor, wheelTarget(1, delta));
    const progress = [0, .25, .65, 1].map(t =>
      (cameraFrame(start, target, t, false).zoom - 1) / (target.zoom - 1));
    assert.ok(progress[1] > .2 && progress[1] < .5);
    assert.ok(progress[2] > progress[1] && progress[2] < 1);
    assert.equal(progress[3], 1);
  }
});

test("wheel animation preserves a negative world-space anchor at every sample", () => {
  const anchor = { x: 706.25, y: 412.5 };
  const initial = { x: -36500, y: 7236, zoom: .17 };
  let from = initial;
  for (const zoom of [.37, .55, 1, 1.35, .17]) {
    const target = zoomAt(from, anchor, zoom);
    assert.equal(cameraFrame(from, target, 1, false), target);
    for (let frame = 0; frame <= 20; frame++) {
      const pose = cameraFrame(from, target, frame / 20, false);
      for (const axis of ["x", "y"] as const) {
        assert.ok(Math.abs(world(pose, anchor)[axis] - world(initial, anchor)[axis]) < 1e-8);
      }
    }
    from = cameraFrame(from, target, .4, false); // Interrupt, then retarget.
  }
});

test("jumping to another location accelerates and brakes, even without a scale change", () => {
  const a = { x: 0, y: 0, zoom: 1 };
  const b = { x: 4000, y: -2500, zoom: 1 };
  assert.equal(cameraFrame(a,b,0,true), a);
  assert.ok(cameraFrame(a,b,.25,true).x < 1000);
  assert.ok(cameraFrame(a,b,.75,true).x > 3000);
  assert.equal(cameraFrame(a,b,.4,true).zoom, 1);
  assert.equal(cameraFrame(a,b,1,true), b);
  const viewport = { width: 1920, height: 1080 };
  const duration = (x: number, zoom = 1) => jumpDuration({ ...a, zoom }, { ...a, x, zoom }, viewport);
  assert.ok(duration(90) < duration(1920));
  assert.ok(duration(1920) < duration(4000));
  assert.equal(duration(1920), duration(3840, .5));
  assert.ok(duration(2e6) <= 360);
});

test("the incoming dot layer is phase-aligned and continuous through octave boundaries", () => {
  for (const z of [.125, .25, .5, 1, 2, 4]) {
    const view = { x: -35.25, y: 241.8, zoom: z };
    const incoming = dotLayers({ ...view, zoom: z - 1e-9 });
    const [next] = dotLayers(view);
    const fine = incoming[1];
    assert.equal(fine.level, next.level);
    assert.ok(fine.opacity > .999);
    assert.ok(Math.abs(fine.x - next.x) < .001 && Math.abs(fine.y - next.y) < .001);
    assert.equal(fine.pitch * 2, incoming[0].pitch);
    assert.equal(fine.opacity + incoming[0].opacity, 1);
  }
});
