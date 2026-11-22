export interface Appearance {
  icon: string | null;
  color: string | null;
}

type Apply = (icon: string | null, color: string | null) => Promise<void> | void;
type Failure = (cause: unknown) => Promise<void> | void;

// A closed panel may still be writing. Reopening the same item joins its
// in-flight choices, including when it was opened through a different entry.
const editors = new Map<string, AppearanceChanges>();

export function appearanceChanges(key: string, initial: Appearance) {
  const existing = editors.get(key);
  if (existing) return existing;
  const changes = new AppearanceChanges(key, initial);
  editors.set(key, changes);
  return changes;
}

class AppearanceChanges {
  private key: string;
  private saving = false;
  private confirmed: Appearance;
  private queued?: { appearance: Appearance; apply: Apply; onFailure?: Failure };
  private listeners = new Set<() => void>();
  private snapshot: { appearance: Appearance; error: unknown };

  constructor(key: string, initial: Appearance) {
    this.key = key;
    this.confirmed = initial;
    this.snapshot = { appearance: initial, error: null };
  }

  read = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      this.releaseIfIdle();
    };
  };

  private releaseIfIdle() {
    if (!this.saving && !this.listeners.size && editors.get(this.key) === this) editors.delete(this.key);
  }

  private publish(appearance: Appearance, error: unknown = null) {
    this.snapshot = { appearance, error };
    this.listeners.forEach(listener => listener());
  }

  choose(appearance: Appearance, apply: Apply, onFailure?: Failure) {
    const previous = this.snapshot.appearance;
    if (previous.icon === appearance.icon && previous.color === appearance.color && !this.snapshot.error) return;
    this.queued = { appearance, apply, onFailure };
    this.publish(appearance);
    if (!this.saving) void this.save();
  }

  private async save() {
    this.saving = true;
    while (this.queued) {
      const change = this.queued;
      this.queued = undefined;
      try {
        await change.apply(change.appearance.icon, change.appearance.color);
        this.confirmed = change.appearance;
      } catch (cause) {
        // A newer choice remains visible and will be written next. A failed
        // final choice restores the last acknowledged pair for one-click retry.
        if (!this.queued) this.publish(this.confirmed, cause ?? new Error("外观保存失败，请重试。"));
        void Promise.resolve().then(() => change.onFailure?.(cause)).catch(() => {});
      }
    }
    this.saving = false;
    this.releaseIfIdle();
  }
}
