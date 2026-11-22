import type { NoteSummary } from "@mangoo/core-client";
import { IdentityAppearanceEditor, IdentityArtwork, MaterialThemeGlyph, materialIconColor, resolveMaterialIcon, type OverlayAnchor } from "@mangoo/web/plugin-host";
import { useId, type RefObject } from "react";
import { notebookFilename, type TreeItem } from "./notebookTree";

interface ItemGlyphProps {
  item: { name?: string; note?: Pick<NoteSummary, "format" | "title" | "originalFilename"> };
  parentName?: string;
  icon?: string | null;
  color?: string | null;
  open?: boolean;
  size?: number;
  motion?: "static";
}

// The theme also recognizes parent-qualified names, e.g. .github/workflows.
function themePath(name: string, parentName?: string) {
  return parentName ? parentName + "/" + name : name;
}

export function notebookFolderColor(name: string, parentName?: string, open = true) {
  return materialIconColor(resolveMaterialIcon(themePath(name, parentName), "folder", open));
}

export function NotebookItemGlyph({ item, parentName, icon, color, open = false, size = 16, motion }: ItemGlyphProps) {
  const note = item.note;
  const fallback = <MaterialThemeGlyph name={themePath(note ? notebookFilename(note) : item.name ?? "", parentName)}
    kind={note ? "file" : "folder"} open={open} languageId={note?.format === "document" ? undefined : note?.format}
    color={color} size={size} motion={motion} />;
  return icon ? <IdentityArtwork icon={icon} color={color ?? null} size={size} variant="symbol" fallback={fallback} motion={motion} /> : fallback;
}

interface EditorProps {
  libraryId: string;
  item: TreeItem;
  parentName?: string;
  icon?: string | null;
  color?: string | null;
  anchor: OverlayAnchor | null;
  restoreFocusRef?: RefObject<HTMLElement | null>;
  onApply(icon: string | null, color: string | null): Promise<void> | void;
  onClose(): void;
}

export function NotebookAppearanceEditor({ libraryId, item, parentName, icon, color, anchor, restoreFocusRef, onApply, onClose }: EditorProps) {
  const id = useId();
  return <IdentityAppearanceEditor id={`${id}-${item.id}`} targetKey={`notebook:${libraryId}:${item.id}`} open rootId="plugin-view" anchor={anchor} restoreFocusRef={restoreFocusRef}
    name={item.name} identityLabel={item.folder ? "文件夹" : "笔记"} icon={icon} color={color}
    renderGlyph={(draftIcon, draftColor, size) => <NotebookItemGlyph item={item} parentName={parentName} icon={draftIcon} color={draftColor} size={size} />}
    onApply={onApply} onClose={onClose} />;
}
