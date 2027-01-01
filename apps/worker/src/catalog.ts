/**
 * The catalog in D1 (migrations/). Every write here is safe to repeat, since a
 * Workflow step that wrote and then failed runs again.
 */

import type { Alert } from "./alerts";
import type { CopyResult } from "./copy";
import type { RestoreTestResult } from "./restore-test";

/** Long enough for any step; a run that dies frees its lock after its last renewal runs out. */
export const LEASE_MS = 12 * 60 * 60 * 1000;

const ERROR_LENGTH = 1000;

export async function startRun(
	db: D1Database,
	run: { id: string; instance: string; source: string; at: number },
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO run (id, instance, source, started_at, status) VALUES (?1, ?2, ?3, ?4, 'running')
			ON CONFLICT (id) DO NOTHING`,
		)
		.bind(run.id, run.instance, run.source, run.at)
		.run();
}

/** Takes the source's lock for `holder`, if nobody else holds it. Says whether it did. */
export async function takeLock(
	db: D1Database,
	source: string,
	holder: string,
	now: number,
): Promise<boolean> {
	const result = await db
		.prepare(
			`INSERT INTO lock (source, holder, until) VALUES (?1, ?2, ?3)
			ON CONFLICT (source) DO UPDATE SET holder = excluded.holder, until = excluded.until
			WHERE lock.holder = excluded.holder OR lock.until < ?4`,
		)
		.bind(source, holder, now + LEASE_MS, now)
		.run();
	return result.meta.changes > 0;
}

/** Pushes the holder's lease forward. False means the run no longer holds the lock. */
export async function renewLock(
	db: D1Database,
	source: string,
	holder: string,
	now: number,
): Promise<boolean> {
	const result = await db
		.prepare("UPDATE lock SET until = ?4 WHERE source = ?1 AND holder = ?2 AND until >= ?3")
		.bind(source, holder, now, now + LEASE_MS)
		.run();
	return result.meta.changes > 0;
}

export async function releaseLock(db: D1Database, source: string, holder: string): Promise<void> {
	await db.prepare("DELETE FROM lock WHERE source = ?1 AND holder = ?2").bind(source, holder).run();
}

export interface SnapshotRecord {
	source: string;
	name: string;
	created: string;
	tables: number;
	rows: number;
	/** How many objects it holds: an app's Durable Objects, or a bucket's. */
	objects?: number;
	size: number;
	newBytes: number;
	empty: string[];
}

export async function recordSnapshot(
	db: D1Database,
	runId: string,
	snapshot: SnapshotRecord,
): Promise<void> {
	await db.batch([
		db
			.prepare(
				`INSERT INTO snapshot (source, name, created_at, table_count, row_count, object_count, size,
				empty) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT (source, name) DO NOTHING`,
			)
			.bind(
				snapshot.source,
				snapshot.name,
				Date.parse(snapshot.created),
				snapshot.tables,
				snapshot.rows,
				snapshot.objects ?? null,
				snapshot.size,
				JSON.stringify(snapshot.empty),
			),
		db
			.prepare(
				`UPDATE run SET snapshot = ?2, table_count = ?3, row_count = ?4, object_count = ?5,
				size = ?6, new_bytes = ?7 WHERE id = ?1`,
			)
			.bind(
				runId,
				snapshot.name,
				snapshot.tables,
				snapshot.rows,
				snapshot.objects ?? null,
				snapshot.size,
				snapshot.newBytes,
			),
	]);
}

export async function finishRun(
	db: D1Database,
	run: {
		id: string;
		source: string;
		at: number;
		/** Snapshot names the vault still holds after the prune. */
		remaining: string[];
		heldSnapshots: number;
		deleted: number;
		held: number;
	},
	lockHolder: string,
): Promise<"finished" | "completed" | "lost"> {
	// A retried prune may have forgotten a manifest before it failed. Reconcile from what the vault
	// still holds rather than trusting the attempt's list, which the retry can no longer reconstruct.
	const open = await db
		.prepare("SELECT name FROM snapshot WHERE source = ?1 AND forgotten_at IS NULL")
		.bind(run.source)
		.all<{ name: string }>();
	const remaining = new Set(run.remaining);
	const forgotten = open.results.map(({ name }) => name).filter((name) => !remaining.has(name));
	// The step may be replayed after this batch commits but before the Workflow records it. Every
	// write carries the same guard: the run is still pending, and this holder's lease is current.
	// A replay after completion, or after another run took the source, therefore changes nothing.
	const current = `EXISTS (
		SELECT 1 FROM run, lock
		WHERE run.id = ?4 AND run.status = 'running'
			AND lock.source = ?5 AND lock.holder = ?6 AND lock.until >= ?7
	)`;
	const written = await db.batch([
		...forgotten.map((name) =>
			db
				.prepare(
					`UPDATE snapshot SET forgotten_at = ?3
					WHERE source = ?1 AND name = ?2 AND forgotten_at IS NULL AND ${current}`,
				)
				.bind(run.source, name, run.at, run.id, run.source, lockHolder, run.at),
		),
		db
			.prepare(
				`UPDATE run SET status = 'ok', finished_at = ?2, forgotten = ?3, held_snapshots = ?4,
				deleted_chunks = ?5, held_chunks = ?6
				WHERE id = ?1 AND status = 'running' AND EXISTS (
					SELECT 1 FROM lock WHERE source = ?7 AND holder = ?8 AND until >= ?2
				)`,
			)
			.bind(
				run.id,
				run.at,
				forgotten.length,
				run.heldSnapshots,
				run.deleted,
				run.held,
				run.source,
				lockHolder,
			),
		db
			.prepare("DELETE FROM lock WHERE source = ?1 AND holder = ?2 AND until >= ?3")
			.bind(run.source, lockHolder, run.at),
	]);
	const finished = written[forgotten.length]?.meta.changes === 1;
	if (finished) return "finished";
	const state = await db
		.prepare("SELECT status FROM run WHERE id = ?1")
		.bind(run.id)
		.first("status");
	// A replay of a finish whose first attempt committed is done. One whose run is still pending
	// could not finish: its lease expired or another holder took it.
	return state === "running" ? "lost" : "completed";
}

export async function failRun(
	db: D1Database,
	run: { id: string; at: number; error: string },
): Promise<void> {
	await db
		.prepare(
			"UPDATE run SET status = 'failed', finished_at = ?2, error = ?3 WHERE id = ?1 AND status = 'running'",
		)
		.bind(run.id, run.at, run.error.slice(0, ERROR_LENGTH))
		.run();
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** What the catalog says of a run that was cut off. */
export const CUT_OFF = "The run stopped without saying how it ended.";

/**
 * Fails the runs that were cut off: still "running", started between `since` and `before`, and no
 * longer holding their source's lock. A run that holds it is left alone.
 */
export async function failStuckRuns(
	db: D1Database,
	{ now, since, before }: { now: number; since: number; before: number },
): Promise<void> {
	await db
		.prepare(
			`UPDATE run SET status = 'failed', finished_at = ?1,
				error = ?4
			WHERE status = 'running' AND started_at >= ?2 AND started_at < ?3 AND NOT EXISTS (
				SELECT 1 FROM lock
				WHERE lock.source = run.source AND lock.holder = run.instance AND lock.until >= ?1
			)`,
		)
		.bind(now, since, before, CUT_OFF)
		.run();
}

/**
 * Nightly runs reach a source's test a little earlier or later each night, so a test is due half a
 * day early rather than a night late.
 */
const DUE_EARLY_MS = 12 * 60 * 60 * 1000;

/** Whether the source's restore test is due: it has never passed, or not for `days` days. */
export async function testDue(
	db: D1Database,
	source: string,
	now: number,
	days: number,
): Promise<boolean> {
	const last = await db
		.prepare(
			"SELECT max(tested_at) AS at FROM restore_test WHERE source = ?1 AND status = 'passed'",
		)
		.bind(source)
		.first<number | null>("at");
	return last === null || last <= now - days * DAY_MS + DUE_EARLY_MS;
}

export async function recordTest(
	db: D1Database,
	runId: string,
	test: RestoreTestResult,
	at: number,
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO restore_test (run, source, snapshot, tested_at, status, table_count, row_count,
				object_count, size, error) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
				ON CONFLICT (run) DO NOTHING`,
		)
		.bind(
			runId,
			test.source,
			test.snapshot,
			at,
			test.passed ? "passed" : "failed",
			test.tables,
			test.rows,
			test.objects ?? null,
			test.size,
			test.error?.slice(0, ERROR_LENGTH) ?? null,
		)
		.run();
}

/** Keeps how a run's copy outside Cloudflare went, once per run. */
export async function recordCopy(
	db: D1Database,
	runId: string,
	copy: CopyResult,
	at: number,
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO copy (run, source, copied_at, status, object_count, size, snapshot_count,
				forgotten, held_snapshots, deleted_chunks, held_chunks, error)
				VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
				ON CONFLICT (run) DO NOTHING`,
		)
		.bind(
			runId,
			copy.source,
			at,
			copy.ok ? "ok" : "failed",
			copy.objects,
			copy.bytes,
			copy.prune?.snapshots ?? null,
			copy.prune?.forgotten ?? null,
			copy.prune?.heldSnapshots ?? null,
			copy.prune?.deleted ?? null,
			copy.prune?.held ?? null,
			copy.error?.slice(0, ERROR_LENGTH) ?? null,
		)
		.run();
}

/** Keeps an alert, once: a second one under the same key is the first sent again. */
export async function recordAlert(db: D1Database, alert: Alert, at: number): Promise<void> {
	await db
		.prepare(
			`INSERT INTO alert (key, made_at, subject, text, html) VALUES (?1, ?2, ?3, ?4, ?5)
			ON CONFLICT (key) DO UPDATE SET made_at = excluded.made_at, subject = excluded.subject,
				text = excluded.text, html = excluded.html, sent_to = NULL, sent_at = NULL, error = NULL
				WHERE alert.sent_to = 'superseded'`,
		)
		.bind(alert.key, at, alert.subject, alert.text, alert.html ?? null)
		.run();
}

/**
 * Claims an unsent alert until `until`, and says where it went already. Undefined when it has gone,
 * or another sender's claim hasn't run out yet.
 */
export async function claimAlert(
	db: D1Database,
	key: string,
	at: number,
	until: number,
): Promise<{ went: string[] } | undefined> {
	const row = await db
		.prepare(
			`UPDATE alert SET sending_until = ?3 WHERE key = ?1 AND sent_at IS NULL
			AND (sending_until IS NULL OR sending_until <= ?2) RETURNING sent_to`,
		)
		.bind(key, at, until)
		.first<{ sent_to: string | null }>();
	return row ? { went: row.sent_to ? row.sent_to.split(",") : [] } : undefined;
}

/** Notes the destinations an alert has reached so far, so a retry leaves them out. */
export async function noteAlertWent(db: D1Database, key: string, went: string[]): Promise<void> {
	await db.prepare("UPDATE alert SET sent_to = ?2 WHERE key = ?1").bind(key, went.join(",")).run();
}

/** Gives up a claim that is still the caller's, so the next try needn't wait for it to run out. */
export async function releaseAlert(db: D1Database, key: string, until: number): Promise<void> {
	await db
		.prepare("UPDATE alert SET sending_until = NULL WHERE key = ?1 AND sending_until = ?2")
		.bind(key, until)
		.run();
}

export async function alertSent(db: D1Database, key: string): Promise<boolean> {
	const at = await db
		.prepare("SELECT sent_at FROM alert WHERE key = ?1")
		.bind(key)
		.first<number | null>("sent_at");
	return at !== null;
}

/**
 * Lets an alert that never reached anyone go unsent for good, as what it said is no longer so. One
 * under the same key that is so again is made anew by `recordAlert`.
 */
export async function supersedeAlert(db: D1Database, key: string, at: number): Promise<void> {
	await db
		.prepare(
			`UPDATE alert SET sent_to = COALESCE(NULLIF(sent_to, ''), 'superseded'), sent_at = ?2,
				error = NULL WHERE key = ?1 AND sent_at IS NULL
				AND (sending_until IS NULL OR sending_until <= ?2)`,
		)
		.bind(key, at)
		.run();
}

/** Whether a run's alert is still on its way, or reached a destination. */
export async function runAlertStands(db: D1Database, instance: string): Promise<boolean> {
	const row = await db
		.prepare(
			`SELECT 1 FROM alert WHERE key = ?1
				AND (sent_at IS NULL OR sent_to NOT IN ('', 'superseded'))`,
		)
		.bind(`run:${instance}`)
		.first();
	return row !== null;
}

/**
 * What a run failed at, for the sources named (all when `names` is undefined): how many failures it
 * had, and how many of them nothing has run since to put right or to tell of anew.
 */
export async function runFailures(
	db: D1Database,
	instance: string,
	names: string[] | undefined,
): Promise<{ failures: number; current: number }> {
	const row = await db
		.prepare(
			`WITH failed (source, kind, at) AS (
				SELECT source, 'run', started_at FROM run WHERE instance = ?1 AND status = 'failed'
				UNION ALL
				SELECT t.source, 'test', t.tested_at FROM restore_test AS t JOIN run AS r ON r.id = t.run
					WHERE r.instance = ?1 AND t.status = 'failed'
				UNION ALL
				SELECT c.source, 'copy', c.copied_at FROM copy AS c JOIN run AS r ON r.id = c.run
					WHERE r.instance = ?1 AND c.status = 'failed'
			)
			SELECT count(*) AS failures, count(CASE WHEN
				(?2 IS NULL OR f.source IN (SELECT value FROM json_each(?2))) AND NOT CASE f.kind
				WHEN 'run' THEN EXISTS (SELECT 1 FROM run AS n
					WHERE n.source = f.source AND n.started_at > f.at AND n.status <> 'running')
				WHEN 'test' THEN EXISTS (SELECT 1 FROM restore_test AS n
					WHERE n.source = f.source AND n.tested_at > f.at)
				ELSE EXISTS (SELECT 1 FROM copy AS n WHERE n.source = f.source AND n.copied_at > f.at)
				END THEN 1 END) AS current
			FROM failed AS f`,
		)
		.bind(instance, names ? JSON.stringify(names) : null)
		.first<{ failures: number; current: number }>();
	return row ?? { failures: 0, current: 0 };
}

/** Notes where an alert went. */
export async function markAlertSent(
	db: D1Database,
	key: string,
	went: string[],
	at: number,
): Promise<void> {
	await db
		.prepare(
			"UPDATE alert SET sent_to = ?2, sent_at = ?3, sending_until = NULL, error = NULL WHERE key = ?1",
		)
		.bind(key, went.join(","), at)
		.run();
}

export async function markAlertFailed(db: D1Database, key: string, error: string): Promise<void> {
	await db
		.prepare("UPDATE alert SET error = ?2 WHERE key = ?1 AND sent_at IS NULL")
		.bind(key, error.slice(0, ERROR_LENGTH))
		.run();
}

/** The alerts that haven't gone, oldest first. */
export async function unsentAlerts(db: D1Database): Promise<Alert[]> {
	const { results } = await db
		.prepare(
			"SELECT key, subject, text, html FROM alert WHERE sent_at IS NULL ORDER BY made_at, key",
		)
		.all<Alert & { html: string | null }>();
	return results.map(({ html, ...alert }) => (html ? { ...alert, html } : alert));
}

/** The source's newest run: when it started and how it stands. Null if it has none. */
export async function newestRun(
	db: D1Database,
	source: string,
): Promise<{
	instance: string;
	startedAt: number;
	status: "running" | "ok" | "failed";
	error: string | null;
} | null> {
	return db
		.prepare(
			"SELECT instance, started_at AS startedAt, status, error FROM run WHERE source = ?1 ORDER BY started_at DESC, id DESC LIMIT 1",
		)
		.bind(source)
		.first();
}

/** When the source's newest successful run and its first run started; null where it has none. */
export async function runHistory(
	db: D1Database,
	source: string,
): Promise<{ lastOk: number | null; first: number | null }> {
	const row = await db
		.prepare(
			`SELECT max(CASE WHEN status = 'ok' THEN started_at END) AS lastOk, min(started_at) AS first
			FROM run WHERE source = ?1`,
		)
		.bind(source)
		.first<{ lastOk: number | null; first: number | null }>();
	return row ?? { lastOk: null, first: null };
}

/** Keeps when a job last ran, and whether all of it worked. */
export async function recordJobRun(
	db: D1Database,
	name: string,
	at: number,
	ok: boolean,
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO job_run (name, ran_at, ok) VALUES (?1, ?2, ?3)
			ON CONFLICT (name) DO UPDATE SET ran_at = excluded.ran_at, ok = excluded.ok`,
		)
		.bind(name, at, ok ? 1 : 0)
		.run();
}

export async function jobRun(
	db: D1Database,
	name: string,
): Promise<{ ranAt: number; ok: number } | null> {
	return db
		.prepare("SELECT ran_at AS ranAt, ok FROM job_run WHERE name = ?1")
		.bind(name)
		.first<{ ranAt: number; ok: number }>();
}

/**
 * When `name` (`source:<name>` or `job:<name>`) was first asked about, noting it now if never. 0,
 * which is long ago, when it isn't noted and can't be, so a catalog that takes no writes hides
 * nothing.
 */
export async function firstSeen(db: D1Database, name: string, now: number): Promise<number> {
	await db
		.prepare("INSERT INTO first_seen (name, at) VALUES (?1, ?2) ON CONFLICT (name) DO NOTHING")
		.bind(name, now)
		.run()
		.catch(() => {
			console.error("When something was first seen couldn't be written.");
		});
	const at = await db
		.prepare("SELECT at FROM first_seen WHERE name = ?1")
		.bind(name)
		.first<number>("at");
	return at ?? 0;
}

/** What the job health needs to know of one source. */
export interface SourceHistory {
	name: string;
	newestRun: "running" | "ok" | "failed" | null;
	lastOk: number | null;
	firstRun: number | null;
	newestTest: "passed" | "failed" | null;
	testPassedAt: number | null;
	newestCopy: "ok" | "failed" | null;
	/** As `firstSeen` answers. */
	seen: number;
}

/**
 * All sources' histories in two queries. Asked one source at a time, the health page took longer
 * with each source, until nothing waited for its answer.
 */
export async function sourceHistories(
	db: D1Database,
	names: string[],
	now: number,
): Promise<SourceHistory[]> {
	const list = JSON.stringify(names);
	await db
		.prepare(
			`INSERT INTO first_seen (name, at) SELECT 'source:' || value, ?2 FROM json_each(?1)
			WHERE true ON CONFLICT (name) DO NOTHING`,
		)
		.bind(list, now)
		.run()
		.catch(() => {
			console.error("When something was first seen couldn't be written.");
		});
	const { results } = await db
		.prepare(
			`SELECT value AS name,
			(SELECT status FROM run WHERE source = value ORDER BY started_at DESC, id DESC LIMIT 1) AS newestRun,
			(SELECT max(started_at) FROM run WHERE source = value AND status = 'ok') AS lastOk,
			(SELECT min(started_at) FROM run WHERE source = value) AS firstRun,
			(SELECT status FROM restore_test WHERE source = value ORDER BY tested_at DESC LIMIT 1) AS newestTest,
			(SELECT max(tested_at) FROM restore_test WHERE source = value AND status = 'passed') AS testPassedAt,
			(SELECT status FROM copy WHERE source = value ORDER BY copied_at DESC LIMIT 1) AS newestCopy,
			coalesce((SELECT at FROM first_seen WHERE first_seen.name = 'source:' || value), 0) AS seen
			FROM json_each(?1)`,
		)
		.bind(list)
		.all<SourceHistory>();
	return results;
}
