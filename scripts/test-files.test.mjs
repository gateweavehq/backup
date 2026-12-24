import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// A test file renamed out of its runner's pattern stops running without a word. These tests find
// such a file by what it calls, not by its name.
const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const files = execFileSync(
	"git",
	["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
	{
		cwd: fileURLToPath(root),
		encoding: "utf8",
	},
)
	.split("\0")
	.filter((path) => /\.[cm]?[jt]sx?$/.test(path));

/** The files that import `module` and declare a test with it. */
function testsOf(module) {
	const from = new RegExp(`^import [^;]*from "${module}";`, "m");
	return files.filter((path) => {
		const source = read(path);
		return from.test(source) && /^\s*(?:test|it|describe)(?:\.\w+)*\(/m.test(source);
	});
}

test("Vitest finds every file that declares its tests", () => {
	// The `test/**/*.test.ts` pattern of each package's vitest.config.ts, and Vitest's default in
	// apps/worker.
	const pattern = /^(?:apps\/worker|packages\/(?:cli|core))\/test\/.*\.test\.ts$/;
	const found = testsOf("vitest");
	assert.ok(found.length > 0, "no file declares a Vitest test");
	assert.deepEqual(
		found.filter((path) => !pattern.test(path)),
		[],
	);
});

test("the root test script names every node:test file", () => {
	const { scripts } = JSON.parse(read("package.json"));
	const named = scripts.test.split(" ").filter((word) => word.startsWith("scripts/"));
	assert.deepEqual(named.sort(), testsOf("node:test").sort());
});
