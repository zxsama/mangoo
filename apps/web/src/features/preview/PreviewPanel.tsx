import { Check, Copy } from "../../design/icons";
import { FolderAppearanceEditor } from "../library/FolderAppearanceEditor";
import { FolderGlyph } from "../library/FolderGlyph";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type {
  AudioDetailsSummary,
  FolderRecord,
  ImageViewerExif,
  MediaDetailsResponse,
  MediaRecord,
  ThumbnailResponse,
  VideoDetailsSummary
} from "@mangoo/core-client";
import { copyText } from "../../core/desktop";
import { fileNameError } from "../file-ops/fileName";
import { MediaLoadingRing } from "../loading/MediaLoadingRing";
import { MediaPreview } from "./MediaPreview";
import { fileTypeLabel, formatByteSize, resolveFileFormat } from "../media-grid/fileFormat";
import { FileFormatBadge } from "../media-grid/FileFormatArtwork";
import { isThumbnailUnavailable } from "../../core/mediaResources";
import { InspectorHistogram } from "./InspectorHistogram";
import { InspectorSection } from "./InspectorSection";
import "./inspector.css";

export interface DoublePageInspectorEntry {
  media: MediaRecord;
  pageNumber: number;
  side: "left" | "right";
}

export interface FolderInspectorDetails {
  folderId: number;
  rootId: number;
  parentId: number | null;
  name: string;
  status: string;
  mtime: number | null;
  createdAt?: number | null;
  icon: string | null;
  color: string | null;
  relativePath: string;
  fullPath: string;
  directFileCount: number;
  directMediaCount: number;
  directSubfolderCount: number;
  recursiveFileCount: number;
  recursiveMediaCount: number;
  recursiveSubfolderCount: number;
  directSizeBytes: number;
  totalSizeBytes: number;
  coverFileId: number | null;
}

interface PreviewPanelProps {
  selectedFolder: FolderRecord | null;
  selectedFolderDetails?: FolderInspectorDetails | null;
  selectedFolderPath?: string | null;
  parentFolderName?: string;
  selectedFolderCoverMedia: MediaRecord[];
  selectedFolderCoverPending?: boolean;
  selectedFolderCoverThumbnail?: ThumbnailResponse;
  selectedMedia: MediaRecord | null;
  selectedMediaDetails?: MediaDetailsResponse | null;
  activeVideoElement?: HTMLVideoElement | null;
  thumbnail?: ThumbnailResponse;
  thumbnailsByMediaId?: Record<number, ThumbnailResponse>;
  measuredDimensionsByMediaId?: Record<number, { width: number; height: number }>;
  doublePageMedia?: readonly DoublePageInspectorEntry[];
  onSelectMediaId?: (mediaId: number) => void;
  onRenameFile?: (
    fileId: number,
    newName: string
  ) => Promise<{ ok: boolean; error?: string; message?: string }> | void;
  onRenameFolder?: (
    folderId: number,
    newName: string
  ) => Promise<{ ok: boolean; error?: string; message?: string }> | void;
  onUpdateFolderAppearance?: (
    folder: FolderRecord,
    icon: string,
    color: string
  ) => Promise<void> | void;
  showPreviewImage?: boolean;
  suppressEmptyState?: boolean;
  children?: ReactNode;
}

function splitFileNameStemAndExt(name: string, ext?: string | null): { stem: string; ext: string } {
  const normalizedExt = ext?.trim() ?? "";
  if (
    normalizedExt.length > 0 &&
    name.length > normalizedExt.length &&
    name.toLowerCase().endsWith(normalizedExt.toLowerCase())
  ) {
    const splitIndex = name.length - normalizedExt.length;
    return {
      stem: name.slice(0, splitIndex),
      ext: name.slice(splitIndex)
    };
  }
  const lastDot = name.lastIndexOf(".");
  if (lastDot > 0) {
    return {
      stem: name.slice(0, lastDot),
      ext: name.slice(lastDot)
    };
  }
  return { stem: name, ext: "" };
}

function formatAspectRatio(width: number, height: number): string | null {
  if (width <= 0 || height <= 0) return null;
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const divisor = gcd(Math.round(width), Math.round(height));
  const rw = Math.round(width / divisor);
  const rh = Math.round(height / divisor);
  if (rw <= 24 && rh <= 24) {
    return `${rw}:${rh}`;
  }
  const ratio = width / height;
  if (ratio >= 1) {
    return `${ratio.toFixed(2).replace(/\.00$/, "")}:1`;
  }
  return `1:${(height / width).toFixed(2).replace(/\.00$/, "")}`;
}

function isValidUnixSeconds(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 8.64e12;
}

function formatExifDateTime(raw: string): string {
  const trimmed = raw.trim();
  const match = /^(\d{4}):(\d{2}):(\d{2})(.*)$/.exec(trimmed);
  return match ? `${match[1]}/${match[2]}/${match[3]}${match[4]}` : trimmed;
}

function buildExifRows(exif: ImageViewerExif | null | undefined): Array<{ label: string; value: string }> {
  if (!exif) return [];
  const rows: Array<{ label: string; value: string }> = [];
  const push = (label: string, value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) rows.push({ label, value: trimmed });
  };

  if (exif.dateTimeOriginal) {
    push("拍摄时间", formatExifDateTime(exif.dateTimeOriginal));
  }

  const make = exif.make?.trim() ?? "";
  const model = exif.model?.trim() ?? "";
  if (make && model) {
    push("相机", model.toLowerCase().startsWith(make.toLowerCase()) ? model : `${make} ${model}`);
  } else if (model || make) {
    push("相机", model || make);
  }

  push("镜头", exif.lensModel);

  if (typeof exif.focalLengthMm === "number" && Number.isFinite(exif.focalLengthMm) && exif.focalLengthMm > 0) {
    const focal = `${Number(exif.focalLengthMm.toFixed(1))} mm`;
    const eq35 =
      typeof exif.focalLength35mm === "number" &&
      exif.focalLength35mm > 0 &&
      Math.round(exif.focalLengthMm) !== exif.focalLength35mm
        ? `（等效 ${exif.focalLength35mm} mm）`
        : "";
    push("焦距", `${focal}${eq35}`);
  } else if (typeof exif.focalLength35mm === "number" && exif.focalLength35mm > 0) {
    push("焦距", `${exif.focalLength35mm} mm`);
  }

  if (typeof exif.fNumber === "number" && Number.isFinite(exif.fNumber) && exif.fNumber > 0) {
    push("光圈", `f/${Number(exif.fNumber.toFixed(1))}`);
  }
  if (exif.exposureTime?.trim()) {
    const exp = exif.exposureTime.trim();
    push("快门", exp.endsWith("s") ? exp : `${exp} s`);
  }
  if (typeof exif.iso === "number" && exif.iso > 0) {
    push("ISO", String(exif.iso));
  }
  if (typeof exif.exposureBiasEv === "number" && Number.isFinite(exif.exposureBiasEv)) {
    const rounded = Number(exif.exposureBiasEv.toFixed(2));
    const sign = rounded > 0 ? "+" : "";
    push("曝光补偿", `${sign}${rounded} EV`);
  }
  push("曝光程序", exif.exposureProgram);
  push("测光模式", exif.meteringMode);
  push("闪光灯", exif.flash);
  push("白平衡", exif.whiteBalance);
  push("色彩空间", exif.colorSpace);
  push("软件", exif.software);
  push("作者", exif.artist);
  push("版权", exif.copyright);

  if (
    typeof exif.gpsLatitude === "number" &&
    Number.isFinite(exif.gpsLatitude) &&
    typeof exif.gpsLongitude === "number" &&
    Number.isFinite(exif.gpsLongitude)
  ) {
    const lat = `${Math.abs(exif.gpsLatitude).toFixed(5)}°${exif.gpsLatitude >= 0 ? "N" : "S"}`;
    const lon = `${Math.abs(exif.gpsLongitude).toFixed(5)}°${exif.gpsLongitude >= 0 ? "E" : "W"}`;
    const alt =
      typeof exif.gpsAltitudeM === "number" && Number.isFinite(exif.gpsAltitudeM)
        ? ` · ${Math.round(exif.gpsAltitudeM)} m`
        : "";
    push("位置坐标", `${lat}, ${lon}${alt}`);
  }

  return rows;
}

function formatVideoCodecName(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const map: Record<string, string> = {
    h264: "H.264 (AVC)",
    avc1: "H.264 (AVC)",
    hevc: "HEVC (H.265)",
    h265: "HEVC (H.265)",
    av1: "AV1",
    vp9: "VP9",
    vp8: "VP8",
    mpeg4: "MPEG-4",
    mpeg2video: "MPEG-2",
    prores: "Apple ProRes",
    dnxhd: "DNxHD",
    mjpeg: "Motion JPEG",
    aac: "AAC",
    opus: "Opus",
    mp3: "MP3",
    mp2: "MP2",
    flac: "FLAC",
    ac3: "AC-3",
    eac3: "E-AC-3",
    truehd: "Dolby TrueHD",
    mlp: "MLP",
    dts: "DTS",
    vorbis: "Vorbis",
    alac: "ALAC",
    ape: "Monkey's Audio (APE)",
    wavpack: "WavPack",
    tta: "TTA",
    wmav1: "WMA v1",
    wmav2: "WMA v2",
    wmapro: "WMA Pro",
    wmalossless: "WMA Lossless",
    amr_nb: "AMR-NB",
    amr_wb: "AMR-WB",
    dsd_lsbf: "DSD",
    dsd_msbf: "DSD",
    dsd_lsbf_planar: "DSD",
    dsd_msbf_planar: "DSD"
  };
  if (map[lower]) return map[lower];
  if (lower.startsWith("pcm_")) return `PCM (${trimmed.slice(4).toUpperCase()})`;
  return trimmed.toUpperCase();
}

function formatAudioContainer(
  mediaExt: string,
  containerFormat: string | null | undefined
): string | null {
  const ext = mediaExt.replace(/^\./, "").trim().toUpperCase();
  const raw = containerFormat?.trim().toLowerCase() ?? "";
  if (raw.includes("flac")) return "FLAC";
  if (raw.includes("mp3")) return "MP3";
  if (raw.includes("wav")) return "WAV";
  if (raw.includes("aiff")) return "AIFF";
  if (raw.includes("ogg")) return ext === "OPUS" ? "Ogg Opus" : "OGG";
  if (raw.includes("matroska")) return ext === "WEBM" ? "WebM Audio" : "MKA (Matroska)";
  if (raw.includes("mp4") || raw.includes("mov")) {
    if (ext === "ALAC") return "M4A / ALAC";
    if (ext === "M4B") return "M4B";
    return "M4A (MP4 Audio)";
  }
  if (raw.includes("asf")) return ext || "WMA (ASF)";
  if (raw.includes("ape")) return "APE";
  if (raw.includes("aac")) return "AAC (ADTS)";
  if (raw.includes("eac3")) return "E-AC-3";
  if (raw.includes("ac3")) return "AC-3";
  if (raw.includes("dts")) return "DTS";
  if (ext) return ext;
  return containerFormat?.trim().toUpperCase() || null;
}

function formatAudioBitDepth(
  bitDepth: number | null | undefined,
  sampleFmt: string | null | undefined
): string | null {
  if (typeof bitDepth !== "number" || !Number.isFinite(bitDepth) || bitDepth <= 0) {
    return null;
  }
  const fmt = sampleFmt?.trim().toLowerCase() ?? "";
  if (bitDepth === 32 && (fmt === "flt" || fmt === "fltp")) {
    return "32-bit 浮点";
  }
  if (bitDepth === 64 && (fmt === "dbl" || fmt === "dblp")) {
    return "64-bit 浮点";
  }
  return `${bitDepth}-bit`;
}

function formatSampleRate(hz: number | null | undefined): string | null {
  if (typeof hz !== "number" || !Number.isFinite(hz) || hz <= 0) return null;
  const khz = hz / 1000;
  return `${Number.isInteger(khz) ? khz : Number(khz.toFixed(1))} kHz`;
}

function formatAudioLanguage(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "und" || lower === "unknown") return null;
  const map: Record<string, string> = {
    zh: "中文",
    zho: "中文",
    chi: "中文",
    cmn: "中文",
    en: "英语",
    eng: "英语",
    ja: "日语",
    jpn: "日语",
    ko: "韩语",
    kor: "韩语",
    fr: "法语",
    fra: "法语",
    fre: "法语",
    de: "德语",
    deu: "德语",
    ger: "德语",
    es: "西班牙语",
    spa: "西班牙语",
    ru: "俄语",
    rus: "俄语"
  };
  return map[lower] ? `${map[lower]} (${trimmed})` : trimmed;
}

function formatVideoContainer(
  mediaExt: string,
  containerFormat: string | null | undefined
): string | null {
  const ext = mediaExt.replace(/^\./, "").trim().toUpperCase();
  const raw = containerFormat?.trim().toLowerCase() ?? "";
  if (raw.includes("matroska")) {
    return ext === "WEBM" ? "WebM" : "MKV (Matroska)";
  }
  if (raw.includes("mp4") || raw.includes("mov")) {
    if (ext === "MOV") return "MOV (QuickTime)";
    if (ext === "M4V") return "M4V";
    if (ext === "3GP") return "3GP";
    return "MP4";
  }
  if (raw.includes("mpegts")) return "MPEG-TS";
  if (raw.includes("avi")) return "AVI";
  if (raw.includes("flv")) return "FLV";
  if (raw.includes("asf")) return ext || "ASF / WMV";
  if (ext) return ext;
  return containerFormat?.trim().toUpperCase() || null;
}

function formatBitrate(bps: number | null | undefined): string | null {
  if (typeof bps !== "number" || !Number.isFinite(bps) || bps <= 0) return null;
  if (bps >= 1_000_000) {
    return `${(bps / 1_000_000).toFixed(bps >= 10_000_000 ? 1 : 2)} Mbps`;
  }
  if (bps >= 1_000) {
    return `${Math.round(bps / 1_000)} kbps`;
  }
  return `${Math.round(bps)} bps`;
}

function formatFrameRate(fps: number | null | undefined): string | null {
  if (typeof fps !== "number" || !Number.isFinite(fps) || fps <= 0) return null;
  const nearestInt = Math.round(fps);
  if (Math.abs(fps - nearestInt) < 0.015) {
    return `${nearestInt} fps`;
  }
  return `${Number(fps.toFixed(2))} fps`;
}

function formatPixelFormat(pixFmt: string | null | undefined): string | null {
  const trimmed = pixFmt?.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  let bits: string | null = null;
  if (lower.includes("12le") || lower.includes("12be") || lower.includes("p12")) {
    bits = "12-bit";
  } else if (lower.includes("10le") || lower.includes("10be") || lower.includes("p010") || lower.includes("p10")) {
    bits = "10-bit";
  } else if (lower.startsWith("yuv") || lower === "nv12" || lower === "rgb24" || lower === "rgba") {
    bits = "8-bit";
  }
  return bits ? `${trimmed} (${bits})` : trimmed;
}

function formatVideoColorInfo(videoInfo: VideoDetailsSummary): string | null {
  const spaceMap: Record<string, string> = {
    bt709: "BT.709",
    bt2020nc: "BT.2020",
    bt2020c: "BT.2020",
    bt2020: "BT.2020",
    smpte170m: "BT.601",
    bt470bg: "BT.601",
    smpte240m: "SMPTE 240M"
  };
  const transferMap: Record<string, string> = {
    smpte2084: "PQ (HDR10)",
    "arib-std-b67": "HLG (HDR)",
    bt709: "SDR",
    iec61966_2_1: "sRGB"
  };
  const rawSpace = videoInfo.colorSpace?.trim().toLowerCase() ?? "";
  const rawPrimaries = videoInfo.colorPrimaries?.trim().toLowerCase() ?? "";
  const rawTransfer = videoInfo.colorTransfer?.trim().toLowerCase() ?? "";
  const spaceLabel =
    spaceMap[rawSpace] ??
    spaceMap[rawPrimaries] ??
    (videoInfo.colorSpace?.trim() || videoInfo.colorPrimaries?.trim() || null);
  const transferLabel =
    transferMap[rawTransfer] ??
    (rawTransfer && rawTransfer !== rawSpace ? videoInfo.colorTransfer?.trim() ?? null : null);
  if (spaceLabel && transferLabel && spaceLabel.toLowerCase() !== transferLabel.toLowerCase()) {
    return `${spaceLabel} · ${transferLabel}`;
  }
  return spaceLabel ?? transferLabel ?? null;
}

function formatAudioChannels(
  channels: number | null | undefined,
  layout: string | null | undefined
): string | null {
  if (typeof channels === "number" && channels > 0) {
    if (channels === 1) return "单声道 (1.0)";
    if (channels === 2) return "立体声 (2.0)";
    if (channels === 6) return "5.1 环绕 (6 ch)";
    if (channels === 8) return "7.1 环绕 (8 ch)";
    return layout ? `${layout} (${channels} ch)` : `${channels} 声道`;
  }
  return layout?.trim() || null;
}

function buildVideoInfoRows(
  media: MediaRecord,
  videoInfo: VideoDetailsSummary | null | undefined
): Array<{ label: string; value: string }> {
  const rows: Array<{ label: string; value: string }> = [];
  const push = (label: string, value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) rows.push({ label, value: trimmed });
  };

  push("封装格式", formatVideoContainer(media.ext, videoInfo?.containerFormat));

  const codecLabel = formatVideoCodecName(videoInfo?.videoCodec ?? media.codec);
  if (codecLabel) {
    const profile = videoInfo?.videoProfile?.trim();
    push("视频编码", profile ? `${codecLabel} · ${profile}` : codecLabel);
  }

  const width = videoInfo?.width ?? (media.width && media.width > 0 ? media.width : null);
  const height = videoInfo?.height ?? (media.height && media.height > 0 ? media.height : null);
  if (width && height) {
    const ratio = formatAspectRatio(width, height);
    push("分辨率", ratio ? `${width} × ${height} (${ratio})` : `${width} × ${height}`);
  }

  push("帧率", formatFrameRate(videoInfo?.frameRate));
  push("视频码率", formatBitrate(videoInfo?.videoBitrateBps));

  const overallBitrate =
    videoInfo?.overallBitrateBps ??
    (media.size > 0 && media.durationMs && media.durationMs > 0
      ? Math.round((media.size * 8) / (media.durationMs / 1000))
      : null);
  if (overallBitrate && overallBitrate !== videoInfo?.videoBitrateBps) {
    const formatted = formatBitrate(overallBitrate);
    if (formatted) {
      push("总码率", videoInfo?.overallBitrateBps ? formatted : `约 ${formatted}`);
    }
  }

  push("像素格式", formatPixelFormat(videoInfo?.pixelFormat));
  if (videoInfo) {
    push("色彩空间", formatVideoColorInfo(videoInfo));
    if (typeof videoInfo.rotation === "number" && videoInfo.rotation !== 0) {
      push("旋转角度", `${videoInfo.rotation}°`);
    }
    const hasAudio =
      Boolean(videoInfo.audioCodec) ||
      (typeof videoInfo.audioTrackCount === "number" && videoInfo.audioTrackCount > 0);
    if (hasAudio) {
      const audioCodecLabel = formatVideoCodecName(videoInfo.audioCodec);
      if (audioCodecLabel) {
        const audioProfile = videoInfo.audioProfile?.trim();
        push("音频编码", audioProfile ? `${audioCodecLabel} · ${audioProfile}` : audioCodecLabel);
      }
      push("音频声道", formatAudioChannels(videoInfo.audioChannels, videoInfo.audioChannelLayout));
      push("音频采样率", formatSampleRate(videoInfo.audioSampleRateHz));
      push("音频位深", formatAudioBitDepth(videoInfo.audioBitDepth, videoInfo.audioSampleFmt));
      push("音频码率", formatBitrate(videoInfo.audioBitrateBps));
      push("音频语言", formatAudioLanguage(videoInfo.audioLanguage));
      if (typeof videoInfo.audioTrackCount === "number" && videoInfo.audioTrackCount > 1) {
        push("音轨数", `${videoInfo.audioTrackCount} 条`);
      }
    } else if (videoInfo.audioTrackCount === 0) {
      push("音轨", "无音轨");
    }
  }

  return rows;
}

function buildAudioInfoRows(
  media: MediaRecord,
  audioInfo: AudioDetailsSummary | null | undefined
): Array<{ label: string; value: string }> {
  const rows: Array<{ label: string; value: string }> = [];
  const push = (label: string, value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) rows.push({ label, value: trimmed });
  };

  push("封装格式", formatAudioContainer(media.ext, audioInfo?.containerFormat));

  const codecLabel = formatVideoCodecName(audioInfo?.codec ?? media.codec);
  if (codecLabel) {
    const profile = audioInfo?.profile?.trim();
    push("音频编码", profile ? `${codecLabel} · ${profile}` : codecLabel);
  }

  const durationMs =
    audioInfo?.durationSecs && audioInfo.durationSecs > 0
      ? Math.round(audioInfo.durationSecs * 1000)
      : media.durationMs && media.durationMs > 0
        ? media.durationMs
        : null;
  if (durationMs) {
    push("时长", formatDuration(durationMs));
  }

  if (audioInfo) {
    push("声道", formatAudioChannels(audioInfo.channels, audioInfo.channelLayout));
    push("采样率", formatSampleRate(audioInfo.sampleRateHz));
    push("位深", formatAudioBitDepth(audioInfo.bitDepth, audioInfo.sampleFmt));

    const primaryBitrate = audioInfo.bitrateBps ?? audioInfo.overallBitrateBps;
    const estimatedBitrate =
      !primaryBitrate && media.size > 0 && durationMs && durationMs > 0
        ? Math.round((media.size * 8) / (durationMs / 1000))
        : null;
    if (primaryBitrate) {
      push("音频码率", formatBitrate(primaryBitrate));
      if (
        audioInfo.overallBitrateBps &&
        audioInfo.bitrateBps &&
        Math.abs(audioInfo.overallBitrateBps - audioInfo.bitrateBps) > audioInfo.bitrateBps * 0.05
      ) {
        push("总码率", formatBitrate(audioInfo.overallBitrateBps));
      }
    } else if (estimatedBitrate) {
      const formatted = formatBitrate(estimatedBitrate);
      if (formatted) push("音频码率", `约 ${formatted}`);
    }

    push("标题", audioInfo.title);
    push("艺术家", audioInfo.artist);
    push("专辑", audioInfo.album);
    if (audioInfo.albumArtist && audioInfo.albumArtist !== audioInfo.artist) {
      push("专辑艺术家", audioInfo.albumArtist);
    }
    push("年份", audioInfo.year);
    push("音轨号", audioInfo.track);
    push("流派", audioInfo.genre);
  }

  return rows;
}

function InlineMediaNameField({
  media,
  onRenameFile
}: {
  media: MediaRecord;
  onRenameFile?: (
    fileId: number,
    newName: string
  ) => Promise<{ ok: boolean; error?: string; message?: string }> | void;
}) {
  const { stem, ext } = useMemo(
    () => splitFileNameStemAndExt(media.name, media.ext),
    [media.ext, media.name]
  );
  const [draft, setDraft] = useState(stem);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const skipNextBlurRef = useRef(false);

  useEffect(() => {
    setDraft(stem);
    setError(null);
    setSaving(false);
  }, [media.id, stem]);

  if (!onRenameFile) {
    return <span title={media.name}>{stem}</span>;
  }

  async function commitRename() {
    if (skipNextBlurRef.current) {
      skipNextBlurRef.current = false;
      return;
    }
    const nextStem = draft.trim();
    if (!nextStem || nextStem === stem) {
      setDraft(stem);
      setError(null);
      return;
    }
    const nextFullName = `${nextStem}${ext}`;
    const validationError = fileNameError(nextFullName);
    if (validationError) {
      setError(validationError);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await onRenameFile?.(media.id, nextFullName);
      if (result && !result.ok) {
        setDraft(stem);
        setError(result.message || result.error || "重命名失败");
      }
    } catch {
      setDraft(stem);
      setError("重命名失败");
    } finally {
      setSaving(false);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.currentTarget.blur();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      skipNextBlurRef.current = true;
      setDraft(stem);
      setError(null);
      event.currentTarget.blur();
    }
  }

  return (
    <div className="inspector-name-editor">
      <input
        aria-label="文件名称"
        className="inspector-name-input"
        data-pointer-glow="off"
        disabled={saving}
        onBlur={() => void commitRename()}
        onChange={(event) => {
          setDraft(event.target.value);
          if (error) setError(null);
        }}
        onKeyDown={handleKeyDown}
        spellCheck={false}
        title={media.name}
        type="text"
        value={draft}
      />
      {error ? <div className="inspector-name-error">{error}</div> : null}
    </div>
  );
}

function InlineFolderNameField({
  folder,
  onRenameFolder
}: {
  folder: FolderRecord;
  onRenameFolder?: (
    folderId: number,
    newName: string
  ) => Promise<{ ok: boolean; error?: string; message?: string }> | void;
}) {
  const [draft, setDraft] = useState(folder.name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const skipNextBlurRef = useRef(false);

  useEffect(() => {
    setDraft(folder.name);
    setError(null);
    setSaving(false);
  }, [folder.id, folder.name]);

  if (folder.parentId === null || !onRenameFolder) {
    return <span title={folder.name}>{folder.name}</span>;
  }

  async function commitRename() {
    if (skipNextBlurRef.current) {
      skipNextBlurRef.current = false;
      return;
    }
    const nextName = draft.trim();
    if (!nextName || nextName === folder.name) {
      setDraft(folder.name);
      setError(null);
      return;
    }
    const validationError = fileNameError(nextName);
    if (validationError) {
      setError(validationError);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await onRenameFolder?.(folder.id, nextName);
      if (result && !result.ok) {
        setDraft(folder.name);
        setError(result.message || result.error || "重命名失败");
      }
    } catch {
      setDraft(folder.name);
      setError("重命名失败");
    } finally {
      setSaving(false);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.currentTarget.blur();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      skipNextBlurRef.current = true;
      setDraft(folder.name);
      setError(null);
      event.currentTarget.blur();
    }
  }

  return (
    <div className="inspector-name-editor">
      <input
        aria-label="文件夹名称"
        className="inspector-name-input"
        data-pointer-glow="off"
        disabled={saving}
        onBlur={() => void commitRename()}
        onChange={(event) => {
          setDraft(event.target.value);
          if (error) setError(null);
        }}
        onKeyDown={handleKeyDown}
        spellCheck={false}
        title={folder.name}
        type="text"
        value={draft}
      />
      {error ? <div className="inspector-name-error">{error}</div> : null}
    </div>
  );
}

function MediaNativeFields({
  media,
  mediaDetails,
  measuredSize,
  thumbnail,
  onRenameFile
}: {
  media: MediaRecord;
  mediaDetails?: MediaDetailsResponse | null;
  measuredSize?: { width: number; height: number };
  thumbnail?: ThumbnailResponse;
  onRenameFile?: (
    fileId: number,
    newName: string
  ) => Promise<{ ok: boolean; error?: string; message?: string }> | void;
}) {
  const resolvedWidth =
    media.width && media.width > 0
      ? media.width
      : measuredSize && measuredSize.width > 0
        ? measuredSize.width
        : thumbnail?.sourceWidth && thumbnail.sourceWidth > 0
          ? thumbnail.sourceWidth
          : null;
  const resolvedHeight =
    media.height && media.height > 0
      ? media.height
      : measuredSize && measuredSize.height > 0
        ? measuredSize.height
        : thumbnail?.sourceHeight && thumbnail.sourceHeight > 0
          ? thumbnail.sourceHeight
          : null;
  const hasDimensions = resolvedWidth !== null && resolvedHeight !== null;
  const aspectLabel = hasDimensions ? formatAspectRatio(resolvedWidth, resolvedHeight) : null;
  const effectiveThumbnailState =
    thumbnail?.state ??
    (isThumbnailUnavailable(media) && media.thumbnailState !== "ready"
      ? "unavailable"
      : media.thumbnailState);
  const showDimensionLoading =
    !hasDimensions &&
    media.size > 0 &&
    (media.kind === "image" || media.kind === "video") &&
    effectiveThumbnailState !== "ready" &&
    effectiveThumbnailState !== "failed" &&
    effectiveThumbnailState !== "skipped_small" &&
    effectiveThumbnailState !== "unavailable";

  const showDimensionRow =
    hasDimensions || media.kind === "image" || media.kind === "video";
  const detailsReady = mediaDetails?.fileId === media.id;
  const createdAt =
    detailsReady && isValidUnixSeconds(mediaDetails.createdAt)
      ? mediaDetails.createdAt
      : null;

  return (
    <dl className="inspector-basic-list">
      <dt>名称</dt>
      <dd>
        <InlineMediaNameField media={media} onRenameFile={onRenameFile} />
      </dd>
      <dt>类型</dt>
      <dd>{fileTypeLabel(media)}</dd>
      <dt>大小</dt>
      <dd>{formatByteSize(media.size)}</dd>
      {showDimensionRow ? (
        <>
          <dt>尺寸</dt>
          <dd>
            {hasDimensions ? (
              <>
                {resolvedWidth} × {resolvedHeight}
                {aspectLabel ? <span className="inspector-basic-sub">{aspectLabel}</span> : null}
              </>
            ) : showDimensionLoading ? (
              <span aria-label="正在加载尺寸" className="metadata-inline-spinner" role="status">
                <MediaLoadingRing size={16} />
              </span>
            ) : (
              "—"
            )}
          </dd>
        </>
      ) : null}
      {media.durationMs ? (
        <>
          <dt>时长</dt>
          <dd>{formatDuration(media.durationMs)}</dd>
        </>
      ) : null}
      {media.codec ? (
        <>
          <dt>编码</dt>
          <dd>{media.codec}</dd>
        </>
      ) : null}
      <dt>创建时间</dt>
      <dd>
        {createdAt ? (
          modifiedAt.format(createdAt * 1000)
        ) : detailsReady ? (
          "—"
        ) : (
          <span aria-hidden="true" className="inspector-basic-pending">
            {"\u00A0"}
          </span>
        )}
      </dd>
      <dt>修改时间</dt>
      <dd>{isValidUnixSeconds(media.mtime) ? modifiedAt.format(media.mtime * 1000) : "—"}</dd>
    </dl>
  );
}

export function PreviewPanel({
  selectedFolder,
  selectedFolderDetails = null,
  selectedFolderPath = null,
  parentFolderName,
  selectedFolderCoverMedia,
  selectedFolderCoverPending = false,
  selectedFolderCoverThumbnail,
  selectedMedia,
  selectedMediaDetails = null,
  activeVideoElement = null,
  showPreviewImage = true,
  suppressEmptyState = false,
  thumbnail,
  thumbnailsByMediaId,
  measuredDimensionsByMediaId,
  doublePageMedia,
  onSelectMediaId,
  onRenameFile,
  onRenameFolder,
  onUpdateFolderAppearance,
  children
}: PreviewPanelProps) {
  const folderCoverMedia = selectedFolderCoverMedia[0] ?? null;
  const isDoublePageList = Boolean(
    !showPreviewImage && doublePageMedia && doublePageMedia.length >= 2
  );
  const [copiedFolderPath, setCopiedFolderPath] = useState(false);
  const [folderAppearanceOpen, setFolderAppearanceOpen] = useState(false);
  const folderAppearanceButtonRef = useRef<HTMLButtonElement | null>(null);
  const [heldStageMedia, setHeldStageMedia] = useState<{
    media: MediaRecord;
    thumbnail?: ThumbnailResponse;
  } | null>(null);

  const liveStageMedia =
    selectedMedia && showPreviewImage
      ? { media: selectedMedia, thumbnail }
      : !selectedMedia && selectedFolder && folderCoverMedia
        ? { media: folderCoverMedia, thumbnail: selectedFolderCoverThumbnail }
        : null;

  useEffect(() => {
    if (liveStageMedia) {
      setHeldStageMedia(liveStageMedia);
    } else if (!selectedFolder || !selectedFolderCoverPending) {
      setHeldStageMedia(null);
    }
  }, [
    liveStageMedia?.media,
    liveStageMedia?.thumbnail,
    selectedFolder,
    selectedFolderCoverPending
  ]);

  const stageMedia =
    liveStageMedia ??
    (!selectedMedia && selectedFolder && selectedFolderCoverPending ? heldStageMedia : null);
  const showStageFrame = Boolean((selectedMedia && showPreviewImage) || selectedFolder);

  useEffect(() => {
    setCopiedFolderPath(false);
    setFolderAppearanceOpen(false);
  }, [selectedFolder?.id]);

  useEffect(() => {
    if (!copiedFolderPath) return;
    const timer = window.setTimeout(() => setCopiedFolderPath(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copiedFolderPath]);

  const activeDetails =
    selectedFolder && selectedFolderDetails?.folderId === selectedFolder.id
      ? selectedFolderDetails
      : null;
  const activeMediaDetails =
    selectedMedia && selectedMediaDetails?.fileId === selectedMedia.id
      ? selectedMediaDetails
      : null;
  const exifRows = useMemo(
    () => buildExifRows(activeMediaDetails?.exif),
    [activeMediaDetails?.exif]
  );
  const [heldExifRows, setHeldExifRows] = useState<Array<{ label: string; value: string }>>([]);
  useEffect(() => {
    if (!selectedMedia || selectedMedia.kind !== "image") {
      setHeldExifRows([]);
      return;
    }
    if (activeMediaDetails !== null) {
      setHeldExifRows(exifRows);
    }
  }, [activeMediaDetails, exifRows, selectedMedia]);
  const displayExifRows = activeMediaDetails !== null ? exifRows : heldExifRows;
  const isExifStale = activeMediaDetails === null && heldExifRows.length > 0;

  const videoInfoRows = useMemo(
    () =>
      selectedMedia && selectedMedia.kind === "video"
        ? buildVideoInfoRows(selectedMedia, activeMediaDetails?.videoInfo)
        : [],
    [activeMediaDetails?.videoInfo, selectedMedia]
  );
  const [heldVideoInfoRows, setHeldVideoInfoRows] = useState<Array<{ label: string; value: string }>>([]);
  useEffect(() => {
    if (!selectedMedia || selectedMedia.kind !== "video") {
      setHeldVideoInfoRows([]);
      return;
    }
    if (activeMediaDetails !== null || videoInfoRows.length > 0) {
      setHeldVideoInfoRows(videoInfoRows);
    }
  }, [activeMediaDetails, selectedMedia, videoInfoRows]);
  const displayVideoInfoRows =
    activeMediaDetails !== null || videoInfoRows.length > 0 ? videoInfoRows : heldVideoInfoRows;
  const isVideoInfoStale = activeMediaDetails === null && heldVideoInfoRows.length > 0;

  const isAudioMedia = Boolean(
    selectedMedia &&
      (selectedMedia.kind === "audio" || resolveFileFormat(selectedMedia).category === "audio")
  );
  const audioInfoRows = useMemo(
    () =>
      selectedMedia && isAudioMedia
        ? buildAudioInfoRows(selectedMedia, activeMediaDetails?.audioInfo)
        : [],
    [activeMediaDetails?.audioInfo, isAudioMedia, selectedMedia]
  );
  const [heldAudioInfoRows, setHeldAudioInfoRows] = useState<Array<{ label: string; value: string }>>([]);
  useEffect(() => {
    if (!selectedMedia || !isAudioMedia) {
      setHeldAudioInfoRows([]);
      return;
    }
    if (activeMediaDetails !== null || audioInfoRows.length > 0) {
      setHeldAudioInfoRows(audioInfoRows);
    }
  }, [activeMediaDetails, audioInfoRows, isAudioMedia, selectedMedia]);
  const displayAudioInfoRows =
    activeMediaDetails !== null || audioInfoRows.length > 0 ? audioInfoRows : heldAudioInfoRows;
  const isAudioInfoStale = activeMediaDetails === null && heldAudioInfoRows.length > 0;

  const resolvedFullPath = activeDetails?.fullPath || selectedFolderPath || null;
  const resolvedDisplayPath =
    (activeDetails?.relativePath && activeDetails.relativePath.length > 0
      ? activeDetails.relativePath
      : null) ??
    resolvedFullPath ??
    parentFolderName ??
    null;
  const totalFileCount =
    activeDetails?.recursiveFileCount ??
    selectedFolder?.fileCount ??
    selectedFolder?.mediaCount ??
    null;
  const directFileCount = activeDetails?.directFileCount ?? null;
  const totalMediaCount =
    activeDetails?.recursiveMediaCount ?? selectedFolder?.mediaCount ?? null;
  const directMediaCount = activeDetails?.directMediaCount ?? null;
  const totalSubfolderCount =
    activeDetails?.recursiveSubfolderCount ?? selectedFolder?.childFolderCount ?? null;
  const directSubfolderCount =
    activeDetails?.directSubfolderCount ?? selectedFolder?.childFolderCount ?? null;
  const folderMtime = isValidUnixSeconds(activeDetails?.mtime) ? activeDetails.mtime : null;
  const folderCreatedAt = isValidUnixSeconds(activeDetails?.createdAt)
    ? activeDetails.createdAt
    : null;

  return (
    <aside className="inspector-panel preview-panel" aria-label="Preview">
      {showStageFrame ? (
        <div className="preview-stage-frame">
          <div className="preview-stage">
            {stageMedia ? (
              <MediaPreview
                media={stageMedia.media}
                onMediaReady={undefined}
                source="thumbnail"
                thumbnail={stageMedia.thumbnail}
                preserveNaturalFrame={false}
                preferOriginalWhilePending
              />
            ) : selectedFolder ? (
              <div className="preview-folder-cover-empty" aria-hidden="true">
                <FolderGlyph icon={selectedFolder.icon} color={selectedFolder.color} size={34} />
              </div>
            ) : null}
            {selectedMedia && showPreviewImage ? <FileFormatBadge file={selectedMedia} /> : null}
          </div>
        </div>
      ) : null}
      {selectedMedia ? (
        <>
          <div
            className="preview-panel-detail-body inspector-sections"
            data-detail-kind="media"
            key="media"
          >
            <InspectorSection id="basic" title="基本信息">
              {isDoublePageList && doublePageMedia ? (
                <div className="preview-double-page-meta" aria-label="双页信息">
                  {doublePageMedia.map((entry) => {
                    const isSelected = entry.media.id === selectedMedia.id;
                    const sideLabel = entry.side === "left" ? "左页" : "右页";
                    const entryThumb = thumbnailsByMediaId?.[entry.media.id];
                    return (
                      <section
                        className="preview-double-page-meta-section"
                        data-active-page={isSelected ? "true" : undefined}
                        key={entry.media.id}
                      >
                        <button
                          aria-pressed={isSelected}
                          className="preview-double-page-meta-header"
                          onClick={() => onSelectMediaId?.(entry.media.id)}
                          type="button"
                        >
                          <span className="preview-double-page-meta-side">
                            {sideLabel} · 第 {entry.pageNumber} 页
                          </span>
                          {isSelected ? (
                            <span className="preview-double-page-meta-badge">当前</span>
                          ) : null}
                        </button>
                        <MediaNativeFields
                          media={entry.media}
                          mediaDetails={
                            entry.media.id === selectedMedia.id ? activeMediaDetails : null
                          }
                          measuredSize={measuredDimensionsByMediaId?.[entry.media.id]}
                          onRenameFile={onRenameFile}
                          thumbnail={entryThumb}
                        />
                      </section>
                    );
                  })}
                </div>
              ) : (
                <MediaNativeFields
                  media={selectedMedia}
                  mediaDetails={activeMediaDetails}
                  measuredSize={measuredDimensionsByMediaId?.[selectedMedia.id]}
                  onRenameFile={onRenameFile}
                  thumbnail={thumbnail}
                />
              )}
            </InspectorSection>

            {selectedMedia.kind === "image" ? (
              <InspectorSection defaultCollapsed id="exif" title="Exif 信息">
                {displayExifRows.length > 0 ? (
                  <dl
                    className="inspector-basic-list inspector-exif-list"
                    data-stale={isExifStale ? "true" : undefined}
                  >
                    {displayExifRows.map((row) => (
                      <div className="inspector-exif-row" key={row.label}>
                        <dt>{row.label}</dt>
                        <dd>{row.value}</dd>
                      </div>
                    ))}
                  </dl>
                ) : activeMediaDetails === null ? (
                  <span className="empty-hint">读取中…</span>
                ) : (
                  <span className="empty-hint">无 Exif 信息</span>
                )}
              </InspectorSection>
            ) : null}

            {selectedMedia.kind === "video" ? (
              <InspectorSection defaultCollapsed id="video-info" title="视频信息">
                {displayVideoInfoRows.length > 0 ? (
                  <dl
                    className="inspector-basic-list inspector-exif-list"
                    data-stale={isVideoInfoStale ? "true" : undefined}
                  >
                    {displayVideoInfoRows.map((row) => (
                      <div className="inspector-exif-row" key={row.label}>
                        <dt>{row.label}</dt>
                        <dd>{row.value}</dd>
                      </div>
                    ))}
                  </dl>
                ) : activeMediaDetails === null ? (
                  <span className="empty-hint">读取中…</span>
                ) : (
                  <span className="empty-hint">无视频详细信息</span>
                )}
              </InspectorSection>
            ) : null}

            {isAudioMedia ? (
              <InspectorSection defaultCollapsed id="audio-info" title="音频信息">
                {displayAudioInfoRows.length > 0 ? (
                  <dl
                    className="inspector-basic-list inspector-exif-list"
                    data-stale={isAudioInfoStale ? "true" : undefined}
                  >
                    {displayAudioInfoRows.map((row) => (
                      <div className="inspector-exif-row" key={row.label}>
                        <dt>{row.label}</dt>
                        <dd>{row.value}</dd>
                      </div>
                    ))}
                  </dl>
                ) : activeMediaDetails === null ? (
                  <span className="empty-hint">读取中…</span>
                ) : (
                  <span className="empty-hint">无音频详细信息</span>
                )}
              </InspectorSection>
            ) : null}

            {selectedMedia.kind === "image" ? (
              <InspectorSection id="histogram" title="直方图">
                <InspectorHistogram media={selectedMedia} thumbnail={thumbnail} />
              </InspectorSection>
            ) : selectedMedia.kind === "video" ? (
              <InspectorSection id="video-analysis" title="画面分析">
                <InspectorHistogram
                  activeVideoElement={activeVideoElement}
                  media={selectedMedia}
                  thumbnail={thumbnail}
                />
              </InspectorSection>
            ) : null}

            {children}
          </div>
        </>
      ) : selectedFolder ? (
        <>
          <div
            className="preview-panel-detail-body inspector-sections"
            data-detail-kind="folder"
            key="folder"
          >
            <InspectorSection id="folder-basic" title="基本信息">
              <dl className="inspector-basic-list">
                <dt>名称</dt>
                <dd>
                  <InlineFolderNameField
                    folder={selectedFolder}
                    onRenameFolder={onRenameFolder}
                  />
                </dd>
                <dt>类型</dt>
                <dd>{selectedFolder.parentId === null ? "根目录" : "文件夹"}</dd>
                <dt>位置</dt>
                <dd>
                  {resolvedDisplayPath ? (
                    <span className="inspector-folder-path-row">
                      <span
                        className="inspector-folder-path-text"
                        title={resolvedFullPath ?? resolvedDisplayPath}
                      >
                        {resolvedDisplayPath}
                      </span>
                      {resolvedFullPath ? (
                        <button
                          aria-label="复制路径"
                          className="inspector-link-icon-btn"
                          data-pointer-glow="off"
                          onClick={() => {
                            void copyText(resolvedFullPath).then((ok) => {
                              if (ok) setCopiedFolderPath(true);
                            });
                          }}
                          title={copiedFolderPath ? "已复制路径" : "复制完整路径"}
                          type="button"
                        >
                          {copiedFolderPath ? (
                            <Check aria-hidden="true" size={12} />
                          ) : (
                            <Copy aria-hidden="true" size={12} />
                          )}
                        </button>
                      ) : null}
                    </span>
                  ) : activeDetails ? (
                    "—"
                  ) : (
                    <span aria-hidden="true" className="inspector-basic-pending">
                      {"\u00A0"}
                    </span>
                  )}
                </dd>
                <dt>外观</dt>
                <dd>
                  {onUpdateFolderAppearance ? (
                    <>
                      <button
                        aria-expanded={folderAppearanceOpen}
                        aria-haspopup="dialog"
                        aria-label="编辑文件夹外观"
                        className="inspector-folder-appearance-trigger"
                        data-active={folderAppearanceOpen ? "true" : "false"}
                        onClick={() => setFolderAppearanceOpen((open) => !open)}
                        ref={folderAppearanceButtonRef}
                        title="点击编辑文件夹图标与颜色"
                        type="button"
                      >
                        <span className="inspector-folder-identity-chip" data-button-content>
                          <FolderGlyph
                            icon={selectedFolder.icon}
                            color={selectedFolder.color}
                            size={17}
                          />
                        </span>
                      </button>
                      <FolderAppearanceEditor
                        anchor={folderAppearanceButtonRef.current}
                        folder={selectedFolder}
                        id="inspector-folder-appearance-editor"
                        onApply={(icon, color) =>
                          onUpdateFolderAppearance(selectedFolder, icon, color)
                        }
                        onClose={() => setFolderAppearanceOpen(false)}
                        open={folderAppearanceOpen}
                        placement="left-start"
                        restoreFocusRef={folderAppearanceButtonRef}
                        rootId="inspector-folder-appearance"
                        targetKey={`inspector-folder:${
                          selectedFolder.parentId === null
                            ? `root:${selectedFolder.rootId}`
                            : `folder:${selectedFolder.id}`
                        }`}
                      />
                    </>
                  ) : (
                    <span className="inspector-folder-identity-chip">
                      <FolderGlyph
                        icon={selectedFolder.icon}
                        color={selectedFolder.color}
                        size={17}
                      />
                    </span>
                  )}
                </dd>
                <dt>创建时间</dt>
                <dd>
                  {folderCreatedAt ? (
                    modifiedAt.format(folderCreatedAt * 1000)
                  ) : activeDetails ? (
                    "—"
                  ) : (
                    <span aria-hidden="true" className="inspector-basic-pending">
                      {"\u00A0"}
                    </span>
                  )}
                </dd>
                <dt>修改时间</dt>
                <dd>
                  {folderMtime ? (
                    modifiedAt.format(folderMtime * 1000)
                  ) : activeDetails ? (
                    "—"
                  ) : (
                    <span aria-hidden="true" className="inspector-basic-pending">
                      {"\u00A0"}
                    </span>
                  )}
                </dd>
              </dl>

              <div aria-label="目录统计" className="inspector-folder-metrics-grid">
                <div className="inspector-folder-metric-card">
                  <span className="inspector-folder-metric-label">文件总数</span>
                  <span className="inspector-folder-metric-value">
                    {totalFileCount !== null ? totalFileCount.toLocaleString("zh-CN") : "—"}
                  </span>
                  <span className="inspector-folder-metric-sub">
                    {directFileCount !== null
                      ? `直属 ${directFileCount.toLocaleString("zh-CN")}`
                      : "含子文件夹"}
                  </span>
                </div>
                <div className="inspector-folder-metric-card">
                  <span className="inspector-folder-metric-label">子文件夹</span>
                  <span className="inspector-folder-metric-value">
                    {totalSubfolderCount !== null ? totalSubfolderCount.toLocaleString("zh-CN") : "—"}
                  </span>
                  <span className="inspector-folder-metric-sub">
                    {directSubfolderCount !== null
                      ? `直属 ${directSubfolderCount.toLocaleString("zh-CN")}`
                      : "当前目录"}
                  </span>
                </div>
                <div className="inspector-folder-metric-card">
                  <span className="inspector-folder-metric-label">媒体文件</span>
                  <span className="inspector-folder-metric-value">
                    {totalMediaCount !== null ? totalMediaCount.toLocaleString("zh-CN") : "—"}
                  </span>
                  <span className="inspector-folder-metric-sub">
                    {directMediaCount !== null
                      ? `直属 ${directMediaCount.toLocaleString("zh-CN")}`
                      : "图片与视频"}
                  </span>
                </div>
                <div className="inspector-folder-metric-card">
                  <span className="inspector-folder-metric-label">占用空间</span>
                  <span className="inspector-folder-metric-value">
                    {activeDetails ? formatByteSize(activeDetails.totalSizeBytes) : "—"}
                  </span>
                  <span className="inspector-folder-metric-sub">
                    {activeDetails
                      ? `直属 ${formatByteSize(activeDetails.directSizeBytes)}`
                      : "总容量"}
                  </span>
                </div>
              </div>
            </InspectorSection>

            {children}
          </div>
        </>
      ) : suppressEmptyState ? null : (
        <div className="empty-panel preview-panel-detail-body" key="empty">
          选择文件或文件夹查看详情
        </div>
      )}
    </aside>
  );
}

const modifiedAt = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false
});

function formatDuration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return [hours || null, minutes, seconds % 60]
    .filter((value) => value !== null)
    .map((value, index) => (index ? String(value).padStart(2, "0") : value))
    .join(":");
}
