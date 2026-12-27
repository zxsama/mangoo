BEGIN IMMEDIATE;

CREATE TABLE IF NOT EXISTS host_backup_config (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  enabled INTEGER NOT NULL DEFAULT 1,
  interval_hours INTEGER NOT NULL DEFAULT 24 CHECK (interval_hours >= 1 AND interval_hours <= 720),
  max_backups_per_library INTEGER NOT NULL DEFAULT 7 CHECK (max_backups_per_library >= 1 AND max_backups_per_library <= 60),
  backup_scope TEXT NOT NULL DEFAULT 'all' CHECK (backup_scope IN ('all', 'active')),
  include_host_registry INTEGER NOT NULL DEFAULT 1,
  custom_directory TEXT,
  last_auto_check_at INTEGER,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);

INSERT OR IGNORE INTO host_backup_config (singleton) VALUES (1);

CREATE TABLE IF NOT EXISTS host_backup_records (
  backup_id TEXT PRIMARY KEY,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('library', 'host')),
  library_uuid TEXT,
  library_name TEXT NOT NULL,
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('auto', 'manual', 'pre_restore')),
  file_path TEXT NOT NULL,
  file_name TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  source_size_bytes INTEGER NOT NULL,
  core_table_count INTEGER NOT NULL DEFAULT 0,
  core_row_count INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_host_backup_records_target_created
  ON host_backup_records(target_kind, library_uuid, created_at DESC);

UPDATE host_meta SET schema_version = 27 WHERE singleton = 1;
COMMIT;
