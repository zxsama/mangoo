import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { REMOVE_ROOT_CONFIRM } from "../../src/core/removeRootConfirm.ts";

const switcherSource = readFileSync(
  new URL("../../src/features/library/LibrarySwitcher.tsx", import.meta.url),
  "utf8",
);

describe("REMOVE_ROOT_CONFIRM", () => {
  it("names the permanently-lost data types and reassures about disk files", () => {
    assert.match(REMOVE_ROOT_CONFIRM.body, /评分/);
    assert.match(REMOVE_ROOT_CONFIRM.body, /标签/);
    assert.match(REMOVE_ROOT_CONFIRM.body, /备注/);
    assert.match(REMOVE_ROOT_CONFIRM.body, /自定义缩略图/);
    assert.match(REMOVE_ROOT_CONFIRM.body, /永久丢失|无法恢复/);
    assert.match(REMOVE_ROOT_CONFIRM.body, /磁盘.*不受影响|原文件不受影响/);
    assert.equal(REMOVE_ROOT_CONFIRM.confirmLabel, "移除");
    assert.equal(REMOVE_ROOT_CONFIRM.cancelLabel, "取消");
    assert.equal(REMOVE_ROOT_CONFIRM.title("我的图库"), "从库移除「我的图库」?");
  });

  it("keeps cancellation inside the library root and initially focuses it", () => {
    assert.match(switcherSource, /<ModalSurface[^]*initialFocusRef=\{cancelRef\}/);
    assert.match(switcherSource, /busy=\{pending\}/);
    assert.match(switcherSource, /const dialogId = rootId === "library" \? "library-remove-confirm" : "folder-remove-confirm"/);
    assert.match(switcherSource, /<ModalSurface[^]*?className="library-remove-confirm"[^]*?id=\{dialogId\}[^]*?open=\{name !== null\}/);
    assert.match(switcherSource, /<RootRemovalDialog\s+name=\{removeTarget\?\.name \?\? null\}\s+pending=\{removePending\}/);
    assert.doesNotMatch(switcherSource, /removeTarget && \(\s*<RootRemovalDialog/);
    assert.match(switcherSource, /<RootRemovalDialog[^]*?rootId="library"[^]*?if \(removePendingRef.current === null\) dispatch\(\{ type: "cancel-remove" \}\)/);
    assert.match(switcherSource, /restoreFocusRef=\{removeTriggerRef\}/);

    const dialogActions = switcherSource.match(
      /<OverlayDialogActions>([^]*?)<\/OverlayDialogActions>/,
    )?.[1];
    assert.ok(dialogActions);
    assert.match(
      dialogActions,
      /<LiquidGlassButton[^]*?disabled=\{pending\}[^]*?onClick=\{onCancel\}[^]*?ref=\{cancelRef\}/,
    );
    assert.doesNotMatch(dialogActions, /onClose/);
  });
});
