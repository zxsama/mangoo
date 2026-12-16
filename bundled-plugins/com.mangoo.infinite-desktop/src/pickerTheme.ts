/** Marshal the host's resolved design tokens to the native dialog process.
 * Rasterizing a single pixel resolves CSS Color 4 values and retains their alpha. */
export function pickerTheme() {
  const css = getComputedStyle(document.querySelector(".workbench-column-center") ?? document.documentElement);
  const pixel = document.createElement("canvas");
  pixel.width = pixel.height = 1;
  const context = pixel.getContext("2d", { willReadFrequently: true })!;
  const color = (token: string) => {
    const value = css.getPropertyValue(token).trim();
    if (!CSS.supports("color", value)) throw Error("缺少界面颜色 " + token);
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = value;
    context.fillRect(0, 0, 1, 1);
    return "#" + Array.from(context.getImageData(0, 0, 1, 1).data,
      channel => channel.toString(16).padStart(2, "0")).join("");
  };
  const length = (token: string) => Number.parseFloat(css.getPropertyValue(token));
  const background = color("--glass-dialog-pane-mid");
  return {
    background: background.slice(0, 7), opacity: Number.parseInt(background.slice(7), 16) / 255,
    light: color("--glass-dialog-pane-light"), end: color("--glass-dialog-pane-end"),
    foreground: color("--text-primary"), muted: color("--text-muted"),
    accent: color("--accent-fill"), onAccent: color("--on-accent"), selection: color("--accent-muted"),
    control: color("--glass-control"), outline: color("--glass-border"), focus: color("--interactive-focus"),
    scrollbar: color("--scrollbar-thumb"), overlayRadius: length("--radius-overlay"),
    pointer: color("--glass-pointer-color"), pointerRadius: length("--glass-pointer-glow-radius"),
    pointerOpacity: length("--glass-pointer-fill-opacity"), controlRadius: length("--radius-control"),
    tightRadius: length("--radius-tight"),
    fontFamily: css.fontFamily.replace(/["']/g, "").replace(/,\s*(?:system-ui|sans-serif)\b/gi, ""),
    reducedTransparency: matchMedia("(prefers-reduced-transparency: reduce), (forced-colors: active)").matches
  };
}
