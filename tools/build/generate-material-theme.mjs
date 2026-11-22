import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import sharp from "sharp";

// Run after updating the pinned Material Icon Theme dependency in apps/web.
// Keep SVG geometry outside renderer JS. Only associations and ink metrics
// need to be available synchronously while laying out the tree.
const require = createRequire(new URL("../../apps/web/package.json", import.meta.url));
const manifestFile = require.resolve("material-icon-theme/dist/material-icons.json");
const manifest = require(manifestFile);
const { version } = require("material-icon-theme/package.json");
const publicDir = new URL("../../apps/web/public/", import.meta.url);
const featureDir = new URL("../../apps/web/src/features/library/", import.meta.url);
const samples = 256;

async function inkBounds(source) {
  // Square outer viewport uses the same SVG xMidYMid meet letterboxing as
  // the renderer, including the few upstream icons with non-square viewBoxes.
  const svg = source.replace("<svg ", `<svg width="${samples}" height="${samples}" `);
  const alpha = await sharp(Buffer.from(svg)).ensureAlpha().extractChannel("alpha").raw().toBuffer();
  let left = samples, top = samples, right = 0, bottom = 0;
  for (let y = 0; y < samples; y++) {
    const row = alpha.subarray(y * samples, (y + 1) * samples);
    const first = row.findIndex(pixel => pixel >= 128);
    if (first === -1) continue;
    left = Math.min(left, first);
    right = Math.max(right, row.findLastIndex(pixel => pixel >= 128) + 1);
    top = Math.min(top, y);
    bottom = y + 1;
  }
  assert.ok(right > left && bottom > top);
  return [left, top, right - left, bottom - top];
}

function symbol(id, source) {
  // Each symbol keeps its original gradient, clip and nested-use references.
  const unique = source.replace(/\bid="([^"]+)"/g, `id="${id}--$1"`)
    .replace(/url\(#([^)]+)\)/g, `url(#${id}--$1)`)
    .replace(/href="#([^"]+)"/g, `href="#${id}--$1"`);
  const folder = source.match(/<[^>]+\bid="folder"[^>]*>/)?.[0];
  const color = (folder ?? source).match(/\b(?:fill|stroke|stop-color)="(#[\da-f]+)"/i)?.[1];
  assert.ok(color, id);
  // Tint the main shape only, leaving badges and interior details readable.
  // For gradient-only icons the override replaces the gradient paint itself.
  const paint = unique.replace(/\b(fill|stroke)="([^"]+)"/g, (attribute, name, value) =>
    value.toLowerCase() === color.toLowerCase() || value.startsWith("url(")
      ? `${name}="var(--material-icon-color, ${value})"` : attribute);
  const content = paint.trim().replace(/^<svg\b/, `<symbol id="${id}"`).replace(/<\/svg>$/, "</symbol>");
  return { color, content };
}

// Group associations by artwork to avoid repeating an ID for every alias.
function groupAssociations(associations) {
  const groups = new Map();
  for (const [name, id] of Object.entries(associations)) {
    assert.ok(!name.includes("\t"));
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(name.toLowerCase());
  }
  return Object.fromEntries([...groups].map(([id, names]) => [id, names.join("\t")]));
}

const ids = Object.keys(manifest.iconDefinitions).sort();
const metrics = {};
const sprites = { files: [], folders: [] };
const license = await readFile(require.resolve("material-icon-theme/LICENSE"), "utf8");
for (const id of ids) {
  assert.match(`material-${id}`, /^[A-Za-z0-9_-]{1,64}$/);
  const file = resolve(dirname(manifestFile), manifest.iconDefinitions[id].iconPath);
  const source = await readFile(file, "utf8");
  const { color, content } = symbol(id, source);
  sprites[id.startsWith("folder") ? "folders" : "files"].push(content);
  metrics[id] = [color, ...await inkBounds(source)];
}
for (const [kind, symbols] of Object.entries(sprites)) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">\n<!--\n${license.trim()}\n-->\n${symbols.join("\n")}\n</svg>\n`;
  await writeFile(new URL(`material-${kind}-${version}.svg`, publicDir), svg);
}
const data = {
  version, samples, file: manifest.file, folder: manifest.folder, folderExpanded: manifest.folderExpanded,
  metrics, fileNames: groupAssociations(manifest.fileNames), fileExtensions: groupAssociations(manifest.fileExtensions),
  languageIds: groupAssociations(manifest.languageIds), folderNames: groupAssociations(manifest.folderNames),
  // Expanded and collapsed aliases currently share names, so store only
  // their ID pairs. The assertion catches upstream association changes.
  expanded: Object.fromEntries(Object.entries(manifest.folderNames).map(([name, id]) => [id, manifest.folderNamesExpanded[name]])),
};
assert.deepEqual(Object.keys(manifest.folderNames).sort(), Object.keys(manifest.folderNamesExpanded).sort());
for (const [name, id] of Object.entries(manifest.folderNames)) assert.equal(data.expanded[id], manifest.folderNamesExpanded[name]);
// Keep one record per line in the generated index for reviewable upgrades.
const json = JSON.stringify(data, null, 2).replace(/\[\n\s+"(#[\da-f]+)",\n\s+(\d+),\n\s+(\d+),\n\s+(\d+),\n\s+(\d+)\n\s+\]/gi, '["$1", $2, $3, $4, $5]');
await writeFile(new URL("materialThemeData.json", featureDir), json + "\n");
console.log(`Generated ${ids.length} Material icons and associations from material-icon-theme@${version}.`);
