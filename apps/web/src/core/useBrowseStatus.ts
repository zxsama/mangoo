import type { BrowseStatus } from "@mangoo/core-client";
import { useEffect, useRef, useState } from "react";
import type { createCoreClient } from "./client";

type Scope = {
  context: number | undefined;
  rootId: number | null;
  folderId: number | null;
  recursive: boolean;
  scanning: boolean;
};

export function useBrowseStatus(
  client: ReturnType<typeof createCoreClient>,
  { context, rootId, folderId, recursive, scanning }: Scope,
  refresh: (status: BrowseStatus, previous?: BrowseStatus) => Promise<boolean>
) {
  const scope = [context, rootId, folderId, recursive].join(":");
  const [snapshot, setSnapshot] = useState<{ scope: string; status: BrowseStatus }>();
  const confirmed = useRef<{
    client: typeof client;
    context: number;
    rootId: number;
    folderId: number | null;
    recursive: boolean;
    revision: number;
  } | null>(null);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const scanningRef = useRef(scanning);
  scanningRef.current = scanning;

  useEffect(() => {
    if (rootId === null || context === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let previous: BrowseStatus | undefined;
    let countingSince = 0;
    // The first status can arrive after a change to an already displayed list.
    // Only reuse a revision confirmed by a refresh of this Library and root.
    const last = confirmed.current;
    const sameConfirmedScope = last?.client === client
      && last.context === context
      && last.rootId === rootId
      && last.folderId === folderId
      && last.recursive === recursive;
    let applied = sameConfirmedScope ? last.revision : 0;
    let baselineCaptured = sameConfirmedScope;
    let awaitingRefresh = false;
    let skippedRefreshes = 0;
    let failures = 0;
    const display = (status: BrowseStatus) => {
      if (status.counting && !previous?.counting) countingSince = performance.now();
      if (!previous || status.counting !== previous.counting || status.fileCount !== previous.fileCount
        || status.orderedInventory !== previous.orderedInventory
        || status.coveredByWatch !== previous.coveredByWatch
        || (status.fileCount == null && status.revision !== previous.revision)) {
        setSnapshot({ scope, status });
      }
      previous = status;
    };

    const poll = async () => {
      timer = undefined;
      if (signal.aborted) return;
      if (!document.hidden) {
        try {
          const status = await client.getBrowseStatus({
            rootId, folderId: folderId ?? undefined, includeDescendants: recursive
          }, { signal });
          if (signal.aborted) return;
          const before = previous;
          if (status.fileCount != null || !previous) display(status);
          // On a freshly selected idle scope, adopt the initial revision as the
          // baseline instead of triggering a redundant full reload right after
          // folder navigation already fetched the latest data.
          if (
            !baselineCaptured &&
            !before &&
            !scanningRef.current &&
            !status.counting &&
            status.fileCount == null &&
            Number.isSafeInteger(status.revision)
          ) {
            applied = status.revision;
            confirmed.current = { client, context, rootId, folderId, recursive, revision: applied };
            baselineCaptured = true;
          }
          awaitingRefresh = Number.isSafeInteger(status.revision) && status.revision !== applied;
          if (awaitingRefresh) {
            const refreshed = await refreshRef.current(status, before);
            if (signal.aborted) return;
            if (refreshed) {
              applied = status.revision;
              confirmed.current = { client, context, rootId, folderId, recursive, revision: applied };
              baselineCaptured = true;
              awaitingRefresh = false;
              skippedRefreshes = 0;
            } else {
              skippedRefreshes = Math.min(skippedRefreshes + 1, 4);
            }
          } else {
            skippedRefreshes = 0;
          }
          // Keep the final count until the last indexed page has replaced its placeholders.
          if (status.fileCount == null && !awaitingRefresh) display(status);
          failures = 0;
        } catch {
          if (signal.aborted) return;
          failures += 1;
        }
      }
      if (signal.aborted) return;
      const delay = failures ? Math.min(15_000, 1000 * 2 ** failures)
        : document.hidden ? 10_000
        : awaitingRefresh ? Math.min(2000, 350 * 2 ** Math.min(skippedRefreshes, 3))
        : previous?.counting ? (performance.now() - countingSince > 5000 ? 500 : 200)
        : scanningRef.current && previous?.fileCount == null ? 350
        : previous?.fileCount != null ? 250 : 5000;
      timer = window.setTimeout(poll, delay);
    };
    const resume = () => {
      if (document.hidden || timer === undefined) return;
      window.clearTimeout(timer);
      void poll();
    };
    document.addEventListener("visibilitychange", resume);
    void poll();
    return () => {
      document.removeEventListener("visibilitychange", resume);
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [client, scope, rootId, folderId, recursive, context]);

  return snapshot?.scope === scope ? snapshot.status : undefined;
}
