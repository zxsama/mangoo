import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import type { MediaRecord, ThumbnailResponse } from "@mangoo/core-client";
import { Sun } from "../../design/icons";
import {
  mediaThumbnailContentSignature,
  readCachedThumbnailObjectUrl,
  requestThumbnailBlob,
  thumbnailObjectUrlCacheKey
} from "../../core/mediaResources";
import {
  computeHistogramFromUrl,
  computeVideoAnalysisFromUrl,
  computeVideoAnalysisFromVideoElement,
  DEFAULT_HISTOGRAM_CHANNELS,
  describeHistogramExposure,
  formatHistogramPercent,
  readCachedHistogram,
  readCachedVideoAnalysis,
  soloHistogramRgbChannel,
  toggleHistogramLuma,
  toggleHistogramRgbChannel,
  type HistogramChannels,
  type HistogramRgbChannel,
  type ImageHistogramData,
  type VideoFrameAnalysisData,
  type VideoScopeMode,
  type VideoVectorscopeData,
  type VideoWaveformData
} from "./histogram";

const HISTOGRAM_CHANNELS_STORAGE_KEY = "mangoo.inspector.histogram.channels";
const VIDEO_SCOPE_MODE_STORAGE_KEY = "mangoo.inspector.videoScope.mode";
const VIDEO_LIVE_SAMPLE_INTERVAL_MS = 160;

const RGB_CHANNEL_BUTTONS: ReadonlyArray<{ key: HistogramRgbChannel; label: string }> = [
  { key: "r", label: "R" },
  { key: "g", label: "G" },
  { key: "b", label: "B" }
];

const VIDEO_SCOPE_MODES: ReadonlyArray<{ key: VideoScopeMode; label: string; title: string }> = [
  { key: "histogram", label: "直方图", title: "RGB 与亮度直方图" },
  { key: "waveform", label: "波形", title: "亮度 / RGB 波形示波器 (IRE)" },
  { key: "vectorscope", label: "矢量", title: "Cb/Cr 色彩矢量示波器" }
];

// Rec.709 75% color bar target coordinates in normalized (Cb, Cr) space.
const VECTORSCOPE_TARGETS: ReadonlyArray<{ label: string; cb: number; cr: number; color: string }> = [
  { label: "R", cb: -0.086, cr: 0.375, color: "#ef786e" },
  { label: "Mg", cb: 0.289, cr: 0.312, color: "#d67fe6" },
  { label: "B", cb: 0.375, cr: -0.063, color: "#6ea0ef" },
  { label: "Cy", cb: 0.086, cr: -0.375, color: "#69d4d8" },
  { label: "G", cb: -0.289, cr: -0.312, color: "#78d696" },
  { label: "Yl", cb: -0.375, cr: 0.063, color: "#e8cf6b" }
];

function readInitialChannels(): HistogramChannels {
  try {
    const raw = window.localStorage.getItem(HISTOGRAM_CHANNELS_STORAGE_KEY);
    if (!raw) return DEFAULT_HISTOGRAM_CHANNELS;
    const parsed = JSON.parse(raw) as Partial<HistogramChannels>;
    const normalized: HistogramChannels = {
      r: typeof parsed.r === "boolean" ? parsed.r : true,
      g: typeof parsed.g === "boolean" ? parsed.g : true,
      b: typeof parsed.b === "boolean" ? parsed.b : true,
      luma: typeof parsed.luma === "boolean" ? parsed.luma : false
    };
    if (normalized.luma) {
      return { r: false, g: false, b: false, luma: true };
    }
    if (!normalized.r && !normalized.g && !normalized.b) {
      return DEFAULT_HISTOGRAM_CHANNELS;
    }
    return normalized;
  } catch {
    return DEFAULT_HISTOGRAM_CHANNELS;
  }
}

function readInitialVideoScopeMode(): VideoScopeMode {
  try {
    const raw = window.localStorage.getItem(VIDEO_SCOPE_MODE_STORAGE_KEY);
    if (raw === "histogram" || raw === "waveform" || raw === "vectorscope") {
      return raw;
    }
  } catch {
    // Ignore storage errors.
  }
  return "histogram";
}

function prepareScopeCanvas(
  canvas: HTMLCanvasElement,
  fallbackWidth: number,
  fallbackHeight: number,
  square = false
): { context: CanvasRenderingContext2D; width: number; height: number } | null {
  const measuredW = canvas.clientWidth;
  const measuredH = canvas.clientHeight;
  let width = measuredW > 0 ? measuredW : fallbackWidth;
  let height = measuredH > 0 ? measuredH : fallbackHeight;
  if (square) {
    const side = Math.max(64, Math.round(Math.min(width, height)));
    width = side;
    height = side;
  } else {
    width = Math.max(64, Math.round(width));
    height = Math.max(48, Math.round(height));
  }
  const dpr = typeof window === "undefined" ? 1 : Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  const backingW = Math.round(width * dpr);
  const backingH = Math.round(height * dpr);
  if (canvas.width !== backingW || canvas.height !== backingH) {
    canvas.width = backingW;
    canvas.height = backingH;
  }
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, width, height);
  return { context, width, height };
}

function renderHistogramCanvas(
  canvas: HTMLCanvasElement,
  histogram: ImageHistogramData,
  channels: HistogramChannels
) {
  const prepared = prepareScopeCanvas(canvas, 260, 84, false);
  if (!prepared) return;
  const { context, width, height } = prepared;

  context.fillStyle = "rgba(255, 255, 255, 0.06)";
  for (const quarter of [0.25, 0.5, 0.75]) {
    context.fillRect(Math.round(width * quarter), 0, 1, height);
  }

  const drawFilledChannel = (channel: Uint32Array, fillStyle: string) => {
    context.fillStyle = fillStyle;
    context.beginPath();
    context.moveTo(0, height);
    for (let value = 0; value < 256; value += 1) {
      const x = (value / 255) * width;
      const y = height - Math.min(1, (channel[value] ?? 0) / histogram.max) * height;
      context.lineTo(x, y);
    }
    context.lineTo(width, height);
    context.closePath();
    context.fill();
  };

  const hasRgb = channels.r || channels.g || channels.b;
  if (hasRgb) {
    context.globalCompositeOperation = "lighter";
    if (channels.r) drawFilledChannel(histogram.red, "rgba(239, 120, 110, 0.56)");
    if (channels.g) drawFilledChannel(histogram.green, "rgba(120, 214, 150, 0.56)");
    if (channels.b) drawFilledChannel(histogram.blue, "rgba(110, 160, 239, 0.56)");
    context.globalCompositeOperation = "source-over";
  }

  if (channels.luma) {
    if (!hasRgb) {
      drawFilledChannel(histogram.luma, "rgba(226, 232, 238, 0.64)");
    } else {
      drawFilledChannel(histogram.luma, "rgba(236, 242, 248, 0.2)");
      context.strokeStyle = "rgba(244, 248, 252, 0.86)";
      context.lineWidth = 1.25;
      context.beginPath();
      for (let value = 0; value < 256; value += 1) {
        const x = (value / 255) * width;
        const y = height - Math.min(1, (histogram.luma[value] ?? 0) / histogram.max) * height;
        if (value === 0) context.moveTo(x, y);
        else context.lineTo(x, y);
      }
      context.stroke();
    }
  }
}

let sharedWaveformCanvas: HTMLCanvasElement | null = null;
let sharedWaveformCtx: CanvasRenderingContext2D | null = null;
let sharedWaveformImageData: ImageData | null = null;

let sharedVectorscopeCanvas: HTMLCanvasElement | null = null;
let sharedVectorscopeCtx: CanvasRenderingContext2D | null = null;
let sharedVectorscopeImageData: ImageData | null = null;

function ensureOffscreenBuffer(
  kind: "waveform" | "vectorscope",
  width: number,
  height: number
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; imageData: ImageData } | null {
  if (typeof document === "undefined") return null;
  if (kind === "waveform") {
    if (!sharedWaveformCanvas) {
      sharedWaveformCanvas = document.createElement("canvas");
      sharedWaveformCtx = sharedWaveformCanvas.getContext("2d");
    }
    if (!sharedWaveformCtx) return null;
    if (sharedWaveformCanvas.width !== width || sharedWaveformCanvas.height !== height) {
      sharedWaveformCanvas.width = width;
      sharedWaveformCanvas.height = height;
      sharedWaveformImageData = sharedWaveformCtx.createImageData(width, height);
    } else if (!sharedWaveformImageData) {
      sharedWaveformImageData = sharedWaveformCtx.createImageData(width, height);
    }
    return {
      canvas: sharedWaveformCanvas,
      ctx: sharedWaveformCtx,
      imageData: sharedWaveformImageData
    };
  }
  if (!sharedVectorscopeCanvas) {
    sharedVectorscopeCanvas = document.createElement("canvas");
    sharedVectorscopeCtx = sharedVectorscopeCanvas.getContext("2d");
  }
  if (!sharedVectorscopeCtx) return null;
  if (sharedVectorscopeCanvas.width !== width || sharedVectorscopeCanvas.height !== height) {
    sharedVectorscopeCanvas.width = width;
    sharedVectorscopeCanvas.height = height;
    sharedVectorscopeImageData = sharedVectorscopeCtx.createImageData(width, height);
  } else if (!sharedVectorscopeImageData) {
    sharedVectorscopeImageData = sharedVectorscopeCtx.createImageData(width, height);
  }
  return {
    canvas: sharedVectorscopeCanvas,
    ctx: sharedVectorscopeCtx,
    imageData: sharedVectorscopeImageData
  };
}

function renderWaveformCanvas(
  canvas: HTMLCanvasElement,
  waveform: VideoWaveformData,
  channels: HistogramChannels
) {
  const prepared = prepareScopeCanvas(canvas, 260, 140, false);
  if (!prepared) return;
  const { context, width, height } = prepared;
  const padTop = 7;
  const padBottom = 7;
  const padLeft = 4;
  const padRight = 24;
  const plotW = Math.max(32, width - padLeft - padRight);
  const plotH = Math.max(24, height - padTop - padBottom);

  // Subtle vertical guides at 25% / 50% / 75% width
  context.fillStyle = "rgba(255, 255, 255, 0.04)";
  for (const quarter of [0.25, 0.5, 0.75]) {
    context.fillRect(Math.round(padLeft + plotW * quarter), padTop, 1, plotH);
  }

  // Horizontal IRE graticules: minor (10/90) and major (0/25/50/75/100)
  for (const ire of [10, 90]) {
    const y = Math.round(padTop + plotH * (1 - ire / 100));
    context.fillStyle = "rgba(255, 255, 255, 0.035)";
    context.fillRect(padLeft, y, plotW, 1);
  }
  context.font = "500 8.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
  context.textAlign = "right";
  context.textBaseline = "middle";
  for (const ire of [0, 25, 50, 75, 100]) {
    const y = Math.round(padTop + plotH * (1 - ire / 100));
    context.fillStyle =
      ire === 0 || ire === 100
        ? "rgba(255, 255, 255, 0.14)"
        : ire === 50
          ? "rgba(255, 255, 255, 0.11)"
          : "rgba(255, 255, 255, 0.07)";
    context.fillRect(padLeft, y, plotW, 1);
    context.fillStyle = "rgba(218, 230, 242, 0.42)";
    context.fillText(String(ire), width - 3, y);
  }

  const { cols, rows, maxDensity } = waveform;
  if (waveform.samples === 0 || maxDensity <= 0) return;

  const offscreen = ensureOffscreenBuffer("waveform", cols, rows);
  if (!offscreen) return;

  const data = offscreen.imageData.data;
  data.fill(0);

  const hasRgb = channels.r || channels.g || channels.b;
  const showLumaOnly = channels.luma && !hasRgb;
  // Normalize against sampled frame height so dark/bright letterbox bars never dim midtones.
  const refDensity = Math.max(1.8, (waveform.sampledHeight || waveform.samples / cols) * 0.052);
  const invRef = 1 / refDensity;

  for (let row = 0; row < rows; row += 1) {
    const imgY = rows - 1 - row;
    const dstRowOffset = imgY * cols * 4;
    const rowBase = row * cols;
    const prevBase = (row > 0 ? row - 1 : 0) * cols;
    const nextBase = (row < rows - 1 ? row + 1 : rows - 1) * cols;

    for (let col = 0; col < cols; col += 1) {
      const idx = rowBase + col;
      const pIdx = prevBase + col;
      const nIdx = nextBase + col;
      const out = dstRowOffset + col * 4;

      if (showLumaOnly) {
        const d =
          (waveform.luma[idx] ?? 0) * 0.56 +
          (waveform.luma[pIdx] ?? 0) * 0.22 +
          (waveform.luma[nIdx] ?? 0) * 0.22;
        if (d <= 0.001) continue;
        const e = 1 - Math.exp(-d * invRef);
        const core = Math.pow(e, 0.72);
        data[out] = Math.min(255, Math.round(176 + core * 79));
        data[out + 1] = Math.min(255, Math.round(212 + core * 43));
        data[out + 2] = Math.min(255, Math.round(240 + core * 15));
        data[out + 3] = Math.min(255, Math.round(Math.pow(e, 0.68) * 255));
      } else {
        const rd = channels.r
          ? (waveform.red[idx] ?? 0) * 0.56 +
            (waveform.red[pIdx] ?? 0) * 0.22 +
            (waveform.red[nIdx] ?? 0) * 0.22
          : 0;
        const gd = channels.g
          ? (waveform.green[idx] ?? 0) * 0.56 +
            (waveform.green[pIdx] ?? 0) * 0.22 +
            (waveform.green[nIdx] ?? 0) * 0.22
          : 0;
        const bd = channels.b
          ? (waveform.blue[idx] ?? 0) * 0.56 +
            (waveform.blue[pIdx] ?? 0) * 0.22 +
            (waveform.blue[nIdx] ?? 0) * 0.22
          : 0;
        if (rd <= 0.001 && gd <= 0.001 && bd <= 0.001) continue;

        const er = rd > 0 ? 1 - Math.exp(-rd * invRef) : 0;
        const eg = gd > 0 ? 1 - Math.exp(-gd * invRef) : 0;
        const eb = bd > 0 ? 1 - Math.exp(-bd * invRef) : 0;
        const peak = Math.max(er, eg, eb);
        const overlapBoost = Math.max(0, (er + eg + eb - 0.85) * 42);

        data[out] = Math.min(255, Math.round(er * 255 + eg * 24 + eb * 34 + overlapBoost));
        data[out + 1] = Math.min(255, Math.round(er * 38 + eg * 244 + eb * 86 + overlapBoost));
        data[out + 2] = Math.min(255, Math.round(er * 42 + eg * 72 + eb * 255 + overlapBoost));
        data[out + 3] = Math.min(255, Math.round(Math.pow(peak, 0.7) * 255));
      }
    }
  }

  offscreen.ctx.putImageData(offscreen.imageData, 0, 0);
  context.save();
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.globalCompositeOperation = "lighter";
  context.drawImage(offscreen.canvas, padLeft, padTop, plotW, plotH);
  context.restore();
}

function renderVectorscopeCanvas(
  canvas: HTMLCanvasElement,
  vectorscope: VideoVectorscopeData
) {
  const prepared = prepareScopeCanvas(canvas, 192, 192, true);
  if (!prepared) return;
  const { context, width, height } = prepared;

  const cx = width * 0.5;
  const cy = height * 0.5;
  const radius = Math.min(width, height) * 0.435;

  // Subtle circular scope well background
  const wellGrad = context.createRadialGradient(cx, cy, radius * 0.08, cx, cy, radius);
  wellGrad.addColorStop(0, "rgba(18, 24, 32, 0.34)");
  wellGrad.addColorStop(1, "rgba(4, 7, 10, 0.58)");
  context.fillStyle = wellGrad;
  context.beginPath();
  context.arc(cx, cy, radius, 0, Math.PI * 2);
  context.fill();

  // Concentric saturation rings (25 / 50 / 75 / 100%)
  for (const ring of [0.25, 0.5, 0.75, 1.0]) {
    context.strokeStyle =
      ring === 1.0
        ? "rgba(255, 255, 255, 0.16)"
        : ring === 0.75
          ? "rgba(255, 255, 255, 0.11)"
          : "rgba(255, 255, 255, 0.065)";
    context.lineWidth = 1;
    context.beginPath();
    context.arc(cx, cy, radius * ring, 0, Math.PI * 2);
    context.stroke();
  }

  // Outer perimeter 10° / 30° graticule ticks
  context.strokeStyle = "rgba(255, 255, 255, 0.14)";
  context.lineWidth = 1;
  for (let deg = 0; deg < 360; deg += 10) {
    const rad = (deg * Math.PI) / 180;
    const tickLen = deg % 30 === 0 ? 4.5 : 2.2;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    context.beginPath();
    context.moveTo(cx + cos * (radius - tickLen), cy - sin * (radius - tickLen));
    context.lineTo(cx + cos * radius, cy - sin * radius);
    context.stroke();
  }

  // Center Cb / Cr crosshairs
  context.strokeStyle = "rgba(255, 255, 255, 0.09)";
  context.lineWidth = 1;
  context.beginPath();
  context.moveTo(cx - radius, cy);
  context.lineTo(cx + radius, cy);
  context.moveTo(cx, cy - radius);
  context.lineTo(cx, cy + radius);
  context.stroke();

  // Skin-tone I-line (~123° in Rec.709 Cb/Cr space)
  const skinAngle = (123 * Math.PI) / 180;
  context.strokeStyle = "rgba(238, 186, 126, 0.48)";
  context.lineWidth = 1;
  context.beginPath();
  context.moveTo(cx, cy);
  context.lineTo(cx + Math.cos(skinAngle) * radius, cy - Math.sin(skinAngle) * radius);
  context.stroke();

  // High-resolution DaVinci-style colorized phosphor cloud via offscreen ImageData
  const { size, density, sumR, sumG, sumB, maxDensity } = vectorscope;
  if (vectorscope.samples > 0 && maxDensity > 0) {
    const offscreen = ensureOffscreenBuffer("vectorscope", size, size);
    if (offscreen) {
      const data = offscreen.imageData.data;
      data.fill(0);
      const refDensity = Math.max(1.8, vectorscope.samples * 0.00038);
      const invRef = 1 / refDensity;

      for (let i = 0, len = size * size; i < len; i += 1) {
        const d = density[i] ?? 0;
        if (d <= 0.002) continue;
        const e = 1 - Math.exp(-d * invRef);
        const avgR = (sumR[i] ?? 0) / d;
        const avgG = (sumG[i] ?? 0) / d;
        const avgB = (sumB[i] ?? 0) / d;
        // Lift luminance to keep dark saturated hues clearly readable (DaVinci Colorize style)
        const peakCh = Math.max(1, avgR, avgG, avgB);
        const lift = Math.min(2.4, Math.max(1, 218 / peakCh));
        const hotWhite = Math.pow(e, 2.2) * 58;
        const out = i * 4;
        data[out] = Math.min(255, Math.round(avgR * lift + hotWhite));
        data[out + 1] = Math.min(255, Math.round(avgG * lift + hotWhite));
        data[out + 2] = Math.min(255, Math.round(avgB * lift + hotWhite));
        data[out + 3] = Math.min(255, Math.round(Math.pow(e, 0.66) * 255));
      }

      offscreen.ctx.putImageData(offscreen.imageData, 0, 0);
      context.save();
      context.beginPath();
      context.arc(cx, cy, radius - 0.5, 0, Math.PI * 2);
      context.clip();
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = "high";
      context.globalCompositeOperation = "lighter";
      context.drawImage(offscreen.canvas, cx - radius, cy - radius, radius * 2, radius * 2);
      context.restore();
    }
  }

  // Rec.709 75% double-bracket target reticles & labels
  context.font = "600 8.5px ui-sans-serif, system-ui, sans-serif";
  context.textAlign = "center";
  context.textBaseline = "middle";
  for (const target of VECTORSCOPE_TARGETS) {
    const tx = cx + target.cb * radius * 2;
    const ty = cy - target.cr * radius * 2;
    const half = 4;
    const arm = 2.2;
    context.strokeStyle = target.color;
    context.lineWidth = 1;
    // Outer precision corner brackets
    context.beginPath();
    context.moveTo(tx - half, ty - half + arm);
    context.lineTo(tx - half, ty - half);
    context.lineTo(tx - half + arm, ty - half);
    context.moveTo(tx + half - arm, ty - half);
    context.lineTo(tx + half, ty - half);
    context.lineTo(tx + half, ty - half + arm);
    context.moveTo(tx - half, ty + half - arm);
    context.lineTo(tx - half, ty + half);
    context.lineTo(tx - half + arm, ty + half);
    context.moveTo(tx + half - arm, ty + half);
    context.lineTo(tx + half, ty + half);
    context.lineTo(tx + half, ty + half - arm);
    context.stroke();
    // Center hairline dot
    context.fillStyle = target.color;
    context.fillRect(tx - 0.75, ty - 0.75, 1.5, 1.5);

    const labelOffset = 10.5;
    const norm = Math.hypot(target.cb, target.cr) || 1;
    const lx = tx + (target.cb / norm) * labelOffset;
    const ly = ty - (target.cr / norm) * labelOffset;
    context.fillText(target.label, lx, ly);
  }
}

export function InspectorHistogram({
  activeVideoElement = null,
  media,
  thumbnail
}: {
  activeVideoElement?: HTMLVideoElement | null;
  media: MediaRecord;
  thumbnail?: ThumbnailResponse;
}) {
  const isVideo = media.kind === "video";
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const outgoingCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const outgoingAnimRef = useRef<Animation | null>(null);
  const incomingAnimRef = useRef<Animation | null>(null);
  const lastScopeModeRef = useRef<VideoScopeMode>("histogram");
  const [channels, setChannels] = useState<HistogramChannels>(readInitialChannels);
  const [videoScopeMode, setVideoScopeMode] = useState<VideoScopeMode>(readInitialVideoScopeMode);
  const [probe, setProbe] = useState<{ ratio: number; x: number; width: number } | null>(null);

  const activeScopeMode: VideoScopeMode = isVideo ? videoScopeMode : "histogram";
  const signature = mediaThumbnailContentSignature(media);
  const thumbState = thumbnail?.state ?? media.thumbnailState;
  const cacheKey = `${media.id}:${signature}:${media.customThumbnailVersion ?? 0}`;

  const [imageHistogramState, setImageHistogramState] = useState<{
    key: string;
    data: ImageHistogramData | null;
  }>(() => ({
    key: cacheKey,
    data: !isVideo ? readCachedHistogram(cacheKey) : null
  }));

  const [videoAnalysisState, setVideoAnalysisState] = useState<{
    key: string;
    data: VideoFrameAnalysisData | null;
    live: boolean;
  }>(() => ({
    key: cacheKey,
    data: isVideo ? readCachedVideoAnalysis(cacheKey) : null,
    live: false
  }));

  // Reset probe when switching scope mode
  useEffect(() => {
    setProbe(null);
  }, [activeScopeMode, media.id]);

  // Static image histogram fetch
  useEffect(() => {
    if (isVideo) return undefined;
    const cached = readCachedHistogram(cacheKey);
    if (cached) {
      setImageHistogramState({ key: cacheKey, data: cached });
      return undefined;
    }

    const controller = new AbortController();
    let createdObjectUrl: string | null = null;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const thumbKey = thumbnailObjectUrlCacheKey(media.id, signature, null);
          let imageUrl = readCachedThumbnailObjectUrl(thumbKey);
          if (!imageUrl && thumbState === "ready") {
            const blob = await requestThumbnailBlob(media.id, thumbnail?.updatedAt ?? null, {
              contentVersion: media.customThumbnailVersion ?? media.contentVersion,
              resourcePriority: "selected",
              signal: controller.signal
            });
            if (controller.signal.aborted) return;
            createdObjectUrl = URL.createObjectURL(blob);
            imageUrl = createdObjectUrl;
          }
          if (!imageUrl || controller.signal.aborted) return;
          const result = await computeHistogramFromUrl(imageUrl, cacheKey, controller.signal);
          if (!controller.signal.aborted && result) {
            setImageHistogramState({ key: cacheKey, data: result });
          }
        } catch {
          // Keep prior histogram or empty state quietly on abort/error.
        } finally {
          if (createdObjectUrl) {
            URL.revokeObjectURL(createdObjectUrl);
            createdObjectUrl = null;
          }
        }
      })();
    }, 24);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
      if (createdObjectUrl) {
        URL.revokeObjectURL(createdObjectUrl);
      }
    };
  }, [
    cacheKey,
    isVideo,
    media.contentVersion,
    media.customThumbnailVersion,
    media.id,
    signature,
    thumbState,
    thumbnail?.updatedAt
  ]);

  const matchedLiveVideo =
    isVideo &&
    activeVideoElement &&
    Number(activeVideoElement.dataset.previewMediaId) === media.id
      ? activeVideoElement
      : null;

  // Video thumbnail analysis fallback (used in grid view and before live video paints)
  useEffect(() => {
    if (!isVideo) return undefined;
    const cached = readCachedVideoAnalysis(cacheKey);
    if (cached) {
      setVideoAnalysisState((current) =>
        current.key === cacheKey && current.live
          ? current
          : { key: cacheKey, data: cached, live: false }
      );
      return undefined;
    }

    const controller = new AbortController();
    let createdObjectUrl: string | null = null;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const thumbKey = thumbnailObjectUrlCacheKey(media.id, signature, null);
          let imageUrl = readCachedThumbnailObjectUrl(thumbKey);
          if (!imageUrl && thumbState === "ready") {
            const blob = await requestThumbnailBlob(media.id, thumbnail?.updatedAt ?? null, {
              contentVersion: media.customThumbnailVersion ?? media.contentVersion,
              resourcePriority: "selected",
              signal: controller.signal
            });
            if (controller.signal.aborted) return;
            createdObjectUrl = URL.createObjectURL(blob);
            imageUrl = createdObjectUrl;
          }
          if (!imageUrl || controller.signal.aborted) return;
          const result = await computeVideoAnalysisFromUrl(imageUrl, cacheKey, controller.signal);
          if (!controller.signal.aborted && result) {
            setVideoAnalysisState((current) =>
              current.key === cacheKey && current.live
                ? current
                : { key: cacheKey, data: result, live: false }
            );
          }
        } catch {
          // Keep prior scope data quietly on abort/error.
        } finally {
          if (createdObjectUrl) {
            URL.revokeObjectURL(createdObjectUrl);
            createdObjectUrl = null;
          }
        }
      })();
    }, 24);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
      if (createdObjectUrl) {
        URL.revokeObjectURL(createdObjectUrl);
      }
    };
  }, [
    cacheKey,
    isVideo,
    media.contentVersion,
    media.customThumbnailVersion,
    media.id,
    signature,
    thumbState,
    thumbnail?.updatedAt
  ]);

  // Live video frame sampling during preview playback & seeking
  useEffect(() => {
    if (!matchedLiveVideo) return undefined;
    let lastSampledAt = 0;
    let intervalId: number | null = null;

    const sampleNow = (force = false) => {
      if (document.hidden) return;
      const now = performance.now();
      if (!force && now - lastSampledAt < VIDEO_LIVE_SAMPLE_INTERVAL_MS) return;
      const next = computeVideoAnalysisFromVideoElement(matchedLiveVideo);
      if (!next) return;
      lastSampledAt = now;
      setVideoAnalysisState({ key: cacheKey, data: next, live: true });
    };

    const startPolling = () => {
      if (intervalId !== null) return;
      intervalId = window.setInterval(() => {
        if (matchedLiveVideo.paused || matchedLiveVideo.ended) {
          stopPolling();
          return;
        }
        sampleNow(false);
      }, VIDEO_LIVE_SAMPLE_INTERVAL_MS);
    };

    const stopPolling = () => {
      if (intervalId !== null) {
        window.clearInterval(intervalId);
        intervalId = null;
      }
    };

    const onFrameEvent = () => sampleNow(true);
    const onPlay = () => {
      sampleNow(true);
      startPolling();
    };
    const onPause = () => {
      stopPolling();
      sampleNow(true);
    };

    matchedLiveVideo.addEventListener("loadeddata", onFrameEvent);
    matchedLiveVideo.addEventListener("seeked", onFrameEvent);
    matchedLiveVideo.addEventListener("playing", onPlay);
    matchedLiveVideo.addEventListener("play", onPlay);
    matchedLiveVideo.addEventListener("pause", onPause);
    matchedLiveVideo.addEventListener("ended", onPause);

    if (matchedLiveVideo.readyState >= 2) {
      sampleNow(true);
      if (!matchedLiveVideo.paused && !matchedLiveVideo.ended) {
        startPolling();
      }
    }

    return () => {
      stopPolling();
      matchedLiveVideo.removeEventListener("loadeddata", onFrameEvent);
      matchedLiveVideo.removeEventListener("seeked", onFrameEvent);
      matchedLiveVideo.removeEventListener("playing", onPlay);
      matchedLiveVideo.removeEventListener("play", onPlay);
      matchedLiveVideo.removeEventListener("pause", onPause);
      matchedLiveVideo.removeEventListener("ended", onPause);
    };
  }, [cacheKey, matchedLiveVideo]);

  const currentVideoAnalysis =
    isVideo && videoAnalysisState.key === cacheKey
      ? videoAnalysisState.data
      : isVideo
        ? readCachedVideoAnalysis(cacheKey)
        : null;
  const displayedVideoAnalysis = isVideo ? currentVideoAnalysis ?? videoAnalysisState.data : null;
  const isVideoLive =
    isVideo && videoAnalysisState.key === cacheKey && videoAnalysisState.live && matchedLiveVideo !== null;

  const currentImageHistogram =
    !isVideo && imageHistogramState.key === cacheKey
      ? imageHistogramState.data
      : !isVideo
        ? readCachedHistogram(cacheKey)
        : null;
  const histogram = isVideo
    ? displayedVideoAnalysis?.histogram ?? null
    : currentImageHistogram ?? imageHistogramState.data;
  const isAnalysisStale = isVideo
    ? currentVideoAnalysis === null && videoAnalysisState.data !== null
    : currentImageHistogram === null && imageHistogramState.data !== null;

  const [canvasResizeTick, setCanvasResizeTick] = useState(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      setCanvasResizeTick((tick) => tick + 1);
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const previousMode = lastScopeModeRef.current;
    if (previousMode === activeScopeMode) return;
    lastScopeModeRef.current = activeScopeMode;

    const canvas = canvasRef.current;
    const outgoing = outgoingCanvasRef.current;
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    outgoingAnimRef.current?.cancel();
    outgoingAnimRef.current = null;
    incomingAnimRef.current?.cancel();
    incomingAnimRef.current = null;

    if (reducedMotion || !canvas || !outgoing || typeof canvas.animate !== "function") {
      if (outgoing) outgoing.style.opacity = "0";
      return;
    }

    if (canvas.width > 0 && canvas.height > 0) {
      if (outgoing.width !== canvas.width || outgoing.height !== canvas.height) {
        outgoing.width = canvas.width;
        outgoing.height = canvas.height;
      }
      const outCtx = outgoing.getContext("2d");
      if (outCtx) {
        outCtx.setTransform(1, 0, 0, 1, 0, 0);
        outCtx.clearRect(0, 0, outgoing.width, outgoing.height);
        outCtx.drawImage(canvas, 0, 0);
        outgoing.style.opacity = "1";
        outgoingAnimRef.current = outgoing.animate(
          [
            { opacity: 1, transform: "scale(1)" },
            { opacity: 0, transform: "scale(0.95)" }
          ],
          {
            duration: 210,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            fill: "forwards"
          }
        );
        outgoingAnimRef.current.onfinish = () => {
          outgoing.style.opacity = "0";
          outgoingAnimRef.current = null;
        };
      }
    }

    incomingAnimRef.current = canvas.animate(
      [
        { opacity: 0, transform: "scale(1.03)" },
        { opacity: 1, transform: "scale(1)" }
      ],
      {
        duration: 260,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)"
      }
    );
    incomingAnimRef.current.onfinish = () => {
      incomingAnimRef.current = null;
    };
  }, [activeScopeMode]);

  useEffect(() => () => {
    outgoingAnimRef.current?.cancel();
    incomingAnimRef.current?.cancel();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (activeScopeMode === "vectorscope") {
      if (displayedVideoAnalysis) {
        renderVectorscopeCanvas(canvas, displayedVideoAnalysis.vectorscope);
      }
      return;
    }
    if (activeScopeMode === "waveform") {
      if (displayedVideoAnalysis) {
        renderWaveformCanvas(canvas, displayedVideoAnalysis.waveform, channels);
      }
      return;
    }
    if (histogram) {
      renderHistogramCanvas(canvas, histogram, channels);
    }
  }, [activeScopeMode, canvasResizeTick, channels, displayedVideoAnalysis, histogram]);

  const updateChannels = (updater: (current: HistogramChannels) => HistogramChannels) => {
    setChannels((current) => {
      const next = updater(current);
      try {
        window.localStorage.setItem(HISTOGRAM_CHANNELS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage errors.
      }
      return next;
    });
  };

  const selectVideoScopeMode = (mode: VideoScopeMode) => {
    setVideoScopeMode(mode);
    try {
      window.localStorage.setItem(VIDEO_SCOPE_MODE_STORAGE_KEY, mode);
    } catch {
      // Ignore storage errors.
    }
  };

  const histogramProbeValue = probe ? Math.round(probe.ratio * 255) : 0;
  const histogramProbeShare =
    probe && histogram && histogram.samples > 0
      ? Math.max(
          channels.r ? histogram.red[histogramProbeValue] ?? 0 : 0,
          channels.g ? histogram.green[histogramProbeValue] ?? 0 : 0,
          channels.b ? histogram.blue[histogramProbeValue] ?? 0 : 0,
          channels.luma ? histogram.luma[histogramProbeValue] ?? 0 : 0
        ) / histogram.samples
      : 0;

  const waveformProbeInfo =
    probe && activeScopeMode === "waveform" && displayedVideoAnalysis
      ? (() => {
          const wf = displayedVideoAnalysis.waveform;
          const col = Math.min(wf.cols - 1, Math.max(0, Math.round(probe.ratio * (wf.cols - 1))));
          return {
            pct: Math.round(probe.ratio * 100),
            meanIre: Math.round(wf.colMeanIre[col] ?? 0),
            peakIre: Math.round(wf.colPeakIre[col] ?? 0)
          };
        })()
      : null;

  const showChannelControls = activeScopeMode !== "vectorscope";
  const activeScopeIndex = Math.max(
    0,
    VIDEO_SCOPE_MODES.findIndex((mode) => mode.key === activeScopeMode)
  );
  const scopeModesRef = useRef<HTMLDivElement | null>(null);
  const scopeTabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useLayoutEffect(() => {
    if (!isVideo) return undefined;
    const container = scopeModesRef.current;
    if (!container) return undefined;
    const syncIndicatorGeometry = () => {
      const activeTab = scopeTabRefs.current[activeScopeIndex];
      if (!activeTab || activeTab.offsetWidth <= 0) return;
      container.style.setProperty("--scope-indicator-x", `${activeTab.offsetLeft}px`);
      container.style.setProperty("--scope-indicator-width", `${activeTab.offsetWidth}px`);
    };
    syncIndicatorGeometry();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(syncIndicatorGeometry);
    observer.observe(container);
    return () => observer.disconnect();
  }, [activeScopeIndex, isVideo]);

  return (
    <div className="inspector-histogram-block">
      {isVideo ? (
        <div
          aria-label="视频分析图表模式"
          className="inspector-scope-modes"
          ref={scopeModesRef}
          role="tablist"
          style={{ "--scope-index": activeScopeIndex } as CSSProperties}
        >
          <span aria-hidden="true" className="inspector-scope-mode-indicator" />
          {VIDEO_SCOPE_MODES.map((mode, index) => {
            const active = activeScopeMode === mode.key;
            return (
              <button
                aria-selected={active}
                className="inspector-scope-mode-btn"
                data-active={active ? "true" : "false"}
                key={mode.key}
                onClick={() => selectVideoScopeMode(mode.key)}
                ref={(node) => {
                  scopeTabRefs.current[index] = node;
                }}
                role="tab"
                title={mode.title}
                type="button"
              >
                <span data-button-content>{mode.label}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="inspector-histogram-toolbar">
        <span className="inspector-histogram-exposure">
          <span className="inspector-histogram-exposure-text">
            {histogram ? describeHistogramExposure(histogram) : "计算中…"}
          </span>
          {isVideoLive ? (
            <span className="inspector-scope-live-tag" title="采样自当前播放画面">
              实时
            </span>
          ) : null}
        </span>

        <div
          className="inspector-histogram-toolbar-right"
          key={showChannelControls ? "channels" : "vectorscope-hint"}
        >
          {showChannelControls ? (
            <div
              aria-label="分析通道"
              className="inspector-histogram-channels"
              role="group"
            >
              {RGB_CHANNEL_BUTTONS.map(({ key, label }) => {
                const active = channels[key];
                return (
                  <button
                    aria-label={`${label} 通道（左键切换，右键单独显示或排除）`}
                    aria-pressed={active}
                    className="inspector-histogram-channel-btn inspector-histogram-channel-letter"
                    data-channel={key}
                    key={key}
                    onClick={() => updateChannels((current) => toggleHistogramRgbChannel(current, key))}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      updateChannels((current) => soloHistogramRgbChannel(key, current));
                    }}
                    title={`左键切换 ${label} 通道，右键单独显示，再次右键排除 ${label} 通道`}
                    type="button"
                  >
                    <span className="inspector-channel-glyph" data-button-content>{label}</span>
                  </button>
                );
              })}
              <span aria-hidden="true" className="inspector-histogram-channel-sep" />
              <button
                aria-label="单独显示亮度通道"
                aria-pressed={channels.luma}
                className="inspector-histogram-channel-btn inspector-histogram-luma-btn"
                data-channel="luma"
                onClick={() => updateChannels(toggleHistogramLuma)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  updateChannels(toggleHistogramLuma);
                }}
                title="单独显示亮度（再次点击恢复 RGB）"
                type="button"
              >
                <span className="inspector-channel-glyph" data-button-content>
                  <Sun aria-hidden="true" size={12} />
                </span>
              </button>
            </div>
          ) : (
            <span className="inspector-scope-meta-hint">Rec.709 · 肤色线</span>
          )}
        </div>
      </div>

      <div
        className={`inspector-histogram-canvas-wrap${
          activeScopeMode === "vectorscope" ? " inspector-histogram-canvas-wrap--vectorscope" : ""
        }`}
        data-ready={histogram ? "true" : "false"}
        data-scope-mode={activeScopeMode}
        data-stale={isAnalysisStale ? "true" : undefined}
        onPointerLeave={() => setProbe(null)}
        onPointerMove={
          activeScopeMode === "vectorscope"
            ? undefined
            : (event) => {
                const box = event.currentTarget.getBoundingClientRect();
                const x = Math.min(box.width, Math.max(0, event.clientX - box.left));
                setProbe({
                  ratio: x / Math.max(1, box.width),
                  x,
                  width: box.width
                });
              }
        }
      >
        <canvas
          aria-hidden="true"
          className="inspector-scope-outgoing-canvas"
          ref={outgoingCanvasRef}
        />
        <canvas
          className="inspector-scope-active-canvas"
          height={activeScopeMode === "vectorscope" ? 192 : activeScopeMode === "waveform" ? 140 : 84}
          ref={canvasRef}
          width={activeScopeMode === "vectorscope" ? 192 : 260}
        />
        {activeScopeMode === "histogram" && histogram && histogram.clippedShadows >= 0.005 ? (
          <span
            className="inspector-histogram-clip"
            data-side="shadows"
            title={`暗部溢出 ${formatHistogramPercent(histogram.clippedShadows)}`}
          />
        ) : null}
        {activeScopeMode === "histogram" && histogram && histogram.clippedHighlights >= 0.005 ? (
          <span
            className="inspector-histogram-clip"
            data-side="highlights"
            title={`高光溢出 ${formatHistogramPercent(histogram.clippedHighlights)}`}
          />
        ) : null}
        {probe && histogram && activeScopeMode === "histogram" ? (
          <>
            <span aria-hidden="true" className="inspector-histogram-cursor" style={{ left: probe.x }} />
            <span
              className="inspector-histogram-readout"
              data-align={probe.x > probe.width * 0.55 ? "left" : "right"}
              style={{ left: probe.x }}
            >
              {histogramProbeValue} · {formatHistogramPercent(histogramProbeShare)}
            </span>
          </>
        ) : null}
        {probe && waveformProbeInfo && activeScopeMode === "waveform" ? (
          <>
            <span aria-hidden="true" className="inspector-histogram-cursor" style={{ left: probe.x }} />
            <span
              className="inspector-histogram-readout"
              data-align={probe.x > probe.width * 0.55 ? "left" : "right"}
              style={{ left: probe.x }}
            >
              {waveformProbeInfo.pct}% · 均 {waveformProbeInfo.meanIre} / 峰 {waveformProbeInfo.peakIre} IRE
            </span>
          </>
        ) : null}
      </div>

      {activeScopeMode === "histogram" ? (
        <div aria-hidden="true" className="inspector-histogram-scale" key="scale-histogram">
          <span>暗部</span>
          <span>中间调</span>
          <span>高光</span>
        </div>
      ) : activeScopeMode === "waveform" ? (
        <div aria-hidden="true" className="inspector-histogram-scale" key="scale-waveform">
          <span>画面左</span>
          <span>0–100 IRE</span>
          <span>画面右</span>
        </div>
      ) : (
        <div aria-hidden="true" className="inspector-histogram-scale" key="scale-vectorscope">
          <span>平均饱和 {displayedVideoAnalysis ? `${Math.round(displayedVideoAnalysis.vectorscope.avgSaturation * 100)}%` : "—"}</span>
          <span>峰值 {displayedVideoAnalysis ? `${Math.round(displayedVideoAnalysis.vectorscope.peakSaturation * 100)}%` : "—"}</span>
        </div>
      )}

      {histogram ? (
        <dl className="inspector-histogram-stats" data-stale={isAnalysisStale ? "true" : undefined}>
          <div>
            <dt>平均亮度</dt>
            <dd>{Math.round(histogram.mean)}</dd>
          </div>
          <div>
            <dt>中位数</dt>
            <dd>{histogram.median}</dd>
          </div>
          <div>
            <dt>反差</dt>
            <dd>{Math.round(histogram.deviation)}</dd>
          </div>
          <div data-tone={histogram.clippedShadows >= 0.005 ? "warn" : undefined}>
            <dt>暗部溢出</dt>
            <dd>{formatHistogramPercent(histogram.clippedShadows)}</dd>
          </div>
          <div data-tone={histogram.clippedHighlights >= 0.005 ? "warn" : undefined}>
            <dt>高光溢出</dt>
            <dd>{formatHistogramPercent(histogram.clippedHighlights)}</dd>
          </div>
          {histogram.transparent > 0 ? (
            <div>
              <dt>透明像素</dt>
              <dd>{formatHistogramPercent(histogram.transparent)}</dd>
            </div>
          ) : (
            <div>
              <dt>色阶范围</dt>
              <dd>{histogram.samples > 0 ? `${histogram.minLuma}–${histogram.maxLuma}` : "—"}</dd>
            </div>
          )}
        </dl>
      ) : (
        <div className="inspector-histogram-placeholder" />
      )}
    </div>
  );
}
