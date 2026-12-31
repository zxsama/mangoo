export interface ThumbnailBulkScope {
  rootId?: number;
  folderId?: number;
  includeDescendants?: boolean;
}

const CHANNEL_NAME = "mangoo-thumbnail-bulk-sync";

export type ThumbnailBulkSyncMessage =
  | {
      type: "start" | "retry";
      libraryId: string;
      requestId: string;
      scope?: ThumbnailBulkScope;
    }
  | {
      type: "stop" | "cleared";
      libraryId: string;
      requestId: string;
    }
  | {
      type: "ack";
      libraryId: string;
      requestId: string;
    };

export type ThumbnailBulkCommand = Exclude<ThumbnailBulkSyncMessage, { type: "ack" }>;

let nextRequestSerial = 0;

function createRequestId(): string {
  nextRequestSerial += 1;
  return `thumb-bulk-${Date.now()}-${nextRequestSerial}`;
}

function openChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") {
    return null;
  }
  try {
    return new BroadcastChannel(CHANNEL_NAME);
  } catch {
    return null;
  }
}

/**
 * Broadcast a bulk thumbnail command to peer windows (primarily the main
 * library window so closing Settings does not abort an in-progress keyset
 * enqueue loop). When `waitForAckMs > 0`, resolves `true` if a peer window
 * acknowledges ownership within that window, or `false` otherwise.
 */
export function sendThumbnailBulkCommand(
  command:
    | { type: "start" | "retry"; libraryId: string; scope?: ThumbnailBulkScope }
    | { type: "stop" | "cleared"; libraryId: string },
  waitForAckMs = 150
): Promise<boolean> {
  const channel = openChannel();
  if (!channel) {
    return Promise.resolve(false);
  }
  const requestId = createRequestId();
  const payload: ThumbnailBulkSyncMessage = {
    ...command,
    requestId
  };

  if (waitForAckMs <= 0) {
    try {
      channel.postMessage(payload);
    } catch {
      // Ignore BroadcastChannel serialization/closure errors.
    } finally {
      channel.close();
    }
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (acked: boolean) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      channel.onmessage = null;
      channel.close();
      resolve(acked);
    };
    const timer = globalThis.setTimeout(() => finish(false), waitForAckMs);
    channel.onmessage = (event: MessageEvent<unknown>) => {
      const data = event.data as Partial<ThumbnailBulkSyncMessage> | null;
      if (
        data &&
        data.type === "ack" &&
        data.requestId === requestId &&
        data.libraryId === command.libraryId
      ) {
        finish(true);
      }
    };
    try {
      channel.postMessage(payload);
    } catch {
      finish(false);
    }
  });
}

export function subscribeThumbnailBulkSync(
  handler: (
    message: Exclude<ThumbnailBulkSyncMessage, { type: "ack" }>,
    ack: () => void
  ) => void
): () => void {
  const channel = openChannel();
  if (!channel) {
    return () => {};
  }
  channel.onmessage = (event: MessageEvent<unknown>) => {
    const data = event.data as Partial<ThumbnailBulkSyncMessage> | null;
    if (
      !data ||
      typeof data.type !== "string" ||
      data.type === "ack" ||
      typeof data.libraryId !== "string" ||
      typeof data.requestId !== "string"
    ) {
      return;
    }
    const ack = () => {
      try {
        const reply: ThumbnailBulkSyncMessage = {
          type: "ack",
          libraryId: data.libraryId!,
          requestId: data.requestId!
        };
        channel.postMessage(reply);
      } catch {
        // Ignore closed channel errors.
      }
    };
    handler(data as Exclude<ThumbnailBulkSyncMessage, { type: "ack" }>, ack);
  };
  return () => {
    channel.onmessage = null;
    channel.close();
  };
}
