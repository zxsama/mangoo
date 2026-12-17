import { useState } from "react";
import { createRoot } from "react-dom/client";
import { OverlayProvider, LiquidGlassLayer } from "@mangoo/web/plugin-host";
import { DesktopStore, InfiniteDesktopWorkspace } from "@mangoo/plugin-infinite-desktop/web";
import { WorkspaceMediaProvider } from "../src/web/mediaView";
import { installMediaFixture } from "./media-fixture.mjs";
import "../../../apps/web/src/styles.css";
import "../../../apps/web/src/design/overlays/overlay.css";

import { DesktopPanel } from "../src/panel";
const mode = new URLSearchParams(location.search).get("mode");
const media = mode === "media" ? installMediaFixture() : { libraryUuid: null };
const fixture = (window.fixture = {
  saved: JSON.parse(sessionStorage.getItem("layout") || "null"),
  calls: [],
  choices: [],
  received: null,
  cancelTarget: false,
  saveError: false,
  readError: false,
  event: null,
  surfaces: [],
  captures: 0,
  unavailable: [],
  nextWindow: null,
  managerReads: 0,
});
let nextTarget = 0;
const bridge = {
  autoCollect: async enabled => { fixture.collecting = enabled; },
  readLayout: async () => {
    if (fixture.readError) throw new Error("读取失败");
    return fixture.saved;
  },
  saveLayout: async (value) => {
    if (fixture.saveError) throw new Error("写入失败");
    fixture.saved = value;
    sessionStorage.setItem("layout", JSON.stringify(value));
  },
  pickWindows: async (layoutKeys) => {
    fixture.layoutKeys = layoutKeys;
    if (fixture.waitForPick) await new Promise(resolve => { fixture.finishPick = resolve; });
    return fixture.choices;
  },
  collectedTargets: async ids => {
    fixture.pendingTargets = ids;
    return new Promise(resolve => { fixture.finishTargets = resolve; });
  },
  receiveWindow: async () => fixture.received,
  pickTarget: async (kind) => {
    if (fixture.cancelTarget) return null;
    const id = kind + "-" + ++nextTarget;
    return { id, kind, label: id, detail: "示例目录" };
  },
  launchTarget: async (id, batch) => {
    fixture.calls.push(["launch", id]);
    if (fixture.folderLaunches) {
      fixture.folderLaunches.push([id, batch]);
      const number = fixture.folderLaunches.length;
      if (number === 1) await new Promise(resolve => { fixture.finishLaunch = resolve; });
      return {id:"shell"+number, title:"同名项目", app:"explorer", instanceKey:String(number).repeat(64)};
    }
    if (batch && fixture.groupTargets) return { id:"new-" + id, app:id, title:id };
    if (fixture.deferLaunch) await new Promise(resolve => { fixture.finishLaunch = resolve; });
    return fixture.nextWindow;
  },
  enterWindow: async (id, rect) => {
    fixture.calls.push(["enter", id, rect]);
    return "已进入窗口";
  },
  enterPair: async (items) => {
    fixture.calls.push(["pair", items]);
    return "已进入并排工作";
  },
  focusWindow: async (id) => {
    fixture.calls.push(["focus", id]);
    return "已进入窗口";
  },
  returnToCanvas: async () => {
    fixture.calls.push(["return"]);
  },
  releaseWindow: async (id) => {
    fixture.calls.push(["release", id]);
    if (fixture.failedRelease === id) throw new Error("原窗口暂时忙碌");
  },
  previewWindow: async () => { fixture.captures++; return null; },
  onZoomWheel: listener => {
    fixture.zoomWheel = listener;
    return () => { fixture.zoomWheel = null; };
  },
  onChange: (fn) => {
    fixture.event = fn;
    return () => {
      fixture.event = null;
    };
  },
};

if (mode === "tiles") {
  const artwork = document.createElement("canvas");
  artwork.width = artwork.height = 32;
  const context = artwork.getContext("2d");
  context.fillStyle = "#4a9add";
  context.fillRect(2, 2, 28, 28);
  bridge.targetIcon = async id => id === "offline" ? null : artwork.toDataURL();
}
if (mode === "restore" || mode === "media") {
  fixture.fullscreen = false;
  bridge.setFullscreen = async value => fixture.fullscreen = value;
  bridge.watchDrops = async enabled => { fixture.watching = enabled; };
  bridge.reconnectWindows = async keys => {
    fixture.reconnected = keys;
    return keys.filter(key => key.startsWith("a")).map(instanceKey =>
      ({ id: "resumed", title: "评审", app: "viewer", instanceKey }));
  };
}
if (mode === "composite" || mode === "caption")
  bridge.reconnectWindows = async keys => keys.map((instanceKey, index) =>
    ({ id: "app" + index, title: "原窗 " + index, app: "tool", instanceKey,
      caption: mode === "caption" ? { inset: index ? 30 : 0, width: 138, height: 32 } : undefined }));
if (mode === "caption") {
  bridge.windowTarget = async id => fixture.groupTargets ? { id, kind:"application", label:id } : null;
  bridge.duplicateWindow = async id => {
    fixture.calls.push(["duplicate", id]);
    if (fixture.deferLaunch) await new Promise(resolve => { fixture.finishLaunch = resolve; });
    return fixture.nextWindow;
  };
  bridge.closeWindow = async id => { fixture.calls.push(["close", id]); };
}
if (mode === "surfaces" || mode === "restore" || mode === "composite" || mode === "caption")
  bridge.syncWindows = async (items, thumbnails, pan) => {
    fixture.surfaces.push(items);
    fixture.thumbnails = thumbnails ?? [];
    fixture.pan = pan;
    if (fixture.present) await fixture.present(items, fixture.thumbnails);
    const pending = items.filter(item => item.id === fixture.pendingWindow).map(item => item.id);
    const mirrored = items.filter(item => item.mirror || pending.includes(item.id) || fixture.forceMirror === item.id).map(item => item.id);
    const placeholders = mirrored.filter(id => id === fixture.blockedPreview);
    return { unavailable: fixture.unavailable, mirrored, pending, placeholders, miniatures: fixture.visiblePreviews,
      panning: !!(fixture.panSupported && pan && !pan.markerOnly),
      tracking: !!(fixture.panSupported && pan?.viewport),
      marquee: !!(fixture.panSupported && pan?.marquee),
      softwareCompositing: fixture.software };
  };
if (mode === "manager")
  window.fetch = async () => {
    fixture.managerReads++;
    return new Response(
      JSON.stringify({
        pendingCount: fixture.managerReads === 1 ? 1 : 0,
        lastRelease: {
          outcomes: [
            { status: "restored" },
            { status: "restored" },
            { status: "exited" },
            { status: "left-in-windows" },
            { status: "position-unconfirmed" },
          ],
        },
      }),
      { headers: { "content-type": "application/json" } },
    );
  };

const store = new DesktopStore(bridge);
function Workspace() {
  const [target, setTarget] = useState(null);
  if (mode === "manager") return <DesktopPanel enabled={false} />;
  return (
    <div
      className="app-shell"
      style={{
        height: "100%",
        gridTemplateAreas: "none",
        gridTemplateColumns: "minmax(0,1fr)",
        gridTemplateRows: "var(--shell-titlebar-height) minmax(0,1fr)",
      }}
    >
      <header className="shell-titlebar shell-titlebar-center">
        <div className="host-workspace-titlebar">
          <span />
          <div className="host-workspace-titlebar-slot" ref={setTarget} />
          <span />
        </div>
      </header>
      <WorkspaceMediaProvider {...media}>
        <InfiniteDesktopWorkspace store={store} titlebarTarget={target}
          libraryWindow={mode === "composite" ? <div className="host-library-window">资料库</div> : undefined} />
      </WorkspaceMediaProvider>
    </div>
  );
}
createRoot(document.getElementById("root")).render(
  <OverlayProvider>
    <LiquidGlassLayer>
      <Workspace />
    </LiquidGlassLayer>
  </OverlayProvider>,
);
