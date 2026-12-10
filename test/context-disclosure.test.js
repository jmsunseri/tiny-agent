import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const engine = require("../src/pkjs/agent/engine.js");
const history = require("../src/pkjs/agent/history.js");
const router = require("../src/pkjs/agent/router.js");
const extract = require("../src/pkjs/agent/extract.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");
const tools = require("../src/pkjs/agent/tools/index.js");
const controller = require("../src/pkjs/agent/controller.js");
const resolver = require("../src/pkjs/agent/resolver.js");
const location = require("../src/pkjs/location.js");

const SENTINEL = "TINY-CTX-SENTINEL";

const originals = {
	decide: router.decide,
	extract: extract.run,
	chat: cloudflare.chat,
	clef: cloudflare.clef,
	clairic: cloudflare.clairic,
	execute: tools.execute,
	isReady: location.isReady,
	resolve: resolver.resolve,
};

function seedHistory() {
	history.clear();
	history.append("user", "What is the capital of Australia?");
	history.append("assistant", "Canberra. " + SENTINEL + ".");
}

function credentials() {
	localStorage.setItem("clay-settings", JSON.stringify({
		CF_ACCOUNT_ID: "account",
		CF_API_TOKEN: "token",
	}));
}

function runTurn(prompt, threadId) {
	return new Promise(resolve => engine.runTurn({
		prompt,
		threadId,
		done: (error, text) => resolve({ error, text }),
	}));
}

beforeEach(() => {
	localStorage.clear();
	credentials();
	history.clear();
	location.isReady = function() {
		return true;
	};
});

afterEach(() => {
	router.decide = originals.decide;
	extract.run = originals.extract;
	cloudflare.chat = originals.chat;
	cloudflare.clef = originals.clef;
	cloudflare.clairic = originals.clairic;
	tools.execute = originals.execute;
	location.isReady = originals.isReady;
	resolver.resolve = originals.resolve;
});

describe("context disclosure", () => {
	it("keeps unrelated history out of the router and extractor when resolution needs no context", async () => {
		seedHistory();
		const routerStates = [];
		const extractStates = [];
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: false,
				prompt: prompt,
				context: "",
				window: null,
				queries: [],
				reference: "",
				topic: "",
				place: "",
				targetKind: "other",
				polar: false,
			});
		};
		router.decide = function(state, criteria, callback) {
			routerStates.push(state);
			callback(null, {
				kind: "tool",
				tool: "set_timer",
				needsSynthesis: false,
				usesPrior: false,
				reason: "confident",
			});
		};
		extract.run = function(tool, state, callback) {
			extractStates.push(state);
			callback(null, { args: { duration_seconds: 600 }, issues: [] });
		};
		tools.execute = function(name, args, ctx, callback) {
			callback({ ok: true, text: "Timer set.", data: {} });
		};

		const result = await runTurn("Set a timer for ten minutes.");

		expect(result.error).toBe(null);
		expect(routerStates).toHaveLength(1);
		expect(extractStates).toHaveLength(1);
		expect(routerStates[0]).not.toContain(SENTINEL);
		expect(extractStates[0]).not.toContain(SENTINEL);
	});

	it("keeps earlier turns out of the extractor for a clean request", async () => {
		seedHistory();
		const extractStates = [];
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: false,
				needsContext: false,
				decision: {
					kind: "tool",
					tool: "set_timer",
					needsSynthesis: false,
					usesPrior: false,
					reason: "confident",
				},
			});
		};
		extract.run = function(tool, state, callback) {
			extractStates.push(state);
			callback(null, { args: { duration_seconds: 600 }, issues: [] });
		};
		tools.execute = function(name, args, ctx, callback) {
			callback({ ok: true, text: "Timer set.", data: {} });
		};

		const result = await runTurn("Set a timer for ten minutes.");

		expect(result.error).toBe(null);
		expect(extractStates).toHaveLength(1);
		expect(extractStates[0]).not.toContain(SENTINEL);
	});

	it("does not carry the old thread into a new thread", async () => {
		seedHistory();
		const newThread = history.newThreadId();
		const extractStates = [];
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: false,
				needsContext: false,
				decision: {
					kind: "tool",
					tool: "set_timer",
					needsSynthesis: false,
					usesPrior: false,
					reason: "confident",
				},
			});
		};
		extract.run = function(tool, state, callback) {
			extractStates.push(state);
			callback(null, { args: { duration_seconds: 600 }, issues: [] });
		};
		tools.execute = function(name, args, ctx, callback) {
			callback({ ok: true, text: "Timer set.", data: {} });
		};

		const result = await runTurn("Set a timer for ten minutes.", newThread);

		expect(result.error).toBe(null);
		expect(extractStates).toHaveLength(1);
		expect(extractStates[0]).not.toContain(SENTINEL);
	});

	it("keeps the selected exchange for a referential follow-up", async () => {
		history.append("user", "When do the Pelicans play?");
		history.append("assistant", "They play Monday at 7:00 PM.");
		const selected = "User: When do the Pelicans play?\nAssistant: They play Monday at 7:00 PM. " + SENTINEL;
		const routerStates = [];
		const extractStates = [];
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: true,
				prompt: prompt,
				context: selected,
				window: null,
				queries: [],
				reference: "Pelicans",
				topic: "game",
				place: "",
				targetKind: "time",
				polar: false,
			});
		};
		router.decide = function(state, criteria, callback) {
			routerStates.push(state);
			callback(null, {
				kind: "tool",
				tool: "set_timer",
				needsSynthesis: false,
				usesPrior: true,
				reason: "confident",
			});
		};
		extract.run = function(tool, state, callback) {
			extractStates.push(state);
			callback(null, { args: { duration_seconds: 600 }, issues: [] });
		};
		tools.execute = function(name, args, ctx, callback) {
			callback({ ok: true, text: "Timer set.", data: {} });
		};

		const result = await runTurn("What time is that in Taipei?");

		expect(result.error).toBe(null);
		expect(routerStates[0].split(SENTINEL)).toHaveLength(2);
		expect(extractStates[0].split(SENTINEL)).toHaveLength(2);
	});

	it("keeps unrelated history out of the resolver facts when no context is needed", async () => {
		seedHistory();
		let clairicState = null;
		cloudflare.clef = function(state, questions, callback) {
			callback(null, {
				answers: {
					tool: {
						choice: "websearch",
						probabilities: { websearch: 0.9, chat: 0.05 },
						confidence: 0.9,
					},
					needs_synthesis: { noul: 0.1 },
					uses_prior: { noul: 0.1 },
					needs_resolution: { noul: 0.9 },
					needs_context: { noul: 0.1 },
					target: { choice: "value" },
					polar: { noul: 0.1 },
				},
			});
		};
		cloudflare.clairic = function(state, fields, referenceDate, callback) {
			clairicState = state;
			callback(null, { answers: {} });
		};

		const result = await new Promise(resolve => resolver.preflight(
			"What is the USD to TWD exchange rate today?",
			history.recentMessages(8),
			(error, value) => resolve({ error, value })
		));

		expect(result.error).toBe(null);
		expect(result.value.needed).toBe(true);
		expect(clairicState).not.toContain(SENTINEL);
	});

	it("does not repeat the selected context in the chat messages", async () => {
		history.append("user", "When do the Pelicans play?");
		history.append("assistant", "They play Monday at 7:00 PM. " + SENTINEL);
		const selected = "User: When do the Pelicans play?\nAssistant: They play Monday at 7:00 PM. " + SENTINEL;
		let messages = null;
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: true,
				prompt: prompt,
				context: selected,
				window: null,
				queries: [],
				reference: "Pelicans",
				topic: "game",
				place: "",
				targetKind: "time",
				polar: false,
			});
		};
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "chat",
				tool: "chat",
				needsSynthesis: false,
				usesPrior: true,
				reason: "model-choice",
			});
		};
		cloudflare.chat = function(model, chatMessages, schemas, options, callback) {
			messages = chatMessages;
			callback(null, { text: "ok", toolCalls: [] });
		};

		const result = await runTurn("What time is that in Taipei?");

		expect(result.error).toBe(null);
		expect(JSON.stringify(messages).split(SENTINEL)).toHaveLength(2);
	});

	it("omits prior turns from chat when the router says this is not a follow-up", async () => {
		history.append("user", "What is the capital of Australia?");
		history.append("assistant", "Canberra. " + SENTINEL + ".");
		let messages = null;
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: false,
				needsContext: false,
				decision: {
					kind: "chat",
					tool: "chat",
					needsSynthesis: false,
					usesPrior: false,
					reason: "model-choice",
				},
			});
		};
		cloudflare.chat = function(model, chatMessages, schemas, options, callback) {
			messages = chatMessages;
			callback(null, { text: "ok", toolCalls: [] });
		};

		const result = await runTurn("Who is the CEO of Cloudflare?");

		expect(result.error).toBe(null);
		expect(JSON.stringify(messages)).not.toContain(SENTINEL);
	});

	it("reuses the preflight decision on a resolved turn instead of routing again", async () => {
		let routerCalls = 0;
		let executed = null;
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: false,
				prompt: prompt,
				context: "",
				window: null,
				queries: [],
				reference: "",
				topic: "",
				place: "",
				targetKind: "other",
				polar: false,
				decision: {
					kind: "tool",
					tool: "set_timer",
					needsSynthesis: false,
					usesPrior: false,
					reason: "confident",
				},
			});
		};
		router.decide = function(state, criteria, callback) {
			routerCalls++;
			callback(null, {
				kind: "tool",
				tool: "get_timers",
				needsSynthesis: false,
				usesPrior: false,
				reason: "confident",
			});
		};
		extract.run = function(tool, state, callback) {
			callback(null, { args: { duration_seconds: 600 }, issues: [] });
		};
		tools.execute = function(name, args, ctx, callback) {
			executed = name;
			callback({ ok: true, text: "Timer set.", data: {} });
		};

		const result = await runTurn("Set a timer for ten minutes.");

		expect(result.error).toBe(null);
		expect(routerCalls).toBe(0);
		expect(executed).toBe("set_timer");
	});

	it("routes again when the preflight verdict was low-confidence chat", async () => {
		let routerCalls = 0;
		let executed = null;
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: true,
				prompt: prompt,
				context: "User: Set a timer.\nAssistant: Okay.",
				window: null,
				queries: [],
				reference: "",
				topic: "",
				place: "",
				targetKind: "other",
				polar: false,
				decision: {
					kind: "chat",
					tool: "set_timer",
					needsSynthesis: false,
					usesPrior: true,
					reason: "low-confidence",
				},
			});
		};
		router.decide = function(state, criteria, callback) {
			routerCalls++;
			callback(null, {
				kind: "tool",
				tool: "get_timers",
				needsSynthesis: false,
				usesPrior: true,
				reason: "confident",
			});
		};
		tools.execute = function(name, args, ctx, callback) {
			executed = name;
			callback({ ok: true, text: "No timers.", data: { timers: [] } });
		};

		const result = await runTurn("How long is left on it?");

		expect(result.error).toBe(null);
		expect(routerCalls).toBe(1);
		expect(executed).toBe("get_timers");
	});

	it("routes again when the facts need context the decision said was unused", async () => {
		let routerCalls = 0;
		let executed = null;
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				needsContext: true,
				prompt: prompt,
				context: "User: Set a timer.\nAssistant: Okay.",
				window: null,
				queries: [],
				reference: "",
				topic: "",
				place: "",
				targetKind: "other",
				polar: false,
				decision: {
					kind: "tool",
					tool: "set_timer",
					needsSynthesis: false,
					usesPrior: false,
					reason: "confident",
				},
			});
		};
		router.decide = function(state, criteria, callback) {
			routerCalls++;
			callback(null, {
				kind: "tool",
				tool: "get_timers",
				needsSynthesis: false,
				usesPrior: true,
				reason: "confident",
			});
		};
		tools.execute = function(name, args, ctx, callback) {
			executed = name;
			callback({ ok: true, text: "No timers.", data: { timers: [] } });
		};

		const result = await runTurn("How long is left on it?");

		expect(result.error).toBe(null);
		expect(routerCalls).toBe(1);
		expect(executed).toBe("get_timers");
	});
});

describe("history budget", () => {
	it("caps the resolver transcript while keeping the newest turns", () => {
		history.clear();
		for (let i = 0; i < 8; i++) {
			history.append("user", "u" + i + " " + "x".repeat(480));
			history.append("assistant", "a" + i + " " + "y".repeat(480));
		}
		const recent = history.recentMessages(8, 3000);
		const total = recent.reduce((sum, message) => sum + message.content.length, 0);
		expect(total).toBeLessThanOrEqual(3000);
		expect(recent[recent.length - 1].content).toContain("a7");
	});

	it("keeps an oversized newest exchange whole", () => {
		history.clear();
		history.append("user", "u".repeat(5000));
		history.append("assistant", "a".repeat(5000));
		const recent = history.recentMessages(4, 3000);
		expect(recent).toHaveLength(2);
		expect(recent[0].content).toHaveLength(5000);
		expect(recent[1].content).toHaveLength(5000);
	});

	it("still exposes recent history to the preflight", () => {
		history.clear();
		history.append("user", "old");
		history.append("assistant", SENTINEL);
		const recent = history.recentMessages(8, 3000);
		expect(JSON.stringify(recent)).toContain(SENTINEL);
	});
});

describe("controller payload", () => {
	it("lists each result once and stays under the payload budget", () => {
		const results = [];
		for (let i = 1; i <= 10; i++) {
			const token = "T" + String(i).padStart(2, "0");
			results.push({
				title: "Result " + i,
				description: token + " " + "z".repeat(600),
			});
		}
		const payload = { results };
		const state = controller.stateFor(
			{ prompt: "Do they play today?" },
			{ name: "websearch" },
			payload
		);
		const questions = controller.buildQuestions(payload);
		const combined = state + JSON.stringify(questions);

		for (let i = 1; i <= 10; i++) {
			const token = "T" + String(i).padStart(2, "0");
			expect(combined.split(token).length - 1).toBe(1);
		}
		expect(combined.length).toBeLessThanOrEqual(3000);
	});
});
