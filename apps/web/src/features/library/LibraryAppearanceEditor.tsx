import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { RotateCcw } from "../../design/icons";
import { AnchoredOverlay, OverlayDialogBody, OverlayInlineStatus, type OverlayAnchor, type OverlayPlacement, type OverlayRootId } from "../../design/overlays";
import { DEFAULT_LIBRARY_COLOR, DEFAULT_LIBRARY_ICON, LibraryGlyph, LibraryIconPicker } from "./libraryGlyph";
import { libraryOperationError } from "./libraryOperationError";
import { appearanceChanges } from "./appearanceChanges";
import { DEFAULT_FOLDER_COLOR, DEFAULT_FOLDER_ICON, FolderGlyph } from "./FolderGlyph";

interface AppearanceEditorProps {
  anchor: OverlayAnchor | null;
  autoFocus?: boolean;
  color?: string | null;
  dismissOnFamilyExit?: boolean;
  icon?: string | null;
  id: string;
  targetKey?: string;
  name: string;
  onClose: () => void;
  onFailure?: (cause: unknown) => Promise<void> | void;
  open: boolean;
  parentId?: string;
  placement?: OverlayPlacement;
  restoreFocusRef?: RefObject<HTMLElement | null>;
  rootId: OverlayRootId;
}

export interface IdentityAppearanceEditorBodyProps {
  active?: boolean;
  color?: string | null;
  compact?: boolean;
  defaultColor?: string | null;
  defaultIcon?: string | null;
  icon?: string | null;
  identityLabel: string;
  name: string;
  onApply: (icon: string | null, color: string | null) => Promise<void> | void;
  onFailure?: (cause: unknown) => Promise<void> | void;
  renderGlyph: (icon: string | null, color: string | null, size: number) => ReactNode;
  searchRef?: RefObject<HTMLInputElement>;
  targetKey: string;
}

export interface LibraryAppearanceEditorBodyProps {
  active?: boolean;
  color?: string | null;
  compact?: boolean;
  defaultIcon?: string;
  icon?: string | null;
  kind?: "library" | "folder";
  name: string;
  onApply: (icon: string, color: string) => Promise<void> | void;
  onFailure?: (cause: unknown) => Promise<void> | void;
  searchRef?: RefObject<HTMLInputElement>;
  targetKey: string;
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

export function IdentityAppearanceEditorBody({
  active = true,
  color,
  compact = false,
  defaultColor = null,
  defaultIcon = null,
  icon,
  identityLabel,
  name,
  onApply,
  onFailure,
  renderGlyph,
  searchRef: externalSearchRef,
  targetKey,
}: IdentityAppearanceEditorBodyProps) {
  const initial = useRef({ icon: icon ?? defaultIcon, color: color ?? defaultColor });
  initial.current = { icon: icon ?? defaultIcon, color: color ?? defaultColor };
  const changesRef = useRef<ReturnType<typeof appearanceChanges> | null>(null);
  const [{ appearance, error }, setSnapshot] = useState<{ appearance: typeof initial.current; error: unknown }>({
    appearance: initial.current,
    error: null,
  });
  const [pickerRevision, setPickerRevision] = useState(0);
  const internalSearchRef = useRef<HTMLInputElement>(null);
  const searchRef = externalSearchRef ?? internalSearchRef;

  useLayoutEffect(() => {
    if (!active) return;
    const changes = appearanceChanges(targetKey, initial.current);
    changesRef.current = changes;
    const unsubscribe = changes.subscribe(() => setSnapshot(changes.read()));
    setSnapshot(changes.read());
    setPickerRevision((revision) => revision + 1);
    return () => {
      changesRef.current = null;
      unsubscribe();
    };
  }, [targetKey, active]);

  const content = (
    <>
      <div aria-label="外观预览" className="library-appearance-preview">
        <span className="library-appearance-preview-glyph" style={{ color: appearance.color ?? undefined }}>
          {renderGlyph(appearance.icon, appearance.color, compact ? 22 : 28)}
        </span>
        <span className="library-appearance-preview-name">{name.trim() || identityLabel}</span>
        <button
          aria-label="恢复默认"
          className="library-appearance-reset"
          data-interactive-pointer-target="true"
          title="恢复默认"
          type="button"
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            changesRef.current?.choose({ icon: defaultIcon, color: defaultColor }, onApply, onFailure);
            setPickerRevision((revision) => revision + 1);
          }}
        >
          <RotateCcw aria-hidden="true" size={15} />
        </button>
      </div>
      <LibraryIconPicker
        color={appearance.color}
        icon={appearance.icon}
        identityLabel={identityLabel}
        resetRevision={pickerRevision}
        searchRef={searchRef}
        useThemeColor={defaultColor !== null}
        onPick={(nextIcon, nextColor, changed) => {
          const changes = changesRef.current;
          if (!changes) return;
          const current = changes.read().appearance;
          changes.choose(
            changed === "icon"
              ? { icon: nextIcon, color: defaultColor === null ? current.color : nextColor }
              : { ...current, color: nextColor },
            onApply,
            onFailure,
          );
        }}
      />
      {error ? <OverlayInlineStatus tone="error">{libraryOperationError(error)}</OverlayInlineStatus> : null}
    </>
  );

  if (compact) {
    return <div className="library-appearance-inline-body">{content}</div>;
  }
  return <OverlayDialogBody data-overlay-scroll-container>{content}</OverlayDialogBody>;
}

export function LibraryAppearanceEditorBody({
  kind = "library",
  defaultIcon: initialIcon,
  onApply,
  ...props
}: LibraryAppearanceEditorBodyProps) {
  const folder = kind === "folder";
  const defaultIcon = initialIcon ?? (folder ? DEFAULT_FOLDER_ICON : DEFAULT_LIBRARY_ICON);
  const defaultColor = folder ? DEFAULT_FOLDER_COLOR : DEFAULT_LIBRARY_COLOR;
  const Glyph = folder ? FolderGlyph : LibraryGlyph;
  return (
    <IdentityAppearanceEditorBody
      {...props}
      defaultColor={defaultColor}
      defaultIcon={defaultIcon}
      identityLabel={folder ? "文件夹" : "资源库"}
      renderGlyph={(icon, color, size) => (
        <Glyph color={color ?? defaultColor} icon={icon ?? defaultIcon} size={size} />
      )}
      onApply={(icon, color) => onApply(icon ?? defaultIcon, color ?? defaultColor)}
    />
  );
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

export function IdentityAppearanceEditor({
  anchor,
  autoFocus = true,
  color,
  dismissOnFamilyExit = true,
  icon,
  id,
  targetKey = id,
  name,
  onApply,
  onClose,
  onFailure,
  open,
  parentId,
  placement = "right-start",
  restoreFocusRef,
  rootId,
  defaultIcon = null,
  defaultColor = null,
  identityLabel,
  renderGlyph
}: IdentityAppearanceEditorProps) {
  const searchRef = useRef<HTMLInputElement>(null);

  return <AnchoredOverlay anchor={anchor} ariaLabel="图标与颜色" autoFocus={autoFocus} className="library-appearance-editor" dismissOnFamilyExit={dismissOnFamilyExit} fitToViewport id={id} initialFocusRef={searchRef} onDismiss={onClose} open={open} parentId={parentId} placement={placement} preferredWidth={344} minWidth={280} restoreFocusTarget={restoreFocusRef?.current} role="dialog" rootId={rootId}>
    <IdentityAppearanceEditorBody
      active={open}
      color={color}
      defaultColor={defaultColor}
      defaultIcon={defaultIcon}
      icon={icon}
      identityLabel={identityLabel}
      name={name}
      onApply={onApply}
      onFailure={onFailure}
      renderGlyph={renderGlyph}
      searchRef={searchRef}
      targetKey={targetKey}
    />
  </AnchoredOverlay>;
}
