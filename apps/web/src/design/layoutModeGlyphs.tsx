import type { SVGProps } from "react";

interface ModeGlyphProps extends SVGProps<SVGSVGElement> {
  active?: boolean;
  size?: number;
}

export function ReadingSingleGlyph({ active = false, size = 22, ...props }: ModeGlyphProps) {
  const strokeWidth = active ? 1.7 : 1.45;
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 24 24" width={size} {...props}>
      <rect
        fill={active ? "currentColor" : "none"}
        fillOpacity={active ? 0.14 : 0}
        height="17"
        rx="3"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        width="16"
        x="4"
        y="3.5"
      />
      <circle cx="9.25" cy="9" fill="currentColor" fillOpacity={active ? 0.85 : 0.65} r="1.4" />
      <path
        d="M6.5 17.5L10.4 13.4C10.9 12.88 11.72 12.88 12.22 13.4L14.1 15.35L15.45 14C15.92 13.53 16.68 13.53 17.15 14L19.5 16.4"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={strokeWidth * 0.9}
      />
    </svg>
  );
}

export function ReadingMangaGlyph({ active = false, size = 22, ...props }: ModeGlyphProps) {
  const strokeWidth = active ? 1.7 : 1.45;
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 24 24" width={size} {...props}>
      <path
        d="M6 2.5V4.4C6 5.28 6.72 6 7.6 6H16.4C17.28 6 18 5.28 18 4.4V2.5"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth={strokeWidth}
      />
      <rect
        fill={active ? "currentColor" : "none"}
        fillOpacity={active ? 0.16 : 0}
        height="7.5"
        rx="1.8"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        width="12"
        x="6"
        y="8.25"
      />
      <line
        stroke="currentColor"
        strokeLinecap="round"
        strokeOpacity={active ? 0.85 : 0.65}
        strokeWidth={strokeWidth * 0.85}
        x1="11.2"
        x2="10.2"
        y1="8.7"
        y2="15.3"
      />
      <path
        d="M6 21.5V19.6C6 18.72 6.72 18 7.6 18H16.4C17.28 18 18 18.72 18 19.6V21.5"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth={strokeWidth}
      />
    </svg>
  );
}

export function ReadingDoubleGlyph({ active = false, size = 22, ...props }: ModeGlyphProps) {
  const strokeWidth = active ? 1.7 : 1.45;
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 24 24" width={size} {...props}>
      <path
        d="M3.25 6.4C3.25 5.35 4.1 4.5 5.15 4.5H9.9C11.06 4.5 12 5.44 12 6.6V19.2C12 18.4 11.2 17.75 10.25 17.75H5.15C4.1 17.75 3.25 16.9 3.25 15.85V6.4Z"
        fill={active ? "currentColor" : "none"}
        fillOpacity={active ? 0.14 : 0}
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth={strokeWidth}
      />
      <path
        d="M20.75 6.4C20.75 5.35 19.9 4.5 18.85 4.5H14.1C12.94 4.5 12 5.44 12 6.6V19.2C12 18.4 12.8 17.75 13.75 17.75H18.85C19.9 17.75 20.75 16.9 20.75 15.85V6.4Z"
        fill={active ? "currentColor" : "none"}
        fillOpacity={active ? 0.14 : 0}
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth={strokeWidth}
      />
      <line
        stroke="currentColor"
        strokeLinecap="round"
        strokeOpacity={active ? 0.85 : 0.6}
        strokeWidth={strokeWidth * 0.85}
        x1="6"
        x2="9.3"
        y1="8.8"
        y2="8.8"
      />
      <line
        stroke="currentColor"
        strokeLinecap="round"
        strokeOpacity={active ? 0.72 : 0.5}
        strokeWidth={strokeWidth * 0.85}
        x1="6"
        x2="8.6"
        y1="12"
        y2="12"
      />
      <line
        stroke="currentColor"
        strokeLinecap="round"
        strokeOpacity={active ? 0.85 : 0.6}
        strokeWidth={strokeWidth * 0.85}
        x1="14.7"
        x2="18"
        y1="8.8"
        y2="8.8"
      />
      <line
        stroke="currentColor"
        strokeLinecap="round"
        strokeOpacity={active ? 0.72 : 0.5}
        strokeWidth={strokeWidth * 0.85}
        x1="15.4"
        x2="18"
        y1="12"
        y2="12"
      />
    </svg>
  );
}

export function FolderPortraitGlyph({ active = false, size = 22, ...props }: ModeGlyphProps) {
  const strokeWidth = active ? 1.7 : 1.45;
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 24 24" width={size} {...props}>
      <rect
        fill={active ? "currentColor" : "none"}
        fillOpacity={active ? 0.14 : 0}
        height="18.5"
        rx="2.6"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        width="13.5"
        x="5.25"
        y="2.75"
      />
      <line
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth={strokeWidth * 1.05}
        x1="8.2"
        x2="15.8"
        y1="6.4"
        y2="6.4"
      />
      <rect
        fill="currentColor"
        fillOpacity={active ? 0.24 : 0.14}
        height="6.4"
        rx="1.1"
        width="8"
        x="8"
        y="8.7"
      />
      <line
        stroke="currentColor"
        strokeLinecap="round"
        strokeOpacity={active ? 0.85 : 0.6}
        strokeWidth={strokeWidth * 0.85}
        x1="8.2"
        x2="12.6"
        y1="17.8"
        y2="17.8"
      />
    </svg>
  );
}

export function FolderLandscapeGlyph({ active = false, size = 22, ...props }: ModeGlyphProps) {
  const strokeWidth = active ? 1.7 : 1.45;
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 24 24" width={size} {...props}>
      <rect
        fill={active ? "currentColor" : "none"}
        fillOpacity={active ? 0.14 : 0}
        height="13.5"
        rx="2.6"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        width="18.5"
        x="2.75"
        y="5.25"
      />
      <line
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth={strokeWidth * 1.05}
        x1="5.8"
        x2="13.2"
        y1="8.6"
        y2="8.6"
      />
      <rect
        fill="currentColor"
        fillOpacity={active ? 0.24 : 0.14}
        height="4.4"
        rx="1.1"
        width="12.4"
        x="5.8"
        y="10.7"
      />
      <line
        stroke="currentColor"
        strokeLinecap="round"
        strokeOpacity={active ? 0.85 : 0.6}
        strokeWidth={strokeWidth * 0.85}
        x1="5.8"
        x2="10.4"
        y1="16.5"
        y2="16.5"
      />
    </svg>
  );
}

export function VideoLoopOnGlyph({ size = 16, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 20 20" width={size} {...props}>
      <path
        d="M14.2 4.3L16.7 6.6L14.2 8.9"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.65"
      />
      <path
        d="M4.2 9.4V8.8C4.2 7.58 5.18 6.6 6.4 6.6H16.3"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.65"
      />
      <path
        d="M5.8 15.7L3.3 13.4L5.8 11.1"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.65"
      />
      <path
        d="M15.8 10.6V11.2C15.8 12.42 14.82 13.4 13.6 13.4H3.7"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.65"
      />
    </svg>
  );
}

export function VideoLoopOffGlyph({ size = 16, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 20 20" width={size} {...props}>
      <path
        d="M14.2 4.3L16.7 6.6L14.2 8.9"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity="0.65"
        strokeWidth="1.55"
      />
      <path
        d="M10.4 6.6H16.3"
        stroke="currentColor"
        strokeLinecap="round"
        strokeOpacity="0.65"
        strokeWidth="1.55"
      />
      <path
        d="M4.2 9.4V8.8C4.2 8.28 4.38 7.8 4.68 7.42"
        stroke="currentColor"
        strokeLinecap="round"
        strokeOpacity="0.65"
        strokeWidth="1.55"
      />
      <path
        d="M5.8 15.7L3.3 13.4L5.8 11.1"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity="0.65"
        strokeWidth="1.55"
      />
      <path
        d="M9.6 13.4H3.7"
        stroke="currentColor"
        strokeLinecap="round"
        strokeOpacity="0.65"
        strokeWidth="1.55"
      />
      <path
        d="M15.8 10.6V11.2C15.8 11.72 15.62 12.2 15.32 12.58"
        stroke="currentColor"
        strokeLinecap="round"
        strokeOpacity="0.65"
        strokeWidth="1.55"
      />
      <line
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.75"
        x1="3.6"
        x2="16.4"
        y1="3.6"
        y2="16.4"
      />
    </svg>
  );
}

export function DirectionLtrGlyph({ active = false, size = 15, ...props }: ModeGlyphProps) {
  const strokeWidth = active ? 1.65 : 1.45;
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 20 20" width={size} {...props}>
      <rect
        fill="currentColor"
        fillOpacity={active ? 0.28 : 0.14}
        height="8.6"
        rx="1.5"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        width="6.4"
        x="2.2"
        y="2.4"
      />
      <line
        stroke="currentColor"
        strokeLinecap="round"
        strokeOpacity={active ? 0.85 : 0.6}
        strokeWidth={strokeWidth * 0.78}
        x1="4.1"
        x2="6.7"
        y1="5.6"
        y2="5.6"
      />
      <line
        stroke="currentColor"
        strokeLinecap="round"
        strokeOpacity={active ? 0.7 : 0.48}
        strokeWidth={strokeWidth * 0.78}
        x1="4.1"
        x2="6.1"
        y1="8"
        y2="8"
      />
      <rect
        fill="none"
        height="8.6"
        rx="1.5"
        stroke="currentColor"
        strokeOpacity={active ? 0.86 : 0.64}
        strokeWidth={strokeWidth}
        width="6.4"
        x="11.4"
        y="2.4"
      />
      <path
        d="M3 15.4H16.8M13.8 12.8L16.9 15.4L13.8 18"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={strokeWidth}
      />
    </svg>
  );
}

export function DirectionRtlGlyph({ active = false, size = 15, ...props }: ModeGlyphProps) {
  const strokeWidth = active ? 1.65 : 1.45;
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 20 20" width={size} {...props}>
      <rect
        fill="none"
        height="8.6"
        rx="1.5"
        stroke="currentColor"
        strokeOpacity={active ? 0.86 : 0.64}
        strokeWidth={strokeWidth}
        width="6.4"
        x="2.2"
        y="2.4"
      />
      <rect
        fill="currentColor"
        fillOpacity={active ? 0.28 : 0.14}
        height="8.6"
        rx="1.5"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        width="6.4"
        x="11.4"
        y="2.4"
      />
      <line
        stroke="currentColor"
        strokeLinecap="round"
        strokeOpacity={active ? 0.85 : 0.6}
        strokeWidth={strokeWidth * 0.78}
        x1="13.3"
        x2="15.9"
        y1="5.6"
        y2="5.6"
      />
      <line
        stroke="currentColor"
        strokeLinecap="round"
        strokeOpacity={active ? 0.7 : 0.48}
        strokeWidth={strokeWidth * 0.78}
        x1="13.9"
        x2="15.9"
        y1="8"
        y2="8"
      />
      <path
        d="M17 15.4H3.2M6.2 12.8L3.1 15.4L6.2 18"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={strokeWidth}
      />
    </svg>
  );
}

export function SortAscGlyph({ size = 14, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 16 16" width={size} {...props}>
      <path
        d="M2.2 4.2H5.8M2.2 8H7.4M2.2 11.8H9.2"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.45"
      />
      <path
        d="M12.3 12.6V3.5M10.1 5.7L12.3 3.4L14.5 5.7"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.45"
      />
    </svg>
  );
}

export function SortDescGlyph({ size = 14, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 16 16" width={size} {...props}>
      <path
        d="M2.2 4.2H9.2M2.2 8H7.4M2.2 11.8H5.8"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.45"
      />
      <path
        d="M12.3 3.4V12.5M10.1 10.3L12.3 12.6L14.5 10.3"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.45"
      />
    </svg>
  );
}

export function SortSubtreeAscGlyph({ size = 14, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 16 16" width={size} {...props}>
      <path
        d="M2.1 4H5.7M3.4 4.2V10.8C3.4 11.35 3.85 11.8 4.4 11.8H8.9M3.4 8H7.4"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.45"
      />
      <path
        d="M12.4 12.6V3.5M10.2 5.7L12.4 3.4L14.6 5.7"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.45"
      />
    </svg>
  );
}

export function SortSubtreeDescGlyph({ size = 14, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 16 16" width={size} {...props}>
      <path
        d="M2.1 4H8.9M3.4 4.2V10.8C3.4 11.35 3.85 11.8 4.4 11.8H6.1M3.4 8H7.6"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.45"
      />
      <path
        d="M12.4 3.4V12.5M10.2 10.3L12.4 12.6L14.6 10.3"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.45"
      />
    </svg>
  );
}

export function SortTimeDescGlyph({ size = 14, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 16 16" width={size} {...props}>
      <circle cx="5.8" cy="8" r="4.1" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M5.8 5.8V8.1L7.3 9.1"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.35"
      />
      <path
        d="M12.8 3.6V12.4M10.8 10.4L12.8 12.5L14.8 10.4"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.4"
      />
    </svg>
  );
}

export function SortTimeAscGlyph({ size = 14, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 16 16" width={size} {...props}>
      <circle cx="5.8" cy="8" r="4.1" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M5.8 5.8V8.1L7.3 9.1"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.35"
      />
      <path
        d="M12.8 12.4V3.6M10.8 5.6L12.8 3.5L14.8 5.6"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.4"
      />
    </svg>
  );
}

export function SortSizeDescGlyph({ size = 14, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 16 16" width={size} {...props}>
      <rect fill="currentColor" fillOpacity="0.22" height="9" rx="0.9" stroke="currentColor" strokeWidth="1.25" width="2.4" x="2" y="3.5" />
      <rect fill="currentColor" fillOpacity="0.14" height="6.2" rx="0.9" stroke="currentColor" strokeWidth="1.25" width="2.4" x="5.8" y="6.3" />
      <path
        d="M12.6 3.5V12.4M10.6 10.4L12.6 12.5L14.6 10.4"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.4"
      />
    </svg>
  );
}

export function SortSizeAscGlyph({ size = 14, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 16 16" width={size} {...props}>
      <rect fill="currentColor" fillOpacity="0.14" height="6.2" rx="0.9" stroke="currentColor" strokeWidth="1.25" width="2.4" x="2" y="6.3" />
      <rect fill="currentColor" fillOpacity="0.22" height="9" rx="0.9" stroke="currentColor" strokeWidth="1.25" width="2.4" x="5.8" y="3.5" />
      <path
        d="M12.6 12.5V3.6M10.6 5.6L12.6 3.5L14.6 5.6"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.4"
      />
    </svg>
  );
}

export function SortRatingDescGlyph({ size = 14, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 16 16" width={size} {...props}>
      <path
        d="M5.7 3.7L6.8 6.1L9.4 6.4L7.5 8.2L8 10.8L5.7 9.5L3.4 10.8L3.9 8.2L2 6.4L4.6 6.1L5.7 3.7Z"
        fill="currentColor"
        fillOpacity="0.16"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth="1.3"
      />
      <path
        d="M12.8 3.6V12.4M10.8 10.4L12.8 12.5L14.8 10.4"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.4"
      />
    </svg>
  );
}

export function SortRatingAscGlyph({ size = 14, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 16 16" width={size} {...props}>
      <path
        d="M5.7 3.7L6.8 6.1L9.4 6.4L7.5 8.2L8 10.8L5.7 9.5L3.4 10.8L3.9 8.2L2 6.4L4.6 6.1L5.7 3.7Z"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth="1.3"
      />
      <path
        d="M12.8 12.4V3.6M10.8 5.6L12.8 3.5L14.8 5.6"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.4"
      />
    </svg>
  );
}

export function FitWindowGlyph({ size = 15, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 16 16" width={size} {...props}>
      <path
        d="M2.25 5.4V3.35C2.25 2.74 2.74 2.25 3.35 2.25H5.4M10.6 2.25H12.65C13.26 2.25 13.75 2.74 13.75 3.35V5.4M13.75 10.6V12.65C13.75 13.26 13.26 13.75 12.65 13.75H10.6M5.4 13.75H3.35C2.74 13.75 2.25 13.26 2.25 12.65V10.6"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.4"
      />
      <rect
        fill="currentColor"
        fillOpacity="0.18"
        height="5.5"
        rx="1.15"
        stroke="currentColor"
        strokeWidth="1.25"
        width="5.5"
        x="5.25"
        y="5.25"
      />
    </svg>
  );
}

export function AnimationFramesGlyph({
  size = 15,
  ...props
}: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 16 16" width={size} {...props}>
      <path
        d="M2.6 4.4V11.6M5.1 3.3V12.7"
        stroke="currentColor"
        strokeLinecap="round"
        strokeOpacity="0.62"
        strokeWidth="1.3"
      />
      <rect
        fill="currentColor"
        fillOpacity="0.14"
        height="9.4"
        rx="1.8"
        stroke="currentColor"
        strokeWidth="1.35"
        width="6.5"
        x="7.35"
        y="3.3"
      />
      <path
        d="M9.8 6.45L12.1 8L9.8 9.55V6.45Z"
        fill="currentColor"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth="0.6"
      />
    </svg>
  );
}

export function StepFramePrevGlyph({
  size = 15,
  ...props
}: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 16 16" width={size} {...props}>
      <path
        d="M4.1 3.6V12.4"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.55"
      />
      <path
        d="M11.8 4.15L6.45 8L11.8 11.85V4.15Z"
        fill="currentColor"
        fillOpacity="0.88"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth="1.1"
      />
    </svg>
  );
}

export function StepFrameNextGlyph({
  size = 15,
  ...props
}: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 16 16" width={size} {...props}>
      <path
        d="M11.9 3.6V12.4"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.55"
      />
      <path
        d="M4.2 4.15L9.55 8L4.2 11.85V4.15Z"
        fill="currentColor"
        fillOpacity="0.88"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth="1.1"
      />
    </svg>
  );
}
