import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { broadcastPreference, subscribePreference } from "../../core/preferenceSync.ts";
import { deriveThemeColorPalette, mixHexColors, themeAccentColors } from "../../design/themeColors.ts";

export const INTERFACE_STYLE_STORAGE_KEY = "mangoo.interfaceStyle";

// Single screen-space circle model. The hover glow is ONE circle centred on the
// cursor: full strength inside the bright core, fading to nothing at the sensing
// distance (outer boundary). Both radii are absolute px so the circle stays the
// same real size across every affordance it overlaps.
//   - sensing distance (detection/gate radius): base * pointerSensingDistance
//   - glow radius (visible halo, ≤ sensing):     sensing * pointerResponseRadius
export const POINTER_SENSING_DISTANCE_BASE_PX = 80;

// Distinct-hue functional colors editable independently from the primary theme hue.
// Same-hue-family tokens (info, tinted text, primary shimmer, dark slates) derive from accentColor.
export const INTERFACE_COLOR_ROLES = [
  { role: "success", label: "成功", token: "--status-success", defaultColor: "#8fd3a2" },
  { role: "warning", label: "警告", token: "--status-warning", defaultColor: "#e7b66b" },
  { role: "danger", label: "错误", token: "--status-danger", defaultColor: "#ef8d7f" },
  { role: "favorite", label: "收藏", token: "--item-favorite", defaultColor: "#ff6384" },
  { role: "rating", label: "评分", token: "--item-rating", defaultColor: "#ffc857" },
  { role: "shimmerAccent", label: "流光辅色", token: "--tile-shimmer-secondary", defaultColor: "#d2a5ff" }
] as const;

type InterfaceRoleColors = Record<(typeof INTERFACE_COLOR_ROLES)[number]["role"], string>;
type InterfaceColorField = "accentColor" | "sideOverlayColor" | "centerOverlayColor" | "menuOverlayColor" | keyof InterfaceRoleColors;
type ColorPreview = { id: string; field: InterfaceColorField; color: string | null };

function normalizeRoleColors(input: unknown): InterfaceRoleColors {
  const source = isRecord(input) ? input : {};
  return Object.fromEntries(INTERFACE_COLOR_ROLES.map(({ role, defaultColor }) => [
    role, normalizeColor(source[role], defaultColor)
  ])) as InterfaceRoleColors;
}

export interface InterfaceStylePreference {
  accentColor: string;
  roleColors: InterfaceRoleColors;
  windowCornerRadius: number;
  panelCornerRadius: number;
  controlCornerRadius: number;
  contentCornerRadius: number;
  compactCornerRadius: number;
  sideOpacity: number;
  sideOverlayColor: string;
  sideStrokeOpacity: number;
  centerOpacity: number;
  centerOverlayColor: string;
  centerStrokeOpacity: number;
  menuOpacity: number;
  menuOverlayColor: string;
  menuStrokeOpacity: number;
  ditherOpacity: number;
  backdropGradientStrength: number;
  horizontalGradientStrength: number;
  dividerGradientStrength: number;
  edgeHighlightBrightness: number;
  haloBrightness: number;
  pointerResponseRadius: number;
  pointerSensingDistance: number;
  pointerFalloff: number;
  scrubberFrostStrength: number;
  scrubberDistortStrength: number;
  scrubberDistortRange: number;
  scrubberPrismStrength: number;
  scrubberWaveAmp: number;
  scrubberWaveSpeed: number;
  dialogBlur: number;
  dialogSaturation: number;
  dialogOpacity: number;
  dialogBackdropDim: number;
}

export const DEFAULT_INTERFACE_STYLE: InterfaceStylePreference = {
  accentColor: "#97dbe2",
  roleColors: normalizeRoleColors(undefined),
  // Match the Windows 11 native frameless window corner (DWM rounds top-level
  // windows at 8px). The CSS content clip must equal the native radius, else a
  // larger CSS radius curves inside the native corner and shows a double corner.
  windowCornerRadius: 8,
  panelCornerRadius: 8,
  controlCornerRadius: 8,
  contentCornerRadius: 8,
  compactCornerRadius: 4,
  sideOpacity: 0.3,
  sideOverlayColor: "#080c10",
  sideStrokeOpacity: 1,
  centerOpacity: 0.8,
  centerOverlayColor: "#080c10",
  centerStrokeOpacity: 1,
  menuOpacity: 0.6,
  menuOverlayColor: "#080c10",
  menuStrokeOpacity: 0.6,
  ditherOpacity: 1,
  backdropGradientStrength: 0.75,
  horizontalGradientStrength: 0.1,
  dividerGradientStrength: 1,
  edgeHighlightBrightness: 0.5,
  haloBrightness: 1.45,
  pointerResponseRadius: 1,
  pointerSensingDistance: 1,
  pointerFalloff: 2.2,
  scrubberFrostStrength: 1,
  scrubberDistortStrength: 1.8,
  scrubberDistortRange: 1.25,
  scrubberPrismStrength: 1,
  scrubberWaveAmp: 1.8,
  scrubberWaveSpeed: 1,
  dialogBlur: 1,
  dialogSaturation: 1.55,
  dialogOpacity: 1,
  dialogBackdropDim: 0.52
};

export const INTERFACE_STYLE_LIMITS = {
  windowCornerRadius: { min: 0, max: 16, step: 1 },
  panelCornerRadius: { min: 0, max: 20, step: 1 },
  controlCornerRadius: { min: 0, max: 16, step: 1 },
  contentCornerRadius: { min: 0, max: 20, step: 1 },
  compactCornerRadius: { min: 0, max: 12, step: 1 },
  sideOpacity: { min: 0, max: 3, step: 0.05 },
  sideStrokeOpacity: { min: 0, max: 2, step: 0.05 },
  centerOpacity: { min: 0, max: 3, step: 0.05 },
  centerStrokeOpacity: { min: 0, max: 2, step: 0.05 },
  menuOpacity: { min: 0, max: 3, step: 0.05 },
  menuStrokeOpacity: { min: 0, max: 2, step: 0.05 },
  ditherOpacity: { min: 0, max: 2, step: 0.05 },
  backdropGradientStrength: { min: 0, max: 1.5, step: 0.05 },
  horizontalGradientStrength: { min: 0, max: 1, step: 0.05 },
  dividerGradientStrength: { min: 0, max: 1, step: 0.05 },
  edgeHighlightBrightness: { min: 0, max: 8, step: 0.1 },
  haloBrightness: { min: 0, max: 2, step: 0.05 },
  pointerResponseRadius: { min: 0.4, max: 2, step: 0.05 },
  pointerSensingDistance: { min: 0.4, max: 2.5, step: 0.05 },
  pointerFalloff: { min: 1, max: 4, step: 0.1 },
  scrubberFrostStrength: { min: 0, max: 1, step: 0.05 },
  scrubberDistortStrength: { min: 0.2, max: 1.8, step: 0.05 },
  scrubberDistortRange: { min: 0.35, max: 1.4, step: 0.05 },
  scrubberPrismStrength: { min: 0, max: 1, step: 0.05 },
  scrubberWaveAmp: { min: 0, max: 1.8, step: 0.05 },
  scrubberWaveSpeed: { min: 0, max: 2.2, step: 0.05 },
  dialogBlur: { min: 0, max: 2, step: 0.05 },
  dialogSaturation: { min: 0.5, max: 2.2, step: 0.05 },
  dialogOpacity: { min: 0, max: 3, step: 0.05 },
  dialogBackdropDim: { min: 0, max: 0.85, step: 0.01 }
} as const;

export type InterfaceStylePatch = Partial<Omit<InterfaceStylePreference, "roleColors">> & {
  roleColors?: Partial<InterfaceRoleColors>;
};

export interface InterfaceStyleController {
  value: InterfaceStylePreference;
  limits: typeof INTERFACE_STYLE_LIMITS;
  setInterfaceStyle: (patch: InterfaceStylePatch) => void;
  previewInterfaceColor: (field: InterfaceColorField, color: string | null) => void;
  resetInterfaceStyle: () => void;
}

export function normalizeInterfaceStyle(input: unknown): InterfaceStylePreference {
  const source = isRecord(input) ? input : {};
  const legacyCombinedRadius =
    typeof source.panelControlCornerRadius === "number" && Number.isFinite(source.panelControlCornerRadius)
      ? source.panelControlCornerRadius
      : undefined;
  return {
    accentColor: normalizeColor(source.accentColor, DEFAULT_INTERFACE_STYLE.accentColor),
    roleColors: normalizeRoleColors(source.roleColors),
    windowCornerRadius: clampNumber(
      legacyValue(source, "windowCornerRadius", "windowRadius"),
      INTERFACE_STYLE_LIMITS.windowCornerRadius,
      DEFAULT_INTERFACE_STYLE.windowCornerRadius
    ),
    panelCornerRadius: clampNumber(
      source.panelCornerRadius ?? legacyCombinedRadius,
      INTERFACE_STYLE_LIMITS.panelCornerRadius,
      DEFAULT_INTERFACE_STYLE.panelCornerRadius
    ),
    controlCornerRadius: clampNumber(
      source.controlCornerRadius ?? legacyCombinedRadius,
      INTERFACE_STYLE_LIMITS.controlCornerRadius,
      DEFAULT_INTERFACE_STYLE.controlCornerRadius
    ),
    contentCornerRadius: clampNumber(
      legacyValue(source, "contentCornerRadius", "contentRadius"),
      INTERFACE_STYLE_LIMITS.contentCornerRadius,
      DEFAULT_INTERFACE_STYLE.contentCornerRadius
    ),
    compactCornerRadius: clampNumber(
      source.compactCornerRadius ?? (legacyCombinedRadius !== undefined ? Math.max(0, legacyCombinedRadius - 4) : undefined),
      INTERFACE_STYLE_LIMITS.compactCornerRadius,
      DEFAULT_INTERFACE_STYLE.compactCornerRadius
    ),
    sideOpacity: migrateCombinedOpacity(
      source,
      "sideOpacity",
      "glassOpacity",
      "sideOverlayStrength",
      "glassOverlayStrength",
      INTERFACE_STYLE_LIMITS.sideOpacity,
      DEFAULT_INTERFACE_STYLE.sideOpacity
    ),
    sideOverlayColor: normalizeColor(source.sideOverlayColor, DEFAULT_INTERFACE_STYLE.sideOverlayColor),
    sideStrokeOpacity: clampNumber(
      source.sideStrokeOpacity,
      INTERFACE_STYLE_LIMITS.sideStrokeOpacity,
      DEFAULT_INTERFACE_STYLE.sideStrokeOpacity
    ),
    centerOpacity: migrateCombinedOpacity(
      source,
      "centerOpacity",
      "glassOpacity",
      "centerOverlayStrength",
      "glassOverlayStrength",
      INTERFACE_STYLE_LIMITS.centerOpacity,
      DEFAULT_INTERFACE_STYLE.centerOpacity
    ),
    centerOverlayColor: normalizeColor(
      source.centerOverlayColor,
      DEFAULT_INTERFACE_STYLE.centerOverlayColor
    ),
    centerStrokeOpacity: clampNumber(
      source.centerStrokeOpacity,
      INTERFACE_STYLE_LIMITS.centerStrokeOpacity,
      DEFAULT_INTERFACE_STYLE.centerStrokeOpacity
    ),
    menuOpacity: clampNumber(
      source.menuOpacity,
      INTERFACE_STYLE_LIMITS.menuOpacity,
      DEFAULT_INTERFACE_STYLE.menuOpacity
    ),
    menuOverlayColor: normalizeColor(
      source.menuOverlayColor,
      DEFAULT_INTERFACE_STYLE.menuOverlayColor
    ),
    menuStrokeOpacity: clampNumber(
      source.menuStrokeOpacity,
      INTERFACE_STYLE_LIMITS.menuStrokeOpacity,
      DEFAULT_INTERFACE_STYLE.menuStrokeOpacity
    ),
    ditherOpacity: clampNumber(
      source.ditherOpacity,
      INTERFACE_STYLE_LIMITS.ditherOpacity,
      DEFAULT_INTERFACE_STYLE.ditherOpacity
    ),
    backdropGradientStrength: clampNumber(
      source.backdropGradientStrength,
      INTERFACE_STYLE_LIMITS.backdropGradientStrength,
      DEFAULT_INTERFACE_STYLE.backdropGradientStrength
    ),
    horizontalGradientStrength: clampNumber(
      source.horizontalGradientStrength,
      INTERFACE_STYLE_LIMITS.horizontalGradientStrength,
      DEFAULT_INTERFACE_STYLE.horizontalGradientStrength
    ),
    dividerGradientStrength: clampNumber(
      source.dividerGradientStrength,
      INTERFACE_STYLE_LIMITS.dividerGradientStrength,
      DEFAULT_INTERFACE_STYLE.dividerGradientStrength
    ),
    edgeHighlightBrightness: clampNumber(
      source.edgeHighlightBrightness,
      INTERFACE_STYLE_LIMITS.edgeHighlightBrightness,
      DEFAULT_INTERFACE_STYLE.edgeHighlightBrightness
    ),
    haloBrightness: clampNumber(
      legacyValue(source, "haloBrightness", "pointerGlowBrightness"),
      INTERFACE_STYLE_LIMITS.haloBrightness,
      DEFAULT_INTERFACE_STYLE.haloBrightness
    ),
    pointerResponseRadius: clampNumber(
      legacyValue(source, "pointerResponseRadius", "pointerGlowSize"),
      INTERFACE_STYLE_LIMITS.pointerResponseRadius,
      DEFAULT_INTERFACE_STYLE.pointerResponseRadius
    ),
    pointerSensingDistance: clampNumber(
      source.pointerSensingDistance,
      INTERFACE_STYLE_LIMITS.pointerSensingDistance,
      DEFAULT_INTERFACE_STYLE.pointerSensingDistance
    ),
    pointerFalloff: clampNumber(
      source.pointerFalloff,
      INTERFACE_STYLE_LIMITS.pointerFalloff,
      DEFAULT_INTERFACE_STYLE.pointerFalloff
    ),
    scrubberFrostStrength: clampNumber(
      source.scrubberFrostStrength,
      INTERFACE_STYLE_LIMITS.scrubberFrostStrength,
      DEFAULT_INTERFACE_STYLE.scrubberFrostStrength
    ),
    scrubberDistortStrength: clampNumber(
      source.scrubberDistortStrength,
      INTERFACE_STYLE_LIMITS.scrubberDistortStrength,
      DEFAULT_INTERFACE_STYLE.scrubberDistortStrength
    ),
    scrubberDistortRange: clampNumber(
      source.scrubberDistortRange,
      INTERFACE_STYLE_LIMITS.scrubberDistortRange,
      DEFAULT_INTERFACE_STYLE.scrubberDistortRange
    ),
    scrubberPrismStrength: clampNumber(
      source.scrubberPrismStrength,
      INTERFACE_STYLE_LIMITS.scrubberPrismStrength,
      DEFAULT_INTERFACE_STYLE.scrubberPrismStrength
    ),
    scrubberWaveAmp: clampNumber(
      source.scrubberWaveAmp,
      INTERFACE_STYLE_LIMITS.scrubberWaveAmp,
      DEFAULT_INTERFACE_STYLE.scrubberWaveAmp
    ),
    scrubberWaveSpeed: clampNumber(
      source.scrubberWaveSpeed,
      INTERFACE_STYLE_LIMITS.scrubberWaveSpeed,
      DEFAULT_INTERFACE_STYLE.scrubberWaveSpeed
    ),
    dialogBlur: clampNumber(
      legacyValue(source, "dialogBlur", "glassBlur"),
      INTERFACE_STYLE_LIMITS.dialogBlur,
      DEFAULT_INTERFACE_STYLE.dialogBlur
    ),
    dialogSaturation: clampNumber(
      source.dialogSaturation ?? source.centerSaturation ?? source.glassSaturation,
      INTERFACE_STYLE_LIMITS.dialogSaturation,
      DEFAULT_INTERFACE_STYLE.dialogSaturation
    ),
    dialogOpacity: migrateCombinedOpacity(
      source,
      "dialogOpacity",
      "glassOpacity",
      "dialogOverlayStrength",
      "glassOverlayStrength",
      INTERFACE_STYLE_LIMITS.dialogOpacity,
      DEFAULT_INTERFACE_STYLE.dialogOpacity
    ),
    dialogBackdropDim: clampNumber(
      source.dialogBackdropDim,
      INTERFACE_STYLE_LIMITS.dialogBackdropDim,
      DEFAULT_INTERFACE_STYLE.dialogBackdropDim
    )
  };
}

export function readInterfaceStyle(storage: Storage | undefined = defaultStorage()) {
  if (!storage) return DEFAULT_INTERFACE_STYLE;
  try {
    const raw = storage.getItem(INTERFACE_STYLE_STORAGE_KEY);
    return raw ? normalizeInterfaceStyle(JSON.parse(raw)) : DEFAULT_INTERFACE_STYLE;
  } catch {
    return DEFAULT_INTERFACE_STYLE;
  }
}

export function writeInterfaceStyle(
  value: InterfaceStylePreference,
  storage: Storage | undefined = defaultStorage()
) {
  if (!storage) return;
  storage.setItem(INTERFACE_STYLE_STORAGE_KEY, JSON.stringify(normalizeInterfaceStyle(value)));
}

export function interfaceStyleToCssVariables(
  value: InterfaceStylePreference
): Record<string, string> {
  const normalized = normalizeInterfaceStyle(value);
  const palette = deriveThemeColorPalette(normalized.accentColor, normalized.centerOverlayColor);
  const { accent } = palette;
  const controlInnerRadius = Math.max(0, normalized.controlCornerRadius - 2);
  const microRadius = Math.max(0, Math.round(normalized.compactCornerRadius * 0.75));
  const sideOverlay = colorWithAlpha(
    normalized.sideOverlayColor,
    0.38 * normalized.sideOpacity
  );
  const sideOverlayStrong = colorWithAlpha(
    normalized.sideOverlayColor,
    0.5 * normalized.sideOpacity
  );
  const horizontalGradient = normalized.horizontalGradientStrength;
  const paneLightAlphaFactor = 0.38 * (1 - horizontalGradient);
  const paneMidAlphaFactor = 0.38 * (1 - 0.48 * horizontalGradient);
  const paneEndAlphaFactor = 0.38;
  const secondaryWindowPaneDarkColor = mixHexColors(
    normalized.sideOverlayColor,
    "#000000",
    0.24
  );
  const secondaryWindowPaneDark = colorWithAlpha(
    secondaryWindowPaneDarkColor,
    0.56 * normalized.sideOpacity
  );
  const secondaryWindowPaneLight = colorWithAlpha(
    normalized.sideOverlayColor,
    paneLightAlphaFactor * normalized.sideOpacity
  );
  const secondaryWindowPaneMid = colorWithAlpha(
    normalized.sideOverlayColor,
    paneMidAlphaFactor * normalized.sideOpacity
  );
  const secondaryWindowPaneEnd = colorWithAlpha(
    normalized.sideOverlayColor,
    paneEndAlphaFactor * normalized.sideOpacity
  );
  const centerOverlay = colorWithAlpha(
    normalized.centerOverlayColor,
    0.38 * normalized.centerOpacity
  );
  const centerOverlayStrong = colorWithAlpha(
    normalized.centerOverlayColor,
    0.5 * normalized.centerOpacity
  );
  const controlAlpha = 0.085 * normalized.centerOpacity;
  const clearDimAlpha = 0.52 * Math.min(2, normalized.centerOpacity);
  const pointerSensingDistance = POINTER_SENSING_DISTANCE_BASE_PX * normalized.pointerSensingDistance;
  // The visible glow radius. Sensing distance is the detection/gate radius (how far
  // from an element the glow ignites); the glow itself is drawn at this radius,
  // scaled by pointerResponseRadius so the halo can be tighter or wider than the
  // detection range. Clamped to the sensing distance so the gradient never extends
  // past where the element is still a target.
  const pointerGlowRadius = Math.min(
    pointerSensingDistance,
    pointerSensingDistance * normalized.pointerResponseRadius
  );
  const pointerFillOpacity = 0.028 * normalized.haloBrightness;
  // Build the glow's radial-gradient color stops with a pow() falloff that decays
  // from the centre (see pointerFalloffGradient). We sample alpha(d)=(1-d)^falloff
  // across the circle and emit explicit stops; CSS interpolates linearly between
  // them, approximating the curve.
  const pointerFillGradient = pointerFalloffGradient(
    (t) => `rgb(from var(--glass-pointer-color) r g b / ${roundCssNumber(pointerFillOpacity * 3.4 * t)})`,
    pointerGlowRadius,
    normalized.pointerFalloff,
    "transparent"
  );
  const pointerBorderGradient = pointerFalloffGradient(
    (t) => `rgb(from var(--glass-pointer-color) r g b / ${roundCssNumber(t)})`,
    pointerGlowRadius,
    normalized.pointerFalloff,
    "transparent"
  );
  const dialogPaneLight = colorWithAlpha(
    normalized.centerOverlayColor,
    paneLightAlphaFactor * normalized.dialogOpacity
  );
  const dialogPaneMid = colorWithAlpha(
    normalized.centerOverlayColor,
    paneMidAlphaFactor * normalized.dialogOpacity
  );
  const dialogPaneEnd = colorWithAlpha(
    normalized.centerOverlayColor,
    paneEndAlphaFactor * normalized.dialogOpacity
  );
  const menuPaneLight = colorWithAlpha(
    normalized.menuOverlayColor,
    paneLightAlphaFactor * normalized.menuOpacity
  );
  const menuPaneMid = colorWithAlpha(
    normalized.menuOverlayColor,
    paneMidAlphaFactor * normalized.menuOpacity
  );
  const menuPaneEnd = colorWithAlpha(
    normalized.menuOverlayColor,
    paneEndAlphaFactor * normalized.menuOpacity
  );
  const menuStroke = rgbWithAlpha(255, 255, 255, 0.14 * normalized.menuStrokeOpacity);
  const dialogSaturationCss = String(roundCssNumber(normalized.dialogSaturation));
  const ditherOpacity = 0.055 * normalized.ditherOpacity;
  const dividerGradientStop = roundCssNumber(normalized.dividerGradientStrength * 50);
  const dividerGradientEdge = rgbWithAlpha(
    255,
    255,
    255,
    0.14 * normalized.centerStrokeOpacity * (1 - normalized.dividerGradientStrength)
  );
  const gradientDivider =
    `linear-gradient(90deg, ${dividerGradientEdge} 0%, var(--glass-center-stroke) ${dividerGradientStop}%, var(--glass-center-stroke) ${roundCssNumber(100 - dividerGradientStop)}%, ${dividerGradientEdge} 100%)`;
  const menuDividerGradientEdge = rgbWithAlpha(
    255,
    255,
    255,
    0.14 * normalized.menuStrokeOpacity * (1 - normalized.dividerGradientStrength)
  );
  const menuGradientDivider =
    `linear-gradient(90deg, ${menuDividerGradientEdge} 0%, var(--glass-menu-stroke) ${dividerGradientStop}%, var(--glass-menu-stroke) ${roundCssNumber(100 - dividerGradientStop)}%, ${menuDividerGradientEdge} 100%)`;
  return {
    ...Object.fromEntries(INTERFACE_COLOR_ROLES.map(({ role, token }) => [
      token, themeAccentColors(normalized.roleColors[role]).foreground
    ])),
    "--accent-fill": accent.fill,
    "--accent-primary": accent.foreground,
    "--accent-rgb": accent.channels,
    "--on-accent": accent.onFill,
    "--status-info": palette.info,
    "--text-primary": palette.textPrimary,
    "--text-highlight": palette.textHighlight,
    "--tile-shimmer-primary": palette.shimmerPrimary,
    "--surface-elevated": palette.surfaceElevated,
    "--native-select-popup-background": palette.nativeSelectBackground,
    "--media-backdrop-base": palette.mediaBackdropBase,
    "--doc-bg": palette.docBackground,
    "--doc-surface": palette.docSurface,
    "--doc-surface-elevated": palette.docSurfaceElevated,
    "--doc-border": palette.docBorder,
    "--doc-scrollbar": palette.docScrollbar,
    "--doc-selection": palette.docSelection,
    "--radius-window": `${roundCssNumber(normalized.windowCornerRadius)}px`,
    "--radius-overlay": `${roundCssNumber(normalized.panelCornerRadius)}px`,
    "--radius-panel": `${roundCssNumber(normalized.panelCornerRadius)}px`,
    "--radius-surface": `${roundCssNumber(normalized.panelCornerRadius)}px`,
    "--radius-control": `${roundCssNumber(normalized.controlCornerRadius)}px`,
    "--radius-control-inner": `${roundCssNumber(controlInnerRadius)}px`,
    "--radius-content": `${roundCssNumber(normalized.contentCornerRadius)}px`,
    "--radius-tight": `${roundCssNumber(normalized.compactCornerRadius)}px`,
    "--radius-micro": `${roundCssNumber(microRadius)}px`,
    "--glass-side-blur": "26px",
    "--glass-side-fill": sideOverlay,
    "--glass-side-fill-strong": sideOverlayStrong,
    "--secondary-window-pane-dark": secondaryWindowPaneDark,
    "--secondary-window-pane-light": secondaryWindowPaneLight,
    "--secondary-window-pane-mid": secondaryWindowPaneMid,
    "--secondary-window-pane-end": secondaryWindowPaneEnd,
    "--glass-side-saturation": "1.55",
    "--glass-side-stroke": rgbWithAlpha(255, 255, 255, 0.14 * normalized.sideStrokeOpacity),
    "--glass-center-blur": "26px",
    "--glass-center-fill": centerOverlay,
    "--glass-center-fill-strong": centerOverlayStrong,
    "--glass-center-saturation": dialogSaturationCss,
    "--glass-center-stroke": rgbWithAlpha(255, 255, 255, 0.14 * normalized.centerStrokeOpacity),
    "--glass-dither-opacity": String(roundCssNumber(ditherOpacity)),
    "--glass-backdrop-gradient-opacity": String(roundCssNumber(normalized.backdropGradientStrength)),
    "--glass-horizontal-gradient-strength": String(
      roundCssNumber(normalized.horizontalGradientStrength)
    ),
    "--glass-divider-gradient-strength": String(
      roundCssNumber(normalized.dividerGradientStrength)
    ),
    "--glass-divider-gradient-stop": `${dividerGradientStop}%`,
    "--glass-gradient-divider": gradientDivider,
    "--glass-menu-fill": menuPaneMid,
    "--glass-menu-pane-light": menuPaneLight,
    "--glass-menu-pane-mid": menuPaneMid,
    "--glass-menu-pane-end": menuPaneEnd,
    "--glass-menu-stroke": menuStroke,
    "--glass-menu-gradient-divider": menuGradientDivider,
    "--glass-edge-highlight-brightness": String(
      roundCssNumber(normalized.edgeHighlightBrightness)
    ),
    "--glass-dialog-blur": `${roundCssNumber(34 * normalized.dialogBlur)}px`,
    "--glass-dialog-saturation": dialogSaturationCss,
    "--glass-dialog-fill": dialogPaneMid,
    "--glass-dialog-pane-light": dialogPaneLight,
    "--glass-dialog-pane-mid": dialogPaneMid,
    "--glass-dialog-pane-end": dialogPaneEnd,
    "--dialog-backdrop-dim": rgbWithAlpha(2, 5, 8, normalized.dialogBackdropDim),
    "--glass-blur": "26px",
    "--glass-elevated-blur": `${roundCssNumber(34 * normalized.dialogBlur)}px`,
    "--glass-control-blur": "18px",
    "--glass-saturation": dialogSaturationCss,
    "--glass-background-glow-brightness": String(roundCssNumber(normalized.haloBrightness)),
    "--glass-control": rgbWithAlpha(246, 252, 255, controlAlpha),
    "--glass-readable-surface": centerOverlay,
    "--glass-readable-surface-strong": centerOverlayStrong,
    "--glass-clear-dim": rgbWithAlpha(2, 5, 8, clearDimAlpha),
    "--glass-pointer-glow-radius": `${roundCssNumber(pointerGlowRadius)}px`,
    "--glass-pointer-sensing-distance": `${roundCssNumber(pointerSensingDistance)}px`,
    "--glass-pointer-fill-opacity": String(roundCssNumber(pointerFillOpacity)),
    "--glass-pointer-fill-stops": pointerFillGradient,
    "--glass-pointer-border-stops": pointerBorderGradient,
    "--scrubber-frost-strength": String(roundCssNumber(normalized.scrubberFrostStrength)),
    "--scrubber-distort-strength": String(roundCssNumber(normalized.scrubberDistortStrength)),
    "--scrubber-distort-range": String(roundCssNumber(normalized.scrubberDistortRange)),
    "--scrubber-prism-strength": String(roundCssNumber(normalized.scrubberPrismStrength)),
    "--scrubber-wave-amp": String(roundCssNumber(normalized.scrubberWaveAmp)),
    "--scrubber-wave-speed": String(roundCssNumber(normalized.scrubberWaveSpeed))
  };
}

export function applyInterfaceStyleVariables(
  value: InterfaceStylePreference,
  target: HTMLElement = document.documentElement
) {
  const variables = interfaceStyleToCssVariables(value);
  const paletteChanged = target.style.getPropertyValue("--accent-fill") !== variables["--accent-fill"] ||
    target.style.getPropertyValue("--status-info") !== variables["--status-info"] ||
    INTERFACE_COLOR_ROLES.some(({ token }) => target.style.getPropertyValue(token) !== variables[token]);
  for (const [name, cssValue] of Object.entries(variables)) {
    target.style.setProperty(name, cssValue);
  }
  if (paletteChanged && target === target.ownerDocument?.documentElement) {
    target.ownerDocument.dispatchEvent(new CustomEvent("mangoo-accent-changed", { detail: variables["--accent-fill"] }));
  }
}

export function useInterfaceStyle(): InterfaceStyleController {
  const [value, setValue] = useState<InterfaceStylePreference>(() => readInterfaceStyle());
  const committed = useRef(value);
  const preview = useRef<ColorPreview | null>(null);
  const outgoing = useRef<ColorPreview | null>(null);

  const paint = useCallback(() => {
    const draft = preview.current;
    const base = committed.current;
    if (!draft?.color) {
      applyInterfaceStyleVariables(base);
    } else if (Object.hasOwn(base.roleColors, draft.field)) {
      applyInterfaceStyleVariables({ ...base, roleColors: { ...base.roleColors, [draft.field]: draft.color } });
    } else {
      applyInterfaceStyleVariables({ ...base, [draft.field]: draft.color });
    }
  }, []);

  const receivePreview = useCallback((message: unknown) => {
    if (!isRecord(message) || typeof message.id !== "string" || typeof message.field !== "string") return;
    const { id, field, color } = message;
    if (color === null) {
      if (preview.current?.id !== id) return;
      preview.current = null;
    } else {
      if (!["accentColor", "sideOverlayColor", "centerOverlayColor", "menuOverlayColor"].includes(field) && !Object.hasOwn(committed.current.roleColors, field)) return;
      if (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)) return;
      preview.current = { id, field: field as InterfaceColorField, color };
    }
    paint();
  }, [paint]);

  const previewInterfaceColor = useCallback((field: InterfaceColorField, color: string | null) => {
    if (color === null && outgoing.current?.field !== field) return;
    const id = outgoing.current?.id ?? (crypto.randomUUID?.() ?? Math.random().toString(36).slice(2));
    const message = { id, field, color };
    outgoing.current = color === null ? null : message;
    receivePreview(message);
    broadcastPreference("interfaceColorPreview", message);
  }, [receivePreview]);

  useEffect(() => {
    const unsubscribe = subscribePreference("interfaceColorPreview", receivePreview);
    const endPreview = () => {
      if (outgoing.current) previewInterfaceColor(outgoing.current.field, null);
    };
    window.addEventListener("pagehide", endPreview);
    return () => {
      unsubscribe();
      window.removeEventListener("pagehide", endPreview);
      endPreview();
    };
  }, [previewInterfaceColor, receivePreview]);

  useEffect(() => {
    committed.current = value;
    paint();
    writeInterfaceStyle(value);
  }, [value, paint]);

  const setInterfaceStyle = useCallback((patch: InterfaceStylePatch) => {
    setValue((current) => normalizeInterfaceStyle({
      ...current,
      ...patch,
      roleColors: { ...current.roleColors, ...patch.roleColors }
    }));
  }, []);

  const resetInterfaceStyle = useCallback(() => {
    setValue(DEFAULT_INTERFACE_STYLE);
  }, []);

  return useMemo(
    () => ({ value, limits: INTERFACE_STYLE_LIMITS, setInterfaceStyle, previewInterfaceColor, resetInterfaceStyle }),
    [previewInterfaceColor, resetInterfaceStyle, setInterfaceStyle, value]
  );
}

function defaultStorage(): Storage | undefined {
  return typeof window === "undefined" ? undefined : window.localStorage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function legacyValue(
  source: Record<string, unknown>,
  preferredKey: string,
  legacyKey: string
) {
  return source[preferredKey] ?? source[legacyKey];
}

function migrateCombinedOpacity(
  source: Record<string, unknown>,
  opacityKey: string,
  legacyOpacityKey: string,
  legacyStrengthKey: string,
  fallbackStrengthKey: string,
  limits: { min: number; max: number },
  fallback: number
) {
  const rawOpacity = source[opacityKey] ?? source[legacyOpacityKey];
  const rawStrength = source[legacyStrengthKey] ?? source[fallbackStrengthKey];
  if (typeof rawStrength === "number" && Number.isFinite(rawStrength)) {
    const baseOpacity =
      typeof rawOpacity === "number" && Number.isFinite(rawOpacity) ? rawOpacity : fallback;
    return clampNumber(baseOpacity * rawStrength, limits, fallback);
  }
  return clampNumber(rawOpacity, limits, fallback);
}

function clampNumber(value: unknown, limits: { min: number; max: number }, fallback: number) {
  const number = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(limits.max, Math.max(limits.min, number));
}

function normalizeColor(value: unknown, fallback: string) {
  if (typeof value !== "string") {
    return fallback;
  }
  const color = value.trim();
  return /^#[0-9a-fA-F]{6}$/.test(color) ? color.toLowerCase() : fallback;
}

function colorWithAlpha(color: string, alpha: number) {
  const rgb = hexToRgb(color);
  return rgbWithAlpha(rgb.red, rgb.green, rgb.blue, alpha);
}

function hexToRgb(color: string) {
  const normalized = normalizeColor(color, "#000000");
  return {
    red: Number.parseInt(normalized.slice(1, 3), 16),
    green: Number.parseInt(normalized.slice(3, 5), 16),
    blue: Number.parseInt(normalized.slice(5, 7), 16)
  };
}

// Produce the color-stop list for a pointer-glow radial gradient with a pow()
// falloff that decays from the CENTRE — full strength only at the exact cursor
// point (distance 0), then alpha(d) = (1 - d/R)^falloff all the way out to the
// sensing distance R where it reaches `outerColor` (transparent). There is no
// solid inner core, so the glow is brightest dead-centre and fades continuously.
// `colorAt(t)` maps the curve value t∈[0,1] (1 = full strength) to a color string.
// Returns the stop list only (the `circle R at X Y,` prefix lives in CSS so the
// cursor position can update per frame without recomputing the curve).
function pointerFalloffGradient(
  colorAt: (t: number) => string,
  sensingDistance: number,
  falloff: number,
  outerColor: string
) {
  const SAMPLES = 6;
  const stops: string[] = [`${colorAt(1)} 0`];
  for (let i = 1; i <= SAMPLES; i += 1) {
    const d = i / SAMPLES; // normalized distance from centre to boundary
    const t = Math.pow(1 - d, falloff);
    const position = roundCssNumber(d * sensingDistance);
    const color = i === SAMPLES ? outerColor : colorAt(t);
    stops.push(`${color} ${position}px`);
  }
  return stops.join(", ");
}

function rgbWithAlpha(red: number, green: number, blue: number, alpha: number) {
  return `rgb(${red} ${green} ${blue} / ${roundCssNumber(Math.min(1, Math.max(0, alpha)))})`;
}

function roundCssNumber(value: number) {
  return Math.round(value * 1000) / 1000;
}
