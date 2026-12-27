use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use tokio::sync::{broadcast, Notify, Semaphore};
use tokio_util::sync::CancellationToken;

use super::backends::{execute_translation, TranslationExecutionInput};
use super::cache::TranslationCache;
use super::config::ConfigStore;
use super::models::{ModelError, ModelManager};
use super::onnx::OnnxRuntimePool;
use super::types::{
    MangaFolderJobState, MangaFolderJobStatus, MangaPageTranslation, MangaPageTranslationLookup,
    MangaTranslatePriority, MangaTranslatorCacheClearResponse, MangaTranslatorConfig,
    MangaTranslatorModelListResponse, MangaTranslatorModelStatus,
    UpdateMangaTranslatorConfigRequest,
};
use crate::plugins::secret_store::SecretStore;

#[derive(Debug, Clone)]
pub struct TranslatableFileTarget {
    pub file_id: i64,
    pub name: String,
    pub content_version: String,
    pub source_path: PathBuf,
}

struct ActiveFolderJob {
    status: MangaFolderJobStatus,
    cancel: Option<CancellationToken>,
}

impl Default for ActiveFolderJob {
    fn default() -> Self {
        Self {
            status: MangaFolderJobStatus {
                job_id: None,
                state: MangaFolderJobState::Idle,
                total: 0,
                completed: 0,
                skipped: 0,
                failed: 0,
                current_file_id: None,
                current_file_name: None,
                last_error: None,
                started_at_ms: None,
                updated_at_ms: now_ms(),
            },
            cancel: None,
        }
    }
}

pub struct MangaTranslatorService {
    config: ConfigStore,
    models: Arc<ModelManager>,
    cache: Arc<TranslationCache>,
    onnx: Arc<OnnxRuntimePool>,
    http: reqwest::Client,
    in_flight: Mutex<HashMap<String, broadcast::Sender<Result<MangaPageTranslation, String>>>>,
    active_interactive: Arc<AtomicUsize>,
    interactive_idle: Arc<Notify>,
    folder_job: Arc<Mutex<ActiveFolderJob>>,
}

impl MangaTranslatorService {
    pub fn new(data_dir: PathBuf, secret_store: Option<Arc<dyn SecretStore>>) -> Self {
        let http = reqwest::Client::builder()
            .user_agent("Mangoo-MangaTranslator/1.0")
            .connect_timeout(std::time::Duration::from_secs(20))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            config: ConfigStore::new(data_dir.clone(), secret_store),
            models: Arc::new(ModelManager::new(data_dir.clone())),
            cache: Arc::new(TranslationCache::new(data_dir)),
            onnx: Arc::new(OnnxRuntimePool::default()),
            http,
            in_flight: Mutex::new(HashMap::new()),
            active_interactive: Arc::new(AtomicUsize::new(0)),
            interactive_idle: Arc::new(Notify::new()),
            folder_job: Arc::new(Mutex::new(ActiveFolderJob::default())),
        }
    }

    pub fn get_config(&self) -> MangaTranslatorConfig {
        self.config.get()
    }

    pub fn update_config(
        &self,
        patch: UpdateMangaTranslatorConfigRequest,
    ) -> Result<MangaTranslatorConfig, String> {
        self.config.update(patch)
    }

    pub fn list_models(&self) -> MangaTranslatorModelListResponse {
        self.models.list()
    }

    pub fn start_model_download(
        &self,
        model_id: &str,
    ) -> Result<MangaTranslatorModelStatus, ModelError> {
        let mirror = self.config.get().huggingface_mirror;
        self.models.start_download(model_id, mirror)
    }

    pub fn delete_model(&self, model_id: &str) -> Result<MangaTranslatorModelStatus, ModelError> {
        self.onnx.invalidate();
        self.models.delete_or_cancel(model_id)
    }

    pub fn clear_cache(&self) -> Result<MangaTranslatorCacheClearResponse, String> {
        self.cache.clear()
    }

    pub fn lookup_page_translation(
        &self,
        file_id: i64,
        content_version: &str,
    ) -> MangaPageTranslationLookup {
        let config = self.config.get();
        let cache_key = TranslationCache::compute_key(file_id, content_version, &config);
        match self.cache.get(&cache_key) {
            Some(translation) => MangaPageTranslationLookup {
                cached: true,
                translation: Some(translation),
            },
            None => MangaPageTranslationLookup {
                cached: false,
                translation: None,
            },
        }
    }

    pub async fn translate_page(
        &self,
        target: TranslatableFileTarget,
        force: bool,
        priority: MangaTranslatePriority,
    ) -> Result<MangaPageTranslation, String> {
        let config = self.config.get();
        let cache_key =
            TranslationCache::compute_key(target.file_id, &target.content_version, &config);
        if !force {
            if let Some(hit) = self.cache.get(&cache_key) {
                return Ok(hit);
            }
        }

        let existing_rx = {
            let mut guard = self.in_flight.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(sender) = guard.get(&cache_key) {
                Some(sender.subscribe())
            } else {
                let (tx, _) = broadcast::channel(4);
                guard.insert(cache_key.clone(), tx);
                None
            }
        };

        if let Some(mut rx) = existing_rx {
            return rx
                .recv()
                .await
                .map_err(|_| "翻译任务意外中断".to_string())?;
        }

        let _interactive_guard = if priority == MangaTranslatePriority::Interactive {
            Some(InteractiveGuard::enter(
                Arc::clone(&self.active_interactive),
                Arc::clone(&self.interactive_idle),
            ))
        } else {
            None
        };

        let api_key = self.config.resolve_api_key();
        let outcome = execute_translation(TranslationExecutionInput {
            file_id: target.file_id,
            translation_key: cache_key.clone(),
            source_path: &target.source_path,
            config: &config,
            api_key: api_key.as_deref(),
            models: &self.models,
            onnx: &self.onnx,
            http: &self.http,
        })
        .await;

        if let Ok(ref translation) = outcome {
            if let Err(error) = self.cache.put(translation) {
                tracing::warn!(%error, file_id = target.file_id, "failed to persist manga translation cache");
            }
        }

        let sender = {
            let mut guard = self.in_flight.lock().unwrap_or_else(|p| p.into_inner());
            guard.remove(&cache_key)
        };
        if let Some(tx) = sender {
            let _ = tx.send(outcome.clone());
        }
        outcome
    }

    pub fn get_folder_job(&self) -> MangaFolderJobStatus {
        self.folder_job
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .status
            .clone()
    }

    pub fn cancel_folder_job(&self) -> MangaFolderJobStatus {
        let mut guard = self.folder_job.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(cancel) = guard.cancel.take() {
            cancel.cancel();
        }
        if guard.status.state == MangaFolderJobState::Running {
            guard.status.state = MangaFolderJobState::Cancelled;
            guard.status.current_file_id = None;
            guard.status.current_file_name = None;
            guard.status.updated_at_ms = now_ms();
        }
        guard.status.clone()
    }

    pub fn start_folder_job(
        self: &Arc<Self>,
        targets: Vec<TranslatableFileTarget>,
        force: bool,
    ) -> MangaFolderJobStatus {
        let cancel = CancellationToken::new();
        let job_id = uuid::Uuid::new_v4().to_string();
        let total = targets.len() as u64;
        let started_at_ms = now_ms();

        let initial_status = MangaFolderJobStatus {
            job_id: Some(job_id.clone()),
            state: if total == 0 {
                MangaFolderJobState::Completed
            } else {
                MangaFolderJobState::Running
            },
            total,
            completed: 0,
            skipped: 0,
            failed: 0,
            current_file_id: None,
            current_file_name: None,
            last_error: None,
            started_at_ms: Some(started_at_ms),
            updated_at_ms: started_at_ms,
        };

        {
            let mut guard = self.folder_job.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(previous) = guard.cancel.take() {
                previous.cancel();
            }
            guard.status = initial_status.clone();
            guard.cancel = if total > 0 {
                Some(cancel.clone())
            } else {
                None
            };
        }

        if total == 0 {
            return initial_status;
        }

        let service = Arc::clone(self);
        let concurrency = usize::from(self.config.get().folder_concurrency.clamp(1, 4));
        tokio::spawn(async move {
            let semaphore = Arc::new(Semaphore::new(concurrency));
            let mut handles = Vec::with_capacity(targets.len());

            for target in targets {
                if cancel.is_cancelled() {
                    break;
                }
                let permit = tokio::select! {
                    _ = cancel.cancelled() => break,
                    acquired = semaphore.clone().acquire_owned() => match acquired {
                        Ok(permit) => permit,
                        Err(_) => break,
                    },
                };
                let worker_service = Arc::clone(&service);
                let worker_cancel = cancel.clone();
                let worker_job_id = job_id.clone();

                handles.push(tokio::spawn(async move {
                    let _permit = permit;
                    worker_service.wait_while_interactive(&worker_cancel).await;
                    if worker_cancel.is_cancelled() {
                        return;
                    }

                    // Fast cache-skip check before marking active work.
                    if !force {
                        let lookup = worker_service
                            .lookup_page_translation(target.file_id, &target.content_version);
                        if lookup.cached {
                            worker_service.update_folder_job(&worker_job_id, |status| {
                                status.completed += 1;
                                status.skipped += 1;
                            });
                            return;
                        }
                    }

                    worker_service.update_folder_job(&worker_job_id, |status| {
                        status.current_file_id = Some(target.file_id);
                        status.current_file_name = Some(target.name.clone());
                    });

                    let result = tokio::select! {
                        _ = worker_cancel.cancelled() => return,
                        translated = worker_service.translate_page(
                            target,
                            force,
                            MangaTranslatePriority::Prefetch,
                        ) => translated,
                    };

                    worker_service.update_folder_job(&worker_job_id, |status| {
                        status.completed += 1;
                        if let Err(error) = result {
                            status.failed += 1;
                            status.last_error = Some(error);
                        }
                    });
                }));
            }

            for handle in handles {
                let _ = handle.await;
            }

            let mut guard = service.folder_job.lock().unwrap_or_else(|p| p.into_inner());
            if guard.status.job_id.as_deref() == Some(job_id.as_str()) {
                guard.cancel = None;
                guard.status.current_file_id = None;
                guard.status.current_file_name = None;
                if guard.status.state == MangaFolderJobState::Running {
                    guard.status.state = if cancel.is_cancelled() {
                        MangaFolderJobState::Cancelled
                    } else if guard.status.failed == guard.status.total && guard.status.total > 0 {
                        MangaFolderJobState::Failed
                    } else {
                        MangaFolderJobState::Completed
                    };
                }
                guard.status.updated_at_ms = now_ms();
            }
        });

        initial_status
    }

    async fn wait_while_interactive(&self, cancel: &CancellationToken) {
        while self.active_interactive.load(Ordering::Acquire) > 0 {
            let notified = self.interactive_idle.notified();
            if self.active_interactive.load(Ordering::Acquire) == 0 {
                break;
            }
            tokio::select! {
                _ = cancel.cancelled() => break,
                _ = notified => {}
            }
        }
    }

    fn update_folder_job(&self, job_id: &str, update: impl FnOnce(&mut MangaFolderJobStatus)) {
        let mut guard = self.folder_job.lock().unwrap_or_else(|p| p.into_inner());
        if guard.status.job_id.as_deref() != Some(job_id) {
            return;
        }
        update(&mut guard.status);
        guard.status.updated_at_ms = now_ms();
    }
}

struct InteractiveGuard {
    active: Arc<AtomicUsize>,
    idle: Arc<Notify>,
}

impl InteractiveGuard {
    fn enter(active: Arc<AtomicUsize>, idle: Arc<Notify>) -> Self {
        active.fetch_add(1, Ordering::AcqRel);
        Self { active, idle }
    }
}

impl Drop for InteractiveGuard {
    fn drop(&mut self) {
        if self.active.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.idle.notify_waiters();
        }
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}
