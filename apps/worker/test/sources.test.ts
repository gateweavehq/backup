import { describe, expect, it } from "vitest";
import { ConfigError, parseSources, pickSources } from "../src/sources";

const d1 = { name: "shop", kind: "d1", binding: "DB" };

describe("parseSources", () => {
	it("takes a list as an array and as JSON text", () => {
		const asArray = parseSources([d1]);
		const asText = parseSources(JSON.stringify([d1]));
		expect(asArray).toEqual([d1]);
		expect(asText).toEqual(asArray);
	});

	it("refuses text that is not JSON, and JSON that is not a list", () => {
		expect(() => parseSources("not json")).toThrowError(ConfigError);
		expect(() => parseSources("{}")).toThrowError(ConfigError);
		expect(() => parseSources({})).toThrowError(ConfigError);
	});

	it("refuses a name with capitals, one of 64 characters, and one used twice", () => {
		expect(() => parseSources([{ ...d1, name: "Shop" }])).toThrowError(ConfigError);
		expect(() => parseSources([{ ...d1, name: "a".repeat(64) }])).toThrowError(ConfigError);
		expect(() => parseSources([d1, { ...d1, binding: "OTHER" }])).toThrowError(ConfigError);
		// 63 characters is the most a name may have.
		expect(parseSources([{ ...d1, name: "a".repeat(63) }])).toHaveLength(1);
	});

	it("takes each of the four kinds", () => {
		for (const kind of ["d1", "do", "r2", "kv"]) {
			expect(parseSources([{ ...d1, kind }])[0]?.kind).toBe(kind);
		}
	});

	it("refuses a kind it does not know, naming it and the kinds there are", () => {
		expect(() => parseSources([{ ...d1, kind: "D1" }])).toThrowError(
			'Source shop has kind "D1"; the kinds are d1, do, r2 and kv.',
		);
		expect(() => parseSources([{ ...d1, kind: "D1" }])).toThrowError(ConfigError);
	});

	it("refuses a missing binding and one that starts with a digit", () => {
		expect(() => parseSources([{ name: "shop", kind: "d1" }])).toThrowError(ConfigError);
		expect(() => parseSources([{ ...d1, binding: "1DB" }])).toThrowError(ConfigError);
		expect(() => parseSources([{ ...d1, binding: "" }])).toThrowError(ConfigError);
	});
});

describe("pickSources", () => {
	const sources = parseSources([d1, { name: "cache", kind: "kv", binding: "KV" }]);

	it("takes all of them when no names are given", () => {
		expect(pickSources(sources, undefined)).toEqual(sources);
	});

	it("takes the names asked, in the order asked", () => {
		const picked = pickSources(sources, ["cache", "shop"]);
		expect(picked.map((s) => s.name)).toEqual(["cache", "shop"]);
	});

	it("refuses a name that is not there", () => {
		expect(() => pickSources(sources, ["missing"])).toThrowError(ConfigError);
	});
});
