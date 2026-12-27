import { useCallback, useState } from "react";
import type { FolderRecord, MediaRecord } from "@mangoo/core-client";
import type { FileOpResult, LibraryState } from "../../core/useLibraryData";

export type FileOpsTarget =
  | { kind: "file"; file: MediaRecord }
  | { kind: "folder"; folder: FolderRecord }
  | { kind: "files"; fileIds: number[]; sampleName?: string }
  | { kind: "mixed"; fileIds: number[]; folderIds: number[] };

export type RenameMode = "inline" | "dialog";
export type RenameSurface = "grid" | "sidebar";

export interface OpenRenameOptions {
  mode?: RenameMode;
  surface?: RenameSurface;
}

export interface FileOpsController {
  rename: {
    target: FileOpsTarget | null;
    mode: RenameMode;
    surface: RenameSurface;
    busy: boolean;
    serverError: string | null;
  };
  move: {
    target: FileOpsTarget | null;
    busy: boolean;
    serverError: string | null;
    serverErrorCode: string | null;
  };
  remove: {
    target: FileOpsTarget | null;
    permanent: boolean;
    busy: boolean;
    serverError: string | null;
  };
  openRename: (target: FileOpsTarget, options?: OpenRenameOptions) => void;
  openMove: (target: FileOpsTarget) => void;
  openDelete: (target: FileOpsTarget, permanent?: boolean) => void;
  setDeletePermanent?: (permanent: boolean) => void;
  cancelRename: () => void;
  closeAll: () => void;
  submitRename: (newName: string) => Promise<void>;
  submitMove: (targetFolderId: number) => Promise<void>;
  submitDelete: (permanentOverride?: boolean) => Promise<void>;
}

interface DialogState<T> {
  target: T | null;
  busy: boolean;
  serverError: string | null;
  serverErrorCode?: string | null;
}

export function useFileOpsController(
  library: LibraryState
): FileOpsController & { setDeletePermanent: (permanent: boolean) => void } {
  const [rename, setRename] = useState<{
    target: FileOpsTarget | null;
    mode: RenameMode;
    surface: RenameSurface;
    busy: boolean;
    serverError: string | null;
  }>({
    target: null,
    mode: "inline",
    surface: "grid",
    busy: false,
    serverError: null
  });
  const [move, setMove] = useState<DialogState<FileOpsTarget>>({
    target: null,
    busy: false,
    serverError: null,
    serverErrorCode: null
  });
  const [remove, setRemove] = useState<{
    target: FileOpsTarget | null;
    permanent: boolean;
    busy: boolean;
    serverError: string | null;
  }>({
    target: null,
    permanent: false,
    busy: false,
    serverError: null
  });

  const openRename = useCallback((target: FileOpsTarget, options?: OpenRenameOptions) => {
    setRename({
      target,
      mode: options?.mode ?? "dialog",
      surface: options?.surface ?? "grid",
      busy: false,
      serverError: null
    });
  }, []);

  const cancelRename = useCallback(() => {
    setRename((current) =>
      current.busy
        ? current
        : { target: null, mode: "inline", surface: "grid", busy: false, serverError: null }
    );
  }, []);

  const openMove = useCallback((target: FileOpsTarget) => {
    setMove({ target, busy: false, serverError: null, serverErrorCode: null });
  }, []);

  const openDelete = useCallback((target: FileOpsTarget, permanent = false) => {
    setRemove({ target, permanent, busy: false, serverError: null });
  }, []);

  const setDeletePermanent = useCallback((permanent: boolean) => {
    setRemove((current) =>
      current.busy || !current.target
        ? current
        : { ...current, permanent, serverError: null }
    );
  }, []);

  const closeAll = useCallback(() => {
    setRename({ target: null, mode: "inline", surface: "grid", busy: false, serverError: null });
    setMove({ target: null, busy: false, serverError: null, serverErrorCode: null });
    setRemove({ target: null, permanent: false, busy: false, serverError: null });
  }, []);

  const submitRename = useCallback(
    async (newName: string) => {
      const target = rename.target;
      if (!target) return;
      setRename((current) => ({ ...current, busy: true, serverError: null }));
      let result: FileOpResult;
      if (target.kind === "file") {
        result = await library.renameFile(target.file.id, newName);
      } else if (target.kind === "folder") {
        result = await library.renameFolder(target.folder.id, newName);
      } else {
        setRename({ target: null, mode: "inline", surface: "grid", busy: false, serverError: null });
        return;
      }
      if (result.ok) {
        setRename({ target: null, mode: "inline", surface: "grid", busy: false, serverError: null });
      } else {
        setRename((current) => ({
          ...current,
          busy: false,
          serverError: result.message ?? "重命名失败"
        }));
      }
    },
    [library, rename.target]
  );

  const submitMove = useCallback(
    async (targetFolderId: number) => {
      const target = move.target;
      if (!target) return;
      setMove((current) => ({
        ...current,
        busy: true,
        serverError: null,
        serverErrorCode: null
      }));
      const fileIds = collectFileIds(target);
      const folderIds = collectFolderIds(target);
      const result = await library.moveItems({
        fileIds,
        folderIds,
        targetFolderId
      });
      if (result.ok) {
        setMove({ target: null, busy: false, serverError: null, serverErrorCode: null });
      } else {
        setMove((current) => ({
          ...current,
          busy: false,
          serverError: result.message ?? "移动失败",
          serverErrorCode: result.code ?? null
        }));
      }
    },
    [library, move.target]
  );

  const submitDelete = useCallback(
    async (permanentOverride?: boolean) => {
      const target = remove.target;
      if (!target || remove.busy) return;
      const permanent = permanentOverride ?? remove.permanent;
      setRemove((current) => ({ ...current, permanent, busy: true, serverError: null }));
      const fileIds = collectFileIds(target);
      const folderIds = collectFolderIds(target);
      const result = await library.deleteItems({
        fileIds,
        folderIds,
        permanent
      });
      if (result.ok) {
        setRemove({ target: null, permanent: false, busy: false, serverError: null });
      } else {
        setRemove((current) => ({
          ...current,
          busy: false,
          serverError: result.message ?? "删除失败"
        }));
      }
    },
    [library, remove.busy, remove.permanent, remove.target]
  );

  return {
    rename,
    move: {
      target: move.target,
      busy: move.busy,
      serverError: move.serverError,
      serverErrorCode: move.serverErrorCode ?? null
    },
    remove,
    openRename,
    openMove,
    openDelete,
    setDeletePermanent,
    cancelRename,
    closeAll,
    submitRename,
    submitMove,
    submitDelete
  };
}

export function collectFileIds(target: FileOpsTarget): number[] {
  switch (target.kind) {
    case "file":
      return [target.file.id];
    case "folder":
      return [];
    case "files":
      return [...target.fileIds];
    case "mixed":
      return [...target.fileIds];
  }
}

export function collectFolderIds(target: FileOpsTarget): number[] {
  switch (target.kind) {
    case "file":
      return [];
    case "folder":
      return [target.folder.id];
    case "files":
      return [];
    case "mixed":
      return [...target.folderIds];
  }
}

export function targetCounts(target: FileOpsTarget): { files: number; folders: number } {
  return {
    files: collectFileIds(target).length,
    folders: collectFolderIds(target).length
  };
}

export function targetSampleName(target: FileOpsTarget): string {
  switch (target.kind) {
    case "file":
      return target.file.name;
    case "folder":
      return target.folder.name;
    case "files":
      return target.sampleName ?? "";
    case "mixed":
      return "";
  }
}
