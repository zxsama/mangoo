import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { NotebookNote, NoteRequestOptions } from "@mangoo/core-client";
import { createCoreClient, icons, LiquidGlassButton, ModalSurface, OverlayDialogActions, OverlayDialogBody, OverlayDialogHeader, OverlayInlineStatus } from "@mangoo/web/plugin-host";
import "./noteConflictDialog.css";

export interface NoteConflictDialogProps {
  local: NotebookNote;
  options: NoteRequestOptions;
  onResolve: (keepDraft: boolean, expectedRemoteRevision: number) => Promise<void>;
  onClose: () => void;
}

export function NoteConflictDialog({ local, options, onResolve, onClose }: NoteConflictDialogProps) {
  const id = useId();
  const [remote, setRemote] = useState<NotebookNote | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const pendingRef = useRef(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const { libraryId, contextRevision } = options;

  useEffect(() => {
    let active = true;
    const abort = new AbortController();
    setLoading(true); setRemote(null);
    void createCoreClient().getNote(local.id, { libraryId, contextRevision, signal: abort.signal })
      .then(note => { if (active) { setRemote(note); setError(""); } })
      .catch(() => { if (active) setError("无法读取资料库版本。本机编辑仍保留，请重试读取后再比较。"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; abort.abort(); };
  }, [local.id, libraryId, contextRevision, reload]);

  const dismiss = useCallback(() => { if (!pendingRef.current) onClose(); }, [onClose]);
  const resolve = async (keepDraft: boolean) => {
    if (pendingRef.current || loading || !remote) return;
    pendingRef.current = true; setPending(true); setError("");
    try {
      await onResolve(keepDraft, remote.revision);
      onClose();
    } catch {
      setRemote(null);
      setError("处理未完成，本机编辑仍保留。资料库版本可能已更新，请重新读取、比较后再选择。");
    } finally { pendingRef.current = false; setPending(false); }
  };

  return <ModalSurface id={id} rootId="file-operation" open busy={pending}
    ariaLabelledBy={`${id}-title`} ariaDescribedBy={`${id}-description`}
    className="file-operation-dialog notebook-conflict-dialog" initialFocusRef={cancelRef} onDismiss={dismiss}>
    <OverlayDialogHeader title="比较笔记版本" titleId={`${id}-title`} descriptionId={`${id}-description`}
      description="另一处已保存更新。请选择要保留的正文，或暂时保留两份版本。" />
    <OverlayDialogBody>
      {error ? <OverlayInlineStatus tone="error">{error}</OverlayInlineStatus> : null}
      <div className="notebook-conflict-columns">
        <NoteVersion note={local} label="本机编辑" local />
        {remote ? <NoteVersion note={remote} label="资料库版本" /> : <section className="notebook-conflict-version" aria-label="资料库版本">
          <h3>资料库版本</h3>
          <p role="status">{loading ? "正在读取最新版本…" : "重新读取后可查看并选择版本。"}</p>
          {!loading ? <button type="button" className="nb-icon" aria-label="重新读取" title="重新读取" disabled={pending}
            onClick={() => setReload(value => value + 1)}><icons.RefreshCw size={15} aria-hidden="true" /></button> : null}
        </section>}
      </div>
    </OverlayDialogBody>
    <OverlayDialogActions>
      <LiquidGlassButton ref={cancelRef} type="button" className="overlay-dialog-button" disabled={pending} onClick={dismiss}><span data-button-content>暂不处理</span></LiquidGlassButton>
      {pending && <span role="status">正在处理…</span>}
      <LiquidGlassButton type="button" className="overlay-dialog-button" disabled={loading || pending || !remote} onClick={() => void resolve(true)}><span data-button-content>保留本机编辑</span></LiquidGlassButton>
      <LiquidGlassButton type="button" className="overlay-dialog-button" disabled={loading || pending || !remote} onClick={() => void resolve(false)}><span data-button-content>使用资料库版本</span></LiquidGlassButton>
    </OverlayDialogActions>
  </ModalSurface>;
}

function NoteVersion({ note, label, local = false }: { note: NotebookNote; label: string; local?: boolean }) {
  return <section className="notebook-conflict-version" aria-label={label}>
    <h3>{label}</h3>
    <strong className="notebook-conflict-title">{note.title || "无标题"}</strong>
    <p className="notebook-conflict-meta">{local ? "上次保存" : "保存时间"}：{new Date(note.updatedAt).toLocaleString()} · 版本 {note.revision}</p>
    <p className="notebook-conflict-meta">{local ? "包含尚未保存的编辑 · " : ""}{note.format === "html" ? "HTML 源码" : "Markdown 正文"}</p>
    <pre className="notebook-conflict-text" tabIndex={0} aria-label={`${label}正文`}>{note.markdown || "（正文为空）"}</pre>
  </section>;
}
