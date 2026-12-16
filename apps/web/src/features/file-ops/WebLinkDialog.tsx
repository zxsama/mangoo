import { useEffect, useRef, useState, type RefObject } from "react";
import type { CreateWebLinkRequest, WebLinkCreated } from "@mangoo/core-client";
import { LiquidGlassButton } from "../../design/liquid-glass";
import {
  ModalSurface,
  OverlayDialogActions,
  OverlayDialogBody,
  OverlayDialogHeader,
  OverlayField,
  OverlayInlineStatus
} from "../../design/overlays";
import { webAddress } from "../preview/documentSource";
import { fileNameError } from "./fileName";

export interface WebLinkTarget {
  folder: string;
  save: (link: CreateWebLinkRequest) => Promise<WebLinkCreated>;
}

export function WebLinkDialog({
  target,
  onClose,
  restoreFocusRef
}: {
  target: WebLinkTarget | null;
  onClose: () => void;
  restoreFocusRef: RefObject<HTMLElement | null>;
}) {
  const addressRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const [input, setInput] = useState("");
  const [title, setTitle] = useState<string | null>(null);
  const owner = useRef(target);
  owner.current = target;

  useEffect(() => {
    pending.current = false;
    setBusy(false);
    setError("");
    setSaved("");
    setInput("");
    setTitle(null);
  }, [target]);

  const address = webAddress(input);
  const suggested = address ? new URL(address).hostname.replace(/^www\./, "").replace(/[:[\]]/g, "-") : "";
  const name = (title ?? suggested)
    .trim()
    .replace(/\.url$/i, "")
    .trim();
  const nameError =
    title !== null || name ? fileNameError(name) || (name.length > 251 ? "文件名最多 251 个字符" : null) : null;
  const canSubmit = !!address && !!name && !nameError && !busy;
  async function submit() {
    if (!target || pending.current || !canSubmit || !address || saved) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await target.save({ name, address });
      if (owner.current !== target) return;
      if (result.fileId === null) setSaved(result.name);
      else onClose();
    } catch (cause) {
      if (owner.current === target) {
        setError(cause instanceof Error ? cause.message : "链接保存失败，请重试。");
        window.requestAnimationFrame(() => {
          if (owner.current === target) nameRef.current?.select();
        });
      }
    } finally {
      if (owner.current === target) {
        pending.current = false;
        setBusy(false);
      }
    }
  }

  return (
    <ModalSurface
      id="web-link-dialog"
      rootId="file-operation"
      className="file-operation-dialog"
      open={!!target}
      initialFocusRef={addressRef}
      restoreFocusRef={restoreFocusRef}
      busy={busy}
      onDismiss={() => {
        if (!pending.current) onClose();
      }}
      ariaLabelledBy="web-link-title"
      ariaDescribedBy="web-link-location"
    >
      <OverlayDialogHeader
        title="添加网页链接"
        titleId="web-link-title"
        descriptionId="web-link-location"
        description={target && <span title={target.folder}>保存到「{target.folder}」</span>}
      />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <OverlayDialogBody>
          {saved ? (
            <p className="overlay-dialog-text">
              已保存「{saved}」。文件列表正在更新，稍后仍未显示时可重新扫描目录。
            </p>
          ) : (
            <>
              <OverlayField
                id="web-link-address"
                inputRef={addressRef}
                label="网页地址"
                autoComplete="off"
                spellCheck={false}
                inputMode="url"
                disabled={busy}
                value={input}
                placeholder="https://example.org"
                error={input.trim() && !address ? "请输入完整的 HTTP 或 HTTPS 地址，请勿包含账号或密码。" : null}
                onChange={(event) => {
                  setInput(event.target.value);
                  setError("");
                }}
              />
              <OverlayField
                id="web-link-name"
                inputRef={nameRef}
                label="文件名（自动添加 .url）"
                disabled={busy}
                value={title ?? suggested}
                placeholder="默认使用网站域名"
                error={nameError}
                autoComplete="off"
                onChange={(event) => {
                  setTitle(event.target.value);
                  setError("");
                }}
              />
              {error && <OverlayInlineStatus tone="error">{error}</OverlayInlineStatus>}
            </>
          )}
          <OverlayDialogActions>
            <LiquidGlassButton type="button" disabled={busy} onClick={onClose}>
              {saved ? "关闭" : "取消"}
            </LiquidGlassButton>
            {!saved && (
              <LiquidGlassButton type="submit" disabled={!canSubmit} tone="primary">
                {busy ? "正在保存…" : "保存链接"}
              </LiquidGlassButton>
            )}
          </OverlayDialogActions>
        </OverlayDialogBody>
      </form>
    </ModalSurface>
  );
}
