BEGIN IMMEDIATE;

-- Project media classification onto the ordered file indexes. Non-media files
-- and formats other than images or videos belong to the same "other" filter.
DROP INDEX idx_files_browse_root_name;
DROP INDEX idx_files_browse_root_mtime;
DROP INDEX idx_files_browse_folder_name;
DROP INDEX idx_files_browse_folder_mtime;
DROP INDEX idx_files_browse_name;
DROP INDEX idx_files_browse_mtime;
DROP TRIGGER media_browse_insert;
DROP TRIGGER media_browse_delete;

ALTER TABLE files ADD COLUMN browse_kind INTEGER NOT NULL DEFAULT 0 CHECK(browse_kind IN (0,1,2));
UPDATE files SET browse_kind = CASE media.kind WHEN 'image' THEN 1 ELSE 2 END
FROM media WHERE files.id = media.file_id AND media.kind IN ('image','video');

CREATE TRIGGER media_browse_insert AFTER INSERT ON media
BEGIN
    UPDATE files SET browse_visible = 1,
        browse_kind = CASE NEW.kind WHEN 'image' THEN 1 WHEN 'video' THEN 2 ELSE 0 END
    WHERE id = NEW.file_id AND (browse_visible = 0 OR
        browse_kind <> CASE NEW.kind WHEN 'image' THEN 1 WHEN 'video' THEN 2 ELSE 0 END);
END;

CREATE TRIGGER media_browse_update AFTER UPDATE OF kind, file_id ON media
WHEN OLD.kind <> NEW.kind OR OLD.file_id <> NEW.file_id
BEGIN
    UPDATE files SET browse_visible = 0, browse_kind = 0 WHERE id = OLD.file_id AND OLD.file_id <> NEW.file_id;
    UPDATE files SET browse_visible = 1,
        browse_kind = CASE NEW.kind WHEN 'image' THEN 1 WHEN 'video' THEN 2 ELSE 0 END
    WHERE id = NEW.file_id;
END;

CREATE TRIGGER media_browse_delete AFTER DELETE ON media
BEGIN
    UPDATE files SET browse_visible = 0, browse_kind = 0 WHERE id = OLD.file_id;
    DELETE FROM media_fts WHERE rowid = OLD.file_id;
END;

-- The rowid is the final ascending tie breaker in each index.
CREATE INDEX idx_files_browse_root_name ON files(root_id, status, browse_kind, name);
CREATE INDEX idx_files_browse_root_mtime ON files(root_id, status, browse_kind, mtime);
CREATE INDEX idx_files_browse_folder_name ON files(folder_id, status, browse_kind, name);
CREATE INDEX idx_files_browse_folder_mtime ON files(folder_id, status, browse_kind, mtime);
CREATE INDEX idx_files_browse_name ON files(status, browse_kind, name, id, root_id);
CREATE INDEX idx_files_browse_mtime ON files(status, browse_kind, mtime, id, root_id);

-- Let the viewport retry extension-only header failures and empty poster
-- frames or failed temporary video outputs. Keep ready thumbnails and other failures.
DELETE FROM thumbs WHERE state = 'failed' AND (
    error LIKE '%image_crate dimensions:%' OR
    (error LIKE 'thumbnail decode failed: ffmpeg %' AND
        (error LIKE '%WebPAnimEncoderAssemble%' OR error LIKE '%Output file is empty%' OR
         error LIKE '%ffmpeg output open:%os error 2)%' OR
         error LIKE '%Could not open file%mangoo-video-thumbnail-%temp.webp%') AND
        EXISTS (SELECT 1 FROM files WHERE id = thumbs.file_id AND browse_kind = 2))
);
DELETE FROM preview_failures WHERE error LIKE '%image_crate dimensions:%';

INSERT INTO schema_migrations(version, name, applied_at) VALUES(48, 'file_kind_browsing', unixepoch());
COMMIT;
