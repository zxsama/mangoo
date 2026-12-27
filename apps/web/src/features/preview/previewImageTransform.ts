import type { MediaRecord } from "@mangoo/core-client";

export type ImageRotationQuarter = 0 | 90 | 180 | 270;

export interface PreviewImageTransform {
  rotation: ImageRotationQuarter;
  flipHorizontal: boolean;
  flipVertical: boolean;
  /** Unwrapped cumulative angle (deg) for monotonic CSS rotation animation. */
  visualRotationDeg: number;
}

export const IDENTITY_PREVIEW_IMAGE_TRANSFORM: PreviewImageTransform = {
  rotation: 0,
  flipHorizontal: false,
  flipVertical: false,
  visualRotationDeg: 0
};

const SAVABLE_IMAGE_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".bmp",
  ".gif",
  ".tif",
  ".tiff"
]);

export function flipPreviewImageHorizontal(
  transform: PreviewImageTransform
): PreviewImageTransform {
  return {
    ...transform,
    flipHorizontal: !transform.flipHorizontal
  };
}

export function flipPreviewImageVertical(
  transform: PreviewImageTransform
): PreviewImageTransform {
  return {
    ...transform,
    flipVertical: !transform.flipVertical
  };
}

export function rotatePreviewImageRight(
  transform: PreviewImageTransform
): PreviewImageTransform {
  const reflected = transform.flipHorizontal !== transform.flipVertical;
  return {
    ...transform,
    rotation: ((transform.rotation + (reflected ? 270 : 90)) % 360) as ImageRotationQuarter,
    visualRotationDeg: transform.visualRotationDeg + (reflected ? -90 : 90)
  };
}

export function rotatePreviewImageLeft(
  transform: PreviewImageTransform
): PreviewImageTransform {
  const reflected = transform.flipHorizontal !== transform.flipVertical;
  return {
    ...transform,
    rotation: ((transform.rotation + (reflected ? 90 : 270)) % 360) as ImageRotationQuarter,
    visualRotationDeg: transform.visualRotationDeg + (reflected ? 90 : -90)
  };
}

export function isPreviewImageTransformIdentity(transform: PreviewImageTransform): boolean {
  return (
    (transform.rotation === 0 && !transform.flipHorizontal && !transform.flipVertical) ||
    (transform.rotation === 180 && transform.flipHorizontal && transform.flipVertical)
  );
}

export function isQuarterTurnRotated(rotation: ImageRotationQuarter): boolean {
  return rotation === 90 || rotation === 270;
}

export function effectiveTransformedSize(
  width: number,
  height: number,
  rotation: ImageRotationQuarter
): { width: number; height: number } {
  return isQuarterTurnRotated(rotation)
    ? { width: height, height: width }
    : { width, height };
}

export function canSaveTransformedImageFile(
  media: Pick<MediaRecord, "kind" | "name"> | null
): { savable: boolean; reason?: string } {
  if (!media) {
    return { savable: false, reason: "当前没有可保存的图片" };
  }
  if (media.kind !== "image") {
    return { savable: false, reason: "当前文件不是图片，不支持保存旋转/翻转结果" };
  }
  const dotIndex = media.name.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === media.name.length - 1) {
    return { savable: false, reason: "当前格式不支持直接保存旋转/翻转结果" };
  }
  const ext = media.name.slice(dotIndex).toLowerCase();
  if (!SAVABLE_IMAGE_EXTENSIONS.has(ext)) {
    return { savable: false, reason: "当前格式不支持直接保存旋转/翻转结果" };
  }
  return { savable: true };
}
