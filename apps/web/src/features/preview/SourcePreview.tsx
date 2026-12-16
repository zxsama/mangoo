import { useEffect, useRef, useState } from "react";
import { HighlightStyle, LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import type { TextPreviewResponse } from "@mangoo/core-client";
import { copyText } from "../../core/desktop";
import { Check, Code, Copy, Search } from "../../design/icons";
import { LiquidGlassButton } from "../../design/liquid-glass";
import { languageHint } from "./documentSource";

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

export default function SourcePreview({ fileName, content }: { fileName: string; content: TextPreviewResponse }) {
  const parent = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const [wrap, setWrap] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle");
  const [language, setLanguage] = useState("纯文本");
  useEffect(() => {
    let disposed = false;
    const view = new EditorView({
      parent: parent.current!,
      doc: content.text,
      extensions: [
        EditorState.readOnly.of(true), EditorView.editable.of(false),
        EditorView.contentAttributes.of({ tabindex: "0", "aria-label": "只读代码预览" }),
        EditorView.theme({}, { dark: true }), lineNumbers(), phrases, search({ top: true }),
        keymap.of(searchKeymap), wrapping.of([]), syntax.of([]), syntaxHighlighting(syntaxColors)
      ]
    });
    editor.current = view;
    const hint = languageHint(fileName);
    const description = hint ? LanguageDescription.matchLanguageName(languages, hint, false)
      : LanguageDescription.matchFilename(languages, fileName);
    if (description) {
      void description.load().then(support => {
        if (disposed) return;
        view.dispatch({ effects: syntax.reconfigure(support) });
        setLanguage(description.name);
      }).catch(() => { if (!disposed) setLanguage("纯文本"); });
    }
    return () => { disposed = true; editor.current = null; view.destroy(); };
  }, [fileName, content.text]);
  useEffect(() => {
    if (copyState === "idle") return;
    const timer = window.setTimeout(() => setCopyState("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [copyState]);
  const copied = copyState === "copied";
  const copyLabel = copied ? "已复制" : copyState === "error" ? "复制失败" : content.truncated ? "复制已加载部分" : "复制";
  return (
    <div className="source-preview">
      <div className="document-preview-bar">
        <Code size={15} /><strong>{language}</strong>
        <span className="source-encoding">{content.encoding}</span>
        {content.truncated && <span className="source-truncated" title="仅显示前 512 KiB，可用系统应用查看全文">前 512 KiB</span>}
        <div className="document-preview-actions">
          <LiquidGlassButton type="button" tone="control" title="查找 (Ctrl+F)" aria-label="查找" onClick={() => {
            if (editor.current) openSearchPanel(editor.current);
          }}><Search size={15} /></LiquidGlassButton>
          <LiquidGlassButton type="button" tone="control" active={wrap} aria-pressed={wrap} onClick={() => {
            editor.current?.dispatch({ effects: wrapping.reconfigure(wrap ? [] : EditorView.lineWrapping) });
            setWrap(!wrap);
          }}>自动换行</LiquidGlassButton>
          <LiquidGlassButton type="button" tone="control" aria-label={copyLabel} title={copyLabel} onClick={async () => {
            const ok = await copyText(content.text).catch(() => false);
            setCopyState(ok ? "copied" : "error");
          }}>{copied ? <Check size={15} /> : <Copy size={15} />}<span aria-live="polite">{copyLabel}</span></LiquidGlassButton>
        </div>
      </div>
      <div className="source-preview-editor" ref={parent} />
    </div>
  );
}
