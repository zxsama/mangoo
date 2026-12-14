import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

type Reply = Record<string, unknown>;
interface Pending {
  resolve: (result: Reply) => void;
  reject: (reason: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/** A cold .NET startup may take longer than a single Core lease. No native
 * operation is admitted until hello and a fresh authorization both succeed. */
export async function awaitNativeHello<T>(hello: Promise<T>, renew: () => Promise<void>, intervalMs = 800): Promise<T> {
  const heartbeat = Symbol("startup-heartbeat");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    while (true) {
      const result = await Promise.race([hello, new Promise<typeof heartbeat>(resolve => {
        timer = setTimeout(() => resolve(heartbeat), intervalMs);
      })]);
      clearTimeout(timer);
      await renew();
      if (result !== heartbeat) return result as T;
    }
  } finally { clearTimeout(timer); }
}

/** Private pipe to a single verified helper. Window identifiers never leave this session. */
export class NativeClient {
  readonly exited: Promise<void>;
  readonly process: ChildProcessWithoutNullStreams;
  private sequence = 0;
  private pending = new Map<number, Pending>();
  private failure = "";

  constructor(executable: string, args: string[], onEvent: (event: Reply) => void) {
    const child = this.process = spawn(executable, args, { windowsHide: true, stdio: "pipe" });
    this.exited = new Promise<void>(resolve => {
      child.once("close", (code, signal) => {
        for (const pending of this.pending.values()) {
          clearTimeout(pending.timer);
          pending.reject(new Error(this.failure || ("窗口助手已退出 (" + (code ?? signal) + ")")));
        }
        this.pending.clear();
        resolve();
      });
    });
    child.on("error", error => { this.failure = error.message; });
    child.stdin.on("error", () => {});
    child.stderr.on("data", buffer => { this.failure = String(buffer).trim().slice(0, 200); });
    createInterface({ input: child.stdout }).on("line", line => {
      let message;
      try { message = JSON.parse(line.replace(/^\uFEFF/, "")); } catch { return; }
      if (!message || typeof message !== "object") return;
      if (message.event) {
        if (message.event === "error") this.failure = String(message.error);
        onEvent(message);
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.ok) pending.resolve(message.result ?? {});
      else pending.reject(new Error(String(message.error ?? "窗口操作未完成")));
    });
  }

  request(op: string, payload: Reply = {}, timeout: number | null = 3500): Promise<Reply> {
    if (!this.process.stdin.writable) return Promise.reject(new Error("窗口助手不可用"));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = timeout === null ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("窗口操作超时：" + op));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.process.stdin.write(JSON.stringify({ id, op, ...payload }) + "\n", error => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }
}
