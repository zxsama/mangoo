import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileTypeLabel, documentKind, resolveFileFormat } from "../../src/features/media-grid/fileFormat.ts";

describe("file format presentation", () => {
  it("hides only JPG/JPEG/PNG case-insensitively", () => {
    for (const ext of ["jpg", "JPEG", ".PnG"]) assert.equal(resolveFileFormat({ name: "photo", ext }).showBadge, false);
    for (const ext of ["gif", "webp", "tiff", "psd", "mp4", "mov", "pdf", "zip", "ts", "mp3", "ttf", "unknown"]) {
      const lower = resolveFileFormat({ name: "file", ext });
      const upper = resolveFileFormat({ name: "file", ext: ext.toUpperCase() });
      assert.equal(lower.showBadge, true);
      assert.equal(lower.label, ext.toUpperCase());
      assert.equal(lower.color, upper.color);
    }
  });
  it("classifies artwork without claiming decoder support", () => {
    for (const [ext, category] of [["psd", "image"], ["mov", "video"], ["pdf", "document"], ["7z", "archive"], ["rs", "code"], ["flac", "audio"], ["woff2", "font"], ["glb", "model"], ["odd", "file"]]) {
      assert.equal(resolveFileFormat({ name: "file", ext }).category, category);
    }
  });
  it("shares the code and web allowlists and keeps transport streams in video", () => {
    for (const ext of ["cpp", "ps1", "vue", "py", "rs", "go", "mts", "lua", "ts"]) {
      assert.equal(documentKind({ name: "src." + ext, ext: "." + ext }), "source");
      assert.equal(resolveFileFormat({ name: "src." + ext, ext }).category, "code");
    }
    assert.equal(resolveFileFormat({ name: "CMakeLists.txt", ext: ".txt" }).category, "code");
    assert.equal(resolveFileFormat({ name: "source.txt", ext: ".txt" }).category, "document");
    assert.equal(resolveFileFormat({ name: "icons.zst", ext: ".zst" }).category, "archive");
    assert.equal(documentKind({ name: "Dockerfile", ext: "" }), "source");
    assert.equal(documentKind({ name: "index.html", ext: ".html" }), "page");
    assert.equal(documentKind({ name: "site.url", ext: "url" }), "link");
    assert.equal(documentKind({ name: "clip.ts", ext: "ts", kind: "video" }), null);
    assert.equal(resolveFileFormat({ name: "clip.mts", ext: "mts", kind: "video" }).category, "video");
    assert.equal(documentKind({ name: "blob.bin", ext: "bin" }), null);
  });
  it("labels previews using detected content and preserves the file format", () => {
    assert.equal(fileTypeLabel({ name: "movie.ts", ext: "ts", kind: "video" }), "视频 · TS");
    assert.equal(fileTypeLabel({ name: "app.ts", ext: "ts" }), "代码 · TS");
    assert.equal(fileTypeLabel({ name: "readme.url", ext: "url" }), "网页链接 · URL");
    assert.equal(fileTypeLabel({ name: "Dockerfile", ext: "" }), "代码");
    assert.equal(fileTypeLabel({ name: "x", ext: "" }), "文件");
  });
  it("handles names, dots, control characters, Unicode and long suffixes deterministically", () => {
    for (const name of ["README", ".gitignore", "file."]) assert.equal(resolveFileFormat({ name, ext: null }).label, "FILE");
    assert.equal(resolveFileFormat({ name: "a.b.PDF", ext: null }).label, "PDF");
    assert.equal(resolveFileFormat({ name: "x", ext: "\u202et\u0000xt" }).label, "TXT");
    for (const ext of ["图像", "long".repeat(100)]) assert.equal(resolveFileFormat({ name: "x", ext }).label, ext.toUpperCase());
  });
});
