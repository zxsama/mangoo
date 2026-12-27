import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { deriveThemeColorPalette, relativeLuminance } from "../../src/design/themeColors.ts";

import {
  DEFAULT_INTERFACE_STYLE,
  INTERFACE_COLOR_ROLES,
  INTERFACE_STYLE_LIMITS,
  interfaceStyleToCssVariables,
  normalizeInterfaceStyle
} from "../../src/features/settings/interfaceStyle.ts";

const paneVariables = [
  "--secondary-window-pane-dark",
  "--secondary-window-pane-light",
  "--secondary-window-pane-end"
] as const;

test("legacy settings inherit the default accent and an invalid choice cannot enter CSS", () => {
  assert.equal(normalizeInterfaceStyle({ sideBlur: 0 }).accentColor, DEFAULT_INTERFACE_STYLE.accentColor);
  assert.equal(normalizeInterfaceStyle({ accentColor: "var(--unknown)" }).accentColor, DEFAULT_INTERFACE_STYLE.accentColor);
  assert.equal(normalizeInterfaceStyle({ accentColor: " #BA55FF " }).accentColor, "#ba55ff");
});

test("legacy and partial palettes preserve valid role colors and default each missing or invalid role", () => {
  const defaults = DEFAULT_INTERFACE_STYLE.roleColors;
  assert.deepEqual(normalizeInterfaceStyle({ sideBlur: 0 }).roleColors, defaults);
  const partial = normalizeInterfaceStyle({
    roleColors: { favorite: " #BA55FF ", danger: "var(--unknown)", warning: 42, unknown: "#ffffff" }
  });
  assert.deepEqual(partial.roleColors, { ...defaults, favorite: "#ba55ff" });
  assert.deepEqual(normalizeInterfaceStyle(JSON.parse(JSON.stringify(partial))), partial);
  assert.deepEqual(normalizeInterfaceStyle(DEFAULT_INTERFACE_STYLE).roleColors, defaults);
});

test("each distinct-hue role updates only its own CSS token and keeps a dark choice readable", () => {
  const original = interfaceStyleToCssVariables(DEFAULT_INTERFACE_STYLE);
  for (const { role, token } of INTERFACE_COLOR_ROLES) {
    const style = normalizeInterfaceStyle({ roleColors: { [role]: "#000000" } });
    const tokens = interfaceStyleToCssVariables(style);
    const rgb = [1, 3, 5].map(i => Number.parseInt(tokens[token].slice(i, i + 2), 16));
    assert.equal(style.roleColors[role], "#000000");
    assert.ok(relativeLuminance(rgb) >= 0.315);
    assert.deepEqual(Object.keys(original).filter(key => original[key] !== tokens[key]), [token]);
  }
});

test("primary accent derives same-hue-family tokens while preserving contrast and independent roles", () => {
  const cool = interfaceStyleToCssVariables({ ...DEFAULT_INTERFACE_STYLE, accentColor: "#97dbe2" });
  const warm = interfaceStyleToCssVariables({ ...DEFAULT_INTERFACE_STYLE, accentColor: "#f29d63" });
  assert.notEqual(cool["--status-info"], warm["--status-info"]);
  assert.notEqual(cool["--text-primary"], warm["--text-primary"]);
  assert.notEqual(cool["--text-highlight"], warm["--text-highlight"]);
  assert.notEqual(cool["--tile-shimmer-primary"], warm["--tile-shimmer-primary"]);
  assert.notEqual(cool["--doc-bg"], warm["--doc-bg"]);
  assert.equal(cool["--status-success"], warm["--status-success"]);
  assert.equal(cool["--item-favorite"], warm["--item-favorite"]);

  for (const color of ["#000000", "#ffffff", "#0000ff", "#777777", "#ff4b98", "#97dbe2"]) {
    const palette = deriveThemeColorPalette(color, DEFAULT_INTERFACE_STYLE.centerOverlayColor);
    const tokens = interfaceStyleToCssVariables({ ...DEFAULT_INTERFACE_STYLE, accentColor: color });
    const fillLuminance = relativeLuminance([1, 3, 5].map(i => Number.parseInt(color.slice(i, i + 2), 16)));
    const contrast = tokens["--on-accent"] === "#ffffff" ? 1.05 / (fillLuminance + 0.05) : (fillLuminance + 0.05) / 0.05;
    const infoRgb = [1, 3, 5].map(i => Number.parseInt(tokens["--status-info"].slice(i, i + 2), 16));
    assert.equal(tokens["--accent-fill"], color);
    assert.equal(tokens["--status-info"], palette.info);
    assert.match(tokens["--status-info"], /^#[0-9a-f]{6}$/);
    assert.ok(contrast >= 4.5);
    assert.ok(relativeLuminance(tokens["--accent-rgb"].split(" ").map(Number)) >= 0.315);
    assert.ok(relativeLuminance(infoRgb) >= 0.315);
  }
});

function rgbChannels(color: string) {
  return color.slice(0, color.indexOf(" / "));
}

describe("semantic corner radius categories", () => {
  test("starts from semantic defaults and migrates legacy panelControlCornerRadius", () => {
    assert.equal(DEFAULT_INTERFACE_STYLE.windowCornerRadius, 8);
    assert.equal(DEFAULT_INTERFACE_STYLE.panelCornerRadius, 8);
    assert.equal(DEFAULT_INTERFACE_STYLE.controlCornerRadius, 8);
    assert.equal(DEFAULT_INTERFACE_STYLE.contentCornerRadius, 8);
    assert.equal(DEFAULT_INTERFACE_STYLE.compactCornerRadius, 4);

    const migrated = normalizeInterfaceStyle({ panelControlCornerRadius: 12 });
    assert.equal(migrated.panelCornerRadius, 12);
    assert.equal(migrated.controlCornerRadius, 12);
    assert.equal(migrated.compactCornerRadius, 8);
    assert.equal("panelControlCornerRadius" in migrated, false);
  });

  test("clamps each semantic radius independently within its limits", () => {
    assert.deepEqual(INTERFACE_STYLE_LIMITS.panelCornerRadius, { min: 0, max: 20, step: 1 });
    assert.deepEqual(INTERFACE_STYLE_LIMITS.controlCornerRadius, { min: 0, max: 16, step: 1 });
    assert.deepEqual(INTERFACE_STYLE_LIMITS.contentCornerRadius, { min: 0, max: 20, step: 1 });
    assert.deepEqual(INTERFACE_STYLE_LIMITS.compactCornerRadius, { min: 0, max: 12, step: 1 });

    const clamped = normalizeInterfaceStyle({
      windowCornerRadius: -3,
      panelCornerRadius: 99,
      controlCornerRadius: 24,
      contentCornerRadius: -2,
      compactCornerRadius: 30
    });
    assert.equal(clamped.windowCornerRadius, 0);
    assert.equal(clamped.panelCornerRadius, 20);
    assert.equal(clamped.controlCornerRadius, 16);
    assert.equal(clamped.contentCornerRadius, 0);
    assert.equal(clamped.compactCornerRadius, 12);
  });

  test("emits all semantic and derived inner radius tokens", () => {
    const variables = interfaceStyleToCssVariables({
      ...DEFAULT_INTERFACE_STYLE,
      windowCornerRadius: 10,
      panelCornerRadius: 14,
      controlCornerRadius: 9,
      contentCornerRadius: 12,
      compactCornerRadius: 5
    });

    assert.equal(variables["--radius-window"], "10px");
    assert.equal(variables["--radius-overlay"], "14px");
    assert.equal(variables["--radius-panel"], "14px");
    assert.equal(variables["--radius-surface"], "14px");
    assert.equal(variables["--radius-control"], "9px");
    assert.equal(variables["--radius-control-inner"], "7px");
    assert.equal(variables["--radius-content"], "12px");
    assert.equal(variables["--radius-tight"], "5px");
    assert.equal(variables["--radius-micro"], "4px");

    const zeroed = interfaceStyleToCssVariables({
      ...DEFAULT_INTERFACE_STYLE,
      controlCornerRadius: 1,
      compactCornerRadius: 0
    });
    assert.equal(zeroed["--radius-control-inner"], "0px");
    assert.equal(zeroed["--radius-micro"], "0px");
  });
});

describe("secondary window pane colors", () => {
  test("defaults side opacity to 0.3 and center opacity to 0.8", () => {
    assert.equal(DEFAULT_INTERFACE_STYLE.sideOpacity, 0.3);
    assert.equal(DEFAULT_INTERFACE_STYLE.centerOpacity, 0.8);

    const variables = interfaceStyleToCssVariables({ ...DEFAULT_INTERFACE_STYLE });
    assert.equal(variables["--glass-side-fill"], "rgb(8 12 16 / 0.114)");
    assert.equal(variables["--secondary-window-pane-dark"], "rgb(6 9 12 / 0.168)");
    assert.equal(variables["--secondary-window-pane-light"], "rgb(8 12 16 / 0.103)");
    assert.equal(variables["--secondary-window-pane-mid"], "rgb(8 12 16 / 0.109)");
    assert.equal(variables["--secondary-window-pane-end"], "rgb(8 12 16 / 0.114)");
    assert.equal(variables["--glass-center-fill"], "rgb(8 12 16 / 0.304)");
    assert.equal(variables["--glass-readable-surface"], "rgb(8 12 16 / 0.304)");
  });

  test("makes every pane transparent when side opacity is zero", () => {
    const variables = interfaceStyleToCssVariables({
      ...DEFAULT_INTERFACE_STYLE,
      sideOpacity: 0
    });

    for (const variable of paneVariables) {
      assert.match(variables[variable], / \/ 0\)$/);
    }
  });

  test("migrates legacy overlay strength and saturation keys cleanly and defaults edgeHighlightBrightness to 0.5", () => {
    assert.equal(DEFAULT_INTERFACE_STYLE.edgeHighlightBrightness, 0.5);
    const migrated = normalizeInterfaceStyle({
      sideBlur: 0,
      centerBlur: 0,
      sideOpacity: 0.8,
      sideOverlayStrength: 0.5,
      centerOpacity: 1.5,
      centerOverlayStrength: 0.5,
      dialogOpacity: 1,
      dialogOverlayStrength: 0,
      centerSaturation: 1.8
    });
    assert.equal(migrated.sideOpacity, 0.4);
    assert.equal(migrated.centerOpacity, 0.75);
    assert.equal(migrated.dialogOpacity, 0);
    assert.equal(migrated.dialogSaturation, 1.8);
    assert.equal("sideBlur" in migrated, false);
    assert.equal("centerBlur" in migrated, false);
    assert.equal("sideOverlayStrength" in migrated, false);
    assert.equal("centerOverlayStrength" in migrated, false);
    assert.equal("dialogOverlayStrength" in migrated, false);
    assert.equal("sideSaturation" in migrated, false);
    assert.equal("centerSaturation" in migrated, false);
  });

  test("makes every pane transparent when legacy side overlay strength is zero", () => {
    const variables = interfaceStyleToCssVariables(
      normalizeInterfaceStyle({ sideOverlayStrength: 0 })
    );

    for (const variable of paneVariables) {
      assert.match(variables[variable], / \/ 0\)$/);
    }
  });

  test("preserves default split contrast when side opacity is maximal", () => {
    const variables = interfaceStyleToCssVariables({
      ...DEFAULT_INTERFACE_STYLE,
      sideOpacity: 3
    });

    assert.equal(variables["--secondary-window-pane-dark"], "rgb(6 9 12 / 1)");
    assert.equal(variables["--secondary-window-pane-light"], "rgb(8 12 16 / 1)");
    assert.equal(variables["--secondary-window-pane-mid"], "rgb(8 12 16 / 1)");
    assert.equal(variables["--secondary-window-pane-end"], "rgb(8 12 16 / 1)");
    assert.equal(variables["--glass-side-fill"], "rgb(8 12 16 / 1)");
  });

  test("preserves split contrast when the selected tint matches the former light target", () => {
    const variables = interfaceStyleToCssVariables({
      ...DEFAULT_INTERFACE_STYLE,
      sideOverlayColor: "#d6e1e3",
      sideOpacity: 3
    });

    assert.equal(variables["--glass-side-fill"], "rgb(214 225 227 / 1)");
    assert.equal(variables["--secondary-window-pane-dark"], "rgb(163 171 173 / 1)");
    assert.equal(variables["--secondary-window-pane-light"], "rgb(214 225 227 / 1)");
    assert.equal(variables["--secondary-window-pane-end"], "rgb(214 225 227 / 1)");

    assert.notEqual(
      rgbChannels(variables["--secondary-window-pane-dark"]),
      rgbChannels(variables["--glass-side-fill"])
    );
  });

  test("darkens the split when the selected tint is pure white", () => {
    const variables = interfaceStyleToCssVariables({
      ...DEFAULT_INTERFACE_STYLE,
      sideOverlayColor: "#ffffff",
      sideOpacity: 3
    });

    assert.equal(variables["--glass-side-fill"], "rgb(255 255 255 / 1)");
    assert.equal(variables["--secondary-window-pane-dark"], "rgb(194 194 194 / 1)");
    assert.equal(variables["--secondary-window-pane-light"], "rgb(255 255 255 / 1)");
    assert.equal(variables["--secondary-window-pane-end"], "rgb(255 255 255 / 1)");
    assert.notEqual(
      rgbChannels(variables["--secondary-window-pane-dark"]),
      rgbChannels(variables["--glass-side-fill"])
    );
  });

  test("keeps pure black tint without shifting pane RGB channels", () => {
    const variables = interfaceStyleToCssVariables({
      ...DEFAULT_INTERFACE_STYLE,
      sideOverlayColor: "#000000",
      sideOpacity: 1
    });

    assert.equal(variables["--glass-side-fill"], "rgb(0 0 0 / 0.38)");
    assert.equal(variables["--secondary-window-pane-dark"], "rgb(0 0 0 / 0.56)");
    assert.equal(variables["--secondary-window-pane-light"], "rgb(0 0 0 / 0.342)");
    assert.equal(variables["--secondary-window-pane-mid"], "rgb(0 0 0 / 0.362)");
    assert.equal(variables["--secondary-window-pane-end"], "rgb(0 0 0 / 0.38)");
    assert.equal(
      rgbChannels(variables["--secondary-window-pane-light"]),
      rgbChannels(variables["--glass-side-fill"])
    );
  });
});

describe("dialog content pane colors", () => {
  const dialogPaneVariables = [
    "--glass-dialog-pane-light",
    "--glass-dialog-pane-mid",
    "--glass-dialog-pane-end"
  ] as const;

  test("derives the Settings-content gradient from the center color", () => {
    const variables = interfaceStyleToCssVariables({ ...DEFAULT_INTERFACE_STYLE });

    assert.equal(variables["--glass-dialog-pane-light"], "rgb(8 12 16 / 0.342)");
    assert.equal(variables["--glass-dialog-pane-mid"], "rgb(8 12 16 / 0.362)");
    assert.equal(variables["--glass-dialog-pane-end"], "rgb(8 12 16 / 0.38)");
    assert.equal(variables["--glass-dialog-fill"], variables["--glass-dialog-pane-mid"]);
    assert.equal(variables["--glass-dialog-saturation"], "1.55");
    assert.equal(variables["--glass-edge-highlight-brightness"], "0.5");
  });

  test("makes every dialog pane transparent when dialog opacity is zero", () => {
    const variables = interfaceStyleToCssVariables({
      ...DEFAULT_INTERFACE_STYLE,
      dialogOpacity: 0
    });

    for (const variable of dialogPaneVariables) {
      assert.match(variables[variable], / \/ 0\)$/);
    }
  });

  test("makes every dialog pane transparent when legacy dialog overlay strength is zero", () => {
    const variables = interfaceStyleToCssVariables(
      normalizeInterfaceStyle({ dialogOverlayStrength: 0 })
    );

    for (const variable of dialogPaneVariables) {
      assert.match(variables[variable], / \/ 0\)$/);
    }
  });
});

describe("horizontal and divider gradient strength", () => {
  test("keeps dividerGradientStrength independent with default 1 and clamps to [0, 1]", () => {
    assert.equal(DEFAULT_INTERFACE_STYLE.dividerGradientStrength, 1);
    assert.deepEqual(INTERFACE_STYLE_LIMITS.dividerGradientStrength, { min: 0, max: 1, step: 0.05 });
    assert.equal(normalizeInterfaceStyle({}).dividerGradientStrength, 1);
    assert.equal(normalizeInterfaceStyle({ dividerGradientStrength: -0.5 }).dividerGradientStrength, 0);
    assert.equal(normalizeInterfaceStyle({ dividerGradientStrength: 2.5 }).dividerGradientStrength, 1);

    const defaults = interfaceStyleToCssVariables(DEFAULT_INTERFACE_STYLE);
    assert.equal(defaults["--glass-divider-gradient-strength"], "1");
    assert.equal(defaults["--glass-divider-gradient-stop"], "50%");
    assert.match(
      defaults["--glass-gradient-divider"],
      /^linear-gradient\(90deg, rgb\(255 255 255 \/ 0\) 0%, var\(--glass-center-stroke\) 50%, var\(--glass-center-stroke\) 50%, rgb\(255 255 255 \/ 0\) 100%\)$/
    );

    const flatDivider = interfaceStyleToCssVariables({
      ...DEFAULT_INTERFACE_STYLE,
      horizontalGradientStrength: 0.8,
      dividerGradientStrength: 0
    });
    assert.equal(flatDivider["--glass-divider-gradient-strength"], "0");
    assert.equal(flatDivider["--glass-divider-gradient-stop"], "0%");
    assert.match(
      flatDivider["--glass-gradient-divider"],
      /var\(--glass-center-stroke\) 0%, var\(--glass-center-stroke\) 100%/
    );

    const unchangedDivider = interfaceStyleToCssVariables({
      ...DEFAULT_INTERFACE_STYLE,
      horizontalGradientStrength: 0.9
    });
    assert.equal(unchangedDivider["--glass-gradient-divider"], defaults["--glass-gradient-divider"]);
  });

  test("scales dialog and secondary-window left-to-right gradients by transparency only without darkening", () => {
    assert.equal(DEFAULT_INTERFACE_STYLE.horizontalGradientStrength, 0.1);
    assert.deepEqual(INTERFACE_STYLE_LIMITS.horizontalGradientStrength, { min: 0, max: 1, step: 0.05 });
    assert.equal(normalizeInterfaceStyle({}).horizontalGradientStrength, 0.1);
    assert.equal(normalizeInterfaceStyle({ horizontalGradientStrength: -0.5 }).horizontalGradientStrength, 0);
    assert.equal(normalizeInterfaceStyle({ horizontalGradientStrength: 2.5 }).horizontalGradientStrength, 1);

    const flat = interfaceStyleToCssVariables({ ...DEFAULT_INTERFACE_STYLE, horizontalGradientStrength: 0 });
    const defaults = interfaceStyleToCssVariables(DEFAULT_INTERFACE_STYLE);
    const full = interfaceStyleToCssVariables({ ...DEFAULT_INTERFACE_STYLE, horizontalGradientStrength: 1 });

    assert.equal(flat["--glass-horizontal-gradient-strength"], "0");
    assert.equal(defaults["--glass-horizontal-gradient-strength"], "0.1");
    assert.equal(full["--glass-horizontal-gradient-strength"], "1");

    assert.equal(flat["--glass-dialog-pane-light"], flat["--glass-dialog-pane-mid"]);
    assert.equal(flat["--glass-dialog-pane-end"], flat["--glass-dialog-pane-mid"]);
    assert.equal(flat["--secondary-window-pane-light"], flat["--glass-side-fill"]);
    assert.equal(flat["--secondary-window-pane-mid"], flat["--glass-side-fill"]);
    assert.equal(flat["--secondary-window-pane-end"], flat["--glass-side-fill"]);

    const alphaOf = (color: string) => Number.parseFloat(color.slice(color.indexOf(" / ") + 3, -1));
    assert.equal(rgbChannels(full["--glass-dialog-pane-light"]), rgbChannels(flat["--glass-dialog-pane-end"]));
    assert.equal(rgbChannels(full["--glass-dialog-pane-mid"]), rgbChannels(flat["--glass-dialog-pane-end"]));
    assert.equal(rgbChannels(full["--glass-dialog-pane-end"]), rgbChannels(flat["--glass-dialog-pane-end"]));

    assert.equal(alphaOf(full["--glass-dialog-pane-light"]), 0);
    assert.ok(alphaOf(full["--glass-dialog-pane-light"]) < alphaOf(defaults["--glass-dialog-pane-light"]));
    assert.ok(alphaOf(defaults["--glass-dialog-pane-light"]) < alphaOf(flat["--glass-dialog-pane-light"]));
    assert.ok(alphaOf(full["--glass-dialog-pane-mid"]) < alphaOf(defaults["--glass-dialog-pane-mid"]));
    assert.equal(alphaOf(full["--glass-dialog-pane-end"]), alphaOf(flat["--glass-dialog-pane-end"]));

    assert.equal(alphaOf(full["--secondary-window-pane-light"]), 0);
    assert.ok(alphaOf(full["--secondary-window-pane-light"]) < alphaOf(defaults["--secondary-window-pane-light"]));
    assert.ok(alphaOf(full["--secondary-window-pane-mid"]) < alphaOf(defaults["--secondary-window-pane-mid"]));
    assert.equal(alphaOf(full["--secondary-window-pane-end"]), alphaOf(flat["--secondary-window-pane-end"]));
  });
});

describe("fast scrubber optical style parameters", () => {
  test("exposes defaults, clamps bounds, and emits CSS variables", () => {
    assert.equal(DEFAULT_INTERFACE_STYLE.scrubberFrostStrength, 1);
    assert.equal(DEFAULT_INTERFACE_STYLE.scrubberDistortStrength, 1.8);
    assert.equal(DEFAULT_INTERFACE_STYLE.scrubberDistortRange, 1.25);
    assert.equal(DEFAULT_INTERFACE_STYLE.scrubberPrismStrength, 1);
    assert.equal(DEFAULT_INTERFACE_STYLE.scrubberWaveAmp, 1.8);
    assert.equal(DEFAULT_INTERFACE_STYLE.scrubberWaveSpeed, 1);

    const clampedLow = normalizeInterfaceStyle({
      scrubberFrostStrength: -1,
      scrubberDistortStrength: 0,
      scrubberDistortRange: 0,
      scrubberPrismStrength: -0.5,
      scrubberWaveAmp: -2,
      scrubberWaveSpeed: -1
    });
    assert.equal(clampedLow.scrubberFrostStrength, INTERFACE_STYLE_LIMITS.scrubberFrostStrength.min);
    assert.equal(clampedLow.scrubberDistortStrength, INTERFACE_STYLE_LIMITS.scrubberDistortStrength.min);
    assert.equal(clampedLow.scrubberDistortRange, INTERFACE_STYLE_LIMITS.scrubberDistortRange.min);
    assert.equal(clampedLow.scrubberPrismStrength, INTERFACE_STYLE_LIMITS.scrubberPrismStrength.min);
    assert.equal(clampedLow.scrubberWaveAmp, INTERFACE_STYLE_LIMITS.scrubberWaveAmp.min);
    assert.equal(clampedLow.scrubberWaveSpeed, INTERFACE_STYLE_LIMITS.scrubberWaveSpeed.min);

    const clampedHigh = normalizeInterfaceStyle({
      scrubberFrostStrength: 5,
      scrubberDistortStrength: 9,
      scrubberDistortRange: 9,
      scrubberPrismStrength: 5,
      scrubberWaveAmp: 9,
      scrubberWaveSpeed: 9
    });
    assert.equal(clampedHigh.scrubberFrostStrength, INTERFACE_STYLE_LIMITS.scrubberFrostStrength.max);
    assert.equal(clampedHigh.scrubberDistortStrength, INTERFACE_STYLE_LIMITS.scrubberDistortStrength.max);
    assert.equal(clampedHigh.scrubberDistortRange, INTERFACE_STYLE_LIMITS.scrubberDistortRange.max);
    assert.equal(clampedHigh.scrubberPrismStrength, INTERFACE_STYLE_LIMITS.scrubberPrismStrength.max);
    assert.equal(clampedHigh.scrubberWaveAmp, INTERFACE_STYLE_LIMITS.scrubberWaveAmp.max);
    assert.equal(clampedHigh.scrubberWaveSpeed, INTERFACE_STYLE_LIMITS.scrubberWaveSpeed.max);

    const vars = interfaceStyleToCssVariables({
      ...DEFAULT_INTERFACE_STYLE,
      scrubberFrostStrength: 0.45,
      scrubberDistortStrength: 1.25,
      scrubberDistortRange: 0.9,
      scrubberPrismStrength: 0.7,
      scrubberWaveAmp: 1.1,
      scrubberWaveSpeed: 1.4
    });
    assert.equal(vars["--scrubber-frost-strength"], "0.45");
    assert.equal(vars["--scrubber-distort-strength"], "1.25");
    assert.equal(vars["--scrubber-distort-range"], "0.9");
    assert.equal(vars["--scrubber-prism-strength"], "0.7");
    assert.equal(vars["--scrubber-wave-amp"], "1.1");
    assert.equal(vars["--scrubber-wave-speed"], "1.4");
  });
});

describe("menu material appearance", () => {
  test("exposes independent menu defaults, clamps bounds, and emits menu glass tokens", () => {
    assert.equal(DEFAULT_INTERFACE_STYLE.menuOpacity, 0.6);
    assert.equal(DEFAULT_INTERFACE_STYLE.menuOverlayColor, "#080c10");
    assert.equal(DEFAULT_INTERFACE_STYLE.menuStrokeOpacity, 0.6);
    assert.deepEqual(INTERFACE_STYLE_LIMITS.menuOpacity, { min: 0, max: 3, step: 0.05 });
    assert.deepEqual(INTERFACE_STYLE_LIMITS.menuStrokeOpacity, { min: 0, max: 2, step: 0.05 });

    const normalized = normalizeInterfaceStyle({
      menuOpacity: 9,
      menuStrokeOpacity: -1,
      menuOverlayColor: " #123456 "
    });
    assert.equal(normalized.menuOpacity, 3);
    assert.equal(normalized.menuStrokeOpacity, 0);
    assert.equal(normalized.menuOverlayColor, "#123456");
    assert.equal(
      normalizeInterfaceStyle({ menuOverlayColor: "not-a-color" }).menuOverlayColor,
      DEFAULT_INTERFACE_STYLE.menuOverlayColor
    );

    const defaults = interfaceStyleToCssVariables(DEFAULT_INTERFACE_STYLE);
    assert.equal(defaults["--glass-menu-pane-light"], "rgb(8 12 16 / 0.205)");
    assert.equal(defaults["--glass-menu-pane-mid"], "rgb(8 12 16 / 0.217)");
    assert.equal(defaults["--glass-menu-pane-end"], "rgb(8 12 16 / 0.228)");
    assert.equal(defaults["--glass-menu-fill"], defaults["--glass-menu-pane-mid"]);
    assert.equal(defaults["--glass-menu-stroke"], "rgb(255 255 255 / 0.084)");
    assert.match(
      defaults["--glass-menu-gradient-divider"],
      /var\(--glass-menu-stroke\) 50%, var\(--glass-menu-stroke\) 50%/
    );

    const customized = interfaceStyleToCssVariables({
      ...DEFAULT_INTERFACE_STYLE,
      menuOverlayColor: "#203040",
      menuOpacity: 0,
      menuStrokeOpacity: 2,
      dividerGradientStrength: 0
    });
    assert.match(customized["--glass-menu-pane-light"], /^rgb\(32 48 64 \/ 0\)$/);
    assert.match(customized["--glass-menu-pane-mid"], /^rgb\(32 48 64 \/ 0\)$/);
    assert.match(customized["--glass-menu-pane-end"], /^rgb\(32 48 64 \/ 0\)$/);
    assert.equal(customized["--glass-menu-stroke"], "rgb(255 255 255 / 0.28)");
    assert.match(
      customized["--glass-menu-gradient-divider"],
      /var\(--glass-menu-stroke\) 0%, var\(--glass-menu-stroke\) 100%/
    );
    // Changing menu material leaves dialog tokens unaffected.
    assert.equal(customized["--glass-dialog-pane-end"], defaults["--glass-dialog-pane-end"]);
  });
});
