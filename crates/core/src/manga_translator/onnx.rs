use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView, Rgb, RgbImage};
use ndarray::{Array2, Array4};
use ort::session::{Session, SessionInputValue};
use ort::value::TensorRef;

use super::models::{
    ModelManager, MODEL_ID_LAMA_INPAINT, MODEL_ID_MANGA_OCR, MODEL_ID_ORT_DIRECTML,
    MODEL_ID_TEXT_DETECTOR,
};

const DETECTOR_INPUT_SIZE: u32 = 1024;
const OCR_INPUT_SIZE: u32 = 224;
const OCR_MAX_TOKENS: usize = 96;
const LAMA_INPUT_SIZE: u32 = 512;

#[derive(Debug, Clone)]
pub struct DetectedRegion {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub vertical: bool,
    pub text: String,
    pub background_color: String,
    pub text_color: String,
}

#[derive(Debug, Clone)]
pub struct LocalOnnxPageAnalysis {
    pub regions: Vec<DetectedRegion>,
    pub inpainted_data_url: Option<String>,
}

struct LoadedSessions {
    env: ort::environment::Environment,
    use_gpu: bool,
    detector: Option<Session>,
    ocr_encoder: Option<Session>,
    ocr_decoder: Option<Session>,
    ocr_vocab: Option<Vec<String>>,
    lama: Option<Session>,
}

pub struct OnnxRuntimePool {
    inner: Mutex<Option<LoadedSessions>>,
}

impl Default for OnnxRuntimePool {
    fn default() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }
}

impl OnnxRuntimePool {
    pub fn invalidate(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        *guard = None;
    }

    pub fn analyze_page(
        &self,
        image: &DynamicImage,
        models: &Arc<ModelManager>,
        use_gpu: bool,
        use_inpainting: bool,
    ) -> Result<LocalOnnxPageAnalysis, String> {
        if !models.is_model_ready(MODEL_ID_ORT_DIRECTML) {
            return Err(
                "尚未下载本地推理运行时（onnxruntime-directml），请在插件设置中点击下载。"
                    .to_string(),
            );
        }
        if !models.is_model_ready(MODEL_ID_TEXT_DETECTOR) {
            return Err(
                "尚未下载漫画气泡检测模型（comic-text-detector），请在插件设置中点击下载。"
                    .to_string(),
            );
        }
        if !models.is_model_ready(MODEL_ID_MANGA_OCR) {
            return Err(
                "尚未下载漫画文字识别模型（manga-ocr），请在插件设置中点击下载。".to_string(),
            );
        }

        let rgb = image.to_rgb8();
        let (width, height) = rgb.dimensions();

        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if guard
            .as_ref()
            .is_some_and(|loaded| loaded.use_gpu != use_gpu)
        {
            *guard = None;
        }
        if guard.is_none() {
            let dll_path = models
                .model_dir(MODEL_ID_ORT_DIRECTML)
                .join("onnxruntime.dll");
            let env = ort::init_from(&dll_path)
                .map_err(|error| format!("加载 onnxruntime.dll 失败: {error}"))?
                .build()
                .map_err(|error| format!("初始化 ONNX Runtime 失败: {error}"))?;
            *guard = Some(LoadedSessions {
                env,
                use_gpu,
                detector: None,
                ocr_encoder: None,
                ocr_decoder: None,
                ocr_vocab: None,
                lama: None,
            });
        }
        let loaded = guard.as_mut().expect("loaded sessions initialized");

        if loaded.detector.is_none() {
            let path = models
                .model_dir(MODEL_ID_TEXT_DETECTOR)
                .join("comic-text-detector.onnx");
            loaded.detector = Some(create_session(&loaded.env, &path, loaded.use_gpu)?);
        }
        if loaded.ocr_encoder.is_none()
            || loaded.ocr_decoder.is_none()
            || loaded.ocr_vocab.is_none()
        {
            let dir = models.model_dir(MODEL_ID_MANGA_OCR);
            loaded.ocr_encoder = Some(create_session(
                &loaded.env,
                &dir.join("encoder_model.onnx"),
                loaded.use_gpu,
            )?);
            loaded.ocr_decoder = Some(create_session(
                &loaded.env,
                &dir.join("decoder_model.onnx"),
                loaded.use_gpu,
            )?);
            loaded.ocr_vocab = Some(load_vocab(&dir.join("vocab.txt"))?);
        }

        let raw_boxes = run_text_detector(loaded.detector.as_mut().unwrap(), &rgb)?;

        let encoder = loaded.ocr_encoder.as_mut().unwrap();
        let decoder = loaded.ocr_decoder.as_mut().unwrap();
        let vocab = loaded.ocr_vocab.as_ref().unwrap();

        let mut regions = Vec::with_capacity(raw_boxes.len());
        for bbox in raw_boxes {
            let text = run_manga_ocr(encoder, decoder, vocab, &rgb, bbox)?;
            let cleaned = text.trim().to_string();
            if cleaned.is_empty() {
                continue;
            }
            let (background_color, text_color) = sample_block_colors(&rgb, bbox);
            let vertical = (bbox[3] * height as f32) > (bbox[2] * width as f32) * 1.15;
            regions.push(DetectedRegion {
                x: bbox[0],
                y: bbox[1],
                w: bbox[2],
                h: bbox[3],
                vertical,
                text: cleaned,
                background_color,
                text_color,
            });
        }

        // Manga reading order: top-to-bottom bands, right-to-left within a band.
        regions.sort_by(|left, right| {
            let band_left = (left.y * 5.0).floor() as i32;
            let band_right = (right.y * 5.0).floor() as i32;
            band_left
                .cmp(&band_right)
                .then_with(|| right.x.total_cmp(&left.x))
                .then_with(|| left.y.total_cmp(&right.y))
        });

        let inpainted_data_url = if use_inpainting
            && !regions.is_empty()
            && models.is_model_ready(MODEL_ID_LAMA_INPAINT)
        {
            if loaded.lama.is_none() {
                let path = models
                    .model_dir(MODEL_ID_LAMA_INPAINT)
                    .join("lama-manga.onnx");
                loaded.lama = Some(create_session(&loaded.env, &path, loaded.use_gpu)?);
            }
            match run_lama_inpainting(loaded.lama.as_mut().unwrap(), &rgb, &regions) {
                Ok(url) => Some(url),
                Err(error) => {
                    tracing::warn!(%error, "LaMa inpainting fell back to bubble fill");
                    None
                }
            }
        } else {
            None
        };

        Ok(LocalOnnxPageAnalysis {
            regions,
            inpainted_data_url,
        })
    }
}

fn create_session(
    env: &ort::environment::Environment,
    model_path: &Path,
    use_gpu: bool,
) -> Result<Session, String> {
    let mut builder =
        Session::builder(env).map_err(|error| format!("创建 ONNX 会话构建器失败: {error}"))?;
    if use_gpu {
        let ep = ort::ep::DirectML::default().build();
        builder = builder
            .with_execution_providers([ep])
            .unwrap_or_else(|error| error.recover());
    }
    builder
        .commit_from_file(model_path)
        .map_err(|error| format!("加载模型 {} 失败: {error}", model_path.display()))
}

fn load_vocab(path: &Path) -> Result<Vec<String>, String> {
    let content = fs::read_to_string(path)
        .map_err(|error| format!("读取 manga-ocr vocab.txt 失败: {error}"))?;
    let tokens: Vec<String> = content.lines().map(|line| line.to_string()).collect();
    if tokens.is_empty() {
        return Err("manga-ocr vocab.txt 为空".to_string());
    }
    Ok(tokens)
}

fn run_text_detector(session: &mut Session, rgb: &RgbImage) -> Result<Vec<[f32; 4]>, String> {
    let (orig_w, orig_h) = rgb.dimensions();
    if orig_w == 0 || orig_h == 0 {
        return Ok(Vec::new());
    }
    let scale = (DETECTOR_INPUT_SIZE as f32 / orig_w as f32)
        .min(DETECTOR_INPUT_SIZE as f32 / orig_h as f32);
    let resized_w = ((orig_w as f32 * scale).round() as u32).clamp(1, DETECTOR_INPUT_SIZE);
    let resized_h = ((orig_h as f32 * scale).round() as u32).clamp(1, DETECTOR_INPUT_SIZE);
    let resized = image::imageops::resize(rgb, resized_w, resized_h, FilterType::Triangle);

    let mut input = Array4::<f32>::zeros((
        1,
        3,
        DETECTOR_INPUT_SIZE as usize,
        DETECTOR_INPUT_SIZE as usize,
    ));
    for y in 0..resized_h as usize {
        for x in 0..resized_w as usize {
            let pixel = resized.get_pixel(x as u32, y as u32);
            input[[0, 0, y, x]] = pixel[0] as f32 / 255.0;
            input[[0, 1, y, x]] = pixel[1] as f32 / 255.0;
            input[[0, 2, y, x]] = pixel[2] as f32 / 255.0;
        }
    }

    let input_name = session
        .inputs()
        .first()
        .map(|outlet| outlet.name().to_string())
        .unwrap_or_else(|| "images".to_string());
    let tensor = TensorRef::from_array_view(input.view())
        .map_err(|error| format!("构造检测输入张量失败: {error}"))?;
    let outputs = session
        .run(vec![(input_name, SessionInputValue::from(tensor))])
        .map_err(|error| format!("运行气泡检测模型失败: {error}"))?;

    let mut candidates: Vec<(f32, [f32; 4])> = Vec::new();
    let mut mask_fallback: Option<Vec<[f32; 4]>> = None;

    for idx in 0..outputs.len() {
        let Ok(array) = outputs[idx].try_extract_array::<f32>() else {
            continue;
        };
        let shape = array.shape();
        if shape.len() == 3 && shape[0] == 1 && shape[2] >= 5 {
            for row in 0..shape[1] {
                let cx = array[[0, row, 0]];
                let cy = array[[0, row, 1]];
                let bw = array[[0, row, 2]];
                let bh = array[[0, row, 3]];
                let obj_conf = array[[0, row, 4]];
                let cls_conf = if shape[2] > 5 {
                    array[[0, row, 5]]
                } else {
                    1.0
                };
                let score = obj_conf * cls_conf;
                if score < 0.35 || bw <= 2.0 || bh <= 2.0 {
                    continue;
                }
                let x1 = ((cx - bw * 0.5) / resized_w as f32).clamp(0.0, 1.0);
                let y1 = ((cy - bh * 0.5) / resized_h as f32).clamp(0.0, 1.0);
                let x2 = ((cx + bw * 0.5) / resized_w as f32).clamp(0.0, 1.0);
                let y2 = ((cy + bh * 0.5) / resized_h as f32).clamp(0.0, 1.0);
                if x2 - x1 > 0.01 && y2 - y1 > 0.01 {
                    candidates.push((score, [x1, y1, x2 - x1, y2 - y1]));
                }
            }
        } else if shape.len() == 4 && shape[0] == 1 && shape[1] == 1 && mask_fallback.is_none() {
            mask_fallback = Some(extract_boxes_from_mask(
                &array,
                shape[2],
                shape[3],
                resized_w as f32 / DETECTOR_INPUT_SIZE as f32,
                resized_h as f32 / DETECTOR_INPUT_SIZE as f32,
            ));
        }
    }

    if !candidates.is_empty() {
        Ok(nms_boxes(candidates, 0.45, 48))
    } else {
        Ok(mask_fallback.unwrap_or_default())
    }
}

fn extract_boxes_from_mask(
    mask: &ndarray::ArrayViewD<'_, f32>,
    mask_h: usize,
    mask_w: usize,
    valid_w_ratio: f32,
    valid_h_ratio: f32,
) -> Vec<[f32; 4]> {
    let step = (mask_w / 128).max(1);
    let gw = mask_w / step;
    let gh = mask_h / step;
    let active_gw = ((gw as f32 * valid_w_ratio).ceil() as usize).clamp(1, gw);
    let active_gh = ((gh as f32 * valid_h_ratio).ceil() as usize).clamp(1, gh);

    let mut grid = vec![false; active_gw * active_gh];
    for gy in 0..active_gh {
        let my = (gy * step).min(mask_h - 1);
        for gx in 0..active_gw {
            let mx = (gx * step).min(mask_w - 1);
            if mask[[0, 0, my, mx]] > 0.45 {
                grid[gy * active_gw + gx] = true;
            }
        }
    }

    let mut visited = vec![false; grid.len()];
    let mut boxes = Vec::new();
    let mut queue = std::collections::VecDeque::new();

    for sy in 0..active_gh {
        for sx in 0..active_gw {
            let start = sy * active_gw + sx;
            if !grid[start] || visited[start] {
                continue;
            }
            visited[start] = true;
            queue.push_back((sx, sy));
            let (mut min_x, mut max_x, mut min_y, mut max_y) = (sx, sx, sy, sy);
            let mut count = 0usize;

            while let Some((cx, cy)) = queue.pop_front() {
                count += 1;
                min_x = min_x.min(cx);
                max_x = max_x.max(cx);
                min_y = min_y.min(cy);
                max_y = max_y.max(cy);
                for dy in -1i32..=1 {
                    for dx in -1i32..=1 {
                        if dx == 0 && dy == 0 {
                            continue;
                        }
                        let nx = cx as i32 + dx;
                        let ny = cy as i32 + dy;
                        if nx < 0 || ny < 0 || nx >= active_gw as i32 || ny >= active_gh as i32 {
                            continue;
                        }
                        let ni = ny as usize * active_gw + nx as usize;
                        if grid[ni] && !visited[ni] {
                            visited[ni] = true;
                            queue.push_back((nx as usize, ny as usize));
                        }
                    }
                }
            }

            if count >= 4 {
                let x = (min_x as f32 / active_gw as f32).clamp(0.0, 0.99);
                let y = (min_y as f32 / active_gh as f32).clamp(0.0, 0.99);
                let w = (((max_x + 1 - min_x) as f32) / active_gw as f32).clamp(0.015, 1.0 - x);
                let h = (((max_y + 1 - min_y) as f32) / active_gh as f32).clamp(0.015, 1.0 - y);
                boxes.push([x, y, w, h]);
            }
        }
    }
    boxes.truncate(48);
    boxes
}

fn nms_boxes(
    mut candidates: Vec<(f32, [f32; 4])>,
    iou_threshold: f32,
    max_boxes: usize,
) -> Vec<[f32; 4]> {
    candidates.sort_by(|left, right| right.0.total_cmp(&left.0));
    let mut kept: Vec<[f32; 4]> = Vec::new();
    for (_, box_a) in candidates {
        if kept
            .iter()
            .any(|box_b| box_iou(box_a, *box_b) > iou_threshold)
        {
            continue;
        }
        kept.push(box_a);
        if kept.len() >= max_boxes {
            break;
        }
    }
    kept
}

fn box_iou(a: [f32; 4], b: [f32; 4]) -> f32 {
    let x1 = a[0].max(b[0]);
    let y1 = a[1].max(b[1]);
    let x2 = (a[0] + a[2]).min(b[0] + b[2]);
    let y2 = (a[1] + a[3]).min(b[1] + b[3]);
    let inter = (x2 - x1).max(0.0) * (y2 - y1).max(0.0);
    if inter <= 0.0 {
        return 0.0;
    }
    let union = a[2] * a[3] + b[2] * b[3] - inter;
    if union <= 0.0 {
        0.0
    } else {
        inter / union
    }
}

fn run_manga_ocr(
    encoder: &mut Session,
    decoder: &mut Session,
    vocab: &[String],
    rgb: &RgbImage,
    bbox: [f32; 4],
) -> Result<String, String> {
    let (img_w, img_h) = rgb.dimensions();
    let pad_x = (bbox[2] * img_w as f32 * 0.06).round() as i64;
    let pad_y = (bbox[3] * img_h as f32 * 0.06).round() as i64;
    let x0 = ((bbox[0] * img_w as f32).floor() as i64 - pad_x).clamp(0, img_w as i64 - 1) as u32;
    let y0 = ((bbox[1] * img_h as f32).floor() as i64 - pad_y).clamp(0, img_h as i64 - 1) as u32;
    let x1 = (((bbox[0] + bbox[2]) * img_w as f32).ceil() as i64 + pad_x)
        .clamp((x0 + 1) as i64, img_w as i64) as u32;
    let y1 = (((bbox[1] + bbox[3]) * img_h as f32).ceil() as i64 + pad_y)
        .clamp((y0 + 1) as i64, img_h as i64) as u32;

    let crop = DynamicImage::ImageRgb8(rgb.view(x0, y0, x1 - x0, y1 - y0).to_image())
        .grayscale()
        .to_rgb8();
    let resized =
        image::imageops::resize(&crop, OCR_INPUT_SIZE, OCR_INPUT_SIZE, FilterType::Triangle);

    let mut pixel_values =
        Array4::<f32>::zeros((1, 3, OCR_INPUT_SIZE as usize, OCR_INPUT_SIZE as usize));
    for y in 0..OCR_INPUT_SIZE as usize {
        for x in 0..OCR_INPUT_SIZE as usize {
            let p = resized.get_pixel(x as u32, y as u32);
            pixel_values[[0, 0, y, x]] = (p[0] as f32 / 255.0 - 0.5) / 0.5;
            pixel_values[[0, 1, y, x]] = (p[1] as f32 / 255.0 - 0.5) / 0.5;
            pixel_values[[0, 2, y, x]] = (p[2] as f32 / 255.0 - 0.5) / 0.5;
        }
    }

    let enc_input_name = encoder
        .inputs()
        .first()
        .map(|outlet| outlet.name().to_string())
        .unwrap_or_else(|| "pixel_values".to_string());
    let enc_tensor = TensorRef::from_array_view(pixel_values.view())
        .map_err(|error| format!("构造 OCR 编码器输入失败: {error}"))?;
    let enc_outputs = encoder
        .run(vec![(enc_input_name, SessionInputValue::from(enc_tensor))])
        .map_err(|error| format!("运行 OCR 编码器失败: {error}"))?;
    let hidden = enc_outputs[0]
        .try_extract_array::<f32>()
        .map_err(|error| format!("读取 OCR 编码器输出失败: {error}"))?
        .to_owned();

    let cls_id = vocab.iter().position(|token| token == "[CLS]").unwrap_or(2) as i64;
    let sep_id = vocab.iter().position(|token| token == "[SEP]").unwrap_or(3) as i64;

    let dec_input_names: Vec<String> = decoder
        .inputs()
        .iter()
        .map(|outlet| outlet.name().to_string())
        .collect();
    let mut token_ids: Vec<i64> = vec![cls_id];

    for _ in 0..OCR_MAX_TOKENS {
        let ids_array = Array2::from_shape_vec((1, token_ids.len()), token_ids.clone())
            .map_err(|error| format!("构造 OCR token 序列失败: {error}"))?;
        let ids_tensor = TensorRef::from_array_view(ids_array.view())
            .map_err(|error| format!("构造 OCR token 张量失败: {error}"))?;
        let hidden_tensor = TensorRef::from_array_view(hidden.view())
            .map_err(|error| format!("构造 OCR hidden 张量失败: {error}"))?;

        let mut inputs: Vec<(String, SessionInputValue<'_>)> = Vec::with_capacity(2);
        let ids_name = dec_input_names
            .iter()
            .find(|name| name.contains("input_ids"))
            .cloned()
            .unwrap_or_else(|| "input_ids".to_string());
        let hidden_name = dec_input_names
            .iter()
            .find(|name| name.contains("encoder"))
            .cloned()
            .unwrap_or_else(|| "encoder_hidden_states".to_string());
        inputs.push((ids_name, SessionInputValue::from(ids_tensor)));
        inputs.push((hidden_name, SessionInputValue::from(hidden_tensor)));

        let dec_outputs = decoder
            .run(inputs)
            .map_err(|error| format!("运行 OCR 解码器失败: {error}"))?;
        let logits = dec_outputs[0]
            .try_extract_array::<f32>()
            .map_err(|error| format!("读取 OCR logits 失败: {error}"))?;
        let shape = logits.shape();
        if shape.len() != 3 || shape[1] == 0 {
            break;
        }
        let step_index = shape[1] - 1;
        let vocab_len = shape[2];
        let mut best_id = sep_id as usize;
        let mut best_score = f32::NEG_INFINITY;
        for token_idx in 0..vocab_len {
            let value = logits[[0, step_index, token_idx]];
            if value > best_score {
                best_score = value;
                best_id = token_idx;
            }
        }
        let next_id = best_id as i64;
        if next_id == sep_id {
            break;
        }
        token_ids.push(next_id);
    }

    let mut decoded = String::new();
    for id in token_ids.into_iter().skip(1) {
        if let Some(token) = vocab.get(id as usize) {
            if matches!(
                token.as_str(),
                "[PAD]" | "[UNK]" | "[CLS]" | "[SEP]" | "[MASK]"
            ) {
                continue;
            }
            if let Some(stripped) = token.strip_prefix("##") {
                decoded.push_str(stripped);
            } else {
                decoded.push_str(token);
            }
        }
    }
    Ok(decoded)
}

fn run_lama_inpainting(
    session: &mut Session,
    rgb: &RgbImage,
    regions: &[DetectedRegion],
) -> Result<String, String> {
    let (orig_w, orig_h) = rgb.dimensions();
    let resized =
        image::imageops::resize(rgb, LAMA_INPUT_SIZE, LAMA_INPUT_SIZE, FilterType::Triangle);

    let mut image_tensor =
        Array4::<f32>::zeros((1, 3, LAMA_INPUT_SIZE as usize, LAMA_INPUT_SIZE as usize));
    let mut mask_tensor =
        Array4::<f32>::zeros((1, 1, LAMA_INPUT_SIZE as usize, LAMA_INPUT_SIZE as usize));

    for y in 0..LAMA_INPUT_SIZE as usize {
        for x in 0..LAMA_INPUT_SIZE as usize {
            let p = resized.get_pixel(x as u32, y as u32);
            image_tensor[[0, 0, y, x]] = p[0] as f32 / 255.0;
            image_tensor[[0, 1, y, x]] = p[1] as f32 / 255.0;
            image_tensor[[0, 2, y, x]] = p[2] as f32 / 255.0;
        }
    }
    for region in regions {
        let x0 = ((region.x * LAMA_INPUT_SIZE as f32).floor() as i32 - 3)
            .clamp(0, LAMA_INPUT_SIZE as i32 - 1) as usize;
        let y0 = ((region.y * LAMA_INPUT_SIZE as f32).floor() as i32 - 3)
            .clamp(0, LAMA_INPUT_SIZE as i32 - 1) as usize;
        let x1 = (((region.x + region.w) * LAMA_INPUT_SIZE as f32).ceil() as i32 + 3)
            .clamp(0, LAMA_INPUT_SIZE as i32) as usize;
        let y1 = (((region.y + region.h) * LAMA_INPUT_SIZE as f32).ceil() as i32 + 3)
            .clamp(0, LAMA_INPUT_SIZE as i32) as usize;
        for y in y0..y1 {
            for x in x0..x1 {
                mask_tensor[[0, 0, y, x]] = 1.0;
            }
        }
    }

    let names: Vec<String> = session
        .inputs()
        .iter()
        .map(|outlet| outlet.name().to_string())
        .collect();
    let img_name = names
        .first()
        .cloned()
        .unwrap_or_else(|| "image".to_string());
    let mask_name = names.get(1).cloned().unwrap_or_else(|| "mask".to_string());

    let img_ref = TensorRef::from_array_view(image_tensor.view())
        .map_err(|error| format!("构造 LaMa 图像张量失败: {error}"))?;
    let mask_ref = TensorRef::from_array_view(mask_tensor.view())
        .map_err(|error| format!("构造 LaMa 掩码张量失败: {error}"))?;
    let outputs = session
        .run(vec![
            (img_name, SessionInputValue::from(img_ref)),
            (mask_name, SessionInputValue::from(mask_ref)),
        ])
        .map_err(|error| format!("运行 LaMa 背景修补模型失败: {error}"))?;

    let out = outputs[0]
        .try_extract_array::<f32>()
        .map_err(|error| format!("读取 LaMa 输出失败: {error}"))?;
    let mut inpainted_512 = RgbImage::new(LAMA_INPUT_SIZE, LAMA_INPUT_SIZE);
    let max_val = out.iter().copied().fold(0.0f32, f32::max);
    let scale = if max_val <= 1.5 { 255.0 } else { 1.0 };

    for y in 0..LAMA_INPUT_SIZE as usize {
        for x in 0..LAMA_INPUT_SIZE as usize {
            let r = (out[[0, 0, y, x]] * scale).clamp(0.0, 255.0) as u8;
            let g = (out[[0, 1, y, x]] * scale).clamp(0.0, 255.0) as u8;
            let b = (out[[0, 2, y, x]] * scale).clamp(0.0, 255.0) as u8;
            inpainted_512.put_pixel(x as u32, y as u32, Rgb([r, g, b]));
        }
    }

    // Preserve unmasked artwork at sharp output dimensions; patch only masked bubble boxes.
    let target_long = orig_w.max(orig_h).min(1600);
    let (out_w, out_h) = if orig_w >= orig_h {
        let h = ((orig_h as f64 * target_long as f64 / orig_w as f64).round() as u32).max(1);
        (target_long, h)
    } else {
        let w = ((orig_w as f64 * target_long as f64 / orig_h as f64).round() as u32).max(1);
        (w, target_long)
    };
    let mut composite = image::imageops::resize(rgb, out_w, out_h, FilterType::Triangle);
    let upscaled = image::imageops::resize(&inpainted_512, out_w, out_h, FilterType::CatmullRom);
    for region in regions {
        let x0 = ((region.x * out_w as f32).floor() as i32).clamp(0, out_w as i32 - 1) as u32;
        let y0 = ((region.y * out_h as f32).floor() as i32).clamp(0, out_h as i32 - 1) as u32;
        let x1 =
            (((region.x + region.w) * out_w as f32).ceil() as i32).clamp(0, out_w as i32) as u32;
        let y1 =
            (((region.y + region.h) * out_h as f32).ceil() as i32).clamp(0, out_h as i32) as u32;
        for y in y0..y1 {
            for x in x0..x1 {
                composite.put_pixel(x, y, *upscaled.get_pixel(x, y));
            }
        }
    }

    let encoder = webp::Encoder::from_rgb(composite.as_raw(), out_w, out_h);
    let webp_mem = encoder.encode(82.0);
    Ok(format!(
        "data:image/webp;base64,{}",
        BASE64_STANDARD.encode(&*webp_mem)
    ))
}

/// Samples pixels along an inscribed ellipse inside a normalized box to estimate
/// the speech bubble's interior fill color and a high-contrast foreground text color,
/// avoiding outer corners that lie outside oval speech bubbles.
pub fn sample_block_colors(rgb: &RgbImage, bbox: [f32; 4]) -> (String, String) {
    let (w, h) = rgb.dimensions();
    if w == 0 || h == 0 {
        return ("#ffffff".to_string(), "#141414".to_string());
    }
    let bw = (bbox[2] * w as f32).max(1.0);
    let bh = (bbox[3] * h as f32).max(1.0);
    let cx = (bbox[0] + bbox[2] * 0.5) * w as f32;
    let cy = (bbox[1] + bbox[3] * 0.5) * h as f32;
    let rx = bw * 0.36;
    let ry = bh * 0.36;

    let mut rs = Vec::with_capacity(24);
    let mut gs = Vec::with_capacity(24);
    let mut bs = Vec::with_capacity(24);

    for idx in 0..24 {
        let angle = (idx as f32 / 24.0) * std::f32::consts::TAU;
        let px_x = (cx + rx * angle.cos()).round().clamp(0.0, (w - 1) as f32) as u32;
        let px_y = (cy + ry * angle.sin()).round().clamp(0.0, (h - 1) as f32) as u32;
        let px = rgb.get_pixel(px_x, px_y);
        rs.push(px[0]);
        gs.push(px[1]);
        bs.push(px[2]);
    }

    if rs.is_empty() {
        return ("#ffffff".to_string(), "#141414".to_string());
    }
    rs.sort_unstable();
    gs.sort_unstable();
    bs.sort_unstable();
    let mid = rs.len() / 2;
    let r = rs[mid];
    let g = gs[mid];
    let b = bs[mid];
    let luminance = 0.299 * r as f32 + 0.587 * g as f32 + 0.114 * b as f32;
    let text_color = if luminance >= 135.0 {
        "#141414".to_string()
    } else {
        "#f7f7f7".to_string()
    };
    (format!("#{r:02x}{g:02x}{b:02x}"), text_color)
}
