/**
 * Where a folder restore puts each file. A bucket's key can be any text, and not every text can
 * be a path: such a file goes to `renamed/<SHA-256 of its path>`, and the restore lists it.
 */
import { createHash } from "node:crypto";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BUCKET_DIR } from "@gateweave/backup-core";

export interface Placed {
	/** Where the file goes, under the folder. */
	path: string;
	/** Why that isn't under its own name. */
	why?: string;
}

/** Disks take names up to this many bytes. */
const NAME_BYTES = 255;

export function renamed(path: string, why: string): Placed {
	return { path: `renamed/${createHash("sha256").update(path).digest("hex")}`, why };
}

function unfit(path: string, platform: NodeJS.Platform): string | undefined {
	const parts = path.split("/");
	if (parts.some((part) => part === "" || part === "." || part === "..")) {
		return "its name has an empty, . or .. part";
	}
	if (path.includes("\\") || path.includes("\0")) return "its name has a \\ or a NUL";
	if (parts.some((part) => Buffer.byteLength(part) > NAME_BYTES)) {
		return `a part of its name is longer than ${NAME_BYTES} bytes`;
	}
	// biome-ignore lint/suspicious/noControlCharactersInRegex: Windows refuses them in names.
	if (platform === "win32" && parts.some((part) => /[<>:"|?*\x01-\x1f]|[ .]$/.test(part))) {
		return "Windows takes no such name";
	}
	return undefined;
}

/** Whether the folder's disk treats names that differ only in case as one, as macOS's does. */
export async function foldsCase(folder: string): Promise<boolean> {
	await mkdir(folder, { recursive: true });
	const probe = join(folder, `.case-probe-${process.pid}`);
	await writeFile(probe, "", { flag: "wx" });
	try {
		await stat(join(folder, `.CASE-PROBE-${process.pid}`));
		return true;
	} catch {
		return false;
	} finally {
		await rm(probe, { force: true });
	}
}

/**
 * A place for each path, the same every time for the same paths, so a restore run again finds
 * what it wrote. Only a bucket's or a namespace's files (`files/…`) may be renamed; any other
 * path a snapshot names is kept as it is, for the caller to check.
 */
export function layOut(
	paths: string[],
	{ folded, platform = process.platform }: { folded: boolean; platform?: NodeJS.Platform },
): Placed[] {
	const same = (path: string) => (folded ? path.normalize("NFC").toLowerCase() : path);
	const folders = new Set<string>();
	for (const path of paths) {
		if (unfit(path, platform)) continue;
		const parts = path.split("/");
		for (let i = 1; i < parts.length; i++) folders.add(same(parts.slice(0, i).join("/")));
	}
	const claimed = new Set<string>();
	return paths.map((path) => {
		if (!path.startsWith(BUCKET_DIR)) return { path };
		const why = unfit(path, platform);
		if (why) return renamed(path, why);
		if (folders.has(same(path))) return renamed(path, "another name has it as a folder");
		if (claimed.has(same(path))) {
			return renamed(path, "this disk takes it for another name that differs only in case");
		}
		claimed.add(same(path));
		return { path };
	});
}
