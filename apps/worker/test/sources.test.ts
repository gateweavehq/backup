import { describe, expect, it } from "vitest";
import { ConfigError, parseSources, pickSources, type Source } from "../src/sources";

const shop = { name: "shop", kind: "d1", binding: "SHOP_DB" } as const;
const cache = { name: "shop-cache", kind: "kv", binding: "SHOP_CACHE" } as const;
const sources: Source[] = [
	shop,
	{ name: "shop-carts", kind: "do", binding: "SHOP_APP" },
	{ name: "shop-files", kind: "r2", binding: "SHOP_FILES" },
	cache,
];

describe("parseSources", () => {
	it("reads all four kinds from an array or JSON text", () => {
		expect(parseSources(sources)).toEqual(sources);
		expect(parseSources(JSON.stringify(sources))).toEqual(sources);
	});

	it.each([
		{ problem: "invalid JSON", value: "not JSON" },
		{ problem: "JSON that isn't a list", value: JSON.stringify(shop) },
		{ problem: "a capital in a name", value: [{ ...shop, name: "Shop" }] },
		{ problem: "a 64-character name", value: [{ ...shop, name: "a".repeat(64) }] },
		{ problem: "a repeated name", value: [shop, { ...cache, name: shop.name }] },
		{ problem: "a missing binding", value: [{ name: "shop", kind: "d1" }] },
		{ problem: "a binding starting with a digit", value: [{ ...shop, binding: "1_DB" }] },
	])("refuses $problem", ({ value }) => {
		expect(() => parseSources(value)).toThrow(ConfigError);
	});

	it("names a mistyped kind and the choices without including other settings", () => {
		const read = () => parseSources([{ ...shop, kind: "D1", note: "private" }]);
		expect(read).toThrow(ConfigError);
		expect(read).toThrow(
			new ConfigError('Source shop has unknown kind "D1". Use d1, do, r2 or kv.'),
		);
	});

	it.each([
		{ problem: "a missing kind", kind: undefined },
		{ problem: "an object", kind: { note: "private" } },
		{ problem: "a long value", kind: "a".repeat(1000) },
		{ problem: "multiple lines", kind: "D1\nprivate" },
	])("keeps $problem out of the alert", ({ kind }) => {
		const read = () => parseSources([{ ...shop, kind }]);
		expect(read).toThrow(ConfigError);
		expect(read).toThrow(new ConfigError("Source shop needs a valid kind. Use d1, do, r2 or kv."));
	});
});

describe("pickSources", () => {
	it("takes all sources when no names were given", () => {
		expect(pickSources(sources, undefined)).toEqual(sources);
	});

	it("takes only the sources asked for, in the order asked", () => {
		expect(pickSources(sources, [cache.name, shop.name])).toEqual([cache, shop]);
	});

	it("refuses a name outside the list", () => {
		expect(() => pickSources(sources, [shop.name, "missing"])).toThrow(ConfigError);
	});
});
