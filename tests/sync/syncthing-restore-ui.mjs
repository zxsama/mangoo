import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connectCdp } from "../../tools/dev/cdp-client.mjs";

export async function restoreFromDesktop({ root, host, libraryUuid, placementBase, debugPort, launch, until }) {
  const origin = new URL(host.baseUrl).origin;
  const userData = path.join(host.dir, "electron");
  const desktop = launch(
    "receiver",
    path.join(root, "node_modules/electron/dist/electron.exe"),
    [
      "--remote-debugging-port=" + debugPort,
      "--user-data-dir=" + userData,
      "apps/desktop/dist/main.js",
      "--mangoo-visual-harness=1",
      "--mangoo-visual-run-id=syncthing-restore"
    ],
    {
      ...process.env,
      MANGOO_CORE_EXTERNAL: "1",
      MANGOO_CORE_URL: host.baseUrl,
      MANGOO_WEB_URL: origin,
      MANGOO_SESSION_TOKEN: host.token,
      MANGOO_VISUAL_HARNESS: "1",
      MANGOO_VISUAL_OS_BACKDROP: "1",
      MANGOO_ELECTRON_USER_DATA_DIR: userData
    }
  );
  const tabs = [];
  const windowFor = async (hash) => {
    const page = await until(
      hash || "main window",
      async () => {
        const rows = await fetch("http://127.0.0.1:" + debugPort + "/json")
          .then((r) => r.json())
          .catch(() => []);
        return rows.find(
          (row) => row.type === "page" && (hash ? row.url.includes(hash) : !row.url.includes("#/"))
        );
      },
      Boolean,
      25000
    );
    const tab = connectCdp(page.webSocketDebuggerUrl);
    await tab.ready;
    await tab.send("Page.enable");
    await tab.send("Runtime.enable");
    tabs.push(tab);
    return tab;
  };
  const click = async (tab, label) => {
    const target = `[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)} && !b.disabled && b.getClientRects().length)`;
    await until(label, () => tab.evalJson(`Boolean(${target})`), Boolean, 20000);
    await tab.run(`${target}.click()`);
  };
  const screenshot = async (tab, name) => {
    await delay(430);
    await tab.screenshot(path.join(host.dir, name + ".png"));
  };
  try {
    const main = await windowFor("");
    await until(
      "first run",
      () => main.evalJson("Boolean(document.getElementById('managed-library-wizard'))"),
      Boolean
    );
    await screenshot(main, "first-run");
    await click(main, "打开已有资源库…");
    await screenshot(main, "open-existing");
    await click(main, "从同步目录恢复…");
    const panel = await windowFor("#/plugins");
    await click(panel, "选择位置…");
    await until(
      "first-run wizard dismissed",
      () => main.evalJson("!document.querySelector('#library-open-dialog, #managed-library-wizard')"),
      Boolean,
      4000
    );
    await until(
      "restore editor",
      () => panel.evalJson("Boolean(document.querySelector('input[aria-label=资源库恢复位置]:enabled'))"),
      Boolean,
      8000
    );
    await panel.run(`(() => {
      const field=document.querySelector("input[aria-label=资源库恢复位置]");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(field,${JSON.stringify(placementBase)});
      field.dispatchEvent(new Event("input",{bubbles:true}));
    })()`);
    await until(
      "default root",
      () => panel.evalJson("document.querySelector('.plugin-sync-root input[type=text]')?.value"),
      Boolean
    );
    assert.equal(
      await panel.evalJson("document.querySelector('.plugin-sync-root input[type=checkbox]').checked"),
      true
    );
    await screenshot(panel, "restore-location");
    await click(panel, "开始恢复");
    const state = await until(
      "restore start",
      async () => (await host.client.getSyncStatus()).libraries.find((item) => item.libraryUuid === libraryUuid),
      (item) => Boolean(item?.restoreUuid),
      25000
    );
    await click(panel, "打开资源库");
    await until(
      "activated",
      () => host.client.getActiveLibrary(),
      (ctx) => ctx.library?.libraryUuid === libraryUuid
    );
    await until(
      "restored file",
      () => main.evalJson("document.body.innerText.includes('note.ts')"),
      Boolean,
      30000
    );
    await screenshot(panel, "restore-complete");
    await screenshot(main, "restored-library");
    assert.equal(
      await main.evalJson("Boolean(document.querySelector('[role=dialog], [role=alertdialog]'))"),
      false
    );
    assert.ok(desktop.exitCode === null);
    return {
      restoreUuid: state.restoreUuid,
      async inspectConflict(name) {
        const manager = await windowFor("#/plugins");
        try {
          const scope = "document.querySelector('.plugin-sync-conflicts')";
          await until("conflict disclosure", () => manager.evalJson(`Boolean(${scope})`), Boolean, 25000);
          await manager.run(`${scope}.querySelector('summary').click()`);
          await until(
            "conflict identifies local file",
            () => manager.evalJson(`${scope}?.innerText`),
            (text) => text?.includes(name) && text.includes("定位文件") && text.includes("合并保存"),
            10000
          );
          await screenshot(manager, "conflicting-edits");
        } finally {
          manager.close();
        }
      }
    };
  } catch (cause) {
    for (const [index, tab] of tabs.entries()) {
      await tab.screenshot(path.join(host.dir, "restore-error-" + index + ".png")).catch(() => {});
      const message = await tab.evalJson("document.body.innerText").catch(() => "window unavailable");
      await writeFile(path.join(host.dir, "restore-error-" + index + ".txt"), message);
    }
    throw cause;
  } finally {
    tabs.forEach((tab) => tab.close());
  }
}
