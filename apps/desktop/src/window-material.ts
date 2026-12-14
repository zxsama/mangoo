import type { BrowserWindow } from "electron";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

function readKeepAcrylicWhenInactive(file: string): boolean {
  try {
    return JSON.parse(readFileSync(file, "utf8"))?.keepAcrylicWhenInactive !== false;
  } catch {
    return true;
  }
}

export function createWindowMaterial(userDataDir: string) {
  const file = path.join(userDataDir, "window-material.json");
  let keepAcrylicWhenInactive = readKeepAcrylicWhenInactive(file);
  const windows = new Set<BrowserWindow>();

  function refresh(window: BrowserWindow, focused: boolean): void {
    if (window.isDestroyed()) return;
    if (focused || keepAcrylicWhenInactive) {
      window.setBackgroundColor("#00000000");
      window.setBackgroundMaterial("acrylic");
    } else {
      window.setBackgroundColor("#20262c");
      window.setBackgroundMaterial("none");
    }
  }

  function applyWindowMaterial(window: BrowserWindow): void {
    if (window.isDestroyed()) return;
    if (!windows.has(window)) {
      windows.add(window);
      // Reassert acrylic synchronously on blur, before Windows fades it to a solid fill.
      window.on("blur", () => refresh(window, false));
      window.on("focus", () => refresh(window, true));
      window.on("show", () => refresh(window, window.isFocused()));
      window.once("closed", () => windows.delete(window));
    }
    refresh(window, window.isFocused());
  }

  function setKeepAcrylicWhenInactive(enabled: boolean): void {
    if (enabled === keepAcrylicWhenInactive) return;
    const temp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ keepAcrylicWhenInactive: enabled }), "utf8");
      renameSync(temp, file);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
    keepAcrylicWhenInactive = enabled;
    for (const window of windows) {
      if (!window.isDestroyed() && !window.isFocused()) refresh(window, false);
    }
  }

  return {
    applyWindowMaterial,
    get keepAcrylicWhenInactive() { return keepAcrylicWhenInactive; },
    setKeepAcrylicWhenInactive
  };
}
