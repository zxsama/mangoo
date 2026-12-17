/** Window IDs belong to one open workspace. Only target references are durable. */
export interface WindowChoice {
  id: string;
  instanceKey?: string;
  title: string;
  app: string;
  icon?: string;
  /** Client area of the original window, in device-independent pixels. */
  contentSize?: Pick<DesktopRect, "width" | "height">;
  /** Native title outside the client, and the native control cluster, in DIPs. */
  caption?: { inset: number; width: number; height: number; right?: number; top?: number;
    fixedSize?: { width: number; height: number } | null };
  target?: LaunchTarget;
  targetPending?: boolean;
}
export type PreviewUpdate = { dataUrl: string; expiresAt: number; frameId?: number } | { retain: true; busy?: boolean } | null;

export type TargetKind = "application" | "shortcut" | "folder";
export interface LaunchTarget {
  id: string;
  label: string;
  kind: TargetKind;
  detail?: string;
}

export interface DesktopRect {
  x: number;
  y: number;
  width: number;
  height: number;
  radius?: number;
}
export interface PanSurface {
  dx: number;
  dy: number;
  scale?: number;
  areas?: DesktopRect[];
  blockers: DesktopRect[];
  viewport?: DesktopRect;
  marquee?: DesktopRect;
  markerOnly?: boolean;
}
export interface WindowSurface {
  id: string;
  rect: DesktopRect;
  clip: DesktopRect;
  occlusions?: DesktopRect[];
  selected?: boolean;
  /** The last cutout is this slot's unobstructed selection check. */
  selectionMark?: boolean;
  overviewControls?: boolean;
  waypoint?: string;
  controls?: DesktopRect;
  moving?: boolean;
  oversized?: boolean;
  radius?: number;
  /** Composite the original client into this slot without moving or resizing it. */
  mirror?: boolean;
  dimmed?: boolean;
  minimap?: boolean;
  caption?: boolean;
  zoomPreview?: boolean;
  /** Layout size before the camera transform. Omitted while moving a card. */
  contentSize?: { width: number; height: number };
  maximized?: boolean;
}
export interface CaptionInput {
  id: string;
  phase: "start" | "move" | "end" | "cancel" | "toggle" | "collapse" | "select" | "menu" | "enter";
  x: number; y: number;
  shift: boolean; ctrl: boolean; alt: boolean;
}
export interface DesktopEvent {
  kind: "returned" | "released" | "revoked" | "focused" | "dropped" | "collected" | "minimized" | "maximized" | "restored" | "locate" | "caption";
  ownerId?: string;
  foreground?: boolean;
  closed?: boolean;
  positionUnconfirmed?: boolean;
  caption?: CaptionInput;
  id?: string;
  choice?: WindowChoice;
}
export type CanvasWheel = { x: number; y: number; deltaY: number; held?: boolean } |
  { modifier: boolean } | { end: true; x?: number; y?: number } | { pan: "start" | "move" | "end" | "cancel"; x: number; y: number };

/** Provided only to the active renderer page by the authenticated desktop shell. */
export interface InfiniteDesktopBridge {
  admitMedia?(files: File[]): Promise<(import("./media.ts").LocalMedia | null)[]>;
  mediaSource?(id: string): Promise<string>;
  readLayout(): Promise<unknown>;
  saveLayout(data: unknown): Promise<void>;
  pickWindows(layoutKeys?: string[]): Promise<WindowChoice[]>;
  reconnectWindows?(keys: string[]): Promise<WindowChoice[]>;
  watchDrops?(enabled: boolean): Promise<void>;
  autoCollect?(enabled: boolean): Promise<void>;
  onZoomWheel?(listener: (wheel: CanvasWheel) => void): () => void;
  setFullscreen?(value: boolean): Promise<boolean>;
  receiveWindow(): Promise<WindowChoice | null>;
  syncWindows?(items: WindowSurface[], thumbnails?: WindowSurface[], pan?: PanSurface): Promise<{
    unavailable: string[]; mirrored?: string[]; pending?: string[]; placeholders?: string[]; miniatures?: string[];
    projectedMarks?: string[]; projectedLabels?: string[]; projectedStrips?: string[]; outlines?: string[];
    softwareCompositing?: boolean; panning?: boolean; tracking?: boolean; marquee?: boolean;
  }>;
  focusWindow?(id: string): Promise<string>;
  enterWindow(id: string, rect: DesktopRect): Promise<string>;
  enterPair?(items: { id: string; rect: DesktopRect }[]): Promise<string>;
  returnToCanvas(): Promise<void>;
  releaseWindow(id: string): Promise<void>;
  closeWindow?(id: string): Promise<void>;
  windowTarget?(id: string): Promise<LaunchTarget | null>;
  collectedTargets?(ids: string[]): Promise<{ id: string; target: LaunchTarget }[]>;
  duplicateWindow?(id: string): Promise<WindowChoice | null>;
  pickTarget(kind: TargetKind): Promise<LaunchTarget | null>;
  targetIcon?(id: string): Promise<string | null>;
  launchTarget(id: string, groupWindow?: boolean): Promise<WindowChoice | null | void>;
  previewWindow?(id: string, size: Pick<DesktopRect, "width" | "height"> & { displayed?: number }): Promise<PreviewUpdate>;
  onChange?(listener: (event: DesktopEvent) => void): () => void;
}
