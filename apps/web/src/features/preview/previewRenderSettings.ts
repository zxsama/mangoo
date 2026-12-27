// Pure mapping and sizing rules for preview scaling interpolation and channel
// isolation. No DOM, no React — the contract is testable under node --test.
//
// `lanczos3` and `manga` execute real two-pass GPU kernels in
// `previewImageResampler.ts` on the still-image canvas lane at display pixel
// resolution; `bilinear` and `nearest` keep the zero-overhead CSS/Canvas2D path.

export type PreviewRenderFilter =
  | "lanczos3"
  | "manga"
  | "bilinear"
  | "nearest";
export type PreviewChannelComponent = "r" | "g" | "b" | "a";
export type PreviewChannel =
  | "rgba"
  | "rgb"
  | "rga"
  | "rba"
  | "gba"
  | "rg"
  | "rb"
  | "gb"
  | "ra"
  | "ga"
  | "ba"
  | "r"
  | "g"
  | "b"
  | "a";

export interface PreviewChannelMask {
  r: boolean;
  g: boolean;
  b: boolean;
  a: boolean;
}

export const DEFAULT_PREVIEW_RENDER_FILTER: PreviewRenderFilter = "lanczos3";
export const DEFAULT_PREVIEW_CHANNEL: PreviewChannel = "rgba";

export const PREVIEW_CHANNEL_COMPONENTS: ReadonlyArray<{
  key: PreviewChannelComponent;
  label: string;
}> = [
  { key: "r", label: "R" },
  { key: "g", label: "G" },
  { key: "b", label: "B" },
  { key: "a", label: "A" }
];

export const MAX_GPU_RESAMPLE_EDGE_PX = 4096;
export const MAX_GPU_RESAMPLE_PIXELS = 16_777_216;
export const MAX_ORIGINAL_LONG_EDGE_FOR_GPU_FILTER_PX = 8192;

// Ordered top-to-bottom from highest visual quality to simplest sampling.
export const PREVIEW_RENDER_FILTERS: ReadonlyArray<{
  value: PreviewRenderFilter;
  label: string;
}> = [
  { value: "lanczos3", label: "Lanczos3" },
  { value: "manga", label: "漫画优化" },
  { value: "bilinear", label: "双线性" },
  { value: "nearest", label: "最近邻" }
];

const PREVIEW_CHANNEL_ORDER: ReadonlyArray<PreviewChannel> = [
  "rgba",
  "rgb",
  "rga",
  "rba",
  "gba",
  "rg",
  "rb",
  "gb",
  "ra",
  "ga",
  "ba",
  "r",
  "g",
  "b",
  "a"
];

export const PREVIEW_CHANNELS: ReadonlyArray<{ value: PreviewChannel; label: string }> =
  PREVIEW_CHANNEL_ORDER.map((value) => ({ value, label: value.toUpperCase() }));

const PREVIEW_CHANNEL_SET = new Set<string>(PREVIEW_CHANNEL_ORDER);

export function isPreviewChannel(value: unknown): value is PreviewChannel {
  return typeof value === "string" && PREVIEW_CHANNEL_SET.has(value);
}

export function previewChannelMask(channel: PreviewChannel): PreviewChannelMask {
  return {
    r: channel.includes("r"),
    g: channel.includes("g"),
    b: channel.includes("b"),
    a: channel.includes("a")
  };
}

function channelFromMask(mask: PreviewChannelMask): PreviewChannel {
  const value = `${mask.r ? "r" : ""}${mask.g ? "g" : ""}${mask.b ? "b" : ""}${mask.a ? "a" : ""}`;
  return isPreviewChannel(value) ? value : DEFAULT_PREVIEW_CHANNEL;
}

export function togglePreviewChannelComponent(
  current: PreviewChannel,
  component: PreviewChannelComponent
): PreviewChannel {
  const mask = previewChannelMask(current);
  mask[component] = !mask[component];
  return channelFromMask(mask);
}

export function soloPreviewChannelComponent(
  component: PreviewChannelComponent,
  current?: PreviewChannel
): PreviewChannel {
  if (current === component) {
    return channelFromMask({
      r: component !== "r",
      g: component !== "g",
      b: component !== "b",
      a: component !== "a"
    });
  }
  return component;
}

export function isGpuResampledFilter(
  filter: PreviewRenderFilter
): filter is Exclude<PreviewRenderFilter, "bilinear" | "nearest"> {
  return filter !== "bilinear" && filter !== "nearest";
}

export function imageRenderingForFilter(filter: PreviewRenderFilter): string {
  return filter === "nearest" ? "pixelated" : "auto";
}

export function shouldRequestOriginalForRenderFilter(
  filter: PreviewRenderFilter,
  dimensions?: { width?: number | null; height?: number | null } | null
): boolean {
  if (!isGpuResampledFilter(filter)) {
    return false;
  }
  const width = dimensions?.width ?? 0;
  const height = dimensions?.height ?? 0;
  if (width <= 0 || height <= 0) {
    return true;
  }
  return Math.max(width, height) <= MAX_ORIGINAL_LONG_EDGE_FOR_GPU_FILTER_PX;
}

export function resolveGpuResampledBackingSize({
  cssWidth,
  cssHeight,
  displayScale,
  dpr,
  maxEdge = MAX_GPU_RESAMPLE_EDGE_PX,
  maxPixels = MAX_GPU_RESAMPLE_PIXELS
}: {
  cssWidth: number;
  cssHeight: number;
  displayScale: number;
  dpr: number;
  maxEdge?: number;
  maxPixels?: number;
}): { backingWidth: number; backingHeight: number } {
  const safeScale = Number.isFinite(displayScale) && displayScale > 0 ? displayScale : 1;
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const desiredWidth = Math.max(1, Math.round(cssWidth * safeScale * safeDpr));
  const desiredHeight = Math.max(1, Math.round(cssHeight * safeScale * safeDpr));

  let clamp = 1;
  const longest = Math.max(desiredWidth, desiredHeight);
  if (longest > maxEdge) {
    clamp = Math.min(clamp, maxEdge / longest);
  }
  const pixels = desiredWidth * desiredHeight;
  if (pixels > maxPixels) {
    clamp = Math.min(clamp, Math.sqrt(maxPixels / pixels));
  }
  return {
    backingWidth: Math.max(1, Math.round(desiredWidth * clamp)),
    backingHeight: Math.max(1, Math.round(desiredHeight * clamp))
  };
}

const CHANNEL_FILTER_IDS = Object.fromEntries(
  PREVIEW_CHANNEL_ORDER.filter((channel): channel is Exclude<PreviewChannel, "rgba"> => channel !== "rgba").map(
    (channel) => [channel, `mangoo-channel-${channel}`]
  )
) as Record<Exclude<PreviewChannel, "rgba">, string>;

/**
 * The SVG filter id for a channel view, or `null` for the default RGBA view.
 *
 * `null` is load-bearing: the default must apply NO `filter` property at all, so
 * a user who never opens the panel pays nothing.
 */
export function channelFilterId(channel: PreviewChannel): string | null {
  return channel === "rgba" ? null : CHANNEL_FILTER_IDS[channel];
}

function buildChannelMatrixValues(channel: Exclude<PreviewChannel, "rgba">): string {
  if (channel === "r") return "1 0 0 0 0  1 0 0 0 0  1 0 0 0 0  0 0 0 0 1";
  if (channel === "g") return "0 1 0 0 0  0 1 0 0 0  0 1 0 0 0  0 0 0 0 1";
  if (channel === "b") return "0 0 1 0 0  0 0 1 0 0  0 0 1 0 0  0 0 0 0 1";
  if (channel === "a") return "0 0 0 1 0  0 0 0 1 0  0 0 0 1 0  0 0 0 0 1";
  const mask = previewChannelMask(channel);
  const rRow = mask.r ? "1 0 0 0 0" : "0 0 0 0 0";
  const gRow = mask.g ? "0 1 0 0 0" : "0 0 0 0 0";
  const bRow = mask.b ? "0 0 1 0 0" : "0 0 0 0 0";
  const aRow = mask.a ? "0 0 0 1 0" : "0 0 0 0 1";
  return `${rRow}  ${gRow}  ${bRow}  ${aRow}`;
}

// 4x5 feColorMatrix rows: R, G, B, A. Each row is [r g b a offset].
// Solo channels display as opaque greyscale (A=1); multi-channel masks preserve
// alpha when A is enabled and force A=1 when A is disabled.
export const CHANNEL_MATRICES: ReadonlyArray<{ id: string; values: string }> = PREVIEW_CHANNEL_ORDER
  .filter((channel): channel is Exclude<PreviewChannel, "rgba"> => channel !== "rgba")
  .map((channel) => ({
    id: CHANNEL_FILTER_IDS[channel],
    values: buildChannelMatrixValues(channel)
  }));
