BEGIN IMMEDIATE;

-- Only pending thumbnails participate in the worker queues. Each index is
-- ordered for its own LIMIT query and drops rows as soon as they start.
CREATE INDEX idx_tasks_pending_thumb_foreground
  ON tasks(priority DESC, attempt_generation DESC, updated_at DESC, id DESC, file_id)
  WHERE kind = 'thumbnail' AND status = 'pending' AND priority > 0;
CREATE INDEX idx_tasks_pending_thumb_background
  ON tasks(priority DESC, created_at, id, file_id)
  WHERE kind = 'thumbnail' AND status = 'pending' AND priority <= 0;

INSERT INTO schema_migrations(version, name, applied_at) VALUES(45, 'thumbnail_worker_queues', unixepoch());
COMMIT;
