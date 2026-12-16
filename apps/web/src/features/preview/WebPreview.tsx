import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import DOMPurify from "dompurify";
import type { DesktopWebPreview, WebPreviewState } from "@mangoo/notification-contract";
import { getDesktopBridge } from "../../core/desktop";
import { Camera, Check, ChevronLeft, Code, ExternalLink, RefreshCw } from "../../design/icons";
import { LiquidGlassButton } from "../../design/liquid-glass";
import { useOverlayStack } from "../../design/overlays";

function localDocument(html: string) {
  const clean = DOMPurify.sanitize(html, {
    WHOLE_DOCUMENT: true,
    USE_PROFILES: { html: true, svg: true },
    FORBID_TAGS: ["base", "meta", "link", "iframe", "object", "embed", "form", "script", "foreignObject"],
    FORBID_ATTR: ["target", "href", "xlink:href", "action", "formaction", "srcset", "ping", "autofocus"]
  });
  const policy = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'";
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><style>body{overflow-wrap:anywhere}</style>${clean}`;
}

type CoverProps = { hasCover: boolean; saveCover?: (image: Blob) => Promise<boolean> };
type Props = CoverProps & { name: string; address: string | null; html: string | null; onSource: () => void; onClose: () => void };

export default function WebPreview({ name, address, html, onSource, onClose, ...cover }: Props) {
  const source = useMemo(() => html === null ? undefined : localDocument(html), [html]);
  const bridge = getDesktopBridge()?.webPreview;
  if (address && bridge) return <DesktopPage {...cover} address={address} bridge={bridge} onSource={onSource} onClose={onClose} />;
  return <>
    <div className="document-preview-bar">
      <span className="document-address" title={address ?? name}>{address ?? "本地网页 · 静态预览"}</span>
      <div className="document-preview-actions">
        <LiquidGlassButton tone="control" type="button" onClick={onSource}><Code size={15} />源码</LiquidGlassButton>
        {address && <a data-interactive-pointer-target="true" className="web-preview-external"
          href={address} target="_blank" rel="noopener noreferrer" title="在浏览器打开"><ExternalLink size={15} />浏览器打开</a>}
      </div>
    </div>
    <iframe name="mangoo-local-document" className="document-web-frame" title={name}
      sandbox={address ? "allow-scripts allow-forms" : ""} referrerPolicy="no-referrer"
      src={address ?? undefined} srcDoc={source} />
  </>;
}

function DesktopPage({ address, bridge, onSource, onClose, hasCover, saveCover }: CoverProps & {
  address: string;
  bridge: DesktopWebPreview;
  onSource: () => void;
  onClose: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [id] = useState(() => crypto.randomUUID());
  const [state, setState] = useState<WebPreviewState>({ id, url: address, status: "loading", canGoBack: false });
  const close = useRef(onClose);
  close.current = onClose;
  const overlayOpen = !!useOverlayStack().activeRootId;
  const hidden = overlayOpen || state.status === "failed";
  const [externalFailed, setExternalFailed] = useState(false);
  const [saving, setSaving] = useState<"saving" | "saved" | "failed" | null>(null);
  const linked = useRef(false);
  const coverLabel = saving === "saving" ? "正在保存" : saving === "saved" ? "已保存" : saving === "failed" ? "重试截图" :
    hasCover ? "替换缩略图" : "设为缩略图";
  useEffect(() => {
    if (saving !== "saved") return;
    const timeout = window.setTimeout(() => setSaving(null), 1800);
    return () => window.clearTimeout(timeout);
  }, [saving]);

  async function capture() {
    if (!saveCover || saving === "saving" || state.status !== "ready") return;
    setSaving("saving");
    try {
      const bytes = await bridge.capture(id);
      if (!linked.current) return;
      const saved = bytes && await saveCover(new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }));
      setSaving(saved ? "saved" : "failed");
    } catch {
      setSaving("failed");
    }
  }
  useLayoutEffect(() => {
    let current = true;
    linked.current = true;
    const unsubscribe = bridge.subscribe(next => {
      if (next.id !== id) return;
      if (next.status === "escape") close.current();
      else setState(next);
    });
    void bridge.request({ id, action: "open", url: address }).catch(() => false).then(opened => {
      if (!opened && current) setState(previous => ({ ...previous, status: "failed" }));
    });
    return () => {
      current = false;
      linked.current = false;
      unsubscribe();
      void bridge.request({ id, action: "close" }).catch(() => undefined);
    };
  }, [address, id, bridge]);
  useEffect(() => {
    const target = host.current;
    if (!target) return;
    const sync = () => {
      const { x, y, width, height } = target.getBoundingClientRect();
      const bounds = hidden || document.hidden ? null : { x, y, width, height };
      void bridge.request({ id, action: "layout", bounds }).catch(() => undefined);
    };
    const observer = new ResizeObserver(sync);
    observer.observe(target);
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("resize", sync);
    sync();
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("resize", sync);
    };
  }, [bridge, id, hidden]);

  return <>
    <div className="document-preview-bar">
      <LiquidGlassButton tone="control" type="button" disabled={!state.canGoBack} aria-label="后退"
        onClick={() => void bridge.request({ id, action: "back" })}><ChevronLeft size={15} /></LiquidGlassButton>
      <LiquidGlassButton tone="control" type="button" aria-label="重新加载"
        onClick={() => void bridge.request({ id, action: "reload" })}><RefreshCw size={15} /></LiquidGlassButton>
      <span className="document-address" title={state.url}>{state.url}</span>
      <div className="document-preview-actions">
        {saveCover && <LiquidGlassButton tone="control" type="button" disabled={state.status !== "ready" || saving === "saving"}
          onClick={capture} aria-label={coverLabel} title={`将网页当前可见区域${hasCover ? "保存为新的缩略图" : "设为缩略图"}`}>
          {saving === "saved" ? <Check size={15} /> : <Camera size={15} />}<span aria-live="polite">{coverLabel}</span>
        </LiquidGlassButton>}
        <LiquidGlassButton tone="control" type="button" title="查看快捷方式" aria-label="查看快捷方式" onClick={onSource}><Code size={15} /></LiquidGlassButton>
        <LiquidGlassButton tone="control" type="button" aria-label="在浏览器打开" onClick={async () => {
          setExternalFailed(!await bridge.request({ id, action: "external" }).catch(() => false));
        }}><ExternalLink size={15} /><span>{externalFailed ? "打开失败" : "浏览器打开"}</span></LiquidGlassButton>
      </div>
    </div>
    <div className="document-preview-status" ref={host} aria-live="polite">
      {state.status === "loading" ? "正在载入网页" : state.status === "failed" ? "无法载入此网页，请检查链接或在浏览器中打开。" : null}
    </div>
  </>;
}
