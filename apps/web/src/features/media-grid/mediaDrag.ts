import { createContext } from "react";
import type { MediaRecord } from "@mangoo/core-client";

export const MediaDrag = createContext<{
  accepts(record: MediaRecord): boolean;
  start(record: MediaRecord, transfer: DataTransfer): void;
} | null>(null);
