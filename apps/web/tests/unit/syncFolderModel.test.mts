import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  HostPluginProjection,
  LibrarySyncStatus,
  RemoteLibraryRoot,
  RemoteLibrarySummary
} from "@mangoo/core-client";
import {
  childPath,
  restoreFolders,
  restoreItem,
  syncPhaseText,
  syncProblem
} from "../../src/features/plugins/syncFolderModel.ts";
import { orderPlugins, presentationCapability } from "../../src/features/plugins/pluginPresentation.ts";

const remote: RemoteLibrarySummary = {
  accountUuid: "remote-account",
  libraryUuid: "remote-library",
  name: "项目",
  kind: "media",
  compatible: true,
  boundLocally: false,
  errorCode: null,
  mediaCount: 1,
  logicalBytes: 32,
  icon: null,
  descriptorSize: 120,
  lastSyncedAt: null,
  updatedAt: 1000
};

const folder = (name: string, index: number): RemoteLibraryRoot => ({
  accountUuid: remote.accountUuid,
  libraryUuid: remote.libraryUuid,
  rootUuid: "root-" + index,
  rootFolderUuid: "folder-" + index,
  logicalRevision: index,
  requestedName: name,
  materializedName: name,
  materializationFingerprint: "fp-" + index,
  logicalBytes: 32,
  proposedLocalPath: null,
  selectedByDefault: true,
  compatible: true,
  errorCode: null
});

describe("folder sync presentation", () => {
  it("keeps the Windows drive, UNC and server path formats and avoids reserved destinations", () => {
    assert.equal(childPath("D:/Art//", "照片"), "D:\\Art\\照片");
    assert.equal(childPath("//host/share/", "A"), "\\\\host\\share\\A");
    assert.equal(childPath("/srv/", "A"), "/srv/A");
    const paths = restoreFolders(
      ["Database", "database", "A:B", "a?b.", "NUL.txt", "..", "MangooSync"].map(folder),
      "D:\\库"
    );
    assert.deepEqual(
      paths.map((f) => f.targetPath),
      ["Database (2)", "database (3)", "A_B", "a_b (2)", "Files 5", "Files 6", "MangooSync (2)"].map(
        (name) => "D:\\库\\" + name
      )
    );
  });

  it("keeps every root revision in the restore plan and omits paths for skipped folders", () => {
    const roots = restoreFolders(
      [folder("A", 1), { ...folder("B", 2), selectedByDefault: false }, { ...folder("C", 3), compatible: false }],
      "/srv/test"
    );
    const item = restoreItem(remote, "/srv/test", "inventory", roots);
    assert.equal(item.restoreMode, "root-aware");
    assert.equal(item.inventoryFence, "inventory");
    assert.deepEqual(item.roots, [
      {
        rootUuid: "root-1",
        expectedLogicalRevision: 1,
        expectedMaterializationFingerprint: "fp-1",
        selected: true,
        targetPath: "/srv/test/A"
      },
      {
        rootUuid: "root-2",
        expectedLogicalRevision: 2,
        expectedMaterializationFingerprint: "fp-2",
        selected: false
      },
      {
        rootUuid: "root-3",
        expectedLogicalRevision: 3,
        expectedMaterializationFingerprint: "fp-3",
        selected: false
      }
    ]);
    assert.equal(restoreItem(remote, "/srv", "", []).restoreMode, "legacy-library");
  });

  it("distinguishes restoring, paused and blocked status from idle", () => {
    const status = (patch: Partial<LibrarySyncStatus>) => syncPhaseText(patch as LibrarySyncStatus);
    assert.match(status({ lifecycle: "restoring", catalogReadiness: "restoring" }), /恢复目录/);
    assert.equal(status({ lifecycle: "restoring", conflictCount: 2 }), "恢复中 · 2 项冲突");
    assert.match(status({ lifecycle: "restoring", restoreItemsTotal: 12, restoreItemsDone: 4 }), /4 \/ 12/);
    assert.equal(status({ lifecycle: "paused", pendingUploadItems: 3 }), "已暂停");
    assert.match(status({ lifecycle: "error", phase: "compatibility-locked" }), /更新/);
    assert.equal(
      status({ lifecycle: "syncing", pendingUploadItems: 2, pendingDownloadItems: 3, conflictCount: 1 }),
      "待发送 2 · 待接收 3 · 冲突 1"
    );
    assert.match(syncProblem("path-unavailable"), /已有的空目录/);
  });

  it("shows recognizable disabled icons without granting runtime capabilities or reordering live tabs", () => {
    const plugins = ["ppm-decoder", "image-viewer", "syncthing"].map(
      (id) =>
        ({
          pluginId: "com.mangoo." + id,
          capabilities: [],
          requestedPermissions: id === "syncthing" ? [{ kind: "sync-folder", field: "folder" }] : []
        }) as unknown as HostPluginProjection
    );
    assert.deepEqual(orderPlugins(plugins), [plugins[0], plugins[1], plugins[2]]);
    assert.equal(presentationCapability(plugins[0]), "file-decoder.v1");
    assert.equal(presentationCapability(plugins[1]), "image-viewer.v1");
    assert.equal(presentationCapability(plugins[2]), "sync-provider.v1");
    assert.equal(plugins[2].capabilities.length, 0);
  });
});
