BEGIN IMMEDIATE;

-- Cover foreign-key ON DELETE SET NULL lookups on tasks(file_id) and tasks(folder_id)
-- so root purges and bulk file/folder deletes never full-scan tasks per deleted row.
CREATE INDEX IF NOT EXISTS idx_tasks_file_id
    ON tasks(file_id)
    WHERE file_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tasks_folder_id
    ON tasks(folder_id)
    WHERE folder_id IS NOT NULL;

-- Covering index for single-pass active folder hierarchy loading per root
-- (replaces chunked level-by-level parent_id lookups in subtree rollups).
CREATE INDEX IF NOT EXISTS idx_folders_root_active_parent
    ON folders(root_id, id, parent_id)
    WHERE status = 'active';

-- Partial active covering index for global mtime_desc browsing and media_position
-- so skipped rows never heap-probe files just to verify status = 'active'.
CREATE INDEX IF NOT EXISTS idx_files_global_active_mtime_id
    ON files(mtime DESC, id DESC)
    WHERE status = 'active';

INSERT INTO schema_migrations(version, name, applied_at)
VALUES (62, 'large_library_scale_indexes', unixepoch());

COMMIT;
