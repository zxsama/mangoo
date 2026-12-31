import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CoreApiError } from "@mangoo/core-client";

import {
  createMissingMediaCache,
  isNotFoundMediaError
} from "../../src/core/missingMediaCache.ts";

describe("missing media source negative cache", () => {
  it("recognizes 404 and 410 CoreApiError instances only", () => {
    assert.equal(isNotFoundMediaError(new CoreApiError(404, { message: "missing" })), true);
    assert.equal(isNotFoundMediaError(new CoreApiError(410, { message: "gone" })), true);
    assert.equal(isNotFoundMediaError(new CoreApiError(500, { message: "err" })), false);
    assert.equal(isNotFoundMediaError(new Error("boom")), false);
  });

  it("caches missing signatures, supports wildcard media-id entries, and clears on invalidation or epoch switch", () => {
    const cache = createMissingMediaCache(4, 30_000);
    assert.equal(cache.isKnownMissing(1, 260, "sig-a", 1000), false);

    cache.markMissing(1, 260, "sig-a", 30_000, 1000);
    assert.equal(cache.isKnownMissing(1, 260, "sig-a", 1000), true);
    assert.equal(cache.isKnownMissing(1, 260, "sig-b", 1000), false);
    assert.equal(cache.isKnownMissing(2, 260, "sig-a", 1000), false);

    // Wildcard entry (e.g., playback-sessions 404) covers any signature for the same file id
    cache.markMissing(1, 228, null, 30_000, 1000);
    assert.equal(cache.isKnownMissing(1, 228, null, 1000), true);
    assert.equal(cache.isKnownMissing(1, 228, "sig-any", 1000), true);

    // Per-file invalidation clears only that file id
    cache.invalidateMediaId(260);
    assert.equal(cache.isKnownMissing(1, 260, "sig-a", 1000), false);
    assert.equal(cache.isKnownMissing(1, 228, null, 1000), true);

    cache.clear();
    assert.equal(cache.isKnownMissing(1, 228, null, 1000), false);
  });

  it("enforces TTL expiration and bounded LRU eviction", () => {
    const cache = createMissingMediaCache(2, 100);
    cache.markMissing(1, 10, "s1", 100, 1000);
    cache.markMissing(1, 20, "s2", 100, 1000);
    cache.markMissing(1, 30, "s3", 100, 1000);

    assert.equal(cache.size(), 2);
    assert.equal(cache.isKnownMissing(1, 10, "s1", 1050), false);
    assert.equal(cache.isKnownMissing(1, 20, "s2", 1050), true);
    assert.equal(cache.isKnownMissing(1, 30, "s3", 1050), true);

    // Expired at t = 1100
    assert.equal(cache.isKnownMissing(1, 20, "s2", 1100), false);
    assert.equal(cache.isKnownMissing(1, 30, "s3", 1150), false);
  });
});
