import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { EditorView } from "@codemirror/view";
import { OverlayProvider } from "@mangoo/web/plugin-host";
import { NoteEditor, type NoteTabView } from "../../../../bundled-plugins/com.mangoo.notebook/src/web/editor/NoteEditor.tsx";
import { NotebookTabStrip } from "../../../../bundled-plugins/com.mangoo.notebook/src/web/NotebookTabStrip";
import { NotebookSettings } from "../../../../bundled-plugins/com.mangoo.notebook/src/web/NotebookSettings";
import type { NotebookNotice } from "../../../../bundled-plugins/com.mangoo.notebook/src/web/notebookNotifications";
import { readTabs, reorderTab, retainTabs, selectTab, writeTabs } from "../../../../bundled-plugins/com.mangoo.notebook/src/web/notebookTabs";
import "../../src/styles.css";
import "../../src/design/overlays/overlay.css";

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let pageError = "";
window.addEventListener("error", event => { pageError = event.error?.stack ?? event.message; });
async function until(check: () => boolean, label: string) {
  for (let i = 0; i < 120; i++) { if (check()) return; await wait(25); }
  throw new Error(label + (pageError ? "\n" + pageError : ""));
}
const noteText = "# Field notes\n\nThis is **bold**.\n\n- [ ] Check\n\n|Left|Right|\n|---|---|\n|A|B|\n";
const htmlText = '<h1 id="status">Page</h1><script>parent.postMessage("notebook-test-ready","*")</script>';
const image = new File(['<svg xmlns="http://www.w3.org/2000/svg" width="6" height="6"><rect width="6" height="6"/></svg>'], "drawing.svg", { type: "image/svg+xml" });
const documents = new Map<string, Blob>();
const notices: NotebookNotice[] = [];
const recordNotice = (notice: NotebookNotice) => { notices.push(notice); };
let saved = "";
let styleCommits = 0;
const markdownView: NoteTabView = {};
function Fixture({ format, initial, searchRequest, focusRequest, failAttachments, addAttachment }: {
  format: "html" | "markdown"; initial?: string; searchRequest?: { query: string; stamp: number };
  focusRequest?: number; failAttachments?: boolean; addAttachment?: (file: File) => Promise<string>;
}) {
  const [value, setValue] = useState(initial ?? (format === "html" ? htmlText : noteText));
  const [styles, setStyles] = useState({});
  return <OverlayProvider><NoteEditor format={format} searchRequest={searchRequest} focusRequest={focusRequest} tabView={format === "markdown" ? markdownView : undefined} value={value} styles={styles} language="en"
    onChange={v => { saved = v; setValue(v); }} onStylesChange={next => { styleCommits++; setStyles(next); }}
    onNotify={recordNotice} addAttachment={addAttachment ?? (async file => { await wait(40); if (failAttachments) throw Error("Storage is unavailable; try again later."); const id = "sample-" + documents.size; documents.set(id, file); return id; })}
    resolveAttachment={async id => { const file = documents.get(id); if (!file) throw new Error("Missing"); return file; }}
    renderAttachment={(_id, name) => <span data-document-view>{name}</span>} /></OverlayProvider>;
}
const root = createRoot(document.querySelector("#root")!);
const query = <T extends HTMLElement>(selector: string) => {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error("Missing " + selector);
  return el;
};
function setHex(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
async function testDefaultColorPreview() {
  const key = "mangoo.notebook.preferences.v1";
  const previous = localStorage.getItem(key);
  root.render(<OverlayProvider><NotebookSettings zh={false} /></OverlayProvider>);
  await until(() => !!document.querySelector(".nb-style-sample"), "Default element sample missing");
  const sample = query(".nb-style-sample");
  const original = getComputedStyle(sample).backgroundColor;
  const pick = async () => {
    query("button[aria-label='Background']").click();
    await until(() => document.activeElement?.getAttribute("aria-label") === "HEX color", "Default color editor did not open");
    setHex(query<HTMLInputElement>(".color-picker-popup input[aria-label='HEX color']"), "#345678");
    await until(() => getComputedStyle(sample).backgroundColor === "rgb(52, 86, 120)", "Sample did not preview default color");
    if (localStorage.getItem(key) !== previous) throw Error("Preview wrote notebook defaults");
  };
  await pick();
  window.dispatchEvent(new Event("blur"));
  await until(() => getComputedStyle(sample).backgroundColor === original, "Window blur did not undo default preview");
  await pick();
  query(".color-picker-confirm").click();
  await until(() => JSON.parse(localStorage.getItem(key) ?? "{}").elementStyles?.body?.background === "#345678", "Default color was not saved");
  const reset = query<HTMLButtonElement>("button[aria-label='Restore notebook defaults'][title='Restore notebook defaults']");
  if (reset.textContent?.trim() || !reset.querySelector("svg")) throw Error("Notebook reset must use its reset icon");
  reset.click();
  await until(() => reset.disabled && getComputedStyle(sample).backgroundColor === original, "Reset did not restore the notebook defaults");
  if (previous === null) localStorage.removeItem(key); else localStorage.setItem(key, previous);
}
function mode(label: string) {
  const button = query<HTMLButtonElement>(`.nb-mode-switch button[aria-label="${label}"]`);
  if (button.textContent?.trim() || button.title !== label || !button.querySelector("svg")) throw Error("Missing mode icon or tooltip: " + label);
  button.click();
}
const tabNotes = ["A", "B", "C"].map(id => ({ id, title: id, format: "markdown" as const }));
function TabFixture() {
  const [layout, update] = useState({ ids: tabNotes.map(note => note.id), activeId: "B" as string | null });
  return <NotebookTabStrip tabs={layout.ids.map(id => tabNotes.find(note => note.id === id)!)} activeId={layout.activeId}
    disabled={false} select={id => update(selectTab(layout, id))} close={id => update(retainTabs(layout, open => open !== id))}
    create={() => {}} reorder={(id, target, side) => {
      const next = reorderTab(layout, id, target, side); writeTabs("drag-fixture", next); update(next);
    }} />;
}
async function testTabActions() {
  root.render(<TabFixture />);
  await until(() => !!document.getElementById("nb-tab-C"), "Tab strip not mounted");
  const tab = (id: string) => query('[data-tab-id="' + id + '"]');
  const button = (id: string) => tab(id).querySelector<HTMLButtonElement>('[role="tab"]')!;
  const order = () => Array.from(document.querySelectorAll<HTMLElement>("[data-tab-id]"), el => el.dataset.tabId).join("");
  const key = (id: string, key: string, shiftKey = true) => button(id).dispatchEvent(new KeyboardEvent("keydown",
    { key, shiftKey, ctrlKey: true, bubbles: true, cancelable: true }));
  const transfer = new DataTransfer();
  const drag = (el: HTMLElement, type: string) => el.dispatchEvent(new DragEvent(type, {
    bubbles: true, cancelable: true, dataTransfer: transfer, clientX: el.getBoundingClientRect().right - 1,
  }));
  transfer.setData("application/x-mangoo-notebook-tree-item", "A");
  if (!drag(tab("C"), "dragover")) throw Error("Tree transfer entered the tab strip");
  transfer.clearData();
  drag(button("A"), "dragstart");
  if (drag(tab("C"), "dragover")) throw Error("Tab transfer rejected");
  await until(() => tab("C").dataset.dropSide === "after", "Insertion position missing");
  drag(tab("C"), "drop");
  await until(() => order() === "BCA" && !document.querySelector("[data-drop-side]"), "Drop did not reorder");
  if (button("B").getAttribute("aria-selected") !== "true" || readTabs("drag-fixture", tabNotes).ids.join("") !== "BCA")
    throw Error("Reordering changed the active document or failed to persist");
  button("B").focus(); key("B", "PageDown");
  await until(() => order() === "CBA" && document.activeElement === button("B"), "Keyboard move lost tab focus");
  key("B", "PageUp"); await until(() => order() === "BCA", "Reverse keyboard reorder failed");
  if (!key("C", "PageUp") || !key("B", "Tab", false)) throw Error("Tab reorder claimed an unrelated shortcut");
  button("A").dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
  await until(() => order() === "BC" && button("B").getAttribute("aria-selected") === "true", "Middle click did not close the background tab");
  sessionStorage.removeItem("mangoo.notebook.tabs:drag-fixture");
}
function BusyFocusFixture({ focusElsewhere = false }: { focusElsewhere?: boolean }) {
  const [busy, setBusy] = useState(true);
  const [request, setRequest] = useState<number>();
  const otherInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    // Parent layout effects run after the child has scheduled its focus frame.
    if (!busy && request !== undefined && focusElsewhere) otherInput.current?.focus();
  }, [busy, request, focusElsewhere]);
  useEffect(() => {
    if (busy || request === undefined) return;
    const frame = requestAnimationFrame(() => setRequest(undefined));
    return () => cancelAnimationFrame(frame);
  }, [busy, request]);
  return <div style={{ display: "flex", flex: 1, flexDirection: "column" }}>
    <button data-unlock-editor onClick={() => { setBusy(false); setRequest(1); }}>Finish opening note</button>
    <input ref={otherInput} aria-label="Another task" />
    <section data-busy-editor data-focus-request={request} style={{ display: "flex", flex: 1, minHeight: 0 }}
      ref={node => { if (node) node.inert = busy; }}>
      <Fixture format="markdown" initial="Focus after opening" focusRequest={!busy ? request : undefined} />
    </section>
  </div>;
}

async function testFocusAfterBusy() {
  root.render(<BusyFocusFixture />);
  await until(() => document.querySelector<HTMLElement>("[data-busy-editor]")?.inert === true && !!document.querySelector(".cm-content"), "Busy ancestor fixture did not mount");
  const editor = EditorView.findFromDOM(query(".cm-content"))!;
  editor.focus();
  if (editor.hasFocus) throw Error("Fixture ancestor did not actually prevent editor focus");
  query("[data-unlock-editor]").click();
  await until(() => !query("[data-busy-editor]").inert && editor.hasFocus && !query("[data-busy-editor]").hasAttribute("data-focus-request"),
    "Editor focus was lost while its ancestor unlocked or the one-shot request cleared");
  const other = query("[data-unlock-editor]");
  other.focus();
  await wait(80);
  if (document.activeElement !== other) throw Error("Cleared request reclaimed focus from another control");
  root.render(<BusyFocusFixture key="external-focus" focusElsewhere />);
  await until(() => document.querySelector<HTMLElement>("[data-busy-editor]")?.inert === true, "External focus fixture did not mount");
  query("[data-unlock-editor]").click();
  await until(() => !query("[data-busy-editor]").inert && !query("[data-busy-editor]").hasAttribute("data-focus-request"), "External focus request did not finish");
  if (document.activeElement !== query("input[aria-label='Another task']"))
    throw Error("Deferred editor focus stole focus acquired by an external input during the commit");
}

async function testWriterFlow() {
  const text = "First\nSecond\nThird\n";
  root.render(<Fixture key="writer-flow" format="markdown" initial={text} focusRequest={1} />);
  await until(() => document.activeElement?.matches(".cm-content") === true && query(".cm-content").textContent!.includes("Third"), "Requested editor focus missing on mount");
  const editor = EditorView.findFromDOM(query(".cm-content"))!;
  const setDocument = (anchor: number, head = anchor) => editor.dispatch({
    changes: { from: 0, to: editor.state.doc.length, insert: text }, selection: { anchor, head },
  });
  const second = text.indexOf("Second"), third = text.indexOf("Third");
  editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: "**Both**" }, selection: { anchor: 6, head: 2 } });
  const italic = query("button[aria-label='Italic (Ctrl+I)']");
  editor.focus();
  const requestId = Number(Reflect.get(window, "__overlayLifecycleInputRequest")?.id ?? 0) + 1;
  Reflect.set(window, "__overlayLifecycleInputRequest", { id: requestId, type: "key", keyCode: "I", modifiers: ["control"] });
  await until(() => Reflect.get(window, "__overlayLifecycleInputResponseId") === requestId, "Native Ctrl+I was not delivered");
  if (editor.state.doc.toString() !== "***Both***" || editor.state.selection.main.anchor !== 7 || editor.state.selection.main.head !== 3)
    throw Error("Italic on bold text did not retain bold and the backwards selection");
  italic.click();
  if (editor.state.doc.toString() !== "**Both**") throw Error("Removing italic also removed bold");
  const bold = query("button[aria-label='Bold (Ctrl+B)']");
  bold.click(); italic.click(); bold.click();
  if (editor.state.doc.toString() !== "***Both***") throw Error("Bold on italic text dropped the original emphasis");
  bold.click();
  if (editor.state.doc.toString() !== "*Both*") throw Error("Removing bold also removed italic");
  for (const [label, prefix] of [["Heading 2", "## "], ["Block quote", "> "], ["Bullet list", "- "], ["Task list", "- [ ] "]]) {
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: prefix + text },
      selection: { anchor: third + prefix.length, head: 0 } });
    query(`button[aria-label='${label}']`).click();
    if (editor.state.doc.toString() !== `${prefix}First\n${prefix}Second\nThird\n`)
      throw Error(`${label} inverted an already formatted line in a mixed selection`);
    for (const reverse of [false, true]) {
      setDocument(reverse ? third : 0, reverse ? 0 : third);
      query(`button[aria-label='${label}']`).click();
      if (editor.state.doc.toString() !== `${prefix}First\n${prefix}Second\nThird\n`)
        throw Error(`${label} modified the unselected third line (${reverse ? "reverse" : "forward"})`);
      query(`button[aria-label='${label}']`).click();
      if (editor.state.doc.toString() !== text) throw Error(`${label} did not toggle the same selected lines`);
    }
    setDocument(second);
    query(`button[aria-label='${label}']`).click();
    if (editor.state.doc.toString() !== `First\n${prefix}Second\nThird\n`) throw Error(`${label} mishandled an empty selection`);
  }
  const source = query<HTMLButtonElement>("button[aria-label='Source']");
  const taskText = "- [x] Done\nPending";
  editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: taskText }, selection: { anchor: 0, head: taskText.length } });
  query("button[aria-label='Task list']").click();
  if (editor.state.doc.toString() !== "- [x] Done\n- [ ] Pending") throw Error("Applying task lists changed a completed task");
  query("button[aria-label='Task list']").click();
  if (editor.state.doc.toString() !== "Done\nPending") throw Error("Removing task lists left a checked marker");
  source.focus(); source.click();
  root.render(<Fixture key="writer-flow" format="markdown" focusRequest={1} />);
  await wait(80);
  if (document.activeElement !== source) throw Error("Consumed focus request stole toolbar focus after reconfiguration");
  source.blur();
  root.render(<Fixture key="writer-flow" format="markdown" focusRequest={2} />);
  await until(() => editor.hasFocus, "A new focus request did not focus the existing editor");
  if (EditorView.findFromDOM(query(".cm-content")) !== editor || !document.querySelector(".nb-source")) throw Error("Focus request recreated the editor or changed its mode");
  source.focus();
  root.render(<Fixture key="writer-flow" format="markdown" focusRequest={1} />);
  await wait(80);
  if (document.activeElement !== source) throw Error("Older focus request stole focus");

  query("button[aria-label='Element styles']").click();
  await until(() => !!document.querySelector("#notebook-element-styles input[type=number]"), "Numeric style controls missing");
  const size = query<HTMLInputElement>("#notebook-element-styles input[type=number]");
  size.focus();
  const enter = () => size.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  const before = styleCommits;
  setHex(size, "18"); enter();
  await until(() => styleCommits === before + 1, "Enter did not commit numeric style");
  if (document.activeElement !== size || query("#notebook-element-styles input[type=number]") !== size) throw Error("Numeric style commit replaced or blurred the field");
  setHex(size, "20"); enter();
  await until(() => styleCommits === before + 2, "Second numeric commit missing");
  if (document.activeElement !== size) throw Error("Repeated numeric commit lost focus");
  setHex(size, "999"); enter();
  await wait(40);
  if (styleCommits !== before + 2 || size.value !== "20" || document.activeElement !== size) throw Error("Invalid numeric commit was saved or lost focus");
  setHex(size, "999");
  const element = query<HTMLSelectElement>("#notebook-element-styles select");
  element.value = "h1"; element.dispatchEvent(new Event("change", { bubbles: true }));
  await until(() => query<HTMLInputElement>("#notebook-element-styles input[type=number]").value === "", "Invalid draft leaked into a different element");
  element.value = "body"; element.dispatchEvent(new Event("change", { bubbles: true }));
  await until(() => query<HTMLInputElement>("#notebook-element-styles input[type=number]").value === "20", "Original element did not restore its committed style");
  if (styleCommits !== before + 2) throw Error("Changing style target saved an invalid draft");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
}

async function testAttachmentFailureNotification() {
  root.render(<Fixture key="attachment-failures" format="markdown" initial="Keep writing here." failAttachments />);
  await until(() => document.querySelector(".cm-content")?.textContent === "Keep writing here.", "Failure fixture did not mount");
  const editor = EditorView.findFromDOM(query(".cm-content"))!;
  const files = new DataTransfer();
  const names = Array.from({ length: 20 }, (_, i) => `${i + 1}-${"Long attachment name ".repeat(10)}.pdf`);
  for (const name of names) files.items.add(new File(["fixture"], name, { type: "application/pdf" }));
  const before = notices.length;
  editor.contentDOM.dispatchEvent(new ClipboardEvent("paste", { clipboardData: files, bubbles: true, cancelable: true }));
  await until(() => document.querySelector(".nb-editor-status")?.textContent === "Saving attachments…", "Pending upload status missing");
  await until(() => notices.length > before && !document.querySelector(".nb-editor-status"), "Attachment failure was not delivered");
  const [notice] = notices.slice(before);
  if (notices.length !== before + 1 || notice.status !== "failed" || notice.summary !== "20 attachments could not be saved" ||
    !names.every(name => notice.detail?.includes(name + " · Storage is unavailable")))
    throw Error("Expected one batch notification with each failed name and reason");
  if (query(".nb-editor-panes").textContent?.includes(names[0]) || document.querySelector(".nb-attachment-failures"))
    throw Error("Attachment failures were shown twice");
  editor.focus();
  editor.dispatch({ changes: { from: editor.state.doc.length, insert: " Still editable." } });
  if (!editor.hasFocus || !editor.state.doc.toString().endsWith("Still editable.")) throw Error("Writing did not continue after attachment failures");
}

async function testConcurrentAttachments() {
  const requests = new Map<string, { resolve(id: string): void; reject(error: Error): void }>();
  root.render(<Fixture key="concurrent-attachments" format="markdown" initial="Collect files" addAttachment={file =>
    new Promise((resolve, reject) => requests.set(file.name, { resolve, reject }))} />);
  await until(() => document.querySelector(".cm-content")?.textContent === "Collect files", "Concurrent fixture did not mount");
  const editor = EditorView.findFromDOM(query(".cm-content"))!;
  const paste = (name: string) => {
    const files = new DataTransfer();
    files.items.add(new File(["fixture"], name, { type: "text/plain" }));
    editor.contentDOM.dispatchEvent(new ClipboardEvent("paste", { clipboardData: files, bubbles: true, cancelable: true }));
  };
  const before = notices.length;
  paste("failed-first.txt"); paste("saved-last.txt");
  requests.get("failed-first.txt")!.reject(Error("File unavailable"));
  await until(() => notices[before]?.detail?.includes("failed-first.txt") === true &&
    document.querySelector(".nb-editor-status")?.textContent === "Saving attachments…", "First failure or overlapping progress was lost");
  requests.get("saved-last.txt")!.resolve("saved-last");
  await until(() => editor.state.doc.toString().includes("saved-last.txt") && !document.querySelector(".nb-editor-status")?.textContent?.includes("Saving attachments"), "Second attachment did not finish");
  if (notices.length !== before + 1) throw Error("Overlapping insertions duplicated the failure notification");
  paste("another.txt"); requests.get("another.txt")!.resolve("another");
  await until(() => editor.state.doc.toString().includes("another.txt") && !document.querySelector(".nb-editor-status"), "A new independent paste kept stale failures");
  paste("closed-note.txt");
  root.render(<Fixture key="different-note" format="markdown" initial="Another note" />);
  await until(() => document.querySelector(".cm-content")?.textContent === "Another note", "New note did not open");
  requests.get("closed-note.txt")!.reject(Error("No space"));
  await until(() => notices.length === before + 2 && notices.at(-1)?.detail?.includes("closed-note.txt · No space") === true &&
    document.querySelector(".cm-content")?.textContent === "Another note", "Closing a note hid the outstanding upload failure");
}

async function testOriginalAnnotation() {
  const marker = "![Original.docx](mangoo-attachment:original)";
  let markdown = marker;
  let edits = 0;
  const tab: NoteTabView = {};
  function OriginalFixture() {
    const [value, setValue] = useState(markdown);
    const [edit, setEdit] = useState(false);
    const toggle = useRef<HTMLButtonElement>(null);
    return <><button ref={toggle} data-annotation-toggle onClick={() => setEdit(!edit)}>{edit ? "View original" : "Edit annotation"}</button>
      {edit && <OverlayProvider><NoteEditor format="markdown" language="en" value={value} onNotify={recordNotice}
      annotationAttachmentId="original" tabView={tab} focusOrigin={toggle.current ?? undefined} focusRequest={1} styles={{}} onStylesChange={() => {}}
      onChange={next => { markdown = next; edits++; setValue(next); }} addAttachment={async () => "file"}
      resolveAttachment={async () => new Blob(["original"])} renderAttachment={() => <span>Original document</span>} /></OverlayProvider>}</>;
  }
  root.render(<OriginalFixture />);
  await until(() => !!document.querySelector("[data-annotation-toggle]"), "Annotation toggle did not mount");
  const toggle = query("[data-annotation-toggle]");
  const mount = async () => {
    toggle.focus(); toggle.click();
    await until(() => document.activeElement?.matches(".cm-content") === true, "Annotation editor did not get focus");
    return EditorView.findFromDOM(query(".cm-content"))!;
  };
  const close = async () => {
    toggle.focus(); toggle.click();
    await until(() => !document.querySelector(".cm-content"), "Annotation editor did not close");
  };
  const press = async (keyCode: string, modifiers: string[] = []) => {
    const id = Number(Reflect.get(window, "__overlayLifecycleInputRequest")?.id ?? 0) + 1;
    Reflect.set(window, "__overlayLifecycleInputRequest", { id, type: "key", keyCode, modifiers });
    await until(() => Reflect.get(window, "__overlayLifecycleInputResponseId") === id, "Annotation key missing: " + keyCode);
  };
  await mount();
  await close();
  if (edits || markdown !== marker) throw Error("Opening and closing a blank annotation changed stored content");
  const editor = await mount();
  const line = editor.state.doc.lineAt(editor.state.selection.main.head);
  if (line.number <= 1 || line.text) throw Error("The original document has no empty writing line at the caret");
  const typeText = async (text: string) => {
    if (!document.execCommand("insertText", false, text)) throw Error("Browser declined annotation text input");
    await until(() => markdown.endsWith(text), "Annotation input did not reach the document: " + text);
  };
  await typeText("复核批注"); await press("Enter"); await typeText("第二行");
  if (markdown !== marker + "\n\n复核批注\n第二行") throw Error("Direct typing and Enter did not write below the intact original: " + markdown);
  await close();
  await mount();
  await typeText("续写");
  if (markdown !== marker + "\n\n复核批注\n第二行续写") throw Error("Reopening lost the annotation caret or original: " + markdown);
  await close();
}

async function testOutlineFollow() {
  const source = Array.from({ length: 100 }, (_, i) => `# Chapter ${i + 1}\nBody ${i + 1}\n`).join("\n");
  root.render(<Fixture key="long-outline" format="markdown" initial={source} />);
  await until(() => document.querySelector(".cm-content")?.textContent?.includes("Chapter") === true, "Outline fixture did not mount");
  const editor = EditorView.findFromDOM(query(".cm-content"))!;
  if (!document.querySelector(".nb-outline")) query("button[aria-label='Document outline']").click();
  await until(() => document.querySelector(".nb-outline nav")?.getAttribute("aria-busy") === "false", "Long outline not loaded");
  const target = source.indexOf("# Chapter 90\n");
  editor.dispatch({ selection: { anchor: target } });
  await until(() => document.querySelector(".nb-outline [aria-current=location]")?.textContent === "Chapter 90", "Outline did not render the current late chapter");
  const nav = query(".nb-outline nav");
  const row = query(".nb-outline [aria-current=location]");
  if (row.getBoundingClientRect().top < nav.getBoundingClientRect().top || row.getBoundingClientRect().bottom > nav.getBoundingClientRect().bottom + 1)
    throw Error("Current chapter remained outside the visible outline viewport");
  nav.scrollTop = 0;
  nav.dispatchEvent(new Event("scroll"));
  await until(() => !!document.querySelector(".nb-outline button[title='Chapter 1']"), "Outline could not scroll independently");
  editor.dispatch({ selection: { anchor: target + 3 } });
  await wait(100);
  if (nav.scrollTop !== 0) throw Error("Moving within one chapter interrupted manual outline browsing");
  editor.dispatch({ changes: { from: target + "# Chapter 90\n".length, insert: "More " } });
  await wait(400);
  if (nav.scrollTop !== 0) throw Error("Outline refresh interrupted independent browsing in the same chapter");
  editor.dispatch({ selection: { anchor: editor.state.doc.toString().indexOf("# Chapter 91\n") } });
  await until(() => document.querySelector(".nb-outline [aria-current=location]")?.textContent === "Chapter 91", "Outline did not follow the next chapter change");
}

async function run() {
  root.render(<Fixture format="markdown" />);
  await until(() => document.querySelector(".nb-el-h1")?.textContent === "Field notes", "Markdown heading was not rendered");
  const editor = EditorView.findFromDOM(query(".cm-content"))!;
  if (query(".nb-el-strong").textContent !== "bold" || !query("table[aria-label='Edit table']")) throw new Error("Inline Markdown structure");
  editor.focus();
  editor.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true }));
  await until(() => Boolean(document.querySelector("input[aria-label='Find']")), "Ctrl+F did not open the note search");
  const field = query<HTMLInputElement>("input[aria-label='Find']");
  field.value = "bold"; field.dispatchEvent(new Event("change", { bubbles: true }));
  query("button[name='next'][aria-label='Next match'][title='Next match']").click();
  if (editor.state.sliceDoc(editor.state.selection.main.from, editor.state.selection.main.to) !== "bold") throw new Error("Find next did not select note text");
  query("button[name='prev'][aria-label='Previous match'][title='Previous match']").click();
  query("button[name='close'][aria-label='Close search'][title='Close search']").click();
  query<HTMLInputElement>("input[aria-label='Toggle task completion']").click();
  await until(() => saved.includes("- [x] Check"), "Task checkbox did not update Markdown");
  mode("Source");
  await until(() => query(".cm-content").textContent!.includes("**bold**"), "Source mode lost formatting markers");
  await until(() => Boolean(document.querySelector(".cm-lineNumbers")), "Source line numbers missing");
  mode("Write");
  await until(() => Boolean(document.querySelector(".nb-writing")), "Write mode not restored");
  query("button[aria-label='Document outline']").click();
  await until(() => Boolean(document.querySelector(".nb-outline nav button[title='Field notes']")), "Document outline missing heading");
  query(".nb-outline nav button[title='Field notes']").click();
  if (editor.state.selection.main.head !== 0) throw new Error("Outline did not navigate to the selected heading");
  query("button[aria-label='Close outline']").click();
  query("button[aria-label='Element styles']").click();
  await until(() => document.activeElement?.matches("#notebook-element-styles select") === true, "Keyboard-accessible style dialog missing");
  const oldColor = getComputedStyle(query(".cm-content")).color;
  const editsBefore = styleCommits;
  const openColor = async () => {
    query("button[aria-label='Text color']").click();
    await until(() => document.activeElement?.getAttribute("aria-label") === "HEX color", "Nested HEX editor did not receive focus");
    return query<HTMLInputElement>(".color-picker-popup:not([aria-hidden=true]) input[aria-label='HEX color']");
  };
  setHex(await openColor(), "#124578");
  await until(() => getComputedStyle(query(".cm-content")).color === "rgb(18, 69, 120)", "Note did not preview draft color");
  if (styleCommits !== editsBefore) throw new Error("Preview submitted note styles");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await until(() => getComputedStyle(query(".cm-content")).color === oldColor, "Escape did not restore note color");
  setHex(await openColor(), "#234567");
  query(".color-picker-confirm").click();
  await until(() => styleCommits === editsBefore + 1 && getComputedStyle(query(".cm-content")).color === "rgb(35, 69, 103)", "Confirm did not save exactly one note style edit");
  const weight = Array.from(document.querySelectorAll("select")).find(el => el.parentElement?.textContent?.startsWith("Weight"))!;
  weight.value = "800"; weight.dispatchEvent(new Event("change", { bubbles: true }));
  await until(() => getComputedStyle(query(".cm-content")).fontWeight === "800", "Body style not applied");
  query("button.nb-reset[aria-label='Restore element defaults'][title='Restore element defaults']").click();
  await until(() => getComputedStyle(query(".cm-content")).fontWeight !== "800", "Style reset failed");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  editor.focus();
  editor.dispatch({ selection: { anchor: editor.state.doc.length } });
  const paste = new DataTransfer(); paste.items.add(image);
  editor.contentDOM.dispatchEvent(new ClipboardEvent("paste", { clipboardData: paste, bubbles: true, cancelable: true }));
  editor.dispatch({ changes: { from: 0, insert: "\n" } });
  await until(() => saved.endsWith("![drawing.svg](mangoo-attachment:sample-0)\n") && document.querySelector<HTMLImageElement>(".nb-el-image")?.naturalWidth === 6,
    "Pasted image lost its insertion point or offline preview").catch(error => { throw new Error(error.message + JSON.stringify({saved, doc: editor.state.doc.toString(), dom: editor.contentDOM.innerHTML.slice(-1800)})); });
  const drop = new DataTransfer(); drop.items.add(new File(["fixture"], "paper.pdf", { type: "application/pdf" }));
  editor.contentDOM.dispatchEvent(new DragEvent("drop", { dataTransfer: drop, bubbles: true, cancelable: true }));
  await until(() => saved.includes("![paper.pdf](mangoo-attachment:sample-1)") && document.querySelector("[data-document-view]")?.textContent === "paper.pdf", "Document drop did not render");
  const headingPos = editor.state.doc.toString().indexOf("# Field notes");
  editor.focus(); editor.dispatch({ selection: { anchor: headingPos, head: headingPos + 1 } });
  query("button[aria-label='Italic (Ctrl+I)']").click();
  await until(() => saved.includes("*#* Field notes"), "Formatting toolbar lost selected range");
  const rich = new DataTransfer();
  rich.setData("text/html", '<p>Sample <img alt="embedded" src="data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22%20width=%224%22%20height=%224%22/%3E"></p>');
  editor.dispatch({ selection: { anchor: editor.state.doc.length } });
  editor.contentDOM.dispatchEvent(new ClipboardEvent("paste", { clipboardData: rich, bubbles: true, cancelable: true }));
  await until(() => saved.includes("Sample ![embedded](mangoo-attachment:sample-2)"), "HTML clipboard data URI was not collected with surrounding text");
  const urlOnly = new DataTransfer();
  const beforeLink = notices.length;
  urlOnly.setData("text/html", '<img src="https://example.invalid/linked.png" alt="remote">');
  editor.contentDOM.dispatchEvent(new ClipboardEvent("paste", { clipboardData: urlOnly, bubbles: true, cancelable: true }));
  await until(() => notices.length === beforeLink + 1 && notices[beforeLink].summary.includes("Copy the image itself") &&
    saved.includes("https://example.invalid/linked.png") && !document.querySelector(".nb-editor-status"), "URL-only clipboard image or its notification was lost");
  mode("Source");
  editor.dispatch({ changes: { from: 0, insert: "Tab undo check\n" }, selection: { anchor: 5 } });
  await until(() => saved.startsWith("Tab undo check") && Boolean(document.querySelector(".nb-source")), "Tab state fixture missing");
  const tabSource = saved;
  let pageMessages = 0;
  window.addEventListener("message", e => {
    if (e.data === "notebook-test-ready" && e.origin === "null" && e.source === document.querySelector("iframe")?.contentWindow) pageMessages++;
  });
  root.render(<Fixture key="html" format="html" />);
  await until(() => Boolean(document.querySelector("iframe")), "HTML preview not mounted");
  const iframe = query<HTMLIFrameElement>("iframe");
  if (iframe.sandbox.length || !iframe.srcdoc.includes("Page")) throw new Error("Static HTML preview policy");
  await wait(150);
  if (pageMessages) throw new Error("Script executed without opt-in");
  query<HTMLInputElement>(".nb-interactive input").click();
  await until(() => pageMessages === 1, "Interactive HTML preview did not run in an opaque origin");
  if (query<HTMLIFrameElement>("iframe").sandbox.value !== "allow-scripts") throw new Error("Unexpected iframe permissions");
  mode("Page");
  await until(() => query(".nb-source").hidden, "Page-only mode kept editor visible");
  root.render(<Fixture key="html" format="html" searchRequest={{ query: "Page", stamp: 1 }} />);
  await until(() => !query(".nb-source").hidden && document.querySelector<HTMLInputElement>(".cm-search input")?.value === "Page",
    "Library search did not expose the HTML source and query");
  const htmlEditor = EditorView.findFromDOM(query(".cm-content"))!;
  await until(() => htmlEditor.state.sliceDoc(htmlEditor.state.selection.main.from, htmlEditor.state.selection.main.to) === "Page",
    "Library search did not select the first HTML match");
  mode("Code");
  await until(() => !document.querySelector("iframe") && !query(".nb-source").hidden, "Code mode kept old page running");
  root.render(<Fixture key="restored-markdown" format="markdown" initial={tabSource} />);
  await until(() => document.querySelector(".cm-content")?.textContent?.includes("Tab undo check") === true && Boolean(document.querySelector(".cm-lineNumbers")), "Tab source mode not restored");
  const restored = EditorView.findFromDOM(query(".cm-content"))!;
  if (restored.state.selection.main.head !== 5) throw Error("Tab lost its caret");
  restored.focus();
  restored.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true }));
  await until(() => !saved.startsWith("Tab undo check"), "Tab lost its undo history");
  await (await import("./notebookCssImport")).testCssImportAndArchive();
  await (await import("./notebookTreeInteraction")).testNotebookTreeMoves();
  root.render(<Fixture key="search-result" format="markdown" initial="First Needle.* then needle.*" searchRequest={{ query: "needle.*", stamp: 1 }} />);
  await until(() => document.querySelector<HTMLInputElement>(".cm-search input")?.value === "needle.*", "Library query missing from Markdown search");
  const searched = EditorView.findFromDOM(query(".cm-content"))!;
  await until(() => searched.state.sliceDoc(searched.state.selection.main.from, searched.state.selection.main.to) === "Needle.*",
    "Library search must select the first literal, case-insensitive match");
  if (searched.state.doc.toString() !== "First Needle.* then needle.*") throw Error("Search modified the document");
  await testTabActions();
  await testDefaultColorPreview();
  await testWriterFlow();
  await testFocusAfterBusy();
  await testAttachmentFailureNotification();
  await testConcurrentAttachments();
  await testOriginalAnnotation();
  await testOutlineFollow();
}
void run().then(() => Reflect.set(window, "__overlayLifecycleResult", { ok: true }))
  .catch(error => Reflect.set(window, "__overlayLifecycleResult", { ok: false, error: String(error?.stack ?? error) }));
