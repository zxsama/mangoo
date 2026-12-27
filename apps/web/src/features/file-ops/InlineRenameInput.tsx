import { useEffect, useMemo, useRef, useState } from "react";
import { fileNameError } from "./fileName";
import type { FileOpsTarget } from "./useFileOps";

export type InlineRenameSurface = "grid" | "sidebar";
export type InlineRenameVariant = "grid" | "list" | "tree" | "cover";

export interface InlineRenameSession {
  target: Extract<FileOpsTarget, { kind: "file" | "folder" }>;
  surface: InlineRenameSurface;
  busy: boolean;
  serverError: string | null;
  onSubmit: (newName: string) => void;
  onCancel: () => void;
}

export interface InlineRenameInputProps {
  kind: "file" | "folder";
  currentName: string;
  busy?: boolean;
  serverError?: string | null;
  variant?: InlineRenameVariant;
  onCancel: () => void;
  onSubmit: (newName: string) => void;
}

function selectInitialRenameRange(
  node: HTMLInputElement,
  kind: "file" | "folder",
  currentName: string
) {
  if (kind === "file") {
    const dot = currentName.lastIndexOf(".");
    if (dot > 0) {
      node.setSelectionRange(0, dot);
      return;
    }
  }
  node.select();
}

export function InlineRenameInput({
  kind,
  currentName,
  busy = false,
  serverError = null,
  variant = "grid",
  onCancel,
  onSubmit
}: InlineRenameInputProps) {
  const [value, setValue] = useState(currentName);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const finishedRef = useRef(false);
  const blurArmedRef = useRef(false);

  useEffect(() => {
    setValue(currentName);
    finishedRef.current = false;
  }, [currentName]);

  useEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    blurArmedRef.current = false;
    node.focus({ preventScroll: true });
    selectInitialRenameRange(node, kind, currentName);

    let innerFrame = 0;
    const outerFrame = window.requestAnimationFrame(() => {
      innerFrame = window.requestAnimationFrame(() => {
        const current = inputRef.current;
        if (current && document.activeElement !== current) {
          current.focus({ preventScroll: true });
          selectInitialRenameRange(current, kind, currentName);
        }
        blurArmedRef.current = true;
      });
    });

    return () => {
      window.cancelAnimationFrame(outerFrame);
      if (innerFrame) {
        window.cancelAnimationFrame(innerFrame);
      }
    };
  }, [currentName, kind]);

  useEffect(() => {
    if (!serverError || busy) return;
    finishedRef.current = false;
    const node = inputRef.current;
    if (!node) return;
    node.focus({ preventScroll: true });
    node.select();
  }, [busy, serverError]);

  const trimmed = value.trim();
  const clientError = useMemo(() => fileNameError(trimmed), [trimmed]);
  const unchanged = trimmed === currentName;
  const displayedError = clientError ?? serverError;

  const cancel = () => {
    if (busy || finishedRef.current) return;
    finishedRef.current = true;
    onCancel();
  };

  const commit = () => {
    if (busy || finishedRef.current) return;
    if (unchanged) {
      finishedRef.current = true;
      onCancel();
      return;
    }
    if (clientError) {
      return;
    }
    finishedRef.current = true;
    onSubmit(trimmed);
  };

  return (
    <span
      className={`inline-rename-wrap inline-rename-wrap--${variant}`}
      data-busy={busy ? "true" : undefined}
      data-inline-rename="true"
      data-invalid={displayedError ? "true" : undefined}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <span className={`inline-rename-field inline-rename-field--${variant}`}>
        <input
          aria-invalid={displayedError ? true : undefined}
          aria-label={kind === "folder" ? "重命名文件夹" : "重命名文件"}
          autoComplete="off"
          className={`inline-rename-input inline-rename-input--${variant}`}
          data-pointer-glow="off"
          disabled={busy}
          onBlur={() => {
            if (!blurArmedRef.current || busy || finishedRef.current) return;
            if (unchanged || clientError) {
              cancel();
            } else {
              commit();
            }
          }}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.nativeEvent.isComposing || event.keyCode === 229) {
              return;
            }
            if (event.key === "Enter") {
              event.preventDefault();
              commit();
            } else if (event.key === "Escape") {
              event.preventDefault();
              cancel();
            }
          }}
          ref={inputRef}
          spellCheck={false}
          title={displayedError ?? undefined}
          type="text"
          value={value}
        />
      </span>
      {displayedError ? (
        <span className="inline-rename-error" role="alert">
          {displayedError}
        </span>
      ) : null}
    </span>
  );
}
