import assert from "node:assert/strict";
import test from "node:test";
import { languageHint, shortcutAddress, webAddress } from "../../src/features/preview/documentSource.ts";
import { sourceLanguage } from "../../src/features/preview/sourceLanguages.ts";
import formats from "../../../../contracts/core-api/file-formats.json" with { type: "json" };

test("Windows shortcuts and Apple bookmarks accept only uncredentialed web addresses", () => {
  assert.equal(shortcutAddress("[InternetShortcut]\r\nURL=https://example.org/a?q=1\r\nIconIndex=0"), "https://example.org/a?q=1");
  assert.equal(shortcutAddress("<plist><dict><key>URL</key><string>https://example.org/?a=2&amp;b=1</string></dict></plist>"), "https://example.org/?a=2&b=1");
  for (const raw of ["file:///local", "data:text/html,hello", "https://local@host.test/", "https://example.org/\r\nline", "https:\\example.org"]) {
    assert.equal(webAddress(raw), null);
  }
  assert.equal(shortcutAddress("[Other]\nURL=https://example.org/"), null);
});

test("source aliases cover mixed-case suffixes and names without an extension", () => {
  assert.equal(languageHint("component.TSX"), "TSX");
  assert.equal(languageHint("demo.ps1"), "PowerShell");
  assert.equal(languageHint("CMakeLists.txt"), "CMake");
  assert.equal(languageHint("Dockerfile"), "Dockerfile");
  assert.equal(languageHint("a.__proto__"), undefined);
});

test("every code extension has a loadable highlighter, including uppercase filenames", async () => {
  const names = [...formats.code.map(ext => "example." + ext.toUpperCase()), ...formats.names.filter(name => name !== "license")];
  for (const name of names) {
    const language = sourceLanguage(name);
    assert.ok(language, name);
    assert.ok((await language.load()).language.parser, name);
  }
  assert.equal(sourceLanguage("LICENSE"), null);
  assert.equal(sourceLanguage("example.__proto__"), null);
});

test("additional grammars distinguish commands, declarations and comments", async () => {
  for (const [name, sample, expected] of [
    ["run.BAT", "@echo off\r\nREM build", /keyword.*comment/],
    ["schema.gql", "type Book { title: String }", /keyword.*typeName.*propertyName/],
    ["Makefile", "all: compile", /heading/],
    ["main.zig", "pub fn main() void { /* a\nb */ }", /keyword.*typeName.*comment/],
    ["main.wgsl", "@fragment fn main()", /meta.*keyword/],
    ["sample.exs", "defmodule Example do", /keyword.*typeName/]
  ] as const) {
    const support = await sourceLanguage(name)!.load();
    assert.match(support.language.parser.parse(sample).toString(), expected, name);
  }
});
