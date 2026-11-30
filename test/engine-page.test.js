import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const engine = require("../src/pkjs/agent/engine.js");
const router = require("../src/pkjs/agent/router.js");
const extract = require("../src/pkjs/agent/extract.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");
const location = require("../src/pkjs/location.js");
const tools = require("../src/pkjs/agent/tools/index.js");
const history = require("../src/pkjs/agent/history.js");
const controller = require("../src/pkjs/agent/controller.js");
const resolver = require("../src/pkjs/agent/resolver.js");
const pageextract = require("../src/pkjs/agent/tools/pageextract.js");

const originals = {
	decide: router.decide,
	extract: extract.run,
	chat: cloudflare.chat,
	isReady: location.isReady,
	execute: tools.execute,
	controllerDecide: controller.decide,
	controllerExtract: controller.extractFacts,
	resolverResolve: resolver.resolve,
	pageExtract: pageextract.extract,
};

function snippets() {
	return {
		ok: true,
		data: {
			results: [{
				title: "2026 Schedule | Example FC",
				description: "Generic schedule page with ticket information.",
				url: "https://example.com/schedule",
			}],
		},
		text: "2026 Schedule | Example FC. Generic schedule page.",
	};
}

function runTurn(prompt) {
	return new Promise(resolve => engine.runTurn({
		prompt: prompt || "When is the next Example FC match?",
		done: (error, text) => resolve({ error, text }),
	}));
}

beforeEach(() => {
	localStorage.clear();
	localStorage.setItem("clay-settings", JSON.stringify({
		CF_ACCOUNT_ID: "account",
		CF_API_TOKEN: "token",
	}));
	history.clear();

	router.decide = function(state, criteria, callback) {
		callback(null, {
			kind: "tool",
			tool: "websearch",
			needsSynthesis: true,
			reason: "confident",
			usesPrior: false,
		});
	};
	extract.run = function(tool, state, callback) {
		callback(null, { args: { query: "Example FC schedule" }, issues: [] });
	};
	location.isReady = function() {
		return true;
	};
});

afterEach(() => {
	router.decide = originals.decide;
	extract.run = originals.extract;
	cloudflare.chat = originals.chat;
	location.isReady = originals.isReady;
	tools.execute = originals.execute;
	controller.decide = originals.controllerDecide;
	controller.extractFacts = originals.controllerExtract;
	resolver.resolve = originals.resolverResolve;
	pageextract.extract = originals.pageExtract;
	vi.restoreAllMocks();
});

describe("page escalation", () => {
	it("reads the best result page when no snippet answers", async () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: false,
				prompt: prompt,
				queryBase: "Example FC",
				queries: [],
				context: "",
				reference: "Example FC",
				topic: "match",
				place: "",
				targetKind: "value",
				polar: false,
			});
		};
		tools.execute = vi.fn(function(name, args, ctx, callback) {
			callback(snippets());
		});
		controller.decide = function(ctx, tool, result, callback) {
			callback(null, {
				noSource: true,
				answerSource: null,
				answerSources: [{ index: 1, probability: 0.2 }],
				next: "search_again",
				probabilities: {},
				confidence: 0.2,
			});
		};

		let extractedPayload = null;
		controller.extractFacts = function(payload, question, callback) {
			extractedPayload = payload;
			callback(null, {
				answer: "Sunday, December 6 at 6:00 PM ET",
				time: "",
				zone: "",
				date: "2026-12-06",
			});
		};

		const longPage = "Schedule details. ".repeat(80) + "Example Stadium. Kickoff is at 6:00 PM.";
		pageextract.extract = vi.fn(function(url, callback) {
			callback(null, {
				url: url,
				title: "2026 Schedule | Example FC",
				text: longPage,
			});
		});

		let synthesisQuestion = "";
		cloudflare.chat = vi.fn(function(model, messages, chatTools, chatOptions, callback) {
			synthesisQuestion = messages[messages.length - 1].content;
			callback(null, { text: "They play Sunday at 6 PM." });
		});

		const result = await runTurn();

		expect(result).toEqual({ error: null, text: "They play Sunday at 6 PM." });
		expect(pageextract.extract).toHaveBeenCalledTimes(1);
		expect(pageextract.extract.mock.calls[0][0]).toBe("https://example.com/schedule");
		expect(tools.execute).toHaveBeenCalledTimes(1);
		expect(extractedPayload.results[0].description).toContain("Kickoff is at 6:00 PM.");
		expect(extractedPayload.results[0].description.length).toBeGreaterThan(600);
		expect(synthesisQuestion).toContain("Sunday, December 6 at 6:00 PM ET");
		const event = history.getEventFact();
		expect(event.sourceKind).toBe("page");
		expect(event.sourceUrl).toBe("https://example.com/schedule");
		expect(event.answer).toBe("Sunday, December 6 at 6:00 PM ET");
	});

	it("falls back to chat when the page cannot be read", async () => {
		tools.execute = vi.fn(function(name, args, ctx, callback) {
			callback(snippets());
		});
		controller.decide = function(ctx, tool, result, callback) {
			callback(null, {
				noSource: true,
				answerSource: null,
				answerSources: [{ index: 1, probability: 0.2 }],
				next: "search_again",
				probabilities: {},
				confidence: 0.2,
			});
		};
		controller.extractFacts = vi.fn();
		pageextract.extract = vi.fn(function(url, callback) {
			callback({ code: "page-http", status: 403, message: "blocked" });
		});
		cloudflare.chat = vi.fn(function(model, messages, chatTools, chatOptions, callback) {
			callback(null, { text: "I couldn't find that match." });
		});

		const result = await runTurn();

		expect(result).toEqual({ error: null, text: "I couldn't find that match." });
		expect(pageextract.extract).toHaveBeenCalledTimes(1);
		expect(controller.extractFacts).not.toHaveBeenCalled();
	});

	it("spends the next date query before reading a page", async () => {
		const queries = [];
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: false,
				prompt: prompt,
				queryBase: "Example FC",
				queries: ["Example FC December 6 2026", "Example FC December 7 2026"],
				context: "",
				reference: "Example FC",
				topic: "match",
				place: "",
				targetKind: "time",
				polar: false,
			});
		};
		let decideCalls = 0;
		tools.execute = function(name, args, ctx, callback) {
			queries.push(args.query);
			callback(snippets());
		};
		controller.decide = function(ctx, tool, result, callback) {
			decideCalls++;
			if (decideCalls === 1) {
				callback(null, {
					noSource: true,
					answerSource: null,
					answerSources: [{ index: 1, probability: 0.1 }],
					next: "search_again",
					probabilities: {},
					confidence: 0.1,
				});
				return;
			}
			callback(null, {
				answerSource: 1,
				answerSources: [{ index: 1, probability: 0.9 }],
				next: "answer",
				probabilities: {},
				confidence: 0.9,
			});
		};
		controller.extractFacts = function(payload, question, callback) {
			callback(null, { answer: "Sunday, December 6 at 6:00 PM ET", time: "", zone: "", date: "" });
		};
		pageextract.extract = vi.fn();
		cloudflare.chat = vi.fn(function(model, messages, chatTools, chatOptions, callback) {
			callback(null, { text: "They play Sunday at 6 PM." });
		});

		const result = await runTurn();

		expect(result).toEqual({ error: null, text: "They play Sunday at 6 PM." });
		expect(queries).toEqual([
			"Example FC December 6 2026",
			"Example FC December 7 2026",
		]);
		expect(pageextract.extract).not.toHaveBeenCalled();
	});
});
