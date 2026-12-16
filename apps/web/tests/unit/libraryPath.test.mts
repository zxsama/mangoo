import assert from "node:assert/strict";
import test from "node:test";
import { libraryItemPath, shellPath } from "../../src/core/libraryPath.ts";

const root = { id: 9, rootFolderId: 2, path: "D:/照片/" };
const child = { rootId: 9, id: 3, parentId: 2, name: "相册" };
const leaf = { rootId: 9, id: 5, parentId: 3, name: "2026" };
const file = { rootId: 9, folderId: 5, fileName: "夜景.jpg" };

test("joins full native paths including drive roots, UNC shares and unprefixed network names", () => {
  assert.equal(libraryItemPath(root, [child, leaf], file), "D:\\照片\\相册\\2026\\夜景.jpg");
  assert.equal(libraryItemPath({ ...root, path: "C:/" }, [], { ...file, folderId: 2 }), "C:\\夜景.jpg");
  assert.equal(libraryItemPath({ ...root, path: "//nas/pictures" }, [child, leaf], file), "\\\\nas\\pictures\\相册\\2026\\夜景.jpg");
  assert.equal(shellPath("\\\\?\\D:\\a"), "D:\\a");
  assert.equal(shellPath("\\\\?\\UNC\\nas\\share"), "\\\\nas\\share");
  assert.equal(libraryItemPath({ ...root, path: "/data" }, [], { ...file, folderId: 2 }), "/data/夜景.jpg");
});

test("a missing or invalid ancestor never yields a plausible truncated path", () => {
  assert.equal(libraryItemPath(root, [leaf], file), null);
  assert.equal(libraryItemPath(root, [leaf, { ...child, parentId: 5 }], file), null);
  assert.equal(libraryItemPath(root, [leaf, { ...child, rootId: 7 }], file), null);
  assert.equal(libraryItemPath(root, [leaf, child], { ...file, fileName: "..\\bad" }), null);
});
