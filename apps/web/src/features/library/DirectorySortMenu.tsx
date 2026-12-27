import { Fragment, useEffect, useRef, useState } from "react";
import type { DirectorySortRule, DirectorySortState } from "@mangoo/core-client";
import { AnchoredOverlay, OverlayMenuItem, OverlayMenuList } from "../../design/overlays";
import { Check, Info, Loader2, RefreshCw, RotateCcw } from "../../design/icons";
import {
  SortAscGlyph,
  SortDescGlyph,
  SortSubtreeAscGlyph,
  SortSubtreeDescGlyph
} from "../../design/layoutModeGlyphs";
import type { DirectorySortTarget, LibraryState } from "../../core/useLibraryData";
import { libraryOperationError } from "./libraryOperationError";

const SORT_GROUPS = [
  {
    recursive: false,
    items: [
      { order: "name_asc" as const, label: "名称升序（当前层级）" },
      { order: "name_desc" as const, label: "名称降序（当前层级）" }
    ]
  },
  {
    recursive: true,
    items: [
      { order: "name_asc" as const, label: "名称升序（全部）" },
      { order: "name_desc" as const, label: "名称降序（全部）" }
    ]
  }
] as const;

/** The menu keeps failed drafts visible. Core owns inheritance and page order. */
export function DirectorySortMenu({ anchor, target, library, onClose, onComplete, open = true }: {
  anchor: HTMLElement;
  target: DirectorySortTarget;
  library: LibraryState;
  onClose: () => void;
  onComplete?: () => void;
  open?: boolean;
}) {
  const [state, setState] = useState<DirectorySortState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const lastRule = useRef<DirectorySortRule | null>(null);
  const lifetime = useRef(0);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!open) return undefined;
    const token = ++lifetime.current;
    const controller = new AbortController();
    setLoading(true); setError(null);
    void library.getDirectorySort(target, controller.signal).then((value) => {
      if (token !== lifetime.current) return;
      setState(value);
    }).catch((cause: unknown) => {
      if (token === lifetime.current && !controller.signal.aborted) setError(libraryOperationError(cause));
    }).finally(() => { if (token === lifetime.current) setLoading(false); });
    return () => { lifetime.current += 1; controller.abort(); };
  }, [attempt, library.getDirectorySort, open, target.kind, target.id]);
  async function save(rule: DirectorySortRule | null) {
    if (pending.current || loading) return;
    const token = lifetime.current;
    lastRule.current = rule;
    pending.current = true; setBusy(true); setError(null);
    try {
      const value = await library.updateDirectorySort(target, rule);
      if (token !== lifetime.current) return;
      setState(value);
      pending.current = false;
      setBusy(false);
      (onComplete ?? onClose)();
      return;
    } catch (cause) {
      if (token === lifetime.current) setError(libraryOperationError(cause));
    } finally {
      pending.current = false;
      if (token === lifetime.current) setBusy(false);
    }
  }
  const activeRecursive = Boolean(state?.explicitRule?.recursive);
  const statusLabel = state
    ? state.explicitRule
      ? state.explicitRule.order === "manual"
        ? "当前目录规则：手动排序（选择排序将覆盖）"
        : state.explicitRule.recursive
          ? "当前目录规则：全部子文件夹"
          : "当前目录规则：仅当前层级"
      : state.source
        ? "继承上级目录排序"
        : "默认：名称降序"
    : null;
  return <AnchoredOverlay anchor={anchor} ariaLabel="文件夹排序" id="directory-sort-menu" className="context-menu"
    rootId="context-menu" parentId="context-menu-root" open={open} placement="right-start"
    preferredWidth={248} onDismiss={onClose} busy={busy} isDismissLocked={() => pending.current}
    restoreFocusTarget={anchor} role="group">
    <OverlayMenuList ariaLabel="文件夹排序" onKeyDown={(event) => {
      if (event.key === "ArrowLeft" && !pending.current) { event.preventDefault(); event.stopPropagation(); onClose(); }
    }}>
      {loading ? <OverlayMenuItem disabled icon={<Loader2 aria-hidden="true" size={14} />}>正在读取排序…</OverlayMenuItem> : null}
      {SORT_GROUPS.map((group, groupIndex) => (
        <Fragment key={group.recursive ? "all" : "current"}>
          {groupIndex > 0 ? <div className="overlay-menu-separator" role="separator" /> : null}
          {group.items.map(({ order, label }) => {
            const checked = Boolean(state && state.effectiveOrder === order && activeRecursive === group.recursive);
            const SortGlyph = group.recursive
              ? order === "name_asc"
                ? SortSubtreeAscGlyph
                : SortSubtreeDescGlyph
              : order === "name_asc"
                ? SortAscGlyph
                : SortDescGlyph;
            return (
              <OverlayMenuItem
                key={`${order}:${group.recursive ? "all" : "current"}`}
                role="menuitemradio"
                checked={checked}
                selected={checked}
                icon={<SortGlyph size={14} />}
                shortcut={checked ? <Check aria-hidden="true" size={14} /> : undefined}
                disabled={loading || busy || !state}
                onClick={() => void save({ order, recursive: group.recursive })}
              >
                {label}
              </OverlayMenuItem>
            );
          })}
        </Fragment>
      ))}
      <div className="overlay-menu-separator" role="separator" />
      <OverlayMenuItem
        disabled={loading || busy || !state?.explicitRule}
        icon={<RotateCcw aria-hidden="true" size={14} />}
        onClick={() => void save(null)}
      >
        恢复继承 / 默认
      </OverlayMenuItem>
      {statusLabel ? <OverlayMenuItem disabled icon={<Info aria-hidden="true" size={14} />}>{statusLabel}</OverlayMenuItem> : null}
      {busy ? <OverlayMenuItem disabled icon={<Loader2 aria-hidden="true" size={14} />}>正在保存…</OverlayMenuItem> : null}
      {error ? <>
        <div role="alert">{error}</div>
        <OverlayMenuItem
          disabled={busy}
          icon={<RefreshCw aria-hidden="true" size={14} />}
          onClick={() => {
            if (!state) setAttempt((value) => value + 1);
            else void save(lastRule.current);
          }}
        >
          重试
        </OverlayMenuItem>
      </> : null}
    </OverlayMenuList>
  </AnchoredOverlay>;
}
