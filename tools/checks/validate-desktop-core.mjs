import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const root = process.cwd();

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exitCode = 1;
}

function read(relativePath) {
  return readFileSync(path.join(root, relativePath), "utf8");
}

function readOptional(relativePath) {
  const absolutePath = path.join(root, relativePath);
  return existsSync(absolutePath) ? readFileSync(absolutePath, "utf8") : "";
}

function functionBody(source, signature) {
  const start = source.indexOf(signature);
  if (start === -1) {
    return null;
  }

  const openBrace = source.indexOf("{", start);
  if (openBrace === -1) {
    return null;
  }

  let depth = 0;
  for (let index = openBrace; index < source.length; index += 1) {
    const char = source[index];
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openBrace + 1, index);
      }
    }
  }

  return null;
}

const main = read("apps/desktop/src/main.ts");
const session = read("apps/desktop/src/core-session.ts");
const processFile = read("apps/desktop/src/core-process.ts");
const lifecycleQueue = read("apps/desktop/src/core-lifecycle-queue.ts");
const libraryLoadState = read("apps/desktop/src/library-load-state.ts");
const preload = read("apps/desktop/src/preload.cjs");
const notificationIpc = readOptional("apps/desktop/src/notification-ipc.ts");
const notificationRuntime = readOptional("apps/desktop/src/notification-runtime.ts");
const notificationCoreTransition = readOptional("apps/desktop/src/notification-core-transition.ts");
const notificationShutdown = readOptional("apps/desktop/src/notification-shutdown.ts");
const notificationChannels = readOptional("apps/desktop/src/notification-ipc-channels.cjs");
const notificationStore = readOptional("apps/desktop/src/notification-store.ts");
const desktopIpcPermissions = readOptional("apps/desktop/src/desktop-ipc-permissions.ts");
const secondaryWindowOpening = readOptional("apps/desktop/src/secondary-window-opening.ts");
const notificationContract = readOptional("packages/notification-contract/src/index.ts");
const coreMain = read("crates/core/src/main.rs");
const desktopLogger = read("apps/desktop/src/desktop-logger.ts");
const webDesktopBridge = read("apps/web/src/core/desktop.ts");
const webMain = read("apps/web/src/main.tsx");
const secondaryReveal = read("apps/desktop/src/secondary-window-reveal.ts");
const desktopPackage = read("apps/desktop/package.json");
const productRuntime = read("apps/desktop/src/product-runtime.ts");
const packageDesktop = read("tools/build/package-desktop.mjs");
const desktopIconBuilder = read("tools/build/generate-desktop-icon.mjs");
const rootPackage = read("package.json");
const devRunner = read("tools/dev/run-dev.mjs");
const prodRunner = read("tools/dev/run-prod.mjs");
const managedLibraryHarness = read("tools/dev/managed-library-harness.mjs");
const managedLibraryBench = read("tools/bench/managed-library-lifecycle-bench.mjs");
const migratedHostHarnesses = [
  [read("tools/bench/browsing/real-load-test.mts"), "real-load harness"],
  [read("tools/bench/browsing/real-hot-loop-test.mts"), "real-hot-loop harness"],
  [read("tools/bench/browsing/desktop-interaction-test.mjs"), "desktop interaction harness"],
  [read("tools/bench/browsing/large-library-desktop-sweep.mjs"), "Benchmark sweep harness"],
  [read("tests/visual/desktop-ui-regression.mjs"), "desktop visual harness"],
  [read("tests/visual/desktop-ui-exhaustive-interaction-sweep.mjs"), "desktop interaction sweep"],
  [managedLibraryBench, "managed Library lifecycle benchmark"]
];

for (const value of [
  "startCoreProcess",
  "waitForCoreHealth",
  "createCoreSession",
  "AUTO_CORE_STARTUP_MAX_ATTEMPTS",
  "shouldRetryAutoCoreStartup",
  "handleDesktopStartupFailure",
  "CoreLifecycleQueue",
  "coreLifecycleQueue.enqueue",
  "coreLifecycleQueue.shutdown",
  "additionalArguments",
  "--mangoo-core-url=",
  "--mangoo-session-token=",
  "before-quit"
]) {
  if (!main.includes(value)) {
    fail(`desktop main missing ${value}`);
  }
}

for (const value of ["baseUrl", "bindAddress", "hostDbPath", "librariesDir", "sessionToken", "MANGOO_CORE_ADDR"]) {
  if (!session.includes(value)) {
    fail(`core session missing ${value}`);
  }
}
if (session.includes("47321")) {
  fail("desktop core session must not default Electron-owned Core to fixed 127.0.0.1:47321");
}
for (const value of [
  "MANGOO_CORE_EXTERNAL",
  "MANGOO_CORE_URL is required when MANGOO_CORE_EXTERNAL=1",
  "MANGOO_SESSION_TOKEN is required when MANGOO_CORE_EXTERNAL=1",
  "normalizeLoopbackHost",
  "Unsupported Core host",
  "MANGOO_CORE_ADDR and MANGOO_CORE_URL must point to the same host/port",
  "isLoopbackOrIpLiteral"
]) {
  if (!session.includes(value)) {
    fail(`core session missing local/external endpoint guardrail: ${value}`);
  }
}

for (const value of [
  "MANGOO_CORE_EXTERNAL",
  "MANGOO_HOST_DB_PATH",
  "MANGOO_LIBRARIES_DIR",
  "MANGOO_CORE_ADDR",
  "MANGOO_SESSION_TOKEN",
  "MANGOO_ALLOWED_ORIGIN",
  "health",
  "x-mangoo-session",
  "windowsHide",
  "repoRoot"
]) {
  if (!processFile.includes(value)) {
    fail(`core process orchestration missing ${value}`);
  }
}
const cargoRunCoreLaunchPattern =
  /spawn\(\s*[\s\S]*?,\s*\[\s*["']run["']\s*,\s*["']-p["']\s*,\s*["']mangoo-core["']\s*\]/;
if (cargoRunCoreLaunchPattern.test(processFile)) {
  fail("desktop internal Core launch must not use cargo run because it rewrites the Windows debug exe");
}
for (const value of ["coreBinaryPath", "target", "debug", "mangoo-core.exe", "fs.existsSync"]) {
  if (!processFile.includes(value)) {
    fail(`core process must spawn the prebuilt internal Core binary directly: ${value}`);
  }
}
for (const value of ["taskkill", "/T", "/F", "stopCoreProcessTree"]) {
  if (!processFile.includes(value)) {
    fail(`core process cleanup missing ${value}`);
  }
}
for (const value of ["MANGOO_CORE_BINARY", "path.resolve(configuredBinary)"]) {
  if (!processFile.includes(value)) {
    fail(`core process orchestration missing packaged binary path contract: ${value}`);
  }
}
for (const value of ["MANGOO_SERVE_WEB", "packagedRendererOrigin"]) {
  if (!session.includes(value)) {
    fail(`core session missing packaged renderer origin contract: ${value}`);
  }
}

for (const value of ["contextBridge", "coreUrl", "sessionToken", "notifyShellReady", 'ipcRenderer.invoke("mangoo:shell-ready")']) {
  if (!preload.includes(value)) {
    fail(`preload bridge missing ${value}`);
  }
}

for (const value of [
  "notifySecondaryWindowReady",
  'ipcRenderer.invoke("mangoo:secondary-window-ready", role)'
]) {
  if (!preload.includes(value)) {
    fail(`preload bridge missing secondary renderer-ready contract: ${value}`);
  }
}

for (const value of [
  "openPluginsWindow",
  "closePluginsWindow",
  'ipcRenderer.invoke("mangoo:open-plugins-window")',
  'ipcRenderer.invoke("mangoo:close-plugins-window")'
]) {
  if (!preload.includes(value)) {
    fail(`preload bridge missing Plugins secondary-window contract: ${value}`);
  }
}

for (const value of [
  'type SecondaryWindowRole = "settings" | "plugins" | "notifications"',
  "SECONDARY_WINDOW_CONFIGS",
  "secondaryWindows",
  "secondaryWindowReadiness",
  "SECONDARY_WINDOW_READY_TIMEOUT_MS",
  'route: "#/settings"',
  'route: "#/plugins"',
  'route: "#/notifications"',
  'ipcMain.handle("mangoo:open-plugins-window"',
  'ipcMain.handle("mangoo:close-plugins-window"',
  'ipcMain.handle(NOTIFICATION_IPC_CHANNELS.openWindow',
  'ipcMain.handle(NOTIFICATION_IPC_CHANNELS.closeWindow',
  'ipcMain.handle("mangoo:secondary-window-ready"',
  "openSecondaryWindow",
  "closeSecondaryWindow",
  "closeAllSecondaryWindows"
]) {
  if (!main.includes(value)) {
    fail(`desktop secondary-window lifecycle missing ${value}`);
  }
}

const openSecondaryWindowBody = functionBody(main, "function openSecondaryWindow(role: SecondaryWindowRole): Promise<void>");
const createSecondaryWindowBody = functionBody(main, "async function createSecondaryWindow(");
const focusSecondaryWindowBody = functionBody(main, "function focusExistingSecondaryWindow(role: SecondaryWindowRole): boolean");
if (!openSecondaryWindowBody || !createSecondaryWindowBody || !focusSecondaryWindowBody) {
  fail("desktop must centralize Settings/Plugins/Notifications creation in openSecondaryWindow");
} else {
  for (const value of ["secondaryWindowOpenings.run", "await ensureCoreReady()", "focusExistingSecondaryWindow(role)", "createSecondaryWindow("]) {
    if (!openSecondaryWindowBody.includes(value)) {
      fail(`shared secondary window opening must preserve single-flight and post-Core recheck: ${value}`);
    }
  }
  for (const value of [
    "existing.isMinimized()",
    "existing.restore()",
    "readiness?.windowId === existing.id",
    "!readiness.revealState.settled",
    "existing.focus()"
  ]) {
    if (!focusSecondaryWindowBody.includes(value)) {
      fail(`shared secondary window focus must preserve existing-window behavior: ${value}`);
    }
  }
  for (const value of [
    "parent",
    "modal: false",
    'backgroundMaterial: "acrylic"',
    "opacity: 0",
    "frame: false",
    "secondaryWindows[role] = window",
    "revealState: createSecondaryWindowRevealState",
    "readiness.revealState.nativeReady = true",
    "SECONDARY_WINDOW_READY_TIMEOUT_MS",
    'window.once("ready-to-show"',
    "revealSecondaryWindowWhenReady(role, window)",
    "--mangoo-window=${role}",
    "config.route"
  ]) {
    if (!createSecondaryWindowBody.includes(value)) {
      fail(`shared secondary window must preserve the Settings lifecycle/material contract: ${value}`);
    }
  }
  for (const value of ["did-fail-load", "render-process-gone", "destroyFailedSecondaryWindow", "processLogSubscriptions.clearTarget", "readiness.revealState.settle(false)"]) {
    if (!main.includes(value)) {
      fail(`failed secondary windows must release role state and subscriptions: ${value}`);
    }
  }
  for (const value of ["class SecondaryWindowOpeningCoordinator", "this.openings", "token", "finally", "clear(role: Role, token: symbol)"]) {
    if (!secondaryWindowOpening.includes(value)) {
      fail(`secondary window opening coordinator missing ${value}`);
    }
  }
}

for (const value of [
  "notificationDatabasePath(userDataDir())",
  "createNotificationStore",
  "createNotificationService",
  "NotificationRuntime",
  "attachNotificationServiceForSession",
  "quiesceNotificationRuntime",
  "restoreNotificationsAfterFailedCoreStop",
  "runRecoverableNotificationShutdown",
  "closeNotificationRuntime",
  "closeNotifications: closeNotificationRuntime"
]) {
  if (!main.includes(value)) {
    fail(`desktop notification lifecycle missing ${value}`);
  }
}
if (!notificationStore.includes('"notifications.sqlite"')) {
  fail("desktop notification store must use the global notifications.sqlite path");
}

for (const value of [
  "windowIntent",
  "focusMedia",
  "focusMediaRequested",
  "compact",
  "history",
  "cancel",
  "retry",
  "reportError",
  "thumbnailSummary",
  "logsPage",
  "logsSubscribe",
  "logsUnsubscribe",
  "logsClear",
  "rendererLogs",
  "changed",
  "logsChanged"
]) {
  if (!notificationChannels.includes(value)) {
    fail(`central notification IPC channel table missing ${value}`);
  }
}

for (const value of [
  "canAccessNotificationIpc",
  "parseNotificationHistoryQuery",
  "parseNotificationAction",
  "parseRendererErrorReport",
  "parseThumbnailCacheSummary",
  "parseProcessLogFilter",
  "parseNotificationWindowIntent",
  "parseMediaFocusRequest",
  "parseRendererLogEntries",
  "LatestValueBroadcastQueue",
  "ProcessLogIpcSubscriptions"
]) {
  if (!notificationIpc.includes(value)) {
    fail(`notification IPC boundary missing ${value}`);
  }
}

for (const value of ["class NotificationRuntime", "start()", "attachLibrary", "detachLibrary", "close()"] ) {
  if (!notificationRuntime.includes(value)) {
    fail(`notification runtime missing ${value}`);
  }
}
for (const value of [
  "runNotificationSafeCoreTransition",
  "await options.detachNotifications()",
  "await options.stopOldCore()",
  "await options.startHealthyCore()",
  "await options.commitActiveLibrary(session)",
  "await options.attachNotifications(session)"
]) {
  if (!notificationCoreTransition.includes(value)) {
    fail(`notification-safe Core transition missing ${value}`);
  }
}
if (main.includes("scheduleNotificationServiceAttach")) {
  fail("notification attachment must stay inside the serialized Core lifecycle transaction");
}
if (!main.includes("runNotificationSafeCoreTransition")) {
  fail("desktop Core replacement must use the notification-safe transition boundary");
}

for (const value of [
  "getCompactSnapshot",
  "listHistory",
  "cancel",
  "retry",
  "reportError",
  "publishThumbnailSummary",
  "onChanged",
  "getHistoryFacets",
  "getLogs",
  "exportLogs",
  "snapshotAndSubscribeLogs",
  "clearLogs",
  "emitRendererLogs"
]) {
  if (!preload.includes(value)) {
    fail(`preload notification bridge missing ${value}`);
  }
  if (!notificationContract.includes(value)) {
    fail(`typed Web notification bridge missing ${value}`);
  }
}
for (const value of [
  "NOTIFICATION_IPC_CHANNELS.historyFacets",
  "NOTIFICATION_IPC_CHANNELS.logsExport",
  "dialog.showSaveDialog",
  "processLogBuffer.snapshot"
]) {
  if (!main.includes(value)) {
    fail(`desktop notification history/export boundary missing ${value}`);
  }
}
if (!preload.includes("notifications: notificationsBridge") ||
    !webDesktopBridge.includes("notifications?: DesktopNotificationsBridge")) {
  fail("preload and Web bridge must expose one nested notifications surface");
}
if (!webDesktopBridge.includes('from "@mangoo/notification-contract"') ||
    !notificationContract.includes("interface NotificationIpcBridge") ||
    notificationContract.includes("onLogs")) {
  fail("Desktop and Web must share the tokenized type-only notification IPC contract");
}
for (const value of [
  "subscriptionId",
  "ProcessLogSubscriptionStart",
  "ProcessLogSubscriptionEvent",
  "parseProcessLogSubscriptionId",
  "clearTarget"
]) {
  if (!notificationIpc.includes(value) && !notificationContract.includes(value)) {
    fail(`tokenized process log IPC missing ${value}`);
  }
}
if (preload.includes("onLogs:") ||
    !preload.includes("logsUnsubscribe, id") ||
    !preload.includes('windowRole === "notifications"')) {
  fail("preload must use one tokenized log protocol and a role-scoped notifications bridge");
}
for (const value of [
  "subscribeNotificationWindowIntent",
  "onNotificationWindowIntent",
  "onFocusMedia",
  "focusMedia"
]) {
  if (!preload.includes(value)) {
    fail(`notification drill-down preload bridge missing ${value}`);
  }
}
for (const value of [
  "NOTIFICATION_IPC_CHANNELS.windowIntent",
  "NOTIFICATION_IPC_CHANNELS.focusMedia",
  "NOTIFICATION_IPC_CHANNELS.focusMediaRequested",
  "coreLogHandlerForSession"
]) {
  if (!main.includes(value)) {
    fail(`notification drill-down Main integration missing ${value}`);
  }
}
for (const value of [
  "canAccessDesktopIpc",
  "PRIVILEGED_WINDOW_ROLES",
  '"mangoo:pick-new-library-path"',
  '"mangoo:shell-open-path"',
  '"mangoo:open-plugin-external-link"'
]) {
  if (!desktopIpcPermissions.includes(value)) {
    fail(`desktop sender-role allowlist missing ${value}`);
  }
}
for (const channel of [
  "mangoo:retry-library-load",
  "mangoo:pick-new-library-path",
  "mangoo:shell-reveal-path",
  "mangoo:shell-open-path",
  "mangoo:open-plugin-external-link"
]) {
  if (!main.includes(`requireDesktopIpcAccess(event, "${channel}")`)) {
    fail(`desktop Main must authorize the real sender before ${channel}`);
  }
}
const pluginExternalLink = read("apps/desktop/src/plugin-external-link.ts");
for (const value of ["parsePluginExternalLinkInput", "client.resolvePluginExternalLink", "sessionToken: session.sessionToken", "onAuthorizationOpened", "!app.isPackaged"]) {
  if (!main.includes(value)) fail(`Desktop plugin external-link Host authority missing ${value}`);
}
for (const value of ["Object.keys(record).length !== 3", "link.id !== request.id", "link.kind !== request.kind", "link.expiresAt <= Date.now()", "isSafePluginExternalUrl", "options.isCurrent"]) {
  if (!pluginExternalLink.includes(value)) fail(`Desktop exact plugin external-link boundary missing ${value}`);
}
for (const source of [main, preload, desktopIpcPermissions]) {
  if (/mangoo:open-external-authorization-url|mangoo:open-entra-app-registration-page/.test(source)) fail("Desktop must not expose retired raw authorization or vendor-specific help IPC");
}
for (const value of [
  "await options.quiesceNotifications()",
  "await options.stopCore()",
  "await options.restoreNotifications()",
  "await options.closeNotifications()"
]) {
  if (!notificationShutdown.includes(value)) {
    fail(`recoverable notification shutdown missing ${value}`);
  }
}
if (preload.includes('require("./notification-ipc-channels.cjs")') ||
    !desktopPackage.includes("channels+'\\\\n'+preload")) {
  fail("sandboxed preload must bundle the centralized notification channels without a local require");
}

if (!webMain.includes('windowRole === "notifications"') ||
    !webMain.includes('import("./features/notifications/NotificationWindow")')) {
  fail("web entry must lazily route the standalone NotificationWindow");
}

if (/from\s+["']node:fs["']|require\(["']node:fs["']\)/.test(webDesktopBridge)) {
  fail("Web notification bridge must not import node:fs");
}

if (main.includes('window.once("ready-to-show", () => window.show())')) {
  fail("secondary windows must not reveal from ready-to-show before renderer/native warm-up readiness");
}
for (const value of [
  "const secondaryWindowPositions",
  "restoreSecondaryWindowPositions(state.secondaryWindows)",
  "const position = resolveSecondaryWindowPosition(role, parent, config)",
  "x: position.x",
  "y: position.y",
  "rememberSecondaryWindowPosition(role, window)",
  "secondaryWindows: readSecondaryWindowPositions(parsed.secondaryWindows)"
]) {
  if (!main.includes(value)) {
    fail(`secondary windows must restore and persist their desktop position: ${value}`);
  }
}
for (const value of [
  'ipcMain.handle("mangoo:secondary-window-ready", async (event, role: unknown)',
  "isSecondaryWindowRole(role)",
  "windowForIpcEvent(event)",
  "secondaryWindows[role] !== window",
  "readiness.revealState.rendererReady = true",
  "return readiness.revealState.result"
]) {
  if (!main.includes(value)) {
    fail(`secondary renderer-ready IPC must stay role/sender isolated: ${value}`);
  }
}
const revealSecondaryWindowBody = functionBody(
  main,
  "function revealSecondaryWindowWhenReady("
);
if (
  !revealSecondaryWindowBody ||
  !revealSecondaryWindowBody.includes("readiness.revealState.beginWarmup()") ||
  !revealSecondaryWindowBody.includes("warmSecondaryWindowNativeHost(role, window, readiness, warmupToken)")
) {
  fail("secondary reveal gate must start one cancellable native opacity warm-up after native+renderer readiness");
}

const warmSecondaryWindowBody = functionBody(
  main,
  "async function warmSecondaryWindowNativeHost("
);
const invisibleShowIndex = warmSecondaryWindowBody?.indexOf("window.showInactive()") ?? -1;
const warmupWaitIndex =
  warmSecondaryWindowBody?.indexOf("await waitForSecondaryNativeWindowWarmup(") ?? -1;
const nativeRevealTimestampIndex =
  warmSecondaryWindowBody?.indexOf("readiness.nativeWindowRevealedAt = Date.now()") ?? -1;
const nativeRevealIndex =
  warmSecondaryWindowBody?.indexOf("revealSecondaryNativeWindow(") ?? -1;
if (
  !warmSecondaryWindowBody ||
  invisibleShowIndex < 0 ||
  warmupWaitIndex <= invisibleShowIndex ||
  nativeRevealTimestampIndex <= warmupWaitIndex ||
  nativeRevealIndex <= nativeRevealTimestampIndex ||
  !warmSecondaryWindowBody.includes("waitForRendererFrame(window)") ||
  !warmSecondaryWindowBody.includes("NATIVE_WINDOW_WARMUP_MS") ||
  !warmSecondaryWindowBody.includes("fallback: false") ||
  warmSecondaryWindowBody.includes("window.setOpacity(1)")
) {
  fail("secondary reveal must show at opacity zero, finish native warm-up, then reveal through the shared helper");
}

if (
  !/export const NATIVE_WINDOW_WARMUP_MS = 100;/.test(secondaryReveal) ||
  !secondaryReveal.includes("state.cancellation") ||
  !secondaryReveal.includes("clearTimeout(timer)") ||
  !secondaryReveal.includes("state.isWarmupCurrent(token)")
) {
  fail("secondary native window warm-up must be a cancellable 100ms hold with stale-token protection");
}

const revealNativeWindowBody = functionBody(
  secondaryReveal,
  "export function revealSecondaryNativeWindow<"
);
const opacityRevealIndex = revealNativeWindowBody?.indexOf("window.setOpacity(1)") ?? -1;
const settleRevealIndex = revealNativeWindowBody?.indexOf("state.settle(result)") ?? -1;
const focusRevealIndex = revealNativeWindowBody?.indexOf("window.focus()") ?? -1;
if (
  !revealNativeWindowBody ||
  opacityRevealIndex < 0 ||
  settleRevealIndex <= opacityRevealIndex ||
  focusRevealIndex <= settleRevealIndex ||
  (secondaryReveal.match(/window\.setOpacity\(1\)/g) ?? []).length !== 1
) {
  fail("secondary native reveal must set opacity once before settling ready IPC and focusing");
}

const forceSecondaryWindowBody = functionBody(
  main,
  "function forceSecondaryWindowReveal("
);
if (
  !forceSecondaryWindowBody ||
  !forceSecondaryWindowBody.includes("clearSecondaryWindowReadyFallback(role, window.id)") ||
  !forceSecondaryWindowBody.includes("if (!window.isVisible()) window.showInactive()") ||
  !forceSecondaryWindowBody.includes("fallback: true") ||
  !forceSecondaryWindowBody.includes("revealSecondaryNativeWindow(")
) {
  fail("secondary fallback must show, restore opacity, settle ready IPC, and focus through the shared reveal helper");
}

if (
  main.includes("compositionPromise") ||
  main.includes("revealWaiters") ||
  main.includes("resolveSecondaryWindowRevealWaiters")
) {
  fail("secondary ready IPC must not split completion between composition promises and reveal waiters");
}

if (!main.includes("readiness.revealState.settle(false)")) {
  fail("closing a secondary window must resolve ready IPC false and cancel warm-up");
}

if (!main.includes("BrowserWindow.fromWebContents(event.sender)")) {
  fail("window-control IPC must target the invoking BrowserWindow instead of hard-coding the main window");
}
for (const legacyMainWindowControl of [
  "mainWindow?.minimize()",
  "mainWindow?.close()",
  "mainWindow?.isMaximized()",
  "mainWindow?.getBounds()"
]) {
  if (main.includes(legacyMainWindowControl)) {
    fail(`secondary windows must not route controls through mainWindow: ${legacyMainWindowControl}`);
  }
}

const clipboardWrite = functionBody(main, 'ipcMain.handle("mangoo:clipboard-write-text"');
if (!clipboardWrite?.includes("await clipboard.writeText(text)")) {
  fail("desktop copyText must wait for the clipboard write before reporting success");
}

for (const script of ['"typecheck"', '"test"']) {
  if (!desktopPackage.includes(script)) fail(`desktop package missing ${script} script`);
}
if (desktopPackage.includes("vite --host")) {
  fail("desktop package dev script must not start Vite directly; use root dev runner");
}
if (!JSON.parse(desktopPackage).scripts.prebuild.includes("node ../../tools/build/generate-desktop-icon.mjs")) {
  fail("desktop prebuild must generate its development and packaged icons");
}
if (!rootPackage.includes('"check:desktop"')) {
  fail("root package missing check:desktop script");
}
if (!rootPackage.includes('"dev"')) {
  fail("root package missing dev script");
}

for (const value of ['"apps", "web"', '"vite", "bin", "vite.js"', "@mangoo/desktop", "MANGOO_WEB_URL", "MANGOO_HOST_DB_PATH", "MANGOO_LIBRARIES_DIR", "electron", "resolveWebDevUrl", "waitForMangooWebServer", "shell: false"]) {
  if (!devRunner.includes(value)) {
    fail(`dev runner missing ${value}`);
  }
}
for (const value of ["--port", "5173", "--strictPort"]) {
  if (!devRunner.includes(value)) {
    fail(`dev runner must start Vite with explicit ${value}`);
  }
}
for (const value of ["MANGOO_CORE_EXTERNAL", "findCargoCommand", "cargo", "build", "-p", "mangoo-core"]) {
  if (!devRunner.includes(value)) {
    fail(`dev runner must build internal Core before Electron startup: ${value}`);
  }
}
const internalBuild = devRunner.indexOf('if (process.env.MANGOO_CORE_EXTERNAL !== "1")');
const coreStartupTask = devRunner.indexOf("startupTasks.push(", internalBuild);
const coreBuild = devRunner.indexOf(
  'await runAsync(findCargoCommand(), ["build", "-p", "mangoo-core", ...(releaseCore ? ["--release"] : [])], { env: rustEnv })'
);
const buildsReady = devRunner.indexOf("await Promise.all(startupTasks)");
const electronStart = devRunner.indexOf("spawnChild(electronCommand(), electronArgs)");
if (!(internalBuild >= 0 && coreStartupTask > internalBuild && coreBuild > coreStartupTask &&
      buildsReady > coreBuild && electronStart > buildsReady)) {
  fail("dev runner must await the internal cargo build -p mangoo-core startup task before launching Electron");
}
if (!/build-bundled-plugins\.mjs"\s*,\s*"--release-profile"/.test(prodRunner)) {
  fail("local production runner must build optimized Providers without invoking formal release credential validation");
}
for (const forbidden of ["ensureMangooPreview", "vite preview", "electron.cmd", "MANGOO_WEB_URL: previewUrl"]) {
  if (prodRunner.includes(forbidden)) {
    fail(`production runner must not retain preview/dev runtime dependency: ${forbidden}`);
  }
}
for (const retiredPreviewPath of ["tools/dev/prod-preview.mjs", "tools/dev/prod-preview.test.mjs"]) {
  if (existsSync(path.join(root, retiredPreviewPath))) {
    fail(`retired production preview helper must be removed: ${retiredPreviewPath}`);
  }
}
for (const value of ["import.meta.dirname", "desktop-release", "win-unpacked", "Mangoo.exe", "detached: true", "desktop.unref()", "shell: false", "missingOutputs()", "desktop package is incomplete"]) {
  if (!prodRunner.includes(value)) {
    fail(`production runner missing packaged executable launch contract: ${value}`);
  }
}
for (const value of ["electron-builder", "Platform.WINDOWS", 'createTarget(["dir"])', "electronDist", "extraResources", "mangoo-core.exe", "core/bundled-plugins", "readInventory", "inventory.plugins.flatMap", "assertCoreTrust", "apps", "web", "dist", "icon.ico"]) {
  if (!packageDesktop.includes(value)) {
    fail(`desktop packager missing ${value}`);
  }
}
for (const value of ["favicon.svg", "icon.png", "icon.ico", "sharp"]) {
  if (!desktopIconBuilder.includes(value)) {
    fail(`desktop icon generator missing ${value}`);
  }
}
for (const value of ["MANGOO_APP_USER_MODEL_ID", "MANGOO_CORE_BINARY", "MANGOO_SERVE_WEB", "MANGOO_WEB_DIR", "MANGOO_PARENT_PID", "applicationIdentity", "windowIconPath", "mainWindowSkipsTaskbarDuringBootstrap", "rendererUrlForSession", "withDefaultHostStorage"]) {
  if (!productRuntime.includes(value)) {
    fail(`packaged desktop runtime missing ${value}`);
  }
}
for (const value of ["MANGOO_PARENT_PID", "wait_for_windows_parent_exit", "OpenProcess", "SYNCHRONIZE_ACCESS", "WaitForSingleObject"]) {
  if (!coreMain.includes(value)) {
    fail(`Core parent-process watchdog missing ${value}`);
  }
}
for (const value of ["isPackagedWindowsGuiProcess", "mangoo.exe", "process.stdout?.isTTY", "desktopConsole"]) {
  if (!desktopLogger.includes(value)) {
    fail(`desktop logger missing packaged no-console guard: ${value}`);
  }
}
for (const value of ["configurePackagedRuntime", "app.setName", "app.setAppUserModelId", "app.requestSingleInstanceLock", "windowIconPath", "mainWindowSkipsTaskbarDuringBootstrap", "rendererUrlForSession"]) {
  if (!main.includes(value)) {
    fail(`desktop main missing packaged application identity/runtime contract: ${value}`);
  }
}
if ((main.match(/\.\.\.\(windowIcon \? \{ icon: windowIcon \} : \{\}\)/g) ?? []).length !== 2) {
  fail("main and secondary BrowserWindows must omit the icon option when the development icon is absent");
}
for (const [source, label] of [[devRunner, "dev runner"], [prodRunner, "prod runner"]]) {
  for (const marker of [
    'const hostDir = path.join(dataDir, "mangoo", "host")',
    'process.env.MANGOO_HOST_DB_PATH ?? path.join(hostDir, "host.sqlite")',
    'process.env.MANGOO_LIBRARIES_DIR ?? path.join(hostDir, "libraries")',
    '--user-data-dir=${path.resolve(process.env.MANGOO_ELECTRON_USER_DATA_DIR)}'
  ]) {
    if (!source.includes(marker)) fail(`${label} must preserve branded storage and explicit overrides: ${marker}`);
  }
}
for (const value of ["electron-builder", "esbuild", "sharp"]) {
  if (!rootPackage.includes(`\"${value}\"`)) {
    fail(`root package missing desktop packaging dependency ${value}`);
  }
}
if (!rootPackage.includes('"build:desktop-package"') || !rootPackage.includes("build-bundled-plugins.mjs --release-profile") || !rootPackage.includes("cargo build --release -p mangoo-core")) {
  fail("build:desktop-package must build release Core, Providers, Web, and Desktop before packaging");
}
for (const value of [
  "crates/syncthing-provider/src",
  "bundled-plugins",
  "crates/core/build.rs",
  "assertCoreTrust",
  "externalArtifacts",
  "assertSelectedInventory",
  "readInventory"
]) {
  if (!prodRunner.includes(value)) {
    fail(`production runner cache/output validation missing ${value}`);
  }
}

for (const [name, source] of [["production runner", prodRunner], ["desktop packager", packageDesktop]]) {
  if (["mangoo-onedrive-provider", "com.mangoo.onedrive", "crates/onedrive-provider"].some((marker) => source.includes(marker))) fail(`${name} must use the explicit generic plugin inventory`);
}

// Core is started from exactly two call sites: the initial cold-start/retry
// loop and the shared healthy-replacement helper used by target and recovery
// transactions. Any other count means a stray/duplicate startup path snuck in.
const executableMain = main.replace(/\/\*[\s\S]*?\*\//g, "");
const startCoreCalls = [...executableMain.matchAll(/\bstartCoreProcess\(/g)].length;
if (startCoreCalls !== 1) {
  fail(
    `desktop main must start the long-lived Core Host from exactly one call site; found ${startCoreCalls} calls`
  );
}
if (processFile.includes('process.stdout.write("[core stdout] ")') || processFile.includes('process.stderr.write("[core stderr] ")')) {
  fail("Core output must use the line-based desktop logger path without duplicate raw chunk console writes");
}
const lifecycleEnqueueCalls = [...main.matchAll(/coreLifecycleQueue\.enqueue\(/g)].length;
if (lifecycleEnqueueCalls < 2) {
  fail("desktop Host startup/retry lifecycle operations must enter the shared Core lifecycle queue");
}
for (const forbidden of ["libraries.json", "sessionForDbPath(", "restartCoreForLibrary(", 'ipcMain.handle("mangoo:open-library"', 'ipcMain.handle("mangoo:pick-library-file"']) {
  if (executableMain.includes(forbidden)) fail(`desktop Host must not retain legacy Library product path: ${forbidden}`);
}
for (const [source, label] of [[processFile, "desktop Core process"], [devRunner, "dev runner"], [prodRunner, "prod runner"]]) {
  if (source.includes("MANGOO_DB_PATH")) fail(`${label} must not retain the retired single-Library MANGOO_DB_PATH input`);
}
for (const [source, label] of migratedHostHarnesses) {
  if (source.includes("MANGOO_DB_PATH")) fail(`${label} must not retain the retired single-Library MANGOO_DB_PATH input`);
  if (!source.includes("managedLibraryHostEnv")) fail(`${label} must launch through the shared managed Library Host environment`);
}
for (const marker of ["MANGOO_HOST_DB_PATH", "MANGOO_LIBRARIES_DIR", "createAndActivateManagedLibrary", "addExistingMediaRoot"]) {
  if (!managedLibraryHarness.includes(marker)) fail(`managed Library harness missing ${marker}`);
}
for (const value of ["publish(phase", "snapshot()", "this.current = phase"]) {
  if (!libraryLoadState.includes(value)) {
    fail(`desktop library phase state must persist recovery errors across renderer reload: ${value}`);
  }
}
for (const value of [
  'ipcMain.handle("mangoo:get-library-load-phase"',
  'ipcMain.handle("mangoo:retry-library-load"',
  "await ensureCoreReady()",
  "attachNotificationServiceForSession(currentSession, generation, signal)"
]) {
  if (!main.includes(value)) {
    fail(`desktop library retry/reload recovery missing ${value}`);
  }
}
if (!main.includes("ensureCoreReady")) {
  fail("desktop main must centralize Core startup outside createWindow");
}
if (!main.includes("coreReadyPromise")) {
  fail("desktop main must coalesce concurrent Core startup with coreReadyPromise");
}
if (!main.includes("pendingCoreProcess")) {
  fail("desktop main must track pending Core process for app quit cleanup");
}
if (!main.includes("waitForCoreHealth(session.baseUrl, session.sessionToken,")) {
  fail("desktop main must pass session token to health wait");
}
if (!lifecycleQueue.includes("this.active?.controller.abort()") || !lifecycleQueue.includes("this.pending.splice(0)")) {
  fail("Core lifecycle queue must cancel active work and discard queued work on shutdown");
}
if (!lifecycleQueue.includes("this.shutdownRequested || this.closed")) {
  fail("Core lifecycle queue must reject work after shutdown begins");
}
for (const value of ["beginGeneration()", "isCurrentGeneration(", "this.generation += 1"]) {
  if (!lifecycleQueue.includes(value)) {
    fail(`Core lifecycle queue must expose generation fencing: ${value}`);
  }
}
const ensureCoreReadyBody = functionBody(main, "async function ensureCoreReady(): Promise<CoreSession>");
const currentHealthyCoreSessionBody = functionBody(
  main,
  "async function currentHealthyCoreSession(signal: AbortSignal): Promise<CoreSession | null>"
);
const startCoreSessionBody = functionBody(
  main,
  "async function startCoreSession(signal: AbortSignal, generation: number): Promise<CoreSession>"
);
if (!ensureCoreReadyBody) {
  fail("desktop main must keep ensureCoreReady as an async CoreSession function");
} else {
  if (!ensureCoreReadyBody.includes("return coreReadyPromise")) {
    fail("desktop main must return shared Core startup promise to concurrent callers");
  }
  for (const value of ["currentHealthyCoreSession(signal)", "coreLifecycleQueue.beginGeneration()", "clearReadyPromise"]) {
    if (!ensureCoreReadyBody.includes(value)) {
      fail(`desktop ensureCoreReady must recheck queued Core state before starting: ${value}`);
    }
  }
}
if (!currentHealthyCoreSessionBody) {
  fail("desktop main must recheck queued Core handles and health before starting");
} else {
  for (const value of [
    "const handle = coreProcess",
    "const session = coreSession",
    "coreLifecycleQueue.currentGeneration",
    "await waitForCoreHealth(",
    "coreProcess !== handle",
    "coreSession !== session"
  ]) {
    if (!currentHealthyCoreSessionBody.includes(value)) {
      fail(`desktop queued Core reuse must recheck state at execution time: ${value}`);
    }
  }
}
if (!startCoreSessionBody) {
  fail("desktop main must isolate Core startup in startCoreSession");
} else {
  if (!startCoreSessionBody.includes("shouldRetryAutoCoreStartup()")) {
    fail("desktop main must retry only auto-selected internal Core startup failures");
  }
  if (!startCoreSessionBody.includes("AUTO_CORE_STARTUP_MAX_ATTEMPTS")) {
    fail("desktop main must bound auto Core startup retries");
  }
  if (!startCoreSessionBody.includes("[mangoo] Core startup attempt")) {
    fail("desktop main must log Core startup retry/failure attempts clearly");
  }
  if (startCoreSessionBody.includes("coreSession = await createCoreSession")) {
    fail("desktop main must not cache coreSession before Core health succeeds");
  }
  const healthIndex = startCoreSessionBody.indexOf("await waitForCoreHealth");
  const sessionPublishIndex = startCoreSessionBody.indexOf("coreSession = session");
  if (healthIndex === -1 || sessionPublishIndex === -1 || sessionPublishIndex < healthIndex) {
    fail("desktop main must publish coreSession only after Core health succeeds");
  }
  const processPublishIndex = startCoreSessionBody.indexOf("coreProcess = pendingProcess");
  if (healthIndex === -1 || processPublishIndex === -1 || processPublishIndex < healthIndex) {
    fail("desktop main must publish coreProcess only after Core health succeeds");
  }
  const generationFenceIndex = startCoreSessionBody.lastIndexOf(
    "assertCurrentCoreGeneration(generation, signal)",
    processPublishIndex
  );
  if (generationFenceIndex === -1 || generationFenceIndex > processPublishIndex) {
    fail("desktop main must compare lifecycle generation immediately before publishing a started Core");
  }
  if (!startCoreSessionBody.includes("catch") || !startCoreSessionBody.includes("coreReadyPromise = null")) {
    fail("desktop main must clear pending Core startup state on failure");
  }
  if (!startCoreSessionBody.includes("await stopPendingCoreProcess()")) {
    fail("desktop main must stop spawned Core process on startup failure");
  }
  if (!startCoreSessionBody.includes("pendingCoreProcess = pendingProcess")) {
    fail("desktop main must publish pending Core process for quit cleanup during startup");
  }
  if (!startCoreSessionBody.includes("pendingCoreProcess = null")) {
    fail("desktop main must clear pending Core process after startup settles");
  }
  if (!startCoreSessionBody.includes("assertCurrentCoreGeneration(generation, signal)")) {
    fail("desktop main must fence Core startup commits by lifecycle generation");
  }
  if (!startCoreSessionBody.includes("cleanupFailed") || !startCoreSessionBody.includes("retaining process for retry")) {
    fail("desktop main must retain a pending Core process when cleanup fails before retrying startup");
  }
}
const shouldRetryBody = functionBody(main, "function shouldRetryAutoCoreStartup(): boolean");
if (!shouldRetryBody) {
  fail("desktop main must expose a helper for auto Core startup retry eligibility");
} else {
  for (const value of ["MANGOO_CORE_EXTERNAL", "MANGOO_CORE_ADDR", "MANGOO_CORE_URL"]) {
    if (!shouldRetryBody.includes(value)) {
      fail(`auto Core startup retry eligibility must preserve explicit/external setting: ${value}`);
    }
  }
}

const createWindowBody = functionBody(main, "async function createWindow(): Promise<void>");
if (!createWindowBody) {
  fail("desktop main must keep createWindow as an async function");
} else {
  const loadUrlIndex = createWindowBody.indexOf("await window.loadURL(rendererUrl)");
  if (loadUrlIndex === -1) {
    fail("desktop createWindow must load the configured renderer URL");
  } else if (/const\s+rendererUrl[\s\S]*?;\s*armShellReadyFailureFallback\(window\);\s*try\s*\{\s*await\s+window\.loadURL\(rendererUrl\)/.test(createWindowBody)) {
    fail("desktop shell-ready failure fallback must not start before renderer loadURL has had a chance to run");
  }
  if (!/await\s+window\.loadURL\(rendererUrl\);[\s\S]*?armShellReadyFailureFallback\(window\)/.test(createWindowBody)) {
    fail("desktop shell-ready failure fallback must be armed after renderer loadURL completes");
  }
}

const shellReadyHandlerBody = functionBody(main, 'ipcMain.handle("mangoo:shell-ready", async (event) =>');
if (!shellReadyHandlerBody) {
  fail("desktop main must handle the shell-ready IPC handshake");
} else {
  const clearIndex = shellReadyHandlerBody.indexOf("clearShellReadyFailureFallback()");
  const revealIndex = shellReadyHandlerBody.indexOf("revealMainWindowForShellReady(window)");
  if (clearIndex === -1 || revealIndex === -1 || clearIndex > revealIndex) {
    fail("desktop shell-ready IPC must clear the failure fallback before waiting for ready-to-show reveal");
  }
}

const shellReadyRevealBody = functionBody(
  main,
  "async function revealMainWindowForShellReady(window: BrowserWindow): Promise<boolean>"
);
if (!shellReadyRevealBody) {
  fail("desktop main must keep revealMainWindowForShellReady as an inspectable helper");
} else {
  if (
    shellReadyRevealBody.includes("mainWindowReadyToShow") ||
    shellReadyRevealBody.includes("waitForRendererPaint: true") ||
    shellReadyRevealBody.includes("waitForRendererFrame") ||
    shellReadyRevealBody.includes("executeJavaScript")
  ) {
    fail(
      "desktop shell-ready reveal must not wait on renderer readiness or renderer paint because the renderer is awaiting the shell-ready IPC response"
    );
  }
}

const armShellReadyFailureFallbackBody = functionBody(main, "function armShellReadyFailureFallback(window: BrowserWindow)");
if (!armShellReadyFailureFallbackBody) {
  fail("desktop main must keep armShellReadyFailureFallback as an inspectable helper");
} else if (!armShellReadyFailureFallbackBody.includes("shellReadyRevealPromise")) {
  fail("desktop shell-ready failure fallback must not arm while a shell-ready reveal is already pending");
}

if (!main.includes(".catch(handleDesktopStartupFailure)")) {
  fail("desktop main must catch app startup failures instead of leaving unhandled rejections");
}
const startupFailureBody = functionBody(main, "function handleDesktopStartupFailure(error: unknown): void");
if (!startupFailureBody) {
  fail("desktop main must centralize startup failure handling");
} else {
  if (!startupFailureBody.includes("console.error") && !startupFailureBody.includes("desktopLogger.error")) {
    fail("desktop startup failure handler must log the failure clearly");
  }
  if (!startupFailureBody.includes("requestDesktopShutdown(1)")) {
    fail("desktop startup failure handler must exit predictably with a non-zero status");
  }
}
const shutdownBody = functionBody(main, "function requestDesktopShutdown(exitCode: number): void");
if (!shutdownBody) {
  fail("desktop main must centralize asynchronous Core shutdown and logger close");
} else {
  if (!shutdownBody.includes("stopCore: stopDesktopCoreProcesses")) {
    fail("desktop shutdown must await pending and active Core process termination");
  }
  if (!shutdownBody.includes("await desktopLogger.close()")) {
    fail("desktop shutdown must close the desktop logger after Core termination");
  }
  if (!shutdownBody.includes("app.exit(exitCode)")) {
    fail("desktop shutdown must exit with the requested status after cleanup");
  }
}
for (const [signature, required] of [
  ["async function stopPendingCoreProcess(): Promise<void>", "stopCoreProcessHandleAndClear"],
  ["async function stopDesktopCoreProcesses(): Promise<void>", "stopCoreProcessesBeforeReplacement"]
]) {
  const body = functionBody(main, signature);
  if (!body || !body.includes(required)) {
    fail(`desktop main must use ${required} for retry-safe Core cleanup`);
  }
}
const beforeQuitBody = functionBody(main, 'app.on("before-quit", (event) =>');
if (!beforeQuitBody) {
  fail("desktop main must handle before-quit cleanup");
} else if (!beforeQuitBody.includes("requestDesktopShutdown(0)")) {
  fail("desktop main must stop and await Core processes on before-quit");
}

if (!process.exitCode) {
  console.log("PASS: desktop core orchestration boundaries");
}
