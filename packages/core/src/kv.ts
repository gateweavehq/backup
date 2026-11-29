import { fromUtf8, sha256Hex, utf8 } from "./bytes";

/**
 * A snapshot of a KV namespace (`"kind": "kv"`) keeps its values under `files/`, and
 * lists every key in `kv.json`, with the expiration and metadata KV keeps beside the bytes:
 * docs/format.md.
 */
export const KV_INDEX = "kv.json";

/** A flat, portable path even when a KV key is also another key's prefix. */
export async function kvFile(key: string): Promise<string> {
	return `files/${await sha256Hex(utf8(key))}`;
}

/** A JSON value, as KV metadata holds one. */
export type JsonValue =
	| string
	| number
	| boolean
	| null
	| JsonValue[]
	| { [key: string]: JsonValue };

/** Checks that a value can be written as JSON, as KV metadata already must be. */
export function jsonValue(value: unknown): JsonValue {
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (Array.isArray(value)) return value.map(jsonValue);
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonValue(item)]));
	}
	throw new Error("KV metadata is not JSON.");
}

/** One key of a namespace: its name, size, expiration as an ISO time, and metadata. */
export interface KvEntry {
	key: string;
	size: number;
	expiration?: string;
	metadata?: JsonValue;
}

export class KvIndexError extends Error {
	override name = "KvIndexError";
}

/**
 * `kv.json`: a head line, then one key a line, in key order. Lines, so a namespace of many keys
 * can be read one at a time.
 */
export function writeKvIndex(entries: KvEntry[]): Uint8Array<ArrayBuffer> {
	const sorted = [...entries].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	const lines = [
		JSON.stringify({ format: "kv-namespace", version: 1, keys: sorted.length }),
		...sorted.map((entry) => JSON.stringify(entry)),
	];
	return utf8(`${lines.join("\n")}\n`);
}

/** Reads `kv.json`, checking its head, every key and their count. */
export function readKvIndex(bytes: Uint8Array): KvEntry[] {
	const lines = fromUtf8(bytes).split("\n");
	if (lines.at(-1) === "") lines.pop();
	const head = parseLine(lines[0]);
	if (head?.format !== "kv-namespace" || head.version !== 1 || typeof head.keys !== "number") {
		throw new KvIndexError("kv.json doesn't start as one does.");
	}
	const entries = lines.slice(1).map((line, i) => checkEntry(parseLine(line), i + 2));
	if (entries.length !== head.keys) {
		throw new KvIndexError(`kv.json says it lists ${head.keys} keys, and lists ${entries.length}.`);
	}
	for (let i = 1; i < entries.length; i++) {
		if ((entries[i - 1]?.key ?? "") >= (entries[i]?.key ?? "")) {
			throw new KvIndexError(`kv.json's line ${i + 2} is out of order, or twice.`);
		}
	}
	return entries;
}

function parseLine(line: string | undefined): Record<string, unknown> | undefined {
	if (line === undefined) return undefined;
	try {
		const value: unknown = JSON.parse(line);
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

/** A key as kv.json lists it, or an error naming the line, never the key. */
function checkEntry(value: Record<string, unknown> | undefined, line: number): KvEntry {
	const wrong = () => new KvIndexError(`kv.json's line ${line} isn't a key's.`);
	if (!value) throw wrong();
	const { key, size, expiration, metadata } = value;
	if (typeof key !== "string" || key === "") throw wrong();
	if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw wrong();
	if (expiration !== undefined && typeof expiration !== "string") throw wrong();
	const entry: KvEntry = { key, size };
	if (expiration !== undefined) entry.expiration = expiration;
	if (metadata !== undefined) entry.metadata = jsonValue(metadata);
	return entry;
}
