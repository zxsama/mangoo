export interface DocumentPage {
  title: string;
  html: string;
}

export function escapeMarkup(text: string): string {
  return text.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

// Sandboxed readers can report the OS scheme even when the Electron pane uses
// a different one. Pass the pane's actual scheme into the isolated document.
export function notebookPaneScheme(): "dark" | "light" {
  const schemes = getComputedStyle(document.documentElement).colorScheme.split(/\s+/);
  return schemes.includes("dark") && (!schemes.includes("light") || matchMedia("(prefers-color-scheme: dark)").matches)
    ? "dark" : "light";
}

export function readerDocument(html: string): string {
  const css = `
    html { color-scheme: ${notebookPaneScheme()} }
    body {
      margin: 0; padding: 18px clamp(12px, 4vw, 24px); color: CanvasText; background: transparent;
      font: 16px/1.65 system-ui, sans-serif; overflow-wrap: anywhere;
    }
    h1,h2,h3 { line-height: 1.3 }
    table { border-collapse: collapse }
    td,th { border: 1px solid color-mix(in srgb, currentColor 32%, transparent); padding: .3em .65em; white-space: pre-wrap }
    img { max-width: 100%; height: auto }
    pre { white-space: pre-wrap }
    blockquote { margin-inline: 0; border-inline-start: 3px solid color-mix(in srgb, currentColor 48%, transparent); padding-inline-start: 1em }
    p { margin: .45em 0 }
  `;
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>${css}</style><body>${html}</body>`;
}
