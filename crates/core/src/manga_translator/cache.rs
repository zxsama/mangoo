use std::fs;
use std::path::PathBuf;

use sha2::{Digest, Sha256};

use super::types::{
    MangaPageTranslation, MangaTranslatorBackend, MangaTranslatorCacheClearResponse,
    MangaTranslatorConfig,
};

pub struct TranslationCache {
    cache_dir: PathBuf,
}

impl TranslationCache {
    pub fn new(data_dir: PathBuf) -> Self {
        Self {
            cache_dir: data_dir.join("cache"),
        }
    }

    pub fn compute_key(
        file_id: i64,
        content_version: &str,
        config: &MangaTranslatorConfig,
    ) -> String {
        let mut hasher = Sha256::new();
        hasher.update(b"mangoo-manga-translator-v1\0");
        hasher.update(file_id.to_le_bytes());
        hasher.update(b"\0");
        hasher.update(content_version.as_bytes());
        hasher.update(b"\0");
        hasher.update(config.backend.as_str().as_bytes());
        hasher.update(b"\0");
        hasher.update(config.source_language.as_bytes());
        hasher.update(b"\0");
        hasher.update(config.target_language.as_bytes());
        hasher.update(b"\0");
        match config.backend {
            MangaTranslatorBackend::VisionLlm | MangaTranslatorBackend::LocalOnnx => {
                hasher.update(config.api_model.as_bytes());
                hasher.update(b"\0");
                hasher.update(config.custom_prompt.as_bytes());
            }
            MangaTranslatorBackend::ExternalServer => {
                hasher.update(config.external_server_kind.as_str().as_bytes());
            }
        }
        hasher.update(b"\0");
        hasher.update([u8::from(config.use_inpainting)]);
        let digest = hasher.finalize();
        digest.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    fn entry_path(&self, cache_key: &str) -> PathBuf {
        self.cache_dir.join(format!("{cache_key}.json"))
    }

    pub fn get(&self, cache_key: &str) -> Option<MangaPageTranslation> {
        let bytes = fs::read(self.entry_path(cache_key)).ok()?;
        let mut translation: MangaPageTranslation = serde_json::from_slice(&bytes).ok()?;
        translation.cached = true;
        Some(translation)
    }

    pub fn put(&self, translation: &MangaPageTranslation) -> Result<(), String> {
        fs::create_dir_all(&self.cache_dir)
            .map_err(|error| format!("Failed to create translation cache directory: {error}"))?;
        let target = self.entry_path(&translation.translation_key);
        let temp = self.cache_dir.join(format!(
            "{}.{}.tmp",
            translation.translation_key,
            uuid::Uuid::new_v4()
        ));
        let bytes = serde_json::to_vec(translation)
            .map_err(|error| format!("Failed to encode translation cache entry: {error}"))?;
        fs::write(&temp, bytes)
            .map_err(|error| format!("Failed to write translation cache entry: {error}"))?;
        if let Err(error) = fs::rename(&temp, &target) {
            let _ = fs::remove_file(&temp);
            return Err(format!("Failed to commit translation cache entry: {error}"));
        }
        Ok(())
    }

    pub fn clear(&self) -> Result<MangaTranslatorCacheClearResponse, String> {
        let entries = match fs::read_dir(&self.cache_dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(MangaTranslatorCacheClearResponse {
                    deleted_entries: 0,
                    freed_bytes: 0,
                });
            }
            Err(error) => {
                return Err(format!(
                    "Failed to read translation cache directory: {error}"
                ))
            }
        };
        let mut deleted_entries = 0u64;
        let mut freed_bytes = 0u64;
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let size = entry.metadata().map(|meta| meta.len()).unwrap_or(0);
            if fs::remove_file(&path).is_ok() {
                deleted_entries += 1;
                freed_bytes = freed_bytes.saturating_add(size);
            }
        }
        Ok(MangaTranslatorCacheClearResponse {
            deleted_entries,
            freed_bytes,
        })
    }
}
