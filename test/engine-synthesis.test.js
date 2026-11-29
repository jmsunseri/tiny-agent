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

const originals = {
	decide: router.decide,
	extract: extract.run,
	chat: cloudflare.chat,
	isReady: location.isReady,
	execute: tools.execute,
};

beforeEach(() => {
	localStorage.clear();
	localStorage.setItem("clay-settings", JSON.stringify({
		CF_ACCOUNT_ID: "account",
		CF_API_TOKEN: "token",
	}));
	history.clear();
});

afterEach(() => {
	router.decide = originals.decide;
	extract.run = originals.extract;
	cloudflare.chat = originals.chat;
	location.isReady = originals.isReady;
	tools.execute = originals.execute;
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
			expect(chatMessages.some(message => message.role === "tool")).toBe(true);
			callback(null, { text: "That is 7:00 AM in Taipei." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "What time is that in Taipei?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({ error: null, text: "That is 7:00 AM in Taipei." });
		expect(tools.execute).not.toHaveBeenCalled();
		expect(calls).toBe(2);
	});
});
