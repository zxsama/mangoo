import type { NotebookFolder, NotebookTree, NoteSummary } from "@mangoo/core-client";

export interface TreeItem {
  id: string;
  name: string;
  parentId: string | null;
  folder?: NotebookFolder;
  note?: NoteSummary;
}

export interface TreeRow {
  item: TreeItem;
  depth: number;
  position: number;
  siblings: number;
  parent?: TreeRow;
  precedingFolderId?: string;
}

const collator = new Intl.Collator("zh-CN", { numeric: true });

export function notebookFilename(note: Pick<NoteSummary, "title" | "format" | "originalFilename">) {
  const title = note.title || "无标题";
  if (note.format === "document") {
    const original = note.originalFilename ?? "";
    const dot = original.lastIndexOf(".");
    if (dot <= 0 || dot === original.length - 1) return title;
    const suffix = original.slice(dot);
    return title.toLowerCase().endsWith(suffix.toLowerCase()) ? title : title + suffix;
  }
  if (note.format === "html") return /\.html?$/i.test(title) ? title : title + ".html";
  return /\.(?:md|markdown|mdown)$/i.test(title) ? title : title + ".md";
}

export function indexNotebook(tree: NotebookTree, notes: NoteSummary[], search: string) {
  const items = new Map<string, TreeItem>();
  const children = new Map<string | null, TreeItem[]>();
  const append = (item: TreeItem) => {
    items.set(item.id, item);
    const siblings = children.get(item.parentId);
    if (siblings) siblings.push(item);
    else children.set(item.parentId, [item]);
  };
  for (const folder of [...tree.folders].sort((a, b) => collator.compare(a.name, b.name) || a.id.localeCompare(b.id))) {
    append({ id: folder.id, name: folder.name, parentId: folder.parentId, folder });
  }
  for (const note of notes) {
    append({ id: note.id, name: note.title || "无标题", parentId: tree.noteParents[note.id] ?? null, note });
  }

  const needle = search.trim().toLocaleLowerCase();
  const matches = new Set<string>();
  if (needle) {
    // The workspace already filtered note titles/body through the Core client.
    for (const item of items.values()) {
      if (item.folder && !item.name.toLocaleLowerCase().includes(needle)) continue;
      let cursor: TreeItem | undefined = item;
      while (cursor && !matches.has(cursor.id)) {
        matches.add(cursor.id);
        cursor = cursor.parentId ? items.get(cursor.parentId) : undefined;
      }
    }
  }
  return { items, children, matches: needle ? matches : null };
}

export function flattenNotebook(
  index: ReturnType<typeof indexNotebook>,
  expanded: ReadonlySet<string>,
): TreeRow[] {
  const rows: TreeRow[] = [];
  const stack: TreeRow[] = [];
  const addChildren = (parent?: TreeRow) => {
    let siblings = index.children.get(parent?.item.id ?? null) ?? [];
    if (index.matches) siblings = siblings.filter((item) => index.matches!.has(item.id));
    for (let i = siblings.length - 1; i >= 0; i--) {
      stack.push({ item: siblings[i], depth: (parent?.depth ?? 0) + 1, position: i + 1, siblings: siblings.length, parent });
    }
  };
  addChildren();
  while (stack.length) {
    const row = stack.pop()!;
    const previous = rows[rows.length - 1];
    if (previous && previous.depth > row.depth) {
      let folder = previous.parent;
      while (folder && folder.depth > row.depth) folder = folder.parent;
      // A last direct leaf turns into its own icon. Only a passing ancestor
      // rail or a disclosure on that axis can carry on into the next row.
      const endsAtLeaf = folder === previous.parent && (index.matches !== null || !index.children.has(previous.item.id));
      if (!endsAtLeaf) row.precedingFolderId = folder?.item.id;
    }
    rows.push(row);
    if (row.item.folder && (expanded.has(row.item.id) || index.matches)) {
      addChildren(row);
    }
  }
  return rows;
}

/** Resolve the covering folders only for rows mounted by the virtualizer. */
export function folderScopes(row: TreeRow) {
  const owners = [];
  for (let parent = row.parent; parent; parent = parent.parent) owners.push(parent.item.id);
  return owners.reverse();
}

export function moveDestinations(folders: NotebookFolder[], excluded: string | undefined) {
  const tree = indexNotebook({ folders, noteParents: {} }, [], "");
  const choices: { id: string; label: string }[] = [];
  const stack: { item: TreeItem; path: string }[] = [];
  const descend = (parentId: string | null, path: string) => {
    const children = tree.children.get(parentId) ?? [];
    for (let i = children.length - 1; i >= 0; i--) {
      if (children[i].id !== excluded) stack.push({ item: children[i], path });
    }
  };
  descend(null, "");
  while (stack.length) {
    const { item, path } = stack.pop()!;
    const label = path ? path + " / " + item.name : item.name;
    choices.push({ id: item.id, label });
    descend(item.id, label);
  }
  return choices;
}

export function canMoveItem(item: TreeItem, parent: string | null, parents: ReadonlyMap<string, string | null>) {
  if (item.parentId === parent || (parent !== null && !parents.has(parent))) return false;
  for (let id = parent; id !== null; id = parents.get(id) ?? null) {
    if (id === item.id) return false;
  }
  return true;
}
