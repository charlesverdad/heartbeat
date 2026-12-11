-- Local delivery, local recordings and runner keys made on the website.
-- (DESIGN.md "Local output and the installer", decided by Charles; details by Sonnet-5.5.)

-- Who made the runner key and when (the setup page lists them).
ALTER TABLE runners ADD COLUMN created_at INTEGER;
ALTER TABLE runners ADD COLUMN created_by TEXT;

-- Folders the runner reports in its heartbeat, for the pages to name in plain words:
-- where finished videos are saved, and where recordings are picked up. Display only.
ALTER TABLE runners ADD COLUMN local_dir TEXT;
ALTER TABLE runners ADD COLUMN recordings_dir TEXT;
