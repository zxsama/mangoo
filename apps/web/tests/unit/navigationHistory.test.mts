import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import {
  createEmptyNavigationHistory,
  emptyNavigationSearchState,
  initializeNavigationHistory,
  normalizeHistoryEntry,
  pruneNavigationHistory,
  pushNavigationHistory,
  stepNavigationHistory,
  updateCurrentNavigationEntry,
  type NavigationHistoryEntry
} from "../../src/core/navigationHistory.ts";

function makeEntry(
  overrides: Partial<NavigationHistoryEntry> & { rootId: number; folderId: number | null }
): NavigationHistoryEntry {
  return {
    rootId: overrides.rootId,
    folderId: overrides.folderId,
    hasChildren: overrides.hasChildren,
    showChildFolderContents: overrides.showChildFolderContents ?? false,
    search: overrides.search ?? emptyNavigationSearchState("name_asc"),
    selectedMediaId: overrides.selectedMediaId ?? null,
    previewOpen: overrides.previewOpen ?? false
  };
}

describe("navigationHistory", () => {
  test("canonicalizes root null folderId to rootFolderId to avoid duplicate entries", () => {
    const roots = [{ id: 1, rootFolderId: 100 }];
    let history = createEmptyNavigationHistory();
    history = initializeNavigationHistory(
      history,
      normalizeHistoryEntry(makeEntry({ rootId: 1, folderId: null }), roots)
    );
    history = pushNavigationHistory(
      history,
      normalizeHistoryEntry(makeEntry({ rootId: 1, folderId: 100 }), roots)
    );
    assert.equal(history.entries.length, 1);
    assert.equal(history.entries[0]?.folderId, 100);
    assert.equal(history.index, 0);
  });

  test("handles rapid push, back, forward, and truncates forward stack on new branch", () => {
    let history = createEmptyNavigationHistory();
    history = pushNavigationHistory(history, makeEntry({ rootId: 1, folderId: 10 }));
    history = pushNavigationHistory(history, makeEntry({ rootId: 1, folderId: 20 }));
    history = pushNavigationHistory(history, makeEntry({ rootId: 1, folderId: 30 }));
    assert.equal(history.index, 2);

    const back1 = stepNavigationHistory(history, -1);
    assert.ok(back1);
    assert.equal(back1.entry.folderId, 20);

    const back2 = stepNavigationHistory(back1.history, -1);
    assert.ok(back2);
    assert.equal(back2.entry.folderId, 10);
    assert.equal(stepNavigationHistory(back2.history, -1), null);

    const fwd1 = stepNavigationHistory(back2.history, 1);
    assert.ok(fwd1);
    assert.equal(fwd1.entry.folderId, 20);

    const branched = pushNavigationHistory(fwd1.history, makeEntry({ rootId: 1, folderId: 40 }));
    assert.deepEqual(
      branched.entries.map((entry) => entry.folderId),
      [10, 20, 40]
    );
    assert.equal(branched.index, 2);
  });

  test("prunes deleted folders without destroying valid forward entries", () => {
    let history = createEmptyNavigationHistory();
    history = pushNavigationHistory(history, makeEntry({ rootId: 1, folderId: 10 }));
    history = pushNavigationHistory(history, makeEntry({ rootId: 1, folderId: 20 }));
    history = pushNavigationHistory(history, makeEntry({ rootId: 1, folderId: 30 }));
    history = pushNavigationHistory(history, makeEntry({ rootId: 1, folderId: 40 }));
    // Stand on folder 20, with 30 and 40 in forward stack
    history = stepNavigationHistory(stepNavigationHistory(history, -1)!.history, -1)!.history;
    assert.equal(history.entries[history.index]?.folderId, 20);

    // Delete folder 20 and 30 — folder 40 MUST remain reachable via Forward!
    const pruned = pruneNavigationHistory(
      history,
      (entry) => entry.folderId !== 20 && entry.folderId !== 30
    );
    assert.deepEqual(
      pruned.entries.map((entry) => entry.folderId),
      [10, 40]
    );
    assert.equal(pruned.index, 0);
    const fwd = stepNavigationHistory(pruned, 1);
    assert.ok(fwd);
    assert.equal(fwd.entry.folderId, 40);
  });

  test("tracks search filters, showChildFolderContents, and preview enter/exit distinctly", () => {
    let history = createEmptyNavigationHistory();
    history = pushNavigationHistory(history, makeEntry({ rootId: 1, folderId: 10 }));
    history = pushNavigationHistory(
      history,
      makeEntry({ rootId: 1, folderId: 10, showChildFolderContents: true })
    );
    history = pushNavigationHistory(
      history,
      makeEntry({
        rootId: 1,
        folderId: 10,
        showChildFolderContents: true,
        search: { ...emptyNavigationSearchState("name_asc"), q: "dragon" }
      })
    );
    history = pushNavigationHistory(
      history,
      makeEntry({
        rootId: 1,
        folderId: 10,
        showChildFolderContents: true,
        search: { ...emptyNavigationSearchState("name_asc"), q: "dragon" },
        selectedMediaId: 501,
        previewOpen: true
      })
    );
    assert.equal(history.entries.length, 4);
    const backToGrid = stepNavigationHistory(history, -1);
    assert.ok(backToGrid);
    assert.equal(backToGrid.entry.previewOpen, false);
    assert.equal(backToGrid.entry.search.q, "dragon");

    const updatedSelection = updateCurrentNavigationEntry(backToGrid.history, {
      selectedMediaId: 502
    });
    assert.equal(updatedSelection.entries[updatedSelection.index]?.selectedMediaId, 502);
  });
});
