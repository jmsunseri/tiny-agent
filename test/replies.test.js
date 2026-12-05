import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const replies = require("../src/pkjs/agent/replies.js");

const KINDS = ["done", "noted", "deleted", "multi", "error"];

afterEach(() => {
	vi.restoreAllMocks();
});

describe("reply lists", () => {
	it("gives every kind exactly ten short unique lines", () => {
		KINDS.forEach((kind) => {
			const list = replies.lists[kind];
			expect(list, kind).toHaveLength(10);
			expect(new Set(list).size, kind).toBe(10);
			list.forEach((line) => {
				expect(typeof line).toBe("string");
				expect(line.length, line).toBeGreaterThan(2);
				expect(line.length, line).toBeLessThanOrEqual(25);
			});
		});
	});

	it("never repeats a line across two kinds", () => {
		const seen = new Set();
		KINDS.forEach((kind) => {
			replies.lists[kind].forEach((line) => {
				expect(seen.has(line), line).toBe(false);
				seen.add(line);
			});
		});
	});

	it("keeps the failure lines free of exclamation marks", () => {
		replies.lists.error.forEach((line) => {
			expect(line.includes("!"), line).toBe(false);
		});
	});
});

describe("timestamp picker", () => {
	it("maps the last digit of the milliseconds to the list position", () => {
		KINDS.forEach((kind) => {
			for (let digit = 0; digit < 10; digit++) {
				expect(replies.pick(kind, 1700000000 + digit)).toBe(replies.lists[kind][digit]);
			}
		});
	});

	it("repeats every ten milliseconds", () => {
		expect(replies.pick("done", 1700000003)).toBe(replies.pick("done", 1700000013));
		expect(replies.pick("done", 1700000003)).not.toBe(replies.pick("done", 1700000004));
	});

	it("reads the clock when no timestamp is passed", () => {
		vi.spyOn(Date, "now").mockReturnValue(1700000007);
		expect(replies.noted()).toBe(replies.lists.noted[7]);
		expect(replies.error()).toBe(replies.lists.error[7]);
	});

	it("falls back to the done list for an unknown kind", () => {
		expect(replies.pick("nope", 1700000005)).toBe(replies.lists.done[5]);
	});

	it("handles an empty or hostile timestamp without throwing", () => {
		expect(replies.lists.done).toContain(replies.pick("done", NaN));
		expect(replies.lists.done).toContain(replies.pick("done", -1700000007));
		expect(replies.lists.done[7]).toBe(replies.pick("done", -1700000007));
	});
});
