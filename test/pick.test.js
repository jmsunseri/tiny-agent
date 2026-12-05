import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pick = require("../src/pkjs/agent/pick.js");

afterEach(() => {
	vi.restoreAllMocks();
});

describe("timestamp offset", () => {
	it("uses the last digit for a ten-item list", () => {
		for (let digit = 0; digit < 10; digit++) {
			expect(pick.offset(10, 1700000000 + digit)).toBe(digit);
		}
	});

	it("spreads any other length across the same digits", () => {
		for (let ms = 1700000000; ms < 1700000010; ms++) {
			expect(pick.offset(3, ms)).toBe(ms % 3);
			expect(pick.offset(7, ms)).toBe(ms % 7);
		}
	});

	it("stays inside the list for a one-item list and a zero length", () => {
		expect(pick.offset(1, 1700000009)).toBe(0);
		expect(pick.offset(0, 1700000009)).toBe(0);
		expect(pick.offset(undefined, 1700000009)).toBe(0);
	});

	it("survives a negative or fractional timestamp", () => {
		expect(pick.offset(10, -1700000007)).toBe(7);
		expect(pick.offset(10, 1700000003.9)).toBe(3);
		expect(pick.offset(10, Infinity)).toBeGreaterThanOrEqual(0);
	});
});

describe("timestamp pick", () => {
	it("returns the entry at the offset and wraps", () => {
		const list = ["a", "b", "c"];
		for (let ms = 1700000000; ms < 1700000010; ms++) {
			expect(pick.byTimestamp(list, ms)).toBe(list[ms % 3]);
		}
		expect(pick.byTimestamp(list, 1700000000)).toBe("c");
		expect(pick.byTimestamp(list, 1700000001)).toBe("a");
	});

	it("reads the clock when no timestamp is passed", () => {
		const now = 1700000006;
		vi.spyOn(Date, "now").mockReturnValue(now);
		const three = ["a", "b", "c"];
		const seven = ["a", "b", "c", "d", "e", "f", "g"];
		expect(pick.byTimestamp(three)).toBe(three[now % 3]);
		expect(pick.byTimestamp(seven)).toBe(seven[now % 7]);
	});

	it("returns an empty string when there is nothing to pick from", () => {
		expect(pick.byTimestamp([], 1700000000)).toBe("");
		expect(pick.byTimestamp(null, 1700000000)).toBe("");
		expect(pick.byTimestamp(undefined, 1700000000)).toBe("");
		expect(pick.byTimestamp("nope", 1700000000)).toBe("");
	});

	it("does not mutate the list", () => {
		const list = ["a", "b"];
		pick.byTimestamp(list, 1700000001);
		expect(list).toEqual(["a", "b"]);
	});
});
