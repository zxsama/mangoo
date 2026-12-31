//! Windows Imaging Component (WIC) downscaling decoder for oversized non-PNG
//! raster images (JPEG, BMP, TIFF, GIF, ICO, WebP).
//!
//! Scaling directly on `IWICBitmapFrameDecode` via `IWICBitmapScaler` activates
//! Windows' native JPEG `IWICBitmapSourceTransform` 1/8 DCT fast path, decoding
//! multi-hundred-megapixel JPEGs (e.g. `34233x8000` or `21984x12912`, which
//! exceed both `MAX_DECODE_PIXELS` and FFmpeg's hardcoded `INT_MAX / 8` limit)
//! in a fraction of a second with only a few megabytes of RAM.

use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::sync::Mutex;

use image::metadata::Orientation;
use image::{DynamicImage, RgbaImage};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{GENERIC_READ, RPC_E_CHANGED_MODE, S_FALSE, S_OK};
use windows::Win32::Graphics::Imaging::{
    CLSID_WICImagingFactory, GUID_WICPixelFormat32bppRGBA, IWICImagingFactory,
    WICBitmapDitherTypeNone, WICBitmapInterpolationModeFant, WICBitmapPaletteTypeCustom,
    WICDecodeMetadataCacheOnDemand,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};

use super::{orientation_swaps_axes, DecodedImage};

/// Defensive ceiling matching `png_stream::MAX_STREAM_PNG_PIXELS` (4 GP).
const MAX_WIC_PIXELS: u64 = 4_000_000_000;

/// Only serialize truly huge WIC decodes (>64 MP) so normal 4-64 MP JPEGs
/// utilize concurrent thumbnail workers in parallel.
const WIC_SERIALIZE_MIN_PIXELS: u64 = 64_000_000;

/// Serialises oversized WIC decodes so concurrent thumbnail workers cannot
/// spike memory when multiple huge images are processed together.
static OVERSIZED_WIC_GATE: Mutex<()> = Mutex::new(());

struct ComGuard {
    should_uninit: bool,
}

impl ComGuard {
    fn new() -> anyhow::Result<Self> {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr == S_OK || hr == S_FALSE {
            Ok(Self {
                should_uninit: true,
            })
        } else if hr == RPC_E_CHANGED_MODE {
            // Thread already initialized COM in STA mode; WIC factory is
            // ThreadingModel=Both and works cleanly without re-initializing.
            Ok(Self {
                should_uninit: false,
            })
        } else {
            Err(anyhow::anyhow!("wic CoInitializeEx failed: {hr:?}"))
        }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            unsafe {
                CoUninitialize();
            }
        }
    }
}

/// Runs all WIC COM operations in a dedicated scope so every COM interface is
/// strictly dropped before `ComGuard::drop` calls `CoUninitialize`.
fn decode_wic_com(
    path: &Path,
    display_target_width: u32,
    display_target_height: u32,
    swaps: bool,
) -> anyhow::Result<(Vec<u8>, u32, u32, u32, u32)> {
    let wide_path: Vec<u16> = OsStr::new(path)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let factory: IWICImagingFactory =
        unsafe { CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER) }
            .map_err(|error| anyhow::anyhow!("wic factory: {error}"))?;
    let decoder = unsafe {
        factory.CreateDecoderFromFilename(
            PCWSTR(wide_path.as_ptr()),
            None,
            GENERIC_READ,
            WICDecodeMetadataCacheOnDemand,
        )
    }
    .map_err(|error| anyhow::anyhow!("wic open: {error}"))?;
    let frame =
        unsafe { decoder.GetFrame(0) }.map_err(|error| anyhow::anyhow!("wic frame: {error}"))?;

    let (mut src_w, mut src_h) = (0u32, 0u32);
    unsafe { frame.GetSize(&mut src_w, &mut src_h) }
        .map_err(|error| anyhow::anyhow!("wic size: {error}"))?;

    if src_w == 0 || src_h == 0 {
        anyhow::bail!("wic: zero-sized source image");
    }
    let pixels = u64::from(src_w)
        .checked_mul(u64::from(src_h))
        .ok_or_else(|| anyhow::anyhow!("wic: source dimensions overflow ({src_w}x{src_h})"))?;
    if pixels > MAX_WIC_PIXELS {
        anyhow::bail!(
            "wic: source is too large to decode ({src_w}x{src_h}, {pixels} pixels exceeds {MAX_WIC_PIXELS})"
        );
    }

    let _oversized_gate = (pixels > WIC_SERIALIZE_MIN_PIXELS).then(|| {
        OVERSIZED_WIC_GATE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    });

    let (raw_target_w, raw_target_h) = if swaps {
        (
            display_target_height.clamp(1, src_w),
            display_target_width.clamp(1, src_h),
        )
    } else {
        (
            display_target_width.clamp(1, src_w),
            display_target_height.clamp(1, src_h),
        )
    };

    // Scale BEFORE format conversion so WIC queries `IWICBitmapSourceTransform`
    // directly on the frame decoder (1/8 DCT fast path for JPEG).
    let scaler = unsafe { factory.CreateBitmapScaler() }
        .map_err(|error| anyhow::anyhow!("wic scaler: {error}"))?;
    unsafe {
        scaler.Initialize(
            &frame,
            raw_target_w,
            raw_target_h,
            WICBitmapInterpolationModeFant,
        )
    }
    .map_err(|error| anyhow::anyhow!("wic scale init: {error}"))?;

    let converter = unsafe { factory.CreateFormatConverter() }
        .map_err(|error| anyhow::anyhow!("wic converter: {error}"))?;
    unsafe {
        converter.Initialize(
            &scaler,
            &GUID_WICPixelFormat32bppRGBA,
            WICBitmapDitherTypeNone,
            None,
            0.0,
            WICBitmapPaletteTypeCustom,
        )
    }
    .map_err(|error| anyhow::anyhow!("wic convert init: {error}"))?;

    let stride = raw_target_w
        .checked_mul(4)
        .ok_or_else(|| anyhow::anyhow!("wic: stride overflow"))?;
    let buf_len = (stride as usize)
        .checked_mul(raw_target_h as usize)
        .ok_or_else(|| anyhow::anyhow!("wic: buffer size overflow"))?;
    let mut raw_rgba = vec![0u8; buf_len];
    unsafe { converter.CopyPixels(std::ptr::null(), stride, &mut raw_rgba) }
        .map_err(|error| anyhow::anyhow!("wic copy pixels: {error}"))?;

    Ok((raw_rgba, raw_target_w, raw_target_h, src_w, src_h))
}

/// Decodes and downscales `path` via Windows WIC directly to
/// `display_target_width x display_target_height` after applying `orientation`,
/// preserving the true display-oriented source dimensions on [`DecodedImage`].
pub(super) fn decode_wic_downscale(
    path: &Path,
    display_target_width: u32,
    display_target_height: u32,
    orientation: Orientation,
) -> anyhow::Result<DecodedImage> {
    let _com = ComGuard::new()?;
    let swaps = orientation_swaps_axes(orientation);
    let (raw_rgba, raw_target_w, raw_target_h, src_w, src_h) =
        decode_wic_com(path, display_target_width, display_target_height, swaps)?;
    drop(_com);

    let (display_src_w, display_src_h) = if swaps {
        (src_h, src_w)
    } else {
        (src_w, src_h)
    };

    let (final_rgba, final_w, final_h) = if orientation != Orientation::NoTransforms {
        let buffer = RgbaImage::from_raw(raw_target_w, raw_target_h, raw_rgba)
            .ok_or_else(|| anyhow::anyhow!("wic: invalid downscaled rgba buffer"))?;
        let mut dynamic = DynamicImage::ImageRgba8(buffer);
        dynamic.apply_orientation(orientation);
        let (w, h) = (dynamic.width(), dynamic.height());
        (dynamic.into_rgba8().into_raw(), w, h)
    } else {
        (raw_rgba, raw_target_w, raw_target_h)
    };

    Ok(DecodedImage::from_rgba(final_rgba, final_w, final_h)
        .with_source_dimensions(display_src_w, display_src_h))
}

/// Writes a valid ITU-T T.81 baseline JFIF JPEG of `width x height` filled with
/// solid sky-blue (`Y=128, Cb=192, Cr=64`, roughly RGB `(38, 152, 241)`).
///
/// Used by unit and integration tests to author multi-hundred-megapixel JPEGs
/// (e.g. `34233x8000`) in milliseconds without external tools or full-raster
/// allocations.
#[cfg(test)]
pub(crate) fn write_solid_baseline_jpeg(path: &Path, width: u16, height: u16) {
    let mcu_w = (usize::from(width) + 7) / 8;
    let mcu_h = (usize::from(height) + 7) / 8;
    let total_mcus = mcu_w * mcu_h;
    assert!(
        total_mcus >= 2,
        "write_solid_baseline_jpeg requires at least 2 MCUs"
    );

    let total_bits = 16 + 6 * total_mcus;
    let total_bytes = total_bits.div_ceil(8);
    let pad_bits = (8 - (total_bits % 8)) % 8;

    let mut out = Vec::with_capacity(256 + total_bytes);
    // SOI
    out.extend_from_slice(&[0xFF, 0xD8]);
    // APP0 JFIF 1.01
    out.extend_from_slice(&[
        0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00,
        0x01, 0x00, 0x00,
    ]);
    // DQT table 0: all entries = 8 so DC_quant = pixel - 128
    out.extend_from_slice(&[0xFF, 0xDB, 0x00, 0x43, 0x00]);
    out.extend_from_slice(&[8u8; 64]);
    // SOF0: 8-bit, height, width, 3 components (1x1 sampling, table 0)
    out.extend_from_slice(&[0xFF, 0xC0, 0x00, 0x11, 0x08]);
    out.extend_from_slice(&height.to_be_bytes());
    out.extend_from_slice(&width.to_be_bytes());
    out.extend_from_slice(&[0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00]);
    // DHT DC table 0: code '0' -> 0x00 (diff 0), code '10' -> 0x07 (7-bit magnitude)
    out.extend_from_slice(&[
        0xFF, 0xC4, 0x00, 0x15, 0x00, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00, 0x07,
    ]);
    // DHT AC table 0: code '0' -> 0x00 (EOB)
    out.extend_from_slice(&[
        0xFF, 0xC4, 0x00, 0x14, 0x10, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00,
    ]);
    // SOS
    out.extend_from_slice(&[
        0xFF, 0xDA, 0x00, 0x0C, 0x03, 0x01, 0x00, 0x02, 0x00, 0x03, 0x00, 0x00, 0x3F, 0x00,
    ]);
    // Entropy-coded scan: MCU 0 sets Y=0, Cb=+64, Cr=-64; remaining MCUs are all 0-bits.
    // First 3 bytes are 0x28, 0x09, 0xF8 (no 0xFF byte anywhere -> no byte stuffing needed).
    let scan_start = out.len();
    out.resize(scan_start + total_bytes, 0u8);
    out[scan_start] = 0x28;
    out[scan_start + 1] = 0x09;
    out[scan_start + 2] = 0xF8;
    if pad_bits > 0 {
        let last = scan_start + total_bytes - 1;
        out[last] |= (1u8 << pad_bits) - 1;
    }
    // EOI
    out.extend_from_slice(&[0xFF, 0xD9]);

    std::fs::write(path, out).expect("write solid baseline jpeg");
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    fn unique_temp_dir() -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        std::env::temp_dir().join(format!(
            "mangoo_wic_{}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system time")
                .as_nanos(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ))
    }

    #[test]
    fn downscales_jpeg_preserving_source_dimensions_and_color() {
        let dir = unique_temp_dir();
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let source = dir.join("blue.jpg");
        let mut buffer = image::RgbImage::new(400, 200);
        for pixel in buffer.pixels_mut() {
            *pixel = image::Rgb([30, 140, 220]);
        }
        image::DynamicImage::ImageRgb8(buffer)
            .save(&source)
            .expect("write jpeg");

        let decoded = decode_wic_downscale(&source, 160, 80, Orientation::NoTransforms)
            .expect("wic decodes jpeg");
        assert_eq!((decoded.width, decoded.height), (160, 80));
        assert_eq!(decoded.source_dimensions(), (400, 200));
        let px = &decoded.rgba[0..4];
        assert!(
            px[0] < 60 && px[1] > 110 && px[2] > 190 && px[3] == 255,
            "px={px:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn applies_exif_orientation_6_with_swapped_dimensions_and_rotated_corner() {
        let dir = unique_temp_dir();
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let source = dir.join("quadrants.jpg");
        let mut buffer = image::RgbImage::new(40, 20);
        for (x, y, pixel) in buffer.enumerate_pixels_mut() {
            *pixel = if x < 20 && y < 10 {
                image::Rgb([245, 15, 15])
            } else {
                image::Rgb([15, 15, 245])
            };
        }
        image::DynamicImage::ImageRgb8(buffer)
            .save(&source)
            .expect("write jpeg");

        let decoded =
            decode_wic_downscale(&source, 10, 20, Orientation::Rotate90).expect("wic rotates jpeg");
        assert_eq!((decoded.width, decoded.height), (10, 20));
        assert_eq!(decoded.source_dimensions(), (20, 40));

        // Raw top-left rotates 90 CW to display top-right.
        let top_left = &decoded.rgba[0..4];
        let top_right_idx = 9 * 4;
        let top_right = &decoded.rgba[top_right_idx..top_right_idx + 4];
        assert!(
            top_right[0] > 180 && top_right[2] < 80,
            "top_right={top_right:?}"
        );
        assert!(
            top_left[2] > 180 && top_left[0] < 80,
            "top_left={top_left:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn decodes_oversized_34233x8000_jpeg_with_exact_source_dimensions() {
        let dir = unique_temp_dir();
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let source = dir.join("oversized_34233x8000.jpg");
        write_solid_baseline_jpeg(&source, 34_233, 8_000);

        let decoded = decode_wic_downscale(&source, 1369, 320, Orientation::NoTransforms)
            .expect("wic decodes oversized jpeg");
        assert_eq!((decoded.width, decoded.height), (1369, 320));
        assert_eq!(decoded.source_dimensions(), (34_233, 8_000));
        let center_idx = ((160 * 1369) + 684) * 4;
        let px = &decoded.rgba[center_idx..center_idx + 4];
        assert!(
            (i16::from(px[0]) - 38).abs() <= 15
                && (i16::from(px[1]) - 152).abs() <= 15
                && (i16::from(px[2]) - 241).abs() <= 15
                && px[3] == 255,
            "unexpected sky-blue pixel: {px:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
