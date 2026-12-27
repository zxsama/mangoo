BEGIN IMMEDIATE;

ALTER TABLE user_metadata
ADD COLUMN links_json TEXT CHECK(
    links_json IS NULL
    OR (json_valid(links_json) AND json_type(links_json) = 'array')
);

DROP INDEX IF EXISTS idx_files_global_name_id;
DROP INDEX IF EXISTS idx_files_root_status_name_id;
DROP INDEX IF EXISTS idx_files_folder_status_name_id;
DROP INDEX IF EXISTS idx_files_browse_root_name;
DROP INDEX IF EXISTS idx_files_browse_folder_name;
DROP INDEX IF EXISTS idx_files_browse_name;
DROP INDEX IF EXISTS idx_files_ext;
DROP INDEX IF EXISTS idx_folders_parent_status_name_id;

CREATE INDEX IF NOT EXISTS idx_sync_set_removals_observed_add
    ON sync_set_removals(observed_add_event_uuid);
CREATE INDEX IF NOT EXISTS idx_sync_location_supersedes_observed
    ON sync_location_supersedes(observed_revision_uuid);
CREATE INDEX IF NOT EXISTS idx_sync_tombstone_removals_observed
    ON sync_tombstone_removals(observed_token_uuid);
CREATE INDEX IF NOT EXISTS idx_asset_content_supersedes_observed
    ON asset_content_supersedes(observed_content_revision_uuid);
CREATE INDEX IF NOT EXISTS idx_sync_conflicts_entity_kind_open
    ON sync_conflicts(entity_uuid, conflict_kind) WHERE state = 'open';
CREATE INDEX IF NOT EXISTS idx_sync_outbox_segment
    ON sync_outbox(segment_uuid) WHERE segment_uuid IS NOT NULL;

CREATE VIRTUAL TABLE IF NOT EXISTS media_fts_trigram USING fts5(
    name,
    note,
    tags,
    tokenize = 'trigram',
    content = '',
    contentless_delete = 1
);

INSERT INTO media_fts_trigram(rowid, name, note, tags)
SELECT
    files.id,
    files.name,
    COALESCE(user_metadata.note, ''),
    COALESCE((
        SELECT GROUP_CONCAT(tags.name, ' ')
        FROM file_tags
        JOIN tags ON tags.id = file_tags.tag_id
        WHERE file_tags.file_id = files.id
    ), '')
FROM files
LEFT JOIN user_metadata ON user_metadata.file_id = files.id
WHERE files.status = 'active';

DROP TRIGGER IF EXISTS media_browse_delete;
CREATE TRIGGER media_browse_delete AFTER DELETE ON media
BEGIN
    UPDATE files SET browse_visible = 0, browse_kind = 0 WHERE id = OLD.file_id;
    DELETE FROM media_fts WHERE rowid = OLD.file_id;
    DELETE FROM media_fts_trigram WHERE rowid = OLD.file_id;
END;

INSERT INTO schema_migrations(version, name, applied_at)
VALUES (56, 'metadata_links_indexes_and_search', unixepoch());

COMMIT;
