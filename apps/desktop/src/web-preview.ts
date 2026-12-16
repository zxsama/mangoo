import { session, shell, WebContentsView, type BrowserWindow, type Session } from "electron";
import type { WebPreviewRequest, WebPreviewState } from "@mangoo/notification-contract";

function pageUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 8192 || !/^https?:\/\//i.test(raw) || /[\u0000-\u001f\u007f\\]/.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password || !parsed.hostname) return null;
    return parsed.href;
  } catch { return null; }
}

export class WebPreviewHost {
  private active?: { id: string; view: WebContentsView; url: string };
  private partition?: Session;
  private capturing = false;
  private readonly owner: BrowserWindow;
  private readonly corePort: string;

  constructor(owner: BrowserWindow, baseUrl: string) {
    this.owner = owner;
    this.corePort = new URL(baseUrl).port;
  }

  private isolatedSession() {
    if (this.partition) return this.partition;
    const isolated = session.fromPartition("mangoo-web-preview", { cache: false });
    isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    isolated.setPermissionCheckHandler(() => false);
    isolated.on("will-download", event => event.preventDefault());
    isolated.webRequest.onBeforeRequest((details, callback) => {
      const url = new URL(details.url);
      const localContent = details.resourceType !== "mainFrame" && ["data:", "blob:"].includes(url.protocol);
      const allowed = localContent || (pageUrl(details.url) !== null &&
        (!this.corePort || url.port !== this.corePort));
      callback({ cancel: !allowed });
    });
    this.partition = isolated;
    return isolated;
  }

  private open(id: string, url: string) {
    this.close();
    const view = new WebContentsView({ webPreferences: {
      session: this.isolatedSession(), sandbox: true, contextIsolation: true,
      nodeIntegration: false, nodeIntegrationInSubFrames: false, webviewTag: false,
      disableDialogs: true, autoplayPolicy: "user-gesture-required", navigateOnDragDrop: false
    } });
    const active = { id, view, url };
    this.active = active;
    view.setVisible(false);
    this.owner.contentView.addChildView(view);
    const contents = view.webContents;
    const notify = (status: WebPreviewState["status"]) => {
      if (this.active !== active || this.owner.isDestroyed() || contents.isDestroyed()) return;
      const message: WebPreviewState = { id, status, url: active.url, canGoBack: contents.navigationHistory.canGoBack() };
      this.owner.webContents.send("mangoo:web-preview-state", message);
    };
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-frame-navigate", event => {
      if (event.isMainFrame && !pageUrl(event.url)) event.preventDefault();
    });
    contents.on("will-redirect", (event, target) => {
      if (!pageUrl(target)) event.preventDefault();
    });
    contents.on("did-start-loading", () => notify("loading"));
    contents.on("did-navigate", (_event, target) => { active.url = pageUrl(target) ?? url; });
    contents.on("did-navigate-in-page", (_event, target, main) => {
      if (main) { active.url = pageUrl(target) ?? url; notify("ready"); }
    });
    contents.on("did-finish-load", () => notify("ready"));
    contents.on("did-fail-load", (_event, code, _description, _target, main) => {
      if (main && code !== -3) notify("failed");
    });
    contents.on("render-process-gone", () => notify("failed"));
    contents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.key === "Escape") {
        event.preventDefault();
        notify("escape");
      }
    });
    void contents.loadURL(url).catch(() => notify("failed"));
  }

  handle(input: unknown): boolean | Promise<boolean> {
    if (!input || typeof input !== "object" || this.owner.isDestroyed()) return false;
    const request = input as WebPreviewRequest;
    if (typeof request.id !== "string" || !/^[a-zA-Z0-9-]{1,64}$/.test(request.id)) return false;
    if (request.action === "open") {
      const url = pageUrl(request.url);
      if (!url || (this.corePort && new URL(url).port === this.corePort)) return false;
      this.open(request.id, url);
      return true;
    }
    const active = this.active;
    if (!active || active.id !== request.id) return false;
    const { view } = active;
    switch (request.action) {
      case "close":
        this.close();
        return true;
      case "external": {
        const url = pageUrl(active.url);
        if (!url) return false;
        return shell.openExternal(url).then(() => true, () => false);
      }
      case "reload":
        view.webContents.reload();
        return true;
      case "back":
        if (!view.webContents.navigationHistory.canGoBack()) return false;
        view.webContents.navigationHistory.goBack();
        return true;
      case "layout": {
        const rect = request.bounds;
        if (rect === null) { view.setVisible(false); return true; }
        if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return false;
        const [width, height] = this.owner.getContentSize();
        const zoom = this.owner.webContents.getZoomFactor();
        const x = Math.max(0, Math.round(zoom * rect.x));
        const y = Math.max(40, Math.round(zoom * rect.y));
        const w = Math.min(width - x, Math.round(zoom * rect.width));
        const h = Math.min(height - y, Math.round(zoom * rect.height));
        if (w <= 0 || h <= 0) { view.setVisible(false); return false; }
        view.setBounds({ x, y, width: w, height: h });
        view.setVisible(true);
        return true;
      }
      default: return false;
    }
  }

  async capture(id: unknown): Promise<Uint8Array | null> {
    const active = this.active;
    if (this.capturing || !active || active.id !== id || !active.view.getVisible()) return null;
    const contents = active.view.webContents;
    if (contents.isDestroyed() || contents.isLoadingMainFrame() || !pageUrl(contents.getURL())) return null;
    const address = contents.getURL();
    const throttled = contents.getBackgroundThrottling();
    this.capturing = true;
    try {
      if (throttled) contents.setBackgroundThrottling(false);
      const current = () => active === this.active && active.view.getVisible() && !contents.isDestroyed() &&
        !contents.isLoadingMainFrame() && contents.getURL() === address;
      const snapshot = () => contents.capturePage().catch(() => null);
      let image = await snapshot();
      // A completed load can precede the first painted frame, especially in a background window.
      for (const delay of [80, 180, 320]) {
        if (image && !image.isEmpty()) break;
        await new Promise(resolve => setTimeout(resolve, delay));
        if (!current()) return null;
        image = await snapshot();
      }
      if (!image || image.isEmpty() || !current()) return null;
      const { width, height } = image.getSize();
      const cover = Math.max(width, height) > 640
        ? image.resize(width > height ? { width: 640 } : { height: 640 }) : image;
      return new Uint8Array(cover.toJPEG(90));
    } catch {
      return null;
    } finally {
      this.capturing = false;
      if (throttled && !contents.isDestroyed()) contents.setBackgroundThrottling(true);
    }
  }

  close() {
    const current = this.active;
    this.active = undefined;
    if (!current) return;
    if (!this.owner.isDestroyed()) this.owner.contentView.removeChildView(current.view);
    if (!current.view.webContents.isDestroyed()) current.view.webContents.close({ waitForBeforeUnload: false });
  }
}
