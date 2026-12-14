import { emptyDocument, parseDocument, uid, withoutCards, type Card, type DesktopDocument, type Scene, type View } from "./layout.ts";
import type { InfiniteDesktopBridge } from "./bridge.ts";

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const HISTORY_LIMIT = 50;
type HistoryEntry = { document: DesktopDocument; scope: "cards" | "scene" | "layout" };

function sameView(a: View, b: View) {
  return a.x === b.x && a.y === b.y && a.zoom === b.zoom;
}

// Layouts are JSON. Ignore field order and optional properties omitted by persistence.
function equalData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => equalData(item, b[i]));
  if (Array.isArray(b)) return false;
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  return Object.keys(left).every(key => equalData(left[key], right[key])) &&
    Object.keys(right).every(key => right[key] === undefined || Object.hasOwn(left, key));
}

export class DesktopStore {
  document = emptyDocument();
  ready = false;
  error = "";
  recoveryNotice = "";
  private version = 0;
  private loadGeneration = 0;
  private openGeneration = 0;
  private savedRevision = 0;
  private listeners = new Set<() => void>();
  private past: HistoryEntry[] = [];
  private future: HistoryEntry[] = [];
  private cardsChanged = false;
  private pending: DesktopDocument | null = null;
  private writing: { document: DesktopDocument; promise: Promise<void> } | null = null;
  private cameraTimer: ReturnType<typeof setTimeout> | undefined;
  readonly bridge: InfiniteDesktopBridge;

  constructor(bridge: InfiniteDesktopBridge) {
    this.bridge = bridge;
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  revision = () => this.version;
  private notify() {
    this.version++;
    for (const cb of this.listeners) cb();
  }
  get canUndo() {
    return this.past.length > 0;
  }
  get undoToken(): object | undefined {
    return this.past.at(-1);
  }
  get canRedo() {
    return this.future.length > 0;
  }
  get saving() {
    return !!this.pending && !this.error;
  }
  get activeSnapshot() {
    return this.document.snapshots.find(snapshot => snapshot.id === this.document.active);
  }
  get snapshotDirty() {
    const saved = this.activeSnapshot;
    return !!saved && (this.cardsChanged || !sameView(saved.scene.view, this.document.scene.view));
  }

  async load() {
    // Repeated mounting must never replace an already editable working copy.
    if (this.ready) return;
    const generation = ++this.loadGeneration;
    try {
      const data = await this.bridge.readLayout();
      if (generation !== this.loadGeneration) return;
      const { revision = 0, recoveredFromBackup, ...document } = parseDocument(data) as DesktopDocument & {
        revision?: number;
        recoveredFromBackup?: boolean;
      };
      if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("布局修订号无效，原件已保留。");
      this.savedRevision = revision;
      this.recoveryNotice = recoveredFromBackup ? "已从上一次有效的备份恢复布局，原件已保留。" : "";
      this.document = document;
      this.compareCards();
      this.ready = true;
      this.error = "";
    } catch (e) {
      if (generation !== this.loadGeneration) return;
      this.error = messageOf(e);
    }
    this.notify();
  }

  private compareCards() {
    const saved = this.activeSnapshot;
    this.cardsChanged = !!saved && !equalData(saved.scene.cards, this.document.scene.cards);
  }
  private replace(doc: DesktopDocument, cameraOnly = false) {
    if (!this.ready) return;
    this.document = doc;
    if (!cameraOnly) this.compareCards();
    this.pending = doc;
    this.notify();
    clearTimeout(this.cameraTimer);
    const save = () => void this.flush().catch(() => {}); // The error and latest pending copy stay available for retry.
    if (cameraOnly) this.cameraTimer = setTimeout(save, 120);
    else save();
  }

  private async write(document: DesktopDocument) {
    const revision = this.savedRevision + 1;
    const payload = { ...document, revision };
    try {
      await this.bridge.saveLayout(payload);
    } catch (error) {
      // The disk commit might have succeeded before the bridge lost its reply.
      const persisted = await this.bridge.readLayout().catch(() => null);
      if (!equalData(persisted, payload)) throw error;
    }
    this.savedRevision = revision;
    if (this.pending === document) this.pending = null;
  }
  async flush(): Promise<void> {
    clearTimeout(this.cameraTimer);
    this.cameraTimer = undefined;
    // A pan begun after this flush keeps its own debounce deadline.
    while (this.pending && this.cameraTimer === undefined) {
      if (!this.writing) {
        this.writing = { document: this.pending, promise: this.write(this.pending) };
        if (this.error) {
          this.error = "";
          this.notify();
        }
      }
      const writing = this.writing;
      try {
        await writing.promise;
      } catch (error) {
        // Any newer edit deserves its own attempt, even while a failed request is settling.
        if (this.pending !== writing.document) continue;
        if (this.writing === writing) this.error = messageOf(error);
        throw error;
      } finally {
        if (this.writing === writing) {
          this.writing = null;
          if (!this.pending || this.error) this.notify();
        }
      }
    }
  }

  private commit(document: DesktopDocument, scope: HistoryEntry["scope"] = "cards") {
    if (!this.ready) return;
    this.past.push({ document: this.document, scope });
    if (this.past.length > HISTORY_LIMIT) this.past.shift();
    this.future = [];
    this.replace(document);
  }
  edit(cards: Card[]) {
    if (equalData(this.document.scene.cards, cards)) return;
    this.commit({ ...this.document, scene: { ...this.document.scene, cards } });
  }
  applyScene(scene: Scene, automatic = false) {
    if (scene === this.document.scene) return;
    const next = { ...this.document, scene };
    if (automatic) this.replace(next);
    else this.commit(next, "scene");
  }
  // An external application opening or closing is independent of undoable edits.
  // Keep named snapshots and history on the other side of a layout switch intact.
  syncWindowLifetime(added: Card[], closed: Card[]) {
    if (!this.ready || (!added.length && !closed.length)) return;
    const gone = new Map(closed.map(card => [card.id, card.instanceKey]));
    const update = (doc: DesktopDocument) => {
      let cards = doc.scene.cards;
      if (gone.size) {
        const ids = new Set(cards.filter(c => gone.has(c.id) && c.instanceKey === gone.get(c.id)).map(c => c.id));
        if (ids.size) cards = withoutCards(cards, ids);
      }
      for (const card of added) {
        if (!cards.some(c => c.id === card.id || (doc !== this.document && c.autoReconnect !== false &&
            card.instanceKey && c.instanceKey === card.instanceKey)))
          cards = [...cards, card];
      }
      return cards === doc.scene.cards ? doc : { ...doc, scene: { ...doc.scene, cards } };
    };
    const next = update(this.document);
    for (const stack of [this.past, this.future]) {
      let previous = next;
      for (let i = stack.length - 1; i >= 0; i--) {
        const entry = stack[i];
        if (entry.scope === "layout") break;
        const doc = update(entry.document);
        entry.document = doc;
        if (gone.size && previous.snapshots === doc.snapshots && previous.active === doc.active &&
          (entry.scope === "cards" || sameView(previous.scene.view, doc.scene.view)) &&
          equalData(previous.scene.cards, doc.scene.cards)) stack.splice(i, 1);
        else previous = doc;
      }
    }
    if (next !== this.document) this.replace(next);
  }
  view(view: View) {
    if (sameView(this.document.scene.view, view)) return;
    this.replace({ ...this.document, scene: { ...this.document.scene, view } }, true);
  }
  toggleDots() {
    this.replace({ ...this.document, showDots: this.document.showDots === false });
  }
  preference(key: "fullscreen" | "mapOpen" | "autoCollect", enabled: boolean) {
    if (this.document[key] !== enabled) this.replace({ ...this.document, [key]: enabled });
  }
  moveMap(mapCorner: NonNullable<DesktopDocument["mapCorner"]>) {
    if (this.document.mapCorner !== mapCorner) this.replace({ ...this.document, mapCorner });
  }
  history(redo: boolean) {
    const source = redo ? this.future : this.past;
    const entry = source.pop();
    if (!entry) return;
    const { document, scope } = entry;
    const other = redo ? this.past : this.future;
    other.push({ document: this.document, scope });
    this.replace({
      ...this.document,
      active: document.active,
      snapshots: document.snapshots,
      scene: scope === "cards" ? { ...document.scene, view: this.document.scene.view } : document.scene
    });
    return scope;
  }

  snapshotNameError(name: string, exceptId?: string): string {
    const text = name.trim();
    if (!text) return "请输入布局名称";
    if (text.length > 240) return "布局名称不能超过 240 个字符";
    const key = text.normalize().toLowerCase();
    return this.document.snapshots.some(s => s.id !== exceptId && s.name.trim().normalize().toLowerCase() === key)
      ? "此布局名称已被使用" : "";
  }
  saveAs(name: string): string {
    if (!this.ready) throw new Error("布局尚未载入");
    const error = this.snapshotNameError(name);
    if (error) throw new Error(error);
    const { snapshots, scene } = this.document;
    const id = uid();
    const snapshot = { id, name: name.trim(), scene: structuredClone(scene) };
    this.commit({ ...this.document, active: id, snapshots: [...snapshots, snapshot] });
    return id;
  }
  updateSnapshot() {
    const active = this.activeSnapshot;
    if (!active || !this.snapshotDirty) return;
    const { snapshots, scene } = this.document;
    this.commit({ ...this.document, snapshots: snapshots.map(s => s === active ? { ...s, scene: structuredClone(scene) } : s) });
  }
  renameSnapshot(id: string, name: string) {
    const { snapshots } = this.document;
    if (!snapshots.some(s => s.id === id && s.name !== name.trim())) return;
    const error = this.snapshotNameError(name, id);
    if (error) throw new Error(error);
    this.commit({ ...this.document, snapshots: snapshots.map(s => s.id === id ? { ...s, name: name.trim() } : s) });
  }
  deleteSnapshot(id: string) {
    const { active, snapshots } = this.document;
    if (!snapshots.some(s => s.id === id)) return;
    this.commit({
      ...this.document,
      active: active === id ? null : active,
      snapshots: snapshots.filter(s => s.id !== id)
    });
  }
  async openSnapshot(id: string): Promise<boolean> {
    const generation = ++this.openGeneration;
    const before = this.document;
    const snapshot = before.snapshots.find(s => s.id === id);
    if (!snapshot || (id === before.active && !this.snapshotDirty)) return false;
    await this.flush();
    if (generation !== this.openGeneration || before !== this.document) return false;
    this.commit({ ...before, active: id, scene: structuredClone(snapshot.scene) }, "layout");
    return true;
  }
}
