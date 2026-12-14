import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { parseDocument, type DesktopDocument } from "../web/layout.ts";

const MAX_BYTES = 8 * 1024 * 1024;

function serialize(value: unknown): string {
  const body = JSON.stringify(value);
  if (!body || Buffer.byteLength(body) > MAX_BYTES) throw new Error("布局数据过大或无效");
  return body;
}

function writeAtomic(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, body, { flag: "wx", flush: true });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function writeLocal(file: string, value: unknown): void {
  writeAtomic(file, serialize(value));
}

export function readLocal<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
}

type SavedLayout = DesktopDocument & { revision?: number };
class IncompatibleLayout extends Error {}

function validated(value: unknown): SavedLayout {
  if (!value || typeof value !== "object") throw new Error("本机布局数据无效，原件已保留。");
  if ("version" in value && value.version !== 1) {
    throw new IncompatibleLayout("无法读取此版本的布局，原件已保留。");
  }
  // The recovery flag is set by the reader, never persisted as part of a document.
  const { recoveredFromBackup: _, ...doc } = parseDocument(value) as SavedLayout & { recoveredFromBackup?: boolean };
  if (doc.revision !== undefined && (!Number.isSafeInteger(doc.revision) || doc.revision < 0)) {
    throw new Error("布局修订号无效，原件已保留。");
  }
  return doc;
}

function readCopy(file: string): SavedLayout | null {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.size > MAX_BYTES) throw new IncompatibleLayout("本机布局文件过大，原件已保留。");
  try {
    return validated(readLocal(file, null));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("本机布局文件损坏，原件已保留。", { cause: error });
    throw error;
  }
}

export function readLayout(file: string): (SavedLayout & { recoveredFromBackup?: boolean }) | null {
  let failure: unknown;
  try {
    const primary = readCopy(file);
    if (primary) return primary;
  } catch (error) {
    // A newer document or a transient I/O failure must never trigger a downgrade.
    if (error instanceof IncompatibleLayout || (error as NodeJS.ErrnoException).code) throw error;
    failure = error;
  }
  const backup = readCopy(file + ".bak");
  if (backup) return { ...backup, recoveredFromBackup: true };
  if (failure) throw new Error("本机布局损坏，未找到可用备份，原件已保留。", { cause: failure });
  return null;
}

export function saveLayout(file: string, data: unknown): void {
  const next = validated(data);
  const body = serialize(next);
  const current = readLayout(file);
  const revision = current?.revision ?? 0;
  if (next.revision !== revision + 1) {
    // Retrying a completed write after a lost acknowledgement is harmless.
    if (current && next.revision === revision && body === serialize(current)) return;
    throw new Error("本机布局已更改，当前操作未覆盖磁盘上的布局。");
  }
  if (current?.recoveredFromBackup) {
    // Keep the intact backup and retain the original bytes for manual recovery.
    if (fs.existsSync(file)) fs.copyFileSync(file, file + "." + randomUUID() + ".damaged", fs.constants.COPYFILE_EXCL);
  } else if (current) {
    writeLocal(file + ".bak", current);
  }
  writeAtomic(file, body);
}

export async function saveWorkspaceLayout(file: string, data: unknown, checkSession: () => void) {
  // Readers on Windows can briefly prevent replacement. Recheck both the
  // session and the on-disk revision after yielding the Electron event loop.
  const waits = [20, 50, 120];
  for (let attempt = 0; ; attempt++) {
    checkSession();
    try {
      return saveLayout(file, data);
    } catch (error) {
      const { syscall, code } = error as NodeJS.ErrnoException;
      if (syscall !== "rename" || !["EPERM", "EBUSY", "EACCES"].includes(code ?? "")) throw error;
      if (attempt >= waits.length) throw new Error("布局文件暂时无法更新，请稍后重试。", { cause: error });
      await delay(waits[attempt]);
    }
  }
}
