import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";
import {
  materialIconBounds, materialIconColor, materialIconHref, materialIconIds, materialIconSearchMatches, resolveMaterialIcon,
} from "../../src/features/library/materialTheme.ts";

const require = createRequire(import.meta.url);
const manifest = require("material-icon-theme/dist/material-icons.json");

test("offline catalog renders every persistable official artwork", async () => {
  assert.deepEqual([...materialIconIds].sort(), Object.keys(manifest.iconDefinitions).sort());
  const groups = new Map<string, Set<string>>();
  for (const id of materialIconIds) {
    assert.match(`material-${id}`, /^[A-Za-z0-9_-]{1,64}$/);
    const [sheet, fragment] = materialIconHref(id).split("#");
    if (!groups.has(sheet)) {
      const sprite = await readFile(new URL("../../public" + sheet, import.meta.url), "utf8");
      assert.match(sprite, /The MIT License/);
      groups.set(sheet, new Set([...sprite.matchAll(/<symbol id="([^"]+)"/g)].map(match => match[1])));
    }
    assert.ok(groups.get(sheet)!.has(fragment), id);
    const b = materialIconBounds(id);
    assert.ok(b.x >= 0 && b.y >= 0 && b.width > 0 && b.height > 0 && b.x + b.width <= 1 && b.y + b.height <= 1, id);
    assert.match(materialIconColor(id), /^#[0-9a-f]{3,8}$/i);
  }
  assert.deepEqual(materialIconBounds("folder"), { x: 1 / 16, y: 3 / 16, width: 14 / 16, height: 10 / 16 });
  assert.equal(materialIconColor("folder-css"), "#7e57c2");
});

test("picker resolves common file queries to artwork independent of the internal icon ID", () => {
  for (const [query, id] of Object.entries({ docx: "word", ".DOCX": "word", ".xlsx": "table", dockerfile: "docker",
    "报告.xlsx": "table", ".d.ts": "typescript-def", ".github/workflows": "folder-gh-workflows-open", "tsconfig.json": "tsconfig" })) {
    assert.ok(materialIconSearchMatches(query).has(id), query);
  }
  assert.equal(materialIconSearchMatches("unknown-not-a-theme-alias").size, 0);
});

test("official exact names, parent-qualified paths, compound extensions and folders retain precedence", () => {
  for (const [name, id] of Object.entries(manifest.fileNames)) assert.equal(resolveMaterialIcon(name, "file"), id, name);
  for (const [ext, id] of Object.entries(manifest.fileExtensions)) {
    assert.equal(resolveMaterialIcon("example." + ext, "file"), id, ext);
  }
  for (const [language, id] of Object.entries(manifest.languageIds)) {
    assert.equal(resolveMaterialIcon("untitled", "file", false, language), id, language);
  }
  for (const [folder, id] of Object.entries(manifest.folderNames)) {
    assert.equal(resolveMaterialIcon(folder, "folder"), id, folder);
    assert.equal(resolveMaterialIcon(folder, "folder", true), manifest.folderNamesExpanded[folder], folder);
  }
  assert.equal(resolveMaterialIcon("C:\\Project\\.config\\graphqlrc.json", "file"), "graphql");
  assert.equal(resolveMaterialIcon("README.MD", "file", false, "markdown"), "readme");
  assert.equal(resolveMaterialIcon("类型.d.ts", "file"), "typescript-def");
  for (const [ext, icon] of Object.entries({ md: "markdown", html: "html", docx: "word", pptx: "powerpoint", xlsx: "table", pdf: "pdf", epub: "epub" })) {
    assert.equal(resolveMaterialIcon("笔记." + ext, "file"), icon);
  }
  assert.equal(resolveMaterialIcon("unmapped", "file"), "file");
  assert.equal(resolveMaterialIcon("unmapped", "folder", true), "folder-open");
});
