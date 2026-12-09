-- Refresh-token sessions are no longer used. Keep historical migrations intact
-- and remove the table from databases that applied them.
DROP TABLE IF EXISTS refresh_tokens;
