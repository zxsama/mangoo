import { act, cloneElement, useState } from "react";
import { createRoot } from "react-dom/client";
import type { MediaRecord } from "../../src/core/types";
import { CentralPreviewStage } from "../../src/features/preview/CentralPreviewStage";
import { capturePreviewEnterSnapshot, startPreviewEnterExpandAnimation } from "../../src/features/preview/previewEnterAnimation";
import {
  cancelActivePreviewExitAnimations,
  capturePreviewDismissSnapshot,
  capturePreviewExitSnapshot,
  startPreviewDismissAnimation,
  startPreviewExitShrinkAnimation
} from "../../src/features/preview/previewExitAnimation";
import "../../src/styles.css";

Reflect.set(window, "IS_REACT_ACT_ENVIRONMENT", true);
const root = createRoot(document.getElementById("root")!);
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const width = 960;
const pairScenario = new URLSearchParams(location.search).has("pair");
const height = pairScenario ? 984 : 1440;
type Mode = "single" | "manga" | "double-page";
const visibility = { opacityProperty: true, visibilityProperty: true };
const bounds = ["left", "top", "width", "height"] as const;
const exitScenario = new URLSearchParams(location.search).has("exit");
const videoScenario = new URLSearchParams(location.search).has("video");

// The moving page is striped red, its companion blue and the placeholder grey.
function containsPage(canvas: HTMLCanvasElement, channel: 0 | 2 = 0) {
  const probe = document.createElement("canvas");
  probe.width = probe.height = 32;
  const context = probe.getContext("2d")!;
  context.drawImage(canvas, 0, 0, 32, 32);
  const pixels = context.getImageData(0, 0, 32, 32).data;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] > 128 && pixels[i + channel] - pixels[i + 2 - channel] > 65) return true;
  }
  return false;
}

function sampleTransition(
  overlay: Element, destination: HTMLCanvasElement | null, movement: DOMRect[], problems: Set<string>
) {
  const hero = overlay.querySelector<HTMLCanvasElement>(".preview-mode-transition-hero");
  if (!hero) {
    problems.add("missing moving page");
    return;
  }
  if (!movement.length) {
    for (const neighbor of overlay.querySelectorAll<HTMLCanvasElement>(".preview-mode-transition-neighbor")) {
      if (containsPage(neighbor)) problems.add("duplicate page in outgoing neighbors");
    }
    if (!containsPage(hero)) problems.add("moving page lost its original pixels");
  }
  movement.push(hero.getBoundingClientRect());
  if (destination && hero.getAnimations().length) {
    const displayedWidth = hero.getBoundingClientRect().width * Math.min(2, devicePixelRatio);
    if (hero.width + 1 < Math.min(destination.width, displayedWidth)) {
      problems.add("moving page magnified a low-resolution copy despite a sharper destination");
    }
  }
  if (document.querySelectorAll(".preview-mode-transition-hero").length !== 1 ||
      !hero.checkVisibility(visibility) || getComputedStyle(hero).opacity !== "1" ||
      getComputedStyle(overlay).opacity !== "1") problems.add("expected one opaque moving page");
  if (destination?.checkVisibility(visibility)) problems.add("duplicate page at destination");
}

function checkMovement(from: DOMRect, to: DOMRect, movement: DOMRect[], problems: Set<string>) {
  for (const key of bounds) {
    const delta = to[key] - from[key];
    if (Math.abs(delta) < 2) continue;
    const progress = movement.map(box => (box[key] - from[key]) / delta);
    if (!progress.some(value => value > 0 && value < 0.99) || !progress.some(value => Math.abs(1 - value) < 0.05)) {
      problems.add(`${key} did not interpolate from ${from[key]} to ${to[key]}`);
    }
  }
}

function pattern(index: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#111";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = index === 0 ? "#ff2020" : "#2020ff";
  for (let x = 0; x < width; x += 32) ctx.fillRect(x, 0, 16, height);
  return new Promise<Blob>(resolve => canvas.toBlob(blob => resolve(blob!), "image/png"));
}

type ExitRoute = "same" | "switch" | "cancel";

function grid(directory: "a" | "b", covered = false) {
  return (
    <div key={directory} className={covered ? "library-browser-layout library-browser-layout--preview-covered" : "library-browser-layout"}>
      <div className="virtual-grid" style={{ width: 640, height: 420, margin: 0 }}>
        {[1, 2].map((mediaId, index) => (
          <div key={mediaId} className="media-gridcell" data-media-id={mediaId} style={{ display: "contents" }}>
            <div className="media-tile" data-media-id={mediaId}
              style={{ position: "absolute", width: 96, top: 64 + index * 160, left: directory === "a" ? 20 : 520 }}>
              <div className="media-tile-thumb-shell" style={{ height: 96 }}><div className="tile-thumb" /></div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

async function verifyExit(mode: Mode, route: ExitRoute, failures: string[]) {
  const label = `${mode} → ${route}`;
  const switching = route === "switch";
  const snapshot = switching ? capturePreviewDismissSnapshot(1) : capturePreviewExitSnapshot(1);
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    if (snapshot) failures.push(`${label}: should skip motion when reduced`);
    await act(async () => root.render(grid("a")));
    return;
  }
  if (!snapshot) throw new Error(`${label}: no exit snapshot`);
  if (switching) startPreviewDismissAnimation(snapshot);
  else startPreviewExitShrinkAnimation(snapshot);
  const ghost = document.querySelector<HTMLElement>('.preview-exit-ghost[data-preview-exit-media-id="1"]');
  if (!ghost) throw new Error(`${label}: no moving page`);
  const media = ghost.querySelector<HTMLCanvasElement>("canvas");
  if (!media || !containsPage(media)) failures.push(`${label}: missing active image`);
  const facing = document.querySelector<HTMLElement>('.preview-exit-companions[data-preview-exit-media-id="2"]');
  if (mode === "double-page") {
    const companion = facing instanceof HTMLCanvasElement ? facing : facing?.querySelector("canvas");
    if (!companion || containsPage(companion) || !containsPage(companion, 2)) {
      failures.push(`${label}: companion snapshot must contain only the facing page`);
    }
  }
  await act(async () => root.render(grid("a")));
  const hasLandingTile = () => Boolean(document.querySelector("[data-preview-landing]"));
  const residue = ".preview-exit-layer, .preview-exit-ghost, .preview-exit-companions, [data-preview-landing], [data-preview-returning]";
  if (switching) {
    if (!ghost.closest('[data-preview-dismiss="true"]')) failures.push(`${label}: missing direct dismissal`);
    const start = ghost.getBoundingClientRect();
    const deadline = performance.now() + 1500;
    let faded = false, moved = false, hidden = false;
    // Both directories contain the same IDs at different screen positions.
    for (let i = 0; ghost.isConnected && performance.now() < deadline; i++) {
      if (i === 2) await act(async () => root.render(grid("b")));
      const thumbs = [...document.querySelectorAll(".tile-thumb")];
      hidden ||= hasLandingTile() || thumbs.length !== 2 || thumbs.some(thumb => !thumb.checkVisibility(visibility));
      const rect = ghost.getBoundingClientRect();
      moved ||= Math.abs(rect.left + rect.width / 2 - start.left - start.width / 2) > 2 || rect.width < start.width * 0.85;
      const opacity = Number(getComputedStyle(ghost).opacity) * Number(getComputedStyle(ghost.parentElement!).opacity);
      faded ||= opacity > 0 && opacity < 1;
      await frame();
    }
    if (!faded || hidden || moved || document.querySelector(residue)) {
      failures.push(`${label}: faded=${faded} hiddenThumbnail=${hidden} movedToTile=${moved} residue=${!!document.querySelector(residue)}`);
    }
    return;
  }
  await frame();
  const thumb = document.querySelector<HTMLElement>('[data-media-id="1"] .tile-thumb')!;
  const second = document.querySelector<HTMLElement>('[data-media-id="2"] .tile-thumb');
  let companionLanded = false;
  const target = thumb.getBoundingClientRect();
  if (route === "same") {
    thumb.closest(".media-tile")!.animate(
      [{ transform: "translateY(0)" }, { transform: "translateY(48px)" }],
      { duration: 140, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }
    );
    target.y += 48;
  }
  const distance = (box: DOMRect, dest: DOMRect) => Math.hypot(
    box.left + box.width / 2 - dest.left - dest.width / 2,
    box.top + box.height / 2 - dest.top - dest.height / 2
  );
  const reached = (box: DOMRect, dest: DOMRect) =>
    distance(box, dest) < 3 && Math.abs(Math.min(box.width, box.height) - dest.width) < 3;
  let shrank = false, landed = false, reserved = false, closest = Infinity;
  const problems = new Set<string>();
  const start = performance.now();
  while (ghost.isConnected && performance.now() - start < 2000) {
    const rect = ghost.getBoundingClientRect();
    closest = Math.min(closest, distance(rect, target));
    const atTarget = reached(rect, target);
    if (second && facing?.isConnected) {
      companionLanded ||= reached(facing.getBoundingClientRect(), second.getBoundingClientRect());
      if (!companionLanded && shrank && second.checkVisibility(visibility)) problems.add("duplicate facing thumbnail");
    }
    shrank ||= rect.width < snapshot.fromRect.width - 2;
    landed ||= atTarget;
    reserved ||= hasLandingTile();
    if (document.querySelectorAll(".preview-exit-ghost").length !== 1) problems.add("duplicate moving image");
    if (!atTarget && getComputedStyle(ghost).opacity !== "1") problems.add("faded before landing");
    if (!atTarget && shrank && thumb.checkVisibility(visibility)) problems.add("visible duplicate thumbnail");
    if (route === "cancel" && shrank) {
      cancelActivePreviewExitAnimations();
      break;
    }
    await frame();
  }
  if (!shrank) problems.add("image never shrank");
  if (route === "same" && mode === "double-page" && !companionLanded) problems.add("missed facing thumbnail");
  if (!reserved || (route !== "cancel" && !landed)) {
    problems.add(`missed target ${target.x},${target.y} ${target.width}×${target.height}, closest distance ${closest.toFixed(1)}, reserved ${reserved}`);
  }
  if (!thumb.checkVisibility(visibility) || (second && !second.checkVisibility(visibility)) ||
      document.querySelector(residue)) {
    problems.add("did not restore the grid");
  }
  if (problems.size) failures.push(`${label}: ${[...problems].join(", ")}`);
}

let inputId = 0;
async function verifyVideo(mode: "manga" | "double-page") {
  const viewport = document.querySelector<HTMLElement>(mode === "manga" ? ".manga-scroll-viewport" : ".double-page-viewport")!;
  const canvas = viewport.querySelector<HTMLCanvasElement>(".stage-video-canvas")!;
  const video = viewport.querySelector<HTMLVideoElement>(".stage-video-decoder")!;
  const rect = () => canvas.getBoundingClientRect();
  const waitFor = async (ready: () => boolean, label: string) => {
    const deadline = performance.now() + 3000;
    while (!ready()) {
      if (performance.now() >= deadline) {
        throw new Error(`${mode}: ${label}, canvas=${JSON.stringify(rect())}, paused=${video.paused}, ready=${video.readyState}, error=${video.error?.message}`);
      }
      await act(frame);
    }
  };
  const gesture = async (type: "mouse-click" | "mouse-double-click" | "mouse-drag") => {
    const clip = viewport.getBoundingClientRect();
    const box = rect();
    const x = Math.round((Math.max(clip.left, box.left) + Math.min(clip.right, box.right)) / 2);
    const y = Math.round((Math.max(clip.top, box.top) + Math.min(clip.bottom, box.bottom)) / 2);
    const hit = document.elementFromPoint(x, y);
    if (hit !== canvas) throw new Error(`${mode}: ${type} at ${x},${y} would hit ${hit?.tagName}.${hit?.className} instead of the video`);
    const id = ++inputId;
    const drag = type === "mouse-drag" ? {
      modifiers: ["leftButtonDown"], midpoint: { x: x - 12, y: y - 8 }, endX: x - 72, endY: y - 56
    } : {};
    Reflect.set(window, "__overlayLifecycleInputRequest", { id, type, x, y, ...drag });
    await waitFor(() => Reflect.get(window, "__overlayLifecycleInputResponseId") === id, type);
  };
  await waitFor(() => canvas.dataset.frameReady === "true" && canvas.checkVisibility(visibility) &&
    !video.paused && video.readyState >= 2, "video did not start");
  await gesture("mouse-click");
  await waitFor(() => video.paused, "click did not pause");
  const fit = rect();
  let resumed = false;
  const trackPlay = () => { resumed = true; };
  const checkPaused = async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
    if (resumed || !video.paused) throw new Error(`${mode}: zoom or drag triggered playback`);
  };
  video.addEventListener("play", trackPlay);
  await gesture("mouse-double-click");
  await waitFor(() => rect().width >= width - 2 && rect().width > fit.width * 1.2, "double-click did not zoom in");
  await checkPaused();
  const zoomed = rect();
  await gesture("mouse-drag");
  await waitFor(() => rect().left < zoomed.left - 20 && rect().top < zoomed.top - 20 &&
    Math.abs(rect().width - zoomed.width) < 2, `drag did not pan from ${JSON.stringify(zoomed)}`);
  await checkPaused();
  await gesture("mouse-double-click");
  await waitFor(() => Math.abs(rect().width - fit.width) < 2, "double-click did not restore fit");
  await checkPaused();
  if (mode === "double-page") {
    await gesture("mouse-double-click");
    await waitFor(() => rect().width > fit.width * 1.3, "second zoom did not start");
    let grabbed = rect();
    canvas.addEventListener("pointerdown", () => { grabbed = rect(); }, { once: true });
    await gesture("mouse-drag");
    await checkPaused();
    if (Math.abs(rect().width - grabbed.width) > 2 || rect().left >= grabbed.left - 20) {
      throw new Error("drag during double-page zoom lost the current scale or position");
    }
    await gesture("mouse-double-click");
    await waitFor(() => Math.abs(rect().width - fit.width) < 2, "interrupted zoom did not restore fit");
    await checkPaused();
  }
  video.removeEventListener("play", trackPlay);
  await gesture("mouse-click");
  await waitFor(() => !video.paused, "click did not resume");
  const space = new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true });
  await act(async () => { viewport.dispatchEvent(space); });
  if (space.defaultPrevented) throw new Error(`${mode}: intercepted playback shortcut for navigation`);

  const command = (action: string) => act(async () => {
    window.dispatchEvent(new CustomEvent("mangoo:preview-video-action", { detail: { action } }));
  });
  await command("toggle-playback");
  await waitFor(() => video.paused, "toggle-playback missed the active video");
  for (const key of ["muted", "loop"] as const) {
    const previous = video[key];
    const action = key === "muted" ? "toggle-mute" : "toggle-loop";
    await command(action);
    await waitFor(() => video[key] !== previous, action);
    await command(action);
    await waitFor(() => video[key] === previous, `restore ${key}`);
  }
  const before = video.currentTime;
  await act(async () => {
    window.dispatchEvent(new CustomEvent("mangoo:preview-frame-action", { detail: { delta: 1 } }));
  });
  await waitFor(() => video.paused && !video.seeking && video.currentTime > before, "frame step did not advance");
}

async function verify() {
  const originals = await Promise.all([pattern(0), pattern(1)]);
  const placeholder = document.createElement("canvas");
  placeholder.width = 4;
  placeholder.height = 6;
  const lowRes = placeholder.getContext("2d")!;
  lowRes.fillStyle = "#666";
  lowRes.fillRect(0, 0, 4, 6);
  const previewPlaceholder = Array.from(atob(placeholder.toDataURL("image/webp").split(",")[1]), c => c.charCodeAt(0));
  const items: MediaRecord[] = originals.map((blob, index) => ({
    id: index + 1, rootId: 1, folderId: 1, name: `page-${index}.png`, ext: "png",
    size: blob.size, mtime: 1, kind: "image", width, height, previewPlaceholder,
    previewPlaceholderFormat: "image/webp",
    presentation: { previewKind: "original-image", thumbnail: "available", generation: 1 }
  }));
  if (videoScenario) {
    window.mangooDesktop = { coreUrl: `${location.origin}/api`, sessionToken: "fixture-session" };
    items[0] = {
      ...items[0], name: "page.mp4", ext: "mp4", kind: "video",
      presentation: { previewKind: "original-video", thumbnail: "available", generation: 1 }
    };
  }
  const source = {
    mediaSlots: new Map(items.map((media, index) => [index, media])),
    thumbnailStatesByMediaId: {},
    requestMediaWindow: () => {}
  };
  const reads = [0, 0];
  window.fetch = async (input, options) => {
    if (videoScenario) {
      if (options?.method === "DELETE") return new Response(null, { status: 204 });
      if (String(input).endsWith("/compatibility")) return Response.json({ hasAudio: false });
      if (String(input).endsWith("/playback-sessions")) return Response.json({
        id: "fixture", src: `/playback/${"a".repeat(43)}`, expiresAt: Date.now() + 60_000, renewAfterMs: 30_000
      }, { status: 201 });
    }
    const match = /media\/(\d+)\/preview/.exec(String(input));
    if (!match) throw new Error(`Unexpected request ${input}`);
    const index = Number(match[1]) - 1;
    reads[index]++;
    return new Response(originals[index], { headers: { "Content-Type": "image/png", "x-mangoo-preview-tier": "original" } });
  };

  const failures: string[] = [];
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const transitions: KeyframeEffect[] = [];
  Element.prototype.animate = function (...args) {
    const animation = originalAnimate.apply(this, args);
    if (animation.effect instanceof KeyframeEffect && this.closest(".central-preview-stage")) {
      transitions.push(animation.effect);
    }
    return animation;
  };
  let previousMode: Mode | undefined;
  let previousRect: DOMRect | undefined;
  const preview = (readingMode: Mode, index: number) => (
    <CentralPreviewStage selectedMedia={items[index]} readingMode={readingMode} doublePageCoverSolo={false}
      onClosePreview={() => {}} onPreviewMediaSettled={() => {}}
      onPreviewPrevious={() => {}} onPreviewNext={() => {}} initialViewState={{ scale: 1, mode: "fit-long-edge" }}
      onViewStateChange={() => {}} onCommandChange={() => {}} onScrubTo={() => {}} onToggleScrubberPinned={() => {}}
      scrubberCurrent={index + 1} scrubberSource={source} scrubberTotal={items.length}
      scrubberEnabled={false} scrubberPinned={false} />
  );

  if (location.search === "?jump") {
    function Reader() {
      const [index, setIndex] = useState(0);
      const [dragging, setDragging] = useState(false);
      return cloneElement(preview("manga", index), {
        scrubberEnabled: true, scrubberPinned: true, scrubberDragging: dragging,
        onScrubTo: setIndex, onScrubberDraggingChange: setDragging
      });
    }
    await act(async () => root.render(<div style={{ width: 640, height: 420 }}><Reader /></div>));
    const viewport = document.querySelector<HTMLElement>(".manga-scroll-viewport")!;
    const track = document.querySelector<HTMLElement>(".preview-scrubber-track")!;
    const waitFor = async (ready: () => boolean, label: string) => {
      const deadline = performance.now() + 3000;
      while (!ready()) {
        if (performance.now() > deadline) throw new Error(label);
        await act(frame);
      }
    };
    await waitFor(() => viewport.querySelectorAll('[data-media-ready="true"]').length >= 2, "manga pages did not load");
    const pages = viewport.querySelectorAll<HTMLElement>(".manga-scroll-page");
    const second = Math.round(pages[1].getBoundingClientRect().top - pages[0].getBoundingClientRect().top);
    const between = () => viewport.scrollTop > 0 && viewport.scrollTop < second;
    const key = (key: string) => act(async () => {
      viewport.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true }));
    });
    const pointer = (type: string, fraction: number) => act(async () => {
      const rect = track.getBoundingClientRect();
      track.dispatchEvent(new PointerEvent(type, {
        clientX: rect.left + rect.width * fraction, clientY: rect.top + rect.height / 2,
        pointerId: 1, pointerType: "mouse", button: 0, bubbles: true, cancelable: true
      }));
    });
    await key("ArrowRight");
    if (!reducedMotion) await waitFor(between, "keyboard jump skipped intermediate positions");
    await waitFor(() => viewport.scrollTop === second, "keyboard jump missed page two");
    await pointer("pointerdown", 0.02);
    if (!reducedMotion) await waitFor(between, "scrubber click skipped intermediate positions");
    await pointer("pointerup", 0.02);
    await waitFor(() => viewport.scrollTop === 0, "scrubber click missed page one");
    await pointer("pointerdown", 0.02);
    await pointer("pointermove", 0.98);
    await waitFor(() => viewport.scrollTop > 0, "drag did not move");
    if (viewport.scrollTop !== second) throw new Error("drag must follow the scrubber directly");
    await pointer("pointerup", 0.98);
    if (!reducedMotion) {
      await key("ArrowLeft");
      await waitFor(between, "previous page did not move");
      await act(async () => { viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: 12, cancelable: true })); });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });
      if (viewport.scrollTop === 0) throw new Error("wheel did not interrupt the jump");
    }
    return reads;
  }

  if (videoScenario) {
    const modes = [];
    for (const mode of ["manga", "double-page"] as const) {
      await act(async () => root.render(<div key={mode} style={{ width: 640, height: 420 }}>{preview(mode, 0)}</div>));
      await verifyVideo(mode).catch(error => failures.push(error.stack ?? String(error)));
      modes.push(mode);
    }
    if (failures.length) throw new Error(failures.join("\n"));
    return modes;
  }
  if (pairScenario) {
    // Two 260 × 267 comic pages and their 8px gutter fit in this viewport.
    let previous: DOMRect[] | undefined;
    for (const mode of ["manga", "double-page", "manga"] as const) {
      await act(async () => root.render(<div style={{ width: 292, height: 550 }}>{preview(mode, 0)}</div>));
      const stage = document.querySelector<HTMLElement>(".central-preview-stage")!;
      const problems = new Set<string>();
      const tracks: DOMRect[][] = [[], []];
      const deadline = performance.now() + 3000;
      let settled = false;
      while (performance.now() < deadline) {
        await act(frame);
        const pages = items.map(({ id }) => stage.querySelector<HTMLCanvasElement>(
          `:is(.manga-scroll-page,.double-page-slot)[data-preview-media-id="${id}"] canvas.preview-canvas:not([hidden])`
        ));
        const layer = stage.querySelector(".preview-mode-transition-layer");
        if (layer) {
          const heroes = [...layer.querySelectorAll<HTMLCanvasElement>(".preview-mode-transition-hero")];
          if (!heroes.some(hero => hero.getAnimations().length)) continue;
          if (heroes.length !== 2 || getComputedStyle(layer).opacity !== "1") problems.add("expected two moving pages");
          if (layer.querySelector(".preview-mode-transition-neighbor")) problems.add("unmatched copy of a moving page");
          items.forEach(({ id }, index) => {
            const hero = heroes.find(node => node.dataset.previewMediaId === String(id));
            if (!hero || !hero.checkVisibility(visibility) || getComputedStyle(hero).opacity !== "1") {
              problems.add(`missing opaque moving page #${id}`);
              return;
            }
            if (!tracks[index].length && !containsPage(hero, index === 0 ? 0 : 2)) problems.add(`wrong image #${id}`);
            if (pages[index]?.checkVisibility(visibility)) problems.add(`duplicate page #${id} at destination`);
            tracks[index].push(hero.getBoundingClientRect());
          });
          continue;
        }
        if (pages.some(page => !page?.checkVisibility(visibility)) ||
            stage.getAnimations({ subtree: true }).some(a => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity)) continue;
        const clip = stage.getBoundingClientRect();
        const boxes = pages.map(page => page!.getBoundingClientRect());
        boxes.forEach((box, i) => {
          if (box.width < 80 || box.height < 80 || box.bottom <= clip.top || box.top >= clip.bottom ||
              box.right <= clip.left || box.left >= clip.right || !containsPage(pages[i]!, i === 0 ? 0 : 2)) {
            problems.add(`page #${i + 1} not visible`);
          }
          if (previous && !reducedMotion) checkMovement(previous[i], box, tracks[i], problems);
        });
        if (stage.dataset.modeTransition || stage.querySelector("[data-mode-transition-target]")) problems.add("stale transition flags");
        previous = boxes;
        settled = true;
        break;
      }
      if (!settled) problems.add("pair did not settle");
      if (problems.size) failures.push(`pair → ${mode}: ${[...problems].join(", ")}`);
    }
    if (failures.length) throw new Error(failures.join("\n"));
    return reads;
  }

  if (new URLSearchParams(location.search).has("enter")) {
    const urls = originals.map(blob => URL.createObjectURL(blob));
    try {
      for (const [mode, index] of [["manga", 0], ["double-page", 0], ["double-page", 1]] as const) {
        const id = items[index].id;
        const label = `open ${mode} #${id}`;
        const render = (open: boolean) => root.render(
          <section className={open ? "grid-surface grid-surface-preview" : "grid-surface"}
            style={{ width: 640, height: 420, padding: 0 }}>
            <div className={open ? "library-browser-layout library-browser-layout--preview-covered" : "library-browser-layout"}>
              <div className="virtual-grid" style={{ width: 640, height: 420, margin: 0 }}>
                {items.map((item, i) => (
                  <div key={item.id} className="media-gridcell" data-media-id={item.id}
                    style={{ position: "absolute", left: 156 + i * 256, top: 180, width: 96 }}>
                    <div className="media-tile" data-media-id={item.id}>
                      <div className="media-tile-thumb-shell" style={{ height: 96 }}>
                        <div className="tile-thumb"><img className="tile-thumb-image" src={urls[i]} alt="" /></div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
            {open && <div className="central-preview-overlay">{preview(mode, index)}</div>}
          </section>
        );
        await act(async () => render(false));
        const thumb = document.querySelector<HTMLImageElement>(`.media-tile[data-media-id="${id}"] img`)!;
        await thumb.decode();
        const origin = thumb.closest(".tile-thumb")!.getBoundingClientRect();
        const snapshot = capturePreviewEnterSnapshot(id, width / height, { width, height });
        if (!snapshot && !reducedMotion) throw new Error(`${label}: missing source thumbnail`);
        if (snapshot) startPreviewEnterExpandAnimation(snapshot);
        await act(async () => render(true));

        const problems = new Set<string>();
        const movement: DOMRect[] = [];
        const page = `:is(.manga-scroll-page,.double-page-slot)[data-preview-media-id="${id}"]`;
        const deadline = performance.now() + 3000;
        while (performance.now() < deadline) {
          await act(frame);
          const ghost = document.querySelector<HTMLElement>(`.preview-enter-ghost[data-preview-enter-media-id="${id}"]`);
          const canvas = document.querySelector<HTMLCanvasElement>(`${page} canvas.preview-canvas:not([hidden])`);
          if (ghost) {
            const box = ghost.getBoundingClientRect();
            movement.push(box);
            if (mode === "double-page" && ghost.getAnimations().length &&
                !document.querySelector(`.preview-enter-ghost[data-preview-enter-media-id="${items[1 - index].id}"]`)) {
              problems.add("facing page did not expand from its thumbnail");
            }
            if (thumb.checkVisibility(visibility)) problems.add("source thumbnail still visible");
            const viewport = document.querySelector(".manga-scroll-viewport, .double-page-viewport");
            if (ghost.parentElement?.classList.contains("preview-enter-layer") && viewport) {
              const clip = ghost.parentElement.getBoundingClientRect();
              const live = viewport.getBoundingClientRect();
              if (bounds.some(key => Math.abs(clip[key] - live[key]) > 1)) problems.add("wrong viewport clipping");
            }
            if (!canvas) continue;
            const target = canvas.getBoundingClientRect();
            if (bounds.some(key => Math.abs(box[key] - target[key]) > 2)) {
              if (canvas.checkVisibility(visibility)) problems.add("destination visible before arrival");
              if (getComputedStyle(ghost).opacity !== "1") problems.add("moving page faded before arrival");
            }
            continue;
          }
          if (!canvas?.checkVisibility(visibility) || !containsPage(canvas, index === 0 ? 0 : 2)) continue;
          const target = canvas.getBoundingClientRect();
          if (mode === "manga" && target.height <= 420) problems.add("expected a page taller than the viewport");
          if (!reducedMotion) {
            checkMovement(origin, target, movement, problems);
            if (!movement.some(box => bounds.every(key => Math.abs(box[key] - target[key]) <= 2))) {
              problems.add("missed the full page bounds");
            }
          }
          if (document.querySelector(".preview-enter-ghost, [data-preview-launching], [data-preview-entering], [data-preview-enter-target]")) {
            problems.add("entry layers or flags remained after landing");
          }
          if (problems.size) failures.push(`${label}: ${[...problems].join(", ")}`);
          break;
        }
        if (performance.now() >= deadline) throw new Error(`${label}: did not settle`);
      }
    } finally {
      urls.forEach(url => URL.revokeObjectURL(url));
    }
    if (failures.length) throw new Error(failures.join("\n"));
    return reads;
  }
  const renderMode = async (readingMode: Mode, index: number) => {
    transitions.length = 0;
    await act(async () => root.render(
      <>
        {exitScenario && grid("a", true)}
        <div className={exitScenario ? "central-preview-overlay" : undefined} style={{ width: 640, height: 420 }}>
          {preview(readingMode, index)}
        </div>
      </>
    ));
  };
  const show = async (readingMode: Mode, index: number) => {
    const item = items[index];
    const label = `${previousMode ?? "open"} → ${readingMode} #${item.id}`;
    await renderMode(readingMode, index);
    const selector = {
      single: ".central-preview-transform",
      manga: `.manga-scroll-page[data-preview-media-id="${item.id}"] .manga-scroll-scale-layer`,
      "double-page": `.double-page-slot[data-preview-media-id="${item.id}"] .double-page-scale-layer`
    }[readingMode];
    const movement: DOMRect[] = [];
    const problems = new Set<string>();
    const start = performance.now();
    while (performance.now() - start < 3000) {
      await act(frame);
      const canvas = document.querySelector<HTMLCanvasElement>(`${selector} canvas.preview-canvas:not([hidden])`);
      const stage = document.querySelector<HTMLElement>(".central-preview-stage")!;
      const overlay = stage.querySelector(".preview-mode-transition-layer");
      if (overlay) {
        sampleTransition(overlay, canvas, movement, problems);
        continue;
      }
      if (!canvas) continue;
      const owner = stage.closest(".central-preview-overlay") ?? stage;
      if (owner.getAnimations({ subtree: true }).some(a => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity)) continue;
      const layer = document.querySelector<HTMLElement>(selector)!;
      const ready = readingMode === "single" ? layer.dataset.previewFrameReady : layer.dataset.mediaReady;
      const opacity = getComputedStyle(layer).opacity;
      const rect = canvas.getBoundingClientRect();
      const clip = stage.getBoundingClientRect();
      const ctx = canvas.getContext("2d")!;
      const sample = (x: number) => ctx.getImageData(Math.floor(x * canvas.width / width), 1, 1, 1).data[index * 2];
      const contrast = sample(8) - sample(24);
      if (contrast < 160 && performance.now() - start < 2000) continue;
      if ((readingMode !== "double-page" && ready !== "true") || opacity !== "1" ||
          stage.dataset.modeTransition || stage.querySelector("[data-mode-transition-target]") || !canvas.checkVisibility(visibility) ||
          rect.right <= clip.left || rect.left >= clip.right || rect.bottom <= clip.top || rect.top >= clip.bottom ||
          contrast < 160 || layer.parentElement?.querySelector(".manga-scroll-page-underlay")) {
        failures.push(`${label}: ready=${ready} opacity=${opacity} backing=${canvas.width}x${canvas.height} contrast=${contrast}`);
      }
      if (previousMode && !reducedMotion) {
        if (previousMode !== readingMode && previousRect) {
          const flip = transitions.find(effect => effect.target?.classList.contains("preview-mode-transition-hero"));
          if (!flip?.getTiming().easing?.startsWith("cubic-bezier")) failures.push(`${label}: missing eased mode transition`);
          if (flip?.getKeyframes().some(key => Number(key.opacity ?? 1) !== 1)) problems.add("opacity keyframes fade the moving page");
          checkMovement(previousRect, rect, movement, problems);
          if (problems.size) failures.push(`${label}: ${[...problems].join(", ")}`);
        } else {
          const fade = transitions.find(effect => effect.target?.classList.contains("central-preview-outgoing-frame"));
          const keys = fade?.getKeyframes() ?? [];
          if (fade?.getTiming().duration !== 115 || keys[0]?.opacity !== "1" || keys.at(-1)?.opacity !== "0" ||
              transitions.some(effect => effect.getKeyframes().some(key => key.transform))) {
            failures.push(`${label}: expected a stationary 115 ms fade`);
          }
        }
      }
      previousMode = readingMode;
      previousRect = rect;
      return rect;
    }
    throw new Error(`${readingMode} #${item.id}: frame did not settle`);
  };

  if (exitScenario) {
    for (const mode of ["single", "manga", "double-page"] as const) {
      for (const route of ["same", "switch", "cancel"] as const) {
        if (route === "cancel" && mode !== "double-page") continue;
        previousMode = undefined;
        await show(mode, 0);
        await verifyExit(mode, route, failures);
      }
    }
    if (failures.length) throw new Error(failures.join("\n"));
    return reads;
  }
  const initial = await show("single", 0);
  await show("manga", 0);
  await show("single", 0);
  await show("double-page", 0);
  await show("manga", 0);
  await show("double-page", 0);
  await show("single", 0);
  await show("single", 1);
  await show("single", 0);
  if (!reducedMotion) {
    for (const mode of ["manga", "double-page"] as const) {
      await renderMode(mode, 0);
      await act(frame);
      if (document.querySelectorAll(".preview-mode-transition-hero").length !== 1) {
        failures.push(`interrupted ${mode}: expected one moving page`);
      }
    }
    previousMode = undefined;
    const final = await show("single", 0);
    if (bounds.some(key => Math.abs(final[key] - initial[key]) > 1)) {
      failures.push("interrupted switch did not restore the fitted single-page bounds");
    }
  }
  if (failures.length) throw new Error(failures.join("\n"));
  return reads;
}

const originalFetch = window.fetch;
const originalAnimate = Element.prototype.animate;
verify().then(
  result => Reflect.set(window, "__overlayLifecycleResult", videoScenario ? { ok: true, modes: result } : { ok: true, reads: result }),
  error => Reflect.set(window, "__overlayLifecycleResult", { ok: false, error: error.stack ?? String(error) })
).finally(async () => {
  await act(async () => root.unmount());
  window.fetch = originalFetch;
  Element.prototype.animate = originalAnimate;
});
