import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import {
  createThumbnailFadeState,
  reduceThumbnailFade,
  THUMBNAIL_FADE_ANIMATION_NAME,
  THUMBNAIL_FADE_DURATION_MS,
  THUMBNAIL_FADE_SETTLE_GRACE_MS,
  thumbnailFadeActive
} from "../../src/features/media-grid/thumbnailFade.ts";

describe("thumbnail fade lifecycle", () => {
  test("a fresh image starts fading with its placeholder underlay still visible", () => {
    const waiting = createThumbnailFadeState(false, true, false);
    assert.equal(waiting.phase, "waiting");
    assert.equal(thumbnailFadeActive(waiting), false);

    const fading = reduceThumbnailFade(waiting, {
      type: "sync",
      available: true,
      animate: true,
      reducedMotion: false
    });
    assert.equal(fading.phase, "fading");
    assert.equal(thumbnailFadeActive(fading), true);
  });

  test("cached and reduced-motion images settle immediately without an underlay", () => {
    const cached = reduceThumbnailFade(createThumbnailFadeState(false, false, false), {
      type: "sync",
      available: true,
      animate: false,
      reducedMotion: false
    });
    assert.equal(cached.phase, "settled");
    assert.equal(thumbnailFadeActive(cached), false);

    const reduced = reduceThumbnailFade(createThumbnailFadeState(false, true, true), {
      type: "sync",
      available: true,
      animate: true,
      reducedMotion: true
    });
    assert.equal(reduced.phase, "settled");
    assert.equal(thumbnailFadeActive(reduced), false);
  });

  test("the underlay stays until both the image load and the fade animation have finished", () => {
    const fading = () =>
      reduceThumbnailFade(createThumbnailFadeState(false, true, false), {
        type: "sync",
        available: true,
        animate: true,
        reducedMotion: false
      });

    let animationFirst = reduceThumbnailFade(fading(), { type: "animation-finished" });
    assert.equal(animationFirst.phase, "fading");
    animationFirst = reduceThumbnailFade(animationFirst, { type: "image-loaded" });
    assert.equal(animationFirst.phase, "settled");

    let loadFirst = reduceThumbnailFade(fading(), { type: "image-loaded" });
    assert.equal(loadFirst.phase, "fading");
    loadFirst = reduceThumbnailFade(loadFirst, { type: "animation-finished" });
    assert.equal(loadFirst.phase, "settled");
  });

  test("duplicate or irrelevant events keep the same state reference", () => {
    const waiting = createThumbnailFadeState(false, true, false);
    assert.equal(reduceThumbnailFade(waiting, { type: "image-loaded" }), waiting);
    assert.equal(reduceThumbnailFade(waiting, { type: "animation-finished" }), waiting);

    const settled = createThumbnailFadeState(true, false, false);
    assert.equal(reduceThumbnailFade(settled, { type: "image-loaded" }), settled);
    assert.equal(reduceThumbnailFade(settled, { type: "animation-finished" }), settled);
    assert.equal(
      reduceThumbnailFade(settled, {
        type: "sync",
        available: true,
        animate: true,
        reducedMotion: false
      }),
      settled
    );

    const fading = reduceThumbnailFade(waiting, {
      type: "sync",
      available: true,
      animate: true,
      reducedMotion: false
    });
    const loaded = reduceThumbnailFade(fading, { type: "image-loaded" });
    assert.equal(reduceThumbnailFade(loaded, { type: "image-loaded" }), loaded);
  });

  test("reduced motion requested mid-fade settles at once", () => {
    const fading = reduceThumbnailFade(createThumbnailFadeState(false, true, false), {
      type: "sync",
      available: true,
      animate: true,
      reducedMotion: false
    });
    const settled = reduceThumbnailFade(fading, {
      type: "sync",
      available: true,
      animate: true,
      reducedMotion: true
    });
    assert.equal(settled.phase, "settled");
  });

  test("clearing the image waits again and the next image fades from the start", () => {
    let state = reduceThumbnailFade(createThumbnailFadeState(false, true, false), {
      type: "sync",
      available: true,
      animate: true,
      reducedMotion: false
    });
    state = reduceThumbnailFade(state, { type: "image-loaded" });
    state = reduceThumbnailFade(state, {
      type: "sync",
      available: false,
      animate: true,
      reducedMotion: false
    });
    assert.equal(state.phase, "waiting");

    state = reduceThumbnailFade(state, {
      type: "sync",
      available: true,
      animate: true,
      reducedMotion: false
    });
    assert.equal(state.phase, "fading");
    // Progress from the previous image must not carry over.
    state = reduceThumbnailFade(state, { type: "animation-finished" });
    assert.equal(state.phase, "fading");
  });

  test("fade duration is 20% longer than the previous 0.33s fade", () => {
    assert.equal(THUMBNAIL_FADE_DURATION_MS, 400);
    assert.ok(THUMBNAIL_FADE_DURATION_MS >= 330 * 1.2);
    assert.ok(THUMBNAIL_FADE_SETTLE_GRACE_MS > 0);
    assert.equal(THUMBNAIL_FADE_ANIMATION_NAME, "tileThumbImageFadeIn");
  });
});

describe("thumbnail fade contract", () => {
  const styles = readFileSync(new URL("../../src/styles.css", import.meta.url), "utf8");
  const grid = readFileSync(
    new URL("../../src/features/media-grid/MediaGrid.tsx", import.meta.url),
    "utf8"
  );
  const subfolderStrip = readFileSync(
    new URL("../../src/features/library/SubfolderStrip.tsx", import.meta.url),
    "utf8"
  );

  test("the fade animation runs for 0.4s and keeps the fading image above its underlay", () => {
    assert.match(
      styles,
      /\.tile-thumb-image--fade,\s*\.subfolder-card-cover-image--fade\s*\{[^}]*position:\s*relative;[^}]*animation:\s*tileThumbImageFadeIn 0\.4s ease-out both;/
    );
    assert.doesNotMatch(styles, /tileThumbImageFadeIn\s+0\.33s/);
  });

  test("the fade underlay is an absolutely positioned, non-interactive placeholder layer", () => {
    assert.match(
      styles,
      /\.thumbnail-fade-underlay\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0;[^}]*pointer-events:\s*none;/
    );
    assert.match(
      styles,
      /\.thumbnail-fade-underlay-image\s*\{[^}]*width:\s*100%;[^}]*height:\s*100%;[^}]*object-fit:\s*cover;/
    );
    assert.match(
      styles,
      /\.tile-thumb \.thumbnail-fade-underlay\s*\{[^}]*color:\s*inherit;/
    );
  });

  test("tile and folder cover components render the underlay before the fading image", () => {
    for (const source of [grid, subfolderStrip]) {
      assert.match(source, /<ThumbnailFadeUnderlay/);
    }
    assert.match(
      grid,
      /function OriginalFallbackThumbnail[\s\S]*?useThumbnailFade\([\s\S]*?<ThumbnailFadeUnderlay[\s\S]*?<img[\s\S]*?tile-thumb-image--fade/
    );
    assert.match(
      grid,
      /function ReadyThumbnail[\s\S]*?useThumbnailFade\([\s\S]*?<ThumbnailFadeUnderlay[\s\S]*?<img[\s\S]*?tile-thumb-image--fade/
    );
    assert.match(
      subfolderStrip,
      /function FolderCoverPreview[\s\S]*?useThumbnailFade\([\s\S]*?<ThumbnailFadeUnderlay[\s\S]*?<img[\s\S]*?subfolder-card-cover-image--fade/
    );
  });
});
