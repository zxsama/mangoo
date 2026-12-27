use super::ensure_decode_pixel_budget;
use crate::library_path::{local_file_identity, MarkerDirectoryGuard};
use image::codecs::bmp::BmpEncoder;
use image::codecs::gif::{GifDecoder, GifEncoder};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::codecs::tiff::TiffEncoder;
use image::metadata::Orientation;
use image::{
    AnimationDecoder, DynamicImage, Frame, ImageDecoder, ImageFormat, ImageReader, Limits,
};
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::io::{self, Cursor, Read, Write};
use std::path::Path;

const MAX_SOURCE_FILE_BYTES: u64 = 256 * 1024 * 1024;
const MAX_WEBP_DIMENSION: u32 = 16_383;
const JPEG_SAVE_QUALITY: u8 = 93;
const WEBP_LOSSY_QUALITY: f32 = 92.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct TransformSpec {
    pub(crate) rotation: u16,
    pub(crate) flip_horizontal: bool,
    pub(crate) flip_vertical: bool,
}

impl TransformSpec {
    pub(crate) fn validate(&self) -> Result<(), ImageTransformError> {
        if matches!(self.rotation, 0 | 90 | 180 | 270) {
            Ok(())
        } else {
            Err(ImageTransformError::InvalidTransform)
        }
    }

    pub(crate) fn is_identity(&self) -> bool {
        (self.rotation == 0 && !self.flip_horizontal && !self.flip_vertical)
            || (self.rotation == 180 && self.flip_horizontal && self.flip_vertical)
    }
}

#[derive(Debug)]
pub(crate) enum ImageTransformError {
    InvalidTransform,
    UnsupportedFormat,
    AnimatedUnsupported,
    TooLarge,
    Conflict,
    Locked,
    NotFound,
    DecodeFailed(String),
    Io(io::Error),
}

pub(crate) struct SavedImageFile {
    pub(crate) width: i64,
    pub(crate) height: i64,
    pub(crate) size: i64,
    pub(crate) mtime: i64,
    pub(crate) ctime: Option<i64>,
    pub(crate) file_key: String,
    pub(crate) fingerprint: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TargetFormat {
    Jpeg,
    Png,
    WebP,
    Bmp,
    Gif,
    Tiff,
}

impl TargetFormat {
    fn from_extension(ext: &str) -> Option<Self> {
        match ext.trim_start_matches('.').to_ascii_lowercase().as_str() {
            "jpg" | "jpeg" => Some(Self::Jpeg),
            "png" => Some(Self::Png),
            "webp" => Some(Self::WebP),
            "bmp" => Some(Self::Bmp),
            "gif" => Some(Self::Gif),
            "tif" | "tiff" => Some(Self::Tiff),
            _ => None,
        }
    }

    fn image_format(self) -> ImageFormat {
        match self {
            Self::Jpeg => ImageFormat::Jpeg,
            Self::Png => ImageFormat::Png,
            Self::WebP => ImageFormat::WebP,
            Self::Bmp => ImageFormat::Bmp,
            Self::Gif => ImageFormat::Gif,
            Self::Tiff => ImageFormat::Tiff,
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct WebpInspection {
    animated: bool,
    lossless: bool,
}

fn is_apng(bytes: &[u8]) -> bool {
    const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
    if bytes.len() < 8 || &bytes[..8] != PNG_SIGNATURE {
        return false;
    }
    let mut offset = 8usize;
    while offset.checked_add(12).is_some_and(|end| end <= bytes.len()) {
        let len = u32::from_be_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ]) as usize;
        let chunk_type = &bytes[offset + 4..offset + 8];
        if chunk_type == b"acTL" {
            return true;
        }
        if chunk_type == b"IDAT" || chunk_type == b"IEND" {
            return false;
        }
        let Some(next) = offset.checked_add(12).and_then(|v| v.checked_add(len)) else {
            return false;
        };
        if next > bytes.len() {
            return false;
        }
        offset = next;
    }
    false
}

fn inspect_webp(bytes: &[u8]) -> WebpInspection {
    if bytes.len() < 12 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return WebpInspection::default();
    }
    let mut animated = false;
    let mut has_vp8l = false;
    let mut has_vp8 = false;
    let mut offset = 12usize;
    while offset.checked_add(8).is_some_and(|end| end <= bytes.len()) {
        let fourcc = &bytes[offset..offset + 4];
        let chunk_size = u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]) as usize;
        let payload_start = offset + 8;
        let Some(payload_end) = payload_start.checked_add(chunk_size) else {
            break;
        };
        if payload_end > bytes.len() {
            break;
        }
        match fourcc {
            b"VP8X" => {
                if chunk_size >= 1 && (bytes[payload_start] & 0x02) != 0 {
                    animated = true;
                }
            }
            b"ANIM" | b"ANMF" => {
                animated = true;
            }
            b"VP8L" => {
                has_vp8l = true;
            }
            b"VP8 " => {
                has_vp8 = true;
            }
            _ => {}
        }
        let padded = chunk_size.saturating_add(chunk_size & 1);
        let Some(next) = payload_start.checked_add(padded) else {
            break;
        };
        offset = next;
    }
    WebpInspection {
        animated,
        lossless: has_vp8l && !has_vp8,
    }
}

fn is_tiff_multipage(bytes: &[u8]) -> bool {
    if bytes.len() < 8 {
        return false;
    }
    let little_endian = match &bytes[..2] {
        b"II" => true,
        b"MM" => false,
        _ => return false,
    };
    let read_u16 = |pos: usize| -> Option<u16> {
        let slice = bytes.get(pos..pos + 2)?;
        let arr: [u8; 2] = slice.try_into().ok()?;
        Some(if little_endian {
            u16::from_le_bytes(arr)
        } else {
            u16::from_be_bytes(arr)
        })
    };
    let read_u32 = |pos: usize| -> Option<u32> {
        let slice = bytes.get(pos..pos + 4)?;
        let arr: [u8; 4] = slice.try_into().ok()?;
        Some(if little_endian {
            u32::from_le_bytes(arr)
        } else {
            u32::from_be_bytes(arr)
        })
    };
    let read_u64 = |pos: usize| -> Option<u64> {
        let slice = bytes.get(pos..pos + 8)?;
        let arr: [u8; 8] = slice.try_into().ok()?;
        Some(if little_endian {
            u64::from_le_bytes(arr)
        } else {
            u64::from_be_bytes(arr)
        })
    };

    let Some(version) = read_u16(2) else {
        return false;
    };
    if version == 42 {
        let Some(first_ifd) = read_u32(4).map(|value| value as usize) else {
            return false;
        };
        if first_ifd == 0 {
            return false;
        }
        let Some(entry_count) = read_u16(first_ifd).map(|value| value as usize) else {
            return false;
        };
        let Some(next_pos) = first_ifd.checked_add(2).and_then(|v| {
            entry_count
                .checked_mul(12)
                .and_then(|bytes| v.checked_add(bytes))
        }) else {
            return false;
        };
        read_u32(next_pos).is_some_and(|next| next != 0)
    } else if version == 43 {
        if read_u16(4) != Some(8) || read_u16(6) != Some(0) {
            return false;
        }
        let Some(first_ifd) = read_u64(8).and_then(|value| usize::try_from(value).ok()) else {
            return false;
        };
        if first_ifd == 0 {
            return false;
        }
        let Some(entry_count) = read_u64(first_ifd).and_then(|value| usize::try_from(value).ok())
        else {
            return false;
        };
        let Some(next_pos) = first_ifd.checked_add(8).and_then(|v| {
            entry_count
                .checked_mul(20)
                .and_then(|bytes| v.checked_add(bytes))
        }) else {
            return false;
        };
        read_u64(next_pos).is_some_and(|next| next != 0)
    } else {
        false
    }
}

fn check_gif_static(bytes: &[u8]) -> Result<(), ImageTransformError> {
    let decoder = GifDecoder::new(Cursor::new(bytes))
        .map_err(|error| ImageTransformError::DecodeFailed(error.to_string()))?;
    let (width, height) = decoder.dimensions();
    ensure_decode_pixel_budget("image_transform", u64::from(width), u64::from(height))
        .map_err(|_| ImageTransformError::TooLarge)?;
    let mut frames = decoder.into_frames();
    let first = frames.next();
    match first {
        Some(Ok(_)) => {}
        Some(Err(error)) => return Err(ImageTransformError::DecodeFailed(error.to_string())),
        None => {
            return Err(ImageTransformError::DecodeFailed(
                "GIF contains no frames".to_string(),
            ))
        }
    }
    if frames.next().is_some() {
        return Err(ImageTransformError::AnimatedUnsupported);
    }
    Ok(())
}

fn map_image_error(error: image::ImageError) -> ImageTransformError {
    match error {
        image::ImageError::Limits(_) => ImageTransformError::TooLarge,
        image::ImageError::Unsupported(_) => ImageTransformError::UnsupportedFormat,
        other => ImageTransformError::DecodeFailed(other.to_string()),
    }
}

fn is_locked_io_error(error: &io::Error) -> bool {
    if error.kind() == io::ErrorKind::PermissionDenied {
        return true;
    }
    #[cfg(windows)]
    {
        matches!(error.raw_os_error(), Some(5 | 32 | 33))
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn apply_transform(
    mut img: DynamicImage,
    spec: TransformSpec,
) -> Result<DynamicImage, ImageTransformError> {
    img = match spec.rotation {
        0 => img,
        90 => img.rotate90(),
        180 => img.rotate180(),
        270 => img.rotate270(),
        _ => return Err(ImageTransformError::InvalidTransform),
    };
    if spec.flip_horizontal {
        img = img.fliph();
    }
    if spec.flip_vertical {
        img = img.flipv();
    }
    Ok(img)
}

fn encode_image(
    img: &DynamicImage,
    target: TargetFormat,
    webp_lossless: bool,
) -> Result<Vec<u8>, ImageTransformError> {
    let mut out = Vec::new();
    match target {
        TargetFormat::Jpeg => {
            let rgb = img.to_rgb8();
            let encoder = JpegEncoder::new_with_quality(&mut out, JPEG_SAVE_QUALITY);
            rgb.write_with_encoder(encoder).map_err(map_image_error)?;
        }
        TargetFormat::Png => {
            let encoder = PngEncoder::new(&mut out);
            img.write_with_encoder(encoder).map_err(map_image_error)?;
        }
        TargetFormat::WebP => {
            let (width, height) = (img.width(), img.height());
            if width > MAX_WEBP_DIMENSION || height > MAX_WEBP_DIMENSION {
                return Err(ImageTransformError::TooLarge);
            }
            let encoded = if img.color().has_alpha() {
                let rgba = img.to_rgba8();
                let encoder = webp::Encoder::from_rgba(rgba.as_raw(), rgba.width(), rgba.height());
                if webp_lossless {
                    encoder.encode_lossless()
                } else {
                    encoder.encode(WEBP_LOSSY_QUALITY)
                }
            } else {
                let rgb = img.to_rgb8();
                let encoder = webp::Encoder::from_rgb(rgb.as_raw(), rgb.width(), rgb.height());
                if webp_lossless {
                    encoder.encode_lossless()
                } else {
                    encoder.encode(WEBP_LOSSY_QUALITY)
                }
            };
            if encoded.is_empty() {
                return Err(ImageTransformError::DecodeFailed(
                    "WebP encoder produced empty output".to_string(),
                ));
            }
            out.extend_from_slice(&encoded);
        }
        TargetFormat::Bmp => {
            let encoder = BmpEncoder::new(&mut out);
            if img.color().has_alpha() {
                img.to_rgba8()
                    .write_with_encoder(encoder)
                    .map_err(map_image_error)?;
            } else {
                img.to_rgb8()
                    .write_with_encoder(encoder)
                    .map_err(map_image_error)?;
            }
        }
        TargetFormat::Gif => {
            let rgba = img.to_rgba8();
            {
                let mut encoder = GifEncoder::new(&mut out);
                encoder
                    .encode_frame(Frame::new(rgba))
                    .map_err(map_image_error)?;
            }
        }
        TargetFormat::Tiff => {
            let mut cursor = Cursor::new(&mut out);
            let encoder = TiffEncoder::new(&mut cursor);
            if img.color().has_alpha() {
                img.to_rgba8()
                    .write_with_encoder(encoder)
                    .map_err(map_image_error)?;
            } else {
                img.to_rgb8()
                    .write_with_encoder(encoder)
                    .map_err(map_image_error)?;
            }
        }
    }
    Ok(out)
}

pub(crate) fn supports_extension(ext: &str) -> bool {
    TargetFormat::from_extension(ext).is_some()
}

pub(crate) fn transform_and_save_atomic(
    path: &Path,
    ext: &str,
    spec: TransformSpec,
) -> Result<SavedImageFile, ImageTransformError> {
    spec.validate()?;
    let target = TargetFormat::from_extension(ext).ok_or(ImageTransformError::UnsupportedFormat)?;
    let parent = path.parent().ok_or(ImageTransformError::NotFound)?;
    let leaf = path.file_name().ok_or(ImageTransformError::NotFound)?;

    let (source_file, _source_dir) =
        crate::sync::file_policy::open_source(path).map_err(|_| ImageTransformError::NotFound)?;
    let source_meta = source_file.metadata().map_err(ImageTransformError::Io)?;
    if source_meta.len() > MAX_SOURCE_FILE_BYTES {
        return Err(ImageTransformError::TooLarge);
    }
    let existing_len = source_meta.len();
    let existing_mtime = source_meta.modified().ok();
    let existing_identity = local_file_identity(path).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            ImageTransformError::NotFound
        } else {
            ImageTransformError::Io(error)
        }
    })?;

    let mut existing_bytes = Vec::with_capacity(usize::try_from(existing_len).unwrap_or(0));
    source_file
        .take(MAX_SOURCE_FILE_BYTES + 1)
        .read_to_end(&mut existing_bytes)
        .map_err(ImageTransformError::Io)?;
    drop(_source_dir);
    if existing_bytes.len() as u64 > MAX_SOURCE_FILE_BYTES {
        return Err(ImageTransformError::TooLarge);
    }

    let sniffed =
        image::guess_format(&existing_bytes).map_err(|_| ImageTransformError::UnsupportedFormat)?;
    if sniffed != target.image_format() {
        return Err(ImageTransformError::UnsupportedFormat);
    }

    let mut webp_lossless = false;
    match target {
        TargetFormat::Png => {
            if is_apng(&existing_bytes) {
                return Err(ImageTransformError::AnimatedUnsupported);
            }
        }
        TargetFormat::WebP => {
            let inspection = inspect_webp(&existing_bytes);
            if inspection.animated {
                return Err(ImageTransformError::AnimatedUnsupported);
            }
            webp_lossless = inspection.lossless;
        }
        TargetFormat::Gif => {
            check_gif_static(&existing_bytes)?;
        }
        TargetFormat::Tiff => {
            if is_tiff_multipage(&existing_bytes) {
                return Err(ImageTransformError::AnimatedUnsupported);
            }
        }
        TargetFormat::Jpeg | TargetFormat::Bmp => {}
    }

    let mut reader = ImageReader::with_format(Cursor::new(&existing_bytes), target.image_format());
    let mut limits = Limits::default();
    limits.max_image_width = Some(32_768);
    limits.max_image_height = Some(32_768);
    limits.max_alloc = Some(2 * 1024 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(map_image_error)?;
    let (src_width, src_height) = decoder.dimensions();
    ensure_decode_pixel_budget(
        "image_transform",
        u64::from(src_width),
        u64::from(src_height),
    )
    .map_err(|_| ImageTransformError::TooLarge)?;
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let mut img = DynamicImage::from_decoder(decoder).map_err(map_image_error)?;
    img.apply_orientation(orientation);
    let transformed = apply_transform(img, spec)?;
    let out_width = i64::from(transformed.width());
    let out_height = i64::from(transformed.height());
    if out_width <= 0 || out_height <= 0 {
        return Err(ImageTransformError::DecodeFailed(
            "transformed image has zero dimensions".to_string(),
        ));
    }

    let encoded = encode_image(&transformed, target, webp_lossless)?;
    let fingerprint = Sha256::digest(&encoded).to_vec();

    let directory = MarkerDirectoryGuard::open(parent).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            ImageTransformError::NotFound
        } else if is_locked_io_error(&error) {
            ImageTransformError::Locked
        } else {
            ImageTransformError::Io(error)
        }
    })?;

    let temporary = format!(".mangoo-imgtransform-{}.tmp", uuid::Uuid::now_v7());
    let temp_leaf = OsStr::new(&temporary);
    let mut temp_file = directory.open_temporary(temp_leaf, true).map_err(|error| {
        if is_locked_io_error(&error) {
            ImageTransformError::Locked
        } else {
            ImageTransformError::Io(error)
        }
    })?;
    let temp_identity = directory
        .file_identity(&temp_file)
        .map_err(ImageTransformError::Io)?;

    let write_result = temp_file
        .write_all(&encoded)
        .and_then(|_| temp_file.sync_all());
    if let Err(error) = write_result {
        drop(temp_file);
        let _ = directory.delete_file_child_expected(temp_leaf, &temp_identity);
        return Err(if is_locked_io_error(&error) {
            ImageTransformError::Locked
        } else {
            ImageTransformError::Io(error)
        });
    }

    let current_identity = local_file_identity(path).ok();
    let current_meta = std::fs::symlink_metadata(path).ok();
    let unchanged = current_identity.as_deref() == Some(existing_identity.as_str())
        && current_meta.as_ref().is_some_and(|meta| {
            meta.len() == existing_len && meta.modified().ok() == existing_mtime
        });
    if !unchanged {
        drop(temp_file);
        let _ = directory.delete_file_child_expected(temp_leaf, &temp_identity);
        return Err(ImageTransformError::Conflict);
    }

    let replaced = directory.replace_child(&temp_file, temp_leaf, leaf);
    drop(temp_file);
    if let Err(error) = replaced {
        let _ = directory.delete_file_child_expected(temp_leaf, &temp_identity);
        return Err(if is_locked_io_error(&error) {
            ImageTransformError::Locked
        } else if error.kind() == io::ErrorKind::NotFound {
            ImageTransformError::NotFound
        } else {
            ImageTransformError::Io(error)
        });
    }

    let metadata = std::fs::symlink_metadata(path).map_err(ImageTransformError::Io)?;
    let new_identity = local_file_identity(path).map_err(ImageTransformError::Io)?;
    let seconds = |time: io::Result<std::time::SystemTime>| {
        time.ok()?
            .duration_since(std::time::UNIX_EPOCH)
            .ok()
            .map(|duration| duration.as_secs() as i64)
    };

    Ok(SavedImageFile {
        width: out_width,
        height: out_height,
        size: i64::try_from(metadata.len()).map_err(|_| ImageTransformError::TooLarge)?,
        mtime: seconds(metadata.modified()).unwrap_or(0),
        ctime: seconds(metadata.created()),
        file_key: new_identity,
        fingerprint,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgba, RgbaImage};
    use std::path::PathBuf;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mangoo-img-transform-{label}-{}",
            uuid::Uuid::now_v7()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn distinct_3x2_image() -> RgbaImage {
        let mut img = RgbaImage::new(3, 2);
        img.put_pixel(0, 0, Rgba([255, 0, 0, 255]));
        img.put_pixel(1, 0, Rgba([0, 255, 0, 255]));
        img.put_pixel(2, 0, Rgba([0, 0, 255, 255]));
        img.put_pixel(0, 1, Rgba([255, 255, 0, 255]));
        img.put_pixel(1, 1, Rgba([255, 0, 255, 255]));
        img.put_pixel(2, 1, Rgba([0, 255, 255, 255]));
        img
    }

    #[test]
    fn png_rotate_and_flip_matches_canonical_d4_order() {
        let dir = temp_dir("png-d4");
        let path = dir.join("sample.png");
        let src = distinct_3x2_image();
        DynamicImage::ImageRgba8(src.clone()).save(&path).unwrap();

        let saved = transform_and_save_atomic(
            &path,
            "png",
            TransformSpec {
                rotation: 90,
                flip_horizontal: true,
                flip_vertical: false,
            },
        )
        .unwrap();
        assert_eq!((saved.width, saved.height), (2, 3));

        let expected = DynamicImage::ImageRgba8(src).rotate90().fliph().to_rgba8();
        let actual = image::open(&path).unwrap().to_rgba8();
        assert_eq!(actual.dimensions(), (2, 3));
        assert_eq!(actual.as_raw(), expected.as_raw());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn rejects_apng_animated_gif_animated_webp_and_multipage_tiff() {
        let dir = temp_dir("animated-reject");

        // APNG: inject an acTL chunk right before IDAT on a valid PNG.
        let png_path = dir.join("anim.png");
        DynamicImage::ImageRgba8(distinct_3x2_image())
            .save(&png_path)
            .unwrap();
        let png_bytes = std::fs::read(&png_path).unwrap();
        let idat_pos = png_bytes
            .windows(4)
            .position(|window| window == b"IDAT")
            .unwrap()
            - 4;
        let mut apng = Vec::new();
        apng.extend_from_slice(&png_bytes[..idat_pos]);
        apng.extend_from_slice(&8u32.to_be_bytes());
        apng.extend_from_slice(b"acTL");
        apng.extend_from_slice(&2u32.to_be_bytes());
        apng.extend_from_slice(&0u32.to_be_bytes());
        apng.extend_from_slice(&0u32.to_be_bytes());
        apng.extend_from_slice(&png_bytes[idat_pos..]);
        std::fs::write(&png_path, &apng).unwrap();
        assert!(matches!(
            transform_and_save_atomic(
                &png_path,
                "png",
                TransformSpec {
                    rotation: 90,
                    flip_horizontal: false,
                    flip_vertical: false,
                },
            ),
            Err(ImageTransformError::AnimatedUnsupported)
        ));

        // Animated 2-frame GIF vs static 1-frame GIF.
        let anim_gif_path = dir.join("anim.gif");
        {
            let mut out = Vec::new();
            {
                let mut encoder = GifEncoder::new(&mut out);
                encoder
                    .encode_frame(Frame::new(distinct_3x2_image()))
                    .unwrap();
                encoder
                    .encode_frame(Frame::new(distinct_3x2_image()))
                    .unwrap();
            }
            std::fs::write(&anim_gif_path, out).unwrap();
        }
        assert!(matches!(
            transform_and_save_atomic(
                &anim_gif_path,
                "gif",
                TransformSpec {
                    rotation: 90,
                    flip_horizontal: false,
                    flip_vertical: false,
                },
            ),
            Err(ImageTransformError::AnimatedUnsupported)
        ));

        let static_gif_path = dir.join("static.gif");
        {
            let mut out = Vec::new();
            {
                let mut encoder = GifEncoder::new(&mut out);
                encoder
                    .encode_frame(Frame::new(distinct_3x2_image()))
                    .unwrap();
            }
            std::fs::write(&static_gif_path, out).unwrap();
        }
        let saved_gif = transform_and_save_atomic(
            &static_gif_path,
            "gif",
            TransformSpec {
                rotation: 90,
                flip_horizontal: false,
                flip_vertical: false,
            },
        )
        .unwrap();
        assert_eq!((saved_gif.width, saved_gif.height), (2, 3));

        // Animated WebP header detection.
        let mut anim_webp = Vec::new();
        anim_webp.extend_from_slice(b"RIFF");
        anim_webp.extend_from_slice(&22u32.to_le_bytes());
        anim_webp.extend_from_slice(b"WEBP");
        anim_webp.extend_from_slice(b"VP8X");
        anim_webp.extend_from_slice(&10u32.to_le_bytes());
        anim_webp.extend_from_slice(&[0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        let anim_webp_path = dir.join("anim.webp");
        std::fs::write(&anim_webp_path, &anim_webp).unwrap();
        assert!(matches!(
            transform_and_save_atomic(
                &anim_webp_path,
                "webp",
                TransformSpec {
                    rotation: 90,
                    flip_horizontal: false,
                    flip_vertical: false,
                },
            ),
            Err(ImageTransformError::AnimatedUnsupported)
        ));

        // Multi-page Classic TIFF header detection.
        let mut multipage_tiff = Vec::new();
        multipage_tiff.extend_from_slice(b"II");
        multipage_tiff.extend_from_slice(&42u16.to_le_bytes());
        multipage_tiff.extend_from_slice(&8u32.to_le_bytes());
        multipage_tiff.extend_from_slice(&0u16.to_le_bytes());
        multipage_tiff.extend_from_slice(&16u32.to_le_bytes());
        multipage_tiff.extend_from_slice(&[0u8; 8]);
        assert!(is_tiff_multipage(&multipage_tiff));
        let multipage_tiff_path = dir.join("multi.tiff");
        std::fs::write(&multipage_tiff_path, &multipage_tiff).unwrap();
        assert!(matches!(
            transform_and_save_atomic(
                &multipage_tiff_path,
                "tiff",
                TransformSpec {
                    rotation: 90,
                    flip_horizontal: false,
                    flip_vertical: false,
                },
            ),
            Err(ImageTransformError::AnimatedUnsupported)
        ));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn jpeg_with_exif_orientation_bakes_orientation_and_clears_exif() {
        let dir = temp_dir("jpeg-exif");
        let path = dir.join("oriented.jpg");
        let mut raw_jpeg = Vec::new();
        {
            let rgb = DynamicImage::ImageRgba8(distinct_3x2_image()).to_rgb8();
            rgb.write_with_encoder(JpegEncoder::new_with_quality(&mut raw_jpeg, 100))
                .unwrap();
        }
        // Inject an APP1 EXIF segment specifying Orientation = 6 (Rotate 90 CW) right after SOI.
        let mut tiff_exif = Vec::new();
        tiff_exif.extend_from_slice(b"Exif\0\0");
        tiff_exif.extend_from_slice(b"II");
        tiff_exif.extend_from_slice(&42u16.to_le_bytes());
        tiff_exif.extend_from_slice(&8u32.to_le_bytes());
        tiff_exif.extend_from_slice(&1u16.to_le_bytes());
        tiff_exif.extend_from_slice(&0x0112u16.to_le_bytes());
        tiff_exif.extend_from_slice(&3u16.to_le_bytes());
        tiff_exif.extend_from_slice(&1u32.to_le_bytes());
        tiff_exif.extend_from_slice(&6u16.to_le_bytes());
        tiff_exif.extend_from_slice(&0u16.to_le_bytes());
        tiff_exif.extend_from_slice(&0u32.to_le_bytes());
        let mut jpeg_with_exif = Vec::new();
        jpeg_with_exif.extend_from_slice(&raw_jpeg[..2]);
        jpeg_with_exif.extend_from_slice(&[0xFF, 0xE1]);
        jpeg_with_exif.extend_from_slice(&((tiff_exif.len() + 2) as u16).to_be_bytes());
        jpeg_with_exif.extend_from_slice(&tiff_exif);
        jpeg_with_exif.extend_from_slice(&raw_jpeg[2..]);
        std::fs::write(&path, &jpeg_with_exif).unwrap();

        // Source 3x2 + EXIF Rotate90 -> display 2x3; rotating 90 CW more -> 3x2.
        let saved = transform_and_save_atomic(
            &path,
            "jpg",
            TransformSpec {
                rotation: 90,
                flip_horizontal: false,
                flip_vertical: false,
            },
        )
        .unwrap();
        assert_eq!((saved.width, saved.height), (3, 2));

        let mut reader = ImageReader::open(&path)
            .unwrap()
            .with_guessed_format()
            .unwrap()
            .into_decoder()
            .unwrap();
        assert_eq!(reader.dimensions(), (3, 2));
        assert_eq!(
            reader.orientation().unwrap_or(Orientation::NoTransforms),
            Orientation::NoTransforms
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn webp_preserves_lossless_vp8l_encoding() {
        let dir = temp_dir("webp-lossless");
        let path = dir.join("lossless.webp");
        let src = distinct_3x2_image();
        let encoded =
            webp::Encoder::from_rgba(src.as_raw(), src.width(), src.height()).encode_lossless();
        std::fs::write(&path, &*encoded).unwrap();
        assert!(inspect_webp(&encoded).lossless);

        let saved = transform_and_save_atomic(
            &path,
            "webp",
            TransformSpec {
                rotation: 270,
                flip_horizontal: false,
                flip_vertical: true,
            },
        )
        .unwrap();
        assert_eq!((saved.width, saved.height), (2, 3));
        let disk_bytes = std::fs::read(&path).unwrap();
        assert!(inspect_webp(&disk_bytes).lossless);
        let expected = DynamicImage::ImageRgba8(src).rotate270().flipv().to_rgba8();
        let actual = image::open(&path).unwrap().to_rgba8();
        assert_eq!(actual.as_raw(), expected.as_raw());
        let _ = std::fs::remove_dir_all(dir);
    }
}
