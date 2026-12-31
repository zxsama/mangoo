//! Streaming scanline-by-scanline PNG downscaler.
//!
//! Decodes arbitrarily large PNG files (e.g. 40051x18904, 757 MP) directly into
//! a downscaled RGBA8 target buffer using O(width) working memory (~2-5 MB) and
//! zero subprocesses. Used by `ImageCrateDecoder` when a PNG exceeds the
//! in-process full-raster pixel or allocation budget.

use std::fs::File;
use std::io::BufReader;
use std::path::Path;

use image::metadata::Orientation;
use image::{DynamicImage, RgbaImage};
use png::{Adam7Info, BitDepth, ColorType, Decoder, InterlaceInfo, Limits, Transformations};

use super::{orientation_swaps_axes, DecodedImage};

/// Defensive ceilings so malformed/adversarial PNG headers cannot cause
/// unbounded allocations or multi-minute CPU spins.
const MAX_STREAM_PNG_WIDTH: u32 = 262_144;
const MAX_STREAM_PNG_PIXELS: u64 = 4_000_000_000;
/// Cap on target pixels for Adam7 interlaced binning (`<= 2M * 40 B = 80 MB`).
const MAX_ADAM7_TARGET_PIXELS: u64 = 2_000_000;

/// Standard PNG Adam7 interlace passes: `(x_offset, x_step, y_offset, y_step)`.
const ADAM7_PASSES: [(u32, u32, u32, u32); 7] = [
    (0, 8, 0, 8),
    (4, 8, 0, 8),
    (0, 4, 4, 8),
    (2, 4, 0, 4),
    (0, 2, 2, 4),
    (1, 2, 0, 2),
    (0, 1, 1, 2),
];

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

fn downscale_row_grayscale(row: &[u8], spans: &[HorizontalSpan], out: &mut [[f32; 4]]) {
    for (span, dst) in spans.iter().zip(out.iter_mut()) {
        let mut mid_g = 0u32;
        for &px in &row[span.mid_start..span.mid_end] {
            mid_g += u32::from(px);
        }
        let mut sum_g = (row[span.start] as f32) * span.first_weight + (mid_g as f32);
        if span.last_weight > 0.0 {
            sum_g += (row[span.end - 1] as f32) * span.last_weight;
        }
        let g = sum_g * span.inv_total;
        *dst = [g, g, g, 255.0];
    }
}

fn downscale_row_grayscale_alpha(row: &[u8], spans: &[HorizontalSpan], out: &mut [[f32; 4]]) {
    for (span, dst) in spans.iter().zip(out.iter_mut()) {
        let mut mid_g = 0u32;
        let mut mid_a = 0u32;
        for chunk in row[span.mid_start * 2..span.mid_end * 2].chunks_exact(2) {
            mid_g += u32::from(chunk[0]);
            mid_a += u32::from(chunk[1]);
        }
        let s0 = span.start * 2;
        let mut sum_g = (row[s0] as f32) * span.first_weight + (mid_g as f32);
        let mut sum_a = (row[s0 + 1] as f32) * span.first_weight + (mid_a as f32);
        if span.last_weight > 0.0 {
            let s1 = (span.end - 1) * 2;
            sum_g += (row[s1] as f32) * span.last_weight;
            sum_a += (row[s1 + 1] as f32) * span.last_weight;
        }
        let g = sum_g * span.inv_total;
        let a = sum_a * span.inv_total;
        *dst = [g, g, g, a];
    }
}

fn downscale_row_rgb(row: &[u8], spans: &[HorizontalSpan], out: &mut [[f32; 4]]) {
    for (span, dst) in spans.iter().zip(out.iter_mut()) {
        let mut mid_r = 0u32;
        let mut mid_g = 0u32;
        let mut mid_b = 0u32;
        for chunk in row[span.mid_start * 3..span.mid_end * 3].chunks_exact(3) {
            mid_r += u32::from(chunk[0]);
            mid_g += u32::from(chunk[1]);
            mid_b += u32::from(chunk[2]);
        }
        let s0 = span.start * 3;
        let mut sum_r = (row[s0] as f32) * span.first_weight + (mid_r as f32);
        let mut sum_g = (row[s0 + 1] as f32) * span.first_weight + (mid_g as f32);
        let mut sum_b = (row[s0 + 2] as f32) * span.first_weight + (mid_b as f32);
        if span.last_weight > 0.0 {
            let s1 = (span.end - 1) * 3;
            sum_r += (row[s1] as f32) * span.last_weight;
            sum_g += (row[s1 + 1] as f32) * span.last_weight;
            sum_b += (row[s1 + 2] as f32) * span.last_weight;
        }
        *dst = [
            sum_r * span.inv_total,
            sum_g * span.inv_total,
            sum_b * span.inv_total,
            255.0,
        ];
    }
}

fn downscale_row_rgba(row: &[u8], spans: &[HorizontalSpan], out: &mut [[f32; 4]]) {
    for (span, dst) in spans.iter().zip(out.iter_mut()) {
        let mut mid_r = 0u32;
        let mut mid_g = 0u32;
        let mut mid_b = 0u32;
        let mut mid_a = 0u32;
        for chunk in row[span.mid_start * 4..span.mid_end * 4].chunks_exact(4) {
            mid_r += u32::from(chunk[0]);
            mid_g += u32::from(chunk[1]);
            mid_b += u32::from(chunk[2]);
            mid_a += u32::from(chunk[3]);
        }
        let s0 = span.start * 4;
        let mut sum_r = (row[s0] as f32) * span.first_weight + (mid_r as f32);
        let mut sum_g = (row[s0 + 1] as f32) * span.first_weight + (mid_g as f32);
        let mut sum_b = (row[s0 + 2] as f32) * span.first_weight + (mid_b as f32);
        let mut sum_a = (row[s0 + 3] as f32) * span.first_weight + (mid_a as f32);
        if span.last_weight > 0.0 {
            let s1 = (span.end - 1) * 4;
            sum_r += (row[s1] as f32) * span.last_weight;
            sum_g += (row[s1 + 1] as f32) * span.last_weight;
            sum_b += (row[s1 + 2] as f32) * span.last_weight;
            sum_a += (row[s1 + 3] as f32) * span.last_weight;
        }
        *dst = [
            sum_r * span.inv_total,
            sum_g * span.inv_total,
            sum_b * span.inv_total,
            sum_a * span.inv_total,
        ];
    }
}

fn downscale_row(
    row: &[u8],
    color_type: ColorType,
    spans: &[HorizontalSpan],
    out: &mut [[f32; 4]],
) -> anyhow::Result<()> {
    match color_type {
        ColorType::Grayscale => downscale_row_grayscale(row, spans, out),
        ColorType::GrayscaleAlpha => downscale_row_grayscale_alpha(row, spans, out),
        ColorType::Rgb => downscale_row_rgb(row, spans, out),
        ColorType::Rgba => downscale_row_rgba(row, spans, out),
        other => anyhow::bail!("png_stream: unexpected expanded color type {other:?}"),
    }
    Ok(())
}

fn bytes_per_pixel(color_type: ColorType) -> anyhow::Result<usize> {
    match color_type {
        ColorType::Grayscale => Ok(1),
        ColorType::GrayscaleAlpha => Ok(2),
        ColorType::Rgb => Ok(3),
        ColorType::Rgba => Ok(4),
        other => anyhow::bail!("png_stream: unexpected expanded color type {other:?}"),
    }
}

fn emit_accumulated_row(acc: &mut [[f32; 4]], acc_weight: f32, out_rgba: &mut Vec<u8>) {
    let inv = if acc_weight > 0.0 {
        1.0 / acc_weight
    } else {
        0.0
    };
    for pixel in acc.iter_mut() {
        for channel in pixel.iter() {
            out_rgba.push((channel * inv).clamp(0.0, 255.0).round() as u8);
        }
        *pixel = [0.0; 4];
    }
}

fn decode_non_interlaced<R: std::io::BufRead + std::io::Seek>(
    reader: &mut png::Reader<R>,
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    color_type: ColorType,
) -> anyhow::Result<Vec<u8>> {
    let bpp = bytes_per_pixel(color_type)?;
    let expected_row_bytes = (src_w as usize)
        .checked_mul(bpp)
        .ok_or_else(|| anyhow::anyhow!("png_stream: row byte size overflow"))?;

    let spans = build_horizontal_spans(src_w, dst_w);
    let mut row_rgba = vec![[0.0f32; 4]; dst_w as usize];
    let mut acc = vec![[0.0f32; 4]; dst_w as usize];
    let mut acc_weight = 0.0f32;
    let mut out_rgba = Vec::with_capacity((dst_w as usize) * (dst_h as usize) * 4);

    let src_h_f = src_h as f64;
    let dst_h_f = dst_h as f64;
    let mut cur_dy = 0usize;

    for sy in 0..src_h {
        let row = reader
            .next_row()
            .map_err(|error| anyhow::anyhow!("png_stream decode row {sy}: {error}"))?
            .ok_or_else(|| anyhow::anyhow!("png_stream: truncated PNG at row {sy}/{src_h}"))?;
        let data = row.data();
        if data.len() < expected_row_bytes {
            anyhow::bail!(
                "png_stream: short row at {sy} ({} < {expected_row_bytes})",
                data.len()
            );
        }
        downscale_row(
            &data[..expected_row_bytes],
            color_type,
            &spans,
            &mut row_rgba,
        )?;

        let sy0 = sy as f64;
        let sy1 = (sy + 1) as f64;

        while cur_dy < dst_h as usize {
            let dy0 = (cur_dy as f64) * src_h_f / dst_h_f;
            let dy1 = ((cur_dy + 1) as f64) * src_h_f / dst_h_f;
            let overlap = sy1.min(dy1) - sy0.max(dy0);
            if overlap >= 1.0 - 1e-6 {
                for (acc_px, row_px) in acc.iter_mut().zip(row_rgba.iter()) {
                    acc_px[0] += row_px[0];
                    acc_px[1] += row_px[1];
                    acc_px[2] += row_px[2];
                    acc_px[3] += row_px[3];
                }
                acc_weight += 1.0f32;
            } else if overlap > 0.0 {
                let overlap_f32 = overlap as f32;
                for (acc_px, row_px) in acc.iter_mut().zip(row_rgba.iter()) {
                    acc_px[0] += row_px[0] * overlap_f32;
                    acc_px[1] += row_px[1] * overlap_f32;
                    acc_px[2] += row_px[2] * overlap_f32;
                    acc_px[3] += row_px[3] * overlap_f32;
                }
                acc_weight += overlap_f32;
            }

            if dy1 <= sy1 + 1e-9 {
                emit_accumulated_row(&mut acc, acc_weight, &mut out_rgba);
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

    if cur_dy < dst_h as usize && acc_weight > 0.0 {
        emit_accumulated_row(&mut acc, acc_weight, &mut out_rgba);
        cur_dy += 1;
    }

    // Drive `finish_decoding()` to validate stream termination.
    let _ = reader
        .next_row()
        .map_err(|error| anyhow::anyhow!("png_stream finish: {error}"))?;

    if cur_dy != dst_h as usize || out_rgba.len() != (dst_w as usize) * (dst_h as usize) * 4 {
        anyhow::bail!(
            "png_stream: emitted {cur_dy}/{dst_h} rows ({} bytes)",
            out_rgba.len()
        );
    }

    Ok(out_rgba)
}

fn adam7_pass_count(dim: u32, offset: u32, step: u32) -> u32 {
    if dim <= offset {
        0
    } else {
        (dim - 1 - offset) / step + 1
    }
}

fn sample_pixel_rgba(data: &[u8], sample_idx: usize, color_type: ColorType) -> [u64; 4] {
    match color_type {
        ColorType::Grayscale => {
            let g = u64::from(data[sample_idx]);
            [g, g, g, 255]
        }
        ColorType::GrayscaleAlpha => {
            let base = sample_idx * 2;
            let g = u64::from(data[base]);
            let a = u64::from(data[base + 1]);
            [g, g, g, a]
        }
        ColorType::Rgb => {
            let base = sample_idx * 3;
            [
                u64::from(data[base]),
                u64::from(data[base + 1]),
                u64::from(data[base + 2]),
                255,
            ]
        }
        ColorType::Rgba => {
            let base = sample_idx * 4;
            [
                u64::from(data[base]),
                u64::from(data[base + 1]),
                u64::from(data[base + 2]),
                u64::from(data[base + 3]),
            ]
        }
        _ => [0, 0, 0, 255],
    }
}

fn decode_adam7_interlaced<R: std::io::BufRead + std::io::Seek>(
    reader: &mut png::Reader<R>,
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    color_type: ColorType,
) -> anyhow::Result<Vec<u8>> {
    let target_pixels = u64::from(dst_w) * u64::from(dst_h);
    if target_pixels > MAX_ADAM7_TARGET_PIXELS {
        anyhow::bail!(
            "png_stream: interlaced target {dst_w}x{dst_h} ({target_pixels} px) exceeds Adam7 cap"
        );
    }
    let bpp = bytes_per_pixel(color_type)?;
    let mut bins: Vec<([u64; 4], u64)> = vec![([0; 4], 0); target_pixels as usize];

    let src_w_u64 = u64::from(src_w);
    let src_h_u64 = u64::from(src_h);
    let dst_w_u64 = u64::from(dst_w);
    let dst_h_u64 = u64::from(dst_h);

    for (pass_idx, &(x_off, x_step, y_off, y_step)) in ADAM7_PASSES.iter().enumerate() {
        let pass_num = (pass_idx + 1) as u8;
        let pass_w = adam7_pass_count(src_w, x_off, x_step);
        let pass_h = adam7_pass_count(src_h, y_off, y_step);
        if pass_w == 0 || pass_h == 0 {
            continue;
        }
        let expected_bytes = (pass_w as usize)
            .checked_mul(bpp)
            .ok_or_else(|| anyhow::anyhow!("png_stream: interlaced row size overflow"))?;

        for line in 0..pass_h {
            let row = reader
                .next_interlaced_row()
                .map_err(|error| {
                    anyhow::anyhow!(
                        "png_stream interlaced decode pass {pass_num} line {line}: {error}"
                    )
                })?
                .ok_or_else(|| {
                    anyhow::anyhow!(
                        "png_stream: truncated interlaced PNG at pass {pass_num} line {line}"
                    )
                })?;

            let expected_info = Adam7Info::new(pass_num, line, src_w);
            match row.interlace() {
                InterlaceInfo::Adam7(actual) if *actual == expected_info => {}
                other => {
                    anyhow::bail!(
                        "png_stream: unexpected interlace info {other:?} (expected {expected_info:?})"
                    );
                }
            }

            let data = row.data();
            if data.len() < expected_bytes {
                anyhow::bail!(
                    "png_stream: short interlaced row at pass {pass_num} line {line} ({} < {expected_bytes})",
                    data.len()
                );
            }

            let src_y = y_off + line * y_step;
            let dst_y = ((u64::from(src_y) * dst_h_u64) / src_h_u64) as usize;
            let row_base = dst_y * (dst_w as usize);

            for sample in 0..pass_w {
                let src_x = x_off + sample * x_step;
                let dst_x = ((u64::from(src_x) * dst_w_u64) / src_w_u64) as usize;
                let rgba = sample_pixel_rgba(data, sample as usize, color_type);
                let bin = &mut bins[row_base + dst_x];
                bin.0[0] += rgba[0];
                bin.0[1] += rgba[1];
                bin.0[2] += rgba[2];
                bin.0[3] += rgba[3];
                bin.1 += 1;
            }
        }
    }

    // Drive `finish_decoding()` to validate stream termination.
    let _ = reader
        .next_interlaced_row()
        .map_err(|error| anyhow::anyhow!("png_stream interlaced finish: {error}"))?;

    let mut out_rgba = Vec::with_capacity((dst_w as usize) * (dst_h as usize) * 4);
    for (sums, count) in bins {
        if count == 0 {
            out_rgba.extend_from_slice(&[0, 0, 0, 0]);
        } else {
            let half = count / 2;
            out_rgba.push(((sums[0] + half) / count) as u8);
            out_rgba.push(((sums[1] + half) / count) as u8);
            out_rgba.push(((sums[2] + half) / count) as u8);
            out_rgba.push(((sums[3] + half) / count) as u8);
        }
    }
    Ok(out_rgba)
}

/// Stream-decodes `path` directly into a downscaled RGBA8 image matching
/// `display_target_width x display_target_height` after applying `orientation`,
/// while preserving the true display-oriented source dimensions on the returned
/// [`DecodedImage`].
#[allow(dead_code)]
pub(super) fn decode_png_streaming_downscale(
    path: &Path,
    display_target_width: u32,
    display_target_height: u32,
    orientation: Orientation,
) -> anyhow::Result<DecodedImage> {
    let file = File::open(path).map_err(|error| anyhow::anyhow!("png_stream open: {error}"))?;
    let buf_reader = BufReader::with_capacity(256 * 1024, file);
    decode_png_streaming_downscale_reader(
        buf_reader,
        display_target_width,
        display_target_height,
        orientation,
    )
}

/// Stream-decodes an already-open buffered PNG reader (positioned at byte 0)
/// directly into a downscaled RGBA8 image without re-opening the file.
pub(super) fn decode_png_streaming_downscale_reader<R: std::io::BufRead + std::io::Seek>(
    buf_reader: R,
    display_target_width: u32,
    display_target_height: u32,
    orientation: Orientation,
) -> anyhow::Result<DecodedImage> {
    let mut decoder = Decoder::new_with_limits(buf_reader, Limits::default());
    decoder.set_transformations(Transformations::EXPAND | Transformations::STRIP_16);
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);

    let mut reader = decoder
        .read_info()
        .map_err(|error| anyhow::anyhow!("png_stream read_info: {error}"))?;

    let (src_w, src_h, interlaced, frame_mismatch) = {
        let info = reader.info();
        let mismatch = info
            .frame_control
            .is_some_and(|fc| fc.width != info.width || fc.height != info.height);
        (info.width, info.height, info.interlaced, mismatch)
    };

    if src_w == 0 || src_h == 0 {
        anyhow::bail!("png_stream: zero-sized source image");
    }
    if frame_mismatch {
        anyhow::bail!("png_stream: APNG subframe dimensions differ from canvas");
    }
    if src_w > MAX_STREAM_PNG_WIDTH {
        anyhow::bail!(
            "png_stream: source is too large to decode ({src_w}x{src_h}, width exceeds {MAX_STREAM_PNG_WIDTH})"
        );
    }
    let pixels = u64::from(src_w)
        .checked_mul(u64::from(src_h))
        .ok_or_else(|| {
            anyhow::anyhow!("png_stream: source dimensions overflow ({src_w}x{src_h})")
        })?;
    if pixels > MAX_STREAM_PNG_PIXELS {
        anyhow::bail!(
            "png_stream: source is too large to decode ({src_w}x{src_h}, {pixels} pixels exceeds {MAX_STREAM_PNG_PIXELS})"
        );
    }

    let (color_type, bit_depth) = reader.output_color_type();
    if bit_depth != BitDepth::Eight {
        anyhow::bail!("png_stream: unexpected expanded bit depth {bit_depth:?}");
    }

    let swaps = orientation_swaps_axes(orientation);
    let (display_src_w, display_src_h) = if swaps {
        (src_h, src_w)
    } else {
        (src_w, src_h)
    };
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

    let raw_rgba = if interlaced {
        decode_adam7_interlaced(
            &mut reader,
            src_w,
            src_h,
            raw_target_w,
            raw_target_h,
            color_type,
        )?
    } else {
        decode_non_interlaced(
            &mut reader,
            src_w,
            src_h,
            raw_target_w,
            raw_target_h,
            color_type,
        )?
    };

    let (final_rgba, final_w, final_h) = if orientation != Orientation::NoTransforms {
        let buffer = RgbaImage::from_raw(raw_target_w, raw_target_h, raw_rgba)
            .ok_or_else(|| anyhow::anyhow!("png_stream: invalid downscaled rgba buffer"))?;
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

#[cfg(test)]
mod tests {
    use std::fs::File;
    use std::io::BufWriter;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    use png::{BitDepth, ColorType, Encoder};

    use super::*;

    fn unique_temp_dir() -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        std::env::temp_dir().join(format!(
            "mangoo_png_stream_{}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system time")
                .as_nanos(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ))
    }

    fn write_png(
        dir: &Path,
        name: &str,
        width: u32,
        height: u32,
        color_type: ColorType,
        bit_depth: BitDepth,
        data: &[u8],
    ) -> PathBuf {
        std::fs::create_dir_all(dir).expect("create temp dir");
        let path = dir.join(name);
        let file = File::create(&path).expect("create png");
        let mut encoder = Encoder::new(BufWriter::new(file), width, height);
        encoder.set_color(color_type);
        encoder.set_depth(bit_depth);
        let mut writer = encoder.write_header().expect("write header");
        writer.write_image_data(data).expect("write image data");
        path
    }

    fn crc32(bytes: &[u8]) -> u32 {
        let mut crc = 0xFFFF_FFFFu32;
        for &b in bytes {
            crc ^= u32::from(b);
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
            }
        }
        !crc
    }

    fn push_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        let crc_start = out.len();
        out.extend_from_slice(chunk_type);
        out.extend_from_slice(data);
        let crc = crc32(&out[crc_start..]);
        out.extend_from_slice(&crc.to_be_bytes());
    }

    fn zlib_uncompressed(raw: &[u8]) -> Vec<u8> {
        let mut out = vec![0x78, 0x01]; // zlib header (no compression)
        let mut offset = 0;
        while offset < raw.len() {
            let chunk_len = (raw.len() - offset).min(65535);
            let is_last = offset + chunk_len == raw.len();
            out.push(if is_last { 0x01 } else { 0x00 });
            let len16 = chunk_len as u16;
            out.extend_from_slice(&len16.to_le_bytes());
            out.extend_from_slice(&(!len16).to_le_bytes());
            out.extend_from_slice(&raw[offset..offset + chunk_len]);
            offset += chunk_len;
        }
        let mut s1 = 1u32;
        let mut s2 = 0u32;
        for &b in raw {
            s1 = (s1 + u32::from(b)) % 65521;
            s2 = (s2 + s1) % 65521;
        }
        let adler = (s2 << 16) | s1;
        out.extend_from_slice(&adler.to_be_bytes());
        out
    }

    /// Writes a valid Adam7-interlaced RGBA8 PNG from a flat `w x h` RGBA grid.
    fn write_adam7_rgba_png(
        dir: &Path,
        name: &str,
        width: u32,
        height: u32,
        pixels: &[[u8; 4]],
    ) -> PathBuf {
        std::fs::create_dir_all(dir).expect("create temp dir");
        let mut raw = Vec::new();
        for &(x_off, x_step, y_off, y_step) in &ADAM7_PASSES {
            let pass_w = adam7_pass_count(width, x_off, x_step);
            let pass_h = adam7_pass_count(height, y_off, y_step);
            if pass_w == 0 || pass_h == 0 {
                continue;
            }
            for line in 0..pass_h {
                raw.push(0); // filter type None
                let sy = y_off + line * y_step;
                for sample in 0..pass_w {
                    let sx = x_off + sample * x_step;
                    raw.extend_from_slice(&pixels[(sy * width + sx) as usize]);
                }
            }
        }

        let mut png_bytes = vec![137, 80, 78, 71, 13, 10, 26, 10];
        let mut ihdr = [0u8; 13];
        ihdr[0..4].copy_from_slice(&width.to_be_bytes());
        ihdr[4..8].copy_from_slice(&height.to_be_bytes());
        ihdr[8] = 8; // 8-bit
        ihdr[9] = 6; // RGBA
        ihdr[12] = 1; // Adam7 interlaced
        push_png_chunk(&mut png_bytes, b"IHDR", &ihdr);
        push_png_chunk(&mut png_bytes, b"IDAT", &zlib_uncompressed(&raw));
        push_png_chunk(&mut png_bytes, b"IEND", &[]);

        let path = dir.join(name);
        std::fs::write(&path, png_bytes).expect("write adam7 png");
        path
    }

    #[test]
    fn downscales_uniform_grayscale_ga_rgb_rgba_without_drift() {
        let dir = unique_temp_dir();

        // Grayscale (123)
        let gray = write_png(
            &dir,
            "gray.png",
            100,
            50,
            ColorType::Grayscale,
            BitDepth::Eight,
            &vec![123u8; 100 * 50],
        );
        let decoded =
            decode_png_streaming_downscale(&gray, 37, 19, Orientation::NoTransforms).unwrap();
        assert_eq!((decoded.width, decoded.height), (37, 19));
        assert_eq!(decoded.source_dimensions(), (100, 50));
        for px in decoded.rgba.chunks_exact(4) {
            assert_eq!(px, &[123, 123, 123, 255]);
        }

        // GrayscaleAlpha (80, 200)
        let mut ga_data = Vec::with_capacity(100 * 50 * 2);
        for _ in 0..(100 * 50) {
            ga_data.extend_from_slice(&[80, 200]);
        }
        let ga = write_png(
            &dir,
            "ga.png",
            100,
            50,
            ColorType::GrayscaleAlpha,
            BitDepth::Eight,
            &ga_data,
        );
        let decoded =
            decode_png_streaming_downscale(&ga, 33, 17, Orientation::NoTransforms).unwrap();
        for px in decoded.rgba.chunks_exact(4) {
            assert_eq!(px, &[80, 80, 80, 200]);
        }

        // RGB (12, 34, 56)
        let mut rgb_data = Vec::with_capacity(100 * 50 * 3);
        for _ in 0..(100 * 50) {
            rgb_data.extend_from_slice(&[12, 34, 56]);
        }
        let rgb = write_png(
            &dir,
            "rgb.png",
            100,
            50,
            ColorType::Rgb,
            BitDepth::Eight,
            &rgb_data,
        );
        let decoded =
            decode_png_streaming_downscale(&rgb, 29, 13, Orientation::NoTransforms).unwrap();
        for px in decoded.rgba.chunks_exact(4) {
            assert_eq!(px, &[12, 34, 56, 255]);
        }

        // RGBA (10, 20, 30, 40)
        let mut rgba_data = Vec::with_capacity(100 * 50 * 4);
        for _ in 0..(100 * 50) {
            rgba_data.extend_from_slice(&[10, 20, 30, 40]);
        }
        let rgba = write_png(
            &dir,
            "rgba.png",
            100,
            50,
            ColorType::Rgba,
            BitDepth::Eight,
            &rgba_data,
        );
        let decoded =
            decode_png_streaming_downscale(&rgba, 41, 23, Orientation::NoTransforms).unwrap();
        for px in decoded.rgba.chunks_exact(4) {
            assert_eq!(px, &[10, 20, 30, 40]);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn expands_indexed_trns_and_strips_16bit_png() {
        let dir = unique_temp_dir();
        std::fs::create_dir_all(&dir).expect("create temp dir");

        // Indexed with tRNS
        let indexed_path = dir.join("indexed.png");
        {
            let file = File::create(&indexed_path).expect("create indexed png");
            let mut encoder = Encoder::new(BufWriter::new(file), 64, 32);
            encoder.set_color(ColorType::Indexed);
            encoder.set_depth(BitDepth::Eight);
            encoder.set_palette(vec![200, 100, 50, 10, 20, 30]);
            encoder.set_trns(vec![128, 255]);
            let mut writer = encoder.write_header().expect("write header");
            writer
                .write_image_data(&vec![0u8; 64 * 32])
                .expect("write indexed data");
        }
        let decoded =
            decode_png_streaming_downscale(&indexed_path, 16, 8, Orientation::NoTransforms)
                .expect("indexed decode");
        assert_eq!((decoded.width, decoded.height), (16, 8));
        assert_eq!(&decoded.rgba[0..4], &[200, 100, 50, 128]);

        // 16-bit RGB (high byte 0xAB, low byte 0x00)
        let mut rgb16 = Vec::with_capacity(64 * 32 * 6);
        for _ in 0..(64 * 32) {
            rgb16.extend_from_slice(&[0xAB, 0x00, 0x42, 0x00, 0x11, 0x00]);
        }
        let rgb16_path = write_png(
            &dir,
            "rgb16.png",
            64,
            32,
            ColorType::Rgb,
            BitDepth::Sixteen,
            &rgb16,
        );
        let decoded = decode_png_streaming_downscale(&rgb16_path, 16, 8, Orientation::NoTransforms)
            .expect("16-bit decode");
        assert_eq!(&decoded.rgba[0..4], &[0xAB, 0x42, 0x11, 255]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn decodes_adam7_interlaced_png_preserving_quadrant_colors() {
        let dir = unique_temp_dir();
        let (w, h) = (32u32, 32u32);
        let mut pixels = vec![[0u8; 4]; (w * h) as usize];
        for y in 0..h {
            for x in 0..w {
                pixels[(y * w + x) as usize] = match (x < w / 2, y < h / 2) {
                    (true, true) => [255, 0, 0, 255],     // top-left: red
                    (false, true) => [0, 255, 0, 255],    // top-right: green
                    (true, false) => [0, 0, 255, 255],    // bottom-left: blue
                    (false, false) => [255, 255, 0, 255], // bottom-right: yellow
                };
            }
        }
        let path = write_adam7_rgba_png(&dir, "adam7.png", w, h, &pixels);

        let decoded = decode_png_streaming_downscale(&path, 8, 8, Orientation::NoTransforms)
            .expect("adam7 decode");
        assert_eq!((decoded.width, decoded.height), (8, 8));
        assert_eq!(decoded.source_dimensions(), (32, 32));

        let px = |x: usize, y: usize| -> &[u8] {
            let i = (y * 8 + x) * 4;
            &decoded.rgba[i..i + 4]
        };
        assert_eq!(px(0, 0), &[255, 0, 0, 255]);
        assert_eq!(px(7, 0), &[0, 255, 0, 255]);
        assert_eq!(px(0, 7), &[0, 0, 255, 255]);
        assert_eq!(px(7, 7), &[255, 255, 0, 255]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn applies_exif_orientation_6_with_swapped_dimensions_and_rotated_corner() {
        let dir = unique_temp_dir();
        // Raw 40x20 raster where only the top-left 20x10 quadrant is bright red,
        // rest is dark blue. Under Orientation::Rotate90 (EXIF 6), raw top-left
        // rotates 90 degrees CW to the display top-right corner, and display
        // dimensions become 20x40.
        let (w, h) = (40u32, 20u32);
        let mut data = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h {
            for x in 0..w {
                if x < 20 && y < 10 {
                    data.extend_from_slice(&[250, 10, 10, 255]);
                } else {
                    data.extend_from_slice(&[10, 10, 250, 255]);
                }
            }
        }
        let path = write_png(
            &dir,
            "rot.png",
            w,
            h,
            ColorType::Rgba,
            BitDepth::Eight,
            &data,
        );

        let decoded =
            decode_png_streaming_downscale(&path, 10, 20, Orientation::Rotate90).expect("rotate90");
        assert_eq!((decoded.width, decoded.height), (10, 20));
        assert_eq!(decoded.source_dimensions(), (20, 40));

        // Top-right corner (x=9, y=0) should be red; top-left (x=0, y=0) should be blue.
        let top_left = &decoded.rgba[0..4];
        let top_right_idx = 9 * 4;
        let top_right = &decoded.rgba[top_right_idx..top_right_idx + 4];
        assert!(
            top_right[0] > 200 && top_right[2] < 50,
            "top_right={top_right:?}"
        );
        assert!(
            top_left[2] > 200 && top_left[0] < 50,
            "top_left={top_left:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_truncated_and_zero_sized_pngs() {
        let dir = unique_temp_dir();
        let valid = write_png(
            &dir,
            "valid.png",
            32,
            32,
            ColorType::Rgb,
            BitDepth::Eight,
            &vec![99u8; 32 * 32 * 3],
        );
        let bytes = std::fs::read(&valid).expect("read png");
        let truncated = dir.join("truncated.png");
        std::fs::write(&truncated, &bytes[..bytes.len() / 2]).expect("write truncated");
        assert!(
            decode_png_streaming_downscale(&truncated, 8, 8, Orientation::NoTransforms).is_err()
        );

        // Craft a 0x10 PNG IHDR
        let mut zero_png = vec![137, 80, 78, 71, 13, 10, 26, 10];
        let mut ihdr = [0u8; 13];
        ihdr[4..8].copy_from_slice(&10u32.to_be_bytes());
        ihdr[8] = 8;
        ihdr[9] = 6;
        push_png_chunk(&mut zero_png, b"IHDR", &ihdr);
        push_png_chunk(&mut zero_png, b"IEND", &[]);
        let zero_path = dir.join("zero.png");
        std::fs::write(&zero_path, zero_png).expect("write zero png");
        assert!(
            decode_png_streaming_downscale(&zero_path, 8, 8, Orientation::NoTransforms).is_err()
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
