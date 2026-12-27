import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { notebookReaderAssets } from "../../bundled-plugins/com.mangoo.notebook/src/web/readers/readerAssets.vite";

const PREVIEW_STAGE_MODULES = new Set([
  "CentralPreviewStage.tsx",
  "DoublePageSpreadStage.tsx",
  "MangaScrollStage.tsx",
  "MediaPreview.tsx",
  "PreviewCanvas.tsx",
  "PreviewFailureNotice.tsx",
  "PreviewScrubberBar.tsx",
  "VideoPlaybackControls.tsx"
]);

function resolveManualChunk(id: string): string | undefined {
  const normalized = id.replace(/\\/g, "/");
  if (normalized.includes("/node_modules/pdfjs-dist/")) {
    return "vendor-pdfjs";
  }
  if (
    normalized.includes("/node_modules/react/") ||
    normalized.includes("/node_modules/react-dom/") ||
    normalized.includes("/node_modules/scheduler/")
  ) {
    return "vendor-react";
  }
  if (normalized.includes("/node_modules/@phosphor-icons/")) {
    return "vendor-icons";
  }
  if (normalized.includes("/node_modules/@tanstack/")) {
    return "vendor-query";
  }
  if (normalized.endsWith("/features/library/identityFluentPathsPart1.ts")) {
    return "identity-fluent-1";
  }
  if (normalized.endsWith("/features/library/identityFluentPathsPart2.ts")) {
    return "identity-fluent-2";
  }
  if (normalized.endsWith("/features/library/identityFluentPathsPart3.ts")) {
    return "identity-fluent-3";
  }
  if (normalized.endsWith("/features/library/materialThemeData.json")) {
    return "identity-material";
  }
  if (
    normalized.endsWith("/features/library/identityCatalog.ts") ||
    normalized.endsWith("/features/library/identityTypographicCatalog.ts") ||
    normalized.endsWith("/features/library/identityTypographicPaths.ts")
  ) {
    return "identity-catalog";
  }
  if (normalized.endsWith("/features/preview/previewScrubberOptical.ts")) {
    return "preview-optical";
  }
  const previewPrefix = "/features/preview/";
  const previewIdx = normalized.lastIndexOf(previewPrefix);
  if (previewIdx !== -1) {
    const file = normalized.slice(previewIdx + previewPrefix.length);
    if (PREVIEW_STAGE_MODULES.has(file)) {
      return "preview-stage";
    }
  }
  return undefined;
}

export default defineConfig({
  plugins: [react(), notebookReaderAssets()],
  resolve: {
    alias: [
      { find: /^pdfjs-dist$/, replacement: "pdfjs-dist/build/pdf.min.mjs" }
    ]
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: resolveManualChunk
      }
    }
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    headers: {
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://127.0.0.1:*; media-src 'self' blob: http://127.0.0.1:*; connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:*; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'"
    }
  },
  // Keep preview available for browser-only inspection. Packaged desktop builds
  // load this same bundle from the Electron-owned Core process instead.
  preview: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
    headers: {
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://127.0.0.1:*; media-src 'self' blob: http://127.0.0.1:*; connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:*; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'"
    }
  }
});
