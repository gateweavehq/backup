-- Signals queued for Track's source events. One row per source and kind, so a problem is one
-- signal and the next success clears it. The body names the source and step, never rows or secrets.
CREATE TABLE track_signal (
	key TEXT PRIMARY KEY,
	source TEXT NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('backup-failed', 'restore-test-failed', 'backup-late')),
	state TEXT NOT NULL CHECK (state IN ('open', 'cleared')),
	title TEXT NOT NULL,
	body TEXT,
	changed_at INTEGER NOT NULL,
	sent_at INTEGER,
	sending_until INTEGER,
	error TEXT
);

CREATE INDEX track_signal_unsent ON track_signal (changed_at) WHERE sent_at IS NULL;
