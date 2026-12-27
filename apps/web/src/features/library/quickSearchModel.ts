import type { FolderRecord, RootRecord } from "@mangoo/core-client";

export type QuickSearchScope = "all" | "files" | "folders" | "image" | "video" | "document";

export interface QuickSearchFolderCandidate {
  key: string;
  kind: "root" | "folder";
  rootId: number;
  folderId: number | null;
  name: string;
  subtitle: string;
  fileCount: number | null;
  icon?: string | null;
  color?: string | null;
  root?: RootRecord;
  folder?: FolderRecord;
}

const RECENT_SEARCH_STORAGE_KEY = "mangoo.quickSearchRecent.v1";
const MAX_RECENT_SEARCHES = 6;
export const QUICK_SEARCH_FOLDER_LIMIT = 10;

export function readRecentQuickSearches(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(RECENT_SEARCH_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .slice(0, MAX_RECENT_SEARCHES);
  } catch {
    return [];
  }
}

export function recordRecentQuickSearch(query: string): string[] {
  const trimmed = query.trim();
  const existing = readRecentQuickSearches();
  if (!trimmed) return existing;
  const next = [
    trimmed,
    ...existing.filter((entry) => entry.toLowerCase() !== trimmed.toLowerCase())
  ].slice(0, MAX_RECENT_SEARCHES);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(RECENT_SEARCH_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota issues.
    }
  }
  return next;
}

export function clearRecentQuickSearches(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(RECENT_SEARCH_STORAGE_KEY);
  } catch {
    // Ignore storage quota issues.
  }
}

export function splitHighlightMatches(
  text: string,
  query: string
): Array<{ text: string; matched: boolean }> {
  const trimmed = query.trim();
  if (!trimmed || !text) {
    return [{ text, matched: false }];
  }
  const tokens = Array.from(
    new Set(
      trimmed
        .toLowerCase()
        .split(/\s+/)
        .filter((token) => token.length > 0)
    )
  ).sort((a, b) => b.length - a.length);
  if (tokens.length === 0) {
    return [{ text, matched: false }];
  }
  const lower = text.toLowerCase();
  const ranges: Array<[number, number]> = [];
  for (const token of tokens) {
    let cursor = 0;
    while (cursor < lower.length) {
      const index = lower.indexOf(token, cursor);
      if (index === -1) break;
      ranges.push([index, index + token.length]);
      cursor = index + token.length;
    }
  }
  if (ranges.length === 0) {
    return [{ text, matched: false }];
  }
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of ranges) {
    const previous = merged[merged.length - 1];
    if (previous && start <= previous[1]) {
      previous[1] = Math.max(previous[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  const parts: Array<{ text: string; matched: boolean }> = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) {
      parts.push({ text: text.slice(cursor, start), matched: false });
    }
    parts.push({ text: text.slice(start, end), matched: true });
    cursor = end;
  }
  if (cursor < text.length) {
    parts.push({ text: text.slice(cursor), matched: false });
  }
  return parts;
}

export function filterQuickSearchFolders(
  candidates: readonly QuickSearchFolderCandidate[],
  query: string,
  limit = QUICK_SEARCH_FOLDER_LIMIT
): QuickSearchFolderCandidate[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    return candidates.slice(0, limit);
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const scored: Array<{ candidate: QuickSearchFolderCandidate; score: number }> = [];

  for (const candidate of candidates) {
    const nameLower = candidate.name.toLowerCase();
    const subtitleLower = candidate.subtitle.toLowerCase();
    const combined = `${nameLower} ${subtitleLower}`;
    if (!tokens.every((token) => combined.includes(token))) {
      continue;
    }
    let score = 0;
    if (nameLower === trimmed) score += 120;
    else if (nameLower.startsWith(trimmed)) score += 90;
    else if (nameLower.includes(trimmed)) score += 60;
    else score += 25;
    if (candidate.kind === "root") score += 4;
    scored.push({ candidate, score });
  }

  scored.sort((a, b) => b.score - a.score || a.candidate.name.localeCompare(b.candidate.name));
  return scored.slice(0, limit).map((entry) => entry.candidate);
}
