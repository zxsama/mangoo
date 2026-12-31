use std::fs::{self, File};
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;

use anyhow::Context as _;

use super::{
    compute_downscale_target, ensure_decode_pixel_budget, DecodePurpose, DecodeRequest,
    DecodedImage, MediaDecoder,
};

pub struct PsdDecoder;

const PSD_READ_BUFFER_BYTES: usize = 256 * 1024;
const PSD_STREAM_DOWNSCALE_MIN_PIXELS: u64 = 4_000_000;
const MAX_STREAM_PSD_WIDTH: u32 = 262_144;
const MAX_STREAM_PSD_PIXELS: u64 = 4_000_000_000;
const PSD_MAX_RESOURCE_SCAN_BYTES: u64 = 64 * 1024 * 1024;
const PSD_MAX_RESOURCE_BLOCKS: usize = 4_096;
const PSD_MAX_EMBEDDED_THUMB_BYTES: u32 = 8 * 1024 * 1024;

#[derive(Debug, Clone, Copy)]
struct HorizontalSpan {
    start: usize,
    mid_start: usize,
    mid_end: usize,
    end: usize,
    first_weight: f32,
    last_weight: f32,
    inv_total: f32,
}

fn build_horizontal_spans(src_w: u32, dst_w: u32) -> Vec<HorizontalSpan> {
    let src_w_usize = src_w as usize;
    let src_w_f = src_w as f64;
    let dst_w_f = dst_w as f64;
    let mut spans = Vec::with_capacity(dst_w as usize);

    for dx in 0..dst_w {
        let x0 = (dx as f64) * src_w_f / dst_w_f;
        let x1 = ((dx + 1) as f64) * src_w_f / dst_w_f;
        let start = (x0.floor() as usize).min(src_w_usize - 1);
        let end = (x1.ceil() as usize).clamp(start + 1, src_w_usize);

        if end == start + 1 {
            let first_weight = (x1.min((start + 1) as f64) - x0.max(start as f64)).max(1e-12);
            spans.push(HorizontalSpan {
                start,
                mid_start: end,
                mid_end: end,
                end,
                first_weight: first_weight as f32,
                last_weight: 0.0,
                inv_total: (1.0 / first_weight) as f32,
            });
        } else {
            let first_weight = ((start + 1) as f64 - x0).clamp(0.0, 1.0);
            let last_weight = (x1 - (end - 1) as f64).clamp(0.0, 1.0);
            let mid_start = start + 1;
            let mid_end = end - 1;
            let total_weight = first_weight + (mid_end - mid_start) as f64 + last_weight;
            spans.push(HorizontalSpan {
                start,
                mid_start,
                mid_end,
                end,
                first_weight: first_weight as f32,
                last_weight: last_weight as f32,
                inv_total: (1.0 / total_weight.max(1e-12)) as f32,
            });
        }
    }

    spans
}

fn downscale_channel_row(row: &[u8], spans: &[HorizontalSpan], out: &mut [f32]) {
    for (span, dst) in spans.iter().zip(out.iter_mut()) {
        let mut mid_sum = 0u32;
        for &px in &row[span.mid_start..span.mid_end] {
            mid_sum += u32::from(px);
        }
        let mut sum = (row[span.start] as f32) * span.first_weight + (mid_sum as f32);
        if span.last_weight > 0.0 {
            sum += (row[span.end - 1] as f32) * span.last_weight;
        }
        *dst = sum * span.inv_total;
    }
}

fn read_psd_channel_scanline<R: Read>(
    reader: &mut R,
    compression: u16,
    depth: u16,
    rle_len: usize,
    raw_row: &mut [u8],
    row_u8: &mut [u8],
    rle_buf: &mut Vec<u8>,
) -> bool {
    {
        let target: &mut [u8] = if depth == 8 {
            &mut *row_u8
        } else {
            &mut *raw_row
        };
        if compression == 0 {
            if reader.read_exact(target).is_err() {
                return false;
            }
        } else {
            rle_buf.resize(rle_len, 0);
            if reader.read_exact(rle_buf).is_err() {
                return false;
            }
            if !decode_packbits_row(rle_buf, target) {
                return false;
            }
        }
    }
    if depth == 16 {
        // Big-endian 16-bit sample -> 8-bit high byte.
        for (dst, pair) in row_u8.iter_mut().zip(raw_row.chunks_exact(2)) {
            *dst = pair[0];
        }
    }
    true
}

fn write_channel_row_to_planes(
    color_mode: u16,
    ch: usize,
    dst_y: usize,
    dst_w: usize,
    samples: impl Iterator<Item = u8>,
    rgba: &mut [u8],
    cmyk_planes: &mut [u8],
) {
    let row_offset = dst_y * dst_w;
    match color_mode {
        3 => {
            for (x, sample) in samples.enumerate() {
                rgba[(row_offset + x) * 4 + ch] = sample;
            }
        }
        1 => {
            if ch == 0 {
                for (x, sample) in samples.enumerate() {
                    let idx = (row_offset + x) * 4;
                    rgba[idx] = sample;
                    rgba[idx + 1] = sample;
                    rgba[idx + 2] = sample;
                }
            } else {
                for (x, sample) in samples.enumerate() {
                    rgba[(row_offset + x) * 4 + 3] = sample;
                }
            }
        }
        4 => {
            for (x, sample) in samples.enumerate() {
                cmyk_planes[(row_offset + x) * 4 + ch] = sample;
            }
        }
        _ => unreachable!(),
    }
}

fn convert_cmyk_planes_to_rgba(cmyk_planes: &[u8], rgba: &mut [u8], pixel_count: usize) {
    // Photoshop stores inverted CMYK composite channels (255 = 0% ink).
    for pixel in 0..pixel_count {
        let idx = pixel * 4;
        let c = u16::from(cmyk_planes[idx]);
        let m = u16::from(cmyk_planes[idx + 1]);
        let y = u16::from(cmyk_planes[idx + 2]);
        let k = u16::from(cmyk_planes[idx + 3]);
        rgba[idx] = ((c * k + 127) / 255) as u8;
        rgba[idx + 1] = ((m * k + 127) / 255) as u8;
        rgba[idx + 2] = ((y * k + 127) / 255) as u8;
        rgba[idx + 3] = 255;
    }
}

/// Reads a big-endian `u16` from `reader`.
fn read_be_u16<R: Read>(reader: &mut R) -> std::io::Result<u16> {
    let mut buf = [0u8; 2];
    reader.read_exact(&mut buf)?;
    Ok(u16::from_be_bytes(buf))
}

/// Reads a big-endian `u32` from `reader`.
fn read_be_u32<R: Read>(reader: &mut R) -> std::io::Result<u32> {
    let mut buf = [0u8; 4];
    reader.read_exact(&mut buf)?;
    Ok(u32::from_be_bytes(buf))
}

/// Decodes a single PackBits RLE scanline of `expected_len` bytes into `out`.
fn decode_packbits_row(compressed: &[u8], out: &mut [u8]) -> bool {
    let mut src = 0usize;
    let mut dst = 0usize;
    let expected = out.len();
    while dst < expected && src < compressed.len() {
        let header = compressed[src] as i8;
        src += 1;
        if header >= 0 {
            let count = (header as usize) + 1;
            if src + count > compressed.len() || dst + count > expected {
                return false;
            }
            out[dst..dst + count].copy_from_slice(&compressed[src..src + count]);
            src += count;
            dst += count;
        } else if header != -128 {
            let count = (1 - i32::from(header)) as usize;
            if src >= compressed.len() || dst + count > expected {
                return false;
            }
            let value = compressed[src];
            src += 1;
            out[dst..dst + count].fill(value);
            dst += count;
        }
    }
    dst == expected
}

/// Scans Photoshop Image Resources (Section 3, common to PSD v1 and PSB v2) for
/// an embedded JPEG thumbnail resource (`8BIM` ID `1036` RGB or `1033` BGR).
fn extract_psd_image_resource_thumbnail<R: Read + Seek>(
    reader: &mut R,
    resources_start: u64,
    resources_len: u64,
    src_w: u32,
    src_h: u32,
) -> Option<DecodedImage> {
    if resources_len < 12 {
        return None;
    }
    let scan_len = resources_len.min(PSD_MAX_RESOURCE_SCAN_BYTES);
    let resources_end = resources_start.checked_add(scan_len)?;
    reader.seek(SeekFrom::Start(resources_start)).ok()?;

    let mut blocks = 0usize;
    while blocks < PSD_MAX_RESOURCE_BLOCKS {
        blocks += 1;
        let pos = reader.stream_position().ok()?;
        if pos.saturating_add(12) > resources_end {
            break;
        }
        let mut sig = [0u8; 4];
        if reader.read_exact(&mut sig).is_err() || &sig != b"8BIM" {
            break;
        }
        let resource_id = read_be_u16(reader).ok()?;
        let mut name_len_buf = [0u8; 1];
        reader.read_exact(&mut name_len_buf).ok()?;
        let name_len = usize::from(name_len_buf[0]);
        let name_pad = usize::from((1 + name_len) % 2 == 1);
        let skip_name = (name_len + name_pad) as i64;
        if reader.seek(SeekFrom::Current(skip_name)).is_err() {
            break;
        }
        let data_len = read_be_u32(reader).ok()?;
        let data_pos = reader.stream_position().ok()?;
        let data_end = data_pos.checked_add(u64::from(data_len))?;
        if data_end > resources_end {
            break;
        }

        if (resource_id == 1036 || resource_id == 1033)
            && data_len > 28
            && data_len <= PSD_MAX_EMBEDDED_THUMB_BYTES
        {
            let mut thumb_hdr = [0u8; 28];
            if reader.read_exact(&mut thumb_hdr).is_ok() {
                let format =
                    u32::from_be_bytes([thumb_hdr[0], thumb_hdr[1], thumb_hdr[2], thumb_hdr[3]]);
                if format == 1 {
                    let jpeg_len = (data_len - 28) as usize;
                    let mut jpeg_bytes = vec![0u8; jpeg_len];
                    if reader.read_exact(&mut jpeg_bytes).is_ok() {
                        if let Ok(img) = image::load_from_memory_with_format(
                            &jpeg_bytes,
                            image::ImageFormat::Jpeg,
                        ) {
                            let rgba_img = img.to_rgba8();
                            let (tw, th) = rgba_img.dimensions();
                            if tw > 0 && th > 0 {
                                let mut rgba = rgba_img.into_raw();
                                if resource_id == 1033 {
                                    // Photoshop 4.0 thumbnail resource stores BGR channel order.
                                    for px in rgba.chunks_exact_mut(4) {
                                        px.swap(0, 2);
                                    }
                                }
                                return Some(
                                    DecodedImage::from_rgba(rgba, tw, th)
                                        .with_source_dimensions(src_w, src_h),
                                );
                            }
                        }
                    }
                }
            }
        }

        let padded_end = data_end.checked_add(u64::from(data_len % 2))?;
        if reader.seek(SeekFrom::Start(padded_end)).is_err() {
            break;
        }
    }
    None
}

/// Fast path that reads only the 26-byte PSD v1 header, checks the pixel budget
/// immediately, seeks directly past the (potentially multi-hundred-MB) Layer &
/// Mask Info section, and decodes the flattened Composite Image Data at the
/// tail of the file — streaming scanline-by-scanline into a downscaled target
/// buffer whenever a downscale target is requested for large/oversized PSDs.
///
/// For `DecodePurpose::Thumbnail`, oversized/PSB/unsupported-mode/ZIP PSDs
/// extract Photoshop's embedded `8BIM` 1036/1033 JPEG thumbnail from Section 3
/// (first few KB) instead of failing or streaming hundreds of megabytes.
///
/// Returns:
/// - `Ok(Some(image))` when the composite image or embedded thumbnail was decoded directly.
/// - `Ok(None)` when the file uses an unsupported variant (e.g. Indexed color,
///   PSB v2, ZIP compression) without an embedded thumbnail and should fall back to the `psd` crate.
/// - `Err(_)` for hard errors (unreadable file or dimensions exceeding the
///   budget — checked before any large read).
fn try_decode_psd_composite_fast(
    path: &Path,
    request: &DecodeRequest<'_>,
) -> anyhow::Result<Option<DecodedImage>> {
    try_decode_psd_composite_fast_with_min_pixels(path, request, PSD_STREAM_DOWNSCALE_MIN_PIXELS)
}

fn try_decode_psd_composite_fast_with_min_pixels(
    path: &Path,
    request: &DecodeRequest<'_>,
    stream_min_pixels: u64,
) -> anyhow::Result<Option<DecodedImage>> {
    let file = File::open(path).with_context(|| format!("read PSD {}", path.display()))?;
    let mut reader = BufReader::with_capacity(PSD_READ_BUFFER_BYTES, file);

    let mut header = [0u8; 26];
    if reader.read_exact(&mut header).is_err() {
        return Ok(None);
    }
    if &header[0..4] != b"8BPS" {
        return Ok(None);
    }
    let version = u16::from_be_bytes([header[4], header[5]]);
    let channels = u16::from_be_bytes([header[12], header[13]]) as usize;
    let height = u32::from_be_bytes([header[14], header[15], header[16], header[17]]);
    let width = u32::from_be_bytes([header[18], header[19], header[20], header[21]]);
    let depth = u16::from_be_bytes([header[22], header[23]]);
    let color_mode = u16::from_be_bytes([header[24], header[25]]);

    if width == 0 || height == 0 {
        ensure_decode_pixel_budget("psd", u64::from(width), u64::from(height))?;
    }
    let total_pixels = u64::from(width)
        .checked_mul(u64::from(height))
        .ok_or_else(|| {
            anyhow::anyhow!("psd decode: source dimensions overflow ({width}x{height})")
        })?;
    let check_budget = || ensure_decode_pixel_budget("psd", u64::from(width), u64::from(height));
    let over_budget = check_budget().is_err();

    let base_channels = match color_mode {
        1 if channels >= 1 => Some(1usize),
        3 if channels >= 3 => Some(3usize),
        4 if channels >= 4 => Some(4usize),
        _ => None,
    };

    // Section 2 (Color Mode Data) and Section 3 (Image Resources) have the same
    // layout in both PSD v1 and PSB v2. Locate Section 3 before checking
    // version/mode/budget so Thumbnail requests on oversized/PSB/32-bit/Indexed
    // files can return the embedded 8BIM 1036/1033 thumbnail in <5ms.
    let (resources_start, resources_len) = if version == 1 || version == 2 {
        let color_mode_len = match read_be_u32(&mut reader) {
            Ok(len) => u64::from(len),
            Err(_) => {
                if over_budget {
                    check_budget()?;
                }
                return Ok(None);
            }
        };
        if reader
            .seek(SeekFrom::Current(color_mode_len as i64))
            .is_err()
        {
            if over_budget {
                check_budget()?;
            }
            return Ok(None);
        }
        let resources_len = match read_be_u32(&mut reader) {
            Ok(len) => u64::from(len),
            Err(_) => {
                if over_budget {
                    check_budget()?;
                }
                return Ok(None);
            }
        };
        let resources_start = reader.stream_position().ok();
        (resources_start, resources_len)
    } else {
        (None, 0)
    };

    let try_embedded_thumb = |reader: &mut BufReader<File>| -> Option<DecodedImage> {
        if request.purpose != DecodePurpose::Thumbnail || resources_len == 0 {
            return None;
        }
        let start = resources_start?;
        extract_psd_image_resource_thumbnail(reader, start, resources_len, width, height)
    };

    let fast_composite_supported =
        version == 1 && (depth == 8 || depth == 16) && base_channels.is_some();

    if request.purpose == DecodePurpose::Thumbnail && (over_budget || !fast_composite_supported) {
        if let Some(thumb) = try_embedded_thumb(&mut reader) {
            return Ok(Some(thumb));
        }
    }

    let downscale_target = compute_downscale_target(width, height, request);
    let stream_target = match downscale_target {
        Some((tw, th))
            if (tw < width || th < height)
                && (over_budget || total_pixels >= stream_min_pixels) =>
        {
            if width > MAX_STREAM_PSD_WIDTH || total_pixels > MAX_STREAM_PSD_PIXELS {
                check_budget()?;
            }
            Some((tw, th))
        }
        _ => None,
    };

    if stream_target.is_none() {
        // Validate dimensions against the global pixel ceiling BEFORE reading
        // any large section over disk or SMB.
        check_budget()?;
    }

    // Fast path handles PSD v1, 8-bit or 16-bit Grayscale (1), RGB (3), or CMYK (4).
    if version != 1 || (depth != 8 && depth != 16) {
        if over_budget {
            check_budget()?;
        }
        return Ok(None);
    }
    let Some(base_channels) = base_channels else {
        if over_budget {
            check_budget()?;
        }
        return Ok(None);
    };

    // Advance past Section 3 (Image Resources) to Section 4 (Layer and Mask Info).
    let Some(section4_pos) = resources_start.and_then(|start| start.checked_add(resources_len))
    else {
        if over_budget {
            check_budget()?;
        }
        return Ok(None);
    };
    if reader.seek(SeekFrom::Start(section4_pos)).is_err() {
        if over_budget {
            check_budget()?;
        }
        return Ok(None);
    }

    // Section 4: Layer and Mask Information — peek only the first 6 bytes to
    // detect Photoshop's negative `layer_count` flag (which indicates that the
    // first extra channel in the composite image holds merged transparency),
    // then seek past the rest of the section (often hundreds of megabytes).
    let layer_mask_len = match read_be_u32(&mut reader) {
        Ok(len) => u64::from(len),
        Err(_) => {
            if let Some(thumb) = try_embedded_thumb(&mut reader) {
                return Ok(Some(thumb));
            }
            if over_budget {
                check_budget()?;
            }
            return Ok(None);
        }
    };
    let mut has_merged_transparency = false;
    if layer_mask_len >= 6 {
        let mut peek = [0u8; 6];
        if reader.read_exact(&mut peek).is_err() {
            if let Some(thumb) = try_embedded_thumb(&mut reader) {
                return Ok(Some(thumb));
            }
            if over_budget {
                check_budget()?;
            }
            return Ok(None);
        }
        let layer_info_len = u32::from_be_bytes([peek[0], peek[1], peek[2], peek[3]]);
        if layer_info_len >= 2 {
            let layer_count = i16::from_be_bytes([peek[4], peek[5]]);
            has_merged_transparency = layer_count < 0;
        }
        let remaining = (layer_mask_len - 6) as i64;
        if reader.seek(SeekFrom::Current(remaining)).is_err() {
            if let Some(thumb) = try_embedded_thumb(&mut reader) {
                return Ok(Some(thumb));
            }
            if over_budget {
                check_budget()?;
            }
            return Ok(None);
        }
    } else if reader
        .seek(SeekFrom::Current(layer_mask_len as i64))
        .is_err()
    {
        if let Some(thumb) = try_embedded_thumb(&mut reader) {
            return Ok(Some(thumb));
        }
        if over_budget {
            check_budget()?;
        }
        return Ok(None);
    }

    // Section 5: Composite Image Data.
    let compression = match read_be_u16(&mut reader) {
        Ok(value) => value,
        Err(_) => {
            if let Some(thumb) = try_embedded_thumb(&mut reader) {
                return Ok(Some(thumb));
            }
            if over_budget {
                check_budget()?;
            }
            return Ok(None);
        }
    };
    if compression != 0 && compression != 1 {
        if let Some(thumb) = try_embedded_thumb(&mut reader) {
            return Ok(Some(thumb));
        }
        if over_budget {
            check_budget()?;
        }
        return Ok(None);
    }

    let w = width as usize;
    let h = height as usize;
    let sample_bytes = if depth == 16 { 2usize } else { 1usize };
    let raw_row_bytes = w
        .checked_mul(sample_bytes)
        .ok_or_else(|| anyhow::anyhow!("psd decode: row byte count overflow"))?;
    let use_alpha = has_merged_transparency && channels > base_channels && color_mode != 4;
    let channels_to_decode = if use_alpha {
        base_channels + 1
    } else {
        base_channels
    };

    let row_lengths: Vec<usize> = if compression == 1 {
        let total_rows = channels
            .checked_mul(h)
            .ok_or_else(|| anyhow::anyhow!("psd decode: row table overflow"))?;
        let mut raw_lengths = vec![0u8; total_rows * 2];
        if reader.read_exact(&mut raw_lengths).is_err() {
            if over_budget {
                check_budget()?;
            }
            return Ok(None);
        }
        raw_lengths
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]) as usize)
            .collect()
    } else {
        Vec::new()
    };

    let mut raw_row = if depth == 16 {
        vec![0u8; raw_row_bytes]
    } else {
        Vec::new()
    };
    let mut row_u8 = vec![0u8; w];
    let mut rle_buf = Vec::new();

    if let Some((dst_w, dst_h)) = stream_target {
        let dst_w_usize = dst_w as usize;
        let dst_h_usize = dst_h as usize;
        let dst_pixels = dst_w_usize
            .checked_mul(dst_h_usize)
            .ok_or_else(|| anyhow::anyhow!("psd decode: target pixel count overflow"))?;
        let spans = build_horizontal_spans(width, dst_w);
        let mut row_f32 = vec![0.0f32; dst_w_usize];
        let mut acc = vec![0.0f32; dst_w_usize];
        let mut rgba = vec![255u8; dst_pixels * 4];
        let mut cmyk_planes = if color_mode == 4 {
            vec![0u8; dst_pixels * 4]
        } else {
            Vec::new()
        };

        let src_h_f = height as f64;
        let dst_h_f = dst_h as f64;

        for ch in 0..channels_to_decode {
            acc.fill(0.0);
            let mut acc_weight = 0.0f32;
            let mut cur_dy = 0usize;

            for sy in 0..h {
                let rle_len = if compression == 1 {
                    row_lengths[ch * h + sy]
                } else {
                    0
                };
                if !read_psd_channel_scanline(
                    &mut reader,
                    compression,
                    depth,
                    rle_len,
                    &mut raw_row,
                    &mut row_u8,
                    &mut rle_buf,
                ) {
                    if over_budget {
                        anyhow::bail!("psd decode: truncated composite stream at ch {ch} row {sy}");
                    }
                    return Ok(None);
                }

                downscale_channel_row(&row_u8, &spans, &mut row_f32);

                let sy0 = sy as f64;
                let sy1 = (sy + 1) as f64;
                while cur_dy < dst_h_usize {
                    let dy0 = (cur_dy as f64) * src_h_f / dst_h_f;
                    let dy1 = ((cur_dy + 1) as f64) * src_h_f / dst_h_f;
                    let overlap = sy1.min(dy1) - sy0.max(dy0);
                    if overlap >= 1.0 - 1e-6 {
                        for (acc_px, &row_px) in acc.iter_mut().zip(row_f32.iter()) {
                            *acc_px += row_px;
                        }
                        acc_weight += 1.0f32;
                    } else if overlap > 0.0 {
                        let overlap_f32 = overlap as f32;
                        for (acc_px, &row_px) in acc.iter_mut().zip(row_f32.iter()) {
                            *acc_px += row_px * overlap_f32;
                        }
                        acc_weight += overlap_f32;
                    }

                    if dy1 <= sy1 + 1e-9 {
                        let inv = if acc_weight > 0.0 {
                            1.0 / acc_weight
                        } else {
                            0.0
                        };
                        write_channel_row_to_planes(
                            color_mode,
                            ch,
                            cur_dy,
                            dst_w_usize,
                            acc.iter()
                                .map(|&v| (v * inv).clamp(0.0, 255.0).round() as u8),
                            &mut rgba,
                            &mut cmyk_planes,
                        );
                        acc.fill(0.0);
                        acc_weight = 0.0;
                        cur_dy += 1;
                        if dy1 >= sy1 - 1e-9 {
                            break;
                        }
                    } else {
                        break;
                    }
                }
            }

            if cur_dy < dst_h_usize && acc_weight > 0.0 {
                let inv = 1.0 / acc_weight;
                write_channel_row_to_planes(
                    color_mode,
                    ch,
                    cur_dy,
                    dst_w_usize,
                    acc.iter()
                        .map(|&v| (v * inv).clamp(0.0, 255.0).round() as u8),
                    &mut rgba,
                    &mut cmyk_planes,
                );
            }
        }

        if color_mode == 4 {
            convert_cmyk_planes_to_rgba(&cmyk_planes, &mut rgba, dst_pixels);
        }

        return Ok(Some(
            DecodedImage::from_rgba(rgba, dst_w, dst_h).with_source_dimensions(width, height),
        ));
    }

    let pixel_count = w
        .checked_mul(h)
        .ok_or_else(|| anyhow::anyhow!("psd decode: pixel count overflow"))?;
    let mut rgba = vec![255u8; pixel_count * 4];
    let mut cmyk_planes = if color_mode == 4 {
        vec![0u8; pixel_count * 4]
    } else {
        Vec::new()
    };

    for ch in 0..channels_to_decode {
        for y in 0..h {
            let rle_len = if compression == 1 {
                row_lengths[ch * h + y]
            } else {
                0
            };
            if !read_psd_channel_scanline(
                &mut reader,
                compression,
                depth,
                rle_len,
                &mut raw_row,
                &mut row_u8,
                &mut rle_buf,
            ) {
                return Ok(None);
            }
            write_channel_row_to_planes(
                color_mode,
                ch,
                y,
                w,
                row_u8.iter().copied(),
                &mut rgba,
                &mut cmyk_planes,
            );
        }
    }

    if color_mode == 4 {
        convert_cmyk_planes_to_rgba(&cmyk_planes, &mut rgba, pixel_count);
    }

    Ok(Some(DecodedImage::from_rgba(rgba, width, height)))
}

impl MediaDecoder for PsdDecoder {
    fn name(&self) -> &'static str {
        "psd"
    }

    fn handles(&self, ext: &str, _purpose: DecodePurpose) -> bool {
        ext == ".psd"
    }

    fn decode(&self, request: &DecodeRequest<'_>) -> anyhow::Result<DecodedImage> {
        let path = request.source.path();
        if let Some(decoded) = try_decode_psd_composite_fast(path, request)? {
            return Ok(decoded);
        }
        let bytes = fs::read(path).with_context(|| format!("read PSD {}", path.display()))?;
        let display_path = path.display().to_string();
        let outcome = catch_unwind(AssertUnwindSafe(|| -> anyhow::Result<DecodedImage> {
            let document = psd::Psd::from_bytes(&bytes)
                .map_err(|error| anyhow::anyhow!("parse PSD {display_path}: {error}"))?;
            let width = document.width();
            let height = document.height();
            ensure_decode_pixel_budget("psd", u64::from(width), u64::from(height))?;
            Ok(DecodedImage::from_rgba(document.rgba(), width, height))
        }));
        match outcome {
            Ok(result) => result,
            Err(_) => anyhow::bail!("parse PSD {display_path}: psd crate panicked"),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;
    use crate::decode::MediaSource;

    #[test]
    fn claims_only_psd_images() {
        let decoder = PsdDecoder;
        assert!(decoder.handles(".psd", DecodePurpose::Thumbnail));
        assert!(decoder.handles(".psd", DecodePurpose::Preview));
        assert!(!decoder.handles(".raw", DecodePurpose::Preview));
    }

    #[test]
    fn malformed_psd_reports_a_decoder_error() {
        let path = std::env::temp_dir().join(format!(
            "mangoo-psd-decoder-{}-{}.psd",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system time")
                .as_nanos()
        ));
        std::fs::write(&path, b"not a PSD").expect("write fixture");
        let result = PsdDecoder.decode(&DecodeRequest {
            source: MediaSource::Path(Path::new(&path)),
            ext: ".psd",
            target_max_px: None,
            purpose: DecodePurpose::Preview,
        });
        let _ = std::fs::remove_file(path);

        assert!(result
            .expect_err("malformed PSD must fail")
            .to_string()
            .contains("parse PSD"));
    }

    #[test]
    fn decodes_a_minimal_composite_psd_to_rgba() {
        let path = std::env::temp_dir().join(format!(
            "mangoo-psd-decoder-valid-{}-{}.psd",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system time")
                .as_nanos()
        ));
        // PSD v1, 1x1 RGB8, no resources/layers, raw planar composite pixel.
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"8BPS");
        bytes.extend_from_slice(&1u16.to_be_bytes());
        bytes.extend_from_slice(&[0; 6]);
        bytes.extend_from_slice(&3u16.to_be_bytes());
        bytes.extend_from_slice(&1u32.to_be_bytes());
        bytes.extend_from_slice(&1u32.to_be_bytes());
        bytes.extend_from_slice(&8u16.to_be_bytes());
        bytes.extend_from_slice(&3u16.to_be_bytes());
        bytes.extend_from_slice(&0u32.to_be_bytes());
        bytes.extend_from_slice(&0u32.to_be_bytes());
        bytes.extend_from_slice(&0u32.to_be_bytes());
        bytes.extend_from_slice(&0u16.to_be_bytes());
        bytes.extend_from_slice(&[0, 255, 0]);
        std::fs::write(&path, bytes).expect("write PSD fixture");

        let decoded = PsdDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(Path::new(&path)),
                ext: ".psd",
                target_max_px: None,
                purpose: DecodePurpose::Preview,
            })
            .expect("decode PSD");
        let _ = std::fs::remove_file(path);

        assert_eq!((decoded.width, decoded.height), (1, 1));
        assert_eq!(decoded.rgba, vec![0, 255, 0, 255]);
    }

    #[test]
    fn fast_composite_decodes_packbits_rle_and_skips_layer_section() {
        let path = std::env::temp_dir().join(format!(
            "mangoo-psd-decoder-rle-{}-{}.psd",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system time")
                .as_nanos()
        ));
        // PSD v1, 2x1 RGBA8 with negative layer_count (merged transparency) and
        // an opaque 1024-byte dummy layer section that the fast path seeks over.
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"8BPS");
        bytes.extend_from_slice(&1u16.to_be_bytes());
        bytes.extend_from_slice(&[0; 6]);
        bytes.extend_from_slice(&4u16.to_be_bytes()); // channels = 4 (RGBA)
        bytes.extend_from_slice(&1u32.to_be_bytes()); // height = 1
        bytes.extend_from_slice(&2u32.to_be_bytes()); // width = 2
        bytes.extend_from_slice(&8u16.to_be_bytes()); // depth = 8
        bytes.extend_from_slice(&3u16.to_be_bytes()); // color_mode = RGB
        bytes.extend_from_slice(&0u32.to_be_bytes()); // color mode data = 0
        bytes.extend_from_slice(&0u32.to_be_bytes()); // image resources = 0

        // Layer & Mask Info: 1024 bytes total; layer_info_len = 1020, layer_count = -2
        let mut layer_mask = vec![0u8; 1024];
        layer_mask[0..4].copy_from_slice(&1020u32.to_be_bytes());
        layer_mask[4..6].copy_from_slice(&(-2i16).to_be_bytes());
        bytes.extend_from_slice(&(layer_mask.len() as u32).to_be_bytes());
        bytes.extend_from_slice(&layer_mask);

        // Composite Image Data: compression = 1 (PackBits RLE)
        bytes.extend_from_slice(&1u16.to_be_bytes());
        // Row byte counts: 4 channels * 1 row = 4 entries.
        // R: literal 2 bytes [10, 20] -> [1, 10, 20] (len 3)
        // G: repeat 2x 30 -> [(-1i8 as u8), 30] (len 2)
        // B: literal 2 bytes [40, 50] -> [1, 40, 50] (len 3)
        // A: repeat 2x 128 -> [(-1i8 as u8), 128] (len 2)
        for len in [3u16, 2, 3, 2] {
            bytes.extend_from_slice(&len.to_be_bytes());
        }
        bytes.extend_from_slice(&[1, 10, 20]);
        bytes.extend_from_slice(&[(-1i8) as u8, 30]);
        bytes.extend_from_slice(&[1, 40, 50]);
        bytes.extend_from_slice(&[(-1i8) as u8, 128]);
        std::fs::write(&path, bytes).expect("write RLE PSD fixture");

        let decoded = try_decode_psd_composite_fast(
            &path,
            &DecodeRequest {
                source: MediaSource::Path(&path),
                ext: ".psd",
                target_max_px: None,
                purpose: DecodePurpose::Preview,
            },
        )
        .expect("fast decode result")
        .expect("fast path should handle PackBits RGBA");
        let _ = std::fs::remove_file(path);

        assert_eq!((decoded.width, decoded.height), (2, 1));
        assert_eq!(decoded.rgba, vec![10, 30, 40, 128, 20, 30, 50, 128]);
    }

    #[test]
    fn fast_composite_decodes_16bit_raw_and_rle_psd() {
        let path = std::env::temp_dir().join(format!(
            "mangoo-psd-decoder-16bit-{}-{}.psd",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system time")
                .as_nanos()
        ));
        // PSD v1, 2x1 RGB16 (depth=16, channels=3, compression=0 raw)
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"8BPS");
        bytes.extend_from_slice(&1u16.to_be_bytes());
        bytes.extend_from_slice(&[0; 6]);
        bytes.extend_from_slice(&3u16.to_be_bytes()); // RGB
        bytes.extend_from_slice(&1u32.to_be_bytes()); // height = 1
        bytes.extend_from_slice(&2u32.to_be_bytes()); // width = 2
        bytes.extend_from_slice(&16u16.to_be_bytes()); // depth = 16
        bytes.extend_from_slice(&3u16.to_be_bytes()); // color_mode = RGB
        bytes.extend_from_slice(&0u32.to_be_bytes()); // color mode data
        bytes.extend_from_slice(&0u32.to_be_bytes()); // image resources
        bytes.extend_from_slice(&0u32.to_be_bytes()); // layer & mask
        bytes.extend_from_slice(&0u16.to_be_bytes()); // compression = raw
                                                      // R: [0x1234, 0x5678], G: [0x9ABC, 0xDEF0], B: [0x0102, 0xFEFF]
        for sample in [0x1234u16, 0x5678, 0x9ABC, 0xDEF0, 0x0102, 0xFEFF] {
            bytes.extend_from_slice(&sample.to_be_bytes());
        }
        std::fs::write(&path, &bytes).expect("write 16-bit raw PSD");

        let decoded = PsdDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(&path),
                ext: ".psd",
                target_max_px: None,
                purpose: DecodePurpose::Preview,
            })
            .expect("decode 16-bit raw PSD");
        assert_eq!((decoded.width, decoded.height), (2, 1));
        assert_eq!(
            decoded.rgba,
            vec![0x12, 0x9A, 0x01, 255, 0x56, 0xDE, 0xFE, 255]
        );

        // Also test PackBits RLE 16-bit (2x1 = 4 bytes per channel row)
        let mut rle = bytes[..bytes.len() - 14].to_vec();
        rle.extend_from_slice(&1u16.to_be_bytes()); // compression = RLE
        for len in [5u16, 5, 5] {
            rle.extend_from_slice(&len.to_be_bytes());
        }
        // Literal 4 bytes per channel: header = 3
        rle.extend_from_slice(&[3, 0x12, 0x34, 0x56, 0x78]);
        rle.extend_from_slice(&[3, 0x9A, 0xBC, 0xDE, 0xF0]);
        rle.extend_from_slice(&[3, 0x01, 0x02, 0xFE, 0xFF]);
        std::fs::write(&path, &rle).expect("write 16-bit RLE PSD");

        let decoded_rle = PsdDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(&path),
                ext: ".psd",
                target_max_px: None,
                purpose: DecodePurpose::Preview,
            })
            .expect("decode 16-bit RLE PSD");
        let _ = std::fs::remove_file(path);
        assert_eq!(
            decoded_rle.rgba,
            vec![0x12, 0x9A, 0x01, 255, 0x56, 0xDE, 0xFE, 255]
        );
    }

    #[test]
    fn fast_composite_streams_downscale_preserving_source_dimensions() {
        let path = std::env::temp_dir().join(format!(
            "mangoo-psd-decoder-stream-{}-{}.psd",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system time")
                .as_nanos()
        ));
        let (w, h) = (64u32, 32u32);
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"8BPS");
        bytes.extend_from_slice(&1u16.to_be_bytes());
        bytes.extend_from_slice(&[0; 6]);
        bytes.extend_from_slice(&3u16.to_be_bytes());
        bytes.extend_from_slice(&h.to_be_bytes());
        bytes.extend_from_slice(&w.to_be_bytes());
        bytes.extend_from_slice(&8u16.to_be_bytes());
        bytes.extend_from_slice(&3u16.to_be_bytes());
        bytes.extend_from_slice(&0u32.to_be_bytes());
        bytes.extend_from_slice(&0u32.to_be_bytes());
        bytes.extend_from_slice(&0u32.to_be_bytes());
        bytes.extend_from_slice(&0u16.to_be_bytes()); // raw
                                                      // Planar solid RGB (30, 120, 210)
        bytes.extend(std::iter::repeat(30u8).take((w * h) as usize));
        bytes.extend(std::iter::repeat(120u8).take((w * h) as usize));
        bytes.extend(std::iter::repeat(210u8).take((w * h) as usize));
        std::fs::write(&path, &bytes).expect("write stream PSD fixture");

        let request = DecodeRequest {
            source: MediaSource::Path(&path),
            ext: ".psd",
            target_max_px: Some(16),
            purpose: DecodePurpose::Preview,
        };
        let decoded = try_decode_psd_composite_fast_with_min_pixels(&path, &request, 1)
            .expect("stream decode")
            .expect("fast path handles streaming downscale");
        let _ = std::fs::remove_file(path);

        assert_eq!((decoded.width, decoded.height), (16, 8));
        assert_eq!(decoded.source_dimensions(), (64, 32));
        for px in decoded.rgba.chunks_exact(4) {
            assert_eq!(px, &[30, 120, 210, 255]);
        }
    }

    fn build_psd_with_8bim_thumb(
        version: u16,
        width: u32,
        height: u32,
        resource_id: u16,
        rgb_pixel: [u8; 3],
    ) -> Vec<u8> {
        let mut jpeg_buf = Vec::new();
        let img = image::RgbImage::from_pixel(16, 12, image::Rgb(rgb_pixel));
        let mut cursor = std::io::Cursor::new(&mut jpeg_buf);
        img.write_to(&mut cursor, image::ImageFormat::Jpeg)
            .expect("encode jpeg");

        // Photoshop 8BIM thumbnail resource data: 28-byte header + JPEG bytes.
        let mut thumb_data = Vec::with_capacity(28 + jpeg_buf.len());
        thumb_data.extend_from_slice(&1u32.to_be_bytes()); // format = kJpegRGB
        thumb_data.extend_from_slice(&16u32.to_be_bytes()); // thumb width
        thumb_data.extend_from_slice(&12u32.to_be_bytes()); // thumb height
        thumb_data.extend_from_slice(&48u32.to_be_bytes()); // widthbytes
        thumb_data.extend_from_slice(&(48u32 * 12).to_be_bytes()); // total_size
        thumb_data.extend_from_slice(&(jpeg_buf.len() as u32).to_be_bytes()); // compressed_size
        thumb_data.extend_from_slice(&24u16.to_be_bytes()); // bpp
        thumb_data.extend_from_slice(&1u16.to_be_bytes()); // planes
        thumb_data.extend_from_slice(&jpeg_buf);

        // Build Section 3 with one unrelated 8BIM block before the thumbnail block.
        let mut resources = Vec::new();
        resources.extend_from_slice(b"8BIM");
        resources.extend_from_slice(&1005u16.to_be_bytes()); // resolution info
        resources.extend_from_slice(&[2, b'h', b'i', 0]); // Pascal name len=2 -> padded to 4
        resources.extend_from_slice(&3u32.to_be_bytes()); // odd length 3 -> padded by 1
        resources.extend_from_slice(&[1, 2, 3, 0]);

        resources.extend_from_slice(b"8BIM");
        resources.extend_from_slice(&resource_id.to_be_bytes());
        resources.extend_from_slice(&[0, 0]); // empty Pascal name (1 + 1 pad = 2)
        resources.extend_from_slice(&(thumb_data.len() as u32).to_be_bytes());
        resources.extend_from_slice(&thumb_data);
        if thumb_data.len() % 2 == 1 {
            resources.push(0);
        }

        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"8BPS");
        bytes.extend_from_slice(&version.to_be_bytes());
        bytes.extend_from_slice(&[0; 6]);
        bytes.extend_from_slice(&3u16.to_be_bytes()); // channels
        bytes.extend_from_slice(&height.to_be_bytes());
        bytes.extend_from_slice(&width.to_be_bytes());
        bytes.extend_from_slice(&8u16.to_be_bytes()); // depth
        bytes.extend_from_slice(&3u16.to_be_bytes()); // RGB
        bytes.extend_from_slice(&0u32.to_be_bytes()); // color mode data = 0
        bytes.extend_from_slice(&(resources.len() as u32).to_be_bytes());
        bytes.extend_from_slice(&resources);
        bytes
    }

    #[test]
    fn oversized_psd_extracts_8bim_1036_thumbnail_and_preview_enforces_budget() {
        let path = std::env::temp_dir().join(format!(
            "mangoo-psd-8bim-1036-{}-{}.psd",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system time")
                .as_nanos()
        ));
        // 20000x20000 = 400M pixels (> MAX_DECODE_PIXELS = 268M) with 8BIM 1036 RGB JPEG.
        let bytes = build_psd_with_8bim_thumb(1, 20_000, 20_000, 1036, [220, 40, 20]);
        std::fs::write(&path, &bytes).expect("write oversized PSD fixture");

        let thumb = PsdDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(&path),
                ext: ".psd",
                target_max_px: Some(320),
                purpose: DecodePurpose::Thumbnail,
            })
            .expect("oversized PSD thumbnail should decode via 8BIM 1036");
        assert_eq!((thumb.width, thumb.height), (16, 12));
        assert_eq!(thumb.source_dimensions(), (20_000, 20_000));
        // Reddish pixel preserved in RGB order.
        assert!(thumb.rgba[0] > 180 && thumb.rgba[1] < 80 && thumb.rgba[2] < 80);

        // Preview without downscale still enforces the pixel budget and must NOT downgrade to 16x12.
        let preview_err = PsdDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(&path),
                ext: ".psd",
                target_max_px: None,
                purpose: DecodePurpose::Preview,
            })
            .expect_err("oversized PSD full preview must enforce pixel budget");
        let _ = std::fs::remove_file(&path);
        assert!(preview_err.to_string().contains("pixel budget"));
    }

    #[test]
    fn psd_8bim_1033_swaps_bgr_to_rgb_and_psb_v2_extracts_thumbnail() {
        let path = std::env::temp_dir().join(format!(
            "mangoo-psd-8bim-1033-{}-{}.psd",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system time")
                .as_nanos()
        ));
        // 8BIM 1033 stores BGR order: writing [20, 40, 220] in JPEG should decode to R≈220, B≈20.
        let bytes = build_psd_with_8bim_thumb(1, 20_000, 20_000, 1033, [20, 40, 220]);
        std::fs::write(&path, &bytes).expect("write 8BIM 1033 fixture");

        let thumb = PsdDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(&path),
                ext: ".psd",
                target_max_px: Some(320),
                purpose: DecodePurpose::Thumbnail,
            })
            .expect("8BIM 1033 thumbnail should decode");
        assert!(thumb.rgba[0] > 180 && thumb.rgba[2] < 80);

        // PSB v2 (version == 2) with 8BIM 1036 thumbnail.
        let psb_bytes = build_psd_with_8bim_thumb(2, 4096, 2048, 1036, [30, 200, 40]);
        std::fs::write(&path, &psb_bytes).expect("write PSB v2 fixture");
        let psb_thumb = PsdDecoder
            .decode(&DecodeRequest {
                source: MediaSource::Path(&path),
                ext: ".psd",
                target_max_px: Some(320),
                purpose: DecodePurpose::Thumbnail,
            })
            .expect("PSB v2 thumbnail should decode via 8BIM 1036");
        let _ = std::fs::remove_file(&path);
        assert_eq!((psb_thumb.width, psb_thumb.height), (16, 12));
        assert_eq!(psb_thumb.source_dimensions(), (4096, 2048));
        assert!(psb_thumb.rgba[1] > 160 && psb_thumb.rgba[0] < 80);
    }
}
