import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { CoreApiError, type SaveTextPreviewResponse, type TextPreviewResponse } from "@mangoo/core-client";
import { copyText } from "../../core/desktop";
import { Check, Code, Copy, Search } from "../../design/icons";
import { LiquidGlassButton } from "../../design/liquid-glass";
import { sourceLanguage } from "./sourceLanguages";
import {
  applySourceLineEnding,
  detectSourceLineEnding,
  normalizeSourceDocText,
  shouldAutoSaveSourceDocument,
  type SourceLineEnding
} from "./sourcePreviewModel";

export {
  applySourceLineEnding,
  detectSourceLineEnding,
  normalizeSourceDocText,
  shouldAutoSaveSourceDocument,
  type SourceLineEnding
};

const syntaxColors = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.operatorKeyword], color: "#cfacfc" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "#9eddb4" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "#f5bf82" },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName], color: "#76d7df" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.heading], color: "#92c7ff" },
  { tag: [tags.propertyName, tags.attributeName], color: "#edafca" },
  { tag: [tags.comment, tags.meta], color: "#98a9bc", fontStyle: "italic" },
  { tag: tags.link, color: "#9fceff", textDecoration: "underline" }
]);
const phrases = EditorState.phrases.of({
  "Find": "查找", "next": "下一个", "previous": "上一个", "all": "全部", "match case": "区分大小写",
  "regexp": "正则", "by word": "全词", "close": "关闭", "No results": "无匹配", "Go to line": "跳转到行"
});
const wrapping = new Compartment();
const syntax = new Compartment();

type SaveStatus = "idle" | "dirty" | "saving" | "saved" | "conflict" | "error";

export default function SourcePreview({
  fileId,
  fileName,
  content,
  contentVersion,
  flushSaveRef,
  onSaveTextPreview,
  onSavedContent
}: {
  fileId: number;
  fileName: string;
  content: TextPreviewResponse;
  contentVersion?: string;
  flushSaveRef?: MutableRefObject<(() => Promise<boolean>) | null>;
  onSaveTextPreview?: (
    fileId: number,
    text: string,
    expectedContentVersion: string
  ) => Promise<SaveTextPreviewResponse>;
  onSavedContent?: (preview: TextPreviewResponse) => void;
}) {
  const parent = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const mountedRef = useRef(true);
  const [wrap, setWrap] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle");
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [encoding, setEncoding] = useState(content.encoding);
  const [language, setLanguage] = useState("纯文本");
  const editable = !content.truncated;

  const fileIdRef = useRef(fileId);
  fileIdRef.current = fileId;
  const versionByFileIdRef = useRef<Map<number, string>>(
    new Map([[fileId, contentVersion ?? ""]])
  );
  if (contentVersion && !versionByFileIdRef.current.has(fileId)) {
    versionByFileIdRef.current.set(fileId, contentVersion);
  }
  const lineEndingRef = useRef<SourceLineEnding>(detectSourceLineEnding(content.text));
  const savedDocTextRef = useRef(normalizeSourceDocText(content.text));
  const latestDocTextRef = useRef(normalizeSourceDocText(content.text));
  const hasUserEditsRef = useRef(false);
  const saveInFlightRef = useRef<Promise<boolean> | null>(null);
  const pendingResaveRef = useRef(false);
  const saveHandlerRef = useRef(onSaveTextPreview);
  saveHandlerRef.current = onSaveTextPreview;
  const onSavedContentRef = useRef(onSavedContent);
  onSavedContentRef.current = onSavedContent;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (contentVersion && !saveInFlightRef.current) {
      versionByFileIdRef.current.set(fileId, contentVersion);
    }
  }, [contentVersion, fileId]);

  useEffect(() => {
    setEncoding(content.encoding);
  }, [content.encoding]);

  const flushSave = useCallback(async (): Promise<boolean> => {
    if (!editable) return true;
    const saveHandler = saveHandlerRef.current;
    if (!saveHandler) return true;

    const currentDocText = editor.current?.state.doc.toString() ?? latestDocTextRef.current;
    latestDocTextRef.current = currentDocText;
    if (
      !shouldAutoSaveSourceDocument({
        editable,
        hasUserEdits: hasUserEditsRef.current,
        currentDocText,
        savedDocText: savedDocTextRef.current
      })
    ) {
      if (mountedRef.current && saveStatus === "dirty") {
        setSaveStatus("idle");
      }
      return true;
    }

    if (saveInFlightRef.current) {
      pendingResaveRef.current = true;
      return saveInFlightRef.current;
    }

    const targetFileId = fileIdRef.current;
    const expectedVersion = versionByFileIdRef.current.get(targetFileId) ?? "";
    const docTextToSave = currentDocText;
    const wireTextToSave = applySourceLineEnding(docTextToSave, lineEndingRef.current);
    if (mountedRef.current) {
      setSaveStatus("saving");
    }

    const task = (async () => {
      try {
        const result = await saveHandler(targetFileId, wireTextToSave, expectedVersion);
        if (fileIdRef.current === targetFileId) {
          savedDocTextRef.current = docTextToSave;
          if (result.media.contentVersion) {
            versionByFileIdRef.current.set(targetFileId, result.media.contentVersion);
          }
          const stillDirty = latestDocTextRef.current !== savedDocTextRef.current;
          hasUserEditsRef.current = stillDirty;
          if (mountedRef.current) {
            setEncoding(result.preview.encoding);
            onSavedContentRef.current?.(result.preview);
            setSaveStatus(stillDirty ? "dirty" : "saved");
          }
        }
        return true;
      } catch (cause) {
        if (mountedRef.current && fileIdRef.current === targetFileId) {
          if (cause instanceof CoreApiError && cause.status === 409) {
            setSaveStatus("conflict");
          } else {
            setSaveStatus("error");
          }
        }
        return false;
      } finally {
        saveInFlightRef.current = null;
        if (
          pendingResaveRef.current &&
          fileIdRef.current === targetFileId &&
          shouldAutoSaveSourceDocument({
            editable,
            hasUserEdits: hasUserEditsRef.current,
            currentDocText: latestDocTextRef.current,
            savedDocText: savedDocTextRef.current
          })
        ) {
          pendingResaveRef.current = false;
          void flushSave();
        } else {
          pendingResaveRef.current = false;
        }
      }
    })();

    saveInFlightRef.current = task;
    return task;
  }, [editable, saveStatus]);

  const flushSaveCallbackRef = useRef(flushSave);
  flushSaveCallbackRef.current = flushSave;

  useEffect(() => {
    if (!flushSaveRef) return undefined;
    flushSaveRef.current = () => flushSaveCallbackRef.current();
    return () => {
      if (flushSaveRef.current) {
        flushSaveRef.current = null;
      }
    };
  }, [flushSaveRef]);

  useEffect(() => {
    if (!editable) return undefined;
    const triggerSave = () => {
      void flushSaveCallbackRef.current();
    };
    const handleVisibility = () => {
      if (document.hidden) triggerSave();
    };
    window.addEventListener("blur", triggerSave);
    window.addEventListener("pagehide", triggerSave);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("blur", triggerSave);
      window.removeEventListener("pagehide", triggerSave);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [editable]);

  useEffect(() => {
    if (saveStatus !== "saved") return undefined;
    const timer = window.setTimeout(() => {
      setSaveStatus((current) => (current === "saved" ? "idle" : current));
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [saveStatus]);

  const latestPropTextRef = useRef(content.text);
  latestPropTextRef.current = content.text;
  useEffect(() => {
    let disposed = false;
    const effectFileId = fileId;
    const startText = latestPropTextRef.current;
    const effectLineEnding = detectSourceLineEnding(startText);
    lineEndingRef.current = effectLineEnding;
    hasUserEditsRef.current = false;
    setSaveStatus("idle");

    const extensions = [
      EditorState.readOnly.of(!editable),
      EditorView.editable.of(editable),
      EditorView.contentAttributes.of({
        tabindex: "0",
        "aria-label": editable ? "文本编辑器" : "只读代码预览"
      }),
      EditorView.theme({}, { dark: true }),
      lineNumbers(),
      phrases,
      search({ top: true }),
      wrapping.of([]),
      syntax.of([]),
      syntaxHighlighting(syntaxColors)
    ];

    if (editable) {
      extensions.push(
        history(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              void flushSaveCallbackRef.current();
              return true;
            }
          },
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap
        ]),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          const nextDocText = update.state.doc.toString();
          latestDocTextRef.current = nextDocText;
          const dirty = nextDocText !== savedDocTextRef.current;
          hasUserEditsRef.current = dirty;
          setSaveStatus(dirty ? "dirty" : "idle");
        }),
        EditorView.domEventHandlers({
          blur: () => {
            void flushSaveCallbackRef.current();
          }
        })
      );
    } else {
      extensions.push(keymap.of(searchKeymap));
    }

    const view = new EditorView({
      parent: parent.current!,
      doc: startText,
      extensions
    });
    const initialDocText = view.state.doc.toString();
    savedDocTextRef.current = initialDocText;
    latestDocTextRef.current = initialDocText;
    hasUserEditsRef.current = false;
    editor.current = view;
    const description = sourceLanguage(fileName);
    if (description) {
      void description.load().then(support => {
        if (disposed) return;
        view.dispatch({ effects: syntax.reconfigure(support) });
        setLanguage(description.name);
      }).catch(() => { if (!disposed) setLanguage("纯文本"); });
    }
    return () => {
      disposed = true;
      if (editable) {
        const finalDocText = view.state.doc.toString();
        latestDocTextRef.current = finalDocText;
        const shouldSave = shouldAutoSaveSourceDocument({
          editable,
          hasUserEdits: hasUserEditsRef.current,
          currentDocText: finalDocText,
          savedDocText: savedDocTextRef.current
        });
        if (shouldSave && saveHandlerRef.current && !saveInFlightRef.current) {
          const effectVersion = versionByFileIdRef.current.get(effectFileId) ?? "";
          const wireText = applySourceLineEnding(finalDocText, effectLineEnding);
          void saveHandlerRef.current(effectFileId, wireText, effectVersion).catch(() => {});
        }
      }
      editor.current = null;
      view.destroy();
    };
  }, [editable, fileId, fileName]);

  useEffect(() => {
    if (copyState === "idle") return;
    const timer = window.setTimeout(() => setCopyState("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [copyState]);

  const copied = copyState === "copied";
  const copyLabel = copied ? "已复制" : copyState === "error" ? "复制失败" : content.truncated ? "复制已加载部分" : "复制";
  const saveStatusText =
    saveStatus === "saving"
      ? "正在保存…"
      : saveStatus === "saved"
        ? "已自动保存"
        : saveStatus === "dirty"
          ? "已修改"
          : saveStatus === "conflict"
            ? "文件已变更，未保存"
            : saveStatus === "error"
              ? "保存失败"
              : null;

  return (
    <div className="source-preview">
      <div className="document-preview-bar">
        <Code size={15} /><strong>{language}</strong>
        <span className="source-encoding">{encoding}</span>
        {content.truncated ? (
          <span className="source-truncated" title="仅显示前 512 KiB，超出编辑上限以只读方式打开">
            前 512 KiB · 只读
          </span>
        ) : saveStatusText ? (
          <span
            aria-live="polite"
            className="source-save-status"
            data-save-status={saveStatus}
          >
            {saveStatusText}
          </span>
        ) : null}
        <div className="document-preview-actions">
          <LiquidGlassButton type="button" tone="control" title="查找 (Ctrl+F)" aria-label="查找" onClick={() => {
            if (editor.current) openSearchPanel(editor.current);
          }}><Search size={15} /></LiquidGlassButton>
          <LiquidGlassButton type="button" tone="control" active={wrap} aria-pressed={wrap} onClick={() => {
            editor.current?.dispatch({ effects: wrapping.reconfigure(wrap ? [] : EditorView.lineWrapping) });
            setWrap(!wrap);
          }}>自动换行</LiquidGlassButton>
          <LiquidGlassButton type="button" tone="control" aria-label={copyLabel} title={copyLabel} onClick={async () => {
            const textToCopy = applySourceLineEnding(
              editor.current?.state.doc.toString() ?? latestDocTextRef.current,
              lineEndingRef.current
            );
            const ok = await copyText(textToCopy).catch(() => false);
            setCopyState(ok ? "copied" : "error");
          }}>{copied ? <Check size={15} /> : <Copy size={15} />}<span aria-live="polite">{copyLabel}</span></LiquidGlassButton>
        </div>
      </div>
      <div
        className="source-preview-editor"
        data-damped-wheel="off"
        data-native-scrollbar="true"
        ref={parent}
      />
    </div>
  );
}
