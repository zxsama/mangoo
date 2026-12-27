import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import {
  computeScrollAnchorCompensation,
  isGridScrolledDown,
  isStrictlyAboveViewport,
  pickViewportAnchorCandidate,
  resolveFolderToggleScrollTop
} from "../../src/features/media-grid/layoutAnchorStability.ts";
import {
  formatSubfolderCountSummary,
  formatSubfolderMagazineMeta,
  resolveMagazineTitleLengthTier
} from "../../src/features/library/subfolderCountSummary.ts";
import {
  buildFolderWindowGeometry,
  FOLDER_STACK_ROW_STAGGER_CYCLE,
  resolveFolderRowHorizontalOffset,
  resolveFolderWindowCellSlot,
  resolveFolderWindowPlacement,
  resolveFolderWindowRowItems
} from "../../src/features/media-grid/layoutGeometry.ts";
import { buildVisibleSubfolderEntries } from "../../src/features/library/subfolderHierarchy.ts";

describe("layout anchor stability for above-viewport reflows", () => {
  test("detects scrolled-down state and strictly-above-viewport placements", () => {
    assert.equal(isGridScrolledDown(0, 0), false);
    assert.equal(isGridScrolledDown(120, 100), false);
    assert.equal(isGridScrolledDown(140, 100), true);

    assert.equal(
      isStrictlyAboveViewport({ placementBottom: 900, logicalScrollTop: 1000, scrolledDown: true }),
      true
    );
    assert.equal(
      isStrictlyAboveViewport({ placementBottom: 1050, logicalScrollTop: 1000, scrolledDown: true }),
      false
    );
    assert.equal(
      isStrictlyAboveViewport({ placementBottom: 100, logicalScrollTop: 1000, scrolledDown: false }),
      false
    );
  });

  test("pickViewportAnchorCandidate prefers topmost fully-in-view tile over clipped upper tiles", () => {
    const candidates = [
      { index: 10, placement: { top: 820, frameHeight: 160 } },
      { index: 11, placement: { top: 940, frameHeight: 160 } },
      { index: 12, placement: { top: 1002, frameHeight: 180 } },
      { index: 13, placement: { top: 1018, frameHeight: 180 } }
    ];
    assert.deepEqual(pickViewportAnchorCandidate(candidates, 1000), { index: 12, top: 1002 });

    const onlyClipped = [
      { index: 4, placement: { top: 880, frameHeight: 200 } },
      { index: 5, placement: { top: 920, frameHeight: 200 } }
    ];
    assert.deepEqual(pickViewportAnchorCandidate(onlyClipped, 1000), { index: 4, top: 880 });
  });

  test("computeScrollAnchorCompensation tracks topDelta and signals coordinate rebase", () => {
    const shifted = computeScrollAnchorCompensation({
      anchorTopBefore: 5000,
      anchorTopAfter: 5140,
      logicalScrollTopBefore: 4980,
      totalMediaSize: 20000,
      viewportHeight: 800
    });
    assert.equal(shifted.topDelta, 140);
    assert.equal(shifted.targetLogicalScrollTop, 5120);
    assert.equal(shifted.needsCoordinateRebase, true);

    const steady = computeScrollAnchorCompensation({
      anchorTopBefore: 5000,
      anchorTopAfter: 5000.4,
      logicalScrollTopBefore: 4980,
      totalMediaSize: 20000,
      viewportHeight: 800
    });
    assert.equal(steady.needsCoordinateRebase, false);
  });

  test("resolveFolderToggleScrollTop keeps top at 0, shifts media section by delta, and pins toggled or topmost surviving folder", () => {
    const prevDocs = new Map<string, number>([
      ["10", 32],
      ["20", 260],
      ["30", 488],
      ["40", 716]
    ]);
    const nextDocsExpanded = new Map<string, number>([
      ["10", 32],
      ["20", 488],
      ["21", 488],
      ["30", 716],
      ["40", 944]
    ]);

    // At the top (scrollBefore <= 1): always stays at 0.
    assert.equal(
      resolveFolderToggleScrollTop({
        scrollBefore: 0,
        viewportHeight: 700,
        prevMediaOffset: 1000,
        mediaOffset: 1228,
        maxScrollTop: 4000,
        anchorFolderKey: 20,
        prevFolderDocTopByKey: prevDocs,
        nextFolderDocTopByKey: nextDocsExpanded,
        prevFolderHeight: 240
      }),
      0
    );
    assert.equal(
      resolveFolderToggleScrollTop({
        scrollBefore: 1,
        viewportHeight: 700,
        prevMediaOffset: 1000,
        mediaOffset: 1228,
        maxScrollTop: 4000,
        anchorFolderKey: 20,
        prevFolderDocTopByKey: prevDocs,
        nextFolderDocTopByKey: nextDocsExpanded,
        prevFolderHeight: 240
      }),
      0
    );

    // Scrolled into the media section: shift by mediaOffset - prevMediaOffset, clamped to [0, maxScrollTop].
    assert.equal(
      resolveFolderToggleScrollTop({
        scrollBefore: 1450,
        viewportHeight: 700,
        prevMediaOffset: 1000,
        mediaOffset: 1228,
        maxScrollTop: 4000,
        anchorFolderKey: 20,
        prevFolderDocTopByKey: prevDocs,
        nextFolderDocTopByKey: nextDocsExpanded,
        prevFolderHeight: 240
      }),
      1678
    );
    assert.equal(
      resolveFolderToggleScrollTop({
        scrollBefore: 1450,
        viewportHeight: 700,
        prevMediaOffset: 1000,
        mediaOffset: 1228,
        maxScrollTop: 1550,
        anchorFolderKey: 20,
        prevFolderDocTopByKey: prevDocs,
        nextFolderDocTopByKey: nextDocsExpanded,
        prevFolderHeight: 240
      }),
      1550
    );
    assert.equal(
      resolveFolderToggleScrollTop({
        scrollBefore: 1100,
        viewportHeight: 700,
        prevMediaOffset: 1000,
        mediaOffset: 100,
        maxScrollTop: 4000,
        anchorFolderKey: 20,
        prevFolderDocTopByKey: prevDocs,
        nextFolderDocTopByKey: new Map(),
        prevFolderHeight: 240
      }),
      200
    );

    // Scrolled within the folder cover region: pin the toggled anchorFolderKey at its exact viewport Y.
    // Folder 20 moved from docTop 260 -> 488 (+228), so scrollTop shifts 200 -> 428 (viewport Y stays 60).
    assert.equal(
      resolveFolderToggleScrollTop({
        scrollBefore: 200,
        viewportHeight: 700,
        prevMediaOffset: 1000,
        mediaOffset: 1228,
        maxScrollTop: 4000,
        anchorFolderKey: 20,
        prevFolderDocTopByKey: prevDocs,
        nextFolderDocTopByKey: nextDocsExpanded,
        prevFolderHeight: 240
      }),
      428
    );

    // Collapsing folder 20 back from 488 -> 260 (-228) restores scrollTop 428 -> 200.
    assert.equal(
      resolveFolderToggleScrollTop({
        scrollBefore: 428,
        viewportHeight: 700,
        prevMediaOffset: 1228,
        mediaOffset: 1000,
        maxScrollTop: 4000,
        anchorFolderKey: "20",
        prevFolderDocTopByKey: nextDocsExpanded,
        nextFolderDocTopByKey: prevDocs,
        prevFolderHeight: 240
      }),
      200
    );

    // Fallback when anchorFolderKey is absent or did not survive: pin topmost visible surviving folder.
    // At scrollBefore = 460, folder 20 (top=260, bottom=500) is partially clipped while folder 30 (top=488)
    // is the topmost fully-in-view surviving folder; folder 30 shifts 488 -> 716 (+228), so 460 -> 688.
    assert.equal(
      resolveFolderToggleScrollTop({
        scrollBefore: 460,
        viewportHeight: 700,
        prevMediaOffset: 1000,
        mediaOffset: 1228,
        maxScrollTop: 4000,
        anchorFolderKey: null,
        prevFolderDocTopByKey: prevDocs,
        nextFolderDocTopByKey: nextDocsExpanded,
        prevFolderHeight: 240
      }),
      688
    );

    // Clamps to [0, maxScrollTop] when collapsing near bottom or top.
    assert.equal(
      resolveFolderToggleScrollTop({
        scrollBefore: 120,
        viewportHeight: 700,
        prevMediaOffset: 1228,
        mediaOffset: 1000,
        maxScrollTop: 4000,
        anchorFolderKey: 20,
        prevFolderDocTopByKey: nextDocsExpanded,
        nextFolderDocTopByKey: prevDocs,
        prevFolderHeight: 240
      }),
      0
    );
  });
});

describe("subfolder count summary and magazine title tiers", () => {
  test("formats file and subfolder counts cleanly and reports loading when pending", () => {
    assert.deepEqual(
      formatSubfolderCountSummary({ fileCount: 7, subfolderCount: 0, pending: false }),
      { loading: false, text: "7 个文件" }
    );
    assert.deepEqual(
      formatSubfolderCountSummary({ fileCount: 77, subfolderCount: 1, pending: false }),
      { loading: false, text: "77 个文件、1 子文件夹" }
    );
    assert.deepEqual(
      formatSubfolderCountSummary({ fileCount: 0, subfolderCount: 3, pending: false }),
      { loading: false, text: "3 子文件夹" }
    );
    assert.deepEqual(
      formatSubfolderCountSummary({ fileCount: 0, subfolderCount: 0, pending: false }),
      { loading: false, text: "0 个文件" }
    );
    assert.deepEqual(
      formatSubfolderCountSummary({
        fileCount: 12,
        subfolderCount: 200,
        hasMoreSubfolders: true,
        pending: false
      }),
      { loading: false, text: "12 个文件、200+ 子文件夹" }
    );
    assert.deepEqual(
      formatSubfolderCountSummary({ fileCount: 77, subfolderCount: null, pending: false }),
      { loading: true, text: "" }
    );
    assert.deepEqual(
      formatSubfolderCountSummary({ fileCount: 0, subfolderCount: 0, pending: true }),
      { loading: true, text: "" }
    );
  });

  test("classifies Latin and CJK folder names into magazine masthead size tiers", () => {
    assert.equal(resolveMagazineTitleLengthTier("CGTools"), "short");
    assert.equal(resolveMagazineTitleLengthTier("精选集"), "short");
    assert.equal(resolveMagazineTitleLengthTier("文件图片管理"), "medium");
    assert.equal(resolveMagazineTitleLengthTier("2025年摄影素材归档备份"), "long");
  });

  test("formats structured editorial colophon counts for magazine covers", () => {
    assert.deepEqual(
      formatSubfolderMagazineMeta({ fileCount: 77, subfolderCount: 2, pending: false }),
      {
        loading: false,
        label: "77 个文件、2 子文件夹",
        primaryCount: "77",
        primaryUnit: "文件",
        secondaryCount: "2",
        secondaryUnit: "子文件夹"
      }
    );
    assert.deepEqual(
      formatSubfolderMagazineMeta({ fileCount: 0, subfolderCount: 3, pending: false }),
      {
        loading: false,
        label: "3 子文件夹",
        primaryCount: "3",
        primaryUnit: "子文件夹",
        secondaryCount: null,
        secondaryUnit: null
      }
    );
  });
});

describe("stacked magazine folder window geometry", () => {
  test("reserves full cover height on the last row, cycles horizontal row stagger without right clipping, and scales landscape proportionally", () => {
    const viewportWidth = 1100;
    const gap = 12;
    const portrait = buildFolderWindowGeometry({
      count: 14,
      folderCoverStacked: true,
      folderLayoutMode: "cover",
      gap,
      labelHeight: 0,
      tileMinWidth: 180,
      viewportWidth
    });
    const landscape = buildFolderWindowGeometry({
      count: 14,
      folderCoverStacked: true,
      folderLayoutMode: "landscape",
      gap,
      labelHeight: 0,
      tileMinWidth: 180,
      viewportWidth
    });
    const unstacked = buildFolderWindowGeometry({
      count: 14,
      folderCoverStacked: false,
      folderLayoutMode: "cover",
      gap,
      labelHeight: 0,
      tileMinWidth: 180,
      viewportWidth
    });

    assert.ok(portrait.overlapPx > 0);
    assert.ok(portrait.rowStep < portrait.frameHeight);
    assert.equal(unstacked.overlapPx, 0);
    assert.equal(unstacked.maxStaggerPx, 0);

    // Last row must never spill past totalSize into the content section below.
    const lastPortrait = resolveFolderWindowPlacement(13, portrait, gap);
    assert.ok(
      lastPortrait.top + lastPortrait.frameHeight <= portrait.totalSize,
      "last stacked portrait row must fit completely inside totalSize"
    );
    const lastLandscape = resolveFolderWindowPlacement(13, landscape, gap);
    assert.ok(
      lastLandscape.top + lastLandscape.frameHeight <= landscape.totalSize,
      "last stacked landscape row must fit completely inside totalSize"
    );

    // Cyclic horizontal stagger varies across stacked rows and never clips the right edge.
    const row0Offset = resolveFolderRowHorizontalOffset(0, portrait);
    const row1Offset = resolveFolderRowHorizontalOffset(1, portrait);
    const row2Offset = resolveFolderRowHorizontalOffset(2, portrait);
    assert.equal(row0Offset, 0);
    assert.ok(row1Offset > 0 && row2Offset > row1Offset);
    for (let index = 0; index < 14; index += 1) {
      const p = resolveFolderWindowPlacement(index, portrait, gap);
      assert.ok(p.left >= 0 && p.left + p.width <= viewportWidth, `portrait item ${index} clipped`);
      const l = resolveFolderWindowPlacement(index, landscape, gap);
      assert.ok(l.left >= 0 && l.left + l.width <= viewportWidth, `landscape item ${index} clipped`);
    }

    // Landscape uses lighter overlap and scales up proportionally to portrait's visible height.
    assert.ok(landscape.overlapPx / landscape.coverHeight < portrait.overlapPx / portrait.coverHeight);
    assert.ok(landscape.tileWidth > portrait.tileWidth);
    assert.ok(landscape.coverHeight < landscape.tileWidth);
    assert.ok(portrait.coverHeight > portrait.tileWidth);
    const portraitVisible = portrait.coverHeight - portrait.overlapPx;
    const landscapeVisible = landscape.coverHeight - landscape.overlapPx;
    assert.ok(
      Math.abs(landscapeVisible - portraitVisible) / portraitVisible < 0.25,
      `landscape visible height (${landscapeVisible}) should track portrait visible height (${portraitVisible})`
    );
  });

  test("wraps expanded parent folders onto a new row (unless already in col 0) and starts subsequent parents on a new row", () => {
    const gap = 12;
    // Viewport sized for 4 portrait columns (4 * 180 + 3 * 12 = 756).
    const viewportWidth = 780;

    // Case 1: Expanded parent at column 1 moves to a new row; subsequent parent starts on a new row after children.
    const entriesMid = [
      { depth: 0 }, // 0: F0 -> row 0, col 0
      { depth: 0, hasExpandedChildren: true }, // 1: F1 -> row 1, col 0
      { depth: 1 }, // 2: C0 -> row 1, col 1
      { depth: 1 }, // 3: C1 -> row 1, col 2
      { depth: 1 }, // 4: C2 -> row 1, col 3
      { depth: 1 }, // 5: C3 -> row 2, col 0
      { depth: 0 }, // 6: F2 -> row 3, col 0
      { depth: 0 } // 7: F3 -> row 3, col 1
    ];
    const mid = buildFolderWindowGeometry({
      count: entriesMid.length,
      entries: entriesMid,
      folderCoverStacked: false,
      folderLayoutMode: "cover",
      gap,
      labelHeight: 0,
      tileMinWidth: 180,
      viewportWidth
    });
    assert.equal(mid.columnCount, 4);
    assert.equal(mid.rowCount, 4);
    assert.deepEqual(resolveFolderWindowRowItems(0, mid, entriesMid.length), [0]);
    assert.deepEqual(resolveFolderWindowRowItems(1, mid, entriesMid.length), [1, 2, 3, 4]);
    assert.deepEqual(resolveFolderWindowRowItems(2, mid, entriesMid.length), [5]);
    assert.deepEqual(resolveFolderWindowRowItems(3, mid, entriesMid.length), [6, 7]);
    assert.equal(resolveFolderWindowCellSlot(1, mid, entriesMid.length).rowIndex, 1);
    assert.equal(resolveFolderWindowCellSlot(1, mid, entriesMid.length).columnIndex, 0);
    assert.equal(resolveFolderWindowCellSlot(6, mid, entriesMid.length).rowIndex, 3);
    assert.equal(resolveFolderWindowCellSlot(6, mid, entriesMid.length).columnIndex, 0);

    // Case 2: Expanded parent already in column 0 stays on row 0; subsequent parent starts on row 1.
    const entriesCol0 = [
      { depth: 0, hasExpandedChildren: true }, // 0: F0 -> row 0, col 0
      { depth: 1 }, // 1: C0 -> row 0, col 1
      { depth: 1 }, // 2: C1 -> row 0, col 2
      { depth: 0 }, // 3: F1 -> row 1, col 0
      { depth: 0 } // 4: F2 -> row 1, col 1
    ];
    const col0 = buildFolderWindowGeometry({
      count: entriesCol0.length,
      entries: entriesCol0,
      folderCoverStacked: false,
      folderLayoutMode: "cover",
      gap,
      labelHeight: 0,
      tileMinWidth: 180,
      viewportWidth
    });
    assert.equal(col0.rowCount, 2);
    assert.deepEqual(resolveFolderWindowRowItems(0, col0, entriesCol0.length), [0, 1, 2]);
    assert.deepEqual(resolveFolderWindowRowItems(1, col0, entriesCol0.length), [3, 4]);
  });

  test("omits horizontal stagger on expanded parent rows while staggering wrapped subfolder continuation rows safely", () => {
    const gap = 12;
    const viewportWidth = 820;
    const entries = [
      { depth: 0 }, // 0: F0 -> row 0 (ordinary)
      { depth: 0, hasExpandedChildren: true }, // 1: F1 -> row 1 (expanded parent row -> offset 0!)
      { depth: 1 }, // 2: C0 -> row 1
      { depth: 1 }, // 3: C1 -> row 1
      { depth: 1 }, // 4: C2 -> row 1
      { depth: 1 }, // 5: C3 -> row 2 (wrapped continuation 1 -> cycle[1])
      { depth: 1 }, // 6: C4 -> row 2
      { depth: 1 }, // 7: C5 -> row 2
      { depth: 1 }, // 8: C6 -> row 2
      { depth: 1 }, // 9: C7 -> row 3 (wrapped continuation 2 -> cycle[2])
      { depth: 0 }, // 10: F2 -> row 4 (ordinary)
      { depth: 0 } // 11: F3 -> row 4
    ];

    const stacked = buildFolderWindowGeometry({
      count: entries.length,
      entries,
      folderCoverStacked: true,
      folderLayoutMode: "cover",
      gap,
      labelHeight: 0,
      tileMinWidth: 180,
      viewportWidth
    });

    assert.equal(stacked.columnCount, 4);
    assert.equal(stacked.rowCount, 5);
    assert.equal(stacked.rows?.[1]?.isExpandedParentRow, true);
    assert.equal(stacked.rows?.[2]?.wrappedContinuationIndex, 1);
    assert.equal(stacked.rows?.[3]?.wrappedContinuationIndex, 2);

    assert.equal(
      resolveFolderRowHorizontalOffset(1, stacked),
      0,
      "expanded parent starting row must have 0 horizontal offset even on odd row index"
    );
    assert.equal(
      resolveFolderRowHorizontalOffset(2, stacked),
      Math.round(stacked.maxStaggerPx * FOLDER_STACK_ROW_STAGGER_CYCLE[1]),
      "first wrapped subfolder continuation row should use stagger cycle index 1"
    );
    assert.equal(
      resolveFolderRowHorizontalOffset(3, stacked),
      Math.round(stacked.maxStaggerPx * FOLDER_STACK_ROW_STAGGER_CYCLE[2]),
      "second wrapped subfolder continuation row should use stagger cycle index 2"
    );

    for (let index = 0; index < entries.length; index += 1) {
      const placement = resolveFolderWindowPlacement(index, stacked, gap);
      assert.ok(
        placement.left >= 0 && placement.left + placement.width <= viewportWidth,
        `stacked expanded folder item ${index} must not clip container edges`
      );
    }
  });

  test("resets horizontal stagger offset to 0 on the next top-level folder row after an expanded group even when global rowIndex % 4 !== 0", () => {
    const gap = 12;
    const viewportWidth = 820;
    const entries = [
      { depth: 0 }, // 0: F0 -> row 0 (ordinary, staggerCycleIndex 0)
      { depth: 0, hasExpandedChildren: true }, // 1: F1 -> row 1 (expanded parent row -> offset 0)
      { depth: 1 }, // 2: C0 -> row 1
      { depth: 1 }, // 3: C1 -> row 1
      { depth: 0 }, // 4: F2 -> row 2 (global rowIndex = 2, 2 % 4 !== 0, MUST have offset 0)
      { depth: 0 }, // 5: F3 -> row 2
      { depth: 0 }, // 6: F4 -> row 2
      { depth: 0 }, // 7: F5 -> row 2
      { depth: 0 }, // 8: F6 -> row 3 (staggerCycleIndex 1 -> cycle[1])
      { depth: 0 }, // 9: F7 -> row 3
      { depth: 0 }, // 10: F8 -> row 3
      { depth: 0 }, // 11: F9 -> row 3
      { depth: 0 }, // 12: F10 -> row 4 (staggerCycleIndex 2 -> cycle[2])
      { depth: 0 }, // 13: F11 -> row 4
      { depth: 0 }, // 14: F12 -> row 4
      { depth: 0 }, // 15: F13 -> row 4
      { depth: 0 }, // 16: F14 -> row 5 (staggerCycleIndex 3 -> cycle[3])
      { depth: 0 } // 17: F15 -> row 5
    ];

    const stacked = buildFolderWindowGeometry({
      count: entries.length,
      entries,
      folderCoverStacked: true,
      folderLayoutMode: "cover",
      gap,
      labelHeight: 0,
      tileMinWidth: 180,
      viewportWidth
    });

    assert.equal(stacked.columnCount, 4);
    assert.equal(stacked.rowCount, 6);
    assert.equal(stacked.rows?.[2]?.rowIndex, 2);
    assert.equal(stacked.rows?.[2]?.staggerCycleIndex, 0);
    assert.equal(
      resolveFolderRowHorizontalOffset(2, stacked),
      0,
      "first ordinary top-level row after expanded group must start at horizontal offset 0"
    );
    assert.equal(
      resolveFolderRowHorizontalOffset(3, stacked),
      Math.round(stacked.maxStaggerPx * FOLDER_STACK_ROW_STAGGER_CYCLE[1]),
      "second ordinary row after expanded group should stagger with cycle[1]"
    );
    assert.equal(
      resolveFolderRowHorizontalOffset(4, stacked),
      Math.round(stacked.maxStaggerPx * FOLDER_STACK_ROW_STAGGER_CYCLE[2]),
      "third ordinary row after expanded group should stagger with cycle[2]"
    );
    assert.equal(
      resolveFolderRowHorizontalOffset(5, stacked),
      Math.round(stacked.maxStaggerPx * FOLDER_STACK_ROW_STAGGER_CYCLE[3]),
      "fourth ordinary row after expanded group should stagger with cycle[3]"
    );

    for (let rowIndex = 0; rowIndex < stacked.rowCount; rowIndex += 1) {
      const offset = resolveFolderRowHorizontalOffset(rowIndex, stacked);
      assert.ok(
        offset >= 0 && offset <= stacked.maxStaggerPx,
        `row ${rowIndex} horizontal offset ${offset} must stay within [0, ${stacked.maxStaggerPx}]`
      );
    }

    for (let index = 0; index < entries.length; index += 1) {
      const placement = resolveFolderWindowPlacement(index, stacked, gap);
      assert.ok(
        placement.left >= 0 && placement.left + placement.width <= viewportWidth,
        `item ${index} must not clip container edges`
      );
    }
  });
});

describe("recursive subfolder ancestorGroupPositions", () => {
  test("computes per-depth contiguous drawer positions across depth 1, 2, and 3 while keeping inheritedGroupPosition", () => {
    const folder = (id: number, parentId: number, name: string) =>
      ({
        id,
        parentId,
        name,
        rootId: 1,
        path: `/${name}`,
        status: "active"
      }) as Parameters<typeof buildVisibleSubfolderEntries>[0]["childFoldersByParentId"][number][number];

    const entries = buildVisibleSubfolderEntries({
      childFoldersByParentId: {
        1: [folder(10, 1, "A"), folder(20, 1, "B")],
        10: [folder(11, 10, "A1"), folder(12, 10, "A2")],
        11: [folder(111, 11, "A1a"), folder(112, 11, "A1b")],
        111: [folder(1111, 111, "A1a1"), folder(1112, 111, "A1a2")]
      },
      expandedFolderIds: new Set([10, 11, 111]),
      parentFolderId: 1,
      recursiveExpansionEnabled: true
    });

    assert.deepEqual(
      entries.map((entry) => [
        entry.folder.id,
        entry.depth,
        entry.inheritedGroupPosition,
        entry.ancestorGroupPositions
      ]),
      [
        [10, 0, null, []],
        [11, 1, "first", ["first"]],
        [111, 2, "middle", ["middle", "first"]],
        [1111, 3, "middle", ["middle", "middle", "first"]],
        [1112, 3, "middle", ["middle", "middle", "last"]],
        [112, 2, "middle", ["middle", "last"]],
        [12, 1, "last", ["last"]],
        [20, 0, null, []]
      ]
    );
  });
});
