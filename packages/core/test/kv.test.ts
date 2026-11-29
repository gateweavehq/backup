import { describe, expect, it } from "vitest";
import { fromUtf8, KV_INDEX, type KvEntry, readKvIndex, utf8, writeKvIndex } from "../src";

const entry = (key: string, extra: Partial<KvEntry> = {}): KvEntry => ({
	key,
	size: 3,
	...extra,
});

describe("a KV namespace's snapshot", () => {
	it("lists its keys in kv.json, in key order, a line each", () => {
		const entries = [
			entry("b", { expiration: "2027-01-01T00:00:00.000Z", metadata: { sort: 2 } }),
			entry("a\nnewline", { metadata: { owner: "one" } }),
			entry("ä"),
		];
		const bytes = writeKvIndex(entries);
		const lines = fromUtf8(bytes).split("\n");
		expect(KV_INDEX).toBe("kv.json");
		expect(lines[0]).toBe('{"format":"kv-namespace","version":1,"keys":3}');
		expect(lines).toHaveLength(5);
		expect(readKvIndex(bytes)).toEqual([entries[1], entries[0], entries[2]]);
		expect(readKvIndex(writeKvIndex([]))).toEqual([]);
	});

	it("refuses a kv.json that isn't whole and right", () => {
		const good = fromUtf8(writeKvIndex([entry("a"), entry("b")]));
		const lines = good.split("\n");
		const broken = (text: string) => () => readKvIndex(utf8(text));
		expect(broken("")).toThrow("kv.json doesn't start as one does.");
		expect(broken(lines.slice(0, 2).join("\n"))).toThrow(
			"kv.json says it lists 2 keys, and lists 1.",
		);
		expect(broken([lines[0], lines[2], lines[1]].join("\n"))).toThrow(
			"kv.json's line 3 is out of order, or twice.",
		);
		expect(broken([lines[0], lines[1], lines[1]].join("\n"))).toThrow(
			"kv.json's line 3 is out of order, or twice.",
		);
		const wrong = [
			{ ...entry("a"), size: -1 },
			{ ...entry("a"), key: "" },
			{ ...entry("a"), expiration: 1 },
			"not an object",
		];
		for (const value of wrong) {
			const text = ['{"format":"kv-namespace","version":1,"keys":1}', JSON.stringify(value)].join(
				"\n",
			);
			// It names the line, never what is on it, which may be a person's key name or metadata.
			expect(broken(text)).toThrow("kv.json's line 2 isn't a key's.");
		}
	});
});
