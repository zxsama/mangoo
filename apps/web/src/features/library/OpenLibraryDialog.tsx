import { useEffect, useRef, useState, type RefObject } from "react";
import { getDesktopBridge, openExistingLibrary, pickNativeFolder } from "../../core/desktop";
import { LiquidGlassButton } from "../../design/liquid-glass";
import { openFolderSyncPanel } from "../plugins/pluginPanelNavigation";
import { Database, FolderOpen, RefreshCw } from "../../design/icons";
import { ModalSurface, OverlayDialogActions, OverlayDialogBody, OverlayDialogHeader, OverlayField } from "../../design/overlays";
import { libraryOperationError } from "./libraryOperationError";

type OpeningAction = "folder" | "catalog" | "opening" | "sync";

export function OpenLibraryDialog({ open, onClose, onOpened, onFailure, restoreFocusRef }: {
  open: boolean;
  onClose: () => void;
  onOpened: () => void;
  onFailure: (cause: unknown) => void;
  restoreFocusRef: RefObject<HTMLElement | null>;
}) {
  const [path, setPath] = useState("");
  const [operation, setOperation] = useState<OpeningAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const pending = useRef(false);
  const busy = operation !== null;
  const canPick = Boolean(getDesktopBridge()?.pickFolder);
  const chooseCatalog = getDesktopBridge()?.chooseCatalog;

  useEffect(() => {
    generation.current += 1;
    pending.current = false;
    setOperation(null);
    setError(null);
    setPath("");
    return () => { generation.current += 1; };
  }, [open]);

  useEffect(() => {
    if (!open || busy || !error) return;
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.closest(".overlay-field")?.querySelector('[role="alert"]')?.scrollIntoView({ block: "nearest" });
  }, [open, busy, error]);

  async function run(operation: OpeningAction) {
    if (!open || pending.current || (operation === "opening" && !path.trim())) return;
    pending.current = true;
    setOperation(operation);
    setError(null);
    const owner = generation.current;
    try {
      if (operation === "sync") {
        if (!await openFolderSyncPanel()) throw new Error("插件窗口未打开");
        if (owner === generation.current) onOpened();
        return;
      }
      let selectedPath = path.trim().replace(/^"(.+)"$/, "$1");
      if (operation !== "opening") {
        const picked = operation === "folder" ? await pickNativeFolder() : await chooseCatalog?.();
        if (owner !== generation.current) return;
        if (!picked) return;
        selectedPath = picked;
        setPath(picked);
        setOperation("opening");
      }
      if (/\.sqlite$/i.test(selectedPath) && !/(^|[\\/])catalog\.sqlite$/i.test(selectedPath)) {
        setError("请选择 Mangoo 资源库中的 catalog.sqlite 文件。");
        return;
      }
      await openExistingLibrary(selectedPath);
      if (owner !== generation.current) return;
      onOpened();
    } catch (cause) {
      if (owner !== generation.current) return;
      if (operation === "sync") {
        setError("未能打开插件窗口。请在插件中选择「Syncthing 文件夹同步」。");
        return;
      }
      setError(libraryOperationError(cause));
      onFailure(cause);
    } finally {
      if (owner === generation.current) { pending.current = false; setOperation(null); }
    }
  }

  return <ModalSurface ariaLabelledBy="library-open-title" busy={busy} className="library-operation-dialog library-open-dialog" id="library-open-dialog" initialFocusRef={inputRef} onDismiss={() => { if (!pending.current) onClose(); }} open={open} restoreFocusRef={restoreFocusRef} rootId="managed-library">
    <OverlayDialogHeader title="打开已有资源库" titleId="library-open-title" />
    <form onSubmit={(event) => { event.preventDefault(); void run("opening"); }}>
      <OverlayDialogBody data-overlay-scroll-container>
        <p className="library-open-guidance" id="library-open-help">指向资源库文件夹、其中的 Database 目录或 catalog.sqlite 文件。{canPick ? "选择后会直接打开，也可以粘贴路径。" : "请输入服务器上的完整路径。"}</p>
        {canPick ? <div className="library-open-pickers">
          <LiquidGlassButton disabled={busy} onClick={() => void run("folder")}><FolderOpen aria-hidden="true" size={18} />选择文件夹…</LiquidGlassButton>
          {chooseCatalog && <LiquidGlassButton disabled={busy} onClick={() => void run("catalog")}><Database aria-hidden="true" size={18} />选择数据库文件…</LiquidGlassButton>}
        </div> : null}
        <OverlayField aria-describedby="library-open-help" autoComplete="off" disabled={busy} error={error} inputRef={inputRef} label={canPick ? "资源库路径" : "服务器上的资源库数据库目录"} onChange={(event) => { setPath(event.target.value); setError(null); }} placeholder={canPick ? "粘贴文件夹或数据库文件路径" : "/srv/Mangoo/Libraries/…"} title={path || undefined} value={path} />
        <div className="library-open-restore">
          <LiquidGlassButton disabled={busy} onClick={() => void run("sync")} type="button">
            <RefreshCw aria-hidden="true" size={15} />从同步目录恢复…
          </LiquidGlassButton>
        </div>
      </OverlayDialogBody>
      <OverlayDialogActions>
        {busy ? <span role="status">{(operation === "opening" || operation === "sync") ? "正在打开…" : "正在选择…"}</span> : null}
        <LiquidGlassButton disabled={busy} onClick={onClose} type="button">取消</LiquidGlassButton>
        <LiquidGlassButton disabled={busy || !path.trim()} tone="primary" type="submit">打开资源库</LiquidGlassButton>
      </OverlayDialogActions>
    </form>
  </ModalSurface>;
}
