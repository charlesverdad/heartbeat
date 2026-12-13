-- What the church computer is doing, in plain lines the job page shows ("Downloading: 45% of 1.2 GB").
-- The Worker keeps the last 50 per job (ACTIVITY_KEEP in src/store.mjs). Text: the 30-day purge deletes it.
CREATE TABLE job_activity (
	id     INTEGER PRIMARY KEY AUTOINCREMENT,
	job    TEXT NOT NULL,
	at     INTEGER NOT NULL,   -- ms
	stage  TEXT,
	text   TEXT NOT NULL
);
CREATE INDEX job_activity_job ON job_activity (job, id);
