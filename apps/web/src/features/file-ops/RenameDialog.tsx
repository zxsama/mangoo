import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { fileNameError } from "./fileName";
import { LiquidGlassButton } from "../../design/liquid-glass";
import {
  ModalSurface,
  OverlayDialogActions,
  OverlayDialogBody,
  OverlayDialogHeader,
  OverlayField,
} from "../../design/overlays";

export interface RenameDialogProps {
  open: boolean;
  kind: "file" | "folder";
  currentName: string;
  busy?: boolean;
  serverError?: string | null;
  onCancel: () => void;
  onSubmit: (newName: string) => void;
  restoreFocusRef?: RefObject<HTMLElement | null>;
}

export function RenameDialog({
  open,
  kind,
  currentName,
  busy = false,
  serverError = null,
  onCancel,
  onSubmit,
  restoreFocusRef,
}: RenameDialogProps) {
  const [value, setValue] = useState(currentName);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const initialSelectionPendingRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    setValue(currentName);
  }, [currentName, open]);

  useEffect(() => {
    if (!open) return;
    initialSelectionPendingRef.current = true;
  }, [currentName, kind, open]);

  const selectInitialValue = () => {
    if (!initialSelectionPendingRef.current) return;
    initialSelectionPendingRef.current = false;
    window.requestAnimationFrame(() => {
      const node = inputRef.current;
      if (!node) return;
      if (kind === "file") {
        const dot = currentName.lastIndexOf(".");
        if (dot > 0) node.setSelectionRange(0, dot);
        else node.select();
      } else {
        node.select();
      }
    });
  };

  const clientError = useMemo(() => fileNameError(value.trim()), [value]);
  const trimmed = value.trim();
  const unchanged = trimmed === currentName;
  const canSubmit = !busy && !clientError && !unchanged;
  const displayedError = clientError ?? serverError;

  return (
    <ModalSurface
      ariaLabelledBy="rename-dialog-title"
      busy={busy}
      className="file-operation-dialog"
      id="rename-dialog"
      initialFocusRef={inputRef}
      onDismiss={onCancel}
      open={open}
      restoreFocusRef={restoreFocusRef}
      rootId="file-operation"
    >
      <OverlayDialogHeader
        title={kind === "folder" ? "重命名文件夹" : "重命名文件"}
        titleId="rename-dialog-title"
      />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!canSubmit) return;
          onSubmit(trimmed);
        }}
      >
        <OverlayDialogBody>
          <OverlayField
            autoComplete="off"
            disabled={busy}
            error={displayedError}
            inputRef={inputRef}
            label="新名称"
            onChange={(event) => setValue(event.target.value)}
            onFocus={selectInitialValue}
            type="text"
            value={value}
          />
          <OverlayDialogActions>
            <LiquidGlassButton
              className="overlay-dialog-button"
              disabled={busy}
              onClick={onCancel}
              type="button"
            >
              取消
            </LiquidGlassButton>
            <LiquidGlassButton
              className="overlay-dialog-button overlay-dialog-button-primary"
              disabled={!canSubmit}
              tone="primary"
              type="submit"
            >
              {busy ? "正在重命名…" : "重命名"}
            </LiquidGlassButton>
          </OverlayDialogActions>
        </OverlayDialogBody>
      </form>
    </ModalSurface>
  );
}
