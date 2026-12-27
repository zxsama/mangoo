use super::formats::FILE_FORMATS;
use crate::library_path::{local_file_identity, MarkerDirectoryGuard};
use encoding_rs::{Encoding, GB18030, UTF_16BE, UTF_16LE, UTF_8};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::io::{self, Read, Write};
use std::path::Path;

pub(crate) const BYTE_LIMIT: usize = 512 * 1024;

pub(crate) fn supported(name: &str, ext: &str) -> bool {
    let extension = ext.trim_start_matches('.').to_ascii_lowercase();
    let formats = &*FILE_FORMATS;
    formats
        .names
        .iter()
        .any(|entry| entry.eq_ignore_ascii_case(name))
        || [
            &formats.code,
            &formats.plain,
            &formats.links,
            &formats.pages,
        ]
        .into_iter()
        .any(|list| list.contains(&extension))
}

#[derive(Debug, Serialize)]
pub(crate) struct TextPreviewResponse {
    pub(crate) text: String,
    pub(crate) encoding: &'static str,
    pub(crate) truncated: bool,
}

#[derive(Debug)]
pub(crate) enum TextSaveError {
    TooLarge,
    UnsupportedOriginal,
    InvalidText,
    Conflict,
    Locked,
    NotFound,
    Io(io::Error),
}

pub(crate) struct SavedTextFile {
    pub(crate) preview: TextPreviewResponse,
    pub(crate) size: i64,
    pub(crate) mtime: i64,
    pub(crate) ctime: Option<i64>,
    pub(crate) file_key: String,
    pub(crate) fingerprint: Vec<u8>,
}

pub(crate) fn read(path: &Path) -> anyhow::Result<Option<TextPreviewResponse>> {
    let (file, _directory) = crate::sync::file_policy::open_source(path)?;
    let mut bytes = Vec::new();
    file.take(BYTE_LIMIT as u64 + 1).read_to_end(&mut bytes)?;
    Ok(decode(&bytes))
}

fn contains_disallowed_control(text: &str) -> bool {
    text.chars()
        .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\t' | '\r' | '\u{c}'))
}

fn detect_existing_encoding(bytes: &[u8]) -> Option<(&'static Encoding, usize)> {
    if bytes.is_empty() {
        return Some((UTF_8, 0));
    }
    if bytes.len() > BYTE_LIMIT {
        return None;
    }
    decode(bytes)?;
    let (mut encoding, bom) = Encoding::for_bom(bytes).unwrap_or((UTF_8, 0));
    if bom == 0 && std::str::from_utf8(bytes).is_err() {
        encoding = GB18030;
    }
    Some((encoding, bom))
}

pub(crate) fn encode_like_existing(
    existing_bytes: &[u8],
    text: &str,
) -> Result<(Vec<u8>, TextPreviewResponse), TextSaveError> {
    if existing_bytes.len() > BYTE_LIMIT {
        return Err(TextSaveError::TooLarge);
    }
    if contains_disallowed_control(text) {
        return Err(TextSaveError::InvalidText);
    }
    let (encoding, bom) =
        detect_existing_encoding(existing_bytes).ok_or(TextSaveError::UnsupportedOriginal)?;
    let (encoded, final_encoding) = if encoding == UTF_8 {
        let mut out = Vec::with_capacity(bom + text.len());
        if bom == 3 {
            out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
        }
        out.extend_from_slice(text.as_bytes());
        (out, UTF_8)
    } else if encoding == UTF_16LE {
        let mut out = Vec::with_capacity(2 + text.len() * 2);
        out.extend_from_slice(&[0xFF, 0xFE]);
        for unit in text.encode_utf16() {
            out.extend_from_slice(&unit.to_le_bytes());
        }
        (out, UTF_16LE)
    } else if encoding == UTF_16BE {
        let mut out = Vec::with_capacity(2 + text.len() * 2);
        out.extend_from_slice(&[0xFE, 0xFF]);
        for unit in text.encode_utf16() {
            out.extend_from_slice(&unit.to_be_bytes());
        }
        (out, UTF_16BE)
    } else {
        let (cow, _, had_errors) = encoding.encode(text);
        if had_errors {
            (text.as_bytes().to_vec(), UTF_8)
        } else {
            (cow.into_owned(), encoding)
        }
    };

    if encoded.len() > BYTE_LIMIT {
        return Err(TextSaveError::TooLarge);
    }

    Ok((
        encoded,
        TextPreviewResponse {
            text: text.to_owned(),
            encoding: final_encoding.name(),
            truncated: false,
        },
    ))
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

pub(crate) fn save_atomic(path: &Path, text: &str) -> Result<SavedTextFile, TextSaveError> {
    let parent = path.parent().ok_or(TextSaveError::NotFound)?;
    let leaf = path.file_name().ok_or(TextSaveError::NotFound)?;

    let (source_file, _source_dir) =
        crate::sync::file_policy::open_source(path).map_err(|_| TextSaveError::NotFound)?;
    let existing_identity = local_file_identity(path).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            TextSaveError::NotFound
        } else {
            TextSaveError::Io(error)
        }
    })?;
    let mut existing_bytes = Vec::new();
    source_file
        .take(BYTE_LIMIT as u64 + 1)
        .read_to_end(&mut existing_bytes)
        .map_err(TextSaveError::Io)?;
    drop(_source_dir);

    let (encoded, preview) = encode_like_existing(&existing_bytes, text)?;
    let fingerprint = Sha256::digest(&encoded).to_vec();

    let directory = MarkerDirectoryGuard::open(parent).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            TextSaveError::NotFound
        } else if is_locked_io_error(&error) {
            TextSaveError::Locked
        } else {
            TextSaveError::Io(error)
        }
    })?;

    let temporary = format!(".mangoo-textedit-{}.tmp", uuid::Uuid::now_v7());
    let temp_leaf = OsStr::new(&temporary);
    let mut temp_file = directory.open_temporary(temp_leaf, true).map_err(|error| {
        if is_locked_io_error(&error) {
            TextSaveError::Locked
        } else {
            TextSaveError::Io(error)
        }
    })?;
    let temp_identity = directory
        .file_identity(&temp_file)
        .map_err(TextSaveError::Io)?;

    let write_result = temp_file
        .write_all(&encoded)
        .and_then(|_| temp_file.sync_all());
    if let Err(error) = write_result {
        drop(temp_file);
        let _ = directory.delete_file_child_expected(temp_leaf, &temp_identity);
        return Err(if is_locked_io_error(&error) {
            TextSaveError::Locked
        } else {
            TextSaveError::Io(error)
        });
    }

    let current_identity = local_file_identity(path).ok();
    if current_identity.as_deref() != Some(existing_identity.as_str()) {
        drop(temp_file);
        let _ = directory.delete_file_child_expected(temp_leaf, &temp_identity);
        return Err(TextSaveError::Conflict);
    }

    let replaced = directory.replace_child(&temp_file, temp_leaf, leaf);
    drop(temp_file);
    if let Err(error) = replaced {
        let _ = directory.delete_file_child_expected(temp_leaf, &temp_identity);
        return Err(if is_locked_io_error(&error) {
            TextSaveError::Locked
        } else if error.kind() == io::ErrorKind::NotFound {
            TextSaveError::NotFound
        } else {
            TextSaveError::Io(error)
        });
    }

    let metadata = std::fs::symlink_metadata(path).map_err(TextSaveError::Io)?;
    let new_identity = local_file_identity(path).map_err(TextSaveError::Io)?;
    let seconds = |time: io::Result<std::time::SystemTime>| {
        time.ok()?
            .duration_since(std::time::UNIX_EPOCH)
            .ok()
            .map(|duration| duration.as_secs() as i64)
    };

    Ok(SavedTextFile {
        preview,
        size: i64::try_from(metadata.len()).map_err(|_| TextSaveError::TooLarge)?,
        mtime: seconds(metadata.modified()).unwrap_or(0),
        ctime: seconds(metadata.created()),
        file_key: new_identity,
        fingerprint,
    })
}

fn decode(bytes: &[u8]) -> Option<TextPreviewResponse> {
    let truncated = bytes.len() > BYTE_LIMIT;
    let bytes = &bytes[..bytes.len().min(BYTE_LIMIT)];
    let (mut encoding, bom) = Encoding::for_bom(bytes).unwrap_or((UTF_8, 0));
    let source = &bytes[bom..];
    if bom == 0 {
        if let Err(error) = std::str::from_utf8(source) {
            if !truncated || error.error_len().is_some() {
                encoding = GB18030;
            }
        }
    }
    let mut decoder = encoding.new_decoder_without_bom_handling();
    let mut text = String::with_capacity(decoder.max_utf8_buffer_length(source.len())?);
    let (status, _) = decoder.decode_to_string_without_replacement(source, &mut text, !truncated);
    if !matches!(status, encoding_rs::DecoderResult::InputEmpty)
        || contains_disallowed_control(&text)
    {
        return None;
    }
    Some(TextPreviewResponse {
        text,
        encoding: encoding.name(),
        truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_preview_limits_bytes_without_splitting_characters() {
        let mut bytes = vec![b' '; BYTE_LIMIT - 1];
        bytes.extend_from_slice("中文".as_bytes());
        let result = decode(&bytes).unwrap();
        assert!(result.truncated);
        assert_eq!(result.text.len(), BYTE_LIMIT - 1);
        assert_eq!(result.encoding, "UTF-8");
        assert!(decode(b"hello\0world").is_none());
        assert!(decode(b"\x7fELF\x02\x01").is_none());
    }

    #[test]
    fn text_preview_recognizes_code_links_and_local_encodings() {
        assert!(supported("a.RS", ".RS"));
        assert!(supported("Dockerfile", ""));
        assert!(supported("example.url", ".url"));
        assert!(!supported("data.bin", ".bin"));
        assert_eq!(decode(&[0xff, 0xfe, 0x2d, 0x4e]).unwrap().text, "中");
        assert_eq!(decode(&[0xd6, 0xd0, 0xce, 0xc4]).unwrap().text, "中文");
    }

    #[test]
    fn encode_like_existing_preserves_bom_and_encoding() {
        let (utf8_bom, preview) = encode_like_existing(&[0xEF, 0xBB, 0xBF, b'a'], "你好").unwrap();
        assert!(utf8_bom.starts_with(&[0xEF, 0xBB, 0xBF]));
        assert_eq!(preview.encoding, "UTF-8");
        assert_eq!(decode(&utf8_bom).unwrap().text, "你好");

        let (utf16_le, preview_le) =
            encode_like_existing(&[0xFF, 0xFE, 0x2D, 0x4E], "中文").unwrap();
        assert!(utf16_le.starts_with(&[0xFF, 0xFE]));
        assert_eq!(preview_le.encoding, "UTF-16LE");
        assert_eq!(decode(&utf16_le).unwrap().text, "中文");

        let (gb, preview_gb) = encode_like_existing(&[0xD6, 0xD0, 0xCE, 0xC4], "测试").unwrap();
        assert_eq!(preview_gb.encoding, "gb18030");
        assert_eq!(decode(&gb).unwrap().text, "测试");

        let (empty_utf8, preview_empty) = encode_like_existing(&[], "新内容").unwrap();
        assert_eq!(preview_empty.encoding, "UTF-8");
        assert_eq!(decode(&empty_utf8).unwrap().text, "新内容");

        assert!(matches!(
            encode_like_existing(b"abc\0def", "ok"),
            Err(TextSaveError::UnsupportedOriginal)
        ));
        assert!(matches!(
            encode_like_existing(b"ok", "bad\0text"),
            Err(TextSaveError::InvalidText)
        ));
        assert!(matches!(
            encode_like_existing(&vec![b'a'; BYTE_LIMIT + 1], "small"),
            Err(TextSaveError::TooLarge)
        ));
        assert!(matches!(
            encode_like_existing(b"ok", &"a".repeat(BYTE_LIMIT + 1)),
            Err(TextSaveError::TooLarge)
        ));
    }
}
