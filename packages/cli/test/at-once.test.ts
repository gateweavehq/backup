import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BUCKET_INDEX,
	type BucketObject,
	bucketFile,
	MemoryStore,
	Repository,
	utf8,
	writeBucketIndex,
} from "@gateweave/backup-core";
import { describe, expect, it } from "vitest";
import { checkSnapshot, restoreSnapshot, restoreToBucket } from "../src/commands";
import type { S3Target } from "../src/stores";

const KEY = "A".repeat(43);
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class Slow extends MemoryStore {
	reading = 0;
	most = 0;

	override async get(key: string) {
		this.most = Math.max(this.most, ++this.reading);
		await later(20);
		this.reading--;
		return super.get(key);
	}
}

const KEYS = Array.from({ length: 40 }, (_, i) => `w/${String(i).padStart(2, "0")}.txt`);

async function snapshot(store: Slow) {
	const repo = await Repository.init(store, KEY);
	const objects: BucketObject[] = [];
	const files = [];
	for (const key of KEYS) {
		const data = utf8(`object ${key}`);
		files.push((await repo.writeFile(bucketFile(key), data)).entry);
		objects.push({
			key,
			size: data.length,
			etag: key,
			uploaded: "2026-11-12T00:00:00.000Z",
			http: {},
			custom: {},
		});
	}
	const index = await repo.writeFile(BUCKET_INDEX, writeBucketIndex(objects));
	const { name } = await repo.commit({ kind: "r2", name: "files" }, [index.entry, ...files], {});
	store.most = 0;
	return { repo, name };
}

async function timed<T>(what: string, work: () => Promise<T>) {
	const start = Date.now();
	const value = await work();
	process.stdout.write(`MEASURE ${what}: ${Date.now() - start} ms for ${KEYS.length} objects\n`);
	return value;
}

describe("a check or a restore of many objects", () => {
	it("checks eight at a time", async () => {
		const store = new Slow();
		const { repo, name } = await snapshot(store);
		expect(await timed("check", () => checkSnapshot(repo, name))).toMatchObject({ ok: true });
		expect(store.most).toBe(8);
	});

	it("writes a folder eight at a time, and lists the files in order", async () => {
		const store = new Slow();
		const { repo, name } = await snapshot(store);
		const to = await mkdtemp(join(tmpdir(), "at-once-"));
		try {
			const report = await timed("folder", () => restoreSnapshot(repo, name, { to, as: "files" }));
			expect(report.written.slice(1)).toEqual(KEYS.map((key) => join(to, "files", key)));
			expect(await readFile(join(to, "files", "w/07.txt"), "utf8")).toBe("object w/07.txt");
			expect(store.most).toBe(8);
		} finally {
			await rm(to, { recursive: true, force: true });
		}
	});

	it("puts eight at a time into a bucket, and reports them in order", async () => {
		const store = new Slow();
		const { repo, name } = await snapshot(store);
		const target = {
			location: "s3://elsewhere",
			create: async (object: { body: () => AsyncIterable<Uint8Array> }) => {
				for await (const _ of object.body());
				return "created" as const;
			},
		} as unknown as S3Target;
		const report = await timed("bucket", () => restoreToBucket(repo, name, target));
		expect(report.created).toEqual(KEYS);
		expect(store.most).toBe(8);
	});
});
