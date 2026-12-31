BEGIN IMMEDIATE;

ALTER TABLE folder_file_counts ADD COLUMN total_size_bytes INTEGER NOT NULL DEFAULT 0;

UPDATE folder_file_counts AS c
SET total_size_bytes = s.total_size_bytes
FROM (
    SELECT root_id, folder_id, COALESCE(SUM(size), 0) AS total_size_bytes
    FROM files NOT INDEXED
    WHERE status = 'active'
    GROUP BY root_id, folder_id
) AS s
WHERE c.root_id = s.root_id AND c.folder_id = s.folder_id;

DROP TRIGGER files_count_insert;
DROP TRIGGER files_count_delete;
DROP TRIGGER files_count_move;
DROP TRIGGER files_count_media;

CREATE TRIGGER files_count_insert AFTER INSERT ON files
WHEN NEW.status = 'active'
BEGIN
    INSERT INTO folder_file_counts(
        root_id, folder_id, file_count, media_count, image_count, video_count, total_size_bytes
    )
    VALUES(
        NEW.root_id, NEW.folder_id, 1, NEW.browse_visible, NEW.browse_kind=1, NEW.browse_kind=2, NEW.size
    )
    ON CONFLICT(root_id, folder_id) DO UPDATE SET
        file_count = file_count + 1,
        media_count = media_count + excluded.media_count,
        image_count = image_count + excluded.image_count,
        video_count = video_count + excluded.video_count,
        total_size_bytes = total_size_bytes + excluded.total_size_bytes;
END;

CREATE TRIGGER files_count_delete AFTER DELETE ON files
WHEN OLD.status = 'active'
BEGIN
    UPDATE folder_file_counts
    SET file_count = MAX(0, file_count - 1),
        media_count = MAX(0, media_count - OLD.browse_visible),
        image_count = MAX(0, image_count - (OLD.browse_kind=1)),
        video_count = MAX(0, video_count - (OLD.browse_kind=2)),
        total_size_bytes = MAX(0, total_size_bytes - OLD.size)
    WHERE root_id = OLD.root_id AND folder_id = OLD.folder_id;
END;

CREATE TRIGGER files_count_move AFTER UPDATE OF root_id, folder_id, status ON files
WHEN OLD.root_id <> NEW.root_id OR OLD.folder_id <> NEW.folder_id OR OLD.status <> NEW.status
BEGIN
    UPDATE folder_file_counts
    SET file_count = MAX(0, file_count - 1),
        media_count = MAX(0, media_count - OLD.browse_visible),
        image_count = MAX(0, image_count - (OLD.browse_kind=1)),
        video_count = MAX(0, video_count - (OLD.browse_kind=2)),
        total_size_bytes = MAX(0, total_size_bytes - OLD.size)
    WHERE OLD.status = 'active' AND root_id = OLD.root_id AND folder_id = OLD.folder_id;
    INSERT INTO folder_file_counts(
        root_id, folder_id, file_count, media_count, image_count, video_count, total_size_bytes
    )
    SELECT NEW.root_id, NEW.folder_id, 1, NEW.browse_visible, NEW.browse_kind=1, NEW.browse_kind=2, NEW.size
    WHERE NEW.status = 'active'
    ON CONFLICT(root_id, folder_id) DO UPDATE SET
        file_count = file_count + 1,
        media_count = media_count + excluded.media_count,
        image_count = image_count + excluded.image_count,
        video_count = video_count + excluded.video_count,
        total_size_bytes = total_size_bytes + excluded.total_size_bytes;
END;

CREATE TRIGGER files_count_media AFTER UPDATE OF browse_visible, browse_kind ON files
WHEN (OLD.browse_visible <> NEW.browse_visible OR OLD.browse_kind <> NEW.browse_kind)
    AND OLD.status = 'active' AND NEW.status = 'active'
    AND OLD.root_id = NEW.root_id AND OLD.folder_id = NEW.folder_id
BEGIN
    UPDATE folder_file_counts
    SET media_count = MAX(0, media_count + NEW.browse_visible - OLD.browse_visible),
        image_count = MAX(0, image_count + (NEW.browse_kind=1) - (OLD.browse_kind=1)),
        video_count = MAX(0, video_count + (NEW.browse_kind=2) - (OLD.browse_kind=2))
    WHERE root_id = NEW.root_id AND folder_id = NEW.folder_id;
END;

CREATE TRIGGER files_count_size AFTER UPDATE OF size ON files
WHEN OLD.size <> NEW.size
    AND OLD.status = 'active' AND NEW.status = 'active'
    AND OLD.root_id = NEW.root_id AND OLD.folder_id = NEW.folder_id
BEGIN
    UPDATE folder_file_counts
    SET total_size_bytes = MAX(0, total_size_bytes + NEW.size - OLD.size)
    WHERE root_id = NEW.root_id AND folder_id = NEW.folder_id;
END;

CREATE INDEX IF NOT EXISTS idx_notification_operation_heads_dirty
    ON notification_operation_heads(dirty, last_outbox_at, updated_at)
    WHERE dirty = 1;

CREATE INDEX IF NOT EXISTS idx_files_root_active_scan_seen
    ON files(root_id, scan_seen_at)
    WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_folders_root_active_scan_seen
    ON folders(root_id, scan_seen_at)
    WHERE status = 'active';

INSERT INTO schema_migrations(version, name, applied_at)
VALUES (61, 'scan_stats_and_notification_indexes', unixepoch());

COMMIT;
