import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import {
  buildFolderCoverLayout,
  buildFolderWindowGeometry,
  buildLayoutGeometry,
  findDirectionalNeighborIndex,
  resolveFolderCoverHeight,
  resolveFolderRowHorizontalOffset,
  resolveFolderWindowPlacement,
  resolveMediaAspectRatio
} from "../../src/features/media-grid/layoutGeometry.ts";
import {
  computeGridLabelBlockHeight,
  DEFAULT_LIBRARY_GRID_PREFERENCES,
  GRID_LABEL_DESCENDER_BUFFER_PX,
  GRID_ROW_GAP_EXTRA_PX,
  normalizeLibraryGridPreferences,
  resolveGridRowGap
} from "../../src/features/media-grid/gridPreferences.ts";
import { isFolderLayoutMode } from "../../src/features/media-grid/layoutMode.ts";
import {
  buildWindowedMediaGeometry,
  resolveMediaGeometryStrategy,
  windowedPhysicalScrollTopForLogicalMediaScroll,
  WINDOWED_MEDIA_PHYSICAL_SPACER_LIMIT_PX
} from "../../src/features/media-grid/windowedMediaGeometry.ts";
import * as windowedMediaGeometry from "../../src/features/media-grid/windowedMediaGeometry.ts";

type WindowedVirtualizationPlanBuilder = (input: {
  geometry: ReturnType<typeof buildWindowedMediaGeometry>;
  mediaOffset: number;
  overscanSegments: number;
  prefixVirtualRowCount: number;
  scrollTop: number;
  viewportHeight: number;
}) => {
  logicalMediaScrollTop: number;
  mediaRenderOffset: number;
  mediaSegmentIndexes: number[];
  spacerSize: number;
  virtualizerCount: number;
};

const SAFE_BROWSER_SPACER_PX = WINDOWED_MEDIA_PHYSICAL_SPACER_LIMIT_PX;

function compressedScrollTopForLogicalPosition(input: {
  logicalMediaScrollTop: number;
  mediaOffset: number;
  logicalTotalSize: number;
  viewportHeight: number;
}) {
  const physicalMediaExtent = Math.min(
    input.logicalTotalSize,
    SAFE_BROWSER_SPACER_PX - input.mediaOffset
  );
  const physicalRange = Math.max(0, physicalMediaExtent - input.viewportHeight);
  const logicalRange = Math.max(0, input.logicalTotalSize - input.viewportHeight);
  const progress = logicalRange === 0
    ? 0
    : Math.max(0, Math.min(1, input.logicalMediaScrollTop / logicalRange));
  return input.mediaOffset + progress * physicalRange;
}

function virtualizationPlanBuilder(): WindowedVirtualizationPlanBuilder {
  const builder = Reflect.get(windowedMediaGeometry, "buildWindowedMediaVirtualizationPlan");
  assert.equal(typeof builder, "function", "the production windowed virtualization plan must exist");
  return builder as WindowedVirtualizationPlanBuilder;
}

describe("windowed adaptive and waterfall geometry", () => {
  it("selects the bounded production branch above the justified full-total cap", () => {
    for (const layoutMode of ["adaptive", "waterfall"] as const) {
      assert.deepEqual(resolveMediaGeometryStrategy({
        hasMediaSlots: true,
        itemCount: 20_001,
        layoutMode,
        loadedItemCount: 96
      }), {
        justifiedFullTotal: false,
        windowedMedia: true
      });
      assert.deepEqual(resolveMediaGeometryStrategy({
        hasMediaSlots: true,
        itemCount: 20_000,
        layoutMode,
        loadedItemCount: 96
      }), {
        justifiedFullTotal: true,
        windowedMedia: false
      });
    }
  });

  it("preserves justified layout semantics for a million items without materializing them", () => {
    for (const layoutMode of ["adaptive", "waterfall"] as const) {
      const startedAt = performance.now();
      const geometry = buildWindowedMediaGeometry({
        count: 1_000_000,
        gap: 8,
        labelHeight: 36,
        layoutMode,
        tileMinWidth: 180,
        viewportWidth: 960
      });
      const buildDurationMs = performance.now() - startedAt;
      const first = geometry.resolvePlacement(0);
      const second = geometry.resolvePlacement(1);
      const deep = geometry.resolvePlacement(900_004);

      assert.ok(first && second && deep);
      assert.equal(geometry.layoutMode, layoutMode);
      assert.ok(geometry.segmentCount > 0);
      assert.ok(buildDurationMs < 50, `${layoutMode} geometry took ${buildDurationMs}ms`);
      assert.equal(
        Object.values(geometry).some((value) => Array.isArray(value) && value.length > 1_000),
        false,
        "the million-item geometry must stay bounded"
      );
      if (layoutMode === "adaptive") {
        assert.notEqual(first.width, second.width, "adaptive rows must retain varied widths");
      } else {
        assert.notEqual(first.thumbHeight, second.thumbHeight, "waterfall tiles must retain varied heights");
      }
      assert.ok(deep.top > 0);
    }
  });

  it("resolves bounded visible segments and an exact deep target", () => {
    for (const layoutMode of ["adaptive", "waterfall"] as const) {
      const geometry = buildWindowedMediaGeometry({
        count: 1_000_000,
        gap: 8,
        labelHeight: 36,
        layoutMode,
        tileMinWidth: 180,
        viewportWidth: 960
      });
      const targetIndex = 900_004;
      const target = geometry.resolvePlacement(targetIndex);
      assert.ok(target);
      const segmentIndex = geometry.segmentIndexForItem(targetIndex);
      assert.ok(segmentIndex !== undefined);
      assert.ok(geometry.resolveSegment(segmentIndex)?.itemIndexes.includes(targetIndex));

      const visible = geometry.itemIndexesInRange(target.top, target.top + 800);
      assert.ok(visible.includes(targetIndex));
      assert.ok(visible.length < 200, "one viewport must not expand into an unbounded item set");
    }
  });

  it("keeps a million-item production virtual range bounded outside TanStack measurements", () => {
    const buildPlan = virtualizationPlanBuilder();
    for (const layoutMode of ["adaptive", "waterfall"] as const) {
      const geometry = buildWindowedMediaGeometry({
        count: 1_000_000,
        gap: 8,
        labelHeight: 36,
        layoutMode,
        tileMinWidth: 180,
        viewportWidth: 960
      });
      const deepPlacement = geometry.resolvePlacement(900_004);
      assert.ok(deepPlacement);

      const startedAt = performance.now();
      const viewportHeight = 800;
      const plan = buildPlan({
        geometry,
        mediaOffset: 72,
        overscanSegments: 10,
        prefixVirtualRowCount: 3,
        scrollTop: windowedPhysicalScrollTopForLogicalMediaScroll({
          geometry,
          logicalMediaScrollTop: deepPlacement.top,
          mediaOffset: 72,
          viewportHeight
        }),
        viewportHeight
      });
      const durationMs = performance.now() - startedAt;

      assert.equal(plan.virtualizerCount, 3, "TanStack may measure only the bounded prefix rows");
      assert.equal(plan.spacerSize, Math.min(72 + geometry.totalSize, SAFE_BROWSER_SPACER_PX));
      assert.ok(plan.mediaSegmentIndexes.length > 0);
      assert.ok(plan.mediaSegmentIndexes.length < 64, "rendered media segments must stay viewport-bounded");
      assert.ok(durationMs < 50, `${layoutMode} virtual range took ${durationMs}ms`);
    }
  });

  it("keeps the first, middle, and tail reachable below the browser layout-height ceiling", () => {
    const buildPlan = virtualizationPlanBuilder();
    for (const layoutMode of ["adaptive", "waterfall"] as const) {
      for (const viewport of [
        { height: 640, width: 760 },
        { height: 1080, width: 1000 }
      ]) {
        const geometry = buildWindowedMediaGeometry({
          count: 1_000_000,
          gap: 8,
          labelHeight: 36,
          layoutMode,
          tileMinWidth: 180,
          viewportWidth: viewport.width
        });
        assert.ok(
          geometry.totalSize > 33_554_428,
          `${layoutMode}/${viewport.width} must exercise Chromium's oversized-layout branch`
        );

        const mediaOffset = 72;
        for (const targetIndex of [0, 500_000, 999_999]) {
          const placement = geometry.resolvePlacement(targetIndex);
          const targetSegment = geometry.segmentIndexForItem(targetIndex);
          assert.ok(placement && targetSegment !== undefined);
          const logicalMediaScrollTop = Math.max(
            0,
            Math.min(
              geometry.totalSize - viewport.height,
              placement.top + placement.frameHeight / 2 - viewport.height / 2
            )
          );
          const physicalScrollTop = compressedScrollTopForLogicalPosition({
            logicalMediaScrollTop,
            logicalTotalSize: geometry.totalSize,
            mediaOffset,
            viewportHeight: viewport.height
          });
          const plan = buildPlan({
            geometry,
            mediaOffset,
            overscanSegments: 10,
            prefixVirtualRowCount: 3,
            scrollTop: physicalScrollTop,
            viewportHeight: viewport.height
          });

          assert.ok(plan.spacerSize <= SAFE_BROWSER_SPACER_PX);
          assert.ok(plan.mediaSegmentIndexes.includes(targetSegment));
          assert.ok(plan.mediaSegmentIndexes.length < 64, "the physical range must stay O(viewport)");
          assert.ok(Number.isFinite(plan.logicalMediaScrollTop));
          assert.ok(Number.isFinite(plan.mediaRenderOffset));
          const renderedTop = plan.mediaRenderOffset + placement.top;
          assert.ok(renderedTop + placement.height > physicalScrollTop);
          assert.ok(renderedTop < physicalScrollTop + viewport.height);
        }
      }
    }
  });

  it("recomputes a deep range when content width changes without changing columns", () => {
    const buildPlan = virtualizationPlanBuilder();
    for (const layoutMode of ["adaptive", "waterfall"] as const) {
      const geometry960 = buildWindowedMediaGeometry({
        count: 1_000_000,
        gap: 8,
        labelHeight: 36,
        layoutMode,
        tileMinWidth: 180,
        viewportWidth: 960
      });
      const geometry1000 = buildWindowedMediaGeometry({
        count: 1_000_000,
        gap: 8,
        labelHeight: 36,
        layoutMode,
        tileMinWidth: 180,
        viewportWidth: 1000
      });
      assert.equal(geometry960.columnCount, geometry1000.columnCount);
      assert.notEqual(geometry960.totalSize, geometry1000.totalSize);

      const deepStart = Math.floor(geometry1000.totalSize * 0.9);
      const viewportHeight = 900;
      const plan = buildPlan({
        geometry: geometry1000,
        mediaOffset: 64,
        overscanSegments: 8,
        prefixVirtualRowCount: 2,
        scrollTop: windowedPhysicalScrollTopForLogicalMediaScroll({
          geometry: geometry1000,
          logicalMediaScrollTop: deepStart,
          mediaOffset: 64,
          viewportHeight
        }),
        viewportHeight
      });
      assert.equal(plan.spacerSize, Math.min(64 + geometry1000.totalSize, SAFE_BROWSER_SPACER_PX));
      assert.ok(plan.mediaSegmentIndexes.length > 0);

      const first = geometry1000.resolveSegment(plan.mediaSegmentIndexes[0]!);
      const last = geometry1000.resolveSegment(plan.mediaSegmentIndexes.at(-1)!);
      assert.ok(first && last);
      assert.ok(first.start <= deepStart, "overscan must begin no later than the visible deep viewport");
      assert.ok(
        last.start + last.size >= deepStart + 900,
        "overscan must continue through the visible deep viewport"
      );
      for (let index = 1; index < plan.mediaSegmentIndexes.length; index += 1) {
        assert.equal(
          plan.mediaSegmentIndexes[index],
          plan.mediaSegmentIndexes[index - 1]! + 1,
          "resized deep ranges must not contain blank segment gaps"
        );
      }
    }
  });

  it("routes the production MediaGrid windowed branch around TanStack media measurements", async () => {
    const source = await readFile(
      new URL("../../src/features/media-grid/MediaGrid.tsx", import.meta.url),
      "utf8"
    );
    assert.match(source, /buildWindowedMediaVirtualizationPlan/);
    assert.match(source, /count:\s*windowedMedia\s*\?\s*windowedVirtualization\.virtualizerCount/);
    assert.match(source, /windowedMedia\s*\?\s*windowedVirtualization\.mediaSegmentIndexes/);
    assert.match(source, /windowedMedia\s*\?\s*windowedVirtualization\.spacerSize/);
    assert.match(source, /top:\s*windowedVirtualization\.mediaRenderOffset\s*\+\s*placement\.top/);
    assert.match(source, /windowedPhysicalScrollTopForLogicalMediaScroll/);
  });

  it("applies sparse real aspect ratios in windowed adaptive and waterfall modes without overlap or stretching", () => {
    const aspectRatios = new Map<number, number>([
      [0, 16 / 9],
      [1, 9 / 16],
      [2, 3],
      [3, 0.5],
      [4, 2.2],
      [5, 0.75],
      [25_000, 2.5],
      [25_001, 0.4],
      [25_002, 1.8],
      [25_003, 0.6],
      [25_004, 1.25],
      [25_005, 0.8]
    ]);

    for (const layoutMode of ["adaptive", "waterfall"] as const) {
      const geometry = buildWindowedMediaGeometry({
        aspectRatios,
        count: 25_006,
        gap: 8,
        labelHeight: 36,
        layoutMode,
        tileMinWidth: 180,
        viewportWidth: 960
      });

      for (const [slotIndex, expectedRatio] of aspectRatios) {
        const placement = geometry.resolvePlacement(slotIndex);
        assert.ok(placement, `missing placement for ${layoutMode} slot ${slotIndex}`);
        const actualRatio = placement.width / placement.thumbHeight;
        assert.ok(
          Math.abs(actualRatio - expectedRatio) / expectedRatio < 0.06,
          `${layoutMode} slot ${slotIndex}: expected ratio ~${expectedRatio.toFixed(3)}, got ${actualRatio.toFixed(3)}`
        );
      }

      if (layoutMode === "adaptive") {
        // Adjacent rows must meet with zero gaps or overlaps.
        for (let row = 0; row < 4; row += 1) {
          const current = geometry.resolveSegment(row);
          const next = geometry.resolveSegment(row + 1);
          assert.ok(current && next);
          assert.equal(
            current.start + current.size,
            next.start,
            `adaptive row ${row} and ${row + 1} must be contiguous`
          );
        }
        // Partial final row must not stretch its tiles to fill the viewport.
        const finalSegment = geometry.resolveSegment(geometry.segmentCount - 1);
        assert.ok(finalSegment);
        if (finalSegment.itemIndexes.length < geometry.columnCount) {
          const lastPlacement = geometry.resolvePlacement(finalSegment.itemIndexes.at(-1)!);
          assert.ok(lastPlacement);
          assert.ok(
            lastPlacement.left + lastPlacement.width < 960,
            "partial final row in windowed adaptive mode must not stretch to viewport width"
          );
        }
      } else {
        // Adjacent items in each waterfall column must stack contiguously.
        const columns = geometry.columnCount;
        for (let col = 0; col < columns; col += 1) {
          const first = geometry.resolvePlacement(col);
          const second = geometry.resolvePlacement(col + columns);
          assert.ok(first && second);
          assert.equal(
            first.top + first.height,
            second.top,
            `waterfall column ${col} tiles must stack without overlap or gap`
          );
        }
        // Deep loaded items remain discoverable via vertical range query.
        const deepTarget = geometry.resolvePlacement(25_001);
        assert.ok(deepTarget);
        const visible = geometry.itemIndexesInRange(deepTarget.top, deepTarget.top + 800);
        assert.ok(visible.includes(25_001));
      }
    }
  });

  it("keeps 1M-item windowed geometry fast when populated with a 4,096-item real ratio map", () => {
    const aspectRatios = new Map<number, number>();
    for (let index = 0; index < 4_096; index += 1) {
      const slot = 500_000 + index;
      aspectRatios.set(slot, index % 3 === 0 ? 1.85 : index % 3 === 1 ? 0.56 : 1.33);
    }

    for (const layoutMode of ["adaptive", "waterfall"] as const) {
      const startedAt = performance.now();
      const geometry = buildWindowedMediaGeometry({
        aspectRatios,
        count: 1_000_000,
        gap: 8,
        labelHeight: 36,
        layoutMode,
        tileMinWidth: 180,
        viewportWidth: 1000
      });
      const durationMs = performance.now() - startedAt;
      assert.ok(durationMs < 50, `${layoutMode} 1M+4096 ratios took ${durationMs.toFixed(2)}ms`);

      const target = geometry.resolvePlacement(502_001);
      assert.ok(target);
      const expected = aspectRatios.get(502_001)!;
      assert.ok(Math.abs(target.width / target.thumbHeight - expected) / expected < 0.06);
      const visible = geometry.itemIndexesInRange(target.top, target.top + 900);
      assert.ok(visible.includes(502_001));
      assert.ok(visible.length < 250);
    }
  });
});

describe("layoutGeometry accuracy and aspect ratio resolution", () => {
  it("prevents trailing-tile crushing in adaptive mode when a row contains wide media", () => {
    const ratios = [3.0, 2.8, 2.6, 0.75, 1.5, 2.4, 2.9, 1.33];
    const geometry = buildLayoutGeometry({
      gap: 8,
      items: [],
      labelHeight: 36,
      layoutMode: "adaptive",
      tileMinWidth: 180,
      viewportWidth: 960,
      totalCount: ratios.length,
      getItemAspectRatio: (index) => ratios[index] ?? 1
    });

    assert.equal(geometry.placements.length, ratios.length);
    for (let index = 0; index < ratios.length; index += 1) {
      const placement = geometry.placements[index]!;
      const expected = ratios[index]!;
      const actual = placement.width / placement.thumbHeight;
      assert.ok(
        Math.abs(actual - expected) / expected < 0.05,
        `adaptive item ${index}: expected ratio ~${expected.toFixed(3)}, got ${actual.toFixed(3)}`
      );
    }
    assert.ok(geometry.placementSegmentIndexes, "adaptive layout should expose Int32Array segment lookup");
    geometry.segments.forEach((segment, segmentIndex) => {
      for (const itemIndex of segment.itemIndexes) {
        assert.equal(geometry.placementSegmentIndexes![itemIndex], segmentIndex);
      }
    });
  });

  it("exposes accurate placementSegmentIndexes for waterfall layouts", () => {
    const geometry = buildLayoutGeometry({
      gap: 8,
      items: [],
      labelHeight: 36,
      layoutMode: "waterfall",
      tileMinWidth: 180,
      viewportWidth: 960,
      totalCount: 64,
      getItemAspectRatio: (index) => (index % 2 === 0 ? 1.75 : 0.65)
    });

    assert.ok(geometry.placementSegmentIndexes, "waterfall layout should expose Int32Array segment lookup");
    assert.equal(geometry.placementSegmentIndexes!.length, 64);
    for (let itemIndex = 0; itemIndex < 64; itemIndex += 1) {
      const segmentIndex = geometry.placementSegmentIndexes![itemIndex]!;
      assert.ok(
        geometry.segments[segmentIndex]?.itemIndexes.includes(itemIndex),
        `segment ${segmentIndex} must include waterfall placement ${itemIndex}`
      );
    }
  });

  it("resolves real aspect ratios from DB dimensions, thumbnail sources, custom covers, and measured overrides", () => {
    const baseItem = {
      id: 1,
      width: 1920,
      height: 1080,
      customThumbnailVersion: null
    } as Parameters<typeof resolveMediaAspectRatio>[0];

    // DB metadata when no override exists.
    assert.ok(
      Math.abs((resolveMediaAspectRatio(baseItem, undefined, "adaptive") ?? 0) - 16 / 9) < 0.001
    );

    // Authoritative measured dimensions override stale/mismatched metadata (> 5% delta).
    const rotated = resolveMediaAspectRatio(baseItem, undefined, "adaptive", {
      width: 1080,
      height: 1920,
      authoritative: true
    });
    assert.ok(Math.abs((rotated ?? 0) - 9 / 16) < 0.001);

    // Non-authoritative placeholder does not override DB metadata, but fills missing DB dimensions.
    const itemNoDims = { ...baseItem, width: null, height: null };
    const fromPlaceholder = resolveMediaAspectRatio(itemNoDims, undefined, "waterfall", {
      width: 16,
      height: 32,
      authoritative: false
    });
    assert.ok(Math.abs((fromPlaceholder ?? 0) - 0.5) < 0.001);

    // Custom cover prefers cover thumbnail / measured dimensions over original file metadata.
    const customCoverItem = { ...baseItem, customThumbnailVersion: "cover-v1" };
    const customCoverThumb = {
      state: "ready",
      width: 200,
      height: 320,
      sourceWidth: null,
      sourceHeight: null
    } as unknown as Parameters<typeof resolveMediaAspectRatio>[1];
    const coverRatio = resolveMediaAspectRatio(customCoverItem, customCoverThumb, "adaptive");
    assert.ok(Math.abs((coverRatio ?? 0) - 200 / 320) < 0.001);

    // Missing DB dims falls back to thumbnail.sourceWidth/sourceHeight.
    const sourceThumb = {
      state: "ready",
      width: 320,
      height: 320,
      sourceWidth: 1600,
      sourceHeight: 900
    } as unknown as Parameters<typeof resolveMediaAspectRatio>[1];
    const fromSource = resolveMediaAspectRatio(itemNoDims, sourceThumb, "adaptive");
    assert.ok(Math.abs((fromSource ?? 0) - 16 / 9) < 0.001);
  });

  it("supports portrait cover and landscape showcase folder layouts plus descender-safe grid spacing", () => {
    assert.equal(isFolderLayoutMode("cover"), true);
    assert.equal(isFolderLayoutMode("landscape"), true);
    assert.equal(isFolderLayoutMode("grid"), false);

    const coverHeight = resolveFolderCoverHeight(180, "cover");
    const landscapeHeight = resolveFolderCoverHeight(180, "landscape");
    assert.equal(coverHeight, 240);
    assert.equal(landscapeHeight, 135);
    assert.ok(coverHeight > landscapeHeight);

    const labelHeight = computeGridLabelBlockHeight(DEFAULT_LIBRARY_GRID_PREFERENCES);
    assert.equal(
      labelHeight,
      DEFAULT_LIBRARY_GRID_PREFERENCES.labelGap +
        DEFAULT_LIBRARY_GRID_PREFERENCES.labelLineHeight * 2 +
        GRID_LABEL_DESCENDER_BUFFER_PX
    );

    assert.equal(
      resolveGridRowGap(DEFAULT_LIBRARY_GRID_PREFERENCES.tileGap),
      DEFAULT_LIBRARY_GRID_PREFERENCES.tileGap + GRID_ROW_GAP_EXTRA_PX
    );

    const clamped = normalizeLibraryGridPreferences({
      tileGap: 2,
      labelGap: 0,
      labelLineHeight: 12,
      folderEdgeShadowAlpha: 99
    });
    assert.deepEqual(clamped, {
      tileGap: 6,
      labelGap: 3,
      labelLineHeight: 16,
      folderEdgeShadowAlpha: 75
    });

    const coverLayout = buildFolderCoverLayout({
      count: 4,
      folderLayoutMode: "cover",
      gap: DEFAULT_LIBRARY_GRID_PREFERENCES.tileGap,
      labelHeight,
      tileMinWidth: 160,
      viewportWidth: 800
    });
    const landscapeLayout = buildFolderCoverLayout({
      count: 4,
      folderLayoutMode: "landscape",
      gap: DEFAULT_LIBRARY_GRID_PREFERENCES.tileGap,
      labelHeight,
      tileMinWidth: 160,
      viewportWidth: 800
    });
    assert.ok(coverLayout.placements[0]!.coverHeight > coverLayout.placements[0]!.width);
    assert.ok(landscapeLayout.placements[0]!.coverHeight < landscapeLayout.placements[0]!.width);
    assert.ok(coverLayout.totalSize > landscapeLayout.totalSize);
  });

  it("gates non-linear grid reflow transitions on data-layout-animate and shared motion tokens", async () => {
    const [mediaGridSource, stylesSource] = await Promise.all([
      readFile(new URL("../../src/features/media-grid/MediaGrid.tsx", import.meta.url), "utf8"),
      readFile(new URL("../../src/styles.css", import.meta.url), "utf8")
    ]);
    assert.match(mediaGridSource, /data-layout-animate=\{layoutAnimate \? "true" : "false"\}/);
    assert.match(mediaGridSource, /folderSection\.getFolderKey/);
    assert.match(stylesSource, /--motion-ease-out:\s*cubic-bezier\(0\.22, 1, 0\.36, 1\);/);
    assert.match(stylesSource, /--motion-ease-spring:\s*cubic-bezier\(0\.32, 0\.72, 0, 1\);/);
    assert.match(
      stylesSource,
      /\.virtual-grid\[data-layout-animate="true"\](?::not\(\[data-scrolling="true"\]\))?(?::not\(\[data-zooming="true"\]\))? \.media-gridcell[\s\S]*?var\(--motion-ease-out\)/
    );
    assert.match(
      stylesSource,
      /\.virtual-grid\[data-layout-animate="true"\](?::not\(\[data-scrolling="true"\]\))?(?::not\(\[data-zooming="true"\]\))? \.media-tile-thumb-shell[\s\S]*?var\(--motion-ease-out\)/
    );
  });

  it("keeps portrait and landscape folder covers at uniform ratios with matched section height and clean unstacked spacing", async () => {
    const portraitStacked = buildFolderWindowGeometry({
      count: 15,
      folderCoverStacked: true,
      folderLayoutMode: "cover",
      gap: 10,
      labelHeight: 0,
      tileMinWidth: 160,
      viewportWidth: 1020
    });
    const landscapeStacked = buildFolderWindowGeometry({
      count: 15,
      folderCoverStacked: true,
      folderLayoutMode: "landscape",
      gap: 10,
      labelHeight: 0,
      tileMinWidth: 160,
      viewportWidth: 1020
    });

    assert.ok(
      Math.abs(portraitStacked.tileWidth / portraitStacked.coverHeight - 3 / 4) < 0.02,
      "portrait covers must maintain a uniform 3:4 aspect ratio"
    );
    assert.ok(
      Math.abs(landscapeStacked.tileWidth / landscapeStacked.coverHeight - 4 / 3) < 0.02,
      "landscape covers must maintain a uniform 4:3 aspect ratio"
    );
    assert.ok(
      Math.abs(landscapeStacked.totalSize - portraitStacked.totalSize) / portraitStacked.totalSize < 0.1,
      `landscape section height (${landscapeStacked.totalSize}) should closely track portrait section height (${portraitStacked.totalSize})`
    );
    assert.ok(
      portraitStacked.lastRowHeight > portraitStacked.frameHeight,
      "stacked mode must reserve bottom clearance so the last row does not invade the content section"
    );

    const portraitUnstacked = buildFolderWindowGeometry({
      count: 18,
      folderCoverStacked: false,
      folderLayoutMode: "cover",
      gap: 10,
      labelHeight: 0,
      tileMinWidth: 160,
      viewportWidth: 1020
    });
    const landscapeUnstacked = buildFolderWindowGeometry({
      count: 18,
      folderCoverStacked: false,
      folderLayoutMode: "landscape",
      gap: 10,
      labelHeight: 0,
      tileMinWidth: 160,
      viewportWidth: 1020
    });
    assert.equal(portraitUnstacked.maxStaggerPx, 0);
    assert.equal(portraitUnstacked.overlapPx, 0);
    assert.equal(portraitUnstacked.rowGap, resolveGridRowGap(10));
    assert.equal(portraitUnstacked.rowStep, portraitUnstacked.frameHeight + resolveGridRowGap(10));
    assert.equal(resolveFolderRowHorizontalOffset(1, portraitUnstacked), 0);
    assert.equal(landscapeUnstacked.maxStaggerPx, 0);
    assert.equal(resolveFolderRowHorizontalOffset(1, landscapeUnstacked), 0);
    assert.ok(
      Math.abs(landscapeUnstacked.totalSize - portraitUnstacked.totalSize) /
        portraitUnstacked.totalSize <
        0.1,
      `unstacked landscape section height (${landscapeUnstacked.totalSize}) should closely track portrait section height (${portraitUnstacked.totalSize})`
    );

    const firstRowItem = resolveFolderWindowPlacement(0, portraitUnstacked, 10);
    const secondRowItem = resolveFolderWindowPlacement(
      portraitUnstacked.columnCount,
      portraitUnstacked,
      10
    );
    assert.equal(firstRowItem.left, secondRowItem.left);
    assert.equal(secondRowItem.top - (firstRowItem.top + firstRowItem.height), resolveGridRowGap(10));

    const stylesSource = await readFile(new URL("../../src/styles.css", import.meta.url), "utf8");
    assert.doesNotMatch(
      stylesSource,
      /\.preview-stage,\s*\.subfolder-card-cover-image-frame\s*\{\s*position:\s*relative;/,
      "late position: relative override must not break absolute magazine cover image frames"
    );
  });

  it("moves strictly along the requested axis in findDirectionalNeighborIndex for adaptive and waterfall layouts", () => {
    // Adaptive rows with different tile widths so row 2 item 0 has a tiny deltaX from row 1 item 0.
    const adaptive = [
      { index: 0, left: 0, top: 0, width: 180, frameHeight: 200, thumbHeight: 164 },
      { index: 1, left: 192, top: 0, width: 200, frameHeight: 200, thumbHeight: 164 },
      { index: 2, left: 404, top: 0, width: 180, frameHeight: 200, thumbHeight: 164 },
      { index: 3, left: 0, top: 212, width: 210, frameHeight: 200, thumbHeight: 164 },
      { index: 4, left: 222, top: 212, width: 362, frameHeight: 200, thumbHeight: 164 }
    ];
    assert.equal(findDirectionalNeighborIndex(adaptive, 0, "right"), 1);
    assert.equal(findDirectionalNeighborIndex(adaptive, 1, "right"), 2);
    assert.equal(findDirectionalNeighborIndex(adaptive, 1, "left"), 0);
    assert.equal(findDirectionalNeighborIndex(adaptive, 3, "left"), 3);
    assert.equal(findDirectionalNeighborIndex(adaptive, 0, "down"), 3);
    assert.equal(findDirectionalNeighborIndex(adaptive, 3, "up"), 0);

    // Waterfall columns where column 2 has a slightly offset tile beside column 1 item 0.
    const waterfall = [
      { index: 0, left: 0, top: 0, width: 200, frameHeight: 240, thumbHeight: 204 },
      { index: 1, left: 212, top: 20, width: 200, frameHeight: 160, thumbHeight: 124 },
      { index: 2, left: 0, top: 252, width: 200, frameHeight: 180, thumbHeight: 144 },
      { index: 3, left: 212, top: 192, width: 200, frameHeight: 220, thumbHeight: 184 }
    ];
    assert.equal(findDirectionalNeighborIndex(waterfall, 0, "down"), 2);
    assert.equal(findDirectionalNeighborIndex(waterfall, 2, "up"), 0);
    assert.equal(findDirectionalNeighborIndex(waterfall, 0, "right"), 1);
    assert.equal(findDirectionalNeighborIndex(waterfall, 1, "left"), 0);
  });
});
