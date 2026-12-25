// Makes the lock of a Dependabot pull request again, from the target branch's own.
//
//   bun run repair:lock 132
//
// Dependabot's updater drops fields from bun.lock that Bun needs, such as `libc`, which tells the
// Linux binaries for glibc and musl apart. A lock that lost them installs, but not everywhere, and
// `bun install` does not put them back. So this starts from the lock on `main`, takes over only
// what the pull request changes in package.json files, and lets Bun work out the rest.
//
// It stops when Bun locks a version or hash that neither the pull request nor main has. The result is
// left uncommitted, for a pull request of its own. It pushes nothing and runs no install script.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const LOCK = "bun.lock";

const MOVED = "If main has moved on, let Dependabot rebase the pull request, then try again.";

class Stop extends Error {}

function run(command, args, input) {
	const { status, stdout, stderr, error } = spawnSync(command, args, {
		encoding: "utf8",
		input,
		maxBuffer: 64 * 1024 * 1024,
		windowsHide: true,
	});
	if (error) throw new Stop(`Could not run ${command}: ${error.message}`);
	if (status !== 0) throw new Stop(`${command} ${args[0]} failed:\n${(stderr || stdout).trim()}`);
	return stdout;
}

const git = (...args) => run("git", args);

/** The packages of a lock, read with Bun's own parser since the file is JSON with commas. */
function packagesOf(text) {
	const parse = "console.log(JSON.stringify(Bun.JSONC.parse(await Bun.stdin.text()).packages))";
	return JSON.parse(run("bun", ["-e", parse], text));
}

/**
 * Every name@version of a lock with its hash. Where a package sits in the tree is left out: Bun and
 * Dependabot's updater may place the same version differently. An entry is
 * [name@version, …, { fields }, hash], and a package of this repository has no hash.
 */
const hashesOf = (packages) =>
	new Map(
		Object.values(packages).map(([id, ...rest]) => [
			id,
			rest.filter((part) => typeof part === "string").at(-1),
		]),
	);

/**
 * What Bun locked that neither the pull request nor main has, as lines to print. One version with a
 * hash on main and another in the pull request is a reason to stop too, whichever Bun took.
 */
function problems({ main, proposed, made }) {
	const found = [];
	for (const [id, hash] of made) {
		if (proposed.has(id)) {
			if (proposed.get(id) !== hash) found.push(`${id} has another hash in the pull request`);
		} else if (!main.has(id) || main.get(id) !== hash) {
			found.push(`${id} is neither in the pull request nor on main`);
		}
	}
	return found;
}

function repair(number) {
	if (!/^[1-9]\d*$/.test(number ?? "")) {
		throw new Stop("Name the pull request by its number: bun run repair:lock 132");
	}
	process.chdir(git("rev-parse", "--show-toplevel").trim());
	if (git("status", "--porcelain").trim()) throw new Stop("Commit or remove your changes first.");

	git("fetch", "--quiet", "origin", "main");
	const main = git("rev-parse", "FETCH_HEAD").trim();
	if (git("rev-parse", "HEAD").trim() !== main) {
		throw new Stop("Start from the latest main: git switch -c chore/dependencies origin/main");
	}
	git("fetch", "--quiet", "origin", `refs/pull/${number}/head`);
	const head = git("rev-parse", "FETCH_HEAD").trim();
	const base = git("merge-base", main, head).trim();

	const paths = (...args) =>
		git("diff", "--name-only", "--no-renames", ...args, base, head)
			.split("\n")
			.filter(Boolean);
	// Only files that main has too, so that a stop can put them back.
	const manifests = paths("--diff-filter=M").filter((path) => /(^|\/)package\.json$/.test(path));
	const others = paths().filter((path) => path !== LOCK && !manifests.includes(path));
	if (others.length > 0) {
		throw new Stop(
			`#${number} does more than change package.json files and ${LOCK}: ${others.join(", ")}`,
		);
	}
	if (manifests.length === 0) throw new Stop(`#${number} changes no package.json.`);

	const before = readFileSync(LOCK, "utf8");
	const patch = git("diff", "--binary", base, head, "--", ...manifests);
	try {
		// All of it or nothing, so a failure here leaves nothing to put back.
		run("git", ["apply"], patch);
	} catch (error) {
		throw new Stop(`${error.message}\n${MOVED}`);
	}
	try {
		run("bun", ["install", "--lockfile-only", "--ignore-scripts"]);
		const made = hashesOf(packagesOf(readFileSync(LOCK, "utf8")));
		const proposed = hashesOf(packagesOf(git("show", `${head}:${LOCK}`)));
		const found = problems({ main: hashesOf(packagesOf(before)), proposed, made });
		if (found.length > 0) {
			throw new Stop(
				`The lock Bun made differs from #${number}:\n  ${found.join("\n  ")}\n` + MOVED,
			);
		}
		const back = [...made.keys()].filter((id) => !proposed.has(id));
		const gone = [...proposed.keys()].filter((id) => !made.has(id));
		console.log(`${LOCK} is made again for #${number}, with ${made.size} packages.`);
		if (back.length > 0) console.log(`Missing in #${number}, and back: ${back.join(", ")}`);
		if (gone.length > 0) console.log(`Only in #${number}, not needed here: ${gone.join(", ")}`);
		console.log("Next: bun install, bun run verify, then commit.");
	} catch (error) {
		// The checkout was clean, so these files hold nothing but what this script wrote.
		git("checkout", "--quiet", "HEAD", "--", LOCK, ...manifests);
		throw error;
	}
}

try {
	repair(process.argv[2]);
} catch (error) {
	if (!(error instanceof Stop)) throw error;
	console.error(error.message);
	process.exitCode = 1;
}
