import { useCallback, useSyncExternalStore } from "react";
import type { createCoreClient } from "@mangoo/web/plugin-host";
import { notebookNoticeRequest, type NotebookNotice } from "./notebookNotifications";
import { isTemporaryCoreFailure } from "./notebookConnection";

type NoticeRequest = ReturnType<typeof notebookNoticeRequest>;
type DeferredNotice = { libraryId: string; request: NoticeRequest; retryWhenConnected: boolean };

// Keep undelivered results when the user leaves the notebook and returns in this window.
let deferred: DeferredNotice[] = [];
const sending = new Set<string>();
const listeners = new Set<() => void>();
const snapshot = () => deferred;
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useNotebookNotifications(
  client: ReturnType<typeof createCoreClient>,
  options: { libraryId: string; contextRevision: number },
) {
  const pending = useSyncExternalStore(subscribe, snapshot).filter(item => item.libraryId === options.libraryId);
  const deliver = useCallback(async (request: NoticeRequest) => {
    const id = request.occurrenceId;
    if (sending.has(id)) return;
    sending.add(id);
    try {
      await client.publishPluginNotification("com.mangoo.notebook", request, options);
      deferred = deferred.filter(item => item.request.occurrenceId !== id);
    } catch (cause) {
      deferred = [...deferred.filter(item => item.request.occurrenceId !== id),
        { libraryId: options.libraryId, request, retryWhenConnected: isTemporaryCoreFailure(cause) }];
    } finally {
      sending.delete(id);
      for (const listener of listeners) listener();
    }
  }, [client, options]);
  const notify = useCallback((notice: NotebookNotice) => deliver(notebookNoticeRequest(notice)), [deliver]);
  const retry = useCallback((temporaryOnly = false) => Promise.all(deferred
    .filter(item => item.libraryId === options.libraryId && (!temporaryOnly || item.retryWhenConnected))
    .map(item => deliver(item.request))), [deliver, options.libraryId]);
  return { notify, pending, retry };
}
