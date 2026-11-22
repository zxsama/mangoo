import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { NotebookNote, NotebookTree, NoteRequestOptions, NoteSummary } from "@mangoo/core-client";
import {
  AnchoredOverlay,
  CoreApiError,
  createCoreClient,
  icons,
  LiquidGlassButton,
  ModalSurface,
  OverlayDialogActions,
  OverlayDialogBody,
  OverlayDialogHeader,
  OverlayInlineStatus,
  OverlayMenuItem,
  OverlayMenuList,
  subscribeBeforeLibraryChange,
} from "@mangoo/web/plugin-host";
import { NotebookIndex } from "./NotebookIndex";
import { NotebookItemGlyph } from "./NotebookAppearance";
import { notebookFilename } from "./notebookTree";
import { NotebookReadingArea } from "./NotebookReadingArea";
import { NoteEditor, type NoteTabView } from "./editor/NoteEditor";
import { NotebookTabStrip } from "./NotebookTabStrip";
import { readTabs, reorderTab, retainTabs, selectTab, writeTabs, type NotebookTabs } from "./notebookTabs";
import { DocumentReader } from "./readers/DocumentReader";
import { exportNote } from "./exportNote";
import { NoteSession, orphanDrafts } from "./noteSession";
import { NoteConflictDialog } from "./NoteConflictDialog";
import { loadDraft, removeDraft, type DraftInfo } from "./noteDrafts";
import { importFormats, importNoteFiles } from "./importNotes";
import { notebookImportNotice } from "./notebookNotifications";
import { useNotebookNotifications } from "./useNotebookNotifications";
import "./notebook.css";

const statusLabel = {
  saved: "已保存",
  saving: "正在保存…",
  pending: "等待保存",
  failed: "尚未保存",
  conflict: "版本冲突",
  deleted: "待恢复草稿",
};

function AttachmentView({
  noteId,
  options,
  id,
  name,
  view,
  noteTitle,
}: {
  noteId: string;
  options: NoteRequestOptions;
  id: string;
  name: string;
  view?: NoteTabView;
  noteTitle?: string;
}) {
  const load = useCallback(
    () => createCoreClient().getNoteAttachment(noteId, id, options),
    [options, noteId, id],
  );
  return <DocumentReader name={name} load={load} view={view} noteTitle={noteTitle} />;
}

export function NotebookWorkspace({
  libraryId,
  contextRevision,
  titlebarTarget,
  sidebarTarget,
  sidebarOpen,
  onSidebarOpenChange,
  locateRequest,
}: {
  libraryId: string;
  contextRevision: number;
  titlebarTarget?: HTMLElement | null;
  sidebarTarget: HTMLElement | null;
  sidebarOpen: boolean;
  onSidebarOpenChange: (open: boolean) => void;
  locateRequest: number;
}) {
  const client = useMemo(() => createCoreClient(), []);
  const options = useMemo(() => ({ libraryId, contextRevision }), [libraryId, contextRevision]);
  const { notify, pending: pendingNotices, retry: retryNotifications } = useNotebookNotifications(client, options);
  const [orphans, setOrphans] = useState<DraftInfo[]>([]);
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const [tree, setTree] = useState<NotebookTree>({ folders: [], noteParents: {} });
  const [folderId, setFolderId] = useState<string | null>(null);
  const [reveal, setReveal] = useState<{ folderId: string | null; noteId?: string; stamp: number }>();
  const [loaded, setLoaded] = useState(false);
  const [search, setSearch] = useState("");
  const [bodyMatches, setBodyMatches] = useState<Set<string> | null>(null);
  const [searching, setSearching] = useState(false);
  const [editorSearch, setEditorSearch] = useState<{ noteId: string; query: string; stamp: number }>();
  const [editorFocus, setEditorFocus] = useState<{ noteId: string | null; stamp: number; origin: Element }>();
  const focusSequence = useRef(0);
  const searchRequest = useRef<AbortController>();
  const [busy, setBusy] = useState("");
  const [loadError, setLoadError] = useState("");
  const [deleteError, setDeleteError] = useState("");
  const previousErrors = useRef(new Map<string, string>());
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [noteActionsOpen, setNoteActionsOpen] = useState(false);
  const [noteActionsPresent, setNoteActionsPresent] = useState(false);
  const noteActionsTrigger = useRef<HTMLButtonElement>(null);
  const cancelDelete = useRef<HTMLButtonElement>(null);
  const focusAfterDelete = useRef(false);
  const [conflictSession, setConflictSession] = useState<NoteSession>();
  const importRequest = useRef<AbortController>();
  const [importStopping, setImportStopping] = useState(false);
  const inserts = useRef(new Set<Promise<void>>());
  const trackInsert = useCallback((operation: Promise<void>) => {
    inserts.current.add(operation);
    const settled = () => {
      inserts.current.delete(operation);
    };
    void operation.then(settled, settled);
  }, []);
  const [, redraw] = useState(0);
  const layout = useRef<NotebookTabs | null>(null);
  const sessions = useRef(new Map<string, NoteSession>());
  const views = useRef(new Map<string, NoteTabView>());
  const workspace = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const busyRef = useRef(false);
  const loadGeneration = useRef(0);
  const chooser = useRef<HTMLInputElement>(null);
  const folderChooser = useRef<HTMLInputElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const selectedId = layout.current?.activeId ?? undefined;
  const active = selectedId ? sessions.current.get(selectedId) : undefined;
  const note = active?.note;
  const tabView = selectedId ? views.current.get(selectedId) : undefined;
  const annotating = tabView?.annotating ?? false;
  useEffect(() => {
    if (!focusAfterDelete.current || busy) return;
    focusAfterDelete.current = false;
    if (document.activeElement !== document.body && document.activeElement !== noteActionsTrigger.current) return;
    const next = titleInput.current ?? workspace.current?.querySelector<HTMLButtonElement>(".notebook-empty-actions button");
    next?.focus({ preventScroll: true });
  }, [busy]);
  const report = useCallback((title: string, cause: unknown, origin: "user" | "background" = "user") => {
    const summary = (cause instanceof Error ? cause.message : String(cause)).trim() || title;
    if (origin === "background") {
      if (previousErrors.current.get(title) === summary) return;
      previousErrors.current.set(title, summary);
    }
    return notify({ title, summary, status: "failed", origin });
  }, [notify]);

  // An inactive clean tab only needs a summary and its view position. Dirty sessions
  // stay alive until their own write finishes, including recoverable conflicts.
  const setLayout = useCallback((next: NotebookTabs) => {
    if (layout.current?.activeId !== next.activeId) {
      setConfirmDelete(false);
      setNoteActionsOpen(false);
      setEditorFocus(undefined);
    }
    layout.current = next;
    writeTabs(libraryId, next);
    const open = new Set(next.ids);
    for (const [id, entry] of sessions.current) {
      if (!open.has(id) || (id !== next.activeId && entry.status === "saved")) {
        entry.dispose();
        sessions.current.delete(id);
      }
    }
    for (const id of views.current.keys()) if (!open.has(id)) views.current.delete(id);
    if (next.activeId) {
      const view = views.current.get(next.activeId) ?? {};
      views.current.delete(next.activeId);
      views.current.set(next.activeId, view);
    }
    const oldest = [...views.current.values()].slice(0, -4);
    for (const view of oldest) delete view.undo;
    redraw(i => i + 1);
  }, [libraryId]);

  const show = useCallback((item: NotebookNote, nextLayout?: NotebookTabs) => {
    const id = item.id;
    if (!sessions.current.has(id)) {
      let title = item.title;
      let revision = item.revision;
      let saveFailureReported = false;
      let lastDraftError = "";
      const entry = new NoteSession(options, item, () => {
        if (!mounted.current || sessions.current.get(id) !== entry) return;
        const current = entry.note;
        if (entry.status === "failed" && !saveFailureReported) {
          saveFailureReported = true;
          void notify({ title: "笔记保存失败", summary: `《${current.title}》${entry.error}`, status: "failed", origin: "background" });
        } else if (entry.status === "saved") saveFailureReported = false;
        if (entry.draftError && entry.draftError !== lastDraftError) {
          void notify({ title: "本机笔记草稿异常", summary: `《${current.title}》${entry.draftError}`, status: "failed", origin: "background" });
        }
        lastDraftError = entry.draftError;
        const view = views.current.get(id);
        if (view) view.revision = current.revision;
        if (current.title !== title || current.revision !== revision) {
          title = current.title;
          revision = current.revision;
          setNotes(rows => rows.map(row => row.id === id
            ? { ...row, title: current.title, updatedAt: current.updatedAt, revision: current.revision } : row));
        }
        if (layout.current?.activeId !== id && entry.status === "saved") {
          entry.dispose();
          sessions.current.delete(id);
        }
        redraw(i => i + 1);
      });
      sessions.current.set(id, entry);
    }
    setLayout(nextLayout ?? selectTab(layout.current ?? { ids: [], activeId: null }, id));
    const view = views.current.get(id)!;
    if (view.revision !== item.revision) delete view.undo;
    view.revision = item.revision;
    if (view.annotating === undefined) view.annotating = item.format === "document" && /\n\S/.test(item.markdown.trim());
  }, [options, setLayout, notify]);

  const refresh = useCallback(async () => {
    const owner = ++loadGeneration.current;
    const [rows, folders] = await Promise.all([client.listNotes(options), client.getNotebookTree(options)]);
    if (!mounted.current || owner !== loadGeneration.current) return;
    void retryNotifications(true);
    const live = new Set(rows.map(row => row.id));
    setTree(folders);
    setFolderId(current => current && folders.folders.some(folder => folder.id === current) ? current : null);
    setNotes(rows.map(row => {
      const entry = sessions.current.get(row.id);
      return entry && entry.status !== "saved" ? { ...row, title: entry.note.title } : row;
    }));
    setLoaded(true);
    setLoadError("");
    void orphanDrafts(libraryId, live).then(drafts => {
      if (mounted.current && owner === loadGeneration.current) {
        setOrphans(drafts);
        previousErrors.current.delete("本机笔记草稿读取失败");
      }
    }).catch(cause => {
      if (mounted.current && owner === loadGeneration.current) void report("本机笔记草稿读取失败", cause, "background");
    });
    for (const [id, entry] of sessions.current) {
      if (live.has(id)) entry.retryAfterReconnect();
      else entry.markDeleted();
    }
    const previous = layout.current;
    const next = previous ? retainTabs(previous, id => {
      if (live.has(id)) return true;
      const entry = sessions.current.get(id);
      return !!entry && (entry.status !== "saved" || (id === previous.activeId && inserts.current.size > 0));
    }) : readTabs(libraryId, rows);
    if (!previous || previous.ids.length !== next.ids.length || previous.activeId !== next.activeId) {
      setLayout(next);
    }
    if (!next.activeId) return;
    const summary = rows.find(row => row.id === next.activeId);
    const current = sessions.current.get(next.activeId);
    if (summary && (!current || (current.status === "saved" && current.note.revision !== summary.revision))) {
      const document = await client.getNote(summary.id, options);
      if (!mounted.current || owner !== loadGeneration.current || layout.current?.activeId !== document.id) return;
      if (current) current.refresh(document);
      else {
        show(document);
        setFolderId(folders.noteParents[document.id] ?? null);
      }
    }
  }, [client, options, libraryId, setLayout, show, report, retryNotifications]);

  const refreshInBackground = useCallback(async () => {
    const task = refresh();
    const generation = loadGeneration.current;
    try {
      await task;
      if (mounted.current && generation === loadGeneration.current) previousErrors.current.delete("笔记库刷新失败");
    } catch (cause) {
      if (!mounted.current || generation !== loadGeneration.current) return;
      if (!layout.current) setLoadError(cause instanceof Error ? cause.message : String(cause));
      else void report("笔记库刷新失败", cause, "background");
    }
  }, [refresh, report]);

  const waitForInsertions = useCallback(async () => {
    while (inserts.current.size) await Promise.all([...inserts.current]);
  }, []);
  const saveAll = useCallback(async () => {
    await waitForInsertions();
    await Promise.all([...sessions.current.values()].map(async entry => {
      if (entry.status === "deleted") await entry.waitForDraft();
      if (!(entry.status === "deleted" && entry.draftOnDisk)) await entry.flush();
    }));
  }, [waitForInsertions]);

  useEffect(() => {
    mounted.current = true;
    void refreshInBackground();
    const onFocus = () => {
      if (!document.hidden && !busyRef.current) void refreshInBackground();
    };
    const interval = setInterval(onFocus, 15000);
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onFocus);
    const unsubscribe = subscribeBeforeLibraryChange(async () => {
      if (busyRef.current) throw new Error("当前笔记操作完成后可切换资料库。");
      await saveAll();
    });
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (importRequest.current || inserts.current.size || [...sessions.current.values()].some(entry => entry.status !== "saved")) {
        void saveAll().catch(() => {});
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      mounted.current = false;
      searchRequest.current?.abort();
      importRequest.current?.abort();
      ++loadGeneration.current;
      clearInterval(interval);
      unsubscribe();
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onFocus);
      window.removeEventListener("beforeunload", beforeUnload);
      for (const entry of sessions.current.values()) entry.dispose();
      sessions.current.clear();
    };
  }, [refreshInBackground, saveAll]);

  const run = async (operation: string, action: () => Promise<void>, focusOrigin?: Element) => {
    if (busyRef.current) return;
    busyRef.current = true;
    ++loadGeneration.current;
    setNoteActionsOpen(false);
    setBusy("正在" + operation + "…");
    try {
      await action();
    } catch (e) {
      if (operation === "删除" && confirmDelete) setDeleteError(e instanceof Error ? e.message : String(e));
      else await report("笔记" + operation + "失败", e);
    } finally {
      busyRef.current = false;
      if (mounted.current) {
        setBusy("");
        // Inert writing content loses DOM focus while the operation runs. Only
        // actions that request writing focus resume it, and never after the user has
        // deliberately focused another control during the request.
        if (focusOrigin && (document.activeElement === document.body || focusOrigin.contains(document.activeElement))) {
          setEditorFocus({ noteId: layout.current?.activeId ?? null, stamp: ++focusSequence.current, origin: focusOrigin });
        }
      }
    }
  };
  const open = async (id: string, nextLayout?: NotebookTabs) => {
    const current = sessions.current.get(id);
    const item = current?.note ?? await client.getNote(id, options).catch(async cause => {
      if (cause instanceof CoreApiError && cause.status === 404 && JSON.stringify(cause.body).includes("note_not_found") && mounted.current) {
        await refresh();
        throw new Error("笔记已删除。");
      }
      throw cause;
    });
    if (!mounted.current) return;
    show(item, nextLayout);
    setFolderId(tree.noteParents[id] ?? null);
  };
  const choose = (id: string, focusOrigin?: Element) => {
    if (id === layout.current?.activeId && sessions.current.has(id)) return;
    void run("打开", async () => {
      await waitForInsertions();
      await open(id);
    }, focusOrigin);
  };
  const closeTab = (id: string, focusOrigin?: Element) => void run("关闭", async () => {
    await waitForInsertions();
    const entry = sessions.current.get(id);
    if (entry?.status === "deleted") await entry.waitForDraft();
    if (entry && !(entry.status === "deleted" && entry.draftOnDisk)) {
      try { await entry.flush(); }
      catch (cause) {
        if (mounted.current) show(entry.note);
        if (entry.status === "failed" || entry.status === "conflict" || entry.status === "deleted") return;
        throw cause;
      }
    }
    if (!mounted.current || !layout.current) return;
    const wasActive = layout.current.activeId === id;
    const next = retainTabs(layout.current, key => key !== id);
    // The neighbouring document must be readable before we discard the current
    // tab and its view state. A temporary read failure leaves Close retryable.
    if (wasActive && next.activeId) await open(next.activeId, next);
    else setLayout(next);
    if (mounted.current && entry?.status === "deleted") await refreshInBackground();
  }, focusOrigin);
  const create = (format: "markdown" | "html") =>
    void run("新建", async () => {
      await waitForInsertions();
      const item = await client.createNote({ title: "无标题", markdown: "", styles: {}, format, folderId }, options);
      if (!mounted.current) return;
      changeSearch("");
      show(item);
      await refreshInBackground();
      requestAnimationFrame(() => {
        titleInput.current?.focus();
        titleInput.current?.select();
      });
    });
  const importFiles = (list: FileList | null) => {
    if (!list?.length || busyRef.current) return;
    const files = Array.from(list);
    const request = new AbortController();
    importRequest.current = request;
    setImportStopping(false);
    void run("导入", async () => {
      let last: NotebookNote | undefined;
      try {
        await waitForInsertions();
        const result = await importNoteFiles(options, files, name => {
          if (mounted.current) setBusy("正在导入 " + name);
        }, folderId, item => { last = item; }, { signal: request.signal });
        await notify(notebookImportNotice(result));
      } finally {
        if (importRequest.current === request) importRequest.current = undefined;
        if (mounted.current) {
          setImportStopping(false);
          if (last) { changeSearch(""); show(last); }
          await refreshInBackground();
        }
      }
    });
  };
  const remove = () => void run("删除", async () => {
    if (!active) return;
    setDeleteError("");
    await waitForInsertions();
    await active.flush();
    await client.deleteNote(active.note.id, active.note.revision, options);
    if (!mounted.current) return;
    focusAfterDelete.current = true;
    setConfirmDelete(false);
    setNotes(rows => rows.filter(row => row.id !== active.note.id));
    if (layout.current) setLayout(retainTabs(layout.current, id => id !== active.note.id));
    await refreshInBackground();
  });

  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.defaultPrevented || event.isComposing) return;
      const target = event.target;
      if (target instanceof Element && target !== document.body) {
        if (target.closest('[role="dialog"],[role="menu"]')) return;
        if (!workspace.current?.contains(target) && !titlebarTarget?.contains(target) &&
          !(sidebarOpen && sidebarTarget?.contains(target))) return;
      }
      const key = event.key.toLowerCase();
      const current = layout.current;
      const writingOrigin = target instanceof Element ? target.closest(".cm-content") ?? undefined : undefined;
      if (key === "w" && !event.shiftKey && current?.activeId) {
        event.preventDefault();
        closeTab(current.activeId, writingOrigin);
      } else if (key === "tab" && current && current.ids.length > 1) {
        event.preventDefault();
        const index = current.ids.indexOf(current.activeId!);
        choose(current.ids[(index + current.ids.length + (event.shiftKey ? -1 : 1)) % current.ids.length], writingOrigin);
      } else if (key === "s" && !event.shiftKey && active) {
        event.preventDefault();
        if (!busyRef.current) void waitForInsertions().then(() => active.flush().catch(() => {})).catch(cause => report("笔记保存未完成", cause));
      } else if (key === "k" && !event.shiftKey) {
        event.preventDefault();
        onSidebarOpenChange(true);
        requestAnimationFrame(() => searchInput.current?.focus());
      }
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  });
  useEffect(() => {
    if (busy || !editorFocus || editorFocus.noteId !== (selectedId ?? null)) return;
    const frame = requestAnimationFrame(() => {
      // Read-only originals/HTML previews have no writing surface. Keep their
      // viewing mode and return to the title; an empty workspace offers creation.
      if (document.activeElement === document.body &&
          !workspace.current?.querySelector(".cm-content")?.checkVisibility()) {
        (titleInput.current ?? workspace.current?.querySelector<HTMLButtonElement>(".notebook-empty-actions button"))
          ?.focus({ preventScroll: true });
      }
      setEditorFocus(current => current === editorFocus ? undefined : current);
    });
    return () => cancelAnimationFrame(frame);
  }, [busy, editorFocus, selectedId]);
  const original = note?.format === "document" ? note.attachments[0] : undefined;
  const resolveAttachment = useCallback(
    (id: string) => client.getNoteAttachment(selectedId!, id, options),
    [client, selectedId, options],
  );
  const addAttachment = useCallback(
    async (file: File) => {
      const resource = await client.uploadNoteAttachment(selectedId!, file, options);
      const current = selectedId && sessions.current.get(selectedId);
      if (!current || layout.current?.activeId !== selectedId) throw new Error("笔记已切换。");
      if (!current.note.attachments.some((existing) => existing.id === resource.id)) {
        current.note = { ...current.note, attachments: [...current.note.attachments, resource] };
        redraw((i) => i + 1);
      }
      return resource.id;
    },
    [client, selectedId, options],
  );
  const renderAttachment = useCallback(
    (id: string, name: string) => (
      <AttachmentView
        key={id}
        id={id}
        name={sessions.current.get(selectedId!)?.note.attachments.find((file) => file.id === id)?.name || name}
        noteId={selectedId!}
        options={options}
      />
    ),
    [selectedId, options],
  );
  const changeSearch = useCallback((value: string) => {
    searchRequest.current?.abort();
    setSearching(false);
    setBodyMatches(null);
    setEditorSearch(undefined);
    setSearch(value);
  }, []);
  const lastLocate = useRef(locateRequest);
  useEffect(() => {
    if (lastLocate.current === locateRequest) return;
    lastLocate.current = locateRequest;
    changeSearch("");
    const parent = selectedId ? tree.noteParents[selectedId] ?? null : folderId;
    setReveal(previous => ({ folderId: parent, noteId: selectedId, stamp: (previous?.stamp ?? 0) + 1 }));
  }, [locateRequest, selectedId, tree.noteParents, folderId, changeSearch]);
  const searchBody = async () => {
    if (busyRef.current) return;
    searchRequest.current?.abort();
    const query = search.trim();
    if (!query) {
      setBodyMatches(null);
      return;
    }
    const request = new AbortController();
    searchRequest.current = request;
    setSearching(true);
    try {
      // Search the just-written text as well as already persisted notes. Keep
      // cancellation live while saving so an old query cannot replace a new one.
      await saveAll();
      if (!mounted.current || request.signal.aborted) return;
      const matches = await client.listNotes({
        ...options,
        query,
        signal: request.signal,
      });
      if (mounted.current && !request.signal.aborted) setBodyMatches(new Set(matches.map((item) => item.id)));
    } catch (cause) {
      if (mounted.current && !request.signal.aborted) {
        setBodyMatches(null);
        void report("笔记正文搜索失败", cause);
      }
    } finally {
      if (mounted.current && !request.signal.aborted) setSearching(false);
    }
  };
  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    return notes
      .filter(item => !query || notebookFilename(item).toLowerCase().includes(query) || bodyMatches?.has(item.id))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.title.localeCompare(b.title));
  }, [notes, search, bodyMatches]);
  const summaries = useMemo(() => new Map(notes.map(row => [row.id, row])), [notes]);
  const foldersById = useMemo(() => new Map(tree.folders.map(folder => [folder.id, folder])), [tree.folders]);
  const matchingFolders = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase();
    return needle ? tree.folders.filter(folder => folder.name.toLocaleLowerCase().includes(needle)).length : 0;
  }, [search, tree.folders]);
  const openTabs = (layout.current?.ids ?? []).map(id => {
    const entry = sessions.current.get(id);
    const item = entry?.note ?? summaries.get(id);
    return { id, title: item?.title || "无标题", format: item?.format ?? "markdown", originalFilename: item?.originalFilename,
      parentName: foldersById.get(tree.noteParents[id])?.name, status: entry?.status, appearance: tree.appearances?.[id] };
  });
  const breadcrumb = useMemo(() => {
    const path: { name: string; id: string | null }[] = [];
    const visited = new Set<string>();
    let id: string | null = selectedId ? tree.noteParents[selectedId] ?? null : folderId;
    while (id && !visited.has(id)) {
      const folder = foldersById.get(id);
      if (!folder) break;
      visited.add(id);
      path.unshift({ name: folder.name, id: folder.id });
      id = folder.parentId;
    }
    return [{ name: "笔记库", id: null }, ...path];
  }, [tree.noteParents, foldersById, folderId, selectedId]);
  const parentCrumb = breadcrumb[breadcrumb.length - 1];
  const crumbAppearance = parentCrumb.id ? tree.appearances?.[parentCrumb.id] : undefined;
  const tabStrip = (
    <NotebookTabStrip
      tabs={openTabs}
      activeId={selectedId}
      disabled={!!busy || !loaded}
      select={choose}
      reorder={(id, target, side) => {
        const current = layout.current;
        if (!current || busyRef.current) return;
        const next = reorderTab(current, id, target, side);
        if (next !== current) setLayout(next);
      }}
      close={closeTab}
      create={() => create("markdown")}
    />
  );
  return (
    <div className="notebook-workspace" ref={workspace}>
      {sidebarTarget && createPortal(
        <aside className="notebook-index" aria-label="笔记列表">
          <form
            className="notebook-search"
            role="search"
            title="输入时筛选标题，回车搜索正文"
            onSubmit={(event) => {
              event.preventDefault();
              if (!searching && !busy && loaded) void searchBody();
            }}
          >
            <button type="submit" aria-label="搜索正文" title="搜索正文（Enter）"
              disabled={!search.trim() || searching || !!busy || !loaded}>
              <icons.Search size={15} aria-hidden="true" />
            </button>
            <input
              aria-label="搜索笔记，回车搜索正文"
              placeholder="搜索笔记"
              ref={searchInput}
              value={search}
              onChange={(e) => changeSearch(e.target.value)}
              onKeyDown={event => {
                if (event.key !== "Escape" || !search || event.nativeEvent.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                event.stopPropagation();
                changeSearch("");
              }}
            />
            {search && (
              <button type="button" aria-label="清空搜索" title="清空搜索" onClick={() => {
                changeSearch("");
                searchInput.current?.focus();
              }}>
                <icons.X size={13} />
              </button>
            )}
            {!search && <kbd>Ctrl K</kbd>}
          </form>
          {search.trim() && <div className="notebook-search-feedback">
            <span role="status" aria-live="polite">{searching ? "正在搜索正文…" :
              `${bodyMatches ? "标题和正文" : "标题"} · ${filtered.length} 篇${matchingFolders ? " · " + matchingFolders + " 个文件夹" : ""}`}</span>
          </div>}
          <NotebookIndex
            noteCount={notes.length}
            canAdd={loaded && sidebarOpen}
            addCommands={{ createNote: create, importFiles: () => chooser.current?.click(), importFolder: () => folderChooser.current?.click() }}
            onNotify={notify}
            rows={filtered}
            selected={selectedId}
            busy={!!busy}
            choose={id => {
              if (bodyMatches && search.trim()) setEditorSearch(previous => ({
                noteId: id, query: search.trim(), stamp: (previous?.stamp ?? 0) + 1,
              }));
              choose(id);
            }}
            tree={tree}
            folderId={folderId}
            selectFolder={setFolderId}
            reveal={reveal}
            options={options}
            refresh={refresh}
            search={search}
            clearSearch={() => changeSearch("")}
            emptyMessage={loaded && search && !filtered.length ?
              (bodyMatches ? "标题和正文中没有匹配的笔记" : "标题中没有匹配，试试搜索正文") : undefined}
          />
        </aside>, sidebarTarget
      )}
      <NotebookReadingArea active={!!note} busy={!!busy}>
        {titlebarTarget === undefined ? tabStrip : titlebarTarget && createPortal(tabStrip, titlebarTarget)}
        <div className="notebook-statusbar">
          <nav aria-label="笔记路径" className="notebook-breadcrumb">
            <NotebookItemGlyph item={parentCrumb} parentName={breadcrumb.length > 2 ? breadcrumb.at(-2)?.name : undefined}
              icon={crumbAppearance?.icon} color={crumbAppearance?.color} open size={14} motion="static" />
            {breadcrumb.map((part, index) => <span key={part.id ?? "root"}>{index > 0 && <icons.ChevronRight size={11} aria-hidden="true" />}
              <button type="button" disabled={!!busy} title={"在目录中定位：" + part.name} onClick={() => {
                changeSearch(""); onSidebarOpenChange(true);
                setReveal(previous => ({ folderId: part.id, stamp: (previous?.stamp ?? 0) + 1 }));
              }}><span data-button-content>{part.name}</span></button>
            </span>)}
          </nav>
          <div className="notebook-save-state" data-status={active?.status} aria-live="polite">
            {busy ? <icons.Loader2 className="spin" size={13} /> : active?.status === "saved" ? <icons.Check size={13} /> : null}
            <span title={busy || undefined}>{busy || (active ? statusLabel[active.status] : "")}</span>
          </div>
          {importRequest.current && <button className="nb-icon" type="button" disabled={importStopping}
            aria-label="停止导入" title={importStopping ? "正在停止…" : "停止导入，保留已完成的文件"} onClick={() => {
              importRequest.current?.abort(); setImportStopping(true);
            }}><icons.Square size={15} aria-hidden="true" /></button>}
          {active && (
            <button type="button" className="nb-icon" ref={noteActionsTrigger} title="笔记操作" aria-label="笔记操作"
              aria-haspopup="menu" aria-expanded={noteActionsOpen} aria-controls={noteActionsOpen ? "notebook-note-actions" : undefined} disabled={!!busy}
              onClick={() => setNoteActionsOpen(open => !open)} onKeyDown={event => {
                if (event.key === "ArrowDown") { event.preventDefault(); setNoteActionsOpen(true); }
              }}>
              <icons.MoreHorizontal size={17} />
            </button>
          )}
        </div>
        {loadError && <div className="notebook-message" role="alert">
          {loadError}
          <button aria-label="重新加载笔记库" title="重新加载笔记库" onClick={() => void refreshInBackground()}><icons.RefreshCw size={15} aria-hidden="true" /></button>
        </div>}
        {pendingNotices.length > 0 && <div className="notebook-message" role="alert">
          {pendingNotices.length === 1
            ? `「${pendingNotices[0].request.title}」尚未送达通知中心。${pendingNotices[0].request.summary}`
            : `有 ${pendingNotices.length} 条笔记通知尚未送达通知中心。`}
          <button aria-label="重试发送" title="重试发送" onClick={() => void retryNotifications()}><icons.RefreshCw size={15} aria-hidden="true" /></button>
        </div>}
        {orphans
          .filter((item) => !sessions.current.has(item.id))
          .map((draft) => (
            <div className="notebook-message" key={draft.key}>
              “{draft.title}”的原笔记已删除，可恢复本机草稿。附件需重新添加。
              <button
                disabled={!!busy}
                onClick={() =>
                  void run("恢复", async () => {
                    await waitForInsertions();
                    const snapshot = await loadDraft(libraryId, draft);
                    const copy = await client.createNote(
                      {
                        ...snapshot.fields,
                        folderId,
                        format: snapshot.fields.format === "document" ? "markdown" : snapshot.fields.format,
                      },
                      options,
                    );
                    await removeDraft(libraryId, draft.id, draft.key);
                    if (mounted.current) {
                      show(copy);
                      await refreshInBackground();
                    }
                  })
                }
              >
                <span data-button-content>恢复为新笔记</span>
              </button>
              <button
                disabled={!!busy}
                onClick={() => void run("处理", async () => {
                  await removeDraft(libraryId, draft.id, draft.key);
                  setOrphans((rows) => rows.filter((item) => item.key !== draft.key));
                })}
              >
                <span data-button-content>放弃草稿</span>
              </button>
            </div>
          ))}
        {active?.otherDrafts.map((draft) => (
          <div className="notebook-message" key={draft.key}>
            <span>
              这篇笔记还有一份本机草稿
              {draft.updatedAt ? " · " + new Date(draft.updatedAt).toLocaleString() : ""}。
              {draft.preview || draft.title}
            </span>
            <button
              disabled={!!busy || active.status !== "saved"}
              onClick={() => void run("恢复", async () => active.restoreOtherDraft(draft))}
            >
              <span data-button-content>恢复此版本</span>
            </button>
            <button
              disabled={!!busy}
              onClick={() => void run("处理", async () => active.dismissOtherDraft(draft))}
            >
              <span data-button-content>放弃此版本</span>
            </button>
          </div>
        ))}
        {active?.status === "deleted" && (
          <div className="notebook-message">
            <button
              disabled={!!busy}
              onClick={() =>
                void run("恢复", async () => {
                  const { title, markdown, styles, format } = active.note;
                  const copy = await client.createNote(
                    { title, markdown, styles, folderId, format: format === "document" ? "markdown" : format },
                    options,
                  );
                  await active.clearDraft();
                  if (mounted.current) {
                    setLayout(retainTabs(layout.current!, id => id !== active.note.id));
                    show(copy);
                    await refreshInBackground();
                  }
                })
              }
            >
              <span data-button-content>恢复为新笔记</span>
            </button>
            <button
              disabled={!!busy}
              onClick={() => void run("处理", async () => {
                await active.clearDraft();
                if (!mounted.current) return;
                setLayout(retainTabs(layout.current!, id => id !== active.note.id));
                await refreshInBackground();
              })}
            >
              <span data-button-content>放弃草稿</span>
            </button>
          </div>
        )}
        {active?.error && active.status !== "conflict" && (
          <div className="notebook-message" role="status">
            {active.error}
            {active.status === "failed" && (
              <button aria-label="重试保存" title="重试保存" onClick={() => void active.flush().catch(() => {})}><icons.RefreshCw size={15} aria-hidden="true" /></button>
            )}
          </div>
        )}
        {active?.status === "conflict" && (
          <div className="notebook-message" role="alert">
            另一处已保存了更新。本机草稿仍保留，可先比较两份内容。
            <button disabled={!!busy} onClick={() => setConflictSession(active)}>
              <span data-button-content>比较版本…</span>
            </button>
            <button disabled={!!busy} onClick={() => void run("导出", () => exportNote(active.note, options))}>
              <span data-button-content>导出本机草稿</span>
            </button>
          </div>
        )}
        {note && active ? (
          <div
            key="writing"
            className="notebook-writing"
            role="tabpanel"
            id="nb-active-document"
            aria-labelledby={"nb-tab-" + note.id}
            ref={(node) => {
              if (node) node.inert = Boolean(busy);
            }}
          >
            <div className="notebook-title-row">
              <input
                ref={titleInput}
                className="notebook-title"
                aria-label="笔记标题"
                maxLength={240}
                placeholder="无标题"
                value={note.title}
                onChange={(e) => active.edit({ title: e.target.value })}
              />
              {original && <button type="button" className="nb-icon" disabled={!!busy}
                aria-label={annotating ? "查看原件" : "编辑批注"} title={annotating ? "查看原件" : "编辑批注"} onClick={event => {
                if (tabView) void run("切换", async () => {
                  await waitForInsertions();
                  tabView.annotating = !annotating;
                  redraw(i => i + 1);
                }, event.currentTarget);
              }}>
                {annotating ? <icons.Eye size={15} aria-hidden="true" /> : <icons.Pencil size={15} aria-hidden="true" />}
              </button>}
            </div>
            {original && !annotating ? (
              <div className="notebook-original">
                <AttachmentView
                  key={note.id}
                  noteId={note.id}
                  options={options}
                  id={original.id}
                  name={original.name}
                  noteTitle={note.title}
                  view={tabView}
                />
              </div>
            ) : (
              <NoteEditor
                onNotify={notify}
                key={note.id}
                focusRequest={!busy && editorFocus?.noteId === note.id ? editorFocus.stamp : undefined}
                focusOrigin={editorFocus?.origin}
                annotationAttachmentId={original?.id}
                searchRequest={editorSearch?.noteId === note.id ? editorSearch : undefined}
                tabView={tabView}
                onPendingInsert={trackInsert}
                format={note.format === "html" ? "html" : "markdown"}
                value={note.markdown}
                onChange={(markdown) => active.edit({ markdown })}
                styles={note.styles}
                onStylesChange={(styles) => active.edit({ styles })}
                addAttachment={addAttachment}
                resolveAttachment={resolveAttachment}
                renderAttachment={renderAttachment}
              />
            )}
          </div>
        ) : (
          <div key="empty" className="notebook-empty">
            <icons.Notepad size={38} />
            <h2>{loaded ? "打开或新建笔记" : "正在打开笔记库…"}</h2>
            {loaded && (
              <div className="notebook-empty-actions">
              <LiquidGlassButton aria-label="新建 Markdown 笔记" title="新建 Markdown 笔记" disabled={!!busy} onClick={() => create("markdown")}>
                <icons.Plus size={17} aria-hidden="true" />
              </LiquidGlassButton>
              {notes.length > 0 && <button aria-label="查找笔记" title="查找笔记" onClick={() => {
                onSidebarOpenChange(true); requestAnimationFrame(() => searchInput.current?.focus());
              }}><icons.Search size={17} aria-hidden="true" /></button>}
              </div>
            )}
          </div>
        )}
      </NotebookReadingArea>
      {active && <AnchoredOverlay id="notebook-note-actions" rootId="plugin-view" role="group" ariaLabel="笔记操作" className="context-menu"
        anchor={noteActionsTrigger.current} open={noteActionsOpen} onDismiss={() => setNoteActionsOpen(false)}
        onPresenceChange={setNoteActionsPresent} preferredWidth={192} placement="bottom-end">
        <OverlayMenuList ariaLabel="笔记操作">
          <OverlayMenuItem aria-label="导出笔记" title="导出正文和附件" icon={<icons.Download size={15} />} onClick={() => {
            void run("导出", async () => {
              await waitForInsertions();
              await exportNote(active.note, options);
            });
          }}>导出笔记</OverlayMenuItem>
          <OverlayMenuItem aria-label="删除当前笔记" icon={<icons.Trash2 size={15} />} danger onClick={() => {
            setNoteActionsOpen(false);
            setDeleteError("");
            setConfirmDelete(true);
          }}>删除当前笔记…</OverlayMenuItem>
        </OverlayMenuList>
      </AnchoredOverlay>}
      {confirmDelete && !noteActionsPresent && note && <ModalSurface id="notebook-delete" rootId="file-operation" role="alertdialog"
        className="file-operation-dialog" open busy={!!busy} ariaLabelledBy="notebook-delete-title"
        ariaDescribedBy="notebook-delete-description" initialFocusRef={cancelDelete} restoreFocusRef={noteActionsTrigger}
        onDismiss={() => { if (!busyRef.current) setConfirmDelete(false); }}>
        <OverlayDialogHeader title="删除笔记？" titleId="notebook-delete-title" />
        <OverlayDialogBody>
          <p id="notebook-delete-description" className="overlay-dialog-text">
            将删除《{note.title || "无标题"}》{note.attachments.length ? `及其 ${note.attachments.length} 个附件` : ""}。此操作将随资料库同步。
          </p>
          {deleteError && <OverlayInlineStatus tone="error">{deleteError}</OverlayInlineStatus>}
          <OverlayDialogActions>
            <LiquidGlassButton type="button" className="overlay-dialog-button" ref={cancelDelete} disabled={!!busy}
              onClick={() => setConfirmDelete(false)}><span data-button-content>取消</span></LiquidGlassButton>
            <LiquidGlassButton type="button" className="overlay-dialog-button" disabled={!!busy}
              onClick={remove} tone="danger"><span data-button-content>{busy ? "正在删除…" : "确认删除"}</span></LiquidGlassButton>
          </OverlayDialogActions>
        </OverlayDialogBody>
      </ModalSurface>}
      {conflictSession && <NoteConflictDialog key={conflictSession.note.id} local={conflictSession.note} options={options}
        onResolve={async (keepDraft, revision) => {
          await conflictSession.resolve(keepDraft, revision);
          void refreshInBackground();
        }} onClose={() => setConflictSession(undefined)} />}
      <input
        hidden
        type="file"
        ref={chooser}
        multiple
        accept={importFormats}
        onChange={(e) => {
          importFiles(e.target.files);
          e.target.value = "";
        }}
      />
      <input
        hidden
        type="file"
        ref={folderChooser}
        multiple
        {...{ webkitdirectory: "" }}
        onChange={(e) => {
          importFiles(e.target.files);
          e.target.value = "";
        }}
      />
    </div>
  );
}
