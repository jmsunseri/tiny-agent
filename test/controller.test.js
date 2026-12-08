import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const controller = require("../src/pkjs/agent/controller.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");

const payload = {
	results: [
		{ title: "Schedule", description: "Game times for the season." },
		{ title: "Blazer's Edge", description: "Trail Blazers vs. Pelicans - 3:00pm Pacific." },
	],
};

const originalChat = cloudflare.chat;
const originalClairic = cloudflare.clairic;

beforeEach(() => {
	localStorage.clear();
	localStorage.setItem("clay-settings", JSON.stringify({
		CF_ACCOUNT_ID: "account",
		CF_API_TOKEN: "token",
	}));
});

afterEach(() => {
	cloudflare.chat = originalChat;
	cloudflare.clairic = originalClairic;
	vi.restoreAllMocks();
});

describe("controller questions", () => {
	it("asks Clef which result answers the question", () => {
		const questions = controller.buildQuestions(payload);
		expect(questions.answer_source.type).toBe("choice");
		expect(questions.answer_source.criteria.r1).toContain("Schedule");
		expect(questions.answer_source.criteria.r2).toContain("3:00pm Pacific");
		expect(questions.answer_source.criteria.none).toContain("None");
	});

	it("asks the source choice for both sides of a comparison", () => {
		const questions = controller.buildQuestions(payload, {
			resolvedFacts: { reference: "Osaka", compareTo: "Tokyo" },
		});
		expect(questions.answer_source.instructions).toContain("comparison between Osaka and Tokyo");
		expect(questions.answer_source.instructions).toContain("both");
	});

	it("returns the chosen answer source and its ranking", () => {
		const decision = controller.evaluate({
			answers: {
				sufficient: { noul: 0.1 },
				answer_source: { choice: "r2", probabilities: { r1: 0.1, r2: 0.8, none: 0.1 } },
				next: { choice: "answer", probabilities: { answer: 0.9 }, confidence: 0.8 },
			},
		});
		expect(decision.answerSource).toBe(2);
		expect(decision.answerSources[0]).toEqual({ index: 2, probability: 0.8 });
		expect(decision.next).toBe("answer");
	});

	it("returns no answer source when Clef chooses none", () => {
		const decision = controller.evaluate({
			answers: {
				sufficient: { noul: 0.9 },
				answer_source: { choice: "none", probabilities: { r1: 0.1, r2: 0.1, none: 0.8 } },
				next: { choice: "answer", probabilities: { answer: 0.9 } },
			},
		});
		expect(decision.answerSource).toBe(null);
		expect(decision.answerSources).toHaveLength(2);
	});

	it("turns an answer with no source into search_again", () => {
		const decision = controller.evaluate({
			answers: {
				answer_source: { choice: "none", probabilities: { r1: 0.1, none: 0.9 } },
				next: { choice: "answer", probabilities: { answer: 0.9 } },
			},
		});
		expect(decision.answerSource).toBe(null);
		expect(decision.next).toBe("search_again");
	});

	it("writes the local time and points at the result choices", () => {
		const state = controller.stateFor(
			{ prompt: "Do they play today?" },
			{ name: "websearch" },
			payload
		);
		expect(state).toContain("Current local time:");
		expect(state).toContain("Question: Do they play today?");
		expect(state).toContain("Result: 2 candidate results are listed in the choice options.");
		expect(state).not.toContain("Schedule");
	});

	it("gives the source choice the resolved comparison facts", () => {
		const state = controller.stateFor(
			{
				prompt: "How much smaller is Osaka?",
				resolvedFacts: {
					reference: "Osaka",
					attribute: "population",
					compareTo: "Tokyo",
					priorValue: "14 million",
				},
			},
			{ name: "websearch" },
			payload
		);
		expect(state).toContain("Resolved reference: Osaka.");
		expect(state).toContain("Resolved attribute: population.");
		expect(state).toContain("Compared with: Tokyo.");
		expect(state).toContain("Previous value: 14 million.");
	});
});

describe("fact extraction", () => {
	it("puts the question in Clairic's state", async () => {
		let state = "";
		cloudflare.clairic = vi.fn(function(text, fields, referenceDate, callback) {
			state = text;
			callback(null, { answers: {} });
		});
		await new Promise(resolve => controller.extractFacts(
			payload, "Who are they playing?", () => resolve()
		));
		expect(state).toContain("Question: Who are they playing?");
		expect(state).toContain("Blazer's Edge");
	});

	it("reads a generic answer plus optional time facts", async () => {
		cloudflare.clairic = vi.fn(function(state, fields, referenceDate, callback) {
			expect(fields.answer).toBeTruthy();
			expect(fields.time).toBeTruthy();
			callback(null, {
				answers: {
					answer: { type: "text", value: "The concert starts at 8 PM." },
					time: { type: "time", value: "20:00:00" },
					zone: { type: "text", value: "CST" },
					date: { type: "date", value: "2026-11-30" },
				},
			});
		});
		const found = await new Promise(resolve => controller.extractFacts(payload, (err, value) => resolve(value)));
		expect(found).toEqual({
			answer: "The concert starts at 8 PM.",
			time: "20:00:00",
			zone: "CST",
			date: "2026-11-30",
		});
	});

	it("reads a generic answer with no time", async () => {
		cloudflare.clairic = vi.fn(function(state, fields, referenceDate, callback) {
			callback(null, {
				answers: {
					answer: { type: "text", value: "Canberra is the capital of Australia." },
					time: { type: "time", value: null },
					zone: { type: "text", value: null },
					date: { type: "date", value: null },
				},
			});
		});
		const found = await new Promise(resolve => controller.extractFacts(payload, (err, value) => resolve(value)));
		expect(found).toEqual({
			answer: "Canberra is the capital of Australia.",
			time: "",
			zone: "",
			date: "",
		});
	});

	it("allows an empty zone", async () => {
		cloudflare.clairic = vi.fn(function(state, fields, referenceDate, callback) {
			callback(null, {
				answers: {
					answer: { type: "text", value: null },
					time: { type: "time", value: "09:00:00" },
					zone: { type: "text", value: null },
					date: { type: "date", value: "2026-11-30" },
				},
			});
		});
		const found = await new Promise(resolve => controller.extractFacts(payload, (err, value) => resolve(value)));
		expect(found).toEqual({ answer: "", time: "09:00:00", zone: "", date: "2026-11-30" });
	});

	it("rejects a low-confidence span", async () => {
		cloudflare.clairic = vi.fn(function(state, fields, referenceDate, callback) {
			callback(null, {
				answers: {
					answer: {
						type: "text",
						value: "against the Cincinnati Bengals in Week 12",
						confidence: 0.096,
						p_null: 0.0604,
					},
					time: { type: "text", value: null, p_null: 0.99 },
					zone: { type: "text", value: "ET", p_null: 0.47 },
					date: { type: "date", value: "2026-12-31", confidence: 0.008 },
				},
			});
		});
		const found = await new Promise(resolve => controller.extractFacts(payload, (err, value) => resolve(value)));
		expect(found).toBe(null);
	});

	it("keeps a clock time with a moderate null score", async () => {
		cloudflare.clairic = vi.fn(function(state, fields, referenceDate, callback) {
			callback(null, {
				answers: {
					answer: { type: "text", value: "Nov. 30", p_null: 0.0001, confidence: 0.70 },
					time: { type: "text", value: "10 p.m. ET", p_null: 0.095, confidence: 0.65 },
					zone: { type: "text", value: "ET", p_null: 0.0007 },
					date: { type: "date", value: "2026-11-30", confidence: 0.95 },
				},
			});
		});
		const found = await new Promise(resolve => controller.extractFacts(payload, (err, value) => resolve(value)));
		expect(found.time).toBe("10 p.m. ET");
		expect(found.zone).toBe("ET");
	});

	it("keeps a confident span", async () => {
		cloudflare.clairic = vi.fn(function(state, fields, referenceDate, callback) {
			callback(null, {
				answers: {
					answer: {
						type: "text",
						value: "Sacramento Kings",
						confidence: 0.72,
						p_null: 0.00003,
					},
					time: { type: "text", value: null, p_null: 0.99 },
					zone: { type: "text", value: null, p_null: 0.99 },
					date: { type: "date", value: null, p_null: 0.99 },
				},
			});
		});
		const found = await new Promise(resolve => controller.extractFacts(payload, (err, value) => resolve(value)));
		expect(found.answer).toBe("Sacramento Kings");
	});

	it("returns nothing when Clairic finds no answer or time", async () => {
		cloudflare.clairic = vi.fn(function(state, fields, referenceDate, callback) {
			callback(null, {
				answers: {
					answer: { type: "text", value: null },
					time: { type: "time", value: null },
					zone: { type: "text", value: null },
					date: { type: "date", value: null },
				},
			});
		});
		const found = await new Promise(resolve => controller.extractFacts(payload, (err, value) => resolve(value)));
		expect(found).toBe(null);
	});
});
