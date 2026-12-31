import assert from "node:assert/strict";
import test from "node:test";
import {
  applySourceLineEnding,
  detectSourceLineEnding,
  normalizeSourceDocText,
  shouldAutoSaveSourceDocument
} from "../../src/features/preview/sourcePreviewModel.ts";

test("detectSourceLineEnding detects CRLF vs LF", () => {
  assert.equal(detectSourceLineEnding("{\r\n  \"a\": 1\r\n}\r\n"), "\r\n");
  assert.equal(detectSourceLineEnding("{\n  \"a\": 1\n}\n"), "\n");
  assert.equal(detectSourceLineEnding("single line"), "\n");
});

test("normalizeSourceDocText and applySourceLineEnding round-trip CRLF files losslessly", () => {
  const originalCrlf = "{\r\n  \"name\": \"trader\",\r\n  \"count\": 2\r\n}\r\n";
  const lineEnding = detectSourceLineEnding(originalCrlf);
  const normalized = normalizeSourceDocText(originalCrlf);

  assert.equal(lineEnding, "\r\n");
  assert.equal(normalized, "{\n  \"name\": \"trader\",\n  \"count\": 2\n}\n");
  assert.equal(applySourceLineEnding(normalized, lineEnding), originalCrlf);

  // User edit in CodeMirror (LF doc) saves back with original CRLF endings
  const editedDoc = normalized.replace("\"count\": 2", "\"count\": 3");
  assert.equal(
    applySourceLineEnding(editedDoc, lineEnding),
    "{\r\n  \"name\": \"trader\",\r\n  \"count\": 3\r\n}\r\n"
  );
});

test("shouldAutoSaveSourceDocument never triggers on unmodified CRLF preview load", () => {
  const originalCrlf = "line1\r\nline2\r\n";
  const normalized = normalizeSourceDocText(originalCrlf);

  assert.equal(
    shouldAutoSaveSourceDocument({
      editable: true,
      hasUserEdits: false,
      currentDocText: normalized,
      savedDocText: normalized
    }),
    false
  );

  // Even if doc text differs before any user edit (e.g. initialization race), do not auto-save
  assert.equal(
    shouldAutoSaveSourceDocument({
      editable: true,
      hasUserEdits: false,
      currentDocText: normalized,
      savedDocText: originalCrlf
    }),
    false
  );

  // User edited and reverted back to saved content -> no save needed
  assert.equal(
    shouldAutoSaveSourceDocument({
      editable: true,
      hasUserEdits: true,
      currentDocText: normalized,
      savedDocText: normalized
    }),
    false
  );

  // Truncated / read-only file -> never auto-save
  assert.equal(
    shouldAutoSaveSourceDocument({
      editable: false,
      hasUserEdits: true,
      currentDocText: `${normalized}x`,
      savedDocText: normalized
    }),
    false
  );

  // Genuine user edit on editable document -> should auto-save
  assert.equal(
    shouldAutoSaveSourceDocument({
      editable: true,
      hasUserEdits: true,
      currentDocText: `${normalized}line3\n`,
      savedDocText: normalized
    }),
    true
  );
});
