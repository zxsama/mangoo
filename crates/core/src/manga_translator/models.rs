use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use futures_util::StreamExt;
use tokio_util::sync::CancellationToken;

use super::types::{
    MangaTranslatorModelListResponse, MangaTranslatorModelState, MangaTranslatorModelStatus,
};

pub const MODEL_ID_ORT_DIRECTML: &str = "onnxruntime-directml";
pub const MODEL_ID_TEXT_DETECTOR: &str = "comic-text-detector";
pub const MODEL_ID_MANGA_OCR: &str = "manga-ocr";
pub const MODEL_ID_LAMA_INPAINT: &str = "lama-manga";

#[derive(Clone, Copy)]
enum ModelSourceKind {
    NugetDirectMlRuntime,
    HuggingFaceFiles(&'static [(&'static str, &'static str)]),
}

#[derive(Clone, Copy)]
struct ModelSpec {
    id: &'static str,
    name: &'static str,
    description: &'static str,
    required_for_local: bool,
    estimated_bytes: u64,
    ready_files: &'static [&'static str],
    source: ModelSourceKind,
}

const MODEL_SPECS: &[ModelSpec] = &[
    ModelSpec {
        id: MODEL_ID_ORT_DIRECTML,
        name: "ONNX Runtime DirectML 运行时",
        description: "本地推理运行时（支持 Windows GPU DirectML 加速与 CPU 回退）。",
        required_for_local: true,
        estimated_bytes: 13 * 1024 * 1024,
        ready_files: &["onnxruntime.dll"],
        source: ModelSourceKind::NugetDirectMlRuntime,
    },
    ModelSpec {
        id: MODEL_ID_TEXT_DETECTOR,
        name: "Comic Text Detector（漫画气泡检测）",
        description: "定位漫画页面中的对白气泡、旁白框与竖排/横排文字区域。",
        required_for_local: true,
        estimated_bytes: 95 * 1024 * 1024,
        ready_files: &["comic-text-detector.onnx"],
        source: ModelSourceKind::HuggingFaceFiles(&[(
            "mayocream/comic-text-detector-onnx/resolve/main/comic-text-detector.onnx",
            "comic-text-detector.onnx",
        )]),
    },
    ModelSpec {
        id: MODEL_ID_MANGA_OCR,
        name: "Manga OCR（日漫文字识别）",
        description: "专为漫画竖排汉字、假名及注音优化的离线光学文字识别模型。",
        required_for_local: true,
        estimated_bytes: 461 * 1024 * 1024,
        ready_files: &["encoder_model.onnx", "decoder_model.onnx", "vocab.txt"],
        source: ModelSourceKind::HuggingFaceFiles(&[
            (
                "mayocream/manga-ocr-onnx/resolve/main/encoder_model.onnx",
                "encoder_model.onnx",
            ),
            (
                "mayocream/manga-ocr-onnx/resolve/main/decoder_model.onnx",
                "decoder_model.onnx",
            ),
            (
                "mayocream/manga-ocr-onnx/resolve/main/vocab.txt",
                "vocab.txt",
            ),
        ]),
    },
    ModelSpec {
        id: MODEL_ID_LAMA_INPAINT,
        name: "LaMa Manga（背景修补，可选）",
        description: "无损擦除气泡与拟声词底下的原字并修补底纹；不下载时使用极速底色匹配覆盖。",
        required_for_local: false,
        estimated_bytes: 208 * 1024 * 1024,
        ready_files: &["lama-manga.onnx"],
        source: ModelSourceKind::HuggingFaceFiles(&[(
            "mayocream/lama-manga-onnx/resolve/main/lama-manga.onnx",
            "lama-manga.onnx",
        )]),
    },
];

const NUGET_DIRECTML_URL: &str =
    "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime.directml/1.24.4/microsoft.ml.onnxruntime.directml.1.24.4.nupkg";

struct ActiveDownload {
    cancel: CancellationToken,
    downloaded_bytes: u64,
    total_bytes: u64,
}

#[derive(Default)]
struct DownloadTracker {
    active: HashMap<String, ActiveDownload>,
    errors: HashMap<String, String>,
}

pub struct ModelManager {
    models_dir: PathBuf,
    tracker: Arc<Mutex<DownloadTracker>>,
    http: reqwest::Client,
}

impl ModelManager {
    pub fn new(data_dir: PathBuf) -> Self {
        let http = reqwest::Client::builder()
            .user_agent("Mangoo-MangaTranslator/1.0")
            .connect_timeout(std::time::Duration::from_secs(20))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            models_dir: data_dir.join("models"),
            tracker: Arc::new(Mutex::new(DownloadTracker::default())),
            http,
        }
    }

    pub fn model_dir(&self, model_id: &str) -> PathBuf {
        self.models_dir.join(model_id)
    }

    pub fn is_model_ready(&self, model_id: &str) -> bool {
        let Some(spec) = find_spec(model_id) else {
            return false;
        };
        let dir = self.model_dir(model_id);
        spec.ready_files.iter().all(|file| {
            let path = dir.join(file);
            path.is_file() && fs::metadata(&path).map(|m| m.len() > 0).unwrap_or(false)
        })
    }

    pub fn status(&self, model_id: &str) -> Option<MangaTranslatorModelStatus> {
        let spec = find_spec(model_id)?;
        let tracker = self.tracker.lock().unwrap_or_else(|p| p.into_inner());
        Some(self.status_for_spec(spec, &tracker))
    }

    pub fn list(&self) -> MangaTranslatorModelListResponse {
        let tracker = self.tracker.lock().unwrap_or_else(|p| p.into_inner());
        let items = MODEL_SPECS
            .iter()
            .map(|spec| self.status_for_spec(spec, &tracker))
            .collect();
        MangaTranslatorModelListResponse {
            models_dir: self.models_dir.to_string_lossy().into_owned(),
            items,
        }
    }

    fn status_for_spec(
        &self,
        spec: &ModelSpec,
        tracker: &DownloadTracker,
    ) -> MangaTranslatorModelStatus {
        if let Some(active) = tracker.active.get(spec.id) {
            return MangaTranslatorModelStatus {
                id: spec.id.to_string(),
                name: spec.name.to_string(),
                description: spec.description.to_string(),
                required_for_local: spec.required_for_local,
                state: MangaTranslatorModelState::Downloading,
                size_bytes: spec.estimated_bytes,
                downloaded_bytes: active.downloaded_bytes,
                total_bytes: active.total_bytes.max(spec.estimated_bytes),
                error: None,
            };
        }
        let dir = self.model_dir(spec.id);
        let ready = spec.ready_files.iter().all(|file| {
            let path = dir.join(file);
            path.is_file() && fs::metadata(&path).map(|m| m.len() > 0).unwrap_or(false)
        });
        if ready {
            let actual_size = spec
                .ready_files
                .iter()
                .filter_map(|file| fs::metadata(dir.join(file)).ok())
                .map(|meta| meta.len())
                .sum::<u64>();
            return MangaTranslatorModelStatus {
                id: spec.id.to_string(),
                name: spec.name.to_string(),
                description: spec.description.to_string(),
                required_for_local: spec.required_for_local,
                state: MangaTranslatorModelState::Ready,
                size_bytes: actual_size,
                downloaded_bytes: actual_size,
                total_bytes: actual_size,
                error: None,
            };
        }
        if let Some(error) = tracker.errors.get(spec.id) {
            return MangaTranslatorModelStatus {
                id: spec.id.to_string(),
                name: spec.name.to_string(),
                description: spec.description.to_string(),
                required_for_local: spec.required_for_local,
                state: MangaTranslatorModelState::Error,
                size_bytes: spec.estimated_bytes,
                downloaded_bytes: 0,
                total_bytes: spec.estimated_bytes,
                error: Some(error.clone()),
            };
        }
        MangaTranslatorModelStatus {
            id: spec.id.to_string(),
            name: spec.name.to_string(),
            description: spec.description.to_string(),
            required_for_local: spec.required_for_local,
            state: MangaTranslatorModelState::NotDownloaded,
            size_bytes: spec.estimated_bytes,
            downloaded_bytes: 0,
            total_bytes: spec.estimated_bytes,
            error: None,
        }
    }

    pub fn start_download(
        &self,
        model_id: &str,
        huggingface_mirror: String,
    ) -> Result<MangaTranslatorModelStatus, ModelError> {
        let spec = *find_spec(model_id).ok_or(ModelError::UnknownModel)?;
        if self.is_model_ready(model_id) {
            return Ok(self.status(model_id).unwrap());
        }
        let cancel = {
            let mut tracker = self.tracker.lock().unwrap_or_else(|p| p.into_inner());
            if tracker.active.contains_key(model_id) {
                return Ok(self.status_for_spec(&spec, &tracker));
            }
            tracker.errors.remove(model_id);
            let cancel = CancellationToken::new();
            tracker.active.insert(
                model_id.to_string(),
                ActiveDownload {
                    cancel: cancel.clone(),
                    downloaded_bytes: 0,
                    total_bytes: spec.estimated_bytes,
                },
            );
            cancel
        };

        let target_dir = self.model_dir(model_id);
        let tracker = Arc::clone(&self.tracker);
        let http = self.http.clone();
        let mirror = huggingface_mirror.trim_end_matches('/').to_string();
        let status_snapshot = self.status(model_id).unwrap();

        tokio::spawn(async move {
            let outcome =
                download_spec(&http, &spec, &target_dir, &mirror, &tracker, cancel.clone()).await;
            let mut guard = tracker.lock().unwrap_or_else(|p| p.into_inner());
            guard.active.remove(spec.id);
            match outcome {
                Ok(()) => {
                    guard.errors.remove(spec.id);
                }
                Err(error) => {
                    if !cancel.is_cancelled() {
                        guard.errors.insert(spec.id.to_string(), error);
                    }
                }
            }
        });

        Ok(status_snapshot)
    }

    pub fn delete_or_cancel(
        &self,
        model_id: &str,
    ) -> Result<MangaTranslatorModelStatus, ModelError> {
        let spec = *find_spec(model_id).ok_or(ModelError::UnknownModel)?;
        {
            let mut tracker = self.tracker.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(active) = tracker.active.remove(model_id) {
                active.cancel.cancel();
            }
            tracker.errors.remove(model_id);
        }
        let dir = self.model_dir(model_id);
        if dir.exists() {
            let _ = fs::remove_dir_all(&dir);
        }
        let tracker = self.tracker.lock().unwrap_or_else(|p| p.into_inner());
        Ok(self.status_for_spec(&spec, &tracker))
    }
}

#[derive(Debug)]
pub enum ModelError {
    UnknownModel,
}

fn find_spec(model_id: &str) -> Option<&'static ModelSpec> {
    MODEL_SPECS.iter().find(|spec| spec.id == model_id)
}

async fn download_spec(
    http: &reqwest::Client,
    spec: &ModelSpec,
    target_dir: &Path,
    mirror: &str,
    tracker: &Arc<Mutex<DownloadTracker>>,
    cancel: CancellationToken,
) -> Result<(), String> {
    fs::create_dir_all(target_dir).map_err(|error| format!("无法创建模型目录: {error}"))?;

    match spec.source {
        ModelSourceKind::NugetDirectMlRuntime => {
            let nupkg_path = target_dir.join("onnxruntime-directml.nupkg.part");
            stream_download_file(
                http,
                NUGET_DIRECTML_URL,
                &nupkg_path,
                spec.id,
                0,
                spec.estimated_bytes,
                true,
                tracker,
                &cancel,
            )
            .await?;
            let extract_dir = target_dir.to_path_buf();
            let extract_src = nupkg_path.clone();
            let extract_result = tokio::task::spawn_blocking(move || {
                extract_directml_nupkg(&extract_src, &extract_dir)
            })
            .await
            .map_err(|error| format!("解压 ONNX Runtime 失败: {error}"))?;
            let _ = fs::remove_file(&nupkg_path);
            extract_result
        }
        ModelSourceKind::HuggingFaceFiles(files) => {
            let mut completed_bytes = 0u64;
            let file_count = files.len();
            for (index, (remote_rel, local_name)) in files.iter().enumerate() {
                if cancel.is_cancelled() {
                    return Err("已取消下载".to_string());
                }
                let final_path = target_dir.join(local_name);
                if final_path.is_file()
                    && fs::metadata(&final_path)
                        .map(|m| m.len() > 0)
                        .unwrap_or(false)
                {
                    completed_bytes = completed_bytes
                        .saturating_add(fs::metadata(&final_path).map(|m| m.len()).unwrap_or(0));
                    continue;
                }
                let part_path = target_dir.join(format!("{local_name}.part"));
                let url = format!("{mirror}/{remote_rel}");
                let is_last_file = index + 1 == file_count;
                let bytes = stream_download_file(
                    http,
                    &url,
                    &part_path,
                    spec.id,
                    completed_bytes,
                    spec.estimated_bytes,
                    is_last_file,
                    tracker,
                    &cancel,
                )
                .await?;
                fs::rename(&part_path, &final_path).map_err(|error| {
                    let _ = fs::remove_file(&part_path);
                    format!("保存模型文件失败: {error}")
                })?;
                completed_bytes = completed_bytes.saturating_add(bytes);
            }
            Ok(())
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn stream_download_file(
    http: &reqwest::Client,
    url: &str,
    dest_part: &Path,
    model_id: &str,
    base_offset: u64,
    estimated_total: u64,
    is_last_file: bool,
    tracker: &Arc<Mutex<DownloadTracker>>,
    cancel: &CancellationToken,
) -> Result<u64, String> {
    let response = tokio::select! {
        _ = cancel.cancelled() => return Err("已取消下载".to_string()),
        result = http.get(url).send() => result.map_err(|error| format!("请求模型失败: {error}"))?,
    };
    if !response.status().is_success() {
        return Err(format!(
            "下载失败（HTTP {}），可在插件设置中切换 HuggingFace 镜像后重试",
            response.status().as_u16()
        ));
    }
    let content_length = response.content_length().unwrap_or(0);
    if content_length > 0 {
        let mut guard = tracker.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(active) = guard.active.get_mut(model_id) {
            let exact_total = base_offset.saturating_add(content_length);
            active.total_bytes = if is_last_file {
                exact_total
            } else {
                exact_total.max(estimated_total)
            };
        }
    }

    let mut file =
        fs::File::create(dest_part).map_err(|error| format!("创建临时下载文件失败: {error}"))?;
    let mut stream = response.bytes_stream();
    let mut written = 0u64;

    loop {
        let next_chunk = tokio::select! {
            _ = cancel.cancelled() => {
                drop(file);
                let _ = fs::remove_file(dest_part);
                return Err("已取消下载".to_string());
            }
            chunk = stream.next() => chunk,
        };
        let Some(chunk) = next_chunk else {
            break;
        };
        let bytes = chunk.map_err(|error| {
            let _ = fs::remove_file(dest_part);
            format!("下载流中断: {error}")
        })?;
        file.write_all(&bytes).map_err(|error| {
            let _ = fs::remove_file(dest_part);
            format!("写入磁盘失败: {error}")
        })?;
        written = written.saturating_add(bytes.len() as u64);
        let mut guard = tracker.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(active) = guard.active.get_mut(model_id) {
            active.downloaded_bytes = base_offset.saturating_add(written);
            if active.downloaded_bytes > active.total_bytes {
                active.total_bytes = active.downloaded_bytes;
            }
        }
    }
    file.flush()
        .map_err(|error| format!("刷新磁盘缓存失败: {error}"))?;
    Ok(written)
}

fn extract_directml_nupkg(nupkg_path: &Path, target_dir: &Path) -> Result<(), String> {
    let file =
        fs::File::open(nupkg_path).map_err(|error| format!("打开运行时压缩包失败: {error}"))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|error| format!("解析 NuGet 压缩包失败: {error}"))?;
    let mut found_ort = false;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| format!("读取压缩条目失败: {error}"))?;
        let normalized = entry.name().replace('\\', "/");
        let lower = normalized.to_ascii_lowercase();
        let Some(pos) = lower.find("runtimes/win-x64/native/") else {
            continue;
        };
        let file_name = &normalized[pos + "runtimes/win-x64/native/".len()..];
        if file_name.is_empty()
            || file_name.contains('/')
            || !file_name.to_ascii_lowercase().ends_with(".dll")
        {
            continue;
        }
        if file_name.eq_ignore_ascii_case("onnxruntime.dll") {
            found_ort = true;
        }
        let out_name = file_name;
        let out_path = target_dir.join(out_name);
        let temp_path = target_dir.join(format!("{out_name}.part"));
        let mut buffer = Vec::new();
        entry
            .read_to_end(&mut buffer)
            .map_err(|error| format!("读取 {out_name} 失败: {error}"))?;
        fs::write(&temp_path, &buffer).map_err(|error| format!("写入 {out_name} 失败: {error}"))?;
        fs::rename(&temp_path, &out_path)
            .map_err(|error| format!("保存 {out_name} 失败: {error}"))?;
    }
    if !found_ort {
        return Err("运行时包中未找到 win-x64 onnxruntime.dll".to_string());
    }
    Ok(())
}
