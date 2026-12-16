//! File operations: rename, move, delete (recycle / permanent).
//!
//! Each public entry point uses a recoverable two-phase journal:
//!   1. Resolve and validate every requested item.
//!   2. Persist all `pending` intents and the logical operation head in one
//!      SQLite transaction.
//!   3. Perform filesystem work without holding the SQLite mutex.
//!   4. Finalize the intent, index/audit row, progress, and Outbox event in one
//!      SQLite transaction.
//!   5. On restart, reconcile pending intents against the actual old/new paths
//!      before generic interrupted-operation recovery runs.
//!
//! The contract surfaces operation kinds `rename`, `move`,
//! `delete_recycle`, `delete_permanent` — see
//! `contracts/core-api/openapi.yaml`.

mod journal;
mod platform;
mod web_link;
pub(crate) use web_link::{create_web_link, CreateWebLinkRequest, WebLinkCreated};

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rusqlite::{params, OptionalExtension, Transaction};
use serde::Serialize;

use crate::db::{Database, Page};

pub(crate) fn rename_verified_directory_no_replace(
    source: &Path,
    target: &Path,
    expected_source_identity: &str,
    expected_target_parent_identity: &str,
) -> std::io::Result<()> {
    let target_parent = target.parent().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "target has no parent")
    })?;
    let target_name = target.file_name().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "target has no leaf name")
    })?;
    let source = platform::VerifiedSource::open(source)?;
    if !source.is_safe_directory() || source.identity() != expected_source_identity {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "relocation source identity changed",
        ));
    }
    let target_parent = platform::VerifiedTargetParent::open(target_parent)?;
    if target_parent.identity() != expected_target_parent_identity {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "relocation target parent identity changed",
        ));
    }
    source.rename_no_replace(&target_parent, target_name)
}

/// Discriminants for `file_operations.operation`.
#[allow(dead_code)]
pub const FILE_OPERATION_VALUES: &[&str] =
    &["rename", "move", "delete_recycle", "delete_permanent"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileOperationKind {
    Rename,
    Move,
    DeleteRecycle,
    DeletePermanent,
}

impl FileOperationKind {
    pub fn as_str(self) -> &'static str {
        match self {
            FileOperationKind::Rename => "rename",
            FileOperationKind::Move => "move",
            FileOperationKind::DeleteRecycle => "delete_recycle",
            FileOperationKind::DeletePermanent => "delete_permanent",
        }
    }
}

/// One persisted entry in `file_operations`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileOperationRecord {
    pub id: i64,
    pub operation: String,
    pub source_path: String,
    pub target_path: Option<String>,
    pub status: String,
    pub created_at: i64,
    pub finished_at: Option<i64>,
    pub error: Option<String>,
    pub operation_group_id: Option<String>,
    #[allow(dead_code)]
    #[serde(skip_serializing)]
    pub root_uuid: Option<Vec<u8>>,
    #[allow(dead_code)]
    #[serde(skip_serializing)]
    pub local_binding_uuid: Option<Vec<u8>>,
    #[allow(dead_code)]
    #[serde(skip_serializing)]
    pub binding_generation: Option<i64>,
}

/// Stable error codes that the API surfaces in JSON bodies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FsOpsErrorCode {
    InvalidName,
    InvalidRequest,
    NotFound,
    NameConflict,
    /// Source and target paths belong to different roots. The historical
    /// "cross_volume" name was misleading — two roots can sit on the same
    /// physical volume — so we surface this as "cross_root" on the wire.
    /// TODO: detect actual cross-volume moves (different drive letters /
    /// different mount points) and add a separate `cross_volume` code if we
    /// later add copy+verify+delete fallback.
    CrossRoot,
    FsError,
    Interrupted,
    OutsideRoot,
    /// Refused to follow a symlink during a permanent delete.
    SymlinkRefused,
}

impl FsOpsErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            FsOpsErrorCode::InvalidName => "invalid_name",
            FsOpsErrorCode::InvalidRequest => "invalid_request",
            FsOpsErrorCode::NotFound => "not_found",
            FsOpsErrorCode::NameConflict => "name_conflict",
            FsOpsErrorCode::CrossRoot => "cross_root",
            FsOpsErrorCode::FsError => "fs_error",
            FsOpsErrorCode::Interrupted => "interrupted",
            FsOpsErrorCode::OutsideRoot => "outside_root",
            FsOpsErrorCode::SymlinkRefused => "symlink_refused",
        }
    }
}

#[derive(Debug, Clone)]
pub struct FsOpsError {
    pub code: FsOpsErrorCode,
    pub message: String,
}

impl FsOpsError {
    fn new(code: FsOpsErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for FsOpsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for FsOpsError {}

impl From<rusqlite::Error> for FsOpsError {
    fn from(error: rusqlite::Error) -> Self {
        FsOpsError::new(FsOpsErrorCode::FsError, error.to_string())
    }
}

impl From<anyhow::Error> for FsOpsError {
    fn from(error: anyhow::Error) -> Self {
        FsOpsError::new(FsOpsErrorCode::FsError, error.to_string())
    }
}

pub type FsOpsResult<T> = Result<T, FsOpsError>;

#[derive(Debug, Clone)]
pub struct RenameRequest {
    pub file_id: Option<i64>,
    pub folder_id: Option<i64>,
    pub new_name: String,
}

#[derive(Debug, Clone, Default)]
pub struct MoveRequest {
    pub file_ids: Vec<i64>,
    pub folder_ids: Vec<i64>,
    pub target_folder_id: i64,
}

#[derive(Debug, Clone, Default)]
pub struct DeleteRequest {
    pub file_ids: Vec<i64>,
    pub folder_ids: Vec<i64>,
    pub permanent: bool,
}

// -------------- public entry points -------------------------------------

#[cfg(test)]
pub fn rename(
    database: &Mutex<Database>,
    request: RenameRequest,
) -> FsOpsResult<FileOperationRecord> {
    journal::rename(database, request)
}

pub fn rename_with_writer(
    database: &Arc<Mutex<Database>>,
    writer: &crate::db::DbWriter,
    request: RenameRequest,
) -> FsOpsResult<FileOperationRecord> {
    journal::rename_with_writer(database, writer, request)
}

#[cfg(test)]
pub fn move_items(
    database: &Mutex<Database>,
    request: MoveRequest,
) -> FsOpsResult<Vec<FileOperationRecord>> {
    journal::move_items(database, request)
}

pub fn move_items_with_writer(
    database: &Arc<Mutex<Database>>,
    writer: &crate::db::DbWriter,
    request: MoveRequest,
) -> FsOpsResult<Vec<FileOperationRecord>> {
    journal::move_items_with_writer(database, writer, request)
}

#[cfg(test)]
pub fn delete(
    database: &Mutex<Database>,
    request: DeleteRequest,
) -> FsOpsResult<Vec<FileOperationRecord>> {
    journal::delete(database, request)
}

pub fn delete_with_writer(
    database: &Arc<Mutex<Database>>,
    writer: &crate::db::DbWriter,
    request: DeleteRequest,
) -> FsOpsResult<Vec<FileOperationRecord>> {
    journal::delete_with_writer(database, writer, request)
}

pub(crate) fn recover_pending_file_operations(database: &Database) -> FsOpsResult<usize> {
    journal::recover_pending_file_operations(database)
}

pub(crate) fn schedule_pending_file_operation_repair(
    database: Arc<Mutex<Database>>,
    writer: crate::db::DbWriter,
) {
    journal::schedule_pending_repair(database, writer);
}

pub fn list_recent(
    database: &Mutex<Database>,
    limit: i64,
    cursor: Option<&str>,
) -> FsOpsResult<Page<FileOperationRecord>> {
    let limit = limit.clamp(1, 200);
    let cursor_id = match cursor {
        Some(value) => Some(parse_cursor(value)?),
        None => None,
    };

    // Brief lock just for the SELECT — no FS work is performed here, so
    // the listing call is short, but we still scope the guard explicitly so
    // the lock is released the moment the Vec is materialized.
    let guard = database.lock().expect("database mutex poisoned");
    let conn = guard.connection_for_fsops();
    let sql = format!(
        "SELECT id, operation, source_path, CASE WHEN operation LIKE 'delete_%' THEN NULL ELSE target_path END, status, created_at, finished_at, error, operation_group_id, root_uuid, local_binding_uuid, binding_generation \
         FROM file_operations {} ORDER BY id DESC LIMIT {}",
        if cursor_id.is_some() {
            "WHERE status <> 'pending' AND id < ?1"
        } else {
            "WHERE status <> 'pending'"
        },
        if cursor_id.is_some() { "?2" } else { "?1" }
    );
    let mut statement = conn.prepare(&sql)?;
    let rows = if let Some(cursor_id) = cursor_id {
        statement.query_map(params![cursor_id, limit + 1], record_from_row)?
    } else {
        statement.query_map(params![limit + 1], record_from_row)?
    };
    let mut records: Vec<FileOperationRecord> = Vec::new();
    for row in rows {
        records.push(row?);
    }
    drop(statement);
    drop(guard);
    let next_cursor = if records.len() > limit as usize {
        records.pop();
        records.last().map(|record| record.id.to_string())
    } else {
        None
    };
    Ok(Page {
        items: records,
        next_cursor,
        total_count: None,
    })
}

// -------------- helpers -------------------------------------------------

#[derive(Debug, Clone)]
struct FileInfo {
    folder_id: i64,
    root_id: i64,
    name: String,
    path: PathBuf,
    parent_dir: PathBuf,
}

#[derive(Debug, Clone)]
struct FolderInfo {
    parent_id: Option<i64>,
    root_id: i64,
    name: String,
    path: PathBuf,
}

#[derive(Debug, Clone)]
struct FolderTarget {
    folder_id: i64,
    root_id: i64,
    path: PathBuf,
}

fn load_file_info(conn: &rusqlite::Connection, file_id: i64) -> FsOpsResult<Option<FileInfo>> {
    let row = conn
        .query_row(
            r#"
            SELECT files.folder_id, files.root_id, files.name
            FROM files
            WHERE files.id = ?1 AND files.status = 'active'
            "#,
            params![file_id],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((folder_id, root_id, name)) = row else {
        return Ok(None);
    };
    let parent_dir = match folder_path_for(conn, folder_id)? {
        Some(path) => path,
        None => return Ok(None),
    };
    let path = parent_dir.join(&name);
    Ok(Some(FileInfo {
        folder_id,
        root_id,
        name,
        path,
        parent_dir,
    }))
}

fn load_folder_info(
    conn: &rusqlite::Connection,
    folder_id: i64,
) -> FsOpsResult<Option<FolderInfo>> {
    let row = conn
        .query_row(
            r#"
            SELECT folders.parent_id, folders.root_id, folders.name
            FROM folders
            WHERE folders.id = ?1 AND folders.status = 'active'
            "#,
            params![folder_id],
            |row| {
                Ok((
                    row.get::<_, Option<i64>>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((parent_id, root_id, name)) = row else {
        return Ok(None);
    };
    let path = match folder_path_for(conn, folder_id)? {
        Some(path) => path,
        None => return Ok(None),
    };
    Ok(Some(FolderInfo {
        parent_id,
        root_id,
        name,
        path,
    }))
}

fn load_folder_path(
    conn: &rusqlite::Connection,
    folder_id: i64,
) -> FsOpsResult<Option<FolderTarget>> {
    let Some(info) = load_folder_info(conn, folder_id)? else {
        return Ok(None);
    };
    Ok(Some(FolderTarget {
        folder_id,
        root_id: info.root_id,
        path: info.path,
    }))
}

/// Walk from a folder up to its root, joining names onto the root's path.
fn folder_path_for(conn: &rusqlite::Connection, folder_id: i64) -> FsOpsResult<Option<PathBuf>> {
    let mut chain: Vec<String> = Vec::new();
    let mut current_id = folder_id;
    let root_id;
    loop {
        let row: Option<(Option<i64>, i64, String)> = conn
            .query_row(
                "SELECT parent_id, root_id, name FROM folders WHERE id = ?1",
                params![current_id],
                |row| {
                    Ok((
                        row.get::<_, Option<i64>>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .optional()?;
        let Some((parent_id, current_root_id, name)) = row else {
            return Ok(None);
        };
        match parent_id {
            Some(parent) => {
                chain.push(name);
                current_id = parent;
            }
            None => {
                root_id = current_root_id;
                break;
            }
        }
    }
    let root_path: Option<String> = conn
        .query_row(
            "SELECT path FROM roots WHERE id = ?1",
            params![root_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(root_path) = root_path else {
        return Ok(None);
    };
    let mut path = PathBuf::from(root_path);
    for component in chain.iter().rev() {
        path.push(component);
    }
    Ok(Some(path))
}

fn folder_is_ancestor_of(
    conn: &rusqlite::Connection,
    ancestor_id: i64,
    descendant_id: i64,
) -> FsOpsResult<bool> {
    if ancestor_id == descendant_id {
        return Ok(true);
    }
    let mut current = descendant_id;
    loop {
        let parent: Option<Option<i64>> = conn
            .query_row(
                "SELECT parent_id FROM folders WHERE id = ?1",
                params![current],
                |row| row.get::<_, Option<i64>>(0),
            )
            .optional()?;
        let Some(parent) = parent else {
            return Ok(false);
        };
        match parent {
            Some(parent_id) if parent_id == ancestor_id => return Ok(true),
            Some(parent_id) => current = parent_id,
            None => return Ok(false),
        }
    }
}

fn file_exists_in_folder_conn(
    conn: &rusqlite::Connection,
    folder_id: i64,
    name: &str,
) -> FsOpsResult<bool> {
    let exists: i64 = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM files WHERE folder_id = ?1 AND name = ?2 AND status = 'active')",
        params![folder_id, name],
        |row| row.get(0),
    )?;
    Ok(exists != 0)
}

fn folder_name_exists_in_parent_conn(
    conn: &rusqlite::Connection,
    parent_id: Option<i64>,
    root_id: i64,
    name: &str,
) -> FsOpsResult<bool> {
    let exists: i64 = if let Some(parent_id) = parent_id {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM folders WHERE parent_id = ?1 AND name = ?2 AND status = 'active')",
            params![parent_id, name],
            |row| row.get(0),
        )?
    } else {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM folders WHERE parent_id IS NULL AND root_id = ?1 AND name = ?2 AND status = 'active')",
            params![root_id, name],
            |row| row.get(0),
        )?
    };
    Ok(exists != 0)
}

fn collect_descendant_file_ids(
    transaction: &Transaction<'_>,
    folder_id: i64,
) -> FsOpsResult<Vec<i64>> {
    let mut statement = transaction.prepare(
        r#"
        WITH RECURSIVE subtree(id) AS (
          SELECT id FROM folders WHERE id = ?1
          UNION ALL
          SELECT folders.id
          FROM folders
          JOIN subtree ON folders.parent_id = subtree.id
        )
        SELECT files.id
        FROM files
        WHERE files.folder_id IN (SELECT id FROM subtree)
        "#,
    )?;
    let rows = statement.query_map(params![folder_id], |row| row.get::<_, i64>(0))?;
    let mut ids = Vec::new();
    for row in rows {
        ids.push(row?);
    }
    Ok(ids)
}

/// Refuse symbolic links and Windows reparse points (including junctions)
/// before permanent deletion. The caller supplies no-follow metadata so a
/// path probe error can never be collapsed into "not found".
fn refuse_if_link_or_reparse_point(path: &Path, metadata: &fs::Metadata) -> FsOpsResult<()> {
    let mut is_link = metadata.file_type().is_symlink();
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
        is_link |= metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0;
    }
    if is_link {
        Err(FsOpsError::new(
            FsOpsErrorCode::SymlinkRefused,
            format!(
                "permanent delete refused: '{}' is a link or reparse point",
                path.display()
            ),
        ))
    } else {
        Ok(())
    }
}

fn validate_name(name: &str) -> FsOpsResult<()> {
    if name.is_empty() {
        return Err(FsOpsError::new(
            FsOpsErrorCode::InvalidName,
            "name must not be empty",
        ));
    }
    if name.encode_utf16().count() > 255 {
        return Err(FsOpsError::new(
            FsOpsErrorCode::InvalidName,
            "name must be 255 characters or fewer",
        ));
    }
    if name == "." || name == ".." {
        return Err(FsOpsError::new(
            FsOpsErrorCode::InvalidName,
            "name must not be '.' or '..'",
        ));
    }
    if name.contains('/') || name.contains('\\') {
        return Err(FsOpsError::new(
            FsOpsErrorCode::InvalidName,
            "name must not contain path separators",
        ));
    }
    if name.ends_with('.') || name.chars().any(|ch| ch < ' ' || "<>:\"|?*".contains(ch)) {
        return Err(FsOpsError::new(
            FsOpsErrorCode::InvalidName,
            "name contains characters not supported by Windows",
        ));
    }
    if is_windows_reserved(name) {
        return Err(FsOpsError::new(
            FsOpsErrorCode::InvalidName,
            format!("'{name}' is a reserved Windows name"),
        ));
    }
    Ok(())
}

fn is_windows_reserved(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or(name)
        .trim_end()
        .to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
            | "COM¹"
            | "COM²"
            | "COM³"
            | "LPT¹"
            | "LPT²"
            | "LPT³"
    )
}

fn extension_from_name(name: &str) -> String {
    // Match `scan::extension` so the on-disk name and the indexed `ext`
    // column agree on case. Without this, renaming "image.jpg" to
    // "image.MP4" would store ".MP4" while the rest of the indexer assumes
    // lowercase.
    Path::new(name)
        .extension()
        .map(|ext| format!(".{}", ext.to_string_lossy().to_ascii_lowercase()))
        .unwrap_or_default()
}

fn parse_cursor(cursor: &str) -> FsOpsResult<i64> {
    cursor.parse::<i64>().map_err(|_| {
        FsOpsError::new(
            FsOpsErrorCode::InvalidRequest,
            format!("invalid file_operations cursor: {cursor}"),
        )
    })
}

fn record_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<FileOperationRecord> {
    Ok(FileOperationRecord {
        id: row.get(0)?,
        operation: row.get(1)?,
        source_path: row.get(2)?,
        target_path: row.get(3)?,
        status: row.get(4)?,
        created_at: row.get(5)?,
        finished_at: row.get(6)?,
        error: row.get(7)?,
        operation_group_id: row.get(8)?,
        root_uuid: row.get(9)?,
        local_binding_uuid: row.get(10)?,
        binding_generation: row.get(11)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Database, FileUpsert, FolderUpsert, NewRoot};
    use std::fs as stdfs;
    use std::path::PathBuf;

    struct TestEnv {
        database: Arc<Mutex<Database>>,
        root_id: i64,
        root_folder_id: i64,
        root_path: PathBuf,
        database_path: Option<PathBuf>,
    }

    impl TestEnv {
        fn new(label: &str) -> Self {
            let root_path = unique_temp_dir(label);
            stdfs::create_dir_all(&root_path).expect("create root path");
            let database = Database::open_in_memory().expect("open database");
            Self::from_database(label, root_path, database, None)
        }

        fn new_file_backed(label: &str) -> Self {
            let root_path = unique_temp_dir(label);
            stdfs::create_dir_all(&root_path).expect("create root path");
            let database_path = root_path.join("library.sqlite");
            let database = Database::open(&database_path).expect("open file database");
            Self::from_database(label, root_path, database, Some(database_path))
        }

        fn from_database(
            label: &str,
            root_path: PathBuf,
            database: Database,
            database_path: Option<PathBuf>,
        ) -> Self {
            database.apply_migrations().expect("apply migrations");
            let root_id = database
                .add_root(NewRoot {
                    path: root_path.to_string_lossy().into_owned(),
                    display_name: format!("test {label}"),
                })
                .expect("add root");
            let root_folder_id = database
                .upsert_folder(FolderUpsert {
                    root_id,
                    parent_id: None,
                    name: String::new(),
                    path_hash: format!("root-{label}"),
                    mtime: Some(1),
                })
                .expect("insert root folder");
            Self {
                database: Arc::new(Mutex::new(database)),
                root_id,
                root_folder_id,
                root_path,
                database_path,
            }
        }

        fn reopened_database(&self) -> Database {
            self.database
                .lock()
                .expect("db lock")
                .reopen()
                .expect("reopen database")
                .expect("file-backed database")
        }

        async fn run_startup_recovery(&self) {
            let worker_database = self.reopened_database();
            let writer = crate::db::DbWriter::spawn(self.reopened_database());
            let sender = crate::tasks::start_worker_with_ffmpeg(worker_database, writer, true);
            drop(sender);
            tokio::task::yield_now().await;
        }

        fn add_file(&self, folder_id: i64, name: &str) -> i64 {
            let path = self.folder_path(folder_id).join(name);
            stdfs::write(&path, b"x").expect("write test file");
            self.database
                .lock()
                .expect("db lock")
                .upsert_file(FileUpsert {
                    root_id: self.root_id,
                    folder_id,
                    name: name.to_string(),
                    ext: extension_from_name(name),
                    size: 1,
                    mtime: 2,
                    ctime: None,
                    file_key: None,
                })
                .expect("insert file")
        }

        fn add_folder(&self, parent_id: i64, name: &str) -> i64 {
            let path = self.folder_path(parent_id).join(name);
            stdfs::create_dir_all(&path).expect("create child folder");
            self.database
                .lock()
                .expect("db lock")
                .upsert_folder(FolderUpsert {
                    root_id: self.root_id,
                    parent_id: Some(parent_id),
                    name: name.to_string(),
                    path_hash: format!("hash-{}-{name}", parent_id),
                    mtime: Some(3),
                })
                .expect("insert folder")
        }

        fn folder_path(&self, folder_id: i64) -> PathBuf {
            let guard = self.database.lock().expect("db lock");
            folder_path_for(&guard.connection_for_fsops(), folder_id)
                .expect("folder path lookup")
                .expect("folder path resolved")
        }
    }

    impl Drop for TestEnv {
        fn drop(&mut self) {
            let _ = self.database_path.take();
            let _ = stdfs::remove_dir_all(&self.root_path);
        }
    }

    fn unique_temp_dir(label: &str) -> PathBuf {
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        std::env::temp_dir().join(format!(
            "mangoo_fsops_{}_{}_{}_{}",
            label,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system time")
                .as_nanos(),
            COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ))
    }

    #[test]
    fn rename_file_updates_disk_db_and_log() {
        let env = TestEnv::new("rename_ok");
        let file_id = env.add_file(env.root_folder_id, "old.jpg");
        let before = {
            let database = env.database.lock().expect("db lock");
            database
                .upsert_media_kind(file_id, "image")
                .expect("classify media fixture");
            database
                .connection_for_fsops()
                .execute(
                    "UPDATE media SET width=640,height=480 WHERE file_id=?1",
                    [file_id],
                )
                .expect("seed media dimensions");
            database
                .get_media(file_id)
                .expect("get media before rename")
                .expect("media fixture exists")
        };
        let record = rename(
            &env.database,
            RenameRequest {
                file_id: Some(file_id),
                folder_id: None,
                new_name: "new.jpg".into(),
            },
        )
        .expect("rename");
        assert_eq!(record.operation, "rename");
        assert_eq!(record.status, "succeeded");
        assert!(env.root_path.join("new.jpg").exists());
        assert!(!env.root_path.join("old.jpg").exists());
        let media = env
            .database
            .lock()
            .expect("db lock")
            .get_media(file_id)
            .expect("get media")
            .unwrap();
        assert_eq!(media.name, "new.jpg");
        assert_eq!(media.id, before.id);
        assert_eq!(media.kind, before.kind);
        assert_eq!((media.width, media.height), (before.width, before.height));
    }

    #[test]
    fn all_file_generic_mutations_preserve_metadata_and_restore_identity() {
        let env = TestEnv::new("generic_mutations");
        let file = env.add_file(env.root_folder_id, "README");
        let folder = env.add_folder(env.root_folder_id, "target");
        let asset: Vec<u8> = {
            let database = env.database.lock().unwrap();
            database.connection_for_fsops().execute("INSERT INTO user_metadata(file_id,rating,favorite,note,updated_at) VALUES (?1,3,1,'retained',1)",[file]).unwrap();
            database
                .connection_for_fsops()
                .execute("INSERT INTO tags(id,name) VALUES (1,'generic')", [])
                .unwrap();
            database
                .connection_for_fsops()
                .execute(
                    "INSERT INTO file_tags(file_id,tag_id) VALUES (?1,1)",
                    [file],
                )
                .unwrap();
            database
                .connection_for_fsops()
                .query_row("SELECT asset_uuid FROM files WHERE id=?1", [file], |r| {
                    r.get(0)
                })
                .unwrap()
        };
        rename(
            &env.database,
            RenameRequest {
                file_id: Some(file),
                folder_id: None,
                new_name: ".hidden".into(),
            },
        )
        .unwrap();
        move_items(
            &env.database,
            MoveRequest {
                file_ids: vec![file],
                folder_ids: vec![],
                target_folder_id: folder,
            },
        )
        .unwrap();
        {
            let database = env.database.lock().unwrap();
            let media = database.get_media(file).unwrap().unwrap();
            assert_eq!(media.folder_id, folder);
            assert!(media.kind.is_none());
            assert_eq!(media.rating, Some(3));
            assert!(media.favorite);
            assert_eq!(media.tag_ids, vec![1]);
            assert_eq!(
                database
                    .connection_for_fsops()
                    .query_row(
                        "SELECT COUNT(*) FROM media_fts WHERE media_fts MATCH 'hidden'",
                        [],
                        |r| r.get::<_, i64>(0)
                    )
                    .unwrap(),
                1
            );
        }
        delete(
            &env.database,
            DeleteRequest {
                file_ids: vec![file],
                folder_ids: vec![],
                permanent: true,
            },
        )
        .unwrap();
        assert!(env
            .database
            .lock()
            .unwrap()
            .get_media(file)
            .unwrap()
            .is_none());
        stdfs::write(env.root_path.join("target/.hidden"), b"restored").unwrap();
        let mut database = env.database.lock().unwrap();
        let root = database.get_root(env.root_id).unwrap().unwrap();
        crate::scan::scan_root(&mut database, &root).unwrap();
        let restored = database.get_media(file).unwrap().unwrap();
        assert_eq!(restored.note.as_deref(), Some("retained"));
        assert_eq!(restored.tag_ids, vec![1]);
        assert_eq!(
            database
                .connection_for_fsops()
                .query_row("SELECT asset_uuid FROM files WHERE id=?1", [file], |r| r
                    .get::<_, Vec<u8>>(0))
                .unwrap(),
            asset
        );
    }

    #[test]
    fn web_link_creates_one_indexed_shortcut_and_preserves_existing_content() {
        let env = TestEnv::new("web_link");
        let folder = env.add_folder(env.root_folder_id, "links");
        let database = env.database.lock().unwrap();
        let save = |address: &str| {
            create_web_link(
                &database,
                folder,
                CreateWebLinkRequest {
                    name: "资料 1".into(),
                    address: address.into(),
                },
            )
        };
        let link = save("https://example.org/中文?x=1&y=2").unwrap();
        assert_eq!(link.name, "资料 1.url");
        let indexed = database.get_media(link.file_id.unwrap()).unwrap().unwrap();
        assert_eq!(indexed.name, link.name);
        assert_eq!(indexed.folder_id, folder);
        let dir = env.root_path.join("links");
        let conflict = save("https://example.net/").err().unwrap();
        assert_eq!(conflict.code, FsOpsErrorCode::NameConflict);
        assert_eq!(stdfs::read_dir(&dir).unwrap().count(), 1);
        assert_eq!(
            stdfs::read_to_string(dir.join(link.name)).unwrap(),
            "[InternetShortcut]\r\nURL=https://example.org/%E4%B8%AD%E6%96%87?x=1&y=2\r\n"
        );
    }

    #[test]
    fn web_link_rejects_invalid_names_and_addresses_before_creating_files() {
        let env = TestEnv::new("web_link_invalid");
        let database = env.database.lock().unwrap();
        let save = |name: &str, address: &str| {
            create_web_link(
                &database,
                env.root_folder_id,
                CreateWebLinkRequest {
                    name: name.into(),
                    address: address.into(),
                },
            )
        };
        for name in ["", ".", "CON", "a>", "../bad", "bad\\name", "ending."] {
            assert_eq!(
                save(name, "https://example.org/").err().unwrap().code,
                FsOpsErrorCode::InvalidName
            );
        }
        for address in [
            "",
            "file:///invalid",
            "https://user@example.org",
            "https://example.org/\r\nA=B",
            "https://example.org\\test",
        ] {
            assert_eq!(
                save("ok", address).err().unwrap().code,
                FsOpsErrorCode::InvalidRequest
            );
        }
        assert_eq!(stdfs::read_dir(&env.root_path).unwrap().count(), 0);
    }

    #[test]
    fn rename_invalid_name_rejected() {
        let env = TestEnv::new("rename_invalid");
        let file_id = env.add_file(env.root_folder_id, "a.jpg");
        for bad in [
            "",
            "..",
            "with/slash.jpg",
            "with\\back.jpg",
            "CON",
            "Prn.txt",
            "LPT².log",
            "aux .txt",
            "path:stream",
            "clip?.mp4",
            "frame.",
            "bad\nline.txt",
        ] {
            let error = rename(
                &env.database,
                RenameRequest {
                    file_id: Some(file_id),
                    folder_id: None,
                    new_name: bad.into(),
                },
            )
            .expect_err(&format!("expected reject for {bad}"));
            assert_eq!(error.code, FsOpsErrorCode::InvalidName);
        }
    }

    #[test]
    fn rename_collision_returns_conflict() {
        let env = TestEnv::new("rename_conflict");
        let _ = env.add_file(env.root_folder_id, "a.jpg");
        let other_id = env.add_file(env.root_folder_id, "b.jpg");
        let error = rename(
            &env.database,
            RenameRequest {
                file_id: Some(other_id),
                folder_id: None,
                new_name: "a.jpg".into(),
            },
        )
        .expect_err("expected conflict");
        assert_eq!(error.code, FsOpsErrorCode::NameConflict);
    }

    #[test]
    fn rename_missing_file_returns_not_found() {
        let env = TestEnv::new("rename_404");
        let error = rename(
            &env.database,
            RenameRequest {
                file_id: Some(99_999),
                folder_id: None,
                new_name: "x.jpg".into(),
            },
        )
        .expect_err("expected not_found");
        assert_eq!(error.code, FsOpsErrorCode::NotFound);
    }

    #[test]
    fn move_file_within_root_succeeds() {
        let env = TestEnv::new("move_ok");
        let target_folder = env.add_folder(env.root_folder_id, "dst");
        let file_id = env.add_file(env.root_folder_id, "m.jpg");
        let before = {
            let database = env.database.lock().expect("db lock");
            database
                .upsert_media_kind(file_id, "image")
                .expect("classify media fixture");
            database
                .connection_for_fsops()
                .execute(
                    "UPDATE media SET width=640,height=480 WHERE file_id=?1",
                    [file_id],
                )
                .expect("seed media dimensions");
            database
                .get_media(file_id)
                .expect("get media before move")
                .expect("media fixture exists")
        };
        let records = move_items(
            &env.database,
            MoveRequest {
                file_ids: vec![file_id],
                folder_ids: vec![],
                target_folder_id: target_folder,
            },
        )
        .expect("move");
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].status, "succeeded");
        assert!(env.root_path.join("dst").join("m.jpg").exists());
        assert!(!env.root_path.join("m.jpg").exists());
        let media = env
            .database
            .lock()
            .expect("db lock")
            .get_media(file_id)
            .expect("get")
            .unwrap();
        assert_eq!(media.folder_id, target_folder);
        assert_eq!(media.id, before.id);
        assert_eq!(media.kind, before.kind);
        assert_eq!((media.width, media.height), (before.width, before.height));
    }

    #[test]
    fn move_cross_root_returns_cross_root() {
        let env_a = TestEnv::new("move_a");
        let env_b = TestEnv::new("move_b");
        let file_id = env_a.add_file(env_a.root_folder_id, "x.jpg");
        // Register the second root in env_a's database to simulate two roots.
        let (other_root, other_root_folder) = {
            let guard = env_a.database.lock().expect("db lock");
            let other_root = guard
                .add_root(NewRoot {
                    path: env_b.root_path.to_string_lossy().into_owned(),
                    display_name: "other".into(),
                })
                .expect("add second root");
            let other_root_folder = guard
                .upsert_folder(FolderUpsert {
                    root_id: other_root,
                    parent_id: None,
                    name: String::new(),
                    path_hash: "other-root".into(),
                    mtime: Some(1),
                })
                .expect("insert other root folder");
            (other_root, other_root_folder)
        };
        let _ = other_root;
        let error = move_items(
            &env_a.database,
            MoveRequest {
                file_ids: vec![file_id],
                folder_ids: vec![],
                target_folder_id: other_root_folder,
            },
        )
        .expect_err("expected cross_root");
        assert_eq!(error.code, FsOpsErrorCode::CrossRoot);
    }

    #[test]
    fn move_missing_target_returns_not_found() {
        let env = TestEnv::new("move_404");
        let file_id = env.add_file(env.root_folder_id, "m.jpg");
        let error = move_items(
            &env.database,
            MoveRequest {
                file_ids: vec![file_id],
                folder_ids: vec![],
                target_folder_id: 99_999,
            },
        )
        .expect_err("expected 404");
        assert_eq!(error.code, FsOpsErrorCode::NotFound);
    }

    #[test]
    fn delete_permanent_removes_disk_and_marks_db() {
        let env = TestEnv::new("delete_permanent");
        let file_id = env.add_file(env.root_folder_id, "z.jpg");
        let records = delete(
            &env.database,
            DeleteRequest {
                file_ids: vec![file_id],
                folder_ids: vec![],
                permanent: true,
            },
        )
        .expect("delete");
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].operation, "delete_permanent");
        assert!(!env.root_path.join("z.jpg").exists());
        assert!(env
            .database
            .lock()
            .expect("db lock")
            .get_media(file_id)
            .expect("query media")
            .is_none());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn delete_recycle_removes_from_disk() {
        let env = TestEnv::new("delete_recycle");
        let file_id = env.add_file(env.root_folder_id, "r.jpg");
        let records = delete(
            &env.database,
            DeleteRequest {
                file_ids: vec![file_id],
                folder_ids: vec![],
                permanent: false,
            },
        )
        .expect("recycle delete");
        assert_eq!(records[0].operation, "delete_recycle");
        assert_eq!(
            records[0].target_path, None,
            "internal recycle staging path must not leak through the legacy API"
        );
        assert!(!env.root_path.join("r.jpg").exists());
        let guard = env.database.lock().expect("db lock");
        let (staging_identity, recycle_phase): (Option<String>, String) = guard
            .connection_for_fsops()
            .query_row(
                "SELECT staging_identity, recycle_phase FROM file_operations WHERE id = ?1",
                [records[0].id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("recycle binding metadata");
        assert!(staging_identity.is_some());
        assert_eq!(recycle_phase, "shell_completed");
    }

    #[test]
    fn delete_with_files_and_folders_processes_both() {
        let env = TestEnv::new("delete_mixed");
        let file_id = env.add_file(env.root_folder_id, "mixed.jpg");
        let child = env.add_folder(env.root_folder_id, "subdir");
        let records = delete(
            &env.database,
            DeleteRequest {
                file_ids: vec![file_id],
                folder_ids: vec![child],
                permanent: true,
            },
        )
        .expect("delete mixed");
        assert_eq!(records.len(), 2);
        assert!(records.iter().all(|record| record.status == "succeeded"));
    }

    #[test]
    fn move_command_persists_one_uuid_v7_notification_group() {
        let env = TestEnv::new("move_notification_group");
        let target = env.add_folder(env.root_folder_id, "target");
        let file_ids = ["a.jpg", "b.jpg", "c.jpg"]
            .into_iter()
            .map(|name| env.add_file(env.root_folder_id, name))
            .collect::<Vec<_>>();

        let records = move_items(
            &env.database,
            MoveRequest {
                file_ids,
                folder_ids: vec![],
                target_folder_id: target,
            },
        )
        .expect("move command");

        assert_eq!(records.len(), 3);
        let group_id = records[0]
            .operation_group_id
            .as_deref()
            .expect("operation group id");
        let parsed = uuid::Uuid::parse_str(group_id).expect("UUID operation group id");
        assert_eq!(parsed.get_version_num(), 7);
        assert!(records
            .iter()
            .all(|record| { record.operation_group_id.as_deref() == Some(group_id) }));

        let guard = env.database.lock().expect("db lock");
        let heads = guard
            .notification_heads_for_test()
            .expect("notification heads");
        let operation = heads
            .iter()
            .find(|operation| operation.operation_id == group_id)
            .expect("file-operation head");
        assert_eq!(operation.category, "file_operation");
        assert_eq!(operation.kind, "move");
        assert_eq!(operation.status, "succeeded");
        assert_eq!(operation.current_value, 3);
        assert_eq!(operation.total_value, Some(3));
        let (missing_sources, missing_target_parents): (i64, i64) = guard
            .connection_for_fsops()
            .query_row(
                r#"SELECT
                     SUM(CASE WHEN source_identity IS NULL THEN 1 ELSE 0 END),
                     SUM(CASE WHEN target_parent_identity IS NULL THEN 1 ELSE 0 END)
                   FROM file_operations WHERE operation_group_id = ?1"#,
                [group_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("binding identity counts");
        assert_eq!(
            missing_sources, 0,
            "executable intents must persist a stable source identity"
        );
        assert_eq!(
            missing_target_parents, 0,
            "rename/move intents must persist a stable target-parent identity"
        );
        assert_eq!(
            heads
                .iter()
                .filter(|operation| operation.operation_id == group_id)
                .count(),
            1
        );
    }

    #[test]
    fn delete_batch_normalization_is_order_independent_and_counts_logical_items() {
        for reverse in [false, true] {
            let env = TestEnv::new(if reverse {
                "delete_normalize_reverse"
            } else {
                "delete_normalize_forward"
            });
            let parent_id = env.add_folder(env.root_folder_id, "parent");
            let child_id = env.add_folder(parent_id, "child");
            let file_id = env.add_file(child_id, "nested.jpg");
            let folder_ids = if reverse {
                vec![child_id, parent_id, child_id, parent_id]
            } else {
                vec![parent_id, child_id, parent_id, child_id]
            };

            let records = delete(
                &env.database,
                DeleteRequest {
                    file_ids: vec![file_id, file_id],
                    folder_ids,
                    permanent: true,
                },
            )
            .expect("normalized parent delete");

            assert_eq!(records.len(), 1, "only the selected parent is logical work");
            let group_id = records[0]
                .operation_group_id
                .as_deref()
                .expect("operation group");
            let guard = env.database.lock().expect("db lock");
            let audit_count: i64 = guard
                .connection_for_fsops()
                .query_row(
                    "SELECT COUNT(*) FROM file_operations WHERE operation_group_id = ?1",
                    [group_id],
                    |row| row.get(0),
                )
                .expect("audit count");
            let payload: String = guard
                .connection_for_fsops()
                .query_row(
                    "SELECT payload_json FROM notification_operation_heads WHERE operation_id = ?1",
                    [group_id],
                    |row| row.get(0),
                )
                .expect("operation head");
            let operation: crate::db::notification_outbox::NotificationOperation =
                serde_json::from_str(&payload).expect("operation payload");
            assert_eq!(audit_count, 1);
            assert_eq!(operation.current_value, 1);
            assert_eq!(operation.total_value, Some(1));
            assert_eq!(operation.status, "succeeded");
        }
    }

    #[test]
    fn move_batch_normalization_removes_parent_child_overlap_in_either_order() {
        for reverse in [false, true] {
            let env = TestEnv::new(if reverse {
                "move_normalize_reverse"
            } else {
                "move_normalize_forward"
            });
            let parent_id = env.add_folder(env.root_folder_id, "parent");
            let child_id = env.add_folder(parent_id, "child");
            let file_id = env.add_file(child_id, "nested.jpg");
            let target_id = env.add_folder(env.root_folder_id, "target");
            env.database
                .lock()
                .unwrap()
                .update_folder_appearance(parent_id, "camera", "#abc")
                .unwrap()
                .unwrap();
            env.database
                .lock()
                .unwrap()
                .update_folder_appearance(child_id, "star", "#123456")
                .unwrap()
                .unwrap();
            let folder_ids = if reverse {
                vec![child_id, parent_id, child_id]
            } else {
                vec![parent_id, child_id, parent_id]
            };

            let records = move_items(
                &env.database,
                MoveRequest {
                    file_ids: vec![file_id, file_id],
                    folder_ids,
                    target_folder_id: target_id,
                },
            )
            .expect("normalized parent move");

            assert_eq!(records.len(), 1);
            assert_eq!(records[0].status, "succeeded");
            assert!(env
                .root_path
                .join("target/parent/child/nested.jpg")
                .exists());
            let ancestors = env
                .database
                .lock()
                .unwrap()
                .list_folder_ancestors(child_id)
                .unwrap()
                .unwrap();
            assert_eq!(
                ancestors[ancestors.len() - 2].icon.as_deref(),
                Some("camera")
            );
            assert_eq!(ancestors.last().unwrap().id, child_id);
            assert_eq!(ancestors.last().unwrap().color.as_deref(), Some("#123456"));
        }
    }

    #[test]
    fn thousand_item_command_keeps_one_aggregate_and_reaches_terminal_progress() {
        let env = TestEnv::new_file_backed("thousand_item_aggregate");
        let writer = crate::db::DbWriter::spawn(env.reopened_database());
        let file_ids: Vec<i64> = (1_000_000..1_001_000).collect();
        let started = std::time::Instant::now();

        delete_with_writer(
            &env.database,
            &writer,
            DeleteRequest {
                file_ids,
                folder_ids: Vec::new(),
                permanent: true,
            },
        )
        .expect_err("missing files make the aggregate terminal-failed");

        eprintln!(
            "1000 missing-item aggregate completed in {:?}",
            started.elapsed()
        );
        let guard = env.database.lock().expect("db lock");
        let (group_id, audit_count): (String, i64) = guard
            .connection_for_fsops()
            .query_row(
                r#"SELECT operation_group_id, COUNT(*)
                   FROM file_operations
                   GROUP BY operation_group_id
                   ORDER BY MAX(id) DESC LIMIT 1"#,
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("aggregate audit group");
        let payload: String = guard
            .connection_for_fsops()
            .query_row(
                "SELECT payload_json FROM notification_operation_heads WHERE operation_id = ?1",
                [&group_id],
                |row| row.get(0),
            )
            .expect("aggregate head");
        let operation: crate::db::notification_outbox::NotificationOperation =
            serde_json::from_str(&payload).expect("aggregate payload");
        assert_eq!(audit_count, 1_000);
        assert_eq!(operation.current_value, 1_000);
        assert_eq!(operation.total_value, Some(1_000));
        assert_eq!(operation.status, "failed");
    }

    #[test]
    fn hundred_real_moves_measure_handle_and_writer_pipeline() {
        let env = TestEnv::new_file_backed("hundred_real_move_pipeline");
        let target_id = env.add_folder(env.root_folder_id, "target");
        let mut file_ids = Vec::with_capacity(100);
        for index in 0..100 {
            file_ids.push(env.add_file(env.root_folder_id, &format!("item-{index:03}.jpg")));
        }
        let writer = crate::db::DbWriter::spawn(env.reopened_database());
        let started = std::time::Instant::now();

        let records = move_items_with_writer(
            &env.database,
            &writer,
            MoveRequest {
                file_ids,
                folder_ids: Vec::new(),
                target_folder_id: target_id,
            },
        )
        .expect("move real files through the writer-backed journal");

        let elapsed = started.elapsed();
        eprintln!("100 real writer-backed moves completed in {elapsed:?}");
        assert_eq!(records.len(), 100);
        assert!(records.iter().all(|record| record.status == "succeeded"));
        for index in 0..100 {
            assert!(env
                .root_path
                .join("target")
                .join(format!("item-{index:03}.jpg"))
                .exists());
        }
        let guard = env.database.lock().expect("db lock");
        let group_id = records[0]
            .operation_group_id
            .as_deref()
            .expect("operation group");
        let operation = guard
            .notification_heads_for_test()
            .expect("notification heads")
            .into_iter()
            .find(|operation| operation.operation_id == group_id)
            .expect("move aggregate");
        assert_eq!(operation.current_value, 100);
        assert_eq!(operation.total_value, Some(100));
        assert_eq!(operation.status, "succeeded");
    }

    #[test]
    fn rename_and_delete_persist_command_group_ids() {
        let env = TestEnv::new("rename_delete_notification_groups");
        let rename_id = env.add_file(env.root_folder_id, "rename.jpg");
        let renamed = rename(
            &env.database,
            RenameRequest {
                file_id: Some(rename_id),
                folder_id: None,
                new_name: "renamed.jpg".into(),
            },
        )
        .expect("rename command");
        let rename_group = renamed
            .operation_group_id
            .as_deref()
            .expect("rename group id");

        let delete_ids = ["delete-a.jpg", "delete-b.jpg"]
            .into_iter()
            .map(|name| env.add_file(env.root_folder_id, name))
            .collect::<Vec<_>>();
        let deleted = delete(
            &env.database,
            DeleteRequest {
                file_ids: delete_ids,
                folder_ids: vec![],
                permanent: true,
            },
        )
        .expect("delete command");
        let delete_group = deleted[0]
            .operation_group_id
            .as_deref()
            .expect("delete group id");

        assert_ne!(rename_group, delete_group);
        assert!(deleted
            .iter()
            .all(|record| { record.operation_group_id.as_deref() == Some(delete_group) }));
        let guard = env.database.lock().expect("db lock");
        let heads = guard
            .notification_heads_for_test()
            .expect("notification heads");
        assert_eq!(
            heads
                .iter()
                .find(|operation| operation.operation_id == rename_group)
                .expect("rename head")
                .status,
            "succeeded"
        );
        let delete_head = heads
            .iter()
            .find(|operation| operation.operation_id == delete_group)
            .expect("delete head");
        assert_eq!(delete_head.status, "succeeded");
        assert_eq!(delete_head.current_value, 2);
        assert_eq!(delete_head.total_value, Some(2));
    }

    #[test]
    fn partial_move_failure_keeps_monotonic_group_progress() {
        let env = TestEnv::new("move_partial_failure");
        let target = env.add_folder(env.root_folder_id, "target");
        let first = env.add_file(env.root_folder_id, "first.jpg");
        let second = env.add_file(env.root_folder_id, "second.jpg");
        let third = env.add_file(env.root_folder_id, "third.jpg");
        let _conflict = env.add_file(target, "second.jpg");

        let error = move_items(
            &env.database,
            MoveRequest {
                file_ids: vec![first, second, third],
                folder_ids: vec![],
                target_folder_id: target,
            },
        )
        .expect_err("second item must conflict");
        assert_eq!(error.code, FsOpsErrorCode::NameConflict);

        let guard = env.database.lock().expect("db lock");
        let operations = guard
            .notification_heads_for_test()
            .expect("notification heads")
            .into_iter()
            .filter(|operation| operation.category == "file_operation")
            .collect::<Vec<_>>();
        assert_eq!(operations.len(), 1);
        let operation = &operations[0];
        assert_eq!(operation.kind, "move");
        assert_eq!(operation.status, "failed");
        assert_eq!(operation.current_value, 3);
        assert_eq!(operation.total_value, Some(3));
        assert_eq!(operation.error_code.as_deref(), Some("name_conflict"));
        let audit_rows: Vec<(String, String)> = guard
            .connection_for_fsops()
            .prepare(
                "SELECT operation_group_id, status FROM file_operations WHERE operation_group_id = ?1 ORDER BY id",
            )
            .expect("prepare grouped audit query")
            .query_map([&operation.operation_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .expect("query grouped audit rows")
            .collect::<rusqlite::Result<Vec<_>>>()
            .expect("collect grouped audit rows");
        assert_eq!(audit_rows.len(), 3);
        assert!(audit_rows
            .iter()
            .all(|(group_id, _)| group_id == &operation.operation_id));
        assert_eq!(
            audit_rows
                .iter()
                .filter(|(_, status)| status == "failed")
                .count(),
            1
        );
        let events = guard
            .list_notification_outbox(0, 200)
            .expect("notification outbox")
            .into_iter()
            .filter(|event| event.operation.operation_id == operation.operation_id)
            .collect::<Vec<_>>();
        assert!(events
            .windows(2)
            .all(|window| window[0].operation.current_value <= window[1].operation.current_value));
        assert_eq!(
            events.last().expect("terminal event").operation.status,
            "failed"
        );
        assert!(env.root_path.join("target").join("first.jpg").exists());
        assert!(env.root_path.join("second.jpg").exists());
        assert!(env.root_path.join("target").join("third.jpg").exists());
    }

    #[test]
    fn filesystem_failure_persists_failed_audit_and_terminal_in_one_group() {
        let env = TestEnv::new("delete_filesystem_failure");
        let file_id = env.add_file(env.root_folder_id, "missing.jpg");
        let second = env.add_file(env.root_folder_id, "second.jpg");
        let third = env.add_file(env.root_folder_id, "third.jpg");
        stdfs::remove_file(env.root_path.join("missing.jpg")).expect("remove source from disk");

        let error = delete(
            &env.database,
            DeleteRequest {
                file_ids: vec![file_id, second, third],
                folder_ids: vec![],
                permanent: true,
            },
        )
        .expect_err("filesystem delete must fail");
        assert_eq!(error.code, FsOpsErrorCode::FsError);

        let page = list_recent(&env.database, 10, None).expect("recent file operations");
        assert_eq!(page.items.len(), 3);
        let group_id = page.items[0]
            .operation_group_id
            .as_deref()
            .expect("failed operation group id");
        assert!(page
            .items
            .iter()
            .all(|audit| { audit.operation_group_id.as_deref() == Some(group_id) }));
        assert_eq!(
            page.items
                .iter()
                .filter(|audit| audit.status == "failed")
                .count(),
            1
        );
        let guard = env.database.lock().expect("db lock");
        let operation = guard
            .notification_heads_for_test()
            .expect("notification heads")
            .into_iter()
            .find(|operation| operation.operation_id == group_id)
            .expect("failed operation head");
        assert_eq!(operation.status, "failed");
        assert_eq!(operation.current_value, 3);
        assert_eq!(operation.total_value, Some(3));
        assert_eq!(operation.error_code.as_deref(), Some("fs_error"));
        assert!(!env.root_path.join("second.jpg").exists());
        assert!(!env.root_path.join("third.jpg").exists());
    }

    #[test]
    fn file_operation_json_exposes_nullable_group_id() {
        let env = TestEnv::new("legacy_operation_json");
        let file_id = env.add_file(env.root_folder_id, "legacy.jpg");
        let record = rename(
            &env.database,
            RenameRequest {
                file_id: Some(file_id),
                folder_id: None,
                new_name: "legacy-renamed.jpg".into(),
            },
        )
        .expect("rename command");
        let group_id = record
            .operation_group_id
            .clone()
            .expect("command operation group");
        let json = serde_json::to_value(record).expect("serialize grouped response");
        assert_eq!(json["operationGroupId"], group_id);

        let legacy = FileOperationRecord {
            id: 1,
            operation: "move".to_owned(),
            source_path: "old".to_owned(),
            target_path: Some("new".to_owned()),
            status: "succeeded".to_owned(),
            created_at: 1,
            finished_at: Some(2),
            error: None,
            operation_group_id: None,
            root_uuid: None,
            local_binding_uuid: None,
            binding_generation: None,
        };
        let legacy_json = serde_json::to_value(legacy).expect("serialize legacy response");
        assert!(legacy_json["operationGroupId"].is_null());
    }

    #[test]
    fn interrupted_file_operation_group_recovers_to_terminal_failure() {
        let env = TestEnv::new("file_operation_recovery");
        let group_id = journal::begin_test_group(&env.database, FileOperationKind::Move, 2)
            .expect("begin file-operation group");

        let guard = env.database.lock().expect("db lock");
        assert_eq!(
            guard
                .recover_interrupted_notification_operations()
                .expect("recover interrupted group"),
            1
        );
        let operation = guard
            .notification_heads_for_test()
            .expect("notification heads")
            .into_iter()
            .find(|operation| operation.operation_id == group_id)
            .expect("recovered group");
        assert_eq!(operation.status, "failed");
        assert_eq!(operation.origin, "recovery");
        assert_eq!(operation.error_code.as_deref(), Some("interrupted"));
        assert_eq!(operation.current_value, 0);
        assert_eq!(operation.total_value, Some(2));
        assert!(operation.completed_at.is_some());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn restart_finalizes_pending_intent_when_fs_already_completed() {
        let env = TestEnv::new_file_backed("journal_fs_done");
        let file_id = env.add_file(env.root_folder_id, "before.jpg");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                r#"
                CREATE TRIGGER fail_file_operation_finalize
                BEFORE UPDATE OF status ON file_operations
                WHEN OLD.status = 'pending' AND NEW.status <> 'pending'
                BEGIN
                  SELECT RAISE(ABORT, 'forced finalize failure');
                END;
                "#,
            )
            .expect("install finalize failure trigger");

        let error = rename(
            &env.database,
            RenameRequest {
                file_id: Some(file_id),
                folder_id: None,
                new_name: "after.jpg".into(),
            },
        )
        .expect_err("finalize failure must surface without losing the intent");
        assert_eq!(error.code, FsOpsErrorCode::FsError);
        assert!(!env.root_path.join("before.jpg").exists());
        assert!(env.root_path.join("after.jpg").exists());

        let (journal_id, group_id, status): (i64, String, String) = env
            .database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .query_row(
                "SELECT id, operation_group_id, status FROM file_operations ORDER BY id DESC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("pending journal intent");
        assert_eq!(status, "pending");
        assert!(
            list_recent(&env.database, 10, None)
                .expect("legacy recent operations")
                .items
                .is_empty(),
            "legacy API must not expose journal-only pending status"
        );
        let before_recovery = env
            .database
            .lock()
            .expect("db lock")
            .notification_heads_for_test()
            .expect("notification heads")
            .into_iter()
            .find(|operation| operation.operation_id == group_id)
            .expect("operation head before recovery");
        assert_ne!(before_recovery.status, "failed");
        let indexed_name_before_recovery: String = env
            .database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .query_row("SELECT name FROM files WHERE id = ?1", [file_id], |row| {
                row.get(0)
            })
            .expect("index update must have rolled back with finalize");
        assert_eq!(indexed_name_before_recovery, "before.jpg");

        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch("DROP TRIGGER fail_file_operation_finalize;")
            .expect("remove finalize failure trigger");
        env.run_startup_recovery().await;

        let guard = env.database.lock().expect("db lock");
        let recovered_status: String = guard
            .connection_for_fsops()
            .query_row(
                "SELECT status FROM file_operations WHERE id = ?1",
                [journal_id],
                |row| row.get(0),
            )
            .expect("recovered journal status");
        let indexed_name: String = guard
            .connection_for_fsops()
            .query_row("SELECT name FROM files WHERE id = ?1", [file_id], |row| {
                row.get(0)
            })
            .expect("reconciled file row");
        let recovered = guard
            .notification_heads_for_test()
            .expect("notification heads")
            .into_iter()
            .find(|operation| operation.operation_id == group_id)
            .expect("recovered operation head");
        assert_eq!(recovered_status, "succeeded");
        assert_eq!(indexed_name, "after.jpg");
        assert_eq!(recovered.status, "succeeded");
        assert_eq!(recovered.current_value, 1);
        assert_eq!(recovered.total_value, Some(1));
        let terminal_event = guard
            .list_notification_outbox(0, 200)
            .expect("notification outbox")
            .into_iter()
            .filter(|event| event.operation.operation_id == group_id)
            .last()
            .expect("terminal recovery outbox event");
        assert_eq!(terminal_event.operation.status, "succeeded");
        assert_eq!(terminal_event.operation.current_value, 1);
        assert_eq!(terminal_event.operation.total_value, Some(1));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn finalize_failure_repairs_in_process_after_fault_clears() {
        let env = TestEnv::new_file_backed("journal_in_process_finalize_repair");
        let file_id = env.add_file(env.root_folder_id, "old.jpg");
        let writer = crate::db::DbWriter::spawn(env.reopened_database());
        let wake = env
            .database
            .lock()
            .expect("db lock")
            .notification_outbox_wake();
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                r#"
                CREATE TRIGGER fail_file_operation_finalize
                BEFORE UPDATE OF status ON file_operations
                WHEN OLD.status = 'pending' AND NEW.status = 'succeeded'
                BEGIN
                  SELECT RAISE(ABORT, 'forced finalize failure');
                END;
                "#,
            )
            .expect("install finalize failure trigger");

        tokio::task::block_in_place(|| {
            rename_with_writer(
                &env.database,
                &writer,
                RenameRequest {
                    file_id: Some(file_id),
                    folder_id: None,
                    new_name: "new.jpg".to_owned(),
                },
            )
        })
        .expect_err("finalize failure must surface to the command");
        let _ = tokio::time::timeout(std::time::Duration::from_millis(5), wake.notified()).await;
        assert!(env.root_path.join("new.jpg").exists());
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch("DROP TRIGGER fail_file_operation_finalize;")
            .expect("remove finalize failure trigger");

        let repair_wake = tokio::time::timeout(std::time::Duration::from_secs(3), wake.notified());
        let repaired = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                let state: Option<(String, String, String)> = env
                    .database
                    .lock()
                    .expect("db lock")
                    .connection_for_fsops()
                    .query_row(
                        r#"SELECT file_operations.status, files.name,
                                  notification_operation_heads.status
                           FROM file_operations
                           JOIN files ON files.id = file_operations.entity_id
                           JOIN notification_operation_heads
                             ON notification_operation_heads.operation_id = file_operations.operation_group_id
                           ORDER BY file_operations.id DESC LIMIT 1"#,
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )
                    .optional()
                    .expect("read repair state");
                if state.as_ref().is_some_and(|state| {
                    state.0 == "succeeded" && state.1 == "new.jpg" && state.2 == "succeeded"
                }) {
                    break state;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        });
        let (repair_wake, repaired) = tokio::join!(repair_wake, repaired);
        assert!(
            repair_wake.is_ok(),
            "repair commit did not wake the main Database notify"
        );
        assert!(
            repaired.is_ok(),
            "pending journal was not repaired in process"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn mark_failure_repairs_in_process_after_fault_clears() {
        let env = TestEnv::new_file_backed("journal_in_process_mark_repair");
        let file_id = env.add_file(env.root_folder_id, "old.jpg");
        let writer = crate::db::DbWriter::spawn(env.reopened_database());
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                r#"
                CREATE TRIGGER fail_file_operation_mark
                BEFORE UPDATE OF attempt_count ON file_operations
                WHEN OLD.status = 'pending'
                BEGIN
                  SELECT RAISE(ABORT, 'forced mark failure');
                END;
                "#,
            )
            .expect("install mark failure trigger");

        tokio::task::block_in_place(|| {
            rename_with_writer(
                &env.database,
                &writer,
                RenameRequest {
                    file_id: Some(file_id),
                    folder_id: None,
                    new_name: "new.jpg".to_owned(),
                },
            )
        })
        .expect_err("mark failure must surface to the command");
        assert!(env.root_path.join("old.jpg").exists());
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch("DROP TRIGGER fail_file_operation_mark;")
            .expect("remove mark failure trigger");

        let repaired = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                let state: (String, String) = env
                    .database
                    .lock()
                    .expect("db lock")
                    .connection_for_fsops()
                    .query_row(
                        r#"SELECT file_operations.status, files.name
                           FROM file_operations
                           JOIN files ON files.id = file_operations.entity_id
                           ORDER BY file_operations.id DESC LIMIT 1"#,
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .expect("read mark repair state");
                if state.0 == "succeeded" && state.1 == "new.jpg" {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await;
        assert!(
            repaired.is_ok(),
            "prepared journal was not repaired in process"
        );
        assert!(env.root_path.join("new.jpg").exists());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn recovery_merges_watcher_duplicate_created_after_filesystem_rename() {
        let env = TestEnv::new_file_backed("journal_watcher_duplicate");
        let original_id = env.add_file(env.root_folder_id, "before.jpg");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                r#"
                CREATE TRIGGER fail_file_operation_finalize
                BEFORE UPDATE OF status ON file_operations
                WHEN OLD.status = 'pending' AND NEW.status <> 'pending'
                BEGIN
                  SELECT RAISE(ABORT, 'forced finalize failure');
                END;
                "#,
            )
            .expect("install finalize failure trigger");
        rename(
            &env.database,
            RenameRequest {
                file_id: Some(original_id),
                folder_id: None,
                new_name: "after.jpg".to_owned(),
            },
        )
        .expect_err("filesystem rename must precede forced finalize failure");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch("DROP TRIGGER fail_file_operation_finalize;")
            .expect("remove finalize failure trigger");
        let watcher_duplicate_id = env
            .database
            .lock()
            .expect("db lock")
            .upsert_file(FileUpsert {
                root_id: env.root_id,
                folder_id: env.root_folder_id,
                name: "after.jpg".to_owned(),
                ext: ".jpg".to_owned(),
                size: 1,
                mtime: 2,
                ctime: None,
                file_key: None,
            })
            .expect("simulate watcher indexing the completed target");
        assert_ne!(watcher_duplicate_id, original_id);
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute(
                "UPDATE files SET status = 'missing' WHERE id = ?1",
                [original_id],
            )
            .expect("simulate watcher marking the old path missing");

        env.run_startup_recovery().await;

        let guard = env.database.lock().expect("db lock");
        let rows = guard
            .connection_for_fsops()
            .prepare("SELECT id, name, status FROM files WHERE folder_id = ?1 ORDER BY id")
            .expect("prepare file query")
            .query_map([env.root_folder_id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .expect("query files")
            .collect::<rusqlite::Result<Vec<_>>>()
            .expect("collect files");
        assert_eq!(
            rows,
            [(original_id, "after.jpg".to_owned(), "active".to_owned())]
        );
        let audit_status: String = guard
            .connection_for_fsops()
            .query_row(
                "SELECT status FROM file_operations ORDER BY id DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .expect("recovered audit");
        assert_eq!(audit_status, "succeeded");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn restart_retries_pending_intent_when_fs_not_started() {
        let env = TestEnv::new_file_backed("journal_fs_not_started");
        let file_id = env.add_file(env.root_folder_id, "before.jpg");
        let source = env.root_path.join("before.jpg");
        let target = env.root_path.join("after.jpg");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                r#"
                CREATE TRIGGER fail_file_operation_attempt
                BEFORE UPDATE OF attempt_count ON file_operations
                WHEN OLD.status = 'pending'
                BEGIN
                  SELECT RAISE(ABORT, 'forced pre-execution stop');
                END;
                "#,
            )
            .expect("install attempt failure trigger");
        rename(
            &env.database,
            RenameRequest {
                file_id: Some(file_id),
                folder_id: None,
                new_name: "after.jpg".to_owned(),
            },
        )
        .expect_err("attempt transition must stop before filesystem work");
        let group_id: String = env
            .database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .query_row(
                "SELECT operation_group_id FROM file_operations ORDER BY id DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .expect("prepared rename group");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch("DROP TRIGGER fail_file_operation_attempt;")
            .expect("remove attempt failure trigger");

        env.run_startup_recovery().await;

        assert!(!source.exists());
        assert!(target.exists());
        let guard = env.database.lock().expect("db lock");
        let (status, attempt_count): (String, i64) = guard
            .connection_for_fsops()
            .query_row(
                "SELECT status, attempt_count FROM file_operations WHERE operation_group_id = ?1",
                [&group_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("recovered journal row");
        let indexed_name: String = guard
            .connection_for_fsops()
            .query_row("SELECT name FROM files WHERE id = ?1", [file_id], |row| {
                row.get(0)
            })
            .expect("reconciled file row");
        let recovered = guard
            .notification_heads_for_test()
            .expect("notification heads")
            .into_iter()
            .find(|operation| operation.operation_id == group_id)
            .expect("recovered operation head");
        assert_eq!(status, "succeeded");
        assert!(attempt_count >= 1);
        assert_eq!(indexed_name, "after.jpg");
        assert_eq!(recovered.status, "succeeded");
        assert_eq!(recovered.current_value, 1);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn restart_records_failed_retry_for_unexecutable_pending_intent() {
        let env = TestEnv::new_file_backed("journal_retry_failure");
        let file_id = env.add_file(env.root_folder_id, "before.jpg");
        let source = env.root_path.join("before.jpg");
        let target = env.root_path.join("missing-parent").join("after.jpg");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                r#"
                CREATE TRIGGER fail_file_operation_attempt
                BEFORE UPDATE OF attempt_count ON file_operations
                WHEN OLD.status = 'pending'
                BEGIN
                  SELECT RAISE(ABORT, 'forced pre-execution stop');
                END;
                "#,
            )
            .expect("install attempt failure trigger");
        rename(
            &env.database,
            RenameRequest {
                file_id: Some(file_id),
                folder_id: None,
                new_name: "after.jpg".to_owned(),
            },
        )
        .expect_err("attempt transition must stop before filesystem work");
        let group_id: String = {
            let guard = env.database.lock().expect("db lock");
            let group_id = guard
                .connection_for_fsops()
                .query_row(
                    "SELECT operation_group_id FROM file_operations ORDER BY id DESC LIMIT 1",
                    [],
                    |row| row.get(0),
                )
                .expect("prepared rename group");
            guard
                .connection_for_fsops()
                .execute(
                    "UPDATE file_operations SET target_path = ?1 WHERE operation_group_id = ?2",
                    params![target.to_string_lossy(), group_id],
                )
                .expect("redirect prepared target to missing parent");
            guard
                .connection_for_fsops()
                .execute_batch("DROP TRIGGER fail_file_operation_attempt;")
                .expect("remove attempt failure trigger");
            group_id
        };

        env.run_startup_recovery().await;

        assert!(source.exists());
        assert!(!target.exists());
        let guard = env.database.lock().expect("db lock");
        let (status, attempt_count, error_code): (String, i64, Option<String>) = guard
            .connection_for_fsops()
            .query_row(
                "SELECT status, attempt_count, error_code FROM file_operations WHERE operation_group_id = ?1",
                [&group_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("failed recovered journal row");
        let recovered = guard
            .notification_heads_for_test()
            .expect("notification heads")
            .into_iter()
            .find(|operation| operation.operation_id == group_id)
            .expect("failed recovered operation head");
        assert_eq!(status, "failed");
        assert_eq!(attempt_count, 0);
        assert_eq!(error_code.as_deref(), Some("interrupted"));
        assert_eq!(recovered.status, "failed");
        assert_eq!(recovered.current_value, 1);
        assert_eq!(recovered.total_value, Some(1));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn prepared_move_refuses_replaced_target_parent_and_stays_in_root() {
        let env = TestEnv::new_file_backed("journal_target_parent_replaced");
        let file_id = env.add_file(env.root_folder_id, "source.jpg");
        let target_id = env.add_folder(env.root_folder_id, "target");
        let target_path = env.root_path.join("target");
        let outside = unique_temp_dir("journal_target_parent_outside");
        stdfs::create_dir_all(&outside).expect("create outside directory");
        let displaced_target = outside.join("displaced-target");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                r#"
                CREATE TRIGGER fail_file_operation_attempt
                BEFORE UPDATE OF attempt_count ON file_operations
                WHEN OLD.status = 'pending'
                BEGIN
                  SELECT RAISE(ABORT, 'forced pre-execution stop');
                END;
                "#,
            )
            .expect("install attempt failure trigger");

        move_items(
            &env.database,
            MoveRequest {
                file_ids: vec![file_id],
                folder_ids: Vec::new(),
                target_folder_id: target_id,
            },
        )
        .expect_err("attempt transition must stop before filesystem work");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch("DROP TRIGGER fail_file_operation_attempt;")
            .expect("remove attempt failure trigger");
        stdfs::rename(&target_path, &displaced_target).expect("move original target outside");
        stdfs::create_dir(&target_path).expect("replace target parent at original path");

        env.run_startup_recovery().await;

        assert!(env.root_path.join("source.jpg").exists());
        assert!(!target_path.join("source.jpg").exists());
        assert!(!displaced_target.join("source.jpg").exists());
        let guard = env.database.lock().expect("db lock");
        let (status, error_code): (String, Option<String>) = guard
            .connection_for_fsops()
            .query_row(
                "SELECT status, error_code FROM file_operations ORDER BY id DESC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("move audit");
        assert_eq!(status, "failed");
        assert_eq!(error_code.as_deref(), Some("interrupted"));
        drop(guard);
        let _ = stdfs::remove_dir_all(outside);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn startup_recovery_ignores_legacy_pending_audit_without_journal_metadata() {
        let env = TestEnv::new_file_backed("legacy_pending_audit");
        let audit_id = env
            .database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .query_row(
                r#"INSERT INTO file_operations(
                     operation, source_path, target_path, status, created_at
                   ) VALUES ('rename', 'legacy-old', 'legacy-new', 'pending', 1)
                   RETURNING id"#,
                [],
                |row| row.get::<_, i64>(0),
            )
            .expect("seed pre-journal pending audit");

        env.run_startup_recovery().await;

        let guard = env.database.lock().expect("db lock");
        let row: (String, Option<String>, Option<String>) = guard
            .connection_for_fsops()
            .query_row(
                "SELECT status, operation_group_id, entity_kind FROM file_operations WHERE id = ?1",
                [audit_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("legacy audit survives startup recovery");
        assert_eq!(row, ("pending".to_owned(), None, None));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn restart_recovers_executed_file_and_prepared_folder_move_in_one_group() {
        let env = TestEnv::new_file_backed("journal_move_file_folder");
        let target_id = env.add_folder(env.root_folder_id, "target");
        let file_id = env.add_file(env.root_folder_id, "loose.jpg");
        let folder_id = env.add_folder(env.root_folder_id, "album");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                r#"
                CREATE TRIGGER fail_file_operation_finalize
                BEFORE UPDATE OF status ON file_operations
                WHEN OLD.status = 'pending' AND NEW.status <> 'pending'
                BEGIN
                  SELECT RAISE(ABORT, 'forced finalize failure');
                END;
                "#,
            )
            .expect("install finalize failure trigger");

        move_items(
            &env.database,
            MoveRequest {
                file_ids: vec![file_id],
                folder_ids: vec![folder_id],
                target_folder_id: target_id,
            },
        )
        .expect_err("first finalize must fail after the file move");
        assert!(env.root_path.join("target").join("loose.jpg").exists());
        assert!(env.root_path.join("album").exists());

        let (group_id, phases): (String, Vec<String>) = {
            let guard = env.database.lock().expect("db lock");
            let group_id: String = guard
                .connection_for_fsops()
                .query_row(
                    "SELECT operation_group_id FROM file_operations ORDER BY id LIMIT 1",
                    [],
                    |row| row.get(0),
                )
                .expect("move group id");
            let phases = guard
                .connection_for_fsops()
                .prepare(
                    "SELECT journal_phase FROM file_operations WHERE operation_group_id = ?1 ORDER BY id",
                )
                .expect("prepare phase query")
                .query_map([&group_id], |row| row.get::<_, String>(0))
                .expect("query journal phases")
                .collect::<rusqlite::Result<Vec<_>>>()
                .expect("collect journal phases");
            (group_id, phases)
        };
        assert_eq!(phases, ["executing", "prepared"]);

        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch("DROP TRIGGER fail_file_operation_finalize;")
            .expect("remove finalize failure trigger");
        env.run_startup_recovery().await;

        assert!(env.root_path.join("target").join("loose.jpg").exists());
        assert!(env.root_path.join("target").join("album").exists());
        let guard = env.database.lock().expect("db lock");
        let indexed_file_folder: i64 = guard
            .connection_for_fsops()
            .query_row(
                "SELECT folder_id FROM files WHERE id = ?1",
                [file_id],
                |row| row.get(0),
            )
            .expect("moved file index");
        let indexed_parent: i64 = guard
            .connection_for_fsops()
            .query_row(
                "SELECT parent_id FROM folders WHERE id = ?1",
                [folder_id],
                |row| row.get(0),
            )
            .expect("moved folder index");
        let audit_rows = guard
            .connection_for_fsops()
            .prepare(
                "SELECT status, error_code, error FROM file_operations WHERE operation_group_id = ?1 ORDER BY id",
            )
            .expect("prepare status query")
            .query_map([&group_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })
            .expect("query statuses")
            .collect::<rusqlite::Result<Vec<_>>>()
            .expect("collect statuses");
        let head = guard
            .notification_heads_for_test()
            .expect("notification heads")
            .into_iter()
            .find(|operation| operation.operation_id == group_id)
            .expect("move operation head");
        assert_eq!(
            indexed_file_folder, target_id,
            "move recovery audits: {audit_rows:?}"
        );
        assert_eq!(
            indexed_parent, target_id,
            "move recovery audits: {audit_rows:?}"
        );
        assert_eq!(
            audit_rows
                .iter()
                .map(|(status, _, _)| status.as_str())
                .collect::<Vec<_>>(),
            ["succeeded", "succeeded"]
        );
        assert_eq!(head.status, "succeeded");
        assert_eq!(head.current_value, 2);
        assert_eq!(head.total_value, Some(2));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn restart_finalizes_completed_permanent_delete_without_replaying_it() {
        let env = TestEnv::new_file_backed("journal_delete_completed");
        let file_id = env.add_file(env.root_folder_id, "remove.jpg");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                r#"
                CREATE TRIGGER fail_file_operation_finalize
                BEFORE UPDATE OF status ON file_operations
                WHEN OLD.status = 'pending' AND NEW.status <> 'pending'
                BEGIN
                  SELECT RAISE(ABORT, 'forced finalize failure');
                END;
                "#,
            )
            .expect("install finalize failure trigger");

        delete(
            &env.database,
            DeleteRequest {
                file_ids: vec![file_id],
                folder_ids: vec![],
                permanent: true,
            },
        )
        .expect_err("finalize failure leaves an executing delete intent");
        assert!(!env.root_path.join("remove.jpg").exists());
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch("DROP TRIGGER fail_file_operation_finalize;")
            .expect("remove finalize failure trigger");

        env.run_startup_recovery().await;

        let guard = env.database.lock().expect("db lock");
        let file_status: String = guard
            .connection_for_fsops()
            .query_row("SELECT status FROM files WHERE id = ?1", [file_id], |row| {
                row.get(0)
            })
            .expect("deleted file index status");
        let audit: (String, String) = guard
            .connection_for_fsops()
            .query_row(
                "SELECT status, journal_phase FROM file_operations ORDER BY id DESC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("recovered delete audit");
        assert_eq!(file_status, "deleted");
        assert_eq!(audit, ("succeeded".to_owned(), "executing".to_owned()));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn restart_resumes_handle_staged_recycle_without_leaving_an_orphan() {
        let env = TestEnv::new_file_backed("journal_recycle_staged");
        let file_id = env.add_file(env.root_folder_id, "recycle.jpg");
        let source = env.root_path.join("recycle.jpg");
        let staging = env
            .root_path
            .join(format!(".mangoo-recycle-{}", uuid::Uuid::now_v7()));
        let identity = super::platform::VerifiedSource::open(&source)
            .expect("open source identity")
            .identity()
            .to_owned();
        let group_id =
            super::journal::begin_test_group(&env.database, FileOperationKind::DeleteRecycle, 1)
                .expect("begin recycle group");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute(
                r#"INSERT INTO file_operations(
                     operation, source_path, target_path, status, created_at,
                     operation_group_id, entity_kind, entity_id, root_id,
                     attempt_count, journal_phase, source_identity,
                     target_parent_identity, staging_identity, recycle_phase
                   ) VALUES ('delete_recycle', ?1, ?2, 'pending', unixepoch(),
                             ?3, 'file', ?4, ?5, 1, 'executing', ?6,
                             ?7, ?6, 'staged')"#,
                params![
                    source.to_string_lossy(),
                    staging.to_string_lossy(),
                    group_id,
                    file_id,
                    env.root_id,
                    identity,
                    super::platform::VerifiedTargetParent::open(&env.root_path)
                        .expect("open staging parent identity")
                        .identity()
                ],
            )
            .expect("insert staged recycle journal");
        super::platform::VerifiedSource::open(&source)
            .expect("open source for staging")
            .rename_no_replace(
                &super::platform::VerifiedTargetParent::open(&env.root_path)
                    .expect("open staging parent"),
                staging.file_name().expect("staging leaf"),
            )
            .expect("simulate crash after handle staging");

        env.run_startup_recovery().await;

        assert!(!source.exists(), "recycled source returned unexpectedly");
        assert!(
            !staging.exists(),
            "recycle staging orphan survived recovery"
        );
        let guard = env.database.lock().expect("db lock");
        let status: String = guard
            .connection_for_fsops()
            .query_row(
                "SELECT status FROM file_operations WHERE operation_group_id = ?1",
                [&group_id],
                |row| row.get(0),
            )
            .expect("recycle audit status");
        assert_eq!(status, "succeeded");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn restart_refuses_replaced_recycle_staging_object() {
        let env = TestEnv::new_file_backed("journal_recycle_replaced_staging");
        let file_id = env.add_file(env.root_folder_id, "recycle.jpg");
        let source = env.root_path.join("recycle.jpg");
        let staging = env.root_path.join(".mangoo-recycle-staging");
        let displaced = env.root_path.join("displaced-original.jpg");
        let source_handle =
            super::platform::VerifiedSource::open(&source).expect("open protected source");
        let identity = source_handle.identity().to_owned();
        let target_parent = super::platform::VerifiedTargetParent::open(&env.root_path)
            .expect("open staging parent");
        let target_parent_identity = target_parent.identity().to_owned();
        let group_id =
            super::journal::begin_test_group(&env.database, FileOperationKind::DeleteRecycle, 1)
                .expect("begin recycle group");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute(
                r#"INSERT INTO file_operations(
                     operation, source_path, target_path, status, created_at,
                     operation_group_id, entity_kind, entity_id, root_id,
                     attempt_count, journal_phase, source_identity,
                     target_parent_identity, staging_identity, recycle_phase
                   ) VALUES ('delete_recycle', ?1, ?2, 'pending', unixepoch(),
                             ?3, 'file', ?4, ?5, 1, 'executing', ?6,
                             ?7, ?6, 'staged')"#,
                params![
                    source.to_string_lossy(),
                    staging.to_string_lossy(),
                    group_id,
                    file_id,
                    env.root_id,
                    identity,
                    target_parent_identity
                ],
            )
            .expect("insert staged recycle journal");
        source_handle
            .rename_no_replace(&target_parent, staging.file_name().expect("staging leaf"))
            .expect("stage original");
        drop(source_handle);
        stdfs::rename(&staging, &displaced).expect("move staged original aside");
        stdfs::write(&staging, b"replacement").expect("write staging replacement");

        env.run_startup_recovery().await;

        assert_eq!(
            stdfs::read(&staging).expect("replacement survives"),
            b"replacement"
        );
        assert_eq!(stdfs::read(&displaced).expect("original survives"), b"x");
        let guard = env.database.lock().expect("db lock");
        let (status, error_code): (String, Option<String>) = guard
            .connection_for_fsops()
            .query_row(
                "SELECT status, error_code FROM file_operations WHERE operation_group_id = ?1",
                [&group_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("recycle audit");
        assert_eq!(status, "failed");
        assert_eq!(error_code.as_deref(), Some("interrupted"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn restart_does_not_succeed_when_staged_recycle_object_was_moved() {
        let env = TestEnv::new_file_backed("journal_recycle_moved_staging");
        let file_id = env.add_file(env.root_folder_id, "recycle.jpg");
        let source = env.root_path.join("recycle.jpg");
        let staging = env.root_path.join(".mangoo-recycle-staging");
        let displaced = env.root_path.join("externally-moved-original.jpg");
        let source_handle =
            super::platform::VerifiedSource::open(&source).expect("open protected source");
        let identity = source_handle.identity().to_owned();
        let target_parent = super::platform::VerifiedTargetParent::open(&env.root_path)
            .expect("open staging parent");
        let group_id =
            super::journal::begin_test_group(&env.database, FileOperationKind::DeleteRecycle, 1)
                .expect("begin recycle group");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute(
                r#"INSERT INTO file_operations(
                     operation, source_path, target_path, status, created_at,
                     operation_group_id, entity_kind, entity_id, root_id,
                     attempt_count, journal_phase, source_identity,
                     target_parent_identity, staging_identity, recycle_phase
                   ) VALUES ('delete_recycle', ?1, ?2, 'pending', unixepoch(),
                             ?3, 'file', ?4, ?5, 1, 'executing', ?6,
                             ?7, ?6, 'staged')"#,
                params![
                    source.to_string_lossy(),
                    staging.to_string_lossy(),
                    group_id,
                    file_id,
                    env.root_id,
                    identity,
                    target_parent.identity()
                ],
            )
            .expect("insert staged recycle journal");
        source_handle
            .rename_no_replace(&target_parent, staging.file_name().expect("staging leaf"))
            .expect("stage original");
        drop(source_handle);
        stdfs::rename(&staging, &displaced).expect("move staged object away");

        env.run_startup_recovery().await;

        assert_eq!(
            stdfs::read(&displaced).expect("moved original survives"),
            b"x"
        );
        assert!(!staging.exists());
        let guard = env.database.lock().expect("db lock");
        let (status, error_code): (String, Option<String>) = guard
            .connection_for_fsops()
            .query_row(
                "SELECT status, error_code FROM file_operations WHERE operation_group_id = ?1",
                [&group_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("recycle audit");
        assert_eq!(status, "failed");
        assert_eq!(error_code.as_deref(), Some("interrupted"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn restart_finalizes_only_durably_completed_shell_recycle() {
        let env = TestEnv::new_file_backed("journal_recycle_shell_completed");
        let file_id = env.add_file(env.root_folder_id, "recycle.jpg");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                r#"
                CREATE TRIGGER fail_file_operation_finalize
                BEFORE UPDATE OF status ON file_operations
                WHEN OLD.status = 'pending' AND NEW.status = 'succeeded'
                BEGIN
                  SELECT RAISE(ABORT, 'forced finalize failure');
                END;
                "#,
            )
            .expect("install finalize failure trigger");

        delete(
            &env.database,
            DeleteRequest {
                file_ids: vec![file_id],
                folder_ids: Vec::new(),
                permanent: false,
            },
        )
        .expect_err("finalize failure must leave the completed recycle pending");
        {
            let guard = env.database.lock().expect("db lock");
            let (status, recycle_phase): (String, String) = guard
                .connection_for_fsops()
                .query_row(
                    "SELECT status, recycle_phase FROM file_operations ORDER BY id DESC LIMIT 1",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .expect("pending recycle journal");
            assert_eq!(status, "pending");
            assert_eq!(recycle_phase, "shell_completed");
            guard
                .connection_for_fsops()
                .execute_batch("DROP TRIGGER fail_file_operation_finalize;")
                .expect("remove finalize failure trigger");
        }

        env.run_startup_recovery().await;

        let guard = env.database.lock().expect("db lock");
        let (audit_status, file_status): (String, String) = guard
            .connection_for_fsops()
            .query_row(
                r#"SELECT file_operations.status, files.status
                   FROM file_operations
                   JOIN files ON files.id = file_operations.entity_id
                   ORDER BY file_operations.id DESC LIMIT 1"#,
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("recovered recycle state");
        assert_eq!(audit_status, "succeeded");
        assert_eq!(file_status, "deleted");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn prepared_permanent_delete_recovery_refuses_disabled_root() {
        let env = TestEnv::new_file_backed("journal_delete_disabled_root");
        let file_id = env.add_file(env.root_folder_id, "keep.jpg");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                r#"
                CREATE TRIGGER fail_file_operation_attempt
                BEFORE UPDATE OF attempt_count ON file_operations
                WHEN OLD.status = 'pending'
                BEGIN
                  SELECT RAISE(ABORT, 'forced pre-execution stop');
                END;
                "#,
            )
            .expect("install attempt failure trigger");

        delete(
            &env.database,
            DeleteRequest {
                file_ids: vec![file_id],
                folder_ids: vec![],
                permanent: true,
            },
        )
        .expect_err("attempt transition must stop before filesystem work");
        assert!(env.root_path.join("keep.jpg").exists());
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch("DROP TRIGGER fail_file_operation_attempt;")
            .expect("remove attempt failure trigger");
        env.database
            .lock()
            .expect("db lock")
            .disable_root(env.root_id)
            .expect("disable root");

        env.run_startup_recovery().await;

        assert!(env.root_path.join("keep.jpg").exists());
        let guard = env.database.lock().expect("db lock");
        let audit: (String, Option<String>, String) = guard
            .connection_for_fsops()
            .query_row(
                "SELECT status, error_code, journal_phase FROM file_operations ORDER BY id DESC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("disabled-root audit");
        assert_eq!(audit.0, "failed");
        assert_eq!(audit.1.as_deref(), Some("outside_root"));
        assert_eq!(audit.2, "prepared");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn prepared_permanent_delete_recovery_refuses_pending_delete_root() {
        let env = TestEnv::new_file_backed("journal_delete_pending_root");
        let file_id = env.add_file(env.root_folder_id, "keep.jpg");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                r#"
                CREATE TRIGGER fail_file_operation_attempt
                BEFORE UPDATE OF attempt_count ON file_operations
                WHEN OLD.status = 'pending'
                BEGIN
                  SELECT RAISE(ABORT, 'forced pre-execution stop');
                END;
                "#,
            )
            .expect("install attempt failure trigger");
        delete(
            &env.database,
            DeleteRequest {
                file_ids: vec![file_id],
                folder_ids: vec![],
                permanent: true,
            },
        )
        .expect_err("attempt transition must stop before filesystem work");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                "DROP TRIGGER fail_file_operation_attempt; UPDATE roots SET pending_delete_at = 1, enabled = 1;",
            )
            .expect("mark root pending delete while retaining enabled flag");

        env.run_startup_recovery().await;

        assert!(env.root_path.join("keep.jpg").exists());
        let guard = env.database.lock().expect("db lock");
        let audit: (String, Option<String>) = guard
            .connection_for_fsops()
            .query_row(
                "SELECT status, error_code FROM file_operations ORDER BY id DESC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("pending-delete-root audit");
        assert_eq!(audit.0, "failed");
        assert_eq!(audit.1.as_deref(), Some("outside_root"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn executing_permanent_delete_with_existing_source_is_not_replayed() {
        let env = TestEnv::new_file_backed("journal_delete_executing_unknown");
        let file_id = env.add_file(env.root_folder_id, "keep.jpg");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                r#"
                CREATE TRIGGER fail_file_operation_attempt
                BEFORE UPDATE OF attempt_count ON file_operations
                WHEN OLD.status = 'pending'
                BEGIN
                  SELECT RAISE(ABORT, 'forced pre-execution stop');
                END;
                "#,
            )
            .expect("install attempt failure trigger");
        delete(
            &env.database,
            DeleteRequest {
                file_ids: vec![file_id],
                folder_ids: vec![],
                permanent: true,
            },
        )
        .expect_err("attempt transition must stop before filesystem work");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                "DROP TRIGGER fail_file_operation_attempt; UPDATE file_operations SET journal_phase = 'executing', attempt_count = 1;",
            )
            .expect("simulate crash after executing phase commit and before syscall");

        env.run_startup_recovery().await;

        assert!(env.root_path.join("keep.jpg").exists());
        let guard = env.database.lock().expect("db lock");
        let audit: (String, Option<String>, i64) = guard
            .connection_for_fsops()
            .query_row(
                "SELECT status, error_code, attempt_count FROM file_operations ORDER BY id DESC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("executing unknown audit");
        assert_eq!(audit.0, "failed");
        assert_eq!(audit.1.as_deref(), Some("interrupted"));
        assert_eq!(audit.2, 1, "startup must not issue another delete attempt");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn prepared_permanent_delete_without_persisted_identity_is_interrupted() {
        let env = TestEnv::new_file_backed("journal_delete_missing_identity");
        let file_id = env.add_file(env.root_folder_id, "keep.jpg");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                r#"
                CREATE TRIGGER fail_file_operation_attempt
                BEFORE UPDATE OF attempt_count ON file_operations
                WHEN OLD.status = 'pending'
                BEGIN
                  SELECT RAISE(ABORT, 'forced pre-execution stop');
                END;
                "#,
            )
            .expect("install attempt failure trigger");
        delete(
            &env.database,
            DeleteRequest {
                file_ids: vec![file_id],
                folder_ids: vec![],
                permanent: true,
            },
        )
        .expect_err("attempt transition must stop before filesystem work");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                "DROP TRIGGER fail_file_operation_attempt; UPDATE file_operations SET source_identity = NULL;",
            )
            .expect("simulate prepared journal without stable identity");

        env.run_startup_recovery().await;

        assert!(env.root_path.join("keep.jpg").exists());
        let guard = env.database.lock().expect("db lock");
        let audit: (String, Option<String>) = guard
            .connection_for_fsops()
            .query_row(
                "SELECT status, error_code FROM file_operations ORDER BY id DESC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("missing-identity audit");
        assert_eq!(audit.0, "failed");
        assert_eq!(audit.1.as_deref(), Some("interrupted"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn prepared_permanent_delete_refuses_regular_same_path_replacement() {
        let env = TestEnv::new_file_backed("journal_delete_regular_replacement");
        let file_id = env.add_file(env.root_folder_id, "keep.jpg");
        let source = env.root_path.join("keep.jpg");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                r#"
                CREATE TRIGGER fail_file_operation_attempt
                BEFORE UPDATE OF attempt_count ON file_operations
                WHEN OLD.status = 'pending'
                BEGIN
                  SELECT RAISE(ABORT, 'forced pre-execution stop');
                END;
                "#,
            )
            .expect("install attempt failure trigger");
        delete(
            &env.database,
            DeleteRequest {
                file_ids: vec![file_id],
                folder_ids: vec![],
                permanent: true,
            },
        )
        .expect_err("attempt transition must stop before filesystem work");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch("DROP TRIGGER fail_file_operation_attempt;")
            .expect("remove attempt failure trigger");
        stdfs::remove_file(&source).expect("remove original object");
        stdfs::write(&source, b"replacement").expect("write same-path replacement");

        env.run_startup_recovery().await;

        assert_eq!(
            stdfs::read(&source).expect("read replacement after recovery"),
            b"replacement"
        );
        let guard = env.database.lock().expect("db lock");
        let file_status: String = guard
            .connection_for_fsops()
            .query_row("SELECT status FROM files WHERE id = ?1", [file_id], |row| {
                row.get(0)
            })
            .expect("replacement index status");
        let audit: (String, Option<String>) = guard
            .connection_for_fsops()
            .query_row(
                "SELECT status, error_code FROM file_operations ORDER BY id DESC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("replacement audit");
        assert_eq!(file_status, "active");
        assert_eq!(audit.0, "failed");
        assert_eq!(audit.1.as_deref(), Some("interrupted"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn probe_error_during_delete_recovery_is_interrupted_not_succeeded() {
        let env = TestEnv::new_file_backed("journal_delete_probe_error");
        let file_id = env.add_file(env.root_folder_id, "keep.jpg");
        let group_id =
            journal::begin_test_group(&env.database, FileOperationKind::DeletePermanent, 1)
                .expect("begin operation group");
        let invalid_path = String::from("invalid\0delete-path");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute(
                r#"INSERT INTO file_operations(
                     operation, source_path, status, created_at, operation_group_id,
                     entity_kind, entity_id, root_id, attempt_count, journal_phase,
                     source_identity
                   ) VALUES ('delete_permanent', ?1, 'pending', unixepoch(), ?2,
                             'file', ?3, ?4, 1, 'executing', 'invalid-probe-test')"#,
                params![invalid_path, group_id, file_id, env.root_id],
            )
            .expect("persist unknown destructive intent");

        env.run_startup_recovery().await;
        env.run_startup_recovery().await;

        assert!(env.root_path.join("keep.jpg").exists());
        let guard = env.database.lock().expect("db lock");
        let file_status: String = guard
            .connection_for_fsops()
            .query_row("SELECT status FROM files WHERE id = ?1", [file_id], |row| {
                row.get(0)
            })
            .expect("file status");
        let audit: (String, Option<String>) = guard
            .connection_for_fsops()
            .query_row(
                "SELECT status, error_code FROM file_operations WHERE operation_group_id = ?1",
                [&group_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("probe-error audit");
        assert_eq!(file_status, "active");
        assert_eq!(audit.0, "failed");
        assert_eq!(audit.1.as_deref(), Some("interrupted"));
    }

    #[cfg(any(windows, unix))]
    #[tokio::test(flavor = "current_thread")]
    async fn prepared_folder_delete_recovery_refuses_link_or_junction_replacement() {
        let env = TestEnv::new_file_backed("journal_delete_link_replacement");
        let folder_id = env.add_folder(env.root_folder_id, "replace-me");
        let source = env.root_path.join("replace-me");
        let outside = unique_temp_dir("journal_delete_outside");
        stdfs::create_dir_all(&outside).expect("create outside target");
        stdfs::write(outside.join("keep.txt"), b"outside").expect("write outside sentinel");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch(
                r#"
                CREATE TRIGGER fail_file_operation_attempt
                BEFORE UPDATE OF attempt_count ON file_operations
                WHEN OLD.status = 'pending'
                BEGIN
                  SELECT RAISE(ABORT, 'forced pre-execution stop');
                END;
                "#,
            )
            .expect("install attempt failure trigger");

        delete(
            &env.database,
            DeleteRequest {
                file_ids: vec![],
                folder_ids: vec![folder_id],
                permanent: true,
            },
        )
        .expect_err("attempt transition must stop before filesystem work");
        env.database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .execute_batch("DROP TRIGGER fail_file_operation_attempt;")
            .expect("remove attempt failure trigger");
        stdfs::remove_dir(&source).expect("remove original empty folder");
        create_directory_link(&source, &outside);

        env.run_startup_recovery().await;

        assert!(outside.join("keep.txt").exists());
        assert!(
            source.exists(),
            "recovery must not remove the replacement link"
        );
        let guard = env.database.lock().expect("db lock");
        let audit: (String, Option<String>) = guard
            .connection_for_fsops()
            .query_row(
                "SELECT status, error_code FROM file_operations ORDER BY id DESC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("replacement audit");
        assert_eq!(audit.0, "failed");
        assert_eq!(audit.1.as_deref(), Some("symlink_refused"));
        drop(guard);
        remove_directory_link(&source);
        let _ = stdfs::remove_dir_all(&outside);
    }

    #[test]
    fn empty_item_commands_are_rejected_before_group_or_audit_creation() {
        let env = TestEnv::new("empty_commands");
        let move_error = move_items(
            &env.database,
            MoveRequest {
                file_ids: vec![],
                folder_ids: vec![],
                target_folder_id: env.root_folder_id,
            },
        )
        .expect_err("empty move is an invalid API command");
        let delete_error = delete(
            &env.database,
            DeleteRequest {
                file_ids: vec![],
                folder_ids: vec![],
                permanent: true,
            },
        )
        .expect_err("empty delete is an invalid API command");
        assert_eq!(move_error.code, FsOpsErrorCode::InvalidRequest);
        assert_eq!(delete_error.code, FsOpsErrorCode::InvalidRequest);
        let guard = env.database.lock().expect("db lock");
        let audit_count: i64 = guard
            .connection_for_fsops()
            .query_row("SELECT COUNT(*) FROM file_operations", [], |row| row.get(0))
            .expect("audit count");
        assert_eq!(audit_count, 0);
        assert!(guard
            .notification_heads_for_test()
            .expect("notification heads")
            .is_empty());
    }

    #[cfg(windows)]
    fn create_directory_link(link: &Path, target: &Path) {
        let output = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .expect("invoke mklink /J");
        assert!(
            output.status.success(),
            "mklink /J failed: {}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[cfg(unix)]
    fn create_directory_link(link: &Path, target: &Path) {
        std::os::unix::fs::symlink(target, link).expect("create directory symlink");
    }

    #[cfg(windows)]
    fn remove_directory_link(link: &Path) {
        let _ = stdfs::remove_dir(link);
    }

    #[cfg(unix)]
    fn remove_directory_link(link: &Path) {
        let _ = stdfs::remove_file(link);
    }

    #[test]
    fn list_recent_returns_descending_ids() {
        let env = TestEnv::new("list_recent");
        for index in 0..3 {
            let file_id = env.add_file(env.root_folder_id, &format!("f{index}.jpg"));
            rename(
                &env.database,
                RenameRequest {
                    file_id: Some(file_id),
                    folder_id: None,
                    new_name: format!("g{index}.jpg"),
                },
            )
            .expect("rename");
        }
        let page = list_recent(&env.database, 50, None).expect("list");
        assert!(page.items.len() >= 3);
        for window in page.items.windows(2) {
            assert!(window[0].id > window[1].id, "ids must be DESC");
        }
    }

    #[test]
    fn rename_folder_updates_disk_and_db() {
        let env = TestEnv::new("rename_folder");
        let child = env.add_folder(env.root_folder_id, "old_dir");
        env.database
            .lock()
            .unwrap()
            .update_folder_appearance(child, "camera", "#a1b2c3")
            .unwrap()
            .unwrap();
        let _file_id = env.add_file(child, "inner.jpg");
        let record = rename(
            &env.database,
            RenameRequest {
                file_id: None,
                folder_id: Some(child),
                new_name: "new_dir".into(),
            },
        )
        .expect("rename folder");
        assert_eq!(record.operation, "rename");
        assert!(env.root_path.join("new_dir").join("inner.jpg").exists());
        assert!(!env.root_path.join("old_dir").exists());
        let folder = env
            .database
            .lock()
            .unwrap()
            .list_folder_ancestors(child)
            .unwrap()
            .unwrap()
            .pop()
            .unwrap();
        assert_eq!(folder.id, child);
        assert_eq!(folder.icon.as_deref(), Some("camera"));
        assert_eq!(folder.color.as_deref(), Some("#a1b2c3"));
    }

    #[test]
    fn extension_from_name_lowercases() {
        // Match the indexer convention: scan/mod.rs lowercases the extension
        // it stores in `files.ext`. Renames must do the same so the on-disk
        // name and the DB column don't drift apart on mixed-case extensions.
        assert_eq!(extension_from_name("image.MP4"), ".mp4");
        assert_eq!(extension_from_name("photo.JPG"), ".jpg");
        assert_eq!(extension_from_name("clip.MoV"), ".mov");
        assert_eq!(extension_from_name("noext"), "");
    }

    #[test]
    fn rename_probes_typescript_and_transport_streams() {
        let env = TestEnv::new("rename_transport");
        let mut stream = vec![0; 188 * 4];
        for packet in stream.chunks_mut(188) {
            packet[0] = 0x47;
            packet[3] = 0x10;
        }
        for (from, to, bytes, expected) in [
            (
                "source.txt",
                "code.MTS",
                b"export const code = 1".as_slice(),
                None,
            ),
            (
                "recording.bin",
                "video.TS",
                stream.as_slice(),
                Some("video"),
            ),
        ] {
            let file_id = env.add_file(env.root_folder_id, from);
            stdfs::write(env.root_path.join(from), bytes).unwrap();
            let result = rename(
                &env.database,
                RenameRequest {
                    file_id: Some(file_id),
                    folder_id: None,
                    new_name: to.into(),
                },
            )
            .unwrap();
            assert_eq!(result.status, "succeeded");
            let file = env
                .database
                .lock()
                .unwrap()
                .get_media(file_id)
                .unwrap()
                .unwrap();
            assert_eq!(file.kind.as_deref(), expected);
        }
    }

    #[test]
    fn rename_to_mixed_case_extension_stores_lowercase_ext() {
        let env = TestEnv::new("rename_mixed_case_ext");
        let file_id = env.add_file(env.root_folder_id, "image.jpg");
        let record = rename(
            &env.database,
            RenameRequest {
                file_id: Some(file_id),
                folder_id: None,
                new_name: "image.MP4".into(),
            },
        )
        .expect("rename");
        assert_eq!(record.status, "succeeded");
        assert!(
            env.root_path.join("image.MP4").exists(),
            "renamed path missing; directory entries: {:?}",
            stdfs::read_dir(&env.root_path)
                .expect("read root entries")
                .map(|entry| entry.expect("root entry").file_name())
                .collect::<Vec<_>>()
        );

        // The on-disk name preserves user-typed case but `files.ext` must
        // be lowercased to agree with the rest of the indexer.
        let ext: String = env
            .database
            .lock()
            .expect("db lock")
            .connection_for_fsops()
            .query_row(
                "SELECT ext FROM files WHERE id = ?1",
                params![file_id],
                |row| row.get::<_, String>(0),
            )
            .expect("read ext");
        assert_eq!(ext, ".mp4");
        assert_eq!(
            env.database
                .lock()
                .unwrap()
                .get_media(file_id)
                .unwrap()
                .unwrap()
                .kind
                .as_deref(),
            Some("video")
        );
        rename(
            &env.database,
            RenameRequest {
                file_id: Some(file_id),
                folder_id: None,
                new_name: "renamed".into(),
            },
        )
        .unwrap();
        let media = env
            .database
            .lock()
            .unwrap()
            .get_media(file_id)
            .unwrap()
            .unwrap();
        assert!(media.kind.is_none());
        assert_eq!(media.presentation.preview_kind, "static-thumbnail");
    }

    #[test]
    fn rename_collision_does_not_clobber_existing_target_on_disk() {
        // Defense-in-depth regression for no-clobber execution. The platform
        // layer must reject an existing target atomically rather than relying
        // on the earlier database collision check.
        let env = TestEnv::new("rename_clobber_guard");
        let alpha_id = env.add_file(env.root_folder_id, "alpha.jpg");
        let _beta_id = env.add_file(env.root_folder_id, "beta.jpg");

        // Pre-populate the target on disk with distinguishable content so
        // we can prove it survived.
        let target_path = env.root_path.join("beta.jpg");
        stdfs::write(&target_path, b"beta-original").expect("seed beta");

        let error = rename(
            &env.database,
            RenameRequest {
                file_id: Some(alpha_id),
                folder_id: None,
                new_name: "beta.jpg".into(),
            },
        )
        .expect_err("rename onto existing target must fail");
        assert_eq!(error.code, FsOpsErrorCode::NameConflict);

        // The existing target retained its original bytes — no clobber.
        let bytes = stdfs::read(&target_path).expect("read beta");
        assert_eq!(bytes, b"beta-original".to_vec());
        // The source still exists too.
        assert!(env.root_path.join("alpha.jpg").exists());
    }

    #[cfg(unix)]
    #[test]
    fn permanent_delete_refuses_symlinked_entry() {
        use std::os::unix::fs::symlink;

        let env = TestEnv::new("symlink_refused");

        // An out-of-root file the symlink points at — we must keep it intact.
        let outside_dir = unique_temp_dir("symlink_outside");
        stdfs::create_dir_all(&outside_dir).expect("create outside dir");
        let outside_target = outside_dir.join("outside-target.bin");
        stdfs::write(&outside_target, b"keep-me").expect("write outside target");

        // Place a symlink inside the root that points at the outside target.
        let link_path = env.root_path.join("link.jpg");
        symlink(&outside_target, &link_path).expect("create symlink");

        // Insert a `files` row for the symlink so fsops can look it up.
        let file_id = env
            .database
            .lock()
            .expect("db lock")
            .upsert_file(FileUpsert {
                root_id: env.root_id,
                folder_id: env.root_folder_id,
                name: "link.jpg".to_string(),
                ext: ".jpg".to_string(),
                size: 1,
                mtime: 1,
                ctime: None,
                file_key: None,
            })
            .expect("insert symlink file row");

        let error = delete(
            &env.database,
            DeleteRequest {
                file_ids: vec![file_id],
                folder_ids: vec![],
                permanent: true,
            },
        )
        .expect_err("permanent delete of symlink must be refused");
        assert_eq!(error.code, FsOpsErrorCode::SymlinkRefused);

        // The link itself is untouched (we refused before any FS work).
        assert!(link_path.exists());
        // The outside target survived: we never followed the link.
        assert!(outside_target.exists());
        let bytes = stdfs::read(&outside_target).expect("read outside target");
        assert_eq!(bytes, b"keep-me".to_vec());

        let _ = stdfs::remove_dir_all(&outside_dir);
    }
}
