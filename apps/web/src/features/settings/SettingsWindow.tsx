import { useCallback, useEffect, useState } from "react";
import { SecondaryWindowFrame } from "../../app-shell/SecondaryWindowFrame";
import { useOverlayScrollbars } from "../../app-shell/useOverlayScrollbars";
import { useSecondaryWindowInterfaceStyle } from "../../app-shell/useSecondaryWindowInterfaceStyle";
import { getDesktopBridge, listLibraries, subscribeLibraryPhase } from "../../core/desktop";
import { createLibraryContextTracker } from "../../core/libraryContextTracker";
import { broadcastPreference, subscribePreference } from "../../core/preferenceSync";
import {
  readStoredShowChildFolderContents,
  SHOW_SUBFOLDER_CONTENTS_CHANGED_EVENT,
  SHOW_SUBFOLDER_CONTENTS_STORAGE_KEY,
  storeShowChildFolderContents
} from "../../core/useLibraryData";
import { useThumbnailCacheManager } from "../../core/useThumbnailCacheManager";
import {
  readStoredLibraryGridPreferences,
  storeLibraryGridPreferences,
  type LibraryGridPreferences
} from "../media-grid/gridPreferences";
import {
  readStoredPreviewPreferences,
  storePreviewPreferences,
  type PreviewPreferences
} from "../preview/previewPreferences";
import { SettingsPanels } from "./settingsPanels";

// Renderer preferences use localStorage and BroadcastChannel. The desktop host
// owns native window material so it can apply it before any renderer loads.
export function SettingsWindow() {
  const interfaceStyle = useSecondaryWindowInterfaceStyle({ broadcastChanges: true });
  useOverlayScrollbars(".host-settings");
  const [gridPreferences, setGridPreferences] = useState<LibraryGridPreferences>(() =>
    readStoredLibraryGridPreferences()
  );
  const [previewPreferences, setPreviewPreferences] = useState<PreviewPreferences>(() =>
    readStoredPreviewPreferences()
  );
  const [showChildFolderContents, setShowChildFolderContents] = useState<boolean>(() =>
    readStoredShowChildFolderContents()
  );
  const [activeLibraryContext, setActiveLibraryContext] = useState<{
    libraryId: string;
    libraryName: string;
  } | null>(null);

  useEffect(() => {
    const tracker = createLibraryContextTracker({
      loadLibraries: listLibraries,
      onContext: setActiveLibraryContext
    });
    void tracker.start();
    const unsubscribe = subscribeLibraryPhase((phase) => {
      void tracker.onPhase(phase);
    });
    return () => {
      tracker.dispose();
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const offPreview = subscribePreference("preview", (value) =>
      setPreviewPreferences(value as PreviewPreferences)
    );
    const offGrid = subscribePreference("grid", (value) =>
      setGridPreferences(value as LibraryGridPreferences)
    );
    return () => {
      offPreview();
      offGrid();
    };
  }, []);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === SHOW_SUBFOLDER_CONTENTS_STORAGE_KEY) {
        setShowChildFolderContents(readStoredShowChildFolderContents());
      }
    };
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<boolean>).detail;
      if (typeof detail === "boolean") {
        setShowChildFolderContents(detail);
      }
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(SHOW_SUBFOLDER_CONTENTS_CHANGED_EVENT, onChanged);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(SHOW_SUBFOLDER_CONTENTS_CHANGED_EVENT, onChanged);
    };
  }, []);

  // Settings only needs thumbnail-cache stats/actions and diagnostics, avoiding a
  // duplicate full library media/folder/watch session in the secondary window.
  const thumbnailCache = useThumbnailCacheManager({
    activeLibraryId: activeLibraryContext?.libraryId ?? null,
    activeLibraryName: activeLibraryContext?.libraryName ?? null
  });

  const handleClose = useCallback(async () => {
    const bridge = getDesktopBridge();
    if (bridge?.closeSettingsWindow) {
      await bridge.closeSettingsWindow();
      return;
    }
    if (bridge?.windowControls) {
      await bridge.windowControls.close();
      return;
    }
    window.close();
  }, []);

  const handleGridChange = useCallback((patch: Partial<LibraryGridPreferences>) => {
    setGridPreferences((current) => {
      const next = { ...current, ...patch };
      storeLibraryGridPreferences(next);
      broadcastPreference("grid", next);
      return next;
    });
  }, []);

  const handlePreviewChange = useCallback((patch: Partial<PreviewPreferences>) => {
    setPreviewPreferences((current) => {
      const next = { ...current, ...patch };
      storePreviewPreferences(next);
      broadcastPreference("preview", next);
      return next;
    });
  }, []);

  const handleShowChildFolderContentsChange = useCallback((next: boolean) => {
    setShowChildFolderContents(next);
    storeShowChildFolderContents(next);
  }, []);

  return (
    <SecondaryWindowFrame
      bodyClassName="settings-window-body"
      onRequestClose={handleClose}
      role="settings"
      title="偏好设置"
      windowClassName="settings-window"
    >
      <SettingsPanels
        activeLibraryName={activeLibraryContext?.libraryName ?? null}
        gridPreferences={gridPreferences}
        interfaceStyle={interfaceStyle}
        library={thumbnailCache}
        onGridPreferencesChange={handleGridChange}
        onPreviewPreferencesChange={handlePreviewChange}
        onShowChildFolderContentsChange={handleShowChildFolderContentsChange}
        previewPreferences={previewPreferences}
        showChildFolderContents={showChildFolderContents}
      />
    </SecondaryWindowFrame>
  );
}
