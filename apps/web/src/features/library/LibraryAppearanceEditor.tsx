import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { RotateCcw } from "../../design/icons";
import { AnchoredOverlay, OverlayDialogBody, OverlayInlineStatus, type OverlayAnchor, type OverlayRootId } from "../../design/overlays";
import { DEFAULT_LIBRARY_COLOR, DEFAULT_LIBRARY_ICON, LibraryGlyph, LibraryIconPicker } from "./libraryGlyph";
import { libraryOperationError } from "./libraryOperationError";
import { appearanceChanges } from "./appearanceChanges";
import { DEFAULT_FOLDER_COLOR, DEFAULT_FOLDER_ICON, FolderGlyph } from "./FolderGlyph";

interface AppearanceEditorProps {
  anchor: OverlayAnchor | null;
  color?: string | null;
  icon?: string | null;
  id: string;
  targetKey?: string;
  name: string;
  onClose: () => void;
  onFailure?: (cause: unknown) => Promise<void> | void;
  open: boolean;
  parentId?: string;
  restoreFocusRef?: RefObject<HTMLElement | null>;
  rootId: OverlayRootId;
}

interface IdentityAppearanceEditorProps extends AppearanceEditorProps {
  defaultIcon?: string | null;
  defaultColor?: string | null;
  identityLabel: string;
  renderGlyph: (icon: string | null, color: string | null, size: number) => ReactNode;
  onApply: (icon: string | null, color: string | null) => Promise<void> | void;
}

interface LibraryAppearanceEditorProps extends AppearanceEditorProps {
  kind?: "library" | "folder";
  defaultIcon?: string;
  onApply: (icon: string, color: string) => Promise<void> | void;
}

export function LibraryAppearanceEditor({ kind = "library", defaultIcon: initialIcon, onApply, ...props }: LibraryAppearanceEditorProps) {
  const folder = kind === "folder";
  const defaultIcon = initialIcon ?? (folder ? DEFAULT_FOLDER_ICON : DEFAULT_LIBRARY_ICON);
  const defaultColor = folder ? DEFAULT_FOLDER_COLOR : DEFAULT_LIBRARY_COLOR;
  const Glyph = folder ? FolderGlyph : LibraryGlyph;
  return <IdentityAppearanceEditor {...props} defaultIcon={defaultIcon} defaultColor={defaultColor}
    identityLabel={folder ? "文件夹" : "资源库"}
    renderGlyph={(icon, color, size) => <Glyph icon={icon ?? defaultIcon} color={color ?? defaultColor} size={size} />}
    onApply={(icon, color) => onApply(icon ?? defaultIcon, color ?? defaultColor)} />;
}

export function IdentityAppearanceEditor({ anchor, color, icon, id, targetKey = id, name, onApply, onClose, onFailure, open, parentId, restoreFocusRef, rootId,
  defaultIcon = null, defaultColor = null, identityLabel, renderGlyph }: IdentityAppearanceEditorProps) {
  const initial = useRef({ icon: icon ?? defaultIcon, color: color ?? defaultColor });
  initial.current = { icon: icon ?? defaultIcon, color: color ?? defaultColor };
  const changesRef = useRef<ReturnType<typeof appearanceChanges> | null>(null);
  const [{ appearance, error }, setSnapshot] = useState<{ appearance: typeof initial.current; error: unknown }>({ appearance: initial.current, error: null });
  const [pickerRevision, setPickerRevision] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const changes = appearanceChanges(targetKey, initial.current);
    changesRef.current = changes;
    const unsubscribe = changes.subscribe(() => setSnapshot(changes.read()));
    setSnapshot(changes.read());
    setPickerRevision(revision => revision + 1);
    return () => { changesRef.current = null; unsubscribe(); };
  }, [targetKey, open]);

  return <AnchoredOverlay anchor={anchor} ariaLabel="图标与颜色" autoFocus className="library-appearance-editor" dismissOnFamilyExit fitToViewport id={id} initialFocusRef={searchRef} onDismiss={onClose} open={open} parentId={parentId} placement="right-start" preferredWidth={344} minWidth={280} restoreFocusTarget={restoreFocusRef?.current} role="dialog" rootId={rootId}>
    <OverlayDialogBody data-overlay-scroll-container>
      <div aria-label="外观预览" className="library-appearance-preview">
        <span className="library-appearance-preview-glyph" style={{ color: appearance.color ?? undefined }}>{renderGlyph(appearance.icon, appearance.color, 28)}</span>
        <span className="library-appearance-preview-name">{name.trim() || identityLabel}</span>
        <button aria-label="恢复默认" className="library-appearance-reset" data-interactive-pointer-target="true" title="恢复默认" type="button" onClick={event => {
          // Activation through assistive technology need not focus the button.
          // Keep focus in the editor if resetting removes a filtered choice.
          event.currentTarget.focus({ preventScroll: true });
          changesRef.current?.choose({ icon: defaultIcon, color: defaultColor }, onApply, onFailure);
          setPickerRevision(revision => revision + 1);
        }}><RotateCcw aria-hidden="true" size={15} /></button>
      </div>
      <LibraryIconPicker identityLabel={identityLabel} color={appearance.color} icon={appearance.icon} resetRevision={pickerRevision} searchRef={searchRef} useThemeColor={defaultColor !== null}
        onPick={(nextIcon, nextColor, changed) => {
          const changes = changesRef.current;
          if (!changes) return;
          const current = changes.read().appearance;
          changes.choose(changed === "icon"
            ? { icon: nextIcon, color: defaultColor === null ? current.color : nextColor }
            : { ...current, color: nextColor }, onApply, onFailure);
        }} />
      {error ? <OverlayInlineStatus tone="error">{libraryOperationError(error)}</OverlayInlineStatus> : null}
    </OverlayDialogBody>
  </AnchoredOverlay>;
}
