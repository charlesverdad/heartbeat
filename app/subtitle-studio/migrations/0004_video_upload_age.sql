-- When a multipart upload was opened (ms). R2 aborts multipart uploads left open for 7 days, so a
-- row older than that no longer points at anything; startVideo opens a fresh one instead.
-- Rows from before this column read 0 and are treated as stale.
ALTER TABLE video_uploads ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
