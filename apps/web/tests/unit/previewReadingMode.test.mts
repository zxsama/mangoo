import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, it } from "node:test";
import type { MediaRecord } from "@mangoo/core-client";

register("./resolve-source-imports.mjs", import.meta.url);

const {
  MAX_MANGA_DOM_SCROLL_HEIGHT,
  captureMangaScrollAnchor,
  computeDoublePageSpreadLayout,
  computeMangaStripLayout,
  estimateMangaPageHeight,
  findMangaIndexAtOffset,
  mangaDomToVirtualScrollTop,
  mangaPageDomTop,
  mangaVirtualToDomScrollTop,
  resolveDoublePageSpread,
  resolveMangaScrollMetrics,
  resolveMangaZoomScrollLeft,
  resolveVirtualScrollTopForAnchor,
  resolveVisibleMangaRange,
  stepDoublePageIndex
} = await import("../../src/features/preview/previewReadingMode.ts");

const {
  PREVIEW_EXIT_LANDING_FADE_MS,
  PREVIEW_EXIT_SHRINK_DELAY_MS,
  PREVIEW_EXIT_SHRINK_DURATION_MS,
  PREVIEW_EXIT_SHRINK_EASING,
  computeExitShrinkTransform,
  computeVisibleSourceCrop,
  intersectExitRects
} = await import("../../src/features/preview/previewExitAnimation.ts");

function makeImage(id: number, width: number, height: number): MediaRecord {
  return {
    id,
    rootId: 1,
    folderId: 1,
    name: `${String(id).padStart(3, "0")}.jpg`,
    ext: "jpg",
    size: 1024,
    mtime: 100,
    kind: "image",
    width,
    height
  };
}

function makeVideo(id: number): MediaRecord {
  return {
    id,
    rootId: 1,
    folderId: 1,
    name: `${id}.mp4`,
    ext: "mp4",
    size: 4096,
    mtime: 100,
    kind: "video",
    width: 1920,
    height: 1080
  };
}

function makeAudio(id: number): MediaRecord {
  return {
    id,
    rootId: 1,
    folderId: 1,
    name: `${id}.mp3`,
    ext: "mp3",
    size: 2048,
    mtime: 100,
    kind: "audio",
    width: null,
    height: null
  };
}

describe("double-page spread pairing", () => {
  it("keeps cover solo and pairs subsequent portrait pages in RTL and LTR order", () => {
    const slots = new Map<number, MediaRecord>([
      [0, makeImage(1, 800, 1200)],
      [1, makeImage(2, 800, 1200)],
      [2, makeImage(3, 800, 1200)],
      [3, makeImage(4, 800, 1200)],
      [4, makeImage(5, 800, 1200)]
    ]);

    const cover = resolveDoublePageSpread({
      slots,
      totalCount: 5,
      selectedIndex: 0,
      coverSolo: true,
      direction: "rtl"
    });
    assert.deepEqual(cover.indices, [0]);
    assert.deepEqual(cover.visualOrderIndices, [0]);

    const spreadRtl = resolveDoublePageSpread({
      slots,
      totalCount: 5,
      selectedIndex: 1,
      coverSolo: true,
      direction: "rtl"
    });
    assert.deepEqual(spreadRtl.indices, [1, 2]);
    assert.deepEqual(spreadRtl.visualOrderIndices, [2, 1]);

    const spreadFromSecondPage = resolveDoublePageSpread({
      slots,
      totalCount: 5,
      selectedIndex: 2,
      coverSolo: true,
      direction: "ltr"
    });
    assert.deepEqual(spreadFromSecondPage.indices, [1, 2]);
    assert.deepEqual(spreadFromSecondPage.visualOrderIndices, [1, 2]);
  });

  it("pairs mixed visual media (video + image, video + video, mismatched image aspects) while keeping non-visual files solo", () => {
    const slots = new Map<number, MediaRecord>([
      [0, makeImage(1, 800, 1200)],
      [1, makeImage(2, 2400, 1400)], // landscape image
      [2, makeImage(3, 800, 1200)], // portrait image -> paired with landscape
      [3, makeVideo(4)], // video
      [4, makeImage(5, 800, 1200)], // image -> paired with video
      [5, makeVideo(6)], // video
      [6, makeVideo(7)], // video -> paired with video
      [7, makeAudio(8)] // non-visual stays solo
    ]);

    const mixedImages = resolveDoublePageSpread({
      slots,
      totalCount: 8,
      selectedIndex: 1,
      coverSolo: true,
      direction: "ltr"
    });
    assert.deepEqual(mixedImages.indices, [1, 2]);
    assert.deepEqual(mixedImages.visualOrderIndices, [1, 2]);

    const videoAndImage = resolveDoublePageSpread({
      slots,
      totalCount: 8,
      selectedIndex: 3,
      coverSolo: true,
      direction: "rtl"
    });
    assert.deepEqual(videoAndImage.indices, [3, 4]);
    assert.deepEqual(videoAndImage.visualOrderIndices, [4, 3]);

    const twoVideos = resolveDoublePageSpread({
      slots,
      totalCount: 8,
      selectedIndex: 6,
      coverSolo: true,
      direction: "ltr"
    });
    assert.deepEqual(twoVideos.indices, [5, 6]);

    const audio = resolveDoublePageSpread({
      slots,
      totalCount: 8,
      selectedIndex: 7,
      coverSolo: true,
      direction: "rtl"
    });
    assert.deepEqual(audio.indices, [7]);
  });

  it("computes equal-height spreads for matching aspects and balanced water-filled boxes for mismatched aspects", () => {
    // Two equal portrait manga pages -> flush equal height.
    const mangaSpread = computeDoublePageSpreadLayout({
      pages: [
        { naturalWidth: 800, naturalHeight: 1200 },
        { naturalWidth: 800, naturalHeight: 1200 }
      ],
      stageWidth: 1200,
      stageHeight: 800,
      gapPx: 8
    });
    assert.equal(mangaSpread.equalHeight, true);
    assert.ok(Math.abs(mangaSpread.pages[0].fitHeight - 800) < 0.5);
    assert.ok(Math.abs(mangaSpread.pages[1].fitHeight - 800) < 0.5);
    assert.ok(mangaSpread.spreadWidth <= 1200.5);

    // Two 16:9 videos -> equal height filling stage width symmetrically.
    const dualVideo = computeDoublePageSpreadLayout({
      pages: [
        { naturalWidth: 1920, naturalHeight: 1080 },
        { naturalWidth: 1920, naturalHeight: 1080 }
      ],
      stageWidth: 1200,
      stageHeight: 800,
      gapPx: 8
    });
    assert.equal(dualVideo.equalHeight, true);
    assert.ok(Math.abs(dualVideo.pages[0].fitWidth - dualVideo.pages[1].fitWidth) < 0.5);
    assert.ok(Math.abs(dualVideo.pages[0].fitHeight - dualVideo.pages[1].fitHeight) < 0.5);
    assert.ok(Math.abs(dualVideo.spreadWidth - 1200) < 0.5);

    // Portrait image + 16:9 video -> balanced visual weight instead of shrinking portrait to video height.
    const portraitAndVideo = computeDoublePageSpreadLayout({
      pages: [
        { naturalWidth: 800, naturalHeight: 1200 },
        { naturalWidth: 1920, naturalHeight: 1080 }
      ],
      stageWidth: 1200,
      stageHeight: 800,
      gapPx: 8
    });
    assert.equal(portraitAndVideo.equalHeight, false);
    assert.ok(portraitAndVideo.pages[0].fitHeight > 650);
    assert.ok(portraitAndVideo.pages[1].fitWidth > 700);
    assert.ok(portraitAndVideo.spreadWidth <= 1200.5);
    assert.ok(portraitAndVideo.spreadHeight <= 800.5);

    // Tall webtoon + landscape image -> Pass 2 reclaims unused width from height-limited tall page.
    const tallAndWide = computeDoublePageSpreadLayout({
      pages: [
        { naturalWidth: 800, naturalHeight: 2400 },
        { naturalWidth: 1600, naturalHeight: 900 }
      ],
      stageWidth: 1200,
      stageHeight: 800,
      gapPx: 8
    });
    assert.equal(tallAndWide.equalHeight, false);
    assert.ok(Math.abs(tallAndWide.pages[0].fitHeight - 800) < 0.5);
    assert.ok(tallAndWide.pages[1].fitWidth > 900);
    assert.ok(tallAndWide.spreadWidth <= 1200.5);
  });

  it("steps cleanly between spreads forward and backward", () => {
    const slots = new Map<number, MediaRecord>([
      [0, makeImage(1, 800, 1200)],
      [1, makeImage(2, 800, 1200)],
      [2, makeImage(3, 800, 1200)],
      [3, makeImage(4, 800, 1200)],
      [4, makeImage(5, 800, 1200)]
    ]);

    assert.equal(
      stepDoublePageIndex({
        slots,
        totalCount: 5,
        selectedIndex: 0,
        direction: "next",
        coverSolo: true,
        readingDirection: "rtl"
      }),
      1
    );
    assert.equal(
      stepDoublePageIndex({
        slots,
        totalCount: 5,
        selectedIndex: 1,
        direction: "next",
        coverSolo: true,
        readingDirection: "rtl"
      }),
      3
    );
    assert.equal(
      stepDoublePageIndex({
        slots,
        totalCount: 5,
        selectedIndex: 3,
        direction: "previous",
        coverSolo: true,
        readingDirection: "rtl"
      }),
      1
    );
    assert.equal(
      stepDoublePageIndex({
        slots,
        totalCount: 5,
        selectedIndex: 1,
        direction: "previous",
        coverSolo: true,
        readingDirection: "rtl"
      }),
      0
    );
    assert.equal(
      stepDoublePageIndex({
        slots,
        totalCount: 5,
        selectedIndex: 0,
        direction: "previous",
        coverSolo: true,
        readingDirection: "rtl"
      }),
      null
    );
    assert.equal(
      stepDoublePageIndex({
        slots,
        totalCount: 5,
        selectedIndex: 3,
        direction: "next",
        coverSolo: true,
        readingDirection: "rtl"
      }),
      null
    );
  });
});

describe("manga scroll virtual strip layout", () => {
  it("computes prefix offsets and resolves visible range and active page", () => {
    const slots = new Map<number, MediaRecord>();
    for (let i = 0; i < 20; i += 1) {
      slots.set(i, makeImage(i + 1, 800, 1200)); // 1.5 aspect -> 1200px tall at 800px width
    }
    const layout = computeMangaStripLayout({
      totalCount: 20,
      columnWidth: 800,
      slots,
      gapPx: 8
    });

    assert.equal(layout.heights[0], 1200);
    assert.equal(layout.offsets[0], 0);
    assert.equal(layout.offsets[1], 1208);
    assert.equal(findMangaIndexAtOffset(layout, 0), 0);
    assert.equal(findMangaIndexAtOffset(layout, 1210), 1);

    const range = resolveVisibleMangaRange({
      layout,
      scrollTop: 3624, // start of page 3
      viewportHeight: 900,
      overscanBefore: 1,
      overscanAfter: 2
    });
    assert.equal(range.activeIndex, 3);
    assert.equal(range.start, 2);
    assert.equal(range.end, 5);
  });

  it("estimates aspect-matched heights for inline videos in manga mode", () => {
    const video = makeVideo(10); // 1920x1080 -> 0.5625
    assert.equal(estimateMangaPageHeight(video, 800), 450);
    const unknownVideo = { ...video, width: null, height: null };
    assert.equal(estimateMangaPageHeight(unknownVideo, 800), 450);
  });

  it("compresses giant strip heights safely below Chromium layout caps while keeping visible pages aligned", () => {
    const totalHeight = 92_700_000;
    const viewportHeight = 800;
    const metrics = resolveMangaScrollMetrics({ totalHeight, viewportHeight });
    assert.equal(metrics.compressed, true);
    assert.equal(metrics.domHeight, MAX_MANGA_DOM_SCROLL_HEIGHT);

    // Mid-strip scrollbar drag round-trips cleanly and places page right inside viewport.
    const halfDom = metrics.domMaxScroll / 2;
    const halfVirtual = mangaDomToVirtualScrollTop(halfDom, metrics);
    assert.ok(Math.abs(halfVirtual - metrics.virtualMaxScroll / 2) < 1);
    assert.ok(Math.abs(mangaVirtualToDomScrollTop(halfVirtual, metrics) - halfDom) < 1);

    const visiblePageDomTop = mangaPageDomTop({
      virtualOffset: halfVirtual + 120,
      virtualScrollTop: halfVirtual,
      domScrollTop: halfDom,
      compressed: metrics.compressed
    });
    assert.equal(visiblePageDomTop, halfDom + 120);
    assert.ok(visiblePageDomTop <= MAX_MANGA_DOM_SCROLL_HEIGHT);

    // Uncompressed strips pass through 1:1.
    const small = resolveMangaScrollMetrics({ totalHeight: 24_000, viewportHeight: 800 });
    assert.equal(small.compressed, false);
    assert.equal(mangaDomToVirtualScrollTop(3200, small), 3200);
    assert.equal(
      mangaPageDomTop({ virtualOffset: 3500, virtualScrollTop: 3200, domScrollTop: 3200, compressed: false }),
      3500
    );
  });

  it("keeps the exact clicked page and relative offset anchored across zoom changes even at high indices", () => {
    const slots = new Map<number, MediaRecord>();
    const totalCount = 5000;
    const targetIndex = 2400;
    slots.set(targetIndex, makeImage(targetIndex + 1, 1600, 2400));

    const fitLayout = computeMangaStripLayout({
      totalCount,
      columnWidth: 900,
      slots,
      gapPx: 8
    });
    const zoomLayout = computeMangaStripLayout({
      totalCount,
      columnWidth: 1600,
      slots,
      gapPx: 8
    });

    const viewportHeight = 800;
    const clickedViewportY = 310;
    const fitVirtualTop = fitLayout.offsets[targetIndex] + 400 - clickedViewportY;
    const anchor = captureMangaScrollAnchor({
      layout: fitLayout,
      virtualScrollTop: fitVirtualTop,
      viewportY: clickedViewportY,
      preferredIndex: targetIndex
    });
    assert.ok(anchor);
    assert.equal(anchor.index, targetIndex);

    const zoomMetrics = resolveMangaScrollMetrics({
      totalHeight: zoomLayout.totalHeight,
      viewportHeight
    });
    const nextVirtualTop = resolveVirtualScrollTopForAnchor({
      layout: zoomLayout,
      anchor,
      virtualMaxScroll: zoomMetrics.virtualMaxScroll
    });

    // The exact same fractional point of page 2400 must still land at clickedViewportY.
    const pointInZoom = zoomLayout.offsets[targetIndex] + anchor.fractionInPage * zoomLayout.heights[targetIndex];
    assert.ok(Math.abs(pointInZoom - nextVirtualTop - clickedViewportY) < 1);
    assert.equal(findMangaIndexAtOffset(zoomLayout, nextVirtualTop + clickedViewportY), targetIndex);

    // Horizontal zoom anchoring keeps the pointer's column fraction centered under the cursor.
    const nextScrollLeft = resolveMangaZoomScrollLeft({
      previousColumnWidth: 900,
      nextColumnWidth: 1600,
      viewportWidth: 1000,
      previousScrollLeft: 0,
      pointerViewportX: 500
    });
    assert.ok(Math.abs(nextScrollLeft - 312) <= 2);
  });
});

describe("preview exit shrink animation geometry", () => {
  it("intersects visible bounds and computes FLIP shrink transform and source crop", () => {
    const visible = intersectExitRects(
      { left: -200, top: -100, width: 1200, height: 1000 },
      { left: 0, top: 0, width: 800, height: 600 }
    );
    assert.deepEqual(visible, { left: 0, top: 0, width: 800, height: 600 });

    const transform = computeExitShrinkTransform(
      { left: 100, top: 50, width: 800, height: 600 },
      { left: 260, top: 200, width: 200, height: 150 }
    );
    assert.deepEqual(transform, {
      translateX: 160,
      translateY: 150,
      scaleX: 0.25,
      scaleY: 0.25
    });

    const crop = computeVisibleSourceCrop(
      { left: -200, top: -100, width: 1000, height: 1000 },
      { left: 0, top: 0, width: 500, height: 500 },
      2000,
      2000
    );
    assert.deepEqual(crop, { sx: 400, sy: 200, sw: 1000, sh: 1000 });

    assert.ok(PREVIEW_EXIT_SHRINK_DELAY_MS >= 12, "exit shrink should settle grid visibility cleanly before departing");
    assert.ok(PREVIEW_EXIT_SHRINK_DURATION_MS >= 300, "exit shrink duration should be slow enough to read clearly");
    assert.ok(PREVIEW_EXIT_LANDING_FADE_MS >= 60);
    assert.match(PREVIEW_EXIT_SHRINK_EASING, /^cubic-bezier\(/);
  });
});
