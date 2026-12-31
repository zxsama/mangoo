export type TooltipPlacement = "top" | "bottom" | "left" | "right";
export type TooltipPreferredPlacement = TooltipPlacement | "auto";

export interface TooltipContent {
  text: string;
  shortcuts: string[][];
}

export interface TooltipRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface TooltipSize {
  width: number;
  height: number;
}

export interface TooltipPositionResult {
  left: number;
  top: number;
  placement: TooltipPlacement;
}

export interface ResolveTooltipContentInput {
  tooltipAttr?: string | null;
  titleAttr?: string | null;
  shortcutActionAttr?: string | null;
  shortcutAttr?: string | null;
  resolveShortcut?: (actionId: string) => string | null;
}

const KEY_DISPLAY_MAP: Readonly<Record<string, string>> = {
  arrowleft: "←",
  left: "←",
  arrowright: "→",
  right: "→",
  arrowup: "↑",
  up: "↑",
  arrowdown: "↓",
  down: "↓",
  escape: "Esc",
  esc: "Esc",
  backspace: "Backspace",
  delete: "Del",
  del: "Del",
  space: "Space",
  spacebar: "Space",
  "空格": "Space",
  enter: "Enter",
  return: "Enter",
  "回车": "Enter",
  tab: "Tab",
  ctrl: "Ctrl",
  control: "Ctrl",
  shift: "Shift",
  alt: "Alt",
  option: "Alt",
  meta: "Meta",
  cmd: "Meta",
  command: "Meta",
  home: "Home",
  end: "End",
  pageup: "PgUp",
  pagedown: "PgDn",
  click: "Click"
};

const MODIFIER_TOKENS = new Set(["ctrl", "control", "shift", "alt", "option", "meta", "cmd", "command"]);

const NAMED_SINGLE_KEYS = new Set([
  "tab",
  "esc",
  "escape",
  "space",
  "spacebar",
  "空格",
  "enter",
  "return",
  "回车",
  "backspace",
  "delete",
  "del",
  "home",
  "end",
  "pageup",
  "pagedown",
  "arrowleft",
  "arrowright",
  "arrowup",
  "arrowdown",
  "←",
  "→",
  "↑",
  "↓"
]);

const NON_MODIFIER_VALID_SYMBOL_RE = /^(?:[A-Za-z0-9\[\],.=/\\;\-`'+]|F(?:[1-9]|1[0-2]))$/i;

export function formatTooltipKeyToken(rawToken: string): string {
  const trimmed = rawToken.trim();
  if (!trimmed) return "";
  const mapped = KEY_DISPLAY_MAP[trimmed.toLowerCase()];
  if (mapped) return mapped;
  if (/^f\d{1,2}$/i.test(trimmed)) return trimmed.toUpperCase();
  if (/^[a-z]$/.test(trimmed)) return trimmed.toUpperCase();
  return trimmed;
}

function splitComboKeys(combo: string): string[] {
  const trimmed = combo.trim();
  if (!trimmed) return [];
  if (trimmed === "+") return ["+"];

  const tokens: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "+") {
      const part = current.trim();
      if (part) {
        tokens.push(part);
        current = "";
        // Preserve a literal "+" key when written as "Ctrl++" or trailing "+".
        const remaining = trimmed.slice(i + 1).trim();
        if (remaining === "+") {
          tokens.push("+");
          break;
        }
      } else {
        current += ch;
      }
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) tokens.push(tail);
  return tokens;
}

function splitShortcutAlternatives(raw: string): string[] {
  const segments: string[] = [];
  for (const semiPart of raw.split(";")) {
    const trimmed = semiPart.trim();
    if (!trimmed) continue;
    let current = "";
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch === "/") {
        const before = current.trimEnd();
        const after = trimmed.slice(i + 1).trimStart();
        // Treat "/" as a literal key in combos like "Ctrl+/" rather than an alternative separator.
        if (before.endsWith("+") || !before || !after) {
          current += ch;
        } else {
          segments.push(before);
          current = "";
        }
      } else {
        current += ch;
      }
    }
    const tail = current.trim();
    if (tail) segments.push(tail);
  }
  return segments;
}

export function parseShortcutChips(raw: string): string[][] {
  if (!raw || !raw.trim()) return [];
  const result: string[][] = [];
  const seen = new Set<string>();

  for (const alternative of splitShortcutAlternatives(raw)) {
    const keys = splitComboKeys(alternative)
      .map(formatTooltipKeyToken)
      .filter(Boolean);
    if (keys.length === 0) continue;
    const signature = keys.join("\u0000");
    if (seen.has(signature)) continue;
    seen.add(signature);
    result.push(keys);
  }

  return result;
}

function isLikelyShortcutCombo(combo: string, allowSingleAsciiLetter: boolean): boolean {
  const tokens = splitComboKeys(combo);
  if (tokens.length === 0) return false;

  if (tokens.length === 1) {
    const lower = tokens[0].toLowerCase();
    if (NAMED_SINGLE_KEYS.has(lower)) return true;
    if (/^f(?:[1-9]|1[0-2])$/i.test(tokens[0])) return true;
    if (allowSingleAsciiLetter && /^[A-Za-z]$/.test(tokens[0])) return true;
    return false;
  }

  const last = tokens[tokens.length - 1];
  const modifiers = tokens.slice(0, -1);
  if (!modifiers.every((token) => MODIFIER_TOKENS.has(token.toLowerCase()))) {
    return false;
  }
  const lowerLast = last.toLowerCase();
  if (NAMED_SINGLE_KEYS.has(lowerLast) || lowerLast === "click") return true;
  return NON_MODIFIER_VALID_SYMBOL_RE.test(last);
}

const TRAILING_PARENS_RE = /^(.*?)[\s\u00a0]*(?:\(([^()]+)\)|（([^（）]+)）)\s*$/;

export function extractTrailingShortcutFromTitle(raw: string): {
  text: string;
  shortcuts: string[][];
} {
  const trimmed = raw.trim();
  if (!trimmed) return { text: "", shortcuts: [] };

  const match = TRAILING_PARENS_RE.exec(trimmed);
  if (!match) return { text: trimmed, shortcuts: [] };

  const prefix = match[1].trim();
  if (!prefix) return { text: trimmed, shortcuts: [] };

  const isCjkParens = match[3] !== undefined;
  const inner = (match[2] ?? match[3] ?? "").trim();
  if (!inner) return { text: trimmed, shortcuts: [] };

  const alternatives = splitShortcutAlternatives(inner);
  if (alternatives.length === 0) return { text: trimmed, shortcuts: [] };

  const allowSingleAsciiLetter = isCjkParens || alternatives.length > 1;
  if (!alternatives.every((item) => isLikelyShortcutCombo(item, allowSingleAsciiLetter))) {
    return { text: trimmed, shortcuts: [] };
  }

  const shortcuts = parseShortcutChips(inner);
  if (shortcuts.length === 0) return { text: trimmed, shortcuts: [] };
  return { text: prefix, shortcuts };
}

function appendUniqueShortcuts(target: string[][], seen: Set<string>, next: string[][]): void {
  for (const combo of next) {
    if (combo.length === 0) continue;
    const signature = combo.join("\u0000");
    if (seen.has(signature)) continue;
    seen.add(signature);
    target.push(combo);
  }
}

export function resolveTooltipContent(input: ResolveTooltipContentInput): TooltipContent | null {
  const rawText = (input.tooltipAttr ?? input.titleAttr ?? "").trim();
  const explicitShortcuts: string[][] = [];
  const seen = new Set<string>();

  if (input.shortcutActionAttr && input.resolveShortcut) {
    for (const actionId of input.shortcutActionAttr.split(/[\s,]+/).filter(Boolean)) {
      const binding = input.resolveShortcut(actionId);
      if (binding) {
        appendUniqueShortcuts(explicitShortcuts, seen, parseShortcutChips(binding));
      }
    }
  }

  if (input.shortcutAttr) {
    appendUniqueShortcuts(explicitShortcuts, seen, parseShortcutChips(input.shortcutAttr));
  }

  const extracted = extractTrailingShortcutFromTitle(rawText);
  const text = extracted.shortcuts.length > 0 ? extracted.text : rawText;
  const shortcuts = explicitShortcuts.length > 0 ? explicitShortcuts : extracted.shortcuts;

  if (!text && shortcuts.length === 0) return null;
  return { text, shortcuts };
}

export interface RedundantTooltipCheckInput {
  content: TooltipContent;
  hasExplicitTooltip: boolean;
  visibleText: string;
  isOverflowing: boolean;
  overflowOnly: boolean;
}

function normalizeVisibleTooltipText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

export function shouldSuppressRedundantTooltip(input: RedundantTooltipCheckInput): boolean {
  if (input.overflowOnly && !input.isOverflowing) {
    return true;
  }
  if (input.hasExplicitTooltip || input.content.shortcuts.length > 0) {
    return false;
  }
  if (input.isOverflowing) {
    return false;
  }
  const tooltipText = normalizeVisibleTooltipText(input.content.text);
  const visibleText = normalizeVisibleTooltipText(input.visibleText);
  if (!tooltipText || !visibleText) {
    return false;
  }
  return tooltipText === visibleText;
}

function clamp(value: number, min: number, max: number): number {
  if (max <= min) return min;
  return Math.max(min, Math.min(max, value));
}

export function resolveTooltipPosition(
  anchorRect: TooltipRect,
  tooltipSize: TooltipSize,
  viewport: TooltipSize,
  preferredPlacement: TooltipPreferredPlacement = "auto",
  options?: { offset?: number; gutter?: number }
): TooltipPositionResult {
  const offset = options?.offset ?? 8;
  const gutter = options?.gutter ?? 10;

  const spaceTop = anchorRect.top - gutter;
  const spaceBottom = viewport.height - anchorRect.bottom - gutter;
  const spaceLeft = anchorRect.left - gutter;
  const spaceRight = viewport.width - anchorRect.right - gutter;

  let placement: TooltipPlacement;
  if (preferredPlacement === "auto") {
    const needed = tooltipSize.height + offset;
    if (spaceTop < needed + 6 && spaceBottom >= spaceTop) {
      placement = "bottom";
    } else if (spaceTop >= needed) {
      placement = "top";
    } else {
      placement = spaceBottom >= spaceTop ? "bottom" : "top";
    }
  } else if (preferredPlacement === "top") {
    placement =
      spaceTop < tooltipSize.height + offset && spaceBottom > spaceTop ? "bottom" : "top";
  } else if (preferredPlacement === "bottom") {
    placement =
      spaceBottom < tooltipSize.height + offset && spaceTop > spaceBottom ? "top" : "bottom";
  } else if (preferredPlacement === "left") {
    placement =
      spaceLeft < tooltipSize.width + offset && spaceRight > spaceLeft ? "right" : "left";
  } else {
    placement =
      spaceRight < tooltipSize.width + offset && spaceLeft > spaceRight ? "left" : "right";
  }

  let left: number;
  let top: number;

  if (placement === "top" || placement === "bottom") {
    const idealLeft = anchorRect.left + anchorRect.width / 2 - tooltipSize.width / 2;
    left = clamp(idealLeft, gutter, viewport.width - tooltipSize.width - gutter);
    const idealTop =
      placement === "top"
        ? anchorRect.top - tooltipSize.height - offset
        : anchorRect.bottom + offset;
    top = clamp(idealTop, gutter, viewport.height - tooltipSize.height - gutter);
  } else {
    const idealLeft =
      placement === "left"
        ? anchorRect.left - tooltipSize.width - offset
        : anchorRect.right + offset;
    left = clamp(idealLeft, gutter, viewport.width - tooltipSize.width - gutter);
    const idealTop = anchorRect.top + anchorRect.height / 2 - tooltipSize.height / 2;
    top = clamp(idealTop, gutter, viewport.height - tooltipSize.height - gutter);
  }

  return {
    left: Math.round(left),
    top: Math.round(top),
    placement
  };
}
