-- Phone orders only. Orders typed on the iPad never leave it (public/store.js); this table is the
-- hand-off from a customer's phone to the iPad, and carries the status back to the phone.
CREATE TABLE orders (
	seq INTEGER PRIMARY KEY AUTOINCREMENT, -- the iPad's sync cursor
	id TEXT NOT NULL UNIQUE,              -- random, unguessable: the phone's handle on its order
	name TEXT NOT NULL,
	items TEXT NOT NULL,                  -- JSON array, cleaned by public/menu.js cleanItem
	status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'making', 'ready', 'cancelled')),
	client TEXT NOT NULL,                 -- hashed IP, for the per-phone rate limit
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE INDEX orders_created ON orders (created_at);
CREATE INDEX orders_client ON orders (client, created_at);

-- Failed barista PIN tries, for a rate limit.
CREATE TABLE pin_failures (client TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX pin_failures_client ON pin_failures (client, at);

-- open: '1' while the barista has phone orders switched on. seen: when the iPad last synced (ms).
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO meta (key, value) VALUES ('open', '0'), ('seen', '0');
