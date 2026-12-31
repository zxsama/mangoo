use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet, VecDeque};
#[cfg(windows)]
mod windows;
use std::fs::Metadata;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};

mod activity;
mod inventory;
mod reader;
pub(crate) use activity::{
    BrowseActivity, BrowseStatus, MediaOffsetAnchor, MediaOffsetAnchorKey, MediaOffsetAnchorValue,
    SubtreeFolderTotals, SubtreeFolderTotalsBuilder, SubtreeFolderTotalsMap,
};
use inventory::OrderedFiles;

use crate::db::{
    Database, ExternalFileIdentity, ExternalFolderIdentity, FileUpsert, FolderUpsert, RootRecord,
    ScanFileUpsert, ScanWriteBatch, SyncRootBindingToken, TaskScanProgress,
};
use crate::decode::formats::{lowercase_extension as extension, media_kind_for_entry};

pub const INTERACTIVE_SCAN_WRITE_BATCH_SIZE: usize = 1;
pub const BACKGROUND_SCAN_WRITE_BATCH_SIZE: usize = 256;
pub const DEFAULT_SCAN_WRITE_BATCH_SIZE: usize = BACKGROUND_SCAN_WRITE_BATCH_SIZE;

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScanPriority {
    Interactive,
    Background,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanSummary {
    pub folders_seen: usize,
    pub media_files_seen: usize,
    pub files_seen: usize,
    pub skipped_files: usize,
}

pub struct ScanOptions<'a> {
    pub write_batch_size: usize,
    pub progress_callback: Option<&'a mut dyn FnMut(TaskScanProgress)>,
    pub cancellation_callback: Option<&'a mut dyn FnMut() -> anyhow::Result<()>>,
    pub task_attempt_guard: Option<TaskAttemptGuard>,
    pub root_binding_guard: Option<SyncRootBindingToken>,
    /// When present, batch commits run on the single writer connection instead
    /// of the caller's `&mut Database`, so the WAL is checkpointed and stays
    /// bounded. `None` in unit tests that call `scan_root(&mut db, ...)`
    /// directly (those commit inline on the passed connection).
    pub writer: Option<crate::db::DbWriter>,
    #[cfg(test)]
    pub batch_observer: Option<std::rc::Rc<dyn Fn(ScanBatchStats)>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TaskAttemptGuard {
    pub task_id: i64,
    pub attempt_generation: i64,
}

impl<'a> ScanOptions<'a> {
    pub fn for_priority(priority: ScanPriority) -> Self {
        let write_batch_size = match priority {
            ScanPriority::Interactive => INTERACTIVE_SCAN_WRITE_BATCH_SIZE,
            ScanPriority::Background => DEFAULT_SCAN_WRITE_BATCH_SIZE,
        };
        Self {
            write_batch_size,
            progress_callback: None,
            cancellation_callback: None,
            task_attempt_guard: None,
            root_binding_guard: None,
            writer: None,
            #[cfg(test)]
            batch_observer: None,
        }
    }

    pub fn interactive() -> Self {
        Self::for_priority(ScanPriority::Interactive)
    }

    pub fn background() -> Self {
        Self::for_priority(ScanPriority::Background)
    }
}

impl Default for ScanOptions<'_> {
    fn default() -> Self {
        Self::background()
    }
}

#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScanBatchStats {
    pub folders: usize,
    pub files: usize,
}

#[cfg(test)]
pub fn scan_root(database: &mut Database, root: &RootRecord) -> anyhow::Result<ScanSummary> {
    scan_root_with_options(database, root, ScanOptions::background())
}

#[allow(dead_code)]
pub fn scan_root_with_progress(
    database: &mut Database,
    root: &RootRecord,
    progress_callback: &mut dyn FnMut(TaskScanProgress),
) -> anyhow::Result<ScanSummary> {
    scan_root_with_options(
        database,
        root,
        ScanOptions {
            progress_callback: Some(progress_callback),
            ..ScanOptions::background()
        },
    )
}

fn write_scan_via_writer<T, F>(
    writer: &crate::db::DbWriter,
    options: &ScanOptions<'_>,
    op: F,
) -> anyhow::Result<T>
where
    T: Send + 'static,
    F: FnOnce(&mut Database) -> anyhow::Result<T> + Send + 'static,
{
    let interactive = options.write_batch_size <= INTERACTIVE_SCAN_WRITE_BATCH_SIZE;
    let authoritative = options.root_binding_guard.is_some();
    match (interactive, authoritative) {
        (true, true) => writer.write_authoritative_blocking(op),
        (true, false) => writer.write_blocking(op),
        (false, true) => writer.write_background_authoritative_blocking(op),
        (false, false) => writer.write_background_blocking(op),
    }
}

fn is_not_found_error(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|io_err| io_err.kind() == std::io::ErrorKind::NotFound)
    })
}

fn is_transient_scan_error(error: &anyhow::Error) -> bool {
    for cause in error.chain() {
        if let Some(io_err) = cause.downcast_ref::<std::io::Error>() {
            if matches!(
                io_err.kind(),
                std::io::ErrorKind::NotFound
                    | std::io::ErrorKind::PermissionDenied
                    | std::io::ErrorKind::WouldBlock
                    | std::io::ErrorKind::Interrupted
            ) || matches!(io_err.raw_os_error(), Some(5) | Some(32) | Some(33))
            {
                return true;
            }
        }
    }
    let message = error.to_string();
    message.contains("file changed while observing content fingerprint")
        || message.contains("file changed while computing content fingerprint")
}

pub fn scan_root_with_options(
    database: &mut Database,
    root: &RootRecord,
    mut options: ScanOptions<'_>,
) -> anyhow::Result<ScanSummary> {
    database.begin_storage_traversal();
    let root_path = PathBuf::from(&root.path);
    let all_files = database.captures_all_files(root.id)?;
    if database.is_internal_storage_path(&root_path, &root_path)? {
        anyhow::bail!("database-content-overlap");
    }
    crate::sync::file_policy::require_no_links(&root_path, &root_path)?;
    check_scan_cancelled(&mut options)?;
    ensure_root_enabled(database, root.id)?;
    ensure_root_binding_current(database, &options)?;
    let root_id = root.id;
    let guard = options.task_attempt_guard;
    let begin_scan = move |database: &mut Database| match guard {
        Some(guard) => database.begin_root_scan_reconciliation_for_task_attempt(
            root_id,
            guard.task_id,
            guard.attempt_generation,
        ),
        None => database.begin_root_scan_reconciliation(root_id),
    };
    let scan_generation = match options.writer.as_ref() {
        Some(writer) => write_scan_via_writer(writer, &options, begin_scan)?,
        None => begin_scan(database)?,
    };
    let root_batch = ScanWriteBatch {
        folders: vec![FolderUpsert {
            root_id: root.id,
            parent_id: None,
            name: String::new(),
            path_hash: hash_path(&root_path),
            mtime: metadata_time(root_path.metadata().ok().as_ref(), TimeField::Modified),
        }],
        files: Vec::new(),
        scan_generation: Some(scan_generation),
    };
    observe_scan_batch(&options, root_batch.folders.len(), root_batch.files.len());
    check_scan_cancelled(&mut options)?;
    ensure_root_enabled(database, root.id)?;
    ensure_root_binding_current(database, &options)?;
    let root_result = commit_scan_batch_with_optional_task_guard(database, root_batch, &options)?;
    let root_folder_id = root_result.folder_ids[0];

    scan_tree(
        database,
        root,
        &root_path,
        root_folder_id,
        Some(scan_generation),
        all_files,
        &mut options,
    )
}

/// Reconcile+mark-scanned the completed scan, routing through the single
/// writer actor when present (bulk UPDATEs across files/folders plus
/// thumbnail cleanup — the largest remaining un-migrated write before this),
/// falling back to the caller's connection inline for tests that call
/// `scan_root`/`scan_folder` directly with `writer: None`.
fn reconcile_scan_completion_with_optional_writer(
    database: &mut Database,
    root_id: i64,
    scan_generation: i64,
    options: &ScanOptions<'_>,
) -> anyhow::Result<()> {
    crate::debug_log!(
        "scan completion reconcile (root {}){}",
        root_id,
        if options.writer.is_some() {
            " -> writer"
        } else {
            " (inline)"
        }
    );
    let guard = options.task_attempt_guard;
    match options.writer.as_ref() {
        Some(writer) => write_scan_via_writer(writer, options, move |db| {
            reconcile_scan_completion(db, root_id, scan_generation, guard)
        }),
        None => reconcile_scan_completion(database, root_id, scan_generation, guard),
    }
}

/// Shared reconcile+mark-scanned body for the `Some(writer)` (routed through
/// the single writer actor) and `None` (inline on the caller's connection)
/// branches above.
fn reconcile_scan_completion(
    database: &mut Database,
    root_id: i64,
    scan_generation: i64,
    guard: Option<TaskAttemptGuard>,
) -> anyhow::Result<()> {
    if let Some(guard) = guard {
        let reconciled = database.reconcile_root_scan_completion_for_task_attempt(
            root_id,
            scan_generation,
            guard.task_id,
            guard.attempt_generation,
        )?;
        if !reconciled {
            return Err(anyhow::anyhow!(
                "task {} attempt superseded before scan reconciliation",
                guard.task_id
            ));
        }
        database.mark_root_scanned_for_task_attempt(
            root_id,
            guard.task_id,
            guard.attempt_generation,
        )?;
    } else {
        database.reconcile_root_scan_completion(root_id, scan_generation)?;
        database.mark_root_scanned(root_id)?;
    }
    Ok(())
}

/// Resolve/create the folder chain for `folder_path` under `root_path`,
/// routing through the single writer actor when present, falling back to the
/// caller's connection inline for tests that call `scan_folder` directly with
/// `writer: None`.
fn ensure_folder_chain_with_optional_writer(
    database: &mut Database,
    root_id: i64,
    root_path: &Path,
    folder_path: &Path,
    options: &ScanOptions<'_>,
) -> anyhow::Result<i64> {
    crate::debug_log!(
        "scan ensure folder chain (root {root_id}){}",
        if options.writer.is_some() {
            " -> writer"
        } else {
            " (inline)"
        }
    );
    match options.writer.as_ref() {
        Some(writer) => {
            let root_path = root_path.to_path_buf();
            let folder_path = folder_path.to_path_buf();
            let guard = options.task_attempt_guard;
            write_scan_via_writer(writer, options, move |db| match guard {
                Some(guard) => db.ensure_folder_chain_for_path_for_task_attempt(
                    root_id,
                    &root_path,
                    &folder_path,
                    guard.task_id,
                    guard.attempt_generation,
                ),
                None => db.ensure_folder_chain_for_path(root_id, &root_path, &folder_path),
            })
        }
        None => match options.task_attempt_guard {
            Some(guard) => database.ensure_folder_chain_for_path_for_task_attempt(
                root_id,
                root_path,
                folder_path,
                guard.task_id,
                guard.attempt_generation,
            ),
            None => database.ensure_folder_chain_for_path(root_id, root_path, folder_path),
        },
    }
}

pub fn scan_folder_with_options(
    database: &mut Database,
    root: &RootRecord,
    folder_id: i64,
    folder_path: &Path,
    mut options: ScanOptions<'_>,
) -> anyhow::Result<ScanSummary> {
    database.begin_storage_traversal();
    let root_path = PathBuf::from(&root.path);
    let all_files = database.captures_all_files(root.id)?;
    if database.is_internal_storage_path(&root_path, &root_path)? {
        anyhow::bail!("database-content-overlap");
    }
    crate::sync::file_policy::require_no_links(&root_path, &root_path)?;
    check_scan_cancelled(&mut options)?;
    ensure_root_enabled(database, root.id)?;
    ensure_root_binding_current(database, &options)?;
    if database.is_root_excluded_path(root.id, &root_path, folder_path)? {
        let root_id = root.id;
        let owned_root_path = root_path.clone();
        let owned_folder_path = folder_path.to_path_buf();
        let token = options.root_binding_guard.clone();
        let retire = move |database: &mut Database| {
            if let Some(token) = token {
                database.mark_folder_subtree_missing_by_path_for_root_token(
                    &token,
                    root_id,
                    &owned_root_path,
                    &owned_folder_path,
                )?;
            } else {
                database.mark_folder_subtree_missing_by_path(
                    root_id,
                    &owned_root_path,
                    &owned_folder_path,
                )?;
            }
            Ok(())
        };
        if let Some(writer) = &options.writer {
            write_scan_via_writer(writer, &options, retire)?;
        } else {
            retire(database)?;
        }
        return Ok(ScanSummary {
            folders_seen: 0,
            media_files_seen: 0,
            files_seen: 0,
            skipped_files: 0,
        });
    }
    if let Some(directory) = database.internal_storage_directory(&root_path, folder_path)? {
        let root_id = root.id;
        let owned_root_path = root_path.clone();
        let token = options.root_binding_guard.clone();
        let retire = move |database: &mut Database| {
            if let Some(token) = token {
                database.mark_folder_subtree_missing_by_path_for_root_token(
                    &token,
                    root_id,
                    &owned_root_path,
                    &directory,
                )?;
            } else {
                database.mark_folder_subtree_missing_by_path(
                    root_id,
                    &owned_root_path,
                    &directory,
                )?;
            }
            Ok(())
        };
        if let Some(writer) = &options.writer {
            write_scan_via_writer(writer, &options, retire)?;
        } else {
            retire(database)?;
        }
        return Ok(ScanSummary {
            folders_seen: 0,
            media_files_seen: 0,
            files_seen: 0,
            skipped_files: 0,
        });
    }
    let selected_folder_id = ensure_folder_chain_with_optional_writer(
        database,
        root.id,
        &root_path,
        folder_path,
        &options,
    )?;
    if selected_folder_id != folder_id {
        return Err(anyhow::anyhow!(
            "folder path resolved to unexpected folder id: expected {folder_id}, got {selected_folder_id}"
        ));
    }

    scan_tree(
        database,
        root,
        folder_path,
        selected_folder_id,
        None,
        all_files,
        &mut options,
    )
}

fn commit_scan_batch_with_optional_task_guard(
    database: &mut Database,
    batch: ScanWriteBatch,
    options: &ScanOptions<'_>,
) -> anyhow::Result<crate::db::ScanWriteBatchResult> {
    commit_scan_batch_with_folder_identities_and_optional_task_guard(
        database,
        batch,
        Vec::new(),
        options,
    )
}

fn commit_scan_batch_with_folder_identities_and_optional_task_guard(
    database: &mut Database,
    batch: ScanWriteBatch,
    folder_identities: Vec<Option<ExternalFolderIdentity>>,
    options: &ScanOptions<'_>,
) -> anyhow::Result<crate::db::ScanWriteBatchResult> {
    crate::debug_log!(
        "scan batch commit ({} folders, {} files){}",
        batch.folders.len(),
        batch.files.len(),
        if options.writer.is_some() {
            " -> writer"
        } else {
            " (inline)"
        }
    );
    let guard = options.task_attempt_guard;
    match options.writer.as_ref() {
        Some(writer) => write_scan_via_writer(writer, options, move |db| {
            commit_scan_batch(db, batch, folder_identities, guard)
        }),
        None => commit_scan_batch(database, batch, folder_identities, guard),
    }
}

/// Commit one scan batch (folders and/or files) against the given connection,
/// routing through the task-attempt-guarded write when a guard is present.
/// Shared by the `Some(writer)` (routed through the single writer actor) and
/// `None` (inline on the caller's connection) branches above.
fn commit_scan_batch(
    database: &mut Database,
    mut batch: ScanWriteBatch,
    folder_identities: Vec<Option<ExternalFolderIdentity>>,
    guard: Option<TaskAttemptGuard>,
) -> anyhow::Result<crate::db::ScanWriteBatchResult> {
    // Check on the writer so a completed watch update wins over observations
    // buffered before a replacement or removal, including a whole subtree.
    if let Some(first) = batch.files.first() {
        let newer = database.browse.take_watched_paths(first.file.root_id);
        if !newer.is_empty() {
            batch.files.retain(|file| {
                file.external_identity
                    .as_ref()
                    .is_none_or(|entry| !entry.path.ancestors().any(|path| newer.contains(path)))
            });
        }
    }
    if let Some(guard) = guard {
        return database.commit_scan_batch_with_folder_identities_for_task_attempt(
            batch,
            folder_identities,
            guard.task_id,
            guard.attempt_generation,
        );
    }
    database.commit_scan_batch_with_folder_identities(batch, folder_identities)
}

#[derive(Clone)]
struct EntryInfo {
    identity: String,
    size: i64,
    mtime: i64,
    ctime: Option<i64>,
    stamp: Vec<u8>,
}

enum DirectoryEntry {
    Folder(Option<i64>, Option<String>),
    File(Option<EntryInfo>),
    Other,
}

type PendingScanFolder = (i64, PathBuf, Option<i64>, Option<String>);

fn visit_directory(
    directory: &Path,
    network: bool,
    mut accept: impl FnMut(&Path, DirectoryEntry) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    #[cfg(windows)]
    if network && windows::visit(directory, &mut accept)? {
        return Ok(());
    }
    #[cfg(not(windows))]
    let _ = network;
    for entry in std::fs::read_dir(directory)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_symlink()
            || (cfg!(windows) && crate::sync::file_policy::is_link(&entry.metadata()?))
        {
            continue;
        }
        let kind = if kind.is_dir() {
            DirectoryEntry::Folder(
                metadata_time(entry.metadata().ok().as_ref(), TimeField::Modified),
                None,
            )
        } else if kind.is_file() {
            DirectoryEntry::File(None)
        } else {
            DirectoryEntry::Other
        };
        accept(&entry.path(), kind)?;
    }
    Ok(())
}

const FIRST_PAGE_FILES: usize = 96;

#[allow(clippy::too_many_arguments)]
fn stage_scan_file(
    database: &mut Database,
    root: &RootRecord,
    root_path: &Path,
    volume: &[u8],
    generation: Option<i64>,
    all_files: bool,
    prioritize: bool,
    batch_size: usize,
    options: &mut ScanOptions<'_>,
    activity: &activity::ScanActivity,
    exclusions: &mut crate::db::RootExclusionMatcher,
    exclusions_gen: &mut u64,
    folder_id: i64,
    path: &Path,
    entry: Option<EntryInfo>,
    position: Option<usize>,
    pending: &mut Vec<ScanFileUpsert>,
    positions: &mut Vec<usize>,
    touched_locked_files: &mut Vec<(i64, String)>,
    early_published: Option<&mut HashMap<(i64, String), i64>>,
    summary: &mut ScanSummary,
    seen: &mut i64,
    total_hint: Option<i64>,
) -> anyhow::Result<()> {
    check_scan_cancelled(options)?;
    let current_exclusions_gen = database.browse.exclusions_generation();
    if current_exclusions_gen != *exclusions_gen {
        *exclusions = database.root_exclusion_matcher(root.id)?;
        *exclusions_gen = current_exclusions_gen;
    }
    if exclusions.matches_path(root_path, path) {
        return Ok(());
    }
    if database.is_collection_control(root_path, path)? {
        return Ok(());
    }
    let ext = extension(path);
    let kind = media_kind_for_entry(path, &ext);
    if kind.is_none() && !all_files {
        return Ok(());
    }
    let name = crate::sync::file_policy::unicode_name(path)?;
    let fast_entry = match entry {
        Some(entry)
            if database.can_defer_network_fingerprint(
                folder_id,
                &name,
                volume,
                &entry.identity,
                &entry.stamp,
                path,
            )? =>
        {
            Some(entry)
        }
        _ => None,
    };
    let observed = match fast_entry {
        Some(entry) => Ok(Some((entry, None))),
        None => (|| -> anyhow::Result<Option<(EntryInfo, Option<Vec<u8>>)>> {
            crate::sync::file_policy::require_no_links(root_path, path)?;
            let metadata = match std::fs::symlink_metadata(path) {
                Ok(metadata) if metadata.is_file() => metadata,
                Ok(_) => return Ok(None),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(error) => return Err(error.into()),
            };
            let identity = crate::library_path::local_file_identity(path)?;
            let (hash, stamp) = crate::sync::identity::observed_fingerprint(
                database,
                path,
                volume,
                identity.as_bytes(),
                || check_scan_cancelled(options).map_err(std::io::Error::other),
            )?;
            Ok(Some((
                EntryInfo {
                    identity,
                    size: i64::try_from(metadata.len())?,
                    mtime: metadata_time(Some(&metadata), TimeField::Modified).unwrap_or(0),
                    ctime: metadata_time(Some(&metadata), TimeField::Created),
                    stamp,
                },
                Some(hash),
            )))
        })(),
    };
    let (entry, fingerprint) = match observed {
        Ok(Some(pair)) => pair,
        Ok(None) => return Ok(()),
        Err(error) => {
            check_scan_cancelled(options)?;
            if is_transient_scan_error(&error) {
                tracing::debug!(
                    %error,
                    path = %path.display(),
                    "scan skipped transiently inaccessible file"
                );
                summary.skipped_files += 1;
                *seen += 1;
                if !is_not_found_error(&error) && generation.is_some() {
                    touched_locked_files.push((folder_id, name));
                }
                emit_progress(options, *seen, total_hint.map(|t| t.max(*seen)), summary);
                return Ok(());
            }
            return Err(error);
        }
    };
    // The deferred observation already proved an unchanged path or an
    // unseen identity. Only a full observation can have rename candidates.
    let rename_candidates = if fingerprint.is_none() {
        Default::default()
    } else {
        database.absent_external_identity_candidates(
            root.id,
            volume,
            entry.identity.as_bytes(),
            fingerprint.as_deref(),
            path,
        )?
    };
    if let Some(position) = position {
        positions.push(position);
    }
    pending.push(ScanFileUpsert {
        file: FileUpsert {
            root_id: root.id,
            folder_id,
            name,
            ext,
            size: entry.size,
            mtime: entry.mtime,
            ctime: entry.ctime,
            file_key: (!entry.identity.is_empty()).then(|| entry.identity.clone()),
        },
        media_kind: kind.map(ToOwned::to_owned),
        external_identity: Some(ExternalFileIdentity {
            volume_identity: volume.to_vec(),
            rename_candidates,
            file_identity: entry.identity.into_bytes(),
            content_fingerprint: fingerprint,
            source_stamp: Some(entry.stamp),
            path: path.to_path_buf(),
        }),
    });
    summary.media_files_seen += usize::from(kind.is_some());
    summary.files_seen += 1;
    *seen += 1;
    emit_progress(options, *seen, total_hint.map(|t| t.max(*seen)), summary);
    check_scan_cancelled(options)?;
    // Publish the first screen promptly. Subsequent writes amortize
    // transaction cost, including in a large interactive subtree.
    let limit = if summary.files_seen <= 16 {
        batch_size.min(16)
    } else if summary.files_seen == FIRST_PAGE_FILES {
        1
    } else if batch_size == INTERACTIVE_SCAN_WRITE_BATCH_SIZE {
        32
    } else if prioritize && batch_size == BACKGROUND_SCAN_WRITE_BATCH_SIZE {
        // Flush a screen at a time during browsing. Recheck between screens
        // so an idle eight-screen batch can yield to a new viewport.
        if pending.len() % FIRST_PAGE_FILES == 0
            && !activity.window_is_idle(std::time::Instant::now())
        {
            FIRST_PAGE_FILES
        } else {
            FIRST_PAGE_FILES * 8
        }
    } else {
        batch_size
    };
    if pending.len() >= limit {
        flush_scan_files(
            database,
            root.id,
            generation,
            options,
            pending,
            positions,
            early_published,
        )?;
    }
    Ok(())
}

fn scan_tree(
    database: &mut Database,
    root: &RootRecord,
    scope: &Path,
    scope_id: i64,
    generation: Option<i64>,
    all_files: bool,
    options: &mut ScanOptions<'_>,
) -> anyhow::Result<ScanSummary> {
    let root_path = Path::new(&root.path);
    let volume = crate::library_path::local_file_identity(root_path)?.into_bytes();
    let root_was_empty = generation.is_some() && !database.root_has_files(root.id)?;
    let interactive_stream = generation.is_none();
    let activity = database
        .browse
        .begin(root.id, scope_id, generation.is_some());
    let mut summary = ScanSummary {
        folders_seen: 1,
        media_files_seen: 0,
        files_seen: 0,
        skipped_files: 0,
    };
    let mut seen = 0;
    emit_progress(options, seen, None, &summary);
    #[cfg(windows)]
    let network = windows::is_remote(root_path)
        && options.root_binding_guard.is_none()
        && database
            .sync_root_binding_token_for_root_id(root.id)?
            .is_none();
    #[cfg(not(windows))]
    let network = false;
    let mut ordered = OrderedFiles::default();
    let mut queue = VecDeque::from([(scope.to_path_buf(), scope_id, None)]);
    let mut directories = Vec::new();
    let mut total_files = 0;
    let mut exclusions_gen = database.browse.exclusions_generation();
    let mut exclusions = database.root_exclusion_matcher(root.id)?;
    let mut reader = reader::DirectoryReader::new(database, root_path, network)?;
    let folder_batch_limit = options.write_batch_size.max(256);
    let batch_size = options.write_batch_size.max(1);
    let mut pending = Vec::new();
    let mut positions = Vec::new();
    let mut touched_locked_files: Vec<(i64, String)> = Vec::new();
    let mut early_visited: HashSet<i64> = HashSet::new();
    let mut early_published_files: HashMap<(i64, String), i64> = HashMap::new();
    let storage_policy = network.then(|| database.scan_storage_policy());

    while !queue.is_empty() {
        check_scan_cancelled(options)?;
        let current_exclusions_gen = database.browse.exclusions_generation();
        if current_exclusions_gen != exclusions_gen {
            exclusions = database.root_exclusion_matcher(root.id)?;
            exclusions_gen = current_exclusions_gen;
        }
        let level_count = queue.len();
        let mut level_children: Vec<PendingScanFolder> = Vec::new();
        for _ in 0..level_count {
            check_scan_cancelled(options)?;
            let current_exclusions_gen = database.browse.exclusions_generation();
            if current_exclusions_gen != exclusions_gen {
                exclusions = database.root_exclusion_matcher(root.id)?;
                exclusions_gen = current_exclusions_gen;
            }
            if !interactive_stream {
                if let Some(target_id) = activity.take_focused_folder() {
                    if !early_visited.contains(&target_id) {
                        let mut target = queue.iter().find(|(_, id, _)| *id == target_id).cloned();
                        if target.is_none() && !level_children.is_empty() {
                            flush_scan_folders(
                                database,
                                root.id,
                                &volume,
                                generation,
                                network,
                                options,
                                &mut level_children,
                                &mut queue,
                                &mut summary,
                                &mut seen,
                            )?;
                            target = queue.iter().find(|(_, id, _)| *id == target_id).cloned();
                        }
                        if let Some((target_dir, target_folder_id, target_parent)) = target {
                            early_visited.insert(target_folder_id);
                            if !exclusions.matches_path(root_path, &target_dir) {
                                let mut target_children = Vec::new();
                                let mut target_files = Vec::new();
                                let mut target_count = 0i64;
                                let mut marked_storage = false;
                                let visit_res = (|| -> anyhow::Result<()> {
                                    if !network {
                                        crate::sync::file_policy::require_no_links(
                                            root_path,
                                            &target_dir,
                                        )?;
                                    } else if storage_policy
                                        .as_ref()
                                        .is_some_and(|p| p.matches_known_storage_path(&target_dir))
                                    {
                                        return Ok(());
                                    }
                                    visit_directory(&target_dir, network, |path, kind| {
                                        check_scan_cancelled(options)?;
                                        if marked_storage {
                                            return Ok(());
                                        }
                                        if network
                                            && matches!(kind, DirectoryEntry::File(_))
                                            && path
                                                .file_name()
                                                .and_then(|n| n.to_str())
                                                .is_some_and(|n| {
                                                    n.eq_ignore_ascii_case(
                                                        crate::library_path::MARKER_FILE_NAME,
                                                    )
                                                })
                                            && storage_policy.as_ref().is_some_and(|p| {
                                                p.is_marked_storage_directory(&target_dir)
                                                    .unwrap_or(false)
                                            })
                                        {
                                            marked_storage = true;
                                            target_children.clear();
                                            target_files.clear();
                                            return Ok(());
                                        }
                                        match kind {
                                            DirectoryEntry::Folder(mtime, identity) => {
                                                let excluded_storage = if let Some(p) =
                                                    storage_policy.as_ref()
                                                {
                                                    p.matches_known_storage_path(path)
                                                } else {
                                                    database
                                                        .is_internal_storage_path(root_path, path)?
                                                };
                                                if !exclusions.matches_path(root_path, path)
                                                    && !excluded_storage
                                                    && !database
                                                        .is_collection_control(root_path, path)?
                                                {
                                                    target_children.push((
                                                        path.to_path_buf(),
                                                        mtime,
                                                        identity,
                                                    ));
                                                }
                                            }
                                            DirectoryEntry::File(entry)
                                                if all_files
                                                    || media_kind_for_entry(
                                                        path,
                                                        &extension(path),
                                                    )
                                                    .is_some() =>
                                            {
                                                if database
                                                    .is_collection_control(root_path, path)?
                                                {
                                                    return Ok(());
                                                }
                                                target_count += 1;
                                                if target_count % 512 == 0 {
                                                    activity.count(
                                                        target_folder_id,
                                                        target_parent,
                                                        512,
                                                    );
                                                }
                                                if !ordered.truncated || root.last_scan_at.is_none()
                                                {
                                                    let key = (
                                                        crate::sync::file_policy::unicode_name(
                                                            path,
                                                        )?,
                                                        directories.len(),
                                                    );
                                                    ordered.stage(
                                                        key,
                                                        entry.clone(),
                                                        root.last_scan_at.is_none(),
                                                        network,
                                                    );
                                                }
                                                target_files.push((path.to_path_buf(), entry));
                                            }
                                            _ => {
                                                if !database
                                                    .is_collection_control(root_path, path)?
                                                {
                                                    summary.skipped_files += 1;
                                                    seen += 1;
                                                }
                                            }
                                        }
                                        Ok(())
                                    })
                                })();
                                match visit_res {
                                    Ok(()) if !marked_storage => {
                                        activity.count(
                                            target_folder_id,
                                            target_parent,
                                            target_count % 512,
                                        );
                                        if target_count > 0 {
                                            directories.push((target_dir, target_folder_id));
                                            total_files += target_count;
                                        }
                                        target_children.sort_unstable_by(|a, b| a.0.cmp(&b.0));
                                        let mut focus_children: Vec<PendingScanFolder> =
                                            target_children
                                                .into_iter()
                                                .map(|(child_path, mtime, identity)| {
                                                    (target_folder_id, child_path, mtime, identity)
                                                })
                                                .collect();
                                        flush_scan_folders(
                                            database,
                                            root.id,
                                            &volume,
                                            generation,
                                            network,
                                            options,
                                            &mut focus_children,
                                            &mut queue,
                                            &mut summary,
                                            &mut seen,
                                        )?;
                                        for (file_path, entry) in target_files {
                                            stage_scan_file(
                                                database,
                                                root,
                                                root_path,
                                                &volume,
                                                generation,
                                                all_files,
                                                false,
                                                batch_size,
                                                options,
                                                &activity,
                                                &mut exclusions,
                                                &mut exclusions_gen,
                                                target_folder_id,
                                                &file_path,
                                                entry,
                                                None,
                                                &mut pending,
                                                &mut positions,
                                                &mut touched_locked_files,
                                                Some(&mut early_published_files),
                                                &mut summary,
                                                &mut seen,
                                                None,
                                            )?;
                                        }
                                        flush_scan_files(
                                            database,
                                            root.id,
                                            generation,
                                            options,
                                            &mut pending,
                                            &mut positions,
                                            Some(&mut early_published_files),
                                        )?;
                                    }
                                    Ok(()) => {}
                                    Err(error) => {
                                        check_scan_cancelled(options)?;
                                        if !is_transient_scan_error(&error) {
                                            return Err(error);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            reader.prefetch(queue.iter().map(|(dir, _, _)| dir))?;
            let (dir, folder_id, parent) = queue.pop_front().unwrap();
            if early_visited.contains(&folder_id) {
                reader.discard_next();
                continue;
            }
            if exclusions.matches_path(root_path, &dir) {
                reader.discard_next();
                continue;
            }
            let mut children = Vec::new();
            let mut direct_files = Vec::new();
            let mut count = 0;
            let visit_result = reader.visit(root_path, &dir, |path, kind| {
                check_scan_cancelled(options)?;
                match kind {
                    DirectoryEntry::Folder(mtime, identity) => {
                        if !exclusions.matches_path(root_path, path)
                            && (network || !database.is_internal_storage_path(root_path, path)?)
                            && !database.is_collection_control(root_path, path)?
                        {
                            children.push((path.to_path_buf(), mtime, identity));
                        }
                    }
                    DirectoryEntry::File(entry)
                        if all_files || media_kind_for_entry(path, &extension(path)).is_some() =>
                    {
                        if database.is_collection_control(root_path, path)? {
                            return Ok(());
                        }
                        count += 1;
                        if count % 512 == 0 {
                            activity.count(folder_id, parent, 512);
                        }
                        if interactive_stream {
                            direct_files.push((path.to_path_buf(), entry));
                        } else if !ordered.truncated || root.last_scan_at.is_none() {
                            // Match SQLite's name + id order so later batches only append to the grid.
                            let key = (
                                crate::sync::file_policy::unicode_name(path)?,
                                directories.len(),
                            );
                            ordered.stage(key, entry, root.last_scan_at.is_none(), network);
                        }
                    }
                    _ => {
                        if !database.is_collection_control(root_path, path)? {
                            summary.skipped_files += 1;
                            seen += 1;
                        }
                    }
                }
                Ok(())
            });
            if let Err(error) = visit_result {
                check_scan_cancelled(options)?;
                if is_transient_scan_error(&error) {
                    tracing::debug!(dir = %dir.display(), error = %error, "scan skipped transient directory error in phase 1");
                    continue;
                }
                return Err(error);
            }
            activity.count(folder_id, parent, count % 512);
            if !interactive_stream && count > 0 {
                directories.push((dir, folder_id));
                total_files += count;
            }
            children.sort_unstable_by(|a, b| a.0.cmp(&b.0));
            for (child_path, mtime, identity) in children {
                level_children.push((folder_id, child_path, mtime, identity));
            }
            if interactive_stream {
                if folder_id == scope_id {
                    flush_scan_folders(
                        database,
                        root.id,
                        &volume,
                        generation,
                        network,
                        options,
                        &mut level_children,
                        &mut queue,
                        &mut summary,
                        &mut seen,
                    )?;
                }
                for (file_path, entry) in direct_files {
                    stage_scan_file(
                        database,
                        root,
                        root_path,
                        &volume,
                        generation,
                        all_files,
                        false,
                        batch_size,
                        options,
                        &activity,
                        &mut exclusions,
                        &mut exclusions_gen,
                        folder_id,
                        &file_path,
                        entry,
                        None,
                        &mut pending,
                        &mut positions,
                        &mut touched_locked_files,
                        None,
                        &mut summary,
                        &mut seen,
                        None,
                    )?;
                }
                if folder_id == scope_id {
                    flush_scan_files(
                        database,
                        root.id,
                        generation,
                        options,
                        &mut pending,
                        &mut positions,
                        None,
                    )?;
                }
            }
            if level_children.len() >= folder_batch_limit {
                flush_scan_folders(
                    database,
                    root.id,
                    &volume,
                    generation,
                    network,
                    options,
                    &mut level_children,
                    &mut queue,
                    &mut summary,
                    &mut seen,
                )?;
            }
        }
        flush_scan_folders(
            database,
            root.id,
            &volume,
            generation,
            network,
            options,
            &mut level_children,
            &mut queue,
            &mut summary,
            &mut seen,
        )?;
    }

    drop(reader);
    if interactive_stream {
        flush_scan_files(
            database,
            root.id,
            generation,
            options,
            &mut pending,
            &mut positions,
            None,
        )?;
        activity.finish_count(None, false, std::iter::empty());
        emit_progress(options, seen, Some(seen), &summary);
        check_scan_cancelled(options)?;
        ensure_root_enabled(database, root.id)?;
        ensure_root_binding_current(database, options)?;
        activity.complete();
        return Ok(summary);
    }

    let total = seen + total_files - early_published_files.len() as i64;
    let prioritize = generation.is_some()
        && root.last_scan_at.is_none()
        && ordered.can_prioritize()
        && root_was_empty;
    activity.finish_count(
        prioritize.then_some(total_files as usize),
        !ordered.incomplete_times,
        directories.iter().map(|(_, id)| *id),
    );
    emit_progress(options, seen, Some(total), &summary);
    check_scan_cancelled(options)?;
    {
        let published = ordered.publish(
            |lookup| activity.take_requested_window(|| lookup.load_keys()),
            |position, name, index, entry| {
                if activity.invalidated() {
                    return Ok(false);
                }
                let (dir, folder_id) = &directories[index];
                if let Some(&existing_id) =
                    early_published_files.get(&(*folder_id, name.to_string()))
                {
                    if prioritize {
                        database
                            .browse
                            .batch_published(root.id, &[position], &[existing_id]);
                    }
                    return Ok(true);
                }
                stage_scan_file(
                    database,
                    root,
                    root_path,
                    &volume,
                    generation,
                    all_files,
                    prioritize,
                    batch_size,
                    options,
                    &activity,
                    &mut exclusions,
                    &mut exclusions_gen,
                    *folder_id,
                    &dir.join(name),
                    entry,
                    prioritize.then_some(position),
                    &mut pending,
                    &mut positions,
                    &mut touched_locked_files,
                    None,
                    &mut summary,
                    &mut seen,
                    Some(total),
                )?;
                Ok(true)
            },
        )?;
        if total_files > published {
            for (index, (dir, folder_id)) in directories.into_iter().enumerate() {
                check_scan_cancelled(options)?;
                ensure_root_binding_current(database, options)?;
                let current_exclusions_gen = database.browse.exclusions_generation();
                if current_exclusions_gen != exclusions_gen {
                    exclusions = database.root_exclusion_matcher(root.id)?;
                    exclusions_gen = current_exclusions_gen;
                }
                if let Err(error) = crate::sync::file_policy::require_no_links(root_path, &dir) {
                    if is_transient_scan_error(&error) {
                        continue;
                    }
                    return Err(error);
                }
                if database.is_owned_collection_path(root_path, &dir)?
                    || exclusions.matches_path(root_path, &dir)
                {
                    continue;
                }
                let visit_result = visit_directory(&dir, network, |path, kind| {
                    if let DirectoryEntry::File(entry) = kind {
                        let unicode = crate::sync::file_policy::unicode_name(path)?;
                        if early_published_files.contains_key(&(folder_id, unicode.clone())) {
                            return Ok(());
                        }
                        if published == 0 || !ordered.was_published((unicode, index))? {
                            stage_scan_file(
                                database,
                                root,
                                root_path,
                                &volume,
                                generation,
                                all_files,
                                prioritize,
                                batch_size,
                                options,
                                &activity,
                                &mut exclusions,
                                &mut exclusions_gen,
                                folder_id,
                                path,
                                entry,
                                None,
                                &mut pending,
                                &mut positions,
                                &mut touched_locked_files,
                                None,
                                &mut summary,
                                &mut seen,
                                Some(total),
                            )?;
                        }
                    }
                    Ok(())
                });
                if let Err(error) = visit_result {
                    check_scan_cancelled(options)?;
                    if is_transient_scan_error(&error) {
                        tracing::debug!(dir = %dir.display(), error = %error, "scan skipped transient directory error in phase 2");
                        continue;
                    }
                    return Err(error);
                }
            }
        }
    }
    flush_scan_files(
        database,
        root.id,
        generation,
        options,
        &mut pending,
        &mut positions,
        None,
    )?;
    if !touched_locked_files.is_empty() {
        if let Some(generation) = generation {
            let root_id = root.id;
            match options.writer.as_ref() {
                Some(writer) => {
                    write_scan_via_writer(writer, options, move |db| {
                        db.touch_active_files_scan_seen_at(
                            root_id,
                            &touched_locked_files,
                            generation,
                        )
                    })?;
                }
                None => {
                    database.touch_active_files_scan_seen_at(
                        root_id,
                        &touched_locked_files,
                        generation,
                    )?;
                }
            }
        }
    }
    check_scan_cancelled(options)?;
    ensure_root_enabled(database, root.id)?;
    ensure_root_binding_current(database, options)?;
    if let Some(generation) = generation {
        reconcile_scan_completion_with_optional_writer(database, root.id, generation, options)?;
    }
    activity.complete();
    Ok(summary)
}

#[allow(clippy::too_many_arguments)]
fn flush_scan_folders(
    database: &mut Database,
    root_id: i64,
    volume: &[u8],
    generation: Option<i64>,
    network: bool,
    options: &mut ScanOptions<'_>,
    pending_folders: &mut Vec<PendingScanFolder>,
    queue: &mut VecDeque<(PathBuf, i64, Option<i64>)>,
    summary: &mut ScanSummary,
    seen: &mut i64,
) -> anyhow::Result<()> {
    if pending_folders.is_empty() {
        return Ok(());
    }
    let chunk = std::mem::take(pending_folders);
    let folders = chunk
        .iter()
        .map(|(parent_id, path, mtime, _)| {
            Ok(FolderUpsert {
                root_id,
                parent_id: Some(*parent_id),
                name: crate::sync::file_policy::unicode_name(path)?,
                path_hash: hash_path(path),
                mtime: *mtime,
            })
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    let folder_identities = chunk
        .iter()
        .map(|(_, path, _, pre_identity)| {
            if volume.is_empty() {
                return None;
            }
            let folder_identity = match pre_identity {
                Some(value) if !value.is_empty() => Some(value.clone()),
                _ if !network => crate::library_path::local_file_identity(path)
                    .ok()
                    .filter(|value| !value.is_empty()),
                _ => None,
            };
            folder_identity.map(|folder_identity| ExternalFolderIdentity {
                volume_identity: volume.to_vec(),
                folder_identity: folder_identity.into_bytes(),
                path: path.clone(),
            })
        })
        .collect::<Vec<_>>();
    observe_scan_batch(options, folders.len(), 0);
    check_scan_cancelled(options)?;
    ensure_root_enabled(database, root_id)?;
    let result = commit_scan_batch_with_folder_identities_and_optional_task_guard(
        database,
        ScanWriteBatch {
            folders,
            files: Vec::new(),
            scan_generation: generation,
        },
        folder_identities,
        options,
    )?;
    database.browse.folders_published(root_id);
    let committed_count = result.folder_ids.len();
    for ((parent_id, path, _, _), id) in chunk.into_iter().zip(result.folder_ids) {
        queue.push_back((path, id, Some(parent_id)));
    }
    summary.folders_seen += committed_count;
    *seen += committed_count as i64;
    emit_progress(options, *seen, None, summary);
    Ok(())
}

fn flush_scan_files(
    database: &mut Database,
    root_id: i64,
    scan_generation: Option<i64>,
    options: &mut ScanOptions<'_>,
    pending_files: &mut Vec<ScanFileUpsert>,
    positions: &mut Vec<usize>,
    early_published: Option<&mut HashMap<(i64, String), i64>>,
) -> anyhow::Result<()> {
    if pending_files.is_empty() {
        return Ok(());
    }

    ensure_root_binding_current(database, options)?;
    observe_scan_batch(options, 0, pending_files.len());
    check_scan_cancelled(options)?;
    ensure_root_enabled(database, root_id)?;
    let early_keys = early_published.as_ref().map(|_| {
        pending_files
            .iter()
            .map(|item| (item.file.folder_id, item.file.name.clone()))
            .collect::<Vec<_>>()
    });
    let result = commit_scan_batch_with_optional_task_guard(
        database,
        ScanWriteBatch {
            folders: Vec::new(),
            files: std::mem::take(pending_files),
            scan_generation,
        },
        options,
    )?;
    if let (Some(early_published), Some(keys)) = (early_published, early_keys) {
        if keys.len() == result.file_ids.len() {
            for (key, file_id) in keys.into_iter().zip(result.file_ids.iter().copied()) {
                early_published.insert(key, file_id);
            }
        }
    }
    database
        .browse
        .batch_published(root_id, positions, &result.file_ids);
    positions.clear();
    Ok(())
}

fn ensure_root_enabled(database: &Database, root_id: i64) -> anyhow::Result<()> {
    if database.root_enabled(root_id)? {
        return Ok(());
    }
    Err(anyhow::anyhow!("root is disabled: {root_id}"))
}

fn ensure_root_binding_current(
    database: &Database,
    options: &ScanOptions<'_>,
) -> anyhow::Result<()> {
    if let Some(token) = options.root_binding_guard.as_ref() {
        database.require_sync_root_binding_token(token)?;
    }
    Ok(())
}

fn observe_scan_batch(options: &ScanOptions, folders: usize, files: usize) {
    #[cfg(test)]
    if let Some(observer) = &options.batch_observer {
        observer(ScanBatchStats { folders, files });
    }

    #[cfg(not(test))]
    let _ = (options, folders, files);
}

fn check_scan_cancelled(options: &mut ScanOptions<'_>) -> anyhow::Result<()> {
    if let Some(callback) = options.cancellation_callback.as_deref_mut() {
        callback()?;
    }
    Ok(())
}

fn emit_progress(
    options: &mut ScanOptions<'_>,
    items_seen: i64,
    items_total: Option<i64>,
    summary: &ScanSummary,
) {
    if let Some(callback) = options.progress_callback.as_deref_mut() {
        callback(TaskScanProgress {
            items_seen,
            items_total,
            folders_seen: summary.folders_seen as i64,
            media_files_seen: summary.media_files_seen as i64,
            files_seen: summary.files_seen as i64,
            skipped_files: summary.skipped_files as i64,
        });
    }
}

fn hash_path(path: &Path) -> String {
    let mut hasher = DefaultHasher::new();
    path.to_string_lossy().hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

#[derive(Debug, Clone, Copy)]
enum TimeField {
    Created,
    Modified,
}

fn metadata_time(metadata: Option<&Metadata>, field: TimeField) -> Option<i64> {
    let metadata = metadata?;
    let time = match field {
        TimeField::Created => metadata.created(),
        TimeField::Modified => metadata.modified(),
    }
    .ok()?;
    time.duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_secs() as i64)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::db::{Database, MediaPageQuery, NewRoot};

    #[test]
    fn scan_options_default_uses_background_write_batch() {
        assert_eq!(ScanOptions::default().write_batch_size, 256);
    }

    #[test]
    fn separated_storage_scan_prunes_marked_storage_and_preserves_lookalikes() {
        let base = tempfile::tempdir().unwrap();
        let content = base.path().join("content");
        fs::create_dir_all(content.join("ordinary/Database")).unwrap();
        fs::create_dir_all(content.join("private")).unwrap();
        fs::write(
            content.join("ordinary/Database/catalog.sqlite"),
            b"user database",
        )
        .unwrap();
        fs::write(
            content.join("ordinary/.mangoo-library"),
            b"malformed marker",
        )
        .unwrap();
        fs::write(content.join("private/catalog.sqlite"), b"internal").unwrap();
        let mut db = Database::open_in_memory().unwrap();
        db.apply_migrations().unwrap();
        let root_id = db
            .add_root(NewRoot {
                path: content.to_string_lossy().into_owned(),
                display_name: "Content".into(),
            })
            .unwrap();
        let root = db.list_roots().unwrap().remove(0);
        scan_root(&mut db, &root).unwrap();
        let folder_id = db
            .get_folder_id_by_path(root_id, &content, &content.join("private"))
            .unwrap()
            .unwrap();
        let marker = crate::library_path::LibraryMarker {
            kind: Default::default(),
            format_version: 2,
            library_uuid: uuid::Uuid::now_v7().to_string(),
            root_uuid: uuid::Uuid::now_v7().to_string(),
            creation_txn_uuid: uuid::Uuid::now_v7().to_string(),
            state: crate::library_path::MarkerState::Committed,
        };
        fs::write(
            content.join("private/.mangoo-library"),
            serde_json::to_vec(&marker).unwrap(),
        )
        .unwrap();
        scan_folder_with_options(
            &mut db,
            &root,
            folder_id,
            &content.join("private"),
            ScanOptions::default(),
        )
        .unwrap();
        let active: i64 = db
            .connection_for_fsops()
            .query_row(
                "SELECT count(*) FROM folders WHERE id=?1 AND status='active'",
                [folder_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(active, 0);
        scan_root(&mut db, &root).unwrap();
        let active_files: i64 = db
            .connection_for_fsops()
            .query_row(
                "SELECT count(*) FROM files WHERE status='active'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            active_files, 2,
            "ordinary SQLite and malformed marker remain visible"
        );
        let events: i64 = db
            .connection_for_fsops()
            .query_row("SELECT count(*) FROM sync_events", [], |row| row.get(0))
            .unwrap();
        assert_eq!(events, 0, "storage pruning is local derived state");
        assert!(content.join("private/catalog.sqlite").exists());
    }

    #[test]
    fn scan_options_interactive_profile_uses_single_file_write_batch() {
        assert_eq!(ScanOptions::interactive().write_batch_size, 1);
    }

    #[test]
    fn scan_counts_direct_and_recursive_files_before_publishing_the_name_sorted_first_page() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("root");
        let child = dir.join("child");
        fs::create_dir_all(child.join("nested")).unwrap();
        fs::write(child.join("nested/alpha.png"), b"image").unwrap();
        fs::write(child.join("notes.txt"), b"text").unwrap();
        for number in 0..100 {
            fs::write(dir.join(format!("z{number:03}.jpg")), b"image").unwrap();
        }
        let mut db = Database::open(&temp.path().join("library.sqlite")).unwrap();
        db.apply_migrations().unwrap();
        let root_id = add_test_root(&db, &dir, "inventory");
        db.browse.set_watching(root_id, true);
        let child_id = db
            .ensure_folder_chain_for_path(root_id, &dir, &child)
            .unwrap();
        let root = test_root(&db, root_id);
        let reader = db.reopen().unwrap().unwrap();
        let mut counted = false;
        let mut first_page = false;
        let mut progress = |p: TaskScanProgress| {
            if !counted && p.items_total.is_some() {
                assert_eq!(p.files_seen, 0);
                assert_eq!(p.items_total, Some(104));
                let status = reader.browse.status(root_id, None, true);
                assert!(!status.counting);
                assert_eq!(status.file_count, Some(102));
                assert_eq!(
                    reader
                        .browse
                        .status(root_id, root.root_folder_id, false)
                        .file_count,
                    Some(100)
                );
                assert_eq!(
                    reader
                        .browse
                        .status(root_id, Some(child_id), false)
                        .file_count,
                    Some(1)
                );
                assert_eq!(
                    reader
                        .browse
                        .status(root_id, Some(child_id), true)
                        .file_count,
                    Some(2)
                );
                assert_eq!(test_root(&reader, root_id).file_count, 0);
                counted = true;
            }
            if p.files_seen == 17 {
                let page = reader
                    .list_media_page(MediaPageQuery {
                        root_id: Some(root_id),
                        folder_id: None,
                        include_descendants: true,
                        limit: 16,
                        offset: None,
                        cursor: None,
                        sort: "name_asc".to_string(),
                        kind: None,
                    })
                    .unwrap();
                assert_eq!(page.items.len(), 16);
                assert_eq!(page.items[0].name, "alpha.png");
                first_page = true;
            }
        };
        let summary = scan_root_with_progress(&mut db, &root, &mut progress).unwrap();
        assert!(counted && first_page);
        assert_eq!(summary.files_seen, 102);
        assert_eq!(test_root(&db, root_id).file_count, 102);
        let settled = reader.browse.status(root_id, None, true);
        assert!(!settled.counting);
        assert!(settled.file_count.is_none() && settled.revision > 0);
        assert!(
            reader
                .browse
                .status(root_id, Some(child_id), true)
                .covered_by_watch
        );
        db.browse.set_watching(root_id, false);
        assert!(
            !reader
                .browse
                .status(root_id, Some(child_id), true)
                .covered_by_watch
        );
    }

    #[test]
    fn large_tree_stages_only_the_first_page_even_when_names_arrive_in_reverse() {
        let mut files = OrderedFiles::default();
        for i in (0..inventory::MAX_STAGED_FILES + 100).rev() {
            files.stage((format!("{i:06}.jpg"), i % 3), None, true, false);
        }
        assert!(files.truncated);
        assert_eq!(files.entries.len(), FIRST_PAGE_FILES);
        for (i, (name, index)) in files.staged_keys().enumerate() {
            assert_eq!(name, format!("{i:06}.jpg"));
            assert_eq!(index, i % 3);
        }
    }

    #[test]
    fn network_inventory_replays_sorted_metadata_and_resumes_after_invalidation() {
        let mut files = OrderedFiles::default();
        for index in (0..inventory::MAX_STAGED_FILES + 50).rev() {
            let entry = (index % 3 != 0).then(|| EntryInfo {
                identity: format!("disk:{index}"),
                size: index as i64,
                mtime: 103,
                ctime: None,
                stamp: index.to_le_bytes().to_vec(),
            });
            files.stage(
                (format!("{:06}.jpg", index / 2), index % 2),
                entry,
                true,
                true,
            );
        }
        assert!(!files.truncated && files.entries.is_empty());
        let mut next: usize = 0;
        let count = files
            .publish(
                |_| Ok(Vec::new()),
                |position, name, directory, entry| {
                    assert_eq!(next, position);
                    if next == 257 {
                        return Ok(false);
                    }
                    assert_eq!(name, format!("{:06}.jpg", next / 2));
                    assert_eq!(directory, next % 2);
                    if next % 3 == 0 {
                        assert!(entry.is_none());
                    } else {
                        let info = entry.unwrap();
                        assert_eq!(info.identity, format!("disk:{next}"));
                        assert_eq!(
                            (info.size, info.mtime, info.ctime),
                            (next as i64, 103, None)
                        );
                        assert_eq!(info.stamp, next.to_le_bytes());
                    }
                    next += 1;
                    Ok(true)
                },
            )
            .unwrap();
        assert_eq!(count, 257);
        assert!(files.was_published(("000128.jpg".into(), 0)).unwrap());
        assert!(!files.was_published(("000128.jpg".into(), 1)).unwrap());
        assert!(!files.was_published(("000000.jpg".into(), 3)).unwrap());
    }

    #[test]
    fn network_inventory_prioritizes_a_later_window_once_and_keeps_name_ties_stable() {
        let mut files = OrderedFiles::default();
        let total = inventory::MAX_STAGED_FILES + 2;
        for i in (0..total).rev() {
            files.stage((format!("{:06}", i / 2), i % 2), None, true, true);
        }
        let mut requests = [30_001..30_004, 30_003..30_008]
            .into_iter()
            .chain((0..44).map(|i| 10_000 + 400 * i..10_400 + 400 * i));
        let mut order = Vec::new();
        let count = files
            .publish(
                |_| Ok(requests.next().into_iter().collect()),
                |position, name, directory, _| {
                    assert_eq!(name, format!("{:06}", position / 2));
                    assert_eq!(directory, position % 2);
                    order.push(position);
                    Ok(true)
                },
            )
            .unwrap();
        assert_eq!(count as usize, total);
        assert_eq!(&order[128..133], &[30_000, 30_001, 30_002, 30_003, 128]);
        assert!(order.iter().position(|&i| i == 27_599).unwrap() < 21_000);
        order.sort_unstable();
        assert!(order.into_iter().eq(0..total));
    }

    #[test]
    fn time_seek_skips_unrelated_name_ties_and_survives_inventory_invalidation() {
        let total = inventory::MAX_STAGED_FILES + 1024;
        let mut files = OrderedFiles::default();
        let key = |i: usize| (format!("{:06}", i / 1024), i % 1024);
        for i in 0..total {
            files.stage(
                key(i),
                Some(EntryInfo {
                    identity: format!("disk:{i}"),
                    size: 100,
                    mtime: (total - i) as i64,
                    ctime: None,
                    stamp: Vec::new(),
                }),
                true,
                true,
            );
        }
        let browse = BrowseActivity::default();
        let activity = browse.begin(1, 7, true);
        activity.finish_count(Some(total), true, [7; 1024]);
        let window = |offset, sort| {
            browse
                .inventory_window(1, Some(7), true, offset, 8, sort)
                .unwrap()
                .1
        };
        assert!(window(0, "mtime_asc").is_empty());
        let mut next_id = 0;
        let count = files
            .publish(
                |lookup| activity.take_requested_window(|| lookup.load_keys()),
                |position, _, _, _| {
                    if position == 129 {
                        return Ok(false);
                    }
                    next_id += 1;
                    browse.batch_published(1, &[position], &[next_id]);
                    Ok(true)
                },
            )
            .unwrap();
        assert_eq!(count, 137);
        assert_eq!(
            window(0, "mtime_asc"),
            (129..=136).rev().collect::<Vec<_>>()
        );
        assert_eq!(
            window(total - 1024, "name_asc"),
            (129..=136).collect::<Vec<_>>()
        );
        assert!(files.was_published(key(total - 1)).unwrap());
        assert!(!files.was_published(key(total - 9)).unwrap());
        assert!(files.was_published(key(128)).unwrap());
        assert!(!files.was_published(key(129)).unwrap());
    }

    #[test]
    fn inventory_batches_stay_interactive_for_pending_and_cached_windows() {
        let browse = BrowseActivity::default();
        let activity = browse.begin(1, 7, true);
        activity.count(7, None, 2);
        activity.finish_count(Some(2), true, [7]);
        let later = || std::time::Instant::now() + std::time::Duration::from_secs(4);
        assert!(activity.window_is_idle(later()));
        let window = || browse.inventory_window(1, None, true, 1, 1, "name_asc");
        assert_eq!(window(), Some((2, vec![])));
        assert!(!activity.window_is_idle(later()));
        assert_eq!(
            activity.take_requested_window(|| unreachable!()).unwrap(),
            [1..2]
        );
        browse.batch_published(1, &[1], &[17]);
        assert!(activity.window_is_idle(later()));
        assert_eq!(window(), Some((2, vec![17])));
        assert!(!activity.window_is_idle(std::time::Instant::now()));
        browse.watch_gap(1);
        assert!(!activity.window_is_idle(later()));
    }

    #[test]
    fn time_inventory_tracks_committed_ids_in_timestamp_ties() {
        let browse = BrowseActivity::default();
        let activity = browse.begin(1, 7, true);
        activity.count(7, None, 1);
        activity.count(8, Some(7), 3);
        activity.count(9, Some(8), 2);
        activity.finish_count(Some(6), true, [7, 8, 9]);
        assert!(browse.status(1, Some(7), true).ordered_inventory);
        assert!(browse.status(1, Some(7), false).ordered_inventory);
        assert!(browse.status(1, Some(8), true).ordered_inventory);
        assert!(!browse.status(1, Some(10), true).ordered_inventory);
        browse.batch_published(1, &[3, 0], &[1, 2]);
        let page = |sort| browse.inventory_window(1, Some(7), true, 0, 6, sort);
        assert_eq!(page("mtime_asc"), Some((6, Vec::new())));
        let ranges = activity
            .take_requested_window(|| {
                Ok(inventory::InventoryKeys {
                    times: vec![200, 200, 100, 100, 100, 200],
                    name_starts: vec![0, 1, 1, 3, 4, 5],
                    directories: vec![0, 1, 2, 1, 2, 1],
                })
            })
            .unwrap();
        assert_eq!(ranges, [1..3, 4..6]);
        assert_eq!(page("mtime_asc"), Some((6, vec![1])));
        let folder =
            |id, recursive, sort| browse.inventory_window(1, Some(id), recursive, 0, 6, sort);
        assert_eq!(folder(9, true, "mtime_asc"), Some((2, Vec::new())));
        assert_eq!(
            activity.take_requested_window(|| unreachable!()).unwrap(),
            [2..3, 4..5]
        );
        browse.batch_published(1, &[4, 5, 2, 1], &[3, 4, 5, 6]);
        assert_eq!(page("mtime_asc"), Some((6, vec![1, 3, 5, 2, 4, 6])));
        assert_eq!(page("mtime_desc"), Some((6, vec![6, 4, 2, 5, 3, 1])));
        assert_eq!(page("name_asc"), Some((6, vec![2, 5, 6, 1, 3, 4])));
        assert_eq!(folder(8, true, "name_asc"), Some((5, vec![5, 6, 1, 3, 4])));
        assert_eq!(
            folder(8, true, "mtime_desc"),
            Some((5, vec![6, 4, 5, 3, 1]))
        );
        assert_eq!(folder(8, false, "name_asc"), Some((3, vec![6, 1, 4])));
        assert_eq!(folder(7, false, "name_asc"), Some((1, vec![2])));
        assert_eq!(
            browse.inventory_window(1, Some(8), false, 1, 1, "name_desc"),
            Some((3, vec![1]))
        );
        assert_eq!(folder(10, true, "name_asc"), None);
        browse.watch_gap(1);
        assert!(!browse.status(1, Some(7), true).ordered_inventory);
        assert!(page("mtime_asc").is_none());
    }

    #[test]
    fn inventory_pages_are_scoped_and_expose_only_committed_rows() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        fs::write(dir.join("a.jpg"), b"1").unwrap();
        fs::write(dir.join("b.jpg"), b"2").unwrap();
        let mut db = Database::open_in_memory().unwrap();
        db.apply_migrations().unwrap();
        let root_id = add_test_root(&db, dir, "ordered");
        let root = test_root(&db, root_id);
        scan_root(&mut db, &root).unwrap();
        let scope = test_root(&db, root_id).root_folder_id.unwrap();
        let query = |offset, sort: &str| MediaPageQuery {
            root_id: Some(root_id),
            folder_id: Some(scope),
            include_descendants: true,
            offset: Some(offset),
            limit: 2,
            sort: sort.to_owned(),
            kind: None,
            cursor: None,
        };
        let normal = db.list_media_page(query(0, "name_asc")).unwrap();
        let activity = db.browse.begin(root_id, scope, true);
        activity.finish_count(Some(900_000), false, []);
        let page = db.list_media_window(query(0, "name_asc"), true).unwrap();
        assert!(page.items.is_empty());
        assert_eq!(page.total_count, Some(900_000));
        assert_eq!(
            db.list_media_window(query(0, "name_asc"), false)
                .unwrap()
                .total_count,
            Some(2)
        );
        assert_eq!(
            db.list_media_window(query(0, "mtime_asc"), true)
                .unwrap()
                .total_count,
            Some(2)
        );
        assert!(db
            .browse
            .inventory_window(root_id, Some(scope + 1), true, 0, 2, "name_asc")
            .is_none());
        assert!(db
            .list_media_window(query(500_000, "name_asc"), true)
            .unwrap()
            .items
            .is_empty());
        assert_eq!(
            activity.take_requested_window(|| unreachable!()).unwrap(),
            [500_000..500_002]
        );
        let ids = [normal.items[0].id, normal.items[1].id];
        db.browse
            .batch_published(root_id, &[500_000, 500_001], &ids);
        let page = db
            .list_media_window(query(500_000, "name_asc"), true)
            .unwrap();
        assert_eq!(page.items.iter().map(|i| i.id).collect::<Vec<_>>(), ids);
        assert_eq!(page.total_count, None);
        assert!(page.next_cursor.is_none());
        let descending = db
            .list_media_window(query(399_998, "name_desc"), true)
            .unwrap();
        assert_eq!(
            descending.items.iter().map(|i| i.id).collect::<Vec<_>>(),
            [ids[1], ids[0]]
        );
        db.browse.watch_gap(root_id);
        assert_eq!(
            db.list_media_window(query(0, "name_asc"), true)
                .unwrap()
                .total_count,
            Some(2)
        );
    }

    #[test]
    fn network_reader_preserves_breadth_first_order_and_drops_queued_reads() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let mut db = Database::open_in_memory().unwrap();
        let mut dirs = VecDeque::new();
        for i in 0..18 {
            let dir = root.join(i.to_string());
            fs::create_dir(&dir).unwrap();
            fs::write(dir.join("one.jpg"), b"1").unwrap();
            dirs.push_back(dir);
        }
        let source = crate::sync::file_policy::StorageSnapshotSource::default();
        db.attach_storage_snapshot(source.clone());
        let mut reader = reader::DirectoryReader::new(&db, root, true).unwrap();
        let private = dirs[0].join("store");
        fs::create_dir(&private).unwrap();
        source.publish(vec![private]);
        while dirs.len() > 3 {
            reader.prefetch(dirs.iter()).unwrap();
            let dir = dirs.pop_front().unwrap();
            let mut seen = Vec::new();
            reader
                .visit(root, &dir, |path, _| {
                    seen.push(path.to_owned());
                    Ok(())
                })
                .unwrap();
            assert_eq!(seen, vec![dir.join("one.jpg")]);
        }
        drop(reader);
    }

    #[test]
    fn watch_change_during_count_rechecks_the_directory_listing() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("root");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("old.png"), b"old").unwrap();
        let mut db = Database::open(&temp.path().join("library.sqlite")).unwrap();
        db.apply_migrations().unwrap();
        let root_id = add_test_root(&db, &dir, "inventory");
        let root = test_root(&db, root_id);
        let browse = db.browse.clone();
        let mut changed = false;
        let mut progress = |p: TaskScanProgress| {
            if !changed && p.items_total.is_some() {
                fs::rename(dir.join("old.png"), dir.join("new.png")).unwrap();
                browse.watch_changed(root_id, Some(&dir.join("old.png")));
                changed = true;
            }
        };
        let summary = scan_root_with_progress(&mut db, &root, &mut progress).unwrap();
        assert!(changed);
        assert_eq!(summary.files_seen, 1);
        assert_eq!(test_root(&db, root_id).file_count, 1);
    }

    #[test]
    fn scan_root_indexes_media_files_and_skips_non_media() {
        let temp_root = unique_temp_dir();
        fs::create_dir_all(temp_root.join("photos")).expect("create photos dir");
        fs::write(temp_root.join("photos").join("image.JPG"), b"fake jpg").expect("write image");
        fs::write(temp_root.join("clip.mp4"), b"fake mp4").expect("write video");
        fs::write(temp_root.join("notes.txt"), b"not media").expect("write notes");

        let mut database = Database::open_in_memory().expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = database
            .add_root(NewRoot {
                path: temp_root.to_string_lossy().to_string(),
                display_name: "scan-test".to_string(),
            })
            .expect("add root");
        let root = database
            .list_roots()
            .expect("list roots")
            .into_iter()
            .find(|item| item.id == root_id)
            .expect("find root");

        let summary = scan_root(&mut database, &root).expect("scan root");
        assert_eq!(summary.folders_seen, 2);
        assert_eq!(summary.media_files_seen, 2);
        assert_eq!(summary.files_seen, 3);
        assert_eq!(summary.skipped_files, 0);

        let page = database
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
        assert_eq!(page.items.len(), 3);

        fs::remove_dir_all(temp_root).expect("cleanup temp root");
    }

    #[test]
    fn scan_indexes_heif_as_an_image_through_the_shared_format_table() {
        // The real join for `.heif`. Scan is the production consumer of
        // `decode::formats::IMAGE_EXTENSIONS`, so this is where "is it in the
        // table" meets "does a real scan actually index it". The old private
        // per-file tables listed `.heic` but not `.heif`; this locks that drift
        // shut at the production entry point, which asserting on the constant
        // alone cannot do.
        //
        // Deliberately says nothing about decoding or thumbnails, so it holds
        // whether or not ffmpeg is installed.
        let temp_root = unique_temp_dir();
        fs::create_dir_all(&temp_root).expect("create temp root");
        // Uppercase on purpose: proves the lowercasing in `lowercase_extension`
        // is on the indexing path too.
        fs::write(temp_root.join("photo.HEIF"), b"fake heif").expect("write heif");

        let mut database = Database::open_in_memory().expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = database
            .add_root(NewRoot {
                path: temp_root.to_string_lossy().to_string(),
                display_name: "heif-scan-test".to_string(),
            })
            .expect("add root");
        let root = database
            .list_roots()
            .expect("list roots")
            .into_iter()
            .find(|item| item.id == root_id)
            .expect("find root");

        let summary = scan_root(&mut database, &root).expect("scan root");
        // Dropping `.heif` from IMAGE_EXTENSIONS flips these to 0 / 1.
        assert_eq!(summary.media_files_seen, 1);
        assert_eq!(summary.skipped_files, 0);

        let page = database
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
        assert_eq!(page.items[0].name, "photo.HEIF");
        assert_eq!(page.items[0].kind.as_deref(), Some("image"));

        fs::remove_dir_all(temp_root).expect("cleanup temp root");
    }

    #[test]
    fn scan_root_with_tiny_write_batch_preserves_summary_and_media_rows() {
        let temp_root = unique_temp_dir();
        fs::create_dir_all(temp_root.join("photos").join("raw")).expect("create photos dir");
        fs::write(temp_root.join("photos").join("image.JPG"), b"fake jpg").expect("write image");
        fs::write(
            temp_root.join("photos").join("raw").join("scan.png"),
            b"fake png",
        )
        .expect("write png");
        fs::write(temp_root.join("clip.mp4"), b"fake mp4").expect("write video");
        fs::write(temp_root.join("notes.txt"), b"not media").expect("write notes");

        let mut database = Database::open_in_memory().expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = database
            .add_root(NewRoot {
                path: temp_root.to_string_lossy().to_string(),
                display_name: "tiny-batch-scan-test".to_string(),
            })
            .expect("add root");
        let root = database
            .list_roots()
            .expect("list roots")
            .into_iter()
            .find(|item| item.id == root_id)
            .expect("find root");

        let summary = scan_root_with_options(
            &mut database,
            &root,
            ScanOptions {
                write_batch_size: 2,
                progress_callback: None,
                cancellation_callback: None,
                task_attempt_guard: None,
                root_binding_guard: None,
                writer: None,
                batch_observer: None,
            },
        )
        .expect("scan root");
        assert_eq!(summary.folders_seen, 3);
        assert_eq!(summary.media_files_seen, 3);
        assert_eq!(summary.files_seen, 4);
        assert_eq!(summary.skipped_files, 0);

        let root = database
            .get_root(root_id)
            .expect("get root")
            .expect("root exists");
        assert!(root.last_scan_at.is_some());

        let page = database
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
        assert_eq!(page.items.len(), 4);

        fs::remove_dir_all(temp_root).expect("cleanup temp root");
    }

    #[test]
    fn scan_root_places_nested_files_under_nested_folder_ids() {
        let temp_root = unique_temp_dir();
        fs::create_dir_all(temp_root.join("photos").join("raw")).expect("create raw dir");
        fs::write(
            temp_root.join("photos").join("raw").join("scan.png"),
            b"fake png",
        )
        .expect("write png");

        let mut database = Database::open_in_memory().expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_test_root(&database, &temp_root, "nested-folder-scan-test");
        let root = test_root(&database, root_id);

        scan_root(&mut database, &root).expect("scan root");

        let root = database
            .get_root(root_id)
            .expect("get root")
            .expect("root exists");
        let root_folder_id = root.root_folder_id.expect("root folder id");
        let photos_folder = only_child_named(&database, root_folder_id, "photos");
        let raw_folder = only_child_named(&database, photos_folder.id, "raw");
        let media = database
            .list_media_page(MediaPageQuery {
                root_id: Some(root_id),
                folder_id: Some(raw_folder.id),
                include_descendants: false,
                limit: 10,
                offset: None,
                cursor: None,
                sort: "name_asc".to_string(),
                kind: None,
            })
            .expect("list media");

        assert_eq!(media.items.len(), 1);
        assert_eq!(media.items[0].name, "scan.png");
        assert_eq!(media.items[0].folder_id, raw_folder.id);

        fs::remove_dir_all(temp_root).expect("cleanup temp root");
    }

    #[test]
    fn repeated_scan_root_does_not_duplicate_folder_file_or_media_rows() {
        let temp_root = unique_temp_dir();
        fs::create_dir_all(temp_root.join("photos").join("raw")).expect("create raw dir");
        fs::write(temp_root.join("clip.mp4"), b"fake mp4").expect("write mp4");
        fs::write(
            temp_root.join("photos").join("raw").join("scan.png"),
            b"fake png",
        )
        .expect("write png");

        let mut database = Database::open_in_memory().expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_test_root(&database, &temp_root, "repeat-scan-test");
        let root = test_root(&database, root_id);

        scan_root(&mut database, &root).expect("first scan");
        scan_root(&mut database, &root).expect("second scan");

        let root = database
            .get_root(root_id)
            .expect("get root")
            .expect("root exists");
        let root_folder_id = root.root_folder_id.expect("root folder id");
        let root_children = database
            .list_folder_children(root_folder_id)
            .expect("list root children");
        assert_eq!(root_children.len(), 1);
        let raw_children = database
            .list_folder_children(root_children[0].id)
            .expect("list photos children");
        assert_eq!(raw_children.len(), 1);

        let media = database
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
        assert_eq!(media.items.len(), 2);

        fs::remove_dir_all(temp_root).expect("cleanup temp root");
    }

    #[test]
    fn full_rescan_fingerprint_rename_reuses_asset_without_outbox_echo() {
        let temp_root = unique_temp_dir();
        fs::create_dir_all(&temp_root).unwrap();
        let old_path = temp_root.join("old.jpg");
        let new_path = temp_root.join("new.jpg");
        fs::write(&old_path, b"stable full scan fingerprint").unwrap();
        let mut database = Database::open_in_memory().unwrap();
        database.apply_migrations().unwrap();
        let root_id = add_test_root(&database, &temp_root, "scan-fingerprint-rename");
        let root = test_root(&database, root_id);
        scan_root(&mut database, &root).unwrap();
        let old_asset: Vec<u8> = database
            .connection_for_fsops()
            .query_row(
                "SELECT asset_uuid FROM files WHERE name='old.jpg'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        database.connection_for_fsops().execute(
            "UPDATE sync_local_file_identities SET file_identity=randomblob(16) WHERE asset_uuid=?1",
            [&old_asset],
        ).unwrap();
        fs::rename(&old_path, &new_path).unwrap();
        scan_root(&mut database, &root).unwrap();
        let (asset, active, total, outbox): (Vec<u8>, i64, i64, i64) = database.connection_for_fsops().query_row(
            "SELECT (SELECT asset_uuid FROM files WHERE name='new.jpg'),(SELECT COUNT(*) FROM files WHERE status='active'),(SELECT COUNT(*) FROM files),(SELECT COUNT(*) FROM sync_outbox)", [],
            |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)),
        ).unwrap();
        assert_eq!(asset, old_asset);
        assert_eq!((active, total, outbox), (1, 1, 0));
        fs::remove_dir_all(temp_root).unwrap();
    }

    #[test]
    fn completed_scan_marks_deleted_media_missing() {
        let temp_root = unique_temp_dir();
        fs::create_dir_all(&temp_root).expect("create root dir");
        fs::write(temp_root.join("keep.jpg"), b"keep").expect("write keep image");
        fs::write(temp_root.join("delete.jpg"), b"delete").expect("write delete image");

        let mut database = Database::open_in_memory().expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_test_root(&database, &temp_root, "scan-reconcile-delete-test");
        let root = test_root(&database, root_id);

        scan_root(&mut database, &root).expect("first scan");
        fs::remove_file(temp_root.join("delete.jpg")).expect("delete image");
        scan_root(&mut database, &root).expect("second scan");

        let media = database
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
        let names: Vec<&str> = media.items.iter().map(|item| item.name.as_str()).collect();
        assert_eq!(names, vec!["keep.jpg"]);

        fs::remove_dir_all(temp_root).expect("cleanup temp root");
    }

    #[test]
    fn completed_scan_marks_moved_out_media_missing() {
        let temp_root = unique_temp_dir();
        let outside_dir = unique_temp_dir();
        fs::create_dir_all(&temp_root).expect("create root dir");
        fs::create_dir_all(&outside_dir).expect("create outside dir");
        fs::write(temp_root.join("move-out.jpg"), b"move").expect("write image");

        let mut database = Database::open_in_memory().expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_test_root(&database, &temp_root, "scan-reconcile-move-out-test");
        let root = test_root(&database, root_id);

        scan_root(&mut database, &root).expect("first scan");
        fs::rename(
            temp_root.join("move-out.jpg"),
            outside_dir.join("move-out.jpg"),
        )
        .expect("move image outside root");
        scan_root(&mut database, &root).expect("second scan");

        let media = database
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

        fs::remove_dir_all(temp_root).expect("cleanup temp root");
        fs::remove_dir_all(outside_dir).expect("cleanup outside dir");
    }

    #[test]
    fn completed_scan_removes_thumb_blob_for_missing_media() {
        let temp_root = unique_temp_dir();
        fs::create_dir_all(&temp_root).expect("create root dir");
        let delete_path = temp_root.join("delete.jpg");
        write_test_image(&delete_path, 800, 400);

        let mut database = Database::open_in_memory().expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_test_root(&database, &temp_root, "scan-reconcile-delete-blob-test");
        let root = test_root(&database, root_id);

        scan_root(&mut database, &root).expect("first scan");
        let media = single_media(&database, root_id);
        let source_fingerprint = database
            .get_thumbnail_source(media.id)
            .expect("get source")
            .expect("source exists")
            .source_fingerprint(crate::thumbnails::GRID_320_PROFILE);
        database
            .upsert_thumbnail_state(crate::db::ThumbnailStateUpsert {
                file_id: media.id,
                profile: crate::thumbnails::GRID_320_PROFILE.to_string(),
                state: "ready".to_string(),
                cache_key: None,
                width: Some(320),
                height: Some(160),
                byte_size: Some(42),
                error: None,
                source_fingerprint: Some(source_fingerprint),
            })
            .expect("seed ready thumbnail");
        database
            .upsert_thumb_blob(crate::db::ThumbBlobRecord {
                file_id: media.id,
                profile: crate::thumbnails::GRID_320_PROFILE.to_string(),
                data: vec![1, 2, 3, 4],
                width: 320,
                height: 160,
                byte_size: 4,
                output_format: crate::thumbnails::GENERATED_FORMAT.to_string(),
                created_at: 1,
                updated_at: 1,
            })
            .expect("seed thumb blob");

        fs::remove_file(delete_path).expect("delete image");
        scan_root(&mut database, &root).expect("second scan");

        assert!(database
            .get_thumb_blob(media.id, crate::thumbnails::GRID_320_PROFILE)
            .expect("get thumb blob")
            .is_none());

        fs::remove_dir_all(temp_root).expect("cleanup temp root");
    }

    #[test]
    fn folder_boundaries_do_not_flush_pending_files_before_batch_threshold() {
        use std::cell::RefCell;
        use std::rc::Rc;

        let temp_root = unique_temp_dir();
        fs::create_dir_all(temp_root.join("after-file")).expect("create after-file dir");
        fs::create_dir_all(temp_root.join("after-file-2")).expect("create after-file-2 dir");
        fs::write(temp_root.join("a.mp4"), b"fake mp4").expect("write first video");
        fs::write(temp_root.join("b.mp4"), b"fake mp4").expect("write second video");
        let observed = Rc::new(RefCell::new(Vec::new()));

        let mut database = Database::open_in_memory().expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_test_root(&database, &temp_root, "batch-boundary-scan-test");
        let root = test_root(&database, root_id);

        let observed_batches = Rc::clone(&observed);
        scan_root_with_options(
            &mut database,
            &root,
            ScanOptions {
                write_batch_size: 10,
                progress_callback: None,
                cancellation_callback: None,
                task_attempt_guard: None,
                root_binding_guard: None,
                writer: None,
                batch_observer: Some(Rc::new(move |stats| {
                    observed_batches.borrow_mut().push(stats);
                })),
            },
        )
        .expect("scan root");

        let file_commit_sizes: Vec<usize> = observed
            .borrow()
            .iter()
            .filter_map(|stats| (stats.files > 0).then_some(stats.files))
            .collect();
        assert_eq!(file_commit_sizes, vec![2]);

        fs::remove_dir_all(temp_root).expect("cleanup temp root");
    }

    #[test]
    fn scan_root_stops_before_writing_next_batch_when_root_is_disabled() {
        let temp_root = unique_temp_dir();
        fs::create_dir_all(&temp_root).expect("create root dir");
        fs::write(temp_root.join("a.jpg"), b"fake jpg").expect("write first image");
        fs::write(temp_root.join("b.jpg"), b"fake jpg").expect("write second image");
        fs::write(temp_root.join("c.jpg"), b"fake jpg").expect("write third image");

        let db_dir = unique_temp_dir();
        fs::create_dir_all(&db_dir).expect("create db dir");
        let db_path = db_dir.join("scan-cancel.sqlite");
        let mut database = Database::open(&db_path).expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_test_root(&database, &temp_root, "disable-during-scan-test");
        let root = test_root(&database, root_id);

        let disable_db_path = db_path.clone();
        let mut disabled = false;
        let mut progress_callback = move |progress: TaskScanProgress| {
            if !disabled && progress.media_files_seen >= 1 {
                let disable_database = Database::open(&disable_db_path).expect("open disable db");
                disable_database
                    .disable_root(root_id)
                    .expect("disable root");
                disabled = true;
            }
        };

        let error = scan_root_with_options(
            &mut database,
            &root,
            ScanOptions {
                write_batch_size: 2,
                progress_callback: Some(&mut progress_callback),
                cancellation_callback: None,
                task_attempt_guard: None,
                root_binding_guard: None,
                writer: None,
                batch_observer: None,
            },
        )
        .expect_err("disabled root should stop scan");
        assert!(error.to_string().contains("disabled"));

        let media = database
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

        fs::remove_dir_all(temp_root).expect("cleanup temp root");
        let _ = fs::remove_dir_all(db_dir);
    }

    #[test]
    fn guarded_scan_completion_does_not_reconcile_when_task_attempt_is_superseded() {
        // Regression for Blocker 2: a guarded scan whose task attempt has
        // been superseded must not finish reconciliation. It must error out
        // (the existing batch guard rejects writes against a stale attempt,
        // and the new task-attempt-guarded reconciliation refuses to run
        // against a stale attempt), and it must leave the new (retried)
        // attempt and root state untouched: the root is not marked scanned
        // and the retried attempt remains pending.
        let temp_root = unique_temp_dir();
        fs::create_dir_all(&temp_root).expect("create root dir");
        fs::write(temp_root.join("a.jpg"), b"fake jpg").expect("write image a");
        fs::write(temp_root.join("b.jpg"), b"fake jpg").expect("write image b");

        let mut database = Database::open_in_memory().expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_test_root(&database, &temp_root, "stale-attempt-scan-test");
        let root = test_root(&database, root_id);

        // Persist a task and mark its first attempt running. The scan code
        // expects the task to already be running before a guarded scan.
        let task_id = database
            .create_root_scan_task(root_id)
            .expect("create root scan task");
        let old_attempt = database
            .get_task(task_id)
            .expect("get task")
            .expect("task exists")
            .attempt_generation;
        database
            .mark_task_running_for_attempt(task_id, old_attempt)
            .expect("mark running");

        // Supersede the attempt before the scan starts: cancel + retry
        // bumps the attempt generation, so the in-flight scan is now stale.
        database.cancel_task(task_id).expect("cancel task");
        database.retry_task(task_id).expect("retry task");

        let error = scan_root_with_options(
            &mut database,
            &root,
            ScanOptions {
                write_batch_size: DEFAULT_SCAN_WRITE_BATCH_SIZE,
                progress_callback: None,
                cancellation_callback: None,
                task_attempt_guard: Some(TaskAttemptGuard {
                    task_id,
                    attempt_generation: old_attempt,
                }),
                root_binding_guard: None,
                writer: None,
                batch_observer: None,
            },
        )
        .expect_err("stale attempt scan must not succeed");
        let message = error.to_string();
        assert!(
            message.contains("attempt") || message.contains("superseded"),
            "unexpected error message: {message}"
        );

        // The retried (current) attempt remains pending and unmodified.
        let task = database
            .get_task(task_id)
            .expect("get task")
            .expect("task exists");
        assert_eq!(task.status, "pending");
        assert!(task.attempt_generation > old_attempt);

        // The root must not have been marked scanned by the stale path.
        let root = database.get_root(root_id).expect("get root").expect("root");
        assert_eq!(root.last_scan_at, None);

        fs::remove_dir_all(temp_root).expect("cleanup temp root");
    }

    #[test]
    fn scan_root_checks_cancellation_before_flushing_pending_files() {
        use std::cell::Cell;
        use std::rc::Rc;

        let temp_root = unique_temp_dir();
        fs::create_dir_all(&temp_root).expect("create root dir");
        fs::write(temp_root.join("a.jpg"), b"fake jpg").expect("write first image");
        fs::write(temp_root.join("b.jpg"), b"fake jpg").expect("write second image");
        fs::write(temp_root.join("c.jpg"), b"fake jpg").expect("write third image");

        let mut database = Database::open_in_memory().expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_test_root(&database, &temp_root, "cancel-callback-scan-test");
        let root = test_root(&database, root_id);

        let cancel_requested = Rc::new(Cell::new(false));
        let progress_cancel_requested = Rc::clone(&cancel_requested);
        let mut progress_callback = |progress: TaskScanProgress| {
            if progress.media_files_seen >= 1 {
                progress_cancel_requested.set(true);
            }
        };
        let callback_cancel_requested = Rc::clone(&cancel_requested);
        let mut cancellation_callback = || {
            if callback_cancel_requested.get() {
                return Err(anyhow::anyhow!("task cancelled: test"));
            }
            Ok(())
        };

        let error = scan_root_with_options(
            &mut database,
            &root,
            ScanOptions {
                write_batch_size: 10,
                progress_callback: Some(&mut progress_callback),
                cancellation_callback: Some(&mut cancellation_callback),
                task_attempt_guard: None,
                root_binding_guard: None,
                writer: None,
                batch_observer: None,
            },
        )
        .expect_err("cancelled task should stop scan");
        assert!(error.to_string().contains("cancelled"));
        let status = database.browse.status(root_id, None, true);
        assert!(!status.counting && status.file_count.is_none());

        let media = database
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

        let root = database.get_root(root_id).expect("get root").expect("root");
        assert_eq!(root.last_scan_at, None);

        fs::remove_dir_all(temp_root).expect("cleanup temp root");
    }

    #[test]
    fn scan_root_leaves_image_dimensions_pending_for_later_metadata_work() {
        let temp_root = unique_temp_dir();
        fs::create_dir_all(&temp_root).expect("create root dir");
        let image_path = temp_root.join("photo.png");
        let buffer = image::ImageBuffer::from_fn(800u32, 600u32, |x, y| {
            image::Rgb([(x % 255) as u8, (y % 255) as u8, 0])
        });
        image::DynamicImage::ImageRgb8(buffer)
            .save(&image_path)
            .expect("write 800x600 png");

        let mut database = Database::open_in_memory().expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_test_root(&database, &temp_root, "scan-metadata-pending-test");
        let root = test_root(&database, root_id);

        scan_root(&mut database, &root).expect("scan root");

        let media = database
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
        assert_eq!(media.items.len(), 1);
        let entry = &media.items[0];
        assert_eq!(entry.name, "photo.png");
        assert_eq!(entry.width, None);
        assert_eq!(entry.height, None);

        let source = database
            .get_thumbnail_source(entry.id)
            .expect("get source")
            .expect("source exists");
        assert_eq!(source.metadata_status.as_deref(), Some("pending"));

        fs::remove_dir_all(temp_root).expect("cleanup temp root");
    }

    #[test]
    fn scan_root_does_not_generate_preview_placeholder_inline() {
        let temp_root = unique_temp_dir();
        fs::create_dir_all(&temp_root).expect("create media root");
        write_test_image(&temp_root.join("image.jpg"), 800, 400);

        let mut database = Database::open_in_memory().expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_test_root(&database, &temp_root, "disclosure-scan");
        let root = database
            .get_root(root_id)
            .expect("get root")
            .expect("root exists");

        scan_root(&mut database, &root).expect("scan root");

        let media = single_media(&database, root_id);
        assert!(media.preview_placeholder.is_none());
        let source = database
            .get_thumbnail_source(media.id)
            .expect("get source")
            .expect("source exists");
        assert_eq!(source.metadata_status.as_deref(), Some("pending"));

        fs::remove_dir_all(temp_root).expect("cleanup temp root");
    }

    #[test]
    fn scan_root_preserves_metadata_and_placeholder_for_unchanged_files() {
        let temp_root = unique_temp_dir();
        fs::create_dir_all(&temp_root).expect("create media root");
        write_test_image(&temp_root.join("image.jpg"), 800, 400);

        let mut database = Database::open_in_memory().expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_test_root(&database, &temp_root, "unchanged-rescan");
        let root = test_root(&database, root_id);

        scan_root(&mut database, &root).expect("initial scan");
        let media = single_media(&database, root_id);
        database
            .update_media_dimensions(media.id, 800, 400)
            .expect("seed dimensions");
        database
            .update_media_preview_placeholder(media.id, b"cached-preview", "image/webp")
            .expect("seed placeholder");

        scan_root(&mut database, &root).expect("unchanged rescan");

        let media = single_media(&database, root_id);
        assert_eq!(media.width, Some(800));
        assert_eq!(media.height, Some(400));
        assert_eq!(
            media.preview_placeholder.as_deref(),
            Some(&b"cached-preview"[..])
        );
        assert_eq!(
            media.preview_placeholder_format.as_deref(),
            Some("image/webp")
        );
        let source = database
            .get_thumbnail_source(media.id)
            .expect("get source")
            .expect("source exists");
        assert_eq!(source.metadata_status.as_deref(), Some("ready"));

        fs::remove_dir_all(temp_root).expect("cleanup temp root");
    }

    #[test]
    fn scan_folder_preserves_ready_thumbnail_for_unchanged_files() {
        let temp_root = unique_temp_dir();
        let folder_path = temp_root.join("selected");
        fs::create_dir_all(&folder_path).expect("create selected folder");
        let image_path = folder_path.join("image.jpg");
        write_test_image(&image_path, 800, 400);

        let mut database = Database::open_in_memory().expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_test_root(&database, &temp_root, "unchanged-folder-thumb");
        let root = test_root(&database, root_id);

        scan_root(&mut database, &root).expect("initial scan");
        let root_record = database
            .get_root(root_id)
            .expect("get root")
            .expect("root exists");
        let root_folder_id = root_record.root_folder_id.expect("root folder id");
        let selected_folder = only_child_named(&database, root_folder_id, "selected");
        let media = database
            .list_media_page(MediaPageQuery {
                root_id: Some(root_id),
                folder_id: Some(selected_folder.id),
                include_descendants: false,
                limit: 10,
                offset: None,
                cursor: None,
                sort: "name_asc".to_string(),
                kind: None,
            })
            .expect("list selected media");
        let file_id = media.items[0].id;
        let source_fingerprint = database
            .get_thumbnail_source(file_id)
            .expect("get thumbnail source")
            .expect("thumbnail source exists")
            .source_fingerprint(crate::thumbnails::GRID_320_PROFILE);
        database
            .upsert_thumbnail_state(crate::db::ThumbnailStateUpsert {
                file_id,
                profile: crate::thumbnails::GRID_320_PROFILE.to_string(),
                state: "ready".to_string(),
                cache_key: None,
                width: Some(320),
                height: Some(160),
                byte_size: Some(42),
                error: None,
                source_fingerprint: Some(source_fingerprint),
            })
            .expect("seed ready thumbnail");

        scan_folder_with_options(
            &mut database,
            &root,
            selected_folder.id,
            &folder_path,
            ScanOptions::interactive(),
        )
        .expect("interactive folder rescan");

        let thumbnail = database
            .get_thumbnail(file_id, crate::thumbnails::GRID_320_PROFILE)
            .expect("get thumbnail")
            .expect("thumbnail exists");
        assert_eq!(thumbnail.state, "ready");
        let before = database.get_media(file_id).unwrap().unwrap();
        assert_eq!(before.content_version, media.items[0].content_version);
        let mtime = fs::metadata(&image_path).unwrap().modified().unwrap();
        let mut bytes = fs::read(&image_path).unwrap();
        bytes[0] ^= 1;
        fs::write(&image_path, bytes).unwrap();
        fs::File::options()
            .write(true)
            .open(&image_path)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
        scan_root(&mut database, &root_record).unwrap();
        let after = database.get_media(file_id).unwrap().unwrap();
        assert_eq!((before.size, before.mtime), (after.size, after.mtime));
        assert_ne!(before.content_version, after.content_version);
        let reset = database
            .get_thumbnail(file_id, crate::thumbnails::GRID_320_PROFILE)
            .unwrap()
            .unwrap();
        assert_eq!(reset.state, "pending");
        assert!(reset.source_fingerprint.is_none());
        let cached: bool = database
            .connection_for_fsops()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM thumbs WHERE file_id=?1)",
                [file_id],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!cached);
        fs::remove_dir_all(temp_root).expect("cleanup temp root");
    }

    #[test]
    fn scan_root_resets_metadata_and_placeholder_when_file_identity_changes() {
        let temp_root = unique_temp_dir();
        fs::create_dir_all(&temp_root).expect("create media root");
        let image_path = temp_root.join("image.jpg");
        write_test_image(&image_path, 800, 400);

        let mut database = Database::open_in_memory().expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_test_root(&database, &temp_root, "changed-rescan");
        let root = test_root(&database, root_id);

        scan_root(&mut database, &root).expect("initial scan");
        let media = single_media(&database, root_id);
        database
            .update_media_dimensions(media.id, 800, 400)
            .expect("seed dimensions");
        database
            .update_media_preview_placeholder(media.id, b"cached-preview", "image/webp")
            .expect("seed placeholder");

        fs::write(&image_path, b"changed image bytes").expect("change file identity");
        scan_root(&mut database, &root).expect("changed rescan");

        let media = single_media(&database, root_id);
        assert_eq!(media.width, None);
        assert_eq!(media.height, None);
        assert!(media.preview_placeholder.is_none());
        let source = database
            .get_thumbnail_source(media.id)
            .expect("get source")
            .expect("source exists");
        assert_eq!(source.metadata_status.as_deref(), Some("pending"));

        fs::remove_dir_all(temp_root).expect("cleanup temp root");
    }

    #[test]
    fn scan_root_keeps_broken_image_metadata_pending() {
        let temp_root = unique_temp_dir();
        fs::create_dir_all(&temp_root).expect("create root dir");
        fs::write(temp_root.join("broken.png"), b"").expect("write broken png");

        let mut database = Database::open_in_memory().expect("open database");
        database.apply_migrations().expect("apply migrations");
        let root_id = add_test_root(&database, &temp_root, "scan-dimension-probe-error-test");
        let root = test_root(&database, root_id);

        scan_root(&mut database, &root).expect("scan root succeeds despite probe failure");

        let media = database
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
        assert_eq!(media.items.len(), 1);
        let entry = &media.items[0];
        assert_eq!(entry.width, None);
        assert_eq!(entry.height, None);
        let source = database
            .get_thumbnail_source(entry.id)
            .expect("get source")
            .expect("source exists");
        assert_eq!(source.metadata_status.as_deref(), Some("pending"));

        fs::remove_dir_all(temp_root).expect("cleanup temp root");
    }

    /// Drive the real scan leaf with the writer path (`Some(writer)`), so
    /// batch commits are routed through the single writer actor exactly as
    /// production does. Runs on a blocking thread (as the real worker does),
    /// because `write_blocking` cannot block a runtime worker thread. Returns
    /// the owned worker connection so the caller can read it back.
    async fn scan_root_via_writer_for_test(
        mut worker_database: Database,
        writer: crate::db::DbWriter,
        root: RootRecord,
    ) -> (Database, anyhow::Result<ScanSummary>) {
        tokio::task::spawn_blocking(move || {
            let result = scan_root_with_options(
                &mut worker_database,
                &root,
                ScanOptions {
                    write_batch_size: 2,
                    progress_callback: None,
                    cancellation_callback: None,
                    task_attempt_guard: None,
                    root_binding_guard: None,
                    writer: Some(writer),
                    batch_observer: None,
                },
            );
            (worker_database, result)
        })
        .await
        .expect("join scan blocking task")
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn all_file_scan_generation_and_batches_use_only_the_writer() {
        let temporary = tempfile::tempdir().unwrap();
        let root_path = temporary.path().join("files");
        fs::create_dir(&root_path).unwrap();
        fs::write(root_path.join("README"), b"ordinary file").unwrap();
        let seed = Database::open(temporary.path().join("catalog.sqlite")).unwrap();
        seed.apply_migrations().unwrap();
        let root_id = add_test_root(&seed, &root_path, "writer-only-scan");
        let root = test_root(&seed, root_id);
        let reader = seed.reopen().unwrap().unwrap();
        // The worker may read freely but cannot acquire the WAL write lock.
        // This catches scan-generation writes before the first routed batch.
        reader
            .connection_for_fsops()
            .pragma_update(None, "query_only", true)
            .unwrap();
        let writer = crate::db::DbWriter::spawn(seed);
        let (reader, result) = scan_root_via_writer_for_test(reader, writer.clone(), root).await;
        let summary = result.unwrap();
        assert_eq!((summary.files_seen, summary.media_files_seen), (1, 0));
        assert_eq!(reader.get_root(root_id).unwrap().unwrap().file_count, 1);
        drop(reader);
        writer.shutdown().await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn scan_commits_through_writer_keep_wal_bounded() {
        use crate::db::DbWriter;

        let media_root = unique_temp_dir();
        fs::create_dir_all(&media_root).expect("create media root");
        for index in 0..40 {
            fs::write(media_root.join(format!("image_{index}.jpg")), b"fake jpg")
                .expect("write image");
        }

        let dir = unique_temp_dir();
        fs::create_dir_all(&dir).expect("create db dir");
        let db_path = dir.join("scan-writer.sqlite");
        let seed = Database::open(&db_path).expect("open");
        seed.apply_migrations().expect("migrate");
        let root_id = add_test_root(&seed, &media_root, "scan-writer-test");
        let root = test_root(&seed, root_id);

        let worker_database = seed.reopen().expect("reopen").expect("worker conn");
        let writer = DbWriter::spawn(seed);

        // Scan routed through the writer (the code path under test).
        let (worker_database, result) =
            scan_root_via_writer_for_test(worker_database, writer, root).await;
        result.expect("scan via writer");

        // The worker connection's WAL is bounded (writer checkpointed it).
        assert!(
            worker_database.wal_size_bytes() < 64 * 1024 * 1024,
            "scan WAL must stay bounded, got {}",
            worker_database.wal_size_bytes()
        );

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&media_root);
    }

    /// Drive `scan_folder_with_options` (the interactive-folder-scan leaf)
    /// with `Some(writer)`, mirroring `scan_root_via_writer_for_test` above.
    /// Before this task, `scan_folder_with_options` called
    /// `ensure_folder_chain_for_path` directly on the caller's connection
    /// regardless of `options.writer`; this proves the writer-routed branch
    /// (which production's `run_task` exercises via `interactive_scan_options`
    /// feeding a real `DbWriter`) resolves the folder and completes the scan.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn scan_folder_routes_folder_chain_through_writer() {
        use crate::db::DbWriter;

        let temp_root = unique_temp_dir();
        let folder_path = temp_root.join("selected");
        fs::create_dir_all(&folder_path).expect("create selected folder");
        fs::write(folder_path.join("image.jpg"), b"fake jpg").expect("write image");

        let dir = unique_temp_dir();
        fs::create_dir_all(&dir).expect("create db dir");
        let db_path = dir.join("scan-folder-writer.sqlite");
        let seed = Database::open(&db_path).expect("open");
        seed.apply_migrations().expect("migrate");
        let root_id = add_test_root(&seed, &temp_root, "scan-folder-writer-test");
        let root = test_root(&seed, root_id);

        // Resolve the selected folder id up front on a throwaway connection,
        // mirroring how the API resolves `folder_id` before enqueuing an
        // interactive folder scan task.
        let folder_id = seed
            .ensure_folder_chain_for_path(root_id, &temp_root, &folder_path)
            .expect("resolve selected folder id");

        let worker_database = seed.reopen().expect("reopen").expect("worker conn");
        let writer = DbWriter::spawn(seed);

        let writer_for_task = writer.clone();
        let (worker_database, result) = tokio::task::spawn_blocking(move || {
            let mut worker_database = worker_database;
            let result = scan_folder_with_options(
                &mut worker_database,
                &root,
                folder_id,
                &folder_path,
                ScanOptions {
                    writer: Some(writer_for_task),
                    ..ScanOptions::interactive()
                },
            );
            (worker_database, result)
        })
        .await
        .expect("join scan_folder blocking task");
        result.expect("interactive folder scan via writer");

        assert!(
            worker_database.wal_size_bytes() < 64 * 1024 * 1024,
            "scan_folder WAL must stay bounded, got {}",
            worker_database.wal_size_bytes()
        );

        let media = single_media(&worker_database, root_id);
        assert_eq!(media.name, "image.jpg");

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&temp_root);
    }

    fn single_media(database: &Database, root_id: i64) -> crate::db::MediaRecord {
        let media = database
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
        assert_eq!(media.items.len(), 1);
        media.items.into_iter().next().expect("media exists")
    }

    fn add_test_root(database: &Database, temp_root: &Path, display_name: &str) -> i64 {
        database
            .add_root(NewRoot {
                path: temp_root.to_string_lossy().to_string(),
                display_name: display_name.to_string(),
            })
            .expect("add root")
    }

    fn test_root(database: &Database, root_id: i64) -> RootRecord {
        database
            .list_roots()
            .expect("list roots")
            .into_iter()
            .find(|item| item.id == root_id)
            .expect("find root")
    }

    fn only_child_named(
        database: &Database,
        folder_id: i64,
        name: &str,
    ) -> crate::db::FolderRecord {
        let children = database
            .list_folder_children(folder_id)
            .expect("list folder children");
        children
            .into_iter()
            .find(|folder| folder.name == name)
            .unwrap_or_else(|| panic!("missing child folder {name} under {folder_id}"))
    }

    fn unique_temp_dir() -> PathBuf {
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

        std::env::temp_dir().join(format!(
            "mangoo_scan_test_{}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system time")
                .as_nanos(),
            COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ))
    }

    fn write_test_image(path: &Path, width: u32, height: u32) {
        let buffer = image::ImageBuffer::from_fn(width, height, |x, y| {
            image::Rgb([(x % 255) as u8, (y % 255) as u8, 32])
        });
        image::DynamicImage::ImageRgb8(buffer)
            .save(path)
            .expect("write test image");
    }
    fn enroll_all_file_root(database: &Database, path: &Path) -> RootRecord {
        let library = uuid::Uuid::now_v7();
        let root_uuid = uuid::Uuid::now_v7();
        database
            .ensure_selected_sync_root(
                library,
                root_uuid,
                uuid::Uuid::now_v7(),
                uuid::Uuid::now_v7(),
                &path.to_string_lossy(),
                "Files",
                "Files",
                [7; 32],
                uuid::Uuid::now_v7(),
                uuid::Uuid::now_v7(),
                uuid::Uuid::now_v7(),
                1,
                "active",
                1,
                false,
            )
            .unwrap();
        database
            .list_roots()
            .unwrap()
            .into_iter()
            .find(|r| r.path == path.to_string_lossy())
            .unwrap()
    }

    #[test]
    fn rename_preserves_identity_when_length_and_path_suffix_match() {
        let temp = tempfile::tempdir().unwrap();
        let suffix = "shared-suffix-longer-than-thirty-two-bytes.bin";
        let before = temp.path().join(format!("a-{suffix}"));
        let after = temp.path().join(format!("b-{suffix}"));
        fs::write(&before, b"unchanged").unwrap();
        let mut database = Database::open_in_memory().unwrap();
        database.apply_migrations().unwrap();
        let root = enroll_all_file_root(&database, temp.path());
        scan_root(&mut database, &root).unwrap();
        let identity = |database: &Database| {
            database
                .connection_for_fsops()
                .query_row(
                    "SELECT asset_uuid FROM files WHERE status='active'",
                    [],
                    |row| row.get::<_, Vec<u8>>(0),
                )
                .unwrap()
        };
        let id = identity(&database);
        fs::rename(&before, &after).unwrap();
        scan_root(&mut database, &root).unwrap();
        assert_eq!(identity(&database), id);
        let stored: String = database
            .connection_for_fsops()
            .query_row(
                "SELECT last_path FROM sync_local_file_identities WHERE asset_uuid=?1",
                [&id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(Path::new(&stored), after);
    }

    #[test]
    fn all_file_scan_does_not_reuse_one_absent_identity_twice_in_a_batch() {
        let temp = unique_temp_dir();
        fs::create_dir_all(&temp).unwrap();
        fs::write(temp.join("before.bin"), b"shared bytes").unwrap();
        let mut database = Database::open_in_memory().unwrap();
        database.apply_migrations().unwrap();
        let root = enroll_all_file_root(&database, &temp);
        scan_root(&mut database, &root).unwrap();
        let original: Vec<u8> = database
            .connection_for_fsops()
            .query_row("SELECT asset_uuid FROM files", [], |row| row.get(0))
            .unwrap();

        fs::rename(temp.join("before.bin"), temp.join("after.bin")).unwrap();
        fs::hard_link(temp.join("after.bin"), temp.join("linked.bin")).unwrap();
        scan_root(&mut database, &root).unwrap();
        let observed = database
            .connection_for_fsops()
            .prepare("SELECT name,asset_uuid FROM files WHERE status='active' ORDER BY name")
            .unwrap()
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Vec<u8>>(1)?))
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(observed.len(), 2, "each live hardlink must keep a file row");
        assert_eq!(observed[0].0, "after.bin");
        assert_eq!(observed[1].0, "linked.bin");
        assert_ne!(observed[0].1, observed[1].1);
        assert_eq!(
            observed
                .iter()
                .filter(|(_, asset)| *asset == original)
                .count(),
            1
        );
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn all_file_scan_preserves_rename_beyond_three_live_hardlinks() {
        let temp = unique_temp_dir();
        fs::create_dir_all(&temp).unwrap();
        fs::write(temp.join("entry-0.bin"), b"shared bytes").unwrap();
        for index in 1..4 {
            fs::hard_link(
                temp.join("entry-0.bin"),
                temp.join(format!("entry-{index}.bin")),
            )
            .unwrap();
        }
        let mut database = Database::open_in_memory().unwrap();
        database.apply_migrations().unwrap();
        let root = enroll_all_file_root(&database, &temp);
        scan_root(&mut database, &root).unwrap();
        let (name, original): (String, Vec<u8>) = database.connection_for_fsops().query_row(
            "SELECT f.name,f.asset_uuid FROM sync_local_file_identities i JOIN files f ON f.asset_uuid=i.asset_uuid ORDER BY i.rowid DESC LIMIT 1",
            [], |row| Ok((row.get(0)?,row.get(1)?)),
        ).unwrap();
        fs::rename(temp.join(name), temp.join("renamed.bin")).unwrap();
        scan_root(&mut database, &root).unwrap();
        let renamed: Vec<u8> = database
            .connection_for_fsops()
            .query_row(
                "SELECT asset_uuid FROM files WHERE name='renamed.bin' AND status='active'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(renamed, original);
        let count: i64 = database
            .connection_for_fsops()
            .query_row(
                "SELECT COUNT(DISTINCT asset_uuid) FROM files WHERE status='active'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 4);
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn all_file_scan_does_not_infer_unique_fingerprint_from_three_row_prefix() {
        let temp = unique_temp_dir();
        fs::create_dir_all(&temp).unwrap();
        for index in 0..4 {
            fs::write(temp.join(format!("entry-{index}.bin")), b"same bytes").unwrap();
        }
        let mut database = Database::open_in_memory().unwrap();
        database.apply_migrations().unwrap();
        let root = enroll_all_file_root(&database, &temp);
        scan_root(&mut database, &root).unwrap();
        let previous = database.connection_for_fsops().prepare(
            "SELECT f.name,f.asset_uuid FROM sync_local_file_identities i JOIN files f ON f.asset_uuid=i.asset_uuid ORDER BY i.rowid",
        ).unwrap().query_map([], |row| Ok((row.get::<_,String>(0)?,row.get::<_,Vec<u8>>(1)?))).unwrap().collect::<Result<Vec<_>,_>>().unwrap();
        // Create the new OS identity while both old entries still exist, so
        // immediate filesystem ID reuse cannot turn this into an exact match.
        fs::write(temp.join("incoming.bin"), b"same bytes").unwrap();
        for (name, _) in &previous[2..] {
            fs::remove_file(temp.join(name)).unwrap();
        }
        scan_root(&mut database, &root).unwrap();
        let incoming: Vec<u8> = database
            .connection_for_fsops()
            .query_row(
                "SELECT asset_uuid FROM files WHERE name='incoming.bin'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(previous.iter().all(|(_, asset)| *asset != incoming));
        let conflicts: i64 = database.connection_for_fsops().query_row(
            "SELECT COUNT(*) FROM sync_identity_conflicts WHERE new_asset_uuid=?1 AND reason='ambiguous-fingerprint'", [&incoming], |row| row.get(0),
        ).unwrap();
        assert_eq!(conflicts, 2);
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn all_file_scan_keeps_identity_separate_when_rename_candidates_are_incomplete() {
        let temp = unique_temp_dir();
        fs::create_dir_all(&temp).unwrap();
        fs::write(temp.join("entry-0.bin"), b"shared bytes").unwrap();
        // One more than the fixed identity evidence window.
        for index in 1..33 {
            fs::hard_link(
                temp.join("entry-0.bin"),
                temp.join(format!("entry-{index}.bin")),
            )
            .unwrap();
        }
        let mut database = Database::open_in_memory().unwrap();
        database.apply_migrations().unwrap();
        let root = enroll_all_file_root(&database, &temp);
        scan_root(&mut database, &root).unwrap();
        let (name, original): (String, Vec<u8>) = database.connection_for_fsops().query_row(
            "SELECT f.name,f.asset_uuid FROM sync_local_file_identities i JOIN files f ON f.asset_uuid=i.asset_uuid ORDER BY i.rowid DESC LIMIT 1",
            [], |row| Ok((row.get(0)?,row.get(1)?)),
        ).unwrap();
        fs::rename(temp.join(name), temp.join("renamed.bin")).unwrap();
        scan_root(&mut database, &root).unwrap();
        let renamed: Vec<u8> = database
            .connection_for_fsops()
            .query_row(
                "SELECT asset_uuid FROM files WHERE name='renamed.bin' AND status='active'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_ne!(
            renamed, original,
            "a truncated candidate set cannot establish rename lineage"
        );
        scan_root(&mut database, &root).unwrap();
        let (files, conflicts): (i64,i64) = database.connection_for_fsops().query_row(
            "SELECT (SELECT COUNT(DISTINCT asset_uuid) FROM files WHERE status='active'),(SELECT COUNT(*) FROM sync_identity_conflicts WHERE new_asset_uuid=?1 AND reason='incomplete-rename-candidates')", [&renamed], |row| Ok((row.get(0)?,row.get(1)?)),
        ).unwrap();
        assert_eq!((files, conflicts), (33, 1));
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn all_file_owned_work_container_has_no_folder_echo_until_user_content_exists() {
        let temp = unique_temp_dir();
        fs::create_dir(&temp).unwrap();
        fs::write(temp.join("data.bin"), b"data").unwrap();
        let mut database = Database::open_in_memory().unwrap();
        database.apply_migrations().unwrap();
        let root = enroll_all_file_root(&database, &temp);
        let marker =
            crate::sync::file_policy::test_root_marker(database.connection_for_fsops(), &temp);
        database
            .initialize_sync_identity(
                uuid::Uuid::parse_str(&marker.library_uuid).unwrap(),
                uuid::Uuid::now_v7(),
                uuid::Uuid::now_v7(),
            )
            .unwrap();
        database
            .begin_sync_capture(uuid::Uuid::now_v7(), uuid::Uuid::now_v7())
            .unwrap();
        scan_root(&mut database, &root).unwrap();
        crate::sync::capture::capture_enrolled_root_identities(database.connection_for_fsops())
            .unwrap();
        let asset: Vec<u8> = database
            .connection_for_fsops()
            .query_row(
                "SELECT asset_uuid FROM files WHERE name='data.bin'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let revision = uuid::Uuid::now_v7();
        let name = format!(
            ".mangoo-work-{}-{}",
            revision.simple(),
            uuid::Uuid::now_v7().simple()
        );
        let directory = temp.join(&name);
        fs::create_dir(&directory).unwrap();
        let partial = directory.join("payload.partial");
        fs::write(&partial, b"partial").unwrap();
        database.connection_for_fsops().execute("INSERT INTO asset_content_revisions(content_revision_uuid,asset_uuid,byte_size,local_mutation_generation,created_at) VALUES (?1,?2,4,1,1)",rusqlite::params![revision.as_bytes().as_slice(),asset]).unwrap();
        database.connection_for_fsops().execute("INSERT INTO media_materialization_jobs(content_revision_uuid,asset_uuid,destination_relpath,phase,expected_length,staging_relpath,staging_directory_identity,staging_file_identity,created_at,updated_at) VALUES (?1,?2,'data.bin','assembling',4,?3,?4,?5,1,1)",rusqlite::params![revision.as_bytes().as_slice(),asset,format!("{name}/payload.partial"),crate::library_path::local_file_identity(&directory).unwrap(),crate::library_path::local_file_identity(&partial).unwrap()]).unwrap();
        let counts = |db: &Database| -> (i64, i64) {
            db.connection_for_fsops()
                .query_row(
                    "SELECT (SELECT COUNT(*) FROM sync_events),(SELECT COUNT(*) FROM sync_outbox)",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap()
        };
        let before = counts(&database);
        scan_root(&mut database, &root).unwrap();
        crate::sync::capture::capture_enrolled_root_identities(database.connection_for_fsops())
            .unwrap();
        assert_eq!(
            counts(&database),
            before,
            "owned-only directory must not emit a portable folder event"
        );
        let count: i64 = database
            .connection_for_fsops()
            .query_row("SELECT COUNT(*) FROM folders WHERE name=?1", [&name], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(count, 0);
        fs::remove_file(&partial).unwrap();
        scan_root(&mut database, &root).unwrap();
        crate::sync::capture::capture_enrolled_root_identities(database.connection_for_fsops())
            .unwrap();
        assert_eq!(
            counts(&database),
            before,
            "owned empty directory must not echo either"
        );
        fs::write(directory.join("user.bin"), b"user").unwrap();
        scan_root(&mut database, &root).unwrap();
        crate::sync::capture::capture_enrolled_root_identities(database.connection_for_fsops())
            .unwrap();
        let count: i64 = database
            .connection_for_fsops()
            .query_row(
                "SELECT COUNT(*) FROM files WHERE name='user.bin'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);
        let count: i64 = database
            .connection_for_fsops()
            .query_row("SELECT COUNT(*) FROM folders WHERE name=?1", [&name], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(count, 1);
        let after = counts(&database);
        assert!(
            after.0 > before.0 && after.1 > before.1,
            "user content requires its canonical parent path"
        );
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn enrolled_scan_captures_all_files_and_preserves_duplicate_and_hardlink_entries() {
        let temp = unique_temp_dir();
        fs::create_dir_all(temp.join("nested")).unwrap();
        let names = [
            "unknown.bin",
            "empty",
            ".config",
            "Thumbs.db",
            "archive.zip",
            "shader.hlsl",
            "scene.blend",
            "user.tmp",
            ".mangoo-user",
            "broken.jpg",
            "nested/a..b.jpg",
        ];
        for name in names {
            fs::write(
                temp.join(name),
                if name == "empty" {
                    &b""[..]
                } else {
                    &b"same bytes"[..]
                },
            )
            .unwrap();
        }
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            use std::os::windows::fs::MetadataExt;
            use windows_sys::Win32::Storage::FileSystem::{
                SetFileAttributesW, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_SYSTEM,
            };
            let attributes = FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM;
            let path: Vec<u16> = temp
                .join("Thumbs.db")
                .as_os_str()
                .encode_wide()
                .chain(Some(0))
                .collect();
            assert_ne!(unsafe { SetFileAttributesW(path.as_ptr(), attributes) }, 0);
            assert_eq!(
                fs::metadata(temp.join("Thumbs.db"))
                    .unwrap()
                    .file_attributes()
                    & attributes,
                attributes
            );
        }
        fs::hard_link(temp.join("unknown.bin"), temp.join("linked.bin")).unwrap();
        fs::create_dir_all(temp.join(".mangoo-staging")).unwrap();
        fs::write(temp.join(".mangoo-staging/partial.bin"), b"partial").unwrap();
        fs::write(
            temp.join(".mangoo-recycle-00000000-0000-0000-0000-000000000001"),
            b"user",
        )
        .unwrap();
        fs::write(temp.join(".mangoo-library"), b"user").unwrap();
        let mut database = Database::open_in_memory().unwrap();
        database.apply_migrations().unwrap();
        let root = enroll_all_file_root(&database, &temp);
        let mut marker =
            crate::sync::file_policy::test_root_marker(database.connection_for_fsops(), &temp);
        fs::write(
            temp.join(".mangoo-sync-root"),
            serde_json::to_vec(&marker).unwrap(),
        )
        .unwrap();
        marker.local_binding_uuid = uuid::Uuid::now_v7().to_string();
        fs::write(
            temp.join(".mangoo-sync-root.00000000-0000-0000-0000-000000000001.tmp"),
            serde_json::to_vec(&marker).unwrap(),
        )
        .unwrap();
        scan_root(&mut database, &root).unwrap();
        let counts: (i64,i64,i64)=database.connection_for_fsops().query_row("SELECT (SELECT COUNT(*) FROM files),(SELECT COUNT(DISTINCT asset_uuid) FROM sync_local_file_identities),(SELECT COUNT(*) FROM media)",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
        assert_eq!(counts, (15, 15, 2));
        let ids = database
            .connection_for_fsops()
            .prepare("SELECT name,asset_uuid FROM files ORDER BY name")
            .unwrap()
            .query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        scan_root(&mut database, &root).unwrap();
        let again = database
            .connection_for_fsops()
            .prepare("SELECT name,asset_uuid FROM files ORDER BY name")
            .unwrap()
            .query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(ids, again);
        let page = database
            .list_media_page(MediaPageQuery {
                root_id: Some(root.id),
                folder_id: None,
                include_descendants: false,
                limit: 10,
                offset: None,
                cursor: None,
                sort: "name_asc".into(),
                kind: None,
            })
            .unwrap();
        assert_eq!(page.total_count, Some(15));
        assert_eq!(page.items.len(), 10);
        assert_eq!(database.list_roots().unwrap()[0].media_count, 2);
        assert_eq!(database.list_roots().unwrap()[0].file_count, 15);
        let generic: i64 = database
            .connection_for_fsops()
            .query_row("SELECT id FROM files WHERE name='unknown.bin'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(
            database
                .get_media(generic)
                .unwrap()
                .unwrap()
                .presentation
                .preview_kind,
            "static-thumbnail"
        );
        let fts_count: i64 = database
            .connection_for_fsops()
            .query_row("SELECT COUNT(*) FROM media_fts", [], |r| r.get(0))
            .unwrap();
        assert_eq!(fts_count, 15);

        fs::write(temp.join("nested/new-generic"), b"").unwrap();
        let nested_id: i64 = database
            .connection_for_fsops()
            .query_row("SELECT id FROM folders WHERE name='nested'", [], |row| {
                row.get(0)
            })
            .unwrap();
        scan_folder_with_options(
            &mut database,
            &root,
            nested_id,
            &temp.join("nested"),
            ScanOptions::interactive(),
        )
        .unwrap();
        let subtree_asset: Vec<u8> = database
            .connection_for_fsops()
            .query_row(
                "SELECT asset_uuid FROM files WHERE name='new-generic' AND size=0",
                [],
                |row| row.get(0),
            )
            .unwrap();
        scan_root(&mut database, &root).unwrap();
        let (full_scan_asset, media_count): (Vec<u8>, i64) = database
            .connection_for_fsops()
            .query_row(
                "SELECT asset_uuid,(SELECT COUNT(*) FROM media) FROM files
                 WHERE name='new-generic' AND status='active'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(full_scan_asset, subtree_asset);
        assert_eq!(media_count, 2);
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn all_file_initial_seed_advances_bounded_pages_across_reopen() {
        let temp = unique_temp_dir();
        let root_path = temp.join("root");
        fs::create_dir_all(&root_path).unwrap();
        for i in 0..251 {
            fs::write(root_path.join(format!("{i:04}.bin")), []).unwrap();
        }
        let db_path = temp.join("catalog.sqlite");
        let mut db = Database::open(&db_path).unwrap();
        db.apply_migrations().unwrap();
        let root = enroll_all_file_root(&db, &root_path);
        scan_root(&mut db, &root).unwrap();
        db.initialize_sync_identity(
            uuid::Uuid::now_v7(),
            uuid::Uuid::now_v7(),
            uuid::Uuid::now_v7(),
        )
        .unwrap();
        db.begin_sync_capture(uuid::Uuid::now_v7(), uuid::Uuid::now_v7())
            .unwrap();
        let count = |db: &Database| {
            db.connection_for_fsops()
                .query_row("SELECT COUNT(*) FROM sync_publication_intents", [], |r| {
                    r.get::<_, i64>(0)
                })
                .unwrap()
        };
        assert_eq!(count(&db), 100);
        drop(db);
        let db = Database::open(&db_path).unwrap();
        db.apply_migrations().unwrap();
        assert_eq!(db.seed_pending_file_publications().unwrap(), 100);
        assert_eq!(count(&db), 200);
        assert_eq!(db.seed_pending_file_publications().unwrap(), 51);
        assert_eq!(count(&db), 251);
        assert_eq!(db.seed_pending_file_publications().unwrap(), 0);
        assert_eq!(count(&db), 251);
        let pending: bool = db
            .connection_for_fsops()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sync_file_seed_progress)",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!pending);
        drop(db);
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn all_file_unchanged_fingerprint_is_cached_and_same_timestamp_rewrite_is_detected() {
        let temp = unique_temp_dir();
        fs::create_dir_all(&temp).unwrap();
        let path = temp.join("data.bin");
        fs::write(&path, vec![1; 1024 * 1024]).unwrap();
        let mut db = Database::open_in_memory().unwrap();
        db.apply_migrations().unwrap();
        let root = enroll_all_file_root(&db, &temp);
        scan_root(&mut db, &root).unwrap();
        let identity = crate::library_path::local_file_identity(&path).unwrap();
        let volume = crate::library_path::local_file_identity(&temp).unwrap();
        let mut checks = 0;
        let (first, stamp) = crate::sync::identity::observed_fingerprint(
            &db,
            &path,
            volume.as_bytes(),
            identity.as_bytes(),
            || {
                checks += 1;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(checks, 1, "unchanged file must not read the payload");
        let mtime = fs::metadata(&path).unwrap().modified().unwrap();
        fs::write(&path, vec![2; 1024 * 1024]).unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
        let mut checks = 0;
        let (next, next_stamp) = crate::sync::identity::observed_fingerprint(
            &db,
            &path,
            volume.as_bytes(),
            identity.as_bytes(),
            || {
                checks += 1;
                Ok(())
            },
        )
        .unwrap();
        assert!(checks > 1);
        assert_ne!(first, next);
        assert_ne!(stamp, next_stamp);
        let mut checks = 0;
        let error = crate::sync::identity::observed_fingerprint(
            &db,
            &path,
            volume.as_bytes(),
            identity.as_bytes(),
            || {
                checks += 1;
                if checks > 2 {
                    Err(std::io::Error::new(
                        std::io::ErrorKind::Interrupted,
                        "cancelled",
                    ))
                } else {
                    Ok(())
                }
            },
        )
        .unwrap_err();
        assert!(error.to_string().contains("cancelled"));
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn enrolled_generic_media_generic_rename_retains_asset_and_clears_presentation() {
        let temp = unique_temp_dir();
        fs::create_dir_all(&temp).unwrap();
        fs::write(temp.join("item.bin"), b"not decoded").unwrap();
        let mut database = Database::open_in_memory().unwrap();
        database.apply_migrations().unwrap();
        let root = enroll_all_file_root(&database, &temp);
        scan_root(&mut database, &root).unwrap();
        let asset: Vec<u8> = database
            .connection_for_fsops()
            .query_row("SELECT asset_uuid FROM files", [], |r| r.get(0))
            .unwrap();
        for (from, to, visible) in [("item.bin", "item.jpg", 1), ("item.jpg", "item", 0)] {
            fs::rename(temp.join(from), temp.join(to)).unwrap();
            scan_root(&mut database, &root).unwrap();
            let row: (Vec<u8>, String, i64) = database
                .connection_for_fsops()
                .query_row(
                    "SELECT asset_uuid,name,browse_visible FROM files WHERE status='active'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .unwrap();
            assert_eq!(row, (asset.clone(), to.into(), visible));
            let count: i64 = database
                .connection_for_fsops()
                .query_row("SELECT COUNT(*) FROM files", [], |r| r.get(0))
                .unwrap();
            assert_eq!(count, 1);
        }
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn scan_root_skips_excluded_directory_and_reindexes_after_removal() {
        let temp = unique_temp_dir();
        fs::create_dir_all(temp.join(".moon/trash")).unwrap();
        fs::create_dir_all(temp.join(".moonlight")).unwrap();
        fs::create_dir_all(temp.join("keep")).unwrap();
        fs::write(temp.join(".moon/trash/skip.png"), b"skip").unwrap();
        fs::write(temp.join(".moonlight/keep.png"), b"moonlight").unwrap();
        fs::write(temp.join("keep/ok.png"), b"ok").unwrap();

        let mut database = Database::open_in_memory().unwrap();
        database.apply_migrations().unwrap();
        let root_id = database
            .add_root(crate::db::NewRoot {
                path: temp.to_string_lossy().into_owned(),
                display_name: "TestRoot".into(),
            })
            .unwrap();
        let root = database.get_root(root_id).unwrap().unwrap();

        let added = database
            .add_root_exclusion(root_id, Some(".moon"), None)
            .unwrap();
        assert_eq!(added.items.len(), 1);

        scan_root(&mut database, &root).unwrap();

        let names = |db: &Database| -> Vec<String> {
            let mut stmt = db
                .connection_for_fsops()
                .prepare("SELECT name FROM files WHERE status = 'active' ORDER BY name")
                .unwrap();
            stmt.query_map([], |row| row.get(0))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        assert_eq!(names(&database), vec!["keep.png", "ok.png"]);

        let moon_folders: i64 = database
            .connection_for_fsops()
            .query_row(
                "SELECT COUNT(*) FROM folders WHERE status = 'active' AND name IN ('.moon', 'trash')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(moon_folders, 0);

        database
            .remove_root_exclusion(root_id, added.item.id)
            .unwrap()
            .unwrap();
        scan_root(&mut database, &root).unwrap();
        assert_eq!(names(&database), vec!["keep.png", "ok.png", "skip.png"]);

        let _ = fs::remove_dir_all(temp);
    }

    #[test]
    fn scan_batches_folders_across_bfs_level_and_tolerates_locked_file() {
        let temp = tempfile::tempdir().unwrap();
        for idx in 0..8 {
            let dir = temp.path().join(format!("dir-{idx:02}"));
            fs::create_dir_all(dir.join("child-a")).unwrap();
            fs::create_dir_all(dir.join("child-b")).unwrap();
        }
        let existing_path = temp.path().join("dir-00/existing.png");
        let sibling_path = temp.path().join("dir-00/sibling.png");
        fs::write(&existing_path, b"existing-bytes").unwrap();
        fs::write(&sibling_path, b"sibling-bytes").unwrap();

        let mut database = Database::open_in_memory().unwrap();
        database.apply_migrations().unwrap();
        let root_id = database
            .add_root(NewRoot {
                path: temp.path().to_string_lossy().into_owned(),
                display_name: "BatchRoot".into(),
            })
            .unwrap();
        let root = database.get_root(root_id).unwrap().unwrap();

        let folder_batches = std::rc::Rc::new(std::cell::RefCell::new(Vec::<usize>::new()));
        let observer_batches = std::rc::Rc::clone(&folder_batches);
        let summary = scan_root_with_options(
            &mut database,
            &root,
            ScanOptions {
                batch_observer: Some(std::rc::Rc::new(move |stats| {
                    if stats.folders > 0 {
                        observer_batches.borrow_mut().push(stats.folders);
                    }
                })),
                ..ScanOptions::background()
            },
        )
        .unwrap();
        assert_eq!(summary.files_seen, 2);
        // Root (1), level-1 dirs (8), level-2 children (16) -> 3 folder commits instead of 10!
        assert_eq!(*folder_batches.borrow(), vec![1, 8, 16]);

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let _lock = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&existing_path)
                .expect("open exclusive lock");
            // Rescan while existing.png is locked: scan must succeed, skip it, and keep it active.
            let rescan = scan_root(&mut database, &root).unwrap();
            assert_eq!(rescan.files_seen, 1);
            assert_eq!(rescan.skipped_files, 1);
            let status: String = database
                .connection_for_fsops()
                .query_row(
                    "SELECT status FROM files WHERE root_id = ?1 AND name = 'existing.png'",
                    [root_id],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(status, "active");
        }
    }

    #[test]
    fn interactive_folder_scan_streams_depth_zero_before_subtrees_and_bumps_folder_revision() {
        let temp_root = unique_temp_dir();
        let target_dir = temp_root.join("target");
        let sub_a = target_dir.join("sub_a");
        let sub_empty = target_dir.join("sub_empty");
        fs::create_dir_all(&sub_a).unwrap();
        fs::create_dir_all(&sub_empty).unwrap();
        fs::write(target_dir.join("direct.jpg"), b"direct").unwrap();
        fs::write(sub_a.join("nested.jpg"), b"nested").unwrap();

        let db_dir = unique_temp_dir();
        fs::create_dir_all(&db_dir).unwrap();
        let db_path = db_dir.join("interactive-stream.sqlite");
        let mut database = Database::open(&db_path).unwrap();
        database.apply_migrations().unwrap();
        let root_id = add_test_root(&database, &temp_root, "Interactive Stream");
        let root = database.get_root(root_id).unwrap().unwrap();
        let target_id = database
            .ensure_folder_chain_for_path(root_id, &temp_root, &target_dir)
            .unwrap();

        let rev_before = database
            .browse
            .status(root_id, Some(target_id), true)
            .revision;
        let batches = std::rc::Rc::new(std::cell::RefCell::new(Vec::<(usize, usize)>::new()));
        let batches_observer = std::rc::Rc::clone(&batches);
        let summary = scan_folder_with_options(
            &mut database,
            &root,
            target_id,
            &target_dir,
            ScanOptions {
                write_batch_size: INTERACTIVE_SCAN_WRITE_BATCH_SIZE,
                progress_callback: None,
                cancellation_callback: None,
                task_attempt_guard: None,
                root_binding_guard: None,
                writer: None,
                batch_observer: Some(std::rc::Rc::new(move |stats| {
                    batches_observer
                        .borrow_mut()
                        .push((stats.folders, stats.files));
                })),
            },
        )
        .unwrap();

        let rev_after = database
            .browse
            .status(root_id, Some(target_id), true)
            .revision;
        assert!(
            rev_after > rev_before,
            "folder & file flushes must bump revision"
        );
        assert_eq!(summary.files_seen, 2);
        assert_eq!(summary.media_files_seen, 2);
        // Depth-0 child folders (2), then depth-0 direct file (1), then nested file (1).
        let recorded = batches.borrow().clone();
        assert_eq!(recorded, vec![(2, 0), (0, 1), (0, 1)]);

        let children = database.list_folder_children(target_id).unwrap();
        assert_eq!(children.len(), 2);

        drop(database);
        fs::remove_dir_all(temp_root).unwrap();
        fs::remove_dir_all(db_dir).unwrap();
    }

    #[test]
    fn root_scan_focused_folder_jump_publishes_clicked_folder_without_double_counting() {
        let temp_root = unique_temp_dir();
        let dir_a = temp_root.join("a");
        let dir_b = temp_root.join("b");
        let dir_z = temp_root.join("z");
        let dir_z_nested = dir_z.join("nested");
        fs::create_dir_all(&dir_a).unwrap();
        fs::create_dir_all(&dir_b).unwrap();
        fs::create_dir_all(&dir_z_nested).unwrap();
        fs::write(dir_a.join("a1.jpg"), b"a1").unwrap();
        fs::write(dir_a.join("a2.jpg"), b"a2").unwrap();
        fs::write(dir_b.join("b1.jpg"), b"b1").unwrap();
        fs::write(dir_b.join("b2.jpg"), b"b2").unwrap();
        fs::write(dir_z.join("z1.jpg"), b"z1").unwrap();
        fs::write(dir_z.join("z2.jpg"), b"z2").unwrap();
        fs::write(dir_z_nested.join("deep.jpg"), b"deep").unwrap();

        let db_dir = unique_temp_dir();
        fs::create_dir_all(&db_dir).unwrap();
        let db_path = db_dir.join("focused-jump.sqlite");
        let mut database = Database::open(&db_path).unwrap();
        database.apply_migrations().unwrap();
        let root_id = add_test_root(&database, &temp_root, "Focused Jump");
        let root = database.get_root(root_id).unwrap().unwrap();

        let browse = database.browse.clone();
        let probe_db = Database::open(&db_path).unwrap();
        let focused_once = std::cell::Cell::new(false);
        let saw_z_files_before_a = std::cell::Cell::new(false);
        let mut cancellation_callback = || -> anyhow::Result<()> {
            if !focused_once.get() {
                if let Some(z_id) = probe_db.get_folder_id_by_path(root_id, &temp_root, &dir_z)? {
                    browse.focus_folder(root_id, z_id);
                    focused_once.set(true);
                }
            } else if !saw_z_files_before_a.get() {
                if let (Some(a_id), Some(z_id)) = (
                    probe_db.get_folder_id_by_path(root_id, &temp_root, &dir_a)?,
                    probe_db.get_folder_id_by_path(root_id, &temp_root, &dir_z)?,
                ) {
                    let z_count: i64 = probe_db.connection_for_fsops().query_row(
                        "SELECT COUNT(*) FROM files WHERE root_id = ?1 AND folder_id = ?2 AND status = 'active'",
                        (root_id, z_id),
                        |row| row.get(0),
                    )?;
                    let a_count: i64 = probe_db.connection_for_fsops().query_row(
                        "SELECT COUNT(*) FROM files WHERE root_id = ?1 AND folder_id = ?2 AND status = 'active'",
                        (root_id, a_id),
                        |row| row.get(0),
                    )?;
                    if z_count == 2 && a_count == 0 {
                        saw_z_files_before_a.set(true);
                    }
                }
            }
            Ok(())
        };

        let summary = scan_root_with_options(
            &mut database,
            &root,
            ScanOptions {
                write_batch_size: BACKGROUND_SCAN_WRITE_BATCH_SIZE,
                progress_callback: None,
                cancellation_callback: Some(&mut cancellation_callback),
                task_attempt_guard: None,
                root_binding_guard: None,
                writer: None,
                batch_observer: None,
            },
        )
        .unwrap();

        assert!(focused_once.get(), "test must trigger focus_folder on z");
        assert!(
            saw_z_files_before_a.get(),
            "focused folder z must publish its direct files during Phase 1 before folder a"
        );
        assert_eq!(summary.files_seen, 7);
        assert_eq!(summary.media_files_seen, 7);
        let active_files: i64 = database
            .connection_for_fsops()
            .query_row(
                "SELECT COUNT(*) FROM files WHERE root_id = ?1 AND status = 'active'",
                [root_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(active_files, 7);

        drop(probe_db);
        drop(database);
        fs::remove_dir_all(temp_root).unwrap();
        fs::remove_dir_all(db_dir).unwrap();
    }
}
