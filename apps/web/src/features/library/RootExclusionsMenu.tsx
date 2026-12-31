import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  RootExcludedDirectoryRecord,
  RootExclusionCandidateRecord,
  RootRecord
} from "@mangoo/core-client";
import { canPickNativeFolder, pickNativeFolder } from "../../core/desktop";
import type { LibraryState } from "../../core/useLibraryData";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderX,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  X
} from "../../design/icons";
import { AnchoredOverlay, OverlayMenuItem, OverlayMenuList } from "../../design/overlays";
import { libraryOperationError } from "./libraryOperationError";

interface RootExclusionsMenuProps {
  anchor: HTMLElement;
  root: RootRecord;
  activeLibraryId: string | null;
  library: LibraryState;
  onClose: () => void;
  open?: boolean;
}

function parentRelativePathOf(path: string | null): string | null {
  if (!path) return null;
  const normalized = path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const index = normalized.lastIndexOf("/");
  return index > 0 ? normalized.slice(0, index) : null;
}

export function RootExclusionsMenu({
  anchor,
  root,
  activeLibraryId,
  library,
  onClose,
  open = true
}: RootExclusionsMenuProps) {
  const [items, setItems] = useState<RootExcludedDirectoryRecord[]>([]);
  const [candidates, setCandidates] = useState<RootExclusionCandidateRecord[]>([]);
  const [browseParent, setBrowseParent] = useState<string | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [loading, setLoading] = useState(true);
  const [candidatesLoading, setCandidatesLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [candidateAttempt, setCandidateAttempt] = useState(0);

  const pendingRef = useRef(false);
  const pickingRef = useRef(false);
  const lifetimeRef = useRef(0);

  useEffect(() => {
    if (!open) return undefined;
    const token = ++lifetimeRef.current;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void library
      .listRootExclusions(root.id, controller.signal)
      .then((list) => {
        if (token !== lifetimeRef.current) return;
        setItems(list);
      })
      .catch((cause: unknown) => {
        if (token === lifetimeRef.current && !controller.signal.aborted) {
          setError(libraryOperationError(cause));
        }
      })
      .finally(() => {
        if (token === lifetimeRef.current) {
          setLoading(false);
        }
      });
    return () => {
      lifetimeRef.current += 1;
      controller.abort();
    };
  }, [attempt, library.listRootExclusions, open, root.id]);

  useEffect(() => {
    if (!open) return undefined;
    const controller = new AbortController();
    let cancelled = false;
    setCandidatesLoading(true);
    void library
      .listRootExclusionCandidates(root.id, browseParent, controller.signal)
      .then((list) => {
        if (cancelled) return;
        setCandidates(list);
      })
      .catch((cause: unknown) => {
        if (!cancelled && !controller.signal.aborted) {
          setCandidates([]);
          setError((current) => current ?? libraryOperationError(cause));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setCandidatesLoading(false);
        }
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [browseParent, candidateAttempt, library.listRootExclusionCandidates, open, root.id]);

  const runAddExclusion = useCallback(
    async (rawPath: string) => {
      const trimmed = rawPath.trim();
      if (!trimmed || pendingRef.current) return;
      const token = lifetimeRef.current;
      pendingRef.current = true;
      setBusy(true);
      setError(null);
      setStatusNote(null);
      try {
        const result = await library.addRootExclusion(root.id, { path: trimmed });
        if (token !== lifetimeRef.current) return;
        setItems(result.items);
        setPathInput("");
        setCandidateAttempt((value) => value + 1);
        setStatusNote(
          result.retiredFiles > 0 || result.retiredFolders > 0
            ? `已排除「${result.item.relativePath}」`
            : `已添加排除规则「${result.item.relativePath}」`
        );
      } catch (cause) {
        if (token === lifetimeRef.current) {
          setError(libraryOperationError(cause));
        }
      } finally {
        pendingRef.current = false;
        if (token === lifetimeRef.current) {
          setBusy(false);
        }
      }
    },
    [library, root.id]
  );

  const handlePickNativeFolder = useCallback(async () => {
    if (!activeLibraryId || pendingRef.current || pickingRef.current) return;
    pickingRef.current = true;
    setError(null);
    let picked: string | null = null;
    try {
      picked = await pickNativeFolder({
        libraryUuid: activeLibraryId,
        rootUuid: null,
        mode: "exclude-directory",
        suggestedPath: root.path,
        dialogTitle: "选择要排除的目录"
      });
    } catch (cause) {
      setError(libraryOperationError(cause));
    } finally {
      pickingRef.current = false;
    }
    if (picked) {
      await runAddExclusion(picked);
    }
  }, [activeLibraryId, root.path, runAddExclusion]);

  const handleRemove = useCallback(
    async (exclusionId: number) => {
      if (pendingRef.current) return;
      const token = lifetimeRef.current;
      pendingRef.current = true;
      setBusy(true);
      setError(null);
      setStatusNote(null);
      try {
        const result = await library.removeRootExclusion(root.id, exclusionId);
        if (token !== lifetimeRef.current) return;
        setItems(result.items);
        setCandidateAttempt((value) => value + 1);
        setStatusNote(
          result.rescanQueued
            ? `已取消排除「${result.removed.relativePath}」并开始重新扫描`
            : `已移除排除规则「${result.removed.relativePath}」`
        );
      } catch (cause) {
        if (token === lifetimeRef.current) {
          setError(libraryOperationError(cause));
        }
      } finally {
        pendingRef.current = false;
        if (token === lifetimeRef.current) {
          setBusy(false);
        }
      }
    },
    [library, root.id]
  );

  const filteredCandidates = useMemo(() => {
    const query = pathInput.trim().toLowerCase().replace(/\\/g, "/");
    if (!query) return candidates;
    return candidates.filter(
      (candidate) =>
        candidate.name.toLowerCase().includes(query) ||
        candidate.relativePath.toLowerCase().includes(query)
    );
  }, [candidates, pathInput]);

  const nativePickerAvailable = canPickNativeFolder() && Boolean(activeLibraryId);

  return (
    <AnchoredOverlay
      anchor={anchor}
      ariaLabel="排除目录管理"
      busy={busy}
      className="context-menu root-exclusions-menu"
      fitToViewport
      id="root-exclusions-menu"
      isDismissLocked={() => pickingRef.current || pendingRef.current}
      onDismiss={onClose}
      open={open}
      parentId="context-menu-root"
      placement="right-start"
      preferredWidth={324}
      restoreFocusTarget={anchor}
      role="group"
      rootId="context-menu"
      surfaceRole="nested"
    >
      <OverlayMenuList
        ariaLabel="排除目录管理"
        className="root-exclusions-content"
        onKeyDown={(event) => {
          if (
            event.key === "ArrowLeft" &&
            !pendingRef.current &&
            !pickingRef.current &&
            !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
          ) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <div className="root-exclusions-head">
          <span className="root-exclusions-title">
            <FolderX aria-hidden="true" size={14} />
            <span>排除目录</span>
          </span>
          {items.length > 0 ? (
            <span className="root-exclusions-count">{items.length} 项</span>
          ) : null}
        </div>

        <div className="root-exclusions-controls">
          {nativePickerAvailable ? (
            <OverlayMenuItem
              className="root-exclusions-picker"
              disabled={busy}
              icon={<FolderOpen aria-hidden="true" size={14} />}
              onClick={() => void handlePickNativeFolder()}
            >
              选择要排除的目录…
            </OverlayMenuItem>
          ) : null}

          <div className="root-exclusions-form">
            <span
              className="overlay-field-control root-exclusions-field"
              data-has-value={pathInput ? "true" : undefined}
            >
              <Search aria-hidden="true" className="root-exclusions-input-icon" size={13} />
              <input
                aria-label="输入要排除的相对目录路径"
                className="root-exclusions-input"
                data-pointer-glow="off"
                disabled={busy}
                onChange={(event) => setPathInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.stopPropagation();
                    void runAddExclusion(pathInput);
                  } else if (event.key !== "Escape") {
                    event.stopPropagation();
                  }
                }}
                placeholder="输入相对路径或筛选，如 .moon"
                type="text"
                value={pathInput}
              />
              {pathInput ? (
                <button
                  aria-label="清空输入"
                  className="root-exclusions-input-clear"
                  data-pointer-glow="off"
                  disabled={busy}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => setPathInput("")}
                  type="button"
                >
                  <X aria-hidden="true" size={11} />
                </button>
              ) : null}
            </span>
            <button
              aria-label="添加排除目录"
              className="root-exclusions-add"
              data-pointer-glow="off"
              data-tooltip="添加排除路径"
              disabled={busy || !pathInput.trim()}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void runAddExclusion(pathInput)}
              type="button"
            >
              <Plus aria-hidden="true" size={14} />
            </button>
          </div>
        </div>

        <div className="root-exclusions-section" aria-label="子目录快速选择" role="group">
          <div className="root-exclusions-section-head">
            <span className="root-exclusions-section-title">快速排除子目录</span>
            {browseParent ? (
              <button
                className="root-exclusions-back"
                data-pointer-glow="off"
                data-tooltip={`返回上一级（当前：${browseParent}）`}
                disabled={busy || candidatesLoading}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setBrowseParent(parentRelativePathOf(browseParent))}
                type="button"
              >
                <ChevronLeft aria-hidden="true" size={11} />
                <span>{browseParent}</span>
              </button>
            ) : null}
          </div>
          {candidatesLoading ? (
            <div className="root-exclusions-empty">
              <Loader2 aria-hidden="true" className="root-exclusions-spinner" size={12} />
              <span>正在读取子目录…</span>
            </div>
          ) : filteredCandidates.length > 0 ? (
            <div className="root-exclusions-candidates">
              {filteredCandidates.map((candidate) => (
                <div
                  className="root-exclusions-candidate-row"
                  data-interactive-pointer-owner={!busy && !candidate.excluded ? "true" : undefined}
                  data-pointer-glow={candidate.excluded ? "off" : undefined}
                  key={candidate.relativePath}
                >
                  <button
                    className="root-exclusions-candidate-pick"
                    data-excluded={candidate.excluded ? "true" : undefined}
                    data-tooltip={
                      candidate.excluded
                        ? undefined
                        : `点击排除：${candidate.relativePath}`
                    }
                    disabled={busy || candidate.excluded}
                    onClick={() => void runAddExclusion(candidate.relativePath)}
                    type="button"
                  >
                    <Folder aria-hidden="true" className="root-exclusions-row-icon" size={13} />
                    <span className="root-exclusions-path">{candidate.name}</span>
                  </button>
                  {candidate.excluded ? (
                    <span className="root-exclusions-trailing-slot" aria-hidden="true">
                      <Check className="root-exclusions-checked" size={13} />
                    </span>
                  ) : candidate.hasChildren ? (
                    <button
                      aria-label={`进入 ${candidate.relativePath} 查看下级目录`}
                      className="root-exclusions-drill"
                      data-tooltip="查看下级目录"
                      disabled={busy}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        setPathInput("");
                        setBrowseParent(candidate.relativePath);
                      }}
                      type="button"
                    >
                      <ChevronRight aria-hidden="true" size={12} />
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          ) : (
            <div className="root-exclusions-empty">
              {pathInput.trim() ? "无匹配子目录，回车可直接排除输入路径" : "当前目录下没有可选子目录"}
            </div>
          )}
        </div>

        <div className="root-exclusions-section" aria-label="已排除目录" role="group">
          <div className="root-exclusions-section-head">
            <span className="root-exclusions-section-title">已排除目录</span>
            <span className="root-exclusions-section-hint">不显示且不扫描</span>
          </div>
          {loading ? (
            <div className="root-exclusions-empty">
              <Loader2 aria-hidden="true" className="root-exclusions-spinner" size={12} />
              <span>正在读取排除列表…</span>
            </div>
          ) : items.length > 0 ? (
            <div className="root-exclusions-list">
              {items.map((item) => (
                <div className="root-exclusions-item" key={item.id}>
                  <FolderX aria-hidden="true" className="root-exclusions-row-icon" size={13} />
                  <span
                    className="root-exclusions-path"
                    data-tooltip={item.relativePath}
                    data-tooltip-when="overflow"
                  >
                    {item.relativePath}
                  </span>
                  {!item.existsOnDisk ? (
                    <span
                      className="root-exclusions-missing-badge"
                      data-tooltip="该目录当前在磁盘上不存在"
                    >
                      不存在
                    </span>
                  ) : null}
                  <button
                    aria-label={`取消排除 ${item.relativePath}`}
                    className="root-exclusions-remove"
                    data-tooltip="取消排除并重新扫描"
                    disabled={busy}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => void handleRemove(item.id)}
                    type="button"
                  >
                    <X aria-hidden="true" size={12} />
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div className="root-exclusions-empty">尚未排除任何目录</div>
          )}
        </div>

        {statusNote ? <div className="root-exclusions-note">{statusNote}</div> : null}

        {error ? (
          <div className="root-exclusions-error-block">
            <div className="root-exclusions-error" role="alert">
              {error}
            </div>
            {loading ? null : (
              <OverlayMenuItem
                disabled={busy}
                icon={<RefreshCw aria-hidden="true" size={13} />}
                onClick={() => {
                  setError(null);
                  setAttempt((value) => value + 1);
                  setCandidateAttempt((value) => value + 1);
                }}
              >
                重新加载
              </OverlayMenuItem>
            )}
          </div>
        ) : null}
      </OverlayMenuList>
    </AnchoredOverlay>
  );
}
