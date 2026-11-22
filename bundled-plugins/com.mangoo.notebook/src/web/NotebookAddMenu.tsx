import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AnchoredOverlay, icons, OverlayMenuItem, OverlayMenuList } from "@mangoo/web/plugin-host";

export interface NotebookAddCommands {
  createNote: (format: "markdown" | "html") => void;
  importFiles: () => void;
  importFolder: () => void;
}

export function NotebookAddMenu({ disabled, createNote, createFolder, importFiles, importFolder }: NotebookAddCommands & {
  disabled: boolean;
  createFolder: () => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const dismiss = useCallback(() => setOpen(false), []);
  useEffect(() => { if (disabled) dismiss(); }, [disabled, dismiss]);
  const select = (command: () => void) => {
    dismiss();
    command();
  };
  return <>
    <button ref={trigger} type="button" className="notebook-add" disabled={disabled} aria-label="添加" title="添加"
      aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => setOpen(value => !value)} onKeyDown={event => {
        if (event.key === "ArrowDown") { event.preventDefault(); setOpen(true); }
      }}>
      <icons.Plus size={16} aria-hidden="true" />
    </button>
    <AnchoredOverlay id={id} rootId="plugin-view" role="group" ariaLabel="目录操作"
      className="context-menu" anchor={trigger.current} open={open && !disabled}
      onDismiss={dismiss} placement="bottom-end" minWidth={174}>
      <OverlayMenuList ariaLabel="添加到目录">
        <OverlayMenuItem icon={<icons.Pencil size={15} />} onClick={() => select(() => createNote("markdown"))}>新建 Markdown 笔记</OverlayMenuItem>
        <OverlayMenuItem icon={<icons.FileCode2 size={15} />} onClick={() => select(() => createNote("html"))}>新建 HTML 笔记</OverlayMenuItem>
        <OverlayMenuItem icon={<icons.FolderPlus size={15} />} onClick={() => select(createFolder)}>新建文件夹</OverlayMenuItem>
        <div className="overlay-menu-separator" role="separator" />
        <OverlayMenuItem icon={<icons.Download size={15} />} onClick={() => select(importFiles)}>导入文件</OverlayMenuItem>
        <OverlayMenuItem icon={<icons.FolderOpen size={15} />} onClick={() => select(importFolder)}>导入文件夹</OverlayMenuItem>
      </OverlayMenuList>
    </AnchoredOverlay>
  </>;
}
