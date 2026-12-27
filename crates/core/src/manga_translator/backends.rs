use std::io::Cursor;
use std::path::Path;
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView, ImageFormat};
use serde::Deserialize;
use serde_json::{json, Value};

use super::models::ModelManager;
use super::onnx::{sample_block_colors, OnnxRuntimePool};
use super::types::{
    MangaPageTranslation, MangaTextBlock, MangaTranslatorBackend, MangaTranslatorConfig,
    MangaTranslatorExternalServerKind,
};

const MAX_VLM_LONG_EDGE: u32 = 1600;

pub struct TranslationExecutionInput<'a> {
    pub file_id: i64,
    pub translation_key: String,
    pub source_path: &'a Path,
    pub config: &'a MangaTranslatorConfig,
    pub api_key: Option<&'a str>,
    pub models: &'a Arc<ModelManager>,
    pub onnx: &'a Arc<OnnxRuntimePool>,
    pub http: &'a reqwest::Client,
}

pub async fn execute_translation(
    input: TranslationExecutionInput<'_>,
) -> Result<MangaPageTranslation, String> {
    let started = Instant::now();
    let path = input.source_path.to_path_buf();
    let (decoded, raw_bytes) = tokio::task::spawn_blocking(move || load_source_image(&path))
        .await
        .map_err(|error| format!("读取漫画图片任务失败: {error}"))??;
    let (image_width, image_height) = decoded.dimensions();

    let (blocks, inpainted_data_url) = match input.config.backend {
        MangaTranslatorBackend::VisionLlm => {
            let blocks =
                run_vision_llm_backend(input.http, &decoded, input.config, input.api_key).await?;
            (blocks, None)
        }
        MangaTranslatorBackend::LocalOnnx => {
            let onnx = Arc::clone(input.onnx);
            let models = Arc::clone(input.models);
            let use_gpu = input.config.use_gpu;
            let use_inpainting = input.config.use_inpainting;
            let image_for_onnx = decoded.clone();
            let analysis = tokio::task::spawn_blocking(move || {
                onnx.analyze_page(&image_for_onnx, &models, use_gpu, use_inpainting)
            })
            .await
            .map_err(|error| format!("本地 ONNX 推理任务失败: {error}"))??;

            if analysis.regions.is_empty() {
                (Vec::new(), analysis.inpainted_data_url)
            } else {
                let source_lines: Vec<String> = analysis
                    .regions
                    .iter()
                    .map(|region| region.text.clone())
                    .collect();
                let translated_lines =
                    translate_text_batch(input.http, &source_lines, input.config, input.api_key)
                        .await?;
                let blocks = analysis
                    .regions
                    .into_iter()
                    .enumerate()
                    .map(|(index, region)| {
                        let translated_text = translated_lines
                            .get(index)
                            .cloned()
                            .filter(|value| !value.trim().is_empty())
                            .unwrap_or_else(|| region.text.clone());
                        MangaTextBlock {
                            x: region.x,
                            y: region.y,
                            w: region.w,
                            h: region.h,
                            source_text: region.text,
                            translated_text,
                            vertical: region.vertical,
                            background_color: region.background_color,
                            text_color: region.text_color,
                            font_size_ratio: 0.0,
                        }
                    })
                    .collect();
                (blocks, analysis.inpainted_data_url)
            }
        }
        MangaTranslatorBackend::ExternalServer => {
            run_external_server_backend(input.http, &decoded, &raw_bytes, input.config).await?
        }
    };

    let created_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0);

    Ok(MangaPageTranslation {
        file_id: input.file_id,
        translation_key: input.translation_key,
        backend: input.config.backend,
        source_language: input.config.source_language.clone(),
        target_language: input.config.target_language.clone(),
        image_width,
        image_height,
        inpainted_data_url,
        blocks,
        elapsed_ms: started.elapsed().as_millis() as u64,
        cached: false,
        created_at_ms,
    })
}

fn load_source_image(path: &Path) -> Result<(DynamicImage, Vec<u8>), String> {
    let raw = std::fs::read(path).map_err(|error| format!("读取原图失败: {error}"))?;
    if raw.is_empty() {
        return Err("图片文件为空（0 B）".to_string());
    }
    let decoded =
        image::load_from_memory(&raw).map_err(|error| format!("解码图片失败: {error}"))?;
    Ok((decoded, raw))
}

async fn run_vision_llm_backend(
    http: &reqwest::Client,
    image: &DynamicImage,
    config: &MangaTranslatorConfig,
    api_key: Option<&str>,
) -> Result<Vec<MangaTextBlock>, String> {
    if config.api_model.trim().is_empty() {
        return Err(
            "请在漫画翻译插件设置中填写模型名称（例如 gpt-4o-mini / gemini-2.5-flash）。"
                .to_string(),
        );
    }
    let data_url = encode_resized_jpeg_data_url(image, MAX_VLM_LONG_EDGE)?;
    let custom_extra = if config.custom_prompt.trim().is_empty() {
        String::new()
    } else {
        format!(
            "\nAdditional translation notes: {}",
            config.custom_prompt.trim()
        )
    };
    let system_prompt = format!(
        "You are a manga page translator for live reading overlays. Detect all dialogue bubbles, narration boxes, and important captions in the image, transcribe the original {src} text, and translate each into natural, concise {dst} suitable for manga speech bubbles.\n\
Return STRICT JSON ONLY with shape: {{\"blocks\":[{{\"x\":0.1,\"y\":0.2,\"w\":0.15,\"h\":0.2,\"sourceText\":\"...\",\"translatedText\":\"...\",\"vertical\":true}}]}}.\n\
Coordinates x, y, w, h MUST be normalized in [0, 1] relative to the full image (x=left, y=top, w=width, h=height). Set vertical=true when the speech bubble is taller than wide or holds vertical manga text. If there is no text on the page, return {{\"blocks\":[]}}.{custom_extra}",
        src = config.source_language,
        dst = config.target_language,
    );

    let endpoint = chat_completions_endpoint(&config.api_base_url);
    let payload = json!({
        "model": config.api_model,
        "temperature": 0.2,
        "messages": [
            { "role": "system", "content": system_prompt },
            {
                "role": "user",
                "content": [
                    { "type": "text", "text": "Detect and translate all manga text regions in reading order. Reply with strict JSON only." },
                    { "type": "image_url", "image_url": { "url": data_url, "detail": "high" } }
                ]
            }
        ]
    });

    let content = post_chat_completion(http, &endpoint, api_key, &payload).await?;
    let raw_blocks = parse_vlm_blocks_json(&content)?;
    let rgb = image.to_rgb8();
    let (img_w, img_h) = rgb.dimensions();

    let mut result = Vec::with_capacity(raw_blocks.len());
    for raw in raw_blocks {
        let translated = raw.translated_text.trim().to_string();
        if translated.is_empty() {
            continue;
        }
        let bbox = normalize_bbox(raw.x, raw.y, raw.w, raw.h);
        if bbox[2] < 0.008 || bbox[3] < 0.008 {
            continue;
        }
        let (background_color, text_color) = sample_block_colors(&rgb, bbox);
        let vertical = raw
            .vertical
            .unwrap_or_else(|| (bbox[3] * img_h as f32) > (bbox[2] * img_w as f32) * 1.15);
        result.push(MangaTextBlock {
            x: bbox[0],
            y: bbox[1],
            w: bbox[2],
            h: bbox[3],
            source_text: raw.source_text.unwrap_or_default().trim().to_string(),
            translated_text: translated,
            vertical,
            background_color,
            text_color,
            font_size_ratio: 0.0,
        });
    }
    Ok(result)
}

async fn translate_text_batch(
    http: &reqwest::Client,
    lines: &[String],
    config: &MangaTranslatorConfig,
    api_key: Option<&str>,
) -> Result<Vec<String>, String> {
    if config.api_model.trim().is_empty() {
        return Err(
            "本地 ONNX 识别已完成，但尚未配置翻译模型名称（支持 OpenAI 兼容 API、Ollama 或 SakuraLLM）。"
                .to_string(),
        );
    }
    let endpoint = chat_completions_endpoint(&config.api_base_url);
    let custom_extra = if config.custom_prompt.trim().is_empty() {
        String::new()
    } else {
        format!("\nAdditional notes: {}", config.custom_prompt.trim())
    };
    let system_prompt = format!(
        "You are a manga translator. Translate the JSON array of {src} speech bubble lines into natural, concise {dst} preserving exact order and item count. Return STRICT JSON ONLY: {{\"translations\":[\"...\"]}}.{custom_extra}",
        src = config.source_language,
        dst = config.target_language,
    );
    let user_text = serde_json::to_string(lines).unwrap_or_else(|_| "[]".to_string());
    let payload = json!({
        "model": config.api_model,
        "temperature": 0.2,
        "messages": [
            { "role": "system", "content": system_prompt },
            { "role": "user", "content": user_text }
        ]
    });

    let content = post_chat_completion(http, &endpoint, api_key, &payload).await?;
    parse_batch_translations_json(&content, lines.len())
}

async fn run_external_server_backend(
    http: &reqwest::Client,
    image: &DynamicImage,
    raw_bytes: &[u8],
    config: &MangaTranslatorConfig,
) -> Result<(Vec<MangaTextBlock>, Option<String>), String> {
    let base = config.external_server_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err(
            "请在插件设置中填写外部翻译服务地址（例如 http://127.0.0.1:5003）。".to_string(),
        );
    }
    let rgb = image.to_rgb8();
    let (img_w, img_h) = rgb.dimensions();

    match config.external_server_kind {
        MangaTranslatorExternalServerKind::MangaTranslatorUi => {
            let url = format!("{base}/translate/json");
            let encoded = BASE64_STANDARD.encode(raw_bytes);
            let body = json!({
                "image": encoded,
                "config": {
                    "translator": {
                        "target_lang": map_manga_translator_lang(&config.target_language)
                    }
                }
            });
            let response = http
                .post(&url)
                .timeout(std::time::Duration::from_secs(120))
                .json(&body)
                .send()
                .await
                .map_err(|error| format!("连接 manga-translator-ui 服务失败（{url}）: {error}"))?;
            if !response.status().is_success() {
                let status = response.status().as_u16();
                let detail = response.text().await.unwrap_or_default();
                return Err(format!(
                    "外部翻译服务返回 HTTP {status}: {}",
                    detail.chars().take(200).collect::<String>()
                ));
            }
            let payload: Value = response
                .json()
                .await
                .map_err(|error| format!("解析外部翻译服务响应失败: {error}"))?;
            Ok(parse_external_response(&payload, &rgb, img_w, img_h))
        }
        MangaTranslatorExternalServerKind::Koharu => {
            let url = format!("{base}/api/translate");
            let encoded = BASE64_STANDARD.encode(raw_bytes);
            let body = json!({
                "image": encoded,
                "source_lang": config.source_language,
                "target_lang": config.target_language,
            });
            let response = http
                .post(&url)
                .timeout(std::time::Duration::from_secs(120))
                .json(&body)
                .send()
                .await
                .map_err(|error| format!("连接 Koharu 服务失败（{url}）: {error}"))?;
            if !response.status().is_success() {
                let status = response.status().as_u16();
                let detail = response.text().await.unwrap_or_default();
                return Err(format!(
                    "Koharu 服务返回 HTTP {status}: {}",
                    detail.chars().take(200).collect::<String>()
                ));
            }
            let payload: Value = response
                .json()
                .await
                .map_err(|error| format!("解析 Koharu 服务响应失败: {error}"))?;
            Ok(parse_external_response(&payload, &rgb, img_w, img_h))
        }
    }
}

fn map_manga_translator_lang(code: &str) -> &'static str {
    match code.to_ascii_lowercase().as_str() {
        "zh-cn" | "zh" | "chs" => "CHS",
        "zh-tw" | "cht" => "CHT",
        "en" | "eng" => "ENG",
        "ja" | "jpn" => "JPN",
        "ko" | "kor" => "KOR",
        _ => "CHS",
    }
}

fn parse_external_response(
    payload: &Value,
    rgb: &image::RgbImage,
    img_w: u32,
    img_h: u32,
) -> (Vec<MangaTextBlock>, Option<String>) {
    let inpainted = payload
        .get("inpainted")
        .or_else(|| payload.get("inpaintedDataUrl"))
        .or_else(|| payload.get("translated_image"))
        .and_then(Value::as_str)
        .map(|raw| {
            if raw.starts_with("data:image/") {
                raw.to_string()
            } else {
                format!("data:image/png;base64,{raw}")
            }
        });

    let items = payload
        .get("translations")
        .or_else(|| payload.get("blocks"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut blocks = Vec::new();
    for item in items {
        let translated = item
            .get("translation")
            .or_else(|| item.get("translatedText"))
            .or_else(|| item.get("text"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if translated.is_empty() {
            continue;
        }
        let source = item
            .get("original")
            .or_else(|| item.get("sourceText"))
            .or_else(|| item.get("src"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();

        let bbox = extract_external_bbox(&item, img_w, img_h);
        if bbox[2] < 0.008 || bbox[3] < 0.008 {
            continue;
        }
        let (background_color, text_color) = sample_block_colors(rgb, bbox);
        let vertical = item
            .get("vertical")
            .and_then(Value::as_bool)
            .unwrap_or_else(|| (bbox[3] * img_h as f32) > (bbox[2] * img_w as f32) * 1.15);

        blocks.push(MangaTextBlock {
            x: bbox[0],
            y: bbox[1],
            w: bbox[2],
            h: bbox[3],
            source_text: source,
            translated_text: translated,
            vertical,
            background_color,
            text_color,
            font_size_ratio: 0.0,
        });
    }
    (blocks, inpainted)
}

fn extract_external_bbox(item: &Value, img_w: u32, img_h: u32) -> [f32; 4] {
    if let (Some(x), Some(y), Some(w), Some(h)) = (
        item.get("x").and_then(Value::as_f64),
        item.get("y").and_then(Value::as_f64),
        item.get("w").and_then(Value::as_f64),
        item.get("h").and_then(Value::as_f64),
    ) {
        if x > 1.0 || y > 1.0 || w > 1.0 || h > 1.0 {
            return normalize_bbox(
                x as f32 / img_w.max(1) as f32,
                y as f32 / img_h.max(1) as f32,
                w as f32 / img_w.max(1) as f32,
                h as f32 / img_h.max(1) as f32,
            );
        }
        return normalize_bbox(x as f32, y as f32, w as f32, h as f32);
    }
    if let Some(min_x) = item.get("minX").and_then(Value::as_f64) {
        let min_y = item.get("minY").and_then(Value::as_f64).unwrap_or(0.0);
        let max_x = item.get("maxX").and_then(Value::as_f64).unwrap_or(min_x);
        let max_y = item.get("maxY").and_then(Value::as_f64).unwrap_or(min_y);
        return normalize_bbox(
            min_x as f32 / img_w.max(1) as f32,
            min_y as f32 / img_h.max(1) as f32,
            (max_x - min_x) as f32 / img_w.max(1) as f32,
            (max_y - min_y) as f32 / img_h.max(1) as f32,
        );
    }
    [0.0, 0.0, 0.0, 0.0]
}

fn chat_completions_endpoint(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/chat/completions")
    }
}

async fn post_chat_completion(
    http: &reqwest::Client,
    endpoint: &str,
    api_key: Option<&str>,
    payload: &Value,
) -> Result<String, String> {
    let mut request = http
        .post(endpoint)
        .timeout(std::time::Duration::from_secs(120))
        .json(payload);
    if let Some(key) = api_key.filter(|value| !value.trim().is_empty()) {
        request = request.bearer_auth(key.trim());
    }
    let response = request
        .send()
        .await
        .map_err(|error| format!("请求翻译接口失败（{endpoint}）: {error}"))?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|error| format!("读取翻译接口响应失败: {error}"))?;
    if !status.is_success() {
        return Err(format!(
            "翻译接口返回 HTTP {}: {}",
            status.as_u16(),
            text.chars().take(240).collect::<String>()
        ));
    }
    let parsed: Value = serde_json::from_str(&text)
        .map_err(|error| format!("翻译接口返回的不是合法 JSON: {error}"))?;
    let content = parsed["choices"][0]["message"]["content"]
        .as_str()
        .or_else(|| parsed["choices"][0]["message"]["content"][0]["text"].as_str())
        .ok_or_else(|| "翻译接口响应缺少 choices[0].message.content".to_string())?;
    Ok(content.to_string())
}

fn encode_resized_jpeg_data_url(
    image: &DynamicImage,
    max_long_edge: u32,
) -> Result<String, String> {
    let (w, h) = image.dimensions();
    let resized = if w.max(h) > max_long_edge {
        image.resize(max_long_edge, max_long_edge, FilterType::Triangle)
    } else {
        image.clone()
    };
    let mut bytes = Cursor::new(Vec::new());
    resized
        .to_rgb8()
        .write_to(&mut bytes, ImageFormat::Jpeg)
        .map_err(|error| format!("编码 JPEG 失败: {error}"))?;
    Ok(format!(
        "data:image/jpeg;base64,{}",
        BASE64_STANDARD.encode(bytes.into_inner())
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RawVlmBlock {
    pub(crate) x: f32,
    pub(crate) y: f32,
    pub(crate) w: f32,
    pub(crate) h: f32,
    #[serde(default, alias = "source_text")]
    pub(crate) source_text: Option<String>,
    #[serde(alias = "translated_text", alias = "text")]
    pub(crate) translated_text: String,
    #[serde(default)]
    pub(crate) vertical: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct RawVlmEnvelope {
    blocks: Vec<RawVlmBlock>,
}

pub(crate) fn parse_vlm_blocks_json(raw: &str) -> Result<Vec<RawVlmBlock>, String> {
    let cleaned = extract_json_payload(raw);
    if let Ok(envelope) = serde_json::from_str::<RawVlmEnvelope>(&cleaned) {
        return Ok(envelope.blocks);
    }
    if let Ok(blocks) = serde_json::from_str::<Vec<RawVlmBlock>>(&cleaned) {
        return Ok(blocks);
    }
    Err("无法从视觉模型响应中解析文本块 JSON，请检查模型是否支持结构化输出。".to_string())
}

pub(crate) fn parse_batch_translations_json(
    raw: &str,
    expected_len: usize,
) -> Result<Vec<String>, String> {
    let cleaned = extract_json_payload(raw);
    if let Ok(value) = serde_json::from_str::<Value>(&cleaned) {
        if let Some(items) = value.get("translations").and_then(Value::as_array) {
            return Ok(items
                .iter()
                .map(|v| v.as_str().unwrap_or("").trim().to_string())
                .collect());
        }
        if let Some(items) = value.as_array() {
            return Ok(items
                .iter()
                .map(|v| v.as_str().unwrap_or("").trim().to_string())
                .collect());
        }
    }
    let fallback: Vec<String> = raw
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect();
    if fallback.len() >= expected_len && expected_len > 0 {
        return Ok(fallback);
    }
    Err("无法解析翻译模型返回的结果数组。".to_string())
}

pub(crate) fn extract_json_payload(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(start) = trimmed.find("```") {
        let after = &trimmed[start + 3..];
        let body = after
            .strip_prefix("json")
            .or_else(|| after.strip_prefix("JSON"))
            .unwrap_or(after);
        if let Some(end) = body.find("```") {
            return body[..end].trim().to_string();
        }
    }
    if let (Some(start), Some(end)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if end > start {
            return trimmed[start..=end].to_string();
        }
    }
    if let (Some(start), Some(end)) = (trimmed.find('['), trimmed.rfind(']')) {
        if end > start {
            return trimmed[start..=end].to_string();
        }
    }
    trimmed.to_string()
}

pub(crate) fn normalize_bbox(x: f32, y: f32, w: f32, h: f32) -> [f32; 4] {
    // Support models that return 0..1000 or 0..100 percentage coordinates as well as 0..1.
    let scale = if x > 1.5 || y > 1.5 || w > 1.5 || h > 1.5 {
        if x > 100.5 || y > 100.5 || w > 100.5 || h > 100.5 {
            1000.0
        } else {
            100.0
        }
    } else {
        1.0
    };
    let nx = (x / scale).clamp(0.0, 0.99);
    let ny = (y / scale).clamp(0.0, 0.99);
    let nw = (w / scale).clamp(0.0, 1.0 - nx);
    let nh = (h / scale).clamp(0.0, 1.0 - ny);
    [nx, ny, nw, nh]
}
