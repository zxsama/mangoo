BEGIN IMMEDIATE;

ALTER TABLE folder_file_counts ADD COLUMN image_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE folder_file_counts ADD COLUMN video_count INTEGER NOT NULL DEFAULT 0;

UPDATE folder_file_counts AS c SET image_count = s.images, video_count = s.videos
FROM (
    SELECT root_id, folder_id, SUM(browse_kind=1) AS images, SUM(browse_kind=2) AS videos
    FROM files NOT INDEXED
    WHERE status='active' AND browse_kind IN (1, 2)
    GROUP BY root_id, folder_id
) AS s
WHERE c.root_id=s.root_id AND c.folder_id=s.folder_id;

DROP TRIGGER files_count_insert;
DROP TRIGGER files_count_delete;
DROP TRIGGER files_count_move;
DROP TRIGGER files_count_media;

CREATE TRIGGER files_count_insert AFTER INSERT ON files
WHEN NEW.status = 'active'
BEGIN
    INSERT INTO folder_file_counts(root_id, folder_id, file_count, media_count, image_count, video_count)
    VALUES(NEW.root_id, NEW.folder_id, 1, NEW.browse_visible, NEW.browse_kind=1, NEW.browse_kind=2)
    ON CONFLICT(root_id, folder_id) DO UPDATE SET
        file_count = file_count + 1, media_count = media_count + excluded.media_count,
        image_count = image_count + excluded.image_count, video_count = video_count + excluded.video_count;
END;

CREATE TRIGGER files_count_delete AFTER DELETE ON files
WHEN OLD.status = 'active'
BEGIN
    UPDATE folder_file_counts SET file_count = file_count - 1, media_count = media_count - OLD.browse_visible,
        image_count = image_count - (OLD.browse_kind=1), video_count = video_count - (OLD.browse_kind=2)
    WHERE root_id = OLD.root_id AND folder_id = OLD.folder_id;
END;

CREATE TRIGGER files_count_move AFTER UPDATE OF root_id, folder_id, status ON files
WHEN OLD.root_id <> NEW.root_id OR OLD.folder_id <> NEW.folder_id OR OLD.status <> NEW.status
BEGIN
    UPDATE folder_file_counts SET file_count = file_count - 1, media_count = media_count - OLD.browse_visible,
        image_count = image_count - (OLD.browse_kind=1), video_count = video_count - (OLD.browse_kind=2)
    WHERE OLD.status = 'active' AND root_id = OLD.root_id AND folder_id = OLD.folder_id;
    INSERT INTO folder_file_counts(root_id, folder_id, file_count, media_count, image_count, video_count)
    SELECT NEW.root_id, NEW.folder_id, 1, NEW.browse_visible, NEW.browse_kind=1, NEW.browse_kind=2
    WHERE NEW.status = 'active'
    ON CONFLICT(root_id, folder_id) DO UPDATE SET
        file_count = file_count + 1, media_count = media_count + excluded.media_count,
        image_count = image_count + excluded.image_count, video_count = video_count + excluded.video_count;
END;

CREATE TRIGGER files_count_media AFTER UPDATE OF browse_visible, browse_kind ON files
WHEN (OLD.browse_visible <> NEW.browse_visible OR OLD.browse_kind <> NEW.browse_kind)
    AND OLD.status = 'active' AND NEW.status = 'active'
    AND OLD.root_id = NEW.root_id AND OLD.folder_id = NEW.folder_id
BEGIN
    UPDATE folder_file_counts SET media_count = media_count + NEW.browse_visible - OLD.browse_visible,
        image_count = image_count + (NEW.browse_kind=1) - (OLD.browse_kind=1),
        video_count = video_count + (NEW.browse_kind=2) - (OLD.browse_kind=2)
    WHERE root_id = NEW.root_id AND folder_id = NEW.folder_id;
END;

INSERT INTO schema_migrations(version, name, applied_at) VALUES(49, 'folder_kind_counts', unixepoch());
COMMIT;
