type IconTarget = { id: string; kind: string; path: string; fingerprint: string };
type Entry = { expires: number; value: Promise<string | null> };

/** Bound to one desktop session. Neither paths from layout files nor arbitrary
 * renderer strings can request filesystem lookups. Images stay out of saves. */
export function createTargetIcons(registered: IconTarget[],
  fingerprint: (file: string, kind: string) => Promise<string>,
  readIcon: (target: IconTarget) => Promise<string | null>) {
  const targets = new Map(registered.map(t => [t.id, t]));
  const cache = new Map<string, Entry>();
  async function load(target: IconTarget) {
    if (!/^[a-z]:[\\/]/i.test(target.path) || await fingerprint(target.path, target.kind) !== target.fingerprint) return null;
    return readIcon(target);
  }
  return {
    add(target: IconTarget) { targets.set(target.id, target); },
    async get(id: unknown) {
      const target = typeof id === "string" && targets.get(id);
      if (!target) return null;
      const hit = cache.get(target.id);
      if (hit && hit.expires > Date.now()) return hit.value;
      const entry: Entry = { value: load(target).catch(() => null), expires: Date.now() + 300_000 };
      if (cache.size >= 256) cache.delete(cache.keys().next().value!);
      cache.set(target.id, entry);
      const image = await entry.value;
      if (!image) entry.expires = Date.now() + 15_000;
      return image;
    }
  };
}
