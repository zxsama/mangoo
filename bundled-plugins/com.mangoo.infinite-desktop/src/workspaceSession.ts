import { pickerTheme } from "./pickerTheme.ts";
import type { CanvasWheel, DesktopEvent, InfiniteDesktopBridge } from "./web/bridge.ts";
import { DesktopStore } from "./web/store.ts";

export interface WorkspaceTransport {
  open(): Promise<string>;
  admitMedia?(session: string, files: File[]): Promise<(import("./web/media.ts").LocalMedia | null)[]>;
  call<T>(session: string, operation: string, argument?: unknown, rect?: unknown): Promise<T>;
  subscribe(listener: (event: (DesktopEvent | { kind: "zoomWheel"; wheel: CanvasWheel }) & { session: string }) => void): () => void;
}

/** One owner for the native lease and the working copy, independent of React cleanup order. */
export function createWorkspaceSession(transport: WorkspaceTransport, id: string, onExit: () => void) {
  let revoked = false, leaving = false, closed = false;
  let closing: Promise<void> | undefined;
  const listeners = new Set<(event: DesktopEvent) => void>();
  const wheelListeners = new Set<(wheel: CanvasWheel) => void>();
  const unsubscribe = transport.subscribe(event => {
    if (event.session !== id || revoked || closed) return;
    if (event.kind === "zoomWheel") {
      if (!leaving) for (const listener of wheelListeners) listener(event.wheel);
      return;
    }
    if (event.kind === "revoked") revoked = true;
    if (leaving) return;
    for (const listener of listeners) listener(event);
    if (revoked) onExit();
  });

  function call<T>(op: string, arg?: unknown, rect?: unknown): Promise<T> {
    if (revoked || closed || (leaving && op !== "saveLayout" && op !== "readLayout")) {
      return Promise.reject(new Error("桌面会话已结束"));
    }
    return transport.call<T>(id, op, arg, rect);
  }
  const bridge: InfiniteDesktopBridge = {
    admitMedia: transport.admitMedia ? files => revoked || leaving || closed ? Promise.resolve([]) : transport.admitMedia!(id, files) : undefined,
    mediaSource: target => call("mediaSource", target),
    readLayout: () => call("readLayout"),
    saveLayout: data => call("saveLayout", data),
    pickWindows: layoutKeys => call("pickWindows", { theme: pickerTheme(), layoutKeys: layoutKeys ?? [] }),
    reconnectWindows: keys => call("reconnectWindows", keys),
    watchDrops: async enabled => call<void>("watchDrops", enabled ? pickerTheme() : null),
    autoCollect: enabled => call<void>("autoCollect", enabled),
    onZoomWheel: listener => {
      const canvas = document.querySelector<HTMLElement>(".infd-canvas");
      if (!canvas) return () => {};
      wheelListeners.add(listener);
      const update = () => {
        const { x, y, width, height } = canvas.getBoundingClientRect();
        void call("watchZoom", width && height ? { x, y, width, height } : null).catch(() => {});
      };
      const resize = new ResizeObserver(update);
      resize.observe(canvas);
      window.addEventListener("resize", update);
      update();
      return () => {
        resize.disconnect();
        window.removeEventListener("resize", update);
        wheelListeners.delete(listener);
        if (!wheelListeners.size) void call("watchZoom", null).catch(() => {});
      };
    },
    setFullscreen: value => call("setFullscreen", value),
    receiveWindow: () => call("receiveWindow", pickerTheme()),
    enterWindow: (object, rect) => call("enterWindow", object, rect),
    enterPair: items => call("enterPair", items),
    syncWindows: (items, thumbnails, pan) => call("syncWindows", thumbnails?.length || pan
      ? { items, thumbnails: thumbnails ?? [], ...(pan && { pan }) } : items),
    focusWindow: object => call("focusWindow", object),
    returnToCanvas: () => call("returnToCanvas"),
    releaseWindow: object => call("releaseWindow", object),
    closeWindow: object => call("closeWindow", object),
    windowTarget: object => call("windowTarget", object),
    collectedTargets: objects => call("collectedTargets", objects),
    duplicateWindow: object => call("duplicateWindow", object),
    previewWindow: (object, size) => call("previewWindow", object, size),
    pickTarget: kind => call("pickTarget", { kind, theme: pickerTheme() }),
    targetIcon: target => call("targetIcon", target),
    launchTarget: (target, groupWindow) => call(groupWindow ? "launchGroupWindow" : "launchTarget", target),
    onChange: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
  const store = new DesktopStore(bridge);

  async function finish(reason?: "library") {
    leaving = true;
    wheelListeners.clear();
    listeners.clear();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // A failed or stalled write must not keep applications on the canvas indefinitely.
      if (!revoked) await Promise.race([
        store.flush(),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); })
      ]);
    } finally {
      clearTimeout(timer);
      closed = true;
      unsubscribe();
      if (!revoked) await transport.call(id, "close", reason);
    }
  }
  return { store, close: (reason?: "library") => closing ??= finish(reason) };
}
