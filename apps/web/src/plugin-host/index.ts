/**
 * The narrow, explicit surface that Host-engine plugins compiled into the web
 * bundle (`bundled-plugins/<id>/src/web`) may import. A plugin feature must look
 * and behave like the rest of Mangoo, so it reuses the Host's design system,
 * window chrome, Core client and preview decode worker through this module
 * instead of reaching into arbitrary Host internals or duplicating them.
 *
 * Sandboxed process plugins never see this module: their UI runs in the
 * isolated iframe bridge described by the plugin-owned UI contract.
 */
export { CoreApiError, createCoreClient } from "../core/client";
export { getDesktopBridge, getWindowControls, subscribeBeforeLibraryChange } from "../core/desktop";
export type { MangooDesktopBridge } from "../core/desktop";
export { broadcastPreference, subscribePreference } from "../core/preferenceSync";
export {
  LiquidGlassButton,
  LiquidGlassLayer,
  LiquidGlassSurface,
  applyInterfaceStyleVariables,
  readInterfaceStyle
} from "../design/liquid-glass";
export { useSecondaryWindowInterfaceStyle } from "../app-shell/useSecondaryWindowInterfaceStyle";
export { useOverlayScrollbars } from "../app-shell/useOverlayScrollbars";
export { QuietButton, SettingRow, SettingsSection, SettingsSegmented, SettingsSwitch, useSettingsNavigation } from "../design/SettingsControls";
export { DisclosureButton, DisclosureSummary } from "../design/SectionDisclosure";
export { ParameterSlider } from "../design/ParameterSlider";
export { ColorPicker } from "../design/ColorPicker";
export { IdentityAppearanceEditor } from "../features/library/LibraryAppearanceEditor";
export { IdentityArtwork } from "../features/library/identityArtwork";
export { identityThemeColor } from "../features/library/identityCatalog";
export { MaterialThemeGlyph } from "../features/library/MaterialThemeGlyph";
export { materialIconBounds, materialIconColor, resolveMaterialIcon } from "../features/library/materialTheme";
export * as icons from "../design/icons";
export type { AppIcon } from "../design/icons";
export {
  AnimationFramesGlyph,
  DirectionLtrGlyph,
  DirectionRtlGlyph,
  FitWindowGlyph,
  ReadingDoubleGlyph,
  ReadingMangaGlyph,
  ReadingSingleGlyph,
  SortAscGlyph,
  SortDescGlyph,
  StepFrameNextGlyph,
  StepFramePrevGlyph,
  VideoLoopOffGlyph,
  VideoLoopOnGlyph
} from "../design/layoutModeGlyphs";
export {
  AnchoredOverlay,
  ModalSurface,
  OverlayDialogActions,
  OverlayDialogBody,
  OverlayDialogHeader,
  OverlayField,
  OverlayInlineStatus,
  OverlayMenuItem,
  OverlayMenuList,
  OverlayMenuSearchField,
  OverlayProvider,
  OverlaySurface,
  useOptionalOverlayPassiveBlur,
  useOverlayStack,
  pointOverlayAnchor
} from "../design/overlays";
export type { OverlayAnchor } from "../design/overlays";
export { WindowChrome } from "../features/window-chrome/WindowChrome";
export { MediaLoadingRing } from "../features/loading/MediaLoadingRing";
export { MediaDrag } from "../features/media-grid/mediaDrag";
export { mediaPreviewKind, requestThumbnailBlob, requestThumbnailState } from "../core/mediaResources";
export { createVideoPlaybackLease } from "../core/videoPlaybackSession";
export { VideoPlaybackControls } from "../features/preview/VideoPlaybackControls";
export { EMPTY_VIDEO_PLAYBACK_SNAPSHOT } from "../features/preview/videoPlayback";
export {
  createDecodeDispatcher,
  decodeBlobOnMainThread,
  type DecodeTransport
} from "../features/preview/previewBitmapSource";
export { DampedMotionAxis, normalizeWheelDelta } from "../core/dampedMotion";
export {
  CHANNEL_MATRICES,
  DEFAULT_PREVIEW_CHANNEL,
  DEFAULT_PREVIEW_RENDER_FILTER,
  PREVIEW_CHANNEL_COMPONENTS,
  PREVIEW_RENDER_FILTERS,
  channelFilterId,
  imageRenderingForFilter,
  isGpuResampledFilter,
  isPreviewChannel,
  previewChannelMask,
  resolveGpuResampledBackingSize,
  soloPreviewChannelComponent,
  togglePreviewChannelComponent,
  type PreviewChannel,
  type PreviewChannelComponent,
  type PreviewChannelMask,
  type PreviewRenderFilter
} from "../features/preview/previewRenderSettings";
export {
  resampleBitmapToCanvas,
  type GpuResampleFilter
} from "../features/preview/previewImageResampler";
export {
  DEFAULT_DOUBLE_PAGE_COVER_SOLO,
  DEFAULT_DOUBLE_PAGE_DIRECTION,
  DEFAULT_PREVIEW_READING_MODE,
  DOUBLE_PAGE_DIRECTIONS,
  MAX_MANGA_DOM_SCROLL_HEIGHT,
  PREVIEW_READING_MODES,
  WIDE_SPREAD_ASPECT_THRESHOLD,
  computeDoublePageSpreadLayout,
  isDoublePageDirection,
  isPreviewReadingMode,
  type DoublePageDirection,
  type DoublePageLayoutInputPage,
  type DoublePageSpreadLayout,
  type PreviewReadingMode
} from "../features/preview/previewReadingMode";
export {
  commitScrubberPreviewFrame,
  createInitialScrubberPreviewStageState,
  stepScrubberVisualFraction,
  type ScrubberPreviewFrameBase,
  type ScrubberPreviewStageState
} from "../features/preview/previewScrubber";

/**
 * The Library preview's off-main-thread decoder (`createImageBitmap` in a
 * Worker, bitmap transferred back). Returns null where Workers are unavailable;
 * callers fall back to `decodeBlobOnMainThread`.
 */
export function createPreviewDecodeWorker(): Worker | null {
  if (typeof Worker === "undefined") return null;
  try {
    return new Worker(new URL("../features/preview/previewDecodeWorker.ts", import.meta.url), {
      type: "module"
    });
  } catch {
    return null;
  }
}
