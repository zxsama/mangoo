BEGIN IMMEDIATE;

-- Small originals do not need a grid thumbnail, even before any cache row exists.
CREATE INDEX idx_media_grid_small ON media(file_id)
WHERE metadata_status = 'ready' AND kind = 'image' AND width < 320 AND height < 320;

INSERT INTO schema_migrations(version, name, applied_at) VALUES(50, 'small_image_index', unixepoch());
COMMIT;
