BEGIN IMMEDIATE;

CREATE TABLE custom_thumbnails (
    file_id INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
    version TEXT NOT NULL CHECK(length(version) = 64),
    width INTEGER NOT NULL CHECK(width BETWEEN 1 AND 640),
    height INTEGER NOT NULL CHECK(height BETWEEN 1 AND 640),
    byte_size INTEGER NOT NULL CHECK(byte_size > 0 AND byte_size = length(data)),
    updated_at INTEGER NOT NULL,
    data BLOB NOT NULL
);

CREATE INDEX idx_custom_thumbnails_metadata
    ON custom_thumbnails(file_id, version, width, height, byte_size, updated_at);

INSERT INTO schema_migrations(version, name, applied_at) VALUES(52, 'custom_thumbnails', unixepoch());
COMMIT;
