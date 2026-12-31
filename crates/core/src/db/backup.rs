use std::collections::HashSet;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Instant;

use anyhow::{bail, Context};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::db::Database;
use crate::host_registry::HostRegistry;

/// Regeneratable cache, transient task, and operational log tables omitted from
/// core-content snapshots so rolling backups stay compact and fast.
pub const REGENERATABLE_EXCLUDED_TABLES: &[&str] = &[
    "thumb_blobs",
    "preview_blobs",
    "preview_failures",
    "thumbs",
    "tasks",
    "file_operations",
    "notification_outbox",
    "notification_operation_heads",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseHealthStats {
    pub path: String,
    pub file_bytes: u64,
    pub wal_bytes: u64,
    pub shm_bytes: u64,
    pub page_size: i64,
    pub page_count: i64,
    pub freelist_pages: i64,
    pub reclaimable_bytes: u64,
    pub cache_blob_bytes: u64,
    pub estimated_core_bytes: u64,
    pub journal_mode: String,
    pub integrity_ok: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseOptimizeResult {
    pub before: DatabaseHealthStats,
    pub after: DatabaseHealthStats,
    pub reclaimed_bytes: u64,
    pub duration_ms: u64,
    pub reclaim_space: bool,
    pub integrity_ok: bool,
}

#[derive(Debug, Clone)]
pub struct CoreSnapshotSummary {
    pub size_bytes: u64,
    pub source_size_bytes: u64,
    pub core_table_count: i64,
    pub core_row_count: i64,
    pub sha256: String,
}

fn sidecar_path(base: &Path, suffix: &str) -> PathBuf {
    let mut os = base.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

pub(crate) fn file_bytes_or_zero(path: &Path) -> u64 {
    std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

pub(crate) fn compute_file_sha256(path: &Path) -> anyhow::Result<String> {
    let mut file =
        File::open(path).with_context(|| format!("open {} for hashing", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    let digest = hasher.finalize();
    use std::fmt::Write;
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

fn should_copy_core_table(name: &str) -> bool {
    if name == "schema_migrations" || name.starts_with("sqlite_") {
        return false;
    }
    if name.starts_with("media_fts") || name.starts_with("notebook_fts") {
        return false;
    }
    !REGENERATABLE_EXCLUDED_TABLES.contains(&name)
}

fn quote_ident(identifier: &str) -> String {
    format!("\"{}\"", identifier.replace('"', "\"\""))
}

fn table_columns(
    connection: &Connection,
    schema: &str,
    table: &str,
) -> anyhow::Result<Vec<String>> {
    let sql = format!("PRAGMA {schema}.table_info({})", quote_ident(table));
    let mut statement = connection.prepare(&sql)?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

fn list_schema_tables(connection: &Connection, schema: &str) -> anyhow::Result<Vec<String>> {
    let sql = format!("SELECT name FROM {schema}.sqlite_master WHERE type = 'table' ORDER BY name");
    let mut statement = connection.prepare(&sql)?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub(crate) fn query_connection_health_stats(
    connection: &Connection,
    path: Option<&Path>,
    include_blob_breakdown: bool,
    run_quick_check: bool,
) -> anyhow::Result<DatabaseHealthStats> {
    let page_size: i64 = connection.query_row("PRAGMA page_size", [], |row| row.get(0))?;
    let page_count: i64 = connection.query_row("PRAGMA page_count", [], |row| row.get(0))?;
    let freelist_pages: i64 =
        connection.query_row("PRAGMA freelist_count", [], |row| row.get(0))?;
    let journal_mode: String = connection
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .unwrap_or_else(|_| "unknown".to_string());
    let (file_bytes, wal_bytes, shm_bytes, path_string) = match path {
        Some(db_path) => (
            file_bytes_or_zero(db_path),
            file_bytes_or_zero(&sidecar_path(db_path, "-wal")),
            file_bytes_or_zero(&sidecar_path(db_path, "-shm")),
            db_path.to_string_lossy().into_owned(),
        ),
        None => (
            u64::try_from(page_size.saturating_mul(page_count)).unwrap_or(0),
            0,
            0,
            ":memory:".to_string(),
        ),
    };
    let reclaimable_bytes = u64::try_from(page_size.saturating_mul(freelist_pages)).unwrap_or(0);
    let cache_blob_bytes = if include_blob_breakdown {
        let thumb_bytes: i64 = connection
            .query_row(
                "SELECT COALESCE(SUM(byte_size), 0) FROM thumb_blobs",
                [],
                |row| row.get(0),
            )
            .unwrap_or(0);
        let preview_bytes: i64 = connection
            .query_row(
                "SELECT COALESCE(SUM(byte_size), 0) FROM preview_blobs",
                [],
                |row| row.get(0),
            )
            .unwrap_or(0);
        u64::try_from(thumb_bytes.saturating_add(preview_bytes)).unwrap_or(0)
    } else {
        0
    };
    let logical_total = file_bytes.saturating_add(wal_bytes);
    let estimated_core_bytes = logical_total
        .saturating_sub(cache_blob_bytes)
        .saturating_sub(reclaimable_bytes);
    let integrity_ok = if run_quick_check {
        connection
            .query_row("PRAGMA quick_check(1)", [], |row| row.get::<_, String>(0))
            .map(|value| value.eq_ignore_ascii_case("ok"))
            .unwrap_or(false)
    } else {
        true
    };
    Ok(DatabaseHealthStats {
        path: path_string,
        file_bytes,
        wal_bytes,
        shm_bytes,
        page_size,
        page_count,
        freelist_pages,
        reclaimable_bytes,
        cache_blob_bytes,
        estimated_core_bytes,
        journal_mode,
        integrity_ok,
    })
}

impl Database {
    pub fn database_health_stats(&self) -> anyhow::Result<DatabaseHealthStats> {
        query_connection_health_stats(&self.connection, self.path.as_deref(), true, false)
    }

    pub fn optimize_database(&self, reclaim_space: bool) -> anyhow::Result<DatabaseOptimizeResult> {
        let started = Instant::now();
        let before =
            query_connection_health_stats(&self.connection, self.path.as_deref(), true, false)?;
        let _ = self
            .connection
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                row.get::<_, i64>(0)
            });
        self.connection.execute_batch("PRAGMA optimize; ANALYZE;")?;
        if reclaim_space {
            self.connection.execute_batch("VACUUM;")?;
            let _ = self
                .connection
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                    row.get::<_, i64>(0)
                });
        }
        let after =
            query_connection_health_stats(&self.connection, self.path.as_deref(), true, true)?;
        let before_total = before.file_bytes.saturating_add(before.wal_bytes);
        let after_total = after.file_bytes.saturating_add(after.wal_bytes);
        let reclaimed_bytes = before_total.saturating_sub(after_total);
        Ok(DatabaseOptimizeResult {
            integrity_ok: after.integrity_ok,
            before,
            after,
            reclaimed_bytes,
            duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            reclaim_space,
        })
    }

    pub(crate) fn run_shutdown_maintenance(&self) -> anyhow::Result<()> {
        if self.path.is_none() {
            return Ok(());
        }
        let _ = self.prune_completed_notification_heads(500);
        let _ = self.connection.execute_batch("PRAGMA optimize;");
        let _ = self
            .connection
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                row.get::<_, i64>(0)
            });
        Ok(())
    }
}

/// Export a self-contained SQLite core-content snapshot of a Library catalog,
/// excluding regeneratable caches and transient operational logs.
pub fn export_core_content_backup(
    source_catalog_path: &Path,
    destination_path: &Path,
) -> anyhow::Result<CoreSnapshotSummary> {
    if !source_catalog_path.is_file() {
        bail!(
            "source catalog does not exist: {}",
            source_catalog_path.display()
        );
    }
    let parent = destination_path
        .parent()
        .context("backup destination must have a parent directory")?;
    std::fs::create_dir_all(parent)?;

    let source_size_bytes = file_bytes_or_zero(source_catalog_path).saturating_add(
        file_bytes_or_zero(&sidecar_path(source_catalog_path, "-wal")),
    );

    let file_name = destination_path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("backup.sqlite");
    let temp_path = parent.join(format!(".{file_name}.{}.tmp", uuid::Uuid::now_v7()));
    let _ = std::fs::remove_file(&temp_path);

    let copy_result = (|| -> anyhow::Result<(i64, i64)> {
        let target = Database::open(&temp_path)?;
        target.apply_migrations()?;
        let connection = target.connection_for_fsops();
        connection.execute_batch(
            "PRAGMA foreign_keys = OFF; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;",
        )?;
        let source_path_str = source_catalog_path
            .to_str()
            .context("source catalog path is not valid UTF-8")?;
        connection.execute("ATTACH DATABASE ?1 AS src", [source_path_str])?;

        let src_tables: HashSet<String> = list_schema_tables(connection, "src")?
            .into_iter()
            .filter(|name| should_copy_core_table(name))
            .collect();
        let main_tables = list_schema_tables(connection, "main")?;
        let tables_to_copy: Vec<String> = main_tables
            .into_iter()
            .filter(|name| src_tables.contains(name) && should_copy_core_table(name))
            .collect();

        let mut total_rows: i64 = 0;
        let mut copied_tables: i64 = 0;

        connection.execute_batch("BEGIN IMMEDIATE;")?;
        let tx_result: anyhow::Result<()> = (|| {
            // Temporarily drop triggers while copying raw rows so derived-table
            // triggers (e.g. folder_file_counts, FTS, sync fences) do not collide
            // with verbatim snapshot inserts, then restore every trigger identically.
            let triggers: Vec<(String, String)> = {
                let mut stmt = connection.prepare(
                    "SELECT name, sql FROM main.sqlite_master \
                     WHERE type = 'trigger' AND sql IS NOT NULL ORDER BY name",
                )?;
                let rows = stmt
                    .query_map([], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                rows
            };
            for (trigger_name, _) in &triggers {
                connection.execute(
                    &format!("DROP TRIGGER IF EXISTS main.{}", quote_ident(trigger_name)),
                    [],
                )?;
            }

            for table in &tables_to_copy {
                let quoted = quote_ident(table);
                connection.execute(&format!("DELETE FROM main.{quoted}"), [])?;
            }
            for table in &tables_to_copy {
                let src_cols: HashSet<String> = table_columns(connection, "src", table)?
                    .into_iter()
                    .collect();
                let main_cols = table_columns(connection, "main", table)?;
                let shared_cols: Vec<String> = main_cols
                    .into_iter()
                    .filter(|column| src_cols.contains(column))
                    .collect();
                if shared_cols.is_empty() {
                    continue;
                }
                let col_list = shared_cols
                    .iter()
                    .map(|column| quote_ident(column))
                    .collect::<Vec<_>>()
                    .join(", ");
                let quoted = quote_ident(table);
                let inserted = connection.execute(
                    &format!(
                        "INSERT INTO main.{quoted} ({col_list}) SELECT {col_list} FROM src.{quoted}"
                    ),
                    [],
                )?;
                total_rows = total_rows.saturating_add(i64::try_from(inserted).unwrap_or(0));
                copied_tables += 1;
            }

            let main_has_seq: bool = connection
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence')",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap_or(0)
                != 0;
            let src_has_seq: bool = connection
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM src.sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence')",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap_or(0)
                != 0;
            if main_has_seq && src_has_seq {
                connection.execute("DELETE FROM main.sqlite_sequence", [])?;
                connection.execute(
                    "INSERT INTO main.sqlite_sequence (name, seq) SELECT name, seq FROM src.sqlite_sequence",
                    [],
                )?;
            }

            for (_, trigger_sql) in &triggers {
                connection.execute_batch(trigger_sql)?;
            }
            Ok(())
        })();

        if let Err(error) = tx_result {
            let _ = connection.execute_batch("ROLLBACK;");
            let _ = connection.execute_batch("DETACH DATABASE src;");
            return Err(error);
        }

        connection.execute_batch("COMMIT;")?;
        connection.execute_batch("DETACH DATABASE src;")?;
        connection.execute_batch("PRAGMA foreign_keys = ON; PRAGMA optimize;")?;

        let check: String = connection.query_row("PRAGMA quick_check(1)", [], |row| row.get(0))?;
        if !check.eq_ignore_ascii_case("ok") {
            bail!("core backup integrity check failed: {check}");
        }

        let _ = connection.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            row.get::<_, i64>(0)
        });
        let _: String =
            connection.query_row("PRAGMA journal_mode = DELETE", [], |row| row.get(0))?;
        drop(target);
        Ok((copied_tables, total_rows))
    })();

    let (core_table_count, core_row_count) = match copy_result {
        Ok(counts) => counts,
        Err(error) => {
            let _ = std::fs::remove_file(&temp_path);
            let _ = std::fs::remove_file(sidecar_path(&temp_path, "-wal"));
            let _ = std::fs::remove_file(sidecar_path(&temp_path, "-shm"));
            return Err(error);
        }
    };

    let _ = std::fs::remove_file(sidecar_path(&temp_path, "-wal"));
    let _ = std::fs::remove_file(sidecar_path(&temp_path, "-shm"));

    if let Ok(file) = File::open(&temp_path) {
        let _ = file.sync_all();
    }

    let size_bytes = file_bytes_or_zero(&temp_path);
    let sha256 = compute_file_sha256(&temp_path)?;

    if destination_path.exists() {
        let _ = std::fs::remove_file(destination_path);
    }
    std::fs::rename(&temp_path, destination_path).with_context(|| {
        format!(
            "finalize backup file {} -> {}",
            temp_path.display(),
            destination_path.display()
        )
    })?;

    Ok(CoreSnapshotSummary {
        size_bytes,
        source_size_bytes,
        core_table_count,
        core_row_count,
        sha256,
    })
}

/// Validate a core-content backup file before touching a live catalog.
pub fn verify_library_core_backup(
    backup_path: &Path,
    expected_library_uuid: Option<&str>,
) -> anyhow::Result<()> {
    if !backup_path.is_file() {
        bail!("backup file not found: {}", backup_path.display());
    }
    let connection = Connection::open_with_flags(
        backup_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .with_context(|| format!("open backup file {}", backup_path.display()))?;
    let check: String = connection.query_row("PRAGMA quick_check(1)", [], |row| row.get(0))?;
    if !check.eq_ignore_ascii_case("ok") {
        bail!("backup integrity check failed: {check}");
    }
    let has_migrations: i64 = connection.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
        [],
        |row| row.get(0),
    )?;
    if has_migrations != 1 {
        bail!("backup file is not a valid Mangoo library catalog");
    }
    if let Some(expected_uuid) = expected_library_uuid {
        let expected_bytes = uuid::Uuid::parse_str(expected_uuid)
            .ok()
            .map(|value| value.as_bytes().to_vec());
        if let Some(expected_bytes) = expected_bytes {
            let stored: Option<Vec<u8>> = connection
                .query_row(
                    "SELECT library_uuid FROM sync_local_state WHERE singleton = 1",
                    [],
                    |row| row.get(0),
                )
                .ok();
            if let Some(stored) = stored {
                if !stored.is_empty() && stored != expected_bytes {
                    bail!("backup library identity does not match target library");
                }
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Default)]
pub struct OutgoingNotificationContinuity {
    pub min_outbox_sequence: i64,
    pub interrupted_heads: Vec<crate::db::notification_outbox::NotificationOperation>,
}

/// Capture the outgoing catalog's notification outbox sequence high-water mark
/// and any non-terminal operation heads before swapping in a restored backup.
/// Best-effort: returns an empty continuity record if the outgoing file is
/// missing, unreadable, or predates the notification outbox schema.
pub fn capture_outgoing_notification_continuity(
    catalog_path: &Path,
) -> OutgoingNotificationContinuity {
    if !catalog_path.is_file() {
        return OutgoingNotificationContinuity::default();
    }
    let Ok(connection) = Connection::open_with_flags(
        catalog_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return OutgoingNotificationContinuity::default();
    };
    let seq_table: i64 = connection
        .query_row(
            "SELECT COALESCE(seq, 0) FROM sqlite_sequence WHERE name = 'notification_outbox'",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);
    let max_outbox: i64 = connection
        .query_row(
            "SELECT COALESCE(MAX(sequence), 0) FROM notification_outbox",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);
    let min_outbox_sequence = seq_table.max(max_outbox).max(0);
    let mut interrupted_heads = Vec::new();
    if let Ok(mut statement) = connection.prepare(
        "SELECT payload_json FROM notification_operation_heads WHERE status IN ('pending', 'running') ORDER BY updated_at ASC, operation_id ASC",
    ) {
        if let Ok(rows) = statement.query_map([], |row| row.get::<_, String>(0)) {
            for payload in rows.flatten() {
                if let Ok(operation) = serde_json::from_str::<
                    crate::db::notification_outbox::NotificationOperation,
                >(&payload)
                {
                    if !operation.is_thumbnail_task() {
                        interrupted_heads.push(operation);
                    }
                }
            }
        }
    }
    OutgoingNotificationContinuity {
        min_outbox_sequence,
        interrupted_heads,
    }
}

/// Stage a verified backup file into a ready-to-swap catalog with current
/// migrations applied and search indexes backfilled or queued.
#[allow(dead_code)]
pub fn prepare_restored_catalog(
    backup_path: &Path,
    staged_catalog_path: &Path,
) -> anyhow::Result<()> {
    prepare_restored_catalog_with_continuity(backup_path, staged_catalog_path, None)
}

/// Stage a verified backup file and preserve notification outbox sequence
/// monotonicity across restore so Desktop sync cursors never desync.
pub fn prepare_restored_catalog_with_continuity(
    backup_path: &Path,
    staged_catalog_path: &Path,
    continuity: Option<&OutgoingNotificationContinuity>,
) -> anyhow::Result<()> {
    if let Some(parent) = staged_catalog_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let _ = std::fs::remove_file(staged_catalog_path);
    let _ = std::fs::remove_file(sidecar_path(staged_catalog_path, "-wal"));
    let _ = std::fs::remove_file(sidecar_path(staged_catalog_path, "-shm"));

    std::fs::copy(backup_path, staged_catalog_path).with_context(|| {
        format!(
            "copy backup {} to staging {}",
            backup_path.display(),
            staged_catalog_path.display()
        )
    })?;

    let staged = Database::open(staged_catalog_path)?;
    staged.apply_migrations()?;
    if let Some(continuity) = continuity {
        apply_restored_notification_continuity(&staged, continuity)?;
    }
    let connection = staged.connection_for_fsops();
    let _ = connection.execute(
        "UPDATE file_browse_fts_progress \
         SET after_file_id = 0, \
             through_file_id = COALESCE((SELECT MAX(id) FROM files), 0), \
             completed = CASE WHEN COALESCE((SELECT MAX(id) FROM files), 0) = 0 THEN 1 ELSE 0 END \
         WHERE singleton = 1",
        [],
    );
    staged.backfill_media_fts_if_empty()?;
    let _ = connection.execute(
        "INSERT OR IGNORE INTO notebook_search_pending(record_id) \
         SELECT id FROM plugin_records WHERE plugin_id = 'com.mangoo.notebook' AND collection = 'documents' AND deleted = 0",
        [],
    );
    let _ = connection.execute_batch("PRAGMA optimize;");
    let _ = connection.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
        row.get::<_, i64>(0)
    });
    drop(staged);

    let _ = std::fs::remove_file(sidecar_path(staged_catalog_path, "-wal"));
    let _ = std::fs::remove_file(sidecar_path(staged_catalog_path, "-shm"));
    Ok(())
}

fn apply_restored_notification_continuity(
    staged: &Database,
    continuity: &OutgoingNotificationContinuity,
) -> anyhow::Result<()> {
    if continuity.min_outbox_sequence <= 0 && continuity.interrupted_heads.is_empty() {
        return Ok(());
    }
    let now_ms = crate::db::unix_timestamp_millis();
    let transaction = rusqlite::Transaction::new_unchecked(
        staged.connection_for_fsops(),
        rusqlite::TransactionBehavior::Immediate,
    )?;
    if continuity.min_outbox_sequence > 0 {
        let current_seq: i64 = transaction
            .query_row(
                "SELECT COALESCE(seq, 0) FROM sqlite_sequence WHERE name = 'notification_outbox'",
                [],
                |row| row.get(0),
            )
            .unwrap_or(0);
        let max_outbox: i64 = transaction
            .query_row(
                "SELECT COALESCE(MAX(sequence), 0) FROM notification_outbox",
                [],
                |row| row.get(0),
            )
            .unwrap_or(0);
        let floor = current_seq
            .max(max_outbox)
            .max(continuity.min_outbox_sequence);
        let updated = transaction.execute(
            "UPDATE sqlite_sequence SET seq = ?1 WHERE name = 'notification_outbox'",
            [floor],
        )?;
        if updated == 0 {
            transaction.execute(
                "INSERT INTO sqlite_sequence(name, seq) VALUES ('notification_outbox', ?1)",
                [floor],
            )?;
        }
    }
    for outgoing in &continuity.interrupted_heads {
        let mut operation = outgoing.clone();
        let outgoing_revision = operation.revision.max(1);
        // Ensure the restored catalog's head revision is at least the outgoing
        // revision so publish_notification_operation_in_transaction produces a
        // strictly higher revision that Desktop will never discard as stale.
        let existing_rev: Option<i64> = transaction
            .query_row(
                "SELECT revision FROM notification_operation_heads WHERE operation_id = ?1",
                [&operation.operation_id],
                |row| row.get(0),
            )
            .optional()?;
        match existing_rev {
            Some(rev) if rev < outgoing_revision => {
                transaction.execute(
                    "UPDATE notification_operation_heads SET revision = ?1 WHERE operation_id = ?2",
                    params![outgoing_revision, &operation.operation_id],
                )?;
            }
            None => {
                let placeholder = serde_json::to_string(&operation)?;
                transaction.execute(
                    r#"
                    INSERT INTO notification_operation_heads(
                      operation_id, kind, status, presentation, revision, payload_json,
                      dirty, last_outbox_at, updated_at, completed_at
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, NULL, ?7, NULL)
                    "#,
                    params![
                        operation.operation_id,
                        operation.kind,
                        operation.status,
                        operation.presentation,
                        outgoing_revision,
                        placeholder,
                        operation.updated_at,
                    ],
                )?;
            }
            _ => {}
        }
        operation.status = "failed".to_string();
        operation.phase = Some("interrupted".to_string());
        operation.error_code = Some("interrupted".to_string());
        operation.error_detail = Some("核心数据已从备份恢复，原操作已终止".to_string());
        operation.cancellable = false;
        operation.retryable = false;
        operation.updated_at = now_ms.max(operation.updated_at);
        operation.completed_at = Some(operation.updated_at);
        staged.publish_notification_operation_in_transaction(
            &transaction,
            &mut operation,
            crate::db::notification_outbox::PublishMode::Terminal,
        )?;
    }
    transaction.commit()?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupConfigRecord {
    pub enabled: bool,
    pub interval_hours: i64,
    pub max_backups_per_library: i64,
    pub backup_scope: String,
    pub include_host_registry: bool,
    pub custom_directory: Option<String>,
    pub last_auto_check_at: Option<i64>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupConfigPatch {
    pub enabled: Option<bool>,
    pub interval_hours: Option<i64>,
    pub max_backups_per_library: Option<i64>,
    pub backup_scope: Option<String>,
    pub include_host_registry: Option<bool>,
    pub custom_directory: Option<Option<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupRecord {
    pub backup_id: String,
    pub target_kind: String,
    pub library_uuid: Option<String>,
    pub library_name: String,
    pub trigger_kind: String,
    pub file_path: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub source_size_bytes: u64,
    pub core_table_count: i64,
    pub core_row_count: i64,
    pub sha256: String,
    pub created_at: i64,
    pub file_exists: bool,
}

fn backup_record_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<BackupRecord> {
    let file_path: String = row.get(5)?;
    let file_exists = Path::new(&file_path).is_file();
    Ok(BackupRecord {
        backup_id: row.get(0)?,
        target_kind: row.get(1)?,
        library_uuid: row.get(2)?,
        library_name: row.get(3)?,
        trigger_kind: row.get(4)?,
        file_path,
        file_name: row.get(6)?,
        size_bytes: u64::try_from(row.get::<_, i64>(7)?).unwrap_or(0),
        source_size_bytes: u64::try_from(row.get::<_, i64>(8)?).unwrap_or(0),
        core_table_count: row.get(9)?,
        core_row_count: row.get(10)?,
        sha256: row.get(11)?,
        created_at: row.get(12)?,
        file_exists,
    })
}

impl HostRegistry {
    pub fn database_health_stats(&self) -> anyhow::Result<DatabaseHealthStats> {
        let connection = self.connection.lock().unwrap_or_else(|p| p.into_inner());
        query_connection_health_stats(&connection, Some(&self.path), false, false)
    }

    pub fn optimize_database(&self, reclaim_space: bool) -> anyhow::Result<DatabaseOptimizeResult> {
        let started = Instant::now();
        let connection = self.connection.lock().unwrap_or_else(|p| p.into_inner());
        let before = query_connection_health_stats(&connection, Some(&self.path), false, false)?;
        let _ = connection.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            row.get::<_, i64>(0)
        });
        connection.execute_batch("PRAGMA optimize; ANALYZE;")?;
        if reclaim_space {
            connection.execute_batch("VACUUM;")?;
            let _ = connection.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                row.get::<_, i64>(0)
            });
        }
        let after = query_connection_health_stats(&connection, Some(&self.path), false, true)?;
        let before_total = before.file_bytes.saturating_add(before.wal_bytes);
        let after_total = after.file_bytes.saturating_add(after.wal_bytes);
        let reclaimed_bytes = before_total.saturating_sub(after_total);
        Ok(DatabaseOptimizeResult {
            integrity_ok: after.integrity_ok,
            before,
            after,
            reclaimed_bytes,
            duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            reclaim_space,
        })
    }

    pub fn backup_config(&self) -> anyhow::Result<BackupConfigRecord> {
        let connection = self.connection.lock().unwrap_or_else(|p| p.into_inner());
        let config = connection.query_row(
            "SELECT enabled, interval_hours, max_backups_per_library, backup_scope, include_host_registry, custom_directory, last_auto_check_at, updated_at \
             FROM host_backup_config WHERE singleton = 1",
            [],
            |row| {
                Ok(BackupConfigRecord {
                    enabled: row.get::<_, i64>(0)? != 0,
                    interval_hours: row.get(1)?,
                    max_backups_per_library: row.get(2)?,
                    backup_scope: row.get(3)?,
                    include_host_registry: row.get::<_, i64>(4)? != 0,
                    custom_directory: row.get(5)?,
                    last_auto_check_at: row.get(6)?,
                    updated_at: row.get(7)?,
                })
            },
        )?;
        Ok(config)
    }

    pub fn update_backup_config(
        &self,
        patch: BackupConfigPatch,
    ) -> anyhow::Result<BackupConfigRecord> {
        let mut current = self.backup_config()?;
        if let Some(enabled) = patch.enabled {
            current.enabled = enabled;
        }
        if let Some(interval_hours) = patch.interval_hours {
            if !(1..=720).contains(&interval_hours) {
                bail!("interval_hours must be between 1 and 720");
            }
            current.interval_hours = interval_hours;
        }
        if let Some(max_backups) = patch.max_backups_per_library {
            if !(1..=60).contains(&max_backups) {
                bail!("max_backups_per_library must be between 1 and 60");
            }
            current.max_backups_per_library = max_backups;
        }
        if let Some(scope) = patch.backup_scope {
            if scope != "all" && scope != "active" {
                bail!("backup_scope must be 'all' or 'active'");
            }
            current.backup_scope = scope;
        }
        if let Some(include_host_registry) = patch.include_host_registry {
            current.include_host_registry = include_host_registry;
        }
        if let Some(custom_dir) = patch.custom_directory {
            current.custom_directory = custom_dir
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty());
        }
        let now = crate::db::unix_timestamp_millis();
        let connection = self.connection.lock().unwrap_or_else(|p| p.into_inner());
        connection.execute(
            "UPDATE host_backup_config \
             SET enabled = ?1, interval_hours = ?2, max_backups_per_library = ?3, backup_scope = ?4, \
                 include_host_registry = ?5, custom_directory = ?6, updated_at = ?7 \
             WHERE singleton = 1",
            params![
                i64::from(current.enabled),
                current.interval_hours,
                current.max_backups_per_library,
                current.backup_scope,
                i64::from(current.include_host_registry),
                current.custom_directory,
                now
            ],
        )?;
        current.updated_at = now;
        Ok(current)
    }

    pub fn touch_backup_auto_check(&self, timestamp_ms: i64) -> anyhow::Result<()> {
        let connection = self.connection.lock().unwrap_or_else(|p| p.into_inner());
        connection.execute(
            "UPDATE host_backup_config SET last_auto_check_at = ?1 WHERE singleton = 1",
            [timestamp_ms],
        )?;
        Ok(())
    }

    pub fn list_backup_records(
        &self,
        library_uuid: Option<&str>,
    ) -> anyhow::Result<Vec<BackupRecord>> {
        let connection = self.connection.lock().unwrap_or_else(|p| p.into_inner());
        let rows = if let Some(uuid) = library_uuid {
            let mut statement = connection.prepare(
                "SELECT backup_id, target_kind, library_uuid, library_name, trigger_kind, file_path, file_name, \
                        size_bytes, source_size_bytes, core_table_count, core_row_count, sha256, created_at \
                 FROM host_backup_records \
                 WHERE library_uuid = ?1 OR target_kind = 'host' \
                 ORDER BY created_at DESC",
            )?;
            let mapped = statement
                .query_map([uuid], backup_record_from_row)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            mapped
        } else {
            let mut statement = connection.prepare(
                "SELECT backup_id, target_kind, library_uuid, library_name, trigger_kind, file_path, file_name, \
                        size_bytes, source_size_bytes, core_table_count, core_row_count, sha256, created_at \
                 FROM host_backup_records \
                 ORDER BY created_at DESC",
            )?;
            let mapped = statement
                .query_map([], backup_record_from_row)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            mapped
        };
        Ok(rows)
    }

    pub fn get_backup_record(&self, backup_id: &str) -> anyhow::Result<Option<BackupRecord>> {
        let connection = self.connection.lock().unwrap_or_else(|p| p.into_inner());
        let record = connection
            .query_row(
                "SELECT backup_id, target_kind, library_uuid, library_name, trigger_kind, file_path, file_name, \
                        size_bytes, source_size_bytes, core_table_count, core_row_count, sha256, created_at \
                 FROM host_backup_records WHERE backup_id = ?1",
                [backup_id],
                backup_record_from_row,
            )
            .optional()?;
        Ok(record)
    }

    pub fn insert_backup_record(&self, record: &BackupRecord) -> anyhow::Result<()> {
        let connection = self.connection.lock().unwrap_or_else(|p| p.into_inner());
        connection.execute(
            "INSERT INTO host_backup_records(\
                backup_id, target_kind, library_uuid, library_name, trigger_kind, file_path, file_name, \
                size_bytes, source_size_bytes, core_table_count, core_row_count, sha256, created_at\
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                record.backup_id,
                record.target_kind,
                record.library_uuid,
                record.library_name,
                record.trigger_kind,
                record.file_path,
                record.file_name,
                i64::try_from(record.size_bytes).unwrap_or(i64::MAX),
                i64::try_from(record.source_size_bytes).unwrap_or(i64::MAX),
                record.core_table_count,
                record.core_row_count,
                record.sha256,
                record.created_at,
            ],
        )?;
        Ok(())
    }

    pub fn delete_backup_record(&self, backup_id: &str) -> anyhow::Result<Option<BackupRecord>> {
        let existing = self.get_backup_record(backup_id)?;
        if existing.is_none() {
            return Ok(None);
        }
        let connection = self.connection.lock().unwrap_or_else(|p| p.into_inner());
        connection.execute(
            "DELETE FROM host_backup_records WHERE backup_id = ?1",
            [backup_id],
        )?;
        Ok(existing)
    }

    pub fn latest_backup_created_at(
        &self,
        target_kind: &str,
        library_uuid: Option<&str>,
    ) -> anyhow::Result<Option<i64>> {
        let connection = self.connection.lock().unwrap_or_else(|p| p.into_inner());
        let latest = if let Some(uuid) = library_uuid {
            connection
                .query_row(
                    "SELECT MAX(created_at) FROM host_backup_records WHERE target_kind = ?1 AND library_uuid = ?2",
                    params![target_kind, uuid],
                    |row| row.get::<_, Option<i64>>(0),
                )?
        } else {
            connection
                .query_row(
                    "SELECT MAX(created_at) FROM host_backup_records WHERE target_kind = ?1 AND library_uuid IS NULL",
                    params![target_kind],
                    |row| row.get::<_, Option<i64>>(0),
                )?
        };
        Ok(latest)
    }

    /// Prune oldest rolling backups beyond `keep_count` for a given target,
    /// returning the removed records so callers can unlink their files.
    pub fn prune_backup_records(
        &self,
        target_kind: &str,
        library_uuid: Option<&str>,
        keep_count: usize,
    ) -> anyhow::Result<Vec<BackupRecord>> {
        let connection = self.connection.lock().unwrap_or_else(|p| p.into_inner());
        let all: Vec<BackupRecord> = if let Some(uuid) = library_uuid {
            let mut statement = connection.prepare(
                "SELECT backup_id, target_kind, library_uuid, library_name, trigger_kind, file_path, file_name, \
                        size_bytes, source_size_bytes, core_table_count, core_row_count, sha256, created_at \
                 FROM host_backup_records \
                 WHERE target_kind = ?1 AND library_uuid = ?2 \
                 ORDER BY created_at DESC",
            )?;
            let rows = statement
                .query_map(params![target_kind, uuid], backup_record_from_row)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        } else {
            let mut statement = connection.prepare(
                "SELECT backup_id, target_kind, library_uuid, library_name, trigger_kind, file_path, file_name, \
                        size_bytes, source_size_bytes, core_table_count, core_row_count, sha256, created_at \
                 FROM host_backup_records \
                 WHERE target_kind = ?1 AND library_uuid IS NULL \
                 ORDER BY created_at DESC",
            )?;
            let rows = statement
                .query_map(params![target_kind], backup_record_from_row)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        if all.len() <= keep_count {
            return Ok(Vec::new());
        }
        let expired = all[keep_count..].to_vec();
        for record in &expired {
            connection.execute(
                "DELETE FROM host_backup_records WHERE backup_id = ?1",
                [&record.backup_id],
            )?;
        }
        Ok(expired)
    }

    /// Create a compacted, single-file snapshot of `host.sqlite` using SQLite
    /// `VACUUM INTO`, verify its integrity, and atomically move it into place.
    pub fn export_host_backup_snapshot(
        &self,
        destination_path: &Path,
    ) -> anyhow::Result<CoreSnapshotSummary> {
        let parent = destination_path
            .parent()
            .context("host backup destination must have a parent directory")?;
        std::fs::create_dir_all(parent)?;
        let source_size_bytes = file_bytes_or_zero(&self.path)
            .saturating_add(file_bytes_or_zero(&sidecar_path(&self.path, "-wal")));
        let file_name = destination_path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("host-backup.sqlite");
        let temp_path = parent.join(format!(".{file_name}.{}.tmp", uuid::Uuid::now_v7()));
        let _ = std::fs::remove_file(&temp_path);

        let temp_path_str = temp_path
            .to_str()
            .context("host backup temp path is not valid UTF-8")?;
        {
            let connection = self.connection.lock().unwrap_or_else(|p| p.into_inner());
            connection.execute("VACUUM INTO ?1", [temp_path_str])?;
        }

        let (table_count, row_count) = {
            let verify = Connection::open_with_flags(
                &temp_path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )?;
            let check: String = verify.query_row("PRAGMA quick_check(1)", [], |row| row.get(0))?;
            if !check.eq_ignore_ascii_case("ok") {
                let _ = std::fs::remove_file(&temp_path);
                bail!("host backup integrity check failed: {check}");
            }
            let tables = list_schema_tables(&verify, "main")?;
            let count = i64::try_from(tables.len()).unwrap_or(0);
            let mut rows_total = 0_i64;
            for table in &tables {
                if table.starts_with("sqlite_") {
                    continue;
                }
                if let Ok(rows) = verify.query_row(
                    &format!("SELECT COUNT(*) FROM {}", quote_ident(table)),
                    [],
                    |row| row.get::<_, i64>(0),
                ) {
                    rows_total = rows_total.saturating_add(rows);
                }
            }
            (count, rows_total)
        };

        if let Ok(file) = File::open(&temp_path) {
            let _ = file.sync_all();
        }
        let size_bytes = file_bytes_or_zero(&temp_path);
        let sha256 = compute_file_sha256(&temp_path)?;
        if destination_path.exists() {
            let _ = std::fs::remove_file(destination_path);
        }
        std::fs::rename(&temp_path, destination_path)?;

        Ok(CoreSnapshotSummary {
            size_bytes,
            source_size_bytes,
            core_table_count: table_count,
            core_row_count: row_count,
            sha256,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{NewRoot, UserMetadataPatch};

    #[test]
    fn core_backup_preserves_user_data_and_excludes_regeneratable_blobs() {
        let dir = tempfile::tempdir().unwrap();
        let source_path = dir.path().join("catalog.sqlite");
        let backup_path = dir.path().join("backups").join("core.mangoo-backup.sqlite");

        let db = Database::open(&source_path).unwrap();
        db.apply_migrations().unwrap();
        let root_id = db
            .add_root(NewRoot {
                path: dir.path().join("root").to_string_lossy().into_owned(),
                display_name: "Art".into(),
            })
            .unwrap();
        db.connection_for_fsops()
            .execute_batch(&format!(
                "INSERT INTO folders(root_id,parent_id,name,path_hash,status) VALUES ({root_id},NULL,'','root','active');
                 INSERT INTO files(root_id,folder_id,name,ext,size,mtime,status) VALUES ({root_id},last_insert_rowid(),'hero.png','png',4096,1700000000,'active');"
            ))
            .unwrap();
        let file_id: i64 = db
            .connection_for_fsops()
            .query_row("SELECT id FROM files LIMIT 1", [], |row| row.get(0))
            .unwrap();
        let tag = db.create_tag("concept", Some("#4fd1c5")).unwrap();
        db.add_file_tag(file_id, tag.id).unwrap();
        db.upsert_user_metadata_partial(
            file_id,
            UserMetadataPatch {
                rating: Some(Some(5)),
                favorite: Some(true),
                note: Some(Some("keep this note safe".into())),
                links: None,
            },
        )
        .unwrap();
        // Insert a large regeneratable thumbnail blob that must NOT enter core backup.
        let fake_blob = vec![0xAB_u8; 2 * 1024 * 1024];
        db.connection_for_fsops()
            .execute(
                "INSERT INTO thumb_blobs(file_id,profile,data,width,height,byte_size,output_format,created_at,updated_at) \
                 VALUES (?1,'grid_320',?2,320,320,?3,'image/webp',1,1)",
                rusqlite::params![file_id, fake_blob, fake_blob.len() as i64],
            )
            .unwrap();
        let health = db.database_health_stats().unwrap();
        assert!(health.cache_blob_bytes >= 2 * 1024 * 1024);

        let summary = export_core_content_backup(&source_path, &backup_path).unwrap();
        assert!(backup_path.is_file());
        assert!(
            summary.source_size_bytes.saturating_sub(summary.size_bytes) >= 1024 * 1024,
            "backup ({}) should exclude 2 MiB thumb_blobs from source ({})",
            summary.size_bytes,
            summary.source_size_bytes
        );
        assert!(summary.core_row_count > 0);
        verify_library_core_backup(&backup_path, None).unwrap();

        // Simulate data loss, restore from core backup, and confirm full recovery + FTS backfill.
        let staged = dir.path().join("restored.sqlite");
        prepare_restored_catalog(&backup_path, &staged).unwrap();
        let restored = Database::open(&staged).unwrap();
        let (rating, favorite, note): (i64, i64, String) = restored
            .connection_for_fsops()
            .query_row(
                "SELECT rating, favorite, note FROM user_metadata WHERE file_id = ?1",
                [file_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(rating, 5);
        assert_eq!(favorite, 1);
        assert_eq!(note, "keep this note safe");
        let thumb_count: i64 = restored
            .connection_for_fsops()
            .query_row("SELECT COUNT(*) FROM thumb_blobs", [], |row| row.get(0))
            .unwrap();
        assert_eq!(thumb_count, 0);
        let fts_count: i64 = restored
            .connection_for_fsops()
            .query_row("SELECT COUNT(*) FROM media_fts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(fts_count, 1);
        let source_triggers: i64 = db
            .connection_for_fsops()
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let restored_triggers: i64 = restored
            .connection_for_fsops()
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(restored_triggers, source_triggers);
    }

    #[test]
    fn optimize_database_compacts_freelist_and_passes_quick_check() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("opt.sqlite");
        let db = Database::open(&db_path).unwrap();
        db.apply_migrations().unwrap();
        db.connection_for_fsops()
            .execute_batch(
                "CREATE TABLE scratch_pad(id INTEGER PRIMARY KEY, payload BLOB);
                 WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x<200)
                 INSERT INTO scratch_pad(payload) SELECT randomblob(4096) FROM cnt;
                 DELETE FROM scratch_pad;
                 DROP TABLE scratch_pad;",
            )
            .unwrap();
        let result = db.optimize_database(true).unwrap();
        assert!(result.integrity_ok);
        assert_eq!(result.after.freelist_pages, 0);
    }

    #[test]
    fn host_backup_config_and_rolling_retention_prune_oldest() {
        let dir = tempfile::tempdir().unwrap();
        let host_path = dir.path().join("host.sqlite");
        let registry = HostRegistry::open(&host_path).unwrap();
        let initial = registry.backup_config().unwrap();
        assert!(initial.enabled);
        assert_eq!(initial.interval_hours, 24);
        assert_eq!(initial.max_backups_per_library, 7);

        let updated = registry
            .update_backup_config(BackupConfigPatch {
                enabled: Some(true),
                interval_hours: Some(6),
                max_backups_per_library: Some(2),
                backup_scope: Some("active".into()),
                include_host_registry: Some(true),
                custom_directory: Some(Some(
                    dir.path()
                        .join("custom-backups")
                        .to_string_lossy()
                        .into_owned(),
                )),
            })
            .unwrap();
        assert_eq!(updated.interval_hours, 6);
        assert_eq!(updated.max_backups_per_library, 2);
        assert_eq!(updated.backup_scope, "active");

        for i in 1..=4 {
            let file_path = dir.path().join(format!("b{i}.sqlite"));
            std::fs::write(&file_path, b"test").unwrap();
            registry
                .insert_backup_record(&BackupRecord {
                    backup_id: format!("backup-{i}"),
                    target_kind: "library".into(),
                    library_uuid: Some("lib-1".into()),
                    library_name: "Demo".into(),
                    trigger_kind: "auto".into(),
                    file_path: file_path.to_string_lossy().into_owned(),
                    file_name: format!("b{i}.sqlite"),
                    size_bytes: 4,
                    source_size_bytes: 40,
                    core_table_count: 10,
                    core_row_count: 50,
                    sha256: "abc".into(),
                    created_at: i * 1000,
                    file_exists: true,
                })
                .unwrap();
        }
        let pruned = registry
            .prune_backup_records("library", Some("lib-1"), 2)
            .unwrap();
        assert_eq!(pruned.len(), 2);
        assert_eq!(pruned[0].backup_id, "backup-2");
        assert_eq!(pruned[1].backup_id, "backup-1");

        let remaining = registry.list_backup_records(Some("lib-1")).unwrap();
        assert_eq!(remaining.len(), 2);
        assert_eq!(remaining[0].backup_id, "backup-4");
        assert_eq!(remaining[1].backup_id, "backup-3");

        let host_snap = dir.path().join("host-snap.sqlite");
        let summary = registry.export_host_backup_snapshot(&host_snap).unwrap();
        assert!(host_snap.is_file());
        assert!(summary.size_bytes > 0);
        assert!(summary.core_table_count > 0);
    }

    #[test]
    fn restore_preserves_monotonic_outbox_sequence_and_terminalizes_outgoing_heads() {
        let dir = tempfile::tempdir().unwrap();
        let catalog_path = dir.path().join("catalog.sqlite");
        let backup_path = dir.path().join("backup.sqlite");
        let staged_path = dir.path().join("staged.sqlite");

        // 1. Create catalog and take an early backup at low outbox sequence.
        let catalog = Database::open(&catalog_path).unwrap();
        catalog.apply_migrations().unwrap();
        export_core_content_backup(&catalog_path, &backup_path).unwrap();

        // 2. Advance outgoing catalog's notification outbox and leave an active running operation.
        let mut active_op = crate::db::notification_outbox::NotificationOperation {
            operation_id: "scan:active-before-restore".into(),
            library_uuid: None,
            root_uuid: None,
            managed_root_action: None,
            revision: 1,
            kind: "root_scan".into(),
            category: "scan".into(),
            origin: "user".into(),
            presentation: "important".into(),
            status: "running".into(),
            phase: Some("scanning".into()),
            title: "扫描目录".into(),
            summary: Some("正在扫描".into()),
            task_id: Some(42),
            root_id: Some(1),
            folder_id: None,
            file_id: None,
            current_value: 10,
            total_value: Some(100),
            unit: Some("items".into()),
            error_code: None,
            error_detail: None,
            cancellable: true,
            retryable: false,
            attempt: 1,
            occurrence_count: 1,
            started_at: 1000,
            updated_at: 1000,
            completed_at: None,
        };
        for step in 0..5 {
            active_op.updated_at = 1000 + step * 2000;
            active_op.current_value = step * 10;
            catalog
                .publish_notification_operation(
                    &mut active_op,
                    crate::db::notification_outbox::PublishMode::Phase,
                )
                .unwrap();
        }
        let outgoing_events = catalog.list_notification_outbox(0, 50).unwrap();
        let outgoing_max_seq = outgoing_events
            .last()
            .map(|event| event.sequence)
            .unwrap_or(0);
        assert!(outgoing_max_seq >= 5);
        let outgoing_revision = active_op.revision;
        drop(catalog);

        // 3. Capture continuity and stage the older backup.
        let continuity = capture_outgoing_notification_continuity(&catalog_path);
        assert_eq!(continuity.min_outbox_sequence, outgoing_max_seq);
        assert_eq!(continuity.interrupted_heads.len(), 1);
        prepare_restored_catalog_with_continuity(&backup_path, &staged_path, Some(&continuity))
            .unwrap();

        // 4. Desktop polling after outgoing_max_seq receives the terminal interrupted event.
        let restored = Database::open(&staged_path).unwrap();
        let next_events = restored
            .list_notification_outbox(outgoing_max_seq, 50)
            .unwrap();
        assert_eq!(next_events.len(), 1);
        assert!(next_events[0].sequence > outgoing_max_seq);
        assert_eq!(
            next_events[0].operation.operation_id,
            "scan:active-before-restore"
        );
        assert_eq!(next_events[0].operation.status, "failed");
        assert_eq!(
            next_events[0].operation.error_code.as_deref(),
            Some("interrupted")
        );
        assert!(next_events[0].operation.revision > outgoing_revision);
    }
}
