import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { hostname } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createCoreClient } from "@mangoo/core-client/node";
import type { WorkspaceLease as Lease, WorkspaceLeaseFence, WorkspaceLeaseRelease, WorkspaceWindowOutcome as Outcome } from "@mangoo/core-client/node";
import type { BrowserWindow, IpcMainInvokeEvent, Rectangle } from "electron";
import { awaitNativeHello, NativeClient } from "./native-client.js";
import { PreviewCache } from "./preview-cache.js";
import { createTargetIcons } from "./target-icons.js";
import { readLayout, readLocal, saveWorkspaceLayout, writeLocal } from "./storage.js";
import { enterWorkspaceWindow, setWorkspaceFullscreen, workspaceDisplayRect, workspaceDrag, workspaceDragEnd } from "./workspace-window.js";
import { canvasScheme, DroppedMedia } from "./dropped-media.js";

const pluginId = "com.mangoo.infinite-desktop";
const channel = "mangoo:infinite-desktop";
const eventChannel = "mangoo:infinite-desktop-event";
type Core = { baseUrl: string; sessionToken: string };
type Target = { id: string; label: string; kind: string; path: string; fingerprint: string };
type CanvasCutout = Rectangle & { radius?: number };
type CanvasItem = { id: string; rect: Rectangle; clip: Rectangle; occlusions?: CanvasCutout[]; mirror?: boolean;
  controls?: Rectangle; selected?: boolean; selectionMark?: boolean; overviewControls?: boolean;
  waypoint?: string; moving?: boolean; oversized?: boolean; radius?: number; minimap?: boolean; dimmed?: boolean;
  contentSize?: Pick<Rectangle, "width" | "height">; maximized?: boolean; zoomPreview?: boolean; caption?: boolean };
type Session = {
  lease: Lease; core: Core; win: BrowserWindow; helper: NativeClient; expires: number;
  objects: Map<string, string>; outcomes: Map<string, Outcome["status"]>; working: string[];
  previews: PreviewCache;
  media: DroppedMedia;
  icons?: ReturnType<typeof createTargetIcons>;
  liveCapture?: Promise<Record<string, unknown>>;
  parking?: Promise<void>;
  releasing?: string;
  launches?: Set<string>;
  autoCollect?: boolean;
  softwareCompositing?: boolean;
  hostFrame?: Rectangle;
  restoreWindow?: ReturnType<typeof enterWorkspaceWindow>;
  usedFullscreen?: boolean;
  closing: boolean; busy: boolean; renewing: boolean; timer?: ReturnType<typeof setInterval>;
};
type Options = {
  binary: string; expectedDigest?: string; expectedDragDigest?: string; packaged: boolean; dataDir: string;
  getCore: () => Promise<Core>; mainWindow: () => BrowserWindow | null;
  expectedOrigin: (core: Core) => string;
};
type Electron = typeof import("electron");

function helperAvailable(options: Options): boolean {
  if (process.platform !== "win32" || process.arch !== "x64" || process.env.MANGOO_CORE_EXTERNAL === "1") return false;
  try {
    const expected = options.packaged ? options.expectedDigest :
      readLocal<{ sha256: string; protocolVersion: number } | null>(path.join(path.dirname(options.binary), "inventory.json"), null);
    const digest = typeof expected === "string" ? expected : expected?.protocolVersion === 1 && expected.sha256;
    return Boolean(digest && createHash("sha256").update(fs.readFileSync(options.binary)).digest("hex") === digest);
  } catch { return false; }
}

function loadHostDrag(options: Options): ((hwnd: bigint) => boolean) | undefined {
  const directory = path.dirname(options.binary);
  try {
    const digest = options.packaged ? options.expectedDragDigest :
      readLocal<{ dragSha256?: string } | null>(path.join(directory, "inventory.json"), null)?.dragSha256;
    const file = path.join(directory, "mangoo-host-drag.node");
    if (!digest || createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== digest) return;
    const arm = createRequire(options.binary)(file);
    if (typeof arm === "function") return arm;
  } catch { /* The out-of-process helper also reconciles completed moves. */ }
}

function identity(dir: string): string {
  const hex = createHash("sha256").update(hostname() + "\0" + path.resolve(dir).toLowerCase()).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), "4" + hex.slice(13, 16), "8" + hex.slice(17, 20), hex.slice(20, 32)].join("-");
}

async function fingerprint(file: string, kind: string): Promise<string> {
  const stat = await fs.promises.stat(file, { bigint: true }).catch(() => { throw Error("无法访问启动目标，请重新选择"); });
  if (kind === "folder") {
    if (!stat.isDirectory()) throw new Error("目录已变更，请重新选择");
    return stat.dev + ":" + stat.ino;
  }
  if (!stat.isFile()) throw new Error("启动目标已变更，请重新选择");
  return stat.dev + ":" + stat.ino + ":" + stat.size + ":" + stat.mtimeNs;
}

export function createInfiniteDesktopHost(electron: Electron, options: Options) {
  const enabled = helperAvailable(options);
  const token = randomBytes(32).toString("hex");
  const store = path.join(options.dataDir, pluginId);
  const layoutFile = path.join(store, "layout.json");
  const targetFile = path.join(store, "targets.json");
  const receiptDir = path.join(store, "receipts");
  let current: Session | undefined;
  let keepAcrylicWhenInactive = true;
  let transition: Promise<unknown> = Promise.resolve();
  let generation = 0;
  const enqueue = <T,>(action: () => Promise<T>) => {
    const result = transition.then(action);
    transition = result.catch(() => {});
    return result;
  };
  const deadline = () => ({ signal: AbortSignal.timeout(2300) });
  const fields = (lease: WorkspaceLeaseFence) => ({ sessionId: lease.sessionId, bootId: lease.bootId, lifecycleEpoch: lease.lifecycleEpoch });
  function emit(session: Session, kind: string, id?: string, choice?: unknown,
    details?: { ownerId?: string; foreground?: boolean; closed?: boolean; positionUnconfirmed?: boolean }) {
    if (!session.win.isDestroyed() && !session.win.webContents.isDestroyed()) {
      session.win.webContents.send(eventChannel, { session: session.lease.sessionId, kind, id, choice, ...details });
    }
  }
  async function replayReceipts(core: Core) {
    if (!fs.existsSync(receiptDir)) return;
    for (const name of fs.readdirSync(receiptDir)) {
      if (!/^[a-f0-9-]{36}\.json$/i.test(name)) continue;
      const file = path.join(receiptDir, name);
      const receipt = readLocal<WorkspaceLeaseRelease | null>(file, null);
      if (!receipt) throw Error("窗口交还记录无法读取");
      await createCoreClient(core).releaseWorkspaceLease(receipt, token, deadline());
      fs.rmSync(file, { force: true });
    }
  }
  async function acknowledge(core: Core, lease: WorkspaceLeaseFence, outcomes: Outcome[]) {
    const body = { ...fields(lease), outcomes };
    const file = path.join(receiptDir, lease.sessionId + ".json");
    writeLocal(file, body);
    await createCoreClient(core).releaseWorkspaceLease(body, token, deadline());
    fs.rmSync(file, { force: true });
  }
  function remember(outcomes: Map<string, Outcome["status"]>, reply: Record<string, unknown>) {
    const statuses: Record<string, Outcome["status"]> = { restored: "restored", released: "restored",
      closed: "exited", "left-in-windows": "left-in-windows", unconfirmed: "position-unconfirmed" };
    for (const item of Array.isArray(reply.results) ? reply.results : []) {
      if (typeof item?.objectId === "string") outcomes.set(item.objectId, statuses[item.state] ?? "position-unconfirmed");
    }
  }
  function close(expected?: string, minimize = false): Promise<void> {
    if (expected && current?.lease.sessionId !== expected) return Promise.resolve();
    ++generation;
    const session = current;
    let fallbackBounds: Rectangle | undefined;
    if (session && !session.closing) {
      session.closing = true;
      session.media.close();
      session.previews.clear();
      clearInterval(session.timer);
      emit(session, "revoked");
      // Native clients must still be released if the shell closes mid-restore.
      try {
        const physical = minimize && !session.win.isDestroyed() && (session.usedFullscreen ||
          electron.screen.getDisplayMatching(session.win.getBounds()).scaleFactor !== 1);
        fallbackBounds = session.restoreWindow?.(physical, session.usedFullscreen);
      }
      catch { /* The host may already be tearing down its native window. */ }
      session.restoreWindow = undefined;
    }
    return enqueue(async () => {
      if (!session || current !== session) return;
      try {
        let graceful = false;
        try {
          // Collections can still be normalizing clients when the host closes.
          const budget = session.busy ? 12000 : 2200 + Math.min(9800, Math.max(0, session.objects.size - 8) * 70);
          const result = await session.helper.request("close", { minimize, restoreHost: !!fallbackBounds }, budget);
          if (result.hostRestored === true) fallbackBounds = undefined;
          remember(session.outcomes, result);
          graceful = true;
        }
        catch { /* EOF also asks the helper to return every outstanding window. */ }
        session.helper.process.stdin.end();
        if (fallbackBounds && !session.win.isDestroyed()) {
          try { session.win.setBounds(fallbackBounds); } catch { /* Closing the host. */ }
        }
        const kill = setTimeout(() => session.helper.process.kill(), 3500);
        try { await session.helper.exited; } finally { clearTimeout(kill); }
        if (!graceful) await recoverWindows(session.outcomes);
        for (const id of session.objects.keys()) if (!session.outcomes.has(id)) session.outcomes.set(id, "position-unconfirmed");
        await acknowledge(session.core, session.lease, [...session.outcomes].map(([objectId, status]) => ({ objectId, status })));
      } finally { if (current === session) current = undefined; }
    });
  }
  function invalidate() { void close().catch(() => {}); }
  function usable(s: Session) {
    if (current !== s || s.closing || s.win.isDestroyed() || performance.now() >= s.expires) throw new Error("桌面会话已结束");
  }
  // The first native drag target initializes WPF on the same dispatcher.
  // Observers do not block the renderer or extend the independent lease.
  async function observe(s: Session, action: "watchZoom" | "watchDrops" | "autoCollect" | "keepAcrylicWhenInactive" | "fullscreen", payload: Record<string, unknown>) {
    try {
      await s.helper.request(action, payload, 10000);
    } catch (cause) {
      if (!s.closing) throw cause;
    }
  }
  function syncAcrylic(s: Session) {
    void observe(s, "keepAcrylicWhenInactive", { enabled: keepAcrylicWhenInactive }).catch(error => {
      console.warn("无法同步无限桌面窗口磨砂设置", error);
    });
  }
  async function renew(s: Session) {
    if (s.renewing || s.closing) return;
    s.renewing = true;
    const sent = performance.now();
    try {
      usable(s);
      const lease = await createCoreClient(s.core).renewWorkspaceLease(fields(s.lease), token, deadline());
      usable(s);
      if (lease.sessionId !== s.lease.sessionId || lease.bootId !== s.lease.bootId || lease.lifecycleEpoch !== s.lease.lifecycleEpoch) throw Error("许可已变更");
      s.expires = sent + Math.min(3000, lease.ttlMs);
      await s.helper.request("lease", { ttlMs: Math.floor(s.expires - performance.now()) }, 800);
    } catch { if (current === s && !s.closing) invalidate(); }
    finally { s.renewing = false; }
  }
  async function open(win: BrowserWindow, core: Core, version: number) {
    if (current || version !== generation) throw new Error("桌面工作区正在切换");
    if (!helperAvailable(options)) throw new Error("桌面组件不可用");
    await reconcile(core);
    const sent = performance.now();
    const lease = await createCoreClient(core).openWorkspaceLease({ pluginId, requestId: randomUUID() }, token, deadline());
    let helper: NativeClient | undefined;
    try {
      if (win.isDestroyed() || version !== generation) throw Error("页面已离开");
      const hwnd = win.getNativeWindowHandle().readBigUInt64LE();
      helper = new NativeClient(options.binary, ["--session", lease.sessionId, "--state", store, "--host-pid", String(process.pid), "--host-window", hwnd.toString()], event => {
        if (current?.lease.sessionId !== lease.sessionId) return;
        if (event.event === "released") { remember(current.outcomes, event); return; }
        if ((event.event === "navigation" || event.event === "zoomWheel") && !current.closing && !win.isDestroyed() && !win.webContents.isDestroyed()) {
          if (event.event === "navigation") {
            if (typeof event.modifier !== "boolean") return;
            win.webContents.send(eventChannel, { session: lease.sessionId, kind: "zoomWheel", wheel: { modifier: event.modifier } });
            return;
          }
          const scale = win.webContents.getZoomFactor() * electron.screen.getDisplayMatching(win.getContentBounds()).scaleFactor;
          if (event.pan === "start" || event.pan === "move" || event.pan === "end" || event.pan === "cancel") {
            if (typeof event.x === "number" && typeof event.y === "number" && Number.isFinite(event.x) && Number.isFinite(event.y))
              win.webContents.send(eventChannel, { session: lease.sessionId, kind: "zoomWheel",
                wheel: { pan: event.pan, x: event.x / scale, y: event.y / scale } });
            return;
          }
          if (event.end === true) {
            const point = typeof event.x === "number" && typeof event.y === "number" ?
              { x: event.x / scale, y: event.y / scale } : {};
            win.webContents.send(eventChannel, { session: lease.sessionId, kind: "zoomWheel", wheel: { end: true, ...point } });
            return;
          }
          if (typeof event.x !== "number" || typeof event.y !== "number" ||
              typeof event.deltaY !== "number" || !Number.isFinite(event.deltaY)) return;
          win.webContents.send(eventChannel, { session: lease.sessionId, kind: "zoomWheel",
            wheel: { x: event.x / scale, y: event.y / scale, deltaY: event.deltaY, held: event.held === true } });
          return;
        }
        if ((event.event === "dropped" || event.event === "collected") && !current.closing) {
          const active = current;
          const automatic = event.event === "collected";
          void registerChoices(active, event).then(async ([choice]) => {
            if (!choice || active !== current || active.closing || !active.objects.has(choice.id)) return;
            if (automatic && !active.autoCollect) {
              remember(active.outcomes, await active.helper.request("release", { objectId: choice.id }));
              active.objects.delete(choice.id);
              return;
            }
            emit(active, automatic ? "collected" : "dropped", choice.id, choice, automatic ? {
              ownerId: typeof event.ownerId === "string" ? event.ownerId : undefined, foreground: event.foreground === true
            } : undefined);
          }).catch(async () => {
            // A dialog may already be gone by the time its choice reaches the renderer.
            if (active !== current || active.closing || !Array.isArray(event.windows)) return;
            for (const item of event.windows) {
              if (typeof item?.objectId !== "string" || !active.objects.has(item.objectId)) continue;
              const result = await active.helper.request("release", { objectId: item.objectId }).catch(() => null);
              if (result) {
                remember(active.outcomes, result);
                active.objects.delete(item.objectId);
              }
            }
          });
          return;
        }
        if (current.closing || typeof event.objectId !== "string") return;
        if (event.event === "caption" && current.objects.has(event.objectId) &&
            typeof event.x === "number" && typeof event.y === "number" &&
            !win.isDestroyed() && !win.webContents.isDestroyed()) {
          const scale = win.webContents.getZoomFactor() * electron.screen.getDisplayMatching(win.getContentBounds()).scaleFactor;
          win.webContents.send(eventChannel, { session: lease.sessionId, kind: "caption", caption: {
            id: event.objectId, phase: event.phase, x: event.x / scale, y: event.y / scale,
            shift: event.shift === true, ctrl: event.ctrl === true, alt: event.alt === true
          } });
          return;
        }
        if (typeof event.state === "string" && ["focused", "locate", "minimized", "maximized", "restored"].includes(event.state)) {
          if (current.objects.has(event.objectId)) {
            // An explicit taskbar restore should uncover the workspace even
            // when the user's last foreground app was outside Mangoo.
            if (event.state === "locate" && !win.isDestroyed()) {
              if (win.isMinimized()) win.restore();
              if (!win.isVisible()) win.showInactive();
            }
            emit(current, event.state, event.objectId);
          }
          return;
        }
        if (["closed", "released", "unconfirmed", "left-in-windows"].includes(String(event.state))) {
          // The requesting renderer removes its card with the receipt. An earlier
          // disconnect would briefly replace the live window with an empty card.
          if (event.state === "released" && current.releasing === event.objectId) return;
          current.objects.delete(event.objectId);
          current.previews.delete(event.objectId);
          remember(current.outcomes, { results: [event] });
          current.working = current.working.filter(id => id !== event.objectId);
          emit(current, "released", event.objectId, undefined, {
            closed: event.state === "closed",
            positionUnconfirmed: event.state === "unconfirmed" || event.state === "left-in-windows"
          });
        }
      });
      let expires = sent + Math.min(lease.ttlMs, 3000);
      const hello = await awaitNativeHello(helper.request("hello", {}, 10000), async () => {
        if (version !== generation || win.isDestroyed()) throw Error("页面已离开");
        const requested = performance.now();
        const renewed = await createCoreClient(core).renewWorkspaceLease(fields(lease), token, deadline());
        if (renewed.sessionId !== lease.sessionId || renewed.bootId !== lease.bootId || renewed.lifecycleEpoch !== lease.lifecycleEpoch) {
          throw Error("桌面许可已变更");
        }
        expires = requested + Math.min(renewed.ttlMs, 3000);
      });
      if (hello.protocol !== 1 || version !== generation) throw Error("窗口助手未就绪");
      if (performance.now() >= expires) throw Error("启动许可已过期");
      await helper.request("lease", { ttlMs: Math.floor(expires - performance.now()) });
      if (version !== generation || win.isDestroyed() || performance.now() >= expires) throw Error("启动许可已过期");
      const s: Session = { core, lease, helper, win, expires, objects: new Map(), outcomes: new Map(), previews: new PreviewCache(),
        media: new DroppedMedia(path.join(store, "media.json")), working: [], closing: false, renewing: false, busy: false };
      s.restoreWindow = enterWorkspaceWindow(win);
      current = s;
      const armDrag = loadHostDrag(options);
      const captureChanged = 0x0215, positionChanging = 0x0046;
      const finish = !armDrag && !win.isWindowMessageHooked(captureChanged) ? workspaceDragEnd() : undefined;
      const watchPlacement = finish && !win.isWindowMessageHooked(positionChanging);
      const canMove = () => current === s && !s.closing && !win.isDestroyed() && !win.isMaximized() &&
        !win.isFullScreen() && performance.now() < s.expires;
      const requestSettle = (ended = false) => {
        if (current !== s || s.closing || performance.now() >= s.expires) return;
        // Only the helper knows whether capture ended on a mouse release
        // or Escape. It also has the unrounded rectangle at fractional DPI.
        const rect = ended ? drag.takePending() : undefined;
        void s.helper.request("finishHostMove", { ended, rect }, 180).catch(() => {});
      };
      const settle = () => {
        if (finish?.correction(() => win.getBounds()) && canMove() && win.isFocused()) requestSettle();
      };
      const dragEnded = () => {
        finish?.reset();
        requestSettle(true);
      };
      const drag = workspaceDrag(async rect => {
        usable(s);
        const from = finish && win.getBounds();
        const moved = from && finish.begin(from, electron.screen.getDisplayMatching(from).scaleFactor);
        const ok = (await s.helper.request("moveHost", { rect }, 180)).moved === true;
        if (ok && canMove()) moved?.(win.getBounds());
        return ok;
      });
      const willMove = (event: Electron.Event, requested: Rectangle) => {
        if (!s.hostFrame || !canMove()) return finish?.reset();
        const client = win.getContentBounds();
        const display = electron.screen.getDisplayMatching(client);
        const physical = (bounds: Rectangle) => electron.screen.dipToScreenRect(win, bounds);
        const displays = electron.screen.getAllDisplays();
        const screen = { single: displays.length === 1, scale: display.scaleFactor,
          workAreas: () => displays.filter(d => d.scaleFactor === display.scaleFactor).map(d => physical(d.workArea)) };
        if (drag(physical(requested), physical(display.workArea), s.hostFrame, physical(client), screen)) {
          armDrag?.(hwnd);
          event.preventDefault();
        } else finish?.reset();
      };
      win.on("will-move", willMove);
      win.on("moved", dragEnded);
      if (finish) {
        win.hookWindowMessage(captureChanged, finish.release);
        // Start the physical check before Electron emits move. If the helper
        // runs before Windows commits the replay, move verifies it again.
        if (watchPlacement) win.hookWindowMessage(positionChanging, () => {
          if (finish.takePlacement()) requestSettle();
        });
        win.on("move", settle);
      }
      const graphicsChanged = () => {
        const mode = electron.app.getGPUFeatureStatus().gpu_compositing;
        s.softwareCompositing = mode?.endsWith("_software");
      };
      graphicsChanged();
      electron.app.on("gpu-info-update", graphicsChanged);
      if (!keepAcrylicWhenInactive) syncAcrylic(s);
      s.timer = setInterval(() => { void renew(s); }, 850);
      void helper.exited.then(() => {
        win.removeListener("will-move", willMove);
        win.removeListener("moved", dragEnded);
        if (finish) {
          win.removeListener("move", settle);
          if (!win.isDestroyed()) {
            win.unhookWindowMessage(captureChanged);
            if (watchPlacement) win.unhookWindowMessage(positionChanging);
          }
        }
        electron.app.off("gpu-info-update", graphicsChanged);
        if (current === s && !s.closing) invalidate();
      });
      return lease.sessionId;
    } catch (error) {
      if (helper) { helper.process.stdin.end(); const kill = setTimeout(() => helper?.process.kill(), 1200); await helper.exited; clearTimeout(kill); }
      await acknowledge(core, lease, []).catch(() => {});
      throw error;
    }
  }
  function park(s: Session): Promise<void> {
    if (s.parking) return s.parking;
    const id = s.working[0];
    if (!id || s.closing) return Promise.resolve();
    s.parking = (async () => {
      let hasPreview = false;
      for (const member of s.working) {
        const captured = await captureBeforePark(s, member);
        if (id === member) hasPreview = captured;
      }
      usable(s);
      if (s.objects.has(id)) await s.helper.request("park", { objectId: id, hasPreview });
      s.working = [];
      emit(s, "returned", id);
    })().finally(() => { s.parking = undefined; });
    return s.parking;
  }
  async function recoverWindows(outcomes: Map<string, Outcome["status"]>) {
    if (!helperAvailable(options)) throw Error("需要有效的桌面组件来核对交还记录");
    const { stdout } = await promisify(execFile)(options.binary, ["--recover", "--state", store], { windowsHide: true, timeout: 7000 });
    const report = JSON.parse(stdout.trim());
    if (report.event !== "recovered") throw Error("窗口交还尚未完成");
    remember(outcomes, { results: report.results });
  }
  async function reconcile(core: Core) {
    if (!enabled || current) return;
    await replayReceipts(core);
    const pending = await createCoreClient(core).getPendingWorkspaceLeases(token, deadline());
    if (!pending.sessions.length) return;
    // Core permits one unfinished session per desktop owner. The recovery-only worker
    // obtains the same Windows mutex and exits before this receipt is sent.
    if (pending.sessions.length !== 1) throw Error("桌面会话记录需要核对");
    const recovered = new Map<string, Outcome["status"]>();
    await recoverWindows(recovered);
    await acknowledge(core, pending.sessions[0], [...recovered].map(([objectId, status]) => ({ objectId, status })));
  }
  function checkSender(event: IpcMainInvokeEvent, core: Core): BrowserWindow {
    const win = options.mainWindow();
    if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame ||
      !event.senderFrame || new URL(event.senderFrame.url).origin !== options.expectedOrigin(core)) throw Error("工作区仅限主窗口");
    return win;
  }
  async function choose(s: Session, op: string, input: unknown) {
    const options = op === "reconnect" ? { theme:undefined, layoutKeys:input }
      : op === "pick" && input && typeof input === "object" && ("theme" in input || "layoutKeys" in input)
      ? input as { theme?:unknown; layoutKeys?:unknown } : { theme:input, layoutKeys:undefined };
    const layoutKeys = Array.isArray(options.layoutKeys) ? options.layoutKeys.filter((key): key is string =>
      typeof key === "string" && /^[a-f0-9]{64}$/.test(key)).slice(0,4096) : [];
    if (op === "reconnect" && !layoutKeys.length) return [];
    try {
      const result = await s.helper.request(op, { theme:options.theme, canvas:true, layoutKeys }, null);
      return await registerChoices(s, result);
    } catch (cause) {
      if (s.closing && op === "reconnect") return [];
      throw cause;
    }
  }
  function windowIcon(png: unknown) {
    return typeof png === "string" && png.length < 16384 && png.startsWith("iVBORw0KGgo") &&
      /^[a-zA-Z0-9+/]+=*$/.test(png) ? "data:image/png;base64," + png : undefined;
  }
  async function registerChoices(s: Session, result: Record<string, unknown>) {
    usable(s);
    const items = (Array.isArray(result.windows) ? result.windows : []).filter(item => typeof item?.objectId === "string");
    for (const item of items) s.objects.set(item.objectId, String(item.app ?? ""));
    const targets = await registerChoiceTargets(s, items);
    return items.map(item => ({
      id: item.objectId, title: item.title, app: item.app, instanceKey: item.instanceKey,
      contentSize: item.contentSize ?? undefined, caption: item.caption ?? undefined, icon: windowIcon(item.iconPng),
      target: targets.get(item.objectId), targetPending: item.targetPending === true || undefined
    }));
  }
  async function registerChoiceTargets(s: Session, items: { objectId: string; reopenTarget?: { kind: string; path: string } }[]) {
    const sources = new Map<string, { kind: string; file: string }>();
    const keys = items.map(item => {
      const source = item.reopenTarget;
      if (!s.objects.has(item.objectId) || !source || !["application", "folder"].includes(source.kind) || typeof source.path !== "string") return;
      const key = source.kind + "\0" + source.path;
      sources.set(key, { kind: source.kind, file: source.path });
      return key;
    });
    const targets = new Map<string, Target>();
    if (sources.size) {
      // A disconnected folder must not hold the entire picker open. A late
      // stat cannot grant a launch target after this session has gone away.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, 400); });
      const ready = new Map<string, Target>();
      const pending = sources.entries();
      async function readNext() {
        for (const [key, { kind, file }] of pending) {
          if (!timer || s.closing) return;
          const target = await prepareTarget(kind, file).catch(() => undefined);
          if (target) ready.set(key, target);
        }
      }
      try { await Promise.race([Promise.all(Array.from({ length: Math.min(sources.size, 4) }, readNext)), deadline]); }
      finally { clearTimeout(timer); timer = undefined; }
      usable(s);
      const currentKeys = new Set(keys.filter((_, i) => s.objects.has(items[i].objectId)));
      for (const key of ready.keys()) if (!currentKeys.has(key)) ready.delete(key);
      if (ready.size) {
        try {
          const registered = saveTargets(s, [...ready.values()]);
          let index = 0;
          for (const key of ready.keys()) targets.set(key, registered[index++]);
        } catch { /* A missing launch shortcut does not invalidate the live window. */ }
      }
    }
    const registered = new Map<string, ReturnType<typeof describeTarget>>();
    items.forEach((item, index) => {
      const key = keys[index];
      const target = key && targets.get(key);
      if (target && s.objects.has(item.objectId)) registered.set(item.objectId, describeTarget(target));
    });
    return registered;
  }
  async function pickTarget(s: Session, kind: string, theme: unknown) {
    if (!["application", "shortcut", "folder"].includes(kind)) throw Error("不支持的目标");
    const picker = await s.helper.request("target", { kind, theme }, null);
    usable(s);
    if (picker.path == null) return null;
    return registerTarget(s,kind,picker.path);
  }
  async function prepareTarget(kind: string, file: unknown): Promise<Target> {
    if (typeof file !== "string" || !path.isAbsolute(file)) throw Error("启动目标无效");
    if (kind !== "folder" && path.extname(file).toLowerCase() !== (kind === "shortcut" ? ".lnk" : ".exe")) throw Error("启动目标类型不符");
    return { id: randomUUID(), label: path.basename(file) || path.parse(file).root, kind, path: file,
      fingerprint: await fingerprint(file, kind) };
  }
  function saveTargets(s: Session, items: Target[]) {
    usable(s);
    const targets = readLocal<Target[]>(targetFile, []);
    const before = targets.length;
    const key = (t: Target) => [t.kind, t.path, t.fingerprint].join("\0");
    const known = new Map(targets.map(t => [key(t), t]));
    const result = items.map(item => {
      const existing = known.get(key(item));
      if (existing) return existing;
      known.set(key(item), item);
      targets.push(item);
      return item;
    });
    if (targets.length !== before) writeLocal(targetFile, targets);
    for (const target of result) s.icons?.add(target);
    return result;
  }
  function describeTarget(target: Target) {
    return { id: target.id, kind: target.kind, label: target.label, detail: target.path };
  }
  async function registerTarget(s: Session, kind: string, file: unknown) {
    const [target] = saveTargets(s, [await prepareTarget(kind, file)]);
    return describeTarget(target);
  }
  async function captureBeforePark(s: Session, id: string): Promise<boolean> {
    // Let any existing low-resolution poll finish before the source is hidden.
    await s.liveCapture?.catch(() => {});
    usable(s);
    const started = performance.now();
    const shot = await s.helper.request("preview", { objectId: id }).catch(() => ({} as Record<string, unknown>));
    usable(s);
    if (!s.objects.has(id) || typeof shot.dataUrl !== "string") {
      s.previews.delete(id);
      return false;
    }
    s.previews.keep(id, shot.dataUrl, started);
    return true;
  }

  async function previewWindow(s: Session, id: unknown, size?: Pick<Rectangle, "width" | "height"> & { displayed?: number }) {
    if (typeof id !== "string" || !s.objects.has(id) || !size ||
      ![size.width, size.height].every(n => Number.isInteger(n) && n > 0 && n <= 4096)) return null;
    if (s.liveCapture || s.busy || s.parking) return { retain: true, busy: true };
    const requested = Date.now();
    const pending = s.helper.request("preview", { objectId: id, width: size.width, height: size.height });
    s.liveCapture = pending;
    let shot: Record<string, unknown>;
    try { shot = await pending; }
    finally { if (s.liveCapture === pending) s.liveCapture = undefined; }
    usable(s);
    if (!s.objects.has(id)) return null;
    // The helper rechecks protection, identity and authorization even for parked images.
    if (shot.parked) return s.previews.read(id, size.displayed);
    if (shot.busy) return { retain: true, busy: true };
    s.previews.delete(id);
    return typeof shot.dataUrl === "string" ? { dataUrl: shot.dataUrl, expiresAt: requested + 5000 } : null;
  }
  function position(win: BrowserWindow, rect: Rectangle) {
    if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) throw Error("窗口区域无效");
    const factor = win.webContents.getZoomFactor();
    const bounds = win.getContentBounds();
    const box = { x: Math.round(rect.x * factor), y: Math.round(rect.y * factor), width: Math.round(rect.width * factor), height: Math.round(rect.height * factor) };
    if (box.x < 0 || box.y < 30 || box.width < 80 || box.height < 60 || box.x + box.width > bounds.width + 1 || box.y + box.height > bounds.height + 1) throw Error("请让窗口完整显示在画布内");
    box.x += bounds.x; box.y += bounds.y;
    const work = workspaceDisplayRect(electron.screen.getDisplayMatching(box), win.isFullScreen());
    if (box.x < work.x || box.y < work.y || box.x + box.width > work.x + work.width || box.y + box.height > work.y + work.height) throw Error("请将工作区移入同一显示器");
    return electron.screen.dipToScreenRect(win, box);
  }
  function clientPixels(scale: number) {
    return (r: Rectangle) => {
      if (!r || ![r.x,r.y,r.width,r.height].every(n=>Number.isFinite(n) && Math.abs(n) <= 65536) || r.width <= 0 || r.height <= 0)
        throw Error("窗口区域无效");
      return { x: Math.round(r.x * scale), y: Math.round(r.y * scale),
        width: Math.max(1, Math.round((r.x+r.width)*scale) - Math.round(r.x*scale)), height: Math.max(1, Math.round((r.y+r.height)*scale) - Math.round(r.y*scale)) };
    };
  }
  function pixelRadius(scale: number, radius?: number) {
    return radius && Number.isFinite(radius) ? Math.max(0, Math.min(48, Math.round(radius * scale))) : 0;
  }
  function panFrame(input: unknown, scale: number, bounds: Rectangle, factor: number) {
    if (!input || typeof input !== "object") return;
    const { dx, dy, areas, blockers, viewport, marquee, markerOnly, scale: ratio } = input as {
      scale?: number;
      dx: number; dy: number; areas?: Rectangle[]; blockers: (Rectangle & { radius?: number })[];
      viewport?: Rectangle; marquee?: Rectangle; markerOnly?: boolean;
    };
    if ((ratio !== undefined && (!Number.isFinite(ratio) || ratio < 1 / 64 || ratio > 64)) ||
      ![dx, dy].every(v => Number.isFinite(v) && Math.abs(v * scale) < 65536) ||
      !Array.isArray(blockers) || blockers.length > 128 ||
      (areas && (!Array.isArray(areas) || !areas.length || areas.length > 96 || areas.some(r => !r ||
        r.x < -1 || r.y < 29 || r.x + r.width > bounds.width / factor + 1 || r.y + r.height > bounds.height / factor + 1))))
      return;
    const convert = clientPixels(scale);
    return { dx: Math.round(dx * scale), dy: Math.round(dy * scale), factor: ratio && Math.round(ratio * 65536),
      areas: areas?.map(convert), markerOnly: markerOnly === true,
      blockers: blockers.map(r => ({ ...convert(r), radius: pixelRadius(scale, r.radius) })),
      marquee: marquee && convert(marquee),
      viewport: viewport && convert(viewport), stroke: Math.max(1, Math.round(2 * scale)) };
  }
  function canvasItems(s: Session, input: unknown, bounds: Rectangle, factor: number, scale: number) {
    if (!Array.isArray(input) || input.length > 256) throw Error("窗口布局无效");
    const convert = clientPixels(scale);
    const seen = new Set<string>();
    return (input as CanvasItem[]).filter(item => {
      if (!item || !s.objects.has(item.id) || seen.has(item.id)) return false;
      seen.add(item.id); return true;
    }).map(item => {
      const {rect, clip} = item;
      const holes = item.occlusions ?? [];
      if (!Array.isArray(holes) || holes.length > 256 || clip.x < Math.max(-1,rect.x-1) || clip.y < Math.max(29,rect.y-1) ||
        clip.x+clip.width > Math.min(bounds.width/factor+1,rect.x+rect.width+1) ||
        clip.y+clip.height > Math.min(bounds.height/factor+1,rect.y+rect.height+1)) throw Error("画布可见区域无效");
      const size = item.contentSize;
      if (size && ![size.width,size.height].every(n => Number.isFinite(n) && n >= 1 && n*scale <= 32767))
        throw Error("窗口内容尺寸无效");
      return { objectId:item.id, rect:convert(rect), clip:convert(clip),
        occlusions:holes.map(hole => ({ ...convert(hole), radius: pixelRadius(scale, hole.radius) })),
        selectionMark: item.selectionMark === true || undefined,
        overviewControls: item.mirror && item.overviewControls === true || undefined,
        outline: item.selected && !item.maximized ? Math.max(1, Math.round(2 * scale)) : undefined,
        waypoint: item.mirror === true && typeof item.waypoint === "string" ? item.waypoint.slice(0, 180) : undefined,
        radius: pixelRadius(scale, item.radius), controls: item.controls && convert(item.controls), moving: item.moving === true,
        oversized: item.oversized === true && (rect.width > bounds.width / factor - 3 ||
          rect.height > bounds.height / factor - Math.max(clip.y, 29) - 3),
        content: size && { width: Math.round(size.width*scale), height: Math.round(size.height*scale) },
        mirror:item.mirror === true, maximized:item.maximized === true, caption:item.caption === true,
        minimap:item.minimap === true,
        dimmed:item.mirror === true && item.dimmed === true,
        zoomPreview:item.mirror === true && item.zoomPreview === true };
    });
  }
  if (enabled) {
    electron.protocol.registerSchemesAsPrivileged([{ scheme: canvasScheme,
      privileges: { standard: true, secure: true, stream: true } }]);
    void electron.app.whenReady().then(() => electron.protocol.handle(canvasScheme, request => {
      const s = current;
      if (!s || s.closing || s.win.isDestroyed() || performance.now() >= s.expires) return new Response(null, { status: 404 });
      return s.media.serve(request);
    }));
    electron.ipcMain.handle(channel + "-media-drop", async (event, sessionId, files: unknown) => {
      const s = current;
      if (!s || sessionId !== s.lease.sessionId || checkSender(event, s.core) !== s.win) throw Error("桌面会话已变更");
      usable(s);
      if (!Array.isArray(files) || files.length > 256 || files.some(file => typeof file !== "string")) throw Error("文件列表无效");
      return s.media.admit(files);
    });
  }
  if (enabled) electron.ipcMain.handle(channel, async (event, action: string, sessionId?: string, arg?: unknown, rect?: Rectangle) => {
    const core = current?.core ?? await options.getCore();
    const win = checkSender(event, core);
    if (action === "available") return true;
    if (action === "open") { const version = generation; return enqueue(() => open(win, core, version)); }
    const s = current;
    if (!s || s.lease.sessionId !== sessionId || s.win !== win) throw Error("桌面会话已变更");
    if (action === "close") return close(sessionId, arg === "library");
    // Restoring the library can trigger a last resize before the renderer unmounts.
    // Never forward presentation updates to a helper returning its windows.
    if (s.closing && action === "syncWindows") return { unavailable: [] };
    if (s.closing && (action === "watchDrops" || action === "watchZoom" || action === "autoCollect")) return;
    usable(s);
    if (action === "readLayout") return readLayout(layoutFile);
    if (action === "saveLayout") return saveWorkspaceLayout(layoutFile, arg, () => usable(s));
    if (action === "mediaSource" && typeof arg === "string") return s.media.source(arg);
    if (action === "previewWindow") return previewWindow(s, arg, rect);
    if (action === "targetIcon") {
      s.icons ??= createTargetIcons(readLocal<Target[]>(targetFile, []), fingerprint, async target => {
        usable(s);
        if (target.kind === "application") {
          const icon = await electron.app.getFileIcon(target.path, { size: "normal" });
          return icon.isEmpty() ? null : icon.toDataURL();
        }
        // Chromium can return a drive icon for folders and a blank page for .lnk.
        const reply = await s.helper.request("targetIcon", { path: target.path }, 2200);
        return typeof reply.png === "string" ? "data:image/png;base64," + reply.png : null;
      });
      const icon = await s.icons.get(arg);
      return current === s && !s.closing && performance.now() < s.expires ? icon : null;
    }
    if (action === "syncWindows") {
      const data = arg as { items?: unknown; thumbnails?: unknown; pan?: unknown };
      const thumbnails = Array.isArray(arg) ? [] : data?.thumbnails;
      if (!Array.isArray(thumbnails) || thumbnails.length > 32) throw Error("小地图窗口数量无效");
      try {
        // One scale for every surface in this frame. The helper reads the client
        // origin at presentation time, including when the host itself is moving.
        const bounds = s.win.getContentBounds(), factor = s.win.webContents.getZoomFactor();
        const scale = factor * electron.screen.getDisplayMatching(bounds).scaleFactor;
        const result = await s.helper.request("syncCanvas", { clientRelative: true,
          pan: panFrame(data.pan, scale, bounds, factor),
          items: canvasItems(s, Array.isArray(arg) ? arg : data.items, bounds, factor, scale),
          thumbnails: canvasItems(s, thumbnails, bounds, factor, scale) });
        s.hostFrame = result.hostFrame as Session["hostFrame"];
        delete result.hostFrame;
        if (s.softwareCompositing) result.softwareCompositing = true;
        return result;
      } catch (cause) {
        if (s.closing) return { unavailable: [] };
        throw cause;
      }
    }
    if (action === "watchZoom") {
      if (arg == null) return observe(s, action, { enabled: false });
      const { x, y, width, height } = arg as Rectangle;
      const bounds = win.getContentBounds();
      const factor = win.webContents.getZoomFactor();
      if (![x,y,width,height].every(Number.isFinite) || x < -1 || y < 29 || width <= 0 || height <= 0 ||
          x+width > bounds.width/factor+1 || y+height > bounds.height/factor+1) throw Error("画布可见区域无效");
      const scale = factor * electron.screen.getDisplayMatching(bounds).scaleFactor;
      return observe(s, action, { enabled: true, rect: { x:Math.round(x*scale), y:Math.round(y*scale),
        width:Math.round((x+width)*scale)-Math.round(x*scale), height:Math.round((y+height)*scale)-Math.round(y*scale) } });
    }
    if (action === "autoCollect") {
      if (typeof arg !== "boolean") throw Error("自动收录状态无效");
      s.autoCollect = arg;
      await observe(s, action, { enabled: arg });
      return;
    }
    if (action === "watchDrops") {
      await observe(s, action, { theme: arg, enabled: !!arg && typeof arg === "object" });
      return;
    }
    if (action === "setFullscreen") {
      if (typeof arg !== "boolean") throw Error("全屏状态无效");
      if (arg) s.usedFullscreen = true;
      return setWorkspaceFullscreen(win, arg, enabled => observe(s, "fullscreen", { enabled }));
    }
    if (action === "closeWindow") {
      if (typeof arg !== "string" || !s.objects.has(arg)) throw Error("请先选取窗口");
      await s.helper.request("closeWindow", { objectId: arg });
      return;
    }
    if (action === "collectedTargets") {
      if (!Array.isArray(arg) || arg.length > 256 || arg.some(id => typeof id !== "string")) throw Error("窗口列表无效");
      const objectIds = new Set(arg.filter(id => s.objects.has(id)));
      if (!objectIds.size) return [];
      const result = await s.helper.request("collectedTargets", { objectIds: [...objectIds] }, 10000);
      usable(s);
      const items = Array.isArray(result.windows) ? result.windows.filter(item => objectIds.has(item?.objectId)) : [];
      return [...await registerChoiceTargets(s, items)].map(([id, target]) => ({ id, target }));
    }
    if (action === "windowTarget") {
      if (typeof arg !== "string" || !s.objects.has(arg)) throw Error("请先选取窗口");
      const result = await s.helper.request("windowTarget", { objectId: arg });
      const target = result.target as { kind: string; path: string } | null;
      if (!s.objects.has(arg) || !target || !["application", "folder"].includes(target.kind)) return null;
      const { id, kind, label } = await registerTarget(s, target.kind, target.path);
      return { id, kind, label };
    }
    if (action === "launchTarget" || action === "launchGroupWindow" || action === "duplicateWindow") {
      if (typeof arg !== "string") throw Error("启动目标无效");
      if (action === "duplicateWindow" && !s.objects.has(arg)) throw Error("请先选取窗口");
      s.launches ??= new Set();
      if (s.launches.has(arg)) throw Error("该应用正在启动");
      if (s.launches.size >= 8) throw Error("正在启动多个应用，请稍后再试");
      s.launches.add(arg);
      try {
        if (action === "duplicateWindow") {
          const reply = await s.helper.request("duplicateWindow", { objectId: arg }, 18000);
          const item = reply.window as { objectId?: string } | null;
          if (!item?.objectId || s.objects.has(item.objectId)) return null;
          return (await registerChoices(s, { windows: [item] }))[0] ?? null;
        }
        const target = readLocal<Target[]>(targetFile, []).find(t => t.id === arg);
        if (!target || await fingerprint(target.path, target.kind) !== target.fingerprint) throw Error("启动目标已变更，请重新选择");
        usable(s);
        const reply = await s.helper.request("launch", { kind:target.kind, path:target.path, groupWindow:action === "launchGroupWindow" }, 18000);
        usable(s);
        const item = reply.window as { objectId:string; title:string; app:string; instanceKey?:string; iconPng?:string;
        contentSize?: { width:number; height:number }; caption?: { inset:number; width:number; height:number; top?:number; right?:number } } | null;
        if (!item?.objectId) return null;
        s.objects.set(item.objectId,item.app);
        return { id:item.objectId, title:item.title, app:item.app, instanceKey:item.instanceKey, contentSize:item.contentSize ?? undefined,
          caption:item.caption ?? undefined, icon:windowIcon(item.iconPng), target:{ id:target.id, label:target.label, kind:target.kind } };
      } finally { s.launches.delete(arg); }
    }
    if (s.busy) throw Error("请先完成当前窗口操作");
    s.busy = true;
    try {
      if (action === "pickWindows") return await choose(s, "pick", arg);
      if (action === "reconnectWindows") return await choose(s, "reconnect", arg);
      if (action === "receiveWindow") return (await choose(s, "drag", arg))[0] ?? null;
      if (action === "returnToCanvas") return await park(s);
      if (action === "pickTarget") {
        const target = arg as { kind?: string; theme?: unknown } | null;
        return await pickTarget(s, target?.kind ?? "", target?.theme);
      }
      if (action === "enterPair") {
        if (!Array.isArray(arg) || arg.length !== 2 || !arg[0] || !arg[1] || arg[0].id === arg[1].id ||
          !arg.every(item => /^explorer(?:\.exe)?$/i.test(s.objects.get(item?.id) ?? ""))) {
          throw Error("请先选取两扇资源管理器窗口");
        }
        const items = arg.map(item => ({ objectId: item.id, rect: position(win, item.rect) }));
        await park(s); usable(s);
        const result = await s.helper.request("pair", { items });
        usable(s);
        s.working = items.map(item => item.objectId);
        return result.state === "working" ? "已进入并排工作" : "点击并排窗口开始操作";
      }
      if (action === "focusWindow" && typeof arg === "string") {
        if (!s.objects.has(arg)) return "";
        try {
          const result = await s.helper.request("focusCanvas", { objectId:arg });
          return result.focused ? "已进入窗口" : "点击窗口开始操作";
        } catch (cause) {
          if (s.closing || !s.objects.has(arg) || (cause instanceof Error && cause.message === "window-disconnected")) return "";
          throw cause;
        }
      }
      if (typeof arg !== "string" || !s.objects.has(arg)) throw Error("请先选取窗口");
      if (action === "enterWindow" && rect) {
        await park(s); usable(s);
        const result = await s.helper.request("present", { objectId: arg, rect: position(win, rect) });
        usable(s);
        s.working = [arg];
        return result.state === "working" ? "已进入窗口" : "点击对齐的窗口开始操作";
      }
      if (action === "releaseWindow") {
        s.releasing = arg;
        try { remember(s.outcomes, await s.helper.request("release", { objectId: arg })); }
        finally { s.releasing = undefined; }
        s.objects.delete(arg);
        s.previews.delete(arg);
        s.working = s.working.filter(id => id !== arg);
        return;
      }
      throw Error("未知的工作区操作");
    } finally { s.busy = false; }
  });
  return {
    enabled,
    coreEnvironment: enabled ? { MANGOO_DESKTOP_CONTROL_TOKEN: token, MANGOO_DESKTOP_OWNER_ID: identity(store), MANGOO_DESKTOP_HELPER_READY: "1" } : {},
    close, invalidate,
    setKeepAcrylicWhenInactive(value: boolean) {
      if (value === keepAcrylicWhenInactive) return;
      keepAcrylicWhenInactive = value;
      if (current && !current.closing) syncAcrylic(current);
    },
    isActive: () => !!current?.restoreWindow,
    refresh: () => current ? renew(current) : Promise.resolve(),
    returnToCanvas: () => { const s = current; if (s?.working.length && !s.busy) void park(s).catch(() => { if (!s.closing) invalidate(); }); },
    reconcileReceipts: (core: Core) => enqueue(() => reconcile(core))
  };
}
