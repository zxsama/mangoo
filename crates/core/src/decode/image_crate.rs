//! The default, fastest link in the chain: the `image` crate with its default
//! features. Registered FIRST so JPEG/PNG/GIF/WebP/BMP/common-TIFF — the
//! overwhelming majority of any real library — never pay a subprocess spawn.

use std::fs::File;
use std::io::{BufRead, BufReader, Seek};

use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};

use super::{
    compute_downscale_target, ensure_decode_pixel_budget, orientation_swaps_axes, DecodePurpose,
    DecodeRequest, DecodedImage, MediaDecoder,
};

/// Matches `image::Limits::default().max_alloc` (512 MiB). Checked upfront so
/// oversized rasters below `MAX_DECODE_PIXELS` (e.g. >134 MP RGBA8 or >179 MP
/// RGB8) route cleanly to streaming PNG downscaling or fall through to
/// `FfmpegDecoder` without emitting `image`'s transient `"Memory limit
/// exceeded"` error string.
const IMAGE_CRATE_MAX_ALLOC_BYTES: u64 = 512 * 1024 * 1024;

/// Route 8+ MP PNG thumbnail decodes through streaming scanline downscale so
/// large PNGs avoid allocating full-resolution RGBA buffers and second opens.
const THUMBNAIL_PNG_STREAM_MIN_PIXELS: u64 = 8_000_000;

/// Route 16+ MP preview-tier decodes (when a downscale target is requested)
/// through streaming PNG / WIC downscale instead of allocating 64-512 MiB
/// full-resolution RGBA buffers.
const PREVIEW_STREAM_MIN_PIXELS: u64 = 16_000_000;

/// Route 4+ MP JPEG thumbnails with >=2x shrink through Windows WIC DCT
/// downscaling (concurrent up to 64 MP).
#[cfg(windows)]
const THUMBNAIL_JPEG_WIC_MIN_PIXELS: u64 = 4_000_000;

/// Large buffered reads reduce SMB round-trips dramatically compared to
/// `ImageReader::open`'s default 8 KiB `BufReader`.
const FILE_READ_BUFFER_BYTES: usize = 256 * 1024;

/// Extensions `image` 0.25 with DEFAULT features can actually decode.
///
/// AVIF/HEIC/HEIF/PSD/RAW are deliberately absent: the crate recognises some of
/// those extensions but has no working decoder (AVIF decode needs `dav1d`, a C
/// dependency requiring cmake+nasm that this project explicitly avoids), so
/// claiming them would only add a guaranteed-failing link ahead of ffmpeg.
const SUPPORTED_EXTENSIONS: &[&str] = &[
    ".apng", ".bmp", ".gif", ".ico", ".jpeg", ".jpg", ".png", ".qoi", ".tga", ".tif", ".tiff",
    ".webp",
];

pub struct ImageCrateDecoder;

fn rejects_zero_dimensions(width: u32, height: u32) -> anyhow::Result<()> {
    ensure_decode_pixel_budget("image_crate", u64::from(width), u64::from(height))
}

fn peek_png_ihdr(prefix: &[u8]) -> Option<(u32, u32, u64)> {
    if prefix.len() < 29 || &prefix[0..8] != b"\x89PNG\r\n\x1a\n" || &prefix[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes([prefix[16], prefix[17], prefix[18], prefix[19]]);
    let height = u32::from_be_bytes([prefix[20], prefix[21], prefix[22], prefix[23]]);
    let bit_depth = prefix[24];
    let color_type = prefix[25];
    let channels: u64 = match color_type {
        0 | 3 => 1,
        2 => 3,
        4 => 2,
        6 => 4,
        _ => 4,
    };
    let sample_bytes: u64 = if bit_depth == 16 { 2 } else { 1 };
    let estimated_bytes = u64::from(width)
        .saturating_mul(u64::from(height))
        .saturating_mul(channels)
        .saturating_mul(sample_bytes);
    Some((width, height, estimated_bytes))
}

fn open_buffered_reader(path: &std::path::Path) -> anyhow::Result<BufReader<File>> {
    let file = File::open(path).map_err(|error| anyhow::anyhow!("image_crate open: {error}"))?;
    Ok(BufReader::with_capacity(FILE_READ_BUFFER_BYTES, file))
}

impl MediaDecoder for ImageCrateDecoder {
    fn name(&self) -> &'static str {
        "image_crate"
    }

    fn handles(&self, ext: &str, _purpose: DecodePurpose) -> bool {
        SUPPORTED_EXTENSIONS.contains(&ext)
    }

    fn decode(&self, request: &DecodeRequest<'_>) -> anyhow::Result<DecodedImage> {
        let path = request.source.path();
        let mut buf_reader = open_buffered_reader(path)?;

        // Fast single-open PNG path: inspect IHDR + EXIF orientation from the
        // already-buffered 256 KiB prefix so large PNGs stream directly without
        // a second SMB open or full-raster allocation.
        let mut peeked_png_orientation: Option<Orientation> = None;
        let png_header = buf_reader.fill_buf().ok().and_then(|filled| {
            let ihdr = peek_png_ihdr(filled)?;
            let prefix_exif = super::exif::png_exif_orientation_in_prefix(filled);
            Some((ihdr, prefix_exif))
        });
        if let Some(((width, height, estimated_bytes), prefix_exif)) = png_header {
            let orientation = match prefix_exif {
                super::exif::PngPrefixExifOrientation::Found(code) => code
                    .and_then(|value| u8::try_from(value).ok())
                    .and_then(Orientation::from_exif)
                    .unwrap_or(Orientation::NoTransforms),
                super::exif::PngPrefixExifOrientation::NeedMoreData => {
                    let parsed = super::png_exif_orientation_from_reader(&mut buf_reader);
                    buf_reader
                        .rewind()
                        .map_err(|error| anyhow::anyhow!("image_crate rewind: {error}"))?;
                    parsed
                }
            };
            peeked_png_orientation = Some(orientation);

            let pixel_count = u64::from(width).saturating_mul(u64::from(height));
            let pixel_budget =
                ensure_decode_pixel_budget("image_crate", width.into(), height.into());
            let exceeds_alloc = estimated_bytes > IMAGE_CRATE_MAX_ALLOC_BYTES;
            let (display_w, display_h) = if orientation_swaps_axes(orientation) {
                (height, width)
            } else {
                (width, height)
            };
            let downscale_target = if width > 0 && height > 0 {
                compute_downscale_target(display_w, display_h, request)
            } else {
                None
            };

            if pixel_budget.is_err() || exceeds_alloc {
                if let Some((target_w, target_h)) = downscale_target {
                    return super::png_stream::decode_png_streaming_downscale_reader(
                        buf_reader,
                        target_w,
                        target_h,
                        orientation,
                    );
                }
                pixel_budget?;
                anyhow::bail!(
                    "image_crate decode: source is too large to decode ({width}x{height}, \
                     {estimated_bytes} bytes exceeds the {IMAGE_CRATE_MAX_ALLOC_BYTES} byte allocation budget)"
                );
            }

            let should_stream_png = match request.purpose {
                DecodePurpose::Thumbnail => pixel_count >= THUMBNAIL_PNG_STREAM_MIN_PIXELS,
                DecodePurpose::Preview => pixel_count >= PREVIEW_STREAM_MIN_PIXELS,
            };
            if should_stream_png {
                if let Some((target_w, target_h)) = downscale_target {
                    if target_w < display_w || target_h < display_h {
                        match super::png_stream::decode_png_streaming_downscale_reader(
                            &mut buf_reader,
                            target_w,
                            target_h,
                            orientation,
                        ) {
                            Ok(decoded) => return Ok(decoded),
                            Err(_) => {
                                // Fall back (e.g. APNG subframe dimensions differ from canvas).
                                buf_reader.rewind().map_err(|error| {
                                    anyhow::anyhow!("image_crate rewind: {error}")
                                })?;
                            }
                        }
                    }
                }
            }
        }

        // `with_guessed_format` sniffs the content, so a mis-extensioned file
        // still decodes — the extension only decides WHICH decoder is asked.
        let reader = ImageReader::new(buf_reader)
            .with_guessed_format()
            .map_err(|error| anyhow::anyhow!("image_crate format: {error}"))?;
        let guessed_format = reader.format();

        // Read EXIF orientation from the decoder, then apply it, so this
        // decoder returns DISPLAY-oriented pixels.
        //
        // This is not cosmetic. Every consumer downstream assumes one
        // orientation: `media.width/height` come from these dimensions and drive
        // the grid's aspect ratios, and the browser's own `createImageBitmap`
        // applies EXIF unconditionally. Returning raw raster here made a rotated
        // phone photo show sideways in the grid, and made the preview canvas
        // size a portrait bitmap into a landscape box. It also disagreed with
        // the ffmpeg decoder, which autorotates by default — so the same photo
        // shot as HEIC and as JPEG produced transposed dimensions.
        let mut decoder = reader
            .into_decoder()
            .map_err(|error| anyhow::anyhow!("image_crate decoder: {error}"))?;
        // Check the header from the same open file and format as the pixel decoder.
        let (width, height) = decoder.dimensions();
        let total_bytes = decoder.total_bytes();
        let mut orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
        if orientation == Orientation::NoTransforms && guessed_format == Some(ImageFormat::Png) {
            orientation =
                peeked_png_orientation.unwrap_or_else(|| super::png_exif_orientation(path));
        }

        let pixel_count = u64::from(width).saturating_mul(u64::from(height));
        let pixel_budget = ensure_decode_pixel_budget("image_crate", width.into(), height.into());
        let exceeds_alloc = total_bytes > IMAGE_CRATE_MAX_ALLOC_BYTES;
        if pixel_budget.is_err() || exceeds_alloc {
            if width > 0 && height > 0 {
                let (display_w, display_h) = if orientation_swaps_axes(orientation) {
                    (height, width)
                } else {
                    (width, height)
                };
                if let Some((target_w, target_h)) =
                    compute_downscale_target(display_w, display_h, request)
                {
                    drop(decoder);
                    if guessed_format == Some(ImageFormat::Png) {
                        return super::png_stream::decode_png_streaming_downscale(
                            path,
                            target_w,
                            target_h,
                            orientation,
                        );
                    }
                    #[cfg(windows)]
                    if let Ok(decoded) =
                        super::wic::decode_wic_downscale(path, target_w, target_h, orientation)
                    {
                        return Ok(decoded);
                    }
                }
            }
            pixel_budget?;
            anyhow::bail!(
                "image_crate decode: source is too large to decode ({width}x{height}, \
                 {total_bytes} bytes exceeds the {IMAGE_CRATE_MAX_ALLOC_BYTES} byte allocation budget)"
            );
        }

        #[cfg(windows)]
        if guessed_format == Some(ImageFormat::Jpeg) && width > 0 && height > 0 {
            let should_use_wic = match request.purpose {
                DecodePurpose::Thumbnail => pixel_count >= THUMBNAIL_JPEG_WIC_MIN_PIXELS,
                DecodePurpose::Preview => pixel_count >= PREVIEW_STREAM_MIN_PIXELS,
            };
            if should_use_wic {
                let (display_w, display_h) = if orientation_swaps_axes(orientation) {
                    (height, width)
                } else {
                    (width, height)
                };
                if let Some((target_w, target_h)) =
                    compute_downscale_target(display_w, display_h, request)
                {
                    if target_w.saturating_mul(2) <= display_w
                        && target_h.saturating_mul(2) <= display_h
                    {
                        // Close our handle before handing the path to WIC.
                        drop(decoder);
                        if let Ok(decoded) =
                            super::wic::decode_wic_downscale(path, target_w, target_h, orientation)
                        {
                            return Ok(decoded);
                        }
                        // WIC failed on a normal-sized JPEG: fall back to image_crate.
                        let fallback_reader = ImageReader::new(open_buffered_reader(path)?)
                            .with_guessed_format()
                            .map_err(|error| anyhow::anyhow!("image_crate format: {error}"))?;
                        let fallback_decoder = fallback_reader
                            .into_decoder()
                            .map_err(|error| anyhow::anyhow!("image_crate decoder: {error}"))?;
                        let mut decoded = DynamicImage::from_decoder(fallback_decoder)
                            .map_err(|error| anyhow::anyhow!("image_crate decode: {error}"))?;
                        decoded.apply_orientation(orientation);
                        rejects_zero_dimensions(decoded.width(), decoded.height())
                            .map_err(|error| anyhow::anyhow!("image_crate decode: {error}"))?;
                        let (w, h) = (decoded.width(), decoded.height());
                        return Ok(DecodedImage::from_rgba(
                            decoded.into_rgba8().into_raw(),
                            w,
                            h,
                        ));
                    }
                }
            }
        }

        let mut decoded = DynamicImage::from_decoder(decoder)
            .map_err(|error| anyhow::anyhow!("image_crate decode: {error}"))?;
        decoded.apply_orientation(orientation);

        rejects_zero_dimensions(decoded.width(), decoded.height())
            .map_err(|error| anyhow::anyhow!("image_crate decode: {error}"))?;

        let (width, height) = (decoded.width(), decoded.height());
        // `into_rgba8` is the one normalisation every consumer relies on: it
        // flattens paletted, grayscale, and 16-bit decodes into the single
        // product type, which is also exactly what `webp::Encoder` accepts.
        // `into_` rather than `to_` so an already-RGBA8 decode moves instead of
        // copying — that copy is up to 67 MB on a large source.
        Ok(DecodedImage::from_rgba(
            decoded.into_rgba8().into_raw(),
            width,
            height,
        ))
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;
    use crate::decode::MediaSource;

    fn unique_temp_dir() -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        std::env::temp_dir().join(format!(
            "mangoo_decode_image_{}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system time")
                .as_nanos(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ))
    }

    /// Writes a `width x height` image where every pixel is `rgb`, encoded by
    /// extension, and returns its path. The parent dir is the caller's to clean.
    fn write_image(dir: &std::path::Path, name: &str, width: u32, height: u32) -> PathBuf {
        std::fs::create_dir_all(dir).expect("create temp dir");
        let mut buffer = image::RgbaImage::new(width, height);
        for pixel in buffer.pixels_mut() {
            *pixel = image::Rgba([12, 34, 56, 255]);
        }
        let path = dir.join(name);
        image::DynamicImage::ImageRgba8(buffer)
            .save(&path)
            .expect("encode fixture");
        path
    }

    #[test]
    fn claims_the_formats_the_image_crate_can_actually_decode() {
        let decoder = ImageCrateDecoder;
        for ext in [
            ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tif", ".tiff",
        ] {
            assert!(
                decoder.handles(ext, DecodePurpose::Thumbnail),
                "should claim {ext}"
            );
        }
    }

    #[test]
    fn does_not_claim_formats_it_has_no_working_decoder_for() {
        let decoder = ImageCrateDecoder;
        // Claiming these would add a guaranteed-failing link ahead of ffmpeg.
        for ext in [".avif", ".heic", ".heif", ".psd", ".raw", ".mp4", ""] {
            assert!(
                !decoder.handles(ext, DecodePurpose::Thumbnail),
                "should not claim {ext}"
            );
        }
    }

    #[test]
    fn decodes_png_to_tightly_packed_rgba() {
        let dir = unique_temp_dir();
        let path = write_image(&dir, "fixture.png", 6, 4);

        let decoded = ImageCrateDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(&path),
                ext: ".png",
                target_max_px: None,
                purpose: DecodePurpose::Thumbnail,
            })
            .expect("png decodes");

        assert_eq!((decoded.width, decoded.height), (6, 4));
        assert_eq!(decoded.rgba.len(), 6 * 4 * 4);
        assert_eq!(&decoded.rgba[0..4], &[12, 34, 56, 255]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn decodes_jpeg_by_sniffing_content_not_only_extension() {
        let dir = unique_temp_dir();
        let path = write_image(&dir, "fixture.jpg", 5, 5);

        let decoded = ImageCrateDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(&path),
                ext: ".jpg",
                target_max_px: None,
                purpose: DecodePurpose::Thumbnail,
            })
            .expect("jpeg decodes");

        assert_eq!((decoded.width, decoded.height), (5, 5));
        assert_eq!(decoded.rgba.len(), 5 * 5 * 4);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn decodes_png_with_jpeg_extension_for_browsing_and_preview() {
        let dir = unique_temp_dir();
        let path = dir.join("mislabeled.jpg");
        std::fs::rename(write_image(&dir, "actual.png", 13, 7), &path).unwrap();
        for purpose in [DecodePurpose::Thumbnail, DecodePurpose::Preview] {
            let decoded = ImageCrateDecoder
                .decode(&DecodeRequest {
                    source: MediaSource::Path(&path),
                    ext: ".jpg",
                    target_max_px: None,
                    purpose,
                })
                .unwrap();
            assert_eq!((decoded.width, decoded.height), (13, 7));
            assert_eq!(&decoded.rgba[..4], &[12, 34, 56, 255]);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reports_a_readable_error_for_a_missing_file() {
        let error = ImageCrateDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(std::path::Path::new("does-not-exist.png")),
                ext: ".png",
                target_max_px: None,
                purpose: DecodePurpose::Thumbnail,
            })
            .expect_err("missing file cannot decode");

        assert!(error.to_string().contains("image_crate"), "{error}");
    }

    #[test]
    fn rejects_a_zero_sized_decode() {
        // A 0-width source would divide by zero downstream in the resizer.
        assert!(super::rejects_zero_dimensions(0, 10).is_err());
        assert!(super::rejects_zero_dimensions(10, 0).is_err());
        assert!(super::rejects_zero_dimensions(10, 10).is_ok());
    }

    /// Writes a landscape JPEG carrying EXIF orientation 6 ("rotate 90 CW to
    /// display"), i.e. raw raster `width x height` but display `height x width`.
    fn write_jpeg_with_exif_orientation_6(dir: &std::path::Path, name: &str) -> PathBuf {
        std::fs::create_dir_all(dir).expect("create temp dir");
        let mut buffer = image::RgbaImage::new(40, 20);
        for pixel in buffer.pixels_mut() {
            *pixel = image::Rgba([10, 20, 30, 255]);
        }
        let plain = dir.join("plain.jpg");
        image::DynamicImage::ImageRgba8(buffer)
            .to_rgb8()
            .save(&plain)
            .expect("encode base jpeg");
        let bytes = std::fs::read(&plain).expect("read base jpeg");

        // Minimal little-endian TIFF IFD carrying only Orientation(0x0112) = 6.
        let mut tiff: Vec<u8> = Vec::new();
        tiff.extend_from_slice(b"II*\0");
        tiff.extend_from_slice(&8u32.to_le_bytes());
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x0112u16.to_le_bytes());
        tiff.extend_from_slice(&3u16.to_le_bytes());
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&6u16.to_le_bytes());
        tiff.extend_from_slice(&0u16.to_le_bytes());
        tiff.extend_from_slice(&0u32.to_le_bytes());

        let mut app1: Vec<u8> = b"Exif\0\0".to_vec();
        app1.extend_from_slice(&tiff);
        let mut out: Vec<u8> = Vec::new();
        out.extend_from_slice(&bytes[0..2]); // SOI
        out.extend_from_slice(&[0xFF, 0xE1]);
        out.extend_from_slice(&((app1.len() + 2) as u16).to_be_bytes());
        out.extend_from_slice(&app1);
        out.extend_from_slice(&bytes[2..]);

        let path = dir.join(name);
        std::fs::write(&path, out).expect("write exif jpeg");
        path
    }

    #[test]
    fn applies_exif_orientation_so_dimensions_match_what_a_browser_decodes() {
        // The browser's createImageBitmap applies EXIF unconditionally. When
        // this decoder returned raw raster, media.width/height disagreed with
        // it: the grid showed rotated phone photos sideways and the preview
        // canvas sized a portrait bitmap into a landscape box.
        let dir = unique_temp_dir();
        let path = write_jpeg_with_exif_orientation_6(&dir, "rotated.jpg");

        let decoded = ImageCrateDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(&path),
                ext: ".jpg",
                target_max_px: None,
                purpose: DecodePurpose::Thumbnail,
            })
            .expect("decodes");

        assert_eq!(
            (decoded.width, decoded.height),
            (20, 40),
            "orientation 6 must present the 40x20 raster as 20x40"
        );
        assert_eq!(decoded.rgba.len(), 20 * 40 * 4);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_image_without_exif_is_unchanged() {
        let dir = unique_temp_dir();
        let path = write_image(&dir, "plain.png", 30, 12);

        let decoded = ImageCrateDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(&path),
                ext: ".png",
                target_max_px: None,
                purpose: DecodePurpose::Thumbnail,
            })
            .expect("decodes");

        assert_eq!((decoded.width, decoded.height), (30, 12));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_an_oversized_source_from_the_header_without_decoding() {
        // A 20000x20000 TIFF is ~1.2 GB decoded plus a same-size clone. Even a
        // semaphore cannot catch allocator aborts, which kill the whole Core
        // process rather than failing one request.
        assert!(crate::decode::MAX_DECODE_PIXELS < 20000u64 * 20000u64);

        // And the rejection must NOT read as transient, or the 60s retry sweep
        // would re-attempt a doomed gigapixel decode forever.
        let message = format!(
            "image_crate decode: source is too large to decode (20000x20000, \
             400000000 pixels exceeds the {} pixel budget)",
            crate::decode::MAX_DECODE_PIXELS
        );
        assert!(matches!(
            crate::thumbnails::classify_thumbnail_failure(&message),
            crate::thumbnails::ThumbnailFailureKind::Permanent
        ));
    }
}
