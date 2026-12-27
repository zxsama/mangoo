use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use super::types::{
    MangaTranslatorBackend, MangaTranslatorConfig, MangaTranslatorExternalServerKind,
    UpdateMangaTranslatorConfigRequest,
};
use crate::plugins::secret_store::{
    allocate_secret_ref, SecretScope, SecretStore, SecretStoreError,
};

const CONFIG_FILE_NAME: &str = "config.json";
const DEFAULT_API_BASE_URL: &str = "https://api.openai.com/v1";
const DEFAULT_API_MODEL: &str = "gpt-4o-mini";
const DEFAULT_EXTERNAL_SERVER_URL: &str = "http://127.0.0.1:5003";
const DEFAULT_HF_MIRROR: &str = "https://huggingface.co";

fn secret_scope() -> SecretScope {
    SecretScope {
        plugin_id: crate::plugins::MANGA_TRANSLATOR_PLUGIN_ID.to_string(),
        account_uuid: "default".to_string(),
        namespace: "manga-translator".to_string(),
        purpose: "llm-api-key".to_string(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredConfig {
    backend: MangaTranslatorBackend,
    source_language: String,
    target_language: String,
    api_base_url: String,
    api_model: String,
    api_key_secret_ref: Option<String>,
    external_server_url: String,
    external_server_kind: MangaTranslatorExternalServerKind,
    huggingface_mirror: String,
    use_gpu: bool,
    use_inpainting: bool,
    auto_lookahead: u8,
    folder_concurrency: u8,
    font_scale: f32,
    custom_prompt: String,
}

impl Default for StoredConfig {
    fn default() -> Self {
        Self {
            backend: MangaTranslatorBackend::VisionLlm,
            source_language: "ja".to_string(),
            target_language: "zh-CN".to_string(),
            api_base_url: DEFAULT_API_BASE_URL.to_string(),
            api_model: DEFAULT_API_MODEL.to_string(),
            api_key_secret_ref: None,
            external_server_url: DEFAULT_EXTERNAL_SERVER_URL.to_string(),
            external_server_kind: MangaTranslatorExternalServerKind::MangaTranslatorUi,
            huggingface_mirror: DEFAULT_HF_MIRROR.to_string(),
            use_gpu: true,
            use_inpainting: false,
            auto_lookahead: 2,
            folder_concurrency: 2,
            font_scale: 1.0,
            custom_prompt: String::new(),
        }
    }
}

impl StoredConfig {
    fn to_public(&self) -> MangaTranslatorConfig {
        MangaTranslatorConfig {
            backend: self.backend,
            source_language: self.source_language.clone(),
            target_language: self.target_language.clone(),
            api_base_url: self.api_base_url.clone(),
            api_model: self.api_model.clone(),
            has_api_key: self.api_key_secret_ref.is_some(),
            external_server_url: self.external_server_url.clone(),
            external_server_kind: self.external_server_kind,
            huggingface_mirror: self.huggingface_mirror.clone(),
            use_gpu: self.use_gpu,
            use_inpainting: self.use_inpainting,
            auto_lookahead: self.auto_lookahead,
            folder_concurrency: self.folder_concurrency,
            font_scale: self.font_scale,
            custom_prompt: self.custom_prompt.clone(),
        }
    }
}

pub struct ConfigStore {
    config_path: PathBuf,
    secret_store: Option<Arc<dyn SecretStore>>,
    state: Mutex<StoredConfig>,
}

impl ConfigStore {
    pub fn new(data_dir: PathBuf, secret_store: Option<Arc<dyn SecretStore>>) -> Self {
        let config_path = data_dir.join(CONFIG_FILE_NAME);
        let initial = fs::read(&config_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<StoredConfig>(&bytes).ok())
            .unwrap_or_default();
        Self {
            config_path,
            secret_store,
            state: Mutex::new(initial),
        }
    }

    pub fn get(&self) -> MangaTranslatorConfig {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .to_public()
    }

    pub fn resolve_api_key(&self) -> Option<String> {
        let secret_ref = self
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .api_key_secret_ref
            .clone()?;
        let store = self.secret_store.as_ref()?;
        let value = store.read(&secret_scope(), &secret_ref).ok()?;
        let text = String::from_utf8(value.bytes).ok()?;
        let trimmed = text.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    }

    pub fn update(
        &self,
        patch: UpdateMangaTranslatorConfigRequest,
    ) -> Result<MangaTranslatorConfig, String> {
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        let mut next = guard.clone();

        if let Some(backend) = patch.backend {
            next.backend = backend;
        }
        if let Some(source) = patch.source_language {
            let trimmed = source.trim();
            if trimmed.is_empty() || trimmed.len() > 32 {
                return Err("sourceLanguage must be between 1 and 32 characters".to_string());
            }
            next.source_language = trimmed.to_string();
        }
        if let Some(target) = patch.target_language {
            let trimmed = target.trim();
            if trimmed.is_empty() || trimmed.len() > 32 {
                return Err("targetLanguage must be between 1 and 32 characters".to_string());
            }
            next.target_language = trimmed.to_string();
        }
        if let Some(base_url) = patch.api_base_url {
            let trimmed = base_url.trim().trim_end_matches('/');
            if !trimmed.is_empty()
                && !trimmed.starts_with("http://")
                && !trimmed.starts_with("https://")
            {
                return Err("apiBaseUrl must start with http:// or https://".to_string());
            }
            next.api_base_url = if trimmed.is_empty() {
                DEFAULT_API_BASE_URL.to_string()
            } else {
                trimmed.to_string()
            };
        }
        if let Some(model) = patch.api_model {
            next.api_model = model.trim().to_string();
        }
        if let Some(url) = patch.external_server_url {
            let trimmed = url.trim().trim_end_matches('/');
            if !trimmed.is_empty()
                && !trimmed.starts_with("http://")
                && !trimmed.starts_with("https://")
            {
                return Err("externalServerUrl must start with http:// or https://".to_string());
            }
            next.external_server_url = if trimmed.is_empty() {
                DEFAULT_EXTERNAL_SERVER_URL.to_string()
            } else {
                trimmed.to_string()
            };
        }
        if let Some(kind) = patch.external_server_kind {
            next.external_server_kind = kind;
        }
        if let Some(mirror) = patch.huggingface_mirror {
            let trimmed = mirror.trim().trim_end_matches('/');
            let is_local_http = trimmed.starts_with("http://127.0.0.1")
                || trimmed.starts_with("http://localhost")
                || trimmed.starts_with("http://[::1]");
            if !trimmed.is_empty() && !trimmed.starts_with("https://") && !is_local_http {
                return Err(
                    "huggingfaceMirror must start with https:// (or http://localhost / http://127.0.0.1)"
                        .to_string(),
                );
            }
            next.huggingface_mirror = if trimmed.is_empty() {
                DEFAULT_HF_MIRROR.to_string()
            } else {
                trimmed.to_string()
            };
        }
        if let Some(use_gpu) = patch.use_gpu {
            next.use_gpu = use_gpu;
        }
        if let Some(use_inpainting) = patch.use_inpainting {
            next.use_inpainting = use_inpainting;
        }
        if let Some(lookahead) = patch.auto_lookahead {
            next.auto_lookahead = lookahead.min(6);
        }
        if let Some(concurrency) = patch.folder_concurrency {
            next.folder_concurrency = concurrency.clamp(1, 4);
        }
        if let Some(scale) = patch.font_scale {
            if !scale.is_finite() {
                return Err("fontScale must be a finite number".to_string());
            }
            next.font_scale = scale.clamp(0.6, 1.8);
        }
        if let Some(prompt) = patch.custom_prompt {
            next.custom_prompt = prompt.chars().take(2000).collect();
        }

        if let Some(api_key_change) = patch.api_key {
            let scope = secret_scope();
            let store = self
                .secret_store
                .as_ref()
                .ok_or_else(|| "System credential store is unavailable".to_string())?;
            let normalized = api_key_change
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty());
            match normalized {
                None => {
                    if let Some(old_ref) = next.api_key_secret_ref.take() {
                        match store.delete(&scope, &old_ref) {
                            Ok(()) | Err(SecretStoreError::NotFound) => {}
                            Err(error) => return Err(format!("Failed to clear API key: {error}")),
                        }
                    }
                }
                Some(new_key) => {
                    let new_ref = allocate_secret_ref(&scope)
                        .map_err(|error| format!("Failed to allocate API key ref: {error}"))?;
                    store
                        .create_with_ref(&scope, &new_ref, new_key.as_bytes())
                        .map_err(|error| format!("Failed to store API key: {error}"))?;
                    if let Some(old_ref) = next.api_key_secret_ref.replace(new_ref) {
                        let _ = store.delete(&scope, &old_ref);
                    }
                }
            }
        }

        if let Some(parent) = self.config_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("Failed to create config directory: {error}"))?;
        }
        let serialized = serde_json::to_vec_pretty(&next)
            .map_err(|error| format!("Failed to serialize config: {error}"))?;
        let temp_path = self.config_path.with_extension("json.tmp");
        fs::write(&temp_path, serialized)
            .map_err(|error| format!("Failed to write config file: {error}"))?;
        fs::rename(&temp_path, &self.config_path)
            .map_err(|error| format!("Failed to commit config file: {error}"))?;

        *guard = next;
        Ok(guard.to_public())
    }
}
