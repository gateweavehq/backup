import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { utf8 } from "../src/bytes";
import {
	DumpError,
	DumpLines,
	describeStatement,
	dumpSqlite,
	ftsContent,
	ident,
	isDumpFile,
	joinLines,
	objectFile,
	objectOf,
	planRestore,
	type Row,
	readDumpLines,
	restoreSql,
	restoreSqlStream,
	type SqlReader,
	splitLines,
} from "../src/sqlite";

/** Reads synchronously, one statement after another, as a Durable Object does: one moment. */
function reader(db: DatabaseSync): SqlReader {
	return {
		async readTogether(statements) {
			return statements.map((sql) => db.prepare(sql).all() as Row[]);
		},
	};
}

function restore(lines: string[]): DatabaseSync {
	const db = new DatabaseSync(":memory:");
	db.exec("BEGIN");
	for (const statement of restoreSql(lines)) db.exec(statement);
	db.exec("COMMIT");
	return db;
}

/** Every table's rows as quoted literals, rowid order, so two databases can be compared. */
function contents(db: DatabaseSync, tables: string[]): Record<string, string[]> {
	const out: Record<string, string[]> = {};
	for (const table of tables) {
		const cols = (db.prepare(`PRAGMA table_info(${ident(table)})`).all() as { name: string }[]).map(
			(c) => `quote(${ident(c.name)})`,
		);
		out[table] = (
			db
				.prepare(`SELECT ${cols.join(" || ',' || ")} AS v FROM ${ident(table)} ORDER BY 1`)
				.all() as {
				v: string;
			}[]
		).map((r) => r.v);
	}
	return out;
}

function sample(): DatabaseSync {
	const db = new DatabaseSync(":memory:");
	db.exec(`
		PRAGMA foreign_keys = on;
		CREATE TABLE team (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
		CREATE TABLE "user" (
			id TEXT PRIMARY KEY,
			team_id INTEGER REFERENCES team(id),
			email TEXT NOT NULL,
			score REAL,
			big INTEGER,
			avatar BLOB,
			lower_email TEXT GENERATED ALWAYS AS (lower(email)) VIRTUAL
		);
		CREATE TABLE "odd ""name""" (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;
		CREATE TABLE event (id INTEGER PRIMARY KEY AUTOINCREMENT, what TEXT);
		CREATE INDEX user_email ON "user"(email);
		CREATE VIEW team_size AS SELECT team_id, count(*) AS n FROM "user" GROUP BY team_id;
		CREATE TABLE issue (id INTEGER PRIMARY KEY, title TEXT, body TEXT);
		CREATE VIRTUAL TABLE issue_search USING fts5(title, body, content='issue', content_rowid='id');
		CREATE TRIGGER issue_ai AFTER INSERT ON issue BEGIN
			INSERT INTO issue_search(rowid, title, body) VALUES (new.id, new.title, new.body);
		END;
		CREATE VIRTUAL TABLE notes USING fts5(text);
		CREATE VIRTUAL TABLE hashes USING fts5(text, content='');
		CREATE TRIGGER user_event AFTER INSERT ON "user" BEGIN
			INSERT INTO event (what) VALUES ('user ' || new.id);
		END;
	`);
	const team = db.prepare("INSERT INTO team (name) VALUES (?)");
	team.run("Core");
	team.run('Edge\'s "team"');
	const user = db.prepare(
		'INSERT INTO "user" (id, team_id, email, score, big, avatar) VALUES (?, ?, ?, ?, ?, ?)',
	);
	user.run("u1", 1, "Ada@Example.com", 0.1 + 0.2, 9007199254740993n, new Uint8Array([0, 255, 10]));
	user.run("u2", 2, "line\nbreak'quote\"", null, -1n, null);
	user.run("u3", null, "émoji 🎉", 1e-300, 0n, new Uint8Array(0));
	db.prepare(`INSERT INTO "odd ""name""" VALUES (?, ?)`).run("b", "2");
	db.prepare(`INSERT INTO "odd ""name""" VALUES (?, ?)`).run("a", "1");
	db.exec("DELETE FROM event WHERE id = 3");
	const issue = db.prepare("INSERT INTO issue (title, body) VALUES (?, ?)");
	issue.run("Sync breaks offline", "The replica stops after a reconnect");
	issue.run("Search is slow", "FTS should be fast");
	db.prepare("INSERT INTO notes (rowid, text) VALUES (?, ?)").run(42, "remember the milk");
	db.prepare("INSERT INTO hashes (text) VALUES (?)").run("gone after restore");
	return db;
}

const TABLES = ["team", "user", 'odd "name"', "event", "issue"];

describe("SQLite dumps", () => {
	it("restore every row, value for value", async () => {
		const db = sample();
		const dump = await dumpSqlite(reader(db));
		const copy = restore(dump.lines);
		expect(contents(copy, TABLES)).toEqual(contents(db, TABLES));
	});

	it("keep exact numbers, text and blobs", async () => {
		const copy = restore((await dumpSqlite(reader(sample()))).lines);
		const u1 = copy
			.prepare(`SELECT score, quote(big) AS big, hex(avatar) AS avatar FROM "user" WHERE id = 'u1'`)
			.get();
		expect(u1).toEqual({ score: 0.30000000000000004, big: "9007199254740993", avatar: "00FF0A" });
		const u2 = copy.prepare(`SELECT email FROM "user" WHERE id = 'u2'`).get();
		expect(u2).toEqual({ email: "line\nbreak'quote\"" });
		const u3 = copy
			.prepare(`SELECT email, lower_email, length(avatar) AS n FROM "user" WHERE id = 'u3'`)
			.get();
		expect(u3).toEqual({ email: "émoji 🎉", lower_email: "émoji 🎉", n: 0 });
	});

	it("bring back indexes, views, triggers and AUTOINCREMENT counters", async () => {
		const copy = restore((await dumpSqlite(reader(sample()))).lines);
		const names = copy
			.prepare(
				"SELECT type, name FROM sqlite_master WHERE type IN ('index', 'view', 'trigger') AND sql IS NOT NULL ORDER BY name",
			)
			.all();
		expect(names).toEqual([
			{ type: "trigger", name: "issue_ai" },
			{ type: "view", name: "team_size" },
			{ type: "index", name: "user_email" },
			{ type: "trigger", name: "user_event" },
		]);
		// The trigger runs after the restore, not during it, and the counter carries on.
		copy.prepare(`INSERT INTO "user" (id, email) VALUES ('u4', 'new@example.com')`).run();
		expect(copy.prepare("SELECT max(id) AS id FROM event").get()).toEqual({ id: 4 });
	});

	it("rebuild search indexes, keep FTS text with its rowids, and say what can't come back", async () => {
		const db = sample();
		const dump = await dumpSqlite(reader(db));
		expect(dump.stats.empty).toEqual(["hashes"]);
		const copy = restore(dump.lines);
		const found = copy
			.prepare("SELECT rowid FROM issue_search WHERE issue_search MATCH 'replica'")
			.all();
		expect(found).toEqual([{ rowid: 1 }]);
		expect(copy.prepare("SELECT rowid, text FROM notes").all()).toEqual([
			{ rowid: 42, text: "remember the milk" },
		]);
		expect(copy.prepare("SELECT count(*) AS n FROM hashes").get()).toEqual({ n: 0 });
	});

	it("leave out shadow tables and SQLite's own", async () => {
		const dump = await dumpSqlite(reader(sample()));
		const names = dump.lines
			.map((l) => JSON.parse(l))
			.filter((l) => l.k === "table")
			.map((l) => l.name);
		expect(names).toEqual(["team", "user", 'odd "name"', "event", "issue"]);
		expect(dump.lines.join("\n")).not.toContain("issue_search_data");
	});

	it("leave generated columns to the database", async () => {
		const dump = await dumpSqlite(reader(sample()));
		const user = dump.lines
			.map((l) => JSON.parse(l))
			.find((l) => l.k === "table" && l.name === "user");
		expect(user.cols).not.toContain("lower_email");
	});

	it("come out the same for the same data, so unchanged data dedupes", async () => {
		const db = sample();
		expect(joinLines((await dumpSqlite(reader(db))).lines)).toBe(
			joinLines((await dumpSqlite(reader(db))).lines),
		);
	});

	it("start over when the schema changes between rounds", async () => {
		const db = sample();
		let rounds = 0;
		const changing: SqlReader = {
			async readTogether(statements) {
				rounds++;
				if (rounds === 3) db.exec("CREATE TABLE late (x)");
				return statements.map((sql) => db.prepare(sql).all() as Row[]);
			},
		};
		const dump = await dumpSqlite(changing);
		expect(dump.lines.some((l) => l.includes('"name":"late"'))).toBe(true);
		// The first try saw the change in its third call, the sizes; the second made all four.
		expect(rounds).toBe(7);
	});

	it("give up when the schema never settles", async () => {
		const db = sample();
		let n = 0;
		const restless: SqlReader = {
			async readTogether(statements) {
				const rows = statements.map((sql) => db.prepare(sql).all() as Row[]);
				db.exec(`CREATE TABLE t${n++} (x)`);
				return rows;
			},
		};
		await expect(dumpSqlite(restless)).rejects.toBeInstanceOf(DumpError);
	});

	it("restore a foreign key to a column only a unique index makes unique", async () => {
		// Better Auth's OAuth tables do this. D1 always checks foreign keys, and SQLite refuses a
		// row whose foreign key points at columns no index makes unique yet.
		const db = new DatabaseSync(":memory:");
		db.exec(`
			CREATE TABLE token (id INTEGER PRIMARY KEY, client_id TEXT REFERENCES client(client_id));
			CREATE TABLE client (id INTEGER PRIMARY KEY, client_id TEXT NOT NULL);
			CREATE UNIQUE INDEX client_client_id ON client (client_id);
			CREATE INDEX token_client ON token (client_id);
			INSERT INTO client (client_id) VALUES ('a'), ('b');
			INSERT INTO token (client_id) VALUES ('b'), ('a'), (NULL);
		`);
		const copy = restore((await dumpSqlite(reader(db))).lines);
		expect(contents(copy, ["client", "token"])).toEqual(contents(db, ["client", "token"]));
		const indexes = copy
			.prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name")
			.all()
			.map((r) => r.name);
		expect(indexes).toEqual(["client_client_id", "token_client"]);
		expect(copy.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("dump an empty database", async () => {
		const copy = restore((await dumpSqlite(reader(new DatabaseSync(":memory:")))).lines);
		expect(copy.prepare("SELECT count(*) AS n FROM sqlite_master").get()).toEqual({ n: 0 });
	});
});

describe("restoring a dump", () => {
	it("refuses one that stops early", async () => {
		const lines = (await dumpSqlite(reader(sample()))).lines;
		expect(() => [...restoreSql(lines.slice(0, -1))]).toThrow(/incomplete/);
	});

	it("refuses one whose row count is off", async () => {
		const lines = (await dumpSqlite(reader(sample()))).lines;
		const firstRow = lines.findIndex((x) => x.includes('"k":"row"'));
		const missingRow = lines.filter((_, at) => at !== firstRow);
		expect(() => [...restoreSql(missingRow)]).toThrow(/rows but holds/);
	});

	it("refuses what isn't a dump", () => {
		expect(() => [...restoreSql(["not json"])]).toThrow(DumpError);
		expect(() => [...restoreSql([])]).toThrow(/empty/);
		expect(() => [...restoreSql(['{"k":"head","format":"other","version":1}'])]).toThrow(
			/version 1/,
		);
	});

	it("refuses rows for a table it never made", () => {
		const lines = [
			'{"k":"head","format":"sqlite-jsonl","version":1,"consistent":true}',
			'{"k":"row","t":"user","v":"1"}',
		];
		expect(() => [...restoreSql(lines)]).toThrow(/hasn't made/);
	});

	it("survives a round trip through one file", async () => {
		const lines = (await dumpSqlite(reader(sample()))).lines;
		expect(splitLines(joinLines(lines))).toEqual(lines);
	});
});

describe("a dump read from its chunks", () => {
	/** Bytes cut where `cuts` say, as a repository's chunks are. */
	function cutAt(bytes: Uint8Array, cuts: number[]): Uint8Array[] {
		const chunks: Uint8Array[] = [];
		let from = 0;
		for (const at of [...cuts, bytes.length]) {
			chunks.push(bytes.subarray(from, at));
			from = at;
		}
		return chunks;
	}

	it("has the lines splitLines finds, wherever the chunks are cut", () => {
		const texts = [
			'{"v":"Grüße, 🙂 ışık"}\n\n{"v":"ğ"}\n',
			'{"v":"ç"}\n{"v":"no line break at the end 🙂"}',
			"\n",
			"",
		];
		for (const text of texts) {
			const bytes = utf8(text);
			// One cut at every byte, a character's middle included, and every byte its own chunk.
			for (let at = 0; at <= bytes.length; at++) {
				expect([...new DumpLines(cutAt(bytes, [at]))], `${text} at ${at}`).toEqual(
					splitLines(text),
				);
			}
			const everyByte = Array.from({ length: bytes.length }, (_, i) => i);
			expect([...new DumpLines(cutAt(bytes, everyByte))]).toEqual(splitLines(text));
		}
		expect([...new DumpLines([])]).toEqual([]);
	});

	it("restores as the lines themselves do, and can be read again", async () => {
		const lines = (await dumpSqlite(reader(sample()))).lines;
		const bytes = utf8(joinLines(lines));
		const cuts = Array.from({ length: 40 }, (_, i) => Math.floor((bytes.length * i) / 40));
		const chunked = new DumpLines(cutAt(bytes, cuts));
		expect([...restoreSql(chunked)]).toEqual([...restoreSql(lines)]);
		expect([...chunked]).toEqual(lines);
	});

	it("streams the same statements as a restore from buffered lines", async () => {
		const lines = (await dumpSqlite(reader(sample()))).lines;
		const bytes = utf8(joinLines(lines));
		const cuts = Array.from({ length: bytes.length }, (_, i) => i);
		async function* chunks() {
			yield* cutAt(bytes, cuts);
		}
		const plan = await planRestore(readDumpLines(chunks()));
		expect(plan.summary.rows).toBeGreaterThan(0);
		const streamed: string[] = [];
		for await (const statement of restoreSqlStream(readDumpLines(chunks()), plan)) {
			streamed.push(statement);
		}
		expect(streamed).toEqual([...restoreSql(lines)]);
	});

	it("names the line that isn't UTF-8", () => {
		const bad = Uint8Array.from([...utf8('{"k":"head"}\n{"v":"'), 0xff, ...utf8('"}\n')]);
		expect(() => [...new DumpLines([bad])]).toThrow(
			new DumpError("Line 2 of the dump is not UTF-8."),
		);
	});
});

describe("a table with many columns", () => {
	/** How deep a statement's `||` go, as SQLite counts them: a plain chain is one level a step. */
	function depth(sql: string): number {
		const levels = [0];
		let deepest = 0;
		for (const [token] of sql.matchAll(/"(?:[^"]|"")*"|'(?:[^']|'')*'|\|\||[()]/g)) {
			if (token === "(") levels.push(0);
			else if (token === "||") levels.push((levels.pop() ?? 0) + 1);
			else if (token === ")") {
				const inner = levels.pop() ?? 0;
				levels.push(Math.max(levels.pop() ?? 0, inner + 1));
			}
			deepest = Math.max(deepest, levels.at(-1) ?? 0);
		}
		return deepest;
	}

	// D1 refuses an expression deeper than 100, and lets a table have 100 columns.
	it("stays far from D1's limit on an expression's depth, whole and in pages", async () => {
		const db = new DatabaseSync(":memory:");
		const cols = Array.from({ length: 100 }, (_, i) => `c${i}`);
		db.exec(`CREATE TABLE wide (${cols.join(", ")})`);
		const insert = db.prepare(`INSERT INTO wide VALUES (${cols.map(() => "?").join(", ")})`);
		for (let row = 0; row < 3; row++) insert.run(...cols.map((c) => `${c} of ${row}, it's`));
		for (const pageBytes of [undefined, 500]) {
			let deepest = 0;
			const dump = await dumpSqlite(
				{
					readTogether(statements) {
						deepest = Math.max(deepest, ...statements.map(depth));
						return reader(db).readTogether(statements);
					},
				},
				{ pageBytes },
			);
			expect(deepest).toBeGreaterThan(0);
			expect(deepest).toBeLessThan(40);
			expect(contents(restore(dump.lines), ["wide"])).toEqual(contents(db, ["wide"]));
		}
	});

	it("counts a plain chain as the depth D1 refuses", () => {
		expect(depth(Array.from({ length: 58 }, () => "quote(a)").join(" || ',' || "))).toBeGreaterThan(
			100,
		);
	});
});

describe("a dump read a page at a time", () => {
	/** A reader that keeps each call's statements, and may change the database after one. */
	function counting(db: DatabaseSync, after?: (call: number) => void) {
		const calls: string[][] = [];
		const read: SqlReader = {
			async readTogether(statements) {
				calls.push(statements);
				const rows = statements.map((sql) => db.prepare(sql).all() as Row[]);
				after?.(calls.length);
				return rows;
			},
		};
		return { read, calls };
	}

	/** The sample with more issues, so that a table takes pages. */
	function larger(): DatabaseSync {
		const db = sample();
		const issue = db.prepare("INSERT INTO issue (title, body) VALUES (?, ?)");
		for (let i = 0; i < 40; i++) issue.run(`Issue ${i}`, `Body ${i} ${"ğüş 🙂 ".repeat(i % 5)}`);
		return db;
	}

	it("has the lines one read has, in calls of about a page", async () => {
		const whole = await dumpSqlite(reader(larger()));
		const { read, calls } = counting(larger());
		const paged = await dumpSqlite(read, { pageBytes: 200 });
		expect(paged.lines).toEqual(whole.lines);
		expect(paged.stats).toEqual({ ...whole.stats, consistent: true });
		const pages = calls.filter((statements) => statements.some((sql) => sql.includes("LIMIT")));
		expect(pages.length).toBeGreaterThan(5);
		// Each call reads the change counter, so a write in between shows.
		for (const statements of calls.slice(2))
			expect(statements).toContain("SELECT total_changes() AS t");
		expect(restore(paged.lines).prepare("SELECT count(*) AS n FROM issue").get()).toEqual({
			n: 42,
		});
	});

	it("keeps a page to its size when the long rows lie side by side", async () => {
		const db = sample();
		const issue = db.prepare("INSERT INTO issue (title, body) VALUES (?, ?)");
		for (let i = 0; i < 300; i++) issue.run("short", "x");
		for (let i = 0; i < 6; i++) issue.run("long", "y".repeat(900));
		issue.run("longer than a page", "z".repeat(3000));
		issue.run("last", "x");
		const whole = await dumpSqlite(reader(db));
		const pages: { rows: number; bytes: number }[] = [];
		const paged = await dumpSqlite(
			{
				async readTogether(statements) {
					const all = await reader(db).readTogether(statements);
					for (const [i, sql] of statements.entries()) {
						if (!sql.startsWith("SELECT quote(rowid) AS r")) continue;
						const rows = all[i] ?? [];
						pages.push({
							rows: rows.length,
							bytes: rows.reduce((n, row) => n + Buffer.byteLength(String(row.v)), 0),
						});
					}
					return all;
				},
			},
			{ pageBytes: 2000 },
		);
		expect(paged.lines).toEqual(whole.lines);
		expect(pages.length).toBeGreaterThan(5);
		for (const page of pages) expect(page.rows === 1 || page.bytes <= 2000).toBe(true);
		expect(pages.filter((page) => page.bytes > 2000)).toEqual([
			expect.objectContaining({ rows: 1 }),
		]);
	});

	// Over RPC a string with any character past Latin-1 takes two bytes for each UTF-16 unit, and
	// an emoji is two units. A page must keep to twice its size on the way, whatever it holds.
	it.each([
		["plain letters", "y"],
		["Turkish letters", "ğ"],
		["Thai letters", "ก"],
		["emoji", "🙂"],
		["one emoji among plain letters", "🙂yyyyyyyyyyyyyyyyyyy"],
	])("keeps an answer to twice a page's size with %s", async (_, text) => {
		const db = sample();
		const issue = db.prepare("INSERT INTO issue (title, body) VALUES (?, ?)");
		for (let i = 0; i < 60; i++) issue.run("t", text.repeat(Math.ceil(100 / text.length)));
		const whole = await dumpSqlite(reader(db));
		let largest = 0;
		const paged = await dumpSqlite(
			{
				async readTogether(statements) {
					const all = await reader(db).readTogether(statements);
					// The rows' own text: the plan before them holds only names and SQL.
					const units = all.flat().reduce((n, row) => n + String(row.v ?? "").length, 0);
					largest = Math.max(largest, units * 2);
					return all;
				},
			},
			{ pageBytes: 2000 },
		);
		expect(paged.lines).toEqual(whole.lines);
		expect(largest).toBeGreaterThan(0);
		expect(largest).toBeLessThanOrEqual(2 * 2000);
	});

	it("reads a small database in one call, as before", async () => {
		const { read, calls } = counting(sample());
		const dump = await dumpSqlite(read, { pageBytes: 1_000_000 });
		expect(dump.lines).toEqual((await dumpSqlite(reader(sample()))).lines);
		// The plan's two, the sizes, then every row at once.
		expect(calls).toHaveLength(4);
	});

	it("starts over when the database changes between pages", async () => {
		const db = larger();
		const { read, calls } = counting(db, (call) => {
			if (call === 5)
				db.prepare("INSERT INTO issue (title, body) VALUES ('late', 'a page late')").run();
		});
		const dump = await dumpSqlite(read, { pageBytes: 200 });
		expect(dump.lines.filter((text) => text.includes("a page late"))).toHaveLength(1);
		// The first try stopped at its next call, and the second read everything again.
		expect(
			calls.filter((statements) => statements[0]?.startsWith("SELECT type, name")).length,
		).toBeGreaterThan(2);
		expect(dump.stats.consistent).toBe(true);
		expect(JSON.parse(dump.lines[0] ?? "")).toMatchObject({ k: "head", consistent: true });
	});

	it("says so when the database never stops changing", async () => {
		const db = larger();
		let n = 0;
		const { read } = counting(db, () => {
			db.prepare("INSERT INTO event (what) VALUES (?)").run(`busy ${n++}`);
		});
		const dump = await dumpSqlite(read, { pageBytes: 200 });
		expect(dump.stats.consistent).toBe(false);
		expect(JSON.parse(dump.lines[0] ?? "")).toMatchObject({ k: "head", consistent: false });
		// Still a whole dump: it restores, with the rows each page saw.
		expect(restore(dump.lines).prepare("SELECT count(*) AS n FROM issue").get()).toEqual({ n: 42 });
	});

	it("refuses a table too large for a page that has no rowid to page by", async () => {
		const db = sample();
		const odd = db.prepare(`INSERT INTO "odd ""name""" VALUES (?, ?)`);
		for (let i = 0; i < 30; i++) odd.run(`key ${i}`, "a value that takes some room");
		await expect(dumpSqlite(reader(db), { pageBytes: 200 })).rejects.toThrow(
			new DumpError(
				'odd "name" is too large to read at once, and has no rowid to read it a page at a time.',
			),
		);
	});
});

describe("restoring a row longer than a statement may be", () => {
	/** Bytes that are no text at all: every value 0 to 255, over and over. */
	const noise = (length: number) => Uint8Array.from({ length }, (_, i) => (i * 7919) % 256);

	function longRows(): DatabaseSync {
		const db = new DatabaseSync(":memory:");
		db.exec(`
			CREATE TABLE doc (id INTEGER PRIMARY KEY, title TEXT, body TEXT, data BLOB, score REAL);
			CREATE TABLE strict_blob (id INTEGER PRIMARY KEY, b BLOB NOT NULL) STRICT;
			CREATE TABLE keyed (k TEXT PRIMARY KEY, v TEXT CHECK (length(v) > 100000)) WITHOUT ROWID;
			CREATE TABLE _gateweave_restore_parts (x TEXT);
			CREATE VIRTUAL TABLE notes USING fts5(text);
		`);
		const doc = db.prepare("INSERT INTO doc VALUES (?, ?, ?, ?, ?)");
		// Quotes, which are doubled in SQL, and characters of every UTF-8 length, at odd offsets, so
		// pieces end next to each kind.
		doc.run(1, "short", `x${"'".repeat(60_000)}é${"😀".repeat(30_000)}`, noise(150_000), 1.5);
		doc.run(2, "two", "é".repeat(70_000), null, null);
		doc.run(3, `t${"'🎉".repeat(20_000)}`, `b${"€'".repeat(25_000)}`, noise(60_000), -0.25);
		doc.run(4, "small", "fits", noise(3), 0);
		db.prepare("INSERT INTO strict_blob VALUES (?, ?)").run(1, noise(200_000));
		db.prepare("INSERT INTO keyed VALUES (?, ?)").run("k", "v".repeat(150_000));
		db.prepare("INSERT INTO _gateweave_restore_parts VALUES (?)").run("mine");
		db.prepare("INSERT INTO notes (rowid, text) VALUES (?, ?)").run(7, "n".repeat(120_000));
		return db;
	}

	const LONG_TABLES = ["doc", "strict_blob", "keyed", "_gateweave_restore_parts"];

	it("keeps every statement under D1's limit and every value as it was", async () => {
		const source = longRows();
		const lines = (await dumpSqlite(reader(source))).lines;
		const statements = [...restoreSql(lines)];
		const longest = Math.max(...statements.map((sql) => Buffer.byteLength(sql, "utf8")));
		expect(longest).toBeLessThanOrEqual(90_000);

		const restored = restore(lines);
		expect(contents(restored, LONG_TABLES)).toEqual(contents(source, LONG_TABLES));
		const notes = "SELECT rowid, text FROM notes WHERE notes MATCH 'n*'";
		expect(restored.prepare(notes).all()).toEqual(source.prepare(notes).all());
		const types = "SELECT typeof(body) AS body, typeof(data) AS data FROM doc ORDER BY id";
		expect(restored.prepare(types).all()).toEqual(source.prepare(types).all());
	});

	it("leaves no table of its own behind, and the dump's table of that name alone", async () => {
		const lines = (await dumpSqlite(reader(longRows()))).lines;
		const restored = restore(lines);
		const names = (
			restored.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
				name: string;
			}[]
		).map((row) => row.name);
		expect(names).toContain("_gateweave_restore_parts");
		expect(names.filter((name) => name.startsWith("_gateweave_restore_parts_"))).toEqual([]);
		expect(restored.prepare("SELECT x FROM _gateweave_restore_parts").all()).toEqual([
			{ x: "mine" },
		]);
	});

	it("writes short rows as before", async () => {
		const lines = (await dumpSqlite(reader(sample()))).lines;
		expect([...restoreSql(lines)].some((sql) => sql.includes("_gateweave_restore_parts"))).toBe(
			false,
		);
	});
});

describe("FTS5 content", () => {
	it("tells own, external and contentless tables apart", () => {
		expect(ftsContent("CREATE VIRTUAL TABLE a USING fts5(x)")).toBe("own");
		expect(ftsContent("CREATE VIRTUAL TABLE a USING fts5(x, content='issue')")).toBe("external");
		expect(ftsContent("CREATE VIRTUAL TABLE a USING fts5(x, content = issue)")).toBe("external");
		expect(ftsContent("CREATE VIRTUAL TABLE a USING fts5(x, content='')")).toBe("none");
		expect(ftsContent('CREATE VIRTUAL TABLE a USING fts5(x, content="")')).toBe("none");
	});
});

describe("a statement in an error", () => {
	it("says what it does and to which object, and nothing else", () => {
		const said = {
			'INSERT INTO "person" ("id", "email") VALUES (1, \'ada@example.com\');':
				'INSERT INTO "person"',
			"CREATE TABLE person (id INTEGER PRIMARY KEY, email TEXT DEFAULT 'x@y.z');":
				"CREATE TABLE person",
			"CREATE UNIQUE INDEX IF NOT EXISTS [by email] ON person (email);":
				"CREATE UNIQUE INDEX IF NOT EXISTS [by email]",
			"CREATE VIEW grown AS SELECT * FROM person WHERE email = 'ada@example.com';":
				"CREATE VIEW grown",
			"CREATE TRIGGER `on add` AFTER INSERT ON person WHEN new.email = 'ada@example.com' BEGIN SELECT 1; END;":
				"CREATE TRIGGER `on add`",
			"CREATE VIRTUAL TABLE search USING fts5 (email);": "CREATE VIRTUAL TABLE search",
			"DELETE FROM sqlite_sequence WHERE name = 'person';": "DELETE FROM sqlite_sequence",
			"PRAGMA defer_foreign_keys = on;": "PRAGMA defer_foreign_keys",
		};
		for (const [statement, description] of Object.entries(said)) {
			expect(describeStatement(statement), statement).toBe(description);
		}
	});
});

describe("a snapshot of many objects", () => {
	it("keeps each object's dump under its name, and nothing that could leave the folder", () => {
		expect(objectFile("ws_01J9.x-y")).toBe("objects/ws_01J9.x-y.jsonl");
		expect(objectOf("objects/ws_01J9.x-y.jsonl")).toBe("ws_01J9.x-y");
		for (const bad of ["", ".hidden", "../up", "a/b", "a\b", "x".repeat(201), "with space"]) {
			expect(() => objectFile(bad), bad).toThrow(DumpError);
		}
		for (const path of ["objects/.jsonl", "objects/a/b.jsonl", "objects/a.sql", "database.sql"]) {
			expect(objectOf(path), path).toBeUndefined();
		}
		expect(isDumpFile("database.jsonl")).toBe(true);
		expect(isDumpFile("objects/a.jsonl")).toBe(true);
		expect(isDumpFile("notes.txt")).toBe(false);
	});
});
