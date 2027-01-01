import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
	type WorkflowStepConfig,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
	BUCKET_INDEX,
	BucketIndexError,
	type BucketObject,
	bucketFile,
	chunkKey,
	DUMP_FILE,
	dumpSqliteTo,
	type FileEntry,
	holdsSomething,
	jsonValue,
	KV_INDEX,
	type KvEntry,
	kvFile,
	type Manifest,
	ObjectHeldError,
	type ObjectStore,
	objectFile,
	parseMasterKey,
	parseRetention,
	Repository,
	RepositoryError,
	readBucketIndex,
	retainApart,
	S3Error,
	SealError,
	type SqlReader,
	utf8,
	writeBucketIndex,
	writeKvIndex,
} from "@gateweave/backup-core";
import { when } from "./alert-message";
import {
	type Alert,
	AlertConfigError,
	nowhereWarning,
	runAlert,
	sendAlert,
	sourcesConfigAlert,
} from "./alerts";
import {
	type BackupService,
	d1Reader,
	describeKey,
	describeObject,
	isD1,
	isKV,
	isR2,
	isService,
	type ListedKvKey,
	listObjects,
	ObjectGone,
	objectReader,
	R2Store,
} from "./bindings";
import {
	failRun,
	finishRun,
	markAlertFailed,
	recordAlert,
	recordCopy,
	recordSnapshot,
	recordTest,
	releaseLock,
	renewLock,
	type SnapshotRecord,
	startRun,
	takeLock,
	testDue,
} from "./catalog";
import { CopyError, type CopyResult, copyNew, copyTarget, pruneCopy } from "./copy";
import { kvStep, kvStepKeys } from "./kv-steps";
import { type RestoreTestResult, testerFor, testInterval } from "./restore-test";
import {
	ConfigError,
	type D1Source,
	type KvSource,
	type ObjectsSource,
	parseSources,
	pickSources,
	type R2Source,
	type Source,
} from "./sources";
import { reportRun } from "./track";

/** A manual run may name its sources; a scheduled one backs up all of them. */
export interface BackupParams {
	sources?: string[];
	/** Restore-test each new snapshot, whether or not a test is due. */
	test?: boolean;
	/** Send the run's alert even if nothing failed, to see that alerts arrive. */
	alert?: boolean;
}

export interface SourceResult {
	source: string;
	status: "ok" | "failed";
	snapshot?: string;
	/** The SQLite dump fell back to a paged read whose point-in-time consistency was unverified. */
	consistencyWarning?: { kind: "d1" } | { kind: "do"; affectedObjects: number };
	/** What else to look at, though it didn't fail: a source much smaller than before, and the like. */
	warnings?: string[];
	/** How the restore test of the new snapshot went, when there was one. */
	test?: "passed" | "failed";
	error?: string;
	/** Why the restore test failed. */
	testError?: string;
	/** How the copy outside Cloudflare went, when COPY_TO names one. */
	copy?: "ok" | "failed";
	copyError?: string;
}

interface BackupRecord extends SnapshotRecord {
	consistencyWarning?: SourceResult["consistencyWarning"];
	warnings?: string[];
	/** What couldn't be backed up, by name: the snapshot is partial. */
	missing?: string[];
}

/** What a prune left and did. */
interface Pruned {
	remaining: string[];
	heldSnapshots: number;
	deleted: number;
	held: number;
}

/** What came back from a batch whose items were tried one at a time. */
interface Salvaged<T> {
	done: T[];
	failed: string[];
	/** Why the first of them failed. */
	reason: string;
}

/** Catalog writes are small, and D1 hiccups pass. */
const QUICK: WorkflowStepConfig = {
	retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
	timeout: "1 minute",
};

/** An alert waits out a mail or webhook hiccup of a few minutes, then gives up until the morning. */
const ALERT: WorkflowStepConfig = {
	retries: { limit: 4, delay: "30 seconds", backoff: "exponential" },
	timeout: "1 minute",
};

const NO_SOURCES = "Nothing to back up: this run had no sources. SOURCES lists them.";

/** How many of an app's objects one step backs up. A step that fails backs them up again. */
const OBJECTS_PER_STEP = 20;

/** One object's dump, written to the repository and waiting for the snapshot that names it. */
interface ObjectPart {
	name: string;
	entry: FileEntry;
	newBytes: number;
	tables: number;
	rows: number;
	empty: string[];
	/** Whether its rows were read at one moment; see dumpSqliteTo. */
	consistent: boolean;
}

/**
 * How many of a bucket's objects one step lists, and about how much its answer may hold: a step's
 * answer is kept, and has a limit of its own.
 */
const LIST_OBJECTS = 1000;
const LIST_BYTES = 512 * 1024;

/** How many reused chunks one step looks for in the vault, a request each. */
const CHECK_CHUNKS = 500;

/** How much of a bucket one step reads: this many objects, or bytes, whichever comes first. */
const READ_OBJECTS = 100;
const READ_BYTES = 256 * 1024 * 1024;

/** How many keys one list step asks KV for, and how many values one read step takes. */
const KV_LIST_KEYS = 200;
const KV_READ_KEYS = 5;

/** An object a listing found, with its file when the last snapshot holds these very bytes. */
interface ListedObject {
	object: BucketObject;
	entry?: FileEntry;
}

/** What the last snapshot of a bucket holds, by key. */
interface LastObjects {
	known: Map<string, { object: BucketObject; entry: FileEntry }>;
	/** Its name, when it didn't open. */
	unopened?: string;
}

/** Where a bucket's listing goes on: after a key, or from R2's cursor. */
interface ListFrom {
	after?: string;
	cursor?: string;
}

/** An object read into the repository, and what it cost. */
interface ReadObject {
	object: BucketObject;
	entry: FileEntry;
	newBytes: number;
}

/** A KV value read into the repository, and what it cost. */
interface ReadKey {
	object: KvEntry;
	entry: FileEntry;
	newBytes: number;
}

/** A dump reads the whole database and writes what changed; a retry starts it over. */
const HEAVY: WorkflowStepConfig = {
	retries: { limit: 3, delay: "2 minutes", backoff: "exponential" },
	timeout: "30 minutes",
};

/**
 * One backup run: for each source, a snapshot, then retention. Each source is on its own, so one
 * that fails doesn't stop the rest; the run fails at the end if any did, so it shows as failed.
 */
export class BackupWorkflow extends WorkflowEntrypoint<Env, BackupParams | undefined> {
	override async run(event: Readonly<WorkflowEvent<BackupParams | undefined>>, step: WorkflowStep) {
		// A step that throws NonRetryableError ends the instance before the alert can be written,
		// so a bad setting comes back as a value and the run throws after the alert.
		const read = await step.do("sources", QUICK, async () => {
			let parsed: Source[];
			try {
				parsed = parseSources(this.env.SOURCES);
			} catch (error) {
				if (error instanceof ConfigError) {
					return {
						kind: "bad-config" as const,
						message: `SOURCES can't be read: ${error.message}`,
					};
				}
				throw error;
			}
			try {
				return { kind: "sources" as const, sources: pickSources(parsed, event.payload?.sources) };
			} catch (error) {
				if (error instanceof ConfigError)
					return { kind: "bad-names" as const, message: error.message };
				throw error;
			}
		});
		if (read.kind === "bad-config") {
			await this.#alert(
				() =>
					sourcesConfigAlert(
						`run:${event.instanceId}`,
						read.message,
						`Backup run · ${when(new Date())}`,
					),
				step,
			);
			throw new Error(read.message);
		}
		if (read.kind === "bad-names") throw new ConfigError(read.message);
		const sources = read.sources;
		// A run with no sources completes, so say that it backed up nothing.
		if (sources.length === 0) {
			console.warn(NO_SOURCES);
			await step.do("sources: nothing to back up", QUICK, async () => NO_SOURCES);
		}
		const results: SourceResult[] = [];
		const force = event.payload?.test === true;
		for (const source of sources) {
			results.push(await this.#backUp(event.instanceId, source, step, force));
		}
		const failed = results.filter((r) => r.status === "failed").map((r) => r.source);
		const untested = results.filter((r) => r.test === "failed").map((r) => r.source);
		const uncopied = results.filter((r) => r.copy === "failed").map((r) => r.source);
		const problems = [
			...(failed.length > 0 ? [`The backup of ${failed.join(", ")} failed.`] : []),
			...(untested.length > 0 ? [`The restore test of ${untested.join(", ")} failed.`] : []),
			...(uncopied.length > 0
				? [`The copy of ${uncopied.join(", ")} outside Cloudflare failed.`]
				: []),
		];
		const asked = event.payload?.alert === true;
		const warned = results.some((r) => r.consistencyWarning || r.warnings);
		if (problems.length > 0 || asked || warned) {
			await this.#alert(() => runAlert(event.instanceId, results, asked, new Date()), step);
		}
		// Said in the run's steps and its log, every run, so a deploy without alerts is seen early.
		// A warning, not a failure: the backups themselves are fine.
		const nowhere = nowhereWarning(this.env);
		if (nowhere) {
			console.warn(nowhere);
			await step.do("alerts: nowhere to send", QUICK, async () => nowhere);
		}
		try {
			await step.do("track: report", ALERT, () => reportRun(this.env, results));
		} catch {
			// A queued signal stays unsent for the morning check if Track reporting fails.
		}
		// A run that made every snapshot but couldn't restore one shows as failed too.
		if (problems.length > 0) throw new Error(`${problems.join(" ")} The catalog says why.`);
		return results;
	}

	/**
	 * Keeps the alert in the catalog, then sends it. One that can't be sent stays there with why,
	 * and the next morning's check (alerts.ts) tries it again; the run goes on to end as it would.
	 */
	async #alert(make: () => Alert, step: WorkflowStep) {
		const db = this.env.CATALOG;
		// Made inside the step, so its time is the one kept, however often the run is replayed.
		const alert = await step.do("alert", QUICK, async () => {
			const made = make();
			await recordAlert(db, made, Date.now());
			return made;
		});
		try {
			await step.do("alert: send", ALERT, () =>
				sendAlert(this.env, alert).catch((error: unknown) => {
					// A setting no retry fixes fails the step at once.
					if (error instanceof AlertConfigError) throw new NonRetryableError(error.message);
					throw error;
				}),
			);
		} catch (error) {
			await step.do("alert: not sent", QUICK, () =>
				markAlertFailed(db, alert.key, describe(error)),
			);
		}
	}

	/** Runs work only after proving this instance still holds the source's lock. */
	#underLock<T>(source: string, holder: string, work: () => Promise<T>): () => Promise<T> {
		return async () => {
			if (!(await renewLock(this.env.CATALOG, source, holder, Date.now()))) {
				throw new NonRetryableError(`Lost the lock for ${source}.`);
			}
			return work();
		};
	}

	async #backUp(
		instance: string,
		source: Source,
		step: WorkflowStep,
		force: boolean,
	): Promise<SourceResult> {
		const db = this.env.CATALOG;
		const id = `${instance}/${source.name}`;
		const name = source.name;
		await step.do(`${name}: start`, QUICK, () =>
			startRun(db, { id, instance, source: name, at: Date.now() }),
		);
		let snapshot: string | undefined;
		let consistencyWarning: SourceResult["consistencyWarning"];
		let warnings: string[] | undefined;
		let test: RestoreTestResult | undefined;
		let copy: CopyResult | undefined;
		const outcome = () => ({
			...(consistencyWarning && { consistencyWarning }),
			...(warnings && { warnings }),
			...(test && { test: test.passed ? ("passed" as const) : ("failed" as const) }),
			...(test?.error && { testError: test.error }),
			...(copy && { copy: copy.ok ? ("ok" as const) : ("failed" as const) }),
			...(copy?.error && { copyError: copy.error }),
		});
		try {
			await step.do(`${name}: lock`, QUICK, async () => {
				if (!(await takeLock(db, name, instance, Date.now()))) {
					throw new NonRetryableError(`Another run is backing up ${name}.`);
				}
			});
			const record: BackupRecord =
				source.kind === "d1"
					? await step.do(
							`${name}: back up`,
							HEAVY,
							this.#underLock(name, instance, () => this.#snapshot(source, id)),
						)
					: source.kind === "do"
						? await this.#snapshotObjects(source, instance, step)
						: source.kind === "r2"
							? await this.#snapshotBucket(source, instance, step, id)
							: await this.#snapshotNamespace(source, instance, step, id);
			snapshot = record.name;
			consistencyWarning = record.consistencyWarning;
			warnings = record.warnings;
			await step.do(`${name}: record`, QUICK, () => recordSnapshot(db, id, record));
			const made = record.name;
			// A partial snapshot prunes nothing. A failed prune still leaves the snapshot to test.
			let pruned: Pruned | undefined;
			let pruneFailure: string | undefined;
			if (!record.missing) {
				try {
					pruned = await step.do(
						`${name}: prune`,
						HEAVY,
						this.#underLock(name, instance, () => this.#prune(source, made)),
					);
				} catch (error) {
					if (isLockLost(error)) throw error;
					pruneFailure = describe(error);
				}
			}
			// After the prune and under the lock, so the test also proves the prune left what it needs.
			test = await this.#testIfDue(id, name, instance, made, step, force);
			if (test?.warning) warnings = [...(warnings ?? []), test.warning];
			// Still under the lock, so the vault doesn't change while it is copied.
			copy = await this.#copyIfSet(id, source, instance, step, !record.missing);
			if (record.missing) throw new Error(partialReason(source, record));
			if (!pruned) throw new Error(pruneFailure);
			const done = pruned;
			await step.do(`${name}: finish`, QUICK, async () => {
				const finished = await finishRun(
					db,
					{ id, source: name, at: Date.now(), ...done },
					instance,
				);
				if (finished === "lost") throw new NonRetryableError(`Lost the lock for ${name}.`);
			});
			return { source: name, status: "ok", snapshot, ...outcome() };
		} catch (error) {
			const reason = describe(error);
			const message = snapshot ? `Snapshot ${snapshot} was made, but then: ${reason}` : reason;
			await step.do(`${name}: failed`, QUICK, async () => {
				await failRun(db, { id, at: Date.now(), error: message });
				await releaseLock(db, name, instance);
			});
			return {
				source: name,
				status: "failed",
				snapshot,
				error: message,
				...outcome(),
			};
		}
	}

	/**
	 * Restores the snapshot just made, when the source's last passed test is RESTORE_TEST_DAYS old
	 * or it has none. Its outcome goes to the catalog, and a failure doesn't undo the backup.
	 */
	async #testIfDue(
		runId: string,
		name: string,
		instance: string,
		snapshot: string,
		step: WorkflowStep,
		force: boolean,
	): Promise<RestoreTestResult | undefined> {
		const db = this.env.CATALOG;
		const failed = (error: string): RestoreTestResult => ({
			source: name,
			snapshot,
			passed: false,
			tables: 0,
			rows: 0,
			size: 0,
			error,
		});
		let result: RestoreTestResult | undefined;
		try {
			const due = await step.do(`${name}: test due`, QUICK, async () => {
				const days = setting(() => testInterval(this.env.RESTORE_TEST_DAYS));
				return force || (await testDue(db, name, Date.now(), days));
			});
			if (!due) return undefined;
		} catch (error) {
			// Recorded as a failed test, so a setting that stops every test shows in the catalog.
			result = failed(`The test didn't start: ${describe(error)}`);
		}
		try {
			result ??= await step.do(
				`${name}: restore test`,
				HEAVY,
				this.#underLock(name, instance, async () => {
					const tester = setting(() => testerFor(this.env, name));
					return (await tester.restore(name, snapshot)) as RestoreTestResult;
				}),
			);
		} catch (error) {
			if (isLockLost(error)) throw error;
			result = failed(describe(error));
		}
		await step.do(`${name}: test recorded`, QUICK, () => recordTest(db, runId, result, Date.now()));
		return result;
	}

	/**
	 * Copies the source's repository outside Cloudflare when COPY_TO names a bucket, some objects a
	 * step, then prunes the copy by its own retention. How it went goes to the catalog; a failure
	 * is alerted and leaves the backup as it is, in the vault.
	 */
	async #copyIfSet(
		runId: string,
		source: Source,
		instance: string,
		step: WorkflowStep,
		prune: boolean,
	): Promise<CopyResult | undefined> {
		const name = source.name;
		const result: CopyResult = { source: name, ok: true, objects: 0, bytes: 0 };
		let set = false;
		try {
			set = copyTarget(this.env) !== undefined;
		} catch (error) {
			// Recorded as a failed copy, so a wrong setting shows in the catalog and the alert.
			Object.assign(result, { ok: false, error: `The copy didn't start: ${describe(error)}` });
		}
		if (!set && result.ok) return undefined;
		if (set) {
			try {
				for (let i = 1; ; i++) {
					const progress = await step.do(
						`${name}: copy ${i}`,
						HEAVY,
						this.#underLock(name, instance, () =>
							copying(async () => {
								const repo = await this.#repository(source);
								const vault = new R2Store(this.env.VAULT, `${name}/`);
								return copyNew(repo, vault, this.#copyOf(name));
							}),
						),
					);
					result.objects += progress.copied;
					result.bytes += progress.bytes;
					if (progress.done) break;
					if (progress.copied === 0) throw new Error("A copy step copied nothing.");
				}
				if (prune) {
					result.prune = await step.do(
						`${name}: copy prune`,
						HEAVY,
						this.#underLock(name, instance, () =>
							copying(() => {
								const policy = setting(() => parseRetention(this.env.RETENTION));
								return pruneCopy(this.#copyOf(name), this.env.BACKUP_KEY, policy);
							}),
						),
					);
				}
			} catch (error) {
				if (isLockLost(error)) throw error;
				Object.assign(result, { ok: false, error: describe(error) });
			}
		}
		await step.do(`${name}: copy recorded`, QUICK, () =>
			recordCopy(this.env.CATALOG, runId, result, Date.now()),
		);
		return result;
	}

	/** One source's repository in the copy. */
	#copyOf(name: string): ObjectStore {
		const target = setting(() => copyTarget(this.env));
		if (!target) throw new NonRetryableError("COPY_TO names no bucket.");
		return target.storeFor(name);
	}

	/**
	 * Backs up an app's Durable Objects: lists them, dumps them some at a time, one step each, then
	 * commits one snapshot that holds every dump. An object deleted since it was listed is left out.
	 */
	async #snapshotObjects(
		source: ObjectsSource,
		instance: string,
		step: WorkflowStep,
	): Promise<BackupRecord> {
		const name = source.name;
		const names = await step.do(`${name}: list`, QUICK, () => listObjects(this.#service(source)));
		const batches: string[][] = [];
		for (let i = 0; i < names.length; i += OBJECTS_PER_STEP) {
			batches.push(names.slice(i, i + OBJECTS_PER_STEP));
		}
		const parts: ObjectPart[] = [];
		const missing: string[] = [];
		let reason = "";
		for (const [i, batch] of batches.entries()) {
			const label = `${name}: back up ${i + 1} of ${batches.length}`;
			try {
				parts.push(
					...(await step.do(
						label,
						HEAVY,
						this.#underLock(name, instance, () => this.#dumpObjects(source, batch)),
					)),
				);
			} catch (error) {
				if (isLockLost(error)) throw error;
				const salvaged = await step.do(
					`${label}, one at a time`,
					HEAVY,
					this.#underLock(name, instance, () =>
						oneAtATime(
							batch,
							(object) => object,
							(object) => this.#dumpObjects(source, [object]),
						),
					),
				);
				parts.push(...salvaged.done);
				missing.push(...salvaged.failed);
				reason ||= salvaged.reason;
			}
		}
		// A snapshot with nothing in it would pass for a backup.
		if (missing.length > 0 && parts.length === 0) throw new Error(reason);
		return step.do(
			`${name}: commit`,
			QUICK,
			this.#underLock(name, instance, async (): Promise<BackupRecord> => {
				const repo = await this.#repository(source);
				const run = `${instance}/${name}`;
				const made = (await repo.committed(run))?.name;
				const tables = parts.reduce((sum, part) => sum + part.tables, 0);
				const rows = parts.reduce((sum, part) => sum + part.rows, 0);
				const empty = parts.flatMap((part) => part.empty.map((table) => `${part.name}/${table}`));
				const inconsistent = parts.filter((part) => !part.consistent).map((part) => part.name);
				const meta = {
					objects: parts.length,
					tables,
					rows,
					empty,
					// Objects that kept changing while they were read a page at a time.
					...(inconsistent.length > 0 ? { inconsistent } : {}),
					...(missing.length > 0 ? { missing } : {}),
				};
				const entries = parts.map((part) => part.entry);
				const warnings = await compareWithLast(repo, { kind: "do", name }, meta, made);
				const manifest = await repo.commit({ kind: "do", name }, entries, meta, new Date(), run);
				return {
					source: name,
					name: manifest.name,
					created: manifest.created,
					tables,
					rows,
					objects: parts.length,
					size: entries.reduce((sum, entry) => sum + entry.size, 0),
					newBytes: parts.reduce((sum, part) => sum + part.newBytes, 0),
					empty,
					...(inconsistent.length > 0 && {
						consistencyWarning: { kind: "do", affectedObjects: inconsistent.length },
					}),
					...(warnings.length > 0 && { warnings }),
					...(missing.length > 0 && { missing }),
				};
			}),
		);
	}

	/** Dumps some of the app's objects into the repository, each in its own file. */
	async #dumpObjects(source: ObjectsSource, names: string[]): Promise<ObjectPart[]> {
		const service = this.#service(source);
		const repo = await this.#repository(source);
		const parts: ObjectPart[] = [];
		for (const name of names) {
			let path: string;
			try {
				path = objectFile(name);
			} catch {
				throw new NonRetryableError(`${source.name} listed an object whose name can't be a file.`);
			}
			let dump: Awaited<ReturnType<typeof writeDump>>;
			try {
				dump = await writeDump(repo, path, objectReader(service, name));
			} catch (error) {
				if (error instanceof ObjectGone) continue;
				throw error;
			}
			const { entry, stats } = dump.written;
			parts.push({
				name,
				entry,
				newBytes: stats.newBytes,
				tables: dump.stats.tables,
				rows: dump.stats.rows,
				empty: dump.stats.empty,
				consistent: dump.stats.consistent,
			});
		}
		return parts;
	}

	/**
	 * Backs up an R2 bucket: lists it, reads the objects the last snapshot doesn't hold already, some
	 * at a time, a step each, then commits one snapshot that holds them all and lists them, with
	 * their metadata, in bucket.json. An object deleted after it was listed is left out.
	 */
	async #snapshotBucket(
		source: R2Source,
		instance: string,
		step: WorkflowStep,
		run: string,
	): Promise<BackupRecord> {
		const name = source.name;
		// Names, sizes and metadata of objects stay sealed in what Workflows keeps of each step.
		const keysForSteps = await kvStepKeys(this.env.BACKUP_KEY ?? "");
		const listed: ListedObject[] = [];
		let unopened: string | undefined;
		// Which snapshot the listing compares with is kept by a step, so a page listed after a stop
		// compares with the same one as the pages before it. Its index is read once for all pages.
		const { newest } = await step.do(
			`${name}: last snapshot`,
			HEAVY,
			this.#underLock(name, instance, async () => {
				const snapshots = await (await this.#repository(source)).snapshots();
				return { newest: snapshots.at(-1) ?? "" };
			}),
		);
		let reading: Promise<LastObjects> | undefined;
		const last = () => {
			reading ??= this.#lastObjects(source, newest).catch((error: unknown) => {
				// A read that failed is tried again by the step's retry.
				reading = undefined;
				throw error;
			});
			return reading;
		};
		let from: ListFrom | undefined = {};
		for (let page = 1; from; page++) {
			const start: ListFrom = from;
			const found = await kvStep(
				step,
				keysForSteps,
				run,
				`${name}: list ${page}`,
				HEAVY,
				this.#underLock(name, instance, async () => this.#listBucket(source, start, await last())),
			);
			listed.push(...found.objects);
			unopened ??= found.unopened;
			from = found.next;
		}
		// An object that didn't change keeps the last snapshot's chunks. Each is asked for once, and
		// an object that lost one is read again, which stores it anew.
		const held = [...new Set(listed.flatMap(({ entry }) => entry?.chunks ?? []))];
		const gone = new Set<string>();
		for (let i = 0; i < held.length; i += CHECK_CHUNKS) {
			const some = held.slice(i, i + CHECK_CHUNKS);
			const lost = await step.do(
				`${name}: check chunks ${i / CHECK_CHUNKS + 1}`,
				HEAVY,
				this.#underLock(name, instance, () => this.#missingChunks(source, some)),
			);
			for (const id of lost) gone.add(id);
		}
		let reread = 0;
		for (const item of listed) {
			if (!item.entry?.chunks.some((id) => gone.has(id))) continue;
			delete item.entry;
			reread++;
		}
		const batches: string[][] = [];
		let batch: string[] = [];
		let bytes = 0;
		for (const { object, entry } of listed) {
			if (entry) continue;
			if (batch.length >= READ_OBJECTS || (batch.length > 0 && bytes + object.size > READ_BYTES)) {
				batches.push(batch);
				batch = [];
				bytes = 0;
			}
			batch.push(object.key);
			bytes += object.size;
		}
		if (batch.length > 0) batches.push(batch);
		const read: ReadObject[] = [];
		const missing: string[] = [];
		let reason = "";
		for (const [i, keys] of batches.entries()) {
			const label = `${name}: back up ${i + 1} of ${batches.length}`;
			try {
				read.push(
					...(await kvStep(
						step,
						keysForSteps,
						run,
						label,
						HEAVY,
						this.#underLock(name, instance, () => this.#readObjects(source, keys)),
					)),
				);
			} catch (error) {
				if (isLockLost(error)) throw error;
				const salvaged = await kvStep(
					step,
					keysForSteps,
					run,
					`${label}, one at a time`,
					HEAVY,
					this.#underLock(name, instance, () =>
						oneAtATime(
							keys,
							(key) => key,
							(key) => this.#readObjects(source, [key]),
						),
					),
				);
				read.push(...salvaged.done);
				missing.push(...salvaged.failed);
				reason ||= salvaged.reason;
			}
		}
		if (missing.length > 0 && read.length === 0 && listed.every(({ entry }) => !entry)) {
			throw new Error(reason);
		}
		return step.do(
			`${name}: commit`,
			HEAVY,
			this.#underLock(name, instance, async () => {
				const repo = await this.#repository(source);
				const made = (await repo.committed(run))?.name;
				const kept = listed.flatMap(({ object, entry }) => (entry ? [{ object, entry }] : []));
				const objects = [...kept, ...read].sort((a, b) => (a.object.key < b.object.key ? -1 : 1));
				const index = await repo.writeFile(
					BUCKET_INDEX,
					writeBucketIndex(objects.map(({ object }) => object)),
				);
				const files = [index.entry, ...objects.map(({ entry }) => entry)];
				const meta = {
					objects: objects.length,
					bytes: objects.reduce((sum, { object }) => sum + object.size, 0),
					read: read.length,
					reused: kept.length,
					...(missing.length > 0 ? { missing } : {}),
				};
				const warnings = [
					...(unopened
						? [`The snapshot before, ${unopened}, didn't open, so every object was read again.`]
						: []),
					...(reread > 0
						? [
								`The vault had lost stored parts of ${reread} ${reread === 1 ? "object" : "objects"}, so ${reread === 1 ? "it was" : "they were"} read again. Check the vault bucket's lifecycle rules.`,
							]
						: []),
					...(await compareWithLast(repo, { kind: "r2", name }, meta, made)),
				];
				const manifest = await repo.commit({ kind: "r2", name }, files, meta, new Date(), run);
				return {
					source: name,
					name: manifest.name,
					created: manifest.created,
					tables: 0,
					rows: 0,
					objects: objects.length,
					size: files.reduce((sum, file) => sum + file.size, 0),
					newBytes: read.reduce((sum, item) => sum + item.newBytes, index.stats.newBytes),
					empty: [],
					...(warnings.length > 0 && { warnings }),
					...(missing.length > 0 && { missing }),
				};
			}),
		);
	}

	/** Which of these chunks the repository no longer has. */
	async #missingChunks(source: R2Source, ids: string[]): Promise<string[]> {
		const store = new R2Store(this.env.VAULT, `${source.name}/`);
		const there = await Promise.all(ids.map((id) => store.has(chunkKey(id))));
		return ids.filter((_, i) => !there[i]);
	}

	/**
	 * Lists the bucket from where the last page ended. An object the last snapshot holds with the
	 * same etag, size and upload time gets that snapshot's file, and isn't read again: R2 never
	 * changes an object, only replaces it.
	 */
	async #listBucket(
		source: R2Source,
		from: ListFrom,
		{ known, unopened }: LastObjects,
	): Promise<{ objects: ListedObject[]; next?: ListFrom; unopened?: string }> {
		const bucket = this.#bucket(source);
		const said = unopened === undefined ? {} : { unopened };
		const page = await bucket.list({
			limit: LIST_OBJECTS,
			include: ["httpMetadata", "customMetadata"],
			...(from.cursor !== undefined ? { cursor: from.cursor } : {}),
			...(from.after !== undefined ? { startAfter: from.after } : {}),
		});
		const objects: ListedObject[] = [];
		let bytes = 0;
		for (const found of page.objects) {
			const object = describeObject(found);
			const last = known.get(object.key);
			const same =
				last !== undefined &&
				last.object.etag === object.etag &&
				last.object.size === object.size &&
				last.object.uploaded === object.uploaded;
			const item: ListedObject = same ? { object, entry: last.entry } : { object };
			// In bytes: a sealed answer grows with them.
			const cost = utf8(JSON.stringify(item)).length;
			const previous = objects.at(-1);
			if (previous && bytes + cost > LIST_BYTES) {
				return { objects, next: { after: previous.object.key }, ...said };
			}
			objects.push(item);
			bytes += cost;
		}
		return page.truncated
			? { objects, next: { cursor: page.cursor }, ...said }
			: { objects, ...said };
	}

	/**
	 * What the snapshot `newest` holds, by key. Empty when there is none, and when it doesn't open:
	 * then every object is read again, and the snapshot this run makes doesn't lean on it. The name of
	 * one that didn't open comes back too, for the run to say so.
	 */
	async #lastObjects(source: R2Source, newest: string): Promise<LastObjects> {
		const known = new Map<string, { object: BucketObject; entry: FileEntry }>();
		if (newest === "") return { known };
		const repo = await this.#repository(source);
		try {
			const manifest = await repo.manifest(newest);
			const index = manifest.files.find((file) => file.path === BUCKET_INDEX);
			if (manifest.source.kind !== "r2" || !index) return { known };
			const files = new Map(manifest.files.map((file) => [file.path, file]));
			for (const object of readBucketIndex(await repo.readWholeFile(index))) {
				const entry = files.get(bucketFile(object.key));
				if (entry && entry.size === object.size) known.set(object.key, { object, entry });
			}
		} catch (error) {
			const unreadable =
				error instanceof RepositoryError ||
				error instanceof SealError ||
				error instanceof BucketIndexError ||
				error instanceof SyntaxError;
			if (!unreadable) throw error;
			known.clear();
			return { known, unopened: newest };
		}
		return { known };
	}

	/** Reads some of the bucket's objects into the repository, each in its own file. */
	async #readObjects(source: R2Source, keys: string[]): Promise<ReadObject[]> {
		const bucket = this.#bucket(source);
		const repo = await this.#repository(source);
		const read: ReadObject[] = [];
		for (const key of keys) {
			const found = await bucket.get(key);
			if (found === null) continue;
			const { entry, stats } = await repo.writeFile(bucketFile(key), found.body);
			if (entry.size !== found.size) {
				throw new Error(`An object of ${found.size} bytes came back with ${entry.size}.`);
			}
			read.push({ object: describeObject(found), entry, newBytes: stats.newBytes });
		}
		return read;
	}

	/**
	 * Backs up a KV namespace: lists every key a page at a time, reads every value some keys at a
	 * time, then commits one snapshot that holds them all and lists them, with expiration and
	 * metadata, in kv.json. A key deleted after it was listed is left out. KV offers no
	 * point-in-time read, so a namespace that is being written is copied as it answers.
	 */
	async #snapshotNamespace(
		source: KvSource,
		instance: string,
		step: WorkflowStep,
		run: string,
	): Promise<BackupRecord> {
		const name = source.name;
		const keysForSteps = await kvStepKeys(this.env.BACKUP_KEY ?? "");
		const listed: ListedKvKey[] = [];
		let cursor: string | undefined;
		for (let page = 1; ; page++) {
			const found = await kvStep(
				step,
				keysForSteps,
				run,
				`${name}: list ${page}`,
				HEAVY,
				this.#underLock(name, instance, () => this.#listNamespace(source, cursor)),
			);
			listed.push(...found.keys);
			if (found.cursor === undefined) break;
			cursor = found.cursor;
		}
		const batches: ListedKvKey[][] = [];
		for (let i = 0; i < listed.length; i += KV_READ_KEYS) {
			batches.push(listed.slice(i, i + KV_READ_KEYS));
		}
		const read: ReadKey[] = [];
		const missing: string[] = [];
		let reason = "";
		for (const [i, keys] of batches.entries()) {
			const label = `${name}: back up ${i + 1} of ${batches.length}`;
			try {
				read.push(
					...(await kvStep(
						step,
						keysForSteps,
						run,
						label,
						HEAVY,
						this.#underLock(name, instance, () => this.#readKeys(source, keys)),
					)),
				);
			} catch (error) {
				if (isLockLost(error)) throw error;
				const salvaged = await kvStep(
					step,
					keysForSteps,
					run,
					`${label}, one at a time`,
					HEAVY,
					this.#underLock(name, instance, () =>
						oneAtATime(
							keys,
							(key) => key.key,
							(key) => this.#readKeys(source, [key]),
						),
					),
				);
				read.push(...salvaged.done);
				missing.push(...salvaged.failed);
				reason ||= salvaged.reason;
			}
		}
		if (missing.length > 0 && read.length === 0) throw new Error(reason);
		return step.do(
			`${name}: commit`,
			HEAVY,
			this.#underLock(name, instance, async () => {
				const repo = await this.#repository(source);
				const made = (await repo.committed(run))?.name;
				const entries = read.sort((a, b) => (a.object.key < b.object.key ? -1 : 1));
				const keys = entries.map(({ object }) => object);
				const index = await repo.writeFile(KV_INDEX, writeKvIndex(keys));
				const files = [index.entry, ...entries.map(({ entry }) => entry)];
				const meta = {
					objects: entries.length,
					bytes: entries.reduce((sum, { object }) => sum + object.size, 0),
					read: entries.length,
					...(missing.length > 0 ? { missing } : {}),
				};
				const warnings = await compareWithLast(repo, { kind: "kv", name }, meta, made);
				const manifest = await repo.commit({ kind: "kv", name }, files, meta, new Date(), run);
				return {
					source: name,
					name: manifest.name,
					created: manifest.created,
					tables: 0,
					rows: 0,
					objects: entries.length,
					size: files.reduce((sum, file) => sum + file.size, 0),
					newBytes: read.reduce((sum, item) => sum + item.newBytes, index.stats.newBytes),
					empty: [],
					...(warnings.length > 0 && { warnings }),
					...(missing.length > 0 && { missing }),
				};
			}),
		);
	}

	/** Lists one page of the namespace, answering where the next page starts. */
	async #listNamespace(
		source: KvSource,
		cursor: string | undefined,
	): Promise<{ keys: ListedKvKey[]; cursor?: string }> {
		const namespace = this.#namespace(source);
		const page = await namespace.list({ limit: KV_LIST_KEYS, ...(cursor ? { cursor } : {}) });
		if (!page.list_complete && page.cursor === cursor) {
			throw new Error("KV's list of keys went round in a circle.");
		}
		return {
			keys: page.keys.map(describeKey),
			...(page.list_complete ? {} : { cursor: page.cursor }),
		};
	}

	/** Reads some of the namespace's values into the repository, each in its own file. */
	async #readKeys(source: KvSource, keys: ListedKvKey[]): Promise<ReadKey[]> {
		const namespace = this.#namespace(source);
		const repo = await this.#repository(source);
		const read: ReadKey[] = [];
		for (const key of keys) {
			const found = await namespace.getWithMetadata(key.key, "stream");
			if (found.value === null) continue;
			const { entry, stats } = await repo.writeFile(await kvFile(key.key), found.value);
			const object: KvEntry = { key: key.key, size: entry.size };
			if (key.expiration !== undefined) object.expiration = key.expiration;
			if (found.metadata !== null && found.metadata !== undefined) {
				object.metadata = jsonValue(found.metadata);
			}
			read.push({ object, entry, newBytes: stats.newBytes });
		}
		return read;
	}

	/** The source's KV namespace, from its binding. */
	#namespace(source: KvSource): KVNamespace {
		const binding = (this.env as unknown as Record<string, unknown>)[source.binding];
		if (!isKV(binding)) {
			throw new NonRetryableError(
				`Source ${source.name}'s binding ${source.binding} isn't a KV namespace.`,
			);
		}
		return binding;
	}

	/** The source's bucket, from its binding, which must not be the one backups go to. */
	#bucket(source: R2Source): R2Bucket {
		const binding = (this.env as unknown as Record<string, unknown>)[source.binding];
		if (!isR2(binding)) {
			throw new NonRetryableError(
				`Source ${source.name}'s binding ${source.binding} isn't an R2 bucket.`,
			);
		}
		if (source.binding === "VAULT") {
			throw new NonRetryableError(`Source ${source.name} is the bucket backups go to.`);
		}
		return binding;
	}

	/** The app's Backup entrypoint, from the source's service binding. */
	#service(source: ObjectsSource): BackupService {
		const binding = (this.env as unknown as Record<string, unknown>)[source.binding];
		if (!isService(binding)) {
			throw new NonRetryableError(
				`Source ${source.name}'s binding ${source.binding} isn't a service binding.`,
			);
		}
		return binding;
	}

	/** Dumps the source and commits the dump as a snapshot. */
	async #snapshot(source: D1Source, run: string): Promise<BackupRecord> {
		const binding = (this.env as unknown as Record<string, unknown>)[source.binding];
		if (!isD1(binding)) {
			throw new NonRetryableError(
				`Source ${source.name}'s binding ${source.binding} isn't a D1 database.`,
			);
		}
		const repo = await this.#repository(source);
		// An earlier try got as far as the manifest: the database may have changed since, so the
		// record is what that snapshot holds.
		const earlier = await repo.committed(run);
		if (earlier) return recordFrom(source, earlier);
		const dump = await writeDump(repo, DUMP_FILE, d1Reader(binding));
		const { entry, stats } = dump.written;
		const meta = {
			tables: dump.stats.tables,
			rows: dump.stats.rows,
			empty: dump.stats.empty,
			...(dump.stats.consistent ? {} : { consistent: false }),
		};
		const warnings = await compareWithLast(repo, { kind: "d1", name: source.name }, meta);
		const manifest = await repo.commit(
			{ kind: "d1", name: source.name },
			[entry],
			meta,
			new Date(),
			run,
		);
		return {
			source: source.name,
			name: manifest.name,
			created: manifest.created,
			tables: dump.stats.tables,
			rows: dump.stats.rows,
			size: entry.size,
			newBytes: stats.newBytes,
			empty: dump.stats.empty,
			...(!dump.stats.consistent && { consistencyWarning: { kind: "d1" } }),
			...(warnings.length > 0 && { warnings }),
		};
	}

	/**
	 * Lets go of the snapshots the policy no longer keeps, then of the chunks only they used. The
	 * snapshot this run made always stays, whatever a clock that went back says about its age, and
	 * so does the newest one that holds something.
	 */
	async #prune(source: Source, made: string): Promise<Pruned> {
		const policy = setting(() => parseRetention(this.env.RETENTION));
		const repo = await this.#repository(source);
		const names = await repo.snapshots();
		const partial = await repo.partialSnapshots(names);
		const holding = await repo.lastHolding(names, partial);
		const forget = retainApart(names, partial, policy).forget.filter(
			(name) => name !== made && name !== holding,
		);
		let heldSnapshots = 0;
		for (const name of forget) {
			// A locked bucket keeps a manifest until its retention period ends; the next run tries again.
			try {
				await repo.forget(name);
			} catch (error) {
				if (!(error instanceof ObjectHeldError)) throw error;
				heldSnapshots++;
			}
		}
		const { deleted, held } = await repo.prune();
		return { remaining: await repo.snapshots(), heldSnapshots, deleted, held };
	}

	/** The source's repository, made on its first run. A wrong key fails at once. */
	async #repository(source: Source): Promise<Repository> {
		const key = this.env.BACKUP_KEY;
		try {
			parseMasterKey(key ?? "");
		} catch {
			throw new NonRetryableError("BACKUP_KEY isn't a backup key. Make one with `bun run keygen`.");
		}
		const store = new R2Store(this.env.VAULT, `${source.name}/`);
		try {
			return (await store.has("config.json"))
				? await Repository.open(store, key)
				: await Repository.init(store, key);
		} catch (error) {
			if (error instanceof RepositoryError) {
				throw new NonRetryableError(`${source.name}: ${error.message}`);
			}
			throw error;
		}
	}
}

/** The record of a D1 snapshot an earlier try made. */
function recordFrom(source: D1Source, manifest: Manifest): BackupRecord {
	const { tables, rows, empty, consistent } = manifest.meta;
	return {
		source: source.name,
		name: manifest.name,
		created: manifest.created,
		tables: Number(tables),
		rows: Number(rows),
		size: manifest.files.reduce((sum, file) => sum + file.size, 0),
		// Counted by the try that stored them, which is gone.
		newBytes: 0,
		empty: Array.isArray(empty) ? empty.map(String) : [],
		...(consistent === false && { consistencyWarning: { kind: "d1" as const } }),
	};
}

/** A source holding less than this part of what it held is said to have shrunk. */
const SHRUNK_PART = 0.1;
/** Below this many, a few rows or objects fewer says nothing. */
const SHRUNK_FROM = 10;

/**
 * Called before a snapshot is committed. One with nothing in it, where an earlier one held
 * something, is refused: it would pass for a backup, and become the newest. A source that was
 * always empty is fine. Answers with a warning when the source is much smaller than it was.
 */
async function compareWithLast(
	repo: Repository,
	source: { kind: string; name: string },
	meta: Record<string, unknown>,
	/** This run's own snapshot from an earlier try, which is not the one before. */
	made?: string,
): Promise<string[]> {
	const before = (await repo.snapshots()).filter((name) => name !== made);
	const { manifest: last, unopened } = await repo.newestHolding(before);
	if (!holdsSomething({ source, meta })) {
		if (!last && !unopened) return [];
		const what =
			source.kind === "d1" || (source.kind === "do" && meta.objects !== 0) ? "tables" : "objects";
		const before = last ? `${last.name} held some` : "an earlier one didn't open";
		throw new NonRetryableError(
			`There were no ${what} to back up, where ${before}, so no snapshot was made.`,
		);
	}
	if (!last) return [];
	const counted =
		source.kind === "d1" ? ["rows"] : source.kind === "do" ? ["objects", "rows"] : ["objects"];
	return counted.flatMap((unit) => {
		const was = last.meta[unit];
		const is = meta[unit];
		if (typeof was !== "number" || typeof is !== "number") return [];
		if (was < SHRUNK_FROM || is >= was * SHRUNK_PART) return [];
		return [`It holds ${is} ${unit}, where ${last.name} held ${was}.`];
	});
}

/**
 * Tries a failed batch's items one at a time, so that one that can't be backed up doesn't take the
 * others with it.
 */
async function oneAtATime<I, T>(
	items: I[],
	nameOf: (item: I) => string,
	read: (item: I) => Promise<T[]>,
): Promise<Salvaged<T>> {
	const salvaged: Salvaged<T> = { done: [], failed: [], reason: "" };
	for (const item of items) {
		try {
			salvaged.done.push(...(await read(item)));
		} catch (error) {
			salvaged.failed.push(nameOf(item));
			salvaged.reason ||= describe(error);
		}
	}
	return salvaged;
}

/**
 * Why a partial snapshot fails its source. An app's objects are named; a bucket's and a namespace's
 * keys are data, which only the sealed manifest names.
 */
function partialReason(source: Source, record: BackupRecord): string {
	const missing = record.missing ?? [];
	const all = missing.length + (record.objects ?? 0);
	const named =
		source.kind === "do"
			? ` Not in it: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " and more" : ""}.`
			: "";
	return `${missing.length} of ${all} objects couldn't be backed up, so the snapshot is partial and nothing was pruned. Its manifest names them.${named}`;
}

/**
 * Dumps a database into the repository as it is read, so only a page of it is held at a time. A
 * dump that starts over writes its file again; the chunks of the first try that nothing uses are
 * pruned.
 */
function writeDump(repo: Repository, path: string, reader: SqlReader) {
	return dumpSqliteTo(reader, (lines) => repo.writeFile(path, encodeLines(lines)));
}

/** The dump as `joinLines` writes it, in pieces of about a megabyte instead of one string. */
async function* encodeLines(lines: AsyncIterable<string>): AsyncGenerator<Uint8Array<ArrayBuffer>> {
	let batch: string[] = [];
	let length = 0;
	for await (const line of lines) {
		batch.push(line);
		length += line.length + 1;
		if (length >= 1 << 20) {
			yield utf8(`${batch.join("\n")}\n`);
			batch = [];
			length = 0;
		}
	}
	if (batch.length > 0) yield utf8(`${batch.join("\n")}\n`);
}

/**
 * Runs a copy step. A refusal no retry mends, such as a wrong key (403) or a missing bucket (404),
 * or an object the vault lacks, fails it at once rather than after every retry's wait.
 */
async function copying<T>(work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		const refused = error instanceof S3Error && error.status !== undefined && error.status < 500;
		if (refused || error instanceof CopyError) throw new NonRetryableError(describe(error));
		throw error;
	}
}

/** Reads a setting, so that one the Worker can't use fails at once rather than after retries. */
function setting<T>(read: () => T): T {
	try {
		return read();
	} catch (error) {
		throw new NonRetryableError(error instanceof Error ? error.message : String(error));
	}
}

/** Lock loss fails the source itself rather than being mistaken for a bad snapshot or copy. */
function isLockLost(error: unknown): boolean {
	return describe(error).startsWith("Lost the lock");
}

/**
 * What went wrong, without the error's class: a step's error comes back from Workflows with its
 * name in front of its message.
 */
function describe(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message.replace(/^(?:[A-Za-z]*Error: )+/, "");
}
