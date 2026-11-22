import type { CSSProperties } from "react";
import { materialIconHref, resolveMaterialIcon, type MaterialItemKind } from "./materialTheme";

interface ArtworkProps {
  color?: string | null;
  size?: number;
  motion?: "static";
  variant?: "library" | "symbol";
  className?: string;
}

export function MaterialIconArtwork({ iconId, color, size = 16, motion, className, variant }: ArtworkProps & { iconId: string }) {
  const style: CSSProperties & { "--material-icon-color"?: string } = { "--material-icon-color": color || undefined };
  return <svg width={size} height={size} viewBox="0 0 1 1" aria-hidden="true" focusable="false"
    data-material-icon={iconId} data-button-motion={motion} data-identity-variant={variant}
    data-identity-icon={variant ? `material-${iconId}` : undefined} className={className} style={style}>
    <use href={materialIconHref(iconId)} width="1" height="1" />
  </svg>;
}

export function MaterialThemeGlyph({ name, kind, open, languageId, ...artwork }: ArtworkProps & {
  name: string; kind: MaterialItemKind; open?: boolean; languageId?: string;
}) {
  return <MaterialIconArtwork iconId={resolveMaterialIcon(name, kind, open, languageId)} {...artwork} />;
}
