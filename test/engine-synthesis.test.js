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
	controllerExtract: controller.extractTime,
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
	controller.extractTime = originals.controllerExtract;
	resolver.resolve = originals.resolverResolve;
	vi.restoreAllMocks();
});

describe("synthesis", () => {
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

	it("runs the convert_time tool before answering", async () => {
		let calls = 0;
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
				data: { results: [{ title: "Test", description: "Kickoff is at 1 p.m. ET." }] },
				text: "Test. Kickoff is at 1 p.m. ET.",
			});
		};
		cloudflare.clef = vi.fn(function(state, questions, callback) {
			callback(null, {
				answers: {
					sufficient: { noul: 0.1 },
					next: { choice: "convert_time", probabilities: { convert_time: 0.9 } },
				},
			});
		});
		cloudflare.chat = vi.fn(function(model, chatMessages, chatTools, chatOptions, callback) {
			calls++;
			if (calls === 1) {
				expect(chatTools[0].function.name).toBe("convert_time");
				expect(chatOptions.toolChoice).toBe("required");
				callback(null, {
					text: "",
					toolCalls: [{
						name: "convert_time",
						arguments: {
							time: "1:00 PM",
							from: "ET",
							to: "+08:00",
							date: "2026-11-29",
						},
					}],
				});
				return;
			}
			expect(chatOptions.toolChoice).toBe("auto");
			expect(chatMessages.some(message => message.role === "tool")).toBe(true);
			expect(chatMessages[chatMessages.length - 1].content)
				.toContain("Monday, November 30 at 2:00 AM");
			callback(null, { text: "The game starts at 2:00 AM Monday your time." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "what time is the game?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({ error: null, text: "The game starts at 2:00 AM Monday your time." });
		expect(calls).toBe(2);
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
		expect(result.text).not.toContain("8:00 PM");
		expect(calls).toBe(1);
	});

	it("converts the snippet Clef points at before synthesis", async () => {
		let synthesisMessages = null;
		let decideCalls = 0;
		let extractCalls = 0;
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
				timeSource: 2,
				forceConvert: true,
				next: "answer",
				probabilities: {},
				confidence: 0.5,
			});
		};
		controller.extractTime = function(payload, callback) {
			extractCalls++;
			callback(null, { time: "3:00pm", zone: "Pacific" });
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

		expect(result).toEqual({ error: null, text: "Yes, they play today at 7:00 AM." });
		const question = synthesisMessages[synthesisMessages.length - 1].content;
		expect(question).toContain("Event start time");
		expect(question).toContain("7:00 AM");
		expect(question).toContain("Source time: 3:00pm Pacific");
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
				prompt: "Do the Pelicans have a game during the user's local day of Monday, November 30, 2026?",
				query: "New Orleans Pelicans game November 29 30 2026 start time",
				context: "User: What time is that in Taipei?\nAssistant: It's 3:24 AM on Monday, November 30.",
				window: {
					label: "Monday, November 30, 2026",
					start: Date.parse("2026-11-29T16:00:00Z"),
					end: Date.parse("2026-11-30T16:00:00Z"),
					utcDates: ["2026-11-29", "2026-11-30"],
				},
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
				timeSource: null,
				forceConvert: false,
				next: "answer",
				probabilities: {},
				confidence: 0.8,
			});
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

		expect(result).toEqual({ error: null, text: "They play today at 7:00 AM." });
		expect(extract.run).not.toHaveBeenCalled();
		expect(searchArgs).toEqual({ query: "New Orleans Pelicans game November 29 30 2026 start time" });
		expect(routerState).toContain("Do the Pelicans have a game during the user's local day");
		expect(routerState).toContain("Time window: Monday, November 30, 2026");
		expect(routerState).toContain("What time is that in Taipei?");
		expect(controllerCtx.timeWindow.start).toBe(Date.parse("2026-11-29T16:00:00Z"));
		expect(synthesisMessages[0].content).toContain("Relevant previous conversation:");
		expect(synthesisMessages[synthesisMessages.length - 1].content)
			.toContain("during the user's local day");
	});
});
