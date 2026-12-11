-- Security review fixes: job and spend limits, idle expiry, low-disk reporting.
-- (DESIGN.md "Security review", limits decided by Opus 5.5.)

-- LLM tokens (input + output, every call: resolver, translation, retries) a job has used.
-- Persistent, so a runner restart or a retry cannot reset the budget.
ALTER TABLE jobs ADD COLUMN tokens_used INTEGER NOT NULL DEFAULT 0;

-- The runner says when its disk is under its reserve; the pages say so in plain words.
ALTER TABLE runners ADD COLUMN low_disk INTEGER NOT NULL DEFAULT 0;

-- One row per job ever started (by whom, when): the daily limits count these, so starting and
-- cancelling uploads over and over still counts. Rows older than two days are dropped.
CREATE TABLE job_starts (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	by TEXT NOT NULL,
	at INTEGER NOT NULL
);
CREATE INDEX job_starts_at ON job_starts (at);
INSERT INTO job_starts (by, at) SELECT created_by, created_at FROM jobs;

-- Finding unfinished jobs that have sat idle.
CREATE INDEX jobs_idle ON jobs (state, updated_at);
