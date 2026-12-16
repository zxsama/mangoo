export function webAddress(value: string): string | null {
  const raw = value.trim();
  if (raw.length > 8192 || !/^https?:\/\//i.test(raw) || /[\u0000-\u001f\u007f\\]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (!url.hostname || url.username || url.password) return null;
    return url.href.length <= 8192 ? url.href : null;
  } catch { return null; }
}

export function shortcutAddress(text: string): string | null {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length === 1 && webAddress(lines[0])) return webAddress(lines[0]);
  let internetShortcut = false;
  for (const entry of lines) {
    const line = entry.trim();
    if (line.startsWith("[")) internetShortcut = /^\[InternetShortcut\]$/i.test(line);
    else if (internetShortcut && /^URL\s*=/i.test(line)) return webAddress(line.slice(line.indexOf("=") + 1));
  }
  const property = /<key>\s*URL\s*<\/key>\s*<string>([^<]+)<\/string>/i.exec(text);
  return property ? webAddress(property[1].replaceAll("&amp;", "&")) : null;
}

const languageNames: Record<string, string> = {
  cjs: "JavaScript", mjs: "JavaScript", cts: "TypeScript", mts: "TypeScript", ts: "TypeScript", tsx: "TSX",
  cs: "C#", fs: "F#", fsx: "F#", m: "Objective-C", mm: "Objective-C++", vb: "VB.NET",
  pyw: "Python", pyi: "Python", ps1: "PowerShell", psm1: "PowerShell", zsh: "Shell", fish: "Shell",
  ipynb: "JSON", jsonl: "JSON", json5: "JSON", jsonc: "JSON", '.prettierrc': "JSON", '.babelrc': "JSON",
  config: "XML", xsd: "XML", csproj: "XML", xaml: "XML", xsl: "XML", xhtml: "HTML",
  h: "C", hpp: "C++", glsl: "C", frag: "C", vert: "C", gradle: "Groovy", kts: "Kotlin",
  cfg: "Properties files", ini: "Properties files", toml: "TOML", cmake: "CMake", "cmakelists.txt": "CMake",
  dockerfile: "Dockerfile", containerfile: "Dockerfile", gemfile: "Ruby", rakefile: "Ruby",
  mdx: "Markdown", patch: "diff", vue: "Vue", svelte: "HTML", astro: "HTML", proto: "ProtoBuf",
  asm: "Gas", hrl: "Erlang", ddl: "SQL", dml: "SQL", xslt: "XML", conf: "Properties files", latex: "LaTeX",
  readme: "Markdown", changelog: "Markdown", ".editorconfig": "Properties files", ".eslintrc": "JSON",
  ".clang-format": "YAML", ".clang-tidy": "YAML"
};

export function languageHint(name: string): string | undefined {
  const lower = name.toLowerCase();
  const key = Object.hasOwn(languageNames, lower) ? lower : lower.split(".").at(-1)!;
  return Object.hasOwn(languageNames, key) ? languageNames[key] : undefined;
}
