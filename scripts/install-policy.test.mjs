import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const DAY = 24 * 60 * 60 * 1000;
const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

/** The packages of bun.lock, read with Bun's own parser since the file is JSON with commas. */
async function lockedPackages() {
	const { stdout } = await exec(
		"bun",
		[
			"-e",
			"console.log(JSON.stringify(Bun.JSONC.parse(await Bun.file(process.argv[1]).text()).packages))",
			fileURLToPath(new URL("../bun.lock", import.meta.url)),
		],
		{ windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
	);
	return JSON.parse(stdout);
}

test("the lock keeps Linux binary filters and install-script metadata", async () => {
	// An older updater can keep the lock's format number and still drop these fields.
	const packages = await lockedPackages();
	let pairs = 0;
	for (const [name, entry] of Object.entries(packages)) {
		if (!name.includes("-linux") || !name.includes("musl")) continue;
		const base = name.replace("-linuxmusl-", "-linux-").replace(/-musl$/, "");
		const other = packages[base] ? base : `${base}-gnu`;
		// Some architectures ship a single Linux binary.
		if (other === name || !packages[other]) continue;
		assert.equal(entry[2].libc, "musl", name);
		assert.equal(packages[other][2].libc, "glibc", other);
		pairs += 1;
	}
	assert.ok(pairs > 0, "bun.lock must hold pairs of Linux binaries");
	const withScripts = Object.values(packages)
		.filter((entry) => entry[2]?.hasInstallScript)
		.map((entry) => entry[0].slice(0, entry[0].lastIndexOf("@")));
	assert.deepEqual([...new Set(withScripts)].sort(), ["esbuild", "fsevents", "workerd"]);
});

/** An empty project with this repository's install settings. */
async function fixture() {
	const directory = await mkdtemp(join(tmpdir(), "backup-install-"));
	await copyFile(new URL("../bunfig.toml", import.meta.url), join(directory, "bunfig.toml"));
	return directory;
}

function install(cwd, registry, args = []) {
	return exec("bun", ["install", "--no-cache", "--registry", registry, ...args], {
		cwd,
		timeout: 30_000,
		windowsHide: true,
		env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(cwd, "cache") },
	});
}

test("a new version is refused until it is 14 days old", async () => {
	const name = "backup-age-fixture";
	const ages = { "1.0.0": 15, "1.0.1": 13 };
	const server = createServer((request, response) => {
		if (request.url !== `/${name}`) return response.writeHead(404).end();
		const versions = {};
		const time = {};
		for (const [version, days] of Object.entries(ages)) {
			const tarball = `${registry}/${name}-${version}.tgz`;
			versions[version] = { name, version, dist: { tarball } };
			time[version] = new Date(Date.now() - days * DAY).toISOString();
		}
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ name, versions, time, "dist-tags": { latest: "1.0.1" } }));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const registry = `http://127.0.0.1:${server.address().port}`;
	const resolve = async (version) => {
		const directory = await fixture();
		try {
			await writeFile(
				join(directory, "package.json"),
				JSON.stringify({ name: "fixture", dependencies: { [name]: version } }),
			);
			await install(directory, registry, ["--lockfile-only", "--ignore-scripts"]);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	};
	try {
		await resolve("1.0.0");
		await assert.rejects(resolve("1.0.1"), (error) =>
			error.stderr.includes("minimum-release-age: 1209600"),
		);
	} finally {
		server.close();
	}
});

test("only esbuild and workerd run their install scripts", async () => {
	const { trustedDependencies } = manifest;
	assert.deepEqual(trustedDependencies, ["esbuild", "workerd"]);
	const directory = await fixture();
	try {
		// Local stand-ins. Without a list of our own, Bun would trust sharp by default.
		const dependencies = {};
		for (const name of ["esbuild", "workerd", "sharp"]) {
			const folder = join(directory, "fixtures", name);
			await mkdir(folder, { recursive: true });
			await writeFile(
				join(folder, "package.json"),
				JSON.stringify({ name, version: "0.0.0", scripts: { postinstall: "node marker.cjs" } }),
			);
			await writeFile(
				join(folder, "marker.cjs"),
				"require('node:fs').writeFileSync('executed', 'yes')",
			);
			dependencies[name] = `file:./fixtures/${name}`;
		}
		await writeFile(
			join(directory, "package.json"),
			JSON.stringify({ name: "fixture", dependencies, trustedDependencies }),
		);
		await install(directory, "http://127.0.0.1:1");
		const installed = (name, file) => readFile(join(directory, "node_modules", name, file), "utf8");
		for (const name of trustedDependencies) assert.equal(await installed(name, "executed"), "yes");
		await installed("sharp", "package.json");
		await assert.rejects(installed("sharp", "executed"), { code: "ENOENT" });
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
