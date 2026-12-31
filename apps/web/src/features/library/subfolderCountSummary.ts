export interface SubfolderCountSummaryInput {
  fileCount: number | null | undefined;
  subfolderCount: number | null | undefined;
  hasMoreSubfolders?: boolean;
  pending: boolean;
}

export interface SubfolderCountSummary {
  loading: boolean;
  text: string;
}

export interface SubfolderMagazineMeta {
  loading: boolean;
  label: string;
  primaryCount: string;
  primaryUnit: string;
  secondaryCount: string | null;
  secondaryUnit: string | null;
}

export type MagazineTitleLengthTier = "short" | "medium" | "long";

const countNumberFormatter = new Intl.NumberFormat();

function formatCountNumber(value: number): string {
  return countNumberFormatter.format(value);
}

export function formatSubfolderCountSummary({
  fileCount,
  subfolderCount,
  hasMoreSubfolders = false,
  pending
}: SubfolderCountSummaryInput): SubfolderCountSummary {
  const validFiles =
    typeof fileCount === "number" && Number.isFinite(fileCount) && fileCount >= 0
      ? Math.floor(fileCount)
      : null;
  const validSubfolders =
    typeof subfolderCount === "number" && Number.isFinite(subfolderCount) && subfolderCount >= 0
      ? Math.floor(subfolderCount)
      : null;
  if (pending || validFiles === null || validSubfolders === null) {
    return { loading: true, text: "" };
  }
  const filePart = `${formatCountNumber(validFiles)} 个文件`;
  const subfolderPart = `${formatCountNumber(validSubfolders)}${hasMoreSubfolders ? "+" : ""} 子文件夹`;
  if (validSubfolders > 0) {
    if (validFiles === 0) {
      return { loading: false, text: subfolderPart };
    }
    return { loading: false, text: `${filePart}、${subfolderPart}` };
  }
  return { loading: false, text: filePart };
}

export function formatSubfolderMagazineMeta(
  input: SubfolderCountSummaryInput
): SubfolderMagazineMeta {
  const validFiles =
    typeof input.fileCount === "number" && Number.isFinite(input.fileCount) && input.fileCount >= 0
      ? Math.floor(input.fileCount)
      : null;
  const validSubfolders =
    typeof input.subfolderCount === "number" &&
    Number.isFinite(input.subfolderCount) &&
    input.subfolderCount >= 0
      ? Math.floor(input.subfolderCount)
      : null;
  if (input.pending || validFiles === null || validSubfolders === null) {
    return {
      loading: true,
      label: "正在统计文件夹内容",
      primaryCount: "",
      primaryUnit: "",
      secondaryCount: null,
      secondaryUnit: null
    };
  }
  const hasMore = Boolean(input.hasMoreSubfolders);
  const filesText = formatCountNumber(validFiles);
  const subfolderText = `${formatCountNumber(validSubfolders)}${hasMore ? "+" : ""}`;
  if (validFiles === 0 && validSubfolders > 0) {
    return {
      loading: false,
      label: `${subfolderText} 子文件夹`,
      primaryCount: subfolderText,
      primaryUnit: "子文件夹",
      secondaryCount: null,
      secondaryUnit: null
    };
  }
  const label =
    validSubfolders > 0
      ? `${filesText} 个文件、${subfolderText} 子文件夹`
      : `${filesText} 个文件`;
  return {
    loading: false,
    label,
    primaryCount: filesText,
    primaryUnit: "文件",
    secondaryCount: validSubfolders > 0 ? subfolderText : null,
    secondaryUnit: validSubfolders > 0 ? "子文件夹" : null
  };
}

export function resolveMagazineTitleLengthTier(name: string): MagazineTitleLengthTier {
  const trimmed = name.trim();
  let weightedUnits = 0;
  for (const ch of trimmed) {
    weightedUnits += ch.charCodeAt(0) > 0xff ? 1.75 : 1;
  }
  if (weightedUnits <= 8) return "short";
  if (weightedUnits <= 16) return "medium";
  return "long";
}
