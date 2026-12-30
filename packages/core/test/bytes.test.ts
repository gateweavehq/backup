import { describe, expect, it } from "vitest";
import {
	concat,
	fromBase64Url,
	fromHex,
	fromUtf8,
	Sha256,
	sha256Hex,
	toBase64Url,
	toHex,
	utf8,
} from "../src/bytes";

describe("hex", () => {
	it("round-trips bytes", () => {
		const bytes = utf8("a repository id");
		expect(fromHex(toHex(bytes))).toEqual(bytes);
		expect(toHex(fromHex("00112233445566778899aabbccddeeff"))).toBe(
			"00112233445566778899aabbccddeeff",
		);
	});

	it("writes lowercase pairs, padded", () => {
		expect(toHex(new Uint8Array([0, 15, 16, 255]))).toBe("000f10ff");
	});

	it("refuses an odd length, upper-case digits and characters that are not hex", () => {
		expect(() => fromHex("abc")).toThrow();
		expect(() => fromHex("AB")).toThrow();
		expect(() => fromHex("zz")).toThrow();
		expect(() => fromHex("0g")).toThrow();
	});
});

describe("base64url", () => {
	it("round-trips bytes", () => {
		const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
		expect(fromBase64Url(toBase64Url(bytes))).toEqual(bytes);
	});

	it("has no +, / or = in what it writes", () => {
		// 0xfb/ff bytes force + and / in plain base64, and the length forces padding.
		const text = toBase64Url(new Uint8Array([251, 255, 251, 255, 251]));
		expect(text).not.toMatch(/[+/=]/);
		expect(text).toMatch(/^[A-Za-z0-9_-]*$/);
	});

	it("refuses characters outside the alphabet", () => {
		expect(() => fromBase64Url("a+b")).toThrow();
		expect(() => fromBase64Url("a/b")).toThrow();
		expect(() => fromBase64Url("abc=")).toThrow();
		expect(() => fromBase64Url("not base64url!!")).toThrow();
	});
});

describe("concat", () => {
	it("joins several pieces in order", () => {
		const out = concat(utf8("one"), utf8(""), utf8("two"), utf8("three"));
		expect(fromUtf8(out)).toBe("onetwothree");
	});

	it("gives an empty array for no pieces", () => {
		expect(concat()).toHaveLength(0);
	});
});

describe("utf8", () => {
	it("round-trips text with characters outside ASCII", () => {
		const text = "İstanbul'da 5₺ — 日本語";
		expect(fromUtf8(utf8(text))).toBe(text);
	});

	it("refuses bytes that are not valid UTF-8", () => {
		expect(() => fromUtf8(new Uint8Array([0xff, 0xfe, 0xfd]))).toThrow();
		// A truncated multi-byte sequence is not valid either.
		expect(() => fromUtf8(new Uint8Array([0xc3]))).toThrow();
	});
});

describe("Sha256", () => {
	it("hashes abc as the standard test vector", async () => {
		const hash = new Sha256();
		await hash.update(utf8("abc"));
		expect(await hash.digest()).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
	});

	it("fed in pieces digests the same as the whole", async () => {
		const whole = utf8("a snapshot's bytes, as several pieces joined");
		const pieces = [whole.slice(0, 3), whole.slice(3, 20), whole.slice(20)];
		const hash = new Sha256();
		for (const piece of pieces) await hash.update(piece);
		expect(await hash.digest()).toBe(await sha256Hex(whole));
	});
});
