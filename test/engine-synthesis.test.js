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

const originals = {
	decide: router.decide,
	extract: extract.run,
	chat: cloudflare.chat,
	clef: cloudflare.clef,
	isReady: location.isReady,
	execute: tools.execute,
	controllerDecide: controller.decide,
	controllerExtract: controller.extractFacts,
	resolverResolve: resolver.resolve,
};

beforeEach(() => {
	localStorage.clear();
	localStorage.setItem("clay-settings", JSON.stringify({
		CF_ACCOUNT_ID: "account",
		CF_API_TOKEN: "token",
	}));
	history.clear();
	cloudflare.clef = vi.fn(function(state, questions, callback) {
		callback(null, {
			answers: {
				sufficient: { noul: 0.9 },
				next: { choice: "answer", probabilities: { answer: 0.9 } },
			},
		});
	});
});

afterEach(() => {
	router.decide = originals.decide;
	extract.run = originals.extract;
	cloudflare.chat = originals.chat;
	cloudflare.clef = originals.clef;
	location.isReady = originals.isReady;
	tools.execute = originals.execute;
	controller.decide = originals.controllerDecide;
	controller.extractFacts = originals.controllerExtract;
	resolver.resolve = originals.resolverResolve;
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("synthesis", () => {
	it("tries a selected controller source before asking for clarification", async () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: false,
				needsContext: false,
				decision: {
					kind: "tool",
					tool: "websearch",
					needsSynthesis: true,
					usesPrior: false,
					reason: "confident",
				},
			});
		};
		extract.run = function(tool, state, callback) {
			callback(null, { args: { query: "Osaka population vs Tokyo" }, issues: [] });
		};
		tools.execute = function(name, args, ctx, callback) {
			callback({
				ok: true,
				data: {
					results: [
						{ title: "Tokyo", description: "Tokyo has 14 million people." },
						{ title: "Osaka", description: "Osaka has 2.8 million people." },
					],
				},
				text: "Tokyo and Osaka populations.",
			});
		};
		controller.decide = function(ctx, tool, result, callback) {
			callback(null, {
				answerSource: 1,
				answerSources: [{ index: 1, probability: 0.3 }],
				noSource: false,
				next: "clarify",
				probabilities: {},
				confidence: 0.3,
			});
		};
		controller.extractFacts = function(payload, question, callback) {
			callback(null, {
				answer: "Osaka is about 11.2 million smaller than Tokyo.",
				time: "",
				zone: "",
				date: "",
			});
		};
		cloudflare.chat = vi.fn(function(model, messages, schemas, options, callback) {
			callback(null, { text: "Osaka is about 11.2 million smaller than Tokyo." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "How much smaller is Osaka?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result.error).toBe(null);
		expect(result.text).toBe("Osaka is about 11.2 million smaller than Tokyo.");
		expect(result.text).not.toContain("clarify");
		expect(cloudflare.chat).toHaveBeenCalled();
	});

	it("builds a two-need plan for a clean comparison", async () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: false,
				needsContext: false,
				decision: {
					kind: "tool",
					tool: "websearch",
					needsSynthesis: true,
					usesPrior: false,
					reason: "confident",
					targetKind: "value",
					polar: false,
				},
			});
		};
		extract.run = function(tool, state, callback) {
			callback(null, {
				args: {
					query: "Trey Murphy Zion Williamson height",
					subject: "Trey Murphy",
					property: "taller",
					against: "Zion Williamson",
				},
				issues: [],
			});
		};
		tools.execute = function(name, args, ctx, callback) {
			callback({
				ok: true,
				data: {
					results: [
						{ title: "Trey Murphy III", description: "Trey Murphy III is 6-8 (203 cm) tall." },
						{ title: "Zion Williamson", description: "Zion Williamson is 6-6 (198 cm) tall." },
					],
				},
				text: "Trey Murphy III is 6-8; Zion Williamson is 6-6.",
			});
		};
		controller.decide = function(ctx, tool, result, callback) {
			callback(null, {
				answerSource: 1,
				answerSources: [{ index: 1, probability: 0.9 }, { index: 2, probability: 0.2 }],
				noSource: false,
				next: "answer",
				probabilities: {},
				confidence: 0.9,
			});
		};
		controller.extractFacts = vi.fn();
		cloudflare.chat = vi.fn(function(model, messages, schemas, options, callback) {
			callback(null, { text: "Trey Murphy is taller." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "Who is taller Trey Murphy or Zion Williamson",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result.error).toBe(null);
		const plan = history.getFactPlan();
		expect(plan.relation).toBe("compare");
		expect(plan.needs.map(need => need.subject)).toEqual(["Trey Murphy", "Zion Williamson"]);
	});

	it("replaces a JSON-shaped synthesis reply with the tool fallback", async () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: false,
				needsContext: false,
				decision: {
					kind: "tool",
					tool: "websearch",
					needsSynthesis: true,
					usesPrior: false,
					reason: "confident",
					targetKind: "value",
					polar: false,
				},
			});
		};
		extract.run = function(tool, state, callback) {
			callback(null, { args: { query: "Trey Murphy height" }, issues: [] });
		};
		tools.execute = function(name, args, ctx, callback) {
			callback({
				ok: true,
				data: {
					results: [{
						title: "Trey Murphy III",
						description: "Trey Murphy III is 6-8 (203 cm) tall.",
					}],
				},
				text: "Trey Murphy III is 6-8 (203 cm) tall.",
			});
		};
		controller.decide = function(ctx, tool, result, callback) {
			callback(null, {
				answerSource: 1,
				answerSources: [{ index: 1, probability: 0.9 }],
				noSource: false,
				next: "answer",
				probabilities: {},
				confidence: 0.9,
			});
		};
		controller.extractFacts = vi.fn();
		cloudflare.chat = vi.fn(function(model, messages, schemas, options, callback) {
			callback(null, { text: '{"results":[{"title":"Trey Murphy III"}]}' });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "Who is taller Trey Murphy or Zion Williamson",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result.error).toBe(null);
		expect(result.text).not.toContain('"results"');
		expect(result.text).toContain("Trey Murphy III is 6-8");
	});

	it("builds a fact plan from the websearch extraction on a clean turn", async () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: false,
				needsContext: false,
				decision: {
					kind: "tool",
					tool: "websearch",
					needsSynthesis: true,
					usesPrior: false,
					reason: "confident",
					targetKind: "value",
					polar: false,
				},
			});
		};
		extract.run = function(tool, state, callback) {
			callback(null, {
				args: {
					query: "Tokyo population",
					subject: "Tokyo",
					property: "population",
				},
				issues: [],
			});
		};
		tools.execute = function(name, args, ctx, callback) {
			callback({
				ok: true,
				data: {
					results: [{
						title: "Tokyo",
						description: "Tokyo has about 14 million people.",
					}],
				},
				text: "Tokyo.",
			});
		};
		controller.decide = function(ctx, tool, result, callback) {
			callback(null, {
				answerSource: 1,
				answerSources: [{ index: 1, probability: 0.9 }],
				noSource: false,
				next: "answer",
				probabilities: {},
				confidence: 0.9,
			});
		};
		controller.extractFacts = vi.fn();
		cloudflare.chat = vi.fn(function(model, messages, schemas, options, callback) {
			callback(null, { text: "Tokyo has about 14 million people." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "What is the population of Tokyo?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result.error).toBe(null);
		expect(controller.extractFacts).not.toHaveBeenCalled();
		const plan = history.getFactPlan();
		expect(plan.needs[0].subject).toBe("Tokyo");
		expect(plan.needs[0].property).toBe("population");
	});

	it("gives synthesis the full focused result for a comparison", async () => {
		let controllerState = null;
		let synthesisMessages = null;
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: true,
				prompt: prompt,
				queryBase: "Osaka population vs Tokyo",
				queries: ["Osaka population vs Tokyo 2026"],
				context: "User: What is the population of Tokyo?\nAssistant: The population of Tokyo is over 14 million.",
				reference: "Osaka",
				attribute: "population",
				compareTo: "Tokyo",
				priorValue: "14 million",
				topic: "Osaka",
				place: "",
				targetKind: "value",
				polar: false,
			});
		};
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "tool",
				tool: "websearch",
				needsSynthesis: true,
				reason: "confident",
				usesPrior: true,
			});
		};
		extract.run = function(tool, state, callback) {
			callback(null, { args: { query: "Osaka population vs Tokyo" }, issues: [] });
		};
		tools.execute = function(name, args, ctx, callback) {
			callback({
				ok: true,
				data: {
					results: [
						{
							title: "Tokyo vs Osaka: 9.8x Bigger | City Map Compare",
							description: "Population 13.96M · The Tokyo metro area is also more populous.",
						},
						{
							title: "Osaka vs Tokyo: What is the difference?",
							description: "Fact: Population#f0; Tokyo: 13.18 million; Osaka: 2.6 million · 94 specifications.",
						},
					],
				},
				text: "Tokyo and Osaka populations.",
			});
		};
		controller.decide = function(ctx, tool, result, callback) {
			controllerState = controller.stateFor(ctx, tool, result);
			callback(null, {
				answerSource: 1,
				answerSources: [{ index: 1, probability: 0.5 }, { index: 2, probability: 0.2 }],
				noSource: false,
				next: "answer",
				probabilities: {},
				confidence: 0.8,
			});
		};
		controller.extractFacts = vi.fn();
		cloudflare.chat = vi.fn(function(model, messages, schemas, options, callback) {
			synthesisMessages = messages;
			callback(null, { text: "Osaka is about 10.58 million smaller than Tokyo." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "How much smaller is Osaka?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result.error).toBe(null);
		expect(controllerState).toContain("Compared with: Tokyo");
		expect(controller.extractFacts).not.toHaveBeenCalled();
		const userMessage = synthesisMessages[synthesisMessages.length - 1].content;
		expect(userMessage).toContain("Osaka vs Tokyo: What is the difference?");
		expect(userMessage).toContain("Tokyo: 13.18 million; Osaka: 2.6 million");
		expect(userMessage).toContain('"evidence"');
		expect(userMessage).not.toContain("9.8x Bigger");
		expect(synthesisMessages[0].content).toContain("Compared with: Tokyo");
		expect(synthesisMessages[0].content).toContain("value for each side");
	});

	it("searches once for a comparison side no result names", async () => {
		const searches = [];
		let decideCalls = 0;
		let synthesisMessages = null;
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: true,
				prompt: prompt,
				queryBase: "Osaka population vs Tokyo",
				queries: ["Osaka population vs Tokyo"],
				context: "User: What is the population of Tokyo?\nAssistant: Tokyo has about 14 million people.",
				reference: "Osaka",
				attribute: "population",
				compareTo: "Tokyo",
				relation: "compare",
				targetKind: "value",
				polar: false,
			});
		};
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "tool",
				tool: "websearch",
				needsSynthesis: true,
				reason: "confident",
				usesPrior: true,
			});
		};
		extract.run = function(tool, state, callback) {
			callback(null, { args: { query: "Osaka population vs Tokyo" }, issues: [] });
		};
		tools.execute = function(name, args, ctx, callback) {
			searches.push(args.query);
			if (searches.length === 1) {
				callback({
					ok: true,
					data: {
						results: [{
							title: "Tokyo population",
							description: "Tokyo has about 14 million people.",
						}],
					},
					text: "Tokyo population.",
				});
				return;
			}
			callback({
				ok: true,
				data: {
					results: [{
						title: "Osaka vs Tokyo: What is the difference?",
						description: "Tokyo: 13.18 million; Osaka: 2.6 million.",
					}],
				},
				text: "Tokyo: 13.18 million; Osaka: 2.6 million.",
			});
		};
		controller.decide = function(ctx, tool, result, callback) {
			decideCalls++;
			callback(null, {
				answerSource: 1,
				answerSources: [{ index: 1, probability: 0.9 }],
				noSource: false,
				next: decideCalls === 1 ? "chat" : "answer",
				probabilities: {},
				confidence: 0.9,
			});
		};
		controller.extractFacts = vi.fn();
		cloudflare.chat = vi.fn(function(model, messages, schemas, options, callback) {
			synthesisMessages = messages;
			callback(null, { text: "Osaka is about 10.58 million smaller than Tokyo." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "How much smaller is Osaka?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result.error).toBe(null);
		expect(searches).toEqual(["Osaka population vs Tokyo", "Osaka population"]);
		expect(controller.extractFacts).not.toHaveBeenCalled();
		const userMessage = synthesisMessages[synthesisMessages.length - 1].content;
		expect(userMessage).toContain("Osaka: 2.6 million");
	});

	it("keeps the preflight time target when no resolution is needed", async () => {
		let extractCalls = 0;
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: false,
				needsContext: false,
				decision: {
					kind: "tool",
					tool: "websearch",
					needsSynthesis: true,
					usesPrior: false,
					reason: "confident",
					targetKind: "time",
					polar: false,
				},
			});
		};
		extract.run = function(tool, state, callback) {
			callback(null, { args: { query: "Pebble smartwatch release date" }, issues: [] });
		};
		tools.execute = function(name, args, ctx, callback) {
			callback({
				ok: true,
				data: {
					results: [{
						title: "Pebble (watch) - Wikipedia",
						description: "Pebble was first released on January 23, 2013.",
					}],
				},
				text: "Pebble was first released on January 23, 2013.",
			});
		};
		controller.decide = function(ctx, tool, result, callback) {
			callback(null, {
				answerSource: 1,
				answerSources: [{ index: 1, probability: 0.9 }],
				noSource: false,
				next: "answer",
				probabilities: {},
				confidence: 0.9,
			});
		};
		controller.extractFacts = function(payload, question, callback) {
			extractCalls++;
			callback(null, {
				answer: "January 23, 2013",
				time: "",
				zone: "",
				date: "2013-01-23",
			});
		};
		cloudflare.chat = vi.fn(function(model, messages, schemas, options, callback) {
			callback(null, { text: "The Pebble was released on January 23, 2013." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "When was the Pebble smartwatch first released?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result.error).toBe(null);
		expect(extractCalls).toBe(1);
		expect(result.text).toContain("January 23, 2013");
	});

	it("uses the low effort level in production", async () => {
		let options = null;
		let messages = null;
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "tool",
				tool: "websearch",
				needsSynthesis: true,
				reason: "confident",
			});
		};
		extract.run = function(tool, state, callback) {
			callback(null, { args: { query: "test query" }, issues: [] });
		};
		tools.execute = function(name, args, ctx, callback) {
			callback({
				ok: true,
				data: { results: [{ title: "Test", description: "Evidence" }] },
				text: "Test. Evidence",
			});
		};
		cloudflare.chat = vi.fn(function(model, chatMessages, chatTools, chatOptions, callback) {
			messages = chatMessages;
			options = chatOptions;
			callback(null, { text: "The answer." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "what is the answer?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({ error: null, text: "The answer." });
		expect(options).toMatchObject({ effort: "low" });
		expect(messages[0].content).toContain("User timezone offset");
	});

	it("adds absolute event times converted to the user's timezone", async () => {
		let messages = null;
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "tool",
				tool: "websearch",
				needsSynthesis: true,
				reason: "confident",
			});
		};
		extract.run = function(tool, state, callback) {
			callback(null, { args: { query: "test query" }, issues: [] });
		};
		tools.execute = function(name, args, ctx, callback) {
			callback({
				ok: true,
				data: {
					results: [{
						title: "Pelicans schedule",
						description: "Next match on Nov 29, 2026, 11:00:00 PM UTC",
					}],
				},
				text: "Pelicans schedule.",
			});
		};
		cloudflare.chat = vi.fn(function(model, chatMessages, chatTools, chatOptions, callback) {
			messages = chatMessages;
			callback(null, { text: "Yes, they play today at 7:00 AM." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "Do the Pelicans have a game today?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({ error: null, text: "Yes, they play today at 7:00 AM." });
		const user = messages[messages.length - 1].content;
		expect(user).toContain("Absolute times:");
		expect(user).not.toContain("2026-11-29T23:00:00.000Z");
		expect(user).not.toContain("UTC");
		expect(user).toContain("at 7:00 AM");
	});

	it("sends a referential time question to chat instead of the clock tool", async () => {
		let calls = 0;
		history.begin();
		history.append("user", "Do the New Orleans Pelicans have a game today?");
		history.append("assistant", "Yes, against the Trail Blazers at 3:00 PM Pacific Time.");
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "tool",
				tool: "time",
				reason: "confident",
				needsSynthesis: false,
				usesPrior: true,
			});
		};
		tools.execute = vi.fn();
		cloudflare.chat = vi.fn(function(model, chatMessages, chatTools, chatOptions, callback) {
			if (typeof chatOptions === "function") {
				callback = chatOptions;
				chatOptions = {};
			}
			calls++;
			if (calls === 1) {
				expect(chatTools.some(tool =>
					(tool.function && tool.function.name === "convert_time") ||
					tool.name === "convert_time"
				)).toBe(true);
				expect(chatOptions.toolChoice).toBe("required");
				callback(null, {
					text: "",
					toolCalls: [{
						name: "convert_time",
						arguments: {
							time: "3:00 PM",
							from: "Pacific",
							to: "+08:00",
						},
					}],
				});
				return;
			}
			callback(null, { text: "unexpected second chat call" });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "What time is that in Taipei?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result.error).toBe(null);
		expect(result.text).toContain("That is ");
		expect(result.text).toContain("7:00 AM");
		expect(result.text).not.toContain("+08:00");
		expect(tools.execute).not.toHaveBeenCalled();
		expect(calls).toBe(1);
	});

	it("converts a follow-up from the stored event zone, not the model's guess", async () => {
		let calls = 0;
		history.begin();
		history.append("user", "Do the New Orleans Pelicans have a game today?");
		history.append("assistant", "Yes, today at 7:00 AM.");
		history.setTimeFact({
			time: "3:00 PM",
			zone: "Pacific",
			date: "2026-11-29",
			local: "Monday, November 30 at 7:00 AM (+08:00)",
		});
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "tool",
				tool: "time",
				reason: "confident",
				needsSynthesis: false,
				usesPrior: true,
			});
		};
		cloudflare.chat = vi.fn(function(model, chatMessages, chatTools, chatOptions, callback) {
			calls++;
			expect(chatOptions.toolChoice).toBe("required");
			callback(null, {
				text: "",
				toolCalls: [{
					name: "convert_time",
					arguments: {
						time: "7:00 AM",
						from: "ET",
						to: "+08:00",
					},
				}],
			});
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "What time is that in Taipei?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result.error).toBe(null);
		expect(result.text).toContain("7:00 AM");
		expect(result.text).toContain("Monday, November 30 at 7:00 AM");
		expect(result.text).not.toContain("8:00 PM");
		expect(calls).toBe(1);
	});

	it("converts the snippet Clef points at before synthesis", async () => {
		let synthesisMessages = null;
		let decideCalls = 0;
		let extractCalls = 0;
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: false,
				prompt: prompt,
				queryBase: "New Orleans Pelicans game",
				queries: ["pelicans game today"],
				context: "",
				reference: "New Orleans Pelicans",
				topic: "game",
				place: "",
				targetKind: "time",
				polar: false,
			});
		};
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
			callback(null, { args: { query: "pelicans game today" }, issues: [] });
		};
		tools.execute = function(name, args, ctx, callback) {
			callback({
				ok: true,
				data: {
					results: [
						{ title: "Scores", description: "Pelicans news." },
						{ title: "Blazer's Edge", description: "Trail Blazers vs. Pelicans - 3:00pm Pacific." },
					],
				},
				text: "Pelicans news.",
			});
		};
		controller.decide = function(ctx, tool, result, callback) {
			decideCalls++;
			callback(null, {
				sufficient: false,
				answerSource: 2,
				answerSources: [{ index: 2, probability: 0.9 }],
				next: "answer",
				probabilities: {},
				confidence: 0.5,
			});
		};
		controller.extractFacts = function(payload, question, callback) {
			extractCalls++;
			callback(null, { answer: "Sunday, November 29, 2026", time: "3:00pm", zone: "Pacific", date: "2026-11-29" });
		};
		cloudflare.chat = vi.fn(function(model, messages, chatTools, chatOptions, callback) {
			synthesisMessages = messages;
			callback(null, { text: "Yes, they play today at 7:00 AM." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "Do the Pelicans have a game today?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({ error: null, text: "It was Monday, November 30 at 7:00 AM." });
		expect(cloudflare.chat).not.toHaveBeenCalled();
		expect(decideCalls).toBe(1);
		expect(extractCalls).toBe(1);
	});

	it("resolves ambiguous language before routing and search", async () => {
		let routerState = null;
		let searchArgs = null;
		let synthesisMessages = null;
		let controllerCtx = null;
		router.decide = function(state, criteria, callback) {
			routerState = state;
			callback(null, {
				kind: "tool",
				tool: "websearch",
				needsSynthesis: true,
				reason: "confident",
				usesPrior: false,
			});
		};
		resolver.resolve = function(prompt, recent, callback) {
			expect(prompt).toBe("Do the Pelicans have a game today?");
			callback(null, {
				needed: true,
				prompt: prompt,
				queryBase: "New Orleans Pelicans game",
				queries: [
					"New Orleans Pelicans game start time November 29 2026",
					"New Orleans Pelicans game start time November 30 2026",
				],
				context: "User: What time is that in Taipei?\nAssistant: It's 3:24 AM on Monday, November 30.",
				window: {
					label: "Monday, November 30, 2026",
					start: Date.parse("2026-11-29T16:00:00Z"),
					end: Date.parse("2026-11-30T16:00:00Z"),
					utcDates: ["2026-11-29", "2026-11-30"],
				},
				reference: "New Orleans Pelicans",
				topic: "game",
				place: "",
				targetKind: "time",
			});
		};
		extract.run = vi.fn();
		tools.execute = function(name, args, ctx, callback) {
			searchArgs = args;
			callback({
				ok: true,
				data: { results: [{ title: "Schedule", description: "Pelicans game" }] },
				text: "Schedule",
			});
		};
		controller.decide = function(ctx, tool, result, callback) {
			controllerCtx = ctx;
			callback(null, {
				sufficient: true,
				answerSource: 1,
				answerSources: [{ index: 1, probability: 0.9 }],
				next: "answer",
				probabilities: {},
				confidence: 0.8,
			});
		};
		controller.extractFacts = function(payload, question, callback) {
			callback(null, { time: "6:00 PM", zone: "ET", date: "2026-11-29" });
		};
		cloudflare.chat = vi.fn(function(model, chatMessages, chatTools, chatOptions, callback) {
			synthesisMessages = chatMessages;
			callback(null, { text: "They play today at 7:00 AM." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "Do the Pelicans have a game today?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({ error: null, text: "It was Monday, November 30 at 7:00 AM." });
		expect(extract.run).not.toHaveBeenCalled();
		expect(searchArgs).toEqual({ query: "New Orleans Pelicans game start time November 29 2026" });
		expect(routerState).toContain("Do the Pelicans have a game today?");
		expect(routerState).toContain("Time window: Monday, November 30, 2026");
		expect(routerState).toContain("Resolved reference: New Orleans Pelicans");
		expect(routerState).toContain("Resolved topic: game");
		expect(controllerCtx.timeWindow.start).toBe(Date.parse("2026-11-29T16:00:00Z"));
		expect(cloudflare.chat).not.toHaveBeenCalled();
		expect(synthesisMessages).toBe(null);
	});

	it("answers a polar time question deterministically from the local fact", async () => {
		history.begin();
		history.append("user", "Do the Pelicans have a game today?");
		history.append("assistant", "No, the New Orleans Pelicans do not have a game scheduled for today.");
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "tool",
				tool: "websearch",
				needsSynthesis: true,
				reason: "confident",
				usesPrior: true,
			});
		};
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				prompt: prompt,
				queryBase: "New Orleans Pelicans start time",
				queries: ["New Orleans Pelicans start time November 29 2026"],
				context: "User: Do the Pelicans have a game today?\nAssistant: No, they do not.",
				window: {
					label: "Monday, November 30, 2026",
					start: Date.parse("2026-11-29T16:00:00Z"),
					end: Date.parse("2026-11-30T16:00:00Z"),
					utcDates: ["2026-11-29", "2026-11-30"],
				},
				reference: "New Orleans Pelicans",
				topic: "game",
				place: "",
				polar: true,
			});
		};
		extract.run = vi.fn();
		tools.execute = function(name, args, ctx, callback) {
			callback({
				ok: true,
				data: { results: [{ title: "Preview", description: "A game is listed." }] },
				text: "Preview",
			});
		};
		controller.decide = function(ctx, tool, result, callback) {
			callback(null, {
				sufficient: true,
				answerSource: 1,
				answerSources: [{ index: 1, probability: 0.9 }],
				next: "answer",
				probabilities: {},
				confidence: 0.9,
			});
		};
		controller.extractFacts = function(payload, question, callback) {
			callback(null, {
				answer: "Sunday, November 29, 2026",
				time: "6:00 PM ET",
				zone: "ET",
				date: "2026-11-29",
			});
		};
		cloudflare.chat = vi.fn();
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "Did the New Orleans Pelicans have a game today?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({
			error: null,
			text: "Yes, it happened on Monday, November 30 at 7:00 AM.",
		});
		expect(cloudflare.chat).not.toHaveBeenCalled();
	});

	it("answers a date-only polar question from the local-day window", async () => {
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "tool",
				tool: "websearch",
				needsSynthesis: true,
				reason: "confident",
				usesPrior: false,
			});
		};
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: false,
				prompt: prompt,
				queryBase: "New Orleans Saints",
				queries: ["New Orleans Saints November 29 2026"],
				context: "",
				window: {
					kind: "today",
					label: "Monday, November 30, 2026",
					start: Date.parse("2026-11-29T16:00:00Z"),
					end: Date.parse("2026-11-30T16:00:00Z"),
					utcDates: ["2026-11-29", "2026-11-30"],
				},
				reference: "New Orleans Saints",
				topic: "New Orleans Saints",
				place: "",
				targetKind: "news",
				polar: true,
			});
		};
		extract.run = vi.fn();
		tools.execute = function(name, args, ctx, callback) {
			callback({
				ok: true,
				data: { results: [{ title: "Game recap", description: "Bengals beat the Saints on Sunday." }] },
				text: "Game recap",
			});
		};
		controller.decide = function(ctx, tool, result, callback) {
			callback(null, {
				sufficient: false,
				answerSource: 1,
				answerSources: [{ index: 1, probability: 0.48 }],
				next: "answer",
				probabilities: {},
				confidence: 0.56,
			});
		};
		controller.extractFacts = function(payload, question, callback) {
			callback(null, {
				answer: "Cincinnati beat the New Orleans Saints 19-9 on Sunday",
				time: "",
				zone: "",
				date: "2026-11-29",
			});
		};
		cloudflare.chat = vi.fn();
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "Did the New Orleans Saints play today?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({ error: null, text: "Yes, it happened today." });
		expect(cloudflare.chat).not.toHaveBeenCalled();
	});

	it("says no when the only date is outside the local day", async () => {
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "tool",
				tool: "websearch",
				needsSynthesis: true,
				reason: "confident",
				usesPrior: false,
			});
		};
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: false,
				prompt: prompt,
				queryBase: "New Orleans Saints",
				queries: ["New Orleans Saints November 28 2026"],
				context: "",
				window: {
					kind: "today",
					label: "Monday, November 30, 2026",
					start: Date.parse("2026-11-29T16:00:00Z"),
					end: Date.parse("2026-11-30T16:00:00Z"),
					utcDates: ["2026-11-29", "2026-11-30"],
				},
				reference: "New Orleans Saints",
				topic: "New Orleans Saints",
				place: "",
				targetKind: "news",
				polar: true,
			});
		};
		extract.run = vi.fn();
		tools.execute = function(name, args, ctx, callback) {
			callback({
				ok: true,
				data: { results: [{ title: "Last week", description: "A game last week." }] },
				text: "Last week",
			});
		};
		controller.decide = function(ctx, tool, result, callback) {
			callback(null, {
				sufficient: false,
				answerSource: 1,
				answerSources: [{ index: 1, probability: 0.5 }],
				next: "answer",
				probabilities: {},
				confidence: 0.5,
			});
		};
		controller.extractFacts = function(payload, question, callback) {
			callback(null, {
				answer: "The Saints lost last week",
				time: "",
				zone: "",
				date: "2026-11-22",
			});
		};
		cloudflare.chat = vi.fn();
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "Did the New Orleans Saints play today?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({ error: null, text: "No, it was not today." });
	});

	it("does not answer a next question from a past event", async () => {
		history.begin();
		history.setEventFact({
			reference: "New Orleans Saints",
			title: "Bengals 19-9 Saints (Nov 29, 2026) Game Recap",
			description: "Cincinnati beat the New Orleans Saints 19-9 on Sunday.",
			date: "2026-11-29",
			results: [{ title: "Bengals 19-9 Saints", description: "Cincinnati beat the Saints." }],
		});
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: true,
				prompt: prompt,
				queryBase: "New Orleans Saints",
				queries: ["New Orleans Saints November 30 2026"],
				context: "User: Did the New Orleans Saints play today?",
				window: {
					kind: "next",
					label: "the next 30 days",
					start: Date.parse("2026-11-30T07:26:00Z"),
					end: Date.parse("2026-12-30T07:26:00Z"),
					utcDates: ["2026-11-30", "2026-12-30"],
					localDates: ["November 30 2026"],
				},
				reference: "New Orleans Saints",
				topic: "Saints",
				place: "",
				targetKind: "value",
				polar: false,
			});
		};
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "chat",
				reason: "low-confidence",
				needsSynthesis: false,
				usesPrior: false,
			});
		};
		controller.extractFacts = vi.fn();
		cloudflare.chat = vi.fn(function(model, messages, chatTools, chatOptions, callback) {
			callback(null, { text: "Looked it up." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "Who do they play next?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({ error: null, text: "Looked it up." });
		expect(controller.extractFacts).not.toHaveBeenCalled();
	});

	it("answers a next-time question deterministically from the local fact", async () => {
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "tool",
				tool: "websearch",
				needsSynthesis: true,
				reason: "confident",
				usesPrior: false,
			});
		};
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				prompt: prompt,
				queryBase: "New Orleans Pelicans game start time",
				queries: ["New Orleans Pelicans game start time November 30 2026"],
				context: "",
				window: {
					kind: "next",
					label: "the next 30 days",
					start: Date.parse("2026-11-30T06:23:00Z"),
					end: Date.parse("2026-12-30T06:23:00Z"),
					utcDates: ["2026-11-30", "2026-12-30"],
					localDates: ["November 30 2026", "December 1 2026"],
				},
				reference: "New Orleans Pelicans",
				topic: "game",
				place: "",
				targetKind: "time",
				polar: false,
			});
		};
		extract.run = vi.fn();
		tools.execute = function(name, args, ctx, callback) {
			callback({
				ok: true,
				data: { results: [{ title: "Kings game", description: "Tip-off is at 9 PM CST." }] },
				text: "Kings game",
			});
		};
		controller.decide = function(ctx, tool, result, callback) {
			callback(null, {
				sufficient: true,
				answerSource: 1,
				answerSources: [{ index: 1, probability: 0.9 }],
				next: "answer",
				probabilities: {},
				confidence: 0.9,
			});
		};
		controller.extractFacts = function(payload, question, callback) {
			callback(null, {
				answer: "9:00 PM CST",
				time: "9:00 PM CST",
				zone: "CST",
				date: "2026-11-30",
			});
		};
		cloudflare.chat = vi.fn();
		location.isReady = function() {
			return true;
		};
		// Keep the deterministic "next time" answer in the future so the tense
		// does not depend on the wall clock when this test runs.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-11-30T00:00:00Z"));

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "When is the next New Orleans Pelicans game?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({
			error: null,
			text: "It is Tuesday, December 1 at 11:00 AM.",
		});
		expect(cloudflare.chat).not.toHaveBeenCalled();
		const event = history.getEventFact();
		expect(event.reference).toBe("New Orleans Pelicans");
		expect(event.description).toContain("9 PM CST");
		expect(event.local).toContain("Tuesday, December 1 at 11:00 AM");
	});

	it("answers a follow-up from the remembered event without searching", async () => {
		history.begin();
		history.setEventFact({
			reference: "New Orleans Pelicans",
			topic: "game",
			title: "New Orleans Pelicans vs Sacramento Kings Nov 30, 2026 Game Details",
			description: "Pelicans · @Golden 1 Center · Kings · Date & Start Time: Monday, November 30, 2026 · 9:00 PM CST",
			local: "Tuesday, December 1 at 11:00 AM (+08:00)",
		});
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: true,
				prompt: prompt,
				queryBase: "New Orleans Pelicans opponent",
				queries: [],
				context: "User: When is the next New Orleans Pelicans game?\nAssistant: It is Tuesday, December 1 at 11:00 AM.",
				reference: "New Orleans Pelicans",
				topic: "game",
				attribute: "opponent",
				place: "",
				targetKind: "value",
				polar: false,
			});
		};
		router.decide = vi.fn();
		tools.execute = vi.fn();
		cloudflare.chat = vi.fn();
		controller.extractFacts = function(payload, question, callback) {
			expect(question.text).toBe("Who are they playing?");
			expect(question.context).toContain("New Orleans Pelicans");
			expect(payload.results[0].title).toContain("Sacramento Kings");
			callback(null, { answer: "Sacramento Kings", time: "", zone: "", date: "" });
		};
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "Who are they playing?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({ error: null, text: "Sacramento Kings" });
		expect(router.decide).not.toHaveBeenCalled();
		expect(tools.execute).not.toHaveBeenCalled();
		expect(cloudflare.chat).not.toHaveBeenCalled();
	});

	it("recalls the same event when the follow-up names the detail just answered", async () => {
		history.begin();
		history.setEventFact({
			reference: "New Orleans Pelicans",
			title: "New Orleans Pelicans vs Sacramento Kings Nov 30, 2026 Game Details",
			description: "Pelicans · @Golden 1 Center · Kings · 9:00 PM CST",
			results: [
				{ title: "New Orleans Pelicans vs Sacramento Kings Nov 30, 2026", description: "Golden 1 Center" },
			],
		});
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: true,
				prompt: prompt,
				queryBase: "Sacramento Kings game",
				queries: [],
				context: "User: Who are they playing?\nAssistant: Sacramento Kings",
				reference: "Sacramento Kings",
				topic: "Sacramento Kings",
				place: "",
				targetKind: "value",
				polar: false,
			});
		};
		router.decide = vi.fn();
		tools.execute = vi.fn();
		cloudflare.chat = vi.fn();
		controller.extractFacts = function(payload, question, callback) {
			callback(null, { answer: "Golden 1 Center", time: "", zone: "", date: "" });
		};
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "Where are they playing?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({ error: null, text: "Golden 1 Center" });
		expect(tools.execute).not.toHaveBeenCalled();
		expect(cloudflare.chat).not.toHaveBeenCalled();
	});

	it("reports a rate limit instead of showing the raw snippet", async () => {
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
			callback(null, { args: { query: "capital of Australia" }, issues: [] });
		};
		tools.execute = function(name, args, ctx, callback) {
			callback({
				ok: true,
				data: { results: [{ title: "Canberra", description: "Canberra is the capital." }] },
				text: "Canberra",
			});
		};
		controller.decide = function(ctx, tool, result, callback) {
			callback(null, {
				sufficient: true,
				answerSource: 1,
				answerSources: [{ index: 1, probability: 0.9 }],
				next: "answer",
				probabilities: {},
				confidence: 0.9,
			});
		};
		controller.extractFacts = function(payload, question, callback) {
			callback(null, { answer: "Canberra", time: "", zone: "", date: "" });
		};
		cloudflare.chat = vi.fn(function(model, messages, chatTools, chatOptions, callback) {
			callback({ code: "cloudflare", status: 429, message: "rate limited" });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "What is the capital of Australia?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result.text).toContain("rate limiting");
		expect(result.text).not.toContain("Canberra");
	});

	it("runs the next date query before extracting from a rejected result", async () => {
		let decideCalls = 0;
		let extractCalls = 0;
		const queries = [];
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: false,
				prompt: prompt,
				queryBase: "New Orleans Saints",
				queries: ["New Orleans Saints November 30 2026", "New Orleans Saints December 1 2026"],
				context: "",
				reference: "New Orleans Saints",
				topic: "New Orleans Saints",
				place: "",
				targetKind: "time",
				polar: false,
			});
		};
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "tool",
				tool: "websearch",
				needsSynthesis: true,
				reason: "confident",
				usesPrior: false,
			});
		};
		extract.run = vi.fn();
		tools.execute = function(name, args, ctx, callback) {
			queries.push(args.query);
			callback({
				ok: true,
				data: { results: [{ title: "Schedule", description: "Generic schedule page." }] },
				text: "Schedule",
			});
		};
		controller.decide = function(ctx, tool, result, callback) {
			decideCalls++;
			if (decideCalls === 1) {
				callback(null, {
					sufficient: false,
					answerSource: null,
					answerSources: [{ index: 1, probability: 0.12 }],
					next: "search_again",
					probabilities: {},
					confidence: 0.65,
				});
				return;
			}
			callback(null, {
				sufficient: true,
				answerSource: 1,
				answerSources: [{ index: 1, probability: 0.9 }],
				next: "answer",
				probabilities: {},
				confidence: 0.9,
			});
		};
		controller.extractFacts = function(payload, question, callback) {
			extractCalls++;
			callback(null, { answer: "Kansas City Chiefs", time: "", zone: "", date: "" });
		};
		cloudflare.chat = vi.fn(function(model, messages, chatTools, chatOptions, callback) {
			callback(null, { text: "They play the Kansas City Chiefs." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "Who and when are the New Orleans Saints playing next?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(queries).toEqual([
			"New Orleans Saints November 30 2026",
			"New Orleans Saints December 1 2026",
		]);
		expect(extractCalls).toBe(1);
		expect(result.text).toBe("They play the Kansas City Chiefs.");
	});

	it("stops a chat loop that repeats the same tool call", async () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, { needed: false });
		};
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "chat",
				reason: "low-confidence",
				needsSynthesis: false,
			});
		};
		tools.execute = vi.fn(function(name, args, ctx, callback) {
			callback({
				ok: true,
				data: { results: [{ title: "CES", description: "CES 2027 is in January." }] },
				text: "CES",
			});
		});
		cloudflare.chat = vi.fn(function(model, messages, chatTools, chatOptions, callback) {
			if (!chatTools.length) {
				callback(null, { text: "CES 2027 starts January 6." });
				return;
			}
			callback(null, {
				text: "",
				toolCalls: [{ name: "websearch", arguments: { query: "next CES date" } }],
			});
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "When is the next CES?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result.text).toBe("CES 2027 starts January 6.");
		expect(tools.execute).toHaveBeenCalledTimes(1);
	});

	it("falls back to websearch when the schedule page cannot be read", async () => {
		const executed = [];
		localStorage.setItem("clay-settings", JSON.stringify({
			CF_ACCOUNT_ID: "account",
			CF_API_TOKEN: "token",
			BRAVE_API_KEY: "key",
		}));
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, { needed: false });
		};
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "tool",
				tool: "events",
				needsSynthesis: true,
				reason: "confident",
				usesPrior: false,
			});
		};
		extract.run = function(tool, state, callback) {
			callback(null, {
				args: {
					subject: "New Orleans Saints",
					query: "New Orleans Saints next game",
				},
				issues: [],
			});
		};
		tools.execute = function(name, args, ctx, callback) {
			executed.push(name);
			if (name === "events") {
				callback({ ok: false, error: "I could not read a schedule page." });
				return;
			}
			callback({
				ok: true,
				data: {
					results: [{
						title: "New Orleans Saints schedule",
						description: "Next game is December 6.",
					}],
				},
				text: "New Orleans Saints schedule",
			});
		};
		controller.decide = function(ctx, tool, result, callback) {
			callback(null, {
				sufficient: true,
				answerSource: 1,
				answerSources: [{ index: 1, probability: 0.9 }],
				next: "answer",
				probabilities: {},
				confidence: 0.9,
			});
		};
		controller.extractFacts = function(payload, question, callback) {
			callback(null, { answer: "Green Bay Packers", time: "", zone: "", date: "" });
		};
		cloudflare.chat = vi.fn(function(model, messages, chatTools, chatOptions, callback) {
			callback(null, { text: "They play the Green Bay Packers." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "Who do they play next?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result.text).toBe("They play the Green Bay Packers.");
		expect(executed).toEqual(["events", "websearch"]);
	});

	it("reports when the daily allowance resets, not just 'wait a minute'", async () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback({
				code: "cloudflare-quota",
				status: 429,
				resetAt: Date.now() + 3 * 60 * 60 * 1000,
				message: "The free Workers AI allowance is used up until 00:00 UTC.",
			});
		};
		router.decide = vi.fn();
		cloudflare.chat = vi.fn();
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "When is the next New Orleans Pelicans game?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result.text).toContain("allowance");
		expect(result.text).toContain("resets at");
		expect(result.text).toContain("3h");
		expect(router.decide).not.toHaveBeenCalled();
	});

	it("stops when the resolver is rate limited", async () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback({ code: "cloudflare", status: 429, message: "rate limited" });
		};
		router.decide = vi.fn();
		cloudflare.chat = vi.fn();
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "When is the next New Orleans Pelicans game?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result.text).toContain("rate limiting");
		expect(router.decide).not.toHaveBeenCalled();
		expect(cloudflare.chat).not.toHaveBeenCalled();
	});

	it("falls back to chat when the controller chooses no answer source", async () => {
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
			callback(null, { args: { query: "pelicans game today" }, issues: [] });
		};
		tools.execute = vi.fn(function(name, args, ctx, callback) {
			callback({
				ok: true,
				data: { results: [{ title: "Schedule", description: "Generic schedule page." }] },
				text: "Schedule",
			});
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
		cloudflare.chat = vi.fn(function(model, messages, chatTools, chatOptions, callback) {
			callback(null, { text: "I couldn't find that game." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "Do the Pelicans have a game today?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({ error: null, text: "I couldn't find that game." });
		expect(controller.extractFacts).not.toHaveBeenCalled();
		expect(tools.execute).toHaveBeenCalledTimes(1);
	});

	it("stops on a controller rate limit instead of searching again", async () => {
		let searches = 0;
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: false,
				prompt: prompt,
				queryBase: "New Orleans Pelicans start time",
				queries: ["first query", "second query"],
				context: "",
				reference: "New Orleans Pelicans",
				topic: "game",
				place: "",
				targetKind: "time",
				polar: false,
			});
		};
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "tool",
				tool: "websearch",
				needsSynthesis: true,
				reason: "confident",
				usesPrior: false,
			});
		};
		extract.run = vi.fn();
		tools.execute = function(name, args, ctx, callback) {
			searches++;
			callback({
				ok: true,
				data: { results: [{ title: "Game", description: "Tip-off is at 9 PM CST." }] },
				text: "Game",
			});
		};
		controller.decide = function(ctx, tool, result, callback) {
			callback(null, {
				failed: true,
				error: { code: "cloudflare", status: 429, message: "rate limited" },
				sufficient: false,
				answerSource: null,
				answerSources: [],
				next: "answer",
				probabilities: {},
				confidence: 0,
			});
		};
		cloudflare.chat = vi.fn();
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "When is the next New Orleans Pelicans game?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result.text).toContain("rate limiting");
		expect(searches).toBe(1);
		expect(cloudflare.chat).not.toHaveBeenCalled();
	});
});
