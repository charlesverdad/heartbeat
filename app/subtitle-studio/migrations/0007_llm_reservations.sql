-- Security review (gpt-6-astra, GLM-5.2): the LLM budget is reserved before the paid call, so parallel
-- calls cannot all pass the check and overshoot. One row per call in flight: the worst-case tokens it
-- may cost. Settled (deleted, real usage charged) when the call ends; a row older than 5 minutes is
-- treated as settled at its full cost by the next call on the job, so a crashed Worker leaks nothing.
CREATE TABLE llm_reservations (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	job TEXT NOT NULL,
	tokens INTEGER NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX llm_reservations_job ON llm_reservations (job, created_at);
