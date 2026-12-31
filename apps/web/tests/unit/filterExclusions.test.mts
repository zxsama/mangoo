import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { FolderRecord } from "@mangoo/core-client";
import {
  areFiltersEqual,
  describeActiveFilters,
  normalizeFilters,
  parseExclusionTerms,
  summarizeFilters
} from "../../src/features/library/filterModel.ts";
import { buildVisibleSubfolderEntries } from "../../src/features/library/subfolderHierarchy.ts";
import { resolveLibraryViewTransitionScope } from "../../src/features/library/viewTransitionScope.ts";

function makeFolder(id: number, parentId: number | null, name: string): FolderRecord {
  return {
    id,
    rootId: 1,
    parentId,
    name,
    status: "active",
    mtime: 100,
    mediaCount: 1,
    fileCount: 1,
    hasChildren: false
  };
}

describe("filter exclusion rules", () => {
  it("parses file and folder exclusion terms with deduplication and slash normalization", () => {
    assert.deepEqual(parseExclusionTerms("拷贝, _bak，拷贝; WIP 2026", "file"), [
      "拷贝",
      "_bak",
      "WIP 2026"
    ]);
    assert.deepEqual(
      parseExclusionTerms(String.raw`\Art\Cache\, /art/cache/, 导出/临时；`, "folder"),
      ["Art/Cache", "导出/临时"]
    );
  });

  it("compares, describes, removes, and summarizes exclusion filters with exclude tone", () => {
    const base = normalizeFilters({
      excludedExtensions: [".PSD", "tmp", "psd"],
      excludedFileTerms: ["_bak", "_BAK"],
      excludedFolderTerms: [String.raw`\Art\Cache/`],
      tagIds: []
    });
    assert.deepEqual(base.excludedExtensions, ["psd", "tmp"]);
    assert.deepEqual(base.excludedFileTerms, ["_bak"]);
    assert.deepEqual(base.excludedFolderTerms, ["Art/Cache"]);

    assert.equal(areFiltersEqual(base, { ...base }), true);
    assert.equal(areFiltersEqual(base, { ...base, excludedFileTerms: ["other"] }), false);

    const descriptors = describeActiveFilters(base);
    assert.deepEqual(
      descriptors.map((item) => [item.key, item.label, item.tone]),
      [
        ["exclude-ext:psd", "排除 .psd", "exclude"],
        ["exclude-ext:tmp", "排除 .tmp", "exclude"],
        ["exclude-file:_bak", "排除文件: _bak", "exclude"],
        ["exclude-folder:art/cache", "排除目录: Art/Cache", "exclude"]
      ]
    );
    assert.deepEqual(summarizeFilters(base), ["排除 4 项"]);

    const withoutPsd = descriptors[0].remove(base);
    assert.deepEqual(withoutPsd.excludedExtensions, ["tmp"]);
    const withoutFolder = descriptors[3].remove(withoutPsd);
    assert.equal(withoutFolder.excludedFolderTerms, undefined);
  });

  it("filters matched subfolders and their expanded descendants while recomputing sibling positions", () => {
    const rootId = 1;
    const art = makeFolder(2, rootId, "Art");
    const cache = makeFolder(3, rootId, "Cache");
    const cacheChild = makeFolder(4, cache.id, "Deep");
    const exportDir = makeFolder(5, rootId, "Export");

    const entries = buildVisibleSubfolderEntries({
      childFoldersByParentId: {
        [rootId]: [art, cache, exportDir],
        [cache.id]: [cacheChild]
      },
      expandedFolderIds: new Set([cache.id]),
      parentFolderId: rootId,
      recursiveExpansionEnabled: true,
      shouldExcludeFolder: (_folder, relativePath) =>
        relativePath.toLowerCase().includes("cache")
    });

    assert.deepEqual(
      entries.map((entry) => [entry.folder.name, entry.siblingPosition, entry.siblingCount]),
      [
        ["Art", "first", 2],
        ["Export", "last", 2]
      ]
    );
  });

  it("watches all exclusion filter arrays in useLibraryData filter-reload effect", () => {
    const source = readFileSync(
      new URL("../../src/core/useLibraryData.ts", import.meta.url),
      "utf8"
    );
    const marker = "// Reload media when filters/sort/debounced-q change";
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, "expected filter-reload effect marker in useLibraryData.ts");
    const effectBlock = source.slice(start, start + 2200);
    assert.match(effectBlock, /searchState\.excludedExtensions/);
    assert.match(effectBlock, /searchState\.excludedFileTerms/);
    assert.match(effectBlock, /searchState\.excludedFolderTerms/);
  });

  it("scopes view transitions to content-only when toggling showChildFolderContents on the same strip", () => {
    const base = {
      previousFolderStripContextKey: "root|1|10",
      nextFolderStripContextKey: "root|1|10",
      previousFilterTransitionKey: "filters:none",
      nextFilterTransitionKey: "filters:none",
      previousFoldersCollapsed: false,
      nextFoldersCollapsed: false,
      previousLayoutMode: "grid",
      nextLayoutMode: "grid",
      previousShowChildFolderContents: true,
      nextShowChildFolderContents: false,
      switching: false
    };

    assert.equal(resolveLibraryViewTransitionScope(base), "content");
    assert.equal(
      resolveLibraryViewTransitionScope({
        ...base,
        previousShowChildFolderContents: false,
        nextShowChildFolderContents: true
      }),
      "content"
    );
    // Rapid double-toggle reverting back to the same flag on the unchanged strip stays content-only.
    assert.equal(
      resolveLibraryViewTransitionScope({
        ...base,
        previousShowChildFolderContents: true,
        nextShowChildFolderContents: true
      }),
      "content"
    );
    assert.equal(
      resolveLibraryViewTransitionScope({
        ...base,
        nextFolderStripContextKey: "root|1|11"
      }),
      "all"
    );
    assert.equal(
      resolveLibraryViewTransitionScope({
        ...base,
        nextFilterTransitionKey: "filters:exclude-file"
      }),
      "all"
    );
    assert.equal(
      resolveLibraryViewTransitionScope({
        ...base,
        nextFoldersCollapsed: true
      }),
      "all"
    );
    assert.equal(
      resolveLibraryViewTransitionScope({
        ...base,
        nextLayoutMode: "waterfall"
      }),
      "all"
    );
    assert.equal(
      resolveLibraryViewTransitionScope({
        ...base,
        switching: true
      }),
      "all"
    );
  });
});
