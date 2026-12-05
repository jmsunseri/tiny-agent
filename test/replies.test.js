import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const replies = require("../src/pkjs/agent/replies.js");
const templates = require("../src/pkjs/agent/templates.js");

// Plain lists: every line is sent to the watch as-is.
const PLAIN = [
	"done", "noted", "deleted", "multi", "error",
	"noTimers", "noAlarms", "noNotes", "noReminders", "noEvents",
];

// Lists whose lines carry a placeholder, filled by the exported function.
const SLOTTED = ["noPlaces", "progress"];

const KINDS = PLAIN.concat(SLOTTED);

afterEach(() => {
	vi.restoreAllMocks();
});

describe("reply lists", () => {
	it("gives every kind exactly ten unique lines", () => {
		KINDS.forEach((kind) => {
			const list = replies.lists[kind];
			expect(list, kind).toHaveLength(10);
			expect(new Set(list).size, kind).toBe(10);
			list.forEach((line) => {
				expect(typeof line).toBe("string");
				expect(line.length, line).toBeGreaterThan(2);
			});
		});
	});

	it("keeps watch lines inside two Emery lines", () => {
		PLAIN.forEach((kind) => {
			replies.lists[kind].forEach((line) => {
				expect(line.length, line).toBeLessThanOrEqual(25);
			});
		});
		// Filled with a typical search term ("pharmacy") a place line still fits.
		replies.lists.noPlaces.forEach((line) => {
			expect(line.replace("{what}", "pharmacy").length, line).toBeLessThanOrEqual(26);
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

	it("leaves no placeholder unfilled", () => {
		for (let digit = 0; digit < 10; digit++) {
			expect(replies.noPlaces("pharmacy", 1700000000 + digit)).not.toContain("{");
			expect(replies.progress("Setting a timer", 1700000000 + digit)).not.toContain("{");
		}
	});
});

describe("empty states and progress", () => {
	it("fills the place slot from the search term", () => {
		expect(replies.noPlaces("coffee", 1700000000)).toBe(
			replies.lists.noPlaces[0].replace("{what}", "coffee"));
	});

	it("fills the progress slot with the tool verb", () => {
		expect(replies.progress("Searching the web", 1700000000)).toBe("Searching the web...");
		expect(replies.progress("Searching the web", 1700000001)).toBe("Doing it now.");
	});

	it("keeps empty states specific to their subject", () => {
		replies.lists.noTimers.forEach(line => expect(line.toLowerCase()).not.toContain("note"));
		replies.lists.noNotes.forEach(line => expect(line.toLowerCase()).not.toContain("timer"));
	});
});

describe("clarification", () => {
	it("picks one of a field's phrasings", () => {
		const spec = { questions: ["A?", "B?", "C?"] };
		[1700000000, 1700000001, 1700000002].forEach((ms) => {
			vi.spyOn(Date, "now").mockReturnValue(ms);
			expect(templates.clarification({}, [{ field: "x", spec }]))
				.toBe(spec.questions[ms % spec.questions.length]);
		});
	});

	it("still uses a single question when the field has only one", () => {
		expect(templates.clarification({}, [{
			field: "x",
			spec: { question: "How long should the timer be?" },
		}])).toBe("How long should the timer be?");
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
