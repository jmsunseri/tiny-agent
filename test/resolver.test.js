import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const resolver = require("../src/pkjs/agent/resolver.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");

const originalClef = cloudflare.clef;
const originalClairic = cloudflare.clairic;
const originalChat = cloudflare.chat;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-11-30T04:03:53+08:00"));
});

afterEach(() => {
	cloudflare.clef = originalClef;
	cloudflare.clairic = originalClairic;
	cloudflare.chat = originalChat;
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("resolver", () => {
	it("flags relative time and follow-ups from Clef", async () => {
		cloudflare.clef = vi.fn(function(state, questions, callback) {
			expect(questions.needs_resolution).toBeTruthy();
			expect(questions.needs_context).toBeTruthy();
			callback(null, {
				answers: {
					needs_resolution: { noul: 0.9 },
					needs_context: { noul: 0.8 },
				},
			});
		});
		const signal = await new Promise(resolve => {
			resolver.detect("Do the Pelicans have a game today?", "", (err, value) => resolve(value));
		});
		expect(signal).toEqual({ needed: true, needsResolution: true, needsContext: true });
	});

	it("does not run for a self-contained request", async () => {
		cloudflare.clef = vi.fn(function(state, questions, callback) {
			callback(null, {
				answers: {
					needs_resolution: { noul: 0.1 },
					needs_context: { noul: 0.1 },
				},
			});
		});
		const signal = await new Promise(resolve => {
			resolver.detect("What is the capital of Australia?", "", (err, value) => resolve(value));
		});
		expect(signal).toEqual({ needed: false, needsResolution: false, needsContext: false });
	});

	it("builds an absolute window from Clairic facts", async () => {
		cloudflare.clairic = vi.fn(function(state, fields, referenceDate, callback) {
			expect(fields.window).toBeTruthy();
			callback(null, {
				answers: {
					window: { type: "text", value: "today" },
					date: { type: "date", value: null },
					place: { type: "text", value: null },
					reference: { type: "text", value: "New Orleans Pelicans" },
				},
			});
		});
		const values = await new Promise(resolve => {
			resolver.facts("Do the Pelicans have a game today?", "", (err, value) => resolve(value));
		});
		expect(values.reference).toBe("New Orleans Pelicans");
		expect(new Date(values.window.start).toISOString()).toBe("2026-11-29T16:00:00.000Z");
		expect(new Date(values.window.end).toISOString()).toBe("2026-11-30T16:00:00.000Z");
	});

	it("parses the precise request, query, and selected context", async () => {
		cloudflare.chat = vi.fn(function(model, messages, tools, options, callback) {
			expect(messages[0].content).toContain("time window");
			expect(messages[1].content).toContain("Absolute window:");
			callback(null, {
				text: "REQUEST: Do the Pelicans have a game during the user's local day of Monday, November 30, 2026?\n" +
					"QUERY: New Orleans Pelicans game November 29 30 2026 start time\n" +
					"CONTEXT: User: What time is that in Taipei?\nAssistant: It's 3:24 AM on Monday, November 30.",
			});
		});
		const values = {
			window: {
				label: "Monday, November 30, 2026",
				start: Date.parse("2026-11-29T16:00:00Z"),
				end: Date.parse("2026-11-30T16:00:00Z"),
				utcDates: ["2026-11-29", "2026-11-30"],
			},
			reference: "New Orleans Pelicans",
		};
		const result = await new Promise(resolve => {
			resolver.rewrite("Do the Pelicans have a game today?", "", values, (err, value) => resolve(value));
		});
		expect(result.prompt).toContain("Monday, November 30, 2026");
		expect(result.query).toBe("New Orleans Pelicans game November 29 30 2026 start time");
		expect(result.context).toContain("What time is that in Taipei?");
		expect(result.window).toBe(values.window);
	});

	it("treats NONE as an empty query and context", async () => {
		cloudflare.chat = vi.fn(function(model, messages, tools, options, callback) {
			callback(null, {
				text: "REQUEST: What is the weather in Taipei today?\nQUERY: NONE\nCONTEXT: NONE",
			});
		});
		const result = await new Promise(resolve => {
			resolver.rewrite("What is the weather today?", "", {}, (err, value) => resolve(value));
		});
		expect(result.query).toBe("");
		expect(result.context).toBe("");
	});

	it("falls back to the original prompt when REQUEST is missing", async () => {
		cloudflare.chat = vi.fn(function(model, messages, tools, options, callback) {
			callback(null, { text: "QUERY: something\nCONTEXT: NONE" });
		});
		const result = await new Promise(resolve => {
			resolver.rewrite("original prompt", "", {}, (err, value) => resolve(value));
		});
		expect(result.prompt).toBe("original prompt");
	});
});
