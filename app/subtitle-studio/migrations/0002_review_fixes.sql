-- Review fixes.

-- A Drive file name belongs to one job: two sermons must not overwrite each other's file.
-- (YouTube receipts are keyed by language and are not unique across jobs.)
CREATE UNIQUE INDEX deliveries_drive_key ON deliveries (key) WHERE kind = 'drive';

-- The runner whose disk holds this job's files (set when it claims 'fetching'). Later stages go
-- to it, or to any runner once it has not been seen for a while.
ALTER TABLE jobs ADD COLUMN home TEXT;
