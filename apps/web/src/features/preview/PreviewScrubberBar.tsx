import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { LibraryState } from "../../core/useLibraryData";
import { Pin } from "../../design/icons";
import { LiquidGlassButton, LiquidGlassSurface } from "../../design/liquid-glass";
import { MediaPreview } from "./MediaPreview";
import { scrubberFractionForIndex, scrubberIndexForPointerX, shouldShowScrubber } from "./previewScrubber";

export type ScrubberSource = Pick<LibraryState, "mediaSlots" | "thumbnailStatesByMediaId" | "requestMediaWindow">;

interface PreviewScrubberBarProps {
  current: number;
  total: number;
  pinned: boolean;
  pointerNearBottom: boolean;
  previewOpen: boolean;
  source: ScrubberSource;
  onScrubTo: (index: number) => void;
  onTogglePinned: () => void;
}

export function PreviewScrubberBar({
  current, total, pinned, pointerNearBottom, previewOpen, source, onScrubTo, onTogglePinned
}: PreviewScrubberBarProps) {
  const track = useRef<HTMLDivElement>(null);
  const pointer = useRef<number | null>(null);
  const frame = useRef(0);
  const lastIndex = useRef<number | null>(null);
  const commit = useRef(onScrubTo);
  commit.current = onScrubTo;
  const [dragging, setDragging] = useState(false);
  const [probe, setProbe] = useState<{ index: number; x: number } | null>(null);
  const [focused, setFocused] = useState(false);
  const visible = shouldShowScrubber({ previewOpen, pinned, pointerNearBottom: pointerNearBottom || focused, dragging });
  const index = Math.min(total - 1, Math.max(0, current - 1));
  const shown = dragging && probe ? probe.index : index;
  const target = probe?.index;
  const entry = target == null ? undefined : source.mediaSlots.get(target);

  useEffect(() => () => window.cancelAnimationFrame(frame.current), []);
  useEffect(() => {
    if (target == null || entry || dragging || !visible) return;
    const timer = window.setTimeout(() => source.requestMediaWindow(target, target + 1), 100);
    return () => window.clearTimeout(timer);
  }, [target, entry, dragging, visible, source.requestMediaWindow]);

  // The handle follows the pointer every frame. A pause or release requests the full preview.
  useEffect(() => {
    if (!dragging || target == null || lastIndex.current === target) return;
    const timer = window.setTimeout(() => select(target), 55);
    return () => window.clearTimeout(timer);
  }, [dragging, target]);

  function select(next: number) {
    if (next === lastIndex.current) return;
    lastIndex.current = next;
    commit.current(next);
  }

  function at(clientX: number) {
    const node = track.current!;
    const box = node.getBoundingClientRect();
    const index = scrubberIndexForPointerX(clientX, box, total);
    const x = node.offsetLeft + Math.max(0, Math.min(1, (clientX - box.left) / Math.max(box.width, 1))) * node.offsetWidth;
    return { index, x };
  }

  function finish(event: PointerEvent<HTMLDivElement>) {
    if (pointer.current !== event.pointerId) return;
    window.cancelAnimationFrame(frame.current);
    pointer.current = null;
    setDragging(false);
    setProbe(null);
    if (event.type === "pointerup") select(at(event.clientX).index);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    const page = Math.max(1, Math.round(total / 10));
    const positions: Record<string, number> = {
      Home: 0, End: total - 1, ArrowLeft: index - 1, ArrowRight: index + 1,
      ArrowUp: index + 1, ArrowDown: index - 1, PageUp: index - page, PageDown: index + page
    };
    if (!Object.hasOwn(positions, event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    setProbe(null);
    onScrubTo(Math.max(0, Math.min(total - 1, positions[event.key])));
  }

  if (!previewOpen || total < 2) return null;
  const percent = (value: number) => `${scrubberFractionForIndex(value, total) * 100}%`;
  const pinLabel = pinned ? "取消固定浏览条" : "固定浏览条";
  return (
    <div className="preview-scrubber" data-no-drag="true" data-preview-scrubber-visible={visible}
      onFocus={() => setFocused(true)}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}>
      <LiquidGlassSurface className="preview-scrubber-shell" tone="control">
        <div ref={track} className="preview-scrubber-track" role="slider" tabIndex={0}
          aria-label="快速浏览文件" aria-valuemax={total} aria-valuemin={1} aria-valuenow={shown + 1}
          aria-valuetext={`${shown + 1} / ${total}`} data-dragging={dragging}
          data-pointer-glow="off" onKeyDown={keyDown}
          onPointerDown={event => {
            if (event.button !== 0 || pointer.current !== null) return;
            event.preventDefault();
            window.cancelAnimationFrame(frame.current);
            event.currentTarget.setPointerCapture(event.pointerId);
            pointer.current = event.pointerId;
            lastIndex.current = index;
            setDragging(true);
            setProbe(at(event.clientX));
          }}
          onPointerMove={event => {
            if (pointer.current !== null && pointer.current !== event.pointerId) return;
            window.cancelAnimationFrame(frame.current);
            const x = event.clientX;
            frame.current = window.requestAnimationFrame(() => {
              if (track.current) setProbe(at(x));
            });
          }}
          onPointerLeave={() => {
            if (pointer.current !== null) return;
            window.cancelAnimationFrame(frame.current);
            setProbe(null);
          }}
          onLostPointerCapture={finish} onPointerCancel={finish} onPointerUp={finish}>
          <span aria-hidden="true" className="preview-scrubber-line">
            <span style={{ width: percent(shown) }} />
          </span>
          <span aria-hidden="true" className="preview-scrubber-thumb" style={{ left: percent(shown) }} />
          {!dragging && probe && <span aria-hidden="true" className="preview-scrubber-marker" style={{ left: percent(probe.index) }} />}
        </div>
        <span aria-hidden="true" className="preview-scrubber-count">{shown + 1} / {total}</span>
        <LiquidGlassButton active={pinned} aria-label={pinLabel} aria-pressed={pinned}
          className="preview-scrubber-pin" onClick={onTogglePinned} title={pinLabel}>
          <Pin aria-hidden="true" size={14} weight={pinned ? "fill" : "regular"} />
        </LiquidGlassButton>
      </LiquidGlassSurface>
      {visible && probe && <div className="preview-scrubber-bubble" aria-hidden="true"
        style={{ left: `clamp(0px, ${probe.x - 76}px, max(0px, 100% - 152px))` }}>
        <LiquidGlassSurface className="preview-scrubber-tooltip" tone="control">
          {entry && <div className="preview-scrubber-image">
            <MediaPreview media={entry} source="thumbnail" thumbnail={source.thumbnailStatesByMediaId[entry.id]} />
          </div>}
          <strong>{probe.index + 1} / {total}</strong>
          {entry && <span>{entry.name}</span>}
        </LiquidGlassSurface>
      </div>}
    </div>
  );
}
