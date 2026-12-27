BEGIN IMMEDIATE;

CREATE TABLE IF NOT EXISTS folder_metadata (
    folder_id INTEGER PRIMARY KEY REFERENCES folders(id) ON DELETE CASCADE,
    rating INTEGER CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5)),
    favorite INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
    note TEXT,
    links_json TEXT CHECK (
        links_json IS NULL
        OR (json_valid(links_json) AND json_type(links_json) = 'array')
    ),
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_folder_metadata_rating
    ON folder_metadata(rating) WHERE rating IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_folder_metadata_favorite
    ON folder_metadata(favorite) WHERE favorite = 1;

CREATE TABLE IF NOT EXISTS folder_tags (
    folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (folder_id, tag_id)
);

CREATE INDEX IF NOT EXISTS idx_folder_tags_tag_folder
    ON folder_tags(tag_id, folder_id);

CREATE TABLE IF NOT EXISTS sync_local_folder_identities (
    volume_identity BLOB NOT NULL,
    folder_identity BLOB NOT NULL,
    folder_uuid BLOB NOT NULL CHECK (length(folder_uuid) = 16),
    last_path TEXT NOT NULL,
    last_seen_at INTEGER NOT NULL,
    PRIMARY KEY (volume_identity, folder_identity),
    UNIQUE (folder_uuid)
);

INSERT INTO schema_migrations(version, name, applied_at)
VALUES (57, 'folder_metadata', unixepoch());

COMMIT;
