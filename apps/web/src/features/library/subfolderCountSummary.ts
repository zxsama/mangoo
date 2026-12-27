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
  const filePart = `${validFiles.toLocaleString()} 个文件`;
  const subfolderPart = `${validSubfolders.toLocaleString()}${hasMoreSubfolders ? "+" : ""} 子文件夹`;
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
  const summary = formatSubfolderCountSummary(input);
  if (summary.loading) {
    return {
      loading: true,
      label: "正在统计文件夹内容",
      primaryCount: "",
      primaryUnit: "",
      secondaryCount: null,
      secondaryUnit: null
    };
  }
  const files = Math.floor(input.fileCount ?? 0);
  const subfolders = Math.floor(input.subfolderCount ?? 0);
  const subfolderText = `${subfolders.toLocaleString()}${input.hasMoreSubfolders ? "+" : ""}`;
  if (files === 0 && subfolders > 0) {
    return {
      loading: false,
      label: summary.text,
      primaryCount: subfolderText,
      primaryUnit: "子文件夹",
      secondaryCount: null,
      secondaryUnit: null
    };
  }
  return {
    loading: false,
    label: summary.text,
    primaryCount: files.toLocaleString(),
    primaryUnit: "文件",
    secondaryCount: subfolders > 0 ? subfolderText : null,
    secondaryUnit: subfolders > 0 ? "子文件夹" : null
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
