import { useEffect, useRef, useState, type RefObject } from "react";
import { LiquidGlassButton } from "../../design/liquid-glass";
import {
  ModalSurface,
  OverlayDialogActions,
  OverlayDialogBody,
  OverlayDialogHeader,
  OverlayField,
  OverlayInlineStatus,
} from "../../design/overlays";

export interface DeleteConfirmProps {
  open: boolean;
  /** True when permanent (skip recycle bin). */
  permanent: boolean;
  fileCount: number;
  folderCount: number;
  busy?: boolean;
  serverError?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
  restoreFocusRef?: RefObject<HTMLElement | null>;
}

export function DeleteConfirm({
  open,
  permanent,
  fileCount,
  folderCount,
  busy = false,
  serverError = null,
  onCancel,
  onConfirm,
  restoreFocusRef,
}: DeleteConfirmProps) {
  const total = fileCount + folderCount;
  const [confirmText, setConfirmText] = useState("");
  const confirmInputRef = useRef<HTMLInputElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setConfirmText("");
  }, [open, permanent]);

  const expected = String(total);
  const matches = confirmText.trim() === expected;
  const canConfirm = !busy && total > 0 && (!permanent || matches);
  const description = permanent
    ? `${summarize(fileCount, folderCount)}，此操作无法撤销。`
    : summarize(fileCount, folderCount);

  return (
    <ModalSurface
      ariaDescribedBy="delete-dialog-description"
      ariaLabelledBy="delete-dialog-title"
      busy={busy}
      className="file-operation-dialog"
      id="delete-dialog"
      initialFocusRef={permanent ? confirmInputRef : cancelButtonRef}
      onDismiss={onCancel}
      open={open}
      restoreFocusRef={restoreFocusRef}
      role="alertdialog"
      rootId="file-operation"
    >
      <OverlayDialogHeader
        description={description}
        descriptionId="delete-dialog-description"
        title={permanent ? "永久删除" : "移入回收站"}
        titleId="delete-dialog-title"
      />
      <OverlayDialogBody>
        {permanent ? (
          <>
            <p className="overlay-dialog-text">
              选中的内容将从磁盘永久删除。请输入
              <code className="overlay-dialog-code">{expected}</code> 确认。
            </p>
            <OverlayField
              autoComplete="off"
              disabled={busy}
              inputRef={confirmInputRef}
              label="输入项目数量"
              onChange={(event) => setConfirmText(event.target.value)}
              type="text"
              value={confirmText}
            />
          </>
        ) : (
          <p className="overlay-dialog-text">
            选中的内容将移入 Windows 回收站，可在回收站中还原。
          </p>
        )}

        {serverError ? (
          <OverlayInlineStatus tone="error">{serverError}</OverlayInlineStatus>
        ) : null}

        <OverlayDialogActions>
          <LiquidGlassButton
            className="overlay-dialog-button"
            disabled={busy}
            onClick={onCancel}
            ref={cancelButtonRef}
            type="button"
          >
            取消
          </LiquidGlassButton>
          <LiquidGlassButton
            className={`overlay-dialog-button ${
              permanent
                ? "overlay-dialog-button-danger"
                : "overlay-dialog-button-primary"
            }`}
            disabled={!canConfirm}
            onClick={onConfirm}
            tone={permanent ? "danger" : "primary"}
            type="button"
          >
            {busy
              ? permanent
                ? "正在删除…"
                : "正在移入回收站…"
              : permanent
                ? "永久删除"
                : "移入回收站"}
          </LiquidGlassButton>
        </OverlayDialogActions>
      </OverlayDialogBody>
    </ModalSurface>
  );
}

function summarize(fileCount: number, folderCount: number): string {
  const parts: string[] = [];
  if (fileCount > 0) parts.push(`${fileCount} 个文件`);
  if (folderCount > 0) parts.push(`${folderCount} 个文件夹`);
  return parts.length > 0 ? parts.join("、") : "未选择项目";
}
