import {
	createScheduledController,
	introspectWorkflowInstance,
	runInDurableObject,
} from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import * as core from "@gateweave/backup-core";
import {
	type BucketObject,
	type ChunkerParams,
	concat,
	deriveKeys,
	dumpSqlite,
	fromHex,
	fromUtf8,
	generateMasterKey,
	joinLines,
	kvFile,
	ObjectHeldError,
	type ObjectStore,
	parseMasterKey,
	Repository,
	readBucketIndex,
	readKvIndex,
	restoreSql,
	seal,
	splitLines,
	toBase64Url,
	utf8,
	writeBucketIndex,
	writeKvIndex,
} from "@gateweave/backup-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import guide from "../../../docs/app-entrypoint.md?raw";
import worker from "../src";
import { when } from "../src/alert-message";
import * as alerting from "../src/alerts";
import {
	type Alert,
	checkBackups,
	deliver,
	destinationsOf,
	lateAlert,
	NO_DESTINATION,
	nowhereWarning,
	runAlert,
	sendAlert,
} from "../src/alerts";
import {
	type BackupService,
	d1Reader,
	describeObject,
	listObjects,
	ObjectGone,
	objectReader,
	R2Store,
} from "../src/bindings";
import {
	finishRun,
	LEASE_MS,
	recordAlert,
	releaseLock,
	renewLock,
	type SnapshotRecord,
	takeLock,
} from "../src/catalog";
import { CopyConfigError, copyNew, copyTarget, pruneCopy } from "../src/copy";
import { kvStepKeys, sealKvStep } from "../src/kv-steps";
import { testerFor, testInterval } from "../src/restore-test";
import {
	eventFor,
	queueLateSignals,
	queueRunSignals,
	reportRun,
	sendTrackSignals,
	type TrackSignal,
	trackOf,
} from "../src/track";
import type { BackupParams } from "../src/workflow";
import { type Backup as ExampleBackup, refusal } from "./example-app";
import exampleSource from "./example-app.ts?raw";

const PEOPLE = [
	"INSERT INTO person (id, email, note, big, avatar) VALUES (1, 'ada@example.com', 'first line\nsecond', 9007199254740993, X'00ff10')",
	"INSERT INTO person (id, email, note, big, avatar) VALUES (2, 'grace@example.com', 'Grüße, 🙂', NULL, NULL)",
	"INSERT INTO person (id, email, note, big, avatar) VALUES (3, 'linus@example.com', '', -1, X'')",
];

async function clear(db: D1Database) {
	const tables = await db
		.prepare(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'",
		)
		.all<{ name: string }>();
	// In one transaction with foreign keys checked at its end, so the order of the tables is no matter.
	// An FTS5 table's own tables go with it, hence IF EXISTS.
	await db.batch([
		db.prepare("PRAGMA defer_foreign_keys = on"),
		...tables.results.map(({ name }) => db.prepare(`DROP TABLE IF EXISTS "${name}"`)),
	]);
}

beforeEach(async () => {
	await clear(env.SOURCE_DB);
	await clear(env.RESTORE_DB);
	await env.CATALOG.batch([
		env.CATALOG.prepare("DELETE FROM run"),
		env.CATALOG.prepare("DELETE FROM snapshot"),
		env.CATALOG.prepare("DELETE FROM lock"),
		env.CATALOG.prepare("DELETE FROM restore_test"),
		env.CATALOG.prepare("DELETE FROM alert"),
		env.CATALOG.prepare("DELETE FROM copy"),
		env.CATALOG.prepare("DELETE FROM track_signal"),
		env.CATALOG.prepare("DELETE FROM job_run"),
		env.CATALOG.prepare("DELETE FROM first_seen"),
	]);
	await offsite("/__reset", "");
	for (const bucket of [env.VAULT, env.FILES]) {
		let listed = await bucket.list();
		while (listed.objects.length > 0) {
			await bucket.delete(listed.objects.map((o) => o.key));
			listed = await bucket.list();
		}
	}
	let keys = await env.CACHE.list();
	while (keys.keys.length > 0) {
		await Promise.all(keys.keys.map((key) => env.CACHE.delete(key.name)));
		keys = await env.CACHE.list();
	}
	await env.APP_SEED.clear();
	await env.SOURCE_DB.batch([
		env.SOURCE_DB.prepare(
			"CREATE TABLE person (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, note TEXT, big INTEGER, avatar BLOB)",
		),
		...PEOPLE.map((sql) => env.SOURCE_DB.prepare(sql)),
	]);
});

/**
 * Drives the stand-in for the bucket at another provider (test/s3-worker.js), which every fetch
 * reaches: a GET says what it holds and how many PUTs it took, a POST changes how it answers.
 */
async function offsite(path: string, body?: string): Promise<{ keys: string[]; puts: number }> {
	if (body === undefined) return (await fetch(`https://copy.test${path}`)).json();
	await fetch(`https://copy.test${path}`, { method: "POST", body });
	return { keys: [], puts: 0 };
}

/** A source's repository in the copy outside Cloudflare, as the Worker reaches it. */
function copyOf(source = "app"): ObjectStore {
	const target = copyTarget(env);
	if (!target) throw new Error("COPY_TO names no bucket.");
	return target.storeFor(source);
}

async function keysOf(store: ObjectStore): Promise<string[]> {
	const keys: string[] = [];
	for await (const key of store.list("")) keys.push(key);
	return keys.sort();
}

async function copies() {
	return (await env.CATALOG.prepare("SELECT * FROM copy ORDER BY copied_at, run").all()).results;
}

type Instance = Awaited<ReturnType<typeof introspectWorkflowInstance>>;
type Modifier = Parameters<Parameters<Instance["modify"]>[0]>[0];

/** Runs the Workflow to its end and says how it ended. */
async function backUp(
	id: string,
	params?: BackupParams,
	change?: (m: Modifier) => Promise<void>,
	inspect?: (instance: Instance) => Promise<void>,
) {
	await using instance = await introspectWorkflowInstance(env.BACKUP, id);
	await instance.modify(async (m) => {
		await m.disableRetryDelays();
		await change?.(m);
	});
	await env.BACKUP.create({ id, params });
	// The wait that loses the race is rejected when the instance is disposed.
	const ended = await Promise.race([
		instance.waitForStatus("complete").then(
			() => "complete" as const,
			() => new Promise<never>(() => {}),
		),
		instance.waitForStatus("errored").then(
			() => "errored" as const,
			() => new Promise<never>(() => {}),
		),
	]);
	if (ended === "complete") {
		await inspect?.(instance);
		return { ended, output: await instance.getOutput() };
	}
	return { ended, error: await instance.getError() };
}

/** The backup record a real snapshot in the repository would have produced. */
async function recordOf(repo: Repository, name: string): Promise<SnapshotRecord> {
	const manifest = await repo.manifest(name);
	const { tables, rows, empty } = manifest.meta;
	if (typeof tables !== "number" || typeof rows !== "number" || !Array.isArray(empty)) {
		throw new Error("The snapshot's manifest doesn't have a database's counts.");
	}
	return {
		source: "app",
		name,
		created: manifest.created,
		tables,
		rows,
		size: manifest.files.reduce((sum, file) => sum + file.size, 0),
		newBytes: 0,
		empty: empty.filter((table): table is string => typeof table === "string"),
	};
}

/** Runs an app backup, changes its lock after the lock step, and says how the run ended. */
async function backUpAfterLock(
	id: string,
	changeLock: () => Promise<void>,
	change?: (m: Modifier) => Promise<void>,
) {
	await using instance = await introspectWorkflowInstance(env.BACKUP, id);
	await instance.modify(async (m) => {
		await m.disableRetryDelays();
		await change?.(m);
	});
	await env.BACKUP.create({ id, params: { sources: ["app"] } });
	await instance.waitForStepResult({ name: "app: lock" });
	await changeLock();
	const ended = await Promise.race([
		instance.waitForStatus("complete").then(
			() => "complete" as const,
			() => new Promise<never>(() => {}),
		),
		instance.waitForStatus("errored").then(
			() => "errored" as const,
			() => new Promise<never>(() => {}),
		),
	]);
	if (ended === "complete") return { ended, output: await instance.getOutput() };
	return { ended, error: await instance.getError() };
}

async function repository(source = "app") {
	return Repository.open(new R2Store(env.VAULT, `${source}/`), env.BACKUP_KEY);
}

/**
 * Restores the snapshot's dump, or the one at `path`, into RESTORE_DB, as one batch, which rolls
 * back if any of it fails.
 */
async function restore(repo: Repository, name: string, path?: string) {
	const { files } = await repo.manifest(name);
	const file = path === undefined ? files[0] : files.find((entry) => entry.path === path);
	if (!file) throw new Error("The snapshot has no such file.");
	const lines = splitLines(fromUtf8(await repo.readWholeFile(file)));
	const statements = [...restoreSql(lines)];
	await env.RESTORE_DB.batch(statements.map((sql) => env.RESTORE_DB.prepare(sql)));
}

const PEOPLE_QUERY =
	"SELECT id, email, note, quote(big) AS big, hex(avatar) AS avatar FROM person ORDER BY id";

async function runs() {
	return (await env.CATALOG.prepare("SELECT * FROM run ORDER BY started_at, id").all()).results;
}

async function alerts() {
	return (await env.CATALOG.prepare("SELECT * FROM alert ORDER BY made_at, key").all()).results;
}

describe("a backup run", () => {
	it("keeps one manifest when its commit is tried again after the write", async () => {
		const original = R2Store.prototype.put;
		// Counted at the store: pruning would hide a second manifest from a later listing.
		let manifests = 0;
		using spy = vi.spyOn(R2Store.prototype, "put").mockImplementation(async function (
			this: R2Store,
			...args
		) {
			await original.apply(this, args);
			if (args[0].startsWith("snapshots/") && ++manifests === 1) {
				throw new Error("the answer was lost");
			}
		});
		const result = await backUp("once", { sources: ["app"] });
		expect(spy).toHaveBeenCalled();
		expect(result.ended).toBe("complete");
		expect(manifests).toBe(1);
		const names = await (await repository()).snapshots();
		expect(names).toHaveLength(1);
		expect(await runs()).toContainEqual(
			expect.objectContaining({ id: "once/app", status: "ok", snapshot: names[0] }),
		);
	});

	it("makes a snapshot that restores to the same rows", async () => {
		const result = await backUp("first", { sources: ["app"] });
		expect(result).toEqual({
			ended: "complete",
			output: [
				{
					source: "app",
					status: "ok",
					snapshot: expect.stringMatching(/^\d{8}T/),
					test: "passed",
					copy: "ok",
				},
			],
		});

		expect(await alerts()).toEqual([]);

		const repo = await repository();
		const [name] = await repo.snapshots();
		if (!name) throw new Error("No snapshot was made.");
		const manifest = await repo.manifest(name);
		expect(manifest.source).toEqual({ kind: "d1", name: "app" });
		expect(manifest.meta).toEqual({ tables: 1, rows: 3, empty: [] });

		await restore(repo, name);
		const original = await env.SOURCE_DB.prepare(PEOPLE_QUERY).all();
		const restored = await env.RESTORE_DB.prepare(PEOPLE_QUERY).all();
		expect(restored.results).toEqual(original.results);
		expect(restored.results[0]).toMatchObject({
			big: "9007199254740993",
			note: "first line\nsecond",
		});

		expect(await runs()).toEqual([
			expect.objectContaining({
				id: "first/app",
				status: "ok",
				snapshot: name,
				table_count: 1,
				row_count: 3,
				forgotten: 0,
				error: null,
			}),
		]);
		const snapshots = await env.CATALOG.prepare("SELECT * FROM snapshot").all();
		expect(snapshots.results).toEqual([
			expect.objectContaining({ source: "app", name, row_count: 3, forgotten_at: null }),
		]);
		expect((await env.CATALOG.prepare("SELECT * FROM lock").all()).results).toEqual([]);
	});

	it("says there is nothing to back up when SOURCES is empty, and still completes", async () => {
		const original = env.SOURCES;
		(env as { SOURCES: unknown }).SOURCES = [];
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const said = "Nothing to back up: this run had no sources. SOURCES lists them.";
			const result = await backUp("no-sources", undefined, undefined, async (instance) => {
				expect(await instance.waitForStepResult({ name: "sources: nothing to back up" })).toBe(
					said,
				);
			});
			expect(result).toEqual({ ended: "complete", output: [] });
			expect(warn).toHaveBeenCalledWith(said);
		} finally {
			warn.mockRestore();
			(env as { SOURCES: unknown }).SOURCES = original;
		}
	});

	it("alerts when SOURCES can't be read", async () => {
		const original = env.SOURCES;
		(env as { SOURCES: unknown }).SOURCES = "not json";
		let result: Awaited<ReturnType<typeof backUp>>;
		try {
			result = await backUp("bad-sources");
		} finally {
			(env as { SOURCES: unknown }).SOURCES = original;
		}
		expect(result.ended).toBe("errored");
		expect(result.error?.message).toContain("SOURCES can't be read: SOURCES is not JSON.");

		const [alert] = await alerts();
		expect(alert).toMatchObject({ key: "run:bad-sources", error: null });
		expect(alert?.subject).toBe("Gateweave Backup: the backup settings can't be read");
		expect(String(alert?.text)).toContain("SOURCES can't be read: SOURCES is not JSON.");
		expect(String(alert?.text)).toContain("No backup can start");
	});

	it("restores a row longer than D1 takes in one statement", async () => {
		await env.SOURCE_DB.batch([
			env.SOURCE_DB.prepare("CREATE TABLE page (id INTEGER PRIMARY KEY, body TEXT, data BLOB)"),
			env.SOURCE_DB.prepare("INSERT INTO page VALUES (1, ?1, ?2)").bind(
				`'quoted' ${"wiki 📚 ".repeat(25_000)}`,
				Uint8Array.from({ length: 120_000 }, (_, i) => i % 256),
			),
		]);
		const result = await backUp("long", { sources: ["app"] });
		expect(result).toMatchObject({ ended: "complete", output: [{ test: "passed" }] });

		const repo = await repository();
		const [name] = await repo.snapshots();
		await restore(repo, name ?? "");
		const page = "SELECT id, body, hex(data) AS data FROM page";
		expect((await env.RESTORE_DB.prepare(page).all()).results).toEqual(
			(await env.SOURCE_DB.prepare(page).all()).results,
		);
		expect((await env.RESTORE_DB.prepare(PEOPLE_QUERY).all()).results).toHaveLength(3);
	});

	it("leaves nothing readable in the bucket", async () => {
		await backUp("sealed", { sources: ["app"] });
		const listed = await env.VAULT.list({ prefix: "app/" });
		expect(listed.objects.length).toBeGreaterThan(2);
		for (const { key } of listed.objects) {
			const text = await (await env.VAULT.get(key))?.text();
			expect(text, key).not.toContain("example.com");
		}
	});

	it("keeps the day's newest snapshot, and lets go of what only an older one used", async () => {
		await backUp("one", { sources: ["app"] });
		const [first] = await (await repository()).snapshots();
		await env.SOURCE_DB.prepare("UPDATE person SET note = 'changed' WHERE id = 2").run();
		await backUp("two", { sources: ["app"] });

		const repo = await repository();
		const names = await repo.snapshots();
		expect(names).toHaveLength(1);
		expect(names[0]).not.toBe(first);
		await restore(repo, names[0] ?? "");
		const note = await env.RESTORE_DB.prepare("SELECT note FROM person WHERE id = 2").first("note");
		expect(note).toBe("changed");

		// The database fits in one chunk, so the first snapshot's chunk was its own.
		const [, second] = await runs();
		expect(second).toMatchObject({
			status: "ok",
			forgotten: 1,
			held_snapshots: 0,
			deleted_chunks: 1,
			held_chunks: 0,
		});
		const forgotten = await env.CATALOG.prepare("SELECT forgotten_at FROM snapshot WHERE name = ?1")
			.bind(first ?? "")
			.first("forgotten_at");
		expect(forgotten).toEqual(expect.any(Number));
	});

	it("maps only R2's lock refusal to a held object", async () => {
		const locked = new R2Store(
			{
				delete: async () => {
					throw new Error("delete failed: object is locked (10069)");
				},
			} as unknown as R2Bucket,
			"app/",
		);
		await expect(locked.delete("snapshots/one")).rejects.toBeInstanceOf(ObjectHeldError);

		const refused = new R2Store(
			{
				delete: async () => {
					throw new Error("delete failed: access denied");
				},
			} as unknown as R2Bucket,
			"app/",
		);
		await expect(refused.delete("snapshots/one")).rejects.toThrow("access denied");
	});

	it("counts deletions a documented bucket lock holds, without warning every night", async () => {
		await backUp("locked-one", { sources: ["app"] });
		const original = R2Store.prototype.delete;
		using spy = vi.spyOn(R2Store.prototype, "delete").mockImplementation(async function (
			this: R2Store,
			key,
		) {
			if (key.startsWith("snapshots/") || key.startsWith("data/")) {
				// docs/deploy.md recommends a 30-day lock; the default policy prunes inside it.
				throw new ObjectHeldError("The bucket lock keeps it.");
			}
			return original.call(this, key);
		});
		for (const id of ["locked-two", "locked-three", "locked-four"]) {
			await env.SOURCE_DB.prepare("UPDATE person SET note = 'changed again' WHERE id = 2").run();
			const result = await backUp(id, { sources: ["app"] });
			expect(result.ended).toBe("complete");
		}
		expect(spy).toHaveBeenCalled();
		expect(await runs()).toContainEqual(
			expect.objectContaining({
				id: "locked-four/app",
				status: "ok",
				held_snapshots: 3,
				held_chunks: 0,
			}),
		);
		expect(await alerts()).toEqual([]);
	});

	it("fails when a vault delete refusal is not a retention lock", async () => {
		await backUp("refused-one", { sources: ["app"] });
		const repo = await repository();
		const [first] = await repo.snapshots();
		await env.SOURCE_DB.prepare("UPDATE person SET note = 'changed' WHERE id = 2").run();
		const original = R2Store.prototype.delete;
		using spy = vi.spyOn(R2Store.prototype, "delete").mockImplementation(async function (
			this: R2Store,
			key,
		) {
			if (key.startsWith("snapshots/")) throw new Error("delete failed: access denied");
			return original.call(this, key);
		});
		const result = await backUp("refused-two", { sources: ["app"] });
		expect(spy).toHaveBeenCalled();
		expect(result.ended).toBe("errored");
		expect(await runs()).toContainEqual(
			expect.objectContaining({
				id: "refused-two/app",
				status: "failed",
				error: expect.stringContaining("access denied"),
			}),
		);
		expect(await repo.snapshots()).toContain(first);
		expect(
			await env.CATALOG.prepare("SELECT forgotten_at FROM snapshot WHERE name = ?1")
				.bind(first ?? "")
				.first("forgotten_at"),
		).toBeNull();
	});

	it("reconciles a snapshot forgotten before a prune step failed and retried", async () => {
		await backUp("retry-one", { sources: ["app"] });
		const [first] = await (await repository()).snapshots();
		await env.SOURCE_DB.prepare("UPDATE person SET note = 'changed' WHERE id = 2").run();
		const original = R2Store.prototype.delete;
		let calls = 0;
		using spy = vi.spyOn(R2Store.prototype, "delete").mockImplementation(async function (
			this: R2Store,
			key,
		) {
			calls++;
			if (calls === 2) throw new Error("transient delete failure");
			return original.call(this, key);
		});
		const result = await backUp("retry-two", { sources: ["app"] });
		expect(spy).toHaveBeenCalled();
		expect(result.ended).toBe("complete");
		expect(
			await env.CATALOG.prepare("SELECT forgotten_at FROM snapshot WHERE name = ?1")
				.bind(first ?? "")
				.first("forgotten_at"),
		).toEqual(expect.any(Number));
		expect(await runs()).toContainEqual(
			expect.objectContaining({ id: "retry-two/app", status: "ok", forgotten: 1 }),
		);
	});

	it("does not replay a finished prune over a newer snapshot", async () => {
		const db = env.CATALOG;
		const now = Date.now();
		await db.batch([
			db
				.prepare(
					"INSERT INTO run (id, instance, source, started_at, status) VALUES ('old/app', 'old', 'app', ?1, 'running')",
				)
				.bind(now),
			db
				.prepare("INSERT INTO lock (source, holder, until) VALUES ('app', 'old', ?1)")
				.bind(now + LEASE_MS),
			db
				.prepare(
					`INSERT INTO snapshot (source, name, created_at, table_count, row_count, size, empty)
				VALUES ('app', 'first', ?1, 1, 1, 1, '[]')`,
				)
				.bind(now),
		]);
		const finish = {
			id: "old/app",
			source: "app",
			at: now + 1000,
			remaining: [] as string[],
			heldSnapshots: 0,
			deleted: 2,
			held: 0,
		};
		await finishRun(db, finish, "old");
		const completed = await db
			.prepare(
				"SELECT status, finished_at, forgotten, deleted_chunks FROM run WHERE id = 'old/app'",
			)
			.first<{ status: string; finished_at: number; forgotten: number; deleted_chunks: number }>();
		expect(completed).toEqual({
			status: "ok",
			finished_at: finish.at,
			forgotten: 1,
			deleted_chunks: 2,
		});

		await db.batch([
			db
				.prepare("INSERT INTO lock (source, holder, until) VALUES ('app', 'new', ?1)")
				.bind(now + LEASE_MS),
			db
				.prepare(
					`INSERT INTO snapshot (source, name, created_at, table_count, row_count, size, empty)
				VALUES ('app', 'newer', ?1, 1, 1, 1, '[]')`,
				)
				.bind(now + 500),
		]);
		await expect(finishRun(db, { ...finish, at: finish.at + 1000 }, "old")).resolves.toBe(
			"completed",
		);

		expect(
			await db
				.prepare(
					"SELECT status, finished_at, forgotten, deleted_chunks FROM run WHERE id = 'old/app'",
				)
				.first(),
		).toEqual(completed);
		expect(
			await db
				.prepare("SELECT forgotten_at FROM snapshot WHERE source = 'app' AND name = 'newer'")
				.first("forgotten_at"),
		).toBeNull();
		expect(await db.prepare("SELECT holder FROM lock WHERE source = 'app'").first("holder")).toBe(
			"new",
		);
	});

	it("reports a pending finish whose lease is lost", async () => {
		const db = env.CATALOG;
		const now = Date.now();
		await db.batch([
			db
				.prepare(
					"INSERT INTO run (id, instance, source, started_at, status) VALUES ('lost/app', 'lost', 'app', ?1, 'running')",
				)
				.bind(now),
			db.prepare("INSERT INTO lock (source, holder, until) VALUES ('app', 'lost', 1)"),
			db
				.prepare(
					`INSERT INTO snapshot (source, name, created_at, table_count, row_count, size, empty)
				VALUES ('app', 'stays-live', ?1, 1, 1, 1, '[]')`,
				)
				.bind(now),
		]);
		const outcome = await finishRun(
			db,
			{
				id: "lost/app",
				source: "app",
				at: now + 1000,
				remaining: [],
				heldSnapshots: 0,
				deleted: 0,
				held: 0,
			},
			"lost",
		);
		expect(outcome).toBe("lost");
		expect(await db.prepare("SELECT status FROM run WHERE id = 'lost/app'").first("status")).toBe(
			"running",
		);
		expect(
			await db
				.prepare("SELECT forgotten_at FROM snapshot WHERE source = 'app' AND name = 'stays-live'")
				.first("forgotten_at"),
		).toBeNull();
	});

	it("backs up every source when none are named, and fails at the end if one did", async () => {
		const result = await backUp("all");
		expect(result.ended).toBe("errored");
		expect(result.error?.message).toContain("The backup of broken failed.");
		const [app, broken] = await runs().then((rows) =>
			[...rows].sort((a, b) => String(a.source).localeCompare(String(b.source))),
		);
		expect(app).toMatchObject({ source: "app", status: "ok" });
		expect(broken).toMatchObject({
			source: "broken",
			status: "failed",
			snapshot: null,
			error: "Source broken's binding VAULT isn't a D1 database.",
		});
		expect(await (await repository()).snapshots()).toHaveLength(1);

		// With nowhere to send it set up, the alert is kept, and noted as gone nowhere.
		const [alert] = await alerts();
		expect(alert).toEqual({
			key: "run:all",
			made_at: expect.any(Number),
			subject: "Gateweave Backup: the backup of broken failed",
			text: expect.any(String),
			html: expect.stringMatching(/^<!doctype html>/),
			sent_to: null,
			sent_at: null,
			error: null,
			sending_until: null,
		});
		expect(String(alert?.text).split("\n")).toEqual([
			"The backup of broken failed.",
			expect.stringMatching(/^Backup run · \d{1,2} [A-Z][a-z]{2} \d{4}, \d\d:\d\d UTC$/),
			"",
			"app       Backed up",
			expect.stringMatching(
				/^ {10}Snapshot \d{8}T\S+, restored and counted by a restore test, and copied outside Cloudflare\.$/,
			),
			"broken    Failed",
			"          The backup failed. The snapshots made before it stay.",
			"          Source broken's binding VAULT isn't a D1 database.",
			"objects   Backed up",
			expect.stringMatching(
				/^ {10}Snapshot \d{8}T\S+, restored and counted by a restore test, and copied outside Cloudflare\.$/,
			),
			"files     Backed up",
			expect.stringMatching(
				/^ {10}Snapshot \d{8}T\S+, restored and counted by a restore test, and copied outside Cloudflare\.$/,
			),
			"cache     Backed up",
			expect.stringMatching(
				/^ {10}Snapshot \d{8}T\S+, restored and counted by a restore test, and copied outside Cloudflare\.$/,
			),
			"",
			"The catalog's run, restore_test and copy tables have the details, under this run's id:",
			"  all",
			"",
			"--",
			expect.stringContaining("runs in your own Cloudflare account"),
			"",
		]);
	});

	it("fails a repository the key doesn't open, and leaves it as it was", async () => {
		const store = new R2Store(env.VAULT, "app/");
		await Repository.init(store, generateMasterKey());
		const before = await env.VAULT.list({ prefix: "app/" });

		const result = await backUp("wrong-key", { sources: ["app"] });
		expect(result.ended).toBe("errored");
		expect(await runs()).toEqual([
			expect.objectContaining({
				status: "failed",
				error: "app: That key doesn't open this repository.",
			}),
		]);
		const after = await env.VAULT.list({ prefix: "app/" });
		expect(after.objects.map((o) => o.key)).toEqual(before.objects.map((o) => o.key));
		expect((await env.CATALOG.prepare("SELECT * FROM lock").all()).results).toEqual([]);
	});

	it("leaves alone a source another run is backing up", async () => {
		const until = Date.now() + 3_600_000;
		await env.CATALOG.prepare(
			"INSERT INTO lock (source, holder, until) VALUES ('app', 'other', ?1)",
		)
			.bind(until)
			.run();
		const result = await backUp("second-in-line", { sources: ["app"] });
		expect(result.ended).toBe("errored");
		expect(await runs()).toEqual([
			expect.objectContaining({ status: "failed", error: "Another run is backing up app." }),
		]);
		expect(await env.CATALOG.prepare("SELECT holder, until FROM lock").first()).toEqual({
			holder: "other",
			until,
		});
		expect((await env.VAULT.list({ prefix: "app/" })).objects).toEqual([]);
	});

	it("gives a source's lock to one of two runs that ask at once, and again to the one that has it", async () => {
		// The lock is all that keeps two runs apart: the Workflow has no limit on its instances.
		const now = Date.now();
		const took = await Promise.all(
			["one", "two", "three"].map((holder) => takeLock(env.CATALOG, "app", holder, now)),
		);
		expect(took.filter(Boolean)).toHaveLength(1);
		const holder = ["one", "two", "three"][took.indexOf(true)] ?? "";
		expect((await env.CATALOG.prepare("SELECT holder FROM lock").all()).results).toEqual([
			{ holder },
		]);
		// A step that took it and is tried again still has it; nobody else gets it meanwhile.
		expect(await takeLock(env.CATALOG, "app", holder, now + 1000)).toBe(true);
		expect(await takeLock(env.CATALOG, "app", "four", now + 2000)).toBe(false);
		// Another source's lock is its own.
		expect(await takeLock(env.CATALOG, "objects", "four", now)).toBe(true);
		// Letting go of a lock one doesn't hold changes nothing; the holder's frees it.
		await releaseLock(env.CATALOG, "app", "four");
		expect(await takeLock(env.CATALOG, "app", "four", now + 3000)).toBe(false);
		await releaseLock(env.CATALOG, "app", holder);
		expect(await takeLock(env.CATALOG, "app", "four", now + 4000)).toBe(true);
	});

	it("keeps two runs started together apart, whichever comes first", async () => {
		const [first, second] = await Promise.all([
			backUp("by-hand", { sources: ["app"] }),
			backUp("nightly", { sources: ["app"] }),
		]);
		// Either one waited its turn without knowing it, or one found the lock held and left the
		// source alone. Nothing else may happen: every run that says ok made a snapshot of its own.
		const ended = await runs();
		expect(ended).toHaveLength(2);
		const ok = ended.filter((run) => run.status === "ok");
		expect(ok.length).toBeGreaterThan(0);
		for (const run of ended) {
			if (run.status !== "ok") {
				expect(run).toMatchObject({ status: "failed", error: "Another run is backing up app." });
			}
		}
		expect([first.ended, second.ended].filter((end) => end === "complete")).toHaveLength(ok.length);
		expect(await (await repository()).snapshots()).toHaveLength(ok.length);
		expect((await env.CATALOG.prepare("SELECT * FROM lock").all()).results).toEqual([]);
	});

	it("renews only the holder's unexpired lock", async () => {
		const now = Date.now();
		expect(await takeLock(env.CATALOG, "app", "holder", now)).toBe(true);
		expect(await renewLock(env.CATALOG, "app", "holder", now + 1000)).toBe(true);
		const renewed = await env.CATALOG.prepare("SELECT until FROM lock WHERE source = 'app'").first(
			"until",
		);
		expect(renewed).toBe(now + 1000 + LEASE_MS);

		expect(await renewLock(env.CATALOG, "app", "other", now + 2000)).toBe(false);
		expect(
			await env.CATALOG.prepare("SELECT until FROM lock WHERE source = 'app'").first("until"),
		).toBe(renewed);
		await env.CATALOG.prepare("UPDATE lock SET until = ?1 WHERE source = 'app'")
			.bind(now + 1999)
			.run();
		expect(await renewLock(env.CATALOG, "app", "holder", now + 2000)).toBe(false);
	});

	it("stops without pruning when another run takes the expired lock mid-run", async () => {
		const keys = Array.from({ length: 105 }, (_, i) => `lock/${String(i).padStart(3, "0")}`);
		for (const key of keys) await env.FILES.put(key, `first-${key}`);
		await backUp("before-lock-loss", { sources: ["files"] });
		const repo = await repository("files");
		const [first] = await repo.snapshots();
		if (!first) throw new Error("No first snapshot was made.");
		for (const key of keys) await env.FILES.put(key, `second-${key}`);

		await using instance = await introspectWorkflowInstance(env.BACKUP, "lock-lost");
		await instance.modify(async (m) => {
			await m.disableRetryDelays();
		});
		await env.BACKUP.create({ id: "lock-lost", params: { sources: ["files"] } });
		await instance.waitForStepResult({ name: "files: list 1" });
		await env.CATALOG.prepare(
			"UPDATE lock SET holder = 'manual', until = ?1 WHERE source = 'files'",
		)
			.bind(Date.now() + 3_600_000)
			.run();
		const ended = await Promise.race([
			instance.waitForStatus("complete").then(
				() => "complete" as const,
				() => new Promise<never>(() => {}),
			),
			instance.waitForStatus("errored").then(
				() => "errored" as const,
				() => new Promise<never>(() => {}),
			),
		]);

		expect(ended).toBe("errored");
		const row = await env.CATALOG.prepare(
			"SELECT status, error FROM run WHERE id = 'lock-lost/files'",
		).first();
		expect(row).toMatchObject({
			status: "failed",
			error: expect.stringContaining("Lost the lock"),
		});
		expect(await repo.snapshots()).toContain(first);
		const forgotten = await env.CATALOG.prepare(
			"SELECT forgotten_at FROM snapshot WHERE source = 'files' AND name = ?1",
		)
			.bind(first)
			.first("forgotten_at");
		expect(forgotten).toBeNull();
		expect(
			await env.CATALOG.prepare("SELECT holder FROM lock WHERE source = 'files'").first(),
		).toEqual({ holder: "manual" });
	});

	it("stops before prune when another holder takes the lock after commit", async () => {
		await backUp("before-prune-lock-loss", { sources: ["app"] });
		const repo = await repository();
		const [first] = await repo.snapshots();
		if (!first) throw new Error("No first snapshot was made.");
		await env.SOURCE_DB.prepare(
			"INSERT INTO person (id, email, note, big, avatar) VALUES (4, 'x@example.com', '', 0, X'')",
		).run();
		const donor = await backUp("prune-lock-fixture", { sources: ["app"] }, (m) =>
			m.mockStepResult(
				{ name: "app: prune" },
				{ remaining: [first], heldSnapshots: 0, deleted: 0, held: 0 },
			),
		);
		expect(donor.ended).toBe("complete");
		const snapshots = await repo.snapshots();
		const second = snapshots.find((name) => name !== first);
		if (!second) throw new Error("No second snapshot was made.");
		const made = await recordOf(repo, second);
		await env.CATALOG.prepare(
			"INSERT INTO lock (source, holder, until) VALUES ('app', 'manual', ?1)",
		)
			.bind(Date.now() + 3_600_000)
			.run();
		const result = await backUpAfterLock(
			"prune-lock-loss",
			async () => {
				await env.CATALOG.prepare("UPDATE lock SET holder = 'manual' WHERE source = 'app'").run();
			},
			async (m) => {
				await m.mockStepResult({ name: "app: lock" }, true);
				await m.mockStepResult({ name: "app: back up" }, made);
				await m.mockStepResult({ name: "app: test due" }, false);
				await m.mockStepResult({ name: "app: copy 1" }, { copied: 1, bytes: 1, done: true });
				await m.mockStepResult(
					{ name: "app: copy prune" },
					{ snapshots: 1, forgotten: 0, heldSnapshots: 0, deleted: 0, held: 0 },
				);
			},
		);

		expect(result.ended).toBe("errored");
		expect(await runs()).toContainEqual(
			expect.objectContaining({
				id: "prune-lock-loss/app",
				status: "failed",
				error: expect.stringContaining("Lost the lock"),
			}),
		);
		expect(await repo.snapshots()).toContain(first);
		expect(
			await env.CATALOG.prepare("SELECT forgotten_at FROM snapshot WHERE name = ?1")
				.bind(first)
				.first("forgotten_at"),
		).toBeNull();
		expect(
			await env.CATALOG.prepare("SELECT holder FROM lock WHERE source = 'app'").first(),
		).toEqual({ holder: "manual" });
	});

	it("fails the source when the lock is lost before the copy", async () => {
		await backUp("before-copy-lock-loss", { sources: ["app"] });
		await env.CATALOG.prepare("DELETE FROM lock").run();
		await env.CATALOG.prepare(
			"INSERT INTO lock (source, holder, until) VALUES ('app', 'manual', ?1)",
		)
			.bind(Date.now() + 3_600_000)
			.run();
		const made = {
			source: "app",
			name: "mocked-before-copy",
			created: new Date().toISOString(),
			tables: 1,
			rows: 3,
			size: 1,
			newBytes: 1,
			empty: [],
		};
		const result = await backUpAfterLock(
			"copy-lock-loss",
			async () => {
				await env.CATALOG.prepare("UPDATE lock SET holder = 'manual' WHERE source = 'app'").run();
			},
			async (m) => {
				await m.mockStepResult({ name: "app: lock" }, true);
				await m.mockStepResult({ name: "app: back up" }, made);
				await m.mockStepResult(
					{ name: "app: prune" },
					{ remaining: [made.name], heldSnapshots: 0, deleted: 0, held: 0 },
				);
				await m.mockStepResult({ name: "app: test due" }, false);
				await m.mockStepResult(
					{ name: "app: copy prune" },
					{ snapshots: 1, forgotten: 0, heldSnapshots: 0, deleted: 0, held: 0 },
				);
			},
		);

		expect(result.ended).toBe("errored");
		expect(await runs()).toContainEqual(
			expect.objectContaining({
				id: "copy-lock-loss/app",
				status: "failed",
				error: expect.stringContaining("Lost the lock"),
			}),
		);
	});

	it("stops when the run's own lease expires with nobody taking it", async () => {
		await env.CATALOG.prepare(
			"INSERT INTO lock (source, holder, until) VALUES ('app', 'expired-lease', 1)",
		).run();
		const made = {
			source: "app",
			name: "mocked-expired-lease",
			created: new Date().toISOString(),
			tables: 1,
			rows: 3,
			size: 1,
			newBytes: 1,
			empty: [],
		};
		const result = await backUpAfterLock(
			"expired-lease",
			async () => {
				await env.CATALOG.prepare("UPDATE lock SET until = 1 WHERE source = 'app'").run();
			},
			async (m) => {
				await m.mockStepResult({ name: "app: lock" }, true);
				await m.mockStepResult({ name: "app: back up" }, made);
			},
		);
		expect(result.ended).toBe("errored");
		expect(await runs()).toContainEqual(
			expect.objectContaining({
				id: "expired-lease/app",
				status: "failed",
				error: expect.stringContaining("Lost the lock"),
			}),
		);
	});

	it("takes over a lock whose run died", async () => {
		await env.CATALOG.prepare(
			"INSERT INTO lock (source, holder, until) VALUES ('app', 'gone', 1)",
		).run();
		expect((await backUp("after-a-crash", { sources: ["app"] })).ended).toBe("complete");
	});

	it("refuses a source it doesn't have", async () => {
		const result = await backUp("unknown", { sources: ["nope"] });
		expect(result.ended).toBe("errored");
		expect(result.error?.message).toContain("There is no source named nope.");
		expect(await runs()).toEqual([]);
	});
});

/** A schema with what a restore must get right: foreign keys, AUTOINCREMENT, FTS5 and a trigger. */
const NOTES = [
	"CREATE TABLE note (id INTEGER PRIMARY KEY, body TEXT NOT NULL)",
	"CREATE TABLE tag (note INTEGER NOT NULL REFERENCES note (id), name TEXT NOT NULL)",
];
const NOTES_QUERY = "SELECT id, body FROM note ORDER BY id";

/** Three objects in the stand-in app: more than a page of its list. */
async function addObjects() {
	await env.APP_SEED.add("alpha", [
		...NOTES,
		"INSERT INTO note VALUES (1, 'first'), (2, 'it''s second')",
		"INSERT INTO tag VALUES (1, 'a')",
	]);
	await env.APP_SEED.add("beta", [...NOTES, "INSERT INTO note VALUES (1, 'only')"]);
	await env.APP_SEED.add("gamma.v2", NOTES);
}

describe("a database too large for one read", () => {
	it("is read a page at a time, through D1 and an app's entrypoint, to the same dump", async () => {
		await env.SOURCE_DB.batch(
			Array.from({ length: 50 }, (_, i) =>
				env.SOURCE_DB.prepare("INSERT INTO person (id, email, note) VALUES (?1, ?2, ?3)").bind(
					100 + i,
					`p${i}@example.com`,
					"ğüş 🙂 ".repeat(i),
				),
			),
		);
		const whole = await dumpSqlite(d1Reader(env.SOURCE_DB));
		const paged = await dumpSqlite(d1Reader(env.SOURCE_DB), { pageBytes: 500 });
		expect(paged.lines).toEqual(whole.lines);
		expect(paged.stats).toEqual(whole.stats);

		const notes = Array.from({ length: 40 }, (_, i) => `(${i + 1}, 'note ${"x".repeat(i)}')`);
		await env.APP_SEED.add("big", [...NOTES, `INSERT INTO note VALUES ${notes.join(", ")}`]);
		const app = (env as unknown as { APP: BackupService }).APP;
		const object = await dumpSqlite(objectReader(app, "big"));
		const pages = await dumpSqlite(objectReader(app, "big"), { pageBytes: 300 });
		expect(pages.lines).toEqual(object.lines);
		expect(pages.stats).toEqual({ ...object.stats, consistent: true });
		expect(object.stats.rows).toBe(40);
	});
});

/** The text between the guide's first ```ts fence and its end, and the example file's region. */
function exampleIn(text: string, start: RegExp, end: RegExp): string {
	const lines = text.replaceAll("\r\n", "\n").split("\n");
	const from = lines.findIndex((line) => start.test(line));
	const to = lines.findIndex((line, i) => i > from && end.test(line));
	if (from < 0 || to < 0) throw new Error("The example isn't marked.");
	return lines.slice(from + 1, to).join("\n");
}

describe("the example app of docs/app-entrypoint.md", () => {
	const example = (env as unknown as { EXAMPLE: BackupService }).EXAMPLE;
	const id = (i: number) => `nb-${String(i).padStart(3, "0")}`;

	it("is the code the guide shows, word for word", () => {
		const shown = exampleIn(guide, /^```ts$/, /^```$/);
		expect(shown).toBe(
			exampleIn(exampleSource, /^\/\/ #region example$/, /^\/\/ #endregion example$/),
		);
		expect(shown).toContain("export class Backup extends WorkerEntrypoint");
	});

	it("is an app a backup can read: the entrypoint is what the Worker asks for", () => {
		// Checked when the tests are type-checked: the example's entrypoint has the contract's shape.
		const asked: (entrypoint: ExampleBackup) => BackupService = (entrypoint) => entrypoint;
		expect(asked).toBeTypeOf("function");
	});

	it("lists every notebook once, in order, over more than one page", async () => {
		const ids = Array.from({ length: 205 }, (_, i) => id(i));
		// Listed out of order, so the order is the entrypoint's. The other tests' notebooks go first:
		// the example app's storage is its own Worker's, and isn't put back between tests.
		await env.EXAMPLE_SEED.clear();
		await env.EXAMPLE_SEED.list([...ids].reverse());
		const first = await example.objects();
		expect(first.names).toEqual(ids.slice(0, 100));
		expect(first.cursor).toBe(id(99));
		expect(await listObjects(example)).toEqual(ids);
		const refused = await example.objects("not a cursor;").catch((error: unknown) => error);
		expect(String(refused)).toContain("That is not a cursor.");
	});

	it("gives a dump that restores to the same rows, read whole and a page at a time", async () => {
		const bodies = Array.from({ length: 40 }, (_, i) => `it's note ${i}, ğüş 🙂 ${"x".repeat(i)}`);
		await env.EXAMPLE_SEED.write("nb-dump", bodies);
		const whole = await dumpSqlite(objectReader(example, "nb-dump"));
		const paged = await dumpSqlite(objectReader(example, "nb-dump"), { pageBytes: 300 });
		expect(paged.lines).toEqual(whole.lines);
		expect(whole.stats).toEqual({ tables: 1, rows: 40, empty: [], consistent: true });
		await env.RESTORE_DB.batch(
			[...restoreSql(whole.lines)].map((statement) => env.RESTORE_DB.prepare(statement)),
		);
		const restored = await env.RESTORE_DB.prepare("SELECT body FROM note ORDER BY id").all();
		expect(restored.results.map((row) => row.body)).toEqual(bodies);
	});

	it("answers null for a notebook that isn't listed, and makes none by being asked", async () => {
		await env.EXAMPLE_SEED.write("nb-gone", ["soon gone"]);
		expect(await example.read("nb-gone", ["SELECT body FROM note"])).toEqual([
			[{ body: "soon gone" }],
		]);
		await env.EXAMPLE_SEED.remove("nb-gone");
		expect(await example.read("nb-gone", ["SELECT body FROM note"])).toBeNull();
		expect(await example.read("nb-never", ["SELECT 1"])).toBeNull();
		expect(await example.read("../nb-dump", ["SELECT 1"])).toBeNull();
		await expect(dumpSqlite(objectReader(example, "nb-gone"))).rejects.toBeInstanceOf(ObjectGone);
	});

	it("refuses what isn't a read, and says why without the statement", async () => {
		await env.EXAMPLE_SEED.write("nb-guard", ["kept"]);
		const refused = [
			["DELETE FROM note"],
			["SELECT 1; DELETE FROM note"],
			["PRAGMA writable_schema = 1"],
			["  WITH gone AS (SELECT 1) DELETE FROM note"],
			["SELECT 1", "DROP TABLE note"],
		];
		for (const statements of refused) {
			const error = await example.read("nb-guard", statements).catch((e: unknown) => e);
			expect(String(error), statements.join()).toContain("The notebook refused the backup's read.");
			expect(String(error)).not.toMatch(/DELETE|DROP|writable|FROM/);
		}
		expect(await example.read("nb-guard", ["SELECT body FROM note"])).toEqual([[{ body: "kept" }]]);
	});

	it("lets in every statement a dump sends, and counts what it takes", async () => {
		// The statements of a whole read and of a paged one, from a database with what dumps meet:
		// an AUTOINCREMENT counter, a full-text index and a table without a rowid.
		await env.SOURCE_DB.batch(
			[
				"CREATE TABLE entry (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT)",
				'CREATE TABLE "odd name" (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID',
				"CREATE VIRTUAL TABLE entry_search USING fts5 (body)",
				`INSERT INTO entry (body) VALUES ${Array.from({ length: 30 }, (_, i) => `('entry ${i}')`).join(", ")}`,
				"INSERT INTO entry_search (body) VALUES ('found')",
			].map((sql) => env.SOURCE_DB.prepare(sql)),
		);
		const sent: string[][] = [];
		const reader = d1Reader(env.SOURCE_DB);
		const listening = {
			readTogether(statements: string[]) {
				sent.push(statements);
				return reader.readTogether(statements);
			},
		};
		await dumpSqlite(listening);
		await dumpSqlite(listening, { pageBytes: 200 });
		expect(sent.length).toBeGreaterThan(8);
		for (const statements of sent)
			expect(refusal(statements), statements.join("\n")).toBeUndefined();
		expect(sent.flat().some((sql) => sql.startsWith("PRAGMA table_info"))).toBe(true);
		expect(sent.flat().some((sql) => sql.includes("total_changes()"))).toBe(true);

		// A database with no table of its own gets an empty call for its tables' columns.
		expect(refusal([])).toBeUndefined();
		expect(refusal(Array.from({ length: 1000 }, () => "SELECT 1"))).toBeUndefined();
		expect(refusal(Array.from({ length: 1001 }, () => "SELECT 1"))).toBe(
			"Too many statements at once.",
		);
		expect(refusal([`SELECT '${"x".repeat(100_000)}'`])).toBe("A statement is too long.");
		expect(refusal("SELECT 1")).toBe("Not a list of statements.");
		expect(refusal(["select 1", " PRAGMA table_xinfo(note)", "pragma TABLE_LIST"])).toBeUndefined();
		expect(refusal(["PRAGMA table_information"])).toBeDefined();
		expect(refusal(["SELECTED"])).toBeDefined();
	});
});

describe("an app's Durable Objects", () => {
	it("go into one snapshot, a dump each, and each restores to the same rows", async () => {
		await addObjects();
		const result = await backUp("dos", { sources: ["objects"] });
		expect(result).toEqual({
			ended: "complete",
			output: [
				{
					source: "objects",
					status: "ok",
					snapshot: expect.stringMatching(/^\d{8}T/),
					test: "passed",
					copy: "ok",
				},
			],
		});
		expect(await alerts()).toEqual([]);

		const repo = await repository("objects");
		const [name] = await repo.snapshots();
		if (!name) throw new Error("No snapshot was made.");
		const manifest = await repo.manifest(name);
		expect(manifest.source).toEqual({ kind: "do", name: "objects" });
		expect(manifest.files.map((entry) => entry.path)).toEqual([
			"objects/alpha.jsonl",
			"objects/beta.jsonl",
			"objects/gamma.v2.jsonl",
		]);
		expect(manifest.meta).toEqual({
			objects: 3,
			tables: 6,
			rows: 4,
			empty: [],
		});

		await restore(repo, name, "objects/alpha.jsonl");
		expect((await env.RESTORE_DB.prepare(NOTES_QUERY).all()).results).toEqual([
			{ id: 1, body: "first" },
			{ id: 2, body: "it's second" },
		]);
		await clear(env.RESTORE_DB);
		await restore(repo, name, "objects/beta.jsonl");
		expect((await env.RESTORE_DB.prepare(NOTES_QUERY).all()).results).toEqual([
			{ id: 1, body: "only" },
		]);

		expect(await runs()).toEqual([
			expect.objectContaining({
				id: "dos/objects",
				status: "ok",
				snapshot: name,
				table_count: 6,
				row_count: 4,
				error: null,
			}),
		]);
		expect(await tests()).toEqual([
			expect.objectContaining({
				run: "dos/objects",
				status: "passed",
				table_count: 6,
				row_count: 4,
				error: null,
			}),
		]);
		expect(await testerTables("objects")).toEqual([]);
	});

	it("write only what changed since the last snapshot", async () => {
		await addObjects();
		await backUp("before", { sources: ["objects"] });
		await env.APP_SEED.add("beta", [...NOTES, "INSERT INTO note VALUES (1, 'changed')"]);
		await backUp("after", { sources: ["objects"] });

		const [before, after] = await runs();
		expect(Number(before?.new_bytes)).toBeGreaterThan(0);
		// Only beta's dump is new, and it is smaller than all three.
		expect(Number(after?.new_bytes)).toBeGreaterThan(0);
		expect(Number(after?.new_bytes)).toBeLessThan(Number(before?.new_bytes));
		const repo = await repository("objects");
		const [name] = await repo.snapshots();
		await restore(repo, name ?? "", "objects/beta.jsonl");
		expect((await env.RESTORE_DB.prepare(NOTES_QUERY).all()).results).toEqual([
			{ id: 1, body: "changed" },
		]);
	});

	it("leave out one deleted after the list was made, however many steps they take", async () => {
		await addObjects();
		// 21 names take two steps; all but the first and the last are gone by the time they're read.
		const listed = ["alpha", ...Array.from({ length: 19 }, (_, i) => `gone-${i}`), "beta"];
		const result = await backUp("deleted", { sources: ["objects"] }, (m) =>
			m.mockStepResult({ name: "objects: list" }, listed),
		);
		expect(result).toMatchObject({ ended: "complete", output: [{ status: "ok", test: "passed" }] });

		const repo = await repository("objects");
		const [name] = await repo.snapshots();
		const manifest = await repo.manifest(name ?? "");
		expect(manifest.files.map((entry) => entry.path)).toEqual([
			"objects/alpha.jsonl",
			"objects/beta.jsonl",
		]);
		expect(manifest.meta).toMatchObject({ objects: 2, rows: 4 });
	});

	it("fail at once when the app lists a name no file can have", async () => {
		const result = await backUp("bad-name", { sources: ["objects"] }, (m) =>
			m.mockStepResult({ name: "objects: list" }, ["../up"]),
		);
		expect(result.ended).toBe("errored");
		expect(await runs()).toEqual([
			expect.objectContaining({
				status: "failed",
				error: "objects listed an object whose name can't be a file.",
			}),
		]);
		expect(await (await repository("objects")).snapshots()).toEqual([]);
	});

	it("of several kinds go into one snapshot, as Mail's do, a search index coming back empty", async () => {
		// What Mail's entrypoint lists: a workspace's webhooks and audience, then its mailboxes. A
		// mailbox has what Track's and Agents' objects don't: tables without a rowid, and a search
		// index that keeps no text of its own, which a trigger on another table deletes from.
		await env.APP_SEED.add("webhooks.w1", [
			"CREATE TABLE webhook (id TEXT PRIMARY KEY, url TEXT NOT NULL, secret TEXT NOT NULL) STRICT, WITHOUT ROWID",
			"INSERT INTO webhook VALUES ('h1', 'https://hooks.example/in', 'v2.key.sealed')",
		]);
		await env.APP_SEED.add("audience.w1", [
			"CREATE TABLE template (id TEXT PRIMARY KEY, name TEXT NOT NULL, removed_at INTEGER) STRICT, WITHOUT ROWID",
			"INSERT INTO template VALUES ('t1', 'Welcome', NULL)",
		]);
		await env.APP_SEED.add("mailbox.m1", [
			"CREATE TABLE message (id TEXT PRIMARY KEY, object TEXT NOT NULL, size INTEGER NOT NULL, subject TEXT, seal TEXT, search_id INTEGER) STRICT",
			"CREATE UNIQUE INDEX message_search_id ON message (search_id)",
			"CREATE TABLE held (one INTEGER PRIMARY KEY CHECK (one = 1), bytes INTEGER NOT NULL) STRICT",
			"INSERT INTO held (one, bytes) VALUES (1, 0)",
			"CREATE TRIGGER message_added AFTER INSERT ON message BEGIN UPDATE held SET bytes = bytes + new.size WHERE one = 1; END",
			"CREATE TABLE message_reference (message TEXT NOT NULL, ref TEXT NOT NULL, PRIMARY KEY (message, ref)) STRICT, WITHOUT ROWID",
			"CREATE VIRTUAL TABLE message_search USING fts5(subject, body, content = '', contentless_delete = 1, tokenize = 'unicode61 remove_diacritics 2')",
			"CREATE TRIGGER message_search_gone AFTER DELETE ON message WHEN old.search_id IS NOT NULL BEGIN DELETE FROM message_search WHERE rowid = old.search_id; END",
			"INSERT INTO message_search (rowid, subject, body) VALUES (1, 'Hello', 'a first letter')",
			"INSERT INTO message VALUES ('a', 'w1/m1/a.eml', 120, 'Hello', 'v2.key.salt', 1), ('b', 'w1/m1/b.eml', 80, 'Re: Hello', NULL, NULL)",
			"INSERT INTO message_reference VALUES ('b', '<a@example.com>'), ('b', '<z@example.com>')",
		]);

		const result = await backUp("mail", { sources: ["objects"] });
		expect(result).toMatchObject({ ended: "complete", output: [{ status: "ok", test: "passed" }] });

		const repo = await repository("objects");
		const [name] = await repo.snapshots();
		if (!name) throw new Error("No snapshot was made.");
		const manifest = await repo.manifest(name);
		expect(manifest.files.map((entry) => entry.path)).toEqual([
			"objects/audience.w1.jsonl",
			"objects/mailbox.m1.jsonl",
			"objects/webhooks.w1.jsonl",
		]);
		expect(manifest.meta).toEqual({
			objects: 3,
			tables: 6,
			rows: 7,
			empty: ["mailbox.m1/message_search"],
		});
		expect(await testerTables("objects")).toEqual([]);

		// The mailbox comes back with its rows as they were, the sealed ones still sealed, and its
		// triggers made after them, so nothing is counted twice. Its search index is there and empty.
		await restore(repo, name, "objects/mailbox.m1.jsonl");
		const all = async (sql: string) => (await env.RESTORE_DB.prepare(sql).all()).results;
		expect(await all("SELECT id, seal, search_id FROM message ORDER BY id")).toEqual([
			{ id: "a", seal: "v2.key.salt", search_id: 1 },
			{ id: "b", seal: null, search_id: null },
		]);
		expect(await all("SELECT bytes FROM held")).toEqual([{ bytes: 200 }]);
		expect(await all("SELECT ref FROM message_reference ORDER BY ref")).toEqual([
			{ ref: "<a@example.com>" },
			{ ref: "<z@example.com>" },
		]);
		expect(
			await all("SELECT rowid FROM message_search WHERE message_search MATCH 'hello'"),
		).toEqual([]);
		// The restored database still works as a mailbox's does: deleting a message whose search entry
		// didn't come back is no error.
		await env.RESTORE_DB.prepare("DELETE FROM message WHERE id = 'a'").run();
		expect(await all("SELECT id FROM message")).toEqual([{ id: "b" }]);
	});
});

/** Objects with what R2 keeps beside their bytes: a type, custom metadata, a cache setting. */
async function addFiles() {
	const big = new Uint8Array(300_000);
	for (let i = 0; i < big.length; i += 65_536) {
		crypto.getRandomValues(big.subarray(i, Math.min(i + 65_536, big.length)));
	}
	await env.FILES.put("w1/i1/one.txt", "hello", {
		httpMetadata: { contentType: "text/plain; charset=utf-8" },
		customMetadata: { uploadedBy: "user-1" },
	});
	await env.FILES.put("w1/i2/big.bin", big, {
		httpMetadata: { contentType: "application/octet-stream", cacheControl: "private, max-age=60" },
	});
	await env.FILES.put("w2/Grüße 🙂.txt", "Grüße", {
		httpMetadata: { contentDisposition: 'attachment; filename="gruesse.txt"' },
	});
	await env.FILES.put("w2/empty", new Uint8Array(0));
	return big;
}

/** The objects in FILES, as a snapshot lists them. */
async function filesNow(): Promise<BucketObject[]> {
	const listed = await env.FILES.list({ include: ["httpMetadata", "customMetadata"] });
	return listed.objects.map(describeObject);
}

async function fileBytes(repo: Repository, name: string, key: string) {
	const manifest = await repo.manifest(name);
	const path = manifest.source.kind === "kv" ? await kvFile(key) : `files/${key}`;
	const entry = manifest.files.find((file) => file.path === path);
	if (!entry) throw new Error(`The snapshot has no file for ${key}.`);
	return repo.readWholeFile(entry);
}

describe("an R2 bucket", () => {
	it("goes into one snapshot with every object's bytes and metadata, and passes a restore test", async () => {
		const big = await addFiles();
		const result = await backUp("bucket", { sources: ["files"] });
		expect(result).toEqual({
			ended: "complete",
			output: [
				{
					source: "files",
					status: "ok",
					snapshot: expect.stringMatching(/^\d{8}T/),
					test: "passed",
					copy: "ok",
				},
			],
		});
		expect(await alerts()).toEqual([]);

		const repo = await repository("files");
		const [name] = await repo.snapshots();
		if (!name) throw new Error("No snapshot was made.");
		const manifest = await repo.manifest(name);
		expect(manifest.source).toEqual({ kind: "r2", name: "files" });
		expect(manifest.files.map((entry) => entry.path)).toEqual([
			"bucket.json",
			"files/w1/i1/one.txt",
			"files/w1/i2/big.bin",
			"files/w2/Grüße 🙂.txt",
			"files/w2/empty",
		]);
		const bytes = 5 + big.length + utf8("Grüße").length;
		expect(manifest.meta).toEqual({ objects: 4, bytes, read: 4, reused: 0 });

		const index = manifest.files[0];
		if (!index) throw new Error("The snapshot has no bucket.json.");
		const listed = readBucketIndex(await repo.readWholeFile(index));
		expect(listed).toEqual(await filesNow());
		expect(listed[0]).toMatchObject({
			key: "w1/i1/one.txt",
			http: { contentType: "text/plain; charset=utf-8" },
			custom: { uploadedBy: "user-1" },
		});
		expect(listed[1]?.http).toEqual({
			contentType: "application/octet-stream",
			cacheControl: "private, max-age=60",
		});
		expect(fromUtf8(await fileBytes(repo, name, "w1/i1/one.txt"))).toBe("hello");
		expect(await fileBytes(repo, name, "w1/i2/big.bin")).toEqual(big);
		expect(fromUtf8(await fileBytes(repo, name, "w2/Grüße 🙂.txt"))).toBe("Grüße");
		expect((await fileBytes(repo, name, "w2/empty")).length).toBe(0);

		expect(await runs()).toEqual([
			expect.objectContaining({
				id: "bucket/files",
				status: "ok",
				snapshot: name,
				table_count: 0,
				row_count: 0,
				object_count: 4,
				size: bytes + index.size,
				error: null,
			}),
		]);
		expect(await tests()).toEqual([
			expect.objectContaining({
				run: "bucket/files",
				status: "passed",
				object_count: 4,
				size: bytes + index.size,
				error: null,
			}),
		]);
		expect(await testerTables("files")).toEqual([]);
	});

	it("reads only the objects that changed since the last snapshot", async () => {
		await addFiles();
		await backUp("first", { sources: ["files"] });
		await env.FILES.put("w1/i1/one.txt", "hello again", {
			httpMetadata: { contentType: "text/plain; charset=utf-8" },
		});
		await env.FILES.delete("w2/empty");
		await env.FILES.put("w3/new.txt", "new");
		await backUp("second", { sources: ["files"] });

		// Retention keeps a day's newest snapshot, so each run's is the one there.
		const repo = await repository("files");
		const newest = async () => (await repo.snapshots()).at(-1) ?? "";
		const second = await newest();
		const changed = await repo.manifest(second);
		expect(changed.files.map((entry) => entry.path)).toEqual([
			"bucket.json",
			"files/w1/i1/one.txt",
			"files/w1/i2/big.bin",
			"files/w2/Grüße 🙂.txt",
			"files/w3/new.txt",
		]);
		expect(changed.meta).toMatchObject({ objects: 4, read: 2, reused: 2 });
		expect(fromUtf8(await fileBytes(repo, second, "w1/i1/one.txt"))).toBe("hello again");
		const index = changed.files[0];
		if (!index) throw new Error("The snapshot has no bucket.json.");
		expect(readBucketIndex(await repo.readWholeFile(index))).toEqual(await filesNow());
		expect(await backUp("third", { sources: ["files"] })).toMatchObject({ ended: "complete" });
		const third = await newest();
		expect(third).not.toBe(second);
		expect((await repo.manifest(third)).meta).toMatchObject({ objects: 4, read: 0, reused: 4 });

		const [first, after, same] = await runs();
		expect(Number(after?.new_bytes)).toBeGreaterThan(0);
		expect(Number(after?.new_bytes)).toBeLessThan(Number(first?.new_bytes) / 10);
		// Nothing changed: no object was read, and bucket.json came out the same.
		expect(same?.new_bytes).toBe(0);
	});

	it("reads an object again when the vault lost its chunks, and says so", async () => {
		await addFiles();
		await backUp("first", { sources: ["files"] });
		// The objects' chunks go, as a lifecycle rule would take them; bucket.json's stay.
		const before = await repository("files");
		const manifest = await before.manifest((await before.snapshots()).at(-1) ?? "");
		const lost = manifest.files
			.filter((entry) => entry.path !== "bucket.json")
			.flatMap((entry) => entry.chunks);
		await env.VAULT.delete(lost.map((id) => `files/data/${id.slice(0, 2)}/${id}`));

		expect(await backUp("second", { sources: ["files"], test: true })).toMatchObject({
			ended: "complete",
			output: [{ status: "ok", test: "passed" }],
		});
		const repo = await repository("files");
		const name = (await repo.snapshots()).at(-1) ?? "";
		expect(fromUtf8(await fileBytes(repo, name, "w1/i1/one.txt"))).toBe("hello");
		expect(JSON.stringify(await alerts())).toContain("had lost stored parts of 3 objects");
	});

	it("says in a restore test which keys can't be a file's name", async () => {
		await env.FILES.put("photos/", "a folder marker");
		await env.FILES.put("a//b.txt", "two slashes");
		expect(await backUp("odd", { sources: ["files"] })).toMatchObject({
			ended: "complete",
			output: [{ status: "ok", test: "passed" }],
		});
		expect(JSON.stringify(await alerts())).toContain("2 keys can't be a file's name");
	});

	it("leaves out an object deleted after the listing", async () => {
		await addFiles();
		const gone: BucketObject = {
			key: "w0/gone.txt",
			size: 4,
			etag: "0123",
			uploaded: new Date().toISOString(),
			http: {},
			custom: {},
		};
		const listed = [{ object: gone }, ...(await filesNow()).map((object) => ({ object }))];
		const result = await backUp("deleted", { sources: ["files"] }, (m) =>
			m.mockStepResult({ name: "files: list 1" }, { objects: listed }),
		);
		expect(result).toMatchObject({ ended: "complete", output: [{ status: "ok", test: "passed" }] });
		const repo = await repository("files");
		const [name] = await repo.snapshots();
		const manifest = await repo.manifest(name ?? "");
		expect(manifest.meta).toMatchObject({ objects: 4, read: 4 });
		expect(manifest.files.some((entry) => entry.path === "files/w0/gone.txt")).toBe(false);
	});

	it("is listed a part at a time when its listing is large", async () => {
		// About 2 KB of metadata each, so the listing passes what one step's answer may hold.
		const custom = { note: "x".repeat(1900) };
		const keys = Array.from({ length: 300 }, (_, i) => `many/${String(i).padStart(3, "0")}`);
		for (let i = 0; i < keys.length; i += 50) {
			await Promise.all(
				keys.slice(i, i + 50).map((key) => env.FILES.put(key, key, { customMetadata: custom })),
			);
		}
		const result = await backUp("many", { sources: ["files"] });
		expect(result).toMatchObject({ ended: "complete", output: [{ status: "ok", test: "passed" }] });
		const repo = await repository("files");
		const [name] = await repo.snapshots();
		const manifest = await repo.manifest(name ?? "");
		expect(manifest.files.slice(1).map((entry) => entry.path)).toEqual(
			keys.map((key) => `files/${key}`),
		);
		expect(manifest.meta).toMatchObject({ objects: 300, read: 300 });
	});

	it("reads the last snapshot's list once, however many parts the listing takes", async () => {
		const custom = { note: "x".repeat(1900) };
		const keys = Array.from({ length: 900 }, (_, i) => `many/${String(i).padStart(3, "0")}`);
		for (let i = 0; i < keys.length; i += 50) {
			await Promise.all(
				keys.slice(i, i + 50).map((key) => env.FILES.put(key, key, { customMetadata: custom })),
			);
		}
		await backUp("once-first", { sources: ["files"] });
		const manifests = vi.spyOn(Repository.prototype, "manifest");
		const files = vi.spyOn(Repository.prototype, "readWholeFile");
		await backUp("once-second", { sources: ["files"] });
		const lists = files.mock.calls.filter(([entry]) => entry.path === "bucket.json").length;
		console.log(`MEASURE lists=${lists} manifests=${manifests.mock.calls.length}`);
		manifests.mockRestore();
		files.mockRestore();
		const repo = await repository("files");
		const newest = await repo.manifest((await repo.snapshots()).at(-1) ?? "");
		expect(newest.meta).toMatchObject({ objects: 900, read: 0, reused: 900 });
		// About 260 of these fit one part, so there are four: one read serves them all, and the
		// restore test of the run reads the new list itself.
		expect(lists).toBeLessThanOrEqual(2);
	}, 60_000);

	it("fails a restore test when bucket.json lists an object the snapshot doesn't hold", async () => {
		const repo = await Repository.init(new R2Store(env.VAULT, "crafted/"), env.BACKUP_KEY);
		const object = (key: string, size: number): BucketObject => ({
			key,
			size,
			etag: key,
			uploaded: "2026-11-12T00:00:00.000Z",
			http: {},
			custom: {},
		});
		const kept = await repo.writeFile("files/a", utf8("kept"));
		const index = await repo.writeFile(
			"bucket.json",
			writeBucketIndex([object("a", 4), object("b", 7)]),
		);
		const snapshot = (
			await repo.commit({ kind: "r2", name: "crafted" }, [index.entry, kept.entry], { objects: 2 })
		).name;

		const test = await testerFor(env, "crafted").restore("crafted", snapshot);
		expect(test).toEqual({
			source: "crafted",
			snapshot,
			passed: false,
			tables: 0,
			rows: 0,
			size: expect.any(Number),
			error: "bucket.json lists an object of 7 bytes that the snapshot doesn't hold.",
		});
	});
});

/** A few keys with the shapes KV gives them: text, bytes, metadata, expiration and Unicode. */
async function addKv(expiration: number) {
	await env.CACHE.put("a/one", "hello", {
		expiration,
		metadata: { owner: "one", tags: ["a", "b"] },
	});
	await env.CACHE.put("bin", new Uint8Array([0, 255, 16]));
	await env.CACHE.put("Grüße 🙂", "Grüße", { metadata: { nested: { ok: true } } });
}

describe("a bucket's step results", () => {
	it("are sealed before they are kept", async () => {
		await env.FILES.put("w1/notes.txt", "hello", { customMetadata: { owner: "one" } });
		const result = await backUp("sealed", { sources: ["files"] }, undefined, async (instance) => {
			const keys = await kvStepKeys(env.BACKUP_KEY);
			for (const name of ["files: list 1", "files: back up 1 of 1"]) {
				const stored = await instance.waitForStepResult({ name });
				if (typeof stored !== "string") throw new Error("Expected a sealed step result.");
				const bytes = core.fromBase64Url(stored);
				expect(fromUtf8(await core.open(keys, `kv-step:sealed/files:${name}`, bytes))).toContain(
					"w1/notes.txt",
				);
			}
		});
		expect(result).toMatchObject({ ended: "complete", output: [{ status: "ok", test: "passed" }] });
	});

	it("still finishes a run whose stored results are not sealed", async () => {
		await env.FILES.put("w1/notes.txt", "hello");
		const result = await backUp("unsealed", { sources: ["files"] }, (m) =>
			m.mockStepResult({ name: "files: list 1" }, { objects: [] }),
		);
		expect(result).toMatchObject({ ended: "complete" });
		const repo = await repository("files");
		const [name] = await repo.snapshots();
		expect((await repo.manifest(name ?? "")).meta).toMatchObject({ objects: 0 });
	});
});

describe("a KV namespace", () => {
	it("goes into one snapshot with every key's bytes, expiration and metadata", async () => {
		const expiration = Math.floor(Date.now() / 1000) + 3600;
		await addKv(expiration);
		const result = await backUp("kv", { sources: ["cache"] }, undefined, async (instance) => {
			const keys = await kvStepKeys(env.BACKUP_KEY);
			for (const name of ["cache: list 1", "cache: back up 1 of 1"]) {
				const stored = await instance.waitForStepResult({ name });
				if (typeof stored !== "string") throw new Error("Expected a sealed KV step result.");
				const bytes = core.fromBase64Url(stored);
				expect(fromUtf8(await core.open(keys, `kv-step:kv/cache:${name}`, bytes))).toContain(
					"a/one",
				);
				await expect(core.open(keys, `kv-step:other/cache:${name}`, bytes)).rejects.toBeInstanceOf(
					core.SealError,
				);
			}
		});
		expect(result).toEqual({
			ended: "complete",
			output: [
				{
					source: "cache",
					status: "ok",
					snapshot: expect.stringMatching(/^\d{8}T/),
					test: "passed",
					copy: "ok",
				},
			],
		});

		const repo = await repository("cache");
		const [name] = await repo.snapshots();
		if (!name) throw new Error("No snapshot was made.");
		const manifest = await repo.manifest(name);
		expect(manifest.source).toEqual({ kind: "kv", name: "cache" });
		expect(manifest.files.map((entry) => entry.path)).toEqual([
			"kv.json",
			await kvFile("Grüße 🙂"),
			await kvFile("a/one"),
			await kvFile("bin"),
		]);
		const bytes = 5 + 3 + utf8("Grüße").length;
		expect(manifest.meta).toEqual({ objects: 3, bytes, read: 3 });

		const index = manifest.files[0];
		if (!index) throw new Error("The snapshot has no kv.json.");
		const entries = readKvIndex(await repo.readWholeFile(index));
		expect(entries).toEqual([
			{
				key: "Grüße 🙂",
				size: utf8("Grüße").length,
				metadata: { nested: { ok: true } },
			},
			{
				key: "a/one",
				size: 5,
				expiration: new Date(expiration * 1000).toISOString(),
				metadata: { owner: "one", tags: ["a", "b"] },
			},
			{ key: "bin", size: 3 },
		]);
		expect(await fileBytes(repo, name, "bin")).toEqual(new Uint8Array([0, 255, 16]));
		expect(await runs()).toEqual([
			expect.objectContaining({
				id: "kv/cache",
				status: "ok",
				object_count: 3,
				size: bytes + index.size,
				error: null,
			}),
		]);
		expect(await tests()).toEqual([
			expect.objectContaining({ run: "kv/cache", status: "passed", object_count: 3 }),
		]);
	});

	it("leaves out a key deleted after the listing", async () => {
		await addKv(Math.floor(Date.now() / 1000) + 3600);
		const names = ["gone", "a/one", "bin", "Grüße 🙂"];
		const state = await sealKvStep(
			await kvStepKeys(env.BACKUP_KEY),
			"kv-deleted/cache",
			"cache: list 1",
			{
				keys: names.map((key) => ({ key })),
			},
		);
		const result = await backUp("kv-deleted", { sources: ["cache"] }, (m) =>
			m.mockStepResult({ name: "cache: list 1" }, state),
		);
		expect(result).toMatchObject({ ended: "complete", output: [{ status: "ok", test: "passed" }] });
		const repo = await repository("cache");
		const [name] = await repo.snapshots();
		const manifest = await repo.manifest(name ?? "");
		expect(manifest.meta).toMatchObject({ objects: 3, read: 3 });
		const gone = await kvFile("gone");
		expect(manifest.files.some((entry) => entry.path === gone)).toBe(false);
	});

	it("is listed a page at a time and read some keys at a time", async () => {
		for (let i = 0; i < 201; i++) {
			await env.CACHE.put(`many/${String(i).padStart(3, "0")}`, "x");
		}
		const result = await backUp("kv-many", { sources: ["cache"] });
		expect(result).toMatchObject({ ended: "complete", output: [{ status: "ok", test: "passed" }] });
		const repo = await repository("cache");
		const [name] = await repo.snapshots();
		const manifest = await repo.manifest(name ?? "");
		expect(manifest.meta).toMatchObject({ objects: 201, read: 201 });
	});

	it("fails a restore test when kv.json lists a key the snapshot doesn't hold", async () => {
		const repo = await Repository.init(new R2Store(env.VAULT, "crafted-kv/"), env.BACKUP_KEY);
		const kept = await repo.writeFile(await kvFile("a"), utf8("kept"));
		const index = await repo.writeFile(
			"kv.json",
			writeKvIndex([
				{ key: "a", size: 4 },
				{ key: "b", size: 7 },
			]),
		);
		const snapshot = (
			await repo.commit({ kind: "kv", name: "crafted-kv" }, [index.entry, kept.entry], {
				objects: 2,
			})
		).name;

		const test = await testerFor(env, "crafted-kv").restore("crafted-kv", snapshot);
		expect(test).toEqual({
			source: "crafted-kv",
			snapshot,
			passed: false,
			tables: 0,
			rows: 0,
			size: expect.any(Number),
			error: "kv.json lists a key of 7 bytes that the snapshot doesn't hold.",
		});
	});
});

async function addTeams() {
	await env.SOURCE_DB.batch(
		[
			"CREATE TABLE team (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE)",
			"CREATE TABLE member (team INTEGER NOT NULL REFERENCES team (id), person INTEGER NOT NULL REFERENCES person (id), PRIMARY KEY (team, person))",
			"CREATE VIRTUAL TABLE person_search USING fts5 (email, note, content = 'person', content_rowid = 'id')",
			"CREATE TRIGGER person_added AFTER INSERT ON person BEGIN INSERT INTO person_search (rowid, email, note) VALUES (new.id, new.email, new.note); END",
			"INSERT INTO team (name) VALUES ('core'), ('docs')",
			"INSERT INTO member (team, person) VALUES (1, 1), (1, 2), (2, 3)",
			"INSERT INTO person_search (person_search) VALUES ('rebuild')",
		].map((sql) => env.SOURCE_DB.prepare(sql)),
	);
}

async function tests() {
	return (await env.CATALOG.prepare("SELECT * FROM restore_test ORDER BY tested_at, run").all())
		.results;
}

/** The tables in a restore test object's own database, which must stay empty. */
async function testerTables(source: string) {
	return runInDurableObject(testerFor(env, source), (_, state) =>
		state.storage.sql
			.exec<{ name: string }>("SELECT name FROM sqlite_master")
			.toArray()
			.map((row) => row.name)
			.filter((name) => !name.startsWith("_cf_") && !name.startsWith("__cf_")),
	);
}

/** A repository for `source` holding one snapshot of `lines`, as a backup would write it. */
/**
 * A repository with the id given, where `Repository.init` would draw one: its `config.json`
 * written as docs/format.md describes it, then opened as any other. The chunker's table comes from
 * the key and the id, so the same bytes are cut at the same places in every run.
 */
async function repositoryWithId(store: ObjectStore, id: string, chunker: ChunkerParams) {
	const keys = await deriveKeys(parseMasterKey(env.BACKUP_KEY), fromHex(id));
	const check = toBase64Url(await seal(keys, `config:${id}`, utf8("gateweave-backup")));
	const config = {
		format: "gateweave-backup",
		version: 1,
		id,
		created: "2026-11-18T00:00:00.000Z",
		chunker,
		check,
	};
	await store.put("config.json", utf8(`${JSON.stringify(config, null, "\t")}\n`));
	return Repository.open(store, env.BACKUP_KEY);
}

async function commitDump(source: string, lines: string[]) {
	const repo = await Repository.init(new R2Store(env.VAULT, `${source}/`), env.BACKUP_KEY);
	const { entry } = await repo.writeFile("database.jsonl", utf8(joinLines(lines)));
	return (await repo.commit({ kind: "d1", name: source }, [entry], {})).name;
}

describe("restore tests", () => {
	it("restore a source's first snapshot, count it, and keep none of it", async () => {
		await addTeams();
		const result = await backUp("tested", { sources: ["app"] });
		expect(result).toMatchObject({ ended: "complete", output: [{ test: "passed" }] });
		const [snapshot] = await (await repository()).snapshots();
		expect(await tests()).toEqual([
			expect.objectContaining({
				run: "tested/app",
				source: "app",
				snapshot,
				status: "passed",
				table_count: 4,
				row_count: 8,
				size: expect.any(Number),
				error: null,
			}),
		]);
		expect(await testerTables("app")).toEqual([]);
	});

	it("clear away what a test that stopped half way left", async () => {
		await runInDurableObject(testerFor(env, "app"), (_, state) => {
			state.storage.sql.exec("CREATE TABLE person (id INTEGER PRIMARY KEY)");
		});
		const result = await backUp("after-a-stop", { sources: ["app"] });
		expect(result).toMatchObject({ ended: "complete", output: [{ test: "passed" }] });
		expect(await testerTables("app")).toEqual([]);
	});

	it("come round again when the last one that passed is RESTORE_TEST_DAYS old", async () => {
		await backUp("first-night", { sources: ["app"] });
		const second = await backUp("second-night", { sources: ["app"] });
		expect(second).toEqual({
			ended: "complete",
			output: [expect.not.objectContaining({ test: expect.anything() })],
		});
		expect(await tests()).toHaveLength(1);

		const days = testInterval(env.RESTORE_TEST_DAYS);
		const hour = 60 * 60 * 1000;
		const passedAgo = (ms: number) =>
			env.CATALOG.prepare("UPDATE restore_test SET tested_at = ?1")
				.bind(Date.now() - ms)
				.run();
		await passedAgo((days * 24 - 13) * hour);
		await backUp("not-yet", { sources: ["app"] });
		expect(await tests()).toHaveLength(1);

		// Half a day early, so a nightly run that reaches the test a little sooner doesn't wait a night.
		await passedAgo((days * 24 - 11) * hour);
		const third = await backUp("a-month-on", { sources: ["app"] });
		expect(third).toMatchObject({ ended: "complete", output: [{ test: "passed" }] });
		expect(await tests()).toHaveLength(2);
	});

	it("run whenever a run asks for one", async () => {
		await backUp("first", { sources: ["app"] });
		await backUp("asked", { sources: ["app"], test: true });
		expect((await tests()).map((t) => t.run)).toEqual(["first/app", "asked/app"]);
	});

	it("fail the run when one fails, and keep the backup, the catalog and the lock right", async () => {
		const result = await backUp("unlucky", { sources: ["app"] }, (m) =>
			m.mockStepError(
				{ name: "app: restore test" },
				new Error("Chunk abc of database.jsonl is missing."),
			),
		);
		expect(result.ended).toBe("errored");
		expect(result.error?.message).toBe("The restore test of app failed. The catalog says why.");
		expect(await runs()).toEqual([expect.objectContaining({ status: "ok", error: null })]);
		expect(await tests()).toEqual([
			expect.objectContaining({
				status: "failed",
				error: "Chunk abc of database.jsonl is missing.",
				row_count: 0,
			}),
		]);
		expect((await env.CATALOG.prepare("SELECT * FROM lock").all()).results).toEqual([]);
		expect(await (await repository()).snapshots()).toHaveLength(1);
		expect(await alerts()).toEqual([
			expect.objectContaining({
				key: "run:unlucky",
				subject: "Gateweave Backup: the restore test of app failed",
				text: expect.stringContaining(
					"was made, but restoring it failed. The snapshot stays.\n      Chunk abc of database.jsonl is missing.\n",
				),
			}),
		]);

		// A failed test is due again the next night.
		expect((await backUp("next-night", { sources: ["app"] })).output).toEqual([
			expect.objectContaining({ test: "passed" }),
		]);
	});

	it("fail a snapshot whose chunk was changed", async () => {
		await backUp("made", { sources: ["app"] });
		const [snapshot] = await (await repository()).snapshots();
		const chunks = await env.VAULT.list({ prefix: "app/data/" });
		const [chunk] = chunks.objects;
		if (!snapshot || !chunk) throw new Error("The backup made nothing.");
		await env.VAULT.put(chunk.key, new Uint8Array(64));

		const test = await testerFor(env, "app").restore("app", snapshot);
		expect(test).toMatchObject({ passed: false, rows: 0 });
		expect(test.error).toMatch(
			/could not be opened: the key is wrong, or the object was changed\.$/,
		);
	});

	it("fail a dump whose rows point to rows that aren't there, naming only the table", async () => {
		await addTeams();
		const { lines } = await dumpSqlite(d1Reader(env.SOURCE_DB));
		// Without its first team, two members point nowhere.
		const team = lines.findIndex((line) => line.startsWith('{"k":"row","t":"team"'));
		expect(team).toBeGreaterThan(0);
		const ended = (line: string) =>
			line.replace(/"rows":(\d+)/, (_, n: string) => `"rows":${Number(n) - 1}`);
		const broken = lines
			.filter((_, index) => index !== team)
			.map((line) => (line.startsWith('{"k":"end"') ? ended(line) : line));
		const snapshot = await commitDump("crafted", broken);

		const test = await testerFor(env, "crafted").restore("crafted", snapshot);
		expect(test).toEqual({
			source: "crafted",
			snapshot,
			passed: false,
			tables: 0,
			rows: 0,
			size: expect.any(Number),
			error: "2 rows point to rows that aren't there, the first in member.",
		});
		expect(await testerTables("crafted")).toEqual([]);
	});

	it("take one at a time, so a second try of a step doesn't trip over the first", async () => {
		await addTeams();
		await backUp("made", { sources: ["app"] });
		const [snapshot] = await (await repository()).snapshots();
		const tester = testerFor(env, "app");
		const both = await Promise.all([
			tester.restore("app", snapshot ?? ""),
			tester.restore("app", snapshot ?? ""),
		]);
		expect(both.map((test) => test.error ?? "passed")).toEqual(["passed", "passed"]);
	});

	it("fail a row SQLite refuses, naming the table and column but no value", async () => {
		const { lines } = await dumpSqlite(d1Reader(env.SOURCE_DB));
		const person = lines.find((line) => line.startsWith('{"k":"row","t":"person"')) ?? "";
		const at = lines.indexOf(person);
		const ended = (line: string) =>
			line.replace(/"rows":(\d+)/, (_, n: string) => `"rows":${Number(n) + 1}`);
		const twice = [...lines.slice(0, at), person, ...lines.slice(at)].map((line) =>
			line.startsWith('{"k":"end"') ? ended(line) : line,
		);
		const snapshot = await commitDump("twice", twice);

		const test = await testerFor(env, "twice").restore("twice", snapshot);
		expect(test.error).toMatch(
			/^INSERT INTO "person" failed: UNIQUE constraint failed: person\.id/,
		);
		expect(test.error).not.toContain("example.com");
		expect(await testerTables("twice")).toEqual([]);
	});

	it("fail a dump that stops before its end", async () => {
		const { lines } = await dumpSqlite(d1Reader(env.SOURCE_DB));
		const snapshot = await commitDump("cut", lines.slice(0, -1));
		const test = await testerFor(env, "cut").restore("cut", snapshot);
		expect(test.error).toBe("The dump stops before its end: it is incomplete.");
		expect(await testerTables("cut")).toEqual([]);
	});

	it("reports an invalid file hash before a dump format error", async () => {
		const source = "wrong-hash";
		const repo = await Repository.init(new R2Store(env.VAULT, `${source}/`), env.BACKUP_KEY);
		const { entry } = await repo.writeFile("database.jsonl", utf8("{\n"));
		const snapshot = await repo.commit({ kind: "d1", name: source }, [
			{ ...entry, sha256: "0".repeat(64) },
		]);
		const result = await testerFor(env, source).restore(source, snapshot.name);
		expect(result.error).toBe("database.jsonl doesn't match its manifest.");
		expect(await testerTables(source)).toEqual([]);
	});

	it("restore a dump cut into many chunks, between lines and inside characters", async () => {
		// Irregular text, so the chunks' cuts don't fall in the same place in every row. The letters
		// come from a small generator with a seed of its own: a formula of the row and the column
		// repeats every few letters, and then every cut can fall at the same place in the pattern.
		// oxlint-disable-next-line typescript/no-misused-spread -- whole code points are what is wanted
		const letters = [..."ğüşıöç aeß🙂"];
		let seed = 20261118;
		const next = () => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed >>> 16;
		};
		const note = (i: number) =>
			Array.from({ length: 300 + i * 11 }, () => letters[next() % letters.length]).join("");
		await env.SOURCE_DB.batch(
			Array.from({ length: 60 }, (_, i) =>
				env.SOURCE_DB.prepare("INSERT INTO person (id, email, note) VALUES (?1, ?2, ?3)").bind(
					100 + i,
					`p${i}@example.com`,
					note(i),
				),
			),
		);
		const { lines } = await dumpSqlite(d1Reader(env.SOURCE_DB));
		// The cuts depend on the repository's id, which is random, so this one's is given: the same
		// text is cut at the same places every time, and what is asked of the cuts below holds or
		// fails for good.
		const repo = await repositoryWithId(
			new R2Store(env.VAULT, "chunked/"),
			"5eed0000c0ffee00000000000000cdc1",
			{ min: 128, avg: 512, max: 2048 },
		);
		const { entry } = await repo.writeFile("database.jsonl", utf8(joinLines(lines)));
		const chunks = await repo.readFileChunks(entry);
		expect(chunks.length).toBeGreaterThan(20);
		expect(fromUtf8(concat(...chunks))).toBe(joinLines(lines));
		// Some chunk starts in the middle of a character: a UTF-8 continuation byte.
		expect(chunks.some((chunk) => ((chunk[0] ?? 0) & 0xc0) === 0x80)).toBe(true);
		const snapshot = (await repo.commit({ kind: "d1", name: "chunked" }, [entry], {})).name;

		const test = await testerFor(env, "chunked").restore("chunked", snapshot);
		expect(test).toMatchObject({ passed: true, tables: 1, rows: 63, size: entry.size });
		expect(await testerTables("chunked")).toEqual([]);
	});

	it("read RESTORE_TEST_DAYS as whole days", () => {
		expect(testInterval(undefined)).toBe(30);
		expect(testInterval("")).toBe(30);
		expect(testInterval("7")).toBe(7);
		for (const bad of ["0", "1.5", "a week", "400"]) {
			expect(() => testInterval(bad), bad).toThrow("RESTORE_TEST_DAYS must be");
		}
	});
});

describe("a source that became empty", () => {
	/** Backs up, empties the source, backs up again, and says what was left. */
	async function emptied(source: string, empty: () => Promise<unknown>) {
		expect((await backUp(`${source}-full`, { sources: [source] })).ended).toBe("complete");
		const before = await (await repository(source)).snapshots();
		await empty();
		const result = await backUp(`${source}-empty`, { sources: [source] });
		const error = await env.CATALOG.prepare("SELECT status, error FROM run WHERE instance = ?1")
			.bind(`${source}-empty`)
			.first<{ status: string; error: string | null }>();
		return {
			ended: result.ended,
			...error,
			before,
			after: await (await repository(source)).snapshots(),
		};
	}

	it("fails a database with no tables, and keeps the last snapshot as the newest", async () => {
		const run = await emptied("app", () => env.SOURCE_DB.prepare("DROP TABLE person").run());
		expect(run).toMatchObject({ ended: "errored", status: "failed" });
		expect(run.error).toContain("no tables to back up");
		expect(run.after).toEqual(run.before);
	});

	it("fails an app that lists no objects", async () => {
		await env.APP_SEED.add("one", ["CREATE TABLE t (x)", "INSERT INTO t VALUES (1)"]);
		const run = await emptied("objects", () => env.APP_SEED.clear());
		expect(run).toMatchObject({ ended: "errored", status: "failed" });
		expect(run.error).toContain("no objects to back up");
		expect(run.after).toEqual(run.before);
	});

	it("fails a bucket with no objects", async () => {
		await env.FILES.put("one.txt", "one");
		const run = await emptied("files", () => env.FILES.delete("one.txt"));
		expect(run).toMatchObject({ ended: "errored", status: "failed" });
		expect(run.after).toEqual(run.before);
	});

	it("fails a namespace with no keys", async () => {
		await env.CACHE.put("one", "1");
		const run = await emptied("cache", () => env.CACHE.delete("one"));
		expect(run).toMatchObject({ ended: "errored", status: "failed" });
		expect(run.after).toEqual(run.before);
	});

	it("leaves a database that never had a table ok", async () => {
		await env.SOURCE_DB.prepare("DROP TABLE person").run();
		expect((await backUp("bare-one", { sources: ["app"] })).ended).toBe("complete");
		expect((await backUp("bare-two", { sources: ["app"] })).ended).toBe("complete");
		expect(await alerts()).toEqual([]);
	});

	it("leaves a source that was always empty ok", async () => {
		expect((await backUp("empty-one", { sources: ["files"] })).ended).toBe("complete");
		expect((await backUp("empty-two", { sources: ["files"] })).ended).toBe("complete");
		expect(await alerts()).toEqual([]);
	});

	it("isn't pruned of the last snapshot that held something", async () => {
		// As a repository made before empty snapshots were refused: a newer, empty one.
		const store = new R2Store(env.VAULT, "app/");
		const made = await Repository.init(store, env.BACKUP_KEY);
		const source = { kind: "d1", name: "app" };
		const { entry } = await made.writeFile("database.jsonl", utf8("x"));
		const day = (n: number) => new Date(Date.UTC(2026, 10, n, 3));
		const full = await made.commit(source, [entry], { tables: 1 }, day(1));
		const empty = await made.commit(source, [entry], { tables: 0 }, day(2));
		await pruneCopy(store, env.BACKUP_KEY, { last: 1, daily: 0, weekly: 0, monthly: 0 });
		expect(await made.snapshots()).toEqual([full.name, empty.name]);
	});
});

describe("a warning on a backup that was made", () => {
	it("says that a source shrank to a small part", async () => {
		const add = (id: number) =>
			env.SOURCE_DB.prepare("INSERT INTO person (id, email) VALUES (?1, ?2)").bind(id, `${id}@x`);
		await env.SOURCE_DB.batch(Array.from({ length: 30 }, (_, i) => add(100 + i)));
		await backUp("large", { sources: ["app"] });
		await env.SOURCE_DB.prepare("DELETE FROM person WHERE id > 1").run();
		expect((await backUp("small", { sources: ["app"] })).ended).toBe("complete");
		const alert = await env.CATALOG.prepare("SELECT subject, text FROM alert WHERE key = ?1")
			.bind("run:small")
			.first<{ subject: string; text: string }>();
		expect(alert?.subject).toContain("with a warning");
		expect(alert?.text).toContain("It holds 1 rows");
	});

	it("says that a bucket's newest snapshot didn't open", async () => {
		await env.FILES.put("one.txt", "one");
		await backUp("sound", { sources: ["files"] });
		const [name] = await (await repository("files")).snapshots();
		await env.VAULT.put(`files/snapshots/${name}`, "damaged");
		await backUp("damaged", { sources: ["files"] });
		const alert = await env.CATALOG.prepare("SELECT text FROM alert WHERE key = ?1")
			.bind("run:damaged")
			.first<{ text: string }>();
		expect(alert?.text).toContain("didn't open, so every object was read again");
	});
});

describe("the copy outside Cloudflare", () => {
	it("holds what the vault's snapshots need, as sealed, and a later run sends only what is new", async () => {
		await backUp("one", { sources: ["app"] });
		const vault = new R2Store(env.VAULT, "app/");
		const keys = await keysOf(copyOf());
		expect(keys).toEqual(await keysOf(vault));
		let size = 0;
		for (const key of keys) {
			const sealed = await vault.get(key);
			expect(await copyOf().get(key), key).toEqual(sealed);
			size += sealed?.length ?? 0;
		}
		// The backup key opens it on its own, and its snapshot restores to the same rows.
		const copy = await Repository.open(copyOf(), env.BACKUP_KEY);
		const [name] = await copy.snapshots();
		expect([name]).toEqual(await (await repository()).snapshots());
		await restore(copy, name ?? "");
		const original = await env.SOURCE_DB.prepare(PEOPLE_QUERY).all();
		expect((await env.RESTORE_DB.prepare(PEOPLE_QUERY).all()).results).toEqual(original.results);
		expect(await copies()).toEqual([
			{
				run: "one/app",
				source: "app",
				copied_at: expect.any(Number),
				status: "ok",
				object_count: keys.length,
				size,
				snapshot_count: 1,
				forgotten: 0,
				held_snapshots: 0,
				deleted_chunks: 0,
				held_chunks: 0,
				error: null,
			},
		]);

		await env.SOURCE_DB.prepare("UPDATE person SET note = 'changed' WHERE id = 2").run();
		await backUp("two", { sources: ["app"] });
		// The new chunk and manifest went, and the copy let the day's older snapshot go, as the vault did.
		expect(await keysOf(copyOf())).toEqual(await keysOf(vault));
		const [, second] = await copies();
		expect(second).toMatchObject({
			run: "two/app",
			status: "ok",
			object_count: 2,
			snapshot_count: 1,
			forgotten: 1,
			deleted_chunks: 1,
		});
		expect((await offsite("/__objects")).puts).toBe(keys.length + 2);
	});

	it("keeps a snapshot the vault lost, until its own retention lets it go", async () => {
		// A snapshot from two days ago, which the policy keeps.
		const made = await Repository.init(new R2Store(env.VAULT, "app/"), env.BACKUP_KEY);
		const { lines } = await dumpSqlite(d1Reader(env.SOURCE_DB));
		const { entry } = await made.writeFile("database.jsonl", utf8(joinLines(lines)));
		const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
		const old = (await made.commit({ kind: "d1", name: "app" }, [entry], {}, twoDaysAgo)).name;
		await backUp("one", { sources: ["app"] });

		// The vault loses it.
		await (await repository()).forget(old);
		await env.SOURCE_DB.prepare("UPDATE person SET note = 'changed' WHERE id = 2").run();
		await backUp("two", { sources: ["app"] });

		const kept = await (await repository()).snapshots();
		expect(kept).toHaveLength(1);
		const copy = await Repository.open(copyOf(), env.BACKUP_KEY);
		expect(await copy.snapshots()).toEqual([old, ...kept]);
		await restore(copy, old);
		const note = await env.RESTORE_DB.prepare("SELECT note FROM person WHERE id = 2").first("note");
		expect(note).toBe("Grüße, 🙂");
	});

	it("fails and is alerted when the bucket refuses it, and the backup stays in the vault", async () => {
		await offsite("/__fail", "1");
		const result = await backUp("refused", { sources: ["app"] });
		expect(result.ended).toBe("errored");
		expect(result.error?.message).toContain("The copy of app outside Cloudflare failed.");
		expect(await runs()).toEqual([expect.objectContaining({ source: "app", status: "ok" })]);
		expect(await (await repository()).snapshots()).toHaveLength(1);
		expect(await copies()).toEqual([
			expect.objectContaining({
				run: "refused/app",
				status: "failed",
				object_count: 0,
				snapshot_count: null,
				error: expect.stringContaining("403 (AccessDenied)"),
			}),
		]);
		const [alert] = await alerts();
		expect(alert?.subject).toBe("Gateweave Backup: the copy of app outside Cloudflare failed");
		const text = String(alert?.text).split("\n");
		expect(text.slice(3, 6)).toEqual([
			"app   Copy failed",
			expect.stringMatching(
				/^ {6}Snapshot \d{8}T\S+ was made, restored and counted by a restore test, but copying it outside Cloudflare failed\. It is in the vault\.$/,
			),
			expect.stringContaining("403 (AccessDenied)"),
		]);

		// The next run sends what this one didn't.
		await backUp("again", { sources: ["app"] });
		expect(await keysOf(copyOf())).toEqual(await keysOf(new R2Store(env.VAULT, "app/")));
	});

	it("counts what a lock on its bucket keeps, and leaves it for a later run", async () => {
		await backUp("one", { sources: ["app"] });
		await offsite("/__lock", JSON.stringify((await offsite("/__objects")).keys));
		await env.SOURCE_DB.prepare("UPDATE person SET note = 'changed' WHERE id = 2").run();
		const result = await backUp("two", { sources: ["app"] });
		expect(result.ended).toBe("complete");
		const [, second] = await copies();
		expect(second).toMatchObject({
			status: "ok",
			snapshot_count: 2,
			forgotten: 0,
			held_snapshots: 1,
			deleted_chunks: 0,
			held_chunks: 0,
		});
		expect(await (await Repository.open(copyOf(), env.BACKUP_KEY)).snapshots()).toHaveLength(2);
	});

	it("fails the copy when a delete refusal is not a retention lock", async () => {
		await backUp("one", { sources: ["app"] });
		await offsite("/__refuse", JSON.stringify((await offsite("/__objects")).keys));
		await env.SOURCE_DB.prepare("UPDATE person SET note = 'changed' WHERE id = 2").run();
		const result = await backUp("two", { sources: ["app"] });
		expect(result.ended).toBe("errored");
		expect(result.error?.message).toContain("The copy of app outside Cloudflare failed.");
		const [, second] = await copies();
		expect(second).toMatchObject({
			run: "two/app",
			status: "failed",
			forgotten: null,
			held_snapshots: null,
			held_chunks: null,
			error: expect.stringContaining("403 (AccessDenied)"),
		});
	});

	it("leaves a copy of another repository as it is", async () => {
		await backUp("one", { sources: ["app"] });
		const before = await keysOf(copyOf());
		// The vault's repository is lost, and the next run makes a new one.
		const lost = await env.VAULT.list({ prefix: "app/" });
		await env.VAULT.delete(lost.objects.map((o) => o.key));
		const result = await backUp("two", { sources: ["app"] });
		expect(result.ended).toBe("errored");
		expect(await (await repository()).snapshots()).toHaveLength(1);
		const [, second] = await copies();
		expect(second).toMatchObject({
			status: "failed",
			object_count: 0,
			error: expect.stringContaining("The copy holds another repository than the vault"),
		});
		expect(await keysOf(copyOf())).toEqual(before);
	});

	it("goes in steps, chunks first and manifests last", async () => {
		const vault = new R2Store(env.VAULT, "app/");
		const repo = await Repository.init(vault, env.BACKUP_KEY, {
			chunker: { min: 128, avg: 512, max: 2048 },
		});
		// Rows that differ, so no two chunks are the same.
		const rows = Array.from({ length: 600 }, (_, n) => `row ${n}: ${(n * 7919) % 104729} ünïcode`);
		const { entry } = await repo.writeFile("database.jsonl", utf8(rows.join("\n")));
		await repo.commit({ kind: "d1", name: "app" }, [entry], {});
		const needed = await repo.neededKeys();
		expect(needed.length).toBeGreaterThan(6);

		const steps: { copied: number; done: boolean; keys: string[] }[] = [];
		for (let done = false; !done; ) {
			const progress = await copyNew(repo, vault, copyOf(), { objects: 3, bytes: Infinity });
			done = progress.done;
			steps.push({ copied: progress.copied, done, keys: await keysOf(copyOf()) });
		}
		expect(steps.at(-1)?.keys).toEqual([...needed].sort());
		expect(steps.slice(0, -1).every((step) => step.copied === 3 && !step.done)).toBe(true);
		// Until the last chunk is there, the copy holds no manifest.
		for (const step of steps) {
			const chunks = step.keys.filter((key) => key.startsWith("data/")).length;
			const manifests = step.keys.filter((key) => key.startsWith("snapshots/")).length;
			if (manifests > 0) expect(chunks).toBe(new Set(entry.chunks).size);
		}
		expect(await copyNew(repo, vault, copyOf())).toEqual({ copied: 0, bytes: 0, done: true });
	});

	it("is set by COPY_TO, with an https endpoint and a key", () => {
		const keys = { COPY_ACCESS_KEY_ID: "id", COPY_SECRET_ACCESS_KEY: "secret" };
		const at = { COPY_ENDPOINT: "https://s3.example", ...keys };
		expect(copyTarget({})).toBeUndefined();
		expect(copyTarget({ COPY_TO: " ", ...at })).toBeUndefined();
		expect(copyTarget({ COPY_TO: "s3://bucket/backups", ...at })?.location).toBe(
			"s3://bucket/backups",
		);
		const wrong: [Record<string, string>, string][] = [
			[{ COPY_TO: "bucket", ...at }, "COPY_TO: bucket isn't an s3:// location."],
			[{ COPY_TO: "s3://bucket", ...keys }, "COPY_TO needs COPY_ENDPOINT"],
			[{ COPY_TO: "s3://bucket", ...at, COPY_ENDPOINT: "http://s3.example" }, "https URL"],
			[
				{ COPY_TO: "s3://bucket", COPY_ENDPOINT: "https://s3.example" },
				"COPY_TO needs the secrets",
			],
		];
		for (const [setting, message] of wrong) {
			expect(() => copyTarget(setting), message).toThrow(CopyConfigError);
			expect(() => copyTarget(setting), message).toThrow(message);
		}
	});
});

describe("alerts", () => {
	const HOUR = 60 * 60 * 1000;
	const ALERT: Alert = {
		key: "run:x",
		subject: "Gateweave Backup: a test",
		text: "One\nTwo",
		html: "<p>One</p>",
	};
	/** A webhook secret for these tests only: 32 bytes, "gateweave backup alert tests 01!". */
	const SECRET = "whsec_Z2F0ZXdlYXZlIGJhY2t1cCBhbGVydCB0ZXN0cyAwMSE=";

	/** An EMAIL binding that keeps what it was given, or fails as Email Service does. */
	function mailbox(error?: Error & { code?: string }) {
		const sent: unknown[] = [];
		const binding = {
			async send(message: unknown) {
				if (error) throw error;
				sent.push(message);
				return { messageId: "test" };
			},
		} as unknown as SendEmail;
		return { binding, sent };
	}

	async function startedRun(source: string, ago: number, status: "running" | "ok") {
		const at = Date.now() - ago;
		await env.CATALOG.prepare(
			"INSERT INTO run (id, instance, source, started_at, status) VALUES (?1, ?1, ?2, ?3, ?4)",
		)
			.bind(`${source}-${at}`, source, at, status)
			.run();
	}

	it("go by email and by a webhook signed as Standard Webhooks signs one", async () => {
		const { binding, sent } = mailbox();
		const destinations = destinationsOf({
			ALERT_FROM: "Gateweave Backup <backup@example.com>",
			ALERT_TO: " owner@example.com, second@example.org ",
			ALERT_WEBHOOK_URL: "https://hooks.example/backup",
			ALERT_WEBHOOK_SECRET: SECRET,
			EMAIL: binding,
		});
		const requests: Request[] = [];
		const at = new Date("2026-11-12T09:17:00Z");
		const went = await deliver(ALERT, destinations, at, async (input, init) => {
			requests.push(new Request(input, init));
			return new Response(null, { status: 204 });
		});

		expect(went).toEqual(["email", "webhook"]);
		expect(sent).toEqual([
			{
				from: { name: "Gateweave Backup", email: "backup@example.com" },
				to: ["owner@example.com", "second@example.org"],
				subject: ALERT.subject,
				text: ALERT.text,
				html: ALERT.html,
			},
		]);
		const [request] = requests;
		if (!request) throw new Error("The webhook wasn't called.");
		expect(request.url).toBe("https://hooks.example/backup");
		const body = await request.text();
		expect(JSON.parse(body)).toEqual({
			type: "backup.alert",
			timestamp: "2026-11-12T09:17:00.000Z",
			data: { key: "run:x", subject: ALERT.subject, text: ALERT.text },
		});
		const id = request.headers.get("webhook-id");
		const timestamp = request.headers.get("webhook-timestamp");
		expect(id).toMatch(/^msg_[A-Za-z0-9_-]+$/);
		expect(timestamp).toBe(String(at.getTime() / 1000));
		// Checked as a receiver would, from the secret alone.
		const raw = Uint8Array.from(atob(SECRET.slice("whsec_".length)), (c) => c.charCodeAt(0));
		const key = await crypto.subtle.importKey(
			"raw",
			raw,
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["verify"],
		);
		const signature = request.headers.get("webhook-signature") ?? "";
		expect(signature).toMatch(/^v1,/);
		const mac = Uint8Array.from(atob(signature.slice(3)), (c) => c.charCodeAt(0));
		const signed = new TextEncoder().encode(`${id}.${timestamp}.${body}`);
		expect(await crypto.subtle.verify("HMAC", key, mac, signed)).toBe(true);
	});

	it("warn when they have nowhere to go, in a run and in the daily check", async () => {
		expect(nowhereWarning({})).toBe(NO_DESTINATION);
		expect(nowhereWarning({ ALERT_FROM: " ", ALERT_TO: "" })).toBe(NO_DESTINATION);
		const { binding } = mailbox();
		const email = { ALERT_FROM: "backup@example.com", ALERT_TO: "owner@example.com" };
		expect(nowhereWarning({ ...email, EMAIL: binding })).toBeUndefined();
		const webhook = { ALERT_WEBHOOK_URL: "https://hooks.example/", ALERT_WEBHOOK_SECRET: SECRET };
		expect(nowhereWarning(webhook)).toBeUndefined();
		// A half-set or wrong destination is none: the warning says what is wrong with it.
		expect(nowhereWarning({ ALERT_TO: "owner@example.com" })).toContain(
			"Email alerts need both ALERT_FROM and ALERT_TO.",
		);
		expect(nowhereWarning({ ALERT_WEBHOOK_URL: "hooks.example" })).toContain(
			"ALERT_WEBHOOK_URL isn't a URL.",
		);
		// One that works is somewhere to go, whatever is wrong with the other.
		expect(nowhereWarning({ ...webhook, ALERT_TO: "owner@example.com" })).toBeUndefined();

		// The test Worker sets no destination, like a deploy that follows the Quick start without
		// its alert step. A warning, not a refusal: the run still completes.
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const result = await backUp("nowhere", { sources: ["app"] }, undefined, async (instance) => {
				expect(await instance.waitForStepResult({ name: "alerts: nowhere to send" })).toBe(
					NO_DESTINATION,
				);
			});
			expect(result).toMatchObject({ ended: "complete", output: [{ status: "ok" }] });
			expect(await checkBackups(env, Date.now())).toMatchObject({ warning: NO_DESTINATION });
			expect(warn).toHaveBeenCalledWith(NO_DESTINATION);
		} finally {
			warn.mockRestore();
		}
	});

	it("go nowhere when nothing is set up, and refuse a setting that is there but wrong", () => {
		expect(destinationsOf({})).toEqual({});
		expect(destinationsOf({ ALERT_FROM: " ", ALERT_TO: "" })).toEqual({});
		const { binding } = mailbox();
		const wrong: [Parameters<typeof destinationsOf>[0], string][] = [
			[{ ALERT_FROM: "backup@example.com", EMAIL: binding }, "need both ALERT_FROM and ALERT_TO"],
			[{ ALERT_TO: "owner@example.com", EMAIL: binding }, "need both ALERT_FROM and ALERT_TO"],
			[
				{ ALERT_FROM: "backup@example.com", ALERT_TO: "owner@example.com" },
				"need the EMAIL binding",
			],
			[
				{ ALERT_FROM: "Backup <nobody>", ALERT_TO: "owner@example.com", EMAIL: binding },
				"ALERT_FROM isn't an email address",
			],
			[
				{ ALERT_FROM: "backup@example.com", ALERT_TO: "owner; boss@example.com", EMAIL: binding },
				"ALERT_TO must be email addresses",
			],
			[{ ALERT_WEBHOOK_URL: "hooks.example" }, "ALERT_WEBHOOK_URL isn't a URL"],
			[
				{ ALERT_WEBHOOK_URL: "http://hooks.example/", ALERT_WEBHOOK_SECRET: SECRET },
				"must be https",
			],
			[{ ALERT_WEBHOOK_URL: "https://hooks.example/" }, "ALERT_WEBHOOK_SECRET must be"],
			[
				{ ALERT_WEBHOOK_URL: "https://hooks.example/", ALERT_WEBHOOK_SECRET: "whsec_c2hvcnQ=" },
				"ALERT_WEBHOOK_SECRET must be",
			],
		];
		for (const [settings, message] of wrong) {
			expect(() => destinationsOf(settings), JSON.stringify(settings)).toThrow(message);
		}
	});

	it("say what Email Service and the webhook answered, and never an address", async () => {
		const refused = Object.assign(new Error("owner@example.com is suppressed"), {
			code: "E_RECIPIENT_SUPPRESSED",
		});
		const settings = { ALERT_FROM: "backup@example.com", ALERT_TO: "owner@example.com" };
		const email = destinationsOf({ ...settings, EMAIL: mailbox(refused).binding });
		await expect(deliver(ALERT, email, new Date())).rejects.toThrow(
			/^The alert email wasn't sent: E_RECIPIENT_SUPPRESSED\.$/,
		);
		const hook = destinationsOf({
			ALERT_WEBHOOK_URL: "https://hooks.example/",
			ALERT_WEBHOOK_SECRET: SECRET,
		});
		const status = (code: number) => async () => new Response(null, { status: code });
		await expect(deliver(ALERT, hook, new Date(), status(500))).rejects.toThrow(
			"The alert webhook answered 500.",
		);
		const offline = async () => Promise.reject(new TypeError("Network connection lost."));
		await expect(deliver(ALERT, hook, new Date(), offline)).rejects.toThrow(
			"The alert webhook answered nothing.",
		);
	});

	/** Both destinations, with the webhook answering as `status` says at each call. */
	function bothDestinations(binding: SendEmail, status: () => number) {
		const settings = {
			...env,
			ALERT_FROM: "backup@example.com",
			ALERT_TO: "owner@example.com",
			ALERT_WEBHOOK_URL: "https://hooks.example/",
			ALERT_WEBHOOK_SECRET: SECRET,
			EMAIL: binding,
		} as unknown as Env;
		let posts = 0;
		const send = async () => {
			posts += 1;
			return new Response(null, { status: status() });
		};
		return { settings, send, posts: () => posts };
	}

	it("mail once however often the webhook fails, and go there when it works again", async () => {
		const { binding, sent } = mailbox();
		let status = 500;
		const { settings, send, posts } = bothDestinations(binding, () => status);
		await recordAlert(env.CATALOG, ALERT, Date.now());

		for (let tries = 0; tries < 5; tries++) {
			await expect(sendAlert(settings, ALERT, Date.now, send)).rejects.toThrow("answered 500");
		}
		expect(sent).toHaveLength(1);
		expect(await alerts()).toEqual([expect.objectContaining({ sent_to: "email", sent_at: null })]);

		status = 204;
		await expect(sendAlert(settings, ALERT, Date.now, send)).resolves.toEqual(["email", "webhook"]);
		expect(sent).toHaveLength(1);
		expect(posts()).toBe(6);
		expect(await alerts()).toEqual([
			expect.objectContaining({ sent_to: "email,webhook", sent_at: expect.any(Number) }),
		]);
	});

	it("go once when two send them at the same time", async () => {
		const { binding, sent } = mailbox();
		const { settings, send, posts } = bothDestinations(binding, () => 204);
		await recordAlert(env.CATALOG, ALERT, Date.now());

		await Promise.allSettled([
			sendAlert(settings, ALERT, Date.now, send),
			sendAlert(settings, ALERT, Date.now, send),
		]);
		expect(sent).toHaveLength(1);
		expect(posts()).toBe(1);
	});

	it("are left to the sender that holds them, and taken over once its claim ran out", async () => {
		const { binding, sent } = mailbox();
		const { settings, send } = bothDestinations(binding, () => 204);
		await recordAlert(env.CATALOG, ALERT, Date.now());
		const now = Date.now();
		// A sender that was cut off after its claim.
		await env.CATALOG.prepare("UPDATE alert SET sending_until = ?1")
			.bind(now + 60_000)
			.run();

		await expect(sendAlert(settings, ALERT, () => now, send)).rejects.toThrow("being sent");
		for (const source of ["app", "broken", "objects", "files", "cache"]) {
			await startedRun(source, HOUR, "ok");
		}
		await expect(checkBackups(settings, now, send)).resolves.toMatchObject({ sent: 0 });
		expect(sent).toEqual([]);

		await expect(checkBackups(settings, now + 60_000, send)).resolves.toMatchObject({ sent: 1 });
		expect(sent).toHaveLength(1);
		expect(await alerts()).toEqual([expect.objectContaining({ sent_to: "email,webhook" })]);
	});

	it("go out when a run asks for one, though nothing failed", async () => {
		const result = await backUp("asked-for", { sources: ["app"], alert: true });
		expect(result.ended).toBe("complete");
		expect(await alerts()).toEqual([
			expect.objectContaining({
				key: "run:asked-for",
				subject: "Gateweave Backup: every backup was made (a test alert)",
				sent_to: null,
			}),
		]);
	});

	it("reports unverified SQLite consistency in one automatic run alert", async () => {
		const table = "CREATE TABLE consistency_probe (body TEXT)";
		const row = "INSERT INTO consistency_probe VALUES ('private-row-sentinel')";
		await env.SOURCE_DB.batch([table, row].map((sql) => env.SOURCE_DB.prepare(sql)));
		await env.APP_SEED.add("private-object-a", [table, row]);
		await env.APP_SEED.add("private-object-b", [table, row]);
		await env.APP_SEED.add("private-object-stable", [
			...NOTES,
			"INSERT INTO note VALUES (1, 'stable')",
		]);

		// Use real SQLite rows and the default retry/fallback logic with a small page size.
		// A changed page counter stands in for writes interleaved with the Workflow's reads.
		const dump = core.dumpSqliteTo;
		using spy = vi.spyOn(core, "dumpSqliteTo").mockImplementation((reader, write) =>
			dump(
				{
					async readTogether(statements) {
						const results = await reader.readTogether(statements);
						if (
							statements[0]?.includes('FROM "consistency_probe"') &&
							statements[0].includes(" LIMIT ")
						) {
							results[1] = [{ t: Number(results[1]?.[0]?.t) + 1 }];
						}
						return results;
					},
				},
				write,
				{ pageBytes: 16 },
			),
		);
		const { binding, sent } = mailbox();
		const email = {
			EMAIL: binding,
			ALERT_FROM: "Gateweave Backup <backup@gateweave.com>",
			ALERT_TO: "owner@example.com",
		} satisfies Pick<Env, "EMAIL" | "ALERT_FROM" | "ALERT_TO">;
		const send = alerting.sendAlert;
		using sender = vi
			.spyOn(alerting, "sendAlert")
			.mockImplementation((context, alert) => send({ ...context, ...email }, alert));
		const result = await backUp("unverified", { sources: ["app", "objects", "files"] });
		expect(spy).toHaveBeenCalled();
		const [d1, objects] = await Promise.all([repository(), repository("objects")]);
		const [d1Name] = await d1.snapshots();
		const [objectsName] = await objects.snapshots();
		if (!d1Name || !objectsName) throw new Error("The SQLite snapshots weren't made.");
		expect((await d1.manifest(d1Name)).meta).toEqual({
			tables: 2,
			rows: 4,
			empty: [],
			consistent: false,
		});
		expect((await objects.manifest(objectsName)).meta).toEqual({
			objects: 3,
			tables: 4,
			rows: 3,
			empty: [],
			inconsistent: ["private-object-a", "private-object-b"],
		});
		expect(result).toEqual({
			ended: "complete",
			output: [
				{
					source: "app",
					status: "ok",
					snapshot: d1Name,
					test: "passed",
					copy: "ok",
					consistencyWarning: { kind: "d1" },
				},
				{
					source: "objects",
					status: "ok",
					snapshot: objectsName,
					test: "passed",
					copy: "ok",
					consistencyWarning: { kind: "do", affectedObjects: 2 },
				},
				{
					source: "files",
					status: "ok",
					snapshot: expect.stringMatching(/^\d{8}T/),
					test: "passed",
					copy: "ok",
				},
			],
		});

		const recorded = await alerts();
		expect(recorded).toEqual([
			expect.objectContaining({
				key: "run:unverified",
				subject: "Gateweave Backup: point-in-time consistency was not verified",
				sent_at: expect.any(Number),
				sent_to: "email",
				error: null,
			}),
		]);
		for (const body of [String(recorded[0]?.text), String(recorded[0]?.html)]) {
			expect(body).toContain(
				`Snapshot ${d1Name}, restored and counted by a restore test, and copied outside Cloudflare. Point-in-time consistency was not verified for this database.`,
			);
			expect(body).toContain(
				`Snapshot ${objectsName}, restored and counted by a restore test, and copied outside Cloudflare. Point-in-time consistency was not verified for 2 Durable Objects.`,
			);
			expect(body.match(/Point-in-time consistency was not verified for/g)).toHaveLength(2);
			expect(body).not.toMatch(/private-object|private-row|consistency_probe/);
		}
		expect(sender).toHaveBeenCalledTimes(1);
		const message = {
			subject: String(recorded[0]?.subject),
			text: String(recorded[0]?.text),
			html: String(recorded[0]?.html),
		};
		await expect(
			send({ ...env, ...email }, { key: "run:unverified", ...message }),
		).resolves.toEqual([]);
		expect(sent).toEqual([expect.objectContaining(message)]);
		expect(await alerts()).toEqual(recorded);
	});

	it("that can't be sent stay in the catalog and go the next morning", async () => {
		const result = await backUp("unsent", { sources: ["app"], alert: true }, (m) =>
			m.mockStepError({ name: "alert: send" }, new Error("The alert webhook answered 503.")),
		);
		expect(result.ended).toBe("complete");
		expect(await alerts()).toEqual([
			expect.objectContaining({
				key: "run:unsent",
				sent_at: null,
				error: "The alert webhook answered 503.",
			}),
		]);

		await startedRun("broken", HOUR, "ok");
		await startedRun("objects", HOUR, "ok");
		await startedRun("files", HOUR, "ok");
		await startedRun("cache", HOUR, "ok");
		expect(await checkBackups(env, Date.now())).toEqual({
			late: false,
			sent: 0,
			warning: NO_DESTINATION,
		});
		// Nowhere to send, so it stays unsent.
		expect(await alerts()).toEqual([
			expect.objectContaining({ key: "run:unsent", sent_to: null, sent_at: null }),
		]);
	});

	it("say when a nightly backup didn't start, or didn't end", async () => {
		await startedRun("app", 30 * HOUR, "ok");
		await startedRun("broken", 6 * HOUR, "running");
		await startedRun("objects", 2 * HOUR, "ok");
		await startedRun("files", 2 * HOUR, "ok");
		await startedRun("cache", 2 * HOUR, "ok");
		const controller = createScheduledController({ scheduledTime: Date.now(), cron: "17 9 * * *" });
		await worker.scheduled(controller, env);

		const [late] = await alerts();
		expect(late).toMatchObject({
			key: expect.stringMatching(/^late:app=Late@\d+;broken=Stuck@\d+$/),
			subject: "Gateweave Backup: the backups of app and broken are late",
			sent_to: null,
		});
		const time = "\\d{1,2} [A-Z][a-z]{2} \\d{4}, \\d\\d:\\d\\d UTC";
		expect(String(late?.text).split("\n")).toEqual([
			"The backups of app and broken are late.",
			expect.stringMatching(new RegExp(`^Daily check · ${time}$`)),
			"",
			"app       Late",
			expect.stringMatching(new RegExp(`^ {10}No backup has started since ${time}\\.$`)),
			"broken    Stuck",
			expect.stringMatching(new RegExp(`^ {10}The backup that started ${time} hasn't ended\\.$`)),
			"objects   On time",
			expect.stringMatching(new RegExp(`^ {10}Last started ${time}\\.$`)),
			"files     On time",
			expect.stringMatching(new RegExp(`^ {10}Last started ${time}\\.$`)),
			"cache     On time",
			expect.stringMatching(new RegExp(`^ {10}Last started ${time}\\.$`)),
			"",
			"The nightly run didn't start, stopped part way, or failed. The Workflow's instances say which:",
			"  npx wrangler workflows instances list <your Workflow's name>",
			"",
			"--",
			expect.any(String),
			"",
		]);

		// Once, however often the check runs.
		expect(await checkBackups(env, Date.now())).toEqual({
			late: true,
			sent: 0,
			warning: NO_DESTINATION,
		});
		expect(await alerts()).toHaveLength(1);
	});

	it("alert malformed SOURCES and still retry earlier alerts", async () => {
		await recordAlert(
			env.CATALOG,
			runAlert(
				"before-bad-sources",
				[{ source: "app", status: "failed", error: "The database is missing." }],
				false,
				new Date(),
			),
			Date.now() - 1000,
		);
		const brokenEnv = { ...env, SOURCES: "not json" } as unknown as typeof env;
		const controller = createScheduledController({ scheduledTime: Date.now(), cron: "17 9 * * *" });
		await expect(worker.scheduled(controller, brokenEnv)).rejects.toThrow("SOURCES is not JSON.");

		const rows = await alerts();
		const day = new Date().toISOString().slice(0, 10);
		const config = rows.find((row) => row.key === `late:${day}`);
		expect(config?.subject).toBe("Gateweave Backup: the backup settings can't be read");
		expect(String(config?.text)).toContain("SOURCES can't be read: SOURCES is not JSON.");
		expect(String(config?.text)).toContain("Earlier alerts are retried meanwhile.");
		expect(rows.find((row) => row.key === "run:before-bad-sources")).toMatchObject({
			sent_to: null,
			error: null,
		});
	});

	it("read as a card in HTML, with every value they quote escaped", async () => {
		const at = new Date("2026-11-12T03:07:00Z");
		expect(when(at)).toBe("12 Nov 2026, 03:07 UTC");
		const alert = runAlert(
			"night",
			[
				{ source: "id", status: "ok", snapshot: "20261112T030700Z-a1", test: "passed" },
				{
					source: "track",
					status: "failed",
					error: `INSERT INTO "<script>" failed: 'a' & "b"`,
				},
			],
			false,
			at,
		);
		expect(alert.subject).toBe("Gateweave Backup: the backup of track failed");
		const html = alert.html ?? "";
		expect(html).toMatch(/^<!doctype html>/);
		expect(html).toContain("<title>Gateweave Backup: the backup of track failed</title>");
		expect(html).toContain("The backup of track failed</h1>");
		expect(html).toContain("Backup run · 12 Nov 2026, 03:07 UTC");
		expect(html).toContain(">Backed up</span>");
		expect(html).toContain(">Failed</span>");
		// The strip is red when anything failed.
		expect(html).toContain("background:#f04438");
		expect(html).not.toContain("<script>");
		expect(html).toContain(
			"INSERT INTO &quot;&lt;script&gt;&quot; failed: &#39;a&#39; &amp; &quot;b&quot;",
		);
		expect(alert.text).toContain(`INSERT INTO "<script>" failed: 'a' & "b"`);
		// Nothing for a mail client to load.
		expect(html).not.toMatch(/<img|<link|src=|url\(/);

		const good = runAlert("asked", [{ source: "id", status: "ok", snapshot: "s" }], true, at);
		expect(good.subject).toBe("Gateweave Backup: every backup was made (a test alert)");
		expect(good.html).toContain("background:#17b26a");
		expect(good.html).toContain("Test alert · 12 Nov 2026, 03:07 UTC");

		await startedRun("app", 2 * HOUR, "ok");
		await startedRun("broken", 30 * HOUR, "ok");
		await startedRun("objects", 2 * HOUR, "ok");
		await startedRun("files", 2 * HOUR, "ok");
		await startedRun("cache", 2 * HOUR, "ok");
		const late = await lateAlert(env, Date.now());
		expect(late?.subject).toBe("Gateweave Backup: the backup of broken is late");
		expect(late?.html).toContain("background:#f79009");
		expect(late?.html).toContain(">On time</span>");
		expect(late?.html).toContain(">Late</span>");
	});

	it("stay quiet while every source's backup is on time", async () => {
		await startedRun("app", 6 * HOUR, "ok");
		// A run cut off long ago is past, once a newer one ran.
		await startedRun("broken", 50 * HOUR, "running");
		await startedRun("broken", 20 * HOUR, "ok");
		await startedRun("broken", 2 * HOUR, "running");
		await startedRun("objects", 6 * HOUR, "ok");
		await startedRun("files", 6 * HOUR, "ok");
		await startedRun("cache", 6 * HOUR, "ok");
		expect(await checkBackups(env, Date.now())).toEqual({
			late: false,
			sent: 0,
			warning: NO_DESTINATION,
		});
		expect(await alerts()).toEqual([]);
	});
});

describe("Track signals", () => {
	const key = `gws_${"a".repeat(43)}`;
	const settings = {
		CATALOG: env.CATALOG,
		TRACK_EVENTS_URL: "https://track.example/api/events",
		TRACK_EVENTS_KEY: key,
	};

	async function signals(): Promise<TrackSignal[]> {
		return (await env.CATALOG.prepare("SELECT * FROM track_signal ORDER BY key").all<TrackSignal>())
			.results;
	}

	it("change nothing while the settings are unset", async () => {
		expect(trackOf({ CATALOG: env.CATALOG })).toBeUndefined();
		await reportRun({ CATALOG: env.CATALOG }, [{ source: "app", status: "failed" }]);
		expect(await sendTrackSignals({ CATALOG: env.CATALOG })).toEqual({ sent: 0, failed: 0 });
		expect(await signals()).toEqual([]);
	});

	it("open once per source and kind, then clear on the next success", async () => {
		const at = Date.parse("2026-11-28T10:00:00.000Z");
		const failed = [
			{ source: "app", status: "failed" as const },
			{ source: "objects", status: "ok" as const, test: "failed" as const, snapshot: "s1" },
		];
		expect(await queueRunSignals(env.CATALOG, failed, at)).toBe(2);
		expect(await queueRunSignals(env.CATALOG, failed, at + 1000)).toBe(0);
		expect(await signals()).toEqual([
			expect.objectContaining({
				key: "backup-failed:app",
				state: "open",
				title: "Backup of app failed",
			}),
			expect.objectContaining({
				key: "restore-test-failed:objects",
				state: "open",
				title: "Restore test of objects failed",
			}),
		]);

		const requests: Request[] = [];
		const send = (async (input: RequestInfo | URL, init?: RequestInit) => {
			requests.push(new Request(input, init));
			return new Response(null, { status: 200 });
		}) as typeof fetch;
		expect(await sendTrackSignals(settings, send)).toEqual({ sent: 2, failed: 0 });

		expect(
			await queueRunSignals(
				env.CATALOG,
				[
					{ source: "app", status: "ok" },
					{ source: "objects", status: "ok", test: "passed", snapshot: "s2" },
				],
				at + 2000,
			),
		).toBe(2);
		expect(await sendTrackSignals(settings, send)).toEqual({ sent: 2, failed: 0 });
		const bodies = await Promise.all(
			requests.map(async (request) => JSON.parse(await request.text())),
		);
		expect(bodies.map((body) => [body.key, body.state])).toEqual([
			["backup-failed:app", "open"],
			["restore-test-failed:objects", "open"],
			["backup-failed:app", "cleared"],
			["restore-test-failed:objects", "cleared"],
		]);
	});

	it("send no row content or secret, and never quote Track's answer", async () => {
		const secretSentinel = "whsec_private-row-content-sentinel";
		const at = Date.parse("2026-11-28T11:00:00.000Z");
		await queueRunSignals(
			env.CATALOG,
			[
				{
					source: "app",
					status: "failed",
					error: `failing statement held ${secretSentinel}`,
				},
			],
			at,
		);
		const requests: Request[] = [];
		const send = (async (input: RequestInfo | URL, init?: RequestInit) => {
			requests.push(new Request(input, init));
			return new Response("private answer body", { status: 500 });
		}) as typeof fetch;
		expect(await sendTrackSignals(settings, send)).toEqual({ sent: 0, failed: 1 });
		const [request] = requests;
		if (!request) throw new Error("Track wasn't called.");
		expect(request.headers.get("authorization")).toBe(`Bearer ${key}`);
		const body = await request.text();
		expect(body).not.toContain(key);
		expect(body).not.toContain(secretSentinel);
		expect(JSON.parse(body)).toMatchObject({
			key: "backup-failed:app",
			kind: "alert",
			state: "open",
			severity: "high",
			type: "backup-failed",
			subject: "app",
		});
		const [row] = await signals();
		expect(row?.error).toBe("Track answered 500.");
		expect(row?.error).not.toContain("private answer body");
	});

	it("keeps a recovery queued while an older signal is sending", async () => {
		const at = Date.parse("2026-11-28T11:00:00.000Z");
		await queueRunSignals(env.CATALOG, [{ source: "app", status: "failed" }], at);
		const started = Promise.withResolvers<void>();
		const acknowledge = Promise.withResolvers<void>();
		const sent: string[] = [];
		const send = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			const event = JSON.parse(String(init?.body)) as { state: string };
			sent.push(event.state);
			if (event.state === "open") {
				started.resolve();
				await acknowledge.promise;
			}
			return new Response(null, { status: 200 });
		}) as typeof fetch;

		const sending = sendTrackSignals(settings, send);
		await started.promise;
		try {
			await queueRunSignals(env.CATALOG, [{ source: "app", status: "ok" }], at);
			await sendTrackSignals(settings, send);
		} finally {
			acknowledge.resolve();
		}
		await sending;
		expect(sent).toEqual(["open"]);
		expect(await signals()).toEqual([
			expect.objectContaining({ state: "cleared", changed_at: at + 1, sent_at: null }),
		]);
		await sendTrackSignals(settings, send);
		expect(sent).toEqual(["open", "cleared"]);
	});

	it("open and clear late-backup signals from the daily check's states", async () => {
		const at = Date.parse("2026-11-28T12:00:00.000Z");
		expect(
			await queueLateSignals(
				env.CATALOG,
				[{ source: "app", late: true, detail: "No backup has started yet." }],
				at,
			),
		).toBe(1);
		expect(eventFor((await signals())[0] as TrackSignal)).toMatchObject({
			key: "backup-late:app",
			state: "open",
			severity: "medium",
			title: "Backup of app is late",
		});
		expect(await queueRunSignals(env.CATALOG, [{ source: "app", status: "ok" }], at + 1000)).toBe(
			1,
		);
		expect(await signals()).toEqual([
			expect.objectContaining({ key: "backup-late:app", state: "cleared", sent_at: null }),
		]);
	});
});

describe("the Worker", () => {
	it("answers no requests", async () => {
		const response = await exports.default.fetch("https://backup.example/");
		expect(response.status).toBe(404);
	});
});
