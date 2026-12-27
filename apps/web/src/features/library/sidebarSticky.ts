export interface TreeBranchStickyCandidate<TBranch = unknown, TRow = unknown> {
  branch: TBranch;
  parentBranch: TBranch | null;
  branchTop: number;
  branchBottom: number;
  height: number;
  row: TRow;
}

export interface PinnedTreeBranchLayout<TBranch = unknown, TRow = unknown>
  extends TreeBranchStickyCandidate<TBranch, TRow> {
  stackTop: number;
  actualTop: number;
  actualBottom: number;
}

const MIN_EXPANDED_CHILD_EXTENT_PX = 1;
const MIN_VISIBLE_BELOW_STACK_PX = 0.5;

/**
 * Computes the currently active ancestor chain pinned at the top of the sidebar.
 * Candidates must arrive in document depth-first order and use unpinned branch
 * bounds (not sticky row rects) so pinning never feeds back into layout reads.
 */
export function computeActiveStickyAncestors<TBranch, TRow>(
  candidates: readonly TreeBranchStickyCandidate<TBranch, TRow>[],
  stickyBaseTop: number
): PinnedTreeBranchLayout<TBranch, TRow>[] {
  const pinned: PinnedTreeBranchLayout<TBranch, TRow>[] = [];
  const activeBranches = new Set<TBranch>();
  const pinnedParentBranches = new Set<TBranch | null>();
  let nextTop = stickyBaseTop;

  for (const candidate of candidates) {
    if (candidate.parentBranch !== null && !activeBranches.has(candidate.parentBranch)) {
      continue;
    }
    if (pinnedParentBranches.has(candidate.parentBranch)) {
      continue;
    }
    const { height } = candidate;
    if (candidate.branchBottom - candidate.branchTop <= height + MIN_EXPANDED_CHILD_EXTENT_PX) {
      continue;
    }
    if (candidate.branchTop > nextTop) {
      continue;
    }
    if (candidate.branchBottom <= nextTop + MIN_VISIBLE_BELOW_STACK_PX) {
      continue;
    }

    const latestTop = candidate.branchBottom - height;
    const actualTop = Math.min(nextTop, latestTop);
    const actualBottom = actualTop + height;
    pinned.push({
      ...candidate,
      stackTop: nextTop,
      actualTop,
      actualBottom
    });
    activeBranches.add(candidate.branch);
    pinnedParentBranches.add(candidate.parentBranch);
    nextTop = actualBottom;
  }

  return pinned;
}
