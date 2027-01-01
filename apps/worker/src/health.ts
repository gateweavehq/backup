/**
 * Whether the backups, the morning check and the restore tests are happening, from the catalog
 * (docs/deploy.md, "Watching it from outside"). It names jobs only, never a source or an error.
 */
import { LATE_MS } from "./alerts";
import { firstSeen, jobRun, type SourceHistory, sourceHistories } from "./catalog";
import { testInterval } from "./restore-test";
import { parseSources } from "./sources";

export interface JobHealthEntry {
	name: "nightly-backup" | "morning-check" | "restore-test";
	ageMinutes: number;
	state: "ok" | "late" | "failed";
}

const MINUTE_MS = 60_000;
const DAY_MINUTES = 24 * 60;

/** The morning check is daily: a day and an hour without one is a check that didn't happen. */
const MORNING_LATE_MS = 25 * 60 * MINUTE_MS;

/** Late is twice the job's own interval, and a quarter of an hour. */
const lateAfter = (intervalMinutes: number) => (2 * intervalMinutes + 15) * MINUTE_MS;

const minutes = (ms: number) => Math.max(0, Math.floor(ms / MINUTE_MS));

function entry(
	name: JobHealthEntry["name"],
	age: number,
	failed: boolean,
	late: boolean,
): JobHealthEntry {
	return { name, ageMinutes: minutes(age), state: failed ? "failed" : late ? "late" : "ok" };
}

/**
 * Late while any source has no successful run in LATE_MS, counted for one that never had any from
 * when it first ran or was first seen; failed while one's newest run failed.
 */
function nightly(env: Env, sources: SourceHistory[], now: number): JobHealthEntry {
	let age = 0;
	let failed = false;
	let late = sources.length === 0;
	const copied = (env.COPY_TO?.trim() ?? "") !== "";
	for (const { newestRun, lastOk, firstRun: first, newestCopy, seen } of sources) {
		if (newestRun === "failed") failed = true;
		if (copied && newestCopy === "failed") failed = true;
		if ((lastOk ?? Math.min(first ?? seen, seen)) < now - LATE_MS) late = true;
		age = Math.max(age, now - (lastOk ?? first ?? now));
	}
	return entry("nightly-backup", age, failed, late);
}

async function morning(env: Env, now: number): Promise<JobHealthEntry> {
	const run = await jobRun(env.CATALOG, "morning-check");
	const since = run?.ranAt ?? (await firstSeen(env.CATALOG, "job:morning-check", now));
	return entry(
		"morning-check",
		run ? now - since : 0,
		run?.ok === 0,
		now - since > MORNING_LATE_MS,
	);
}

/**
 * A source's test runs every RESTORE_TEST_DAYS; one that never passed counts from its first run,
 * and one that never ran from when it was first seen.
 */
function restoreTests(env: Env, sources: SourceHistory[], now: number): JobHealthEntry {
	let age = 0;
	let failed = false;
	let days = 30;
	try {
		days = testInterval(env.RESTORE_TEST_DAYS);
	} catch {
		failed = true;
	}
	for (const { newestTest, testPassedAt, firstRun, seen } of sources) {
		if (newestTest === "failed") failed = true;
		age = Math.max(age, now - (testPassedAt ?? firstRun ?? seen));
	}
	const late = sources.length === 0 || age > lateAfter(days * DAY_MINUTES);
	return entry("restore-test", age, failed, late);
}

/** `{ok, jobs}` with 200, or 503 when a job isn't ok. An unreadable catalog answers no jobs. */
export async function jobsHealth(env: Env, now: number): Promise<Response> {
	let jobs: JobHealthEntry[] = [];
	try {
		const names = parseSources(env.SOURCES).map(({ name }) => name);
		const sources = await sourceHistories(env.CATALOG, names, now);
		jobs = [nightly(env, sources, now), await morning(env, now), restoreTests(env, sources, now)];
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
	}
	const ok = jobs.length > 0 && jobs.every((job) => job.state === "ok");
	return Response.json(
		{ ok, jobs },
		{ status: ok ? 200 : 503, headers: { "cache-control": "public, max-age=60" } },
	);
}
