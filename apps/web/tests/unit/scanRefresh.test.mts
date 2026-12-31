import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decideRootScanRefresh,
  resolveTreeFileCountSpinnerState,
  scanTargets,
  type ScanRefreshTask
} from "../../src/core/scanRefresh.ts";

function task(
  id: number,
  kind: string,
  rootId: number | null,
  status: string
): ScanRefreshTask {
  return { id, kind, rootId, status };
}

describe("scanTargets", () => {
  it("keeps thumbnail generation and root cleanup out of folder scan feedback", () => {
    const result = scanTargets([task(1, "thumbnail", 1, "running"), task(2, "root_purge", 2, "pending")], {});
    assert.equal(result.scanActive, false);
  });

  it("includes ancestors and descendants of scanned folders without affecting siblings", () => {
    const targets = scanTargets([
      task(1, "root_scan", 5, "running"),
      { ...task(2, "interactive_folder_scan", 1, "pending"), folderId: 3 }
    ], {
      1: [{ id: 2 }, { id: 7 }],
      2: [{ id: 3 }, { id: 8 }],
      3: [{ id: 4 }],
      4: [{ id: 6 }]
    });
    assert.equal(targets.scanActive, true);
    assert.deepEqual(targets.scanningRootIds, new Set([5]));
    assert.deepEqual(targets.scanningFolderIds, new Set([1, 2, 3, 4, 6]));
    assert.deepEqual(targets.runningInteractiveFolderIds, new Set());
  });

  it("tracks only actively running interactive folder scans and their ancestors, excluding pending tasks and descendants", () => {
    const targets = scanTargets([
      task(1, "root_scan", 5, "running"),
      { ...task(2, "interactive_folder_scan", 1, "pending"), folderId: 7 },
      { ...task(3, "interactive_folder_scan", 1, "running"), folderId: 3 }
    ], {
      1: [{ id: 2 }, { id: 7 }],
      2: [{ id: 3 }, { id: 8 }],
      3: [{ id: 4 }],
      4: [{ id: 6 }]
    });
    assert.deepEqual(targets.runningInteractiveFolderIds, new Set([1, 2, 3]));
  });
});

describe("resolveTreeFileCountSpinnerState", () => {
  it("does not spin on an empty folder in an already-scanned root even while a background rescan counts", () => {
    assert.equal(
      resolveTreeFileCountSpinnerState({
        count: 0,
        useInventory: true,
        countingFiles: true,
        loading: false,
        pending: false
      }),
      false
    );
  });

  it("spins on an empty folder while its initial scan or running interactive scan is pending", () => {
    assert.equal(
      resolveTreeFileCountSpinnerState({
        count: 0,
        useInventory: false,
        countingFiles: false,
        loading: false,
        pending: true
      }),
      true
    );
    assert.equal(
      resolveTreeFileCountSpinnerState({
        count: 0,
        useInventory: true,
        countingFiles: true,
        loading: false,
        pending: true
      }),
      true
    );
  });

  it("shows known non-zero counts without spinning unless actively counting a pending scope", () => {
    assert.equal(
      resolveTreeFileCountSpinnerState({
        count: 42,
        useInventory: false,
        countingFiles: false,
        loading: false,
        pending: true
      }),
      false
    );
  });
});

describe("decideRootScanRefresh", () => {
  it("refreshes the roots list when a NON-selected root scan finishes", () => {
    // The regression: adding new folders while viewing another root left the new
    // folders' sidebar counts stuck at 0 and their trees unexpandable, because
    // only the selected root's scan triggered a refresh.
    const previous = new Map([[10, "running"]]);
    const tasks = [task(10, "root_scan", 5, "succeeded")];

    const decision = decideRootScanRefresh(tasks, previous, /* selectedRootId */ 2);

    assert.equal(decision.reloadLibrary, false);
    assert.equal(decision.refreshRootsList, true);
  });

  it("reloads the whole library when the SELECTED root scan finishes", () => {
    const previous = new Map([[10, "running"]]);
    const tasks = [task(10, "root_scan", 2, "succeeded")];

    const decision = decideRootScanRefresh(tasks, previous, 2);

    assert.equal(decision.reloadLibrary, true);
    // A full reload subsumes the lightweight roots refresh.
    assert.equal(decision.refreshRootsList, false);
  });

  it("prefers a full reload when both the selected and another root finish", () => {
    const previous = new Map([
      [10, "running"],
      [11, "running"]
    ]);
    const tasks = [
      task(10, "root_scan", 5, "succeeded"),
      task(11, "root_scan", 2, "succeeded")
    ];

    const decision = decideRootScanRefresh(tasks, previous, 2);

    assert.equal(decision.reloadLibrary, true);
  });

  it("does nothing when a root scan has not changed status", () => {
    const previous = new Map([[10, "succeeded"]]);
    const tasks = [task(10, "root_scan", 5, "succeeded")];

    const decision = decideRootScanRefresh(tasks, previous, 2);

    assert.equal(decision.reloadLibrary, false);
    assert.equal(decision.refreshRootsList, false);
  });

  it("ignores a scan first observed already-succeeded (no prior status)", () => {
    // No prior status means the first poll; loadLibrary already fetched fresh
    // roots on mount, so re-refreshing on every initial task load is wasteful.
    const previous = new Map<number, string>();
    const tasks = [task(10, "root_scan", 5, "succeeded")];

    const decision = decideRootScanRefresh(tasks, previous, 2);

    assert.equal(decision.refreshRootsList, false);
  });

  it("ignores non-root_scan task transitions", () => {
    const previous = new Map([
      [10, "running"],
      [11, "running"]
    ]);
    const tasks = [
      task(10, "thumbnail", 5, "succeeded"),
      task(11, "interactive_folder_scan", 5, "succeeded")
    ];

    const decision = decideRootScanRefresh(tasks, previous, 2);

    assert.equal(decision.reloadLibrary, false);
    assert.equal(decision.refreshRootsList, false);
  });
});
