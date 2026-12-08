import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const resolver = require("../src/pkjs/agent/resolver.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");

const originalClef = cloudflare.clef;
const originalClairic = cloudflare.clairic;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-11-30T04:03:53+08:00"));
});

afterEach(() => {
	cloudflare.clef = originalClef;
	cloudflare.clairic = originalClairic;
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("resolver", () => {
	it("flags relative time and follow-ups from Clef", async () => {
		cloudflare.clef = vi.fn(function(state, questions, callback) {
			expect(questions.needs_resolution).toBeTruthy();
			expect(questions.needs_context).toBeTruthy();
			expect(questions.target).toBeTruthy();
			callback(null, {
				answers: {
					needs_resolution: { noul: 0.9 },
					needs_context: { noul: 0.8 },
					target: { choice: "time" },
					polar: { noul: 0.9 },
				},
			});
		});
		const signal = await new Promise(resolve => {
			resolver.detect("Do the Pelicans have a game today?", "", (err, value) => resolve(value));
		});
		expect(signal).toEqual({
			needed: true,
			needsResolution: true,
			needsContext: true,
			target: "time",
			polar: true,
		});
	});

	it("does not run for a self-contained request", async () => {
		cloudflare.clef = vi.fn(function(state, questions, callback) {
			callback(null, {
				answers: {
					needs_resolution: { noul: 0.1 },
					needs_context: { noul: 0.1 },
					polar: { noul: 0.1 },
				},
			});
		});
		const signal = await new Promise(resolve => {
			resolver.detect("What is the capital of Australia?", "", (err, value) => resolve(value));
		});
		expect(signal).toEqual({
			needed: false,
			needsResolution: false,
			needsContext: false,
			target: "other",
			polar: false,
		});
	});

	it("reuses the router decision for a clean prompt without a second Clef call", async () => {
		cloudflare.clef = vi.fn(function(state, questions, callback) {
			expect(questions.tool).toBeTruthy();
			expect(questions.needs_resolution).toBeTruthy();
			callback(null, {
				answers: {
					tool: {
						choice: "websearch",
						probabilities: { websearch: 0.9, chat: 0.02 },
						confidence: 0.9,
					},
					needs_resolution: { noul: 0.1 },
					needs_context: { noul: 0.1 },
					target: { choice: "value" },
					polar: { noul: 0.1 },
				},
			});
		});
		cloudflare.clairic = vi.fn();
		const result = await new Promise(resolve => {
			resolver.preflight("What is the capital of Australia?", [], (err, value) => resolve(value));
		});
		expect(result.needed).toBe(false);
		expect(result.decision.kind).toBe("tool");
		expect(result.decision.tool).toBe("websearch");
		expect(cloudflare.clef).toHaveBeenCalledTimes(1);
		expect(cloudflare.clairic).not.toHaveBeenCalled();
	});

	it("extracts facts and builds a resolution when the router asks for one", async () => {
		cloudflare.clef = vi.fn(function(state, questions, callback) {
			callback(null, {
				answers: {
					tool: {
						choice: "websearch",
						probabilities: { websearch: 0.8, chat: 0.1 },
						confidence: 0.8,
					},
					needs_resolution: { noul: 0.9 },
					needs_context: { noul: 0.1 },
					target: { choice: "time" },
					polar: { noul: 0.2 },
				},
			});
		});
		cloudflare.clairic = vi.fn(function(state, fields, referenceDate, callback) {
			callback(null, {
				answers: {
					window: { value: "today" },
					date: { value: null },
					place: { value: null },
					reference: { value: "New Orleans Pelicans" },
					topic: { value: "game" },
				},
			});
		});
		const result = await new Promise(resolve => {
			resolver.preflight("Do the Pelicans have a game today?", [], (err, value) => resolve(value));
		});
		expect(result.needed).toBe(true);
		expect(result.reference).toBe("New Orleans Pelicans");
		expect(result.targetKind).toBe("time");
		expect(result.queries[0]).toBe("New Orleans Pelicans game start time November 29 2026");
		expect(cloudflare.clef).toHaveBeenCalledTimes(1);
		expect(cloudflare.clairic).toHaveBeenCalledTimes(1);
	});

	it("resolves a prompt whose relative wording is borderline", async () => {
		cloudflare.clef = vi.fn(function(state, questions, callback) {
			callback(null, {
				answers: {
					needs_resolution: { noul: 0.46 },
					needs_context: { noul: 0.49 },
					target: { choice: "time" },
					polar: { noul: 0.02 },
				},
			});
		});
		const signal = await new Promise(resolve => {
			resolver.detect("When is the next New Orleans Pelicans game?", "", (err, value) => resolve(value));
		});
		expect(signal.needed).toBe(true);
		expect(signal.needsResolution).toBe(true);
		expect(signal.needsContext).toBe(false);
	});

	it("builds an absolute window and topic from Clairic facts", async () => {
		cloudflare.clairic = vi.fn(function(state, fields, referenceDate, callback) {
			expect(fields.window).toBeTruthy();
			expect(fields.topic).toBeTruthy();
			callback(null, {
				answers: {
					window: { type: "text", value: "today" },
					date: { type: "date", value: null },
					place: { type: "text", value: null },
					reference: { type: "text", value: "New Orleans Pelicans" },
					topic: { type: "text", value: "game" },
				},
			});
		});
		const values = await new Promise(resolve => {
			resolver.facts("Do the Pelicans have a game today?", "", (err, value) => resolve(value));
		});
		expect(values.reference).toBe("New Orleans Pelicans");
		expect(values.topic).toBe("game");
		expect(new Date(values.window.start).toISOString()).toBe("2026-11-29T16:00:00.000Z");
		expect(new Date(values.window.end).toISOString()).toBe("2026-11-30T16:00:00.000Z");
	});

	it("builds a deterministic query base from the reference and topic", () => {
		expect(resolver.queryBase({
			reference: "New Orleans Pelicans",
			topic: "game",
		}, "Do the Pelicans have a game today?", "time")).toBe("New Orleans Pelicans game start time");
		expect(resolver.queryBase({
			reference: "New Orleans Pelicans",
			topic: "game",
		}, "Do the Pelicans have a game today?", "other")).toBe("New Orleans Pelicans game");
	});

	it("never repeats the reference in the query", () => {
		expect(resolver.queryBase({
			reference: "New Orleans Pelicans",
			topic: "New Orleans Pelicans game",
		}, "When is the next New Orleans Pelicans game?", "time"))
			.toBe("New Orleans Pelicans start time");
	});

	it("keeps both sides of a comparison in the query", () => {
		expect(resolver.queryBase({
			reference: "Denali",
			attribute: "height",
			compareTo: "Mount Kilimanjaro",
			relation: "compare",
		}, "Is that taller than Denali?", "value"))
			.toBe("Denali height vs Mount Kilimanjaro");
	});

	it("extracts an attribute and comparison target when present", async () => {
		cloudflare.clairic = vi.fn(function(state, fields, referenceDate, callback) {
			expect(fields.attribute).toBeTruthy();
			expect(fields.compare_to).toBeTruthy();
			callback(null, {
				answers: {
					window: { type: "text", value: "none" },
					date: { type: "date", value: null },
					place: { type: "text", value: null },
					reference: { type: "text", value: "Denali" },
					attribute: { type: "text", value: "height" },
					compare_to: { type: "text", value: "Mount Kilimanjaro" },
					relation: { type: "text", value: "compare" },
					topic: { type: "text", value: "Denali" },
				},
			});
		});
		const values = await new Promise(resolve => {
			resolver.facts("Is that taller than Denali?", "User: How tall is Mount Kilimanjaro?", (err, value) => resolve(value));
		});
		expect(values.attribute).toBe("height");
		expect(values.compareTo).toBe("Mount Kilimanjaro");
		expect(values.relation).toBe("compare");
	});



	it("uses a grounded prior subject when the pronoun reference is junk", async () => {
		cloudflare.clef = vi.fn(function(state, questions, callback) {
			callback(null, {
				answers: {
					tool: {
						choice: "websearch",
						probabilities: { websearch: 0.9, chat: 0.02 },
						confidence: 0.9,
					},
					needs_resolution: { noul: 0.9 },
					needs_context: { noul: 0.9 },
					target: { choice: "time" },
					polar: { noul: 0.1 },
				},
			});
		});
		cloudflare.clairic = vi.fn(function(state, fields, referenceDate, callback) {
			callback(null, {
				answers: {
					window: { value: "y", p_null: 0.000004, confidence: 0.998 },
					date: { value: null },
					place: { value: null },
					reference: {
						value: "21",
						p_null: 0.000158,
						confidence: 0.201,
						span: [369, 371],
						grounding_method: "literal_source",
					},
					attribute: {
						value: "co-found",
						p_null: 0.0389,
						confidence: 0.427,
						grounding_method: "literal_source",
					},
					compare_to: { value: null },
					prior_value: {
						value: "21",
						p_null: 0.200,
						confidence: 0.155,
						span: [291, 293],
						grounding_method: "literal_source",
					},
					prior_subject: {
						value: "Matthew Prince",
						p_null: 0.200,
						confidence: 0.293,
						span: [78, 92],
						grounding_method: "literal_source",
					},
					relation: { type: "enum", value: "time" },
					topic: {
						value: "Cloudflare",
						p_null: 0.000000087,
						confidence: 0.490,
						grounding_method: "literal_source",
					},
				},
			});
		});
		const messages = [
			{ role: "user", content: "Who is the current CEO of Cloudflare?" },
			{ role: "assistant", content: "Matthew Prince is the current CEO of Cloudflare." },
		];
		const result = await new Promise(resolve => {
			resolver.preflight("When did he co-found it?", messages, (err, value) => resolve(value));
		});
		expect(result.reference).toBe("");
		expect(result.attribute).toBe("co-found");
		expect(result.topic).toBe("Cloudflare");
		expect(result.priorValue).toBe("Matthew Prince");
		expect(result.queries[0]).toContain("Matthew Prince");
		expect(result.queries[0]).toContain("Cloudflare");
	});

	it("recovers the previous answer's name when the reference and prior value fail", () => {
		const messages = [
			{ role: "user", content: "Who is the current CEO of Cloudflare?" },
			{ role: "assistant", content: "Matthew Prince is the current CEO of Cloudflare." },
		];
		const signal = { target: "time", polar: false, needsContext: true, needsResolution: true };
		const result = resolver.build("When did he co-found it?", messages, signal, {
			reference: "",
			attribute: "co-found",
			topic: "co-found",
			priorSubject: "Matthew Prince",
			relation: "time",
			window: null,
		});
		expect(result.priorValue).toBe("Matthew Prince");
		expect(result.queryBase).toContain("Matthew Prince");
	});

	it("does not turn the previous answer's value into a query word", () => {
		expect(resolver.queryBase({
			reference: "",
			priorSubject: "Pebble smartwatch",
			priorValue: "January 23, 2013",
			topic: "company",
		}, "What eventually happened to the company?", "value"))
			.toBe("Pebble smartwatch company");
	});

	it("does not fall back when the request names its own subject", () => {
		const messages = [
			{ role: "user", content: "Who is the current CEO of Cloudflare?" },
			{ role: "assistant", content: "Matthew Prince is the current CEO of Cloudflare." },
		];
		const signal = { target: "value", polar: false, needsContext: true, needsResolution: true };
		const result = resolver.build("What about Osaka?", messages, signal, {
			reference: "Osaka",
			topic: "food",
			priorSubject: "Matthew Prince",
			window: null,
		});
		expect(result.priorValue).toBe("");
		expect(result.queryBase).toContain("Osaka");
		expect(result.queryBase).not.toContain("Matthew Prince");
	});

	it("builds an end-of-life query instead of a start time", () => {
		expect(resolver.queryBase({
			reference: "Node.js version",
			attribute: "supported",
		}, "When does it stop being supported?", "time"))
			.toBe("Node.js version end of life");
	});

	it("selects the previous turn that mentions the reference", () => {
		const messages = [
			{ role: "user", content: "Set an alarm for seven a.m." },
			{ role: "assistant", content: "Alarm set for 7:30 AM." },
			{ role: "user", content: "Do the New Orleans Pelicans have a game today?" },
			{ role: "assistant", content: "The Pelicans play the Trail Blazers today at 7:00 AM." },
			{ role: "user", content: "What time is that in Taipei?" },
		];
		const context = resolver.selectContext("Pelicans", messages);
		expect(context).toContain("Do the New Orleans Pelicans have a game today?");
		expect(context).toContain("The Pelicans play the Trail Blazers today at 7:00 AM.");
		expect(context).not.toContain("Set an alarm");
	});

	it("keeps both sides of a comparison in the selected context", () => {
		const messages = [
			{ role: "user", content: "How tall is Mount Kilimanjaro?" },
			{ role: "assistant", content: "Mount Kilimanjaro is 5,895 meters tall." },
			{ role: "user", content: "How tall is Mount Denali?" },
			{ role: "assistant", content: "Mount Denali is 6,190 meters high." },
			{ role: "user", content: "How much taller is the taller peak than the shorter one?" },
		];
		const context = resolver.selectContext("Mount Denali", messages, "Mount Kilimanjaro");
		expect(context).toContain("How tall is Mount Kilimanjaro?");
		expect(context).toContain("Mount Kilimanjaro is 5,895 meters tall.");
		expect(context).toContain("How tall is Mount Denali?");
	});

	it("prefers the exchange where the reference is the subject", () => {
		const messages = [
			{ role: "user", content: "For the trip, I want to visit Kyoto first." },
			{ role: "assistant", content: "Kyoto is a beautiful choice!" },
			{ role: "user", content: "I also want to see Osaka." },
			{ role: "assistant", content: "Osaka is great, and it pairs well with Kyoto." },
			{ role: "user", content: "And Nara." },
			{ role: "assistant", content: "Nara is close to Kyoto and Osaka." },
			{ role: "user", content: "Which city did I say I wanted to visit first?" },
		];
		const context = resolver.selectContext("Kyoto", messages);
		expect(context).toContain("For the trip, I want to visit Kyoto first.");
		expect(context).toContain("Kyoto is a beautiful choice!");
		expect(context).not.toContain("Nara is close");
	});

	it("drops a self-comparison and marks the resolution inconsistent", () => {
		const messages = [
			{ role: "user", content: "How tall is Mount Kilimanjaro?" },
			{ role: "assistant", content: "Mount Kilimanjaro is 5,895 meters tall." },
			{ role: "user", content: "How tall is Mount Denali?" },
			{ role: "assistant", content: "Mount Denali is 6,190 meters high." },
			{ role: "user", content: "How much taller is the taller peak than the shorter one?" },
		];
		const signal = { target: "value", polar: false, needsContext: true, needsResolution: true };
		const result = resolver.build(
			"How much taller is the taller peak than the shorter one, and what is the combined height of both summits?",
			messages,
			signal,
			{
				reference: "Mount Denali",
				attribute: "height",
				compareTo: "Mount Denali",
				priorValue: "21.565",
				relation: "compare",
				topic: "peak",
				window: null,
			}
		);
		expect(result.compareTo).toBe("");
		expect(result.priorValue).toBe("");
		expect(result.inconsistent).toBe(true);
		expect(result.queries).toEqual([]);
	});

	it("keeps a distinct comparison target and the query built from it", () => {
		const messages = [
			{ role: "user", content: "How tall is Mount Kilimanjaro?" },
			{ role: "assistant", content: "Mount Kilimanjaro is 5,895 meters tall." },
			{ role: "user", content: "How tall is Mount Denali?" },
			{ role: "assistant", content: "Mount Denali is 6,190 meters high." },
			{ role: "user", content: "How much taller is the taller peak than the shorter one?" },
		];
		const signal = { target: "value", polar: false, needsContext: true, needsResolution: true };
		const result = resolver.build(
			"How much taller is the taller peak than the shorter one?",
			messages,
			signal,
			{
				reference: "Mount Denali",
				attribute: "height",
				compareTo: "Mount Kilimanjaro",
				priorValue: "5,895 meters",
				relation: "compare",
				topic: "peak",
				window: null,
			}
		);
		expect(result.inconsistent).toBe(false);
		expect(result.compareTo).toBe("Mount Kilimanjaro");
		expect(result.queries[0]).toBe("Mount Denali height vs Mount Kilimanjaro");
	});

	it("only accepts a prior value that came from an assistant answer", () => {
		const messages = [
			{ role: "user", content: "My position is 25.0330, 121.5654." },
			{ role: "assistant", content: "Mount Kilimanjaro is 5,895 meters tall." },
		];
		const signal = { target: "value", polar: false, needsContext: true, needsResolution: true };
		const scraped = resolver.build("How much taller is it?", messages, signal, {
			reference: "Mount Kilimanjaro",
			priorValue: "21.565",
			relation: "compare",
			window: null,
		});
		expect(scraped.priorValue).toBe("");
		const scrapedSubject = resolver.build("How much taller is it?", messages, signal, {
			reference: "",
			priorSubject: "21.565",
			window: null,
		});
		expect(scrapedSubject.priorValue).toBe("");
		const copied = resolver.build("How much taller is it?", messages, signal, {
			reference: "Mount Kilimanjaro",
			compareTo: "Mount Denali",
			priorValue: "5,895 meters",
			relation: "compare",
			window: null,
		});
		expect(copied.priorValue).toBe("5,895 meters");
	});

	it("rejects low-confidence facts and normalizes the window and relation", async () => {
		cloudflare.clairic = vi.fn(function(state, fields, referenceDate, callback) {
			callback(null, {
				answers: {
					window: { type: "text", value: "y", p_null: 0.0, confidence: 0.9 },
					date: { type: "date", value: null },
					place: { type: "text", value: null },
					reference: { type: "text", value: "Mount Denali", p_null: 0.06, confidence: 0.69 },
					attribute: { type: "text", value: "height", p_null: 0.0, confidence: 0.95 },
					compare_to: { type: "text", value: "Mount Denali", p_null: 0.29, confidence: 0.33 },
					prior_value: { type: "text", value: "21.565", p_null: 0.05, confidence: 0.10 },
					relation: { type: "enum", value: "compare", p_null: 0.0, confidence: 0.30 },
					topic: { type: "text", value: "peak", p_null: 0.0, confidence: 0.31 },
				},
			});
		});
		const values = await new Promise(resolve => {
			resolver.facts("How much taller is the taller peak than the shorter one?", "", (err, value) => resolve(value));
		});
		expect(values.reference).toBe("Mount Denali");
		expect(values.attribute).toBe("height");
		expect(values.compareTo).toBe("");
		expect(values.priorValue).toBe("");
		expect(values.relation).toBe("compare");
		expect(values.topic).toBe("");
		expect(values.window).toBe(null);
	});

});
