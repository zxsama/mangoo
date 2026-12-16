import type { WindowChoice } from "./bridge.ts";
import { clamp, initialWindowSize, labelOf, makeCard, placeWindows, world, type Card, type Scene, type Size } from "./layout.ts";

export function automaticWindow(scene: Scene, viewport: Size, window: WindowChoice, owner?: Card): Card {
  const { view } = scene;
  const center = world(view, { x: viewport.width / 2, y: viewport.height / 2 });
  const name = labelOf(window.title, window.app);
  const card: Card = {
    ...makeCard("window", name, center), ...initialWindowSize(viewport, window.contentSize, true, window.caption?.inset),
    instanceKey: window.instanceKey, app: window.app, sourceTitle: name, automatic: true
  };
  if (!owner) return placeWindows([card], scene.cards, viewport, center, true, true)[0];
  // A dialog opens over its document without pushing the document out of view.
  const { width, height } = card;
  if (owner.screenFixed) return { ...card, screenFixed: true,
    x: clamp(owner.x + (owner.width - width) / 2, 0, Math.max(0, viewport.width - width)),
    y: clamp(owner.y + (owner.height - height) / 2, 0, Math.max(0, viewport.height - height)) };
  card.x = clamp(owner.x + (owner.width - width) / 2, view.x, Math.max(view.x, view.x + viewport.width / view.zoom - width));
  card.y = clamp(owner.y + (owner.height - height) / 2, view.y, Math.max(view.y, view.y + viewport.height / view.zoom - height));
  return card;
}

export function temporaryWindow(c: Card, cards: Card[]) {
  return c.automatic && !c.pinned && !c.group && !c.stack && !c.bundle && !c.target && c.name === c.sourceTitle &&
    !cards.some(card => card.tiles?.some(tile => tile.cardId === c.id));
}

const application = (name?: string) => name?.trim().toLowerCase().replace(/\.exe$/, "");

export function launchKey(targetId: string, slot?: string) {
  return slot ? "slot:" + slot : targetId;
}

/** Discover one new instance per target at a time. Other targets remain independent. */
export class WindowLaunchQueue {
  private tails = new Map<string, Promise<void>>();

  async run<T>(target: string, start: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(target) ?? Promise.resolve();
    const request = previous.then(start);
    const tail = request.then(() => {}, () => {});
    this.tails.set(target, tail);
    try { return await request; }
    finally { if (this.tails.get(target) === tail) this.tails.delete(target); }
  }
}

/** Only an unambiguous, previously collected instance can be reattached without a picker. */
export function reconnectSlots(cards: Card[], bindings: ReadonlyMap<string, WindowChoice>) {
  const slots = new Map<string, Card>();
  const seen = new Set([...bindings.values()].map(c => c.instanceKey));
  for (const card of cards) {
    const key = card.instanceKey;
    if (card.kind !== "window" || !key || !/^[a-f0-9]{64}$/.test(key)) continue;
    if (seen.has(key)) slots.delete(key);
    else if (!bindings.has(card.id) && card.autoReconnect !== false) slots.set(key, card);
    seen.add(key);
  }
  return slots;
}

/** Only match windows explicitly confirmed in the picker. Reserve exact instances before
 * considering older layouts so a same-caption window cannot take another window's card. */
export function savedWindowMatches(choices: WindowChoice[], slots: Card[]): Map<string, Card> {
  const matches = new Map<string, Card>();
  const free = new Set(slots);
  function matchPass(accept: (choice: WindowChoice, card: Card) => boolean) {
    const candidates = new Map<string, Card[]>();
    const claims = new Map<Card, number>();
    for (const choice of choices) {
      if (matches.has(choice.id) || candidates.has(choice.id)) continue;
      const possible = [...free].filter(c => accept(choice, c));
      candidates.set(choice.id, possible);
      for (const card of possible) claims.set(card, (claims.get(card) ?? 0) + 1);
    }
    for (const [id, possible] of candidates) {
      if (possible.length === 1 && claims.get(possible[0]) === 1) {
        matches.set(id, possible[0]);
        free.delete(possible[0]);
      }
    }
  }
  matchPass((choice, c) => !!choice.instanceKey && choice.instanceKey === c.instanceKey);
  matchPass((choice, c) => !c.instanceKey && choice.target?.kind === "folder" && choice.target.id === c.target?.id &&
    application(choice.app) === application(c.app));
  matchPass((choice, c) => !c.instanceKey && application(choice.app) === application(c.app) &&
    (!c.target || !choice.target || c.target.id === choice.target.id) &&
    labelOf(choice.title, choice.app) === (c.sourceTitle ?? c.name));
  return matches;
}
