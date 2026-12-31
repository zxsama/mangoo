CREATE TABLE IF NOT EXISTS root_excluded_directories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  root_id INTEGER NOT NULL REFERENCES roots(id) ON DELETE CASCADE,
  relative_path TEXT NOT NULL,
  normalized_path TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(root_id, normalized_path)
);

CREATE INDEX IF NOT EXISTS idx_root_excluded_directories_root
  ON root_excluded_directories(root_id, normalized_path);

INSERT INTO schema_migrations(version, name, applied_at)
VALUES (60, 'root_excluded_directories', unixepoch());
