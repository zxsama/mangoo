BEGIN IMMEDIATE;

CREATE INDEX idx_files_global_size ON files(status,size) WHERE status='active';
CREATE INDEX idx_files_root_size ON files(root_id,size) WHERE status='active';
CREATE INDEX idx_files_folder_size ON files(folder_id,size) WHERE status='active';

INSERT INTO schema_migrations(version,name,applied_at) VALUES(54,'file_size_order',unixepoch());
COMMIT;
