BEGIN IMMEDIATE;

ALTER TABLE media_manifests ADD COLUMN remote_index_pending INTEGER NOT NULL DEFAULT 0
    CHECK(remote_index_pending IN (0, 1));

UPDATE media_manifests SET remote_index_pending=1
    WHERE state='remote' AND manifest_pack_hash IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM media_packs p WHERE p.pack_hash=media_manifests.manifest_pack_hash);

CREATE INDEX idx_media_remote_index_pending ON media_manifests(updated_at, manifest_hash)
    WHERE remote_index_pending=1;

INSERT INTO schema_migrations(version, name, applied_at) VALUES(53, 'remote_media_index', unixepoch());
COMMIT;
