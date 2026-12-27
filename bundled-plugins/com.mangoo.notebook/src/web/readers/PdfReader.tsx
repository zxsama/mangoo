import { useEffect, useRef, useState } from "react";
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { icons } from "@mangoo/web/plugin-host";
import { readerAssetUrl } from "./readerAssetUrl";

GlobalWorkerOptions.workerSrc = workerUrl;

const PDF_CSS_SCALE = 96 / 72;
const MIN_ZOOM = 0.25, MAX_ZOOM = 4, ZOOM_STEP = 0.25;
// Both the staging and visible canvas are bounded (at most 64 MiB combined).
const MAX_CANVAS_PIXELS = 8 * 1024 * 1024, MAX_CANVAS_SIDE = 8192;

export default function PdfReader({ blob, view }: { blob: Blob; view?: { page?: number } }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(view?.page ?? 1);
  const navigate = (next: number) => {
    if (view) view.page = next;
    scroller.current?.scrollTo(0, 0);
    setPage(next);
  };
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const [scale, setScale] = useState(1);
  const [width, setWidth] = useState(0);
  const [rendering, setRendering] = useState(true);
  const [error, setError] = useState("");
  const changeZoom = (step: number) => setZoom(current => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM,
    Math.round(((current === "fit" ? scale : current) + step) * 100) / 100)));
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () => setWidth(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    let disposed = false;
    let task: ReturnType<typeof getDocument> | undefined;
    setPdf(undefined); setError(""); setZoom("fit");
    void blob.arrayBuffer().then(async data => {
      if (disposed) return;
      task = getDocument({ data, useSystemFonts: true, useWasm: false, useWorkerFetch: true,
        cMapUrl: readerAssetUrl("cmaps/"), cMapPacked: true, standardFontDataUrl: readerAssetUrl("standard_fonts/"),
        iccUrl: readerAssetUrl("iccs/"), wasmUrl: readerAssetUrl("wasm/") });
      const result = await task.promise;
      if (!disposed) { setPage(Math.max(1, Math.min(view?.page ?? 1, result.numPages))); setPdf(result); }
    }).catch(cause => { if (!disposed) setError(String(cause)); });
    return () => { disposed = true; void task?.destroy(); };
  }, [blob, view]);
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    if (!pdf) {
      element.width = 0; element.height = 0;
      setRendering(true);
      return;
    }
    setRendering(true);
    if (width <= 0) return;
    setError("");
    let disposed = false;
    let cancel: (() => void) | undefined;
    void pdf.getPage(page).then(async model => {
      if (disposed) return;
      const bounds = model.getViewport({ scale: PDF_CSS_SCALE });
      const nextScale = zoom === "fit" ? Math.min(MAX_ZOOM, width / bounds.width) : zoom;
      setScale(nextScale);
      const viewport = model.getViewport({ scale: PDF_CSS_SCALE * nextScale });
      const resolution = Math.min(window.devicePixelRatio || 1,
        Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)),
        MAX_CANVAS_SIDE / viewport.width, MAX_CANVAS_SIDE / viewport.height);
      // Keep the outgoing page visible until the staging canvas finishes rendering,
      // then publish pixels atomically to avoid blank flicker.
      const staging = document.createElement("canvas");
      staging.width = Math.max(1, Math.floor(viewport.width * resolution));
      staging.height = Math.max(1, Math.floor(viewport.height * resolution));
      try {
        const task = model.render({ canvas: staging, viewport,
          transform: [resolution, 0, 0, resolution, 0, 0] });
        cancel = () => task.cancel();
        await task.promise;
        if (disposed) return;
        element.width = staging.width; element.height = staging.height;
        element.style.width = `${viewport.width}px`; element.style.height = `${viewport.height}px`;
        element.getContext("2d")?.drawImage(staging, 0, 0);
        if (
          typeof element.animate === "function" &&
          !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
        ) {
          element.animate(
            [{ opacity: 0.84 }, { opacity: 1 }],
            { duration: 170, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
          );
        }
        setRendering(false);
      } finally { staging.width = 0; staging.height = 0; }
    }).catch(cause => { if (!disposed) { setError(String(cause)); setRendering(false); } });
    return () => { disposed = true; cancel?.(); };
  }, [pdf, page, zoom, width]);
  return <div className="notebook-pdf"><div className="notebook-reader-nav" role="group" aria-label="PDF 阅读控制">
    <div role="group" aria-label="PDF 翻页">
      <button type="button" title="上一页" aria-label="上一页" disabled={page <= 1} onClick={() => navigate(page - 1)}><icons.ChevronLeft size={16} /></button>
      <span aria-live="polite">{page} / {pdf?.numPages ?? "…"}</span>
      <button type="button" title="下一页" aria-label="下一页" disabled={!pdf || page >= pdf.numPages} onClick={() => navigate(page + 1)}><icons.ChevronRight size={16} /></button>
    </div>
    <div role="group" aria-label="PDF 显示大小">
      <button type="button" title="适合宽度" aria-label="适合宽度" aria-pressed={zoom === "fit"} disabled={!pdf} onClick={() => setZoom("fit")}><span data-button-content aria-hidden="true">↔</span></button>
      <button type="button" title="实际大小（100%）" aria-label="实际大小（100%）" aria-pressed={zoom === 1} disabled={!pdf} onClick={() => setZoom(1)}><span data-button-content aria-hidden="true">1:1</span></button>
    </div>
    <div role="group" aria-label="PDF 手动缩放">
      <button type="button" title="缩小 PDF" aria-label="缩小 PDF" disabled={!pdf || (zoom === "fit" ? scale : zoom) <= MIN_ZOOM} onClick={() => changeZoom(-ZOOM_STEP)}><icons.Minus size={16} /></button>
      <output aria-label="PDF 缩放比例" aria-live="polite">{Math.round((zoom === "fit" ? scale : zoom) * 100)}%</output>
      <button type="button" title="放大 PDF" aria-label="放大 PDF" disabled={!pdf || (zoom === "fit" ? scale : zoom) >= MAX_ZOOM} onClick={() => changeZoom(ZOOM_STEP)}><icons.Plus size={16} /></button>
    </div>
  </div>{error && <p role="alert">{error}</p>}
    <div ref={scroller} className="notebook-pdf-viewport" role="region" tabIndex={0} aria-label="PDF 页面，可滚动查看" aria-busy={rendering && !error}>
      <canvas ref={canvas} aria-label={`PDF 第 ${page} 页`} />
    </div>
  </div>;
}
