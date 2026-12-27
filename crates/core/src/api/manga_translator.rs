//! Host services for the `manga-translator.v1` Host-engine capability.
//!
//! All translation work is strictly browsing-only and non-destructive:
//! - every route requires an enabled, granted Host-engine plugin declaring
//!   `manga-translator.v1` (`403 manga_translator_disabled` otherwise);
//! - user media files are only read, never modified;
//! - downloaded local ONNX models and per-page translation caches stay under
//!   Mangoo's plugin data directory;
//! - large local model packages are never downloaded automatically.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{delete, get, post};
use axum::{Json, Router};

use super::routes::{run_read_database, CoreError};
use super::AppState;
use crate::db::MediaPageQuery;
use crate::manga_translator::models::ModelError;
use crate::manga_translator::types::{
    MangaFolderJobStatus, MangaPageTranslation, MangaPageTranslationLookup,
    MangaTranslatorCacheClearResponse, MangaTranslatorConfig, MangaTranslatorModelListResponse,
    MangaTranslatorModelStatus, StartMangaFolderJobRequest, TranslateMangaPageRequest,
    UpdateMangaTranslatorConfigRequest,
};
use crate::manga_translator::TranslatableFileTarget;

type TranslatorResult<T> = Result<T, CoreError>;

const MAX_FOLDER_PRETRANSLATE_ITEMS: usize = 500;

pub(super) fn router(state: AppState) -> Router {
    Router::new()
        .route(
            "/api/manga-translator/config",
            get(get_config).put(update_config),
        )
        .route("/api/manga-translator/models", get(list_models))
        .route(
            "/api/manga-translator/models/:model_id/download",
            post(download_model),
        )
        .route(
            "/api/manga-translator/models/:model_id",
            delete(delete_model),
        )
        .route(
            "/api/manga-translator/pages/:file_id",
            get(get_page_translation),
        )
        .route(
            "/api/manga-translator/pages/:file_id/translate",
            post(translate_page),
        )
        .route("/api/manga-translator/folder-jobs", post(start_folder_job))
        .route(
            "/api/manga-translator/folder-jobs/current",
            get(get_folder_job).delete(cancel_folder_job),
        )
        .route("/api/manga-translator/cache", delete(clear_cache))
        .with_state(state)
}

fn require_capability(state: &AppState) -> TranslatorResult<()> {
    let enabled = state
        .library_manager
        .as_ref()
        .map(|manager| {
            manager
                .host_registry()
                .host_capability_enabled(crate::plugins::MANGA_TRANSLATOR_V1_CAPABILITY)
        })
        .transpose()?
        .unwrap_or(false);
    if enabled {
        Ok(())
    } else {
        Err(CoreError::coded(
            StatusCode::FORBIDDEN,
            "manga_translator_disabled",
            "漫画翻译插件未启用".into(),
        ))
    }
}

async fn get_config(
    State(state): State<AppState>,
) -> TranslatorResult<Json<MangaTranslatorConfig>> {
    require_capability(&state)?;
    Ok(Json(state.manga_translator.get_config()))
}

async fn update_config(
    State(state): State<AppState>,
    Json(payload): Json<UpdateMangaTranslatorConfigRequest>,
) -> TranslatorResult<Json<MangaTranslatorConfig>> {
    require_capability(&state)?;
    let updated = state
        .manga_translator
        .update_config(payload)
        .map_err(|message| CoreError::coded(StatusCode::BAD_REQUEST, "invalid_config", message))?;
    Ok(Json(updated))
}

async fn list_models(
    State(state): State<AppState>,
) -> TranslatorResult<Json<MangaTranslatorModelListResponse>> {
    require_capability(&state)?;
    Ok(Json(state.manga_translator.list_models()))
}

async fn download_model(
    State(state): State<AppState>,
    Path(model_id): Path<String>,
) -> TranslatorResult<(StatusCode, Json<MangaTranslatorModelStatus>)> {
    require_capability(&state)?;
    let status = state
        .manga_translator
        .start_model_download(&model_id)
        .map_err(|error| match error {
            ModelError::UnknownModel => {
                CoreError::not_found(format!("未知的漫画翻译模型: {model_id}"))
            }
        })?;
    Ok((StatusCode::ACCEPTED, Json(status)))
}

async fn delete_model(
    State(state): State<AppState>,
    Path(model_id): Path<String>,
) -> TranslatorResult<Json<MangaTranslatorModelStatus>> {
    require_capability(&state)?;
    let status = state
        .manga_translator
        .delete_model(&model_id)
        .map_err(|error| match error {
            ModelError::UnknownModel => {
                CoreError::not_found(format!("未知的漫画翻译模型: {model_id}"))
            }
        })?;
    Ok(Json(status))
}

async fn get_page_translation(
    State(state): State<AppState>,
    Path(file_id): Path<i64>,
) -> TranslatorResult<Json<MangaPageTranslationLookup>> {
    require_capability(&state)?;
    let media = run_read_database(state.clone(), move |database| {
        database
            .get_media(file_id)
            .map_err(CoreError::from)?
            .ok_or_else(|| CoreError::not_found(format!("media file {file_id} not found")))
    })
    .await?;
    Ok(Json(
        state
            .manga_translator
            .lookup_page_translation(media.id, &media.content_version),
    ))
}

async fn translate_page(
    State(state): State<AppState>,
    Path(file_id): Path<i64>,
    payload: Option<Json<TranslateMangaPageRequest>>,
) -> TranslatorResult<Json<MangaPageTranslation>> {
    require_capability(&state)?;
    let request = payload.map(|Json(body)| body).unwrap_or_default();
    let target = resolve_translatable_file(&state, file_id).await?;
    let translation = state
        .manga_translator
        .translate_page(target, request.force, request.priority)
        .await
        .map_err(|message| {
            CoreError::coded(StatusCode::BAD_REQUEST, "manga_translation_failed", message)
        })?;
    Ok(Json(translation))
}

async fn start_folder_job(
    State(state): State<AppState>,
    Json(payload): Json<StartMangaFolderJobRequest>,
) -> TranslatorResult<(StatusCode, Json<MangaFolderJobStatus>)> {
    require_capability(&state)?;
    let targets = resolve_folder_targets(&state, payload.clone()).await?;
    let status = state
        .manga_translator
        .start_folder_job(targets, payload.force);
    Ok((StatusCode::ACCEPTED, Json(status)))
}

async fn get_folder_job(
    State(state): State<AppState>,
) -> TranslatorResult<Json<MangaFolderJobStatus>> {
    require_capability(&state)?;
    Ok(Json(state.manga_translator.get_folder_job()))
}

async fn cancel_folder_job(
    State(state): State<AppState>,
) -> TranslatorResult<Json<MangaFolderJobStatus>> {
    require_capability(&state)?;
    Ok(Json(state.manga_translator.cancel_folder_job()))
}

async fn clear_cache(
    State(state): State<AppState>,
) -> TranslatorResult<Json<MangaTranslatorCacheClearResponse>> {
    require_capability(&state)?;
    let cleared = state.manga_translator.clear_cache().map_err(|message| {
        CoreError::coded(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cache_clear_failed",
            message,
        )
    })?;
    Ok(Json(cleared))
}

async fn resolve_translatable_file(
    state: &AppState,
    file_id: i64,
) -> TranslatorResult<TranslatableFileTarget> {
    run_read_database(state.clone(), move |database| {
        let media = database
            .get_media(file_id)
            .map_err(CoreError::from)?
            .ok_or_else(|| CoreError::not_found(format!("media file {file_id} not found")))?;
        if media.kind.as_deref() != Some("image") {
            return Err(CoreError::coded(
                StatusCode::BAD_REQUEST,
                "unsupported_media_kind",
                "漫画翻译仅支持图片文件".into(),
            ));
        }
        let source_path = database
            .resolve_file_source_path(file_id)
            .map_err(CoreError::from)?
            .ok_or_else(|| {
                CoreError::not_found(format!("media source path for {file_id} unavailable"))
            })?;
        Ok(TranslatableFileTarget {
            file_id: media.id,
            name: media.name,
            content_version: media.content_version,
            source_path,
        })
    })
    .await
}

async fn resolve_folder_targets(
    state: &AppState,
    request: StartMangaFolderJobRequest,
) -> TranslatorResult<Vec<TranslatableFileTarget>> {
    run_read_database(state.clone(), move |database| {
        let mut targets = Vec::new();
        if let Some(file_ids) = request.file_ids.filter(|ids| !ids.is_empty()) {
            for file_id in file_ids.into_iter().take(MAX_FOLDER_PRETRANSLATE_ITEMS) {
                let Some(media) = database.get_media(file_id).map_err(CoreError::from)? else {
                    continue;
                };
                if media.kind.as_deref() != Some("image") {
                    continue;
                }
                if let Some(source_path) = database
                    .resolve_file_source_path(file_id)
                    .map_err(CoreError::from)?
                {
                    targets.push(TranslatableFileTarget {
                        file_id: media.id,
                        name: media.name,
                        content_version: media.content_version,
                        source_path,
                    });
                }
            }
            return Ok(targets);
        }

        if request.folder_id.is_none() && request.root_id.is_none() {
            return Err(CoreError::coded(
                StatusCode::BAD_REQUEST,
                "missing_folder_scope",
                "需要提供 folderId、rootId 或 fileIds 才能预翻译当前文件夹".into(),
            ));
        }

        let page = database
            .list_media_page(MediaPageQuery {
                root_id: request.root_id,
                folder_id: request.folder_id,
                include_descendants: request.include_descendants,
                limit: MAX_FOLDER_PRETRANSLATE_ITEMS as i64,
                offset: Some(0),
                cursor: None,
                sort: "name_asc".to_string(),
                kind: Some("image".to_string()),
            })
            .map_err(CoreError::from)?;

        for media in page.items {
            if let Some(source_path) = database
                .resolve_file_source_path(media.id)
                .map_err(CoreError::from)?
            {
                targets.push(TranslatableFileTarget {
                    file_id: media.id,
                    name: media.name,
                    content_version: media.content_version,
                    source_path,
                });
            }
        }
        Ok(targets)
    })
    .await
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt;

    use super::*;
    use crate::db::Database;
    use crate::manga_translator::backends::{
        extract_json_payload, normalize_bbox, parse_batch_translations_json, parse_vlm_blocks_json,
    };
    use crate::manga_translator::cache::TranslationCache;
    use crate::manga_translator::onnx::sample_block_colors;
    use crate::manga_translator::types::{MangaTextBlock, MangaTranslatorBackend};
    use crate::manga_translator::MangaTranslatorService;
    use crate::plugins::secret_store::MemorySecretStore;

    #[tokio::test]
    async fn capability_gate_rejects_disabled_plugin() {
        let database = Database::open_in_memory().unwrap();
        database.apply_migrations().unwrap();
        let app = crate::api::router(database);
        let response = app
            .oneshot(
                Request::builder()
                    .uri("/api/manga-translator/config")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    #[test]
    fn config_stores_api_key_in_secret_store_not_plaintext_json() {
        let temp = tempfile::tempdir().unwrap();
        let secret_store: Arc<dyn crate::plugins::secret_store::SecretStore> =
            Arc::new(MemorySecretStore::default());
        let service = MangaTranslatorService::new(temp.path().to_path_buf(), Some(secret_store));

        assert!(!service.get_config().has_api_key);
        let updated = service
            .update_config(UpdateMangaTranslatorConfigRequest {
                backend: Some(MangaTranslatorBackend::LocalOnnx),
                api_model: Some("qwen2.5-7b".to_string()),
                api_key: Some(Some("sk-secret-value-123".to_string())),
                ..Default::default()
            })
            .unwrap();
        assert!(updated.has_api_key);
        assert_eq!(updated.backend, MangaTranslatorBackend::LocalOnnx);

        let disk_json = std::fs::read_to_string(temp.path().join("config.json")).unwrap();
        assert!(
            !disk_json.contains("sk-secret-value-123"),
            "plaintext API key must never be written to config.json"
        );

        let cleared = service
            .update_config(UpdateMangaTranslatorConfigRequest {
                api_key: Some(None),
                ..Default::default()
            })
            .unwrap();
        assert!(!cleared.has_api_key);
    }

    #[test]
    fn cache_roundtrip_and_clear_are_non_destructive() {
        let temp = tempfile::tempdir().unwrap();
        let service = MangaTranslatorService::new(temp.path().to_path_buf(), None);
        let config = service.get_config();
        let key = TranslationCache::compute_key(42, "v1", &config);

        assert!(!service.lookup_page_translation(42, "v1").cached);

        let cache = TranslationCache::new(temp.path().to_path_buf());
        let translation = MangaPageTranslation {
            file_id: 42,
            translation_key: key.clone(),
            backend: config.backend,
            source_language: config.source_language.clone(),
            target_language: config.target_language.clone(),
            image_width: 800,
            image_height: 1200,
            inpainted_data_url: None,
            blocks: vec![MangaTextBlock {
                x: 0.1,
                y: 0.2,
                w: 0.3,
                h: 0.2,
                source_text: "こんにちは".to_string(),
                translated_text: "你好".to_string(),
                vertical: true,
                background_color: "#ffffff".to_string(),
                text_color: "#141414".to_string(),
                font_size_ratio: 0.0,
            }],
            elapsed_ms: 420,
            cached: false,
            created_at_ms: 1_700_000_000_000,
        };
        cache.put(&translation).unwrap();

        let hit = service.lookup_page_translation(42, "v1");
        assert!(hit.cached);
        assert_eq!(hit.translation.unwrap().blocks[0].translated_text, "你好");

        let cleared = service.clear_cache().unwrap();
        assert_eq!(cleared.deleted_entries, 1);
        assert!(!service.lookup_page_translation(42, "v1").cached);
    }

    #[test]
    fn json_parsers_and_bbox_normalization_handle_fences_and_1000_scale() {
        let raw = "```json\n{\"blocks\":[{\"x\":100,\"y\":200,\"w\":300,\"h\":400,\"sourceText\":\"テスト\",\"translatedText\":\"测试\",\"vertical\":true}]}\n```";
        assert!(extract_json_payload(raw).starts_with('{'));
        let blocks = parse_vlm_blocks_json(raw).unwrap();
        assert_eq!(blocks.len(), 1);
        let norm = normalize_bbox(blocks[0].x, blocks[0].y, blocks[0].w, blocks[0].h);
        assert!((norm[0] - 0.1).abs() < 1e-4);
        assert!((norm[3] - 0.4).abs() < 1e-4);

        let batch =
            parse_batch_translations_json("{\"translations\":[\"你好\",\"世界\"]}", 2).unwrap();
        assert_eq!(batch, vec!["你好", "世界"]);
    }

    #[test]
    fn bubble_color_sampler_selects_high_contrast_ink() {
        let white_img = image::RgbImage::from_pixel(64, 64, image::Rgb([250, 250, 250]));
        let (bg, fg) = sample_block_colors(&white_img, [0.1, 0.1, 0.5, 0.5]);
        assert_eq!(bg, "#fafafa");
        assert_eq!(fg, "#141414");

        let dark_img = image::RgbImage::from_pixel(64, 64, image::Rgb([20, 20, 20]));
        let (bg_dark, fg_dark) = sample_block_colors(&dark_img, [0.1, 0.1, 0.5, 0.5]);
        assert_eq!(bg_dark, "#141414");
        assert_eq!(fg_dark, "#f7f7f7");
    }

    #[test]
    fn model_catalog_starts_not_downloaded_without_auto_fetching() {
        let temp = tempfile::tempdir().unwrap();
        let service = MangaTranslatorService::new(temp.path().to_path_buf(), None);
        let catalog = service.list_models();
        assert_eq!(catalog.items.len(), 4);
        assert!(catalog.items.iter().all(|item| item.state
            == crate::manga_translator::types::MangaTranslatorModelState::NotDownloaded));
    }
}
