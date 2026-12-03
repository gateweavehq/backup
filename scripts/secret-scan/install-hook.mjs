// Runs from the `prepare` step of package.json, so `pnpm install` (or `npm install`) wires the tracked
// .githooks/pre-commit into git. It never fails the install and it never takes over hooks that exist:
//   - it does not touch core.hooksPath, so a hooks path set at any level (system, global, local) keeps
//     working, and if one is set (even to an empty value) the script stops and says so;
//   - it writes one small stub, pre-commit, into the default hooks folder, and only when no
//     pre-commit hook is there yet (or the one there is this stub). Other hooks are left alone;
//   - the stub runs .githooks/pre-commit of the worktree the commit happens in, and does nothing
//     where that file is missing, so linked worktrees on older branches keep working.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

const hooksDir = ".githooks";
const marker = "# secret-scan stub: installed by scripts/secret-scan/install-hook.mjs";
const stub = `#!/bin/sh
${marker}
# Runs the tracked pre-commit hook of the worktree this commit happens in, if that worktree has one.
root="$(git rev-parse --show-toplevel)" || exit 0
[ -f "$root/${hooksDir}/pre-commit" ] || exit 0
exec sh "$root/${hooksDir}/pre-commit" "$@"
`;

function git(...args) {
	return execFileSync("git", args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	}).trim();
}

try {
	if (
		git("rev-parse", "--is-inside-work-tree") !== "true" ||
		!existsSync(`${hooksDir}/pre-commit`)
	) {
		process.exit(0);
	}

	// The exit status of the lookup tells the cases apart, not the text it prints: `git config --get`
	// exits 0 when the key is set (also to an empty value, which Git then treats as "./"), exits 1
	// when the key is absent at every level, and exits with another status when the lookup itself fails.
	let configured;
	try {
		configured = git("config", "--get", "core.hooksPath");
	} catch (error) {
		if (error?.status !== 1) {
			console.log(
				"secret-scan: could not read core.hooksPath; the pre-commit scan was not installed.",
			);
			process.exit(0);
		}
		// Status 1: the key is not set at any level, so the default hooks folder is in use.
	}
	if (configured !== undefined) {
		console.log(
			`secret-scan: core.hooksPath is set to "${configured}"; the pre-commit scan was not installed.`,
		);
		process.exit(0);
	}

	// Only now is the default hooks folder known to be the one Git uses. It lives in the common git
	// folder, shared by every worktree of this clone, and must stay inside it: never write a hook into
	// the checkout itself.
	const commonDir = resolve(git("rev-parse", "--git-common-dir"));
	const defaultDir = resolve(git("rev-parse", "--git-path", "hooks"));
	const inside = relative(commonDir, defaultDir);
	if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
		console.log(
			"secret-scan: the default hooks folder is not inside the git folder; the pre-commit scan was not installed.",
		);
		process.exit(0);
	}
	const target = join(defaultDir, "pre-commit");
	if (existsSync(target)) {
		const text = readFileSync(target, "utf8");
		if (!text.includes(marker)) {
			console.log(
				"secret-scan: a pre-commit hook already exists in the default hooks folder; it was kept and the scan was not installed.",
			);
			process.exit(0);
		}
		if (text === stub) {
			console.log("secret-scan: the pre-commit stub is already installed; nothing to do.");
			process.exit(0);
		}
	}
	mkdirSync(defaultDir, { recursive: true });
	writeFileSync(target, stub);
	chmodSync(target, 0o755);
	console.log(
		`secret-scan: pre-commit stub installed; it runs ${hooksDir}/pre-commit in each worktree.`,
	);
} catch {
	// No git on PATH or not a checkout: nothing to install.
}
