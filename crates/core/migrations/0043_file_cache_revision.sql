BEGIN IMMEDIATE;
ALTER TABLE files ADD COLUMN cache_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE files ADD COLUMN cache_file_key TEXT GENERATED ALWAYS AS (
    CASE WHEN cache_revision = 0 THEN file_key
         ELSE coalesce(file_key, 'file:' || id) || ':revision:' || cache_revision END
) VIRTUAL;
CREATE INDEX idx_sync_unpublished_asset ON sync_publication_intents(asset_uuid, event_uuid)
    WHERE event_uuid IS NULL;
INSERT INTO schema_migrations(version, name, applied_at) VALUES(43, 'file_cache_revision', unixepoch());
COMMIT;
