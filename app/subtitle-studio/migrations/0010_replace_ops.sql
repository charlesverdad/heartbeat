-- "Change it everywhere" as one operation that can be undone (0.5.2). Each edits row a replace wrote
-- carries the replace's op id; replaces says what it was. Rows from before this have op NULL: the
-- Worker recognises an old replace as English edits with the same (job, author, at), more than one.
ALTER TABLE edits ADD COLUMN op TEXT;
CREATE INDEX edits_op ON edits (job, op);

CREATE TABLE replaces (
	op        TEXT PRIMARY KEY,
	job       TEXT NOT NULL,
	find      TEXT NOT NULL,
	replace   TEXT NOT NULL,
	author    TEXT NOT NULL,
	at        INTEGER NOT NULL,   -- ms
	lines     INTEGER NOT NULL,
	undone_at INTEGER,
	undone_by TEXT
);
CREATE INDEX replaces_job ON replaces (job, at);
