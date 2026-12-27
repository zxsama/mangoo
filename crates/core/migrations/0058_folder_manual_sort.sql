BEGIN IMMEDIATE;
CREATE TABLE directory_sort_rules_next (
    id INTEGER PRIMARY KEY,
    root_id INTEGER REFERENCES roots(id) ON DELETE CASCADE,
    folder_id INTEGER REFERENCES folders(id) ON DELETE CASCADE,
    sort_order TEXT NOT NULL CHECK(sort_order IN ('name_asc', 'name_desc', 'manual')),
    recursive INTEGER NOT NULL CHECK(recursive IN (0, 1)),
    CHECK((root_id IS NOT NULL) != (folder_id IS NOT NULL)),
    UNIQUE(root_id),
    UNIQUE(folder_id)
);
INSERT INTO directory_sort_rules_next(id, root_id, folder_id, sort_order, recursive)
SELECT id, root_id, folder_id, sort_order, recursive FROM directory_sort_rules;
DROP TABLE directory_sort_rules;
ALTER TABLE directory_sort_rules_next RENAME TO directory_sort_rules;
ALTER TABLE folders ADD COLUMN manual_sort_order INTEGER;
CREATE INDEX idx_folders_parent_status_manual_name_id
    ON folders(parent_id, status, manual_sort_order, name_sort_key, id);
INSERT INTO schema_migrations(version, name, applied_at)
VALUES (58, 'folder_manual_sort', unixepoch());
COMMIT;
