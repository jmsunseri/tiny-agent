import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const webResult = require("../src/pkjs/agent/web-result.js");
const history = require("../src/pkjs/agent/history.js");
const controller = require("../src/pkjs/agent/controller.js");
const replies = require("../src/pkjs/agent/replies.js");
const pageextract = require("../src/pkjs/agent/tools/pageextract.js");

const originals = {
	decide: controller.decide,
	extractFacts: controller.extractFacts,
	pageExtract: pageextract.extract,
};

afterEach(() => {
	controller.decide = originals.decide;
	controller.extractFacts = originals.extractFacts;
	pageextract.extract = originals.pageExtract;
});

function source() {
	return {
		ok: true,
		data: {
			results: [
				{ title: "Tokyo vs Osaka: 9.8x Bigger", description: "Population 13.96M · The Tokyo metro area is also more populous, with 37.4 million people compared to 19.3 million." },
				{ title: "Osaka vs Tokyo: What is the difference?", description: "Tokyo: 13.18 million; Osaka: 2.6 million." },
				{ title: "Living in Tokyo vs Osaka", description: "Osaka is considerably smaller than Tokyo." },
			],
		},
	};
}

function focused(result, index) {
	return webResult.focusResult(result, index);
}

describe("evidence result", () => {
	it("adds the candidate that states both sides of a comparison", () => {
		const result = source();
		const next = {
			answerSource: 1,
			answerSources: [{ index: 1, probability: 0.5 }, { index: 3, probability: 0.1 }],
		};
		const evidence = webResult.evidenceResult(
			result,
			focused(result, 1),
			next,
			{ needs: [
				{ subject: "Osaka", property: "population" },
				{ subject: "Tokyo", property: "population" },
			] }
		);
		expect(evidence.data.results).toHaveLength(1);
		expect(evidence.data.results[0].title).toContain("What is the difference?");
		expect(evidence.data.results[0].description).toContain("Osaka: 2.6 million");
	});

	it("keeps the focused result when it already states both sides", () => {
		const result = source();
		const next = {
			answerSource: 2,
			answerSources: [{ index: 2, probability: 0.8 }, { index: 1, probability: 0.1 }],
		};
		const evidence = webResult.evidenceResult(
			result,
			focused(result, 2),
			next,
			{ needs: [
				{ subject: "Osaka", property: "population" },
				{ subject: "Tokyo", property: "population" },
			] }
		);
		expect(evidence.data.results).toHaveLength(1);
		expect(evidence.data.results[0].title).toContain("What is the difference?");
	});

	it("attaches the values for both sides to the selected result", () => {
		const result = source();
		const plan = {
			needs: [
				{ subject: "Osaka", property: "population" },
				{ subject: "Tokyo", property: "population" },
			],
		};
		const selected = webResult.evidenceResult(
			result,
			focused(result, 1),
			{ answerSource: 1, answerSources: [{ index: 1, probability: 0.5 }] },
			plan
		);
		webResult.attachEvidence(selected, plan);
		expect(selected.data.evidence).toEqual([
			{ subject: "Osaka", property: "population", value: "2.6 million" },
			{ subject: "Tokyo", property: "population", value: "13.18 million" },
		]);
	});

	it("covers three sides in one multi-need result", () => {
		const result = {
			data: {
				results: [{
					title: "City populations",
					description: "Tokyo: 14 million; Osaka: 2.8 million; Kyoto: 1.5 million.",
				}],
			},
		};
		const plan = { needs: [
			{ subject: "Tokyo", property: "population" },
			{ subject: "Osaka", property: "population" },
			{ subject: "Kyoto", property: "population" },
		] };
		const selected = webResult.evidenceResult(
			result,
			focused(result, 1),
			{ answerSource: 1, answerSources: [{ index: 1, probability: 0.9 }] },
			plan
		);
		webResult.attachEvidence(selected, plan);
		expect(selected.data.evidence).toHaveLength(3);
		expect(selected.data.evidence.map(item => item.value)).toEqual([
			"14 million",
			"2.8 million",
			"1.5 million",
		]);
	});

	it("finds the side that no result even names", () => {
		const result = {
			data: {
				results: [{
					title: "Tokyo population",
					description: "Tokyo has about 14 million people.",
				}],
			},
		};
		const plan = { needs: [
			{ subject: "Osaka", property: "population" },
			{ subject: "Tokyo", property: "population" },
		] };
		const missing = webResult.missingNeeds(plan, result);
		expect(missing.map(item => item.subject)).toEqual(["Osaka"]);
		expect(webResult.missingQuery(missing)).toBe("Osaka population");
	});

	it("does not treat a named side without a readable value as missing", () => {
		const result = {
			data: {
				results: [{
					title: "Osaka vs Tokyo",
					description: "Osaka and Tokyo are both large cities.",
				}],
			},
		};
		const plan = { needs: [
			{ subject: "Osaka", property: "population" },
			{ subject: "Tokyo", property: "population" },
		] };
		expect(webResult.missingNeeds(plan, result)).toEqual([]);
	});

	it("fills the evidence from the controller ranking when there is no comparison", () => {
		const result = source();
		const next = {
			answerSource: 1,
			answerSources: [
				{ index: 1, probability: 0.4 },
				{ index: 3, probability: 0.3 },
				{ index: 2, probability: 0.2 },
			],
		};
		const evidence = webResult.evidenceResult(
			result,
			focused(result, 1),
			next,
			{ needs: [{ subject: "Osaka", property: "population" }] }
		);
		expect(evidence.data.results).toHaveLength(3);
		expect(evidence.data.results[0].title).toContain("9.8x Bigger");
		expect(evidence.data.results[1].title).toContain("Living in Tokyo vs Osaka");
		expect(evidence.data.results[2].title).toContain("Osaka vs Tokyo");
	});
});

describe("remembered event", () => {
	it("writes the event fact for a live turn", () => {
		localStorage.clear();
		history.begin();
		const result = source();
		webResult.rememberEvent({
			resolvedFacts: { reference: "Tokyo" },
			prompt: "compare Tokyo and Osaka",
		}, focused(result, 0), result, { answer: "Tokyo is larger." }, null);

		expect(history.getEventFact()).toMatchObject({
			reference: "Tokyo",
			title: "Tokyo vs Osaka: 9.8x Bigger",
		});
	});

	it("does not write the event fact after cancellation", () => {
		localStorage.clear();
		history.begin();
		const result = source();
		webResult.rememberEvent({
			cancelled: () => true,
			resolvedFacts: { reference: "Tokyo" },
			prompt: "compare Tokyo and Osaka",
		}, focused(result, 0), result, { answer: "Tokyo is larger." }, null);

		expect(history.getEventFact()).toBe(null);
	});
});

describe("event mode", () => {
	it("answers no upcoming event when the snippet time has already passed", () => {
		controller.decide = function(ctx, tool, result, callback) {
			callback(null, {
				answerSource: 1,
				answerSources: [{ index: 1, probability: 0.9 }],
				next: "answer",
				probabilities: {},
				confidence: 0.9,
			});
		};
		controller.extractFacts = function(payload, question, callback) {
			callback(null, {
				answer: "Pearl Jam",
				time: "7:00 PM",
				zone: "ET",
				date: "2020-09-27",
			});
		};
		const finish = vi.fn();
		const synthesize = vi.fn();
		webResult.handle({
			eventMode: true,
			prompt: "when is the next Pearl Jam concert?",
			resolvedPrompt: "when is the next Pearl Jam concert?",
		}, {
			name: "websearch",
		}, {
			ok: true,
			data: {
				source: "brave",
				results: [{
					title: "Pearl Jam tour dates",
					description: "September 27, 2020 at 7:00 PM ET.",
				}],
			},
		}, { query: "Pearl Jam schedule" }, {
			execute: vi.fn(),
			synthesizeResult: synthesize,
			answerFromChat: vi.fn(),
			synthesisPayload: function(tool, result) { return result.data; },
			finish: finish,
			warnAndDone: vi.fn(),
			rateLimitReply: function() { return "rate limited"; },
			offsetLabel: function() { return "+00:00"; },
		});

		expect(finish).toHaveBeenCalledTimes(1);
		expect(replies.lists.noEvents).toContain(finish.mock.calls[0][0]);
		expect(synthesize).not.toHaveBeenCalled();
	});
});

describe("fact extraction budget", () => {
	function cycleResult(label, count) {
		const results = [];
		for (let i = 0; i < count; i++) {
			results.push({ title: label + " " + (i + 1), description: "Snippet " + label + " " + (i + 1) + "." });
		}
		return { ok: true, data: { source: "brave", results } };
	}

	function deps(execute) {
		return {
			execute: execute || vi.fn(),
			synthesizeResult: vi.fn(),
			answerFromChat: vi.fn(),
			synthesisPayload: function(tool, result) { return result.data; },
			finish: vi.fn(),
			warnAndDone: vi.fn(),
			rateLimitReply: function() { return "rate limited"; },
			offsetLabel: function() { return "+00:00"; },
		};
	}

	function answeringDecide(count) {
		const sources = [];
		for (let i = 1; i <= count; i++) {
			sources.push({ index: i, probability: 1 / i });
		}
		return function(ctx, tool, result, callback) {
			callback(null, {
				answerSource: 1,
				answerSources: sources,
				noSource: false,
				next: "answer",
				probabilities: {},
				confidence: 0.9,
			});
		};
	}

	it("attempts only the top two candidates per cycle, then synthesizes the best", () => {
		let extractCalls = 0;
		controller.decide = answeringDecide(5);
		controller.extractFacts = function(payload, question, callback) {
			extractCalls++;
			callback(null, null);
		};
		const theDeps = deps();
		webResult.handle({
			targetKind: "time",
			prompt: "when is the game?",
			resolvedPrompt: "when is the game?",
		}, { name: "websearch" }, cycleResult("game", 5), { query: "game" }, theDeps);

		expect(extractCalls).toBe(webResult.MAX_CANDIDATE_ATTEMPTS);
		expect(theDeps.synthesizeResult).toHaveBeenCalledTimes(1);
		expect(theDeps.finish).not.toHaveBeenCalled();
	});

	it("shares one extraction budget across search cycles", () => {
		let extractCalls = 0;
		const searched = [];
		controller.decide = answeringDecide(3);
		controller.extractFacts = function(payload, question, callback) {
			extractCalls++;
			callback(null, null);
		};
		const theDeps = deps(function(name, args, ctx, callback) {
			searched.push(args.query);
			callback(cycleResult(args.query, 3));
		});
		webResult.handle({
			targetKind: "time",
			prompt: "when is the game?",
			resolvedPrompt: "when is the game?",
			searchQueries: ["game day one", "game day two", "game day three"],
			searchIndex: 1,
		}, { name: "websearch" }, cycleResult("one", 3), { query: "game day one" }, theDeps);

		// Two attempts in each of the first two cycles spend the budget; the
		// third cycle extracts nothing and falls through to synthesis.
		expect(searched).toEqual(["game day two", "game day three"]);
		expect(extractCalls).toBe(webResult.MAX_FACT_EXTRACTIONS);
		expect(theDeps.synthesizeResult).toHaveBeenCalledTimes(1);
	});

	it("keeps flow progress off the shared turn ctx", () => {
		controller.decide = answeringDecide(3);
		controller.extractFacts = function(payload, question, callback) {
			callback(null, null);
		};
		const theDeps = deps();
		const ctx = {
			targetKind: "time",
			prompt: "when is the game?",
			resolvedPrompt: "when is the game?",
			searchQueries: ["game day one", "game day two"],
			searchIndex: 1,
		};
		webResult.handle(ctx, { name: "websearch" }, cycleResult("one", 3), { query: "game day one" }, theDeps);

		// Seeded values stay as seeded; attempts, page and missing-fact
		// retries live in per-call flow state, not on the ctx.
		expect(ctx.searchIndex).toBe(1);
		expect(ctx.factExtractAttempts).toBeUndefined();
		expect(ctx.pageTried).toBeUndefined();
		expect(ctx.missingSearchTried).toBeUndefined();
		expect(ctx.eventMode).toBeUndefined();
	});

	it("does not fetch the escalation page when the budget is spent", () => {
		pageextract.extract = vi.fn();
		controller.decide = function(ctx, tool, result, callback) {
			callback(null, {
				answerSource: null,
				answerSources: [],
				noSource: true,
				next: "search_again",
				probabilities: {},
				confidence: 0.9,
			});
		};
		controller.extractFacts = vi.fn();
		const theDeps = deps();
		webResult.handle({
			targetKind: "time",
			prompt: "when is the game?",
			resolvedPrompt: "when is the game?",
			factExtractAttempts: webResult.MAX_FACT_EXTRACTIONS,
		}, { name: "websearch" }, {
			ok: true,
			data: {
				source: "brave",
				results: [{ title: "Schedule", description: "Generic.", url: "https://example.com/schedule" }],
			},
		}, { query: "game" }, theDeps);

		expect(pageextract.extract).not.toHaveBeenCalled();
		expect(controller.extractFacts).not.toHaveBeenCalled();
		expect(theDeps.answerFromChat).toHaveBeenCalledTimes(1);
		expect(webResult.factExtractionAffordable({})).toBe(true);
		expect(webResult.factExtractionAffordable(
			{ factExtractAttempts: webResult.MAX_FACT_EXTRACTIONS })).toBe(false);
	});
});
