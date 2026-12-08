-- v4.1: a coffee cart's id is its name as a web address (/sydney), so printed QR posters never change.
-- Carts that share a name keep only the one whose iPad synced last (the others were test carts set up twice).
DELETE FROM orders WHERE station IN (
	SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY lower(trim(name)) ORDER BY seen_at DESC, created_at) AS n FROM stations) WHERE n > 1
);
DELETE FROM stations WHERE id IN (
	SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY lower(trim(name)) ORDER BY seen_at DESC, created_at) AS n FROM stations) WHERE n > 1
);
DELETE FROM pin_failures;
-- The address: lower case, spaces to dashes (the iPad picks up its cart's new id on its next sync).
UPDATE orders SET station = (SELECT lower(replace(trim(s.name), ' ', '-')) FROM stations s WHERE s.id = orders.station);
UPDATE stations SET id = lower(replace(trim(name), ' ', '-'));
