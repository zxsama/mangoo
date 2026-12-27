import {
  createContext, useContext, useEffect, useMemo, useRef, useState,
  type ReactNode
} from "react";
import type { MediaRecord } from "@mangoo/core-client";
import {
  createCoreClient, createVideoPlaybackLease, EMPTY_VIDEO_PLAYBACK_SNAPSHOT, icons,
  LiquidGlassButton, LiquidGlassSurface, MediaDrag, MediaLoadingRing, mediaPreviewKind,
  QuietButton, requestThumbnailBlob, requestThumbnailState, VideoPlaybackControls
} from "@mangoo/web/plugin-host";
import type { Card } from "./layout.ts";
import { acceptsMedia, mediaItem, type MediaItem, type LibraryMedia, type LocalMedia } from "./media.ts";
import { libraryTransfer, localItems } from "./mediaDrop.ts";
import type { InfiniteDesktopBridge } from "./bridge.ts";
import "./media.css";

interface WorkspaceMedia {
  libraryUuid: string | null;
  playback: typeof createVideoPlaybackLease;
  mediaSource?: InfiniteDesktopBridge["mediaSource"];
  positions: Map<string, number>;
}

const MediaContext = createContext<WorkspaceMedia | null>(null);

export function WorkspaceMediaProvider({ libraryUuid, playback = createVideoPlaybackLease, mediaSource, children }: {
  libraryUuid: string | null;
  playback?: typeof createVideoPlaybackLease;
  mediaSource?: InfiniteDesktopBridge["mediaSource"];
  children: ReactNode;
}) {
  // Positions are transient. Re-entering a virtualized region must not resume audio on its own.
  const value = useMemo(() => ({ libraryUuid, playback, mediaSource, positions: new Map<string, number>() }), [libraryUuid, playback, mediaSource]);
  const drag = useMemo(() => !libraryUuid ? null : {
    accepts: acceptsMedia,
    start(record: MediaRecord, transfer: DataTransfer) {
      transfer.clearData();
      transfer.effectAllowed = "copy";
      transfer.setData(libraryTransfer, JSON.stringify({ libraryUuid, ids: [record.id] }));
    }
  }, [libraryUuid]);
  return <MediaContext.Provider value={value}><MediaDrag.Provider value={drag}>{children}</MediaDrag.Provider></MediaContext.Provider>;
}

export function useMediaDrop(bridge: InfiniteDesktopBridge) {
  const libraryUuid = useContext(MediaContext)?.libraryUuid;
  return async (data: DataTransfer): Promise<MediaItem[]> => {
    const payload = data.getData(libraryTransfer);
    if (!payload) return localItems(Array.from(data.files), bridge);
    const value = JSON.parse(payload);
    if (!libraryUuid || value?.libraryUuid !== libraryUuid || !Array.isArray(value.ids) || value.ids.length > 256) return [];
    const ids = [...new Set<number>(value.ids.filter((id: number) => Number.isSafeInteger(id) && id > 0))];
    const client = createCoreClient();
    const items = await Promise.all(ids.map(async id => mediaItem(libraryUuid, await client.getMedia(id))));
    return items.filter((item): item is MediaItem => !!item);
  };
}

async function thumbnail(record: MediaRecord, signal: AbortSignal) {
  if (record.thumbnailState !== "ready") {
    let result = await requestThumbnailState(record, "visible", { signal });
    // A newly scanned root first returns 202. Poll only pending thumbnails, with a bounded delay.
    for (const delay of [160, 360, 800, 1600]) {
      if (result.state !== "queued" && result.state !== "pending") break;
      await new Promise(resolve => setTimeout(resolve, delay));
      signal.throwIfAborted();
      result = await requestThumbnailState(record, "visible", { signal });
    }
    if (result.state !== "ready") return null;
  }
  return requestThumbnailBlob(record.id, null, { signal, resourcePriority: "visible" });
}

export function MediaContent({ card }: { card: Card }) {
  const media = card.media;
  const context = useContext(MediaContext);
  const [attempt, setAttempt] = useState(0);
  return <div className="infd-media-content">
    {media && context && media.localId !== undefined
      ? <LocalFrame key={media.localId + ":" + attempt} media={media} title={card.name} owner={card.id}
        context={context} retry={() => setAttempt(a => a + 1)} />
      : media && context && media.localId === undefined && context.libraryUuid === media.libraryUuid
      ? <MediaFrame key={`${media.libraryUuid}:${media.id}:${attempt}`} media={media} title={card.name}
        owner={card.id} context={context} retry={() => setAttempt(a => a + 1)} />
      : <span className="infd-media-message">{card.name}<small>请切回原媒体库</small></span>}
  </div>;
}

function LocalFrame({ media, title, owner, context, retry }: {
  media: LocalMedia; title: string; owner: string; context: WorkspaceMedia; retry(): void;
}) {
  const [src, setSrc] = useState("");
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let canceled = false;
    if (!context.mediaSource) { setFailed(true); return; }
    void context.mediaSource(media.localId).then(url => {
      if (!canceled) setSrc(url);
    }).catch(() => { if (!canceled) setFailed(true); });
    return () => { canceled = true; };
  }, [media.localId, context]);
  if (failed) return <span className="infd-media-message" role="alert">
    {title}<small>文件不可用或格式不支持</small><QuietButton data-media-control="" onClick={retry}>重试</QuietButton>
  </span>;
  if (!src) return <MediaLoadingRing size={26} />;
  if (media.kind === "image") return <img src={src} alt={title} decoding="async" draggable={false} onError={() => setFailed(true)} />;
  if (playing) return <MediaPlayer context={context} id={src} owner={owner} title={title} poster="" fail={() => setFailed(true)} />;
  return <>
    <video src={src} muted playsInline preload="metadata" aria-label={title} draggable={false} onError={() => setFailed(true)} />
    <LiquidGlassButton className="infd-media-play" aria-label="播放视频" title="播放视频"
      data-media-control="" onClick={() => setPlaying(true)}><icons.Play size={20} /></LiquidGlassButton>
  </>;
}

function MediaFrame({ media, title, owner, context, retry }: {
  media: LibraryMedia;
  title: string;
  owner: string;
  context: WorkspaceMedia;
  retry(): void;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [playing, setPlaying] = useState(false);
  const { id, kind } = media;
  useEffect(() => {
    let url = "";
    const ctrl = new AbortController();
    const { signal } = ctrl;
    async function load() {
      const client = createCoreClient();
      const record = await client.getMedia(id, { signal });
      if (record.kind !== kind) throw new Error("Media type changed");
      const blob = kind === "image" && mediaPreviewKind(record) === "original-image"
        ? (await client.getPreviewResource(id, { viewportLongPx: Math.max(innerWidth, innerHeight), signal })).blob
        : await thumbnail(record, signal).catch(() => null);
      if (signal.aborted) return;
      if (!blob && kind === "image") throw new Error("Preview unavailable");
      setSrc(blob ? (url = URL.createObjectURL(blob)) : "");
    }
    void load().catch(() => { if (!signal.aborted) setError(true); });
    return () => { ctrl.abort(); if (url) URL.revokeObjectURL(url); };
  }, [id, kind]);

  if (error) return <span className="infd-media-message" role="alert">
    {title}<small>无法打开{kind === "video" ? "视频" : "图片"}</small>
    <QuietButton data-media-control="" onClick={retry}>重试</QuietButton>
  </span>;
  if (src === null) return <MediaLoadingRing size={26} />;
  if (playing) return <MediaPlayer context={context} id={id} owner={owner} title={title} poster={src} fail={() => setError(true)} />;
  return <>
    {src && <img src={src} alt={title} draggable={false} decoding="async" onError={() => kind === "video" ? setSrc("") : setError(true)} />}
    {kind === "video" && <LiquidGlassButton className="infd-media-play" aria-label="播放视频" title="播放视频"
      data-media-control="" onClick={() => setPlaying(true)}><icons.Play size={20} /></LiquidGlassButton>}
  </>;
}

function MediaPlayer({ context, id, owner, title, poster, fail }: {
  context: WorkspaceMedia;
  id: number | string;
  owner: string;
  title: string;
  poster: string;
  fail(): void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState(EMPTY_VIDEO_PLAYBACK_SNAPSHOT);
  const [firstFrameReady, setFirstFrameReady] = useState(false);
  const resume = useRef(true);
  const position = useRef(context.positions.get(owner) ?? 0);
  const onFailure = useRef(fail);
  onFailure.current = fail;
  useEffect(() => {
    setFirstFrameReady(false);
    const ctrl = new AbortController();
    const player = video.current!;
    const failed = () => { if (!ctrl.signal.aborted) onFailure.current(); };
    if (typeof id === "string") player.src = id;
    else void context.playback(id, ctrl.signal, failed, src => {
      if (ctrl.signal.aborted) return;
      resume.current = !player.paused;
      position.current = player.currentTime;
      player.src = src;
    }).then(lease => {
      if (!ctrl.signal.aborted) player.src = lease.session.src;
    }).catch(failed);
    return () => {
      context.positions.set(owner, player.ended ? 0 : player.currentTime);
      ctrl.abort();
      player.pause();
      player.removeAttribute("src");
      player.load();
    };
  }, [id, owner, context]);

  function sync() {
    const p = video.current;
    if (p) setState({ autoplayBlocked: false, playing: !p.paused, currentTime: p.currentTime,
      duration: p.duration, muted: p.muted, volume: p.volume, loop: p.loop });
  }
  function play() {
    void video.current?.play().catch(error => {
      if (error.name !== "AbortError" && error.name !== "NotAllowedError") fail();
    });
  }
  return <>
    <video ref={video} loop={state.loop} poster={poster || undefined} aria-label={title} playsInline onError={fail} draggable={false}
      onPlay={sync} onPause={sync} onTimeUpdate={sync} onVolumeChange={sync} onDurationChange={sync}
      onLoadedData={() => setFirstFrameReady(true)}
      onCanPlay={() => setFirstFrameReady(true)}
      onLoadedMetadata={() => {
        const p = video.current!;
        if (position.current > 0 && position.current < p.duration) p.currentTime = position.current;
        if (resume.current) play();
      }} />
    {poster && <img src={poster} alt="" aria-hidden="true" draggable={false} decoding="async"
      className="infd-media-poster" data-ready={firstFrameReady ? "true" : "false"} />}
    <LiquidGlassSurface tone="elevated" data-media-control="" data-playing={state.playing} className="infd-media-controls"
      onPointerDown={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
      <VideoPlaybackControls state={state} disabled={!video.current?.currentSrc}
        onTogglePlayback={() => video.current?.paused ? play() : video.current?.pause()}
        onSeek={time => { if (video.current) video.current.currentTime = time; }}
        onToggleLoop={() => {
          const p = video.current;
          if (!p) return;
          p.loop = !p.loop;
          sync();
        }}
        onToggleMuted={() => { if (video.current) video.current.muted = !video.current.muted; }}
        onVolumeChange={volume => { if (video.current) { video.current.volume = volume; video.current.muted = false; } }} />
    </LiquidGlassSurface>
  </>;
}
