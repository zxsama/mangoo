import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import ts from "typescript";
import {
  collapseFolderBranchExpandedIds,
  collectLoadedBranchFolderIds,
  expandFolderBranchExpandedIds,
  expandFolderPath,
  compareFolderRecords,
  folderShowsOpenIcon,
  isFolderKnownChildless,
  mergeFolderAncestorPath,
  mergeFolderChildrenByParent,
  reconcileFolderExpansionForSelection
} from "../../src/core/folderTreeState.ts";

function folder(id: number, name: string, parentId: number | null): {
  id: number;
  rootId: number;
  parentId: number | null;
  name: string;
  status: string;
  hasChildren: boolean;
  mediaCount: number;
} {
  return {
    id,
    rootId: 1,
    parentId,
    name,
    status: "active",
    hasChildren: true,
    mediaCount: 0
  };
}

describe("folder tree interaction state", () => {
  it("keeps descending keyset pages and hydrated ancestors in natural name/id order", () => {
    const rows = [
      folder(1, "a", 10),
      folder(2, "A", 10),
      folder(3, "\uE000", 10),
      folder(4, "😀", 10),
      folder(5, "a", 10),
      folder(6, "img2", 10),
      folder(7, "img10", 10)
    ];
    const sorted = [...rows].sort((a, b) => compareFolderRecords(a, b, "name_desc"));
    assert.deepEqual(sorted.map(({ id }) => id), [4, 3, 7, 6, 5, 1, 2]);
    const first = { 10: sorted.slice(0, 2) };
    const hydrated = mergeFolderChildrenByParent(first, 10, [rows[0]], "name_desc");
    const paged = mergeFolderChildrenByParent(hydrated, 10, sorted.slice(2), "name_desc");
    assert.deepEqual(paged[10].map(({ id }) => id), [4, 3, 7, 6, 5, 1, 2]);
  });
  it("opens only the currently selected leaf icon", () => {
    assert.equal(
      folderShowsOpenIcon({ expanded: true, knownChildless: true, selected: true }),
      true
    );
    assert.equal(
      folderShowsOpenIcon({ expanded: true, knownChildless: true, selected: false }),
      false
    );
  });

  it("uses real expansion rather than selection for folders with children", () => {
    assert.equal(
      folderShowsOpenIcon({ expanded: false, knownChildless: false, selected: true }),
      false
    );
    assert.equal(
      folderShowsOpenIcon({ expanded: true, knownChildless: false, selected: false }),
      true
    );
  });

  it("removes fake leaf expansion while preserving sibling and parent expansion", () => {
    const expanded = new Set([10, 20]);
    const withoutLeaf = reconcileFolderExpansionForSelection(expanded, 20, false);
    assert.deepEqual([...withoutLeaf], [10]);
    assert.deepEqual([...expanded], [10, 20]);

    const withParent = reconcileFolderExpansionForSelection(withoutLeaf, 30, true);
    assert.deepEqual([...withParent], [10, 30]);
    assert.equal(reconcileFolderExpansionForSelection(withParent, 30, true), withParent);
  });

  it("treats a completed empty child page as authoritative childless state", () => {
    assert.equal(
      isFolderKnownChildless({
        hasChildren: true,
        childrenLoaded: true,
        loadedChildCount: 0,
        loading: false
      }),
      true
    );
    assert.equal(
      isFolderKnownChildless({
        hasChildren: true,
        childrenLoaded: true,
        loadedChildCount: 0,
        loading: true
      }),
      false
    );
  });

  it("keeps unknown, paged, loading, failed and newly populated branches reachable", () => {
    const empty = { childrenLoaded: false, loadedChildCount: 0, loading: false };
    assert.equal(isFolderKnownChildless(empty), false, "missing metadata is unknown");
    assert.equal(isFolderKnownChildless({ ...empty, hasChildren: false }), true);
    assert.equal(isFolderKnownChildless({ ...empty, childrenLoaded: true }), true);
    for (const evidence of [{ loadedChildCount: 1 }, { hasMore: true }, { loading: true }, { loadFailed: true }]) {
      assert.equal(isFolderKnownChildless({ ...empty, hasChildren: false, childrenLoaded: true, ...evidence }), false);
    }
    assert.equal(isFolderKnownChildless({ ...empty, hasChildren: true, childrenLoaded: false }), false, "invalidated empty page is unknown again");
  });

  it("merges an ancestor path without replacing or duplicating paged children", () => {
    const existing = {
      10: [folder(11, "alpha", 10), folder(12, "bravo", 10)]
    };
    const merged = mergeFolderAncestorPath(existing, [
      folder(10, "root", null),
      folder(11, "alpha", 10),
      folder(20, "target", 11)
    ]);

    assert.deepEqual(
      merged[10].map((item) => item.id),
      [12, 11]
    );
    assert.deepEqual(merged[11].map((item) => item.id), [20]);
    assert.deepEqual(existing[10].map((item) => item.id), [11, 12]);
    assert.equal(mergeFolderChildrenByParent(merged, 11, [merged[11][0]]), merged);
  });

  it("preserves manual sibling order when updating existing items or appending next pages", () => {
    const initial = {
      10: [folder(12, "bravo", 10), folder(11, "alpha", 10)]
    };
    const refreshed = mergeFolderChildrenByParent(
      initial,
      10,
      [folder(11, "alpha", 10), folder(13, "charlie", 10)],
      "manual"
    );
    assert.deepEqual(
      refreshed[10].map((item) => item.id),
      [12, 11, 13]
    );
  });

  it("expands every ancestor but not the target and preserves existing state", () => {
    const current = new Set([99]);
    const path = [folder(10, "root", null), folder(11, "parent", 10), folder(20, "target", 11)];
    const expanded = expandFolderPath(current, path);

    assert.deepEqual([...expanded], [99, 10, 11]);
    assert.equal(expandFolderPath(expanded, path), expanded);
  });

  it("recursively expands and collapses a folder branch without affecting sibling branches", () => {
    const childrenByParent = {
      10: [folder(11, "a", 10), folder(12, "b", 10)],
      11: [folder(111, "a1", 11)],
      111: [folder(1111, "a1a", 111)],
      20: [folder(21, "other", 20)]
    };

    const branch = collectLoadedBranchFolderIds(childrenByParent, 10);
    assert.deepEqual(branch, [10, 11, 12, 111, 1111]);

    const expanded = expandFolderBranchExpandedIds(new Set([20]), [10, 11, 111]);
    assert.deepEqual([...expanded].sort((a, b) => a - b), [10, 11, 20, 111]);
    assert.equal(expandFolderBranchExpandedIds(expanded, [10, 11]), expanded);

    const collapsed = collapseFolderBranchExpandedIds(expanded, childrenByParent, 10);
    assert.deepEqual([...collapsed], [20]);
    assert.equal(collapseFolderBranchExpandedIds(collapsed, childrenByParent, 10), collapsed);
  });

  it("bounds recursive folder expansion by both folder count and revealed item count", () => {
    const libraryDataSource = readFileSync(
      new URL("../../src/core/useLibraryData.ts", import.meta.url),
      "utf8"
    );
    const libraryViewSource = readFileSync(
      new URL("../../src/features/library/LibraryView.tsx", import.meta.url),
      "utf8"
    );
    assert.match(libraryDataSource, /RECURSIVE_EXPAND_MAX_FOLDERS\s*=\s*150/);
    assert.match(libraryDataSource, /RECURSIVE_EXPAND_MAX_REVEALED_ITEMS\s*=\s*1200/);
    assert.match(
      libraryDataSource,
      /revealedItems\s*<\s*RECURSIVE_EXPAND_MAX_REVEALED_ITEMS[\s\S]*?revealedItems\s*\+=\s*children\.length/
    );
    assert.match(libraryViewSource, /SUBFOLDER_RECURSIVE_EXPAND_MAX_FOLDERS\s*=\s*120/);
    assert.match(libraryViewSource, /SUBFOLDER_RECURSIVE_EXPAND_MAX_REVEALED_ITEMS\s*=\s*600/);
    assert.match(
      libraryViewSource,
      /revealedItems\s*<\s*SUBFOLDER_RECURSIVE_EXPAND_MAX_REVEALED_ITEMS[\s\S]*?revealedItems\s*\+=\s*children\.length/
    );
  });

  it("skips re-rendering expanded LibrarySidebar branches on unrelated library updates", () => {
    const sidebarSource = readFileSync(
      new URL("../../src/features/library/LibrarySidebar.tsx", import.meta.url),
      "utf8"
    );
    const startIdx = sidebarSource.indexOf("function areTreeGuidesEqual(");
    const endIdx = sidebarSource.indexOf("function treeItemStyle(");
    assert.ok(startIdx > 0 && endIdx > startIdx, "expected areFolderNodePropsEqual block");
    const snippet = sidebarSource
      .slice(startIdx, endIdx)
      .replace(/^export\s+function\s+areFolderNodePropsEqual/m, "function areFolderNodePropsEqual");
    const { outputText } = ts.transpileModule(snippet, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
    });
    const areFolderNodePropsEqual = new Function(
      `${outputText}\nreturn areFolderNodePropsEqual;`
    )() as (prev: Record<string, unknown>, next: Record<string, unknown>) => boolean;

    const targetFolder = folder(10, "RootChild", 1);
    const expandedFolderIds = new Set([10]);
    const folderChildrenByParent = { 10: [folder(11, "Leaf", 10)] };
    const folderChildNextCursorByParent = {};
    const emptySet = new Set<number>();
    const callbacks = {
      setSelectedFolder: () => undefined,
      expandFolder: () => undefined,
      toggleFolderExpanded: () => undefined,
      toggleFolderExpandedRecursive: () => undefined,
      loadMoreFolderChildren: () => undefined
    };
    const baseLibrary = {
      selectedFolderId: 10 as number | null,
      expandedFolderIds,
      folderChildrenByParent,
      folderChildNextCursorByParent,
      loadingFolderIds: emptySet,
      loadingMoreFolderIds: emptySet,
      failedFolderIds: emptySet,
      runningInteractiveFolderIds: emptySet,
      showChildFolderContents: true,
      searchActive: false,
      inventoryCount: 100,
      countingFiles: false,
      loading: false,
      media: [{ id: 1 }],
      mediaTotalCount: 100,
      ...callbacks
    };
    const baseProps = {
      depth: 1,
      guides: [{ color: "#aaa", continues: false }],
      folder: targetFolder,
      inlineRename: null,
      pending: false,
      highlightedFolderId: null,
      library: baseLibrary,
      onFolderContextMenu: undefined
    };

    // Unrelated updates (grid scroll/media page/thumbnails creating a fresh library object)
    // must NOT force expanded branches to re-render.
    assert.equal(
      areFolderNodePropsEqual(baseProps, {
        ...baseProps,
        library: { ...baseLibrary, media: [{ id: 2 }], mediaTotalCount: 200 }
      }),
      true
    );

    // Tree-relevant updates (expanded set, children map, selected folder, highlight, rename,
    // loading sets, or selected-row count flags) MUST re-render the expanded branch.
    assert.equal(
      areFolderNodePropsEqual(baseProps, {
        ...baseProps,
        library: { ...baseLibrary, expandedFolderIds: new Set([10, 11]) }
      }),
      false
    );
    assert.equal(
      areFolderNodePropsEqual(baseProps, {
        ...baseProps,
        library: { ...baseLibrary, folderChildrenByParent: { ...folderChildrenByParent } }
      }),
      false
    );
    assert.equal(
      areFolderNodePropsEqual(baseProps, {
        ...baseProps,
        library: { ...baseLibrary, selectedFolderId: 11 }
      }),
      false
    );
    assert.equal(
      areFolderNodePropsEqual(baseProps, {
        ...baseProps,
        highlightedFolderId: 11
      }),
      false
    );
    assert.equal(
      areFolderNodePropsEqual(baseProps, {
        ...baseProps,
        library: { ...baseLibrary, inventoryCount: 101 }
      }),
      false
    );
  });
});
