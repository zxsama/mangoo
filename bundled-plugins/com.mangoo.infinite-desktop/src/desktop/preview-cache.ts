const lifetimeMs = 5000;
const visibleLimit = 4;

/** Handoff between a capture made before minimizing and a visible card.
 * Entries are session-local and expire even if no renderer ever requests them. */
export class PreviewCache {
  private entries = new Map<string, { frameId: number; dataUrl: string; expires: number; timer: ReturnType<typeof setTimeout> }>();
  private sequence = 0;

  keep(id: string, dataUrl: string, started: number) {
    this.delete(id);
    const expires = started + lifetimeMs;
    const remaining = expires - performance.now();
    if (remaining <= 0) return;
    if (this.entries.size >= visibleLimit) this.delete(this.entries.keys().next().value!);
    const timer = setTimeout(() => this.delete(id), remaining);
    this.entries.set(id, { frameId: ++this.sequence, dataUrl, expires, timer });
  }

  read(id: string, displayed?: number) {
    const entry = this.entries.get(id);
    if (!entry) return null;
    const remaining = entry.expires - performance.now();
    if (remaining <= 0) {
      this.delete(id);
      return null;
    }
    if (entry.frameId === displayed) return { retain: true as const };
    return { frameId: entry.frameId, dataUrl: entry.dataUrl, expiresAt: Date.now() + remaining };
  }

  delete(id: string) {
    const entry = this.entries.get(id);
    if (entry) clearTimeout(entry.timer);
    this.entries.delete(id);
  }

  clear() {
    for (const id of this.entries.keys()) this.delete(id);
  }
}
