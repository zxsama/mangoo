import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { Check } from "../../design/icons";
import { LiquidGlassButton } from "../../design/liquid-glass";
import {
  ModalSurface,
  OverlayDialogActions,
  OverlayDialogBody,
  OverlayDialogHeader,
  OverlayField,
  OverlayInlineStatus,
} from "../../design/overlays";
import "./deleteConfirm.css";

export interface DeleteConfirmProps {
  open: boolean;
  /** True when permanent (skip recycle bin). */
  permanent: boolean;
  fileCount: number;
  folderCount: number;
  busy?: boolean;
  serverError?: string | null;
  onCancel: () => void;
  onConfirm: (permanent: boolean) => void;
  onPermanentChange?: (permanent: boolean) => void;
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
  onPermanentChange,
  restoreFocusRef,
}: DeleteConfirmProps) {
  const total = fileCount + folderCount;
  const checkboxId = useId();
  const [localPermanent, setLocalPermanent] = useState(permanent);
  const [confirmText, setConfirmText] = useState("");
  const confirmInputRef = useRef<HTMLInputElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const initialFocusRef = useRef<HTMLElement | null>(null);

  const effectivePermanent = onPermanentChange ? permanent : localPermanent;
  const effectivePermanentRef = useRef(effectivePermanent);
  effectivePermanentRef.current = effectivePermanent;
  const previousPermanentRef = useRef(effectivePermanent);

  const setConfirmInputRef = useCallback((node: HTMLInputElement | null) => {
    confirmInputRef.current = node;
    if (effectivePermanentRef.current) {
      initialFocusRef.current = node;
    }
  }, []);

  const setCancelButtonRef = useCallback((node: HTMLButtonElement | null) => {
    cancelButtonRef.current = node;
    if (!effectivePermanentRef.current) {
      initialFocusRef.current = node;
    }
  }, []);

  useLayoutEffect(() => {
    initialFocusRef.current = effectivePermanent
      ? confirmInputRef.current
      : cancelButtonRef.current;
  }, [effectivePermanent, open]);

  useEffect(() => {
    setLocalPermanent(permanent);
  }, [open, permanent]);

  useEffect(() => {
    if (!open) return;
    setConfirmText("");
  }, [open, effectivePermanent]);

  useEffect(() => {
    if (open && effectivePermanent && !previousPermanentRef.current) {
      confirmInputRef.current?.focus();
    }
    previousPermanentRef.current = effectivePermanent;
  }, [effectivePermanent, open]);

  const expected = String(total);
  const matches = confirmText.trim() === expected;
  const canConfirm = !busy && total > 0 && (!effectivePermanent || matches);
  const description = effectivePermanent
    ? `${summarize(fileCount, folderCount)}，此操作无法撤销。`
    : summarize(fileCount, folderCount);

  const handlePermanentChange = (next: boolean) => {
    if (busy) return;
    setConfirmText("");
    setLocalPermanent(next);
    onPermanentChange?.(next);
  };

  return (
    <ModalSurface
      ariaDescribedBy="delete-dialog-description"
      ariaLabelledBy="delete-dialog-title"
      busy={busy}
      className="file-operation-dialog"
      id="delete-dialog"
      initialFocusRef={initialFocusRef}
      onDismiss={onCancel}
      open={open}
      restoreFocusRef={restoreFocusRef}
      role="alertdialog"
      rootId="file-operation"
    >
      <OverlayDialogHeader
        description={description}
        descriptionId="delete-dialog-description"
        title={effectivePermanent ? "永久删除" : "移入回收站"}
        titleId="delete-dialog-title"
      />
      <OverlayDialogBody>
        <p className="overlay-dialog-text">
          {effectivePermanent
            ? "将跳过 Windows 回收站，直接从磁盘永久删除。"
            : "选中的内容将移入 Windows 回收站，可在回收站中还原。"}
        </p>

        <div className="delete-confirm-mode-group">
          <label
            aria-disabled={busy || undefined}
            className="delete-confirm-permanent-toggle"
            data-checked={effectivePermanent ? "true" : "false"}
            data-disabled={busy ? "true" : undefined}
            data-interactive-pointer-owner="true"
            htmlFor={checkboxId}
          >
            <input
              checked={effectivePermanent}
              className="delete-confirm-permanent-input"
              data-pointer-glow="off"
              disabled={busy}
              id={checkboxId}
              onChange={(event) => handlePermanentChange(event.target.checked)}
              type="checkbox"
            />
            <span aria-hidden="true" className="delete-confirm-permanent-indicator">
              <Check className="delete-confirm-permanent-check" size={11} weight="bold" />
            </span>
            <span className="delete-confirm-permanent-label">
              永久删除（跳过回收站，无法恢复）
            </span>
          </label>

          <div
            aria-hidden={!effectivePermanent}
            className="delete-confirm-permanent-section"
            data-expanded={effectivePermanent ? "true" : "false"}
          >
            <div className="delete-confirm-permanent-inner">
              <div className="delete-confirm-permanent-content">
                <p className="overlay-dialog-text">
                  请输入 <code className="overlay-dialog-code">{expected}</code>{" "}
                  以确认永久删除。
                </p>
                <OverlayField
                  autoComplete="off"
                  disabled={busy || !effectivePermanent}
                  inputRef={setConfirmInputRef}
                  label="输入项目数量"
                  onChange={(event) => setConfirmText(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && canConfirm) {
                      event.preventDefault();
                      onConfirm(effectivePermanent);
                    }
                  }}
                  tabIndex={effectivePermanent ? undefined : -1}
                  type="text"
                  value={confirmText}
                />
              </div>
            </div>
          </div>
        </div>

        {serverError ? (
          <OverlayInlineStatus tone="error">{serverError}</OverlayInlineStatus>
        ) : null}

        <OverlayDialogActions>
          <LiquidGlassButton
            className="overlay-dialog-button"
            disabled={busy}
            onClick={onCancel}
            ref={setCancelButtonRef}
            type="button"
          >
            取消
          </LiquidGlassButton>
          <LiquidGlassButton
            className={`overlay-dialog-button ${
              effectivePermanent
                ? "overlay-dialog-button-danger"
                : "overlay-dialog-button-primary"
            }`}
            disabled={!canConfirm}
            onClick={() => onConfirm(effectivePermanent)}
            tone={effectivePermanent ? "danger" : "primary"}
            type="button"
          >
            {busy
              ? effectivePermanent
                ? "正在删除…"
                : "正在移入回收站…"
              : effectivePermanent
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
