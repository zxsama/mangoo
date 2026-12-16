import assert from "node:assert/strict";
import test from "node:test";
import { languageHint, shortcutAddress, webAddress } from "../../src/features/preview/documentSource.ts";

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
