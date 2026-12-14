BEGIN IMMEDIATE;

-- State polling and cache totals need the stored dimensions and length without
-- seeking past the compressed image on the overflow pages of each blob.
CREATE INDEX idx_thumb_blobs_metadata
  ON thumb_blobs(file_id, profile, byte_size, width, height, output_format);

INSERT INTO schema_migrations(version, name, applied_at) VALUES(46, 'thumbnail_metadata', unixepoch());
COMMIT;
