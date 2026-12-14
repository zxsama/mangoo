import { Fragment, lazy, Suspense, useCallback, useState, type ReactNode } from "react";
import { getDesktopBridge } from "../../core/desktop";
import type { LibraryLoadPhase } from "../../core/libraryTypes";
import { LibraryLoadingOverlay } from "../library/LibraryLoadingOverlay";
import { useHostCapability } from "./hostPlugins";

export interface WorkspaceContent {
  libraryWindow: ReactNode;
  leavingForLibrary(): boolean;
}

export interface HostWorkspace {
  id: string;
  name: string;
  page(titlebarTarget: HTMLElement | null, onExit: () => void, onReady: () => void, onError: (error: string) => void,
       mediaLibraryUuid: string | null, content: WorkspaceContent): ReactNode;
}

export function HostWorkspaceStage({ workspace, titlebarTarget, mediaLibraryUuid, onExit, content }: {
  content: WorkspaceContent;
  workspace: HostWorkspace;
  titlebarTarget: HTMLElement | null;
  mediaLibraryUuid: string | null;
  onExit: () => void;
}) {
  const [phase, setPhase] = useState<LibraryLoadPhase>("opening-library");
  const [attempt, setAttempt] = useState(0);
  const ready = useCallback(() => setPhase("ready"), []);
  const failed = useCallback((message: string) => setPhase({ kind: "error", message }), []);
  return <>
    <Suspense fallback={null}>
      <Fragment key={attempt}>{workspace.page(titlebarTarget, onExit, ready, failed, mediaLibraryUuid, content)}</Fragment>
    </Suspense>
    <LibraryLoadingOverlay phase={phase} openingLabel={`正在打开${workspace.name}…`} switchLabel="返回资料库"
      onSwitchLibrary={onExit} onRetry={() => { setPhase("opening-library"); setAttempt(value => value + 1); }} />
  </>;
}

const InfiniteDesktopPage = lazy(() => import("@mangoo/plugin-infinite-desktop/workspace")
  .then(module => ({ default: module.DesktopWorkspacePage })));

/** Built-in registrations surface only when both Core and the local shell support them. */
export function useHostWorkspaces(): HostWorkspace[] {
  const ready = useHostCapability("infinite-desktop.v1");
  const transport = getDesktopBridge()?.infiniteDesktop;
  return ready && transport ? [{
    id: "com.mangoo.infinite-desktop",
    name: "无限桌面",
    page: (titlebarTarget, onExit, onReady, onError, mediaLibraryUuid, content) =>
      <InfiniteDesktopPage transport={transport} titlebarTarget={titlebarTarget} mediaLibraryUuid={mediaLibraryUuid}
        {...content} onExit={onExit} onReady={onReady} onError={onError} />
  }] : [];
}
