import type { SourceResult } from "./workflow";

/** How Backup reports into Track's sources and signals. All settings are optional. */
export interface TrackSettings {
	endpoint: string;
	key: string;
}

interface TrackEnv {
	CATALOG: D1Database;
	/** The source's events endpoint, such as https://track.example.com/api/events. */
	TRACK_EVENTS_URL?: string;
	/** The source key Track made for Backup (a secret). */
	TRACK_EVENTS_KEY?: string;
}

export class TrackConfigError extends Error {
	override name = "TrackConfigError";
}

const SOURCE_KEY = /^gws_[A-Za-z0-9_-]{43}$/;

/** Where events go, or undefined while neither setting is there. */
export function trackOf(env: TrackEnv): TrackSettings | undefined {
	const endpoint = env.TRACK_EVENTS_URL?.trim() ?? "";
	const key = env.TRACK_EVENTS_KEY?.trim() ?? "";
	if (!endpoint && !key) return undefined;
	if (!endpoint || !key) {
		throw new TrackConfigError("Track reporting needs TRACK_EVENTS_URL and TRACK_EVENTS_KEY.");
	}
	let parsed: URL;
	try {
		parsed = new URL(endpoint);
	} catch {
		throw new TrackConfigError("TRACK_EVENTS_URL isn't a URL.");
	}
	if (parsed.protocol !== "https:") throw new TrackConfigError("TRACK_EVENTS_URL is an https URL.");
	if (!parsed.pathname.endsWith("/api/events")) {
		throw new TrackConfigError("TRACK_EVENTS_URL is the source's /api/events endpoint.");
	}
	if (!SOURCE_KEY.test(key)) throw new TrackConfigError("TRACK_EVENTS_KEY isn't a source key.");
	return { endpoint: parsed.href, key };
}

export type TrackSignalKind = "backup-failed" | "restore-test-failed" | "backup-late";
export type TrackSignalState = "open" | "cleared";

export interface TrackSignal {
	key: string;
	source: string;
	kind: TrackSignalKind;
	state: TrackSignalState;
	title: string;
	body: string | null;
	changed_at: number;
	sent_at: number | null;
	error: string | null;
}

interface DesiredSignal {
	source: string;
	kind: TrackSignalKind;
	state: TrackSignalState;
	title: string;
	body?: string;
}

const ERROR_LENGTH = 1000;
const BODY_LENGTH = 4000;

function keyOf(kind: TrackSignalKind, source: string): string {
	return `${kind}:${source}`;
}

function iso(at: number): string {
	return new Date(at).toISOString();
}

async function existing(db: D1Database, keys: string[]): Promise<Map<string, TrackSignal>> {
	const found = new Map<string, TrackSignal>();
	for (const key of keys) {
		const row = await db
			.prepare("SELECT * FROM track_signal WHERE key = ?1")
			.bind(key)
			.first<TrackSignal>();
		if (row) found.set(key, row);
	}
	return found;
}

/**
 * Records the signals a result implies. A success writes nothing until its problem was open, so
 * setting reporting up on a healthy deployment does not fill Track with cleared signals.
 */
async function queueSignals(db: D1Database, desired: DesiredSignal[], at: number): Promise<number> {
	const keys = desired.map(({ kind, source }) => keyOf(kind, source));
	const known = await existing(db, keys);
	let queued = 0;
	for (const signal of desired) {
		const key = keyOf(signal.kind, signal.source);
		const before = known.get(key);
		if (signal.state === "cleared" && before?.state !== "open") continue;
		if (signal.state === "open" && before?.state === "open") continue;
		await db
			.prepare(
				`INSERT INTO track_signal (key, source, kind, state, title, body, changed_at)
				VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
				ON CONFLICT (key) DO UPDATE SET state = excluded.state, title = excluded.title,
				body = excluded.body, changed_at = excluded.changed_at, sent_at = NULL, error = NULL`,
			)
			.bind(
				key,
				signal.source,
				signal.kind,
				signal.state,
				signal.title,
				signal.body?.slice(0, BODY_LENGTH) ?? null,
				at,
			)
			.run();
		queued += 1;
	}
	return queued;
}

/** The backup and restore-test signals a run's results imply. */
export async function queueRunSignals(
	db: D1Database,
	results: SourceResult[],
	at: number,
): Promise<number> {
	const desired: DesiredSignal[] = [];
	for (const result of results) {
		const failed = result.status === "failed";
		desired.push({
			source: result.source,
			kind: "backup-failed",
			state: failed ? "open" : "cleared",
			title: failed ? `Backup of ${result.source} failed` : `Backup of ${result.source} succeeded`,
			body: failed
				? "The backup run failed. The catalog's run row has the error."
				: "A later backup succeeded.",
		});
		if (!failed) {
			desired.push({
				source: result.source,
				kind: "backup-late",
				state: "cleared",
				title: `Backup of ${result.source} is on time`,
				body: "A later backup succeeded.",
			});
		}
		if (result.test) {
			const testFailed = result.test === "failed";
			desired.push({
				source: result.source,
				kind: "restore-test-failed",
				state: testFailed ? "open" : "cleared",
				title: testFailed
					? `Restore test of ${result.source} failed`
					: `Restore test of ${result.source} passed`,
				body: testFailed
					? `Snapshot ${result.snapshot ?? "unknown"} was made, but restoring it failed. The catalog's restore_test row has the error.`
					: "A later restore test passed.",
			});
		}
	}
	return queueSignals(db, desired, at);
}

/** The late-backup signals the daily check's per-source states imply. */
export async function queueLateSignals(
	db: D1Database,
	states: { source: string; late: boolean; detail: string }[],
	at: number,
): Promise<number> {
	return queueSignals(
		db,
		states.map(({ source, late, detail }) => ({
			source,
			kind: "backup-late" as const,
			state: late ? ("open" as const) : ("cleared" as const),
			title: late ? `Backup of ${source} is late` : `Backup of ${source} is on time`,
			body: late ? detail : "A later backup started on time.",
		})),
		at,
	);
}

/** The rows waiting to go to Track, oldest first. */
export async function unsentTrackSignals(db: D1Database): Promise<TrackSignal[]> {
	const { results } = await db
		.prepare("SELECT * FROM track_signal WHERE sent_at IS NULL ORDER BY changed_at, key LIMIT 20")
		.all<TrackSignal>();
	return results;
}

/** The exact event body posted for a row. Nothing in it comes from a backed-up row or a secret. */
export function eventFor(row: TrackSignal): Record<string, unknown> {
	return {
		key: row.key,
		kind: "alert",
		state: row.state,
		sentAt: iso(row.changed_at),
		severity: row.kind === "backup-late" ? "medium" : "high",
		title: row.title,
		type: row.kind,
		subject: row.source,
		...(row.body ? { body: row.body } : {}),
	};
}

async function postEvent(
	settings: TrackSettings,
	row: TrackSignal,
	send: typeof fetch,
): Promise<void> {
	const response = await send(settings.endpoint, {
		method: "POST",
		headers: {
			authorization: `Bearer ${settings.key}`,
			"content-type": "application/json",
		},
		body: JSON.stringify(eventFor(row)),
		redirect: "manual",
		signal: AbortSignal.timeout(10_000),
	}).catch(() => undefined);
	if (!response) throw new Error("Track answered nothing.");
	if (!response.ok) throw new Error(`Track answered ${response.status}.`);
}

/** Sends what is queued, recording each failure without Track's answer or the key. Never throws. */
export async function sendTrackSignals(
	env: TrackEnv,
	send: typeof fetch = fetch,
): Promise<{ sent: number; failed: number }> {
	let settings: TrackSettings | undefined;
	try {
		settings = trackOf(env);
	} catch {
		return { sent: 0, failed: 0 };
	}
	if (!settings) return { sent: 0, failed: 0 };
	let sent = 0;
	let failed = 0;
	for (const row of await unsentTrackSignals(env.CATALOG)) {
		try {
			await postEvent(settings, row, send);
			await env.CATALOG.prepare("UPDATE track_signal SET sent_at = ?2, error = NULL WHERE key = ?1")
				.bind(row.key, Date.now())
				.run();
			sent += 1;
		} catch (error) {
			const message = error instanceof Error ? error.message : "Track wasn't reached.";
			await env.CATALOG.prepare(
				"UPDATE track_signal SET error = ?2 WHERE key = ?1 AND sent_at IS NULL",
			)
				.bind(row.key, message.slice(0, ERROR_LENGTH))
				.run();
			failed += 1;
		}
	}
	return { sent, failed };
}

/** Queue and send a run's signals when reporting is set up; unset or wrong settings change nothing. */
export async function reportRun(env: TrackEnv, results: SourceResult[]): Promise<void> {
	try {
		if (!trackOf(env)) return;
	} catch {
		return;
	}
	await queueRunSignals(env.CATALOG, results, Date.now());
	await sendTrackSignals(env);
}

/** Queue and send the daily check's late signals under the same rule. */
export async function reportLate(
	env: TrackEnv,
	states: { source: string; late: boolean; detail: string }[],
): Promise<void> {
	try {
		if (!trackOf(env)) return;
	} catch {
		return;
	}
	await queueLateSignals(env.CATALOG, states, Date.now());
	await sendTrackSignals(env);
}
