import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("./repair-lock.mjs", import.meta.url));

// A registry with `tool`, whose Linux binary needs glibc, and `other`, which nothing changes.
const PACKAGES = new Map([
	["tool", { binary: "tool-linux-x64" }],
	["tool-linux-x64", { os: ["linux"], cpu: ["x64"], libc: ["glibc"] }],
	["other", {}],
]);
let server;
let env;
let root;
let origin;
let clone;

before(async () => {
	server = createServer((request, response) => {
		const name = request.url.slice(1);
		const found = PACKAGES.get(name);
		if (!found) return response.writeHead(404).end();
		const { binary, ...details } = found;
		const versions = {};
		for (const version of ["1.0.0", "1.0.1"]) {
			const integrity = `sha512-${Buffer.alloc(64, `${name}${version}`).toString("base64")}`;
			const dist = { tarball: `${env.BUN_CONFIG_REGISTRY}/${name}-${version}.tgz`, integrity };
			versions[version] = { name, version, dist, ...details };
			if (binary) versions[version].optionalDependencies = { [binary]: version };
		}
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ name, versions, "dist-tags": { latest: "1.0.1" } }));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
});
after(() => server.close());

const git = (cwd, ...args) =>
	exec("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, env });
const lockOf = (folder) => readFile(join(folder, "bun.lock"), "utf8");
const repair = (...args) => exec(process.execPath, [SCRIPT, ...args], { cwd: clone, env });

async function lockWith(tool) {
	await writeFile(
		join(origin, "package.json"),
		JSON.stringify({ name: "fixture", dependencies: { other: "1.0.0", tool } }),
	);
	await exec("bun", ["install", "--lockfile-only"], { cwd: origin, env });
	return lockOf(origin);
}

/** Commits what `origin` holds as pull request 1. */
async function propose(lock) {
	await writeFile(join(origin, "bun.lock"), lock);
	await git(origin, "add", "-A");
	await git(origin, "commit", "-qm", "update");
	await git(origin, "update-ref", "refs/pull/1/head", "HEAD");
	await git(origin, "checkout", "-q", "main");
	await git(root, "clone", "-q", origin, clone);
}

let right;
beforeEach(async (t) => {
	root = await mkdtemp(join(tmpdir(), "backup-lock-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	origin = join(root, "origin");
	clone = join(root, "clone");
	env = {
		...process.env,
		BUN_CONFIG_REGISTRY: `http://127.0.0.1:${server.address().port}`,
		BUN_INSTALL_CACHE_DIR: join(root, "cache"),
		// The commits here are not this repository's: none of the person's git settings apply.
		GIT_CONFIG_GLOBAL: join(root, "no-config"),
		GIT_CONFIG_NOSYSTEM: "1",
	};
	await mkdir(origin);
	await git(origin, "init", "-q", "-b", "main");
	await lockWith("1.0.0");
	await git(origin, "add", "-A");
	await git(origin, "commit", "-qm", "main");
	await git(origin, "checkout", "-q", "--detach");
	right = await lockWith("1.0.1");
});

/** The lock as Dependabot's updater leaves it: without `libc`, and without a package. */
const damaged = () => {
	const lock = right.replace(/"libc": "glibc",? ?/, "").replace(/^ {4}"other": \[.*\n\n?/m, "");
	assert.notEqual(lock, right);
	assert.ok(!lock.includes("libc") && !lock.includes("other@"));
	return lock;
};

test("puts back what the updater dropped, and leaves the result uncommitted", async () => {
	await propose(damaged());
	const { stdout } = await repair("1");
	assert.equal(await lockOf(clone), right);
	assert.match(right, /"libc": "glibc"/);
	assert.match(stdout, /Missing in #1, and back: other@1\.0\.0\n/);
	const { stdout: status } = await git(clone, "status", "--porcelain");
	assert.equal(status, " M bun.lock\n M package.json\n");
});

test("takes the same version at another place, and names what is no longer needed", async () => {
	const other = right.match(/^ {4}"other": (\[.*\]),?$/m)[1];
	const spare = other.replace("other@1.0.0", "other@0.9.0");
	const moved = `    "tool/other": ${other},\n    "tool/spare": ${spare},\n`;
	await propose(damaged().replace(/^ {4}"tool": \[/m, (start) => moved + start));
	const { stdout } = await repair("1");
	assert.equal(await lockOf(clone), right);
	assert.match(stdout, /Only in #1, not needed here: other@0\.9\.0\n/);
	assert.doesNotMatch(stdout, /and back/);
});

test("stops and undoes its changes when a hash differs", async () => {
	const hash = right.match(/"tool": \["tool@1\.0\.1".*"(sha512-[^"]+)"\]/)[1];
	await propose(damaged().replace(hash, `sha512-${Buffer.alloc(64, "x").toString("base64")}`));
	await assert.rejects(repair("1"), { code: 1, stderr: /tool@1\.0\.1 has another hash in the/ });
	assert.equal((await git(clone, "status", "--porcelain")).stdout, "");
});

test("stops when Bun locks a version that neither the pull request nor main has", async () => {
	await propose(right.replace(/^ {4}"tool-linux-x64": \[.*\n/m, ""));
	await assert.rejects(repair("1"), {
		code: 1,
		stderr: /tool-linux-x64@1\.0\.1 is neither in the/,
	});
	assert.equal((await git(clone, "status", "--porcelain")).stdout, "");
});

test("says what to do when main has moved on in the same place", async () => {
	await propose(damaged());
	const moved = { name: "fixture", dependencies: { other: "1.0.0", tool: "0.9.0" } };
	await writeFile(join(origin, "package.json"), JSON.stringify(moved));
	await git(origin, "commit", "-qam", "move on");
	await git(clone, "pull", "-q");
	await assert.rejects(repair("1"), { code: 1, stderr: /let Dependabot rebase the pull request/ });
	assert.equal((await git(clone, "status", "--porcelain")).stdout, "");
});

test("says so too when main no longer has the file", async () => {
	await propose(damaged());
	await git(origin, "rm", "-q", "package.json");
	await git(origin, "commit", "-qm", "remove");
	await git(clone, "pull", "-q");
	await assert.rejects(repair("1"), { code: 1, stderr: /If main has moved on/ });
	assert.equal((await git(clone, "status", "--porcelain")).stdout, "");
});

test("refuses a pull request that changes other files or adds a package", async () => {
	await writeFile(join(origin, "script.mjs"), "");
	await mkdir(join(origin, "new"));
	await writeFile(join(origin, "new/package.json"), "{}");
	await propose(damaged());
	await assert.rejects(repair("1"), {
		code: 1,
		stderr:
			/does more than change package\.json files and bun\.lock: new\/package\.json, script\.mjs/,
	});
	assert.equal((await git(clone, "status", "--porcelain")).stdout, "");
});

test("does not touch a checkout with changes, or one that is not at main", async () => {
	await propose(damaged());
	await writeFile(join(clone, "mine.txt"), "mine");
	await assert.rejects(repair("1"), { code: 1, stderr: /Commit or remove your changes/ });
	await git(clone, "add", "-A");
	await git(clone, "commit", "-qm", "mine");
	await assert.rejects(repair("1"), { code: 1, stderr: /Start from the latest main/ });
	assert.equal(await readFile(join(clone, "mine.txt"), "utf8"), "mine");
});
