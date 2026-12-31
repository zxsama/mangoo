//! The capability decoder: an ffmpeg subprocess for everything the `image`
//! crate cannot decode without new C dependencies — AVIF, HEIC/HEIF, PSD, and
//! TIFF variants `image` chokes on. ffmpeg is already a dependency of the video
//! poster path, so this adds reach without adding a build dependency.

use std::fs;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use image::metadata::Orientation;
use image::ImageReader;

use super::subprocess::{wait_with_timeout, ChildWaitOutcome};
use super::{
    probe_image_header, DecodePurpose, DecodeRequest, DecodedImage, MediaDecoder,
    DECODER_UNAVAILABLE_MARKER, MAX_DECODE_PIXELS,
};

/// Wall-clock cap for one still-image decode. Shorter than the 30s video-poster
/// budget: a still frame that takes longer than this is pathological, and the
/// preview path is interactive.
const FFMPEG_DECODE_TIMEOUT: Duration = Duration::from_secs(20);
/// Extended cap for oversized (> MAX_DECODE_PIXELS) still images that fall
/// through from `ImageCrateDecoder`.
const FFMPEG_OVERSIZED_DECODE_TIMEOUT: Duration = Duration::from_secs(60);

/// Serialises oversized still-image ffmpeg subprocesses so concurrent workers
/// cannot decode multiple multi-hundred-megapixel images simultaneously.
static OVERSIZED_FFMPEG_GATE: Mutex<()> = Mutex::new(());

/// Longest-side ceiling applied when the caller supplies no `target_max_px` and
/// the header could not be probed.
const FFMPEG_DECODE_CEILING_PX: u32 = 8192;

/// Extensions this decoder claims. Images only — video thumbnails keep their
/// dedicated `generate_video_thumbnail_bytes` path, which already emits WebP
/// directly and needs no RGBA round trip.
///
/// `ImageCrateDecoder` runs first for common raster formats (`.jpg`, `.png`,
/// `.webp`, etc.); ffmpeg is only reached for those extensions when
/// `ImageCrateDecoder` cannot decode them (e.g. oversized JPEGs exceeding the
/// in-process pixel/allocation budget, or exotic variants).
const SUPPORTED_EXTENSIONS: &[&str] = &[
    ".apng", ".avif", ".bmp", ".gif", ".heic", ".heif", ".ico", ".jpeg", ".jpg", ".png", ".psd",
    ".qoi", ".tga", ".tif", ".tiff", ".webp",
];

/// Detects whether `ffmpeg` is on PATH. Cached for the process lifetime so the
/// worker pays the spawn cost once.
pub fn ffmpeg_available() -> bool {
    static AVAILABLE: OnceLock<bool> = OnceLock::new();
    *AVAILABLE.get_or_init(|| match Command::new("ffmpeg").arg("-version").output() {
        Ok(output) => output.status.success(),
        Err(_) => false,
    })
}

fn unavailable_error() -> anyhow::Error {
    anyhow::anyhow!("{DECODER_UNAVAILABLE_MARKER}: ffmpeg is not installed or not on PATH")
}

/// "Fit inside a `max_px` box, never upscale, preserve aspect ratio."
/// The single quotes protect the commas from ffmpeg's filtergraph parser;
/// no shell is involved, so they reach ffmpeg literally.
pub fn ffmpeg_scale_filter(max_px: u32) -> String {
    format!(
        "scale=w='min({max_px},iw)':h='min({max_px},ih)':force_original_aspect_ratio=decrease:flags=area"
    )
}

pub struct FfmpegDecoder;

impl MediaDecoder for FfmpegDecoder {
    fn name(&self) -> &'static str {
        "ffmpeg"
    }

    fn handles(&self, ext: &str, _purpose: DecodePurpose) -> bool {
        SUPPORTED_EXTENSIONS.contains(&ext)
    }

    fn decode(&self, request: &DecodeRequest<'_>) -> anyhow::Result<DecodedImage> {
        if !ffmpeg_available() {
            return Err(unavailable_error());
        }
        let source_path = request.source.path();
        // ffmpeg's stderr is its own English prose and carries none of
        // `classify_thumbnail_failure`'s transient signatures. Because this
        // decoder is the only chain link for .avif/.heic/.heif and the fallback
        // chain link for .psd, so an
        // unreachable NAS would otherwise produce an aggregate error with no
        // transient signature at all and be marked permanently failed. Stat
        // first so the OS error (e.g. `os error 53`, 找不到网络路径) is the leaf,
        // and skip a pointless subprocess spawn while we are at it.
        fs::metadata(source_path).map_err(|error| anyhow::anyhow!("ffmpeg source: {error}"))?;
        let probed = probe_image_header(source_path, request.ext);
        let is_oversized = probed.is_some_and(|header| {
            u64::from(header.raw_width).saturating_mul(u64::from(header.raw_height))
                > MAX_DECODE_PIXELS
        });
        let _oversized_guard = if is_oversized {
            Some(
                OVERSIZED_FFMPEG_GATE
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()),
            )
        } else {
            None
        };
        let timeout = if is_oversized {
            FFMPEG_OVERSIZED_DECODE_TIMEOUT
        } else {
            FFMPEG_DECODE_TIMEOUT
        };

        let scratch = scratch_path();
        if let Some(parent) = scratch.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| anyhow::anyhow!("ffmpeg scratch dir: {error}"))?;
        }

        let rust_orientation = probed
            .map(|header| header.orientation)
            .unwrap_or(Orientation::NoTransforms);
        let disable_ffmpeg_autorotate = rust_orientation != Orientation::NoTransforms;

        let mut command = Command::new("ffmpeg");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        command.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-threads",
            "2",
            "-filter_threads",
            "2",
        ]);
        if disable_ffmpeg_autorotate {
            command.arg("-noautorotate");
        }
        command.arg("-i").arg(source_path).args(["-frames:v", "1"]);
        // ALWAYS scale, even when the caller supplied no cap.
        //
        // When the header was probed on a thumbnail request, scale directly to
        // the thumbnail's longest target side and attach the probed original
        // display dimensions on `DecodedImage`, avoiding an unnecessary full-res
        // temp PNG round trip while keeping `media.width/height` exact.
        let max_px = match request.target_max_px {
            Some(cap) => cap,
            None if request.purpose == DecodePurpose::Thumbnail => {
                if let Some(header) = probed {
                    let (disp_w, disp_h) = header.display_dimensions();
                    let (target_w, target_h) = crate::thumbnails::target_dimensions(
                        disp_w,
                        disp_h,
                        crate::thumbnails::GRID_320_SHORT_SIDE_PX as u32,
                    );
                    target_w.max(target_h)
                } else {
                    FFMPEG_DECODE_CEILING_PX
                }
            }
            None => FFMPEG_DECODE_CEILING_PX,
        };
        command.args(["-vf", &ffmpeg_scale_filter(max_px)]);
        // PNG, not rawvideo: rawvideo carries no dimensions, so reading it back
        // would need a second ffprobe subprocess. PNG is self-describing and
        // keeps alpha unambiguously (HEIC/AVIF can be transparent).
        //
        // `-compression_level 1`: this PNG exists for microseconds and is read
        // back by this same process. Paying maximum zlib on the write and then
        // full inflate on the read is pure waste on the hot thumbnail path.
        //
        // The frame goes to a FILE, not stdout: `wait_with_timeout` does not
        // drain pipes, so a multi-megabyte frame on a 64 KB stdout pipe would
        // deadlock ffmpeg until the timeout. This mirrors the proven shape of
        // `thumbnails::generate_video_thumbnail`.
        command
            .args([
                "-f",
                "image2",
                "-c:v",
                "png",
                "-compression_level",
                "1",
                "-y",
            ])
            .arg(&scratch)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let result =
            run_and_read(&mut command, &scratch, timeout, rust_orientation).map(|decoded| {
                if let Some(header) = probed {
                    let (source_width, source_height) = header.display_dimensions();
                    decoded.with_source_dimensions(source_width, source_height)
                } else {
                    decoded
                }
            });
        let _ = fs::remove_file(&scratch);
        result
    }
}

fn run_and_read(
    command: &mut Command,
    scratch: &std::path::Path,
    timeout: Duration,
    orientation: Orientation,
) -> anyhow::Result<DecodedImage> {
    let mut child = command
        .spawn()
        .map_err(|error| anyhow::anyhow!("ffmpeg spawn: {error}"))?;
    let outcome = wait_with_timeout(&mut child, timeout)
        .map_err(|error| anyhow::anyhow!("ffmpeg wait: {error}"))?;
    let status = match outcome {
        ChildWaitOutcome::Exited(status) => status,
        ChildWaitOutcome::TimedOut => {
            return Err(anyhow::anyhow!(
                "ffmpeg timed out after {}s",
                timeout.as_secs()
            ));
        }
    };

    // The child has exited; drain both pipes now that they cannot block.
    let mut stderr_buf = Vec::new();
    if let Some(mut stderr) = child.stderr.take() {
        let _ = stderr.read_to_end(&mut stderr_buf);
    }
    if let Some(mut stdout) = child.stdout.take() {
        let mut sink = Vec::new();
        let _ = stdout.read_to_end(&mut sink);
    }

    if !status.success() {
        let code = match status.code() {
            Some(code) => code.to_string(),
            None => "signal".to_string(),
        };
        return Err(anyhow::anyhow!(
            "ffmpeg exit {code} stderr: {}",
            String::from_utf8_lossy(&stderr_buf).trim()
        ));
    }

    let mut decoded = ImageReader::open(scratch)
        .map_err(|error| anyhow::anyhow!("ffmpeg output open: {error}"))?
        .with_guessed_format()
        .map_err(|error| anyhow::anyhow!("ffmpeg output format: {error}"))?
        .decode()
        .map_err(|error| anyhow::anyhow!("ffmpeg output decode: {error}"))?;
    if orientation != Orientation::NoTransforms {
        decoded.apply_orientation(orientation);
    }
    let (width, height) = (decoded.width(), decoded.height());
    if width == 0 || height == 0 {
        return Err(anyhow::anyhow!("ffmpeg produced a zero-sized frame"));
    }
    Ok(DecodedImage::from_rgba(
        decoded.into_rgba8().into_raw(),
        width,
        height,
    ))
}

fn scratch_path() -> PathBuf {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    std::env::temp_dir().join(format!(
        "mangoo-decode-{}-{}-{}.png",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
        COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ))
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;
    use crate::decode::{DecodePurpose, DecodeRequest, MediaSource, DECODER_UNAVAILABLE_MARKER};

    fn unique_temp_dir() -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        std::env::temp_dir().join(format!(
            "mangoo_decode_ffmpeg_{}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system time")
                .as_nanos(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ))
    }

    #[test]
    fn claims_the_browser_and_image_crate_gaps() {
        let decoder = FfmpegDecoder;
        for ext in [
            ".apng", ".avif", ".bmp", ".gif", ".heic", ".heif", ".ico", ".jpeg", ".jpg", ".png",
            ".psd", ".qoi", ".tga", ".tif", ".tiff", ".webp",
        ] {
            assert!(
                decoder.handles(ext, DecodePurpose::Thumbnail),
                "should claim {ext}"
            );
            assert!(
                decoder.handles(ext, DecodePurpose::Preview),
                "should claim {ext} for preview too"
            );
        }
    }

    #[test]
    fn does_not_claim_video_or_unknown_extensions() {
        let decoder = FfmpegDecoder;
        // Video thumbnails keep their dedicated WebP-producing path.
        for ext in [".mp4", ".mkv", ".mov", ".webm", ".wmv", ".txt", ""] {
            assert!(
                !decoder.handles(ext, DecodePurpose::Thumbnail),
                "should not claim {ext}"
            );
        }
    }

    #[test]
    fn scale_filter_fits_inside_the_cap_without_upscaling() {
        let filter = ffmpeg_scale_filter(320);
        assert!(filter.contains("min(320,iw)"), "{filter}");
        assert!(filter.contains("min(320,ih)"), "{filter}");
        assert!(
            filter.contains("force_original_aspect_ratio=decrease"),
            "{filter}"
        );
    }

    #[test]
    fn missing_ffmpeg_is_reported_as_decoder_unavailable_not_unsupported_format() {
        // Drive the pure branch directly so the test result does not depend on
        // whether this machine happens to have ffmpeg installed.
        let error = unavailable_error();
        let text = error.to_string();
        assert!(text.contains(DECODER_UNAVAILABLE_MARKER), "{text}");
        assert!(text.contains("ffmpeg"), "{text}");
    }

    #[test]
    fn decodes_a_real_avif_through_ffmpeg() {
        if !ffmpeg_available() {
            eprintln!("SKIP decodes_a_real_avif_through_ffmpeg: ffmpeg not on PATH");
            return;
        }
        let dir = unique_temp_dir();
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let source = dir.join("fixture.avif");
        // Let ffmpeg itself author the fixture, so the test needs no binary
        // blob in the repo and exercises the same codec path end to end.
        let status = std::process::Command::new("ffmpeg")
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=red:s=64x48:d=1",
                "-frames:v",
                "1",
                "-y",
            ])
            .arg(&source)
            .status()
            .expect("spawn ffmpeg to author the fixture");
        if !status.success() {
            eprintln!("SKIP decodes_a_real_avif_through_ffmpeg: this ffmpeg cannot encode avif");
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }
        // Pin that ffmpeg really produced AVIF and did not silently fall back
        // to another container under the .avif name.
        assert_eq!(
            &std::fs::read(&source).expect("read fixture")[4..12],
            b"ftypavif"
        );

        let decoded = FfmpegDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(&source),
                ext: ".avif",
                target_max_px: None,
                purpose: DecodePurpose::Preview,
            })
            .expect("ffmpeg decodes avif");

        assert_eq!((decoded.width, decoded.height), (64, 48));
        assert_eq!(decoded.rgba.len(), 64 * 48 * 4);
        // color=c=red — a YUV->RGB regression producing a black frame would
        // otherwise pass every dimension assertion.
        assert!(decoded.rgba[0] > 200, "red channel was {}", decoded.rgba[0]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn honours_the_target_max_px_cap() {
        if !ffmpeg_available() {
            eprintln!("SKIP honours_the_target_max_px_cap: ffmpeg not on PATH");
            return;
        }
        let dir = unique_temp_dir();
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let source = dir.join("wide.png");
        let mut buffer = image::RgbaImage::new(800, 400);
        for pixel in buffer.pixels_mut() {
            *pixel = image::Rgba([9, 9, 9, 255]);
        }
        image::DynamicImage::ImageRgba8(buffer)
            .save(&source)
            .expect("write fixture");

        let decoded = FfmpegDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(&source),
                ext: ".tif", // any claimed extension; content is sniffed by ffmpeg
                target_max_px: Some(200),
                purpose: DecodePurpose::Preview,
            })
            .expect("ffmpeg decodes and scales");

        assert_eq!(decoded.width, 200, "cap must be filled, not undershot");
        assert!(decoded.height <= 200, "height {}", decoded.height);
        // Aspect ratio 2:1 preserved within a pixel of rounding.
        assert!(
            (decoded.width as i64 - decoded.height as i64 * 2).abs() <= 2,
            "{}x{}",
            decoded.width,
            decoded.height
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_corrupt_source_fails_with_the_ffmpeg_stderr_text() {
        if !ffmpeg_available() {
            eprintln!("SKIP a_corrupt_source_fails_with_the_ffmpeg_stderr_text: no ffmpeg");
            return;
        }
        let dir = unique_temp_dir();
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let source = dir.join("garbage.heic");
        std::fs::write(&source, b"not an image at all").expect("write garbage");

        let error = FfmpegDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(&source),
                ext: ".heic",
                target_max_px: None,
                purpose: DecodePurpose::Preview,
            })
            .expect_err("garbage cannot decode");

        let text = error.to_string();
        assert!(text.contains("ffmpeg"), "{text}");
        assert!(text.contains("stderr:"), "{text}");
        assert!(!text.contains(DECODER_UNAVAILABLE_MARKER), "{text}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unreachable_source_surfaces_the_os_error_not_ffmpeg_prose() {
        if !ffmpeg_available() {
            eprintln!(
                "SKIP an_unreachable_source_surfaces_the_os_error_not_ffmpeg_prose: no ffmpeg"
            );
            return;
        }
        let missing = std::env::temp_dir().join("mangoo-decode-does-not-exist-12345.heic");
        let _ = std::fs::remove_file(&missing);

        let error = FfmpegDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(&missing),
                ext: ".heic",
                target_max_px: None,
                purpose: DecodePurpose::Preview,
            })
            .expect_err("missing source cannot decode");

        // `classify_thumbnail_failure` substring-matches this text; an OS error
        // code must be present or a transient outage reads as permanent.
        let text = error.to_string();
        assert!(text.contains("os error"), "{text}");
        assert!(text.contains("ffmpeg source"), "{text}");
    }

    #[test]
    fn a_cap_larger_than_the_source_does_not_upscale() {
        if !ffmpeg_available() {
            eprintln!("SKIP a_cap_larger_than_the_source_does_not_upscale: no ffmpeg");
            return;
        }
        let dir = unique_temp_dir();
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let source = dir.join("small.png");
        let mut buffer = image::RgbaImage::new(64, 48);
        for pixel in buffer.pixels_mut() {
            *pixel = image::Rgba([5, 5, 5, 255]);
        }
        image::DynamicImage::ImageRgba8(buffer)
            .save(&source)
            .expect("write fixture");

        let decoded = FfmpegDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(&source),
                ext: ".tif",
                target_max_px: Some(400),
                purpose: DecodePurpose::Preview,
            })
            .expect("decodes");

        assert_eq!(
            (decoded.width, decoded.height),
            (64, 48),
            "must not upscale"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn default_registry_puts_the_cheap_decoder_first() {
        let registry = crate::decode::default_registry();
        assert_eq!(
            registry.decoder_names(),
            vec!["image_crate", "psd", "rawler", "ffmpeg"]
        );
    }

    #[test]
    fn applies_exif_orientation_deterministically_without_double_rotation() {
        if !ffmpeg_available() {
            eprintln!(
                "SKIP applies_exif_orientation_deterministically_without_double_rotation: no ffmpeg"
            );
            return;
        }
        let dir = unique_temp_dir();
        std::fs::create_dir_all(&dir).expect("create temp dir");

        // Raw 40x20 image with top-left 20x10 bright red, rest dark blue.
        let mut buffer = image::RgbImage::new(40, 20);
        for (x, y, pixel) in buffer.enumerate_pixels_mut() {
            *pixel = if x < 20 && y < 10 {
                image::Rgb([245, 15, 15])
            } else {
                image::Rgb([15, 15, 245])
            };
        }
        let plain = dir.join("plain.jpg");
        image::DynamicImage::ImageRgb8(buffer)
            .save(&plain)
            .expect("encode base jpeg");
        let bytes = std::fs::read(&plain).expect("read base jpeg");

        // Minimal little-endian TIFF IFD carrying Orientation(0x0112) = 6 (90 CW).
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
        out.extend_from_slice(&bytes[0..2]);
        out.extend_from_slice(&[0xFF, 0xE1]);
        out.extend_from_slice(&((app1.len() + 2) as u16).to_be_bytes());
        out.extend_from_slice(&app1);
        out.extend_from_slice(&bytes[2..]);

        let rotated = dir.join("rotated.jpg");
        std::fs::write(&rotated, out).expect("write exif jpeg");

        let decoded = FfmpegDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(&rotated),
                ext: ".jpg",
                target_max_px: None,
                purpose: DecodePurpose::Thumbnail,
            })
            .expect("ffmpeg decodes rotated jpeg");

        assert_eq!((decoded.width, decoded.height), (20, 40));
        assert_eq!(decoded.source_dimensions(), (20, 40));
        // After 90 CW rotation, raw top-left maps to display top-right.
        let top_left = &decoded.rgba[0..4];
        let top_right_idx = (18usize) * 4; // near top-right avoiding JPEG edge block ringing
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
    fn thumbnail_decode_preserves_probed_source_dimensions_while_scaling_to_target() {
        if !ffmpeg_available() {
            eprintln!(
                "SKIP thumbnail_decode_preserves_probed_source_dimensions_while_scaling_to_target: no ffmpeg"
            );
            return;
        }
        let dir = unique_temp_dir();
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let source = dir.join("wide.jpg");
        let mut buffer = image::RgbImage::new(800, 400);
        for pixel in buffer.pixels_mut() {
            *pixel = image::Rgb([40, 80, 120]);
        }
        image::DynamicImage::ImageRgb8(buffer)
            .save(&source)
            .expect("write fixture");

        let decoded = FfmpegDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(&source),
                ext: ".jpg",
                target_max_px: None,
                purpose: DecodePurpose::Thumbnail,
            })
            .expect("ffmpeg decodes thumbnail");

        assert_eq!((decoded.width, decoded.height), (640, 320));
        assert_eq!(decoded.source_dimensions(), (800, 400));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
