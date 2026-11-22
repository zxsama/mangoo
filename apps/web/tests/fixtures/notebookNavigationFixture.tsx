import { createRoot } from "react-dom/client";
import { OverlayProvider } from "@mangoo/web/plugin-host";
import type { NotebookNote, NotebookTree, PluginNotificationRequest } from "@mangoo/core-client";
import { NotebookWorkspace } from "../../../../bundled-plugins/com.mangoo.notebook/src/web/NotebookWorkspace";
import "../../src/styles.css";

const libraryId = "navigation-fixture";
const notes: NotebookNote[] = ["a", "b"].map(id => ({
  id, title: "Note " + id, markdown: "Text " + id, format: "markdown", styles: {}, attachments: [],
  createdAt: 1, updatedAt: 1, revision: 1,
}));
const tree: NotebookTree = { folders: [
  { id: "shelf", parentId: null, name: "Research", revision: 1 },
  { id: "archive", parentId: "shelf", name: "Archive", revision: 1 },
  { id: "empty", parentId: null, name: "Empty", revision: 1 },
], noteParents: { b: "archive" } };
const tab = (id: string) => document.querySelector<HTMLButtonElement>("#nb-tab-" + id)!;
const row = (id: string) => document.querySelector<HTMLButtonElement>(`[data-folder-id="${id}"]`);
const search = () => document.querySelector<HTMLInputElement>(".notebook-search input")!;
const title = () => document.querySelector<HTMLInputElement>(".notebook-title")?.value;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function check(ok: unknown, reason: string) { if (!ok) throw Error(reason); }
async function until(condition: () => unknown, reason: string) {
  for (let i = 0; i < 100; i++) { if (condition()) return; await pause(20); }
  throw Error(reason + " (" + document.querySelector('[role="alert"]')?.textContent + ")");
}
function key(target: HTMLElement, value: string, composing = false) {
  return target.dispatchEvent(new KeyboardEvent("keydown", { key: value, isComposing: composing, bubbles: true, cancelable: true }));
}
async function press(keyCode: "Enter" | "Escape") {
  const runner = window as unknown as {
    __overlayLifecycleInputRequest?: { id: number; type: "cdp-key"; keyCode: string };
    __overlayLifecycleInputResponseId?: number;
  };
  const id = (runner.__overlayLifecycleInputRequest?.id ?? 0) + 1;
  runner.__overlayLifecycleInputRequest = { id, type: "cdp-key", keyCode };
  await until(() => runner.__overlayLifecycleInputResponseId === id, "Native " + keyCode + " was not delivered");
}
function enterText(value: string, input = search()) {
  input.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
let failNextRead = false;
let listOffline = false;
let saveOffline = false;
let saveAttempts = 0;
let pendingSave: Promise<void> | undefined;
let failNextReceipt = false;
const notices: PluginNotificationRequest[] = [];
let releaseRead: (() => void) | undefined;
let delayNextRead = false;
let createdNote: NotebookNote | undefined;
let creationFolder: string | null | undefined;
window.mangooDesktop = { ...window.mangooDesktop, coreUrl: location.origin + "/fixture" };
const fetchOriginal = window.fetch;
window.fetch = async (input, init) => {
  const path = new URL(String(input), location.href).pathname;
  if (!path.includes("/fixture/")) return fetchOriginal(input, init);
  if (path.endsWith("/plugin-data/com.mangoo.notebook/notifications") && init?.method === "POST") {
    const notice = JSON.parse(String(init.body)) as PluginNotificationRequest;
    notices.push(notice);
    if (failNextReceipt) {
      failNextReceipt = false;
      return Response.json({ error: "Receipt unavailable" }, { status: 503 });
    }
    return Response.json({ operationId: "plugin:com.mangoo.notebook:" + notice.occurrenceId });
  }
  if (path.endsWith("/tree")) return Response.json(tree);
  if (path.endsWith("/notes")) {
    if (init?.method === "POST") {
      const payload = JSON.parse(String(init.body));
      creationFolder = payload.folderId;
      createdNote = { ...notes[0], ...payload, id: "new" };
      return Response.json(createdNote, { status: 201 });
    }
    if (listOffline) return Response.json({ error: "Offline" }, { status: 503 });
    return Response.json(createdNote ? [...notes, createdNote] : notes);
  }
  const item = notes.find(note => path.endsWith("/notes/" + note.id));
  if (!item) throw Error("Unexpected fixture path " + path);
  if (init?.method === "PUT") {
    saveAttempts++;
    if (pendingSave) await pendingSave;
    if (saveOffline) return Response.json({ error: "Offline" }, { status: 503 });
    const update = JSON.parse(String(init.body));
    check(update.expectedRevision === item.revision, "Save retried with an obsolete revision");
    Object.assign(item, { title: update.title, markdown: update.markdown, revision: item.revision + 1 });
    return Response.json(item);
  }
  if (delayNextRead) {
    delayNextRead = false;
    await new Promise<void>(resolve => { releaseRead = resolve; });
  }
  if (failNextRead) {
    failNextRead = false;
    return Response.json({ error: "Offline" }, { status: 503 });
  }
  return Response.json(item);
};

async function closeDuringReadFailure() {
  failNextRead = true;
  failNextReceipt = true;
  tab("a").focus();
  key(tab("a"), "Delete");
  await until(() => notices.length === 1 && document.querySelector('[role="alert"] button'), "Undelivered close error has no retry");
  const [first] = notices;
  check(first.libraryId === libraryId && first.status === "failed" && first.title === "笔记关闭失败", "Wrong close error notification");
  document.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
  await until(() => notices.length === 2 && !document.querySelector('[role="alert"]'), "Notification retry did not settle");
  check(notices[1].occurrenceId === first.occurrenceId, "Notification retry changed the operation ID");
  check(title() === "Note a" && tab("a")?.getAttribute("aria-selected") === "true" && tab("b"),
    "Failed close discarded the active document and showed the empty workspace");
  const layout = JSON.parse(sessionStorage.getItem("mangoo.notebook.tabs:" + libraryId)!);
  check(layout.activeId === "a" && layout.ids.join() === "a,b", "Failed close persisted a partial tab layout");
  check(document.activeElement === tab("a"), "Failed close lost the active tab focus");
  key(tab("a"), "Delete");
  await until(() => !tab("a") && title() === "Note b", "Retry did not close and open its neighbour");
}

async function recurringRefreshError() {
  listOffline = true;
  window.dispatchEvent(new Event("focus"));
  await until(() => notices.length === 1, "Background refresh failure was hidden");
  check(notices[0].origin === "background", "Automatic refresh was attributed to the user");
  window.dispatchEvent(new Event("focus"));
  await pause(100);
  check(notices.length === 1 && !document.querySelector('[role="alert"]'), "Persistent refresh failure was reported twice");
  listOffline = false;
  window.dispatchEvent(new Event("focus"));
  await pause(100);
  listOffline = true;
  window.dispatchEvent(new Event("focus"));
  await until(() => notices.length === 2, "New refresh failure after recovery was hidden");
  check(notices[0].occurrenceId !== notices[1].occurrenceId, "Separate incidents shared an operation ID");
}

async function reconnectAfterSaveError() {
  const titleInput = document.querySelector<HTMLInputElement>('#nb-active-document input[aria-label="笔记标题"]')!;
  saveOffline = true;
  failNextReceipt = true;
  enterText("Disconnected note", titleInput);
  await until(() => notices.length === 1 && document.querySelector('[aria-label="重试发送"]'), "Save receipt was not held for redelivery");
  check(notes[0].title === "Note a" && notices[0].summary.includes("编辑内容保留在本机草稿中"), "Disconnected save claimed the wrong persistence state");
  saveOffline = false;
  window.dispatchEvent(new Event("online"));
  await until(() => notes[0].title === "Disconnected note" && notices.length === 2 && !document.querySelector('[aria-label="重试发送"]'),
    "Reconnect did not save the pending edit and deliver its notification");
  check(notices[0].occurrenceId === notices[1].occurrenceId, "Automatic retry duplicated the notification");
  window.dispatchEvent(new Event("focus"));
  await pause(100);
  check(saveAttempts === 2 && notices.length === 2, "A successful recovery was retried again");
  enterText("Note a", titleInput);
  await until(() => notes[0].title === "Note a", "Could not restore the fixture title");
}

async function recurringSaveError() {
  const input = document.querySelector<HTMLInputElement>('#nb-active-document input[aria-label="笔记标题"]')!;
  const retry = () => document.querySelector<HTMLButtonElement>('.notebook-message[role="status"] button[aria-label="重试保存"]');
  const status = () => document.querySelector(".notebook-save-state")?.getAttribute("data-status");

  saveOffline = true;
  enterText("Note a edited", input);
  await until(() => saveAttempts === 1 && notices.length === 1 && status() === "failed" && retry(), "Autosave failure had no notification or inline retry");
  const first = notices[0];
  check(first.title === "笔记保存失败" && first.status === "failed" && first.origin === "background" &&
    first.libraryId === libraryId && first.summary.includes("《Note a edited》") &&
    tab("a").ariaSelected === "true" && title() === "Note a edited", "Save notification lost the active note or edited title");
  let releaseRetry!: () => void;
  pendingSave = new Promise(resolve => { releaseRetry = resolve; });
  retry()!.click();
  await until(() => saveAttempts === 2 && status() === "saving" && !retry(), "Retry did not start a second save");
  releaseRetry();
  pendingSave = undefined;
  await until(() => saveAttempts === 2 && status() === "failed" && retry(), "Failed retry did not settle back on the editable note");
  check(notices.length === 1, "A failed retry duplicated the ongoing save incident");

  saveOffline = false;
  retry()!.click();
  await until(() => saveAttempts === 3 && status() === "saved" && !retry() && notes[0].title === "Note a edited", "Retry did not persist the edit");
  saveOffline = true;
  enterText("Note a", input);
  await until(() => saveAttempts === 4 && notices.length === 2 && status() === "failed" && retry(), "A new autosave failure after recovery was hidden");
  const second = notices[1];
  check(second.title === "笔记保存失败" && second.origin === "background" && second.summary.includes("《Note a》") &&
    !!first.occurrenceId && !!second.occurrenceId && second.occurrenceId !== first.occurrenceId, "Separate save incidents did not get distinct notifications");
  saveOffline = false;
  retry()!.click();
  await until(() => status() === "saved" && notes[0].title === "Note a" && !retry(), "Final retry did not clear the fixture draft");
}

async function switchWhileUsingSearch() {
  tab("a").focus();
  delayNextRead = true;
  key(tab("a"), "ArrowRight");
  await until(() => releaseRead, "Switch did not wait for the other document");
  check(document.querySelector(".notebook-save-state .spin"), "Busy status has no activity indicator");
  search().focus();
  releaseRead!();
  await until(() => title() === "Note b" && tab("b").getAttribute("aria-disabled") === "false", "Switch did not finish");
  check(document.activeElement === search(), "Pending tab switch stole focus from the search box");
  tab("b").focus(); key(tab("b"), "ArrowLeft");
  await until(() => title() === "Note a" && document.activeElement === tab("a"), "Uninterrupted arrow navigation lost tab focus");
}

async function navigateFolderResult() {
  row("shelf")!.click();
  await until(() => row("archive"), "Directory did not expand");
  row("archive")!.focus();
  await press("Enter");
  enterText("No results");
  await until(() => !row("archive"), "Filter kept an unrelated directory");
  check(directoryCount()?.getAttribute("aria-label") === "2 篇笔记", "Filtering changed the library total");
  check(!document.querySelector('[aria-label="删除空文件夹"]'), "Hidden directory still exposed rename/delete actions");
  enterText("Archive");
  await until(() => row("archive"), "Folder-only search result missing");
  check(document.querySelector(".notebook-search-feedback")?.textContent?.includes("1 个文件夹"), "Folder-only result announced zero notes without the matching folder");
  row("archive")!.focus();
  await press("Enter");
  await until(() => !search().value && document.activeElement === row("archive") &&
    document.querySelector('[data-note-id="b"]'), "Opening a folder result did not reveal its full contents");
  check(title() === "Note a", "Opening a folder result replaced the active note");
}

async function clearSearch() {
  enterText("Archive");
  const clear = () => document.querySelector<HTMLButtonElement>('[aria-label="清空搜索"]');
  await until(clear, "Search clear button missing");
  clear()!.focus(); clear()!.click();
  await until(() => !clear(), "Query was not cleared");
  check(document.activeElement === search(), "Clearing a search lost keyboard focus");
  enterText("Research"); await until(clear, "Second search was not entered");
  key(search(), "Escape", true);
  check(search().value === "Research", "Composition Escape cleared the query");
  await press("Escape");
  await until(() => !search().value && document.activeElement === search(), "Escape did not reset search in place");
}

async function submitBodySearch() {
  const submit = () => document.querySelector<HTMLButtonElement>('.notebook-search button[type=submit][aria-label="搜索正文"]');
  const fullResults = () => document.querySelector(".notebook-search-feedback [role=status]")?.textContent?.includes("标题和正文");
  enterText("Text a");
  await until(() => submit()?.form === search().form && !submit()!.disabled, "Search icon is disconnected from the library search");
  check(search().form!.querySelectorAll("button[type=submit]").length === 1 &&
    !document.querySelector('.notebook-search-feedback button[type=submit]'), "Full-text search has duplicate commands");
  check(!submit()!.textContent?.trim() && submit()!.querySelector("svg")?.checkVisibility(), "Full-text command did not show the search icon");
  await press("Enter");
  await until(fullResults, "Enter did not extend the search to note contents");
  enterText("Text b");
  await until(() => submit() && !submit()!.disabled && !fullResults(), "Editing the query did not restore the full-text command");
  submit()!.click();
  await until(fullResults, "Clicking the search icon did not submit the search");
}

async function createAfterHiddenSelection() {
  row("shelf")!.click();
  await until(() => row("archive"), "Directory did not expand");
  row("archive")!.click();
  enterText("No results");
  await until(() => !row("archive"), "Selected directory was not filtered out");
  const menu = await openAddMenu();
  menu[0].click();
  await until(() => title() === "无标题", "Creation from the filtered list did not finish");
  check(creationFolder === null, "Expected the root destination after filtering; received " + String(creationFolder));
  await until(() => directoryCount()?.getAttribute("aria-label") === "3 篇笔记", "Creating a note did not update the directory count");
}

const directoryTools = () => document.querySelector("#sidebar .nb-tree-tools")!;
const directoryCount = () => directoryTools().querySelector('[aria-label="选择根目录"] .nb-tree-count');
const addTrigger = () => directoryTools().querySelector<HTMLButtonElement>('button[aria-label="添加"][aria-haspopup="menu"]')!;
const commands = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="添加到目录"] [role="menuitem"]')];

async function compactDirectoryControls() {
  const sidebar = document.querySelector<HTMLElement>("#sidebar .notebook-index")!;
  sidebar.style.width = "220px";
  row("empty")!.click();
  await until(() => directoryTools().querySelector('[aria-label="删除空文件夹"]'), "Missing selected empty folder controls");
  const name = directoryTools().querySelector<HTMLElement>(".nb-tree-heading > span:first-child")!;
  const count = directoryCount()!;
  const actions = [...directoryTools().querySelectorAll<HTMLButtonElement>(".nb-tree-actions button")];
  const expected = ["更改图标和颜色", "重命名文件夹", "移动到文件夹", "删除空文件夹", "添加"];
  check(actions.map(button => button.ariaLabel).join() === expected.join() && actions.includes(addTrigger()),
    "The narrow toolbar lost or duplicated a folder action");
  check(!addTrigger().textContent?.trim() && addTrigger().querySelector("svg")?.checkVisibility(),
    "The narrow Add command should show its icon");
  const available = directoryTools().getBoundingClientRect();
  let edge = available.left;
  for (const element of [name, count, ...actions]) {
    const rect = element.getBoundingClientRect();
    check(rect.width > 0 && rect.left >= edge - 1 && rect.right <= available.right + 1 && element.scrollWidth <= element.clientWidth + 1,
      "Clipped or overlapping narrow directory control: " + (element.ariaLabel ?? element.textContent));
    edge = rect.right;
  }
  await openAddMenu();
  await press("Escape");
  await until(() => document.activeElement === addTrigger(), "Narrow icon trigger did not recover focus");
}

async function openAddMenu() {
  const add = addTrigger();
  add.focus();
  key(add, "ArrowDown");
  await until(() => add.ariaExpanded === "true" && commands().some(item => item === document.activeElement), "Add menu did not open with keyboard focus");
  return commands();
}

async function addMenuCommands() {
  const add = addTrigger();
  check(directoryCount()?.getAttribute("aria-label") === "2 篇笔记", "Missing library total beside the directory name");
  check(!add.textContent?.trim() && add.title === "添加" && add.querySelector("svg")?.checkVisibility(), "The icon-only Add command needs an accessible label and tooltip");
  check(!document.querySelector('#sidebar button[aria-label="新建文件夹"]'), "The sidebar still exposes a separate new-folder button");
  check(![...document.querySelectorAll("#sidebar strong, #sidebar h1, #sidebar h2, #sidebar h3")].some(node => node.textContent === "笔记"),
    "The redundant sidebar title is still present");
  let items = await openAddMenu();
  check(items.map(item => item.textContent?.trim()).join("|") === "新建 Markdown 笔记|新建 HTML 笔记|新建文件夹|导入文件|导入文件夹", "Unexpected Add commands");
  key(items[0], "ArrowDown");
  check(document.activeElement === items[1], "Add menu arrow navigation failed");
  await press("Escape");
  await until(() => add.ariaExpanded === "false" && document.activeElement === add, "Dismissing the menu lost its trigger");
  await openAddMenu();
  key(document.activeElement as HTMLElement, "Home");
  key(document.activeElement as HTMLElement, "ArrowDown");
  key(document.activeElement as HTMLElement, "ArrowDown");
  check(document.activeElement?.textContent?.trim() === "新建文件夹", "Keyboard navigation skipped the folder command");
  await press("Enter");
  await until(() => document.activeElement?.getAttribute("aria-label") === "文件夹名称" && add.ariaExpanded === "false", "Creating a folder did not transfer focus from the menu to its form");
  await press("Escape");
  await until(() => !document.querySelector('input[aria-label="文件夹名称"]'), "Could not dismiss the directory form");
  for (const [label, selector] of [["导入文件", 'input[type="file"][accept]'], ["导入文件夹", 'input[webkitdirectory]']] as const) {
    items = await openAddMenu();
    let opened = false;
    document.querySelector(selector)!.addEventListener("click", e => { e.preventDefault(); opened = true; }, { once: true });
    items.find(item => item.textContent?.trim() === label)!.click();
    await until(() => opened && add.ariaExpanded === "false", "Wrong picker for " + label);
  }
  items = await openAddMenu();
  items[1].click();
  await until(() => createdNote?.format === "html" && title() === "无标题", "Add menu did not create an HTML note");
}

async function run() {
  const failures: string[] = [];
  for (const scenario of [closeDuringReadFailure, recurringRefreshError, switchWhileUsingSearch, navigateFolderResult, clearSearch, submitBodySearch, createAfterHiddenSelection, addMenuCommands, compactDirectoryControls, recurringSaveError, reconnectAfterSaveError]) {
    sessionStorage.setItem("mangoo.notebook.tabs:" + libraryId, JSON.stringify({ ids: ["a", "b"], activeId: "a" }));
    localStorage.removeItem("mangoo.notebook.expanded:" + libraryId);
    const root = createRoot(document.querySelector("#root")!);
    try {
      root.render(<OverlayProvider><NotebookWorkspace libraryId={libraryId} contextRevision={1}
        sidebarTarget={document.querySelector("#sidebar")} sidebarOpen onSidebarOpenChange={() => {}} locateRequest={0} /></OverlayProvider>);
      await until(() => title() === "Note a" && row("shelf"), "Workspace did not load");
      await scenario();
    } catch (error) { failures.push(scenario.name + ": " + String(error)); }
    finally {
      root.unmount();
      releaseRead = undefined; failNextRead = false; delayNextRead = false;
      listOffline = false; saveOffline = false; saveAttempts = 0; pendingSave = undefined; failNextReceipt = false; notices.length = 0;
      createdNote = undefined; creationFolder = undefined;
    }
  }
  if (failures.length) throw Error(failures.join("\n"));
}
run().then(() => Object.assign(window, { __overlayLifecycleResult: { ok: true } }),
  error => Object.assign(window, { __overlayLifecycleResult: { ok: false, error: String(error) } }));
