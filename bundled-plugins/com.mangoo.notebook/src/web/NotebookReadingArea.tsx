import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties,
  type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { updateNotebookPreferences, useNotebookPreferences } from "./notebookPreferences";
import { defaultReadingWidth, dragReadingWidth, fitReadingWidth, minimumReadingWidth,
  readingStops, type ReadingEdge } from "./readingWidth";
import "./notebookReadingArea.css";

interface ReadingDrag {
  handle: HTMLElement;
  pointerId: number;
  edge: ReadingEdge;
  startX: number;
  startWidth: number;
  snap: number | null;
}

export function NotebookReadingArea({ active, busy, children }: { active: boolean; busy: boolean; children: ReactNode }) {
  const pane = useRef<HTMLElement>(null);
  const drag = useRef<ReadingDrag | null>(null);
  const [available, setAvailable] = useState(0);
  const [draft, setDraft] = useState<number | null>(null);
  const { readingWidth } = useNotebookPreferences();
  const width = available ? fitReadingWidth(draft ?? readingWidth, available) : readingWidth;
  const recommendation = readingStops(available).find(stop => stop.width === width)?.label;
  const valueText = recommendation ? `${width} 像素 · ${recommendation}` : `${width} 像素`;

  const endDrag = useCallback(() => {
    const gesture = drag.current;
    if (!gesture) return;
    drag.current = null;
    if (gesture.handle.hasPointerCapture(gesture.pointerId)) gesture.handle.releasePointerCapture(gesture.pointerId);
    setDraft(null);
  }, []);

  useLayoutEffect(() => {
    const node = pane.current;
    if (!node) return;
    let measured = -1;
    const measure = () => {
      const next = node.clientWidth;
      if (next === measured) return;
      measured = next;
      endDrag();
      setAvailable(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    window.addEventListener("blur", endDrag);
    return () => {
      observer.disconnect();
      window.removeEventListener("blur", endDrag);
      endDrag();
    };
  }, [endDrag]);

  useLayoutEffect(() => {
    if (!active || busy) endDrag();
  }, [active, busy, endDrag]);

  function begin(edge: ReadingEdge, event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { handle: event.currentTarget, pointerId: event.pointerId, edge,
      startX: event.clientX, startWidth: width, snap: null };
    setDraft(width);
  }

  function move(event: PointerEvent<HTMLDivElement>, finish: boolean) {
    const gesture = drag.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const delta = event.clientX - gesture.startX;
    const result = delta === 0 ? { width: gesture.startWidth, snap: null } :
      dragReadingWidth(gesture.startWidth, delta, gesture.edge, available, gesture.snap, event.altKey);
    if (finish) {
      // A click at a viewport-clamped edge must preserve the preferred larger width.
      if (result.width !== gesture.startWidth) updateNotebookPreferences({ readingWidth: result.width });
      endDrag();
    } else {
      gesture.snap = result.snap;
      setDraft(result.width);
    }
  }

  function keyDown(edge: ReadingEdge, event: KeyboardEvent<HTMLDivElement>) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (drag.current) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        endDrag();
      }
      return;
    }
    const step = (event.shiftKey ? 32 : 8) * (edge === "right" ? 1 : -1);
    let next: number;
    switch (event.key) {
      case "ArrowLeft": next = fitReadingWidth(width - step, available); break;
      case "ArrowRight": next = fitReadingWidth(width + step, available); break;
      case "Home": next = minimumReadingWidth; break;
      case "End": next = available; break;
      case "Enter": next = defaultReadingWidth; break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (next !== width || event.key === "Enter") updateNotebookPreferences({ readingWidth: next });
  }

  return <main ref={pane} className="notebook-document" aria-busy={busy}
    data-reading-width={width} data-reading-dragging={draft !== null || undefined}
    style={{ "--nb-page-width": `${width}px` } as CSSProperties}>
    {children}
    {active && !busy && available > minimumReadingWidth && (["left", "right"] as const).map(edge =>
      <div key={edge} className="nb-reading-edge" data-reading-edge={edge}
        role="separator" aria-label={edge === "left" ? "阅读区域左边界" : "阅读区域右边界"}
        aria-orientation="vertical" aria-controls="nb-active-document"
        aria-valuemin={minimumReadingWidth} aria-valuemax={available} aria-valuenow={width} aria-valuetext={valueText}
        title="拖动调整阅读宽度，按住 Alt 自由微调。方向键调整，双击或 Enter 恢复标准宽度。"
        tabIndex={0} data-no-drag="true" data-pointer-glow="off"
        onPointerDown={event => begin(edge, event)} onPointerMove={event => move(event, false)}
        onPointerUp={event => move(event, true)} onPointerCancel={event => {
          if (drag.current?.pointerId === event.pointerId) endDrag();
        }} onLostPointerCapture={event => {
          if (drag.current?.pointerId === event.pointerId) endDrag();
        }}
        onDoubleClick={() => updateNotebookPreferences({ readingWidth: defaultReadingWidth })}
        onKeyDown={event => keyDown(edge, event)}>
        <span className="nb-reading-grip" aria-hidden="true" />
        <span className="nb-reading-value" aria-hidden="true">{valueText}</span>
      </div>
    )}
  </main>;
}
