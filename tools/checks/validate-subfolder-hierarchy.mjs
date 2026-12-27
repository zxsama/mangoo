import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildVisibleSubfolderEntries } from "../../apps/web/src/features/library/subfolderHierarchy.ts";
import {
  computeGridLabelBlockHeight,
  GRID_LABEL_DESCENDER_BUFFER_PX,
  normalizeLibraryGridPreferences
} from "../../apps/web/src/features/media-grid/gridPreferences.ts";

const webSource = (file) => readFileSync(new URL(`../../apps/web/src/${file}`, import.meta.url), "utf8");
const stripSource = webSource("features/library/SubfolderStrip.tsx");
const settingsSource = webSource("features/settings/settingsPanels.tsx");
const mediaGridSource = webSource("features/media-grid/MediaGrid.tsx");
const styles = webSource("styles.css");

const folder = (id, parentId, name) => ({ id, parentId, name, rootId: 1, status: "active" });
const byParent = {
  1: [folder(10, 1, "A"), folder(20, 1, "B")],
  10: [folder(11, 10, "A-1"), folder(12, 10, "A-2")],
  11: [folder(111, 11, "A-1-a")],
  20: [folder(21, 20, "B-1")]
};

function visible(expanded, options = {}) {
  return buildVisibleSubfolderEntries({
    childFoldersByParentId: byParent,
    expandedFolderIds: new Set(expanded),
    parentFolderId: 1,
    recursiveExpansionEnabled: true,
    ...options
  });
}

const positions = (entries) => entries.map(({ folder, depth }) => [folder.id, depth]);
const firstLayer = [[10, 0], [20, 0]];
const children = visible([10]);
const descendants = visible([10, 11]);
assert.deepEqual(visible([], { parentFolderId: null }), []);
assert.deepEqual(positions(visible([])), firstLayer, "collapsed mode should show only the first folder layer");
assert.deepEqual(
  positions(visible([10], { recursiveExpansionEnabled: false })),
  firstLayer,
  "non-recursive mode should ignore nested expansion state"
);
assert.deepEqual(
  positions(children),
  [[10, 0], [11, 1], [12, 1], [20, 0]],
  "recursive mode should not auto-open grandchildren until that folder is expanded"
);
assert.deepEqual(
  positions(descendants),
  [[10, 0], [11, 1], [111, 2], [12, 1], [20, 0]],
  "expanded recursive mode should insert children directly after their parent"
);
assert.deepEqual(
  children
    .filter((entry) => entry.depth === 1)
    .map((entry) => [entry.folder.id, entry.siblingPosition, entry.siblingIndex, entry.siblingCount]),
  [
    [11, "first", 0, 2],
    [12, "last", 1, 2]
  ],
  "expanded child layers should expose sibling group metadata for connected folder styling"
);

assert.deepEqual(
  descendants
    .filter((entry) => entry.depth > 0)
    .map((entry) => [entry.folder.id, entry.depth, entry.inheritedGroupPosition, entry.siblingPosition]),
  [
    [11, 1, "first", "first"],
    [111, 2, "middle", "single"],
    [12, 1, "last", "last"]
  ],
  "descendant folders should keep one inherited background group while preserving direct sibling groups"
);

assert.deepEqual(
  visible([10, 20]).map(({ inheritedGroupPosition }) => inheritedGroupPosition),
  [null, "first", "last", null, "single"],
  "adjacent expanded folders must keep separate descendant groups through the last row"
);

assert.match(
  styles,
  /\.subfolder-card\[data-nested="true"\]::before\s*\{[^}]*opacity:\s*1;/s,
  "only nested subfolder cards should paint the connected child-layer background"
);
assert.doesNotMatch(
  styles,
  /\.subfolder-card\[data-expanded-children="true"\]::before\s*,\s*\.subfolder-card\[data-nested="true"\]::before\s*\{[^}]*opacity:\s*1;/s,
  "expanded parent folder cards should not paint the child-layer background"
);
assert.match(
  styles,
  /\.subfolder-card\[data-inherited-position="first"\]::before,[^}]*\.subfolder-card\[data-inherited-position="single"\]::before\s*\{[^}]*border-top-left-radius/s,
  "only the first or single descendant in an inherited expanded group should round the outer left background edge"
);
assert.match(
  styles,
  /\.subfolder-card\[data-inherited-position="last"\]::before,[^}]*\.subfolder-card\[data-inherited-position="single"\]::before\s*\{[^}]*border-top-right-radius/s,
  "only the last or single descendant in an inherited expanded group should round the outer right background edge"
);
assert.doesNotMatch(
  styles,
  /\.folder-gridcell--row-start\s+\.subfolder-card(?:\[data-nested="true"\])?::before[^}]*border-top-left-radius/s,
  "wrapped child-layer row starts should stay square unless they are the first child in the group"
);
assert.doesNotMatch(
  styles,
  /\.folder-gridcell--row-end\s+\.subfolder-card(?:\[data-nested="true"\])?::before[^}]*border-top-right-radius/s,
  "wrapped child-layer row ends should stay square unless they are the last child in the group"
);
assert.match(
  styles,
  /\.subfolder-card::before,\s*\.subfolder-card::after\s*\{[^}]*--subfolder-edge-shadow-size:\s*72px;[^}]*--subfolder-edge-shadow-color:\s*rgba\(0, 0, 0, var\(--subfolder-edge-shadow-alpha, 0\.25\)\);[^}]*background-color:\s*transparent;[^}]*background-image:/s,
  "connected child-layer background should be transparent and paint edge shadows independently"
);
assert.doesNotMatch(
  styles,
  /\.subfolder-card::before,\s*\.subfolder-card::after\s*\{[^}]*box-shadow:/s,
  "connected child-layer background must not use box-shadow or filled panel shadow"
);
assert.match(
  styles,
  /\.subfolder-card\[data-inherited-position="first"\]::before,[^}]*\.subfolder-card\[data-inherited-position="single"\]::before\s*\{[^}]*--subfolder-edge-left-shadow:\s*linear-gradient\([^}]*to right,[^}]*var\(--subfolder-edge-shadow-color\),[^}]*var\(--subfolder-edge-shadow-clear\)/s,
  "only the first inherited child should paint the outer left edge shadow"
);
assert.match(
  styles,
  /\.subfolder-card\[data-inherited-position="last"\]::before,[^}]*\.subfolder-card\[data-inherited-position="single"\]::before\s*\{[^}]*--subfolder-edge-right-shadow:\s*linear-gradient\([^}]*to left,[^}]*var\(--subfolder-edge-shadow-color\),[^}]*var\(--subfolder-edge-shadow-clear\)/s,
  "only the last inherited child should paint the outer right edge shadow"
);
assert.doesNotMatch(
  styles,
  /\.folder-gridcell--row-(?:start|end)\s+\.subfolder-card(?:\[data-nested="true"\])?::before[^}]*--subfolder-edge-(?:left|right)-shadow/s,
  "wrapped child-layer row starts and ends must not create side edge shadows"
);
assert.match(
  styles,
  /--subfolder-nested-cover-height:\s*calc\(\s*var\(--subfolder-cover-height,\s*0px\)\s*\*\s*var\(--subfolder-nested-cover-scale,\s*1\)\s*\)/,
  "nested subfolder covers should scale by 90% for each depth level"
);
assert.match(
  styles,
  /--subfolder-parent-cover-height:\s*calc\(\s*var\(--subfolder-cover-height,\s*0px\)\s*\*\s*var\(--subfolder-parent-cover-scale,\s*1\)\s*\)/,
  "child-layer backgrounds should derive their height from the expanded parent folder visual scale"
);
assert.match(
  styles,
  /--subfolder-nested-background-inset-y:\s*calc\(\s*\(100% - var\(--subfolder-parent-body-height\)\) \/ 2\s*\)/,
  "child-layer backgrounds should align vertically to their immediate parent folder body"
);
assert.match(
  styles,
  /--subfolder-card-body-height:\s*calc\(\s*var\(--subfolder-cover-height,\s*0px\)\s*\+\s*var\(--subfolder-label-height,\s*0px\)\s*\)/,
  "folder cards should define one visual body height from cover plus name slot"
);
assert.match(
  styles,
  /--subfolder-background-inset-y:\s*calc\(\(100% - var\(--subfolder-card-body-height\)\) \/ 2\)/,
  "connected child-layer background should align to the folder visual body instead of the whole row cell"
);
assert.match(
  stripSource,
  /"--subfolder-parent-cover-scale":\s*parentCoverScale\.toFixed\(4\)/,
  "SubfolderCard should expose each nested folder's parent visual scale for child-layer alignment"
);
assert.match(
  styles,
  /\.subfolder-card::before\s*\{[^}]*top:\s*var\(--subfolder-background-inset-y\);[^}]*bottom:\s*var\(--subfolder-background-inset-y\);/s,
  "outer inherited background should align vertically with the parent folder visual body"
);
assert.match(
  styles,
  /\.subfolder-card::after\s*\{[^}]*top:\s*var\(--subfolder-nested-background-inset-y\);[^}]*bottom:\s*var\(--subfolder-nested-background-inset-y\);/s,
  "inner nested background should align to the expanded parent folder visual body"
);
assert.match(
  styles,
  /\.subfolder-card\[data-nested-layer="true"\]::after\s*\{[^}]*opacity:\s*1;/s,
  "only depth 2+ folders should paint the inner nested background layer"
);
assert.match(
  styles,
  /\.subfolder-card-motion-body\s*\{[^}]*height:\s*var\(--subfolder-card-body-height\);/s,
  "root folder card motion wrapper should align to the folder visual body height"
);
assert.match(
  styles,
  /\.subfolder-card\[data-nested="true"\] \.subfolder-card-motion-body\s*\{[^}]*height:\s*var\(--subfolder-nested-body-height\)/s,
  "nested cards should center their smaller cover body inside the inherited background"
);
assert.match(
  stripSource,
  /className="subfolder-card-cover-stage"[\s\S]*className="subfolder-card-main"[\s\S]*className="subfolder-card-expand"/,
  "folder card tilt stage should enclose both the cover button and the expand overlay button"
);
assert.match(
  stripSource,
  /className="subfolder-card-magazine-footer"[\s\S]*className="subfolder-card-magazine-stats"[\s\S]*MediaLoadingRing/,
  "folder cover bottom-left footer should host merged count statistics and loading ring"
);
assert.doesNotMatch(
  stripSource,
  /className="subfolder-card-copy"/,
  "folder cards should not render an extra external name/stats block below the cover"
);
assert.match(
  stripSource,
  /className="subfolder-card-main"[\s\S]*data-interactive-pointer-target-selector="\.subfolder-card-pointer-surface"/,
  "subfolder cover buttons should route the global pointer border to the clipped thumbnail surface instead of the full button box"
);
assert.match(
  stripSource,
  /className="subfolder-card-cover"[\s\S]*className="subfolder-card-pointer-surface"/,
  "subfolder covers should include a dedicated pointer highlight surface so hover outline does not overwrite selected-cover styling"
);
assert.doesNotMatch(
  stripSource,
  /subfolder-card-main[\s\S]{0,240}data-interactive-pointer-disabled/,
  "subfolder cover buttons must keep hover pointer feedback instead of disabling the global pointer border"
);
assert.match(
  styles,
  /\.subfolder-card-pointer-surface\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0;[^}]*z-index:\s*1;[^}]*border-radius:\s*inherit;[^}]*pointer-events:\s*none;/s,
  "subfolder pointer surface should sit exactly over the clipped cover and inherit stitched corner radii"
);
assert.deepEqual(
  normalizeLibraryGridPreferences({
    tileGap: 9,
    labelGap: 5,
    labelLineHeight: 18,
    folderTileGap: 17,
    folderTileLabelHeight: 41
  }),
  { tileGap: 9, labelGap: 5, labelLineHeight: 18, folderEdgeShadowAlpha: 25 },
  "stored folder overrides must not split shared grid spacing"
);
assert.deepEqual(
  normalizeLibraryGridPreferences({ tileGap: 0, labelGap: -1, labelLineHeight: 30, folderEdgeShadowAlpha: 100 }),
  { tileGap: 6, labelGap: 3, labelLineHeight: 26, folderEdgeShadowAlpha: 75 },
  "out-of-range settings must stay within the grid and shadow limits"
);
assert.equal(
  computeGridLabelBlockHeight({ labelGap: 6, labelLineHeight: 18 }),
  6 + 18 * 2 + GRID_LABEL_DESCENDER_BUFFER_PX,
  "label block height must reserve label gap, two full lines, and descender clearance"
);
assert.match(
  mediaGridSource,
  /const labelBlockHeight\s*=\s*computeGridLabelBlockHeight\(gridPreferences\)/,
  "grid rows should reserve the label gap, two lines, and descender buffer"
);
for (const geometry of ["buildLayoutGeometry", "buildWindowedMediaGeometry"]) {
  const options = mediaGridSource.match(new RegExp(`^\\s*${geometry}\\(\\{([^}]*)`, "m"))?.[1];
  assert.ok(
    options && /gap:\s*gridPreferences\.tileGap\b/.test(options) && /labelHeight:\s*labelBlockHeight\b/.test(options),
    `${geometry} must use the shared tile gap and label height`
  );
}
{
  const folderOptions = mediaGridSource.match(/^\s*buildFolderWindowGeometry\(\{([^}]*)/m)?.[1];
  assert.ok(
    folderOptions && /gap:\s*gridPreferences\.tileGap\b/.test(folderOptions) && /labelHeight:\s*0\b/.test(folderOptions),
    "buildFolderWindowGeometry must use the shared tile gap and zero external label height"
  );
}
assert.match(
  mediaGridSource,
  /"--subfolder-label-height":\s*"0px"/,
  "folder cards should reserve 0px external label height now that title and counts live on the cover"
);
assert.match(
  mediaGridSource,
  /"--subfolder-tile-gap":\s*`\$\{gridPreferences\.tileGap\}px`/,
  "folder covers should use the shared tile gap"
);
assert.match(
  mediaGridSource,
  /"--subfolder-edge-shadow-alpha":\s*`\$\{gridPreferences\.folderEdgeShadowAlpha \/ 100\}`/,
  "MediaGrid should drive folder edge shadow alpha from settings"
);
const sliders = settingsSource.match(/<StyleSlider\b[\s\S]*?\/>/g) ?? [];
for (const [id, field] of [
  ["library-grid-gap", "tileGap"],
  ["library-grid-label-gap", "labelGap"],
  ["library-grid-label-line-height", "labelLineHeight"],
  ["library-folder-edge-shadow-alpha", "folderEdgeShadowAlpha"]
]) {
  const slider = sliders.find((element) => element.includes(`id="${id}"`));
  assert.ok(slider?.includes(`value={gridPreferences.${field}}`), `${id} should read ${field}`);
  assert.ok(slider.includes(`onGridPreferencesChange({ ${field} })`), `${id} should update ${field}`);
}
assert.match(
  styles,
  /\.subfolder-card\s*\{[^}]*--subfolder-cover-radius-top-left:\s*var\(--radius-content\);[^}]*--subfolder-cover-radius-bottom-left:\s*var\(--radius-content\);/s,
  "subfolder covers should use shared radius variables so image clipping and selection highlight stay aligned"
);
assert.match(
  styles,
  /\.subfolder-card-cover\s*\{[^}]*border-radius:\s*var\(--subfolder-cover-radius-top-left\)\s*var\(--subfolder-cover-radius-top-right\)\s*var\(--subfolder-cover-radius-bottom-right\)\s*var\(--subfolder-cover-radius-bottom-left\);/s,
  "subfolder cover clipping should use the shared radius variables"
);
assert.match(
  styles,
  /\.library-thumbnail-interaction-ring\s*\{[^}]*box-sizing:\s*border-box;[^}]*box-shadow:\s*none;/s,
  "the thumbnail ring must stay inside the cover without a second shadow edge"
);
assert.match(
  styles,
  /\.subfolder-card\[data-nested="true"\]\s*\{[^}]*--subfolder-cover-radius-top-left:\s*0px;[^}]*--subfolder-cover-radius-bottom-left:\s*0px;/s,
  "nested folder covers should reset standalone corner radii before row and group edge rules are applied"
);
assert.match(
  styles,
  /\.subfolder-card\[data-nested-position="first"\],\s*\.subfolder-card\[data-nested-position="single"\]\s*\{[^}]*--subfolder-cover-radius-top-left:\s*var\(--radius-content\);[^}]*--subfolder-cover-radius-bottom-left:\s*var\(--radius-content\);/s,
  "only the first or single nested folder cover should round the stitched group left edge"
);
assert.match(
  styles,
  /\.subfolder-card\[data-nested-position="last"\],\s*\.subfolder-card\[data-nested-position="single"\]\s*\{[^}]*--subfolder-cover-radius-top-right:\s*var\(--radius-content\);[^}]*--subfolder-cover-radius-bottom-right:\s*var\(--radius-content\);/s,
  "only the last or single nested folder cover should round the stitched group right edge"
);
assert.doesNotMatch(
  styles,
  /\.folder-gridcell--row-start\s+\.subfolder-card\[data-nested="true"\]\s*\{[^}]*--subfolder-cover-radius-(?:top|bottom)-left/s,
  "wrapped row starts must not add left cover radius inside a stitched child-folder group"
);
assert.doesNotMatch(
  styles,
  /\.folder-gridcell--row-end\s+\.subfolder-card\[data-nested="true"\]\s*\{[^}]*--subfolder-cover-radius-(?:top|bottom)-right/s,
  "wrapped row ends must not add right cover radius inside a stitched child-folder group"
);
assert.match(
  styles,
  /\.subfolder-card-cover-image-frame\s*\{[^}]*border-radius:\s*inherit;/s,
  "ready folder thumbnails should inherit the same radius as the selection highlight"
);
assert.match(
  styles,
  /\.subfolder-card-cover-fallback\s*\{[^}]*border-radius:\s*inherit;/s,
  "fallback folder thumbnails should inherit the same radius as the selection highlight"
);

console.log("PASS: subfolder hierarchy");
