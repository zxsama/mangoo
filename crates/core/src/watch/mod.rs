use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self as std_mpsc, RecvTimeoutError};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::thread;
use std::time::{Duration, Instant};

use notify::event::{ModifyKind, RenameMode};
use notify::{recommended_watcher, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};

use crate::db::{Database, DbWriter, FileUpsert, NotificationOrigin, SyncRootBindingToken};
use crate::decode::formats::{lowercase_extension as extension, media_kind_for_entry};
use crate::tasks::TaskSender;

const EVENT_COALESCE_WINDOW: Duration = Duration::from_millis(100);
const ROOT_REFRESH_INTERVAL: Duration = Duration::from_secs(1);
const WATCH_QUEUE_CAPACITY: usize = 4096;

pub struct WatcherHandle {
    cancelled: Arc<AtomicBool>,
    command_sender: Option<std_mpsc::Sender<WatcherCommand>>,
    join_handle: Option<thread::JoinHandle<()>>,
}

enum WatcherCommand {
    Refresh(std_mpsc::Sender<Result<(), String>>),
    QuiescePath(PathBuf, std_mpsc::Sender<Result<(), String>>),
    Shutdown,
}

pub fn start_watcher(
    database: Database,
    task_queue: TaskSender,
    writer: DbWriter,
) -> WatcherHandle {
    let (command_sender, command_receiver) = std_mpsc::channel();
    let (ready_sender, ready_receiver) = std_mpsc::channel();
    let cancelled = Arc::new(AtomicBool::new(false));
    let worker_cancelled = cancelled.clone();
    let join_handle = thread::spawn(move || {
        if let Err(error) = run_watcher(
            database,
            task_queue,
            writer,
            command_receiver,
            ready_sender,
            worker_cancelled,
        ) {
            tracing::warn!(%error, "watcher stopped unexpectedly");
        }
    });
    let _ = ready_receiver.recv_timeout(Duration::from_secs(2));
    WatcherHandle {
        cancelled,
        command_sender: Some(command_sender),
        join_handle: Some(join_handle),
    }
}

impl WatcherHandle {
    pub fn request_refresh(&self) {
        if let Some(sender) = &self.command_sender {
            let _ = sender.send(WatcherCommand::Refresh(std_mpsc::channel().0));
        }
    }

    pub fn refresh(&self) -> anyhow::Result<()> {
        let (completed, receiver) = std_mpsc::channel();
        self.command_sender
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("watcher is stopped"))?
            .send(WatcherCommand::Refresh(completed))
            .map_err(|_| anyhow::anyhow!("watcher is stopped"))?;
        receiver
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| anyhow::anyhow!("watcher refresh timed out"))?
            .map_err(anyhow::Error::msg)
    }

    pub fn quiesce_path(&self, path: &Path) -> anyhow::Result<()> {
        let (completed, receiver) = std_mpsc::channel();
        self.command_sender
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("watcher is stopped"))?
            .send(WatcherCommand::QuiescePath(path.to_path_buf(), completed))
            .map_err(|_| anyhow::anyhow!("watcher is stopped"))?;
        receiver
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| anyhow::anyhow!("watcher quiesce timed out"))?
            .map_err(anyhow::Error::msg)
    }

    #[allow(dead_code)]
    pub fn thread_id(&self) -> thread::ThreadId {
        self.join_handle
            .as_ref()
            .expect("watcher join handle")
            .thread()
            .id()
    }

    pub fn shutdown(&mut self) -> anyhow::Result<()> {
        self.cancelled.store(true, Ordering::Release);
        if let Some(sender) = self.command_sender.take() {
            let _ = sender.send(WatcherCommand::Shutdown);
        }
        if let Some(join_handle) = self.join_handle.take() {
            join_handle
                .join()
                .map_err(|_| anyhow::anyhow!("watcher thread panicked"))?;
        }
        Ok(())
    }
}

impl Drop for WatcherHandle {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}

struct WatcherState {
    cancelled: Arc<AtomicBool>,
    database: Database,
    task_queue: TaskSender,
    // File upserts route through this single-writer actor so the watcher
    // never contends the WAL write lock with the scan/thumbnail writers.
    writer: DbWriter,
    watcher: RecommendedWatcher,
    watched_roots: HashMap<i64, WatchedRoot>,
    pending_events: Vec<notify::Result<Event>>,
}

impl Drop for WatcherState {
    fn drop(&mut self) {
        for &root_id in self.watched_roots.keys() {
            self.database.browse.set_watching(root_id, false);
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct WatchedRoot {
    path: PathBuf,
    token: Option<SyncRootBindingToken>,
}

#[derive(Clone, Debug)]
struct ResolvedWatchedRoot {
    id: i64,
    path: PathBuf,
    token: Option<SyncRootBindingToken>,
}

fn run_watcher(
    database: Database,
    task_queue: TaskSender,
    writer: DbWriter,
    command_receiver: std_mpsc::Receiver<WatcherCommand>,
    ready_sender: std_mpsc::Sender<()>,
    cancelled: Arc<AtomicBool>,
) -> anyhow::Result<()> {
    let (event_tx, event_rx) = std_mpsc::sync_channel(WATCH_QUEUE_CAPACITY);
    let overflow = Arc::new(AtomicBool::new(false));
    let overflow_signal = overflow.clone();
    let watcher = recommended_watcher(move |result| {
        if let Err(std_mpsc::TrySendError::Full(_)) = event_tx.try_send(result) {
            overflow_signal.store(true, Ordering::Release);
        }
    })?;
    let mut state = WatcherState {
        cancelled,
        database,
        task_queue,
        writer,
        watcher,
        watched_roots: HashMap::new(),
        pending_events: Vec::new(),
    };

    sync_enabled_roots(&mut state)?;
    let _ = ready_sender.send(());
    let mut last_refresh = Instant::now();

    loop {
        match command_receiver.try_recv() {
            Ok(WatcherCommand::Shutdown) => break,
            Ok(WatcherCommand::Refresh(completed)) => {
                let result = sync_enabled_roots(&mut state).map_err(|error| error.to_string());
                last_refresh = Instant::now();
                let _ = completed.send(result);
            }
            Ok(WatcherCommand::QuiescePath(path, completed)) => {
                let root_ids = state
                    .watched_roots
                    .iter()
                    .filter_map(|(root_id, root)| (root.path == path).then_some(*root_id))
                    .collect::<Vec<_>>();
                let result = (|| {
                    for root_id in root_ids {
                        if let Some(root) = state.watched_roots.remove(&root_id) {
                            state.database.browse.set_watching(root_id, false);
                            state.watcher.unwatch(&root.path)?;
                        }
                    }
                    state.pending_events.retain(|event| {
                        event.as_ref().is_ok_and(|event| {
                            !event
                                .paths
                                .iter()
                                .any(|candidate| candidate.starts_with(&path))
                        })
                    });
                    Ok::<_, anyhow::Error>(())
                })()
                .map_err(|error| error.to_string());
                let _ = completed.send(result);
            }
            Err(std_mpsc::TryRecvError::Empty) => {}
            Err(std_mpsc::TryRecvError::Disconnected) => break,
        }
        if last_refresh.elapsed() >= ROOT_REFRESH_INTERVAL {
            sync_enabled_roots(&mut state)?;
            last_refresh = Instant::now();
        }
        if overflow.swap(false, Ordering::AcqRel) {
            // Partial event sequences cannot be replayed reliably after overflow.
            for _ in event_rx.try_iter().take(WATCH_QUEUE_CAPACITY) {}
            queue_all_watched_roots_for_rescan(&mut state)?;
        }
        match event_rx.recv_timeout(EVENT_COALESCE_WINDOW) {
            Ok(result) => {
                state.pending_events.push(result);
                let deadline = Instant::now() + EVENT_COALESCE_WINDOW;
                while state.pending_events.len() < 1024 {
                    let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                        break;
                    };
                    let Ok(next) = event_rx.recv_timeout(remaining) else {
                        break;
                    };
                    state.pending_events.push(next);
                }
                flush_pending_events(&mut state)?;
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }

    Ok(())
}

fn flush_pending_events(state: &mut WatcherState) -> anyhow::Result<()> {
    let _batch = (state.pending_events.len() > 1).then(|| state.writer.group_checkpoints());
    let mut observed = HashSet::new();
    for result in std::mem::take(&mut state.pending_events) {
        match result {
            Ok(mut event) => {
                if event.need_rescan() {
                    observed.clear();
                    queue_affected_roots(state, &event.paths)?;
                    continue;
                }
                // A save often emits create + repeated data/attribute changes.
                // A rename or removal is an ordering boundary for the path.
                match event.kind {
                    EventKind::Create(_) => {
                        for path in &event.paths {
                            observed.insert(path.clone());
                        }
                    }
                    EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_)) => {
                        // Windows repeats a parent modification for each child.
                        // Keep only the common parent across ordering boundaries.
                        observed.retain(|seen| {
                            event
                                .paths
                                .iter()
                                .all(|path| path.parent() == Some(seen.as_path()))
                        });
                    }
                    EventKind::Modify(_) => {
                        event.paths.retain(|path| observed.insert(path.clone()));
                        if event.paths.is_empty() {
                            continue;
                        }
                    }
                    _ => {}
                }
                let paths = event.paths.clone();
                if let Err(error) = handle_event(state, event) {
                    tracing::warn!(%error, "watcher event handling failed; queueing rescan");
                    queue_affected_roots(state, &paths)?;
                }
            }
            Err(error) => {
                observed.clear();
                tracing::warn!(%error, "watcher received error; queueing rescan");
                queue_affected_roots(state, &error.paths)?;
            }
        }
    }
    Ok(())
}

fn queue_affected_roots(state: &mut WatcherState, paths: &[PathBuf]) -> anyhow::Result<()> {
    let mut queued = HashSet::new();
    for path in paths {
        if let Some(root) = root_for_path(state, path) {
            if queued.insert(root.id) {
                state.database.browse.watch_gap(root.id);
                queue_root_rescan(
                    &state.database,
                    &state.task_queue,
                    root.id,
                    root.token.as_ref(),
                )?;
            }
        }
    }
    if queued.is_empty() {
        queue_all_watched_roots_for_rescan(state)?;
    }
    Ok(())
}

fn handle_event(state: &mut WatcherState, event: Event) -> anyhow::Result<()> {
    if event.need_rescan() {
        queue_affected_roots(state, &event.paths)?;
        return Ok(());
    }

    if event.paths.is_empty() {
        return Ok(());
    }

    if let EventKind::Modify(ModifyKind::Name(rename_mode)) = event.kind {
        match rename_mode {
            RenameMode::Both if event.paths.len() >= 2 => {
                let from = event.paths.first().cloned().expect("rename from path");
                let to = event.paths.last().cloned().expect("rename to path");
                if try_handle_folder_rename(state, &from, &to)? {
                    return Ok(());
                }
                handle_remove_path(state, &from)?;
                handle_create_path(state, &to)?;
                return Ok(());
            }
            RenameMode::From => {
                for path in event.paths {
                    handle_remove_path(state, &path)?;
                }
                return Ok(());
            }
            RenameMode::To => {
                for path in event.paths {
                    handle_create_path(state, &path)?;
                }
                return Ok(());
            }
            _ => {
                for path in event.paths {
                    if root_for_path(state, &path).is_none() {
                        continue;
                    }
                    match fs::symlink_metadata(&path) {
                        Ok(_) => handle_create_path(state, &path)?,
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                            handle_remove_path(state, &path)?
                        }
                        Err(error) => return Err(error.into()),
                    }
                }
                return Ok(());
            }
        }
    }

    for path in event.paths {
        match event.kind {
            EventKind::Create(_) => handle_create_path(state, &path)?,
            EventKind::Modify(_) => handle_modify_path(state, &path)?,
            EventKind::Remove(_) => handle_remove_path(state, &path)?,
            _ => {}
        }
    }

    Ok(())
}

fn retire_internal_storage(
    state: &WatcherState,
    root: &ResolvedWatchedRoot,
    path: &Path,
) -> anyhow::Result<bool> {
    let root_path = root.path.clone();
    let Some(directory) = state
        .database
        .internal_storage_directory(&root_path, path)?
    else {
        return Ok(false);
    };
    let root_id = root.id;
    let token = root.token.clone();
    state.writer.write_blocking(move |database| {
        if let Some(token) = token {
            database.mark_folder_subtree_missing_by_path_for_root_token(
                &token, root_id, &root_path, &directory,
            )?;
        } else {
            database.mark_folder_subtree_missing_by_path(root_id, &root_path, &directory)?;
        }
        database.browse.watch_changed(root_id, Some(&directory));
        Ok(())
    })?;
    Ok(true)
}

fn try_handle_folder_rename(
    state: &mut WatcherState,
    from: &Path,
    to: &Path,
) -> anyhow::Result<bool> {
    let (Some(from_root), Some(to_root)) = (root_for_path(state, from), root_for_path(state, to))
    else {
        return Ok(false);
    };
    if from_root.id != to_root.id {
        return Ok(false);
    }
    state.database.invalidate_storage_classification();
    if state
        .database
        .internal_storage_directory(&to_root.path, to)?
        .is_some()
        || state.database.is_owned_collection_path(&to_root.path, to)?
    {
        return Ok(false);
    }
    crate::sync::file_policy::require_no_links(&to_root.path, to)?;
    let metadata = match fs::symlink_metadata(to) {
        Ok(metadata) => metadata,
        Err(_) => return Ok(false),
    };
    if !metadata.is_dir() {
        return Ok(false);
    }
    let root_id = to_root.id;
    let root_path = to_root.path.clone();
    let root_token = to_root.token;
    let from_path = from.to_path_buf();
    let to_path = to.to_path_buf();
    let relocated = state
        .writer
        .write_blocking(move |db| match root_token.as_ref() {
            Some(token) => db.relocate_folder_by_path_for_root_token(
                token, root_id, &root_path, &from_path, &to_path,
            ),
            None => db.relocate_folder_by_path(root_id, &root_path, &from_path, &to_path),
        })?;
    if relocated {
        state.database.browse.watch_changed(root_id, None);
    }
    Ok(relocated)
}

fn handle_create_path(state: &mut WatcherState, path: &Path) -> anyhow::Result<()> {
    handle_watched_path(state, path, true)
}

fn handle_modify_path(state: &mut WatcherState, path: &Path) -> anyhow::Result<()> {
    handle_watched_path(state, path, false)
}

fn handle_watched_path(state: &mut WatcherState, path: &Path, created: bool) -> anyhow::Result<()> {
    let Some(root) = root_for_path(state, path) else {
        return Ok(());
    };
    let root_path = &root.path;
    state.database.invalidate_storage_classification();
    if retire_internal_storage(state, &root, path)? {
        return Ok(());
    }
    if state.database.is_owned_collection_path(root_path, path)? {
        return Ok(());
    }
    crate::sync::file_policy::require_no_links(root_path, path)?;
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(_) => return Ok(()),
    };

    if metadata.is_dir() {
        let root_id = root.id;
        let root_path = root.path.clone();
        let root_token = root.token;
        let dir_path = path.to_path_buf();
        crate::debug_log!("watcher folder-chain -> writer (root {root_id})");
        let scan = created && fs::read_dir(path)?.next().transpose()?.is_some();
        let queued = state.writer.write_blocking(move |db| {
            let folder_id = match root_token.as_ref() {
                Some(token) => db.ensure_folder_chain_for_path_for_root_token(
                    token, root_id, &root_path, &dir_path,
                )?,
                None => db.ensure_folder_chain_for_path(root_id, &root_path, &dir_path)?,
            };
            if scan {
                db.queue_watched_folder_scan(root_id, folder_id, root_token.as_ref())
            } else {
                Ok(None)
            }
        })?;
        if let Some(task_id) = queued {
            notify_scan_worker(&state.task_queue, root_id, task_id);
        }
        state.database.browse.watch_changed(root_id, None);
        return Ok(());
    }

    if metadata.is_file() {
        upsert_media_file(state, &root, path, &metadata)?;
    }
    Ok(())
}

fn handle_remove_path(state: &mut WatcherState, path: &Path) -> anyhow::Result<()> {
    let Some(root) = root_for_path(state, path) else {
        return Ok(());
    };
    let root_id = root.id;
    let path = path.to_path_buf();
    state.writer.write_blocking(move |db| {
        if let Some(token) = &root.token {
            if !db.mark_file_missing_by_path_for_root_token(token, root_id, &root.path, &path)? {
                db.mark_folder_subtree_missing_by_path_for_root_token(
                    token, root_id, &root.path, &path,
                )?;
            }
        } else if !db.mark_file_missing_by_path(root_id, &root.path, &path)? {
            db.mark_folder_subtree_missing_by_path(root_id, &root.path, &path)?;
        }
        db.browse.watch_changed(root_id, Some(&path));
        Ok(())
    })?;
    Ok(())
}

fn upsert_media_file(
    state: &mut WatcherState,
    root: &ResolvedWatchedRoot,
    path: &Path,
    metadata: &fs::Metadata,
) -> anyhow::Result<()> {
    // One `lowercase_extension` allocation per event, not two: the guard and the
    // stored `files.ext` are the same string.
    let ext = extension(path);
    let kind = media_kind_for_entry(path, &ext);
    if kind.is_none() && !state.database.captures_all_files(root.id)? {
        return Ok(());
    }
    let Some(parent) = path.parent() else {
        return Ok(());
    };
    let root_id = root.id;
    let root_path = root.path.clone();
    let root_token = root.token;
    let parent_path = parent.to_path_buf();
    crate::debug_log!("watcher folder-chain -> writer (root {root_id})");
    let folder_id = state
        .writer
        .write_blocking(move |db| match root_token.as_ref() {
            Some(token) => db.ensure_folder_chain_for_path_for_root_token(
                token,
                root_id,
                &root_path,
                &parent_path,
            ),
            None => db.ensure_folder_chain_for_path(root_id, &root_path, &parent_path),
        })?;
    crate::debug_log!("watcher upsert -> writer (root {root_id}, folder {folder_id})");
    let file_key = crate::library_path::local_file_identity(path).ok();
    let file_identity = file_key.as_deref().unwrap_or_default().as_bytes().to_vec();
    let file_upsert = FileUpsert {
        root_id: root.id,
        folder_id,
        name: crate::sync::file_policy::unicode_name(path)?,
        ext,
        size: i64::try_from(metadata.len())?,
        mtime: metadata_time(Some(metadata)),
        ctime: metadata_created_time(Some(metadata)),
        file_key,
    };
    let kind_owned = kind.map(ToOwned::to_owned);
    let path_owned = path.to_path_buf();
    let volume_identity = crate::library_path::local_file_identity(&root.path)
        .unwrap_or_else(|_| root.path.to_string_lossy().into_owned())
        .into_bytes();

    let (fingerprint, source_stamp) = crate::sync::identity::observed_fingerprint(
        &state.database,
        path,
        &volume_identity,
        &file_identity,
        || {
            if state.cancelled.load(Ordering::Acquire) {
                Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "watcher cancelled",
                ))
            } else {
                Ok(())
            }
        },
    )?;
    let fingerprint = Some(fingerprint);
    let rename_candidates = state.database.absent_external_identity_candidates(
        root.id,
        &volume_identity,
        &file_identity,
        fingerprint.as_deref(),
        path,
    )?;
    let root_token = root.token;
    state.writer.write_authoritative_blocking(move |db| {
        if let Some(token) = root_token.as_ref() {
            db.require_sync_root_binding_token(token)?;
        }
        db.commit_scan_batch(crate::db::ScanWriteBatch {
            folders: Vec::new(),
            scan_generation: None,
            files: vec![crate::db::ScanFileUpsert {
                file: file_upsert,
                media_kind: kind_owned,
                external_identity: Some(crate::db::ExternalFileIdentity {
                    volume_identity,
                    file_identity,
                    content_fingerprint: fingerprint,
                    path: path_owned.clone(),
                    rename_candidates,
                    source_stamp: Some(source_stamp),
                }),
            }],
        })?;
        db.browse.watch_changed(root_id, Some(&path_owned));
        Ok(())
    })?;
    Ok(())
}

#[cfg(test)]
mod sync_identity_tests {
    use crate::db::{Database, FileUpsert, FolderUpsert, NewRoot};
    use crate::sync::identity::stable_content_fingerprint;

    #[test]
    fn watcher_fingerprint_rename_reuses_missing_asset_before_new_row_is_inserted() {
        let base =
            std::env::temp_dir().join(format!("mangoo-watch-identity-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&base).unwrap();
        let old_path = base.join("old.jpg");
        std::fs::write(&old_path, b"stable full fingerprint").unwrap();
        let fingerprint = stable_content_fingerprint(&old_path).unwrap();
        let database = Database::open_in_memory().unwrap();
        database.apply_migrations().unwrap();
        let root = database
            .add_root(NewRoot {
                path: base.to_string_lossy().into_owned(),
                display_name: "root".into(),
            })
            .unwrap();
        let folder = database
            .upsert_folder(FolderUpsert {
                root_id: root,
                parent_id: None,
                name: "folder".into(),
                path_hash: "folder".into(),
                mtime: Some(1),
            })
            .unwrap();
        let old = database
            .upsert_external_media_file(
                FileUpsert {
                    root_id: root,
                    folder_id: folder,
                    name: "old.jpg".into(),
                    ext: ".jpg".into(),
                    size: 23,
                    mtime: 1,
                    ctime: None,
                    file_key: None,
                },
                Some("image"),
                b"volume",
                b"old-file",
                Some(&fingerprint),
                &old_path,
            )
            .unwrap();
        database
            .connection_for_fsops()
            .execute("UPDATE files SET status='missing' WHERE id=?1", [old])
            .unwrap();
        let new_path = base.join("new.jpg");
        std::fs::rename(&old_path, &new_path).unwrap();
        let moved = database
            .upsert_external_media_file(
                FileUpsert {
                    root_id: root,
                    folder_id: folder,
                    name: "new.jpg".into(),
                    ext: ".jpg".into(),
                    size: 23,
                    mtime: 2,
                    ctime: None,
                    file_key: None,
                },
                Some("image"),
                b"volume",
                b"new-file",
                Some(&fingerprint),
                &new_path,
            )
            .unwrap();
        assert_eq!(moved, old);
        let count: i64 = database
            .connection_for_fsops()
            .query_row("SELECT COUNT(*) FROM files", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
        let name: String = database
            .connection_for_fsops()
            .query_row("SELECT name FROM files WHERE id=?1", [old], |r| r.get(0))
            .unwrap();
        assert_eq!(name, "new.jpg");
        let _ = std::fs::remove_dir_all(base);
    }
}

fn sync_enabled_roots(state: &mut WatcherState) -> anyhow::Result<()> {
    let current_by_id: HashMap<_, _> = state.database.enabled_root_paths()?.into_iter().collect();

    let previous_ids: Vec<i64> = state.watched_roots.keys().copied().collect();
    for root_id in previous_ids {
        if !current_by_id.contains_key(&root_id) {
            if let Some(registration) = state.watched_roots.remove(&root_id) {
                state.database.browse.set_watching(root_id, false);
                let _ = state.watcher.unwatch(&registration.path);
            }
        }
    }

    for (root_id, root_path) in current_by_id {
        let path = PathBuf::from(root_path);
        let token = state
            .database
            .sync_root_binding_token_for_root_id(root_id)?;
        if token.as_ref().is_some_and(|token| {
            !state
                .database
                .sync_root_binding_token_is_watchable(token)
                .unwrap_or(false)
        }) {
            if let Some(previous) = state.watched_roots.remove(&root_id) {
                state.database.browse.set_watching(root_id, false);
                let _ = state.watcher.unwatch(&previous.path);
            }
            continue;
        }
        if state
            .watched_roots
            .get(&root_id)
            .is_some_and(|registration| registration.path == path && registration.token == token)
        {
            continue;
        }
        if let Some(previous) = state.watched_roots.remove(&root_id) {
            state.database.browse.set_watching(root_id, false);
            state.watcher.unwatch(&previous.path)?;
            state.pending_events.retain(|event| {
                event.as_ref().is_ok_and(|event| {
                    !event
                        .paths
                        .iter()
                        .any(|candidate| candidate.starts_with(&previous.path))
                })
            });
        }
        if let Err(error) = state.watcher.watch(&path, RecursiveMode::Recursive) {
            tracing::warn!(%error, root_id, "directory watch unavailable, retrying on refresh");
            continue;
        }
        state.database.browse.set_watching(root_id, true);
        state
            .watched_roots
            .insert(root_id, WatchedRoot { path, token });
    }

    Ok(())
}

fn root_for_path(state: &WatcherState, path: &Path) -> Option<ResolvedWatchedRoot> {
    let mut best: Option<ResolvedWatchedRoot> = None;
    for (root_id, registration) in &state.watched_roots {
        if !path.starts_with(&registration.path) {
            continue;
        }
        if registration.token.as_ref().is_some_and(|token| {
            !state
                .database
                .sync_root_binding_token_is_current(token)
                .unwrap_or(false)
        }) {
            continue;
        }
        if !state.database.root_enabled(*root_id).unwrap_or(false) {
            continue;
        }
        let replace = best
            .as_ref()
            .map(|existing| {
                registration.path.components().count() > existing.path.components().count()
            })
            .unwrap_or(true);
        if replace {
            best = Some(ResolvedWatchedRoot {
                id: *root_id,
                path: registration.path.clone(),
                token: registration.token,
            });
        }
    }
    best
}

fn queue_all_watched_roots_for_rescan(state: &mut WatcherState) -> anyhow::Result<()> {
    let root_ids: Vec<i64> = state.watched_roots.keys().copied().collect();
    for root_id in root_ids {
        if let Some(registration) = state.watched_roots.get(&root_id) {
            state.database.browse.watch_gap(root_id);
            queue_root_rescan(
                &state.database,
                &state.task_queue,
                root_id,
                registration.token.as_ref(),
            )?;
        }
    }
    Ok(())
}

fn queue_root_rescan(
    database: &Database,
    task_queue: &TaskSender,
    root_id: i64,
    token: Option<&SyncRootBindingToken>,
) -> anyhow::Result<bool> {
    if !database.root_enabled(root_id)? {
        return Ok(false);
    }
    // Coalesce duplicate *pending* rescans only. A `running` scan must not
    // suppress a follow-up: directory creates or move-ins that happen after
    // WalkDir has already passed the affected path otherwise stay invisible
    // until the next manual scan.
    if database.has_pending_root_scan_task(root_id)? {
        return Ok(false);
    }
    let task_id = database.create_root_scan_task_with_origin_for_root_token(
        root_id,
        token,
        NotificationOrigin::Background,
    )?;
    notify_scan_worker(task_queue, root_id, task_id);
    Ok(true)
}

fn notify_scan_worker(task_queue: &TaskSender, root_id: i64, task_id: i64) {
    if let Err(error) = task_queue.try_send(task_id) {
        tracing::warn!(task_id, root_id, %error, "scan persisted for worker recovery");
    }
}

fn metadata_time(metadata: Option<&fs::Metadata>) -> i64 {
    metadata
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

fn metadata_created_time(metadata: Option<&fs::Metadata>) -> Option<i64> {
    metadata
        .and_then(|metadata| metadata.created().ok())
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs() as i64)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::db::RootRecord;
    use crate::db::{MediaPageQuery, NewRoot};
    use crate::scan::scan_root;
    use notify::event::Flag;

    #[test]
    fn added_media_under_watched_root_becomes_visible_without_restart() {
        let temp_root = unique_temp_dir("root");
        fs::create_dir_all(&temp_root).expect("create root dir");
        fs::write(temp_root.join("seed.jpg"), b"seed").expect("seed image");

        let db_dir = unique_temp_dir("db");
        fs::create_dir_all(&db_dir).expect("create db dir");
        let db_path = db_dir.join("watch.sqlite");
        let mut database = Database::open(&db_path).expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_root(&database, &temp_root, "watch-root");
        let root = test_root(&database, root_id);
        scan_root(&mut database, &root).expect("seed scan");

        let watcher_db = Database::open(&db_path).expect("reopen watcher db");
        let writer_db = Database::open(&db_path).expect("reopen writer db");
        let (task_sender, _task_receiver) = tokio::sync::mpsc::channel(8);
        let _watcher = start_watcher(watcher_db, task_sender, DbWriter::spawn(writer_db));

        fs::write(temp_root.join("new.jpg"), b"new image").expect("write new image");
        wait_for_media_count(&db_path, root_id, 2, Duration::from_secs(2));

        let _ = fs::remove_dir_all(temp_root);
        let _ = fs::remove_dir_all(db_dir);
    }

    #[test]
    fn deleted_media_disappears_after_watcher_processes_remove_event() {
        let temp_root = unique_temp_dir("root");
        fs::create_dir_all(&temp_root).expect("create root dir");
        fs::write(temp_root.join("seed.jpg"), b"seed").expect("seed image");

        let db_dir = unique_temp_dir("db");
        fs::create_dir_all(&db_dir).expect("create db dir");
        let db_path = db_dir.join("watch.sqlite");
        let mut database = Database::open(&db_path).expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_root(&database, &temp_root, "watch-root");
        let root = test_root(&database, root_id);
        scan_root(&mut database, &root).expect("seed scan");

        let watcher_db = Database::open(&db_path).expect("reopen watcher db");
        let writer_db = Database::open(&db_path).expect("reopen writer db");
        let (task_sender, _task_receiver) = tokio::sync::mpsc::channel(8);
        let _watcher = start_watcher(watcher_db, task_sender, DbWriter::spawn(writer_db));

        fs::remove_file(temp_root.join("seed.jpg")).expect("delete image");
        wait_for_media_count(&db_path, root_id, 0, Duration::from_secs(2));

        let _ = fs::remove_dir_all(temp_root);
        let _ = fs::remove_dir_all(db_dir);
    }

    #[test]
    fn rename_or_move_within_root_keeps_one_index_row() {
        let temp_root = unique_temp_dir("root");
        fs::create_dir_all(&temp_root).expect("create root dir");
        fs::write(temp_root.join("old.jpg"), b"seed").expect("seed image");

        let db_dir = unique_temp_dir("db");
        fs::create_dir_all(&db_dir).expect("create db dir");
        let db_path = db_dir.join("watch.sqlite");
        let mut database = Database::open(&db_path).expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_root(&database, &temp_root, "watch-root");
        let root = test_root(&database, root_id);
        scan_root(&mut database, &root).expect("seed scan");

        let watcher_db = Database::open(&db_path).expect("reopen watcher db");
        let writer_db = Database::open(&db_path).expect("reopen writer db");
        let (task_sender, _task_receiver) = tokio::sync::mpsc::channel(8);
        let _watcher = start_watcher(watcher_db, task_sender, DbWriter::spawn(writer_db));

        fs::rename(temp_root.join("old.jpg"), temp_root.join("new.jpg")).expect("rename image");
        wait_for_media_names(&db_path, root_id, &["new.jpg"], Duration::from_secs(2));

        let inspector = Database::open(&db_path).expect("open inspector db");
        let page = inspector
            .list_media_page(MediaPageQuery {
                root_id: Some(root_id),
                folder_id: None,
                include_descendants: false,
                limit: 10,
                offset: None,
                cursor: None,
                sort: "name_asc".to_string(),
                kind: None,
            })
            .expect("list media");
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].name, "new.jpg");

        let _ = fs::remove_dir_all(temp_root);
        let _ = fs::remove_dir_all(db_dir);
    }

    #[test]
    fn all_file_watcher_and_overflow_rescan_use_persisted_policy() {
        let temp_root = unique_temp_dir("generic-root");
        let db_dir = unique_temp_dir("generic-db");
        fs::create_dir_all(&temp_root).unwrap();
        fs::create_dir_all(&db_dir).unwrap();
        let path = db_dir.join("catalog.sqlite");
        let mut database = Database::open(&path).unwrap();
        database.apply_migrations().unwrap();
        database
            .ensure_selected_sync_root(
                uuid::Uuid::now_v7(),
                uuid::Uuid::now_v7(),
                uuid::Uuid::now_v7(),
                uuid::Uuid::now_v7(),
                &temp_root.to_string_lossy(),
                "Files",
                "Files",
                [1; 32],
                uuid::Uuid::now_v7(),
                uuid::Uuid::now_v7(),
                uuid::Uuid::now_v7(),
                1,
                "active",
                1,
                false,
            )
            .unwrap();
        let root = database.list_roots().unwrap().remove(0);
        scan_root(&mut database, &root).unwrap();
        let writer = DbWriter::spawn(Database::open(&path).unwrap());
        let (sender, _receiver) = tokio::sync::mpsc::channel(8);
        let mut state = WatcherState {
            cancelled: Arc::new(AtomicBool::new(false)),
            database: Database::open(&path).unwrap(),
            task_queue: sender,
            writer: writer.clone(),
            watcher: recommended_watcher(|_| {}).unwrap(),
            watched_roots: HashMap::new(),
            pending_events: Vec::new(),
        };
        sync_enabled_roots(&mut state).unwrap();
        fs::write(temp_root.join("empty"), b"").unwrap();
        handle_create_path(&mut state, &temp_root.join("empty")).unwrap();
        let marker =
            crate::sync::file_policy::test_root_marker(database.connection_for_fsops(), &temp_root);
        fs::write(
            temp_root.join(".mangoo-sync-root"),
            serde_json::to_vec(&marker).unwrap(),
        )
        .unwrap();
        handle_create_path(&mut state, &temp_root.join(".mangoo-sync-root")).unwrap();
        fs::write(temp_root.join("empty"), b"changed").unwrap();
        handle_modify_path(&mut state, &temp_root.join("empty")).unwrap();
        queue_all_watched_roots_for_rescan(&mut state).unwrap();
        scan_root(&mut database, &root).unwrap();
        let row: (String, i64, i64) = database
            .connection_for_fsops()
            .query_row(
                "SELECT name,size,browse_visible FROM files WHERE name='empty'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(row, ("empty".into(), 7, 0));
        for name in [
            ".mangoo-staging",
            ".mangoo-recycle-00000000-0000-0000-0000-000000000001",
            ".mangoo-library",
        ] {
            fs::write(temp_root.join(name), b"user").unwrap();
            handle_create_path(&mut state, &temp_root.join(name)).unwrap();
        }
        scan_root(&mut database, &root).unwrap();
        let count: i64 = database
            .connection_for_fsops()
            .query_row("SELECT COUNT(*) FROM files", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 4);
        drop(state);
        tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(writer.shutdown())
            .unwrap();
        drop(database);
        fs::remove_dir_all(temp_root).unwrap();
        fs::remove_dir_all(db_dir).unwrap();
    }

    #[test]
    fn non_media_creates_are_visible_without_decode() {
        let temp_root = unique_temp_dir("root");
        fs::create_dir_all(&temp_root).expect("create root dir");

        let db_dir = unique_temp_dir("db");
        fs::create_dir_all(&db_dir).expect("create db dir");
        let db_path = db_dir.join("watch.sqlite");
        let mut database = Database::open(&db_path).expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_root(&database, &temp_root, "watch-root");
        let root = test_root(&database, root_id);
        scan_root(&mut database, &root).expect("seed scan");

        let watcher_db = Database::open(&db_path).expect("reopen watcher db");
        let writer_db = Database::open(&db_path).expect("reopen writer db");
        let (task_sender, _task_receiver) = tokio::sync::mpsc::channel(8);
        let _watcher = start_watcher(watcher_db, task_sender, DbWriter::spawn(writer_db));

        fs::write(temp_root.join("notes.txt"), b"not media").expect("write text file");
        wait_for_media_count(&db_path, root_id, 1, Duration::from_secs(2));

        let _ = fs::remove_dir_all(temp_root);
        let _ = fs::remove_dir_all(db_dir);
    }

    #[test]
    fn disabled_roots_are_ignored_by_watcher_refresh_and_events() {
        let temp_root = unique_temp_dir("root");
        fs::create_dir_all(&temp_root).expect("create root dir");

        let db_dir = unique_temp_dir("db");
        fs::create_dir_all(&db_dir).expect("create db dir");
        let db_path = db_dir.join("watch.sqlite");
        let database = Database::open(&db_path).expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_root(&database, &temp_root, "watch-root");
        database.disable_root(root_id).expect("disable root");

        let watcher_db = Database::open(&db_path).expect("reopen watcher db");
        let writer_db = Database::open(&db_path).expect("reopen writer db");
        let (task_sender, mut task_receiver) = tokio::sync::mpsc::channel(8);
        let _watcher = start_watcher(watcher_db, task_sender, DbWriter::spawn(writer_db));

        fs::write(temp_root.join("disabled.jpg"), b"seed").expect("write image");
        std::thread::sleep(Duration::from_millis(200));
        assert!(task_receiver.try_recv().is_err());

        let inspector = Database::open(&db_path).expect("open inspector db");
        let page = inspector
            .list_media_page(MediaPageQuery {
                root_id: Some(root_id),
                folder_id: None,
                include_descendants: false,
                limit: 10,
                offset: None,
                cursor: None,
                sort: "name_asc".to_string(),
                kind: None,
            })
            .expect("list media");
        assert!(page.items.is_empty());

        let _ = fs::remove_dir_all(temp_root);
        let _ = fs::remove_dir_all(db_dir);
    }

    #[test]
    fn watcher_refresh_retargets_an_existing_root_id_after_path_change() {
        let old_root = unique_temp_dir("retarget-old");
        let new_root = unique_temp_dir("retarget-new");
        fs::create_dir_all(&old_root).unwrap();
        fs::create_dir_all(&new_root).unwrap();
        let db_dir = unique_temp_dir("retarget-db");
        fs::create_dir_all(&db_dir).unwrap();
        let db_path = db_dir.join("watch.sqlite");
        let database = Database::open(&db_path).unwrap();
        database.apply_migrations().unwrap();
        let root_id = add_root(&database, &old_root, "watch-root");
        let (task_sender, _task_receiver) = tokio::sync::mpsc::channel(8);
        let mut state = test_watcher_state(database, task_sender, root_id, old_root.clone());
        state
            .database
            .connection_for_fsops()
            .execute(
                "UPDATE roots SET path=?1 WHERE id=?2",
                rusqlite::params![new_root.to_string_lossy(), root_id],
            )
            .unwrap();
        sync_enabled_roots(&mut state).unwrap();
        assert_eq!(state.watched_roots[&root_id].path, new_root);
        assert!(root_for_path(&state, &old_root.join("late.jpg")).is_none());
        assert_eq!(
            root_for_path(&state, &new_root.join("current.jpg"))
                .unwrap()
                .id,
            root_id
        );
        let _ = fs::remove_dir_all(old_root);
        let _ = fs::remove_dir_all(new_root);
        let _ = fs::remove_dir_all(db_dir);
    }

    #[test]
    fn overflow_falls_back_to_a_bounded_rescan_or_equivalent_safe_recovery() {
        let temp_root = unique_temp_dir("root");
        fs::create_dir_all(&temp_root).expect("create root dir");

        let db_dir = unique_temp_dir("db");
        fs::create_dir_all(&db_dir).expect("create db dir");
        let db_path = db_dir.join("watch.sqlite");
        let database = Database::open(&db_path).expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_root(&database, &temp_root, "watch-root");

        let (task_sender, mut task_receiver) = tokio::sync::mpsc::channel(8);
        let queued = queue_root_rescan(&database, &task_sender, root_id, None)
            .expect("queue root rescan for overflow");
        assert!(queued);
        let task_id = task_receiver
            .blocking_recv()
            .expect("expected queued rescan task");
        assert!(task_id > 0);

        let _ = fs::remove_dir_all(temp_root);
        let _ = fs::remove_dir_all(db_dir);
    }

    #[test]
    fn root_rescan_queue_does_not_block_when_task_channel_is_full() {
        let temp_root = unique_temp_dir("root");
        fs::create_dir_all(&temp_root).expect("create root dir");

        let db_dir = unique_temp_dir("db");
        fs::create_dir_all(&db_dir).expect("create db dir");
        let db_path = db_dir.join("watch.sqlite");
        let database = Database::open(&db_path).expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_root(&database, &temp_root, "watch-root");

        let (task_sender, mut task_receiver) = tokio::sync::mpsc::channel(1);
        task_sender.try_send(12345).expect("fill task channel");
        let queued = queue_root_rescan(&database, &task_sender, root_id, None)
            .expect("full queue should not fail rescan persistence");
        assert!(queued);
        assert!(database
            .has_active_root_scan_task(root_id)
            .expect("active root scan"));
        assert_eq!(
            database
                .list_pending_root_scan_task_ids()
                .expect("pending root scans")
                .len(),
            1
        );
        assert_eq!(task_receiver.try_recv().expect("dummy task id"), 12345);
        assert!(task_receiver.try_recv().is_err());

        let _ = fs::remove_dir_all(temp_root);
        let _ = fs::remove_dir_all(db_dir);
    }

    #[test]
    fn overflow_recovery_ignores_root_disabled_before_refresh() {
        let temp_root = unique_temp_dir("root");
        fs::create_dir_all(&temp_root).expect("create root dir");

        let db_dir = unique_temp_dir("db");
        fs::create_dir_all(&db_dir).expect("create db dir");
        let db_path = db_dir.join("watch.sqlite");
        let database = Database::open(&db_path).expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_root(&database, &temp_root, "watch-root");
        let (event_tx, _event_rx) = std_mpsc::channel();
        let watcher = recommended_watcher(move |result| {
            let _ = event_tx.send(result);
        })
        .expect("create watcher");
        let (task_sender, mut task_receiver) = tokio::sync::mpsc::channel(8);
        let writer_db = Database::open(&db_path).expect("reopen writer db");
        let mut state = WatcherState {
            cancelled: Arc::new(AtomicBool::new(false)),
            database,
            task_queue: task_sender,
            writer: DbWriter::spawn(writer_db),
            watcher,
            watched_roots: HashMap::from([(
                root_id,
                WatchedRoot {
                    path: temp_root.clone(),
                    token: None,
                },
            )]),
            pending_events: Vec::new(),
        };

        state.database.disable_root(root_id).expect("disable root");
        queue_all_watched_roots_for_rescan(&mut state)
            .expect("disabled watched root should not fail overflow recovery");
        assert!(task_receiver.try_recv().is_err());

        let _ = fs::remove_dir_all(temp_root);
        let _ = fs::remove_dir_all(db_dir);
    }

    #[test]
    fn notify_rescan_event_queues_coalesced_root_scan_tasks() {
        let temp_root = unique_temp_dir("root");
        fs::create_dir_all(&temp_root).expect("create root dir");

        let db_dir = unique_temp_dir("db");
        fs::create_dir_all(&db_dir).expect("create db dir");
        let db_path = db_dir.join("watch.sqlite");
        let database = Database::open(&db_path).expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_root(&database, &temp_root, "watch-root");
        let (task_sender, mut task_receiver) = tokio::sync::mpsc::channel(8);
        let mut state = test_watcher_state(database, task_sender, root_id, temp_root.clone());

        handle_event(
            &mut state,
            Event::new(EventKind::Other).set_flag(Flag::Rescan),
        )
        .expect("rescan event should queue scan");
        handle_event(
            &mut state,
            Event::new(EventKind::Other).set_flag(Flag::Rescan),
        )
        .expect("duplicate rescan event should coalesce");

        let first_task_id = task_receiver
            .blocking_recv()
            .expect("queued root scan task");
        assert!(first_task_id > 0);
        assert!(task_receiver.try_recv().is_err());
        let operation = state
            .database
            .notification_heads_for_test()
            .expect("read watcher notification")
            .into_iter()
            .find(|operation| operation.task_id == Some(first_task_id))
            .expect("watcher task notification");
        assert_eq!(operation.origin, "background");

        let _ = fs::remove_dir_all(temp_root);
        let _ = fs::remove_dir_all(db_dir);
    }

    #[test]
    fn directory_create_during_running_scan_persists_followup_pending_rescan() {
        // Regression: a `running` root_scan must not suppress a follow-up
        // pending rescan when the watcher observes a new directory after
        // WalkDir already passed the affected path.
        let temp_root = unique_temp_dir("root");
        fs::create_dir_all(&temp_root).expect("create root dir");

        let db_dir = unique_temp_dir("db");
        fs::create_dir_all(&db_dir).expect("create db dir");
        let db_path = db_dir.join("watch.sqlite");
        let database = Database::open(&db_path).expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_root(&database, &temp_root, "watch-root");

        // Simulate an in-progress full scan: a root_scan task is currently
        // running for this root.
        let running_task_id = database
            .create_root_scan_task(root_id)
            .expect("create running root scan task");
        database
            .mark_task_running_current_attempt_for_test(running_task_id)
            .expect("mark task running");

        let (task_sender, mut task_receiver) = tokio::sync::mpsc::channel(8);
        let queued = queue_root_rescan(&database, &task_sender, root_id, None)
            .expect("queue root rescan while another scan is running");
        assert!(
            queued,
            "watcher should persist a follow-up rescan even when another scan is running"
        );

        let pending_ids = database
            .list_pending_root_scan_task_ids()
            .expect("list pending root scans");
        assert_eq!(
            pending_ids.len(),
            1,
            "exactly one follow-up pending rescan should exist"
        );
        let new_task_id = pending_ids[0];
        assert_ne!(new_task_id, running_task_id);

        let received_task_id = task_receiver
            .blocking_recv()
            .expect("queued follow-up rescan task");
        assert_eq!(received_task_id, new_task_id);

        // A second rescan request while the first is still pending should
        // coalesce, leaving exactly one pending follow-up.
        let coalesced = queue_root_rescan(&database, &task_sender, root_id, None)
            .expect("coalesce duplicate pending rescan");
        assert!(!coalesced, "duplicate pending rescan should coalesce");
        assert_eq!(
            database
                .list_pending_root_scan_task_ids()
                .expect("list pending root scans")
                .len(),
            1
        );

        let _ = fs::remove_dir_all(temp_root);
        let _ = fs::remove_dir_all(db_dir);
    }

    #[test]
    fn single_path_rename_from_event_marks_old_media_missing() {
        let temp_root = unique_temp_dir("root");
        let outside_dir = unique_temp_dir("outside");
        fs::create_dir_all(&temp_root).expect("create root dir");
        fs::create_dir_all(&outside_dir).expect("create outside dir");
        let old_path = temp_root.join("old.jpg");
        fs::write(&old_path, b"old image").expect("write old image");

        let db_dir = unique_temp_dir("db");
        fs::create_dir_all(&db_dir).expect("create db dir");
        let db_path = db_dir.join("watch.sqlite");
        let mut database = Database::open(&db_path).expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_root(&database, &temp_root, "watch-root");
        let root = test_root(&database, root_id);
        scan_root(&mut database, &root).expect("seed scan");
        fs::rename(&old_path, outside_dir.join("old.jpg")).expect("move image outside root");
        let (task_sender, _task_receiver) = tokio::sync::mpsc::channel(8);
        let mut state = test_watcher_state(database, task_sender, root_id, temp_root.clone());

        handle_event(
            &mut state,
            Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::From))).add_path(old_path),
        )
        .expect("rename-from event should mark missing");

        let media = state
            .database
            .list_media_page(MediaPageQuery {
                root_id: Some(root_id),
                folder_id: None,
                include_descendants: false,
                limit: 10,
                offset: None,
                cursor: None,
                sort: "name_asc".to_string(),
                kind: None,
            })
            .expect("list media");
        assert!(media.items.is_empty());

        let _ = fs::remove_dir_all(temp_root);
        let _ = fs::remove_dir_all(outside_dir);
        let _ = fs::remove_dir_all(db_dir);
    }

    #[test]
    fn populated_move_in_only_queues_its_subtree_and_survives_navigation() {
        let (mut state, reader, temp_root, db_dir, root, _, _) = watcher_state_with_one_file();
        let incoming = temp_root.join("incoming");
        let nested = incoming.join("child");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("new.jpg"), b"new").unwrap();
        handle_create_path(&mut state, &incoming).unwrap();
        handle_create_path(&mut state, &nested).unwrap();
        let folder_id = reader
            .get_folder_id_by_path(root.id, &temp_root, &incoming)
            .unwrap()
            .unwrap();
        let nested_id = reader
            .get_folder_id_by_path(root.id, &temp_root, &nested)
            .unwrap()
            .unwrap();
        let jobs = reader
            .list_pending_interactive_folder_scan_task_ids()
            .unwrap();
        assert_eq!(jobs.len(), 1);
        assert!(!reader.has_pending_root_scan_task(root.id).unwrap());
        assert!(!reader
            .has_pending_interactive_folder_scan_task(root.id)
            .unwrap());
        let navigation = reader
            .create_interactive_folder_scan_task(nested_id)
            .unwrap();
        assert_ne!(navigation, jobs[0]);
        assert_eq!(
            reader.get_task(jobs[0]).unwrap().unwrap().folder_id,
            Some(folder_id)
        );
        assert!(reader
            .has_pending_interactive_folder_scan_task(root.id)
            .unwrap());
        drop(state);
        drop(reader);
        let _ = fs::remove_dir_all(temp_root);
        let _ = fs::remove_dir_all(db_dir);
    }

    #[test]
    fn watcher_coalesces_repeated_saves_without_losing_delete_and_recreate() {
        use notify::event::{CreateKind, RemoveKind};
        let (mut state, reader, temp_root, db_dir, root, path, _) = watcher_state_with_one_file();
        let revisions =
            |state: &WatcherState| state.database.browse.status(root.id, None, true).revision;
        let event = |kind| Ok(Event::new(kind).add_path(path.clone()));
        state
            .pending_events
            .push(event(EventKind::Create(CreateKind::File)));
        for _ in 0..12 {
            state
                .pending_events
                .push(event(EventKind::Modify(ModifyKind::Any)));
        }
        flush_pending_events(&mut state).unwrap();
        assert_eq!(revisions(&state), 1);
        assert_eq!(test_root(&reader, root.id).file_count, 1);
        state
            .pending_events
            .push(event(EventKind::Remove(RemoveKind::File)));
        state
            .pending_events
            .push(event(EventKind::Create(CreateKind::File)));
        flush_pending_events(&mut state).unwrap();
        assert_eq!(revisions(&state), 3);
        assert_eq!(test_root(&reader, root.id).file_count, 1);
        let modify = EventKind::Modify(ModifyKind::Any);
        let parent = || Ok(Event::new(modify).add_path(temp_root.clone()));
        state.pending_events.extend([
            parent(),
            event(modify),
            event(EventKind::Remove(RemoveKind::File)),
            parent(),
            event(modify),
        ]);
        flush_pending_events(&mut state).unwrap();
        assert_eq!(revisions(&state), 7);
        assert_eq!(test_root(&reader, root.id).file_count, 1);
        drop(state);
        drop(reader);
        let _ = fs::remove_dir_all(temp_root);
        let _ = fs::remove_dir_all(db_dir);
    }

    #[test]
    fn newer_watcher_changes_win_over_a_pending_scan_batch() {
        let (mut state, reader, temp_root, db_dir, root, path, _) = watcher_state_with_one_file();
        let second = temp_root.join("second.jpg");
        fs::write(&second, b"before").unwrap();
        fs::write(temp_root.join("sibling.jpg"), b"kept").unwrap();
        let mut scanner = state.database.reopen().unwrap().unwrap();
        let writer = state.writer.clone();
        let mut changed = false;
        let mut progress = |p: crate::db::TaskScanProgress| {
            if p.files_seen == 3 && !changed {
                fs::remove_file(&path).unwrap();
                handle_remove_path(&mut state, &path).unwrap();
                fs::write(&second, b"replacement").unwrap();
                handle_modify_path(&mut state, &second).unwrap();
                changed = true;
            }
        };
        crate::scan::scan_root_with_options(
            &mut scanner,
            &root,
            crate::scan::ScanOptions {
                writer: Some(writer),
                progress_callback: Some(&mut progress),
                ..crate::scan::ScanOptions::background()
            },
        )
        .unwrap();
        assert!(changed);
        let result: (i64, i64) = reader
            .connection_for_fsops()
            .query_row(
                "SELECT COUNT(*), SUM(size) FROM files WHERE root_id=?1 AND status='active'",
                [root.id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        drop(scanner);
        drop(state);
        drop(reader);
        let _ = fs::remove_dir_all(temp_root);
        let _ = fs::remove_dir_all(db_dir);
        assert_eq!(result, (2, (b"replacement".len() + b"kept".len()) as i64));
    }

    #[test]
    fn ambiguous_rename_events_reconcile_each_end_by_current_existence() {
        let (mut state, reader, temp_root, db_dir, root, path, _) = watcher_state_with_one_file();
        handle_create_path(&mut state, &path).unwrap();
        assert_eq!(test_root(&reader, root.id).file_count, 1);
        let next = path.with_file_name("new-name.jpg");
        fs::rename(&path, &next).unwrap();
        let kind = EventKind::Modify(ModifyKind::Name(RenameMode::Any));
        handle_event(&mut state, Event::new(kind).add_path(path)).unwrap();
        assert_eq!(test_root(&reader, root.id).file_count, 0);
        handle_event(&mut state, Event::new(kind).add_path(next)).unwrap();
        assert_eq!(test_root(&reader, root.id).file_count, 1);
        drop(state);
        drop(reader);
        let _ = fs::remove_dir_all(temp_root);
        let _ = fs::remove_dir_all(db_dir);
    }

    #[test]
    fn watcher_upserts_route_through_writer_and_land() {
        let (mut state, worker_db, temp_root, db_dir, root, path, metadata) =
            watcher_state_with_one_file();

        upsert_media_file(
            &mut state,
            &ResolvedWatchedRoot {
                id: root.id,
                path: PathBuf::from(&root.path),
                token: None,
            },
            &path,
            &metadata,
        )
        .expect("upsert via writer");

        // Read back on an independent connection to the same file-backed DB —
        // the row must be committed and queryable, not merely buffered.
        let page = worker_db
            .list_media_page(MediaPageQuery {
                root_id: Some(root.id),
                folder_id: None,
                include_descendants: false,
                limit: 10,
                offset: None,
                cursor: None,
                sort: "name_asc".to_string(),
                kind: None,
            })
            .expect("list media");
        assert_eq!(page.items.len(), 1, "watched file must be upserted");
        assert_eq!(page.items[0].name, "new.jpg");

        let _ = fs::remove_dir_all(&temp_root);
        let _ = fs::remove_dir_all(&db_dir);
    }

    #[test]
    fn separated_storage_watcher_retires_previously_indexed_storage_without_delete_events() {
        let base = tempfile::tempdir().unwrap();
        let content = base.path().join("content");
        fs::create_dir_all(content.join("private")).unwrap();
        fs::write(content.join("private/catalog.sqlite"), b"private").unwrap();
        let mut db = Database::open(base.path().join("catalog.sqlite")).unwrap();
        db.apply_migrations().unwrap();
        let root_id = add_root(&db, &content, "Content");
        let root = test_root(&db, root_id);
        scan_root(&mut db, &root).unwrap();
        let (sender, _receiver) = tokio::sync::mpsc::channel(8);
        let mut state = test_watcher_state(db, sender, root_id, content.clone());
        let marker = crate::library_path::LibraryMarker {
            kind: Default::default(),
            format_version: 2,
            library_uuid: uuid::Uuid::now_v7().to_string(),
            root_uuid: uuid::Uuid::now_v7().to_string(),
            creation_txn_uuid: uuid::Uuid::now_v7().to_string(),
            state: crate::library_path::MarkerState::Committed,
        };
        let marker_path = content.join("private/.mangoo-library");
        fs::write(&marker_path, serde_json::to_vec(&marker).unwrap()).unwrap();
        handle_create_path(&mut state, &marker_path).unwrap();
        handle_modify_path(&mut state, &content.join("private/catalog.sqlite")).unwrap();
        let active: i64 = state
            .database
            .connection_for_fsops()
            .query_row(
                "SELECT count(*) FROM files WHERE status='active'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(active, 0);
        let active_folders: i64 = state
            .database
            .connection_for_fsops()
            .query_row(
                "SELECT count(*) FROM folders WHERE name='private' AND status='active'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(active_folders, 0);
        let events: i64 = state
            .database
            .connection_for_fsops()
            .query_row("SELECT count(*) FROM sync_events", [], |row| row.get(0))
            .unwrap();
        assert_eq!(events, 0);
        assert_eq!(
            fs::read(content.join("private/catalog.sqlite")).unwrap(),
            b"private"
        );
    }

    fn add_root(database: &Database, temp_root: &Path, display_name: &str) -> i64 {
        database
            .add_root(NewRoot {
                path: temp_root.to_string_lossy().to_string(),
                display_name: display_name.to_string(),
            })
            .expect("add root")
    }

    fn test_root(database: &Database, root_id: i64) -> RootRecord {
        database
            .get_root(root_id)
            .expect("get root")
            .expect("root exists")
    }

    fn test_watcher_state(
        database: Database,
        task_queue: TaskSender,
        root_id: i64,
        root_path: PathBuf,
    ) -> WatcherState {
        let (event_tx, _event_rx) = std_mpsc::channel();
        let watcher = recommended_watcher(move |result| {
            let _ = event_tx.send(result);
        })
        .expect("create watcher");
        let writer = DbWriter::spawn(
            database
                .reopen()
                .expect("reopen writer db")
                .expect("writer db"),
        );
        WatcherState {
            cancelled: Arc::new(AtomicBool::new(false)),
            database,
            task_queue,
            writer,
            watcher,
            watched_roots: HashMap::from([(
                root_id,
                WatchedRoot {
                    path: root_path,
                    token: None,
                },
            )]),
            pending_events: Vec::new(),
        }
    }

    /// Builds a `WatcherState` with a real file-backed DB + a `DbWriter`, plus
    /// an independent connection (`worker_db`) to the same file for verifying
    /// writes landed. Mirrors `test_watcher_state`'s setup.
    fn watcher_state_with_one_file() -> (
        WatcherState,
        Database,
        PathBuf,
        PathBuf,
        RootRecord,
        PathBuf,
        fs::Metadata,
    ) {
        let temp_root = unique_temp_dir("root");
        fs::create_dir_all(&temp_root).expect("create root dir");
        let file_path = temp_root.join("new.jpg");
        fs::write(&file_path, b"new image").expect("write image");

        let db_dir = unique_temp_dir("db");
        fs::create_dir_all(&db_dir).expect("create db dir");
        let db_path = db_dir.join("watch.sqlite");
        let database = Database::open(&db_path).expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_root(&database, &temp_root, "watch-root");
        let root = test_root(&database, root_id);

        let (task_sender, _task_receiver) = tokio::sync::mpsc::channel(8);
        let state = test_watcher_state(database, task_sender, root_id, temp_root.clone());

        let worker_db = Database::open(&db_path).expect("open worker db for verification");
        let metadata = fs::metadata(&file_path).expect("file metadata");
        (
            state, worker_db, temp_root, db_dir, root, file_path, metadata,
        )
    }

    fn wait_for_media_count(db_path: &Path, root_id: i64, expected: usize, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        loop {
            let inspector = Database::open(db_path).expect("open inspector db");
            let page = inspector
                .list_media_page(MediaPageQuery {
                    root_id: Some(root_id),
                    folder_id: None,
                    include_descendants: false,
                    limit: 10,
                    offset: None,
                    cursor: None,
                    sort: "name_asc".to_string(),
                    kind: None,
                })
                .expect("list media");
            if page.items.len() == expected {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "media count did not reach {expected}"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn wait_for_media_names(db_path: &Path, root_id: i64, expected: &[&str], timeout: Duration) {
        let deadline = Instant::now() + timeout;
        loop {
            let inspector = Database::open(db_path).expect("open inspector db");
            let page = inspector
                .list_media_page(MediaPageQuery {
                    root_id: Some(root_id),
                    folder_id: None,
                    include_descendants: false,
                    limit: 10,
                    offset: None,
                    cursor: None,
                    sort: "name_asc".to_string(),
                    kind: None,
                })
                .expect("list media");
            let names: Vec<&str> = page.items.iter().map(|item| item.name.as_str()).collect();
            if names == expected {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "media names did not reach {:?}; last names were {:?}",
                expected,
                names
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn watcher_rename_both_relocates_folder_in_place_preserving_metadata() {
        let temp_root = unique_temp_dir("folder-rename-both");
        let source_dir = temp_root.join("Original");
        let nested_dir = source_dir.join("Nested");
        fs::create_dir_all(&nested_dir).expect("create source dirs");
        fs::write(nested_dir.join("pic.png"), b"png").expect("write child file");

        let db_dir = unique_temp_dir("folder-rename-both-db");
        fs::create_dir_all(&db_dir).expect("create db dir");
        let db_path = db_dir.join("watch.sqlite");
        let mut database = Database::open(&db_path).expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_root(&database, &temp_root, "watch-root");
        let root = test_root(&database, root_id);
        crate::scan::scan_root(&mut database, &root).expect("initial scan");

        let source_folder_id = database
            .get_folder_id_by_path(root_id, &temp_root, &source_dir)
            .expect("lookup source folder")
            .expect("source folder exists");
        let nested_folder_id = database
            .get_folder_id_by_path(root_id, &temp_root, &nested_dir)
            .expect("lookup nested folder")
            .expect("nested folder exists");
        let original_uuid: Vec<u8> = database
            .connection_for_fsops()
            .query_row(
                "SELECT folder_uuid FROM folders WHERE id = ?1",
                [source_folder_id],
                |row| row.get(0),
            )
            .expect("original uuid");

        let tag = database
            .create_tag("Favorites", Some("#ff5500"))
            .expect("create tag");
        database
            .upsert_folder_metadata_partial(
                source_folder_id,
                crate::db::UserMetadataPatch {
                    rating: Some(Some(5)),
                    favorite: Some(true),
                    note: Some(Some("Keep across OS rename".to_owned())),
                    links: Some(vec![crate::db::MediaLinkRecord {
                        url: "https://example.com/album".to_owned(),
                        label: Some("Album".to_owned()),
                    }]),
                },
            )
            .expect("set folder metadata");
        database
            .set_folder_tags(source_folder_id, &[tag.id])
            .expect("set folder tags");
        database
            .connection_for_fsops()
            .execute(
                "UPDATE folders SET icon = 'star', color = '#3366ff' WHERE id = ?1",
                [source_folder_id],
            )
            .expect("set folder appearance");

        let (task_sender, _task_receiver) = tokio::sync::mpsc::channel(8);
        let mut state = test_watcher_state(database, task_sender, root_id, temp_root.clone());

        let renamed_dir = temp_root.join("Renamed");
        fs::rename(&source_dir, &renamed_dir).expect("os rename dir");

        let rename_event = Event {
            kind: EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
            paths: vec![source_dir.clone(), renamed_dir.clone()],
            attrs: Default::default(),
        };
        handle_event(&mut state, rename_event).expect("handle rename event");

        let inspector = Database::open(&db_path).expect("open inspector db");
        let relocated_id = inspector
            .get_folder_id_by_path(root_id, &temp_root, &renamed_dir)
            .expect("lookup renamed folder")
            .expect("renamed folder exists");
        assert_eq!(relocated_id, source_folder_id);
        let relocated_uuid: Vec<u8> = inspector
            .connection_for_fsops()
            .query_row(
                "SELECT folder_uuid FROM folders WHERE id = ?1",
                [relocated_id],
                |row| row.get(0),
            )
            .expect("relocated uuid");
        assert_eq!(relocated_uuid, original_uuid);

        let details = inspector
            .get_folder_details(relocated_id)
            .expect("get folder details")
            .expect("folder details present");
        assert_eq!(details.name, "Renamed");
        assert_eq!(details.icon.as_deref(), Some("star"));
        assert_eq!(details.color.as_deref(), Some("#3366ff"));
        assert_eq!(details.metadata.rating, Some(5));
        assert!(details.metadata.favorite);
        assert_eq!(
            details.metadata.note.as_deref(),
            Some("Keep across OS rename")
        );
        assert_eq!(details.metadata.tag_ids, vec![tag.id]);
        assert_eq!(details.metadata.links.len(), 1);
        assert_eq!(details.metadata.links[0].url, "https://example.com/album");

        let nested_after = inspector
            .get_folder_id_by_path(root_id, &temp_root, &renamed_dir.join("Nested"))
            .expect("lookup nested after rename")
            .expect("nested still indexed under renamed parent");
        assert_eq!(nested_after, nested_folder_id);

        drop(inspector);
        drop(state);
        let _ = fs::remove_dir_all(&temp_root);
        let _ = fs::remove_dir_all(&db_dir);
    }

    fn unique_temp_dir(label: &str) -> PathBuf {
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

        std::env::temp_dir().join(format!(
            "mangoo_watch_test_{}_{}_{}_{}",
            label,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system time")
                .as_nanos(),
            COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ))
    }
}
