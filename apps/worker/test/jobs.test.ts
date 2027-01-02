import { introspectWorkflowInstance } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Repository, retainApart } from "@gateweave/backup-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkBackups, deliver, lateAlert, runAlert, sendAlert } from "../src/alerts";
import { R2Store } from "../src/bindings";
import { failRun, recordAlert } from "../src/catalog";
import { jobsHealth } from "../src/health";
import { queueLateSignals, queueRunSignals, sendTrackSignals } from "../src/track";

const HOUR = 60 * 60 * 1000;
const SECRET = btoa("a webhook secret for tests only.");

beforeEach(async () => {
	await env.CATALOG.batch(
		[
			"run",
			"snapshot",
			"lock",
			"restore_test",
			"alert",
			"copy",
			"track_signal",
			"job_run",
			"first_seen",
		].map((table) => env.CATALOG.prepare(`DELETE FROM ${table}`)),
	);
});

async function ran(source: string, ago: number, status: "running" | "ok" | "failed") {
	const at = Date.now() - ago;
	await env.CATALOG.prepare(
		"INSERT INTO run (id, instance, source, started_at, status) VALUES (?1, ?1, ?2, ?3, ?4)",
	)
		.bind(`${source}-${at}`, source, at, status)
		.run();
}

/** As if the source or job had first been seen this long ago. */
async function seen(name: string, ago: number) {
	await env.CATALOG.prepare("INSERT INTO first_seen (name, at) VALUES (?1, ?2)")
		.bind(name, Date.now() - ago)
		.run();
}

const only = (...names: string[]) =>
	({
		...env,
		COPY_TO: "",
		SOURCES: names.map((name) => ({ name, kind: "d1", binding: "SOURCE_DB" })),
	}) as unknown as Env;

function email(error?: Error & { code?: string }) {
	const sent: { subject: string }[] = [];
	const binding = {
		async send(message: { subject: string }) {
			if (error) throw error;
			sent.push(message);
		},
	} as unknown as SendEmail;
	return { binding, sent };
}

const posted = () => vi.fn(async () => new Response(null, { status: 204 }));

describe("the morning check", () => {
	it("tells of a newest run that failed", async () => {
		await ran("app", 6 * HOUR, "failed");
		expect((await lateAlert(only("app"), Date.now()))?.text).toContain("Failed");
	});

	it("tells of a source with no success in 26 hours, though a run started since", async () => {
		await ran("app", 30 * HOUR, "ok");
		await ran("app", 4 * HOUR, "running");
		expect((await lateAlert(only("app"), Date.now()))?.text).toContain(
			"No backup has succeeded since",
		);
	});

	it("tells of the same lateness again for each further week it lasts", async () => {
		await ran("app", 30 * HOUR, "ok");
		await seen("source:never", 30 * HOUR);
		const key = async (days: number) =>
			(await lateAlert(only("app", "never"), Date.now() + days * 24 * HOUR))?.key;
		const first = await key(0);
		expect(await key(6)).toBe(first);
		const second = await key(8);
		expect(second).not.toBe(first);
		expect(await key(13)).toBe(second);
		expect(await key(15)).not.toBe(second);
	});

	it("fails a run that was cut off, and leaves one that holds its lock", async () => {
		await ran("app", 13 * HOUR, "running");
		await ran("other", 6 * HOUR, "running");
		await ran("old", 72 * HOUR, "running");
		await env.CATALOG.prepare(
			"INSERT INTO lock (source, holder, until) SELECT source, instance, ?1 FROM run WHERE source = 'other'",
		)
			.bind(Date.now() + HOUR)
			.run();
		await checkBackups(only("app", "other"), Date.now(), posted()).catch(() => {});
		const { results } = await env.CATALOG.prepare(
			"SELECT source, status FROM run ORDER BY source",
		).all();
		expect(results).toEqual([
			{ source: "app", status: "failed" },
			{ source: "old", status: "running" },
			{ source: "other", status: "running" },
		]);
		// The check still calls it what it is, the next time too.
		expect((await lateAlert(only("app"), Date.now()))?.text).toContain("Stuck");
	});

	it("does not turn a run that ended into a failed one", async () => {
		await ran("app", HOUR, "ok");
		const run = await env.CATALOG.prepare("SELECT id FROM run").first<string>("id");
		await failRun(env.CATALOG, { id: run ?? "", at: Date.now(), error: "too late" });
		expect(await env.CATALOG.prepare("SELECT status FROM run").first("status")).toBe("ok");
	});

	it("says that the catalog can't be read, then throws", async () => {
		const { binding, sent } = email();
		const CATALOG = {
			prepare() {
				throw new Error("D1_ERROR: gone");
			},
		} as unknown as D1Database;
		const settings = {
			...only("app"),
			CATALOG,
			ALERT_FROM: "backup@example.com",
			ALERT_TO: "owner@example.com",
			EMAIL: binding,
		} as unknown as Env;
		await expect(checkBackups(settings, Date.now())).rejects.toThrow("D1_ERROR");
		expect(sent.map((message) => message.subject)).toEqual([
			"Gateweave Backup: the catalog can't be read",
		]);
	});
});

describe("two destinations", () => {
	const ALERT = { key: "run:two", subject: "s", text: "t" };

	it("post the webhook when the email fails", async () => {
		const send = posted();
		const error = Object.assign(new Error("no"), { code: "E_SENDER_NOT_VERIFIED" });
		const destinations = {
			email: { binding: email(error).binding, from: "a@example.com", to: ["b@example.com"] },
			webhook: { url: "https://hooks.example/", secret: new Uint8Array(32) },
		};
		await expect(deliver(ALERT, destinations, new Date(), send)).rejects.toThrow(
			"E_SENDER_NOT_VERIFIED",
		);
		expect(send).toHaveBeenCalledTimes(1);
	});

	it("keep the alert unsent when the webhook sends it on to a page", async () => {
		// As a real fetch does: the page's 200 is all a caller that follows the redirect sees.
		const send = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
			new Request(input, init).redirect === "manual"
				? new Response(null, { status: 302, headers: { location: "https://hooks.example/login" } })
				: new Response("Sign in"),
		);
		const settings = {
			...env,
			ALERT_WEBHOOK_URL: "https://hooks.example/",
			ALERT_WEBHOOK_SECRET: SECRET,
		} as unknown as Env;
		await recordAlert(env.CATALOG, ALERT, Date.now());
		await expect(sendAlert(settings, ALERT, Date.now, send)).rejects.toThrow(
			"The alert webhook answered 302.",
		);
		expect(await env.CATALOG.prepare("SELECT sent_to, sent_at FROM alert").first()).toEqual({
			sent_to: null,
			sent_at: null,
		});
	});

	it("send the email when the webhook's setting is wrong, and keep the alert unsent", async () => {
		const { binding, sent } = email();
		const settings = {
			...env,
			ALERT_FROM: "backup@example.com",
			ALERT_TO: "owner@example.com",
			ALERT_WEBHOOK_URL: "https://hooks.example/",
			ALERT_WEBHOOK_SECRET: btoa("short"),
			EMAIL: binding,
		} as unknown as Env;
		await recordAlert(env.CATALOG, ALERT, Date.now());
		await expect(sendAlert(settings, ALERT)).rejects.toThrow("ALERT_WEBHOOK_SECRET");
		expect(sent).toHaveLength(1);
		expect(await env.CATALOG.prepare("SELECT sent_to, sent_at FROM alert").first()).toEqual({
			sent_to: "email",
			sent_at: null,
		});
		// With the setting put right, only the webhook is left.
		const send = posted();
		await sendAlert({ ...settings, ALERT_WEBHOOK_SECRET: SECRET } as Env, ALERT, Date.now, send);
		expect([sent.length, send.mock.calls.length]).toEqual([1, 1]);
	});
});

async function runToEnd(
	id: string,
	sources: string[],
	change?: Parameters<Awaited<ReturnType<typeof introspectWorkflowInstance>>["modify"]>[0],
) {
	await using instance = await introspectWorkflowInstance(env.BACKUP, id);
	await instance.modify(async (m) => {
		await m.disableRetryDelays();
		await change?.(m);
	});
	await env.BACKUP.create({ id, params: { sources } });
	await instance.waitForStatus("errored");
	return {
		run: await env.CATALOG.prepare("SELECT status, snapshot, error FROM run WHERE instance = ?1")
			.bind(id)
			.first<{ status: string; snapshot: string | null; error: string }>(),
		test: await env.CATALOG.prepare("SELECT status FROM restore_test").first("status"),
	};
}

describe("a backup run", () => {
	it("keeps the other objects when one can't be backed up, and marks the snapshot", async () => {
		await env.APP_SEED.clear();
		await env.APP_SEED.add("good", ["CREATE TABLE t (x)", "INSERT INTO t VALUES (1)"]);
		await env.APP_SEED.add("not a file name", ["CREATE TABLE t (x)"]);
		const { run, test } = await runToEnd("partial", ["objects"]);

		expect(run?.status).toBe("failed");
		expect(run?.error).toContain("1 of 2 objects couldn't be backed up");
		expect(run?.error).toContain("not a file name");
		const repo = await Repository.open(new R2Store(env.VAULT, "objects/"), env.BACKUP_KEY);
		const manifest = await repo.manifest(run?.snapshot ?? "");
		expect(manifest.meta).toMatchObject({ objects: 1, missing: ["not a file name"] });
		expect(await repo.partialSnapshots(await repo.snapshots())).toEqual(new Set([run?.snapshot]));
		expect(test).toBe("passed");
	});

	it("tests the restore also when the prune fails", async () => {
		await env.SOURCE_DB.prepare("CREATE TABLE IF NOT EXISTS t (x)").run();
		const { run, test } = await runToEnd("unpruned", ["app"], async (m) => {
			await m.mockStepError({ name: "app: prune" }, new Error("The prune broke."));
		});
		expect(run?.error).toContain("was made, but then: The prune broke.");
		expect(test).toBe("passed");
	});
});

describe("retention", () => {
	const policy = { last: 1, daily: 2, weekly: 0, monthly: 0 };
	const day = (n: number) => `202611${String(n).padStart(2, "0")}T030000Z-00000000`;

	it("never gives a full snapshot's place to a partial one", () => {
		const names = [day(1), day(2), day(3), day(4)];
		const partial = new Set([day(3), day(4)]);
		expect(retainApart(names, partial, policy).keep).toEqual([day(4), day(3), day(2), day(1)]);
	});

	it("lets a partial one go once it is older than every full one kept", () => {
		const names = [day(1), day(2), day(3)];
		expect(retainApart(names, new Set([day(1)]), policy).forget).toEqual([day(1)]);
	});
});

describe("Track signals that keep failing", () => {
	it("don't hold back newer ones", async () => {
		const settings = {
			CATALOG: env.CATALOG,
			TRACK_EVENTS_URL: "https://track.example/api/events",
			TRACK_EVENTS_KEY: `gws_${"a".repeat(43)}`,
		};
		const late = (source: string) => ({ source, late: true, detail: "Late." });
		const old = Array.from({ length: 20 }, (_, i) => late(`old-${i}`));
		await queueLateSignals(env.CATALOG, old, 1000);
		await sendTrackSignals(settings, async () => new Response(null, { status: 400 }));
		await queueLateSignals(env.CATALOG, [late("new")], 2000);
		const send = vi.fn(async (_url: unknown, init?: RequestInit) => {
			const { subject } = JSON.parse(String(init?.body)) as { subject: string };
			return new Response(null, { status: subject === "new" ? 204 : 400 });
		});
		expect(await sendTrackSignals(settings, send as typeof fetch)).toMatchObject({ sent: 1 });
	});
});

describe("GET /health/jobs", () => {
	const answer = async (settings: Env) => {
		const response = await jobsHealth(settings, Date.now());
		const body = await response.json<{ ok: boolean; jobs: { name: string; state: string }[] }>();
		const states = Object.fromEntries(body.jobs.map((job) => [job.name, job.state]));
		return { status: response.status, ok: body.ok, states };
	};
	const tested = (source: string, status: "passed" | "failed", ago: number) =>
		env.CATALOG.prepare(
			`INSERT INTO restore_test (run, source, snapshot, tested_at, status, table_count, row_count, size)
			VALUES (?1, ?2, 'x', ?3, ?4, 0, 0, 0)`,
		)
			.bind(`${source}-${ago}`, source, Date.now() - ago, status)
			.run();

	it("is ok when every source succeeded, the check ran and the tests passed", async () => {
		await ran("app", 6 * HOUR, "ok");
		await tested("app", "passed", 6 * HOUR);
		const settings = {
			...only("app"),
			ALERT_WEBHOOK_URL: "https://hooks.example/",
			ALERT_WEBHOOK_SECRET: SECRET,
		} as unknown as Env;
		await checkBackups(settings, Date.now(), posted());
		expect(await answer(settings)).toEqual({
			status: 200,
			ok: true,
			states: { "nightly-backup": "ok", "morning-check": "ok", "restore-test": "ok" },
		});
	});

	it("says late and failed, naming jobs and no source", async () => {
		await ran("app", 30 * HOUR, "ok");
		await tested("app", "failed", 6 * HOUR);
		await seen("job:morning-check", 30 * HOUR);
		const late = await jobsHealth(only("app"), Date.now());
		expect(late.status).toBe(503);
		expect(late.headers.get("cache-control")).toBe("public, max-age=60");
		expect(late.headers.get("set-cookie")).toBeNull();
		expect(await late.clone().text()).not.toContain('"app"');
		expect((await answer(only("app"))).states).toEqual({
			"nightly-backup": "late",
			"morning-check": "late",
			"restore-test": "failed",
		});
		await ran("app", HOUR, "failed");
		expect((await answer(only("app"))).states["nightly-backup"]).toBe("failed");
	});

	it("says the morning check failed when an alert didn't go", async () => {
		const settings = { ...only("app"), ALERT_TO: "owner@example.com" } as unknown as Env;
		await ran("app", 30 * HOUR, "ok");
		await expect(checkBackups(settings, Date.now())).rejects.toThrow("Alerts weren't sent");
		expect((await answer(settings)).states["morning-check"]).toBe("failed");
	});

	it("is ok on a new install, before anything had its first turn", async () => {
		expect(await answer(only("app"))).toEqual({
			status: 200,
			ok: true,
			states: { "nightly-backup": "ok", "morning-check": "ok", "restore-test": "ok" },
		});
		expect(await lateAlert(only("app"), Date.now())).toBeUndefined();
	});

	it("doesn't call a source late when it was only just added", async () => {
		await ran("app", 6 * HOUR, "ok");
		expect((await answer(only("app", "new"))).states["nightly-backup"]).toBe("ok");
		expect(await lateAlert(only("app", "new"), Date.now())).toBeUndefined();
	});

	it("calls a source late when its first turn has passed without a run", async () => {
		await seen("source:app", 27 * HOUR);
		expect((await answer(only("app"))).states["nightly-backup"]).toBe("late");
		expect((await lateAlert(only("app"), Date.now()))?.text).toContain("Never ran");
	});

	it("says the morning check is late after a day without one", async () => {
		await env.CATALOG.prepare(
			"INSERT INTO job_run (name, ran_at, ok) VALUES ('morning-check', ?1, 1)",
		)
			.bind(Date.now() - 26 * HOUR)
			.run();
		expect((await answer(only("app"))).states["morning-check"]).toBe("late");
	});

	it("keeps trying an alert that never went, however old, and says so", async () => {
		const settings = { ...only("app"), ALERT_TO: "owner@example.com" } as unknown as Env;
		await recordAlert(
			env.CATALOG,
			{ key: "run:old", subject: "s", text: "t" },
			Date.now() - 4 * 24 * HOUR,
		);
		await expect(checkBackups(settings, Date.now())).rejects.toThrow("run:old");
		expect((await answer(settings)).states["morning-check"]).toBe("failed");
	});

	it("says the morning check failed when Track's settings are wrong", async () => {
		const settings = {
			...only("app"),
			TRACK_EVENTS_URL: "https://track.example/api/events",
		} as unknown as Env;
		await checkBackups(settings, Date.now());
		expect((await answer(settings)).states["morning-check"]).toBe("failed");
	});

	it("asks the catalog as often for many sources as for one", async () => {
		const asked = async (...names: string[]) => {
			const prepare = vi.spyOn(env.CATALOG, "prepare");
			await jobsHealth(only(...names), Date.now());
			const times = prepare.mock.calls.length;
			prepare.mockRestore();
			return times;
		};
		await seen("job:morning-check", HOUR);
		const many = Array.from({ length: 40 }, (_, index) => `source-${index}`);
		expect(await asked(...many)).toBe(await asked("one"));
	});

	it("answers 503 with no jobs when the catalog can't be read", async () => {
		const CATALOG = {
			prepare() {
				throw new Error("D1_ERROR");
			},
		} as unknown as D1Database;
		const response = await jobsHealth({ ...only("app"), CATALOG } as Env, Date.now());
		expect([response.status, await response.json()]).toEqual([503, { ok: false, jobs: [] }]);
	});

	it("is served by the JobHealth entrypoint alone", async () => {
		const health = await exports.JobHealth.fetch("https://backup.invalid/health/jobs");
		expect(health.headers.get("content-type")).toContain("application/json");
		expect((await exports.JobHealth.fetch("https://backup.invalid/")).status).toBe(404);
		expect((await exports.default.fetch("https://backup.invalid/health/jobs")).status).toBe(404);
	});
});

describe("Track signals of a source that is no longer configured", () => {
	it("are cleared by the daily check", async () => {
		const settings = {
			...env,
			SOURCES: [{ name: "app", kind: "d1", binding: "SOURCE_DB" }],
			TRACK_EVENTS_URL: "https://track.example/api/events",
			TRACK_EVENTS_KEY: `gws_${"a".repeat(43)}`,
		} as unknown as Env;
		await queueRunSignals(env.CATALOG, [{ source: "renamed", status: "failed" } as never], 1000);
		await queueRunSignals(env.CATALOG, [{ source: "app", status: "failed" } as never], 1000);
		vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
		try {
			await checkBackups(settings, Date.now(), async () => new Response(null, { status: 204 }));
		} finally {
			vi.unstubAllGlobals();
		}
		const { results } = await env.CATALOG.prepare(
			"SELECT key, state FROM track_signal WHERE key IN ('backup-failed:renamed', 'backup-failed:app') ORDER BY key",
		).all();
		expect(results).toEqual([
			{ key: "backup-failed:app", state: "open" },
			{ key: "backup-failed:renamed", state: "cleared" },
		]);
	});
});

describe("an alert is told once, and only while it is so", () => {
	const HOOK = { ALERT_WEBHOOK_URL: "https://hooks.example/", ALERT_WEBHOOK_SECRET: SECRET };
	const subjects = (send: ReturnType<typeof posted>) =>
		send.mock.calls.length === 0
			? Promise.resolve([] as string[])
			: Promise.all(
					(send.mock.calls as unknown as [Request][]).map(
						async ([request]) =>
							((await request.clone().json()) as { data: { subject: string } }).data.subject,
					),
				);
	const alert = (key: string) =>
		recordAlert(env.CATALOG, { key, subject: key, text: "t" }, Date.now());
	const settings = (more: object = HOOK) => ({ ...only("app"), ...more }) as unknown as Env;

	/** A run of "app" this long ago, under the instance its alert is keyed by. */
	const run = (instance: string, ago: number, status: "ok" | "failed") =>
		env.CATALOG.prepare(
			"INSERT INTO run (id, instance, source, started_at, status) VALUES (?1, ?1, 'app', ?2, ?3)",
		)
			.bind(instance, Date.now() - ago, status)
			.run();

	it("stays unsent with nowhere to send, and the job's health says so", async () => {
		await run("one", HOUR, "failed");
		await alert("run:one");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		await checkBackups(only("app"), Date.now());
		warn.mockRestore();
		expect(await env.CATALOG.prepare("SELECT sent_at FROM alert").first()).toEqual({
			sent_at: null,
		});
		const health = (await (await jobsHealth(only("app"), Date.now())).json()) as {
			jobs: { name: string; state: string }[];
		};
		expect(health.jobs.find(({ name }) => name === "morning-check")?.state).toBe("failed");

		const send = posted();
		await checkBackups(settings(), Date.now(), send);
		expect(await subjects(send)).toEqual(["run:one"]);
	});

	it("drops a failure that a later run put right, and an older late alert", async () => {
		await run("old", 20 * HOUR, "failed");
		await run("new", HOUR, "ok");
		await alert("run:old");
		await alert("late:app=Late@1");
		const send = posted();
		expect(await checkBackups(settings(), Date.now(), send)).toMatchObject({ sent: 0 });
		expect(send).not.toHaveBeenCalled();
	});

	it("tells one failed backup once, and not again as late", async () => {
		await run("one", 6 * HOUR, "failed");
		await alert("run:one");
		const send = posted();
		await checkBackups(settings(), Date.now(), send);
		await checkBackups(settings(), Date.now() + HOUR, send);
		expect(await subjects(send)).toEqual(["run:one"]);
	});

	it("keeps every warning that hasn't gone, also one whose run's failure was put right", async () => {
		const made = (source: string, more: object = {}) => ({
			source,
			status: "ok" as const,
			snapshot: "s",
			...more,
		});
		const shrunk = { warnings: ["It holds 1 rows, where an earlier one held 100."] };
		// Each a minute after the one before: a fast machine writes them all in one millisecond.
		let at = Date.now() - HOUR;
		const record = (instance: string, results: Parameters<typeof runAlert>[1]) => {
			at += 60_000;
			return recordAlert(env.CATALOG, runAlert(instance, results, true, new Date()), at);
		};
		await run("failed", 20 * HOUR, "failed");
		await run("later", HOUR, "ok");
		await record("failed", [{ source: "app", status: "failed" }, made("other", shrunk)]);
		await record("shrunk", [made("app", shrunk)]);
		await record("unverified", [made("app", { consistencyWarning: { kind: "d1" } })]);
		await record("plain", [made("app")]);
		await record("newest", [made("app")]);

		const send = posted();
		await checkBackups(settings(), Date.now(), send);
		const { results } = await env.CATALOG.prepare(
			"SELECT key FROM alert WHERE sent_to = 'superseded'",
		).all<{ key: string }>();
		expect(results).toEqual([{ key: "run:plain" }]);
		expect(send).toHaveBeenCalledTimes(4);
	});

	it("tells the same lateness once, not every day", async () => {
		await run("one", 30 * HOUR, "ok");
		const send = posted();
		await checkBackups(settings(), Date.now(), send);
		await checkBackups(settings(), Date.now() + 24 * HOUR, send);
		expect(send).toHaveBeenCalledTimes(1);
	});
});
