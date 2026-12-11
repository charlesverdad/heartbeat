-- R2 delivery: the finished burned video is stored in the service's own bucket (jobs/<id>/out/…).
-- Size and MD5 of a delivered file live on its receipt.
ALTER TABLE deliveries ADD COLUMN size INTEGER;
ALTER TABLE deliveries ADD COLUMN md5 TEXT;

-- What the runner says it can deliver to ("r2", "drive"), reported in its heartbeat. The page
-- shows Drive as a destination only while an online runner has it configured.
ALTER TABLE runners ADD COLUMN delivers TEXT;

-- A final video goes up as an R2 multipart upload, one row per (job, revision). R2 cannot list
-- the parts it holds, so each accepted part (with its MD5) is recorded here: a runner that
-- restarts mid-upload resumes instead of sending 2 GB again.
CREATE TABLE video_uploads (
	job       TEXT NOT NULL,
	rev       INTEGER NOT NULL,
	upload_id TEXT NOT NULL,
	r2_key    TEXT NOT NULL,
	size      INTEGER NOT NULL,
	md5       TEXT NOT NULL,                  -- of the whole file, as the runner computed it
	part_size INTEGER NOT NULL,
	PRIMARY KEY (job, rev)
);
CREATE TABLE video_parts (
	job   TEXT NOT NULL,
	rev   INTEGER NOT NULL,
	n     INTEGER NOT NULL,
	etag  TEXT NOT NULL,
	md5   TEXT NOT NULL,
	PRIMARY KEY (job, rev, n)
);
