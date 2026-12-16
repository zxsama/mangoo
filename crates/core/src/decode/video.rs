//! Bounded independent video segments for players that cannot decode the original.
use anyhow::{ensure, Context};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::Semaphore;

static WORKERS: Semaphore = Semaphore::const_new(2);
const SEGMENT_SECONDS: u32 = 2;
const MAX_SEGMENT_BYTES: u64 = 8 * 1024 * 1024;
pub(crate) const INPUT_OPTIONS: [&str; 4] = [
    "-protocol_whitelist",
    "file",
    "-format_whitelist",
    "asf,avi,flv,mpeg,mpegts,mpegvideo,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg,mxf,rm",
];

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Compatibility {
    pub duration: f64,
    has_audio: bool,
    segment_seconds: u32,
}

impl Compatibility {
    pub fn contains(self, index: u32) -> bool {
        f64::from(index) * f64::from(self.segment_seconds) < self.duration
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Profile {
    Hover,
    Preview,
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
            "format=duration:stream=codec_type,duration:stream_disposition=attached_pic",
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
    Ok(Compatibility {
        duration,
        has_audio: streams.iter().any(|stream| stream["codec_type"] == "audio"),
        segment_seconds: SEGMENT_SECONDS,
    })
}

pub(crate) async fn segment(
    path: &Path,
    info: Compatibility,
    index: u32,
    profile: Profile,
) -> anyhow::Result<Vec<u8>> {
    ensure!(info.contains(index), "segment out of range");
    let hover = matches!(profile, Profile::Hover);
    let mut command = Command::new("ffmpeg");
    command.args(["-nostdin", "-v", "error"]).args(INPUT_OPTIONS)
        .args(["-threads", "2", "-ss"]).arg((index * SEGMENT_SECONDS).to_string())
        .arg("-i").arg(path).arg("-t").arg(SEGMENT_SECONDS.to_string())
        .args(["-map", "0:V:0", "-filter_threads", "2", "-vf"])
        .arg(if hover {
            "fps=15,scale=w='min(480,iw)':h='min(480,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1"
        } else {
            "fps=30,scale=w='min(1920,iw)':h='min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1"
        })
        .args(["-c:v", "libx264", "-threads", "3", "-preset", if hover { "ultrafast" } else { "veryfast" },
            "-profile:v", "main", "-level", "4.1", "-pix_fmt", "yuv420p", "-bf", "0", "-g", "60",
            "-crf", if hover { "27" } else { "21" }, "-maxrate", if hover { "1M" } else { "8M" }, "-bufsize", "8M"]);
    if info.has_audio && !hover {
        command.args([
            "-map", "0:a:0", "-c:a", "aac", "-ac", "2", "-ar", "48000", "-b:a", "128k",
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
    let bytes = output(command, path, MAX_SEGMENT_BYTES).await?;
    ensure!(
        bytes.windows(4).any(|chunk| chunk == b"moof"),
        "empty segment"
    );
    Ok(bytes)
}
