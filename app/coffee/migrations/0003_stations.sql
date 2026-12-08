-- v4: one coffee cart per location, each set up on its own iPad (functions/api: "A coffee cart...").
-- The single global station (STATION_PIN, meta, station_trusted) is gone; phone orders belong to a cart.
CREATE TABLE stations (
	id TEXT PRIMARY KEY,                -- 6 characters, in the QR poster's link: /order?at=<id>
	name TEXT NOT NULL,                 -- "Gold Coast"
	pin_hash TEXT NOT NULL,             -- PBKDF2 of the barista's 6-digit PIN
	pin_salt TEXT NOT NULL,
	token_hash TEXT NOT NULL UNIQUE,    -- SHA-256 of the secret token held by the cart's iPad
	open INTEGER NOT NULL DEFAULT 0,    -- phone orders switched on
	seen_at INTEGER NOT NULL DEFAULT 0, -- the iPad's last sync (ms); ordering closes 2 minutes after it stops
	menu TEXT,                          -- JSON, public/menu.js cleanMenu; NULL = the default menu
	created_at INTEGER NOT NULL,
	creator TEXT NOT NULL               -- hashed IP, for the new-carts-per-day limit
);
CREATE INDEX stations_creator ON stations (creator, created_at);

-- Phone orders from before carts existed belonged to no cart: they were a one-week hand-off, so let them go.
DELETE FROM orders;
ALTER TABLE orders ADD COLUMN station TEXT;
CREATE INDEX orders_station ON orders (station, seq);

DROP TABLE pin_failures;
CREATE TABLE pin_failures (client TEXT NOT NULL, station TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX pin_failures_client ON pin_failures (client, at);
CREATE INDEX pin_failures_station ON pin_failures (station, at);

DROP TABLE station_trusted;
DROP TABLE meta;
