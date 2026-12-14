import { BrowserWindow } from "electron";

export async function createRendererWindow(options) {
  const window = new BrowserWindow({
    ...options,
    show: false,
    focusable: false,
    skipTaskbar: true,
    opacity: 0,
    webPreferences: { ...options.webPreferences, backgroundThrottling: false }
  });
  // Keep animation frames running without taking desktop focus or intercepting real clicks.
  window.setIgnoreMouseEvents(true);
  window.showInactive();
  await window.loadURL("about:blank");
  window.webContents.debugger.attach("1.3");
  await window.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  return window;
}
