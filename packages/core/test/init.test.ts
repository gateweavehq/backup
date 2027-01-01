import { describe, expect, it } from "vitest";
import { generateMasterKey, MemoryStore, Repository, utf8 } from "../src/index";

describe("a store that holds backups but no config.json", () => {
	it.each(["snapshots/20261101T030000Z-00000000", "data/ab/abcd"])(
		"gets no new repository over %s",
		async (key) => {
			const store = new MemoryStore();
			await store.put(key, utf8("kept"));
			await expect(Repository.init(store, generateMasterKey())).rejects.toThrow(
				"config.json is missing",
			);
			expect([...store.objects.keys()]).toEqual([key]);
		},
	);
});
