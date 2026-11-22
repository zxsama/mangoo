import { createRoot } from "react-dom/client";
import { OverlayProvider } from "@mangoo/web/plugin-host";
import type { NotebookNote } from "@mangoo/core-client";
import { NoteConflictDialog } from "../../../../bundled-plugins/com.mangoo.notebook/src/web/NoteConflictDialog";
import "../../src/styles.css";
import "../../src/design/overlays/overlay.css";

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const ensure = (value: unknown, message: string) => { if (!value) throw Error(message); };
async function until(check: () => boolean, message: string) {
  for (let i = 0; i < 120; i++) { if (check()) return; await wait(25); }
  throw Error(message);
}
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(item => (item.getAttribute("aria-label") || item.textContent) === label)!;
const local: NotebookNote = { id: "note", title: "本机标题", markdown: "<script>window.bad = true</script>\n" + "local text\n".repeat(200),
  format: "html", revision: 1, styles: {}, attachments: [], createdAt: 1795270557282, updatedAt: 1795270557282 };
let remote = { ...local, title: "资料库标题", markdown: "remote body", revision: 2 };
let reads = 0, closes = 0;
let completeRead: (() => void) | undefined;
let failRead = true;
let completeChoice: (() => void) | undefined;
const choices: { keep: boolean; revision: number }[] = [];
window.mangooDesktop = { ...window.mangooDesktop, coreUrl: location.origin + "/conflict-fixture" };
window.fetch = async () => {
  reads++;
  await new Promise<void>(resolve => { completeRead = resolve; });
  return new Response(JSON.stringify(failRead ? { error: "unavailable" } : remote), {
    status: failRead ? 503 : 200, headers: { "content-type": "application/json" },
  });
};
async function scenario() {
  const root = createRoot(document.querySelector("#root")!);
  root.render(<OverlayProvider><NoteConflictDialog local={local} options={{ libraryId: "fixture", contextRevision: 3 }}
    onClose={() => { closes++; }} onResolve={async (keep, revision) => {
      choices.push({ keep, revision });
      await new Promise<void>(resolve => { completeChoice = resolve; });
      if (choices.length === 1) throw Error("revision changed");
    }} /></OverlayProvider>);
  await until(() => reads === 1 && !!button("保留本机编辑"), "Initial read missing");
  ensure(button("保留本机编辑").disabled, "Choice enabled without comparison");
  completeRead!();
  await until(() => !!button("重新读取"), "Read failure offered no retry");
  ensure(document.querySelector('[role="alert"]')?.textContent?.includes("无法读取"), "Read failure not explained");
  failRead = false; button("重新读取").click();
  await until(() => reads === 2, "Retry did not read"); completeRead!();
  await until(() => !button("保留本机编辑").disabled, "Compared versions unavailable");
  const texts = [...document.querySelectorAll(".notebook-conflict-text")];
  ensure(texts.length === 2 && texts[0].textContent === local.markdown && texts[1].textContent === remote.markdown, "Comparison text mismatch");
  ensure(!document.querySelector(".notebook-conflict-version script"), "HTML comparison executed markup");
  ensure(texts[0].scrollHeight > texts[0].clientHeight, "Long comparison has no bounded scrolling");
  ensure(document.querySelector(".notebook-conflict-meta")?.textContent?.includes(new Date(local.updatedAt).toLocaleString()), "Comparison timestamp must use the API's milliseconds");
  const actions = document.querySelector<HTMLElement>(".notebook-conflict-dialog .overlay-dialog-actions")!;
  ensure(getComputedStyle(actions).paddingRight === "18px" && actions.getBoundingClientRect().bottom <= innerHeight, "Dialog actions lack viewport spacing");
  button("保留本机编辑").click(); button("保留本机编辑").click();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await until(() => !!document.querySelector('[role="dialog"][aria-busy="true"]'), "Pending state missing");
  button("暂不处理").click();
  document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  ensure(choices.length === 1 && closes === 0, "Pending action duplicated or dismissed");
  completeChoice!();
  await until(() => !!button("重新读取"), "Resolution failure did not require reload");
  ensure(closes === 0 && button("使用资料库版本").disabled, "Failed action closed or reused stale comparison");
  ensure(document.querySelector(".notebook-conflict-text")?.textContent === local.markdown, "Failure lost local comparison");
  remote = { ...remote, revision: 3, markdown: "newest remote body" };
  button("重新读取").click(); await until(() => reads === 3, "Second comparison did not reload"); completeRead!();
  await until(() => !button("使用资料库版本").disabled, "Fresh comparison not actionable");
  button("使用资料库版本").click(); await until(() => choices.length === 2, "Second choice missing");
  ensure(choices[0].keep && choices[0].revision === 2 && !choices[1].keep && choices[1].revision === 3, "Choice not bound to displayed revision");
  completeChoice!(); await until(() => closes === 1, "Successful choice did not close");
  root.unmount();
}
scenario().then(() => {
  Object.assign(window, { __overlayLifecycleResult: { ok: true } });
}, error => {
  Object.assign(window, { __overlayLifecycleResult: { ok: false, error: String(error.stack || error) } });
});
