BEGIN IMMEDIATE;

-- With equality on the scope columns, a reverse scan orders both the key
-- and its rowid tiebreaker. UNIQUE(folder_id, name) also covers folder names.
DROP INDEX IF EXISTS idx_files_folder_name;
DROP INDEX IF EXISTS idx_files_folder_name_id_desc;
DROP INDEX IF EXISTS idx_files_folder_mtime_id_asc;
DROP INDEX IF EXISTS idx_files_root_name_id_desc;
DROP INDEX IF EXISTS idx_files_root_mtime_id_asc;
DROP INDEX IF EXISTS idx_files_global_name_id_desc;
DROP INDEX IF EXISTS idx_files_global_mtime_id_asc;
DROP INDEX IF EXISTS idx_files_root_status_name_id_desc;
DROP INDEX IF EXISTS idx_files_root_status_mtime_id_asc;
DROP INDEX IF EXISTS idx_files_folder_status_name_id_desc;
DROP INDEX IF EXISTS idx_files_folder_status_mtime_id_asc;

-- All scoped media queries use the status-prefixed indexes.
DROP INDEX IF EXISTS idx_files_folder_mtime_id;
DROP INDEX IF EXISTS idx_files_root_name_id;
DROP INDEX IF EXISTS idx_files_root_mtime_id;

-- Seek candidates with a bounded key. Always recheck the complete path.
DROP INDEX idx_sync_file_last_path;
CREATE INDEX idx_sync_file_path_candidates ON sync_local_file_identities(
    length(CAST(last_path AS BLOB)), substr(CAST(last_path AS BLOB), -32)
);

INSERT INTO schema_migrations(version, name, applied_at) VALUES(47, 'file_index_consolidation', unixepoch());
COMMIT;
