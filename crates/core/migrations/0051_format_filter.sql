BEGIN IMMEDIATE;

CREATE INDEX idx_files_root_extension_mtime
    ON files(root_id, lower(ltrim(ext, '.')), mtime, id)
    WHERE status = 'active';

INSERT INTO schema_migrations(version, name, applied_at) VALUES(51, 'format_filter', unixepoch());
COMMIT;
