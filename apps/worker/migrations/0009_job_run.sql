-- When each job last ran and whether all of it worked, for the health answer (docs/deploy.md).
CREATE TABLE job_run (
	name TEXT PRIMARY KEY,
	ran_at INTEGER NOT NULL,
	ok INTEGER NOT NULL
);
