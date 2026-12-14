import assert from "node:assert/strict";
import path from "node:path";
import { writeFile } from "node:fs/promises";

const edge = side => `[role="separator"][data-reading-edge="${side}"]`;

// Runs inside the normal desktop acceptance workflow, with its isolated library
// and live Markdown / HTML / Office notes. Widths below are CSS pixels.
export async function verifyNotebookReadingLayout({ browser, cdp, wait, selectNote, dir }) {
  const history = {};
  const measure = () => browser(`(() => {
    const box = selector => document.querySelector(selector).getBoundingClientRect();
    const page = box('.notebook-writing'), host = box('.notebook-document');
    return { width: page.width, host: host.width, leftGutter: page.left - host.left,
      rightGutter: host.right - page.right, titleLeft: box('.notebook-title').left,
      breadcrumbLeft: box('.notebook-breadcrumb').left, announcedWidths:
        [...document.querySelectorAll('[role=separator][data-reading-edge]')].map(el => Number(el.getAttribute('aria-valuenow'))) };
  })()`);
  async function record(label, expected) {
    history[label] = await wait(async () => {
      const row = await measure();
      if (Math.abs(row.width - expected) <= 1 && Math.abs(row.leftGutter - row.rightGutter) <= 2) return row;
    }, `reading width / ${label} / ${expected}px`, 5000);
    const row = history[label];
    assert.ok(row.announcedWidths.length === 2 && row.announcedWidths.every(value => Math.abs(value - row.width) <= 1),
      `Both width handles announce the displayed width in ${label}: ${JSON.stringify(row)}`);
    assert.ok(Math.abs(row.titleLeft - row.breadcrumbLeft) <= 2, `Title and breadcrumb diverged in ${label}: ${JSON.stringify(row)}`);
  }
  const viewport = (width, height) => cdp.send("Emulation.setDeviceMetricsOverride", {
    width, height, deviceScaleFactor: 1, mobile: false,
  });
  async function point(side) {
    const hit = await browser(`(() => {
      const handle = document.querySelector(${JSON.stringify(edge(side))});
      if (!handle) return null;
      const r = handle.getBoundingClientRect(), x = r.left + r.width / 2;
      for (const fraction of [.45, .3, .7, .5]) {
        const y = r.top + r.height * fraction;
        if (r.width > 0 && r.height > 0 && handle.contains(document.elementFromPoint(x, y))) return { x, y };
      }
      return null;
    })()`);
    assert.ok(hit, `${side} reading-width handle must receive pointer input`);
    return hit;
  }
  const mouse = (type, position, extra) => cdp.send("Input.dispatchMouseEvent", { type, ...position, ...extra });
  async function drag(side, stops, { modifiers = 0, cancel = false } = {}) {
    const start = await point(side);
    const initial = (await measure()).width;
    let position = start;
    await mouse("mouseMoved", start);
    await mouse("mousePressed", start, { button: "left", buttons: 1, clickCount: 1, modifiers });
    try {
      for (const [requested, shown, label] of stops) {
        position = { x: start.x + (side === "right" ? 1 : -1) * (requested - initial) / 2, y: start.y };
        await mouse("mouseMoved", position, { button: "left", buttons: 1, modifiers });
        await record(label, shown);
      }
      if (cancel) await press("Escape", 27);
    } finally { await mouse("mouseReleased", position, { button: "left", clickCount: 1, modifiers }); }
  }
  async function press(key, windowsVirtualKeyCode, modifiers = 0) {
    const options = { key, code: key, windowsVirtualKeyCode, modifiers };
    await cdp.send("Input.dispatchKeyEvent", { ...options, type: "keyDown" });
    await cdp.send("Input.dispatchKeyEvent", { ...options, type: "keyUp" });
  }
  async function focus(side) {
    assert.ok(await browser(`(() => {
      const handle = document.querySelector(${JSON.stringify(edge(side))});
      handle.focus();
      return handle.tabIndex >= 0 && document.activeElement === handle;
    })()`), "Keyboard-reachable " + side + " reading-width handle");
  }
  async function compactControls() {
    const result = await browser(`(() => {
      const toolbar = document.querySelector('.nb-editor-tools');
      const buttons = [...toolbar.querySelectorAll('button')].filter(b => b.checkVisibility() && !b.disabled);
      const clipped = buttons.filter(button => {
        const r = button.getBoundingClientRect();
        return !button.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      }).map(button => button.ariaLabel || button.textContent.trim());
      const outline = document.querySelector('.nb-outline')?.getBoundingClientRect();
      const editor = document.querySelector('.nb-writing').getBoundingClientRect();
      const menu = document.querySelector('button[aria-label="笔记操作"]');
      const r = menu.getBoundingClientRect();
      return { count: buttons.length, clipped, overflow: document.documentElement.scrollWidth - innerWidth,
        menuHit: menu.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)),
        outlineAbove: !!outline && outline.bottom <= editor.top + 1 && editor.height > 24 };
    })()`);
    assert.ok(result.count > 0 && result.clipped.length === 0 && result.menuHit && result.overflow <= 1 &&
      result.outlineAbove, "Compact controls, outline and writing surface must remain reachable: " + JSON.stringify(result));
    history.compactControls = result;
  }
  try {
    await viewport(1780, 820);
    await wait(async () => (await measure()).host >= 1340, "wide notebook test viewport");
    await record("default", 1060);
    // Sample the same captured gesture several times before releasing. A
    // preset-only control or a component that commits only on mouseup fails.
    await drag("right", [
      [913, 913, "free913"], [889, 889, "free889"],
      [687, 680, "narrowSnap"], [698, 680, "snapHeld"], [719, 719, "snapReleased"],
    ]);
    await drag("right", [[1053, 1060, "standardSnap"], [1313, 1320, "wideSnap"]]);
    await drag("right", [[1053, 1053, "altBypassesSnap"]], { modifiers: 1 });
    await drag("left", [[917, 917, "temporary"]], { cancel: true });
    await record("cancelRestores", 1053);
    await drag("left", [[837, 837, "otherEdge"]]);
    await focus("right"); await press("ArrowRight", 39); await record("keyboardStep", 845);
    await press("ArrowLeft", 37, 8); await record("keyboardLargeStep", 813);
    await focus("left"); await press("ArrowRight", 39); await record("leftKeyContracts", 805);
    await press("Home", 36); await record("minimum", 320);
    await press("End", 35); await record("maximum", (await measure()).host);
    await press("Enter", 13); await record("keyboardReset", 1060);
    await drag("right", [[889, 889, "custom"]]);
    await cdp.screenshot(path.join(dir, "reading-width-custom.png"));

    await viewport(760, 720);
    const narrow = await wait(async () => {
      const row = await measure();
      return row.host < 590 && row.host > 320 && row;
    }, "compact viewport constrains the custom reading width");
    await record("compact", narrow.host);
    await compactControls();
    await cdp.screenshot(path.join(dir, "reading-width-compact.png"));
    await viewport(1780, 820);
    await record("restored", 889);
    await selectNote("网页");
    await wait(() => browser("!!document.querySelector('.nb-html-output iframe, .nb-source:not([hidden]) .cm-content')"), "HTML writing or preview surface");
    await record("html", 889);
    await selectNote("计划.docx");
    await wait(() => browser("!!document.querySelector('.notebook-original iframe')"), "original document reading surface");
    await record("original", 889);
    const originalHeader = await browser(`(() => {
      const title = document.querySelector('.notebook-title').getBoundingClientRect();
      const toggle = document.querySelector('.notebook-document button[aria-label="编辑批注"]').getBoundingClientRect();
      return { title: [title.left, title.right, title.top, title.bottom],
        button: [toggle.left, toggle.right, toggle.top, toggle.bottom] };
    })()`);
    assert.ok(originalHeader.button[0] >= originalHeader.title[1] - 1 &&
      Math.min(originalHeader.button[3], originalHeader.title[3]) > Math.max(originalHeader.button[2], originalHeader.title[2]),
      "Original/annotation toggle shares the title row without covering the title: " + JSON.stringify(originalHeader));
    history.originalHeader = originalHeader;
    await selectNote("材质评审手册");
    await record("markdown", 889);
    await cdp.send("Page.reload");
    await wait(() => browser("document.querySelector('.notebook-title')?.value === '材质评审手册' && !!document.querySelector('.nb-reading-edge')"),
      "active note and width handles restored after reopening");
    await record("afterReload", 889);
    const reset = await point("right");
    for (const clickCount of [1, 2]) {
      await mouse("mousePressed", reset, { button: "left", buttons: 1, clickCount });
      await mouse("mouseReleased", reset, { button: "left", clickCount });
    }
    await record("doubleClickReset", 1060);
  } finally {
    await writeFile(path.join(dir, "reading-width.json"), JSON.stringify(history, null, 2));
    await cdp.send("Emulation.clearDeviceMetricsOverride");
  }
}
