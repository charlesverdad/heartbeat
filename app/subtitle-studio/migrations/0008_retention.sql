-- Privacy retention (DESIGN.md "Retention"; decided by Charles 2026-12-12: a finished job's text is
-- deleted 30 days after it is done; the details by Sonnet-5.5).

-- When the job's text was deleted (null = not purged). A purged job keeps only non-sensitive
-- metadata and refuses edits, restyles, retries and advances.
ALTER TABLE jobs ADD COLUMN purged_at INTEGER;

-- 1 from the moment the text goes until its R2 objects and upload bookkeeping are also gone,
-- so a purge that was cut short is finished by the next sweep.
ALTER TABLE jobs ADD COLUMN purge_pending INTEGER NOT NULL DEFAULT 0;

-- Finding finished jobs due for the purge, and purges left unfinished.
CREATE INDEX jobs_purge ON jobs (state, updated_at) WHERE purged_at IS NULL;
CREATE INDEX jobs_purge_pending ON jobs (purge_pending) WHERE purge_pending = 1;
