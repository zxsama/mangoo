export type LibraryViewTransitionScope = "all" | "content";

export interface LibraryViewTransitionScopeInput {
  previousFolderStripContextKey: string;
  nextFolderStripContextKey: string;
  previousFilterTransitionKey: string;
  nextFilterTransitionKey: string;
  previousFoldersCollapsed: boolean;
  nextFoldersCollapsed: boolean;
  previousLayoutMode: string;
  nextLayoutMode: string;
  previousShowChildFolderContents: boolean;
  nextShowChildFolderContents: boolean;
  switching: boolean;
}

/**
 * When only `showChildFolderContents` toggles inside the exact same folder strip,
 * filter state, collapse state, and layout mode, animate only the media content
 * layer so the subfolder strip and folder cards remain rock-steady.
 */
export function resolveLibraryViewTransitionScope(
  input: LibraryViewTransitionScopeInput
): LibraryViewTransitionScope {
  if (input.switching) {
    return "all";
  }
  const sameSubfolderStrip =
    input.previousFolderStripContextKey === input.nextFolderStripContextKey &&
    input.previousFilterTransitionKey === input.nextFilterTransitionKey &&
    input.previousFoldersCollapsed === input.nextFoldersCollapsed &&
    input.previousLayoutMode === input.nextLayoutMode;
  return sameSubfolderStrip ? "content" : "all";
}
