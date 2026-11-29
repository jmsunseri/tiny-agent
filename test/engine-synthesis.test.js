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
const timeConvert = require("../src/pkjs/agent/time-convert.js");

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

describe("synthesis effort", () => {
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
		expect(options).toMatchObject({ effort: "low", toolChoice: "auto" });
		expect(messages[0].content).toContain("User timezone offset");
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
		vi.spyOn(timeConvert, "extractAll").mockReturnValue([]);

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "what time is the game?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({ error: null, text: "The game starts at 2:00 AM Monday your time." });
		expect(calls).toBe(2);
	});

	it("precomputes the conversion for ordinary snippets", async () => {
		let messages = null;
		let options = null;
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
					query: "Pelicans game November 30 2026",
					results: [{
						title: "Pelicans at Kings",
						description: "Mon. Nov 30, 9:00 PM CST at Golden 1 Center.",
					}],
				},
				text: "Pelicans at Kings. Mon. Nov 30, 9:00 PM CST.",
			});
		};
		cloudflare.chat = vi.fn(function(model, chatMessages, chatTools, chatOptions, callback) {
			messages = chatMessages;
			options = chatOptions;
			callback(null, { text: "No, they play tomorrow at 11:00 AM your time." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "Are the Pelicans playing today?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({ error: null, text: "No, they play tomorrow at 11:00 AM your time." });
		expect(options.toolChoice).toBe("auto");
		expect(messages[messages.length - 1].content).toContain("Time conversions:");
		expect(messages[messages.length - 1].content).toContain("- 9:00 PM CST on 2026-11-30 is");
		expect(messages[messages.length - 1].content).toContain("tomorrow");
	});

	it("focuses the evidence on the event that is actually today", async () => {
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
			callback(null, { args: { query: "Test query" }, issues: [] });
		};
		tools.execute = function(name, args, ctx, callback) {
			callback({
				ok: true,
				data: {
					query: "Pelicans game November 30 2026",
					results: [
						{
							title: "Pelicans Home",
							description: "Nov 29, 5:00 PM CSTAway · Pelicans Trail Blazers. Mon. Nov 30, 9:00 PM CSTAway · Pelicans Kings.",
						},
						{
							title: "Pelicans at Kings",
							description: "Mon. Nov 30, 9:00 PM CST at Golden 1 Center.",
						},
						{
							title: "Schedule",
							description: "Check the New Orleans Pelicans schedule for game times and opponents.",
						},
					],
				},
				text: "Pelicans Home.",
			});
		};
		cloudflare.chat = vi.fn(function(model, chatMessages, chatTools, chatOptions, callback) {
			messages = chatMessages;
			callback(null, { text: "Yes, they play the Trail Blazers today at 7:00 AM your time." });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "Are the Pelicans playing today?",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({ error: null, text: "Yes, they play the Trail Blazers today at 7:00 AM your time." });
		const user = messages[messages.length - 1].content;
		expect(user).toContain("TODAY: 5:00 PM CST on 2026-11-29");
		expect(user).toContain("Trail Blazers");
		expect(user).not.toContain("9:00 PM CST");
	});
});
