import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { NotebookNote } from "@mangoo/core-client";
import type { NoteSession } from "../../../../bundled-plugins/com.mangoo.notebook/src/web/noteSession.ts";

const built = await build({
  stdin: {
    contents: 'export { NoteSession } from "./noteSession"; export { state } from "./noteDrafts"; export { setClient } from "@mangoo/web/plugin-host";',
    resolveDir: fileURLToPath(new URL("../../../../bundled-plugins/com.mangoo.notebook/src/web/", import.meta.url)),
  },
  bundle: true, write: false, format: "esm", platform: "node",
  plugins: [{ name: "conflict-session-fixture", setup(plugin) {
    plugin.onResolve({ filter: /^@mangoo\/web\/plugin-host$/ }, args => ({ path: args.path, namespace: "host" }));
    plugin.onLoad({ filter: /.*/, namespace: "host" }, () => ({
      contents: 'export { CoreApiError } from "./packages/core-client/src/client.ts"; let client; export const setClient = value => { client = value; }; export const createCoreClient = () => client;',
      resolveDir: fileURLToPath(new URL("../../../../", import.meta.url)),
    }));
    plugin.onResolve({ filter: /^\.\/noteDrafts$/ }, args => ({ path: args.path, namespace: "draft" }));
    plugin.onLoad({ filter: /.*/, namespace: "draft" }, () => ({ contents: `
      export const state = { fields: null, revision: null, removes: 0, failRemove: false, failWrite: false };
      export const draftToken = () => "writer";
      export const readDrafts = async () => state.fields ? [{ key: "draft", writer: "writer", revision: state.revision }] : [];
      export const onDraftChange = () => () => {};
      export const loadDraft = async () => ({ key: "draft", writer: "writer", revision: state.revision, fields: state.fields });
      export const orphanDrafts = async () => [];
      export const writeDraft = async (_library, _note, _writer, _key, revision, fields) => {
        if (state.failWrite) throw Error("storage unavailable");
        state.fields = fields; state.revision = revision; return "draft";
      };
      export const removeDraft = async () => { state.removes++; if (state.failRemove) throw Error("storage unavailable"); state.fields = null; };
    ` }));
  } }],
});
const api = await import("data:text/javascript;base64," + Buffer.from(built.outputFiles[0].contents).toString("base64")) as {
  NoteSession: typeof NoteSession;
  state: { fields: { markdown: string } | null; revision: number | null; removes: number; failRemove: boolean; failWrite: boolean };
  setClient(client: { getNote(): Promise<NotebookNote>; updateNote(id: string, input: { expectedRevision: number; markdown: string }): Promise<NotebookNote> }): void;
};
const original: NotebookNote = {
  id: "note", title: "Title", markdown: "original", revision: 1, format: "markdown", styles: {}, attachments: [], createdAt: 1, updatedAt: 1,
};
async function fixture(t: { after(fn: () => void): void }, failSave = false) {
  Object.assign(api.state, { fields: null, removes: 0, failRemove: false, failWrite: false });
  let remote = { ...original, revision: 2, markdown: "library text" };
  let saves = 0;
  api.setClient({
    getNote: async () => remote,
    updateNote: async (_id, input) => {
      saves++;
      assert.equal(input.expectedRevision, remote.revision);
      if (failSave) throw Error("unavailable");
      remote = { ...remote, markdown: input.markdown, revision: remote.revision + 1 };
      return remote;
    },
  });
  const session = new api.NoteSession({ libraryId: "library", contextRevision: 7 }, original, () => {});
  t.after(() => session.dispose());
  await session.ready;
  session.status = "conflict";
  session.edit({ markdown: "local draft" });
  await session.waitForDraft();
  return { session, saves: () => saves, remote: () => remote, reopen: async () => {
    session.dispose();
    const reopened = new api.NoteSession({ libraryId: "library", contextRevision: 7 }, remote, () => {});
    t.after(() => reopened.dispose());
    await reopened.ready;
    return reopened;
  } };
}

for (const failWrite of [false, true]) {
  test(`immediate close confirms the local draft outcome when Core and ${failWrite ? "disk are unavailable" : "disk have different outcomes"}`, async t => {
    Object.assign(api.state, { fields: null, failWrite });
    let online = false;
    api.setClient({
      getNote: async () => original,
      updateNote: async (_id, body) => {
        if (!online) throw new TypeError("Failed to fetch");
        return { ...original, markdown: body.markdown, revision: original.revision + 1 };
      },
    });
    const statuses: string[] = [];
    const session = new api.NoteSession({ libraryId: "library", contextRevision: 7 }, original, () => {
      if (session.status === "failed") statuses.push(session.error);
    });
    t.after(() => session.dispose());
    await session.ready;
    session.edit({ markdown: "last keystrokes" });
    await assert.rejects(session.flush(), /Failed to fetch/);
    assert.equal(session.draftOnDisk, !failWrite);
    assert.equal(api.state.fields?.markdown, failWrite ? undefined : "last keystrokes");
    assert.deepEqual(statuses, [failWrite ? "保存失败。请保持窗口打开并导出正文。" : "保存失败，编辑内容保留在本机草稿中。"]);
    online = true;
    session.retryAfterReconnect();
    await session.flush();
    assert.equal(session.status, "saved");
    assert.equal(session.note.markdown, "last keystrokes");
    assert.equal(api.state.fields, null);
  });
}

for (const keepDraft of [true, false]) {
  test(`comparison revision fences ${keepDraft ? "keep local" : "use library"} before changing or clearing the draft`, async t => {
    const { session, saves } = await fixture(t);
    await assert.rejects(session.resolve(keepDraft, 1), /再次更新.*重新读取/);
    assert.equal(session.note.markdown, "local draft");
    assert.equal(session.status, "conflict");
    assert.equal(api.state.fields?.markdown, "local draft");
    assert.equal(api.state.removes, 0);
    assert.equal(saves(), 0);
  });
}

test("failed keep-local save retains the draft and requires conflict resolution again", async t => {
  const { session, remote, saves, reopen } = await fixture(t, true);
  await assert.rejects(session.resolve(true, 2), /unavailable/);
  await session.waitForDraft();
  assert.equal(session.status, "conflict");
  assert.equal(session.note.markdown, "local draft");
  assert.equal(api.state.fields?.markdown, "local draft");
  assert.equal(api.state.revision, 1, "Failed save must not make a recovered draft appear based on the latest library revision");
  assert.equal(api.state.removes, 0);
  assert.equal(remote().markdown, "library text");
  await assert.rejects(session.flush(), /版本冲突/);
  const recovered = await reopen();
  assert.equal(recovered.status, "conflict");
  assert.equal(recovered.note.markdown, "local draft");
  await assert.rejects(recovered.flush(), /版本冲突/);
  assert.equal(saves(), 1, "Reopening must not submit the failed choice again");
  assert.equal(remote().markdown, "library text");
});

test("failed draft cleanup cannot replace the local editor with the library version", async t => {
  const { session, remote, saves, reopen } = await fixture(t);
  api.state.failRemove = true;
  await assert.rejects(session.resolve(false, 2), /storage unavailable/);
  await session.waitForDraft();
  assert.equal(session.note.markdown, "local draft");
  assert.equal(session.status, "conflict");
  assert.equal(api.state.fields?.markdown, "local draft");
  assert.equal(api.state.revision, 1, "Failed discard must retain the conflicting draft revision on recovery");
  const recovered = await reopen();
  assert.equal(recovered.status, "conflict");
  assert.equal(recovered.note.markdown, "local draft");
  await assert.rejects(recovered.flush(), /版本冲突/);
  assert.equal(saves(), 0, "Reopening a failed discard must not save the local draft");
  assert.equal(remote().markdown, "library text");
  api.state.failRemove = false;
  await recovered.resolve(false, 2);
  assert.equal(recovered.note.markdown, "library text");
  assert.equal(recovered.status, "saved");
  assert.equal(api.state.fields, null);
});

test("confirmed local version saves against exactly the compared library revision", async t => {
  const { session, remote, saves } = await fixture(t);
  await session.resolve(true, 2);
  assert.equal(remote().markdown, "local draft");
  assert.equal(remote().revision, 3);
  assert.equal(saves(), 1);
  assert.equal(session.status, "saved");
  assert.equal(api.state.fields, null);
});
