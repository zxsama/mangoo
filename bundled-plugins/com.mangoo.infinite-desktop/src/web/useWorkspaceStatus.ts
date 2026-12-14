import { useEffect, useState } from "react";
import type { DesktopStore } from "./store.ts";

interface Feedback {
  text: string;
  token?: object;
  undoable: boolean;
}

export function useWorkspaceStatus(store: DesktopStore, starting: ReadonlyMap<string, string>) {
  const [notice, setNotice] = useState("");
  const [feedback, setFeedback] = useState<Feedback>();
  const [showLaunch, setShowLaunch] = useState(false);
  const pending = starting.size > 0;
  useEffect(() => {
    if (!pending) {
      setShowLaunch(false);
      return;
    }
    const timer = setTimeout(() => setShowLaunch(true), 320);
    return () => clearTimeout(timer);
  }, [pending]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  const valid = feedback && feedback.token === store.undoToken &&
    (feedback.undoable || !store.snapshotDirty) && !store.error && !notice && !pending;
  useEffect(() => {
    if (!feedback) return;
    if (!valid) { setFeedback(undefined); return; }
    const timer = setTimeout(() => setFeedback(undefined), feedback.undoable ? 5000 : 2400);
    return () => clearTimeout(timer);
  }, [feedback, valid]);
  const progress = pending && showLaunch
    ? (starting.size === 1 ? "正在启动 " + starting.values().next().value : `正在启动 ${starting.size} 个窗口`) : "";
  return {
    text: store.error || notice || progress || (valid ? feedback.text : ""),
    undoable: valid && feedback.undoable,
    setNotice,
    confirm(text: string, undoable = false) {
      setFeedback({ text, token: store.undoToken, undoable });
    },
    dismiss() {
      if (notice) setNotice("");
      else if (progress) setShowLaunch(false);
      else setFeedback(undefined);
    }
  };
}
