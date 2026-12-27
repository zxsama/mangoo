import { type RefObject, useEffect, useReducer, useRef, useState } from "react";
import { Check, FolderMinus, FolderOpen, FolderPlus, Library, Minus, MoreHorizontal, Notepad, Palette, X } from "../../design/icons";
import { createCoreClient } from "../../core/client";
import {
  listLibraries,
  forgetLibraryEntry,
  getDesktopBridge,
  getDesktopShellActions,
  openPath,
  openPluginsWindow,
  pickNativeFolder,
  setLibraryIcon,
  switchLibrary,
  subscribeLibraryRegistry,
} from "../../core/desktop";
import type { LibrarySummary } from "../../core/libraryTypes";
import {
  createLibraryErrorReportAttempt,
  reportLibraryError,
  type NotificationLibraryContext,
} from "../../core/notificationReporting";
import { REMOVE_ROOT_CONFIRM } from "../../core/removeRootConfirm";
import type { LibraryState } from "../../core/useLibraryData";
import { LiquidGlassButton } from "../../design/liquid-glass";
import {
  AnchoredOverlay,
  ModalSurface,
  OverlayDialogActions,
  OverlayDialogBody,
  OverlayDialogHeader,
  OverlayInlineStatus,
  OverlayMenuItem,
  OverlayMenuList,
  OverlayMenuSearchField,
  OVERLAY_VIEWPORT_GUTTER_PX,
  pointOverlayAnchor,
  useOverlayStack,
} from "../../design/overlays";
import {
  DEFAULT_LIBRARY_COLOR,
  DEFAULT_LIBRARY_ICON,
  LibraryGlyph,
} from "./libraryGlyph";
import { LibraryAppearanceEditor } from "./LibraryAppearanceEditor";
import { ManagedLibraryWizard } from "./ManagedLibraryWizard";
import { OpenLibraryDialog } from "./OpenLibraryDialog";
import { libraryOperationError } from "./libraryOperationError";
import { PluginContributionsSlot } from "../plugins/PluginContributionsSlot";
import {
  INITIAL_LIBRARY_SWITCHER_INTERACTION_STATE,
  librarySwitcherInteractionReducer,
} from "./librarySwitcherState";

const LIBRARY_SWITCHER_FALLBACK_ANCHOR = pointOverlayAnchor(
  OVERLAY_VIEWPORT_GUTTER_PX,
  OVERLAY_VIEWPORT_GUTTER_PX,
);
const SUBMENU_HOVER_CLOSE_DELAY_MS = 180;

export interface LibrarySwitcherProps {
  workspaces?: { id: string; name: string; selected: boolean; enter: () => void }[];
  onReturnToLibrary?: () => void;
  notebookEnabled: boolean;
  anchor: HTMLElement | null;
  autoFocus: boolean;
  library: LibraryState;
  notificationContext: NotificationLibraryContext | null;
  onClose: () => void;
  open: boolean;
  restoreFocusTarget: HTMLElement | null;
}

function failureMessage(cause: unknown): string {
  return libraryOperationError(cause);
}

function ensureDesktopMutationSucceeded(
  result: { error?: string; ok: boolean },
  fallbackMessage: string,
): void {
  if (!result.ok) throw new Error(result.error ?? fallbackMessage);
}

export function RootRemovalDialog({ name, pending, rootId, restoreFocusRef, onCancel, onConfirm }: {
  name: string | null;
  pending: boolean;
  rootId: "library" | "file-operation";
  restoreFocusRef: RefObject<HTMLElement | null>;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogId = rootId === "library" ? "library-remove-confirm" : "folder-remove-confirm";
  return (
    <ModalSurface
      ariaDescribedBy={dialogId + "-description"}
      ariaLabelledBy={dialogId + "-title"}
      busy={pending}
      className="library-remove-confirm"
      id={dialogId}
      initialFocusRef={cancelRef}
      onDismiss={() => { if (!pending) onCancel(); }}
      open={name !== null}
      restoreFocusRef={restoreFocusRef}
      role="alertdialog"
      rootId={rootId}
    >
      <OverlayDialogHeader
        description={REMOVE_ROOT_CONFIRM.body}
        descriptionId={dialogId + "-description"}
        title={name === null ? "" : REMOVE_ROOT_CONFIRM.title(name)}
        titleId={dialogId + "-title"}
      />
      <OverlayDialogActions>
        <LiquidGlassButton disabled={pending} onClick={onCancel} ref={cancelRef} type="button">
          {REMOVE_ROOT_CONFIRM.cancelLabel}
        </LiquidGlassButton>
        <LiquidGlassButton disabled={pending} onClick={() => void onConfirm()} tone="danger" type="button">
          {REMOVE_ROOT_CONFIRM.confirmLabel}
        </LiquidGlassButton>
      </OverlayDialogActions>
    </ModalSurface>
  );
}

export function LibrarySwitcher({
  workspaces = [],
  onReturnToLibrary,
  anchor,
  autoFocus,
  notebookEnabled,
  library,
  notificationContext,
  onClose,
  open,
  restoreFocusTarget,
}: LibrarySwitcherProps) {
  const overlays = useOverlayStack();
  const [libs, setLibs] = useState<LibrarySummary[]>([]);
  const [query, setQuery] = useState("");
  const [wizardOpen, setWizardOpen] = useState(false);
  const [creationKind, setCreationKind] = useState<"notes" | "media">("media");
  const [firstRun, setFirstRun] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ libraryId: string; anchor: HTMLButtonElement } | null>(null);
  const [nestedAutoFocus, setNestedAutoFocus] = useState(false);
  const [forgetTarget, setForgetTarget] = useState<LibrarySummary | null>(null);
  const [forgetPending, setForgetPending] = useState(false);
  const [forgetError, setForgetError] = useState<string | null>(null);
  const [openDialog, setOpenDialog] = useState(false);
  const [interaction, dispatch] = useReducer(
    librarySwitcherInteractionReducer,
    INITIAL_LIBRARY_SWITCHER_INTERACTION_STATE,
  );
  const removeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const nestedCloseTimerRef = useRef<number | null>(null);
  const lastIconLibraryRef = useRef<LibrarySummary | null>(null);
  const removeStateKindRef = useRef(interaction.remove.kind);
  const forgetOpenRef = useRef(forgetTarget !== null);
  removeStateKindRef.current = interaction.remove.kind;
  forgetOpenRef.current = forgetTarget !== null;
  const searchRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(false);
  const previousOpenRef = useRef(open);
  const reloadGenerationRef = useRef(0);
  const sessionGenerationRef = useRef(0);
  const removePendingRef = useRef<number | null>(null);
  const wizardRestoreFocusRef = useRef<HTMLElement | null>(null);
  const forgetPendingRef = useRef(false);
  const forgetCancelRef = useRef<HTMLButtonElement>(null);
  const forgetTriggerRef = useRef<HTMLElement | null>(null);

  const cancelNestedClose = () => {
    if (nestedCloseTimerRef.current !== null) {
      window.clearTimeout(nestedCloseTimerRef.current);
      nestedCloseTimerRef.current = null;
    }
  };

  const dismissOpenNestedSync = (actionMenuId: string) => {
    if (removeStateKindRef.current !== "closed" || forgetOpenRef.current) return false;
    const openChildCount = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-overlay-layer-kind="nested"]:not([aria-hidden="true"]):not([data-overlay-state="closing"])',
      ),
    ).filter((node) => node.id !== actionMenuId).length;
    for (let index = 0; index < openChildCount; index += 1) {
      if (!overlays.dismissTop()) return false;
    }
    return true;
  };

  const scheduleNestedClose = (actionMenuId: string) => {
    if (
      interaction.nested.kind === "closed" ||
      removeStateKindRef.current !== "closed" ||
      forgetOpenRef.current
    ) {
      return;
    }
    cancelNestedClose();
    nestedCloseTimerRef.current = window.setTimeout(() => {
      nestedCloseTimerRef.current = null;
      if (dismissOpenNestedSync(actionMenuId)) {
        dispatch({ type: "close-nested" });
      }
    }, SUBMENU_HOVER_CLOSE_DELAY_MS);
  };

  const openNested = (
    kind: "icon" | "remove",
    libraryId: string,
    anchorEl: HTMLButtonElement,
    autoFocusSubmenu: boolean,
  ) => {
    cancelNestedClose();
    if (kind === "remove") {
      removeTriggerRef.current = anchorEl;
    }
    if (
      interaction.nested.kind === kind &&
      interaction.nested.libraryId === libraryId
    ) {
      if (autoFocusSubmenu) setNestedAutoFocus(true);
      if (interaction.nested.anchor !== anchorEl) {
        dispatch({ anchor: anchorEl, kind, libraryId, type: "open-nested" });
      }
      return;
    }
    if (
      interaction.nested.kind !== "closed" &&
      !dismissOpenNestedSync(`library-actions-${libraryId}`)
    ) {
      return;
    }
    setNestedAutoFocus(autoFocusSubmenu);
    dispatch({ anchor: anchorEl, kind, libraryId, type: "open-nested" });
  };

  useEffect(() => {
    mountedRef.current = true;
    void reload(true);
    return () => {
      mountedRef.current = false;
      cancelNestedClose();
      reloadGenerationRef.current += 1;
      sessionGenerationRef.current += 1;
    };
  }, []);

  useEffect(() => subscribeLibraryRegistry(() => {
    if (mountedRef.current) void reload();
  }), []);

  useEffect(() => {
    if (interaction.nested.kind === "closed") {
      cancelNestedClose();
      return;
    }
    const activeActionMenuId = menu ? `library-actions-${menu.libraryId}` : null;
    const handleMouseOver = (event: Event) => {
      if (!(event.target instanceof Element)) return;
      const layer = event.target.closest<HTMLElement>("[data-overlay-layer-kind]");
      if (layer && layer.id !== "library-root" && layer.id !== activeActionMenuId) {
        cancelNestedClose();
      }
    };
    document.addEventListener("mouseover", handleMouseOver, true);
    return () => {
      document.removeEventListener("mouseover", handleMouseOver, true);
    };
  }, [interaction.nested.kind, menu]);

  useEffect(() => {
    const wasOpen = previousOpenRef.current;
    previousOpenRef.current = open;
    sessionGenerationRef.current += 1;
    if (open) {
      void reload();
      return;
    }
    if (wasOpen) {
      reloadGenerationRef.current += 1;
      removePendingRef.current = null;
      cancelNestedClose();
      setMenu(null);
      setNestedAutoFocus(false);
      setForgetTarget(null);
      dispatch({ type: "close-root" });
    }
  }, [open]);

  function ownsSession(generation: number): boolean {
    return mountedRef.current && generation === sessionGenerationRef.current;
  }

  async function reportFailure(source: string, target: string, cause: unknown): Promise<void> {
    const attempt = createLibraryErrorReportAttempt(notificationContext);
    await reportLibraryError(attempt, {
      code: `${source}-failed`,
      message: failureMessage(cause),
      source,
      target,
    });
  }

  async function reload(detectFirstRun = false): Promise<void> {
    const generation = ++reloadGenerationRef.current;
    setLoading(true);
    setError(null);
    try {
      const nextLibraries = await listLibraries();
      if (!mountedRef.current || generation !== reloadGenerationRef.current) return;
      setLibs(nextLibraries);
      setLoading(false);
      if (detectFirstRun && nextLibraries.length === 0) {
        setFirstRun(true);
        wizardRestoreFocusRef.current = restoreFocusTarget;
        overlays.openRoot("managed-library");
        setWizardOpen(true);
      }
    } catch (cause) {
      if (!mountedRef.current || generation !== reloadGenerationRef.current) return;
      setLoading(false);
      setError(failureMessage(cause));
      await reportFailure("library-list", "library-registry", cause);
    }
  }

  async function runMutation(
    source: string,
    target: string,
    operation: () => Promise<void>,
  ): Promise<boolean> {
    const session = sessionGenerationRef.current;
    setError(null);
    try {
      await operation();
      return true;
    } catch (cause) {
      if (ownsSession(session)) setError(failureMessage(cause));
      await reportFailure(source, target, cause);
      return false;
    }
  }

  const filtered = libs.filter((item) => notebookEnabled || item.kind !== "notes").filter(
    (item) =>
      item.name.toLowerCase().includes(query.trim().toLowerCase()) ||
      item.databasePath.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const removeTarget = interaction.remove.kind === "closed" ? null : interaction.remove;
  const removePending = interaction.remove.kind === "pending";

  async function onSwitch(item: LibrarySummary) {
    if (item.availability !== "available") return;
    if (item.active) {
      onClose();
      if (workspaces.some(workspace => workspace.selected)) { onReturnToLibrary?.(); }
      return;
    }
    onClose();
    await runMutation("library-switch", item.libraryUuid, async () => {
      ensureDesktopMutationSucceeded(await switchLibrary(item.libraryUuid), "Library switch failed");
      onReturnToLibrary?.();
    });
  }

  function openManagedLibraryWizard(kind: "media" | "notes") {
    setCreationKind(kind);
    wizardRestoreFocusRef.current = restoreFocusTarget;
    setFirstRun(false);
    overlays.openRoot("managed-library");
    setWizardOpen(true);
  }

  function closeManagedLibraryWizard() {
    setWizardOpen(false);
    overlays.closeRoot("managed-library");
  }

  function openExistingLibraryDialog() {
    wizardRestoreFocusRef.current = restoreFocusTarget;
    overlays.openRoot("managed-library");
    setOpenDialog(true);
  }

  async function confirmForget() {
    if (!forgetTarget || forgetPendingRef.current) return;
    const session = sessionGenerationRef.current;
    forgetPendingRef.current = true;
    setForgetPending(true);
    setForgetError(null);
    try {
      await forgetLibraryEntry(forgetTarget.libraryUuid);
      if (ownsSession(session)) {
        cancelNestedClose();
        setForgetTarget(null);
        setMenu(null);
        setNestedAutoFocus(false);
        dispatch({ type: "close-root" });
        void reload();
      }
    } catch (cause) {
      if (ownsSession(session)) setForgetError(failureMessage(cause));
      await reportFailure("library-forget", forgetTarget.libraryUuid, cause);
    } finally {
      forgetPendingRef.current = false;
      if (mountedRef.current) setForgetPending(false);
    }
  }

  async function onAddFolder() {
    const session = sessionGenerationRef.current;
    let folder: string | null;
    try {
      folder = await pickNativeFolder();
    } catch (cause) {
      await reportFailure("library-add-root", "folder-picker", cause);
      return;
    }
    if (!folder) return;
    const activeLibrary = libs.find((item) => item.active);
    const succeeded = await runMutation(
      "library-add-root",
      folder,
      async () => {
        const active = await createCoreClient().getActiveLibrary();
        if (!activeLibrary || active.library?.libraryUuid !== activeLibrary.libraryUuid) {
          throw new Error("活动资源库已改变，请重新选择文件夹。");
        }
        await library.addRoot(folder);
      },
    );
    if (succeeded) {
      if (ownsSession(session)) void reload();
    }
  }

  async function confirmRootRemoval() {
    if (interaction.remove.kind !== "confirming" || removePendingRef.current !== null) return;
    const session = sessionGenerationRef.current;
    const target = interaction.remove;
    removePendingRef.current = session;
    dispatch({ type: "begin-remove" });
    let removalSucceeded = false;
    const requestSucceeded = await runMutation(
      "library-remove-root",
      String(target.rootId),
      async () => {
        removalSucceeded = await library.removeRoot(target.rootId);
      },
    );
    const succeeded = requestSucceeded && removalSucceeded;
    if (removePendingRef.current === session) removePendingRef.current = null;
    if (!ownsSession(session)) return;
    if (!succeeded) {
      dispatch({ type: "fail-remove" });
      return;
    }
    dispatch({ type: "complete-remove" });
    void reload();
  }

  const searchField = (
    <OverlayMenuSearchField
      aria-label="搜索资源库"
      onChange={(event) => {
        cancelNestedClose();
        setQuery(event.target.value);
        setMenu(null);
        setNestedAutoFocus(false);
        dispatch({ type: "close-root" });
      }}
      onClear={() => {
        cancelNestedClose();
        setQuery("");
        setMenu(null);
        setNestedAutoFocus(false);
        dispatch({ type: "close-root" });
      }}
      placeholder="搜索资源库"
      inputRef={searchRef}
      value={query}
    />
  );

  const closeButton = (
    <button
      aria-label="关闭资源库面板"
      className="library-switcher-close"
      data-interactive-pointer-target="true"
      onClick={onClose}
      type="button"
    >
      <X aria-hidden="true" size={14} />
    </button>
  );

  const libraryRows = filtered.map((item) => {
    const icon = item.icon ?? DEFAULT_LIBRARY_ICON;
    const color = item.color ?? DEFAULT_LIBRARY_COLOR;
    const menuOpen = menu?.libraryId === item.libraryUuid;
    const nested = interaction.nested;
    const iconMenuOpen = menuOpen && nested.kind === "icon" && nested.libraryId === item.libraryUuid;
    const removeMenuOpen = menuOpen && item.active && nested.kind === "remove" && nested.libraryId === item.libraryUuid;
    const removeMenuAnchor = nested.kind === "remove" && nested.libraryId === item.libraryUuid ? nested.anchor : null;
    const menuId = `library-actions-${item.libraryUuid}`;
    return (
      <li
        aria-disabled={forgetPending || undefined}
        className={`library-switcher-row${item.active && !workspaces.some(w => w.selected) ? " active" : ""}`}
        data-interactive-pointer-owner="true"
        key={item.libraryUuid}
      >
        <button
          aria-current={item.active && !workspaces.some(w => w.selected) ? "true" : undefined}
          className="library-switcher-main"
          disabled={loading || item.availability !== "available" || forgetPending}
          onClick={() => void onSwitch(item)}
          title={`${item.name}\n${item.databasePath}${item.availability === "available" ? "" : "\n资源库暂不可用"}`}
          type="button"
        >
          <LibraryGlyph color={color} icon={icon} selected={item.active} size={24} />
          <span data-button-content className="library-switcher-identity">
            <span className="library-switcher-name">{item.name}</span>
            <span className="library-switcher-path">{item.kind === "notes" ? "笔记库 · " : ""}{item.databasePath}</span>
          </span>
          {item.active && !workspaces.some(w => w.selected) ? <Check aria-label="当前资源库" className="library-switcher-check" size={16} /> : null}
        </button>
        <button
          aria-controls={menuId}
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          aria-label={`${item.name} 的更多操作`}
          className="library-switcher-more"
          disabled={forgetPending}
          onClick={(event) => {
            cancelNestedClose();
            dispatch({ type: "close-root" });
            setNestedAutoFocus(false);
            setMenu(menuOpen ? null : { libraryId: item.libraryUuid, anchor: event.currentTarget });
          }}
          type="button"
        ><MoreHorizontal aria-hidden="true" size={20} /></button>
        <AnchoredOverlay anchor={menuOpen ? menu.anchor : null} ariaLabel={`${item.name} 的操作`} className="library-switcher-action-menu" fitToViewport id={menuId} onDismiss={() => { cancelNestedClose(); setMenu(null); setNestedAutoFocus(false); dispatch({ type: "close-root" }); }} open={menuOpen} parentId="library-root" placement="right-start" preferredWidth={232} role="group" rootId="library" surfaceRole="nested">
          <OverlayMenuList ariaLabel="资源库操作" className="overlay-titlebar-menu">
            <OverlayMenuItem
              aria-controls="library-appearance-editor"
              aria-expanded={iconMenuOpen}
              aria-label="更改图标"
              icon={<Palette size={16} />}
              onClick={(event) => {
                openNested("icon", item.libraryUuid, event.currentTarget, true);
              }}
              onMouseEnter={(event) => {
                openNested("icon", item.libraryUuid, event.currentTarget, false);
              }}
              submenu
            >
              图标与颜色
            </OverlayMenuItem>
            {getDesktopShellActions()?.openPath ? <OverlayMenuItem icon={<FolderOpen size={16} />} onClick={() => { cancelNestedClose(); void runMutation("library-open-location", item.libraryUuid, async () => { if (!await openPath(item.databasePath)) throw new Error("无法打开此文件夹，请检查位置是否可用。"); }).then((ok) => { if (ok) { setMenu(null); setNestedAutoFocus(false); dispatch({ type: "close-root" }); onClose(); } }); }} onMouseEnter={() => scheduleNestedClose(menuId)}>在文件资源管理器中打开</OverlayMenuItem> : null}
            {item.active && item.kind !== "notes" ? <>
              <div className="library-switcher-menu-separator" role="separator" />
              {getDesktopBridge()?.pickFolder ? <OverlayMenuItem aria-label="Add folder" icon={<FolderPlus size={16} />} onClick={() => { cancelNestedClose(); setMenu(null); setNestedAutoFocus(false); dispatch({ type: "close-root" }); onClose(); void onAddFolder(); }} onMouseEnter={() => scheduleNestedClose(menuId)}>添加文件夹…</OverlayMenuItem> : null}
              <OverlayMenuItem
                aria-controls="library-remove-folders"
                aria-expanded={removeMenuOpen}
                aria-label="Remove folder"
                icon={<FolderMinus size={16} />}
                onClick={(event) => {
                  openNested("remove", item.libraryUuid, event.currentTarget, true);
                }}
                onMouseEnter={(event) => {
                  openNested("remove", item.libraryUuid, event.currentTarget, false);
                }}
                submenu
              >
                移除文件夹…
              </OverlayMenuItem>
            </> : null}
            <div className="library-switcher-menu-separator" role="separator" />
            <OverlayMenuItem icon={<Minus size={16} />} onClick={(event) => { cancelNestedClose(); if (interaction.nested.kind !== "closed") { dismissOpenNestedSync(menuId); dispatch({ type: "close-nested" }); } forgetTriggerRef.current = event.currentTarget; setForgetError(null); setForgetTarget(item); }} onMouseEnter={() => scheduleNestedClose(menuId)}>从列表移除…</OverlayMenuItem>
          </OverlayMenuList>
          {error ? <div className="library-switcher-status" role="alert">{error}</div> : null}
        </AnchoredOverlay>
        {item.active ? <AnchoredOverlay anchor={removeMenuAnchor} ariaLabel="移除文件夹" id="library-remove-folders" onDismiss={() => { cancelNestedClose(); dispatch({ kind: "remove", type: "dismiss-nested" }); }} open={removeMenuOpen} parentId={menuId} placement="right-start" preferredWidth={232} role="menu" rootId="library" surfaceRole="nested">
          <OverlayMenuList ariaLabel="移除文件夹" autoFocus={nestedAutoFocus} className="library-switcher-remove-menu">
            {library.roots.length === 0 ? <div className="library-switcher-remove-menu-empty">没有可移除的文件夹</div> : library.roots.map((root) => <OverlayMenuItem className="library-switcher-remove-menu-item" icon={<FolderMinus size={16} />} key={root.id} onClick={() => { cancelNestedClose(); dispatch({ name: root.displayName, rootId: root.id, type: "open-remove-confirmation" }); }} title={root.displayName}>{root.displayName}</OverlayMenuItem>)}
          </OverlayMenuList>
        </AnchoredOverlay> : null}
      </li>
    );
  });

  const activeIconLibrary =
    menu &&
    interaction.nested.kind === "icon" &&
    interaction.nested.libraryId === menu.libraryId
      ? libs.find((entry) => entry.libraryUuid === menu.libraryId) ?? null
      : null;
  if (activeIconLibrary) {
    lastIconLibraryRef.current = activeIconLibrary;
  }
  const iconEditorLibrary = activeIconLibrary ?? lastIconLibraryRef.current;
  const activeIconMenuOpen = activeIconLibrary !== null;
  const activeIconMenuAnchor =
    activeIconMenuOpen && interaction.nested.kind === "icon" ? interaction.nested.anchor : null;

  const footerActions = (
    <>
      <button className="library-switcher-footer-action" data-interactive-pointer-target="true" onClick={() => openManagedLibraryWizard("media")} type="button"><Library aria-hidden="true" size={18} /><span data-button-content>创建资源库…</span></button>
      {notebookEnabled && <button className="library-switcher-footer-action" data-interactive-pointer-target="true" onClick={() => openManagedLibraryWizard("notes")} type="button"><Notepad aria-hidden="true" size={18} /><span data-button-content>创建笔记库…</span></button>}
      <button className="library-switcher-footer-action" data-interactive-pointer-target="true" onClick={openExistingLibraryDialog} type="button"><FolderOpen aria-hidden="true" size={18} /><span data-button-content>打开已有资源库…</span></button>
      <PluginContributionsSlot slot="library-menu" libraryUuid={libs.find((item) => item.active)?.libraryUuid ?? null} />
    </>
  );

  return (
    <>
      <AnchoredOverlay
        anchor={anchor ?? LIBRARY_SWITCHER_FALLBACK_ANCHOR}
        ariaLabel="资源库"
        autoFocus={autoFocus}
        className="library-switcher"
        id="library-root"
        initialFocusRef={searchRef}
        onDismiss={onClose}
        open={open}
        placement="bottom-start"
        preferredWidth={400}
        restoreFocusTarget={restoreFocusTarget}
        role="dialog"
        rootId="library"
      >
        <div className="library-switcher-header">
          {searchField}
          {closeButton}
        </div>
        <ul aria-busy={loading} aria-label="资源库列表" className="library-switcher-list">{libraryRows}</ul>
        {workspaces.filter((w) => w.name.toLowerCase().includes(query.trim().toLowerCase())).map((w) => (
          <div className="library-switcher-footer" key={w.id} role="group" aria-label="插件工作区">
            <button type="button" className="library-switcher-footer-action" data-interactive-pointer-target="true"
              aria-current={w.selected || undefined} onClick={() => { onClose(); w.enter(); }}>
              <Library size={18} aria-hidden="true" /><span data-button-content>{w.name}</span>{w.selected && <Check size={16} />}
            </button>
          </div>
        ))}
        {!libs.length && workspaces.some(w => w.selected) && <button type="button" className="library-switcher-footer-action"
          data-interactive-pointer-target="true" onClick={() => { onClose(); onReturnToLibrary?.(); openManagedLibraryWizard("media"); }}>返回选库</button>}
        {loading && libs.length === 0 ? <div className="library-switcher-status" role="status">正在加载资源库…</div> : !loading && filtered.length === 0 ? <div className="library-switcher-status" role="status">{query.trim() ? "未找到匹配的资源库" : "还没有资源库"}</div> : null}
        {error && !menu ? <div className="library-switcher-status" role="alert">{error}<button data-interactive-pointer-target="true" onClick={() => void reload()} type="button"><span data-button-content>重试</span></button></div> : null}
        <footer className="library-switcher-footer">{footerActions}</footer>
      </AnchoredOverlay>
      {iconEditorLibrary ? (
        <LibraryAppearanceEditor
          anchor={activeIconMenuAnchor}
          autoFocus={nestedAutoFocus}
          color={iconEditorLibrary.color}
          dismissOnFamilyExit={false}
          icon={iconEditorLibrary.icon}
          id="library-appearance-editor"
          name={iconEditorLibrary.name}
          onApply={async (nextIcon, nextColor) => {
            const targetUuid = iconEditorLibrary.libraryUuid;
            ensureDesktopMutationSucceeded(
              await setLibraryIcon(targetUuid, nextIcon, nextColor),
              "外观保存失败，请重试。",
            );
            if (mountedRef.current) {
              setLibs((current) =>
                current.map((entry) =>
                  entry.libraryUuid === targetUuid
                    ? { ...entry, icon: nextIcon, color: nextColor }
                    : entry,
                ),
              );
            }
          }}
          onClose={() => {
            cancelNestedClose();
            dispatch({ kind: "icon", type: "dismiss-nested" });
          }}
          onFailure={(cause) => reportFailure("library-set-icon", iconEditorLibrary.libraryUuid, cause)}
          open={activeIconMenuOpen}
          parentId={`library-actions-${iconEditorLibrary.libraryUuid}`}
          rootId="library"
          targetKey={"library:" + iconEditorLibrary.libraryUuid}
        />
      ) : null}
      <RootRemovalDialog
        name={removeTarget?.name ?? null}
        pending={removePending}
        restoreFocusRef={removeTriggerRef}
        rootId="library"
        onCancel={() => {
          if (removePendingRef.current === null) dispatch({ type: "cancel-remove" });
        }}
        onConfirm={confirmRootRemoval}
      />
      <ModalSurface ariaDescribedBy="library-forget-description" ariaLabelledBy="library-forget-title" busy={forgetPending} className="library-operation-dialog library-forget-dialog" id="library-forget-confirm" initialFocusRef={forgetCancelRef} onDismiss={() => { if (!forgetPendingRef.current) setForgetTarget(null); }} open={forgetTarget !== null} restoreFocusRef={forgetTriggerRef} role="alertdialog" rootId="library">
        <OverlayDialogHeader title="从列表移除资源库？" titleId="library-forget-title" />
        <OverlayDialogBody data-overlay-scroll-container>
          <p className="library-operation-name" title={forgetTarget?.name}>{forgetTarget?.name}</p>
          <p id="library-forget-description">仅从列表移除，资源库中的文件和数据会保留。以后可通过“打开已有资源库”重新打开。{forgetTarget?.bindingState !== "local-only" ? "已启用的同步仍会继续。" : ""}</p>
          {forgetTarget?.active ? <p>当前资源库将关闭。</p> : null}
          {forgetError ? <OverlayInlineStatus tone="error">{forgetError}</OverlayInlineStatus> : null}
        </OverlayDialogBody>
        <OverlayDialogActions>
          <LiquidGlassButton disabled={forgetPending} onClick={() => setForgetTarget(null)} ref={forgetCancelRef} type="button">取消</LiquidGlassButton>
          <LiquidGlassButton disabled={forgetPending} onClick={() => void confirmForget()} tone="primary" type="button">{forgetPending ? "正在移除…" : "从列表移除"}</LiquidGlassButton>
        </OverlayDialogActions>
      </ModalSurface>
      <OpenLibraryDialog
        onClose={() => {
          setOpenDialog(false);
          if (firstRun) setWizardOpen(true);
          else overlays.closeRoot("managed-library");
        }}
        onFailure={(cause) => void reportFailure("library-open", "managed-root", cause)}
        onOpened={() => {
          setOpenDialog(false);
          setFirstRun(false);
          overlays.closeRoot("managed-library");
          void reload();
        }}
        open={openDialog}
        restoreFocusRef={wizardRestoreFocusRef}
      />
      <ManagedLibraryWizard
        workspaceActions={workspaces.map(w => ({ name: w.name, enter: () => { closeManagedLibraryWizard(); w.enter(); } }))}
        key={creationKind}
        kind={creationKind}
        onOpenPlugins={getDesktopBridge()?.openPluginsWindow ? () => { void openPluginsWindow(); } : undefined}
        onChangeKind={firstRun && notebookEnabled ? setCreationKind : undefined}
        firstRun={firstRun}
        onOpenExisting={() => { setWizardOpen(false); setOpenDialog(true); }}
        onClose={closeManagedLibraryWizard}
        onCreated={() => {
          setFirstRun(false);
          void reload();
        }}
        onFailure={(cause) => void reportFailure("library-create", "managed-root", cause)}
        open={wizardOpen && (creationKind === "media" || notebookEnabled)}
        restoreFocusRef={wizardRestoreFocusRef}
      />
    </>
  );
}
