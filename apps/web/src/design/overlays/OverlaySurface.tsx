import { forwardRef, type HTMLAttributes } from "react";
import { LiquidGlassSurface } from "../liquid-glass";
import type { OverlaySurfaceRole } from "./overlayTypes";

export interface OverlaySurfaceProps extends HTMLAttributes<HTMLDivElement> {
  surfaceRole: OverlaySurfaceRole;
  interactive?: boolean;
}

export const OverlaySurface = forwardRef<HTMLDivElement, OverlaySurfaceProps>(
  function OverlaySurface(
    {
      className,
      interactive = false,
      surfaceRole,
      ...props
    },
    ref
  ) {
    const pointerBorderOnly = surfaceRole === "popover" || surfaceRole === "nested";
    return (
      <LiquidGlassSurface
        {...props}
        ref={ref}
        as="div"
        className={`overlay-surface overlay-surface-${surfaceRole}${className ? ` ${className}` : ""}`}
        data-overlay-surface-role={surfaceRole}
        data-pointer-border-only={pointerBorderOnly ? "true" : undefined}
        interactive={interactive}
        tone="elevated"
      />
    );
  }
);
