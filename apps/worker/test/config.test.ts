import { describe, expect, it } from "vitest";
import text from "../wrangler.jsonc?raw";

interface Configuration {
	d1_databases?: { binding: string; database_id?: string }[];
	vars: { SOURCES: { name: string; kind: string; binding: string }[] };
}

// Comments go, strings stay as they are: a URL in one has two slashes too.
const config = JSON.parse(
	text.replace(/("(?:\\.|[^"\\])*")|\/\/.*$|\/\*[\s\S]*?\*\//gm, (_, string) => string ?? ""),
) as Configuration & { env: Record<string, Configuration> };

describe("wrangler.jsonc", () => {
	it.each([["the top level", config], ...Object.entries(config.env)])(
		"binds a database for each d1 source and names a source for each, in %s",
		(_, each) => {
			const sources = each.vars.SOURCES.filter((source) => source.kind === "d1");
			// The catalog is the Worker's own, and no source.
			const bindings = (each.d1_databases ?? [])
				.map((database) => database.binding)
				.filter((binding) => binding !== "CATALOG");
			expect(sources.map((source) => source.binding).sort()).toEqual(bindings.sort());
		},
	);
});
