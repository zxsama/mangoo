export function fileNameError(name: string): string | null {
  if (name.length === 0) return "名称不能为空";
  if (name.length > 255) return "名称过长，请缩短到 255 个字符以内";
  if (name.endsWith(".")) return "名称不能以句点结尾";
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(name)) return '名称不能包含 \\ / : * ? " < > | 或控制字符';
  const stem = name.split(".", 1)[0].trimEnd();
  if (/^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])$/i.test(stem)) {
    return `“${stem}”是 Windows 保留名称`;
  }
  return null;
}
