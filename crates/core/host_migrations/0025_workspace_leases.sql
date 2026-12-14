BEGIN IMMEDIATE;

CREATE TABLE workspace_leases (
    session_id TEXT PRIMARY KEY,
    boot_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    plugin_id TEXT NOT NULL,
    lifecycle_epoch INTEGER NOT NULL,
    released_at INTEGER,
    outcomes_json TEXT,
    UNIQUE (owner_id, request_id),
    CHECK ((released_at IS NULL) = (outcomes_json IS NULL))
);
CREATE UNIQUE INDEX idx_workspace_lease_pending ON workspace_leases(plugin_id) WHERE released_at IS NULL;
CREATE INDEX idx_workspace_release_history ON workspace_leases(plugin_id, released_at DESC);

UPDATE host_meta SET schema_version=25 WHERE singleton=1;
COMMIT;
