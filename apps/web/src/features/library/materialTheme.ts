import data from "./materialThemeData.json" with { type: "json" };

export type MaterialItemKind = "file" | "folder";
export const materialIconIds: readonly string[] = Object.keys(data.metrics);
const metrics: Readonly<Record<string, readonly (string | number)[]>> = data.metrics;

function aliases(groups: Record<string, string>) {
  const names = new Map<string, string>();
  for (const [icon, group] of Object.entries(groups)) {
    for (const name of group.split("\t")) names.set(name, icon);
  }
  return names;
}

// Only expand the filename associations when a consumer starts resolving
// names. The shared identity picker just needs the IDs and geometry.
function associationIndex() {
  return {
    fileNames: aliases(data.fileNames), fileExtensions: aliases(data.fileExtensions),
    folderNames: aliases(data.folderNames), languageIds: aliases(data.languageIds),
    expanded: new Map(Object.entries(data.expanded)),
  };
}
type AssociationIndex = ReturnType<typeof associationIndex>;
let associations: AssociationIndex | undefined;

function normalizePath(name: string) {
  return name.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

function matchName(path: string, table: Map<string, string>) {
  // The theme includes parent-qualified names such as .config/graphqlrc.json.
  let name = path;
  while (name) {
    const match = table.get(name);
    if (match) return match;
    const separator = name.indexOf("/");
    if (separator < 0) break;
    name = name.slice(separator + 1);
  }
  return undefined;
}

function matchFile(path: string, index: AssociationIndex) {
  const exact = matchName(path, index.fileNames);
  if (exact) return exact;
  const filename = path.slice(path.lastIndexOf("/") + 1);
  for (let dot = filename.indexOf("."); dot >= 0; dot = filename.indexOf(".", dot + 1)) {
    const match = index.fileExtensions.get(filename.slice(dot + 1));
    if (match) return match;
  }
  return undefined;
}

export function resolveMaterialIcon(name: string, kind: MaterialItemKind, open = false, languageId?: string) {
  const index = associations ??= associationIndex();
  const path = normalizePath(name);
  if (kind === "folder") {
    const id = matchName(path, index.folderNames);
    if (open) return (id && index.expanded.get(id)) || data.folderExpanded;
    return id ?? data.folder;
  }
  return matchFile(path, index) ?? index.languageIds.get(languageId?.toLowerCase() ?? "") ?? data.file;
}

let previousSearch: { query: string; ids: ReadonlySet<string> } | undefined;

/** Let the picker find the actual artwork by a bare extension, filename, folder or language. */
export function materialIconSearchMatches(query: string): ReadonlySet<string> {
  if (previousSearch?.query === query) return previousSearch.ids;
  const index = associations ??= associationIndex();
  const path = normalizePath(query.trim());
  const folder = matchName(path, index.folderNames);
  const aliases = [
    matchFile(path, index), index.fileExtensions.get(path.replace(/^\./, "")),
    index.languageIds.get(path), folder, folder && index.expanded.get(folder),
  ];
  const ids = new Set(aliases.filter((id): id is string => id !== undefined));
  previousSearch = { query, ids };
  return ids;
}

function metric(id: string) {
  return Object.hasOwn(metrics, id) ? metrics[id] : metrics[data.file];
}

/** Base fill for the actual artwork, including the body of a named folder. */
export function materialIconColor(id: string): string {
  return String(metric(id)[0]);
}

/** Visible ink, normalized to the square rendered viewport (one unit = size). */
export function materialIconBounds(id: string) {
  const [, left, top, width, height] = metric(id);
  return {
    x: Number(left) / data.samples, y: Number(top) / data.samples,
    width: Number(width) / data.samples, height: Number(height) / data.samples,
  };
}

export function materialIconHref(id: string): string {
  const icon = Object.hasOwn(metrics, id) ? id : data.file;
  const group = icon.startsWith("folder") ? "folders" : "files";
  return `${import.meta.env?.BASE_URL ?? "/"}material-${group}-${data.version}.svg#${icon}`;
}
