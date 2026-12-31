//! The single table of what a file extension means.
//!
//! Scan, the watcher, thumbnail generation, and the preview resolver all read
//! from here. This used to be two byte-identical private copies in
//! `scan/mod.rs` and `watch/mod.rs`, which is how `.heic` ended up indexed and
//! `.heif` did not.

use std::path::Path;
use std::sync::LazyLock;

#[derive(serde::Deserialize)]
pub(crate) struct FileFormats {
    pub artwork: Vec<String>,
    pub audio: Vec<String>,
    pub document: Vec<String>,
    pub archive: Vec<String>,
    pub code: Vec<String>,
    pub plain: Vec<String>,
    pub pages: Vec<String>,
    pub links: Vec<String>,
    pub names: Vec<String>,
}

pub(crate) static FILE_FORMATS: LazyLock<FileFormats> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../contracts/core-api/file-formats.json"
    ))
    .expect("valid file format catalog")
});

/// Extensions indexed as `media.kind = "image"`. The decode registry mirrors
/// this set across browser-native, PSD, camera RAW, and ffmpeg-backed decoders.
pub const IMAGE_EXTENSIONS: &[&str] = &[
    ".3fr", ".apng", ".ari", ".arw", ".avif", ".bmp", ".cr2", ".cr3", ".crw", ".dcr", ".dcs",
    ".dng", ".erf", ".fff", ".gif", ".heic", ".heif", ".iiq", ".jpeg", ".jpg", ".kdc", ".mef",
    ".mos", ".mrw", ".nef", ".nrw", ".orf", ".ori", ".pef", ".png", ".psd", ".qtk", ".raf", ".raw",
    ".rw2", ".rwl", ".srw", ".tif", ".tiff", ".webp", ".x3f",
];

/// Camera RAW families: every format the `rawler` decoder reads (its
/// `SUPPORTED_FILES_EXT`, minus `.crm` Canon RAW *video*). All of them are
/// image extensions above, never browser-renderable, and carry the camera's
/// own embedded JPEG preview.
pub const CAMERA_RAW_EXTENSIONS: &[&str] = &[
    ".3fr", ".ari", ".arw", ".cr2", ".cr3", ".crw", ".dcr", ".dcs", ".dng", ".erf", ".fff", ".iiq",
    ".kdc", ".mef", ".mos", ".mrw", ".nef", ".nrw", ".orf", ".ori", ".pef", ".qtk", ".raf", ".raw",
    ".rw2", ".rwl", ".srw", ".x3f",
];

pub fn is_camera_raw(ext: &str) -> bool {
    CAMERA_RAW_EXTENSIONS.contains(&ext)
}

pub fn is_audio_extension(ext: &str) -> bool {
    let normalized = ext.trim().trim_start_matches('.');
    !normalized.is_empty()
        && FILE_FORMATS
            .audio
            .iter()
            .any(|candidate| candidate.eq_ignore_ascii_case(normalized))
}

/// Extensions indexed as `media.kind = "video"`.
pub const VIDEO_EXTENSIONS: &[&str] = &[
    ".3g2", ".3gp", ".3gpp", ".asf", ".avi", ".divx", ".f4v", ".flv", ".m2p", ".m2t", ".m2ts",
    ".m2v", ".m4v", ".mkv", ".mov", ".mp4", ".mpe", ".mpeg", ".mpg", ".mts", ".mxf", ".ogv", ".qt",
    ".rm", ".rmvb", ".vob", ".webm", ".wmv",
];

/// Non-image, non-video container formats that carry a real embedded preview
/// image extractable via surgical seek-bounded reads (without reading full
/// multi-GB bodies). Kept separate from `IMAGE_EXTENSIONS` so files retain
/// `media.kind = None`, file-type filters remain accurate, and no catalog
/// rescan is required.
pub const EMBEDDED_THUMBNAIL_EXTENSIONS: &[&str] = &[
    ".blend", ".c4d", ".docx", ".dwg", ".max", ".pptx", ".rdc", ".rfa", ".rft", ".rvt", ".skp",
    ".swatch", ".uasset", ".umap", ".xlsx", ".xmind", ".zacs", ".zfab", ".zpac", ".zprj",
];

pub fn has_builtin_embedded_thumbnail(ext: &str) -> bool {
    let trimmed = ext.trim();
    if trimmed.is_empty() {
        return false;
    }
    let normalized = if trimmed.starts_with('.') {
        trimmed.to_ascii_lowercase()
    } else {
        format!(".{}", trimmed.to_ascii_lowercase())
    };
    EMBEDDED_THUMBNAIL_EXTENSIONS.contains(&normalized.as_str())
}

/// What Chromium paints from raw bytes in an `<img>`/`createImageBitmap`.
/// Anything outside this set must be transcoded to WebP by Core before the
/// frontend can show it.
const BROWSER_RENDERABLE_IMAGE_EXTENSIONS: &[&str] = &[
    ".apng", ".avif", ".bmp", ".gif", ".jpeg", ".jpg", ".png", ".webp",
];

/// Formats that can carry more than one frame. The preview surface keeps these
/// on `<img>` for native animation — a canvas would freeze them on frame one.
/// `.png` is deliberately absent (most PNGs are still images and the Library
/// preview must keep its canvas lane for them); the image viewer sniffs APNG
/// headers itself for files that kept the `.png` extension.
const ANIMATION_CAPABLE_IMAGE_EXTENSIONS: &[&str] = &[".apng", ".avif", ".gif", ".webp"];

/// Lowercase extension INCLUDING the leading dot, or `""` when the file has
/// none. This exact shape is what `files.ext` stores and what
/// `DecodeRequest::ext` expects.
pub fn lowercase_extension(path: &Path) -> String {
    path.extension()
        .and_then(|value| value.to_str())
        .map(|value| format!(".{}", value.to_ascii_lowercase()))
        .unwrap_or_default()
}

pub fn media_kind_for_extension(ext: &str) -> Option<&'static str> {
    if IMAGE_EXTENSIONS.contains(&ext) {
        return Some("image");
    }
    if VIDEO_EXTENSIONS.contains(&ext) && !needs_stream_probe(ext) {
        return Some("video");
    }
    None
}

/// TypeScript sources and MPEG transport streams share the .ts and .mts suffixes.
pub fn needs_stream_probe(ext: &str) -> bool {
    matches!(ext, ".ts" | ".mts")
}

pub fn media_kind_for_entry(path: &Path, ext: &str) -> Option<&'static str> {
    if !needs_stream_probe(ext) {
        return media_kind_for_extension(ext);
    }
    use std::io::Read;
    let (mut file, _guard) = crate::sync::file_policy::open_source(path).ok()?;
    let mut header = [0; 4 * 204];
    let size = file.read(&mut header).ok()?;
    [(0, 188), (4, 192), (0, 204)]
        .into_iter()
        .any(|(offset, step)| {
            (0..4).all(|index| {
                let pos = offset + index * step;
                pos + 3 < size && header[pos] == 0x47 && header[pos + 3] & 0x30 != 0
            })
        })
        .then_some("video")
}

/// Path-form convenience over [`lowercase_extension`] + [`media_kind_for_extension`].
/// Test-only: every production caller (scan, the watcher) needs the extension
/// string anyway to store in `files.ext`, so they call the two-step form and
/// pay one allocation per file instead of two. Drop the gate if a caller ever
/// genuinely has only a path.
#[cfg(test)]
pub fn media_kind_for_path(path: &Path) -> Option<&'static str> {
    media_kind_for_entry(path, &lowercase_extension(path))
}

/// The preview source resolver (`api::routes::resolve_preview_plan`) decides
/// transcode-vs-serve-original with this.
pub fn is_browser_renderable_image(ext: &str) -> bool {
    BROWSER_RENDERABLE_IMAGE_EXTENSIONS.contains(&ext)
}

/// Task 10 keeps multi-frame formats on `<img>` with this; the web canvas lane
/// mirrors the same set in TypeScript. No Rust caller outside tests yet.
#[allow(dead_code)]
pub fn is_animated_capable_image(ext: &str) -> bool {
    ANIMATION_CAPABLE_IMAGE_EXTENSIONS.contains(&ext)
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;

    #[test]
    fn classifies_indexed_image_and_video_extensions() {
        for name in [
            "a.apng", "a.avif", "a.bmp", "a.gif", "a.heic", "a.heif", "a.jpeg", "a.jpg", "a.png",
            "a.psd", "a.raw", "a.cr2", "a.nef", "a.arw", "a.dng", "a.orf", "a.rw2", "a.tif",
            "a.tiff", "a.webp",
        ] {
            assert_eq!(
                media_kind_for_path(Path::new(name)),
                Some("image"),
                "{name}"
            );
        }
        for name in [
            "a.avi", "a.m4v", "a.mkv", "a.mov", "a.mp4", "a.webm", "a.wmv",
        ] {
            assert_eq!(
                media_kind_for_path(Path::new(name)),
                Some("video"),
                "{name}"
            );
        }
        for name in ["a.txt", "a.zip", "a", "a.PDF"] {
            assert_eq!(media_kind_for_path(Path::new(name)), None, "{name}");
        }
    }

    #[test]
    fn transport_stream_detection_keeps_typescript_out_of_video() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("clip.ts");
        std::fs::write(&path, "export const value = 42;".repeat(200)).unwrap();
        assert_eq!(media_kind_for_entry(&path, ".ts"), None);
        assert_eq!(media_kind_for_entry(&path, ".mts"), None);
        let mut data = vec![0; 188 * 4];
        for frame in data.chunks_mut(188) {
            frame[0] = 0x47;
            frame[3] = 0x10;
        }
        std::fs::write(&path, data).unwrap();
        assert_eq!(media_kind_for_entry(&path, ".ts"), Some("video"));
        for other in [".m2ts", ".mxf", ".mpg", ".flv", ".3gp", ".ogv", ".rmvb"] {
            assert_eq!(media_kind_for_extension(other), Some("video"));
        }
    }

    #[test]
    fn every_camera_raw_family_is_an_indexed_image_that_must_transcode() {
        for ext in CAMERA_RAW_EXTENSIONS {
            assert!(IMAGE_EXTENSIONS.contains(ext), "{ext} must be indexed");
            assert!(!is_browser_renderable_image(ext), "{ext} must transcode");
            assert!(is_camera_raw(ext));
        }
        // rawler's own list, so a rawler upgrade that adds a family is noticed.
        let mut rawler: Vec<String> = rawler::decoders::supported_extensions()
            .iter()
            .map(|ext| format!(".{}", ext.to_ascii_lowercase()))
            .filter(|ext| ext != ".crm")
            .collect();
        rawler.sort();
        let mut ours: Vec<String> = CAMERA_RAW_EXTENSIONS
            .iter()
            .map(|ext| (*ext).to_owned())
            .collect();
        ours.sort();
        assert_eq!(ours, rawler);
        assert!(!is_camera_raw(".jpg"));
    }

    #[test]
    fn heif_is_indexed_alongside_heic() {
        // Pre-existing inconsistency: `.heic` was indexed and `.heif` was not,
        // even though they are the same container.
        assert_eq!(media_kind_for_path(Path::new("a.heif")), Some("image"));
    }

    #[test]
    fn extension_is_lowercased_with_a_leading_dot() {
        assert_eq!(lowercase_extension(Path::new("A.JPG")), ".jpg");
        assert_eq!(lowercase_extension(Path::new("a.tar.GZ")), ".gz");
        assert_eq!(lowercase_extension(Path::new("noext")), "");
    }

    #[test]
    fn browser_renderable_set_excludes_what_chromium_cannot_paint() {
        for ext in [".jpg", ".jpeg", ".png", ".gif", ".webp", ".avif", ".bmp"] {
            assert!(is_browser_renderable_image(ext), "{ext} should render");
        }
        for ext in [
            ".heic", ".heif", ".psd", ".raw", ".cr2", ".nef", ".arw", ".dng", ".orf", ".rw2",
            ".tif", ".tiff",
        ] {
            assert!(!is_browser_renderable_image(ext), "{ext} must transcode");
        }
    }

    #[test]
    fn animation_capable_set_is_the_canvas_opt_out() {
        // These may hold multiple frames, so the preview must keep using <img>
        // (a canvas would freeze on frame one).
        for ext in [".gif", ".webp", ".avif", ".apng"] {
            assert!(is_animated_capable_image(ext), "{ext}");
        }
        for ext in [".jpg", ".png", ".bmp", ".heic"] {
            assert!(!is_animated_capable_image(ext), "{ext}");
        }
    }

    #[test]
    fn embedded_thumbnail_set_normalizes_and_stays_disjoint_from_media_kinds() {
        for ext in EMBEDDED_THUMBNAIL_EXTENSIONS {
            assert!(has_builtin_embedded_thumbnail(ext), "{ext}");
            assert!(
                has_builtin_embedded_thumbnail(ext.trim_start_matches('.')),
                "undotted {ext}"
            );
            assert!(
                has_builtin_embedded_thumbnail(&ext.to_ascii_uppercase()),
                "uppercase {ext}"
            );
            assert!(!IMAGE_EXTENSIONS.contains(ext), "{ext} overlaps images");
            assert!(!VIDEO_EXTENSIONS.contains(ext), "{ext} overlaps videos");
            assert_eq!(media_kind_for_extension(ext), None, "{ext}");
        }
        for excluded in ["", ".", ".spsm", ".pur", ".txt", ".png", ".mp4", ".sbsar"] {
            assert!(!has_builtin_embedded_thumbnail(excluded), "{excluded}");
        }
    }
}
