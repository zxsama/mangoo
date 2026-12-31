import { useEffect, useMemo, useRef, useState } from "react";
import { subscribePluginChanges } from "../plugins/pluginQuerySync";
import type { FolderRecord, MediaRecord } from "@mangoo/core-client";
import { createCoreClient } from "../../core/client";
import { registerMediaCacheResetListener } from "../../core/mediaResources";
import {
  coverCandidateRank,
  isUsableImageCoverCandidate,
  pickBestFolderCoverMedia,
  rankFolderCoverCandidates
} from "./folderCoverSelection.ts";

export { pickBestFolderCoverMedia, rankFolderCoverCandidates };

const FOLDER_COVER_FETCH_LIMIT = 96;
export const FOLDER_COVER_CONCURRENT_FETCH_LIMIT = 3;
const FOLDER_COVER_IMAGE_CANDIDATE_LIMIT = 8;
const FOLDER_COVER_IMAGE_MAX_PAGES = 2;
const FOLDER_COVER_VIDEO_CANDIDATE_LIMIT = 8;
const FOLDER_COVER_FALLBACK_CANDIDATE_LIMIT = 12;
const FOLDER_COVER_MAX_STORED_CANDIDATES = 4;
const FOLDER_COVER_EMPTY_RETRY_MS = 3000;
const FOLDER_COVER_ERROR_RETRY_MS = 2500;
const MAX_SHARED_FOLDER_COVERS = 2000;

function hasUsableImageCover(media: readonly MediaRecord[]): boolean {
  return media.length > 0 && isUsableImageCoverCandidate(media[0]);
}

interface SharedCoverCacheMeta {
  revision: number | undefined;
  fileCount: number | null | undefined;
  fetchedDuringScan: boolean;
}

interface SharedInFlightCoverEntry {
  controller: AbortController;
  revision: number | undefined;
  fileCount: number | null | undefined;
  fetchedDuringScan: boolean;
  consumers: Set<symbol>;
}

let sharedCoversSnapshot = new Map<number, MediaRecord[]>();
const sharedCoverMeta = new Map<number, SharedCoverCacheMeta>();
const sharedInFlightByFolderId = new Map<number, SharedInFlightCoverEntry>();
const sharedCoverErrorRetryAt = new Map<number, number>();
let sharedCoverErrorRetryTimer: number | null = null;
const sharedListeners = new Set<() => void>();
let sharedLibraryResetRegistered = false;
let unsubscribeSharedPluginChanges: (() => void) | null = null;

function notifySharedCoverListeners(): void {
  for (const listener of sharedListeners) {
    listener();
  }
}

function scheduleSharedCoverErrorRetry(): void {
  if (sharedCoverErrorRetryAt.size === 0) {
    if (sharedCoverErrorRetryTimer !== null) {
      window.clearTimeout(sharedCoverErrorRetryTimer);
      sharedCoverErrorRetryTimer = null;
    }
    return;
  }
  if (sharedCoverErrorRetryTimer !== null) {
    return;
  }
  let nextDueAt = Number.POSITIVE_INFINITY;
  for (const dueAt of sharedCoverErrorRetryAt.values()) {
    if (dueAt < nextDueAt) {
      nextDueAt = dueAt;
    }
  }
  const delayMs = Math.max(100, nextDueAt - Date.now());
  sharedCoverErrorRetryTimer = window.setTimeout(() => {
    sharedCoverErrorRetryTimer = null;
    const now = Date.now();
    for (const [folderId, dueAt] of sharedCoverErrorRetryAt) {
      if (dueAt <= now) {
        sharedCoverErrorRetryAt.delete(folderId);
      }
    }
    notifySharedCoverListeners();
    scheduleSharedCoverErrorRetry();
  }, delayMs);
}

function resetSharedFolderCovers(): void {
  for (const entry of sharedInFlightByFolderId.values()) {
    entry.controller.abort();
  }
  sharedInFlightByFolderId.clear();
  sharedCoverMeta.clear();
  sharedCoverErrorRetryAt.clear();
  if (sharedCoverErrorRetryTimer !== null) {
    window.clearTimeout(sharedCoverErrorRetryTimer);
    sharedCoverErrorRetryTimer = null;
  }
  if (sharedCoversSnapshot.size > 0) {
    sharedCoversSnapshot = new Map();
  }
  notifySharedCoverListeners();
}

function ensureSharedLibraryResetRegistered(): void {
  if (sharedLibraryResetRegistered) {
    return;
  }
  sharedLibraryResetRegistered = true;
  registerMediaCacheResetListener(resetSharedFolderCovers);
}

function writeSharedFolderCovers(
  entries: Array<{
    folderId: number;
    media: MediaRecord[];
    revision: number | undefined;
    fileCount: number | null | undefined;
    fetchedDuringScan: boolean;
  }>
): void {
  if (entries.length === 0) {
    return;
  }
  const next = new Map(sharedCoversSnapshot);
  for (const entry of entries) {
    sharedCoverMeta.set(entry.folderId, {
      revision: entry.revision,
      fileCount: entry.fileCount,
      fetchedDuringScan: entry.fetchedDuringScan
    });
    next.delete(entry.folderId);
    next.set(entry.folderId, entry.media);
  }
  while (next.size > MAX_SHARED_FOLDER_COVERS) {
    const oldestKey = next.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    next.delete(oldestKey);
    sharedCoverMeta.delete(oldestKey);
  }
  sharedCoversSnapshot = next;
  notifySharedCoverListeners();
}

function releaseConsumerFromInFlight(
  consumerToken: symbol,
  retainFolderIds?: ReadonlySet<number>
): void {
  let releasedAny = false;
  for (const [folderId, entry] of sharedInFlightByFolderId) {
    if (retainFolderIds?.has(folderId)) {
      continue;
    }
    if (!entry.consumers.delete(consumerToken)) {
      continue;
    }
    if (entry.consumers.size === 0) {
      entry.controller.abort();
      sharedInFlightByFolderId.delete(folderId);
      releasedAny = true;
    }
  }
  if (releasedAny) {
    notifySharedCoverListeners();
  }
}

export function useFolderCovers(
  folders: FolderRecord[],
  options: { disabled?: boolean; activeScan?: boolean; revision?: number } = {}
): Map<number, MediaRecord[]> {
  ensureSharedLibraryResetRegistered();
  const client = useMemo(() => createCoreClient(), []);
  const disabled = options.disabled ?? false;
  const activeScan = options.activeScan ?? false;
  const revision = options.revision;
  const consumerTokenRef = useRef<symbol | null>(null);
  if (consumerTokenRef.current === null) {
    consumerTokenRef.current = Symbol("folder-cover-consumer");
  }
  const [coversByFolderId, setCoversByFolderId] = useState<Map<number, MediaRecord[]>>(
    () => sharedCoversSnapshot
  );
  const [storeVersion, setStoreVersion] = useState(0);

  useEffect(() => {
    const consumerToken = consumerTokenRef.current!;
    const handleStoreUpdate = () => {
      setCoversByFolderId(sharedCoversSnapshot);
      setStoreVersion((value) => value + 1);
    };
    if (sharedListeners.size === 0 && unsubscribeSharedPluginChanges === null) {
      unsubscribeSharedPluginChanges = subscribePluginChanges(resetSharedFolderCovers);
    }
    sharedListeners.add(handleStoreUpdate);
    setCoversByFolderId(sharedCoversSnapshot);
    return () => {
      sharedListeners.delete(handleStoreUpdate);
      releaseConsumerFromInFlight(consumerToken);
      if (sharedListeners.size === 0 && unsubscribeSharedPluginChanges !== null) {
        const unsub = unsubscribeSharedPluginChanges;
        unsubscribeSharedPluginChanges = null;
        unsub();
      }
    };
  }, []);

  useEffect(() => {
    const consumerToken = consumerTokenRef.current!;
    if (disabled) {
      releaseConsumerFromInFlight(consumerToken);
      return;
    }

    const targetFolders = folders.slice(0, FOLDER_COVER_FETCH_LIMIT);
    const targetFolderIds = new Set(targetFolders.map((folder) => folder.id));
    releaseConsumerFromInFlight(consumerToken, targetFolderIds);

    const emptyTargetFolders: Array<{
      folderId: number;
      media: MediaRecord[];
      revision: number | undefined;
      fileCount: number | null | undefined;
      fetchedDuringScan: boolean;
    }> = [];
    const fetchableMissingFolders: FolderRecord[] = [];
    for (const folder of targetFolders) {
      const existingInFlight = sharedInFlightByFolderId.get(folder.id);
      if (existingInFlight) {
        existingInFlight.consumers.add(consumerToken);
        if (revision !== undefined) {
          existingInFlight.revision = revision;
        }
        existingInFlight.fileCount = folder.fileCount;
        continue;
      }
      const cachedMedia = sharedCoversSnapshot.get(folder.id);
      const meta = sharedCoverMeta.get(folder.id);
      let needsRefresh = cachedMedia === undefined || meta === undefined;
      if (!needsRefresh && cachedMedia !== undefined && meta !== undefined) {
        const fileCountChanged =
          typeof folder.fileCount === "number" &&
          folder.fileCount !== meta.fileCount;
        const scanSettled =
          meta.fetchedDuringScan &&
          !activeScan &&
          (cachedMedia.length === 0 ||
            !hasUsableImageCover(cachedMedia) ||
            (revision !== undefined && meta.revision !== revision));
        needsRefresh = fileCountChanged || scanSettled;
        if (!needsRefresh && revision !== undefined && !(meta.fetchedDuringScan && activeScan)) {
          meta.revision = revision;
        }
      }
      if (!needsRefresh) {
        continue;
      }
      if (folder.fileCount === 0) {
        emptyTargetFolders.push({
          folderId: folder.id,
          media: [],
          revision,
          fileCount: 0,
          fetchedDuringScan: activeScan
        });
        continue;
      }
      const retryAt = sharedCoverErrorRetryAt.get(folder.id);
      if (retryAt !== undefined && retryAt > Date.now()) {
        continue;
      }
      sharedCoverErrorRetryAt.delete(folder.id);
      fetchableMissingFolders.push(folder);
    }

    if (emptyTargetFolders.length > 0) {
      writeSharedFolderCovers(emptyTargetFolders);
    }

    const availableSlots = Math.max(
      0,
      FOLDER_COVER_CONCURRENT_FETCH_LIMIT - sharedInFlightByFolderId.size
    );
    if (availableSlots === 0) {
      return;
    }

    const missingFolders = fetchableMissingFolders.slice(0, availableSlots);
    if (missingFolders.length === 0) {
      return;
    }

    for (const folder of missingFolders) {
      const controller = new AbortController();
      const inFlightEntry: SharedInFlightCoverEntry = {
        controller,
        revision,
        fileCount: folder.fileCount,
        fetchedDuringScan: activeScan,
        consumers: new Set([consumerToken])
      };
      sharedInFlightByFolderId.set(folder.id, inFlightEntry);
      void (async () => {
        let media: MediaRecord[] | null = null;
        let transientError = false;
        try {
          const collectedImages: MediaRecord[] = [];
          for (let page = 0; page < FOLDER_COVER_IMAGE_MAX_PAGES; page += 1) {
            const offset = page * FOLDER_COVER_IMAGE_CANDIDATE_LIMIT;
            const imagePage = await client.listMedia(
              {
                folderId: folder.id,
                includeDescendants: true,
                kind: "image",
                limit: FOLDER_COVER_IMAGE_CANDIDATE_LIMIT,
                offset,
                rootId: folder.rootId,
                sort: "name_asc"
              },
              {
                requestPriority: "resource",
                signal: controller.signal
              }
            );
            if (imagePage.items.length > 0) {
              collectedImages.push(...imagePage.items);
            }
            const bestSoFar = pickBestFolderCoverMedia(collectedImages);
            if (bestSoFar && coverCandidateRank(bestSoFar) <= 1) {
              break;
            }
            if (
              imagePage.items.length < FOLDER_COVER_IMAGE_CANDIDATE_LIMIT ||
              (imagePage.totalCount !== undefined && collectedImages.length >= imagePage.totalCount)
            ) {
              break;
            }
          }
          const rankedImages = rankFolderCoverCandidates(
            collectedImages,
            FOLDER_COVER_MAX_STORED_CANDIDATES
          );
          if (rankedImages.length > 0 && coverCandidateRank(rankedImages[0]) <= 1) {
            media = rankedImages;
          } else {
            const videoPage = await client.listMedia(
              {
                folderId: folder.id,
                includeDescendants: true,
                kind: "video",
                limit: FOLDER_COVER_VIDEO_CANDIDATE_LIMIT,
                offset: 0,
                rootId: folder.rootId,
                sort: "name_asc"
              },
              {
                requestPriority: "resource",
                signal: controller.signal
              }
            );
            const fallbackPage =
              rankedImages.length === 0 && videoPage.items.length === 0
                ? await client.listMedia(
                    {
                      folderId: folder.id,
                      includeDescendants: true,
                      limit: FOLDER_COVER_FALLBACK_CANDIDATE_LIMIT,
                      offset: 0,
                      rootId: folder.rootId,
                      sort: "name_asc"
                    },
                    {
                      requestPriority: "resource",
                      signal: controller.signal
                    }
                  )
                : null;
            const combined = [
              ...collectedImages,
              ...videoPage.items,
              ...(fallbackPage?.items ?? [])
            ];
            media = rankFolderCoverCandidates(combined, FOLDER_COVER_MAX_STORED_CANDIDATES);
          }
        } catch (cause) {
          if (!isAbortError(cause)) {
            transientError = true;
          }
        } finally {
          if (sharedInFlightByFolderId.get(folder.id) === inFlightEntry) {
            sharedInFlightByFolderId.delete(folder.id);
            if (media !== null) {
              sharedCoverErrorRetryAt.delete(folder.id);
              writeSharedFolderCovers([
                {
                  folderId: folder.id,
                  media,
                  revision: inFlightEntry.revision,
                  fileCount: inFlightEntry.fileCount,
                  fetchedDuringScan: inFlightEntry.fetchedDuringScan
                }
              ]);
            } else {
              if (transientError) {
                sharedCoverErrorRetryAt.set(
                  folder.id,
                  Date.now() + FOLDER_COVER_ERROR_RETRY_MS
                );
                scheduleSharedCoverErrorRetry();
              }
              notifySharedCoverListeners();
            }
          }
        }
      })();
    }
  }, [activeScan, client, disabled, folders, revision, storeVersion]);

  // A folder's cover is fetched once and cached — including an EMPTY result. But
  // with the structure-first scan the folder tree is committed before its media
  // is indexed, so a cover fetched early returns [] and, cached permanently,
  // never picks up the images indexed moments later (the folder preview then
  // "never refreshes"). While a scan is active, periodically drop cached-empty
  // entries so they re-fetch and reveal covers as media lands. Once the scan is
  // idle an empty result is final, so this stops and genuinely-empty folders are
  // not re-polled.
  useEffect(() => {
    if (disabled || !activeScan) {
      return;
    }
    const timer = window.setInterval(() => {
      let next: Map<number, MediaRecord[]> | null = null;
      for (const [folderId, media] of sharedCoversSnapshot) {
        if (media.length === 0 || !hasUsableImageCover(media)) {
          if (!next) {
            next = new Map(sharedCoversSnapshot);
          }
          next.delete(folderId);
          sharedCoverMeta.delete(folderId);
        }
      }
      if (next) {
        sharedCoversSnapshot = next;
        notifySharedCoverListeners();
      }
    }, FOLDER_COVER_EMPTY_RETRY_MS);
    return () => window.clearInterval(timer);
  }, [activeScan, disabled]);

  return coversByFolderId;
}

function isAbortError(cause: unknown): boolean {
  return cause instanceof Error && cause.name === "AbortError";
}
