use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MangaTranslatorBackend {
    VisionLlm,
    LocalOnnx,
    ExternalServer,
}

impl MangaTranslatorBackend {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::VisionLlm => "vision-llm",
            Self::LocalOnnx => "local-onnx",
            Self::ExternalServer => "external-server",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MangaTranslatorExternalServerKind {
    MangaTranslatorUi,
    Koharu,
}

impl MangaTranslatorExternalServerKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::MangaTranslatorUi => "manga-translator-ui",
            Self::Koharu => "koharu",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MangaTranslatorConfig {
    pub backend: MangaTranslatorBackend,
    pub source_language: String,
    pub target_language: String,
    pub api_base_url: String,
    pub api_model: String,
    pub has_api_key: bool,
    pub external_server_url: String,
    pub external_server_kind: MangaTranslatorExternalServerKind,
    pub huggingface_mirror: String,
    pub use_gpu: bool,
    pub use_inpainting: bool,
    pub auto_lookahead: u8,
    pub folder_concurrency: u8,
    pub font_scale: f32,
    pub custom_prompt: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateMangaTranslatorConfigRequest {
    pub backend: Option<MangaTranslatorBackend>,
    pub source_language: Option<String>,
    pub target_language: Option<String>,
    pub api_base_url: Option<String>,
    pub api_model: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub api_key: Option<Option<String>>,
    pub external_server_url: Option<String>,
    pub external_server_kind: Option<MangaTranslatorExternalServerKind>,
    pub huggingface_mirror: Option<String>,
    pub use_gpu: Option<bool>,
    pub use_inpainting: Option<bool>,
    pub auto_lookahead: Option<u8>,
    pub folder_concurrency: Option<u8>,
    pub font_scale: Option<f32>,
    pub custom_prompt: Option<String>,
}

fn deserialize_double_option<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::<String>::deserialize(deserializer)?))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MangaTranslatorModelState {
    NotDownloaded,
    Downloading,
    Ready,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MangaTranslatorModelStatus {
    pub id: String,
    pub name: String,
    pub description: String,
    pub required_for_local: bool,
    pub state: MangaTranslatorModelState,
    pub size_bytes: u64,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MangaTranslatorModelListResponse {
    pub models_dir: String,
    pub items: Vec<MangaTranslatorModelStatus>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MangaTextBlock {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub source_text: String,
    pub translated_text: String,
    pub vertical: bool,
    pub background_color: String,
    pub text_color: String,
    pub font_size_ratio: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MangaPageTranslation {
    pub file_id: i64,
    pub translation_key: String,
    pub backend: MangaTranslatorBackend,
    pub source_language: String,
    pub target_language: String,
    pub image_width: u32,
    pub image_height: u32,
    pub inpainted_data_url: Option<String>,
    pub blocks: Vec<MangaTextBlock>,
    pub elapsed_ms: u64,
    pub cached: bool,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MangaPageTranslationLookup {
    pub cached: bool,
    pub translation: Option<MangaPageTranslation>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MangaTranslatePriority {
    #[default]
    Interactive,
    Prefetch,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslateMangaPageRequest {
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub priority: MangaTranslatePriority,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MangaFolderJobState {
    Idle,
    Running,
    Completed,
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartMangaFolderJobRequest {
    pub folder_id: Option<i64>,
    pub root_id: Option<i64>,
    #[serde(default)]
    pub include_descendants: bool,
    #[serde(default)]
    pub file_ids: Option<Vec<i64>>,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MangaFolderJobStatus {
    pub job_id: Option<String>,
    pub state: MangaFolderJobState,
    pub total: u64,
    pub completed: u64,
    pub skipped: u64,
    pub failed: u64,
    pub current_file_id: Option<i64>,
    pub current_file_name: Option<String>,
    pub last_error: Option<String>,
    pub started_at_ms: Option<i64>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MangaTranslatorCacheClearResponse {
    pub deleted_entries: u64,
    pub freed_bytes: u64,
}
