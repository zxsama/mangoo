import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { strToU8, zipSync } from "fflate";
import type { createCoreClient, CoreApiError, NotebookNote, NoteRequestOptions } from "@mangoo/core-client";
import type { importNoteFiles } from "../../../../bundled-plugins/com.mangoo.notebook/src/web/importNotes.ts";
import { notebookImportNotice, notebookNoticeRequest } from "../../../../bundled-plugins/com.mangoo.notebook/src/web/notebookNotifications.ts";

test("one import result distinguishes success, partial failure, skipped-only and stopped batches", () => {
  const empty = { imported: [], failures: [], missing: [], skipped: [], cancelled: false };
  const one = { ...empty, imported: [{ id: "n", title: "计划", format: "markdown" as const }] };
  assert.deepEqual(notebookImportNotice(one), { title: "笔记导入完成", status: "succeeded", summary: "成功 1 篇", detail: undefined });
  assert.equal(notebookImportNotice({ ...empty, skipped: ["video.mkv"] }).status, "failed");
  const partial = notebookImportNotice({ ...one, failures: [{ name: "目录/旧稿.zip", message: "无效归档" }],
    skipped: ["视频.mp4"], missing: ["封面.png"], stoppedReason: "服务暂时不可用" });
  assert.equal(partial.title, "笔记导入部分完成");
  assert.equal(partial.status, "failed");
  assert.equal(partial.summary, "成功 1 篇 · 失败 1 个 · 未导入 1 个 · 缺少 1 个资源");
  for (const name of ["目录/旧稿.zip", "无效归档", "视频.mp4", "封面.png", "服务暂时不可用"]) assert.ok(partial.detail?.includes(name));
  const stopped = notebookImportNotice({ ...one, cancelled: true, skipped: ["稍后.md"] });
  assert.equal(stopped.status, "cancelled");
  assert.ok(stopped.detail?.includes("稍后.md"));
  assert.equal(notebookImportNotice({ ...one, missing: ["原图.png"] }).status, "succeeded");
});

test("large notebook notification details preserve all section headings and valid Unicode within host limits", () => {
  const long = "📒".repeat(9000);
  const notice = notebookImportNotice({ imported: [], cancelled: false, stoppedReason: long,
    failures: [{ name: "a", message: long }], skipped: [long], missing: [long] });
  const request = notebookNoticeRequest({ ...notice, title: long, summary: long });
  assert.equal([...request.title].length, 120);
  assert.equal([...request.summary].length, 1000);
  assert.ok(request.detail && [...request.detail].length <= 8192 && request.detail.isWellFormed());
  for (const heading of ["停止原因", "未能导入", "未处理或不支持", "请补充这些资源"]) assert.ok(request.detail.includes(heading));
  assert.notEqual(request.occurrenceId, notebookNoticeRequest(notice).occurrenceId);
});

type Client = ReturnType<typeof createCoreClient>;
const bundled = await build({
  stdin: {
    contents: 'export { importNoteFiles } from "./importNotes"; export { setClient, CoreApiError } from "@mangoo/web/plugin-host";',
    resolveDir: fileURLToPath(new URL("../../../../bundled-plugins/com.mangoo.notebook/src/web/", import.meta.url)),
  },
  bundle: true, write: false, format: "esm", platform: "node",
  plugins: [{
    name: "notebook-import-test-host",
    setup(plugin) {
      plugin.onResolve({ filter: /^@mangoo\/web\/plugin-host$/ }, args => ({ path: args.path, namespace: "host" }));
      plugin.onLoad({ filter: /.*/, namespace: "host" }, () => ({
        contents: 'export { CoreApiError } from "./packages/core-client/src/client.ts"; let client; export const setClient = value => { client = value; }; export const createCoreClient = () => client;',
        resolveDir: fileURLToPath(new URL("../../../../", import.meta.url)),
      }));
    },
  }],
});
const api = await import("data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].contents).toString("base64")) as {
  importNoteFiles: typeof importNoteFiles;
  CoreApiError: typeof CoreApiError;
  setClient(client: Partial<Client>): void;
};
const options = { libraryId: "import-fixture", contextRevision: 7 };
const file = (name: string, body = "content") => new File([body], name);

function fixture(overrides: Partial<Client> = {}) {
  let nextId = 0;
  const notes = new Map<string, NotebookNote>();
  const deleted: string[] = [];
  const calls: string[] = [];
  const checkOptions = (request?: NoteRequestOptions) => {
    assert.equal(request?.libraryId, options.libraryId);
    assert.equal(request?.contextRevision, options.contextRevision);
    assert.equal(request?.signal, undefined, "Never interrupt a file's mutation/cleanup request");
  };
  const client: Pick<Client, "createNote" | "updateNote" | "deleteNote" | "uploadNoteAttachment"> = {
    async createNote(input, request) {
      checkOptions(request);
      calls.push(input.title);
      const note: NotebookNote = {
        id: "note-" + ++nextId, title: input.title, markdown: input.markdown ?? "", styles: input.styles ?? {},
        format: input.format ?? "markdown", revision: 1, createdAt: 1, updatedAt: 1, attachments: [],
      };
      notes.set(note.id, note);
      return note;
    },
    async updateNote(id, input, request) {
      checkOptions(request);
      const note = notes.get(id)!;
      const updated = { ...note, ...input, revision: note.revision + 1 };
      notes.set(id, updated);
      return updated;
    },
    async deleteNote(id, _revision, request) {
      checkOptions(request);
      deleted.push(id); notes.delete(id);
    },
    async uploadNoteAttachment(id, body, request) {
      checkOptions(request);
      const note = notes.get(id)!;
      const attachment = { id: id + "-asset-" + note.attachments.length, name: body.name, size: body.size, mimeType: body.type };
      note.attachments.push(attachment);
      return attachment;
    },
  };
  api.setClient({ ...client, ...overrides });
  return { client, notes, deleted, calls };
}

test("mixed batch reports corrupt ZIP by filename and continues with the following note", async () => {
  const state = fixture();
  const seen: string[] = [];
  const result = await api.importNoteFiles(options,
    [file("01正常.md"), file("02损坏.zip", "this is not a zip"), file("03后续.md")],
    () => {}, null, note => seen.push(note.title));
  assert.deepEqual(seen, ["01正常", "03后续"]);
  assert.deepEqual(result.imported.map(note => note.title), seen);
  assert.ok(result.imported.every(note => Object.keys(note).sort().join(",") === "format,id,title"),
    "Batch summary must not retain note bodies or attachment arrays");
  assert.equal(result.last?.title, "03后续");
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].name, "02损坏.zip");
  assert.match(result.failures[0].message, /02损坏.zip.*ZIP.*损坏/);
  assert.equal(state.notes.size, 2);
  assert.equal(result.cancelled, false);
  assert.equal(result.stoppedReason, undefined);
});

test("cancellation during a write retains that committed note and leaves later files untouched", async () => {
  const controller = new AbortController();
  const state = fixture();
  api.setClient({ ...state.client, async updateNote(...args) {
    controller.abort();
    return state.client.updateNote(...args);
  } });
  const seen: string[] = [];
  const result = await api.importNoteFiles(options, [file("first.md"), file("later.md")],
    () => {}, null, note => seen.push(note.id), { signal: controller.signal });
  assert.equal(result.cancelled, true);
  assert.equal(result.imported.length, 1);
  assert.deepEqual(result.skipped, ["later.md"]);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(state.deleted, []);
  assert.equal(state.notes.get(seen[0])?.markdown, "content");
  assert.deepEqual(state.calls, ["first"]);

  const untouched = fixture();
  const preCancelled = await api.importNoteFiles({ ...options, signal: controller.signal }, [file("never.md")], () => {});
  assert.equal(preCancelled.cancelled, true);
  assert.deepEqual(untouched.calls, []);
});

test("failed note cleanup does not consume its image or publish its missing links", async () => {
  const state = fixture();
  api.setClient({ ...state.client, async updateNote(...args) {
    if (state.notes.get(args[0])?.title === "broken") throw new Error("Cannot save this note");
    return state.client.updateNote(...args);
  } });
  const result = await api.importNoteFiles(options,
    [file("broken.md", "![absent](absent.png)\n![image](shared.png)"), file("valid.md"), file("shared.png", "image")], () => {});
  assert.equal(result.failures.length, 1);
  assert.deepEqual(result.imported.map(note => note.title), ["valid", "shared.png"]);
  assert.deepEqual(result.missing, []);
  assert.equal(state.deleted.length, 1);
  assert.equal(state.notes.size, 2);
  assert.equal(result.last?.attachments.length, 1);
});

test("linked Markdown images remain note-owned and consumed sidecars are not standalone duplicates", async () => {
  const state = fixture();
  const result = await api.importNoteFiles(options, [
    file("one.md", "![first](shared.png)\n![again](shared.png)"),
    file("two.md", "![reference][image]\n\n[image]: shared.png"), file("shared.png", "image"), file("unused.css"),
  ], () => {});
  assert.equal(state.notes.size, 2);
  assert.deepEqual(result.skipped, ["unused.css"]);
  assert.deepEqual(result.failures, []);
  const importedNotes = result.imported.map(note => state.notes.get(note.id)!);
  for (const note of importedNotes) {
    assert.equal(note.attachments.length, 1);
    assert.equal(note.attachments[0].mimeType, "image/png");
    assert.ok(note.markdown.includes("mangoo-attachment:" + note.attachments[0].id));
  }
  assert.notEqual(importedNotes[0].attachments[0].id, importedNotes[1].attachments[0].id);
});

test("note archives rewrite attachment IDs while ordinary ZIP files remain document imports", async () => {
  const state = fixture();
  const manifest = {
    version: 1, title: "Archived note", format: "markdown", source: "note.md", styles: {},
    resources: [{ path: "attachments/image.png", reference: "mangoo-attachment:old", name: "image.png", mimeType: "image/png" }],
  };
  const archived = zipSync({
    "mangoo.note.json": strToU8(JSON.stringify(manifest)),
    "note.md": strToU8("![image](mangoo-attachment:old)"), "attachments/image.png": strToU8("image"),
  }, { level: 0 });
  const ordinary = zipSync({ "document.txt": strToU8("document") }, { level: 0 });
  const result = await api.importNoteFiles(options,
    [new File([archived], "note.zip"), new File([ordinary], "documents.zip")], () => {});
  assert.deepEqual(result.failures, []);
  assert.equal(state.notes.size, 2);
  const note = state.notes.get(result.imported[0].id)!;
  assert.equal(note.title, "Archived note");
  assert.equal(note.attachments.length, 1);
  assert.equal(note.markdown, "![image](mangoo-attachment:" + note.attachments[0].id + ")");
  assert.equal(result.imported[1].format, "document");
  assert.equal(result.last?.attachments[0].name, "documents.zip");
});

test("invalid archive metadata is a recoverable file error", async () => {
  fixture();
  const invalid = zipSync({ "mangoo.note.json": strToU8("null") }, { level: 0 });
  const result = await api.importNoteFiles(options, [new File([invalid], "invalid.zip"), file("later.md")], () => {});
  assert.equal(result.failures.length, 1);
  assert.equal(result.last?.title, "later");
  assert.equal(result.stoppedReason, undefined);
});

test("stale context and failed cleanup stop the batch instead of continuing mutations", async () => {
  for (const status of [401, 403, 409]) {
    const state = fixture();
    api.setClient({ ...state.client, async createNote() { throw new api.CoreApiError(status, { code: "stale_library_context" }); } });
    const result = await api.importNoteFiles(options, [file("first.md"), file("later.md")], () => {});
    assert.equal(result.failures.length, 1);
    assert.ok(result.stoppedReason);
    assert.equal(result.cancelled, false);
    assert.deepEqual(result.skipped, ["later.md"]);
    assert.equal(state.notes.size, 0);
  }
  const state = fixture();
  api.setClient({ ...state.client,
    async updateNote() { throw new Error("write failed"); },
    async deleteNote() { throw new Error("cleanup failed"); },
  });
  const result = await api.importNoteFiles(options, [file("first.md"), file("later.md")], () => {});
  assert.match(result.stoppedReason!, /未能清理/);
  assert.deepEqual(state.calls, ["first"]);
});
