import { describe, expect, it } from "vitest";
import { inOrder, MemoryStore, ObjectHeldError, Repository, utf8 } from "../src";

const KEY = "A".repeat(43);
const SMALL = { min: 64, avg: 128, max: 256 };
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A store that notes what is asked of it at once, and in which requests it is told to delete. */
class Watched extends MemoryStore {
	reading = 0;
	most = 0;
	deletes: string[][] = [];
	held = new Set<string>();
	refuse = false;

	override async get(key: string) {
		this.most = Math.max(this.most, ++this.reading);
		await later(1);
		this.reading--;
		return super.get(key);
	}

	override async delete(key: string) {
		if (this.refuse) throw new Error("access denied");
		if (this.held.has(key)) throw new ObjectHeldError("held");
		this.deletes.push([key]);
		await super.delete(key);
	}
}

class Batched extends Watched {
	async deleteMany(keys: string[]) {
		if (this.refuse || keys.some((key) => this.held.has(key))) throw new Error("refused");
		this.deletes.push(keys);
		for (const key of keys) this.objects.delete(key);
	}
}

const bytes = (length: number) => crypto.getRandomValues(new Uint8Array(length));

async function filled(store: MemoryStore) {
	const repo = await Repository.init(store, KEY, { chunker: SMALL });
	const data = bytes(4000);
	const { entry } = await repo.writeFile("files/a", data);
	expect(entry.chunks.length).toBeGreaterThan(5);
	return { repo, entry, data };
}

const chunkKeys = (store: MemoryStore) =>
	[...store.objects.keys()].filter((key) => key.startsWith("data/"));

describe("reading a file", () => {
	it("asks for the next chunk while one is used, and no further ahead", async () => {
		const store = new Watched();
		const { repo, entry, data } = await filled(store);
		store.most = 0;
		expect(await repo.readWholeFile(entry)).toEqual(data);
		expect(store.most).toBe(2);
	});

	it("names the first chunk that is missing", async () => {
		const store = new Watched();
		const { repo, entry } = await filled(store);
		const [, second = ""] = entry.chunks;
		store.objects.delete(`data/${second.slice(0, 2)}/${second}`);
		await expect(repo.readWholeFile(entry)).rejects.toThrow(
			`Chunk ${second} of files/a is missing`,
		);
	});
});

describe("pruning", () => {
	/** A repository with chunks no snapshot points to, as many as one file has. */
	async function unused(store: Watched) {
		const { repo } = await filled(store);
		await repo.commit(
			{ kind: "r2", name: "x" },
			[(await repo.writeFile("b", utf8("b"))).entry],
			{},
		);
		return { repo, before: chunkKeys(store).length };
	}

	it("deletes the unused chunks in one request where the store can", async () => {
		const store = new Batched();
		const { repo, before } = await unused(store);
		const stats = await repo.prune();
		expect(stats).toMatchObject({ chunks: before, deleted: before - 1, held: 0 });
		expect(store.deletes).toHaveLength(1);
		expect(chunkKeys(store)).toHaveLength(1);
	});

	it("goes one by one when a request is refused, and leaves a held chunk for later", async () => {
		const store = new Batched();
		const { repo, before } = await unused(store);
		const index = chunkKeys(store)[0] ?? "";
		store.held.add(index);
		const stats = await repo.prune();
		expect(stats.held + stats.deleted).toBe(before - 1);
		expect(chunkKeys(store)).toHaveLength(1 + stats.held);
	});

	it("fails on another refusal, and keeps the chunks listed", async () => {
		const store = new Batched();
		const { repo, before } = await unused(store);
		store.refuse = true;
		await expect(repo.prune()).rejects.toThrow("access denied");
		expect(chunkKeys(store)).toHaveLength(before);
	});
});

describe("inOrder", () => {
	it("hands results on in order and, after a failure, starts no more", async () => {
		const started: number[] = [];
		const handed: number[] = [];
		const run = inOrder(
			[0, 1, 2, 3, 4, 5],
			3,
			async (i) => {
				started.push(i);
				await later(i === 0 ? 20 : i === 2 ? 5 : 1);
				if (i === 1 || i === 2) throw new Error(`no ${i}`);
				return i;
			},
			(value) => handed.push(value),
		);
		await expect(run).rejects.toThrow("no 1");
		expect(started).toEqual([0, 1, 2]);
		expect(handed).toEqual([0]);
	});
});
