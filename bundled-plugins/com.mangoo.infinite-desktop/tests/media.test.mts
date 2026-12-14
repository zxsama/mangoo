import assert from "node:assert/strict";
import test from "node:test";
import { emptyDocument, parseDocument } from "../src/web/layout.ts";
import { mediaItem, validMedia } from "../src/web/media.ts";
import { createMediaCards } from "../src/web/mediaPlacement.ts";

const record = { id: 42, name: "远山.png", kind: "image", width: 1200, height: 800,
  size: 12345, mtime: 1, rootId: 7, ext: "png", folderId: 2, note: "not part of the layout" };
const image = mediaItem("library-a", record)!;

test("media cards retain only a library-scoped reference and valid dimensions", () => {
  assert.deepEqual(image, { name: "远山.png", media: { id: 42, kind: "image", width: 1200, height: 800, libraryUuid: "library-a" } });
  assert.equal(mediaItem("", record), null);
  assert.equal(mediaItem("library-a", { ...record, kind: "other" }), null);
  assert.equal(mediaItem("library-a", { ...record, width: null })?.media.height, undefined);
  assert.notDeepEqual(image, mediaItem("library-b", record));
  for (const invalid of [{ id: 0 }, { id: 2.3 }, { kind: "other" }, { width: 0 }, { height: Infinity }, { libraryUuid: "" }]) {
    assert.equal(validMedia({ ...image.media, ...invalid }), false);
  }
});

test("mixed media retain proportions across multiple rows, reload with no playback source and reject corrupt references", () => {
  const items = [image, mediaItem("library-a", { ...record, id: 43, kind: "video", width: 1920, height: 1080 })!,
    mediaItem("library-a", { ...record, id: 44, width: 400, height: 800 })!, image];
  const cards = createMediaCards(items, { x: -65, y: 18 }, { width: 1280, height: 720 });
  assert.equal(cards.length, items.length);
  assert.equal(new Set(cards.map(card => card.id)).size, items.length);
  assert.equal(cards[0].x, -65);
  assert.equal(cards[0].y, 18);
  for (const card of cards) {
    assert.equal(card.kind, "media");
    assert.ok(Math.abs(card.width / card.height - card.media!.width! / card.media!.height!) < 1e-6);
    assert.equal(cards.some(other => other !== card && other.x < card.x + card.width && other.y < card.y + card.height
      && other.x + other.width > card.x && other.y + other.height > card.y), false);
  }
  const doc = emptyDocument();
  doc.scene.cards = cards;
  assert.deepEqual(parseDocument(JSON.parse(JSON.stringify(doc))).scene.cards, cards);
  const broken = structuredClone(doc);
  broken.scene.cards[1].media!.id = -1;
  assert.throws(() => parseDocument(broken));
});
