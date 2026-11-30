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

beforeEach(() => {
	localStorage.clear();
	localStorage.setItem("clay-settings", JSON.stringify({
		CF_ACCOUNT_ID: "account",
		CF_API_TOKEN: "token",
	}));
});

afterEach(() => {
	cloudflare.chat = originalChat;
	vi.restoreAllMocks();
});

describe("controller questions", () => {
	it("asks Clef which result states the event time", () => {
		const questions = controller.buildQuestions(payload);
		expect(questions.time_source.type).toBe("choice");
		expect(questions.time_source.criteria.r1).toContain("Schedule");
		expect(questions.time_source.criteria.r2).toContain("3:00pm Pacific");
		expect(questions.time_source.criteria.none).toContain("None");
	});

	it("turns a chosen result into a forced conversion", () => {
		const decision = controller.evaluate({
			answers: {
				sufficient: { noul: 0.1 },
				time_source: { choice: "r2", probabilities: { r1: 0.1, r2: 0.8, none: 0.1 } },
				next: { choice: "answer", probabilities: { answer: 0.9 }, confidence: 0.8 },
			},
		});
		expect(decision.timeSource).toBe(2);
		expect(decision.forceConvert).toBe(true);
		expect(decision.next).toBe("answer");
	});

	it("does not force a conversion when Clef chooses none", () => {
		const decision = controller.evaluate({
			answers: {
				sufficient: { noul: 0.9 },
				time_source: { choice: "none", probabilities: { r1: 0.1, r2: 0.1, none: 0.8 } },
				next: { choice: "answer", probabilities: { answer: 0.9 } },
			},
		});
		expect(decision.timeSource).toBe(null);
		expect(decision.forceConvert).toBe(false);
	});

	it("writes the local time and numbered results into Clef's state", () => {
		const state = controller.stateFor(
			{ prompt: "Do they play today?" },
			{ name: "websearch" },
			payload
		);
		expect(state).toContain("Current local time:");
		expect(state).toContain("Question: Do they play today?");
		expect(state).toContain("1. Schedule:");
		expect(state).toContain("2. Blazer's Edge:");
	});
});

describe("time extraction", () => {
	it("reads the time and zone from JSON", async () => {
		cloudflare.chat = vi.fn(function(model, messages, tools, options, callback) {
			callback(null, { text: '{"time":"3:00pm","zone":"Pacific"}' });
		});
		const found = await new Promise(resolve => controller.extractTime(payload, (err, value) => resolve(value)));
		expect(found).toEqual({ time: "3:00pm", zone: "Pacific", date: "" });
	});

	it("reads JSON wrapped in a code fence", async () => {
		cloudflare.chat = vi.fn(function(model, messages, tools, options, callback) {
			callback(null, { text: "```json\n{\"time\":\"1 p.m.\",\"zone\":\"ET\",\"date\":\"2026-11-29\"}\n```" });
		});
		const found = await new Promise(resolve => controller.extractTime(payload, (err, value) => resolve(value)));
		expect(found).toEqual({ time: "1 p.m.", zone: "ET", date: "2026-11-29" });
	});

	it("returns nothing when the result has no start time", async () => {
		cloudflare.chat = vi.fn(function(model, messages, tools, options, callback) {
			callback(null, { text: "NONE" });
		});
		const found = await new Promise(resolve => controller.extractTime(payload, (err, value) => resolve(value)));
		expect(found).toBe(null);
	});
});
