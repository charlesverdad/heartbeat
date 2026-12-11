-- Subtitle Studio schema. Reviewed work (sentences, translations, edits) is kept for good:
-- a delivered sermon must be re-burnable years later without re-translating it.

CREATE TABLE jobs (
	id            TEXT PRIMARY KEY,           -- 128-bit random, hex
	title         TEXT NOT NULL,
	date          TEXT,                       -- service date, YYYY-MM-DD
	source_kind   TEXT NOT NULL,              -- drive | upload | youtube
	source_id     TEXT NOT NULL,
	state         TEXT NOT NULL,
	failed_stage  TEXT,
	error         TEXT,
	progress      REAL,                       -- 0..1 within the current machine stage
	created_by    TEXT NOT NULL,
	created_at    INTEGER NOT NULL,           -- ms
	updated_at    INTEGER NOT NULL,
	runner        TEXT,
	epoch         INTEGER NOT NULL DEFAULT 0, -- bumped on every claim; fences stale runners
	lease_until   INTEGER NOT NULL DEFAULT 0,
	duration      REAL,
	span_start    REAL,
	span_end      REAL,
	langs         TEXT,                       -- JSON ["fa","zh"]
	style         TEXT,                       -- JSON, see API.md
	rev           INTEGER NOT NULL DEFAULT 0, -- server-assigned edit revision
	render_rev    INTEGER,                    -- the revision the current render/delivery is of
	data          TEXT NOT NULL DEFAULT '{}'  -- JSON: span guess, QA summary, drive link, track ids
);
CREATE INDEX jobs_claim ON jobs (state, lease_until, created_at);
CREATE INDEX jobs_recent ON jobs (created_at);

CREATE TABLE sentences (
	job      TEXT NOT NULL,
	sid      TEXT NOT NULL,                   -- stable, assigned once by the runner
	idx      INTEGER NOT NULL,
	start    REAL NOT NULL,
	end      REAL NOT NULL,
	kind     TEXT NOT NULL,                   -- speech | song | halluc (ASR filler) | dropped (by a person)
	base     TEXT NOT NULL,                   -- what ASR heard, never changed
	text     TEXT NOT NULL,                   -- current English
	hash     TEXT NOT NULL,                   -- sha1(text)[:12]
	suggest  TEXT,                            -- JSON from the resolver/suspects
	rev      INTEGER NOT NULL DEFAULT 0,      -- job rev of the last English edit
	PRIMARY KEY (job, sid)
);

CREATE TABLE translations (
	job      TEXT NOT NULL,
	sid      TEXT NOT NULL,
	lang     TEXT NOT NULL,                   -- fa | zh
	text     TEXT NOT NULL,
	en_hash  TEXT NOT NULL,                   -- hash of the English it translates; stale if it differs
	source   TEXT NOT NULL,                   -- mt | human (human wins for the same en_hash)
	rev      INTEGER NOT NULL DEFAULT 0,
	hash     TEXT NOT NULL,
	PRIMARY KEY (job, sid, lang)
);

CREATE TABLE edits (                        -- audit log; the current values live in the tables above
	id        INTEGER PRIMARY KEY AUTOINCREMENT,
	job       TEXT NOT NULL,
	sid       TEXT NOT NULL,
	field     TEXT NOT NULL,
	text      TEXT NOT NULL,
	base_hash TEXT,
	rev       INTEGER NOT NULL,
	author    TEXT NOT NULL,
	at        INTEGER NOT NULL
);
CREATE INDEX edits_job ON edits (job, rev);

CREATE TABLE deliveries (
	job    TEXT NOT NULL,
	kind   TEXT NOT NULL,                     -- drive | yt
	lang   TEXT NOT NULL DEFAULT '',
	rev    INTEGER NOT NULL,
	key    TEXT NOT NULL,                     -- target name / track language
	state  TEXT NOT NULL,                     -- intent | done
	ref    TEXT,                              -- Drive path or file id, YouTube track id
	at     INTEGER NOT NULL,
	PRIMARY KEY (job, kind, lang, rev)
);

CREATE TABLE runners (
	name         TEXT PRIMARY KEY,
	token_hash   TEXT NOT NULL,               -- sha256 hex of the secret half of the token
	revoked      INTEGER NOT NULL DEFAULT 0,
	version      TEXT,
	git_commit   TEXT,
	busy_heavy   INTEGER NOT NULL DEFAULT 0,
	disk_free_gb REAL,
	last_seen    INTEGER
);

CREATE TABLE words (                        -- the church word list (names, terms)
	id        INTEGER PRIMARY KEY AUTOINCREMENT,
	from_text TEXT NOT NULL DEFAULT '',
	to_text   TEXT NOT NULL,
	added_by  TEXT NOT NULL,
	at        INTEGER NOT NULL,
	UNIQUE (from_text, to_text)
);

CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, at INTEGER NOT NULL);

CREATE TABLE uploads (
	job        TEXT PRIMARY KEY,
	upload_id  TEXT NOT NULL,
	r2_key     TEXT NOT NULL,
	size       INTEGER NOT NULL,
	done       INTEGER NOT NULL DEFAULT 0
);
