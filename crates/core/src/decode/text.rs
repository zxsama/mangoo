use encoding_rs::{Encoding, GB18030, UTF_8};
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::Path;
use std::sync::LazyLock;

const BYTE_LIMIT: usize = 512 * 1024;

#[derive(Deserialize)]
struct Formats {
    code: Vec<String>,
    plain: Vec<String>,
    pages: Vec<String>,
    links: Vec<String>,
    names: Vec<String>,
}
static FORMATS: LazyLock<Formats> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../contracts/core-api/text-formats.json"
    ))
    .expect("valid text format catalog")
});

pub(crate) fn supported(name: &str, ext: &str) -> bool {
    let extension = ext.trim_start_matches('.').to_ascii_lowercase();
    let formats = &*FORMATS;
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

#[derive(Serialize)]
pub(crate) struct TextPreviewResponse {
    text: String,
    encoding: &'static str,
    truncated: bool,
}

pub(crate) fn read(path: &Path) -> anyhow::Result<Option<TextPreviewResponse>> {
    let (file, _directory) = crate::sync::file_policy::open_source(path)?;
    let mut bytes = Vec::new();
    file.take(BYTE_LIMIT as u64 + 1).read_to_end(&mut bytes)?;
    Ok(decode(&bytes))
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
        || text
            .chars()
            .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\t' | '\r' | '\u{c}'))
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
}
