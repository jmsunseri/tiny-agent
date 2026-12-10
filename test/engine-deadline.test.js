import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const engine = require("../src/pkjs/agent/engine.js");
const resolver = require("../src/pkjs/agent/resolver.js");
const router = require("../src/pkjs/agent/router.js");
const extract = require("../src/pkjs/agent/extract.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");
const location = require("../src/pkjs/location.js");
const tools = require("../src/pkjs/agent/tools/index.js");

const originals = {
	resolve: resolver.resolve,
	decide: router.decide,
	extract: extract.run,
	chat: cloudflare.chat,
	isReady: location.isReady,
	execute: tools.execute,
};

const TIMEOUT = {
	code: cloudflare.DEADLINE_CODE,
	message: cloudflare.DEADLINE_MESSAGE,
};

let chatCalls;

function turn(prompt) {
	return new Promise(resolve => {
		engine.runTurn({
			prompt,
			done: (error, text) => resolve({ error, text }),
		});
	});
}

beforeEach(() => {
	localStorage.clear();
	localStorage.setItem("clay-settings", JSON.stringify({
		CF_ACCOUNT_ID: "account",
		CF_API_TOKEN: "token",
	}));
	location.isReady = function() {
		return true;
	};
	chatCalls = 0;
	cloudflare.chat = vi.fn(function(model, messages, tools, options, callback) {
		chatCalls++;
		callback(null, { text: "a chat answer" });
	});
});

afterEach(() => {
	resolver.resolve = originals.resolve;
	router.decide = originals.decide;
	extract.run = originals.extract;
	cloudflare.chat = originals.chat;
	location.isReady = originals.isReady;
	tools.execute = originals.execute;
	vi.restoreAllMocks();
});

describe("agent deadline", () => {
	it("ends the turn when the preflight Clef call times out", async () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(TIMEOUT);
		};

		const result = await turn("set a timer for 10 minutes");

		expect(result.error).toBe(null);
		expect(result.text).toBe("That took too long. Try again.");
		expect(chatCalls).toBe(0);
	});

	it("ends the turn when the router Clef call times out", async () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, { needed: true, prompt: "set a timer for 10 minutes" });
		};
		router.decide = function(state, criteria, callback) {
			callback(TIMEOUT);
		};

		const result = await turn("set a timer for 10 minutes");

		expect(result.text).toBe("That took too long. Try again.");
		expect(chatCalls).toBe(0);
	});

	it("ends the turn when Clairic times out on a tool's arguments", async () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: false,
				decision: {
					kind: "tool",
					tool: "set_timer",
					needsSynthesis: false,
					reason: "confident",
				},
			});
		};
		extract.run = function(tool, state, callback) {
			callback(TIMEOUT);
		};

		// Clock form: a spoken duration never reaches extraction.
		const result = await turn("set a timer until 8 am");

		expect(result.text).toBe("That took too long. Try again.");
		expect(chatCalls).toBe(0);
	});

	it("answers with the timeout message when the chat model misses its budget", async () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: false,
				decision: { kind: "chat", reason: "model-choice" },
			});
		};
		cloudflare.chat = vi.fn(function(model, messages, schemas, options, callback) {
			chatCalls++;
			callback(TIMEOUT);
		});

		const result = await turn("what happened to the company?");

		expect(result.text).toBe("That took too long. Try again.");
	});

	it("answers with the timeout message when synthesis misses its budget", async () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: false,
				decision: {
					kind: "tool",
					tool: "get_timers",
					needsSynthesis: true,
					reason: "confident",
				},
			});
		};
		extract.run = function(tool, state, callback) {
			callback(null, { args: {}, issues: [] });
		};
		tools.execute = function(name, args, ctx, callback) {
			callback({ ok: true, text: "Timer: 5m 0s left.", data: { timers: [] } });
		};
		cloudflare.chat = vi.fn(function(model, messages, schemas, options, callback) {
			chatCalls++;
			callback(TIMEOUT);
		});

		const result = await turn("how long is left on my timer?");

		// The raw snippet is not offered in place of the failure.
		expect(result.text).toBe("That took too long. Try again.");
		expect(result.text).not.toBe("Timer: 5m 0s left.");
	});

	it("still falls back to chat for an ordinary system-call error", async () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: false,
				decision: {
					kind: "tool",
					tool: "set_timer",
					needsSynthesis: false,
					reason: "confident",
				},
			});
		};
		extract.run = function(tool, state, callback) {
			callback({ code: "bad-clairic", message: "Clairic returned no answers." });
		};

		// Clock form: a spoken duration never reaches extraction.
		const result = await turn("set a timer until 8 am");

		expect(chatCalls).toBe(1);
		expect(result.text).toBe("a chat answer");
	});
});
