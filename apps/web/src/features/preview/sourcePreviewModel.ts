export type SourceLineEnding = "\r\n" | "\n";

export function detectSourceLineEnding(text: string): SourceLineEnding {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

export function normalizeSourceDocText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function applySourceLineEnding(
  docText: string,
  lineEnding: SourceLineEnding
): string {
  if (lineEnding === "\r\n") {
    return docText.replace(/\r\n?/g, "\n").replace(/\n/g, "\r\n");
  }
  return docText;
}

export function shouldAutoSaveSourceDocument(state: {
  editable: boolean;
  hasUserEdits: boolean;
  currentDocText: string;
  savedDocText: string;
}): boolean {
  return (
    state.editable &&
    state.hasUserEdits &&
    state.currentDocText !== state.savedDocText
  );
}
