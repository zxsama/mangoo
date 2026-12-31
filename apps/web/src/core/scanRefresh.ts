// Decide how the library UI should refresh when background scan tasks change
// status. Extracted from `useLibraryData`'s task-transition effect so the
// decision is unit-testable.
//
// The key case this encodes: a `root_scan` that finishes for a root the user is
// NOT currently viewing. Its sidebar entry (media count + rootFolderId, hence
// whether the tree can expand) is still the pre-scan placeholder from when the
// root was freshly added and empty. The old logic only reacted to the SELECTED
// root's scan, so a background scan of another just-added folder left its count
// stuck at 0 and its tree unexpandable until a manual reload. Those roots need
// a lightweight `listRoots` refresh; only the selected root needs the heavier
// full library reload (which also re-drives the current media view).

export interface ScanRefreshTask {
  id: number;
  kind: string;
  rootId: number | null;
  folderId?: number | null;
  status: string;
}

export function scanTargets(
  activeTasks: readonly ScanRefreshTask[],
  children: Readonly<Record<number, readonly { id: number }[]>>
) {
  const scanningRootIds = new Set<number>();
  const scanningFolderIds = new Set<number>();
  const runningInteractiveFolderIds = new Set<number>();
  for (const task of activeTasks) {
    if (task.kind === "root_scan" && task.rootId !== null) scanningRootIds.add(task.rootId);
    if (task.kind === "interactive_folder_scan" && task.folderId != null) {
      scanningFolderIds.add(task.folderId);
      if (task.status === "running") runningInteractiveFolderIds.add(task.folderId);
    }
  }
  if (scanningFolderIds.size) {
    const parentById = new Map<number, number>();
    for (const [parent, rows] of Object.entries(children)) {
      for (const row of rows) parentById.set(row.id, Number(parent));
    }
    // Ancestors include the scanned subtree in their counts. Their other children keep their own totals.
    const ancestors = new Set<number>();
    for (const id of scanningFolderIds) {
      let parent = parentById.get(id);
      while (parent !== undefined && !ancestors.has(parent)) {
        ancestors.add(parent);
        parent = parentById.get(parent);
      }
    }
    for (const id of scanningFolderIds) {
      for (const child of children[id] ?? []) scanningFolderIds.add(child.id);
    }
    for (const id of ancestors) scanningFolderIds.add(id);

    if (runningInteractiveFolderIds.size) {
      const runningAncestors = new Set<number>();
      for (const id of runningInteractiveFolderIds) {
        let parent = parentById.get(id);
        while (parent !== undefined && !runningAncestors.has(parent)) {
          runningAncestors.add(parent);
          parent = parentById.get(parent);
        }
      }
      for (const id of runningAncestors) runningInteractiveFolderIds.add(id);
    }
  }
  return {
    scanningRootIds,
    scanningFolderIds,
    runningInteractiveFolderIds,
    scanActive: scanningRootIds.size + scanningFolderIds.size > 0
  };
}

export interface TreeFileCountSpinnerInput {
  count: number;
  useInventory: boolean;
  countingFiles?: boolean;
  loading: boolean;
  pending: boolean;
}

export function resolveTreeFileCountSpinnerState({
  count,
  useInventory,
  countingFiles,
  loading,
  pending
}: TreeFileCountSpinnerInput): boolean {
  const counting = useInventory && Boolean(countingFiles) && pending;
  const unconfirmed = count === 0 && (pending || (useInventory && loading));
  return counting || unconfirmed || !Number.isFinite(count) || count < 0;
}

export interface ScanRefreshDecision {
  // Selected root's scan finished: reload the whole library view.
  reloadLibrary: boolean;
  // Some OTHER root's scan finished: refresh just the roots list so its sidebar
  // media count + rootFolderId (expandability) fill in.
  refreshRootsList: boolean;
}

export function decideRootScanRefresh(
  tasks: ScanRefreshTask[],
  previousStatuses: Map<number, string>,
  selectedRootId: number | null
): ScanRefreshDecision {
  let refreshRootsList = false;
  for (const task of tasks) {
    if (task.kind !== "root_scan") {
      continue;
    }
    const prior = previousStatuses.get(task.id);
    const transitionedToSucceeded =
      Boolean(prior) && prior !== task.status && task.status === "succeeded";
    if (!transitionedToSucceeded) {
      continue;
    }
    if (task.rootId === selectedRootId) {
      // Full reload subsumes a roots-list refresh, so we can stop here.
      return { reloadLibrary: true, refreshRootsList: false };
    }
    refreshRootsList = true;
  }
  return { reloadLibrary: false, refreshRootsList };
}
