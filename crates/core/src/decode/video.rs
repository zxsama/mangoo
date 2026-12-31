//! Bounded independent video segments for players that cannot decode the original.
use anyhow::{ensure, Context};
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::Semaphore;

use crate::decode::subprocess::{wait_with_timeout, ChildWaitOutcome};

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct VideoProbeMetadata {
    pub width: u32,
    pub height: u32,
    pub duration_secs: Option<f64>,
}

/// Choose a default poster seek timestamp several seconds into the video while
/// staying well inside shorter clips.
pub(crate) fn select_video_poster_seek_secs(duration_secs: Option<f64>) -> Option<f64> {
    let duration = duration_secs.filter(|value| value.is_finite() && *value > 0.0)?;
    if duration <= 1.0 {
        None
    } else if duration <= 12.0 {
        Some((duration * 0.25).clamp(1.0, 3.0))
    } else {
        Some((duration * 0.15).clamp(3.0, 5.0))
    }
}

fn parse_video_rotation(stream: &serde_json::Value) -> i64 {
    if let Some(rotation) = stream["tags"]["rotate"]
        .as_str()
        .and_then(|value| value.trim().parse::<i64>().ok())
        .or_else(|| stream["tags"]["rotate"].as_i64())
    {
        return rotation;
    }
    if let Some(side_data) = stream["side_data_list"].as_array() {
        for entry in side_data {
            if let Some(rotation) = entry["rotation"]
                .as_i64()
                .or_else(|| entry["rotation"].as_f64().map(|v| v.round() as i64))
                .or_else(|| {
                    entry["rotation"]
                        .as_str()
                        .and_then(|v| v.trim().parse::<f64>().ok())
                        .map(|v| v.round() as i64)
                })
            {
                return rotation;
            }
        }
    }
    0
}

fn apply_sample_aspect_ratio(width: u32, height: u32, sar: Option<&str>) -> (u32, u32) {
    let Some(sar) = sar else {
        return (width, height);
    };
    let Some((num, den)) = sar.split_once(':') else {
        return (width, height);
    };
    let (Ok(num), Ok(den)) = (num.trim().parse::<u64>(), den.trim().parse::<u64>()) else {
        return (width, height);
    };
    if num == 0 || den == 0 || num == den {
        return (width, height);
    }
    let display_width = ((f64::from(width) * num as f64) / den as f64).round() as u32;
    (display_width.max(1), height)
}

/// Synchronously probe display dimensions (including SAR and rotation) and
/// duration via `ffprobe` for thumbnail generation.
pub(crate) fn probe_video_metadata(path: &Path, timeout: Duration) -> Option<VideoProbeMetadata> {
    let mut command = std::process::Command::new("ffprobe");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let mut child = command
        .args(["-v", "error"])
        .args(INPUT_OPTIONS)
        .args([
            "-select_streams",
            "v",
            "-show_entries",
            "format=duration:stream=codec_type,width,height,duration,sample_aspect_ratio:stream_tags=rotate:stream_side_data=rotation:stream_disposition=attached_pic",
            "-of",
            "json",
            "-i",
        ])
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let ChildWaitOutcome::Exited(status) = wait_with_timeout(&mut child, timeout).ok()? else {
        return None;
    };
    if !status.success() {
        return None;
    }
    let mut stdout_buf = Vec::new();
    child
        .stdout
        .take()?
        .take(256 * 1024)
        .read_to_end(&mut stdout_buf)
        .ok()?;
    let info: serde_json::Value = serde_json::from_slice(&stdout_buf).ok()?;
    let streams = info["streams"].as_array()?;
    let video = streams
        .iter()
        .find(|stream| {
            stream["codec_type"] == "video" && stream["disposition"]["attached_pic"] != 1
        })
        .or_else(|| streams.first())?;
    let raw_width = video["width"].as_u64()? as u32;
    let raw_height = video["height"].as_u64()? as u32;
    if raw_width == 0 || raw_height == 0 {
        return None;
    }
    let (mut width, mut height) =
        apply_sample_aspect_ratio(raw_width, raw_height, video["sample_aspect_ratio"].as_str());
    if parse_video_rotation(video).abs() % 180 == 90 {
        std::mem::swap(&mut width, &mut height);
    }
    let duration_secs = [&video["duration"], &info["format"]["duration"]]
        .into_iter()
        .filter_map(|value| value.as_str()?.parse::<f64>().ok())
        .find(|value| value.is_finite() && *value > 0.0 && *value < 31_536_000.0);
    Some(VideoProbeMetadata {
        width,
        height,
        duration_secs,
    })
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VideoDetailsSummary {
    pub container_format: Option<String>,
    pub duration_secs: Option<f64>,
    pub overall_bitrate_bps: Option<u64>,
    pub video_codec: Option<String>,
    pub video_profile: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub frame_rate: Option<f64>,
    pub video_bitrate_bps: Option<u64>,
    pub pixel_format: Option<String>,
    pub color_space: Option<String>,
    pub color_transfer: Option<String>,
    pub color_primaries: Option<String>,
    pub rotation: Option<i32>,
    pub audio_codec: Option<String>,
    pub audio_profile: Option<String>,
    pub audio_channels: Option<u32>,
    pub audio_channel_layout: Option<String>,
    pub audio_sample_rate_hz: Option<u32>,
    pub audio_bit_depth: Option<u32>,
    pub audio_sample_fmt: Option<String>,
    pub audio_bitrate_bps: Option<u64>,
    pub audio_track_count: Option<u32>,
    pub audio_language: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AudioDetailsSummary {
    pub container_format: Option<String>,
    pub duration_secs: Option<f64>,
    pub overall_bitrate_bps: Option<u64>,
    pub codec: Option<String>,
    pub profile: Option<String>,
    pub channels: Option<u32>,
    pub channel_layout: Option<String>,
    pub sample_rate_hz: Option<u32>,
    pub bit_depth: Option<u32>,
    pub sample_fmt: Option<String>,
    pub bitrate_bps: Option<u64>,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub album_artist: Option<String>,
    pub year: Option<String>,
    pub track: Option<String>,
    pub genre: Option<String>,
}

fn non_empty_str(value: &serde_json::Value) -> Option<String> {
    let trimmed = value.as_str()?.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("unknown") || trimmed == "N/A" {
        return None;
    }
    Some(trimmed.to_string())
}

fn find_tag_ci(tags: &serde_json::Value, keys: &[&str]) -> Option<String> {
    let map = tags.as_object()?;
    for key in keys {
        for (tag_key, tag_val) in map {
            if tag_key.eq_ignore_ascii_case(key) {
                if let Some(value) = non_empty_str(tag_val) {
                    return Some(value);
                }
            }
        }
    }
    None
}

fn parse_stream_bitrate_bps(stream: &serde_json::Value) -> Option<u64> {
    if let Some(bitrate) = parse_u64_field(&stream["bit_rate"]) {
        return Some(bitrate);
    }
    let tags = stream["tags"].as_object()?;
    for (key, value) in tags {
        if key.eq_ignore_ascii_case("bps") || key.to_ascii_lowercase().starts_with("bps-") {
            if let Some(bitrate) = parse_u64_field(value) {
                return Some(bitrate);
            }
        }
    }
    None
}

fn parse_audio_bit_depth(stream: &serde_json::Value) -> Option<u32> {
    parse_u64_field(&stream["bits_per_raw_sample"])
        .or_else(|| parse_u64_field(&stream["bits_per_sample"]))
        .and_then(|v| u32::try_from(v).ok())
        .filter(|v| (1..=64).contains(v))
}

fn parse_audio_language(stream: &serde_json::Value) -> Option<String> {
    find_tag_ci(&stream["tags"], &["language"]).filter(|lang| !lang.eq_ignore_ascii_case("und"))
}

fn parse_u64_field(value: &serde_json::Value) -> Option<u64> {
    if let Some(v) = value.as_u64() {
        return (v > 0).then_some(v);
    }
    value
        .as_str()?
        .trim()
        .parse::<u64>()
        .ok()
        .filter(|v| *v > 0)
}

fn parse_f64_field(value: &serde_json::Value) -> Option<f64> {
    let parsed = value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse::<f64>().ok())?;
    (parsed.is_finite() && parsed > 0.0).then_some(parsed)
}

fn parse_frame_rate(raw: Option<&str>) -> Option<f64> {
    let raw = raw?.trim();
    if raw.is_empty() || raw == "0/0" {
        return None;
    }
    let fps = if let Some((num, den)) = raw.split_once('/') {
        let num = num.trim().parse::<f64>().ok()?;
        let den = den.trim().parse::<f64>().ok()?;
        if !num.is_finite() || !den.is_finite() || num <= 0.0 || den <= 0.0 {
            return None;
        }
        num / den
    } else {
        raw.parse::<f64>().ok()?
    };
    if !fps.is_finite() || fps <= 0.0 || fps > 1000.0 {
        return None;
    }
    Some((fps * 1000.0).round() / 1000.0)
}

fn parse_video_details_json(info: &serde_json::Value) -> Option<VideoDetailsSummary> {
    let format = &info["format"];
    let streams = info["streams"].as_array()?;
    let video = streams
        .iter()
        .find(|stream| {
            stream["codec_type"] == "video" && stream["disposition"]["attached_pic"] != 1
        })
        .or_else(|| {
            streams
                .iter()
                .find(|stream| stream["codec_type"] == "video")
        });
    let audio_streams: Vec<&serde_json::Value> = streams
        .iter()
        .filter(|stream| stream["codec_type"] == "audio")
        .collect();
    let audio = audio_streams.first().copied();
    let audio_track_count = u32::try_from(audio_streams.len()).ok();

    let (width, height, rotation) = if let Some(v) = video {
        let raw_w = v["width"].as_u64().and_then(|val| u32::try_from(val).ok());
        let raw_h = v["height"].as_u64().and_then(|val| u32::try_from(val).ok());
        let rot = parse_video_rotation(v);
        match (raw_w, raw_h) {
            (Some(w), Some(h)) if w > 0 && h > 0 => {
                let (mut dw, mut dh) =
                    apply_sample_aspect_ratio(w, h, v["sample_aspect_ratio"].as_str());
                if rot.abs() % 180 == 90 {
                    std::mem::swap(&mut dw, &mut dh);
                }
                (Some(dw), Some(dh), (rot != 0).then_some(rot))
            }
            _ => (None, None, (rot != 0).then_some(rot)),
        }
    } else {
        (None, None, None)
    };

    let duration_secs = video
        .and_then(|v| parse_f64_field(&v["duration"]))
        .or_else(|| parse_f64_field(&format["duration"]))
        .filter(|value| *value < 31_536_000.0);

    let frame_rate = video.and_then(|v| {
        parse_frame_rate(v["avg_frame_rate"].as_str())
            .or_else(|| parse_frame_rate(v["r_frame_rate"].as_str()))
    });

    let summary = VideoDetailsSummary {
        container_format: non_empty_str(&format["format_name"]),
        duration_secs,
        overall_bitrate_bps: parse_u64_field(&format["bit_rate"]),
        video_codec: video.and_then(|v| non_empty_str(&v["codec_name"])),
        video_profile: video.and_then(|v| non_empty_str(&v["profile"])),
        width,
        height,
        frame_rate,
        video_bitrate_bps: video.and_then(parse_stream_bitrate_bps),
        pixel_format: video.and_then(|v| non_empty_str(&v["pix_fmt"])),
        color_space: video.and_then(|v| non_empty_str(&v["color_space"])),
        color_transfer: video.and_then(|v| non_empty_str(&v["color_transfer"])),
        color_primaries: video.and_then(|v| non_empty_str(&v["color_primaries"])),
        rotation: rotation.and_then(|value| i32::try_from(value).ok()),
        audio_codec: audio.and_then(|a| non_empty_str(&a["codec_name"])),
        audio_profile: audio.and_then(|a| non_empty_str(&a["profile"])),
        audio_channels: audio
            .and_then(|a| a["channels"].as_u64())
            .and_then(|v| u32::try_from(v).ok())
            .filter(|v| *v > 0),
        audio_channel_layout: audio.and_then(|a| non_empty_str(&a["channel_layout"])),
        audio_sample_rate_hz: audio
            .and_then(|a| parse_u64_field(&a["sample_rate"]))
            .and_then(|v| u32::try_from(v).ok()),
        audio_bit_depth: audio.and_then(parse_audio_bit_depth),
        audio_sample_fmt: audio.and_then(|a| non_empty_str(&a["sample_fmt"])),
        audio_bitrate_bps: audio.and_then(parse_stream_bitrate_bps),
        audio_track_count,
        audio_language: audio.and_then(parse_audio_language),
    };

    if summary.video_codec.is_none()
        && summary.audio_codec.is_none()
        && summary.container_format.is_none()
        && summary.duration_secs.is_none()
    {
        return None;
    }
    Some(summary)
}

fn parse_audio_details_json(info: &serde_json::Value) -> Option<AudioDetailsSummary> {
    let format = &info["format"];
    let streams = info["streams"].as_array()?;
    let audio = streams
        .iter()
        .find(|stream| stream["codec_type"] == "audio");

    let duration_secs = audio
        .and_then(|a| parse_f64_field(&a["duration"]))
        .or_else(|| parse_f64_field(&format["duration"]))
        .filter(|value| *value < 31_536_000.0);

    let overall_bitrate_bps = parse_u64_field(&format["bit_rate"]);
    let stream_bitrate_bps = audio.and_then(parse_stream_bitrate_bps);
    let lookup_tag = |keys: &[&str]| {
        find_tag_ci(&format["tags"], keys)
            .or_else(|| audio.and_then(|a| find_tag_ci(&a["tags"], keys)))
    };

    let summary = AudioDetailsSummary {
        container_format: non_empty_str(&format["format_name"]),
        duration_secs,
        overall_bitrate_bps,
        codec: audio.and_then(|a| non_empty_str(&a["codec_name"])),
        profile: audio.and_then(|a| non_empty_str(&a["profile"])),
        channels: audio
            .and_then(|a| a["channels"].as_u64())
            .and_then(|v| u32::try_from(v).ok())
            .filter(|v| *v > 0),
        channel_layout: audio.and_then(|a| non_empty_str(&a["channel_layout"])),
        sample_rate_hz: audio
            .and_then(|a| parse_u64_field(&a["sample_rate"]))
            .and_then(|v| u32::try_from(v).ok()),
        bit_depth: audio.and_then(parse_audio_bit_depth),
        sample_fmt: audio.and_then(|a| non_empty_str(&a["sample_fmt"])),
        bitrate_bps: stream_bitrate_bps.or(overall_bitrate_bps),
        title: lookup_tag(&["title"]),
        artist: lookup_tag(&["artist"]),
        album: lookup_tag(&["album"]),
        album_artist: lookup_tag(&["album_artist", "albumartist"]),
        year: lookup_tag(&["date", "year", "creation_time"]).map(|raw| {
            if raw.len() >= 4 && raw.as_bytes()[..4].iter().all(|b| b.is_ascii_digit()) {
                raw[..4].to_string()
            } else {
                raw
            }
        }),
        track: lookup_tag(&["track", "tracknumber"]),
        genre: lookup_tag(&["genre"]),
    };

    if summary.codec.is_none()
        && summary.container_format.is_none()
        && summary.duration_secs.is_none()
    {
        return None;
    }
    Some(summary)
}

fn run_ffprobe_json(
    path: &Path,
    input_options: &[&str],
    show_entries: &str,
    timeout: Duration,
) -> Option<serde_json::Value> {
    let mut command = std::process::Command::new("ffprobe");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let mut child = command
        .args(["-v", "error"])
        .args(input_options)
        .args(["-show_entries", show_entries, "-of", "json", "-i"])
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let ChildWaitOutcome::Exited(status) = wait_with_timeout(&mut child, timeout).ok()? else {
        return None;
    };
    if !status.success() {
        return None;
    }
    let mut stdout_buf = Vec::new();
    child
        .stdout
        .take()?
        .take(512 * 1024)
        .read_to_end(&mut stdout_buf)
        .ok()?;
    serde_json::from_slice(&stdout_buf).ok()
}

/// Synchronously probe container, video, and audio stream details via `ffprobe`
/// for the inspector's collapsible video information section.
pub(crate) fn probe_video_details(path: &Path, timeout: Duration) -> Option<VideoDetailsSummary> {
    let info = run_ffprobe_json(
        path,
        &INPUT_OPTIONS,
        "format=format_name,duration,bit_rate:stream=codec_type,codec_name,profile,width,height,sample_aspect_ratio,avg_frame_rate,r_frame_rate,bit_rate,duration,pix_fmt,color_space,color_transfer,color_primaries,channels,channel_layout,sample_rate,bits_per_raw_sample,bits_per_sample,sample_fmt:stream_tags:stream_side_data=rotation:stream_disposition=attached_pic",
        timeout,
    )?;
    parse_video_details_json(&info)
}

const AUDIO_INPUT_OPTIONS: [&str; 4] = [
    "-protocol_whitelist",
    "file",
    "-format_whitelist",
    "mp3,wav,flac,aac,ogg,mov,mp4,m4a,3gp,3g2,mj2,aiff,ac3,eac3,ape,dts,dtshd,matroska,webm,asf,amr,wv,caf,dsf,tta,mpc,mpc8,au",
];

/// Synchronously probe container, audio stream, and tag details via `ffprobe`
/// for the inspector's collapsible audio information section.
pub(crate) fn probe_audio_details(path: &Path, timeout: Duration) -> Option<AudioDetailsSummary> {
    let info = run_ffprobe_json(
        path,
        &AUDIO_INPUT_OPTIONS,
        "format=format_name,duration,bit_rate:format_tags:stream=codec_type,codec_name,profile,bit_rate,duration,channels,channel_layout,sample_rate,bits_per_raw_sample,bits_per_sample,sample_fmt:stream_tags",
        timeout,
    )?;
    parse_audio_details_json(&info)
}

static WORKERS: Semaphore = Semaphore::const_new(2);
const SEGMENT_SECONDS: u32 = 2;
const MAX_SEGMENT_BYTES: u64 = 8 * 1024 * 1024;
pub(crate) const INPUT_OPTIONS: [&str; 4] = [
    "-protocol_whitelist",
    "file",
    "-format_whitelist",
    "asf,avi,flv,mpeg,mpegts,mpegvideo,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg,mxf,rm",
];

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Compatibility {
    pub duration: f64,
    has_audio: bool,
    segment_seconds: u32,
    video_codec: Option<String>,
    audio_codec: Option<String>,
}

impl Compatibility {
    pub fn contains(&self, index: u32) -> bool {
        f64::from(index) * f64::from(self.segment_seconds) < self.duration
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Profile {
    Hover,
    Preview,
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SegmentFormat {
    #[default]
    Mp4,
    Webm,
}

impl SegmentFormat {
    pub(crate) fn content_type(self) -> &'static str {
        match self {
            Self::Mp4 => "video/mp4",
            Self::Webm => "video/webm",
        }
    }
}

async fn output(mut command: Command, path: &Path, limit: u64) -> anyhow::Result<Vec<u8>> {
    let _permit = WORKERS.acquire().await?;
    let source = path.to_path_buf();
    let _pinned =
        tokio::task::spawn_blocking(move || crate::sync::file_policy::open_source(&source))
            .await??;
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut stdout = child
        .stdout
        .take()
        .context("no decoder output")?
        .take(limit + 1);
    tokio::time::timeout(Duration::from_secs(15), async {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).await?;
        ensure!(
            !bytes.is_empty() && bytes.len() as u64 <= limit,
            "invalid video output size"
        );
        ensure!(child.wait().await?.success(), "video decode failed");
        Ok(bytes)
    })
    .await?
}

pub(crate) async fn inspect(path: &Path) -> anyhow::Result<Compatibility> {
    let mut command = Command::new("ffprobe");
    command
        .args(["-v", "error"])
        .args(INPUT_OPTIONS)
        .args([
            "-show_entries",
            "format=duration:stream=codec_type,codec_name,duration:stream_disposition=attached_pic,default",
            "-of",
            "json",
            "-i",
        ])
        .arg(path);
    let data = output(command, path, 256 * 1024).await?;
    let info: serde_json::Value = serde_json::from_slice(&data)?;
    let streams = info["streams"]
        .as_array()
        .context("video streams missing")?;
    let video = streams
        .iter()
        .find(|stream| {
            stream["codec_type"] == "video" && stream["disposition"]["attached_pic"] != 1
        })
        .context("video track missing")?;
    let duration = [&video["duration"], &info["format"]["duration"]]
        .into_iter()
        .filter_map(|value| value.as_str()?.parse::<f64>().ok())
        .find(|value| value.is_finite() && *value > 0.0 && *value < 31_536_000.0)
        .context("video duration missing")?;
    let video_codec = video["codec_name"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_ascii_lowercase());
    let audio = streams
        .iter()
        .find(|stream| stream["codec_type"] == "audio" && stream["disposition"]["default"] == 1)
        .or_else(|| {
            streams
                .iter()
                .find(|stream| stream["codec_type"] == "audio")
        });
    let audio_codec = audio
        .and_then(|stream| stream["codec_name"].as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_ascii_lowercase());
    Ok(Compatibility {
        duration,
        has_audio: audio.is_some(),
        segment_seconds: SEGMENT_SECONDS,
        video_codec,
        audio_codec,
    })
}

pub(crate) async fn segment(
    path: &Path,
    info: &Compatibility,
    index: u32,
    profile: Profile,
    format: SegmentFormat,
) -> anyhow::Result<Vec<u8>> {
    ensure!(info.contains(index), "segment out of range");
    let hover = matches!(profile, Profile::Hover);
    let mut command = Command::new("ffmpeg");
    command
        .args(["-nostdin", "-v", "error"])
        .args(INPUT_OPTIONS)
        .args(["-threads", "2", "-ss"])
        .arg((index * SEGMENT_SECONDS).to_string())
        .arg("-i")
        .arg(path)
        .arg("-t")
        .arg(SEGMENT_SECONDS.to_string())
        .args(["-avoid_negative_ts", "make_zero"])
        .args(["-map", "0:V:0", "-filter_threads", "2", "-vf"])
        .arg(if hover {
            "fps=15,scale=w='min(480,iw)':h='min(480,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1"
        } else {
            "fps=30,scale=w='min(1920,iw)':h='min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1"
        });
    match format {
        SegmentFormat::Mp4 => {
            command.args([
                "-c:v",
                "libx264",
                "-threads",
                "3",
                "-preset",
                if hover { "ultrafast" } else { "veryfast" },
                "-profile:v",
                "main",
                "-level",
                "4.1",
                "-pix_fmt",
                "yuv420p",
                "-bf",
                "0",
                "-g",
                "60",
                "-crf",
                if hover { "27" } else { "21" },
                "-maxrate",
                if hover { "1M" } else { "8M" },
                "-bufsize",
                "8M",
            ]);
            if info.has_audio && !hover {
                command.args([
                    "-map",
                    "0:a:0?",
                    "-af",
                    "aresample=async=1:first_pts=0",
                    "-c:a",
                    "aac",
                    "-ac",
                    "2",
                    "-ar",
                    "48000",
                    "-b:a",
                    "128k",
                ]);
            } else {
                command.arg("-an");
            }
            command.args([
                "-map_metadata",
                "-1",
                "-map_chapters",
                "-1",
                "-movflags",
                "+frag_keyframe+empty_moov+default_base_moof",
                "-f",
                "mp4",
                "pipe:1",
            ]);
        }
        SegmentFormat::Webm => {
            command.args([
                "-c:v",
                "libvpx",
                "-threads",
                "3",
                "-deadline",
                "realtime",
                "-cpu-used",
                if hover { "8" } else { "6" },
                "-pix_fmt",
                "yuv420p",
                "-g",
                "60",
                "-crf",
                if hover { "28" } else { "22" },
                "-b:v",
                if hover { "1M" } else { "4M" },
            ]);
            if info.has_audio && !hover {
                command.args([
                    "-map",
                    "0:a:0?",
                    "-af",
                    "aresample=async=1:first_pts=0",
                    "-c:a",
                    "libopus",
                    "-ac",
                    "2",
                    "-ar",
                    "48000",
                    "-b:a",
                    "128k",
                ]);
            } else {
                command.arg("-an");
            }
            command.args([
                "-map_metadata",
                "-1",
                "-map_chapters",
                "-1",
                "-f",
                "webm",
                "pipe:1",
            ]);
        }
    }
    let bytes = output(command, path, MAX_SEGMENT_BYTES).await?;
    match format {
        SegmentFormat::Mp4 => ensure!(
            bytes.windows(4).any(|chunk| chunk == b"moof"),
            "empty segment"
        ),
        SegmentFormat::Webm => ensure!(
            bytes
                .windows(4)
                .any(|chunk| chunk == [0x1F, 0x43, 0xB6, 0x75]),
            "empty webm segment"
        ),
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn select_video_poster_seek_secs_picks_multi_second_frame_for_normal_videos() {
        assert_eq!(select_video_poster_seek_secs(None), None);
        assert_eq!(select_video_poster_seek_secs(Some(0.0)), None);
        assert_eq!(select_video_poster_seek_secs(Some(0.8)), None);
        assert_eq!(select_video_poster_seek_secs(Some(4.0)), Some(1.0));
        assert_eq!(select_video_poster_seek_secs(Some(8.0)), Some(2.0));
        assert_eq!(select_video_poster_seek_secs(Some(12.0)), Some(3.0));
        assert_eq!(select_video_poster_seek_secs(Some(20.0)), Some(3.0));
        assert_eq!(select_video_poster_seek_secs(Some(30.0)), Some(4.5));
        assert_eq!(select_video_poster_seek_secs(Some(120.0)), Some(5.0));
    }

    #[test]
    fn apply_sample_aspect_ratio_and_rotation_preserve_display_dimensions() {
        assert_eq!(
            apply_sample_aspect_ratio(1920, 1080, Some("1:1")),
            (1920, 1080)
        );
        assert_eq!(
            apply_sample_aspect_ratio(1440, 1080, Some("4:3")),
            (1920, 1080)
        );
        assert_eq!(
            apply_sample_aspect_ratio(1920, 1080, Some("0:1")),
            (1920, 1080)
        );
        assert_eq!(
            parse_video_rotation(&serde_json::json!({ "tags": { "rotate": "90" } })),
            90
        );
        assert_eq!(
            parse_video_rotation(&serde_json::json!({
                "side_data_list": [{ "rotation": -90 }]
            })),
            -90
        );
    }

    #[test]
    fn parse_video_details_json_extracts_video_and_audio_streams() {
        let payload = serde_json::json!({
            "format": {
                "format_name": "mov,mp4,m4a,3gp,3g2,mj2",
                "duration": "125.500",
                "bit_rate": "8450000"
            },
            "streams": [
                {
                    "codec_type": "video",
                    "codec_name": "hevc",
                    "profile": "Main 10",
                    "width": 1920,
                    "height": 1080,
                    "sample_aspect_ratio": "1:1",
                    "avg_frame_rate": "30000/1001",
                    "bit_rate": "8100000",
                    "pix_fmt": "yuv420p10le",
                    "color_space": "bt2020nc",
                    "color_transfer": "smpte2084",
                    "color_primaries": "bt2020",
                    "disposition": { "attached_pic": 0 }
                },
                {
                    "codec_type": "audio",
                    "codec_name": "aac",
                    "profile": "LC",
                    "channels": 2,
                    "channel_layout": "stereo",
                    "sample_rate": "48000",
                    "sample_fmt": "fltp",
                    "tags": {
                        "BPS-eng": "192000",
                        "language": "jpn"
                    }
                },
                {
                    "codec_type": "audio",
                    "codec_name": "ac3",
                    "channels": 6,
                    "channel_layout": "5.1(side)",
                    "sample_rate": "48000",
                    "bit_rate": "640000"
                }
            ]
        });
        let parsed = parse_video_details_json(&payload).expect("expected parsed video details");
        assert_eq!(parsed.video_codec.as_deref(), Some("hevc"));
        assert_eq!(parsed.video_profile.as_deref(), Some("Main 10"));
        assert_eq!(parsed.width, Some(1920));
        assert_eq!(parsed.height, Some(1080));
        assert_eq!(parsed.frame_rate, Some(29.97));
        assert_eq!(parsed.video_bitrate_bps, Some(8_100_000));
        assert_eq!(parsed.pixel_format.as_deref(), Some("yuv420p10le"));
        assert_eq!(parsed.color_transfer.as_deref(), Some("smpte2084"));
        assert_eq!(parsed.audio_codec.as_deref(), Some("aac"));
        assert_eq!(parsed.audio_profile.as_deref(), Some("LC"));
        assert_eq!(parsed.audio_channels, Some(2));
        assert_eq!(parsed.audio_sample_rate_hz, Some(48_000));
        assert_eq!(parsed.audio_bit_depth, None);
        assert_eq!(parsed.audio_sample_fmt.as_deref(), Some("fltp"));
        assert_eq!(parsed.audio_bitrate_bps, Some(192_000));
        assert_eq!(parsed.audio_track_count, Some(2));
        assert_eq!(parsed.audio_language.as_deref(), Some("jpn"));
    }

    #[test]
    fn parse_audio_details_json_extracts_stream_and_container_tags() {
        let payload = serde_json::json!({
            "format": {
                "format_name": "flac",
                "duration": "243.120",
                "bit_rate": "1654000",
                "tags": {
                    "TITLE": "Midnight City",
                    "ARTIST": "M83",
                    "ALBUM": "Hurry Up, We're Dreaming",
                    "DATE": "2011-10-18",
                    "track": "2/22",
                    "GENRE": "Electronic"
                }
            },
            "streams": [
                {
                    "codec_type": "audio",
                    "codec_name": "flac",
                    "channels": 2,
                    "channel_layout": "stereo",
                    "sample_rate": "96000",
                    "bits_per_raw_sample": "24",
                    "sample_fmt": "s32"
                }
            ]
        });
        let parsed = parse_audio_details_json(&payload).expect("expected parsed audio details");
        assert_eq!(parsed.container_format.as_deref(), Some("flac"));
        assert_eq!(parsed.duration_secs, Some(243.12));
        assert_eq!(parsed.codec.as_deref(), Some("flac"));
        assert_eq!(parsed.channels, Some(2));
        assert_eq!(parsed.channel_layout.as_deref(), Some("stereo"));
        assert_eq!(parsed.sample_rate_hz, Some(96_000));
        assert_eq!(parsed.bit_depth, Some(24));
        assert_eq!(parsed.sample_fmt.as_deref(), Some("s32"));
        assert_eq!(parsed.bitrate_bps, Some(1_654_000));
        assert_eq!(parsed.title.as_deref(), Some("Midnight City"));
        assert_eq!(parsed.artist.as_deref(), Some("M83"));
        assert_eq!(parsed.album.as_deref(), Some("Hurry Up, We're Dreaming"));
        assert_eq!(parsed.year.as_deref(), Some("2011"));
        assert_eq!(parsed.track.as_deref(), Some("2/22"));
        assert_eq!(parsed.genre.as_deref(), Some("Electronic"));
    }
}
