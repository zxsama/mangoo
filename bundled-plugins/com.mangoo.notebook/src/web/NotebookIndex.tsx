import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent } from "react";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import type { NotebookTree, NoteRequestOptions, NoteSummary } from "@mangoo/core-client";
import { CoreApiError, createCoreClient, icons, identityThemeColor, materialIconBounds, pointOverlayAnchor, type AppIcon, type OverlayAnchor } from "@mangoo/web/plugin-host";
import { canMoveItem, flattenNotebook, folderScopes, indexNotebook, moveDestinations, notebookFilename, type TreeItem } from "./notebookTree";
import type { NotebookNotice } from "./notebookNotifications";
import { NotebookAddMenu, type NotebookAddCommands } from "./NotebookAddMenu";
import { NotebookAppearanceEditor, NotebookItemGlyph, notebookFolderColor } from "./NotebookAppearance";
import "./notebookTree.css";

interface TreeProps {
  rows: NoteSummary[];
  noteCount: number;
  canAdd: boolean;
  addCommands: NotebookAddCommands;
  selected?: string;
  busy: boolean;
  emptyMessage?: string;
  choose: (id: string) => void;
  tree: NotebookTree;
  folderId: string | null;
  selectFolder: (id: string | null) => void;
  reveal?: { folderId: string | null; noteId?: string; stamp: number };
  options: NoteRequestOptions;
  refresh: () => Promise<void>;
  onNotify: (notice: NotebookNotice) => void;
  search: string;
  clearSearch?: () => void;
}

type Action =
  | { type: "create"; parentId: string | null }
  | { type: "rename" | "move" | "delete"; item: TreeItem };

const labels = { create: "新建文件夹", rename: "重命名文件夹", move: "移动到文件夹", delete: "删除空文件夹" };
const confirmLabels = { create: "确认新建文件夹", rename: "确认重命名", move: "确认移动", delete: "确认删除空文件夹" };
const treeDragType = "application/x-mangoo-notebook-tree-item";

function treeError(cause: unknown) {
  if (!(cause instanceof CoreApiError)) return cause instanceof Error ? cause.message : String(cause);
  const body = cause.body as { error?: unknown; code?: string } | null;
  if (typeof body?.error === "string" && /\p{Script=Han}/u.test(body.error)) return body.error;
  if (body?.code === "stale_library_context") return "当前笔记库已切换，请在新目录中重试。";
  if (cause.status === 404) return "笔记或目标文件夹已删除，请重新选择。";
  if (cause.status === 409) return "目录已更改，请核对最新位置后重试。";
  if (cause.status === 403) return "笔记库插件已停用或缺少资料库权限。";
  if (cause.status === 400) return "目录操作未通过校验，请检查文件夹名称和目标位置。";
  return "目录操作失败（HTTP " + cause.status + "），请稍后重试。";
}

function IconAction({ label, icon: Icon, onClick, disabled }: { label: string; icon: AppIcon; onClick: (button: HTMLButtonElement) => void; disabled?: boolean }) {
  return <button type="button" className="nb-tree-icon" title={label} aria-label={label} disabled={disabled} onClick={event => onClick(event.currentTarget)}><Icon size={15} /></button>;
}

function readExpanded(key: string) {
  try {
    const values: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return new Set<string>(Array.isArray(values) ? values.filter((id) => typeof id === "string") : []);
  } catch { return new Set<string>(); }
}

// The same-size SVG viewports contain different amounts of empty space. Cache
// the painted extents relative to each glyph's centre, independent of zoom.
const glyphExtents = new Map<string, { above: number; below: number; left: number }>();
function setTreeMetric(row: HTMLElement, name: string, value: string) {
  if (row.style.getPropertyValue(name) !== value) row.style.setProperty(name, value);
}

function applyGlyphExtents(row: HTMLElement, svg: SVGSVGElement | null, kind: "icon" | "chevron") {
  if (!svg) return;
  const material = svg.dataset.materialIcon;
  const key = kind + "/" + (material ? "material/" + material : svg.dataset.identityIcon ?? svg.dataset.buttonIcon ?? svg.getAttribute("viewBox"));
  let extents = glyphExtents.get(key);
  if (!extents) {
    // Sprite symbols can load after layout. Their build-time painted bounds
    // are in unit view-box coordinates and work on the very first frame.
    const drawn = material ? materialIconBounds(material) : svg.getBBox();
    const view = material ? { x: 0, y: 0, width: 1, height: 1 } : svg.viewBox.baseVal;
    if (!view.height || !view.width || !drawn.height) return;
    const centre = view.y + view.height / 2;
    extents = {
      above: (centre - drawn.y) / view.height,
      below: (drawn.y + drawn.height - centre) / view.height,
      left: (view.x + view.width / 2 - drawn.x) / view.width,
    };
    glyphExtents.set(key, extents);
  }
  setTreeMetric(row, "--nb-" + kind + "-above", String(extents.above));
  setTreeMetric(row, "--nb-" + kind + "-below", String(extents.below));
  if (kind === "icon") setTreeMetric(row, "--nb-icon-left-extent", String(extents.left));
  return extents;
}

export function NotebookIndex({
  rows, noteCount, canAdd, addCommands, tree, selected, busy, choose, emptyMessage, folderId, selectFolder, reveal, options, refresh, search, clearSearch, onNotify,
}: TreeProps) {
  const client = useMemo(() => createCoreClient(), []);
  const container = useRef<HTMLDivElement>(null);
  const nav = useRef<HTMLElement>(null);
  const rootButton = useRef<HTMLButtonElement>(null);
  const countId = useId();
  const submitting = useRef(false);
  const composing = useRef(false);
  const pendingFocus = useRef<{ ids: string[]; select: boolean }>();
  const focusOwner = useRef(0);
  const formFocusOwner = useRef(0);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState("");
  const [action, setAction] = useState<Action>();
  const [appearanceEditor, setAppearanceEditor] = useState<{ id: string; anchor: OverlayAnchor }>();
  const appearanceTrigger = useRef<HTMLElement | null>(null);
  const [value, setValue] = useState("");
  const key = "mangoo.notebook.expanded:" + options.libraryId;
  const [expanded, setExpanded] = useState(() => readExpanded(key));
  const [targetId, setTargetId] = useState<string | null>(folderId ?? selected ?? null);
  const [focusId, setFocusId] = useState<string>();
  const dragged = useRef<TreeItem>();
  const [dragging, setDragging] = useState(false);
  const [dropTarget, setDropTarget] = useState<string | null>();
  const index = useMemo(() => indexNotebook(tree, rows, search), [tree, rows, search]);
  // Search can hide children from the displayed index. Directory operations use the complete tree.
  const occupiedFolders = useMemo(() => new Set([
    ...tree.folders.map(folder => folder.parentId), ...Object.values(tree.noteParents),
  ]), [tree]);
  const visible = useMemo(() => flattenNotebook(index, expanded), [index, expanded]);
  const levels = useMemo(() => visible.reduce((max, row) => Math.max(max, row.depth - 1), 0), [visible]);
  const target = targetId && (!index.matches || index.matches.has(targetId)) ? index.items.get(targetId) : undefined;
  const editingItem = appearanceEditor && index.items.get(appearanceEditor.id);
  const destinations = useMemo(() => action?.type === "move" ? moveDestinations(tree.folders, action.item.folder?.id) : [],
    [tree.folders, action]);
  const focusIndex = useMemo(() => Math.max(0, visible.findIndex((row) => row.item.id === (focusId ?? targetId))),
    [visible, focusId, targetId]);
  const includeKeyboardFocus = useCallback((range: Range) => {
    const indexes = defaultRangeExtractor(range);
    if (!indexes.length || indexes.includes(focusIndex)) return indexes;
    return [...indexes, focusIndex].sort((a, b) => a - b);
  }, [focusIndex]);
  const itemKey = useCallback((i: number) => visible[i].item.id, [visible]);
  const list = useVirtualizer({
    count: visible.length, overscan: 7,
    estimateSize: (i) => visible[i].item.folder ? 27 : 26,
    rangeExtractor: includeKeyboardFocus,
    getScrollElement: () => nav.current, getItemKey: itemKey,
  });
  const locked = busy || working;
  const mountedRows = list.getVirtualItems();
  function folderInk(id: string, open = true) {
    const appearance = tree.appearances?.[id];
    if (appearance?.color) return appearance.color;
    if (appearance?.icon) return identityThemeColor(appearance.icon);
    const folder = index.items.get(id);
    return folder ? notebookFolderColor(folder.name, folder.parentId ? index.items.get(folder.parentId)?.name : undefined, open) : undefined;
  }
  useLayoutEffect(() => {
    const treeList = nav.current?.querySelector(".nb-tree-list");
    if (!treeList) return;
    const style = getComputedStyle(treeList);
    const size = parseFloat(style.getPropertyValue("--nb-tree-icon-size"));
    const gap = parseFloat(style.getPropertyValue("--nb-tree-icon-gap"));
    const rows = treeList.querySelectorAll<HTMLElement>(".nb-tree-row");
    const spill = new Map<number, { above: number; below: number }>();
    for (const row of rows) {
      const icon = applyGlyphExtents(row, row.querySelector<SVGSVGElement>(":scope > svg"), "icon");
      applyGlyphExtents(row, row.querySelector<SVGSVGElement>(".nb-tree-disclosure svg"), "chevron");
      const halfRow = parseFloat(row.style.height) / 2;
      spill.set(Number(row.dataset.treeRow), {
        above: Math.max(0, Math.ceil((icon?.above ?? .5) * size + gap - halfRow)),
        below: Math.max(0, Math.ceil((icon?.below ?? .5) * size + gap - halfRow)),
      });
    }
    // Tall glyphs can put the first clear pixel in a neighboring virtual row.
    // Clip only the rail on the same axis; the other ancestor rails pass through.
    for (const row of rows) {
      const index = Number(row.dataset.treeRow);
      setTreeMetric(row, "--nb-stem-spill", (spill.get(index - 1)?.below ?? 0) + "px");
      setTreeMetric(row, "--nb-join-spill", (spill.get(index + 1)?.above ?? 0) + "px");
    }
  }, [mountedRows, visible, tree.appearances]);

  // A filtered-out directory cannot remain the implicit destination for new
  // notes/imports. Keep any operation already being entered or submitted intact.
  useLayoutEffect(() => {
    if (index.matches && targetId && !target && !action && !locked) {
      setTargetId(null);
      selectFolder(null);
    }
  }, [index.matches, targetId, target, action, locked, selectFolder]);

  useEffect(() => {
    const leave = (event: Event) => {
      if (!(event.target instanceof Node) || container.current?.contains(event.target)) return;
      // Disabling/removing a control can drop focus to body; only an explicit
      // outside focus/pointer action relinquishes this operation's focus claim.
      if (event.type === "focusin" && event.target === document.body) return;
      focusOwner.current++;
      pendingFocus.current = undefined;
    };
    document.addEventListener("focusin", leave, true);
    document.addEventListener("pointerdown", leave, true);
    return () => {
      document.removeEventListener("focusin", leave, true);
      document.removeEventListener("pointerdown", leave, true);
    };
  }, []);

  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify([...expanded])); } catch { /* Optional view preference. */ }
  }, [expanded, key]);
  const parents = useMemo(() => new Map(tree.folders.map((folder) => [folder.id, folder.parentId])), [tree.folders]);
  const expandPath = useCallback((id: string | null) => {
    if (!id) return;
    setExpanded((old) => {
      const next = new Set(old);
      let ancestor: string | null = id;
      while (ancestor) {
        next.add(ancestor);
        ancestor = parents.get(ancestor) ?? null;
      }
      return next.size === old.size ? old : next;
    });
  }, [parents]);
  const lastOpened = useRef<{ id?: string; parent?: string }>();
  const scrollTarget = useRef<string>();
  const handledReveal = useRef<number>();
  // Tab switches reveal the opened note. Polling unchanged data leaves the
  // user's directory selection, disclosure state and scroll position alone.
  useEffect(() => {
    const parent = selected ? tree.noteParents[selected] : undefined;
    const previous = lastOpened.current;
    if (previous && previous.id === selected && previous.parent === parent) return;
    lastOpened.current = { id: selected, parent };
    if (!selected || (selected === previous?.id && selected !== targetId)) return;
    setTargetId(selected);
    setFocusId(selected);
    selectFolder(parent ?? null);
    expandPath(parent ?? null);
    scrollTarget.current = selected;
  }, [selected, tree.noteParents, selectFolder, expandPath, targetId]);
  useEffect(() => {
    if (!reveal || handledReveal.current === reveal.stamp) return;
    pendingFocus.current = undefined;
    handledReveal.current = reveal.stamp;
    const id = reveal.noteId ?? reveal.folderId;
    selectFolder(reveal.folderId);
    setTargetId(id); setFocusId(id ?? undefined);
    setAction(undefined); setMessage("");
    expandPath(reveal.folderId);
    scrollTarget.current = id ?? undefined;
    if (!id) list.scrollToOffset(0);
  }, [reveal, expandPath, list, selectFolder]);
  useEffect(() => {
    if (!scrollTarget.current) return;
    const position = visible.findIndex((row) => row.item.id === scrollTarget.current);
    if (position >= 0) {
      list.scrollToIndex(position, { align: "auto" });
      scrollTarget.current = undefined;
    }
  }, [visible, list, selected, reveal]);

  // Only explicit navigation/operations request DOM focus. Keep the request until
  // the virtual row mounts, then consume it so data polling cannot steal focus.
  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    if (!pending || locked || action) return;
    const item = pending.ids.map((id) => index.items.get(id))
      .find((candidate) => candidate && (!index.matches || index.matches.has(candidate.id)));
    if (item) {
      const position = visible.findIndex((row) => row.item.id === item.id);
      if (position < 0) { expandPath(item.parentId); return; }
      if (focusId !== item.id) { setFocusId(item.id); return; }
      list.scrollToIndex(position, { align: "auto" });
      const row = nav.current?.querySelector<HTMLButtonElement>(`[data-tree-row="${position}"]`);
      if (!row) return;
      pendingFocus.current = undefined;
      if (pending.select) {
        setTargetId(item.id);
        selectFolder(item.folder ? item.id : item.parentId);
      }
      row.focus({ preventScroll: true });
      const viewport = nav.current;
      const disclosure = row.querySelector(".nb-tree-disclosure");
      const title = row.querySelector("strong");
      if (viewport && disclosure && title && viewport.scrollWidth > viewport.clientWidth) {
        const left = viewport.getBoundingClientRect().left;
        const first = disclosure.getBoundingClientRect().left - left;
        const label = title.getBoundingClientRect();
        const end = Math.min(label.right, label.left + 64) - left;
        if (first < 0) viewport.scrollLeft += first - 3;
        else if (end > viewport.clientWidth - 8) viewport.scrollLeft += end - viewport.clientWidth + 8;
      }
    } else {
      pendingFocus.current = undefined;
      setFocusId(undefined);
      if (pending.select) { setTargetId(null); selectFolder(null); }
      rootButton.current?.focus({ preventScroll: true });
    }
  });

  function restoreFocus(id: string | null, select = true, fallback: string | null = null, owner = focusOwner.current) {
    const ids: string[] = [];
    let current = id;
    while (current && !ids.includes(current)) {
      ids.push(current);
      current = index.items.get(current)?.parentId ?? parents.get(current) ?? fallback;
    }
    if (owner === focusOwner.current) pendingFocus.current = { ids, select };
    setFocusId(id ?? undefined);
  }
  function cancel() {
    if (!action) return;
    restoreFocus(action.type === "create" ? action.parentId : action.item.id, true,
      action.type === "create" ? null : action.item.parentId);
    setAction(undefined);
    setMessage("");
  }

  function toggle(id: string, open: boolean) {
    setExpanded((old) => {
      const next = new Set(old);
      if (open) next.add(id); else next.delete(id);
      return next;
    });
  }
  function root() {
    pendingFocus.current = undefined;
    setTargetId(null);
    setFocusId(undefined);
    selectFolder(null);
    setAction(undefined);
    setMessage("");
    list.scrollToOffset(0);
  }
  function select(item: TreeItem) {
    pendingFocus.current = undefined;
    setAction(undefined);
    setMessage("");
    setTargetId(item.id);
    setFocusId(item.id);
    selectFolder(item.folder ? item.id : item.parentId);
    if (item.note) choose(item.id);
    else if (index.matches && clearSearch) {
      clearSearch();
      expandPath(item.id);
      restoreFocus(item.id);
    } else if (!index.matches && index.children.has(item.id)) toggle(item.id, !expanded.has(item.id));
  }
  function begin(next: Action) {
    pendingFocus.current = undefined;
    formFocusOwner.current = focusOwner.current;
    composing.current = false;
    setAction(next);
    setMessage("");
    setValue(next.type === "rename" ? next.item.name : next.type === "move" ? next.item.parentId ?? "" : "");
  }
  function editAppearance(item: TreeItem, trigger: HTMLElement, anchor: OverlayAnchor = trigger) {
    if (locked) return;
    pendingFocus.current = undefined;
    setAction(undefined);
    setTargetId(item.id);
    setFocusId(item.id);
    selectFolder(item.folder ? item.id : item.parentId);
    appearanceTrigger.current = trigger;
    setAppearanceEditor({ id: item.id, anchor });
  }
  function focusRow(position: number) {
    const next = Math.max(0, Math.min(position, visible.length - 1));
    if (!visible[next]) return;
    if (nav.current?.querySelector(`[data-tree-row="${next}"]`) === document.activeElement) return;
    restoreFocus(visible[next].item.id, false);
  }
  function keydown(event: KeyboardEvent<HTMLButtonElement>, i: number) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === "Enter") event.preventDefault();
      return;
    }
    const item = visible[i].item;
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      editAppearance(item, event.currentTarget);
      return;
    }
    switch (event.key) {
      case "ArrowUp": focusRow(i - 1); break;
      case "ArrowDown": focusRow(i + 1); break;
      case "Home": focusRow(0); break;
      case "End": focusRow(visible.length - 1); break;
      case "ArrowRight":
        if (item.folder && index.children.has(item.id)) {
          if (!index.matches && !expanded.has(item.id)) toggle(item.id, true);
          else if (visible[i + 1]?.item.parentId === item.id) focusRow(i + 1);
        }
        break;
      case "ArrowLeft":
        if (item.folder && index.children.has(item.id) && !index.matches && expanded.has(item.id)) toggle(item.id, false);
        else if (item.parentId) focusRow(visible.findIndex((row) => row.item.id === item.parentId));
        else rootButton.current?.focus();
        break;
      case "F2":
        if (item.folder) begin({ type: "rename", item });
        break;
      default: return;
    }
    event.preventDefault();
  }

  function finishDrag() {
    dragged.current = undefined;
    setDragging(false);
    setDropTarget(undefined);
  }
  function allowDrop(event: DragEvent, parent: string | null) {
    const item = dragged.current;
    if (locked || !item || !event.dataTransfer.types.includes(treeDragType)) return false;
    if (!canMoveItem(item, parent, parents)) {
      event.dataTransfer.dropEffect = "none";
      setDropTarget(undefined);
      return false;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDropTarget(parent);
    return true;
  }
  function drop(event: DragEvent, parent: string | null) {
    const item = dragged.current;
    if (item && event.dataTransfer.getData(treeDragType) === item.id && allowDrop(event, parent)) {
      void submit({ type: "move", item }, parent ?? "");
    }
    finishDrag();
  }
  async function submit(operation = action, input = value) {
    if (!operation || locked || submitting.current || composing.current) return;
    const owner = focusOwner.current;
    formFocusOwner.current = owner;
    const current = operation.type === "create" ? undefined : index.items.get(operation.item.id);
    const parent = operation.type === "create" ? operation.parentId : operation.type === "move" ? input || null : null;
    if ((parent && !parents.has(parent)) || (operation.type !== "create" && (!current ||
      current.parentId !== operation.item.parentId || current.folder?.revision !== operation.item.folder?.revision))) {
      setAction(undefined);
      onNotify({ status: "failed", title: labels[operation.type] + "失败", summary: "目录已更改，请核对最新位置后重试。" });
      restoreFocus(operation.type === "create" ? operation.parentId : operation.item.id, true,
        operation.type === "create" ? null : operation.item.parentId);
      try { await refresh(); } catch { /* The obsolete operation stays closed. */ }
      return;
    }
    if (operation.type === "move" && !canMoveItem(operation.item, input || null, parents)) return;
    submitting.current = true;
    setWorking(true);
    setMessage("");
    try {
      let destination: string | null;
      let selectedItem: string | null;
      if (operation.type === "create") {
        const folder = await client.createNotebookFolder({ name: input.trim(), parentId: operation.parentId }, options);
        destination = folder.id;
        selectedItem = folder.id;
        expandPath(operation.parentId);
      } else {
        const { item } = operation;
        destination = item.parentId;
        selectedItem = item.id;
        if (operation.type === "delete" && item.folder) {
          await client.deleteNotebookFolder(item.id, item.folder.revision, options);
          selectedItem = item.parentId;
        } else if (item.folder) {
          destination = operation.type === "move" ? input || null : item.parentId;
          await client.updateNotebookFolder(item.id, {
            name: operation.type === "rename" ? input.trim() : item.name,
            parentId: destination, expectedRevision: item.folder.revision,
          }, options);
          expandPath(destination);
          destination = item.id;
        } else {
          destination = input || null;
          await client.moveNotebookNote(item.id, { parentId: destination, expectedParentId: item.parentId }, options);
        }
      }
      setAction(undefined);
      clearSearch?.();
      selectFolder(destination);
      setTargetId(selectedItem);
      restoreFocus(selectedItem, true, null, owner);
      expandPath(destination);
      scrollTarget.current = selectedItem ?? undefined;
      // A refresh failure after a successful write must not offer the write again.
      try { await refresh(); } catch (cause) {
        onNotify({ status: "failed", title: "笔记目录刷新失败", summary: labels[operation.type] + "已完成，目录刷新失败。", detail: treeError(cause) });
      }
    } catch (cause) {
      const fieldError = cause instanceof CoreApiError && (cause.status === 400 ||
        (cause.body as { code?: string } | null)?.code === "notebook_duplicate_folder_name");
      if (fieldError) setMessage(treeError(cause));
      else onNotify({ status: "failed", title: labels[operation.type] + "失败", summary: treeError(cause) });
      const recoverable = fieldError || !(cause instanceof CoreApiError) || cause.status >= 500 || [408, 429].includes(cause.status);
      if (recoverable) {
        // This also gives a failed drag operation a visible, editable retry.
        setAction(operation);
        setValue(input);
      } else {
        setAction(undefined);
        restoreFocus(operation.type === "create" ? operation.parentId : operation.item.id, true,
          operation.type === "create" ? null : operation.item.parentId, owner);
      }
      try { await refresh(); } catch { /* Keep the original error visible. */ }
    } finally {
      submitting.current = false;
      setWorking(false);
    }
  }

  return (
    <div ref={container} className="nb-tree">
      <div className="nb-tree-tools">
        <button ref={rootButton} className="nb-tree-root" onClick={root} aria-label="选择根目录" aria-describedby={countId} title="选择根目录" disabled={locked}
          data-drop-target={dropTarget === null || undefined}
          onDragOver={event => allowDrop(event, null)} onDragLeave={() => setDropTarget(undefined)} onDrop={event => drop(event, null)}>
          <span data-button-content className="nb-tree-heading">
            <span>{dragging ? "移至根目录" : "文件目录"}</span>
            <span id={countId} className="nb-tree-count" aria-label={noteCount + " 篇笔记"}>{noteCount}</span>
          </span></button>
        <span className="nb-tree-actions">
          {target && <IconAction icon={icons.Palette} label="更改图标和颜色" disabled={locked}
            onClick={button => editAppearance(target, button)} />}
          {target?.folder && <IconAction icon={icons.Pencil} label={labels.rename} disabled={locked} onClick={() => begin({ type: "rename", item: target })} />}
          {target && <IconAction icon={icons.FolderInput} label={labels.move} disabled={locked} onClick={() => begin({ type: "move", item: target })} />}
          {target?.folder && !occupiedFolders.has(target.id) && <IconAction icon={icons.Trash2} label={labels.delete} disabled={locked} onClick={() => begin({ type: "delete", item: target })} />}
          <NotebookAddMenu {...addCommands} disabled={!canAdd || locked || !!action}
            createFolder={() => begin({ type: "create", parentId: folderId })} />
        </span>
      </div>
      {editingItem && appearanceEditor && <NotebookAppearanceEditor key={editingItem.id} item={editingItem} libraryId={options.libraryId}
        parentName={editingItem.parentId ? index.items.get(editingItem.parentId)?.name : undefined}
        anchor={appearanceEditor.anchor} restoreFocusRef={appearanceTrigger} icon={tree.appearances?.[editingItem.id]?.icon ?? null}
        color={tree.appearances?.[editingItem.id]?.color ?? null} onClose={() => setAppearanceEditor(undefined)}
        onApply={async (icon, color) => {
          try { await client.updateNotebookAppearance(editingItem.id, { icon, color }, options); }
          catch (cause) {
            const reason = treeError(cause);
            onNotify({ status: "failed", title: "笔记外观保存失败", summary: "「" + editingItem.name + "」外观未保存。", detail: reason });
            throw new Error(reason);
          }
          try { await refresh(); } catch (cause) {
            onNotify({ status: "failed", title: "笔记目录刷新失败", summary: "图标和颜色已保存，目录刷新失败。", detail: treeError(cause) });
          }
        }} />}
      {action && <form className="nb-tree-form" aria-label={labels[action.type]} onSubmit={(event) => { event.preventDefault(); void submit(); }}
        onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
        onKeyDown={(event) => {
          if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) {
            if (event.key === "Enter") event.preventDefault();
            return;
          }
          if (!locked && event.key === "Escape") { event.preventDefault(); cancel(); }
        }}>
        {action.type === "move" ? <label>移动「{action.item.name}」到
          <select autoFocus={formFocusOwner.current === focusOwner.current} disabled={locked} aria-label="目标文件夹" value={value} onChange={(event) => setValue(event.target.value)}>
            <option value="" disabled={action.item.parentId === null}>根目录</option>
            {destinations.map(({ id, label }) => <option key={id} value={id} disabled={action.item.parentId === id}>{label}</option>)}
          </select></label> : action.type === "delete" ? <span>删除空文件夹「{action.item.name}」？</span> :
          <label>{action.type === "create" ? "新建文件夹" : "重命名文件夹"}
            <input autoFocus={formFocusOwner.current === focusOwner.current} readOnly={locked} required aria-label="文件夹名称" placeholder="文件夹名称" maxLength={200} value={value}
              onFocus={(event) => event.target.select()} onChange={(event) => setValue(event.target.value)} /></label>}
        <div className="nb-tree-form-actions">
          <button type="button" title="取消" aria-label="取消" disabled={locked} onClick={cancel}><icons.X size={15} aria-hidden="true" /></button>
          <button type="submit" title={confirmLabels[action.type]} aria-label={confirmLabels[action.type]} disabled={locked ||
              (action.type === "delete" && occupiedFolders.has(action.item.id)) ||
            (action.type === "move" && !canMoveItem(action.item, value || null, parents)) ||
            ((action.type === "create" || action.type === "rename") && !value.trim())}>
            {action.type === "delete" ? <span data-button-content>删除</span> : <icons.Check size={15} aria-hidden="true" />}</button>
        </div>
        {message && <div className="nb-tree-message" role="alert">{message}</div>}
      </form>}
      {target?.folder && !index.matches && !index.children.has(target.id) &&
        <p className="nb-tree-empty" role="status">「{target.name}」为空，可在此新建或导入笔记。</p>}
      <nav ref={nav} className="nb-tree-scroll" aria-label="当前笔记库">
        <div role="tree" aria-label="笔记文件目录" className="nb-tree-list"
          style={{ height: list.getTotalSize(), "--nb-tree-levels": levels } as CSSProperties}>
          {mountedRows.map((virtual) => {
            const row = visible[virtual.index];
            const { item, depth, position, siblings } = row;
            const appearance = tree.appearances?.[item.id];
            const nextRow = visible[virtual.index + 1];
            const nextDepth = nextRow?.depth ?? 0;
            const hasVisibleChildren = nextDepth > depth;
            const childCount = index.children.get(item.id)?.length ?? 0;
            const canExpand = index.matches ? hasVisibleChildren : childCount > 0;
            const isOpen = canExpand && (!!index.matches || expanded.has(item.id));
            const label = item.note ? notebookFilename(item.note) : item.name;
            const suffixStart = item.note ? label.lastIndexOf(".") : -1;
            return <button key={item.id} type="button" role="treeitem" className={"nb-tree-row " + (item.note ? "notebook-item" : "nb-tree-folder")}
              data-note-id={item.note?.id} data-folder-id={item.folder?.id} data-tree-row={virtual.index} data-note-row={item.note ? virtual.index : undefined}
              draggable={!locked} data-drop-target={dropTarget === item.id || undefined}
              onDragStart={event => {
                if (locked) { event.preventDefault(); return; }
                event.dataTransfer.setData(treeDragType, item.id);
                event.dataTransfer.effectAllowed = "move";
                dragged.current = item; setDragging(true); setAction(undefined);
              }}
              onDragOver={item.folder ? event => allowDrop(event, item.id) : undefined}
              onDragLeave={() => setDropTarget(undefined)}
              onDrop={item.folder ? event => drop(event, item.id) : undefined} onDragEnd={finishDrag}
              aria-level={depth} aria-posinset={position} aria-setsize={siblings} aria-selected={item.id === targetId} aria-label={label}
              aria-expanded={canExpand ? isOpen : undefined} aria-current={item.id === selected ? "page" : undefined}
              title={item.folder && index.matches && clearSearch ? "在目录中打开：" + label : label}
              tabIndex={virtual.index === focusIndex ? 0 : -1} disabled={locked}
              style={{ height: virtual.size, top: virtual.start, "--nb-tree-indent": depth - 1,
                "--nb-item-color": item.folder ? folderInk(item.id, isOpen) : appearance?.color ?? undefined } as CSSProperties}
              onContextMenu={event => {
                event.preventDefault();
                editAppearance(item, event.currentTarget, pointOverlayAnchor(event.clientX, event.clientY));
              }}
              onFocus={() => setFocusId(item.id)} onKeyDown={(event) => keydown(event, virtual.index)} onClick={() => select(item)}>
              {folderScopes(row).map((owner, ownerIndex) => {
                const level = ownerIndex + 1;
                const direct = owner === item.parentId;
                const terminal = nextDepth <= level;
                return <i key={owner} aria-hidden="true" className="nb-tree-scope" data-guide-owner={owner} data-level={level}
                  data-disclosure={direct && canExpand || undefined} data-terminal={terminal || undefined}
                  data-after-stem={direct && position === 1 || undefined}
                  data-connects-next={nextRow?.precedingFolderId === owner || undefined}
                  data-elbow={terminal && direct && !canExpand || undefined}
                  style={{ "--nb-guide-indent": ownerIndex, "--nb-guide-color": folderInk(owner) } as CSSProperties} />;
              })}
              {row.precedingFolderId && <i aria-hidden="true" className="nb-tree-join" data-guide-owner={row.precedingFolderId}
                style={{ "--nb-guide-color": folderInk(row.precedingFolderId) } as CSSProperties} />}
              {hasVisibleChildren && <i aria-hidden="true" className="nb-tree-stem" data-level={depth} data-guide-owner={item.id} />}
              <span className="nb-tree-disclosure">{canExpand && (isOpen
                ? <icons.ChevronDown size={11} viewBox="0 8 256 256" data-button-motion="static" />
                : <icons.ChevronRight size={11} viewBox="8 0 256 256" data-button-motion="static" />)}</span>
              <NotebookItemGlyph item={item} parentName={row.parent?.item.name} icon={appearance?.icon ?? null} color={appearance?.color ?? null} open={isOpen} motion="static" />
              <strong>{suffixStart > 0
                ? <><span className="nb-tree-basename">{label.slice(0, suffixStart)}</span><span className="nb-tree-extension">{label.slice(suffixStart)}</span></>
                : label}</strong>
              {item.folder && childCount > 0 && <small>{childCount}</small>}
            </button>;
          })}
        </div>
        {!visible.length && <p className="nb-tree-empty">{emptyMessage || (search.trim() ? "没有匹配的笔记或文件夹" : "还没有笔记或文件夹")}</p>}
      </nav>
    </div>
  );
}
