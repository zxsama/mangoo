import { useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { classifyVideoPointerGesture, pointerDistance } from "./previewPointerGesture";

type StagePointer = PointerEvent<HTMLDivElement>;

export function skipReadingStageGesture(target: EventTarget | null) {
  return target instanceof Element &&
    !!target.closest("video,audio,button,a,input,select,textarea,[contenteditable],[data-skip-preview-pan]");
}

export function useReadingStageDrag({
  onStart,
  onMove,
  onCommit,
  onTap
}: {
  onStart: (event: StagePointer) => void;
  onMove: (dx: number, dy: number) => void;
  onCommit?: () => void;
  onTap?: (event: StagePointer) => void;
}) {
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    capture: HTMLElement;
    video: boolean;
    lastX: number;
    lastY: number;
    moved: boolean;
  } | null>(null);
  const suppressClick = useRef(false);

  function onPointerDown(event: StagePointer) {
    if (event.button !== 0 || !event.isPrimary) return;
    suppressClick.current = false;
    if (skipReadingStageGesture(event.target)) return;
    event.preventDefault();
    onStart(event);
    // Keep a video tap on the original canvas, even when its page is near a turn zone.
    const video = event.target instanceof HTMLCanvasElement && event.target.classList.contains("stage-video-canvas")
      ? event.target
      : null;
    const capture = video ?? event.currentTarget;
    capture.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      capture,
      video: video !== null,
      lastX: event.clientX,
      lastY: event.clientY,
      moved: false
    };
  }

  function onPointerMove(event: StagePointer) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.lastX;
    const dy = event.clientY - drag.lastY;
    if (!drag.moved) {
      const distancePx = pointerDistance(drag.lastX, drag.lastY, event.clientX, event.clientY);
      if (drag.video ? classifyVideoPointerGesture({ distancePx }) === "tap" : distancePx < 4) return;
      drag.moved = true;
      setDragging(true);
      if (drag.video) onMove(dx, dy);
    } else if (dx || dy) {
      onMove(dx, dy);
    }
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
  }

  function finish(event: StagePointer) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const released = event.type === "pointerup";
    if (released && drag.video) onPointerMove(event);
    dragRef.current = null;
    setDragging(false);
    suppressClick.current = drag.video && (drag.moved || !released);
    if (drag.capture.hasPointerCapture(event.pointerId)) drag.capture.releasePointerCapture(event.pointerId);
    if (drag.moved) onCommit?.();
    else if (released && !drag.video) onTap?.(event);
  }

  function suppressDragClick(event: MouseEvent<HTMLDivElement>) {
    if (suppressClick.current && event.target instanceof Element && event.target.closest(".stage-video-canvas")) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  return {
    dragging,
    pointerHandlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: finish,
      onPointerCancel: finish,
      onLostPointerCapture: finish,
      onClickCapture: suppressDragClick,
      onDoubleClickCapture: suppressDragClick
    }
  };
}
