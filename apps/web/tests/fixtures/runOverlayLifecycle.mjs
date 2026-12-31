import { app } from "electron";
import { createRendererWindow } from "./rendererWindow.mjs";

app.commandLine.appendSwitch("disable-gpu");

const fixtureUrl = process.argv[2];
const stateExpression = `({
  result: window.__overlayLifecycleResult ?? null,
  inputRequest: window.__overlayLifecycleInputRequest ?? null
})`;

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function dispatchNativeInput(window, request) {
  if (request.type === "viewport") {
    window.setContentSize(request.width, request.height);
    window.webContents.setZoomFactor(request.zoom);
  } else if (request.type === "window-hidden-cycle") {
    window.hide();
    await window.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: false });
    await delay(180);
    window.showInactive();
    await window.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  } else if (request.type === "cdp-key") {
    const key = request.keyCode;
    const windowsVirtualKeyCode = { Tab: 9, Enter: 13, Escape: 27 }[key];
    await window.webContents.debugger.sendCommand("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode, text: key === "Enter" ? "\r" : "" });
    await window.webContents.debugger.sendCommand("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode });
  } else if (request.type === "key") {
    window.webContents.sendInputEvent({
      type: "keyDown",
      keyCode: request.keyCode,
      modifiers: request.modifiers ?? []
    });
    window.webContents.sendInputEvent({
      type: "keyUp",
      keyCode: request.keyCode,
      modifiers: request.modifiers ?? []
    });
  } else if (request.type === "mouse-click" || request.type === "mouse-double-click") {
    window.webContents.sendInputEvent({ type: "mouseMove", x: request.x, y: request.y });
    const clicks = request.type === "mouse-double-click" ? 2 : 1;
    for (let clickCount = 1; clickCount <= clicks; clickCount++) {
      const point = { button: "left", clickCount, x: request.x, y: request.y };
      window.webContents.sendInputEvent({ type: "mouseDown", ...point });
      await delay(16);
      window.webContents.sendInputEvent({ type: "mouseUp", ...point });
    }
  } else if (request.type === "mouse-drag") {
    window.webContents.sendInputEvent({ type: "mouseMove", x: request.x, y: request.y });
    window.webContents.sendInputEvent({ type: "mouseDown", button: "left", clickCount: 1, x: request.x, y: request.y });
    await delay(30);
    const move = { type: "mouseMove", modifiers: request.modifiers ?? [] };
    if (request.midpoint) {
      window.webContents.sendInputEvent({ ...move, x: request.midpoint.x, y: request.midpoint.y });
      await delay(30);
    }
    window.webContents.sendInputEvent({ ...move, x: request.endX, y: request.endY });
    await delay(30);
    window.webContents.sendInputEvent({ type: "mouseUp", button: "left", clickCount: 1, x: request.endX, y: request.endY });
  } else if (request.type === "mouse-move") {
    window.webContents.sendInputEvent({ type: "mouseMove", x: request.x, y: request.y });
  } else {
    throw new Error(`unknown overlay lifecycle input request: ${request.type}`);
  }
  await delay(30);
  await window.webContents.executeJavaScript(
    `window.__overlayLifecycleInputResponseId = ${JSON.stringify(request.id)}`,
    true
  );
}

async function main() {
  await app.whenReady();
  const window = await createRendererWindow({
    width: 800,
    height: 600,
    webPreferences: {
      contextIsolation: true,
      sandbox: true
    }
  });

  await window.loadURL(fixtureUrl);
  await delay(100);
  const followup = new URL(fixtureUrl).searchParams.get("followup");
  const deadline = Date.now() + (followup !== null ? 140_000 : 30_000);
  let result = null;
  let handledInputId = 0;
  while (Date.now() < deadline && result === null) {
    const state = await window.webContents.executeJavaScript(stateExpression, true);
    result = state.result;
    if (state.inputRequest && state.inputRequest.id !== handledInputId) {
      await dispatchNativeInput(window, state.inputRequest);
      handledInputId = state.inputRequest.id;
    }
    if (result === null) {
      await delay(25);
    }
  }

  if (result === null) {
    const context = await window.webContents.executeJavaScript(`({
      progress: window.__overlayLifecycleProgress,
      input: window.__overlayLifecycleInputRequest,
      responseId: window.__overlayLifecycleInputResponseId,
      focus: document.activeElement?.getAttribute("aria-label") || document.activeElement?.className
    })`, true);
    result = { ok: false, error: `overlay lifecycle fixture timed out: ${JSON.stringify(context)}` };
  }
  process.stdout.write(`OVERLAY_LIFECYCLE_RESULT:${JSON.stringify(result)}\n`, () => {
    window.destroy();
    app.exit(0);
  });
}

main().catch((error) => {
  process.stdout.write(`OVERLAY_LIFECYCLE_RESULT:${JSON.stringify({
    ok: false,
    error: error instanceof Error ? error.stack ?? error.message : String(error)
  })}\n`, () => app.exit(0));
});
