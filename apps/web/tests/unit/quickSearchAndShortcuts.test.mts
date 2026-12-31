import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_SHORTCUT_ACTIONS,
  DEFAULT_SHORTCUT_BINDINGS,
  findShortcutConflicts,
  formatShortcutDisplay,
  formatShortcutKey,
  matchCloseOrReturnShortcut,
  matchShortcut,
  normalizeShortcutString
} from "../../src/features/shortcuts/shortcutBindings.ts";
import {
  filterQuickSearchFolders,
  splitHighlightMatches,
  type QuickSearchFolderCandidate
} from "../../src/features/library/quickSearchModel.ts";

function keyEvent(overrides: Partial<KeyboardEvent>): KeyboardEvent {
  return {
    altKey: false,
    ctrlKey: false,
    key: "",
    metaKey: false,
    shiftKey: false,
    ...overrides
  } as KeyboardEvent;
}

describe("quick search, operational shortcuts, and Backspace close/return shortcuts", () => {
  it("registers Ctrl+Shift+F for quickSearch and Backspace for closeOrReturnSecondary", () => {
    assert.equal(DEFAULT_SHORTCUT_BINDINGS.quickSearch, "Ctrl+Shift+F");
    assert.equal(DEFAULT_SHORTCUT_BINDINGS.closeOrReturnSecondary, "Backspace");
    assert.equal(normalizeShortcutString("ctrl+shift+f"), "Ctrl+Shift+F");
    assert.equal(normalizeShortcutString("backspace"), "Backspace");

    assert.equal(
      matchShortcut(
        keyEvent({ ctrlKey: true, shiftKey: true, key: "f" }),
        DEFAULT_SHORTCUT_BINDINGS,
        "quickSearch"
      ),
      true
    );
    assert.equal(
      matchCloseOrReturnShortcut(keyEvent({ key: "Escape" }), DEFAULT_SHORTCUT_BINDINGS),
      true
    );
    assert.equal(
      matchCloseOrReturnShortcut(keyEvent({ key: "Backspace" }), DEFAULT_SHORTCUT_BINDINGS),
      true
    );
    assert.equal(
      matchCloseOrReturnShortcut(keyEvent({ key: "Backspace" }), DEFAULT_SHORTCUT_BINDINGS, {
        allowSecondary: false
      }),
      false
    );
  });

  it("registers all operational shortcuts with zero default collisions and normalizes special keys", () => {
    assert.equal(DEFAULT_SHORTCUT_ACTIONS.length, 27);
    assert.deepEqual(findShortcutConflicts(DEFAULT_SHORTCUT_BINDINGS), {});
    assert.equal(DEFAULT_SHORTCUT_BINDINGS.videoToggleFullscreen, "F11");

    assert.equal(
      matchShortcut(keyEvent({ key: "d" }), DEFAULT_SHORTCUT_BINDINGS, "previewPreviousFrame"),
      true
    );
    assert.equal(
      matchShortcut(keyEvent({ key: "f" }), DEFAULT_SHORTCUT_BINDINGS, "previewNextFrame"),
      true
    );

    assert.equal(normalizeShortcutString("space"), "Space");
    assert.equal(normalizeShortcutString("ctrl+0"), "Ctrl+0");
    assert.equal(normalizeShortcutString("ctrl+1"), "Ctrl+1");
    assert.equal(normalizeShortcutString("ctrl+,"), "Ctrl+,");
    assert.equal(normalizeShortcutString("alt+["), "Alt+[");
    assert.equal(normalizeShortcutString("alt+]"), "Alt+]");

    assert.equal(formatShortcutKey("Escape"), "Esc");
    assert.equal(formatShortcutKey("ArrowRight"), "→");
    assert.equal(formatShortcutDisplay("Ctrl+Shift+F"), "Ctrl+Shift+F");
    assert.equal(formatShortcutDisplay("Alt+ArrowLeft"), "Alt+←");

    assert.equal(
      matchShortcut(
        keyEvent({ key: " " }),
        DEFAULT_SHORTCUT_BINDINGS,
        "videoTogglePlayback"
      ),
      true
    );
    assert.equal(
      matchShortcut(
        keyEvent({ ctrlKey: true, key: "," }),
        DEFAULT_SHORTCUT_BINDINGS,
        "openSettings"
      ),
      true
    );
    assert.equal(
      matchShortcut(
        keyEvent({ altKey: true, key: "ArrowRight" }),
        DEFAULT_SHORTCUT_BINDINGS,
        "expandFolderRecursive"
      ),
      true
    );
    assert.equal(
      matchShortcut(
        keyEvent({ ctrlKey: true, shiftKey: true, key: "S" }),
        DEFAULT_SHORTCUT_BINDINGS,
        "toggleSubfolderContents"
      ),
      true
    );
  });

  it("ranks folder matches by exact/prefix relevance and highlights matching tokens", () => {
    const folders: QuickSearchFolderCandidate[] = [
      {
        key: "folder:1",
        kind: "folder",
        rootId: 1,
        folderId: 1,
        name: "My Design References",
        subtitle: "Library / References",
        fileCount: 12
      },
      {
        key: "folder:2",
        kind: "folder",
        rootId: 1,
        folderId: 2,
        name: "Design",
        subtitle: "Library",
        fileCount: 40
      },
      {
        key: "folder:3",
        kind: "folder",
        rootId: 1,
        folderId: 3,
        name: "Design Systems",
        subtitle: "Library",
        fileCount: 8
      }
    ];

    const matched = filterQuickSearchFolders(folders, "design");
    assert.deepEqual(
      matched.map((item) => item.name),
      ["Design", "Design Systems", "My Design References"]
    );

    assert.deepEqual(splitHighlightMatches("Design Systems", "sys"), [
      { text: "Design ", matched: false },
      { text: "Sys", matched: true },
      { text: "tems", matched: false }
    ]);
  });
});
