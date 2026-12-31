import sqlite3
import sys
import tempfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
HOST_MIGRATIONS = [
    ROOT / "crates" / "core" / "host_migrations" / "0001_host_registry.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0002_sync_protocol_foundation.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0003_plugin_runtime.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0004_provider_root_discovery.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0005_sync_orchestration.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0006_sync_orchestration_recovery.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0007_onedrive_auth_configuration.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0008_plugin_credential_retirement.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0009_plugin_auth_cancellation.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0010_plugin_secret_handles.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0011_plugin_secret_creations.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0012_sync_root_bindings.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0013_sync_root_reenable_generation.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0014_sync_root_preflights.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0015_sync_root_recovery.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0016_remote_root_inventory.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0017_restore_action_contracts.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0018_descriptor_snapshots.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0019_plugin_lifecycle.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0020_plugin_contributions.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0021_library_registration_visibility.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0022_separated_library_storage.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0023_host_plugin_records.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0024_notebook_libraries.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0025_workspace_leases.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0026_default_enable_ppm_and_cleanup_fake_sync.sql",
    ROOT / "crates" / "core" / "host_migrations" / "0027_core_backup.sql",
]
MIGRATIONS = [
    ROOT / "crates" / "core" / "migrations" / "0001_initial.sql",
    ROOT / "crates" / "core" / "migrations" / "0002_task_progress.sql",
    ROOT / "crates" / "core" / "migrations" / "0003_browsing_indexes.sql",
    ROOT / "crates" / "core" / "migrations" / "0004_thumbnail_state.sql",
    ROOT / "crates" / "core" / "migrations" / "0005_thumbnail_source_fingerprint.sql",
    ROOT / "crates" / "core" / "migrations" / "0006_thumbnail_task_attempt_fingerprint.sql",
    ROOT / "crates" / "core" / "migrations" / "0007_task_status_contract.sql",
    ROOT / "crates" / "core" / "migrations" / "0008_task_attempt_generation.sql",
    ROOT / "crates" / "core" / "migrations" / "0009_scan_reconciliation.sql",
    ROOT / "crates" / "core" / "migrations" / "0010_media_fts_contentless_delete.sql",
    ROOT / "crates" / "core" / "migrations" / "0011_plugins_extended.sql",
    ROOT / "crates" / "core" / "migrations" / "0012_preview_pipeline_refactor.sql",
    ROOT / "crates" / "core" / "migrations" / "0013_preview_served_by.sql",
    ROOT / "crates" / "core" / "migrations" / "0015_root_status_browsing_indexes.sql",
    ROOT / "crates" / "core" / "migrations" / "0016_folder_status_browsing_indexes.sql",
    ROOT / "crates" / "core" / "migrations" / "0017_thumbnail_task_indexes.sql",
    ROOT / "crates" / "core" / "migrations" / "0018_thumb_failure_kind.sql",
    ROOT / "crates" / "core" / "migrations" / "0019_root_pending_delete.sql",
    ROOT / "crates" / "core" / "migrations" / "0020_root_purge_task_kind.sql",
    ROOT / "crates" / "core" / "migrations" / "0021_notification_outbox.sql",
    ROOT / "crates" / "core" / "migrations" / "0022_file_operation_journal.sql",
    ROOT / "crates" / "core" / "migrations" / "0023_file_operation_recovery_metadata.sql",
    ROOT / "crates" / "core" / "migrations" / "0024_file_operation_object_binding.sql",
    ROOT / "crates" / "core" / "migrations" / "0025_preview_blobs.sql",
    ROOT / "crates" / "core" / "migrations" / "0026_preview_failures.sql",
    ROOT / "crates" / "core" / "migrations" / "0027_sync_protocol_foundation.sql",
    ROOT / "crates" / "core" / "migrations" / "0028_remove_catalog_plugins.sql",
    ROOT / "crates" / "core" / "migrations" / "0029_media_object_storage.sql",
    ROOT / "crates" / "core" / "migrations" / "0030_sync_root_identity.sql",
    ROOT / "crates" / "core" / "migrations" / "0031_sync_root_generation_fence.sql",
    ROOT / "crates" / "core" / "migrations" / "0032_sync_root_reconciliation.sql",
    ROOT / "crates" / "core" / "migrations" / "0033_media_materialization_destination.sql",
    ROOT / "crates" / "core" / "migrations" / "0034_all_file_collection.sql",
    ROOT / "crates" / "core" / "migrations" / "0035_materialization_staging_ownership.sql",
    ROOT / "crates" / "core" / "migrations" / "0036_all_file_browsing.sql",
    ROOT / "crates" / "core" / "migrations" / "0037_decoder_presentations.sql",
    ROOT / "crates" / "core" / "migrations" / "0038_folder_appearance.sql",
    ROOT / "crates" / "core" / "migrations" / "0039_directory_preferences.sql",
    ROOT / "crates" / "core" / "migrations" / "0040_plugin_records.sql",
    ROOT / "crates" / "core" / "migrations" / "0041_notebook_search.sql",
    ROOT / "crates" / "core" / "migrations" / "0042_notebook_search_parts.sql",
    ROOT / "crates" / "core" / "migrations" / "0043_file_cache_revision.sql",
    ROOT / "crates" / "core" / "migrations" / "0044_folder_file_counts.sql",
    ROOT / "crates" / "core" / "migrations" / "0045_thumbnail_worker_queues.sql",
    ROOT / "crates" / "core" / "migrations" / "0046_thumbnail_metadata.sql",
    ROOT / "crates" / "core" / "migrations" / "0047_file_index_consolidation.sql",
    ROOT / "crates" / "core" / "migrations" / "0048_file_kind_browsing.sql",
    ROOT / "crates" / "core" / "migrations" / "0049_folder_kind_counts.sql",
    ROOT / "crates" / "core" / "migrations" / "0050_small_image_index.sql",
    ROOT / "crates" / "core" / "migrations" / "0051_format_filter.sql",
    ROOT / "crates" / "core" / "migrations" / "0052_custom_thumbnails.sql",
    ROOT / "crates" / "core" / "migrations" / "0053_remote_media_index.sql",
    ROOT / "crates" / "core" / "migrations" / "0054_file_size_order.sql",
    ROOT / "crates" / "core" / "migrations" / "0055_natural_name_sort.sql",
    ROOT / "crates" / "core" / "migrations" / "0056_metadata_links_indexes_and_search.sql",
    ROOT / "crates" / "core" / "migrations" / "0057_folder_metadata.sql",
    ROOT / "crates" / "core" / "migrations" / "0058_folder_manual_sort.sql",
    ROOT / "crates" / "core" / "migrations" / "0059_retry_oversized_thumbnail_failures.sql",
    ROOT / "crates" / "core" / "migrations" / "0060_root_excluded_directories.sql",
    ROOT / "crates" / "core" / "migrations" / "0061_scan_stats_and_notification_indexes.sql",
    ROOT / "crates" / "core" / "migrations" / "0062_large_library_scale_indexes.sql",
]

TASK_PROGRESS_COLUMNS = {
    "items_seen",
    "items_total",
    "folders_seen",
    "media_files_seen",
    "files_seen",
    "skipped_files",
    "thumbnail_source_fingerprint",
    "attempt_generation",
}

REQUIRED_TABLES = {
    "schema_migrations",
    "folder_file_counts",
    "plugin_records",
    "notebook_fts",
    "notebook_search_pending",
    "notebook_search_parts",
    "plugin_record_revisions",
    "directory_sort_rules",
    "root_excluded_directories",
    "roots",
    "folders",
    "files",
    "media",
    "user_metadata",
    "folder_metadata",
    "tags",
    "file_tags",
    "folder_tags",
    "thumbs",
    "tasks",
    "file_operations",
    "media_fts",
    "media_fts_trigram",
    "thumb_blobs",
    "custom_thumbnails",
    "preview_blobs",
    "preview_failures",
    "notification_operation_heads",
    "notification_outbox",
    "sync_local_state",
    "sync_actor_epochs",
    "sync_actor_frontiers",
    "sync_events",
    "sync_outbox",
    "sync_segments",
    "sync_inbox_segments",
    "sync_field_versions",
    "sync_set_adds",
    "sync_set_removals",
    "sync_location_revisions",
    "sync_location_heads",
    "sync_location_supersedes",
    "sync_tombstone_tokens",
    "sync_tombstone_removals",
    "asset_content_revisions",
    "asset_content_heads",
    "asset_content_supersedes",
    "sync_conflicts",
    "sync_publication_intents",
    "sync_checkpoints",
    "sync_checkpoint_watermarks",
    "sync_bulk_operations",
    "sync_bulk_items",
    "sync_local_file_identities",
    "sync_local_folder_identities",
    "sync_identity_conflicts",
    "media_chunks",
    "media_packs",
    "media_manifests",
    "media_content_manifest_links",
    "media_publication_jobs",
    "media_publication_objects",
    "media_materialization_jobs",
    "media_verified_ranges",
    "media_remote_objects",
    "media_reachability",
    "sync_root_descriptors",
    "sync_root_local_bindings",
    "sync_root_reconciliation_applied",
    "sync_root_publish_cutovers",
}

REQUIRED_HOST_SYNC_ROOT_TABLES = {
    "library_local_settings",
    "remote_sync_roots",
    "local_root_bindings",
    "root_operations",
    "root_cutover_snapshots",
    "root_comparison_plans",
    "root_comparison_items",
    "root_comparison_resolutions",
    "root_relocation_operations",
    "root_stop_plans",
    "root_visibility_reconciliations",
    "root_comparison_snapshots",
    "root_reconciliation_work",
    "root_publish_as_new",
}

REQUIRED_INDEXES = {
    "idx_folder_file_counts_folder",
    "idx_root_excluded_directories_root",
    "idx_notebook_search_parts_record",
    "idx_plugin_records_owner_collection",
    "idx_plugin_records_owner_revision",
    "idx_plugin_records_uncaptured",
    "idx_sync_file_os_identity",
    "idx_sync_file_fingerprint",
    "idx_sync_file_path_candidates",
    "idx_files_browse_root_mtime",
    "idx_files_browse_folder_mtime",
    "idx_files_browse_mtime",
    "idx_folders_root_parent_name",
    "idx_files_folder_status_mtime_id",
    "idx_folders_parent_status_id",
    "idx_files_root_status_mtime_id",
    "idx_files_global_mtime_id",
    "idx_folders_parent_status_natural_name_id",
    "idx_folders_parent_status_manual_name_id",
    "idx_files_folder_status_natural_name_id",
    "idx_files_root_status_natural_name_id",
    "idx_files_global_natural_name_id",
    "idx_files_browse_folder_natural_name",
    "idx_files_browse_root_natural_name",
    "idx_files_browse_natural_name",
    "idx_media_kind_file",
    "idx_user_metadata_rating",
    "idx_user_metadata_favorite",
    "idx_file_tags_tag_file",
    "idx_folder_metadata_rating",
    "idx_folder_metadata_favorite",
    "idx_folder_tags_tag_folder",
    "idx_thumbs_profile_state",
    "idx_thumbs_state_updated",
    "idx_tasks_status_priority",
    "idx_tasks_kind_file_status",
    "idx_tasks_kind_status_priority",
    "idx_tasks_pending_thumb_foreground",
    "idx_tasks_pending_thumb_background",
    "idx_file_operations_status_created",
    "idx_thumb_blobs_profile_updated_at",
    "idx_thumb_blobs_metadata",
    "idx_custom_thumbnails_metadata",
    "idx_media_remote_index_pending",
    "idx_files_global_size",
    "idx_files_root_size",
    "idx_files_folder_size",
    "idx_media_grid_small",
    "idx_files_root_extension_mtime",
    "idx_preview_blobs_updated_at",
    "idx_roots_pending_delete",
    "idx_notification_heads_status_updated",
    "idx_notification_operation_heads_dirty",
    "idx_files_root_active_scan_seen",
    "idx_folders_root_active_scan_seen",
    "idx_tasks_file_id",
    "idx_tasks_folder_id",
    "idx_folders_root_active_parent",
    "idx_files_global_active_mtime_id",
    "idx_file_operations_group",
    "idx_file_operations_pending",
    "ux_roots_root_uuid",
    "ux_folders_folder_uuid",
    "ux_files_asset_uuid",
    "ux_tags_tag_uuid",
    "idx_sync_outbox_pending",
    "idx_sync_outbox_segment",
    "idx_sync_inbox_ready",
    "idx_sync_publication_retry",
    "idx_sync_checkpoint_watermark_actor",
    "idx_sync_bulk_items_pending",
    "idx_sync_set_removals_observed_add",
    "idx_sync_location_supersedes_observed",
    "idx_sync_tombstone_removals_observed",
    "idx_asset_content_supersedes_observed",
    "idx_sync_conflicts_entity_kind_open",
    "idx_media_chunks_pack",
    "idx_media_manifests_content",
    "idx_media_publication_work",
    "idx_media_materialization_work",
    "idx_media_reachability_revision",
    "ux_roots_root_folder_uuid",
    "ux_folders_root_empty_sentinel",
    "idx_sync_root_descriptors_library_lifecycle",
    "idx_sync_root_descriptors_updated",
    "idx_sync_root_local_bindings_library_state",
    "idx_sync_root_local_bindings_generation",
    "idx_tasks_root_binding_work",
    "idx_file_operations_root_binding_work",
    "idx_sync_publication_root_binding_work",
    "idx_media_publication_root_binding_work",
    "idx_media_materialization_root_binding_work",
}

EXPECTED_MEDIA_COLUMNS = {
    "file_id",
    "kind",
    "width",
    "height",
    "duration_ms",
    "codec",
    "orientation",
    "has_alpha",
    "dominant_color",
    "phash",
    "metadata_status",
}
EXPECTED_MEDIA_COLUMNS |= {"preview_placeholder", "preview_placeholder_format"}

EXPECTED_THUMB_BLOBS_COLUMNS = {
    "file_id",
    "profile",
    "data",
    "width",
    "height",
    "byte_size",
    "output_format",
    "created_at",
    "updated_at",
}

EXPECTED_PREVIEW_BLOBS_COLUMNS = {
    "file_id",
    "profile",
    "data",
    "width",
    "height",
    "byte_size",
    "output_format",
    "source_size",
    "source_mtime",
    "created_at",
    "updated_at",
}

EXPECTED_PREVIEW_FAILURES_COLUMNS = {
    "file_id",
    "profile",
    "failure_kind",
    "error",
    "source_size",
    "source_mtime",
    "created_at",
    "updated_at",
}

THUMBNAIL_STATUSES = {"pending", "queued", "ready", "failed", "skipped_small"}
TASK_STATUSES = {"pending", "running", "succeeded", "failed", "cancelled"}
TASK_KINDS = {"root_scan", "thumbnail"}
THUMBNAIL_PROFILE = "grid_320"
THUMBNAIL_FORMAT = "image/webp"


def fail(message: str) -> None:
    print(f"FAIL: {message}", file=sys.stderr)
    raise SystemExit(1)


def table_has_column(conn: sqlite3.Connection, table: str, column: str) -> bool:
    return any(row[1] == column for row in conn.execute(f"PRAGMA table_info({table})"))


def index_key_columns(conn: sqlite3.Connection, index_name: str):
    return [
        (row[2], bool(row[3]))
        for row in conn.execute(f"PRAGMA index_xinfo('{index_name}')")
        if row[5] == 1
    ]


def apply_migration(conn: sqlite3.Connection, migration: Path) -> None:
    name = migration.name
    if name == "0036_all_file_browsing.sql":
        if conn.execute("SELECT 1 FROM schema_migrations WHERE version=36").fetchone() is None:
            conn.executescript(migration.read_text(encoding="utf-8"))
        return
    if name == "0035_materialization_staging_ownership.sql":
        if conn.execute("SELECT 1 FROM schema_migrations WHERE version=35").fetchone() is None:
            conn.executescript(migration.read_text(encoding="utf-8"))
        return
    if name == "0034_all_file_collection.sql":
        if conn.execute("SELECT 1 FROM schema_migrations WHERE version=34").fetchone() is None:
            conn.executescript(migration.read_text(encoding="utf-8"))
        return
    if name == "0033_media_materialization_destination.sql":
        if conn.execute("SELECT 1 FROM schema_migrations WHERE version=33").fetchone() is None:
            conn.executescript(migration.read_text(encoding="utf-8"))
        return
    if name in {"0027_sync_protocol_foundation.sql", "0029_media_object_storage.sql"}:
        version = 27 if name.startswith("0027") else 29
        already_applied = conn.execute(
            "SELECT 1 FROM schema_migrations WHERE version = ?", (version,)
        ).fetchone()
        if already_applied is None:
            conn.executescript(migration.read_text(encoding="utf-8"))
        return
    if name == "0009_scan_reconciliation.sql":
        if not table_has_column(conn, "roots", "active_scan_generation"):
            conn.executescript(migration.read_text(encoding="utf-8"))
        for table in ("folders", "files"):
            if not table_has_column(conn, table, "scan_seen_at"):
                conn.execute(f"ALTER TABLE {table} ADD COLUMN scan_seen_at INTEGER")
        conn.execute(
            """
            INSERT OR IGNORE INTO schema_migrations(version, name, applied_at)
            VALUES (9, 'scan_reconciliation', unixepoch())
            """
        )
        return
    if name == "0012_preview_pipeline_refactor.sql":
        if not table_has_column(conn, "media", "preview_placeholder"):
            conn.execute("ALTER TABLE media ADD COLUMN preview_placeholder BLOB")
        if not table_has_column(conn, "media", "preview_placeholder_format"):
            conn.execute(
                "ALTER TABLE media ADD COLUMN preview_placeholder_format TEXT NOT NULL DEFAULT 'image/webp'"
            )
        conn.executescript(migration.read_text(encoding="utf-8"))
        return
    if name == "0020_root_purge_task_kind.sql":
        # This migration's Rust counterpart always runs after the in-code
        # `interactive_folder_scan_task_contract` migration (version 14, which
        # adds `tasks.folder_id` and is never mirrored here as a standalone
        # file), so by the time it runs on a real database `folder_id` already
        # exists. This standalone schema check applies the numbered .sql files
        # only, so backfill that prerequisite column first, same defensive
        # shape as the 0009 special case above.
        if not table_has_column(conn, "tasks", "folder_id"):
            conn.execute(
                "ALTER TABLE tasks ADD COLUMN folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL"
            )
        conn.executescript(migration.read_text(encoding="utf-8"))
        return
    if name == "0013_preview_served_by.sql":
        if not table_has_column(conn, "thumbs", "served_by"):
            conn.executescript(migration.read_text(encoding="utf-8"))
        else:
            conn.execute(
                """
                INSERT OR IGNORE INTO schema_migrations(version, name, applied_at)
                VALUES (13, 'preview_served_by', unixepoch())
                """
            )
        return
    conn.executescript(migration.read_text(encoding="utf-8"))


def verify_scan_reconciliation_repair_path() -> None:
    conn = sqlite3.connect(":memory:")
    try:
        conn.executescript(
            """
            CREATE TABLE schema_migrations (
              version INTEGER PRIMARY KEY,
              name TEXT NOT NULL,
              applied_at INTEGER NOT NULL
            );
            CREATE TABLE roots (
              id INTEGER PRIMARY KEY,
              active_scan_generation INTEGER
            );
            CREATE TABLE folders (
              id INTEGER PRIMARY KEY
            );
            CREATE TABLE files (
              id INTEGER PRIMARY KEY
            );
            """
        )
        apply_migration(
            conn,
            ROOT / "crates" / "core" / "migrations" / "0009_scan_reconciliation.sql",
        )
        for table in ("folders", "files"):
            if not table_has_column(conn, table, "scan_seen_at"):
                fail(f"0009 repair path did not add {table}.scan_seen_at")
        version = conn.execute(
            "SELECT version FROM schema_migrations WHERE version = 9"
        ).fetchone()
        if version is None:
            fail("0009 repair path did not record migration version 9")
    finally:
        conn.close()


def expect_integrity_error(conn: sqlite3.Connection, sql: str, params=()) -> None:
    try:
        conn.execute(sql, params)
    except sqlite3.IntegrityError:
        return
    fail(f"expected integrity error: {sql.strip()}")


def verify_workspace_lease_schema(conn: sqlite3.Connection) -> None:
    columns = {row[1] for row in conn.execute("PRAGMA table_info(workspace_leases)")}
    required = {
        "session_id", "boot_id", "owner_id", "request_id", "plugin_id",
        "lifecycle_epoch", "released_at", "outcomes_json",
    }
    if required - columns:
        fail(f"missing workspace lease fields: {sorted(required - columns)}")

    conn.execute("SAVEPOINT workspace_lease_fixture")
    add = """INSERT INTO workspace_leases(session_id,boot_id,owner_id,request_id,plugin_id,lifecycle_epoch)
             VALUES (?,'boot',?,?,'schema-test.workspace',1)"""
    conn.execute(add, ("first", "owner-a", "request-a"))
    expect_integrity_error(conn, add, ("second", "owner-b", "request-b"))
    expect_integrity_error(conn, "UPDATE workspace_leases SET released_at=1 WHERE session_id='first'")
    expect_integrity_error(conn, "UPDATE workspace_leases SET outcomes_json='[]' WHERE session_id='first'")
    conn.execute("UPDATE workspace_leases SET released_at=1, outcomes_json='[]' WHERE session_id='first'")
    expect_integrity_error(conn, add, ("replayed", "owner-a", "request-a"))
    conn.execute(add, ("next", "owner-b", "request-a"))
    conn.execute("ROLLBACK TO workspace_lease_fixture")
    conn.execute("RELEASE workspace_lease_fixture")


def verify_sync_upgrade_from_populated_v26() -> None:
    conn = sqlite3.connect(":memory:")
    try:
        for migration in MIGRATIONS:
            if migration.name == "0027_sync_protocol_foundation.sql":
                break
            apply_migration(conn, migration)
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute(
            "INSERT INTO roots(path, display_name, enabled, created_at) VALUES ('D:/Seed', 'Seed', 1, 1)"
        )
        root_id = conn.execute("SELECT id FROM roots").fetchone()[0]
        conn.execute(
            "INSERT INTO folders(root_id,parent_id,name,path_hash,mtime) VALUES (?,NULL,'','seed-root',1)",
            (root_id,),
        )
        folder_id = conn.execute("SELECT id FROM folders").fetchone()[0]
        conn.execute(
            "INSERT INTO files(root_id,folder_id,name,ext,size,mtime) VALUES (?,?,'seed.jpg','.jpg',1,1)",
            (root_id, folder_id),
        )
        conn.execute("INSERT INTO tags(name,color) VALUES ('seed-tag','#fff')")
        apply_migration(
            conn,
            ROOT / "crates" / "core" / "migrations" / "0027_sync_protocol_foundation.sql",
        )
        for table, column in (
            ("roots", "root_uuid"),
            ("folders", "folder_uuid"),
            ("files", "asset_uuid"),
            ("tags", "tag_uuid"),
        ):
            value = conn.execute(f"SELECT {column} FROM {table}").fetchone()[0]
            if not isinstance(value, bytes) or len(value) != 16:
                fail(f"v26 upgrade did not backfill {table}.{column}")
        # A second application must be an idempotent no-op through the same
        # schema_migrations gate used by Database::apply_migrations.
        apply_migration(
            conn,
            ROOT / "crates" / "core" / "migrations" / "0027_sync_protocol_foundation.sql",
        )
        count = conn.execute(
            "SELECT COUNT(*) FROM schema_migrations WHERE version = 27"
        ).fetchone()[0]
        if count != 1:
            fail("migration 27 rerun did not preserve one registration row")
    finally:
        conn.close()


def verify_media_upgrade_from_populated_v28() -> None:
    conn = sqlite3.connect(":memory:")
    try:
        for migration in MIGRATIONS:
            if migration.name == "0029_media_object_storage.sql":
                break
            apply_migration(conn, migration)
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute(
            "INSERT INTO roots(path,display_name,enabled,created_at) VALUES ('D:/Media','Media',1,1)"
        )
        root_id = conn.execute("SELECT id FROM roots").fetchone()[0]
        conn.execute(
            "INSERT INTO folders(root_id,parent_id,name,path_hash,mtime,folder_uuid) VALUES (?,NULL,'','root',1,randomblob(16))",
            (root_id,),
        )
        folder_id = conn.execute("SELECT id FROM folders").fetchone()[0]
        conn.execute(
            "INSERT INTO files(root_id,folder_id,name,ext,size,mtime,asset_uuid) VALUES (?,?,'seed.jpg','jpg',3,1,randomblob(16))",
            (root_id, folder_id),
        )
        asset_uuid = conn.execute("SELECT asset_uuid FROM files").fetchone()[0]
        revision_uuid = bytes(range(16))
        conn.execute(
            "INSERT INTO asset_content_revisions(content_revision_uuid,asset_uuid,byte_size,local_mutation_generation,created_at) VALUES (?,?,3,1,1)",
            (revision_uuid, asset_uuid),
        )
        apply_migration(
            conn,
            ROOT / "crates" / "core" / "migrations" / "0029_media_object_storage.sql",
        )
        if not table_has_column(conn, "asset_content_revisions", "source_mtime_ms"):
            fail("0029 did not add asset_content_revisions.source_mtime_ms")
        if conn.execute(
            "SELECT byte_size FROM asset_content_revisions WHERE content_revision_uuid=?",
            (revision_uuid,),
        ).fetchone() != (3,):
            fail("0029 did not preserve populated content revisions")
        apply_migration(
            conn,
            ROOT / "crates" / "core" / "migrations" / "0029_media_object_storage.sql",
        )
        if conn.execute(
            "SELECT COUNT(*) FROM schema_migrations WHERE version=29"
        ).fetchone() != (1,):
            fail("migration 29 rerun did not preserve one registration row")
    finally:
        conn.close()


def verify_sync_root_identity_contract() -> None:
    conn = sqlite3.connect(":memory:")
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        for migration in MIGRATIONS:
            apply_migration(conn, migration)
        descriptor = bytes(range(16))
        root_folder = bytes(range(16, 32))
        library_root = bytes(range(32, 48))
        conn.execute(
            "INSERT INTO sync_root_descriptors(root_uuid,root_folder_uuid,library_root_uuid,requested_name,materialized_name,materialization_fingerprint,lifecycle,updated_at) VALUES (?,?,?,?,?,?,'active',1)",
            (descriptor, root_folder, library_root, "Photos", "Photos", bytes(32)),
        )
        if conn.execute("SELECT COUNT(*) FROM roots").fetchone()[0] != 0:
            fail("unselected sync root descriptor created browse roots")
        expect_integrity_error(
            conn,
            "UPDATE sync_root_descriptors SET root_folder_uuid=? WHERE root_uuid=?",
            (bytes(16), descriptor),
        )
        conn.execute(
            "UPDATE sync_root_descriptors SET requested_name='Renamed',materialized_name='Renamed',logical_revision=2,updated_at=2 WHERE root_uuid=?",
            (descriptor,),
        )
        expect_integrity_error(
            conn,
            "UPDATE sync_root_descriptors SET requested_name='Stale',logical_revision=1,updated_at=3 WHERE root_uuid=?",
            (descriptor,),
        )
        expect_integrity_error(
            conn,
            "UPDATE sync_root_descriptors SET requested_name='Conflicting',updated_at=3 WHERE root_uuid=?",
            (descriptor,),
        )
        if conn.execute("SELECT COUNT(*) FROM schema_migrations WHERE version=30").fetchone()[0] != 1:
            fail("migration 30 was not registered exactly once")
    finally:
        conn.close()


def verify_sync_root_generation_fence_contract() -> None:
    conn = sqlite3.connect(":memory:")
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        for migration in MIGRATIONS:
            apply_migration(conn, migration)
        library_uuid = bytes(range(32, 48))
        root_uuid = bytes(range(16))
        root_folder_uuid = bytes(range(16, 32))
        binding_uuid = bytes(range(48, 64))
        conn.execute(
            "INSERT INTO sync_root_descriptors(root_uuid,root_folder_uuid,library_root_uuid,requested_name,materialized_name,materialization_fingerprint,lifecycle,updated_at) VALUES (?,?,?,?,?,?, 'active',1)",
            (root_uuid, root_folder_uuid, library_uuid, "Photos", "Photos", bytes(32)),
        )
        conn.execute(
            "INSERT INTO roots(path,display_name,enabled,created_at,root_uuid) VALUES ('D:/Photos','Photos',1,1,?)",
            (root_uuid,),
        )
        root_id = conn.execute("SELECT id FROM roots").fetchone()[0]
        conn.execute(
            "INSERT INTO folders(root_id,parent_id,name,path_hash,folder_uuid) VALUES (?,NULL,'','root',?)",
            (root_id, root_folder_uuid),
        )
        conn.execute(
            "UPDATE roots SET root_folder_uuid=? WHERE id=?",
            (root_folder_uuid, root_id),
        )
        conn.execute(
            "INSERT INTO sync_local_state(singleton,library_uuid,device_uuid,catalog_stream_uuid,updated_at) VALUES (1,?,randomblob(16),randomblob(16),1)",
            (library_uuid,),
        )
        conn.execute(
            "INSERT INTO sync_root_local_bindings(root_uuid,library_uuid,local_binding_uuid,binding_generation,state,root_id,operation_revision,updated_at) VALUES (?,?,?,1,'active',?,1,1)",
            (root_uuid, library_uuid, binding_uuid, root_id),
        )
        asset_uuid = bytes(range(64, 80))
        revision_uuid = bytes(range(80, 96))
        intent_uuid = bytes(range(96, 112))
        conn.execute(
            "INSERT INTO files(root_id,folder_id,name,ext,size,mtime,asset_uuid) VALUES (?,?,'photo.jpg','jpg',3,1,?)",
            (root_id, conn.execute("SELECT id FROM folders WHERE root_id=?", (root_id,)).fetchone()[0], asset_uuid),
        )
        conn.execute(
            "INSERT INTO asset_content_revisions(content_revision_uuid,asset_uuid,byte_size,local_mutation_generation,created_at) VALUES (?,?,3,1,1)",
            (revision_uuid, asset_uuid),
        )
        expect_integrity_error(
            conn,
            "UPDATE sync_root_local_bindings SET binding_generation=0,operation_revision=2 WHERE root_uuid=?",
            (root_uuid,),
        )
        conn.execute(
            "INSERT INTO tasks(kind,priority,status,root_id,created_at,updated_at) VALUES ('root_scan',0,'pending',?,1,1)",
            (root_id,),
        )
        task_id = conn.execute("SELECT id FROM tasks").fetchone()[0]
        if conn.execute(
            "SELECT root_uuid,local_binding_uuid,binding_generation FROM tasks WHERE id=?",
            (task_id,),
        ).fetchone() != (root_uuid, binding_uuid, 1):
            fail("managed task did not snapshot Catalog root ownership")
        conn.execute(
            "INSERT INTO file_operations(operation,source_path,status,created_at,root_id) VALUES ('rename','D:/Photos/photo.jpg','pending',1,?)",
            (root_id,),
        )
        file_operation_id = conn.execute(
            "SELECT id FROM file_operations ORDER BY id DESC LIMIT 1"
        ).fetchone()[0]
        conn.execute(
            "INSERT INTO sync_publication_intents(intent_uuid,asset_uuid,content_revision_uuid,local_mutation_generation,source_path,state,created_at,updated_at) VALUES (?,?,?,1,'D:/Photos/photo.jpg','pending-hash',1,1)",
            (intent_uuid, asset_uuid, revision_uuid),
        )
        conn.execute(
            "INSERT INTO media_publication_jobs(intent_uuid,phase,created_at,updated_at) VALUES (?,'pending-hash',1,1)",
            (intent_uuid,),
        )
        conn.execute(
            "INSERT INTO media_materialization_jobs(content_revision_uuid,asset_uuid,destination_relpath,phase,expected_length,created_at,updated_at) VALUES (?,?,'photo.jpg','pending',3,1,1)",
            (revision_uuid, asset_uuid),
        )
        for table, key_column, key_value in (
            ("file_operations", "id", file_operation_id),
            ("sync_publication_intents", "intent_uuid", intent_uuid),
            ("media_publication_jobs", "intent_uuid", intent_uuid),
            ("media_materialization_jobs", "content_revision_uuid", revision_uuid),
        ):
            if conn.execute(
                f"SELECT root_uuid,local_binding_uuid,binding_generation FROM {table} WHERE {key_column}=?",
                (key_value,),
            ).fetchone() != (root_uuid, binding_uuid, 1):
                fail(f"managed {table} row did not snapshot Catalog root ownership")
        expect_integrity_error(
            conn,
            "INSERT INTO tasks(kind,priority,status,created_at,updated_at,root_uuid,local_binding_uuid,binding_generation) VALUES ('thumbnail',0,'pending',1,1,?,?,1)",
            (root_uuid, binding_uuid),
        )
        expect_integrity_error(
            conn,
            "UPDATE file_operations SET local_binding_uuid=NULL WHERE id=?",
            (file_operation_id,),
        )
        expect_integrity_error(
            conn,
            "UPDATE sync_publication_intents SET binding_generation=NULL WHERE intent_uuid=?",
            (intent_uuid,),
        )
        expect_integrity_error(
            conn,
            "UPDATE media_publication_jobs SET local_binding_uuid=? WHERE intent_uuid=?",
            (bytes(reversed(binding_uuid)), intent_uuid),
        )
        expect_integrity_error(
            conn,
            "UPDATE media_materialization_jobs SET root_uuid=NULL WHERE content_revision_uuid=?",
            (revision_uuid,),
        )
        conn.execute(
            "UPDATE sync_root_local_bindings SET binding_generation=2,operation_revision=2,updated_at=2 WHERE root_uuid=?",
            (root_uuid,),
        )
        expect_integrity_error(
            conn,
            "UPDATE tasks SET status='running' WHERE id=?",
            (task_id,),
        )
        expect_integrity_error(
            conn,
            "UPDATE file_operations SET journal_phase='executing' WHERE id=?",
            (file_operation_id,),
        )
        expect_integrity_error(
            conn,
            "UPDATE sync_publication_intents SET state='pending-manifest' WHERE intent_uuid=?",
            (intent_uuid,),
        )
        expect_integrity_error(
            conn,
            "UPDATE media_publication_jobs SET owner_token='worker' WHERE intent_uuid=?",
            (intent_uuid,),
        )
        expect_integrity_error(
            conn,
            "UPDATE media_materialization_jobs SET owner_token='worker' WHERE content_revision_uuid=?",
            (revision_uuid,),
        )
        conn.execute(
            "INSERT INTO tasks(kind,priority,status,created_at,updated_at) VALUES ('thumbnail',0,'pending',1,1)"
        )
        legacy_task = conn.execute(
            "SELECT root_uuid,local_binding_uuid,binding_generation FROM tasks ORDER BY id DESC LIMIT 1"
        ).fetchone()
        if legacy_task != (None, None, None):
            fail("legacy task must remain unowned")
        expect_integrity_error(
            conn,
            "INSERT INTO tasks(kind,priority,status,created_at,updated_at,root_uuid) VALUES ('thumbnail',0,'pending',1,1,?)",
            (root_uuid,),
        )
        if conn.execute(
            "SELECT COUNT(*) FROM schema_migrations WHERE version=31"
        ).fetchone() != (1,):
            fail("migration 31 was not registered exactly once")
        for sql, params, expected_index in (
            ("SELECT id FROM tasks WHERE root_uuid=? AND local_binding_uuid=? AND binding_generation<? AND status IN ('pending','running') ORDER BY id LIMIT 100", (root_uuid, binding_uuid, 2), "idx_tasks_root_binding_work"),
            ("SELECT id FROM file_operations WHERE root_uuid=? AND local_binding_uuid=? AND binding_generation<? AND status='pending' ORDER BY id LIMIT 100", (root_uuid, binding_uuid, 2), "idx_file_operations_root_binding_work"),
            ("SELECT intent_uuid FROM sync_publication_intents WHERE root_uuid=? AND local_binding_uuid=? AND binding_generation<? AND state='pending-hash' ORDER BY intent_uuid LIMIT 100", (root_uuid, binding_uuid, 2), "idx_sync_publication_root_binding_work"),
            ("SELECT intent_uuid FROM media_publication_jobs WHERE root_uuid=? AND local_binding_uuid=? AND binding_generation<? AND phase='pending-hash' ORDER BY intent_uuid LIMIT 100", (root_uuid, binding_uuid, 2), "idx_media_publication_root_binding_work"),
            ("SELECT content_revision_uuid FROM media_materialization_jobs WHERE root_uuid=? AND local_binding_uuid=? AND binding_generation<? AND phase='pending' ORDER BY content_revision_uuid LIMIT 100", (root_uuid, binding_uuid, 2), "idx_media_materialization_root_binding_work"),
        ):
            assert_query_plan_uses(conn, sql, params, expected_index)
    finally:
        conn.close()


def verify_sync_root_generation_fence_upgrade_from_v30() -> None:
    conn = sqlite3.connect(":memory:")
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        for migration in MIGRATIONS:
            if migration.name == "0031_sync_root_generation_fence.sql":
                break
            apply_migration(conn, migration)
        library_uuid = bytes(range(32, 48))
        root_uuid = bytes(range(16))
        root_folder_uuid = bytes(range(16, 32))
        conn.execute(
            "INSERT INTO sync_root_descriptors(root_uuid,root_folder_uuid,library_root_uuid,requested_name,materialized_name,materialization_fingerprint,lifecycle,updated_at) VALUES (?,?,?,?,?,?, 'active',1)",
            (root_uuid, root_folder_uuid, library_uuid, "Legacy", "Legacy", bytes(32)),
        )
        conn.execute(
            "INSERT INTO roots(path,display_name,enabled,created_at,root_uuid) VALUES ('D:/Legacy','Legacy',1,1,?)",
            (root_uuid,),
        )
        root_id = conn.execute("SELECT id FROM roots").fetchone()[0]
        conn.execute(
            "INSERT INTO folders(root_id,parent_id,name,path_hash,folder_uuid) VALUES (?,NULL,'','legacy-root',?)",
            (root_id, root_folder_uuid),
        )
        conn.execute(
            "UPDATE roots SET root_folder_uuid=? WHERE id=?",
            (root_folder_uuid, root_id),
        )
        folder_id = conn.execute("SELECT id FROM folders").fetchone()[0]
        conn.execute(
            "INSERT INTO files(root_id,folder_id,name,ext,size,mtime,asset_uuid) VALUES (?,?,'legacy.jpg','jpg',3,1,randomblob(16))",
            (root_id, folder_id),
        )
        asset_uuid = conn.execute("SELECT asset_uuid FROM files").fetchone()[0]
        revision_uuid = bytes(range(16))
        intent_uuid = bytes(range(16, 32))
        conn.execute(
            "INSERT INTO asset_content_revisions(content_revision_uuid,asset_uuid,byte_size,local_mutation_generation,created_at) VALUES (?,?,3,1,1)",
            (revision_uuid, asset_uuid),
        )
        conn.execute(
            "INSERT INTO tasks(kind,priority,status,root_id,created_at,updated_at) VALUES ('root_scan',0,'pending',?,1,1)",
            (root_id,),
        )
        conn.execute(
            "INSERT INTO file_operations(operation,source_path,status,created_at,root_id) VALUES ('rename','D:/Legacy/legacy.jpg','pending',1,?)",
            (root_id,),
        )
        conn.execute(
            "INSERT INTO sync_publication_intents(intent_uuid,asset_uuid,content_revision_uuid,local_mutation_generation,source_path,state,created_at,updated_at) VALUES (?,?,?,1,'D:/Legacy/legacy.jpg','pending-hash',1,1)",
            (intent_uuid, asset_uuid, revision_uuid),
        )
        conn.execute(
            "INSERT INTO media_publication_jobs(intent_uuid,phase,created_at,updated_at) VALUES (?,'pending-hash',1,1)",
            (intent_uuid,),
        )
        conn.execute(
            "INSERT INTO media_materialization_jobs(content_revision_uuid,asset_uuid,destination_relpath,phase,expected_length,created_at,updated_at) VALUES (?,?,'legacy.jpg','pending',3,1,1)",
            (revision_uuid, asset_uuid),
        )
        apply_migration(
            conn,
            ROOT / "crates" / "core" / "migrations" / "0031_sync_root_generation_fence.sql",
        )
        for table in (
            "tasks",
            "file_operations",
            "sync_publication_intents",
            "media_publication_jobs",
            "media_materialization_jobs",
        ):
            columns = {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
            if not {"root_uuid", "local_binding_uuid", "binding_generation"} <= columns:
                fail(f"migration 31 did not add ownership triplet to {table}")
            if conn.execute(
                f"SELECT COUNT(*) FROM {table} WHERE root_uuid IS NOT NULL OR local_binding_uuid IS NOT NULL OR binding_generation IS NOT NULL"
            ).fetchone() != (0,):
                fail(f"migration 31 guessed ownership for existing {table} rows")
        if conn.execute("SELECT COUNT(*) FROM sync_root_local_bindings").fetchone() != (0,):
            fail("migration 31 fabricated a Catalog binding from schema-30 path/name state")
        expect_integrity_error(conn, "UPDATE tasks SET status='running'")
        expect_integrity_error(
            conn, "UPDATE file_operations SET journal_phase='executing'"
        )
        expect_integrity_error(
            conn, "UPDATE sync_publication_intents SET state='pending-manifest'"
        )
        expect_integrity_error(
            conn, "UPDATE media_publication_jobs SET owner_token='worker'"
        )
        expect_integrity_error(
            conn, "UPDATE media_materialization_jobs SET owner_token='worker'"
        )
    finally:
        conn.close()


def verify_materialization_destination_upgrade_from_v32() -> None:
    migration = ROOT / "crates/core/migrations/0033_media_materialization_destination.sql"
    with tempfile.TemporaryDirectory() as temporary:
        path = Path(temporary) / "catalog.sqlite"
        conn = sqlite3.connect(path)
        conn.execute("PRAGMA foreign_keys=ON")
        try:
            for prior in MIGRATIONS:
                if prior == migration:
                    break
                apply_migration(conn, prior)
            if conn.execute("SELECT MAX(version) FROM schema_migrations").fetchone() != (32,):
                fail("materialization upgrade fixture did not stop at Catalog schema 32")
            root_uuid, folder_uuid, library_uuid, binding_uuid = [bytes([n]) * 16 for n in range(1, 5)]
            conn.execute("INSERT INTO roots(path,display_name,enabled,created_at,root_uuid) VALUES ('D:/Legacy','Legacy',1,1,?)", (root_uuid,))
            root = conn.execute("SELECT id FROM roots").fetchone()[0]
            conn.execute("INSERT INTO folders(root_id,parent_id,name,path_hash,folder_uuid) VALUES (?,NULL,'','root',?)", (root, folder_uuid))
            folder = conn.execute("SELECT id FROM folders").fetchone()[0]
            for n, phase, owner, lease in [(10, "complete", None, None), (11, "downloading", "worker", 90)]:
                asset, revision = bytes([n]) * 16, bytes([n + 10]) * 16
                conn.execute("INSERT INTO files(root_id,folder_id,name,ext,size,mtime,asset_uuid) VALUES (?,?,?,'jpg',3,1,?)", (root, folder, f"photo{n}.jpg", asset))
                conn.execute("INSERT INTO asset_content_revisions(content_revision_uuid,asset_uuid,byte_size,local_mutation_generation,created_at) VALUES (?,?,3,1,1)", (revision, asset))
                conn.execute("INSERT INTO media_materialization_jobs(content_revision_uuid,asset_uuid,destination_relpath,phase,expected_length,downloaded_bytes,staging_relpath,priority,binding_epoch,transport_generation,owner_token,lease_expires_at,attempt_count,next_attempt_at,error_code,created_at,updated_at) VALUES (?,?,'photo.jpg',?,3,2,'staging/a',2,?,5,?,?,4,100,'retry',1,2)", (revision, asset, phase, bytes([5])*16, owner, lease))
            legacy_revision = bytes([20]) * 16
            expect_integrity_error(conn, "UPDATE media_materialization_jobs SET destination_relpath='a..b.jpg' WHERE content_revision_uuid=?", (legacy_revision,))
            conn.execute("INSERT INTO sync_root_descriptors(root_uuid,root_folder_uuid,library_root_uuid,requested_name,materialized_name,materialization_fingerprint,lifecycle,updated_at) VALUES (?,?,?,?,?,?,'active',1)", (root_uuid, folder_uuid, library_uuid, "Legacy", "Legacy", bytes(32)))
            conn.execute("UPDATE roots SET root_folder_uuid=? WHERE id=?", (folder_uuid, root))
            conn.execute("INSERT INTO sync_root_local_bindings(root_uuid,library_uuid,local_binding_uuid,binding_generation,state,root_id,operation_revision,updated_at) VALUES (?,?,?,1,'active',?,1,1)", (root_uuid, library_uuid, binding_uuid, root))
            conn.execute("UPDATE media_materialization_jobs SET root_uuid=?,local_binding_uuid=?,binding_generation=1 WHERE content_revision_uuid=?", (root_uuid, binding_uuid, bytes([21])*16))
            before = conn.execute("SELECT * FROM media_materialization_jobs ORDER BY content_revision_uuid").fetchall()
            columns = conn.execute("PRAGMA table_info(media_materialization_jobs)").fetchall()
            foreign_keys = conn.execute("PRAGMA foreign_key_list(media_materialization_jobs)").fetchall()
            objects = conn.execute("SELECT type,name,sql FROM sqlite_master WHERE tbl_name='media_materialization_jobs' AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY name").fetchall()
            if sum(row[0] == "index" for row in objects) != 3 or sum(row[0] == "trigger" for row in objects) != 6:
                fail("materialization upgrade fixture must include all three indexes and six fences")
            conn.commit()
            apply_migration(conn, migration)
            if conn.execute("SELECT * FROM media_materialization_jobs ORDER BY content_revision_uuid").fetchall() != before:
                fail("materialization upgrade changed durable jobs or guessed legacy ownership")
            if conn.execute("PRAGMA table_info(media_materialization_jobs)").fetchall() != columns:
                fail("materialization upgrade changed column metadata")
            if conn.execute("PRAGMA foreign_key_list(media_materialization_jobs)").fetchall() != foreign_keys:
                fail("materialization upgrade changed foreign keys")
            if conn.execute("SELECT type,name,sql FROM sqlite_master WHERE tbl_name='media_materialization_jobs' AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY name").fetchall() != objects:
                fail("materialization upgrade changed indexes or ownership triggers")
            for legal in ("a..b.jpg", "dir..x/a..b.jpg", "dir..x\\a..b.jpg", "dir..x/sub..y\\a..b.jpg", "a" * 1024):
                conn.execute("UPDATE media_materialization_jobs SET destination_relpath=? WHERE content_revision_uuid=?", (legal, legacy_revision))
                if conn.execute("SELECT destination_relpath FROM media_materialization_jobs WHERE content_revision_uuid=?", (legacy_revision,)).fetchone() != (legal,):
                    fail("materialization destination changed a legal stored path")
            invalid = ["", "a" * 1025, "..", "../a", "a/../b", "a/..", "a//../b", "a/..//b", "/a", "\\a", "C:/a", "c:a", "C:\\a", "\\\\server\\share", "\\\\?\\C:\\a", "\\\\.\\device"]
            for left in ("/", "\\"):
                for right in ("/", "\\"):
                    invalid.extend([".." + right + "a", "a" + left + "..", "a" + left + ".." + right + "b"])
            for unsafe in invalid:
                expect_integrity_error(conn, "UPDATE media_materialization_jobs SET destination_relpath=? WHERE content_revision_uuid=?", (unsafe, legacy_revision))
            expect_integrity_error(conn, "UPDATE media_materialization_jobs SET phase='complete' WHERE content_revision_uuid=?", (legacy_revision,))
            expect_integrity_error(conn, "UPDATE media_materialization_jobs SET local_binding_uuid=NULL WHERE content_revision_uuid=?", (bytes([21])*16,))
            expect_integrity_error(conn, "UPDATE media_materialization_jobs SET binding_generation=2 WHERE content_revision_uuid=?", (bytes([21])*16,))
            conn.execute("UPDATE sync_root_local_bindings SET binding_generation=2,operation_revision=2")
            expect_integrity_error(conn, "UPDATE media_materialization_jobs SET phase='complete' WHERE content_revision_uuid=?", (bytes([21])*16,))
            expect_integrity_error(conn, "DELETE FROM asset_content_revisions WHERE content_revision_uuid=?", (legacy_revision,))
            expect_integrity_error(conn, "UPDATE media_materialization_jobs SET staging_relpath='a..b'")
            if conn.execute("PRAGMA foreign_key_check").fetchall() or conn.execute("PRAGMA integrity_check").fetchone() != ("ok",):
                fail("materialization upgrade violated database integrity")
            conn.commit()
            stable = conn.execute("SELECT * FROM media_materialization_jobs ORDER BY content_revision_uuid").fetchall()
        finally:
            conn.close()
        conn = sqlite3.connect(path)
        try:
            conn.execute("PRAGMA foreign_keys=ON")
            apply_migration(conn, migration)
            if conn.execute("SELECT COUNT(*) FROM schema_migrations WHERE version=33").fetchone() != (1,):
                fail("materialization migration is not version-gated")
            if conn.execute("SELECT * FROM media_materialization_jobs ORDER BY content_revision_uuid").fetchall() != stable:
                fail("materialization reopen changed durable jobs")
            if conn.execute("PRAGMA foreign_key_check").fetchall() or conn.execute("PRAGMA integrity_check").fetchone() != ("ok",):
                fail("materialization reopen violated database integrity")
        finally:
            conn.close()


def verify_host_sync_root_binding_contract() -> None:
    conn = sqlite3.connect(":memory:")
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        for migration in HOST_MIGRATIONS:
            conn.executescript(migration.read_text(encoding="utf-8"))
        library_uuid = "00000000-0000-7000-8000-000000000001"
        library_root_uuid = "00000000-0000-7000-8000-000000000099"
        conn.execute(
            "INSERT INTO libraries(library_uuid,root_uuid,name,local_data_dir,managed_root,lifecycle_state,binding_state,availability,marker_version,marker_identity,created_at,updated_at) VALUES (?,?,'Library','local','D:/Legacy','ready','local-only','available',1,'marker',1,1)",
            (library_uuid, library_root_uuid),
        )
        expect_integrity_error(
            conn,
            "INSERT INTO library_local_settings(library_uuid,library_root_uuid,default_placement_base,canonical_placement_key,created_at,updated_at) VALUES (?,?,?,?,1,1)",
            (
                library_uuid,
                "00000000-0000-7000-8000-000000000098",
                "D:/Wrong",
                "d:/wrong",
            ),
        )
        conn.execute(
            "INSERT INTO library_local_settings(library_uuid,library_root_uuid,default_placement_base,canonical_placement_key,created_at,updated_at) VALUES (?,?,?,?,1,1)",
            (
                library_uuid,
                library_root_uuid,
                "D:/Library",
                "d:/library",
            ),
        )
        conn.execute(
            "INSERT INTO libraries(library_uuid,root_uuid,name,local_data_dir,managed_root,lifecycle_state,binding_state,availability,marker_version,marker_identity,created_at,updated_at) VALUES (?,?,'Library 2','local2','D:/Legacy2','ready','local-only','available',1,'marker2',1,1)",
            (
                "00000000-0000-7000-8000-000000000090",
                "00000000-0000-7000-8000-000000000091",
            ),
        )
        conn.execute(
            "INSERT INTO library_local_settings(library_uuid,library_root_uuid,default_placement_base,canonical_placement_key,created_at,updated_at) VALUES (?,?,?,?,1,1)",
            (
                "00000000-0000-7000-8000-000000000090",
                "00000000-0000-7000-8000-000000000091",
                "D:/Library",
                "d:/library",
            ),
        )
        conn.execute(
            "INSERT INTO remote_sync_roots(library_uuid,root_uuid,root_folder_uuid,requested_name,materialized_name,materialized_name_key,materialization_fingerprint,lifecycle,inventory_state,updated_at) VALUES (?,?,?,?,?,?,?,'active','placement-required',1)",
            (
                library_uuid,
                "00000000-0000-7000-8000-000000000002",
                "00000000-0000-7000-8000-000000000003",
                "Photos",
                "Photos",
                "photos",
                "a" * 64,
            ),
        )
        if conn.execute("SELECT COUNT(*) FROM local_root_bindings").fetchone()[0] != 0:
            fail("placement-required remote root created a placeholder binding")
        expect_integrity_error(
            conn,
            "UPDATE remote_sync_roots SET root_folder_uuid=? WHERE library_uuid=? AND root_uuid=?",
            (
                "00000000-0000-7000-8000-000000000004",
                library_uuid,
                "00000000-0000-7000-8000-000000000002",
            ),
        )
        expect_integrity_error(
            conn,
            "INSERT INTO remote_sync_roots(library_uuid,root_uuid,root_folder_uuid,requested_name,materialized_name,materialized_name_key,materialization_fingerprint,lifecycle,inventory_state,updated_at) VALUES (?,?,?,?,?,?,?,'active','unselected',1)",
            (
                library_uuid,
                "00000000-0000-7000-8000-000000000004",
                "00000000-0000-7000-8000-000000000005",
                "PHOTOS",
                "PHOTOS",
                "photos",
                "b" * 64,
            ),
        )
        conn.execute(
            "INSERT INTO remote_sync_roots(library_uuid,root_uuid,root_folder_uuid,requested_name,materialized_name,materialized_name_key,materialization_fingerprint,lifecycle,inventory_state,updated_at) VALUES (?,?,?,?,?,?,?,'tombstoned','tombstoned',1)",
            (
                library_uuid,
                "00000000-0000-7000-8000-000000000025",
                "00000000-0000-7000-8000-000000000026",
                "Photos",
                "Photos",
                "photos",
                "b" * 64,
            ),
        )
        expect_integrity_error(
            conn,
            "INSERT INTO remote_sync_roots(library_uuid,root_uuid,root_folder_uuid,requested_name,materialized_name,materialized_name_key,materialization_fingerprint,lifecycle,inventory_state,updated_at) VALUES (?,?,?,?,?,?,?,'active','unselected',1)",
            (
                library_uuid,
                "not-a-canonical-uuid-value-00000000",
                "00000000-0000-7000-8000-000000000006",
                "Other",
                "Other",
                "other",
                "c" * 64,
            ),
        )
        expect_integrity_error(
            conn,
            "INSERT INTO local_root_bindings(library_uuid,root_uuid,local_binding_uuid,local_path,canonical_path_key,placement_parent,placement_parent_key,state,desired_materialized_name,desired_materialized_name_key,desired_materialization_fingerprint,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                library_uuid,
                "00000000-0000-7000-8000-000000000002",
                "00000000-0000-7000-8000-000000000007",
                "D:/Library",
                "d:/library",
                "D:/",
                "d:/",
                "materializing",
                "Photos",
                "photos",
                "d" * 64,
                1,
                1,
            ),
        )
        conn.execute(
            "INSERT INTO local_root_bindings(library_uuid,root_uuid,local_binding_uuid,local_path,canonical_path_key,placement_parent,placement_parent_key,state,binding_generation,desired_materialized_name,desired_materialized_name_key,desired_materialization_fingerprint,applied_materialized_name,applied_materialized_name_key,applied_materialization_fingerprint,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'active',1,?,?,?,?,?,?,1,1)",
            (
                library_uuid,
                "00000000-0000-7000-8000-000000000002",
                "00000000-0000-7000-8000-000000000007",
                "D:/Library/Photos",
                "d:/library/photos",
                "D:/Library",
                "d:/library",
                "Photos",
                "photos",
                "d" * 64,
                "Photos",
                "photos",
                "d" * 64,
            ),
        )
        if conn.execute(
            "SELECT operation_revision FROM remote_sync_roots WHERE library_uuid=? AND root_uuid=?",
            (library_uuid, "00000000-0000-7000-8000-000000000002"),
        ).fetchone() != (0,):
            fail("remote sync root operation revision was not initialized")
        expect_integrity_error(
            conn,
            "INSERT INTO local_root_bindings(library_uuid,root_uuid,local_binding_uuid,local_path,canonical_path_key,placement_parent,placement_parent_key,state,desired_materialized_name,desired_materialized_name_key,desired_materialization_fingerprint,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                library_uuid,
                "00000000-0000-7000-8000-000000000002",
                "00000000-0000-7000-8000-000000000016",
                "D:/Elsewhere/Photos",
                "d:/elsewhere/photos",
                "D:/Elsewhere",
                "d:/elsewhere",
                "materializing",
                "Photos",
                "photos",
                "d" * 64,
                1,
                1,
            ),
        )
        conn.execute(
            "INSERT INTO remote_sync_roots(library_uuid,root_uuid,root_folder_uuid,requested_name,materialized_name,materialized_name_key,materialization_fingerprint,lifecycle,inventory_state,updated_at) VALUES (?,?,?,?,?,?,?,'active','placement-required',1)",
            (
                library_uuid,
                "00000000-0000-7000-8000-000000000016",
                "00000000-0000-7000-8000-000000000017",
                "Videos",
                "Videos",
                "videos",
                "4" * 64,
            ),
        )
        expect_integrity_error(
            conn,
            "INSERT INTO local_root_bindings(library_uuid,root_uuid,local_binding_uuid,local_path,canonical_path_key,placement_parent,placement_parent_key,state,desired_materialized_name,desired_materialized_name_key,desired_materialization_fingerprint,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                library_uuid,
                "00000000-0000-7000-8000-000000000016",
                "00000000-0000-7000-8000-000000000018",
                "D:/Library/Photos/Nested",
                "d:/library/photos/nested",
                "D:/Library/Photos",
                "d:/library/photos",
                "materializing",
                "Videos",
                "videos",
                "4" * 64,
                1,
                1,
            ),
        )
        stop_operation_uuid = "00000000-0000-7000-8000-000000000010"
        snapshot_uuid = "00000000-0000-7000-8000-000000000011"
        conn.execute(
            "INSERT INTO root_operations(operation_uuid,library_uuid,root_uuid,kind,state,phase,request_hash,request_json,expected_operation_revision,expected_binding_generation,operation_revision,cutover_committed,created_at,updated_at) VALUES (?,?,?,'stop-sync','completed','completed',?,'{}',0,1,1,1,1,1)",
            (
                stop_operation_uuid,
                library_uuid,
                "00000000-0000-7000-8000-000000000002",
                "e" * 64,
            ),
        )
        conn.execute(
            "INSERT INTO root_cutover_snapshots(snapshot_uuid,operation_uuid,library_uuid,root_uuid,binding_generation,event_frontier_json,catalog_snapshot_digest,provider_receipts_json,remote_visibility,created_at) VALUES (?,?,?,?,1,'{}',?,'[]','hidden',1)",
            (
                snapshot_uuid,
                stop_operation_uuid,
                library_uuid,
                "00000000-0000-7000-8000-000000000002",
                "f" * 64,
            ),
        )
        expect_integrity_error(
            conn,
            "UPDATE root_cutover_snapshots SET remote_visibility='visible' WHERE snapshot_uuid=?",
            (snapshot_uuid,),
        )
        expect_integrity_error(
            conn,
            "DELETE FROM root_cutover_snapshots WHERE snapshot_uuid=?",
            (snapshot_uuid,),
        )
        reenable_operation_uuid = "00000000-0000-7000-8000-000000000012"
        comparison_plan_uuid = "00000000-0000-7000-8000-000000000013"
        conn.execute(
            "INSERT INTO root_operations(operation_uuid,library_uuid,root_uuid,kind,state,phase,request_hash,request_json,expected_operation_revision,expected_binding_generation,operation_revision,plan_uuid,created_at,updated_at) VALUES (?,?,?,'re-enable','running','comparison-ready',?,'{}',1,1,1,?,2,2)",
            (
                reenable_operation_uuid,
                library_uuid,
                "00000000-0000-7000-8000-000000000002",
                "0" * 64,
                comparison_plan_uuid,
            ),
        )
        expect_integrity_error(
            conn,
            "UPDATE root_operations SET phase='fencing' WHERE operation_uuid=?",
            (reenable_operation_uuid,),
        )
        expect_integrity_error(
            conn,
            "UPDATE root_operations SET state='completed' WHERE operation_uuid=?",
            (reenable_operation_uuid,),
        )
        expect_integrity_error(
            conn,
            "UPDATE root_operations SET state='failed',phase='planned' WHERE operation_uuid=?",
            (reenable_operation_uuid,),
        )
        expect_integrity_error(
            conn,
            "UPDATE root_operations SET expected_binding_generation=2 WHERE operation_uuid=?",
            (reenable_operation_uuid,),
        )
        expect_integrity_error(
            conn,
            "INSERT INTO root_cutover_snapshots(snapshot_uuid,operation_uuid,library_uuid,root_uuid,binding_generation,event_frontier_json,catalog_snapshot_digest,provider_receipts_json,remote_visibility,created_at) VALUES (?,?,?,?,1,'{}',?,'[]','hidden',1)",
            (
                "00000000-0000-7000-8000-000000000019",
                reenable_operation_uuid,
                library_uuid,
                "00000000-0000-7000-8000-000000000002",
                "9" * 64,
            ),
        )
        conn.execute(
            "INSERT INTO root_comparison_plans(plan_uuid,operation_uuid,cutover_snapshot_uuid,library_uuid,root_uuid,base_digest,local_digest,remote_digest,base_frontier_json,local_frontier_json,remote_frontier_json,root_revision,account_generation,provider_generation,item_count,conflict_count,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,2,1,'ready',2,1,1)",
            (
                comparison_plan_uuid,
                reenable_operation_uuid,
                snapshot_uuid,
                library_uuid,
                "00000000-0000-7000-8000-000000000002",
                "1" * 64,
                "2" * 64,
                "3" * 64,
                "{}",
                "{}",
                "{}",
                3,
                4,
                5,
            ),
        )
        conn.executemany(
            "INSERT INTO root_comparison_items(plan_uuid,item_ordinal,entity_uuid,field_name,classification,suggested_action,redacted_detail_json) VALUES (?,?,?,?,?,?,?)",
            (
                (
                    comparison_plan_uuid,
                    0,
                    "00000000-0000-7000-8000-000000000014",
                    "name",
                    "same-change",
                    None,
                    "{}",
                ),
                (
                    comparison_plan_uuid,
                    1,
                    "00000000-0000-7000-8000-000000000015",
                    "parent",
                    "conflict",
                    "keep-local",
                    "{}",
                ),
            ),
        )
        comparison_page = conn.execute(
            "SELECT item_ordinal FROM root_comparison_items WHERE plan_uuid=? AND item_ordinal>? ORDER BY item_ordinal LIMIT 1",
            (comparison_plan_uuid, 0),
        ).fetchall()
        if comparison_page != [(1,)]:
            fail(f"comparison item cursor page was not stable: {comparison_page}")
        conn.execute(
            "INSERT INTO root_comparison_resolutions(plan_uuid,item_ordinal,resolution,resolved_at) VALUES (?,1,'keep-local',1)",
            (comparison_plan_uuid,),
        )
        expect_integrity_error(
            conn,
            "UPDATE root_comparison_items SET classification='unchanged' WHERE plan_uuid=? AND item_ordinal=1",
            (comparison_plan_uuid,),
        )
        expect_integrity_error(
            conn,
            "UPDATE root_comparison_plans SET base_digest=? WHERE plan_uuid=?",
            ("8" * 64, comparison_plan_uuid),
        )
        expect_integrity_error(
            conn,
            "INSERT INTO root_comparison_resolutions(plan_uuid,item_ordinal,resolution,resolved_at) VALUES (?,0,'discard-both',1)",
            (comparison_plan_uuid,),
        )
        conn.execute(
            "UPDATE root_comparison_plans SET status='expired',updated_at=2 WHERE status='ready' AND expires_at<=2"
        )
        if conn.execute(
            "SELECT status FROM root_comparison_plans WHERE plan_uuid=?",
            (comparison_plan_uuid,),
        ).fetchone() != ("expired",):
            fail("expired comparison plan did not transition through the indexed expiry query")
        conn.execute(
            "UPDATE root_operations SET state='completed',phase='completed' WHERE operation_uuid=?",
            (reenable_operation_uuid,),
        )
        relocation_operation_uuid = "00000000-0000-7000-8000-000000000027"
        conn.execute(
            "INSERT INTO root_operations(operation_uuid,library_uuid,root_uuid,kind,state,phase,request_hash,request_json,expected_operation_revision,expected_binding_generation,created_at,updated_at) VALUES (?,?,?,'relocate','running','planned',?,'{}',0,1,3,3)",
            (
                relocation_operation_uuid,
                library_uuid,
                "00000000-0000-7000-8000-000000000002",
                "7" * 64,
            ),
        )
        conn.execute(
            "INSERT INTO root_relocation_operations(operation_uuid,mode,desired_materialization_fingerprint,source_path,source_canonical_key,target_path,target_canonical_key,updated_at) VALUES (?,'explicit-move',?,'D:/Library/Photos','d:/library/photos','E:/Photos','e:/photos',3)",
            (relocation_operation_uuid, "6" * 64),
        )
        expect_integrity_error(
            conn,
            "UPDATE root_relocation_operations SET target_path='F:/Photos' WHERE operation_uuid=?",
            (relocation_operation_uuid,),
        )
        expect_integrity_error(
            conn,
            "DELETE FROM remote_sync_roots WHERE library_uuid=? AND root_uuid=?",
            (library_uuid, "00000000-0000-7000-8000-000000000002"),
        )
        host_tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        for table in ("host_plugin_records", "host_plugin_record_revisions", "host_plugin_mirror_state"):
            if table not in host_tables:
                fail(f"host migrations missing {table}")
        if conn.execute("SELECT schema_version FROM host_meta WHERE singleton=1").fetchone()[0] != 27:
            fail("managed-root orchestration migrations did not update schema_version")
        expected_host_tables = {
            "host_backup_config",
            "host_backup_records",
            "library_list_visibility",
            "library_open_journal",
            "library_local_settings",
            "remote_sync_roots",
            "local_root_bindings",
            "root_operations",
            "root_cutover_snapshots",
            "root_comparison_plans",
            "root_comparison_items",
            "root_comparison_resolutions",
            "root_relocation_operations",
            "root_path_preflights",
            "root_stop_plans",
            "root_visibility_reconciliations",
            "root_comparison_snapshots",
            "root_reconciliation_work",
            "root_publish_as_new",
        }
        actual = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        missing = expected_host_tables - actual
        if missing:
            fail(f"missing managed-root-v2 Host tables: {sorted(missing)}")
    finally:
        conn.close()


def verify_host_remote_root_inventory_upgrade_and_rollback() -> None:
    upgrade = sqlite3.connect(":memory:")
    upgrade.execute("PRAGMA foreign_keys = ON")
    try:
        for migration in HOST_MIGRATIONS[:15]:
            upgrade.executescript(migration.read_text(encoding="utf-8"))
        if upgrade.execute("SELECT schema_version FROM host_meta WHERE singleton=1").fetchone() != (15,):
            fail("remote-root inventory upgrade fixture did not stop at Host schema 15")
        upgrade.execute(
            "INSERT INTO plugin_installations(plugin_id,manifest_version,selected_version,enabled_intent,install_root,trust_policy_id,requested_permissions_json,granted_permissions_json,created_at,updated_at) VALUES ('provider',2,'1',1,'provider','test','[]','[]',1,1)"
        )
        upgrade.execute(
            "INSERT INTO plugin_accounts(account_uuid,plugin_id,display_name,auth_state,generation,created_at,updated_at) VALUES ('account','provider','Account','authenticated',1,1,1)"
        )
        upgrade.execute(
            "INSERT INTO provider_remote_libraries(account_uuid,library_uuid,descriptor_size,descriptor_sha256,account_generation,updated_at) VALUES ('account','00000000-0000-7000-8000-000000000001',1,zeroblob(32),1,1)"
        )
        upgrade.commit()
        upgrade.executescript(HOST_MIGRATIONS[15].read_text(encoding="utf-8"))
        if upgrade.execute("SELECT schema_version FROM host_meta WHERE singleton=1").fetchone() != (16,):
            fail("remote-root inventory migration did not upgrade Host schema 15 to 16")
        upgrade.execute(
            "INSERT INTO provider_remote_sync_roots(account_uuid,library_uuid,root_uuid,root_folder_uuid,requested_name,materialized_name,materialization_fingerprint,logical_revision,logical_bytes,updated_at) VALUES ('account','00000000-0000-7000-8000-000000000001','00000000-0000-7000-8000-000000000002','00000000-0000-7000-8000-000000000003','Photos','Photos',?,7,41,1)",
            ("a" * 64,),
        )
        upgrade.execute(
            "DELETE FROM provider_remote_libraries WHERE account_uuid='account' AND library_uuid='00000000-0000-7000-8000-000000000001'"
        )
        if upgrade.execute("SELECT COUNT(*) FROM provider_remote_sync_roots").fetchone() != (0,):
            fail("remote-root inventory rows did not cascade with their cached Library")
    finally:
        upgrade.close()

    rollback = sqlite3.connect(":memory:")
    try:
        for migration in HOST_MIGRATIONS[:15]:
            rollback.executescript(migration.read_text(encoding="utf-8"))
        rollback.execute("CREATE TABLE provider_remote_sync_roots(sentinel TEXT NOT NULL)")
        rollback.commit()
        try:
            rollback.executescript(HOST_MIGRATIONS[15].read_text(encoding="utf-8"))
        except sqlite3.OperationalError:
            rollback.rollback()
        else:
            fail("remote-root inventory migration unexpectedly succeeded over a conflicting table")
        if rollback.execute("SELECT schema_version FROM host_meta WHERE singleton=1").fetchone() != (15,):
            fail("failed remote-root inventory migration advanced the Host schema version")
        columns = [row[1] for row in rollback.execute("PRAGMA table_info(provider_remote_sync_roots)")]
        if columns != ["sentinel"]:
            fail("failed remote-root inventory migration left partial schema changes")
    finally:
        rollback.close()


def verify_host_restore_action_contract_upgrade_and_rollback() -> None:
    upgrade = sqlite3.connect(":memory:")
    upgrade.execute("PRAGMA foreign_keys = ON")
    try:
        for migration in HOST_MIGRATIONS[:16]:
            upgrade.executescript(migration.read_text(encoding="utf-8"))
        if upgrade.execute("SELECT schema_version FROM host_meta WHERE singleton=1").fetchone() != (16,):
            fail("restore-action upgrade fixture did not stop at Host schema 16")
        upgrade.executescript(HOST_MIGRATIONS[16].read_text(encoding="utf-8"))
        if upgrade.execute("SELECT schema_version FROM host_meta WHERE singleton=1").fetchone() != (17,):
            fail("restore-action migration did not upgrade Host schema 16 to 17")
        tables = {row[0] for row in upgrade.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "sync_restore_root_plans" not in tables:
            fail("restore-action migration did not create sync_restore_root_plans")
        preflight_columns = {
            row[1] for row in upgrade.execute("PRAGMA table_info(sync_restore_preflights)")
        }
        if not {"request_hash", "result_json", "state", "operation_uuid"}.issubset(preflight_columns):
            fail("restore-action migration is missing durable preflight columns")
        plan_columns = {
            row[1] for row in upgrade.execute("PRAGMA table_info(sync_restore_plans)")
        }
        if not {"restore_mode", "inventory_fence", "request_hash"}.issubset(plan_columns):
            fail("restore-action migration is missing restore plan columns")
    finally:
        upgrade.close()

    rollback = sqlite3.connect(":memory:")
    try:
        for migration in HOST_MIGRATIONS[:16]:
            rollback.executescript(migration.read_text(encoding="utf-8"))
        rollback.execute("CREATE TABLE sync_restore_root_plans(sentinel TEXT NOT NULL)")
        rollback.commit()
        try:
            rollback.executescript(HOST_MIGRATIONS[16].read_text(encoding="utf-8"))
        except sqlite3.OperationalError:
            rollback.rollback()
        else:
            fail("restore-action migration unexpectedly succeeded over a conflicting table")
        if rollback.execute("SELECT schema_version FROM host_meta WHERE singleton=1").fetchone() != (16,):
            fail("failed restore-action migration advanced the Host schema version")
        preflight_columns = [
            row[1] for row in rollback.execute("PRAGMA table_info(sync_restore_preflights)")
        ]
        if any(column in preflight_columns for column in ("request_hash", "result_json", "state", "operation_uuid")):
            fail("failed restore-action migration left partial preflight columns")
    finally:
        rollback.close()


def verify_host_plugin_upgrade_from_populated_v2() -> None:
    conn = sqlite3.connect(":memory:")
    try:
        conn.execute("PRAGMA foreign_keys = ON")
        for migration in HOST_MIGRATIONS[:2]:
            conn.executescript(migration.read_text(encoding="utf-8"))
        conn.execute(
            "INSERT INTO libraries(library_uuid,root_uuid,name,local_data_dir,managed_root,lifecycle_state,binding_state,availability,marker_version,marker_identity,created_at,updated_at) VALUES ('library','root','Library','local','managed','ready','local-only','available',1,'marker',1,1)"
        )
        conn.execute(
            "INSERT INTO library_sync_bindings(library_uuid,provider_id,account_identity,binding_epoch,actor_epoch,state,created_at,updated_at) VALUES ('library','legacy','account',randomblob(16),randomblob(16),'active',1,1)"
        )
        conn.executescript(HOST_MIGRATIONS[2].read_text(encoding="utf-8"))
        if conn.execute("SELECT COUNT(*) FROM libraries").fetchone()[0] != 1:
            fail("Host 0003 removed a Library registration")
        if conn.execute("SELECT COUNT(*) FROM library_sync_bindings").fetchone()[0] != 0:
            fail("Host 0003 retained a development-only legacy binding")
        if conn.execute("SELECT schema_version FROM host_meta").fetchone()[0] != 3:
            fail("Host 0003 did not advance schema version")
        # HostRegistry gates numbered migrations by host_meta. Reopening at v3
        # must not execute the destructive transition a second time.
        if conn.execute("SELECT schema_version FROM host_meta").fetchone()[0] < 3:
            conn.executescript(HOST_MIGRATIONS[2].read_text(encoding="utf-8"))
        if conn.execute("SELECT COUNT(*) FROM libraries").fetchone()[0] != 1:
            fail("Host 0003 reopen gate was not idempotent")
        conn.executescript(HOST_MIGRATIONS[3].read_text(encoding="utf-8"))
        if conn.execute("SELECT schema_version FROM host_meta").fetchone()[0] != 4:
            fail("Host 0004 did not advance schema version")
        if not table_has_column(conn, "provider_account_root_cursors", "page_token"):
            fail("Host 0004 did not add root page_token")
        if conn.execute("SELECT COUNT(*) FROM libraries").fetchone()[0] != 1:
            fail("Host 0004 removed a Library registration")
    finally:
        conn.close()


def assert_query_plan_uses(conn: sqlite3.Connection, sql: str, params, expected: str) -> None:
    detail = " | ".join(
        str(row[3]) for row in conn.execute(f"EXPLAIN QUERY PLAN {sql}", params)
    )
    if expected not in detail:
        fail(f"query plan did not use {expected}: {detail}")


def verify_file_sort_indexes(conn: sqlite3.Connection, indexes: set[str]) -> None:
    if not conn.execute("SELECT 1 FROM schema_migrations WHERE version=47").fetchone():
        fail("file index consolidation migration was not recorded")
    redundant = {
        "idx_sync_file_last_path",
        "idx_files_folder_mtime_id",
        "idx_files_root_mtime_id",
        "idx_files_root_name_id",
        "idx_files_folder_name",
        "idx_files_folder_name_id_desc",
        "idx_files_folder_mtime_id_asc",
        "idx_files_root_name_id_desc",
        "idx_files_root_mtime_id_asc",
        "idx_files_global_name_id_desc",
        "idx_files_global_mtime_id_asc",
        "idx_files_root_status_name_id_desc",
        "idx_files_root_status_mtime_id_asc",
        "idx_files_folder_status_name_id_desc",
        "idx_files_folder_status_mtime_id_asc",
        "idx_files_global_name_id",
        "idx_files_root_status_name_id",
        "idx_files_folder_status_name_id",
        "idx_files_browse_root_name",
        "idx_files_browse_folder_name",
        "idx_files_browse_name",
        "idx_files_ext",
        "idx_folders_parent_status_name_id",
    }
    if indexes & redundant:
        fail(f"redundant file indexes: {sorted(indexes & redundant)}")
    path_plan = " | ".join(row[3] for row in conn.execute("""
        EXPLAIN QUERY PLAN SELECT 1 FROM sync_local_file_identities i
        CROSS JOIN files f ON f.asset_uuid=i.asset_uuid
        WHERE length(CAST(i.last_path AS BLOB)) = length(CAST(?2 AS BLOB))
          AND substr(CAST(i.last_path AS BLOB), -32) = substr(CAST(?2 AS BLOB), -32)
          AND i.last_path=?2 AND f.root_id=?1
    """, (1, "folder/file.png")))
    if ("idx_sync_file_path_candidates" not in path_plan or "ux_files_asset_uuid" not in path_plan
            or "SCAN " in path_plan):
        fail(f"path identity lookup lost indexed candidate access: {path_plan}")
    folder_names = next((row[1] for row in conn.execute("PRAGMA index_list(files)")
                         if row[2] and index_key_columns(conn, row[1]) == [("folder_id", False), ("name", False)]), None)
    if not folder_names:
        fail("missing unique folder/name lookup")
    orders = [(folder_names, "WHERE folder_id=1", "name")]
    for suffix, key, global_where in (
        ("natural_name", "name_sort_key", "WHERE status='active'"),
        ("mtime", "mtime", ""),
    ):
        orders.append((f"idx_files_global_{suffix}_id", global_where, key))
        for scope in ("folder", "root"):
            for status in ("active", "missing"):
                where = f"WHERE {scope}_id=1 AND status='{status}'"
                orders.append((f"idx_files_{scope}_status_{suffix}_id", where, key))
    for index, where, key in orders:
        for direction in ("ASC", "DESC"):
            sql = (f"SELECT id FROM files INDEXED BY {index} {where} "
                   f"ORDER BY {key} {direction}, id {direction} LIMIT 96")
            plan = " | ".join(row[3] for row in conn.execute("EXPLAIN QUERY PLAN " + sql))
            if f"COVERING INDEX {index}" not in plan or "TEMP B-TREE" in plan:
                fail(f"file browsing lost ordered {direction} index access: {plan}")

    if not conn.execute("SELECT 1 FROM schema_migrations WHERE version=48").fetchone():
        fail("file kind browsing migration was not recorded")
    for scope in ("root", "folder", ""):
        prefix = f"{scope}_" if scope else ""
        where = f"{scope}_id = 1 AND " if scope else ""
        for suffix, key in (("natural_name", "name_sort_key"), ("mtime", "mtime")):
            index = f"idx_files_browse_{prefix}{suffix}"
            for direction in ("ASC", "DESC"):
                sql = (f"SELECT id FROM files INDEXED BY {index} WHERE {where}status='active' AND browse_kind=? "
                       f"ORDER BY {key} {direction}, id {direction} LIMIT 96")
                plan = " | ".join(row[3] for row in conn.execute("EXPLAIN QUERY PLAN " + sql, (2,)))
                if f"COVERING INDEX {index}" not in plan or "browse_kind=?" not in plan or "TEMP B-TREE" in plan:
                    fail(f"file kind page lost ordered index lookup: {plan}")


def verify_thumbnail_worker_queues(conn: sqlite3.Connection) -> None:
    if not conn.execute("SELECT 1 FROM schema_migrations WHERE version=45").fetchone():
        fail("thumbnail worker queue migration was not recorded")
    source = (ROOT / "crates" / "core" / "src" / "db" / "mod.rs").read_text(encoding="utf-8")
    for tier in ("foreground", "background"):
        name = f"idx_tasks_pending_thumb_{tier}"
        method = source.split(f"fn list_pending_{tier}_thumbnail_task_ids(", 1)[1]
        sql = method.split('r#"', 1)[1].split('"#', 1)[0]
        plan = " | ".join(row[3] for row in conn.execute("EXPLAIN QUERY PLAN " + sql, (10,)))
        if name not in plan or "TEMP B-TREE" in plan or "LIMIT" not in sql:
            fail(f"expected bounded ordered thumbnail queue lookup on {name}: {plan}")


def verify_populated_catalog_v50_upgrade() -> None:
    with tempfile.TemporaryDirectory(prefix="mangoo-catalog-upgrade-") as directory:
        path = Path(directory) / "catalog.sqlite"
        conn = sqlite3.connect(path)
        tables = ("roots", "folders", "files", "media", "user_metadata", "tags", "file_tags",
                  "thumbs", "thumb_blobs", "folder_file_counts")

        def snapshot():
            return {table: conn.execute(f"SELECT * FROM {table}").fetchall() for table in tables}

        try:
            for migration in MIGRATIONS:
                if migration.name.startswith("0051_"):
                    break
                apply_migration(conn, migration)
            if conn.execute("SELECT MAX(version) FROM schema_migrations").fetchone() != (50,):
                fail("populated catalog fixture must begin at schema 50")
            conn.executescript("""
                PRAGMA foreign_keys = ON;
                INSERT INTO roots(id,path,display_name,created_at) VALUES (1,'D:/fixture','Sample',1);
                INSERT INTO folders(id,root_id,name,path_hash) VALUES (1,1,'','root');
                INSERT INTO files(id,root_id,folder_id,name,ext,size,mtime,asset_uuid)
                    VALUES (1,1,1,'cover.gif','.gif',128,9,randomblob(16));
                INSERT INTO media(file_id,kind) VALUES (1,'image');
                INSERT INTO user_metadata(file_id,rating,favorite,note,updated_at) VALUES (1,4,1,'样本',10);
                INSERT INTO tags(id,name,color) VALUES (1,'reference','#abc');
                INSERT INTO file_tags(file_id,tag_id) VALUES (1,1);
                INSERT INTO thumbs(file_id,profile,updated_at) VALUES (1,'grid_320',10);
                INSERT INTO thumb_blobs(file_id,data,width,height,byte_size,created_at,updated_at)
                    VALUES (1,x'1234',320,240,2,10,10);
            """)
            before = snapshot()
            conn.executescript("""
                INSERT INTO media_manifests(manifest_hash,content_hash,byte_length,manifest_pack_hash,pack_offset,record_length,state,created_at,updated_at)
                    VALUES (randomblob(32),zeroblob(32),7,randomblob(32),2,4,'remote',1,1),
                           (randomblob(32),randomblob(32),8,randomblob(32),2,4,'durable',1,1),
                           (randomblob(32),zeroblob(32),9,zeroblob(32),2,4,'remote',1,1);
                INSERT INTO media_packs(pack_hash,object_key,byte_length,state,created_at,updated_at)
                    VALUES (zeroblob(32),'manifest-pack',128,'remote',1,1);
            """)
            for migration in MIGRATIONS:
                if migration.name.startswith(("0051_", "0052_", "0053_", "0054_")):
                    apply_migration(conn, migration)
            pending = "SELECT byte_length FROM media_manifests WHERE remote_index_pending=1 ORDER BY updated_at, manifest_hash LIMIT 1"
            if conn.execute(pending).fetchall() != [(7,)]:
                fail("only missing remote manifest dependencies require index recovery")
            assert_query_plan_uses(conn, pending, (), "idx_media_remote_index_pending")
            if snapshot() != before or conn.execute("SELECT 1 FROM custom_thumbnails").fetchone():
                fail("format and cover migrations changed an existing catalog row")
            conn.execute("""INSERT INTO custom_thumbnails(file_id,version,width,height,byte_size,updated_at,data)
                VALUES (1,?,16,16,3,11,x'010203')""", ("a" * 64,))
            conn.commit()
            conn.close()
            conn = sqlite3.connect(path)
            conn.execute("PRAGMA foreign_keys = ON")
            if snapshot() != before or conn.execute("SELECT data FROM custom_thumbnails").fetchone() != (bytes([1, 2, 3]),):
                fail("reopening the upgraded catalog lost metadata or covers")
            conn.execute("DELETE FROM thumb_blobs")
            if conn.execute("SELECT COUNT(*) FROM custom_thumbnails").fetchone() != (1,):
                fail("clearing generated thumbnails removed an authored cover")
            conn.execute("DELETE FROM files WHERE id=1")
            if conn.execute("SELECT 1 FROM custom_thumbnails").fetchone():
                fail("permanent file removal left a cover behind")
            if conn.execute("PRAGMA foreign_key_check").fetchall() or conn.execute("PRAGMA integrity_check").fetchone() != ("ok",):
                fail("upgraded catalog failed integrity checks")
        finally:
            conn.close()


def verify_file_size_order(conn: sqlite3.Connection) -> None:
    if not conn.execute("SELECT 1 FROM schema_migrations WHERE version=54").fetchone():
        fail("file size ordering migration was not recorded")
    for scope, condition, args in [("global", "", ()), ("root", "AND root_id=?", (1,)),
                                   ("folder", "AND folder_id=?", (1,))]:
        for order in ("ASC", "DESC"):
            sql = f"""SELECT id FROM files WHERE status='active' {condition}
                AND size >= 128 ORDER BY size {order}, id {order} LIMIT 100"""
            assert_query_plan_uses(conn, sql, args, f"idx_files_{scope}_size")
            if any("TEMP B-TREE" in row[3] for row in conn.execute("EXPLAIN QUERY PLAN " + sql, args)):
                fail(f"file size order sorted {scope} rows in memory")


def verify_format_filter_index(conn: sqlite3.Connection) -> None:
    if not conn.execute("SELECT 1 FROM schema_migrations WHERE version=51").fetchone():
        fail("format filter migration was not recorded")
    assert_query_plan_uses(conn, """SELECT id FROM files WHERE status='active' AND root_id=?
        AND lower(ltrim(ext, '.')) IN (?) ORDER BY mtime DESC, id DESC LIMIT 100""",
        (1, "mp4"), "idx_files_root_extension_mtime")


def verify_thumbnail_metadata_index(conn: sqlite3.Connection) -> None:
    if not conn.execute("SELECT 1 FROM schema_migrations WHERE version=52").fetchone():
        fail("custom thumbnail migration was not recorded")
    fields = [row[1] for row in conn.execute("PRAGMA table_info(custom_thumbnails)")]
    if fields != ["file_id", "version", "width", "height", "byte_size", "updated_at", "data"]:
        fail(f"custom thumbnail metadata must precede its blob: {fields}")
    foreign_keys = conn.execute("PRAGMA foreign_key_list(custom_thumbnails)").fetchall()
    if not any(row[2:5] == ("files", "file_id", "id") and row[6] == "CASCADE" for row in foreign_keys):
        fail("custom covers must follow permanent file removal")
    if not conn.execute("SELECT 1 FROM schema_migrations WHERE version=50").fetchone():
        fail("small original image index migration was not recorded")
    small = ("SELECT file_id FROM media INDEXED BY idx_media_grid_small "
             "WHERE metadata_status='ready' AND kind='image' AND width<320 AND height<320 ORDER BY file_id")
    assert_query_plan_uses(conn, small, (), "idx_media_grid_small")
    if not conn.execute("SELECT 1 FROM schema_migrations WHERE version=46").fetchone():
        fail("thumbnail metadata migration was not recorded")
    source = (ROOT / "crates" / "core" / "src" / "db" / "mod.rs").read_text(encoding="utf-8")
    method = source.split("fn get_thumbnail_snapshots(", 1)[1]
    sql = method.split('r#"', 1)[1].split('"#', 1)[0]
    plan = " | ".join(row[3] for row in conn.execute("EXPLAIN QUERY PLAN " + sql, ("[1,2]", "grid_320")))
    if "COVERING INDEX idx_thumb_blobs_metadata" not in plan or "b.data" in sql:
        fail(f"thumbnail state reads must use the covering metadata index: {plan}")
    if "COVERING INDEX idx_custom_thumbnails_metadata" not in plan or "cover.data" in sql:
        fail(f"custom cover state must use only its covering metadata index: {plan}")


def verify_sync_query_plans(conn: sqlite3.Connection) -> None:
    # These plans are independent of row count; validating the covering access
    # paths here is the same planner contract exercised by million-row fixtures
    # without making the fast schema gate allocate a million records.
    assert_query_plan_uses(
        conn,
        "SELECT event_uuid FROM sync_outbox WHERE state='pending' AND (next_attempt_at IS NULL OR next_attempt_at<=?) ORDER BY next_attempt_at,created_at,event_uuid LIMIT 100",
        (1,),
        "idx_sync_outbox_pending",
    )
    assert_query_plan_uses(
        conn,
        "SELECT segment_uuid FROM sync_inbox_segments WHERE state='ready' ORDER BY received_at,segment_uuid LIMIT 1",
        (),
        "idx_sync_inbox_ready",
    )
    assert_query_plan_uses(
        conn,
        "SELECT entity_uuid FROM sync_bulk_items WHERE bulk_operation_uuid=? AND state='pending' AND entity_uuid>? ORDER BY entity_uuid LIMIT 100",
        (b"0" * 16, b""),
        "idx_sync_bulk_items_pending",
    )
    assert_query_plan_uses(
        conn,
        "SELECT covered_through_seq FROM sync_checkpoint_watermarks WHERE stream_uuid=? AND device_uuid=? AND actor_epoch=?",
        (b"0" * 16, b"1" * 16, b"2" * 16),
        "idx_sync_checkpoint_watermark_actor",
    )
    assert_query_plan_uses(
        conn,
        "SELECT intent_uuid FROM media_publication_jobs WHERE phase NOT IN ('canonicalized','event-published','cancelled','archived') AND COALESCE(next_attempt_at,0)<=? ORDER BY priority DESC,next_attempt_at,updated_at,intent_uuid LIMIT 1",
        (1,),
        "idx_media_publication_work",
    )
    assert_query_plan_uses(
        conn,
        "SELECT chunk_hash FROM media_chunks WHERE pack_hash=? ORDER BY pack_offset",
        (b"0" * 32,),
        "idx_media_chunks_pack",
    )
    assert_query_plan_uses(
        conn,
        "SELECT content_revision_uuid FROM media_materialization_jobs WHERE phase NOT IN ('complete','cancelled') AND COALESCE(next_attempt_at,0)<=? ORDER BY priority DESC,next_attempt_at,updated_at,content_revision_uuid LIMIT 1",
        (1,),
        "idx_media_materialization_work",
    )


def verify_all_file_collection_upgrade() -> None:
    with tempfile.TemporaryDirectory() as temporary:
        path = Path(temporary) / "all-files.sqlite"
        conn = sqlite3.connect(path)
        for migration in MIGRATIONS[:32]:
            apply_migration(conn, migration)
        conn.execute("INSERT INTO roots(path,display_name,created_at) VALUES ('D:/fixture','Fixture',1)")
        root_id = conn.execute("SELECT id FROM roots").fetchone()[0]
        conn.execute("INSERT INTO folders(root_id,name,path_hash) VALUES (?,'','root')", (root_id,))
        folder_id = conn.execute("SELECT id FROM folders").fetchone()[0]
        conn.execute("INSERT INTO files(root_id,folder_id,name,ext,size,mtime) VALUES (?,?,'a..b.jpg','jpg',3,7)", (root_id,folder_id))
        file_id, asset = conn.execute("SELECT id,asset_uuid FROM files").fetchone()
        conn.execute("INSERT INTO media(file_id,kind,width,metadata_status) VALUES (?,'image',42,'ready')", (file_id,))
        conn.execute("INSERT INTO sync_local_file_identities(volume_identity,file_identity,asset_uuid,last_path,content_fingerprint,last_seen_at) VALUES (?,?,?,?,?,?)", (b'volume',b'inode',asset,'D:/fixture/a..b.jpg',bytes(32),8))
        before_file = conn.execute("SELECT * FROM files").fetchone()
        before_identity = conn.execute("SELECT * FROM sync_local_file_identities").fetchone()
        before_media = conn.execute("SELECT * FROM media").fetchone()
        conn.commit()
        apply_migration(conn,MIGRATIONS[32])
        if conn.execute("SELECT * FROM files").fetchone() != before_file + (1,):
            fail("all-file upgrade rewrote existing file identity or observation")
        if conn.execute("SELECT volume_identity,file_identity,asset_uuid,last_path,content_fingerprint,last_seen_at FROM sync_local_file_identities").fetchone() != before_identity or conn.execute("SELECT * FROM media").fetchone() != before_media:
            fail("all-file upgrade changed existing fingerprint/media metadata")
        conn.execute("INSERT INTO sync_local_file_identities(volume_identity,file_identity,asset_uuid,last_path,content_fingerprint,last_seen_at) VALUES (?,?,?,?,?,?)", (b'volume',b'inode',bytes([1])*16,'D:/fixture/hardlink',bytes(32),9))
        conn.execute("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<10000) INSERT INTO files(root_id,folder_id,name,ext,size,mtime) SELECT ?,?,'generic-'||x,'bin',0,1 FROM n", (root_id,folder_id))
        plan = ' '.join(row[3] for row in conn.execute("EXPLAIN QUERY PLAN SELECT id FROM files INDEXED BY idx_files_browse_root_name WHERE root_id=? AND status='active' AND browse_visible=1 ORDER BY name,id LIMIT 100", (root_id,)))
        if 'idx_files_browse_root_name' not in plan or 'TEMP B-TREE' in plan:
            fail("sparse-media page lost its selective ordered index")
        count = conn.execute("SELECT COUNT(*) FROM files WHERE root_id=? AND status='active' AND browse_visible=1", (root_id,)).fetchone()[0]
        if count != 1:
            fail("generic entries leaked into sparse-media count")
        conn.commit()
        conn.close()
        conn=sqlite3.connect(path)
        apply_migration(conn,MIGRATIONS[32])
        if conn.execute("PRAGMA integrity_check").fetchone() != ('ok',) or conn.execute("PRAGMA foreign_key_check").fetchall():
            fail("all-file migration failed reopened integrity checks")
        if conn.execute("SELECT COUNT(*) FROM sync_local_file_identities").fetchone() != (2,):
            fail("reopen lost hardlink directory-entry identities")
        conn.close()


def verify_folder_file_counts() -> None:
    conn = sqlite3.connect(":memory:")
    try:
        for migration in MIGRATIONS:
            if migration.name == "0044_folder_file_counts.sql":
                break
            apply_migration(conn, migration)
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("INSERT INTO roots(id,path,display_name,created_at) VALUES (1,'D:/counts','Counts',1)")
        conn.execute("INSERT INTO folders(id,root_id,name,path_hash) VALUES (1,1,'','root')")
        conn.execute("INSERT INTO folders(id,root_id,parent_id,name,path_hash) VALUES (2,1,1,'sub','sub')")
        conn.execute("""INSERT INTO files(id,root_id,folder_id,name,ext,size,mtime,status)
            VALUES (1,1,1,'photo.jpg','jpg',3,1,'active'),(2,1,1,'text.txt','txt',4,2,'active'),
                   (3,1,2,'missing.png','png',2,3,'missing')""")
        conn.execute("INSERT INTO media(file_id,kind) VALUES (1,'image'),(3,'image')")
        conn.commit()
        apply_migration(conn, migration)
        if not conn.execute("SELECT 1 FROM schema_migrations WHERE version=44").fetchone():
            fail("migration version 44 was not recorded")

        def check_counts() -> None:
            actual = conn.execute("""SELECT root_id,folder_id,file_count,media_count FROM folder_file_counts
                WHERE file_count>0 ORDER BY root_id,folder_id""").fetchall()
            expected = conn.execute("""SELECT root_id,folder_id,COUNT(*),SUM(browse_visible)
                FROM files WHERE status='active' GROUP BY root_id,folder_id ORDER BY root_id,folder_id""").fetchall()
            if expected != actual:
                fail(f"folder counts differ from active files {expected} vs {actual}")

        check_counts()
        for sql in [
            "UPDATE files SET folder_id=2 WHERE id=1",
            "UPDATE files SET status='active' WHERE id=3",
            "UPDATE files SET status='missing' WHERE id=2",
            "INSERT INTO files(root_id,folder_id,name,ext,size,mtime) VALUES (1,1,'x.png','png',8,9)",
            "INSERT INTO media(file_id,kind) VALUES(4,'image')",
            "DELETE FROM media WHERE file_id=1",
            "DELETE FROM files WHERE id=3",
            "DELETE FROM folders WHERE id=2",
        ]:
            conn.execute(sql)
            check_counts()
        conn.rollback()
        check_counts()
        if conn.execute("PRAGMA foreign_key_check").fetchall():
            fail("folder counts contain broken references")

        for step in MIGRATIONS[MIGRATIONS.index(migration) + 1:]:
            if step.name == "0048_file_kind_browsing.sql":
                conn.execute("INSERT INTO files(root_id,folder_id,name,ext,size,mtime) VALUES (1,1,'clip.mp4','mp4',8,9)")
                conn.execute("INSERT INTO media(file_id,kind) VALUES(2,'video'),(4,'video')")
                conn.executemany("""INSERT INTO thumbs(file_id,profile,state,error,updated_at)
                    VALUES(?,'grid_320','failed',?,1)""", [
                    (1, 'thumbnail decode failed: image_crate dimensions: invalid signature'),
                    (2, 'thumbnail decode failed: ffmpeg exit -12 stderr: WebPAnimEncoderAssemble() failed'),
                    (4, 'thumbnail decode failed: ffmpeg exit -5 stderr: Could not open file : mangoo-video-thumbnail-test/aa/bb/temp.webp'),
                    (3, 'thumbnail decode failed: invalid pixels'),
                ])
                conn.commit()
            apply_migration(conn, step)
            if step.name == "0048_file_kind_browsing.sql":
                if conn.execute("SELECT file_id,profile FROM thumbs").fetchall() != [(3, "grid_320")]:
                    fail("unexpected thumbnails selected for decoder retry")
                conn.execute("DELETE FROM media WHERE file_id=2")
                conn.execute("DELETE FROM files WHERE id=4")
                conn.commit()
            if step.name == "0049_folder_kind_counts.sql":
                break

        def check_kinds() -> None:
            counts = conn.execute("""SELECT root_id,folder_id,image_count,video_count FROM folder_file_counts
                WHERE file_count>0 ORDER BY root_id,folder_id""").fetchall()
            reference = conn.execute("""SELECT root_id,folder_id,SUM(browse_kind=1),SUM(browse_kind=2)
                FROM files WHERE status='active' GROUP BY root_id,folder_id ORDER BY root_id,folder_id""").fetchall()
            if counts != reference:
                fail(f"folder image/video totals diverged: {counts} vs {reference}")
            bad = conn.execute("""SELECT files.id FROM files LEFT JOIN media ON files.id=media.file_id
                WHERE files.browse_visible <> (media.file_id IS NOT NULL) OR
                    files.browse_kind <> CASE media.kind WHEN 'image' THEN 1 WHEN 'video' THEN 2 ELSE 0 END
                LIMIT 1""").fetchone()
            if bad:
                fail(f"browse kind or visibility for file {bad} diverged from media")
            check_counts()

        check_kinds()
        for sql in [
            "UPDATE files SET folder_id=2 WHERE id=1",
            "UPDATE media SET kind='video' WHERE file_id=1",
            "UPDATE media SET file_id=2 WHERE file_id=1",
            "INSERT INTO media(file_id,kind) VALUES(1,'audio')",
            "INSERT INTO media(file_id,kind) VALUES(1,'image') ON CONFLICT(file_id) DO UPDATE SET kind=excluded.kind",
            "DELETE FROM media WHERE file_id=2",
            "UPDATE files SET status='active' WHERE id=3",
            "DELETE FROM files WHERE id=1",
        ]:
            conn.execute(sql)
            check_kinds()
        conn.rollback()
        check_kinds()

        for step in MIGRATIONS[
            next(i for i, p in enumerate(MIGRATIONS) if p.name == "0049_folder_kind_counts.sql") + 1 :
        ]:
            apply_migration(conn, step)
            if step.name == "0061_scan_stats_and_notification_indexes.sql":
                break

        def check_sizes() -> None:
            actual = conn.execute(
                """SELECT root_id,folder_id,file_count,media_count,image_count,video_count,total_size_bytes
                   FROM folder_file_counts WHERE file_count>0 ORDER BY root_id,folder_id"""
            ).fetchall()
            expected = conn.execute(
                """SELECT root_id,folder_id,COUNT(*),SUM(browse_visible),SUM(browse_kind=1),SUM(browse_kind=2),COALESCE(SUM(size),0)
                   FROM files WHERE status='active' GROUP BY root_id,folder_id ORDER BY root_id,folder_id"""
            ).fetchall()
            if actual != expected:
                fail(f"folder size totals diverged: {actual} vs {expected}")

        check_sizes()
        for sql in [
            "UPDATE files SET size=42 WHERE id=1",
            "UPDATE files SET folder_id=2, size=100 WHERE id=1",
            "UPDATE files SET status='active', size=25 WHERE id=3",
            "UPDATE files SET status='missing' WHERE id=2",
            "INSERT INTO files(root_id,folder_id,name,ext,size,mtime) VALUES (1,2,'added.jpg','jpg',19,10)",
            "DELETE FROM files WHERE id=1",
        ]:
            conn.execute(sql)
            check_sizes()
        conn.rollback()
        check_sizes()
    finally:
        conn.close()


def verify_all_file_browsing_upgrade() -> None:
    migration_index = next(i for i, path in enumerate(MIGRATIONS) if path.name == "0036_all_file_browsing.sql")
    with tempfile.TemporaryDirectory() as temporary:
        path = Path(temporary) / "browse.sqlite"
        conn = sqlite3.connect(path)
        for migration in MIGRATIONS[:migration_index]:
            apply_migration(conn, migration)
        conn.execute("INSERT INTO roots(path,display_name,created_at) VALUES ('D:/browse-fixture','Fixture',1)")
        root = conn.execute("SELECT id FROM roots").fetchone()[0]
        conn.execute("INSERT INTO folders(root_id,name,path_hash) VALUES (?,'','root')", (root,))
        folder = conn.execute("SELECT id FROM folders").fetchone()[0]
        conn.execute("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<10000) INSERT INTO files(root_id,folder_id,name,ext,size,mtime) SELECT ?,?,'generic-'||x,'bin',0,x FROM n", (root,folder))
        conn.execute("INSERT INTO media(file_id,kind) VALUES (1,'image')")
        conn.execute("INSERT INTO media_fts(rowid,name,note,tags) VALUES(1,'generic-1','','')")
        before = conn.execute("SELECT id,asset_uuid,name FROM files ORDER BY id").fetchall()
        conn.commit()
        apply_migration(conn, MIGRATIONS[migration_index])
        if conn.execute("SELECT file_collection_version,file_collection_scanned_version FROM roots").fetchone() != (1,0):
            fail("local root browse upgrade must remain pending until successful scan")
        if conn.execute("SELECT id,asset_uuid,name FROM files ORDER BY id").fetchall() != before:
            fail("browse upgrade changed file identity")
        if conn.execute("SELECT after_file_id,through_file_id,completed FROM file_browse_fts_progress").fetchone() != (0,10000,0):
            fail("browse FTS upgrade did not save its independent keyset boundary")
        conn.execute("DELETE FROM media WHERE file_id=1")
        if conn.execute("SELECT COUNT(*) FROM media_fts WHERE rowid=1").fetchone() != (1,):
            fail("removing optional media erased file search")
        for scope,value in [("root",root),("folder",folder)]:
            for key in ["name","mtime"]:
                index = f"idx_files_{scope}_status_{key}_id"
                plan = ' '.join(row[3] for row in conn.execute(f"EXPLAIN QUERY PLAN SELECT id FROM files INDEXED BY {index} WHERE {scope}_id=? AND status='active' ORDER BY {key},id LIMIT 100", (value,)))
                if index not in plan or 'TEMP B-TREE' in plan:
                    fail("all-file browsing lost its ordered scope index")
        conn.execute("INSERT INTO roots(path,display_name,created_at) VALUES ('D:/new-browse-fixture','New',1)")
        if conn.execute("SELECT MIN(file_collection_version) FROM roots").fetchone() != (1,):
            fail("new local root did not adopt all-file collection")
        conn.commit()
        conn.close()
        conn = sqlite3.connect(path)
        apply_migration(conn,MIGRATIONS[migration_index])
        if conn.execute("PRAGMA integrity_check").fetchone() != ('ok',) or conn.execute("PRAGMA foreign_key_check").fetchall():
            fail("browse migration failed reopened integrity checks")
        conn.close()


def verify_materialization_staging_ownership_upgrade() -> None:
    with tempfile.TemporaryDirectory() as temporary:
        path = Path(temporary) / "staging.sqlite"
        conn = sqlite3.connect(path)
        for migration in MIGRATIONS[:33]:
            apply_migration(conn, migration)
        revision, asset = bytes([1]) * 16, bytes([2]) * 16
        conn.execute("INSERT INTO asset_content_revisions(content_revision_uuid,asset_uuid,byte_size,local_mutation_generation,created_at) VALUES (?,?,0,1,1)", (revision, asset))
        conn.execute("INSERT INTO media_materialization_jobs(content_revision_uuid,asset_uuid,destination_relpath,phase,expected_length,staging_relpath,created_at,updated_at) VALUES (?,?,'file.bin','pending',0,'.mangoo-staging/legacy.partial',1,1)", (revision,asset))
        before = conn.execute("SELECT * FROM media_materialization_jobs").fetchone()
        conn.commit()
        apply_migration(conn, MIGRATIONS[33])
        if conn.execute("SELECT * FROM media_materialization_jobs").fetchone() != before + (None,None):
            fail("staging ownership upgrade changed legacy jobs or assumed their ownership")
        conn.execute("UPDATE media_materialization_jobs SET staging_relpath='.mangoo-work-fixture/payload.partial',staging_directory_identity='fixture-volume:directory',staging_file_identity='fixture-volume:payload'")
        expected = conn.execute("SELECT * FROM media_materialization_jobs").fetchone()
        conn.commit()
        conn.close()
        conn = sqlite3.connect(path)
        apply_migration(conn, MIGRATIONS[33])
        if conn.execute("SELECT * FROM media_materialization_jobs").fetchone() != expected:
            fail("staging ownership changed on reopen")
        indexes = {row[1] for row in conn.execute("PRAGMA index_list(media_materialization_jobs)")}
        if 'idx_materialization_staging_path' not in indexes:
            fail("staging ownership path lookup index missing")
        if conn.execute("PRAGMA integrity_check").fetchone() != ('ok',) or conn.execute("PRAGMA foreign_key_check").fetchall():
            fail("staging ownership upgrade integrity failed")
        conn.close()


def verify_plugin_contributions_upgrade():
    import json
    with tempfile.TemporaryDirectory(prefix="mangoo-plugin-contributions-") as temp_dir:
        path = Path(temp_dir) / "host.sqlite"
        conn = sqlite3.connect(path)
        for migration in HOST_MIGRATIONS[:19]:
            conn.executescript(migration.read_text(encoding="utf-8"))
        conn.execute("INSERT INTO plugin_installations(plugin_id,manifest_version,selected_version,enabled_intent,install_root,trust_policy_id,requested_permissions_json,granted_permissions_json,created_at,updated_at,lifecycle_epoch) VALUES ('com.mangoo.onedrive',2,'1.0.0',0,'bundled','embedded-v1','[]','[]',3,4,9)")
        conn.execute("INSERT INTO plugin_versions(plugin_id,version,manifest_json,entry_relative_path,entry_sha256,state,installed_at) VALUES ('com.mangoo.onedrive','1.0.0','{\"manifestVersion\":2}','bin/provider',?,'selected',3)",(bytes(32),))
        conn.execute("INSERT INTO plugin_runtime_state(plugin_id,state,updated_at) VALUES ('com.mangoo.onedrive','disabled',4)")
        conn.execute("INSERT INTO plugin_accounts(account_uuid,plugin_id,stable_account_identity,display_name,secret_ref,auth_state,generation,created_at,updated_at,account_kind) VALUES ('retained-account','com.mangoo.onedrive','stable-identity','Retained account','opaque-ref','authenticated',7,3,4,'personal')")
        conn.execute("INSERT INTO plugin_secret_handles VALUES ('com.mangoo.onedrive','retained-account','upload-ref','microsoft-onedrive','upload-session-v1',3)")
        conn.execute("INSERT INTO plugin_secret_handles VALUES ('com.mangoo.onedrive','retained-account','opaque-ref','microsoft-onedrive','oauth-v1',3)")
        conn.execute("UPDATE onedrive_configuration SET host_override_client_id='01234567-89ab-4cde-8fab-0123456789ab',revision=42,updated_at=4")
        conn.execute("INSERT INTO onedrive_configuration_plans VALUES ('old-plan',42,NULL,1,0,0,1000,3)")
        before_account = conn.execute("SELECT * FROM plugin_accounts").fetchone()
        before_install = conn.execute("SELECT * FROM plugin_installations").fetchone()
        before_runtime = conn.execute("SELECT * FROM plugin_runtime_state").fetchone()
        conn.commit()
        conn.executescript(HOST_MIGRATIONS[19].read_text(encoding="utf-8"))
        if conn.execute("SELECT * FROM plugin_accounts").fetchone() != before_account or conn.execute("SELECT * FROM plugin_installations").fetchone() != before_install or conn.execute("SELECT * FROM plugin_runtime_state").fetchone() != before_runtime:
            fail("generic configuration migration changed account/grants/intent/runtime")
        values, revision = conn.execute("SELECT values_json,revision FROM plugin_configuration WHERE plugin_id='com.mangoo.onedrive'").fetchone()
        if json.loads(values) != {"clientId":"01234567-89ab-4cde-8fab-0123456789ab"} or revision != 42:
            fail("generic configuration migration changed effective persisted configuration")
        if conn.execute("SELECT COUNT(*) FROM onedrive_configuration_plans").fetchone()[0] != 0:
            fail("old serialized configuration plans retained authority")
        handles=conn.execute("SELECT secret_ref,namespace,purpose,role FROM plugin_secret_handles ORDER BY secret_ref").fetchall()
        if handles != [('opaque-ref','microsoft-onedrive','oauth-v1','primary'),('upload-ref','microsoft-onedrive','upload-session-v1','scoped')]:
            fail("generic migration changed scoped refs or failed primary role migration")
        conn.close()
        conn=sqlite3.connect(path)
        if conn.execute("PRAGMA integrity_check").fetchone()!=('ok',) or conn.execute("PRAGMA foreign_key_check").fetchall():
            fail("generic configuration reopen integrity failed")
        if conn.execute("SELECT revision FROM plugin_configuration").fetchone()!=(42,):
            fail("generic configuration revision lost after reopen")
        conn.close()


def main() -> None:
    verify_populated_catalog_v50_upgrade()
    verify_folder_file_counts()
    verify_all_file_browsing_upgrade()
    verify_plugin_contributions_upgrade()
    for migration in MIGRATIONS:
        if not migration.exists():
            fail(f"missing migration: {migration}")

    verify_scan_reconciliation_repair_path()
    verify_sync_upgrade_from_populated_v26()
    verify_media_upgrade_from_populated_v28()
    verify_sync_root_identity_contract()
    verify_sync_root_generation_fence_contract()
    verify_sync_root_generation_fence_upgrade_from_v30()
    verify_materialization_destination_upgrade_from_v32()
    verify_all_file_collection_upgrade()
    verify_materialization_staging_ownership_upgrade()
    verify_host_sync_root_binding_contract()
    verify_host_remote_root_inventory_upgrade_and_rollback()
    verify_host_restore_action_contract_upgrade_and_rollback()
    verify_host_plugin_upgrade_from_populated_v2()

    for host_migration in HOST_MIGRATIONS:
        if not host_migration.exists():
            fail(f"missing Host Registry migration: {host_migration}")
    host_conn = sqlite3.connect(":memory:")
    try:
        for host_migration in HOST_MIGRATIONS:
            host_conn.executescript(host_migration.read_text(encoding="utf-8"))
        host_tables = {
            row[0]
            for row in host_conn.execute(
                "SELECT name FROM sqlite_schema WHERE type = 'table'"
            )
        }
        required_host_tables = {
            "host_meta",
            "libraries",
            "library_creation_journal",
            "library_removal_journal",
            "host_sync_local_state",
            "host_sync_actor_epochs",
            "host_sync_actor_frontiers",
            "host_sync_events",
            "host_sync_outbox",
            "host_sync_field_versions",
            "library_sync_bindings",
            "plugin_installations",
            "plugin_versions",
            "workspace_leases",
            "plugin_runtime_state",
            "plugin_accounts",
            "provider_account_root_cursors",
            "provider_remote_libraries",
            "provider_remote_sync_roots",
            "provider_binding_cursors",
            "provider_object_receipts",
            "plugin_activation_journal",
            "plugin_version_journal",
            "onedrive_configuration",
            "onedrive_configuration_plans",
            "plugin_credential_retirements",
            "plugin_auth_flow_ownership",
            "plugin_secret_handles",
            "plugin_secret_creations",
        "sync_orchestration_operations",
        "sync_preflight_tokens",
            "sync_unbind_plans",
            "sync_reconnect_plans",
            "sync_restore_plans",
            "sync_restore_preflights",
            "host_backup_config",
            "host_backup_records",
        }
        required_host_tables |= REQUIRED_HOST_SYNC_ROOT_TABLES
        missing_host_tables = required_host_tables - host_tables
        if missing_host_tables:
            fail(f"missing Host Registry tables: {sorted(missing_host_tables)}")
        meta = host_conn.execute(
            "SELECT schema_version, active_library_uuid, context_revision, sync_scheduler_state FROM host_meta WHERE singleton = 1"
        ).fetchone()
        for table in ("libraries", "library_open_journal", "library_creation_journal", "provider_remote_libraries", "sync_restore_plans"):
            columns = {column[1]: column for column in host_conn.execute(f"PRAGMA table_info({table})")}
            kind = columns.get("kind")
            if not kind or not kind[3] or kind[4] != "'media'":
                fail(f"{table}.kind must keep existing media libraries readable")
        if meta != (27, None, 0, "stopped"):
            fail(f"unexpected Host Registry metadata seed: {meta}")
        auth_flow_columns = {
            row[1]
            for row in host_conn.execute("PRAGMA table_info(plugin_auth_flow_ownership)")
        }
        if not {"state", "prior_secret_ref", "prior_stable_account_identity"}.issubset(auth_flow_columns):
            fail("plugin_auth_flow_ownership is missing cancellation-fence columns")
        secret_creation_columns = {
            row[1]
            for row in host_conn.execute("PRAGMA table_info(plugin_secret_creations)")
        }
        if not {
            "plugin_id",
            "account_uuid",
            "secret_ref",
            "namespace",
            "purpose",
            "launch_fingerprint",
        }.issubset(secret_creation_columns):
            fail("plugin_secret_creations is missing durable creation metadata")
        binding_cursor_columns = {
            row[1]
            for row in host_conn.execute(
                "PRAGMA table_info(provider_binding_cursors)"
            )
        }
        if "page_token" not in binding_cursor_columns:
            fail("provider_binding_cursors.page_token is required for durable pagination")
        root_cursor_columns = {
            row[1]
            for row in host_conn.execute(
                "PRAGMA table_info(provider_account_root_cursors)"
            )
        }
        if "page_token" not in root_cursor_columns:
            fail("provider_account_root_cursors.page_token is required for durable root pagination")
        remote_library_columns = {
            row[1]
            for row in host_conn.execute("PRAGMA table_info(provider_remote_libraries)")
        }
        required_remote_library_columns = {
            "name",
            "icon",
            "media_count",
            "logical_bytes",
            "last_synced_at",
            "compatible",
            "descriptor_error_code",
        }
        if not required_remote_library_columns.issubset(remote_library_columns):
            fail("provider_remote_libraries is missing descriptor summary columns")
        binding_columns = {
            row[1]
            for row in host_conn.execute("PRAGMA table_info(library_sync_bindings)")
        }
        required_binding_status = {
            "pending_upload_items",
            "pending_upload_bytes",
            "pending_download_items",
            "pending_download_bytes",
            "conflict_count",
        }
        if not required_binding_status.issubset(binding_columns):
            fail("library_sync_bindings is missing orchestration status counters")
        creation_columns = {
            row[1]
            for row in host_conn.execute(
                "PRAGMA table_info(library_creation_journal)"
            )
        }
        required_creation_columns = {"root_identity", "staging_identity", "marker_identity", "layout_version", "final_storage_path", "content_roots_json", "owned_artifacts_json"}
        missing_creation_columns = required_creation_columns - creation_columns
        if missing_creation_columns:
            fail(
                "missing Host creation-journal identity columns: "
                f"{sorted(missing_creation_columns)}"
            )
        host_indexes = {
            row[0]
            for row in host_conn.execute(
                "SELECT name FROM sqlite_schema WHERE type = 'index' AND name IS NOT NULL"
            )
        }
        required_host_indexes = {
            "idx_host_sync_outbox_pending",
            "idx_host_sync_field_winner",
            "idx_host_sync_field_history",
            "idx_plugin_versions_state",
            "idx_workspace_lease_pending",
            "idx_workspace_release_history",
            "idx_plugin_runtime_schedule",
            "idx_provider_binding_schedule",
            "idx_provider_receipts_state",
            "idx_sync_operations_library",
            "idx_sync_operations_active",
            "idx_sync_unbind_plans_state",
            "idx_sync_reconnect_plans_state",
            "idx_sync_restore_plans_state",
            "idx_sync_restore_plans_operation",
            "idx_sync_preflight_expiry",
            "ux_libraries_library_root_identity",
            "ux_remote_sync_roots_active_materialized_name",
            "ux_local_root_bindings_sibling_name",
            "ux_local_root_bindings_desired_sibling_name",
            "idx_local_root_bindings_state",
            "ux_root_operations_one_open",
            "idx_root_operations_recovery",
            "idx_remote_sync_roots_inventory",
            "idx_root_comparison_items_page",
            "idx_root_comparison_plans_expiry",
        }
        missing_host_indexes = required_host_indexes - host_indexes
        if missing_host_indexes:
            fail(f"missing Host sync indexes: {sorted(missing_host_indexes)}")
        verify_workspace_lease_schema(host_conn)
        expect_integrity_error(
            host_conn,
            "INSERT INTO library_sync_bindings(library_uuid,plugin_id,account_uuid,binding_epoch,actor_epoch,state,created_at,updated_at) VALUES ('missing','onedrive','account',randomblob(16),randomblob(16),'unknown',1,1)",
        )
        expect_integrity_error(
            host_conn,
            "INSERT INTO plugin_installations(plugin_id,manifest_version,selected_version,enabled_intent,install_root,trust_policy_id,requested_permissions_json,granted_permissions_json,created_at,updated_at) VALUES ('invalid',1,'1.0.0',0,'root','bundled','[]','[]',1,1)",
        )
        expect_integrity_error(
            host_conn,
            "INSERT INTO plugin_runtime_state(plugin_id,state,updated_at) VALUES ('missing','ready',1)",
        )
        expect_integrity_error(
            host_conn,
            "INSERT INTO host_sync_actor_epochs(actor_epoch,device_uuid,stream_uuid,state,created_at) VALUES (randomblob(15),randomblob(16),randomblob(16),'active',1)",
        )
    finally:
        host_conn.close()

    with tempfile.TemporaryDirectory(prefix="mangoo_schema_") as temp_dir:
        db_path = Path(temp_dir) / "schema.sqlite"
        conn = sqlite3.connect(db_path)
        try:
            for migration in MIGRATIONS:
                apply_migration(conn, migration)
            conn.execute("PRAGMA foreign_keys = ON")

            tables = {
                row[0]
                for row in conn.execute(
                    "SELECT name FROM sqlite_schema WHERE type IN ('table', 'virtual')"
                )
            }
            missing_tables = REQUIRED_TABLES - tables
            if missing_tables:
                fail(f"missing tables: {sorted(missing_tables)}")

            indexes = {
                row[0]
                for row in conn.execute("SELECT name FROM sqlite_schema WHERE type = 'index'")
                if row[0] is not None
            }
            missing_indexes = REQUIRED_INDEXES - indexes
            if missing_indexes:
                fail(f"missing indexes: {sorted(missing_indexes)}")
            verify_thumbnail_worker_queues(conn)
            verify_format_filter_index(conn)
            verify_file_size_order(conn)
            verify_thumbnail_metadata_index(conn)
            verify_file_sort_indexes(conn, indexes)
            verify_sync_query_plans(conn)

            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 1"
            ).fetchone()
            if version is None:
                fail("migration version 1 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 2"
            ).fetchone()
            if version is None:
                fail("migration version 2 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 3"
            ).fetchone()
            if version is None:
                fail("migration version 3 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 4"
            ).fetchone()
            if version is None:
                fail("migration version 4 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 5"
            ).fetchone()
            if version is None:
                fail("migration version 5 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 6"
            ).fetchone()
            if version is None:
                fail("migration version 6 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 7"
            ).fetchone()
            if version is None:
                fail("migration version 7 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 8"
            ).fetchone()
            if version is None:
                fail("migration version 8 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 9"
            ).fetchone()
            if version is None:
                fail("migration version 9 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 10"
            ).fetchone()
            if version is None:
                fail("migration version 10 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 11"
            ).fetchone()
            if version is None:
                fail("migration version 11 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 12"
            ).fetchone()
            if version is None:
                fail("migration version 12 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 13"
            ).fetchone()
            if version is None:
                fail("migration version 13 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 15"
            ).fetchone()
            if version is None:
                fail("migration version 15 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 16"
            ).fetchone()
            if version is None:
                fail("migration version 16 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 21"
            ).fetchone()
            if version is None:
                fail("migration version 21 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 22"
            ).fetchone()
            if version is None:
                fail("migration version 22 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 23"
            ).fetchone()
            if version is None:
                fail("migration version 23 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 24"
            ).fetchone()
            if version is None:
                fail("migration version 24 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 25"
            ).fetchone()
            if version is None:
                fail("migration version 25 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 26"
            ).fetchone()
            if version is None:
                fail("migration version 26 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 27"
            ).fetchone()
            if version is None:
                fail("migration version 27 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 29"
            ).fetchone()
            if version is None:
                fail("migration version 29 was not recorded")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 30"
            ).fetchone()
            if version is None:
                fail("migration version 30 was not recorded")
            if conn.execute("SELECT version FROM schema_migrations WHERE version = 38").fetchone() is None:
                fail("migration version 38 was not recorded")
            if conn.execute("SELECT version FROM schema_migrations WHERE version = 39").fetchone() is None:
                fail("migration version 39 was not recorded")
            if not conn.execute("SELECT 1 FROM schema_migrations WHERE version=43").fetchone():
                fail("migration version 43 was not recorded")
            pending_plan = " ".join(row[3] for row in conn.execute(
                "EXPLAIN QUERY PLAN SELECT intent_uuid FROM sync_publication_intents WHERE asset_uuid=? AND event_uuid IS NULL AND state='cancelled'", (bytes(16),)
            ))
            if "idx_sync_unpublished_asset" not in pending_plan:
                fail("file updates must seek unpublished intents by asset")
            file_columns = {row[1]: row for row in conn.execute("PRAGMA table_xinfo(files)")}
            if file_columns["cache_revision"][3:5] != (1, "0") or file_columns["cache_file_key"][6] != 2:
                fail("file cache revisions must preserve existing cache identities by default")
            root_columns = {row[1]: row for row in conn.execute("PRAGMA table_info(roots)")}
            for column in ("icon", "color"):
                if column not in root_columns or root_columns[column][2] != "TEXT" or root_columns[column][3] != 0:
                    fail(f"roots.{column} must be nullable TEXT")
            for table in ("roots", "folders"):
                columns = {row[1]: row for row in conn.execute(f"PRAGMA table_info({table})")}
                for column in ("directory_sort_revision", "directory_sort_subtree_revision"):
                    if column not in columns or columns[column][2] != "INTEGER" or columns[column][3] != 1:
                        fail(f"{table}.{column} must be required INTEGER")
            sort_index = [row[2] for row in conn.execute("PRAGMA index_info(idx_folders_parent_status_natural_name_id)")]
            if sort_index != ["parent_id", "status", "name_sort_key", "id"]:
                fail("directory pagination index must cover parent, status, name_sort_key and id")
            if not conn.execute("SELECT 1 FROM schema_migrations WHERE version=56").fetchone():
                fail("migration version 56 was not recorded")
            if not conn.execute("SELECT 1 FROM schema_migrations WHERE version=57").fetchone():
                fail("migration version 57 was not recorded")
            if not conn.execute("SELECT 1 FROM schema_migrations WHERE version=58").fetchone():
                fail("migration version 58 was not recorded")
            if not conn.execute("SELECT 1 FROM schema_migrations WHERE version=59").fetchone():
                fail("migration version 59 was not recorded")
            if not conn.execute("SELECT 1 FROM schema_migrations WHERE version=61").fetchone():
                fail("migration version 61 was not recorded")
            if not conn.execute("SELECT 1 FROM schema_migrations WHERE version=62").fetchone():
                fail("migration version 62 was not recorded")
            metadata_columns = {row[1]: row for row in conn.execute("PRAGMA table_info(user_metadata)")}
            if "links_json" not in metadata_columns or metadata_columns["links_json"][2] != "TEXT":
                fail("user_metadata.links_json must be nullable TEXT")
            folder_columns = {row[1]: row for row in conn.execute("PRAGMA table_info(folders)")}
            for column in ("icon", "color"):
                if column not in folder_columns or folder_columns[column][2] != "TEXT" or folder_columns[column][3] != 0:
                    fail(f"folders.{column} must be nullable TEXT")
            if "manual_sort_order" not in folder_columns or folder_columns["manual_sort_order"][2] != "INTEGER" or folder_columns["manual_sort_order"][3] != 0:
                fail("folders.manual_sort_order must be nullable INTEGER")
            version = conn.execute(
                "SELECT version FROM schema_migrations WHERE version = 31"
            ).fetchone()
            if version is None:
                fail("migration version 31 was not recorded")

            for table, column in (
                ("roots", "root_uuid"),
                ("folders", "folder_uuid"),
                ("files", "asset_uuid"),
                ("tags", "tag_uuid"),
            ):
                if not table_has_column(conn, table, column):
                    fail(f"missing synchronized identity column {table}.{column}")

            expect_integrity_error(
                conn,
                "INSERT INTO sync_actor_epochs(actor_epoch,device_uuid,stream_uuid,stream_kind,state,created_at) VALUES (randomblob(15),randomblob(16),randomblob(16),'catalog','active',1)",
            )
            expect_integrity_error(
                conn,
                "INSERT INTO sync_actor_epochs(actor_epoch,device_uuid,stream_uuid,stream_kind,state,created_at) VALUES (randomblob(16),randomblob(16),randomblob(16),'catalog','unknown',1)",
            )
            expect_integrity_error(
                conn,
                "INSERT INTO sync_segments(segment_uuid,stream_uuid,stream_kind,device_uuid,actor_epoch,first_seq,last_seq,event_count,wire_version,reducer_version,compression,decoded_bytes,payload_hash,spool_path,state,created_at) VALUES (randomblob(16),randomblob(16),'catalog',randomblob(16),randomblob(16),1,2,1,1,1,'none',1,randomblob(32),'x','sealed',1)",
            )
            expect_integrity_error(
                conn,
                "INSERT INTO sync_publication_intents(intent_uuid,asset_uuid,content_revision_uuid,local_mutation_generation,source_path,state,created_at,updated_at) VALUES (randomblob(16),randomblob(16),randomblob(16),1,'x','uploading',1,1)",
            )
            expect_integrity_error(
                conn,
                "INSERT INTO media_chunks(chunk_hash,byte_length,state,created_at,updated_at) VALUES (randomblob(31),1,'sealed',1,1)",
            )
            expect_integrity_error(
                conn,
                "INSERT INTO media_publication_jobs(intent_uuid,phase,created_at,updated_at) VALUES (randomblob(16),'unknown',1,1)",
            )
            expect_integrity_error(
                conn,
                "INSERT INTO media_verified_ranges(pack_hash,range_start,range_end,range_hash,local_relpath,verified_at) VALUES (randomblob(32),8,4,randomblob(32),'ranges/a',1)",
            )

            media_columns = {
                row[1] for row in conn.execute("PRAGMA table_info(media)").fetchall()
            }
            missing_media_columns = EXPECTED_MEDIA_COLUMNS - media_columns
            if missing_media_columns:
                fail(f"missing media columns: {sorted(missing_media_columns)}")

            thumb_blobs_columns = {
                row[1] for row in conn.execute("PRAGMA table_info(thumb_blobs)").fetchall()
            }
            missing_thumb_blobs_columns = EXPECTED_THUMB_BLOBS_COLUMNS - thumb_blobs_columns
            if missing_thumb_blobs_columns:
                fail(f"missing thumb blob columns: {sorted(missing_thumb_blobs_columns)}")

            preview_blobs_columns = {
                row[1] for row in conn.execute("PRAGMA table_info(preview_blobs)").fetchall()
            }
            missing_preview_blobs_columns = (
                EXPECTED_PREVIEW_BLOBS_COLUMNS - preview_blobs_columns
            )
            if missing_preview_blobs_columns:
                fail(
                    f"missing preview blob columns: {sorted(missing_preview_blobs_columns)}"
                )
            # PRAGMA table_info returns columns in declaration order.
            preview_blobs_column_order = [
                row[1] for row in conn.execute("PRAGMA table_info(preview_blobs)").fetchall()
            ]
            if preview_blobs_column_order[-1] != "data":
                fail(
                    "preview_blobs.data must be the LAST declared column: a 1-3 MB "
                    "BLOB spills onto overflow pages, and SQLite reaches any column "
                    "declared after it by walking that row's whole overflow chain. "
                    "The LRU eviction pass reads byte_size for every cached row, so "
                    "moving data earlier costs ~1.3 ms per MB of cache (measured "
                    "1852 ms vs 2.6 ms at 800 rows / 1.2 GB) inside a write "
                    f"transaction. Declared order: {preview_blobs_column_order}"
                )

            preview_failures_columns = {
                row[1] for row in conn.execute("PRAGMA table_info(preview_failures)").fetchall()
            }
            missing_preview_failures_columns = (
                EXPECTED_PREVIEW_FAILURES_COLUMNS - preview_failures_columns
            )
            if missing_preview_failures_columns:
                fail(
                    "missing preview failure columns: "
                    f"{sorted(missing_preview_failures_columns)}"
                )

            task_columns = {
                row[1] for row in conn.execute("PRAGMA table_info(tasks)").fetchall()
            }
            missing_task_columns = TASK_PROGRESS_COLUMNS - task_columns
            if missing_task_columns:
                fail(f"missing task progress columns: {sorted(missing_task_columns)}")

            thumb_columns = {
                row[1] for row in conn.execute("PRAGMA table_info(thumbs)").fetchall()
            }
            required_thumb_columns = {
                "file_id",
                "profile",
                "state",
                "cache_key",
                "width",
                "height",
                "byte_size",
                "short_side_px",
                "output_format",
                "source_fingerprint",
                "served_by",
                "error",
                "failure_kind",
                "updated_at",
            }
            missing_thumb_columns = required_thumb_columns - thumb_columns
            if missing_thumb_columns:
                fail(f"missing thumbnail columns: {sorted(missing_thumb_columns)}")

            if conn.execute(
                "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='plugins'"
            ).fetchone():
                fail("legacy Catalog plugins table remains after migration 28")

            head_columns = {
                row[1]
                for row in conn.execute(
                    "PRAGMA table_info(notification_operation_heads)"
                ).fetchall()
            }
            required_head_columns = {
                "operation_id",
                "kind",
                "status",
                "presentation",
                "revision",
                "payload_json",
                "dirty",
                "last_outbox_at",
                "updated_at",
                "completed_at",
            }
            missing_head_columns = required_head_columns - head_columns
            if missing_head_columns:
                fail(
                    "missing notification head columns: "
                    f"{sorted(missing_head_columns)}"
                )

            outbox_columns = {
                row[1]
                for row in conn.execute("PRAGMA table_info(notification_outbox)").fetchall()
            }
            required_outbox_columns = {
                "sequence",
                "operation_id",
                "revision",
                "payload_json",
                "created_at",
            }
            missing_outbox_columns = required_outbox_columns - outbox_columns
            if missing_outbox_columns:
                fail(
                    "missing notification outbox columns: "
                    f"{sorted(missing_outbox_columns)}"
                )

            file_operation_columns = {
                row[1]
                for row in conn.execute("PRAGMA table_info(file_operations)").fetchall()
            }
            required_file_operation_columns = {
                "operation_group_id",
                "entity_kind",
                "entity_id",
                "root_id",
                "target_folder_id",
                "attempt_count",
                "journal_phase",
                "source_identity",
                "target_parent_identity",
                "staging_identity",
                "recycle_phase",
                "error_code",
            }
            missing_file_operation_columns = (
                required_file_operation_columns - file_operation_columns
            )
            if missing_file_operation_columns:
                fail(
                    "missing file-operation journal columns: "
                    f"{sorted(missing_file_operation_columns)}"
                )

            expected_head_index = [("status", False), ("updated_at", True)]
            if (
                index_key_columns(conn, "idx_notification_heads_status_updated")
                != expected_head_index
            ):
                fail(
                    "idx_notification_heads_status_updated must index "
                    "status ASC, updated_at DESC"
                )
            expected_group_index = [("operation_group_id", False), ("id", False)]
            if (
                index_key_columns(conn, "idx_file_operations_group")
                != expected_group_index
            ):
                fail(
                    "idx_file_operations_group must index operation_group_id, id"
                )
            if index_key_columns(conn, "idx_file_operations_pending") != [
                ("id", False)
            ]:
                fail("idx_file_operations_pending must index id")
            pending_index_sql = conn.execute(
                "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_file_operations_pending'"
            ).fetchone()[0]
            if not (
                "WHERE status = 'pending'" in pending_index_sql
                and "operation_group_id IS NOT NULL" in pending_index_sql
            ):
                fail(
                    "idx_file_operations_pending must include only grouped pending intents"
                )

            outbox_indexes = conn.execute(
                "PRAGMA index_list(notification_outbox)"
            ).fetchall()
            unique_autoindexes = [
                row[1] for row in outbox_indexes if row[2] == 1 and row[3] == "u"
            ]
            if len(unique_autoindexes) != 1:
                fail("notification_outbox must have one UNIQUE autoindex")
            expected_outbox_unique = [
                ("operation_id", False),
                ("revision", False),
            ]
            if (
                index_key_columns(conn, unique_autoindexes[0])
                != expected_outbox_unique
            ):
                fail(
                    "notification_outbox UNIQUE autoindex must cover "
                    "operation_id, revision"
                )
            matching_outbox_indexes = [
                row[1]
                for row in outbox_indexes
                if index_key_columns(conn, row[1]) == expected_outbox_unique
            ]
            if len(matching_outbox_indexes) != 1:
                fail(
                    "notification_outbox operation/revision key must use one canonical B-tree"
                )

            conn.execute(
                """
                INSERT INTO notification_operation_heads(
                    operation_id, kind, status, presentation, revision,
                    payload_json, updated_at
                )
                VALUES ('schema-check-operation', 'scan', 'pending', 'important', 1, '{}', 1)
                """
            )
            conn.execute(
                """
                INSERT INTO notification_outbox(
                    operation_id, revision, payload_json, created_at
                )
                VALUES ('schema-check-operation', 1, '{}', 1)
                """
            )
            first_sequence = conn.execute(
                "SELECT sequence FROM notification_outbox WHERE operation_id = 'schema-check-operation'"
            ).fetchone()[0]
            duplicate_outbox_rows = conn.execute(
                """
                INSERT OR IGNORE INTO notification_outbox(
                    operation_id, revision, payload_json, created_at
                )
                VALUES ('schema-check-operation', 1, '{}', 2)
                """
            ).rowcount
            if duplicate_outbox_rows != 0:
                fail("notification outbox must reject duplicate operation revisions")
            conn.execute("DELETE FROM notification_outbox")
            conn.execute(
                """
                INSERT INTO notification_outbox(
                    operation_id, revision, payload_json, created_at
                )
                VALUES ('schema-check-operation', 2, '{}', 3)
                """
            )
            second_sequence = conn.execute(
                "SELECT sequence FROM notification_outbox WHERE operation_id = 'schema-check-operation'"
            ).fetchone()[0]
            if second_sequence <= first_sequence:
                fail("notification outbox AUTOINCREMENT sequence must not reuse values")
            for invalid_status in ("paused", "unknown"):
                invalid_status_rows = conn.execute(
                    """
                    INSERT OR IGNORE INTO notification_operation_heads(
                        operation_id, kind, status, presentation, revision,
                        payload_json, updated_at
                    )
                    VALUES (?, 'scan', ?, 'important', 1, '{}', 1)
                    """,
                    (f"invalid-status-{invalid_status}", invalid_status),
                ).rowcount
                if invalid_status_rows != 0:
                    fail("notification head status must reject unsupported values")
            invalid_presentation_rows = conn.execute(
                """
                INSERT OR IGNORE INTO notification_operation_heads(
                    operation_id, kind, status, presentation, revision,
                    payload_json, updated_at
                )
                VALUES ('invalid-presentation', 'scan', 'pending', 'compact', 1, '{}', 1)
                """
            ).rowcount
            if invalid_presentation_rows != 0:
                fail("notification head presentation must reject unsupported values")
            invalid_dirty_rows = conn.execute(
                """
                INSERT OR IGNORE INTO notification_operation_heads(
                    operation_id, kind, status, presentation, revision,
                    payload_json, dirty, updated_at
                )
                VALUES ('invalid-dirty', 'scan', 'pending', 'important', 1, '{}', 2, 1)
                """
            ).rowcount
            if invalid_dirty_rows != 0:
                fail("notification head dirty must reject values other than 0 or 1")

            conn.execute(
                """
                INSERT INTO file_operations(
                    operation, source_path, target_path, status, created_at
                )
                VALUES ('rename', 'source', 'target', 'pending', 1)
                """
            )
            legacy_defaults = conn.execute(
                """SELECT operation_group_id, entity_kind, entity_id, root_id,
                          target_folder_id, attempt_count, journal_phase,
                          source_identity, target_parent_identity,
                          staging_identity, recycle_phase, error_code
                   FROM file_operations WHERE id = last_insert_rowid()"""
            ).fetchone()
            if legacy_defaults != (
                None,
                None,
                None,
                None,
                None,
                0,
                "legacy",
                None,
                None,
                None,
                "none",
                None,
            ):
                fail(
                    "existing file_operations inserts must preserve legacy defaults"
                )
            try:
                conn.execute(
                    """INSERT INTO file_operations(
                         operation, source_path, status, created_at,
                         operation_group_id, journal_phase
                       ) VALUES ('move', 'source', 'pending', 1,
                                 'invalid-phase', 'unknown')"""
                )
            except sqlite3.IntegrityError:
                pass
            else:
                fail("file_operations.journal_phase must reject unknown values")
            try:
                conn.execute(
                    """INSERT INTO file_operations(
                         operation, source_path, status, created_at, recycle_phase
                       ) VALUES ('delete_recycle', 'source', 'pending', 1,
                                 'unknown')"""
                )
            except sqlite3.IntegrityError:
                pass
            else:
                fail("file_operations.recycle_phase must reject unknown values")

            conn.execute(
                """
                INSERT INTO roots(path, display_name, enabled, created_at)
                VALUES (?, ?, 1, 1)
                """,
                ("D:/Pictures", "Pictures"),
            )
            root_id = conn.execute("SELECT id FROM roots").fetchone()[0]
            root_uuid = conn.execute(
                "SELECT root_uuid FROM roots WHERE id = ?", (root_id,)
            ).fetchone()[0]
            if not isinstance(root_uuid, bytes) or len(root_uuid) != 16:
                fail("legacy root insert did not receive a stable UUID")
            expect_integrity_error(
                conn, "UPDATE roots SET root_uuid = NULL WHERE id = ?", (root_id,)
            )
            conn.execute(
                """
                INSERT INTO folders(root_id, parent_id, name, path_hash, mtime)
                VALUES (?, NULL, ?, ?, 1)
                """,
                (root_id, "", "root-hash"),
            )
            folder_id = conn.execute("SELECT id FROM folders").fetchone()[0]
            conn.execute(
                """
                INSERT INTO files(root_id, folder_id, name, ext, size, mtime)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (root_id, folder_id, "image.jpg", ".jpg", 1000, 10),
            )
            file_id = conn.execute("SELECT id FROM files").fetchone()[0]
            conn.execute(
                """
                INSERT INTO media(file_id, kind, width, height, metadata_status)
                VALUES (?, 'image', 640, 480, 'ready')
                """,
                (file_id,),
            )
            conn.execute(
                """
                INSERT INTO thumbs(
                    file_id, profile, state, cache_key, width, height, byte_size,
                    short_side_px, output_format, served_by, updated_at
                )
                VALUES (?, ?, 'ready', NULL, 427, 320, 4096, 320, ?, 'db_blob', 11)
                """,
                (file_id, THUMBNAIL_PROFILE, THUMBNAIL_FORMAT),
            )
            invalid_served_by = conn.execute(
                """
                UPDATE OR IGNORE thumbs
                SET served_by = 'thumbnail-cache'
                WHERE file_id = ? AND profile = ?
                """,
                (file_id, THUMBNAIL_PROFILE),
            ).rowcount
            if invalid_served_by != 0:
                fail("thumbnail served_by must reject disk-cache serving sources")
            for status in THUMBNAIL_STATUSES - {"ready"}:
                conn.execute(
                    """
                    UPDATE thumbs
                    SET state = ?, cache_key = NULL, width = NULL, height = NULL,
                        byte_size = NULL, served_by = NULL,
                        error = CASE WHEN ? = 'failed' THEN 'decode failed' ELSE NULL END
                    WHERE file_id = ? AND profile = ?
                    """,
                    (status, status, file_id, THUMBNAIL_PROFILE),
                )
            invalid_status = conn.execute(
                """
                UPDATE OR IGNORE thumbs
                SET state = 'unknown'
                WHERE file_id = ? AND profile = ?
                """,
                (file_id, THUMBNAIL_PROFILE),
            ).rowcount
            if invalid_status != 0:
                fail("thumbnail state must reject unsupported status values")
            invalid_profile = conn.execute(
                """
                INSERT OR IGNORE INTO thumbs(file_id, profile, state, short_side_px, output_format, updated_at)
                VALUES (?, 'grid', 'pending', 320, ?, 12)
                """,
                (file_id, THUMBNAIL_FORMAT),
            ).rowcount
            if invalid_profile != 0:
                fail("thumbnail profile must reject unsupported profile values")
            invalid_format = conn.execute(
                """
                UPDATE OR IGNORE thumbs
                SET output_format = 'image/jpeg'
                WHERE file_id = ? AND profile = ?
                """,
                (file_id, THUMBNAIL_PROFILE),
            ).rowcount
            if invalid_format != 0:
                fail("thumbnail output format must reject unsupported values")
            conn.execute(
                """
                INSERT INTO tasks(kind, priority, status, root_id, created_at, updated_at)
                VALUES ('root_scan', 0, 'pending', ?, 1, 1)
                """,
                (root_id,),
            )
            task_id = conn.execute("SELECT id FROM tasks").fetchone()[0]
            for status in TASK_STATUSES - {"pending"}:
                conn.execute(
                    "UPDATE tasks SET status = ? WHERE id = ?",
                    (status, task_id),
                )
            invalid_task_status = conn.execute(
                "UPDATE OR IGNORE tasks SET status = 'paused' WHERE id = ?",
                (task_id,),
            ).rowcount
            if invalid_task_status != 0:
                fail("task status must reject unsupported status values")
            invalid_task_kind = conn.execute(
                """
                INSERT OR IGNORE INTO tasks(kind, priority, status, created_at, updated_at)
                VALUES ('watcher_scan', 0, 'pending', 1, 1)
                """
            ).rowcount
            if invalid_task_kind != 0:
                fail("task kind must reject unsupported kind values")
            page = conn.execute(
                """
                SELECT files.id, files.name
                FROM files
                JOIN media ON media.file_id = files.id
                WHERE files.folder_id = ? AND files.status = 'active'
                ORDER BY files.mtime DESC, files.id DESC
                LIMIT 200
                """,
                (folder_id,),
            ).fetchall()
            if page != [(file_id, "image.jpg")]:
                fail("paged media smoke query returned unexpected rows")
            expect_integrity_error(
                conn,
                "INSERT INTO user_metadata(file_id, rating, favorite, note, links_json, updated_at) VALUES (?, NULL, 0, NULL, '{\"url\":\"https://example.com\"}', 1)",
                (file_id,),
            )
            conn.execute(
                "INSERT INTO user_metadata(file_id, rating, favorite, note, links_json, updated_at) VALUES (?, NULL, 0, NULL, '[{\"url\":\"https://example.com\",\"label\":\"Docs\"}]', 1)",
                (file_id,),
            )
            expect_integrity_error(
                conn,
                "INSERT INTO folder_metadata(folder_id, rating, favorite, note, links_json, updated_at) VALUES (?, 0, 0, NULL, NULL, 1)",
                (folder_id,),
            )
            expect_integrity_error(
                conn,
                "INSERT INTO folder_metadata(folder_id, rating, favorite, note, links_json, updated_at) VALUES (?, 6, 0, NULL, NULL, 1)",
                (folder_id,),
            )
            expect_integrity_error(
                conn,
                "INSERT INTO folder_metadata(folder_id, rating, favorite, note, links_json, updated_at) VALUES (?, NULL, 2, NULL, NULL, 1)",
                (folder_id,),
            )
            expect_integrity_error(
                conn,
                "INSERT INTO folder_metadata(folder_id, rating, favorite, note, links_json, updated_at) VALUES (?, NULL, 0, NULL, '{\"url\":\"https://example.com\"}', 1)",
                (folder_id,),
            )
            conn.execute(
                "INSERT INTO folder_metadata(folder_id, rating, favorite, note, links_json, updated_at) VALUES (?, 5, 1, 'folder note', '[{\"url\":\"https://example.com\",\"label\":\"Docs\"}]', 1)",
                (folder_id,),
            )
            conn.execute("INSERT INTO tags(name, color) VALUES ('folder-tag', '#123456')")
            folder_tag_id = conn.execute("SELECT id FROM tags WHERE name = 'folder-tag'").fetchone()[0]
            conn.execute(
                "INSERT INTO folder_tags(folder_id, tag_id) VALUES (?, ?)",
                (folder_id, folder_tag_id),
            )
            expect_integrity_error(
                conn,
                "INSERT INTO sync_local_folder_identities(volume_identity, folder_identity, folder_uuid, last_path, last_seen_at) VALUES (X'01', X'02', randomblob(15), 'D:/Pictures', 1)",
            )
            conn.execute(
                "INSERT INTO sync_local_folder_identities(volume_identity, folder_identity, folder_uuid, last_path, last_seen_at) VALUES (X'01', X'02', randomblob(16), 'D:/Pictures', 1)",
            )
            conn.execute(
                "INSERT INTO media_fts_trigram(rowid, name, note, tags) VALUES (?, 'image.jpg', '', '')",
                (file_id,),
            )
            if conn.execute(
                "SELECT rowid FROM media_fts_trigram WHERE media_fts_trigram MATCH '\"age\"'"
            ).fetchall() != [(file_id,)]:
                fail("media_fts_trigram must match substrings")
        finally:
            conn.close()

    print("PASS: sqlite schema")


if __name__ == "__main__":
    main()
