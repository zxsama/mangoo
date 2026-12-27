import { memo, useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import {
  commitScrubberPreviewFrame,
  createInitialScrubberPreviewStageState,
  stepScrubberVisualFraction,
  type ScrubberPreviewFrameBase
} from "@mangoo/web/plugin-host";

import type { ImageEntry } from "../shared/navigation.ts";
import { readyThumbnailUrl, thumbnailUrl } from "./imageSource.ts";

/** Same size as the filmstrip's thumbnails: they share one cache. */
const PREVIEW_PX = 160;

interface HoverPreviewFrame extends ScrubberPreviewFrameBase {
  url: string | null;
  extLabel: string;
}

/** Dual-slot hover preview stage: outgoing thumbnail stays opaque while the incoming one fades in. */
const DualSlotPreview = memo(function DualSlotPreview({ entry }: { entry: ImageEntry }) {
  const ready = readyThumbnailUrl(entry, PREVIEW_PX);
  const [stage, setStage] = useState(() =>
    createInitialScrubberPreviewStageState<HoverPreviewFrame>()
  );

  useEffect(() => {
    const extLabel = entry.ext.replace(".", "").toUpperCase();
    if (ready) {
      setStage((current) =>
        commitScrubberPreviewFrame(current, {
          key: entry.path,
          url: ready,
          extLabel,
          width: PREVIEW_PX,
          height: PREVIEW_PX
        })
      );
      return;
    }
    let cancelled = false;
    thumbnailUrl(entry, PREVIEW_PX, true).then(
      (value) => {
        if (cancelled) return;
        setStage((current) =>
          commitScrubberPreviewFrame(current, {
            key: entry.path,
            url: value,
            extLabel,
            width: PREVIEW_PX,
            height: PREVIEW_PX
          })
        );
      },
      () => undefined
    );
    return () => {
      cancelled = true;
    };
  }, [entry, ready]);

  const hasAnySlot = Boolean(stage.slots[0] || stage.slots[1]);
  if (!hasAnySlot) {
    return (
      <span className="iv-scrub-preview-placeholder">
        {entry.ext.replace(".", "").toUpperCase()}
      </span>
    );
  }

  return (
    <div className="iv-scrub-preview-stage" data-animated={stage.animated ? "true" : "false"}>
      {([0, 1] as const).map((slotIdx) => {
        const frame = stage.slots[slotIdx];
        if (!frame) return null;
        const active = slotIdx === stage.activeSlot;
        return (
          <div className="iv-scrub-preview-slot" data-active={active ? "true" : "false"} key={slotIdx}>
            {frame.url ? (
              <img alt="" className="iv-scrub-preview-image" draggable={false} src={frame.url} />
            ) : (
              <span className="iv-scrub-preview-placeholder">{frame.extLabel}</span>
            )}
          </div>
        );
      })}
    </div>
  );
});

export function ScrubBar({
  entries,
  index,
  onSelect,
  onScrubbingChange
}: {
  entries: readonly ImageEntry[];
  index: number;
  onSelect(index: number): void;
  onScrubbingChange?(scrubbing: boolean): void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const fillRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const [probe, setProbe] = useState<{ index: number; x: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const frame = useRef(0);
  const pending = useRef<number | null>(null);
  const commitTimer = useRef<number | null>(null);
  const count = entries.length;

  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const observer = new ResizeObserver(() => setWidth(track.clientWidth));
    observer.observe(track);
    setWidth(track.clientWidth);
    return () => observer.disconnect();
  }, []);

  const indexAt = useCallback((x: number) => {
    if (count <= 1 || width <= 0) return 0;
    const ratio = Math.min(1, Math.max(0, x / width));
    if (count <= width) return Math.round(ratio * (count - 1));
    const columns = Math.max(1, Math.floor(width));
    const column = Math.min(columns - 1, Math.floor(ratio * columns));
    if (column === columns - 1) return count - 1;
    return Math.floor((column * count) / columns);
  }, [count, width]);

  const fractionOf = useCallback((at: number) => {
    if (count <= 1) return 0;
    if (count <= width || width <= 0) return at / (count - 1);
    if (at >= count - 1) return 1;
    const columns = Math.max(1, Math.floor(width));
    return (Math.floor((at * columns) / count) + 0.5) / columns;
  }, [count, width]);

  const probeAt = useCallback((clientX: number) => {
    const track = trackRef.current;
    if (!track) return null;
    const box = track.getBoundingClientRect();
    const x = Math.min(box.width, Math.max(0, clientX - box.left));
    return { index: indexAt(x), x };
  }, [indexAt]);

  const schedule = useCallback((clientX: number) => {
    pending.current = clientX;
    if (frame.current) return;
    frame.current = window.requestAnimationFrame(() => {
      frame.current = 0;
      if (pending.current === null) return;
      const next = probeAt(pending.current);
      if (next) setProbe((current) => (current && current.index === next.index && Math.abs(current.x - next.x) < 1 ? current : next));
    });
  }, [probeAt]);

  useEffect(() => {
    onScrubbingChange?.(dragging);
  }, [dragging, onScrubbingChange]);

  useEffect(() => () => {
    if (frame.current) window.cancelAnimationFrame(frame.current);
    if (commitTimer.current) window.clearTimeout(commitTimer.current);
    onScrubbingChange?.(false);
  }, [onScrubbingChange]);

  useEffect(() => {
    if (!dragging || !probe) return;
    if (commitTimer.current) window.clearTimeout(commitTimer.current);
    commitTimer.current = window.setTimeout(() => {
      commitTimer.current = null;
      if (probe.index !== index) onSelect(probe.index);
    }, 40);
    return () => {
      if (commitTimer.current) window.clearTimeout(commitTimer.current);
      commitTimer.current = null;
    };
  }, [dragging, probe, index, onSelect]);

  // Exponentially damped thumb and fill glide matching the main preview scrubber.
  const thumbIndex = dragging && probe ? probe.index : index;
  const targetFraction = fractionOf(thumbIndex);
  const visualFractionRef = useRef(targetFraction);
  const targetFractionRef = useRef(targetFraction);
  targetFractionRef.current = targetFraction;
  const draggingRef = useRef(dragging);
  draggingRef.current = dragging;
  const widthRef = useRef(width);
  widthRef.current = width;
  const dampRafRef = useRef(0);
  const dampLastTimeRef = useRef(0);

  const applyThumbDom = useCallback((fraction: number) => {
    const px = fraction * widthRef.current;
    if (fillRef.current) fillRef.current.style.width = `${px}px`;
    if (thumbRef.current) thumbRef.current.style.transform = `translateX(${px}px)`;
  }, []);

  useEffect(() => {
    const reduced = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    if (reduced || width <= 0) {
      visualFractionRef.current = targetFraction;
      applyThumbDom(targetFraction);
      return;
    }
    if (dampRafRef.current) return;
    dampLastTimeRef.current = performance.now();
    const tick = (now: number) => {
      const elapsedMs = Math.max(1, Math.min(64, now - dampLastTimeRef.current));
      dampLastTimeRef.current = now;
      const stepped = stepScrubberVisualFraction({
        current: visualFractionRef.current,
        target: targetFractionRef.current,
        elapsedMs,
        dragging: draggingRef.current,
        reducedMotion: false
      });
      visualFractionRef.current = stepped.value;
      applyThumbDom(stepped.value);
      if (stepped.settled) {
        dampRafRef.current = 0;
      } else {
        dampRafRef.current = window.requestAnimationFrame(tick);
      }
    };
    dampRafRef.current = window.requestAnimationFrame(tick);
  }, [applyThumbDom, targetFraction, width]);

  useEffect(() => () => {
    if (dampRafRef.current) window.cancelAnimationFrame(dampRafRef.current);
  }, []);

  // Re-sync thumb position immediately when track resizes.
  useEffect(() => {
    applyThumbDom(visualFractionRef.current);
  }, [applyThumbDom, width]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
    const next = probeAt(event.clientX);
    if (next) setProbe(next);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => schedule(event.clientX);
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (commitTimer.current) window.clearTimeout(commitTimer.current);
    const next = probeAt(event.clientX);
    if (next && next.index !== index) onSelect(next.index);
  };
  const onWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (count < 2) return;
    const dominant = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
    if (Math.abs(dominant) < 2) return;
    event.preventDefault();
    const nextIndex = Math.min(count - 1, Math.max(0, index + (dominant > 0 ? 1 : -1)));
    if (nextIndex !== index) onSelect(nextIndex);
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = Math.max(1, Math.round(count / 10));
    const target = event.key === "Home" ? 0
      : event.key === "End" ? count - 1
      : event.key === "ArrowLeft" ? index - 1
      : event.key === "ArrowRight" ? index + 1
      : event.key === "PageUp" ? index - step
      : event.key === "PageDown" ? index + step
      : null;
    if (target === null) return;
    event.preventDefault();
    event.stopPropagation();
    onSelect(Math.min(count - 1, Math.max(0, target)));
  };

  if (count < 2) return null;
  const shown = probe ?? null;
  const bubbleEntry = shown ? entries[shown.index] : null;
  const trackBox = shown ? trackRef.current?.getBoundingClientRect() ?? null : null;
  const bubbleLeft = trackBox && shown ? Math.min(Math.max(trackBox.left + shown.x, 78), window.innerWidth - 78) : 0;
  const bubbleBottom = trackBox ? window.innerHeight - trackBox.top + 14 : 0;
  const host = trackRef.current?.closest(".iv-window") ?? null;

  return (
    <div
      aria-label="快速浏览文件夹"
      aria-valuemax={count}
      aria-valuemin={1}
      aria-valuenow={index + 1}
      aria-valuetext={`第 ${index + 1} 张，共 ${count} 张`}
      className="iv-scrub"
      data-dragging={dragging ? "true" : "false"}
      data-pointer-glow="off"
      onKeyDown={onKeyDown}
      onLostPointerCapture={() => setDragging(false)}
      onPointerCancel={() => setDragging(false)}
      onPointerDown={onPointerDown}
      onPointerLeave={() => {
        if (!dragging) setProbe(null);
      }}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onWheel={onWheel}
      role="slider"
      tabIndex={0}
    >
      <div className="iv-scrub-track" ref={trackRef}>
        <div className="iv-scrub-fill" ref={fillRef} style={{ width: `${visualFractionRef.current * width}px` }} />
        <div className="iv-scrub-thumb" ref={thumbRef} style={{ transform: `translateX(${visualFractionRef.current * width}px)` }} />
        {shown && !dragging ? <div aria-hidden="true" className="iv-scrub-hover" style={{ transform: `translateX(${shown.x}px)` }} /> : null}
      </div>
      {bubbleEntry && host ? createPortal(
        <div aria-hidden="true" className="iv-scrub-bubble" style={{ left: bubbleLeft, bottom: bubbleBottom }}>
          <div className="iv-scrub-preview">
            <DualSlotPreview entry={bubbleEntry} />
          </div>
          <div className="iv-scrub-caption">
            <span className="iv-scrub-count">{(shown?.index ?? 0) + 1} / {count}</span>
            <span className="iv-scrub-name" title={bubbleEntry.name}>{bubbleEntry.name}</span>
          </div>
        </div>,
        host
      ) : null}
    </div>
  );
}
