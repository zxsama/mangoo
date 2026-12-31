//! Built-in surgical extractors for embedded preview/thumbnail images stored
//! inside non-image, non-video container files (`.rdc`, `.uasset`, `.umap`,
//! `.max`, `.rfa`, `.rft`, `.rvt`, `.dwg`, `.blend`, `.zprj`, `.zpac`, `.zacs`,
//! `.zfab`, `.skp`, `.c4d`, `.swatch`, `.xmind`, `.pptx`, `.docx`, `.xlsx`).
//!
//! Every parser uses bounded seeks and small header/stream reads so multi-GB
//! assets over SMB never get read into memory. Valid containers that
//! legitimately lack a saved preview return [`EmbeddedThumbnailOutcome::Absent`]
//! instead of an error.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufReader, Cursor, ErrorKind, Read, Seek, SeekFrom};
use std::path::Path;

use flate2::read::GzDecoder;
use image::{DynamicImage, ImageDecoder, ImageReader, Limits};

use crate::decode::{ensure_decode_pixel_budget, DecodedImage};

/// Hard cap on any single embedded thumbnail payload read into memory.
const MAX_EMBEDDED_IMAGE_BYTES: usize = 16 * 1024 * 1024;
/// Maximum decompressed header bytes scanned from a `.blend` stream.
const MAX_BLEND_HEADER_SCAN_BYTES: u64 = 512 * 1024;
/// Maximum `.swatch` file bytes read into memory.
const MAX_SWATCH_FILE_BYTES: usize = 4 * 1024 * 1024;
/// Maximum OLE2 stream bytes read for SummaryInformation / RevitPreview.
const MAX_CFBF_STREAM_BYTES: usize = 8 * 1024 * 1024;
const MAX_CFBF_DIFAT_SECTORS: usize = 4096;
const MAX_CFBF_DIR_ENTRIES: usize = 4096;
const MAX_CFBF_CHAIN_STEPS: usize = 262_144;

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
const DWG_SENTINEL: [u8; 16] = [
    0x1F, 0x25, 0x6D, 0x07, 0xD4, 0x36, 0x28, 0x28, 0x9D, 0x57, 0xCA, 0x3F, 0x9D, 0x44, 0x10, 0x2B,
];
const CFBF_MAGIC: [u8; 8] = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
const CFBF_ENDOFCHAIN: u32 = 0xFFFF_FFFE;
const CFBF_FREESECT: u32 = 0xFFFF_FFFF;
const CFBF_MAXREGSECT: u32 = 0xFFFF_FFFA;

#[derive(Debug)]
pub enum EmbeddedThumbnailOutcome {
    Image(DecodedImage),
    /// The file is a recognized container that legitimately does not contain a
    /// readable built-in embedded thumbnail. Callers persist a clean
    /// `unavailable` (`absent`) state instead of a broken/corrupt failure.
    Absent,
}

/// Extract an embedded preview/thumbnail image from `path` for container `ext`.
///
/// Transport/OS I/O errors (e.g., SMB disconnect, sharing violation, permission
/// denied) propagate as `Err` so the thumbnail worker classifies them as
/// transient and retries later. Truncated/unrecognized containers and files
/// without a saved preview return `Ok(EmbeddedThumbnailOutcome::Absent)`.
pub fn extract_embedded_thumbnail(
    path: &Path,
    ext: &str,
) -> anyhow::Result<EmbeddedThumbnailOutcome> {
    let normalized = normalize_ext(ext);
    let (mut file, _directory_guard) = crate::sync::file_policy::open_source(path)?;
    let file_len = file.metadata()?.len();
    if file_len == 0 {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }

    match normalized.as_str() {
        ".rdc" => extract_rdc(&mut file, file_len),
        ".uasset" | ".umap" => extract_uasset(&mut file, file_len),
        ".max" => extract_max(&mut file, file_len),
        ".rfa" | ".rft" | ".rvt" => extract_revit(&mut file, file_len),
        ".dwg" => extract_dwg(&mut file, file_len),
        ".blend" => extract_blend(&mut file),
        ".zprj" | ".zpac" | ".zacs" | ".zfab" => extract_clo3d(&mut file),
        ".skp" => extract_skp(&mut file),
        ".c4d" => extract_c4d(&mut file, file_len),
        ".swatch" => extract_maya_swatch(&mut file, file_len),
        ".xmind" => extract_zip_thumbnail(
            file,
            &[
                "thumbnails/thumbnail.png",
                "thumbnails/thumbnail.jpg",
                "thumbnails/thumbnail.jpeg",
            ],
        ),
        ".pptx" | ".docx" | ".xlsx" => extract_zip_thumbnail(
            file,
            &[
                "docprops/thumbnail.jpeg",
                "docprops/thumbnail.jpg",
                "docprops/thumbnail.png",
                "docprops/thumbnail.webp",
            ],
        ),
        _ => Ok(EmbeddedThumbnailOutcome::Absent),
    }
}

fn normalize_ext(ext: &str) -> String {
    let trimmed = ext.trim();
    if trimmed.starts_with('.') {
        trimmed.to_ascii_lowercase()
    } else {
        format!(".{}", trimmed.to_ascii_lowercase())
    }
}

fn map_eof_to_none<T>(result: io::Result<T>) -> anyhow::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == ErrorKind::UnexpectedEof => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn read_exact_or_eof<R: Read>(reader: &mut R, buf: &mut [u8]) -> anyhow::Result<bool> {
    match reader.read_exact(buf) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == ErrorKind::UnexpectedEof => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn read_up_to<R: Read>(reader: &mut R, max_bytes: usize) -> anyhow::Result<Vec<u8>> {
    let mut buf = Vec::with_capacity(max_bytes.min(8192));
    reader.take(max_bytes as u64).read_to_end(&mut buf)?;
    Ok(buf)
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn decode_image_bytes(bytes: &[u8]) -> anyhow::Result<EmbeddedThumbnailOutcome> {
    if bytes.len() < 12 || bytes.len() > MAX_EMBEDDED_IMAGE_BYTES {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let Ok(reader) = ImageReader::new(Cursor::new(bytes)).with_guessed_format() else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    if reader.format().is_none() {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let mut reader = reader;
    let mut limits = Limits::default();
    limits.max_alloc = Some(160 * 1024 * 1024);
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    reader.limits(limits);

    let Ok(mut decoder) = reader.into_decoder() else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    let (raw_w, raw_h) = decoder.dimensions();
    if ensure_decode_pixel_budget("embedded_thumb", u64::from(raw_w), u64::from(raw_h)).is_err() {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let orientation = decoder
        .orientation()
        .unwrap_or(image::metadata::Orientation::NoTransforms);
    let Ok(mut image) = DynamicImage::from_decoder(decoder) else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    image.apply_orientation(orientation);
    let rgba = image.into_rgba8();
    let (width, height) = rgba.dimensions();
    if width == 0 || height == 0 {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    Ok(EmbeddedThumbnailOutcome::Image(DecodedImage::from_rgba(
        rgba.into_raw(),
        width,
        height,
    )))
}

// ============================================================================
// 1. RenderDoc (.rdc)
// ============================================================================

fn extract_rdc(file: &mut File, file_len: u64) -> anyhow::Result<EmbeddedThumbnailOutcome> {
    if file_len < 40 {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let mut hdr = [0u8; 40];
    if !read_exact_or_eof(file, &mut hdr)? {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    if &hdr[0..8] != b"RDOC\0\0\0\0" {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let version = u32::from_le_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]);
    if version < 0x100 {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let width = u16::from_le_bytes([hdr[32], hdr[33]]);
    let height = u16::from_le_bytes([hdr[34], hdr[35]]);
    let byte_len = u32::from_le_bytes([hdr[36], hdr[37], hdr[38], hdr[39]]) as usize;
    if width == 0
        || height == 0
        || byte_len == 0
        || byte_len > MAX_EMBEDDED_IMAGE_BYTES
        || 40u64.saturating_add(byte_len as u64) > file_len
    {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let mut payload = vec![0u8; byte_len];
    if !read_exact_or_eof(file, &mut payload)? {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    decode_image_bytes(&payload)
}

// ============================================================================
// 2. Unreal Engine (.uasset / .umap) — UE4 + UE5.0..5.6
// ============================================================================

fn read_i32_le<R: Read>(reader: &mut R) -> anyhow::Result<Option<i32>> {
    let mut buf = [0u8; 4];
    if !read_exact_or_eof(reader, &mut buf)? {
        return Ok(None);
    }
    Ok(Some(i32::from_le_bytes(buf)))
}

fn read_u32_le<R: Read>(reader: &mut R) -> anyhow::Result<Option<u32>> {
    let mut buf = [0u8; 4];
    if !read_exact_or_eof(reader, &mut buf)? {
        return Ok(None);
    }
    Ok(Some(u32::from_le_bytes(buf)))
}

fn skip_exact<R: Read + Seek>(reader: &mut R, len: u64) -> anyhow::Result<bool> {
    if len == 0 {
        return Ok(true);
    }
    let mut remaining = len;
    let mut scratch = [0u8; 512];
    while remaining > 0 {
        let step = remaining.min(scratch.len() as u64) as usize;
        if !read_exact_or_eof(reader, &mut scratch[..step])? {
            return Ok(false);
        }
        remaining -= step as u64;
    }
    Ok(true)
}

fn skip_ue_fstring<R: Read + Seek>(reader: &mut R) -> anyhow::Result<bool> {
    let Some(len) = read_i32_le(reader)? else {
        return Ok(false);
    };
    if len == 0 {
        return Ok(true);
    }
    let byte_len = if len > 0 {
        if len > 65_536 {
            return Ok(false);
        }
        len as u64
    } else {
        let chars = len.checked_neg().unwrap_or(0);
        if chars <= 0 || chars > 65_536 {
            return Ok(false);
        }
        (chars as u64) * 2
    };
    skip_exact(reader, byte_len)
}

fn extract_uasset(file: &mut File, file_len: u64) -> anyhow::Result<EmbeddedThumbnailOutcome> {
    if file_len < 64 {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let mut reader = BufReader::with_capacity(16 * 1024, file);
    let Some(tag) = read_u32_le(&mut reader)? else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    if tag != 0x9E2A_83C1 {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let Some(legacy_ver) = read_i32_le(&mut reader)? else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    if !(-20..=-5).contains(&legacy_ver) {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    if legacy_ver != -4 && read_i32_le(&mut reader)?.is_none() {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let Some(ue4_ver) = read_i32_le(&mut reader)? else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    let ue5_ver = if legacy_ver <= -8 {
        let Some(ver) = read_i32_le(&mut reader)? else {
            return Ok(EmbeddedThumbnailOutcome::Absent);
        };
        ver
    } else {
        0
    };
    // Unversioned cooked packages store 0/0 and never carry editor thumbnails.
    if ue4_ver == 0 && ue5_ver == 0 {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    // FileVersionLicenseeUE4
    if read_i32_le(&mut reader)?.is_none() {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    // UE5.5+ (legacy_ver <= -9) serializes 20-byte SavedHash + TotalHeaderSize
    // BEFORE CustomVersions.
    if legacy_ver <= -9 {
        if !skip_exact(&mut reader, 20)? {
            return Ok(EmbeddedThumbnailOutcome::Absent);
        }
        if read_i32_le(&mut reader)?.is_none() {
            return Ok(EmbeddedThumbnailOutcome::Absent);
        }
    }
    let Some(custom_ver_count) = read_i32_le(&mut reader)? else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    if !(0..=4096).contains(&custom_ver_count) {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    if !skip_exact(&mut reader, (custom_ver_count as u64) * 20)? {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    // Pre-UE5.5 serializes TotalHeaderSize AFTER CustomVersions.
    if legacy_ver > -9 && read_i32_le(&mut reader)?.is_none() {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    // PackageName (FString), PackageFlags (u32), NameCount + NameOffset (2x i32)
    if !skip_ue_fstring(&mut reader)? || !skip_exact(&mut reader, 12)? {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    if ue5_ver >= 1008 && !skip_exact(&mut reader, 8)? {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    if ue4_ver >= 516 && !skip_ue_fstring(&mut reader)? {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    if ue4_ver >= 459 && !skip_exact(&mut reader, 8)? {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    // ExportCount, ExportOffset, ImportCount, ImportOffset
    if !skip_exact(&mut reader, 16)? {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    if ue5_ver >= 1017 && !skip_exact(&mut reader, 16)? {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    if ue5_ver >= 1014 && !skip_exact(&mut reader, 4)? {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    // DependsOffset
    if read_i32_le(&mut reader)?.is_none() {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    if ue4_ver >= 384 && !skip_exact(&mut reader, 8)? {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    if ue4_ver >= 510 && !skip_exact(&mut reader, 4)? {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let Some(thumb_table_offset) = read_i32_le(&mut reader)? else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    if thumb_table_offset <= 0 || (thumb_table_offset as u64) >= file_len {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }

    reader.seek(SeekFrom::Start(thumb_table_offset as u64))?;
    let Some(thumb_count) = read_i32_le(&mut reader)? else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    if !(1..=64).contains(&thumb_count) {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }

    let mut image_offsets = Vec::with_capacity(thumb_count as usize);
    for _ in 0..thumb_count {
        if !skip_ue_fstring(&mut reader)? || !skip_ue_fstring(&mut reader)? {
            break;
        }
        let Some(offset) = read_i32_le(&mut reader)? else {
            break;
        };
        if offset > 0 && (offset as u64).saturating_add(12) < file_len {
            image_offsets.push(offset as u64);
        }
    }

    for offset in image_offsets {
        reader.seek(SeekFrom::Start(offset))?;
        let (Some(width), Some(height), Some(data_size)) = (
            read_i32_le(&mut reader)?,
            read_i32_le(&mut reader)?,
            read_i32_le(&mut reader)?,
        ) else {
            continue;
        };
        if width <= 0
            || height == 0
            || data_size <= 0
            || (data_size as usize) > MAX_EMBEDDED_IMAGE_BYTES
            || offset.saturating_add(12).saturating_add(data_size as u64) > file_len
        {
            continue;
        }
        let mut payload = vec![0u8; data_size as usize];
        if !read_exact_or_eof(&mut reader, &mut payload)? {
            continue;
        }
        if let EmbeddedThumbnailOutcome::Image(img) = decode_image_bytes(&payload)? {
            return Ok(EmbeddedThumbnailOutcome::Image(img));
        }
    }

    Ok(EmbeddedThumbnailOutcome::Absent)
}

// ============================================================================
// 3. Pure-Rust Surgical OLE2 CFBF Reader (.max, .rfa, .rft, .rvt)
// ============================================================================

#[derive(Debug, Clone)]
struct CfbfDirEntry {
    name: String,
    entry_type: u8,
    start_sector: u32,
    stream_size: u64,
}

struct CfbfReader<'a> {
    file: &'a mut File,
    file_len: u64,
    major_version: u16,
    sector_size: usize,
    mini_sector_size: usize,
    mini_stream_cutoff: u64,
    dir_first_sector: u32,
    mini_fat_first_sector: u32,
    mini_fat_count: u32,
    fat_sector_ids: Vec<u32>,
    fat_cache: HashMap<u32, Vec<u32>>,
    mini_fat_sector_ids: Option<Vec<u32>>,
    mini_fat_cache: HashMap<u32, Vec<u32>>,
}

impl<'a> CfbfReader<'a> {
    fn open(file: &'a mut File, file_len: u64) -> anyhow::Result<Option<Self>> {
        if file_len < 512 {
            return Ok(None);
        }
        file.seek(SeekFrom::Start(0))?;
        let mut hdr = [0u8; 512];
        if !read_exact_or_eof(file, &mut hdr)? {
            return Ok(None);
        }
        if hdr[0..8] != CFBF_MAGIC {
            return Ok(None);
        }
        let major_version = u16::from_le_bytes([hdr[26], hdr[27]]);
        let sector_shift = u16::from_le_bytes([hdr[30], hdr[31]]);
        let mini_sector_shift = u16::from_le_bytes([hdr[32], hdr[33]]);
        if !(9..=12).contains(&sector_shift) || !(4..=sector_shift).contains(&mini_sector_shift) {
            return Ok(None);
        }
        let sector_size = 1usize << sector_shift;
        let mini_sector_size = 1usize << mini_sector_shift;
        let dir_first_sector = u32::from_le_bytes([hdr[48], hdr[49], hdr[50], hdr[51]]);
        let mini_stream_cutoff = u32::from_le_bytes([hdr[56], hdr[57], hdr[58], hdr[59]]) as u64;
        let mini_fat_first_sector = u32::from_le_bytes([hdr[60], hdr[61], hdr[62], hdr[63]]);
        let mini_fat_count = u32::from_le_bytes([hdr[64], hdr[65], hdr[66], hdr[67]]);
        let difat_first_sector = u32::from_le_bytes([hdr[68], hdr[69], hdr[70], hdr[71]]);
        let difat_count = u32::from_le_bytes([hdr[72], hdr[73], hdr[74], hdr[75]]);

        let mut fat_sector_ids = Vec::with_capacity(128);
        for chunk in hdr[76..512].chunks_exact(4) {
            let sid = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            if sid <= CFBF_MAXREGSECT {
                fat_sector_ids.push(sid);
            }
        }

        let mut reader = Self {
            file,
            file_len,
            major_version,
            sector_size,
            mini_sector_size,
            mini_stream_cutoff,
            dir_first_sector,
            mini_fat_first_sector,
            mini_fat_count,
            fat_sector_ids,
            fat_cache: HashMap::new(),
            mini_fat_sector_ids: None,
            mini_fat_cache: HashMap::new(),
        };

        // Follow DIFAT chain for large (>7 MB) compound files such as 50-100+ MB `.max` files.
        let mut difat_sec = difat_first_sector;
        let mut visited_difat = HashSet::new();
        let max_difat = (difat_count as usize).min(MAX_CFBF_DIFAT_SECTORS);
        let entries_per_difat = (sector_size / 4).saturating_sub(1);
        for _ in 0..max_difat {
            if difat_sec > CFBF_MAXREGSECT || !visited_difat.insert(difat_sec) {
                break;
            }
            let Some(buf) = reader.read_sector_bytes(difat_sec)? else {
                break;
            };
            for i in 0..entries_per_difat {
                let off = i * 4;
                let sid = u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]);
                if sid <= CFBF_MAXREGSECT {
                    reader.fat_sector_ids.push(sid);
                }
            }
            let next_off = entries_per_difat * 4;
            difat_sec = u32::from_le_bytes([
                buf[next_off],
                buf[next_off + 1],
                buf[next_off + 2],
                buf[next_off + 3],
            ]);
        }

        Ok(Some(reader))
    }

    fn sector_offset(&self, sector_id: u32) -> Option<u64> {
        (sector_id as u64)
            .checked_add(1)?
            .checked_mul(self.sector_size as u64)
    }

    fn read_sector_bytes(&mut self, sector_id: u32) -> anyhow::Result<Option<Vec<u8>>> {
        let Some(offset) = self.sector_offset(sector_id) else {
            return Ok(None);
        };
        if offset >= self.file_len {
            return Ok(None);
        }
        self.file.seek(SeekFrom::Start(offset))?;
        let avail = (self.file_len - offset).min(self.sector_size as u64) as usize;
        let mut buf = vec![0u8; self.sector_size];
        if !read_exact_or_eof(self.file, &mut buf[..avail])? {
            return Ok(None);
        }
        Ok(Some(buf))
    }

    fn next_fat_sector(&mut self, sector_id: u32) -> anyhow::Result<Option<u32>> {
        let entries_per_sector = self.sector_size / 4;
        let fat_index = (sector_id as usize) / entries_per_sector;
        let entry_index = (sector_id as usize) % entries_per_sector;
        let Some(&fat_sector_id) = self.fat_sector_ids.get(fat_index) else {
            return Ok(None);
        };
        if !self.fat_cache.contains_key(&fat_sector_id) {
            let Some(raw) = self.read_sector_bytes(fat_sector_id)? else {
                return Ok(None);
            };
            let parsed: Vec<u32> = raw
                .chunks_exact(4)
                .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
                .collect();
            self.fat_cache.insert(fat_sector_id, parsed);
        }
        Ok(self
            .fat_cache
            .get(&fat_sector_id)
            .and_then(|entries| entries.get(entry_index).copied()))
    }

    fn collect_fat_chain(
        &mut self,
        start_sector: u32,
        max_sectors: usize,
    ) -> anyhow::Result<Vec<u32>> {
        let mut chain = Vec::new();
        let mut seen = HashSet::new();
        let mut current = start_sector;
        let limit = max_sectors.min(MAX_CFBF_CHAIN_STEPS);
        while current <= CFBF_MAXREGSECT && chain.len() < limit && seen.insert(current) {
            chain.push(current);
            let Some(next) = self.next_fat_sector(current)? else {
                break;
            };
            if next == CFBF_ENDOFCHAIN || next == CFBF_FREESECT {
                break;
            }
            current = next;
        }
        Ok(chain)
    }

    fn next_mini_fat_sector(&mut self, mini_sector_id: u32) -> anyhow::Result<Option<u32>> {
        if self.mini_fat_sector_ids.is_none() {
            let max_mfat = (self.mini_fat_count as usize).clamp(1, 4096);
            let chain = if self.mini_fat_first_sector <= CFBF_MAXREGSECT {
                self.collect_fat_chain(self.mini_fat_first_sector, max_mfat)?
            } else {
                Vec::new()
            };
            self.mini_fat_sector_ids = Some(chain);
        }
        let entries_per_sector = self.sector_size / 4;
        let mfat_index = (mini_sector_id as usize) / entries_per_sector;
        let entry_index = (mini_sector_id as usize) % entries_per_sector;
        let Some(&mfat_sector_id) = self
            .mini_fat_sector_ids
            .as_ref()
            .and_then(|ids| ids.get(mfat_index))
        else {
            return Ok(None);
        };
        if !self.mini_fat_cache.contains_key(&mfat_sector_id) {
            let Some(raw) = self.read_sector_bytes(mfat_sector_id)? else {
                return Ok(None);
            };
            let parsed: Vec<u32> = raw
                .chunks_exact(4)
                .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
                .collect();
            self.mini_fat_cache.insert(mfat_sector_id, parsed);
        }
        Ok(self
            .mini_fat_cache
            .get(&mfat_sector_id)
            .and_then(|entries| entries.get(entry_index).copied()))
    }

    fn read_directory(&mut self) -> anyhow::Result<Vec<CfbfDirEntry>> {
        let entries_per_sector = self.sector_size / 128;
        let max_dir_sectors = MAX_CFBF_DIR_ENTRIES.div_ceil(entries_per_sector.max(1));
        let chain = self.collect_fat_chain(self.dir_first_sector, max_dir_sectors)?;
        let mut entries = Vec::new();
        for sid in chain {
            let Some(buf) = self.read_sector_bytes(sid)? else {
                break;
            };
            for chunk in buf.chunks_exact(128) {
                let entry_type = chunk[66];
                if !matches!(entry_type, 1 | 2 | 5) {
                    continue;
                }
                let raw_name_bytes = u16::from_le_bytes([chunk[64], chunk[65]]) as usize;
                let usable_bytes = raw_name_bytes.min(64) & !1;
                let mut u16s: Vec<u16> = chunk[..usable_bytes]
                    .chunks_exact(2)
                    .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                    .collect();
                while u16s.last() == Some(&0) {
                    u16s.pop();
                }
                let name = String::from_utf16_lossy(&u16s);
                let start_sector =
                    u32::from_le_bytes([chunk[116], chunk[117], chunk[118], chunk[119]]);
                let stream_size = if self.major_version == 3 {
                    u32::from_le_bytes([chunk[120], chunk[121], chunk[122], chunk[123]]) as u64
                } else {
                    u64::from_le_bytes([
                        chunk[120], chunk[121], chunk[122], chunk[123], chunk[124], chunk[125],
                        chunk[126], chunk[127],
                    ])
                };
                entries.push(CfbfDirEntry {
                    name,
                    entry_type,
                    start_sector,
                    stream_size,
                });
                if entries.len() >= MAX_CFBF_DIR_ENTRIES {
                    return Ok(entries);
                }
            }
        }
        Ok(entries)
    }

    fn read_stream(
        &mut self,
        entry: &CfbfDirEntry,
        root: Option<&CfbfDirEntry>,
        max_bytes: usize,
    ) -> anyhow::Result<Option<Vec<u8>>> {
        let target_len = (entry.stream_size as usize).min(max_bytes);
        if target_len == 0 || entry.start_sector > CFBF_MAXREGSECT {
            return Ok(None);
        }

        if entry.entry_type != 5 && entry.stream_size < self.mini_stream_cutoff {
            let Some(root) = root else {
                return Ok(None);
            };
            if root.start_sector > CFBF_MAXREGSECT || root.stream_size == 0 {
                return Ok(None);
            }
            let max_mini_sectors = target_len.div_ceil(self.mini_sector_size) + 1;
            let mut mini_chain = Vec::with_capacity(max_mini_sectors);
            let mut seen = HashSet::new();
            let mut cur = entry.start_sector;
            while cur <= CFBF_MAXREGSECT && mini_chain.len() < max_mini_sectors && seen.insert(cur)
            {
                mini_chain.push(cur);
                let Some(next) = self.next_mini_fat_sector(cur)? else {
                    break;
                };
                if next == CFBF_ENDOFCHAIN || next == CFBF_FREESECT {
                    break;
                }
                cur = next;
            }
            if mini_chain.is_empty() {
                return Ok(None);
            }
            let max_mini_idx = mini_chain.iter().copied().max().unwrap_or(0) as u64;
            let needed_root_bytes = (max_mini_idx + 1) * (self.mini_sector_size as u64);
            let needed_root_sectors = (needed_root_bytes as usize).div_ceil(self.sector_size) + 1;
            let root_chain = self.collect_fat_chain(root.start_sector, needed_root_sectors)?;

            let mut out = Vec::with_capacity(target_len);
            let mut mini_buf = vec![0u8; self.mini_sector_size];
            for mini_sec in mini_chain {
                if out.len() >= target_len {
                    break;
                }
                let root_byte_off = (mini_sec as u64) * (self.mini_sector_size as u64);
                let root_sec_idx = (root_byte_off as usize) / self.sector_size;
                let in_sec_off = (root_byte_off as usize) % self.sector_size;
                let Some(&container_sec) = root_chain.get(root_sec_idx) else {
                    break;
                };
                let Some(container_base) = self.sector_offset(container_sec) else {
                    break;
                };
                let file_pos = container_base + (in_sec_off as u64);
                if file_pos >= self.file_len {
                    break;
                }
                let to_read = (target_len - out.len())
                    .min(self.mini_sector_size)
                    .min((self.file_len - file_pos) as usize);
                self.file.seek(SeekFrom::Start(file_pos))?;
                if !read_exact_or_eof(self.file, &mut mini_buf[..to_read])? {
                    break;
                }
                out.extend_from_slice(&mini_buf[..to_read]);
            }
            return Ok(Some(out));
        }

        let max_sectors = target_len.div_ceil(self.sector_size) + 1;
        let chain = self.collect_fat_chain(entry.start_sector, max_sectors)?;
        let mut out = Vec::with_capacity(target_len);
        for sid in chain {
            if out.len() >= target_len {
                break;
            }
            let Some(buf) = self.read_sector_bytes(sid)? else {
                break;
            };
            let take = (target_len - out.len()).min(buf.len());
            out.extend_from_slice(&buf[..take]);
        }
        Ok(Some(out))
    }
}

fn extract_max(file: &mut File, file_len: u64) -> anyhow::Result<EmbeddedThumbnailOutcome> {
    let Some(mut cfbf) = CfbfReader::open(file, file_len)? else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    let entries = cfbf.read_directory()?;
    let root = entries.iter().find(|entry| entry.entry_type == 5).cloned();
    let Some(summary) = entries.iter().find(|entry| {
        entry.entry_type == 2
            && (entry.name == "\u{0005}SummaryInformation"
                || entry
                    .name
                    .eq_ignore_ascii_case("\u{0005}SummaryInformation"))
    }) else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    let Some(stream) = cfbf.read_stream(summary, root.as_ref(), MAX_CFBF_STREAM_BYTES)? else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    extract_ole_summary_thumbnail(&stream)
}

fn extract_ole_summary_thumbnail(stream: &[u8]) -> anyhow::Result<EmbeddedThumbnailOutcome> {
    if stream.len() < 48 {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let byte_order = u16::from_le_bytes([stream[0], stream[1]]);
    if byte_order != 0xFFFE {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let num_sections = u32::from_le_bytes([stream[24], stream[25], stream[26], stream[27]]);
    if num_sections == 0 {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let section_offset =
        u32::from_le_bytes([stream[44], stream[45], stream[46], stream[47]]) as usize;
    if section_offset + 8 > stream.len() {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let prop_count = u32::from_le_bytes([
        stream[section_offset + 4],
        stream[section_offset + 5],
        stream[section_offset + 6],
        stream[section_offset + 7],
    ]) as usize;
    let max_props = prop_count.min(256);

    let mut thumb_rel_offset = None;
    for i in 0..max_props {
        let entry_pos = section_offset + 8 + i * 8;
        if entry_pos + 8 > stream.len() {
            break;
        }
        let pid = u32::from_le_bytes([
            stream[entry_pos],
            stream[entry_pos + 1],
            stream[entry_pos + 2],
            stream[entry_pos + 3],
        ]);
        let rel_offset = u32::from_le_bytes([
            stream[entry_pos + 4],
            stream[entry_pos + 5],
            stream[entry_pos + 6],
            stream[entry_pos + 7],
        ]) as usize;
        // PIDSI_THUMBNAIL == 17
        if pid == 17 {
            thumb_rel_offset = Some(rel_offset);
            break;
        }
    }
    let Some(rel_offset) = thumb_rel_offset else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    let val_pos = section_offset.saturating_add(rel_offset);
    if val_pos + 16 > stream.len() {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let vt = u32::from_le_bytes([
        stream[val_pos],
        stream[val_pos + 1],
        stream[val_pos + 2],
        stream[val_pos + 3],
    ]);
    // VT_CF == 71
    if vt != 71 {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let clip_size = u32::from_le_bytes([
        stream[val_pos + 4],
        stream[val_pos + 5],
        stream[val_pos + 6],
        stream[val_pos + 7],
    ]) as usize;
    let fmt_tag = i32::from_le_bytes([
        stream[val_pos + 8],
        stream[val_pos + 9],
        stream[val_pos + 10],
        stream[val_pos + 11],
    ]);
    let clip_end = val_pos
        .saturating_add(8)
        .saturating_add(clip_size)
        .min(stream.len());
    if clip_end <= val_pos + 12 {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }

    if fmt_tag == -1 && clip_end >= val_pos + 16 {
        let cf_id = u32::from_le_bytes([
            stream[val_pos + 12],
            stream[val_pos + 13],
            stream[val_pos + 14],
            stream[val_pos + 15],
        ]);
        let payload = &stream[val_pos + 16..clip_end];
        // CF_METAFILEPICT == 3 (8-byte METAFILEPICT header + WMF)
        if cf_id == 3 && payload.len() > 8 {
            if let Some(dib) = extract_dib_from_wmf(&payload[8..]) {
                if let Some(bmp) = wrap_dib_as_bmp(dib) {
                    return decode_image_bytes(&bmp);
                }
            }
        }
        // CF_DIB == 8, CF_DIBV5 == 17
        if matches!(cf_id, 8 | 17) {
            if let Some(bmp) = wrap_dib_as_bmp(payload) {
                return decode_image_bytes(&bmp);
            }
        }
        // Direct PNG/JPEG/BMP payload fallback
        if let EmbeddedThumbnailOutcome::Image(img) = decode_image_bytes(payload)? {
            return Ok(EmbeddedThumbnailOutcome::Image(img));
        }
    }

    // Fallback: some tools store raw PNG/JPEG inside VT_CF with non--1 format tag.
    let raw = &stream[val_pos + 12..clip_end];
    if let Some(png_pos) = find_subsequence(raw, &PNG_SIGNATURE) {
        if let Some(png_slice) = slice_png_chunks(&raw[png_pos..]) {
            return decode_image_bytes(png_slice);
        }
    }
    Ok(EmbeddedThumbnailOutcome::Absent)
}

fn extract_revit(file: &mut File, file_len: u64) -> anyhow::Result<EmbeddedThumbnailOutcome> {
    let Some(mut cfbf) = CfbfReader::open(file, file_len)? else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    let entries = cfbf.read_directory()?;
    let root = entries.iter().find(|entry| entry.entry_type == 5).cloned();
    let Some(preview) = entries.iter().find(|entry| {
        entry.entry_type == 2
            && (entry.name == "RevitPreview4.0"
                || entry.name.eq_ignore_ascii_case("RevitPreview4.0"))
    }) else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    let Some(stream) = cfbf.read_stream(preview, root.as_ref(), MAX_CFBF_STREAM_BYTES)? else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    let Some(png_pos) = find_subsequence(&stream, &PNG_SIGNATURE) else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    let Some(png_slice) = slice_png_chunks(&stream[png_pos..]) else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    decode_image_bytes(png_slice)
}

// ============================================================================
// 4. Shared WMF DIB Extractor + BMP Wrapper (.max, .dwg)
// ============================================================================

fn extract_dib_from_wmf(mut wmf: &[u8]) -> Option<&[u8]> {
    // Strip optional 22-byte Aldus Placeable Metafile header (0x9AC6CDD7).
    if wmf.len() >= 40 && u32::from_le_bytes([wmf[0], wmf[1], wmf[2], wmf[3]]) == 0x9AC6_CDD7 {
        wmf = &wmf[22..];
    }
    if wmf.len() < 24 {
        return None;
    }
    let mt_type = u16::from_le_bytes([wmf[0], wmf[1]]);
    let mt_header_size = u16::from_le_bytes([wmf[2], wmf[3]]);
    if !matches!(mt_type, 1 | 2) || mt_header_size != 9 {
        return None;
    }
    let mut pos = 18usize;
    while pos + 6 <= wmf.len() {
        let rd_size_words =
            u32::from_le_bytes([wmf[pos], wmf[pos + 1], wmf[pos + 2], wmf[pos + 3]]) as usize;
        let rd_function = u16::from_le_bytes([wmf[pos + 4], wmf[pos + 5]]);
        if rd_size_words < 3 || rd_function == 0x0000 {
            break;
        }
        let rec_bytes = rd_size_words.checked_mul(2)?;
        let rec_end = pos.checked_add(rec_bytes)?;
        if rec_end > wmf.len() {
            break;
        }
        let dib_offset = match rd_function {
            0x0F43 => Some(28usize), // META_STRETCHDIB
            0x0B41 => Some(26usize), // META_DIBSTRETCHBLT
            0x0D33 => Some(24usize), // META_SETDIBTODEV
            0x0940 => Some(22usize), // META_DIBBITBLT
            _ => None,
        };
        if let Some(rel) = dib_offset {
            let dib_start = pos + rel;
            if dib_start + 40 <= rec_end {
                let candidate = &wmf[dib_start..rec_end];
                if is_valid_dib_header(candidate) {
                    return Some(candidate);
                }
            }
        }
        pos = rec_end;
    }
    None
}

fn is_valid_dib_header(dib: &[u8]) -> bool {
    if dib.len() < 40 {
        return false;
    }
    let bi_size = u32::from_le_bytes([dib[0], dib[1], dib[2], dib[3]]);
    if !matches!(bi_size, 40 | 52 | 56 | 108 | 124) || (bi_size as usize) > dib.len() {
        return false;
    }
    let bi_width = i32::from_le_bytes([dib[4], dib[5], dib[6], dib[7]]);
    let bi_height = i32::from_le_bytes([dib[8], dib[9], dib[10], dib[11]]);
    let bi_bit_count = u16::from_le_bytes([dib[14], dib[15]]);
    bi_width > 0
        && bi_height != 0
        && bi_width <= 16_384
        && bi_height.unsigned_abs() <= 16_384
        && matches!(bi_bit_count, 1 | 4 | 8 | 16 | 24 | 32)
}

fn wrap_dib_as_bmp(dib: &[u8]) -> Option<Vec<u8>> {
    if !is_valid_dib_header(dib) || dib.len() > MAX_EMBEDDED_IMAGE_BYTES.saturating_sub(14) {
        return None;
    }
    let bi_size = u32::from_le_bytes([dib[0], dib[1], dib[2], dib[3]]);
    let bi_bit_count = u16::from_le_bytes([dib[14], dib[15]]);
    let bi_compression = u32::from_le_bytes([dib[16], dib[17], dib[18], dib[19]]);
    let bi_clr_used = u32::from_le_bytes([dib[32], dib[33], dib[34], dib[35]]);

    let color_table_bytes = if bi_clr_used > 0 {
        bi_clr_used.checked_mul(4)?
    } else if bi_bit_count <= 8 {
        (1u32 << bi_bit_count).checked_mul(4)?
    } else if bi_size == 40 && bi_compression == 3 {
        12
    } else {
        0
    };
    let pixel_offset = 14u32.checked_add(bi_size)?.checked_add(color_table_bytes)?;
    let total_size = u32::try_from(14usize.checked_add(dib.len())?).ok()?;

    let mut bmp = Vec::with_capacity(total_size as usize);
    bmp.extend_from_slice(b"BM");
    bmp.extend_from_slice(&total_size.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&pixel_offset.to_le_bytes());
    bmp.extend_from_slice(dib);
    Some(bmp)
}

// ============================================================================
// 5. AutoCAD (.dwg)
// ============================================================================

fn extract_dwg(file: &mut File, file_len: u64) -> anyhow::Result<EmbeddedThumbnailOutcome> {
    if file_len < 41 {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let mut hdr = [0u8; 20];
    if !read_exact_or_eof(file, &mut hdr)? {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    if &hdr[0..4] != b"AC10" {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let image_seeker = u32::from_le_bytes([hdr[13], hdr[14], hdr[15], hdr[16]]) as u64;
    if image_seeker < 20 || image_seeker.saturating_add(21) >= file_len {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }

    file.seek(SeekFrom::Start(image_seeker))?;
    let mut preview_hdr = [0u8; 21];
    if !read_exact_or_eof(file, &mut preview_hdr)? {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    if preview_hdr[0..16] != DWG_SENTINEL {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let num_images = (preview_hdr[20] as usize).min(16);
    if num_images == 0 {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }

    let mut entries = Vec::with_capacity(num_images);
    for _ in 0..num_images {
        let mut rec = [0u8; 9];
        if !read_exact_or_eof(file, &mut rec)? {
            break;
        }
        let code = rec[0];
        let start = u32::from_le_bytes([rec[1], rec[2], rec[3], rec[4]]) as u64;
        let size = u32::from_le_bytes([rec[5], rec[6], rec[7], rec[8]]) as usize;
        if size > 0
            && size <= MAX_EMBEDDED_IMAGE_BYTES
            && start.saturating_add(size as u64) <= file_len
        {
            entries.push((code, start, size));
        }
    }

    // Prefer PNG (6), then BMP/DIB (2), then WMF (3).
    for preferred_code in [6u8, 2u8, 3u8] {
        for &(code, start, size) in &entries {
            if code != preferred_code {
                continue;
            }
            file.seek(SeekFrom::Start(start))?;
            let mut payload = vec![0u8; size];
            if !read_exact_or_eof(file, &mut payload)? {
                continue;
            }
            let outcome = match code {
                6 => decode_image_bytes(&payload)?,
                2 => {
                    if payload.starts_with(b"BM") {
                        decode_image_bytes(&payload)?
                    } else if let Some(bmp) = wrap_dib_as_bmp(&payload) {
                        decode_image_bytes(&bmp)?
                    } else {
                        EmbeddedThumbnailOutcome::Absent
                    }
                }
                3 => {
                    if let Some(dib) = extract_dib_from_wmf(&payload) {
                        if let Some(bmp) = wrap_dib_as_bmp(dib) {
                            decode_image_bytes(&bmp)?
                        } else {
                            EmbeddedThumbnailOutcome::Absent
                        }
                    } else {
                        EmbeddedThumbnailOutcome::Absent
                    }
                }
                _ => EmbeddedThumbnailOutcome::Absent,
            };
            if matches!(outcome, EmbeddedThumbnailOutcome::Image(_)) {
                return Ok(outcome);
            }
        }
    }

    Ok(EmbeddedThumbnailOutcome::Absent)
}

// ============================================================================
// 6. Blender (.blend) — Raw + Streaming Gzip Header (ZSTD -> Absent)
// ============================================================================

fn extract_blend(file: &mut File) -> anyhow::Result<EmbeddedThumbnailOutcome> {
    let mut magic = [0u8; 12];
    if !read_exact_or_eof(file, &mut magic)? {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    file.seek(SeekFrom::Start(0))?;

    if &magic[0..7] == b"BLENDER" {
        let mut limited = file.take(MAX_BLEND_HEADER_SCAN_BYTES);
        return extract_blend_from_stream(&mut limited);
    }
    if magic[0] == 0x1F && magic[1] == 0x8B {
        let gz = GzDecoder::new(file);
        let mut limited = gz.take(MAX_BLEND_HEADER_SCAN_BYTES);
        return match extract_blend_from_stream(&mut limited) {
            Ok(outcome) => Ok(outcome),
            // Corrupt gzip header on a container file is treated as Absent;
            // genuine OS/transport I/O errors are propagated.
            Err(error) => {
                if let Some(io_err) = error.downcast_ref::<io::Error>() {
                    if io_err.raw_os_error().is_some() {
                        return Err(error);
                    }
                }
                Ok(EmbeddedThumbnailOutcome::Absent)
            }
        };
    }
    // ZSTD-compressed `.blend` (`28 B5 2F FD`) or unrecognized header -> clean Absent.
    Ok(EmbeddedThumbnailOutcome::Absent)
}

fn read_u32_endian<R: Read>(reader: &mut R, big_endian: bool) -> anyhow::Result<Option<u32>> {
    let mut buf = [0u8; 4];
    if !read_exact_or_eof(reader, &mut buf)? {
        return Ok(None);
    }
    Ok(Some(if big_endian {
        u32::from_be_bytes(buf)
    } else {
        u32::from_le_bytes(buf)
    }))
}

fn read_u64_endian<R: Read>(reader: &mut R, big_endian: bool) -> anyhow::Result<Option<u64>> {
    let mut buf = [0u8; 8];
    if !read_exact_or_eof(reader, &mut buf)? {
        return Ok(None);
    }
    Ok(Some(if big_endian {
        u64::from_be_bytes(buf)
    } else {
        u64::from_le_bytes(buf)
    }))
}

fn extract_blend_from_stream<R: Read>(reader: &mut R) -> anyhow::Result<EmbeddedThumbnailOutcome> {
    let mut hdr = [0u8; 12];
    if !read_exact_or_eof(reader, &mut hdr)? {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    if &hdr[0..7] != b"BLENDER" {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    // Blender 5.0+ large-header format: "BLENDER17-01v0502" (17-byte header + 32-byte BHeadLarge)
    // vs legacy <=4.x format: "BLENDER-v306" / "BLENDER_v280" (12-byte header + 20/24-byte BHead).
    let (large_bhead, ptr_size, big_endian) = if hdr[7].is_ascii_digit() && hdr[8].is_ascii_digit()
    {
        let hdr_len = ((hdr[7] - b'0') as usize) * 10 + ((hdr[8] - b'0') as usize);
        if hdr_len < 17 || hdr_len > 64 || hdr[9] != b'-' {
            return Ok(EmbeddedThumbnailOutcome::Absent);
        }
        let mut extra = vec![0u8; hdr_len - 12];
        if !read_exact_or_eof(reader, &mut extra)? {
            return Ok(EmbeddedThumbnailOutcome::Absent);
        }
        let big_endian = match extra[0] {
            b'v' => false,
            b'V' => true,
            _ => return Ok(EmbeddedThumbnailOutcome::Absent),
        };
        (true, 8usize, big_endian)
    } else {
        let ptr_size = match hdr[7] {
            b'_' => 4usize,
            b'-' => 8usize,
            _ => return Ok(EmbeddedThumbnailOutcome::Absent),
        };
        let big_endian = match hdr[8] {
            b'v' => false,
            b'V' => true,
            _ => return Ok(EmbeddedThumbnailOutcome::Absent),
        };
        (false, ptr_size, big_endian)
    };

    let mut skip_hdr = [0u8; 16]; // legacy: ptr_size (4 or 8) + sdna_index (4) + count (4)
    let skip_hdr_len = ptr_size + 8;
    for _ in 0..16 {
        let mut code = [0u8; 4];
        if !read_exact_or_eof(reader, &mut code)? {
            break;
        }
        let size: u64 = if large_bhead {
            // BHeadLarge (32 bytes): code[4] + sdna_nr(i32) + old(u64) + len(i64) + nr(i64)
            let mut prefix = [0u8; 12]; // sdna_nr (4) + old (8)
            if !read_exact_or_eof(reader, &mut prefix)? {
                break;
            }
            let Some(len_u64) = read_u64_endian(reader, big_endian)? else {
                break;
            };
            let Some(_nr) = read_u64_endian(reader, big_endian)? else {
                break;
            };
            len_u64
        } else {
            let Some(size_u32) = read_u32_endian(reader, big_endian)? else {
                break;
            };
            if !read_exact_or_eof(reader, &mut skip_hdr[..skip_hdr_len])? {
                break;
            }
            size_u32 as u64
        };
        if &code == b"TEST" {
            if size < 8 || size > MAX_EMBEDDED_IMAGE_BYTES as u64 {
                return Ok(EmbeddedThumbnailOutcome::Absent);
            }
            let (Some(width), Some(height)) = (
                read_u32_endian(reader, big_endian)?,
                read_u32_endian(reader, big_endian)?,
            ) else {
                return Ok(EmbeddedThumbnailOutcome::Absent);
            };
            if width == 0 || height == 0 || width > 2048 || height > 2048 {
                return Ok(EmbeddedThumbnailOutcome::Absent);
            }
            let Some(pixel_bytes) = (width as usize)
                .checked_mul(height as usize)
                .and_then(|pixels| pixels.checked_mul(4))
            else {
                return Ok(EmbeddedThumbnailOutcome::Absent);
            };
            if 8usize.saturating_add(pixel_bytes) > (size as usize) {
                return Ok(EmbeddedThumbnailOutcome::Absent);
            }
            let mut raw = vec![0u8; pixel_bytes];
            if !read_exact_or_eof(reader, &mut raw)? {
                return Ok(EmbeddedThumbnailOutcome::Absent);
            }
            // Blender stores `TEST` thumbnail rows bottom-to-top; flip vertically.
            let row_bytes = (width as usize) * 4;
            let mut flipped = vec![0u8; pixel_bytes];
            for y in 0..(height as usize) {
                let src_y = (height as usize) - 1 - y;
                flipped[y * row_bytes..(y + 1) * row_bytes]
                    .copy_from_slice(&raw[src_y * row_bytes..(src_y + 1) * row_bytes]);
            }
            return Ok(EmbeddedThumbnailOutcome::Image(DecodedImage::from_rgba(
                flipped, width, height,
            )));
        }
        if &code == b"ENDB" || &code == b"DNA1" || size > 4 * 1024 * 1024 {
            break;
        }
        let copied = map_eof_to_none(io::copy(&mut reader.by_ref().take(size), &mut io::sink()))?;
        if copied != Some(size) {
            break;
        }
    }

    Ok(EmbeddedThumbnailOutcome::Absent)
}

// ============================================================================
// 7. PNG Chunk-Bounded Stream Helpers + CLO3D (.zprj/.zpac/.zacs/.zfab) + .skp
// ============================================================================

fn slice_png_chunks(bytes: &[u8]) -> Option<&[u8]> {
    if bytes.len() < 8 || bytes[..8] != PNG_SIGNATURE {
        return None;
    }
    let mut pos = 8usize;
    while pos + 12 <= bytes.len() {
        let len = u32::from_be_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]])
            as usize;
        let chunk_type = &bytes[pos + 4..pos + 8];
        let next = pos.checked_add(12)?.checked_add(len)?;
        if next > bytes.len() || next > MAX_EMBEDDED_IMAGE_BYTES {
            return None;
        }
        pos = next;
        if chunk_type == b"IEND" {
            return Some(&bytes[..pos]);
        }
    }
    None
}

fn read_png_at_offset(
    file: &mut File,
    offset: u64,
    max_bytes: usize,
) -> anyhow::Result<Option<Vec<u8>>> {
    file.seek(SeekFrom::Start(offset))?;
    let mut sig = [0u8; 8];
    if !read_exact_or_eof(file, &mut sig)? || sig != PNG_SIGNATURE {
        return Ok(None);
    }
    let mut out = Vec::with_capacity(32 * 1024);
    out.extend_from_slice(&sig);

    let mut chunk_hdr = [0u8; 8];
    loop {
        if !read_exact_or_eof(file, &mut chunk_hdr)? {
            return Ok(None);
        }
        let len =
            u32::from_be_bytes([chunk_hdr[0], chunk_hdr[1], chunk_hdr[2], chunk_hdr[3]]) as usize;
        let chunk_type = [chunk_hdr[4], chunk_hdr[5], chunk_hdr[6], chunk_hdr[7]];
        let Some(next_total) = out
            .len()
            .checked_add(8)
            .and_then(|v| v.checked_add(len))
            .and_then(|v| v.checked_add(4))
        else {
            return Ok(None);
        };
        if next_total > max_bytes {
            return Ok(None);
        }
        out.extend_from_slice(&chunk_hdr);
        let data_start = out.len();
        out.resize(data_start + len + 4, 0);
        if !read_exact_or_eof(file, &mut out[data_start..])? {
            return Ok(None);
        }
        if &chunk_type == b"IEND" {
            return Ok(Some(out));
        }
    }
}

fn extract_clo3d(file: &mut File) -> anyhow::Result<EmbeddedThumbnailOutcome> {
    let head = read_up_to(file, 4096)?;
    if head.len() < 32 {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let marker_region = &head[..head.len().min(64)];
    let looks_clo = find_subsequence(marker_region, b"CLO").is_some()
        || find_subsequence(marker_region, b"ZPRJ").is_some()
        || find_subsequence(marker_region, b"ZPAC").is_some()
        || find_subsequence(marker_region, b"ZACS").is_some()
        || find_subsequence(marker_region, b"FAB").is_some();
    if !looks_clo {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let Some(png_pos) = find_subsequence(&head, &PNG_SIGNATURE) else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    let Some(png_bytes) = read_png_at_offset(file, png_pos as u64, MAX_EMBEDDED_IMAGE_BYTES)?
    else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    decode_image_bytes(&png_bytes)
}

fn extract_skp(file: &mut File) -> anyhow::Result<EmbeddedThumbnailOutcome> {
    let head = read_up_to(file, 8192)?;
    if head.len() < 32 {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    const SKETCHUP_UTF16LE: &[u8] = b"S\0k\0e\0t\0c\0h\0U\0p\0";
    let marker_region = &head[..head.len().min(128)];
    let looks_skp = head.starts_with(&[0xFF, 0xFE, 0xFF])
        || find_subsequence(marker_region, SKETCHUP_UTF16LE).is_some();
    if !looks_skp {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let Some(png_pos) = find_subsequence(&head, &PNG_SIGNATURE) else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    let Some(png_bytes) = read_png_at_offset(file, png_pos as u64, MAX_EMBEDDED_IMAGE_BYTES)?
    else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    decode_image_bytes(&png_bytes)
}

// ============================================================================
// 8. Cinema 4D (.c4d)
// ============================================================================

fn extract_c4d(file: &mut File, file_len: u64) -> anyhow::Result<EmbeddedThumbnailOutcome> {
    // Some C4D files place scene metadata strings before the length-prefixed JPEG preview
    // (typically within the first 8-16 KiB), so scan up to 32 KiB in a single bounded read.
    let head = read_up_to(file, 32 * 1024)?;
    if head.len() < 16 {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let looks_c4d = &head[0..4] == b"QC4D" || find_subsequence(&head[..16], b"C4D").is_some();
    if !looks_c4d {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let Some(soi_pos) = find_subsequence(&head, &[0xFF, 0xD8, 0xFF]) else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };

    // Fast path: 4-byte BE length immediately precedes the JPEG SOI marker.
    if soi_pos >= 4 {
        let prefixed_len = u32::from_be_bytes([
            head[soi_pos - 4],
            head[soi_pos - 3],
            head[soi_pos - 2],
            head[soi_pos - 1],
        ]) as usize;
        if prefixed_len >= 64
            && prefixed_len <= MAX_EMBEDDED_IMAGE_BYTES
            && (soi_pos as u64).saturating_add(prefixed_len as u64) <= file_len
        {
            file.seek(SeekFrom::Start(soi_pos as u64))?;
            let mut jpeg = vec![0u8; prefixed_len];
            if read_exact_or_eof(file, &mut jpeg)?
                && jpeg.len() >= 2
                && jpeg[jpeg.len() - 2] == 0xFF
                && jpeg[jpeg.len() - 1] == 0xD9
            {
                if let EmbeddedThumbnailOutcome::Image(img) = decode_image_bytes(&jpeg)? {
                    return Ok(EmbeddedThumbnailOutcome::Image(img));
                }
            }
        }
    }

    // Fallback: bounded read from SOI and scan to JPEG EOI (FF D9).
    file.seek(SeekFrom::Start(soi_pos as u64))?;
    let candidate = read_up_to(file, 512 * 1024)?;
    if let Some(jpeg_slice) = slice_jpeg_to_eoi(&candidate) {
        return decode_image_bytes(jpeg_slice);
    }
    decode_image_bytes(&candidate)
}

fn slice_jpeg_to_eoi(bytes: &[u8]) -> Option<&[u8]> {
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return None;
    }
    let mut i = 2usize;
    while i + 1 < bytes.len() {
        if bytes[i] != 0xFF {
            i += 1;
            continue;
        }
        while i < bytes.len() && bytes[i] == 0xFF {
            i += 1;
        }
        if i >= bytes.len() {
            return None;
        }
        let marker = bytes[i];
        i += 1;
        if marker == 0xD9 {
            return Some(&bytes[..i]);
        }
        if marker == 0x00 || (0xD0..=0xD8).contains(&marker) || marker == 0x01 {
            continue;
        }
        // Start of Scan: entropy-coded stream runs until unescaped FF D9.
        if marker == 0xDA {
            if i + 2 > bytes.len() {
                return None;
            }
            let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
            if seg_len < 2 || i + seg_len > bytes.len() {
                return None;
            }
            i += seg_len;
            while i + 1 < bytes.len() {
                if bytes[i] == 0xFF {
                    let next = bytes[i + 1];
                    if next == 0xD9 {
                        return Some(&bytes[..i + 2]);
                    }
                    if next == 0x00 || (0xD0..=0xD7).contains(&next) {
                        i += 2;
                        continue;
                    }
                    if next == 0xFF {
                        i += 1;
                        continue;
                    }
                    break;
                }
                i += 1;
            }
            continue;
        }
        if i + 2 > bytes.len() {
            return None;
        }
        let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
        if seg_len < 2 || i + seg_len > bytes.len() {
            return None;
        }
        i += seg_len;
    }
    None
}

// ============================================================================
// 9. Maya IFF Swatch (.swatch)
// ============================================================================

fn extract_maya_swatch(file: &mut File, file_len: u64) -> anyhow::Result<EmbeddedThumbnailOutcome> {
    if file_len < 32 || (file_len as usize) > MAX_SWATCH_FILE_BYTES {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let bytes = read_up_to(file, MAX_SWATCH_FILE_BYTES)?;
    if bytes.len() < 12 || &bytes[0..4] != b"FOR4" || &bytes[8..12] != b"CIMG" {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    let form_len = u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    let form_end = (8usize.saturating_add(form_len)).min(bytes.len());

    let mut width = 0u32;
    let mut height = 0u32;
    let mut flags = 0u32;
    let mut compression = 0u32;
    let mut has_tbhd = false;
    let mut rgba: Vec<u8> = Vec::new();
    let mut decoded_any_tile = false;

    let mut pos = 12usize;
    while pos + 8 <= form_end {
        let tag = &bytes[pos..pos + 4];
        let chunk_len = u32::from_be_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        let data_start = pos + 8;
        let Some(data_end) = data_start.checked_add(chunk_len) else {
            break;
        };
        if data_end > form_end {
            break;
        }
        let chunk_data = &bytes[data_start..data_end];

        if tag == b"TBHD" && chunk_data.len() >= 28 {
            width =
                u32::from_be_bytes([chunk_data[0], chunk_data[1], chunk_data[2], chunk_data[3]]);
            height =
                u32::from_be_bytes([chunk_data[4], chunk_data[5], chunk_data[6], chunk_data[7]]);
            flags = u32::from_be_bytes([
                chunk_data[16],
                chunk_data[17],
                chunk_data[18],
                chunk_data[19],
            ]);
            let bytes_per_channel = u16::from_be_bytes([chunk_data[20], chunk_data[21]]);
            compression = u32::from_be_bytes([
                chunk_data[24],
                chunk_data[25],
                chunk_data[26],
                chunk_data[27],
            ]);
            if width == 0
                || height == 0
                || width > 2048
                || height > 2048
                || bytes_per_channel != 0
                || !matches!(compression, 0 | 1)
            {
                return Ok(EmbeddedThumbnailOutcome::Absent);
            }
            let Some(buf_len) = (width as usize)
                .checked_mul(height as usize)
                .and_then(|p| p.checked_mul(4))
            else {
                return Ok(EmbeddedThumbnailOutcome::Absent);
            };
            rgba = vec![0u8; buf_len];
            // Default opaque alpha for RGB-only swatches.
            for px in rgba.chunks_exact_mut(4) {
                px[3] = 255;
            }
            has_tbhd = true;
        } else if tag == b"FOR4"
            && has_tbhd
            && chunk_data.len() >= 4
            && &chunk_data[0..4] == b"TBMP"
        {
            let has_rgb = (flags & 1) != 0;
            let has_alpha = (flags & 2) != 0;
            let channels = (if has_rgb { 3usize } else { 0 }) + (if has_alpha { 1 } else { 0 });
            if channels == 0 {
                return Ok(EmbeddedThumbnailOutcome::Absent);
            }

            let mut tpos = 4usize;
            while tpos + 8 <= chunk_data.len() {
                let ttag = &chunk_data[tpos..tpos + 4];
                let tlen = u32::from_be_bytes([
                    chunk_data[tpos + 4],
                    chunk_data[tpos + 5],
                    chunk_data[tpos + 6],
                    chunk_data[tpos + 7],
                ]) as usize;
                let tdata_start = tpos + 8;
                let Some(tdata_end) = tdata_start.checked_add(tlen) else {
                    break;
                };
                if tdata_end > chunk_data.len() {
                    break;
                }
                if (ttag == b"RGBA" || ttag == b"RGB ") && tlen >= 8 {
                    let td = &chunk_data[tdata_start..tdata_end];
                    let x1 = u16::from_be_bytes([td[0], td[1]]) as u32;
                    let y1 = u16::from_be_bytes([td[2], td[3]]) as u32;
                    let x2 = u16::from_be_bytes([td[4], td[5]]) as u32;
                    let y2 = u16::from_be_bytes([td[6], td[7]]) as u32;
                    if x1 <= x2 && y1 <= y2 && x2 < width && y2 < height {
                        let tw = (x2 - x1 + 1) as usize;
                        let th = (y2 - y1 + 1) as usize;
                        let tile_pixels = tw * th;
                        let pixel_data = &td[8..];
                        if compression == 0 {
                            if pixel_data.len() >= tile_pixels * channels {
                                for ty in 0..th {
                                    let dst_y = (height as usize) - 1 - ((y1 as usize) + ty);
                                    for tx in 0..tw {
                                        let src_i = (ty * tw + tx) * channels;
                                        let dst_i =
                                            (dst_y * (width as usize) + (x1 as usize) + tx) * 4;
                                        if has_alpha && has_rgb {
                                            rgba[dst_i] = pixel_data[src_i + 3];
                                            rgba[dst_i + 1] = pixel_data[src_i + 2];
                                            rgba[dst_i + 2] = pixel_data[src_i + 1];
                                            rgba[dst_i + 3] = pixel_data[src_i];
                                        } else if has_rgb {
                                            rgba[dst_i] = pixel_data[src_i + 2];
                                            rgba[dst_i + 1] = pixel_data[src_i + 1];
                                            rgba[dst_i + 2] = pixel_data[src_i];
                                            rgba[dst_i + 3] = 255;
                                        } else if has_alpha {
                                            let a = pixel_data[src_i];
                                            rgba[dst_i] = a;
                                            rgba[dst_i + 1] = a;
                                            rgba[dst_i + 2] = a;
                                            rgba[dst_i + 3] = 255;
                                        }
                                    }
                                }
                                decoded_any_tile = true;
                            }
                        } else if let Some(planes) =
                            decode_maya_iff_rle_planes(pixel_data, channels, tile_pixels)
                        {
                            // Plane order in Maya IFF RLE: A (if present), B, G, R.
                            for ty in 0..th {
                                let dst_y = (height as usize) - 1 - ((y1 as usize) + ty);
                                for tx in 0..tw {
                                    let p = ty * tw + tx;
                                    let dst_i = (dst_y * (width as usize) + (x1 as usize) + tx) * 4;
                                    if has_alpha && has_rgb {
                                        rgba[dst_i] = planes[3][p];
                                        rgba[dst_i + 1] = planes[2][p];
                                        rgba[dst_i + 2] = planes[1][p];
                                        rgba[dst_i + 3] = planes[0][p];
                                    } else if has_rgb {
                                        rgba[dst_i] = planes[2][p];
                                        rgba[dst_i + 1] = planes[1][p];
                                        rgba[dst_i + 2] = planes[0][p];
                                        rgba[dst_i + 3] = 255;
                                    } else if has_alpha {
                                        let a = planes[0][p];
                                        rgba[dst_i] = a;
                                        rgba[dst_i + 1] = a;
                                        rgba[dst_i + 2] = a;
                                        rgba[dst_i + 3] = 255;
                                    }
                                }
                            }
                            decoded_any_tile = true;
                        }
                    }
                }
                let padded = (tlen + 3) & !3;
                let Some(next_tpos) = tdata_start.checked_add(padded) else {
                    break;
                };
                tpos = next_tpos;
            }
        }

        let padded = (chunk_len + 3) & !3;
        let Some(next_pos) = data_start.checked_add(padded) else {
            break;
        };
        pos = next_pos;
    }

    if has_tbhd && decoded_any_tile {
        return Ok(EmbeddedThumbnailOutcome::Image(DecodedImage::from_rgba(
            rgba, width, height,
        )));
    }
    Ok(EmbeddedThumbnailOutcome::Absent)
}

fn decode_maya_iff_rle_planes(
    src: &[u8],
    channels: usize,
    pixels_per_plane: usize,
) -> Option<Vec<Vec<u8>>> {
    let mut planes = Vec::with_capacity(channels);
    let mut idx = 0usize;
    for _ in 0..channels {
        let mut plane = Vec::with_capacity(pixels_per_plane);
        while plane.len() < pixels_per_plane {
            let control = *src.get(idx)?;
            idx += 1;
            let count = ((control & 0x7F) as usize) + 1;
            if control & 0x80 != 0 {
                let value = *src.get(idx)?;
                idx += 1;
                let remaining = pixels_per_plane - plane.len();
                plane.resize(plane.len() + count.min(remaining), value);
            } else {
                let available = src.len().checked_sub(idx)?;
                if available < count {
                    return None;
                }
                let remaining = pixels_per_plane - plane.len();
                let take = count.min(remaining);
                plane.extend_from_slice(&src[idx..idx + take]);
                idx += count;
            }
        }
        planes.push(plane);
    }
    Some(planes)
}

// ============================================================================
// 10. ZIP Containers (.xmind, .pptx, .docx, .xlsx)
// ============================================================================

fn extract_zip_thumbnail(
    file: File,
    preferred_paths: &[&str],
) -> anyhow::Result<EmbeddedThumbnailOutcome> {
    let mut archive = match zip::ZipArchive::new(file) {
        Ok(archive) => archive,
        Err(zip::result::ZipError::Io(io_err)) if io_err.raw_os_error().is_some() => {
            return Err(io_err.into());
        }
        Err(_) => return Ok(EmbeddedThumbnailOutcome::Absent),
    };

    // Map matching candidate entry indices by preference order without reading
    // any entry bodies yet.
    let mut best_match: Option<(usize, usize)> = None;
    for index in 0..archive.len() {
        let Ok(entry) = archive.by_index_raw(index) else {
            continue;
        };
        let normalized_name = entry.name().replace('\\', "/").to_ascii_lowercase();
        if let Some(rank) = preferred_paths
            .iter()
            .position(|candidate| normalized_name == *candidate)
        {
            if entry.size() > 0 && entry.size() <= MAX_EMBEDDED_IMAGE_BYTES as u64 {
                if best_match.is_none_or(|(best_rank, _)| rank < best_rank) {
                    best_match = Some((rank, index));
                }
            }
        }
    }

    let Some((_, entry_index)) = best_match else {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    };
    let entry = match archive.by_index(entry_index) {
        Ok(entry) => entry,
        Err(zip::result::ZipError::Io(io_err)) if io_err.raw_os_error().is_some() => {
            return Err(io_err.into());
        }
        Err(_) => return Ok(EmbeddedThumbnailOutcome::Absent),
    };
    let mut payload = Vec::with_capacity((entry.size() as usize).min(64 * 1024));
    match entry
        .take((MAX_EMBEDDED_IMAGE_BYTES as u64) + 1)
        .read_to_end(&mut payload)
    {
        Ok(_) => {}
        Err(io_err) if io_err.raw_os_error().is_some() => return Err(io_err.into()),
        Err(_) => return Ok(EmbeddedThumbnailOutcome::Absent),
    }
    if payload.len() > MAX_EMBEDDED_IMAGE_BYTES {
        return Ok(EmbeddedThumbnailOutcome::Absent);
    }
    decode_image_bytes(&payload)
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use flate2::write::GzEncoder;
    use flate2::Compression;
    use image::{ImageFormat, Rgba, RgbaImage};

    use super::*;

    fn make_png(w: u32, h: u32, rgba: [u8; 4]) -> Vec<u8> {
        let img = RgbaImage::from_pixel(w, h, Rgba(rgba));
        let mut cursor = Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(img)
            .write_to(&mut cursor, ImageFormat::Png)
            .unwrap();
        cursor.into_inner()
    }

    fn make_jpeg(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        let img = image::RgbImage::from_pixel(w, h, image::Rgb(rgb));
        let mut cursor = Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(img)
            .write_to(&mut cursor, ImageFormat::Jpeg)
            .unwrap();
        cursor.into_inner()
    }

    fn make_dib_24bpp(w: u32, h: u32, bgr: [u8; 3]) -> Vec<u8> {
        let row_stride = ((w * 3) + 3) & !3;
        let pixel_size = row_stride * h;
        let mut dib = Vec::with_capacity(40 + pixel_size as usize);
        dib.extend_from_slice(&40u32.to_le_bytes()); // biSize
        dib.extend_from_slice(&(w as i32).to_le_bytes());
        dib.extend_from_slice(&(h as i32).to_le_bytes());
        dib.extend_from_slice(&1u16.to_le_bytes()); // planes
        dib.extend_from_slice(&24u16.to_le_bytes()); // bpp
        dib.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB
        dib.extend_from_slice(&pixel_size.to_le_bytes());
        dib.extend_from_slice(&0i32.to_le_bytes());
        dib.extend_from_slice(&0i32.to_le_bytes());
        dib.extend_from_slice(&0u32.to_le_bytes());
        dib.extend_from_slice(&0u32.to_le_bytes());
        for _ in 0..h {
            for _ in 0..w {
                dib.extend_from_slice(&bgr);
            }
            for _ in 0..(row_stride - w * 3) {
                dib.push(0);
            }
        }
        dib
    }

    fn make_wmf_with_stretchdib(dib: &[u8]) -> Vec<u8> {
        let mut rec = Vec::with_capacity(28 + dib.len() + 2);
        let rec_bytes = (28 + dib.len() + 1) & !1;
        let rec_words = (rec_bytes / 2) as u32;
        rec.extend_from_slice(&rec_words.to_le_bytes());
        rec.extend_from_slice(&0x0F43u16.to_le_bytes()); // META_STRETCHDIB
        rec.extend_from_slice(&[0u8; 22]); // ROP + colorUsage + src/dst rects
        rec.extend_from_slice(dib);
        if rec.len() < rec_bytes {
            rec.push(0);
        }

        let mut eof_rec = Vec::new();
        eof_rec.extend_from_slice(&3u32.to_le_bytes());
        eof_rec.extend_from_slice(&0u16.to_le_bytes());

        let total_words = ((18 + rec.len() + eof_rec.len()) / 2) as u32;
        let mut wmf = Vec::new();
        wmf.extend_from_slice(&1u16.to_le_bytes()); // mtType = memory
        wmf.extend_from_slice(&9u16.to_le_bytes()); // mtHeaderSize = 9 words
        wmf.extend_from_slice(&0x0300u16.to_le_bytes());
        wmf.extend_from_slice(&total_words.to_le_bytes());
        wmf.extend_from_slice(&0u16.to_le_bytes());
        wmf.extend_from_slice(&rec_words.to_le_bytes());
        wmf.extend_from_slice(&0u16.to_le_bytes());
        wmf.extend_from_slice(&rec);
        wmf.extend_from_slice(&eof_rec);
        wmf
    }

    /// Build a minimal valid CFBF v3 file (512B sectors) holding one regular
    /// stream (>= 4096 bytes) so both `.max` and `.rfa` CFBF parsing are tested
    /// end-to-end.
    fn make_cfbf_single_stream(stream_name: &str, payload: &[u8]) -> Vec<u8> {
        let sector_size = 512usize;
        // Pad stream >= 4096 bytes so it sits in regular FAT sectors.
        let padded_len = payload.len().max(4096);
        let stream_sectors = padded_len.div_ceil(sector_size);
        // Layout:
        //   Sector 0: FAT
        //   Sector 1: Directory
        //   Sectors 2..(2 + stream_sectors): stream data
        let mut file = vec![0u8; (1 + 2 + stream_sectors) * sector_size];
        // Header (bytes 0..512)
        file[0..8].copy_from_slice(&CFBF_MAGIC);
        file[24..26].copy_from_slice(&0x003Eu16.to_le_bytes()); // minor
        file[26..28].copy_from_slice(&3u16.to_le_bytes()); // major v3
        file[28..30].copy_from_slice(&0xFFFEu16.to_le_bytes()); // byte order
        file[30..32].copy_from_slice(&9u16.to_le_bytes()); // 512B sectors
        file[32..34].copy_from_slice(&6u16.to_le_bytes()); // 64B mini
        file[44..48].copy_from_slice(&1u32.to_le_bytes()); // 1 FAT sector
        file[48..52].copy_from_slice(&1u32.to_le_bytes()); // dir at sector 1
        file[56..60].copy_from_slice(&4096u32.to_le_bytes()); // mini cutoff
        file[60..64].copy_from_slice(&CFBF_ENDOFCHAIN.to_le_bytes());
        file[68..72].copy_from_slice(&CFBF_ENDOFCHAIN.to_le_bytes());
        for i in 0..109 {
            let off = 76 + i * 4;
            let val = if i == 0 { 0u32 } else { CFBF_FREESECT };
            file[off..off + 4].copy_from_slice(&val.to_le_bytes());
        }

        // Sector 0: FAT
        let fat_base = sector_size;
        for i in 0..(sector_size / 4) {
            let val = if i == 0 {
                0xFFFF_FFFDu32 // FATSECT
            } else if i == 1 {
                CFBF_ENDOFCHAIN // dir
            } else if i >= 2 && i < 2 + stream_sectors {
                if i + 1 < 2 + stream_sectors {
                    (i + 1) as u32
                } else {
                    CFBF_ENDOFCHAIN
                }
            } else {
                CFBF_FREESECT
            };
            file[fat_base + i * 4..fat_base + i * 4 + 4].copy_from_slice(&val.to_le_bytes());
        }

        // Sector 1: Directory (entry 0 = Root Entry, entry 1 = stream_name)
        let dir_base = 2 * sector_size;
        let write_dir_entry =
            |buf: &mut [u8], name: &str, entry_type: u8, start: u32, size: u32| {
                let mut u16s: Vec<u16> = name.encode_utf16().collect();
                u16s.push(0);
                for (idx, code) in u16s.iter().enumerate() {
                    buf[idx * 2..idx * 2 + 2].copy_from_slice(&code.to_le_bytes());
                }
                buf[64..66].copy_from_slice(&((u16s.len() * 2) as u16).to_le_bytes());
                buf[66] = entry_type;
                buf[116..120].copy_from_slice(&start.to_le_bytes());
                buf[120..124].copy_from_slice(&size.to_le_bytes());
            };
        write_dir_entry(
            &mut file[dir_base..dir_base + 128],
            "Root Entry",
            5,
            CFBF_ENDOFCHAIN,
            0,
        );
        write_dir_entry(
            &mut file[dir_base + 128..dir_base + 256],
            stream_name,
            2,
            2,
            padded_len as u32,
        );

        // Sectors 2..: stream bytes
        let data_base = 3 * sector_size;
        file[data_base..data_base + payload.len()].copy_from_slice(payload);
        file
    }

    fn make_ole_summary_stream(cf_id: u32, cf_payload: &[u8]) -> Vec<u8> {
        let mut s = vec![0u8; 48];
        s[0..2].copy_from_slice(&0xFFFEu16.to_le_bytes());
        s[24..28].copy_from_slice(&1u32.to_le_bytes()); // 1 section
        s[44..48].copy_from_slice(&48u32.to_le_bytes()); // section offset = 48

        // Section at offset 48:
        //   +0: section_size
        //   +4: prop_count = 1
        //   +8: pid = 17, rel_offset = 16
        //   +16: vt = 71 (VT_CF), clip_size = 4 + 4 + payload.len(), fmt_tag = -1, cf_id, payload
        let clip_size = (8 + cf_payload.len()) as u32;
        let section_size = (16 + 8 + clip_size) as u32;
        s.extend_from_slice(&section_size.to_le_bytes());
        s.extend_from_slice(&1u32.to_le_bytes());
        s.extend_from_slice(&17u32.to_le_bytes());
        s.extend_from_slice(&16u32.to_le_bytes());
        s.extend_from_slice(&71u32.to_le_bytes()); // VT_CF
        s.extend_from_slice(&clip_size.to_le_bytes());
        s.extend_from_slice(&(-1i32).to_le_bytes());
        s.extend_from_slice(&cf_id.to_le_bytes());
        s.extend_from_slice(cf_payload);
        s
    }

    fn write_fstring(buf: &mut Vec<u8>, s: &str) {
        if s.is_empty() {
            buf.extend_from_slice(&0i32.to_le_bytes());
            return;
        }
        let len = (s.len() + 1) as i32;
        buf.extend_from_slice(&len.to_le_bytes());
        buf.extend_from_slice(s.as_bytes());
        buf.push(0);
    }

    fn make_uasset(
        legacy_ver: i32,
        ue4_ver: i32,
        ue5_ver: i32,
        img: Option<(i32, i32, &[u8])>,
    ) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(&0x9E2A_83C1u32.to_le_bytes());
        buf.extend_from_slice(&legacy_ver.to_le_bytes());
        buf.extend_from_slice(&0i32.to_le_bytes()); // legacy_ue3
        buf.extend_from_slice(&ue4_ver.to_le_bytes());
        if legacy_ver <= -8 {
            buf.extend_from_slice(&ue5_ver.to_le_bytes());
        }
        buf.extend_from_slice(&0i32.to_le_bytes()); // licensee
        if legacy_ver <= -9 {
            buf.extend_from_slice(&[0u8; 20]); // SavedHash
            buf.extend_from_slice(&1024i32.to_le_bytes()); // TotalHeaderSize
        }
        buf.extend_from_slice(&1i32.to_le_bytes()); // 1 custom version
        buf.extend_from_slice(&[0xAAu8; 20]); // GUID + version
        if legacy_ver > -9 {
            buf.extend_from_slice(&1024i32.to_le_bytes()); // TotalHeaderSize
        }
        write_fstring(&mut buf, "None");
        buf.extend_from_slice(&0u32.to_le_bytes()); // package flags
        buf.extend_from_slice(&[0u8; 8]); // name count/offset
        if ue5_ver >= 1008 {
            buf.extend_from_slice(&[0u8; 8]); // soft object paths
        }
        if ue4_ver >= 516 {
            write_fstring(&mut buf, "LOC");
        }
        if ue4_ver >= 459 {
            buf.extend_from_slice(&[0u8; 8]); // gatherable text
        }
        buf.extend_from_slice(&[0u8; 16]); // export/import
        if ue5_ver >= 1017 {
            buf.extend_from_slice(&[0u8; 16]); // cell export/import
        }
        if ue5_ver >= 1014 {
            buf.extend_from_slice(&[0u8; 4]); // meta data offset
        }
        buf.extend_from_slice(&0i32.to_le_bytes()); // depends offset
        if ue4_ver >= 384 {
            buf.extend_from_slice(&[0u8; 8]); // soft pkg refs
        }
        if ue4_ver >= 510 {
            buf.extend_from_slice(&0i32.to_le_bytes()); // searchable names
        }
        let thumb_table_field_pos = buf.len();
        buf.extend_from_slice(&0i32.to_le_bytes()); // placeholder ThumbnailTableOffset

        if let Some((w, h, bytes)) = img {
            let img_offset = buf.len() as i32;
            buf.extend_from_slice(&w.to_le_bytes());
            buf.extend_from_slice(&h.to_le_bytes());
            buf.extend_from_slice(&(bytes.len() as i32).to_le_bytes());
            buf.extend_from_slice(bytes);

            let table_offset = buf.len() as i32;
            buf[thumb_table_field_pos..thumb_table_field_pos + 4]
                .copy_from_slice(&table_offset.to_le_bytes());
            buf.extend_from_slice(&1i32.to_le_bytes()); // 1 thumbnail
            write_fstring(&mut buf, "Texture2D");
            write_fstring(&mut buf, "/Game/T_Test.T_Test");
            buf.extend_from_slice(&img_offset.to_le_bytes());
        }
        buf
    }

    #[test]
    fn extracts_rdc_thumbnail_and_handles_absent_rdc() {
        let dir = tempfile::tempdir().unwrap();
        let jpeg = make_jpeg(32, 16, [220, 40, 20]);
        let mut rdc = vec![0u8; 40];
        rdc[0..8].copy_from_slice(b"RDOC\0\0\0\0");
        rdc[8..12].copy_from_slice(&0x102u32.to_le_bytes());
        rdc[32..34].copy_from_slice(&32u16.to_le_bytes());
        rdc[34..36].copy_from_slice(&16u16.to_le_bytes());
        rdc[36..40].copy_from_slice(&(jpeg.len() as u32).to_le_bytes());
        rdc.extend_from_slice(&jpeg);
        rdc.extend_from_slice(&[0xEE; 128]); // trailing capture data ignored

        let ok_path = dir.path().join("capture.rdc");
        std::fs::write(&ok_path, &rdc).unwrap();
        let EmbeddedThumbnailOutcome::Image(img) =
            extract_embedded_thumbnail(&ok_path, ".rdc").unwrap()
        else {
            panic!("expected embedded rdc image");
        };
        assert_eq!((img.width, img.height), (32, 16));

        // Zero-length thumbnail -> Absent
        let mut empty_rdc = vec![0u8; 40];
        empty_rdc[0..8].copy_from_slice(b"RDOC\0\0\0\0");
        empty_rdc[8..12].copy_from_slice(&0x102u32.to_le_bytes());
        let absent_path = dir.path().join("empty_thumb.rdc");
        std::fs::write(&absent_path, &empty_rdc).unwrap();
        assert!(matches!(
            extract_embedded_thumbnail(&absent_path, ".rdc").unwrap(),
            EmbeddedThumbnailOutcome::Absent
        ));
    }

    #[test]
    fn extracts_ue4_ue50_and_ue55_uasset_thumbnails_and_handles_absent() {
        let dir = tempfile::tempdir().unwrap();
        let png = make_png(24, 24, [10, 180, 90, 255]);
        let jpg = make_jpeg(40, 20, [80, 120, 240]);

        // UE4 (-7) PNG
        let p_ue4 = dir.path().join("ue4.uasset");
        std::fs::write(&p_ue4, make_uasset(-7, 522, 0, Some((24, 24, &png)))).unwrap();
        let EmbeddedThumbnailOutcome::Image(img4) =
            extract_embedded_thumbnail(&p_ue4, ".uasset").unwrap()
        else {
            panic!("expected UE4 uasset thumbnail");
        };
        assert_eq!((img4.width, img4.height), (24, 24));

        // UE5.0 (-8) JPEG with negative height
        let p_ue5 = dir.path().join("ue5.uasset");
        std::fs::write(&p_ue5, make_uasset(-8, 522, 1009, Some((40, -20, &jpg)))).unwrap();
        let EmbeddedThumbnailOutcome::Image(img5) =
            extract_embedded_thumbnail(&p_ue5, ".uasset").unwrap()
        else {
            panic!("expected UE5.0 uasset thumbnail");
        };
        assert_eq!((img5.width, img5.height), (40, 20));

        // UE5.5/5.6 (-9, ue5=1018) PNG
        let p_ue56 = dir.path().join("ue56.umap");
        std::fs::write(&p_ue56, make_uasset(-9, 522, 1018, Some((24, 24, &png)))).unwrap();
        let EmbeddedThumbnailOutcome::Image(img56) =
            extract_embedded_thumbnail(&p_ue56, ".umap").unwrap()
        else {
            panic!("expected UE5.6 umap thumbnail");
        };
        assert_eq!((img56.width, img56.height), (24, 24));

        // Missing thumbnail table -> Absent
        let p_absent = dir.path().join("no_thumb.uasset");
        std::fs::write(&p_absent, make_uasset(-9, 522, 1018, None)).unwrap();
        assert!(matches!(
            extract_embedded_thumbnail(&p_absent, ".uasset").unwrap(),
            EmbeddedThumbnailOutcome::Absent
        ));
    }

    #[test]
    fn extracts_max_wmf_and_dib_and_revit_png_from_cfbf() {
        let dir = tempfile::tempdir().unwrap();

        // .max with CF_METAFILEPICT wrapping WMF META_STRETCHDIB
        let dib = make_dib_24bpp(16, 8, [0, 128, 255]);
        let wmf = make_wmf_with_stretchdib(&dib);
        let mut metafilepict = vec![0u8; 8];
        metafilepict.extend_from_slice(&wmf);
        let summary_wmf = make_ole_summary_stream(3, &metafilepict);
        let max_wmf_path = dir.path().join("scene_wmf.max");
        std::fs::write(
            &max_wmf_path,
            make_cfbf_single_stream("\u{0005}SummaryInformation", &summary_wmf),
        )
        .unwrap();
        let EmbeddedThumbnailOutcome::Image(img) =
            extract_embedded_thumbnail(&max_wmf_path, ".max").unwrap()
        else {
            panic!("expected .max WMF thumbnail");
        };
        assert_eq!((img.width, img.height), (16, 8));

        // .max with direct CF_DIB
        let summary_dib = make_ole_summary_stream(8, &dib);
        let max_dib_path = dir.path().join("scene_dib.max");
        std::fs::write(
            &max_dib_path,
            make_cfbf_single_stream("\u{0005}SummaryInformation", &summary_dib),
        )
        .unwrap();
        let EmbeddedThumbnailOutcome::Image(img2) =
            extract_embedded_thumbnail(&max_dib_path, ".max").unwrap()
        else {
            panic!("expected .max DIB thumbnail");
        };
        assert_eq!((img2.width, img2.height), (16, 8));

        // .rfa with RevitPreview4.0 stream
        let mut revit_stream = vec![0x11u8; 259];
        revit_stream.extend_from_slice(&make_png(20, 12, [40, 200, 240, 255]));
        revit_stream.extend_from_slice(&[0xFF; 32]);
        let rfa_path = dir.path().join("chair.rfa");
        std::fs::write(
            &rfa_path,
            make_cfbf_single_stream("RevitPreview4.0", &revit_stream),
        )
        .unwrap();
        let EmbeddedThumbnailOutcome::Image(img3) =
            extract_embedded_thumbnail(&rfa_path, ".rfa").unwrap()
        else {
            panic!("expected .rfa RevitPreview4.0 thumbnail");
        };
        assert_eq!((img3.width, img3.height), (20, 12));
    }

    #[test]
    fn extracts_dwg_png_dib_wmf_and_handles_header_only() {
        let dir = tempfile::tempdir().unwrap();
        let build_dwg = |code: u8, payload: &[u8]| {
            let mut dwg = vec![0u8; 64];
            dwg[0..6].copy_from_slice(b"AC1032");
            dwg[13..17].copy_from_slice(&64u32.to_le_bytes()); // image_seeker = 64
            dwg.extend_from_slice(&DWG_SENTINEL);
            dwg.extend_from_slice(&0u32.to_le_bytes()); // overall size
            dwg.push(1); // 1 record
            let data_start = (64 + 21 + 9) as u32;
            dwg.push(code);
            dwg.extend_from_slice(&data_start.to_le_bytes());
            dwg.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            dwg.extend_from_slice(payload);
            dwg
        };

        let png_path = dir.path().join("plan_png.dwg");
        std::fs::write(&png_path, build_dwg(6, &make_png(18, 14, [1, 2, 3, 255]))).unwrap();
        let EmbeddedThumbnailOutcome::Image(i1) =
            extract_embedded_thumbnail(&png_path, ".dwg").unwrap()
        else {
            panic!("expected dwg png");
        };
        assert_eq!((i1.width, i1.height), (18, 14));

        let dib = make_dib_24bpp(12, 10, [10, 20, 30]);
        let dib_path = dir.path().join("plan_dib.dwg");
        std::fs::write(&dib_path, build_dwg(2, &dib)).unwrap();
        let EmbeddedThumbnailOutcome::Image(i2) =
            extract_embedded_thumbnail(&dib_path, ".dwg").unwrap()
        else {
            panic!("expected dwg dib");
        };
        assert_eq!((i2.width, i2.height), (12, 10));

        let wmf = make_wmf_with_stretchdib(&dib);
        let wmf_path = dir.path().join("plan_wmf.dwg");
        std::fs::write(&wmf_path, build_dwg(3, &wmf)).unwrap();
        let EmbeddedThumbnailOutcome::Image(i3) =
            extract_embedded_thumbnail(&wmf_path, ".dwg").unwrap()
        else {
            panic!("expected dwg wmf");
        };
        assert_eq!((i3.width, i3.height), (12, 10));

        let hdr_only = dir.path().join("hdr_only.dwg");
        std::fs::write(&hdr_only, build_dwg(1, &[0u8; 16])).unwrap();
        assert!(matches!(
            extract_embedded_thumbnail(&hdr_only, ".dwg").unwrap(),
            EmbeddedThumbnailOutcome::Absent
        ));
    }

    #[test]
    fn extracts_blend_raw_and_gzip_with_vertical_flip_and_skips_zstd() {
        let dir = tempfile::tempdir().unwrap();
        let mut blend = Vec::new();
        blend.extend_from_slice(b"BLENDER-v304"); // 64-bit little-endian
                                                  // REND block (size 8)
        blend.extend_from_slice(b"REND");
        blend.extend_from_slice(&8u32.to_le_bytes());
        blend.extend_from_slice(&[0u8; 16]); // old_addr(8) + sdna(4) + count(4)
        blend.extend_from_slice(&[0u8; 8]);
        // TEST block: 2x2 RGBA bottom-up (bottom row red, top row blue)
        let mut test_payload = Vec::new();
        test_payload.extend_from_slice(&2u32.to_le_bytes());
        test_payload.extend_from_slice(&2u32.to_le_bytes());
        // y=0 (bottom): red
        test_payload.extend_from_slice(&[255, 0, 0, 255, 255, 0, 0, 255]);
        // y=1 (top): blue
        test_payload.extend_from_slice(&[0, 0, 255, 255, 0, 0, 255, 255]);
        blend.extend_from_slice(b"TEST");
        blend.extend_from_slice(&(test_payload.len() as u32).to_le_bytes());
        blend.extend_from_slice(&[0u8; 16]);
        blend.extend_from_slice(&test_payload);

        // Raw .blend
        let raw_path = dir.path().join("raw.blend");
        std::fs::write(&raw_path, &blend).unwrap();
        let EmbeddedThumbnailOutcome::Image(img) =
            extract_embedded_thumbnail(&raw_path, ".blend").unwrap()
        else {
            panic!("expected raw blend thumbnail");
        };
        assert_eq!((img.width, img.height), (2, 2));
        // Top row after vertical flip must be blue, bottom row red.
        assert_eq!(&img.rgba[0..4], &[0, 0, 255, 255]);
        assert_eq!(&img.rgba[8..12], &[255, 0, 0, 255]);

        // Gzip-compressed .blend
        let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
        gz.write_all(&blend).unwrap();
        let gz_bytes = gz.finish().unwrap();
        let gz_path = dir.path().join("gz.blend");
        std::fs::write(&gz_path, &gz_bytes).unwrap();
        let EmbeddedThumbnailOutcome::Image(img_gz) =
            extract_embedded_thumbnail(&gz_path, ".blend").unwrap()
        else {
            panic!("expected gzip blend thumbnail");
        };
        assert_eq!(img_gz.rgba, img.rgba);

        // ZSTD magic -> clean Absent
        let zstd_path = dir.path().join("zstd.blend");
        std::fs::write(
            &zstd_path,
            &[0x28, 0xB5, 0x2F, 0xFD, 0, 0, 0, 0, 0, 0, 0, 0],
        )
        .unwrap();
        assert!(matches!(
            extract_embedded_thumbnail(&zstd_path, ".blend").unwrap(),
            EmbeddedThumbnailOutcome::Absent
        ));
    }

    #[test]
    fn extracts_clo3d_skp_and_c4d_stopping_at_embedded_image_end() {
        let dir = tempfile::tempdir().unwrap();
        let png = make_png(22, 18, [120, 40, 200, 255]);

        let mut zprj = b" ZPRJ       CLO ".to_vec();
        zprj.resize(150, 0);
        zprj.extend_from_slice(&png);
        zprj.extend_from_slice(&[0xDE, 0xAD, 0xBE, 0xEF]); // trailing body ignored
        let zprj_path = dir.path().join("garment.zprj");
        std::fs::write(&zprj_path, &zprj).unwrap();
        let EmbeddedThumbnailOutcome::Image(i_clo) =
            extract_embedded_thumbnail(&zprj_path, ".zprj").unwrap()
        else {
            panic!("expected zprj thumbnail");
        };
        assert_eq!((i_clo.width, i_clo.height), (22, 18));

        let mut skp = vec![0xFF, 0xFE, 0xFF, 0x0E];
        skp.extend_from_slice(b"S\0k\0e\0t\0c\0h\0U\0p\0");
        skp.resize(2020, 0);
        skp.extend_from_slice(&png);
        skp.extend_from_slice(&[0x42; 64]);
        let skp_path = dir.path().join("house.skp");
        std::fs::write(&skp_path, &skp).unwrap();
        let EmbeddedThumbnailOutcome::Image(i_skp) =
            extract_embedded_thumbnail(&skp_path, ".skp").unwrap()
        else {
            panic!("expected skp thumbnail");
        };
        assert_eq!((i_skp.width, i_skp.height), (22, 18));

        let jpg = make_jpeg(28, 14, [200, 150, 50]);
        let mut c4d = b"QC4D".to_vec();
        c4d.resize(41, 0);
        c4d.extend_from_slice(&(jpg.len() as u32).to_be_bytes());
        c4d.extend_from_slice(&jpg);
        c4d.extend_from_slice(&[0x99; 64]);
        let c4d_path = dir.path().join("scene.c4d");
        std::fs::write(&c4d_path, &c4d).unwrap();
        let EmbeddedThumbnailOutcome::Image(i_c4d) =
            extract_embedded_thumbnail(&c4d_path, ".c4d").unwrap()
        else {
            panic!("expected c4d thumbnail");
        };
        assert_eq!((i_c4d.width, i_c4d.height), (28, 14));
    }

    #[test]
    fn extracts_maya_swatch_uncompressed_and_rle() {
        let dir = tempfile::tempdir().unwrap();
        let build_swatch = |compression: u32, tile_payload: &[u8]| {
            let mut tbhd = Vec::new();
            tbhd.extend_from_slice(&2u32.to_be_bytes()); // w=2
            tbhd.extend_from_slice(&2u32.to_be_bytes()); // h=2
            tbhd.extend_from_slice(&1u32.to_be_bytes()); // prnum
            tbhd.extend_from_slice(&1u32.to_be_bytes()); // prden
            tbhd.extend_from_slice(&3u32.to_be_bytes()); // flags: RGB + Alpha
            tbhd.extend_from_slice(&0u16.to_be_bytes()); // 8-bit
            tbhd.extend_from_slice(&1u16.to_be_bytes()); // 1 tile
            tbhd.extend_from_slice(&compression.to_be_bytes());

            let mut tile = Vec::new();
            tile.extend_from_slice(&0u16.to_be_bytes()); // x1
            tile.extend_from_slice(&0u16.to_be_bytes()); // y1
            tile.extend_from_slice(&1u16.to_be_bytes()); // x2
            tile.extend_from_slice(&1u16.to_be_bytes()); // y2
            tile.extend_from_slice(tile_payload);

            let mut tbmp = b"TBMP".to_vec();
            tbmp.extend_from_slice(b"RGBA");
            tbmp.extend_from_slice(&(tile.len() as u32).to_be_bytes());
            tbmp.extend_from_slice(&tile);
            while tbmp.len() % 4 != 0 {
                tbmp.push(0);
            }

            let mut body = b"CIMG".to_vec();
            body.extend_from_slice(b"TBHD");
            body.extend_from_slice(&(tbhd.len() as u32).to_be_bytes());
            body.extend_from_slice(&tbhd);
            body.extend_from_slice(b"FOR4");
            body.extend_from_slice(&(tbmp.len() as u32).to_be_bytes());
            body.extend_from_slice(&tbmp);

            let mut file = b"FOR4".to_vec();
            file.extend_from_slice(&(body.len() as u32).to_be_bytes());
            file.extend_from_slice(&body);
            file
        };

        // Uncompressed ABGR bottom-up: y=0 (bottom) = green, y=1 (top) = red
        let raw_pixels = [
            255, 0, 255, 0, 255, 0, 255, 0, // y=0 ABGR -> G=255
            255, 0, 0, 255, 255, 0, 0, 255, // y=1 ABGR -> R=255
        ];
        let p_raw = dir.path().join("mat.swatch");
        std::fs::write(&p_raw, build_swatch(0, &raw_pixels)).unwrap();
        let EmbeddedThumbnailOutcome::Image(img) =
            extract_embedded_thumbnail(&p_raw, ".swatch").unwrap()
        else {
            panic!("expected uncompressed swatch");
        };
        assert_eq!((img.width, img.height), (2, 2));
        assert_eq!(&img.rgba[0..4], &[255, 0, 0, 255]); // top row = red
        assert_eq!(&img.rgba[8..12], &[0, 255, 0, 255]); // bottom row = green

        // RLE plane-by-plane (A, B, G, R): 4 pixels each
        let rle_pixels = [
            0x83, 255, // A: repeat 255 x4
            0x83, 0, // B: repeat 0 x4
            0x03, 255, 255, 0, 0, // G: bottom 255, top 0
            0x03, 0, 0, 255, 255, // R: bottom 0, top 255
        ];
        let p_rle = dir.path().join("mat_rle.swatch");
        std::fs::write(&p_rle, build_swatch(1, &rle_pixels)).unwrap();
        let EmbeddedThumbnailOutcome::Image(img_rle) =
            extract_embedded_thumbnail(&p_rle, ".swatch").unwrap()
        else {
            panic!("expected rle swatch");
        };
        assert_eq!(img_rle.rgba, img.rgba);
    }

    #[test]
    fn extracts_zip_thumbnails_for_xmind_and_office_and_handles_absent() {
        let dir = tempfile::tempdir().unwrap();
        let png = make_png(16, 16, [255, 200, 0, 255]);
        let jpg = make_jpeg(32, 24, [10, 90, 200]);

        let write_zip = |path: &Path, entries: &[(&str, &[u8])]| {
            let file = File::create(path).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            for (name, data) in entries {
                zip.start_file(*name, opts).unwrap();
                zip.write_all(data).unwrap();
            }
            zip.finish().unwrap();
        };

        let xmind_path = dir.path().join("map.xmind");
        write_zip(&xmind_path, &[("Thumbnails/thumbnail.png", &png)]);
        let EmbeddedThumbnailOutcome::Image(i_xm) =
            extract_embedded_thumbnail(&xmind_path, ".xmind").unwrap()
        else {
            panic!("expected xmind thumbnail");
        };
        assert_eq!((i_xm.width, i_xm.height), (16, 16));

        let pptx_path = dir.path().join("deck.pptx");
        write_zip(&pptx_path, &[("docProps/thumbnail.jpeg", &jpg)]);
        let EmbeddedThumbnailOutcome::Image(i_pp) =
            extract_embedded_thumbnail(&pptx_path, ".pptx").unwrap()
        else {
            panic!("expected pptx thumbnail");
        };
        assert_eq!((i_pp.width, i_pp.height), (32, 24));

        let docx_absent = dir.path().join("no_thumb.docx");
        write_zip(&docx_absent, &[("word/document.xml", b"<doc/>")]);
        assert!(matches!(
            extract_embedded_thumbnail(&docx_absent, ".docx").unwrap(),
            EmbeddedThumbnailOutcome::Absent
        ));
    }

    #[test]
    fn empty_and_truncated_files_return_absent_without_panicking() {
        let dir = tempfile::tempdir().unwrap();
        for ext in crate::decode::formats::EMBEDDED_THUMBNAIL_EXTENSIONS {
            let empty_path = dir.path().join(format!("empty{ext}"));
            std::fs::write(&empty_path, b"").unwrap();
            assert!(
                matches!(
                    extract_embedded_thumbnail(&empty_path, ext).unwrap(),
                    EmbeddedThumbnailOutcome::Absent
                ),
                "empty {ext}"
            );

            let junk_path = dir.path().join(format!("junk{ext}"));
            std::fs::write(&junk_path, b"not a valid file header").unwrap();
            assert!(
                matches!(
                    extract_embedded_thumbnail(&junk_path, ext).unwrap(),
                    EmbeddedThumbnailOutcome::Absent
                ),
                "junk {ext}"
            );
        }
    }

    #[test]
    fn extracts_blender_5_large_header_and_c4d_offset_jpeg() {
        let dir = tempfile::tempdir().unwrap();

        // Blender 5.0+ 17-byte header + 32-byte BHeadLarge: REND followed by TEST (2x2 RGBA)
        let mut b5 = b"BLENDER17-01v0502".to_vec();
        // REND block with 8 bytes of payload
        b5.extend_from_slice(b"REND");
        b5.extend_from_slice(&0i32.to_le_bytes()); // sdna_nr
        b5.extend_from_slice(&0u64.to_le_bytes()); // old
        b5.extend_from_slice(&8u64.to_le_bytes()); // len
        b5.extend_from_slice(&1u64.to_le_bytes()); // nr
        b5.extend_from_slice(&[0u8; 8]);
        // TEST block: 2x2 RGBA (bottom row green, top row red)
        let mut test_payload = Vec::new();
        test_payload.extend_from_slice(&2u32.to_le_bytes());
        test_payload.extend_from_slice(&2u32.to_le_bytes());
        test_payload.extend_from_slice(&[0, 255, 0, 255, 0, 255, 0, 255]); // bottom
        test_payload.extend_from_slice(&[255, 0, 0, 255, 255, 0, 0, 255]); // top
        b5.extend_from_slice(b"TEST");
        b5.extend_from_slice(&0i32.to_le_bytes());
        b5.extend_from_slice(&0x1234u64.to_le_bytes());
        b5.extend_from_slice(&(test_payload.len() as u64).to_le_bytes());
        b5.extend_from_slice(&1u64.to_le_bytes());
        b5.extend_from_slice(&test_payload);
        let b5_path = dir.path().join("scene_v5.blend");
        std::fs::write(&b5_path, &b5).unwrap();
        let EmbeddedThumbnailOutcome::Image(b5_img) =
            extract_embedded_thumbnail(&b5_path, ".blend").unwrap()
        else {
            panic!("expected Blender 5.0 TEST thumbnail");
        };
        assert_eq!((b5_img.width, b5_img.height), (2, 2));
        assert_eq!(&b5_img.rgba[0..4], &[255, 0, 0, 255]); // flipped top = red
        assert_eq!(&b5_img.rgba[8..12], &[0, 255, 0, 255]); // flipped bottom = green

        // C4D with metadata padding before length-prefixed JPEG at ~8 KiB offset
        let jpg = make_jpeg(32, 24, [40, 120, 210]);
        let mut c4d = b"QC4D\x00\x00\x00\x00C4D5".to_vec();
        c4d.resize(8000, 0);
        c4d.extend_from_slice(&(jpg.len() as u32).to_be_bytes());
        c4d.extend_from_slice(&jpg);
        let c4d_path = dir.path().join("padded.c4d");
        std::fs::write(&c4d_path, &c4d).unwrap();
        let EmbeddedThumbnailOutcome::Image(c4d_img) =
            extract_embedded_thumbnail(&c4d_path, ".c4d").unwrap()
        else {
            panic!("expected padded C4D JPEG thumbnail");
        };
        assert_eq!((c4d_img.width, c4d_img.height), (32, 24));
    }
}
