import type { BrowserWindow } from "electron";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const WM_NCACTIVATE = 0x0086;
const WM_ACTIVATEAPP = 0x001c;
const WM_NCLBUTTONDOWN = 0x00a1;
const WM_NCRBUTTONDOWN = 0x00a4;
const HTCAPTION = 2;
const WINDOW_NC_POINTER_DOWN_CHANNEL = "mangoo:window-nc-pointer-down";
const INACTIVE_REASSERT_DELAY_MS = 32;

function readKeepAcrylicWhenInactive(file: string): boolean {
  try {
    return JSON.parse(readFileSync(file, "utf8"))?.keepAcrylicWhenInactive !== false;
  } catch {
    return true;
  }
}

function readWinMessageUint32(wParam: Buffer | undefined): number | null {
  if (!wParam || wParam.length === 0) return null;
  if (wParam.length >= 4) return wParam.readUInt32LE(0);
  return wParam[0] ?? null;
}

function isInactiveWinMessage(wParam: Buffer | undefined): boolean {
  return readWinMessageUint32(wParam) === 0;
}

function notifyNonClientTitlebarPointerDown(window: BrowserWindow, wParam: Buffer | undefined): void {
  if (readWinMessageUint32(wParam) !== HTCAPTION || window.isDestroyed()) return;
  const contents = (window as BrowserWindow & { webContents?: BrowserWindow["webContents"] }).webContents;
  if (!contents || contents.isDestroyed()) return;
  contents.send(WINDOW_NC_POINTER_DOWN_CHANNEL);
}

export function createWindowMaterial(userDataDir: string) {
  const file = path.join(userDataDir, "window-material.json");
  let keepAcrylicWhenInactive = readKeepAcrylicWhenInactive(file);
  const windows = new Set<BrowserWindow>();
  const pendingReasserts = new Map<
    BrowserWindow,
    { immediate: ReturnType<typeof setImmediate> | null; timer: ReturnType<typeof setTimeout> | null }
  >();

  function cancelPendingReassert(window: BrowserWindow): void {
    const entry = pendingReasserts.get(window);
    if (!entry) return;
    if (entry.immediate !== null) clearImmediate(entry.immediate);
    if (entry.timer !== null) clearTimeout(entry.timer);
    pendingReasserts.delete(window);
  }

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

  // On Windows 11, WM_NCACTIVATE(0) / WM_ACTIVATEAPP(0) can run after Electron's
  // blur event (or fire on an owned parent window like mainWindow without a new
  // blur event). Reasserting after DefWindowProc completes keeps DWM acrylic live.
  function scheduleInactiveReassert(window: BrowserWindow): void {
    if (window.isDestroyed() || !keepAcrylicWhenInactive) return;
    cancelPendingReassert(window);
    const entry: { immediate: ReturnType<typeof setImmediate> | null; timer: ReturnType<typeof setTimeout> | null } = {
      immediate: null,
      timer: null
    };
    const reassertIfStillInactive = () => {
      if (window.isDestroyed() || !keepAcrylicWhenInactive || window.isFocused()) return;
      refresh(window, false);
    };
    entry.immediate = setImmediate(() => {
      entry.immediate = null;
      reassertIfStillInactive();
    });
    entry.timer = setTimeout(() => {
      entry.timer = null;
      pendingReasserts.delete(window);
      reassertIfStillInactive();
    }, INACTIVE_REASSERT_DELAY_MS);
    entry.timer.unref?.();
    pendingReasserts.set(window, entry);
  }

  function handleInactiveDeactivation(window: BrowserWindow): void {
    refresh(window, false);
    if (keepAcrylicWhenInactive) {
      scheduleInactiveReassert(window);
    } else {
      cancelPendingReassert(window);
    }
  }

  function applyWindowMaterial(window: BrowserWindow): void {
    if (window.isDestroyed()) return;
    if (!windows.has(window)) {
      windows.add(window);
      // Reassert acrylic synchronously on blur, before Windows fades it to a solid fill,
      // then follow up after Win32 deactivation messages finish dispatching.
      window.on("blur", () => handleInactiveDeactivation(window));
      window.on("focus", () => {
        cancelPendingReassert(window);
        refresh(window, true);
      });
      window.on("show", () => {
        const focused = window.isFocused();
        refresh(window, focused);
        if (!focused && keepAcrylicWhenInactive) scheduleInactiveReassert(window);
      });
      window.on("restore", () => {
        const focused = window.isFocused();
        refresh(window, focused);
        if (!focused && keepAcrylicWhenInactive) scheduleInactiveReassert(window);
      });

      const hookable = window as BrowserWindow & {
        hookWindowMessage?: (message: number, callback: (wParam: Buffer, lParam: Buffer) => void) => void;
        unhookWindowMessage?: (message: number) => void;
      };
      let hookedWin32Messages = false;
      if (process.platform === "win32" && typeof hookable.hookWindowMessage === "function") {
        hookedWin32Messages = true;
        hookable.hookWindowMessage(WM_NCACTIVATE, (wParam) => {
          if (!isInactiveWinMessage(wParam) || window.isDestroyed()) return;
          if (keepAcrylicWhenInactive) {
            scheduleInactiveReassert(window);
          } else {
            refresh(window, false);
          }
        });
        hookable.hookWindowMessage(WM_ACTIVATEAPP, (wParam) => {
          if (!isInactiveWinMessage(wParam)) return;
          for (const candidate of windows) {
            if (candidate.isDestroyed() || candidate.isFocused()) continue;
            if (keepAcrylicWhenInactive) {
              scheduleInactiveReassert(candidate);
            } else {
              refresh(candidate, false);
            }
          }
        });
        hookable.hookWindowMessage(WM_NCLBUTTONDOWN, (wParam) => {
          notifyNonClientTitlebarPointerDown(window, wParam);
        });
        hookable.hookWindowMessage(WM_NCRBUTTONDOWN, (wParam) => {
          notifyNonClientTitlebarPointerDown(window, wParam);
        });
      }

      window.once("closed", () => {
        cancelPendingReassert(window);
        if (hookedWin32Messages && !window.isDestroyed() && typeof hookable.unhookWindowMessage === "function") {
          hookable.unhookWindowMessage(WM_NCACTIVATE);
          hookable.unhookWindowMessage(WM_ACTIVATEAPP);
          hookable.unhookWindowMessage(WM_NCLBUTTONDOWN);
          hookable.unhookWindowMessage(WM_NCRBUTTONDOWN);
        }
        windows.delete(window);
      });
    }
    const focused = window.isFocused();
    refresh(window, focused);
    if (!focused && keepAcrylicWhenInactive) {
      scheduleInactiveReassert(window);
    }
  }

  function setKeepAcrylicWhenInactive(enabled: boolean): void {
    if (enabled === keepAcrylicWhenInactive) return;
    mkdirSync(path.dirname(file), { recursive: true });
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
      if (!window.isDestroyed() && !window.isFocused()) {
        handleInactiveDeactivation(window);
      }
    }
  }

  return {
    applyWindowMaterial,
    get keepAcrylicWhenInactive() { return keepAcrylicWhenInactive; },
    setKeepAcrylicWhenInactive
  };
}
