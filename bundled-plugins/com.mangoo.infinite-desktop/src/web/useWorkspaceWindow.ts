import { useEffect, useRef, useState } from "react";
import type { DesktopStore } from "./store.ts";
import { describeNativeFailure } from "./presentation.ts";

/** The desktop session owns restoration of the shell, including abnormal page exits. */
export function useWorkspaceWindow(store: DesktopStore, blocked: boolean, report: (message: string) => void) {
  const { bridge, ready } = store;
  const autoCollect = store.document.autoCollect !== false;
  useEffect(() => {
    if (!ready || !bridge.autoCollect) return;
    let active = true;
    void bridge.autoCollect(autoCollect).catch(error => {
      if (!active) return;
      if (autoCollect) store.preference("autoCollect", false);
      report(describeNativeFailure(error));
    });
    return () => { active = false; };
  }, [autoCollect, bridge, ready, report, store]);
  const [fullscreen, setFullscreen] = useState(false);
  const generation = useRef(0);
  async function apply(value: boolean) {
    if (!ready || !bridge.setFullscreen) return;
    const request = ++generation.current;
    try {
      const actual = await bridge.setFullscreen(value);
      if (request !== generation.current) return;
      setFullscreen(actual);
    } catch (error) {
      if (request === generation.current) report(describeNativeFailure(error));
    }
  }
  useEffect(() => {
    // F11 is temporary. Ignore the persisted fullscreen flag on older desks.
    setFullscreen(false);
    return () => { generation.current++; };
  }, [store, ready]);
  const toggle = () => void apply(!fullscreen);
  useEffect(() => {
    if (!ready || blocked || !bridge.setFullscreen) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "F11" || e.repeat || e.defaultPrevented || e.isComposing || e.ctrlKey || e.altKey || e.metaKey ||
          document.querySelector("body > [data-overlay-layer-kind]")) return;
      e.preventDefault();
      toggle();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [bridge, ready, blocked, fullscreen]);

  useEffect(() => {
    if (!ready || !bridge.watchDrops) return;
    let active = false, stopped = false;
    function send(enabled: boolean) {
      active = enabled;
      void bridge.watchDrops!(enabled).catch(error => {
        if (!stopped && enabled) report(describeNativeFailure(error));
      });
    }
    function refresh() {
      const visible = !blocked && !document.hidden && !document.querySelector("body > [data-overlay-layer-kind]");
      if (visible !== active) send(visible);
    }
    const layers = new MutationObserver(refresh);
    layers.observe(document.body, { childList: true });
    // A theme switch can update many CSS variables. Keep the native receiver
    // intact across unrelated changes and send the settled material once.
    let timer: number | undefined;
    const theme = new MutationObserver(mutations => {
      if (!active) return;
      const root = document.documentElement;
      const tokens = /--(?:glass-|text-|accent|on-accent|interactive-|scrollbar-|radius-|font-)[^;]+/g;
      if (mutations.every(m => m.attributeName === "style") &&
          String(mutations[0].oldValue?.match(tokens)) === String(root.style.cssText.match(tokens))) return;
      clearTimeout(timer);
      timer = window.setTimeout(() => { if (active) send(true); }, 80);
    });
    theme.observe(document.documentElement, { attributeOldValue: true, attributeFilter: ["style", "data-theme"] });
    document.addEventListener("visibilitychange", refresh);
    refresh();
    return () => {
      stopped = true;
      layers.disconnect();
      theme.disconnect();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
      if (active) send(false);
    };
  }, [bridge, ready, blocked, report]);
  return { fullscreen, toggleFullscreen: bridge.setFullscreen ? toggle : undefined };
}
