-- Reclassify previously permanent oversized-image decode failures so startup
-- transient retry automatically regenerates thumbnails via the streaming PNG
-- downscaler and FFmpeg fallback without clearing existing thumbnail caches.
BEGIN IMMEDIATE;

UPDATE thumbs
SET failure_kind = 'transient'
WHERE state = 'failed'
  AND failure_kind = 'permanent'
  AND error LIKE '%source is too large to decode%';

DELETE FROM preview_failures
WHERE error LIKE '%source is too large to decode%';

INSERT INTO schema_migrations(version, name, applied_at)
VALUES (59, 'retry_oversized_thumbnail_failures', unixepoch());

COMMIT;
