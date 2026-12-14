import { useEffect, useRef, useState } from "react";
import { InfiniteDesktopWorkspace } from "./web/index";
import { WorkspaceMediaProvider } from "./web/mediaView";
import { createWorkspaceSession, type WorkspaceTransport } from "./workspaceSession";
import type { DesktopStore } from "./web/store";
export type { WorkspaceTransport } from "./workspaceSession";

let transitions: Promise<unknown> = Promise.resolve();
function queue(task: () => Promise<void>) { transitions = transitions.then(task, task).catch(() => {}); }

export function DesktopWorkspacePage({ transport, titlebarTarget, mediaLibraryUuid, libraryWindow, leavingForLibrary, onExit, onReady, onError }: {
  libraryWindow?: React.ReactNode;
  transport: WorkspaceTransport;
  titlebarTarget: HTMLElement | null;
  mediaLibraryUuid: string | null;
  leavingForLibrary?: () => boolean;
  onExit: () => void;
  onReady: () => void;
  onError: (message: string) => void;
}) {
  const [store, setStore] = useState<DesktopStore | null>(null);
  const exitReason = useRef(leavingForLibrary);
  exitReason.current = leavingForLibrary;
  useEffect(() => {
    let disposed = false;
    let session: ReturnType<typeof createWorkspaceSession> | undefined;
    setStore(null);
    queue(async () => {
      if (disposed) return;
      try {
        const id = await transport.open();
        if (disposed) { await transport.call(id, "close"); return; }
        session = createWorkspaceSession(transport, id, onExit);
        setStore(session.store);
      } catch (cause) {
        if (!disposed) onError((cause instanceof Error ? cause.message : String(cause)).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));
      }
    });
    return () => {
      disposed = true;
      if (session) {
        // Capture the user's action before any queued opens can reset it.
        const { close } = session;
        const reason = exitReason.current?.() ? "library" : undefined;
        queue(() => close(reason));
      }
    };
  }, [transport, onExit, onError]);
  return store ? <WorkspaceMediaProvider libraryUuid={mediaLibraryUuid} mediaSource={store.bridge.mediaSource}>
    <InfiniteDesktopWorkspace store={store} titlebarTarget={titlebarTarget} onReady={onReady} libraryWindow={libraryWindow} />
  </WorkspaceMediaProvider> : null;
}
