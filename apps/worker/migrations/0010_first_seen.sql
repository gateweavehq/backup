-- When each source and job was first seen, so that a new one isn't late before its first turn.
CREATE TABLE first_seen (
	name TEXT PRIMARY KEY,
	at INTEGER NOT NULL
);
