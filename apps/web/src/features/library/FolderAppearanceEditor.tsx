import type { FolderRecord } from "@mangoo/core-client";
import type { ComponentProps } from "react";
import { LibraryAppearanceEditor, LibraryAppearanceEditorBody } from "./LibraryAppearanceEditor";

type FolderAppearanceEditorProps = Omit<ComponentProps<typeof LibraryAppearanceEditor>, "kind" | "color" | "icon" | "name"> & {
  folder: Pick<FolderRecord, "name" | "icon" | "color">;
};

type FolderAppearanceEditorBodyProps = Omit<ComponentProps<typeof LibraryAppearanceEditorBody>, "kind" | "color" | "icon" | "name"> & {
  folder: Pick<FolderRecord, "name" | "icon" | "color">;
};

export function FolderAppearanceEditor({ folder, ...props }: FolderAppearanceEditorProps) {
  return <LibraryAppearanceEditor {...props} color={folder.color} icon={folder.icon} kind="folder" name={folder.name} />;
}

export function FolderAppearanceEditorBody({ folder, ...props }: FolderAppearanceEditorBodyProps) {
  return <LibraryAppearanceEditorBody {...props} color={folder.color} icon={folder.icon} kind="folder" name={folder.name} />;
}
