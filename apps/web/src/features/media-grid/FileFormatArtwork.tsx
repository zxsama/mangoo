import type { CSSProperties, ReactNode } from "react";
import type { MediaRecord } from "../../core/types";
import { resolveFileFormat, type FileCategory } from "./fileFormat";

type FormatFile = Pick<MediaRecord, "name" | "ext"> & Partial<Pick<MediaRecord, "kind">>;
type FormatStyle = CSSProperties & { "--file-format-color": string };

export function FileFormatBadge({ file }: { file: FormatFile }) {
  const format = resolveFileFormat(file);
  if (!format.showBadge) return null;
  return <span className="file-format-badge" style={{ "--file-format-color": format.color } as FormatStyle} title={format.label}>{format.label}</span>;
}

const glyphs: Record<FileCategory, ReactNode> = {
  file: <><path d="M32 40h17M32 48h24M32 56h13" /><circle cx="55" cy="56" r="2" fill="white" stroke="none" /></>,
  document: <><path d="M32 40h8v8h-8z" fill="white" stroke="none" /><path d="M46 41h10M46 47h10M33 54h23M33 60h14" /></>,
  audio: <><path d="M39 57V39l16-3v17M39 45l16-3" /><g stroke="none" fill="white"><ellipse cx="35" cy="57" rx="5.5" ry="4.5" /><ellipse cx="51" cy="53" rx="5.5" ry="4.5" /></g></>,
  archive: <><path d="M41 34h6v4h-6zM35 38h6v4h-6zM41 42h6v4h-6zM35 46h6v4h-6z" fill="white" stroke="none" /><path d="M39 53h5l3 7H36z" /></>,
  web: <><circle cx="44" cy="49" r="13" /><path d="M31 49h26M44 36c-8 6-8 20 0 26 8-6 8-20 0-26Z" /></>,
  code: <path d="m36 42-8 7 8 7m16-14 8 7-8 7m-5-19-6 24" />,
  video: <path d="M37 38a2 2 0 0 1 3-2l17 11a2 2 0 0 1 0 4L40 62a2 2 0 0 1-3-2z" fill="white" stroke="none" />,
  image: <><circle cx="50" cy="41" r="4" fill="#fff4ad" stroke="none" /><path d="m28 59 11-14 7 9 6-6 9 11z" fill="white" stroke="none" /></>,
  font: <path d="M30 60 39 37l9 23m-14-9h10m7-7c12-4 8 8 9 16m-1-10c-13-1-10 13-1 8" />,
  model: <><path d="m44 35 13 7v14l-13 7-13-7V42z" /><path d="m31 42 13 7 13-7M44 49v14" /><path d="m31 42 13 7v14l-13-7z" fill="white" opacity=".35" stroke="none" /></>
};

export function FileFormatArtwork({ file }: { file: FormatFile }) {
  const format = resolveFileFormat(file);
  return (
    <span className="file-format-artwork" data-file-category={format.category} role="img" aria-label={format.extension ? `${format.label} 文件` : "文件"} style={{ "--file-format-color": format.color } as FormatStyle}>
      <svg aria-hidden="true" viewBox="0 0 84 88" focusable="false" fill="none">
        <path d="M22 6h25l19 19v48a8 8 0 0 1-8 8H22a8 8 0 0 1-8-8V14a8 8 0 0 1 8-8Z" fill="var(--file-format-color)" />
        <path d="M22 6h25l19 19v47a7 7 0 0 1-7 7H21a7 7 0 0 1-7-7V14a8 8 0 0 1 8-8Z" fill="white" opacity=".83" />
        <path d="M47 7v13a8 8 0 0 0 8 8h11v-3z" fill="var(--file-format-color)" opacity=".36" />
        <path d="M47 6v12a7 7 0 0 0 7 7h12Z" fill="var(--file-format-color)" />
        <path d="M47 6v12a7 7 0 0 0 7 7h12Z" fill="white" opacity=".36" />
        <rect x="18" y="34" width="52" height="38" rx="8" fill="var(--file-format-color)" opacity=".22" />
        <rect x="18" y="30" width="52" height="38" rx="8" fill="var(--file-format-color)" />
        <g stroke="white" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">{glyphs[format.category]}</g>
      </svg>
      <span className="file-format-artwork-label" title={format.label}>{format.label}</span>
    </span>
  );
}
