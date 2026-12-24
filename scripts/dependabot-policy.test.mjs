import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The install refuses a dependency version younger than 14 days, so Dependabot waits as long before
// it proposes one, and a major version comes by hand, in a pull request of its own. Security updates
// skip the cooldown, as they should.
const config = readFileSync(new URL("../.github/dependabot.yml", import.meta.url), "utf8");
const entries = config.split(/^ {2}- package-ecosystem:/m).slice(1);

test("Dependabot updates at least one ecosystem", () => {
	assert.ok(entries.length > 0, ".github/dependabot.yml must list an ecosystem");
});

for (const entry of entries) {
	const ecosystem = entry.split("\n")[0]?.trim();

	test(`Dependabot waits 14 days before proposing a ${ecosystem} version`, () => {
		const days = entry.match(/^ {4}cooldown:[^\n]*\n {6}default-days: *(\d+) *$/m);
		assert.ok(days, `${ecosystem} must set cooldown.default-days`);
		assert.ok(Number(days[1]) >= 14, `${ecosystem} cooldown must be at least 14 days`);
	});

	test(`Dependabot leaves ${ecosystem} major versions alone`, () => {
		assert.match(
			entry,
			/^ {6}- dependency-name: "\*"[^\n]*\n {8}update-types: \[[^\]]*"version-update:semver-major"/m,
			`${ecosystem} must ignore every major version`,
		);
	});
}

test("Dependabot updates packages through bun.lock", () => {
	const ecosystems = entries.map((entry) => entry.split("\n")[0]?.trim());
	assert.ok(ecosystems.includes("bun"), "the package ecosystem must be bun, which reads bun.lock");
	assert.ok(!ecosystems.includes("npm"), "npm would look for a lock this repository no longer has");
});
