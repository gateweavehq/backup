import { parseArgs } from "node:util";
import { Repository } from "@gateweave/backup-core";
import {
	checkSnapshot,
	type DamagedSnapshot,
	listSnapshots,
	messageOf,
	pickSnapshot,
	type RestoreAs,
	restoreSnapshot,
	restoreToBucket,
	type SnapshotInfo,
	showSnapshot,
} from "./commands";
import { readMasterKey, UsageError } from "./key";
import { FolderStore, openStore, openTarget } from "./stores";

export const HELP = `gateweave-backup: read and restore Gateweave Backup repositories, with nothing but the key.

Usage:
  gateweave-backup snapshots <repository>
      List the snapshots, oldest first.
  gateweave-backup show <repository> [snapshot] [--object <name>]
      What a snapshot holds: its files and, for a database, its tables and rows. A snapshot of
      an app's Durable Objects lists them; --object shows one's tables.
  gateweave-backup check <repository> [snapshot] [--all]
      Read a snapshot as a restore would, and restore each database in it into memory to count
      it. --all checks every snapshot.
  gateweave-backup restore <repository> [snapshot] --to <folder> [--as sql|sqlite|files]
                           [--object <name>] [--prefix <key prefix>]
      Write a snapshot out to a folder. It writes only new files, never over anything.
      sql (the default for a database): database.sql, to load into a new D1 database with
        npx wrangler d1 execute <new database> --remote --file database.sql
      sqlite: database.sqlite, a SQLite database file.
      files: the files the snapshot holds, as they were backed up.
      A snapshot of an app's Durable Objects gives <object>.sql or <object>.sqlite for each
      object, or only for the one --object names.
      A snapshot of a bucket gives bucket.json and files/<key> for each object, or only for
      the objects whose keys start with --prefix.
  gateweave-backup restore <repository> [snapshot] --to s3://<bucket>[/<folder>]
                           [--prefix <key prefix>]
      Put a snapshot of a bucket back into a bucket, each object with its metadata, or only
      the objects whose keys start with --prefix. An object goes in only where its key is
      free: nothing in the bucket is ever replaced.

<repository> is a folder holding a copy of one (config.json, snapshots/, data/), or
s3://<bucket>/<folder> for one in R2 or another S3-compatible bucket, such as
s3://my-backup/shop.
[snapshot] is a name from \`snapshots\`, or latest (the default).

The key:
  GATEWEAVE_BACKUP_KEY, or --key-file <file>; otherwise it is asked for, or read from stdin.
  It is never an argument, since those are kept in shell history.

An s3:// repository:
  --endpoint <url> or AWS_ENDPOINT_URL: https://<account id>.r2.cloudflarestorage.com for R2.
  AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (and AWS_SESSION_TOKEN): for R2, an API token
  that can read the bucket. This tool only reads, whatever the token allows.
  --region or AWS_REGION: auto unless the provider wants one.

Restoring into a bucket (--to s3://):
  --to-endpoint <url> or GATEWEAVE_RESTORE_ENDPOINT_URL, GATEWEAVE_RESTORE_ACCESS_KEY_ID and
  GATEWEAVE_RESTORE_SECRET_ACCESS_KEY (and GATEWEAVE_RESTORE_SESSION_TOKEN): for R2, an API
  token that can write to that bucket. Without them, the AWS_ ones are used.
  --to-region or GATEWEAVE_RESTORE_REGION: as --region.

Other options:
  --json   Print snapshots, show and check as JSON.
  --help   This text.
`;

export interface Io {
	out(text: string): void;
	err(text: string): void;
	env: Record<string, string | undefined>;
	/** Asks for the key without echoing it; only when stdin is a terminal. */
	ask?: () => Promise<string>;
	/** Reads the key from stdin; only when stdin isn't a terminal. */
	piped?: () => Promise<string>;
	fetch?: typeof fetch;
}

const COMMANDS = new Set(["snapshots", "show", "check", "restore"]);

/** Runs the CLI and answers its exit code: 0 done, 1 failed, 2 asked wrongly. */
export async function run(argv: string[], io: Io): Promise<number> {
	let args: ReturnType<typeof parse>;
	try {
		args = parse(argv);
	} catch (error) {
		io.err(
			`gateweave-backup: ${messageOf(error)}\nRun gateweave-backup --help for how to use it.\n`,
		);
		return 2;
	}
	const { values, positionals } = args;
	if (values.help || positionals.length === 0) {
		io.out(HELP);
		return values.help ? 0 : 2;
	}
	try {
		const [command = "", location, snapshot, ...extra] = positionals;
		if (!COMMANDS.has(command)) throw new UsageError(`There is no command ${command}.`);
		if (location === undefined) throw new UsageError(`${command} needs a repository.`);
		if (extra.length > 0 || (command === "snapshots" && snapshot !== undefined)) {
			throw new UsageError(`${command} takes no more arguments than that.`);
		}
		if (values.all && command !== "check") {
			throw new UsageError("--all is for check.");
		}
		if (values.all && snapshot !== undefined) {
			throw new UsageError("check takes a snapshot or --all, not both.");
		}
		if (values.json && command === "restore") {
			throw new UsageError("--json is for snapshots, show and check.");
		}
		if (
			!location.startsWith("s3://") &&
			(values.endpoint !== undefined || values.region !== undefined)
		) {
			throw new UsageError("--endpoint and --region are for an s3:// repository.");
		}
		if (values.object !== undefined && command !== "show" && command !== "restore") {
			throw new UsageError("--object is for show and restore.");
		}
		if (command === "restore" && values.to === undefined) {
			throw new UsageError("restore needs --to <folder>, a folder to write the snapshot to.");
		}
		if (values.prefix !== undefined && command !== "restore") {
			throw new UsageError("--prefix is for restore.");
		}
		const as = values.as;
		if (as !== undefined && as !== "sql" && as !== "sqlite" && as !== "files") {
			throw new UsageError("--as is sql, sqlite or files.");
		}
		const intoBucket = command === "restore" && values.to?.startsWith("s3://") === true;
		if (intoBucket && (as !== undefined || values.object !== undefined)) {
			throw new UsageError(
				"A bucket takes a snapshot of a bucket as it is: leave out --as and --object.",
			);
		}
		if (!intoBucket && (values["to-endpoint"] !== undefined || values["to-region"] !== undefined)) {
			throw new UsageError("--to-endpoint and --to-region are for restore --to s3://.");
		}
		const store = openStore(location, {
			env: io.env,
			...(values.endpoint !== undefined ? { endpoint: values.endpoint } : {}),
			...(values.region !== undefined ? { region: values.region } : {}),
			...(io.fetch ? { fetch: io.fetch } : {}),
		});
		// Reached before the key is asked for, so a missing token is said first.
		const target = intoBucket
			? openTarget(values.to ?? "", {
					env: io.env,
					...(values["to-endpoint"] !== undefined ? { endpoint: values["to-endpoint"] } : {}),
					...(values["to-region"] !== undefined ? { region: values["to-region"] } : {}),
				})
			: undefined;
		if (store instanceof FolderStore && !(await store.has("config.json"))) {
			throw new UsageError(
				`The folder ${location} holds no config.json. Use the folder containing config.json, snapshots/ and data/.`,
			);
		}
		const key = await readMasterKey({
			env: io.env,
			...(values["key-file"] !== undefined ? { keyFile: values["key-file"] } : {}),
			...(io.ask ? { ask: io.ask } : {}),
			...(io.piped ? { piped: io.piped } : {}),
		});
		const repo = await Repository.open(store, key);
		switch (command) {
			case "snapshots": {
				const list = await listSnapshots(repo);
				if (values.json) io.out(`${JSON.stringify(list, null, "\t")}\n`);
				else if (list.length === 0) io.out("No snapshots yet.\n");
				else for (const info of list) io.out(`${line(info)}\n`);
				// Listed all the same, but a snapshot that doesn't open is a failure to know of.
				return list.some((info) => "error" in info) ? 1 : 0;
			}
			case "show": {
				const shown = await showSnapshot(repo, await pickSnapshot(repo, snapshot), values.object);
				if (values.json) {
					io.out(`${JSON.stringify(shown, null, "\t")}\n`);
					return 0;
				}
				io.out(`Snapshot  ${shown.name}\n`);
				io.out(`Source    ${shown.source.kind} ${shown.source.name}\n`);
				io.out(`Made      ${shown.created}\n`);
				const partial = partialNote(shown.meta);
				if (partial) io.out(`Warning   ${partial}\n`);
				for (const file of shown.files) io.out(`File      ${file.path}, ${bytes(file.size)}\n`);
				if (shown.objects && shown.object === null) {
					io.out(`Objects   ${shown.objects.length}, a database each; --object <name> shows one\n`);
				}
				if (shown.object !== null) io.out(`Object    ${shown.object}\n`);
				const db = shown.database;
				if (db) {
					io.out(
						`Database  ${db.tables.length} tables, ${db.rows} rows, ${db.consistent ? "read at one moment" : "read in parts, not at one moment"}\n`,
					);
					const width = Math.max(...db.tables.map((table) => table.name.length));
					for (const table of db.tables) {
						const note = table.virtual ? " (virtual, rebuilt when restored)" : "";
						io.out(`  ${table.name.padEnd(width)}  ${table.rows}${note}\n`);
					}
				}
				return 0;
			}
			case "check": {
				const names = values.all ? await repo.snapshots() : [await pickSnapshot(repo, snapshot)];
				const results = [];
				for (const name of names) {
					const result = await checkSnapshot(repo, name);
					const partial = result.ok ? partialNote((await repo.manifest(name)).meta) : "";
					results.push(result);
					if (values.json) continue;
					if (result.ok) {
						const objects =
							result.objects !== undefined
								? ` ${result.objects} ${result.objects === 1 ? "object" : "objects"}:`
								: "";
						const restored =
							result.tables !== undefined
								? `, restored${objects} ${result.tables} tables and ${result.rows} rows`
								: "";
						const note = partial ? `, ${partial}` : "";
						io.out(`ok      ${name}: read ${bytes(result.bytes)}${restored}${note}\n`);
					} else io.out(`FAILED  ${name}: ${result.error}\n`);
				}
				if (values.json) io.out(`${JSON.stringify(results, null, "\t")}\n`);
				return results.every((result) => result.ok) ? 0 : 1;
			}
			case "restore": {
				const name = await pickSnapshot(repo, snapshot);
				const partial = partialNote((await repo.manifest(name)).meta);
				const warn = () => {
					if (partial) {
						io.out(`Snapshot ${name} is ${partial}. What is missing was not restored.\n`);
					}
				};
				if (target) {
					const report = await restoreToBucket(repo, name, target, {
						...(values.prefix !== undefined ? { prefix: values.prefix } : {}),
						done: (key, placed) =>
							io.out(placed === "created" ? `Put back ${key}\n` : `Left ${key}: there already\n`),
					});
					const put = report.created.length;
					const left = report.there.length;
					io.out(
						`Snapshot ${name}: put back ${put} ${put === 1 ? "object" : "objects"}, ${bytes(report.bytes)}, into ${report.to}.${left > 0 ? ` ${left} ${left === 1 ? "was" : "were"} there already and left as ${left === 1 ? "it is" : "they are"}.` : ""}\n`,
					);
					if (report.lowered.length > 0) {
						const names = report.lowered.map((was) => `${was} as ${was.toLowerCase()}`);
						io.out(
							`The S3 API keeps custom metadata names in lower case, so the bucket has ${names.join(", ")}.\n`,
						);
					}
					for (const key of report.rewritten) {
						io.out(
							`${JSON.stringify(key)}: Content-Disposition went in its standard form, as its file name isn't ASCII.\n`,
						);
					}
					warn();
					return 0;
				}
				const report = await restoreSnapshot(repo, name, {
					to: values.to ?? "",
					...(as !== undefined ? { as: as as RestoreAs } : {}),
					...(values.object !== undefined ? { object: values.object } : {}),
					...(values.prefix !== undefined ? { prefix: values.prefix } : {}),
				});
				for (const path of report.written) io.out(`Wrote ${path}\n`);
				const kept = report.kept.length;
				if (kept > 0) {
					io.out(
						`${kept} ${kept === 1 ? "file was" : "files were"} there already, whole, and left.\n`,
					);
				}
				for (const { name: key, file, why } of report.renamed) {
					io.out(`${JSON.stringify(key)} is at ${file}: ${why}.\n`);
				}
				const tables = report.databases.reduce((sum, d) => sum + d.summary.tables.length, 0);
				const rows = report.databases.reduce((sum, d) => sum + d.summary.rows, 0);
				if (report.objects && report.as !== "files") {
					const count = report.databases.length;
					io.out(
						`Snapshot ${name}: ${count} ${count === 1 ? "object" : "objects"}, ${tables} tables, ${rows} rows.\n`,
					);
					io.out(
						"Each file is one object's database, to read in SQLite or load into a new D1 database, never into the live app.\n",
					);
				} else if (report.databases.length > 0) {
					io.out(`Snapshot ${name}: ${tables} tables, ${rows} rows.\n`);
				}
				if (report.as === "sql" && !report.objects) {
					io.out(
						"Load it into a new D1 database, never the live one:\n  npx wrangler d1 create <new database>\n  npx wrangler d1 execute <new database> --remote --file database.sql\n",
					);
				}
				warn();
				return 0;
			}
		}
		return 2;
	} catch (error) {
		const usage = error instanceof UsageError;
		io.err(
			`gateweave-backup: ${messageOf(error)}\n${usage ? "Run gateweave-backup --help for how to use it.\n" : ""}`,
		);
		return usage ? 2 : 1;
	}
}

function parse(argv: string[]) {
	return parseArgs({
		args: argv,
		allowPositionals: true,
		strict: true,
		options: {
			to: { type: "string" },
			as: { type: "string" },
			object: { type: "string" },
			all: { type: "boolean" },
			json: { type: "boolean" },
			prefix: { type: "string" },
			"key-file": { type: "string" },
			endpoint: { type: "string" },
			region: { type: "string" },
			"to-endpoint": { type: "string" },
			"to-region": { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
}

function line(info: SnapshotInfo | DamagedSnapshot): string {
	if ("error" in info) return `${info.name}  DAMAGED: ${info.error}`;
	const rows = typeof info.meta.rows === "number" ? `, ${info.meta.rows} rows` : "";
	const partial = partialNote(info.meta);
	const note = partial ? `  ${partial}` : "";
	return `${info.name}  ${info.created}  ${info.source.kind} ${info.source.name}  ${bytes(info.size)}${rows}${note}`;
}

/** What a snapshot that lacks objects says of itself, or nothing. */
function partialNote(meta: Record<string, unknown>): string {
	const { missing } = meta;
	return Array.isArray(missing) && missing.length > 0 ? `partial: ${missing.length} missing` : "";
}

/** Sizes as people read them, in powers of 1000. */
export function bytes(n: number): string {
	if (n < 1000) return `${n} B`;
	const units = ["kB", "MB", "GB", "TB"];
	let value = n / 1000;
	let unit = 0;
	while (value >= 1000 && unit < units.length - 1) {
		value /= 1000;
		unit++;
	}
	return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}
