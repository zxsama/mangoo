export interface ImageHistogramData {
  red: Uint32Array;
  green: Uint32Array;
  blue: Uint32Array;
  luma: Uint32Array;
  max: number;
  samples: number;
  mean: number;
  median: number;
  deviation: number;
  minLuma: number;
  maxLuma: number;
  clippedShadows: number;
  clippedHighlights: number;
  transparent: number;
}

export interface HistogramChannels {
  r: boolean;
  g: boolean;
  b: boolean;
  luma: boolean;
}

export type HistogramRgbChannel = "r" | "g" | "b";

export const DEFAULT_HISTOGRAM_CHANNELS: HistogramChannels = {
  r: true,
  g: true,
  b: true,
  luma: false
};

export function toggleHistogramRgbChannel(
  current: HistogramChannels,
  channel: HistogramRgbChannel
): HistogramChannels {
  if (current.luma && !current.r && !current.g && !current.b) {
    return {
      r: channel === "r",
      g: channel === "g",
      b: channel === "b",
      luma: false
    };
  }
  const next: HistogramChannels = {
    r: current.r,
    g: current.g,
    b: current.b,
    luma: false,
    [channel]: !current[channel]
  };
  if (!next.r && !next.g && !next.b) {
    return { r: true, g: true, b: true, luma: false };
  }
  return next;
}

export function soloHistogramRgbChannel(
  channel: HistogramRgbChannel,
  current?: HistogramChannels
): HistogramChannels {
  const isAlreadySolo = Boolean(
    current &&
      !current.luma &&
      current.r === (channel === "r") &&
      current.g === (channel === "g") &&
      current.b === (channel === "b")
  );
  if (isAlreadySolo) {
    return {
      r: channel !== "r",
      g: channel !== "g",
      b: channel !== "b",
      luma: false
    };
  }
  return {
    r: channel === "r",
    g: channel === "g",
    b: channel === "b",
    luma: false
  };
}

export function toggleHistogramLuma(current: HistogramChannels): HistogramChannels {
  if (current.luma && !current.r && !current.g && !current.b) {
    return { r: true, g: true, b: true, luma: false };
  }
  return { r: false, g: false, b: false, luma: true };
}

const HISTOGRAM_CACHE_LIMIT = 48;
const histogramCache = new Map<string, ImageHistogramData>();

export function readCachedHistogram(cacheKey: string): ImageHistogramData | null {
  const cached = histogramCache.get(cacheKey);
  if (!cached) {
    return null;
  }
  histogramCache.delete(cacheKey);
  histogramCache.set(cacheKey, cached);
  return cached;
}

function storeCachedHistogram(cacheKey: string, data: ImageHistogramData): ImageHistogramData {
  histogramCache.delete(cacheKey);
  histogramCache.set(cacheKey, data);
  while (histogramCache.size > HISTOGRAM_CACHE_LIMIT) {
    const oldestKey = histogramCache.keys().next().value;
    if (oldestKey === undefined) break;
    histogramCache.delete(oldestKey);
  }
  return data;
}

export function computeHistogramFromPixels(pixels: Uint8ClampedArray): ImageHistogramData {
  const red = new Uint32Array(256);
  const green = new Uint32Array(256);
  const blue = new Uint32Array(256);
  const luma = new Uint32Array(256);
  let samples = 0;
  let shadows = 0;
  let highlights = 0;
  let translucent = 0;
  let sum = 0;
  let sumSquares = 0;

  for (let index = 0; index < pixels.length; index += 4) {
    const alpha = pixels[index + 3] ?? 255;
    if (alpha < 255) translucent += 1;
    if (alpha === 0) continue;
    const r = pixels[index] ?? 0;
    const g = pixels[index + 1] ?? 0;
    const b = pixels[index + 2] ?? 0;
    red[r] += 1;
    green[g] += 1;
    blue[b] += 1;
    const y = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
    luma[y] += 1;
    samples += 1;
    sum += y;
    sumSquares += y * y;
    if (r === 0 || g === 0 || b === 0) shadows += 1;
    if (r === 255 || g === 255 || b === 255) highlights += 1;
  }

  const mean = samples > 0 ? sum / samples : 0;
  const deviation = samples > 0 ? Math.sqrt(Math.max(0, sumSquares / samples - mean * mean)) : 0;
  let median = 0;
  for (let value = 0, seen = 0; value < 256; value += 1) {
    seen += luma[value] ?? 0;
    if (seen * 2 >= samples) {
      median = value;
      break;
    }
  }

  const totalPixels = Math.max(1, pixels.length / 4);
  let minLuma = 0;
  let maxLuma = 0;
  if (samples > 0) {
    for (let value = 0; value < 256; value += 1) {
      if ((luma[value] ?? 0) > 0) {
        minLuma = value;
        break;
      }
    }
    for (let value = 255; value >= 0; value -= 1) {
      if ((luma[value] ?? 0) > 0) {
        maxLuma = value;
        break;
      }
    }
  }
  let max = 1;
  for (const channel of [red, green, blue, luma]) {
    for (let value = 1; value < 255; value += 1) {
      const count = channel[value] ?? 0;
      if (count > max) max = count;
    }
  }

  return {
    red,
    green,
    blue,
    luma,
    max,
    samples,
    mean,
    median,
    deviation,
    minLuma,
    maxLuma,
    clippedShadows: samples > 0 ? shadows / samples : 0,
    clippedHighlights: samples > 0 ? highlights / samples : 0,
    transparent: translucent / totalPixels
  };
}

function drawSourcePixels(
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number
): Uint8ClampedArray | null {
  const maxEdge = Math.max(sourceWidth, sourceHeight);
  if (maxEdge <= 0) return null;
  const scale = Math.min(1, 320 / maxEdge);
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(source, 0, 0, width, height);
    return context.getImageData(0, 0, width, height).data;
  }
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(source, 0, 0, width, height);
  return context.getImageData(0, 0, width, height).data;
}

export async function computeHistogramFromUrl(
  url: string,
  cacheKey: string,
  signal?: AbortSignal
): Promise<ImageHistogramData | null> {
  const cached = readCachedHistogram(cacheKey);
  if (cached) return cached;
  if (signal?.aborted) return null;

  return new Promise<ImageHistogramData | null>((resolve) => {
    const image = new Image();
    image.decoding = "async";
    image.crossOrigin = "anonymous";

    const cleanup = () => {
      image.onload = null;
      image.onerror = null;
      signal?.removeEventListener("abort", handleAbort);
    };

    const handleAbort = () => {
      cleanup();
      resolve(null);
    };

    signal?.addEventListener("abort", handleAbort, { once: true });

    image.onload = () => {
      cleanup();
      if (signal?.aborted) {
        resolve(null);
        return;
      }
      try {
        const pixels = drawSourcePixels(
          image,
          image.naturalWidth || image.width,
          image.naturalHeight || image.height
        );
        if (!pixels) {
          resolve(null);
          return;
        }
        resolve(storeCachedHistogram(cacheKey, computeHistogramFromPixels(pixels)));
      } catch {
        resolve(null);
      }
    };

    image.onerror = () => {
      cleanup();
      resolve(null);
    };

    image.src = url;
  });
}

export function formatHistogramPercent(value: number): string {
  if (value <= 0) return "0%";
  if (value < 0.001) return "<0.1%";
  return `${(value * 100).toFixed(value < 0.1 ? 1 : 0)}%`;
}

export function describeHistogramExposure(histogram: ImageHistogramData): string {
  if (histogram.samples === 0) return "—";
  if (histogram.mean < 70) return "偏暗";
  if (histogram.mean > 185) return "偏亮";
  if (histogram.deviation < 35) return "低反差";
  if (histogram.deviation > 75) return "高反差";
  return "正常";
}

export type VideoScopeMode = "histogram" | "waveform" | "vectorscope";

export const WAVEFORM_COLS = 320;
export const WAVEFORM_ROWS = 256;
export const VECTORSCOPE_SIZE = 256;

export interface VideoWaveformData {
  cols: number;
  rows: number;
  luma: Uint16Array;
  red: Uint16Array;
  green: Uint16Array;
  blue: Uint16Array;
  maxDensity: number;
  sampledHeight: number;
  colMeanIre: Float32Array;
  colPeakIre: Float32Array;
  samples: number;
}

export interface VideoVectorscopeData {
  size: number;
  density: Float32Array;
  sumR: Float32Array;
  sumG: Float32Array;
  sumB: Float32Array;
  maxDensity: number;
  samples: number;
  avgSaturation: number;
  peakSaturation: number;
}

export interface VideoFrameAnalysisData {
  histogram: ImageHistogramData;
  waveform: VideoWaveformData;
  vectorscope: VideoVectorscopeData;
}

export function computeVideoAnalysisFromPixels(
  pixels: Uint8ClampedArray,
  width: number,
  height: number
): VideoFrameAnalysisData {
  const histogram = computeHistogramFromPixels(pixels);
  const cols = WAVEFORM_COLS;
  const rows = WAVEFORM_ROWS;
  const waveCells = cols * rows;
  const wfLuma = new Uint16Array(waveCells);
  const wfRed = new Uint16Array(waveCells);
  const wfGreen = new Uint16Array(waveCells);
  const wfBlue = new Uint16Array(waveCells);
  const colSumY = new Float64Array(cols);
  const colCount = new Uint32Array(cols);
  const colPeakY = new Uint8Array(cols);

  const vecSize = VECTORSCOPE_SIZE;
  const vecCells = vecSize * vecSize;
  const vecDensity = new Float32Array(vecCells);
  const vecSumR = new Float32Array(vecCells);
  const vecSumG = new Float32Array(vecCells);
  const vecSumB = new Float32Array(vecCells);

  const safeW = Math.max(1, Math.trunc(width));
  const safeH = Math.max(1, Math.trunc(height));
  const maxVec = vecSize - 1;
  let samples = 0;
  let maxWfDensity = 1;
  let maxVecDensity = 1;
  let satSum = 0;
  let peakSat = 0;

  for (let py = 0; py < safeH; py += 1) {
    const rowOffset = py * safeW * 4;
    for (let px = 0; px < safeW; px += 1) {
      const idx = rowOffset + px * 4;
      if (idx + 3 >= pixels.length) break;
      const alpha = pixels[idx + 3] ?? 255;
      if (alpha === 0) continue;

      const r = pixels[idx] ?? 0;
      const g = pixels[idx + 1] ?? 0;
      const b = pixels[idx + 2] ?? 0;
      const y = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
      samples += 1;

      const colStart = Math.min(cols - 1, Math.floor((px * cols) / safeW));
      const colEnd =
        safeW < cols
          ? Math.min(cols, Math.max(colStart + 1, Math.floor(((px + 1) * cols) / safeW)))
          : colStart + 1;

      for (let col = colStart; col < colEnd; col += 1) {
        const yCell = y * cols + col;
        const rCell = r * cols + col;
        const gCell = g * cols + col;
        const bCell = b * cols + col;

        const yCount = (wfLuma[yCell] ?? 0) + 1;
        const rCount = (wfRed[rCell] ?? 0) + 1;
        const gCount = (wfGreen[gCell] ?? 0) + 1;
        const bCount = (wfBlue[bCell] ?? 0) + 1;
        wfLuma[yCell] = yCount;
        wfRed[rCell] = rCount;
        wfGreen[gCell] = gCount;
        wfBlue[bCell] = bCount;

        if (yCount > maxWfDensity) maxWfDensity = yCount;
        if (rCount > maxWfDensity) maxWfDensity = rCount;
        if (gCount > maxWfDensity) maxWfDensity = gCount;
        if (bCount > maxWfDensity) maxWfDensity = bCount;

        colSumY[col] += y;
        colCount[col] += 1;
        if (y > (colPeakY[col] ?? 0)) {
          colPeakY[col] = y;
        }
      }

      const rN = r / 255;
      const gN = g / 255;
      const bN = b / 255;
      const yN = 0.2126 * rN + 0.7152 * gN + 0.0722 * bN;
      const cb = (bN - yN) / 1.8556;
      const cr = (rN - yN) / 1.5748;
      const sat = Math.min(1.5, Math.hypot(cb, cr) * 2);
      satSum += sat;
      if (sat > peakSat) peakSat = sat;

      const fx = Math.max(0, Math.min(maxVec, (cb + 0.5) * maxVec));
      const fy = Math.max(0, Math.min(maxVec, (0.5 - cr) * maxVec));
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const x1 = x0 < maxVec ? x0 + 1 : maxVec;
      const y1 = y0 < maxVec ? y0 + 1 : maxVec;
      const wx1 = fx - x0;
      const wx0 = 1 - wx1;
      const wy1 = fy - y0;
      const wy0 = 1 - wy1;

      const w00 = wx0 * wy0;
      const w10 = wx1 * wy0;
      const w01 = wx0 * wy1;
      const w11 = wx1 * wy1;

      const c00 = y0 * vecSize + x0;
      const d00 = (vecDensity[c00] ?? 0) + w00;
      vecDensity[c00] = d00;
      vecSumR[c00] = (vecSumR[c00] ?? 0) + r * w00;
      vecSumG[c00] = (vecSumG[c00] ?? 0) + g * w00;
      vecSumB[c00] = (vecSumB[c00] ?? 0) + b * w00;
      if (d00 > maxVecDensity) maxVecDensity = d00;

      if (w10 > 0) {
        const c10 = y0 * vecSize + x1;
        const d10 = (vecDensity[c10] ?? 0) + w10;
        vecDensity[c10] = d10;
        vecSumR[c10] = (vecSumR[c10] ?? 0) + r * w10;
        vecSumG[c10] = (vecSumG[c10] ?? 0) + g * w10;
        vecSumB[c10] = (vecSumB[c10] ?? 0) + b * w10;
        if (d10 > maxVecDensity) maxVecDensity = d10;
      }
      if (w01 > 0) {
        const c01 = y1 * vecSize + x0;
        const d01 = (vecDensity[c01] ?? 0) + w01;
        vecDensity[c01] = d01;
        vecSumR[c01] = (vecSumR[c01] ?? 0) + r * w01;
        vecSumG[c01] = (vecSumG[c01] ?? 0) + g * w01;
        vecSumB[c01] = (vecSumB[c01] ?? 0) + b * w01;
        if (d01 > maxVecDensity) maxVecDensity = d01;
      }
      if (w11 > 0) {
        const c11 = y1 * vecSize + x1;
        const d11 = (vecDensity[c11] ?? 0) + w11;
        vecDensity[c11] = d11;
        vecSumR[c11] = (vecSumR[c11] ?? 0) + r * w11;
        vecSumG[c11] = (vecSumG[c11] ?? 0) + g * w11;
        vecSumB[c11] = (vecSumB[c11] ?? 0) + b * w11;
        if (d11 > maxVecDensity) maxVecDensity = d11;
      }
    }
  }

  const colMeanIre = new Float32Array(cols);
  const colPeakIre = new Float32Array(cols);
  for (let col = 0; col < cols; col += 1) {
    const count = colCount[col] ?? 0;
    colMeanIre[col] = count > 0 ? ((colSumY[col] ?? 0) / count / 255) * 100 : 0;
    colPeakIre[col] = ((colPeakY[col] ?? 0) / 255) * 100;
  }

  return {
    histogram,
    waveform: {
      cols,
      rows,
      luma: wfLuma,
      red: wfRed,
      green: wfGreen,
      blue: wfBlue,
      maxDensity: maxWfDensity,
      sampledHeight: safeH,
      colMeanIre,
      colPeakIre,
      samples
    },
    vectorscope: {
      size: vecSize,
      density: vecDensity,
      sumR: vecSumR,
      sumG: vecSumG,
      sumB: vecSumB,
      maxDensity: maxVecDensity,
      samples,
      avgSaturation: samples > 0 ? satSum / samples : 0,
      peakSaturation: peakSat
    }
  };
}

const VIDEO_ANALYSIS_CACHE_LIMIT = 32;
const videoAnalysisCache = new Map<string, VideoFrameAnalysisData>();

export function readCachedVideoAnalysis(cacheKey: string): VideoFrameAnalysisData | null {
  const cached = videoAnalysisCache.get(cacheKey);
  if (!cached) return null;
  videoAnalysisCache.delete(cacheKey);
  videoAnalysisCache.set(cacheKey, cached);
  return cached;
}

function storeCachedVideoAnalysis(
  cacheKey: string,
  data: VideoFrameAnalysisData
): VideoFrameAnalysisData {
  videoAnalysisCache.delete(cacheKey);
  videoAnalysisCache.set(cacheKey, data);
  while (videoAnalysisCache.size > VIDEO_ANALYSIS_CACHE_LIMIT) {
    const oldestKey = videoAnalysisCache.keys().next().value;
    if (oldestKey === undefined) break;
    videoAnalysisCache.delete(oldestKey);
  }
  return data;
}

let sharedVideoSampleCanvas: HTMLCanvasElement | null = null;
let sharedVideoSampleCtx: CanvasRenderingContext2D | null = null;

function drawSourcePixelsWithSize(
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number,
  maxLongEdge: number
): { pixels: Uint8ClampedArray; width: number; height: number } | null {
  const maxEdge = Math.max(sourceWidth, sourceHeight);
  if (maxEdge <= 0) return null;
  const scale = Math.min(1, maxLongEdge / maxEdge);
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  if (typeof document === "undefined") {
    if (typeof OffscreenCanvas === "undefined") return null;
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(source, 0, 0, width, height);
    return { pixels: context.getImageData(0, 0, width, height).data, width, height };
  }
  if (!sharedVideoSampleCanvas) {
    sharedVideoSampleCanvas = document.createElement("canvas");
    sharedVideoSampleCtx = sharedVideoSampleCanvas.getContext("2d", {
      willReadFrequently: true
    });
  }
  if (!sharedVideoSampleCtx) return null;
  if (sharedVideoSampleCanvas.width !== width || sharedVideoSampleCanvas.height !== height) {
    sharedVideoSampleCanvas.width = width;
    sharedVideoSampleCanvas.height = height;
  }
  sharedVideoSampleCtx.clearRect(0, 0, width, height);
  sharedVideoSampleCtx.drawImage(source, 0, 0, width, height);
  return {
    pixels: sharedVideoSampleCtx.getImageData(0, 0, width, height).data,
    width,
    height
  };
}

export function computeVideoAnalysisFromVideoElement(
  video: HTMLVideoElement
): VideoFrameAnalysisData | null {
  if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
    return null;
  }
  try {
    const sample = drawSourcePixelsWithSize(video, video.videoWidth, video.videoHeight, 480);
    if (!sample) return null;
    return computeVideoAnalysisFromPixels(sample.pixels, sample.width, sample.height);
  } catch {
    return null;
  }
}

export async function computeVideoAnalysisFromUrl(
  url: string,
  cacheKey: string,
  signal?: AbortSignal
): Promise<VideoFrameAnalysisData | null> {
  const cached = readCachedVideoAnalysis(cacheKey);
  if (cached) return cached;
  if (signal?.aborted) return null;

  return new Promise<VideoFrameAnalysisData | null>((resolve) => {
    const image = new Image();
    image.decoding = "async";
    image.crossOrigin = "anonymous";

    const cleanup = () => {
      image.onload = null;
      image.onerror = null;
      signal?.removeEventListener("abort", handleAbort);
    };

    const handleAbort = () => {
      cleanup();
      resolve(null);
    };

    signal?.addEventListener("abort", handleAbort, { once: true });

    image.onload = () => {
      cleanup();
      if (signal?.aborted) {
        resolve(null);
        return;
      }
      try {
        const sample = drawSourcePixelsWithSize(
          image,
          image.naturalWidth || image.width,
          image.naturalHeight || image.height,
          480
        );
        if (!sample) {
          resolve(null);
          return;
        }
        resolve(
          storeCachedVideoAnalysis(
            cacheKey,
            computeVideoAnalysisFromPixels(sample.pixels, sample.width, sample.height)
          )
        );
      } catch {
        resolve(null);
      }
    };

    image.onerror = () => {
      cleanup();
      resolve(null);
    };

    image.src = url;
  });
}
