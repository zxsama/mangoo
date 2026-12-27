import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export type MainWindowCloseAction = "exit" | "minimize-to-tray";

export function isMainWindowCloseAction(value: unknown): value is MainWindowCloseAction {
  return value === "exit" || value === "minimize-to-tray";
}

function readMainWindowCloseAction(file: string): MainWindowCloseAction {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { mainWindowCloseAction?: unknown };
    return isMainWindowCloseAction(parsed?.mainWindowCloseAction)
      ? parsed.mainWindowCloseAction
      : "exit";
  } catch {
    return "exit";
  }
}

export function createWindowCloseAction(userDataDir: string) {
  const file = path.join(userDataDir, "window-close-action.json");
  let action: MainWindowCloseAction = readMainWindowCloseAction(file);

  function setAction(next: MainWindowCloseAction): void {
    if (next === action) return;
    const temp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ mainWindowCloseAction: next }), "utf8");
      renameSync(temp, file);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
    action = next;
  }

  return {
    get action(): MainWindowCloseAction {
      return action;
    },
    setAction
  };
}
