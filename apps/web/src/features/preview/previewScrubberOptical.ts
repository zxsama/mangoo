// High-performance WebGL frosted-glass gravitational lens + zero-GC 2D flowing
// chromatic contour renderer for Mangoo's floating PreviewScrubberBar.

export interface ScrubberOpticalPalette {
  bgRgb: [number, number, number];
  coreRgb: [number, number, number];
  primaryRgb: [number, number, number];
  secondaryRgb: [number, number, number];
  coolRimRgb: [number, number, number];
  cyanBandRgb: [number, number, number];
  warmGoldRgb: [number, number, number];
  warmCoralRgb: [number, number, number];
  deepRgb: [number, number, number];
  voidInner: [number, number, number];
  voidEdge: [number, number, number];
  /** Pre-baked 256-entry RGB spectrum table (base + inner-biased) for zero-allocation gradient stops. */
  spectrumBaseLut: Uint8Array;
  spectrumInnerLut: Uint8Array;
}

export interface ScrubberClickWave {
  age: number;
  duration: number;
  strength: number;
}

export interface ScrubberOpticalState {
  targetFraction: number;
  thumbFraction: number;
  prevThumbFraction: number;
  velStage1: number;
  velStage2: number;
  hovered: boolean;
  keyboardFocused: boolean;
  dragging: boolean;
  pointerClientX: number;
  pointerClientY: number;
  pointerInStage: boolean;
  mouseProximity: number;
  probeFraction: number;
  probeFractionSmooth: number;
  probeActive: boolean;
  probePresence: number;
  hoverEnergy: number;
  dragEnergy: number;
  pressGlow: number;
  depthLag: Float64Array;
  inwardPhase: number;
  waveClock: number;
  travelPhase: number;
  clickWaves: ScrubberClickWave[];
  pin: {
    hovered: boolean;
    focused: boolean;
    pinned: boolean;
    hoverEnergy: number;
    pinnedEnergy: number;
    pressGlow: number;
    clickWaves: ScrubberClickWave[];
  };
  bubbleVis: number;
  dragBadgeVis: number;
  thumbBoxW: number;
  thumbBoxH: number;
  thumbTargetW: number;
  thumbTargetH: number;
  thumbHaloDrawn: boolean;
  dragHaloDrawn: boolean;
  thumbWaves: ScrubberClickWave[];
  pillWaves: ScrubberClickWave[];
}

export interface ScrubberOpticalConfig {
  frostStrength: number;
  distortStrength: number;
  distortRange: number;
  prismStrength: number;
  waveAmp: number;
  waveSpeed: number;
  density: number;
  glowScale: number;
}

export const SCRUBBER_OPTICAL_DEFAULTS: Readonly<ScrubberOpticalConfig> = {
  frostStrength: 1.0,
  distortStrength: 1.8,
  distortRange: 1.25,
  prismStrength: 1.0,
  waveAmp: 1.8,
  waveSpeed: 1,
  density: 16,
  glowScale: 1.0
};

export const THUMB_CANVAS_LOGICAL_W = 236;
export const THUMB_CANVAS_LOGICAL_H = 188;
export const PILL_HALO_PAD_PX = 24;
export const TRACK_CANVAS_X_PAD_PX = 24;
export const TRACK_CANVAS_TOP_PAD_PX = 64;
export const TRACK_CANVAS_BOTTOM_PAD_PX = 46;

const DEPTH_NODES = 6;
const DEPTH_TAUS = [0.0, 0.012, 0.019, 0.027, 0.036, 0.046];
const LUT_SIZE = 256;
const LUT_MASK = LUT_SIZE - 1;
const BACKDROP_MARGIN_PX = 24;

// ============================================================
// Math & Color Helpers
// ============================================================
function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 === edge0) return x < edge0 ? 0 : 1;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function expDamp(current: number, target: number, tau: number, dt: number): number {
  if (tau <= 0.0001) return target;
  return current + (target - current) * (1 - Math.exp(-dt / tau));
}

function softCap(v: number, limit: number): number {
  const knee = limit * 0.86;
  if (v <= knee) return v;
  const room = Math.max(1, limit - knee);
  return knee + room * Math.tanh((v - knee) / room);
}

function hash1(n: number): number {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return x - Math.floor(x);
}

function linearChannel(byte: number): number {
  const s = byte / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function relativeLuminance(rgb: readonly [number, number, number]): number {
  return (
    0.2126 * linearChannel(rgb[0]) +
    0.7152 * linearChannel(rgb[1]) +
    0.0722 * linearChannel(rgb[2])
  );
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "").trim();
  const full =
    clean.length === 3
      ? clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2]
      : clean.slice(0, 6);
  const v = Number.parseInt(full, 16);
  if (Number.isNaN(v)) return [151, 219, 226];
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

export function parseCssColorToHex(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(trimmed)) {
    return trimmed;
  }
  const rgbMatch = trimmed.match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  if (rgbMatch) {
    const r = clamp(Math.round(Number(rgbMatch[1])), 0, 255);
    const g = clamp(Math.round(Number(rgbMatch[2])), 0, 255);
    const b = clamp(Math.round(Number(rgbMatch[3])), 0, 255);
    return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
  }
  return fallback;
}

function rgbToHsl(r: number, g: number, b: number): { h: number; s: number; l: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) * 0.5;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (max === rn) h = ((gn - bn) / d) % 6;
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return { h: (h * 60 + 360) % 360, s, l };
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hue = ((h % 360) + 360) % 360;
  const sat = clamp(s, 0, 1);
  const light = clamp(l, 0, 1);
  const c = (1 - Math.abs(2 * light - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = light - c * 0.5;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) { r = c; g = x; }
  else if (hue < 120) { r = x; g = c; }
  else if (hue < 180) { g = c; b = x; }
  else if (hue < 240) { g = x; b = c; }
  else if (hue < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return [
    Math.round((r + m) * 255),
    Math.round((g + m) * 255),
    Math.round((b + m) * 255)
  ];
}

function mixRgb(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number
): [number, number, number] {
  const u = clamp(t, 0, 1);
  return [
    Math.round(a[0] + (b[0] - a[0]) * u),
    Math.round(a[1] + (b[1] - a[1]) * u),
    Math.round(a[2] + (b[2] - a[2]) * u)
  ];
}

function rgbaStr(r: number, g: number, b: number, alpha: number): string {
  return `rgba(${r},${g},${b},${clamp(alpha, 0, 1).toFixed(3)})`;
}

export function deriveScrubberOpticalPalette(
  accentHex: string,
  bgHex = "#080c10",
  prismStrength: number = SCRUBBER_OPTICAL_DEFAULTS.prismStrength
): ScrubberOpticalPalette {
  const accentRaw = hexToRgb(accentHex);
  const bgRgb = hexToRgb(bgHex);
  const hsl = rgbToHsl(accentRaw[0], accentRaw[1], accentRaw[2]);
  const baseH = hsl.s < 0.08 ? 192 : hsl.h;

  const prismBlue = hslToRgb((baseH + 34) % 360, 0.94, 0.68);
  const prismCyan = hslToRgb((baseH + 4) % 360, 0.92, 0.78);
  const prismGold = hslToRgb((baseH + 178) % 360, 0.96, 0.76);
  const prismCoral = hslToRgb((baseH + 150) % 360, 0.92, 0.64);

  const lum = relativeLuminance(accentRaw);
  const lift = lum < 0.34 ? (0.34 - lum) / (1 - lum) : 0;
  const primaryRgb: [number, number, number] =
    lift === 0
      ? [accentRaw[0], accentRaw[1], accentRaw[2]]
      : [
          Math.round(255 * (1.055 * Math.pow(linearChannel(accentRaw[0]) * (1 - lift) + lift, 1 / 2.4) - 0.055)),
          Math.round(255 * (1.055 * Math.pow(linearChannel(accentRaw[1]) * (1 - lift) + lift, 1 / 2.4) - 0.055)),
          Math.round(255 * (1.055 * Math.pow(linearChannel(accentRaw[2]) * (1 - lift) + lift, 1 / 2.4) - 0.055))
        ];

  const coreRgb = mixRgb(primaryRgb, [255, 255, 255], 0.88);
  const secondaryRgb = hslToRgb(
    (baseH + 24) % 360,
    clamp(hsl.s * 0.94, 0.42, 0.88),
    clamp(hsl.l * 0.82, 0.50, 0.68)
  );
  const coolRimRgb = mixRgb(secondaryRgb, prismBlue, prismStrength);
  const cyanBandRgb = mixRgb(primaryRgb, prismCyan, prismStrength * 0.82);
  const warmGoldRgb = mixRgb(primaryRgb, prismGold, prismStrength);
  const warmCoralRgb = mixRgb(secondaryRgb, prismCoral, prismStrength);
  const deepRgb = mixRgb(bgRgb, secondaryRgb, 0.40);
  const voidInner = mixRgb(bgRgb, [8, 12, 19], 0.78);
  const voidEdge = mixRgb(bgRgb, coolRimRgb, 0.08);

  const spectrumBaseLut = new Uint8Array(LUT_SIZE * 3);
  const spectrumInnerLut = new Uint8Array(LUT_SIZE * 3);
  const innerRimMix = clamp(0.42 * prismStrength, 0, 0.45);

  for (let i = 0; i < LUT_SIZE; i++) {
    const w = i / LUT_SIZE;
    let col: [number, number, number];
    if (w < 0.22) {
      col = mixRgb(coolRimRgb, cyanBandRgb, w / 0.22);
    } else if (w < 0.46) {
      col = mixRgb(cyanBandRgb, coreRgb, (w - 0.22) / 0.24);
    } else if (w < 0.68) {
      col = mixRgb(coreRgb, warmGoldRgb, (w - 0.46) / 0.22);
    } else if (w < 0.86) {
      col = mixRgb(warmGoldRgb, warmCoralRgb, (w - 0.68) / 0.18);
    } else {
      col = mixRgb(warmCoralRgb, coolRimRgb, (w - 0.86) / 0.14);
    }
    const o = i * 3;
    spectrumBaseLut[o] = col[0];
    spectrumBaseLut[o + 1] = col[1];
    spectrumBaseLut[o + 2] = col[2];

    const inner = mixRgb(col, coolRimRgb, innerRimMix);
    spectrumInnerLut[o] = inner[0];
    spectrumInnerLut[o + 1] = inner[1];
    spectrumInnerLut[o + 2] = inner[2];
  }

  return {
    bgRgb,
    coreRgb,
    primaryRgb,
    secondaryRgb,
    coolRimRgb,
    cyanBandRgb,
    warmGoldRgb,
    warmCoralRgb,
    deepRgb,
    voidInner,
    voidEdge,
    spectrumBaseLut,
    spectrumInnerLut
  };
}

// Writes sampled RGB into a 3-element scratch tuple (zero allocations)
function sampleSpectrumInto(
  p: ScrubberOpticalPalette,
  phase: number,
  innerBias: number,
  out: [number, number, number]
): void {
  const idx = ((Math.floor(((phase % 1) + 1) * LUT_SIZE)) & LUT_MASK) * 3;
  const br = p.spectrumBaseLut[idx];
  const bg = p.spectrumBaseLut[idx + 1];
  const bb = p.spectrumBaseLut[idx + 2];
  if (innerBias <= 0.01) {
    out[0] = br;
    out[1] = bg;
    out[2] = bb;
    return;
  }
  const b = innerBias > 1 ? 1 : innerBias;
  out[0] = Math.round(br + (p.spectrumInnerLut[idx] - br) * b);
  out[1] = Math.round(bg + (p.spectrumInnerLut[idx + 1] - bg) * b);
  out[2] = Math.round(bb + (p.spectrumInnerLut[idx + 2] - bb) * b);
}

// ============================================================
// Deterministic Slot Blueprints
// ============================================================
interface ContourSlot {
  id: number;
  seed: number;
  freq: number;
  speed: number;
  leftBias: number;
  rightBias: number;
  highlightBias: number;
  colorOffset: number;
  colorSpeed: number;
  streamPhase: number;
  streamSpeed: number;
}

const MAX_SLOTS = 20;
function buildSlotPool(offset: number): ContourSlot[] {
  const list: ContourSlot[] = [];
  for (let i = 0; i < MAX_SLOTS; i++) {
    const r1 = hash1(i * 3.91 + offset);
    const r2 = hash1(i * 7.53 + offset + 17.4);
    const r3 = hash1(i * 11.27 + offset + 39.2);
    const r4 = hash1(i * 5.83 + offset + 64.8);
    list.push({
      id: i,
      seed: r1 * Math.PI * 2,
      freq: 0.86 + r2 * 0.54,
      speed: 0.72 + r3 * 0.46,
      leftBias: 0.68 + r2 * 0.58,
      rightBias: 0.68 + r3 * 0.58,
      highlightBias: r4 > 0.64 ? 1.18 : 0.86,
      colorOffset: r1 * 0.85 + (i % 5) * 0.14,
      colorSpeed: 0.055 + r3 * 0.055,
      streamPhase: r4 * Math.PI * 2,
      streamSpeed: 0.28 + r2 * 0.42
    });
  }
  return list;
}

const ARCH_SLOTS = buildSlotPool(2.3);
const UNDER_SLOTS = buildSlotPool(71.9);
const PIN_SLOTS = buildSlotPool(143.7);
const THUMB_SLOTS = buildSlotPool(211.3);
const PILL_SLOTS = buildSlotPool(289.1);

const EQUATOR_STRANDS = [
  { dy: -2.3, insetL: 16, insetR: 18, width: 0.78, alpha: 0.44, colorOff: 0.08, speed: 0.48, tilt: -0.052, phase: 0.6 },
  { dy: -1.0, insetL: 9, insetR: 10, width: 0.90, alpha: 0.60, colorOff: 0.34, speed: 0.56, tilt: -0.042, phase: 1.9 },
  { dy: 0.2, insetL: 4, insetR: 4, width: 1.08, alpha: 0.78, colorOff: 0.52, speed: 0.62, tilt: -0.032, phase: 3.1 },
  { dy: 1.4, insetL: 10, insetR: 12, width: 0.88, alpha: 0.62, colorOff: 0.68, speed: 0.52, tilt: -0.046, phase: 4.4 },
  { dy: 2.7, insetL: 20, insetR: 18, width: 0.78, alpha: 0.46, colorOff: 0.82, speed: 0.44, tilt: -0.058, phase: 5.3 },
  { dy: 4.0, insetL: 32, insetR: 28, width: 0.72, alpha: 0.30, colorOff: 0.18, speed: 0.38, tilt: -0.068, phase: 2.7 },
  { dy: 5.2, insetL: 44, insetR: 40, width: 0.66, alpha: 0.18, colorOff: 0.58, speed: 0.32, tilt: -0.075, phase: 1.2 }
] as const;

// 3 calibrated nonlinear glow tiers (single path trace, multi-stroke)
const OUTLINE_GLOW_TIERS = [
  { extra: 5.8, alpha: 0.020, minGlow: 0.18 },
  { extra: 2.7, alpha: 0.066, minGlow: 0.04 },
  { extra: 1.05, alpha: 0.205, minGlow: 0.012 }
] as const;

export function createScrubberOpticalState(initialFraction: number, pinned: boolean): ScrubberOpticalState {
  const f = clamp(initialFraction, 0, 1);
  const depthLag = new Float64Array(DEPTH_NODES);
  depthLag.fill(f);
  return {
    targetFraction: f,
    thumbFraction: f,
    prevThumbFraction: f,
    velStage1: 0,
    velStage2: 0,
    hovered: false,
    keyboardFocused: false,
    dragging: false,
    pointerClientX: 0,
    pointerClientY: 0,
    pointerInStage: false,
    mouseProximity: 0,
    probeFraction: f,
    probeFractionSmooth: f,
    probeActive: false,
    probePresence: 0,
    hoverEnergy: 0,
    dragEnergy: 0,
    pressGlow: 0,
    depthLag,
    inwardPhase: 0,
    waveClock: 0,
    travelPhase: 0,
    clickWaves: [],
    pin: {
      hovered: false,
      focused: false,
      pinned,
      hoverEnergy: 0,
      pinnedEnergy: pinned ? 1 : 0,
      pressGlow: 0,
      clickWaves: []
    },
    bubbleVis: 0,
    dragBadgeVis: 0,
    thumbBoxW: 156,
    thumbBoxH: 94,
    thumbTargetW: 156,
    thumbTargetH: 94,
    thumbHaloDrawn: false,
    dragHaloDrawn: false,
    thumbWaves: [],
    pillWaves: []
  };
}

export function emitOpticalWave(list: ScrubberClickWave[], duration: number, strength: number, maxCount = 4): void {
  list.push({ age: 0, duration, strength });
  if (list.length > maxCount) {
    list.splice(0, list.length - maxCount);
  }
}

// ============================================================
// Live Preview Stage Region Backdrop Capturer
// Captures ONLY the lens region (+24px bleed) from visible preview media surfaces
// so gravitational lensing & chromatic dispersion refract real images & videos.
// ============================================================
function computeEffectiveSurfaceOpacity(
  source: HTMLElement,
  stageContainer: HTMLElement
): number {
  let opacity = 1;
  let current: HTMLElement | null = source;
  while (current && current !== stageContainer) {
    if (
      current.classList.contains("preview-lane-standby") ||
      current.classList.contains("preview-video-standby") ||
      current.classList.contains("preview-image-pending")
    ) {
      return 0;
    }
    const style = window.getComputedStyle(current);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse"
    ) {
      return 0;
    }
    const nodeOpacity = Number.parseFloat(style.opacity || "1");
    if (!Number.isFinite(nodeOpacity) || nodeOpacity <= 0.015) {
      return 0;
    }
    opacity *= clamp(nodeOpacity, 0, 1);
    if (opacity <= 0.015) {
      return 0;
    }
    current = current.parentElement;
  }
  return opacity;
}

function resolvePaintedSurfaceRect(
  source: HTMLCanvasElement | HTMLImageElement | HTMLVideoElement,
  rect: DOMRect
): { left: number; top: number; width: number; height: number } {
  const objectFit = window.getComputedStyle(source).objectFit;
  if (objectFit !== "contain") {
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }
  const naturalW =
    source instanceof HTMLImageElement
      ? source.naturalWidth
      : source instanceof HTMLVideoElement
        ? source.videoWidth
        : source.width;
  const naturalH =
    source instanceof HTMLImageElement
      ? source.naturalHeight
      : source instanceof HTMLVideoElement
        ? source.videoHeight
        : source.height;
  if (naturalW <= 0 || naturalH <= 0 || rect.width <= 0 || rect.height <= 0) {
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }
  const srcRatio = naturalW / naturalH;
  const boxRatio = rect.width / rect.height;
  if (Math.abs(srcRatio - boxRatio) < 0.002) {
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }
  if (srcRatio > boxRatio) {
    const paintedH = rect.width / srcRatio;
    return {
      left: rect.left,
      top: rect.top + (rect.height - paintedH) * 0.5,
      width: rect.width,
      height: paintedH
    };
  }
  const paintedW = rect.height * srcRatio;
  return {
    left: rect.left + (rect.width - paintedW) * 0.5,
    top: rect.top,
    width: paintedW,
    height: rect.height
  };
}

export function captureStageBackdropRegion(
  stageContainer: HTMLElement,
  lensRect: DOMRect,
  backdropCanvas: HTMLCanvasElement,
  backdropCtx: CanvasRenderingContext2D,
  bgHex: string
): { uvOffsetX: number; uvOffsetY: number; uvScaleX: number; uvScaleY: number; captured: boolean } {
  const capW = Math.max(64, Math.round(lensRect.width + BACKDROP_MARGIN_PX * 2));
  const capH = Math.max(64, Math.round(lensRect.height + BACKDROP_MARGIN_PX * 2));
  if (backdropCanvas.width !== capW || backdropCanvas.height !== capH) {
    backdropCanvas.width = capW;
    backdropCanvas.height = capH;
  }

  const originX = lensRect.left - BACKDROP_MARGIN_PX;
  const originY = lensRect.top - BACKDROP_MARGIN_PX;
  const capRight = originX + capW;
  const capBottom = originY + capH;

  backdropCtx.setTransform(1, 0, 0, 1, 0, 0);
  backdropCtx.clearRect(0, 0, capW, capH);

  // Draw active preview media first, then any fading outgoing frame on top with its live opacity
  // so empty OS-acrylic background pixels stay alpha=0 (never painted black) and crossfades refract smoothly.
  const baseSources = stageContainer.querySelectorAll<HTMLCanvasElement | HTMLImageElement | HTMLVideoElement>(
    "canvas.preview-canvas, img.preview-image:not(.preview-image-pending), video.preview-video:not(.preview-video-standby):not(.preview-video-decoder)"
  );
  const outgoingSources = stageContainer.querySelectorAll<HTMLCanvasElement>(
    "canvas.central-preview-outgoing-frame"
  );
  const modeTransitionSources = stageContainer.querySelectorAll<HTMLCanvasElement>(
    ".preview-mode-transition-layer > canvas"
  );

  let drewAny = false;
  const drawSurface = (
    source: HTMLCanvasElement | HTMLImageElement | HTMLVideoElement,
    isOutgoing: boolean
  ) => {
    const rect = source.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;
    if (rect.right <= originX || rect.left >= capRight || rect.bottom <= originY || rect.top >= capBottom) {
      return;
    }
    if (source instanceof HTMLCanvasElement && (source.width <= 0 || source.height <= 0)) return;
    if (source instanceof HTMLVideoElement && (source.videoWidth <= 0 || source.videoHeight <= 0 || source.readyState < 2)) {
      return;
    }
    if (
      source instanceof HTMLImageElement &&
      (!source.complete || source.naturalWidth <= 0 || source.naturalHeight <= 0)
    ) {
      return;
    }

    const liveOpacity = computeEffectiveSurfaceOpacity(source, stageContainer);
    if (liveOpacity <= 0.015) return;

    const clipHost = isOutgoing
      ? source.closest<HTMLElement>(".central-preview-viewport")
      : source.closest<HTMLElement>(
          ".central-preview-viewport, .manga-scroll-viewport, .double-page-stage"
        );
    const clipRect = clipHost ? clipHost.getBoundingClientRect() : null;
    if (
      clipRect &&
      (clipRect.width <= 0 ||
        clipRect.height <= 0 ||
        clipRect.right <= originX ||
        clipRect.left >= capRight ||
        clipRect.bottom <= originY ||
        clipRect.top >= capBottom)
    ) {
      return;
    }

    const transformHost = isOutgoing ? null : source.closest<HTMLElement>(".central-preview-transform");

    try {
      const hasOrient =
        transformHost !== null &&
        (transformHost.dataset.imageRotation !== undefined ||
          transformHost.dataset.imageFlipH === "true" ||
          transformHost.dataset.imageFlipV === "true");

      backdropCtx.save();
      if (clipRect) {
        backdropCtx.beginPath();
        backdropCtx.rect(
          clipRect.left - originX,
          clipRect.top - originY,
          clipRect.width,
          clipRect.height
        );
        backdropCtx.clip();
      }
      backdropCtx.globalAlpha = clamp(liveOpacity, 0, 1);

      if (hasOrient && transformHost && typeof DOMMatrix !== "undefined") {
        const cssTransform = window.getComputedStyle(transformHost).transform;
        if (cssTransform && cssTransform !== "none") {
          const m = new DOMMatrix(cssTransform);
          const uw = source.offsetWidth || rect.width;
          const uh = source.offsetHeight || rect.height;
          if (uw > 0 && uh > 0) {
            const cx = rect.left + rect.width * 0.5 - originX;
            const cy = rect.top + rect.height * 0.5 - originY;
            backdropCtx.translate(cx, cy);
            backdropCtx.transform(m.a, m.b, m.c, m.d, 0, 0);
            backdropCtx.drawImage(source, -uw * 0.5, -uh * 0.5, uw, uh);
            backdropCtx.restore();
            drewAny = true;
            return;
          }
        }
      }

      const paintedRect = resolvePaintedSurfaceRect(source, rect);
      backdropCtx.drawImage(
        source,
        paintedRect.left - originX,
        paintedRect.top - originY,
        paintedRect.width,
        paintedRect.height
      );
      backdropCtx.restore();
      drewAny = true;
    } catch {
      backdropCtx.restore();
    }
  };

  void bgHex;
  const drawBaseSourcesInZOrder = () => {
    const elevated: Array<HTMLCanvasElement | HTMLImageElement | HTMLVideoElement> = [];
    for (let i = 0; i < baseSources.length; i++) {
      const source = baseSources[i];
      if (
        source.closest(
          ".double-page-layer--enter-jump, .double-page-layer--exit-fade, .double-page-layer--exit-fade-fast, .double-page-layer--outgoing-wait"
        )
      ) {
        elevated.push(source);
      } else {
        drawSurface(source, false);
      }
    }
    for (let i = 0; i < elevated.length; i++) {
      drawSurface(elevated[i], false);
    }
  };
  const outgoingUnder =
    outgoingSources.length > 0 && outgoingSources[0].dataset.transitionLayer === "under";
  if (outgoingUnder) {
    for (let i = 0; i < outgoingSources.length; i++) {
      drawSurface(outgoingSources[i], true);
    }
    drawBaseSourcesInZOrder();
  } else {
    drawBaseSourcesInZOrder();
    for (let i = 0; i < outgoingSources.length; i++) {
      drawSurface(outgoingSources[i], true);
    }
  }
  for (let i = 0; i < modeTransitionSources.length; i++) {
    drawSurface(modeTransitionSources[i], true);
  }

  return {
    uvOffsetX: BACKDROP_MARGIN_PX / capW,
    uvOffsetY: BACKDROP_MARGIN_PX / capH,
    uvScaleX: lensRect.width / capW,
    uvScaleY: lensRect.height / capH,
    captured: drewAny
  };
}

// ============================================================
// Optimized WebGL Real-Time Frosted-Glass + Gravitational Lensing + 5-Band Dispersion
// Uses rotated 5-band kernels (27 taps vs 65, collapsing to 7 taps on low-dispersion skirt)
// and bottom-band GL scissor culling whenever floating HUD panels are hidden.
// ============================================================
const VERT_SRC = `
  attribute vec2 a_pos;
  varying vec2 v_uv;
  void main() {
    v_uv = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5);
    gl_Position = vec4(a_pos, 0.0, 1.0);
  }
`;

const FRAG_SRC = `
  precision highp float;
  varying vec2 v_uv;

  uniform sampler2D u_scene;
  uniform vec2 u_canvasSize;
  uniform vec2 u_uvOffset;
  uniform vec2 u_uvScale;

  uniform float u_x0;
  uniform float u_x1;
  uniform float u_trackY;
  uniform float u_thumbX;
  uniform float u_orbCy;
  uniform float u_horizonR;
  uniform float u_probeX;
  uniform float u_probeActive;
  uniform float u_probeOrbBlend;
  uniform float u_vNorm;
  uniform float u_time;

  uniform float u_frost;
  uniform float u_distort;
  uniform float u_distortRange;
  uniform float u_prism;
  uniform float u_waveAmp;
  uniform float u_active;
  uniform vec3 u_voidColor;
  uniform vec3 u_accentColor;
  uniform vec4 u_waves[3];

  uniform vec2 u_pinCenter;
  uniform float u_pinR;
  uniform float u_pinActive;
  uniform float u_pinPinned;
  uniform vec4 u_pinWave;

  uniform vec4 u_thumbRect;
  uniform float u_thumbVis;
  uniform vec4 u_pillRect;
  uniform float u_pillVis;

  vec2 uvClamp(vec2 uv) {
    return clamp(uv, vec2(0.002), vec2(0.998));
  }

  // 7-tap hexagonal frosted kernel returning premultiplied RGBA
  vec4 sampleFrosted7(vec2 basePx, vec2 warpPx, float blurPx) {
    vec2 p = basePx + warpPx;
    vec2 uvC = uvClamp(u_uvOffset + (p / u_canvasSize) * u_uvScale);
    if (blurPx < 0.30) {
      return texture2D(u_scene, uvC);
    }
    vec2 stepUv = blurPx * (u_uvScale / u_canvasSize);
    vec4 acc = texture2D(u_scene, uvC) * 0.20;
    acc += texture2D(u_scene, uvClamp(uvC + vec2( 0.42,  0.06) * stepUv)) * 0.15;
    acc += texture2D(u_scene, uvClamp(uvC + vec2(-0.24,  0.40) * stepUv)) * 0.15;
    acc += texture2D(u_scene, uvClamp(uvC + vec2(-0.20, -0.44) * stepUv)) * 0.14;
    acc += texture2D(u_scene, uvClamp(uvC + vec2( 0.72, -0.46) * stepUv)) * 0.12;
    acc += texture2D(u_scene, uvClamp(uvC + vec2(-0.76,  0.34) * stepUv)) * 0.12;
    acc += texture2D(u_scene, uvClamp(uvC + vec2( 0.16,  0.84) * stepUv)) * 0.12;
    return acc;
  }

  // 5-tap rotated frosted kernel returning premultiplied RGBA
  vec4 sampleFrosted5Rot(vec2 basePx, vec2 warpPx, float blurPx, vec2 rotCS) {
    vec2 p = basePx + warpPx;
    vec2 uvC = uvClamp(u_uvOffset + (p / u_canvasSize) * u_uvScale);
    if (blurPx < 0.30) {
      return texture2D(u_scene, uvC);
    }
    vec2 stepUv = blurPx * (u_uvScale / u_canvasSize);
    mat2 rot = mat2(rotCS.x, -rotCS.y, rotCS.y, rotCS.x);
    vec4 acc = texture2D(u_scene, uvC) * 0.28;
    acc += texture2D(u_scene, uvClamp(uvC + (rot * vec2( 0.38,  0.12)) * stepUv)) * 0.21;
    acc += texture2D(u_scene, uvClamp(uvC + (rot * vec2(-0.14,  0.50)) * stepUv)) * 0.19;
    acc += texture2D(u_scene, uvClamp(uvC + (rot * vec2(-0.68, -0.20)) * stepUv)) * 0.17;
    acc += texture2D(u_scene, uvClamp(uvC + (rot * vec2( 0.26, -0.78)) * stepUv)) * 0.15;
    return acc;
  }

  float sq(float x) {
    return x * x;
  }

  float softSat(float x, float lim) {
    return lim * x / sqrt(lim * lim + x * x);
  }

  float frostGrain(vec2 p) {
    return fract(sin(dot(floor(p), vec2(127.1, 311.7))) * 43758.5453123) - 0.5;
  }

  float sdRoundBox(vec2 p, vec2 b, float r) {
    vec2 q = abs(p) - b + vec2(r);
    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
  }

  vec2 sdRoundBoxGrad(vec2 p, vec2 b, float r) {
    vec2 s = vec2(p.x < 0.0 ? -1.0 : 1.0, p.y < 0.0 ? -1.0 : 1.0);
    vec2 q = abs(p) - b + vec2(r);
    vec2 g = max(q, 0.0);
    float gl = length(g);
    if (gl > 0.001) return (g / gl) * s;
    return q.x > q.y ? vec2(s.x, 0.0) : vec2(0.0, s.y);
  }

  void main() {
    vec2 px = v_uv * u_canvasSize;
    float span = max(1.0, u_x1 - u_x0);
    float uTrack = clamp((px.x - u_x0) / span, 0.0, 1.0);
    float sinEnd = sin(3.14159265 * uTrack);
    float endFade = sinEnd <= 0.0001 ? 0.0 : pow(sinEnd, 1.35);

    float edgeGuard =
      smoothstep(0.0, 14.0, min(px.y, u_canvasSize.y - px.y)) *
      smoothstep(0.0, 10.0, min(px.x, u_canvasSize.x - px.x));

    float R = u_horizonR;
    float rangeScale = clamp(u_distortRange, 0.30, 1.60);
    float ampN = clamp(u_waveAmp * 0.56, 0.0, 1.35);
    vec2 d = px - vec2(u_thumbX, u_orbCy);
    float r = length(d);
    vec2 dir = d / max(r, 0.001);
    vec2 tang = vec2(-dir.y, dir.x);

    float doppler = clamp(0.80 - 0.42 * dir.x + u_vNorm * 0.16 * dir.x, 0.28, 1.26);
    float asymReach = 1.0 + 0.16 * dir.x;

    // 1. Focused Optical Glass Masks
    float orbReach = R * (1.32 * rangeScale) * asymReach;
    float orbOut = max(0.0, r - R * 0.94) / max(orbReach, 1.0);
    float orbField = orbOut <= 0.0001 ? 1.0 : exp(-pow(orbOut, 1.68));
    float domeLiftBias = 1.0 - smoothstep(-R * 1.2, R * 0.85, d.y);
    float orbGlassMask = clamp(orbField * (0.94 + 0.16 * domeLiftBias), 0.0, 1.0);

    float dxOrb = px.x - u_thumbX;
    float orbTrackSpan = R * (2.05 * (0.60 + 0.40 * rangeScale));
    float orbTrackEnv = exp(-sq(dxOrb / max(orbTrackSpan, 1.0)));
    float nearOrbGlow = exp(-sq(dxOrb / max(R * 2.35, 13.0)));
    float orbTipFade = smoothstep(0.0, 14.0, min(px.x - (u_x0 - 4.0), (u_x1 + 4.0) - px.x));
    float trackFade = max(endFade, smoothstep(0.06, 0.58, nearOrbGlow) * orbTipFade);
    float wingWaveY = sin(uTrack * 9.4248 - u_time * 0.84) * (1.75 * ampN) * endFade * (1.0 - orbTrackEnv * 0.72);
    float ribbonY = u_trackY + (R * 0.11) * orbTrackEnv + softSat(dxOrb * -0.042, 4.4) * orbTrackEnv + wingWaveY;
    float bandH = (4.8 + 7.2 * orbTrackEnv + 1.5 * u_active) * (0.55 + 0.45 * rangeScale);
    float dyBand = (px.y - ribbonY) / max(bandH, 1.0);
    float trackGlassMask = exp(-0.5 * dyBand * dyBand) * trackFade * (0.68 + 0.24 * u_active);

    float uProbe = clamp((u_probeX - u_x0) / span, 0.0, 1.0);
    float probeOrbEnv = exp(-sq((u_probeX - u_thumbX) / max(orbTrackSpan, 1.0)));
    float probeWaveY = sin(uProbe * 9.4248 - u_time * 0.84) * (1.75 * ampN) * (1.0 - probeOrbEnv * 0.72);
    float probeY = u_trackY + (R * 0.11) * probeOrbEnv + softSat((u_probeX - u_thumbX) * -0.042, 4.4) * probeOrbEnv + probeWaveY;
    float rProbe = length(px - vec2(u_probeX, probeY));
    float probeRadius = 14.5 * (0.62 + 0.38 * rangeScale);
    float probeMask = exp(-sq(rProbe / max(probeRadius, 1.0))) * u_probeActive * (1.0 - u_probeOrbBlend * 0.75) * endFade;

    vec2 dp = px - u_pinCenter;
    float rp = length(dp);
    vec2 pDir = dp / max(rp, 0.001);
    vec2 pTang = vec2(-pDir.y, pDir.x);
    float pinReach = u_pinR * (1.28 * rangeScale);
    float pinOut = max(0.0, rp - u_pinR * 0.94) / max(pinReach, 1.0);
    float pinField = pinOut <= 0.0001 ? 1.0 : exp(-pow(pinOut, 1.68));
    float pinGlassMask = clamp(pinField * (0.74 + 0.22 * u_pinActive + 0.14 * u_pinPinned), 0.0, 1.0);

    // Floating hover thumbnail tight soft-feathered optical perimeter field
    float sdT = 999.0;
    float thumbGlassMask = 0.0;
    float thumbRimCrisp = 0.0;
    vec2 thumbDir = vec2(0.0, -1.0);
    if (u_thumbVis > 0.005) {
      vec2 dt = px - u_thumbRect.xy;
      float tRad = min(14.0, min(u_thumbRect.z, u_thumbRect.w));
      float sdTRaw = sdRoundBox(dt, u_thumbRect.zw, tRad);
      float phiT = atan(dt.y / max(u_thumbRect.w, 1.0), dt.x / max(u_thumbRect.z, 1.0));
      float tWave = (sin(phiT * 3.0 - u_time * 0.80) + 0.32 * sin(phiT * 5.0 + u_time * 0.54)) * (0.44 * ampN);
      sdT = sdTRaw - tWave;
      float tReach = 6.8 * (0.68 + 0.32 * rangeScale);
      float tOut = max(0.0, sdT + 0.8) / max(tReach, 1.0);
      float tField = tOut <= 0.0001 ? 1.0 : exp(-pow(tOut, 1.65));
      thumbGlassMask = clamp(tField * u_thumbVis, 0.0, 1.0);
      thumbRimCrisp = exp(-sq((sdT + 0.2) / 3.4)) * u_thumbVis;
      thumbDir = sdRoundBoxGrad(dt, u_thumbRect.zw, tRad);
    }

    // Floating index readout tight soft-feathered optical mist capsule
    float sdP = 999.0;
    float pillGlassMask = 0.0;
    float pillRimCrisp = 0.0;
    vec2 pillDir = vec2(0.0, -1.0);
    if (u_pillVis > 0.005) {
      vec2 dpl = px - u_pillRect.xy;
      float pRad = min(u_pillRect.z, u_pillRect.w);
      float sdPRaw = sdRoundBox(dpl, u_pillRect.zw, pRad);
      float phiP = atan(dpl.y / max(u_pillRect.w, 1.0), dpl.x / max(u_pillRect.z, 1.0));
      float pWave = (sin(phiP * 3.0 - u_time * 0.80) + 0.32 * sin(phiP * 5.0 + u_time * 0.54)) * (0.28 * ampN);
      sdP = sdPRaw - pWave;
      float pReach = 5.4 * (0.68 + 0.32 * rangeScale);
      float pOut = max(0.0, sdP + 0.6) / max(pReach, 1.0);
      float pField = pOut <= 0.0001 ? 1.0 : exp(-pow(pOut, 1.65));
      pillGlassMask = clamp(pField * u_pillVis, 0.0, 1.0);
      pillRimCrisp = exp(-sq((sdP + 0.2) / 2.8)) * u_pillVis;
      pillDir = sdRoundBoxGrad(dpl, u_pillRect.zw, pRad);
    }

    float coreGlassMask =
      (1.0 -
        (1.0 - orbGlassMask) *
        (1.0 - trackGlassMask) *
        (1.0 - probeMask) *
        (1.0 - pinGlassMask)) *
      edgeGuard;
    float hudGlassMask =
      (1.0 - (1.0 - thumbGlassMask) * (1.0 - pillGlassMask)) *
      edgeGuard;
    float glassMask = 1.0 - (1.0 - coreGlassMask) * (1.0 - hudGlassMask);
    if (glassMask < 0.004) {
      gl_FragColor = vec4(0.0);
      return;
    }

    // 2. Asymmetric Kerr Exterior Lensing + Pole-Free Non-Rotating Interior Fluid Refraction
    float innerT = u_time * 2.35;
    float dEff = softSat(u_distort, 1.35);
    float lensReach = R * (1.16 * rangeScale) * asymReach;
    float lensOut = max(0.0, r - R * 0.94) / max(lensReach, 1.0);
    float lensingDecay = lensOut <= 0.0001 ? 1.0 : exp(-pow(lensOut, 1.62));
    float extWeight = smoothstep(R * 0.62, R * 1.05, r);
    float einsteinMag = (R * 0.94) * (0.90 + 0.22 * doppler) * (R / max(r, R * 0.92)) * lensingDecay * dEff;

    float swirlMag = (0.14 * sin(innerT * 0.68) * cos(r * 0.085) + u_vNorm * 0.30) * R * 0.30 * lensingDecay * dEff;
    float upwardPull = (1.0 - smoothstep(-R * 0.45, R * 1.65, d.y)) * lensingDecay * R * (0.24 + 0.10 * doppler) * dEff;

    vec2 q = d / max(R, 1.0);
    float rNorm = clamp(r / max(R, 0.001), 0.0, 1.2);
    float insideWeight = 1.0 - smoothstep(R * 0.68, R * 1.08, r);
    float radialCoreEase = sq(r) / (sq(r) + sq(R * 0.36));
    float insidePinch = (R * 0.38) * (0.58 + 0.42 * (1.0 - rNorm * 0.40)) * radialCoreEase * insideWeight * dEff;
    float fT = innerT * 0.78;
    vec2 fluidInside = vec2(
      sin(q.y * 2.4 + fT * 1.05) * cos(q.x * 1.8 - fT * 0.72) +
      0.55 * cos((q.x + q.y) * 2.1 - fT * 0.88) * sin((q.x - q.y) * 1.7 + fT * 0.64),
      cos(q.x * 2.3 - fT * 0.96) * sin(q.y * 1.9 + fT * 0.78) +
      0.55 * sin((q.x - q.y) * 2.0 + fT * 0.82) * cos((q.x + q.y) * 1.8 - fT * 0.68)
    ) * (R * 0.24 * (0.45 + 0.55 * ampN)) * insideWeight * dEff;

    vec2 warpPx =
      -dir * (einsteinMag * extWeight + insidePinch) +
      tang * (swirlMag * extWeight) +
      fluidInside +
      vec2(0.0, upwardPull * extWeight);

    float trackCylWarp = -dyBand * exp(-0.5 * dyBand * dyBand) * (5.2 * dEff) * trackFade;
    warpPx.y += trackCylWarp * (1.0 - orbField * 0.55);

    vec2 dProbe = px - vec2(u_probeX, probeY);
    vec2 probeDir = dProbe / max(rProbe, 0.001);
    warpPx += -probeDir * (4.6 * dEff) * probeMask * (rProbe / max(rProbe + 3.8, 1.0));

    float pinLensOut = max(0.0, rp - u_pinR * 0.90) / max(u_pinR * (1.14 * rangeScale), 1.0);
    float pinLensDecay = pinLensOut <= 0.0001 ? 1.0 : exp(-pow(pinLensOut, 1.60));
    float pinEase = sq(rp) / (sq(rp) + sq(u_pinR * 0.34));
    float pinMag = u_pinR * (0.58 + 0.22 * u_pinActive + 0.20 * u_pinPinned) * pinEase * pinLensDecay * dEff;
    float pinSwirl = u_pinR * (0.14 + 0.14 * u_pinPinned) * sin(innerT * 0.78) * cos(rp * 0.13) * pinEase * pinLensDecay * dEff;
    warpPx += (-pDir * pinMag + pTang * pinSwirl);

    if (u_thumbVis > 0.005) {
      float tWarpDecay = exp(-sq(max(0.0, sdT + 1.2) / max(7.2 * (0.68 + 0.32 * rangeScale), 1.0)));
      float tEdgeBand = smoothstep(-5.0, 2.5, sdT);
      vec2 tTang = vec2(-thumbDir.y, thumbDir.x);
      float tMag = (1.9 * dEff) * tWarpDecay * tEdgeBand * u_thumbVis;
      float tSwirl = (0.55 * dEff) * sin(innerT * 0.66) * cos(sdT * 0.24) * tWarpDecay * tEdgeBand * u_thumbVis;
      warpPx += (-thumbDir * tMag + tTang * tSwirl);
    }

    if (u_pillVis > 0.005) {
      float pWarpDecay = exp(-sq(max(0.0, sdP + 1.0) / max(5.8 * (0.68 + 0.32 * rangeScale), 1.0)));
      float pConvex = smoothstep(-max(u_pillRect.w * 0.65, 1.0), 2.5, sdP);
      vec2 pCTang = vec2(-pillDir.y, pillDir.x);
      float pMag = (1.45 * dEff) * pWarpDecay * pConvex * u_pillVis;
      float pSwirl = (0.38 * dEff) * sin(innerT * 0.72) * cos(sdP * 0.26) * pWarpDecay * pConvex * u_pillVis;
      warpPx += (-pillDir * pMag + pCTang * pSwirl);
    }

    float hudCalmMask = 1.0 - clamp(max(thumbGlassMask, pillGlassMask), 0.0, 1.0);
    float waveDispBoost = 0.0;
    float waveSigma = max(R * (0.48 * (0.60 + 0.40 * rangeScale)), 2.5);
    for (int i = 0; i < 3; i++) {
      float env = u_waves[i].y;
      if (env > 0.005) {
        float frontR = u_waves[i].z;
        float crest = exp(-sq((r - frontR) / waveSigma));
        float recoil = -0.30 * exp(-sq((r - (frontR - waveSigma * 1.15)) / (waveSigma * 0.88)));
        warpPx += dir * (crest * 6.8 + recoil * 2.8) * env * dEff * edgeGuard * hudCalmMask;
        waveDispBoost += crest * env * 0.85 * hudCalmMask;
      }
    }

    if (u_pinWave.y > 0.005) {
      float pSigma = max(u_pinR * (0.50 * (0.62 + 0.38 * rangeScale)), 2.0);
      float pCrest = exp(-sq((rp - u_pinWave.z) / pSigma));
      float pRecoil = -0.28 * exp(-sq((rp - (u_pinWave.z - pSigma * 1.1)) / (pSigma * 0.85)));
      warpPx += pDir * (pCrest * 5.2 + pRecoil * 2.2) * u_pinWave.y * dEff * edgeGuard * hudCalmMask;
      waveDispBoost += pCrest * u_pinWave.y * 0.78 * hudCalmMask;
    }

    float wLen = length(warpPx);
    float wMax = R * 1.45 + 7.5;
    if (wLen > 0.001) {
      warpPx *= softSat(wLen, wMax) / wLen;
    }
    warpPx *= smoothstep(0.0, 0.36, glassMask);

    // 3. Pole-Free, Non-Rotating Standing-Wave Chromatic Dispersion Fields Inside Both Cores
    float mT = innerT * 0.72;
    float ampMix = 0.42 + 0.58 * ampN;
    vec2 drift2D = vec2(
      sin(mT * 0.85) * cos(mT * 0.43),
      sin(mT * 0.67 + 1.1) * cos(mT * 0.51 - 0.7)
    ) * (0.068 * ampMix);
    vec2 q0 = q - vec2(0.10, 0.025) - drift2D;
    float asymX = mix(1.13, 0.91, smoothstep(-0.65, 0.65, q0.x));
    vec2 qAsym = vec2(q0.x * asymX, q0.y * 1.02);

    float b1 = sin(qAsym.x * 2.15 + 0.4) * cos(qAsym.y * 1.95 - 0.3) * sin(mT * 1.15);
    float b2 = cos((qAsym.x * 0.866 + qAsym.y * 0.5) * 2.35) * sin((-qAsym.x * 0.5 + qAsym.y * 0.866) * 2.10) * cos(mT * 0.92 + 0.9);
    float b3 = sin((qAsym.x * 0.5 - qAsym.y * 0.866) * 2.65) * cos((qAsym.x * 0.866 + qAsym.y * 0.5) * 1.85) * sin(mT * 1.38 - 1.4);

    vec2 qWarp = qAsym + vec2(
      0.15 * b1 + 0.12 * b2 - 0.08 * b3,
      0.14 * b2 + 0.11 * b3 - 0.09 * b1
    ) * ampMix;
    float rOrg = length(qWarp) * R;
    float orbCoreMask = (1.0 - smoothstep(R * 0.18, R * 1.08, rOrg)) * clamp(0.84 + 0.22 * (b1 - b2 + b3) * ampMix, 0.45, 1.25);

    vec2 qp = dp / max(u_pinR, 1.0);
    float pb1 = sin(qp.x * 2.35 - 0.3) * cos(qp.y * 2.15 + 0.5) * sin(mT * 1.08 + 0.7);
    float pb2 = cos((qp.x * 0.866 + qp.y * 0.5) * 2.50) * sin((-qp.x * 0.5 + qp.y * 0.866) * 2.20) * cos(mT * 0.86 - 0.6);
    vec2 qpWarp = qp + vec2(0.14 * pb1 + 0.10 * pb2, 0.13 * pb2 - 0.09 * pb1) * ampMix;
    float rpOrg = length(qpWarp) * u_pinR;
    float pinCoreMask = (1.0 - smoothstep(u_pinR * 0.16, u_pinR * 1.05, rpOrg)) * (0.72 + 0.18 * u_pinActive + 0.22 * u_pinPinned);

    vec2 orbWaveDir = vec2(
      0.62 * b1 + 0.50 * b2 - 0.36 * b3 + 0.48 * sin(qAsym.x * 1.7 + mT * 0.96),
      0.58 * b2 + 0.46 * b3 - 0.38 * b1 + 0.48 * cos(qAsym.y * 1.7 - mT * 0.84)
    );
    vec2 pinWaveDir = vec2(
      0.64 * pb1 + 0.52 * pb2 + 0.44 * sin(qp.x * 1.9 - mT * 0.90),
      0.60 * pb2 - 0.48 * pb1 + 0.44 * cos(qp.y * 1.9 + mT * 0.82)
    );
    vec2 coreDispVec =
      orbWaveDir * (R * (0.62 + 0.28 * u_active) * u_prism * orbCoreMask * (0.65 + 0.35 * ampN)) +
      pinWaveDir * (u_pinR * (0.52 + 0.22 * u_pinActive + 0.24 * u_pinPinned) * u_prism * pinCoreMask * (0.65 + 0.35 * ampN));

    // 4. Rotated 5-Band Spectral Dispersion + Alpha-Aware Premultiplied Frosted Diffusion
    float rimCrispness = exp(-sq((r - R * 1.05) / max(R * 0.40, 2.2)));
    float pinRimCrisp = exp(-sq((rp - u_pinR * 1.04) / (u_pinR * 0.40)));
    float combinedRim = max(max(rimCrispness, pinRimCrisp * 0.85), max(thumbRimCrisp * 0.72, pillRimCrisp * 0.68));
    float warpStrength = clamp(length(warpPx) / max(R * 0.72, 2.5), 0.0, 2.2);
    float dispScale = u_prism * (0.30 + 0.18 * max(max(u_active, u_pinActive), max(u_thumbVis, u_pillVis) * 0.8) + 0.18 * combinedRim + 0.20 * waveDispBoost) * (0.48 + 0.52 * warpStrength);
    vec2 specShift = warpPx * dispScale + coreDispVec;

    float hudOnly = clamp(hudGlassMask - coreGlassMask, 0.0, 1.0);
    float blurPx = (0.75 + u_frost * 5.8) * glassMask * (1.0 - 0.30 * combinedRim - 0.32 * max(orbCoreMask, pinCoreMask)) * (1.0 - 0.42 * hudOnly);

    vec3 dispPremul;
    float mediaCov;
    if ((dispScale < 0.02 && dot(coreDispVec, coreDispVec) < 0.06) || glassMask < 0.10) {
      vec4 s = sampleFrosted7(px, warpPx, blurPx);
      dispPremul = s.rgb;
      mediaCov = clamp(s.a, 0.0, 1.0);
    } else {
      vec4 c0 = sampleFrosted5Rot(px, warpPx - specShift * 1.18, blurPx, vec2(1.0, 0.0));
      vec4 c1 = sampleFrosted5Rot(px, warpPx - specShift * 0.56, blurPx, vec2(0.9239, 0.3827));
      vec4 c2 = sampleFrosted7(px, warpPx, blurPx);
      vec4 c3 = sampleFrosted5Rot(px, warpPx + specShift * 0.56, blurPx, vec2(0.7071, 0.7071));
      vec4 c4 = sampleFrosted5Rot(px, warpPx + specShift * 1.18, blurPx, vec2(0.3827, 0.9239));
      dispPremul = vec3(
        c0.r * 0.50 + c1.r * 0.42 + c2.r * 0.08,
        c1.g * 0.34 + c2.g * 0.44 + c3.g * 0.22,
        c2.b * 0.12 + c3.b * 0.46 + c4.b * 0.42
      );
      float aR = c0.a * 0.50 + c1.a * 0.42 + c2.a * 0.08;
      float aG = c1.a * 0.34 + c2.a * 0.44 + c3.a * 0.22;
      float aB = c2.a * 0.12 + c3.a * 0.46 + c4.a * 0.42;
      mediaCov = clamp((aR + aG + aB) * 0.3333333, 0.0, 1.0);
    }

    float outMask = max(smoothstep(0.0, 0.32, coreGlassMask), smoothstep(0.0, 0.52, hudGlassMask));

    // Optical brightening & chromatic dispersion fields
    float trackBeam = exp(-0.5 * sq((px.y - ribbonY) / max(2.2 + 2.4 * orbTrackEnv, 1.2))) * trackFade * ((0.38 + 0.22 * u_active) + (0.90 + 0.44 * u_active) * nearOrbGlow);
    float horizonBeam = rimCrispness * smoothstep(R * 0.78, R * 1.06, r) * doppler * (1.10 + 0.52 * u_active + 0.58 * waveDispBoost);
    float probeBeam = exp(-sq((rProbe - 4.6) / 3.2)) * u_probeActive * (1.0 - u_probeOrbBlend * 0.78) * endFade * 0.68;
    float pinBeam = pinRimCrisp * smoothstep(u_pinR * 0.84, u_pinR * 1.03, rp) * (0.34 + 0.32 * u_pinActive + 0.30 * u_pinPinned);
    float thumbBeam = thumbRimCrisp * smoothstep(-3.5, 2.8, sdT) * 0.16;
    float pillBeam = pillRimCrisp * smoothstep(-3.0, 2.5, sdP) * 0.14;

    float imageLift = horizonBeam * 0.80 + trackBeam * 0.46 + probeBeam * 0.38 + pinBeam * 0.36 + thumbBeam * 0.26 + pillBeam * 0.22;
    vec3 dopplerTint = mix(vec3(1.0, 0.86, 0.70), mix(vec3(0.80, 0.96, 1.0), u_accentColor, 0.38), clamp(0.54 - 0.50 * dir.x, 0.0, 1.0));

    vec3 orbChroma = vec3(0.0);
    float orbPrismPulse = 0.0;
    if (orbCoreMask > 0.005) {
      float phaseOrb = qWarp.x * 2.25 - qWarp.y * 1.85 + b1 * 2.1 - b2 * 1.8 + b3 * 1.5;
      vec3 orbPrism = 0.5 + 0.5 * cos(phaseOrb + vec3(0.0, 2.094, 4.188));
      orbChroma = mix(orbPrism, u_accentColor, 0.14);
      orbPrismPulse = orbCoreMask * u_prism * (0.28 + 0.14 * u_active + 0.10 * sin(mT * 1.25 + b1 * 1.6));
    }

    vec3 pinChroma = vec3(0.0);
    float pinPrismPulse = 0.0;
    if (pinCoreMask > 0.005) {
      float phasePin = qpWarp.x * 2.40 + qpWarp.y * 1.95 + pb1 * 2.0 - pb2 * 1.9;
      vec3 pinPrism = 0.5 + 0.5 * cos(phasePin + vec3(0.0, 2.094, 4.188));
      pinChroma = mix(pinPrism, u_accentColor, 0.16);
      pinPrismPulse = pinCoreMask * u_prism * (0.24 + 0.12 * u_pinActive + 0.16 * u_pinPinned + 0.08 * cos(mT * 1.18 + pb2 * 1.5));
    }

    // 5A. Refracted real preview media (where mediaCov > 0)
    vec3 imgPremul = vec3(0.0);
    float imgA = 0.0;
    if (mediaCov > 0.002) {
      vec3 imgColor = clamp(dispPremul / max(mediaCov, 0.002), 0.0, 1.0);
      imgColor += frostGrain(px) * (0.011 * u_frost * glassMask);
      vec3 liftGain = (imgColor * 0.86 + dopplerTint * 0.34) * imageLift;
      imgColor = imgColor + (vec3(1.0) - clamp(imgColor, 0.0, 1.0)) * (liftGain / (1.0 + liftGain));

      if (orbPrismPulse > 0.002) {
        vec3 screenTint = imgColor + (vec3(1.0) - clamp(imgColor, 0.0, 1.0)) * (orbChroma * orbPrismPulse * 0.94);
        vec3 richTint = mix(imgColor, imgColor * (0.58 + 0.80 * orbChroma) + orbChroma * 0.28, orbPrismPulse * 0.88);
        float luma = dot(imgColor, vec3(0.299, 0.587, 0.114));
        imgColor = mix(screenTint, richTint, smoothstep(0.42, 0.86, luma));
      }
      if (pinPrismPulse > 0.002) {
        vec3 screenTint = imgColor + (vec3(1.0) - clamp(imgColor, 0.0, 1.0)) * (pinChroma * pinPrismPulse * 0.90);
        vec3 richTint = mix(imgColor, imgColor * (0.60 + 0.78 * pinChroma) + pinChroma * 0.26, pinPrismPulse * 0.84);
        float luma = dot(imgColor, vec3(0.299, 0.587, 0.114));
        imgColor = mix(screenTint, richTint, smoothstep(0.42, 0.86, luma));
      }
      if (u_pillVis > 0.005) {
        float pillMist = 1.0 - smoothstep(-1.5, 2.6, sdP);
        pillMist = pillMist * pillMist * (3.0 - 2.0 * pillMist);
        imgColor = mix(imgColor, u_voidColor, pillMist * 0.22 * u_pillVis);
      }

      imgA = mediaCov * outMask;
      imgPremul = clamp(imgColor, 0.0, 1.0) * imgA;
    }

    // 5B. Transparent OS-acrylic / empty background branch: luminous glow & prismatic core only (zero black halo)
    vec3 airPremul = vec3(0.0);
    float airA = 0.0;
    float emptyWeight = 1.0 - mediaCov;
    if (emptyWeight > 0.002) {
      float liftAir = clamp(imageLift * 0.24, 0.0, 0.34) * outMask;
      airPremul += dopplerTint * liftAir;
      airA = max(airA, liftAir * 0.52);

      if (orbPrismPulse > 0.002) {
        float pA = clamp(orbPrismPulse * 0.82, 0.0, 0.62) * outMask;
        airPremul += orbChroma * pA;
        airA = max(airA, pA * 0.72);
      }
      if (pinPrismPulse > 0.002) {
        float pA = clamp(pinPrismPulse * 0.78, 0.0, 0.56) * outMask;
        airPremul += pinChroma * pA;
        airA = max(airA, pA * 0.68);
      }
      if (u_pillVis > 0.005) {
        float pillMist = 1.0 - smoothstep(-1.5, 2.4, sdP);
        pillMist = pillMist * pillMist * (3.0 - 2.0 * pillMist);
        float mAlpha = pillMist * 0.18 * u_pillVis;
        airPremul = airPremul * (1.0 - mAlpha) + u_voidColor * mAlpha;
        airA = max(airA, mAlpha);
      }

      airPremul *= emptyWeight;
      airA *= emptyWeight;
    }

    float finalA = clamp(imgA + airA, 0.0, 1.0);
    vec3 finalPremul = clamp(imgPremul + airPremul, 0.0, 1.0);
    gl_FragColor = vec4(finalPremul, finalA);
  }
`;

export interface WebGLLensDrawParams {
  width: number;
  height: number;
  uvOffsetX: number;
  uvOffsetY: number;
  uvScaleX: number;
  uvScaleY: number;
  x0: number;
  x1: number;
  trackY: number;
  thumbX: number;
  orbCy: number;
  horizonR: number;
  probeX: number;
  probeActive: number;
  probeOrbBlend: number;
  vNorm: number;
  time: number;
  frost: number;
  distort: number;
  distortRange: number;
  prism: number;
  waveAmp: number;
  active: number;
  voidRgb: readonly [number, number, number];
  accentRgb: readonly [number, number, number];
  waves: readonly [number, number, number, number][];
  pinCenterX: number;
  pinCenterY: number;
  pinR: number;
  pinActive: number;
  pinPinned: number;
  pinWave: readonly [number, number, number, number];
  thumbRect: readonly [number, number, number, number];
  thumbVis: number;
  pillRect: readonly [number, number, number, number];
  pillVis: number;
}

export interface ScrubberWebGLLens {
  uploadScene(sourceCanvas: HTMLCanvasElement): void;
  draw(params: WebGLLensDrawParams): void;
  clear(): void;
  dispose(): void;
}

export function createScrubberWebGLLens(lensCanvas: HTMLCanvasElement): ScrubberWebGLLens | null {
  let gl: WebGLRenderingContext | null = null;
  try {
    gl = lensCanvas.getContext("webgl", {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      powerPreference: "high-performance"
    });
  } catch {
    return null;
  }
  if (!gl) return null;

  const compile = (type: number, src: string): WebGLShader | null => {
    const sh = gl!.createShader(type);
    if (!sh) return null;
    gl!.shaderSource(sh, src);
    gl!.compileShader(sh);
    if (!gl!.getShaderParameter(sh, gl!.COMPILE_STATUS)) {
      gl!.deleteShader(sh);
      return null;
    }
    return sh;
  };

  const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
  const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }

  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }

  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW
  );

  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  // Seed 1x1 transparent pixel so areas without preview media never paint a dark halo
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));

  const loc = {
    a_pos: gl.getAttribLocation(prog, "a_pos"),
    u_scene: gl.getUniformLocation(prog, "u_scene"),
    u_canvasSize: gl.getUniformLocation(prog, "u_canvasSize"),
    u_uvOffset: gl.getUniformLocation(prog, "u_uvOffset"),
    u_uvScale: gl.getUniformLocation(prog, "u_uvScale"),
    u_x0: gl.getUniformLocation(prog, "u_x0"),
    u_x1: gl.getUniformLocation(prog, "u_x1"),
    u_trackY: gl.getUniformLocation(prog, "u_trackY"),
    u_thumbX: gl.getUniformLocation(prog, "u_thumbX"),
    u_orbCy: gl.getUniformLocation(prog, "u_orbCy"),
    u_horizonR: gl.getUniformLocation(prog, "u_horizonR"),
    u_probeX: gl.getUniformLocation(prog, "u_probeX"),
    u_probeActive: gl.getUniformLocation(prog, "u_probeActive"),
    u_probeOrbBlend: gl.getUniformLocation(prog, "u_probeOrbBlend"),
    u_vNorm: gl.getUniformLocation(prog, "u_vNorm"),
    u_time: gl.getUniformLocation(prog, "u_time"),
    u_frost: gl.getUniformLocation(prog, "u_frost"),
    u_distort: gl.getUniformLocation(prog, "u_distort"),
    u_distortRange: gl.getUniformLocation(prog, "u_distortRange"),
    u_prism: gl.getUniformLocation(prog, "u_prism"),
    u_waveAmp: gl.getUniformLocation(prog, "u_waveAmp"),
    u_active: gl.getUniformLocation(prog, "u_active"),
    u_voidColor: gl.getUniformLocation(prog, "u_voidColor"),
    u_accentColor: gl.getUniformLocation(prog, "u_accentColor"),
    u_waves0: gl.getUniformLocation(prog, "u_waves[0]"),
    u_waves1: gl.getUniformLocation(prog, "u_waves[1]"),
    u_waves2: gl.getUniformLocation(prog, "u_waves[2]"),
    u_pinCenter: gl.getUniformLocation(prog, "u_pinCenter"),
    u_pinR: gl.getUniformLocation(prog, "u_pinR"),
    u_pinActive: gl.getUniformLocation(prog, "u_pinActive"),
    u_pinPinned: gl.getUniformLocation(prog, "u_pinPinned"),
    u_pinWave: gl.getUniformLocation(prog, "u_pinWave"),
    u_thumbRect: gl.getUniformLocation(prog, "u_thumbRect"),
    u_thumbVis: gl.getUniformLocation(prog, "u_thumbVis"),
    u_pillRect: gl.getUniformLocation(prog, "u_pillRect"),
    u_pillVis: gl.getUniformLocation(prog, "u_pillVis")
  };

  let texWidth = 1;
  let texHeight = 1;
  let hadHudLastFrame = true;
  let disposed = false;

  gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.enableVertexAttribArray(loc.a_pos);
  gl.vertexAttribPointer(loc.a_pos, 2, gl.FLOAT, false, 0, 0);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.uniform1i(loc.u_scene, 0);

  return {
    uploadScene(sourceCanvas) {
      if (disposed || !gl || gl.isContextLost()) return;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      if (sourceCanvas.width === texWidth && sourceCanvas.height === texHeight) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, sourceCanvas);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sourceCanvas);
        texWidth = sourceCanvas.width;
        texHeight = sourceCanvas.height;
      }
    },
    clear() {
      if (disposed || !gl || gl.isContextLost()) return;
      gl.disable(gl.SCISSOR_TEST);
      gl.viewport(0, 0, lensCanvas.width, lensCanvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      hadHudLastFrame = false;
    },
    draw(params) {
      if (disposed || !gl || gl.isContextLost() || lensCanvas.width < 2 || lensCanvas.height < 2) {
        return;
      }
      const wPix = lensCanvas.width;
      const hPix = lensCanvas.height;
      gl.viewport(0, 0, wPix, hPix);
      gl.clearColor(0, 0, 0, 0);

      const hasHud = params.thumbVis > 0.004 || params.pillVis > 0.004;
      if (hasHud) {
        gl.disable(gl.SCISSOR_TEST);
        gl.clear(gl.COLOR_BUFFER_BIT);
        hadHudLastFrame = true;
      } else {
        if (hadHudLastFrame) {
          gl.disable(gl.SCISSOR_TEST);
          gl.clear(gl.COLOR_BUFFER_BIT);
          hadHudLastFrame = false;
        }
        // Bottom-band scissor skips ~65% empty upper pixels whenever floating thumbnail & badge are hidden
        const activeTopCss = Math.max(0, Math.min(params.trackY - 78, params.pinCenterY - 46));
        const scaleY = hPix / Math.max(1, params.height);
        const scissorH = Math.min(hPix, Math.max(2, Math.ceil((params.height - activeTopCss) * scaleY) + 4));
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(0, 0, wPix, scissorH);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }

      gl.useProgram(prog);
      gl.uniform2f(loc.u_canvasSize, params.width, params.height);
      gl.uniform2f(loc.u_uvOffset, params.uvOffsetX, params.uvOffsetY);
      gl.uniform2f(loc.u_uvScale, params.uvScaleX, params.uvScaleY);
      gl.uniform1f(loc.u_x0, params.x0);
      gl.uniform1f(loc.u_x1, params.x1);
      gl.uniform1f(loc.u_trackY, params.trackY);
      gl.uniform1f(loc.u_thumbX, params.thumbX);
      gl.uniform1f(loc.u_orbCy, params.orbCy);
      gl.uniform1f(loc.u_horizonR, params.horizonR);
      gl.uniform1f(loc.u_probeX, params.probeX);
      gl.uniform1f(loc.u_probeActive, params.probeActive);
      gl.uniform1f(loc.u_probeOrbBlend, params.probeOrbBlend);
      gl.uniform1f(loc.u_vNorm, params.vNorm);
      gl.uniform1f(loc.u_time, params.time);
      gl.uniform1f(loc.u_frost, params.frost);
      gl.uniform1f(loc.u_distort, params.distort);
      gl.uniform1f(loc.u_distortRange, params.distortRange);
      gl.uniform1f(loc.u_prism, params.prism);
      gl.uniform1f(loc.u_waveAmp, params.waveAmp);
      gl.uniform1f(loc.u_active, params.active);
      gl.uniform3f(loc.u_voidColor, params.voidRgb[0] / 255, params.voidRgb[1] / 255, params.voidRgb[2] / 255);
      gl.uniform3f(loc.u_accentColor, params.accentRgb[0] / 255, params.accentRgb[1] / 255, params.accentRgb[2] / 255);

      const w0 = params.waves[0];
      const w1 = params.waves[1];
      const w2 = params.waves[2];
      gl.uniform4f(loc.u_waves0, w0 ? w0[0] : 0, w0 ? w0[1] : 0, w0 ? w0[2] : 0, 0);
      gl.uniform4f(loc.u_waves1, w1 ? w1[0] : 0, w1 ? w1[1] : 0, w1 ? w1[2] : 0, 0);
      gl.uniform4f(loc.u_waves2, w2 ? w2[0] : 0, w2 ? w2[1] : 0, w2 ? w2[2] : 0, 0);

      gl.uniform2f(loc.u_pinCenter, params.pinCenterX, params.pinCenterY);
      gl.uniform1f(loc.u_pinR, params.pinR);
      gl.uniform1f(loc.u_pinActive, params.pinActive);
      gl.uniform1f(loc.u_pinPinned, params.pinPinned);
      gl.uniform4f(loc.u_pinWave, params.pinWave[0], params.pinWave[1], params.pinWave[2], 0);

      gl.uniform4f(loc.u_thumbRect, params.thumbRect[0], params.thumbRect[1], params.thumbRect[2], params.thumbRect[3]);
      gl.uniform1f(loc.u_thumbVis, params.thumbVis);

      gl.uniform4f(loc.u_pillRect, params.pillRect[0], params.pillRect[1], params.pillRect[2], params.pillRect[3]);
      gl.uniform1f(loc.u_pillVis, params.pillVis);

      gl.drawArrays(gl.TRIANGLES, 0, 6);
    },
    dispose() {
      if (disposed || !gl) return;
      disposed = true;
      try {
        gl.deleteTexture(tex);
        gl.deleteBuffer(buf);
        gl.deleteProgram(prog);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        gl.getExtension("WEBGL_lose_context")?.loseContext();
      } catch {
        // Ignore teardown failures if context was already lost.
      }
      gl = null;
    }
  };
}

// ============================================================
// Cached Uniform-Arc Rounded-Rectangle Perimeter Sampler
// Precomputes (bx, by, nx, ny, theta) once per shape dimension change so
// feathered alpha masks & flowing perimeter contours run with zero trig overhead.
// ============================================================
interface PerimeterCache {
  boxW: number;
  boxH: number;
  cr: number;
  steps: number;
  bx: Float32Array;
  by: Float32Array;
  nx: Float32Array;
  ny: Float32Array;
  theta: Float32Array;
  wave: Float32Array;
}

function createPerimeterCache(maxSteps = 96): PerimeterCache {
  return {
    boxW: -1,
    boxH: -1,
    cr: -1,
    steps: 0,
    bx: new Float32Array(maxSteps),
    by: new Float32Array(maxSteps),
    nx: new Float32Array(maxSteps),
    ny: new Float32Array(maxSteps),
    theta: new Float32Array(maxSteps),
    wave: new Float32Array(maxSteps)
  };
}

function ensurePerimeterCache(cache: PerimeterCache, boxW: number, boxH: number, cr: number, steps: number): void {
  const safeSteps = Math.min(cache.bx.length, Math.max(32, steps));
  if (
    cache.steps === safeSteps &&
    Math.abs(cache.boxW - boxW) < 0.15 &&
    Math.abs(cache.boxH - boxH) < 0.15 &&
    Math.abs(cache.cr - cr) < 0.15
  ) {
    return;
  }

  cache.boxW = boxW;
  cache.boxH = boxH;
  cache.cr = cr;
  cache.steps = safeSteps;

  const hw = boxW * 0.5;
  const hh = boxH * 0.5;
  const r = clamp(cr, 0, Math.min(hw, hh));
  const sw = Math.max(0, 2 * (hw - r));
  const sh = Math.max(0, 2 * (hh - r));
  const arcLen = Math.PI * 0.5 * r;
  const totalLen = 2 * sw + 2 * sh + 4 * arcLen;
  if (totalLen <= 0.001) return;

  const s0 = sw;
  const s1 = s0 + arcLen;
  const s2 = s1 + sh;
  const s3 = s2 + arcLen;
  const s4 = s3 + sw;
  const s5 = s4 + arcLen;
  const s6 = s5 + sh;
  const ix = hw - r;
  const iy = hh - r;

  for (let i = 0; i < safeSteps; i++) {
    const u = i / safeSteps;
    const d = u * totalLen;
    let bx = 0;
    let by = 0;
    let nx = 0;
    let ny = -1;

    if (d < s0) {
      const f = sw > 0 ? d / sw : 0;
      bx = -ix + f * sw;
      by = -hh;
    } else if (d < s1) {
      const a = -Math.PI * 0.5 + ((d - s0) / Math.max(1e-4, arcLen)) * (Math.PI * 0.5);
      nx = Math.cos(a);
      ny = Math.sin(a);
      bx = ix + r * nx;
      by = -iy + r * ny;
    } else if (d < s2) {
      const f = sh > 0 ? (d - s1) / sh : 0;
      bx = hw;
      by = -iy + f * sh;
      nx = 1;
      ny = 0;
    } else if (d < s3) {
      const a = ((d - s2) / Math.max(1e-4, arcLen)) * (Math.PI * 0.5);
      nx = Math.cos(a);
      ny = Math.sin(a);
      bx = ix + r * nx;
      by = iy + r * ny;
    } else if (d < s4) {
      const f = sw > 0 ? (d - s3) / sw : 0;
      bx = ix - f * sw;
      by = hh;
      nx = 0;
      ny = 1;
    } else if (d < s5) {
      const a = Math.PI * 0.5 + ((d - s4) / Math.max(1e-4, arcLen)) * (Math.PI * 0.5);
      nx = Math.cos(a);
      ny = Math.sin(a);
      bx = -ix + r * nx;
      by = iy + r * ny;
    } else if (d < s6) {
      const f = sh > 0 ? (d - s5) / sh : 0;
      bx = -hw;
      by = iy - f * sh;
      nx = -1;
      ny = 0;
    } else {
      const a = Math.PI + ((d - s6) / Math.max(1e-4, arcLen)) * (Math.PI * 0.5);
      nx = Math.cos(a);
      ny = Math.sin(a);
      bx = -ix + r * nx;
      by = -iy + r * ny;
    }

    cache.bx[i] = bx;
    cache.by[i] = by;
    cache.nx[i] = nx;
    cache.ny[i] = ny;
    cache.theta[i] = Math.atan2(by / Math.max(1, hh), bx / Math.max(1, hw));
  }
}

// ============================================================
// Zero-GC 2D Supersampled Optical Renderer
// ============================================================
export interface TrackGeometryMetrics {
  x0: number;
  x1: number;
  span: number;
  minThumbX: number;
  maxThumbX: number;
  travelSpan: number;
  trackY: number;
  logicalWidth: number;
  logicalHeight: number;
}

export class ScrubberOpticalRenderer {
  private readonly ptsX = new Float32Array(512);
  private readonly ptsY = new Float32Array(512);
  private readonly coreX = new Float32Array(512);
  private readonly coreY = new Float32Array(512);
  private readonly subX = new Float32Array(128);
  private readonly subY = new Float32Array(128);
  private readonly gradStops = new Float32Array(32);
  private readonly scratchRgb: [number, number, number] = [255, 255, 255];
  private readonly scratchRgb2: [number, number, number] = [255, 255, 255];
  private readonly radialResult = { radialPush: 0, glowBoost: 0 };
  private readonly sortPool: { slot: ContourSlot; s: number }[] = [];

  private readonly thumbPerim = createPerimeterCache(84);
  private readonly captionPerim = createPerimeterCache(64);
  private readonly dragPerim = createPerimeterCache(64);

  private readonly shaderWaves: [number, number, number, number][] = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0]
  ];
  private readonly pinWaveVec: [number, number, number, number] = [0, 0, 0, 0];
  private activeConfig: Readonly<ScrubberOpticalConfig> = SCRUBBER_OPTICAL_DEFAULTS;

  constructor() {
    for (let i = 0; i < MAX_SLOTS; i++) {
      this.sortPool.push({ slot: ARCH_SLOTS[i], s: 0 });
    }
  }

  /** Steps continuous physics, proximity, damping & wave clocks. Returns { vNorm, speedEnergy }. */
  stepPhysics(
    state: ScrubberOpticalState,
    dt: number,
    reducedMotion: boolean,
    trackRect: DOMRect | null,
    geom: TrackGeometryMetrics,
    bubbleTarget: number,
    dragBadgeTarget: number,
    config: Readonly<ScrubberOpticalConfig> = SCRUBBER_OPTICAL_DEFAULTS
  ): { vNorm: number; speedEnergy: number } {
    const delta = state.targetFraction - state.thumbFraction;
    if (reducedMotion) {
      state.thumbFraction = state.targetFraction;
    } else {
      const baseTau = state.dragging ? 0.018 : 0.048;
      const distBoost = Math.min(0.036, Math.abs(delta) * 0.064);
      state.thumbFraction = expDamp(state.thumbFraction, state.targetFraction, baseTau + distBoost, dt);
      if (Math.abs(state.targetFraction - state.thumbFraction) < 0.00025) {
        state.thumbFraction = state.targetFraction;
      }
    }

    const rawVel = (state.thumbFraction - state.prevThumbFraction) / dt;
    state.prevThumbFraction = state.thumbFraction;
    if (reducedMotion) {
      state.velStage1 = 0;
      state.velStage2 = 0;
    } else {
      state.velStage1 = expDamp(state.velStage1, rawVel, 0.028, dt);
      state.velStage2 = expDamp(state.velStage2, state.velStage1, 0.054, dt);
    }
    const vNorm = Math.tanh(state.velStage2 / 1.35);
    const speedEnergy = Math.abs(vNorm);

    // 2D cursor proximity to the black-hole core
    let proxTarget = 0;
    if (state.dragging) {
      proxTarget = 1;
    } else if (state.pointerInStage && trackRect) {
      const mx = state.pointerClientX - (trackRect.left - TRACK_CANVAS_X_PAD_PX);
      const my = state.pointerClientY - (trackRect.top - TRACK_CANVAS_TOP_PAD_PX);
      const bx = geom.minThumbX + state.thumbFraction * geom.travelSpan;
      const by = geom.trackY - 2.4;
      const dist2D = Math.hypot(mx - bx, my - by);
      proxTarget = Math.exp(-Math.pow(dist2D / 115, 1.65));
    } else if (state.keyboardFocused) {
      proxTarget = 0.50;
    }

    const hoverTarget = state.hovered || state.keyboardFocused || state.dragging ? 1 : 0;
    const dragTarget = state.dragging ? 1 : 0;
    const probeTarget = !state.dragging && state.probeActive ? 1 : 0;
    const pinHoverTarget = state.pin.hovered || state.pin.focused ? 1 : 0;
    const pinLockedTarget = state.pin.pinned ? 1 : 0;

    if (reducedMotion) {
      state.mouseProximity = proxTarget;
      state.hoverEnergy = hoverTarget;
      state.dragEnergy = dragTarget;
      state.probePresence = probeTarget;
      state.probeFractionSmooth = state.probeFraction;
      state.bubbleVis = bubbleTarget;
      state.dragBadgeVis = dragBadgeTarget;
      state.thumbBoxW = state.thumbTargetW;
      state.thumbBoxH = state.thumbTargetH;
      state.pressGlow = 0;
      state.clickWaves.length = 0;
      state.thumbWaves.length = 0;
      state.pillWaves.length = 0;
      state.pin.hoverEnergy = pinHoverTarget;
      state.pin.pinnedEnergy = pinLockedTarget;
      state.pin.pressGlow = 0;
      state.pin.clickWaves.length = 0;
    } else {
      state.mouseProximity = expDamp(state.mouseProximity, proxTarget, proxTarget > state.mouseProximity ? 0.085 : 0.20, dt);
      state.hoverEnergy = expDamp(state.hoverEnergy, hoverTarget, hoverTarget > state.hoverEnergy ? 0.095 : 0.22, dt);
      state.dragEnergy = expDamp(state.dragEnergy, dragTarget, dragTarget > state.dragEnergy ? 0.085 : 0.24, dt);
      state.probePresence = expDamp(state.probePresence, probeTarget, probeTarget > state.probePresence ? 0.075 : 0.16, dt);
      state.probeFractionSmooth = expDamp(state.probeFractionSmooth, state.probeFraction, 0.028, dt);
      state.bubbleVis = expDamp(state.bubbleVis, bubbleTarget, bubbleTarget > state.bubbleVis ? 0.072 : 0.095, dt);
      if (state.bubbleVis < 0.002 && bubbleTarget === 0) state.bubbleVis = 0;
      state.dragBadgeVis = expDamp(state.dragBadgeVis, dragBadgeTarget, dragBadgeTarget > state.dragBadgeVis ? 0.068 : 0.090, dt);
      if (state.dragBadgeVis < 0.002 && dragBadgeTarget === 0) state.dragBadgeVis = 0;

      if (Math.abs(state.thumbBoxW - state.thumbTargetW) > 0.12 || Math.abs(state.thumbBoxH - state.thumbTargetH) > 0.12) {
        state.thumbBoxW = expDamp(state.thumbBoxW, state.thumbTargetW, 0.075, dt);
        state.thumbBoxH = expDamp(state.thumbBoxH, state.thumbTargetH, 0.075, dt);
        if (Math.abs(state.thumbBoxW - state.thumbTargetW) <= 0.12) state.thumbBoxW = state.thumbTargetW;
        if (Math.abs(state.thumbBoxH - state.thumbTargetH) <= 0.12) state.thumbBoxH = state.thumbTargetH;
      }

      state.pressGlow = state.pressGlow > 0.002 ? expDamp(state.pressGlow, 0, 0.28, dt) : 0;
      state.pin.hoverEnergy = expDamp(state.pin.hoverEnergy, pinHoverTarget, pinHoverTarget > state.pin.hoverEnergy ? 0.085 : 0.20, dt);
      state.pin.pinnedEnergy = expDamp(state.pin.pinnedEnergy, pinLockedTarget, 0.11, dt);
      state.pin.pressGlow = state.pin.pressGlow > 0.002 ? expDamp(state.pin.pressGlow, 0, 0.26, dt) : 0;

      state.waveClock += dt * config.waveSpeed;
      state.travelPhase += state.velStage2 * dt * 1.08;

      const inwardSpeed =
        0.175 *
        config.waveSpeed *
        (1 + state.hoverEnergy * 0.16 + state.dragEnergy * 0.28 + speedEnergy * 0.42);
      state.inwardPhase = (state.inwardPhase + dt * inwardSpeed) % 1;

      this.advanceWaves(state.clickWaves, dt);
      this.advanceWaves(state.pin.clickWaves, dt);
      this.advanceWaves(state.thumbWaves, dt);
      this.advanceWaves(state.pillWaves, dt);
    }

    for (let i = 0; i < DEPTH_NODES; i++) {
      state.depthLag[i] = reducedMotion
        ? state.thumbFraction
        : expDamp(state.depthLag[i], state.thumbFraction, DEPTH_TAUS[i], dt);
    }

    return { vNorm, speedEnergy };
  }

  private advanceWaves(list: ScrubberClickWave[], dt: number): void {
    for (let i = list.length - 1; i >= 0; i--) {
      list[i].age += dt;
      if (list[i].age >= list[i].duration) {
        list.splice(i, 1);
      }
    }
  }

  private sampleDepthLag(state: ScrubberOpticalState, s: number): number {
    const scaled = clamp(s, 0, 1) * (DEPTH_NODES - 1);
    const idx = Math.floor(scaled);
    if (idx >= DEPTH_NODES - 1) return state.depthLag[DEPTH_NODES - 1];
    const frac = scaled - idx;
    return state.depthLag[idx] + (state.depthLag[idx + 1] - state.depthLag[idx]) * frac;
  }

  private evalRadialWave(waveList: readonly ScrubberClickWave[], s: number): { radialPush: number; glowBoost: number } {
    let radialPush = 0;
    let glowBoost = 0;
    for (let i = 0; i < waveList.length; i++) {
      const w = waveList[i];
      const prog = clamp(w.age / w.duration, 0, 1);
      const env = smoothstep(0.0, 0.12, prog) * Math.pow(smoothstep(1.0, 0.18, prog), 1.45) * w.strength;
      const frontS = -0.06 + 1.24 * (1 - Math.pow(1 - prog, 2.35));
      const crest = Math.exp(-Math.pow((s - frontS) / 0.16, 2));
      const recoil = -0.26 * Math.exp(-Math.pow((s - (frontS - 0.22)) / 0.14, 2));
      radialPush += (crest * 4.5 + recoil * 1.9) * env * (0.55 + 0.65 * s);
      glowBoost += crest * 1.18 * env;
    }
    this.radialResult.radialPush = radialPush;
    this.radialResult.glowBoost = glowBoost;
    return this.radialResult;
  }

  private evalWingWave(waveList: readonly ScrubberClickWave[], distFromThumb: number, span: number, s: number): number {
    if (waveList.length === 0) return 0;
    const distU = distFromThumb / Math.max(120, span * 0.46);
    let lift = 0;
    for (let i = 0; i < waveList.length; i++) {
      const w = waveList[i];
      const prog = clamp(w.age / w.duration, 0, 1);
      const env = smoothstep(0.0, 0.12, prog) * Math.pow(smoothstep(1.0, 0.18, prog), 1.45) * w.strength;
      const wingFront = 1.12 * (1 - Math.pow(1 - prog, 2.2));
      const crest = Math.exp(-Math.pow((distU - wingFront) / 0.18, 2));
      const recoil = -0.24 * Math.exp(-Math.pow((distU - (wingFront - 0.23)) / 0.15, 2));
      lift += (crest * 2.6 + recoil * 1.0) * env * (0.35 + 0.65 * s);
    }
    return lift;
  }

  private traceSmoothSplineFlat(
    ctx: CanvasRenderingContext2D,
    xs: Float32Array,
    ys: Float32Array,
    n: number,
    closed: boolean
  ): void {
    if (n < 2) return;
    ctx.beginPath();
    if (closed && n >= 3) {
      ctx.moveTo((xs[n - 1] + xs[0]) * 0.5, (ys[n - 1] + ys[0]) * 0.5);
      for (let i = 0; i < n; i++) {
        const next = i + 1 === n ? 0 : i + 1;
        ctx.quadraticCurveTo(xs[i], ys[i], (xs[i] + xs[next]) * 0.5, (ys[i] + ys[next]) * 0.5);
      }
      ctx.closePath();
      return;
    }
    ctx.moveTo(xs[0], ys[0]);
    if (n === 2) {
      ctx.lineTo(xs[1], ys[1]);
      return;
    }
    for (let i = 1; i < n - 1; i++) {
      ctx.quadraticCurveTo(xs[i], ys[i], (xs[i] + xs[i + 1]) * 0.5, (ys[i] + ys[i + 1]) * 0.5);
    }
    ctx.lineTo(xs[n - 1], ys[n - 1]);
  }

  /** Traces the smooth spline ONCE and strokes calibrated nonlinear glow tiers + sharp core on the same path. */
  private strokeFlatContourWithGlow(
    ctx: CanvasRenderingContext2D,
    xs: Float32Array,
    ys: Float32Array,
    n: number,
    coreStyle: string | CanvasGradient,
    coreWidth: number,
    glowStyle: string | CanvasGradient,
    glowPower: number,
    closed: boolean
  ): void {
    if (n < 2) return;
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.globalCompositeOperation = "screen";

    this.traceSmoothSplineFlat(ctx, xs, ys, n, closed);

    if (glowPower > 0.012) {
      const scaledGlow = glowPower * this.activeConfig.glowScale;
      const widthScale = clamp(scaledGlow, 0.45, 1.45);
      ctx.strokeStyle = glowStyle;
      for (let t = 0; t < OUTLINE_GLOW_TIERS.length; t++) {
        const tier = OUTLINE_GLOW_TIERS[t];
        if (scaledGlow < tier.minGlow) continue;
        ctx.lineWidth = coreWidth + tier.extra * widthScale;
        ctx.globalAlpha = clamp(tier.alpha * scaledGlow * 0.96, 0, 0.46);
        ctx.stroke();
      }
    }

    ctx.globalAlpha = 1;
    ctx.strokeStyle = coreStyle;
    ctx.lineWidth = coreWidth;
    ctx.stroke();
    ctx.restore();
  }

  /** Builds a sorted, deduplicated gradient stop list anchored around track tips and the core node. */
  private buildAdaptiveStopList(
    baseCount: number,
    span: number,
    focusU: number,
    leadU: number,
    horizonR: number
  ): number {
    const stops = this.gradStops;
    let count = 0;
    for (let i = 0; i <= baseCount; i++) {
      stops[count++] = i / baseCount;
    }
    const safeSpan = Math.max(1, span);
    const tipU = clamp(12 / safeSpan, 0.006, 0.045);
    const rimU = clamp(horizonR / safeSpan, 0.012, 0.09);
    stops[count++] = tipU;
    stops[count++] = 1 - tipU;
    stops[count++] = clamp(focusU - rimU, 0.002, 0.998);
    stops[count++] = focusU;
    stops[count++] = clamp(focusU + rimU, 0.002, 0.998);
    stops[count++] = leadU;

    for (let i = 1; i < count; i++) {
      const key = stops[i];
      let j = i - 1;
      while (j >= 0 && stops[j] > key) {
        stops[j + 1] = stops[j];
        j--;
      }
      stops[j + 1] = key;
    }

    stops[0] = 0;
    let unique = 1;
    for (let i = 1; i < count; i++) {
      const v = stops[i];
      if (v >= 0.9975) break;
      if (v - stops[unique - 1] >= 0.0025) {
        stops[unique++] = v;
      }
    }
    stops[unique++] = 1;
    return unique;
  }

  private buildPrismaticFlowGradient(
    ctx: CanvasRenderingContext2D,
    p: ScrubberOpticalPalette,
    state: ScrubberOpticalState,
    xStart: number,
    xEnd: number,
    focusX: number,
    horizonR: number,
    peakAlpha: number,
    wingAlpha: number,
    vNorm: number,
    colorBasePhase: number,
    colorFlowSpeed: number,
    streamPhase: number,
    streamSpeed: number,
    innerBias: number
  ): CanvasGradient {
    const grad = ctx.createLinearGradient(xStart, 0, xEnd, 0);
    const span = Math.max(1, xEnd - xStart);
    const focusU = clamp((focusX - xStart) / span, 0.02, 0.98);
    const bowU = clamp(focusU - 0.018 + vNorm * 0.036, 0.02, 0.98);
    const focusSigma = clamp((horizonR * 2.55 + 14) / span, 0.045, 0.15);
    const leftShoulderOff = clamp((horizonR * 1.45 + 9) / span, 0.035, 0.13);
    const rightShoulderOff = clamp((horizonR * 1.85 + 11) / span, 0.045, 0.15);

    const flowT = state.waveClock * 0.80;
    const ampWeight = clamp(0.24 + 0.48 * this.activeConfig.waveAmp, 0.15, 1.25);
    const packetA =
      0.08 + (((streamPhase / (Math.PI * 2) + flowT * streamSpeed * 0.14 - state.travelPhase * 0.045) % 1 + 1) % 1) * 0.84;
    const packetB =
      0.08 + (((streamPhase / (Math.PI * 2) + 0.48 + flowT * streamSpeed * 0.10 - state.travelPhase * 0.030) % 1 + 1) % 1) * 0.84;
    const hueDrift = flowT * colorFlowSpeed - state.travelPhase * 0.08;
    const core = p.coreRgb;
    const rgb = this.scratchRgb;

    const stopCount = this.buildAdaptiveStopList(16, span, focusU, bowU, horizonR);
    for (let i = 0; i < stopCount; i++) {
      const u = this.gradStops[i];
      const endFade = Math.pow(Math.sin(Math.PI * u), 1.22);
      const relSide = clamp((focusU - u) / 0.22, -1, 1);
      const dopplerGain = 1.0 + 0.28 * relSide;
      const dopplerHueShift = -0.14 * relSide;

      const dFocus = (u - bowU) / focusSigma;
      const focusBell = Math.pow(Math.exp(-0.5 * dFocus * dFocus), 1.38);
      const dLeftShoulder = (u - (focusU - leftShoulderOff)) / (focusSigma * 0.72);
      const dRightShoulder = (u - (focusU + rightShoulderOff)) / (focusSigma * 0.86);
      const shoulderBell =
        0.64 * Math.exp(-0.5 * dLeftShoulder * dLeftShoulder) +
        0.34 * Math.exp(-0.5 * dRightShoulder * dRightShoulder);

      const dPktA = (u - packetA) / 0.085;
      const dPktB = (u - packetB) / 0.105;
      const packetGlow =
        (0.48 * Math.exp(-0.5 * dPktA * dPktA) + 0.30 * Math.exp(-0.5 * dPktB * dPktB)) * ampWeight * 0.62;

      const spatialHue =
        colorBasePhase +
        u * 1.35 -
        hueDrift +
        dopplerHueShift +
        (u - focusU) * (vNorm >= 0 ? -0.32 : 0.32) * Math.abs(vNorm);
      sampleSpectrumInto(p, spatialHue, innerBias * focusBell, rgb);

      const hotAmount = clamp(
        Math.pow(focusBell, 1.45) * (0.76 + state.dragEnergy * 0.16 - innerBias * 0.14) * dopplerGain +
          shoulderBell * 0.34 +
          packetGlow * 0.18,
        0,
        0.88
      );
      const r = Math.round(rgb[0] + (core[0] - rgb[0]) * hotAmount);
      const g = Math.round(rgb[1] + (core[1] - rgb[1]) * hotAmount);
      const b = Math.round(rgb[2] + (core[2] - rgb[2]) * hotAmount);

      const orbProx = focusBell + shoulderBell * 0.42;
      const distToEndPx = Math.min(u, 1 - u) * span;
      const tipFade = smoothstep(0, 12, distToEndPx);
      const effectiveFade = Math.max(endFade, smoothstep(0.08, 0.72, orbProx) * tipFade);
      const lumEnvelope = clamp(orbProx * dopplerGain + packetGlow * 0.24, 0, 1.20);
      const alpha =
        effectiveFade * clamp(wingAlpha * (0.86 + 0.16 * relSide) + (peakAlpha - wingAlpha) * lumEnvelope, 0, 0.90);
      grad.addColorStop(u, rgbaStr(r, g, b, alpha));
    }
    return grad;
  }

  /** Exact shared perimeter wave matching GLSL sdT / sdP so feathered edges and contours stay phase-locked. */
  private evalSharedPerimeterWave(phi: number, waveT: number, ampN: number, baseAmp: number, phaseLag = 0): number {
    return (
      (Math.sin(phi * 3.0 - waveT * 0.80 - phaseLag) +
        0.32 * Math.sin(phi * 5.0 + waveT * 0.54 + phaseLag * 0.8)) *
      (baseAmp * ampN)
    );
  }

  private renderUpperWarpedLightArch(
    ctx: CanvasRenderingContext2D,
    p: ScrubberOpticalPalette,
    state: ScrubberOpticalState,
    geom: TrackGeometryMetrics,
    thumbX: number,
    probeX: number,
    orbCy: number,
    horizonR: number,
    activeStrength: number,
    vNorm: number,
    speedEnergy: number,
    probeOrbBlend: number,
    triggerSurge: number
  ): void {
    const { x0, x1, span, minThumbX, travelSpan, trackY, logicalWidth, logicalHeight } = geom;
    const count = this.activeConfig.density;
    const maxHeadroom = orbCy - 6;
    const maxRadialSpan = 12.2 + state.mouseProximity * 3.1 + triggerSurge * 3.2 + speedEnergy * 0.9;
    const probeNudge = 3.8 * state.probePresence * (1 - state.dragEnergy) * (1 - probeOrbBlend * 0.72);
    const rimS = 0.14;
    const dragScale = 1 - state.dragEnergy * 0.06 - speedEnergy * 0.03;
    const waveAmp = 0.52 * this.activeConfig.waveAmp;
    const waveT = state.waveClock;
    const travelPhase = state.travelPhase;
    const maxUp = Math.max(18, trackY - 12);
    const maxDown = Math.max(20, logicalHeight - trackY - 10);

    for (let i = 0; i < count; i++) {
      this.sortPool[i].slot = ARCH_SLOTS[i];
      this.sortPool[i].s = (i / count - state.inwardPhase + 10) % 1;
    }
    // Simple insertion sort on 16 items (zero allocations, faster than Array.prototype.sort)
    for (let i = 1; i < count; i++) {
      const keySlot = this.sortPool[i].slot;
      const keyS = this.sortPool[i].s;
      let j = i - 1;
      while (j >= 0 && this.sortPool[j].s < keyS) {
        this.sortPool[j + 1].slot = this.sortPool[j].slot;
        this.sortPool[j + 1].s = this.sortPool[j].s;
        j--;
      }
      this.sortPool[j + 1].slot = keySlot;
      this.sortPool[j + 1].s = keyS;
    }

    const densityScale = 0.60 / Math.pow(count / 16, 0.52);
    const xs = this.ptsX;
    const ys = this.ptsY;

    for (let idx = 0; idx < count; idx++) {
      const slot = this.sortPool[idx].slot;
      const s = this.sortPool[idx].s;

      let uOut = 0;
      let rOffset = 0;
      let lifeAlpha = 0;
      if (s >= rimS) {
        uOut = (s - rimS) / (1 - rimS);
        const rNorm = 0.17 * uOut + 0.83 * Math.pow(uOut, 1.85);
        rOffset = rNorm * maxRadialSpan * dragScale;
        lifeAlpha = Math.pow(smoothstep(1.0, 0.0, uOut), 1.24);
      } else {
        const uIn = s / rimS;
        rOffset = -0.95 * Math.pow(1 - uIn, 1.45);
        lifeAlpha = Math.pow(smoothstep(0.0, 1.0, uIn), 1.45);
      }
      if (lifeAlpha < 0.006) continue;

      const Rk = softCap(horizonR + rOffset, maxHeadroom);
      const posRadialOffset = Math.max(0, Rk - horizonR);
      const rawLagX = minThumbX + this.sampleDepthLag(state, s) * travelSpan;
      const maxShift = posRadialOffset * 0.42;
      const cxK = maxShift > 0.01 ? thumbX + maxShift * Math.tanh((rawLagX - thumbX) / maxShift) : thumbX;

      const radWave = this.evalRadialWave(state.clickWaves, s);
      const waveRadialPush = radWave.radialPush;
      const waveGlowBoost = radWave.glowBoost;

      const wingDrop = -1.0 + Math.pow(uOut, 1.15) * 4.4;
      const filletRatio = 0.48 + Math.pow(uOut, 0.85) * 0.58;
      const filletRatioL = filletRatio * 0.86;
      const filletRatioR = filletRatio * 1.20;

      const rFloor = Math.max(3.4, horizonR - 1.0 * smoothstep(0.20, 0.0, s));
      const RkEff = softCap(Math.max(rFloor, Rk + waveRadialPush), maxHeadroom);
      const outerOverlapMask = 0.24 + 0.76 * Math.pow(smoothstep(0.08, 0.76, s), 1.15);

      const baseInset = 4 + Math.pow(uOut, 1.10) * 46;
      const xVis0 = x0 + baseInset * slot.leftBias;
      const xVis1 = x1 - baseInset * slot.rightBias;
      const visSpan = Math.max(36, xVis1 - xVis0);
      const endPow = 0.66 + uOut * 0.54;
      const drift = waveT * slot.speed * 0.54 - travelPhase * 0.36;
      const sFreq = slot.freq;

      const evalWingY = (x: number): number => {
        const uGlobal = clamp((x - x0) / span, 0, 1);
        const uVis = clamp((x - xVis0) / visSpan, 0, 1);
        const endEnv = Math.pow(Math.sin(Math.PI * uVis), endPow);
        const tipPinch = smoothstep(0, 16, Math.min(x - x0, x1 - x));

        const dxOrb = x - cxK;
        const absDx = Math.abs(dxOrb);
        const sideFilletRatio = dxOrb < 0 ? filletRatioL : filletRatioR;
        const joinStart = RkEff * (1.22 + 0.88 * sideFilletRatio);
        const jSmooth = smoothstep(joinStart, joinStart + Math.max(28, RkEff * 1.45), absDx);
        const joinSmooth = jSmooth * jSmooth;
        const wingDistMask = smoothstep(joinStart * 1.02, joinStart + Math.max(34, RkEff * 1.65), absDx);

        const asymWingTilt = 2.4 * Math.tanh(dxOrb * 0.0085) * (0.45 + 0.55 * uOut);
        const nearOrbEnv = Math.exp(-Math.pow(absDx / (RkEff * 4.2), 2));
        const subtleTilt =
          (asymWingTilt + 3.0 * Math.tanh(dxOrb * 0.011) * nearOrbEnv * (0.4 + 0.6 * uOut)) * joinSmooth;

        const microWave =
          (Math.sin(uGlobal * Math.PI * (2.4 * sFreq) + slot.seed + drift) +
            Math.sin(uGlobal * Math.PI * (5.4 * sFreq) - slot.seed * 0.74 - drift * 0.62) * 0.44) /
          1.44;
        const phi1 = uGlobal * Math.PI * 3.8 - waveT * 0.94 + s * Math.PI * 2.45 - travelPhase * 0.48;
        const phi2 = uGlobal * Math.PI * 6.2 + waveT * 0.62 - s * Math.PI * 3.05 + travelPhase * 0.24;
        const beat = 0.54 + 0.46 * Math.sin(uGlobal * Math.PI * 2.0 - waveT * 0.42 + s * Math.PI * 1.15);
        const rhythmicWave = (Math.sin(phi1) + 0.46 * Math.sin(phi2)) * 0.72 * beat;

        const probeBell = probeNudge > 0.01 ? Math.exp(-Math.pow((x - probeX) / (18 + uOut * 14), 2)) : 0;
        const probeLift = -probeNudge * probeBell * (1 - uOut * 0.45) * joinSmooth;
        const clickLift = -this.evalWingWave(state.clickWaves, Math.abs(x - thumbX), span, s) * endEnv * joinSmooth;

        const baseOffset =
          wingDrop * (0.46 + 0.54 * endEnv) + microWave * (1.25 + 2.35 * uOut) * waveAmp * endEnv * joinSmooth;
        const braidWave =
          rhythmicWave * (2.4 + 4.4 * uOut) * outerOverlapMask * (0.38 + 0.62 * wingDistMask) * waveAmp * endEnv * joinSmooth;

        const rawOffset = (baseOffset + subtleTilt + braidWave + probeLift + clickLift) * tipPinch;
        const smoothOffset =
          rawOffset >= 0
            ? maxDown * Math.tanh(rawOffset / maxDown)
            : -maxUp * Math.tanh(-rawOffset / maxUp);
        return trackY + smoothOffset;
      };

      const rFilletBaseL = Math.max(3.2, RkEff * filletRatioL);
      const rFilletBaseR = Math.max(3.6, RkEff * filletRatioR);
      const leftBound = Math.max(2, x0 - 10);
      const rightBound = Math.min(logicalWidth - 2, x1 + 10);
      const leftRoom = Math.max(RkEff + 3.5, cxK - leftBound);
      const rightRoom = Math.max(RkEff + 3.5, rightBound - cxK);

      let yWingL = trackY;
      let yWingR = trackY;
      let xFL = Math.min(Math.sqrt(Math.max(4, RkEff * RkEff + 1.4 * RkEff * rFilletBaseL)), leftRoom);
      let xFR = Math.min(Math.sqrt(Math.max(4, RkEff * RkEff + 1.4 * RkEff * rFilletBaseR)), rightRoom);
      for (let pass = 0; pass < 3; pass++) {
        yWingL = evalWingY(cxK - xFL);
        yWingR = evalWingY(cxK + xFR);
        const dyL = orbCy - yWingL + rFilletBaseL;
        const dyR = orbCy - yWingR + rFilletBaseR;
        const sumRL = RkEff + rFilletBaseL;
        const sumRR = RkEff + rFilletBaseR;
        xFL = Math.min(Math.sqrt(Math.max(4, sumRL * sumRL - dyL * dyL)), leftRoom);
        xFR = Math.min(Math.sqrt(Math.max(4, sumRR * sumRR - dyR * dyR)), rightRoom);
      }

      const uWingL = orbCy - yWingL;
      const uWingR = orbCy - yWingR;
      const rfL = Math.max(2.6, (xFL * xFL + uWingL * uWingL - RkEff * RkEff) / Math.max(1.6, 2 * (RkEff - uWingL)));
      const rfR = Math.max(2.6, (xFR * xFR + uWingR * uWingR - RkEff * RkEff) / Math.max(1.6, 2 * (RkEff - uWingR)));

      const xLeftJoin = cxK - xFL;
      const xRightJoin = cxK + xFR;
      const yFLCenter = yWingL - rfL;
      const yFRCenter = yWingR - rfR;
      const phiL = Math.atan2(orbCy - yFLCenter, xFL);
      const phiR = Math.atan2(orbCy - yFRCenter, xFR);

      const xDrawStart = Math.max(leftBound, Math.min(xVis0, xLeftJoin - 12));
      const xDrawEnd = Math.min(rightBound, Math.max(xVis1, xRightJoin + 12));

      let n = 0;
      const leftLen = Math.max(0, xLeftJoin - xDrawStart);
      const leftSteps = Math.max(6, Math.min(80, Math.ceil(leftLen / 4.2)));
      for (let i = 0; i < leftSteps; i++) {
        const x = xDrawStart + leftLen * (i / leftSteps);
        xs[n] = x;
        ys[n++] = evalWingY(x);
      }

      const filletSteps = 12;
      for (let i = 0; i < filletSteps; i++) {
        const a = Math.PI * 0.5 + (i / filletSteps) * (phiL - Math.PI * 0.5);
        xs[n] = xLeftJoin + rfL * Math.cos(a);
        ys[n++] = yFLCenter + rfL * Math.sin(a);
      }

      const arcSteps = 44;
      const thetaStart = Math.PI + phiL;
      const thetaEnd = Math.PI * 2 - phiR;
      for (let i = 0; i <= arcSteps; i++) {
        const t = i / arcSteps;
        const theta = thetaStart + (thetaEnd - thetaStart) * t;
        const sSin = Math.sin(Math.PI * t);
        const maskC1 = sSin * sSin;
        const asymArch = -Math.cos(theta) * (0.095 * RkEff) * maskC1;
        const coh1 = Math.sin(theta * 3.0 - waveT * 0.88 + s * Math.PI * 2.55);
        const coh2 = Math.sin(theta * 5.0 + waveT * 0.58 - s * Math.PI * 3.15) * 0.44;
        const rhythmicDisp = (coh1 + coh2) * 2.3 * outerOverlapMask * waveAmp * maskC1;
        const fineShimmer =
          Math.sin(theta * (2.5 + sFreq) + slot.seed + waveT * slot.speed * 0.46) *
          (0.14 + 0.36 * uOut) *
          waveAmp *
          maskC1;
        const rLocal = softCap(
          Math.max(rFloor, RkEff + asymArch + rhythmicDisp + fineShimmer + waveRadialPush * 0.16 * maskC1),
          maxHeadroom
        );
        xs[n] = cxK + rLocal * Math.cos(theta);
        ys[n++] = orbCy + rLocal * Math.sin(theta);
      }

      for (let i = 1; i <= filletSteps; i++) {
        const b = Math.PI - phiR + (i / filletSteps) * (Math.PI * 0.5 - (Math.PI - phiR));
        xs[n] = xRightJoin + rfR * Math.cos(b);
        ys[n++] = yFRCenter + rfR * Math.sin(b);
      }

      const rightLen = Math.max(0, xDrawEnd - xRightJoin);
      const rightSteps = Math.max(6, Math.min(80, Math.ceil(rightLen / 4.2)));
      for (let i = 1; i <= rightSteps; i++) {
        const x = xRightJoin + rightLen * (i / rightSteps);
        xs[n] = x;
        ys[n++] = evalWingY(x);
      }

      const innerBias = Math.pow(1 - uOut, 3.0);
      const baseAlpha = 0.58 * lifeAlpha * slot.highlightBias * densityScale;
      const peakAlpha = clamp(baseAlpha * (1.04 + activeStrength * 0.34 + waveGlowBoost * 0.55), 0, 0.84);
      const wingAlpha = clamp(peakAlpha * 0.28 * (0.90 + activeStrength * 0.16), 0, 0.28);

      const grad = this.buildPrismaticFlowGradient(
        ctx,
        p,
        state,
        xDrawStart,
        xDrawEnd,
        cxK,
        horizonR,
        peakAlpha,
        wingAlpha,
        vNorm,
        slot.colorOffset + uOut * 0.42,
        slot.colorSpeed,
        slot.streamPhase,
        slot.streamSpeed,
        innerBias
      );

      const contourGlow =
        lifeAlpha *
        (0.14 * (1 - uOut * 0.72) +
          Math.pow(state.hoverEnergy, 1.45) * 0.38 +
          Math.pow(state.dragEnergy, 1.25) * 0.52 +
          probeOrbBlend * 0.42 +
          state.pressGlow * 0.40 +
          waveGlowBoost * 0.85);

      const strokeWidth = clamp(
        (0.68 + (1 - uOut) * 0.42) * (0.92 + 0.12 * slot.highlightBias) + waveGlowBoost * 0.18,
        0.66,
        1.28
      );

      this.strokeFlatContourWithGlow(ctx, xs, ys, n, grad, strokeWidth, grad, contourGlow, false);
    }
  }

  private renderDelicateUnderCrescent(
    ctx: CanvasRenderingContext2D,
    p: ScrubberOpticalPalette,
    state: ScrubberOpticalState,
    geom: TrackGeometryMetrics,
    thumbX: number,
    orbCy: number,
    horizonR: number,
    activeStrength: number,
    probeOrbBlend: number
  ): void {
    const { minThumbX, travelSpan, logicalHeight } = geom;
    const count = 6;
    const rimS = 0.18;
    const maxRadialSpan = 2.4 + horizonR * 0.14 + state.dragEnergy * 0.9;
    const maxHeadroom = logicalHeight - orbCy - 4;
    const waveAmp = 0.52 * this.activeConfig.waveAmp;
    const xs = this.ptsX;
    const ys = this.ptsY;
    const rgb = this.scratchRgb;
    const core = p.coreRgb;

    for (let i = 0; i < count; i++) {
      this.sortPool[i].slot = UNDER_SLOTS[i];
      this.sortPool[i].s = (i / count - state.inwardPhase * 0.85 + 10) % 1;
    }
    for (let i = 1; i < count; i++) {
      const keySlot = this.sortPool[i].slot;
      const keyS = this.sortPool[i].s;
      let j = i - 1;
      while (j >= 0 && this.sortPool[j].s < keyS) {
        this.sortPool[j + 1].slot = this.sortPool[j].slot;
        this.sortPool[j + 1].s = this.sortPool[j].s;
        j--;
      }
      this.sortPool[j + 1].slot = keySlot;
      this.sortPool[j + 1].s = keyS;
    }

    for (let idx = 0; idx < count; idx++) {
      const slot = this.sortPool[idx].slot;
      const s = this.sortPool[idx].s;

      let uOut = 0;
      let rOffset = 0;
      let lifeAlpha = 0;
      if (s >= rimS) {
        uOut = (s - rimS) / (1 - rimS);
        rOffset = (0.22 * uOut + 0.78 * Math.pow(uOut, 1.65)) * maxRadialSpan;
        lifeAlpha = Math.pow(smoothstep(1.0, 0.0, uOut), 1.35);
      } else {
        const uIn = s / rimS;
        rOffset = -0.8 * Math.pow(1 - uIn, 1.4);
        lifeAlpha = Math.pow(smoothstep(0.0, 1.0, uIn), 1.4);
      }
      if (lifeAlpha < 0.006) continue;

      const Rk = softCap(horizonR + rOffset, maxHeadroom);
      const posRadialOffset = Math.max(0, Rk - horizonR);
      const rawLagX = minThumbX + this.sampleDepthLag(state, s * 0.45) * travelSpan;
      const maxShift = posRadialOffset * 0.35;
      const cxK = maxShift > 0.01 ? thumbX + maxShift * Math.tanh((rawLagX - thumbX) / maxShift) : thumbX;

      const radWave = this.evalRadialWave(state.clickWaves, s * 0.55);
      const rFloor = Math.max(3.4, horizonR - 1.0 * smoothstep(0.22, 0.0, s));
      const RkEff = softCap(Math.max(rFloor, Rk + radWave.radialPush * 0.46), maxHeadroom);

      const arcSteps = 32;
      const thetaStart = Math.PI * 0.16;
      const thetaEnd = Math.PI * 0.85;
      let n = 0;
      for (let i = 0; i <= arcSteps; i++) {
        const t = i / arcSteps;
        const theta = thetaStart + (thetaEnd - thetaStart) * t;
        const sSin = Math.sin(Math.PI * t);
        const maskC1 = sSin * sSin;
        const asymUnder = -Math.cos(theta) * (0.08 * RkEff) * maskC1;
        const micro = Math.sin(theta * 4.0 + slot.seed - state.waveClock * 0.75) * 0.28 * waveAmp * maskC1;
        const rLocal = softCap(Math.max(rFloor, RkEff + asymUnder + micro), maxHeadroom);
        xs[n] = cxK + rLocal * Math.cos(theta);
        ys[n++] = orbCy + rLocal * Math.sin(theta);
      }

      const grad = ctx.createLinearGradient(cxK - RkEff * 0.94, 0, cxK + RkEff * 0.94, 0);
      const flowT = state.waveClock * 0.80;
      const peakA = clamp(0.76 * lifeAlpha * (0.94 + activeStrength * 0.28 + radWave.glowBoost * 0.42), 0, 0.88);
      const stops = 9;
      for (let i = 0; i <= stops; i++) {
        const u = i / stops;
        const endFade = Math.pow(Math.sin(Math.PI * u), 1.38);
        const doppler = 1.24 - 0.54 * u;
        sampleSpectrumInto(p, slot.colorOffset + u * 0.85 - flowT * 0.08 + uOut * 0.38, (1 - uOut) * 0.45, rgb);
        const hot = clamp(Math.pow(endFade, 1.65) * (0.52 + state.dragEnergy * 0.22) * doppler, 0, 1);
        grad.addColorStop(
          u,
          rgbaStr(
            Math.round(rgb[0] + (core[0] - rgb[0]) * hot),
            Math.round(rgb[1] + (core[1] - rgb[1]) * hot),
            Math.round(rgb[2] + (core[2] - rgb[2]) * hot),
            clamp(peakA * endFade * doppler, 0, 0.88)
          )
        );
      }

      const crescentGlow =
        lifeAlpha *
        (0.16 +
          Math.pow(state.hoverEnergy, 1.5) * 0.34 +
          Math.pow(state.dragEnergy, 1.3) * 0.48 +
          probeOrbBlend * 0.38 +
          radWave.glowBoost * 0.78);

      this.strokeFlatContourWithGlow(ctx, xs, ys, n, grad, 0.78 + (1 - uOut) * 0.28, grad, crescentGlow, false);
    }
  }

  private renderForegroundLightRibbonAndProbe(
    ctx: CanvasRenderingContext2D,
    p: ScrubberOpticalPalette,
    state: ScrubberOpticalState,
    geom: TrackGeometryMetrics,
    thumbX: number,
    probeX: number,
    horizonR: number,
    activeStrength: number,
    vNorm: number,
    speedEnergy: number,
    probeOrbBlend: number
  ): void {
    const { x0, x1, span, trackY, logicalWidth } = geom;
    const centerWave = this.evalRadialWave(state.clickWaves, 0.14);
    const centerWaveGlow = centerWave.glowBoost;
    const centerWavePush = centerWave.radialPush;

    const ribbonWaistDip = horizonR * 0.11;
    const waveAmp = 0.52 * this.activeConfig.waveAmp;
    const waveT = state.waveClock;
    const probeActive = state.probePresence * (1 - state.dragEnergy);
    const probeEyeWeight = probeActive * (1 - probeOrbBlend);
    const probeEyeR = 4.6;
    const xs = this.ptsX;
    const ys = this.ptsY;
    const rgb = this.scratchRgb;
    const rgb2 = this.scratchRgb2;
    const core = p.coreRgb;

    const evalCoreRibbonY = (x: number): number => {
      const u = clamp((x - x0) / span, 0, 1);
      const dx = x - thumbX;
      const orbEnv = Math.exp(-Math.pow(dx / (horizonR * 2.55), 2));
      const endEnv = Math.pow(Math.sin(Math.PI * u), 0.62);
      const perspTilt = 4.4 * Math.tanh((dx * -0.042) / 4.4) * orbEnv;
      const wingBreathe =
        (Math.sin(u * Math.PI * 3.0 - waveT * 0.84 - state.travelPhase * 0.35) * 1.65 +
          Math.sin(u * Math.PI * 5.2 + waveT * 0.52) * 0.65) *
        waveAmp *
        endEnv *
        (1 - orbEnv * 0.72);
      return trackY + (ribbonWaistDip + centerWavePush * 0.14) * orbEnv + perspTilt + wingBreathe;
    };

    const strandReach = horizonR * 1.9 + 12;
    const strandLeftBound = Math.max(2, x0 - 10);
    const strandRightBound = Math.min(logicalWidth - 2, x1 + 10);
    for (let k = 0; k < EQUATOR_STRANDS.length; k++) {
      const sp = EQUATOR_STRANDS[k];
      const xa = Math.max(strandLeftBound, Math.min(x0 + sp.insetL * 0.75, thumbX - strandReach));
      const xb = Math.min(strandRightBound, Math.max(x1 - sp.insetR * 0.75, thumbX + strandReach));
      const sSpan = Math.max(40, xb - xa);
      const steps = Math.max(72, Math.min(140, Math.ceil(sSpan / 4.0)));
      const partDir = sp.dy <= 0 ? -1 : 1;

      let n = 0;
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const x = xa + sSpan * u;
        const uGlobal = clamp((x - x0) / span, 0, 1);
        const dx = x - thumbX;
        const absDx = Math.abs(dx);
        const endEnv = Math.pow(Math.sin(Math.PI * u), 0.60);
        const orbEnv = Math.exp(-Math.pow(dx / (horizonR * (2.9 + k * 0.52)), 2));
        const tipFade = smoothstep(0, 12, Math.min(x - xa, xb - x));
        const waistEnv = Math.max(endEnv, orbEnv * tipFade);

        const perspTilt = 5.8 * Math.tanh((dx * sp.tilt * 1.18) / 5.8) * orbEnv;
        const waistY = sp.dy * (0.28 + 0.72 * orbEnv) + (ribbonWaistDip + centerWavePush * 0.15) * orbEnv + perspTilt;

        const wingTravel =
          (Math.sin(uGlobal * Math.PI * (3.2 + k * 0.75) + sp.phase - waveT * (0.76 + k * 0.08) - state.travelPhase * 0.44) *
            (1.55 + k * 0.36) +
            Math.sin(uGlobal * Math.PI * (5.8 + k * 0.45) - sp.phase * 0.7 + waveT * 0.52) * (0.65 + k * 0.18)) *
          waveAmp *
          (1 - orbEnv * 0.52);

        const clickRipple = this.evalWingWave(state.clickWaves, absDx, span, 0.18 + k * 0.11) * 0.45;
        const probeBell = probeEyeWeight > 0.01 ? Math.exp(-Math.pow((x - probeX) / (15 + k * 2.2), 2)) : 0;
        const hoverPart = partDir * probeEyeR * (0.65 + (1 - k / EQUATOR_STRANDS.length) * 0.35) * probeBell * probeEyeWeight;

        xs[n] = x;
        ys[n++] = trackY + waistY * waistEnv + (wingTravel + clickRipple + hoverPart) * endEnv;
      }

      const peakA = clamp(sp.alpha * 0.84 * (0.94 + activeStrength * 0.28 + speedEnergy * 0.16 + centerWaveGlow * 0.30), 0, 0.84);
      const wingA = clamp(sp.alpha * 0.24 * (0.88 + activeStrength * 0.20), 0, 0.24);
      const grad = this.buildPrismaticFlowGradient(
        ctx,
        p,
        state,
        xa,
        xb,
        thumbX,
        horizonR,
        peakA,
        wingA,
        vNorm,
        sp.colorOff,
        0.075,
        sp.phase,
        sp.speed,
        k === 0 ? 0.45 : 0.0
      );

      const strandGlow =
        (0.14 +
          Math.pow(state.hoverEnergy, 1.5) * 0.30 +
          Math.pow(state.dragEnergy, 1.3) * 0.48 +
          probeOrbBlend * 0.28 +
          state.pressGlow * 0.34 +
          centerWaveGlow * 0.56) *
        (0.55 + 0.45 * (1 - k / EQUATOR_STRANDS.length));

      this.strokeFlatContourWithGlow(
        ctx,
        xs,
        ys,
        n,
        grad,
        sp.width * 0.94 + (k === 2 ? state.dragEnergy * 0.18 : 0),
        grad,
        strandGlow,
        false
      );
    }

    const coreSteps = Math.max(84, Math.min(160, Math.ceil(span / 3.6)));
    let coreN = 0;
    for (let i = 0; i <= coreSteps; i++) {
      const x = x0 + (i / coreSteps) * span;
      const probeBell = probeEyeWeight > 0.01 ? Math.exp(-Math.pow((x - probeX) / 14, 2)) : 0;
      this.coreX[coreN] = x;
      this.coreY[coreN++] = evalCoreRibbonY(x) - probeEyeR * 0.62 * probeBell * probeEyeWeight;
    }

    const trackGrad = ctx.createLinearGradient(x0, 0, x1, 0);
    const focusU = clamp((thumbX - x0) / span, 0.02, 0.98);
    const leadU = clamp(focusU - 0.016 + vNorm * 0.028, 0.02, 0.98);
    const coreOrbSigma = clamp((horizonR * 2.45 + 12) / span, 0.042, 0.13);
    const flowT = waveT * 0.80;

    const stopCount = this.buildAdaptiveStopList(18, span, focusU, leadU, horizonR);
    for (let i = 0; i < stopCount; i++) {
      const u = this.gradStops[i];
      const endFade = Math.pow(Math.sin(Math.PI * u), 1.15);
      const sideT = smoothstep(focusU - 0.05, focusU + 0.05, u);

      sampleSpectrumInto(p, 0.42 + u * 0.9 - flowT * 0.09, 0, rgb);
      const pR = rgb[0] + (core[0] - rgb[0]) * 0.22;
      const pG = rgb[1] + (core[1] - rgb[1]) * 0.22;
      const pB = rgb[2] + (core[2] - rgb[2]) * 0.22;

      sampleSpectrumInto(p, 0.10 + u * 0.8 - flowT * 0.07, 0.25, rgb2);
      const rR = rgb2[0] + (p.deepRgb[0] - rgb2[0]) * 0.34;
      const rG = rgb2[1] + (p.deepRgb[1] - rgb2[1]) * 0.34;
      const rB = rgb2[2] + (p.deepRgb[2] - rgb2[2]) * 0.34;

      const sR = pR + (rR - pR) * sideT;
      const sG = pG + (rG - pG) * sideT;
      const sB = pB + (rB - pB) * sideT;
      const sideAlpha = 0.38 * (1 - sideT) + 0.20 * sideT;

      const dOrb = (u - leadU) / coreOrbSigma;
      const orbBell = Math.pow(Math.exp(-0.5 * dOrb * dOrb), 1.38);
      const hot = clamp(orbBell * (0.86 + state.dragEnergy * 0.14), 0, 0.95);
      const distToEndPx = Math.min(u, 1 - u) * span;
      const tipFade = smoothstep(0, 12, distToEndPx);
      const effectiveFade = Math.max(endFade, smoothstep(0.08, 0.62, orbBell) * tipFade);
      const alpha =
        effectiveFade * clamp(sideAlpha + orbBell * (0.56 + activeStrength * 0.18 + centerWaveGlow * 0.20), 0, 0.92);
      trackGrad.addColorStop(
        u,
        rgbaStr(
          Math.round(sR + (core[0] - sR) * hot),
          Math.round(sG + (core[1] - sG) * hot),
          Math.round(sB + (core[2] - sB) * hot),
          alpha
        )
      );
    }

    const coreGlow =
      0.18 +
      Math.pow(state.hoverEnergy, 1.5) * 0.34 +
      Math.pow(state.dragEnergy, 1.3) * 0.50 +
      probeOrbBlend * 0.32 +
      state.pressGlow * 0.38 +
      centerWaveGlow * 0.56;

    this.strokeFlatContourWithGlow(ctx, this.coreX, this.coreY, coreN, trackGrad, 0.92 + state.dragEnergy * 0.18, trackGrad, coreGlow, false);

    // Contour-framed mouse hover indicator (no fixed circle)
    if (probeActive > 0.008) {
      const probeTrackWeight = probeActive * (1 - probeOrbBlend * 0.72);
      const halfSpan = 48;
      const gx0 = probeX - halfSpan;
      const gx1 = probeX + halfSpan;
      const probeGrad = ctx.createLinearGradient(gx0, 0, gx1, 0);

      for (let i = 0; i <= 10; i++) {
        const t = i / 10;
        const d = (t - 0.5) * 2;
        const xPos = gx0 + t * (gx1 - gx0);
        const uTrack = clamp((xPos - x0) / span, 0, 1);
        const endFade = Math.pow(Math.sin(Math.PI * uTrack), 1.15);
        const bell = Math.pow(Math.max(0, Math.cos(d * Math.PI * 0.5)), 2.6) * endFade;
        sampleSpectrumInto(p, 0.35 + t * 0.45 - flowT * 0.10, 0, rgb);
        const hot = Math.pow(bell, 1.5) * 0.45;
        probeGrad.addColorStop(
          t,
          rgbaStr(
            Math.round(rgb[0] + (core[0] - rgb[0]) * hot),
            Math.round(rgb[1] + (core[1] - rgb[1]) * hot),
            Math.round(rgb[2] + (core[2] - rgb[2]) * hot),
            bell * 0.56 * probeTrackWeight
          )
        );
      }

      let subN = 0;
      for (let i = 0; i < coreN; i++) {
        if (this.coreX[i] >= gx0 - 4 && this.coreX[i] <= gx1 + 4 && subN < this.subX.length) {
          this.subX[subN] = this.coreX[i];
          this.subY[subN++] = this.coreY[i];
        }
      }
      if (subN >= 2) {
        this.strokeFlatContourWithGlow(ctx, this.subX, this.subY, subN, probeGrad, 0.96, probeGrad, probeTrackWeight * 0.68, false);
      }

      if (probeEyeWeight > 0.01) {
        const probeY = evalCoreRibbonY(probeX);
        const ringCount = 5;
        const rimS = 0.18;
        const maxProbeSpan = 5.4;

        for (let i = 0; i < ringCount; i++) {
          const slot = UNDER_SLOTS[i + 4];
          const s = (i / ringCount - state.inwardPhase * 1.15 + 10) % 1;
          let uOut = 0;
          let rOff = 0;
          let lifeA = 0;
          if (s >= rimS) {
            uOut = (s - rimS) / (1 - rimS);
            rOff = (0.22 * uOut + 0.78 * Math.pow(uOut, 1.7)) * maxProbeSpan;
            lifeA = Math.pow(smoothstep(1.0, 0.0, uOut), 1.35);
          } else {
            const uIn = s / rimS;
            rOff = -0.8 * Math.pow(1 - uIn, 1.4);
            lifeA = Math.pow(smoothstep(0.0, 1.0, uIn), 1.45);
          }
          if (lifeA < 0.01) continue;

          const rBase = probeEyeR + rOff;
          const segs = 24;
          for (let j = 0; j < segs; j++) {
            const a = (j / segs) * Math.PI * 2;
            const asym = -Math.cos(a) * 0.32;
            const wob =
              (Math.sin(a * 2.0 - waveT * 1.1 + s * 5.0) * 0.42 +
                Math.sin(a * 3.0 + slot.seed + waveT * 0.75) * 0.28) *
              (0.25 + 0.75 * uOut) *
              waveAmp;
            const rLoc = Math.max(2.6, rBase + asym + wob);
            xs[j] = probeX + rLoc * Math.cos(a);
            ys[j] = probeY + rLoc * Math.sin(a);
          }

          const angFlow = waveT * 0.55 + slot.seed;
          const rg = ctx.createLinearGradient(
            probeX + Math.cos(angFlow) * rBase,
            probeY + Math.sin(angFlow) * rBase,
            probeX - Math.cos(angFlow) * rBase,
            probeY - Math.sin(angFlow) * rBase
          );
          sampleSpectrumInto(p, slot.colorOffset - flowT * 0.12, 0.15, rgb);
          sampleSpectrumInto(p, slot.colorOffset + 0.42 - flowT * 0.12, 0.35, rgb2);
          const aPeak = clamp(0.60 * lifeA * probeEyeWeight, 0, 0.72);
          rg.addColorStop(0.0, rgbaStr(rgb[0], rgb[1], rgb[2], aPeak * 0.48));
          rg.addColorStop(
            0.5,
            rgbaStr(
              Math.round(rgb2[0] + (core[0] - rgb2[0]) * 0.42),
              Math.round(rgb2[1] + (core[1] - rgb2[1]) * 0.42),
              Math.round(rgb2[2] + (core[2] - rgb2[2]) * 0.42),
              aPeak
            )
          );
          rg.addColorStop(1.0, rgbaStr(rgb[0], rgb[1], rgb[2], aPeak * 0.42));

          this.strokeFlatContourWithGlow(ctx, xs, ys, segs, rg, 0.66 + (1 - uOut) * 0.24, rg, lifeA * probeEyeWeight * 0.62, true);
        }
      }
    }
  }

  renderPinButton(
    pinCtx: CanvasRenderingContext2D,
    p: ScrubberOpticalPalette,
    state: ScrubberOpticalState,
    w: number,
    h: number,
    renderScale: number,
    hasWebGL: boolean
  ): void {
    const cx = w * 0.5;
    const cy = h * 0.5;
    const pinHover = state.pin.hoverEnergy;
    const pinLock = state.pin.pinnedEnergy;
    const pinActive = clamp(Math.max(pinHover * 0.85, pinLock), 0, 1);
    const baseR = 11.2 + pinHover * 0.85 + pinLock * 0.65;
    const maxRadialSpan = 10.6 + pinHover * 1.6 - pinLock * 1.4;
    const rimS = 0.18;
    const waveAmp = 0.48 * this.activeConfig.waveAmp;
    const waveT = state.waveClock;
    const count = 6;
    const xs = this.ptsX;
    const ys = this.ptsY;
    const rgb = this.scratchRgb;
    const core = p.coreRgb;

    pinCtx.save();
    pinCtx.setTransform(renderScale, 0, 0, renderScale, 0, 0);
    pinCtx.imageSmoothingEnabled = true;
    pinCtx.imageSmoothingQuality = "high";
    pinCtx.clearRect(0, 0, w, h);

    if (!hasWebGL) {
      const vg = pinCtx.createRadialGradient(cx, cy, 0, cx, cy, baseR * 1.05);
      const cap = 0.28 + 0.22 * pinLock;
      sampleSpectrumInto(p, waveT * 0.14 + 0.12, 0.2, rgb);
      vg.addColorStop(0.0, rgbaStr(rgb[0], rgb[1], rgb[2], cap * 0.82));
      sampleSpectrumInto(p, waveT * 0.14 + 0.54, 0.35, rgb);
      vg.addColorStop(0.58, rgbaStr(rgb[0], rgb[1], rgb[2], cap * 0.42));
      vg.addColorStop(1.0, rgbaStr(p.coolRimRgb[0], p.coolRimRgb[1], p.coolRimRgb[2], 0));
      pinCtx.beginPath();
      pinCtx.arc(cx, cy, baseR * 1.05, 0, Math.PI * 2);
      pinCtx.fillStyle = vg;
      pinCtx.fill();
    }

    for (let i = 0; i < count; i++) {
      this.sortPool[i].slot = PIN_SLOTS[i];
      this.sortPool[i].s = (i / count - state.inwardPhase * 0.92 + 10) % 1;
    }
    for (let i = 1; i < count; i++) {
      const keySlot = this.sortPool[i].slot;
      const keyS = this.sortPool[i].s;
      let j = i - 1;
      while (j >= 0 && this.sortPool[j].s < keyS) {
        this.sortPool[j + 1].slot = this.sortPool[j].slot;
        this.sortPool[j + 1].s = this.sortPool[j].s;
        j--;
      }
      this.sortPool[j + 1].slot = keySlot;
      this.sortPool[j + 1].s = keyS;
    }

    const maxPinR = Math.min(cx, cy) - 2.5;
    for (let idx = 0; idx < count; idx++) {
      const slot = this.sortPool[idx].slot;
      const s = this.sortPool[idx].s;

      let uOut = 0;
      let rOffset = 0;
      let lifeAlpha = 0;
      if (s >= rimS) {
        uOut = (s - rimS) / (1 - rimS);
        rOffset = (0.20 * uOut + 0.80 * Math.pow(uOut, 1.75)) * maxRadialSpan;
        lifeAlpha = Math.pow(smoothstep(1.0, 0.0, uOut), 1.32);
      } else {
        const uIn = s / rimS;
        rOffset = -1.25 * Math.pow(1 - uIn, 1.45);
        lifeAlpha = Math.pow(smoothstep(0.0, 1.0, uIn), 1.45);
      }
      if (lifeAlpha < 0.008) continue;

      const pinWave = this.evalRadialWave(state.pin.clickWaves, s);
      const Rk = softCap(Math.max(baseR - 1.4, baseR + rOffset + pinWave.radialPush * 0.62), maxPinR - 0.5);
      const outerMask = Math.pow(smoothstep(0.18, 0.88, s), 1.25);

      const ringSteps = 36;
      for (let i = 0; i < ringSteps; i++) {
        const theta = (i / ringSteps) * Math.PI * 2;
        const coh =
          (Math.sin(theta * 3.0 - waveT * 0.88 + s * Math.PI * 2.4) +
            0.42 * Math.sin(theta * 5.0 + waveT * 0.60 - s * Math.PI * 3.0)) *
          (1.15 * outerMask + 0.22) *
          waveAmp *
          (1 - pinLock * 0.35);
        const shimmer = Math.sin(theta * 2.0 + slot.seed + waveT * slot.speed * 0.52) * (0.22 + 0.35 * uOut) * waveAmp;
        const rLocal = softCap(Math.max(baseR - 1.4, Rk + coh + shimmer), maxPinR);
        xs[i] = cx + rLocal * Math.cos(theta);
        ys[i] = cy + rLocal * Math.sin(theta);
      }

      const angleFlow = waveT * 0.38 + slot.seed;
      const ringGrad = pinCtx.createLinearGradient(
        cx + Math.cos(angleFlow) * Rk,
        cy + Math.sin(angleFlow) * Rk,
        cx - Math.cos(angleFlow) * Rk,
        cy - Math.sin(angleFlow) * Rk
      );

      const peakA = clamp(0.54 * lifeAlpha * (0.72 + pinHover * 0.36 + pinLock * 0.44 + pinWave.glowBoost * 0.55), 0, 0.82);
      const hotFactor = (0.26 + pinLock * 0.32 + pinHover * 0.20) * (1 - uOut * 0.65);
      for (let j = 0; j <= 6; j++) {
        const u = j / 6;
        sampleSpectrumInto(p, slot.colorOffset + u * 0.85 - waveT * 0.08 + uOut * 0.35, (1 - uOut) * 0.55, rgb);
        const mod = 0.56 + 0.44 * Math.sin(u * Math.PI);
        ringGrad.addColorStop(
          u,
          rgbaStr(
            Math.round(rgb[0] + (core[0] - rgb[0]) * hotFactor),
            Math.round(rgb[1] + (core[1] - rgb[1]) * hotFactor),
            Math.round(rgb[2] + (core[2] - rgb[2]) * hotFactor),
            peakA * mod
          )
        );
      }

      const ringGlow =
        lifeAlpha *
        (0.10 +
          Math.pow(pinHover, 1.4) * 0.42 +
          pinLock * 0.42 +
          state.pin.pressGlow * 0.48 +
          pinWave.glowBoost * 0.86);

      this.strokeFlatContourWithGlow(pinCtx, xs, ys, ringSteps, ringGrad, 0.80 + (1 - uOut) * 0.34 + pinLock * 0.14, ringGrad, ringGlow, true);
    }

    // Abstract optical prism-anchor glyph centered in both unpinned (-36 deg) & pinned (0 deg + cradle) states
    const glyphWaveGlow = this.evalRadialWave(state.pin.clickWaves, 0.15).glowBoost;
    const glyphGlow =
      0.16 +
      Math.pow(pinHover, 1.35) * 0.44 +
      pinLock * 0.46 +
      state.pin.pressGlow * 0.52 +
      glyphWaveGlow * 0.64;

    sampleSpectrumInto(p, 0.36 - waveT * 0.07, 0.35, rgb);
    const gMix = 0.54 + pinActive * 0.36;
    const gR = Math.round(rgb[0] + (core[0] - rgb[0]) * gMix);
    const gG = Math.round(rgb[1] + (core[1] - rgb[1]) * gMix);
    const gB = Math.round(rgb[2] + (core[2] - rgb[2]) * gMix);
    const glyphColor = rgbaStr(gR, gG, gB, clamp(0.84 + pinHover * 0.12 + pinLock * 0.14, 0, 0.98));
    const glyphGlowColor = rgbaStr(
      Math.round(p.primaryRgb[0] + (core[0] - p.primaryRgb[0]) * 0.44),
      Math.round(p.primaryRgb[1] + (core[1] - p.primaryRgb[1]) * 0.44),
      Math.round(p.primaryRgb[2] + (core[2] - p.primaryRgb[2]) * 0.44),
      clamp(0.76 + pinActive * 0.22, 0, 1)
    );

    if (pinLock > 0.02) {
      const cradleAlpha = (0.78 + pinHover * 0.18) * pinLock;
      const cradleR = 7.6;
      const cradleCy = cy - 1.75;
      const sweep = Math.PI * (0.06 + 0.15 * pinLock);
      const arcSegs = 10;
      const cradleCol = rgbaStr(
        Math.round(gR + (core[0] - gR) * 0.55),
        Math.round(gG + (core[1] - gG) * 0.55),
        Math.round(gB + (core[2] - gB) * 0.55),
        cradleAlpha
      );
      for (let i = 0; i <= arcSegs; i++) {
        const aL = Math.PI * 0.56 + (i / arcSegs) * sweep;
        xs[i] = cx + Math.cos(aL) * cradleR;
        ys[i] = cradleCy + Math.sin(aL) * cradleR;
      }
      this.strokeFlatContourWithGlow(pinCtx, xs, ys, arcSegs + 1, cradleCol, 1.45 + pinLock * 0.2, glyphGlowColor, glyphGlow * pinLock, false);
      for (let i = 0; i <= arcSegs; i++) {
        const aR = Math.PI * 0.44 - (i / arcSegs) * sweep;
        xs[i] = cx + Math.cos(aR) * cradleR;
        ys[i] = cradleCy + Math.sin(aR) * cradleR;
      }
      this.strokeFlatContourWithGlow(pinCtx, xs, ys, arcSegs + 1, cradleCol, 1.45 + pinLock * 0.2, glyphGlowColor, glyphGlow * pinLock, false);
    }

    const tiltRad = -36 * (1 - pinLock) * (Math.PI / 180);
    const cosT = Math.cos(tiltRad);
    const sinT = Math.sin(tiltRad);
    const pivotY = -0.5;
    const ox = cx + 0.17 * (1 - pinLock);
    const oy = cy - 0.04 * (1 - pinLock) - 0.35 * pinLock;
    const wingSpread = 1.0 - pinLock * 0.12;

    const rx = (lx: number, ly: number) => ox + lx * cosT - (ly - pivotY) * sinT;
    const ry = (lx: number, ly: number) => oy + lx * sinT + (ly - pivotY) * cosT;

    const apexX = rx(0, -5.8), apexY = ry(0, -5.8);
    const wLX = rx(-3.9 * wingSpread, -1.1), wLY = ry(-3.9 * wingSpread, -1.1);
    const wRX = rx(3.9 * wingSpread, -1.1), wRY = ry(3.9 * wingSpread, -1.1);
    const iLX = rx(-2.0 * wingSpread, 0.1), iLY = ry(-2.0 * wingSpread, 0.1);
    const iRX = rx(2.0 * wingSpread, 0.1), iRY = ry(2.0 * wingSpread, 0.1);
    const nSX = rx(0, 0.9), nSY = ry(0, 0.9);
    const nTX = rx(0, 4.9), nTY = ry(0, 4.9);

    pinCtx.save();
    pinCtx.lineCap = "round";
    pinCtx.lineJoin = "round";

    // Build glyph path once for additive glow tiers and bold crisp core stroke
    const glyphLineWidth = 1.65;
    pinCtx.beginPath();
    pinCtx.moveTo(wLX, wLY);
    pinCtx.lineTo(apexX, apexY);
    pinCtx.lineTo(wRX, wRY);
    pinCtx.moveTo(wLX, wLY);
    pinCtx.lineTo(iLX, iLY);
    pinCtx.moveTo(wRX, wRY);
    pinCtx.lineTo(iRX, iRY);
    pinCtx.moveTo(nSX, nSY);
    pinCtx.lineTo(nTX, nTY);

    pinCtx.globalCompositeOperation = "screen";
    const gScale = glyphGlow * this.activeConfig.glowScale;
    const wScale = clamp(gScale, 0.45, 1.38);
    pinCtx.strokeStyle = glyphGlowColor;
    for (let t = 0; t < OUTLINE_GLOW_TIERS.length; t++) {
      const tier = OUTLINE_GLOW_TIERS[t];
      if (gScale < tier.minGlow) continue;
      pinCtx.lineWidth = glyphLineWidth + tier.extra * 0.72 * wScale;
      pinCtx.globalAlpha = clamp(tier.alpha * gScale * 0.92, 0, 0.42);
      pinCtx.stroke();
    }
    pinCtx.globalAlpha = 1;
    pinCtx.lineWidth = glyphLineWidth;
    pinCtx.strokeStyle = glyphColor;
    pinCtx.stroke();

    // Suspended diamond singularity spark
    const sparkR = 1.45 + pinHover * 0.28 + pinLock * 0.50;
    pinCtx.beginPath();
    pinCtx.moveTo(rx(0, -2.0 - sparkR), ry(0, -2.0 - sparkR));
    pinCtx.lineTo(rx(sparkR * 0.85, -2.0), ry(sparkR * 0.85, -2.0));
    pinCtx.lineTo(rx(0, -2.0 + sparkR), ry(0, -2.0 + sparkR));
    pinCtx.lineTo(rx(-sparkR * 0.85, -2.0), ry(-sparkR * 0.85, -2.0));
    pinCtx.closePath();
    const spMix = 0.50 + pinLock * 0.45;
    pinCtx.fillStyle = rgbaStr(
      Math.round(p.primaryRgb[0] + (core[0] - p.primaryRgb[0]) * spMix),
      Math.round(p.primaryRgb[1] + (core[1] - p.primaryRgb[1]) * spMix),
      Math.round(p.primaryRgb[2] + (core[2] - p.primaryRgb[2]) * spMix),
      clamp(0.42 + pinHover * 0.28 + pinLock * 0.52, 0, 0.96)
    );
    pinCtx.fill();

    pinCtx.restore();
    pinCtx.restore();
  }

  private renderFlowingFrameContours(
    targetCtx: CanvasRenderingContext2D,
    targetCanvas: HTMLCanvasElement,
    perim: PerimeterCache,
    p: ScrubberOpticalPalette,
    state: ScrubberOpticalState,
    logW: number,
    logH: number,
    boxW: number,
    boxH: number,
    cr: number,
    slots: readonly ContourSlot[],
    count: number,
    waveList: readonly ScrubberClickWave[],
    energy: number,
    maxRadialSpan: number,
    inwardDissolve: number,
    inwardRate: number,
    waveScale: number,
    renderScale: number,
    visibility: number,
    clearBefore: boolean
  ): void {
    const pixW = Math.round(logW * renderScale);
    const pixH = Math.round(logH * renderScale);
    if (targetCanvas.width !== pixW || targetCanvas.height !== pixH) {
      targetCanvas.width = pixW;
      targetCanvas.height = pixH;
    }

    targetCtx.save();
    targetCtx.setTransform(renderScale, 0, 0, renderScale, 0, 0);
    targetCtx.imageSmoothingEnabled = true;
    targetCtx.imageSmoothingQuality = "high";
    if (clearBefore) {
      targetCtx.clearRect(0, 0, logW, logH);
    }

    if (visibility < 0.008 || boxW < 8 || boxH < 8) {
      targetCtx.restore();
      return;
    }

    const cx = logW * 0.5;
    const cy = logH * 0.5;
    const hw = boxW * 0.5;
    const hh = boxH * 0.5;
    const rimS = 0.24;
    const ampN = clamp(this.activeConfig.waveAmp * 0.56, 0, 1.35);
    const baseWaveAmp = waveScale;
    const waveT = state.waveClock;
    const maxSafeOff = Math.max(4, Math.min(cx - hw, cy - hh) - 3.0);
    const steps = Math.max(48, Math.min(perim.bx.length, Math.round((boxW + boxH) * 0.28)));
    ensurePerimeterCache(perim, boxW, boxH, cr, steps);

    for (let i = 0; i < count; i++) {
      this.sortPool[i].slot = slots[i];
      this.sortPool[i].s = (i / count - state.inwardPhase * inwardRate + 10) % 1;
    }
    for (let i = 1; i < count; i++) {
      const keySlot = this.sortPool[i].slot;
      const keyS = this.sortPool[i].s;
      let j = i - 1;
      while (j >= 0 && this.sortPool[j].s < keyS) {
        this.sortPool[j + 1].slot = this.sortPool[j].slot;
        this.sortPool[j + 1].s = this.sortPool[j].s;
        j--;
      }
      this.sortPool[j + 1].slot = keySlot;
      this.sortPool[j + 1].s = keyS;
    }

    const xs = this.ptsX;
    const ys = this.ptsY;
    const rgb = this.scratchRgb;
    const core = p.coreRgb;
    const minOff = -(inwardDissolve + 1.5);

    // Keep thumbnail & readout contours smooth without click/release ripple pulses
    void waveList;

    for (let idx = 0; idx < count; idx++) {
      const slot = this.sortPool[idx].slot;
      const s = this.sortPool[idx].s;

      let uOut = 0;
      let rOffset = 0;
      let lifeAlpha = 0;
      if (s >= rimS) {
        uOut = (s - rimS) / (1 - rimS);
        rOffset = (0.16 * uOut + 0.84 * Math.pow(uOut, 1.72)) * maxRadialSpan;
        lifeAlpha = Math.pow(smoothstep(1.0, 0.0, uOut), 1.46);
      } else {
        const uIn = s / rimS;
        rOffset = -inwardDissolve * Math.pow(1 - uIn, 1.35);
        lifeAlpha = Math.pow(smoothstep(0.0, 1.0, uIn), 1.52);
      }
      if (lifeAlpha < 0.008) continue;

      const baseOff = softCap(Math.max(minOff, rOffset), maxSafeOff);
      // Coherent outer expansion stays locked to the feathered artwork/mist wave at the rim (uOut = 0)
      const layerAmp = baseWaveAmp * (1.0 + 0.16 * uOut);
      const layerLag = 0.20 * uOut;

      for (let i = 0; i < perim.steps; i++) {
        const coh = this.evalSharedPerimeterWave(perim.theta[i], waveT, ampN, layerAmp, layerLag);
        const off = softCap(Math.max(minOff, baseOff + coh), maxSafeOff);
        xs[i] = cx + perim.bx[i] + perim.nx[i] * off;
        ys[i] = cy + perim.by[i] + perim.ny[i] * off;
      }

      const angleFlow = waveT * 0.34 + slot.seed;
      const gSpanX = hw + Math.max(0, baseOff) + 4;
      const gSpanY = hh + Math.max(0, baseOff) + 4;
      const frameGrad = targetCtx.createLinearGradient(
        cx + Math.cos(angleFlow) * gSpanX,
        cy + Math.sin(angleFlow) * gSpanY,
        cx - Math.cos(angleFlow) * gSpanX,
        cy - Math.sin(angleFlow) * gSpanY
      );

      const peakA = clamp(0.42 * lifeAlpha * visibility * (0.76 + energy * 0.36), 0, 0.66);
      const hotFactor = (0.24 + energy * 0.24) * (1 - uOut * 0.62);
      for (let j = 0; j <= 6; j++) {
        const u = j / 6;
        sampleSpectrumInto(p, slot.colorOffset + u * 0.90 - waveT * 0.08 + uOut * 0.35, (1 - uOut) * 0.52, rgb);
        const mod = 0.52 + 0.48 * Math.sin(u * Math.PI);
        frameGrad.addColorStop(
          u,
          rgbaStr(
            Math.round(rgb[0] + (core[0] - rgb[0]) * hotFactor),
            Math.round(rgb[1] + (core[1] - rgb[1]) * hotFactor),
            Math.round(rgb[2] + (core[2] - rgb[2]) * hotFactor),
            peakA * mod
          )
        );
      }

      const frameGlow = lifeAlpha * visibility * (0.18 + energy * 0.42);
      this.strokeFlatContourWithGlow(
        targetCtx,
        xs,
        ys,
        perim.steps,
        frameGrad,
        0.58 + (1 - uOut) * 0.24 + energy * 0.06,
        frameGrad,
        frameGlow,
        true
      );
    }

    targetCtx.restore();
  }

  /** Renders WebGL optical lens + 2D flowing scrubber contours + pin button + feathered hover/drag halos. */
  renderFrame(input: {
    state: ScrubberOpticalState;
    palette: ScrubberOpticalPalette;
    geom: TrackGeometryMetrics;
    vNorm: number;
    speedEnergy: number;
    renderScale: number;
    trackCtx: CanvasRenderingContext2D;
    pinCtx: CanvasRenderingContext2D | null;
    pinW: number;
    pinH: number;
    webglLens: ScrubberWebGLLens | null;
    shellWidth: number;
    shellHeight: number;
    uvMapping: { offsetX: number; offsetY: number; scaleX: number; scaleY: number };
    shellCoords: { trackCanvasDx: number; trackCanvasDy: number; pinCx: number; pinCy: number };
    thumbHaloCanvas: HTMLCanvasElement | null;
    thumbHaloCtx: CanvasRenderingContext2D | null;
    captionHaloCanvas: HTMLCanvasElement | null;
    captionHaloCtx: CanvasRenderingContext2D | null;
    dragHaloCanvas: HTMLCanvasElement | null;
    dragHaloCtx: CanvasRenderingContext2D | null;
    thumbRect: readonly [number, number, number, number];
    thumbVis: number;
    pillRect: readonly [number, number, number, number];
    pillVis: number;
    captionW: number;
    captionH: number;
    dragW: number;
    dragH: number;
    config?: Readonly<ScrubberOpticalConfig>;
  }): void {
    const config = input.config ?? SCRUBBER_OPTICAL_DEFAULTS;
    this.activeConfig = config;
    const { state, palette: p, geom, vNorm, speedEnergy, renderScale, trackCtx, webglLens } = input;
    const { x0, x1, minThumbX, travelSpan, trackY, logicalWidth, logicalHeight } = geom;

    const thumbX = minThumbX + state.thumbFraction * travelSpan;
    const probeX = minThumbX + state.probeFractionSmooth * travelSpan;
    const activeStrength = clamp(
      Math.max(state.mouseProximity * 0.75, state.hoverEnergy * 0.72, state.dragEnergy),
      0,
      1
    );

    let waveSurge = 0;
    for (let i = 0; i < state.clickWaves.length; i++) {
      const w = state.clickWaves[i];
      const prog = clamp(w.age / w.duration, 0, 1);
      const env = smoothstep(0.0, 0.10, prog) * Math.pow(smoothstep(1.0, 0.15, prog), 1.35) * w.strength;
      if (env > waveSurge) waveSurge = env;
    }
    const triggerSurge = clamp(Math.max(state.dragEnergy, state.pressGlow * 0.95, waveSurge * 0.88), 0, 1);

    // Rest radius stays 11.8px; max cap matches previous hover radius (16.2px) with proportional intermediate states
    const horizonR = 11.8 + state.mouseProximity * 2.24 + triggerSurge * 1.83 + speedEnergy * 0.33;
    const orbCy = trackY - horizonR * 0.22;

    const distProbeToOrb = Math.abs(probeX - thumbX);
    const probeOrbBlend =
      state.probePresence *
      (1 - state.dragEnergy) *
      (1 - smoothstep(horizonR * 0.35, Math.max(32, horizonR * 3.15), distProbeToOrb));

    const pinR = 11.2 + state.pin.hoverEnergy * 0.85 + state.pin.pinnedEnergy * 0.65;
    const pinActive = clamp(Math.max(state.pin.hoverEnergy * 0.85, state.pin.pinnedEnergy), 0, 1);

    // 1. WebGL Real-Time Frosted-Glass + Gravitational Lensing + 5-Band Dispersion
    if (webglLens) {
      const rangeFactor = 0.55 + 0.45 * config.distortRange;
      for (let i = 0; i < 3; i++) {
        const w = state.clickWaves[i];
        if (w) {
          const prog = clamp(w.age / w.duration, 0, 1);
          const env = smoothstep(0.0, 0.12, prog) * Math.pow(smoothstep(1.0, 0.18, prog), 1.45) * w.strength;
          const frontR = horizonR * (0.95 + 2.35 * rangeFactor * (1 - Math.pow(1 - prog, 2.3)));
          this.shaderWaves[i][0] = prog;
          this.shaderWaves[i][1] = env;
          this.shaderWaves[i][2] = frontR;
        } else {
          this.shaderWaves[i][0] = 0;
          this.shaderWaves[i][1] = 0;
          this.shaderWaves[i][2] = 0;
        }
      }

      if (state.pin.clickWaves.length > 0) {
        const pw = state.pin.clickWaves[state.pin.clickWaves.length - 1];
        const pProg = clamp(pw.age / pw.duration, 0, 1);
        const pEnv = smoothstep(0.0, 0.12, pProg) * Math.pow(smoothstep(1.0, 0.18, pProg), 1.45) * pw.strength;
        const pFrontR = pinR * (0.90 + 1.95 * rangeFactor * (1 - Math.pow(1 - pProg, 2.2)));
        this.pinWaveVec[0] = pProg;
        this.pinWaveVec[1] = pEnv;
        this.pinWaveVec[2] = pFrontR;
      } else {
        this.pinWaveVec[0] = 0;
        this.pinWaveVec[1] = 0;
        this.pinWaveVec[2] = 0;
      }

      webglLens.draw({
        width: input.shellWidth,
        height: input.shellHeight,
        uvOffsetX: input.uvMapping.offsetX,
        uvOffsetY: input.uvMapping.offsetY,
        uvScaleX: input.uvMapping.scaleX,
        uvScaleY: input.uvMapping.scaleY,
        x0: input.shellCoords.trackCanvasDx + x0,
        x1: input.shellCoords.trackCanvasDx + x1,
        trackY: input.shellCoords.trackCanvasDy + trackY,
        thumbX: input.shellCoords.trackCanvasDx + thumbX,
        orbCy: input.shellCoords.trackCanvasDy + orbCy,
        horizonR,
        probeX: input.shellCoords.trackCanvasDx + probeX,
        probeActive: state.probePresence * (1 - state.dragEnergy),
        probeOrbBlend,
        vNorm,
        time: state.waveClock,
        frost: config.frostStrength,
        distort: config.distortStrength,
        distortRange: config.distortRange,
        prism: config.prismStrength,
        waveAmp: config.waveAmp,
        active: activeStrength,
        voidRgb: p.voidInner,
        accentRgb: p.primaryRgb,
        waves: this.shaderWaves,
        pinCenterX: input.shellCoords.pinCx,
        pinCenterY: input.shellCoords.pinCy,
        pinR,
        pinActive,
        pinPinned: state.pin.pinnedEnergy,
        pinWave: this.pinWaveVec,
        thumbRect: input.thumbRect,
        thumbVis: input.thumbVis,
        pillRect: input.pillRect,
        pillVis: input.pillVis
      });
    }

    // 2. 2D Supersampled Flowing Chromatic Contours
    trackCtx.save();
    trackCtx.setTransform(renderScale, 0, 0, renderScale, 0, 0);
    trackCtx.imageSmoothingEnabled = true;
    trackCtx.imageSmoothingQuality = "high";
    trackCtx.clearRect(0, 0, logicalWidth, logicalHeight);

    if (!webglLens) {
      const rgb = this.scratchRgb;
      trackCtx.save();
      trackCtx.translate(thumbX + horizonR * 0.10, orbCy + horizonR * 0.03);
      const prismGrad = trackCtx.createRadialGradient(0, 0, 0, 0, 0, horizonR * 1.06);
      sampleSpectrumInto(p, state.waveClock * 0.16, 0.12, rgb);
      prismGrad.addColorStop(0.0, rgbaStr(rgb[0], rgb[1], rgb[2], 0.42));
      sampleSpectrumInto(p, state.waveClock * 0.16 + 0.42, 0.28, rgb);
      prismGrad.addColorStop(0.55, rgbaStr(rgb[0], rgb[1], rgb[2], 0.24));
      prismGrad.addColorStop(1.0, rgbaStr(p.coolRimRgb[0], p.coolRimRgb[1], p.coolRimRgb[2], 0));
      trackCtx.beginPath();
      trackCtx.arc(0, 0, horizonR * 1.06, 0, Math.PI * 2);
      trackCtx.fillStyle = prismGrad;
      trackCtx.fill();
      trackCtx.restore();
    }

    this.renderUpperWarpedLightArch(
      trackCtx, p, state, geom, thumbX, probeX, orbCy, horizonR, activeStrength, vNorm, speedEnergy, probeOrbBlend, triggerSurge
    );
    this.renderDelicateUnderCrescent(trackCtx, p, state, geom, thumbX, orbCy, horizonR, activeStrength, probeOrbBlend);
    this.renderForegroundLightRibbonAndProbe(
      trackCtx, p, state, geom, thumbX, probeX, horizonR, activeStrength, vNorm, speedEnergy, probeOrbBlend
    );
    trackCtx.restore();

    // 3. Pin Button Optical Contours + Abstract Prism-Anchor Glyph
    if (input.pinCtx && input.pinW > 0 && input.pinH > 0) {
      this.renderPinButton(input.pinCtx, p, state, input.pinW, input.pinH, renderScale, webglLens !== null);
    }

    // 4. Hover Thumbnail Halo + Hover Caption + Drag Index Readout Contours
    if (state.bubbleVis > 0.004 && input.thumbHaloCanvas && input.thumbHaloCtx) {
      state.thumbHaloDrawn = true;
      const cr = Math.min(14, state.thumbBoxW * 0.22, state.thumbBoxH * 0.22);
      this.renderFlowingFrameContours(
        input.thumbHaloCtx,
        input.thumbHaloCanvas,
        this.thumbPerim,
        p,
        state,
        THUMB_CANVAS_LOGICAL_W,
        THUMB_CANVAS_LOGICAL_H,
        state.thumbBoxW,
        state.thumbBoxH,
        cr,
        THUMB_SLOTS,
        5,
        state.thumbWaves,
        0.40 + state.hoverEnergy * 0.30,
        5.4,
        Math.min(2.4, state.thumbBoxW * 0.05, state.thumbBoxH * 0.05),
        0.88,
        0.44,
        renderScale,
        state.bubbleVis,
        true
      );

      if (input.captionHaloCanvas && input.captionHaloCtx) {
        this.renderFlowingFrameContours(
          input.captionHaloCtx,
          input.captionHaloCanvas,
          this.captionPerim,
          p,
          state,
          Math.round(input.captionW + PILL_HALO_PAD_PX * 2),
          Math.round(input.captionH + PILL_HALO_PAD_PX * 2),
          input.captionW,
          input.captionH,
          input.captionH * 0.5,
          PILL_SLOTS,
          4,
          state.pillWaves,
          0.42 + state.hoverEnergy * 0.30,
          4.4,
          1.8,
          0.94,
          0.28,
          renderScale,
          state.bubbleVis,
          true
        );
      }
    } else if (state.thumbHaloDrawn) {
      if (input.thumbHaloCanvas && input.thumbHaloCtx) {
        input.thumbHaloCtx.setTransform(1, 0, 0, 1, 0, 0);
        input.thumbHaloCtx.clearRect(0, 0, input.thumbHaloCanvas.width, input.thumbHaloCanvas.height);
      }
      if (input.captionHaloCanvas && input.captionHaloCtx) {
        input.captionHaloCtx.setTransform(1, 0, 0, 1, 0, 0);
        input.captionHaloCtx.clearRect(0, 0, input.captionHaloCanvas.width, input.captionHaloCanvas.height);
      }
      state.thumbHaloDrawn = false;
    }

    if (state.dragBadgeVis > 0.004 && input.dragHaloCanvas && input.dragHaloCtx) {
      state.dragHaloDrawn = true;
      this.renderFlowingFrameContours(
        input.dragHaloCtx,
        input.dragHaloCanvas,
        this.dragPerim,
        p,
        state,
        Math.round(input.dragW + PILL_HALO_PAD_PX * 2),
        Math.round(input.dragH + PILL_HALO_PAD_PX * 2),
        input.dragW,
        input.dragH,
        input.dragH * 0.5,
        PILL_SLOTS,
        4,
        state.pillWaves,
        0.50 + speedEnergy * 0.36,
        4.6,
        1.8,
        1.0,
        0.28,
        renderScale,
        state.dragBadgeVis,
        true
      );
    } else if (state.dragHaloDrawn) {
      if (input.dragHaloCanvas && input.dragHaloCtx) {
        input.dragHaloCtx.setTransform(1, 0, 0, 1, 0, 0);
        input.dragHaloCtx.clearRect(0, 0, input.dragHaloCanvas.width, input.dragHaloCanvas.height);
      }
      state.dragHaloDrawn = false;
    }
  }
}
