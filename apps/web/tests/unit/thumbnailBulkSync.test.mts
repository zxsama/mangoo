import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import {
  sendThumbnailBulkCommand,
  subscribeThumbnailBulkSync,
  type ThumbnailBulkCommand
} from "../../src/core/thumbnailBulkSync.ts";

describe("thumbnailBulkSync", () => {
  test("delegates start/retry commands with ack and falls back when no listener acks", async () => {
    const received: ThumbnailBulkCommand[] = [];
    const unsubscribe = subscribeThumbnailBulkSync((command, ack) => {
      received.push(command);
      if (command.type === "start" || command.type === "retry") {
        ack();
      }
    });

    try {
      const startAcked = await sendThumbnailBulkCommand(
        { type: "start", libraryId: "lib-1" },
        200
      );
      assert.equal(startAcked, true);

      const retryAcked = await sendThumbnailBulkCommand(
        { type: "retry", libraryId: "lib-1", scope: { rootId: 3 } },
        200
      );
      assert.equal(retryAcked, true);

      const stopAcked = await sendThumbnailBulkCommand(
        { type: "stop", libraryId: "lib-1" },
        0
      );
      assert.equal(stopAcked, false);

      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(received.length, 3);
      assert.equal(received[0]!.type, "start");
      assert.equal(received[1]!.type, "retry");
      assert.deepEqual(received[1]!.scope, { rootId: 3 });
      assert.equal(received[2]!.type, "stop");
    } finally {
      unsubscribe();
    }

    const noListenerAck = await sendThumbnailBulkCommand(
      { type: "start", libraryId: "lib-1" },
      40
    );
    assert.equal(noListenerAck, false);
  });
});
