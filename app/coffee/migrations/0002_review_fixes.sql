-- PR #60 review (Codex):
-- client_key: the phone's idempotency key, so a retried POST after a dropped response can't make a second ticket.
-- device: hashed per-phone id, so phones sharing church Wi-Fi (one public IP) don't share the per-phone limit.
ALTER TABLE orders ADD COLUMN client_key TEXT;
ALTER TABLE orders ADD COLUMN device TEXT;
CREATE UNIQUE INDEX orders_client_key ON orders (client_key) WHERE client_key IS NOT NULL;
CREATE INDEX orders_device ON orders (device, created_at);

-- PIN attempts are now recorded before the comparison (one transactional batch), so concurrent guesses all count.
-- trusted: clients (hashed IP) that recently used the right PIN, i.e. the iPad. When guesses across all IPs pass
-- the station-wide budget, only trusted clients may still try, so rotating IPs can't search the PIN space
-- and can't lock the barista out either.
CREATE TABLE station_trusted (client TEXT PRIMARY KEY, at INTEGER NOT NULL);
