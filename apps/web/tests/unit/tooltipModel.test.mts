import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  extractTrailingShortcutFromTitle,
  formatTooltipKeyToken,
  parseShortcutChips,
  resolveTooltipContent,
  resolveTooltipPosition,
  shouldSuppressRedundantTooltip
} from "../../src/design/overlays/tooltipModel.ts";

describe("tooltipModel", () => {
  test("formats key tokens and parses multi-chord shortcut strings cleanly", () => {
    assert.equal(formatTooltipKeyToken("ArrowLeft"), "←");
    assert.equal(formatTooltipKeyToken("Escape"), "Esc");
    assert.equal(formatTooltipKeyToken("空格"), "Space");
    assert.equal(formatTooltipKeyToken("f2"), "F2");

    assert.deepEqual(parseShortcutChips("Ctrl+Shift+F"), [["Ctrl", "Shift", "F"]]);
    assert.deepEqual(parseShortcutChips("D / F"), [["D"], ["F"]]);
    assert.deepEqual(parseShortcutChips("Ctrl++"), [["Ctrl", "+"]]);
    assert.deepEqual(parseShortcutChips("Ctrl+/"), [["Ctrl", "/"]]);
    assert.deepEqual(parseShortcutChips("Ctrl+=; Ctrl+-"), [
      ["Ctrl", "="],
      ["Ctrl", "-"]
    ]);
    // Deduplicates repeated shortcuts.
    assert.deepEqual(parseShortcutChips("Esc / Escape"), [["Esc"]]);
  });

  test("extracts genuine trailing shortcuts while ignoring non-shortcut parentheticals", () => {
    assert.deepEqual(extractTrailingShortcutFromTitle("Hide sidebars (Tab)"), {
      text: "Hide sidebars",
      shortcuts: [["Tab"]]
    });
    assert.deepEqual(extractTrailingShortcutFromTitle("查找 (Ctrl+F)"), {
      text: "查找",
      shortcuts: [["Ctrl", "F"]]
    });
    assert.deepEqual(extractTrailingShortcutFromTitle("上一帧（D）"), {
      text: "上一帧",
      shortcuts: [["D"]]
    });
    assert.deepEqual(extractTrailingShortcutFromTitle("暂停（空格）"), {
      text: "暂停",
      shortcuts: [["Space"]]
    });

    // Non-shortcut parentheticals stay intact as tooltip prose.
    for (const label of [
      "大小 (0 B)",
      "实际大小 (1:1)",
      "循环播放：开（点击取消循环）",
      "Work (B)",
      "数据库（Core 主机）"
    ]) {
      assert.deepEqual(extractTrailingShortcutFromTitle(label), {
        text: label,
        shortcuts: []
      });
    }
  });

  test("resolves live shortcut actions and deduplicates against trailing title hints", () => {
    const bindings: Record<string, string> = {
      toggleSidebars: "Tab",
      previewPreviousFrame: "D",
      previewNextFrame: "F"
    };
    const resolveShortcut = (id: string) => bindings[id] ?? null;

    assert.deepEqual(
      resolveTooltipContent({
        titleAttr: "Hide sidebars (Tab)",
        shortcutActionAttr: "toggleSidebars",
        resolveShortcut
      }),
      {
        text: "Hide sidebars",
        shortcuts: [["Tab"]]
      }
    );

    assert.deepEqual(
      resolveTooltipContent({
        tooltipAttr: "逐帧调整",
        shortcutActionAttr: "previewPreviousFrame previewNextFrame",
        resolveShortcut
      }),
      {
        text: "逐帧调整",
        shortcuts: [["D"], ["F"]]
      }
    );

    assert.equal(resolveTooltipContent({ titleAttr: "   " }), null);
  });

  test("flips and clamps tooltip coordinates within the viewport", () => {
    const viewport = { width: 1280, height: 720 };
    const size = { width: 160, height: 32 };

    // Anchor near top titlebar flips automatically to bottom.
    const fromTopBar = resolveTooltipPosition(
      { left: 20, top: 6, right: 52, bottom: 36, width: 32, height: 30 },
      size,
      viewport,
      "auto"
    );
    assert.equal(fromTopBar.placement, "bottom");
    assert.equal(fromTopBar.left, 10); // Clamped to left gutter.
    assert.equal(fromTopBar.top, 44);

    // Anchor in lower workspace defaults cleanly to top.
    const fromLower = resolveTooltipPosition(
      { left: 600, top: 640, right: 640, bottom: 670, width: 40, height: 30 },
      size,
      viewport,
      "auto"
    );
    assert.equal(fromLower.placement, "top");
    assert.equal(fromLower.left, 540);
    assert.equal(fromLower.top, 600);

    // Anchor near right edge clamps inside right gutter.
    const fromRightEdge = resolveTooltipPosition(
      { left: 1240, top: 300, right: 1272, bottom: 330, width: 32, height: 30 },
      size,
      viewport,
      "top"
    );
    assert.equal(fromRightEdge.left, 1110);
  });

  test("suppresses redundant plain title tooltips when visible text is already fully shown", () => {
    assert.equal(
      shouldSuppressRedundantTooltip({
        content: { text: "素材目录", shortcuts: [] },
        hasExplicitTooltip: false,
        visibleText: "  素材目录 ",
        isOverflowing: false,
        overflowOnly: false
      }),
      true
    );

    // Keeps tooltip when text is actually truncated/overflowing.
    assert.equal(
      shouldSuppressRedundantTooltip({
        content: { text: "很长的文件夹名称", shortcuts: [] },
        hasExplicitTooltip: false,
        visibleText: "很长的文件夹名称",
        isOverflowing: true,
        overflowOnly: false
      }),
      false
    );

    // Never suppresses icon-only buttons, shortcuts, or explicit data-tooltip hints.
    assert.equal(
      shouldSuppressRedundantTooltip({
        content: { text: "筛选文件", shortcuts: [] },
        hasExplicitTooltip: false,
        visibleText: "",
        isOverflowing: false,
        overflowOnly: false
      }),
      false
    );
    assert.equal(
      shouldSuppressRedundantTooltip({
        content: { text: "全局搜索", shortcuts: [["Ctrl", "K"]] },
        hasExplicitTooltip: false,
        visibleText: "全局搜索",
        isOverflowing: false,
        overflowOnly: false
      }),
      false
    );
    assert.equal(
      shouldSuppressRedundantTooltip({
        content: { text: ".moon", shortcuts: [] },
        hasExplicitTooltip: true,
        visibleText: ".moon",
        isOverflowing: false,
        overflowOnly: true
      }),
      true
    );
    assert.equal(
      shouldSuppressRedundantTooltip({
        content: { text: "a/b/c/very/long/path", shortcuts: [] },
        hasExplicitTooltip: true,
        visibleText: "a/b/c/very/long/path",
        isOverflowing: true,
        overflowOnly: true
      }),
      false
    );
  });
});
