BEGIN IMMEDIATE;

-- Direct counts keep a file mutation local to its folder. Subtrees sum these
-- rows over the active directory hierarchy in the same catalog snapshot.
CREATE TABLE folder_file_counts (
    root_id INTEGER NOT NULL REFERENCES roots(id) ON DELETE CASCADE,
    folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
    file_count INTEGER NOT NULL CHECK(file_count >= 0),
    media_count INTEGER NOT NULL CHECK(media_count BETWEEN 0 AND file_count),
    PRIMARY KEY (root_id, folder_id)
) WITHOUT ROWID;

INSERT INTO folder_file_counts(root_id, folder_id, file_count, media_count)
SELECT root_id, folder_id, COUNT(*), SUM(browse_visible)
FROM files WHERE status = 'active'
GROUP BY root_id, folder_id;

CREATE INDEX idx_folder_file_counts_folder ON folder_file_counts(folder_id);

CREATE TRIGGER files_count_insert AFTER INSERT ON files
WHEN NEW.status = 'active'
BEGIN
    INSERT INTO folder_file_counts VALUES(NEW.root_id, NEW.folder_id, 1, NEW.browse_visible)
    ON CONFLICT(root_id, folder_id) DO UPDATE SET
        file_count = file_count + 1, media_count = media_count + NEW.browse_visible;
END;

CREATE TRIGGER files_count_delete AFTER DELETE ON files
WHEN OLD.status = 'active'
BEGIN
    UPDATE folder_file_counts SET file_count = file_count - 1, media_count = media_count - OLD.browse_visible
    WHERE root_id = OLD.root_id AND folder_id = OLD.folder_id;
END;

CREATE TRIGGER files_count_move AFTER UPDATE OF root_id, folder_id, status ON files
WHEN OLD.root_id <> NEW.root_id OR OLD.folder_id <> NEW.folder_id OR OLD.status <> NEW.status
BEGIN
    UPDATE folder_file_counts SET file_count = file_count - 1, media_count = media_count - OLD.browse_visible
    WHERE OLD.status = 'active' AND root_id = OLD.root_id AND folder_id = OLD.folder_id;
    INSERT INTO folder_file_counts
    SELECT NEW.root_id, NEW.folder_id, 1, NEW.browse_visible WHERE NEW.status = 'active'
    ON CONFLICT(root_id, folder_id) DO UPDATE SET
        file_count = file_count + 1, media_count = media_count + NEW.browse_visible;
END;

CREATE TRIGGER files_count_media AFTER UPDATE OF browse_visible ON files
WHEN OLD.browse_visible <> NEW.browse_visible AND OLD.status = 'active' AND NEW.status = 'active'
    AND OLD.root_id = NEW.root_id AND OLD.folder_id = NEW.folder_id
BEGIN
    UPDATE folder_file_counts SET media_count = media_count + NEW.browse_visible - OLD.browse_visible
    WHERE root_id = NEW.root_id AND folder_id = NEW.folder_id;
END;

INSERT INTO schema_migrations(version, name, applied_at) VALUES(44, 'folder_file_counts', unixepoch());
COMMIT;
