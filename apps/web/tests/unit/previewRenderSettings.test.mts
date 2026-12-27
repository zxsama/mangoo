import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, it } from "node:test";

register("./resolve-source-imports.mjs", import.meta.url);

const {
  CHANNEL_MATRICES,
  DEFAULT_PREVIEW_RENDER_FILTER,
  PREVIEW_CHANNELS,
  PREVIEW_CHANNEL_COMPONENTS,
  PREVIEW_RENDER_FILTERS,
  channelFilterId,
  imageRenderingForFilter,
  isGpuResampledFilter,
  previewChannelMask,
  resolveGpuResampledBackingSize,
  shouldRequestOriginalForRenderFilter,
  soloPreviewChannelComponent,
  togglePreviewChannelComponent
} = await import("../../src/features/preview/previewRenderSettings.ts");

describe("preview scaling filter", () => {
  it("orders filters by visual quality with Lanczos3 as default", () => {
    assert.equal(DEFAULT_PREVIEW_RENDER_FILTER, "lanczos3");
    assert.deepEqual(
      PREVIEW_RENDER_FILTERS.map((option) => option.value),
      ["lanczos3", "manga", "bilinear", "nearest"]
    );
  });

  it("maps each filter to the CSS keyword and GPU resampling flag", () => {
    assert.equal(imageRenderingForFilter("nearest"), "pixelated");
    assert.equal(imageRenderingForFilter("bilinear"), "auto");
    assert.equal(imageRenderingForFilter("lanczos3"), "auto");
    assert.equal(imageRenderingForFilter("manga"), "auto");

    assert.equal(isGpuResampledFilter("bilinear"), false);
    assert.equal(isGpuResampledFilter("nearest"), false);
    assert.equal(isGpuResampledFilter("lanczos3"), true);
    assert.equal(isGpuResampledFilter("manga"), true);
  });

  it("uses concise algorithm/mode names without vague quality adjectives", () => {
    const labels = PREVIEW_RENDER_FILTERS.map((option) => option.label);
    for (const label of labels) {
      assert.ok(label.length <= 12, `label should be concise: ${label}`);
      for (const banned of ["Smooth", "High quality", "Fast"]) {
        assert.ok(!label.includes(banned), `label must not say "${banned}": ${label}`);
      }
    }
    assert.deepEqual(labels, ["Lanczos3", "漫画优化", "双线性", "最近邻"]);
  });

  it("bounds GPU resampled backing dimensions and original-pixel preference", () => {
    assert.deepEqual(
      resolveGpuResampledBackingSize({ cssWidth: 2000, cssHeight: 3000, displayScale: 0.35, dpr: 1 }),
      { backingWidth: 700, backingHeight: 1050 }
    );
    const capped = resolveGpuResampledBackingSize({
      cssWidth: 4000,
      cssHeight: 6000,
      displayScale: 2,
      dpr: 2
    });
    assert.ok(Math.max(capped.backingWidth, capped.backingHeight) <= 4096);
    assert.equal(shouldRequestOriginalForRenderFilter("bilinear", { width: 2000, height: 3000 }), false);
    assert.equal(shouldRequestOriginalForRenderFilter("lanczos3", { width: 2000, height: 3000 }), true);
    assert.equal(shouldRequestOriginalForRenderFilter("manga", { width: 2000, height: 3000 }), true);
    assert.equal(shouldRequestOriginalForRenderFilter("manga", { width: 12000, height: 8000 }), false);
  });
});

describe("preview channel isolation", () => {
  it("applies NO filter for the default RGBA view", () => {
    assert.equal(channelFilterId("rgba"), null);
  });

  it("returns a distinct filter id for every non-default channel combination", () => {
    const nonDefault = PREVIEW_CHANNELS.map((option) => option.value).filter((value) => value !== "rgba");
    const ids = nonDefault.map((c) => channelFilterId(c));
    assert.equal(nonDefault.length, 14);
    assert.ok(ids.every((id) => typeof id === "string" && id.length > 0), String(ids));
    assert.equal(new Set(ids).size, ids.length, "ids must be unique");
  });

  it("defines a matrix for every id it can return", () => {
    const defined = new Set(CHANNEL_MATRICES.map((m) => m.id));
    for (const option of PREVIEW_CHANNELS) {
      const id = channelFilterId(option.value);
      if (id === null) continue;
      assert.ok(defined.has(id), `no matrix defined for ${option.value} -> ${id}`);
    }
  });

  it("forces alpha=1 for opaque/solo views and preserves alpha for multi-channel masks with A", () => {
    const byId = new Map(CHANNEL_MATRICES.map((m) => [m.id, m.values]));
    for (const option of PREVIEW_CHANNELS) {
      const id = channelFilterId(option.value);
      if (id === null) continue;
      const nums = byId.get(id)!.trim().split(/\s+/).map(Number);
      assert.equal(nums.length, 20, `${id} must be a 4x5 matrix`);
      const isSolo = option.value.length === 1;
      const keepsAlpha = !isSolo && option.value.includes("a");
      assert.deepEqual(
        nums.slice(15),
        keepsAlpha ? [0, 0, 0, 1, 0] : [0, 0, 0, 0, 1],
        `${id} alpha row must ${keepsAlpha ? "preserve A" : "force A=1"}`
      );
    }
  });

  it("broadcasts a single channel to R, G and B so it reads as greyscale", () => {
    const byId = new Map(CHANNEL_MATRICES.map((m) => [m.id, m.values]));
    for (const [channel, sourceIndex] of [
      ["r", 0],
      ["g", 1],
      ["b", 2],
      ["a", 3]
    ] as const) {
      const nums = byId
        .get(channelFilterId(channel) as string)!
        .trim()
        .split(/\s+/)
        .map(Number);
      for (const outputRow of [0, 1, 2]) {
        assert.equal(
          nums[outputRow * 5 + sourceIndex],
          1,
          `${channel}: output row ${outputRow} must read source ${sourceIndex}`
        );
      }
    }
  });

  it("supports left-click multi-channel toggle and right-click solo/exclude across RGBA", () => {
    assert.deepEqual(
      PREVIEW_CHANNEL_COMPONENTS.map((item) => item.key),
      ["r", "g", "b", "a"]
    );
    assert.deepEqual(previewChannelMask("rba"), { r: true, g: false, b: true, a: true });
    assert.equal(togglePreviewChannelComponent("rgba", "a"), "rgb");
    assert.equal(togglePreviewChannelComponent("rgb", "b"), "rg");
    assert.equal(togglePreviewChannelComponent("rg", "a"), "rga");
    assert.equal(soloPreviewChannelComponent("g"), "g");
    assert.equal(soloPreviewChannelComponent("g", "rgba"), "g");
    assert.equal(soloPreviewChannelComponent("g", "g"), "rba");
    assert.equal(soloPreviewChannelComponent("r", "r"), "gba");
    assert.equal(soloPreviewChannelComponent("b", "b"), "rga");
    assert.equal(soloPreviewChannelComponent("a", "a"), "rgb");
    assert.equal(soloPreviewChannelComponent("g", "rba"), "g");
    assert.equal(togglePreviewChannelComponent("g", "r"), "rg");
    // Unselecting the final active channel restores full RGBA so the viewport never blanks out.
    assert.equal(togglePreviewChannelComponent("g", "g"), "rgba");
  });
});

const { DEFAULT_PREVIEW_PREFERENCES, normalizePreviewPreferences } = await import(
  "../../src/features/preview/previewPreferences.ts"
);
const {
  DEFAULT_HISTOGRAM_CHANNELS,
  computeVideoAnalysisFromPixels,
  soloHistogramRgbChannel,
  toggleHistogramLuma,
  toggleHistogramRgbChannel
} = await import("../../src/features/preview/histogram.ts");

describe("histogram channel controls", () => {
  it("solos luminance on click and matches right-click solo/exclude logic on RGB", () => {
    const lumaOnly = toggleHistogramLuma(DEFAULT_HISTOGRAM_CHANNELS);
    assert.deepEqual(lumaOnly, { r: false, g: false, b: false, luma: true });
    assert.deepEqual(toggleHistogramLuma(lumaOnly), DEFAULT_HISTOGRAM_CHANNELS);

    assert.deepEqual(toggleHistogramRgbChannel(lumaOnly, "g"), {
      r: false,
      g: true,
      b: false,
      luma: false
    });

    const soloR = soloHistogramRgbChannel("r", DEFAULT_HISTOGRAM_CHANNELS);
    assert.deepEqual(soloR, { r: true, g: false, b: false, luma: false });
    const excludeR = soloHistogramRgbChannel("r", soloR);
    assert.deepEqual(excludeR, { r: false, g: true, b: true, luma: false });
    assert.deepEqual(soloHistogramRgbChannel("r", excludeR), soloR);

    const soloB = soloHistogramRgbChannel("b", excludeR);
    assert.deepEqual(soloB, { r: false, g: false, b: true, luma: false });
    assert.deepEqual(toggleHistogramRgbChannel(soloB, "b"), DEFAULT_HISTOGRAM_CHANNELS);
  });

  it("computes waveform IRE and vectorscope saturation from video pixels", () => {
    // 4x2 frame: left half neutral black (0,0,0), right half pure white (255,255,255)
    const neutralPixels = new Uint8ClampedArray(4 * 2 * 4);
    for (let y = 0; y < 2; y += 1) {
      for (let x = 0; x < 4; x += 1) {
        const i = (y * 4 + x) * 4;
        const v = x < 2 ? 0 : 255;
        neutralPixels[i] = v;
        neutralPixels[i + 1] = v;
        neutralPixels[i + 2] = v;
        neutralPixels[i + 3] = 255;
      }
    }
    const neutral = computeVideoAnalysisFromPixels(neutralPixels, 4, 2);
    assert.equal(neutral.waveform.samples, 8);
    assert.equal(neutral.waveform.colMeanIre[0], 0);
    assert.equal(neutral.waveform.colPeakIre[neutral.waveform.cols - 1], 100);
    assert.ok(neutral.vectorscope.avgSaturation < 0.01);

    // Saturated red frame should push vectorscope saturation up cleanly
    const redPixels = new Uint8ClampedArray(2 * 2 * 4);
    for (let i = 0; i < redPixels.length; i += 4) {
      redPixels[i] = 255;
      redPixels[i + 1] = 0;
      redPixels[i + 2] = 0;
      redPixels[i + 3] = 255;
    }
    const red = computeVideoAnalysisFromPixels(redPixels, 2, 2);
    assert.equal(red.vectorscope.samples, 4);
    assert.ok(red.vectorscope.avgSaturation > 0.8);
    assert.ok(red.vectorscope.peakSaturation >= red.vectorscope.avgSaturation);
  });
});

describe("render settings persistence", () => {
  it("defaults to lanczos3 and RGBA", () => {
    assert.equal(DEFAULT_PREVIEW_PREFERENCES.previewRenderFilter, "lanczos3");
    assert.equal(DEFAULT_PREVIEW_PREFERENCES.previewChannel, "rgba");
  });

  it("falls back per field for a blob written before these keys existed", () => {
    const normalized = normalizePreviewPreferences({ previewBufferLimitMb: 900 });
    assert.equal(normalized.previewRenderFilter, "lanczos3");
    assert.equal(normalized.previewChannel, "rgba");
    assert.equal(normalized.previewBufferLimitMb, 900, "unrelated fields survive");
  });

  it("round-trips valid values", () => {
    for (const filter of ["lanczos3", "manga", "bilinear", "nearest"] as const) {
      const normalized = normalizePreviewPreferences({
        previewRenderFilter: filter,
        previewChannel: "a"
      });
      assert.equal(normalized.previewRenderFilter, filter);
      assert.equal(normalized.previewChannel, "a");
    }
  });

  it("migrates retired filter names and rejects invalid values cleanly", () => {
    for (const legacy of ["mitchell", "catmull-rom", "lanczos"] as const) {
      const normalized = normalizePreviewPreferences({
        previewRenderFilter: legacy as never,
        previewChannel: "cmyk" as never
      });
      assert.equal(normalized.previewRenderFilter, "lanczos3");
      assert.equal(normalized.previewChannel, "rgba");
    }
  });
});
