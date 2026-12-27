import test from "node:test";
import assert from "node:assert/strict";
import {
  buildFolderParentMap,
  canDropLibraryPayload,
  canReorderSiblingFolder,
  isFolderDescendantOf,
  parseDragPayload,
  resolveDropEffect,
  resolveSiblingReorderPlacement,
  serializeDragPayload,
  type LibraryDragPayload
} from "../../src/features/file-ops/libraryDragDrop.ts";

test("canDropLibraryPayload enforces same-root and no-op rules for files", () => {
  const parents = new Map<number, number | null>([
    [10, null],
    [11, 10],
    [12, 10],
    [20, null]
  ]);
  const payload: LibraryDragPayload = {
    kind: "files",
    rootId: 1,
    fileIds: [101],
    sourceFolderIds: [11]
  };

  assert.equal(canDropLibraryPayload(payload, { rootId: 1, folderId: 12 }, parents), true);
  assert.equal(canDropLibraryPayload(payload, { rootId: 1, folderId: 10, isRoot: true }, parents), true);
  assert.equal(canDropLibraryPayload(payload, { rootId: 1, folderId: 11 }, parents), false);
  assert.equal(canDropLibraryPayload(payload, { rootId: 2, folderId: 20 }, parents), false);
  assert.equal(
    canDropLibraryPayload(
      { kind: "files", rootId: 1, fileIds: [101, 102], sourceFolderIds: [11, 12] },
      { rootId: 1, folderId: 11 },
      parents
    ),
    true
  );
});

test("canDropLibraryPayload rejects folder self, parent, descendant, root, and cycle drops", () => {
  const parents = buildFolderParentMap({
    10: [
      { id: 11, parentId: 10 },
      { id: 12, parentId: 10 }
    ],
    11: [{ id: 13, parentId: 11 }],
    13: [{ id: 14, parentId: 13 }]
  });

  const folder11: LibraryDragPayload = {
    kind: "folder",
    rootId: 1,
    folderId: 11,
    parentId: 10
  };
  assert.equal(canDropLibraryPayload(folder11, { rootId: 1, folderId: 12 }, parents), true);
  assert.equal(canDropLibraryPayload(folder11, { rootId: 1, folderId: 11 }, parents), false);
  assert.equal(canDropLibraryPayload(folder11, { rootId: 1, folderId: 10 }, parents), false);
  assert.equal(canDropLibraryPayload(folder11, { rootId: 1, folderId: 13 }, parents), false);
  assert.equal(canDropLibraryPayload(folder11, { rootId: 1, folderId: 14 }, parents), false);
  assert.equal(canDropLibraryPayload(folder11, { rootId: 2, folderId: 12 }, parents), false);

  const folder13: LibraryDragPayload = {
    kind: "folder",
    rootId: 1,
    folderId: 13,
    parentId: 11
  };
  assert.equal(canDropLibraryPayload(folder13, { rootId: 1, folderId: 10, isRoot: true }, parents), true);
  assert.equal(canDropLibraryPayload(folder13, { rootId: 1, folderId: 12 }, parents), true);

  const rootFolder: LibraryDragPayload = {
    kind: "folder",
    rootId: 1,
    folderId: 10,
    parentId: null
  };
  assert.equal(canDropLibraryPayload(rootFolder, { rootId: 1, folderId: 12 }, parents), false);

  // Guard against corrupt cyclic parent maps without infinite recursion.
  const cyclic = new Map<number, number | null>([
    [30, 31],
    [31, 30]
  ]);
  assert.equal(
    canDropLibraryPayload({ kind: "folder", rootId: 1, folderId: 99, parentId: 10 }, { rootId: 1, folderId: 30 }, cyclic),
    false
  );
  assert.equal(isFolderDescendantOf(14, 11, parents), true);
  assert.equal(isFolderDescendantOf(12, 11, parents), false);
});

test("resolveDropEffect keeps copy for Windows OLE startDrag and move otherwise", () => {
  assert.equal(resolveDropEffect("copy"), "copy");
  assert.equal(resolveDropEffect("copyLink"), "copy");
  assert.equal(resolveDropEffect("move"), "move");
  assert.equal(resolveDropEffect("copyMove"), "move");
  assert.equal(resolveDropEffect("all"), "move");
  assert.equal(resolveDropEffect(undefined), "move");
});

test("serializeDragPayload and parseDragPayload roundtrip valid payloads and reject malformed data", () => {
  const filePayload: LibraryDragPayload = {
    kind: "files",
    rootId: 3,
    fileIds: [7, 8],
    sourceFolderIds: [12, 12]
  };
  assert.deepEqual(parseDragPayload(serializeDragPayload(filePayload)), filePayload);

  const folderPayload: LibraryDragPayload = {
    kind: "folder",
    rootId: 3,
    folderId: 15,
    parentId: 12
  };
  assert.deepEqual(parseDragPayload(serializeDragPayload(folderPayload)), folderPayload);

  assert.equal(parseDragPayload(""), null);
  assert.equal(parseDragPayload("not-json"), null);
  assert.equal(parseDragPayload(JSON.stringify({ kind: "files", rootId: 1, fileIds: [], sourceFolderIds: [] })), null);
  assert.equal(parseDragPayload(JSON.stringify({ kind: "folder", rootId: 0, folderId: 5, parentId: 1 })), null);
});

test("canReorderSiblingFolder and resolveSiblingReorderPlacement identify sibling edge zones", () => {
  const payload: LibraryDragPayload = {
    kind: "folder",
    rootId: 1,
    folderId: 11,
    parentId: 10
  };
  assert.equal(canReorderSiblingFolder(payload, { rootId: 1, folderId: 12, parentId: 10 }), true);
  assert.equal(canReorderSiblingFolder(payload, { rootId: 1, folderId: 11, parentId: 10 }), false);
  assert.equal(canReorderSiblingFolder(payload, { rootId: 1, folderId: 13, parentId: 11 }), false);
  assert.equal(canReorderSiblingFolder(payload, { rootId: 2, folderId: 12, parentId: 10 }), false);
  assert.equal(canReorderSiblingFolder(payload, { rootId: 1, folderId: 10, parentId: null }), false);
  assert.equal(
    canReorderSiblingFolder(
      { kind: "files", rootId: 1, fileIds: [1], sourceFolderIds: [10] },
      { rootId: 1, folderId: 12, parentId: 10 }
    ),
    false
  );

  assert.equal(resolveSiblingReorderPlacement(0.1, "vertical"), "before");
  assert.equal(resolveSiblingReorderPlacement(0.5, "vertical"), null);
  assert.equal(resolveSiblingReorderPlacement(0.9, "vertical"), "after");
  assert.equal(resolveSiblingReorderPlacement(0.2, "horizontal"), "before");
  assert.equal(resolveSiblingReorderPlacement(0.5, "horizontal"), null);
  assert.equal(resolveSiblingReorderPlacement(0.8, "horizontal"), "after");
});
