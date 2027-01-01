import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { generateMasterKey, MemoryStore, Repository, utf8 } from "@gateweave/backup-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run } from "../src/cli";

const KEY = generateMasterKey();
const temp = mkdtempSync(join(tmpdir(), "partial-"));
const dir = join(temp, "repo");

beforeAll(async () => {
	const store = new MemoryStore();
	const repo = await Repository.init(store, KEY);
	const { entry } = await repo.writeFile("note.txt", utf8("one object of three"));
	await repo.commit({ kind: "files", name: "notes" }, [entry], { missing: ["b", "c"] });
	for (const [key, value] of store.objects) {
		const path = join(dir, ...key.split("/"));
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, value);
	}
});
afterAll(() => rmSync(temp, { recursive: true, force: true }));

describe("a partial snapshot", () => {
	it.each([
		["snapshots", []],
		["show", []],
		["check", []],
		["restore", ["--to", join(temp, "out")]],
	])("is said to be partial by %s", async (command, more) => {
		let out = "";
		let err = "";
		const code = await run([command, dir, ...more], {
			out: (text) => {
				out += text;
			},
			err: (text) => {
				err += text;
			},
			env: { GATEWEAVE_BACKUP_KEY: KEY },
		});
		expect([code, err]).toEqual([0, ""]);
		expect(out).toContain("partial: 2 missing");
	});
});
