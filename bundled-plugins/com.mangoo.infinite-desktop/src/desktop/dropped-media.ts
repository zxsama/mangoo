import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { readLocal, writeLocal } from "./storage.ts";
import type { LocalMedia } from "../web/media.ts";

export const canvasScheme = "mangoo-canvas";
const formats = new Map(Object.entries({
  jpg: "image/jpeg", jpeg: "image/jpeg", jfif: "image/jpeg", png: "image/png", gif: "image/gif",
  webp: "image/webp", avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon", apng: "image/apng",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", ogv: "video/ogg", mov: "video/quicktime",
  mkv: "video/x-matroska"
}));
type Entry = { id: string; file: string; identity: string };
const mime = (file: string) => formats.get(path.extname(file).slice(1).toLowerCase());
const identity = (stat: fs.BigIntStats) => [stat.dev, stat.ino, stat.birthtimeNs].join(":");

/** Only the preload can admit files. Layouts contain keys, never stream URLs or paths. */
export class DroppedMedia {
  private readonly prefix = canvasScheme + "://" + randomUUID() + "/";
  private readonly stop = new AbortController();
  private entries?: Map<string, Entry>;
  private readonly registry: string;
  constructor(registry: string) { this.registry = registry; }

  private files() {
    return this.entries ??= new Map(readLocal<Entry[]>(this.registry, []).map(row => [row.id, row]));
  }
  async admit(paths: string[]): Promise<(LocalMedia | null)[]> {
    const rows = await Promise.all(paths.map(async file => {
      const type = mime(file);
      if (!file || !path.isAbsolute(file) || !type) return null;
      // On Windows path-based stat can report a different volume ID than a file handle.
      const handle = await fs.promises.open(file, "r").catch(() => null);
      if (!handle) return null;
      try {
        const stat = await handle.stat({ bigint: true });
        return stat.isFile() && stat.size ? { file, identity: identity(stat), type } : null;
      } finally {
        await handle.close();
      }
    }));
    this.stop.signal.throwIfAborted();
    const table = this.files(), next = new Map(table);
    const index = new Map([...table.values()].map(row => [row.file, row]));
    const admitted = rows.map((row): LocalMedia | null => {
      if (!row) return null;
      const previous = index.get(row.file);
      const id = previous?.identity === row.identity ? previous.id : randomUUID();
      const entry = { id, file: row.file, identity: row.identity };
      index.set(row.file, entry);
      next.set(id, entry);
      return { localId: id, kind: row.type.startsWith("image/") ? "image" : "video" };
    });
    if (next.size !== table.size) {
      writeLocal(this.registry, [...next.values()]);
      this.entries = next;
    }
    return admitted;
  }
  source(id: string) {
    if (this.stop.signal.aborted || !this.files().has(id)) throw Error("请重新拖入原文件");
    return this.prefix + id;
  }
  close() { this.stop.abort(); }

  async serve(request: Request): Promise<Response> {
    const miss = () => new Response(null, { status: 404 });
    if (this.stop.signal.aborted || !request.url.startsWith(this.prefix) ||
        (request.method !== "GET" && request.method !== "HEAD")) return miss();
    const entry = this.files().get(request.url.slice(this.prefix.length));
    const type = entry && mime(entry.file);
    if (!entry || !type) return miss();
    const file = await fs.promises.open(entry.file, "r").catch(() => null);
    if (!file) return miss();
    let streaming = false;
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || !stat.size || identity(stat) !== entry.identity || this.stop.signal.aborted) return miss();
      const size = Number(stat.size);
      const range = request.headers.get("range");
      const headers = new Headers({
        "Content-Type": type, "Accept-Ranges": "bytes", "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; sandbox", "X-Content-Type-Options": "nosniff"
      });
      let start = 0, end = size - 1;
      if (range) {
        const parts = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (parts?.[1]) {
          start = Number(parts[1]);
          if (parts[2]) end = Math.min(end, Number(parts[2]));
        } else start = Math.max(0, size - Number(parts?.[2] || 0));
        if (start > end || !Number.isSafeInteger(start) || !Number.isSafeInteger(end))
          return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + size } });
        headers.set("Content-Range", "bytes " + start + "-" + end + "/" + size);
      }
      headers.set("Content-Length", String(end - start + 1));
      const init = { status: range ? 206 : 200, headers };
      if (request.method === "HEAD") return new Response(null, init);
      const signal = AbortSignal.any([this.stop.signal, request.signal]);
      const stream = file.createReadStream({ start, end, signal });
      streaming = true;
      return new Response(Readable.toWeb(stream, { strategy: { highWaterMark: 1 } }) as ReadableStream, init);
    } finally {
      if (!streaming) await file.close();
    }
  }
}
