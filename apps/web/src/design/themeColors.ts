// sRGB relative luminance, shared by interface accents and user-defined swatches.
function linearChannel(byte: number) {
  const srgb = byte / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(rgb: readonly number[]) {
  return 0.2126 * linearChannel(rgb[0]) + 0.7152 * linearChannel(rgb[1]) + 0.0722 * linearChannel(rgb[2]);
}

function parseHexBytes(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16)
  ];
}

function rgbBytesToHex(red: number, green: number, blue: number): string {
  const clampByte = (value: number) => Math.max(0, Math.min(255, Math.round(value)));
  return `#${[clampByte(red), clampByte(green), clampByte(blue)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`;
}

export function mixHexColors(startColor: string, endColor: string, ratio: number): string {
  const start = parseHexBytes(startColor);
  const end = parseHexBytes(endColor);
  const clamped = Math.min(1, Math.max(0, ratio));
  return rgbBytesToHex(
    start[0] + (end[0] - start[0]) * clamped,
    start[1] + (end[1] - start[1]) * clamped,
    start[2] + (end[2] - start[2]) * clamped
  );
}

function rgbToHsl(red: number, green: number, blue: number): { h: number; s: number; l: number } {
  const r = red / 255;
  const g = green / 255;
  const b = blue / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return { h: ((h * 60) + 360) % 360, s, l };
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.max(0, Math.min(1, s));
  const light = Math.max(0, Math.min(1, l));
  const c = (1 - Math.abs(2 * light - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = light - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) [r, g, b] = [c, x, 0];
  else if (hue < 120) [r, g, b] = [x, c, 0];
  else if (hue < 180) [r, g, b] = [0, c, x];
  else if (hue < 240) [r, g, b] = [0, x, c];
  else if (hue < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

function clampRange(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

export function themeAccentColors(fill: string) {
  const bytes = parseHexBytes(fill);
  const luminance = relativeLuminance(bytes);
  // Lift very dark accents for small labels and icons on the dark workbench.
  // Mixing in linear light keeps the resulting luminance continuous across the threshold.
  const white = luminance < 0.32 ? (0.32 - luminance) / (1 - luminance) : 0;
  const channels = white === 0 ? bytes : bytes.map(byte => {
    const linear = linearChannel(byte) * (1 - white) + white;
    return Math.round(255 * (1.055 * linear ** (1 / 2.4) - 0.055));
  });
  return {
    fill,
    foreground: rgbBytesToHex(channels[0], channels[1], channels[2]),
    channels: channels.join(" "),
    onFill: 1.05 / (luminance + 0.05) > (luminance + 0.05) / 0.05 ? "#ffffff" : "#000000"
  };
}

export interface DerivedThemeColorPalette {
  accent: ReturnType<typeof themeAccentColors>;
  info: string;
  textPrimary: string;
  textHighlight: string;
  shimmerPrimary: string;
  surfaceElevated: string;
  nativeSelectBackground: string;
  mediaBackdropBase: string;
  docBackground: string;
  docSurface: string;
  docSurfaceElevated: string;
  docBorder: string;
  docScrollbar: string;
  docSelection: string;
}

// Compute same-hue-family UI tokens (info, tinted light text, sheen, and dark
// document/backdrop slates) from one primary theme color plus the center tint.
export function deriveThemeColorPalette(
  accentFill: string,
  centerOverlayColor = "#080c10"
): DerivedThemeColorPalette {
  const accent = themeAccentColors(accentFill);
  const [r, g, b] = parseHexBytes(accent.foreground);
  const hsl = rgbToHsl(r, g, b);
  const isNeutral = hsl.s < 0.08;

  const infoRgb = isNeutral
    ? hslToRgb(211, 0.34, 0.76)
    : hslToRgb((hsl.h + 18) % 360, clampRange(hsl.s * 0.92, 0.44, 0.74), clampRange(hsl.l, 0.7, 0.78));
  const info = themeAccentColors(rgbBytesToHex(infoRgb[0], infoRgb[1], infoRgb[2])).foreground;

  const shimmerRgb = isNeutral
    ? hslToRgb(204, 0.22, 0.78)
    : hslToRgb((hsl.h + 8) % 360, clampRange(hsl.s * 1.05, 0.46, 0.86), 0.76);
  const shimmerPrimary = `rgb(${shimmerRgb[0]} ${shimmerRgb[1]} ${shimmerRgb[2]} / 0.12)`;

  const textPrimary = mixHexColors("#f5f7f8", accent.foreground, 0.08);
  const textHighlight = mixHexColors("#ffffff", accent.foreground, 0.05);

  const surfaceElevated = mixHexColors(
    centerOverlayColor,
    mixHexColors("#ffffff", accent.foreground, 0.22),
    0.12
  );
  const nativeSelectBackground = mixHexColors(
    centerOverlayColor,
    mixHexColors("#ffffff", accent.foreground, 0.12),
    0.11
  );
  const mediaBackdropBase = mixHexColors(centerOverlayColor, "#000000", 0.5);

  const docBackground = mixHexColors(
    centerOverlayColor,
    mixHexColors("#2c3846", accent.foreground, 0.24),
    0.26
  );
  const docSurface = mixHexColors(docBackground, "#ffffff", 0.07);
  const docSurfaceElevated = mixHexColors(docBackground, "#ffffff", 0.14);
  const docBorder = mixHexColors(docBackground, "#ffffff", 0.12);
  const docScrollbar = mixHexColors(docBackground, accent.foreground, 0.3);
  const docSelection = mixHexColors(docBackground, accent.foreground, 0.24);

  return {
    accent,
    info,
    textPrimary,
    textHighlight,
    shimmerPrimary,
    surfaceElevated,
    nativeSelectBackground,
    mediaBackdropBase,
    docBackground,
    docSurface,
    docSurfaceElevated,
    docBorder,
    docScrollbar,
    docSelection
  };
}
